-- Papéis da aplicação no Supabase (executado como postgres, antes das migrations).
-- SEM senha: ninguém autentica até o administrador definir as senhas no SQL Editor:
--   ALTER ROLE onco_app PASSWORD '...'; ALTER ROLE onco_worker PASSWORD '...';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='onco_app') THEN CREATE ROLE onco_app LOGIN NOBYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='onco_worker') THEN CREATE ROLE onco_worker LOGIN BYPASSRLS; END IF;
END $$;
