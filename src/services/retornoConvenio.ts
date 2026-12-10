/**
 * Retorno de convênio: o faturamento registra o demonstrativo de pagamento da operadora (número, data, crédito) com o
 * valor pago em cada atendimento faturado. O que veio a menos pode virar glosa na hora (mesmo fluxo de Glosas). O painel
 * mostra o saldo a receber por convênio e por idade (dias desde o faturamento). Estornar demonstrativo é do admin.
 * Saldo a receber de um atendimento = faturado − pago − glosa retida (glosado − recuperado).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { partesDoFaturado, registrarGlosa, saldoAReceber } from './glosas.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const centavos = z.number().min(0).max(10_000_000).multipleOf(0.01);

export const recebiveisSchema = z.object({
  situacao: z.enum(['a_receber', 'quitados', 'todos']).default('a_receber'),
  convenio_id: z.string().uuid().optional(),
});
export const retornoSchema = z.object({
  convenio_id: z.string().uuid(),
  numero: z.string().trim().min(1).max(40),
  data_demonstrativo: dia,
  data_credito: dia.optional(),                                   // padrão: a data do demonstrativo
  observacao: z.string().trim().max(500).optional(),
  itens: z.array(z.object({
    atendimento: z.string().trim().min(3).max(60),                // protocolo ou nº da guia
    valor_pago: centavos,
    glosa: z.object({                                              // registra a diferença como glosa
      valor: z.number().positive().max(10_000_000).multipleOf(0.01).optional(),   // padrão: saldo − valor pago
      categoria: z.enum(['administrativa', 'tecnica', 'linear']),
      codigo_tiss: z.string().regex(/^\d{4}$/, 'código de glosa com 4 dígitos').optional(),
      motivo: z.string().trim().min(3).max(500),
    }).optional(),
  })).min(1).max(500)
    .refine((it) => new Set(it.map((i) => i.atendimento.toUpperCase())).size === it.length, 'atendimento repetido no demonstrativo'),
});
export const listaRetornosSchema = z.object({ convenio_id: z.string().uuid().optional(), de: dia.optional(), ate: dia.optional() });
export const estornoSchema = z.object({ motivo: z.string().trim().min(3).max(300) });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeLocal = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const r2 = (v: number) => Math.round(v * 100) / 100;
const brl = (v: number) => `R$ ${v.toFixed(2).replace('.', ',')}`;
const FAIXAS = [['ate_30', 0, 30], ['de_31_a_60', 31, 60], ['de_61_a_90', 61, 90], ['acima_90', 91, Infinity]] as const;

/** Atendimentos faturados a convênio/SUS com valor, com as partes do faturado e os dias desde o faturamento. */
const RECEBIVEIS = `
  SELECT x.*, x.faturado - x.pago - x.glosa_retida AS saldo FROM (
    SELECT f.id, f.insurer_id, i.name AS convenio, a.protocol AS protocolo, f.guide_number AS guia, p.name AS paciente,
           pr.name AS procedimento, to_char(a.start_at AT TIME ZONE $1, 'YYYY-MM-DD') AS data_atendimento,
           to_char(f.billed_at AT TIME ZONE $1, 'YYYY-MM-DD') AS faturado_em,
           (($2::date) - (f.billed_at AT TIME ZONE $1)::date) AS dias,
           ${partesDoFaturado('f')}
      FROM financial_records f
      JOIN insurers i ON i.id = f.insurer_id AND i.kind IN ('convenio','sus')
      JOIN appointments a ON a.id = f.appointment_id
      JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
     WHERE f.status = 'faturado' AND f.amount_expected > 0 AND ($3::uuid IS NULL OR f.insurer_id = $3)
  ) x`;

const visaoRecebivel = (r: any) => ({
  id: r.id, protocolo: r.protocolo, guia: r.guia, paciente: r.paciente, procedimento: r.procedimento,
  convenio: { id: r.insurer_id, nome: r.convenio }, data_atendimento: r.data_atendimento, faturado_em: r.faturado_em, dias: r.dias,
  faturado: Number(r.faturado), pago: Number(r.pago), glosa_retida: Number(r.glosa_retida), em_disputa: Number(r.em_disputa),
  saldo: r2(Number(r.saldo)),
});

