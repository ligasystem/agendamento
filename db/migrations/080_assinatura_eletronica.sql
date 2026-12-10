-- =====================================================================================
-- 080 · Assinatura eletrônica de documentos pelo paciente (ADR-091)
-- Modelos por hospital (texto com campos {{...}}, versão sobe ao editar). A solicitação congela o texto já preenchido e
-- o SHA-256 dele; o paciente assina pelo link (confere a data de nascimento) ou pelo portal. Evidências: nome digitado,
-- vínculo (titular ou responsável), data, IP, navegador e o hash da assinatura (texto + assinante + momento).
-- Só o hash do token do link fica no banco; a busca do link é SECURITY DEFINER e devolve só ids.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS signature_templates (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  title      text NOT NULL CHECK (length(title) BETWEEN 3 AND 120),
  category   text NOT NULL CHECK (category IN ('consentimento_procedimento','contrato_particular','termo_responsabilidade','autorizacao','outro')),
  body       text NOT NULL CHECK (length(body) BETWEEN 50 AND 20000),
  version    integer NOT NULL DEFAULT 1 CHECK (version > 0),
  active     boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  updated_at timestamptz,
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS signature_templates_title_uq ON signature_templates (tenant_id, lower(title));

CREATE TABLE IF NOT EXISTS signature_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  code             text NOT NULL CHECK (code ~ '^ASS-\d{4}-\d{6}$'),
  patient_id       uuid NOT NULL,
  appointment_id   uuid,
  template_id      uuid NOT NULL,
  template_version integer NOT NULL,
  title            text NOT NULL,
  body             text NOT NULL,
  body_sha256      text NOT NULL CHECK (body_sha256 ~ '^[a-f0-9]{64}$'),
  token_hash       text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  status           text NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente','assinado','recusado','cancelado')),
  expires_at       timestamptz NOT NULL,
  failed_attempts  integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  blocked_at       timestamptz,
  sent_at          timestamptz,
  viewed_at        timestamptz,
  signed_at        timestamptz,
  signer_name      text CHECK (signer_name IS NULL OR length(signer_name) BETWEEN 3 AND 100),
  signer_role      text CHECK (signer_role IS NULL OR signer_role IN ('titular','responsavel_legal')),
  signer_channel   text CHECK (signer_channel IS NULL OR signer_channel IN ('link','portal')),
  signer_ip        text,
  signer_ua        text CHECK (signer_ua IS NULL OR length(signer_ua) <= 300),
  signature_sha256 text CHECK (signature_sha256 IS NULL OR signature_sha256 ~ '^[a-f0-9]{64}$'),
  refused_at       timestamptz,
  refuse_reason    text CHECK (refuse_reason IS NULL OR length(refuse_reason) BETWEEN 3 AND 300),
  cancelled_at     timestamptz,
  cancelled_by     text,
  cancel_reason    text CHECK (cancel_reason IS NULL OR length(cancel_reason) BETWEEN 5 AND 300),
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code),
  CHECK (expires_at > created_at),
  CHECK ((failed_attempts < 5) OR blocked_at IS NOT NULL),
  CHECK (status <> 'assinado' OR (signed_at IS NOT NULL AND signer_name IS NOT NULL AND signer_role IS NOT NULL AND signer_channel IS NOT NULL AND signature_sha256 IS NOT NULL)),
  CHECK (status <> 'recusado' OR (refused_at IS NOT NULL AND refuse_reason IS NOT NULL)),
  CHECK (status <> 'cancelado' OR (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL AND cancelled_by IS NOT NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, template_id) REFERENCES signature_templates(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS signature_requests_patient_idx ON signature_requests (tenant_id, patient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS signature_requests_appt_idx ON signature_requests (tenant_id, appointment_id) WHERE appointment_id IS NOT NULL;
-- documento assinado não muda: só a solicitação pendente pode ser alterada
CREATE OR REPLACE FUNCTION signature_requests_imutavel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'pendente' THEN RAISE EXCEPTION 'Documento % já %: não pode ser alterado', OLD.code, OLD.status USING ERRCODE = 'check_violation'; END IF;
  IF NEW.body IS DISTINCT FROM OLD.body OR NEW.body_sha256 IS DISTINCT FROM OLD.body_sha256 OR NEW.patient_id IS DISTINCT FROM OLD.patient_id THEN
    RAISE EXCEPTION 'O texto e o paciente do documento % não mudam', OLD.code USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS signature_requests_imutavel ON signature_requests;
CREATE TRIGGER signature_requests_imutavel BEFORE UPDATE ON signature_requests FOR EACH ROW EXECUTE FUNCTION signature_requests_imutavel();

CREATE OR REPLACE FUNCTION signature_lookup(p_hash text)
RETURNS TABLE (request_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.id, r.tenant_id FROM signature_requests r JOIN tenants t ON t.id = r.tenant_id AND t.active WHERE r.token_hash = p_hash
$$;
REVOKE ALL ON FUNCTION signature_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION signature_lookup(text) TO ligasystem_app;

ALTER TABLE signature_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE signature_requests ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON signature_templates USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON signature_requests USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON signature_templates, signature_requests TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON signature_templates, signature_requests FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION signature_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
