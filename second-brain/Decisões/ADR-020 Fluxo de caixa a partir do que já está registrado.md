---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, financeiro, fluxo-de-caixa]
---
# ADR-020: Fluxo de caixa a partir do que já está registrado

## Contexto
O financeiro já registra o que entra e o que sai, mas em telas separadas:
- contas a pagar ([[ADR-016 Contas a pagar a partir do pedido recebido]]);
- demonstrativos de convênio ([[ADR-018 Retorno de convênio e saldo a receber]]);
- pagamento particular.

Faltava a visão de caixa: quanto entrou e saiu, quanto ainda vai entrar e sair, e em que dia o saldo fica apertado.

## Decisão
- **Só leitura, sem tabela nova e sem migration.** O fluxo é calculado na hora sobre o que já existe, então não há dado duplicado para ficar dessincronizado.
- **Realizado:**
  - entrada de convênio na data do crédito do demonstrativo (estornados não contam);
  - particular pago na data do pagamento;
  - conta paga na data e pelo valor efetivamente pagos.
- **Previsto (de hoje em diante):**
  - conta a pagar em aberto pelo vencimento;
  - saldo a receber de convênio (mesma regra do Retorno: faturado − pago − glosa retida), datado pelo **prazo médio** que aquele convênio levou do faturamento ao crédito nos pagamentos já registrados. Sem histórico, vale **30 dias**.
- **Atrasado fica fora da curva:** conta vencida e não paga, convênio que passou do prazo médio e particular realizado e não cobrado aparecem num resumo à parte. Não se inventa uma data para dinheiro atrasado.
- **Saldo inicial informado na consulta:** o sistema não tem saldo bancário nem conciliação. O saldo acumulado parte do valor digitado (padrão 0).
- **Período:** padrão do dia 1º do mês corrente, 60 dias; no máximo 1 ano.
- **Acesso:** faturamento e admin (`GET /api/v1/cash-flow`). Aba **Fluxo de caixa**, que liga Financeiro → Fluxo de Caixa no menu.

## Consequências
- A previsão de convênio é uma estimativa que melhora conforme os demonstrativos são registrados.
- Saídas fora de Contas a pagar (folha, retiradas) só aparecem se forem lançadas lá.
- Conciliação bancária e saldo por conta ficam para quando houver integração com banco.
