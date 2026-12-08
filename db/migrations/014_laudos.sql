-- =====================================================================================
-- 014 · Gestão de laudos: fila dos exames realizados, prazo, liberação e entrega
-- Uma linha por exame (agendamento tipo exame) a partir do início do laudo; exame realizado
-- sem linha está "pendente". O texto do laudo fica no RIS/PACS: aqui só o fluxo, o prazo,
-- o achado crítico (com quem foi comunicado) e a entrega ao paciente.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS exam_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  appointment_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'em_laudo' CHECK (status IN ('em_laudo','liberado','entregue')),
  reporting_professional_id uuid,                         -- médico laudador
  started_at timestamptz,
  released_at timestamptz, released_by text,
  critical boolean NOT NULL DEFAULT false,                -- achado crítico
  critical_notified_to text, critical_notified_at timestamptz,
  delivered_at timestamptz,
  delivery_channel text CHECK (delivery_channel IN ('retirada','whatsapp','email','portal','correio')),
  delivered_to text,                                      -- quem retirou (paciente ou responsável)
  notes text,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, appointment_id),
  CHECK (status = 'em_laudo' OR released_at IS NOT NULL),
  CHECK (status <> 'entregue' OR (delivered_at IS NOT NULL AND delivery_channel IS NOT NULL)),
  CHECK (NOT critical OR (critical_notified_to IS NOT NULL AND critical_notified_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, reporting_professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS exam_reports_status_idx ON exam_reports (tenant_id, status);
CREATE INDEX IF NOT EXISTS exam_reports_professional_idx ON exam_reports (reporting_professional_id) WHERE reporting_professional_id IS NOT NULL;
DO $$ BEGIN
  CREATE TRIGGER exam_reports_touch BEFORE UPDATE ON exam_reports FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE exam_reports ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON exam_reports USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON exam_reports TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON exam_reports FROM %I', r);
    END IF;
  END LOOP;
END $$;
