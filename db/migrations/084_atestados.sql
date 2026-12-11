-- =====================================================================================
-- 084 · Atestado médico e declaração de comparecimento (ADR-096)
-- Emitidos a partir de um atendimento realizado (ou em andamento): o texto é congelado (hash) e não muda depois de
-- emitido. Cada documento tem um código de verificação: qualquer pessoa (a empresa, a escola) confere em
-- /verificar/<código> se ele existe e não foi cancelado, sem ver o CID nem os dados completos do paciente.
-- O atestado leva o médico do atendimento (nome e conselho congelados) e o CID só com a autorização do paciente.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS medical_documents (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  code                text NOT NULL CHECK (code ~ '^(ATE|DEC)-\d{4}-\d{6}$'),
  kind                text NOT NULL CHECK (kind IN ('atestado','comparecimento')),
  patient_id          uuid NOT NULL,
  appointment_id      uuid NOT NULL,
  professional_id     uuid,
  professional_name   text,
  professional_council text,
  -- atestado: dias de afastamento a partir de start_date; CID só com autorização expressa do paciente
  leave_days          integer CHECK (leave_days IS NULL OR leave_days BETWEEN 1 AND 365),
  start_date          date,
  cid                 text CHECK (cid IS NULL OR cid ~ '^[A-Z]\d{2}(\.\d{1,2})?$'),
  cid_authorized      boolean NOT NULL DEFAULT false,
  -- comparecimento: período em que o paciente (ou o acompanhante) esteve no hospital
  period_from         timestamptz,
  period_to           timestamptz,
  companion_name      text CHECK (companion_name IS NULL OR length(companion_name) BETWEEN 3 AND 120),
  content             text NOT NULL CHECK (length(content) BETWEEN 20 AND 4000),
  content_sha256      text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  verification_code   text NOT NULL CHECK (verification_code ~ '^[A-HJ-NP-Z2-9]{10}$'),
  issued_by           text NOT NULL,
  issued_at           timestamptz NOT NULL DEFAULT now(),
  cancelled_at        timestamptz,
  cancelled_by        text,
  cancel_reason       text,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code),
  UNIQUE (verification_code),
  CHECK (kind <> 'atestado' OR (professional_id IS NOT NULL AND professional_name IS NOT NULL AND leave_days IS NOT NULL
                                AND start_date IS NOT NULL AND period_from IS NULL AND companion_name IS NULL)),
  CHECK (kind <> 'comparecimento' OR (period_from IS NOT NULL AND period_to IS NOT NULL AND period_to > period_from
                                      AND leave_days IS NULL AND cid IS NULL)),
  CHECK (cid IS NULL OR cid_authorized),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS medical_documents_paciente_idx ON medical_documents (tenant_id, patient_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS medical_documents_data_idx ON medical_documents (tenant_id, issued_at DESC);
-- um atestado por atendimento; uma declaração por atendimento e pessoa (paciente ou cada acompanhante)
CREATE UNIQUE INDEX IF NOT EXISTS medical_documents_um_ativo_uq ON medical_documents (tenant_id, appointment_id, kind, coalesce(lower(companion_name), ''))
  WHERE cancelled_at IS NULL;

-- o que foi emitido não muda: só o cancelamento (uma vez)
CREATE OR REPLACE FUNCTION medical_documents_imutavel() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF (NEW.code, NEW.kind, NEW.patient_id, NEW.appointment_id, NEW.professional_id, NEW.professional_name, NEW.professional_council,
      NEW.leave_days, NEW.start_date, NEW.cid, NEW.cid_authorized, NEW.period_from, NEW.period_to, NEW.companion_name,
      NEW.content, NEW.content_sha256, NEW.verification_code, NEW.issued_by, NEW.issued_at)
     IS DISTINCT FROM
     (OLD.code, OLD.kind, OLD.patient_id, OLD.appointment_id, OLD.professional_id, OLD.professional_name, OLD.professional_council,
      OLD.leave_days, OLD.start_date, OLD.cid, OLD.cid_authorized, OLD.period_from, OLD.period_to, OLD.companion_name,
      OLD.content, OLD.content_sha256, OLD.verification_code, OLD.issued_by, OLD.issued_at) THEN
    RAISE EXCEPTION 'documento emitido não pode ser alterado' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'documento já cancelado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS medical_documents_imutavel ON medical_documents;
CREATE TRIGGER medical_documents_imutavel BEFORE UPDATE ON medical_documents FOR EACH ROW EXECUTE FUNCTION medical_documents_imutavel();

-- página pública de conferência, sem login: do código ao documento e ao hospital
CREATE OR REPLACE FUNCTION medical_document_lookup(p_code text)
RETURNS TABLE (document_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT d.id, d.tenant_id FROM medical_documents d JOIN tenants t ON t.id = d.tenant_id AND t.active WHERE d.verification_code = p_code
$$;
REVOKE ALL ON FUNCTION medical_document_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION medical_document_lookup(text) TO ligasystem_app;

ALTER TABLE medical_documents ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON medical_documents USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON medical_documents TO ligasystem_app;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON medical_documents FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION medical_document_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
