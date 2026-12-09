-- BSC (Balanced Scorecard): objetivos por perspectiva, indicadores com meta e medições mensais/trimestrais (ADR-046).
-- bsc_objectives: objetivo estratégico em uma das 4 perspectivas (financeira, clientes, processos, aprendizado).
-- bsc_indicators: indicador do objetivo com fórmula, unidade, sentido (maior/menor é melhor), periodicidade, meta e tolerância.
-- bsc_measurements: valor do período com a meta e a tolerância da época (a troca de meta não reescreve o passado),
--   farol calculado, análise crítica obrigatória no vermelho e correção (admin) que guarda o valor anterior.

CREATE TABLE IF NOT EXISTS bsc_objectives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  perspective text NOT NULL CHECK (perspective IN ('financeira','clientes','processos','aprendizado')),
  title text NOT NULL,
  description text,
  owner text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS bsc_indicators (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  objective_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  formula text NOT NULL,
  unit text NOT NULL CHECK (unit IN ('percentual','numero','moeda','dias','horas','minutos')),
  direction text NOT NULL CHECK (direction IN ('maior_melhor','menor_melhor')),
  frequency text NOT NULL CHECK (frequency IN ('mensal','trimestral')),
  baseline numeric(14,4),
  target numeric(14,4) NOT NULL,
  tolerance_pct numeric(5,2) NOT NULL DEFAULT 10 CHECK (tolerance_pct BETWEEN 0 AND 100),
  source text NOT NULL,
  owner text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  inactive_reason text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (active OR inactive_reason IS NOT NULL),
  CHECK (unit <> 'percentual' OR target BETWEEN 0 AND 100),
  FOREIGN KEY (tenant_id, objective_id) REFERENCES bsc_objectives(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS bsc_indicators_objective_idx ON bsc_indicators (objective_id);

CREATE TABLE IF NOT EXISTS bsc_measurements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  indicator_id uuid NOT NULL,
  period date NOT NULL CHECK (extract(day FROM period) = 1),
  value numeric(14,4) NOT NULL,
  target numeric(14,4) NOT NULL,
  tolerance_pct numeric(5,2) NOT NULL,
  status text NOT NULL CHECK (status IN ('verde','amarelo','vermelho')),
  analysis text,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  previous_value numeric(14,4),
  corrected_by text,
  corrected_at timestamptz,
  correction_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, indicator_id, period),
  CHECK (status <> 'vermelho' OR analysis IS NOT NULL),
  CHECK (corrected_at IS NULL OR (corrected_by IS NOT NULL AND correction_reason IS NOT NULL AND previous_value IS NOT NULL)),
  FOREIGN KEY (tenant_id, indicator_id) REFERENCES bsc_indicators(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS bsc_measurements_indicator_idx ON bsc_measurements (indicator_id, period DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bsc_objectives', 'bsc_indicators', 'bsc_measurements'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bsc_objectives', 'bsc_indicators', 'bsc_measurements'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON bsc_objectives, bsc_indicators, bsc_measurements TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['bsc_objectives', 'bsc_indicators', 'bsc_measurements'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
