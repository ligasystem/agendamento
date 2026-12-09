/**
 * Planejamento Estratégico: planos de ação 5W2H (ADR-045).
 *  - plano PL-AAAA-NNNNNN (admin): título, objetivo, origem (planejamento, auditoria, acreditação, ouvidoria, segurança
 *    do paciente, indicador, outros) com referência opcional, responsável e período;
 *  - ação 5W2H (admin): o quê, por quê, onde, quem, quando (dentro do período do plano), como, quanto;
 *  - andamento (progresso 0–99 com nota), conclusão com evidência e custo real, reprogramação (admin, com motivo e
 *    contagem; o prazo original fica guardado), cancelamento (admin, com motivo);
 *  - plano concluído (admin) quando todas as ações estão concluídas ou canceladas (ao menos uma concluída), com balanço;
 *    cancelado (admin) cancela as ações abertas;
 *  - painel: ações abertas, atrasadas, vencendo em 7 dias, % concluídas no prazo original, por responsável e por origem, custo.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const somaDias = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const diasEntre = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const reais = z.number().finite().nonnegative().max(100_000_000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'no máximo 2 casas decimais');
const ORIGENS = ['planejamento', 'auditoria', 'acreditacao', 'ouvidoria', 'seguranca_paciente', 'indicador', 'outros'] as const;

export const planoSchema = z.object({
  titulo: texto(5, 120), objetivo: texto(10, 1000), origem: z.enum(ORIGENS), referencia: texto(2, 60).optional(),
  responsavel: texto(3, 120), inicio: dia, fim: dia,
}).refine((b) => b.fim >= b.inicio, { message: 'o fim é antes do início', path: ['fim'] });
export const acaoSchema = z.object({
  o_que: texto(5, 300), por_que: texto(5, 500), onde: texto(2, 120), quem: texto(3, 120), prazo: dia, como: texto(5, 1000), quanto: reais.default(0),
});
export const andamentoSchema = z.object({ progresso: z.number().int().min(0).max(99), nota: texto(10, 1000) });
export const conclusaoSchema = z.object({ evidencia: texto(10, 1000), custo_real: reais.optional() });
export const reprogramacaoSchema = z.object({ prazo: dia, motivo: texto(10, 500) });
export const motivoSchema = z.object({ motivo: texto(10, 1000) });
export const balancoSchema = z.object({ balanco: texto(10, 2000) });
export const listaSchema = z.object({ situacao: z.enum(['ativo', 'concluido', 'cancelado', 'todos']).default('ativo') });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}
async function registro(db: Db, ctx: Ctx, actionId: string, kind: string, note: string, progress: number | null = null) {
  await db.query(`INSERT INTO plan_action_updates (tenant_id, action_id, kind, progress, note, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
    [ctx.tenantId, actionId, kind, progress, note, ator(ctx)]);
}

function acaoView(a: any, hoje: string) {
  const prazo = ymd(a.due_on)!, aberta = a.status === 'pendente' || a.status === 'em_andamento';
  const concl = ymd(a.done_on);
  return {
    id: a.id, numero: a.seq, o_que: a.what, por_que: a.why, onde: a.where_at, quem: a.who, prazo, prazo_original: ymd(a.original_due_on), como: a.how,
    quanto: { previsto: Number(a.cost_planned), realizado: a.cost_actual == null ? null : Number(a.cost_actual) },
    situacao: a.status, progresso: a.progress, reprogramacoes: a.reschedules,
    atrasada: aberta && prazo < hoje, dias_atraso: aberta && prazo < hoje ? diasEntre(prazo, hoje) : 0,
    conclusao: concl ? { em: concl, por: a.done_by, evidencia: a.evidence, no_prazo_original: concl <= ymd(a.original_due_on)! } : null,
    motivo_cancelamento: a.cancel_reason,
  };
}
function planoView(p: any, acoes: any[]) {
  const validas = acoes.filter((a) => a.situacao !== 'cancelada');
  const concluidas = validas.filter((a) => a.situacao === 'concluida').length;
  return {
    id: p.id, codigo: p.code, titulo: p.title, objetivo: p.objective, origem: p.origin, referencia: p.origin_ref, responsavel: p.owner,
    inicio: ymd(p.starts_on), fim: ymd(p.ends_on), situacao: p.status,
    resumo: { acoes: validas.length, concluidas, atrasadas: acoes.filter((a) => a.atrasada).length,
              concluido_pct: validas.length ? Math.round((concluidas / validas.length) * 100) : 0,
              progresso_medio: validas.length ? Math.round(validas.reduce((s, a) => s + a.progresso, 0) / validas.length) : 0,
              custo_previsto: validas.reduce((s, a) => s + a.quanto.previsto, 0),
              custo_realizado: validas.reduce((s, a) => s + (a.quanto.realizado ?? 0), 0) },
    encerramento: p.closed_at ? { por: p.closed_by, em: p.closed_at, nota: p.closed_note } : null,
  };
}

export async function obterPlano(db: Db, ctx: Ctx, id: string) {
  const hoje = hojeDe(ctx);
  const { rows: [p] } = await db.query(`SELECT * FROM action_plans WHERE id = $1`, [id]);
  if (!p) throw notFound('Plano');
  const { rows: as } = await db.query(`SELECT * FROM plan_actions WHERE plan_id = $1 ORDER BY seq`, [id]);
  const { rows: up } = await db.query(
    `SELECT u.action_id, u.kind, u.progress, u.note, u.created_by, u.created_at FROM plan_action_updates u JOIN plan_actions a ON a.id = u.action_id
      WHERE a.plan_id = $1 ORDER BY u.created_at DESC, u.id`, [id]);
  const acoes = as.map((a: any) => ({ ...acaoView(a, hoje),
    historico: up.filter((u: any) => u.action_id === a.id).map((u: any) => ({ tipo: u.kind, progresso: u.progress, nota: u.note, por: u.created_by, em: u.created_at })) }));
  return { ...planoView(p, acoes), acoes };
}

export async function criarPlano(db: Db, ctx: Ctx, b: z.infer<typeof planoSchema>) {
  if (b.fim < hojeDe(ctx)) throw new AppError(422, 'PLANO_NO_PASSADO', 'O período do plano já terminou');
  const codigo = await contador(db, ctx, 'PL');
  const { rows: [p] } = await db.query(
    `INSERT INTO action_plans (tenant_id, code, title, objective, origin, origin_ref, owner, starts_on, ends_on, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [ctx.tenantId, codigo, b.titulo, b.objetivo, b.origem, b.referencia ?? null, b.responsavel, b.inicio, b.fim, ator(ctx)]);
  await audit(db, ctx, { entity: 'action_plan', entityId: p.id, action: 'inclusao', newStatus: 'ativo', diff: { codigo, ...b } });
  return obterPlano(db, ctx, p.id);
}

async function planoAtivo(db: Db, id: string) {
  const { rows: [p] } = await db.query(`SELECT * FROM action_plans WHERE id = $1 FOR UPDATE`, [id]);
  if (!p) throw notFound('Plano');
  if (p.status !== 'ativo') throw new AppError(409, 'PLANO_ENCERRADO', `O plano ${p.code} está ${p.status}`);
  return p;
}
const dentroDoPlano = (p: any, prazo: string) => {
  if (prazo < ymd(p.starts_on)! || prazo > ymd(p.ends_on)!)
    throw new AppError(422, 'PRAZO_FORA_DO_PLANO', `O prazo deve ficar entre ${ymd(p.starts_on)} e ${ymd(p.ends_on)} (período do plano)`);
};

export async function adicionarAcao(db: Db, ctx: Ctx, planId: string, b: z.infer<typeof acaoSchema>) {
  const p = await planoAtivo(db, planId);
  dentroDoPlano(p, b.prazo);
  const { rows: [m] } = await db.query(`SELECT coalesce(max(seq), 0)::int + 1 AS n FROM plan_actions WHERE plan_id = $1`, [planId]);
  const { rows: [a] } = await db.query(
    `INSERT INTO plan_actions (tenant_id, plan_id, seq, what, why, where_at, who, due_on, original_due_on, how, cost_planned, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11) RETURNING id`,
    [ctx.tenantId, planId, m.n, b.o_que, b.por_que, b.onde, b.quem, b.prazo, b.como, b.quanto, ator(ctx)]);
  await registro(db, ctx, a.id, 'criacao', `Ação ${m.n} criada · prazo ${b.prazo}`, 0);
  await audit(db, ctx, { entity: 'plan_action', entityId: a.id, action: 'inclusao', newStatus: 'pendente', diff: { plano: p.code, ...b } });
  return obterPlano(db, ctx, planId);
}

async function acaoAberta(db: Db, id: string) {
  const { rows: [a] } = await db.query(`SELECT a.*, p.status AS plan_status, p.code, p.starts_on, p.ends_on FROM plan_actions a JOIN action_plans p ON p.id = a.plan_id WHERE a.id = $1 FOR UPDATE OF a`, [id]);
  if (!a) throw notFound('Ação');
  if (a.plan_status !== 'ativo') throw new AppError(409, 'PLANO_ENCERRADO', `O plano ${a.code} está ${a.plan_status}`);
  if (!['pendente', 'em_andamento'].includes(a.status)) throw new AppError(409, 'ACAO_ENCERRADA', `A ação ${a.seq} está ${a.status}`);
  return a;
}

export async function andamento(db: Db, ctx: Ctx, id: string, b: z.infer<typeof andamentoSchema>) {
  const a = await acaoAberta(db, id);
  await db.query(`UPDATE plan_actions SET status = 'em_andamento', progress = $2 WHERE id = $1`, [id, b.progresso]);
  await registro(db, ctx, id, 'andamento', b.nota, b.progresso);
  return obterPlano(db, ctx, a.plan_id);
}

export async function concluir(db: Db, ctx: Ctx, id: string, b: z.infer<typeof conclusaoSchema>) {
  const a = await acaoAberta(db, id);
  const hoje = hojeDe(ctx);
  await db.query(`UPDATE plan_actions SET status = 'concluida', progress = 100, evidence = $2, cost_actual = $3, done_on = $4, done_by = $5 WHERE id = $1`,
    [id, b.evidencia, b.custo_real ?? null, hoje, ator(ctx)]);
  await registro(db, ctx, id, 'conclusao', b.evidencia, 100);
  await audit(db, ctx, { entity: 'plan_action', entityId: id, action: 'conclusao', oldStatus: a.status, newStatus: 'concluida',
                         diff: { plano: a.code, acao: a.seq, no_prazo_original: hoje <= ymd(a.original_due_on)!, custo_real: b.custo_real ?? null } });
  return obterPlano(db, ctx, a.plan_id);
}

export async function reprogramar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof reprogramacaoSchema>) {
  const a = await acaoAberta(db, id);
  if (b.prazo <= ymd(a.due_on)!) throw new AppError(422, 'PRAZO_NAO_POSTERGA', 'O novo prazo deve ser depois do atual');
  if (b.prazo < hojeDe(ctx)) throw new AppError(422, 'PRAZO_NO_PASSADO', 'O novo prazo já passou');
  dentroDoPlano(a, b.prazo);
  await db.query(`UPDATE plan_actions SET due_on = $2, reschedules = reschedules + 1 WHERE id = $1`, [id, b.prazo]);
  await registro(db, ctx, id, 'reprogramacao', `${ymd(a.due_on)} → ${b.prazo}: ${b.motivo}`);
  await audit(db, ctx, { entity: 'plan_action', entityId: id, action: 'reprogramacao', reason: b.motivo, diff: { de: ymd(a.due_on), para: b.prazo } });
  return obterPlano(db, ctx, a.plan_id);
}

export async function cancelarAcao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const a = await acaoAberta(db, id);
  await db.query(`UPDATE plan_actions SET status = 'cancelada', cancel_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await registro(db, ctx, id, 'cancelamento', b.motivo);
  await audit(db, ctx, { entity: 'plan_action', entityId: id, action: 'cancelamento', oldStatus: a.status, newStatus: 'cancelada', reason: b.motivo });
  return obterPlano(db, ctx, a.plan_id);
}

export async function concluirPlano(db: Db, ctx: Ctx, id: string, b: z.infer<typeof balancoSchema>) {
  const p = await planoAtivo(db, id);
  const { rows: [c] } = await db.query(
    `SELECT count(*) FILTER (WHERE status IN ('pendente','em_andamento'))::int AS abertas, count(*) FILTER (WHERE status = 'concluida')::int AS concluidas
       FROM plan_actions WHERE plan_id = $1`, [id]);
  if (c.abertas) throw new AppError(422, 'ACOES_ABERTAS', `Ainda há ${c.abertas} ação(ões) em aberto`);
  if (!c.concluidas) throw new AppError(422, 'SEM_ACAO_CONCLUIDA', 'Plano sem ação concluída: cancele o plano');
  await db.query(`UPDATE action_plans SET status = 'concluido', closed_by = $2, closed_at = now(), closed_note = $3 WHERE id = $1`, [id, ator(ctx), b.balanco]);
  await audit(db, ctx, { entity: 'action_plan', entityId: id, action: 'conclusao', oldStatus: 'ativo', newStatus: 'concluido', reason: b.balanco });
  return obterPlano(db, ctx, id);
}

export async function cancelarPlano(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  await planoAtivo(db, id);
  const { rows: abertas } = await db.query(`UPDATE plan_actions SET status = 'cancelada', cancel_reason = $2 WHERE plan_id = $1 AND status IN ('pendente','em_andamento') RETURNING id`,
    [id, `Plano cancelado: ${b.motivo}`]);
  for (const a of abertas) await registro(db, ctx, a.id, 'cancelamento', `Plano cancelado: ${b.motivo}`);
  await db.query(`UPDATE action_plans SET status = 'cancelado', closed_by = $2, closed_at = now(), closed_note = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'action_plan', entityId: id, action: 'cancelamento', oldStatus: 'ativo', newStatus: 'cancelado', reason: b.motivo, diff: { acoes_canceladas: abertas.length } });
  return obterPlano(db, ctx, id);
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const hoje = hojeDe(ctx);
  const { rows: ps } = await db.query(`SELECT * FROM action_plans WHERE ($1 = 'todos' OR status = $1) ORDER BY status = 'ativo' DESC, ends_on, created_at DESC LIMIT 200`, [q.situacao]);
  const { rows: as } = await db.query(`SELECT * FROM plan_actions WHERE plan_id = ANY($1)`, [ps.map((p: any) => p.id)]);
  return { planos: ps.map((p: any) => planoView(p, as.filter((a: any) => a.plan_id === p.id).map((a: any) => acaoView(a, hoje)))) };
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx), em7 = somaDias(hoje, 7);
  const { rows } = await db.query(
    `SELECT a.*, p.code, p.title, p.origin FROM plan_actions a JOIN action_plans p ON p.id = a.plan_id
      WHERE p.status = 'ativo' OR a.done_on >= $1::date - 365`, [hoje]);
  const ativos = rows.filter((r: any) => ['pendente', 'em_andamento'].includes(r.status));
  const view = (r: any) => ({ ...acaoView(r, hoje), plano: { id: r.plan_id, codigo: r.code, titulo: r.title } });
  const abertas = ativos.map(view);
  const concl = rows.filter((r: any) => r.status === 'concluida');
  const noPrazo = concl.filter((r: any) => ymd(r.done_on)! <= ymd(r.original_due_on)!).length;
  const resp = new Map<string, { quem: string; abertas: number; atrasadas: number }>();
  for (const a of abertas) {
    const k = a.quem.toLowerCase(); const x = resp.get(k) ?? { quem: a.quem, abertas: 0, atrasadas: 0 };
    x.abertas++; if (a.atrasada) x.atrasadas++; resp.set(k, x);
  }
  const { rows: orig } = await db.query(
    `SELECT origin, count(*)::int AS planos FROM action_plans WHERE status = 'ativo' GROUP BY 1 ORDER BY 2 DESC`);
  const { rows: [pl] } = await db.query(`SELECT count(*) FILTER (WHERE status = 'ativo')::int AS ativos FROM action_plans`);
  return {
    planos_ativos: pl.ativos, acoes_abertas: abertas.length, atrasadas: abertas.filter((a) => a.atrasada).length,
    vencem_em_7_dias: abertas.filter((a) => !a.atrasada && a.prazo <= em7).length,
    concluidas_12_meses: concl.length, no_prazo_original_pct: concl.length ? Math.round((noPrazo / concl.length) * 1000) / 10 : null,
    custo: { previsto: rows.filter((r: any) => r.status !== 'cancelada').reduce((s: number, r: any) => s + Number(r.cost_planned), 0),
             realizado: concl.reduce((s: number, r: any) => s + Number(r.cost_actual ?? 0), 0) },
    por_responsavel: [...resp.values()].sort((a, b) => b.atrasadas - a.atrasadas || b.abertas - a.abertas),
    por_origem: orig.map((o: any) => ({ origem: o.origin, planos: o.planos })),
    proximas: abertas.sort((a, b) => a.prazo.localeCompare(b.prazo)).slice(0, 30),
  };
}
