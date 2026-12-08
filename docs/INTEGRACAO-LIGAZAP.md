# Integração com o LigaZap (WhatsApp)

O LigaZap (repositório `ligazap/whatsapp`) é o atendimento de WhatsApp com assistente virtual por regras
(botões, LGPD, triagem de emergência, lembrete na véspera). Ele tem um **conector de API sem código**
(Configurações → Integração da agenda) que chama a agenda oficial do hospital. O LigaSystem expõe, em
`/api/v1/ligazap`, as rotas exatamente no formato que esse conector já sabe chamar. **Nada muda no código do LigaZap.**

```
Paciente ─WhatsApp─▶ LigaZap (assistente)  ── conector (https, Bearer) ──▶  LigaSystem /api/v1/ligazap
                        ▲  catálogo (1 h) e ocupados (5 min)  ◀───────────  especialidades, convênios,
                        │                                                   profissionais, ocupados
                        └─ agendada / remarcada / cancelada / status / pedido ──▶ cria, remarca, cancela, confirma, fila de espera
```

## Rotas

| Operação do conector | Rota | Resposta |
|---|---|---|
| `listarEspecialidades` | `GET /especialidades` | `itens[]`: `id` (código, ex. `ONC_CLIN`), `nome`, `tipo` |
| `listarConvenios` | `GET /convenios` | `itens[]`: `id`, `nome` |
| `listarProfissionais` | `GET /profissionais` | `itens[]`: `id`, `nome`, `especialidade_id`, `registro` |
| `listarGrade` (*) | `GET /grade` | `itens[]`: `profissional_id`, `dia_semana` (0 = domingo), `hora_inicio`, `hora_fim`, `duracao_min` |
| `listarOcupados` | `GET /ocupados?inicio=&fim=` | `itens[]`: `profissional_id`, `inicio`, `fim` (até 92 dias) |
| `criarAgendamento` | `POST /agendamentos` | `201 { id, protocolo, status }` (`id` vira o `externo_id` no LigaZap) |
| `remarcarAgendamento` | `POST /agendamentos/{{anterior_externo_id}}/remarcar` | `201 { id, ... }` |
| `cancelarAgendamento` | `POST /agendamentos/{{externo_id}}/cancelar` | `200` |
| `atualizarStatus` | `POST /agendamentos/{{externo_id}}/status` | `200` (só "confirmada" é aplicada) |
| `enviarPedido` | `POST /pedidos` | `201 { id }` (entra na fila de espera) |
| — | `GET /configuracao` | JSON pronto para colar no LigaZap |

(*) `listarGrade` exige a versão do LigaZap com essa operação (a grade passa a ser cadastrada **só no LigaSystem** e fica
só leitura no LigaZap). Na versão anterior, o LigaZap recusa salvar com `listarGrade`: tire esse item do JSON e cadastre a grade nos dois.

Chave: papel `api_bot_whatsapp` (a chave da recepção ou de outros papéis recebe 403). Erros trazem `mensagem`
no topo do JSON, que é o que o diário do LigaZap mostra (ex.: `HORARIO_INDISPONIVEL: ...`).

## Regras

- **Uma especialidade do LigaZap = um procedimento de consulta** agendável pelo WhatsApp (`bot_bookable`): o de
  primeira consulta; sem ele, o primeiro em ordem alfabética. Retorno e parecer continuam com a recepção.
- **Grade** enviada: as grades de consulta liberadas para o WhatsApp e válidas hoje; `duracao_min` = duração da 1ª consulta,
  com o mesmo início do LigaSystem (os horários do LigaZap caem na grade daqui).
- **Profissionais** enviados: médicos ativos com grade de consulta liberada para o WhatsApp (`allow_bot`).
- **Ocupados** = o dia inteiro do profissional **menos** os horários livres do LigaSystem para aquele procedimento
  (sala, bloqueios, antecedência mínima e conflitos já descontados). O LigaZap só oferece o que sobra.
- **Agendar** exige o **início exato** de um horário livre do LigaSystem; o resto da validação é a mesma do agente
  (conflito do paciente, cobertura do convênio, estoque). Sem convênio = particular.
- **Paciente:** pelo CPF; sem CPF, pelo telefone da conversa + nome (+ nascimento). Não achou: cadastro mínimo
  (se `bot_can_create_patient`), com CPF quando veio. Recomendado ligar "exigir CPF" no assistente do LigaZap.
- **Idempotência:** `consulta_id` (e o `id` do pedido) do LigaZap ficam em `external_ref`; o reenvio do mesmo evento
  devolve o mesmo agendamento (200) em vez de criar outro.
- **Cancelar/confirmar** só valem para agendamentos que vieram do LigaZap. Os prazos de cancelamento são do LigaZap
  (o paciente já foi avisado lá): aqui o cancelamento sempre é aceito e fica na auditoria.
- **Remarcar:** o LigaZap cancela a consulta antiga e cria a nova, e manda os dois eventos juntos (o "cancelada" da
  antiga costuma chegar primeiro). Se a anterior ainda está ativa, é uma remarcação normal (fica "reagendado"); se já
  foi cancelada, cria a nova com o mesmo paciente e liga as duas (`rescheduled_from`); se a anterior nunca chegou ao
  LigaSystem (caminho `/agendamentos//remarcar`), cria a nova com a especialidade e o paciente do corpo.
