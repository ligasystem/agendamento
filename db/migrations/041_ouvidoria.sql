-- SAC / Ouvidoria e pesquisa de satisfação (ADR-041).
-- ombudsman_cases: manifestação (reclamação, elogio, sugestão, solicitação, denúncia, informação) com protocolo
--   OUV-AAAA-NNNNNN, prazo em dias úteis, encaminhamento à área, resposta ao manifestante, encerramento com avaliação
--   e reabertura.
-- ombudsman_events: histórico da manifestação (só inclusão).
-- satisfaction_surveys: nota 0–10 (NPS) por atendimento realizado, uma por atendimento.

CREATE TABLE IF NOT EXISTS ombudsman_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('reclamacao','elogio','sugestao','solicitacao','denuncia','informacao')),
  channel text NOT NULL CHECK (channel IN ('presencial','telefone','whatsapp','email','site','caixa_sugestoes','pesquisa')),
  anonymous boolean NOT NULL DEFAULT false,
  requester_name text,
  requester_contact text,
  patient_id uuid,
  appointment_id uuid,
  survey_id uuid,
  area text NOT NULL CHECK (area IN ('recepcao','enfermagem','medica','farmacia','faturamento','higienizacao','nutricao','estrutura','agendamento','outros')),
  description text NOT NULL,
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal','alta')),
  status text NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','em_analise','respondida','encerrada')),
  due_on date NOT NULL,
  assigned_to text,
  response text,
  response_channel text CHECK (response_channel IN ('telefone','whatsapp','email','presencial','carta','sem_retorno')),
  responded_by text,
  responded_at timestamptz,
  closed_by text,
  closed_at timestamptz,
  satisfaction smallint CHECK (satisfaction BETWEEN 1 AND 5),
  resolved boolean,
  reopen_count int NOT NULL DEFAULT 0,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (NOT anonymous OR (requester_name IS NULL AND requester_contact IS NULL)),
  CHECK (status IN ('aberta','em_analise') OR (response IS NOT NULL AND responded_at IS NOT NULL)),
  CHECK (status <> 'encerrada' OR closed_at IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS ombudsman_cases_status_idx ON ombudsman_cases (tenant_id, status, due_on);
CREATE INDEX IF NOT EXISTS ombudsman_cases_patient_idx ON ombudsman_cases (patient_id);
CREATE INDEX IF NOT EXISTS ombudsman_cases_appointment_idx ON ombudsman_cases (appointment_id);
CREATE INDEX IF NOT EXISTS ombudsman_cases_created_idx ON ombudsman_cases (tenant_id, created_at);

CREATE TABLE IF NOT EXISTS ombudsman_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  case_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('registro','encaminhamento','parecer','resposta','encerramento','reabertura')),
  note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, case_id) REFERENCES ombudsman_cases(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS ombudsman_events_case_idx ON ombudsman_events (case_id, created_at);

CREATE TABLE IF NOT EXISTS satisfaction_surveys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  score smallint NOT NULL CHECK (score BETWEEN 0 AND 10),
  comment text,
  channel text NOT NULL CHECK (channel IN ('presencial','telefone','whatsapp','email','site')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, appointment_id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS satisfaction_surveys_patient_idx ON satisfaction_surveys (patient_id);
CREATE INDEX IF NOT EXISTS satisfaction_surveys_created_idx ON satisfaction_surveys (tenant_id, created_at);
DO $$ BEGIN
  ALTER TABLE ombudsman_cases ADD CONSTRAINT ombudsman_cases_survey_fk FOREIGN KEY (tenant_id, survey_id) REFERENCES satisfaction_surveys(tenant_id, id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS ombudsman_cases_survey_uq ON ombudsman_cases (survey_id) WHERE survey_id IS NOT NULL;

DO $$ BEGIN
  CREATE TRIGGER ombudsman_cases_touch BEFORE UPDATE ON ombudsman_cases FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ombudsman_cases', 'ombudsman_events', 'satisfaction_surveys'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON ombudsman_cases TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON ombudsman_events TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON satisfaction_surveys TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['ombudsman_cases', 'ombudsman_events', 'satisfaction_surveys'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
