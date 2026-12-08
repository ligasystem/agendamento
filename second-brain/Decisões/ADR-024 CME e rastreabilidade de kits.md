---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, cme, esterilizacao, rastreabilidade, ccih]
---
# ADR-024: CME e rastreabilidade de kits

## Contexto
A RDC 15/2012 pede que a CME registre cada ciclo de esterilização (equipamento, método, indicadores, liberação) e que seja possível saber em qual paciente foi usado cada material de cada carga. Sem isso, um indicador biológico positivo não tem como ser seguido até os pacientes expostos.

## Decisão
- **Migration 024:**
  - `cme_kits`: etiqueta (ex.: CX-MAMA-01), nome, tipo (caixa, pacote, avulso) e situação (sujo, em esterilização, esterilizado, em uso);
  - `sterilization_loads`: carga `CG-AAAA-000001` com esterilizador, método, validade em dias, indicador químico, biológico e quem/quando de cada etapa;
  - `sterilization_load_items`: os kits da carga e a validade de cada um;
  - `cme_kit_uses`: o uso do kit num atendimento, com o paciente, quem usou e quem devolveu.
- **Ciclo do kit:** sujo → em esterilização (abrir carga) → esterilizado (carga liberada) → em uso (usado no paciente) → sujo (devolvido à CME).
  - Um kit esterilizado e vencido pode voltar a uma carga sem passar por "sujo".
  - Editar um kit em circulação (em esterilização ou em uso) é recusado.
- **Validade padrão por método:** vapor 30 dias, peróxido 90, óxido de etileno 180. Pode ser alterada na carga (1 a 365).
- **Fim do ciclo:**
  - indicador químico não conforme, ou biológico já positivo, reprova a carga e os kits voltam a "sujo";
  - caso contrário a carga é liberada, os kits ficam esterilizados com a validade calculada.
  - O biológico pode ficar pendente na liberação (resultado de 24–48 h), e o painel mostra as cargas com biológico pendente.
- **Uso no paciente:** só kit esterilizado e dentro da validade (`KIT_NAO_ESTERIL`, `KIT_VENCIDO`), num atendimento válido. O uso liga kit, carga e atendimento.
- **Biológico positivo (recolhimento):**
  - a carga passa a "recolhida";
  - os kits da carga ainda guardados voltam a "sujo";
  - para cada paciente em que um kit da carga foi usado, abre-se uma notificação de segurança (categoria infecção, incidente sem dano) ligada ao atendimento, para o núcleo de segurança avaliar (ADR-022).
- **Indicadores:** kits disponíveis, sujos, em esterilização, em uso, vencidos e vencendo em 3 dias; cargas em processamento, biológico pendente e falhas nos últimos 30 dias.
- **Acesso:** toda a equipe. Aba **CME**, que liga Apoio → CME no menu.

## Consequências
- A rastreabilidade só vale se o uso for registrado no atendimento. O centro cirúrgico pode depois exigir o kit ao iniciar a cirurgia.
- O cadastro dos kits reais é feito pelo hospital na aba CME.
