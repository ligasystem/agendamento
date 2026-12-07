---
tipo: infra
plataforma: render
projeto: "[[LigaSystem]]"
render_servico: ligasystem-api
render_regiao: virginia
render_plano: starter
blueprint: render.yaml
dashboard: https://dashboard.render.com
tags: [infra, render, hospedagem]
---
# Render — `ligasystem-api`

Hospeda a API **e** o worker (webhooks + lembretes) do [[LigaSystem]] num único serviço web (`RUN_WORKER=true`).
Código vem de [[GitHub - ligasystem-agendamento]] (deploy automático a cada push na `main`); banco é o [[Supabase - LigaSystem]].

## Configuração (definida em `render.yaml`)
| Variável | Valor | Onde |
|---|---|---|
| `NODE_ENV` | `production` | blueprint |
| `RUN_WORKER` | `true` | blueprint |
| `DATABASE_SSL` | `require` (conexão criptografada) | blueprint |
| `SUPABASE_PROJECT_REF` | `kurxfcibitxlwierplta` | blueprint (conferido por `verify:targets`) |
| `SLOT_TOKEN_SECRET` | gerado pelo Render | blueprint (`generateValue`) |
| `DATABASE_URL` | Session pooler com `ligasystem_app` | **painel**, nunca no git |
| `WORKER_DATABASE_URL` | Session pooler com `ligasystem_worker` | **painel**, nunca no git |

## Decisões
- **Região virginia**: o Render não tem região na América do Sul; é a mais próxima do Supabase `sa-east-1` (~120 ms por ida e volta).
  Se a latência incomodar, a alternativa é o Fly.io na região `gru` (São Paulo).
- **Plano starter**: o free hiberna após 15 min sem tráfego e leva ~1 min para acordar, o que é inaceitável para o agente do WhatsApp e para os lembretes.
- **Um serviço só**: o worker usa `SKIP LOCKED` e deduplicação por `notification_log`, então pode subir N instâncias sem duplicar envios.

## Verificação pós-deploy
- `GET https://<url>/health` → `{"status":"ok"}`; 503 indica banco inacessível (ver `DATABASE_URL`).
- Logs devem mostrar `LigaSystem worker iniciado` e `LigaSystem API em ...`.
