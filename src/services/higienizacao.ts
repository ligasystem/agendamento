/**
 * Higienização de leitos e salas.
 *   - terminal: aberta sozinha na alta de um leito ocupado (ou pedida para leito/sala); o leito fica bloqueado
 *     para nova internação até a terminal ser concluída;
 *   - concorrente: rotina diária dos leitos ocupados.
 * Concluir exige o checklist completo do tipo (com desinfecção de isolamento quando for o caso).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

export const CHECKLIST = {
  terminal: ['superficies', 'cama_colchao', 'banheiro', 'piso', 'enxoval', 'residuos'],
  concorrente: ['superficies', 'piso', 'residuos'],
} as const;
const ISOLAMENTO = 'desinfeccao_isolamento';
export const itensDoChecklist = (tipo: 'terminal' | 'concorrente', isolamento: boolean) =>
  [...CHECKLIST[tipo], ...(isolamento ? [ISOLAMENTO] : [])];

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const listaLimpezaSchema = z.object({
  situacao: z.enum(['abertas', 'concluidas', 'todas']).default('abertas'),
  de: dia.optional(), ate: dia.optional(),
});
export const pedirLimpezaSchema = z.object({
  leito_id: z.string().uuid().optional(), sala_id: z.string().uuid().optional(),
  tipo: z.enum(['terminal', 'concorrente']).default('terminal'),
  isolamento: z.boolean().default(false),
  observacao: z.string().trim().max(500).optional(),
}).refine((b) => !!b.leito_id !== !!b.sala_id, { message: 'Informe o leito ou a sala' });
export const concluirLimpezaSchema = z.object({
  checklist: z.array(z.string()).max(20),
  observacao: z.string().trim().max(500).optional(),
});
export const cancelarLimpezaSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;

/** Abre a limpeza terminal de um leito (ex.: na alta). Se já houver uma aberta, só a devolve. */
export async function abrirTerminalDoLeito(db: Db, ctx: Ctx, bedId: string, reservaId: string | null, isolamento = false) {
  const { rows: [aberta] } = await db.query(
    `SELECT id FROM cleaning_tasks WHERE bed_id = $1 AND kind = 'terminal' AND status IN ('pendente','em_andamento')`, [bedId]);
  if (aberta) return aberta.id as string;
  // a terminal substitui a concorrente que ainda estava aberta para o leito
  await db.query(`UPDATE cleaning_tasks SET status = 'cancelada', cancel_reason = 'Substituída pela limpeza terminal', finished_by = $2, finished_at = now()
                   WHERE bed_id = $1 AND kind = 'concorrente' AND status IN ('pendente','em_andamento')`, [bedId, ator(ctx)]);
  const { rows: [t] } = await db.query(
    `INSERT INTO cleaning_tasks (tenant_id, bed_id, kind, origin, bed_reservation_id, isolation, requested_by)
     VALUES ($1, $2, 'terminal', $3, $4, $5, $6) RETURNING id`, [ctx.tenantId, bedId, reservaId ? 'alta' : 'manual', reservaId, isolamento, ator(ctx)]);
  await audit(db, ctx, { entity: 'cleaning_task', entityId: t.id, action: 'pedido', newStatus: 'pendente',
                         diff: { leito: bedId, tipo: 'terminal', origem: reservaId ? 'alta' : 'manual', reserva: reservaId } });
  return t.id as string;
}

/** Leito com terminal aberta não recebe internação. */
export async function exigirLeitoLimpo(db: Db, bedId: string) {
  const { rows: [t] } = await db.query(
    `SELECT t.status, b.code FROM cleaning_tasks t JOIN beds b ON b.id = t.bed_id
      WHERE t.bed_id = $1 AND t.kind = 'terminal' AND t.status IN ('pendente','em_andamento')`, [bedId]);
  if (t) throw new AppError(422, 'LEITO_EM_HIGIENIZACAO', `Leito ${t.code} aguarda limpeza terminal (${t.status.replace('_', ' ')})`);
}

const TAREFA_SQL = `
  SELECT t.*, b.code AS leito, b.unit AS unidade, r.name AS sala,
         round(extract(epoch FROM (coalesce(t.finished_at, now()) - t.requested_at)) / 60)::int AS minutos_desde_pedido,
         round(extract(epoch FROM (t.finished_at - t.started_at)) / 60)::int AS minutos_execucao,
         (SELECT min(lower(br.period)) FROM bed_reservations br WHERE br.bed_id = t.bed_id AND br.status = 'reservado'
             AND upper(br.period) > now()) AS proxima_reserva
    FROM cleaning_tasks t LEFT JOIN beds b ON b.id = t.bed_id LEFT JOIN rooms r ON r.id = t.room_id`;

