---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, convenio, negociacao]
---
# ADR-075: Simulador de reajuste

## Contexto
A margem por convênio (ADR-074) mostra onde está o prejuízo. Na renegociação, a pergunta seguinte é quanto pedir: qual reajuste empata cada procedimento, qual chega à margem que a diretoria quer, e quanto vale reduzir a glosa.

## Decisão
- **Rota:** `POST /faturamento/margem/simulacao` (faturamento e admin). É POST porque leva os cenários, mas não grava nada: nem tabela, nem cobertura, nem auditoria. A resposta diz isso.
- **Entrada:**
  - competências (as mesmas da margem);
  - `margem_alvo_pct` (0 a 90);
  - um cenário por convênio: `reajuste_pct` (−50 a 1000), `glosa_meta_pct` opcional (0 a 100) e reajustes próprios por procedimento, que valem no lugar do geral.
  - O teto de 1000% existe porque um procedimento muito defasado pode precisar de centenas por cento só para empatar. No banco de teste, a quimioterapia da Unimed precisa de 759%.
- **Cálculo, por procedimento no convênio, sobre a base da margem:**
  - receita prevista × (1 + reajuste), coparticipação incluída;
  - glosa perdida = a meta, ou a taxa atual daquele procedimento naquele convênio;
  - custo igual ao de hoje;
  - margem e ganho em relação a hoje.
- **Reajuste para empatar e para a margem alvo:** o menor r com `prevista·(1+r)·(1−g)·(1−alvo) ≥ custo`, arredondado para cima em 0,1%.
  - Negativo quer dizer que o preço de hoje já cobre, com essa folga.
  - Sem receita prevista ou sem custo, não há o que calcular, e a tela diz isso.
- **Resultado:**
  - total atual × simulado, com o reajuste médio ponderado pela receita;
  - por convênio, com os procedimentos da pior margem simulada para a melhor;
  - lista dos que continuam com prejuízo;
  - as pendências dos custos, como na margem.
- **Tela:** o botão "Simular reajuste" abre um quadro com uma linha por convênio (reajuste e glosa; a glosa de hoje aparece como dica). No resultado, cada procedimento tem um campo de reajuste próprio que refaz a simulação, e os convênios abertos continuam abertos.

## Alternativas consideradas
- **Gravar o reajuste na tabela:** é outra decisão (aditivo assinado com o convênio) e mexe no agendamento e na guia. O simulador só apoia a negociação.
- **Reajuste sobre a parte do convênio, sem a coparticipação:** depende de como cada contrato define a coparticipação (valor fixo ou percentual). Reajustar o preço inteiro é o caso comum e o mais simples de explicar.

## Consequências
- Sem migration.
- e2e 98t:
  - 403 para a recepção;
  - convênio duplicado → 400; sem atendimento → 422;
  - sem cenário, simulado = atual;
  - 10% na Unimed: receita × 1,1, mesma taxa de glosa, mesmo custo, outros convênios iguais;
  - aplicar o "para empatar" zera o prejuízo (por pouco), e o reajuste próprio vale sobre o geral;
  - o "para 20%" leva a pelo menos 20% de margem;
  - meta de glosa 0 aumenta a margem exatamente na glosa perdida de hoje;
  - nada gravado (auditoria e margem iguais);
  - mais de 1000% → 400.
