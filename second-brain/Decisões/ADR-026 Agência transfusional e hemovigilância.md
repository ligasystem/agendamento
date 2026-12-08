---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, agencia-transfusional, banco-de-sangue, hemovigilancia, seguranca]
---
# ADR-026: Agência transfusional e hemovigilância

## Contexto
O paciente oncológico transfunde muito: hemácias na anemia da quimioterapia e plaquetas na plaquetopenia, muitas vezes com bolsa irradiada ou filtrada. Os erros graves da transfusão são de identificação e compatibilidade (ABO), e as reações precisam ser notificadas (hemovigilância, RDC 34/2014 e Portaria de Consolidação 5/2017). O hospital recebe as bolsas prontas de um hemocentro; o que faz é a **agência transfusional**.

## Decisão
- **Migration 026:**
  - `blood_units`: bolsa (número da etiqueta), componente (hemácias, plaquetas, plasma, crioprecipitado), ABO, Rh, volume, irradiada, filtrada, validade, hemocentro e situação (disponível, reservada, em uso, transfundida, descartada);
  - `transfusion_requests`: solicitação `ST-AAAA-000001` com paciente, atendimento, médico, componente, quantidade, urgência (programada, rotina, urgente, emergência), indicação, exame que justifica, tipagem do paciente e exigência de irradiada/filtrada;
  - `transfusions`: uma linha por bolsa reservada, com prova cruzada, instalação, fim, sinais vitais antes e depois e a reação.
- **Tipagem:**
  - é obrigatória, menos na emergência;
  - se for diferente de uma tipagem anterior do mesmo paciente, a solicitação é recusada (`TIPAGEM_DIVERGENTE`) e pede-se nova amostra.
- **Reserva (conferências do sistema):**
  - bolsa disponível, dentro da validade e do componente pedido;
  - **ABO:** hemácias do doador compatível com o receptor (O→todos; A→A, AB; B→B, AB; AB→AB) e plasma ao contrário; sem tipagem, só hemácias O e plasma AB; plaquetas e crio aceitam qualquer ABO, com aviso quando não é idêntico;
  - **Rh:** hemácias Rh+ para paciente Rh- são recusadas; sem tipagem, O+ é aceita com aviso; plaquetas Rh+ em Rh- geram aviso de anti-D;
  - irradiada e filtrada quando o paciente exige;
  - hemácias exigem prova cruzada compatível; ela só pode ser dispensada na emergência;
  - não passa da quantidade pedida.
- **À beira do leito:** a instalação exige digitar o número lido na bolsa, que precisa ser igual ao da bolsa reservada (`CONFERENCIA_DIVERGENTE`), e os sinais vitais. Uma bolsa que venceu depois da reserva não é instalada.
- **Fim:**
  - sinais vitais ao final; concluída ou interrompida (com motivo);
  - **reação transfusional** (febril, alérgica, anafilática, hemolítica aguda, TACO, TRALI, contaminação bacteriana, hipotensiva, outra) com gravidade: abre uma notificação de evento adverso na Segurança do Paciente, que controla o prazo do Notivisa (ADR-022);
  - a solicitação se conclui quando todas as bolsas pedidas terminam.
- **Devolução e cancelamento:**
  - a bolsa reservada e não instalada pode voltar ao estoque com motivo;
  - cancelar a solicitação devolve as reservadas;
  - não se cancela solicitação com transfusão já iniciada.
- **Descarte:** só de bolsa disponível ou vencida, com motivo.
- **Painel:**
  - estoque por componente e tipo;
  - bolsas que vencem em 48 h e vencidas para descarte;
  - solicitações abertas, aguardando reserva e emergências;
  - reservas e transfusões em andamento;
  - transfusões, reações e descartes em 30 dias.
- **Acesso:** toda a equipe. Aba **Agência transfusional**, que liga SADT → Banco de Sangue no menu.

## Consequências
- A tipagem e a prova cruzada continuam sendo feitas no laboratório da agência. O sistema registra o resultado e bloqueia a combinação incompatível.
- A identificação do paciente à beira do leito continua sendo do profissional; o sistema confere a bolsa.
- O sistema não faz coleta de doadores nem fracionamento (isso é do hemocentro).
