-- =====================================================================================
-- 077 · Escala de plantão (ADR-088)
-- Setores e turnos da escala, cobertura mínima por setor/turno/categoria profissional, plantões (com início e fim
-- gravados: mudar o turno depois não mexe no que já foi escalado), confirmação (realizado ou falta) e o fechamento
-- do mês por profissional, que lança o título em contas a pagar como os honorários (ADR-080).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS duty_sectors (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  name       text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  active     boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS duty_sectors_name_uq ON duty_sectors (tenant_id, lower(name));

CREATE TABLE IF NOT EXISTS duty_shift_types (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          text NOT NULL CHECK (length(name) BETWEEN 2 AND 40),
  start_time    time NOT NULL,
  hours         numeric(4,2) NOT NULL CHECK (hours > 0 AND hours <= 24),
  default_value numeric(12,2) NOT NULL DEFAULT 0 CHECK (default_value >= 0),
  active        boolean NOT NULL DEFAULT true,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS duty_shift_types_name_uq ON duty_shift_types (tenant_id, lower(name));

CREATE TABLE IF NOT EXISTS duty_requirements (
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  sector_id     uuid NOT NULL,
  shift_type_id uuid NOT NULL,
  kind          text NOT NULL CHECK (kind ~ '^[a-z_]{3,30}$'),
  min_count     integer NOT NULL CHECK (min_count BETWEEN 1 AND 50),
  updated_by    text NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, sector_id, shift_type_id, kind),
  FOREIGN KEY (tenant_id, sector_id) REFERENCES duty_sectors(tenant_id, id),
  FOREIGN KEY (tenant_id, shift_type_id) REFERENCES duty_shift_types(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS duty_closings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  professional_id uuid NOT NULL,
  competence     text NOT NULL CHECK (competence ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  total          numeric(12,2) NOT NULL CHECK (total > 0),
  shift_count    integer NOT NULL CHECK (shift_count > 0),
  hours          numeric(8,2) NOT NULL,
  due_date       date NOT NULL,
  payable_id     uuid NOT NULL,
  status         text NOT NULL DEFAULT 'fechado' CHECK (status IN ('fechado','cancelado')),
  cancel_reason  text,
  canceled_by    text,
  canceled_at    timestamptz,
  created_by     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status = 'fechado' OR (canceled_at IS NOT NULL AND cancel_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS duty_closings_uq ON duty_closings (tenant_id, professional_id, competence) WHERE status = 'fechado';

CREATE TABLE IF NOT EXISTS duty_shifts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  sector_id       uuid NOT NULL,
  shift_type_id   uuid NOT NULL,
  professional_id uuid NOT NULL,
  duty_date       date NOT NULL,
  starts_at       timestamptz NOT NULL,
  ends_at         timestamptz NOT NULL,
  status          text NOT NULL DEFAULT 'escalado' CHECK (status IN ('escalado','realizado','falta','cancelado')),
  value           numeric(12,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  note            text CHECK (note IS NULL OR length(note) <= 300),
  status_reason   text CHECK (status_reason IS NULL OR length(status_reason) <= 300),
  confirmed_by    text,
  confirmed_at    timestamptz,
  closing_id      uuid,
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (ends_at > starts_at AND ends_at <= starts_at + interval '24 hours'),
  CHECK (status NOT IN ('falta','cancelado') OR status_reason IS NOT NULL),
  CHECK (closing_id IS NULL OR status = 'realizado'),
  FOREIGN KEY (tenant_id, sector_id) REFERENCES duty_sectors(tenant_id, id),
  FOREIGN KEY (tenant_id, shift_type_id) REFERENCES duty_shift_types(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, closing_id) REFERENCES duty_closings(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS duty_shifts_prof_idx ON duty_shifts (tenant_id, professional_id, starts_at) WHERE status <> 'cancelado';
CREATE INDEX IF NOT EXISTS duty_shifts_date_idx ON duty_shifts (tenant_id, duty_date, sector_id);
CREATE UNIQUE INDEX IF NOT EXISTS duty_shifts_uq ON duty_shifts (tenant_id, professional_id, sector_id, shift_type_id, duty_date) WHERE status <> 'cancelado';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['duty_sectors', 'duty_shift_types', 'duty_requirements', 'duty_closings', 'duty_shifts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    BEGIN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO ligasystem_app', t);
  END LOOP;
END $$;
GRANT DELETE ON duty_requirements TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON duty_sectors, duty_shift_types, duty_requirements, duty_closings, duty_shifts FROM %I', r);
    END IF;
  END LOOP;
END $$;
