/**
 * Honorários médicos (ADR-080).
 *  - Regra por profissional, com procedimento e convênio opcionais e vigência (`valid_from`). Vale a mais específica
 *    (procedimento + convênio > procedimento > convênio > geral) e, entre iguais, a de vigência mais recente até a data
 *    do atendimento. Regra não se edita: encerra-se e cria-se outra.
 *  - Base "producao": % do valor previsto do atendimento realizado (ou valor fixo por atendimento), uma vez só.
 *    Base "recebido": % do que entrou (convênio: pagamentos dos demonstrativos com crédito até o fim do mês, já sem a
 *    glosa; particular: a conta paga). Cada apuração paga só a diferença desde a anterior; estorno vira desconto.
 *  - A apuração do mês grava o extrato (itens por atendimento) e lança o título em contas a pagar (categoria serviços),
 *    que a integração contábil já leva ao resultado. Cancelar (admin) cancela o título se ainda não pago e devolve os
 *    atendimentos para a próxima apuração.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { cancelarTitulo, lancarTitulo, retencoesSchema } from './contasPagar.js';

const r2 = (v: number) => Math.round(v * 100) / 100;
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const fimDoMes = (c: string) => { const [a, m] = c.split('-').map(Number); return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10); };
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const competencia = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use AAAA-MM');
const mmaa = (c: string) => `${c.slice(5)}/${c.slice(0, 4)}`;
const brl = (v: number) => `R$ ${v.toFixed(2).replace('.', ',')}`;

export const regraSchema = z.object({
  profissional_id: z.string().uuid(),
  procedimento_id: z.string().uuid().optional(),
  convenio_id: z.string().uuid().optional(),
  base: z.enum(['producao', 'recebido']),
  tipo: z.enum(['percentual', 'fixo']),
  valor: z.number().positive().max(1_000_000).multipleOf(0.01),
  vigencia: dia,
  observacao: z.string().trim().max(300).optional(),
}).refine((r) => r.tipo !== 'percentual' || r.valor <= 100, { message: 'Percentual de até 100', path: ['valor'] })
  .refine((r) => r.tipo !== 'fixo' || r.base === 'producao', { message: 'Valor fixo é por atendimento realizado (base produção)', path: ['base'] });
export const listaRegrasSchema = z.object({ profissional_id: z.string().uuid().optional(), todas: z.enum(['true', 'false']).optional() });
export const encerrarRegraSchema = z.object({ motivo: z.string().trim().min(5).max(300) });
export const previaSchema = z.object({ competencia, profissional_id: z.string().uuid().optional() });
export const apurarSchema = z.object({
  competencia, vencimento: dia,
  profissionais: z.array(z.string().uuid()).min(1).max(500).optional(),   // sem a lista: todos com valor a pagar
  retencoes: retencoesSchema.optional(),                                  // médico PJ: IRRF, CSRF, ISS… sobre o bruto (ADR-081)
});
export const listaApuracoesSchema = z.object({ competencia: competencia.optional(), profissional_id: z.string().uuid().optional() });
export const cancelarApuracaoSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

// ------------------------------------------------------------------ regras
const REGRA_SELECT = `
  SELECT r.id, r.professional_id, r.procedure_id, r.insurer_id, r.base, r.kind, r.value::float AS value, to_char(r.valid_from, 'YYYY-MM-DD') AS valid_from,
         r.active, r.note, r.created_by, r.created_at, r.ended_by, r.ended_at,
         pf.name AS profissional, pr.code AS proc_code, pr.name AS procedimento, i.name AS convenio
    FROM fee_rules r JOIN professionals pf ON pf.id = r.professional_id
    LEFT JOIN procedures pr ON pr.id = r.procedure_id LEFT JOIN insurers i ON i.id = r.insurer_id`;
type Regra = { id: string; professional_id: string; procedure_id: string | null; insurer_id: string | null; base: 'producao' | 'recebido';
               kind: 'percentual' | 'fixo'; value: number; valid_from: string; procedimento?: string; convenio?: string };
const descRegra = (r: any) => `${r.kind === 'percentual' ? `${String(r.value).replace('.', ',')}% do ${r.base === 'producao' ? 'previsto' : 'recebido'}` : `${brl(r.value)} por atendimento`}${
  r.procedimento ? ` · ${r.procedimento}` : ''}${r.convenio ? ` · ${r.convenio}` : ''}`;
const visaoRegra = (r: any) => ({
  id: r.id, profissional_id: r.professional_id, profissional: r.profissional, procedimento_id: r.procedure_id, procedimento: r.procedimento, procedimento_codigo: r.proc_code,
  convenio_id: r.insurer_id, convenio: r.convenio, base: r.base, tipo: r.kind, valor: r.value, vigencia: r.valid_from, ativa: r.active, descricao: descRegra(r),
  observacao: r.note, criada_por: r.created_by, criada_em: r.created_at, encerrada_por: r.ended_by, encerrada_em: r.ended_at,
});

export async function listarRegras(db: Db, q: z.infer<typeof listaRegrasSchema>) {
  const { rows } = await db.query(`${REGRA_SELECT} WHERE ($1::uuid IS NULL OR r.professional_id = $1) AND ($2 OR r.active)
                                    ORDER BY pf.name, r.active DESC, pr.name NULLS FIRST, i.name NULLS FIRST, r.valid_from DESC LIMIT 1000`,
                                  [q.profissional_id ?? null, q.todas === 'true']);
  return { regras: rows.map(visaoRegra) };
}

export async function criarRegra(db: Db, ctx: Ctx, b: z.infer<typeof regraSchema>) {
  if (!(await db.query(`SELECT 1 FROM professionals WHERE id = $1`, [b.profissional_id])).rowCount) throw notFound('Profissional');
  if (b.procedimento_id && !(await db.query(`SELECT 1 FROM procedures WHERE id = $1`, [b.procedimento_id])).rowCount) throw notFound('Procedimento');
  if (b.convenio_id && !(await db.query(`SELECT 1 FROM insurers WHERE id = $1`, [b.convenio_id])).rowCount) throw notFound('Convênio');
  const { rows: [r] } = await db.query(
    `INSERT INTO fee_rules (tenant_id, professional_id, procedure_id, insurer_id, base, kind, value, valid_from, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
    [ctx.tenantId, b.profissional_id, b.procedimento_id ?? null, b.convenio_id ?? null, b.base, b.tipo, b.valor, b.vigencia, b.observacao ?? null, ator(ctx)]);
  if (!r) throw new AppError(409, 'REGRA_JA_EXISTE', 'Já há regra ativa para esse profissional, procedimento e convênio com a mesma vigência: encerre-a antes');
  const { rows: [n] } = await db.query(`${REGRA_SELECT} WHERE r.id = $1`, [r.id]);
  await audit(db, ctx, { entity: 'fee_rule', entityId: r.id, action: 'regra_honorario', diff: { profissional: n.profissional, regra: descRegra(n), vigencia: b.vigencia } });
  return visaoRegra(n);
}

export async function encerrarRegra(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarRegraSchema>) {
  const { rows: [r] } = await db.query(`${REGRA_SELECT} WHERE r.id = $1 FOR UPDATE OF r`, [id]);
  if (!r) throw notFound('Regra de honorário');
  if (!r.active) throw new AppError(409, 'REGRA_ENCERRADA', 'A regra já foi encerrada');
  await db.query(`UPDATE fee_rules SET active = false, ended_by = $2, ended_at = now(), note = coalesce(note || ' · ', '') || $3 WHERE id = $1`,
                 [id, ator(ctx), `Encerrada: ${b.motivo}`]);
  await audit(db, ctx, { entity: 'fee_rule', entityId: id, action: 'regra_honorario_encerrada', reason: b.motivo, diff: { profissional: r.profissional, regra: descRegra(r) } });
  const { rows: [n] } = await db.query(`${REGRA_SELECT} WHERE r.id = $1`, [id]);
  return visaoRegra(n);
}

/** A regra que vale para o atendimento: a mais específica e, entre iguais, a de vigência mais recente até a data. */
function regraDo(regras: Regra[], prof: string, proc: string, ins: string | null, data: string) {
  let melhor: Regra | null = null, nota = -1;
  for (const r of regras) {
    if (r.professional_id !== prof || r.valid_from > data) continue;
    if (r.procedure_id && r.procedure_id !== proc) continue;
    if (r.insurer_id && r.insurer_id !== ins) continue;
    const n = (r.procedure_id ? 2 : 0) + (r.insurer_id ? 1 : 0);
    if (n > nota || (n === nota && r.valid_from > melhor!.valid_from)) { melhor = r; nota = n; }
  }
  return melhor;
}

