-- =====================================================================================
-- 025 · Anatomia patológica: biópsias, peças cirúrgicas, citologias e imuno-histoquímica,
-- da coleta ao laudo e à comunicação ao médico. Prazos legais do paciente oncológico:
--   Lei 13.896/2019: até 30 dias da coleta ao laudo quando há suspeita de câncer;
--   Lei 12.732/2012: até 60 dias do laudo de malignidade ao início do tratamento.
-- O texto completo do laudo fica no laboratório: aqui o fluxo, o diagnóstico e os prazos.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS pathology_exams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                       -- AP-AAAA-000001 (etiqueta do frasco)
  patient_id uuid NOT NULL,
  appointment_id uuid,                                      -- atendimento em que foi coletado
  requesting_professional_id uuid,
  exam_kind text NOT NULL CHECK (exam_kind IN ('histopatologico','imuno_histoquimica','citologia','congelacao')),
  specimen text NOT NULL CHECK (specimen IN ('biopsia','peca_cirurgica','puncao','outro')),
  site text NOT NULL,                                       -- topografia (ex.: mama esquerda, QSE)
  laterality text CHECK (laterality IN ('direita','esquerda','bilateral','nao_se_aplica')),
  containers int NOT NULL DEFAULT 1 CHECK (containers BETWEEN 1 AND 50),
  suspected_cancer boolean NOT NULL DEFAULT true,           -- conta o prazo de 30 dias
  collected_at timestamptz NOT NULL,
  fixation_at timestamptz,                                  -- entrada no formol (isquemia fria)
  lab text NOT NULL,                                        -- laboratório (interno ou externo)
  status text NOT NULL DEFAULT 'coletado' CHECK (status IN ('coletado','enviado','laudado','comunicado','cancelado')),
  sent_by text, sent_at timestamptz,
  result_on date,                                           -- data do laudo (início do prazo de 60 dias)
  lab_report_number text,
  diagnosis text,
  malignant boolean,
  cid10 text, morphology text,                              -- CID-10 e morfologia CID-O (ex.: 8500/3)
  starts_treatment_clock boolean NOT NULL DEFAULT false,    -- diagnóstico inicial de câncer (Lei 12.732)
  result_by text, result_recorded_at timestamptz,
  communicated_to text, communicated_by text, communicated_at timestamptz,
  treatment_started_on date,                                -- início informado (ex.: tratado em outro serviço)
  treatment_note text,
  cancel_reason text, notes text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (fixation_at IS NULL OR fixation_at >= collected_at),
  CHECK (status NOT IN ('laudado','comunicado') OR (result_on IS NOT NULL AND diagnosis IS NOT NULL AND malignant IS NOT NULL)),
  CHECK (status <> 'comunicado' OR (communicated_to IS NOT NULL AND communicated_at IS NOT NULL)),
  CHECK (status <> 'cancelado' OR cancel_reason IS NOT NULL),
  CHECK (NOT starts_treatment_clock OR malignant),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, requesting_professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS pathology_exams_status_idx ON pathology_exams (tenant_id, status);
CREATE INDEX IF NOT EXISTS pathology_exams_patient_idx ON pathology_exams (tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS pathology_exams_appointment_idx ON pathology_exams (appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pathology_exams_professional_idx ON pathology_exams (requesting_professional_id) WHERE requesting_professional_id IS NOT NULL;

DO $$ BEGIN
  CREATE TRIGGER pathology_exams_touch BEFORE UPDATE ON pathology_exams FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE pathology_exams ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON pathology_exams USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON pathology_exams TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON pathology_exams FROM %I', r);
    END IF;
  END LOOP;
END $$;
