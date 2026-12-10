/**
 * Cobrança de particulares (ADR-085).
 *  - Carteira: atendimento particular realizado e não pago, por paciente, com a idade da dívida (dias desde o atendimento
 *    mais antigo) em faixas (até 30, 31–60, 61–90, mais de 90), o último contato e a promessa de pagamento.
 *  - Contato de cobrança: canal, resultado, promessa (data e valor) e observação, com o saldo do momento. A promessa
 *    vencida com saldo em aberto aparece como "promessa quebrada".
 *  - Lembrete pelo LigaZap (`billing.reminder`, com `mensagem_whatsapp`): sem nome de procedimento nem diagnóstico (só
 *    valor e datas), no máximo um a cada 3 dias por paciente. A régua envia de uma vez para quem deve há N dias ou mais,
 *    sem lembrete no intervalo, sem promessa em dia e sem contestação; com `simular`, só lista. Quem se opôs a mensagens
 *    não essenciais pelo WhatsApp (LGPD, ADR-086) não recebe lembrete.
 *  - Desconto negociado no atendimento pendente (faturamento até 30% do valor; acima, só o admin), com motivo.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { enqueue } from './outbox.js';
import { semConsentimento } from './lgpd.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const r2 = (v: number) => Math.round(v * 100) / 100;
const brl = (v: number) => `R$ ${v.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
const br = (d: string) => d.split('-').reverse().join('/');
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const INTERVALO_LEMBRETE_DIAS = 3;
export const DESCONTO_MAX_FATURAMENTO = 30;   // %

export const carteiraSchema = z.object({
  faixa: z.enum(['ate_30', '31_60', '61_90', 'acima_90', 'todas']).default('todas'),
  situacao: z.enum(['todas', 'sem_contato', 'promessa_em_dia', 'promessa_quebrada', 'contestacao']).default('todas'),
  busca: z.string().trim().max(60).optional(),
});
export const contatoSchema = z.object({
  canal: z.enum(['telefone', 'whatsapp', 'email', 'presencial', 'carta']),
  resultado: z.enum(['sem_resposta', 'promessa', 'recusa', 'contestacao', 'pago_informado', 'outros']),
  promessa_data: dia.optional(),
  promessa_valor: z.number().positive().max(1_000_000).optional(),
  observacao: z.string().trim().max(500).optional(),
}).refine((b) => (b.resultado === 'promessa') === !!b.promessa_data, { message: 'Promessa de pagamento exige a data (e só ela leva data)', path: ['promessa_data'] });
export const reguaSchema = z.object({
  dias_minimos: z.number().int().min(1).max(365).default(7),
  intervalo_dias: z.number().int().min(INTERVALO_LEMBRETE_DIAS).max(90).default(7),
  simular: z.boolean().default(false),
});
export const descontoSchema = z.object({
  valor: z.number().positive().max(1_000_000).multipleOf(0.01),
  motivo: z.string().trim().min(5).max(300),
});

const faixaDe = (d: number) => (d <= 30 ? 'ate_30' : d <= 60 ? '31_60' : d <= 90 ? '61_90' : 'acima_90');

/** Uma linha por paciente com dívida, já com o último contato, o último lembrete e a última promessa. */
async function devedores(db: Db, ctx: Ctx, pacienteId?: string) {
  const { rows } = await db.query(
    `WITH d AS (
       SELECT f.patient_id, count(*)::int AS n, sum(f.amount_expected)::float AS total,
              min((a.start_at AT TIME ZONE $1)::date) AS desde, max((a.start_at AT TIME ZONE $1)::date) AS ultimo_atend
         FROM financial_records f JOIN appointments a ON a.id = f.appointment_id
        WHERE f.status = 'particular_pendente' AND a.status = 'realizado' AND f.amount_expected > 0 AND ($2::uuid IS NULL OR f.patient_id = $2)
        GROUP BY f.patient_id)
     SELECT d.*, to_char(d.desde, 'YYYY-MM-DD') AS desde_s, p.name, p.medical_record, p.phone_whatsapp IS NOT NULL AS tem_whatsapp,
            c.created_at AS c_em, c.channel AS c_canal, c.outcome AS c_res, c.created_by AS c_por,
            l.created_at AS l_em, to_char(pm.promised_on, 'YYYY-MM-DD') AS pm_data, pm.promised_amount::float AS pm_valor
       FROM d JOIN patients p ON p.id = d.patient_id
       LEFT JOIN LATERAL (SELECT * FROM collection_contacts x WHERE x.patient_id = d.patient_id AND NOT x.automatic ORDER BY x.created_at DESC LIMIT 1) c ON true
       LEFT JOIN LATERAL (SELECT created_at FROM collection_contacts x WHERE x.patient_id = d.patient_id AND x.outcome = 'lembrete' ORDER BY x.created_at DESC LIMIT 1) l ON true
       LEFT JOIN LATERAL (SELECT promised_on, promised_amount FROM collection_contacts x WHERE x.patient_id = d.patient_id AND x.outcome = 'promessa'
                           ORDER BY x.created_at DESC LIMIT 1) pm ON true
      ORDER BY d.desde, d.total DESC LIMIT 2000`, [ctx.timezone, pacienteId ?? null]);
  const hoje = hojeDe(ctx), hojeMs = Date.parse(`${hoje}T12:00:00Z`);
  return rows.map((r: any) => {
    const dias = Math.round((hojeMs - Date.parse(`${r.desde_s}T12:00:00Z`)) / 864e5);
    // a promessa vale até ser superada por outro contato (recusa, contestação…) feito depois dela
    const promessaAtiva = r.pm_data && r.c_res === 'promessa';
    return {
      paciente_id: r.patient_id, paciente: r.name, prontuario: r.medical_record, tem_whatsapp: r.tem_whatsapp,
      atendimentos: r.n, total: r2(r.total), desde: r.desde_s, dias, faixa: faixaDe(dias),
      ultimo_contato: r.c_em ? { em: r.c_em, canal: r.c_canal, resultado: r.c_res, por: r.c_por } : null,
      ultimo_lembrete: r.l_em,
      promessa: promessaAtiva ? { data: r.pm_data, valor: r.pm_valor, situacao: r.pm_data >= hoje ? 'em_dia' : 'quebrada' } : null,
      contestacao: r.c_res === 'contestacao',
    };
  });
}

