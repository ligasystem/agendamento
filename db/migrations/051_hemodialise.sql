-- Hemodiálise: programa de diálise crônica (ADR-051).
-- dialysis_machines: máquinas com número de série e dedicação (comum ou exclusiva para HBsAg reagente).
-- dialysis_patients: paciente no programa HD-AAAA-NNNNNN com acesso vascular, peso seco, prescrição, turno, dias e sorologia.
-- dialysis_sessions: sessão com máquina, pesos e pressões pré e pós, ultrafiltração, intercorrências, interrupção ou falta,
--   e a desinfecção da máquina depois da sessão (a máquina só recebe outra sessão desinfetada).
-- dialysis_labs: exames mensais (ureia pré e pós da sessão de coleta → URR e Kt/V de Daugirdas; Hb, albumina, fósforo, potássio).

CREATE TABLE IF NOT EXISTS dialysis_machines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  model text NOT NULL,
  serial text NOT NULL,
  dedicated text NOT NULL DEFAULT 'comum' CHECK (dedicated IN ('comum','hbv')),
  status text NOT NULL DEFAULT 'ativa' CHECK (status IN ('ativa','manutencao','inativa')),
  status_note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code), UNIQUE (tenant_id, serial)
);

CREATE TABLE IF NOT EXISTS dialysis_patients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  patient_id uuid NOT NULL,
  nephrologist text NOT NULL,
  access_type text NOT NULL CHECK (access_type IN ('fav','protese','cateter_tunelizado','cateter_temporario')),
  access_since date NOT NULL,
  dry_weight numeric(5,1) NOT NULL CHECK (dry_weight BETWEEN 20 AND 250),
  sessions_per_week int NOT NULL DEFAULT 3 CHECK (sessions_per_week BETWEEN 1 AND 6),
  duration_min int NOT NULL DEFAULT 240 CHECK (duration_min BETWEEN 120 AND 480),
  blood_flow int NOT NULL CHECK (blood_flow BETWEEN 150 AND 500),
  dialysate_flow int NOT NULL DEFAULT 500 CHECK (dialysate_flow BETWEEN 300 AND 800),
  heparin_ui int NOT NULL DEFAULT 0 CHECK (heparin_ui BETWEEN 0 AND 20000),
  schedule text NOT NULL CHECK (schedule IN ('seg_qua_sex','ter_qui_sab')),
  shift int NOT NULL CHECK (shift BETWEEN 1 AND 3),
  hbsag text NOT NULL CHECK (hbsag IN ('reagente','nao_reagente')),
  anti_hcv text NOT NULL CHECK (anti_hcv IN ('reagente','nao_reagente')),
  anti_hiv text NOT NULL CHECK (anti_hiv IN ('reagente','nao_reagente')),
  serology_date date NOT NULL,
  start_date date NOT NULL,
  status text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','transferido','transplantado','obito','alta')),
  closed_note text,
  closed_by text,
  closed_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status = 'ativo' OR (closed_note IS NOT NULL AND closed_by IS NOT NULL AND closed_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS dialysis_patients_active_uq ON dialysis_patients (tenant_id, patient_id) WHERE status = 'ativo';
CREATE INDEX IF NOT EXISTS dialysis_patients_patient_idx ON dialysis_patients (patient_id);

CREATE TABLE IF NOT EXISTS dialysis_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  program_id uuid NOT NULL,
  machine_id uuid,
  session_date date NOT NULL,
  shift int NOT NULL CHECK (shift BETWEEN 1 AND 3),
  status text NOT NULL CHECK (status IN ('em_andamento','concluida','interrompida','falta')),
  pre_weight numeric(5,1),
  pre_bp text,
  uf_goal_ml int,
  started_at timestamptz,
  started_by text,
  post_weight numeric(5,1),
  post_bp text,
  duration_min int CHECK (duration_min BETWEEN 0 AND 600),
  uf_ml int,
  complications text[] NOT NULL DEFAULT '{}',
  notes text,
  interruption_reason text,
  missed_reason text,
  finished_at timestamptz,
  finished_by text,
  disinfected_at timestamptz,
  disinfected_by text,
  disinfection_method text CHECK (disinfection_method IN ('termica','quimica','termoquimica')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status = 'falta' OR (machine_id IS NOT NULL AND pre_weight IS NOT NULL AND started_at IS NOT NULL)),
  CHECK (status <> 'falta' OR (missed_reason IS NOT NULL AND machine_id IS NULL)),
  CHECK (status NOT IN ('concluida','interrompida') OR (post_weight IS NOT NULL AND duration_min IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK (status <> 'interrompida' OR interruption_reason IS NOT NULL),
  CHECK (disinfected_at IS NULL OR status IN ('concluida','interrompida')),
  FOREIGN KEY (tenant_id, program_id) REFERENCES dialysis_patients(tenant_id, id),
  FOREIGN KEY (tenant_id, machine_id) REFERENCES dialysis_machines(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS dialysis_sessions_day_uq ON dialysis_sessions (tenant_id, program_id, session_date);
CREATE UNIQUE INDEX IF NOT EXISTS dialysis_sessions_machine_open_uq ON dialysis_sessions (tenant_id, machine_id) WHERE status = 'em_andamento';
CREATE INDEX IF NOT EXISTS dialysis_sessions_machine_idx ON dialysis_sessions (machine_id, finished_at);
CREATE INDEX IF NOT EXISTS dialysis_sessions_date_idx ON dialysis_sessions (tenant_id, session_date);

CREATE TABLE IF NOT EXISTS dialysis_labs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  program_id uuid NOT NULL,
  session_id uuid NOT NULL,
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  urea_pre numeric(6,1) NOT NULL CHECK (urea_pre > 0),
  urea_post numeric(6,1) NOT NULL CHECK (urea_post > 0),
  urr numeric(5,1) NOT NULL,
  ktv numeric(4,2) NOT NULL,
  hemoglobin numeric(4,1),
  albumin numeric(3,1),
  phosphorus numeric(4,1),
  potassium numeric(3,1),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, program_id, month),
  CHECK (urea_post < urea_pre),
  FOREIGN KEY (tenant_id, program_id) REFERENCES dialysis_patients(tenant_id, id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES dialysis_sessions(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS dialysis_labs_session_idx ON dialysis_labs (session_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dialysis_machines', 'dialysis_patients', 'dialysis_sessions'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dialysis_machines', 'dialysis_patients', 'dialysis_sessions', 'dialysis_labs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON dialysis_machines, dialysis_patients, dialysis_sessions TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON dialysis_labs TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['dialysis_machines', 'dialysis_patients', 'dialysis_sessions', 'dialysis_labs'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
