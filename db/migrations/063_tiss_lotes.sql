-- Lote de faturamento TISS 4.03.00 (ENVIO_LOTE_GUIAS): contas de convênio já realizadas e faturadas, por operadora,
-- em guias SP/SADT ou de consulta (até 100 por lote), e o protocolo de recebimento da operadora (ADR-064).
-- tiss_batch_items: a conta só fica em um lote ativo de cada vez; lote cancelado ou recusado libera as contas.

CREATE TABLE tiss_batches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  insurer_id      uuid NOT NULL,
  guide_type      text NOT NULL CHECK (guide_type IN ('sp_sadt','consulta')),
  seq             int NOT NULL CHECK (seq > 0),
  batch_number    text NOT NULL,                          -- numeroLote
  tiss_version    text NOT NULL,
  xml             text NOT NULL,
  hash            text NOT NULL CHECK (hash ~ '^[0-9a-f]{32}$'),
  guide_count     int NOT NULL CHECK (guide_count BETWEEN 1 AND 100),
  total           numeric(12,2) NOT NULL CHECK (total >= 0),
  status          text NOT NULL DEFAULT 'gerado' CHECK (status IN ('gerado','protocolado','recusado','cancelado')),
  protocol_number text,
  protocol_date   date,
  refusal_code    text,
  refusal_note    text,
  receipt_xml     text,
  cancel_reason   text,
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, seq),
  UNIQUE (tenant_id, batch_number),
  CHECK (status <> 'protocolado' OR protocol_number IS NOT NULL),
  CHECK (status <> 'cancelado' OR cancel_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id)
);
CREATE INDEX ON tiss_batches (tenant_id, status, created_at DESC);

CREATE TABLE tiss_batch_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  batch_id            uuid NOT NULL,
  financial_record_id uuid NOT NULL,
  guide_seq           int NOT NULL CHECK (guide_seq > 0),  -- mesma numeração das guias de solicitação (tiss_guides.seq)
  guide_number        text NOT NULL,                       -- numeroGuiaPrestador na cobrança
  amount              numeric(12,2) NOT NULL,
  active              boolean NOT NULL DEFAULT true,
  FOREIGN KEY (tenant_id, batch_id) REFERENCES tiss_batches(tenant_id, id),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id)
);
CREATE UNIQUE INDEX tiss_batch_items_ativa ON tiss_batch_items (tenant_id, financial_record_id) WHERE active;
CREATE INDEX ON tiss_batch_items (tenant_id, batch_id);

ALTER TABLE tiss_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE tiss_batch_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tiss_batches USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
CREATE POLICY tenant_isolation ON tiss_batch_items USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
GRANT SELECT, INSERT, UPDATE ON tiss_batches, tiss_batch_items TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON tiss_batches, tiss_batch_items FROM %I', r);
    END IF;
  END LOOP;
END $$;
