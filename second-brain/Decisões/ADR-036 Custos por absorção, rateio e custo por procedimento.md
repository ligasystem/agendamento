---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, custos, absorcao, rateio, centro-de-custo, financeiro]
---
# ADR-036: Custos por absorção, rateio e custo por procedimento

## Contexto
O sistema já tem contas a pagar, compras, estoque com baixa por atendimento, kits por procedimento e a receita de cada atendimento. Mesmo assim, a clínica não sabe quanto custa cada setor nem cada procedimento, nem se o preço particular cobre o custo. Para responder isso é preciso dizer em qual setor cada despesa ocorreu e distribuir o custo dos setores de apoio entre os setores que atendem.

## Decisão
- **Centros de custo** (`cost_centers`):
  - tipos: produtivo (atende paciente), auxiliar (apoio: farmácia, CME, higiene, manutenção) e administrativo;
  - só o produtivo tem tipos de sala; cada tipo de sala pertence a um só centro ativo (`SALA_EM_USO`), e é a sala do atendimento que diz o centro;
  - o administrador carrega um **catálogo padrão** de 10 centros e revisa; o sistema não cria dados de produção sozinho;
  - desativar não apaga: o histórico de rateios continua valendo.
- **Rateio das contas a pagar** (`payable_allocations`):
  - percentual por centro, soma de 100% (tolerância de 0,01), sem centro repetido, só para centro ativo;
  - gravar troca o rateio inteiro (a tabela só tem SELECT, INSERT e DELETE);
  - conta cancelada não é rateada; cada gravação vai para a auditoria.
- **Competência**: as contas entram pelo mês do vencimento.
- **Materiais**: as baixas de estoque do mês valem o **custo médio ponderado** das compras recebidas; vão para o centro da sala do atendimento. Item sem preço de compra e baixa sem atendimento aparecem como pendência, não como zero escondido.
- **Absorção pelo método direto**: o custo dos centros auxiliares e administrativos vai para os produtivos na proporção dos atendimentos realizados no mês. Sem atendimento, o valor fica como "apoio não absorvido".
- **Resultado por centro**: receita prevista (valor esperado mais coparticipação) dos atendimentos realizados, menos o custo; mostra custo por atendimento e margem.
- **Custo estimado por procedimento**: material padrão do kit ao custo médio, mais o custo indireto por atendimento do centro; margem sobre o preço particular.

## Alternativas descartadas
- **Custeio ABC**: mais preciso, mas exige medir atividades e direcionadores que a clínica não registra hoje.
- **Método recíproco ou escalonado**: o apoio também presta serviço ao apoio, mas com poucos centros a diferença não compensa a complexidade.
- **Rateio automático por área ou por funcionário**: o sistema não sabe a área nem a lotação de cada um; o percentual informado é explícito e auditável.

## Consequências
- O relatório é gerencial. Não substitui a contabilidade nem o custo do SUS (SIGTAP).
- A qualidade depende do rateio das contas e do preço nas compras; o relatório mostra o que falta.
- Para ver custo real em produção é preciso carregar os centros e ratear as contas de cada mês.
