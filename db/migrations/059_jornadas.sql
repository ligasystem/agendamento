-- Agenda multidisciplinar (ADR-060).
-- care_pathways: jornada de atendimento com várias etapas (ex.: 1ª consulta de mama = mastologia → nutrição → psico-oncologia).
--   modo 'sequencial': uma etapa depois da outra, no mesmo dia, com espera máxima entre elas (max_gap_minutes).
--   modo 'conjunta': todas as etapas no mesmo horário, com profissionais diferentes (consulta conjunta).
-- appointment_groups: o conjunto de agendamentos de uma jornada para um paciente. Cada etapa continua sendo um agendamento
--   comum (conflitos, cobertura, estoque, lembretes e webhooks de sempre); o grupo só os liga e permite cancelar tudo junto.

CREATE TABLE care_pathways (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  code            text NOT NULL,
  name            text NOT NULL,
  mode            text NOT NULL CHECK (mode IN ('sequencial', 'conjunta')),
  max_gap_minutes int  NOT NULL DEFAULT 30 CHECK (max_gap_minutes BETWEEN 0 AND 240),
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, code)
);

CREATE TABLE care_pathway_steps (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  pathway_id   uuid NOT NULL,
  position     int  NOT NULL CHECK (position >= 1),
  procedure_id uuid NOT NULL,
  UNIQUE (pathway_id, position),
  FOREIGN KEY (tenant_id, pathway_id) REFERENCES care_pathways(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES procedures(tenant_id, id)
);
CREATE INDEX care_pathway_steps_procedure ON care_pathway_steps (tenant_id, procedure_id);

CREATE TABLE appointment_groups (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  pathway_id  uuid NOT NULL,
  patient_id  uuid NOT NULL,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, pathway_id) REFERENCES care_pathways(tenant_id, id),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients_data(tenant_id, id)
);
CREATE INDEX appointment_groups_pathway ON appointment_groups (tenant_id, pathway_id);
CREATE INDEX appointment_groups_patient ON appointment_groups (tenant_id, patient_id);

ALTER TABLE appointments ADD COLUMN group_id uuid;
ALTER TABLE appointments ADD FOREIGN KEY (tenant_id, group_id) REFERENCES appointment_groups(tenant_id, id);
CREATE INDEX appointments_group ON appointments (tenant_id, group_id) WHERE group_id IS NOT NULL;

DO $$
DECLARE t text; r text;
BEGIN
  FOREACH t IN ARRAY ARRAY['care_pathways', 'care_pathway_steps', 'appointment_groups'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('REVOKE ALL ON %I FROM %I', t, r); END IF;
    END LOOP;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON care_pathways, care_pathway_steps TO ligasystem_app;
GRANT SELECT, INSERT ON appointment_groups TO ligasystem_app;
GRANT SELECT ON care_pathways, care_pathway_steps, appointment_groups TO ligasystem_worker;
