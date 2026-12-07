---
tipo: runbook
projeto: "[[LigaSystem]]"
tags: [runbook, deploy, render]
---
# Deploy no Render (gratuito)

Coloca o [[LigaSystem]] online em [[Render - ligasystem-api]], usando o banco [[Supabase - LigaSystem]], sem custo ([[ADR-006 Infraestrutura 100% gratuita]]).

## Antes
1. `npm run verify:targets` deve terminar com ✅ (confere GitHub, Supabase e `render.yaml`).
2. Tenha à mão a linha `DATABASE_URL` do `.env` local (a que já funciona no seu computador).

## Criar o serviço (uma vez)
1. Acesse https://dashboard.render.com e entre com a conta do GitHub. Não é preciso cartão para o plano gratuito.
2. **New → Blueprint**, autorize o repositório `ligasystem/agendamento` e selecione-o.
3. O Render mostra o serviço `ligasystem-api` (plano **Free**) e pede um valor secreto:
   - `DATABASE_URL`: cole o que vem depois do `=` na linha do `.env`
4. **Apply**. O primeiro build leva ~2–4 min.
5. Copie a URL pública (ex.: `https://ligasystem-api.onrender.com`):
   - em `api_url` no frontmatter de [[LigaSystem]];
   - no GitHub: **Settings → Secrets and variables → Actions → Variables → New repository variable**, nome `API_URL`.
6. No GitHub, **Actions → Manter API acordada → Run workflow** para testar o ping.

## Conferir
- `https://<url>/health` → `{"status":"ok",...}`.
- `https://<url>/` → login com sua API Key de admin.
- Supabase → **Integrations → Cron**: jobs `ligasystem-webhooks`, `ligasystem-lembretes` e `ligasystem-limpeza` ativos.

## Depois
- Cada `git push` na `main` faz deploy automático.
- Trocar a senha do `ligasystem_app`: por hash no Supabase (ver [[Supabase - LigaSystem]]) **e** em `DATABASE_URL` no Render (Environment).
- **Não** rode `npm run worker` apontando para o Supabase: lá o worker já é o `pg_cron`.

> [!warning] Conexões no Supabase
> O Session pooler limita conexões simultâneas. A API no Render usa até 5. Se a API local também estiver ligada no Supabase, as duas somam. Com erro `max clients reached`, desligue a local.