export async function listarRecebiveis(db: Db, ctx: Ctx, q: z.infer<typeof recebiveisSchema>) {
  const hoje = hojeLocal(ctx);
  const { rows } = await db.query(`${RECEBIVEIS} ORDER BY x.dias DESC, x.protocolo`, [ctx.timezone, hoje, q.convenio_id ?? null]);
  const todos = rows.map(visaoRecebivel);
  const abertos = todos.filter((r) => r.saldo > 0.004);
  const lista = q.situacao === 'a_receber' ? abertos : q.situacao === 'quitados' ? todos.filter((r) => r.saldo <= 0.004) : todos;
  const idade = Object.fromEntries(FAIXAS.map(([k, de, ate]) => [k, r2(abertos.filter((r) => r.dias >= de && r.dias <= ate).reduce((s, r) => s + r.saldo, 0))]));
  const porConvenio = new Map<string, any>();
  for (const r of todos) {
    const c = porConvenio.get(r.convenio.id) ?? { id: r.convenio.id, nome: r.convenio.nome, faturado: 0, pago: 0, glosa_retida: 0, em_disputa: 0, saldo: 0, atendimentos_em_aberto: 0 };
    c.faturado += r.faturado; c.pago += r.pago; c.glosa_retida += r.glosa_retida; c.em_disputa += r.em_disputa;
    if (r.saldo > 0.004) { c.saldo += r.saldo; c.atendimentos_em_aberto++; }
    porConvenio.set(r.convenio.id, c);
  }
  const { rows: [m] } = await db.query(
    `SELECT coalesce(sum(pi.paid_amount), 0) AS recebido FROM insurer_payment_items pi JOIN insurer_payments ip ON ip.id = pi.payment_id
      WHERE ip.status = 'registrado' AND ip.credit_date >= $1 AND ($2::uuid IS NULL OR ip.insurer_id = $2)`, [`${hoje.slice(0, 8)}01`, q.convenio_id ?? null]);
  return {
    resumo: { a_receber: r2(abertos.reduce((s, r) => s + r.saldo, 0)), atendimentos_em_aberto: abertos.length,
              em_disputa: r2(todos.reduce((s, r) => s + r.em_disputa, 0)), recebido_no_mes: Number(m.recebido), por_idade: idade },
    por_convenio: [...porConvenio.values()].map((c) => ({ ...c, faturado: r2(c.faturado), pago: r2(c.pago), glosa_retida: r2(c.glosa_retida),
                                                           em_disputa: r2(c.em_disputa), saldo: r2(c.saldo) }))
      .sort((a, b) => b.saldo - a.saldo),
    convenios: (await db.query(`SELECT id, name AS nome FROM insurers WHERE active AND kind IN ('convenio','sus') ORDER BY name`)).rows,
    atendimentos: lista.slice(0, 500),
  };
}

const SELECT_RETORNO = `
  SELECT ip.*, to_char(ip.statement_date, 'YYYY-MM-DD') AS demonstrativo, to_char(ip.credit_date, 'YYYY-MM-DD') AS credito, i.name AS convenio,
         (SELECT coalesce(sum(paid_amount), 0) FROM insurer_payment_items WHERE payment_id = ip.id) AS total_pago,
         (SELECT count(*) FROM insurer_payment_items WHERE payment_id = ip.id)::int AS qtd_itens,
         (SELECT coalesce(sum(g.amount), 0) FROM insurer_payment_items pi JOIN claim_denials g ON g.id = pi.claim_denial_id WHERE pi.payment_id = ip.id) AS total_glosado
    FROM insurer_payments ip JOIN insurers i ON i.id = ip.insurer_id`;

const visaoRetorno = (r: any) => ({
  id: r.id, numero: r.statement_number, situacao: r.status, convenio: { id: r.insurer_id, nome: r.convenio },
  data_demonstrativo: r.demonstrativo, data_credito: r.credito, observacao: r.notes,
  total_pago: Number(r.total_pago), total_glosado: Number(r.total_glosado), atendimentos: r.qtd_itens, registrado_por: r.created_by,
  estorno: r.status === 'estornado' ? { motivo: r.reversal_reason, por: r.reversed_by } : null,
});

