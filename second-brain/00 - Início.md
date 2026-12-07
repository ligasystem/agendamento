---
tipo: moc
tags: [moc, second-brain]
---
# 🧠 Second Brain — LigaSystem

Vault do Obsidian versionado junto com o código. Abra a pasta `second-brain/` no Obsidian com **Abrir pasta como cofre**.

> [!important] Regra de ouro: um projeto, um alvo por plataforma
> Cada projeto tem **uma** nota em [[Projetos]], que é a fonte da verdade do mapeamento
> **repositório GitHub ↔ projeto Supabase**. Antes de qualquer push ou migration, confira a nota
> e rode `npm run verify:targets`. O script lê essa nota e recusa operar no alvo errado.

## Projetos
![[Projetos.base]]

## Infraestrutura
![[Projetos.base#Infraestrutura]]

## Navegação
- [[OncoAgenda]]: sistema de agendamento oncológico (este repositório)
- [[Publicação e mapeamento de ambientes]]: runbook de deploy, com checklist anti-confusão
- Decisões de arquitetura: [[ADR-001 Isolamento multi-tenant com RLS]] · [[ADR-002 Anti-overbooking com locks e EXCLUDE]] · [[ADR-003 Slot token assinado para o agente de IA]] · [[ADR-004 Outbox transacional para webhooks]] · [[ADR-005 Supabase como banco gerenciado]]
- Diário: [[2026-12-07]]
