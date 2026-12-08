---
tipo: decisao
status: aceita
data: 2026-12-08
projeto: "[[LigaSystem]]"
tags: [adr, convenios, cobertura, faturamento]
---
# ADR-019: Cadastro de convênios e cobertura pelo painel

## Contexto
Convênios, planos e regras de cobertura (`insurers`, `insurance_plans`, `coverage_rules`) só entravam pelo importador
(`npm run tenant:import`). Incluir um convênio novo, o SUS (exigido pelo [[ADR-017 SUS BPA a partir dos atendimentos realizados]])
ou mudar um valor negociado dependia de quem roda o script.

## Decisão
- Aba **Convênios** (Faturamento → Administração de Contratos), para faturamento e admin:
  - cadastro de convênio ou SUS, com nome único sem diferenciar maiúsculas, registro ANS de 6 dígitos e um único SUS ativo;
  - planos com nome único no convênio;
  - editar, desativar e reativar o convênio;
  - o Particular é fixo, porque o preço vem do procedimento.
- **Tabela de cobertura por procedimento:**
  - campos: coberto, autorização e prazo, valor negociado (vazio = preço particular) e coparticipação;
  - a **regra geral** do convênio vale para todos os planos;
  - um plano pode ter **regra própria**, que tem precedência, e voltar a seguir a geral;
  - procedimento não coberto não guarda autorização, prazo, valor nem coparticipação;
  - a tela mostra o que vale hoje e envia só as linhas que mudaram.
- **Migration 020:** `GRANT DELETE ON coverage_rules` ao papel da API, só para remover a regra própria de um plano.
  Não há outra exclusão (o convênio é desativado, nunca apagado), e toda mudança vai para a auditoria do convênio.
- **Desativar** recusa novos agendamentos com o convênio (o financeiro já trata convênio inativo como inválido) e
  avisa quantos pacientes o têm no cadastro. O histórico fica intacto.
- O tipo (convênio/SUS) não muda depois do cadastro: glosas, BPA e retorno dependem dele.

## Consequências
- O importador continua valendo para a carga inicial; o painel cuida do dia a dia.
- Não há vigência por data nem versões da tabela (ex.: reajuste a partir de 1º/jan): a mudança vale para os novos
  agendamentos, e o valor já previsto nos agendamentos existentes não é recalculado.
- Tabelas de referência (TUSS/CBHPM com deflator) ficam fora: o valor é informado por procedimento.
