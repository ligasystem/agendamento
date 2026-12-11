-- =====================================================================================
-- 081 · Conferência das vendas da adquirente (ADR-092)
-- O relatório de vendas da maquininha (CSV) é importado linha a linha e conferido com as vendas no cartão do sistema
-- (recebíveis agrupados pelo recebimento): taxa cobrada x contratada, valor, modalidade e parcelas, venda só na
-- maquininha e venda só no sistema. Reimportar o mesmo arquivo ou um período sobreposto não duplica (chave da linha).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS card_sale_imports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  acquirer_id  uuid NOT NULL,
  file_name    text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 200),
  file_sha256  text NOT NULL CHECK (file_sha256 ~ '^[a-f0-9]{64}$'),
  period_from  date NOT NULL,
  period_to    date NOT NULL CHECK (period_to >= period_from),
  lines_read   integer NOT NULL CHECK (lines_read >= 0),
  lines_new    integer NOT NULL CHECK (lines_new >= 0),
  lines_ignored integer NOT NULL DEFAULT 0 CHECK (lines_ignored >= 0),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, acquirer_id, file_sha256),
  FOREIGN KEY (tenant_id, acquirer_id) REFERENCES card_acquirers(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS card_sale_lines (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  import_id           uuid NOT NULL,
  acquirer_id         uuid NOT NULL,
  line_key            text NOT NULL CHECK (line_key ~ '^[a-f0-9]{40}$'),
  sale_date           date NOT NULL,
  nsu                 text CHECK (nsu IS NULL OR length(nsu) <= 40),
  auth_code           text CHECK (auth_code IS NULL OR length(auth_code) <= 40),
  modality            text CHECK (modality IS NULL OR modality IN ('debito','credito','parcelado')),
  installments        integer NOT NULL DEFAULT 1 CHECK (installments BETWEEN 1 AND 24),
  gross               numeric(12,2) NOT NULL CHECK (gross > 0),
  fee                 numeric(12,2) CHECK (fee IS NULL OR fee >= 0),
  brand               text CHECK (brand IS NULL OR length(brand) <= 40),
  status              text NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','conferida','taxa_divergente','divergente','so_na_maquininha')),
  financial_record_id uuid,
  expected_fee        numeric(12,2),
  divergences         text[] NOT NULL DEFAULT '{}',
  resolved_at         timestamptz,
  resolved_by         text,
  resolution_note     text CHECK (resolution_note IS NULL OR length(resolution_note) BETWEEN 5 AND 300),
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, acquirer_id, line_key),
  CHECK ((status IN ('conferida','taxa_divergente','divergente')) = (financial_record_id IS NOT NULL)),
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL) AND (resolved_at IS NULL) = (resolution_note IS NULL)),
  FOREIGN KEY (tenant_id, import_id) REFERENCES card_sale_imports(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, acquirer_id) REFERENCES card_acquirers(tenant_id, id),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id)
);
-- uma venda do sistema casa com uma linha da maquininha
CREATE UNIQUE INDEX IF NOT EXISTS card_sale_lines_venda_uq ON card_sale_lines (tenant_id, financial_record_id) WHERE financial_record_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS card_sale_lines_periodo_idx ON card_sale_lines (tenant_id, acquirer_id, sale_date);

ALTER TABLE card_sale_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE card_sale_lines ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON card_sale_imports USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON card_sale_lines USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- desfazer uma importação apaga as linhas dela (dado derivado do arquivo; a auditoria guarda o registro)
GRANT SELECT, INSERT, UPDATE, DELETE ON card_sale_imports, card_sale_lines TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON card_sale_imports, card_sale_lines FROM %I', r);
    END IF;
  END LOOP;
END $$;