function view(t: any) {
  return {
    id: t.id, tipo: t.kind, origem: t.origin, isolamento: t.isolation, situacao: t.status,
    local: t.bed_id ? { tipo: 'leito', id: t.bed_id, nome: t.leito, unidade: t.unidade } : { tipo: 'sala', id: t.room_id, nome: t.sala },
    pedido: { por: t.requested_by, em: t.requested_at }, inicio: t.started_at ? { por: t.started_by, em: t.started_at } : null,
    conclusao: t.finished_at ? { por: t.finished_by, em: t.finished_at } : null,
    minutos_desde_pedido: t.minutos_desde_pedido, minutos_execucao: t.minutos_execucao,
    proxima_reserva: t.proxima_reserva, checklist_itens: itensDoChecklist(t.kind, t.isolation), checklist: t.checklist,
    observacao: t.notes, motivo_cancelamento: t.cancel_reason,
  };
}

async function carregar(db: Db, id: string, lock = false) {
  if (lock) {
    const { rows: [x] } = await db.query(`SELECT id FROM cleaning_tasks WHERE id = $1 FOR UPDATE`, [id]);
    if (!x) throw notFound('Limpeza');
  }
  const { rows: [t] } = await db.query(`${TAREFA_SQL} WHERE t.id = $1`, [id]);
  if (!t) throw notFound('Limpeza');
  return t;
}

export async function listarLimpezas(db: Db, ctx: Ctx, q: z.infer<typeof listaLimpezaSchema>) {
  const sit: Record<string, string[]> = { abertas: ['pendente', 'em_andamento'], concluidas: ['concluida', 'cancelada'],
                                          todas: ['pendente', 'em_andamento', 'concluida', 'cancelada'] };
  const tz = ctx.timezone;
  const { rows } = await db.query(
    `${TAREFA_SQL} WHERE t.status = ANY($1)
        AND ($2::date IS NULL OR (t.requested_at AT TIME ZONE $4)::date >= $2) AND ($3::date IS NULL OR (t.requested_at AT TIME ZONE $4)::date <= $3)
      ORDER BY (t.status IN ('pendente','em_andamento')) DESC, (t.kind = 'terminal') DESC,
               proxima_reserva NULLS LAST, t.requested_at LIMIT 500`, [sit[q.situacao], q.de ?? null, q.ate ?? null, tz]);
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: tz });
  const { rows: [r] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'pendente')::int AS pendentes,
            count(*) FILTER (WHERE status = 'em_andamento')::int AS em_andamento,
            count(*) FILTER (WHERE status IN ('pendente','em_andamento') AND kind = 'terminal' AND bed_id IS NOT NULL)::int AS leitos_bloqueados,
            count(*) FILTER (WHERE status = 'concluida' AND (finished_at AT TIME ZONE $2)::date = $1)::int AS concluidas_hoje,
            round(avg(extract(epoch FROM (finished_at - requested_at)) / 60) FILTER (WHERE status = 'concluida' AND kind = 'terminal'
                  AND finished_at > now() - interval '30 days'))::int AS terminal_liberacao_media_min,
            round(avg(extract(epoch FROM (finished_at - started_at)) / 60) FILTER (WHERE status = 'concluida' AND kind = 'terminal'
                  AND finished_at > now() - interval '30 days'))::int AS terminal_execucao_media_min,
            round(max(extract(epoch FROM (now() - requested_at)) / 60) FILTER (WHERE status IN ('pendente','em_andamento')))::int AS maior_espera_min
       FROM cleaning_tasks`, [hoje, tz]);
  const { rows: leitos } = await db.query(`SELECT id, code AS nome, unit AS unidade FROM beds WHERE active ORDER BY unit NULLS LAST, code`);
  const { rows: salas } = await db.query(`SELECT id, name AS nome, kind::text AS tipo FROM rooms WHERE active ORDER BY name`);
  return { resumo: r, limpezas: rows.map(view), leitos, salas };
}

export async function pedirLimpeza(db: Db, ctx: Ctx, b: z.infer<typeof pedirLimpezaSchema>) {
  if (b.leito_id) {
    const { rows: [l] } = await db.query(`SELECT id FROM beds WHERE id = $1 AND active`, [b.leito_id]);
    if (!l) throw new AppError(404, 'LEITO_NAO_ENCONTRADO', 'Leito não encontrado ou inativo');
  } else {
    const { rows: [s] } = await db.query(`SELECT id FROM rooms WHERE id = $1 AND active`, [b.sala_id]);
    if (!s) throw new AppError(404, 'SALA_NAO_ENCONTRADA', 'Sala não encontrada ou inativa');
  }
  const { rows: [aberta] } = await db.query(
    `SELECT id FROM cleaning_tasks WHERE (bed_id = $1 OR room_id = $2) AND kind = $3 AND status IN ('pendente','em_andamento')`,
    [b.leito_id ?? null, b.sala_id ?? null, b.tipo]);
  if (aberta) throw new AppError(409, 'LIMPEZA_JA_ABERTA', 'Já existe uma limpeza desse tipo aberta para esse local');
  const { rows: [t] } = await db.query(
    `INSERT INTO cleaning_tasks (tenant_id, bed_id, room_id, kind, origin, isolation, notes, requested_by)
     VALUES ($1, $2, $3, $4, 'manual', $5, $6, $7) RETURNING id`,
    [ctx.tenantId, b.leito_id ?? null, b.sala_id ?? null, b.tipo, b.isolamento, b.observacao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'cleaning_task', entityId: t.id, action: 'pedido', newStatus: 'pendente',
                         diff: { leito: b.leito_id, sala: b.sala_id, tipo: b.tipo, isolamento: b.isolamento } });
  return view(await carregar(db, t.id));
}

/** Rotina do dia: uma concorrente para cada leito ocupado que ainda não teve uma hoje. */
export async function gerarRotina(db: Db, ctx: Ctx) {
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  const { rows } = await db.query(
    `INSERT INTO cleaning_tasks (tenant_id, bed_id, kind, origin, requested_by)
     SELECT DISTINCT $1::uuid, br.bed_id, 'concorrente', 'rotina', $3 FROM bed_reservations br
      WHERE br.status = 'ocupado'
        AND NOT EXISTS (SELECT 1 FROM cleaning_tasks t WHERE t.bed_id = br.bed_id AND t.kind = 'concorrente'
                          AND (t.status IN ('pendente','em_andamento') OR (t.requested_at AT TIME ZONE $4)::date = $2))
     RETURNING id`, [ctx.tenantId, hoje, ator(ctx), ctx.timezone]);
  if (rows.length) await audit(db, ctx, { entity: 'cleaning_task', entityId: rows[0].id, action: 'rotina_concorrente', diff: { criadas: rows.length } });
  return { criadas: rows.length };
}

export async function iniciarLimpeza(db: Db, ctx: Ctx, id: string) {
  const t = await carregar(db, id, true);
  if (t.status !== 'pendente') throw new AppError(409, 'TRANSICAO_INVALIDA', `Limpeza ${t.status}`);
  await db.query(`UPDATE cleaning_tasks SET status = 'em_andamento', started_by = $2, started_at = now() WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'cleaning_task', entityId: id, action: 'inicio', oldStatus: 'pendente', newStatus: 'em_andamento' });
  return view(await carregar(db, id));
}

