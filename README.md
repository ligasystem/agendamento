# LigaSystem — Agendamento Hospitalar Oncológico Integrado

Base de um sistema de agendamento oncológico multi-tenant, inspirado nas agendas do Philips Tasy:

- **Agendas:** Consultas (primeira, retorno, parecer, encaixe), Exames (PET-CT, TC, RM, US, mamografia, biópsia, laboratório), **Mapa Cirúrgico** (sala, RPA, equipe, OPME e leito/UTI pós-op) e **Central de Infusão** (poltrona ou leito, duração dinâmica por protocolo, validação farmacêutica).
- **Estoque integrado:** reserva de radiofármacos, contrastes, quimioterápicos, kits e OPME no agendamento. Baixa na realização e estorno no cancelamento ou na falta. Ledger imutável.
  Saldo por lote e validade com baixa FEFO; lote que vence antes do dia do atendimento não conta para aquele dia; cota diária por item
  (ex.: doses de FDG-18F do cíclotron), descarte com motivo e quadro de lotes a vencer. Ver ADR-059.
- **Financeiro integrado:** cobertura por convênio, plano e procedimento; guia e autorização; coparticipação; carteirinha vencida; pendência financeira; status do agendamento até o faturamento.
- **API para agente de IA no WhatsApp:** slots assinados, idempotência, controle de concorrência, mensagens prontas e webhooks assinados (outbox).
- **Multi-tenant** com Row-Level Security no PostgreSQL, licenças por módulo (`agendamento` e `whatsapp`) e auditoria append-only.

📐 Arquitetura, modelo de dados e fluxo transacional: [`docs/ARQUITETURA.md`](docs/ARQUITETURA.md)
🔌 Contrato das tools do agente: [`docs/openapi.yaml`](docs/openapi.yaml)
🧪 Payloads e roteiro de testes: [`docs/PAYLOADS.md`](docs/PAYLOADS.md)

