-- =====================================================================================
-- 090 · Pedido de exames (ADR-102)
-- Solicitação de exames emitida a partir de um atendimento, em nome do médico do atendimento, com a indicação clínica.
-- Cada item é um exame do hospital (procedimento do tipo exame: a situação vem da agenda) ou um exame escrito à mão,
-- para fazer fora. O conteúdo é congelado (hash, gatilho) e tem código de verificação, conferido em /verificar com os
-- exames (para notar acréscimo), sem a indicação clínica e sem o CID.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS exam_requests (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  code                  text NOT NULL CHECK (code ~ '^PEX-\d{4}-\d{6}$'),
  patient_id            uuid NOT NULL,
  appointment_id        uuid NOT NULL,
  professional_id       uuid NOT NULL,
  professional_name     text NOT NULL,
  professional_council  text NOT NULL,
  -- [{exame, procedimento_id|null, observacao|null}]
  items                 jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 15),
  clinical_indication   text NOT NULL CHECK (length(clinical_indication) BETWEEN 10 AND 1000),
  cid                   text CHECK (cid IS NULL OR cid ~ '^[A-Z]\d{2}(\.\d{1,2})?$'),
  urgent                boolean NOT NULL DEFAULT false,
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
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS exam_requests_paciente_idx ON exam_requests (tenant_id, patient_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS exam_requests_atendimento_idx ON exam_requests (tenant_id, appointment_id);
CREATE INDEX IF NOT EXISTS exam_requests_data_idx ON exam_requests (tenant_id, issued_at DESC);

-- o que foi pedido não muda: só o cancelamento (uma vez)
CREATE OR REPLACE FUNCTION exam_requests_imutavel() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF (NEW.code, NEW.patient_id, NEW.appointment_id, NEW.professional_id, NEW.professional_name, NEW.professional_council, NEW.items,
      NEW.clinical_indication, NEW.cid, NEW.urgent, NEW.content_sha256, NEW.verification_code, NEW.issued_by, NEW.issued_at)
     IS DISTINCT FROM
     (OLD.code, OLD.patient_id, OLD.appointment_id, OLD.professional_id, OLD.professional_name, OLD.professional_council, OLD.items,
      OLD.clinical_indication, OLD.cid, OLD.urgent, OLD.content_sha256, OLD.verification_code, OLD.issued_by, OLD.issued_at) THEN
    RAISE EXCEPTION 'pedido de exames emitido não pode ser alterado' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'pedido de exames já cancelado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS exam_requests_imutavel ON exam_requests;
CREATE TRIGGER exam_requests_imutavel BEFORE UPDATE ON exam_requests FOR EACH ROW EXECUTE FUNCTION exam_requests_imutavel();

-- conferência pública, sem login: do código ao pedido e ao hospital
CREATE OR REPLACE FUNCTION exam_request_lookup(p_code text)
RETURNS TABLE (exam_request_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.id, r.tenant_id FROM exam_requests r JOIN tenants t ON t.id = r.tenant_id AND t.active WHERE r.verification_code = p_code
$$;
REVOKE ALL ON FUNCTION exam_request_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION exam_request_lookup(text) TO ligasystem_app;

ALTER TABLE exam_requests ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON exam_requests USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON exam_requests TO ligasystem_app;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON exam_requests FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION exam_request_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
