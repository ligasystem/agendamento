-- =====================================================================================
-- 012 · SUS APAC (Autorização de Procedimentos Ambulatoriais de Alta Complexidade) em oncologia
-- Controle do hospital: solicitação → autorização do gestor (número + validade de até 3 competências)
-- → produção por competência (sessões realizadas) → encerramento. O arquivo oficial do SIA/DATASUS
-- não é gerado aqui: o CSV por competência alimenta o sistema oficial de faturamento.
-- =====================================================================================
ALTER TABLE patients ADD COLUMN IF NOT EXISTS cns text CHECK (cns IS NULL OR cns ~ '^\d{15}$');   -- Cartão Nacional de Saúde
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS cns text CHECK (cns IS NULL OR cns ~ '^\d{15}$');

CREATE TABLE IF NOT EXISTS apacs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  modality text NOT NULL CHECK (modality IN ('quimioterapia','radioterapia')),
  procedure_code text NOT NULL CHECK (procedure_code ~ '^\d{10}$'),          -- SIGTAP (grupo 03.04: oncologia)
  procedure_name text NOT NULL,
  cid text NOT NULL CHECK (cid ~ '^[CD][0-9]{2}(\.?[0-9])?$'),
  diagnosis_date date,
  stage text,                                                               -- estadiamento (ex.: T2N1M0, IIB)
  purpose text NOT NULL CHECK (purpose IN ('curativa','paliativa','adjuvante','neoadjuvante','controle_tumoral')),
  requesting_professional_id uuid,
  radiotherapy_course_id uuid,
  number text CHECK (number IS NULL OR number ~ '^\d{13}$'),                -- número emitido pelo gestor
  status text NOT NULL DEFAULT 'solicitada' CHECK (status IN ('solicitada','autorizada','negada','encerrada')),
  valid_from date, valid_until date,
  decision_reason text,                                                     -- negativa ou motivo de encerramento
  notes text,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  decided_by text, decided_at timestamptz,
  UNIQUE (tenant_id, id),
  CHECK (status <> 'autorizada' OR (number IS NOT NULL AND valid_from IS NOT NULL AND valid_until IS NOT NULL)),
  CHECK (valid_until IS NULL OR valid_until >= valid_from),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, requesting_professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, radiotherapy_course_id) REFERENCES radiotherapy_courses(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS apacs_number_uq ON apacs (tenant_id, number) WHERE number IS NOT NULL;
CREATE INDEX IF NOT EXISTS apacs_patient_idx ON apacs (tenant_id, patient_id);

ALTER TABLE apacs ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON apacs USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON apacs TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON apacs FROM %I', r);
    END IF;
  END LOOP;
END $$;