## Ambientes publicados
| Plataforma | Alvo |
|---|---|
| GitHub | [`ligazap/agendamento`](https://github.com/ligazap/agendamento) |
| Supabase | projeto **LigaSystem** · ref `kurxfcibitxlwierplta` · sa-east-1 |

O mapeamento fica registrado no **second brain** (vault do Obsidian em [`second-brain/`](second-brain/), nota `Projetos/LigaSystem.md`).
Antes de qualquer push ou migration, rode `npm run verify:targets`: o script confere o remoto git e o ref do Supabase contra essa nota.
Setup do Supabase (papéis, senhas, pooler): `second-brain/Infra/Supabase - LigaSystem.md`.

## Stack
Node.js 22 + TypeScript + Express + `pg`, validação com Zod. PostgreSQL 16 com `btree_gist`, RLS, `EXCLUDE` constraints e funções SQL. A Web UI é em JavaScript puro, sem build.

## Como rodar

```bash
npm install
cp .env.example .env
```

```bash
sudo -u postgres psql -f db/roles.sql
```

```bash
npm run db:reset
```

```bash
npm start
```

Em outros terminais:

```bash
npm run worker
```

```bash
npm run mock:whatsapp
```

Abra http://localhost:3000 e entre com `ls_recesp01_demoRecepcao2026` (Recepção). As outras chaves estão em `docs/PAYLOADS.md`.

### Teste ponta a ponta

```bash
npm run e2e
```
O teste recria o banco e executa 123 verificações: o fluxo completo do bot, 6 conversas disputando o mesmo horário (exatamente 1 vence), esgotamento de radiofármaco, regras financeiras, infusão com validação farmacêutica, mapa cirúrgico com leito, encaixe, reagendamento, isolamento entre tenants, auditoria, entrega dos webhooks e as telas de gestão (centro cirúrgico, leitos, indicadores e relatórios CSV).

## Estrutura
```
db/roles.sql                      papéis do Postgres: ligasystem_owner, ligasystem_app (sem BYPASSRLS), ligasystem_worker
db/migrations/001_schema.sql      tabelas, enums, FKs compostas por tenant, EXCLUDE anti-overbooking
db/migrations/002_security.sql    RLS em todas as tabelas, grants, auth de API key, protocolo sequencial
db/migrations/003_scheduling_functions.sql  slot_conflicts() e free_bed()
db/migrations/011_radioterapia.sql   planos de radioterapia (frações ligadas aos agendamentos)
db/migrations/012_apac.sql        SUS APAC de oncologia e CNS de pacientes e profissionais
db/migrations/013_manutencao.sql  manutenção de equipamentos: planos de preventiva e ordens de serviço
db/migrations/014_laudos.sql      gestão de laudos: fila, prazo, achado crítico e entrega
db/migrations/015_glosas.sql      glosas de convênio e recursos
db/migrations/016_compras.sql     compras: fornecedores e pedidos com entrada no estoque
db/migrations/017_contas_pagar.sql contas a pagar: títulos do pedido recebido e avulsos
db/migrations/018_bpa.sql          SUS BPA: SIGTAP/instrumento, CBO e fechamento da competência
db/migrations/019_retorno_convenio.sql retorno de convênio: demonstrativos de pagamento por atendimento
db/migrations/020_cobertura_delete.sql cadastro de convênios: plano pode voltar a seguir a regra geral
db/seeds/001_demo.sql             2 tenants, agendas, procedimentos TUSS, protocolos QT, estoque, convênios
src/middleware/                   auth + RBAC, idempotência, mapeamento de erros
src/services/                     availability, appointments, inventory, financial, patients, waitlist, audit, outbox, gestao, radioterapia, bloqueios, apac, manutencao, laudos, glosas, compras
src/routes/api.ts                 /api/v1 (bot + backoffice)
src/worker.ts                     webhooks (retry/backoff, HMAC) + lembretes D-2/D-1
public/                           Web UI (index.html, app.js, style.css)
public/modules.js, hub.js, hub.css  menu radial Liga System (tela inicial)
scripts/                          db-reset, mock do WhatsApp, e2e
```

## Próximos passos sugeridos para produção
- **TISS por webservice** com as operadoras que oferecem (hoje a guia e a resposta vão pelo portal, em XML) e o **lote de faturamento** (`ENVIO_LOTE_GUIAS`).
- **FHIR de escrita** com o prontuário: prescrição oncológica eletrônica e resultados de exames. A leitura da agenda em FHIR R4 já existe.
- **Particionamento** de `audit_logs` e `webhook_outbox` por mês.

## Painel (Web UI)

Abra a URL da API no navegador e entre com uma chave de `recepcao`, `farmacia`, `faturamento` ou `admin`.

- **Liga System (tela inicial):** menu radial com os 10 macro-módulos de gestão hospitalar (Assistencial, SADT, Hotelaria,
  Apoio, Suprimentos, Faturamento, Financeiro, Controladoria, Gerencial e Atendimento). Passe o mouse para ver o resumo
  no centro, clique para abrir os submódulos e use a busca (sem acento) para achar qualquer função. Submódulos
  **integrados** abrem a tela certa, já filtrada (ex.: Quimioterapia → Agenda da central de infusão; UTI → Leitos de UTI; OPME → Estoque de OPME); os demais aparecem
  como **em breve**. No celular, o menu vira grade. Para incluir ou ligar um submódulo, edite só `public/modules.js`.
- **Pacientes:** busca por nome, CPF, telefone ou prontuário; cadastro completo (convênio, plano, carteirinha) e edição, ambos auditados.
- **Novo agendamento:** escolhe o paciente, busca horários já checando cobertura, carteirinha, estoque e preparo, e agenda. Encaixe usa o fuso do hospital.
  Jornada multidisciplinar: várias etapas (ex.: mastologia → nutrição → psico-oncologia) em sequência no mesmo dia ou em consulta
  conjunta, agendadas, reagendadas e canceladas juntas, tudo ou nada. Ver ADR-060.
- **Agenda do dia**, estoque, financeiro, fila de espera, auditoria e webhooks (admin).
- **Centro cirúrgico:** mapa do dia por sala, com equipe (cirurgião primeiro), anestesia, lateralidade, OPME, RPA e leito
  pós-operatório. A recepção faz check-in (paciente em sala), envia à RPA e marca como realizado.
- **Radioterapia:** plano de tratamento (CID, região alvo, técnica, dose total e frações). As frações entram na agenda
  do acelerador linear em dias úteis, no horário preferido ou no livre mais próximo; dia bloqueado passa para o próximo.
  Só a 1ª fração gera mensagem e lembretes no WhatsApp; o cronograma sai impresso para o paciente. Falta ou cancelamento
  avulso se repõe no fim do plano ("Repor frações"); suspender cancela as futuras. Ver ADR-010.
- **Bloqueios:** feriados nacionais do ano (com Paixão de Cristo e os pontos facultativos de Carnaval e Corpus Christi
  calculados pela Páscoa) e bloqueios de sala, equipamento ou profissional, por dias inteiros ou faixa de horário.
  Valem para a busca de horários, o WhatsApp (bot e LigaZap), o encaixe e a radioterapia. Agendamentos já marcados no
  período não são cancelados: a tela lista quem precisa ser remarcado. Remover não apaga: o bloqueio deixa de valer
  e o histórico fica na auditoria.
- **Laudos:** fila dos exames realizados com prazo em dias úteis por modalidade (atrasados em destaque), início do laudo
  com o médico laudador, liberação e entrega ao paciente (retirada, WhatsApp, e-mail…). Achado crítico exige registrar
  a quem foi comunicado e não gera aviso automático ao paciente; sem ele, a liberação gera `report.ready` com a mensagem
  para o WhatsApp. O texto do laudo fica no RIS/PACS. Ver ADR-013.
- **Manutenção:** situação de cada equipamento (operando, parado, parada programada), ordens de serviço e planos de
  preventiva/calibração com vencimento. OS com parada tira o equipamento da agenda; prorrogar estende, concluir devolve
  o restante e cancelar devolve tudo. Concluir a OS de um plano renova a preventiva. Ver ADR-012.
- **Compras:** sugestão pelo estoque mínimo (repor até 2× o mínimo, descontando o já pedido), pedido da farmácia,
  aprovação do admin com fornecedor e preços, envio com previsão e recebimento parcial ou total com nota fiscal, lote e
  validade, que dá entrada no estoque pelo ledger. Cadastro de fornecedores com CNPJ validado. Ver ADR-015.
- **Contas a pagar:** o financeiro (papel faturamento) lança o título do pedido de compra recebido, pelo valor
  efetivamente recebido, à vista ou parcelado, e também contas avulsas (luz, serviços, impostos). Pagamento com data,
  valor pago (juros/desconto), forma e comprovante; cancelamento só pelo admin. Painel com vencido, a vencer em 7 dias e
  pago no mês. Ver ADR-016.
- **Honorários médicos:** regra por profissional, com procedimento e convênio opcionais e vigência.
  - Tipos de regra: % do valor previsto (produção), valor fixo por atendimento ou % do que o hospital recebeu, já sem a glosa.
  - A apuração do mês lança um título por profissional em contas a pagar, com o extrato por atendimento e a planilha.
  - O que é pago pelo recebido entra só pela diferença, e o estorno vira desconto. Cancelamento só pelo admin. Ver ADR-080.
- **Comissões:** para funcionários (recepção, comercial) e parceiros não médicos (empresas, corretoras), sobre atendimentos particulares pagos. Médico não recebe por encaminhar paciente (Código de Ética Médica).
  - Regra por comissionado, com procedimento opcional e vigência: % do recebido (até 50%) ou valor fixo por venda paga.
  - A recepção atribui o atendimento a quem vendeu ou indicou. O bot do WhatsApp atribui pelo código de indicação do parceiro.
  - A apuração do mês paga a diferença do recebido (o estorno vira desconto). O parceiro recebe por um título em contas a pagar; a comissão do funcionário sai num extrato para a folha (encargos da CLT). Ver ADR-093.
- **Retenções na fonte:** a nota de serviço PJ entra pelo bruto, com IRRF, PIS/COFINS/CSLL, INSS e ISS retidos, e o título sai pelo líquido.
  - IRRF e CSRF de até R$ 10 são dispensados.
  - "Gerar guias" lança um título de impostos por tributo e competência: IRRF e CSRF pelo mês do pagamento, INSS e ISS pelo mês da emissão.
  - Relatório e planilha com o CNPJ do fornecedor, e a contabilidade com o "retido a recolher". Ver ADR-081.
- **Recebíveis de cartão:** a maquininha tem taxa e prazo do débito, do crédito à vista e do parcelado.
  - A venda no cartão (caixa ou Financeiro) gera um recebível por parcela, pelo líquido e com a data prevista.
  - O crédito da adquirente no extrato concilia os recebíveis, e o estorno da venda cancela os que estão previstos.
  - O fluxo de caixa usa o líquido na data do crédito. A contabilidade usa "Cartões a receber" e "Taxas de cartão". Ver ADR-082.
- **Antecipação de cartão:** o financeiro antecipa os recebíveis previstos de uma maquininha até uma data, ou escolhe quais.
  - O desconto vem em reais ou pela taxa ao mês (pro rata dia), com simulação antes de confirmar.
  - O crédito único concilia no extrato e liquida todos os recebíveis da antecipação. Antes do crédito, dá para cancelar.
  - O desconto vai para "Antecipação de recebíveis de cartão" (despesa financeira). Ver ADR-083.
- **Vendas da adquirente:** o financeiro importa o relatório de vendas da maquininha (CSV de qualquer adquirente; colunas reconhecidas pelo título).
  - Cada venda é conferida com as do sistema (NSU/autorização, ou data, valor e parcelas): conferida, taxa divergente, divergente (valor, modalidade, parcelas) ou só na maquininha; e as vendas só no sistema.
  - Mostra a taxa cobrada a mais. A divergência pode ser resolvida com observação; a importação pode ser desfeita. Reimportar não duplica. Ver ADR-092.
- **DMED:** o arquivo da Declaração de Serviços Médicos e de Saúde para importar no PGD Dmed da Receita.
  - Entra o que cada pessoa física pagou de atendimento particular no ano, pela data do pagamento. Estornos saem; convênio e SUS não entram.
  - Quem paga é o responsável financeiro do paciente (pais de menor, cônjuge) ou, sem ele, o próprio paciente. O CPF do responsável fica cifrado como o do paciente.
  - A prévia aponta as pendências (sem CPF do pagador; beneficiário sem CPF e sem nascimento) e o arquivo só sai sem elas. Ver ADR-084.
- **Cobrança de particulares:** carteira de quem deve atendimento particular já realizado, por idade da dívida (até 30, 31–60, 61–90, mais de 90 dias).
  - Contatos de cobrança com resultado e promessa de pagamento (em dia ou quebrada); recepção e faturamento registram.
  - Lembrete pelo WhatsApp (evento `billing.reminder` para o LigaZap), só com valor e datas, no máximo um a cada 3 dias; a régua envia de uma vez, com simulação.
  - Desconto negociado no atendimento pendente (faturamento até 30%; acima, o admin), com motivo. Ver ADR-085.
- **LGPD:** pedidos do titular (confirmação, acesso, correção, eliminação, portabilidade, revogação, oposição…) com protocolo e prazo de 15 dias.
  - A recepção registra e confere a identidade (titular, responsável legal ou procurador); o encarregado (admin) responde, e negar exige o fundamento.
  - Eliminação mostra a guarda obrigatória do prontuário (20 anos desde o último registro, Lei 13.787/2018); o sistema não apaga dados clínicos.
  - Consentimentos por finalidade não essencial; a oposição ao WhatsApp não essencial tira o paciente dos lembretes de cobrança.
  - Relatório do titular (JSON) com cadastro, atendimentos, compartilhamentos e histórico de acesso e alteração. Ver ADR-086.
- **NFS-e:** controle das notas fiscais de serviço emitidas no Emissor Nacional (gratuito, sem certificado digital aqui).
  - DPS com série e número próprios: particular (uma por conta paga, em nome do responsável financeiro ou do paciente) e convênio (uma por operadora no período, com as guias).
  - ISS pela alíquota configurada, ISS retido, IRRF e CSRF do convênio; a tela "Emitir" mostra os campos prontos para copiar, e o faturamento registra o número e a chave da nota.
  - Cancelamento (nota emitida só pelo admin), estorno de recebimento bloqueado com nota emitida, painel do mês e livro em CSV para o contador. Ver ADR-087.
- **Escala de plantão:** setores, turnos (início, duração e valor) e cobertura mínima por categoria profissional; o admin escala vários dias de uma vez, com prévia.
  - Recusa plantão sobreposto (em qualquer setor), repetido ou que faça mais de 24 h contínuas; descanso menor que 11 h só avisa.
  - Troca e permuta com quem pediu e o motivo; confirmação depois do início (realizado ou falta); painel de quem está de plantão agora, furos de cobertura e horas por profissional.
  - Fechamento do mês pelo faturamento: os plantões realizados com valor viram título em contas a pagar, como os honorários. Ver ADR-088.
- **Teleconsulta:** a recepção transforma uma consulta agendada em teleconsulta pelo protocolo (Jitsi gratuito; o hospital pode usar o próprio servidor).
  - O paciente recebe pelo WhatsApp um link pessoal (só o hash fica no banco), lê e aceita o termo da Resolução CFM 2.314/2022 (versão, hash do texto, nome, IP e navegador) e entra na sala, que abre 30 min antes.
  - O médico entra pela aba (a consulta passa a em atendimento) e encerra: realizada (exige o aceite e dá baixa na consulta) ou não realizada. Avisa quando não há consulta presencial com o profissional em 180 dias. Ver ADR-089.
- **Portal do paciente:** sem senha, por link pessoal (7 dias, só o hash no banco) gerado pela recepção ou pelo agente do WhatsApp; abre depois de conferir a data de nascimento (5 erros bloqueiam) e mantém uma sessão de 30 min em cookie HttpOnly.
  - O paciente vê os próximos agendamentos com o preparo, confirma presença ou cancela (mesmo prazo do WhatsApp), acompanha laudos e atendimentos de 12 meses e o que está em aberto (particular).
  - Privacidade: registra as preferências de consentimento e abre pedidos LGPD (o encarregado confere a identidade). Páginas sem script, ações com token anti-CSRF; a recepção acompanha acessos e revoga. Ver ADR-090.
  - Autoagendamento: o paciente marca consulta ou exame liberado ao bot num horário livre, com as mesmas regras do WhatsApp (antecedência, cobertura do convênio, carteirinha, pendência, estoque). Até 3 marcações futuras pelo portal (`portal_max_agendamentos`), sem repetir procedimento já marcado; sem vaga, entra na fila de espera. Ver ADR-095.
- **Assinatura eletrônica:** modelos de documento por hospital (TCLE e contrato particular prontos para adaptar; campos como `{{paciente.nome}}` e `{{procedimento}}`; editar o texto sobe a versão).
  - A recepção gera o documento para um paciente (e um agendamento, quando o modelo pede): o texto é preenchido e congelado com SHA-256, e o link pessoal vai pelo WhatsApp ou abre num tablet.
  - O paciente confere a data de nascimento, lê, digita o nome, diz se é o titular ou o responsável legal e assina (ou recusa com motivo); também pelo portal. Ficam data, IP, navegador e o hash da assinatura (assinatura eletrônica simples, Lei 14.063/2020); documento fechado não muda (gatilho). Comprovante em HTML. Ver ADR-091.
- **Orçamento particular:** a recepção monta a proposta (`ORC-AAAA-NNNNNN`) com procedimentos (preço particular do cadastro ou outro), itens livres (material, diária), desconto com motivo (acima de 20% só o admin), validade e condições.
  - O paciente recebe o link pelo WhatsApp, confere a data de nascimento e aceita (nome, data, IP, navegador e hash) ou recusa. O orçamento não muda depois de criado (gatilho).
  - Aceito, cada procedimento é vinculado ao agendamento e a conta particular passa a ser a parte do orçamento (desconto e itens livres rateados). Resumo com a conversão do mês. Ver ADR-094.
- **Atestado e declaração de comparecimento:** a recepção emite a partir do atendimento em andamento ou realizado. O atestado (`ATE-AAAA-NNNNNN`) sai com o médico e o CRM do atendimento, que assina e carimba, com os dias por extenso e o CID só com a autorização do paciente, até 7 dias depois. A declaração (`DEC-AAAA-NNNNNN`) traz o período da chegada ao término, para o paciente ou o acompanhante, sem citar o procedimento.
  - O texto é congelado (hash e gatilho); cancelar exige motivo. Cada documento tem um código de verificação: a empresa confere em `/verificar` (nome abreviado, sem CID). O paciente vê os seus no portal. Ver ADR-096.
- **Receituário ambulatorial:** a recepção emite a receita (`REC-AAAA-NNNNNN`) do atendimento, no dia ou no seguinte, em nome do médico do atendimento (nome e CRM), que assina à mão.
  - Tipos: simples (1 via); controle especial, listas C1/C5 da Portaria 344/98 (2 vias, 30 dias, até 60 dias de tratamento, endereços do hospital e do paciente, comprador e fornecedor); antimicrobiano, RDC 471/2021 (2 vias, 10 dias, campo da dispensação). Notificação A e B ficam no talão da Vigilância Sanitária.
  - Texto congelado (hash e gatilho), cancelamento com motivo, código de verificação em `/verificar` (a farmácia vê os itens e as quantidades) e as receitas no portal. Ver ADR-097.
- **Retorno programado:** a recepção registra, no atendimento, o retorno combinado: dias ou data, tolerância, a consulta de retorno da especialidade e o mesmo profissional por padrão.
  - A situação vem da agenda: o agendamento do mesmo procedimento cumpre o retorno, e se for cancelado ou o paciente faltar, o retorno volta para a lista. Situações: pendente, atrasado, agendado e realizado.
  - O paciente recebe pelo WhatsApp um aviso antes da data e outro (busca ativa) quando atrasa, só das 8h às 20h (`follow_up.due`, pelo pg_cron). No portal, ele marca o retorno pelo link. Ver ADR-098.
- **Painel de chamada:** senha do dia na chegada (`N012`; `P013` para o atendimento prioritário: Lei 10.048/2000 e Estatuto da Pessoa Idosa, com os 80+ antes dos demais idosos).
  - A sala chama o próximo pela prioridade e depois pelo horário marcado; dá para rechamar, marcar quem não apareceu e iniciar o atendimento junto com o agendamento.
  - A TV da recepção abre `/painel/<token>` sem login e sem script: mostra a senha e a sala, com o nome abreviado opcional, e se atualiza sozinha.
  - A tela mede a espera, e no portal o paciente vê a senha. Ver ADR-099.
- **Chegada por QR code:** a TV do painel (se o admin ligar) mostra um QR e um código de 6 letras que mudam a cada 5 minutos; o paciente lê com o celular e pega a senha pelo portal.
  - Vale para os agendamentos de hoje, de 2 h antes do horário até o fim; sem sessão, o código fica guardado e volta depois do link do WhatsApp.
  - Prioridade pelo portal só pela idade; os outros motivos a recepção marca na senha. Ver ADR-104.
- **Diário de sintomas:** depois da quimio, o paciente registra pelo portal (ou a equipe, por telefone) sintomas em 4 graus e a temperatura.
  - Regras fixas marcam o alarme: urgente (ex.: febre ≥ 37,8 °C até 21 dias após a quimio, suspeita de neutropenia febril), ligar em até 1 h; moderado, em até 24 h.
  - A aba Sintomas mostra a fila com prazo; a equipe registra a conduta. O portal avisa o paciente e mostra se a equipe já ligou. Ver ADR-105.
- **Busca ativa de faltosos:** a aba Faltosos lista as faltas dos últimos 60 dias, com quimio, radioterapia e primeira consulta em prioridade (contato em até 1 dia; as demais, em 3).
  - A recepção registra as tentativas e o desfecho ("sem contato" só depois de 3 tentativas); a falta sai da fila sozinha quando o paciente remarca o mesmo procedimento.
  - No portal, a falta recente aparece com o link de remarcar. Ver ADR-106.
- **Questionário pré-consulta:** o paciente responde pelo portal, nos 30 dias antes do agendamento, o motivo da consulta, os remédios, as alergias, as doenças e os hábitos; sem portal, a recepção responde com ele.
  - A lista do dia confere com o prontuário e alerta: alergia informada que não está registrada, "não sei" ou "não tenho" com alergia no prontuário.
  - Na revisão (recepção ou farmácia), as alergias novas vão ao prontuário com categoria e gravidade, ou fica registrado que o paciente nega alergias; revisado, o questionário trava. Ver ADR-100.
- **Encaminhamento:** a recepção emite a guia (`ENC-AAAA-NNNNNN`) do atendimento, no dia ou no seguinte, em nome do médico do atendimento, com prioridade, motivo, resumo e CID opcionais, e um quadro de contrarreferência.
  - Interno (especialidade do hospital): a consulta da especialidade marcada depois da emissão cumpre o encaminhamento, com prazo para agendar pela prioridade (urgente 2 dias, prioritário 15, eletivo 60); passou, fica atrasado.
  - Externo: a recepção registra a contrarreferência quando o paciente traz a resposta. Conferência em `/verificar` sem motivo e sem CID; o paciente vê, imprime e marca pelo portal. Ver ADR-101.
- **Pedido de exames:** a recepção emite a solicitação (`PEX-AAAA-NNNNNN`) do atendimento, no dia ou no seguinte, em nome do médico, com a indicação clínica, o CID opcional e a marca de urgente.
  - Exames do hospital (do cadastro, com o preparo na guia) e de fora; o agendamento do exame a partir da emissão cumpre o item, e o pedido fica pendente, agendado, realizado ou só de fora.
  - Texto congelado, cancelamento com motivo, conferência em `/verificar` com os exames (sem indicação nem CID) e o portal com a guia e o link para marcar. Ver ADR-102.
- **Relatório médico:** a recepção emite o relatório (`REL-AAAA-NNNNNN`) do atendimento, até 30 dias depois, em nome do médico, para perícia/INSS, escola, trabalho ou outro destinatário.
  - Quadro clínico, tratamento e conclusão; o CID só com a autorização expressa do paciente. Um válido por atendimento e finalidade.
  - Texto congelado, cancelamento com motivo, conferência em `/verificar` com a finalidade e o médico (sem texto nem CID) e o portal. Ver ADR-103.
- **Glosas:** o faturamento registra a glosa do demonstrativo (total ou parcial) num atendimento faturado de convênio,
  recorre dentro do prazo (30 dias por padrão) e registra a decisão da operadora (revertida, mantida ou parcial) ou
  aceita a glosa. Painel com glosado, recuperado, perdido e em disputa por convênio e categoria. Ver ADR-014.
- **Convênios:** cadastro de convênios e do SUS pelo painel (faturamento/admin), com planos e a tabela de cobertura por
  procedimento: coberto, autorização e prazo, valor negociado e coparticipação. A regra geral vale para todos os planos;
  o plano pode ter regra própria e voltar a seguir a geral. Desativar recusa novos agendamentos. Ver ADR-019.
  - **Reajuste com vigência:** o aditivo (número, data de início, reajuste geral e/ou preço por procedimento) grava o preço novo a partir da vigência.
    - Cada atendimento usa o preço vigente na data dele.
    - Contas ainda não faturadas são atualizadas. As faturadas com o preço antigo aparecem com a diferença, para cobrança complementar.
    - Aditivo com vigência futura pode ser cancelado. A auditoria de contas compara com o preço vigente.
    - O simulador de reajuste registra o cenário como aditivo. Ver ADR-076.
  - **Cobrança complementar:** a conta faturada e em lote com o preço de antes do aditivo ganha o complemento (preço vigente − cobrado).
    - O valor da conta sobe para o preço novo, então saldo a receber, painel e margem já contam com ele.
    - A diferença vai à operadora numa guia própria, no lote TISS complementar, citando a guia original.
    - O demonstrativo soma as duas guias da conta. Ver ADR-077.
- **Retorno de convênio:** o faturamento registra o demonstrativo de pagamento da operadora (número, data e crédito)
  com o valor pago em cada atendimento; o que veio a menos pode virar glosa na hora. Saldo a receber = faturado − pago −
  glosa não recuperada, por convênio e por idade (até 30, 31–60, 61–90, mais de 90 dias). Estorno só pelo admin. Ver ADR-018.
- **Fluxo de caixa:** entradas e saídas realizadas (crédito de convênio, particular pago, contas pagas) e previstas
  (contas em aberto pelo vencimento, convênio pelo prazo que ele leva para pagar), saldo acumulado dia a dia e o que está
  atrasado à parte. Só leitura, sem migration. Ver ADR-020.
  - Saldo inicial: o das contas bancárias no início do período (abertura + extrato), ou o digitado.
  - Prazo de cada convênio: mediana do faturamento ao crédito nos últimos 12 meses. Quando o repasse está conciliado,
    vale a data em que o crédito caiu no banco; a média aparece ao lado. Ver ADR-073.
- **Auditoria de contas:** conferência das contas de convênio realizadas antes do envio. Verificações automáticas
  (autorização, guia, validade, carteirinha, profissional, validação farmacêutica, laudo, cobertura e valor), aprovação
  (com ressalva se houver erro) ou pendência, correção de guia/senha na tela (senha tardia fatura a conta), conta alterada
  volta a revisar e taxa de glosa das aprovadas × não auditadas. Ver ADR-021.
- **Segurança do paciente:** qualquer pessoa da equipe notifica incidentes e eventos adversos (quase erro, sem dano, com
  dano e gravidade), sem ver quem notificou. O admin (núcleo de segurança) analisa a causa e os fatores, monta o plano de
  ação, registra o protocolo do Notivisa (prazo de 72 h no óbito e 15º dia útil do mês seguinte nos demais) e conclui. Ver ADR-022.
- **Higienização:** a alta de um leito ocupado abre a limpeza terminal e o leito fica "em higienização", sem aceitar
  internação, até ela ser concluída com o checklist (com desinfecção quando há isolamento). Concorrente diária dos leitos
  ocupados, limpeza de salas por pedido, fila priorizada pela próxima reserva e tempo médio de liberação. Ver ADR-023.
- **CME:** kits e caixas com etiqueta, cargas de esterilização (vapor, peróxido ou óxido de etileno) com indicador químico
  e biológico e validade por método. Kit só vai ao paciente esterilizado e dentro da validade; o uso liga o kit à carga e ao
  atendimento. Biológico positivo recolhe a carga, devolve os kits guardados ao reprocessamento e abre uma notificação de
  segurança para cada paciente exposto. Ver ADR-024.
- **Anatomia patológica:** biópsias, peças, punções e imuno-histoquímica da coleta (com etiqueta AP e tempo até o formol)
  ao laboratório, ao laudo (malignidade, CID-10, CID-O) e à comunicação ao médico. Controla o prazo de 30 dias até o laudo
  (Lei 13.896/2019) e o de 60 dias do diagnóstico ao início do tratamento (Lei 12.732/2012), reconhecendo sozinho a primeira
  quimioterapia, cirurgia ou radioterapia realizada. Ver ADR-025.
- **Agência transfusional:** bolsas recebidas do hemocentro (ABO/Rh, irradiada, filtrada, validade), solicitação com tipagem
  do paciente (divergência com a anterior é recusada), reserva com compatibilidade ABO/Rh e prova cruzada conferidas,
  conferência do número da bolsa à beira do leito e reação transfusional virando notificação na Segurança do paciente. Ver ADR-026.
- **Pronto-atendimento:** chegada (com cadastro de urgência), classificação de risco por cor com tempo-alvo até o médico e
  elevação automática da cor: febre com quimioterapia nos últimos 30 dias (neutropenia febril) e qSOFA ≥ 2 (sepse) viram laranja
  com antibiótico em até 60 min da chegada. Fila por prioridade, atendimento, observação, desfecho e indicadores de tempo. Ver ADR-027.
- **Prescrição de quimioterapia:** drogas por protocolo (mg/m², mg/kg, mg, AUC) com dose máxima e limite cumulativo; cálculo por
  Mosteller, Cockcroft-Gault e Calvert, redução por droga, alertas e dose cumulativa; dupla checagem, em que a farmácia valida ou devolve
  e isso libera a validação farmacêutica da infusão. Ver ADR-028.
- **Enfermagem (central de infusão):** sinais vitais pré, durante e pós com alertas (inclusive peso diferente do da prescrição); cada droga
  só começa com a prescrição validada, os sinais pré, a checagem à beira do leito, a dose do rótulo igual à prescrita e a dupla conferência;
  reações e extravasamento com grau CTCAE, e grau ≥ 3 vira notificação de segurança do paciente. Ver ADR-029.
- **Laboratório:** catálogo de analitos com referência e valores críticos (catálogo padrão para revisar), pedido, coleta, resultados
  sinalizados, valor crítico comunicado com leitura de volta e liberação por outra pessoa; o hemograma e a creatinina liberados em 7 dias
  entram no cálculo e nos alertas da prescrição de quimioterapia. Ver ADR-030.
- **CCIH:** pedido de antimicrobiano com decisão da CCIH (quem registra não decide), revisão obrigatória no 3º dia e alertas de
  cultura, profilaxia longa e duração; IRAS por sítio e dispositivo com germe multirresistente, que abre precaução de contato; precauções
  de isolamento visíveis na central de infusão, encerradas só pela CCIH. Ver ADR-031.
- **Imunização:** catálogo de vacinas (catálogo padrão para revisar), lotes com validade e estoque, aplicação que respeita o
  número de doses e o intervalo mínimo; vacina de vírus vivo bloqueada em paciente em quimioterapia, salvo liberação médica justificada,
  e aviso na prescrição de quimioterapia; carteira de vacinação e rede de frio de 2 a 8 °C com conduta obrigatória. Ver ADR-032.
- **Nutrição:** avaliação pelo nutricionista com IMC, perda de peso, triagem NRS 2002 calculada e critério de caquexia, metas de
  energia e proteína com alerta fora das faixas da ESPEN e reavaliação programada; prescrição dietética oral ou enteral (uma ativa por
  paciente) com cobertura das metas; a prescrição de quimioterapia avisa risco nutricional e peso diferente da avaliação. Ver ADR-033.
- **Prontuário eletrônico:** alergias com gravidade (ou "nega alergias" registrado), lista de problemas por CID-10 e evoluções
  SOAP assinadas que o banco não deixa alterar (correção por adendo); resumo do paciente e linha do tempo de todos os módulos; a alergia
  ativa aparece na central de infusão e como primeiro alerta da prescrição de quimioterapia. Ver ADR-034.
- **SOS / emergência interna:** códigos azul, amarelo (com os critérios que dispararam) e não clínicos; chegada e líder do time,
  cronologia que aceita lançamento posterior com o horário real, metas da AHA no código azul (choque em até 2 min, adrenalina em até
  5 min), ritmo inicial e debriefing obrigatórios; checagem diária do carrinho de emergência. Ver ADR-035.
- **Custos por absorção:** centros de custo produtivos, de apoio e administrativos (catálogo padrão para o administrador revisar),
  rateio percentual de cada conta a pagar, materiais baixados ao custo médio das compras recebidas e atribuídos pela sala do
  atendimento, absorção direta do apoio pelos atendimentos realizados; custo e resultado por centro e custo estimado por procedimento
  com margem sobre o preço particular, e pendências (contas sem rateio, itens sem preço). Ver ADR-036.
- **Orçamento:** orçamento anual por centro de custo (base zero ou realizado do ano anterior com reajuste), despesa e receita
  previstas mês a mês, aprovação pelo administrador e reabertura com motivo auditado; planejado x realizado acumulado até o mês,
  com destaque para despesa acima de 110% e receita abaixo de 90%. Ver ADR-037.
- **Patrimônio:** tombamento com plaqueta, vida útil padrão por categoria (taxas da Receita Federal) e vínculo com o equipamento da
  agenda; depreciação linear mensal lançada no custo do centro do bem; transferência e baixa (venda, doação, sucata, perda, furto) com
  histórico e resultado; inventário físico por plaqueta com faltantes, bens em outra sala e em mau estado. Ver ADR-038.
- **Controle bancário:** contas com saldo de abertura, extrato importado em OFX ou CSV sem duplicar (FITID ou hash), lançamento
  manual; conciliação com contas pagas, repasses de convênio, particulares ou ajustes (tarifa, rendimento, transferência...), com
  sugestões por valor e data, conciliação automática só dos pares únicos e desfazer com motivo; pendências do que não apareceu no
  banco. Ver ADR-039.
  - **Repasse agrupado e líquido de impostos:** um crédito pode pagar vários demonstrativos do mesmo convênio e chegar líquido das retenções na fonte (IR, PIS/COFINS/CSLL, ISS).
    - A sugestão mostra os demonstrativos que somam o crédito, ou a diferença a explicar como retenção. As retenções ficam registradas no lançamento.
    - Demonstrativo conciliado não pode ser estornado sem desfazer a conciliação. Ver ADR-069.
- **Visitas:** portaria pelo prontuário do paciente com atendimento do dia ou leito ocupado; crachá, entrada e saída; limites de
  1 acompanhante e 2 visitantes, mesma pessoa não entra duas vezes; orientação obrigatória em paciente com precaução da CCIH e só
  acompanhante na protetora; regras de idade; visitas suspensas e pessoa impedida pelo documento. Ver ADR-040.
- **SAC / Ouvidoria:** manifestações com protocolo (reclamação, elogio, sugestão, solicitação, denúncia, informação),
  identificadas ou anônimas, prazo em dias úteis (10, ou 5 na prioridade alta e na denúncia); encaminhamento à área, parecer
  obrigatório em reclamação e denúncia, resposta, encerramento com avaliação e reabertura em até 30 dias; pesquisa de
  satisfação por atendimento com NPS, e o detrator vira reclamação com um clique. Ver ADR-041.
- **Tesouraria (caixa da recepção):** turnos por guichê e operador com troco inicial; recebimento do atendimento particular em
  dinheiro (com troco), PIX ou cartão — o pagamento pelo Financeiro também entra no turno aberto; sangria e suprimento; estorno
  com motivo; fechamento cego com justificativa da diferença e conferência por outra pessoa; painel do dia com os pagamentos
  fora do caixa. Ver ADR-042.
- **SAME (arquivo de prontuários físicos):** volumes numerados por paciente com local no arquivo; pedido → entrega → devolução
  com prazo em dias úteis pela finalidade (jurídico e pesquisa só com autorização do admin), um pedido aberto por volume;
  atrasos por setor, extravio e localização; separação dos volumes da agenda do dia com pedido em lote. Ver ADR-043.
- **Rouparia:** enxoval por local (central, setores, roupa suja, lavanderia) somando os movimentos; cota por setor com
  distribuição sugerida; coleta; remessa à lavanderia pesada em kg, retorno com relave e condenadas, encerramento com
  extravio; baixas com motivo; giro do enxoval e índice de perda. Ver ADR-044.
- **Planejamento estratégico:** planos de ação com origem (planejamento, auditoria, acreditação, ouvidoria, segurança do
  paciente, indicador), responsável e período; ações 5W2H dentro do período; andamento, conclusão com evidência e custo real,
  reprogramação com motivo guardando o prazo original; painel de atrasos, % no prazo e custo. Ver ADR-045.
- **BSC (Balanced Scorecard):** objetivos nas 4 perspectivas e indicadores com fórmula, fonte, sentido, periodicidade,
  meta e tolerância; medição por período guardando a meta da época; farol verde/amarelo/vermelho com análise crítica
  obrigatória no vermelho; correção e troca de meta só pelo admin, com motivo; alertas de medição pendente e de vermelho
  sem plano de ação (vínculo com o Planejamento). Ver ADR-046.
- **Licitações e contratos:** processo (cotação prévia, pregão, concorrência, dispensa e inexigibilidade com justificativa)
  com itens e preço estimado; propostas até o prazo; homologação pelo menor preço por item (3 propostas na cotação ou
  justificativa); contrato do vencedor com gestor e fiscal; aditivos de prazo, acréscimo e supressão até 25%; execução com
  nota fiscal que lança o título em contas a pagar; alertas de vencimento e saldo. Ver ADR-047.
- **Projetos de investimento:** fluxo de caixa por ano com VPL à TMA, TIR, payback simples e descontado e índice de
  lucratividade; aprovação pelo admin (VPL negativo exige justificativa), desembolsos até o valor aprovado (opcionalmente
  ligados a um contrato), revisão do valor com motivo e conclusão com pós-avaliação contra o aprovado original. Ver ADR-048.
- **Check-up:** pacotes de exames com consulta de devolutiva, preço fechado rateado entre os itens pelo preço
  particular e validade; pedido por paciente, vínculo de cada agendamento (devolutiva só depois do último exame),
  dispensa de exame com motivo, etapas e painel de vencidos e receita por pacote. Ver ADR-049.
- **Home Care:** admissão com elegibilidade (cuidador, domicílio, termo), complexidade e plano de visitas por
  categoria; agenda da semana gerada pelo plano, registro das visitas com evolução e intercorrência, suspensão por
  internação e alta; insumos enviados ao domicílio saem do estoque e as devoluções voltam; aderência ao plano em 28 dias. Ver ADR-050.
- **Hemodiálise:** programa com prescrição, escala por turno, acesso vascular e sorologia de 90 dias; máquinas comuns
  e dedicadas HBV, sessão só em máquina livre e desinfetada, meta e taxa de UF, intercorrências, faltas, exames mensais
  com URR e Kt/V de Daugirdas e painel de adequação. Ver ADR-051.
- **Transplantes:** lista de espera com RGCT, PRA e soro de 90 dias, ofertas da central com compatibilidade ABO e prova
  cruzada (aceite pela equipe médica, recusa com motivo), transplante de doador falecido ou vivo com isquemia fria,
  seguimento com função tardia do enxerto e painel. Ver ADR-052.
- **Conforto e Dietas:** cardápio por refeição e consistência, mapa de dietas a partir dos leitos ocupados e da prescrição
  da Nutrição (restrições, suplemento e alergias alimentares), jejum que suspende as refeições, refeição de acompanhante
  por direito legal ou autorização, entrega e aceitação, pedidos de conforto com prazo e painel. Ver ADR-053.
- **SUS AIH:** laudo com CNS, SIGTAP hospitalar, CID e caráter (urgência em até 72 h), AIH autorizada pelo gestor,
  internação e alta com motivo de saída do SIH, mudança de procedimento autorizada, longa permanência justificada e UTI,
  lote por competência no prazo de apresentação com CSV, retorno do SIH e reapresentação. Ver ADR-054.
- **Contabilidade:** plano de contas hospitalar (sintéticas, analíticas, natureza e redutoras), lançamentos em partidas
  dobradas com estorno por lançamento inverso, integração por competência com contas a pagar, receitas particulares,
  convênios e depreciação (sem duplicar, com estorno do cancelado), fechamento e reabertura com motivo, balancete, razão,
  DRE e balanço patrimonial. Ver ADR-055.
  - O botão "Baixar planilha" exporta a visão aberta para o contador: diário da competência (uma linha por partida), balancete,
    razão da conta, DRE e balanço. O formato é o mesmo das outras planilhas, e cada exportação fica na auditoria. Ver ADR-072.
  - **Banco × contabilidade:** a visão compara o saldo do extrato (todas as contas bancárias) com o da conta contábil de Bancos no fim da competência.
    - Lista o que explica a diferença do mês: extrato não conciliado, tarifa ou rendimento sem lançamento, particular recebido no banco, fato ainda não integrado ou lançado em outro mês, lançamento manual sem extrato.
    - Os itens somam exatamente a diferença do mês, e há planilha. Ver ADR-078.
  - **Pacote do contador (ZIP):** um download por competência com diário, balancete, DRE, balanço, retenções e banco × contabilidade.
    - O LEIAME diz a situação da competência e confere o balancete e o banco.
    - Avisa se há fato a integrar ou se a competência não está fechada.
    - ZIP sem dependência nova. Ver ADR-079.
  - **Retenções na fonte dos convênios:** a retenção informada ao conciliar o repasse líquido no banco entra na integração (D tributos retidos na fonte a compensar, C bancos).
    - Desfazer ou refazer a conciliação gera o estorno.
    - O relatório "Retenções na fonte" mostra, por competência e convênio, IR, PIS/COFINS/CSLL, ISS, bruto e líquido, para conferir com o informe de rendimentos.
    - "Completar plano padrão" acrescenta as contas novas a um plano já carregado. Ver ADR-070.
- **SUS APAC:** APAC de quimioterapia e radioterapia, do pedido à autorização do gestor (número e validade de até 3
  competências) e ao encerramento. A produção de cada competência são as sessões realizadas dentro da validade; a lista
  avisa APAC parada no gestor ou perto de vencer. O faturamento exporta um CSV por competência para lançar no SIA
  (o arquivo oficial do DATASUS não é gerado aqui). Exige o CNS do paciente. Ver ADR-011.
- **SUS BPA:** produção ambulatorial do SUS (consultas e exames realizados com o SUS como pagador) por competência,
  em BPA-C (por SIGTAP, CBO e idade) e BPA-I (por atendimento, com CNS). Sessões cobertas por APAC ficam fora. Pendências
  de cadastro (SIGTAP, CBO, CNS, nascimento) são corrigidas na própria aba e impedem o fechamento. O fechamento guarda o
  retrato apresentado e aponta o que mudou depois; só o admin reabre. CSV de BPA-C e BPA-I. Ver ADR-017.
- **Leitos:** mapa do dia por unidade (livre, reservado, ocupado), com filtro por tipo (enfermaria, apartamento, UTI). A recepção interna (reservado → ocupado) e dá alta ou
  libera a reserva com motivo; tudo auditado.
- **Indicadores:** por período, ocupação da grade por agenda (na infusão, por poltrona), ocupação de leitos, absenteísmo,
  cancelamentos, reagendamentos, confirmação, antecedência média e participação do WhatsApp (IA) × recepção.
- **Relatórios:** agenda, faltas, financeiro, movimentações de estoque e produção por profissional (base dos repasses:
  responsável pelo atendimento e, nas cirurgias, cada membro da equipe) por período, em CSV (`;`, UTF-8 com BOM, abre no
  Excel). Células que começam com `=`, `+`, `-` ou `@` são neutralizadas, e cada exportação fica na auditoria (LGPD).

Rotas usadas só pelo painel: `GET /patients?busca=`, `GET /patients/:id`, `POST /patients`, `PATCH /patients/:id`,
`GET /surgeries/map?data=`, `PATCH /surgeries/:id/rpa`, `GET /beds/map?data=`, `PATCH /bed-reservations/:id`,
`GET|POST /radiotherapy/courses`, `GET /radiotherapy/courses/:id`, `POST /radiotherapy/courses/:id/replace-missing`,
`PATCH /radiotherapy/courses/:id/suspend`, `GET|POST /blocks`, `POST /blocks/remove`, `GET /holidays?ano=`, `POST /holidays/apply`, `GET /indicators?de=&ate=` e `GET /reports/{agenda|faltas|financeiro|estoque|producao}?de=&ate=` (período de até 366 dias).

## Cadastrar um hospital real

O cadastro (especialidades, profissionais, salas, equipamentos, leitos, convênios e cobertura,
preparos, procedimentos, protocolos de infusão, grade de agendas, fornecedores, estoque com saldo inicial e itens
consumidos por procedimento e protocolo) fica num arquivo YAML.

```bash
copy cadastro\exemplo.yaml cadastro\meu-hospital.yaml        # Windows (Linux/macOS: cp)
npm run tenant:import -- cadastro/meu-hospital.yaml --simular  # valida e testa, não grava
npm run tenant:import -- cadastro/meu-hospital.yaml            # grava
npm run key:create -- admin "Administrador" <slug>
```

- `cadastro/exemplo.yaml` é o modelo comentado (dados fictícios). Os demais arquivos de `cadastro/` ficam **fora do Git**.
- Pode rodar de novo a cada mudança: os itens são atualizados pelo código ou nome, nada é apagado,
  e agendas que saíram do arquivo são desativadas. Tudo roda numa transação só.
- O saldo inicial do estoque entra uma vez só (contagem física da implantação); depois o saldo é do sistema, e um
  valor diferente no arquivo é ignorado e listado. Itens de consumo que saíram do arquivo são listados, não removidos.
- Usa `WORKER_DATABASE_URL` do `.env`, como o `key:create`.

## Usuários e login

Cada pessoa entra no painel com **e-mail e senha** (a auditoria registra quem fez cada ação).
O primeiro administrador de cada hospital é criado no terminal; os demais, pelo admin no painel (aba **Usuários**).

```bash
npm run user:create -- ana@hospital.com.br "Ana Souza" hospital-exemplo            # admin
npm run user:create -- rec@hospital.com.br "Recepção 1" hospital-exemplo recepcao
```

- Mostra uma **senha provisória** uma única vez; no primeiro acesso a pessoa escolhe a dela (10+ caracteres, letras e números).
- Rodar de novo com o mesmo e-mail **redefine** a senha (para o admin que esqueceu a dele).
- Senha guardada só como hash scrypt; sessão expira após 2 h sem uso ou 12 h no total; tentativas de login são limitadas por IP (20 a cada 15 min), sem bloqueio por usuário.
- O admin cria, edita o papel, desativa (a pessoa perde o acesso na hora) e redefine senhas. O hospital nunca fica sem admin ativo.

### Login pelo provedor do hospital (SSO)
- **Provedores:** Google Workspace, Microsoft Entra ID ou Keycloak, por OpenID Connect com PKCE.
- **Como a pessoa entra:** digita o e-mail e clica em **"Entrar com o login do hospital"**. O domínio do e-mail aponta o hospital.
- **Quem pode entrar:**
  - só quem já tem usuário ativo aqui com o mesmo e-mail. O SSO não cria contas nem muda papéis;
  - o primeiro login vincula a identidade do provedor, e outra conta com o mesmo e-mail é recusada.
- **Configuração:** pelo admin, em Usuários → "Login pelo provedor do hospital": emissor, client ID, segredo (guardado cifrado) e domínios. Opcionalmente, **bloquear a senha** de quem não é admin.
- **Endereço de retorno** para cadastrar no provedor: `<url>/api/v1/auth/sso/callback`. Defina `PUBLIC_BASE_URL` se a API estiver atrás de outro domínio.
- Passo a passo: `second-brain/Runbooks/Ligar o login pelo provedor.md`. Decisão: ADR-062.

## Integração com o LigaZap (WhatsApp)

O assistente do LigaZap agenda direto no LigaSystem pelo conector de API dele (sem mudar o código do LigaZap):
rotas em `/api/v1/ligazap`, chave `api_bot_whatsapp`. Passo a passo, regras e o JSON das operações:
[docs/INTEGRACAO-LIGAZAP.md](docs/INTEGRACAO-LIGAZAP.md).

## Guias TISS (autorização dos convênios)

- **Geração da guia:** o LigaSystem gera a guia de solicitação **SP/SADT no Padrão TISS 4.03.00** (XML em ISO-8859-1, com o hash do epílogo) para cada atendimento de convênio que espera autorização.
  - O faturamento baixa o XML em **Financeiro → Guias TISS** e envia pelo portal da operadora.
  - Antes de gerar, o painel mostra o que falta: registro ANS do convênio, CNES do hospital, carteirinha, TUSS, e conselho e CBO do solicitante.
- **Resposta da operadora:** importar o XML de resposta grava a senha, o número da guia da operadora e a validade no atendimento. Uma negativa grava os códigos de glosa.
- **Cadastro:**
  - CNES e UF: admin, em **Convênios → Dados TISS do hospital**;
  - código do hospital em cada operadora: no convênio (sem ele vai o CNPJ).
- Os XSD oficiais da ANS ficam em `docs/tiss/`, e o e2e valida cada guia contra eles. Decisão: ADR-063.
- **Lote de faturamento:** em **Financeiro → Lote de faturamento TISS**, as contas de convênio realizadas e faturadas viram um lote `ENVIO_LOTE_GUIAS` (guias SP/SADT ou de consulta, até 100 por lote).
  - Antes de gerar, a tela mostra o que bloqueia cada conta.
  - Depois, importe o recibo da operadora ou registre o protocolo. Lote recusado ou cancelado devolve as contas, com o mesmo número de guia.
  - Decisão: ADR-064.
- **Demonstrativo da operadora:** em **Retorno de convênio → Importar demonstrativo TISS (XML)**, o demonstrativo de análise de conta é conferido guia a guia, numa prévia.
  - Ao confirmar, o valor liberado entra como pago e a diferença vira glosa, com o código TISS.
  - Importar o mesmo arquivo de novo não duplica nada. Decisão: ADR-065.
- **Recurso de glosa:** em **Glosas → Recurso de glosa TISS**, as glosas abertas de um lote protocolado viram uma guia de recurso `RECURSO_GLOSA`, com uma justificativa por glosa.
  - As glosas passam a "recorrida".
  - O recibo da operadora traz o protocolo; cancelar devolve as glosas. Decisão: ADR-066.
- **Painel do faturamento:** a aba **Painel do faturamento** mostra o funil das contas (sem lote, em lote, protocolada, com retorno, quitada) e os valores por convênio.
  - Valores: faturado, pago, glosado, recuperado e a receber, e o prazo médio de recebimento.
  - Também lista o que está parado: autorização pendente, prazo de recurso, lote ou recurso sem protocolo, conta sem demonstrativo.
  - Decisão: ADR-067.
- **Análise de glosas:** a aba **Análise de glosas** mostra de onde vêm as glosas das contas faturadas no período.
  - Por motivo: código e descrição oficial da Tabela 38 da TUSS. Os motivos que somam 80% do valor glosado vêm marcados.
  - Também por convênio, procedimento, profissional e mês, com taxa de glosa sobre o faturado e taxa de reversão nos recursos.
  - Para cada motivo, uma sugestão: recorrer (os recursos costumam ser revertidos), não insistir (quase nunca revertem) ou corrigir na origem (glosa administrativa que se repete).
  - Decisão: ADR-068.
- **Planilhas (CSV):** o botão "Baixar planilha" exporta os mesmos números da tela, prontos para o Excel em pt-BR (separador ";" e vírgula decimal).
  - Telas: Painel do faturamento, Análise de glosas (por motivo, convênio, procedimento, profissional ou mês), extrato do Banco com a conciliação e as retenções, e Retenções na fonte (por convênio ou crédito a crédito).
  - Cada exportação fica na auditoria. Decisão: ADR-071.
- **Margem por convênio:** mostra, por convênio e por procedimento, a receita líquida (conta + coparticipação − glosa perdida), o custo e a margem.
  - O custo é o do procedimento calculado em Custos (ADR-036).
  - A glosa em disputa aparece à parte, com a margem no pior caso.
  - A tela destaca os procedimentos com prejuízo e avisa o que deixa o custo menor do que é. Tem planilha (CSV).
  - Decisão: ADR-074.
- **Simulador de reajuste:** na tela da margem, informe o reajuste e a meta de glosa de cada convênio, ou um reajuste próprio para um procedimento.
  - Mostra a margem nova e o ganho no período, o reajuste para empatar e o reajuste para chegar à margem alvo.
  - Nada é gravado. Decisão: ADR-075.

## FHIR R4 (leitura da agenda)
Prontuário, RIS/PACS ou BI leem a agenda em `/fhir/R4`, somente leitura (ADR-061):
- **Recursos:** `Patient`, `Practitioner`, `Location`, `Schedule`, `Slot` e `Appointment`.
- **`metadata`:** público, traz o CapabilityStatement.
- **Credencial:** chave com papel **Integração FHIR**, criada em Usuários → Chaves de API. A recepção e o faturamento também leem.

Exemplos:
- `GET /fhir/R4/Patient?identifier=http://rnds.saude.gov.br/fhir/r4/NamingSystem/cpf|52998224725`
- `GET /fhir/R4/Appointment?practitioner=<id>&date=ge2026-12-01&date=lt2026-12-08&status=booked`
- `GET /fhir/R4/Slot?schedule=Schedule/prof-<id>&start=ge2026-12-10&start=lt2026-12-11&status=free`

Paginação: `_count` (até 200) e `_offset`. Os links `next` e `previous` ficam no Bundle.

## Criar API Keys reais

Com a API configurada (`.env`), em **outro** terminal na pasta do projeto:

```bash
npm run key:create                              # admin do tenant "esperanca"
npm run key:create -- recepcao "Recepção 1"     # papel e nome
npm run key:create -- api_bot_whatsapp "Bot"    # chave do agente de IA
```

A chave aparece uma única vez; o banco guarda só o SHA-256. Use chaves para **integrações** (agente do WhatsApp); para pessoas, use usuários.

Depois da primeira chave de admin, o admin gerencia as chaves pelo painel (**Usuários → Chaves de API**) ou pela API:

- `POST /api/v1/api-keys` cria (`nome`, `papel`, `validade_dias` opcional).
- `POST /api/v1/api-keys/:id/rotate` troca sem interrupção: a nova vale na hora e a antiga continua valendo por `transicao_horas` (padrão 24, até 168). Dá tempo de atualizar a chave no LigaZap.
- `POST /api/v1/api-keys/:id/revoke` corta o acesso na hora.
- `GET /api/v1/api-keys` lista as chaves, sem a chave e sem o hash.

Tudo fica na auditoria.

## Deploy gratuito (GitHub + Supabase + Render)

| Peça | Onde |
|---|---|
| Banco + worker (webhooks, lembretes) | Supabase Free: `pg_cron` + `pg_net` (`db/supabase/008_worker_pg_cron.sql`) |
| API + Web UI | Render Free (`render.yaml`, `RUN_WORKER=false`) |
| Manter a API acordada | GitHub Actions (`.github/workflows/keepalive.yml`, variável `API_URL`) |

Passo a passo: `second-brain/Runbooks/Deploy no Render.md`. Decisão e limites: `second-brain/Decisões/ADR-006 Infraestrutura 100% gratuita.md`.

Em produção (`NODE_ENV=production`) a API não usa valores padrão. Variável ausente ou `SLOT_TOKEN_SECRET` fraco impedem a partida.
Localmente, `npm run worker` executa as mesmas regras do worker (`db/migrations/007_worker_sql.sql`) contra o Postgres local.
