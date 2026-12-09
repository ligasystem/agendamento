---
tipo: decisao
status: aceita
data: 2026-12-09
projeto: "[[LigaSystem]]"
tags: [adr, rouparia, lavanderia, hotelaria, estoque]
---
# ADR-044: Rouparia, enxoval por local e lavanderia

## Contexto
O enxoval (lençóis, fronhas, campos cirúrgicos, aventais) circula entre a rouparia, os setores, a roupa suja e a lavanderia terceirizada, cobrada por kg. Sem controle, faltam peças nos setores, a lavanderia devolve menos do que recebeu e as perdas só aparecem na compra seguinte.

## Decisão
- **Cadastro (admin)**: peças com categoria e peso unitário; setores; **cota (par)** de cada peça por setor.
- **Saldo por local = soma dos movimentos** (`linen_movements`, só inclusão), sem tabela de saldo para não divergir:
  - fornecedor → **central** (entrada, admin, com nota);
  - central → **setor** (distribuição);
  - setor → **suja** (coleta);
  - suja → **lavanderia** (remessa);
  - lavanderia → central (**retorno**), → suja (**relave**: manchada, lava de novo) ou → **baixa** (condenada);
  - central ou setor → baixa (dano, perda, evasão, condenada, outros), com detalhe.
- **Nenhum local fica negativo**: cada operação confere o saldo sob trava do tenant e é atômica (uma linha sem saldo cancela a operação inteira).
- **Distribuição sugerida** = cota − saldo do setor, limitada à central (mostra o que falta comprar).
- **Remessa** `LAV-AAAA-NNNNNN` com a lavanderia e o **kg pesado na saída**; sem lista de peças, leva toda a roupa suja; retornos parciais somam o kg devolvido; **concluída** quando todas as peças voltaram; **encerrada pelo admin** com motivo, baixando o que não voltou como *extravio na lavanderia*. Em atraso após 2 dias.
- **Painel**: por peça, saldo na central, nos setores, na suja e na lavanderia; enxoval total × cota total (**giro**, alerta abaixo de 3×); setores abaixo da cota; remessas abertas; kg enviado e devolvido no mês; baixas do mês por motivo e **índice de perda**.
- **Acesso**: operação por recepção, farmácia, faturamento e admin; cadastro, cota, entrada e encerramento de remessa só admin.

## Alternativas descartadas
- **Rastreio por peça (RFID/etiqueta)**: exige hardware; o controle por quantidade atende a clínica.
- **Tabela de saldo atualizada a cada movimento**: dupla fonte de verdade; o volume de movimentos de uma clínica permite somar na hora.
- **Faturamento da lavanderia por kg**: a conta a pagar continua em Contas a Pagar; o painel dá o kg enviado para conferir a fatura.

## Consequências
- Fora do fluxo da roupa, o e2e passou a usar a data local nas datas de teste. Os serviços de APAC e LigaZap usavam `current_date` (UTC no Supabase); agora usam a data no fuso do tenant: entre 21h e 24h, vigências "até hoje" contavam como vencidas.
- Para usar em produção, o admin cadastra peças, setores e cotas e lança a entrada do enxoval existente.
