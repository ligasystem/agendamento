---
tipo: runbook
projeto: "[[LigaSystem]]"
tags: [runbook, deploy, render]
---
# Deploy no Render

Coloca o [[LigaSystem]] online em [[Render - ligasystem-api]], usando o banco [[Supabase - LigaSystem]].

## Antes
1. `npm run verify:targets` deve terminar com ✅ (confere GitHub, Supabase e `render.yaml`).
2. Tenha à mão as duas URLs do `.env` local (`DATABASE_URL` e `WORKER_DATABASE_URL`), as mesmas que já funcionam no seu computador.

## Criar o serviço (uma vez)
1. Acesse https://dashboard.render.com e entre com a conta do GitHub.
2. **New → Blueprint**, autorize o acesso ao repositório `ligasystem/agendamento` e selecione-o.
3. O Render lê o `render.yaml` e mostra o serviço `ligasystem-api`. Ele pede os valores marcados como secretos:
   - `DATABASE_URL`: cole a linha do `.env` (só o que vem depois do `=`)
   - `WORKER_DATABASE_URL`: idem
4. **Apply**. O primeiro build leva ~2–4 min.
5. Copie a URL pública (ex.: `https://ligasystem-api.onrender.com`) para `api_url` no frontmatter de [[LigaSystem]].

## Conferir
- Abra `https://<url>/health` → `{"status":"ok",...}`.
- Abra `https://<url>/` e entre com sua API Key de admin.
- Em **Logs**: `LigaSystem worker iniciado (webhooks + lembretes)`.

## Depois
- Cada `git push` na `main` faz deploy automático.
- Trocar senha do banco: atualize no Supabase (por hash, ver [[Supabase - LigaSystem]]) **e** nas duas variáveis no Render (Environment) → o serviço reinicia sozinho.
- Registre o deploy no diário do dia.

> [!warning] Conexões no Supabase
> O Session pooler limita conexões simultâneas. A API em produção usa até 10 + 3 (worker). Se a API local também estiver ligada apontando para o Supabase, as duas somam. Se aparecer erro `max clients reached`, desligue a local ou reduza `DB_POOL_MAX`.
