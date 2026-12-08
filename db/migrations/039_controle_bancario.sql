-- Controle bancário: contas, extrato importado (OFX/CSV) e conciliação (ADR-039).
-- bank_accounts: conta da clínica com saldo de abertura.
-- bank_statement_lines: lançamentos do extrato (valor com sinal), sem duplicar pelo identificador do banco (FITID);
--   cada lançamento é conciliado com uma conta paga, um repasse de convênio, um pagamento particular ou um ajuste
--   (tarifa, rendimento, transferência entre contas, imposto, estorno, outros). Um mesmo título não concilia duas vezes.

CREATE TABLE IF NOT EXISTS bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  bank_code text NOT NULL CHECK (bank_code ~ '^[0-9]{3}$'),
  bank_name text NOT NULL,
  agency text NOT NULL,
  number text NOT NULL,
  nickname text NOT NULL,
  opening_balance numeric(14,2) NOT NULL DEFAULT 0,
  opening_date date NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, bank_code, agency, number)
);

CREATE TABLE IF NOT EXISTS bank_statement_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  account_id uuid NOT NULL,
  posted_on date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount <> 0),
  description text NOT NULL,
  fitid text NOT NULL,
  source text NOT NULL CHECK (source IN ('ofx','csv','manual')),
  import_batch uuid NOT NULL,
  match_kind text CHECK (match_kind IN ('conta_pagar','repasse_convenio','particular','ajuste')),
  payable_id uuid,
  insurer_payment_id uuid,
  financial_record_id uuid,
  adjustment_category text CHECK (adjustment_category IN ('tarifa','rendimento','transferencia','imposto','estorno','outros')),
  match_note text,
  matched_by text,
  matched_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, account_id, fitid),
  CHECK (
    (match_kind IS NULL AND payable_id IS NULL AND insurer_payment_id IS NULL AND financial_record_id IS NULL AND adjustment_category IS NULL AND matched_at IS NULL)
    OR (match_kind = 'conta_pagar' AND payable_id IS NOT NULL AND matched_at IS NOT NULL)
    OR (match_kind = 'repasse_convenio' AND insurer_payment_id IS NOT NULL AND matched_at IS NOT NULL)
    OR (match_kind = 'particular' AND financial_record_id IS NOT NULL AND matched_at IS NOT NULL)
    OR (match_kind = 'ajuste' AND adjustment_category IS NOT NULL AND matched_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, account_id) REFERENCES bank_accounts(tenant_id, id),
  FOREIGN KEY (tenant_id, payable_id) REFERENCES payables(tenant_id, id),
  FOREIGN KEY (tenant_id, insurer_payment_id) REFERENCES insurer_payments(tenant_id, id),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS bank_statement_lines_account_idx ON bank_statement_lines (account_id, posted_on);
CREATE UNIQUE INDEX IF NOT EXISTS bank_statement_lines_payable_uq ON bank_statement_lines (payable_id) WHERE payable_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bank_statement_lines_insurer_payment_uq ON bank_statement_lines (insurer_payment_id) WHERE insurer_payment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bank_statement_lines_record_uq ON bank_statement_lines (financial_record_id) WHERE financial_record_id IS NOT NULL;

DO $$ BEGIN
  CREATE TRIGGER bank_accounts_touch BEFORE UPDATE ON bank_accounts FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER bank_statement_lines_touch BEFORE UPDATE ON bank_statement_lines FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bank_accounts', 'bank_statement_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON bank_accounts TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, UPDATE ON bank_statement_lines TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['bank_accounts', 'bank_statement_lines'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
