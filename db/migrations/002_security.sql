-- =====================================================================
-- LigaSystem — 002: Row-Level Security por tenant, grants, funções de apoio
-- =====================================================================

-- Tenant corrente da transação (definido pela API com SET LOCAL app.tenant_id)
CREATE FUNCTION current_tenant() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid
$$;

-- RLS em TODAS as tabelas com tenant_id. Sem FORCE: o owner (migrations/seed e a função
-- SECURITY DEFINER de autenticação) não é afetado, mas ligasystem_app sempre é.
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_name = c.table_name AND tb.table_schema = c.table_schema
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
                     USING (tenant_id = current_tenant())
                     WITH CHECK (tenant_id = current_tenant())$p$, t);
  END LOOP;
END $$;

-- Grants do papel da API (sem DELETE em nada; sem UPDATE em auditoria/ledger)
GRANT USAGE ON SCHEMA public TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO ligasystem_app;
REVOKE UPDATE ON audit_logs, inventory_movements FROM ligasystem_app;
REVOKE INSERT, UPDATE ON tenants FROM ligasystem_app;
GRANT DELETE ON idempotency_keys TO ligasystem_app;            -- liberar chave após rollback
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ligasystem_app;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO ligasystem_worker;
REVOKE UPDATE ON audit_logs FROM ligasystem_worker;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ligasystem_worker;
GRANT DELETE ON idempotency_keys TO ligasystem_worker;

-- Autenticação de API Key ANTES de conhecer o tenant (por isso SECURITY DEFINER).
-- Recebe prefixo + hash e devolve apenas tenant/papel. Nunca expõe outros dados.
CREATE FUNCTION auth_api_key(p_prefix text, p_hash text)
RETURNS TABLE (api_key_id uuid, tenant_id uuid, role api_role, key_name text,
               tenant_name text, tenant_timezone text, licenses jsonb, settings jsonb)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE api_keys k SET last_used_at = now()
  FROM tenants t
  WHERE k.key_prefix = p_prefix AND k.key_hash = p_hash AND k.active
    AND (k.expires_at IS NULL OR k.expires_at > now())
    AND t.id = k.tenant_id AND t.active
  RETURNING k.id, k.tenant_id, k.role, k.name, t.name, t.timezone, t.licenses, t.settings
$$;
REVOKE ALL ON FUNCTION auth_api_key(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_api_key(text, text) TO ligasystem_app;

-- Protocolo sequencial por tenant/ano (lock de linha garante unicidade sob concorrência)
CREATE FUNCTION next_protocol(p_prefix text DEFAULT 'ONC') RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v bigint; y text := to_char(now(), 'YYYY');
BEGIN
  INSERT INTO tenant_counters (tenant_id, name, value) VALUES (current_tenant(), 'protocol_' || y, 1)
  ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1
  RETURNING value INTO v;
  RETURN p_prefix || '-' || y || '-' || lpad(v::text, 6, '0');
END $$;

-- updated_at automático
CREATE FUNCTION touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE TRIGGER appointments_touch BEFORE UPDATE ON appointments FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER financial_touch BEFORE UPDATE ON financial_records FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER reservations_touch BEFORE UPDATE ON inventory_reservations FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
