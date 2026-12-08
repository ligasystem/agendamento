---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, glosas, convenios]
---
# ADR-014: Glosas e recursos

## Contexto
A operadora paga menos do que foi faturado e informa o motivo no demonstrativo. O hospital tem um prazo contratual para
recorrer; perdido o prazo, o valor não volta. Sem controle, ninguém sabe quanto foi glosado, recuperado ou perdido.

## Decisão
- Migration 015: `claim_denials`, ligada ao registro financeiro do atendimento. Só atendimento **faturado** de
  **convênio ou SUS** recebe glosa, e a soma das glosas (menos as revertidas) não passa do valor faturado.
- Categoria administrativa, técnica ou linear; código de glosa do demonstrativo (4 dígitos, opcional e livre: não
  mantemos a tabela TISS de motivos, que muda de versão).
- Prazo de recurso: demonstrativo + 30 dias corridos por padrão (`tenants.settings.glosa_appeal_days`), ou a data do contrato.
- Fluxo: aberta → recorrida → revertida / mantida / parcial (com o valor recuperado), ou aberta → aceita. Recurso fora do
  prazo é recusado. Alertas a 5 dias do vencimento. Tudo auditado.
- Painel do período: glosado, recuperado, perdido, em disputa e % recuperado nos recursos, por convênio e por categoria.
- Só o faturamento (e o admin) vê e movimenta; a aba fica oculta para os outros papéis.

## Consequências
- O recurso em si é enviado pelo portal/XML da operadora; aqui fica o registro (texto, protocolo e desfecho).
- Glosas não alteram o registro financeiro original: o valor faturado continua o mesmo e a perda fica na glosa.
