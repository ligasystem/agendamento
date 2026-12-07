/**
 * Worker de integração (processo separado da API):
 *  1. Despacha o outbox de webhooks para a plataforma de WhatsApp (HMAC-SHA256, retry exponencial)
 *  2. Gera lembretes D-2/D-1 com orientações de preparo (deduplicados por notification_log)
 *  3. Expira chaves de idempotência antigas
 * Usa o papel ligasystem_worker (BYPASSRLS), pois atravessa tenants. Lock por SKIP LOCKED → pode rodar N réplicas.
 */
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { config } from './config.js';
import { fmtLocal } from './lib/format.js';

const db = new pg.Pool({ connectionString: config.workerDatabaseUrl, ssl: config.dbSsl, max: 3 });
const MAX_ATTEMPTS = 8;

export function signature(secret: string, body: string, ts = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return `t=${ts},v1=${v1}`;
}

async function dispatchBatch(): Promise<number> {
  // "Lease" de 60s: reserva lotes sem manter transação aberta durante o HTTP
  const { rows } = await db.query(
    `UPDATE webhook_outbox o SET next_attempt_at = now() + interval '60 seconds', attempts = attempts + 1
      WHERE o.id IN (SELECT id FROM webhook_outbox WHERE status = 'pendente' AND next_attempt_at <= now()
                      ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED)
      RETURNING o.*, (SELECT url FROM webhook_subscriptions s WHERE s.id = o.subscription_id) AS url,
                     (SELECT secret FROM webhook_subscriptions s WHERE s.id = o.subscription_id) AS secret`);
  // Sequencial e em ordem de criação: o paciente recebe "agendado" antes do "preparo"
  rows.sort((a, b) => Number(a.id) - Number(b.id));
  for (const ev of rows) {
    const body = JSON.stringify({ event_id: ev.event_id, event_type: ev.event_type, tenant_id: ev.tenant_id,
                                  occurred_at: ev.created_at, data: ev.payload });
    try {
      const r = await fetch(ev.url, {
        method: 'POST', body, signal: AbortSignal.timeout(5000),
        headers: { 'content-type': 'application/json', 'x-ligasystem-event': ev.event_type, 'x-ligasystem-event-id': ev.event_id,
                   'x-ligasystem-signature': signature(ev.secret, body), 'user-agent': 'LigaSystem-Webhooks/1.0' },
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await db.query(`UPDATE webhook_outbox SET status = 'enviado', sent_at = now(), last_error = NULL WHERE id = $1`, [ev.id]);
    } catch (e: any) {
      const dead = ev.attempts >= MAX_ATTEMPTS;
      const backoff = Math.min(2 ** ev.attempts * 5, 3600); // 10s, 20s, 40s ... até 1h
      await db.query(
        `UPDATE webhook_outbox SET status = $2, last_error = $3, next_attempt_at = now() + make_interval(secs => $4) WHERE id = $1`,
        [ev.id, dead ? 'falha' : 'pendente', String(e.message ?? e).slice(0, 500), backoff]);
      console.warn(`[webhook] ${ev.event_type} #${ev.id} tentativa ${ev.attempts} falhou: ${e.message}${dead ? ' (DESCARTADO)' : ''}`);
    }
  }
  return rows.length;
}

/** Lembretes: para cada janela (ex.: 48h e 24h), envia uma vez se o agendamento existia antes da janela abrir. */
async function enqueueReminders() {
  const tenants = (await db.query(`SELECT id, timezone, settings FROM tenants WHERE active AND (licenses->>'whatsapp')::boolean`)).rows;
  for (const t of tenants) {
    const hours: number[] = [...(t.settings.reminder_hours ?? [48, 24])].sort((a, b) => a - b);
    for (let i = 0; i < hours.length; i++) {
      const h = hours[i], lower = i === 0 ? 0 : hours[i - 1];
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          `WITH due AS (
             SELECT a.id FROM appointments a
              WHERE a.tenant_id = $1 AND a.status IN ('agendado','confirmado')
                AND a.start_at > now() + make_interval(hours => $3) AND a.start_at <= now() + make_interval(hours => $2)
                AND a.created_at < a.start_at - make_interval(hours => $2))
           INSERT INTO notification_log (tenant_id, appointment_id, kind)
           SELECT $1, id, 'reminder_' || $2 || 'h' FROM due ON CONFLICT DO NOTHING RETURNING appointment_id`,
          [t.id, h, lower]);
        for (const r of rows) {
          const { rows: [a] } = await client.query(
            `SELECT a.id, a.protocol, a.status, a.type, a.start_at, p.name, p.phone_whatsapp, pr.name AS proc, rm.name AS room,
                    prep.whatsapp_text, prof.name AS prof
               FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
               JOIN rooms rm ON rm.id = a.room_id LEFT JOIN preparos prep ON prep.id = pr.preparo_id
               LEFT JOIN professionals prof ON prof.id = a.professional_id WHERE a.id = $1`, [r.appointment_id]);
          await client.query(
            `INSERT INTO webhook_outbox (tenant_id, subscription_id, event_type, payload)
             SELECT tenant_id, id, 'appointment.reminder', $2 FROM webhook_subscriptions
              WHERE tenant_id = $1 AND active AND ('appointment.reminder' = ANY(events) OR '*' = ANY(events))`,
            [t.id, JSON.stringify({
              id: a.id, protocolo: a.protocol, status: a.status, tipo: a.type, antecedencia_horas: h,
              paciente: { nome: a.name, telefone: a.phone_whatsapp }, procedimento: a.proc, profissional: a.prof,
              inicio: a.start_at, inicio_local: fmtLocal(a.start_at, t.timezone), local: a.room,
              preparo_texto_whatsapp: a.whatsapp_text, requer_confirmacao: a.status === 'agendado',
              acao_sugerida: a.status === 'agendado' ? 'Pedir confirmação: PATCH /api/v1/appointments/{id}/confirm' : undefined,
            })]);
        }
        await client.query('COMMIT');
        if (rows.length) console.log(`[lembretes] tenant ${t.id}: ${rows.length} lembrete(s) de ${h}h`);
      } catch (e) {
        await client.query('ROLLBACK');
        console.error('[lembretes]', e);
      } finally { client.release(); }
    }
  }
}

async function housekeeping() {
  await db.query(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'`);
}

let ticks = 0;
let timer: NodeJS.Timeout | undefined;
let stopped = false;
async function loop() {
  try {
    while ((await dispatchBatch()) === 20);         // drena o backlog
    if (ticks % 15 === 0) await enqueueReminders(); // ~30s
    if (ticks % 900 === 0) await housekeeping();
  } catch (e) { console.error('[worker]', e); }
  ticks++;
  if (!stopped) timer = setTimeout(loop, config.workerPollMs);
}

export function startWorker() {
  console.log('LigaSystem worker iniciado (webhooks + lembretes)');
  void loop();
}

export async function stopWorker() {
  stopped = true;
  clearTimeout(timer);
  await db.end().catch(() => {});
}

// Execução direta (npm run worker). pathToFileURL funciona também com caminhos do Windows.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startWorker();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => void stopWorker().then(() => process.exit(0)));
}
