-- =====================================================================================
-- 022 · Segurança do paciente (RDC 36/2013): notificação de incidentes e eventos adversos,
-- análise pelo núcleo de segurança (admin), plano de ação e prazo de notificação à ANVISA
-- (Notivisa) para evento grave ou óbito. Notificação não punitiva: quem notificou só
-- aparece para o admin.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS safety_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                       -- EV-AAAA-000001
  occurred_at timestamptz NOT NULL,
  location text NOT NULL,                                   -- setor / local
  patient_id uuid, appointment_id uuid,
  category text NOT NULL CHECK (category IN ('medicacao','quimioterapia','extravasamento','queda','lesao_pressao','identificacao',
                                             'cirurgia','infeccao','transfusao','equipamento','dieta','comunicacao','outro')),
  kind text NOT NULL CHECK (kind IN ('quase_erro','incidente_sem_dano','evento_adverso')),
  harm text CHECK (harm IN ('leve','moderado','grave','obito')),
  description text NOT NULL,
  immediate_action text,
  status text NOT NULL DEFAULT 'notificado' CHECK (status IN ('notificado','em_analise','concluido','descartado')),
  reported_by text NOT NULL, reported_at timestamptz NOT NULL DEFAULT now(),
  -- análise (admin)
  root_cause text, contributing_factors jsonb NOT NULL DEFAULT '[]',
  patient_informed boolean, analysis_by text, analysis_at timestamptz,
  notivisa_due date,                                        -- prazo de notificação à ANVISA
  notivisa_protocol text, notivisa_at timestamptz,
  closed_by text, closed_at timestamptz, close_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK ((kind = 'evento_adverso') = (harm IS NOT NULL)),
  CHECK (status <> 'concluido' OR (root_cause IS NOT NULL AND closed_at IS NOT NULL)),
  CHECK (status <> 'descartado' OR (close_reason IS NOT NULL AND closed_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS safety_events_status_idx ON safety_events (tenant_id, status);
CREATE INDEX IF NOT EXISTS safety_events_occurred_idx ON safety_events (tenant_id, occurred_at);
CREATE INDEX IF NOT EXISTS safety_events_patient_idx ON safety_events (patient_id) WHERE patient_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS safety_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  event_id uuid NOT NULL,
  description text NOT NULL,
  responsible text NOT NULL,
  due_date date NOT NULL,
  status text NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','concluida','cancelada')),
  result text, done_by text, done_at timestamptz,
  created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status = 'pendente' OR (result IS NOT NULL AND done_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, event_id) REFERENCES safety_events(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS safety_actions_event_idx ON safety_actions (event_id);
CREATE INDEX IF NOT EXISTS safety_actions_open_idx ON safety_actions (tenant_id, due_date) WHERE status = 'pendente';

DO $$ BEGIN
  CREATE TRIGGER safety_events_touch BEFORE UPDATE ON safety_events FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER safety_actions_touch BEFORE UPDATE ON safety_actions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE safety_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE safety_actions ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON safety_events USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON safety_actions USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON safety_events, safety_actions TO ligasystem_app, ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['safety_events', 'safety_actions'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
