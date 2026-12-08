-- =====================================================================================
-- 019 · Retorno de convênio: o demonstrativo de pagamento da operadora (número, data, crédito)
-- e quanto foi pago em cada atendimento faturado. A diferença pode virar glosa (claim_denials).
-- Saldo a receber = faturado − pago − glosa não recuperada. Estorno do demonstrativo só pelo admin.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS insurer_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  insurer_id uuid NOT NULL,
  statement_number text NOT NULL,                         -- nº do demonstrativo / lote de pagamento
  statement_date date NOT NULL,                           -- data do demonstrativo
  credit_date date NOT NULL,                              -- data do crédito na conta
  notes text,
  status text NOT NULL DEFAULT 'registrado' CHECK (status IN ('registrado','estornado')),
  reversal_reason text, reversed_by text, reversed_at timestamptz,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status <> 'estornado' OR (reversal_reason IS NOT NULL AND reversed_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id)
);
-- o mesmo demonstrativo não entra duas vezes (enquanto não estornado)
CREATE UNIQUE INDEX IF NOT EXISTS insurer_payments_number_uq ON insurer_payments (tenant_id, insurer_id, statement_number)
  WHERE status <> 'estornado';
CREATE INDEX IF NOT EXISTS insurer_payments_date_idx ON insurer_payments (tenant_id, statement_date);

CREATE TABLE IF NOT EXISTS insurer_payment_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  payment_id uuid NOT NULL,
  financial_record_id uuid NOT NULL,
  paid_amount numeric(12,2) NOT NULL CHECK (paid_amount >= 0),
  claim_denial_id uuid,                                    -- glosa registrada a partir da diferença
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (payment_id, financial_record_id),
  FOREIGN KEY (tenant_id, payment_id) REFERENCES insurer_payments(tenant_id, id),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id),
  FOREIGN KEY (tenant_id, claim_denial_id) REFERENCES claim_denials(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS insurer_payment_items_record_idx ON insurer_payment_items (financial_record_id);
CREATE INDEX IF NOT EXISTS insurer_payment_items_denial_idx ON insurer_payment_items (claim_denial_id) WHERE claim_denial_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS financial_records_billed_idx ON financial_records (tenant_id, billed_at) WHERE status = 'faturado';

DO $$ BEGIN
  CREATE TRIGGER insurer_payments_touch BEFORE UPDATE ON insurer_payments FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE insurer_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE insurer_payment_items ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON insurer_payments USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON insurer_payment_items USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON insurer_payments, insurer_payment_items TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['insurer_payments', 'insurer_payment_items'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
