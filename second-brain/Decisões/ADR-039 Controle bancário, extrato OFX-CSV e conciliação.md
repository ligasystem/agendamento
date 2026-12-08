---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, banco, conciliacao, ofx, financeiro, fluxo-de-caixa]
---
# ADR-039: Controle bancário, extrato OFX/CSV e conciliação

## Contexto
O sistema registra contas pagas, repasses de convênio e pagamentos particulares, mas não sabia se o dinheiro saiu ou entrou de fato no banco. O fluxo de caixa pedia o saldo inicial a quem consultava. Sem conciliação, pagamento lançado duas vezes, repasse que não caiu e tarifa não prevista passam despercebidos.

## Decisão
- **Contas bancárias** (`bank_accounts`):
  - dados: banco, agência, conta e apelido, sem duplicar;
  - saldo de abertura numa data; lançamentos anteriores a ela são ignorados na importação;
  - o administrador cadastra e desativa; não desativa com lançamento pendente.
- **Extrato** (`bank_statement_lines`, valor com sinal):
  - importação em **OFX** (blocos STMTTRN, com ou sem tags de fechamento) ou **CSV** (`data;descrição;valor`, data dd/mm/aaaa ou ISO, valor 1.500,00 ou 1500.00; cabeçalho e linhas de saldo são ignorados);
  - **não duplica**: o identificador (FITID do OFX ou, sem ele, um hash de data, valor, descrição e ordem no arquivo) é único por conta; reimportar o mesmo período é seguro;
  - lançamento manual para o que não veio no arquivo; data futura recusada;
  - limite de 250 mil caracteres por importação (o limite do corpo da API).
- **Conciliação** de cada lançamento com um destes:
  - **conta a pagar paga**: saída de mesmo valor;
  - **repasse de convênio**: entrada igual à soma paga do demonstrativo;
  - **particular pago**: entrada igual ao valor;
  - **ajuste**: tarifa, rendimento, transferência entre contas, imposto, estorno ou outros (outros exige observação; tarifa e imposto são saídas, rendimento é entrada).
- **Regras da conciliação**:
  - o valor tem de ser exatamente igual e o sinal, compatível;
  - o título tem de estar pago ou registrado, não estornado;
  - um título concilia uma vez só (índices únicos parciais no banco);
  - desfazer exige motivo, que vai para a auditoria.
- **Sugestões** por valor igual e data a até 5 dias, da mais próxima para a mais distante.
- **Conciliação automática** só quando o par é **único dos dois lados**: o lançamento tem um candidato e o candidato só serve a ele. Os ambíguos ficam para a mão.
- **Saldo** = abertura + lançamentos; extrato do período com saldo inicial, corrido e final.
- **Pendências**:
  - lançamentos sem conciliação;
  - contas pagas (exceto em dinheiro) e repasses registrados há mais de 5 dias, desde a abertura da conta mais antiga, sem lançamento em nenhum extrato.

## Alternativas descartadas
- **Integração direta com o banco (Open Finance, API do banco)**: exige contrato, certificado e custo, contra a regra de manter o projeto 100% gratuito; o arquivo OFX/CSV todo banco oferece.
- **Conciliar por aproximação de valor**: diferença de centavos esconde erro; o ajuste explícito é auditável.
- **Um lançamento para vários títulos (pagamento em lote)**: fica para depois; hoje o lote é registrado como títulos separados ou ajuste com observação.

## Consequências
- O fluxo de caixa continua com saldo inicial informado; uma próxima etapa pode usar o saldo das contas.
- Para usar em produção, o administrador cadastra as contas com o saldo de abertura e o faturamento importa o extrato periodicamente.
