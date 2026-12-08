---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, pronto-atendimento, classificacao-de-risco, neutropenia-febril, sepse]
---
# ADR-027: Pronto-atendimento oncológico e classificação de risco

## Contexto
O paciente em quimioterapia que chega com febre pode estar neutropênico, e a neutropenia febril é uma emergência: o antibiótico deve começar em até 60 minutos da chegada. O mesmo vale para a suspeita de sepse. Sem registro de chegada, triagem e horários, não há como priorizar a fila nem medir esses tempos.

## Decisão
- **Migration 027: `emergency_visits`.** Cada passagem registra:
  - código `PA-AAAA-000001`, paciente, modo de chegada e queixa;
  - a última triagem: cor final, cor dada pela enfermagem, sinais vitais, nível de consciência, última quimioterapia, alertas e os motivos de elevação. As triagens anteriores ficam na auditoria;
  - atendimento médico, antibiótico, observação e desfecho (alta, internação, transferência, óbito, evasão).
  
  Um paciente não pode ter duas passagens abertas ao mesmo tempo.
- **Chegada:**
  - por CPF ou prontuário;
  - sem cadastro, um cadastro de urgência só com o nome (CPF e nascimento opcionais).
- **Classificação de risco:**
  - cores com tempo-alvo da chegada ao médico: vermelho imediato, laranja 10 min, amarelo 60, verde 120, azul 240;
  - a enfermagem escolhe a cor, e **o sistema só eleva, nunca baixa**:
    - **neutropenia febril suspeita:** temperatura ≥ 37,8 °C com quimioterapia nos últimos 30 dias. A data vem da agenda (última medicação realizada) ou é informada quando foi feita em outro serviço. Fica no mínimo laranja e com alerta de antibiótico em 60 min;
    - **sepse:** qSOFA ≥ 2 (FR ≥ 22, PAS ≤ 100, consciência alterada). Fica no mínimo laranja e com alerta de antibiótico;
    - SpO2 < 90% ou PAS < 90: no mínimo laranja;
    - dor ≥ 8: no mínimo amarelo;
  - a retriagem é permitida na fila e na observação. Um alerta, depois de ligado, não se apaga.
- **Fila:** primeiro quem ainda não foi triado, depois por cor e por ordem de chegada. Mostra a espera, o tempo-alvo e quem passou dele.
- **Atendimento:**
  - o médico só chama depois da triagem;
  - o antibiótico é registrado uma vez, com o tempo desde a chegada (no prazo ou fora dos 60 min);
  - o paciente pode ir para observação;
  - com alerta e sem antibiótico, o desfecho exige o motivo (exceto óbito).
- **Indicadores:**
  - aguardando triagem e médico, acima do tempo-alvo;
  - antibiótico pendente e atrasado, em atendimento e em observação;
  - passagens do dia por cor;
  - em 30 dias: porta-triagem e porta-médico médios, % atendidos no tempo-alvo, % com antibiótico em 60 min, evasões e internações.
- **Tela:** aba **Pronto-atendimento**, que atualiza a cada 30 s. Liga Assistencial → Pronto-Atendimento e Atendimento → Classificação de Risco / Triagem no menu. Acesso de toda a equipe.

## Consequências
- O protocolo é inspirado em Manchester, mas não usa os fluxogramas licenciados. A cor é da enfermagem, e o sistema só aplica as regras oncológicas e de sinais vitais acima.
- Internação a partir do PA: o desfecho registra a decisão, e a reserva do leito continua na aba Leitos.
