---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, convenios, tiss, painel]
---
# ADR-067: Painel do faturamento de convênios

## Contexto
Com a guia de autorização, o lote, o demonstrativo e o recurso (ADR-063 a 066), o ciclo do convênio está todo no LigaSystem. Mas ele fica espalhado por Financeiro, Retorno de convênio e Glosas. O faturamento precisa ver, numa tela, quanto está em cada etapa, quanto falta receber de cada convênio e o que está parado.

## Decisão
- **Funil por etapa:** cada conta de convênio faturada no período (pela data de faturamento; padrão: últimos 180 dias) está em uma etapa:
  1. **sem lote**;
  2. **em lote** (gerado, sem protocolo);
  3. **protocolada** (aguarda o demonstrativo);
  4. **com retorno** (pago ou glosado, ainda a receber ou em disputa);
  5. **quitada**.
- **Valores, no total e por convênio:** faturado, pago, glosado, recuperado em recurso, perdido, em disputa e a receber. As fórmulas são as mesmas de Glosas e Retorno: a receber = faturado − pago − (glosado − recuperado).
  - **Taxa de glosa:** glosado sobre faturado.
  - **Taxa de recuperação:** recuperado sobre as glosas já decididas.
  - **Prazo médio de recebimento:** dias do faturamento ao crédito, pelas contas pagas no período.
- **O que está parado:**
  - atendimento realizado ainda sem autorização;
  - glosa aberta com prazo de recurso em até 5 dias, ou vencido;
  - conta faturada há mais de 15 dias sem lote;
  - lote gerado há mais de 7 dias sem protocolo;
  - recurso gerado há mais de 7 dias sem protocolo;
  - conta protocolada há mais de 45 dias sem demonstrativo.
  - Os limites estão em `LIMITES`, no serviço.
- **Só leitura, sem tabela nova:** uma consulta das contas (com o lote, o pago e as glosas de cada uma), uma do prazo médio (`ROLLUP` por convênio) e uma dos alertas. Isso fica dentro do teto de consultas por leitura do e2e.
- **Gráfico:** o funil é feito de barras horizontais de uma série só, na cor da marca. Não tem legenda: o rótulo da etapa e o valor estão escritos na linha, e há uma dica ao passar o mouse. A tabela por convênio é a visão em texto.
- **Acesso:** faturamento e admin, na aba nova "Painel do faturamento".

## Alternativas consideradas
- **Guardar a etapa na conta:** seria mais um status a manter em sincronia com lote, demonstrativo e glosa. Calculada na leitura, a etapa sempre bate.
- **Limites configuráveis por hospital:** podem vir depois, em `settings`, se algum hospital pedir.

## Consequências
- Rota nova: `GET /faturamento/painel?de&ate&convenio_id`.
- e2e 98l: funil somando o faturado, valores por convênio, prazo médio, alertas, filtro e período inválido.
- Sem migration.
