---
tipo: decisao
status: aceita
data: 2026-12-12
projeto: "[[LigaSystem]]"
tags: [adr, recepcao, documentos, portal, agenda, exames, lgpd]
---
# ADR-102: Pedido de exames

## Contexto
O pedido de exames saía à mão. O hospital não sabia se o paciente marcou a mamografia que o médico pediu, a guia não trazia o preparo e não havia como conferir se alguém acrescentou um exame no papel (fraude comum com convênio). O laboratório interno já tem os seus pedidos (ADR do laboratório), mas imagem e exames de fora não tinham documento. A receita (ADR-097) e o encaminhamento (ADR-101) já resolvem o documento congelado com código de verificação e a situação tirada da agenda.

## Decisão
- **Emissão:** a recepção emite a solicitação (`PEX-AAAA-NNNNNN`) do atendimento em andamento ou realizado, no dia ou no seguinte, em nome do médico do atendimento (nome e CRM congelados), que assina à mão.
  - Até 15 exames; indicação clínica obrigatória; CID-10 opcional; rotina ou urgente.
- **Cada item** é um exame do hospital ou um exame de fora:
  - **do hospital:** um procedimento do tipo exame do cadastro, com o nome do cadastro; a guia mostra o preparo (e o jejum). O mesmo exame não se repete no pedido, e consulta não entra (vai pelo encaminhamento);
  - **de fora:** o nome escrito, para o paciente fazer em outro serviço.
- **Situação pela agenda:** o primeiro agendamento ativo ou realizado do exame, a partir da emissão, cumpre o item. Cada agendamento cumpre um só item, do pedido mais antigo para o mais novo, para que um exame não cumpra dois pedidos.
  - O pedido fica pendente (há exame do hospital a marcar), agendado, realizado (todos os do hospital realizados) ou emitido (só exames de fora).
- **Cancelamento** com motivo, menos quando algum exame do pedido já foi realizado.
- **Texto congelado:** hash e gatilho no banco; o banco recusa acrescentar exame.
- **Conferência pública** em `/verificar` (o mesmo endereço dos outros documentos): válido ou cancelado, paciente abreviado, médico e a lista de exames, para o laboratório notar acréscimo. A indicação clínica e o CID não aparecem.
- **Portal:** o paciente vê e imprime os pedidos dos últimos 12 meses, com a situação de cada exame e o link para marcar o exame do hospital que o portal permite.
- **Permissões:** a recepção emite e cancela; a equipe toda consulta e imprime.

## Alternativas consideradas
- **Validade do pedido:** convênios têm prazos diferentes para aceitar o pedido. O sistema não inventa uma validade; o convênio confere a data impressa.
- **Gerar a guia SP/SADT do convênio na emissão:** a guia TISS já sai no faturamento a partir do agendamento (ADR-063); o pedido é o documento do médico, que vem antes.
- **Esconder os exames na conferência pública:** sem eles, o laboratório não nota o exame acrescentado. A indicação e o CID, que dizem o porquê, ficam de fora.
- **Unir ao pedido do laboratório interno:** aquele pedido segue o fluxo da coleta e do resultado; este é a guia do paciente. O exame de laboratório pode constar no pedido como exame de fora ou do hospital, conforme o cadastro.

## Consequências
- **Migration 090:** `exam_requests` (RLS; o app lê, insere e atualiza, sem apagar; gatilho que congela o emitido) e a função `exam_request_lookup` para `/verificar`.
- **API:**
  - `GET /api/v1/exam-requests?situacao=&busca=` (lista com a contagem);
  - `POST /exam-requests`, `GET /exam-requests/:id`, `GET /exam-requests/:id/print`, `POST /exam-requests/:id/cancel`.
- **Portal:** seção "Pedidos de exame" e `/portal/pedido-exames/:id`.
- **Aba "Pedidos de exame"** na tela da equipe.
- **e2e 98zu:**
  - permissões e regras de emissão; validação;
  - itens do hospital e de fora; preparo; urgente; CID;
  - situação pela agenda; um agendamento não cumpre dois pedidos;
  - lista; cancelamento; gatilho contra acréscimo;
  - impressão; `/verificar` com os exames e sem a indicação; portal; auditoria e RLS.
- Dois testes antigos dependiam do dia da semana (prazo da denúncia em dias úteis e duas datas do aditivo que caíam na mesma segunda) e falhavam num sábado; foram corrigidos junto.
