-- =====================================================================================
-- 085 · Receituário ambulatorial (ADR-097)
-- Receita impressa a partir de um atendimento, pelo médico do atendimento: simples (uma via), de controle especial
-- (listas C1/C5 da Portaria SVS/MS 344/1998: duas vias, validade de 30 dias, até 60 dias de tratamento) ou de
-- antimicrobiano (RDC 471/2021: duas vias, validade de 10 dias). Notificação de Receita A e B não sai daqui (talão
-- numerado pela Vigilância Sanitária ou SNCR). O conteúdo é congelado (hash, gatilho) e tem código de verificação,
-- conferido na mesma página pública do atestado (/verificar).
-- =====================================================================================
-- dados do emitente no receituário (o app não altera tenants: 002)
CREATE TABLE IF NOT EXISTS tenant_prescription (
  tenant_id   uuid PRIMARY KEY REFERENCES tenants(id),
  address     text NOT NULL CHECK (length(address) BETWEEN 10 AND 300),
  city_uf     text NOT NULL CHECK (city_uf ~ '^.{2,80}/[A-Z]{2}$'),
  phone       text CHECK (phone IS NULL OR length(phone) BETWEEN 8 AND 30),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL
);

CREATE TABLE IF NOT EXISTS outpatient_prescriptions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id),
  code                  text NOT NULL CHECK (code ~ '^REC-\d{4}-\d{6}$'),
  kind                  text NOT NULL CHECK (kind IN ('simples','controle_especial','antimicrobiano')),
  patient_id            uuid NOT NULL,
  appointment_id        uuid NOT NULL,
  professional_id       uuid NOT NULL,
  professional_name     text NOT NULL,
  professional_council  text NOT NULL,
  -- emitente e paciente como saíram no papel (controle especial exige os endereços)
  issuer_address        text,
  issuer_city_uf        text,
  issuer_phone          text,
  patient_address       text CHECK (patient_address IS NULL OR length(patient_address) BETWEEN 10 AND 300),
  items                 jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 10),
  valid_until           date,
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
  CHECK (kind = 'simples' OR valid_until IS NOT NULL),
  CHECK (kind <> 'controle_especial' OR (issuer_address IS NOT NULL AND issuer_city_uf IS NOT NULL AND patient_address IS NOT NULL)),
  CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL) AND (cancelled_at IS NULL) = (cancel_reason IS NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS outpatient_prescriptions_paciente_idx ON outpatient_prescriptions (tenant_id, patient_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS outpatient_prescriptions_atendimento_idx ON outpatient_prescriptions (tenant_id, appointment_id);
CREATE INDEX IF NOT EXISTS outpatient_prescriptions_data_idx ON outpatient_prescriptions (tenant_id, issued_at DESC);

-- o que foi receitado não muda: só o cancelamento (uma vez)
CREATE OR REPLACE FUNCTION outpatient_prescriptions_imutavel() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF (NEW.code, NEW.kind, NEW.patient_id, NEW.appointment_id, NEW.professional_id, NEW.professional_name, NEW.professional_council,
      NEW.issuer_address, NEW.issuer_city_uf, NEW.issuer_phone, NEW.patient_address, NEW.items, NEW.valid_until,
      NEW.content_sha256, NEW.verification_code, NEW.issued_by, NEW.issued_at)
     IS DISTINCT FROM
     (OLD.code, OLD.kind, OLD.patient_id, OLD.appointment_id, OLD.professional_id, OLD.professional_name, OLD.professional_council,
      OLD.issuer_address, OLD.issuer_city_uf, OLD.issuer_phone, OLD.patient_address, OLD.items, OLD.valid_until,
      OLD.content_sha256, OLD.verification_code, OLD.issued_by, OLD.issued_at) THEN
    RAISE EXCEPTION 'receita emitida não pode ser alterada' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'receita já cancelada' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS outpatient_prescriptions_imutavel ON outpatient_prescriptions;
CREATE TRIGGER outpatient_prescriptions_imutavel BEFORE UPDATE ON outpatient_prescriptions FOR EACH ROW EXECUTE FUNCTION outpatient_prescriptions_imutavel();

-- conferência pública, sem login: do código à receita e ao hospital
CREATE OR REPLACE FUNCTION prescription_lookup(p_code text)
RETURNS TABLE (prescription_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.id, r.tenant_id FROM outpatient_prescriptions r JOIN tenants t ON t.id = r.tenant_id AND t.active WHERE r.verification_code = p_code
$$;
REVOKE ALL ON FUNCTION prescription_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION prescription_lookup(text) TO ligasystem_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_prescription','outpatient_prescriptions'] LOOP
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
      EXECUTE format('REVOKE ALL ON tenant_prescription, outpatient_prescriptions FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION prescription_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
