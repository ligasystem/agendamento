# LigaSystem — Arquitetura do Sistema de Agendamento Hospitalar Oncológico

> Base de um HIS/EMR com **agendamento** em quatro modalidades, no estilo das agendas do Philips Tasy: Consultas, Exames, Mapa Cirúrgico e Central de Infusão.
> As camadas de **Estoque** e **Financeiro** participam de cada agendamento.
> Há uma **API para agente de IA no WhatsApp**, e a base é **multi-tenant**, para venda de licenças.

---

## 1. Visão geral

```
                    ┌──────────────────────────────────────────────┐
  WhatsApp ◄──────► │  Plataforma WhatsApp + Agente de IA (LLM)     │  (produto licenciável)
  (paciente)        │  - tools = endpoints /api/v1 (OpenAPI)        │
                    └───────▲───────────────────────────┬──────────┘
          Webhooks de saída │ (HMAC-SHA256)             │ REST + Bearer API Key
          (outbox)          │                           │ role=api_bot_whatsapp
                    ┌───────┴───────────────────────────▼──────────┐
                    │  LigaSystem API (Node.js/TypeScript/Express) │
                    │  ┌───────────┐ ┌──────────────┐ ┌──────────┐ │
                    │  │ Auth/RBAC │ │ Idempotência │ │ Auditoria│ │
                    │  └───────────┘ └──────────────┘ └──────────┘ │
                    │  ┌─────────────────────────────────────────┐ │
                    │  │ Domínio: Disponibilidade · Agendamento  │ │
                    │  │ Estoque · Financeiro · Fila · Cirurgia  │ │
                    │  └─────────────────────────────────────────┘ │
                    │  Web UI (Recepção/Farmácia/Faturamento)     │
                    └───────┬───────────────────────────▲──────────┘
                            │ SET LOCAL app.tenant_id   │
                    ┌───────▼───────────────────────────┴──────────┐
                    │ PostgreSQL 16                                │
                    │ - RLS por tenant_id em TODAS as tabelas      │
                    │ - EXCLUDE USING gist (anti-overbooking)      │
                    │ - Outbox transacional de webhooks            │
                    └───────▲──────────────────────────────────────┘
                            │ role ligasystem_worker (BYPASSRLS)
                    ┌───────┴──────────────────────────────────────┐
                    │ Worker: despacho de webhooks (retry/backoff) │
                    │ + gerador de lembretes (D-2, D-1) e preparo   │
                    └──────────────────────────────────────────────┘
```

### Decisões de arquitetura

| Tema | Decisão | Motivo |
|---|---|---|
| Isolamento multi-tenant | `tenant_id` em todas as tabelas + **Row-Level Security** no Postgres, com `SET LOCAL app.tenant_id` por transação. O app conecta com um papel **sem** BYPASSRLS. | Um bug na camada de aplicação não vaza dados entre hospitais (requisito de LGPD). |
| Integridade entre tenants | Chaves estrangeiras **compostas** `(tenant_id, x_id)` | Impede que um agendamento do tenant A aponte para um paciente do tenant B. A verificação de FK ignora a RLS, por isso a FK composta é necessária. |
| Overbooking | 1) Lock pessimista (`SELECT … FOR UPDATE`) nos recursos (profissional, sala, poltrona, equipamento, itens de estoque), em ordem determinística. 2) `EXCLUDE USING gist` com `tstzrange` como garantia final. | Dois pacientes falando com o bot ao mesmo tempo nunca ficam com o mesmo horário. |
| Idempotência | Tabela `idempotency_keys`: a chave do cliente é gravada **antes** da execução (estado `processando`). Na repetição, a resposta original é devolvida. Se a mesma chave chegar com payload diferente, a resposta é 422. | Retries do LLM/rede não duplicam agendamentos. |
| Slot | `GET /availability` devolve um `slot_token` assinado (HMAC) com o recurso, o horário e a duração. | O agente de IA não consegue "inventar" sala ou horário. A disponibilidade é revalidada dentro da transação. |
| Webhooks | **Transactional Outbox**: o evento é gravado na mesma transação do agendamento. O worker envia com retry exponencial e assinatura `X-LigaSystem-Signature`. | Não há evento perdido nem evento de agendamento que não existe. |
| Auditoria | `audit_logs` append-only (trigger bloqueia UPDATE/DELETE): quem (api key ou usuário), origem (`whatsapp_ia`, `recepcao`, `sistema`), status anterior → novo, motivo, diff e request_id. | Rastreabilidade hospitalar e LGPD. |
| Fuso horário | Tudo em `timestamptz` (UTC). Os slots são gerados no fuso do tenant (`America/Sao_Paulo` etc.) **dentro do SQL**. | Um único código serve hospitais em fusos diferentes. |

---

## 2. Modelo de dados

