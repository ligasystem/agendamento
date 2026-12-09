---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, convenios, tiss, ans]
---
# ADR-064: Lote de faturamento TISS (ENVIO_LOTE_GUIAS)

## Contexto
Depois do atendimento, a conta de convênio vai para `faturado`, mas a cobrança ainda era montada no portal de cada operadora, guia por guia. As glosas (`glosas.ts`) e o retorno de convênio (`retornoConvenio.ts`) já acham a conta pelo número da guia. Faltava gerar a cobrança no Padrão TISS e guardar o protocolo de recebimento. A ADR-063 deixou a base pronta: cabeçalho, hash do epílogo e dados do prestador.

## Decisão
- **Lote por operadora e tipo de guia:**
  - entram as contas de convênio `faturado` cujo atendimento foi realizado e que não estão em lote ativo;
  - consulta vira **guia de consulta**; exame, terapia e cirurgia viram **guia SP/SADT**;
  - até 100 guias por lote (limite do XSD 4.03.00); as que sobram vão para o lote seguinte.
- **Mensagem:**
  - `ENVIO_LOTE_GUIAS` em ISO-8859-1, com o hash do epílogo igual ao da guia de solicitação;
  - o número do lote é sequencial por hospital e também vai em `sequencialTransacao`;
  - o e2e valida cada lote no XSD oficial com `xmllint`.
- **Guia de cobrança:**
  - **Número:** reaproveita o da guia de solicitação, quando houve; senão, sai do mesmo sequencial (`proximaGuia`, com trava por hospital). Em relote, a conta mantém o número que já teve.
  - **Autorização:** senha, validade, data da autorização (da resposta TISS, senão do registro manual) e número da guia da operadora.
  - **Solicitante:** o da guia de solicitação; senão, o profissional do atendimento.
  - **Valores:** o valor esperado da conta, quantidade 1, sem redução nem acréscimo (`1.00`).
  - **Tipo de atendimento:** da Tabela 50 da TUSS (conferida na versão de nov/2026): 23 exame, 08 quimioterapia, 09 radioterapia (TUSS 415…), 02 pequena cirurgia, 03 outras terapias. Indicação de acidente 9 e regime 01 (ambulatorial).
  - **Consulta:** tipo 1 (primeira) ou 2 (retorno, pelo subtipo do agendamento).
- **Pendências antes de gerar:**
  - **Bloqueiam:** registro ANS, CNES, carteirinha ausente ou vencida na data do atendimento, TUSS, valor, auditoria de contas "com pendência", e solicitante (SP/SADT) ou executante (consulta) sem conselho, UF ou CBO.
  - **Só avisam:** conta não auditada e senha vencida antes do atendimento.
  - Lote sem lista de contas deixa de fora as bloqueadas e diz quais foram. Com lista, qualquer bloqueio recusa o lote inteiro (422 `TISS_PENDENCIAS`).
- **Depois do envio:**
  - **Protocolo:** é importado do recibo da operadora (`recebimentoLote` / `protocoloRecebimento`, pelo `numeroLote`) ou registrado à mão. Valor protocolado diferente, glosa no protocolo e hash que não confere viram aviso.
  - **Recusa:** a `mensagemErro` do recibo não traz o número do lote, então a tela pergunta qual foi. O lote fica `recusado` e as contas voltam para um novo lote.
  - **Cancelamento:** só antes do protocolo, com motivo. Também devolve as contas.
- **Ligação com glosas e retorno:** a conta sem número de guia recebe o número da guia de cobrança, que é o mesmo que o demonstrativo da operadora traz. A conta continua `faturado`, e as glosas e o retorno seguem como antes.
- **Acesso:** faturamento e admin. A recepção não monta cobrança.

## Alternativas consideradas
- **Um lote por conta:** é mais simples, mas as operadoras cobram por lote e limitam o número de arquivos no portal.
- **Novo status da conta (`em_lote`):** quebraria glosas, retorno, caixa e relatórios, que esperam `faturado`. O vínculo ativo fica em `tiss_batch_items`, com índice único parcial.
- **Recibo de recusa sem lote → recusar o último lote gerado:** é arriscado com lotes de vários convênios abertos. O usuário escolhe o lote.

## Consequências
- A migration `063_tiss_lotes` cria `tiss_batches` e `tiss_batch_items` (uma conta só em um lote ativo), com RLS por hospital.
- Rotas novas:
  - `GET /tiss/faturamento` (contas prontas e pendências);
  - `POST /tiss/lotes`;
  - `GET /tiss/lotes[/:id[/xml]]`;
  - `POST /tiss/lotes/:id/protocolo|recusa|cancelar`;
  - `POST /tiss/recibos`.
- Painel: Financeiro → "Lote de faturamento TISS" para gerar, baixar, protocolar, recusar e cancelar, e para importar o recibo.
- **Limite conhecido:** um exame sem profissional e sem guia de solicitação não tem solicitante. Para faturar, cadastre o profissional no agendamento ou gere a guia de solicitação antes da autorização.
- Ficam para depois: outras despesas (materiais, medicamentos e OPME), equipe SP/SADT e guias de honorários e de internação.

## Produção
- 2026-12-09: migration `063_tiss_lotes` aplicada no Supabase de produção.
- Conferência depois:
  - RLS ligada em `tiss_batches` e `tiss_batch_items`, com uma política cada;
  - o `ligasystem_app` grava, e `anon` não lê;
  - os jobs do pg_cron estão rodando com sucesso;
  - os avisos de segurança do Supabase estão vazios.
