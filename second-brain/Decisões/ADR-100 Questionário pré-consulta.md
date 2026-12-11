---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, portal, recepcao, prontuario, alergias, lgpd]
---
# ADR-100: Questionário pré-consulta

## Contexto
A anamnese começava do zero no consultório. O paciente não lembrava a dose dos remédios, e a alergia contada de passagem nem sempre chegava ao prontuário. O prontuário já tem alergias estruturadas (substância, categoria, gravidade e "nega alergias"), que alimentam a central de infusão e a validação farmacêutica. Faltava o paciente informar antes, e alguém da equipe conferir e levar ao prontuário o que importa.

## Decisão
- **Quem responde e quando:**
  - o paciente, pelo portal, nos 30 dias antes de um agendamento ativo (agendado ou confirmado), até o horário marcado. Pode corrigir quantas vezes quiser até a revisão; as correções são contadas;
  - a recepção, com o paciente (sem portal ou sem celular), em agendamento ativo do dia em diante.
- **O que se pergunta** (um questionário por agendamento):
  - motivo da consulta e há quanto tempo;
  - remédios em uso (um por linha, até 20);
  - alergia: sim, não ou não sei; se sim, a que e qual reação (até 10);
  - doenças de uma lista curta (pressão alta, diabetes, coração, asma/DPOC, rins, fígado, AVC, câncer, tireoide, HIV, depressão/ansiedade, coagulação), outras doenças e cirurgias;
  - gestação, cigarro, álcool, se traz exames e observações.
  - O paciente marca uma declaração de que as informações são verdadeiras, pelo que sabe.
- **Conferência com o prontuário** (na lista da equipe), com alerta para:
  - alergia informada que não está no prontuário (comparação sem acento e sem maiúsculas);
  - "não sei";
  - "não tenho", mas o prontuário registra alergia ativa.
- **Revisão** (recepção ou farmácia):
  - para cada alergia nova, a equipe escolhe a categoria e a gravidade e a leva ao prontuário com a reação informada (ou "Informada pelo paciente no questionário pré-consulta"). A que já está no prontuário é pulada;
  - se o paciente disse que não tem alergia e o prontuário não tem nenhuma, a equipe pode registrar "nega alergias";
  - nota opcional. Revisado, o questionário não muda mais (gatilho no banco): correção, só pela recepção no prontuário.
- **Portal:** cada agendamento dos próximos 30 dias mostra o link do questionário ("respondido: ver ou corrigir" depois) ou "conferido pela equipe". O formulário é HTML puro, sem script (CSP).
- **Permissões:** a equipe toda consulta; a recepção responde pelo paciente; recepção e farmácia revisam.

## Alternativas consideradas
- **Gravar as alergias direto no prontuário pela resposta do paciente:** o texto livre do paciente ("dipirona", "remédio de pressão") não tem categoria nem gravidade, e uma alergia errada bloqueia medicamento na infusão. A equipe confere antes.
- **Formulário configurável por especialidade:** mais flexível, mas exige editor de formulários e versionamento. As perguntas de base servem a toda consulta; a coluna `version` deixa espaço para evoluir.
- **Perguntar pelo WhatsApp (agente de IA):** respostas longas e listas de remédios cabem mal na conversa. O link do portal já vai pelo WhatsApp.
- **Questionário por paciente, e não por agendamento:** a queixa muda a cada consulta; o histórico de respostas por agendamento mostra a evolução.

## Consequências
- **Migration 088:** `pre_visit_forms` (um por agendamento; RLS; o app lê, insere e atualiza, sem apagar; gatilho que trava o revisado).
- **API:**
  - `GET /api/v1/pre-visits?data=&situacao=pendente|respondido|revisado|alerta` (lista do dia com a contagem);
  - `GET /pre-visits/:id`, `PUT /pre-visits/:id` (recepção), `POST /pre-visits/:id/review`.
- **Portal:** `GET/POST /portal/questionario/:id`.
- **Aba "Pré-consulta"** na tela da equipe.
- **e2e 98zs:**
  - portal: link só nos 30 dias; formulário sem script; declaração obrigatória; alergia sem item; CSRF; resposta e correção; fora da janela; agendamento de outro paciente;
  - lista e alertas; resposta pela recepção e permissões;
  - revisão: permissões, sem resposta, "nega alergias" inválido, posição inexistente, alergias levadas ao prontuário e a já registrada pulada, "nega alergias" registrado, revisão repetida;
  - depois da revisão: portal, recepção e o gatilho do banco recusam alteração; auditoria e RLS.
