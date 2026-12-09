---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, bsc, indicadores, planejamento, qualidade, acreditacao]
---
# ADR-046: BSC, objetivos, indicadores e farol

## Contexto
O planejamento estratégico do hospital vive em apresentações e planilhas: os objetivos estão nas 4 perspectivas do Balanced Scorecard, mas a meta de cada indicador muda sem registro, o valor do mês é digitado (e redigitado) sem rastro, e um indicador fica meses no vermelho sem análise crítica nem plano de ação — o que a acreditação cobra.

## Decisão
- **Objetivo estratégico** (admin): código próprio (ex.: `F1`), perspectiva (financeira, clientes, processos internos, aprendizado e crescimento), responsável.
- **Indicador** (admin) do objetivo: código (ex.: `F1.1`), fórmula, fonte, unidade (percentual, número, moeda, dias, horas, minutos), **sentido** (maior ou menor é melhor), periodicidade (mensal ou trimestral), linha de base, **meta** e **tolerância (%)**.
- **Medição** (qualquer equipe): um valor por período (`AAAA-MM`; trimestral no 1º mês do trimestre), não futuro. A medição **guarda a meta e a tolerância da época**, então trocar a meta não reescreve o passado.
- **Farol**: verde atingiu a meta; amarelo dentro da tolerância (meta ± |meta| × tolerância); vermelho fora. **Vermelho exige análise crítica** (causa e o que será feito). O farol do objetivo é o pior entre os seus indicadores.
- **Correção** (admin, com motivo): recalcula o farol com a meta da época e guarda o valor anterior. **Troca de meta** (admin, com motivo) vai para a auditoria. Indicador pode ser **inativado** (admin, com motivo).
- **Alertas** no mapa: medição pendente do último período fechado (para indicador criado antes do período corrente), vermelho em 2 períodos seguidos e **vermelho sem plano de ação ativo**.
- **Vínculo com o Planejamento (ADR-045)**: o plano com origem "indicador" e referência igual ao código do indicador conta como plano do indicador; na aba BSC o admin cria esse plano com um clique a partir do indicador vermelho.

## Alternativas descartadas
- **Calcular os indicadores automaticamente a partir dos módulos**: cada hospital define a fórmula de um jeito e muitos dados vêm de fora (contabilidade, pesquisa); a medição é informada, com fonte e fórmula documentadas. O cálculo automático pode vir depois, por indicador.
- **Meta por ano em tabela própria**: a meta vigente no indicador e a cópia na medição bastam para o histórico, sem mais uma tabela.
- **Chave estrangeira do plano para o indicador**: manteria o acoplamento que o ADR-045 evitou; a referência pelo código basta.
- **Pesos e nota consolidada por perspectiva**: pouco usados na prática e fáceis de manipular; o farol do pior indicador é mais honesto.

## Consequências
- O código do indicador não muda depois de criado (é a chave do vínculo com os planos).
- Valores negativos são aceitos pela API, mas o formulário da tela só aceita valores a partir de zero.
- Para usar em produção, o admin cadastra objetivos e indicadores na aba BSC; não há carga de dados.
