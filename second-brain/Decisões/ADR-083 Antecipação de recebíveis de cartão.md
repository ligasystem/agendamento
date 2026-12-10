---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, financeiro, cartao, banco, contabilidade, fluxo-de-caixa]
---
# ADR-083: Antecipação de recebíveis de cartão

## Contexto
Com os recebíveis de cartão ([[ADR-082 Recebíveis de cartão]]), a clínica que antecipa com a adquirente recebe de uma vez um valor menor que a soma dos recebíveis. Esse crédito não casa com nenhum recebível: ficava para ajuste manual, os recebíveis continuavam "a receber" e o custo da antecipação não aparecia em lugar nenhum.

## Decisão
- **Antecipação** (`card_advances`, papel faturamento):
  - reúne recebíveis previstos de **uma** maquininha: os escolhidos (`ids`) ou todos os previstos até uma data (`ate`);
  - só entra recebível previsto para **depois** da data do crédito (422 `RECEBIVEL_VENCIDO`); recebido, cancelado ou já antecipado → 409;
  - data do crédito: hoje por padrão, levada ao próximo dia útil; data passada → 422;
  - **desconto** em reais (`desconto`) ou pela **taxa ao mês** (`taxa_mes`): Σ líquido × taxa × dias até a data prevista ÷ 30. Desconto ≥ antecipado → 422;
  - `simular: true` devolve o cálculo sem gravar (antecipado, desconto, creditado, prazo médio ponderado e custo efetivo).
- **Recebíveis antecipados** continuam "previstos", com `advance_id`: saem do "a receber" e do "atrasado" da agenda e aparecem como "antecipado"; o resumo mostra o antecipado em aberto.
- **Estorno da venda** com parcela em antecipação aberta → 409 `CARTAO_ANTECIPADO` (cancele a antecipação antes).
- **Cancelamento** (`POST /card/advances/:id/cancel`, com motivo): só antes do crédito; os recebíveis voltam a previstos nas datas originais. Creditada → 409 `ANTECIPACAO_RECEBIDA`.
- **Conciliação** (tipo `antecipacao`, gravada como `match_kind = 'cartao'`):
  - o crédito deve ser exatamente o valor creditado da antecipação;
  - liquida a antecipação e todos os recebíveis dela na data do extrato;
  - a sugestão traz a antecipação em aberto com o mesmo valor; recebível antecipado não concilia avulso (409 `RECEBIVEL_ANTECIPADO`) nem aparece nas sugestões de cartão;
  - desfazer reabre a antecipação e devolve os recebíveis a previstos (antecipados).
- **Contabilidade:** o crédito vira D Bancos (creditado) + D Taxas de cartão (taxas dos recebíveis) + D **Antecipação de recebíveis de cartão** (5.3.01.003, desconto), C Cartões a receber (bruto). Plano já carregado: "Completar plano padrão" cria a conta.
- **Fluxo de caixa:** a antecipação entra como "Antecipação cartão <maquininha>" pelo valor creditado, na data do crédito (realizado) ou na prevista (previsto); os recebíveis antecipados saem do previsto do cartão. Antecipação em aberto com crédito atrasado entra no atrasado de cartão.
- **Pendências do controle bancário:** antecipação em aberto há mais de 5 dias sem crédito conta como cartão não encontrado.
- **Tela:** na aba "Cartões", "Antecipar recebíveis" (maquininha, data limite, data do crédito, taxa ou valor), com confirmação mostrando a simulação; lista de antecipações com cancelamento. No extrato, o tipo "Antecipação de cartão".

## Alternativas consideradas
- **Marcar os recebíveis como recebidos na hora da antecipação:** o dinheiro ainda não caiu; o banco ficaria sem par e a contabilidade lançaria antes do crédito.
- **Taxa de antecipação no cadastro da maquininha:** a taxa muda a cada proposta da adquirente. Informar na operação é mais fiel.
- **Antecipação parcial de um recebível:** as adquirentes antecipam parcelas inteiras; dividir o recebível complicaria a conciliação sem ganho.

## Consequências
- **Migration 072:** `card_advances` (RLS, grants só para o app e o worker) e `card_receivables.advance_id`. O extrato não muda: reaproveita `match_kind = 'cartao'`.
- **e2e 98zb:** 403 e 400; simulação com taxa ao mês sem gravar; 409/422 de recebível recebido, desconto e data; criação; agenda com "antecipado"; 422 sem recebíveis; 409 no estorno da venda; cancelamento e 409 repetido; estorno liberado; antecipação por ids com desconto em reais; 409 no recebível avulso; sugestão; conciliação, 409 ao cancelar creditada, desfazer e refazer; integração contábil; fluxo de caixa; auditoria e RLS.
