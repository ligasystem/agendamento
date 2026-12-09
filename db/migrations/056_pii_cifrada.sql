-- CPF e telefone de pacientes cifrados no banco (ADR-058).
-- patients_data: a tabela de verdade. CPF e telefone ficam cifrados (pgp_sym, AES-256, com integridade)
--   e com um hash HMAC-SHA256 para a busca exata e para a unicidade do CPF por hospital.
-- patients: view com o mesmo nome e as mesmas colunas de antes, que decifra sob demanda.
--   INSERT/UPDATE/DELETE na view vão para patients_data por um gatilho, que cifra.
--   Assim o código e as funções SQL que leem patients continuam iguais; só a busca exata usa o hash.
-- Chave: no Supabase, segredo 'ligasystem_pii_key' do Vault (cifrado com a chave raiz do projeto,
--   fora do banco: um dump ou backup não basta para ler os dados). Fora do Supabase (dev/teste),
--   tabela private.pii_dev_key, criada aqui com uma chave aleatória.
-- Atenção: coluna nova em pacientes = ALTER TABLE patients_data + recriar a view e o gatilho (fim deste arquivo).

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO ligasystem_app, ligasystem_worker;

-- ------------------------------------------------------------------ chave
DO $$
BEGIN
  IF to_regclass('vault.secrets') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'ligasystem_pii_key') THEN
      PERFORM vault.create_secret(encode(extensions.gen_random_bytes(32), 'base64'), 'ligasystem_pii_key',
                                  'Chave de cifra de CPF e telefone de pacientes (ADR-058). Perder = perder os dados.');
    END IF;
  ELSE
    CREATE TABLE IF NOT EXISTS private.pii_dev_key (key text NOT NULL);
    REVOKE ALL ON private.pii_dev_key FROM PUBLIC;
    IF NOT EXISTS (SELECT 1 FROM private.pii_dev_key) THEN
      INSERT INTO private.pii_dev_key VALUES (encode(extensions.gen_random_bytes(32), 'base64'));
    END IF;
  END IF;
END $$;

-- Só as funções abaixo (SECURITY DEFINER) leem a chave; os papéis da API e do worker não a veem.
CREATE OR REPLACE FUNCTION private.pii_key() RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE k text;
BEGIN
  IF to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
    EXECUTE $q$SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'ligasystem_pii_key'$q$ INTO k;
  ELSE
    EXECUTE 'SELECT key FROM private.pii_dev_key LIMIT 1' INTO k;
  END IF;
  IF k IS NULL THEN RAISE EXCEPTION 'Chave de cifra de dados pessoais ausente (ligasystem_pii_key)'; END IF;
  RETURN k;
END $$;
REVOKE ALL ON FUNCTION private.pii_key() FROM PUBLIC;

