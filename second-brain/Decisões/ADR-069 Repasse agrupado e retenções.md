---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, banco, conciliacao, convenios, impostos]
---
# ADR-069: Conciliação de repasse agrupado e líquido de impostos

## Contexto
A conciliação bancária (ADR-039) liga um crédito do extrato a um repasse de convênio só quando o crédito é igual a um único demonstrativo. Na prática, as operadoras pagam de outro jeito:
- vários demonstrativos num crédito só;
- o crédito chega líquido das retenções na fonte. Na PJ prestadora de serviço de saúde, isso costuma ser IR 1,5% e PIS/COFINS/CSLL 4,65%, e às vezes ISS.

Esses créditos ficavam pendentes ou eram classificados como "ajuste", e o repasse continuava aparecendo como "fora do extrato".

## Decisão
- **Vínculo próprio:** a tabela nova `bank_line_insurer_payments` liga um lançamento a um ou mais demonstrativos.
  - Um demonstrativo concilia uma vez só (único por demonstrativo).
  - Os vínculos antigos (`bank_statement_lines.insurer_payment_id`) foram copiados na migration. A coluna fica só para os registros antigos.
- **Retenções no lançamento:** quatro colunas, `withheld_ir`, `withheld_pcc`, `withheld_iss` e `withheld_other`, com valor zero ou maior.
  - Só podem ter valor em repasse de convênio.
  - A regra é: crédito = soma dos demonstrativos − retenções, com tolerância de 1 centavo.
  - Todos os demonstrativos têm de ser do mesmo convênio, estar registrados (não estornados) e ainda não conciliados.
- **Sugestões para um crédito.** Os demonstrativos considerados são os de até 5 dias de diferença, ainda não conciliados:
  1. um demonstrativo com o valor exato;
  2. dois ou mais demonstrativos do mesmo convênio somando o valor exato (combinações de até 12 por convênio);
  3. com retenção: um demonstrativo, ou todos os do convênio com crédito no mesmo dia, com bruto acima do crédito e diferença de até 15% do bruto (`RETENCAO_MAX`).
  - Os exatos vêm primeiro.
- **Automática:** só concilia os exatos e sem ambiguidade. Nenhum demonstrativo pode servir a dois lançamentos.
  - Com retenção, a conciliação é sempre à mão, porque o valor de cada imposto vem do informe de pagamento da operadora.
  - A tela sugere IR 1,5% e PIS/COFINS/CSLL 4,65% do bruto, e o resto em "outras". A pessoa confere e ajusta.
- **Estorno protegido:** demonstrativo conciliado no banco não pode ser estornado (409 `REPASSE_CONCILIADO`). É preciso desfazer a conciliação antes.

## Alternativas consideradas
- **Lançar a retenção como ajuste "imposto":** o ajuste é uma linha do extrato, e a retenção não aparece no extrato. É a diferença entre o bruto e o líquido de um crédito.
- **Guardar as retenções no demonstrativo:** a operadora informa a retenção por pagamento, não por guia. O crédito é a unidade que o banco mostra.
- **Conciliar automaticamente com retenção estimada:** a alíquota muda por contrato, município e regime. Errar o imposto retido atrapalha a apuração. Melhor conferir.

## Consequências
- Migration 065: tabela `bank_line_insurer_payments` com RLS, retenções no lançamento, CHECK da conciliação refeito e vínculos antigos copiados.
- e2e 98n:
  - sugestão agrupada exata e com retenção;
  - automática só para a exata;
  - 422 sem as retenções ou com retenções que não fecham;
  - 409 para demonstrativo já conciliado e para estorno de demonstrativo conciliado;
  - 422 para convênios diferentes;
  - desfazer libera os demonstrativos;
  - isolamento por RLS.
- A seção 11zh (conciliação simples) continua passando.
