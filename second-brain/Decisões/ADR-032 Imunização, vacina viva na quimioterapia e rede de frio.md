---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, imunizacao, vacina, lote, rede-de-frio, quimioterapia]
---
# ADR-032: Imunização, vacina viva na quimioterapia e rede de frio

## Contexto
O paciente oncológico precisa de vacinas (influenza, pneumococo, hepatite B, herpes-zóster recombinante, COVID-19) e não pode receber vacinas de vírus vivo durante a quimioterapia. A sala de vacina precisa ainda:
- controlar lote, validade e estoque;
- registrar dose, local e quem aplicou;
- manter a câmara entre 2 e 8 °C, com a conduta anotada quando a temperatura sai da faixa.

O módulo aparecia como "em breve".

## Decisão
- **Catálogo de vacinas** (`vaccines`):
  - campos: código, nome, tipo (vírus vivo ou não), número de doses, intervalo mínimo entre doses, se é anual, via e observação;
  - o admin carrega um **catálogo padrão** de 10 vacinas para revisar, com 3 de vírus vivo (febre amarela, tríplice viral, varicela). O sistema não decide o calendário de cada paciente.
- **Lotes** (`vaccine_lots`, farmácia):
  - recebimento com fabricante, validade e doses; lote vencido não entra (`LOTE_VENCIDO`) e o mesmo lote não entra duas vezes;
  - descarte com motivo, que zera as doses.
- **Aplicação** (`immunizations`):
  - campos: paciente, vacina, lote da mesma vacina, local e enfermeiro ativo;
  - o lote não pode estar descartado, vencido ou sem doses; cada aplicação desconta uma dose;
  - o esquema é respeitado: não passa do número de doses (`ESQUEMA_COMPLETO`) nem do intervalo mínimo (`INTERVALO_MINIMO`, com a data a partir da qual pode). Vacina anual conta o intervalo desde a última dose.
- **Vacina viva na quimioterapia**: o paciente está em quimioterapia se tiver prescrição de quimioterapia ativa, infusão realizada nos últimos 90 dias ou infusão agendada nos próximos 30 dias.
  - Nesse caso, a vacina de vírus vivo é bloqueada (`VACINA_VIVA_CONTRAINDICADA`), exceto com **liberação de um médico ativo e justificativa**, que ficam gravadas na dose.
  - No sentido inverso, o cálculo da prescrição de quimioterapia avisa quando o paciente recebeu vacina viva nos últimos 30 dias.
- **Carteira**: doses aplicadas e, por vacina, doses feitas, se o esquema está completo, a partir de quando cabe a próxima dose e se ela está contraindicada agora.
- **Rede de frio** (`cold_chain_readings`):
  - leitura da temperatura atual, mínima e máxima por equipamento;
  - fora de 2 a 8 °C, a conduta é obrigatória (`CONDUTA_OBRIGATORIA`).
- **Painel**:
  - aplicações do dia e de 30 dias, e liberações de vacina viva;
  - lotes vencendo em 30 dias, lotes vencidos com doses e vacinas sem estoque;
  - leituras fora da faixa em 7 dias e câmaras sem leitura hoje.

## Consequências
- A contraindicação de vacina viva deixa de depender de memória, e a exceção fica justificada e auditada.
- O estoque e a validade dos lotes ficam rastreáveis até o paciente.
- O registro no SI-PNI e a notificação de evento supostamente atribuível à vacinação (ESAVI) continuam fora do sistema.
- A regra de "em quimioterapia" é uma aproximação. Imunoterapia, terapia-alvo, transplante e corticoide em dose alta não entram nela: cabe ao médico avaliar.
