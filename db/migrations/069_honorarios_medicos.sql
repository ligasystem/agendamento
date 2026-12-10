-- =====================================================================================
-- 069 · Honorários médicos (ADR-080)
-- Regra de repasse por profissional, com procedimento e convênio opcionais (a mais específica
-- vale) e vigência: percentual da produção (valor previsto do atendimento realizado) ou do
-- recebido (o que o convênio pagou, sem a glosa; o particular pago), ou valor fixo por
-- atendimento realizado. A apuração do mês gera o extrato do profissional (itens por
-- atendimento) e um título em contas a pagar; cancelada, o título é cancelado e os
-- atendimentos voltam para a próxima apuração. No recebido, cada apuração paga só o que
-- entrou desde a anterior (estorno de demonstrativo vira desconto).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS fee_rules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  professional_id uuid NOT NULL,
  procedure_id    uuid,
  insurer_id      uuid,
  base            text NOT NULL CHECK (base IN ('producao','recebido')),
  kind            text NOT NULL CHECK (kind IN ('percentual','fixo')),
  value           numeric(12,2) NOT NULL CHECK (value > 0),
  valid_from      date NOT NULL,
  active          boolean NOT NULL DEFAULT true,
  note            text,
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  ended_by        text,
  ended_at        timestamptz,
  UNIQUE (tenant_id, id),
  CHECK (kind <> 'percentual' OR value <= 100),
  CHECK (kind <> 'fixo' OR base = 'producao'),
  CHECK (active = (ended_at IS NULL)),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id),
  FOREIGN KEY (tenant_id, insurer_id) REFERENCES insurers(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS fee_rules_vigente_uq ON fee_rules (tenant_id, professional_id, procedure_id, insurer_id, valid_from) NULLS NOT DISTINCT WHERE active;
CREATE INDEX IF NOT EXISTS fee_rules_prof_idx ON fee_rules (tenant_id, professional_id) WHERE active;

CREATE TABLE IF NOT EXISTS fee_statements (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  professional_id uuid NOT NULL,
  competence      text NOT NULL CHECK (competence ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  total           numeric(12,2) NOT NULL CHECK (total > 0),
  item_count      int NOT NULL CHECK (item_count > 0),
  due_date        date NOT NULL,
  payable_id      uuid NOT NULL,
  status          text NOT NULL DEFAULT 'fechado' CHECK (status IN ('fechado','cancelado')),
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  canceled_by     text,
  canceled_at     timestamptz,
  cancel_reason   text,
  UNIQUE (tenant_id, id),
  CHECK (status <> 'cancelado' OR (canceled_at IS NOT NULL AND cancel_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, professional_id) REFERENCES professionals(tenant_id, id),
  FOREIGN KEY (tenant_id, payable_id) REFERENCES payables(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS fee_statements_mes_uq ON fee_statements (tenant_id, professional_id, competence) WHERE status = 'fechado';

CREATE TABLE IF NOT EXISTS fee_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  statement_id        uuid NOT NULL,
  financial_record_id uuid NOT NULL,
  rule_id             uuid NOT NULL,
  base                text NOT NULL CHECK (base IN ('producao','recebido')),
  base_amount         numeric(12,2) NOT NULL,
  fee_amount          numeric(12,2) NOT NULL,
  active              boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES fee_statements(tenant_id, id),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES fee_rules(tenant_id, id)
);
-- produção: o atendimento é pago uma vez; recebido: uma parcela por apuração (o que entrou no mês)
CREATE UNIQUE INDEX IF NOT EXISTS fee_items_producao_uq ON fee_items (tenant_id, financial_record_id) WHERE active AND base = 'producao';
CREATE INDEX IF NOT EXISTS fee_items_record_idx ON fee_items (tenant_id, financial_record_id) WHERE active;
CREATE INDEX IF NOT EXISTS fee_items_statement_idx ON fee_items (tenant_id, statement_id);

ALTER TABLE fee_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_statements ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_items ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON fee_rules USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON fee_statements USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON fee_items USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON fee_rules, fee_statements, fee_items TO ligasystem_app;
GRANT SELECT ON fee_rules, fee_statements, fee_items TO ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON fee_rules, fee_statements, fee_items FROM %I', r);
    END IF;
  END LOOP;
END $$;