// ------------------------------------------------------------------ apuração
type Item = { conta_id: string; protocolo: string; data: string; paciente: string; procedimento: string; convenio: string | null;
              base: 'producao' | 'recebido'; base_valor: number; valor: number; regra_id: string; regra: string };

async function calcular(db: Db, ctx: Ctx, comp: string, profs: string[] | null) {
  const fim = fimDoMes(comp), ini = `${comp}-01`;
  const { rows: regras } = await db.query(`${REGRA_SELECT} WHERE r.active AND ($1::uuid[] IS NULL OR r.professional_id = ANY($1))`, [profs]);
  if (!regras.length) return { itens: new Map<string, Item[]>(), semRegra: [] as any[], nomes: new Map<string, string>() };
  const comRegra = [...new Set(regras.map((r: any) => r.professional_id))];
  // atendimentos realizados até o fim do mês, dos profissionais com regra, com o que já foi apurado e o recebido até o fim do mês
  const { rows } = await db.query(
    `SELECT f.id, f.amount_expected::float AS previsto, f.status::text AS status, f.insurer_id, i.kind::text AS kind, i.name AS convenio,
            a.professional_id, pf.name AS profissional, a.procedure_id, a.protocol, p.name AS paciente, pr.name AS procedimento,
            to_char((a.start_at AT TIME ZONE $3)::date, 'YYYY-MM-DD') AS data,
            EXISTS (SELECT 1 FROM fee_items x WHERE x.financial_record_id = f.id AND x.active AND x.base = 'producao') AS producao_apurada,
            coalesce((SELECT sum(x.base_amount) FROM fee_items x WHERE x.financial_record_id = f.id AND x.active AND x.base = 'recebido'), 0)::float AS recebido_apurado,
            CASE WHEN f.status = 'particular_pago' AND (f.billed_at AT TIME ZONE $3)::date <= $2 THEN f.amount_expected
                 ELSE coalesce((SELECT sum(pi.paid_amount) FROM insurer_payment_items pi JOIN insurer_payments ip ON ip.id = pi.payment_id
                                 WHERE pi.financial_record_id = f.id AND ip.status = 'registrado' AND ip.credit_date <= $2), 0) END::float AS recebido
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id AND a.status = 'realizado'
       JOIN professionals pf ON pf.id = a.professional_id JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id
       LEFT JOIN insurers i ON i.id = f.insurer_id
      WHERE a.professional_id = ANY($1::uuid[]) AND (a.start_at AT TIME ZONE $3)::date <= $2 AND f.status NOT IN ('cancelado','negado')
      ORDER BY pf.name, a.start_at`, [comRegra, fim, ctx.timezone]);
  const itens = new Map<string, Item[]>(), semRegra: any[] = [], nomes = new Map<string, string>();
  for (const c of rows) {
    nomes.set(c.professional_id, c.profissional);
    const r = regraDo(regras, c.professional_id, c.procedure_id, c.insurer_id, c.data);
    if (!r) {
      if (c.data >= ini) semRegra.push({ profissional_id: c.professional_id, profissional: c.profissional, conta_id: c.id, protocolo: c.protocol, data: c.data, procedimento: c.procedimento, convenio: c.convenio });
      continue;
    }
    let base: number;
    if (r.base === 'producao') {
      if (c.producao_apurada || !(c.previsto > 0)) continue;
      base = c.previsto;
    } else {
      base = r2(c.recebido - c.recebido_apurado);
      if (Math.abs(base) < 0.005) continue;
    }
    const valor = r2(r.kind === 'fixo' ? r.value : base * r.value / 100);
    const lista = itens.get(c.professional_id) ?? [];
    lista.push({ conta_id: c.id, protocolo: c.protocol, data: c.data, paciente: c.paciente, procedimento: c.procedimento, convenio: c.convenio,
                 base: r.base, base_valor: r2(base), valor, regra_id: r.id, regra: descRegra(r) });
    itens.set(c.professional_id, lista);
  }
  return { itens, semRegra, nomes };
}

