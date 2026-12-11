---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, cartao, adquirente, conciliacao, financeiro]
---
# ADR-092: Conferência das vendas da adquirente

## Contexto
A venda no cartão gera recebíveis com a taxa do contrato ([[ADR-082 Recebíveis de cartão]]). O extrato bancário mostra só o crédito líquido, então três problemas passam despercebidos:
- a adquirente cobra uma taxa diferente da contratada;
- a venda foi lançada no sistema com outro valor, outra modalidade ou outro número de parcelas;
- a venda existe só de um lado (passou na maquininha e não foi lançada, ou foi lançada e não passou).

Todas as adquirentes (Stone, Cielo, Rede, PagSeguro, Getnet) exportam o relatório de vendas em CSV, mas cada uma com colunas, separador e formato de número próprios. As APIs de conciliação delas exigem credenciamento e, em geral, plano pago ([[ADR-006 Infraestrutura 100% gratuita]]).

## Decisão
- **Importar o relatório de vendas em CSV** por maquininha (papel faturamento).
  - As colunas são reconhecidas pelo título, sem acento e sem caixa. Os sinônimos cobrem data, NSU, autorização, modalidade/produto/tipo, parcelas/plano, valor bruto, taxa/MDR/tarifa, valor líquido, bandeira e situação/status.
  - O cabeçalho pode ter linhas antes dele.
  - Formatos aceitos:
    - separador `;`, `,` ou tab;
    - números em `1.234,56` ou `1234.56`;
    - data `DD/MM/AAAA` (com ou sem hora) ou `AAAA-MM-DD`.
  - A taxa pode vir em reais ou em `%` sobre o bruto; sem coluna de taxa, ela é o bruto menos o líquido.
  - Ficam de fora, contadas por motivo:
    - vendas canceladas, estornadas ou negadas;
    - Pix, voucher e boleto;
    - linhas sem data (total e rodapé).
  - O mesmo arquivo (SHA-256) de novo dá 409. Num período sobreposto, a linha não duplica: a chave é data, NSU, autorização, valor, parcelas e ocorrência.
- **Conferência** com as vendas do sistema da mesma maquininha: os recebíveis agrupados pelo recebimento, fora os cancelados. Cada venda casa com uma única linha, nesta ordem:
  1. pelo NSU ou código de autorização (zeros à esquerda ignorados), com data a até 1 dia;
  2. por data (±1 dia), valor, parcelas e modalidade;
  3. pela mesma data e valor.
- **Resultado por linha:**
  - *conferida*;
  - *taxa divergente*: a taxa cobrada difere da contratada em 1 centavo ou mais;
  - *divergente*: valor, modalidade ou parcelas diferentes;
  - *só na maquininha*.
  - O relatório também lista as vendas *só no sistema*, apenas nos dias cobertos por algum relatório importado.
- **Resumo:** vendas e bruto do relatório, contagem por situação e taxa cobrada a mais.
- **Resolver:** a linha que não confere pode ser dada como resolvida, com observação (por exemplo, "taxa promocional" ou "chamado aberto"). Conferir de novo mantém as conferidas e as resolvidas.
- **Desfazer importação:** apaga as linhas daquele relatório; as dos outros continuam. O motivo fica na auditoria.
- **Auditoria** de importação, conferência, resolução e desfazer.

## Alternativas consideradas
- **APIs das adquirentes (Stone Conciliação, Cielo EDI, Rede):** exigem credenciamento por estabelecimento e, em geral, contrato ou plano pago, e são uma integração por adquirente. O CSV serve a todas.
- **Layout fixo por adquirente:** quebra quando a adquirente muda o relatório. Reconhecer as colunas pelo título tolera colunas a mais e fora de ordem.
- **Corrigir o sistema automaticamente pela maquininha:** a divergência pode ser erro da adquirente (taxa) ou do lançamento. Por isso a decisão fica com o financeiro, e a resolução registra o porquê.

## Consequências
- **Migration 081:** `card_sale_imports` e `card_sale_lines`, com RLS. Uma venda do sistema casa com no máximo uma linha (índice único parcial).
- **API:**
  - `POST/GET /card/sales/imports`;
  - `POST /card/sales/imports/:id/undo`;
  - `GET/POST /card/sales/reconciliation`;
  - `POST /card/sales/lines/:id/resolve`.
- **Interface:** seção "Conferência das vendas da maquininha" na aba Cartões.
- **e2e 98zk:**
  - permissões e cabeçalho não reconhecido;
  - formato da Cielo, com preâmbulo, valor líquido, cancelada, Pix e total;
  - as quatro situações, a venda só no sistema e a taxa a mais;
  - 409 do mesmo arquivo;
  - segundo formato (vírgula, data ISO, taxa em %) com período sobreposto;
  - resolver (409 duas vezes e 409 para linha conferida), conferir de novo, desfazer, auditoria e RLS.
- **Em produção:** o financeiro baixa o relatório de vendas no portal da adquirente, de preferência semanal, e importa. Se um layout não for reconhecido, acrescentar o título da coluna aos sinônimos.
