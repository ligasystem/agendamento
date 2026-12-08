-- =====================================================================================
-- 027 · Pronto-atendimento oncológico com classificação de risco: chegada, triagem por cor
-- (tempo-alvo até o médico), alerta de neutropenia febril e de sepse (antibiótico em até
-- 60 minutos da chegada), atendimento, observação e desfecho.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS emergency_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                        -- PA-AAAA-000001
  patient_id uuid NOT NULL,
  arrived_at timestamptz NOT NULL DEFAULT now(),
  arrival_mode text NOT NULL DEFAULT 'meios_proprios' CHECK (arrival_mode IN ('meios_proprios','ambulancia','samu','transferencia')),
  complaint text NOT NULL,
  status text NOT NULL DEFAULT 'aguardando_triagem'
    CHECK (status IN ('aguardando_triagem','aguardando_atendimento','em_atendimento','em_observacao','finalizado','evadido')),
  registered_by text NOT NULL,
  -- triagem (a última; as anteriores ficam na auditoria)
  triaged_at timestamptz, triaged_by text,
  risk_color text CHECK (risk_color IN ('vermelho','laranja','amarelo','verde','azul')),
  nurse_color text CHECK (nurse_color IN ('vermelho','laranja','amarelo','verde','azul')),
  temperature numeric(4,1), heart_rate int, resp_rate int, systolic_bp int, diastolic_bp int, spo2 int, pain int,
  altered_mental boolean NOT NULL DEFAULT false,
  last_chemo_on date,                                        -- última quimioterapia (informada ou da agenda)
  febrile_neutropenia_alert boolean NOT NULL DEFAULT false,
  sepsis_alert boolean NOT NULL DEFAULT false,
  escalation_reasons jsonb NOT NULL DEFAULT '[]',
  triage_notes text,
  -- atendimento
  seen_at timestamptz, seen_by text, professional_id uuid,
  antibiotic_at timestamptz, antibiotic_by text,
  observation_at timestamptz,
  outcome text CHECK (outcome IN ('alta','internacao','transferencia','obito','evasao')),
  outcome_at timestamptz, outcome_by text, outcome_notes text,
  no_antibiotic_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status = 'aguardando_triagem' OR status = 'evadido' OR risk_color IS NOT NULL),
  CHECK (status NOT IN ('em_atendimento','em_observacao','finalizado') OR seen_at IS NOT NULL),
  CHECK (status NOT IN ('finalizado','evadido') OR (outcome IS NOT NULL AND outcome_at IS NOT NULL)),
  CHECK (pain IS NULL OR pain BETWEEN 0 AND 10),
  CHECK (spo2 IS NULL OR spo2 BETWEEN 30 AND 100),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS emergency_visits_status_idx ON emergency_visits (tenant_id, status);
CREATE INDEX IF NOT EXISTS emergency_visits_arrived_idx ON emergency_visits (tenant_id, arrived_at);
CREATE INDEX IF NOT EXISTS emergency_visits_patient_idx ON emergency_visits (tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS emergency_visits_professional_idx ON emergency_visits (professional_id) WHERE professional_id IS NOT NULL;
-- um paciente não tem duas passagens abertas ao mesmo tempo
CREATE UNIQUE INDEX IF NOT EXISTS emergency_visits_open_patient_uq ON emergency_visits (tenant_id, patient_id)
  WHERE status IN ('aguardando_triagem','aguardando_atendimento','em_atendimento','em_observacao');

DO $$ BEGIN
  CREATE TRIGGER emergency_visits_touch BEFORE UPDATE ON emergency_visits FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE emergency_visits ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON emergency_visits USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON emergency_visits TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON emergency_visits FROM %I', r);
    END IF;
  END LOOP;
END $$;