-- s2k-mode=1: a chave já é aleatória (256 bits); o estiramento de senha só custaria tempo (~0,3 ms por valor).
CREATE OR REPLACE FUNCTION private.pii_enc(v text) RETURNS bytea
LANGUAGE sql VOLATILE STRICT SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT extensions.pgp_sym_encrypt(v, private.pii_key(), 'cipher-algo=aes256, s2k-mode=1')
$$;
CREATE OR REPLACE FUNCTION private.pii_dec(c bytea) RETURNS text
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT extensions.pgp_sym_decrypt(c, private.pii_key())
$$;
-- Hash de busca com chave derivada (não é o hash simples: CPF tem só 10^11 valores).
CREATE OR REPLACE FUNCTION private.pii_hash(v text) RETURNS text
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT encode(extensions.hmac(v, 'busca:' || private.pii_key(), 'sha256'), 'hex')
$$;
REVOKE ALL ON FUNCTION private.pii_enc(text), private.pii_dec(bytea), private.pii_hash(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.pii_enc(text), private.pii_dec(bytea), private.pii_hash(text) TO ligasystem_app, ligasystem_worker;

-- ------------------------------------------------------------------ dados
ALTER TABLE patients RENAME TO patients_data;
ALTER TABLE patients_data ADD COLUMN cpf_enc bytea, ADD COLUMN cpf_hash text, ADD COLUMN phone_enc bytea, ADD COLUMN phone_hash text;
UPDATE patients_data SET cpf_enc = private.pii_enc(cpf), cpf_hash = private.pii_hash(cpf),
                         phone_enc = private.pii_enc(phone_whatsapp), phone_hash = private.pii_hash(phone_whatsapp);
ALTER TABLE patients_data DROP COLUMN cpf, DROP COLUMN phone_whatsapp;   -- leva junto os CHECKs e índices em claro
ALTER TABLE patients_data ADD CONSTRAINT patients_tenant_id_cpf_key UNIQUE (tenant_id, cpf_hash);
CREATE INDEX patients_tenant_id_phone_hash_idx ON patients_data (tenant_id, phone_hash);

-- ------------------------------------------------------------------ view com o nome antigo
CREATE VIEW patients WITH (security_invoker = true) AS
SELECT d.id, d.tenant_id, d.name, private.pii_dec(d.cpf_enc) AS cpf, d.birth_date, private.pii_dec(d.phone_enc) AS phone_whatsapp,
       d.email, d.medical_record, d.insurer_id, d.plan_id, d.card_number, d.card_valid_until, d.created_at, d.cns,
       d.no_known_allergies, d.allergies_checked_by, d.allergies_checked_at, d.cpf_hash, d.phone_hash
  FROM patients_data d;
ALTER VIEW patients ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER VIEW patients ALTER COLUMN created_at SET DEFAULT now();

CREATE OR REPLACE FUNCTION private.patients_dml() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM patients_data WHERE id = OLD.id;
    RETURN OLD;
  END IF;
  -- os CHECKs de formato que havia na tabela
  IF NEW.cpf IS NOT NULL AND NEW.cpf !~ '^\d{11}$' THEN
    RAISE EXCEPTION 'CPF fora do formato' USING ERRCODE = 'check_violation', CONSTRAINT = 'patients_cpf_check', TABLE = 'patients';
  END IF;
  IF NEW.phone_whatsapp IS NOT NULL AND NEW.phone_whatsapp !~ '^\+\d{10,15}$' THEN
    RAISE EXCEPTION 'Telefone fora do formato' USING ERRCODE = 'check_violation', CONSTRAINT = 'patients_phone_whatsapp_check', TABLE = 'patients';
  END IF;
  NEW.cpf_hash := private.pii_hash(NEW.cpf);
  NEW.phone_hash := private.pii_hash(NEW.phone_whatsapp);
  IF TG_OP = 'INSERT' THEN
    INSERT INTO patients_data (id, tenant_id, name, cpf_enc, cpf_hash, birth_date, phone_enc, phone_hash, email, medical_record,
                               insurer_id, plan_id, card_number, card_valid_until, created_at, cns,
                               no_known_allergies, allergies_checked_by, allergies_checked_at)
    VALUES (NEW.id, NEW.tenant_id, NEW.name, private.pii_enc(NEW.cpf), NEW.cpf_hash, NEW.birth_date, private.pii_enc(NEW.phone_whatsapp),
            NEW.phone_hash, NEW.email, NEW.medical_record, NEW.insurer_id, NEW.plan_id, NEW.card_number, NEW.card_valid_until,
            NEW.created_at, NEW.cns, NEW.no_known_allergies, NEW.allergies_checked_by, NEW.allergies_checked_at);
  ELSE
    UPDATE patients_data SET
      name = NEW.name, birth_date = NEW.birth_date, email = NEW.email,
      medical_record = NEW.medical_record, insurer_id = NEW.insurer_id, plan_id = NEW.plan_id, card_number = NEW.card_number,
      card_valid_until = NEW.card_valid_until, cns = NEW.cns, no_known_allergies = NEW.no_known_allergies,
      allergies_checked_by = NEW.allergies_checked_by, allergies_checked_at = NEW.allergies_checked_at,
      -- só cifra de novo o que mudou
      cpf_enc = CASE WHEN NEW.cpf IS NOT DISTINCT FROM OLD.cpf THEN cpf_enc ELSE private.pii_enc(NEW.cpf) END, cpf_hash = NEW.cpf_hash,
      phone_enc = CASE WHEN NEW.phone_whatsapp IS NOT DISTINCT FROM OLD.phone_whatsapp THEN phone_enc ELSE private.pii_enc(NEW.phone_whatsapp) END,
      phone_hash = NEW.phone_hash
    WHERE id = OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER patients_dml INSTEAD OF INSERT OR UPDATE OR DELETE ON patients
  FOR EACH ROW EXECUTE FUNCTION private.patients_dml();

GRANT SELECT, INSERT, UPDATE ON patients TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON patients, patients_data FROM %I', r);
      EXECUTE format('REVOKE ALL ON SCHEMA private FROM %I', r);
    END IF;
  END LOOP;
END $$;
