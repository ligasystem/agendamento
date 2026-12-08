-- =====================================================================================
-- 033 · Nutrição: avaliação nutricional com triagem NRS 2002 (pontuação calculada), perda de
-- peso, IMC e critério de caquexia (consenso de Fearon, 2011), metas de energia e proteína,
-- reavaliação programada; prescrição dietética (via oral com consistência e restrições,
-- suplemento, ou enteral com fórmula, volume e acesso), uma ativa por paciente.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS nutrition_assessments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                          -- AN-AAAA-NNNNNN
  patient_id uuid NOT NULL,
  appointment_id uuid,
  nutritionist_id uuid NOT NULL,
  assessed_at timestamptz NOT NULL DEFAULT now(),
  age int NOT NULL CHECK (age BETWEEN 0 AND 130),
  weight_kg numeric(5,1) NOT NULL CHECK (weight_kg BETWEEN 2 AND 350),
  height_cm numeric(4,1) NOT NULL CHECK (height_cm BETWEEN 40 AND 250),
  usual_weight_kg numeric(5,1) CHECK (usual_weight_kg BETWEEN 2 AND 350),
  loss_period_months int CHECK (loss_period_months BETWEEN 1 AND 12),
  intake_pct int NOT NULL CHECK (intake_pct BETWEEN 0 AND 100),   -- ingestão da última semana, % do habitual
  general_condition_impaired boolean NOT NULL DEFAULT false,
  symptoms text[] NOT NULL DEFAULT '{}',
  bmi numeric(4,1) NOT NULL,
  weight_loss_pct numeric(4,1),
  nrs_nutritional int NOT NULL CHECK (nrs_nutritional BETWEEN 0 AND 3),
  nrs_severity int NOT NULL CHECK (nrs_severity BETWEEN 0 AND 3),
  nrs_age int NOT NULL CHECK (nrs_age BETWEEN 0 AND 1),
  nrs_total int NOT NULL CHECK (nrs_total BETWEEN 0 AND 7),
  at_risk boolean NOT NULL,
  cachexia boolean NOT NULL,
  kcal_target int NOT NULL CHECK (kcal_target BETWEEN 300 AND 6000),
  protein_target_g int NOT NULL CHECK (protein_target_g BETWEEN 10 AND 400),
  conduct text NOT NULL,
  reassess_on date NOT NULL,
  assessed_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK ((usual_weight_kg IS NULL) = (loss_period_months IS NULL)),
  CHECK (nrs_total = nrs_nutritional + nrs_severity + nrs_age),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, nutritionist_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS nutrition_assessments_patient_idx ON nutrition_assessments (tenant_id, patient_id, assessed_at);
CREATE INDEX IF NOT EXISTS nutrition_assessments_appt_idx ON nutrition_assessments (appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS nutrition_assessments_nutri_idx ON nutrition_assessments (nutritionist_id);

CREATE TABLE IF NOT EXISTS diet_prescriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                          -- PD-AAAA-NNNNNN
  patient_id uuid NOT NULL,
  assessment_id uuid NOT NULL,                                 -- avaliação em que se baseia
  prescriber_id uuid NOT NULL,
  route text NOT NULL CHECK (route IN ('oral','enteral')),
  consistency text CHECK (consistency IN ('geral','branda','pastosa','liquida_pastosa','liquida')),
  restrictions text[] NOT NULL DEFAULT '{}',
  supplement text, supplement_ml int CHECK (supplement_ml BETWEEN 10 AND 1000), supplement_times int CHECK (supplement_times BETWEEN 1 AND 8),
  formula text, volume_ml_day int CHECK (volume_ml_day BETWEEN 100 AND 4000),
  access text CHECK (access IN ('sonda_nasoenteral','sonda_nasogastrica','gastrostomia','jejunostomia')),
  kcal_day int NOT NULL CHECK (kcal_day BETWEEN 300 AND 6000),
  protein_g_day int NOT NULL CHECK (protein_g_day BETWEEN 10 AND 400),
  notes text,
  status text NOT NULL DEFAULT 'ativa' CHECK (status IN ('ativa','suspensa','substituida')),
  started_on date NOT NULL,
  prescribed_by text NOT NULL, prescribed_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz, ended_by text, end_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (route <> 'oral' OR consistency IS NOT NULL),
  CHECK (route <> 'enteral' OR (formula IS NOT NULL AND volume_ml_day IS NOT NULL AND access IS NOT NULL)),
  CHECK ((supplement IS NULL) = (supplement_ml IS NULL) AND (supplement IS NULL) = (supplement_times IS NULL)),
  CHECK (status = 'ativa' OR ended_at IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, assessment_id) REFERENCES nutrition_assessments(tenant_id, id),
  FOREIGN KEY (tenant_id, prescriber_id) REFERENCES professionals(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS diet_prescriptions_one_active ON diet_prescriptions (tenant_id, patient_id) WHERE status = 'ativa';
CREATE INDEX IF NOT EXISTS diet_prescriptions_patient_idx ON diet_prescriptions (tenant_id, patient_id, prescribed_at);
CREATE INDEX IF NOT EXISTS diet_prescriptions_assessment_idx ON diet_prescriptions (assessment_id);
CREATE INDEX IF NOT EXISTS diet_prescriptions_prescriber_idx ON diet_prescriptions (prescriber_id);

DO $$ BEGIN
  CREATE TRIGGER diet_prescriptions_touch BEFORE UPDATE ON diet_prescriptions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['nutrition_assessments', 'diet_prescriptions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO ligasystem_app, ligasystem_worker', t);
  END LOOP;
END $$;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['nutrition_assessments', 'diet_prescriptions'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
