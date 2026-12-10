---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, contabilidade, impostos, convenios, banco]
---
# ADR-070: Retenções na fonte na contabilidade

## Contexto
Desde o ADR-069, a conciliação registra as retenções na fonte do repasse de convênio (IR, PIS/COFINS/CSLL, ISS, outras). A contabilidade (ADR-055) ainda lançava o demonstrativo inteiro em bancos, embora o banco tenha recebido o líquido. A retenção é um crédito do hospital a compensar na apuração e precisa estar no balanço. A conferência com o informe de rendimentos de cada fonte pagadora também pede um relatório.

## Decisão
- **Fato de integração `retencao_convenio`:** nasce de cada lançamento do extrato conciliado como repasse com retenção.
  - Data: o dia do crédito.
  - Partidas: D "Tributos retidos na fonte a compensar" (chave `tributos_retidos`, conta 1.1.04.001 do plano padrão) e C bancos.
  - O demonstrativo continua entrando bruto (D bancos, C receita de convênios). Assim a receita fica bruta, bancos fica com o líquido e a retenção vira ativo.
- **Referência do fato:** o lançamento do extrato mais o instante da conciliação.
  - Se a conciliação é desfeita, ou refeita com outros valores, o lançamento antigo entra nos estornos pendentes e o novo nos fatos. Não precisa guardar versão.
- **Plano já carregado:** o plano padrão ganhou "1.1.04 Tributos a recuperar" e "1.1.04.001 Tributos retidos na fonte a compensar".
  - Para os planos já carregados, há "Completar plano padrão" (admin). Ele acrescenta as contas do padrão que faltam, pelo código e com a conta-mãe, e liga as chaves de integração livres.
  - Ele não mexe em contas existentes, a não ser para ligar uma chave livre a uma analítica ativa sem chave.
  - Uma conta-mãe analítica que já recebeu lançamentos não vira sintética.
  - Enquanto a chave não tem conta, a integração da competência que tem retenção pede a conta (422 `INTEGRACAO_SEM_CONTA`), como as outras chaves.
- **Relatório "Retenções na fonte":** `GET /accounting/reports/withholdings?de&ate`, por competência.
  - Por competência e convênio (com o registro ANS da fonte pagadora): créditos, bruto, IR, PIS/COFINS/CSLL, ISS, outras, total retido e líquido. Depois, a lista dos créditos.
  - Na tela, vai do início do ano até a competência escolhida, porque o informe e a compensação são anuais.

## Alternativas consideradas
- **Lançar a receita pelo líquido:** subavalia a receita e some com o crédito tributário.
- **Uma conta por tributo (IRRF, CSRF, ISS):** o plano padrão fica com uma conta só. O relatório separa por tributo, e quem quiser detalhar cria as contas e troca a integração.
- **Recarregar o plano padrão:** só funciona com o plano vazio e apagaria o que foi ajustado. Completar é aditivo.

## Consequências
- Migration 066: nova origem `retencao_convenio` no CHECK de `accounting_entries`.
- Rotas novas:
  - `POST /accounting/accounts/default/complete` (admin);
  - `GET /accounting/reports/withholdings` (faturamento).
- e2e 98o:
  - plano sem a conta: painel e 422 na integração;
  - completar (403 para faturamento, cria as duas contas, idempotente);
  - lançamento D/C;
  - estorno ao refazer a conciliação, com o saldo mantido;
  - relatório por convênio;
  - 403 para a recepção.
