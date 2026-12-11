---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, orcamento, particular, financeiro, paciente]
---
# ADR-094: Orçamento particular

## Contexto
O paciente particular pede o preço antes de marcar: consulta, exames, procedimento com material e diária. A recepção responde de cabeça ou numa planilha:
- o desconto dado não fica registrado nem tem limite;
- o paciente não tem uma proposta formal;
- quando ele aceita, o valor combinado precisa ser digitado de novo na conta de cada agendamento.

O sistema já tinha preço particular por procedimento (`price_particular`), pacotes de check-up com preço fechado ([[ADR-049 Check-up, pacotes com devolutiva]]) e o orçamento anual por centro de custo (ADR-037, outra coisa). O link com data de nascimento e as evidências seguem a assinatura eletrônica ([[ADR-091 Assinatura eletrônica]]).

## Decisão
- **Orçamento `ORC-AAAA-NNNNNN`** (recepção ou faturamento), para paciente com data de nascimento no cadastro (o link confere a data):
  - itens de procedimento, com o preço particular do cadastro ou outro informado (sem preço → 422);
  - itens livres (material, diária, taxa), com descrição, quantidade e valor;
  - pelo menos um procedimento;
  - desconto em reais ou %, com motivo; acima de 20% só o admin;
  - validade de 1 a 90 dias (padrão 15), condições de pagamento e observação.
- **Rateio:** o total, já com o desconto e os itens livres, é dividido pelos itens de procedimento na proporção do valor de cada um. A sobra de centavos vai para o maior item.
- **Imutável:** o conteúdo tem hash (SHA-256), e um gatilho no banco impede mudar preços, paciente, validade e itens. Para mudar, cancela-se e faz-se outro.
- **Link do paciente** (evento `quote.sent` para o WhatsApp; página sem script):
  - pede a data de nascimento antes de mostrar os itens, e 5 erros bloqueiam;
  - um ticket HMAC de 20 minutos prova a conferência;
  - aceite: nome e marcação expressa; ficam data, IP, navegador e o hash do aceite;
  - recusa: motivo opcional;
  - depois da validade, o link mostra "vencido". Um novo link invalida o anterior e zera as tentativas, mas não muda a validade.
- **Conversão** (orçamento aceito): cada unidade de procedimento é vinculada a um agendamento.
  - O agendamento precisa ser do mesmo paciente e procedimento, estar ativo e ser no máximo 90 dias depois da validade.
  - A conta precisa ser particular e estar em aberto.
  - A conta passa a ser a parte do orçamento por unidade; a última unidade fecha a conta do item.
  - Um agendamento só pode estar em um orçamento.
  - Desvincular, com motivo, devolve o valor anterior (conta ainda não paga).
- **Situações:** aberto, vencido, bloqueado, aceito (a agendar, agendado em parte ou agendado), recusado e cancelado. Orçamento com agendamento vinculado não pode ser cancelado.
- **Resumo:** em aberto (quantidade e valor), aceitos e recusados no mês, valor aceito e conversão dos criados no mês.
- **Auditoria:** inclusão, novo link, aceite, recusa e bloqueio (o paciente como ator), cancelamento, vínculo e desvínculo.
- **Tela:** aba "Orçamentos" (recepção, faturamento e admin). Os itens são digitados um por linha: `código; quantidade; valor` ou `descrição; quantidade; valor`.

## Alternativas consideradas
- **Reaproveitar o check-up:** o pacote é fixo e cadastrado pelo admin. O orçamento é montado caso a caso, com desconto negociado e aceite do paciente.
- **Aceite por WhatsApp ("sim"):** não identifica quem aceitou nem fixa o conteúdo aceito. O link com data de nascimento e o hash do conteúdo dão prova melhor sem custo.
- **Gerar PDF:** exigiria uma biblioteca. A página é imprimível pelo navegador, e o hash garante a integridade.
- **Editar o orçamento enviado:** o paciente poderia aceitar um valor diferente do que leu. Imutável, com cancelar e refazer, é mais simples de auditar.

## Consequências
- **Migration 083:** `quotes`, `quote_items` e `quote_links`, com RLS, o gatilho de imutabilidade e a função `quote_lookup`.
- **API:**
  - `GET/POST /api/v1/quotes`, `GET /quotes/:id`;
  - `POST /quotes/:id/link`, `POST /quotes/:id/cancel`;
  - `POST /quotes/items/:id/link`, `POST /quotes/links/:id/unlink`.
- **Página:** `/orcamento/:token`.
- **e2e 98zm:**
  - permissões; sem data de nascimento; só item livre; limite de desconto;
  - totais e rateio; evento;
  - link: data primeiro, sem script, 404, data errada, ticket, aceite com evidências, gatilho;
  - vínculo: item livre, outro paciente, outro procedimento, convênio, fora do prazo; parte por unidade somando o total; item completo;
  - desvínculo restaurando o valor; cancelamento bloqueado;
  - recusa, bloqueio e novo link, cancelamento (410), lista e resumo, auditoria e RLS.
- **LigaZap:** precisa assinar o evento `quote.sent`.
- **Evolução:** mostrar os orçamentos em aberto no portal do paciente ([[ADR-090 Portal do paciente]]).
