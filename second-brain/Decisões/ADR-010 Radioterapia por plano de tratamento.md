---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, agenda, radioterapia]
---
# ADR-010: Radioterapia por plano de tratamento

## Contexto
A radioterapia não é marcada sessão a sessão: o radio-oncologista prescreve um plano (dose total em Gy, número de
frações, região alvo, CID) e o paciente vem todo dia útil, em geral no mesmo horário, por semanas.

## Decisão
- Tabela `radiotherapy_courses` (migration 011) guarda o plano. Cada fração é um **agendamento comum** (tipo `exame`,
  no equipamento de modalidade `radioterapia`), ligado ao plano por `radiotherapy_course_id` e `fraction_number`.
  Assim conflitos (EXCLUDE + `slot_conflicts`), estoque, cobertura, financeiro, check-in e auditoria são os mesmos da agenda.
- Criação tudo-ou-nada, só pela equipe: dia sem grade do acelerador ou com bloqueio passa a fração para o próximo dia útil;
  no dia, vale o horário preferido ou o livre mais próximo dentro da grade.
- WhatsApp: só a 1ª fração gera `appointment.created` e lembretes (a 011 refaz `enqueue_reminders` com essa regra).
  As demais vão no cronograma impresso pela recepção.
- Falta ou cancelamento avulso: "Repor frações" agenda as que faltam depois da última sessão. Suspender cancela as futuras
  sem uma mensagem por sessão; para retomar, cria-se um novo plano.

## Consequências
- Feriados dependem de `schedule_blocks`. Desde a aba Bloqueios (dez/2026) eles têm tela: "Feriados nacionais" bloqueia
  todas as salas no dia, e o cronograma mostra o motivo do deslocamento (ex.: "Feriado: Natal").
- O faturamento continua por sessão (um registro financeiro por fração); APAC de radioterapia fica para o módulo SUS.
