-- =====================================================================================
-- 072 · Antecipação de recebíveis de cartão (ADR-083)
-- A clínica antecipa recebíveis previstos de uma maquininha: a adquirente credita de uma vez o líquido
-- dos recebíveis menos o desconto da antecipação. O crédito concilia no extrato (match_kind 'cartao').
-- =====================================================================================
CREATE TABLE IF NOT EXISTS card_advances (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  acquirer_id   uuid NOT NULL,
  requested_on  date NOT NULL,
  expected_date date NOT NULL CHECK (expected_date >= requested_on),
  gross         numeric(12,2) NOT NULL CHECK (gross > 0),          -- líquido dos recebíveis antecipados
  discount      numeric(12,2) NOT NULL CHECK (discount >= 0),      -- custo da antecipação
  net           numeric(12,2) NOT NULL CHECK (net > 0),            -- valor creditado
  monthly_rate  numeric(6,3),                                      -- % ao mês informada (quando o desconto foi calculado)
  status        text NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','recebida','cancelada')),
  bank_line_id  uuid,
  received_on   date,
  note          text CHECK (note IS NULL OR length(note) <= 300),
  cancel_reason text,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (net = gross - discount),
  CHECK ((status = 'recebida') = (bank_line_id IS NOT NULL AND received_on IS NOT NULL)),
  CHECK (status <> 'cancelada' OR cancel_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, acquirer_id) REFERENCES card_acquirers(tenant_id, id),
  FOREIGN KEY (tenant_id, bank_line_id) REFERENCES bank_statement_lines(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS card_advances_open_idx ON card_advances (tenant_id, expected_date) WHERE status = 'aberta';
CREATE UNIQUE INDEX IF NOT EXISTS card_advances_line_idx ON card_advances (tenant_id, bank_line_id) WHERE bank_line_id IS NOT NULL;

ALTER TABLE card_receivables ADD COLUMN IF NOT EXISTS advance_id uuid;
DO $$ BEGIN
  ALTER TABLE card_receivables ADD CONSTRAINT card_receivables_advance_fk FOREIGN KEY (tenant_id, advance_id) REFERENCES card_advances(tenant_id, id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS card_receivables_advance_idx ON card_receivables (tenant_id, advance_id) WHERE advance_id IS NOT NULL;

ALTER TABLE card_advances ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON card_advances USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON card_advances TO ligasystem_app;
GRANT SELECT ON card_advances TO ligasystem_worker;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON card_advances FROM %I', r);
    END IF;
  END LOOP;
END $$;
