-- =====================================================================================
-- 065 · Conciliação de repasse de convênio agrupado e líquido de impostos (ADR-069)
-- Um crédito do extrato paga vários demonstrativos do mesmo convênio e chega líquido das
-- retenções na fonte (IR, PIS/COFINS/CSLL, ISS). O vínculo crédito ↔ demonstrativo passa
-- para uma tabela própria (um demonstrativo concilia uma vez só); as retenções ficam no
-- lançamento. Os vínculos antigos (bank_statement_lines.insurer_payment_id) são copiados.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS bank_line_insurer_payments (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  line_id uuid NOT NULL,
  insurer_payment_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (line_id, insurer_payment_id),
  UNIQUE (tenant_id, insurer_payment_id),
  FOREIGN KEY (tenant_id, line_id) REFERENCES bank_statement_lines(tenant_id, id),
  FOREIGN KEY (tenant_id, insurer_payment_id) REFERENCES insurer_payments(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS bank_line_insurer_payments_payment_idx ON bank_line_insurer_payments (insurer_payment_id);

INSERT INTO bank_line_insurer_payments (tenant_id, line_id, insurer_payment_id)
SELECT tenant_id, id, insurer_payment_id FROM bank_statement_lines WHERE insurer_payment_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- retenções na fonte do repasse (o crédito = soma dos demonstrativos − retenções)
ALTER TABLE bank_statement_lines
  ADD COLUMN IF NOT EXISTS withheld_ir numeric(14,2) NOT NULL DEFAULT 0 CHECK (withheld_ir >= 0),
  ADD COLUMN IF NOT EXISTS withheld_pcc numeric(14,2) NOT NULL DEFAULT 0 CHECK (withheld_pcc >= 0),
  ADD COLUMN IF NOT EXISTS withheld_iss numeric(14,2) NOT NULL DEFAULT 0 CHECK (withheld_iss >= 0),
  ADD COLUMN IF NOT EXISTS withheld_other numeric(14,2) NOT NULL DEFAULT 0 CHECK (withheld_other >= 0);

-- repasse conciliado: o vínculo está na tabela nova (insurer_payment_id fica só nos antigos)
ALTER TABLE bank_statement_lines DROP CONSTRAINT IF EXISTS bank_statement_lines_check;
ALTER TABLE bank_statement_lines DROP CONSTRAINT IF EXISTS bank_statement_lines_conciliacao_check;
ALTER TABLE bank_statement_lines ADD CONSTRAINT bank_statement_lines_conciliacao_check CHECK (
     (match_kind IS NULL AND payable_id IS NULL AND insurer_payment_id IS NULL AND financial_record_id IS NULL AND adjustment_category IS NULL AND matched_at IS NULL)
  OR (match_kind = 'conta_pagar' AND payable_id IS NOT NULL AND matched_at IS NOT NULL)
  OR (match_kind = 'repasse_convenio' AND matched_at IS NOT NULL)
  OR (match_kind = 'particular' AND financial_record_id IS NOT NULL AND matched_at IS NOT NULL)
  OR (match_kind = 'ajuste' AND adjustment_category IS NOT NULL AND matched_at IS NOT NULL));
ALTER TABLE bank_statement_lines DROP CONSTRAINT IF EXISTS bank_statement_lines_retencao_check;
ALTER TABLE bank_statement_lines ADD CONSTRAINT bank_statement_lines_retencao_check CHECK (
  match_kind = 'repasse_convenio' OR (withheld_ir = 0 AND withheld_pcc = 0 AND withheld_iss = 0 AND withheld_other = 0));

ALTER TABLE bank_line_insurer_payments ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON bank_line_insurer_payments USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, DELETE ON bank_line_insurer_payments TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON bank_line_insurer_payments FROM %I', r);
    END IF;
  END LOOP;
END $$;
