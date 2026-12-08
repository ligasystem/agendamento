---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, nutricao, nrs-2002, caquexia, dieta, enteral, quimioterapia]
---
# ADR-033: Nutrição, NRS 2002, caquexia e prescrição dietética

## Contexto
A desnutrição é frequente no paciente oncológico e piora a tolerância à quimioterapia. A perda de peso também muda a superfície corporal e, com ela, a dose. Mesmo assim, a nutrição não tinha registro no sistema: a avaliação, a triagem de risco e a dieta prescrita ficavam fora dele. Além disso, a prescrição de quimioterapia não sabia se o paciente estava perdendo peso fora do serviço.

## Decisão
- **Avaliação nutricional** (`nutrition_assessments`, AN-AAAA-NNNNNN):
  - é feita por um nutricionista ativo;
  - registra peso, altura, peso habitual e o período da mudança (informados juntos), ingestão da última semana (% do habitual), condição geral comprometida, sintomas (anorexia, náusea, mucosite, disgeusia e outros) e conduta.
  - O sistema calcula:
    - IMC e % de perda de peso;
    - **NRS 2002**: estado nutricional (0 a 3) + gravidade da doença (0 a 3, informada) + 1 ponto aos 70 anos ou mais. A partir de 3, o paciente está **em risco**.
  - O estado nutricional é o maior de três critérios:
    - perda acima de 5% em 1 mês (ou acima de 15% em 3 meses) = 3, em 2 meses = 2, em 3 meses = 1;
    - IMC abaixo de 18,5 com condição geral comprometida = 3, abaixo de 20,5 = 2;
    - ingestão até 25% = 3, até 50% = 2, abaixo de 75% = 1. As faixas de ingestão da NRS 2002 se sobrepõem no original, por isso viraram esses cortes.
  - **Caquexia** pelo consenso de Fearon (2011): perda acima de 5% em até 6 meses, ou IMC abaixo de 20 com perda acima de 2%. A sarcopenia, terceiro critério do consenso, não é medida aqui.
  - **Metas** de energia e proteína: o nutricionista informa e a tela sugere 30 kcal/kg e 1,2 g/kg. O sistema alerta quando a meta fica fora de 25 a 30 kcal/kg ou abaixo de 1 g/kg de proteína (diretriz da ESPEN para paciente oncológico).
  - **Reavaliação** em 15 dias se em risco ou com caquexia, senão em 30 dias.
- **Prescrição dietética** (`diet_prescriptions`, PD-AAAA-NNNNNN):
  - é feita por nutricionista ou médico ativo e parte de uma avaliação dos últimos 30 dias (`SEM_AVALIACAO_RECENTE`);
  - via **oral**: consistência, restrições e suplemento (mL por vez e vezes ao dia);
  - via **enteral**: fórmula, volume por dia e acesso;
  - informa energia e proteína do dia e mostra a cobertura em relação às metas da avaliação. O sistema alerta abaixo de 75% e quando a ingestão está abaixo de 50% sem suplemento na via oral;
  - há **uma ativa por paciente**: a nova substitui a anterior, com registro; a suspensão exige motivo.
- **Quimioterapia**: o cálculo da prescrição avisa quando a última avaliação dos últimos 60 dias mostra risco nutricional ou caquexia, e quando o peso informado difere mais de 10% do peso dessa avaliação.
- **Painel**:
  - avaliações do dia;
  - pacientes em risco, com caquexia, em risco sem dieta ativa e com reavaliação vencida;
  - dietas ativas, com suplemento e enterais.

## Consequências
- O risco nutricional passa a ser medido do mesmo jeito para todos, e a perda de peso chega à prescrição de quimioterapia.
- A terapia nutricional enteral e parenteral completa (equipe multiprofissional, prescrição médica da nutrição parenteral, controle de infusão) continua fora do sistema. Aqui fica só a prescrição dietética enteral.
- A produção da cozinha e o mapa de dietas por leito ficam para o módulo de Conforto e Dietas.
