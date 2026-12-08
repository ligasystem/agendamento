---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, compras, estoque, farmacia]
---
# ADR-015: Compras com entrada pelo ledger do estoque

## Contexto
O estoque já reservava e baixava itens por agendamento e avisava `inventory.low_stock`, mas a reposição era feita fora
do sistema, com entrada manual. Sem pedido de compra não há aprovação, preço nem rastreio de nota fiscal e lote.

## Decisão
- Migration 016: `suppliers` (CNPJ validado, único por hospital), `purchase_orders` (código `PC-AAAA-000001`, contador
  próprio) e `purchase_order_items` (quantidade, preço da cotação e quantidade recebida).
- Fluxo: solicitado (farmácia) → aprovado (só admin, exige fornecedor ativo e preço de todos os itens) → enviado
  (previsão de entrega, alerta de atraso) → recebido parcial/recebido. Farmácia cancela só o que não foi aprovado.
- O recebimento (nota fiscal, lote, validade) dá **entrada no estoque pelo mesmo ledger** (`inventory_movements`
  tipo `entrada`, com o código do pedido e a NF na nota). Não dá para receber mais do que o pedido.
- Sugestão de compra: disponível abaixo do mínimo; repor até 2× o mínimo, descontando o que já está pedido e não chegou.
- Cotação com vários fornecedores fica fora: o admin registra o vencedor e os preços na aprovação.

## Consequências
- O estoque tem um só caminho de entrada auditável (manual ou por pedido), sempre no ledger.
- Contas a pagar não é gerado aqui; o pedido recebido é a base para o módulo financeiro, quando existir.
- [[ADR-004 Outbox transacional para webhooks]]
