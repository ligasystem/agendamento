-- =====================================================================================
-- 089 · Encaminhamento (ADR-101)
-- Guia de encaminhamento (referência) emitida a partir de um atendimento, em nome do médico do atendimento:
--  - interno: para uma especialidade do próprio hospital. A situação vem da agenda (uma consulta da especialidade
--    marcada depois da emissão cumpre o encaminhamento), com prazo pela prioridade;
--  - externo: para outro serviço. A contrarreferência (a resposta do especialista) é registrada quando o paciente a traz.
-- O conteúdo é congelado (hash, gatilho) e tem código de verificação, conferido em /verificar sem o motivo e sem o CID.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS referrals (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  code                  text NOT NULL CHECK (code ~ '^ENC-\d{4}-\d{6}$'),
  patient_id            uuid NOT NULL,
  appointment_id        uuid NOT NULL,
  professional_id       uuid NOT NULL,
  professional_name     text NOT NULL,
  professional_council  text NOT NULL,
  destination           text NOT NULL CHECK (destination IN ('interno','externo')),
  specialty_id          uuid,
  specialty_name        text NOT NULL CHECK (length(specialty_name) BETWEEN 3 AND 120),
  procedure_id          uuid,
  external_service      text CHECK (external_service IS NULL OR length(external_service) BETWEEN 3 AND 200),
  priority              text NOT NULL CHECK (priority IN ('eletivo','prioritario','urgente')),
  reason                text NOT NULL CHECK (length(reason) BETWEEN 10 AND 1000),
  clinical_summary      text CHECK (clinical_summary IS NULL OR length(clinical_summary) <= 2000),
  cid                   text CHECK (cid IS NULL OR cid ~ '^[A-Z]\d{2}(\.\d{1,2})?$'),
  content_sha256        text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  verification_code     text NOT NULL CHECK (verification_code ~ '^[A-HJ-NP-Z2-9]{10}$'),
  issued_by             text NOT NULL,
  issued_at             timestamptz NOT NULL DEFAULT now(),
  -- contrarreferência (só externo): a resposta do especialista, uma vez
  counter_from          text CHECK (counter_from IS NULL OR length(counter_from) BETWEEN 3 AND 200),
  counter_note          text CHECK (counter_note IS NULL OR length(counter_note) BETWEEN 10 AND 2000),
  counter_at            timestamptz,
  counter_by            text,
  cancelled_at          timestamptz,
  cancelled_by          text,
  cancel_reason         text,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code),
  UNIQUE (verification_code),
  CHECK (destination = 'externo' OR (specialty_id IS NOT NULL AND procedure_id IS NOT NULL AND external_service IS NULL)),
  CHECK (destination = 'interno' OR (specialty_id IS NULL AND procedure_id IS NULL)),
  CHECK (destination = 'externo' OR counter_at IS NULL),
  CHECK ((counter_at IS NULL) = (counter_note IS NULL) AND (counter_at IS NULL) = (counter_by IS NULL) AND (counter_at IS NULL) = (counter_from IS NULL)),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, specialty_id) REFERENCES specialties(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS referrals_paciente_idx ON referrals (tenant_id, patient_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS referrals_atendimento_idx ON referrals (tenant_id, appointment_id);
CREATE INDEX IF NOT EXISTS referrals_data_idx ON referrals (tenant_id, issued_at DESC);

-- o que foi emitido não muda; a contrarreferência e o cancelamento, uma vez cada; cancelado não muda mais
CREATE OR REPLACE FUNCTION referrals_imutavel() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF (NEW.code, NEW.patient_id, NEW.appointment_id, NEW.professional_id, NEW.professional_name, NEW.professional_council,
      NEW.destination, NEW.specialty_id, NEW.specialty_name, NEW.procedure_id, NEW.external_service, NEW.priority, NEW.reason,
      NEW.clinical_summary, NEW.cid, NEW.content_sha256, NEW.verification_code, NEW.issued_by, NEW.issued_at)
     IS DISTINCT FROM
     (OLD.code, OLD.patient_id, OLD.appointment_id, OLD.professional_id, OLD.professional_name, OLD.professional_council,
      OLD.destination, OLD.specialty_id, OLD.specialty_name, OLD.procedure_id, OLD.external_service, OLD.priority, OLD.reason,
      OLD.clinical_summary, OLD.cid, OLD.content_sha256, OLD.verification_code, OLD.issued_by, OLD.issued_at) THEN
    RAISE EXCEPTION 'encaminhamento emitido não pode ser alterado' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'encaminhamento já cancelado' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.counter_at IS NOT NULL AND (NEW.counter_from, NEW.counter_note, NEW.counter_at, NEW.counter_by)
                                    IS DISTINCT FROM (OLD.counter_from, OLD.counter_note, OLD.counter_at, OLD.counter_by) THEN
    RAISE EXCEPTION 'contrarreferência já registrada' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS referrals_imutavel ON referrals;
CREATE TRIGGER referrals_imutavel BEFORE UPDATE ON referrals FOR EACH ROW EXECUTE FUNCTION referrals_imutavel();

-- conferência pública, sem login: do código ao encaminhamento e ao hospital
CREATE OR REPLACE FUNCTION referral_lookup(p_code text)
RETURNS TABLE (referral_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.id, r.tenant_id FROM referrals r JOIN tenants t ON t.id = r.tenant_id AND t.active WHERE r.verification_code = p_code
$$;
REVOKE ALL ON FUNCTION referral_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION referral_lookup(text) TO ligasystem_app;

ALTER TABLE referrals ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON referrals USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON referrals TO ligasystem_app;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON referrals FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION referral_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
