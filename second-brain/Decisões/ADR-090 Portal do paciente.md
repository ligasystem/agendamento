---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, portal, paciente, lgpd, seguranca, ligazap]
---
# ADR-090: Portal do paciente

## Contexto
O paciente só falava com o hospital pela recepção ou pelo WhatsApp (LigaZap). Para ver os próximos horários, o preparo ou se o laudo ficou pronto, precisava perguntar. Pedidos LGPD e consentimentos ([[ADR-086 LGPD - pedidos do titular e consentimentos]]) dependiam da recepção registrar. Criar contas com senha para pacientes (muitos idosos, acesso pelo celular) traria suporte de "esqueci a senha" e mais uma base de credenciais para proteger. O projeto precisa continuar gratuito ([[ADR-006 Infraestrutura 100% gratuita]]).

## Decisão
- **Acesso sem senha, por link pessoal:**
  - a recepção gera pelo prontuário; o agente do WhatsApp gera pelo telefone da conversa (com CPF quando há mais de um paciente no número);
  - o link vale 7 dias, só o SHA-256 do token fica no banco e há um link ativo por paciente: gerar outro revoga o anterior e encerra as sessões;
  - vai pelo WhatsApp (evento `patient.portal`, aviso pedido pelo paciente) ou a recepção copia.
- **Segundo fator simples:**
  - abrir o link pede a data de nascimento do cadastro, com comparação em tempo constante;
  - 5 erros seguidos bloqueiam o link e o acerto zera a contagem;
  - paciente sem data de nascimento não recebe link (422 `SEM_DATA_NASCIMENTO`).
- **Sessão:**
  - cookie `lsportal` HttpOnly, SameSite=Lax, só no caminho `/portal`, Secure em HTTPS;
  - 30 min renovados a cada acesso; só o hash fica no banco;
  - sair, revogar ou gerar novo link encerra a sessão.
  - As funções `portal_link_lookup` e `portal_session_lookup` (SECURITY DEFINER) só devolvem ids, e o resto roda com RLS do hospital.
- **Páginas:**
  - geradas no servidor, sem script (o CSP do painel vale aqui);
  - as ações são formulários com token anti-CSRF derivado da sessão;
  - as mensagens de volta são por código fixo, nunca texto livre na URL.
- **O que o paciente vê e faz:**
  - próximos agendamentos com preparo (jejum, acompanhante), confirmar presença e cancelar com motivo, pelas mesmas funções e regras do WhatsApp (prazo `bot_cancel_min_hours`, transições, evento para o LigaZap); só os agendamentos dele;
  - teleconsulta marcada: lembra de usar o link da teleconsulta ([[ADR-089 Teleconsulta]]);
  - atendimentos e laudos de 12 meses: em elaboração, pronto (retirar na recepção) ou entregue. Laudo com achado crítico aparece como "o hospital vai entrar em contato", porque o médico conversa antes;
  - financeiro: atendimentos particulares realizados e não pagos, com o total;
  - privacidade: preferências de consentimento por finalidade (canal `site`) e pedidos LGPD como titular, com a identidade "a conferir" pelo encarregado e a observação de que veio do portal.
- **Equipe:** aba "Portal do paciente" para gerar o link (enviar ou copiar), ver acessos, erros de data e situação, e revogar com motivo (recepção ou admin).
- **Auditoria:** geração, acesso, bloqueio e revogação do link; confirmações e cancelamentos com o paciente como autor.

## Alternativas consideradas
- **Conta com e-mail e senha:** tem custo de suporte, recuperação de senha e risco de credencial reutilizada. O link pelo WhatsApp já é o canal que o paciente usa.
- **Código por SMS ou e-mail:** SMS tem custo, e o e-mail falta em boa parte do cadastro. A data de nascimento é gratuita e cobre o repasse acidental do link.
- **CPF como segundo fator:** é mais fácil de vazar e de ser conhecido por terceiros (farmácias, cadastros). Nem todo paciente tem CPF no cadastro.
- **Mostrar o laudo no portal:** o texto do laudo fica no RIS/PACS ([[ADR-013 Gestão de laudos sem o texto do laudo]]); integrar arquivos fica para quando houver o PACS. O canal `portal` de entrega já existe na tabela de laudos.
- **Reagendar pelo portal:** exigiria escolher horário com a disponibilidade sem script; fica para uma versão com o fluxo do agente.

## Consequências
- **Migration 079:** `portal_links` e `portal_sessions`, com RLS, índice único de link ativo por paciente e as duas funções de busca.
- **e2e 98zi:**
  - 403; sem prontuário; sem data de nascimento; envio e evento;
  - agente pelo telefone (404, 422, revoga o anterior);
  - página sem script, link inválido, data errada (tentativas), cookie HttpOnly;
  - painel (sem cookie → 401), CSRF, confirmar com auditoria, agendamento de outro paciente;
  - cancelar fora do prazo, sem motivo e com antecedência (evento);
  - consentimento, pedido LGPD, sair;
  - bloqueio após 5 erros, novo link sem envio, revogar (403, 400, sessão cai, 409);
  - auditoria e RLS.
- **LigaZap:** precisa assinar `patient.portal` e oferecer o portal na conversa.
- **Em produção:** completar a data de nascimento dos pacientes.
