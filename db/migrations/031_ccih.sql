-- =====================================================================================
-- 031 · CCIH: liberação de antimicrobiano (pedido, decisão da CCIH, revisão no 3º dia,
-- encerramento), vigilância de infecções relacionadas à assistência (IRAS) com germe
-- multirresistente e precauções de isolamento do paciente (automáticas no germe MR).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS antimicrobial_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                        -- AM-AAAA-000001
  patient_id uuid NOT NULL,
  appointment_id uuid,
  prescriber_id uuid NOT NULL,
  drug text NOT NULL,
  dose text NOT NULL,                                        -- dose e intervalo (ex.: 1 g de 8/8 h)
  route text NOT NULL DEFAULT 'IV' CHECK (route IN ('IV','VO','IM')),
  indication text NOT NULL CHECK (indication IN ('empirica','terapeutica','profilatica')),
  infection_site text NOT NULL CHECK (infection_site IN ('neutropenia_febril','corrente_sanguinea','pulmonar','urinaria','pele_partes_moles',
                                                         'abdominal','sitio_cirurgico','outro')),
  culture_collected boolean NOT NULL,
  started_on date NOT NULL,
  planned_days int NOT NULL CHECK (planned_days BETWEEN 1 AND 60),
  justification text NOT NULL,
  status text NOT NULL DEFAULT 'aguardando' CHECK (status IN ('aguardando','aprovada','reprovada','suspensa','encerrada')),
  requested_by text NOT NULL, requested_at timestamptz NOT NULL DEFAULT now(),
  decided_by text, decided_at timestamptz, decision_notes text,
  review_due date NOT NULL,                                  -- revisão do 3º dia (cultura, descalonamento)
  reviewed_by text, reviewed_at timestamptz, review_conduct text CHECK (review_conduct IN ('manter','descalonar','trocar','suspender')), review_notes text,
  ended_by text, ended_at timestamptz, end_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status NOT IN ('aprovada','reprovada') OR decided_at IS NOT NULL),
  CHECK (status NOT IN ('suspensa','encerrada') OR ended_at IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, prescriber_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS antimicrobial_requests_status_idx ON antimicrobial_requests (tenant_id, status);
CREATE INDEX IF NOT EXISTS antimicrobial_requests_patient_idx ON antimicrobial_requests (tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS antimicrobial_requests_appointment_idx ON antimicrobial_requests (appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS antimicrobial_requests_prescriber_idx ON antimicrobial_requests (prescriber_id);

CREATE TABLE IF NOT EXISTS infection_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                        -- IR-AAAA-000001
  patient_id uuid NOT NULL,
  appointment_id uuid,
  site text NOT NULL CHECK (site IN ('corrente_sanguinea','pulmonar','urinaria','pele_partes_moles','sitio_cirurgico','outro')),
  device text NOT NULL DEFAULT 'nenhum' CHECK (device IN ('nenhum','cateter_central','cateter_implantado','picc','sonda_vesical','ventilacao')),
  onset_on date NOT NULL,
  microorganism text,
  resistance text NOT NULL DEFAULT 'nenhuma' CHECK (resistance IN ('nenhuma','mrsa','vre','esbl','kpc','carbapenem_resistente','outra_mr')),
  description text NOT NULL,
  status text NOT NULL DEFAULT 'investigacao' CHECK (status IN ('investigacao','confirmada','descartada')),
  reported_by text NOT NULL, reported_at timestamptz NOT NULL DEFAULT now(),
  closed_by text, closed_at timestamptz, criteria text,     -- critério diagnóstico (confirmação) ou motivo (descarte)
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status = 'investigacao' OR (closed_at IS NOT NULL AND criteria IS NOT NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS infection_cases_status_idx ON infection_cases (tenant_id, status, onset_on);
CREATE INDEX IF NOT EXISTS infection_cases_patient_idx ON infection_cases (tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS infection_cases_appointment_idx ON infection_cases (appointment_id) WHERE appointment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS patient_precautions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('contato','goticulas','aerossois','protetora')),
  reason text NOT NULL,
  infection_case_id uuid,                                    -- origem (germe multirresistente)
  started_by text NOT NULL, started_at timestamptz NOT NULL DEFAULT now(),
  ended_by text, ended_at timestamptz, end_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (ended_at IS NULL OR end_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, infection_case_id) REFERENCES infection_cases(tenant_id, id)
);
-- uma precaução ativa de cada tipo por paciente
CREATE UNIQUE INDEX IF NOT EXISTS patient_precautions_active_uq ON patient_precautions (tenant_id, patient_id, kind) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS patient_precautions_patient_idx ON patient_precautions (patient_id);
CREATE INDEX IF NOT EXISTS patient_precautions_case_idx ON patient_precautions (infection_case_id) WHERE infection_case_id IS NOT NULL;

DO $$ BEGIN
  CREATE TRIGGER antimicrobial_requests_touch BEFORE UPDATE ON antimicrobial_requests FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER infection_cases_touch BEFORE UPDATE ON infection_cases FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER patient_precautions_touch BEFORE UPDATE ON patient_precautions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['antimicrobial_requests', 'infection_cases', 'patient_precautions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO ligasystem_app, ligasystem_worker', t);
  END LOOP;
END $$;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['antimicrobial_requests', 'infection_cases', 'patient_precautions'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
