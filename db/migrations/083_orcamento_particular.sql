-- =====================================================================================
-- 083 · Orçamento particular (ADR-094)
-- Proposta de preço para o paciente particular: itens de procedimento (preço particular sugerido) e itens livres
-- (material, diária, taxa), desconto com motivo e validade. O conteúdo é congelado (hash) e não muda depois de criado.
-- O paciente abre o link pessoal, confere a data de nascimento e aceita (com evidências) ou recusa. Aceito, cada
-- procedimento é vinculado aos agendamentos e a conta particular passa a ser a parte do orçamento (desconto e itens
-- livres rateados pelos procedimentos).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS quotes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  code              text NOT NULL CHECK (code ~ '^ORC-\d{4}-\d{6}$'),
  patient_id        uuid NOT NULL,
  valid_until       date NOT NULL,
  subtotal          numeric(12,2) NOT NULL CHECK (subtotal > 0),
  discount_amount   numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  discount_reason   text CHECK (discount_reason IS NULL OR length(discount_reason) BETWEEN 3 AND 300),
  total             numeric(12,2) NOT NULL CHECK (total > 0),
  payment_terms     text CHECK (payment_terms IS NULL OR length(payment_terms) <= 300),
  note              text CHECK (note IS NULL OR length(note) <= 1000),
  content_sha256    text NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  status            text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','aceito','recusado','cancelado')),
  token_hash        text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  failed_attempts   integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  blocked_at        timestamptz,
  sent_at           timestamptz,
  viewed_at         timestamptz,
  accepted_at       timestamptz,
  accepted_name     text,
  accepted_ip       text,
  accepted_ua       text,
  acceptance_sha256 text,
  refused_at        timestamptz,
  refuse_reason     text,
  cancelled_at      timestamptz,
  cancelled_by      text,
  cancel_reason     text,
  created_by        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code),
  UNIQUE (token_hash),
  CHECK (total = subtotal - discount_amount),
  CHECK ((discount_amount = 0) = (discount_reason IS NULL)),
  CHECK ((status = 'aceito') = (accepted_at IS NOT NULL) OR (status = 'cancelado' AND accepted_at IS NOT NULL)),
  CHECK (accepted_at IS NULL OR (accepted_name IS NOT NULL AND acceptance_sha256 ~ '^[a-f0-9]{64}$')),
  CHECK ((status = 'recusado') = (refused_at IS NOT NULL)),
  CHECK ((status = 'cancelado') = (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS quotes_paciente_idx ON quotes (tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS quotes_situacao_idx ON quotes (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS quote_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  quote_id     uuid NOT NULL,
  seq          integer NOT NULL CHECK (seq BETWEEN 1 AND 50),
  procedure_id uuid,
  description  text NOT NULL CHECK (length(description) BETWEEN 2 AND 200),
  quantity     integer NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  unit_price   numeric(12,2) NOT NULL CHECK (unit_price > 0),
  line_total   numeric(12,2) NOT NULL CHECK (line_total > 0),
  share        numeric(12,2),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, quote_id, seq),
  CHECK (line_total = unit_price * quantity),
  -- a parte do total (com desconto e itens livres rateados) só existe nos itens de procedimento
  CHECK ((procedure_id IS NULL) = (share IS NULL) AND (share IS NULL OR share >= 0)),
  FOREIGN KEY (tenant_id, quote_id) REFERENCES quotes(tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS quote_links (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  item_id          uuid NOT NULL,
  appointment_id   uuid NOT NULL,
  share            numeric(12,2) NOT NULL CHECK (share >= 0),
  previous_amount  numeric(12,2) NOT NULL,
  linked_by        text NOT NULL,
  linked_at        timestamptz NOT NULL DEFAULT now(),
  unlinked_by      text,
  unlinked_at      timestamptz,
  unlink_reason    text,
  UNIQUE (tenant_id, id),
  CHECK ((unlinked_at IS NULL) = (unlinked_by IS NULL) AND (unlinked_at IS NULL) = (unlink_reason IS NULL)),
  FOREIGN KEY (tenant_id, item_id) REFERENCES quote_items(tenant_id, id),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id)
);
-- um agendamento, um orçamento
CREATE UNIQUE INDEX IF NOT EXISTS quote_links_agendamento_uq ON quote_links (tenant_id, appointment_id) WHERE unlinked_at IS NULL;
CREATE INDEX IF NOT EXISTS quote_links_item_idx ON quote_links (tenant_id, item_id) WHERE unlinked_at IS NULL;

-- o que foi proposto não muda: preços, paciente e itens
CREATE OR REPLACE FUNCTION quotes_imutavel() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'quotes' THEN
    IF (NEW.code, NEW.patient_id, NEW.subtotal, NEW.discount_amount, NEW.total, NEW.valid_until, NEW.content_sha256)
       IS DISTINCT FROM (OLD.code, OLD.patient_id, OLD.subtotal, OLD.discount_amount, OLD.total, OLD.valid_until, OLD.content_sha256) THEN
      RAISE EXCEPTION 'orçamento não pode ser alterado depois de criado' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status IN ('recusado','cancelado') AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'orçamento encerrado' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF (NEW.quote_id, NEW.seq, NEW.procedure_id, NEW.description, NEW.quantity, NEW.unit_price, NEW.line_total, NEW.share)
        IS DISTINCT FROM (OLD.quote_id, OLD.seq, OLD.procedure_id, OLD.description, OLD.quantity, OLD.unit_price, OLD.line_total, OLD.share) THEN
    RAISE EXCEPTION 'item de orçamento não pode ser alterado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS quotes_imutavel ON quotes;
CREATE TRIGGER quotes_imutavel BEFORE UPDATE ON quotes FOR EACH ROW EXECUTE FUNCTION quotes_imutavel();
DROP TRIGGER IF EXISTS quote_items_imutavel ON quote_items;
CREATE TRIGGER quote_items_imutavel BEFORE UPDATE ON quote_items FOR EACH ROW EXECUTE FUNCTION quotes_imutavel();

-- página do paciente, sem login: do hash do token ao orçamento e ao hospital
CREATE OR REPLACE FUNCTION quote_lookup(p_hash text)
RETURNS TABLE (quote_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT q.id, q.tenant_id FROM quotes q JOIN tenants t ON t.id = q.tenant_id AND t.active WHERE q.token_hash = p_hash
$$;
REVOKE ALL ON FUNCTION quote_lookup(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION quote_lookup(text) TO ligasystem_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['quotes','quote_items','quote_links'] LOOP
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
      EXECUTE format('REVOKE ALL ON quotes, quote_items, quote_links FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION quote_lookup(text) FROM %I', r);
    END IF;
  END LOOP;
END $$;
