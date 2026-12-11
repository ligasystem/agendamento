-- =====================================================================================
-- 086 · Retorno programado (ADR-098)
-- No atendimento, a equipe registra o retorno: o procedimento (padrão: o do atendimento), o profissional (padrão: o do
-- atendimento), a data prevista e a tolerância. A situação não é gravada: vem dos agendamentos do paciente (um
-- agendamento ativo ou realizado do mesmo procedimento depois do atendimento de origem cumpre o retorno; se for
-- cancelado ou o paciente faltar, o retorno volta a pendente). O aviso pelo WhatsApp sai antes da data e, se passar da
-- tolerância sem agendamento, sai a busca ativa (uma vez cada), só das 8h às 20h no fuso do hospital.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS follow_ups (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL REFERENCES tenants(id),
  patient_id             uuid NOT NULL,
  origin_appointment_id  uuid NOT NULL,
  procedure_id           uuid NOT NULL,
  professional_id        uuid,
  due_date               date NOT NULL,
  tolerance_days         int  NOT NULL DEFAULT 7 CHECK (tolerance_days BETWEEN 0 AND 60),
  note                   text CHECK (note IS NULL OR length(note) BETWEEN 1 AND 300),
  notify                 boolean NOT NULL DEFAULT true,
  notified_at            timestamptz,               -- aviso antes da data
  recalled_at            timestamptz,               -- busca ativa (passou da tolerância sem agendamento)
  created_by             text NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz,
  updated_by             text,
  cancelled_at           timestamptz,
  cancelled_by           text,
  cancel_reason          text,
  UNIQUE (tenant_id, id),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, origin_appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);
-- um retorno ativo por atendimento de origem e procedimento
CREATE UNIQUE INDEX IF NOT EXISTS follow_ups_um_ativo_idx ON follow_ups (tenant_id, origin_appointment_id, procedure_id) WHERE cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS follow_ups_data_idx ON follow_ups (tenant_id, due_date) WHERE cancelled_at IS NULL;
CREATE INDEX IF NOT EXISTS follow_ups_paciente_idx ON follow_ups (tenant_id, patient_id);

-- o agendamento que cumpre o retorno: o primeiro ativo ou realizado do mesmo procedimento depois do atendimento de origem.
-- SECURITY INVOKER: no app vale a RLS do tenant; no worker (BYPASSRLS) o filtro por tenant vem do próprio retorno.
CREATE OR REPLACE FUNCTION follow_up_appointment(p_tenant uuid, p_patient uuid, p_procedure uuid, p_origin uuid)
RETURNS TABLE (appointment_id uuid, protocol text, status appointment_status, start_at timestamptz)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT a.id, a.protocol, a.status, a.start_at
    FROM appointments a, appointments o
   WHERE o.id = p_origin AND o.tenant_id = p_tenant
     AND a.tenant_id = p_tenant AND a.patient_id = p_patient AND a.procedure_id = p_procedure AND a.id <> o.id
     AND a.start_at > o.start_at AND a.status IN ('agendado','confirmado','em_atendimento','realizado')
   ORDER BY a.start_at LIMIT 1
