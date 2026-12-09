-- Conforto e Dietas: cardápio, mapa de dietas por refeição, jejum, acompanhantes e pedidos de conforto (ADR-053).
-- diet_menus: cardápio do dia por refeição e consistência (desjejum a ceia).
-- diet_fasts: jejum do internado (exame, cirurgia, procedimento ou clínico); suspende as bandejas das refeições cobertas.
-- diet_trays: bandeja de cada refeição para o internado (pela prescrição oral ativa) ou o acompanhante com direito,
--   com a dieta, as restrições e as alergias alimentares do momento; entrega e aceitação.
-- comfort_companion_auth: refeição de acompanhante autorizada pelo admin quando o paciente não tem direito legal.
-- comfort_requests: pedidos de conforto do internado (cobertor, travesseiro, kit de higiene...) com prazo de atendimento.

CREATE TABLE IF NOT EXISTS diet_menus (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  menu_date date NOT NULL,
  meal text NOT NULL CHECK (meal IN ('desjejum','colacao','almoco','lanche','jantar','ceia')),
  consistency text NOT NULL CHECK (consistency IN ('geral','branda','pastosa','liquida_pastosa','liquida')),
  dishes text NOT NULL,
  kcal int CHECK (kcal BETWEEN 50 AND 3000),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, menu_date, meal, consistency)
);

CREATE TABLE IF NOT EXISTS diet_fasts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  reason text NOT NULL CHECK (reason IN ('exame','cirurgia','procedimento','clinico')),
  note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  lifted_at timestamptz,
  lifted_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  CHECK ((lifted_at IS NULL) = (lifted_by IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS diet_fasts_patient_idx ON diet_fasts (patient_id, starts_at);
CREATE INDEX IF NOT EXISTS diet_fasts_appointment_idx ON diet_fasts (appointment_id);

CREATE TABLE IF NOT EXISTS diet_trays (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  service_date date NOT NULL,
  meal text NOT NULL CHECK (meal IN ('desjejum','colacao','almoco','lanche','jantar','ceia')),
  patient_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('paciente','acompanhante')),
  bed_code text NOT NULL,
  prescription_id uuid,
  consistency text NOT NULL CHECK (consistency IN ('geral','branda','pastosa','liquida_pastosa','liquida')),
  restrictions text[] NOT NULL DEFAULT '{}',
  food_allergies text[] NOT NULL DEFAULT '{}',
  supplement text,
  status text NOT NULL DEFAULT 'prevista' CHECK (status IN ('prevista','suspensa','entregue','cancelada')),
  status_reason text CHECK (status_reason IN ('jejum','alta','prescricao_alterada','sem_acompanhante')),
  delivered_at timestamptz,
  delivered_by text,
  acceptance text CHECK (acceptance IN ('total','parcial','recusou')),
  acceptance_note text,
  acceptance_by text,
  acceptance_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, service_date, meal, patient_id, kind),
  CHECK (status IN ('prevista','entregue') OR status_reason IS NOT NULL),
  CHECK ((status = 'entregue') = (delivered_at IS NOT NULL)),
  CHECK (acceptance IS NULL OR (status = 'entregue' AND kind = 'paciente' AND acceptance_at IS NOT NULL)),
  CHECK (acceptance <> 'recusou' OR acceptance_note IS NOT NULL),
  CHECK (kind = 'paciente' OR prescription_id IS NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, prescription_id) REFERENCES diet_prescriptions(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS diet_trays_patient_idx ON diet_trays (patient_id, service_date);
CREATE INDEX IF NOT EXISTS diet_trays_appointment_idx ON diet_trays (appointment_id);
CREATE INDEX IF NOT EXISTS diet_trays_prescription_idx ON diet_trays (prescription_id) WHERE prescription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS comfort_companion_auth (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  reason text NOT NULL,
  authorized_by text NOT NULL,
  authorized_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS comfort_companion_auth_active_uq ON comfort_companion_auth (tenant_id, appointment_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS comfort_companion_auth_patient_idx ON comfort_companion_auth (patient_id);

CREATE TABLE IF NOT EXISTS comfort_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  bed_code text NOT NULL,
  item text NOT NULL CHECK (item IN ('cobertor','travesseiro','kit_higiene','toalha','roupa_de_cama','climatizacao','controle_tv','poltrona_acompanhante','outro')),
  detail text,
  status text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','atendido','cancelado')),
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  closed_by text,
  closed_at timestamptz,
  close_note text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (item <> 'outro' OR detail IS NOT NULL),
  CHECK ((status = 'aberto') = (closed_at IS NULL)),
  CHECK (status <> 'cancelado' OR close_note IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS comfort_requests_open_uq ON comfort_requests (tenant_id, patient_id, item) WHERE status = 'aberto' AND item <> 'outro';
CREATE INDEX IF NOT EXISTS comfort_requests_patient_idx ON comfort_requests (patient_id);
CREATE INDEX IF NOT EXISTS comfort_requests_appointment_idx ON comfort_requests (appointment_id);
CREATE INDEX IF NOT EXISTS comfort_requests_status_idx ON comfort_requests (tenant_id, status, requested_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['diet_menus', 'diet_fasts', 'diet_trays', 'comfort_companion_auth', 'comfort_requests'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['diet_menus', 'diet_fasts', 'diet_trays', 'comfort_companion_auth', 'comfort_requests'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON diet_menus, diet_fasts, diet_trays, comfort_companion_auth, comfort_requests TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['diet_menus', 'diet_fasts', 'diet_trays', 'comfort_companion_auth', 'comfort_requests'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
