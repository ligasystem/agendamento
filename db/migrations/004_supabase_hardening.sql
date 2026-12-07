-- =====================================================================
-- LigaSystem — 004: hardening para Supabase (no-op no Postgres local)
-- O Supabase expõe o schema public via PostgREST para os papéis anon/authenticated
-- e concede privilégios por padrão. Os dados clínicos só podem ser acessados pela
-- API LigaSystem (ligasystem_app, com RLS por tenant). Por isso revogamos tudo desses papéis.
-- =====================================================================
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r);
      BEGIN
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r);
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE NOTICE 'default privileges de % não alterados (sem permissão)', r;
      END;
    END IF;
  END LOOP;
END $$;

-- Funções com search_path fixo (boa prática; evita sequestro de search_path)
ALTER FUNCTION current_tenant() SET search_path = public, pg_temp;
ALTER FUNCTION next_protocol(text) SET search_path = public, pg_temp;
ALTER FUNCTION touch_updated_at() SET search_path = public, pg_temp;
ALTER FUNCTION audit_logs_immutable() SET search_path = public, pg_temp;
ALTER FUNCTION slot_conflicts(appointment_type, uuid, uuid, uuid, uuid, timestamptz, timestamptz, uuid, boolean, uuid) SET search_path = public, pg_temp;
ALTER FUNCTION free_bed(bed_kind, timestamptz, int) SET search_path = public, pg_temp;
