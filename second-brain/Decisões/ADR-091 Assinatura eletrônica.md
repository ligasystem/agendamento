---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, assinatura, consentimento, tcle, lgpd, portal]
---
# ADR-091: Assinatura eletrônica de documentos pelo paciente

## Contexto
O hospital colhe em papel o termo de consentimento (TCLE), o contrato particular e as autorizações. O papel se perde, não se liga ao agendamento e não mostra qual versão do texto o paciente leu. O sistema só registrava "termo assinado" como caixa marcada (home care). A [Lei 14.063/2020](https://www.planalto.gov.br/ccivil_03/_ato2019-2022/2020/lei/l14063.htm) define três níveis de assinatura eletrônica. A simples (art. 4º, I) associa dados ao assinante e é aceita nas relações entre particulares; a avançada e a qualificada (ICP-Brasil) exigem certificado. O projeto precisa continuar gratuito ([[ADR-006 Infraestrutura 100% gratuita]]).

## Decisão
- **Assinatura eletrônica simples, sem certificadora:** link pessoal, conferência da data de nascimento, nome digitado, vínculo (titular ou responsável legal) e aceite expresso, com evidências gravadas.
- **Modelos (admin):**
  - título, categoria (TCLE, contrato particular, termo de responsabilidade, autorização, outro) e texto com campos `{{...}}` (paciente, hospital, data e agendamento);
  - campo desconhecido → 422; editar o texto sobe a versão;
  - TCLE e contrato padrão como ponto de partida, a revisar pelo jurídico.
- **Documento (recepção):**
  - escolhe o paciente, o modelo e, quando o modelo usa dados do agendamento, o protocolo (do mesmo paciente e não cancelado);
  - o texto é preenchido e congelado com SHA-256 e código `ASS-AAAA-NNNNNN`;
  - link de 7 dias (só o hash do token no banco), enviado pelo WhatsApp (evento `document.signature_requested`), copiado ou aberto num tablet na recepção;
  - novo link invalida o anterior, renova o prazo e zera as tentativas.
- **Paciente pelo link** (página sem script):
  - pede a data de nascimento antes de mostrar o texto, e 5 erros bloqueiam;
  - a conferência emite um ticket HMAC de 20 min no formulário, sem cookie;
  - assinar exige o ticket, o nome e o aceite; recusar exige motivo.
- **Paciente pelo portal:** o portal ([[ADR-090 Portal do paciente]]) lista os documentos pendentes e assina com a sessão já conferida e o token anti-CSRF.
- **Evidências:**
  - data, IP, navegador, canal (link ou portal), vínculo;
  - `signature_sha256` = hash de (código, hash do texto, nome, vínculo, canal, momento, IP).
- **Imutável:** documento assinado, recusado ou cancelado não muda; um gatilho no banco também impede mudar o texto ou o paciente.
- **Comprovante** em HTML (texto, hashes e evidências) para imprimir ou arquivar no prontuário físico.
- **Auditoria** de modelos, solicitação, assinatura, recusa, bloqueio, novo link, cancelamento e emissão do comprovante.

## Alternativas consideradas
- **Plataformas de assinatura (DocuSign, Clicksign, D4Sign):** custo por envelope, o que fere o ADR-006.
- **ICP-Brasil ou gov.br para o paciente:** exige certificado ou conta gov.br nível prata/ouro, uma barreira para boa parte dos pacientes. A simples atende ao consentimento entre particulares; a avançada fica como evolução para documentos do médico.
- **Desenho da assinatura na tela:** exigiria script na página e não acrescenta prova: o desenho não identifica a pessoa melhor que a conferência e as evidências.
- **Gerar PDF:** exigiria uma biblioteca de PDF. O comprovante em HTML imprime em PDF pelo navegador e o hash do texto garante a integridade.

## Consequências
- **Migration 080:** `signature_templates` e `signature_requests`, com RLS, gatilho de imutabilidade e a função `signature_lookup`.
- **e2e 98zj:**
  - modelos: 403, campo desconhecido, pede agendamento, título repetido;
  - solicitação: 403, agendamento obrigatório ou de outro paciente, sem data de nascimento, texto congelado com hash, evento;
  - link: data primeiro, data errada, ticket, aceite, assinatura com evidências, não reassina, gatilho, recusa;
  - portal: lista, texto, documento de outro paciente, assinatura como responsável;
  - bloqueio e novo link, cancelamento (403, 400, 410, 409), comprovante, filtros, versão do modelo, modelo inativo, auditoria e RLS.
- **LigaZap:** precisa assinar o evento `document.signature_requested`.
- **Em produção:** o admin cadastra e revisa os modelos.
