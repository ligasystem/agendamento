---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, agenda, retorno, whatsapp, portal, paciente]
---
# ADR-098: Retorno programado

## Contexto
O médico diz "volte em 30 dias", mas isso não ficava registrado. O paciente esquecia, a recepção não tinha lista de quem devia voltar e o hospital perdia o seguimento (e a consulta). Já existiam a agenda, os lembretes de consulta D-2/D-1 pelo WhatsApp (pg_cron, [[ADR-006 Infraestrutura 100% gratuita]]), a fila de espera e o autoagendamento no portal ([[ADR-095 Autoagendamento pelo portal]]), mas nada ligava um atendimento ao retorno combinado.

## Decisão
- **Registro:** a recepção (ou o admin) registra o retorno a partir de um atendimento em andamento ou realizado, até 30 dias depois. Informa:
  - em quantos dias ou a data;
  - a tolerância (padrão 7 dias);
  - o procedimento. O padrão é a consulta de retorno da mesma especialidade, se houver; se não, o procedimento do atendimento, desde que seja consulta ou exame;
  - o profissional (padrão: o do atendimento; pode ser "qualquer");
  - uma observação interna e se o aviso automático sai.
  - Há um retorno ativo por atendimento e procedimento.
- **Situação vem da agenda, sem ganchos:**
  - um agendamento ativo ou realizado do mesmo procedimento, para o mesmo paciente, depois do atendimento de origem, cumpre o retorno (função `follow_up_appointment`);
  - se o agendamento for cancelado ou o paciente faltar, o retorno volta para a lista;
  - vale qualquer canal: recepção, agente do WhatsApp ou portal.
  - Situações: pendente, atrasado (passou da data + tolerância sem agendamento), agendado, realizado e cancelado.
- **Aviso pelo WhatsApp** (evento `follow_up.due`, com `mensagem_whatsapp`):
  - aviso `retorno_aviso_dias` (padrão 7) antes da data;
  - busca ativa quando passa da tolerância (até 30 dias depois);
  - uma vez cada, só das 8h às 20h no fuso do hospital;
  - roda em `enqueue_follow_up_reminders`: no Supabase pelo pg_cron (job `ligasystem-retornos`, a cada 10 min), localmente pelo worker.
  - A mensagem leva o profissional e a data, sem procedimento nem diagnóstico.
  - É aviso de cuidado, como o lembrete de consulta: sai mesmo com oposição a mensagens não essenciais (LGPD, tutela da saúde). Quem não quer recebe "sem aviso automático".
- **Reprogramar** (nova data ou tolerância) faz os avisos voltarem. **Cancelar** exige motivo.
- **Portal:** a seção "Retornos" mostra os pendentes e os atrasados, com o link "Marcar o retorno" já filtrado pelo procedimento e a partir da data prevista menos a tolerância, quando o procedimento pode ser marcado pelo portal. Se não puder, orienta a falar com a recepção.
- **Tela:** aba "Retornos":
  - contagem de atrasados, dos que vencem em 7 dias, dos pendentes e dos agendados;
  - filtro por situação e busca por prontuário ou protocolo;
  - registrar, reprogramar e cancelar (recepção e admin; os outros perfis só consultam).

## Alternativas consideradas
- **Gravar o agendamento no retorno** (ou um gancho em cada mudança de status): exigiria mexer em todos os caminhos da agenda (recepção, bot, portal, remarcação, jornada, falta). Calcular a situação a partir da agenda não deixa nada fora de sincronia.
- **Usar a fila de espera:** a fila é "quero o primeiro horário". O retorno tem data prevista e tolerância, e quem marca é o paciente.
- **Mandar o aviso a qualquer hora:** mensagem de madrugada incomoda. O pg_cron roda a cada 10 minutos, e o aviso sai na primeira passada depois das 8h.
- **Incluir o link pessoal do portal na mensagem:** o link é gerado por pedido e vence em 7 dias. A mensagem orienta a responder ou a usar o portal, e o agente do WhatsApp gera o link quando o paciente pede.

## Consequências
- Migration 086:
  - `follow_ups` (RLS; app lê, insere e atualiza; worker lê e atualiza);
  - funções `follow_up_appointment` e `enqueue_follow_up_reminders`;
  - job do pg_cron, criado só se a extensão existir.
- API:
  - `GET/POST /api/v1/follow-ups`;
  - `GET/PATCH /api/v1/follow-ups/:id`;
  - `POST /api/v1/follow-ups/:id/cancel`.
- Novo evento `follow_up.due` (docs/PAYLOADS.md).
- e2e 98zq:
  - permissões, prazo, validações e duplicidade;
  - padrão de procedimento e profissional; paciente sem WhatsApp;
  - aviso (só de dia, uma vez, sem procedimento), busca ativa, e nada de aviso com o retorno já agendado;
  - portal; situação pela agenda (agendado, cancelado volta, realizado);
  - lista e contagem; reprogramação e cancelamento; auditoria e RLS.
- O receptor do LigaZap trata `follow_up.due` como os outros avisos com `mensagem_whatsapp`.
