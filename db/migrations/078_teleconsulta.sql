-- =====================================================================================
-- 078 · Teleconsulta (ADR-089)
-- Uma consulta agendada vira teleconsulta: sala de vídeo com nome imprevisível (Jitsi por padrão, gratuito) e link do
-- paciente com token (só o hash fica no banco). Antes de entrar, o paciente aceita o termo (Resolução CFM 2.314/2022):
-- o aceite fica registrado com a versão e o hash do texto, data, IP e navegador. O link público não tem login: a
-- função telehealth_lookup (SECURITY DEFINER) só devolve o hospital e a sessão do token, e o resto roda com RLS.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS tenant_telehealth (
  tenant_id       uuid PRIMARY KEY REFERENCES tenants(id),
  base_url        text NOT NULL DEFAULT 'https://meet.jit.si' CHECK (base_url ~ '^https://[a-z0-9.-]+(:\d{2,5})?(/[A-Za-z0-9._~-]+)*$'),
  consent_text    text NOT NULL CHECK (length(consent_text) BETWEEN 50 AND 4000),
  consent_version integer NOT NULL DEFAULT 1 CHECK (consent_version > 0),
  updated_by      text NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS telehealth_sessions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  appointment_id    uuid NOT NULL,
  room_name         text NOT NULL UNIQUE CHECK (room_name ~ '^ls-[a-f0-9]{24}$'),
  base_url          text NOT NULL,
  token_hash        text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  status            text NOT NULL DEFAULT 'agendada' CHECK (status IN ('agendada','em_andamento','encerrada','cancelada')),
  consent_version   integer,
  consent_sha256    text,
  consent_name      text CHECK (consent_name IS NULL OR length(consent_name) BETWEEN 3 AND 100),
  consented_at      timestamptz,
  consent_ip        text,
  consent_ua        text CHECK (consent_ua IS NULL OR length(consent_ua) <= 300),
  patient_joined_at timestamptz,
  doctor_joined_at  timestamptz,
  ended_at          timestamptz,
  ended_by          text,
  completed         boolean,
  end_note          text CHECK (end_note IS NULL OR length(end_note) <= 500),
  cancel_reason     text CHECK (cancel_reason IS NULL OR length(cancel_reason) BETWEEN 5 AND 300),
  link_sent_at      timestamptz,
  created_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((consented_at IS NULL) = (consent_version IS NULL) AND (consented_at IS NULL) = (consent_sha256 IS NULL)),
  CHECK (patient_joined_at IS NULL OR consented_at IS NOT NULL),
  CHECK (status <> 'encerrada' OR (ended_at IS NOT NULL AND completed IS NOT NULL)),
  CHECK (status <> 'cancelada' OR cancel_reason IS NOT NULL),
  CHECK (completed IS NOT TRUE OR consented_at IS NOT NULL),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS telehealth_sessions_appt_uq ON telehealth_sessions (tenant_id, appointment_id) WHERE status <> 'cancelada';

-- Link público do paciente: do hash do token ao hospital e à sessão (só isso; o resto roda com RLS)
CREATE OR REPLACE FUNCTION telehealth_lookup(p_hash text)
RETURNS TABLE (session_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.id, s.tenant_id FROM telehealth_sessions s JOIN tenants t ON t.id = s.tenant_id AND t.active WHERE s.token_hash = p_hash
$$;
REVOKE ALL ON FUNCTION telehealth_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telehealth_lookup(text) TO ligasystem_app;

ALTER TABLE tenant_telehealth ENABLE ROW LEVEL SECURITY;
ALTER TABLE telehealth_sessions ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON tenant_telehealth USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON telehealth_sessions USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON tenant_telehealth, telehealth_sessions TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON tenant_telehealth, telehealth_sessions FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION telehealth_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
