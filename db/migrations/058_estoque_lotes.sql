-- Estoque por lote e validade (ADR-059).
-- inventory_lots: saldo de cada item por lote e validade. É a fonte do saldo físico:
--   inventory_items.quantity_on_hand passa a ser a soma dos lotes, mantida por gatilho, e não aceita escrita direta.
--   inventory_items.lot/expires_at mostram o próximo lote a vencer (FEFO), para as telas e relatórios que já existiam.
-- inventory_entrada(): soma num lote (cria se não existir). inventory_consumir(): baixa FEFO (vence primeiro, sai primeiro),
--   lotes vencidos por último; devolve quanto saiu de cada lote.
-- inventory_movements.lot_id: de qual lote saiu ou entrou.
-- inventory_items.daily_quota: cota diária (ex.: doses de FDG-18F que o cíclotron entrega por dia). Com ela, os agendamentos
--   de um mesmo dia não reservam mais que a cota, mesmo com saldo.

CREATE TABLE inventory_lots (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  inventory_item_id uuid NOT NULL,
  lot               text,
  expires_on        date,
  quantity          numeric(14,3) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  received_at       timestamptz NOT NULL DEFAULT now(),
  discarded_at      timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, inventory_item_id) REFERENCES inventory_items(tenant_id, id)
);
CREATE UNIQUE INDEX inventory_lots_item_lote_validade ON inventory_lots (tenant_id, inventory_item_id, lot, expires_on) NULLS NOT DISTINCT;
CREATE INDEX inventory_lots_validade ON inventory_lots (tenant_id, expires_on) WHERE quantity > 0;

ALTER TABLE inventory_movements ADD COLUMN lot_id uuid;
ALTER TABLE inventory_movements ADD FOREIGN KEY (tenant_id, lot_id) REFERENCES inventory_lots(tenant_id, id);
ALTER TABLE inventory_items ADD COLUMN daily_quota numeric(14,3) CHECK (daily_quota > 0);
ALTER TYPE movement_type ADD VALUE IF NOT EXISTS 'descarte';

ALTER TABLE inventory_lots ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inventory_lots USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
GRANT SELECT, INSERT, UPDATE ON inventory_lots TO ligasystem_app, ligasystem_worker;

-- Saldos atuais viram um lote por item (o lote e a validade que o item tinha).
INSERT INTO inventory_lots (tenant_id, inventory_item_id, lot, expires_on, quantity, received_at)
SELECT tenant_id, id, lot, expires_at, quantity_on_hand, created_at FROM inventory_items WHERE quantity_on_hand > 0;

-- ------------------------------------------------------------------ saldo do item = soma dos lotes
CREATE OR REPLACE FUNCTION inventory_lot_sync() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
DECLARE it uuid := coalesce(NEW.inventory_item_id, OLD.inventory_item_id);
BEGIN
  UPDATE inventory_items i SET
    quantity_on_hand = coalesce((SELECT sum(quantity) FROM inventory_lots l WHERE l.inventory_item_id = it), 0),
    (lot, expires_at) = (SELECT l.lot, l.expires_on FROM inventory_lots l WHERE l.inventory_item_id = it AND l.quantity > 0
                          ORDER BY l.expires_on NULLS LAST, l.received_at LIMIT 1)
  WHERE i.id = it;
  RETURN NULL;
END $$;
CREATE TRIGGER inventory_lot_sync AFTER INSERT OR UPDATE OR DELETE ON inventory_lots
  FOR EACH ROW EXECUTE FUNCTION inventory_lot_sync();

-- Escrita direta no saldo do item é erro: o saldo muda pelos lotes. Só passa a atualização feita de dentro do gatilho
-- dos lotes (profundidade de gatilho > 1), que nenhuma sessão consegue forjar com SET.
CREATE OR REPLACE FUNCTION inventory_items_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
BEGIN
  IF NEW.quantity_on_hand IS DISTINCT FROM OLD.quantity_on_hand AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'O saldo do item muda pelos lotes (inventory_entrada / inventory_consumir)' USING ERRCODE = 'check_violation',
      CONSTRAINT = 'inventory_items_saldo_por_lote';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inventory_items_guard BEFORE UPDATE OF quantity_on_hand ON inventory_items
  FOR EACH ROW EXECUTE FUNCTION inventory_items_guard();

-- Item cadastrado já com saldo (carga inicial, seed): o saldo vira o primeiro lote.
CREATE OR REPLACE FUNCTION inventory_items_lote_inicial() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
BEGIN
  IF NEW.quantity_on_hand > 0 THEN
    INSERT INTO inventory_lots (tenant_id, inventory_item_id, lot, expires_on, quantity)
    VALUES (NEW.tenant_id, NEW.id, NEW.lot, NEW.expires_at, NEW.quantity_on_hand);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER inventory_items_lote_inicial AFTER INSERT ON inventory_items
  FOR EACH ROW EXECUTE FUNCTION inventory_items_lote_inicial();

-- ------------------------------------------------------------------ entrada e baixa
CREATE OR REPLACE FUNCTION inventory_entrada(p_item uuid, p_qtd numeric, p_lote text, p_validade date) RETURNS uuid
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
DECLARE t uuid; lid uuid;
BEGIN
  SELECT tenant_id INTO t FROM inventory_items WHERE id = p_item;
  IF t IS NULL THEN RAISE EXCEPTION 'Item de estoque inexistente' USING ERRCODE = 'foreign_key_violation'; END IF;
  INSERT INTO inventory_lots (tenant_id, inventory_item_id, lot, expires_on, quantity)
  VALUES (t, p_item, nullif(btrim(p_lote), ''), p_validade, p_qtd)
  ON CONFLICT (tenant_id, inventory_item_id, lot, expires_on)
    DO UPDATE SET quantity = inventory_lots.quantity + EXCLUDED.quantity, discarded_at = NULL
  RETURNING id INTO lid;
  RETURN lid;
END $$;

-- FEFO: lotes válidos na data, do que vence primeiro ao sem validade; vencidos por último.
-- Se faltar saldo, devolve o restante com lote nulo (a baixa aconteceu, mas não havia saldo registrado).
CREATE OR REPLACE FUNCTION inventory_consumir(p_item uuid, p_qtd numeric, p_data date)
RETURNS TABLE (lot_id uuid, quantidade numeric)
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
DECLARE l record; falta numeric := p_qtd; sai numeric;
BEGIN
  FOR l IN SELECT x.id, x.quantity FROM inventory_lots x
            WHERE x.inventory_item_id = p_item AND x.quantity > 0
            ORDER BY coalesce(x.expires_on < p_data, false), x.expires_on NULLS LAST, x.received_at, x.id
            FOR UPDATE
  LOOP
    EXIT WHEN falta <= 0;
    sai := least(falta, l.quantity);
    UPDATE inventory_lots SET quantity = quantity - sai WHERE id = l.id;
    falta := falta - sai;
    lot_id := l.id; quantidade := sai; RETURN NEXT;
  END LOOP;
  IF falta > 0 THEN lot_id := NULL; quantidade := falta; RETURN NEXT; END IF;
END $$;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON inventory_lots FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION inventory_entrada(uuid, numeric, text, date), inventory_consumir(uuid, numeric, date) FROM %I', r);
    END IF;
  END LOOP;
END $$;
