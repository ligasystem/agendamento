-- =====================================================================================
-- 030 · Laboratório de análises clínicas: catálogo de analitos (faixa de referência e valores
-- críticos), pedido, coleta, resultado com sinalização, comunicação do valor crítico com
-- confirmação da leitura e liberação por outra pessoa; o hemograma e a creatinina liberados
-- alimentam a prescrição de quimioterapia.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS lab_analytes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  exam_code text NOT NULL,                                   -- exame (ex.: HEMOGRAMA)
  exam_name text NOT NULL,
  code text NOT NULL,                                        -- analito (ex.: NEUT)
  name text NOT NULL,
  unit text NOT NULL,
  position int NOT NULL DEFAULT 1,
  decimals int NOT NULL DEFAULT 1 CHECK (decimals BETWEEN 0 AND 4),
  ref_low numeric(12,3), ref_high numeric(12,3),             -- faixa de referência
  critical_low numeric(12,3), critical_high numeric(12,3),   -- valores críticos (comunicação obrigatória)
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (ref_low IS NULL OR ref_high IS NULL OR ref_low < ref_high)
);
CREATE INDEX IF NOT EXISTS lab_analytes_exam_idx ON lab_analytes (tenant_id, exam_code, position);

CREATE TABLE IF NOT EXISTS lab_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,                                        -- LB-AAAA-000001
  patient_id uuid NOT NULL,
  appointment_id uuid,                                       -- atendimento de origem (ex.: infusão)
  requester_id uuid NOT NULL,                                -- médico solicitante
  exams text[] NOT NULL CHECK (cardinality(exams) > 0),
  priority text NOT NULL DEFAULT 'rotina' CHECK (priority IN ('rotina','urgente')),
  status text NOT NULL DEFAULT 'solicitado' CHECK (status IN ('solicitado','coletado','em_analise','liberado','cancelado')),
  notes text,
  requested_by text NOT NULL, requested_at timestamptz NOT NULL DEFAULT now(),
  collected_by text, collected_at timestamptz, sample_id text,
  resulted_by text, resulted_at timestamptz,
  released_by text, released_at timestamptz,
  cancelled_by text, cancelled_at timestamptz, cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status <> 'liberado' OR released_at IS NOT NULL),
  CHECK (status <> 'cancelado' OR cancel_reason IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, requester_id) REFERENCES professionals(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS lab_orders_patient_idx ON lab_orders (tenant_id, patient_id, released_at);
CREATE INDEX IF NOT EXISTS lab_orders_status_idx ON lab_orders (tenant_id, status);
CREATE INDEX IF NOT EXISTS lab_orders_appointment_idx ON lab_orders (appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS lab_orders_requester_idx ON lab_orders (requester_id);

CREATE TABLE IF NOT EXISTS lab_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  order_id uuid NOT NULL,
  analyte_id uuid NOT NULL,
  value numeric(12,3) NOT NULL,
  flag text NOT NULL CHECK (flag IN ('normal','baixo','alto','critico_baixo','critico_alto')),
  -- comunicação do valor crítico (a quem, confirmação da leitura de volta)
  communicated_to text, communicated_at timestamptz, communicated_by text, read_back boolean,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, order_id, analyte_id),
  CHECK (communicated_at IS NULL OR (communicated_to IS NOT NULL AND read_back IS NOT NULL)),
  FOREIGN KEY (tenant_id, order_id) REFERENCES lab_orders(tenant_id, id),
  FOREIGN KEY (tenant_id, analyte_id) REFERENCES lab_analytes(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS lab_results_order_idx ON lab_results (order_id);
CREATE INDEX IF NOT EXISTS lab_results_analyte_idx ON lab_results (analyte_id);
CREATE INDEX IF NOT EXISTS lab_results_critical_idx ON lab_results (tenant_id) WHERE flag LIKE 'critico%' AND communicated_at IS NULL;

DO $$ BEGIN
  CREATE TRIGGER lab_analytes_touch BEFORE UPDATE ON lab_analytes FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER lab_orders_touch BEFORE UPDATE ON lab_orders FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER lab_results_touch BEFORE UPDATE ON lab_results FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['lab_analytes', 'lab_orders', 'lab_results'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO ligasystem_app, ligasystem_worker', t);
  END LOOP;
END $$;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['lab_analytes', 'lab_orders', 'lab_results'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
