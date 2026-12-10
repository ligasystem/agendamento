---
tipo: decisao
status: aceita
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [adr, nfse, fiscal, iss, faturamento]
---
# ADR-087: NFS-e – controle com o Emissor Nacional

## Contexto
O hospital emite NFS-e pelo que recebe: do particular (o paciente ou o responsável financeiro) e das operadoras. Desde 2026 a NFS-e segue o padrão nacional (LC 214/2025), com o Emissor Nacional gratuito e uma API (Sefin Nacional) que recebe a DPS em XML assinado com certificado digital. O leiaute mudou duas vezes neste ano (NT 004 v2.0 e NT 009, obrigatória na produção em 01/12/2026). Enviar direto exigiria que cada clínica comprasse e instalasse um certificado A1 e que o sistema acompanhasse cada nota técnica. O projeto precisa continuar sem custo.

## Decisão
- **Controle aqui, emissão no Emissor Nacional:**
  - o LigaSystem monta a DPS (série e número próprios por hospital, sob trava), com tomador, discriminação, valores, ISS e retenções;
  - a tela "Emitir" mostra os campos na ordem do portal, prontos para copiar;
  - depois de emitir, o faturamento registra o número da NFS-e, a chave de acesso (50 dígitos) e a data.
- **Particular:**
  - entram as contas `particular_pago`, filtradas pela data do pagamento; uma DPS por conta;
  - várias contas numa DPS só pela escolha das contas, e só do mesmo paciente;
  - o tomador é o responsável financeiro (o mesmo da DMED, [[ADR-084 DMED]]) ou o próprio paciente; o nome do paciente vai na discriminação (dedução no IR);
  - sem CPF, a nota sai sem identificação do tomador, com aviso.
- **Convênio:**
  - entram as contas faturadas no período, numa DPS por operadora, com as guias na discriminação;
  - o tomador é a operadora, cujo CNPJ passa a ser cadastrado no convênio (sem ele, pendência `CONVENIO_SEM_CNPJ`);
  - o SUS não entra.
- **Valores:**
  - ISS pela alíquota configurada (MEI = 0; lucro presumido e real com mínimo de 2%, LC 116, art. 8º-A);
  - no convênio, ISS retido pelo tomador, IRRF e CSRF configuráveis (abaixo de R$ 10 não se retém); líquido calculado.
- **Competência e discriminação:**
  - a competência é a data do atendimento (fato gerador do ISS);
  - a discriminação traz o protocolo e a data, nunca o nome do procedimento (minimização, LGPD).
- **Cancelamento:**
  - a DPS pendente o faturamento descarta; a nota emitida só o admin cancela, com aviso para cancelar também no Emissor Nacional;
  - as contas voltam a ficar sem nota.
  - Cada conta fica em no máximo uma nota ativa (índice único parcial).
- **Estorno do recebimento no caixa:**
  - com nota emitida → 409 `NFSE_EMITIDA`;
  - com DPS pendente, a DPS é descartada junto.
- **Painel e livro:**
  - painel do mês: DPS pendentes, emitidas e valor, ISS a recolher e retido, IRRF/CSRF, contas do mês ainda sem nota e canceladas;
  - livro do mês em CSV (`;`, BOM) para o contador, com o CPF mascarado; a exportação fica na auditoria.
- **Configuração** (admin): inscrição municipal, município IBGE, regime, alíquota, código de tributação nacional (padrão 04.01.01, medicina), NBS, série, descrição padrão e as retenções do convênio.
- **Tela:** aba "NFS-e" (faturamento e admin), e o CNPJ da operadora na edição do convênio.

## Alternativas consideradas
- **Envio direto à Sefin Nacional com certificado A1:** automático, mas cada clínica compraria o certificado (cerca de R$ 150 a 300 por ano), e o leiaute ainda está mudando. Fica para quando um cliente pedir; a DPS montada aqui já tem os dados do XML.
- **Integradores pagos (APIs de NFS-e):** custo por nota, fora da regra de custo zero.
- **Gerar a nota automaticamente no pagamento:** muitas clínicas emitem por lote ou só quando o paciente pede; a geração por período, com prévia, dá controle.

## Consequências
- **Migration 076:**
  - `tenant_nfse`, `service_invoices` (CPF/CNPJ do tomador cifrado com `pii_enc`) e `service_invoice_items`, com RLS;
  - coluna `insurers.cnpj`.
- **e2e 98zf:**
  - 403, a simulação sem configuração e a configuração (alíquota mínima, IBGE);
  - DPS com duas contas, por período e repetida (422/409), e os dados para o emissor (CPF do responsável, sem o procedimento);
  - emissão (data futura, antes da competência, chave curta, chave repetida, aviso de CNPJ), cancelamento (403 e admin) e descarte;
  - convênio sem e com CNPJ e as retenções;
  - estorno com DPS pendente e com nota emitida;
  - painel, livro CSV, auditoria e RLS.
- **Em produção:** o admin preenche a configuração com o contador e o CNPJ das operadoras.
