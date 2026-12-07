---
tipo: infra
plataforma: render
projeto: "[[LigaSystem]]"
render_servico: ligasystem-api
render_regiao: virginia
render_plano: free
blueprint: render.yaml
dashboard: https://dashboard.render.com
tags: [infra, render, hospedagem]
---
# Render — `ligasystem-api` (plano gratuito)

Hospeda **só a API e a Web UI** do [[LigaSystem]]. O worker (webhooks e lembretes) roda no [[Supabase - LigaSystem]] via `pg_cron` + `pg_net` ([[ADR-006 Infraestrutura 100% gratuita]]).
O código vem de [[GitHub - ligasystem-agendamento]], com deploy automático a cada push na `main`.

## Configuração (`render.yaml`)
| Variável | Valor | Onde |
|---|---|---|
| `NODE_ENV` | `production` | blueprint |
| `RUN_WORKER` | `false` (o worker é o `pg_cron`) | blueprint |
| `DATABASE_SSL` | `require` (conexão criptografada) | blueprint |
| `DB_POOL_MAX` | `5` | blueprint |
| `SUPABASE_PROJECT_REF` | `kurxfcibitxlwierplta` | blueprint (conferido por `verify:targets`) |
| `SLOT_TOKEN_SECRET` | gerado pelo Render | blueprint (`generateValue`) |
| `DATABASE_URL` | Session pooler com `ligasystem_app` | **painel**, nunca no git |

A credencial `ligasystem_worker` (BYPASSRLS) **não** vai para o Render.

## Manter acordado
O plano gratuito hiberna sem tráfego. O workflow `.github/workflows/keepalive.yml` chama `GET /health` a cada 10 min.
Ele lê a URL da variável **`API_URL`** do repositório (Settings → Secrets and variables → Actions → Variables).

## Verificação pós-deploy
- `GET https://<url>/health` → `{"status":"ok"}`; 503 indica banco inacessível (ver `DATABASE_URL`).
- Logs: `LigaSystem API em ...` (sem a linha do worker, que está no Supabase).
- GitHub → Actions → "Manter API acordada": execuções verdes a cada ~10 min.
