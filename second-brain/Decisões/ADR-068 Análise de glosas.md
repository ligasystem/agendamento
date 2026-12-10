---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, convenios, tiss, glosas]
---
# ADR-068: Análise de glosas

## Contexto
O painel do faturamento (ADR-067) mostra quanto foi glosado e recuperado. A aba Glosas trabalha glosa por glosa. Falta responder de onde vêm as glosas e o que fazer com cada causa: qual motivo, convênio, procedimento ou profissional concentra o valor, e em quais motivos o recurso compensa.

## Decisão
- **Base:** as contas de convênio faturadas no período, pela data do faturamento, como no painel (padrão: últimos 365 dias), e as glosas dessas contas.
  - Assim a taxa de glosa (glosado sobre faturado) usa o mesmo conjunto de contas no numerador e no denominador.
- **Motivo = código da Tabela 38 da TUSS:**
  - A descrição vem da planilha oficial "TUSS - Demais terminologias", versão 202611, aba "Tab 38", com 470 termos. Ela fica em `src/lib/tissMotivosGlosa.ts`.
  - O XSD 4.03.00 aceita códigos antigos que não estão na tabela vigente. Esses aparecem como "sem descrição na Tabela 38 vigente".
  - Glosa sem código (registrada à mão) forma um grupo próprio. Para cada motivo, também aparecem os textos digitados mais comuns.
- **Medidas, por motivo, convênio, procedimento, profissional e mês:**
  - glosas, contas, glosado, recuperado, perdido e em disputa;
  - recorridas e decididas;
  - taxa de reversão: recuperado sobre o valor das glosas já decididas;
  - glosas aceitas sem recurso.
  - Convênio, procedimento, profissional e mês trazem ainda o faturado, a taxa de glosa e o motivo principal (o de maior valor).
- **Pareto:** os motivos vêm do maior valor glosado ao menor. Ficam marcados os motivos que somam até 80% do valor glosado.
- **Sugestões por motivo.** As regras estão em `REGRAS`, no serviço:
  - **recorrer:** com pelo menos 3 recursos decididos e reversão de 50% ou mais, se ainda há glosa em aberto ou aceita sem recurso.
  - **não insistir:** com pelo menos 3 decididos e reversão abaixo de 10%; o caminho é corrigir a causa.
  - **corrigir na origem:** motivo de categoria administrativa com 3 ou mais glosas no período (cadastro, guia ou autorização).
- **Só leitura, sem tabela nova:** são três consultas (contas, glosas e convênios), e a agregação é feita no serviço.
- **Gráfico:** os motivos aparecem em barras horizontais de uma série só, na cor da marca, como o funil do painel. O código, a descrição, o valor e a participação estão escritos na linha. As tabelas por dimensão são a visão em texto.
- **Acesso:** faturamento e admin, na aba nova "Análise de glosas".

## Alternativas consideradas
- **Período pela data do demonstrativo:** a taxa de glosa misturaria contas de um período com faturamento de outro. A aba Glosas continua filtrando pelo demonstrativo, para o trabalho do dia a dia.
- **Guardar a Tabela 38 numa tabela do banco:** é dado de domínio, versionado pela ANS e igual para todos os hospitais. Como código, é atualizado junto com o padrão TISS, sem migration.
- **Glosa por item da guia:** a glosa é registrada por conta, não por item. A análise por procedimento usa o procedimento do atendimento.

## Consequências
- Rota nova: `GET /faturamento/glosas/analise?de&ate&convenio_id`.
- e2e 98m: descrição oficial, taxa de reversão, as três sugestões, Pareto e somas por dimensão batendo com o total, filtro por convênio, 403 para a recepção e 422 para período invertido.
- Sem migration.
- Atualizar a Tabela 38: gerar `src/lib/tissMotivosGlosa.ts` de novo a partir da aba "Tab 38" da planilha da ANS.
