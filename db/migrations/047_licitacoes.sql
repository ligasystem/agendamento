-- Licitações e contratos (ADR-047).
-- procurement_processes: processo LIC-AAAA-NNNNNN (cotação prévia, pregão eletrônico, concorrência, dispensa, inexigibilidade)
--   com objeto, prazo das propostas, justificativa (dispensa/inexigibilidade) e homologação.
-- procurement_items: itens com quantidade e preço estimado; vencedor e preço adjudicado na homologação (menor preço por item).
-- procurement_bids / procurement_bid_items: proposta de cada fornecedor (validade, desclassificação com motivo) e preço por item.
-- contracts: contrato CT-AAAA-NNNNNN do vencedor, valor inicial e atual, vigência, gestor e fiscal.
-- contract_amendments: aditivos de prazo, acréscimo e supressão (até 25% do valor inicial, cada um no acumulado).
-- contract_executions: execução com nota fiscal, que lança o título em contas a pagar; estorno cancela o título em aberto.

CREATE TABLE IF NOT EXISTS procurement_processes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  object text NOT NULL,
  modality text NOT NULL CHECK (modality IN ('cotacao_previa','pregao_eletronico','concorrencia','dispensa','inexigibilidade')),
  category text NOT NULL CHECK (category IN ('materiais','medicamentos','servicos','utilidades','outros')),
  justification text,
  proposals_until date NOT NULL,
  status text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','homologado','deserto','fracassado','cancelado')),
  few_bids_reason text,
  above_estimate_reason text,
  closed_by text,
  closed_at timestamptz,
  closed_note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (modality NOT IN ('dispensa','inexigibilidade') OR justification IS NOT NULL),
  CHECK (status = 'aberto' OR (closed_by IS NOT NULL AND closed_at IS NOT NULL)),
  CHECK (status NOT IN ('deserto','fracassado','cancelado') OR closed_note IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS procurement_processes_status_idx ON procurement_processes (tenant_id, status);

CREATE TABLE IF NOT EXISTS procurement_bids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  process_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  valid_until date NOT NULL,
  note text,
  status text NOT NULL DEFAULT 'valida' CHECK (status IN ('valida','desclassificada')),
  disqualify_reason text,
  received_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, process_id, supplier_id),
  CHECK (status = 'valida' OR disqualify_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, process_id) REFERENCES procurement_processes(tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS procurement_bids_supplier_idx ON procurement_bids (supplier_id);

CREATE TABLE IF NOT EXISTS procurement_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  process_id uuid NOT NULL,
  seq int NOT NULL CHECK (seq > 0),
  description text NOT NULL,
  unit text NOT NULL,
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  estimated_unit_price numeric(12,4) NOT NULL CHECK (estimated_unit_price >= 0),
  winner_bid_id uuid,
  awarded_unit_price numeric(12,4) CHECK (awarded_unit_price >= 0),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, process_id, seq),
  CHECK ((winner_bid_id IS NULL) = (awarded_unit_price IS NULL)),
  FOREIGN KEY (tenant_id, process_id) REFERENCES procurement_processes(tenant_id, id),
  FOREIGN KEY (tenant_id, winner_bid_id) REFERENCES procurement_bids(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS procurement_items_winner_idx ON procurement_items (winner_bid_id) WHERE winner_bid_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS procurement_bid_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  bid_id uuid NOT NULL,
  item_id uuid NOT NULL,
  unit_price numeric(12,4) NOT NULL CHECK (unit_price >= 0),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, bid_id, item_id),
  FOREIGN KEY (tenant_id, bid_id) REFERENCES procurement_bids(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES procurement_items(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS procurement_bid_items_item_idx ON procurement_bid_items (item_id);

CREATE TABLE IF NOT EXISTS contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  process_id uuid NOT NULL,
  supplier_id uuid NOT NULL,
  object text NOT NULL,
  category text NOT NULL CHECK (category IN ('materiais','medicamentos','servicos','utilidades','outros')),
  initial_value numeric(14,2) NOT NULL CHECK (initial_value > 0),
  current_value numeric(14,2) NOT NULL CHECK (current_value > 0),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  manager text NOT NULL,
  inspector text NOT NULL,
  status text NOT NULL DEFAULT 'vigente' CHECK (status IN ('vigente','encerrado','rescindido')),
  closed_by text,
  closed_at timestamptz,
  closed_note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code), UNIQUE (tenant_id, process_id, supplier_id),
  CHECK (ends_on > starts_on),
  CHECK (lower(manager) <> lower(inspector)),
  CHECK (status = 'vigente' OR (closed_by IS NOT NULL AND closed_at IS NOT NULL AND closed_note IS NOT NULL)),
  FOREIGN KEY (tenant_id, process_id) REFERENCES procurement_processes(tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS contracts_supplier_idx ON contracts (supplier_id);
CREATE INDEX IF NOT EXISTS contracts_status_idx ON contracts (tenant_id, status, ends_on);

CREATE TABLE IF NOT EXISTS contract_amendments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  contract_id uuid NOT NULL,
  seq int NOT NULL CHECK (seq > 0),
  kind text NOT NULL CHECK (kind IN ('prazo','acrescimo','supressao')),
  value_delta numeric(14,2) NOT NULL DEFAULT 0,
  previous_ends_on date,
  new_ends_on date,
  reason text NOT NULL,
  signed_on date NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, contract_id, seq),
  CHECK (kind <> 'prazo' OR (new_ends_on IS NOT NULL AND previous_ends_on IS NOT NULL AND new_ends_on > previous_ends_on AND value_delta = 0)),
  CHECK (kind <> 'acrescimo' OR (value_delta > 0 AND new_ends_on IS NULL)),
  CHECK (kind <> 'supressao' OR (value_delta < 0 AND new_ends_on IS NULL)),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES contracts(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS contract_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  contract_id uuid NOT NULL,
  executed_on date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  invoice text NOT NULL,
  description text NOT NULL,
  payable_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'lancada' CHECK (status IN ('lancada','estornada')),
  reversal_reason text,
  reversed_by text,
  reversed_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (status = 'lancada' OR (reversal_reason IS NOT NULL AND reversed_by IS NOT NULL AND reversed_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES contracts(tenant_id, id),
  FOREIGN KEY (tenant_id, payable_id) REFERENCES payables(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS contract_executions_invoice_uq ON contract_executions (tenant_id, contract_id, lower(invoice)) WHERE status = 'lancada';
CREATE INDEX IF NOT EXISTS contract_executions_contract_idx ON contract_executions (contract_id, executed_on);
CREATE INDEX IF NOT EXISTS contract_executions_payable_idx ON contract_executions (payable_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['procurement_processes', 'procurement_bids', 'contracts', 'contract_executions'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['procurement_processes', 'procurement_bids', 'procurement_items', 'procurement_bid_items',
                           'contracts', 'contract_amendments', 'contract_executions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON procurement_processes, procurement_bids, procurement_items, contracts, contract_executions TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON procurement_bid_items, contract_amendments TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['procurement_processes', 'procurement_bids', 'procurement_items', 'procurement_bid_items',
                               'contracts', 'contract_amendments', 'contract_executions'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
