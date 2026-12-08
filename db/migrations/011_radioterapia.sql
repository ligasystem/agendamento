-- =====================================================================================
-- 011 · Radioterapia: plano de tratamento (curso) com as frações agendadas em dias úteis
-- Cada fração é um agendamento comum (tipo exame, no acelerador linear), ligado ao plano:
-- conflitos, estoque, financeiro, auditoria e check-in continuam os mesmos da agenda.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS radiotherapy_courses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  procedure_id uuid NOT NULL,
  room_id uuid NOT NULL,
  equipment_id uuid,
  professional_id uuid,                          -- radio-oncologista responsável pelo plano
  cid text NOT NULL CHECK (cid ~ '^[A-Z][0-9]{2}(\.?[0-9])?$'),
  technique text,                                -- 3D, IMRT, VMAT, SBRT…
  target text NOT NULL,                          -- região/volume alvo
  total_dose_gy numeric(6,2) NOT NULL CHECK (total_dose_gy > 0 AND total_dose_gy <= 100),
  fractions int NOT NULL CHECK (fractions BETWEEN 1 AND 60),
  start_date date NOT NULL,
  preferred_time time NOT NULL,
  status text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','suspenso')),
  suspend_reason text,
  notes text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id),
  FOREIGN KEY (tenant_id, equipment_id) REFERENCES equipments(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS radiotherapy_courses_patient_idx ON radiotherapy_courses (tenant_id, patient_id);

ALTER TABLE appointments ADD COLUMN IF NOT EXISTS radiotherapy_course_id uuid;
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS fraction_number int CHECK (fraction_number > 0);
DO $$ BEGIN
  ALTER TABLE appointments ADD CONSTRAINT appointments_radiotherapy_course_fk
    FOREIGN KEY (tenant_id, radiotherapy_course_id) REFERENCES radiotherapy_courses(tenant_id, id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS appointments_radiotherapy_course_idx ON appointments (radiotherapy_course_id) WHERE radiotherapy_course_id IS NOT NULL;

ALTER TABLE radiotherapy_courses ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON radiotherapy_courses USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON radiotherapy_courses TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON radiotherapy_courses FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- Lembretes: igual à 007, mas nas frações de radioterapia (diárias) só a primeira recebe lembrete.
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
             AND (ap.radiotherapy_course_id IS NULL OR ap.fraction_number = 1)   -- radioterapia: só a 1ª fração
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
