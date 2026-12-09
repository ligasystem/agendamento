---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, estoque, banco, agendamento]
---
# ADR-059: Estoque por lote, validade e cota diária

## Contexto
O estoque tinha um saldo por item, com um campo de lote e outro de validade que a última entrada sobrescrevia. Isso causava três problemas:
- Um exame marcado para daqui a 20 dias reservava um contraste que vence em 10.
- As baixas não diziam de qual lote saíram. A rastreabilidade de lote é exigida para medicamentos e radiofármacos.
- O FDG-18F chega do cíclotron em doses por dia. Com saldo bastava ter dose, então nada impedia marcar 10 PET-CT no mesmo dia com uma cota de 4.

## Decisão
- `inventory_lots` (migration `058_estoque_lotes`) guarda o saldo por item, lote e validade, e é a fonte do saldo físico.
  - `inventory_items.quantity_on_hand` vira a soma dos lotes, mantida por gatilho.
  - `lot`/`expires_at` do item passam a mostrar o próximo lote a vencer, para as telas e relatórios que já existiam.
- O banco recusa escrita direta em `quantity_on_hand` (`inventory_items_saldo_por_lote`).
  - O gatilho de guarda só deixa passar a atualização feita de dentro do gatilho dos lotes (`pg_trigger_depth() >= 2`), e nenhuma sessão consegue forjar isso.
  - Se algum código esquecer os lotes, o erro aparece no teste em vez de virar divergência.
- `inventory_entrada(item, qtd, lote, validade)` soma num lote: a mesma combinação lote + validade acumula na mesma linha.
- `inventory_consumir(item, qtd, data)` faz a baixa FEFO:
  - ordem: primeiro o lote válido que vence antes, depois o sem validade, e por último o vencido;
  - devolve quanto saiu de cada lote, e cada movimento grava `lot_id`;
  - se faltar saldo, o restante sai sem lote, para não travar um atendimento que já aconteceu.
- No agendamento, o saldo é avaliado no dia do atendimento:
  - um lote que vence antes daquele dia não conta;
  - a disponibilidade pula esses dias dentro da própria consulta de horários (antes do `LIMIT`, então o bot não recebe lista vazia por causa de um dia ruim) e avisa quais dias pulou.
- Cota diária (`inventory_items.daily_quota`): soma das reservas ativas ou consumidas de agendamentos do mesmo dia local.
  - Com cota, um dia não reserva além dela, mesmo havendo saldo. O erro é `ESTOQUE_INSUFICIENTE`, com `situacao: cota_diaria_esgotada`.
  - Cancelar ou faltar devolve a cota.
- Descarte (vencido, avariado): zera o lote, grava o movimento `descarte` com o lote e passa pela auditoria.
- Rotas:
  - `GET /inventory/:id/lots`
  - `GET /inventory/expiring?dias=30`
  - `POST /inventory/lots/:id/discard` (farmácia)
  - `PATCH /inventory/:id {cota_diaria}` (farmácia)
- Tela de Estoque: "Lotes" mostra os lotes, a cota e o descarte. Acima da lista, um quadro mostra os lotes vencidos ou a vencer em 30 dias. A entrada agora pede a validade.

## Alternativas
- **Saldo calculado por data (projeção de entradas futuras):** cobre também o cíclotron que entrega amanhã, mas exige modelar previsões de entrega. Para o FDG, a cota diária resolve o caso real com uma coluna só.
- **Lote só no movimento, sem tabela de saldo:** o saldo por lote vira uma soma do histórico em toda leitura, e o FEFO precisa travar o histórico inteiro.

## Consequências
- Aplicada em produção em 09/12/2026 (migration `058_estoque_lotes`): 17 itens viraram 17 lotes. O saldo por item ficou idêntico (mesma impressão md5) e o pg_cron segue sem erro. O Supabase não apontou avisos de segurança.
- A migração cria um lote por item com saldo, usando o lote e a validade que o item tinha.
- Itens cadastrados já com saldo (seed, importador) ganham o primeiro lote por gatilho. O importador de tenant (`saldo_inicial`) passou a usar `inventory_entrada`.
- A devolução de insumo do home care volta como lote sem identificação, porque o domicílio não informa de qual lote veio.
- O reservado continua por item, não por lote: no dia do atendimento, o saldo válido desconta todas as reservas, mesmo as de dias anteriores. É conservador e nunca reserva demais.
- O código novo chama `inventory_consumir`, então a migration 058 precisa estar aplicada antes do deploy.
