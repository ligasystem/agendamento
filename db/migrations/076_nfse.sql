-- =====================================================================================
-- 076 · NFS-e (ADR-087)
-- Controle das notas fiscais de serviço emitidas no Emissor Nacional (gratuito): a DPS é montada aqui com
-- numeração própria (série + número), valores, ISS e retenções; a nota é emitida no portal e o número e a chave
-- de acesso voltam para cá. Cada conta (financial_record) fica em no máximo uma nota ativa.
-- O documento do tomador (CPF do paciente ou do responsável, CNPJ da operadora) fica cifrado como o CPF do paciente.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS tenant_nfse (
  tenant_id              uuid PRIMARY KEY REFERENCES tenants(id),
  municipal_registration text CHECK (municipal_registration IS NULL OR municipal_registration ~ '^[0-9A-Za-z.\-/]{1,20}$'),
  city_ibge              text CHECK (city_ibge IS NULL OR city_ibge ~ '^\d{7}$'),
  tax_regime             text NOT NULL DEFAULT 'simples_nacional'
                         CHECK (tax_regime IN ('simples_nacional','mei','lucro_presumido','lucro_real')),
  iss_rate               numeric(5,2) NOT NULL DEFAULT 2 CHECK (iss_rate BETWEEN 0 AND 5),
  service_code           text NOT NULL DEFAULT '040101' CHECK (service_code ~ '^\d{6}$'),   -- cTribNac (LC 116: 4.01 medicina)
  nbs_code               text CHECK (nbs_code IS NULL OR nbs_code ~ '^\d{9}$'),
  series                 text NOT NULL DEFAULT '1' CHECK (series ~ '^\d{1,5}$'),
  description            text NOT NULL DEFAULT 'Serviços médicos e hospitalares' CHECK (length(description) BETWEEN 5 AND 500),
  insurer_iss_withheld   boolean NOT NULL DEFAULT false,
  insurer_irrf_rate      numeric(5,2) NOT NULL DEFAULT 0 CHECK (insurer_irrf_rate BETWEEN 0 AND 30),
  insurer_csrf_rate      numeric(5,2) NOT NULL DEFAULT 0 CHECK (insurer_csrf_rate BETWEEN 0 AND 30),
  updated_by             text NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE insurers ADD COLUMN IF NOT EXISTS cnpj text;
DO $$ BEGIN
  ALTER TABLE insurers ADD CONSTRAINT insurers_cnpj_ck CHECK (cnpj IS NULL OR cnpj ~ '^\d{14}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS service_invoices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  series         text NOT NULL,
  dps_number     integer NOT NULL CHECK (dps_number > 0),
  status         text NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','emitida','cancelada')),
  taker_kind     text NOT NULL CHECK (taker_kind IN ('pf','pj')),
  patient_id     uuid,
  insurer_id     uuid,
  taker_name     text NOT NULL CHECK (length(taker_name) BETWEEN 2 AND 150),
  taker_doc_enc  bytea,
  competence     date NOT NULL,
  service_code   text NOT NULL CHECK (service_code ~ '^\d{6}$'),
  nbs_code       text,
  city_ibge      text,
  description    text NOT NULL CHECK (length(description) BETWEEN 5 AND 2000),
  amount         numeric(12,2) NOT NULL CHECK (amount > 0),
  iss_rate       numeric(5,2) NOT NULL CHECK (iss_rate BETWEEN 0 AND 5),
  iss_amount     numeric(12,2) NOT NULL CHECK (iss_amount >= 0),
  iss_withheld   boolean NOT NULL DEFAULT false,
  irrf_amount    numeric(12,2) NOT NULL DEFAULT 0 CHECK (irrf_amount >= 0),
  csrf_amount    numeric(12,2) NOT NULL DEFAULT 0 CHECK (csrf_amount >= 0),
  net_amount     numeric(12,2) NOT NULL CHECK (net_amount >= 0),
  nfse_number    text CHECK (nfse_number IS NULL OR nfse_number ~ '^\d{1,15}$'),
  access_key     text CHECK (access_key IS NULL OR access_key ~ '^\d{50}$'),
  issued_on      date,
  cancel_reason  text CHECK (cancel_reason IS NULL OR length(cancel_reason) BETWEEN 5 AND 300),
  canceled_by    text,
  canceled_at    timestamptz,
  was_issued     boolean NOT NULL DEFAULT false,
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, series, dps_number),
  CHECK (status <> 'emitida' OR (nfse_number IS NOT NULL AND access_key IS NOT NULL AND issued_on IS NOT NULL AND canceled_at IS NULL)),
  CHECK (status <> 'cancelada' OR (canceled_at IS NOT NULL AND cancel_reason IS NOT NULL)),
  CHECK (status <> 'pendente' OR (nfse_number IS NULL AND canceled_at IS NULL)),
  CHECK (was_issued = (nfse_number IS NOT NULL)),
  CHECK ((taker_kind = 'pf') = (patient_id IS NOT NULL) AND (taker_kind = 'pj') = (insurer_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS service_invoices_key_uq ON service_invoices (tenant_id, access_key) WHERE access_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS service_invoices_status_idx ON service_invoices (tenant_id, status, competence);

CREATE TABLE IF NOT EXISTS service_invoice_items (
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  invoice_id          uuid NOT NULL,
  financial_record_id uuid NOT NULL,
  amount              numeric(12,2) NOT NULL CHECK (amount > 0),
  active              boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, invoice_id, financial_record_id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES service_invoices(tenant_id, id),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS service_invoice_items_active_uq ON service_invoice_items (tenant_id, financial_record_id) WHERE active;

ALTER TABLE tenant_nfse ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_invoice_items ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON tenant_nfse USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON service_invoices USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON service_invoice_items USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON tenant_nfse, service_invoices, service_invoice_items TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON tenant_nfse, service_invoices, service_invoice_items FROM %I', r);
    END IF;
  END LOOP;
END $$;
