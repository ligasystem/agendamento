-- =====================================================================================
-- 021 · Auditoria de contas (médica e de contas): a conferência de cada conta de convênio
-- realizada antes de ir para a operadora. Uma linha por conta, com a decisão do auditor
-- (aprovada ou com pendência), as pendências apontadas e o retrato das verificações
-- automáticas no momento da auditoria. As correções de guia/senha ficam na própria conta
-- (financial_records) e no log de auditoria.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS account_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  financial_record_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('aprovada','com_pendencia')),
  findings jsonb NOT NULL DEFAULT '[]',                    -- verificações automáticas no momento da auditoria
  pending_items jsonb NOT NULL DEFAULT '[]',               -- pendências apontadas [{codigo, descricao}]
  notes text,                                              -- observação; obrigatória ao aprovar com ressalva
  audited_by text NOT NULL, audited_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, financial_record_id),
  CHECK (status <> 'com_pendencia' OR jsonb_array_length(pending_items) > 0),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS account_audits_status_idx ON account_audits (tenant_id, status);

DO $$ BEGIN
  CREATE TRIGGER account_audits_touch BEFORE UPDATE ON account_audits FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE account_audits ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON account_audits USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON account_audits TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON account_audits FROM %I', r);
    END IF;
  END LOOP;
END $$;
