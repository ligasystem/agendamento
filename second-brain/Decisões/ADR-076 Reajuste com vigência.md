---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, convenio, faturamento, tabela, migration]
---
# ADR-076: Reajuste de tabela com vigência

## Contexto
A tabela do convênio (ADR-019) tinha um preço só por regra (`coverage_rules.negotiated_price`). Na prática, o reajuste negociado vem num aditivo com data de início. Sem vigência:
- mudar o preço trocava o valor de todo agendamento novo, inclusive os anteriores à data;
- não ficava o histórico;
- as contas já agendadas para depois da vigência continuavam no preço velho.

O simulador (ADR-075) diz quanto pedir; faltava registrar o que foi fechado.

## Decisão
- **Migration 067:**
  - `insurer_price_amendments`: o aditivo, com número único por convênio, vigência, reajuste geral, motivo, situação ativo/cancelado e quem registrou e cancelou;
  - `coverage_price_history`: preço por convênio × plano × procedimento com `valid_from` e o aditivo de origem. Uma vigência por chave.
  - As duas tabelas têm RLS por hospital e nada exposto no PostgREST.
- **Preço vigente numa data:** o último do histórico até a data. Antes do primeiro, o `negotiated_price` da regra, que passa a ser o preço base (vazio = preço particular).
  - Vale no agendamento (`evaluateCoverage`, pela data do atendimento no fuso do hospital), na tabela de cobertura (preço de hoje e próximo reajuste) e na auditoria de contas (`VALOR_DIVERGENTE` compara com o preço vigente na data do atendimento).
  - Sem histórico, nada muda e não há consulta extra: a regra já diz se tem histórico.
- **Registrar** `POST /insurers/:id/amendments` (faturamento):
  - **Reajuste geral (%):** vale para toda regra coberta, de todos os planos.
  - **Itens por procedimento:** preço novo ou % próprio, para um plano ou para todos; valem no lugar do geral.
  - O % incide sobre o preço vigente na data de início, com os aditivos anteriores. O preço gravado é absoluto: um aditivo retroativo registrado depois não recalcula os seguintes.
  - Vigência de até 365 dias atrás. Recusa: número repetido (409), mesma data para o mesmo preço (409), item sem cobertura (422), Particular (422).
- **Contas a partir da vigência:** convênio, atendimento não cancelado, falta nem reagendamento.
  - **Abertas** (não faturadas e fora de lote TISS) que estavam no preço da tabela: atualizadas, com aviso na conta (`Aditivo X: R$ a → R$ b`).
  - **Abertas com outro valor:** ficam como estão e são listadas.
  - **Faturadas ou em lote com preço diferente:** listadas com a diferença, para cobrança complementar. Não se altera o que já foi cobrado.
- **Cancelar** `POST …/amendments/:aid/cancel` (com motivo): só aditivo com vigência futura. Os preços saem do histórico, e as contas abertas voltam ao preço anterior. Aditivo já vigente não se cancela: registra-se outro com o preço corrigido.
- **Tabela de cobertura:** mudar o valor de uma regra que já tem histórico → 422 `PRECO_COM_ADITIVO` (use um aditivo). Na tela, o campo fica somente leitura, com a dica.
- **Consultas:** `GET /insurers/:id/amendments` (situação agendado, vigente ou cancelado) e `GET /insurers/:id/price-history` (base, hoje, próximo e histórico).
- **Auditoria:** `insurer` · `aditivo` / `aditivo_cancelado`.
- **Tela:**
  - em Convênios › Cobertura, a lista de aditivos, o "Registrar aditivo" (itens "código; preço" ou "código; %") e o resultado com as contas faturadas e o complemento;
  - no simulador, "Registrar como aditivo…" preenche o reajuste e os reajustes próprios. A meta de glosa e a coparticipação não entram.

## Alternativas consideradas
- **Recalcular na hora a partir de percentuais encadeados:** um aditivo retroativo mudaria preços já negociados depois dele. O preço absoluto é o que está no papel assinado.
- **Atualizar contas faturadas:** a guia já foi enviada com aquele valor. A diferença é cobrança complementar, fora daqui.
- **Job diário para trocar o preço na data:** desnecessário, porque o preço é escolhido pela data do atendimento no momento de agendar.

## Consequências
- **Migration 067:** aplicar em produção, com aprovação.
- **e2e 98u:**
  - 403 para a recepção, 400, 422 para o Particular e para vigência antiga;
  - aditivo de 10% futuro: preço da regra, conta depois da vigência atualizada e a anterior não, agendamento novo no preço novo;
  - cobertura com o próximo reajuste; PUT do valor → 422;
  - 409 para número e para data repetidos; 422 para item sem cobertura;
  - preço próprio por item;
  - retroativo: conta aberta atualizada e faturada listada com a diferença;
  - auditoria de contas pelo preço vigente;
  - cancelar volta as contas; 422 para cancelar de novo e para aditivo vigente;
  - lista com as situações e histórico;
  - auditoria;
  - RLS.
