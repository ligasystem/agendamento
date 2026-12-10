---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, convenio, faturamento, tiss, migration]
---
# ADR-077: Cobrança complementar de reajuste

## Contexto
Um aditivo retroativo (ADR-076) deixa contas já faturadas e enviadas em lote TISS com o preço antigo. O sistema só listava a diferença. Faltava:
- cobrar a diferença da operadora;
- fazer o valor entrar no saldo a receber, no painel e na margem;
- dar baixa quando a operadora pagar.

## Decisão
- **Migration 068:**
  - `price_complements`: o complemento, com a conta, o aditivo (opcional), preço de antes, preço novo, diferença, situação (aberto, cancelado ou absorvido) e quem registrou ou encerrou. RLS por hospital e nada exposto no PostgREST.
  - `tiss_batch_items.complement_id`: item de lote que é guia de complemento.
  - `tiss_batches.complementary`: lote complementar.
  - O índice único "um lote ativo por conta" passa a valer só para a guia original. Cada complemento tem o seu.
- **Registrar** `POST /faturamento/complementos` (faturamento), com as contas e, opcionalmente, o aditivo:
  - A diferença é o preço vigente na data do atendimento (mesma regra do ADR-076) menos o valor da conta.
  - **Conta em lote ativo:** cria o complemento e sobe o valor da conta (`amount_expected`) para o preço novo, com aviso na conta. Assim saldo a receber, painel, margem, fluxo e retorno do convênio já contam com ele, sem mudar nenhuma dessas consultas.
  - **Faturada ainda fora de lote:** o valor é atualizado direto, porque o próximo lote já sai pelo preço novo.
  - **Ignoradas, com o motivo:** não é convênio, não está faturada, já tem complemento aberto fora de lote, já está no preço vigente, ou o preço vigente é menor (devolução fica fora).
  - Aditivo de outro convênio → 422. Aditivo cancelado → 422.
- **Lote complementar** `POST /tiss/lotes` com `complementar: true`:
  - Os complementos abertos e fora de lote, de conta cuja guia original está em lote ativo, aparecem em `GET /tiss/faturamento` (`complementos`), com as mesmas pendências da conta.
  - A guia é do mesmo tipo da original (consulta ou SP/SADT), com número novo do sequencial e o valor da diferença.
  - A guia leva a referência da guia da operadora, quando há, e a observação "Cobranca complementar da guia N: reajuste do aditivo X vigente desde D, de R$ a para R$ b".
  - Recusa e cancelamento do lote devolvem o complemento para outro lote, com o mesmo número.
- **Guia original relotada** (lote recusado ou cancelado): sai pelo valor da conta menos os complementos que estão em lote ativo. O complemento ainda fora de lote é absorvido, porque a guia nova já cobra o preço novo.
- **Demonstrativo TISS:** a guia original e a complementar da mesma conta somam pago e glosa na primeira. A outra aparece como "Somada à guia N" (antes, "Guia repetida").
- **Cancelar** `POST /faturamento/complementos/:id/cancel` (com motivo):
  - só complemento aberto e fora de lote ativo (em lote → 409, cancele o lote antes);
  - o valor da conta volta ao de antes;
  - se o saldo a receber não comporta a diferença (já paga ou glosada) → 422 `COMPLEMENTO_JA_RECEBIDO`.
- **Lista:** `GET /faturamento/complementos` mostra a situação de cada um (pendente, em lote, cancelado, absorvido) e os totais pendente e em lote.
- **Painel do faturamento e recurso de glosa:** olham só a guia original (`complement_id IS NULL`).
- **Auditoria:** `price_complement` · `complemento_registrado` / `complemento_cancelado`. O lote tem `complementar: true` no `lote_gerado`.
- **Tela:**
  - no resultado do aditivo (Convênios › Cobertura), "Gerar cobrança complementar (N contas)";
  - no lote TISS (Financeiro), a tabela "Cobrança complementar de reajuste" (com Cancelar) e o botão "Gerar lote complementar". O lote complementar tem o selo na lista.

## Alternativas consideradas
- **Só uma tabela de complementos, sem mexer no valor da conta:** cada consulta de saldo, painel, margem, fluxo e retorno teria de somar os complementos. São mais de 40 usos de `amount_expected`.
- **Mandar a guia original de novo com o valor cheio:** a operadora já processou (ou está processando) a guia e recusaria a duplicidade.
- **Devolução (preço novo menor):** é crédito para a operadora, não cobrança. Fica para quando houver o caso real.

## Consequências
- **Migration 068:** aplicada em produção com aprovação.
- **e2e 98v:**
  - 403 para a recepção e 400;
  - complemento da conta em lote e atualização direta da que está fora;
  - complemento repetido ignorado; aditivo de outro convênio → 422;
  - prontas com a guia original e o aditivo;
  - lote complementar válido no XSD, com o valor e a observação;
  - em lote: 409 ao cancelar; lote cancelado devolve; cancelado, o valor volta;
  - relote da original absorve o complemento pendente;
  - segundo aditivo gera novo complemento;
  - demonstrativo soma as duas guias e quita a conta;
  - 422 para cancelar complemento já recebido;
  - auditoria e RLS.
