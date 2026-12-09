-- Login pelo provedor do hospital: SSO OpenID Connect (ADR-062).
-- tenant_sso: emissor (issuer), client_id, segredo do cliente (cifrado com a chave de PII, ADR-058), domínios de e-mail
--   do hospital, ativo e exigir_sso (sem login por senha, exceto admin).
-- users.sso_subject: o "sub" do provedor, gravado no 1º login; depois o login só vale para o mesmo sub
--   (trocar o e-mail no provedor não dá acesso à conta de outra pessoa).
-- sso_logins: estado do login em andamento (state, nonce, PKCE), 10 minutos, consumido uma vez.
-- O login acontece antes de conhecer o hospital: funções SECURITY DEFINER pequenas, como em 009_users.

CREATE TABLE tenant_sso (
  tenant_id         uuid PRIMARY KEY REFERENCES tenants(id),
  issuer            text NOT NULL CHECK (issuer ~ '^https?://'),
  client_id         text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 300),
  client_secret_enc bytea,
  domains           text[] NOT NULL CHECK (cardinality(domains) BETWEEN 1 AND 10),
  enabled           boolean NOT NULL DEFAULT false,
  require_sso       boolean NOT NULL DEFAULT false,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        text
);
ALTER TABLE tenant_sso ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_sso USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
GRANT SELECT, INSERT, UPDATE ON tenant_sso TO ligasystem_app;

ALTER TABLE users ADD COLUMN sso_subject text;
CREATE UNIQUE INDEX users_sso_subject ON users (tenant_id, sso_subject) WHERE sso_subject IS NOT NULL;

CREATE TABLE sso_logins (
  state_hash    text PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  nonce         text NOT NULL,
  code_verifier text NOT NULL,
  redirect_uri  text NOT NULL,
  expires_at    timestamptz NOT NULL DEFAULT now() + interval '10 minutes'
);
ALTER TABLE sso_logins ENABLE ROW LEVEL SECURITY;
-- Nenhum papel lê ou grava direto: só as funções SECURITY DEFINER abaixo (dona da tabela, ignoram a RLS).
CREATE POLICY sem_acesso_direto ON sso_logins USING (false) WITH CHECK (false);

-- ------------------------------------------------------------------ funções antes do tenant
-- Hospital com SSO ativo para o domínio do e-mail.
CREATE FUNCTION auth_sso_discover(p_email text) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.tenant_id FROM tenant_sso s JOIN tenants t ON t.id = s.tenant_id
   WHERE s.enabled AND t.active AND lower(split_part(trim(p_email), '@', 2)) = ANY(s.domains)
   LIMIT 1
$$;

