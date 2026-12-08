-- Patrimônio: bens tombados, depreciação linear e inventário físico (ADR-038).
-- fixed_assets: o bem (plaqueta PAT-AAAA-NNNNNN), valor, vida útil, centro de custo e sala; baixa com motivo e valor.
-- asset_movements: histórico de tombamento, transferência entre centros/salas e baixa (só inclusão).
-- asset_inventories / asset_inventory_counts: inventário físico (um aberto por vez) e a conferência de cada bem.
-- A depreciação não é guardada: é calculada (linear, mensal, a partir do mês seguinte à aquisição) e entra no custo do centro.

CREATE TABLE IF NOT EXISTS fixed_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  description text NOT NULL,
  category text NOT NULL CHECK (category IN ('equipamento_medico','informatica','mobiliario','veiculo','edificacao','instalacao','outros')),
  acquired_on date NOT NULL,
  acquisition_value numeric(14,2) NOT NULL CHECK (acquisition_value > 0),
  residual_value numeric(14,2) NOT NULL DEFAULT 0 CHECK (residual_value >= 0),
  useful_life_months int NOT NULL CHECK (useful_life_months BETWEEN 12 AND 600),
  cost_center_id uuid,
  room_id uuid,
  equipment_id uuid,
  supplier_id uuid,
  serial_number text,
  invoice_number text,
  status text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','baixado')),
  disposed_on date,
  disposal_reason text CHECK (disposal_reason IN ('venda','doacao','sucata','perda','furto')),
  disposal_value numeric(14,2) CHECK (disposal_value >= 0),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code), UNIQUE (tenant_id, equipment_id),
  CHECK (residual_value < acquisition_value),
  CHECK ((status = 'baixado') = (disposed_on IS NOT NULL AND disposal_reason IS NOT NULL)),
  CHECK (disposed_on IS NULL OR disposed_on >= acquired_on),
  FOREIGN KEY (tenant_id, cost_center_id) REFERENCES cost_centers(tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id),
  FOREIGN KEY (tenant_id, equipment_id) REFERENCES equipments(tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS fixed_assets_center_idx ON fixed_assets (cost_center_id);
CREATE INDEX IF NOT EXISTS fixed_assets_room_idx ON fixed_assets (room_id);
CREATE INDEX IF NOT EXISTS fixed_assets_equipment_idx ON fixed_assets (equipment_id);
CREATE INDEX IF NOT EXISTS fixed_assets_supplier_idx ON fixed_assets (supplier_id);

CREATE TABLE IF NOT EXISTS asset_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  asset_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('tombamento','transferencia','baixa')),
  from_center_id uuid, to_center_id uuid,
  from_room_id uuid, to_room_id uuid,
  reason text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES fixed_assets(tenant_id, id),
  FOREIGN KEY (tenant_id, from_center_id) REFERENCES cost_centers(tenant_id, id),
  FOREIGN KEY (tenant_id, to_center_id) REFERENCES cost_centers(tenant_id, id),
  FOREIGN KEY (tenant_id, from_room_id) REFERENCES rooms(tenant_id, id),
  FOREIGN KEY (tenant_id, to_room_id) REFERENCES rooms(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS asset_movements_asset_idx ON asset_movements (asset_id);
CREATE INDEX IF NOT EXISTS asset_movements_from_center_idx ON asset_movements (from_center_id);
CREATE INDEX IF NOT EXISTS asset_movements_to_center_idx ON asset_movements (to_center_id);
CREATE INDEX IF NOT EXISTS asset_movements_from_room_idx ON asset_movements (from_room_id);
CREATE INDEX IF NOT EXISTS asset_movements_to_room_idx ON asset_movements (to_room_id);

CREATE TABLE IF NOT EXISTS asset_inventories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  status text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','encerrado')),
  opened_by text NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_by text,
  closed_at timestamptz,
  summary jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK ((status = 'encerrado') = (closed_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS asset_inventories_one_open ON asset_inventories (tenant_id) WHERE status = 'aberto';

CREATE TABLE IF NOT EXISTS asset_inventory_counts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  inventory_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  condition text NOT NULL CHECK (condition IN ('bom','regular','ruim','inservivel')),
  room_id uuid,
  note text,
  counted_by text NOT NULL,
  counted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, inventory_id, asset_id),
  FOREIGN KEY (tenant_id, inventory_id) REFERENCES asset_inventories(tenant_id, id),
  FOREIGN KEY (tenant_id, asset_id) REFERENCES fixed_assets(tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS asset_inventory_counts_inventory_idx ON asset_inventory_counts (inventory_id);
CREATE INDEX IF NOT EXISTS asset_inventory_counts_asset_idx ON asset_inventory_counts (asset_id);
CREATE INDEX IF NOT EXISTS asset_inventory_counts_room_idx ON asset_inventory_counts (room_id);

DO $$ BEGIN
  CREATE TRIGGER fixed_assets_touch BEFORE UPDATE ON fixed_assets FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER asset_inventories_touch BEFORE UPDATE ON asset_inventories FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fixed_assets', 'asset_movements', 'asset_inventories', 'asset_inventory_counts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON fixed_assets TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON asset_movements TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, UPDATE ON asset_inventories TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, UPDATE ON asset_inventory_counts TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['fixed_assets', 'asset_movements', 'asset_inventories', 'asset_inventory_counts'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
