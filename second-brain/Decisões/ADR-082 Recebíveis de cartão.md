---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, financeiro, cartao, banco, contabilidade, fluxo-de-caixa]
---
# ADR-082: Recebíveis de cartão

## Contexto
O caixa (ADR-042) registra o recebimento particular no cartão como se o dinheiro tivesse entrado. Na prática:
- a adquirente paga depois (débito em D+1, crédito em D+30, parcelado mês a mês), já sem a taxa;
- o fluxo de caixa mostra a entrada no dia da venda e pelo bruto;
- no extrato, o crédito da maquininha não tem com o que conciliar e vira ajuste;
- a contabilidade lança o particular em Caixa e não registra a taxa.

## Decisão
- **Maquininha** (`card_acquirers`, cadastro do admin):
  - nome e conta bancária onde cai o crédito (opcional);
  - taxa (%) e prazo (dias corridos) do débito e do crédito à vista;
  - taxa, dias por parcela e máximo de parcelas do parcelado.
  - Mudanças valem para as próximas vendas.
- **Venda no cartão** (caixa ou tela do Financeiro):
  - com maquininha ativa cadastrada, exige a maquininha e a modalidade (422 `INFORME_A_MAQUININHA`), com parcelas de 2 até o máximo e o NSU opcional;
  - sem nenhuma maquininha, segue como antes, sem recebível.
- **Recebível** (`card_receivables`), um por parcela:
  - parcelas em centavos (a diferença vai na 1ª);
  - taxa = bruto × % arredondado, líquido = bruto − taxa;
  - data prevista = venda + prazo (no parcelado, a parcela k em k × dias por parcela), passada para a segunda quando cai no fim de semana (feriados não são considerados).
- **Estorno** do recebimento no caixa: cancela os recebíveis previstos. Com parcela já recebida no banco → 409 `CARTAO_JA_RECEBIDO`.
- **Conciliação** (`match_kind = 'cartao'`):
  - o crédito no extrato concilia recebíveis previstos de uma maquininha cujo líquido soma exatamente o crédito;
  - sugestões: os de uma maquininha numa mesma data prevista (até 5 dias de diferença) ou um recebível só. A conciliação automática usa o par único.
  - Recebível conciliado fica "recebido" na data do extrato. Desfazer devolve a "previsto".
  - Recebível previsto há mais de 5 dias sem crédito entra nas pendências do controle bancário.
- **Agenda** `GET /card/receivables`: a receber, atrasados, recebidos e cancelados, por maquininha. O resumo traz a receber, atrasado, o que cai em 7 dias, o recebido no mês e as taxas das vendas do mês (% efetivo).
- **Fluxo de caixa:** a venda com recebível sai do "Particular" e entra como "Cartão <maquininha>" pelo líquido, na data do crédito (realizado) ou na prevista (previsto). O atrasado de cartão aparece no resumo.
- **Contabilidade:**
  - venda: D Cartões a receber (1.1.02.003), C Receita de particulares;
  - crédito conciliado: D Bancos (líquido) + D Taxas de cartão (5.3.01.002), C Cartões a receber (bruto);
  - conciliação desfeita ou refeita: estorno;
  - no banco × contabilidade (ADR-078), o crédito de cartão casa com o próprio lançamento.
  - Plano já carregado: "Completar plano padrão" cria as duas contas.
- **Tela:**
  - aba "Cartões": resumo, maquininhas (o admin cria, edita e ativa ou desativa) e agenda;
  - na venda no cartão (Caixa e Financeiro), um passo com maquininha, modalidade, parcelas e NSU;
  - na conciliação do extrato, o tipo "Cartão".

## Alternativas consideradas
- **Importar a agenda da adquirente (arquivo EDI ou API de Stone, Cielo, Rede):** cada uma tem formato e credenciais próprios. A previsão pelo contrato resolve sem integração. O EDI pode vir depois para conferir as taxas.
- **Antecipação de recebíveis:** muda a data e a taxa depois da venda. O crédito antecipado não casa exato e fica para ajuste manual. Fora do escopo.
- **Conciliar com diferença (taxa diferente do contrato):** aceitar diferença esconderia cobrança errada da adquirente. Exige soma exata. A diferença se resolve corrigindo a taxa da maquininha ou com um ajuste no extrato.

## Consequências
- **Migration 071:** `card_acquirers` e `card_receivables`, com RLS e grants só para o app e o worker. O extrato aceita `match_kind = 'cartao'` nas checagens.
- **e2e 98za:**
  - 403 e 400; 409 no nome repetido;
  - 422 sem maquininha, parcelas demais ou cartão em outra forma;
  - débito no caixa e parcelado 3x no Financeiro, com valores e datas;
  - estorno cancela; agenda e resumo;
  - sugestão e conciliação do crédito, 422 no valor diferente;
  - 409 ao estornar a venda recebida; desfazer;
  - integração contábil e fluxo de caixa pelo líquido;
  - maquininha desativada; auditoria e RLS.
- A conferência do caixa continua pelo bruto do cartão (o comprovante da maquininha).
