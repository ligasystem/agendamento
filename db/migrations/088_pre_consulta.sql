-- =====================================================================================
-- 088 · Questionário pré-consulta (ADR-100)
-- O paciente responde pelo portal (ou a recepção, por ele) antes do atendimento: motivo, medicamentos em uso, alergias,
-- doenças, cirurgias, hábitos. A equipe revisa e, ao revisar, leva as alergias informadas para o prontuário (ou registra
-- que nega alergias). Depois de revisado ou de começado o atendimento, não muda mais. Dado de saúde (LGPD, dado
-- sensível): RLS por hospital, auditoria e nada disso sai em evento.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS pre_visit_forms (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  appointment_id   uuid NOT NULL,
  patient_id       uuid NOT NULL,
  version          smallint NOT NULL DEFAULT 1,
  answers          jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'object'),
  status           text NOT NULL DEFAULT 'respondido' CHECK (status IN ('respondido','revisado')),
  answered_via     text NOT NULL CHECK (answered_via IN ('portal','recepcao')),
  answered_by      text NOT NULL,
  answered_at      timestamptz NOT NULL DEFAULT now(),
  edits            int NOT NULL DEFAULT 0,
  reviewed_by      text,
  reviewed_at      timestamptz,
  review_note      text CHECK (review_note IS NULL OR length(review_note) <= 1000),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, appointment_id),
  CHECK ((status = 'revisado') = (reviewed_at IS NOT NULL) AND (reviewed_at IS NULL) = (reviewed_by IS NULL)),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS pre_visit_forms_paciente_idx ON pre_visit_forms (tenant_id, patient_id, answered_at DESC);

-- revisado não muda
CREATE OR REPLACE FUNCTION pre_visit_forms_revisado() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.status = 'revisado' THEN
    RAISE EXCEPTION 'questionário revisado não pode ser alterado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS pre_visit_forms_revisado ON pre_visit_forms;
CREATE TRIGGER pre_visit_forms_revisado BEFORE UPDATE ON pre_visit_forms FOR EACH ROW EXECUTE FUNCTION pre_visit_forms_revisado();

ALTER TABLE pre_visit_forms ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON pre_visit_forms USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON pre_visit_forms TO ligasystem_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN REVOKE ALL ON pre_visit_forms FROM anon; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN REVOKE ALL ON pre_visit_forms FROM authenticated; END IF;
END $$;
