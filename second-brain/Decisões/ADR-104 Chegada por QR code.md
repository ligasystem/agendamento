---
tipo: decisao
status: aceita
data: 2026-12-12
projeto: "[[LigaSystem]]"
tags: [adr, recepcao, portal, fila, chamada]
---
# ADR-104: Chegada por QR code

## Contexto
No painel de chamada (ADR-099), a senha só nasce no balcão: o paciente que chega pega fila na recepção só para dizer "cheguei". O portal do paciente (ADR-090) já mostra a senha, mas não a emite. Para o paciente emitir a própria senha, é preciso provar que ele está no hospital: senão alguém pega senha de casa e passa à frente de quem está na sala de espera.

## Decisão
- **Prova de presença:** a TV do painel de chamada mostra um QR e um código de 6 letras.
  - O código vem de um HMAC do hash do token do painel com a janela de 5 minutos; vale na janela atual e nas duas anteriores (até 15 minutos). Uma foto enviada para alguém em casa vence logo.
  - O hash do token fica só no banco, e o token só na TV: sem a TV, o código não se calcula. Não há segredo novo para guardar.
  - Só as TVs em que o admin liga a chegada mostram o QR (na criação ou depois, sem trocar o link da TV).
- **No portal:** o QR abre `/portal/chegada?c=<código>`.
  - Com a sessão aberta, o paciente vê os agendamentos de hoje que aceitam a chegada e confirma com um toque.
  - Sem sessão, o código fica guardado por 15 minutos (cookie só em `/portal`); depois de entrar pelo link do WhatsApp e da data de nascimento, ele volta à chegada.
  - Na página inicial do portal, o formulário "Chegou ao hospital?" aceita o código digitado, para quem não consegue ler o QR.
- **Regras da senha:** agendamento de hoje, agendado ou confirmado, sem senha ativa, de 2 horas antes do horário até o fim previsto. Senha e ordem da fila iguais às da recepção; a senha registra o canal (`portal`).
- **Prioridade:** pelo portal, só a da idade, que vem do cadastro (60+ e 80+). Os outros motivos da Lei 10.048/2000 (gestante, lactante, criança de colo, pessoa com deficiência ou obesa) a recepção marca na senha depois (o número não muda, só a ordem), para que ninguém se declare prioritário para passar à frente.
- **Biblioteca `qrcode`** (MIT, gratuita) gera o QR em SVG no servidor; a TV continua sem script.

## Alternativas consideradas
- **Código fixo do dia, na recepção:** mais simples, mas a foto vale o dia todo.
- **Localização do celular (GPS):** pede permissão, falha dentro do prédio e é dado pessoal sem necessidade.
- **Totem de autoatendimento:** custa hardware; a TV já existe.
- **Prioridade declarada no portal:** sem conferência, abre espaço para abuso; fica com a recepção.

## Consequências
- **Migration 092:** `call_panels.self_checkin` e `queue_tickets.checkin_channel` (`recepcao` ou `portal`), com índice dos painéis com a chegada ligada.
- **API:**
  - `POST /api/v1/queue/panels` aceita `chegada_pelo_portal`; `POST /queue/panels/:id/self-checkin` (admin) liga ou desliga;
  - `POST /queue/tickets/:id/priority` (recepção) marca o motivo de prioridade.
- **Portal:** `GET /portal/chegada?c=` e `POST /portal/chegada` (CSRF), formulário na página inicial e mensagens de erro próprias.
- **TV:** o quadro do QR no canto, atualizado junto com a tela (6 s).
- **Tela da equipe:** "Mostrar/Tirar o QR da chegada" nos painéis; "Prioridade" e "chegou pelo portal" na fila.
- **e2e 98zw:**
  - QR e código na TV; código da janela;
  - recusas (código errado ou vencido, sem CSRF, cedo demais, agendamento de outro paciente);
  - senha pelo portal com o canal; repetida;
  - QR sem sessão, volta depois do link; prioridade só pela idade (80+);
  - prioridade pela recepção; desligar a chegada; auditoria.
- A TV de uma ala mostra o QR para qualquer sala: a senha vale para a sala do agendamento, e a chamada aparece na TV que cobre essa sala.
