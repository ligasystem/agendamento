-- =====================================================================================
-- 032 · Imunização: catálogo de vacinas (viva ou não viva, esquema de doses, intervalo),
-- lotes com validade e estoque, aplicação com bloqueio de vacina viva no paciente em
-- quimioterapia (liberação só com justificativa médica), carteira de vacinação e registro
-- de temperatura da rede de frio (2 a 8 °C).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS vaccines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('viva','nao_viva')),
  doses int NOT NULL DEFAULT 1 CHECK (doses BETWEEN 1 AND 10),      -- doses do esquema
  min_interval_days int NOT NULL DEFAULT 0 CHECK (min_interval_days BETWEEN 0 AND 3650),
  annual boolean NOT NULL DEFAULT false,                             -- repetida a cada ano (ex.: influenza)
  route text NOT NULL DEFAULT 'IM' CHECK (route IN ('IM','SC','VO','ID')),
  notes text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS vaccine_lots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  vaccine_id uuid NOT NULL,
  lot text NOT NULL,
  manufacturer text NOT NULL,
  expires_on date NOT NULL,
  doses_received int NOT NULL CHECK (doses_received > 0),
  doses_available int NOT NULL CHECK (doses_available >= 0),
  received_by text NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
  discarded_at timestamptz, discarded_by text, discard_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, vaccine_id, lot),
  CHECK (doses_available <= doses_received),
  CHECK (discarded_at IS NULL OR discard_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, vaccine_id) REFERENCES vaccines(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS vaccine_lots_vaccine_idx ON vaccine_lots (tenant_id, vaccine_id, expires_on);

CREATE TABLE IF NOT EXISTS immunizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  vaccine_id uuid NOT NULL,
  lot_id uuid NOT NULL,
  dose_number int NOT NULL CHECK (dose_number > 0),
  applied_at timestamptz NOT NULL DEFAULT now(),
  site text NOT NULL,                                        -- local (ex.: deltoide esquerdo)
  nurse_id uuid NOT NULL,
  live_release text,                                         -- justificativa médica para vacina viva em imunossuprimido
  live_release_by uuid,                                      -- médico que liberou
  notes text,
  applied_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((live_release IS NULL) = (live_release_by IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, vaccine_id) REFERENCES vaccines(tenant_id, id),
  FOREIGN KEY (tenant_id, lot_id) REFERENCES vaccine_lots(tenant_id, id),
  FOREIGN KEY (tenant_id, nurse_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, live_release_by) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS immunizations_patient_idx ON immunizations (tenant_id, patient_id, applied_at);
CREATE INDEX IF NOT EXISTS immunizations_vaccine_idx ON immunizations (vaccine_id);
CREATE INDEX IF NOT EXISTS immunizations_lot_idx ON immunizations (lot_id);
CREATE INDEX IF NOT EXISTS immunizations_nurse_idx ON immunizations (nurse_id);
CREATE INDEX IF NOT EXISTS immunizations_release_idx ON immunizations (live_release_by) WHERE live_release_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS cold_chain_readings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  equipment text NOT NULL,                                   -- ex.: Câmara de vacinas 1
  measured_at timestamptz NOT NULL DEFAULT now(),
  temp_current numeric(4,1) NOT NULL, temp_min numeric(4,1) NOT NULL, temp_max numeric(4,1) NOT NULL,
  out_of_range boolean NOT NULL,
  conduct text,                                              -- obrigatória fora de 2 a 8 °C
  recorded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (temp_min <= temp_current AND temp_current <= temp_max),
  CHECK (NOT out_of_range OR conduct IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS cold_chain_readings_idx ON cold_chain_readings (tenant_id, equipment, measured_at);

DO $$ BEGIN
  CREATE TRIGGER vaccines_touch BEFORE UPDATE ON vaccines FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER vaccine_lots_touch BEFORE UPDATE ON vaccine_lots FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vaccines', 'vaccine_lots', 'immunizations', 'cold_chain_readings'] LOOP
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
      FOREACH t IN ARRAY ARRAY['vaccines', 'vaccine_lots', 'immunizations', 'cold_chain_readings'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
