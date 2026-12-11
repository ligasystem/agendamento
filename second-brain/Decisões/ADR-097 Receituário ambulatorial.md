---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, receita, prescricao, farmacia, paciente]
---
# ADR-097: Receituário ambulatorial

## Contexto
O sistema tinha prescrição de quimioterapia ([[ADR-028 Prescrição de quimioterapia e dupla checagem]]) e de dieta, mas não a receita que o paciente leva para a farmácia ao sair da consulta. Ela era feita em Word ou à mão:
- não ficava registro;
- a farmácia não tinha como conferir;
- a receita de controle especial saía sem os campos obrigatórios.

Regras usadas:
- **Controle especial** (listas C1/C5 da Portaria SVS/MS 344/1998): duas vias, validade de 30 dias, até 60 dias de tratamento. Fontes: [orientações da Vigilância Sanitária de Jundiaí](https://visa.jundiai.sp.gov.br/wp-content/uploads/2024/09/Receitas-de-Controle-Especial-Orientacoes-para-preenchimento-e-conferencia-final.pdf) e [nota técnica da SES-GO](https://goias.gov.br/saude/wp-content/uploads/sites/34/2019/02/nota-tecnica-receituario-controle-especial_2-c5d.pdf).
- **Antimicrobiano** (RDC 471/2021): duas vias, a 2ª retida na farmácia, a 1ª devolvida ao paciente; validade de 10 dias. Fontes: [texto da RDC na SES-SP](https://ses.sp.bvs.br/wp-content/uploads/2021/02/U_RS-MS-ANVISA-RDC-471_230221.pdf) e [material da USP](https://edisciplinas.usp.br/mod/resource/view.php?id=4254314).
- **Notificação de Receita A e B:** é feita em talão numerado pela Vigilância Sanitária.
- **Receita eletrônica** (RDC 1000/2025):
  - a de controle especial exige assinatura qualificada ICP-Brasil e numeração do SNCR;
  - o receituário físico continua com duas vias.
  - Fontes: [perguntas e respostas da Anvisa](https://www.gov.br/anvisa/pt-br/assuntos/educacaoepesquisa/webinar/medicamentos/arquivos/perguntas-e-respostas-gpcon-12-02-rdc-1000-alteracoes-da-portaria-34498-sobre-receituarios.pdf) e [CRF-RS](https://crfrs.org.br/noticias/notificacao.de.receita.controle.especial.meio.eletronico.rdc.1000).

## Decisão
- **Receita `REC-AAAA-NNNNNN`**, emitida pela recepção (ou admin) a partir de um atendimento em andamento ou realizado:
  - sai em nome do médico do atendimento, com o nome e o CRM congelados; o médico assina à mão;
  - sem médico ou sem CRM → 422;
  - no dia do atendimento ou no seguinte. Para uma 2ª via, reimprime-se a já emitida.
- **Itens** (1 a 10): medicamento e concentração, quantidade, posologia, via e duração em dias.
- **Tipos:**
  - **simples:** uma via, sem validade sanitária;
  - **controle especial:**
    - quem emite confirma que são substâncias das listas C (A e B saem no talão);
    - exige o endereço do paciente (informado na emissão, congelado na receita) e o do hospital (dados do emitente, cadastrados pelo admin);
    - cada item com duração de até 60 dias;
    - validade de 30 dias;
    - duas vias, a 1ª para a farmácia e a 2ª para o paciente, com os campos do comprador e do fornecedor;
  - **antimicrobiano:** duração obrigatória, validade de 10 dias, duas vias (1ª paciente, 2ª farmácia) com o campo da dispensação (data, quantidade, lote).
- **Imutável:** hash SHA-256 e gatilho; cancelar exige motivo e mantém o registro. Situação: válida, vencida ou cancelada.
- **Código de verificação:** é o mesmo formato do atestado, conferido na mesma página `/verificar` ([[ADR-096 Atestado e declaração de comparecimento]]).
  - A conferência mostra os itens e as quantidades, para a farmácia notar rasura, com o paciente abreviado e sem endereço.
- **Portal:** o paciente vê e imprime as receitas dos últimos 12 meses (não canceladas).
- **Tela:** aba "Receitas", com a lista, a busca por prontuário, protocolo ou código, a emissão (que abre o impresso) e o cancelamento.
  - Os itens são digitados um por linha: `medicamento; quantidade; posologia; via; dias`.
  - Só o admin edita os dados do emitente.

## Alternativas consideradas
- **Receita eletrônica com ICP-Brasil e SNCR:** exige o certificado de cada médico e a integração com o SNCR, fora do plano gratuito. Fica como evolução.
- **Emitir Notificação A ou B:** o talão é numerado pela Vigilância Sanitária. Imprimir fora dele seria inválido.
- **Detectar a lista da substância por um cadastro de medicamentos:** o sistema não tem a lista da Portaria 344 atualizada (ela muda por RDC). A confirmação explícita de quem emite evita classificar errado sem manter essa lista.
- **Esconder os itens na conferência:** a farmácia precisa vê-los para notar uma quantidade alterada. O código está no papel, que fica com o paciente ou com a farmácia.

## Consequências
- **Migration 085:**
  - `tenant_prescription`: dados do emitente;
  - `outpatient_prescriptions`: RLS e gatilho de imutabilidade;
  - função `prescription_lookup`.
- **API:**
  - `GET/PUT /api/v1/prescriptions/config` (PUT só o admin);
  - `GET/POST /prescriptions`, `GET /prescriptions/:id`;
  - `GET /prescriptions/:id/print`, `POST /prescriptions/:id/cancel`.
- **Páginas:** `/verificar` passa a conferir também a receita; no portal, `/portal/receita/:id`.
- **e2e 98zp:**
  - permissões; atendimento não realizado; sem médico, sem CRM; prazo;
  - simples no dia seguinte;
  - controle especial: confirmação, endereços, dados do hospital, duração e limite de 60 dias, validade, duas vias;
  - antimicrobiano: duração, validade, duas vias e dispensação;
  - conferência pública; gatilho; portal; cancelamento; busca; auditoria e RLS.
- **Para o hospital:**
  - o admin cadastra os dados do emitente (aba Receitas);
  - os médicos precisam ter o CRM no cadastro;
  - Notificação A e B continuam no talão.
