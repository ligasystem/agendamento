/**
 * Manutenção de equipamentos: planos de preventiva/calibração e ordens de serviço (OS).
 * Uma OS com parada tira o equipamento da agenda por um bloqueio (schedule_blocks) no próprio equipamento,
 * então busca de horários, bot, LigaZap, encaixe e radioterapia deixam de oferecer o horário (slot_conflicts).
 * Concluir antes do previsto devolve o restante; cancelar devolve tudo. Agendamentos já marcados não são
 * cancelados: a resposta lista quem precisa ser remarcado. Concluir uma OS de plano atualiza a última execução.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { fmtLocal } from '../lib/format.js';
import { audit } from './audit.js';
import { afetados } from './bloqueios.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const instante = z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/, 'use AAAA-MM-DDTHH:MM (horário do hospital)')
  .refine((v) => { const d = new Date(`${v}:00Z`); return !isNaN(+d) && d.toISOString().startsWith(v); }, 'data inexistente');
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);

export const planoSchema = z.object({
  equipamento_id: z.string().uuid(),
  nome: texto(3, 120),
  tipo: z.enum(['preventiva', 'calibracao']).default('preventiva'),
  intervalo_dias: z.number().int().min(1).max(730),
  ultima_execucao: dia.optional(),
});
export const planoAtivoSchema = z.object({ ativo: z.boolean() });

export const osSchema = z.object({
  equipamento_id: z.string().uuid(),
  tipo: z.enum(['corretiva', 'preventiva', 'calibracao']),
  prioridade: z.enum(['baixa', 'media', 'alta', 'critica']).default('media'),
  descricao: texto(3, 500),
  plano_id: z.string().uuid().optional(),
  parada: z.object({ inicio: instante, previsao_fim: instante })
    .refine((p) => p.inicio < p.previsao_fim, 'a previsão de retorno deve vir depois do início da parada').optional(),
  tecnico: texto(2, 120).optional(),
  empresa: texto(2, 120).optional(),
}).refine((b) => !b.plano_id || b.tipo !== 'corretiva', 'OS de plano é preventiva ou calibração');
export const iniciarSchema = z.object({ tecnico: texto(2, 120).optional() });
export const prorrogarSchema = z.object({ previsao_fim: instante, motivo: texto(3, 200) });
export const concluirSchema = z.object({ solucao: texto(3, 1000), custo: z.number().min(0).max(10_000_000).optional(), tecnico: texto(2, 120).optional() });
export const cancelarSchema = z.object({ motivo: texto(3, 300) });
export const listaOsSchema = z.object({ situacao: z.enum(['abertas', 'concluidas', 'canceladas', 'todas']).default('abertas') });

const local = (ts: unknown, tz: string) => (ts ? fmtLocal(ts as Date, tz) : null);

/** Situação de cada equipamento agora: parado (parada em curso), parada programada (futura) ou operando. */
async function equipamentos(db: Db, ctx: Ctx) {
  const { rows } = await db.query(
    `SELECT e.id, e.name AS nome, e.modality AS modalidade, r.name AS sala,
            cur.code AS os_parado, cur.descricao AS motivo_parado, upper(cur.downtime) AS previsao_retorno,
            nxt.code AS os_programada, lower(nxt.downtime) AS programada_inicio, upper(nxt.downtime) AS programada_fim,
            (SELECT count(*)::int FROM maintenance_orders o WHERE o.equipment_id = e.id AND o.status IN ('aberta','em_andamento')) AS os_abertas
       FROM equipments e JOIN rooms r ON r.id = e.room_id
       LEFT JOIN LATERAL (SELECT o.code, o.description AS descricao, o.downtime FROM maintenance_orders o
                           WHERE o.equipment_id = e.id AND o.status IN ('aberta','em_andamento') AND o.downtime @> now()
                           ORDER BY upper(o.downtime) DESC LIMIT 1) cur ON true
       LEFT JOIN LATERAL (SELECT o.code, o.downtime FROM maintenance_orders o
                           WHERE o.equipment_id = e.id AND o.status IN ('aberta','em_andamento') AND lower(o.downtime) > now()
                           ORDER BY lower(o.downtime) LIMIT 1) nxt ON true
      WHERE e.active ORDER BY e.name`);
  return rows.map((e: any) => ({
    id: e.id, nome: e.nome, modalidade: e.modalidade, sala: e.sala, os_abertas: e.os_abertas,
    situacao: e.os_parado ? 'parado' : e.os_programada ? 'parada_programada' : 'operando',
    parado: e.os_parado ? { os: e.os_parado, motivo: e.motivo_parado, previsao_retorno: local(e.previsao_retorno, ctx.timezone) } : null,
    proxima_parada: e.os_programada ? { os: e.os_programada, inicio: local(e.programada_inicio, ctx.timezone), fim: local(e.programada_fim, ctx.timezone) } : null,
  }));
}

