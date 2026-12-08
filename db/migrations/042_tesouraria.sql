-- Tesouraria: caixa da recepção (ADR-042).
-- cash_registers: caixas físicos (guichês) do tenant.
-- cash_sessions: turno de caixa CX-AAAA-NNNNNN — abertura com troco, fechamento cego (contado por forma) e conferência
--   por outra pessoa; um turno aberto por caixa e por operador.
-- cash_movements: recebimento de atendimento particular, sangria, suprimento e estorno (só inclusão).

CREATE TABLE IF NOT EXISTS cash_registers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS cash_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  register_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','fechado','conferido')),
  operator_id text NOT NULL,
  opened_by text NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  opening_cash numeric(12,2) NOT NULL CHECK (opening_cash >= 0),
  closed_by text,
  closed_at timestamptz,
  counted_cash numeric(12,2) CHECK (counted_cash >= 0),
  counted_pix numeric(12,2) CHECK (counted_pix >= 0),
  counted_card numeric(12,2) CHECK (counted_card >= 0),
  expected_cash numeric(12,2),
  expected_pix numeric(12,2),
  expected_card numeric(12,2),
  difference_note text,
  reviewed_by text,
  reviewed_at timestamptz,
  review_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status = 'aberto' OR (closed_at IS NOT NULL AND counted_cash IS NOT NULL AND expected_cash IS NOT NULL)),
  CHECK (status <> 'conferido' OR reviewed_at IS NOT NULL),
  FOREIGN KEY (tenant_id, register_id) REFERENCES cash_registers(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_sessions_register_open_uq ON cash_sessions (register_id) WHERE status = 'aberto';
CREATE UNIQUE INDEX IF NOT EXISTS cash_sessions_operator_open_uq ON cash_sessions (tenant_id, operator_id) WHERE status = 'aberto';
CREATE INDEX IF NOT EXISTS cash_sessions_opened_idx ON cash_sessions (tenant_id, opened_at);

CREATE TABLE IF NOT EXISTS cash_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  session_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('recebimento','sangria','suprimento','estorno')),
  method text NOT NULL CHECK (method IN ('dinheiro','pix','cartao')),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  tendered numeric(12,2),
  change_given numeric(12,2) CHECK (change_given >= 0),
  financial_record_id uuid,
  reverses_id uuid,
  description text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (kind IN ('recebimento','estorno') OR (method = 'dinheiro' AND financial_record_id IS NULL AND description IS NOT NULL)),
  CHECK (kind <> 'recebimento' OR financial_record_id IS NOT NULL),
  CHECK (kind <> 'estorno' OR (reverses_id IS NOT NULL AND description IS NOT NULL)),
  CHECK (tendered IS NULL OR (method = 'dinheiro' AND tendered >= amount)),
  FOREIGN KEY (tenant_id, session_id) REFERENCES cash_sessions(tenant_id, id),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id),
  FOREIGN KEY (tenant_id, reverses_id) REFERENCES cash_movements(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS cash_movements_session_idx ON cash_movements (session_id, created_at);
CREATE INDEX IF NOT EXISTS cash_movements_record_idx ON cash_movements (financial_record_id);
CREATE UNIQUE INDEX IF NOT EXISTS cash_movements_reverses_uq ON cash_movements (reverses_id) WHERE reverses_id IS NOT NULL;

DO $$ BEGIN
  CREATE TRIGGER cash_registers_touch BEFORE UPDATE ON cash_registers FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER cash_sessions_touch BEFORE UPDATE ON cash_sessions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cash_registers', 'cash_sessions', 'cash_movements'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON cash_registers TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, UPDATE ON cash_sessions TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON cash_movements TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['cash_registers', 'cash_sessions', 'cash_movements'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
