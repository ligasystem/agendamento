-- Contabilidade: plano de contas, lançamentos em partidas dobradas, integração com o operacional, fechamento e relatórios (ADR-055).
-- accounting_accounts: plano de contas hierárquico (1 ativo, 2 passivo, 3 patrimônio líquido, 4 receitas, 5 custos e despesas),
--   sintéticas (agrupam) e analíticas (recebem lançamentos), natureza devedora ou credora, chave de integração.
-- accounting_entries: lançamento LC-AAAA-NNNNNN com data, histórico e origem (manual ou integração com contas a pagar,
--   particulares, convênios e depreciação), estorno por lançamento inverso; a referência de origem não se repete.
-- accounting_entry_lines: partidas (débito ou crédito) em contas analíticas.
-- accounting_periods: competência fechada (sem lançamentos) e reabertura justificada.

CREATE TABLE IF NOT EXISTS accounting_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL CHECK (code ~ '^[1-5](\.\d+)*$'),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('sintetica','analitica')),
  nature text NOT NULL CHECK (nature IN ('devedora','credora')),
  parent_id uuid,
  integration_key text,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK ((parent_id IS NULL) = (code ~ '^[1-5]$')),
  CHECK (integration_key IS NULL OR kind = 'analitica'),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES accounting_accounts(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS accounting_accounts_integration_uq ON accounting_accounts (tenant_id, integration_key) WHERE integration_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS accounting_accounts_parent_idx ON accounting_accounts (parent_id);

CREATE TABLE IF NOT EXISTS accounting_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  entry_date date NOT NULL,
  competence text NOT NULL CHECK (competence ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  history text NOT NULL,
  origin text NOT NULL CHECK (origin IN ('manual','contas_pagar_provisao','contas_pagar_pagamento','particular','convenio','depreciacao','estorno')),
  source_ref text,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'lancado' CHECK (status IN ('lancado','estornado')),
  reversal_of uuid,
  reversal_reason text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK ((origin = 'estorno') = (reversal_of IS NOT NULL)),
  CHECK (origin = 'estorno' OR reversal_reason IS NULL),
  FOREIGN KEY (tenant_id, reversal_of) REFERENCES accounting_entries(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS accounting_entries_source_uq ON accounting_entries (tenant_id, origin, source_ref) WHERE source_ref IS NOT NULL AND status = 'lancado' AND origin <> 'estorno';
CREATE UNIQUE INDEX IF NOT EXISTS accounting_entries_reversal_uq ON accounting_entries (tenant_id, reversal_of) WHERE reversal_of IS NOT NULL;
CREATE INDEX IF NOT EXISTS accounting_entries_date_idx ON accounting_entries (tenant_id, entry_date);

CREATE TABLE IF NOT EXISTS accounting_entry_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  entry_id uuid NOT NULL,
  account_id uuid NOT NULL,
  debit numeric(14,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  memo text,
  UNIQUE (tenant_id, id),
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES accounting_entries(tenant_id, id),
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounting_accounts(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS accounting_entry_lines_entry_idx ON accounting_entry_lines (entry_id);
CREATE INDEX IF NOT EXISTS accounting_entry_lines_account_idx ON accounting_entry_lines (account_id);

CREATE TABLE IF NOT EXISTS accounting_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  competence text NOT NULL CHECK (competence ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  status text NOT NULL CHECK (status IN ('fechado','reaberto')),
  closed_by text NOT NULL,
  closed_at timestamptz NOT NULL,
  reopened_by text,
  reopened_at timestamptz,
  reopen_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, competence),
  CHECK (status = 'fechado' OR (reopened_at IS NOT NULL AND reopen_reason IS NOT NULL))
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accounting_accounts', 'accounting_entries', 'accounting_periods'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accounting_accounts', 'accounting_entries', 'accounting_entry_lines', 'accounting_periods'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON accounting_accounts, accounting_entries, accounting_periods TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON accounting_entry_lines TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['accounting_accounts', 'accounting_entries', 'accounting_entry_lines', 'accounting_periods'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
