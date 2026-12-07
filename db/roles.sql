-- Papéis do cluster (executar uma vez, como superusuário).
-- onco_owner : dono do schema, roda as migrations
-- onco_app   : usado pela API. SEM BYPASSRLS, então a RLS por tenant é sempre aplicada
-- onco_worker: worker de webhooks/lembretes (atravessa tenants), com BYPASSRLS
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='onco_owner') THEN CREATE ROLE onco_owner LOGIN PASSWORD 'onco'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='onco_app') THEN CREATE ROLE onco_app LOGIN PASSWORD 'onco_app' NOBYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='onco_worker') THEN CREATE ROLE onco_worker LOGIN PASSWORD 'onco_worker' BYPASSRLS; END IF;
END $$;
-- Permite ao owner recriar o banco em dev (DROP DATABASE ... WITH (FORCE))
GRANT pg_signal_backend TO onco_owner;
ALTER ROLE onco_owner CREATEDB;
