---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, custos, convenio, negociacao]
---
# ADR-074: Margem por convênio

## Contexto
O hospital tinha as peças, mas não a conta que importa na renegociação da tabela: quanto cada convênio deixa depois da glosa e do custo.
- **Custos (ADR-036):** custo por procedimento, mas a margem só contra o preço particular.
- **Painel do faturamento e análise de glosas (ADR-067, ADR-068):** faturado, glosado e recebido, mas sem o custo.

## Decisão
- **Base:** atendimentos realizados nas competências, pela data do atendimento no fuso do hospital, com conta não cancelada nem negada. É a mesma base da receita na tela de Custos.
- **Valores por atendimento:**
  - **receita prevista** = valor da conta + coparticipação;
  - **glosa perdida** = glosa retida (glosado − recuperado) fora de disputa;
  - **em disputa:** fica à parte;
  - **receita líquida** = receita prevista − glosa perdida;
  - **recebido** = repasses registrados no convênio, ou o valor do particular pago;
  - **custo** = custo estimado do procedimento na competência, pelo relatório de custos (material padrão × custo médio + custo indireto do centro por atendimento);
  - **margem** = receita líquida − custo;
  - **margem se perder a disputa** = margem − em disputa (o pior caso).
- **Agrupamento:**
  - por convênio (o particular, com ou sem convênio "particular", vira "Particular");
  - por procedimento dentro do convênio;
  - por procedimento em todos os convênios;
  - lista dos procedimentos com prejuízo.
  - Tudo ordenado da pior margem para a melhor: o que está dando prejuízo aparece primeiro.
- **Período:** de uma a 12 competências. O padrão é a competência anterior, porque o mês corrente ainda não tem todas as contas a pagar e a absorção sairia distorcida.
  - Cada competência roda o relatório de custos inteiro (cerca de dez consultas), então doze meses passam de cem consultas. É aceitável para um relatório gerencial; se pesar, dá para criar uma versão agrupada como a do orçamento (`realizadoDireto`).
- **Pendências:** a resposta traz as pendências dos custos (conta sem rateio, item sem preço de compra, sem centro de custo) e quantos atendimentos ficaram com custo incompleto. A tela avisa que, nesses casos, o custo pode estar menor do que é.
- **Planilha:** `GET /faturamento/margem.csv?nivel=convenio|procedimento|convenio_procedimento`. Formato e auditoria do ADR-071; códigos como texto.
- **Acesso:** faturamento e admin.

## Alternativas consideradas
- **Custo real por atendimento (consumo efetivo):** depende de toda baixa de estoque estar ligada ao atendimento, o que ainda não é regra. O custo padrão é estável e explicável na negociação.
- **Margem sobre o recebido:** penaliza o convênio que ainda não pagou (prazo), não o que paga mal. O recebido fica como coluna informativa.

## Consequências
- Sem migration.
- e2e 98s:
  - 403 para a recepção;
  - padrão = competência anterior;
  - período invertido ou longo → 400;
  - a base bate com a contagem no banco, e os convênios somam o total;
  - identidades da receita líquida, da margem e do pior caso;
  - ordenação da pior para a melhor margem;
  - custo do procedimento = custo da tela de custos × atendimentos;
  - glosas da Unimed;
  - filtro Particular;
  - lista de prejuízos;
  - CSV com o TOTAL e por convênio e procedimento;
  - auditoria.
