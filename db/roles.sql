-- Papéis do cluster (executar uma vez, como superusuário).
-- ligasystem_owner : dono do schema, roda as migrations
-- ligasystem_app   : usado pela API. SEM BYPASSRLS, então a RLS por tenant é sempre aplicada
-- ligasystem_worker: worker de webhooks/lembretes (atravessa tenants), com BYPASSRLS
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ligasystem_owner') THEN CREATE ROLE ligasystem_owner LOGIN PASSWORD 'ligasystem'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ligasystem_app') THEN CREATE ROLE ligasystem_app LOGIN PASSWORD 'ligasystem_app' NOBYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='ligasystem_worker') THEN CREATE ROLE ligasystem_worker LOGIN PASSWORD 'ligasystem_worker' BYPASSRLS; END IF;
END $$;
-- Permite ao owner recriar o banco em dev (DROP DATABASE ... WITH (FORCE))
GRANT pg_signal_backend TO ligasystem_owner;
ALTER ROLE ligasystem_owner CREATEDB;
