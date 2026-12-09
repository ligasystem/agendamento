---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, licitacoes, contratos, compras, contas-a-pagar]
---
# ADR-047: Licitações e contratos

## Contexto
As compras maiores (serviços contínuos, insumos por 6 a 12 meses, manutenção de equipamentos) passam por cotação ou pregão em planilhas e e-mails. Depois o contrato fica numa pasta: ninguém vê o vencimento chegando, o saldo é estimado de cabeça e os aditivos não respeitam o limite do regulamento. O pedido de compra (ADR-016) cobre a reposição do estoque, não o processo competitivo nem o contrato.

## Decisão
- **Processo** `LIC-AAAA-NNNNNN` (admin): objeto, modalidade (cotação prévia, pregão eletrônico, concorrência, dispensa, inexigibilidade), categoria, prazo das propostas e itens com quantidade e preço estimado. **Dispensa e inexigibilidade exigem justificativa.**
- **Propostas** (compras: farmácia ou faturamento; e admin): uma por fornecedor, até o prazo, com validade e preço por item (pode cotar só parte dos itens). Inexigibilidade aceita uma só proposta. Desclassificação (admin) com motivo.
- **Homologação** (admin), depois do prazo nas modalidades competitivas:
  - vence o **menor preço por item** entre as propostas válidas e dentro da validade; no empate vence a que chegou primeiro;
  - cotação prévia pede **3 propostas válidas** ou justificativa;
  - total acima do estimado pede justificativa;
  - item sem cotação fica sem vencedor;
  - sem proposta válida, o processo é encerrado como **deserto** (nenhuma proposta), **fracassado** (todas desclassificadas) ou cancelado.
- **Contrato** `CT-AAAA-NNNNNN` (admin) por fornecedor vencedor:
  - valor = soma dos itens que ele venceu;
  - vigência de até 60 meses;
  - **gestor e fiscal são pessoas diferentes**.
- **Aditivos** (admin):
  - prazo só antes do vencimento e dentro dos 60 meses;
  - **acréscimo e supressão limitados a 25% do valor inicial**, cada um no acumulado (a regra da Lei 14.133, art. 125, adotada como regulamento de compras);
  - a supressão não deixa o valor abaixo do já executado.
- **Execução** (compras):
  - nota fiscal dentro da vigência, não futura, até o saldo, sem nota repetida;
  - **lança o título em contas a pagar** (fornecedor, categoria, NF, vencimento);
  - estorno (admin) cancela o título enquanto ele está em aberto.
- **Painel:**
  - processos abertos e aguardando homologação;
  - economia sobre o estimado em 12 meses;
  - contratos vigentes, com o saldo e o executado no mês;
  - contratos vencidos, a vencer em 90 dias e com 80% ou mais executado.

## Alternativas descartadas
- **Lances do pregão em tempo real**: o pregão acontece no portal oficial; aqui entra o preço final de cada fornecedor.
- **Ligar o processo ao pedido de compra do estoque**: os itens do processo são descritivos (serviços inclusive). O contrato alimenta o contas a pagar, e o estoque segue recebendo pelo pedido.
- **Limite de 50% para reforma de edifício e equipamento**: caso raro em hospital; o limite único de 25% é mais seguro e pode ser revisto.
- **Chave estrangeira de contas a pagar para o contrato**: a execução guarda o título (`payable_id`), sem alterar a tabela de títulos.

## Consequências
- O título gerado pela execução é pago no fluxo normal de contas a pagar (e conciliado no banco). Um título já pago não é estornado pela execução.
- Para usar em produção, o admin abre os processos na aba Licitações e contratos. Os fornecedores são os da aba Compras. Não há carga de dados.
