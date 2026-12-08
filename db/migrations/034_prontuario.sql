-- =====================================================================================
-- 034 · Prontuário eletrônico: alergias (ou "nega alergias" registrado), lista de problemas
-- por CID-10, evoluções clínicas assinadas (SOAP) que não se alteram — correção só por adendo —
-- e a linha do tempo que junta os demais módulos (consultada, não gravada).
-- =====================================================================================
ALTER TABLE patients ADD COLUMN IF NOT EXISTS no_known_allergies boolean;      -- null = não verificado
ALTER TABLE patients ADD COLUMN IF NOT EXISTS allergies_checked_by text;
ALTER TABLE patients ADD COLUMN IF NOT EXISTS allergies_checked_at timestamptz;

CREATE TABLE IF NOT EXISTS patient_allergies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  substance text NOT NULL,
  category text NOT NULL CHECK (category IN ('medicamento','alimento','latex','contraste','outro')),
  reaction text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('leve','moderada','grave','anafilaxia')),
  status text NOT NULL DEFAULT 'ativa' CHECK (status IN ('ativa','inativada')),
  recorded_by text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(),
  inactivated_by text, inactivated_at timestamptz, inactivation_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status = 'ativa' OR (inactivated_at IS NOT NULL AND inactivation_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS patient_allergies_one_active ON patient_allergies (tenant_id, patient_id, lower(substance)) WHERE status = 'ativa';
CREATE INDEX IF NOT EXISTS patient_allergies_patient_idx ON patient_allergies (patient_id);

CREATE TABLE IF NOT EXISTS patient_problems (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  cid10 text NOT NULL CHECK (cid10 ~ '^[A-Z][0-9]{2}(\.?[0-9A-Z])?$'),
  description text NOT NULL,
  onset_on date,
  status text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','resolvido')),
  notes text,
  recorded_by text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT now(),
  resolved_by text, resolved_on date, resolution_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status = 'ativo' OR resolved_on IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS patient_problems_one_active ON patient_problems (tenant_id, patient_id, cid10) WHERE status = 'ativo';
CREATE INDEX IF NOT EXISTS patient_problems_patient_idx ON patient_problems (patient_id);

CREATE TABLE IF NOT EXISTS clinical_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                          -- EVO-AAAA-NNNNNN
  patient_id uuid NOT NULL,
  appointment_id uuid,
  professional_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('consulta','evolucao','intercorrencia','orientacao','adendo')),
  subjective text, objective text, assessment text, plan text,
  addendum_of uuid,
  addendum_text text,
  signed_by text NOT NULL,
  signed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK ((kind = 'adendo') = (addendum_of IS NOT NULL)),
  CHECK (kind <> 'adendo' OR addendum_text IS NOT NULL),
  CHECK (kind = 'adendo' OR (assessment IS NOT NULL AND plan IS NOT NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, addendum_of) REFERENCES clinical_notes(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS clinical_notes_patient_idx ON clinical_notes (tenant_id, patient_id, signed_at);
CREATE INDEX IF NOT EXISTS clinical_notes_appt_idx ON clinical_notes (appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS clinical_notes_prof_idx ON clinical_notes (professional_id);
CREATE INDEX IF NOT EXISTS clinical_notes_addendum_idx ON clinical_notes (addendum_of) WHERE addendum_of IS NOT NULL;

DO $$ BEGIN
  CREATE TRIGGER patient_allergies_touch BEFORE UPDATE ON patient_allergies FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER patient_problems_touch BEFORE UPDATE ON patient_problems FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['patient_allergies', 'patient_problems', 'clinical_notes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON patient_allergies, patient_problems TO ligasystem_app, ligasystem_worker;
-- evolução assinada não se altera nem se apaga: só leitura e inclusão (correção por adendo)
GRANT SELECT, INSERT ON clinical_notes TO ligasystem_app, ligasystem_worker;
REVOKE UPDATE, DELETE ON clinical_notes FROM ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['patient_allergies', 'patient_problems', 'clinical_notes'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
