---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, convenios, tiss, ans]
---
# ADR-063: Guia de solicitação SP/SADT e resposta de autorização no Padrão TISS

## Contexto
Quimioterapia, imunoterapia, PET-CT, ressonância e cirurgias de convênio precisam de autorização prévia da operadora. Até aqui, o faturamento preenchia a guia no portal de cada operadora e digitava a senha de volta no LigaSystem ("Autorizar"), com risco de erro de digitação e sem rastro do que foi pedido. Todas as operadoras são obrigadas pela ANS a aceitar o Padrão TISS. A versão vigente é a 4.03.00 (dezembro de 2025).

## Decisão
- **Guia SP/SADT:**
  - O LigaSystem gera a mensagem TISS `SOLICITACAO_PROCEDIMENTOS` (guia SP/SADT, etapa "autorização prévia") de cada atendimento de convênio com autorização pendente.
  - O arquivo sai em ISO-8859-1, com o `hash` do epílogo: o MD5 do conteúdo de todos os elementos, sem as tags, menos o epílogo.
- **Validado contra o XSD oficial:**
  - os `.xsd` da ANS ficam em `docs/tiss/schemas-4.03.00`, sem alterações;
  - o e2e valida cada guia gerada, e também a resposta de teste, com `xmllint`;
  - o CI instala o `xmllint` se faltar.
- **Pendências antes de gerar:**
  - Uma lista diz o que falta e onde corrigir, em vez de a operadora recusar o arquivo:
    - registro ANS do convênio;
    - CNES do hospital;
    - carteirinha (ausente ou vencida);
    - código TUSS (os 8 dígitos iniciais do código do procedimento);
    - conselho e CBO do solicitante.
  - O CBO-S precisa estar na tabela do TISS; `999999` ("não informado") é válido.
- **Solicitante:**
  - por padrão, o profissional do atendimento, com o conselho lido do cadastro ("CRM-SP 100003" → conselho 06, UF 35, número);
  - quem não tem UF no conselho (ex.: CRN-3) usa a UF do hospital;
  - exame sem profissional, ou pedido de médico de fora: a tela pede nome, conselho, número, UF e CBO.
- **Identificação do hospital:** usa o código do prestador na operadora, cadastrado no convênio. Sem ele, vai o CNPJ. O CNES e a UF ficam em `tenant_tiss`, editados pelo admin; o app não altera `tenants` (002).
- **Número da guia do prestador:** sequencial por hospital (`00000001`…), também usado como `sequencialTransacao`. Gerar de novo, depois de corrigir um dado, mantém o número e troca o XML (fica auditado como `guia_regerada`). Guia já respondida não é gerada de novo.
- **Resposta da operadora:**
  - O faturamento importa o XML de `autorizacaoServicos` ou `situacaoAutorizacao`, com `autorizacaoServico`.
  - A guia é localizada pelo `numeroGuiaPrestador`, e o status vem da tabela 47 (`statusSolicitacao`).
  - Autorizado (inclusive parcialmente) e negado atualizam o atendimento pelo mesmo caminho do registro manual: auditoria e webhook `appointment.authorization_updated`. A senha, o número da guia da operadora e a validade entram sozinhos.
  - Uma resposta final não é trocada por outra.
  - O hash que não confere gera um aviso, não um bloqueio. A `mensagemErro` da operadora vira erro com o código de glosa.
- **Envio:** o envio por webservice SOAP fica fora. Cada operadora tem endereço, certificado e credenciais próprios, e muitas só aceitam o portal. O faturamento baixa o XML e envia pelo portal.
- **Leitura da resposta:** feita por um leitor de XML mínimo, sem dependência nova. A geração não depende de biblioteca: o XML é montado por uma árvore pequena e serializado.

## Alternativas consideradas
- **Webservice TISS (SOAP) de cada operadora:** exige certificado ICP-Brasil, credenciais por operadora e homologação com cada uma. Pode vir depois, por operadora, sobre o mesmo XML.
- **Biblioteca de XML/XSD no servidor (libxmljs):** é dependência nativa no Render Free. A validação contra o XSD ficou no teste, e o servidor confere as pendências antes de gerar.
- **Lote de guias (`ENVIO_LOTE_GUIAS`, faturamento):** é o passo seguinte, depois do atendimento. Usa a mesma base: cabeçalho, hash e dados do prestador.

## Consequências
- A migration `062_tiss` cria `tenant_tiss` (CNES e UF), `insurers.tiss_provider_code` e `tiss_guides` (com o XML gerado guardado como foi entregue, o hash e os dados da resposta), com RLS por hospital.
- Rotas novas:
  - `GET/PUT /tiss/config` (o PUT é só do admin);
  - `GET /tiss/pendentes`;
  - `POST /tiss/guias`;
  - `GET /tiss/guias[/:id[/xml]]`;
  - `POST /tiss/respostas`.
  - Acesso: faturamento e recepção.
- Painel:
  - Financeiro → "Guias TISS": pendências, gerar e baixar a guia, importar a resposta e acompanhar a situação;
  - Convênios: código do prestador e o botão "Dados TISS do hospital".
- Ao sair uma versão nova do TISS, troque os XSD e gere de novo `src/lib/tissDominios.ts` (ver `docs/tiss/README.md`).

## Produção
- 2026-12-09: migration `062_tiss` aplicada no Supabase de produção.
- Conferência depois:
  - RLS ligada em `tiss_guides` e `tenant_tiss`;
  - o `ligasystem_app` grava, e `anon` não lê;
  - a coluna `insurers.tiss_provider_code` foi criada;
  - os jobs do pg_cron estão rodando com sucesso;
  - os avisos de segurança do Supabase estão vazios.
- Falta o hospital cadastrar o CNES, o registro ANS e o código do prestador de cada convênio, e o CBO dos médicos.
