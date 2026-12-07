-- =====================================================================
-- LigaSystem — 001: schema base (multi-tenant, agendamento, estoque, financeiro)
-- =====================================================================
-- No Supabase as extensões ficam no schema "extensions"; no Postgres local, no padrão.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions') THEN
    CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;
  ELSE
    CREATE EXTENSION IF NOT EXISTS btree_gist;
  END IF;
END $$;

-- ---------------------------------------------------------------- enums
CREATE TYPE appointment_type   AS ENUM ('consulta','exame','cirurgia','medicacao');
CREATE TYPE appointment_subtype AS ENUM ('primeira_consulta','retorno','parecer','encaixe','exame','cirurgia','infusao');
CREATE TYPE appointment_status AS ENUM ('agendado','confirmado','em_atendimento','realizado','faltou','cancelado','reagendado');
CREATE TYPE pharma_status      AS ENUM ('nao_aplicavel','pendente','validado','reprovado');
CREATE TYPE origin_channel     AS ENUM ('whatsapp_ia','recepcao','sistema');
CREATE TYPE api_role           AS ENUM ('api_bot_whatsapp','recepcao','farmacia','faturamento','admin');
CREATE TYPE room_kind          AS ENUM ('consultorio','sala_exame','sala_cirurgica','infusao','rpa','laboratorio');
CREATE TYPE bed_kind           AS ENUM ('enfermaria','apartamento','uti');
CREATE TYPE inventory_category AS ENUM ('medicamento','quimioterapico','contraste','radiofarmaco','insumo','opme','kit');
CREATE TYPE reservation_status AS ENUM ('reservada','consumida','estornada');
CREATE TYPE movement_type      AS ENUM ('entrada','reserva','estorno','baixa','ajuste');
CREATE TYPE financial_status   AS ENUM ('pendente_autorizacao','autorizado','negado','isento_coberto',
                                        'particular_pendente','particular_pago','faturado','cancelado');
CREATE TYPE insurer_kind       AS ENUM ('convenio','particular','sus');
CREATE TYPE waitlist_status    AS ENUM ('aguardando','notificado','agendado','expirado','cancelado');
CREATE TYPE waitlist_priority  AS ENUM ('urgente','alta','normal');
CREATE TYPE outbox_status      AS ENUM ('pendente','enviado','falha');

-- ---------------------------------------------------------------- tenants / licenças
CREATE TABLE tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid GENERATED ALWAYS AS (id) STORED,          -- uniformidade p/ RLS
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  cnpj        text,
  timezone    text NOT NULL DEFAULT 'America/Sao_Paulo',
  active      boolean NOT NULL DEFAULT true,
  licenses    jsonb NOT NULL DEFAULT '{"agendamento":true,"whatsapp":true}',
  settings    jsonb NOT NULL DEFAULT '{
     "bot_min_lead_hours": 2,
     "bot_cancel_min_hours": 12,
     "bot_can_create_patient": true,
     "block_on_financial_pendency": true,
     "inventory_policy": "block",
     "reminder_hours": [48, 24]
  }',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  name        text NOT NULL,
  key_prefix  text NOT NULL UNIQUE,
  key_hash    text NOT NULL,                                  -- sha256 hex do segredo completo
  role        api_role NOT NULL,
  active      boolean NOT NULL DEFAULT true,
  expires_at  timestamptz,
  last_used_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE tenant_counters (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name      text NOT NULL,
  value     bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, name)
);

-- ---------------------------------------------------------------- cadastros
CREATE TABLE specialties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL, name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code)
);

CREATE TABLE professionals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  kind text NOT NULL DEFAULT 'medico',          -- medico|enfermeiro|farmaceutico|nutricionista|psicologo|anestesista
  council text,                                 -- CRM/COREN/CRF
  specialty_id uuid,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, specialty_id) REFERENCES specialties(tenant_id, id)
);

