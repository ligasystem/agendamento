-- =====================================================================================
-- 070 · Retenções na fonte em contas a pagar (ADR-081)
-- A nota de serviço de pessoa jurídica entra pelo valor bruto, com as retenções do tomador:
-- IRRF (código 1708), PIS/COFINS/CSLL (CSRF, 5952), INSS (11%, cessão de mão de obra) e ISS.
-- O título ao fornecedor é o líquido; cada retenção fica a recolher e entra na guia do mês
-- (um título de impostos por tributo e competência). IRRF e CSRF pelo mês do pagamento;
-- INSS e ISS pelo mês de emissão da nota.
-- =====================================================================================
ALTER TABLE payables ADD COLUMN IF NOT EXISTS gross_amount numeric(12,2);
ALTER TABLE payables ADD COLUMN IF NOT EXISTS issued_on date;
ALTER TABLE payables ADD COLUMN IF NOT EXISTS withholding_tax text;
ALTER TABLE payables ADD COLUMN IF NOT EXISTS withholding_competence text;
DO $$ BEGIN
  ALTER TABLE payables ADD CONSTRAINT payables_gross_ck CHECK (gross_amount IS NULL OR gross_amount > amount);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE payables ADD CONSTRAINT payables_guia_ck CHECK (
    (withholding_tax IS NULL AND withholding_competence IS NULL)
    OR (withholding_tax IN ('irrf','csrf','inss','iss') AND withholding_competence ~ '^\d{4}-(0[1-9]|1[0-2])$' AND gross_amount IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- guia complementar é possível (pagamento lançado com data retroativa depois da guia): sem índice único
CREATE INDEX IF NOT EXISTS payables_guia_idx ON payables (tenant_id, withholding_competence) WHERE withholding_tax IS NOT NULL;

CREATE TABLE IF NOT EXISTS payable_withholdings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  payable_id  uuid NOT NULL,
  tax         text NOT NULL CHECK (tax IN ('irrf','csrf','inss','iss')),
  rate        numeric(5,2) NOT NULL CHECK (rate > 0 AND rate <= 30),
  base        numeric(12,2) NOT NULL CHECK (base > 0),
  amount      numeric(12,2) NOT NULL CHECK (amount > 0),
  guide_id    uuid,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, payable_id, tax),
  FOREIGN KEY (tenant_id, payable_id) REFERENCES payables(tenant_id, id),
  FOREIGN KEY (tenant_id, guide_id) REFERENCES payables(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS payable_withholdings_guide_idx ON payable_withholdings (tenant_id, guide_id) WHERE guide_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payable_withholdings_pend_idx ON payable_withholdings (tenant_id, tax) WHERE active AND guide_id IS NULL;

ALTER TABLE payable_withholdings ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON payable_withholdings USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON payable_withholdings TO ligasystem_app;
GRANT SELECT ON payable_withholdings TO ligasystem_worker;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON payable_withholdings FROM %I', r);
    END IF;
  END LOOP;
END $$;
