-- Orçamento anual por centro de custo: planejado x realizado (ADR-037).
-- budgets: um orçamento por ano, em rascunho ou aprovado (aprovado não muda; reabrir exige motivo, auditado).
-- budget_lines: despesa (e receita, só nos centros produtivos) prevista por centro e mês.
-- O realizado não é guardado: vem do relatório de custos (contas rateadas + materiais ao custo médio; receita dos atendimentos).

CREATE TABLE IF NOT EXISTS budgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  year int NOT NULL CHECK (year BETWEEN 2020 AND 2100),
  status text NOT NULL DEFAULT 'rascunho' CHECK (status IN ('rascunho','aprovado')),
  base text NOT NULL CHECK (base IN ('zero','realizado_anterior')),
  adjustment_pct numeric(6,2) NOT NULL DEFAULT 0,
  created_by text NOT NULL,
  approved_by text,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, year),
  CHECK ((status = 'aprovado') = (approved_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS budget_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  budget_id uuid NOT NULL,
  cost_center_id uuid NOT NULL,
  month smallint NOT NULL CHECK (month BETWEEN 1 AND 12),
  expense numeric(14,2) NOT NULL DEFAULT 0 CHECK (expense >= 0),
  revenue numeric(14,2) NOT NULL DEFAULT 0 CHECK (revenue >= 0),
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, budget_id, cost_center_id, month),
  FOREIGN KEY (tenant_id, budget_id) REFERENCES budgets(tenant_id, id),
  FOREIGN KEY (tenant_id, cost_center_id) REFERENCES cost_centers(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS budget_lines_budget_idx ON budget_lines (budget_id);
CREATE INDEX IF NOT EXISTS budget_lines_center_idx ON budget_lines (cost_center_id);

DO $$ BEGIN
  CREATE TRIGGER budgets_touch BEFORE UPDATE ON budgets FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER budget_lines_touch BEFORE UPDATE ON budget_lines FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['budgets', 'budget_lines'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON budgets TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, UPDATE ON budget_lines TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['budgets', 'budget_lines'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
