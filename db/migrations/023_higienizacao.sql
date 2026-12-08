-- =====================================================================================
-- 023 · Higienização: limpeza terminal (na alta do leito ou pedida para leito/sala) e
-- concorrente (rotina diária dos leitos ocupados), com checklist ao concluir.
-- Leito com limpeza terminal aberta fica bloqueado para nova internação.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS cleaning_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  bed_id uuid, room_id uuid,
  kind text NOT NULL CHECK (kind IN ('terminal','concorrente')),
  origin text NOT NULL CHECK (origin IN ('alta','rotina','manual')),
  bed_reservation_id uuid,                                 -- a internação que gerou a terminal (alta)
  isolation boolean NOT NULL DEFAULT false,                -- paciente em precaução/isolamento
  status text NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','em_andamento','concluida','cancelada')),
  requested_by text NOT NULL, requested_at timestamptz NOT NULL DEFAULT now(),
  started_by text, started_at timestamptz,
  finished_by text, finished_at timestamptz,
  checklist jsonb NOT NULL DEFAULT '[]',
  notes text, cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((bed_id IS NULL) <> (room_id IS NULL)),
  CHECK (status NOT IN ('em_andamento','concluida') OR started_at IS NOT NULL),
  CHECK (status <> 'concluida' OR finished_at IS NOT NULL),
  CHECK (status <> 'cancelada' OR cancel_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, bed_id) REFERENCES beds(tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id)
);
-- uma limpeza aberta por leito/sala e tipo
CREATE UNIQUE INDEX IF NOT EXISTS cleaning_open_bed_uq ON cleaning_tasks (tenant_id, bed_id, kind)
  WHERE bed_id IS NOT NULL AND status IN ('pendente','em_andamento');
CREATE UNIQUE INDEX IF NOT EXISTS cleaning_open_room_uq ON cleaning_tasks (tenant_id, room_id, kind)
  WHERE room_id IS NOT NULL AND status IN ('pendente','em_andamento');
CREATE INDEX IF NOT EXISTS cleaning_status_idx ON cleaning_tasks (tenant_id, status);
CREATE INDEX IF NOT EXISTS cleaning_requested_idx ON cleaning_tasks (tenant_id, requested_at);

DO $$ BEGIN
  CREATE TRIGGER cleaning_tasks_touch BEFORE UPDATE ON cleaning_tasks FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE cleaning_tasks ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON cleaning_tasks USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON cleaning_tasks TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON cleaning_tasks FROM %I', r);
    END IF;
  END LOOP;
END $$;