export async function carteira(db: Db, ctx: Ctx, q: z.infer<typeof carteiraSchema>) {
  const todos = await devedores(db, ctx);
  const faixas = { ate_30: 0, '31_60': 0, '61_90': 0, acima_90: 0 } as Record<string, number>;
  for (const d of todos) faixas[d.faixa] = r2(faixas[d.faixa] + d.total);
  const busca = q.busca?.toLowerCase();
  const lista = todos.filter((d) => (q.faixa === 'todas' || d.faixa === q.faixa)
    && (q.situacao === 'todas' || (q.situacao === 'sem_contato' && !d.ultimo_contato) || (q.situacao === 'contestacao' && d.contestacao)
        || (q.situacao === 'promessa_em_dia' && d.promessa?.situacao === 'em_dia') || (q.situacao === 'promessa_quebrada' && d.promessa?.situacao === 'quebrada'))
    && (!busca || d.paciente.toLowerCase().includes(busca) || d.prontuario?.toLowerCase().includes(busca)));
  return {
    resumo: {
      pacientes: todos.length, total: r2(todos.reduce((s, d) => s + d.total, 0)), faixas,
      sem_contato: todos.filter((d) => !d.ultimo_contato).length,
      promessas_em_dia: todos.filter((d) => d.promessa?.situacao === 'em_dia').length,
      promessas_quebradas: todos.filter((d) => d.promessa?.situacao === 'quebrada').length,
      contestacoes: todos.filter((d) => d.contestacao).length,
    },
    devedores: lista,
  };
}

async function paciente(db: Db, prontuario: string) {
  const { rows: [p] } = await db.query(`SELECT id, name, medical_record, phone_whatsapp FROM patients WHERE medical_record = $1`, [prontuario]);
  if (!p) throw notFound('Paciente');
  return p;
}

export async function detalhe(db: Db, ctx: Ctx, prontuario: string) {
  const p = await paciente(db, prontuario);
  const [d] = await devedores(db, ctx, p.id);
  const { rows: contas } = await db.query(
    `SELECT f.id, f.amount_expected::float AS valor, f.discount_amount::float AS desconto, f.discount_reason, a.protocol,
            to_char((a.start_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS data, pr.name AS procedimento
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN procedures pr ON pr.id = a.procedure_id
      WHERE f.patient_id = $1 AND f.status = 'particular_pendente' AND a.status = 'realizado' AND f.amount_expected > 0 ORDER BY a.start_at`, [p.id, ctx.timezone]);
  const { rows: cs } = await db.query(
    `SELECT channel, outcome, to_char(promised_on, 'YYYY-MM-DD') AS promessa_data, promised_amount::float AS promessa_valor, debt_amount::float AS saldo,
            automatic, note, created_by, created_at FROM collection_contacts WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 100`, [p.id]);
  return {
    paciente: { nome: p.name, prontuario: p.medical_record, tem_whatsapp: !!p.phone_whatsapp },
    situacao: d ?? null,
    contas: contas.map((c: any) => ({ id: c.id, atendimento: c.protocol, data: c.data, procedimento: c.procedimento, valor: c.valor,
                                      desconto: c.desconto || null, motivo_desconto: c.discount_reason })),
    contatos: cs.map((c: any) => ({ canal: c.channel, resultado: c.outcome, promessa_data: c.promessa_data, promessa_valor: c.promessa_valor, saldo: c.saldo,
                                    automatico: c.automatic, observacao: c.note, por: c.created_by, em: c.created_at })),
  };
}