CREATE TABLE rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL, kind room_kind NOT NULL, floor text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE equipments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  room_id uuid NOT NULL,
  name text NOT NULL,
  modality text NOT NULL,                       -- pet_ct|tomografia|ressonancia|ultrassom|mamografia|biopsia|laboratorio
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id)
);

CREATE TABLE chairs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  room_id uuid NOT NULL,
  code text NOT NULL,
  kind text NOT NULL DEFAULT 'poltrona' CHECK (kind IN ('poltrona','leito')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, room_id, code),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id)
);

CREATE TABLE beds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL, kind bed_kind NOT NULL, unit text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code)
);

-- ---------------------------------------------------------------- financeiro: convênios e cobertura
CREATE TABLE insurers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL, ans_code text, kind insurer_kind NOT NULL DEFAULT 'convenio',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE insurance_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  insurer_id uuid NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id)
);

-- ---------------------------------------------------------------- pacientes
CREATE TABLE patients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  cpf text CHECK (cpf ~ '^\d{11}$'),
  birth_date date,
  phone_whatsapp text CHECK (phone_whatsapp ~ '^\+\d{10,15}$'),
  email text,
  medical_record text,                          -- prontuário
  insurer_id uuid, plan_id uuid,
  card_number text, card_valid_until date,      -- carteirinha
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, cpf), UNIQUE (tenant_id, medical_record),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES insurance_plans(tenant_id, id)
);
CREATE INDEX ON patients (tenant_id, phone_whatsapp);

-- ---------------------------------------------------------------- preparo / procedimentos
CREATE TABLE preparos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL, title text NOT NULL,
  fasting_hours int,
  suspend_medications text,
  requires_contrast boolean NOT NULL DEFAULT false,
  requires_companion boolean NOT NULL DEFAULT false,
  instructions text NOT NULL,
  whatsapp_text text NOT NULL,                  -- texto curto já formatado para WhatsApp
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code)
);

CREATE TABLE procedures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                           -- TUSS
  name text NOT NULL,
  appointment_type appointment_type NOT NULL,
  default_subtype appointment_subtype NOT NULL, -- primeira_consulta|retorno|parecer|exame|cirurgia|infusao
  exam_modality text,                           -- p/ exames: casa com equipments.modality
  specialty_id uuid,
  duration_minutes int NOT NULL CHECK (duration_minutes > 0),
  turnover_minutes int NOT NULL DEFAULT 0,      -- limpeza/setup de sala
  room_kind room_kind NOT NULL,
  preparo_id uuid,
  bot_bookable boolean NOT NULL DEFAULT true,
  requires_pharma_validation boolean NOT NULL DEFAULT false,
  rpa_minutes int NOT NULL DEFAULT 0,
  postop_bed_kind bed_kind,
  postop_days int NOT NULL DEFAULT 0,
  price_particular numeric(12,2) NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  FOREIGN KEY (tenant_id, specialty_id) REFERENCES specialties(tenant_id, id),
  FOREIGN KEY (tenant_id, preparo_id) REFERENCES preparos(tenant_id, id)
);

CREATE TABLE coverage_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  insurer_id uuid NOT NULL, plan_id uuid, procedure_id uuid NOT NULL,
  covered boolean NOT NULL DEFAULT true,
  requires_authorization boolean NOT NULL DEFAULT false,
  auth_lead_days int NOT NULL DEFAULT 0,
  copay_amount numeric(12,2) NOT NULL DEFAULT 0,
  negotiated_price numeric(12,2),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE NULLS NOT DISTINCT (tenant_id, insurer_id, plan_id, procedure_id),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id),
  FOREIGN KEY (tenant_id, plan_id) REFERENCES insurance_plans(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id)
);

