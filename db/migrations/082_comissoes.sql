-- =====================================================================================
-- 082 · Comissões de equipe e parceiros (ADR-093)
-- Comissionado: funcionário (recepção, comercial) ou parceiro não médico (empresa, corretora, agência), este com
-- código de indicação e, opcionalmente, o fornecedor para o título. Regra por comissionado, com procedimento opcional
-- e vigência: % do recebido ou valor fixo por venda. A conta particular é atribuída a um comissionado (venda ou
-- indicação). A apuração do mês paga o que foi recebido desde a anterior (estorno vira desconto): parceiro → título em
-- contas a pagar; funcionário → relatório para a folha (encargos da CLT), marcado depois como lançado.
-- Médico não é comissionado por encaminhar paciente (Código de Ética Médica): honorários ficam no ADR-080.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS commission_agents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  kind          text NOT NULL CHECK (kind IN ('funcionario','parceiro')),
  referral_code text CHECK (referral_code IS NULL OR referral_code ~ '^[A-Z0-9]{3,20}$'),
  supplier_id   uuid,
  active        boolean NOT NULL DEFAULT true,
  note          text CHECK (note IS NULL OR length(note) <= 300),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (kind = 'parceiro' OR supplier_id IS NULL),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES suppliers(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS commission_agents_nome_uq ON commission_agents (tenant_id, lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS commission_agents_codigo_uq ON commission_agents (tenant_id, referral_code) WHERE referral_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS commission_rules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  agent_id     uuid NOT NULL,
  procedure_id uuid,
  kind         text NOT NULL CHECK (kind IN ('percentual','fixo')),
  value        numeric(12,2) NOT NULL CHECK (value > 0),
  valid_from   date NOT NULL,
  active       boolean NOT NULL DEFAULT true,
  note         text,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  ended_by     text,
  ended_at     timestamptz,
  UNIQUE (tenant_id, id),
  CHECK (kind <> 'percentual' OR value <= 50),
  CHECK (active = (ended_at IS NULL)),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES commission_agents(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS commission_rules_vigente_uq ON commission_rules (tenant_id, agent_id, procedure_id, valid_from) NULLS NOT DISTINCT WHERE active;

CREATE TABLE IF NOT EXISTS commission_attributions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  financial_record_id uuid NOT NULL,
  agent_id            uuid NOT NULL,
  source              text NOT NULL CHECK (source IN ('venda','indicacao')),
  note                text CHECK (note IS NULL OR length(note) <= 300),
  created_by          text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  removed_by          text,
  removed_at          timestamptz,
  removed_reason      text,
  UNIQUE (tenant_id, id),
  CHECK ((removed_at IS NULL) = (removed_by IS NULL) AND (removed_at IS NULL) = (removed_reason IS NULL)),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES commission_agents(tenant_id, id)
);
-- uma conta, um comissionado
CREATE UNIQUE INDEX IF NOT EXISTS commission_attributions_conta_uq ON commission_attributions (tenant_id, financial_record_id) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS commission_attributions_agente_idx ON commission_attributions (tenant_id, agent_id) WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS commission_statements (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  agent_id      uuid NOT NULL,
  competence    text NOT NULL CHECK (competence ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  total         numeric(12,2) NOT NULL CHECK (total > 0),
  item_count    int NOT NULL CHECK (item_count > 0),
  destination   text NOT NULL CHECK (destination IN ('contas_pagar','folha')),
  due_date      date,
  payable_id    uuid,
  payroll_by    text,
  payroll_at    timestamptz,
  status        text NOT NULL DEFAULT 'fechado' CHECK (status IN ('fechado','cancelado')),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  canceled_by   text,
  canceled_at   timestamptz,
  cancel_reason text,
  UNIQUE (tenant_id, id),
  CHECK ((destination = 'contas_pagar') = (payable_id IS NOT NULL) AND (destination = 'contas_pagar') = (due_date IS NOT NULL)),
  CHECK (destination = 'folha' OR payroll_at IS NULL),
  CHECK ((payroll_at IS NULL) = (payroll_by IS NULL)),
  CHECK (status <> 'cancelado' OR (canceled_at IS NOT NULL AND cancel_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, agent_id) REFERENCES commission_agents(tenant_id, id),
  FOREIGN KEY (tenant_id, payable_id) REFERENCES payables(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS commission_statements_mes_uq ON commission_statements (tenant_id, agent_id, competence) WHERE status = 'fechado';

CREATE TABLE IF NOT EXISTS commission_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  statement_id        uuid NOT NULL,
  financial_record_id uuid NOT NULL,
  rule_id             uuid NOT NULL,
  base_amount         numeric(12,2) NOT NULL,
  amount              numeric(12,2) NOT NULL,
  active              boolean NOT NULL DEFAULT true,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, statement_id) REFERENCES commission_statements(tenant_id, id),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id),
  FOREIGN KEY (tenant_id, rule_id) REFERENCES commission_rules(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS commission_items_record_idx ON commission_items (tenant_id, financial_record_id) WHERE active;
CREATE INDEX IF NOT EXISTS commission_items_statement_idx ON commission_items (tenant_id, statement_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['commission_agents','commission_rules','commission_attributions','commission_statements','commission_items'] LOOP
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
      EXECUTE format('REVOKE ALL ON commission_agents, commission_rules, commission_attributions, commission_statements, commission_items FROM %I', r);
    END IF;
  END LOOP;
END $$;
