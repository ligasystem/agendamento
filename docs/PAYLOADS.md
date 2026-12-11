# Payloads JSON e roteiro de testes do Agente de IA no WhatsApp

Todos os exemplos usam o **seed de demonstração** (`npm run db:reset`). Os payloads foram capturados da API em execução.

| Chave (seed) | Papel | Tenant |
|---|---|---|
| `ls_botesp01_demoBotEsperanca2026` | `api_bot_whatsapp` | Hospital Oncológico Esperança |
| `ls_recesp01_demoRecepcao2026` | `recepcao` | Esperança |
| `ls_faresp01_demoFarmacia2026` | `farmacia` | Esperança |
| `ls_fatesp01_demoFaturamento2026` | `faturamento` | Esperança |
| `ls_admesp01_demoAdmin2026` | `admin` | Esperança |
| `ls_botvid01_demoBotVida2026` | `api_bot_whatsapp` | Clínica Onco Vida (outro tenant) |

Pacientes do seed (tenant Esperança):

| Paciente | WhatsApp | CPF | Situação para teste |
|---|---|---|---|
| Maria Aparecida da Silva | +5511999990001 | 52998224725 | Unimed Nacional: cobre tudo, PET, infusão e cirurgia exigem guia |
| João Batista Pereira | +5511999990002 | 16899535009 | Unimed Básico: **PET-CT não coberto** |
| Ana Luiza Costa | +5511999990003 | 39053344705 | Bradesco: **carteirinha vencida** |
| Pedro Henrique Alves | +5511999990004 | 71428793860 | Particular: **pendência financeira** em aberto |

```bash
export API=http://localhost:3000/api/v1
export BOT="Authorization: Bearer ls_botesp01_demoBotEsperanca2026"
```

---

## 1. Fluxo feliz: PET-CT pelo WhatsApp

### 1.1 Identificar o paciente pela conversa
```bash
curl -s "$API/appointments/patient?telefone=%2B5511999990001" -H "$BOT"
```
```json
{
  "pacientes": [{
    "paciente": { "nome": "Maria Aparecida da Silva", "cpf": "***.982.247-**", "prontuario": "PR-000101",
                  "convenio_id": "50000000-0000-4000-8000-000000000002", "plano_id": "51000000-0000-4000-8000-000000000001" },
    "agendamentos": []
  }]
}
```

### 1.2 Consultar disponibilidade
```bash
curl -s "$API/availability?tipo=exame&procedimento_codigo=41101227-RM&telefone=%2B5511999990001&data_inicio=2026-12-09&data_fim=2026-12-11&limite=2" -H "$BOT"
```
Exemplo real (TC com contraste; o RM tem a mesma forma):
```json
{
  "tenant": "Hospital Oncológico Esperança",
  "fuso_horario": "America/Sao_Paulo",
  "paciente_identificado": true,
  "resultados": [{
    "procedimento": { "id": "70000000-0000-4000-8000-000000000011", "codigo": "41001095-TC", "nome": "TC tórax e abdome com contraste", "tipo": "exame" },
    "protocolo": null,
    "duracao_minutos": 30,
    "agendavel": true,
    "bloqueios": [],
    "cobertura": {
      "tipo_pagamento": "convenio",
      "convenio": { "id": "50000000-0000-4000-8000-000000000002", "nome": "Unimed" },
      "plano": { "id": "51000000-0000-4000-8000-000000000001", "nome": "Unimed Nacional" },
      "coberto": true, "exige_autorizacao": false, "prazo_autorizacao_dias": 1,
      "coparticipacao": 0, "valor_previsto": 840,
      "status_financeiro_inicial": "isento_coberto", "avisos": []
    },
    "estoque": { "status": "ok", "alertas": [] },
    "validacao_farmaceutica": "nao_aplicavel",
    "preparo": {
      "codigo": "PREP_TC_CONTRASTE", "titulo": "Tomografia com contraste iodado", "jejum_horas": 4,
      "suspender_medicamentos": "Metformina: suspender no dia do exame e por 48h após", "usa_contraste": true,
      "texto_whatsapp": "🩻 *Preparo Tomografia com contraste*\n• Jejum de *4h*\n• Traga *creatinina* recente (até 30 dias)\n..."
    },
    "slots": [{
      "slot_token": "eyJ0biI6IjEwMDAwMDAwLTAwMDAtNDAwMC04MDAw...<assinatura HMAC>",
      "inicio": "2026-12-09T15:30:00.000Z", "fim": "2026-12-09T16:00:00.000Z",
      "inicio_local": "09/12/2026 12:30", "dia_semana": "quarta-feira",
      "profissional": null,
      "local": { "sala": "Sala Tomografia", "andar": "Térreo", "equipamento": "Tomógrafo 128 canais", "poltrona": null }
    }]
  }]
}
```

