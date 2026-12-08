-- =====================================================================================
-- 029 · Enfermagem na central de infusão: sinais vitais (pré, durante e pós), checagem à beira
-- do leito com dupla conferência de cada droga da prescrição validada, início e fim da
-- administração, reações infusionais e extravasamento (graduação CTCAE), com notificação
-- automática à segurança do paciente nos casos graves.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS vital_signs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('pre','durante','pos')),
  measured_at timestamptz NOT NULL DEFAULT now(),
  temperature numeric(4,1), heart_rate int, resp_rate int, systolic_bp int, diastolic_bp int, spo2 int, pain int,
  weight_kg numeric(5,1),
  alerts jsonb NOT NULL DEFAULT '[]',
  notes text,
  nurse_id uuid NOT NULL,
  recorded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, nurse_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS vital_signs_appointment_idx ON vital_signs (tenant_id, appointment_id, measured_at);
CREATE INDEX IF NOT EXISTS vital_signs_patient_idx ON vital_signs (patient_id);
CREATE INDEX IF NOT EXISTS vital_signs_nurse_idx ON vital_signs (nurse_id);

CREATE TABLE IF NOT EXISTS drug_administrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  appointment_id uuid NOT NULL,
  prescription_item_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'em_andamento' CHECK (status IN ('em_andamento','concluida','interrompida')),
  dose_mg numeric(10,2) NOT NULL,                            -- dose conferida no rótulo da bolsa
  batch text,                                                -- lote da manipulação
  checklist jsonb NOT NULL,                                  -- itens da checagem à beira do leito
  nurse_id uuid NOT NULL,                                    -- quem administra
  checker_id uuid NOT NULL,                                  -- segunda conferência
  started_at timestamptz NOT NULL DEFAULT now(), started_by text NOT NULL,
  ended_at timestamptz, ended_by text,
  interruption_reason text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (nurse_id <> checker_id),
  CHECK (status = 'em_andamento' OR ended_at IS NOT NULL),
  CHECK (status <> 'interrompida' OR interruption_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, prescription_item_id) REFERENCES chemo_prescription_items(tenant_id, id),
  FOREIGN KEY (tenant_id, nurse_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, checker_id) REFERENCES professionals(tenant_id, id)
);
-- cada droga da prescrição é administrada uma vez (a interrompida pode ser retomada com novo registro)
CREATE UNIQUE INDEX IF NOT EXISTS drug_administrations_item_uq ON drug_administrations (tenant_id, prescription_item_id) WHERE status <> 'interrompida';
CREATE INDEX IF NOT EXISTS drug_administrations_appointment_idx ON drug_administrations (tenant_id, appointment_id);
CREATE INDEX IF NOT EXISTS drug_administrations_item_idx ON drug_administrations (prescription_item_id);
CREATE INDEX IF NOT EXISTS drug_administrations_nurse_idx ON drug_administrations (nurse_id);
CREATE INDEX IF NOT EXISTS drug_administrations_checker_idx ON drug_administrations (checker_id);

CREATE TABLE IF NOT EXISTS infusion_reactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  administration_id uuid,
  kind text NOT NULL CHECK (kind IN ('hipersensibilidade','reacao_infusional','extravasamento','nausea_vomito','hipotensao','outra')),
  grade int NOT NULL CHECK (grade BETWEEN 1 AND 5),          -- CTCAE
  occurred_at timestamptz NOT NULL DEFAULT now(),
  description text NOT NULL,
  conduct text NOT NULL,                                     -- conduta (pausa, medicação, compressa, médico avisado)
  infusion_interrupted boolean NOT NULL DEFAULT false,
  safety_event_id uuid,                                      -- notificação gerada (grau ≥ 3 ou extravasamento)
  nurse_id uuid NOT NULL,
  recorded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, administration_id) REFERENCES drug_administrations(tenant_id, id),
  FOREIGN KEY (tenant_id, safety_event_id) REFERENCES safety_events(tenant_id, id),
  FOREIGN KEY (tenant_id, nurse_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS infusion_reactions_appointment_idx ON infusion_reactions (tenant_id, appointment_id);
CREATE INDEX IF NOT EXISTS infusion_reactions_patient_idx ON infusion_reactions (patient_id);
CREATE INDEX IF NOT EXISTS infusion_reactions_admin_idx ON infusion_reactions (administration_id) WHERE administration_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS infusion_reactions_event_idx ON infusion_reactions (safety_event_id) WHERE safety_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS infusion_reactions_nurse_idx ON infusion_reactions (nurse_id);
CREATE INDEX IF NOT EXISTS infusion_reactions_occurred_idx ON infusion_reactions (tenant_id, occurred_at);

DO $$ BEGIN
  CREATE TRIGGER drug_administrations_touch BEFORE UPDATE ON drug_administrations FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vital_signs', 'drug_administrations', 'infusion_reactions'] LOOP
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
      FOREACH t IN ARRAY ARRAY['vital_signs', 'drug_administrations', 'infusion_reactions'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