/** Planos com a próxima execução: vencida, a vencer (≤ 15 dias) ou em dia; "com OS" se já há OS aberta do plano. */
async function planos(db: Db, ctx: Ctx) {
  const { rows } = await db.query(
    `SELECT p.id, p.name AS nome, p.kind AS tipo, p.interval_days AS intervalo_dias, p.active AS ativo,
            to_char(p.last_done_on, 'YYYY-MM-DD') AS ultima_execucao,
            to_char(p.last_done_on + p.interval_days, 'YYYY-MM-DD') AS proxima,
            (p.last_done_on + p.interval_days) - (now() AT TIME ZONE $1)::date AS dias,
            e.id AS equipamento_id, e.name AS equipamento,
            (SELECT o.code FROM maintenance_orders o WHERE o.plan_id = p.id AND o.status IN ('aberta','em_andamento') LIMIT 1) AS os_aberta
       FROM maintenance_plans p JOIN equipments e ON e.id = p.equipment_id
      ORDER BY p.active DESC, (p.last_done_on + p.interval_days) NULLS FIRST, e.name`, [ctx.timezone]);
  return rows.map((p: any) => ({
    id: p.id, nome: p.nome, tipo: p.tipo, intervalo_dias: p.intervalo_dias, ativo: p.ativo,
    equipamento: { id: p.equipamento_id, nome: p.equipamento },
    ultima_execucao: p.ultima_execucao, proxima: p.proxima, dias_para_vencer: p.dias, os_aberta: p.os_aberta,
    situacao: !p.ativo ? 'inativo' : p.dias === null ? 'sem_registro' : p.dias < 0 ? 'vencida' : p.dias <= 15 ? 'a_vencer' : 'em_dia',
  }));
}

const SELECT_OS = `
  SELECT o.*, e.name AS equipamento, r.name AS sala, p.name AS plano,
         lower(o.downtime) AS parada_inicio, upper(o.downtime) AS parada_fim
    FROM maintenance_orders o JOIN equipments e ON e.id = o.equipment_id JOIN rooms r ON r.id = e.room_id
    LEFT JOIN maintenance_plans p ON p.id = o.plan_id`;

function visao(o: any, tz: string) {
  const horas = o.parada_inicio && o.parada_fim ? Math.round((+new Date(o.parada_fim) - +new Date(o.parada_inicio)) / 36e5 * 10) / 10 : null;
  return {
    id: o.id, codigo: o.code, situacao: o.status, tipo: o.kind, prioridade: o.priority, descricao: o.description,
    equipamento: { id: o.equipment_id, nome: o.equipamento, sala: o.sala },
    plano: o.plan_id ? { id: o.plan_id, nome: o.plano } : null,
    parada: o.parada_inicio ? { inicio: local(o.parada_inicio, tz), fim: local(o.parada_fim, tz), horas } : null,
    tecnico: o.technician, empresa: o.vendor, solucao: o.solution, custo: o.cost === null ? null : Number(o.cost),
    motivo_cancelamento: o.cancel_reason, iniciada_em: local(o.started_at, tz), concluida_em: local(o.finished_at, tz),
    aberta_por: o.created_by, aberta_em: local(o.created_at, tz),
  };
}

