---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, tesouraria, caixa, financeiro, particular, controle-interno]
---
# ADR-042: Tesouraria, caixa da recepção com fechamento cego

## Contexto
O atendimento particular era marcado como pago na tela do Financeiro sem registrar quem recebeu, em qual guichê, nem o dinheiro na gaveta. Não havia como fechar o caixa do dia, explicar diferenças nem separar quem recebe de quem confere — o controle interno básico que a auditoria pede.

## Decisão
- **Caixas** (`cash_registers`): guichês cadastrados pelo admin; desativar só sem turno aberto.
- **Turno** (`cash_sessions`) `CX-AAAA-NNNNNN`:
  - abertura com o troco inicial;
  - **um turno aberto por caixa e por operador** (índices únicos parciais);
  - **só o operador movimenta** o próprio turno (`TURNO_DE_OUTRO_OPERADOR`).
- **Movimentos** (`cash_movements`), só inclusão:
  - **recebimento** do atendimento particular (dinheiro, PIX ou cartão) pelo valor previsto; em dinheiro, informa o valor entregue e o sistema calcula o troco; marca o registro como `particular_pago`;
  - o **pagamento pela tela do Financeiro** passa pelo mesmo serviço e entra no turno aberto de quem recebe (boleto nunca passa pelo caixa); sem turno aberto continua funcionando e aparece no painel como **fora do caixa**;
  - **sangria** (com destino) e **suprimento** (com origem), só em dinheiro; a sangria não passa do dinheiro que deveria estar na gaveta;
  - **estorno** de recebimento com motivo, no próprio turno aberto: devolve o atendimento para `particular_pendente`; bloqueado se o recebimento já foi conciliado no extrato bancário (ADR-039) e se não há dinheiro na gaveta para devolver; um estorno por recebimento.
- **Fechamento cego**: com o turno aberto, a API não mostra o esperado; o operador informa o contado em dinheiro, PIX e cartão; o sistema grava esperado e contado; com diferença, **justificativa obrigatória**. O admin pode fechar o turno esquecido de outro operador.
- **Conferência** por **outra pessoa** (faturamento ou admin; o operador não confere o próprio turno); turno com diferença exige observação da providência.
- **Painel do dia**: recebido por forma, sangrias, soma das diferenças, turnos abertos e a conferir (inclusive de dias anteriores), e os pagamentos particulares do dia **fora do caixa**.

## Alternativas descartadas
- **Exigir turno aberto para qualquer pagamento particular**: quebraria clínicas que ainda não usam o caixa; o painel expõe o que foi recebido fora dele.
- **Desconto e pagamento parcial no caixa**: mudaria o valor previsto do atendimento e o faturamento; fica para uma regra de preço/negociação própria.
- **Aplicações financeiras e saldo de tesouraria**: o saldo bancário já está no Controle Bancário (ADR-039); aplicações não fazem parte do dia a dia da recepção.
- **Separar cartão de débito e crédito**: o Financeiro já usa "cartão"; a conciliação com a adquirente fica para quando houver integração.

## Consequências
- O operador é identificado pelo usuário ou pela chave da estação: uma chave compartilhada por várias pessoas vira um operador só (use login por usuário no caixa).
- Para usar em produção, o admin cadastra os caixas (guichês) na aba Caixa; não há carga de dados.