function porProfissional(itens: Map<string, Item[]>, nomes: Map<string, string>) {
  return [...itens.entries()].map(([id, its]) => ({
    profissional_id: id, profissional: nomes.get(id)!, atendimentos: its.length, total: r2(its.reduce((s, i) => s + i.valor, 0)),
    producao: r2(its.filter((i) => i.base === 'producao').reduce((s, i) => s + i.valor, 0)),
    recebido: r2(its.filter((i) => i.base === 'recebido').reduce((s, i) => s + i.valor, 0)), itens: its,
  })).sort((a, b) => a.profissional.localeCompare(b.profissional));
}

export async function previa(db: Db, ctx: Ctx, q: z.infer<typeof previaSchema>) {
  const { itens, semRegra, nomes } = await calcular(db, ctx, q.competencia, q.profissional_id ? [q.profissional_id] : null);
  const { rows: ja } = await db.query(`SELECT s.professional_id, s.id, s.total::float AS total FROM fee_statements s WHERE s.competence = $1 AND s.status = 'fechado'`, [q.competencia]);
  const profs = porProfissional(itens, nomes).map((p) => ({ ...p, apuracao_do_mes: ja.find((x: any) => x.professional_id === p.profissional_id) ?? null }));
  return { competencia: q.competencia, profissionais: profs, total: r2(profs.reduce((s, p) => s + p.total, 0)),
           sem_regra: semRegra.slice(0, 200), sem_regra_total: semRegra.length };
}

