-- =====================================================================================
-- 079 · Portal do paciente (ADR-090)
-- Sem senha: a recepção (ou o agente do WhatsApp) gera um link pessoal, que vale 7 dias e só abre depois de conferir a
-- data de nascimento (5 erros bloqueiam o link). A conferência abre uma sessão curta (cookie HttpOnly). Só os hashes do
-- link e da sessão ficam no banco. As funções de busca (SECURITY DEFINER) só devolvem os ids; o resto roda com RLS.
-- Um link ativo por paciente: gerar outro revoga o anterior.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS portal_links (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  patient_id      uuid NOT NULL,
  token_hash      text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at      timestamptz NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  blocked_at      timestamptz,
  revoked_at      timestamptz,
  revoked_by      text,
  verified_at     timestamptz,
  last_access_at  timestamptz,
  access_count    integer NOT NULL DEFAULT 0,
  sent_at         timestamptz,
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (expires_at > created_at),
  CHECK ((failed_attempts < 5) OR blocked_at IS NOT NULL),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS portal_links_patient_idx ON portal_links (tenant_id, patient_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS portal_links_ativo_uq ON portal_links (tenant_id, patient_id) WHERE revoked_at IS NULL AND blocked_at IS NULL;

CREATE TABLE IF NOT EXISTS portal_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  link_id      uuid NOT NULL,
  session_hash text NOT NULL UNIQUE CHECK (session_hash ~ '^[a-f0-9]{64}$'),
  expires_at   timestamptz NOT NULL,
  ended_at     timestamptz,
  ip           text,
  user_agent   text CHECK (user_agent IS NULL OR length(user_agent) <= 300),
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, link_id) REFERENCES portal_links(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS portal_sessions_link_idx ON portal_sessions (tenant_id, link_id);

-- Do hash do link ao hospital (só ids; validade, bloqueio e revogação o serviço confere sob RLS)
CREATE OR REPLACE FUNCTION portal_link_lookup(p_hash text)
RETURNS TABLE (link_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l.id, l.tenant_id FROM portal_links l JOIN tenants t ON t.id = l.tenant_id AND t.active WHERE l.token_hash = p_hash
$$;
-- Do hash da sessão ao hospital, só para sessão aberta e dentro da validade
CREATE OR REPLACE FUNCTION portal_session_lookup(p_hash text)
RETURNS TABLE (session_id uuid, link_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.id, s.link_id, s.tenant_id FROM portal_sessions s JOIN tenants t ON t.id = s.tenant_id AND t.active
   WHERE s.session_hash = p_hash AND s.ended_at IS NULL AND s.expires_at > now()
$$;
REVOKE ALL ON FUNCTION portal_link_lookup(text), portal_session_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION portal_link_lookup(text), portal_session_lookup(text) TO ligasystem_app;

ALTER TABLE portal_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE portal_sessions ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON portal_links USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON portal_sessions USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON portal_links, portal_sessions TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON portal_links, portal_sessions FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION portal_link_lookup(text), portal_session_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