-- ---------------------------------------------------------------- estoque
CREATE TABLE inventory_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL, name text NOT NULL,
  category inventory_category NOT NULL,
  unit text NOT NULL DEFAULT 'un',
  quantity_on_hand numeric(14,3) NOT NULL DEFAULT 0 CHECK (quantity_on_hand >= 0),
  quantity_reserved numeric(14,3) NOT NULL DEFAULT 0 CHECK (quantity_reserved >= 0),
  min_stock numeric(14,3) NOT NULL DEFAULT 0,
  lot text, expires_at date,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code)
  -- reserved pode exceder on_hand apenas sob política "alert" (overbooking consciente de estoque)
);

CREATE TABLE procedure_items (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  procedure_id uuid NOT NULL, inventory_item_id uuid NOT NULL,
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  critical boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, procedure_id, inventory_item_id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id),
  FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory_items(tenant_id, id)
);

CREATE TABLE therapy_protocols (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  procedure_id uuid NOT NULL,                   -- procedimento de infusão
  code text NOT NULL, name text NOT NULL,
  infusion_minutes int NOT NULL CHECK (infusion_minutes > 0),
  premedication_minutes int NOT NULL DEFAULT 0,
  observation_minutes int NOT NULL DEFAULT 0,
  requires_bed boolean NOT NULL DEFAULT false,  -- protocolos longos usam leito, não poltrona
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id)
);

CREATE TABLE protocol_items (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  protocol_id uuid NOT NULL, inventory_item_id uuid NOT NULL,
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  critical boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, protocol_id, inventory_item_id),
  FOREIGN KEY (tenant_id, protocol_id) REFERENCES therapy_protocols(tenant_id, id),
  FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory_items(tenant_id, id)
);

-- ---------------------------------------------------------------- grade de agenda
CREATE TABLE schedule_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  appointment_type appointment_type NOT NULL,
  professional_id uuid,
  specialty_id uuid,
  room_id uuid NOT NULL,
  equipment_id uuid,
  procedure_ids uuid[],                         -- NULL = todos do tipo/especialidade
  weekday smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),   -- ISO: 1=seg
  start_time time NOT NULL, end_time time NOT NULL CHECK (end_time > start_time),
  slot_minutes int NOT NULL CHECK (slot_minutes > 0),
  allow_bot boolean NOT NULL DEFAULT true,
  valid_from date NOT NULL DEFAULT '2000-01-01', valid_until date,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, specialty_id) REFERENCES specialties(tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id),
  FOREIGN KEY (tenant_id, equipment_id) REFERENCES equipments(tenant_id, id)
);

CREATE TABLE schedule_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  professional_id uuid, room_id uuid, equipment_id uuid,
  period tstzrange NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(professional_id, room_id, equipment_id) >= 1),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id),
  FOREIGN KEY (tenant_id, equipment_id) REFERENCES equipments(tenant_id, id)
);
CREATE INDEX ON schedule_blocks USING gist (tenant_id, period);

