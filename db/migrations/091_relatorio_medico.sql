-- =====================================================================================
-- 091 · Relatório médico (ADR-103)
-- Relatório emitido a partir de um atendimento, em nome do médico do atendimento, para uma finalidade (perícia/INSS,
-- escola, trabalho ou outra): quadro clínico, tratamento e conclusão. O CID só com a autorização expressa do paciente.
-- O texto é congelado (hash, gatilho) e tem código de verificação, conferido em /verificar com a finalidade, o
-- destinatário e o médico, sem o texto e sem o CID.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS medical_reports (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  code                  text NOT NULL CHECK (code ~ '^REL-\d{4}-\d{6}$'),
  patient_id            uuid NOT NULL,
  appointment_id        uuid NOT NULL,
  professional_id       uuid NOT NULL,
  professional_name     text NOT NULL,
  professional_council  text NOT NULL,
  purpose               text NOT NULL CHECK (purpose IN ('pericia','escola','trabalho','outro')),
  recipient             text CHECK (recipient IS NULL OR length(recipient) BETWEEN 2 AND 120),
  clinical_summary      text NOT NULL CHECK (length(clinical_summary) BETWEEN 20 AND 3000),
  treatment             text CHECK (treatment IS NULL OR length(treatment) BETWEEN 5 AND 1500),
  conclusion            text NOT NULL CHECK (length(conclusion) BETWEEN 10 AND 1500),
  cid                   text CHECK (cid IS NULL OR cid ~ '^[A-Z]\d{2}(\.\d{1,2})?$'),
  cid_authorized        boolean NOT NULL DEFAULT false,
  content               text NOT NULL CHECK (length(content) BETWEEN 40 AND 8000),
  content_sha256        text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  verification_code     text NOT NULL CHECK (verification_code ~ '^[A-HJ-NP-Z2-9]{10}$'),
  issued_by             text NOT NULL,
  issued_at             timestamptz NOT NULL DEFAULT now(),
  cancelled_at          timestamptz,
  cancelled_by          text,
  cancel_reason         text,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code),
  UNIQUE (verification_code),
  CHECK (purpose <> 'outro' OR recipient IS NOT NULL),
  CHECK (cid IS NULL OR cid_authorized),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS medical_reports_paciente_idx ON medical_reports (tenant_id, patient_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS medical_reports_data_idx ON medical_reports (tenant_id, issued_at DESC);
-- um relatório válido por atendimento e finalidade (para mudar, cancela e emite outro)
CREATE UNIQUE INDEX IF NOT EXISTS medical_reports_um_ativo_uq ON medical_reports (tenant_id, appointment_id, purpose) WHERE cancelled_at IS NULL;

-- o que foi emitido não muda: só o cancelamento (uma vez)
CREATE OR REPLACE FUNCTION medical_reports_imutavel() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF (NEW.code, NEW.patient_id, NEW.appointment_id, NEW.professional_id, NEW.professional_name, NEW.professional_council, NEW.purpose,
      NEW.recipient, NEW.clinical_summary, NEW.treatment, NEW.conclusion, NEW.cid, NEW.cid_authorized, NEW.content, NEW.content_sha256,
      NEW.verification_code, NEW.issued_by, NEW.issued_at)
     IS DISTINCT FROM
     (OLD.code, OLD.patient_id, OLD.appointment_id, OLD.professional_id, OLD.professional_name, OLD.professional_council, OLD.purpose,
      OLD.recipient, OLD.clinical_summary, OLD.treatment, OLD.conclusion, OLD.cid, OLD.cid_authorized, OLD.content, OLD.content_sha256,
      OLD.verification_code, OLD.issued_by, OLD.issued_at) THEN
    RAISE EXCEPTION 'relatório médico emitido não pode ser alterado' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'relatório médico já cancelado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS medical_reports_imutavel ON medical_reports;
CREATE TRIGGER medical_reports_imutavel BEFORE UPDATE ON medical_reports FOR EACH ROW EXECUTE FUNCTION medical_reports_imutavel();

-- conferência pública, sem login: do código ao relatório e ao hospital
CREATE OR REPLACE FUNCTION medical_report_lookup(p_code text)
RETURNS TABLE (medical_report_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.id, r.tenant_id FROM medical_reports r JOIN tenants t ON t.id = r.tenant_id AND t.active WHERE r.verification_code = p_code
$$;
REVOKE ALL ON FUNCTION medical_report_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION medical_report_lookup(text) TO ligasystem_app;

ALTER TABLE medical_reports ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON medical_reports USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON medical_reports TO ligasystem_app;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON medical_reports FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION medical_report_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
