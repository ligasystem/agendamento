-- =====================================================================
-- LigaSystem — 008 (só Supabase): o worker roda DENTRO do banco, de graça.
--   pg_net  → envia os webhooks (HTTP assíncrono a partir do Postgres)
--   pg_cron → agenda: despacho de webhooks (10 s), lembretes (1 min), limpeza (1 h)
-- Assim webhooks e lembretes não dependem da API estar acordada (Render free hiberna).
-- Regras de negócio ficam em db/migrations/007_worker_sql.sql (as mesmas do worker Node local).
-- =====================================================================
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;  -- funções ficam no schema "net"
CREATE EXTENSION IF NOT EXISTS pg_cron;                -- cria o schema "cron"

/*
  webhook_tick(): um ciclo do despachante.
  1) COLETA: lê net._http_response das requisições em andamento.
     2xx → 'enviado'; erro/timeout → nova tentativa com backoff exponencial (10 s … 1 h), 'falha' após 8.
  2) DESPACHA: até 50 eventos vencidos, com "lease" de 60 s (next_attempt_at) e SKIP LOCKED.
     ORDEM: um evento só sai depois que os anteriores do MESMO agendamento e da MESMA assinatura
     foram entregues (ou descartados), então o paciente recebe "agendado" antes de "preparo/lembrete".
  Assinatura idêntica à do worker Node: X-LigaSystem-Signature: t=<unix>,v1=HMAC_SHA256(secret, t + "." + corpo).
*/
CREATE OR REPLACE FUNCTION webhook_tick() RETURNS int
LANGUAGE plpgsql SET search_path = public, extensions, pg_temp AS $$
DECLARE
  r record; body jsonb; ts text; rid bigint; sent int := 0;
BEGIN
  -- 1) coleta
  FOR r IN
    SELECT o.id, o.attempts, resp.status_code, resp.timed_out, resp.error_msg
      FROM webhook_outbox o JOIN net._http_response resp ON resp.id = o.net_request_id
     WHERE o.status = 'pendente'
  LOOP
    IF r.status_code BETWEEN 200 AND 299 THEN
      UPDATE webhook_outbox SET status = 'enviado', sent_at = now(), last_error = NULL, net_request_id = NULL
       WHERE id = r.id;
    ELSE
      UPDATE webhook_outbox
         SET status = CASE WHEN r.attempts >= 8 THEN 'falha'::outbox_status ELSE 'pendente'::outbox_status END,
             last_error = left(coalesce(r.error_msg, CASE WHEN r.timed_out THEN 'timeout' END, 'HTTP ' || r.status_code), 500),
             next_attempt_at = now() + make_interval(secs => least(power(2, r.attempts) * 5, 3600)),
             net_request_id = NULL
       WHERE id = r.id;
    END IF;
  END LOOP;

  -- 2) despacho
  FOR r IN
    SELECT o AS ev, s.url, s.secret
      FROM webhook_outbox o JOIN webhook_subscriptions s ON s.id = o.subscription_id
     WHERE o.status = 'pendente' AND o.next_attempt_at <= now()
       AND NOT EXISTS (SELECT 1 FROM webhook_outbox p
                        WHERE p.subscription_id = o.subscription_id AND p.status = 'pendente' AND p.id < o.id
                          AND p.payload->>'id' IS NOT DISTINCT FROM o.payload->>'id')
     ORDER BY o.id
     LIMIT 50
     FOR UPDATE OF o SKIP LOCKED
  LOOP
    body := webhook_body(r.ev);
    ts := extract(epoch FROM now())::bigint::text;
    rid := net.http_post(
      url := r.url,
      body := body,
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'User-Agent', 'LigaSystem-Webhooks/1.0',
        'X-LigaSystem-Event', (r.ev).event_type,
        'X-LigaSystem-Event-Id', (r.ev).event_id,
        'X-LigaSystem-Signature', 't=' || ts || ',v1=' || encode(hmac(ts || '.' || body::text, r.secret, 'sha256'), 'hex')),
      timeout_milliseconds := 5000);
    UPDATE webhook_outbox SET attempts = attempts + 1, next_attempt_at = now() + interval '60 seconds',
                              net_request_id = rid
     WHERE id = (r.ev).id;
    sent := sent + 1;
  END LOOP;
  RETURN sent;
END $$;

REVOKE ALL ON FUNCTION webhook_tick() FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION webhook_tick() FROM anon, authenticated;
  END IF;
END $$;

-- Agendamentos (cron.schedule com o mesmo nome substitui o job: idempotente)
SELECT cron.schedule('ligasystem-webhooks', '10 seconds', 'SELECT public.webhook_tick()');
SELECT cron.schedule('ligasystem-lembretes', '* * * * *', 'SELECT public.enqueue_reminders()');
-- retorno programado (ADR-098; a migration 086 também agenda): aviso e busca ativa, só das 8h às 20h no fuso do hospital
SELECT cron.schedule('ligasystem-retornos', '*/10 * * * *', 'SELECT public.enqueue_follow_up_reminders()');
SELECT cron.schedule('ligasystem-limpeza', '17 * * * *',
  $$SELECT public.worker_housekeeping();
    DELETE FROM cron.job_run_details WHERE end_time < now() - interval '2 days'$$);
