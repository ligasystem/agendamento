-- Visitas: visitantes e acompanhantes na portaria (ADR-040).
-- visits: entrada e saída de cada pessoa, ligada ao paciente e ao atendimento do dia, com crachá VIS-AAAA-NNNNNN;
--   orientação de precaução registrada quando o paciente está em precaução (CCIH).
-- visit_restrictions: visitas suspensas para o paciente, ou uma pessoa (pelo documento) impedida de visitá-lo.

CREATE TABLE IF NOT EXISTS visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  badge text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('visitante','acompanhante')),
  visitor_name text NOT NULL,
  doc_type text NOT NULL CHECK (doc_type IN ('cpf','rg','outro')),
  doc_number text NOT NULL,
  visitor_birth_date date,
  relationship text NOT NULL,
  phone text,
  patient_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  precaution_briefed boolean NOT NULL DEFAULT false,
  minor_authorization text,
  entered_at timestamptz NOT NULL DEFAULT now(),
  entered_by text NOT NULL,
  left_at timestamptz,
  left_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, badge),
  CHECK (left_at IS NULL OR left_at >= entered_at),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
-- a mesma pessoa não está dentro duas vezes
CREATE UNIQUE INDEX IF NOT EXISTS visits_inside_uq ON visits (tenant_id, doc_type, doc_number) WHERE left_at IS NULL;
CREATE INDEX IF NOT EXISTS visits_patient_idx ON visits (patient_id, entered_at);
CREATE INDEX IF NOT EXISTS visits_appointment_idx ON visits (appointment_id);
CREATE INDEX IF NOT EXISTS visits_entered_idx ON visits (tenant_id, entered_at);

CREATE TABLE IF NOT EXISTS visit_restrictions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('suspensas','pessoa')),
  doc_type text CHECK (doc_type IN ('cpf','rg','outro')),
  doc_number text,
  person_name text,
  reason text NOT NULL,
  requested_by text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  ended_by text,
  end_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((kind = 'pessoa') = (doc_number IS NOT NULL AND doc_type IS NOT NULL)),
  CHECK (ended_at IS NULL OR end_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS visit_restrictions_patient_idx ON visit_restrictions (patient_id) WHERE ended_at IS NULL;

DO $$ BEGIN
  CREATE TRIGGER visits_touch BEFORE UPDATE ON visits FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER visit_restrictions_touch BEFORE UPDATE ON visit_restrictions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['visits', 'visit_restrictions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON visits TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, UPDATE ON visit_restrictions TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['visits', 'visit_restrictions'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
