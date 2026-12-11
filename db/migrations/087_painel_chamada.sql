-- =====================================================================================
-- 087 · Painel de chamada (ADR-099)
-- Na chegada do paciente a recepção gera a senha do dia (N012; P013 para atendimento prioritário: Lei 10.048/2000 e
-- Estatuto da Pessoa Idosa, com prioridade especial aos maiores de 80 anos). A sala chama o próximo (prioridade, depois
-- o horário marcado) e a TV da recepção (link com token, sem login, sem script) mostra a senha, a sala e, se o painel
-- permitir, o primeiro nome e a inicial do sobrenome. Mede a espera da chegada à primeira chamada.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS call_panels (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  name        text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  room_ids    uuid[] NOT NULL DEFAULT '{}',          -- vazio: todas as salas
  show_name   boolean NOT NULL DEFAULT false,         -- primeiro nome + inicial do sobrenome; senão só a senha
  token_hash  text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz,
  revoked_by  text,
  UNIQUE (tenant_id, id),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);

CREATE TABLE IF NOT EXISTS queue_tickets (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  day              date NOT NULL,
  seq              int  NOT NULL CHECK (seq BETWEEN 1 AND 9999),
  code             text NOT NULL CHECK (code ~ '^[NP]\d{3,4}$'),
  appointment_id   uuid NOT NULL,
  patient_id       uuid NOT NULL,
  room_id          uuid NOT NULL,
  priority         smallint NOT NULL DEFAULT 0 CHECK (priority BETWEEN 0 AND 2),
  priority_reason  text CHECK (priority_reason IN ('idoso_80','idoso_60','gestante','lactante','crianca_colo','deficiencia','obesidade')),
  status           text NOT NULL DEFAULT 'aguardando' CHECK (status IN ('aguardando','chamado','em_atendimento','ausente','cancelado')),
  arrived_at       timestamptz NOT NULL DEFAULT now(),
  checked_in_by    text NOT NULL,
  first_called_at  timestamptz,
  called_at        timestamptz,
  called_by        text,
  called_room_id   uuid,
  call_count       int NOT NULL DEFAULT 0,
  served_at        timestamptz,
  cancelled_at     timestamptz,
  cancelled_by     text,
  cancel_reason    text,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, day, seq),
  CHECK ((priority = 0) = (priority_reason IS NULL)),
  CHECK ((status = 'cancelado') = (cancelled_at IS NOT NULL)),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL)),
  CHECK (status NOT IN ('chamado','ausente') OR first_called_at IS NOT NULL),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, id),
  FOREIGN KEY (tenant_id, called_room_id) REFERENCES rooms(tenant_id, id)
);
-- uma senha ativa por agendamento
CREATE UNIQUE INDEX IF NOT EXISTS queue_tickets_um_por_agendamento_idx ON queue_tickets (tenant_id, appointment_id) WHERE status <> 'cancelado';
CREATE INDEX IF NOT EXISTS queue_tickets_dia_idx ON queue_tickets (tenant_id, day, status);
CREATE INDEX IF NOT EXISTS queue_tickets_chamada_idx ON queue_tickets (tenant_id, day, called_at DESC) WHERE called_at IS NOT NULL;

-- a TV abre o painel pelo token do link, sem login: do hash do token ao painel e ao hospital
CREATE OR REPLACE FUNCTION call_panel_lookup(p_token_hash text)
RETURNS TABLE (panel_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT c.id, c.tenant_id FROM call_panels c JOIN tenants t ON t.id = c.tenant_id AND t.active
   WHERE c.token_hash = p_token_hash AND c.revoked_at IS NULL
$$;
REVOKE ALL ON FUNCTION call_panel_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION call_panel_lookup(text) TO ligasystem_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['call_panels','queue_tickets'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    BEGIN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO ligasystem_app', t);
  END LOOP;
END $$;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON call_panels, queue_tickets FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION call_panel_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