export async function painelManutencao(db: Db, ctx: Ctx, q: z.infer<typeof listaOsSchema>) {
  const filtro = { abertas: `o.status IN ('aberta','em_andamento')`, concluidas: `o.status = 'concluida'`,
                   canceladas: `o.status = 'cancelada'`, todas: 'true' }[q.situacao];
  const { rows } = await db.query(`${SELECT_OS} WHERE ${filtro}
    ORDER BY (o.status IN ('aberta','em_andamento')) DESC,
             CASE o.priority WHEN 'critica' THEN 0 WHEN 'alta' THEN 1 WHEN 'media' THEN 2 ELSE 3 END, o.created_at DESC LIMIT 200`);
  return { equipamentos: await equipamentos(db, ctx), planos: await planos(db, ctx), ordens: rows.map((o: any) => visao(o, ctx.timezone)) };
}

async function obter(db: Db, id: string, lock = false) {
  const { rows: [o] } = await db.query(`${SELECT_OS} WHERE o.id = $1${lock ? ' FOR UPDATE OF o' : ''}`, [id]);
  if (!o) throw notFound('Ordem de serviço');
  return o;
}

export async function obterOs(db: Db, ctx: Ctx, id: string) {
  const o = await obter(db, id);
  return { ...visao(o, ctx.timezone), agendamentos_afetados: o.block_id ? await afetados(db, [o.block_id]) : [] };
}

