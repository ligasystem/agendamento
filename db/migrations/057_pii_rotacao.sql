-- Troca da chave de cifra de CPF e telefone (ADR-058).
-- private.pii_rotacionar(): gera uma chave nova, cifra de novo CPF e telefone de todos os pacientes, recalcula os
--   hashes de busca e grava a chave nova no Vault (ou em private.pii_dev_key fora do Supabase). Tudo numa transação:
--   ou troca tudo, ou nada. Bloqueia gravações em pacientes enquanto roda (leituras seguem com a chave antiga).
-- Uso (SQL Editor do Supabase, como postgres): SELECT private.pii_rotacionar();
-- Não há chave antiga para guardar: um backup restaurado traz junto o Vault da mesma época.
-- A API e o worker NÃO podem chamar esta função.

CREATE OR REPLACE FUNCTION private.pii_rotacionar() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  antiga text := private.pii_key();
  nova text := encode(extensions.gen_random_bytes(32), 'base64');
  n int;
  sid uuid;
BEGIN
  LOCK TABLE public.patients_data IN SHARE ROW EXCLUSIVE MODE;
  UPDATE public.patients_data SET
    cpf_enc = extensions.pgp_sym_encrypt(extensions.pgp_sym_decrypt(cpf_enc, antiga), nova, 'cipher-algo=aes256, s2k-mode=1'),
    cpf_hash = encode(extensions.hmac(extensions.pgp_sym_decrypt(cpf_enc, antiga), 'busca:' || nova, 'sha256'), 'hex')
  WHERE cpf_enc IS NOT NULL;
  UPDATE public.patients_data SET
    phone_enc = extensions.pgp_sym_encrypt(extensions.pgp_sym_decrypt(phone_enc, antiga), nova, 'cipher-algo=aes256, s2k-mode=1'),
    phone_hash = encode(extensions.hmac(extensions.pgp_sym_decrypt(phone_enc, antiga), 'busca:' || nova, 'sha256'), 'hex')
  WHERE phone_enc IS NOT NULL;
  SELECT count(*) INTO n FROM public.patients_data;
  IF to_regclass('vault.secrets') IS NOT NULL THEN
    EXECUTE $q$SELECT id FROM vault.secrets WHERE name = 'ligasystem_pii_key'$q$ INTO sid;
    EXECUTE 'SELECT vault.update_secret($1, $2)' USING sid, nova;
  ELSE
    EXECUTE 'UPDATE private.pii_dev_key SET key = $1' USING nova;
  END IF;
  IF private.pii_key() IS DISTINCT FROM nova THEN
    RAISE EXCEPTION 'A chave nova não ficou gravada; nada foi alterado';
  END IF;
  INSERT INTO public.audit_logs (tenant_id, entity, entity_id, action, origin, actor_type, actor_name, diff)
  SELECT t.id, 'pii_key', 'ligasystem_pii_key', 'chave_trocada', 'sistema', 'sistema', session_user, jsonb_build_object('pacientes', n)
    FROM public.tenants t;
  RETURN jsonb_build_object('pacientes', n, 'trocada_em', now());
END $$;
REVOKE ALL ON FUNCTION private.pii_rotacionar() FROM PUBLIC;
