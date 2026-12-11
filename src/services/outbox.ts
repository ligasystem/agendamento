import type { Db } from '../db.js';

export type EventType =
  | 'appointment.created' | 'appointment.preparo' | 'appointment.confirmed' | 'appointment.cancelled'
  | 'appointment.rescheduled' | 'appointment.no_show' | 'appointment.completed' | 'appointment.reminder'
  | 'appointment.pharma_validated' | 'appointment.authorization_updated' | 'waitlist.slot_available'
  | 'waitlist.added' | 'inventory.low_stock' | 'report.ready' | 'billing.reminder'
  | 'appointment.telehealth' | 'patient.portal' | 'document.signature_requested'
  | 'quote.sent' | 'follow_up.due';

/**
 * Transactional outbox: o evento é gravado na MESMA transação da mudança de estado.
 * O worker entrega com retry/backoff. Nunca há evento de algo que sofreu rollback.
 */
export async function enqueue(db: Db, tenantId: string, type: EventType, data: unknown) {
  await db.query(
    `INSERT INTO webhook_outbox (tenant_id, subscription_id, event_type, payload)
     SELECT tenant_id, id, $2, $3 FROM webhook_subscriptions
     WHERE tenant_id = $1 AND active AND ($2 = ANY(events) OR '*' = ANY(events))`,
    [tenantId, type, JSON.stringify(data)]);
}