### 1.3 Agendar (o paciente escolheu o 1º horário)
```bash
curl -s -X POST "$API/appointments" -H "$BOT" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: wamid.HBgNNTUxMTk5OTk5MDAwMRUCABIYFjNFQjA' \
  -d '{ "slot_token": "<slot_token>", "paciente": { "telefone": "+5511999990001" } }'
```
`201 Created`:
```json
{
  "id": "f833c1c4-4df1-4927-bb58-76b148a6f347",
  "protocolo": "ONC-2026-000013",
  "status": "agendado",
  "tipo": "exame",
  "subtipo": "exame",
  "paciente": { "nome": "Maria Aparecida da Silva", "cpf": "***.982.247-**", "prontuario": "PR-000101" },
  "procedimento": { "codigo": "41001095-TC", "nome": "TC tórax e abdome com contraste" },
  "inicio": "2026-12-09T15:30:00.000Z",
  "inicio_local": "09/12/2026 12:30",
  "dia_semana": "quarta-feira",
  "local": { "sala": "Sala Tomografia", "andar": "Térreo", "equipamento": "Tomógrafo 128 canais", "poltrona": null },
  "validacao_farmaceutica": "nao_aplicavel",
  "origem": "whatsapp_ia",
  "financeiro": { "status": "isento_coberto", "convenio": "Unimed", "plano": "Unimed Nacional", "guia": null, "coparticipacao": 0, "avisos": [] },
  "estoque": {
    "reservas": [
      { "item": "Contraste iodado 100 mL", "codigo": "CTR-IOD100", "categoria": "contraste", "quantidade": 1, "status": "reservada" },
      { "item": "Kit acesso venoso periférico", "codigo": "KIT-AVP", "categoria": "kit", "quantidade": 1, "status": "reservada" }
    ],
    "alertas": []
  },
  "preparo": { "titulo": "Tomografia com contraste iodado", "jejum_horas": 4, "texto_whatsapp": "🩻 *Preparo Tomografia com contraste*..." },
  "mensagem_whatsapp": "✅ *TC tórax e abdome com contraste*\n📅 quarta-feira, 09/12/2026 12:30\n📍 Sala Tomografia – Térreo\n🔖 Protocolo: *ONC-2026-000013*\n\n🩻 *Preparo Tomografia com contraste*\n• Jejum de *4h*\n..."
}
```
> Repetir o mesmo `POST` com a mesma `Idempotency-Key` devolve **o mesmo** agendamento, com o header `Idempotent-Replayed: true`.

### 1.4 Preparo, confirmação e cancelamento
```bash
curl -s "$API/appointments/<id>/preparo?telefone=%2B5511999990001" -H "$BOT"

curl -s -X PATCH "$API/appointments/<id>/confirm" -H "$BOT" -H 'Content-Type: application/json' \
  -d '{ "telefone": "+5511999990001" }'

curl -s -X PATCH "$API/appointments/<id>/cancel" -H "$BOT" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: wamid.cancel-123' \
  -d '{ "telefone": "+5511999990001", "motivo": "Paciente internado em outro serviço" }'
```
O cancelamento responde com o agendamento atualizado e mais dois campos:
```json
{ "status": "cancelado", "estoque_estornado_itens": 2, "fila_espera_notificados": 1, "financeiro": { "status": "cancelado" } }
```

### 1.5 Reagendar (uma única transação)
```bash
curl -s -X PATCH "$API/appointments/<id>/reschedule" -H "$BOT" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: wamid.resched-77' \
  -d '{ "telefone": "+5511999990001", "slot_token": "<novo slot_token>", "motivo": "Conflito com trabalho" }'
```
```json
{ "agendamento_anterior": { "id": "...", "protocolo": "ONC-2026-000002", "status": "reagendado" },
  "novo_agendamento": { "protocolo": "ONC-2026-000010", "status": "agendado", "inicio_local": "16/12/2026 07:00" } }
```

---

## 2. Infusão: duração dinâmica por protocolo