export async function apurar(db: Db, ctx: Ctx, b: z.infer<typeof apurarSchema>) {
  if (b.competencia > hojeDe(ctx).slice(0, 7)) throw new AppError(422, 'COMPETENCIA_FUTURA', 'Só se apura competência já iniciada');
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('honorarios:' || $1))`, [ctx.tenantId]);
  const { itens, nomes } = await calcular(db, ctx, b.competencia, b.profissionais ?? null);
  const profs = porProfissional(itens, nomes);
  const { rows: ja } = await db.query(`SELECT s.professional_id, pf.name FROM fee_statements s JOIN professionals pf ON pf.id = s.professional_id
                                        WHERE s.competence = $1 AND s.status = 'fechado' AND ($2::uuid[] IS NULL OR s.professional_id = ANY($2)) ORDER BY pf.name`,
                                      [b.competencia, b.profissionais ?? null]);
  const jaApurados = new Set(ja.map((x: any) => x.professional_id));
  if (b.profissionais) {
    const repetidos = b.profissionais.filter((p) => jaApurados.has(p));
    if (repetidos.length) throw new AppError(409, 'APURACAO_JA_FECHADA', `Já há apuração de ${mmaa(b.competencia)} para ${repetidos.length} profissional(is): cancele-a antes`, repetidos);
  }
  const criadas: any[] = [], semValor: any[] = [];
  for (const p of profs) {
    if (jaApurados.has(p.profissional_id)) continue;
    if (p.total <= 0) { semValor.push({ profissional_id: p.profissional_id, profissional: p.profissional, total: p.total }); continue; }
    const t = await lancarTitulo(db, ctx, { descricao: `Honorários ${mmaa(b.competencia)} · ${p.profissional}`, categoria: 'servicos',
                                            documento: `HON-${b.competencia}`, valor: p.total, vencimento: b.vencimento, parcelas: 1,
                                            retencoes: b.retencoes });
    const payable = t.titulos[0].id;
    const { rows: [s] } = await db.query(
      `INSERT INTO fee_statements (tenant_id, professional_id, competence, total, item_count, due_date, payable_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [ctx.tenantId, p.profissional_id, b.competencia, p.total, p.itens.length, b.vencimento, payable, ator(ctx)]);
    await db.query(
      `INSERT INTO fee_items (tenant_id, statement_id, financial_record_id, rule_id, base, base_amount, fee_amount)
       SELECT $1, $2, x.conta, x.regra, x.base, x.base_valor, x.valor
         FROM jsonb_to_recordset($3::jsonb) AS x(conta uuid, regra uuid, base text, base_valor numeric, valor numeric)`,
      [ctx.tenantId, s.id, JSON.stringify(p.itens.map((i) => ({ conta: i.conta_id, regra: i.regra_id, base: i.base, base_valor: i.base_valor, valor: i.valor })))]);
    await audit(db, ctx, { entity: 'fee_statement', entityId: s.id, action: 'apuracao_honorarios', newStatus: 'fechado',
                           diff: { profissional: p.profissional, competencia: b.competencia, atendimentos: p.itens.length, total: p.total.toFixed(2), titulo: payable } });
    criadas.push({ id: s.id, profissional_id: p.profissional_id, profissional: p.profissional, atendimentos: p.itens.length, total: p.total, titulo_id: payable,
                  liquido: t.titulos[0].valor, retencoes: t.titulos[0].retencoes });
  }
  return { competencia: b.competencia, apuracoes: criadas, total: r2(criadas.reduce((s, c) => s + c.total, 0)), sem_valor: semValor,
           ja_apurados: ja.map((x: any) => x.name) };
}

const APURACAO_SELECT = `
  SELECT s.id, s.professional_id, pf.name AS profissional, pf.council AS conselho, s.competence, s.total::float AS total, s.item_count, to_char(s.due_date, 'YYYY-MM-DD') AS vencimento,
         s.status, s.created_by, s.created_at, s.canceled_by, s.canceled_at, s.cancel_reason, s.payable_id, t.status AS titulo_status,
         to_char(t.paid_on, 'YYYY-MM-DD') AS pago_em, t.paid_amount::float AS valor_pago
    FROM fee_statements s JOIN professionals pf ON pf.id = s.professional_id JOIN payables t ON t.id = s.payable_id`;
