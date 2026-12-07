-- =====================================================================================
-- 010 · Integração com o LigaZap (conector de API sem código)
-- O LigaZap chama /api/v1/ligazap/* e repete o envio até receber 2xx. A referência externa
-- (id da consulta ou do pedido no LigaZap) torna cada envio idempotente: um reenvio devolve o
-- mesmo agendamento em vez de criar outro. Também marca o que pode ser alterado pela integração.
-- =====================================================================================
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS external_ref text
  CHECK (external_ref IS NULL OR char_length(external_ref) BETWEEN 1 AND 120);
ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS external_ref text
  CHECK (external_ref IS NULL OR char_length(external_ref) BETWEEN 1 AND 120);

CREATE UNIQUE INDEX IF NOT EXISTS appointments_external_ref_uq ON appointments (tenant_id, external_ref) WHERE external_ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS waitlist_external_ref_uq ON waitlist (tenant_id, external_ref) WHERE external_ref IS NOT NULL;