```bash
curl -s "$API/availability?tipo=medicacao&protocolo=FOLFOX6&telefone=%2B5511999990001&data_inicio=2026-12-09&data_fim=2026-12-11&limite=3" -H "$BOT"
```
Trecho da resposta:
```json
{
  "procedimento": { "codigo": "20104219-QT", "nome": "Sessão de quimioterapia endovenosa" },
  "protocolo": { "codigo": "FOLFOX6", "nome": "mFOLFOX6 (oxaliplatina + leucovorina + 5-FU bolus)" },
  "duracao_minutos": 225,
  "validacao_farmaceutica": "necessaria_antes_da_infusao",
  "cobertura": { "status_financeiro_inicial": "pendente_autorizacao", "avisos": ["Exige guia/autorização prévia da operadora (prazo usual: 1 dia(s))."] },
  "slots": [{ "inicio_local": "09/12/2026 07:00", "local": { "sala": "Central de Infusão", "poltrona": "P01" } }]
}
```
225 min = 30 de pré-medicação + 150 de infusão + 30 de observação + 15 de setup da poltrona. O R-CHOP (`exige_leito`) aloca leito (L01/L02) em vez de poltrona.

```bash
curl -s -X POST "$API/appointments" -H "$BOT" -H 'Content-Type: application/json' -H 'Idempotency-Key: wamid.qt-c3' \
  -d '{ "slot_token": "<slot_token>", "paciente": { "telefone": "+5511999990001" }, "ciclo": 3 }'
```
O agendamento nasce com `validacao_farmaceutica: "pendente"` e 4 itens reservados (oxaliplatina, leucovorina, 5-FU e kit de infusão).
O check-in (`em_atendimento`) fica bloqueado com `422 VALIDACAO_FARMACEUTICA_PENDENTE` até a farmácia validar:

```bash
curl -s -X PATCH "$API/appointments/<id>/pharma-validation" -H "Authorization: Bearer ls_faresp01_demoFarmacia2026" \
  -H 'Content-Type: application/json' -d '{ "status": "validado" }'
```

---

## 3. Erros de negócio (o agente decide pelo `erro.codigo`)

| Cenário | Requisição | Resposta |
|---|---|---|
| Duas conversas no mesmo slot | 2º `POST /appointments` | `409` `SLOT_INDISPONIVEL` → consultar a disponibilidade de novo |
| Radiofármaco esgotado | `GET /availability` PET-CT | `agendavel:false`, `bloqueios:[{codigo:"ESTOQUE_INSUFICIENTE"}]`, `sugestao` = fila |
| Plano sem cobertura | João + PET-CT | `422` `NAO_COBERTO` → reenviar com `"aceita_particular": true` |
| Carteirinha vencida | Ana + qualquer exame | `422` `CARTEIRINHA_VENCIDA` → atendimento humano |
| Pendência financeira | Pedro + qualquer exame | `422` `PENDENCIA_FINANCEIRA` |
| Cirurgia/encaixe pelo bot | `tipo=cirurgia` | `bloqueios:[REQUER_ATENDIMENTO_HUMANO]`, sem slots |
| Cancelar menos de 12h antes | `PATCH .../cancel` | `422` `CANCELAMENTO_FORA_DO_PRAZO` |
| Agendamento de outra pessoa | telefone diferente do titular | `403` `ACESSO_NEGADO` |
| Token de outro tenant ou adulterado | `POST` com token alterado | `400` `SLOT_TOKEN_INVALIDO` |
| Token com mais de 15 min | `POST` | `410` `SLOT_TOKEN_EXPIRADO` |
| Mesma Idempotency-Key, outro corpo | `POST` | `422` `IDEMPOTENCIA_CHAVE_REUTILIZADA` |

Exemplo:
```json
{
  "erro": {
    "codigo": "NAO_COBERTO",
    "mensagem": "PET-CT oncológico corpo inteiro (FDG) não tem cobertura em Unimed (Unimed Básico Regional). Pode ser agendado como particular (aceita_particular=true).",
    "detalhes": { "cobertura": { "tipo_pagamento": "convenio", "coberto": false, "valor_previsto": 2880 } }
  },
  "request_id": "0b7c..."
}
```

---

## 4. Fila de espera

