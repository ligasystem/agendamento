-- Planejamento Estratégico: planos de ação 5W2H (ADR-045).
-- action_plans: plano PL-AAAA-NNNNNN com objetivo, origem (planejamento, auditoria, ouvidoria...), responsável e período.
-- plan_actions: ação 5W2H — o quê, por quê, onde, quem, quando (prazo e prazo original), como, quanto (previsto e realizado);
--   progresso, reprogramações com motivo, conclusão com evidência.
-- plan_action_updates: acompanhamento da ação (só inclusão).

CREATE TABLE IF NOT EXISTS action_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  title text NOT NULL,
  objective text NOT NULL,
  origin text NOT NULL CHECK (origin IN ('planejamento','auditoria','acreditacao','ouvidoria','seguranca_paciente','indicador','outros')),
  origin_ref text,
  owner text NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  status text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','concluido','cancelado')),
  closed_by text,
  closed_at timestamptz,
  closed_note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (ends_on >= starts_on),
  CHECK (status = 'ativo' OR (closed_at IS NOT NULL AND closed_note IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS action_plans_status_idx ON action_plans (tenant_id, status);

CREATE TABLE IF NOT EXISTS plan_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  plan_id uuid NOT NULL,
  seq int NOT NULL CHECK (seq > 0),
  what text NOT NULL,
  why text NOT NULL,
  where_at text NOT NULL,
  who text NOT NULL,
  due_on date NOT NULL,
  original_due_on date NOT NULL,
  how text NOT NULL,
  cost_planned numeric(12,2) NOT NULL DEFAULT 0 CHECK (cost_planned >= 0),
  cost_actual numeric(12,2) CHECK (cost_actual >= 0),
  status text NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','em_andamento','concluida','cancelada')),
  progress int NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  reschedules int NOT NULL DEFAULT 0,
  evidence text,
  done_on date,
  done_by text,
  cancel_reason text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, plan_id, seq),
  CHECK (status <> 'concluida' OR (progress = 100 AND evidence IS NOT NULL AND done_on IS NOT NULL)),
  CHECK (status = 'concluida' OR progress < 100),
  CHECK (status <> 'cancelada' OR cancel_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES action_plans(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS plan_actions_plan_idx ON plan_actions (plan_id);
CREATE INDEX IF NOT EXISTS plan_actions_due_idx ON plan_actions (tenant_id, status, due_on);

CREATE TABLE IF NOT EXISTS plan_action_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  action_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('criacao','andamento','reprogramacao','conclusao','cancelamento')),
  progress int CHECK (progress BETWEEN 0 AND 100),
  note text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, action_id) REFERENCES plan_actions(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS plan_action_updates_action_idx ON plan_action_updates (action_id, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['action_plans', 'plan_actions'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['action_plans', 'plan_actions', 'plan_action_updates'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON action_plans, plan_actions TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON plan_action_updates TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['action_plans', 'plan_actions', 'plan_action_updates'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
