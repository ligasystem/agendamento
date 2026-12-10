---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, financeiro, fluxo-de-caixa, banco, convenio]
---
# ADR-073: Fluxo de caixa pelo banco

## Contexto
O fluxo de caixa (ADR-020) foi feito quando o sistema ainda não tinha banco. Por isso, o saldo inicial era digitado e o prazo de cada convênio era a média, de todo o histórico, entre o faturamento e a data de crédito informada no demonstrativo. Desde então vieram:
- o controle bancário com extrato (ADR-039);
- a conciliação do repasse, inclusive agrupado e líquido de impostos (ADR-069).

Com isso, o sistema sabe o saldo real e o dia em que o dinheiro caiu.

## Decisão
- **Saldo inicial:** sem valor digitado, é o das contas bancárias ativas no início do dia `de`: abertura + lançamentos anteriores do extrato.
  - Conta aberta depois de `de` não tem saldo conhecido nessa data. Fica de fora e é listada em `contas_abertas_depois`.
  - Sem conta bancária, o saldo é 0 e a origem é `nenhum`; a tela pede para informar o saldo.
  - O valor digitado continua prevalecendo (origem `informado`).
  - A resposta traz `saldo_inicial_origem`, com cada conta e até quando o extrato foi importado.
- **Data do crédito do convênio:** com o repasse conciliado no banco (`bank_line_insurer_payments`), vale a data do lançamento do extrato; senão, a do demonstrativo.
  - Vale para a entrada realizada do fluxo, para o prazo do fluxo e para o prazo médio do painel do faturamento.
  - A expressão `DATA_CREDITO` é uma só, em `fluxoCaixa.ts`.
- **Prazo para prever:** mediana dos itens pagos com crédito nos últimos 12 meses.
  - Um pagamento muito atrasado ou um acerto antigo não distorce a previsão.
  - Sem pagamento em 12 meses, o prazo continua sendo o padrão de 30 dias.
  - A tela mostra a mediana, a média ao lado, quantos pagamentos entraram e quantos usaram a data do banco.
  - O painel do faturamento continua com a média do período, porque é um indicador do que aconteceu, não uma previsão.
- **Campo de valor em reais:** `reaisCampo` aceita "1.234,56". Antes, o ponto de milhar dava NaN, e o fluxo recusava o saldo digitado.

## Alternativas consideradas
- **Média aparada ou ponderada pelo valor:** mais difícil de explicar para quem confere. A mediana é "metade paga antes disso".
- **Saldo pelo razão contábil de bancos (ADR-055):** depende de a integração contábil estar em dia. O extrato é o que o banco diz.

## Consequências
- Sem migration.
- e2e 98r:
  - saldo inicial = saldo das contas no início do período;
  - o valor digitado prevalece;
  - conta aberta depois do início fica de fora;
  - repasse conciliado entra na data do banco, mesmo que o demonstrativo diga outra;
  - prazo = mediana dos últimos 12 meses, sem o pagamento de 400 dias atrás, com a média e a contagem pela data do banco.
