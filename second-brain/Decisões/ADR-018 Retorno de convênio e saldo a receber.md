---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, convenio, contas-a-receber, glosas]
---
# ADR-018: Retorno de convênio e saldo a receber

## Contexto
O atendimento de convênio realizado vira "faturado", e as glosas ([[ADR-014 Glosas e recursos]]) registram o que
a operadora deixou de pagar. Faltava o que ela **pagou**: sem isso não há saldo a receber, nem idade da dívida por
convênio, e a glosa podia passar do que ainda estava em aberto.

## Decisão
- **Migration 019:**
  - `insurer_payments`: o demonstrativo, com convênio, número, data do demonstrativo e data do crédito; situação
    registrado ou estornado; o número é único por convênio enquanto não estornado.
  - `insurer_payment_items`: o valor pago por atendimento faturado e, se houver, a glosa gerada pela diferença.
- **Saldo a receber de um atendimento** = faturado − pago (demonstrativos não estornados) − glosa retida.
  - Glosa retida é glosado − recuperado: em disputa conta inteira, revertida volta a ser saldo, parcial retém a diferença.
  - A regra é única (`partesDoFaturado` em `glosas.ts`) e vale também para registrar glosa: glosa + pago não passa do faturado.
- **Demonstrativo:**
  - Todos os itens são conferidos antes de gravar: do convênio escolhido, faturado, sem repetir, pago + glosa dentro do
    saldo, sem data futura.
  - A diferença pode virar glosa na hora, pelo mesmo serviço de Glosas, com prazo de recurso a partir do demonstrativo.
- **Painel:**
  - a receber, em disputa e recebido no mês;
  - idade do saldo: até 30, 31–60, 61–90 e mais de 90 dias desde o faturamento;
  - resumo por convênio e lista de atendimentos.
- **Estorno:** só o admin, com motivo; os valores voltam a ser saldo. As glosas geradas continuam (a operadora glosou
  de fato) e o estorno avisa para tratá-las na aba Glosas.

## Consequências
- Não há importação do XML de demonstrativo TISS nem conciliação bancária: o lançamento é manual, por atendimento.
- O "faturado" continua sendo o status do atendimento; quitado é calculado (saldo zero), sem novo status no enum.
- O caixa (fluxo de caixa) passa a ter entradas reais por data de crédito, a somar com as saídas de Contas a pagar.