const saldo = async (db: Db, ctx: Ctx, pacienteId: string) => (await devedores(db, ctx, pacienteId))[0]?.total ?? 0;

export async function registrarContato(db: Db, ctx: Ctx, prontuario: string, b: z.infer<typeof contatoSchema>) {
  const p = await paciente(db, prontuario);
  const s = await saldo(db, ctx, p.id);
  if (!s) throw new AppError(422, 'SEM_DIVIDA', 'O paciente não tem atendimento particular em aberto');
  if (b.promessa_data && b.promessa_data < hojeDe(ctx)) throw new AppError(422, 'PROMESSA_NO_PASSADO', 'A data prometida não pode ser passada');
  if (b.promessa_valor && b.promessa_valor > s + 0.004) throw new AppError(422, 'PROMESSA_ACIMA_DO_SALDO', `O saldo em aberto é ${brl(s)}`);
  await db.query(
    `INSERT INTO collection_contacts (tenant_id, patient_id, channel, outcome, promised_on, promised_amount, debt_amount, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [ctx.tenantId, p.id, b.canal, b.resultado, b.promessa_data ?? null, b.promessa_valor ?? null, s, b.observacao || null, ator(ctx)]);
  await audit(db, ctx, { entity: 'patient', entityId: p.id, action: 'contato_cobranca', diff: { canal: b.canal, resultado: b.resultado, promessa_data: b.promessa_data } });
  return detalhe(db, ctx, prontuario);
}

/** Mensagem do lembrete: valor e datas, sem procedimento (dado de saúde fica fora do WhatsApp). */
async function lembrar(db: Db, ctx: Ctx, d: Awaited<ReturnType<typeof devedores>>[number], telefone: string) {
  const { rows: [t] } = await db.query(`SELECT name FROM tenants WHERE id = $1`, [ctx.tenantId]);
  const nome = d.paciente.split(' ')[0];
  const msg = `💳 *Pagamento em aberto*\nOlá, ${nome}! Consta em aberto ${brl(d.total)} de ${d.atendimentos === 1 ? 'atendimento particular' : `${d.atendimentos} atendimentos particulares`}`
    + ` desde ${br(d.desde)} no ${t.name}.\nVocê pode pagar na recepção (Pix, cartão ou dinheiro) ou responder aqui para combinarmos. Se já pagou, desconsidere.`;
  await enqueue(db, ctx.tenantId, 'billing.reminder', {
    paciente: { nome: d.paciente, telefone, prontuario: d.prontuario }, valor_em_aberto: d.total, atendimentos: d.atendimentos, desde: d.desde,
    mensagem_whatsapp: msg,
  });
  await db.query(
    `INSERT INTO collection_contacts (tenant_id, patient_id, channel, outcome, debt_amount, automatic, created_by) VALUES ($1,$2,'whatsapp','lembrete',$3,true,$4)`,
    [ctx.tenantId, d.paciente_id, d.total, ator(ctx)]);
  return msg;
}

export async function enviarLembrete(db: Db, ctx: Ctx, prontuario: string) {
  const p = await paciente(db, prontuario);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('cobranca:' || $1))`, [p.id]);
  const [d] = await devedores(db, ctx, p.id);
  if (!d) throw new AppError(422, 'SEM_DIVIDA', 'O paciente não tem atendimento particular em aberto');
  if (!p.phone_whatsapp) throw new AppError(422, 'SEM_WHATSAPP', 'Paciente sem WhatsApp cadastrado');
  if ((await semConsentimento(db, [p.id], 'whatsapp_nao_essencial')).size)
    throw new AppError(422, 'OPOSICAO_WHATSAPP', 'O paciente se opôs a mensagens não essenciais pelo WhatsApp (LGPD): cobre por outro canal');
  if (d.ultimo_lembrete && Date.now() - new Date(d.ultimo_lembrete).getTime() < INTERVALO_LEMBRETE_DIAS * 864e5)
    throw new AppError(409, 'LEMBRETE_RECENTE', `Já houve lembrete nos últimos ${INTERVALO_LEMBRETE_DIAS} dias`);
  const msg = await lembrar(db, ctx, d, p.phone_whatsapp);
  return { enviado: true, mensagem_whatsapp: msg };
}

