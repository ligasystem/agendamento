-- Rouparia: enxoval, distribuição por setor e lavanderia (ADR-044).
-- linen_items: peças do enxoval (lençol, fronha, campo cirúrgico...) com peso unitário.
-- linen_sectors / linen_pars: setores que recebem roupa e a cota (par) de cada peça.
-- linen_batches: remessa à lavanderia LAV-AAAA-NNNNNN, com kg enviado e devolvido.
-- linen_movements: movimentos de peças entre locais (fornecedor, central, setor, suja, lavanderia, baixa) — só inclusão;
--   o saldo de cada local é a soma dos movimentos.

CREATE TABLE IF NOT EXISTS linen_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  category text NOT NULL CHECK (category IN ('cama','banho','vestuario','cirurgico','outros')),
  unit_weight_kg numeric(6,3) NOT NULL CHECK (unit_weight_kg > 0),
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS linen_sectors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS linen_pars (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  sector_id uuid NOT NULL,
  item_id uuid NOT NULL,
  par int NOT NULL CHECK (par BETWEEN 0 AND 100000),
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, sector_id, item_id),
  FOREIGN KEY (tenant_id, sector_id) REFERENCES linen_sectors(tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES linen_items(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS linen_pars_item_idx ON linen_pars (item_id);

CREATE TABLE IF NOT EXISTS linen_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  laundry text NOT NULL,
  status text NOT NULL DEFAULT 'enviada' CHECK (status IN ('enviada','parcial','concluida','encerrada')),
  sent_kg numeric(8,2) NOT NULL CHECK (sent_kg > 0),
  returned_kg numeric(8,2) NOT NULL DEFAULT 0 CHECK (returned_kg >= 0),
  sent_by text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  closed_by text,
  closed_at timestamptz,
  closed_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code),
  CHECK (status IN ('enviada','parcial') OR closed_at IS NOT NULL),
  CHECK (status <> 'encerrada' OR closed_note IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS linen_batches_status_idx ON linen_batches (tenant_id, status, sent_at);

CREATE TABLE IF NOT EXISTS linen_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  kind text NOT NULL CHECK (kind IN ('entrada','distribuicao','coleta','envio','retorno','relave','baixa')),
  item_id uuid NOT NULL,
  qty int NOT NULL CHECK (qty > 0),
  from_loc text NOT NULL CHECK (from_loc IN ('fornecedor','central','setor','suja','lavanderia')),
  to_loc text NOT NULL CHECK (to_loc IN ('central','setor','suja','lavanderia','baixa')),
  sector_id uuid,
  batch_id uuid,
  reason text,
  note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (from_loc <> to_loc),
  CHECK ((from_loc = 'setor' OR to_loc = 'setor') = (sector_id IS NOT NULL)),
  CHECK ((from_loc = 'lavanderia' OR to_loc = 'lavanderia') = (batch_id IS NOT NULL)),
  CHECK (to_loc <> 'baixa' OR reason IN ('dano','perda','evasao','condenada','extravio_lavanderia','outros')),
  FOREIGN KEY (tenant_id, item_id) REFERENCES linen_items(tenant_id, id),
  FOREIGN KEY (tenant_id, sector_id) REFERENCES linen_sectors(tenant_id, id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES linen_batches(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS linen_movements_item_idx ON linen_movements (tenant_id, item_id);
CREATE INDEX IF NOT EXISTS linen_movements_sector_idx ON linen_movements (sector_id);
CREATE INDEX IF NOT EXISTS linen_movements_batch_idx ON linen_movements (batch_id);
CREATE INDEX IF NOT EXISTS linen_movements_created_idx ON linen_movements (tenant_id, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['linen_items', 'linen_sectors', 'linen_pars', 'linen_batches'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['linen_items', 'linen_sectors', 'linen_pars', 'linen_batches', 'linen_movements'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON linen_items, linen_sectors, linen_pars, linen_batches TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON linen_movements TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['linen_items', 'linen_sectors', 'linen_pars', 'linen_batches', 'linen_movements'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
