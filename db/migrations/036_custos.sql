-- =====================================================================================
-- 036 · Custos por absorção: centros de custo (produtivos, auxiliares, administrativos),
-- com os tipos de sala que identificam o centro do atendimento; rateio das contas a pagar
-- entre centros (soma de 100%). O relatório mensal é calculado (não gravado): despesas
-- rateadas, materiais baixados ao custo médio de compra, absorção dos centros de apoio pelos
-- produtivos proporcional aos atendimentos realizados, receita e custo por procedimento.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS cost_centers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('produtivo','auxiliar','administrativo')),
  room_kinds room_kind[] NOT NULL DEFAULT '{}',              -- salas cujos atendimentos são deste centro
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (kind = 'produtivo' OR cardinality(room_kinds) = 0)
);

CREATE TABLE IF NOT EXISTS payable_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  payable_id uuid NOT NULL,
  cost_center_id uuid NOT NULL,
  percent numeric(5,2) NOT NULL CHECK (percent > 0 AND percent <= 100),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, payable_id, cost_center_id),
  FOREIGN KEY (tenant_id, payable_id) REFERENCES payables(tenant_id, id),
  FOREIGN KEY (tenant_id, cost_center_id) REFERENCES cost_centers(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS payable_allocations_payable_idx ON payable_allocations (payable_id);
CREATE INDEX IF NOT EXISTS payable_allocations_center_idx ON payable_allocations (cost_center_id);

DO $$ BEGIN
  CREATE TRIGGER cost_centers_touch BEFORE UPDATE ON cost_centers FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cost_centers', 'payable_allocations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON cost_centers TO ligasystem_app, ligasystem_worker;
-- o rateio é substituído por inteiro: apaga-se o anterior da conta e grava-se o novo
GRANT SELECT, INSERT, DELETE ON payable_allocations TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['cost_centers', 'payable_allocations'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
