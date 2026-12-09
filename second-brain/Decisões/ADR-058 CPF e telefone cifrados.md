---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, seguranca, lgpd, banco]
---
# ADR-058: CPF e telefone de pacientes cifrados no banco

## Contexto
CPF e telefone de WhatsApp são os dados pessoais mais sensíveis do cadastro (LGPD). O Supabase já cifra o disco, mas um dump, um backup baixado, uma exportação pelo painel do Supabase ou uma credencial de leitura mostravam os valores em claro. Pendência registrada no [[ADR-057 Revisão de segurança]].

A busca de pacientes é por CPF ou telefone exatos (recepção, agente do WhatsApp, LigaZap). Os lembretes são montados no próprio banco pelo pg_cron (`enqueue_reminders`) e precisam do telefone.

## Decisão
- `patients_data` é a tabela de verdade: CPF e telefone em `cpf_enc`/`phone_enc` (`pgp_sym_encrypt`, AES-256 com verificação de integridade) e em `cpf_hash`/`phone_hash` (HMAC-SHA256 com chave derivada) para busca e unicidade.
- `patients` passa a ser uma view com as mesmas colunas de antes, que decifra sob demanda (`security_invoker`, então a RLS por hospital continua valendo). Um gatilho `INSTEAD OF` cifra nas gravações e repete os CHECKs de formato. O código e as funções SQL que leem `patients` não mudaram.
- A busca exata usa o hash: `cpf_hash = private.pii_hash($1)`. A busca parcial do cadastro (`cpf LIKE`) decifra e compara, como a busca por nome já fazia.
- Chave: segredo `ligasystem_pii_key` do Supabase Vault, criado pela migration com 32 bytes aleatórios e cifrado pela chave raiz do projeto, que fica fora do banco. Só funções `SECURITY DEFINER` em `private` leem a chave. A API e o worker podem cifrar, decifrar e calcular o hash, mas não conseguem ler a chave. Fora do Supabase (dev e e2e) a chave fica em `private.pii_dev_key`.
- O diff de auditoria de alteração de cadastro guarda CPF e telefone mascarados.
- `s2k-mode=1`: a chave já é aleatória, então o estiramento de senha só custaria tempo. ~3 µs por valor, contra 0,3 ms no modo padrão.

## Alternativas
- **Cifrar no Node com a chave em variável de ambiente:** a chave ficaria fora do banco por completo, mas os lembretes do pg_cron não teriam o telefone. Também exigiria mudar todas as ~40 leituras de CPF e telefone no código.
- **Colunas novas sem view:** a mesma troca em todas as leituras, com risco de esquecer uma.

## Consequências
- Aplicada em produção em 09/12/2026 (migration `056_pii_cifrada`). Os 6 pacientes decifram com a mesma impressão digital (md5) de antes. Lembretes e webhooks do pg_cron seguem sem erro. O Supabase não apontou avisos de segurança.
- Um dump, backup ou exportação da tabela mostra só bytes cifrados e hashes.
- Troca da chave: `SELECT private.pii_rotacionar();` como dono do banco (migration 057, [[Trocar a chave de cifra de pacientes]]). Cifra de novo e recalcula os hashes numa transação, depois atualiza o Vault.
- **Perder o segredo do Vault = perder CPF e telefone.** Ele vai junto nos backups do projeto, cifrado. Não apagar nem recriar `ligasystem_pii_key`.
- Coluna nova em pacientes: `ALTER TABLE patients_data` mais recriar a view `patients` e a função `private.patients_dml` (ver o fim de `056_pii_cifrada.sql`).
- Continuam em claro, por necessidade ou por prazo:
  - o telefone no payload do outbox de webhooks (o LigaZap precisa dele; a limpeza remove os antigos);
  - respostas guardadas por chave de idempotência (expiram);
  - telefone de cuidador, visitante e fornecedor;
  - diffs de auditoria anteriores a esta mudança.
- As versões antigas das linhas somem no próximo vacuum. Os backups diários anteriores (7 dias no plano Free) ainda têm os valores em claro até expirarem.