-- Configuração para falar com o provedor (o segredo sai decifrado só aqui, para a troca do código).
CREATE FUNCTION auth_sso_config(p_tenant uuid) RETURNS TABLE (issuer text, client_id text, client_secret text, domains text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.issuer, s.client_id, CASE WHEN s.client_secret_enc IS NULL THEN NULL ELSE private.pii_dec(s.client_secret_enc) END, s.domains
    FROM tenant_sso s JOIN tenants t ON t.id = s.tenant_id WHERE s.tenant_id = p_tenant AND s.enabled AND t.active
$$;

CREATE FUNCTION auth_sso_begin(p_tenant uuid, p_state_hash text, p_nonce text, p_verifier text, p_redirect text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DELETE FROM sso_logins WHERE expires_at < now();
  INSERT INTO sso_logins (state_hash, tenant_id, nonce, code_verifier, redirect_uri) VALUES (p_state_hash, p_tenant, p_nonce, p_verifier, p_redirect);
$$;

-- Consome o estado (uma vez só, dentro do prazo).
CREATE FUNCTION auth_sso_consume(p_state_hash text) RETURNS TABLE (tenant_id uuid, nonce text, code_verifier text, redirect_uri text)
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DELETE FROM sso_logins WHERE state_hash = p_state_hash AND expires_at > now()
  RETURNING tenant_id, nonce, code_verifier, redirect_uri
$$;

-- Usuário do hospital com esse e-mail. No 1º login grava o sub; depois exige o mesmo sub.
-- Devolve o id, ou null se não houver usuário ativo, ou se o sub não bater.
CREATE FUNCTION auth_sso_user(p_tenant uuid, p_email text, p_sub text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u record;
BEGIN
  SELECT id, sso_subject INTO u FROM users WHERE tenant_id = p_tenant AND email = lower(trim(p_email)) AND active FOR UPDATE;
  IF u.id IS NULL THEN RETURN NULL; END IF;
  IF u.sso_subject IS NULL THEN UPDATE users SET sso_subject = p_sub WHERE id = u.id;
  ELSIF u.sso_subject <> p_sub THEN RETURN NULL; END IF;
  RETURN u.id;
END $$;

-- Login por senha permitido? Não quando o hospital exige SSO (o admin continua podendo, para emergências).
CREATE FUNCTION auth_password_allowed(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT NOT EXISTS (SELECT 1 FROM users u JOIN tenant_sso s ON s.tenant_id = u.tenant_id
                      WHERE u.id = p_user AND s.enabled AND s.require_sso AND u.role <> 'admin')
$$;

-- Domínios já usados por outro hospital (o e-mail precisa apontar para um hospital só).
CREATE FUNCTION sso_dominios_de_outros(p_domains text[]) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(array_agg(DISTINCT d), '{}') FROM tenant_sso s, unnest(s.domains) d
   WHERE s.tenant_id IS DISTINCT FROM current_tenant() AND d = ANY(p_domains)
$$;

-- Sessão aberta pelo provedor: a pessoa já se autenticou lá, então não cai na troca obrigatória da senha provisória
-- (que ela talvez nunca use). A senha continua como está, para quando o SSO não for exigido.
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS via_sso boolean NOT NULL DEFAULT false;

CREATE FUNCTION auth_sso_login(p_user uuid, p_token_hash text, p_ip text, p_user_agent text, p_ttl_hours int) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE e timestamptz;
BEGIN
  e := auth_login_ok(p_user, p_token_hash, p_ip, p_user_agent, p_ttl_hours);
  UPDATE user_sessions SET via_sso = true WHERE token_hash = p_token_hash;
  RETURN e;
END $$;

CREATE OR REPLACE FUNCTION auth_session(p_token_hash text, p_idle_minutes int)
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
  RETURNING s.id, u.id, u.tenant_id, u.role, u.name, u.email, u.must_change_password AND NOT s.via_sso, t.name, t.timezone, t.licenses, t.settings;
END $$;

REVOKE ALL ON FUNCTION auth_sso_login(uuid, text, text, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_sso_login(uuid, text, text, text, int) TO ligasystem_app;

REVOKE ALL ON FUNCTION auth_sso_discover(text), auth_sso_config(uuid), auth_sso_begin(uuid, text, text, text, text),
                       auth_sso_consume(text), auth_sso_user(uuid, text, text), auth_password_allowed(uuid), sso_dominios_de_outros(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_sso_discover(text), auth_sso_config(uuid), auth_sso_begin(uuid, text, text, text, text),
                          auth_sso_consume(text), auth_sso_user(uuid, text, text), auth_password_allowed(uuid), sso_dominios_de_outros(text[]) TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON tenant_sso, sso_logins FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION auth_sso_discover(text), auth_sso_config(uuid), auth_sso_begin(uuid, text, text, text, text), auth_sso_consume(text), auth_sso_user(uuid, text, text), auth_password_allowed(uuid), sso_dominios_de_outros(text[]), auth_sso_login(uuid, text, text, text, int) FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- ------------------------------------------------------------------ troca da chave de PII inclui o segredo OIDC
CREATE OR REPLACE FUNCTION private.pii_rotacionar() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  antiga text := private.pii_key();
  nova text := encode(extensions.gen_random_bytes(32), 'base64');
  n int;
  sid uuid;
BEGIN
  LOCK TABLE public.patients_data IN SHARE ROW EXCLUSIVE MODE;
  UPDATE public.patients_data SET
    cpf_enc = extensions.pgp_sym_encrypt(extensions.pgp_sym_decrypt(cpf_enc, antiga), nova, 'cipher-algo=aes256, s2k-mode=1'),
    cpf_hash = encode(extensions.hmac(extensions.pgp_sym_decrypt(cpf_enc, antiga), 'busca:' || nova, 'sha256'), 'hex')
  WHERE cpf_enc IS NOT NULL;
  UPDATE public.patients_data SET
    phone_enc = extensions.pgp_sym_encrypt(extensions.pgp_sym_decrypt(phone_enc, antiga), nova, 'cipher-algo=aes256, s2k-mode=1'),
    phone_hash = encode(extensions.hmac(extensions.pgp_sym_decrypt(phone_enc, antiga), 'busca:' || nova, 'sha256'), 'hex')
  WHERE phone_enc IS NOT NULL;
  -- segredo do cliente OIDC de cada hospital (ADR-062) usa a mesma chave
  UPDATE public.tenant_sso SET
    client_secret_enc = extensions.pgp_sym_encrypt(extensions.pgp_sym_decrypt(client_secret_enc, antiga), nova, 'cipher-algo=aes256, s2k-mode=1')
  WHERE client_secret_enc IS NOT NULL;
  SELECT count(*) INTO n FROM public.patients_data;
  IF to_regclass('vault.secrets') IS NOT NULL THEN
    EXECUTE $q$SELECT id FROM vault.secrets WHERE name = 'ligasystem_pii_key'$q$ INTO sid;
    EXECUTE 'SELECT vault.update_secret($1, $2)' USING sid, nova;
  ELSE
    EXECUTE 'UPDATE private.pii_dev_key SET key = $1' USING nova;
  END IF;
  IF private.pii_key() IS DISTINCT FROM nova THEN
    RAISE EXCEPTION 'A chave nova não ficou gravada; nada foi alterado';
  END IF;
  INSERT INTO public.audit_logs (tenant_id, entity, entity_id, action, origin, actor_type, actor_name, diff)
  SELECT t.id, 'pii_key', 'ligasystem_pii_key', 'chave_trocada', 'sistema', 'sistema', session_user, jsonb_build_object('pacientes', n)
    FROM public.tenants t;
  RETURN jsonb_build_object('pacientes', n, 'trocada_em', now());
END $$;
REVOKE ALL ON FUNCTION private.pii_rotacionar() FROM PUBLIC;
