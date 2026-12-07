-- =====================================================================
-- LigaSystem — 007: lógica do worker em SQL (portável)
-- Uma ÚNICA implementação de lembretes, corpo de webhook e limpeza, usada por:
--   • Supabase (produção gratuita): pg_cron + pg_net chamam estas funções (db/supabase/008)
--   • Desenvolvimento local: o worker Node (src/worker.ts) chama as mesmas funções
-- =====================================================================

-- Id da requisição pg_net em andamento (só usado no Supabase; nulo no worker Node)
ALTER TABLE webhook_outbox ADD COLUMN IF NOT EXISTS net_request_id bigint;

-- Corpo canônico do webhook. O texto assinado (HMAC) é exatamente webhook_body(o)::text.
CREATE OR REPLACE FUNCTION webhook_body(o webhook_outbox) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object('event_id', o.event_id, 'event_type', o.event_type, 'tenant_id', o.tenant_id,
                            'occurred_at', o.created_at, 'data', o.payload)
$$;

-- Lembretes: para cada janela do tenant (settings.reminder_hours, padrão 48h e 24h), enfileira UMA vez
-- por agendamento (notification_log) se o agendamento já existia antes de a janela abrir.
CREATE OR REPLACE FUNCTION enqueue_reminders() RETURNS int
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  t record; a record; hrs int[]; h int; lower_h int; n int := 0; payload jsonb;
BEGIN
  FOR t IN SELECT id, timezone, settings FROM tenants WHERE active AND (licenses->>'whatsapp')::boolean LOOP
    SELECT coalesce(array_agg(x::int ORDER BY x::int), ARRAY[24, 48])
      INTO hrs FROM jsonb_array_elements_text(t.settings->'reminder_hours') x;
    FOR i IN 1 .. array_length(hrs, 1) LOOP
      h := hrs[i];
      lower_h := CASE WHEN i = 1 THEN 0 ELSE hrs[i - 1] END;
      FOR a IN
        WITH due AS (
          INSERT INTO notification_log (tenant_id, appointment_id, kind)
          SELECT t.id, ap.id, 'reminder_' || h || 'h' FROM appointments ap
           WHERE ap.tenant_id = t.id AND ap.status IN ('agendado','confirmado')
             AND ap.start_at > now() + make_interval(hours => lower_h)
             AND ap.start_at <= now() + make_interval(hours => h)
             AND ap.created_at < ap.start_at - make_interval(hours => h)
          ON CONFLICT DO NOTHING RETURNING appointment_id)
        SELECT ap.id, ap.protocol, ap.status, ap.type, ap.start_at, p.name, p.phone_whatsapp, pr.name AS proc,
               rm.name AS room, prep.whatsapp_text, prof.name AS prof
          FROM due JOIN appointments ap ON ap.id = due.appointment_id
          JOIN patients p ON p.id = ap.patient_id JOIN procedures pr ON pr.id = ap.procedure_id
          JOIN rooms rm ON rm.id = ap.room_id LEFT JOIN preparos prep ON prep.id = pr.preparo_id
          LEFT JOIN professionals prof ON prof.id = ap.professional_id
      LOOP
        payload := jsonb_build_object(
          'id', a.id, 'protocolo', a.protocol, 'status', a.status, 'tipo', a.type, 'antecedencia_horas', h,
          'paciente', jsonb_build_object('nome', a.name, 'telefone', a.phone_whatsapp),
          'procedimento', a.proc, 'profissional', a.prof, 'inicio', a.start_at,
          'inicio_local', to_char(a.start_at AT TIME ZONE t.timezone, 'DD/MM/YYYY HH24:MI'),
          'local', a.room, 'preparo_texto_whatsapp', a.whatsapp_text,
          'requer_confirmacao', a.status = 'agendado',
          'acao_sugerida', 'Pedir confirmação: PATCH /api/v1/appointments/{id}/confirm');
        IF a.status <> 'agendado' THEN payload := payload - 'acao_sugerida'; END IF;
        INSERT INTO webhook_outbox (tenant_id, subscription_id, event_type, payload)
        SELECT t.id, s.id, 'appointment.reminder', payload FROM webhook_subscriptions s
         WHERE s.tenant_id = t.id AND s.active AND ('appointment.reminder' = ANY(s.events) OR '*' = ANY(s.events));
        n := n + 1;
      END LOOP;
    END LOOP;
  END LOOP;
  RETURN n;
END $$;

-- Limpeza periódica
CREATE OR REPLACE FUNCTION worker_housekeeping() RETURNS void
LANGUAGE sql SET search_path = public, pg_temp AS $$
  DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours';
$$;

REVOKE ALL ON FUNCTION webhook_body(webhook_outbox), enqueue_reminders(), worker_housekeeping() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION webhook_body(webhook_outbox), enqueue_reminders(), worker_housekeeping() TO ligasystem_worker;
