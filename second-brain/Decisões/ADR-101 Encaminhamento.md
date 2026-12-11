---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, recepcao, documentos, portal, agenda, lgpd]
---
# ADR-101: Encaminhamento

## Contexto
O médico encaminhava o paciente a outra especialidade num papel solto. No hospital, ninguém acompanhava se a consulta com o especialista tinha sido marcada. Para fora, a resposta do especialista (contrarreferência) voltava na mão do paciente e se perdia. O sistema já emite atestado (ADR-096) e receita (ADR-097) com texto congelado e código de verificação, e o retorno programado (ADR-098) já tira a situação da agenda. O encaminhamento junta essas duas peças.

## Decisão
- **Emissão:** a recepção emite a guia do atendimento em andamento ou realizado, no dia ou no seguinte, em nome do médico do atendimento (nome e CRM congelados), que assina à mão. Código `ENC-AAAA-NNNNNN`.
  - Prioridade: eletivo, prioritário ou urgente.
  - Motivo obrigatório; resumo clínico e CID-10 opcionais.
- **Interno:** para uma especialidade do hospital.
  - A guia aponta a consulta da especialidade (de preferência a primeira consulta). Sem consulta ativa no cadastro, a emissão é recusada e a equipe encaminha para fora.
  - A situação vem da agenda, como no retorno: uma consulta da especialidade marcada a partir da emissão cumpre o encaminhamento ("agendado", depois "realizado"). Cancelada ou falta, volta a "a agendar". Uma consulta anterior não cumpre um encaminhamento novo.
  - Prazo para agendar pela prioridade: urgente 2 dias, prioritário 15, eletivo 60. Passou, fica "atrasado".
  - Só um encaminhamento interno em aberto por paciente e especialidade.
- **Externo:** para outro serviço (especialidade e serviço em texto). A recepção registra a contrarreferência uma vez, quando o paciente traz a resposta: de quem veio e o texto.
- **Guia impressa:** destino, prioridade, paciente (nascimento e prontuário), motivo, resumo, CID, assinatura e um quadro de contrarreferência para o especialista preencher.
- **Conferência pública** em `/verificar`, o mesmo endereço do atestado e da receita: válido ou cancelado, o paciente abreviado, o destino, a prioridade e o médico. Motivo, resumo e CID não aparecem (sigilo médico).
- **Portal:** o paciente vê e imprime os encaminhamentos dos últimos 12 meses. No interno sem consulta marcada, aparece o link para marcar quando a consulta é liberada ao portal.
- **Texto congelado:** hash e gatilho no banco. O cancelamento exige motivo e não vale para o encaminhamento já cumprido.
- **Permissões:** a recepção emite, registra a contrarreferência e cancela; a equipe toda consulta e imprime.

## Alternativas consideradas
- **Marcar a consulta junto com a emissão:** a agenda do especialista nem sempre está aberta, e o paciente escolhe o dia. A situação tirada da agenda vale para a marcação feita pela recepção, pelo agente do WhatsApp ou pelo próprio paciente no portal.
- **Lista de espera da especialidade:** a lista de espera (aba Fila de espera) é por vaga; o encaminhamento é um documento com motivo clínico e prazo. Quem não acha vaga continua indo para a lista de espera.
- **Contrarreferência no interno:** a resposta do especialista do hospital já fica no atendimento dele; registrá-la de novo duplicaria o prontuário.
- **Mostrar o motivo na conferência pública:** quem tem o código veria o dado de saúde. O papel já traz o motivo para o especialista.

## Consequências
- **Migration 089:** `referrals` (RLS; o app lê, insere e atualiza, sem apagar; gatilho que congela o emitido) e a função `referral_lookup` para `/verificar`.
- **API:**
  - `GET /api/v1/referrals?situacao=&destino=&prioridade=&busca=` (lista com a contagem);
  - `POST /referrals`, `GET /referrals/:id`, `GET /referrals/:id/print`;
  - `POST /referrals/:id/counter-referral`, `POST /referrals/:id/cancel`.
- **Portal:** seção "Encaminhamentos" e `/portal/encaminhamento/:id`.
- **Aba "Encaminhamentos"** na tela da equipe.
- **e2e 98zt:**
  - permissões, atendimento não realizado, fora do prazo, médico sem CRM, especialidade sem consulta, validação;
  - interno e externo; duplicidade; situação pela agenda (agendado, cancelado, realizado); consulta anterior não cumpre;
  - atrasado pela prioridade; lista e busca;
  - contrarreferência; cancelamento; gatilho;
  - impressão; `/verificar` sem motivo e sem CID; portal; auditoria e RLS.
