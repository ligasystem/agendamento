---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, faturamento, auditoria, glosas]
---
# ADR-021: Auditoria de contas antes do envio

## Contexto
A conta de convênio fica "faturada" no momento em que o atendimento é realizado. Ninguém a conferia antes de ir para a operadora: guia faltando, senha que nunca veio, autorização vencida, carteirinha ausente e exame sem laudo só apareciam depois, como glosa ([[ADR-014 Glosas e recursos]]).

## Decisão
- **Migration 021: `account_audits`.** Uma linha por conta, com:
  - a decisão do auditor (aprovada ou com pendência);
  - as pendências apontadas e a observação;
  - o retrato das verificações automáticas no momento da auditoria.
  
  A correção de guia e senha vai na própria conta e no log de auditoria.
- **Conta auditável:** atendimento de convênio realizado. Particular e SUS ficam de fora; o SUS segue pelo BPA/APAC.
- **Verificações automáticas, feitas sobre a conta como está agora:**
  - **erro:**
    - realizado sem autorização, ou com autorização negada;
    - sem guia;
    - autorização vencida na data do atendimento;
    - sem profissional executante (exceto exame de imagem, cujo executante é o médico do laudo);
    - infusão sem validação farmacêutica;
    - sem carteirinha, ou com carteirinha vencida;
  - **aviso:**
    - exame sem laudo liberado;
    - procedimento sem cobertura na tabela atual;
    - valor diferente da tabela atual;
    - paciente cadastrado hoje em outro convênio.
- **Decisão do auditor:**
  - **aprovar** uma conta com erro exige ressalva (observação de pelo menos 10 caracteres);
  - **pendência:** os erros automáticos entram junto com o que o auditor apontar.
  
  Reauditar é permitido e sobrescreve a decisão; o histórico fica no log.
- **Correção na auditoria:**
  - guia, senha e validade se corrigem na própria tela;
  - informar a senha de uma conta realizada sem autorização (ou negada) **fatura a conta**, que entra no saldo a receber.
- **Conta alterada depois da auditoria:** volta para "a revisar", sem que a decisão anterior se perca.
- **Efetividade:** a taxa de glosa das contas aprovadas é comparada à das não auditadas no mesmo período.
- **Acesso:** faturamento e admin. Aba **Auditoria de contas**, que liga Faturamento → Auditoria (Médica e de Contas) no menu.

## Consequências
- A auditoria não bloqueia o faturamento automático nem o Retorno: é conferência, não um portão. Um lote de envio que só aceite contas aprovadas fica para quando houver remessa TISS.
- A carteirinha passa a fazer falta na auditoria. Vale completar o cadastro dos pacientes de convênio.