$$;
REVOKE ALL ON FUNCTION follow_up_appointment(uuid, uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION follow_up_appointment(uuid, uuid, uuid, uuid) TO ligasystem_app, ligasystem_worker;

-- aviso e busca ativa pelo WhatsApp (evento follow_up.due), deduplicados por notified_at / recalled_at
CREATE OR REPLACE FUNCTION enqueue_follow_up_reminders(p_agora timestamptz DEFAULT now()) RETURNS int
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  t record; f record; hoje date; hora int; aviso int; etapa text; n int := 0; payload jsonb; nome text; texto text; prof text;
BEGIN
  FOR t IN SELECT id, name, timezone, settings FROM tenants WHERE active AND (licenses->>'whatsapp')::boolean LOOP
    hora := extract(hour FROM p_agora AT TIME ZONE t.timezone);
    CONTINUE WHEN hora < 8 OR hora >= 20;
    hoje := (p_agora AT TIME ZONE t.timezone)::date;
    aviso := CASE WHEN coalesce(t.settings->>'retorno_aviso_dias', '') ~ '^\d{1,2}$' THEN (t.settings->>'retorno_aviso_dias')::int ELSE 7 END;
    FOR f IN
      SELECT fu.id, fu.due_date, fu.tolerance_days, fu.notified_at, fu.recalled_at, p.name, p.phone_whatsapp, p.medical_record, pf.name AS prof
        FROM follow_ups fu JOIN patients p ON p.id = fu.patient_id LEFT JOIN professionals pf ON pf.id = fu.professional_id
       WHERE fu.tenant_id = t.id AND fu.cancelled_at IS NULL AND fu.notify AND p.phone_whatsapp IS NOT NULL
         AND (   (fu.notified_at IS NULL AND hoje BETWEEN fu.due_date - aviso AND fu.due_date + fu.tolerance_days)
              OR (fu.recalled_at IS NULL AND hoje > fu.due_date + fu.tolerance_days AND hoje <= fu.due_date + fu.tolerance_days + 30))
         AND NOT EXISTS (SELECT 1 FROM follow_up_appointment(t.id, fu.patient_id, fu.procedure_id, fu.origin_appointment_id))
       ORDER BY fu.due_date
       FOR UPDATE OF fu SKIP LOCKED
    LOOP
      etapa := CASE WHEN hoje > f.due_date + f.tolerance_days THEN 'atraso' ELSE 'aviso' END;
      IF etapa = 'atraso' THEN
        UPDATE follow_ups SET recalled_at = p_agora, notified_at = coalesce(notified_at, p_agora) WHERE id = f.id;
      ELSE
        UPDATE follow_ups SET notified_at = p_agora WHERE id = f.id;
      END IF;
      nome := split_part(f.name, ' ', 1);
      prof := CASE WHEN f.prof IS NULL THEN '' ELSE ' com ' || f.prof END;
      texto := CASE etapa
        WHEN 'aviso' THEN '🔁 *Retorno — ' || t.name || '*' || E'\n' || 'Olá, ' || nome || '! Está chegando a data do seu retorno' || prof
                          || ': por volta de ' || to_char(f.due_date, 'DD/MM/YYYY') || '.' || E'\n\n'
                          || 'Responda esta mensagem para agendar ou marque pelo portal do paciente.'
        ELSE '🔁 *Retorno — ' || t.name || '*' || E'\n' || 'Olá, ' || nome || '! O seu retorno' || prof || ' estava previsto para '
             || to_char(f.due_date, 'DD/MM/YYYY') || ' e ainda não foi agendado.' || E'\n\n'
             || 'Responda esta mensagem para marcar ou fale com a recepção. Se já foi atendido em outro lugar, é só nos avisar.'
      END;
      payload := jsonb_build_object(
        'retorno', jsonb_build_object('id', f.id, 'data_prevista', f.due_date, 'tolerancia_dias', f.tolerance_days, 'etapa', etapa),
        'paciente', jsonb_build_object('nome', f.name, 'telefone', f.phone_whatsapp, 'prontuario', f.medical_record),
        'profissional', f.prof,
        'mensagem_whatsapp', texto);
      INSERT INTO webhook_outbox (tenant_id, subscription_id, event_type, payload)
      SELECT t.id, s.id, 'follow_up.due', payload FROM webhook_subscriptions s
       WHERE s.tenant_id = t.id AND s.active AND ('follow_up.due' = ANY(s.events) OR '*' = ANY(s.events));
      n := n + 1;
    END LOOP;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION enqueue_follow_up_reminders(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION enqueue_follow_up_reminders(timestamptz) TO ligasystem_worker;

ALTER TABLE follow_ups ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON follow_ups USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON follow_ups TO ligasystem_app;
GRANT SELECT, UPDATE ON follow_ups TO ligasystem_worker;   -- aviso e busca ativa (worker local; no Supabase, o pg_cron)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON follow_ups FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION follow_up_appointment(uuid, uuid, uuid, uuid) FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION enqueue_follow_up_reminders(timestamptz) FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- no Supabase o worker é o pg_cron (db/supabase/008_worker_pg_cron.sql); localmente, src/worker.ts
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('ligasystem-retornos', '*/10 * * * *', 'SELECT public.enqueue_follow_up_reminders()');
  END IF;
END $$;
