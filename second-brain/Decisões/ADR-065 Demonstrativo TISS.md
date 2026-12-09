---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, convenios, tiss, glosas, ans]
---
# ADR-065: Importação do demonstrativo de análise de conta TISS

## Contexto
Depois do lote de cobrança (ADR-064), a operadora devolve o demonstrativo de análise de conta (`demonstrativosRetorno` / `demonstrativoAnaliseConta`). Ele traz, por protocolo e por guia, o valor informado, o liberado e o glosado, com os códigos de glosa (Tabela 38). Até aqui, o faturamento digitava esses valores em Retorno de convênio, atendimento por atendimento.

## Decisão
- **Mesmo caminho do retorno manual:** o arquivo vira um registro de `registrarRetorno`. O valor liberado de cada guia entra como pago, e a diferença vira glosa na aba Glosas, com o código TISS e o motivo do demonstrativo. Não há tabela nova: saldo a receber, recurso de glosa, estorno pelo admin e relatórios continuam iguais.
- **Prévia antes de gravar:**
  - a primeira chamada só lê e confere, e mostra cada guia com a conta achada, o liberado, a glosa e o motivo de ficar de fora;
  - a confirmação grava;
  - a categoria das glosas (administrativa, técnica ou linear) é escolhida na confirmação, porque a Tabela 38 não traz essa classificação.
- **Como acha a conta:**
  - o convênio, pelo registro ANS do cabeçalho;
  - a conta, pelo `numeroGuiaPrestador` da guia de cobrança nos lotes desse convênio (o mais recente). Se não achar, procura pelo `numeroGuiaOperadora` no número de guia da conta.
  - Isso funciona mesmo quando o número da guia da conta é o da operadora.
- **Só entra o que está encerrado:**
  - entram as situações 3 (liberado), 4 (encerrado sem pagamento), 5 (aguardando liberação) e 6 (pago);
  - ficam de fora, com aviso: guia em análise ou pendente, conta não achada, guia repetida, conta já quitada e liberado acima do saldo;
  - a glosa é limitada ao saldo restante.
- **Reimportação:** um demonstrativo já registrado (mesmo número e convênio) é pulado com aviso. Sem efeito duplicado: o mesmo arquivo pode ser importado de novo.
- **Avisos que não bloqueiam:** hash do epílogo que não confere e código de glosa fora da tabela.
- **Fora do escopo:**
  - o demonstrativo de pagamento (`demonstrativoPagamento`) não traz as guias: continua no registro manual de Retorno de convênio;
  - a mensagem de erro da operadora vira 422.
- **Acesso:** faturamento e admin.

## Alternativas consideradas
- **Gravar direto, sem prévia:** um arquivo da operadora errado ou de outro convênio criaria glosas em massa; o estorno existe, mas é do admin.
- **Tabela própria do demonstrativo:** duplicaria `insurer_payments`, `insurer_payment_items` e `claim_denials`, que já fazem tudo.

## Consequências
- Rota nova: `POST /tiss/demonstrativos` (`{ xml, previa, categoria }`). O XML vai até 250 kB, o limite do corpo JSON.
- Painel: Retorno de convênio → "Importar demonstrativo TISS (XML)", com a prévia em tabela e a confirmação.
- e2e 98j: prévia, pago e glosa por guia, código TISS, guia desconhecida e guia em análise, reimportação, conta quitada, hash, demonstrativo de pagamento recusado e fixture validada no XSD.
- Sem migration.
