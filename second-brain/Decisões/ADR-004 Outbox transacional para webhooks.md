---
tipo: adr
status: aceita
data: 2026-12-07
projeto: "[[LigaSystem]]"
tags: [adr]
---
# ADR-004 Outbox transacional para webhooks

## Decisão
Eventos gravados em webhook_outbox na mesma transação. O worker entrega com lease (SKIP LOCKED), em ordem, com HMAC e retry exponencial.

## Consequência
Nenhum evento perdido nem fantasma. Entrega at-least-once; o receptor deduplica por event_id.
