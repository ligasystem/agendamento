-- =====================================================================================
-- 066 · Contabilidade: retenção na fonte do repasse de convênio (ADR-070)
-- Nova origem de lançamento de integração: 'retencao_convenio' (D tributos retidos na fonte
-- a compensar, C bancos), gerada da conciliação do repasse líquido (ADR-069).
-- =====================================================================================
ALTER TABLE accounting_entries DROP CONSTRAINT IF EXISTS accounting_entries_origin_check;
ALTER TABLE accounting_entries ADD CONSTRAINT accounting_entries_origin_check
  CHECK (origin IN ('manual','contas_pagar_provisao','contas_pagar_pagamento','particular','convenio','depreciacao','retencao_convenio','estorno'));