export async function concluirLimpeza(db: Db, ctx: Ctx, id: string, b: z.infer<typeof concluirLimpezaSchema>) {
  const t = await carregar(db, id, true);
  if (t.status !== 'em_andamento') throw new AppError(409, 'TRANSICAO_INVALIDA', t.status === 'pendente' ? 'Inicie a limpeza antes de concluir' : `Limpeza ${t.status}`);
  const itens = itensDoChecklist(t.kind, t.isolation);
  const falta = itens.filter((i) => !b.checklist.includes(i));
  if (falta.length) throw new AppError(422, 'CHECKLIST_INCOMPLETO', `Faltam itens do checklist: ${falta.join(', ')}`);
  await db.query(`UPDATE cleaning_tasks SET status = 'concluida', finished_by = $2, finished_at = now(), checklist = $3, notes = coalesce($4, notes) WHERE id = $1`,
                 [id, ator(ctx), JSON.stringify(itens), b.observacao ?? null]);
  await audit(db, ctx, { entity: 'cleaning_task', entityId: id, action: 'conclusao', oldStatus: 'em_andamento', newStatus: 'concluida',
                         diff: { leito_liberado: t.kind === 'terminal' && t.bed_id ? t.leito : undefined } });
  return view(await carregar(db, id));
}

export async function cancelarLimpeza(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarLimpezaSchema>) {
  const t = await carregar(db, id, true);
  if (!['pendente', 'em_andamento'].includes(t.status)) throw new AppError(409, 'TRANSICAO_INVALIDA', `Limpeza ${t.status}`);
  await db.query(`UPDATE cleaning_tasks SET status = 'cancelada', cancel_reason = $2, finished_by = $3, finished_at = now() WHERE id = $1`, [id, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'cleaning_task', entityId: id, action: 'cancelamento', oldStatus: t.status, newStatus: 'cancelada', reason: b.motivo });
  return view(await carregar(db, id));
}
