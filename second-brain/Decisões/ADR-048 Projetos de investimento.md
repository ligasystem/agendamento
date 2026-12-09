---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, investimentos, capex, vpl, tir, financeiro]
---
# ADR-048: Projetos de investimento

## Contexto
Equipamentos, reformas e tecnologia são aprovados em reunião de diretoria com uma planilha de retorno feita por quem propõe. Não sobra registro da TMA usada nem de por que um projeto sem retorno foi aprovado. Depois da aprovação, o gasto real não é comparado com o aprovado, e as estouros aparecem só no fechamento do ano.

## Decisão
- **Projeto** `PI-AAAA-NNNNNN`, proposto pelo faturamento ou pelo admin. Tem título, justificativa, categoria (equipamento, obra/reforma, tecnologia, expansão, outros), patrocinador, responsável, **TMA** (% a.a.) e **fluxo de caixa por ano**:
  - o fluxo começa no ano 0, não pula ano e vai até o ano 20;
  - cada ano tem investimento, entradas (receitas novas ou economias) e saídas operacionais;
  - o fluxo só muda enquanto o projeto está proposto.
- **Análise**, calculada sempre a partir do fluxo gravado:
  - VPL à TMA;
  - TIR por bissecção entre −99% e 1000% a.a., nula sem troca de sinal;
  - payback simples e descontado, com fração de ano;
  - índice de lucratividade (valor presente operacional ÷ valor presente do investimento).
- **Decisão** (admin):
  - aprovar com nota e valor aprovado (padrão: a soma do investimento); **VPL negativo exige justificativa** (regulatório ou estratégico), registrada na decisão;
  - rejeitar com nota;
  - cancelar enquanto não houver desembolso.
- **Execução:**
  - **desembolsos** até o valor aprovado, lançados pelo faturamento ou pelo admin, não futuros, opcionalmente ligados a um contrato (ADR-047);
  - estorno pelo admin;
  - **revisão do valor aprovado** pelo admin, com motivo, nunca abaixo do realizado. O valor original fica guardado na primeira revisão.
- **Conclusão** (admin) com pós-avaliação: o realizado é comparado com o aprovado original (variação %) e com o vigente.
- **Painel:** carteira por situação, propostos ordenados por VPL (e quantos têm VPL negativo), aprovado × realizado dos projetos em execução, e projetos acima de 90% do aprovado.

## Alternativas descartadas
- **Desembolso gerando o título a pagar**: a compra do investimento normalmente passa por contrato (ADR-047) ou pedido de compra, que já lançam o título. Gerar de novo duplicaria a dívida, então o desembolso é o registro de execução do CAPEX e pode apontar o contrato.
- **Fluxo mensal**: a decisão de investimento é anual; o fluxo mensal deixaria a proposta pesada sem mudar a decisão.
- **Pontuação multicritério**: depende de pesos discutíveis. VPL, TIR e payback com a justificativa escrita são mais auditáveis.

## Consequências
- A TMA é do projeto: projetos de anos diferentes podem usar TMAs diferentes e isso fica visível.
- Para usar em produção, faturamento ou admin cadastram os projetos na aba Investimentos; não há carga de dados.
