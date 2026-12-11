---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, recepcao, fila, tv, lgpd, prioridade]
---
# ADR-099: Painel de chamada

## Contexto
A agenda sabia quem estava marcado, mas não quem já tinha chegado. A recepção chamava pelo nome em voz alta, sem ordem registrada, e ninguém media a espera. O "Check-in" da agenda já punha o agendamento em atendimento, sem fila no meio.

O atendimento prioritário é lei:
- **Lei 10.048/2000:** pessoa com deficiência, idoso de 60 anos ou mais, gestante, lactante, pessoa com criança de colo e obeso. Fonte: [artigo da Fiocruz](https://www.cadernos.prodisa.fiocruz.br/index.php/cadernos/article/view/462/676).
- **Estatuto da Pessoa Idosa, art. 3º, § 2º** (Lei 13.466/2017, atualizada pela Lei 14.423/2022): prioridade especial aos maiores de 80 anos sobre os demais idosos. Fontes: [Lei 13.466/2017](https://planalto.gov.br/ccivil_03/_Ato2015-2018/2017/Lei/L13466.htm) e [Estatuto, texto compilado](https://www.planalto.gov.br/ccivil_03/leis/2003/l10.741compilado.htm).

## Decisão
- **Chegada:** a recepção gera a senha do dia para um agendamento de hoje (agendado ou confirmado), pela aba Chamada ou pelo botão "Chegada (senha)" da agenda.
  - `N012` é atendimento normal; `P013`, prioritário. A numeração é do dia e única por hospital.
  - 80+ e 60+ vêm da data de nascimento do cadastro. Gestante, lactante, criança de colo, pessoa com deficiência (inclui TEA) e obesidade a recepção marca.
  - Há uma senha ativa por agendamento; cancelar libera uma nova.
- **Chamar o próximo da sala:**
  - ordem: 80+ primeiro, depois os prioritários, depois o horário marcado, depois a chegada. O horário marcado vem antes da chegada para que quem chega cedo não passe à frente.
  - também dá para chamar uma senha específica, para outra sala;
  - "Rechamar" conta as vezes;
  - "Não apareceu" marca ausente, e a senha pode voltar à fila.
- **Iniciar atendimento:** põe a senha e o agendamento em atendimento. As regras da agenda continuam valendo (por exemplo, a validação farmacêutica da infusão).
- **TV:** `/painel/<token>`, sem login e sem script.
  - Atualiza sozinha a cada 6 s (meta refresh) e mostra as chamadas das últimas 3 horas; a mais recente pisca por 30 s.
  - Exibe só a senha e a sala. Se o painel permitir, também o primeiro nome e a inicial do sobrenome ("Maria S."), nunca o procedimento ou o prontuário (LGPD: mínimo necessário).
  - O painel pode filtrar salas. O admin cria e revoga; o token só aparece na criação (no banco fica o hash).
- **Espera:** medida da chegada à primeira chamada. A tela mostra a média e a maior espera do dia, e cada senha mostra a sua.
- **Portal:** o paciente vê a senha de hoje, a sala e se já foi chamado.
- **Permissões:**
  - recepção (e admin) registra a chegada e cancela;
  - recepção e farmácia (salas de infusão) chamam, iniciam e marcam ausência;
  - os outros perfis só consultam.

## Alternativas consideradas
- **TV com script, por WebSocket ou som:** a CSP proíbe script inline, e navegador de TV costuma bloquear áudio sem interação. A página sem script funciona em qualquer smart TV ou Chromecast, e a atualização a cada 6 s basta para uma sala de espera.
- **Mostrar o nome completo:** expõe o paciente a toda a sala de espera. A senha resolve, e o nome abreviado é opção por painel.
- **Ordem só pela chegada:** quem chega cedo passaria na frente de quem está no horário. A lei de prioridade continua acima de tudo.
- **Autoatendimento ("Cheguei") pelo portal:** sem conferir que o paciente está no hospital, geraria senha de quem ainda está a caminho. Fica para um totem ou um QR code na recepção.

## Consequências
- **Migration 087:**
  - `call_panels` e `queue_tickets` (RLS; o app lê, insere e atualiza, sem apagar);
  - função `call_panel_lookup` para a TV.
- **API:**
  - `GET /api/v1/queue`;
  - `POST /queue/tickets`, `/queue/next`, `/queue/tickets/:id/{call,start,absent,requeue,cancel}`;
  - `GET/POST /queue/panels`, `POST /queue/panels/:id/revoke`.
- **Página pública:** `/painel/:token`.
- **e2e 98zr:**
  - permissões, chegada fora do dia ou já realizada, duplicidade;
  - senhas N/P e prioridade pela idade e pelo motivo;
  - ordem de chamada; rechamar, ausente, volta, outra sala;
  - início com o agendamento; fila vazia; resumo e filtro por sala; cancelamento e nova senha;
  - TV sem nome e com nome, filtro por sala, revogação e token inválido;
  - portal; auditoria e RLS.
