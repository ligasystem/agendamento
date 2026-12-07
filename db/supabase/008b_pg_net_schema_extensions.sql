-- LigaSystem — 008b (só Supabase, já aplicado em 2026-12-07): a primeira versão da 008 criou o pg_net
-- no schema public (lint 0014). pg_net não é relocável, então foi reinstalado em "extensions".
-- Instalações novas já usam a 008 corrigida; aqui é no-op se o pg_net já estiver em "extensions".
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
              WHERE e.extname = 'pg_net' AND n.nspname = 'public') THEN
    DROP EXTENSION pg_net;
    CREATE EXTENSION pg_net WITH SCHEMA extensions;
  END IF;
END $$;