export async function criarPlano(db: Db, ctx: Ctx, b: z.infer<typeof planoSchema>) {
  const eq = (await db.query(`SELECT name FROM equipments WHERE id = $1`, [b.equipamento_id])).rows[0];
  if (!eq) throw notFound('Equipamento');
  const { rows: [p] } = await db.query(
    `INSERT INTO maintenance_plans (tenant_id, equipment_id, name, kind, interval_days, last_done_on, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ctx.tenantId, b.equipamento_id, b.nome, b.tipo, b.intervalo_dias, b.ultima_execucao ?? null, `${ctx.actorName} (${ctx.role})`]);
  await audit(db, ctx, { entity: 'maintenance_plan', entityId: p.id, action: 'criacao', diff: { ...b, equipamento: eq.name } });
  return (await planos(db, ctx)).find((x) => x.id === p.id);
}

export async function ativarPlano(db: Db, ctx: Ctx, id: string, b: z.infer<typeof planoAtivoSchema>) {
  const { rows: [p] } = await db.query(`UPDATE maintenance_plans SET active = $2 WHERE id = $1 RETURNING id`, [id, b.ativo]);
  if (!p) throw notFound('Plano de manutenção');
  await audit(db, ctx, { entity: 'maintenance_plan', entityId: id, action: b.ativo ? 'reativacao' : 'desativacao' });
  return (await planos(db, ctx)).find((x) => x.id === id);
}

async function proximoCodigo(db: Db, ctx: Ctx) {
  const ano = (await db.query(`SELECT to_char(now() AT TIME ZONE $1, 'YYYY') AS y`, [ctx.timezone])).rows[0].y;
  const { rows: [c] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `os_${ano}`]);
  return `OS-${ano}-${String(c.value).padStart(6, '0')}`;
}

const motivoBloqueio = (codigo: string, descricao: string) => `Manutenção ${codigo}: ${descricao}`.slice(0, 200);

export async function abrirOs(db: Db, ctx: Ctx, b: z.infer<typeof osSchema>) {
  const eq = (await db.query(`SELECT id, name FROM equipments WHERE id = $1`, [b.equipamento_id])).rows[0];
  if (!eq) throw notFound('Equipamento');
  if (b.plano_id) {
    const p = (await db.query(`SELECT equipment_id FROM maintenance_plans WHERE id = $1`, [b.plano_id])).rows[0];
    if (!p) throw notFound('Plano de manutenção');
    if (p.equipment_id !== b.equipamento_id) throw new AppError(422, 'PLANO_DE_OUTRO_EQUIPAMENTO', 'O plano é de outro equipamento');
    const aberta = (await db.query(`SELECT code FROM maintenance_orders WHERE plan_id = $1 AND status IN ('aberta','em_andamento')`, [b.plano_id])).rows[0];
    if (aberta) throw new AppError(409, 'OS_DO_PLANO_ABERTA', `Já existe a ${aberta.code} aberta para este plano`);
  }
  const codigo = await proximoCodigo(db, ctx);
  let downtime: string | null = null, blockId: string | null = null;
  if (b.parada) {
    const { rows: [r] } = await db.query(
      `SELECT tstzrange($1::timestamp AT TIME ZONE $3, $2::timestamp AT TIME ZONE $3) AS p,
              ($2::timestamp AT TIME ZONE $3) <= now() AS passado`, [b.parada.inicio, b.parada.previsao_fim, ctx.timezone]);
    if (r.passado) throw new AppError(422, 'PREVISAO_NO_PASSADO', 'A previsão de retorno já passou');
    downtime = r.p;
    blockId = (await db.query(
      `INSERT INTO schedule_blocks (tenant_id, equipment_id, period, reason) VALUES ($1,$2,$3::tstzrange,$4) RETURNING id`,
      [ctx.tenantId, b.equipamento_id, downtime, motivoBloqueio(codigo, b.descricao)])).rows[0].id;
  }
  const { rows: [o] } = await db.query(
    `INSERT INTO maintenance_orders (tenant_id, code, equipment_id, plan_id, kind, priority, description, downtime, block_id,
                                     technician, vendor, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::tstzrange,$9,$10,$11,$12) RETURNING id`,
    [ctx.tenantId, codigo, b.equipamento_id, b.plano_id ?? null, b.tipo, b.prioridade, b.descricao, downtime, blockId,
     b.tecnico ?? null, b.empresa ?? null, `${ctx.actorName} (${ctx.role})`]);
  const af = blockId ? await afetados(db, [blockId]) : [];
  await audit(db, ctx, { entity: 'maintenance_order', entityId: o.id, action: 'abertura', newStatus: 'aberta',
                         diff: { codigo, equipamento: eq.name, tipo: b.tipo, prioridade: b.prioridade, parada: b.parada ?? null,
                                 agendamentos_afetados: af.length } });
  return { ...visao(await obter(db, o.id), ctx.timezone), agendamentos_afetados: af };
}

const aberta = (o: any) => {
  if (!['aberta', 'em_andamento'].includes(o.status)) throw new AppError(409, 'OS_ENCERRADA', `A ${o.code} já está ${o.status}`);
};

export async function iniciarOs(db: Db, ctx: Ctx, id: string, b: z.infer<typeof iniciarSchema>) {
  const o = await obter(db, id, true);
  if (o.status !== 'aberta') throw new AppError(409, 'OS_NAO_ABERTA', `A ${o.code} está ${o.status.replace('_', ' ')}`);
  await db.query(`UPDATE maintenance_orders SET status = 'em_andamento', started_at = now(), technician = coalesce($2, technician) WHERE id = $1`,
                 [id, b.tecnico ?? null]);
  await audit(db, ctx, { entity: 'maintenance_order', entityId: id, action: 'inicio', oldStatus: 'aberta', newStatus: 'em_andamento' });
  return visao(await obter(db, id), ctx.timezone);
}

export async function prorrogarOs(db: Db, ctx: Ctx, id: string, b: z.infer<typeof prorrogarSchema>) {
  const o = await obter(db, id, true);
  aberta(o);
  if (!o.block_id) throw new AppError(422, 'OS_SEM_PARADA', `A ${o.code} não tirou o equipamento da agenda`);
  const { rows: [v] } = await db.query(
    `SELECT ($2::timestamp AT TIME ZONE $3) <= greatest(lower($1::tstzrange), now()) AS invalida`, [o.downtime, b.previsao_fim, ctx.timezone]);
  if (v.invalida) throw new AppError(422, 'PREVISAO_INVALIDA', 'A nova previsão deve vir depois de agora e do início da parada');
  const { rows: [r] } = await db.query(
    `SELECT tstzrange(lower($1::tstzrange), $2::timestamp AT TIME ZONE $3) AS p`, [o.downtime, b.previsao_fim, ctx.timezone]);
  await db.query(`UPDATE maintenance_orders SET downtime = $2::tstzrange WHERE id = $1`, [id, r.p]);
  await db.query(`UPDATE schedule_blocks SET period = $2::tstzrange WHERE id = $1`, [o.block_id, r.p]);
  const af = await afetados(db, [o.block_id]);
  await audit(db, ctx, { entity: 'maintenance_order', entityId: id, action: 'prorrogacao', reason: b.motivo,
                         diff: { de: local(o.parada_fim, ctx.timezone), para: b.previsao_fim.replace('T', ' '), agendamentos_afetados: af.length } });
  return { ...visao(await obter(db, id), ctx.timezone), agendamentos_afetados: af };
}

/** Devolve à agenda o que sobrou da parada: até agora (concluir) ou tudo (cancelar). */
async function liberarParada(db: Db, o: any, tudo: boolean, anotacao: string) {
  if (!o.block_id) return null;
  const { rows: [r] } = await db.query(
    `UPDATE schedule_blocks SET
        period = CASE WHEN $2 OR lower(period) >= now() THEN 'empty'::tstzrange ELSE tstzrange(lower(period), least(upper(period), now())) END,
        reason = left(reason || ' [' || $3 || ']', 500)
      WHERE id = $1 RETURNING period::text AS p`, [o.block_id, tudo, anotacao]);
  await db.query(`UPDATE maintenance_orders SET downtime = CASE WHEN $2::tstzrange = 'empty' THEN downtime ELSE $2::tstzrange END WHERE id = $1`,
                 [o.id, r.p]);
  return r.p;
}

export async function concluirOs(db: Db, ctx: Ctx, id: string, b: z.infer<typeof concluirSchema>) {
  const o = await obter(db, id, true);
  aberta(o);
  const periodo = await liberarParada(db, o, false, `concluída em ${fmtLocal(new Date(), ctx.timezone)}`);
  await db.query(
    `UPDATE maintenance_orders SET status = 'concluida', finished_at = now(), started_at = coalesce(started_at, now()),
            solution = $2, cost = $3, technician = coalesce($4, technician) WHERE id = $1`,
    [id, b.solucao, b.custo ?? null, b.tecnico ?? null]);
  if (o.plan_id) await db.query(`UPDATE maintenance_plans SET last_done_on = (now() AT TIME ZONE $2)::date WHERE id = $1`, [o.plan_id, ctx.timezone]);
  await audit(db, ctx, { entity: 'maintenance_order', entityId: id, action: 'conclusao', oldStatus: o.status, newStatus: 'concluida',
                         diff: { solucao: b.solucao, custo: b.custo ?? null, parada_final: periodo, plano_atualizado: !!o.plan_id } });
  return visao(await obter(db, id), ctx.timezone);
}

export async function cancelarOs(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const o = await obter(db, id, true);
  aberta(o);
  await liberarParada(db, o, true, `OS cancelada: ${b.motivo}`);
  await db.query(`UPDATE maintenance_orders SET status = 'cancelada', cancel_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await audit(db, ctx, { entity: 'maintenance_order', entityId: id, action: 'cancelamento', oldStatus: o.status, newStatus: 'cancelada', reason: b.motivo });
  return visao(await obter(db, id), ctx.timezone);
}
