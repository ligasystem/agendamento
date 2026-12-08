---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, laudos, exames, whatsapp]
---
# ADR-013: Gestão de laudos sem o texto do laudo

## Contexto
O centro de diagnóstico precisa saber quais exames realizados ainda não têm laudo, quais passaram do prazo, quem foi
avisado de um achado crítico e se o paciente recebeu o resultado. O laudo em si é escrito e assinado no RIS/PACS.

## Decisão
- Migration 014: `exam_reports`, uma linha por exame a partir do início do laudo. Exame `realizado` sem linha é
  **pendente**; o fluxo é pendente → em laudo → liberado → entregue. Frações de radioterapia não entram.
- **Não guardamos o texto do laudo** nem o PDF: só o fluxo, o médico laudador, datas, achado crítico e entrega. Duplicar
  conteúdo clínico aqui exigiria assinatura digital (ICP-Brasil) e mais exposição de dado sensível (LGPD).
- Prazo em dias úteis (seg–sex) contado da data do exame, por modalidade (`PRAZO_PADRAO` em `src/services/laudos.ts`,
  ajustável em `tenants.settings.report_sla_days`). Feriados não entram na conta.
- Achado crítico exige registrar a quem foi comunicado. Liberar **sem** achado crítico enfileira `report.ready` com a
  mensagem pronta para o WhatsApp; **com** achado crítico o paciente não é avisado automaticamente: a conversa fica com o médico.
- A recepção (secretaria do diagnóstico) movimenta a fila; não há papel de radiologista no sistema. Tudo auditado.

## Consequências
- O LigaZap hoje não consome os webhooks do LigaSystem: para o paciente receber o aviso, o LigaZap (ou outro receptor)
  precisa assinar `report.ready` e enviar `mensagem_whatsapp`.
- [[ADR-004 Outbox transacional para webhooks]]
- [[ADR-008 Integração com o LigaZap]]
