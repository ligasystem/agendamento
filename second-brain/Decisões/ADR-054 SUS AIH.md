---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, sus, aih, faturamento, sih]
---
# ADR-054: SUS AIH

## Contexto
A internação pelo SUS é faturada por AIH. Hoje o laudo é de papel, e o número autorizado pelo gestor fica anotado numa planilha. A data e o motivo da alta são copiados do prontuário só no fim do mês. As AIHs de urgência chegam ao faturamento sem laudo, a mudança de procedimento aparece sem a autorização, e a longa permanência é glosada por falta de justificativa. A AIH rejeitada no SIH costuma se perder até passar do prazo de apresentação.

## Decisão
- **Laudo** `LA-AAAA-NNNNNN` (recepção):
  - paciente com **CNS**, que é gravado no cadastro se ainda não estiver lá, como na APAC;
  - **procedimento SIGTAP hospitalar** (grupos 03 clínicos, 04 cirúrgicos, 05 transplantes), CID principal e secundário (normalizados, ex.: K80.2);
  - sinais e sintomas que justificam a internação;
  - **médico** ativo solicitante;
  - **média de permanência** do procedimento (SIGTAP), informada no laudo;
  - uma AIH em aberto por paciente.
- **Caráter**:
  - **eletivo**: a autorização vem antes da internação, e a internação não pode ser anterior a ela;
  - **urgência**: o paciente já está internado e o laudo sai **em até 72 horas** da internação.
- **Autorização** (faturamento, que registra o que o gestor emitiu):
  - número da AIH com **13 dígitos**, único, e data entre o laudo e hoje;
  - a urgência autorizada vai direto para internado;
  - negativa com motivo (na urgência, avisa que a internação segue sem faturamento pelo SUS);
  - cancelamento só antes da internação.
- **Alta**:
  - **motivo de saída do SIH**: 11, 12, 14, 15, 16 e 18 (altas), 31 (transferência), 41, 42 e 43 (óbito);
  - diárias = alta − internação, no mínimo 1; diárias de UTI até esse total;
  - **procedimento realizado diferente do solicitado só com a autorização de mudança** registrada;
  - **permanência acima do dobro da média só com justificativa**;
  - avisos de óbito (DO no sistema oficial), mudança de procedimento e longa permanência;
  - a **competência** é o mês da alta.
- **Lote por competência** (faturamento):
  - um lote por competência, nunca de competência futura;
  - reúne as altas da competência e das anteriores ainda no **prazo de apresentação**. O sistema adota 6 competências após a alta, num ajuste centralizado em `PRAZO_COMPETENCIAS`;
  - as altas fora do prazo ficam listadas e não entram;
  - o **CSV** do lote alimenta o sistema oficial (SISAIH01/SIH). O arquivo do DATASUS não é gerado aqui, como na APAC e no BPA.
- **Retorno do SIH**:
  - **aprovada com valor** ou **rejeitada com motivo**;
  - a rejeitada é **corrigida** (CID, motivo de saída, procedimento, UTI, justificativa) e volta para o próximo lote, se ainda estiver no prazo;
  - as rejeições ficam contadas na AIH.
- **Painel**:
  - urgências sem autorização e eletivas sem internação;
  - internados acima da média;
  - altas aguardando lote (as que vencem nesta competência e as fora do prazo);
  - rejeitadas para corrigir;
  - lotes recentes;
  - em 12 meses: rejeição, valor aprovado, permanência real x esperada, mudanças de procedimento e mortalidade hospitalar.

## Alternativas descartadas
- **Gerar o arquivo do SISAIH01**: o layout muda a cada versão e exige os dados do estabelecimento no CNES. O CSV com os campos da AIH é digitado ou importado no sistema oficial, como nos outros módulos SUS.
- **Buscar a média de permanência no SIGTAP**: não há tabela SIGTAP local. A média é informada no laudo e fica gravada com ele.
- **Bloquear a alta acima do dobro da média**: a decisão é clínica. O sistema exige a justificativa que acompanha a AIH.
- **Ligar a AIH ao leito automaticamente**: nem toda internação passa pelo mapa de leitos (há leitos fora do cadastro e transferências). As datas de internação e alta são informadas na AIH.

## Consequências
- O faturamento enxerga cada AIH do laudo ao retorno, com os prazos e as pendências antes do fechamento.
- A rejeição volta para a fila de correção, com prazo visível, e entra na taxa de rejeição mesmo depois de reapresentada.
- O valor aprovado não entra automaticamente no financeiro neste módulo.
- Para usar em produção, a recepção emite os laudos das próximas internações SUS; não há carga de dados.
