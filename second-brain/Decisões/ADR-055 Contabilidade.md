---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, contabilidade, financeiro, faturamento]
---
# ADR-055: Contabilidade

## Contexto
O operacional já registra a parte financeira: contas a pagar e seus pagamentos, receitas particulares, recebimentos de convênio e depreciação do patrimônio. A contabilidade, porém, é refeita pelo escritório numa planilha a partir de relatórios impressos. O balancete só sai semanas depois do mês, os lançamentos manuais não têm contrapartida conferida, e um título cancelado depois de contabilizado continua no resultado.

## Decisão
- **Plano de contas** (admin):
  - estrutura em códigos com pontos (`1.1.01.002`) nos grupos 1 Ativo, 2 Passivo, 3 Patrimônio líquido, 4 Receitas e 5 Custos e despesas;
  - conta **sintética** (agrupa) ou **analítica** (recebe lançamentos); o pai precisa existir, ser sintético e estar ativo;
  - a **natureza** (devedora ou credora) vem do grupo; a conta **redutora** inverte, como a depreciação acumulada;
  - **plano padrão hospitalar** carregado uma vez, com as contas de integração já marcadas;
  - inativação só com saldo zerado, sem filhas ativas e fora da integração. Nada é excluído.
- **Lançamentos** `LC-AAAA-NNNNNN` (faturamento):
  - **partidas dobradas**: de 2 a 50 partidas, cada uma com débito ou crédito, e a soma dos débitos igual à dos créditos, comparada em centavos;
  - apenas contas analíticas e ativas; a data não pode ser futura;
  - a competência é o mês da data.
- **Estorno**:
  - lançamento inverso com a data de hoje e motivo; o original fica marcado como estornado;
  - não se estorna um estorno nem um lançamento já estornado;
  - nenhum lançamento é editado ou apagado.
- **Integração com o operacional** (por competência, faturamento):
  - **provisão** de conta a pagar pelo vencimento: D despesa da categoria, C fornecedores;
  - **pagamento** pela data paga: D fornecedores pelo valor do título, C caixa (dinheiro) ou bancos; a diferença vai para despesas financeiras (juros) ou receitas financeiras (desconto);
  - **receita particular** cobrada: D caixa, C receita de particulares;
  - **recebimento de convênio** pela data do crédito: D bancos, C receita de convênios;
  - **depreciação** do patrimônio no último dia do mês: D despesa de depreciação, C depreciação acumulada;
  - cada fato é lançado **uma vez** (origem + referência única);
  - o título cancelado ou o recebimento estornado depois de lançado gera o **estorno** do lançamento;
  - a **prévia** mostra quantidade e valor por origem antes de gravar;
  - cada fato usa a **conta de integração** escolhida pelo admin (16 chaves), e a falta de alguma bloqueia a integração.
- **Fechamento da competência**:
  - o faturamento fecha só com a integração em dia e as competências anteriores fechadas;
  - fechada, ela não aceita lançamento, estorno nem integração;
  - só o **admin reabre**, com motivo, e a partir da mais recente.
- **Relatórios** (gerados a partir dos lançamentos):
  - **balancete** com saldo anterior, débitos, créditos e saldo atual por conta, somado nas sintéticas, e a conferência débitos = créditos;
  - **razão** de uma conta analítica, com saldo corrido;
  - **DRE**: receitas, custos dos serviços, resultado bruto, despesas, resultado e margem;
  - **balanço patrimonial** no fim da competência, com o resultado do exercício no PL e a conferência ativo = passivo + PL.
- **Painel**: plano vazio, integrações sem conta, fatos pendentes na competência atual e na anterior, lançamentos e resultado do mês, disponibilidades, balancete e situação das competências.

## Alternativas descartadas
- **Lançar automaticamente a cada evento do operacional**: espalharia regras contábeis por todos os módulos e lançaria em competência já fechada. A integração por competência centraliza as regras, é idempotente e passa pela prévia.
- **Editar ou excluir lançamentos**: apagaria a trilha. A correção é sempre por estorno com motivo.
- **Gerar o SPED Contábil (ECD) e a ECF**: exigem o leiaute da Receita, assinatura digital e o contador responsável. Balancete, razão, DRE e balanço saem daqui e o escritório transmite.
- **Plano de contas referencial da Receita**: o plano padrão é enxuto e editável; o mapeamento para o referencial fica com o contador.
- **Contabilizar a receita do convênio pelo faturamento** (regime de competência pela conta enviada): a glosa e o retorno mudam o valor. Neste módulo a receita de convênio entra pelo recebimento, e o ajuste por competência fica com o lançamento manual.

## Consequências
- O balancete do mês sai no dia seguinte ao fechamento, conferido, e o escritório recebe os relatórios em vez de refazer os lançamentos.
- O cancelamento depois de contabilizado aparece como estorno pendente e impede o fechamento até ser integrado.
- A reabertura deixa o motivo e quem reabriu na lista de competências e na auditoria.
- Para usar em produção, o admin carrega o plano padrão e confere as contas de integração; o faturamento integra e fecha as competências. Os saldos iniciais entram por lançamento manual.
