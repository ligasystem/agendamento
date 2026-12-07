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