```bash
curl -s -X POST "$API/waitlist" -H "$BOT" -H 'Content-Type: application/json' -d '{
  "paciente": { "telefone": "+5511999990002" },
  "tipo": "exame", "procedimento_id": "41001060-PET",
  "periodo_preferido": "manha", "prioridade": "urgente",
  "observacoes": "Estadiamento pré-cirúrgico"
}'
```
```json
{ "id": "6f1d...", "status": "aguardando", "prioridade": "alta", "posicao_na_fila": 1, "ja_existente": false,
  "aviso": "Prioridade urgente requer triagem da equipe; registrada como alta e sinalizada." }
```
Quando uma vaga compatível é liberada, por cancelamento, falta ou reagendamento, até 3 pacientes da fila recebem o webhook `waitlist.slot_available`. A ordem é prioridade e depois chegada.
O agente oferece a vaga, consulta a disponibilidade e agenda com `"waitlist_id": "<id>"`.

---

## 5. Webhooks de saída (para a plataforma WhatsApp)

Headers:
```
POST /webhooks/ligasystem
Content-Type: application/json
X-LigaSystem-Event: appointment.created
X-LigaSystem-Event-Id: 0d0a5c3e-...
X-LigaSystem-Signature: t=1765065817,v1=5f2a...  (HMAC-SHA256(secret, t + "." + body))
```
Corpo:
```json
{
  "event_id": "0d0a5c3e-6c1b-4b7e-9a7e-1f0b2b0d9c11",
  "event_type": "appointment.created",
  "tenant_id": "10000000-0000-4000-8000-000000000001",
  "occurred_at": "2026-12-06T23:43:37.760Z",
  "data": {
    "id": "f833c1c4-...", "protocolo": "ONC-2026-000013", "status": "agendado", "tipo": "exame",
    "paciente": { "nome": "Maria Aparecida da Silva", "telefone": "+5511999990001", "prontuario": "PR-000101" },
    "inicio_local": "09/12/2026 12:30",
    "financeiro": { "status": "isento_coberto" },
    "mensagem_whatsapp": "✅ *TC tórax e abdome com contraste*\n📅 quarta-feira, 09/12/2026 12:30\n..."
  }
}
```

| Evento | Quando |
|---|---|
| `appointment.created` / `appointment.preparo` | agendamento criado (o preparo vai em seguida, em ordem) |
| `appointment.reminder` | D-2 e D-1 (`settings.reminder_hours`), com o preparo e `requer_confirmacao` |
| `appointment.confirmed` / `appointment.cancelled` / `appointment.rescheduled` / `appointment.no_show` / `appointment.completed` | transições de status |
| `appointment.pharma_validated` | parecer da farmácia (validado ou reprovado) |
| `appointment.authorization_updated` | guia autorizada ou negada pela operadora |
| `waitlist.added` / `waitlist.slot_available` | fila de espera |
| `inventory.low_stock` | reserva deixou o item abaixo do mínimo (para compras/farmácia) |
| `report.ready` | laudo liberado sem achado crítico: `paciente`, `procedimento`, `data_exame_local` e `mensagem_whatsapp` ("Laudo pronto") |
| `billing.reminder` | lembrete de pagamento particular em aberto (cobrança, manual ou pela régua): `paciente` (nome, telefone, prontuário), `valor_em_aberto`, `atendimentos`, `desde` e `mensagem_whatsapp` ("Pagamento em aberto"), sem procedimento |
| `appointment.telehealth` | link da teleconsulta para o paciente (criação ou reenvio): payload do agendamento + `teleconsulta` (`link`, `abre_em`) e `mensagem_whatsapp`; o link é pessoal (token de uso do paciente) e um reenvio invalida o anterior. É aviso essencial: sai mesmo com oposição a mensagens |
| `patient.portal` | link pessoal do portal do paciente (gerado pela recepção ou pelo agente com `POST /api/v1/portal/links` e `telefone` da conversa): `paciente` (nome, telefone, prontuário), `portal` (`link`, `vence_em`) e `mensagem_whatsapp`; o link vale 7 dias, pede a data de nascimento e um novo link revoga o anterior |
| `document.signature_requested` | documento para o paciente assinar: `documento` (`codigo`, `titulo`, `link`, `vence_em`), `agendamento` (protocolo ou null), `paciente` (nome, telefone, prontuário) e `mensagem_whatsapp`; o link pede a data de nascimento e um novo link invalida o anterior |
| `quote.sent` | orçamento particular para o paciente: `orcamento` (`codigo`, `total`, `validade`, `link`), `paciente` (nome, telefone, prontuário) e `mensagem_whatsapp`; o link pede a data de nascimento, mostra os itens e aceita ou recusa; um novo link invalida o anterior |
| `follow_up.due` | retorno programado sem agendamento: `retorno` (`id`, `data_prevista`, `tolerancia_dias`, `etapa`: `aviso` antes da data ou `atraso` depois da tolerância), `paciente` (nome, telefone, prontuário), `profissional` e `mensagem_whatsapp`; uma vez por etapa, das 8h às 20h no fuso do hospital, sem procedimento nem diagnóstico. É aviso de cuidado, como o lembrete de consulta |

