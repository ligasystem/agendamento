---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, checkup, pacotes, agenda, particular]
---
# ADR-049: Check-up, pacotes com devolutiva

## Contexto
O hospital vende check-ups (da mama, cardiológico, ocupacional para empresas) com preço fechado. Hoje a recepção agenda cada exame separado e anota num caderno a qual pacote ele pertence. O valor particular de cada agendamento sai pela tabela avulsa, e o caixa corrige na mão. A consulta de devolutiva às vezes é marcada antes dos exames ficarem prontos, e ninguém vê quais pacotes ficaram pela metade.

## Decisão
- **Pacote** (admin): código, nome, descrição, preço, validade em dias, ativo/inativo.
  - Os itens são procedimentos do catálogo, de exame ou de consulta: pelo menos um exame e **uma consulta de devolutiva**, sem procedimento repetido.
  - O preço é **rateado** entre os itens na proporção do preço particular de cada um. O último item absorve o arredondamento.
  - O preço e a validade podem ser ajustados; o pacote pode ser desativado. Os itens não mudam (pacote diferente é um pacote novo).
- **Pedido** `CHK-AAAA-NNNNNN` (recepção): paciente, pacote ativo e empresa opcional.
  - Ficam guardados o preço, a validade (data de abertura + validade do pacote) e a parte de cada item.
  - Um paciente não tem dois pedidos abertos do mesmo pacote.
- **Vínculo com a agenda:** a recepção agenda cada item pela agenda normal e vincula o agendamento ao item. A tela lista os agendamentos vinculáveis: do mesmo paciente e procedimento, ativos, até a validade e sem outro vínculo.
  - Regras: pedido não vencido, item não dispensado nem já agendado, mesmo paciente e procedimento, agendamento ativo e dentro da validade, um agendamento só num item.
  - **Devolutiva** só com todos os exames agendados e **depois do último exame**.
  - Se o financeiro do agendamento é particular pendente, o valor previsto passa a ser a **parte do item no pacote**, com um aviso no financeiro que diz o pedido e o valor avulso.
  - Se o agendamento é reagendado, o item segue o novo agendamento. Se é cancelado ou o paciente falta, o item volta a pendente e pode ser vinculado de novo.
- **Dispensa** (admin): exame não feito com motivo (por exemplo, exame recente em outro serviço). A devolutiva não pode ser dispensada, e o preço não muda.
- **Etapas do pedido:** agendando → em exames → aguardando devolutiva → pronto para concluir. A conclusão (recepção) exige todos os itens realizados ou dispensados. O cancelamento (admin) exige motivo.
- **Painel:** abertos por etapa, vencidos, que vencem em 7 dias, concluídos no mês com o tempo médio, e receita dos últimos 12 meses por pacote.

## Alternativas descartadas
- **Agendar o pacote inteiro de uma vez**: cada exame tem sala, preparo e horários diferentes, e o paciente costuma escolher dias diferentes. O vínculo aproveita a agenda que já existe (encaixe, reagendamento e confirmação pelo WhatsApp).
- **Desconto igual em todos os itens**: o rateio proporcional ao preço avulso dá o mesmo resultado e explica cada valor previsto pela tabela.
- **Lançar uma cobrança única do pacote**: o caixa já recebe por agendamento. Ajustar o valor previsto de cada um mantém o fluxo e soma o preço do pacote.

## Consequências
- Os agendamentos por convênio não são alterados: o vínculo só ajusta o valor particular pendente.
- Cancelar o pedido não cancela os agendamentos vinculados, e o valor previsto já ajustado fica como está. A recepção decide caso a caso.
- Para usar em produção, o admin cadastra os pacotes na aba Check-up; não há carga de dados.
