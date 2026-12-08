---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, patrimonio, depreciacao, inventario, custos, financeiro]
---
# ADR-038: Patrimônio, depreciação linear no custo do centro e inventário físico

## Contexto
O tomógrafo, a central de infusão e a TI são os maiores investimentos da clínica, mas não apareciam em lugar nenhum: o custo por centro ([[ADR-036 Custos por absorção, rateio e custo por procedimento]]) não tinha depreciação, e não havia registro de onde cada bem está nem de quando foi conferido pela última vez.

## Decisão
- **Tombamento** (`fixed_assets`):
  - plaqueta `PAT-AAAA-NNNNNN`;
  - categoria com **vida útil padrão** pelas taxas da IN RFB 1.700/2017: equipamento médico, móveis e instalações 10 anos; informática e veículos 5 anos; edificações 25 anos; pode ser informada outra entre 12 e 600 meses;
  - valor de aquisição, valor residual (menor que a aquisição), centro de custo, sala, fornecedor, série e nota fiscal;
  - pode ser ligado ao **equipamento** da agenda e da manutenção, uma vez só (`EQUIPAMENTO_JA_TOMBADO`); nesse caso herda a sala;
  - aquisição futura não é aceita.
- **Depreciação linear**, calculada na hora e não guardada:
  - (aquisição − residual) ÷ vida útil por mês;
  - começa no **mês seguinte** à aquisição e para ao completar a vida útil (o último mês absorve o arredondamento) ou no **mês da baixa**, sem depreciar nele;
  - entra no **relatório de custos** como custo direto do centro do bem, portanto também no custo por atendimento, na absorção, no custo por procedimento e no realizado do orçamento ([[ADR-037 Orçamento anual por centro de custo, planejado x realizado]]);
  - depreciação de bem sem centro aparece como pendência.
- **Transferência** entre centros e salas com motivo, registrada em `asset_movements`, que só aceita inclusão.
- **Baixa** só pelo administrador:
  - motivos: venda (exige o valor), doação, sucata, perda e furto, com justificativa;
  - mostra o resultado (valor recebido − valor contábil);
  - bem baixado não é transferido nem conferido.
- **Inventário físico** (`asset_inventories`, `INV-AAAA-NNNNNN`):
  - um aberto por vez, garantido por índice único parcial;
  - conferência pela plaqueta, com estado (bom, regular, ruim, inservível) e sala onde o bem foi encontrado;
  - ao encerrar, o resumo é congelado: faltantes, bens em outra sala e bens em mau estado.

## Alternativas descartadas
- **Guardar a depreciação mês a mês**: exigiria um fechamento mensal e recálculo ao corrigir uma data ou valor; o cálculo é barato.
- **Depreciação pro rata por dia ou desde o mês da aquisição**: a regra do mês seguinte é a mais comum e simples de conferir.
- **Métodos acelerados (soma dos dígitos, saldo decrescente)**: não são o padrão fiscal; podem entrar depois por categoria.

## Consequências
- O custo dos centros passa a incluir o desgaste dos equipamentos; os relatórios de custo de meses passados mudam quando um bem antigo é tombado com a data real de aquisição, o que é desejado.
- A contabilidade oficial (lançamentos e balancete) continua fora do sistema.
- Para usar em produção, o faturamento tomba os bens com a data e o valor de aquisição, de preferência ligando os equipamentos, e faz um primeiro inventário.
