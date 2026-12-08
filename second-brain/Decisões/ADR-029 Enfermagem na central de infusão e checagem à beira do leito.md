---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, enfermagem, infusao, dupla-checagem, extravasamento, seguranca-do-paciente]
---
# ADR-029: Enfermagem na central de infusão e checagem à beira do leito

## Contexto
Com a prescrição de quimioterapia validada pela farmácia (ADR-028), faltava a última barreira: a administração na poltrona. Os erros que chegam ao paciente nessa etapa são a troca de bolsa ou de paciente, a dose do rótulo diferente da prescrita e a infusão sem avaliação prévia (febre, hipotensão, peso diferente do usado no cálculo). Também faltava o registro das reações infusionais e do extravasamento, que são eventos adversos a notificar.

## Decisão
- **Sinais vitais** (`vital_signs`) pré, durante e pós-infusão, aferidos por um enfermeiro ativo. Os alertas ficam gravados:
  - febre ≥ 37,8 °C;
  - PAS < 90, ou PAS ≥ 180, ou PAD ≥ 110;
  - FC > 120 ou < 50, e FR > 24;
  - SpO2 < 92 e dor ≥ 7;
  - **peso mais de 5% diferente do usado na prescrição**, para o médico rever a dose.
- **Administração por droga** (`drug_administrations`). Cada item da prescrição só começa se:
  - a prescrição está **validada** e o paciente fez **check-in** na poltrona (atendimento em andamento);
  - há **sinais pré-infusão** das últimas 6 horas;
  - a **checagem à beira do leito** está completa: paciente com 2 identificadores, droga, dose, via, tempo de infusão, validade e integridade da bolsa, e acesso venoso pérvio;
  - a **dose do rótulo** é igual à prescrita (tolerância de 1%). Se não for, é `DOSE_DIVERGENTE` e a bolsa volta à farmácia;
  - há **dupla conferência**: quem administra (enfermeiro) e quem confere (outro enfermeiro, farmacêutico ou médico), que precisam ser pessoas diferentes.
- **Regras da administração**:
  - uma droga por vez;
  - uma administração concluída por item;
  - a interrompida pode recomeçar (novo acesso);
  - a **alta da poltrona é recusada com droga em infusão**.
- **Reações** (`infusion_reactions`): tipo (hipersensibilidade, reação infusional, extravasamento, náusea e vômito, hipotensão), grau CTCAE de 1 a 5, descrição e conduta, com opção de interromper a droga em infusão. **Grau ≥ 3 ou extravasamento gera notificação automática** na Segurança do paciente:
  - evento adverso, com dano pelo grau (1–2 leve, 3 moderado, 4 grave, 5 óbito);
  - categoria extravasamento ou quimioterapia.
  - A notificação herda o prazo Notivisa do ADR-022.
- **Painel do dia**: poltrona, drogas com a situação de cada uma, últimos sinais com alertas, pendências (sem prescrição validada, sem sinais pré), reações e indicadores de 30 dias.
- A equipe usa os papéis de STAFF; o profissional (enfermeiro, conferente) é identificado pelo cadastro de profissionais, como no pronto-atendimento.

## Consequências
- A cadeia de segurança da quimioterapia fecha: prescrição, então validação da farmácia, então checagem à beira do leito com dupla conferência, então registro da administração e das reações.
- A administração com lote e com os dois profissionais fica rastreável na auditoria.
- Não há leitura de código de barras da pulseira ou da bolsa: a checagem é declarada pela equipe. A leitura pode entrar depois sem mudar o modelo.
- A evolução de enfermagem em texto livre e as escalas (Braden, Morse) não estão incluídas.
