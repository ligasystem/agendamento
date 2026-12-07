-- =====================================================================
-- LigaSystem — 009: usuários (login por e-mail e senha) e sessões
-- - A senha é guardada só como hash scrypt (calculado na API, nunca em SQL).
-- - O token de sessão é guardado só como SHA-256.
-- - O login acontece ANTES de conhecer o tenant: funções SECURITY DEFINER pequenas,
--   que só fazem o necessário (mesmo padrão de auth_api_key).
-- - Chaves de API continuam existindo para integrações (agente do WhatsApp).
-- =====================================================================

CREATE TABLE users (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id),
  name                 text NOT NULL CHECK (length(trim(name)) >= 3),
  email                text NOT NULL CHECK (email = lower(trim(email)) AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  role                 api_role NOT NULL CHECK (role <> 'api_bot_whatsapp'),
  password_hash        text NOT NULL,
  must_change_password boolean NOT NULL DEFAULT true,
  active               boolean NOT NULL DEFAULT true,
  failed_attempts      int NOT NULL DEFAULT 0,
  locked_until         timestamptz,
  last_login_at        timestamptz,
  password_changed_at  timestamptz,
  created_by           text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
-- E-mail é o login: único no sistema todo (o login não sabe de qual hospital a pessoa é).
CREATE UNIQUE INDEX users_email_key ON users (email);

CREATE TABLE user_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  user_id      uuid NOT NULL,
  token_hash   text NOT NULL UNIQUE,                 -- sha256 hex do token
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  ip           text,
  user_agent   text,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX user_sessions_user_idx ON user_sessions (tenant_id, user_id) WHERE revoked_at IS NULL;

-- RLS como nas demais tabelas
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON users USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
CREATE POLICY tenant_isolation ON user_sessions USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());

GRANT SELECT, INSERT, UPDATE ON users, user_sessions TO ligasystem_app, ligasystem_worker;
GRANT DELETE ON user_sessions TO ligasystem_worker;           -- limpeza de sessões vencidas

-- ------------------------------------------------------------------ funções de login (antes do tenant)
-- 1) Busca o usuário pelo e-mail: devolve só o necessário para conferir a senha.
CREATE FUNCTION auth_user_lookup(p_email text)
RETURNS TABLE (user_id uuid, tenant_id uuid, password_hash text, active boolean, locked_until timestamptz, tenant_active boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.tenant_id, u.password_hash, u.active, u.locked_until, t.active
    FROM users u JOIN tenants t ON t.id = u.tenant_id
   WHERE u.email = lower(trim(p_email))
$$;

-- 2) Senha errada: conta a tentativa; na 5ª seguida bloqueia por 15 minutos.
CREATE FUNCTION auth_login_failed(p_user uuid) RETURNS timestamptz
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE users SET
    failed_attempts = CASE WHEN failed_attempts + 1 >= 5 THEN 0 ELSE failed_attempts + 1 END,
    locked_until    = CASE WHEN failed_attempts + 1 >= 5 THEN now() + interval '15 minutes' ELSE locked_until END
  WHERE id = p_user
  RETURNING locked_until
$$;

-- 3) Senha certa: zera tentativas e abre a sessão (o token chega já em hash).
CREATE FUNCTION auth_login_ok(p_user uuid, p_token_hash text, p_ip text, p_user_agent text, p_ttl_hours int)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_tenant uuid; v_exp timestamptz := now() + make_interval(hours => p_ttl_hours);
BEGIN
  UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = now()
   WHERE id = p_user AND active RETURNING tenant_id INTO v_tenant;
  IF v_tenant IS NULL THEN RAISE EXCEPTION 'usuário inativo'; END IF;
  INSERT INTO user_sessions (tenant_id, user_id, token_hash, expires_at, ip, user_agent)
  VALUES (v_tenant, p_user, p_token_hash, v_exp, p_ip, left(p_user_agent, 300));
  RETURN v_exp;
END $$;

-- 4) Valida a sessão a cada requisição. Expira por inatividade (p_idle_minutes) ou no prazo final.
--    Atualiza last_seen_at no máximo uma vez por minuto (evita escrita a cada clique).
CREATE FUNCTION auth_session(p_token_hash text, p_idle_minutes int)
RETURNS TABLE (session_id uuid, user_id uuid, tenant_id uuid, role api_role, user_name text, email text,
               must_change_password boolean, tenant_name text, tenant_timezone text, licenses jsonb, settings jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  RETURN QUERY
  UPDATE user_sessions s SET last_seen_at = CASE WHEN s.last_seen_at < now() - interval '1 minute' THEN now() ELSE s.last_seen_at END
    FROM users u, tenants t
   WHERE s.token_hash = p_token_hash AND s.revoked_at IS NULL AND s.expires_at > now()
     AND s.last_seen_at > now() - make_interval(mins => p_idle_minutes)
     AND u.id = s.user_id AND u.active AND t.id = s.tenant_id AND t.active
  RETURNING s.id, u.id, u.tenant_id, u.role, u.name, u.email, u.must_change_password, t.name, t.timezone, t.licenses, t.settings;
END $$;

REVOKE ALL ON FUNCTION auth_user_lookup(text), auth_login_failed(uuid), auth_login_ok(uuid, text, text, text, int),
                       auth_session(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_user_lookup(text), auth_login_failed(uuid), auth_login_ok(uuid, text, text, text, int),
                          auth_session(text, int) TO ligasystem_app;

-- No Supabase: nada disso exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON users, user_sessions FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION auth_user_lookup(text), auth_login_failed(uuid), auth_login_ok(uuid, text, text, text, int), auth_session(text, int) FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- Limpeza periódica (pg_cron no Supabase / worker local): também apaga sessões encerradas há mais de 30 dias.
CREATE OR REPLACE FUNCTION worker_housekeeping() RETURNS void
LANGUAGE sql SET search_path = public, pg_temp AS $$
  DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours';
  DELETE FROM user_sessions WHERE coalesce(revoked_at, expires_at) < now() - interval '30 days';
$$;
