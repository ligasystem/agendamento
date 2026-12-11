---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, portal, agendamento, paciente]
---
# ADR-095: Autoagendamento pelo portal do paciente

## Contexto
O portal ([[ADR-090 Portal do paciente]]) mostrava os agendamentos e deixava o paciente confirmar ou cancelar, mas não marcar. Para marcar, ele precisava falar com a recepção ou com o agente do WhatsApp.

O agente já marca sozinho com regras próprias do canal automático:
- só procedimentos `bot_bookable`;
- antecedência mínima (`bot_min_lead_hours`);
- cobertura do convênio e validade da carteirinha;
- pendência financeira;
- estoque;
- conflito do paciente;
- o horário vem num slot token assinado e é revalidado sob lock ([[ADR-003 Slot token assinado para o agente de IA]]).

## Decisão
- **Mesmo motor do agente:** a sessão do portal já roda como canal automático (`isBot`). A busca usa `getAvailability` com o paciente da sessão, e a marcação usa `createAppointment` com o slot token. Nenhuma regra é copiada.
- **Só consulta e exame.** Cirurgia e infusão continuam com a equipe. A lista mostra os procedimentos ativos, liberados ao bot e com agenda configurada.
- **Paciente da sessão:** o paciente é identificado pelo prontuário da sessão, nunca por um dado do formulário. A cobertura é a do convênio do cadastro.
- **Particular:** a tela mostra o valor particular, pago na recepção.
- **Sem cobertura:** o portal não converte para particular sozinho. Mostra o motivo e manda falar com a recepção. Com cobertura, mostra a coparticipação e avisa quando o convênio exige autorização.
- **Limites do portal:**
  - até `portal_max_agendamentos` agendamentos futuros marcados pelo próprio portal (padrão 3; 0 desliga a marcação). Contam os que têm o paciente como autor.
  - o mesmo procedimento não é marcado de novo enquanto houver um futuro. Para trocar o horário, o paciente cancela o atual no portal ou fala com a recepção.
  - a pendência financeira aparece antes da escolha do horário, e não só no fim.
  - um lock por paciente serializa duas abas marcando ao mesmo tempo.
- **Tela** (`/portal/marcar`, sem script):
  - o paciente escolhe o procedimento, a data inicial e o período;
  - vê 14 dias de horários livres, agrupados por dia, e navega para as semanas seguintes;
  - toca no horário para marcar; o preparo aparece antes.
  - Sem horário no período, pode entrar na fila de espera (o hospital avisa quando abrir vaga).
- **Erros:** a marcação roda num savepoint, para que um erro no meio (estoque, horário tomado) não deixe nada gravado. A tela volta com uma mensagem de código fixo, como nas outras ações do portal.
- **Registro:**
  - o agendamento leva o paciente como autor (`created_by`) e a observação "Marcado pelo portal do paciente";
  - a auditoria registra a criação com o paciente como ator;
  - o evento `appointment.created` manda a confirmação e o preparo pelo WhatsApp, como em qualquer marcação.

## Alternativas consideradas
- **Nova origem `portal` no enum de canais:** exigiria uma migration e mexeria em relatórios que agrupam por origem. Autor e observação já distinguem o portal, sem migration.
- **Aceitar particular quando o convênio não cobre:** o paciente poderia marcar sem entender o custo. Fica com a recepção, que explica e combina.
- **Reagendar pelo portal:** mais um fluxo com regras de prazo. Cancelar e marcar de novo cobre o caso, e o reagendamento continua com a recepção e o agente.
- **Página com script (calendário interativo):** o CSP do portal não permite script, e formulários simples funcionam em qualquer celular.

## Consequências
- **Sem migration.** A configuração opcional `portal_max_agendamentos` fica nas políticas do hospital (`tenants.settings`).
- **Portal:**
  - `GET /portal/marcar` (lista e horários);
  - `POST /portal/marcar` e `POST /portal/fila` (com CSRF);
  - link "Marcar consulta ou exame" no painel.
- **Código:** serviço `portalAgenda.ts`; `getAvailability` aceita o paciente já identificado.
- **Correção no portal:** as respostas (página ou redirect) só saem depois do COMMIT. Antes, o navegador podia pedir a página seguinte antes de a transação terminar e ver o estado antigo: a sessão ainda aberta depois de sair, ou o painel sem o agendamento recém-marcado. O CI pegou essa corrida no teste "sair encerra a sessão".
- **e2e 98zn:**
  - sessão; lista só do bot; horários e preço;
  - procedimento da equipe e cirurgia indisponíveis;
  - CSRF e slot adulterado;
  - marcação com autor, financeiro, auditoria e evento;
  - duplicidade; limite de 3 (também com slot antigo);
  - fila de espera; pendência financeira.
- **Para o hospital:** revisar quais procedimentos ficam liberados ao bot (`bot_bookable`), porque agora valem também para o portal.
