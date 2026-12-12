-- =====================================================================================
-- 093 · Diário de sintomas (ADR-105)
-- O paciente registra pelo portal (ou a equipe, por telefone) os sintomas e a temperatura nos dias depois da quimio.
-- Regras fixas no servidor marcam o sinal de alarme: urgente (ex.: febre ≥ 37,8 °C até 21 dias após a quimio, suspeita de
-- neutropenia febril) ou moderado. O alarme abre um alerta para a equipe ligar, com prazo (1 h ou 24 h) e a conduta
-- registrada. O relato não muda depois de gravado; só o tratamento do alerta (uma vez).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS symptom_reports (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  patient_id         uuid NOT NULL,
  channel            text NOT NULL CHECK (channel IN ('portal','equipe')),
  -- [{sintoma, grau 0..3}] (0 nenhum, 1 leve, 2 moderado, 3 grave)
  items              jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 12),
  temperature        numeric(3,1) CHECK (temperature IS NULL OR temperature BETWEEN 34 AND 43),
  notes              text CHECK (notes IS NULL OR length(notes) BETWEEN 2 AND 1000),
  chemo_appointment_id uuid,                     -- a última quimio realizada até 21 dias antes do relato
  days_after_chemo   integer CHECK (days_after_chemo IS NULL OR days_after_chemo BETWEEN 0 AND 21),
  severity           text NOT NULL CHECK (severity IN ('sem_alarme','moderado','urgente')),
  alarm_reasons      text[] NOT NULL DEFAULT '{}',
  due_at             timestamptz,                -- prazo para a equipe ligar
  reported_by        text NOT NULL,
  reported_at        timestamptz NOT NULL DEFAULT now(),
  -- tratamento do alerta
  handled_at         timestamptz,
  handled_by         text,
  outcome            text CHECK (outcome IN ('orientado','consulta_antecipada','pronto_atendimento','internacao','sem_contato')),
  outcome_notes      text CHECK (outcome_notes IS NULL OR length(outcome_notes) BETWEEN 3 AND 1000),
  UNIQUE (tenant_id, id),
  CHECK ((severity = 'sem_alarme') = (due_at IS NULL)),
  CHECK ((severity = 'sem_alarme') = (cardinality(alarm_reasons) = 0)),
  CHECK (severity <> 'sem_alarme' OR handled_at IS NULL),
  CHECK ((handled_at IS NULL) = (handled_by IS NULL) AND (handled_at IS NULL) = (outcome IS NULL)),
  CHECK ((chemo_appointment_id IS NULL) = (days_after_chemo IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, chemo_appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS symptom_reports_paciente_idx ON symptom_reports (tenant_id, patient_id, reported_at DESC);
CREATE INDEX IF NOT EXISTS symptom_reports_abertos_idx ON symptom_reports (tenant_id, due_at) WHERE severity <> 'sem_alarme' AND handled_at IS NULL;
CREATE INDEX IF NOT EXISTS symptom_reports_data_idx ON symptom_reports (tenant_id, reported_at DESC);

-- o relato não muda; o alerta é tratado uma vez
CREATE OR REPLACE FUNCTION symptom_reports_imutavel() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF (NEW.patient_id, NEW.channel, NEW.items, NEW.temperature, NEW.notes, NEW.chemo_appointment_id, NEW.days_after_chemo, NEW.severity,
      NEW.alarm_reasons, NEW.due_at, NEW.reported_by, NEW.reported_at)
     IS DISTINCT FROM
     (OLD.patient_id, OLD.channel, OLD.items, OLD.temperature, OLD.notes, OLD.chemo_appointment_id, OLD.days_after_chemo, OLD.severity,
      OLD.alarm_reasons, OLD.due_at, OLD.reported_by, OLD.reported_at) THEN
    RAISE EXCEPTION 'relato de sintomas não pode ser alterado' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.handled_at IS NOT NULL THEN
    RAISE EXCEPTION 'alerta já tratado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS symptom_reports_imutavel ON symptom_reports;
CREATE TRIGGER symptom_reports_imutavel BEFORE UPDATE ON symptom_reports FOR EACH ROW EXECUTE FUNCTION symptom_reports_imutavel();

ALTER TABLE symptom_reports ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON symptom_reports USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON symptom_reports TO ligasystem_app;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON symptom_reports FROM %I', r);
    END IF;
  END LOOP;
END $$;
