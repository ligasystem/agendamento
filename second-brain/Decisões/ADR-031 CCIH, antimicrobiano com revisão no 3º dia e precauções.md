---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, ccih, antimicrobiano, iras, multirresistente, precaucao, isolamento]
---
# ADR-031: CCIH, antimicrobiano com revisão no 3º dia e precauções

## Contexto
O paciente oncológico é o mais exposto a infecção: neutropenia, cateter totalmente implantado e PICC, internações repetidas. O programa de controle de infecção (Portaria 2.616/1998) e o gerenciamento do uso de antimicrobianos (*stewardship*) pedem três coisas:
- que o antimicrobiano de amplo espectro passe pela CCIH e seja reavaliado quando saem as culturas;
- que as infecções relacionadas à assistência (IRAS) sejam vigiadas por sítio e dispositivo;
- que o paciente colonizado ou infectado por germe multirresistente fique em precaução de contato.

Até aqui, nada disso existia no sistema, e a central de infusão não sabia quem estava em isolamento.

## Decisão
- **Pedido de antimicrobiano** (`antimicrobial_requests`, AM-AAAA-NNNNNN):
  - campos: paciente (prontuário ou atendimento), médico prescritor ativo, droga, dose e intervalo, via, indicação (empírica, terapêutica ou profilática), sítio (inclusive neutropenia febril), cultura coletada antes, início (até 7 dias atrás ou amanhã), dias previstos e justificativa;
  - não se pede de novo a mesma droga ativa para o mesmo paciente (`ANTIMICROBIANO_JA_ATIVO`).
- **Decisão da CCIH** (admin): aprova, ou reprova com recomendação. Quem registrou não decide (`MESMO_RESPONSAVEL`).
- **Revisão no 3º dia** (início + 2): o alerta fica no painel até ela ser registrada. A conduta é manter, descalonar, trocar ou suspender, com justificativa. Suspender encerra o pedido.
- **Encerramento** com motivo. O painel avisa o último dia previsto e o que passou da duração.
- **Alertas**: sem cultura antes do antimicrobiano (fora da profilaxia), profilaxia por mais de 24 h, revisão pendente, duração ultrapassada.
- **IRAS** (`infection_cases`, IR-AAAA-NNNNNN):
  - campos: sítio, dispositivo (cateter central, totalmente implantado, PICC, sonda vesical, ventilação), início (não futuro), microrganismo e resistência (MRSA, VRE, ESBL, KPC, resistente a carbapenêmico, outra);
  - um germe multirresistente exige o microrganismo e **abre a precaução de contato automaticamente**, sem duplicar se ela já estiver ativa;
  - a CCIH confirma (com o critério diagnóstico) ou descarta;
  - a infecção de corrente sanguínea com cateter é marcada como associada a cateter.
- **Precauções** (`patient_precautions`): contato, gotículas, aerossóis ou isolamento protetor. É uma ativa por tipo por paciente. Qualquer pessoa da equipe inicia, e **só a CCIH encerra**, com motivo (ex.: culturas de controle negativas). As ativas aparecem na **central de infusão** (Enfermagem), na lista e no detalhe.
- **Painel**:
  - antimicrobianos aguardando, em uso, com revisão pendente e que passaram da duração;
  - tempo médio de decisão;
  - IRAS em investigação, infecções de cateter e germes multirresistentes (30 dias);
  - precauções ativas.

## Consequências
- O uso de antimicrobiano de amplo espectro fica rastreável, da indicação à revisão e ao fim, e o 3º dia deixa de depender de memória.
- A equipe da poltrona vê o isolamento antes de receber o paciente.
- Os indicadores são contagens, sem densidade por paciente-dia ou cateter-dia, porque o sistema ainda não registra os dias de internação e de dispositivo. A notificação mensal à ANVISA (IRAS) continua fora do sistema.
- O resultado de cultura não vem do Laboratório (que só tem analitos numéricos): é informado na notificação.
