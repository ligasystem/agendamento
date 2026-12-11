---
tipo: decisao
status: aceita
data: 2026-12-11
projeto: "[[LigaSystem]]"
tags: [adr, comissao, financeiro, parceiros, folha]
---
# ADR-093: Comissões de equipe e parceiros

## Contexto
Hospitais e clínicas pagam comissão a dois grupos:
- funcionários que vendem atendimentos particulares (recepção, comercial: check-up, pacotes);
- parceiros que indicam pacientes (empresas, corretoras, agências).

Hoje isso é feito numa planilha: não se sabe qual atendimento gerou qual comissão, a comissão de venda estornada continua paga e a do funcionário não passa pela folha.

O repasse ao médico já existe: são os honorários ([[ADR-080 Honorários médicos]]). Pagar o médico por encaminhar paciente é vedado pelo Código de Ética Médica (Resolução CFM 2.217/2018, arts. 59 e 69). Pela CLT (art. 457, § 1º), a comissão do empregado integra o salário e paga INSS e FGTS, então não pode sair como título avulso.

## Decisão
- **Comissionado** (admin): funcionário ou parceiro não médico.
  - O parceiro pode ter um código de indicação (letras e números, gravado em maiúsculas, único) e um fornecedor, que vai para o título.
  - Nome repetido ou código repetido → 409.
  - O cadastro avisa que médico não é comissionado por encaminhamento.
- **Regra** (admin): % do recebido (até 50%) ou valor fixo por venda paga.
  - O procedimento é opcional e a regra tem vigência.
  - Vale a regra do procedimento e, sem ela, a geral; entre regras iguais, a de vigência mais recente até a data do atendimento.
  - Regra não se edita: encerra-se e cria-se outra. Regra repetida → 409.
- **Atribuição:** só para conta particular (sem convênio) e não cancelada. Cada conta tem um comissionado.
  - Quem atribui:
    - a recepção ou o faturamento, pelo protocolo ou pela conta;
    - o bot do WhatsApp, com o código de indicação.
  - A origem fica como "indicação" (código ou parceiro) ou "venda" (funcionário).
  - A atribuição só pode ser removida antes da apuração.
- **Apuração do mês** (faturamento):
  - Base: o recebido até o fim do mês (conta particular paga) menos o que já foi apurado. Assim, o estorno do pagamento vira desconto, calculado pela mesma regra do que foi pago.
  - O parceiro recebe um título em contas a pagar: categoria serviços, documento `COM-AAAA-MM`, retenções opcionais se for PJ. O vencimento é obrigatório.
  - O funcionário recebe um extrato com destino "folha", sem título. Depois o faturamento marca a apuração como "lançada na folha".
  - Cada comissionado tem uma apuração fechada por competência; pedir de novo → 409. Total ≤ 0 fica para o mês seguinte. Uma trava por hospital impede duas apurações ao mesmo tempo.
- **Cancelar** (admin):
  - cancela o título ainda aberto e devolve as contas para a próxima apuração;
  - se o título já foi pago ou a apuração já foi lançada na folha → 409, e a correção entra na próxima apuração.
- **Prévia** por comissionado, com os itens e as vendas pagas sem regra.
- **Auditoria:** cadastro, alteração, regra, encerramento, atribuição, remoção, apuração, folha e cancelamento.
- **Tela:** aba "Comissões".
  - Recepção, faturamento e admin veem as atribuições do mês e os comissionados.
  - A prévia e as apurações aparecem só para o faturamento; o cadastro e as regras, só para o admin.

## Alternativas consideradas
- **Reaproveitar os honorários:** a base é outra (só particular e só recebido), o destino é outro (folha para o funcionário) e o beneficiário não é profissional de saúde. Misturar abriria a porta para comissão de encaminhamento a médico.
- **Lançar a comissão do funcionário em contas a pagar (categoria pessoal):** pagaria por fora da folha, sem INSS e FGTS, o que é passivo trabalhista. A folha continua no sistema de folha do contador; aqui sai o extrato.
- **Comissão sobre o valor previsto (produção):** pagaria vendas não recebidas e exigiria estornar comissão de calote. Sobre o recebido, a regra é simples e o estorno se resolve sozinho.

## Consequências
- **Migration 082:** `commission_agents`, `commission_rules`, `commission_attributions`, `commission_statements` e `commission_items`, com RLS.
- **API:** `/api/v1/comissoes/...` (comissionados, regras, atribuições, prévia, apurações, folha e cancelamento).
- **e2e 98zl:**
  - permissões; nome e código repetidos;
  - regras (geral, fixa por procedimento, limite de 50%, repetida);
  - atribuição pelo bot com código e pela recepção; convênio, já atribuída, código inválido;
  - prévia com "sem regra"; vencimento obrigatório; título e folha; não duplicar;
  - remoção bloqueada depois de apurada; folha;
  - estorno como desconto; cancelamento devolvendo as contas; nova apuração e extrato;
  - auditoria e RLS.
- **LigaZap:** pode atribuir a indicação pelo código que o paciente informar na conversa.
- **Em produção:** o admin cadastra comissionados e regras, conforme o contrato com cada parceiro e a política de comissão validada pelo RH ou pelo contador.
