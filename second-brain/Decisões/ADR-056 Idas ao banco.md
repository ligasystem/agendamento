---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, desempenho, banco, infraestrutura]
---
# ADR-056: Idas ao banco (latência Render ↔ Supabase)

## Contexto
A API roda no Render Free em Virginia, e o banco no Supabase em São Paulo (sa-east-1). O Render não tem região no Brasil ([[ADR-006 Infraestrutura 100% gratuita]]).

Medido em produção em 09/12/2026, `/health` (1 consulta) leva ~0,28 s, e um arquivo estático leva ~0,19 s. **Cada ida ao banco custa ~90–100 ms.** Com isso, o tempo de uma tela é praticamente o número de consultas × 0,1 s.

Uma revisão mostrou três problemas:
- **Custo fixo por requisição**: abrir a transação levava 3 idas (BEGIN, `set_config` do tenant, `SET LOCAL`), mais o COMMIT e a autenticação.
- **Conexões ociosas fechadas em 10 s** (padrão do `pg`): o clique seguinte reabria a conexão TLS até São Paulo.
- **Uma consulta por linha (N+1)** em listas e lotes. Por exemplo:
  - a lista de pacientes da Hemodiálise fazia ~30 consultas por paciente;
  - o Check-up seguia a cadeia de reagendamentos item a item;
  - o plano de Radioterapia fazia ~28 consultas por fração (≈ 95 s para 30 frações);
  - a integração contábil fazia 6 consultas por fato;
  - a tela do Orçamento chamava 12 vezes o relatório de custos.

## Decisão
- **Transação numa ida**: `BEGIN; set_config; SET LOCAL` num comando só, no protocolo simples. O tenant vai como literal, e só passa se for um UUID válido.
- **Pool**: conexões ociosas ficam abertas por 5 min (`DB_IDLE_MS`), com `keepAlive`.
- **Listas em lote**: a regra é carregar N registros com um número fixo de consultas (`= ANY($1::uuid[])`, `unnest`, `WITH RECURSIVE`, funções de janela) e montar a visão em memória.
  - A função de um item reaproveita a do lote (`obter(id) = lote([id])[0]`).
- **Escritas em conjunto**:
  - o lançamento contábil grava cabeçalho e partidas num só comando (CTE);
  - a reserva e a liquidação de estoque tratam todos os itens num comando;
  - o orçamento grava as linhas com `unnest`.
- **Memória da transação** (`Memo`) nos agendamentos em série, como as frações da radioterapia.
  - Guarda o que não muda entre eles: procedimento, sala, paciente, locks já obtidos, convênio, plano, regra e pendência financeira.
  - **Nunca guarda o estoque**, cujo saldo muda a cada reserva.
  - Os horários candidatos do dia são testados numa consulta.
- **Vigilância**:
  - cada transação conta as consultas e registra no log as que passam de `QUERY_WARN` (50);
  - o e2e falha se uma rota GET passar de 30 consultas (seção 99).

## Alternativas descartadas
- **Mudar a API para a região do banco**: o Render não tem região no Brasil. Mudar o banco para os EUA deixaria os dados de saúde fora do país e exigiria migrar o projeto.
- **Cache de leitura (Redis)**: custa dinheiro, e o dado clínico precisa estar atualizado. O ganho principal vem de não repetir idas.
- **`set_config` de sessão, sem transação, nos GET**: economizaria o COMMIT, mas o tenant ficaria na conexão do pool e vazaria entre requisições. A RLS depende dele.
- **Paralelizar consultas**: uma conexão do `pg` executa em fila, e várias conexões por requisição esgotariam o Session pooler gratuito.

## Consequências
- Medido com a latência simulada (~94 ms) sobre os dados do e2e, nas 88 telas: soma 77,4 s → 48,8 s, mediana 645 → 461 ms, p90 1,2 s → 0,83 s.
  - Lançamentos contábeis: 6,6 s → 0,5 s.
  - Integração contábil: 204 → 40 consultas.
  - Plano de radioterapia com 5 frações: 145 → 62.
  - Reserva de estoque: de 3 consultas por item para 1 no total.
- As listas passam a custar o mesmo com 10 ou 300 registros. Antes, cresciam linha a linha.
- Suspensão do plano de radioterapia: `releaseAppointments` libera todas as frações juntas (status, financeiro, leitos, mapa cirúrgico, estoque e auditoria em lote). A fila de espera só é percorrida fração a fração se houver alguém aguardando aquele tipo. 63 → 13 consultas.
- Painéis: as contagens independentes viram subconsultas de um único SELECT (linha com `row_to_json`, listas com `json_agg`); a prévia contábil dos dois meses sai de uma apuração só. Contabilidade 21 → 13, Home Care 14 → 9, Transplantes 13 → 11, Hemodiálise 12 → 11. O que resta são as listas que o painel reaproveita.
