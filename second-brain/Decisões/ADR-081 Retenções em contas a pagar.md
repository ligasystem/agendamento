---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, financeiro, contas-a-pagar, tributos, contabilidade]
---
# ADR-081: Retenções na fonte em contas a pagar

## Contexto
Ao pagar uma nota de serviço de pessoa jurídica (limpeza, vigilância, manutenção, consultoria, médico PJ), o hospital é responsável por reter e recolher tributos: IRRF, PIS/COFINS/CSLL, INSS na cessão de mão de obra e o ISS, conforme o município. Hoje o título entra pelo valor cheio. O financeiro desconta "na mão" no pagamento, e as guias são lançadas como contas avulsas sem ligação com as notas. A despesa fica errada na contabilidade e não há relatório para conferir com a EFD-Reinf e a DCTFWeb.

## Decisão
- **Nota com retenções:** `POST /payables` aceita `retencoes` (% por tributo: `irrf`, `csrf`, `inss`, `iss`, até 30%) e `emissao`.
  - O valor informado é o bruto. O título sai pelo líquido (`gross_amount` guarda o bruto) e cada retenção fica em `payable_withholdings`.
  - Só em parcela única (422 `RETENCAO_PARCELADA`). As retenções não podem consumir a nota (422).
  - IRRF e CSRF de até R$ 10 não são retidos e voltam em `retencoes_dispensadas`: Lei 9.430/96, art. 67, e Lei 10.833/03, art. 31, § 3º.
- **Competência do recolhimento:**
  - IRRF (DARF 1708) e PIS/COFINS/CSLL (DARF 5952): o mês do pagamento ao fornecedor. A nota ainda não paga aparece em "aguardando pagamento".
  - INSS e ISS: o mês de emissão da nota.
- **Guias** `POST /payables/withholdings/guides {competencia, tributos?, vencimentos?}`:
  - Um título de impostos por tributo, com as retenções ainda sem guia, marcado com `withholding_tax` e `withholding_competence`.
  - Vencimento sugerido:
    - federais: dia 20 do mês seguinte (último dia útil do 2º decêndio), antecipado no fim de semana;
    - ISS: dia 10, porque o calendário varia por município.
  - Retenção que chega depois da guia (pagamento com data retroativa) vai numa guia complementar (`-C1`).
  - Advisory lock contra duas gerações simultâneas. Uma auditoria `guia_retencao` por guia.
- **Cancelamentos:**
  - Guia cancelada: as retenções voltam a pendentes.
  - Nota cuja retenção está numa guia não cancelada → 409 `RETENCAO_EM_GUIA`.
  - Nota cancelada: as retenções deixam de valer.
- **Relatório** `GET /payables/withholdings?competencia` por tributo (retido, sem guia, guias), com cada nota, fornecedor e CNPJ. Planilha `.csv` para conferir com a EFD-Reinf e a DCTFWeb.
- **Contabilidade:**
  - Provisão da nota: D despesa da categoria pelo bruto, C fornecedores pelo líquido, C "Tributos retidos de terceiros a recolher" (2.1.03.002, chave `retencoes_recolher`).
  - Provisão da guia: D retidos a recolher, C fornecedores. O pagamento segue como os outros títulos.
  - Plano já carregado: "Completar plano padrão" cria a conta.
- **Custos:** o rateio usa o bruto da nota e não conta a guia (não é custo).
- **Honorários (ADR-080):** a apuração aceita `retencoes` para médico PJ. O extrato segue pelo bruto e o título pelo líquido.
- **Tela:** em Contas a pagar, os campos de retenção em "Nova conta" e o bruto e o retido em cada título. A seção "Retenções na fonte" tem competência, resumo por tributo, "Gerar guias" com o vencimento de cada uma e a planilha. Na apuração de honorários, IRRF, CSRF e ISS opcionais.

## Alternativas consideradas
- **Descontar no pagamento:** a despesa e o passivo ficariam errados até o pagamento, e o IRRF/CSRF não teria a base registrada.
- **Tabela de alíquotas por fornecedor ou serviço (código da LC 116):** mais automático, mas as hipóteses de retenção dependem do serviço, do regime do prestador (Simples Nacional não sofre CSRF) e do município. O financeiro informa as alíquotas que constam na nota.
- **Uma guia única por competência:** o pagamento com data retroativa depois da guia ficaria sem recolher. Por isso a guia complementar.
- **Calendário de feriados:** fora do escopo. Os vencimentos são sugestões editáveis.

## Consequências
- **Migration 070:** colunas em `payables` (`gross_amount`, `issued_on`, `withholding_tax`, `withholding_competence`) e a tabela `payable_withholdings`, com RLS e grants só para o app e o worker.
- **e2e 98z:**
  - 400 e 422;
  - nota com quatro retenções e dispensa de até R$ 10;
  - competência por emissão e por pagamento;
  - guias com vencimento padrão e informado;
  - 409 ao cancelar nota com guia;
  - guia cancelada devolve as retenções; guia complementar;
  - planilha;
  - lançamento contábil da provisão;
  - custos pelo bruto, sem a guia;
  - auditoria e RLS.
- Não gera o arquivo da EFD-Reinf nem a DCTFWeb: o relatório e a planilha servem para conferir o que o contador transmite.