const visaoApuracao = (s: any) => ({
  id: s.id, profissional_id: s.professional_id, profissional: s.profissional, conselho: s.conselho, competencia: s.competence, total: s.total, atendimentos: s.item_count,
  vencimento: s.vencimento, situacao: s.status === 'cancelado' ? 'cancelada' : s.titulo_status === 'pago' ? 'paga' : s.titulo_status === 'cancelado' ? 'titulo_cancelado' : 'a_pagar',
  titulo: { id: s.payable_id, situacao: s.titulo_status, pago_em: s.pago_em, valor_pago: s.valor_pago },
  apurada_por: s.created_by, apurada_em: s.created_at, cancelada_por: s.canceled_by, cancelada_em: s.canceled_at, motivo_cancelamento: s.cancel_reason,
});

export async function listarApuracoes(db: Db, q: z.infer<typeof listaApuracoesSchema>) {
  const { rows } = await db.query(`${APURACAO_SELECT} WHERE ($1::text IS NULL OR s.competence = $1) AND ($2::uuid IS NULL OR s.professional_id = $2)
                                    ORDER BY s.competence DESC, pf.name, s.created_at DESC LIMIT 500`, [q.competencia ?? null, q.profissional_id ?? null]);
  return { apuracoes: rows.map(visaoApuracao) };
}

/** Extrato do profissional: a apuração com os atendimentos. */
export async function obterApuracao(db: Db, ctx: Ctx, id: string) {
  const { rows: [s] } = await db.query(`${APURACAO_SELECT} WHERE s.id = $1`, [id]);
  if (!s) throw notFound('Apuração de honorários');
  const { rows } = await db.query(
    `SELECT x.base, x.base_amount::float AS base_valor, x.fee_amount::float AS valor, x.active, f.id AS conta_id, a.protocol AS protocolo,
            to_char((a.start_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS data, p.name AS paciente, pr.name AS procedimento, i.name AS convenio,
            r.kind, r.value::float AS value, r.base AS r_base, rp.name AS r_proc, ri.name AS r_conv
       FROM fee_items x JOIN financial_records f ON f.id = x.financial_record_id JOIN appointments a ON a.id = f.appointment_id
       JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id LEFT JOIN insurers i ON i.id = f.insurer_id
       JOIN fee_rules r ON r.id = x.rule_id LEFT JOIN procedures rp ON rp.id = r.procedure_id LEFT JOIN insurers ri ON ri.id = r.insurer_id
      WHERE x.statement_id = $1 ORDER BY a.start_at`, [id, ctx.timezone]);
  return { ...visaoApuracao(s), itens: rows.map((i: any) => ({ conta_id: i.conta_id, protocolo: i.protocolo, data: i.data, paciente: i.paciente, procedimento: i.procedimento,
    convenio: i.convenio, base: i.base, base_valor: i.base_valor, valor: i.valor,
    regra: descRegra({ kind: i.kind, value: i.value, base: i.r_base, procedimento: i.r_proc, convenio: i.r_conv }) })) };
}

export async function cancelarApuracao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarApuracaoSchema>) {
  const { rows: [s] } = await db.query(`${APURACAO_SELECT} WHERE s.id = $1 FOR UPDATE OF s`, [id]);
  if (!s) throw notFound('Apuração de honorários');
  if (s.status === 'cancelado') throw new AppError(409, 'APURACAO_CANCELADA', 'A apuração já foi cancelada');
  if (s.titulo_status === 'pago') throw new AppError(409, 'HONORARIO_PAGO', `O título dos honorários já foi pago em ${s.pago_em}: lance a diferença na próxima apuração`);
  if (s.titulo_status === 'aberto') await cancelarTitulo(db, ctx, s.payable_id, { motivo: `Apuração de honorários cancelada: ${b.motivo}`.slice(0, 300) });
  await db.query(`UPDATE fee_items SET active = false WHERE statement_id = $1`, [id]);
  await db.query(`UPDATE fee_statements SET status = 'cancelado', canceled_by = $2, canceled_at = now(), cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'fee_statement', entityId: id, action: 'apuracao_honorarios_cancelada', oldStatus: 'fechado', newStatus: 'cancelado', reason: b.motivo,
                         diff: { profissional: s.profissional, competencia: s.competence, total: s.total.toFixed(2) } });
  return obterApuracao(db, ctx, id);
}
