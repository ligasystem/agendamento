---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, higienizacao, leitos, ccih]
---
# ADR-023: Higienização e liberação de leitos

## Contexto
O mapa de leitos (aba Leitos) liberava o leito na alta e o mostrava livre no mesmo instante, mas um leito só está pronto para outro paciente depois da limpeza terminal. Também não havia registro da limpeza concorrente diária nem de quem limpou, quando e com qual checklist, que é o que a CCIH e a vigilância sanitária pedem.

## Decisão
- **Migration 023: `cleaning_tasks`.** Cada limpeza registra:
  - o leito ou a sala;
  - o tipo, terminal ou concorrente;
  - a origem: alta, rotina ou pedido manual;
  - se há isolamento;
  - a situação: pendente, em andamento, concluída ou cancelada;
  - quem pediu, iniciou e concluiu, e o checklist.
  
  Só pode haver uma limpeza aberta por local e tipo.
- **Terminal na alta:**
  - a alta de um leito **ocupado** abre a terminal sozinha, inclusive quando o atendimento é cancelado com o leito ocupado;
  - liberar uma reserva que nunca foi ocupada não gera limpeza;
  - a terminal cancela a concorrente que ainda estava aberta no leito;
  - na alta, informa-se se o paciente estava em isolamento.
- **Bloqueio:**
  - um leito com terminal aberta aparece "em higienização" no mapa e **não aceita internação** (erro `LEITO_EM_HIGIENIZACAO`);
  - concluir a terminal libera o leito;
  - cancelar uma limpeza só pelo admin, com motivo, porque libera o leito sem limpeza registrada.
- **Concorrente:** "Gerar concorrente do dia" cria uma para cada leito ocupado que ainda não teve a de hoje. Repetir não duplica.
- **Checklist obrigatório ao concluir:**
  - **terminal:** superfícies, cama e colchão, banheiro, piso, enxoval e resíduos;
  - **concorrente:** superfícies, piso e resíduos;
  - com isolamento, entra também a desinfecção de isolamento.
- **Fila:** as abertas vêm primeiro, com a terminal antes da concorrente e, entre as terminais, primeiro o leito com a reserva mais próxima.
- **Indicadores:**
  - pendentes e em andamento;
  - leitos aguardando terminal;
  - maior espera;
  - concluídas hoje;
  - tempo médio de liberação do leito (do pedido ao fim) e de execução da terminal, nos últimos 30 dias.
- **Acesso:** toda a equipe (não há papel de higienização). Aba **Higienização**, que liga Apoio → Higienização no menu.

## Consequências
- A internação passa a depender da terminal concluída. Quem faz a limpeza precisa marcar o início e o fim no painel, ou o leito fica bloqueado.
- Salas recebem limpeza só por pedido. A limpeza entre cirurgias do centro cirúrgico pode virar automática depois.
