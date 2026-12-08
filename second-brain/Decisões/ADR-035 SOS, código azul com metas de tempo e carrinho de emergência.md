---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, sos, codigo-azul, resposta-rapida, rcp, carrinho-de-emergencia]
---
# ADR-035: SOS, código azul com metas de tempo e carrinho de emergência

## Contexto
A central de infusão tem anafilaxia, reação grave e parada cardiorrespiratória como riscos reais. Hoje o acionamento do time e a cronologia do atendimento ficam em papel ou não ficam. Sem a cronologia não há como medir o que mais pesa na sobrevida da parada intra-hospitalar, que é o tempo até o primeiro choque no ritmo chocável e até a adrenalina no não chocável. A checagem diária do carrinho de emergência também não tinha registro.

## Decisão
- **Acionamento** (`rapid_response_calls`, SOS-AAAA-NNNNNN):
  - **códigos**:
    - azul: parada cardiorrespiratória;
    - amarelo: deterioração clínica, que aciona o time de resposta rápida;
    - vermelho: incêndio;
    - laranja: múltiplas vítimas;
    - cinza: violência;
  - campos: local, paciente opcional (prontuário ou atendimento, que também serve para acompanhante e visitante) e motivo;
  - o amarelo exige o critério que disparou: queda de saturação, hipotensão, taquicardia, bradicardia, taquipneia, rebaixamento de consciência, convulsão, sangramento, reação infusional ou preocupação da equipe;
  - o mesmo código não abre duas vezes no mesmo local (`CHAMADO_ABERTO`).
- **Chegada do time**: hora e líder, que é médico ativo nos códigos clínicos.
- **Cronologia** (`rapid_response_events`):
  - eventos: início da RCP, choque, adrenalina, amiodarona, via aérea, acesso, retorno da circulação, fim da RCP, medicação e outros;
  - **pode ser lançada depois com o horário real**, de 15 minutos antes do acionamento até agora, porque ninguém digita durante a RCP;
  - o retorno da circulação exige RCP registrada antes;
  - nos códigos não clínicos, só "outro".
- **Encerramento**:
  - o desfecho depende do código: retorno da circulação sustentado, óbito, estabilizado, transferido para UTI ou para o pronto atendimento, controlado, evacuação ou falso alarme;
  - nos códigos clínicos é preciso ter registrado a chegada do time, salvo falso alarme;
  - **no azul, ritmo inicial e debriefing são obrigatórios**, e o retorno sustentado exige o horário do retorno.
- **Indicadores**:
  - tempo de chegada do time, com meta institucional de 5 minutos;
  - no azul, o relógio começa no reconhecimento: o acionamento ou a RCP, se ela começou antes;
  - no azul, as metas da AHA para a parada intra-hospitalar: **primeiro choque em até 2 min** no ritmo chocável e **adrenalina em até 5 min** no não chocável. O sistema também alerta ritmo chocável sem choque e não chocável sem adrenalina.
- **Carrinho de emergência** (`crash_cart_checks`): carrinho, número do lacre, itens completos, desfibrilador testado e validades. Qualquer "não" exige a pendência.
- **Painel**:
  - chamados abertos;
  - azul, amarelo e não clínicos em 30 dias, com a chegada média do time e os que ficaram fora da meta;
  - retornos da circulação e óbitos;
  - carrinhos sem checagem hoje e checagens com pendência em 7 dias.
- O chamado com paciente entra na **linha do tempo do prontuário**.

## Consequências
- A qualidade do atendimento à parada passa a ser medida, e o debriefing obrigatório alimenta a melhoria.
- O acionamento é registro, não alarme: o sistema não toca sirene nem envia mensagem ao time. O acionamento real continua pelo ramal ou pelo sistema de chamada do hospital.
- A lista de itens do carrinho não está no sistema: a checagem registra o resultado da conferência feita com a lista do hospital.
