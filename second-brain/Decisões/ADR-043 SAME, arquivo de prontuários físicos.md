---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, same, prontuario, arquivo, lgpd]
---
# ADR-043: SAME, arquivo de prontuários físicos

## Contexto
A clínica ainda guarda prontuários em papel (anteriores ao prontuário eletrônico, termos assinados, exames externos). As pastas saem do arquivo para o ambulatório, o faturamento, a auditoria e o jurídico, e ninguém sabe com quem estão nem quando voltam. A pasta extraviada é risco jurídico e de LGPD.

## Decisão
- **Volumes** (`record_volumes`): cada paciente tem volumes físicos numerados (1, 2, 3...) com o **local no arquivo** (arquivo, estante, prateleira) e a situação (arquivado, emprestado, extraviado).
  - **nada é descartado**: a Lei 13.787/2018 exige guarda mínima de 20 anos; não existe exclusão nem encerramento;
  - mudar de local só com o volume no arquivo.
- **Pedido** (`record_loans`) `SM-AAAA-NNNNNN`: solicitado → **entregue** (a quem) → **devolvido**; cancelar só antes da entrega, com motivo.
  - **um pedido em aberto por volume** (índice único parcial);
  - prazo de devolução em **dias úteis pela finalidade**: assistencial 1, faturamento e auditoria 3, jurídico e pesquisa 5, outros 2; ou uma data informada, de hoje a 30 dias;
  - **jurídico e pesquisa** exigem autorização do admin (registrada no pedido);
  - opcionalmente ligado ao atendimento (do mesmo paciente).
- **Extravio** (admin), com o que foi feito para localizar; o volume fica extraviado e não pode ser pedido até ser **localizado** (volta ao arquivo com o local e onde foi achado).
- **Histórico** do volume (`record_volume_events`), só inclusão: abertura, pedido, entrega, devolução (com atraso, novo local), cancelamento, extravio, localizado, mudança de local.
- **Separação da agenda**: para o dia escolhido (padrão: próximo dia útil), o **volume mais recente** de cada paciente agendado, com o pedido que já existir; **pedido em lote** (assistencial, ligado ao atendimento) só para os que estão no arquivo sem pedido.
- **Painel**: volumes por situação, pedidos a separar, em atraso (com dias), emprestados por setor, extraviados e % devolvidos no prazo em 30 dias.
- **Acesso**: recepção, farmácia, faturamento e admin; extravio só admin.

## Alternativas descartadas
- **Digitalização e guarda das imagens**: exige armazenamento de arquivos e certificação (Lei 13.787 pede assinatura digital ICP-Brasil para descartar o papel); fora do escopo gratuito.
- **Etiqueta com código de barras**: a localização por texto atende ao arquivo pequeno; o código do pedido já identifica a saída.
- **Estatística hospitalar (censo, permanência)**: já está nos Indicadores e nos Leitos.

## Consequências
- O volume em uso no arquivo é o de número mais alto; volumes antigos podem ser pedidos individualmente.
- Para usar em produção, o arquivo abre os volumes dos pacientes que têm pasta física (aba Arquivo); não há carga em lote.
