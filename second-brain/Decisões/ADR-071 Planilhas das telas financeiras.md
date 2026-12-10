---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, banco, contabilidade, exportacao, lgpd]
---
# ADR-071: Planilhas (CSV) das telas financeiras

## Contexto
O painel do faturamento, a análise de glosas, o extrato conciliado e as retenções na fonte (ADR-067 a 070) saem do sistema para a diretoria, o contador e a negociação com o convênio. Até aqui, só dava para copiar da tela.

## Decisão
- **Uma rota `.csv` por tela, com os mesmos filtros da tela:**
  - `GET /faturamento/painel.csv`: uma linha por convênio e o total.
  - `GET /faturamento/glosas/analise.csv?dimensao=motivo|convenio|procedimento|profissional|mes`.
  - `GET /bank/accounts/:id/statement.csv`: lançamentos com saldo, conciliação, bruto do repasse e retenções.
  - `GET /accounting/reports/withholdings.csv?nivel=convenio|creditos`.
- **Mesmos números da tela:** a planilha chama o mesmo serviço que a tela e só formata. Não há segunda consulta que possa divergir.
- **Formato:**
  - separador ";", vírgula decimal, BOM UTF-8 e CRLF, para abrir direto no Excel em pt-BR;
  - nome do arquivo com o período;
  - cabeçalho `x-total-linhas`.
- **Proteção contra fórmula:** texto que começa com = + - @ ganha um apóstrofo. Número fica número, inclusive negativo. Antes, `-1234,56` virava `'-1234,56` e o Excel lia como texto.
  - A função `celula` saiu de `gestao.ts` para `src/lib/csv.ts`, junto com `paraCsv`. Os relatórios antigos (BPA, APAC, AIH, relatórios gerenciais) usam a mesma função.
- **Auditoria:** toda exportação gera `entity = exportacao`, com qual planilha, os filtros e o número de linhas. O extrato pode citar pacientes (particular), e a análise cita profissionais (LGPD).
- **Acesso:** faturamento e admin, como as telas.

## Alternativas consideradas
- **XLSX:** precisa de biblioteca e não acrescenta nada para tabela simples. O CSV abre no Excel, no LibreOffice e no Google Planilhas.
- **Exportar no navegador a partir do JSON da tela:** não fica na auditoria e duplica a formatação.

## Consequências
- e2e 98p:
  - 403 para a recepção;
  - painel com cabeçalho, linha por convênio, total, BOM, nome e `x-total-linhas`;
  - glosas por motivo (Tabela 38 e sugestão) e por procedimento, com 400 para dimensão inválida;
  - extrato com número negativo e retenções;
  - retenções por convênio e por crédito;
  - auditoria de cada exportação.