-- ---------------------------------------------------------------- agendamentos
CREATE TABLE appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  protocol text NOT NULL,
  type appointment_type NOT NULL,
  subtype appointment_subtype NOT NULL,
  status appointment_status NOT NULL DEFAULT 'agendado',
  patient_id uuid NOT NULL,
  procedure_id uuid NOT NULL,
  therapy_protocol_id uuid,
  specialty_id uuid,
  professional_id uuid,
  room_id uuid NOT NULL,
  equipment_id uuid,
  chair_id uuid,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  pharma_validation_status pharma_status NOT NULL DEFAULT 'nao_aplicavel',
  pharma_validated_by text, pharma_validated_at timestamptz,
  encaixe_reason text,
  cancel_reason text,
  source origin_channel NOT NULL,
  created_by text NOT NULL,
  confirmed_at timestamptz,
  cycle_number int,                             -- ciclo da quimioterapia
  notes text,
  inventory_alerts jsonb NOT NULL DEFAULT '[]',
  waitlist_id uuid,
  rescheduled_from uuid,                        -- agendamento original (reagendamento)
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, protocol),
  CHECK (end_at > start_at),
  CHECK (subtype <> 'encaixe' OR length(coalesce(encaixe_reason,'')) >= 5),
  CHECK (type <> 'medicacao' OR chair_id IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id),
  FOREIGN KEY (tenant_id, therapy_protocol_id) REFERENCES therapy_protocols(tenant_id, id),
  FOREIGN KEY (tenant_id, specialty_id) REFERENCES specialties(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id),
  FOREIGN KEY (tenant_id, equipment_id) REFERENCES equipments(tenant_id, id),
  FOREIGN KEY (tenant_id, chair_id) REFERENCES chairs(tenant_id, id),

  -- Anti-overbooking definitivo (última linha de defesa após os locks):
  -- encaixe não bloqueia a agenda do profissional, mas bloqueia sala/equipamento/poltrona.
  CONSTRAINT no_overlap_professional EXCLUDE USING gist
    (tenant_id WITH =, professional_id WITH =, tstzrange(start_at, end_at) WITH &&)
    WHERE (status IN ('agendado','confirmado','em_atendimento') AND subtype <> 'encaixe' AND professional_id IS NOT NULL),
  CONSTRAINT no_overlap_room EXCLUDE USING gist
    (tenant_id WITH =, room_id WITH =, tstzrange(start_at, end_at) WITH &&)
    WHERE (status IN ('agendado','confirmado','em_atendimento') AND chair_id IS NULL AND type <> 'consulta'),
  CONSTRAINT no_overlap_equipment EXCLUDE USING gist
    (tenant_id WITH =, equipment_id WITH =, tstzrange(start_at, end_at) WITH &&)
    WHERE (status IN ('agendado','confirmado','em_atendimento') AND equipment_id IS NOT NULL),
  CONSTRAINT no_overlap_chair EXCLUDE USING gist
    (tenant_id WITH =, chair_id WITH =, tstzrange(start_at, end_at) WITH &&)
    WHERE (status IN ('agendado','confirmado','em_atendimento') AND chair_id IS NOT NULL)
);
CREATE INDEX appointments_patient_idx ON appointments (tenant_id, patient_id, start_at);
CREATE INDEX appointments_day_idx ON appointments (tenant_id, start_at);
CREATE INDEX appointments_range_idx ON appointments USING gist (tenant_id, tstzrange(start_at, end_at));

-- ---------------------------------------------------------------- mapa cirúrgico
CREATE TABLE surgeries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  appointment_id uuid NOT NULL,
  anesthesia_type text,
  laterality text CHECK (laterality IN ('direita','esquerda','bilateral','nao_se_aplica')),
  estimated_room_minutes int NOT NULL,
  rpa_start timestamptz, rpa_end timestamptz,
  opme_required boolean NOT NULL DEFAULT false,
  map_status text NOT NULL DEFAULT 'previsto' CHECK (map_status IN ('previsto','confirmado','em_sala','rpa','finalizado','suspenso')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, appointment_id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);

CREATE TABLE surgery_team (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  surgery_id uuid NOT NULL, professional_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('cirurgiao','auxiliar','anestesista','instrumentador','enfermeiro')),
  PRIMARY KEY (tenant_id, surgery_id, professional_id),
  FOREIGN KEY (tenant_id, surgery_id) REFERENCES surgeries(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);

CREATE TABLE bed_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  bed_id uuid NOT NULL, appointment_id uuid NOT NULL,
  period tstzrange NOT NULL,
  status text NOT NULL DEFAULT 'reservado' CHECK (status IN ('reservado','ocupado','liberado')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, bed_id) REFERENCES beds(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  CONSTRAINT no_overlap_bed EXCLUDE USING gist (tenant_id WITH =, bed_id WITH =, period WITH &&)
    WHERE (status <> 'liberado')
);

