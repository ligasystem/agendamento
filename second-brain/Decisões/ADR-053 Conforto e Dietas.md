---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, dietas, hotelaria, acompanhante, apoio]
---
# ADR-053: Conforto e Dietas

## Contexto
A Nutrição já prescreve a dieta de cada paciente (ADR-033), mas a copa trabalha com um mapa de papel copiado à mão a cada refeição. Quem saiu de alta continua recebendo bandeja, quem entrou em jejum para exame recebe o almoço, e a alergia alimentar registrada no prontuário não chega à etiqueta da bandeja. A refeição do acompanhante é liberada "de boca", sem saber se o paciente tem direito. A aceitação das refeições não é registrada, e a Nutrição só descobre a recusa na reavaliação. Pedidos de cobertor ou travesseiro se perdem entre os turnos.

## Decisão
- **Cardápio** por dia, refeição (desjejum 07:00, colação 09:30, almoço 12:00, lanche 15:00, jantar 18:00, ceia 21:00) e consistência.
  - Publicado até 30 dias à frente, nunca no passado.
  - Publicar de novo substitui, com auditoria do que mudou.
- **Internado** é quem tem leito ocupado agora na Gestão de Leitos. A dieta vem da **prescrição ativa da Nutrição**:
  - **oral**: gera bandeja com a consistência, as restrições, o suplemento e as **alergias alimentares** do prontuário (as de medicamento ficam de fora);
  - **enteral**: não gera bandeja e aparece numa lista à parte, com fórmula e volume;
  - **sem prescrição**: não gera bandeja e aparece como pendência da Nutrição.
- **Mapa de dietas** de hoje ou de amanhã, que pode ser **gerado de novo** quando quiser:
  - atualiza as bandejas previstas com a prescrição do momento;
  - cancela as de quem teve alta (motivo **alta**) ou deixou de ter dieta oral (motivo **prescrição alterada**);
  - **nunca mexe nas entregues**;
  - avisa quando falta o cardápio de uma consistência em uso.
- **Jejum** (exame, cirurgia, procedimento ou clínico), com início até 6 horas atrás e término opcional:
  - suspende as bandejas das refeições cujo horário cai no período;
  - ao liberar a dieta, as refeições futuras voltam a prevista;
  - jejum sobreposto é recusado;
  - avisos: sem término (liberar ao fim do exame) e previsto acima de 12 h; o painel destaca o jejum em curso há mais de 12 h.
- **Acompanhante**: desjejum, almoço e jantar, **só com acompanhante presente na portaria** (Visitas, ADR-040).
  - Têm direito o paciente com 60 anos ou mais (Estatuto da Pessoa Idosa) e o menor de 18 (ECA).
  - Fora disso, só com **autorização do admin** para aquela internação, com motivo e revogável.
  - O acompanhante continua com a bandeja quando o paciente está em jejum.
- **Entrega** só no dia da refeição, com o paciente ainda internado. Fica bloqueada quando a prescrição mudou depois do mapa (gerar de novo) ou quando o paciente está em jejum.
- **Aceitação** (aceitou tudo, aceitou parte, recusou com motivo) só na bandeja do paciente. Duas recusas nas três últimas refeições avisam para comunicar a Nutrição.
- **Pedidos de conforto** do internado (cobertor, travesseiro, kit de higiene, toalha, roupa de cama, climatização, controle da TV, poltrona do acompanhante, outro):
  - prazo de 30 minutos;
  - um pedido aberto por item;
  - cancelamento só com motivo.
- **Painel**:
  - internados por via, internados sem prescrição;
  - refeições do dia (entregues, suspensas, acompanhantes);
  - aceitação em 7 dias e pacientes com baixa aceitação;
  - jejuns em curso;
  - refeições sem cardápio hoje e amanhã;
  - pedidos abertos e atrasados, com o tempo médio de atendimento.

## Alternativas descartadas
- **Prescrever a dieta neste módulo**: a prescrição é da Nutrição (ADR-033). Aqui ela só é lida, para não haver duas fontes.
- **Dieta geral como padrão para quem não tem prescrição**: arriscado para pacientes com restrição não registrada. A pendência fica visível para a Nutrição prescrever.
- **Bloquear o mapa fora do horário da refeição**: a copa monta as bandejas antes e registra entregas atrasadas. A janela é o dia (hoje ou amanhã), não o relógio.
- **Refeição de acompanhante para qualquer acompanhante presente**: gera custo sem cobertura. O direito legal é automático e o resto passa pelo admin.

## Consequências
- A copa trabalha com o mapa atualizado: altas, jejuns e mudanças de dieta aparecem ao gerar de novo, e a alergia alimentar sai na bandeja.
- A recusa chega à Nutrição no dia, e não só na reavaliação.
- O custo das refeições (paciente e acompanhante) não entra na apuração de custos neste módulo; as bandejas entregues servem de base para um passo futuro.
- Para usar em produção, a copa publica o cardápio e gera o mapa de cada refeição; não há carga de dados.
