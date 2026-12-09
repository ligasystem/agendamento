---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, integracao, fhir, interoperabilidade]
---
# ADR-061: FHIR R4 somente leitura para a agenda

## Contexto
Prontuários, sistemas de imagem (RIS/PACS) e BI dos hospitais precisam ler a agenda: quem está marcado, com quem, onde e em que situação. A API do LigaSystem é própria (em português e pensada para o agente do WhatsApp e o backoffice), então cada integração exigiria um conector sob medida. FHIR R4 é o padrão que esses sistemas já falam, e a RNDS usa no Brasil.

## Decisão
- A API FHIR fica em `/fhir/R4`, somente leitura, em `application/fhir+json`, e os erros saem como `OperationOutcome`.
- Recursos:
  - **Patient:** CPF, CNS e prontuário como `identifier`, nome, telefone, e-mail e nascimento. A busca por CPF usa o hash (ADR-058), sem decifrar a tabela.
  - **Practitioner:** conselho e CNS como `identifier`, categoria e especialidade.
  - **Location:** as salas.
  - **Schedule:** uma agenda por profissional (`prof-<id>`) ou por sala sem profissional fixo, como os exames (`sala-<id>`), com a grade da semana em `comment`.
  - **Slot:** as células da grade num intervalo de até 31 dias. Ficam `busy` com agendamento ativo, `busy-unavailable` com bloqueio de agenda, e `free` no resto.
  - **Appointment:** protocolo como `identifier`, procedimento em `serviceType`, participantes (paciente, profissional, sala), motivo de cancelamento e ligação com o agendamento original no reagendamento.
    - Mapa de status: agendado/confirmado → `booked`, em atendimento → `arrived`, realizado → `fulfilled`, faltou → `noshow`, cancelado/reagendado → `cancelled`.
- Buscas:
  - parâmetros FHIR usuais (`identifier`, `name`, `patient`, `practitioner`, `location`, `actor`, `date` com `ge/gt/le/lt/eq`, `status`, `schedule`, `start`);
  - data sem hora vale o dia inteiro no fuso do hospital;
  - paginação com `_count` (até 200) e `_offset`, com `total` e links `next`/`previous`.
- Busca sem filtro de pacientes ou agendamentos é recusada, para ninguém baixar o cadastro inteiro de uma vez.
- `metadata` (CapabilityStatement) é público, como os clientes FHIR esperam. O resto usa a mesma autenticação, o mesmo limite por credencial e a mesma RLS por hospital da API.
- Papel novo de chave de API, `integracao_fhir` (migration `060_fhir`, prefixo `ls_fhir…`):
  - só lê `/fhir/R4`; não acessa a API do backoffice nem a interface web;
  - recepção, faturamento e admin também leem;
  - farmácia e o agente do WhatsApp não leem.

## Alternativas
- **Escrita FHIR (criar Appointment):** o agendamento depende de cobertura, estoque, preparo e regras de canal, que já estão na API de disponibilidade com `slot_token`. Escrever por FHIR duplicaria essas regras ou as contornaria.
- **Servidor FHIR separado (HAPI) com sincronização:** custa um serviço a mais e cria uma segunda cópia dos dados pessoais, contra a premissa de custo zero.

## Consequências
- Aplicada em produção em 09/12/2026 (migration `060_fhir`): `api_role` ganhou `integracao_fhir`. O pg_cron segue sem erro e o Supabase não apontou avisos de segurança.
- O Slot mostra a grade, não a disponibilidade para um procedimento. Para agendar, o sistema externo usa a disponibilidade da API (que confere cobertura, estoque e preparo) ou a recepção.
- A leitura por FHIR expõe CPF e telefone a quem tem a chave, como já acontece com a recepção. A chave deve ser criada só para o sistema que precisa, com validade, e trocada pelo painel (ADR-057).
- Leituras não geram linha de auditoria uma a uma. O acesso fica no log de requisições do Render e no controle das chaves.
- A migration 060 só acrescenta um valor ao tipo `api_role`.
