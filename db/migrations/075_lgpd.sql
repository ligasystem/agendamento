-- =====================================================================================
-- 075 · LGPD: pedidos do titular e consentimentos (ADR-086)
-- privacy_requests: pedido do titular (art. 18 da Lei 13.709/2018) com protocolo, prazo de 15 dias (art. 19, II),
--   conferência de identidade e resposta (atendido ou negado com fundamento).
-- patient_consents: consentimento por finalidade não essencial (registro e revogação, art. 8º §5º); vale o último.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS privacy_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  protocol         text NOT NULL,
  patient_id       uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('confirmacao','acesso','correcao','anonimizacao','eliminacao','portabilidade',
                                                 'compartilhamento','revogacao','oposicao','informacao')),
  channel          text NOT NULL CHECK (channel IN ('presencial','email','telefone','whatsapp','carta','site')),
  requester_name   text NOT NULL CHECK (length(requester_name) BETWEEN 3 AND 100),
  requester_role   text NOT NULL CHECK (requester_role IN ('titular','responsavel_legal','procurador')),
  identity_checked boolean NOT NULL DEFAULT false,
  identity_note    text CHECK (identity_note IS NULL OR length(identity_note) <= 200),
  details          text CHECK (details IS NULL OR length(details) <= 2000),
  received_on      date NOT NULL,
  due_on           date NOT NULL CHECK (due_on >= received_on),
  status           text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','atendido','negado')),
  response         text CHECK (response IS NULL OR length(response) <= 4000),
  legal_basis      text CHECK (legal_basis IS NULL OR length(legal_basis) <= 300),
  answered_by      text,
  answered_at      timestamptz,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, protocol),
  CHECK ((status = 'aberto') = (answered_at IS NULL)),
  CHECK (status = 'aberto' OR response IS NOT NULL),
  CHECK (status <> 'negado' OR legal_basis IS NOT NULL),
  CHECK (status <> 'atendido' OR identity_checked),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS privacy_requests_open_idx ON privacy_requests (tenant_id, due_on) WHERE status = 'aberto';
CREATE INDEX IF NOT EXISTS privacy_requests_patient_idx ON privacy_requests (tenant_id, patient_id);

CREATE TABLE IF NOT EXISTS patient_consents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  patient_id  uuid NOT NULL,
  purpose     text NOT NULL CHECK (purpose IN ('whatsapp_nao_essencial','pesquisa_satisfacao','pesquisa_clinica','uso_imagem','campanhas')),
  granted     boolean NOT NULL,
  channel     text NOT NULL CHECK (channel IN ('presencial','email','telefone','whatsapp','carta','site','termo_assinado')),
  note        text CHECK (note IS NULL OR length(note) <= 300),
  request_id  uuid REFERENCES privacy_requests(id),
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS patient_consents_idx ON patient_consents (tenant_id, patient_id, purpose, recorded_at DESC);

ALTER TABLE privacy_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE patient_consents ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON privacy_requests USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON patient_consents USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON privacy_requests TO ligasystem_app;
GRANT SELECT, INSERT ON patient_consents TO ligasystem_app;
GRANT SELECT ON patient_consents TO ligasystem_worker;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON privacy_requests, patient_consents FROM %I', r);
    END IF;
  END LOOP;
END $$;