/** Régua: lembrete para quem deve há `dias_minimos` ou mais, sem lembrete no intervalo, sem promessa em dia e sem contestação. */
export async function regua(db: Db, ctx: Ctx, b: z.infer<typeof reguaSchema>) {
  if (!b.simular) await db.query(`SELECT pg_advisory_xact_lock(hashtext('cobranca:regua:' || $1))`, [ctx.tenantId]);
  const todos = await devedores(db, ctx);
  const corte = Date.now() - b.intervalo_dias * 864e5;
  const oposicao = await semConsentimento(db, todos.map((d) => d.paciente_id), 'whatsapp_nao_essencial');
  const motivo = (d: (typeof todos)[number]) => (d.dias < b.dias_minimos ? 'recente' : !d.tem_whatsapp ? 'sem_whatsapp' : oposicao.has(d.paciente_id) ? 'oposicao_lgpd' : d.contestacao ? 'contestacao'
    : d.promessa?.situacao === 'em_dia' ? 'promessa_em_dia' : d.ultimo_lembrete && new Date(d.ultimo_lembrete).getTime() > corte ? 'lembrete_recente' : null);
  const alvo = todos.filter((d) => !motivo(d));
  const fora: Record<string, number> = {};
  for (const d of todos) { const m = motivo(d); if (m) fora[m] = (fora[m] ?? 0) + 1; }
  if (!b.simular) {
    const ids = alvo.map((d) => d.paciente_id);
    const { rows } = await db.query(`SELECT id, phone_whatsapp FROM patients WHERE id = ANY($1::uuid[])`, [ids]);
    const tel = new Map(rows.map((r: any) => [r.id, r.phone_whatsapp]));
    for (const d of alvo) await lembrar(db, ctx, d, tel.get(d.paciente_id));
    if (alvo.length) await audit(db, ctx, { entity: 'tenant', entityId: ctx.tenantId, action: 'regua_cobranca', diff: { enviados: alvo.length, dias_minimos: b.dias_minimos, intervalo_dias: b.intervalo_dias } });
  }
  return { simulacao: b.simular, enviados: b.simular ? 0 : alvo.length, alvo: alvo.length, valor: r2(alvo.reduce((s, d) => s + d.total, 0)), fora_da_regua: fora,
           pacientes: alvo.map((d) => ({ paciente: d.paciente, prontuario: d.prontuario, total: d.total, dias: d.dias })) };
}

/** Desconto negociado no atendimento particular pendente. */
export async function darDesconto(db: Db, ctx: Ctx, registroId: string, b: z.infer<typeof descontoSchema>) {
  const { rows: [f] } = await db.query(
    `SELECT f.status, f.amount_expected::float AS v, f.discount_amount::float AS d, f.discount_reason, f.patient_id FROM financial_records f WHERE f.id = $1 FOR UPDATE`, [registroId]);
  if (!f) throw notFound('Conta do atendimento');
  if (f.status !== 'particular_pendente') throw new AppError(409, 'TRANSICAO_INVALIDA', 'Desconto só em atendimento particular pendente');
  if (b.valor >= f.v) throw new AppError(422, 'DESCONTO_INVALIDO', 'O desconto deve ser menor que o valor em aberto');
  const original = f.v + f.d, totalDesc = r2(f.d + b.valor), pct = totalDesc / original * 100;
  if (pct > DESCONTO_MAX_FATURAMENTO + 1e-9 && ctx.role !== 'admin')
    throw new AppError(403, 'DESCONTO_ACIMA_DO_LIMITE', `Desconto acima de ${DESCONTO_MAX_FATURAMENTO}% do valor só com o administrador`);
  const motivo = f.discount_reason ? `${f.discount_reason} | ${b.motivo}` : b.motivo;
  await db.query(`UPDATE financial_records SET amount_expected = amount_expected - $2, discount_amount = $3, discount_reason = $4 WHERE id = $1`,
    [registroId, b.valor, totalDesc, motivo.slice(0, 1000)]);
  await audit(db, ctx, { entity: 'financial_record', entityId: registroId, action: 'desconto', reason: b.motivo,
                         diff: { de: f.v, para: r2(f.v - b.valor), desconto: b.valor, desconto_total: totalDesc, percentual: r2(pct) } });
  return { id: registroId, valor_original: r2(original), desconto: totalDesc, percentual: r2(pct), valor: r2(f.v - b.valor) };
}
