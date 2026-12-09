---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, home-care, atendimento-domiciliar, estoque, assistencial]
---
# ADR-050: Home Care

## Contexto
Pacientes oncológicos em cuidados paliativos ou recuperação saem do hospital para casa com visitas de enfermagem, médico e fisioterapia. A coordenação monta a escala numa planilha e a farmácia manda caixas de insumos sem registro de quanto ficou no domicílio. A evolução fica em papel na casa do paciente. Não se sabe quantas visitas do plano foram de fato feitas nem quem caiu ou piorou na semana.

## Decisão
- **Admissão** `HC-AAAA-NNNNNN` (recepção/coordenação):
  - origem, complexidade (baixa, média, alta), diagnóstico, médico responsável, endereço, região (para a rota da equipe), cuidador e telefone;
  - **elegibilidade obrigatória**: cuidador definido e treinado, domicílio com energia, água e acesso, e termo de consentimento assinado. Faltando qualquer uma, a admissão é recusada;
  - um paciente tem no máximo uma admissão em aberto (ativa ou suspensa).
- **Plano**: visitas por semana (0 a 7) de cada categoria: médico, enfermeiro, técnico de enfermagem, fisioterapia, fonoaudiologia, nutrição e psicologia.
  - Ao menos uma visita no plano; **complexidade alta exige médico e enfermeiro**.
  - O plano e a complexidade podem ser ajustados enquanto a admissão está aberta.
- **Agenda da semana**: a recepção gera as visitas da semana atual ou de até 4 semanas à frente para todas as admissões ativas.
  - Até 5 visitas por semana ficam espalhadas nos dias úteis (3 por semana = segunda, terça e quinta); 6 ou 7 visitas incluem o sábado e o domingo.
  - Gerar de novo não duplica: só completa o que falta. Dias passados e anteriores ao início ficam de fora.
- **Visita** (qualquer usuário da equipe):
  - realizada, com profissional, duração, evolução e intercorrência opcional (queda, dor, piora); nunca no futuro;
  - não realizada, com motivo (ausente, internado, recusa, equipe indisponível, sem acesso). "Internado" sugere suspender a admissão;
  - visita avulsa já realizada (visita extra);
  - cancelamento pela recepção, com motivo.
- **Suspensão** (internação hospitalar) e reativação. A **alta** tem motivo (melhora, óbito, internação prolongada, mudança, a pedido) e resumo. Suspensão e alta cancelam as visitas agendadas a partir de hoje.
- **Insumos** (farmácia):
  - o envio ao domicílio sai do estoque **disponível** (saldo menos o reservado para agendamentos) com um movimento `baixa`, e avisa quando o item fica abaixo do mínimo;
  - a devolução, até o saldo que está no domicílio, volta ao estoque com um movimento `entrada`, também depois da alta;
  - a alta avisa o que falta recolher.
- **Aderência ao plano**: visitas realizadas ÷ esperadas pelo plano atual nos últimos 28 dias (ou desde o início), por categoria. O percentual só aparece a partir de 7 dias de atendimento.
- **Painel**: ativos por complexidade, suspensos, visitas da semana (previstas, realizadas, não realizadas, atrasadas sem registro), ativos sem agenda na semana, aderência abaixo de 80%, intercorrências dos últimos 7 dias, não realizadas por motivo e altas do mês por motivo.

## Alternativas descartadas
- **Usar a agenda de consultas e exames**: ela é feita para salas, poltronas e horários do hospital. A visita domiciliar tem dia, mas não sala nem horário fixo, e a rota é da equipe.
- **Profissional como cadastro (professionals)**: técnicos e terapeutas da equipe domiciliar não estão no cadastro, que é para escala do hospital. O nome no registro da visita basta para a auditoria.
- **Aderência pela agenda gerada**: se a agenda não fosse gerada, a aderência daria 100%. Medir contra o plano mostra a falta de atendimento.

## Consequências
- Os insumos do domicílio aparecem no estoque como baixas com a nota `Home care HC-...`, e o custo entra junto com o resto do consumo.
- A evolução fica no registro da visita, mas não vai para o prontuário eletrônico. Integrar com o prontuário é um passo futuro.
- Para usar em produção, a recepção admite os pacientes e gera a agenda toda semana; não há carga de dados.
