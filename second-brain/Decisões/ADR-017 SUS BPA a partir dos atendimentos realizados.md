---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, sus, bpa, faturamento]
---
# ADR-017: SUS BPA a partir dos atendimentos realizados

## Contexto
A APAC ([[ADR-011 SUS APAC em oncologia]]) cobre quimioterapia e radioterapia. As consultas e os exames do SUS
(produção ambulatorial de média complexidade) eram contados à mão no fim do mês para o BPA.

## Decisão
- **Migration 018:**
  - `procedures.sigtap_code`;
  - `procedures.sus_instrument` (`bpa_c`, `bpa_i` ou `apac`);
  - `procedures.sus_cbo`, o CBO padrão quando o atendimento não tem profissional, por exemplo a coleta de laboratório;
  - `professionals.cbo`;
  - tabela `bpa_closings`, com o fechamento da competência e o retrato do que foi apresentado.
- **Fonte:** atendimentos **realizados** na competência (no fuso do hospital) cuja fonte pagadora é o convênio do tipo
  `sus`, conforme o financeiro do atendimento. Nada é digitado à parte.
- **Instrumento:**
  - BPA-C soma por SIGTAP + CBO + idade;
  - BPA-I gera uma linha por atendimento, com CNS do paciente e do profissional;
  - sessão coberta por APAC autorizada vai para a APAC e não entra no BPA;
  - procedimento de APAC sem APAC autorizada vira aviso de "não faturável".
- **Pendências de cadastro** impedem o fechamento: sem SIGTAP, sem CBO, sem CNS (BPA-I), sem nascimento (BPA-C).
  O faturamento corrige pela própria aba: SIGTAP do procedimento, CBO/CNS do profissional e CNS do paciente. O CNS
  também passou a fazer parte do cadastro de pacientes da recepção.
- **Fechamento:**
  - é do faturamento, a partir do início da competência;
  - guarda o retrato e o total apresentado;
  - o que mudar depois aparece como divergência (atendimentos que entraram ou saíram);
  - só o admin reabre, com motivo;
  - fechar de novo substitui o retrato;
  - fechamento e reabertura ficam na auditoria.
- **CSV:** BPA-C e BPA-I por competência; competência aberta sai como prévia (`-previa` no nome).

## Consequências
- O arquivo magnético do BPA (DATASUS) não é gerado: o CSV serve para conferir e lançar no BPA Magnético/SIA.
- O BPA-I oficial pede sexo, raça/cor, município e CEP do paciente, que o cadastro ainda não tem; entram quando
  houver o arquivo magnético.
- Teto financeiro, valores da tabela SUS e críticas do SIA ficam fora: o sistema conta a produção, não a valora.
- Os SIGTAP e CBO do seed são de demonstração: o hospital confere na tabela SIGTAP vigente.
