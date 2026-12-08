---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, financeiro, contas-a-pagar, compras]
---
# ADR-016: Contas a pagar a partir do pedido recebido

## Contexto
Compras ([[ADR-015 Compras com entrada pelo ledger do estoque]]) registra o que chegou e por quanto, mas o pagamento ao
fornecedor e as demais despesas (luz, serviços, impostos) ficavam em planilha, sem vencimento nem baixa.

## Decisão
- Migration 017: `payables`, um título por parcela, com categoria, documento (NF, boleto), vencimento, situação
  (aberto → pago ou cancelado) e os dados do pagamento (data, valor pago, forma, comprovante, quem pagou).
- **Do pedido:** só pedido encerrado (recebido, ou cancelado com parte recebida). O valor é a soma de
  quantidade recebida × preço aprovado, e não o total pedido. Um pedido gera um único conjunto de parcelas (índice único
  enquanto não cancelado; 409 `PEDIDO_JA_LANCADO`). Pedido ainda em recebimento parcial é recusado, para não pagar duas vezes.
- **Avulso:** descrição, categoria, fornecedor opcional.
- **Parcelas:** o valor informado é o total, dividido em centavos com o arredondamento na 1ª parcela; vencimentos
  mensais, ajustando para o fim do mês (31/01 → 28/02).
- **Pagamento:** registrado depois de feito (data futura recusada), com valor pago próprio para juros ou desconto.
- **Papéis:** o financeiro é o papel faturamento. Cancelar título é só do admin.
- Painel: em aberto, vencido, vence em 7 dias, pago no mês e a lista de pedidos recebidos ainda sem título.

## Consequências
- Não há integração bancária (remessa/retorno CNAB) nem conciliação de extrato: a baixa é manual, por ora.
- Sem aprovação de pagamento em dois níveis: a aprovação de valor já acontece no pedido de compra (admin).
- Contas a receber fica no faturamento de convênio, glosas e APAC, que já existem.