### 2.1 Diagrama entidade-relacionamento (simplificado)

```mermaid
erDiagram
  tenants ||--o{ api_keys : possui
  tenants ||--o{ patients : ""
  tenants ||--o{ appointments : ""
  specialties ||--o{ professionals : ""
  specialties ||--o{ procedures : ""
  preparos ||--o{ procedures : "instrução de preparo"
  procedures ||--o{ procedure_items : "consome"
  inventory_items ||--o{ procedure_items : ""
  therapy_protocols ||--o{ protocol_items : "consome"
  inventory_items ||--o{ protocol_items : ""
  procedures ||--o{ therapy_protocols : "infusão"
  rooms ||--o{ chairs : "poltronas/leitos de infusão"
  rooms ||--o{ equipments : "PET-CT, TC, RM..."
  schedule_templates }o--|| rooms : ""
  schedule_templates }o--o| professionals : ""
  insurers ||--o{ insurance_plans : ""
  insurers ||--o{ coverage_rules : ""
  procedures ||--o{ coverage_rules : ""
  patients ||--o{ appointments : ""
  procedures ||--o{ appointments : ""
  professionals ||--o{ appointments : ""
  rooms ||--o{ appointments : ""
  chairs ||--o{ appointments : ""
  equipments ||--o{ appointments : ""
  appointments ||--o| surgeries : "mapa cirúrgico"
  surgeries ||--o{ surgery_team : "equipe"
  surgeries ||--o| bed_reservations : "leito/UTI pós-op"
  beds ||--o{ bed_reservations : ""
  appointments ||--o{ inventory_reservations : "reserva de itens"
  inventory_items ||--o{ inventory_reservations : ""
  inventory_items ||--o{ inventory_movements : "ledger"
  appointments ||--|| financial_records : "status financeiro"
  patients ||--o{ waitlist : ""
  tenants ||--o{ webhook_subscriptions : ""
  tenants ||--o{ webhook_outbox : ""
  tenants ||--o{ audit_logs : ""
```

### 2.2 Tabelas

Todas as tabelas têm `tenant_id uuid NOT NULL`, RLS ativa, `created_at` e `UNIQUE (tenant_id, id)` para as FKs compostas.

**Núcleo e licenciamento**
- `tenants`: hospital ou clínica licenciada. Campos `timezone`, `licenses` (`{"agendamento":true,"whatsapp":true}`) e `settings` (políticas: antecedência mínima do bot, prazo de cancelamento, bloqueio por pendência financeira, política de estoque).
- `api_keys`: chave com prefixo público e hash SHA-256, `role` (`api_bot_whatsapp`, `recepcao`, `farmacia`, `faturamento`, `admin`) e expiração.
- `tenant_counters`: sequência de protocolo por tenant e por ano.

**Cadastros assistenciais**
- `specialties`: Oncologia Clínica, Hematologia, Mastologia, Cirurgia Oncológica, Radiologia, Equipe Multi…
- `professionals`: médico, enfermeiro, farmacêutico, nutricionista, psicólogo; conselho (CRM/COREN).
- `rooms`: `consultorio`, `sala_exame`, `sala_cirurgica`, `infusao`, `rpa`, `laboratorio`.
- `equipments`: PET-CT, tomógrafo, RM, US, mamógrafo, vinculados a uma sala.
- `chairs`: poltronas e leitos da Central de Infusão.
- `beds`: leitos de internação e UTI para a reserva pós-operatória.
- `patients`: CPF, prontuário, WhatsApp (E.164), convênio, plano, carteirinha e validade.
- `preparos`: instruções de preparo (jejum, suspensão de fármacos, contraste, texto para WhatsApp).
- `procedures`: procedimento (código TUSS), `appointment_type`, `exam_modality`, duração, tipo de sala ou equipamento exigido, preparo, `bot_bookable`, `requires_pharma_validation`, `turnover_minutes`, `rpa_minutes`, `postop_bed_kind`, `postop_days`.
- `procedure_items`: itens de estoque consumidos (contraste, radiofármaco, OPME, kits), com `critical`.
- `therapy_protocols` e `protocol_items`: protocolos quimioterápicos (ex.: FOLFOX, AC-T, R-CHOP), com duração dinâmica da infusão.
- `schedule_templates`: grade da agenda (dia da semana, início e fim, intervalo, profissional, sala, equipamento, procedimentos permitidos, `allow_bot`).
- `schedule_blocks`: bloqueios (férias, manutenção do equipamento, feriado).

**Agendamento**
- `appointments`: tipo, subtipo (`primeira_consulta`, `retorno`, `parecer`, `encaixe`), paciente, procedimento, recursos, `start_at` e `end_at`, `status`, `pharma_validation_status`, `encaixe_reason` (obrigatório se encaixe), `source`, protocolo e `version`.
  - Ciclo de status: `agendado → confirmado → em_atendimento → realizado`, além de `cancelado`, `faltou` e `reagendado`.
  - `EXCLUDE` por profissional, sala, poltrona e equipamento enquanto o status estiver ativo. Encaixe não bloqueia a agenda do profissional, mas bloqueia sala, poltrona e equipamento.
