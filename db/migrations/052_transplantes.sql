-- Transplantes: lista de espera, ofertas da central, transplante e seguimento (ADR-052).
-- transplant_candidates: inscrição TX-AAAA-NNNNNN do paciente por órgão (tipo sanguíneo, PRA, HLA, RGCT da central,
--   início da diálise para rim, soro da soroteca), situação ativo, semiativo, transplantado ou removido.
-- transplant_offers: oferta OF-AAAA-NNNNNN da central (doador falecido): órgão, quantidade, ABO e idade do doador, clampeamento.
-- transplant_evaluations: candidatos avaliados na oferta: prova cruzada, aceite ou recusa com motivo.
-- transplant_procedures: transplante (doador falecido pela oferta aceita, ou doador vivo), isquemia fria, cirurgião, função tardia.
-- transplant_followups: consultas de seguimento (creatinina, tacrolimo, rejeição, diálise, situação do enxerto).

CREATE TABLE IF NOT EXISTS transplant_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  patient_id uuid NOT NULL,
  organ text NOT NULL CHECK (organ IN ('rim','figado','coracao','pulmao','pancreas','rim_pancreas')),
  abo text NOT NULL CHECK (abo IN ('O','A','B','AB')),
  pra int NOT NULL DEFAULT 0 CHECK (pra BETWEEN 0 AND 100),
  hla text,
  rgct text NOT NULL,
  listed_on date NOT NULL,
  dialysis_since date,
  priority boolean NOT NULL DEFAULT false,
  priority_reason text,
  serum_collected_on date,
  physician text NOT NULL,
  status text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','semiativo','transplantado','removido')),
  status_reason text,
  status_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code), UNIQUE (tenant_id, rgct),
  CHECK (NOT priority OR priority_reason IS NOT NULL),
  CHECK (status IN ('ativo','transplantado') OR status_reason IS NOT NULL),
  CHECK (organ NOT IN ('rim','rim_pancreas') OR dialysis_since IS NOT NULL),
  FOREIGN KEY (tenant_id, patient_id) REFERENCES patients(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS transplant_candidates_open_uq ON transplant_candidates (tenant_id, patient_id, organ) WHERE status IN ('ativo','semiativo');
CREATE INDEX IF NOT EXISTS transplant_candidates_patient_idx ON transplant_candidates (patient_id);
CREATE INDEX IF NOT EXISTS transplant_candidates_list_idx ON transplant_candidates (tenant_id, organ, status);

CREATE TABLE IF NOT EXISTS transplant_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL,
  donor_ref text NOT NULL,
  organ text NOT NULL CHECK (organ IN ('rim','figado','coracao','pulmao','pancreas','rim_pancreas')),
  quantity int NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 2),
  donor_abo text NOT NULL CHECK (donor_abo IN ('O','A','B','AB')),
  donor_age int NOT NULL CHECK (donor_age BETWEEN 0 AND 100),
  donor_cause text,
  donor_hospital text,
  cross_clamp_at timestamptz,
  status text NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','encerrada')),
  close_note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, code), UNIQUE (tenant_id, donor_ref, organ)
);

CREATE TABLE IF NOT EXISTS transplant_evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  offer_id uuid NOT NULL,
  candidate_id uuid NOT NULL,
  crossmatch text NOT NULL DEFAULT 'nao_se_aplica' CHECK (crossmatch IN ('pendente','negativo','positivo','nao_se_aplica')),
  decision text NOT NULL DEFAULT 'em_avaliacao' CHECK (decision IN ('em_avaliacao','aceito','recusado')),
  refusal_reason text CHECK (refusal_reason IN ('prova_cruzada_positiva','orgao_inadequado','paciente_sem_condicao','paciente_nao_localizado','paciente_recusou','logistica','outros')),
  note text,
  decided_by text,
  decided_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, offer_id, candidate_id),
  CHECK (decision <> 'recusado' OR refusal_reason IS NOT NULL),
  CHECK (decision = 'em_avaliacao' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  FOREIGN KEY (tenant_id, offer_id) REFERENCES transplant_offers(tenant_id, id),
  FOREIGN KEY (tenant_id, candidate_id) REFERENCES transplant_candidates(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS transplant_evaluations_candidate_idx ON transplant_evaluations (candidate_id);

CREATE TABLE IF NOT EXISTS transplant_procedures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  candidate_id uuid NOT NULL,
  evaluation_id uuid,
  donor_type text NOT NULL CHECK (donor_type IN ('falecido','vivo')),
  living_donor_relation text,
  performed_on date NOT NULL,
  cold_ischemia_hours numeric(4,1) CHECK (cold_ischemia_hours BETWEEN 0 AND 72),
  surgeon text NOT NULL,
  notes text,
  delayed_graft_function boolean NOT NULL DEFAULT false,
  graft_status text NOT NULL DEFAULT 'funcionante' CHECK (graft_status IN ('funcionante','perda','obito')),
  graft_status_on date,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK ((donor_type = 'falecido') = (evaluation_id IS NOT NULL)),
  CHECK (donor_type <> 'vivo' OR living_donor_relation IS NOT NULL),
  CHECK (graft_status = 'funcionante' OR graft_status_on IS NOT NULL),
  FOREIGN KEY (tenant_id, candidate_id) REFERENCES transplant_candidates(tenant_id, id),
  FOREIGN KEY (tenant_id, evaluation_id) REFERENCES transplant_evaluations(tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS transplant_procedures_candidate_uq ON transplant_procedures (tenant_id, candidate_id);
CREATE UNIQUE INDEX IF NOT EXISTS transplant_procedures_evaluation_uq ON transplant_procedures (tenant_id, evaluation_id) WHERE evaluation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS transplant_followups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  procedure_id uuid NOT NULL,
  seen_on date NOT NULL,
  creatinine numeric(4,2) CHECK (creatinine BETWEEN 0.1 AND 30),
  tacrolimus numeric(4,1) CHECK (tacrolimus BETWEEN 0 AND 60),
  rejection text NOT NULL DEFAULT 'nao' CHECK (rejection IN ('nao','suspeita','confirmada')),
  needed_dialysis boolean NOT NULL DEFAULT false,
  infection text,
  graft_status text NOT NULL DEFAULT 'funcionante' CHECK (graft_status IN ('funcionante','perda','obito')),
  notes text NOT NULL,
  professional text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, procedure_id) REFERENCES transplant_procedures(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS transplant_followups_procedure_idx ON transplant_followups (procedure_id, seen_on);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['transplant_candidates', 'transplant_offers', 'transplant_evaluations', 'transplant_procedures'] LOOP
    BEGIN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()', t || '_touch', t);
    EXCEPTION WHEN duplicate_object THEN NULL; END;
  END LOOP;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['transplant_candidates', 'transplant_offers', 'transplant_evaluations', 'transplant_procedures', 'transplant_followups'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = t AND policyname = 'tenant_isolation') THEN
      EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON transplant_candidates, transplant_offers, transplant_evaluations, transplant_procedures TO ligasystem_app, ligasystem_worker;
GRANT SELECT, INSERT ON transplant_followups TO ligasystem_app, ligasystem_worker;

DO $$
DECLARE r text; t text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      FOREACH t IN ARRAY ARRAY['transplant_candidates', 'transplant_offers', 'transplant_evaluations', 'transplant_procedures', 'transplant_followups'] LOOP
        EXECUTE format('REVOKE ALL ON %I FROM %I', t, r);
      END LOOP;
    END IF;
  END LOOP;
END $$;
