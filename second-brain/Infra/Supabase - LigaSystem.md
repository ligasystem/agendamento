---
tipo: infra
plataforma: supabase
projeto: "[[LigaSystem]]"
supabase_project_name: LigaSystem
supabase_project_ref: kurxfcibitxlwierplta
supabase_region: sa-east-1
supabase_org: utnviflgvkonmraraplu
postgres: "17"
dashboard: https://supabase.com/dashboard/project/kurxfcibitxlwierplta
tags: [infra, supabase, banco]
---
# Supabase — Agendamento (`kurxfcibitxlwierplta`)

Banco gerenciado do [[LigaSystem]]. O código está em [[GitHub - ligasystem-agendamento]].

## O que foi aplicado
Migrations, na ordem:
1. `db/supabase/000_roles.sql`: papéis `ligasystem_app` (sem BYPASSRLS) e `ligasystem_worker` (BYPASSRLS), **sem senha**
2. `db/migrations/001_schema.sql`
3. `db/migrations/002_security.sql`
4. `db/migrations/003_scheduling_functions.sql`
5. `db/migrations/004_supabase_hardening.sql`: revoga `anon` e `authenticated` (as tabelas não ficam expostas no PostgREST)
6. `db/supabase/005_rename_ligasystem.sql`: renomeia `onco_app`/`onco_worker` (nomes antigos) para `ligasystem_app`/`ligasystem_worker`
7. `db/migrations/006_fk_indexes.sql`: 33 índices para as FKs compostas (lint 0001 resolvido)
8. `db/migrations/007_worker_sql.sql`: regras do worker em SQL (`enqueue_reminders`, `webhook_body`, `worker_housekeeping`)
H. `db/migrations/009_users.sql`: usuários (login por e-mail e senha, hash scrypt) e sessões (token em SHA-256), com RLS e funções `auth_*` SECURITY DEFINER; advisor de segurança limpo após aplicar
11. `db/migrations/010_ligazap.sql`: `external_ref` em `appointments` e `waitlist` (índices únicos parciais por tenant) para a integração com o LigaZap ser idempotente

Por fim, o seed de demonstração, com as API keys demo **desativadas**.

## Para conectar a API
1. No SQL Editor: `ALTER ROLE ligasystem_app PASSWORD '<forte>'; ALTER ROLE ligasystem_worker PASSWORD '<forte>';`
2. No `.env` (nunca no git), use a connection string do **Session pooler** do painel (Connect):
   - `DATABASE_URL=postgres://ligasystem_app.kurxfcibitxlwierplta:<senha>@aws-0-sa-east-1.pooler.supabase.com:5432/postgres`
   - `WORKER_DATABASE_URL=postgres://ligasystem_worker.kurxfcibitxlwierplta:<senha>@aws-0-sa-east-1.pooler.supabase.com:5432/postgres`
3. `SUPABASE_PROJECT_REF=kurxfcibitxlwierplta` (validado por `npm run verify:targets`)

> [!note] Use o Session pooler (porta 5432), não o Transaction pooler (6543)
> A API usa `SET LOCAL` e `SELECT ... FOR UPDATE` dentro de transações. O Session pooler é o modo mais seguro.

## Verificação (2026-12-07)
- `list_migrations`: `000_roles`, `001_schema`, `002_security`, `003_scheduling_functions`, `004_supabase_hardening`, `005_rename_ligasystem`
- Seed: 2 tenants, 17 procedimentos, 48 regras de cobertura, 61 grades, 5 pacientes
- `api_keys` ativas: **0**. Webhooks de demo (localhost) criados **inativos**
- Advisor de segurança: **nenhum alerta**
- Advisor de performance: apenas INFO
  - 35 FKs compostas sem índice de cobertura ([lint 0001](https://supabase.com/docs/guides/database/database-linter?lint=0001_unindexed_foreign_keys))
  - 13 índices ainda não usados, o que é esperado em banco novo ([lint 0005](https://supabase.com/docs/guides/database/database-linter?lint=0005_unused_index))

## Acesso (2026-12-07)
- Senhas dos papéis definidas **por hash SCRAM**, então nada aparece em texto puro nos logs. Não troque as senhas pelo SQL Editor, porque o comando fica registrado nos logs.
- API rodando localmente no Windows contra o Supabase (Session pooler); 1 chave **admin** real criada com `npm run key:create`.
- O ambiente em nuvem do Claude **não** alcança o Postgres (proxy só HTTPS). Para rodar a API contra o Supabase, use a máquina local ou uma hospedagem.

## Worker no banco (pg_cron + pg_net)
| Job | Agenda | O que faz |
|---|---|---|
| `ligasystem-webhooks` | a cada 10 s | `webhook_tick()`: coleta respostas e envia até 50 webhooks (HMAC, backoff, ordem por agendamento) |
| `ligasystem-lembretes` | a cada 1 min | `enqueue_reminders()`: lembretes de 48h e 24h (deduplicados) |
| `ligasystem-limpeza` | de hora em hora | `worker_housekeeping()` e apaga histórico do cron com mais de 2 dias |

- Para acompanhar, abra **Integrations → Cron** (histórico) e rode `SELECT * FROM net._http_response ORDER BY created DESC` (respostas dos últimos 6 h).
- Para pausar os envios: `SELECT cron.alter_job((SELECT jobid FROM cron.job WHERE jobname = 'ligasystem-webhooks'), active := false);`
- Testado em 2026-12-07 com httpbin: os 2 eventos foram entregues em ordem, o corpo recebido é igual ao assinado, a assinatura é válida e os acentos e emojis chegam corretos.
