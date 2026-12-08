-- =====================================================================================
-- 035 · SOS / emergência interna: acionamento por código (azul = parada cardiorrespiratória,
-- amarelo = time de resposta rápida, vermelho = incêndio, laranja = múltiplas vítimas,
-- cinza = violência), chegada do time, cronologia de intervenções (RCP, choque, adrenalina,
-- via aérea, retorno da circulação), encerramento com desfecho e debriefing; checagem
-- diária do carrinho de emergência (lacre, itens, desfibrilador).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS rapid_response_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                          -- SOS-AAAA-NNNNNN
  color text NOT NULL CHECK (color IN ('azul','amarelo','vermelho','laranja','cinza')),
  location text NOT NULL,
  patient_id uuid,
  appointment_id uuid,
  reason text NOT NULL,
  triggers text[] NOT NULL DEFAULT '{}',                       -- critérios do código amarelo
  called_at timestamptz NOT NULL DEFAULT now(),
  called_by text NOT NULL,
  arrived_at timestamptz,
  leader_id uuid,
  initial_rhythm text CHECK (initial_rhythm IN ('fv_tvsp','aesp','assistolia','nao_registrado')),
  outcome text CHECK (outcome IN ('rosc_sustentado','obito','estabilizado','transferido_uti','transferido_pa','controlado','evacuacao','falso_alarme')),
  ended_at timestamptz,
  ended_by text,
  debriefing text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK ((ended_at IS NULL) = (outcome IS NULL)),
  CHECK (arrived_at IS NULL OR arrived_at >= called_at),
  CHECK ((arrived_at IS NULL) = (leader_id IS NULL)),
  CHECK (color <> 'azul' OR ended_at IS NULL OR initial_rhythm IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, leader_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS rapid_response_calls_called_idx ON rapid_response_calls (tenant_id, called_at);
CREATE INDEX IF NOT EXISTS rapid_response_calls_open_idx ON rapid_response_calls (tenant_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS rapid_response_calls_patient_idx ON rapid_response_calls (patient_id) WHERE patient_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS rapid_response_calls_appt_idx ON rapid_response_calls (appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS rapid_response_calls_leader_idx ON rapid_response_calls (leader_id) WHERE leader_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS rapid_response_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  call_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('rcp_inicio','choque','adrenalina','amiodarona','via_aerea','acesso_venoso','rosc','rcp_fim','medicacao','outro')),
  occurred_at timestamptz NOT NULL,
  detail text,
  recorded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, call_id) REFERENCES rapid_response_calls(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS rapid_response_events_call_idx ON rapid_response_events (tenant_id, call_id, occurred_at);

CREATE TABLE IF NOT EXISTS crash_cart_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  cart text NOT NULL,                                          -- ex.: Carrinho da central de infusão
  seal_number text NOT NULL,
  items_ok boolean NOT NULL,
  defibrillator_ok boolean NOT NULL,
  expiry_ok boolean NOT NULL,
  issues text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  checked_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((items_ok AND defibrillator_ok AND expiry_ok) OR issues IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS crash_cart_checks_idx ON crash_cart_checks (tenant_id, cart, checked_at);

DO $$ BEGIN
  CREATE TRIGGER rapid_response_calls_touch BEFORE UPDATE ON rapid_response_calls FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['rapid_response_calls', 'rapid_response_events', 'crash_cart_checks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO ligasystem_app, ligasystem_worker', t);
  END LOOP;
END $$;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['rapid_response_calls', 'rapid_response_events', 'crash_cart_checks'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
