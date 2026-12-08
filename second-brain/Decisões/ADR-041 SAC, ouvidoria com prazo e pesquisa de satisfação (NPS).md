---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, sac, ouvidoria, satisfacao, nps, qualidade]
---
# ADR-041: SAC, ouvidoria com prazo e pesquisa de satisfação (NPS)

## Contexto
Reclamações, elogios e sugestões chegam por telefone, WhatsApp, e-mail, balcão e caixa de sugestões, e se perdem entre setores. A acreditação (ONA) e as operadoras pedem ouvidoria com protocolo, prazo, resposta ao manifestante e indicadores, e a direção quer medir a satisfação por atendimento.

## Decisão
- **Manifestação** (`ombudsman_cases`) com protocolo `OUV-AAAA-NNNNNN`:
  - tipo (reclamação, elogio, sugestão, solicitação, denúncia, informação), canal, área envolvida, descrição;
  - manifestante **identificado** (nome obrigatório, contato opcional) ou **anônimo** (sem nome, contato nem paciente);
  - paciente pelo prontuário e/ou atendimento pelo protocolo (o atendimento define o paciente; de outro paciente → 422).
- **Prazo em dias úteis** (sem sábado, domingo e feriado nacional): 10, ou 5 na prioridade alta; **denúncia é sempre alta**. Vencidas em destaque e filtráveis.
- **Fluxo**: aberta → **em análise** (encaminhada à área e a um responsável) → **respondida** → **encerrada**.
  - **parecer da área** é registrado durante a análise e é **obrigatório** antes de responder reclamação ou denúncia;
  - resposta com no mínimo 20 caracteres e o meio (telefone, WhatsApp, e-mail, presencial, carta); anônima só "sem retorno"; quem deixou contato precisa de retorno;
  - encerramento com a avaliação do manifestante (1–5) e se considerou resolvida;
  - **reabertura** em até 30 dias do encerramento, com motivo, novo prazo de 5 dias úteis e contador de reaberturas; depois disso, nova manifestação.
- **Histórico** (`ombudsman_events`) só de inclusão: registro, encaminhamento, parecer, resposta, encerramento, reabertura.
- **Pesquisa de satisfação** (`satisfaction_surveys`): nota 0–10 ("recomendaria?") por **atendimento realizado**, uma por atendimento, com comentário e canal.
  - **NPS** do período = % promotores (9–10) − % detratores (0–6), geral e por tipo de atendimento;
  - cada detrator vira **reclamação** com um clique (canal "pesquisa", paciente e atendimento já ligados, uma por pesquisa).
- **Painel do mês**: pendentes, vencidas, respondidas a encerrar, % respondidas no prazo, dias médios até a resposta, avaliação média, % resolvidas, por tipo e por área, NPS.
- **Acesso**: recepção, farmácia, faturamento e admin.

## Alternativas descartadas
- **Envio automático da pesquisa pelo WhatsApp**: depende de modelo aprovado na Meta e custo por conversa; a pesquisa é registrada por quem a coleta (o LigaZap pode chamar a API depois).
- **Prazo em dias corridos**: a prática de ouvidoria e a LAI usam dias úteis; corridos penalizariam feriados prolongados.
- **Ouvidoria só para admin**: o registro acontece no balcão e no telefone; a separação é pelo fluxo e pela auditoria, não pelo papel.

## Consequências
- Manifestação anônima não guarda dados pessoais; a identificada guarda só nome e contato informados (LGPD: finalidade de resposta).
- Feriados estaduais e municipais não descontam do prazo (só os nacionais); o prazo pode ser apertado nessas datas.
- Para usar em produção, a recepção registra as manifestações e pesquisas na aba SAC / Ouvidoria; não há carga de dados.
