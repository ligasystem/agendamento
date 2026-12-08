-- =====================================================================================
-- 016 · Compras: fornecedores e pedidos de compra para o estoque
-- Solicitação (farmácia) → aprovação (admin, com fornecedor e preços) → envio → recebimento.
-- O recebimento dá entrada no estoque pelo mesmo ledger (inventory_movements, tipo 'entrada').
-- =====================================================================================
CREATE TABLE IF NOT EXISTS suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  cnpj text CHECK (cnpj IS NULL OR cnpj ~ '^\d{14}$'),
  email text, phone text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS suppliers_cnpj_uq ON suppliers (tenant_id, cnpj) WHERE cnpj IS NOT NULL;

CREATE TABLE IF NOT EXISTS purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                     -- PC-AAAA-000001
  supplier_id uuid,
  status text NOT NULL DEFAULT 'solicitado'
    CHECK (status IN ('solicitado','aprovado','enviado','recebido_parcial','recebido','cancelado')),
  urgent boolean NOT NULL DEFAULT false,
  notes text,
  requested_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  approved_by text, approved_at timestamptz,
  sent_at timestamptz, expected_on date,
  closed_at timestamptz, cancel_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status IN ('solicitado','cancelado') OR (supplier_id IS NOT NULL AND approved_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS purchase_orders_status_idx ON purchase_orders (tenant_id, status);
CREATE INDEX IF NOT EXISTS purchase_orders_supplier_idx ON purchase_orders (supplier_id) WHERE supplier_id IS NOT NULL;
DO $$ BEGIN
  CREATE TRIGGER purchase_orders_touch BEFORE UPDATE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  order_id uuid NOT NULL,
  inventory_item_id uuid NOT NULL,
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  unit_price numeric(12,4) CHECK (unit_price IS NULL OR unit_price >= 0),
  received_quantity numeric(14,3) NOT NULL DEFAULT 0 CHECK (received_quantity >= 0 AND received_quantity <= quantity),
  UNIQUE (order_id, inventory_item_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES purchase_orders(tenant_id, id),
  FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory_items(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS purchase_order_items_item_idx ON purchase_order_items (tenant_id, inventory_item_id);

ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_items ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'purchase_orders', 'purchase_order_items'] LOOP
    BEGIN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON suppliers, purchase_orders, purchase_order_items TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['suppliers', 'purchase_orders', 'purchase_order_items'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
