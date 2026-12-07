-- =====================================================================
-- LigaSystem — 006: índices de cobertura das FKs compostas (tenant_id, x)
-- Apontados pelo advisor de performance do Supabase (lint 0001). Evitam varredura
-- completa em DELETE/UPDATE do lado referenciado e aceleram os JOINs do catálogo.
-- (As FKs só de tenant_id em inventory_movements e webhook_outbox ficam cobertas
--  pelos índices compostos abaixo, que começam por tenant_id.)
-- O número 005 está reservado para db/supabase/005_rename_ligasystem.sql.
-- =====================================================================
CREATE INDEX IF NOT EXISTS appointments_tenant_id_procedure_id_fk_idx ON appointments (tenant_id, procedure_id);
CREATE INDEX IF NOT EXISTS appointments_tenant_id_specialty_id_fk_idx ON appointments (tenant_id, specialty_id);
CREATE INDEX IF NOT EXISTS appointments_tenant_id_therapy_protocol_id_fk_idx ON appointments (tenant_id, therapy_protocol_id);
CREATE INDEX IF NOT EXISTS bed_reservations_tenant_id_appointment_id_fk_idx ON bed_reservations (tenant_id, appointment_id);
CREATE INDEX IF NOT EXISTS coverage_rules_tenant_id_plan_id_fk_idx ON coverage_rules (tenant_id, plan_id);
CREATE INDEX IF NOT EXISTS coverage_rules_tenant_id_procedure_id_fk_idx ON coverage_rules (tenant_id, procedure_id);
CREATE INDEX IF NOT EXISTS equipments_tenant_id_room_id_fk_idx ON equipments (tenant_id, room_id);
CREATE INDEX IF NOT EXISTS financial_records_tenant_id_insurer_id_fk_idx ON financial_records (tenant_id, insurer_id);
CREATE INDEX IF NOT EXISTS financial_records_tenant_id_patient_id_fk_idx ON financial_records (tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS insurance_plans_tenant_id_insurer_id_fk_idx ON insurance_plans (tenant_id, insurer_id);
CREATE INDEX IF NOT EXISTS inventory_movements_tenant_id_inventory_item_id_fk_idx ON inventory_movements (tenant_id, inventory_item_id);
CREATE INDEX IF NOT EXISTS inventory_reservations_tenant_id_inventory_item_id_fk_idx ON inventory_reservations (tenant_id, inventory_item_id);
CREATE INDEX IF NOT EXISTS patients_tenant_id_insurer_id_fk_idx ON patients (tenant_id, insurer_id);
CREATE INDEX IF NOT EXISTS patients_tenant_id_plan_id_fk_idx ON patients (tenant_id, plan_id);
CREATE INDEX IF NOT EXISTS procedure_items_tenant_id_inventory_item_id_fk_idx ON procedure_items (tenant_id, inventory_item_id);
CREATE INDEX IF NOT EXISTS procedures_tenant_id_preparo_id_fk_idx ON procedures (tenant_id, preparo_id);
CREATE INDEX IF NOT EXISTS procedures_tenant_id_specialty_id_fk_idx ON procedures (tenant_id, specialty_id);
CREATE INDEX IF NOT EXISTS professionals_tenant_id_specialty_id_fk_idx ON professionals (tenant_id, specialty_id);
CREATE INDEX IF NOT EXISTS protocol_items_tenant_id_inventory_item_id_fk_idx ON protocol_items (tenant_id, inventory_item_id);
CREATE INDEX IF NOT EXISTS schedule_blocks_tenant_id_equipment_id_fk_idx ON schedule_blocks (tenant_id, equipment_id);
CREATE INDEX IF NOT EXISTS schedule_blocks_tenant_id_professional_id_fk_idx ON schedule_blocks (tenant_id, professional_id);
CREATE INDEX IF NOT EXISTS schedule_blocks_tenant_id_room_id_fk_idx ON schedule_blocks (tenant_id, room_id);
CREATE INDEX IF NOT EXISTS schedule_templates_tenant_id_equipment_id_fk_idx ON schedule_templates (tenant_id, equipment_id);
CREATE INDEX IF NOT EXISTS schedule_templates_tenant_id_professional_id_fk_idx ON schedule_templates (tenant_id, professional_id);
CREATE INDEX IF NOT EXISTS schedule_templates_tenant_id_room_id_fk_idx ON schedule_templates (tenant_id, room_id);
CREATE INDEX IF NOT EXISTS schedule_templates_tenant_id_specialty_id_fk_idx ON schedule_templates (tenant_id, specialty_id);
CREATE INDEX IF NOT EXISTS surgery_team_tenant_id_professional_id_fk_idx ON surgery_team (tenant_id, professional_id);
CREATE INDEX IF NOT EXISTS therapy_protocols_tenant_id_procedure_id_fk_idx ON therapy_protocols (tenant_id, procedure_id);
CREATE INDEX IF NOT EXISTS waitlist_tenant_id_patient_id_fk_idx ON waitlist (tenant_id, patient_id);
CREATE INDEX IF NOT EXISTS waitlist_tenant_id_procedure_id_fk_idx ON waitlist (tenant_id, procedure_id);
CREATE INDEX IF NOT EXISTS waitlist_tenant_id_professional_id_fk_idx ON waitlist (tenant_id, professional_id);
CREATE INDEX IF NOT EXISTS waitlist_tenant_id_specialty_id_fk_idx ON waitlist (tenant_id, specialty_id);
CREATE INDEX IF NOT EXISTS webhook_outbox_tenant_id_subscription_id_fk_idx ON webhook_outbox (tenant_id, subscription_id);
