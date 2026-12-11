---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, atestado, declaracao, paciente, recepcao]
---
# ADR-096: Atestado médico e declaração de comparecimento

## Contexto
O paciente pede o atestado para o trabalho, e o acompanhante pede a declaração de que esteve no hospital. Hoje a recepção faz isso em Word:
- não fica registro de quem emitiu nem do que foi escrito;
- qualquer um pode falsificar o papel;
- a empresa não tem como conferir;
- o CID às vezes vai sem a autorização do paciente.

A Resolução CFM 2.382/2024 criou a plataforma Atesta CFM como meio oficial de emissão. Ela está suspensa por liminar da Justiça Federal desde novembro de 2024; o uso continua facultativo, e o atestado em papel continua válido. Fontes: [Fecomercio-SP](https://www.fecomercio.com.br/public/noticia/atestados-medicos-fisicos-e-digitais-continuam-validos), [Pontotel](https://www.pontotel.com.br/atesta-cfm/) e [nota técnica da Saúde Digital Brasil](https://saudedigitalbrasil.com.br/en_us/nota-tecnica-atualizacao-sobre-a-emissao-de-atestados-medicos-e-a-suspensao-da-resolucao-cfm-no-2-382-2024/).

O sistema já tem o atendimento com o médico e o conselho (`professionals.council`), as marcações de chegada e de término (auditoria de status) e o portal do paciente ([[ADR-090 Portal do paciente]]).

## Decisão
- **Origem:** os documentos saem de um atendimento em andamento ou realizado (protocolo). A recepção (ou o admin) emite; faturamento e farmácia só consultam.
- **Atestado `ATE-AAAA-NNNNNN`:**
  - leva o médico do atendimento, com o nome e o conselho congelados. Sem médico, profissional que não é médico ou sem CRM no cadastro → 422;
  - dias de afastamento (1 a 365, também por extenso), a partir do dia do atendimento ou do seguinte;
  - emitido até 7 dias depois do atendimento, sem afastamento retroativo. Para uma 2ª via, reimprime-se o já emitido;
  - CID-10 só com a autorização expressa do paciente, registrada (Res. CFM 1.658/2002, art. 5º);
  - observação opcional;
  - o impresso sai com o nome e o CRM do médico, que assina e carimba.
- **Declaração de comparecimento `DEC-AAAA-NNNNNN`:**
  - período das marcações do atendimento (chegada e término), ou do horário agendado, ou informado (no dia do atendimento);
  - para o paciente ou para um acompanhante (uma por pessoa);
  - não cita o procedimento (sigilo);
  - emitida até 90 dias depois do atendimento.
- **Um ativo:** um atestado por atendimento e uma declaração por atendimento e pessoa. Para mudar, cancela-se (com motivo) e emite-se outro. O registro cancelado fica.
- **Imutável:** o texto é congelado com SHA-256, e um gatilho impede mudar qualquer campo; só o cancelamento é gravado, uma vez.
- **Código de verificação:** 10 caracteres sem 0/O/1/I (cerca de 50 bits), impresso no rodapé com o endereço `/verificar/<código>`.
  - **Página pública** (sem login, sem script): mostra válido ou cancelado, o tipo, o hospital, a data, o nome do paciente abreviado ("Maria A. da S."), o médico com o CRM, o afastamento ou o período, e o hash.
  - Sem CID e sem o texto completo. Aceita o código com ou sem hífen, em minúsculas, e por um formulário.
- **Portal:** o paciente vê os seus (válidos) e abre o impresso.
- **Tela:** aba "Atestados" com a lista, a busca por prontuário ou protocolo, a emissão (que já abre o impresso) e o cancelamento. Faturamento vê, mas não emite.
- **Auditoria:** emissão e cancelamento.

## Alternativas consideradas
- **Integrar com o Atesta CFM:** está suspenso e facultativo, e não há API pública para sistemas hospitalares. Se voltar a valer, o código de verificação próprio pode conviver com ele ou ser trocado.
- **Assinatura digital ICP-Brasil do médico:** exige certificado de cada médico e uma biblioteca de assinatura PAdES, o que sai do plano gratuito. O papel assinado e carimbado, com o código de verificação, resolve a conferência sem custo.
- **Deixar o texto livre:** facilitaria atestado sem atendimento ou com CID sem autorização. O texto padrão sai dos dados do atendimento, e a observação fica limitada.
- **Mostrar o documento inteiro na conferência:** exporia o diagnóstico a quem tem o código. A conferência mostra o mínimo para bater com o papel.

## Consequências
- **Migration 084:** `medical_documents` (RLS, gatilho de imutabilidade, um ativo por atendimento e pessoa) e a função `medical_document_lookup`.
- **API:**
  - `GET/POST /api/v1/medical-documents`, `GET /medical-documents/:id`;
  - `GET /medical-documents/:id/print` (HTML), `POST /medical-documents/:id/cancel`.
- **Páginas:** `/verificar` e `/verificar/:codigo`; no portal, `/portal/atestado/:id`.
- **e2e 98zo:**
  - permissões; atendimento não realizado; sem CRM, sem médico, não médico;
  - CID sem autorização; início fora do dia; prazo de 7 dias;
  - emissão com extenso e CRM; duplicidade;
  - declaração com as marcações e para o acompanhante; período inválido;
  - impressão; conferência (abreviada, sem CID, formatos, 404);
  - gatilho; portal; cancelamento (conferência e portal); reemissão; busca; auditoria e RLS.
- **Para o hospital:** cadastrar o CRM de todos os médicos (Cadastro → Profissionais) e marcar a chegada e o término nos atendimentos, para a declaração sair com o horário real.
