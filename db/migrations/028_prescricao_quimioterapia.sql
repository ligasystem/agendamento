-- =====================================================================================
-- 028 · Prescrição de quimioterapia: drogas de cada protocolo com dose de referência
-- (mg/m², mg/kg, mg fixa ou AUC), prescrição do ciclo com peso, altura, superfície corporal,
-- clearance de creatinina, redução de dose, dose máxima e dose cumulativa, e dupla checagem
-- da farmácia (que valida a farmácia do agendamento).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS protocol_drugs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  protocol_id uuid NOT NULL,
  position int NOT NULL DEFAULT 1,
  drug text NOT NULL,                                        -- nome do medicamento (DCB)
  inventory_item_id uuid,
  dose numeric(10,3) NOT NULL CHECK (dose > 0),
  dose_unit text NOT NULL CHECK (dose_unit IN ('mg/m2','mg/kg','mg','AUC','UI/m2')),
  route text NOT NULL DEFAULT 'IV' CHECK (route IN ('IV','VO','SC','IM','IT')),
  days text NOT NULL DEFAULT 'D1',                           -- dias do ciclo (ex.: D1, D1-D5, D1 D8)
  infusion text,                                             -- diluição/tempo (ex.: SF 0,9% 250 mL em 2 h)
  max_dose_mg numeric(10,3),                                 -- teto por aplicação (ex.: vincristina 2 mg)
  cumulative_limit_mg_m2 numeric(10,1),                      -- dose cumulativa máxima (ex.: doxorrubicina 450)
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, protocol_id) REFERENCES therapy_protocols(tenant_id, id),
  FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory_items(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS protocol_drugs_protocol_idx ON protocol_drugs (tenant_id, protocol_id);
CREATE INDEX IF NOT EXISTS protocol_drugs_item_idx ON protocol_drugs (inventory_item_id) WHERE inventory_item_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS chemo_prescriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                        -- PQ-AAAA-000001
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  protocol_id uuid NOT NULL,
  prescriber_id uuid NOT NULL,                               -- médico prescritor
  cycle int NOT NULL CHECK (cycle BETWEEN 1 AND 99),
  weight_kg numeric(5,1) NOT NULL CHECK (weight_kg BETWEEN 2 AND 350),
  height_cm numeric(5,1) NOT NULL CHECK (height_cm BETWEEN 40 AND 250),
  bsa numeric(4,2) NOT NULL,                                 -- superfície corporal usada no cálculo (Mosteller)
  bsa_real numeric(4,2) NOT NULL,
  bsa_capped boolean NOT NULL DEFAULT false,                 -- limitada a 2,0 m²
  sex text NOT NULL CHECK (sex IN ('F','M')),
  age int NOT NULL CHECK (age BETWEEN 0 AND 120),
  creatinine numeric(4,2),                                   -- mg/dL
  crcl numeric(6,1),                                         -- Cockcroft-Gault, mL/min
  status text NOT NULL DEFAULT 'prescrita' CHECK (status IN ('prescrita','validada','devolvida','suspensa')),
  alerts jsonb NOT NULL DEFAULT '[]',
  cumulative_ack text,                                       -- ciência do médico ao passar a dose cumulativa
  notes text,
  prescribed_by text NOT NULL, prescribed_at timestamptz NOT NULL DEFAULT now(),
  validated_by text, validated_at timestamptz,
  returned_by text, returned_at timestamptz, return_reason text,
  suspended_by text, suspended_at timestamptz, suspend_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status <> 'validada' OR validated_at IS NOT NULL),
  CHECK (status <> 'devolvida' OR return_reason IS NOT NULL),
  CHECK (status <> 'suspensa' OR suspend_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, protocol_id) REFERENCES therapy_protocols(tenant_id, id),
  FOREIGN KEY (tenant_id, prescriber_id) REFERENCES professionals(tenant_id, id)
);
-- uma prescrição ativa por agendamento
CREATE UNIQUE INDEX IF NOT EXISTS chemo_prescriptions_active_uq ON chemo_prescriptions (tenant_id, appointment_id) WHERE status IN ('prescrita','validada');
CREATE INDEX IF NOT EXISTS chemo_prescriptions_patient_idx ON chemo_prescriptions (tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS chemo_prescriptions_status_idx ON chemo_prescriptions (tenant_id, status);
CREATE INDEX IF NOT EXISTS chemo_prescriptions_appointment_idx ON chemo_prescriptions (appointment_id);
CREATE INDEX IF NOT EXISTS chemo_prescriptions_protocol_idx ON chemo_prescriptions (protocol_id);
CREATE INDEX IF NOT EXISTS chemo_prescriptions_prescriber_idx ON chemo_prescriptions (prescriber_id);

CREATE TABLE IF NOT EXISTS chemo_prescription_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  prescription_id uuid NOT NULL,
  protocol_drug_id uuid NOT NULL,
  position int NOT NULL,
  drug text NOT NULL,
  dose_ref numeric(10,3) NOT NULL, dose_unit text NOT NULL,
  route text NOT NULL, days text NOT NULL, infusion text,
  calculated_mg numeric(10,2) NOT NULL,                      -- dose pela fórmula
  reduction_pct numeric(5,1) NOT NULL DEFAULT 0 CHECK (reduction_pct BETWEEN 0 AND 100),
  final_mg numeric(10,2) NOT NULL,                           -- dose a administrar
  capped boolean NOT NULL DEFAULT false,                     -- limitada pela dose máxima
  cumulative_mg_m2_after numeric(10,1),                      -- dose cumulativa com esta aplicação
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, prescription_id) REFERENCES chemo_prescriptions(tenant_id, id),
  FOREIGN KEY (tenant_id, protocol_drug_id) REFERENCES protocol_drugs(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS chemo_prescription_items_prescription_idx ON chemo_prescription_items (prescription_id);
CREATE INDEX IF NOT EXISTS chemo_prescription_items_drug_idx ON chemo_prescription_items (protocol_drug_id);

DO $$ BEGIN
  CREATE TRIGGER protocol_drugs_touch BEFORE UPDATE ON protocol_drugs FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER chemo_prescriptions_touch BEFORE UPDATE ON chemo_prescriptions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['protocol_drugs', 'chemo_prescriptions', 'chemo_prescription_items'] LOOP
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
      FOREACH t IN ARRAY ARRAY['protocol_drugs', 'chemo_prescriptions', 'chemo_prescription_items'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
