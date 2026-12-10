/**
 * Recebíveis de cartão (ADR-082).
 *  - Maquininha (adquirente): taxa (%) e prazo (dias) do débito, do crédito à vista e do parcelado (por parcela: a 1ª em
 *    `installment_days`, a 2ª no dobro…), e o número máximo de parcelas; a conta bancária onde cai o crédito é opcional.
 *  - A venda no cartão (caixa ou Financeiro) gera um recebível por parcela: bruto, taxa, líquido e data prevista (dia útil:
 *    sábado e domingo vão para a segunda; feriados não são considerados). Taxa e prazo são os da maquininha no dia da venda.
 *  - Com maquininha ativa cadastrada, a venda no cartão exige a maquininha e a modalidade.
 *  - O estorno do recebimento cancela os recebíveis ainda previstos; com parcela já recebida no banco, não estorna.
 *  - O crédito da adquirente no extrato concilia um ou vários recebíveis previstos da mesma maquininha cujo líquido soma
 *    exatamente o crédito (conciliação em banco.ts, tipo "cartao").
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { parcelar } from './contasPagar.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const r2 = (v: number) => Math.round(v * 100) / 100;
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const taxa = z.number().min(0).max(20).multipleOf(0.01);
const prazo = z.number().int().min(0).max(120);
const somaDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
/** Sábado e domingo: o crédito cai na segunda. */
export function diaUtil(d: string) {
  const dt = new Date(`${d}T12:00:00Z`);
  while ([0, 6].includes(dt.getUTCDay())) dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

export const maquininhaSchema = z.object({
  nome: z.string().trim().min(2).max(60),
  conta_bancaria_id: z.string().uuid().nullable().optional(),
  debito: z.object({ taxa, dias: prazo }),
  credito: z.object({ taxa, dias: prazo }),
  parcelado: z.object({ taxa, dias_por_parcela: z.number().int().min(1).max(60), max_parcelas: z.number().int().min(1).max(18) }),
});
export const editarMaquininhaSchema = maquininhaSchema.partial().extend({ ativa: z.boolean().optional() });
export const cartaoVendaSchema = z.object({
  maquininha_id: z.string().uuid(),
  modalidade: z.enum(['debito', 'credito', 'parcelado']),
  parcelas: z.number().int().min(1).max(18).default(1),
  autorizacao: z.string().trim().max(40).optional(),                 // NSU / código de autorização do comprovante
});
export const listaRecebiveisSchema = z.object({
  situacao: z.enum(['previstos', 'atrasados', 'recebidos', 'cancelados', 'todos']).default('previstos'),
  maquininha_id: z.string().uuid().optional(), de: dia.optional(), ate: dia.optional(),
});

const visaoMaquininha = (m: any) => ({
  id: m.id, nome: m.name, ativa: m.active, conta_bancaria: m.bank_account_id ? { id: m.bank_account_id, apelido: m.conta } : null,
  debito: { taxa: Number(m.debit_fee), dias: m.debit_days }, credito: { taxa: Number(m.credit_fee), dias: m.credit_days },
  parcelado: { taxa: Number(m.installment_fee), dias_por_parcela: m.installment_days, max_parcelas: m.max_installments },
});
const MAQ_SQL = `SELECT m.*, b.nickname AS conta FROM card_acquirers m LEFT JOIN bank_accounts b ON b.id = m.bank_account_id`;

export async function listarMaquininhas(db: Db) {
  const { rows } = await db.query(`${MAQ_SQL} ORDER BY m.active DESC, m.name`);
  return { maquininhas: rows.map(visaoMaquininha) };
}

async function contaOk(db: Db, id: string | null | undefined) {
  if (id && !(await db.query(`SELECT 1 FROM bank_accounts WHERE id = $1 AND active`, [id])).rowCount) throw notFound('Conta bancária ativa');
}

export async function criarMaquininha(db: Db, ctx: Ctx, b: z.infer<typeof maquininhaSchema>) {
  await contaOk(db, b.conta_bancaria_id);
  const { rows: [m] } = await db.query(
    `INSERT INTO card_acquirers (tenant_id, name, bank_account_id, debit_fee, debit_days, credit_fee, credit_days, installment_fee, installment_days, max_installments, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`,
    [ctx.tenantId, b.nome, b.conta_bancaria_id ?? null, b.debito.taxa, b.debito.dias, b.credito.taxa, b.credito.dias,
     b.parcelado.taxa, b.parcelado.dias_por_parcela, b.parcelado.max_parcelas, ator(ctx)]);
  if (!m) throw new AppError(409, 'MAQUININHA_JA_EXISTE', 'Já há maquininha com esse nome');
  await audit(db, ctx, { entity: 'card_acquirer', entityId: m.id, action: 'inclusao', diff: b });
  return visaoMaquininha((await db.query(`${MAQ_SQL} WHERE m.id = $1`, [m.id])).rows[0]);
}

export async function editarMaquininha(db: Db, ctx: Ctx, id: string, b: z.infer<typeof editarMaquininhaSchema>) {
  const { rows: [m] } = await db.query(`SELECT * FROM card_acquirers WHERE id = $1 FOR UPDATE`, [id]);
  if (!m) throw notFound('Maquininha');
  await contaOk(db, b.conta_bancaria_id);
  const set: [string, unknown][] = [];
  if (b.nome !== undefined) set.push(['name', b.nome]);
  if (b.conta_bancaria_id !== undefined) set.push(['bank_account_id', b.conta_bancaria_id]);
  if (b.debito) set.push(['debit_fee', b.debito.taxa], ['debit_days', b.debito.dias]);
  if (b.credito) set.push(['credit_fee', b.credito.taxa], ['credit_days', b.credito.dias]);
  if (b.parcelado) set.push(['installment_fee', b.parcelado.taxa], ['installment_days', b.parcelado.dias_por_parcela], ['max_installments', b.parcelado.max_parcelas]);
  if (b.ativa !== undefined) set.push(['active', b.ativa]);
  if (set.length) {
    try {
      await db.query(`UPDATE card_acquirers SET ${set.map(([c], i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...set.map(([, v]) => v)]);
    } catch (e: any) {
      if (e.code === '23505') throw new AppError(409, 'MAQUININHA_JA_EXISTE', 'Já há maquininha com esse nome');
      throw e;
    }
    await audit(db, ctx, { entity: 'card_acquirer', entityId: id, action: 'alteracao', diff: b });
  }
  return visaoMaquininha((await db.query(`${MAQ_SQL} WHERE m.id = $1`, [id])).rows[0]);
}

/** Recebíveis da venda: uma linha por parcela, com taxa e prazo da maquininha. */
export function simular(m: any, gross: number, venda: string, modalidade: 'debito' | 'credito' | 'parcelado', parcelas: number) {
  const n = modalidade === 'parcelado' ? parcelas : 1;
  const rate = Number(modalidade === 'debito' ? m.debit_fee : modalidade === 'credito' ? m.credit_fee : m.installment_fee);
  return parcelar(gross, n).map((g, i) => {
    const dias = modalidade === 'debito' ? m.debit_days : modalidade === 'credito' ? m.credit_days : m.installment_days * (i + 1);
    const fee = Math.round(g * rate) / 100;
    return { parcela: i + 1, parcelas: n, bruto: g, taxa: fee, liquido: r2(g - fee), aliquota: rate, previsto: diaUtil(somaDias(venda, dias)) };
  });
}

/** Chamado pelo recebimento particular no cartão (tesouraria). Sem maquininha ativa, a venda segue sem recebível. */
export async function registrarVenda(db: Db, ctx: Ctx, registroId: string, valor: number, movimentoId: string | null, c?: z.infer<typeof cartaoVendaSchema>) {
  if (!c) {
    const { rows: [k] } = await db.query(`SELECT count(*)::int AS n FROM card_acquirers WHERE active`);
    if (k.n) throw new AppError(422, 'INFORME_A_MAQUININHA', 'Venda no cartão: informe a maquininha e a modalidade (débito, crédito ou parcelado)');
    return null;
  }
  const { rows: [m] } = await db.query(`SELECT * FROM card_acquirers WHERE id = $1`, [c.maquininha_id]);
  if (!m || !m.active) throw notFound('Maquininha ativa');
  const parcelas = c.modalidade === 'parcelado' ? c.parcelas : 1;
  if (c.modalidade === 'parcelado' && (parcelas < 2 || parcelas > m.max_installments))
    throw new AppError(422, 'PARCELAS_INVALIDAS', `Parcelado nessa maquininha: de 2 a ${m.max_installments} parcelas`);
  const linhas = simular(m, valor, hojeDe(ctx), c.modalidade, parcelas);
  if (linhas.some((l) => l.liquido <= 0)) throw new AppError(422, 'PARCELA_ZERADA', 'Parcelas demais para esse valor');
  await db.query(
    `INSERT INTO card_receivables (tenant_id, financial_record_id, cash_movement_id, acquirer_id, modality, installments, installment, authorization_code,
                                   sale_date, expected_date, gross, fee, net, rate, created_by)
     SELECT $1, $2, $3, $4, $5, x.parcelas, x.parcela, $6, $7, x.previsto, x.bruto, x.taxa, x.liquido, x.aliquota, $8
       FROM jsonb_to_recordset($9::jsonb) AS x(parcela int, parcelas int, bruto numeric, taxa numeric, liquido numeric, aliquota numeric, previsto date)`,
    [ctx.tenantId, registroId, movimentoId, m.id, c.modalidade, c.autorizacao ?? null, hojeDe(ctx), ator(ctx), JSON.stringify(linhas)]);
  return { maquininha: m.name, modalidade: c.modalidade, parcelas, taxa: r2(linhas.reduce((s, l) => s + l.taxa, 0)),
           liquido: r2(linhas.reduce((s, l) => s + l.liquido, 0)), recebiveis: linhas.map((l) => ({ parcela: l.parcela, valor: l.liquido, previsto: l.previsto })) };
}

/** Estorno do recebimento: cancela os recebíveis previstos; parcela já recebida no banco impede. */
export async function cancelarDaVenda(db: Db, registroId: string, motivo: string) {
  const { rows } = await db.query(`SELECT id, status, installment FROM card_receivables WHERE financial_record_id = $1 AND status <> 'cancelado' FOR UPDATE`, [registroId]);
  const recebidas = rows.filter((r: any) => r.status === 'recebido');
  if (recebidas.length)
    throw new AppError(409, 'CARTAO_JA_RECEBIDO', `A adquirente já pagou ${recebidas.length} parcela(s) desta venda: trate o cancelamento com a maquininha e desfaça a conciliação antes`);
  if (rows.length) await db.query(`UPDATE card_receivables SET status = 'cancelado', cancel_reason = $2 WHERE id = ANY($1)`, [rows.map((r: any) => r.id), `Estorno: ${motivo}`.slice(0, 300)]);
  return rows.length;
}

export async function listarRecebiveis(db: Db, ctx: Ctx, q: z.infer<typeof listaRecebiveisSchema>) {
  const hoje = hojeDe(ctx), inicioMes = `${hoje.slice(0, 8)}01`;
  const cond = {
    previstos: `c.status = 'previsto' AND c.expected_date >= $1`, atrasados: `c.status = 'previsto' AND c.expected_date < $1`,
    recebidos: `c.status = 'recebido' AND $1::date IS NOT NULL`, cancelados: `c.status = 'cancelado' AND $1::date IS NOT NULL`, todos: '$1::date IS NOT NULL',
  }[q.situacao];
  const { rows } = await db.query(
    `SELECT c.*, to_char(c.sale_date, 'YYYY-MM-DD') AS venda, to_char(c.expected_date, 'YYYY-MM-DD') AS previsto, to_char(c.received_on, 'YYYY-MM-DD') AS recebido_em,
            m.name AS maquininha, a.protocol, p.name AS paciente
       FROM card_receivables c JOIN card_acquirers m ON m.id = c.acquirer_id JOIN financial_records f ON f.id = c.financial_record_id
       JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id
      WHERE ${cond} AND ($2::uuid IS NULL OR c.acquirer_id = $2) AND ($3::date IS NULL OR coalesce(c.received_on, c.expected_date) >= $3)
        AND ($4::date IS NULL OR coalesce(c.received_on, c.expected_date) <= $4)
      ORDER BY coalesce(c.received_on, c.expected_date), m.name, c.created_at, c.installment LIMIT 1000`,
    [hoje, q.maquininha_id ?? null, q.de ?? null, q.ate ?? null]);
  const { rows: [s] } = await db.query(
    `SELECT coalesce(sum(net) FILTER (WHERE status = 'previsto'), 0)::float AS a_receber,
            coalesce(sum(net) FILTER (WHERE status = 'previsto' AND expected_date < $1), 0)::float AS atrasado,
            count(*) FILTER (WHERE status = 'previsto' AND expected_date < $1)::int AS qtd_atrasados,
            coalesce(sum(net) FILTER (WHERE status = 'previsto' AND expected_date BETWEEN $1 AND $1::date + 7), 0)::float AS proximos_7_dias,
            coalesce(sum(net) FILTER (WHERE status = 'recebido' AND received_on >= $2), 0)::float AS recebido_no_mes,
            coalesce(sum(fee) FILTER (WHERE status <> 'cancelado' AND sale_date >= $2), 0)::float AS taxas_vendas_do_mes,
            coalesce(sum(gross) FILTER (WHERE status <> 'cancelado' AND sale_date >= $2), 0)::float AS vendas_do_mes
       FROM card_receivables WHERE ($3::uuid IS NULL OR acquirer_id = $3)`, [hoje, inicioMes, q.maquininha_id ?? null]);
  return {
    resumo: s,
    recebiveis: rows.map((c: any) => ({
      id: c.id, maquininha: c.maquininha, maquininha_id: c.acquirer_id, modalidade: c.modality, parcela: c.installment, parcelas: c.installments,
      autorizacao: c.authorization_code, venda: c.venda, previsto: c.previsto, bruto: Number(c.gross), taxa: Number(c.fee), liquido: Number(c.net), aliquota: Number(c.rate),
      situacao: c.status === 'previsto' && c.previsto < hoje ? 'atrasado' : c.status, recebido_em: c.recebido_em, lancamento_extrato_id: c.bank_line_id,
      atendimento: c.protocol, paciente: c.paciente, motivo_cancelamento: c.cancel_reason,
    })),
  };
}
