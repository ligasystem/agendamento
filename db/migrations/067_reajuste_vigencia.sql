-- =====================================================================================
-- 067 · Reajuste de tabela de convênio com vigência (ADR-076)
-- O aditivo negociado com o convênio (número, data de início, reajuste geral e/ou preço por
-- procedimento) grava o preço novo no histórico com a data de vigência. Cada atendimento usa
-- o preço vigente na data dele: o último do histórico até a data; antes do primeiro, o
-- negotiated_price da regra de cobertura (o preço base). Aditivo com vigência futura pode
-- ser cancelado (os preços dele saem do histórico).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS insurer_price_amendments (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  insurer_id     uuid NOT NULL,
  number         text NOT NULL CHECK (length(number) BETWEEN 1 AND 40),
  effective_from date NOT NULL,
  general_pct    numeric(7,2) CHECK (general_pct BETWEEN -50 AND 1000),
  reason         text,
  status         text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','cancelado')),
  cancel_reason  text,
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  canceled_by    text,
  canceled_at    timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, insurer_id, number),
  CHECK (status <> 'cancelado' OR (cancel_reason IS NOT NULL AND canceled_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS insurer_price_amendments_insurer_idx ON insurer_price_amendments (tenant_id, insurer_id, effective_from DESC);

CREATE TABLE IF NOT EXISTS coverage_price_history (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  insurer_id     uuid NOT NULL,
  plan_id        uuid,
  procedure_id   uuid NOT NULL,
  price          numeric(12,2) NOT NULL CHECK (price >= 0),
  valid_from     date NOT NULL,
  amendment_id   uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, insurer_id, plan_id, procedure_id, valid_from),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES insurance_plans(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id),
  FOREIGN KEY (tenant_id, amendment_id) REFERENCES insurer_price_amendments(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS coverage_price_history_lookup_idx ON coverage_price_history (tenant_id, insurer_id, procedure_id, valid_from DESC);
CREATE INDEX IF NOT EXISTS coverage_price_history_amendment_idx ON coverage_price_history (tenant_id, amendment_id);

ALTER TABLE insurer_price_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE coverage_price_history ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON insurer_price_amendments USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON coverage_price_history USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON insurer_price_amendments TO ligasystem_app;
GRANT SELECT, INSERT, DELETE ON coverage_price_history TO ligasystem_app;
GRANT SELECT ON insurer_price_amendments, coverage_price_history TO ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON insurer_price_amendments, coverage_price_history FROM %I', r);
    END IF;
  END LOOP;
END $$;
