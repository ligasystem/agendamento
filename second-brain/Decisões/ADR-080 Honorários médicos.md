---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, financeiro, honorarios, contas-a-pagar]
---
# ADR-080: Honorários médicos

## Contexto
O hospital paga os médicos (PJ ou corpo clínico) por produção. Hoje o financeiro calcula isso numa planilha à parte, a partir das contas do mês, e lança um título avulso em contas a pagar. Não fica registrado qual atendimento entrou em qual pagamento. Então um atendimento pode ser pago duas vezes, ou ficar de fora, e o glosado ou estornado continua pago.

## Decisão
- **Regra** (`fee_rules`) por profissional, com procedimento e convênio opcionais e vigência (`valid_from`).
  - **Tipos:**
    - % do valor previsto do atendimento realizado (base "produção");
    - valor fixo por atendimento (só na base produção);
    - % do recebido (base "recebido").
  - **Qual regra vale:** a mais específica (procedimento + convênio > procedimento > convênio > geral). Entre regras iguais, vale a de vigência mais recente até a data do atendimento.
  - Regra não se edita: encerra-se, com motivo, e cria-se outra. Duas regras ativas iguais com a mesma vigência → 409.
- **Produção:** entra uma vez só por conta (índice único nos itens ativos de produção).
- **Recebido:**
  - convênio: os pagamentos registrados dos demonstrativos com crédito até o fim do mês, já sem a glosa;
  - particular: a conta paga, com data até o fim do mês.
  - Cada apuração paga só a diferença desde a anterior. Um estorno de pagamento vira item negativo (desconto) na próxima.
- **Prévia** `GET /honorarios/previa?competencia` por profissional, com os itens e o total de produção e recebido. Mostra também os atendimentos do mês de profissionais com regra que nenhuma regra cobre ("sem regra").
- **Apuração** `POST /honorarios/apuracoes` (competência já iniciada; vencimento).
  - Para cada profissional com total positivo:
    - grava o extrato (`fee_statements` + `fee_items` por atendimento);
    - lança o título em contas a pagar: categoria serviços, documento `HON-AAAA-MM`, descrição "Honorários MM/AAAA · nome". A integração contábil já leva o título ao resultado.
  - Um extrato fechado por profissional e competência. Pedir de novo para o mesmo profissional → 409. Sem a lista, quem já foi apurado fica de fora.
  - Total ≤ 0 (desconto maior que o mês) não gera título e fica para o mês seguinte.
  - Trava por hospital (advisory lock) contra duas apurações simultâneas.
- **Extrato** `GET /honorarios/apuracoes/:id` e a planilha `.../extrato.csv`, no mesmo formato das outras (ADR-071, auditada).
- **Cancelar** (admin, como o título): cancela o título se ainda aberto e devolve os atendimentos para a próxima apuração. Se o título já foi pago → 409: a correção entra na próxima apuração.
- **Situação:** a pagar, paga, cancelada, ou título cancelado (o título foi cancelado direto em contas a pagar).
- **Auditoria:** `regra_honorario`, `regra_honorario_encerrada`, `apuracao_honorarios`, `apuracao_honorarios_cancelada` e a exportação do extrato.
- **Tela:** aba "Honorários médicos" (faturamento e admin), com competência, resumo, prévia por profissional com os itens, "sem regra", apurações com extrato, CSV e cancelar, e regras ativas com encerrar.

## Alternativas consideradas
- **Calcular pela conta faturada (data do faturamento) em vez do atendimento realizado:** atrasaria o médico ao ritmo do lote TISS. Quem quer isso usa a base "recebido".
- **Regra editável:** perderia o histórico de qual regra valia em cada apuração. Os itens guardam a regra aplicada.
- **Recalcular a apuração em vez de cancelar:** o título pode já ter sido pago. Por isso a diferença vai para a próxima.
- **Repasse automático por pagamento recebido:** a maior parte dos hospitais paga honorários uma vez por mês.

## Consequências
- **Migration 069:** `fee_rules`, `fee_statements`, `fee_items`, com RLS e grants só para os papéis do app e do worker.
- **e2e 98y:**
  - 403 e 400;
  - regras: cadastro, 409 e encerramento;
  - especificidade e vigência;
  - produção %, fixo e recebido (convênio e particular);
  - "sem regra";
  - competência futura → 422;
  - apuração com título em contas a pagar, e 409 ao repetir;
  - extrato e CSV;
  - cancelar (403 para o faturamento; título cancelado; os itens voltam);
  - pago → 409;
  - estorno como desconto no mês seguinte;
  - auditoria e RLS.
- O médico ainda não tem acesso ao próprio extrato (não há papel "médico" no sistema). O financeiro envia a planilha.
- Não calcula retenções do prestador PJ (IR, ISS). O título sai pelo bruto, como os demais de serviços.
