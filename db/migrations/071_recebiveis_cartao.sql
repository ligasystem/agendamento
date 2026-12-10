-- =====================================================================================
-- 071 · Recebíveis de cartão (ADR-082)
-- Maquininha (adquirente) com taxa e prazo por modalidade (débito, crédito à vista, parcelado).
-- A venda no cartão gera um recebível por parcela: bruto, taxa, líquido e data prevista.
-- O crédito da adquirente no extrato concilia um ou vários recebíveis (match_kind 'cartao').
-- =====================================================================================
CREATE TABLE IF NOT EXISTS card_acquirers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  name             text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  bank_account_id  uuid,
  debit_fee        numeric(5,2) NOT NULL CHECK (debit_fee >= 0 AND debit_fee <= 20),
  debit_days       int NOT NULL CHECK (debit_days BETWEEN 0 AND 120),
  credit_fee       numeric(5,2) NOT NULL CHECK (credit_fee >= 0 AND credit_fee <= 20),
  credit_days      int NOT NULL CHECK (credit_days BETWEEN 0 AND 120),
  installment_fee  numeric(5,2) NOT NULL CHECK (installment_fee >= 0 AND installment_fee <= 20),
  installment_days int NOT NULL CHECK (installment_days BETWEEN 1 AND 60),
  max_installments int NOT NULL DEFAULT 1 CHECK (max_installments BETWEEN 1 AND 18),
  active           boolean NOT NULL DEFAULT true,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name),
  FOREIGN KEY (tenant_id, bank_account_id) REFERENCES bank_accounts(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS card_receivables (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  financial_record_id uuid NOT NULL,
  cash_movement_id    uuid,
  acquirer_id         uuid NOT NULL,
  modality            text NOT NULL CHECK (modality IN ('debito','credito','parcelado')),
  installments        int NOT NULL CHECK (installments BETWEEN 1 AND 18),
  installment         int NOT NULL CHECK (installment BETWEEN 1 AND installments),
  authorization_code  text CHECK (authorization_code IS NULL OR length(authorization_code) <= 40),
  sale_date           date NOT NULL,
  expected_date       date NOT NULL CHECK (expected_date >= sale_date),
  gross               numeric(12,2) NOT NULL CHECK (gross > 0),
  fee                 numeric(12,2) NOT NULL CHECK (fee >= 0),
  net                 numeric(12,2) NOT NULL CHECK (net > 0),
  rate                numeric(5,2) NOT NULL,
  status              text NOT NULL DEFAULT 'previsto' CHECK (status IN ('previsto','recebido','cancelado')),
  bank_line_id        uuid,
  received_on         date,
  cancel_reason       text,
  created_by          text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (net = gross - fee),
  CHECK ((status = 'recebido') = (bank_line_id IS NOT NULL AND received_on IS NOT NULL)),
  CHECK (status <> 'cancelado' OR cancel_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id),
  FOREIGN KEY (tenant_id, cash_movement_id) REFERENCES cash_movements(tenant_id, id),
  FOREIGN KEY (tenant_id, acquirer_id) REFERENCES card_acquirers(tenant_id, id),
  FOREIGN KEY (tenant_id, bank_line_id) REFERENCES bank_statement_lines(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS card_receivables_prev_idx ON card_receivables (tenant_id, expected_date) WHERE status = 'previsto';
CREATE INDEX IF NOT EXISTS card_receivables_record_idx ON card_receivables (tenant_id, financial_record_id);
CREATE INDEX IF NOT EXISTS card_receivables_line_idx ON card_receivables (tenant_id, bank_line_id) WHERE bank_line_id IS NOT NULL;

-- extrato: novo tipo de conciliação
ALTER TABLE bank_statement_lines DROP CONSTRAINT IF EXISTS bank_statement_lines_match_kind_check;
ALTER TABLE bank_statement_lines ADD CONSTRAINT bank_statement_lines_match_kind_check
  CHECK (match_kind = ANY (ARRAY['conta_pagar','repasse_convenio','particular','ajuste','cartao']));
ALTER TABLE bank_statement_lines DROP CONSTRAINT IF EXISTS bank_statement_lines_conciliacao_check;
ALTER TABLE bank_statement_lines ADD CONSTRAINT bank_statement_lines_conciliacao_check CHECK (
  (match_kind IS NULL AND payable_id IS NULL AND insurer_payment_id IS NULL AND financial_record_id IS NULL AND adjustment_category IS NULL AND matched_at IS NULL)
  OR (match_kind = 'conta_pagar' AND payable_id IS NOT NULL AND matched_at IS NOT NULL)
  OR (match_kind = 'repasse_convenio' AND matched_at IS NOT NULL)
  OR (match_kind = 'particular' AND financial_record_id IS NOT NULL AND matched_at IS NOT NULL)
  OR (match_kind = 'ajuste' AND adjustment_category IS NOT NULL AND matched_at IS NOT NULL)
  OR (match_kind = 'cartao' AND payable_id IS NULL AND financial_record_id IS NULL AND matched_at IS NOT NULL));

ALTER TABLE card_acquirers ENABLE ROW LEVEL SECURITY;
ALTER TABLE card_receivables ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON card_acquirers USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON card_receivables USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON card_acquirers, card_receivables TO ligasystem_app;
GRANT SELECT ON card_acquirers, card_receivables TO ligasystem_worker;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON card_acquirers, card_receivables FROM %I', r);
    END IF;
  END LOOP;
END $$;
