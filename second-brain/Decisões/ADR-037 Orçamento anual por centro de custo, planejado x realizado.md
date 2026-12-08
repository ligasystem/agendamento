---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, orcamento, centro-de-custo, financeiro, planejamento]
---
# ADR-037: Orçamento anual por centro de custo, planejado x realizado

## Contexto
Com os centros de custo e o rateio das contas ([[ADR-036 Custos por absorção, rateio e custo por procedimento]]), o sistema já sabe quanto cada setor gasta e fatura. Ainda falta a meta: quanto cada setor **deveria** gastar e faturar em cada mês, e o aviso quando o realizado se afasta disso.

## Decisão
- **Um orçamento por ano** (`budgets`):
  - nasce em rascunho;
  - base zero, ou o realizado do ano anterior mês a mês com reajuste percentual (de −50% a +100%);
  - exige centros de custo cadastrados (`SEM_CENTROS`).
- **Linhas por centro e mês** (`budget_lines`):
  - despesa prevista para todos os centros; receita prevista só para os produtivos (`RECEITA_SO_PRODUTIVO`);
  - a gravação troca os 12 meses do centro de uma vez; a tela também aceita um valor anual dividido igualmente;
  - cada alteração vai para a auditoria com o total antes e depois.
- **Aprovação e reabertura**:
  - só o administrador aprova; orçamento vazio não é aprovado (`ORCAMENTO_VAZIO`);
  - aprovado fica travado (`ORCAMENTO_APROVADO`);
  - reabrir exige motivo de pelo menos 10 caracteres, registrado na auditoria.
- **Realizado calculado na hora**, a partir do relatório de custos de cada competência:
  - **despesa = custo direto do centro** (contas rateadas mais materiais ao custo médio), **antes da absorção**, porque o orçamento cobra de quem gasta; o custo de apoio absorvido continua no relatório de custos;
  - receita = receita prevista dos atendimentos realizados;
  - acumulado até o mês corrente; ano passado completo; ano futuro sem realizado.
- **Situação por centro**:
  - `acima`: despesa acima de 110% do orçado até o mês (ou gasto sem orçamento);
  - `atencao`: despesa entre 100% e 110%;
  - `abaixo`: receita abaixo de 90% do orçado.
- **Pendências visíveis**: contas sem rateio no período (não entram no realizado) e itens baixados sem preço de compra.

## Alternativas descartadas
- **Guardar o realizado em tabela**: duplicaria o relatório de custos e ficaria desatualizado quando uma conta é rateada depois.
- **Versões do orçamento (original, revisado)**: a reabertura auditada cobre a revisão sem multiplicar tabelas; se a clínica precisar comparar versões, entra depois.
- **Orçamento por categoria de despesa dentro do centro**: o rateio é por conta, não por categoria; o detalhe por centro é o que o gestor de cada setor controla.

## Consequências
- O realizado só é confiável com as contas do mês rateadas; a tela avisa quanto ficou de fora.
- Para usar em produção, o faturamento cria o orçamento do ano (de preferência a partir do realizado do ano anterior), ajusta por centro e o administrador aprova.
