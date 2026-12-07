---
tipo: decisao
status: aceita
data: 2026-12-07
projeto: "[[LigaSystem]]"
tags: [adr, integracao, whatsapp, ligazap]
---
# ADR-008: Integração com o LigaZap pelo conector de API dele

## Contexto
O WhatsApp do hospital é atendido pelo LigaZap (repositório `ligazap/whatsapp`): multiatendimento com assistente
virtual **por regras** (botões e listas, aceite LGPD, triagem de emergência, lembrete na véspera). Não há IA no código.
O LigaZap já tem um **conector de API sem código** pensado para uma agenda externa (`backend/conector.js`), com
reenvio automático, ordem por consulta e diário sem dados do paciente.

## Decisão
- O LigaSystem implementa o contrato desse conector em `/api/v1/ligazap` (papel `api_bot_whatsapp`). **Nenhuma mudança no LigaZap.**
- Especialidade do LigaZap = 1 procedimento de consulta agendável pelo WhatsApp (a 1ª consulta).
- "Ocupados" = dia do profissional − horários livres do LigaSystem: o LigaZap só oferece o que o LigaSystem aceita.
- Agendar revalida tudo (início exato de um horário livre, conflitos, cobertura, estoque).
- Idempotência por `external_ref` (id da consulta/pedido no LigaZap): o conector reenvia sem duplicar.
- Prazos de cancelamento ficam com o LigaZap; aqui só agendamentos vindos dele podem ser cancelados/confirmados.
- Pedidos (modo solicitação) viram itens da fila de espera.

## Consequências
- Grade cadastrada **só no LigaSystem**: o conector do LigaZap ganhou a operação `listarGrade` (rota `GET /ligazap/grade`); no LigaZap a grade dos profissionais da integração fica só leitura e é refeita a cada sincronização do catálogo.
- Retorno, parecer, exames, infusão e cirurgia seguem pela recepção.
- Com o Render gratuito dormindo, a 1ª chamada pode falhar; o conector tenta de novo (2, 4, 8 min…). Tempo máximo no LigaZap: 20 s.
- Próximo passo possível (exige mudar o LigaZap): consulta de horários em tempo real e aviso imediato ao paciente quando a recepção remarca.

Detalhes: `docs/INTEGRACAO-LIGAZAP.md`.
