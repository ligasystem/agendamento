-- =====================================================================================
-- 015 · Glosas e recursos: o que a operadora deixou de pagar em atendimentos faturados
-- Glosa (total ou parcial) ligada ao registro financeiro; prazo de recurso a partir do
-- demonstrativo; recurso → decisão (revertida, mantida ou parcial) ou aceite da glosa.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS claim_denials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  financial_record_id uuid NOT NULL,
  insurer_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('administrativa','tecnica','linear')),
  tiss_code text CHECK (tiss_code IS NULL OR tiss_code ~ '^\d{4}$'),    -- código de glosa do demonstrativo (TISS)
  reason text NOT NULL,
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  statement_date date NOT NULL,                                          -- data do demonstrativo de pagamento
  appeal_deadline date NOT NULL CHECK (appeal_deadline >= statement_date),
  status text NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','recorrida','revertida','mantida','parcial','aceita')),
  appeal_text text, appeal_protocol text, appealed_at timestamptz, appealed_by text,
  recovered_amount numeric(12,2) CHECK (recovered_amount IS NULL OR (recovered_amount >= 0 AND recovered_amount <= amount)),
  decision_notes text, decided_at timestamptz, decided_by text,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status NOT IN ('recorrida','revertida','mantida','parcial') OR (appealed_at IS NOT NULL AND appeal_text IS NOT NULL)),
  CHECK (status NOT IN ('revertida','mantida','parcial','aceita') OR decided_at IS NOT NULL),
  CHECK (status <> 'parcial' OR (recovered_amount > 0 AND recovered_amount < amount)),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS claim_denials_record_idx ON claim_denials (financial_record_id);
CREATE INDEX IF NOT EXISTS claim_denials_insurer_idx ON claim_denials (tenant_id, insurer_id);
CREATE INDEX IF NOT EXISTS claim_denials_open_idx ON claim_denials (tenant_id, appeal_deadline) WHERE status IN ('aberta','recorrida');
DO $$ BEGIN
  CREATE TRIGGER claim_denials_touch BEFORE UPDATE ON claim_denials FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE claim_denials ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON claim_denials USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON claim_denials TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON claim_denials FROM %I', r);
    END IF;
  END LOOP;
END $$;
