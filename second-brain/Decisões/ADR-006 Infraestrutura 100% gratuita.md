---
tipo: adr
status: aceita
data: 2026-12-07
projeto: "[[LigaSystem]]"
tags: [adr, custo, infra]
---
# ADR-006 Infraestrutura 100% gratuita

## Contexto
Até concluir o projeto, o custo deve ser zero. O plano gratuito do Render hiberna o serviço sem tráfego e não oferece worker em segundo plano. O plano gratuito do Supabase pausa projetos com pouca atividade numa semana.

## Decisão
| Peça | Onde roda | Custo |
|---|---|---|
| Código, CI e ping | GitHub (repositório **público**: Actions sem limite de minutos) | R$ 0 |
| Banco | [[Supabase - LigaSystem]] (Free) | R$ 0 |
| Webhooks, lembretes e limpeza (worker) | **Dentro do Supabase**: `pg_cron` + `pg_net` (`db/supabase/008_worker_pg_cron.sql`) | R$ 0 |
| API e Web UI | [[Render - ligasystem-api]] (Free), sem worker (`RUN_WORKER=false`) | R$ 0 |
| Manter acordado | `.github/workflows/keepalive.yml`: GET `/health` a cada 10 min | R$ 0 |

- As regras do worker ficam em SQL (`007_worker_sql.sql`): **uma** implementação, usada pelo `pg_cron` no Supabase e pelo worker Node no desenvolvimento local.
- O `pg_net` envia os webhooks com a mesma assinatura HMAC do worker Node. A ordem é preservada por agendamento: um evento só sai depois que os anteriores do mesmo agendamento foram entregues.
- O ping no `/health` faz uma consulta ao banco: mantém a API acordada **e** gera atividade no Supabase.
- A API hospedada recebe só a credencial `ligasystem_app` (com RLS). A do worker (BYPASSRLS) não sai do Supabase nem da máquina local.

## Consequências e limites
- **Repositório privado** consome os minutos gratuitos do Actions; o ping a cada 10 min não caberia. Se o repositório virar privado, use um serviço de ping gratuito externo ou aceite o tempo de acordar.
- O GitHub desativa workflows agendados após **60 dias sem atividade** no repositório: um push reativa.
- Se o Render hibernar mesmo assim (ping atrasado), a primeira chamada leva até ~1 min. Webhooks e lembretes **não** são afetados (rodam no Supabase).
- O plano gratuito do Supabase não oferece backup para download: exporte periodicamente com `pg_dump` se os dados forem reais.
- Os limites dos planos gratuitos mudam. Confira os painéis do Render e do Supabase antes de entrar em produção com pacientes reais.

## Alternativas descartadas
- Render Starter (pago) com worker no processo: simples, mas tem custo.
- Edge Functions do Supabase para a API: exigiria reescrever o Express em Deno.
