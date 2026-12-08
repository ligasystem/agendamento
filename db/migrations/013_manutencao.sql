-- =====================================================================================
-- 013 · Manutenção de equipamentos: planos de preventiva/calibração e ordens de serviço (OS)
-- Equipamento parado (corretiva) ou em manutenção programada gera um bloqueio de agenda
-- (schedule_blocks) no próprio equipamento: busca de horários, bot, LigaZap, encaixe e
-- radioterapia deixam de oferecer o horário. Concluir antes do previsto devolve o restante.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS maintenance_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  equipment_id uuid NOT NULL,
  name text NOT NULL,                                     -- ex.: Preventiva trimestral, Controle de qualidade mensal
  kind text NOT NULL DEFAULT 'preventiva' CHECK (kind IN ('preventiva','calibracao')),
  interval_days int NOT NULL CHECK (interval_days BETWEEN 1 AND 730),
  last_done_on date,                                      -- última execução concluída
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, equipment_id) REFERENCES equipments(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS maintenance_plans_equipment_idx ON maintenance_plans (tenant_id, equipment_id);

CREATE TABLE IF NOT EXISTS maintenance_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                     -- OS-AAAA-000001 (next_protocol)
  equipment_id uuid NOT NULL,
  plan_id uuid,
  kind text NOT NULL CHECK (kind IN ('corretiva','preventiva','calibracao')),
  priority text NOT NULL DEFAULT 'media' CHECK (priority IN ('baixa','media','alta','critica')),
  description text NOT NULL,
  status text NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','em_andamento','concluida','cancelada')),
  downtime tstzrange,                                     -- período em que o equipamento fica fora da agenda
  block_id uuid,                                          -- bloqueio de agenda criado para o downtime
  technician text, vendor text,
  started_at timestamptz, finished_at timestamptz,
  solution text,
  cost numeric(12,2) CHECK (cost IS NULL OR cost >= 0),
  cancel_reason text,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code),
  CHECK (block_id IS NULL OR downtime IS NOT NULL),
  CHECK (status <> 'concluida' OR finished_at IS NOT NULL),
  FOREIGN KEY (tenant_id, equipment_id) REFERENCES equipments(tenant_id, id),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES maintenance_plans(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS maintenance_orders_equipment_idx ON maintenance_orders (tenant_id, equipment_id);
CREATE INDEX IF NOT EXISTS maintenance_orders_plan_idx ON maintenance_orders (plan_id) WHERE plan_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS maintenance_orders_open_idx ON maintenance_orders (tenant_id, status) WHERE status IN ('aberta','em_andamento');
DO $$ BEGIN
  CREATE TRIGGER maintenance_orders_touch BEFORE UPDATE ON maintenance_orders FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE maintenance_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE maintenance_orders ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON maintenance_plans USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON maintenance_orders USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON maintenance_plans, maintenance_orders TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['maintenance_plans', 'maintenance_orders'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
