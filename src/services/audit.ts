import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';

export interface AuditEntry {
  entity: string;
  entityId: string;
  action: string;
  oldStatus?: string | null;
  newStatus?: string | null;
  reason?: string | null;
  diff?: unknown;
}

/** Registro append-only: quem/qual agente, quando, status anterior → novo, motivo, origem. */
export async function audit(db: Db, ctx: Ctx, e: AuditEntry) {
  await db.query(
    `INSERT INTO audit_logs (tenant_id, entity, entity_id, action, old_status, new_status, reason, origin,
                             actor_type, actor_id, actor_name, request_id, ip, diff)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [ctx.tenantId, e.entity, e.entityId, e.action, e.oldStatus ?? null, e.newStatus ?? null, e.reason ?? null,
     ctx.origin, ctx.actorType, ctx.actorId, `${ctx.actorName} (${ctx.role})`, ctx.requestId, ctx.ip,
     e.diff ? JSON.stringify(e.diff) : null]);
}

/** Vários registros numa ida ao banco (mesma origem e ator). */
export async function auditMany(db: Db, ctx: Ctx, es: AuditEntry[]) {
  if (!es.length) return;
  await db.query(
    `INSERT INTO audit_logs (tenant_id, entity, entity_id, action, old_status, new_status, reason, origin,
                             actor_type, actor_id, actor_name, request_id, ip, diff)
     SELECT $1, e.entity, e.entity_id, e.action, e.old_status, e.new_status, e.reason, $3, $4, $5, $6, $7, $8, e.diff
       FROM ROWS FROM (jsonb_to_recordset($2::jsonb)
              AS (entity text, entity_id text, action text, old_status text, new_status text, reason text, diff jsonb)) WITH ORDINALITY AS e
      ORDER BY e.ordinality`,
    [ctx.tenantId,
     JSON.stringify(es.map((e) => ({ entity: e.entity, entity_id: e.entityId, action: e.action, old_status: e.oldStatus ?? null,
                                     new_status: e.newStatus ?? null, reason: e.reason ?? null, diff: e.diff ?? null }))),
     ctx.origin, ctx.actorType, ctx.actorId, `${ctx.actorName} (${ctx.role})`, ctx.requestId, ctx.ip]);
}
