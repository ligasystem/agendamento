---
tipo: adr
status: aceita
data: 2026-12-07
projeto: "[[LigaSystem]]"
tags: [adr]
---
# ADR-003 Slot token assinado para o agente de IA

## Decisão
/availability devolve slot_token HMAC com recurso, horário e duração (TTL de 15 min). O bot só agenda por token.

## Consequência
O LLM não consegue inventar sala ou horário. Token de outro tenant é rejeitado.
