---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, anatomia-patologica, oncologia, lei-60-dias, lei-30-dias]
---
# ADR-025: Anatomia patológica e prazos legais do paciente oncológico

## Contexto
Num hospital oncológico, o laudo anatomopatológico é o diagnóstico. A biópsia sai do atendimento, vai para um laboratório (muitas vezes externo) e o resultado precisa chegar ao médico. Duas leis dão prazo ao paciente com câncer:
- **Lei 13.896/2019:** com suspeita de câncer, os exames do diagnóstico em até 30 dias do pedido;
- **Lei 12.732/2012:** o primeiro tratamento em até 60 dias do diagnóstico em laudo patológico.

O sistema não acompanhava nem a amostra nem esses prazos.

## Decisão
- **Migration 025: `pathology_exams`.** Cada exame registra:
  - código `AP-AAAA-000001` (a etiqueta do frasco);
  - paciente, atendimento de origem e médico solicitante;
  - exame (histopatológico, imuno-histoquímica, citologia, congelação), material (biópsia, peça, punção, outro), topografia, lateralidade e frascos;
  - hora da coleta e da entrada no formol;
  - laboratório e envio;
  - laudo: data, número, diagnóstico, malignidade, CID-10 e morfologia CID-O;
  - comunicação ao médico (a quem, quem registrou, quando);
  - início do tratamento informado, para quem tratou em outro serviço.
- **Fluxo:** coletado → enviado → laudado → comunicado. O cancelamento (amostra perdida ou sem identificação) só vale antes do laudo e exige motivo.
- **Laudo:**
  - o laudo maligno exige o CID-10;
  - a data do laudo não pode estar no futuro nem ser anterior à coleta;
  - todo laudo precisa ser comunicado ao médico, e os malignos não comunicados aparecem em destaque.
- **Prazo de 30 dias:** vale quando há suspeita de câncer (padrão), da coleta à data do laudo. O painel mostra os atrasados em aberto e a porcentagem cumprida em 12 meses.
- **Prazo de 60 dias:**
  - começa no laudo maligno marcado como **diagnóstico inicial**. O padrão é sim para biópsia e punção e não para peça cirúrgica, que costuma confirmar um diagnóstico já feito. Dá para mudar no registro;
  - o início do tratamento é reconhecido sozinho: é o primeiro atendimento já ocorrido e realizado de medicação (quimioterapia), cirurgia ou sessão de radioterapia do paciente a partir da data do laudo;
  - se o paciente tratou em outro serviço, informa-se a data com observação. Vale a data mais cedo;
  - situação: aguardando (até 45 dias), em risco (46 a 60), vencido (mais de 60, sem início), iniciado no prazo ou fora do prazo;
  - sem início, mostra o próximo tratamento agendado e se ele cai depois do prazo, ou avisa que não há nenhum agendado.
- **Isquemia fria:** com a hora da entrada no formol, o sistema calcula o tempo entre a coleta e a fixação e marca quando passa de 1 hora (recomendação para mama, por causa do HER2 e dos receptores hormonais).
- **Acesso:** toda a equipe. Aba **Anatomia patológica**, que liga SADT → Anatomia Patológica no menu.

## Consequências
- O texto completo do laudo continua no laboratório. Aqui ficam o diagnóstico, os códigos e os prazos.
- O prazo de 60 dias depende de o tratamento ser registrado como realizado na agenda, ou informado quando feito fora.
- O prazo de 30 dias conta a partir da coleta, que no hospital costuma coincidir com o pedido. Pedidos antigos coletados tarde aparecem como no prazo.
