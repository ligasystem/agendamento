---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, ui]
---
# ADR-009: Menu radial Liga System

## Contexto
O painel tinha só abas (Agenda, Pacientes, Estoque…). O hospital quer uma tela inicial que mostre o Liga System como
sistema de gestão hospitalar completo: 10 macro-módulos e seus submódulos, deixando claro o que já funciona e o que vem depois.
O custo precisa continuar zero ([[ADR-006 Infraestrutura 100% gratuita]]).

## Decisão
- Tela inicial **Liga System** (aba `inicio`): menu radial em HTML, CSS e JS puros, sem biblioteca, fonte ou imagem externa
  e sem passo de build. Três arquivos em `public/`: `modules.js` (dados), `hub.js` (comportamento) e `hub.css` (visual).
- Os dados ficam só em `modules.js`. Cada submódulo é `integrado` (com `ir`: aba e filtro do painel) ou `em_breve`.
  `role` marca o que é só de um papel (ex.: Usuários e Webhooks, só admin).
- O clique num submódulo integrado só troca de aba e ajusta o filtro: o menu não chama a API nem altera permissões.
- Abaixo de 760 px de largura, a órbita vira grade (sem sobreposição); `prefers-reduced-motion` desliga as animações.

## Consequências
- Ligar um submódulo novo = criar a tela e trocar `status`/`ir` em `modules.js`.
- A agenda deixou de ser a primeira tela; continua a um clique (aba ou submódulo Atendimento → Agenda).
