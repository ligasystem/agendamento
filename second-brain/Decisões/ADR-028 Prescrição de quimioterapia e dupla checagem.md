---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, quimioterapia, prescricao, dose, dupla-checagem, farmacia]
---
# ADR-028: Prescrição de quimioterapia e dupla checagem

## Contexto
A infusão já tinha validação farmacêutica (pendente, validada ou reprovada), mas faltava o que se valida: a prescrição com as doses de cada droga. O erro de dose em quimioterapia é grave e costuma vir de conta (superfície corporal, peso, AUC), de dose máxima ignorada (vincristina) ou de dose cumulativa ultrapassada (antraciclinas). As boas práticas pedem cálculo padronizado e a conferência por uma segunda pessoa antes de manipular.

## Decisão
- **Drogas do protocolo** (`protocol_drugs`): cada protocolo terapêutico tem as suas drogas com dose de referência em mg/m², mg/kg, mg fixo, AUC ou UI/m², via, dias do ciclo, diluição, **dose máxima por aplicação** e **limite cumulativo** (mg/m²). Só a farmácia (e o admin) cadastra e altera. A alteração vale para as próximas prescrições, e as já gravadas não mudam.
- **Cálculo** (`POST /chemo/calculate`, uma prévia que não grava): superfície corporal por **Mosteller**, com opção de limitar a 2,0 m²; o clearance de creatinina por **Cockcroft-Gault** (×0,85 no feminino); a carboplatina e outras drogas em AUC pela **fórmula de Calvert**, AUC × (ClCr + 25), com ClCr limitado a 125. Então se aplica a redução por droga, em %, e o teto da dose máxima. Por fim a dose cumulativa: soma das prescrições validadas do paciente para a mesma droga, em mg/m².
- **Alertas** gravados com a prescrição: variação de peso acima de 10% desde a última, ClCr < 30, SC limitada, dose limitada ao teto e redução aplicada.
- **Dose cumulativa acima do limite** bloqueia a prescrição, a menos que venha a ciência do médico com justificativa.
- **Prescrição** (`chemo_prescriptions`, código PQ-AAAA-NNNNNN): uma ativa por infusão, com o médico prescritor ativo, os dados do dia (peso, altura, sexo, idade, creatinina) e os itens calculados.
- **Dupla checagem**: quem registrou não valida. A farmácia **valida**, e isso faz a validação farmacêutica da infusão, ou **devolve** com motivo, e a infusão fica reprovada até nova prescrição. Validar a infusão pela rota antiga com uma prescrição pendente é recusado (`PRESCRICAO_PENDENTE`).
- **Suspensão** com motivo, enquanto a infusão não começou. A infusão volta a aguardar.
- **Painel**: as infusões dos próximos dias sem prescrição, as prescrições à espera da farmácia, as que têm alerta e o tempo médio até validar.

## Consequências
- A validação farmacêutica passa a ter o que conferir e fica rastreável (auditoria de cadastro, prescrição, validação, devolução e suspensão).
- As doses dependem do cadastro correto dos protocolos: em produção, a farmácia precisa registrar as drogas reais antes do uso.
- Não é um sistema de prescrição completo: não checa interações nem alergias, e o ajuste renal ou hepático de cada droga fica a critério do médico (o sistema só alerta).
