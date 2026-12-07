---
tipo: infra
plataforma: supabase
projeto: "[[OncoAgenda]]"
supabase_project_name: Agendamento
supabase_project_ref: kurxfcibitxlwierplta
supabase_region: sa-east-1
supabase_org: utnviflgvkonmraraplu
postgres: "17"
dashboard: https://supabase.com/dashboard/project/kurxfcibitxlwierplta
tags: [infra, supabase, banco]
---
# Supabase — Agendamento (`kurxfcibitxlwierplta`)

Banco gerenciado do [[OncoAgenda]]. O código está em [[GitHub - ligasystem-agendamento]].

## O que foi aplicado
Migrations, na ordem:
1. `db/supabase/000_roles.sql`: papéis `onco_app` (sem BYPASSRLS) e `onco_worker` (BYPASSRLS), **sem senha**
2. `db/migrations/001_schema.sql`
3. `db/migrations/002_security.sql`
4. `db/migrations/003_scheduling_functions.sql`
5. `db/migrations/004_supabase_hardening.sql`: revoga `anon` e `authenticated` (as tabelas não ficam expostas no PostgREST)

Por fim, o seed de demonstração, com as API keys demo **desativadas**.

## Para conectar a API
1. No SQL Editor: `ALTER ROLE onco_app PASSWORD '<forte>'; ALTER ROLE onco_worker PASSWORD '<forte>';`
2. No `.env` (nunca no git), use a connection string do **Session pooler** do painel (Connect):
   - `DATABASE_URL=postgres://onco_app.kurxfcibitxlwierplta:<senha>@aws-0-sa-east-1.pooler.supabase.com:5432/postgres`
   - `WORKER_DATABASE_URL=postgres://onco_worker.kurxfcibitxlwierplta:<senha>@aws-0-sa-east-1.pooler.supabase.com:5432/postgres`
3. `SUPABASE_PROJECT_REF=kurxfcibitxlwierplta` (validado por `npm run verify:targets`)

> [!note] Use o Session pooler (porta 5432), não o Transaction pooler (6543)
> A API usa `SET LOCAL` e `SELECT ... FOR UPDATE` dentro de transações. O Session pooler é o modo mais seguro.