A entrega é *at-least-once*, com retry exponencial (10 s → 1 h, até 8 tentativas). O receptor deve deduplicar por `event_id` (veja `scripts/mock-whatsapp.ts`).

Verificação da assinatura no receptor (Node):
```js
const [, t, v1] = header.match(/^t=(\d+),v1=([a-f0-9]{64})$/);
const ok = Math.abs(Date.now()/1000 - t) < 300 &&
  crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')));
```

---

## 6. Como o agente de IA deve usar a API (guia de prompt)

Registre as operações de `docs/openapi.yaml` como tools:
`listar_catalogo`, `consultar_disponibilidade`, `agendar`, `consultar_agendamentos_paciente`, `obter_preparo`,
`confirmar_presenca`, `cancelar_agendamento`, `reagendar` e `entrar_fila_espera`.

O orquestrador do WhatsApp (não o LLM) deve:
- injetar o `telefone` da conversa em todas as chamadas e usar o `wamid` da mensagem como `Idempotency-Key`;
- manter a API Key fora do contexto do modelo.

Trecho sugerido de system prompt:

```
Você é a assistente de agendamento do {hospital}. Fale em português, com empatia e objetividade.
1. Identifique o paciente com consultar_agendamentos_paciente(telefone). Se PACIENTE_AMBIGUO, peça o CPF.
2. Descubra o que agendar (use listar_catalogo para mapear o pedido para um código). Infusão exige o protocolo
   informado pela equipe médica; nunca deduza protocolo de quimioterapia.
3. Chame consultar_disponibilidade e ofereça no máximo 3 horários (use inicio_local e dia_semana).
   Antes de confirmar, informe os avisos de cobertura (ex.: exige autorização, coparticipação).
4. Só chame agendar depois que o paciente escolher um horário explicitamente. Envie mensagem_whatsapp ao final.
5. Se agendavel=false ou não houver slots, ofereça outro período ou entrar_fila_espera.
6. Transfira para um humano em: REQUER_ATENDIMENTO_HUMANO, CARTEIRINHA_VENCIDA, PENDENCIA_FINANCEIRA,
   CANCELAMENTO_FORA_DO_PRAZO, TELEFONE_DIVERGENTE, ou qualquer sintoma de urgência (febre em quimioterapia,
   sangramento, falta de ar): oriente procurar o pronto-atendimento.
7. Nunca invente horários, valores ou orientações de preparo: use apenas o que a API retornar.
```

---

## 7. Roteiro de teste completo

```bash
# 0. Banco (uma vez, como superusuário): papéis do Postgres
sudo -u postgres psql -f db/roles.sql

# 1. Teste automatizado ponta a ponta (recria o banco, sobe API + worker + mock em processo)
npm run e2e            # 52 verificações: fluxo do bot, concorrência, estoque, financeiro, multi-tenant, webhooks

# 2. Exploração manual (3 terminais)
npm run db:reset
npm run mock:whatsapp  # terminal 1: imprime as mensagens que iriam ao paciente
npm run worker         # terminal 2: entrega os webhooks e gera os lembretes
npm start              # terminal 3: API + Web UI em http://localhost:3000
```

Na Web UI, entre com uma das chaves de demonstração:
- **Recepção:** agenda do dia, novo agendamento, encaixe, check-in, falta, cancelamento.
- **Farmácia:** validação de prescrições e entrada de estoque.
- **Faturamento:** autorização de guias e pagamentos particulares.
- **Admin:** tudo isso, mais o monitor de webhooks.

Para testar a concorrência manualmente, dispare o mesmo `slot_token` em paralelo com chaves de idempotência diferentes:
```bash
for i in 1 2 3 4 5; do
  curl -s -o /dev/null -w "%{http_code}\n" -X POST "$API/appointments" -H "$BOT" -H 'Content-Type: application/json' \
    -H "Idempotency-Key: race-$i-$RANDOM" -d "{\"slot_token\":\"$TOKEN\",\"paciente\":{\"telefone\":\"+551199999000$i\"}}" &
done; wait     # exatamente um 201 para o slot; os demais 409 SLOT_INDISPONIVEL
               # (pacientes do seed com regra financeira podem responder 422 antes; +5511999990005 não existe → 404)
```