export async function listarRetornos(db: Db, ctx: Ctx, q: z.infer<typeof listaRetornosSchema>) {
  const hoje = hojeLocal(ctx);
  const { rows } = await db.query(`${SELECT_RETORNO} WHERE ip.statement_date BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR ip.insurer_id = $3)
                                   ORDER BY ip.statement_date DESC, ip.created_at DESC LIMIT 200`,
                                  [q.de ?? `${hoje.slice(0, 4)}-01-01`, q.ate ?? hoje, q.convenio_id ?? null]);
  return { retornos: rows.map(visaoRetorno) };
}

export async function obterRetorno(db: Db, ctx: Ctx, id: string) {
  const { rows: [r] } = await db.query(`${SELECT_RETORNO} WHERE ip.id = $1`, [id]);
  if (!r) throw notFound('Demonstrativo');
  const { rows: itens } = await db.query(
    `SELECT pi.paid_amount, pi.claim_denial_id, a.protocol AS protocolo, f.guide_number AS guia, p.name AS paciente, pr.name AS procedimento,
            f.amount_expected AS faturado, g.amount AS glosa_valor, g.status AS glosa_situacao
       FROM insurer_payment_items pi JOIN financial_records f ON f.id = pi.financial_record_id JOIN appointments a ON a.id = f.appointment_id
       JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id LEFT JOIN claim_denials g ON g.id = pi.claim_denial_id
      WHERE pi.payment_id = $1 ORDER BY a.protocol`, [id]);
  return { ...visaoRetorno(r), itens: itens.map((i: any) => ({
    protocolo: i.protocolo, guia: i.guia, paciente: i.paciente, procedimento: i.procedimento, faturado: Number(i.faturado), pago: Number(i.paid_amount),
    glosa: i.claim_denial_id ? { id: i.claim_denial_id, valor: Number(i.glosa_valor), situacao: i.glosa_situacao } : null,
  })) };
}

