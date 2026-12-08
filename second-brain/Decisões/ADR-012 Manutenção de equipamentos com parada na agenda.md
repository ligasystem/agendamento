---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, agenda, manutencao, equipamentos]
---
# ADR-012: Manutenção de equipamentos com parada na agenda

## Contexto
Num hospital oncológico, PET-CT, tomógrafo e acelerador linear param por defeito ou por preventiva e calibração
obrigatórias. Se a agenda não souber, o bot e a recepção marcam pacientes num equipamento parado.

## Decisão
- Migration 013: `maintenance_plans` (preventiva/calibração a cada N dias, última execução) e `maintenance_orders`
  (OS corretiva, preventiva ou calibração, com prioridade, técnico, empresa, solução e custo). Código `OS-AAAA-000001`
  por contador próprio em `tenant_counters` (não consome a numeração dos protocolos de agendamento).
- A OS com **parada** cria um bloqueio em `schedule_blocks` no próprio equipamento. Assim nada muda nos caminhos de
  agendamento: busca de horários, bot, LigaZap, encaixe e radioterapia já respeitam bloqueios (`slot_conflicts`).
- Prorrogar estende o bloqueio; concluir encurta até o momento da conclusão (o resto volta para a agenda); cancelar
  esvazia o bloqueio. O bloqueio de uma OS aberta não pode ser removido pela aba Bloqueios.
- Concluir uma OS de plano grava a última execução e recalcula a próxima. Planos aparecem como vencida, a vencer
  (≤ 15 dias), em dia ou sem registro; não pode haver duas OS abertas do mesmo plano.
- Recepção (e admin) abrem e movimentam OS; planos são configuração, só do admin. Tudo vai para a auditoria.

## Consequências
- Agendamentos já marcados na parada não são cancelados: a OS lista quem remarcar (mesma regra dos bloqueios).
- Não há papel de engenharia clínica; se o hospital tiver uma equipe própria, ela entra como novo papel depois.
- [[ADR-010 Radioterapia por plano de tratamento]]
