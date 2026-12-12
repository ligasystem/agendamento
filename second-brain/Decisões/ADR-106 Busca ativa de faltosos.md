---
tipo: decisao
status: aceita
data: 2026-12-12
projeto: "[[LigaSystem]]"
tags: [adr, agenda, recepcao, portal, adesao, quimioterapia]
---
# ADR-106: Busca ativa de faltosos

## Contexto
A falta (agendamento marcado como "faltou") hoje só muda o status e dispara o evento `appointment.no_show` para o LigaZap, que ainda não o trata. Na oncologia, faltar à quimio, à radioterapia ou à primeira consulta atrasa o tratamento e piora o resultado. A recepção liga para os faltosos, mas sem lista, prazo nem registro: não se sabe quem já foi procurado, quem remarcou, quem desistiu ou morreu. A radioterapia já tem a reposição de frações (ADR-010), mas não o contato com o paciente.

## Decisão
- **Lista calculada:** as faltas dos últimos 60 dias, sem tabela nova para a fila. Cada falta tem um grupo:
  - **quimioterapia** (agendamento de medicação), **radioterapia** (procedimento da modalidade radioterapia) e **primeira consulta**, que são de prioridade alta, com o primeiro contato em até 1 dia depois da falta;
  - **outros**, com o primeiro contato em até 3 dias.
- **Situação**, também calculada:
  - **remarcado**: o paciente tem um agendamento novo do mesmo procedimento, criado depois da falta e para depois dela (agendado, confirmado, em atendimento ou realizado). A falta sai da fila sozinha;
  - **encerrado**: com desfecho registrado;
  - **em contato**: com ao menos uma tentativa;
  - **pendente**: sem nada; depois do prazo, aparece "fora do prazo". A fila mostra os atrasados e os de prioridade alta primeiro.
- **Registro** (`no_show_actions`), só de inclusão:
  - **tentativa**: canal (telefone, WhatsApp, presencial), resultado (sem resposta, recado, contato) e observação;
  - **desfecho**: desistiu, trata em outro serviço, internado, óbito ou sem contato, com nota obrigatória, um por falta. "Sem contato" só depois de 3 tentativas.
  - Falta remarcada ou encerrada não aceita registro novo (409). O desfecho mostra os agendamentos futuros do paciente para a recepção revisar a agenda; não muda o cadastro nem cancela nada.
- **Contagem:** faltas a contatar, prioridade alta, fora do prazo e a taxa de recuperação (das faltas que saíram da fila, quantas foram remarcadas).
- **Portal:** a falta dos últimos 30 dias ainda aberta aparece em "Sentimos sua falta", com o link para remarcar quando o procedimento pode ser marcado pelo portal (consulta ou exame liberado); se não, pede para falar com a recepção.
- **Permissões:** a equipe toda vê; recepção e farmácia (a "frente") registram tentativas e desfechos.

## Alternativas consideradas
- **Tabela de fila com status:** duplicaria o estado do agendamento; a remarcação teria de ser marcada à mão. Calcular pela agenda é sempre coerente.
- **Mensagem automática pelo WhatsApp:** o evento `appointment.no_show` já sai; a mensagem ao paciente fica para combinar com o LigaZap.
- **Registrar óbito no cadastro do paciente:** exige confirmação (certidão) e afeta outros módulos; fica para uma decisão própria.

## Consequências
- **Migration 094:** `no_show_actions` (RLS; o app só lê e insere; gatilho que recusa alteração; um desfecho por falta) e índice das faltas em `appointments`.
- **API:** `GET /api/v1/no-shows?situacao=abertos|pendente|em_contato|remarcado|encerrado|todos&grupo=&busca=` (com a contagem), `GET /no-shows/:id`, `POST /no-shows/:id/attempts`, `POST /no-shows/:id/outcome`.
- **Aba "Faltosos"** (prefixo `bf`) e seção "Sentimos sua falta" no portal.
- **e2e 98zy:** grupos, prioridade e prazo; remarcação; janela de 60 dias; permissões e validação; tentativas; mínimo de 3 para "sem contato"; desfecho e 409; contagem; gatilho; portal; auditoria e RLS.
- **Pendências:** combinar com o LigaZap a mensagem ao faltoso (evento `appointment.no_show`); definir com a recepção quem cuida da fila e o roteiro da ligação.