-- ---------------------------------------------------------------- estoque: reservas e ledger
CREATE TABLE inventory_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  appointment_id uuid NOT NULL,
  inventory_item_id uuid NOT NULL,
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  critical boolean NOT NULL DEFAULT true,
  status reservation_status NOT NULL DEFAULT 'reservada',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory_items(tenant_id, id)
);
CREATE INDEX ON inventory_reservations (tenant_id, appointment_id);

CREATE TABLE inventory_movements (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  inventory_item_id uuid NOT NULL,
  type movement_type NOT NULL,
  quantity numeric(14,3) NOT NULL,
  appointment_id uuid,
  actor text NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory_items(tenant_id, id)
);

-- ---------------------------------------------------------------- financeiro por agendamento
CREATE TABLE financial_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  appointment_id uuid NOT NULL,
  patient_id uuid NOT NULL,
  insurer_id uuid, plan_id uuid,
  status financial_status NOT NULL,
  guide_number text,                            -- nº guia TISS
  authorization_number text,                    -- senha da operadora
  authorization_valid_until date,
  amount_expected numeric(12,2) NOT NULL DEFAULT 0,
  copay_amount numeric(12,2) NOT NULL DEFAULT 0,
  warnings jsonb NOT NULL DEFAULT '[]',
  billed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, appointment_id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id)
);
CREATE INDEX ON financial_records (tenant_id, status);

-- ---------------------------------------------------------------- fila de espera
CREATE TABLE waitlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  type appointment_type NOT NULL,
  procedure_id uuid, specialty_id uuid, professional_id uuid, insurer_id uuid,
  preferred_period text CHECK (preferred_period IN ('manha','tarde','qualquer')) DEFAULT 'qualquer',
  desired_from date, desired_until date,
  priority waitlist_priority NOT NULL DEFAULT 'normal',
  status waitlist_status NOT NULL DEFAULT 'aguardando',
  source origin_channel NOT NULL,
  notes text,
  notified_at timestamptz,
  appointment_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id),
  FOREIGN KEY (tenant_id, specialty_id) REFERENCES specialties(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX ON waitlist (tenant_id, status, priority, created_at);

-- ---------------------------------------------------------------- integração
CREATE TABLE idempotency_keys (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  key text NOT NULL,
  api_key_id uuid NOT NULL,
  method text NOT NULL, path text NOT NULL,
  request_hash text NOT NULL,
  state text NOT NULL DEFAULT 'processando' CHECK (state IN ('processando','concluido')),
  response_status int, response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE webhook_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  url text NOT NULL,
  secret text NOT NULL,
  events text[] NOT NULL DEFAULT '{*}',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE webhook_outbox (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  subscription_id uuid NOT NULL,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  status outbox_status NOT NULL DEFAULT 'pendente',
  attempts int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES webhook_subscriptions(tenant_id, id)
);
CREATE INDEX webhook_outbox_pending_idx ON webhook_outbox (next_attempt_at) WHERE status = 'pendente';

CREATE TABLE notification_log (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  appointment_id uuid NOT NULL,
  kind text NOT NULL,                           -- reminder_48h, reminder_24h...
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, appointment_id, kind)
);

-- ---------------------------------------------------------------- auditoria (append-only)
CREATE TABLE audit_logs (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  entity text NOT NULL,
  entity_id text NOT NULL,
  action text NOT NULL,
  old_status text, new_status text,
  reason text,
  origin origin_channel NOT NULL,
  actor_type text NOT NULL,                     -- api_key|user|sistema
  actor_id text, actor_name text,
  request_id text,
  ip text,
  diff jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON audit_logs (tenant_id, entity, entity_id, created_at);

CREATE FUNCTION audit_logs_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_logs é append-only'; END $$;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();

-- Prontuário gerado para cadastros mínimos (prefixo "PR-"; unicidade por tenant garantida pelo UNIQUE)
CREATE SEQUENCE patient_mrn_seq START 500000;
