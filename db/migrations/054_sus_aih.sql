-- SUS AIH: laudo de solicitação, autorização do gestor, internação, alta, lote por competência e retorno do SIH (ADR-054).
-- aih_requests: laudo LA-AAAA-NNNNNN (CNS, procedimento SIGTAP hospitalar, CID, caráter eletivo ou de urgência, justificativa,
--   médico solicitante, média de permanência) → AIH autorizada pelo gestor (número de 13 dígitos) → internação → alta
--   (motivo de saída do SIH, procedimento realizado, diárias de UTI) → apresentação no lote da competência → retorno
--   (aprovada com valor ou rejeitada com motivo; a rejeitada pode ser corrigida e reapresentada).
-- aih_batches: lote de apresentação por competência, com o CSV que alimenta o sistema oficial (SISAIH01/SIH).

CREATE TABLE IF NOT EXISTS aih_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  competence text NOT NULL CHECK (competence ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  aih_count int NOT NULL CHECK (aih_count >= 1),
  closed_by text NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, competence)
);

CREATE TABLE IF NOT EXISTS aih_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  patient_id uuid NOT NULL,
  character text NOT NULL CHECK (character IN ('eletivo','urgencia')),
  procedure_code text NOT NULL CHECK (procedure_code ~ '^0[345]\d{8}$'),
  procedure_name text NOT NULL,
  cid_main text NOT NULL CHECK (cid_main ~ '^[A-Z]\d{2}(\.\d)?$'),
  cid_secondary text CHECK (cid_secondary ~ '^[A-Z]\d{2}(\.\d)?$'),
  justification text NOT NULL,
  requesting_professional_id uuid NOT NULL,
  expected_days int NOT NULL CHECK (expected_days BETWEEN 1 AND 365),
  status text NOT NULL DEFAULT 'solicitada' CHECK (status IN ('solicitada','autorizada','negada','internado','alta','apresentada','aprovada','rejeitada','cancelada')),
  aih_number text CHECK (aih_number ~ '^\d{13}$'),
  authorized_on date,
  decided_by text,
  decided_at timestamptz,
  denial_reason text,
  admission_date date,
  discharge_date date,
  discharge_reason text CHECK (discharge_reason IN ('11','12','14','15','16','18','31','41','42','43')),
  performed_code text CHECK (performed_code ~ '^0[345]\d{8}$'),
  performed_name text,
  change_authorization text,
  long_stay_justification text,
  icu_days int CHECK (icu_days BETWEEN 0 AND 365),
  competence text CHECK (competence ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  batch_id uuid,
  presentations int NOT NULL DEFAULT 0,
  rejections int NOT NULL DEFAULT 0,
  approved_value numeric(12,2) CHECK (approved_value > 0),
  rejection_reason text,
  returned_by text,
  returned_at timestamptz,
  cancel_reason text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status IN ('solicitada','negada','cancelada') OR (aih_number IS NOT NULL AND authorized_on IS NOT NULL)),
  CHECK (status <> 'negada' OR denial_reason IS NOT NULL),
  CHECK (status <> 'cancelada' OR cancel_reason IS NOT NULL),
  CHECK (character <> 'urgencia' OR admission_date IS NOT NULL),
  CHECK (status NOT IN ('internado','alta','apresentada','aprovada','rejeitada') OR admission_date IS NOT NULL),
  CHECK (status NOT IN ('alta','apresentada','aprovada','rejeitada') OR (discharge_date IS NOT NULL AND discharge_reason IS NOT NULL AND performed_code IS NOT NULL AND competence IS NOT NULL)),
  CHECK (discharge_date IS NULL OR discharge_date >= admission_date),
  CHECK (status NOT IN ('apresentada','aprovada','rejeitada') OR batch_id IS NOT NULL),
  CHECK (status <> 'aprovada' OR approved_value IS NOT NULL),
  CHECK (status <> 'rejeitada' OR rejection_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, requesting_professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES aih_batches(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS aih_requests_number_uq ON aih_requests (tenant_id, aih_number) WHERE aih_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS aih_requests_open_uq ON aih_requests (tenant_id, patient_id) WHERE status IN ('solicitada','autorizada','internado');
CREATE INDEX IF NOT EXISTS aih_requests_patient_idx ON aih_requests (patient_id);
CREATE INDEX IF NOT EXISTS aih_requests_professional_idx ON aih_requests (requesting_professional_id);
CREATE INDEX IF NOT EXISTS aih_requests_batch_idx ON aih_requests (batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS aih_requests_status_idx ON aih_requests (tenant_id, status, competence);

DO $$ BEGIN
  CREATE TRIGGER aih_requests_touch BEFORE UPDATE ON aih_requests FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['aih_batches', 'aih_requests'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT ON aih_batches TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, UPDATE ON aih_requests TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['aih_batches', 'aih_requests'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
