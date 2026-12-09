---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, hemodialise, nefrologia, ccih, assistencial]
---
# ADR-051: Hemodiálise

## Contexto
O serviço de diálise atende pacientes renais crônicos três vezes por semana, em turnos, com máquinas compartilhadas. Hoje a ficha de cada sessão é de papel, a sorologia vencida só aparece na inspeção, e a separação das máquinas de pacientes HBsAg reagente depende da memória da equipe. A desinfecção entre sessões não tem registro. O Kt/V mensal é calculado à mão numa planilha, e a adequação do serviço não é acompanhada.

## Decisão
- **Máquinas** (admin): código, modelo, número de série e dedicação: comum ou **exclusiva HBV**.
  - Situação: ativa, manutenção ou inativa. Não vai para manutenção com uma sessão em andamento.
  - O estado vem das sessões: **em uso**, **aguardando desinfecção** (última sessão sem desinfecção registrada) ou **disponível**.
- **Programa** `HD-AAAA-NNNNNN` (recepção):
  - nefrologista, acesso vascular (FAV, prótese, cateter tunelizado ou temporário) com a data, peso seco;
  - prescrição: sessões por semana (até 3 na escala), duração, fluxo de sangue, fluxo de dialisato e heparina;
  - escala seg-qua-sex ou ter-qui-sáb, turno de 1 a 3;
  - sorologia HBsAg, anti-HCV e anti-HIV **dos últimos 90 dias**, obrigatória para entrar;
  - um programa ativo por paciente.
- **Prescrição** ajustável pela equipe com motivo, com auditoria do que mudou. **Nova sorologia** só com data posterior à anterior; soroconversão avisa a CCIH (e HBsAg reagente passa a exigir máquina HBV).
- **Sessão** (equipe), sempre no dia:
  - a máquina tem de estar ativa, livre e desinfetada;
  - **paciente HBsAg reagente só em máquina HBV, e não reagente nunca nela**;
  - meta de UF = peso pré − peso seco;
  - avisos: sorologia vencida, sessão fora da escala (extra), ganho interdialítico acima de 4% do peso seco, taxa de UF prevista acima de 13 mL/kg/h, peso pré abaixo do peso seco.
- **Fim da sessão**: peso e PA pós, duração e intercorrências de uma lista. UF = peso pré − peso pós.
  - Menos de 60 minutos só como **interrompida**, com motivo.
  - Avisos: peso pós mais de 1 kg acima do peso seco, taxa de UF acima de 13 mL/kg/h, duração 15 minutos ou mais abaixo da prescrita.
- **Desinfecção** da máquina (térmica, química ou termoquímica) registrada na sessão. Sem ela, a máquina não recebe outra sessão.
- **Falta** com motivo, até 7 dias depois. Duas faltas em 30 dias avisam o nefrologista.
- **Exames mensais** (um por mês), ligados à sessão concluída da coleta:
  - URR = 1 − ureia pós/pré;
  - **Kt/V de Daugirdas (2ª geração)** = −ln(R − 0,008·t) + (4 − 3,5·R)·UF/P, com a duração, a UF e o peso pós dessa sessão;
  - metas: Kt/V ≥ 1,2, URR ≥ 65%, Hb 10–12 g/dL, albumina ≥ 3,5 g/dL, fósforo e potássio ≤ 5,5.
- **Painel**:
  - escala do dia por turno e máquinas por estado;
  - sorologias vencidas ou vencendo em 15 dias, cateter há mais de 90 dias (encaminhar para FAV);
  - adequação: % com Kt/V e URR na meta, Hb na meta, fósforo alto, albumina baixa;
  - intercorrências por 100 sessões e faltas em 30 dias;
  - pacientes com alertas.

## Alternativas descartadas
- **Agendar as sessões pela agenda geral**: a diálise é uma escala fixa por turno, sem procura de horário. Gerar 13 agendamentos por paciente por mês só criaria ruído na agenda e no WhatsApp.
- **Bloquear a sessão com sorologia vencida**: a diálise não pode ser adiada. O sistema avisa para coletar no dia e o painel mostra a pendência.
- **Kt/V informado pelo laboratório**: muitos laboratórios só entregam as ureias. Calcular com os dados da sessão garante a mesma fórmula para todos.

## Consequências
- A sala de diálise passa a ter rastreio por sessão: máquina, paciente, desinfecção e quem fez cada etapa.
- O faturamento da diálise (APAC de TRS ou convênio) não muda neste módulo: as sessões registradas servem de base, mas a ligação com a APAC fica para um passo futuro.
- Para usar em produção, o admin cadastra as máquinas e a recepção inclui os pacientes do programa; não há carga de dados.
