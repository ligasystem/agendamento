-- Padrão TISS 4.03.00: guia de solicitação SP/SADT em XML e resposta de autorização da operadora (ADR-063).
-- tenant_tiss: CNES do hospital e UF (para o conselho que não traz UF, ex.: CRN-3). O app não altera tenants (002).
-- insurers: código do hospital na operadora (sem ele vai o CNPJ).
-- tiss_guides: uma guia por atendimento; o XML gerado fica guardado como foi entregue, com o hash do epílogo.

CREATE TABLE tenant_tiss (
  tenant_id  uuid PRIMARY KEY REFERENCES tenants(id),
  cnes       text CHECK (cnes IS NULL OR cnes ~ '^\d{7}$'),
  uf         text CHECK (uf IS NULL OR uf ~ '^[A-Z]{2}$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
ALTER TABLE tenant_tiss ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_tiss USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
GRANT SELECT, INSERT, UPDATE ON tenant_tiss TO ligasystem_app;
ALTER TABLE insurers ADD COLUMN IF NOT EXISTS tiss_provider_code text CHECK (tiss_provider_code IS NULL OR length(tiss_provider_code) BETWEEN 1 AND 14);

CREATE TABLE tiss_guides (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  financial_record_id   uuid NOT NULL,
  appointment_id        uuid NOT NULL,
  insurer_id            uuid NOT NULL,
  seq                   int NOT NULL CHECK (seq > 0),
  guide_number          text NOT NULL,                      -- numeroGuiaPrestador
  tiss_version          text NOT NULL,
  xml                   text NOT NULL,
  hash                  text NOT NULL CHECK (hash ~ '^[0-9a-f]{32}$'),
  status                text NOT NULL DEFAULT 'gerada' CHECK (status IN ('gerada','em_analise','autorizada','autorizada_parcial','negada',
                                                              'aguardando_justificativa','aguardando_documentacao','cancelada')),
  operator_guide_number text,
  password              text,
  password_valid_until  date,
  denial_codes          text[] NOT NULL DEFAULT '{}',
  operator_note         text,
  response_xml          text,
  responded_at          timestamptz,
  created_by            text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, seq),
  UNIQUE (tenant_id, guide_number),
  UNIQUE (tenant_id, financial_record_id),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id)
);
CREATE INDEX ON tiss_guides (tenant_id, status, created_at DESC);
ALTER TABLE tiss_guides ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tiss_guides USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
GRANT SELECT, INSERT, UPDATE ON tiss_guides TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON tiss_guides, tenant_tiss FROM %I', r);
    END IF;
  END LOOP;
END $$;
