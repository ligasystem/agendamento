-- Recurso de glosa TISS 4.03.00 (RECURSO_GLOSA), ADR-066: uma guia de recurso por lote protocolado, com as glosas
-- recorridas de até 100 guias; protocolo de recebimento da operadora. tiss_appeal_items: a glosa fica em um só recurso
-- ativo de cada vez (cancelar o recurso antes do protocolo devolve as glosas para "aberta").

CREATE TABLE tiss_appeals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  insurer_id      uuid NOT NULL,
  batch_id        uuid NOT NULL,
  seq             int NOT NULL CHECK (seq > 0),            -- mesma numeração das guias (tiss_guides.seq)
  appeal_number   text NOT NULL,                           -- numeroGuiaRecGlosaPrestador
  tiss_version    text NOT NULL,
  xml             text NOT NULL,
  hash            text NOT NULL CHECK (hash ~ '^[0-9a-f]{32}$'),
  guide_count     int NOT NULL CHECK (guide_count BETWEEN 1 AND 100),
  total           numeric(12,2) NOT NULL CHECK (total > 0),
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
  UNIQUE (tenant_id, appeal_number),
  CHECK (status <> 'protocolado' OR protocol_number IS NOT NULL),
  CHECK (status <> 'cancelado' OR cancel_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES tiss_batches(tenant_id, id)
);
CREATE INDEX ON tiss_appeals (tenant_id, status, created_at DESC);
CREATE INDEX ON tiss_appeals (tenant_id, batch_id);

CREATE TABLE tiss_appeal_items (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  appeal_id       uuid NOT NULL,
  claim_denial_id uuid NOT NULL,
  guide_number    text NOT NULL,                           -- numeroGuiaOrigem (guia de cobrança do lote)
  amount          numeric(12,2) NOT NULL,
  active          boolean NOT NULL DEFAULT true,
  FOREIGN KEY (tenant_id, appeal_id) REFERENCES tiss_appeals(tenant_id, id),
  FOREIGN KEY (tenant_id, claim_denial_id) REFERENCES claim_denials(tenant_id, id)
);
CREATE UNIQUE INDEX tiss_appeal_items_ativa ON tiss_appeal_items (tenant_id, claim_denial_id) WHERE active;
CREATE INDEX ON tiss_appeal_items (tenant_id, appeal_id);

ALTER TABLE tiss_appeals ENABLE ROW LEVEL SECURITY;
ALTER TABLE tiss_appeal_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tiss_appeals USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
CREATE POLICY tenant_isolation ON tiss_appeal_items USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
GRANT SELECT, INSERT, UPDATE ON tiss_appeals, tiss_appeal_items TO ligasystem_app;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON tiss_appeals, tiss_appeal_items FROM %I', r);
    END IF;
  END LOOP;
END $$;
