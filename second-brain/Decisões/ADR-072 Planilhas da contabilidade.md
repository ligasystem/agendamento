---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, contabilidade, exportacao]
---
# ADR-072: Planilhas da contabilidade

## Contexto
O contador do hospital recebe todo mês o diário, o balancete, o razão das contas que vai conferir, a DRE e o balanço (ADR-055). As telas existiam, mas não havia como baixá-las. As planilhas do faturamento e do banco já seguem um formato com auditoria (ADR-071).

## Decisão
- **Rotas:** uma `.csv` por relatório, com os mesmos filtros e o mesmo serviço da tela. Acesso: faturamento e admin.
  - `GET /accounting/entries.csv?competencia=&origem=`: livro diário com uma linha por partida (data, lançamento, origem, histórico, conta, débito, crédito, complemento, situação e motivo do estorno). Os estornados aparecem com quem estornou, para o contador ver o par.
  - `GET /accounting/reports/trial-balance.csv?de=&ate=`: balancete das contas com movimento, mais a linha TOTAL que mostra se débitos = créditos.
  - `GET /accounting/reports/ledger.csv?conta_id=&de=&ate=`: razão entre as linhas "Saldo anterior" e "Saldo final". Conta sintética → 422, como na tela.
  - `GET /accounting/reports/income.csv?de=&ate=`: DRE em linhas (grupo, conta e subtotal), na ordem da tela, com resultado e margem.
  - `GET /accounting/reports/balance-sheet.csv?competencia=`: ativo, passivo e PL com o resultado do exercício, os totais e a linha "passivo + PL", que diz se fecha com o ativo.
- **Tela:** um botão "Baixar planilha" na barra da contabilidade baixa a visão aberta. O diário respeita o filtro de origem, e o razão, a conta escolhida. O botão some no plano de contas, nas competências e nas retenções, que têm os próprios botões.
- **Código de conta é texto:** `celula` converte numeric do pg que chega como texto ("850.00") em número, mas isso transformaria a conta "4.1" em 4,1. A coluna agora pode ser marcada como `'texto'` em `Coluna<T>`, e as colunas de código de conta usam essa marca. O comportamento antigo das outras exportações não muda.
- **Auditoria:** `entity = exportacao` com `contabil_diario`, `contabil_balancete`, `contabil_razao` (com o código da conta), `contabil_dre` e `contabil_balanco`.

## Alternativas consideradas
- **SPED ECD, o leiaute oficial do livro diário digital:** exige escrituração completa (termos de abertura e encerramento, assinatura digital) e fica com o contador, que importa as planilhas no sistema dele.
- **Um arquivo com todas as abas (XLSX):** precisa de biblioteca. Cinco CSVs simples resolvem.

## Consequências
- e2e 98q:
  - recepção → 403;
  - diário com filtro de origem e o par estornado;
  - balancete com o código "1.1" como texto e o total que fecha;
  - razão com os saldos e 422 para conta sintética;
  - DRE com o mesmo resultado da tela;
  - balanço que fecha;
  - competência inválida → 400;
  - auditoria.
