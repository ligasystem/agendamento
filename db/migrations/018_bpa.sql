-- =====================================================================================
-- 018 · SUS BPA (Boletim de Produção Ambulatorial): produção mensal de consultas e exames
-- do SUS. Cadastro: código SIGTAP e instrumento de registro do procedimento (BPA-C, BPA-I ou
-- APAC) e CBO do profissional. Fechamento da competência com retrato do que foi apresentado.
-- O arquivo magnético do BPA (DATASUS) não é gerado aqui: o CSV alimenta o sistema oficial.
-- =====================================================================================
ALTER TABLE procedures ADD COLUMN IF NOT EXISTS sigtap_code text CHECK (sigtap_code IS NULL OR sigtap_code ~ '^\d{10}$');
ALTER TABLE procedures ADD COLUMN IF NOT EXISTS sus_instrument text CHECK (sus_instrument IN ('bpa_c','bpa_i','apac'));
-- CBO usado no BPA-C quando o atendimento não tem profissional (ex.: coleta de laboratório)
ALTER TABLE procedures ADD COLUMN IF NOT EXISTS sus_cbo text CHECK (sus_cbo IS NULL OR sus_cbo ~ '^\d{6}$');
ALTER TABLE professionals ADD COLUMN IF NOT EXISTS cbo text CHECK (cbo IS NULL OR cbo ~ '^\d{6}$');   -- Classificação Brasileira de Ocupações

CREATE TABLE IF NOT EXISTS bpa_closings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  competence text NOT NULL CHECK (competence ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  status text NOT NULL DEFAULT 'fechada' CHECK (status IN ('fechada','reaberta')),
  snapshot jsonb NOT NULL,                                 -- linhas BPA-C e BPA-I apresentadas
  total_quantity int NOT NULL CHECK (total_quantity >= 0),
  closed_by text NOT NULL, closed_at timestamptz NOT NULL DEFAULT now(),
  reopened_by text, reopened_at timestamptz, reopen_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, competence),
  CHECK (status <> 'reaberta' OR reopen_reason IS NOT NULL)
);
DO $$ BEGIN
  CREATE TRIGGER bpa_closings_touch BEFORE UPDATE ON bpa_closings FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE bpa_closings ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON bpa_closings USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON bpa_closings TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON bpa_closings FROM %I', r);
    END IF;
  END LOOP;
END $$;
