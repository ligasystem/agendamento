---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, contabilidade, banco, conciliacao]
---
# ADR-078: Banco × contabilidade

## Contexto
O extrato (ADR-039) e a contabilidade (ADR-055) andam separados:
- a integração lança em Bancos os pagamentos de contas a pagar, os repasses de convênio e as retenções;
- ajustes do extrato (tarifa, rendimento, transferência), o saldo de abertura e o particular recebido no banco não viram lançamento;
- as datas podem cair em meses diferentes (data do pagamento ou do demonstrativo × data do banco).

No fechamento, o contador precisa saber se o saldo de Bancos bate com o extrato e, se não bate, por quê.

## Decisão
- **Consulta** `GET /accounting/reports/bank-reconciliation?competencia=AAAA-MM` (faturamento e admin). Não muda o banco de dados.
  - **Extrato:** soma de todas as contas bancárias abertas até o fim do mês (abertura + lançamentos), com o saldo por conta e a data do último extrato.
  - **Contábil:** saldo da conta de integração `bancos` (1.1.01.002 no plano padrão). Sem essa conta → 422 `SEM_CONTA_BANCOS`.
  - **Diferença:** a que vem de antes, a do mês e a final (final = antes + mês).
- **Itens do mês.** Cada lançamento do extrato procura a contrapartida contábil:
  - **conta paga:** o lançamento de pagamento do título;
  - **repasse de convênio:** os recebimentos dos demonstrativos do crédito, mais a retenção na fonte do crédito;
  - **particular, ajuste, não conciliado e abertura:** um lançamento manual em Bancos de mesmo valor no mês, de preferência na mesma data.
- O que a contrapartida lançou em Bancos no mês abate o valor do extrato. O resto vira item, com o motivo:
  - não conciliado;
  - ajuste sem lançamento;
  - particular no banco (a integração lança em Caixa);
  - abertura sem lançamento;
  - ainda não integrado;
  - lançado em outro mês;
  - contabilizado em Caixa (título baixado como dinheiro);
  - valor diferente.
- Os lançamentos em Bancos no mês que não serviram de contrapartida também viram itens, com o sinal trocado: manual sem extrato, ou sem extrato no mês. São agrupados pelo fato de origem, então lançamento estornado e o estorno dele no mesmo mês se anulam e não aparecem.
- **Por construção, a soma dos itens é a diferença do mês.** Cada lançamento entra uma vez, de um lado ou do outro. O relatório não tem resíduo "não explicado"; a lista é a explicação.
- **Planilha** `…/bank-reconciliation.csv`: saldos, contas bancárias e itens. Fica na auditoria como exportação `contabil_banco`.
- **Tela:** Contabilidade › visão "Banco × contabilidade", com resumo, quadro extrato × contabilidade, totais por motivo e a lista. "Baixar planilha" vale para a visão.

## Alternativas consideradas
- **Uma conta contábil por conta bancária:** o plano padrão tem uma conta de Bancos e a integração lança nela. Separar exigiria mudar a integração e o plano. A comparação total já responde à pergunta do fechamento; o saldo por conta aparece como informação.
- **Gerar os lançamentos que faltam (tarifas, rendimentos):** decidir a conta da despesa ou receita é do contador. O relatório diz o que lançar, e o lançamento manual casa sozinho.
- **Casar só por valor e data, sem as chaves da integração:** erraria nos repasses agrupados e líquidos de retenção. As chaves (título, demonstrativo, retenção do crédito) são exatas.

## Consequências
- Sem migration.
- **e2e 98w:**
  - 403 para a recepção e 400;
  - saldos e identidade das diferenças;
  - itens somam a diferença do mês;
  - tarifa conciliada sem lançamento → item; TED não conciliada → item; particular no banco → item;
  - lançamento manual da tarifa casa e o item some;
  - lançamento manual em Bancos sem extrato → item com sinal trocado;
  - planilha e auditoria.
