-- Papéis da aplicação no Supabase (executado como postgres, antes das migrations).
-- SEM senha: ninguém autentica até o administrador definir as senhas no SQL Editor:
--   ALTER ROLE ligasystem_app PASSWORD '...'; ALTER ROLE ligasystem_worker PASSWORD '...';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ligasystem_app') THEN CREATE ROLE ligasystem_app LOGIN NOBYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ligasystem_worker') THEN CREATE ROLE ligasystem_worker LOGIN BYPASSRLS; END IF;
END $$;
