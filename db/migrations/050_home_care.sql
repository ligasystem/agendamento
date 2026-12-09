-- Home Care: atendimento domiciliar (ADR-050).
-- homecare_admissions: admissão HC-AAAA-NNNNNN do paciente no programa, com elegibilidade (cuidador, domicílio, termo),
--   complexidade, endereço, cuidador e situação (ativo, suspenso por internação, alta com motivo).
-- homecare_plan: visitas por semana de cada categoria profissional (médico, enfermeiro, técnico, fisio, fono, nutrição, psicologia).
-- homecare_visits: visitas agendadas (pela agenda da semana) ou avulsas; realizada, não realizada (motivo) ou cancelada.
-- homecare_supplies: insumos enviados ao domicílio (baixa no estoque) e devolvidos (entrada no estoque).

CREATE TABLE IF NOT EXISTS homecare_admissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  patient_id uuid NOT NULL,
  origin text NOT NULL CHECK (origin IN ('alta_hospitalar','ambulatorio','pronto_atendimento','externo')),
  complexity text NOT NULL CHECK (complexity IN ('baixa','media','alta')),
  address text NOT NULL,
  region text,
  caregiver_name text NOT NULL,
  caregiver_phone text NOT NULL,
  physician text NOT NULL,
  diagnosis text NOT NULL,
  start_date date NOT NULL,
  status text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','suspenso','alta')),
  suspended_reason text,
  suspended_at timestamptz,
  discharge_reason text CHECK (discharge_reason IN ('melhora','obito','internacao_prolongada','mudanca','a_pedido','outros')),
  discharge_note text,
  discharged_by text,
  discharged_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status <> 'suspenso' OR suspended_reason IS NOT NULL),
  CHECK (status <> 'alta' OR (discharge_reason IS NOT NULL AND discharged_by IS NOT NULL AND discharged_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS homecare_admissions_patient_open_uq ON homecare_admissions (tenant_id, patient_id) WHERE status <> 'alta';
CREATE INDEX IF NOT EXISTS homecare_admissions_patient_idx ON homecare_admissions (patient_id);
CREATE INDEX IF NOT EXISTS homecare_admissions_status_idx ON homecare_admissions (tenant_id, status);

CREATE TABLE IF NOT EXISTS homecare_plan (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  admission_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('medico','enfermeiro','tecnico_enfermagem','fisioterapia','fonoaudiologia','nutricao','psicologia')),
  visits_per_week int NOT NULL CHECK (visits_per_week BETWEEN 0 AND 7),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, admission_id, category),
  FOREIGN KEY (tenant_id, admission_id) REFERENCES homecare_admissions(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS homecare_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  admission_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('medico','enfermeiro','tecnico_enfermagem','fisioterapia','fonoaudiologia','nutricao','psicologia')),
  scheduled_on date NOT NULL,
  unscheduled boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'agendada' CHECK (status IN ('agendada','realizada','nao_realizada','cancelada')),
  professional text,
  duration_min int CHECK (duration_min BETWEEN 5 AND 600),
  notes text,
  intercurrence boolean NOT NULL DEFAULT false,
  intercurrence_note text,
  missed_reason text CHECK (missed_reason IN ('paciente_ausente','paciente_internado','recusa','equipe_indisponivel','acesso','outros')),
  missed_note text,
  recorded_by text,
  recorded_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status <> 'realizada' OR (professional IS NOT NULL AND duration_min IS NOT NULL AND notes IS NOT NULL AND recorded_at IS NOT NULL)),
  CHECK (status <> 'nao_realizada' OR missed_reason IS NOT NULL),
  CHECK (NOT intercurrence OR intercurrence_note IS NOT NULL),
  FOREIGN KEY (tenant_id, admission_id) REFERENCES homecare_admissions(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS homecare_visits_admission_idx ON homecare_visits (admission_id, scheduled_on);
CREATE INDEX IF NOT EXISTS homecare_visits_day_idx ON homecare_visits (tenant_id, scheduled_on, status);

CREATE TABLE IF NOT EXISTS homecare_supplies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  admission_id uuid NOT NULL,
  inventory_item_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('envio','devolucao')),
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, admission_id) REFERENCES homecare_admissions(tenant_id, id),
  FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory_items(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS homecare_supplies_admission_idx ON homecare_supplies (admission_id);
CREATE INDEX IF NOT EXISTS homecare_supplies_item_idx ON homecare_supplies (inventory_item_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['homecare_admissions', 'homecare_plan', 'homecare_visits'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['homecare_admissions', 'homecare_plan', 'homecare_visits', 'homecare_supplies'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON homecare_admissions, homecare_plan, homecare_visits TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON homecare_supplies TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['homecare_admissions', 'homecare_plan', 'homecare_visits', 'homecare_supplies'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
