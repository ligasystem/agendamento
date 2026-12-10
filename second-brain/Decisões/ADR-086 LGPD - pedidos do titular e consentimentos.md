---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, lgpd, privacidade, prontuario, conformidade]
---
# ADR-086: LGPD – pedidos do titular e consentimentos

## Contexto
O sistema já cifra CPF e telefone ([[ADR-058 CPF e telefone cifrados]]), isola os hospitais por RLS, registra exportações e grava a auditoria das mudanças. Faltava atender aos **direitos do titular** (art. 18 da Lei 13.709/2018), com prazo (15 dias para o acesso completo, art. 19, II) e prova de atendimento. Também não havia registro de **consentimento** para usos não essenciais, que o titular pode revogar a qualquer momento (art. 8º, §5º). Em saúde, o titular costuma pedir para apagar tudo, mas o prontuário tem guarda mínima de 20 anos (Lei 13.787/2018, art. 6º).

## Decisão
- **Pedido do titular** (`privacy_requests`):
  - registro por recepção ou faturamento;
  - tipos: confirmação, acesso, correção, anonimização ou bloqueio, eliminação, portabilidade, compartilhamento, revogação, oposição e informação;
  - canal, quem pediu (titular, responsável legal, procurador), conferência de identidade (documento) e detalhes;
  - protocolo `LGPD-AAAA-NNNN` por hospital e ano, com prazo de 15 dias corridos a partir do recebimento (data futura → 422).
- **Resposta** (só o administrador, como encarregado):
  - atendido exige a identidade conferida (422 `IDENTIDADE_NAO_CONFERIDA`); dá para conferir na própria resposta;
  - negado exige o fundamento legal; responder de novo → 409.
  - O painel mostra em aberto, fora do prazo, os que vencem em 3 dias e os respondidos no ano (e quantos fora do prazo).
- **Eliminação e anonimização não apagam nada no sistema:**
  - o pedido traz a análise da guarda: último registro clínico (atendimento realizado ou evolução assinada), "guarda até" (+20 anos) e a orientação;
  - com prontuário, negar com fundamento e bloquear os usos não essenciais; sem prontuário, o cadastro pode ser eliminado.
  - A execução de uma eliminação fica fora do sistema por ora (ver alternativas).
- **Consentimentos** (`patient_consents`), por finalidade não essencial: mensagens não essenciais pelo WhatsApp (cobrança, avisos), pesquisa de satisfação, pesquisa clínica, uso de imagem e campanhas.
  - Concede ou recusa, com canal (inclusive termo assinado), observação e o pedido LGPD de origem. Vale o último registro e o histórico fica.
  - **Integração:** com oposição ao WhatsApp não essencial, o lembrete de cobrança é recusado (422 `OPOSICAO_WHATSAPP`) e a régua deixa o paciente de fora ([[ADR-085 Cobrança de particulares]]).
  - Mensagens do próprio atendimento (agendamento, confirmação, preparo, laudo) seguem pela execução do contrato e pela tutela da saúde, não pelo consentimento.
- **Relatório do titular** (`GET /privacy/patients/:prontuario/report`, admin; `?download=1` baixa o JSON), para acesso e portabilidade:
  - controlador, cadastro completo (CPF decifrado para o titular), responsável financeiro, atendimentos e contas, consentimentos;
  - com quem os dados são compartilhados e por quê: convênios usados, LigaZap se há WhatsApp, Receita Federal pela DMED se houve particular pago;
  - guarda do prontuário, pedidos anteriores e histórico de acesso e alteração (auditoria do paciente);
  - gerar fica na auditoria.
  - O conteúdo clínico (evoluções, exames, laudos) sai em cópia pelo SAME, como pedido de acesso ao prontuário.
- **Tela:** aba "LGPD" (recepção, faturamento e admin) com painel, lista, novo pedido, ver, responder (admin), consentimentos e relatório do titular (admin).

## Alternativas consideradas
- **Eliminar ou anonimizar pelo sistema:** apagar paciente afeta agenda, faturamento, DMED, contabilidade e auditoria, e o prontuário não pode sumir antes de 20 anos. O sistema orienta e registra; a anonimização de cadastro sem prontuário pode ser automatizada depois, com cuidado.
- **Consentimento para tudo:** a LGPD prevê outras bases legais para saúde (tutela da saúde, obrigação legal, contrato). Pedir consentimento para o essencial criaria a falsa ideia de que revogar impede o atendimento.
- **Papel próprio de encarregado (DPO):** exigiria mudar o enum de papéis. O administrador responde, e a auditoria mostra quem.

## Consequências
- **Migration 075:** `privacy_requests` e `patient_consents`, com RLS. Consentimento só é inserido (histórico imutável); o worker só lê.
- **e2e 98ze:**
  - 403 e o protocolo com prazo e análise da guarda (com e sem prontuário);
  - 422, 404 e 400 no registro; 403, 422 e 400 na resposta;
  - negado com fundamento, atendido conferindo a identidade, 409;
  - atrasado no painel;
  - oposição barrando o lembrete e a régua; vale o último registro; 404 com pedido de outro paciente;
  - relatório completo (403 para a recepção);
  - auditoria e RLS.
- **Em produção:** nomear o encarregado, publicar o canal do titular e treinar a recepção.