- `surgeries`: mapa cirúrgico (tempo de sala, RPA, anestesia, lateralidade, OPME, status do mapa).
- `surgery_team`: cirurgião, auxiliar, anestesista, instrumentador.
- `bed_reservations`: leito ou UTI pós-operatório, com `EXCLUDE` por leito.

**Estoque**
- `inventory_items`: categoria (`medicamento`, `quimioterapico`, `contraste`, `radiofarmaco`, `insumo`, `opme`, `kit`), `quantity_on_hand`, `quantity_reserved`, `min_stock`, lote e validade. `CHECK (quantity_reserved <= quantity_on_hand)`.
- `inventory_reservations`: reserva por agendamento. Status `reservada → consumida | estornada`.
- `inventory_movements`: ledger imutável (`entrada`, `reserva`, `estorno`, `baixa`, `ajuste`).

**Financeiro**
- `insurers` e `insurance_plans`: convênios (código ANS), `particular`, `sus`.
- `coverage_rules`: cobertura por convênio, plano (opcional) e procedimento: `covered`, `requires_authorization`, `auth_lead_days`, `copay_amount`, `negotiated_price`.
- `financial_records`: um por agendamento. Status `pendente_autorizacao`, `autorizado`, `negado`, `isento_coberto`, `particular_pendente`, `particular_pago`, `faturado`, `cancelado`. Guarda guia, senha de autorização, valores e coparticipação.

**Fila, integração e auditoria**
- `waitlist`: fila de espera com prioridade (oncologia: `urgente` > `alta` > `normal`).
- `webhook_subscriptions`, `webhook_outbox` e `notification_log` (deduplicação de lembretes).
- `idempotency_keys`
- `audit_logs`

---

## 3. Regras de negócio no agendamento

### 3.1 Validações pré-agendamento (ordem)
1. **Licença:** o tenant precisa estar ativo e ter licença `agendamento`. O bot exige também `whatsapp`.
2. **Permissão do canal:** `procedure.bot_bookable` precisa ser verdadeiro. Cirurgia e encaixe nunca são marcados pelo bot: a resposta é `403 REQUER_ATENDIMENTO_HUMANO`.
3. **Paciente:** é localizado por CPF, prontuário ou WhatsApp. O bot pode criar um cadastro mínimo se o tenant permitir.
4. **Slot:** o `slot_token` precisa ser válido (assinatura e expiração de 15 min) e coerente com o procedimento.
5. **Antecedência mínima** do canal (`settings.bot_min_lead_hours`).
6. **Conflito do paciente:** o paciente não pode ter dois agendamentos sobrepostos.
7. **Financeiro:**
   - carteirinha vencida → `422 CARTEIRINHA_VENCIDA`;
   - procedimento não coberto → `422 NAO_COBERTO` (ou `particular_pendente` se `aceita_particular=true`);
   - autorização exigida → `pendente_autorizacao`, com aviso se o prazo da operadora (`auth_lead_days`) for maior que a antecedência;
   - pendência financeira em aberto e `settings.block_on_financial_pendency` → `422 PENDENCIA_FINANCEIRA`.
8. **Estoque:** locks `FOR UPDATE` nos itens.
   - Item crítico sem saldo: `409 ESTOQUE_INSUFICIENTE` (política `block`) ou agendamento com alerta (política `alert`).
   - Itens não críticos geram apenas alerta.
   - Saldo abaixo do mínimo gera alerta de reposição.
9. **Farmácia:** em infusão, `pharma_validation_status = pendente` até a validação farmacêutica.
10. **Cirurgia:** reserva de sala (tempo cirúrgico + turnover) e de leito ou UTI (`postop_days`).

### 3.2 Efeitos colaterais por transição

| Transição | Estoque | Financeiro | Webhook | Fila de espera |
|---|---|---|---|---|
| criar | `reserva` | registro inicial | `appointment.created` e `appointment.preparo` | marca a entrada como `agendado` se veio da fila |
| confirmar | – | – | `appointment.confirmed` | – |
| cancelar | `estorno` | `cancelado` | `appointment.cancelled` | notifica os candidatos (`waitlist.slot_available`) |
| faltou | `estorno` | `cancelado` | `appointment.no_show` | notifica |
| realizado | `baixa` (consumo) | `autorizado` ou `isento_coberto` → `faturado` | `appointment.completed` | – |
| validação farmacêutica | – | – | `appointment.pharma_validated` | – |
| autorização da guia | – | `autorizado` ou `negado` | `appointment.authorization_updated` | – |

