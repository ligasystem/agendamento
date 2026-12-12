---
tipo: decisao
status: aceita
data: 2026-12-12
projeto: "[[LigaSystem]]"
tags: [adr, recepcao, documentos, portal, lgpd]
---
# ADR-103: Relatório médico

## Contexto
O paciente oncológico precisa de relatório médico para a perícia do INSS (auxílio por incapacidade), para a escola e para o trabalho. O relatório saía à mão ou no editor de texto, sem registro no sistema, sem como saber se o papel foi alterado e com o CID escrito sem autorização registrada. O atestado (ADR-096) já resolve o CID com autorização expressa, e os documentos seguintes (receita, encaminhamento, pedido de exames) já têm texto congelado e código de verificação.

## Decisão
- **Emissão:** a recepção emite o relatório (`REL-AAAA-NNNNNN`) a partir de um atendimento em andamento ou realizado, até 30 dias depois, em nome do médico do atendimento (nome e CRM congelados), que assina à mão.
  - O prazo é maior que o do atestado: a perícia costuma ser marcada semanas depois da consulta. O texto descreve o atendimento, cuja data aparece no relatório.
- **Finalidade:** perícia médica (INSS), escola, trabalho ou outra. Em "outra", o destinatário é obrigatório; nas demais, é opcional (ex.: "INSS", o nome da escola).
- **Conteúdo:** quadro clínico, tratamento (opcional) e conclusão (limitações, prognóstico, recomendações). O CID-10 só entra com a autorização expressa do paciente (Res. CFM 1.658/2002, art. 5º), como no atestado.
- **Um relatório válido por atendimento e finalidade:** para mudar, a recepção cancela (com motivo) e emite outro.
- **Texto congelado:** hash e gatilho no banco.
- **Conferência pública** em `/verificar`: válido ou cancelado, paciente abreviado, data do atendimento, finalidade, destinatário e médico. O texto e o CID não aparecem (sigilo); quem recebe compara o hash do rodapé para conferir o conteúdo.
- **Portal:** o paciente vê e imprime os relatórios válidos dos últimos 12 meses.
- **Permissões:** a recepção emite e cancela; a equipe toda consulta e imprime.

## Alternativas consideradas
- **Mostrar o texto na conferência pública:** ajudaria a perícia a notar alteração, mas expõe o quadro clínico a qualquer pessoa que tenha o código. Fica o hash.
- **Formulário próprio para cada destino (INSS, escola):** o relatório traz os elementos usuais (identificação do paciente, quadro, tratamento, conclusão, CID se autorizado, assinatura e CRM). Se algum destino exigir um formulário específico, ele vira um modelo à parte.
- **Relatório sem atendimento:** o relatório precisa de um ato médico. Sem atendimento recente, marca-se uma consulta.

## Consequências
- **Migration 091:** `medical_reports` (RLS; o app lê, insere e atualiza, sem apagar; gatilho que congela o emitido; índice único do válido por atendimento e finalidade) e a função `medical_report_lookup` para `/verificar`.
- **API:**
  - `GET /api/v1/medical-reports?situacao=&finalidade=&busca=`;
  - `POST /medical-reports`, `GET /medical-reports/:id`, `GET /medical-reports/:id/print`, `POST /medical-reports/:id/cancel`.
- **Portal:** seção "Relatórios médicos" e `/portal/relatorio/:id`.
- **Aba "Relatórios médicos"** na tela da equipe (prefixo `rm`).
- **e2e 98zv:**
  - permissões e regras de emissão (prazo de 30 dias, CRM, médico, CID sem autorização, destinatário em "outra");
  - emissão com CID autorizado; um válido por atendimento e finalidade;
  - lista e filtros; cancelamento; gatilho;
  - impressão; `/verificar` sem texto e sem CID; portal; auditoria e RLS.
