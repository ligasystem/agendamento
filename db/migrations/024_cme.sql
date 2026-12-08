-- =====================================================================================
-- 024 · CME (Central de Material e Esterilização), RDC 15/2012: kits/caixas, cargas de
-- esterilização com indicador químico e biológico, validade, uso no paciente e recolhimento.
-- Rastreabilidade: de cada uso se chega à carga; de cada carga, aos pacientes.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS cme_kits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                       -- etiqueta da caixa, ex.: CX-MAMA-01
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'caixa' CHECK (kind IN ('caixa','pacote','avulso')),
  status text NOT NULL DEFAULT 'sujo' CHECK (status IN ('sujo','em_esterilizacao','esterilizado','em_uso')),
  current_item_id uuid,                                     -- a esterilização vigente (sterilization_load_items)
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS sterilization_loads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                       -- CG-AAAA-000001
  sterilizer text NOT NULL,                                 -- autoclave / equipamento
  method text NOT NULL CHECK (method IN ('vapor','peroxido','oxido_etileno')),
  validity_days int NOT NULL CHECK (validity_days BETWEEN 1 AND 365),
  status text NOT NULL DEFAULT 'em_processamento' CHECK (status IN ('em_processamento','liberada','reprovada','recolhida')),
  chemical_ok boolean,
  biological text NOT NULL DEFAULT 'pendente' CHECK (biological IN ('pendente','negativo','positivo','nao_realizado')),
  started_by text NOT NULL, started_at timestamptz NOT NULL DEFAULT now(),
  result_by text, result_at timestamptz,
  biological_by text, biological_at timestamptz,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status = 'em_processamento' OR (chemical_ok IS NOT NULL AND result_at IS NOT NULL)),
  CHECK (status <> 'liberada' OR chemical_ok)
);
CREATE INDEX IF NOT EXISTS sterilization_loads_status_idx ON sterilization_loads (tenant_id, status);

CREATE TABLE IF NOT EXISTS sterilization_load_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  load_id uuid NOT NULL, kit_id uuid NOT NULL,
  expires_on date,                                          -- preenchida na liberação da carga
  UNIQUE (tenant_id, id), UNIQUE (load_id, kit_id),
  FOREIGN KEY (tenant_id, load_id) REFERENCES sterilization_loads(tenant_id, id),
  FOREIGN KEY (tenant_id, kit_id) REFERENCES cme_kits(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS sterilization_load_items_kit_idx ON sterilization_load_items (kit_id);

CREATE TABLE IF NOT EXISTS cme_kit_uses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  kit_id uuid NOT NULL, load_item_id uuid NOT NULL,
  appointment_id uuid NOT NULL, patient_id uuid NOT NULL,
  used_by text NOT NULL, used_at timestamptz NOT NULL DEFAULT now(),
  returned_by text, returned_at timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, kit_id) REFERENCES cme_kits(tenant_id, id),
  FOREIGN KEY (tenant_id, load_item_id) REFERENCES sterilization_load_items(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS cme_kit_uses_item_idx ON cme_kit_uses (load_item_id);
CREATE INDEX IF NOT EXISTS cme_kit_uses_patient_idx ON cme_kit_uses (patient_id);

DO $$ BEGIN
  CREATE TRIGGER cme_kits_touch BEFORE UPDATE ON cme_kits FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER sterilization_loads_touch BEFORE UPDATE ON sterilization_loads FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cme_kits', 'sterilization_loads', 'sterilization_load_items', 'cme_kit_uses'] LOOP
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
      FOREACH t IN ARRAY ARRAY['cme_kits', 'sterilization_loads', 'sterilization_load_items', 'cme_kit_uses'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