- "realizada" e "faltou" vindos do LigaZap são ignorados: quem registra é a recepção do LigaSystem.

## Passo a passo

1. **Chave do LigaSystem** (terminal, na pasta do projeto, com o `.env` de produção):
   ```bash
   npm run key:create -- api_bot_whatsapp "LigaZap" hospital-exemplo
   ```
   A chave aparece uma vez. **Não** cole em arquivo nem em chat.
2. **No LigaZap** (admin): Configurações → **Integração da agenda**:
   - URL base: `https://ligasystem-api.onrender.com/api/v1/ligazap`
   - Autenticação: **Bearer**; em "segredo", cole a chave do passo 1 (vai para o Vault do LigaZap).
   - Tempo máximo: **20 s** (o Render gratuito pode demorar a acordar).
   - Ligue "sincronizar catálogo" e "sincronizar ocupados" (30 dias).
   - Operações: cole o JSON abaixo. Salve, teste `listarEspecialidades` e clique em "Sincronizar agora".
3. **Grade:** cadastre só no LigaSystem (importador `cadastro/*.yaml`). Com a operação `listarGrade`, o LigaZap copia a grade
   junto com os cadastros (de hora em hora ou em "Sincronizar agora") e a mostra só para leitura em Agenda e assistente.
   Sem ela (LigaZap antigo): cadastre no LigaZap o **mesmo início** e **duração = duração do procedimento**.
4. Teste pelo **simulador** do LigaZap e confira o agendamento no painel do LigaSystem.

## Operações (colar no LigaZap)

```json
{
  "listarEspecialidades": {
    "metodo": "GET",
    "caminho": "/especialidades",
    "lista": "itens"
  },
  "listarConvenios": {
    "metodo": "GET",
    "caminho": "/convenios",
    "lista": "itens"
  },
  "listarProfissionais": {
    "metodo": "GET",
    "caminho": "/profissionais",
    "lista": "itens"
  },
  "listarGrade": {
    "metodo": "GET",
    "caminho": "/grade",
    "lista": "itens"
  },
  "listarOcupados": {
    "metodo": "GET",
    "caminho": "/ocupados",
    "query": {
      "inicio": "{{inicio}}",
      "fim": "{{fim}}"
    },
    "lista": "itens"
  },
  "criarAgendamento": {
    "metodo": "POST",
    "caminho": "/agendamentos",
    "corpo": {
      "consulta_id": "{{consulta_id}}",
      "codigo": "{{codigo}}",
      "especialidade_id": "{{especialidade_id}}",
      "profissional_id": "{{profissional_id}}",
      "convenio_id": "{{convenio_id}}",
      "inicio": "{{inicio}}",
      "observacao": "{{observacao}}",
      "paciente_nome": "{{paciente_nome}}",
      "paciente_nascimento": "{{paciente_nascimento}}",
      "paciente_cpf": "{{paciente_cpf}}",
      "telefone": "{{telefone}}"
    }
  },
  "remarcarAgendamento": {
    "metodo": "POST",
    "caminho": "/agendamentos/{{anterior_externo_id}}/remarcar",
    "corpo": {
      "consulta_id": "{{consulta_id}}",
      "codigo": "{{codigo}}",
      "especialidade_id": "{{especialidade_id}}",
      "profissional_id": "{{profissional_id}}",
      "convenio_id": "{{convenio_id}}",
      "inicio": "{{inicio}}",
      "motivo": "{{motivo}}",
      "observacao": "{{observacao}}",
      "paciente_nome": "{{paciente_nome}}",
      "paciente_nascimento": "{{paciente_nascimento}}",
      "paciente_cpf": "{{paciente_cpf}}",
      "telefone": "{{telefone}}"
    }
  },
  "cancelarAgendamento": {
    "metodo": "POST",
    "caminho": "/agendamentos/{{externo_id}}/cancelar",
    "corpo": {
      "motivo": "{{motivo}}"
    }
  },
  "atualizarStatus": {
    "metodo": "POST",
    "caminho": "/agendamentos/{{externo_id}}/status",
    "corpo": {
      "status": "{{status}}"
    }
  },
  "enviarPedido": {
    "metodo": "POST",
    "caminho": "/pedidos",
    "corpo": {
      "id": "{{id}}",
      "codigo": "{{codigo}}",
      "especialidade_id": "{{especialidade_id}}",
      "profissional_id": "{{profissional_id}}",
      "convenio_id": "{{convenio_id}}",
      "preferencia_dia": "{{preferencia_dia}}",
      "preferencia_periodo": "{{preferencia_periodo}}",
      "motivo": "{{motivo}}",
      "paciente_nome": "{{paciente_nome}}",
      "paciente_nascimento": "{{paciente_nascimento}}",
      "paciente_cpf": "{{paciente_cpf}}",
      "telefone": "{{telefone}}"
    }
  }
}
```

## Teste de contrato

Roda o `backend/conector.js` real do LigaZap contra a API local (24 verificações):

```bash
npm run db:reset
npm run ligazap:contract -- ../whatsapp/backend/conector.js
```
