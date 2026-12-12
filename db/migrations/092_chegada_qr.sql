-- =====================================================================================
-- 092 · Chegada por QR code (ADR-104)
-- O paciente confirma a chegada pelo portal e recebe a senha do painel de chamada (ADR-099). A prova de que ele está no
-- hospital é o código que a TV mostra (QR e 6 letras), derivado do painel e da hora: muda a cada 5 minutos e vale por 15.
-- Só as TVs em que o admin ligou a chegada pelo portal mostram o código. A senha registra o canal da chegada.
-- =====================================================================================
ALTER TABLE call_panels ADD COLUMN IF NOT EXISTS self_checkin boolean NOT NULL DEFAULT false;
ALTER TABLE queue_tickets ADD COLUMN IF NOT EXISTS checkin_channel text NOT NULL DEFAULT 'recepcao';
DO $$ BEGIN
  ALTER TABLE queue_tickets ADD CONSTRAINT queue_tickets_checkin_channel_chk CHECK (checkin_channel IN ('recepcao','portal'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- os painéis ativos com a chegada pelo portal ligada (para conferir o código digitado ou lido no QR)
CREATE INDEX IF NOT EXISTS call_panels_chegada_idx ON call_panels (tenant_id) WHERE self_checkin AND revoked_at IS NULL;
