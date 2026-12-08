-- =====================================================================================
-- 017 · Contas a pagar: títulos de fornecedores (gerados do pedido de compra recebido,
-- à vista ou parcelados) e despesas avulsas; pagamento com forma e comprovante.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS payables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  supplier_id uuid,
  purchase_order_id uuid,
  category text NOT NULL CHECK (category IN ('materiais','medicamentos','servicos','utilidades','impostos','pessoal','outros')),
  description text NOT NULL,
  document text,                                          -- nota fiscal, boleto, contrato
  installment int NOT NULL DEFAULT 1 CHECK (installment >= 1),
  installments int NOT NULL DEFAULT 1 CHECK (installments BETWEEN 1 AND 24 AND installment <= installments),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  due_date date NOT NULL,
  status text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','pago','cancelado')),
  paid_on date, paid_amount numeric(12,2) CHECK (paid_amount IS NULL OR paid_amount > 0),
  payment_method text CHECK (payment_method IN ('pix','boleto','transferencia','cartao','dinheiro')),
  payment_ref text, paid_by text,
  cancel_reason text,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status <> 'pago' OR (paid_on IS NOT NULL AND paid_amount IS NOT NULL AND payment_method IS NOT NULL)),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id),
  FOREIGN KEY (tenant_id, purchase_order_id) REFERENCES purchase_orders(tenant_id, id)
);
-- um pedido de compra gera um único conjunto de parcelas (enquanto não cancelado)
CREATE UNIQUE INDEX IF NOT EXISTS payables_order_installment_uq ON payables (purchase_order_id, installment)
  WHERE purchase_order_id IS NOT NULL AND status <> 'cancelado';
CREATE INDEX IF NOT EXISTS payables_due_idx ON payables (tenant_id, due_date) WHERE status = 'aberto';
CREATE INDEX IF NOT EXISTS payables_supplier_idx ON payables (supplier_id) WHERE supplier_id IS NOT NULL;
DO $$ BEGIN
  CREATE TRIGGER payables_touch BEFORE UPDATE ON payables FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE payables ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON payables USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON payables TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON payables FROM %I', r);
    END IF;
  END LOOP;
END $$;
