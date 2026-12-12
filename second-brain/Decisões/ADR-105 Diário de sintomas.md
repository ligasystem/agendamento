---
tipo: decisao
status: aceita
data: 2026-12-12
projeto: "[[LigaSystem]]"
tags: [adr, portal, quimioterapia, seguranca-do-paciente, enfermagem]
---
# ADR-105: Diário de sintomas

## Contexto
Entre um ciclo e outro de quimioterapia, o paciente fica em casa e os efeitos (febre, vômito, diarreia, feridas na boca) aparecem justamente nesses dias. A febre até 21 dias depois da quimio pode ser neutropenia febril, uma emergência. Hoje o hospital só sabe disso se o paciente liga ou chega ao pronto atendimento. A nutrição (ADR da nutrição) registra sintomas, mas na consulta. O relato do paciente fora do hospital, com triagem e retorno da equipe, melhora a segurança e evita internações.

## Decisão
- **Relato:** pelo portal (ou pela equipe, por telefone). Traz 10 sintomas em 4 graus (nenhum, leve, moderado, grave), a temperatura (opcional) e uma observação.
  - Sintomas: enjoo, vômito, diarreia, intestino preso, feridas na boca, dor, cansaço, falta de ar, sangramento e falta de apetite.
  - A escala é simples e inspirada no PRO-CTCAE, em palavras do paciente.
- **Quimio de referência:** a última sessão do tipo medicação realizada até 21 dias antes; o relato guarda o agendamento e quantos dias se passaram.
- **Regras de alarme**, fixas no servidor:
  - **urgente** (ligar em até 1 h): febre ≥ 37,8 °C até 21 dias após a quimio (suspeita de neutropenia febril); falta de ar grave; sangramento moderado ou grave; vômito ou diarreia graves;
  - **moderado** (ligar em até 24 h): febre sem quimio recente; qualquer outro sintoma grave; vômito ou diarreia moderados; sangramento leve;
  - os motivos ficam no relato, em palavras da equipe.
- **Alerta:** o relato com alarme entra na fila da equipe (aba Sintomas), com os urgentes primeiro e o prazo; passou do prazo, aparece "fora do prazo".
  - A equipe liga e registra a conduta (orientado, consulta antecipada, pronto atendimento, internação ou sem contato) e a nota, uma vez.
- **Portal:**
  - aparece para quem fez quimio nos últimos 60 dias ou tem uma marcada;
  - com alarme, o portal avisa que a equipe vai ligar e manda procurar o pronto atendimento se piorar ou se a ligação não vier; o aviso de emergência (192) fica sempre visível;
  - o paciente vê os 5 últimos relatos e se a equipe já registrou o contato;
  - até 6 relatos pelo portal em 24 h.
- **Imutável:** o relato não muda depois de gravado (gatilho); só o tratamento do alerta, uma vez.
- **Permissões:** recepção e farmácia (a "frente", como na chamada) registram relatos e contatos; a equipe toda vê.

## Alternativas consideradas
- **Escala CTCAE completa (graus 1–5 por termo médico):** precisa de avaliação clínica; o paciente não gradua sozinho. A escala do paciente é mais simples e o alarme é conservador.
- **Avisar a equipe pelo WhatsApp (LigaZap):** a fila na tela já tem prazo; o aviso por mensagem fica para combinar com o LigaZap (evento para o telefone de plantão).
- **Mandar o paciente direto ao pronto atendimento em todo alarme:** gera ida desnecessária no moderado; a ligação da equipe decide, e o aviso de piora continua.

## Consequências
- **Migration 093:** `symptom_reports` (RLS; o app lê, insere e atualiza, sem apagar; gatilho que congela o relato e o contato tratado; índice dos alertas abertos).
- **API:**
  - `GET /api/v1/symptom-reports?situacao=abertos|tratados|todos&busca=` (com a contagem);
  - `POST /symptom-reports` (relato por telefone), `GET /symptom-reports/:id`, `POST /symptom-reports/:id/contact`.
- **Portal:** seção "Como você está?" e `GET/POST /portal/sintomas` (CSRF).
- **Aba "Sintomas"** (prefixo `sd`).
- **e2e 98zx:**
  - permissões e validação;
  - regras (febre após a quimio × sem quimio, falta de ar grave, moderados, sem alarme) e prazos;
  - fila e contagem (com o fora do prazo); contato; gatilho;
  - portal (formulário, aviso de urgência, CSRF, validação, limite diário, quem não faz quimio); auditoria e RLS.