export async function registrarRetorno(db: Db, ctx: Ctx, b: z.infer<typeof retornoSchema>) {
  const hoje = hojeLocal(ctx);
  const credito = b.data_credito ?? b.data_demonstrativo;
  if (b.data_demonstrativo > hoje || credito > hoje) throw new AppError(422, 'DATA_FUTURA', 'Registre o demonstrativo depois de recebido (data futura)');
  const { rows: [ins] } = await db.query(`SELECT id, name, kind FROM insurers WHERE id = $1 AND active`, [b.convenio_id]);
  if (!ins || !['convenio', 'sus'].includes(ins.kind)) throw new AppError(422, 'CONVENIO_INVALIDO', 'Escolha um convênio (ou o SUS) ativo');
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('retorno:' || $1 || ':' || $2))`, [b.convenio_id, b.numero]);
  if ((await db.query(`SELECT 1 FROM insurer_payments WHERE insurer_id = $1 AND statement_number = $2 AND status <> 'estornado'`, [b.convenio_id, b.numero])).rowCount) {
    throw new AppError(409, 'DEMONSTRATIVO_JA_REGISTRADO', `O demonstrativo ${b.numero} de ${ins.name} já foi registrado`);
  }

  // confere todos os itens antes de gravar: atendimento do convênio, faturado, e pago + glosa dentro do saldo
  const conferidos: { f: any; item: (typeof b.itens)[number]; saldo: number; glosa: number }[] = [];
  for (const item of b.itens) {
    const { rows } = await db.query(
      `SELECT f.id, f.status, f.insurer_id, a.protocol FROM financial_records f JOIN appointments a ON a.id = f.appointment_id
        WHERE a.protocol = upper($1) OR f.guide_number = $1 FOR UPDATE OF f`, [item.atendimento]);
    if (!rows.length) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Nenhum atendimento com protocolo ou guia ${item.atendimento}`);
    if (rows.length > 1) throw new AppError(409, 'ATENDIMENTO_AMBIGUO', `Mais de um atendimento com a guia ${item.atendimento}: informe o protocolo`);
    const f = rows[0];
    if (f.insurer_id !== b.convenio_id) throw new AppError(422, 'OUTRO_CONVENIO', `O atendimento ${f.protocol} não é de ${ins.name}`);
    if (f.status !== 'faturado') throw new AppError(422, 'NAO_FATURADO', `O atendimento ${f.protocol} ainda não foi faturado`);
    if (conferidos.some((c) => c.f.id === f.id)) throw new AppError(422, 'ATENDIMENTO_REPETIDO', `O atendimento ${f.protocol} aparece duas vezes`);
    const saldo = await saldoAReceber(db, f.id);
    const glosa = item.glosa ? item.glosa.valor ?? r2(saldo - item.valor_pago) : 0;
    if (item.glosa && glosa <= 0) throw new AppError(422, 'SEM_DIFERENCA', `${f.protocol}: o valor pago cobre o saldo, não há diferença para glosar`);
    if (item.valor_pago + glosa > saldo + 0.004) {
      throw new AppError(422, 'VALOR_ACIMA_DO_SALDO', `${f.protocol}: pago${glosa ? ' + glosa' : ''} (${brl(item.valor_pago + glosa)}) passa do saldo a receber (${brl(saldo)})`);
    }
    if (item.valor_pago === 0 && !glosa) throw new AppError(422, 'ITEM_VAZIO', `${f.protocol}: informe o valor pago ou a glosa`);
    conferidos.push({ f, item, saldo, glosa });
  }

  const { rows: [pg] } = await db.query(
    `INSERT INTO insurer_payments (tenant_id, insurer_id, statement_number, statement_date, credit_date, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [ctx.tenantId, b.convenio_id, b.numero, b.data_demonstrativo, credito, b.observacao ?? null, ator(ctx)]);
  for (const { f, item, glosa } of conferidos) {
    const { rows: [it] } = await db.query(
      `INSERT INTO insurer_payment_items (tenant_id, payment_id, financial_record_id, paid_amount) VALUES ($1,$2,$3,$4) RETURNING id`,
      [ctx.tenantId, pg.id, f.id, item.valor_pago]);
    if (item.glosa) {
      const g = await registrarGlosa(db, ctx, { atendimento: f.protocol, categoria: item.glosa.categoria, codigo_tiss: item.glosa.codigo_tiss,
        motivo: item.glosa.motivo, valor: glosa, data_demonstrativo: b.data_demonstrativo });
      await db.query(`UPDATE insurer_payment_items SET claim_denial_id = $2 WHERE id = $1`, [it.id, g.id]);
    }
  }
  const total = r2(b.itens.reduce((s, i) => s + i.valor_pago, 0));
  await audit(db, ctx, { entity: 'insurer_payment', entityId: pg.id, action: 'registro', newStatus: 'registrado',
                         diff: { convenio: ins.name, numero: b.numero, atendimentos: b.itens.length, total_pago: total,
                                 glosas: conferidos.filter((c) => c.glosa).length } });
  return obterRetorno(db, ctx, pg.id);
}

export async function estornarRetorno(db: Db, ctx: Ctx, id: string, b: z.infer<typeof estornoSchema>) {
  const { rows: [r] } = await db.query(`SELECT id, status FROM insurer_payments WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Demonstrativo');
  if (r.status !== 'registrado') throw new AppError(409, 'JA_ESTORNADO', 'O demonstrativo já foi estornado');
  const { rows: [cc] } = await db.query(
    `SELECT l.posted_on::text AS data FROM bank_line_insurer_payments v JOIN bank_statement_lines l ON l.id = v.line_id WHERE v.insurer_payment_id = $1`, [id]);
  if (cc) throw new AppError(409, 'REPASSE_CONCILIADO', `O demonstrativo está conciliado com o crédito de ${cc.data.split('-').reverse().join('/')} no extrato: desfaça a conciliação antes`);
  await db.query(`UPDATE insurer_payments SET status = 'estornado', reversal_reason = $2, reversed_by = $3, reversed_at = now() WHERE id = $1`,
                 [id, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'insurer_payment', entityId: id, action: 'estorno', oldStatus: 'registrado', newStatus: 'estornado', reason: b.motivo });
  const out = await obterRetorno(db, ctx, id);
  const glosas = out.itens.filter((i) => i.glosa).length;
  return { ...out, avisos: glosas ? [`${glosas} glosa(s) registrada(s) por este demonstrativo continuam abertas: trate-as na aba Glosas`] : [] };
}
