-- =====================================================================================
-- 026 · Agência transfusional (RDC 34/2014 e Portaria de Consolidação 5/2017, anexo IV):
-- bolsas de hemocomponentes recebidas do hemocentro, solicitação de transfusão com tipagem
-- ABO/Rh do paciente, reserva com prova cruzada, transfusão à beira do leito e reação
-- transfusional (vai para a Segurança do Paciente: hemovigilância).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS blood_units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  bag_number text NOT NULL,                                  -- número da bolsa (etiqueta do hemocentro)
  component text NOT NULL CHECK (component IN ('hemacias','plaquetas','plasma','crioprecipitado')),
  abo text NOT NULL CHECK (abo IN ('A','B','AB','O')),
  rh text NOT NULL CHECK (rh IN ('pos','neg')),
  volume_ml int NOT NULL CHECK (volume_ml BETWEEN 10 AND 1000),
  irradiated boolean NOT NULL DEFAULT false,
  leukoreduced boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  supplier text NOT NULL,                                    -- hemocentro de origem
  status text NOT NULL DEFAULT 'disponivel' CHECK (status IN ('disponivel','reservada','em_uso','transfundida','descartada')),
  received_by text NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
  discarded_by text, discarded_at timestamptz, discard_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, bag_number),
  CHECK (status <> 'descartada' OR discard_reason IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS blood_units_stock_idx ON blood_units (tenant_id, status, component);

CREATE TABLE IF NOT EXISTS transfusion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                        -- ST-AAAA-000001
  patient_id uuid NOT NULL,
  appointment_id uuid,
  requesting_professional_id uuid,
  component text NOT NULL CHECK (component IN ('hemacias','plaquetas','plasma','crioprecipitado')),
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  urgency text NOT NULL CHECK (urgency IN ('programada','rotina','urgente','emergencia')),
  indication text NOT NULL,
  lab_value text,                                            -- ex.: Hb 6,8 g/dL; plaquetas 8.000
  patient_abo text CHECK (patient_abo IN ('A','B','AB','O')),
  patient_rh text CHECK (patient_rh IN ('pos','neg')),
  needs_irradiated boolean NOT NULL DEFAULT false,
  needs_leukoreduced boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','concluida','cancelada')),
  requested_by text NOT NULL, requested_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz, cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK ((patient_abo IS NULL) = (patient_rh IS NULL)),
  CHECK (urgency = 'emergencia' OR patient_abo IS NOT NULL),
  CHECK (status <> 'cancelada' OR cancel_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, requesting_professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS transfusion_requests_status_idx ON transfusion_requests (tenant_id, status);
CREATE INDEX IF NOT EXISTS transfusion_requests_patient_idx ON transfusion_requests (tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS transfusion_requests_appointment_idx ON transfusion_requests (appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS transfusion_requests_professional_idx ON transfusion_requests (requesting_professional_id) WHERE requesting_professional_id IS NOT NULL;

-- uma linha por bolsa reservada para a solicitação: da reserva ao fim da transfusão
CREATE TABLE IF NOT EXISTS transfusions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  request_id uuid NOT NULL, unit_id uuid NOT NULL,
  crossmatch text NOT NULL CHECK (crossmatch IN ('compativel','nao_aplicavel','dispensada')),
  status text NOT NULL DEFAULT 'reservada' CHECK (status IN ('reservada','em_andamento','concluida','interrompida','devolvida')),
  reserved_by text NOT NULL, reserved_at timestamptz NOT NULL DEFAULT now(),
  started_by text, started_at timestamptz, pre_vitals text,
  finished_by text, finished_at timestamptz, post_vitals text,
  reaction boolean NOT NULL DEFAULT false,
  reaction_kind text, reaction_severity text CHECK (reaction_severity IN ('leve','moderado','grave','obito')),
  reaction_description text, safety_event_code text,
  returned_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status NOT IN ('em_andamento','concluida','interrompida') OR started_at IS NOT NULL),
  CHECK (status NOT IN ('concluida','interrompida') OR finished_at IS NOT NULL),
  CHECK (NOT reaction OR (reaction_kind IS NOT NULL AND reaction_severity IS NOT NULL)),
  FOREIGN KEY (tenant_id, request_id) REFERENCES transfusion_requests(tenant_id, id),
  FOREIGN KEY (tenant_id, unit_id) REFERENCES blood_units(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS transfusions_request_idx ON transfusions (request_id);
CREATE INDEX IF NOT EXISTS transfusions_unit_idx ON transfusions (unit_id);
-- uma bolsa só tem uma transfusão ativa
CREATE UNIQUE INDEX IF NOT EXISTS transfusions_active_unit_uq ON transfusions (unit_id) WHERE status IN ('reservada','em_andamento','concluida','interrompida');

DO $$ BEGIN
  CREATE TRIGGER blood_units_touch BEFORE UPDATE ON blood_units FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER transfusion_requests_touch BEFORE UPDATE ON transfusion_requests FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER transfusions_touch BEFORE UPDATE ON transfusions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['blood_units', 'transfusion_requests', 'transfusions'] LOOP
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
      FOREACH t IN ARRAY ARRAY['blood_units', 'transfusion_requests', 'transfusions'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
