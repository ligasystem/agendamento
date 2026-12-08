---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, sus, oncologia]
---
# ADR-011: SUS APAC em oncologia

## Contexto
Quimioterapia e radioterapia pelo SUS são faturadas por APAC (Autorização de Procedimentos Ambulatoriais de Alta
Complexidade): o hospital solicita, o gestor (Secretaria de Saúde) autoriza com um número de 13 dígitos e validade de
até 3 competências, e o hospital apresenta a produção mês a mês no SIA. Sem controle, o hospital perde APAC vencida e
fatura sessão fora da validade.

## Decisão
- Migration 012: tabela `apacs` (modalidade, SIGTAP do grupo 03.04, CID C/D, finalidade, estadiamento, número,
  validade, situação) e o CNS em `patients` e `professionals`. O CNS é validado (definitivo 1/2, provisório 7/8/9).
- Fluxo: `solicitada` → `autorizada` (número + competência inicial + 1 a 3 meses) ou `negada`; `autorizada` → `encerrada`
  com o motivo de saída. Recepção e faturamento solicitam; só o faturamento registra a decisão do gestor. Tudo auditado.
- A produção vem da agenda: sessões **realizadas** dentro da validade (as frações do plano de radioterapia ligado, ou
  as aplicações de quimioterapia do paciente). A 1ª competência é APAC inicial; as seguintes, continuidade.
- Alertas na lista: aguardando o gestor há mais de 7 dias, vence em até 15 dias, vencida.
- O hospital **não** gera o arquivo oficial do DATASUS: a exportação é um CSV por competência (SIGTAP e CNS formatados
  para o Excel manter o texto) que o faturista lança no SIA/APAC. Gerar o layout oficial exigiria acompanhar as versões
  do DATASUS e um ambiente de homologação que não temos.

## Consequências
- Sem CNS do paciente não há solicitação (o campo pode ser preenchido na própria tela).
- Quantidade por competência é a de sessões realizadas; o faturista ainda confere a regra de cada procedimento SIGTAP.
- [[ADR-010 Radioterapia por plano de tratamento]]
