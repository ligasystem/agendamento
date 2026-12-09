---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, convenios, tiss, glosas, ans]
---
# ADR-066: Recurso de glosa no Padrão TISS (RECURSO_GLOSA)

## Contexto
Com o lote (ADR-064) e o demonstrativo (ADR-065), as glosas da operadora entram sozinhas, com o código TISS. O recurso, porém, ainda era digitado no portal de cada operadora, e o LigaSystem só guardava a justificativa (Glosas → Recorrer). O Padrão TISS tem uma mensagem própria para isso (`recursoGlosa` / `guiaRecursoGlosa`), e a operadora responde com um recibo (`recebimentoRecursoGlosa`).

## Decisão
- **Um recurso por lote protocolado:**
  - entram as glosas abertas, com código TISS, de contas cobradas num lote que já tem protocolo;
  - o objeto do recurso é a guia (`objetoRecurso` 2): cada conta é um `recursoGuia`, com um `recursoGuiaCompleta` (código e justificativa) por glosa;
  - até 100 guias.
- **Número:** o da guia de recurso sai do mesmo sequencial das guias de solicitação e de cobrança (`proximaGuia`).
- **Ao gerar:** as glosas passam a "recorrida" pelo mesmo caminho do recurso manual (`recorrerGlosa`). O prazo continua valendo, e a justificativa leva o número do recurso. O XML vai em ISO-8859-1 com o hash do epílogo e é validado no XSD pelo e2e.
- **Pendências:**
  - conta sem lote protocolado: o recurso fica manual, em Glosas;
  - protocolo do lote não numérico: o XSD exige `st_numerico12` no recurso;
  - glosa sem código ou com código fora da tabela;
  - prazo vencido;
  - convênio sem registro ANS.
- **Recibo da operadora:**
  - o protocolo do recurso é importado de `protocoloRecebimento`, achando o recurso pelo lote e pelas guias de origem, ou é digitado. O protocolo vai também para cada glosa;
  - a recusa do arquivo (`mensagemErro`) não diz qual recurso: a tela pergunta. As glosas voltam para "aberta".
- **Cancelamento:** só antes do protocolo, com motivo. Também devolve as glosas para "aberta", e tudo fica auditado.
- **A decisão continua em Glosas:** revertida, mantida ou parcial. A resposta eletrônica da operadora ao recurso fica para depois.

## Alternativas consideradas
- **Recurso de protocolo (objeto 1):** contesta a glosa do lote inteiro. É raro, e o demonstrativo importado traz glosa por guia.
- **Recurso por item (`itensGuia`):** exige o procedimento e o valor de cada item; com um procedimento por conta, o recurso da guia completa basta.
- **Tabela de recurso sem vínculo com a glosa:** perderia o painel de recuperação de Glosas, que já mede o que voltou.

## Consequências
- A migration `064_tiss_recursos` cria `tiss_appeals` e `tiss_appeal_items` (uma glosa em um só recurso ativo), com RLS por hospital.
- Rotas novas:
  - `GET /tiss/recursos/glosas`;
  - `POST /tiss/recursos`;
  - `GET /tiss/recursos[/:id[/xml]]`;
  - `POST /tiss/recursos/:id/protocolo|cancelar`;
  - `POST /tiss/recursos-recibos`.
  - Acesso: faturamento e admin.
- Painel: Glosas → "Recurso de glosa TISS", para gerar por lote com uma justificativa por glosa, baixar, protocolar, cancelar e importar o recibo.
- O domínio de códigos de glosa ficou com os 768 códigos do `dm_tipoGlosa`; o "4" vinha do `maxLength` do XSD e saiu.

## Produção
- 2026-12-09: migration `064_tiss_recursos` aplicada no Supabase de produção.
- Conferência depois:
  - RLS ligada em `tiss_appeals` e `tiss_appeal_items`, com uma política cada;
  - o `ligasystem_app` grava, e `anon` não lê;
  - nenhuma falha do pg_cron nos últimos 10 minutos;
  - os avisos de segurança do Supabase estão vazios.
