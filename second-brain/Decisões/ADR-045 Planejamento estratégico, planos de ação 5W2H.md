---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, planejamento, 5w2h, qualidade, acreditacao]
---
# ADR-045: Planejamento estratégico, planos de ação 5W2H

## Contexto
Metas do planejamento, achados de auditoria e acreditação, reclamações da ouvidoria e eventos de segurança viram "planos de ação" em planilhas soltas, sem dono claro, com prazos que mudam sem registro e sem prova de que a ação foi feita — justamente o que o avaliador da ONA pede.

## Decisão
- **Plano** `PL-AAAA-NNNNNN` (admin): título, objetivo mensurável, **origem** (planejamento, auditoria, acreditação, ouvidoria, segurança do paciente, indicador, outros) com referência livre (ex.: `OUV-2026-000001`), responsável e período; não nasce com o período encerrado.
- **Ação 5W2H** (admin): o quê, por quê, onde, quem, quando, como, quanto; numerada no plano; **prazo dentro do período do plano**.
- **Acompanhamento** (qualquer equipe): andamento com progresso de 0 a 99% e nota; **conclusão só com evidência** (100%), custo real opcional; histórico só de inclusão.
- **Reprogramação** (admin): só para frente, com motivo, dentro do plano; o **prazo original fica guardado** e as reprogramações são contadas — o indicador "concluída no prazo" usa o prazo original.
- **Cancelamento** de ação (admin, com motivo). **Plano concluído** (admin) só sem ações abertas e com ao menos uma concluída, com **balanço**; **plano cancelado** cancela as ações abertas.
- **Painel**: planos ativos, ações abertas, atrasadas (com dias), vencendo em 7 dias, % concluídas no prazo original em 12 meses, custo previsto × realizado, por responsável e por origem, próximas ações com botões de andamento e conclusão.

## Alternativas descartadas
- **Responsável como usuário do sistema**: muitos responsáveis não têm login (médicos, terceiros); fica como texto.
- **Vincular a origem por chave estrangeira** (ouvidoria, notificação, indicador): cada origem tem tabela própria; a referência textual com o código atende à rastreabilidade sem acoplar os módulos.
- **BSC junto**: objetivos por perspectiva e metas de indicadores ficam para o módulo de BSC, que pode reutilizar os planos.

## Consequências
- Reabrir ação concluída não existe: se a evidência não se sustentou, cria-se nova ação no plano.
- Para usar em produção, o admin cria os planos na aba Planos de ação; não há carga de dados.
