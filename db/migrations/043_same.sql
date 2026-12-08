-- SAME: arquivo de prontuários físicos (ADR-043).
-- record_volumes: volume físico do prontuário do paciente (1, 2, 3...), com localização no arquivo e situação.
-- record_loans: pedido/empréstimo SM-AAAA-NNNNNN — solicitado → entregue → devolvido (ou cancelado / extraviado),
--   com setor, solicitante, finalidade e prazo de devolução; um pedido em aberto por volume.
-- record_volume_events: histórico do volume (só inclusão).

CREATE TABLE IF NOT EXISTS record_volumes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  patient_id uuid NOT NULL,
  number int NOT NULL CHECK (number BETWEEN 1 AND 99),
  location text NOT NULL,
  status text NOT NULL DEFAULT 'arquivado' CHECK (status IN ('arquivado','emprestado','extraviado')),
  notes text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, patient_id, number),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS record_volumes_status_idx ON record_volumes (tenant_id, status);

CREATE TABLE IF NOT EXISTS record_loans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  volume_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'solicitado' CHECK (status IN ('solicitado','entregue','devolvido','cancelado','extraviado')),
  sector text NOT NULL,
  requester text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('assistencial','faturamento','auditoria','juridico','pesquisa','outros')),
  appointment_id uuid,
  authorized_by text,
  due_on date NOT NULL,
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  delivered_by text,
  delivered_to text,
  delivered_at timestamptz,
  returned_by text,
  returned_at timestamptz,
  closed_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (purpose NOT IN ('juridico','pesquisa') OR authorized_by IS NOT NULL),
  CHECK (status = 'solicitado' OR status = 'cancelado' OR delivered_at IS NOT NULL),
  CHECK (status <> 'devolvido' OR returned_at IS NOT NULL),
  CHECK (status NOT IN ('cancelado','extraviado') OR closed_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, volume_id) REFERENCES record_volumes(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS record_loans_open_uq ON record_loans (volume_id) WHERE status IN ('solicitado','entregue');
CREATE INDEX IF NOT EXISTS record_loans_status_idx ON record_loans (tenant_id, status, due_on);
CREATE INDEX IF NOT EXISTS record_loans_appointment_idx ON record_loans (appointment_id);

CREATE TABLE IF NOT EXISTS record_volume_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  volume_id uuid NOT NULL,
  loan_id uuid,
  kind text NOT NULL CHECK (kind IN ('abertura','solicitacao','entrega','devolucao','cancelamento','extravio','localizado','mudanca_local')),
  note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, volume_id) REFERENCES record_volumes(tenant_id, id),
  FOREIGN KEY (tenant_id, loan_id) REFERENCES record_loans(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS record_volume_events_volume_idx ON record_volume_events (volume_id, created_at);
CREATE INDEX IF NOT EXISTS record_volume_events_loan_idx ON record_volume_events (loan_id);

DO $$ BEGIN
  CREATE TRIGGER record_volumes_touch BEFORE UPDATE ON record_volumes FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER record_loans_touch BEFORE UPDATE ON record_loans FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['record_volumes', 'record_loans', 'record_volume_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON record_volumes TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT, UPDATE ON record_loans TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON record_volume_events TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['record_volumes', 'record_loans', 'record_volume_events'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
