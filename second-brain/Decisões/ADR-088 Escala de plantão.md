---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, escala, plantao, pessoal, contas-a-pagar]
---
# ADR-088: Escala de plantão

## Contexto
Hospital funciona 24 horas: UTI, pronto atendimento e enfermarias precisam de médicos e de enfermagem em todos os turnos. A escala costuma viver em planilha. Nela não se vê que o mesmo médico está em dois setores ao mesmo tempo, que alguém emendou 36 h nem que faltou gente num turno. O pagamento dos plantões é feito à mão, fora do contas a pagar. O cadastro de profissionais (`professionals`, com categoria) e o lançamento de honorários em contas a pagar ([[ADR-080 Honorários médicos]]) já existiam.

## Decisão
- **Cadastro (admin):**
  - setores da escala;
  - turnos: nome, início, duração de até 24 h e valor do plantão;
  - cobertura mínima por setor, turno e categoria profissional (a mesma categoria do cadastro do profissional; 0 tira a exigência).
  - O plantão grava início e fim (pelo fuso do hospital): mudar o turno depois não mexe no que já foi escalado.
- **Escalar (admin):**
  - um profissional ativo, num setor e turno, em vários dias de uma vez, com simulação;
  - o valor vem do turno ou é informado.
  - Por dia, recusa:
    - plantão repetido (409 `JA_ESCALADO`);
    - sobreposto a outro em qualquer setor (409 `PLANTAO_SOBREPOSTO`);
    - jornada contínua acima de 24 h, com os plantões encostados somados (409 `JORNADA_ACIMA_DE_24H`).
  - O resto do lote é escalado e os recusados voltam com o motivo.
  - Descanso menor que 11 h entre plantões (CLT, art. 66) só avisa: médico PJ e escalas 12x36 seguem outras regras.
  - Trava por profissional (advisory lock) contra duas escalas simultâneas.
- **Troca e permuta (admin):**
  - troca: outro profissional da mesma categoria assume;
  - permuta: dois plantões escalados trocam de profissional;
  - as duas passam pelas mesmas checagens e registram quem pediu e o motivo.
  - Cancelar exige motivo e libera o dia.
- **Confirmação (admin):**
  - só depois do início (422 `PLANTAO_FUTURO`): realizado (em lote) ou falta (com motivo);
  - plantão fechado não muda (409 `PLANTAO_FECHADO`).
- **Painel (recepção, farmácia, faturamento, admin):**
  - quem está de plantão agora e nas próximas 12 h;
  - furos de cobertura do mês (dia, setor, turno, categoria, quantos faltam);
  - plantões do mês com situação ("a confirmar" quando já começou);
  - por profissional: plantões, horas, noites, fins de semana e faltas.
  - O valor do plantão só aparece para o faturamento e o admin.
- **Fechamento do mês (faturamento):**
  - por profissional, soma os plantões realizados com valor e lança um título em contas a pagar (serviços, documento `PLT-AAAA-MM`), com retenções opcionais e simulação, como os honorários;
  - plantão do mês ainda escalado impede (422 `PLANTOES_A_CONFIRMAR`) e um profissional já fechado no mês fica de fora.
  - Cancelar (admin) cancela o título em aberto e devolve os plantões (título pago → 409).
- **Tela:** aba "Escala de plantão", com escalar com prévia, confirmar realizados, cadastro, trocar, permutar, falta, cancelar e fechamento.

## Alternativas consideradas
- **Papel de coordenador de escala:** exigiria mudar o enum de papéis e as permissões em toda a API. Por ora o admin monta a escala e a auditoria mostra quem.
- **Bloquear descanso menor que 11 h:** travaria escalas legítimas (12x36, médicos PJ). Fica como aviso.
- **Auto-escala (gerar a escala pela cobertura):** útil, mas é um problema de otimização com preferências e folgas. Fica para depois, com a base de cobertura pronta.
- **Integrar com ponto eletrônico:** fora do escopo e com custo. A confirmação manual cobre o fechamento.

## Consequências
- **Migration 077:** `duty_sectors`, `duty_shift_types`, `duty_requirements`, `duty_shifts` e `duty_closings`, com RLS. Índice único parcial contra plantão repetido e contra dois fechamentos do mesmo profissional no mês.
- **e2e 98zg:**
  - 403, nome repetido, turno inválido e cobertura;
  - simulação, 24 h permitidas e 48 h recusadas, sobreposição, lote parcial, aviso de descanso e inativo;
  - furos, horas e noites, e o valor escondido da recepção;
  - troca (categoria, repetido), permuta, cancelamento;
  - confirmação (futuro, falta sem motivo);
  - fechamento (a confirmar, simulação, títulos, de novo, plantão fechado, 403, cancelamento e refazer);
  - de plantão agora, auditoria e RLS.
- **Em produção:** o admin cadastra setores, turnos e cobertura.
