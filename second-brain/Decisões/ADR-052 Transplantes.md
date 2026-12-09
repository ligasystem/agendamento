---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, transplantes, lista-de-espera, assistencial]
---
# ADR-052: Transplantes

## Contexto
O hospital é centro transplantador: inscreve pacientes na lista da central estadual, recebe ofertas de órgãos de doadores falecidos e acompanha os transplantados por anos. Hoje a lista do hospital é uma planilha que diverge do sistema da central, o soro da soroteca vence sem ninguém notar (e a prova cruzada fica impossível na hora da oferta), a recusa de uma oferta não tem motivo registrado e o seguimento ambulatorial depende de o paciente voltar por conta própria.

## Decisão
- **Inscrição** `TX-AAAA-NNNNNN` (recepção):
  - órgão (rim, fígado, coração, pulmão, pâncreas, rim-pâncreas), tipo sanguíneo, PRA (0–100%), HLA, **RGCT da central** (único), data de inscrição (não futura), médico responsável;
  - **início da diálise obrigatório para rim e rim-pâncreas**;
  - prioridade só com motivo; uma inscrição em aberto por paciente e órgão;
  - situação: ativo, semiativo (com motivo), removido (com motivo) ou transplantado. Não muda com avaliação em andamento.
- **Soro da soroteca** válido por **90 dias** para órgãos com prova cruzada (rim, pâncreas, rim-pâncreas). A nova coleta tem de ser posterior à anterior.
- **Oferta** `OF-AAAA-NNNNNN` (recepção): doador da central, órgão (uma oferta por doador e órgão), quantidade (até 2), ABO e idade do doador, hora do clampeamento.
  - A tela lista os compatíveis ordenados por prioridade, ABO idêntico, PRA, tempo em diálise e tempo em lista **só como apoio**: a ordem oficial é a da central.
- **Avaliação** do candidato na oferta:
  - candidato ativo, do mesmo órgão e com **ABO compatível** (O doa para todos; A para A e AB; B para B e AB; AB só para AB);
  - soro válido quando há prova cruzada;
  - **prova cruzada positiva recusa automaticamente**;
  - **aceite só pelo admin** (equipe médica), com prova cruzada negativa ou não aplicável, até a quantidade da oferta; recusa com motivo de uma lista.
  - A oferta só é encerrada sem avaliações pendentes.
- **Transplante**: pela avaliação aceita (doador falecido) ou de **doador vivo** com parentesco.
  - Data não anterior ao dia da oferta; aviso quando a isquemia fria passa do limite do órgão (rim 24 h, pâncreas e rim-pâncreas 18 h, fígado 12 h, pulmão 8 h, coração 6 h).
  - A inscrição passa a transplantado; a oferta encerra quando todos os aceitos foram transplantados.
- **Seguimento** (equipe): creatinina, nível de tacrolimo, rejeição, diálise, infecção e situação do enxerto.
  - Diálise na primeira semana registra **função tardia do enxerto**.
  - Perda do enxerto ou óbito encerram o seguimento.
  - Próxima consulta: semanal no 1º mês, quinzenal até 3 meses, mensal até 1 ano e trimestral depois.
- **Painel**: lista por órgão, semiativos, soro vencido ou vencendo, prioridades, ofertas abertas e recusas por motivo, transplantes do ano, isquemia fria média, função tardia, perdas em 12 meses e seguimentos atrasados.

## Alternativas descartadas
- **Calcular a fila oficial no sistema**: a alocação é da central (critérios do regulamento técnico, pontuação HLA, regras regionais). Uma fila própria daria a impressão de que o hospital escolhe o receptor. A ordenação local só ajuda a localizar os candidatos.
- **Integração com o sistema da central**: não há API pública. O RGCT e o código do doador ficam registrados para conferência manual.
- **Bloquear o transplante com isquemia longa**: a decisão é clínica; o sistema avisa e o painel mostra a média.

## Consequências
- Cada oferta passa a ter registro de quem foi avaliado, a prova cruzada e o motivo de cada recusa, base para a auditoria da central.
- O soro vencido aparece antes da oferta, não durante ela.
- O faturamento do transplante (AIH e APAC de imunossupressores) não muda neste módulo.
- Para usar em produção, a recepção inscreve os pacientes já listados na central (com o RGCT); não há carga de dados.
