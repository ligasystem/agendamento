-- Projetos de investimento (ADR-048).
-- investment_projects: projeto PI-AAAA-NNNNNN com justificativa, categoria, patrocinador, responsável, TMA e situação
--   (proposto → aprovado/rejeitado → concluído; cancelado); valor aprovado (CAPEX) e decisão com nota.
-- investment_cashflows: fluxo por ano (0..20): investimento, entradas (receitas ou economias) e saídas operacionais.
-- investment_disbursements: desembolsos do projeto aprovado (opcionalmente ligados a um contrato), até o valor aprovado.
-- investment_revisions: revisões do valor aprovado (admin, com motivo), guardando o valor anterior.

CREATE TABLE IF NOT EXISTS investment_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  title text NOT NULL,
  justification text NOT NULL,
  category text NOT NULL CHECK (category IN ('equipamento','obra_reforma','tecnologia','expansao','outros')),
  sponsor text NOT NULL,
  owner text NOT NULL,
  discount_rate_pct numeric(6,3) NOT NULL CHECK (discount_rate_pct >= 0 AND discount_rate_pct <= 100),
  status text NOT NULL DEFAULT 'proposto' CHECK (status IN ('proposto','aprovado','rejeitado','concluido','cancelado')),
  approved_value numeric(14,2) CHECK (approved_value > 0),
  decided_by text,
  decided_at timestamptz,
  decision_note text,
  closed_by text,
  closed_at timestamptz,
  closed_note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status IN ('proposto','cancelado') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND decision_note IS NOT NULL)),
  CHECK (status NOT IN ('aprovado','concluido') OR approved_value IS NOT NULL),
  CHECK (status NOT IN ('concluido','cancelado') OR (closed_by IS NOT NULL AND closed_at IS NOT NULL AND closed_note IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS investment_projects_status_idx ON investment_projects (tenant_id, status);

CREATE TABLE IF NOT EXISTS investment_cashflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  year int NOT NULL CHECK (year BETWEEN 0 AND 20),
  investment numeric(14,2) NOT NULL DEFAULT 0 CHECK (investment >= 0),
  inflows numeric(14,2) NOT NULL DEFAULT 0 CHECK (inflows >= 0),
  outflows numeric(14,2) NOT NULL DEFAULT 0 CHECK (outflows >= 0),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, project_id, year),
  FOREIGN KEY (tenant_id, project_id) REFERENCES investment_projects(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS investment_disbursements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  paid_on date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  description text NOT NULL,
  document text,
  contract_id uuid,
  status text NOT NULL DEFAULT 'lancado' CHECK (status IN ('lancado','estornado')),
  reversal_reason text,
  reversed_by text,
  reversed_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status = 'lancado' OR (reversal_reason IS NOT NULL AND reversed_by IS NOT NULL AND reversed_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, project_id) REFERENCES investment_projects(tenant_id, id),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES contracts(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS investment_disbursements_project_idx ON investment_disbursements (project_id, paid_on);
CREATE INDEX IF NOT EXISTS investment_disbursements_contract_idx ON investment_disbursements (contract_id) WHERE contract_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS investment_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  previous_value numeric(14,2) NOT NULL,
  new_value numeric(14,2) NOT NULL CHECK (new_value > 0),
  reason text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (new_value <> previous_value),
  FOREIGN KEY (tenant_id, project_id) REFERENCES investment_projects(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS investment_revisions_project_idx ON investment_revisions (project_id, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['investment_projects', 'investment_disbursements'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['investment_projects', 'investment_cashflows', 'investment_disbursements', 'investment_revisions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON investment_projects, investment_disbursements TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, DELETE ON investment_cashflows TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON investment_revisions TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['investment_projects', 'investment_cashflows', 'investment_disbursements', 'investment_revisions'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
