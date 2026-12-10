-- =====================================================================================
-- 074 · Cobrança de particulares (ADR-085)
-- Contatos de cobrança (telefone, WhatsApp, e-mail, presencial, carta) com resultado e promessa de pagamento;
-- lembretes automáticos pelo LigaZap ficam registrados como contato automático.
-- Desconto negociado no atendimento particular pendente: valor e motivo guardados na conta.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS collection_contacts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  patient_id      uuid NOT NULL,
  channel         text NOT NULL CHECK (channel IN ('telefone','whatsapp','email','presencial','carta')),
  outcome         text NOT NULL CHECK (outcome IN ('sem_resposta','promessa','recusa','contestacao','pago_informado','lembrete','outros')),
  promised_on     date,
  promised_amount numeric(12,2) CHECK (promised_amount IS NULL OR promised_amount > 0),
  debt_amount     numeric(12,2) NOT NULL CHECK (debt_amount >= 0),     -- saldo devedor no momento do contato
  automatic       boolean NOT NULL DEFAULT false,
  note            text CHECK (note IS NULL OR length(note) <= 500),
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((outcome = 'promessa') = (promised_on IS NOT NULL)),
  CHECK (NOT automatic OR (outcome = 'lembrete' AND channel = 'whatsapp')),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS collection_contacts_patient_idx ON collection_contacts (tenant_id, patient_id, created_at DESC);

ALTER TABLE financial_records ADD COLUMN IF NOT EXISTS discount_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE financial_records ADD COLUMN IF NOT EXISTS discount_reason text;
DO $$ BEGIN
  ALTER TABLE financial_records ADD CONSTRAINT financial_records_discount_ck
    CHECK (discount_amount >= 0 AND (discount_amount = 0) = (discount_reason IS NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE collection_contacts ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON collection_contacts USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT ON collection_contacts TO ligasystem_app;
GRANT SELECT ON collection_contacts TO ligasystem_worker;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON collection_contacts FROM %I', r);
    END IF;
  END LOOP;
END $$;
