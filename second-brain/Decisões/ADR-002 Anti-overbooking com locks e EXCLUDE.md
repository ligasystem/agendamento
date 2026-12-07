---
tipo: adr
status: aceita
data: 2026-12-07
projeto: "[[LigaSystem]]"
tags: [adr]
---
# ADR-002 Anti-overbooking com locks e EXCLUDE

## Decisão
A transação trava SELECT ... FOR UPDATE nos recursos (profissional, sala, equipamento, poltrona, itens de estoque) em ordem fixa e revalida slot_conflicts(). Por fim, constraints EXCLUDE USING gist com tstzrange.

## Consequência
O teste e2e prova que, de 6 conversas no mesmo horário, exatamente 1 vence.
