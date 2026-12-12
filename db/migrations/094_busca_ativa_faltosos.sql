-- =====================================================================================
-- 094 · Busca ativa de faltosos (ADR-106)
-- A falta (agendamento "faltou") vira trabalho da recepção: as tentativas de contato e o desfecho ficam neste registro,
-- que só recebe linhas novas (o gatilho recusa alterar). A situação de cada falta é calculada: remarcado quando o
-- paciente tem um agendamento novo do mesmo procedimento, marcado depois da falta; encerrado com o desfecho; senão,
-- pendente ou em contato.
-- =====================================================================================
CREATE TABLE IF NOT EXISTS no_show_actions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  appointment_id  uuid NOT NULL,
  patient_id      uuid NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('tentativa','desfecho')),
  channel         text CHECK (channel IN ('telefone','whatsapp','presencial')),
  result          text CHECK (result IN ('sem_resposta','recado','contato')),
  outcome         text CHECK (outcome IN ('desistiu','outro_servico','internado','obito','sem_contato')),
  notes           text CHECK (notes IS NULL OR length(notes) BETWEEN 3 AND 1000),
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (kind <> 'tentativa' OR (channel IS NOT NULL AND result IS NOT NULL AND outcome IS NULL)),
  CHECK (kind <> 'desfecho' OR (outcome IS NOT NULL AND notes IS NOT NULL AND channel IS NULL AND result IS NULL)),
  FOREIGN KEY (tenant_id, appointment_id) REFERENCES appointments(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS no_show_actions_agendamento_idx ON no_show_actions (tenant_id, appointment_id, created_at);
-- um desfecho por falta
CREATE UNIQUE INDEX IF NOT EXISTS no_show_actions_um_desfecho_uq ON no_show_actions (tenant_id, appointment_id) WHERE kind = 'desfecho';
-- as faltas recentes (a lista da busca ativa parte daqui)
CREATE INDEX IF NOT EXISTS appointments_faltas_idx ON appointments (tenant_id, start_at DESC) WHERE status = 'faltou';

-- registro de contato não se altera
CREATE OR REPLACE FUNCTION no_show_actions_imutavel() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'registro da busca ativa não pode ser alterado' USING ERRCODE = 'check_violation';
END $$;
DROP TRIGGER IF EXISTS no_show_actions_imutavel ON no_show_actions;
CREATE TRIGGER no_show_actions_imutavel BEFORE UPDATE ON no_show_actions FOR EACH ROW EXECUTE FUNCTION no_show_actions_imutavel();

ALTER TABLE no_show_actions ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON no_show_actions USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- só leitura e inclusão: o registro é um diário
GRANT SELECT, INSERT ON no_show_actions TO ligasystem_app;
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON no_show_actions FROM %I', r);
    END IF;
  END LOOP;
END $$;
