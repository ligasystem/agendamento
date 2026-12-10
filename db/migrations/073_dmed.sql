-- =====================================================================================
-- 073 · DMED (ADR-084)
-- Responsável financeiro do paciente: quem paga o atendimento particular quando não é o próprio paciente
-- (menor de idade, dependente). Vai como RPPSS na DMED, com o paciente como beneficiário (BRPPSS).
-- O CPF fica cifrado como o do paciente (ADR-058): pii_enc + hash HMAC para a busca.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS patient_payers (
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  patient_id   uuid NOT NULL,
  name         text NOT NULL CHECK (length(name) BETWEEN 3 AND 60),
  cpf_enc      bytea NOT NULL,
  cpf_hash     text NOT NULL,
  relationship text CHECK (relationship IS NULL OR length(relationship) <= 40),
  updated_by   text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, patient_id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS patient_payers_cpf_idx ON patient_payers (tenant_id, cpf_hash);

ALTER TABLE patient_payers ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON patient_payers USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON patient_payers TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON patient_payers FROM %I', r);
    END IF;
  END LOOP;
END $$;
