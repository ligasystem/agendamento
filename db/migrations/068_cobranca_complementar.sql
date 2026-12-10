-- =====================================================================================
-- 068 · Cobrança complementar de reajuste (ADR-077)
-- Conta já faturada (em lote TISS) com o preço de antes de um aditivo: o complemento é a
-- diferença até o preço vigente na data do atendimento. Ao registrar, o valor da conta
-- (amount_expected) sobe para o preço novo, de modo que saldo a receber, painel, margem e
-- retorno do convênio já contam com ele; a diferença vai à operadora numa guia própria, num
-- lote complementar (tiss_batch_items.complement_id). Complemento ainda fora de lote pode ser
-- cancelado (o valor da conta volta); se a guia original for relotada antes, ele é absorvido
-- (a guia nova já sai pelo preço novo).
-- =====================================================================================
CREATE TABLE IF NOT EXISTS price_complements (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  financial_record_id uuid NOT NULL,
  amendment_id        uuid,
  previous_amount     numeric(12,2) NOT NULL CHECK (previous_amount >= 0),
  new_amount          numeric(12,2) NOT NULL,
  amount              numeric(12,2) NOT NULL CHECK (amount > 0),
  status              text NOT NULL DEFAULT 'aberto' CHECK (status IN ('aberto','cancelado','absorvido')),
  close_reason        text,
  created_by          text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  closed_by           text,
  closed_at           timestamptz,
  UNIQUE (tenant_id, id),
  CHECK (new_amount = previous_amount + amount),
  CHECK ((status = 'aberto') = (closed_at IS NULL)),
  FOREIGN KEY (tenant_id, financial_record_id) REFERENCES financial_records(tenant_id, id),
  FOREIGN KEY (tenant_id, amendment_id) REFERENCES insurer_price_amendments(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS price_complements_record_idx ON price_complements (tenant_id, financial_record_id);

ALTER TABLE tiss_batches ADD COLUMN IF NOT EXISTS complementary boolean NOT NULL DEFAULT false;
ALTER TABLE tiss_batch_items ADD COLUMN IF NOT EXISTS complement_id uuid;
DO $$ BEGIN
  ALTER TABLE tiss_batch_items ADD CONSTRAINT tiss_batch_items_complement_fk FOREIGN KEY (tenant_id, complement_id) REFERENCES price_complements(tenant_id, id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- a conta fica em um lote ativo de cada vez; cada complemento também, à parte da conta
DROP INDEX IF EXISTS tiss_batch_items_ativa;
CREATE UNIQUE INDEX IF NOT EXISTS tiss_batch_items_ativa ON tiss_batch_items (tenant_id, financial_record_id) WHERE active AND complement_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS tiss_batch_items_complemento_ativo ON tiss_batch_items (tenant_id, complement_id) WHERE active AND complement_id IS NOT NULL;

ALTER TABLE price_complements ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON price_complements USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE ON price_complements TO ligasystem_app;
GRANT SELECT ON price_complements TO ligasystem_worker;

-- No Supabase: nada exposto ao PostgREST (no-op no Postgres local)
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON price_complements FROM %I', r);
    END IF;
  END LOOP;
END $$;
