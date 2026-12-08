---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, laboratorio, valor-critico, quimioterapia, dupla-checagem]
---
# ADR-030: Laboratório, valor crítico e liberação laboratorial da quimioterapia

## Contexto
O ciclo de quimioterapia depende do hemograma e da função renal do dia: neutrófilos e plaquetas baixos adiam o ciclo, e a creatinina entra na dose da carboplatina (Calvert). Sem laboratório no sistema, esses valores eram digitados à mão na prescrição, e o valor crítico (um neutrófilo de 400, por exemplo) dependia de alguém lembrar de avisar o médico. As normas da ANVISA para laboratório clínico exigem comunicar o valor crítico com registro de a quem, quando e com confirmação, e a liberação do laudo por profissional habilitado.

## Decisão
- **Catálogo de analitos** (`lab_analytes`), agrupado por exame: unidade, casas decimais, faixa de referência e valores críticos (abaixo de, acima de). Só o admin mantém. Há um **catálogo padrão** com 21 analitos de rotina oncológica (hemograma, creatinina, ureia, eletrólitos, função hepática, glicemia e marcadores tumorais), com referências usuais de adulto, que o admin carrega com um clique e revisa conforme o método do laboratório. Nada é cadastrado em produção sem essa ação.
- **Pedido** (`lab_orders`, código LB-AAAA-NNNNNN): pelo prontuário ou pelo atendimento de origem, com médico solicitante ativo, exames do catálogo e prioridade (rotina ou urgente).
- **Fluxo**: solicitado, depois coletado (a amostra recebe o código do pedido), depois em análise (resultados lançados, inclusive em partes), depois liberado, ou cancelado com motivo.
- **Sinalização automática** de cada resultado: normal, baixo, alto, crítico baixo ou crítico alto.
- **Valor crítico**: a comunicação registra a quem foi feita, quando e por quem. Ela **exige a leitura de volta** (quem recebeu repete o valor). Se o valor mudar depois de comunicado, a comunicação deixa de valer.
- **Liberação**: exige todos os analitos com resultado e todos os críticos comunicados. Quem lançou os resultados não libera (`MESMO_RESPONSAVEL`), a mesma dupla checagem da prescrição. O laudo liberado não muda.
- **Ligação com a prescrição de quimioterapia**:
  - o cálculo busca o hemograma e a creatinina liberados nos últimos 7 dias;
  - usa a creatinina do laboratório quando ela não é informada (Cockcroft-Gault e Calvert);
  - alerta neutrófilos < 1.500, plaquetas < 100.000 e hemoglobina < 8;
  - a prévia mostra esses valores.
- **Painel**: a coletar, coletados, em análise, críticos sem comunicação, liberados hoje e tempo médio da coleta à liberação (30 dias).
- Os papéis de STAFF operam o fluxo, e o catálogo é só do admin.

## Consequências
- A creatinina e o hemograma deixam de ser digitados duas vezes, e o alerta de mielossupressão aparece para quem prescreve e para a farmácia que valida.
- O valor crítico fica rastreável do lançamento à comunicação e à liberação, na auditoria.
- Sem interfaceamento com equipamentos: os resultados são digitados. Um conector (HL7/ASTM) pode alimentar `lab_results` depois sem mudar o modelo.
- Não há "sem hemograma" como alerta, para não gerar ruído onde o laboratório é externo.
