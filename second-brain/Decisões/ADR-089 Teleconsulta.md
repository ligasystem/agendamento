---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, teleconsulta, telemedicina, cfm, consentimento, ligazap]
---
# ADR-089: Teleconsulta

## Contexto
A Resolução CFM 2.314/2022 regula a telemedicina:
- a teleconsulta precisa do consentimento livre e esclarecido do paciente, registrado;
- o atendimento fica no prontuário;
- no seguimento de doença crônica, o CFM pede consulta presencial em intervalo de até 180 dias.

O hospital agenda pela recepção e pelo LigaZap, mas a consulta por vídeo era combinada à parte (link de reunião mandado à mão), sem registro do aceite e sem ligação com a agenda. O projeto precisa continuar 100% gratuito ([[ADR-006 Infraestrutura 100% gratuita]]).

## Decisão
- **Teleconsulta é uma forma de atendimento de uma consulta agendada:**
  - a recepção (ou o admin) informa o protocolo;
  - a consulta continua na agenda, com o mesmo horário, profissional e sala, sem mexer no núcleo do agendamento;
  - só consulta (422 `SO_CONSULTA`), só agendada ou confirmada (409 `CONSULTA_NAO_AGENDADA`) e ainda não terminada (422 `CONSULTA_PASSADA`);
  - uma teleconsulta ativa por consulta (409 `JA_E_TELECONSULTA`; índice único parcial).
- **Aviso, sem bloqueio:** quando não há consulta presencial realizada com o mesmo profissional nos últimos 180 dias. A primeira consulta a distância é permitida pela resolução, e quem decide é o médico.
- **Vídeo:**
  - Jitsi Meet, gratuito; o padrão é `https://meet.jit.si` e o admin pode trocar pelo Jitsi próprio do hospital;
  - a sala tem nome aleatório (`ls-` + 24 hex) e a URL entra só no link do médico e na página do paciente depois do aceite;
  - nada de vídeo passa pelo LigaSystem, e a videochamada não é gravada.
- **Link do paciente:**
  - `/tele/<token>`, com token aleatório de 192 bits; no banco fica só o SHA-256;
  - o reenvio gera outro token e o anterior para de valer;
  - a página é servida pelo próprio servidor, sem login e sem script (o CSP do painel continua valendo);
  - mostra o termo e o formulário de aceite (nome e caixa marcada) e, depois do aceite, o botão da sala, que abre 30 min antes e fecha 2 h depois do fim;
  - a busca do token usa uma função `SECURITY DEFINER` (`telehealth_lookup`) que devolve só sessão e hospital, e o resto corre sob RLS;
  - consulta encerrada ou cancelada → 410.
- **Consentimento:**
  - grava a versão do termo, o hash do texto lido, o nome, a data, o IP e o navegador, uma única vez;
  - também vai para a auditoria, com origem paciente;
  - o termo padrão segue a resolução e a LGPD; o admin pode editá-lo, e o texto novo sobe a versão.
- **WhatsApp:**
  - o evento `appointment.telehealth` leva o payload do agendamento, o link e a `mensagem_whatsapp`;
  - é aviso essencial: sai mesmo com oposição a mensagens;
  - paciente sem WhatsApp: a tela mostra o link para copiar.
- **Atendimento:**
  - Entrar (equipe) só com a sala aberta (422 `FORA_DO_HORARIO`) e passa a consulta a `em_atendimento`; sem aceite, só avisa;
  - Encerrar: como realizada, exige o aceite (422 `SEM_CONSENTIMENTO`) e dá baixa na consulta (`realizado`); como não realizada (queda, ausência), deixa a consulta para a recepção resolver;
  - cancelar a teleconsulta só antes de começar, e a consulta volta a ser presencial;
  - cancelar ou reagendar a consulta cancela a teleconsulta agendada; o novo horário pede uma nova.
- **Tela:** aba "Teleconsulta", com a lista do dia, nova teleconsulta, link para copiar, novo link, entrar, encerrar, cancelar e a configuração (admin).

## Alternativas consideradas
- **Vídeo dentro do painel (iframe do Jitsi):** exigiria abrir câmera e microfone no CSP e na Permissions-Policy do painel, que guarda dados de saúde. Abrir em outra aba mantém o painel fechado.
- **Plataformas pagas (Twilio, Daily, Zoom API):** têm custo por minuto ou assinatura, o que fere o ADR-006. O Jitsi próprio é gratuito e o hospital pode hospedá-lo.
- **Token do paciente em claro no banco:** um vazamento do banco abriria as salas. Com o hash, só quem recebeu o link entra.
- **Bloquear sem presencial em 180 dias:** a regra vale para o seguimento de doença crônica, não para toda consulta. Fica como aviso para o médico.
- **Modalidade como campo novo do agendamento:** mexeria na disponibilidade, nos relatórios e no contrato com o LigaZap. A tabela própria liga uma consulta comum à sessão de vídeo.

## Consequências
- **Migration 078:** `tenant_telehealth` (servidor e termo com versão) e `telehealth_sessions` (sala, hash do token, situação, aceite e encerramento), com RLS e a função `telehealth_lookup`.
- **e2e 98zh:**
  - 403 e 404; só consulta e só agendada; criação com envio e evento; repetida → 409; sem WhatsApp e sem presencial (avisos);
  - página do paciente (termo, sem script, no-store), link inválido, aceite sem marcar → 422;
  - reenvio invalida o link; entrar sem aceite (aviso); realizada sem aceite → 422; aceite único com hash e navegador;
  - encerrar com baixa; link encerrado → 410; fora do horário; encerrar sem iniciar;
  - cancelar e recriar; cancelar a consulta cancela a teleconsulta; lista do dia;
  - configuração (403, https, versão do termo, servidor novo); auditoria e RLS.
- **No meet.jit.si público:** o primeiro a entrar vira moderador depois de login Google/GitHub. Para salas sem esse passo, o hospital hospeda o próprio Jitsi e troca o endereço na configuração.
- **LigaZap:** precisa assinar `appointment.telehealth` e enviar a `mensagem_whatsapp` ao paciente.
- **Prontuário:** o médico registra a evolução no prontuário. A aba avisa, mas não há vínculo automático da evolução com a sessão.
