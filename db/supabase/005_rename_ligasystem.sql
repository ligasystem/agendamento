-- =====================================================================
-- LigaSystem — 005 (só Supabase): renomeia os papéis criados como onco_* em 2026-12-07.
-- Instalações novas já nascem com ligasystem_* (000_roles/002/003); aqui é no-op.
-- Grants e políticas acompanham o papel renomeado (o Postgres guarda por OID).
-- =====================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'onco_app')
     AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ligasystem_app') THEN
    ALTER ROLE onco_app RENAME TO ligasystem_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'onco_worker')
     AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ligasystem_worker') THEN
    ALTER ROLE onco_worker RENAME TO ligasystem_worker;
  END IF;
END $$;

-- Webhooks de demonstração (inativos) seguem a nova rota do mock
UPDATE webhook_subscriptions SET url = replace(url, '/webhooks/onco', '/webhooks/ligasystem')
 WHERE url LIKE '%/webhooks/onco';
