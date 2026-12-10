---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, financeiro, cobranca, ligazap, lgpd]
---
# ADR-085: Cobrança de particulares

## Contexto
O atendimento particular realizado e não pago fica como `particular_pendente`. Hoje ele só bloqueia o próximo agendamento pelo robô (pendência financeira) e aparece como atrasado no fluxo de caixa. Ninguém acompanhava há quanto tempo a dívida existe, quem já foi contatado, o que o paciente prometeu nem o desconto combinado. O WhatsApp, que é o canal que o paciente responde, não era usado para cobrar.

## Decisão
- **Carteira** (`GET /collections`, faturamento): por paciente, os atendimentos particulares **realizados** e não pagos.
  - Mostra total, quantidade e idade da dívida (dias desde o atendimento mais antigo), em faixas: até 30, 31–60, 61–90 e mais de 90 dias.
  - Mostra o último contato, o último lembrete e a promessa.
  - Filtros por faixa, por situação (sem contato, promessa em dia, promessa quebrada, contestação) e por nome ou prontuário. O resumo traz o total por faixa e as contagens.
- **Contato de cobrança** (`collection_contacts`, recepção e faturamento):
  - canal (telefone, WhatsApp, e-mail, presencial, carta), resultado (sem resposta, promessa, recusa, contestação, diz que já pagou, outros) e observação, gravando o saldo do momento;
  - a promessa exige a data (não pode ser passada) e o valor é opcional (até o saldo);
  - vale a promessa do último contato: vencida com saldo em aberto vira "quebrada"; um contato posterior (recusa, contestação…) a substitui.
- **Lembrete pelo LigaZap** (evento `billing.reminder`, com `mensagem_whatsapp`):
  - só nome, valor, quantidade de atendimentos, data e hospital. **Sem procedimento nem diagnóstico**, que são dados de saúde e não vão para o WhatsApp;
  - no máximo um a cada 3 dias por paciente (409 `LEMBRETE_RECENTE`); sem WhatsApp → 422;
  - fica registrado como contato automático.
- **Régua** (`POST /collections/reminders`, faturamento): lembrete de uma vez para quem deve há N dias ou mais.
  - Fica de fora quem teve lembrete no intervalo, tem promessa em dia, está em contestação ou não tem WhatsApp. O motivo de cada exclusão vem contado.
  - Com `simular`, só lista. A tela mostra a simulação antes de enviar.
- **Desconto negociado** (`POST /financial/:id/discount`): só no atendimento particular pendente.
  - Reduz o valor, guarda o desconto acumulado e os motivos na conta, e registra na auditoria.
  - Faturamento concede até 30% do valor original; acima disso, só o admin (403 `DESCONTO_ACIMA_DO_LIMITE`). Desconto igual ou maior que o valor → 422.
- **Tela:** aba "Cobrança" com o resumo por faixa, a lista com Abrir (atendimentos, desconto e histórico), Registrar contato e Lembrete, e o botão da régua.

## Alternativas consideradas
- **Acordo com parcelamento da dívida:** exigiria pagamento parcial de um atendimento, que hoje é pago inteiro (caixa, Financeiro, DMED e contabilidade dependem disso). Para parcelar, o caminho é o cartão parcelado ([[ADR-082 Recebíveis de cartão]]) ou a promessa por atendimento. Fica para quando houver demanda.
- **Régua automática diária pelo worker:** mandar mensagem de cobrança sem ninguém olhar arrisca cobrar quem pagou fora do sistema. Fica manual, com simulação, e o worker pode assumir depois.
- **Boleto ou Pix com QR code:** exige conta em banco ou gateway, o que tem custo e credencial. O lembrete orienta pagar na recepção ou responder para combinar.

## Consequências
- **Migration 074:** `collection_contacts` (RLS, grants do app e leitura do worker) e `financial_records.discount_amount/discount_reason` (com checagem).
- **e2e 98zd:**
  - 403 e 200 por papel; carteira só com realizado não pago, idade e faixas;
  - promessa: 400 sem data, 422 no passado e acima do saldo; registro; em dia, quebrada e sem contato; 404;
  - lembrete com evento, sem procedimento; 422 sem WhatsApp; 409 repetido;
  - régua: simulação, envio e não repetição; 403 da recepção;
  - desconto: limites 403 e 422, acumulado com motivos;
  - auditoria e RLS.
- O LigaZap precisa assinar `billing.reminder` e enviar a `mensagem_whatsapp` (está em docs/PAYLOADS.md).
