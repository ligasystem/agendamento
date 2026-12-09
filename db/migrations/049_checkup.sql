-- Check-up: pacotes de exames e consultas em um só fluxo (ADR-049).
-- checkup_packages: pacote com preço fechado e validade (dias) para o paciente fazer tudo.
-- checkup_package_items: procedimentos do pacote (consultas e exames); exatamente uma consulta é a devolutiva.
-- checkup_orders: pedido CHK-AAAA-NNNNNN do paciente (preço e validade copiados do pacote), empresa contratante opcional.
-- checkup_order_items: itens do pedido com a parte do preço (rateio pelo preço particular), o agendamento vinculado e a dispensa.

CREATE TABLE IF NOT EXISTS checkup_packages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  name text NOT NULL,
  description text,
  price numeric(12,2) NOT NULL CHECK (price > 0),
  validity_days int NOT NULL DEFAULT 30 CHECK (validity_days BETWEEN 1 AND 180),
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS checkup_package_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  package_id uuid NOT NULL,
  seq int NOT NULL CHECK (seq > 0),
  procedure_id uuid NOT NULL,
  is_feedback boolean NOT NULL DEFAULT false,
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, package_id, procedure_id), UNIQUE (tenant_id, package_id, seq),
  FOREIGN KEY (tenant_id, package_id) REFERENCES checkup_packages(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS checkup_package_items_feedback_uq ON checkup_package_items (tenant_id, package_id) WHERE is_feedback;
CREATE INDEX IF NOT EXISTS checkup_package_items_procedure_idx ON checkup_package_items (procedure_id);

CREATE TABLE IF NOT EXISTS checkup_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  patient_id uuid NOT NULL,
  package_id uuid NOT NULL,
  price numeric(12,2) NOT NULL CHECK (price > 0),
  expires_on date NOT NULL,
  company text,
  status text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','concluido','cancelado')),
  closed_by text,
  closed_at timestamptz,
  closed_note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status = 'aberto' OR (closed_by IS NOT NULL AND closed_at IS NOT NULL)),
  CHECK (status <> 'cancelado' OR closed_note IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, package_id) REFERENCES checkup_packages(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS checkup_orders_patient_idx ON checkup_orders (patient_id);
CREATE INDEX IF NOT EXISTS checkup_orders_package_idx ON checkup_orders (package_id);
CREATE INDEX IF NOT EXISTS checkup_orders_status_idx ON checkup_orders (tenant_id, status, expires_on);

CREATE TABLE IF NOT EXISTS checkup_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  order_id uuid NOT NULL,
  seq int NOT NULL CHECK (seq > 0),
  procedure_id uuid NOT NULL,
  is_feedback boolean NOT NULL DEFAULT false,
  share numeric(12,2) NOT NULL CHECK (share >= 0),
  appointment_id uuid,
  linked_by text,
  linked_at timestamptz,
  waived boolean NOT NULL DEFAULT false,
  waive_reason text,
  waived_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, order_id, seq),
  CHECK (NOT waived OR (waive_reason IS NOT NULL AND waived_by IS NOT NULL AND NOT is_feedback)),
  CHECK (appointment_id IS NULL OR linked_at IS NOT NULL),
  FOREIGN KEY (tenant_id, order_id) REFERENCES checkup_orders(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS checkup_order_items_appointment_uq ON checkup_order_items (tenant_id, appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS checkup_order_items_procedure_idx ON checkup_order_items (procedure_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['checkup_packages', 'checkup_orders', 'checkup_order_items'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['checkup_packages', 'checkup_package_items', 'checkup_orders', 'checkup_order_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON checkup_packages, checkup_orders, checkup_order_items TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON checkup_package_items TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['checkup_packages', 'checkup_package_items', 'checkup_orders', 'checkup_order_items'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
