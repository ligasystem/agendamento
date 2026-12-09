---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, agenda, multidisciplinar]
---
# ADR-060: Agenda multidisciplinar (jornadas)

## Contexto
Na oncologia, a primeira consulta costuma envolver várias especialidades: mastologia, nutrição e psico-oncologia no mesmo dia, uma depois da outra. Há também a consulta conjunta, com dois profissionais atendendo o paciente ao mesmo tempo. A recepção marcava cada consulta separadamente, o que trazia três problemas:
- O paciente ficava horas esperando entre as consultas.
- O paciente vinha em dias diferentes.
- Uma consulta era marcada e a outra não, porque o horário acabava entre uma marcação e outra.

## Decisão
- `care_pathways` (migration `059_jornadas`) define a jornada: código, nome, modo e etapas na ordem (`care_pathway_steps`, cada uma um procedimento).
  - **sequencial:** cada etapa começa depois do fim da anterior, com espera de no máximo `max_gap_minutes`. Como a espera é curta, todas caem no mesmo dia.
  - **conjunta:** todas as etapas começam no mesmo horário, cada uma com um profissional diferente. Só aceita consultas.
  - Cirurgia e infusão ficam de fora, porque têm agenda própria (mapa cirúrgico, poltronas).
- Cada etapa continua sendo um agendamento comum: conflitos, cobertura, pendência financeira, estoque, lembretes e webhooks de sempre.
  - `appointment_groups` liga as etapas e `appointments.group_id` aponta o grupo.
  - O LigaZap recebe um `appointment.created` por etapa, como já recebia.
- A disponibilidade busca os horários livres de cada etapa no período (a mesma `findSlots` da agenda) e os combina em memória:
  - no modo sequencial, encadeia a etapa seguinte mais cedo que respeita a espera;
  - no modo conjunto, agrupa por horário e escolhe um profissional diferente para cada etapa.
  - Cada etapa da opção traz o seu `slot_token`.
- O agendamento cria todas as etapas numa transação, a partir dos `slot_tokens`:
  - o servidor confere a ordem das etapas e a regra de horário (espera ou início comum), sem confiar na combinação que o cliente enviou;
  - se uma etapa falhar (horário ocupado no meio-tempo, conflito do paciente, cobertura), nada fica e o erro diz qual etapa foi.
- Na consulta conjunta, o conflito "paciente já tem agendamento neste horário" ignora as outras etapas do mesmo grupo, mas continua valendo para qualquer outro agendamento.
- Cancelar o grupo cancela, numa operação só (`releaseAppointments`), as etapas ainda agendadas ou confirmadas, com estorno de estoque e aviso à fila. Uma etapa também pode ser cancelada sozinha.
- Rotas:
  - `GET /pathways`
  - `POST /pathways` (admin)
  - `PATCH /pathways/:id {ativo}` (admin)
  - `GET /pathways/:codigo/availability`
  - `POST /pathways/:codigo/appointments` (recepção)
  - `GET /appointment-groups/:id`
  - `POST /appointment-groups/:id/cancel` (recepção)
- Tela: em "Novo agendamento", a seção "Jornada multidisciplinar" busca as opções, agenda e cancela a jornada inteira. Para o admin, a mesma seção cadastra jornadas (até 6 etapas em ordem) e as desativa ou reativa.

## Alternativas
- **Um agendamento com vários profissionais (participantes):** exigiria levar a regra de "profissional ocupado" para uma segunda tabela. As restrições `EXCLUDE` não cruzam tabelas, então a proteção contra overbooking dependeria só de locks.
- **Combinar no banco (SQL recursivo):** mais difícil de ler e de testar. Com 2 a 6 etapas e algumas centenas de horários, combinar em memória é imediato.

## Consequências
- Aplicada em produção em 09/12/2026 (migration `059_jornadas`): três tabelas vazias com RLS e coluna `group_id` nula nos 14 agendamentos existentes. O pg_cron segue sem erro e o Supabase não apontou avisos de segurança.
- O agente do WhatsApp não agenda jornadas. As etapas multiprofissionais do seed (nutrição e psico) não são agendáveis pelo bot, e a jornada exige escolher entre opções compostas, o que fica com a recepção.
- O admin cadastra, desativa e reativa jornadas na própria tela ("Cadastrar jornadas", na seção de jornada do Novo agendamento) ou pela API (`POST /pathways`). O seed de demonstração traz `MAMA-1A` (sequencial) e `CONJ-SUP` (conjunta), com uma psicóloga, uma agenda de nutrição e uma de psico-oncologia.
- Reagendar a jornada inteira (`POST /appointment-groups/:id/reschedule`, botão na tela) segue o reagendamento de um agendamento só:
  - numa transação, as etapas atuais ficam `reagendado` e as novas entram no mesmo grupo, com `rescheduled_from` apontando para a etapa antiga do mesmo procedimento;
  - convênio, guia e autorização são mantidos, e o LigaZap recebe `appointment.rescheduled` por etapa;
  - só vale com todas as etapas agendadas ou confirmadas. Se alguma já aconteceu, as restantes se reagendam uma a uma.
