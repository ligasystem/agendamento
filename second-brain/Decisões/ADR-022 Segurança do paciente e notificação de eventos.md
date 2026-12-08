---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, seguranca-do-paciente, rdc-36, notivisa]
---
# ADR-022: Segurança do paciente e notificação de eventos

## Contexto
A RDC 36/2013 exige um Núcleo de Segurança do Paciente que receba notificações de incidentes, investigue e notifique os eventos adversos à ANVISA (Notivisa). Num hospital oncológico pesam em especial erro de medicação e quimioterapia, extravasamento de vesicante, queda e identificação do paciente. Não havia onde registrar nada disso.

## Decisão
- **Migration 022:** tabelas `safety_events` (o evento, a análise e a notificação à ANVISA) e `safety_actions` (o plano de ação). RLS por tenant e nada exposto ao PostgREST.
- **Quem notifica:** qualquer pessoa da equipe (recepção, farmácia, faturamento, admin). Basta informar:
  - quando e onde aconteceu;
  - a categoria;
  - a classificação: quase erro, incidente sem dano ou evento adverso;
  - o dano, obrigatório e permitido só no evento adverso: leve, moderado, grave ou óbito;
  - a descrição e a ação imediata.
  
  O paciente é opcional, pelo protocolo do atendimento ou pelo CPF. O código segue o formato EV-AAAA-000001.
- **Não punitiva:**
  - o nome de quem notificou só aparece para o admin, na tela e no log de auditoria;
  - para o resto da equipe, o `/audit` devolve o autor vazio nos eventos de segurança;
  - não há notificação anônima: o registro de quem fez o quê continua existindo, para fins legais, e fica visível só para o admin.
- **Núcleo de segurança = admin:**
  - analisa: causa raiz, fatores contribuintes e se o paciente ou a família foi comunicado;
  - reclassifica a gravidade;
  - monta o plano de ação (responsável e prazo);
  - registra o protocolo do Notivisa;
  - conclui ou descarta, este com motivo.
- **Prazo do Notivisa:**
  - óbito: 72 horas;
  - demais eventos adversos: 15º dia útil do mês seguinte (fim de semana descontado, feriado não);
  - recalculado se a gravidade mudar antes do registro.
- **Concluir exige:**
  - causa raiz;
  - nenhuma ação pendente;
  - no evento adverso, o protocolo do Notivisa e a informação de se o paciente foi comunicado.
- **Descarte:** um evento já notificado à ANVISA não pode ser descartado.
- **Indicadores:**
  - eventos abertos e aguardando análise;
  - Notivisa atrasada ou vencendo em 3 dias;
  - ações atrasadas;
  - notificações e quase erros no ano;
  - dias sem evento grave;
  - eventos por categoria.
- Aba **Segurança do paciente**, que liga Apoio → Segurança do Paciente no menu.

## Consequências
- O envio ao Notivisa continua manual, no portal da ANVISA; o sistema controla o prazo e guarda o protocolo.
- Não há papel próprio de "qualidade": o núcleo usa o admin. Se o hospital precisar separar, entra um papel novo depois.