---

## 4. Fluxo transacional do agendamento automático via WhatsApp

```mermaid
sequenceDiagram
  autonumber
  participant P as Paciente (WhatsApp)
  participant IA as Agente de IA
  participant API as LigaSystem API
  participant DB as PostgreSQL
  participant W as Worker (outbox)

  P->>IA: "Quero marcar meu PET-CT pelo Unimed"
  IA->>API: GET /appointments/patient?phone=+55...
  API-->>IA: paciente + agendamentos futuros
  IA->>API: GET /availability?tipo=exame&procedimento_id=..&convenio_id=..
  API->>DB: gera slots (SQL, fuso do tenant) − ocupados − bloqueios
  API->>DB: avalia cobertura + saldo de estoque
  API-->>IA: slots[] com slot_token + cobertura + estoque + preparo
  IA->>P: "Tenho 09/12 08:00 ou 10/12 10:30. Exige autorização."
  P->>IA: "08:00"
  IA->>API: POST /appointments (Idempotency-Key, slot_token, paciente)
  API->>DB: INSERT idempotency_keys (processando)
  API->>DB: BEGIN; SET LOCAL app.tenant_id
  API->>DB: SELECT … FOR UPDATE (profissional, sala, equipamento, poltrona)
  API->>DB: recheca conflito + paciente + cobertura
  API->>DB: SELECT inventory_items … FOR UPDATE → reserva + ledger
  API->>DB: INSERT appointment (EXCLUDE gist garante) + financial_record
  API->>DB: INSERT audit_log + webhook_outbox
  API->>DB: COMMIT
  API->>DB: UPDATE idempotency_keys (resposta)
  API-->>IA: 201 protocolo + preparo + status financeiro
  IA->>P: "Agendado! Protocolo ONC-2026-000042. Preparo: jejum 6h…"
  W->>DB: SELECT webhook_outbox FOR UPDATE SKIP LOCKED
  W->>IA: POST webhook appointment.created (HMAC)
  Note over W,IA: D-2 e D-1: appointment.reminder / appointment.preparo
  P->>IA: "Confirmo"
  IA->>API: PATCH /appointments/:id/confirm
```

### Tratamento de concorrência e falhas
- **Duas conversas pedem o mesmo slot:** a segunda espera o lock do recurso, reverifica, encontra conflito e recebe `409 SLOT_INDISPONIVEL`. O bot oferece outro horário com `GET /availability` ou a fila de espera.
- **Timeout ou retry do LLM:** a mesma `Idempotency-Key` devolve a resposta original (header `Idempotent-Replayed: true`).
- **Erro no meio da transação:** ROLLBACK completo (agendamento, reservas, financeiro e outbox). A chave de idempotência é liberada.
- **Deadlock:** os locks seguem sempre a ordem profissional → sala → equipamento → poltrona → itens de estoque (por id). Erros `40P01` e `40001` são repetidos automaticamente até 3 vezes.

---

## 5. Segurança
- API Key no formato `ls_<prefixo>_<segredo>`. O banco guarda apenas o SHA-256, e a busca usa uma função `SECURITY DEFINER` que devolve o tenant e o papel.
- RBAC por papel. O `api_bot_whatsapp` só acessa os endpoints do bot e só agenda procedimentos `bot_bookable`.
- Minimização de dados (LGPD): respostas ao bot mascaram o CPF e não trazem dados clínicos.
- Webhooks: `X-LigaSystem-Signature: t=<unix>,v1=<hmac_sha256(secret, t + "." + body)>`, para o receptor verificar a assinatura e proteger contra replay.
- `audit_logs` é imutável: um trigger bloqueia UPDATE e DELETE, e o papel do app não tem esses privilégios.

## 6. Estrutura do código

```
db/roles.sql                 papéis do Postgres (owner, app, worker)
db/migrations/*.sql          schema, RLS, constraints, funções
db/seeds/001_demo.sql        2 tenants de demonstração com cadastros completos
src/config.ts · db.ts        pool + withTenantTx (SET LOCAL app.tenant_id, retry)
src/middleware/              auth (API key + RBAC), idempotência, erros
src/services/                availability, appointments, inventory, financial,
                             waitlist, audit, outbox, slotToken
src/routes/                  bot.ts (/api/v1 do agente) · backoffice.ts (UI)
src/worker.ts                despacho de webhooks + lembretes
public/                      Web UI (Recepção, Farmácia, Faturamento, Estoque)
scripts/mock-whatsapp.ts     receptor de webhooks (simula a plataforma WhatsApp)
scripts/e2e.ts               teste ponta a ponta do fluxo do agente + concorrência
docs/openapi.yaml            contrato para as tools do agente de IA
docs/PAYLOADS.md             exemplos JSON e roteiro de testes
```
