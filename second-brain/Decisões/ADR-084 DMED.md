---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, financeiro, fiscal, receita-federal, lgpd]
---
# ADR-084: DMED

## Contexto
O prestador de serviço de saúde pessoa jurídica entrega todo ano, até o último dia útil de fevereiro, a **DMED** (Declaração de Serviços Médicos e de Saúde) com o que cada pessoa física pagou no ano anterior. A Receita cruza com as deduções médicas do IRPF. Até aqui o sistema não juntava esses valores. Também não tinha onde registrar quem paga pelo paciente (pais de menor, cônjuge), e sem isso o CPF declarado sai errado.

## Decisão
- **Fonte:** conta particular paga (`financial_records` em `particular_pago`), pela data do pagamento (`billed_at`, no fuso do hospital), no ano-calendário.
  - O estorno do recebimento volta a conta a pendente, então ela sai da declaração.
  - Convênio e SUS não entram: quem paga é a operadora ou o governo.
- **Responsável financeiro** (`patient_payers`, recepção e faturamento): nome, CPF (dígitos verificadores conferidos) e parentesco por paciente.
  - O CPF fica cifrado com `private.pii_enc`, com hash HMAC, como o do paciente ([[ADR-058 CPF e telefone cifrados]]). A tela e a prévia mostram o CPF mascarado; completo só no arquivo.
  - CPF igual ao do próprio paciente → 422 `RESPONSAVEL_E_O_PACIENTE`.
  - Remover o responsável faz o paciente voltar a ser o pagador.
- **Montagem**, no leiaute do PGD Dmed (Ato Declaratório Executivo Cofis nº 34/2024):
  - `Dmed`: ano-referência (o ano da entrega), ano-calendário, original ou retificadora (com o recibo) e identificador de estrutura vazio;
  - `RESPO`: quem preenche (CPF, nome, DDD, telefone, ramal e e-mail);
  - `DECPJ`: CNPJ e nome do hospital, tipo 1 (prestador), CNES ([[ADR-063 Guias TISS]]), CPF do responsável pelo CNPJ e situação especial com a data do evento;
  - `PSS`, depois um `RPPSS` por CPF pagador, em ordem crescente de CPF:
    - o valor próprio vai no RPPSS só quando existe;
    - cada pessoa paga por ele vira um `BRPPSS`, em ordem de CPF e data de nascimento; beneficiário sem CPF leva a data de nascimento;
  - `FIMDmed` fecha o arquivo.
  - Campos terminados por `|`, valores em centavos sem separador, datas AAAAMMDD, linhas CRLF e texto em ISO-8859-1.
  - Pagador que também é responsável por outros fica num RPPSS só, com o próprio valor e os BRPPSS.
- **Pendências** (a prévia lista; o arquivo recusa com 422 `DMED_COM_PENDENCIAS` e a lista):
  - paciente sem CPF e sem responsável financeiro;
  - beneficiário (pago por responsável) sem CPF e sem data de nascimento.
- **Regras do arquivo:**
  - só o ano-calendário encerrado; o ano em curso só em situação especial (extinção, fusão, cisão), senão 422 `ANO_INVALIDO`;
  - retificadora exige o recibo (422 `RECIBO_OBRIGATORIO`); hospital sem CNPJ → 422 `CNPJ_AUSENTE`;
  - os dados de quem preenche não ficam guardados;
  - cada geração fica na auditoria com ano, totais e o SHA-256 do arquivo.
- **Rotas:** `GET/PUT/DELETE /patients/by-record/:prontuario/payer`, `GET /dmed?ano=` (prévia) e `POST /dmed/file` (arquivo).
- **Tela:** aba "DMED" (faturamento) com o resumo do ano, as pendências (com o botão para informar o responsável), os responsáveis e beneficiários, e "Gerar arquivo do PGD".

## Alternativas consideradas
- **Responsável por pagamento, na hora de receber:** seria mais fiel em casos raros (um pagamento feito por outra pessoa), mas acrescenta um passo em todo recebimento. Por paciente cobre o caso comum (menor e dependente) e pode ser trocado antes da entrega.
- **Transmitir direto à Receita:** a transmissão é feita pelo PGD com certificado digital. O sistema gera o arquivo, e o PGD valida e transmite.
- **Somar por emissão de nota fiscal:** ainda não existe nota fiscal de serviço no sistema. O pagamento é o fato que a DMED pede (valor pago no ano).

## Consequências
- **Migration 073:** `patient_payers`, com RLS, CPF cifrado e grants só para o app.
- **e2e 98zc:**
  - 403 e o filtro do que entra no ano (estorno, convênio e outro ano saem);
  - pendências sem CPF; CPF inválido 400 e o próprio paciente 422;
  - responsável salvo, mascarado e cifrado no banco; pendência de beneficiário sem identificação;
  - 422 do arquivo com pendências;
  - prévia agrupada; 422 do ano em curso e da retificadora sem recibo;
  - arquivo completo: cabeçalho, DECPJ, ordem dos RPPSS e BRPPSS, centavos, CRLF e Latin-1; retificadora;
  - remover o responsável; auditoria; RLS.
- O identificador de estrutura do leiaute fica vazio (o ato não traz valor).
- **Antes da entrega:** conferir no PGD do ano se o leiaute mudou. Os atos da Cofis saem todo ano.
