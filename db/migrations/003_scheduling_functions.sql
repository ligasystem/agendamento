-- =====================================================================
-- LigaSystem — 003: funções de agenda
-- Uma ÚNICA definição de "conflito", usada tanto pela consulta de disponibilidade
-- quanto pela revalidação sob lock na transação de agendamento.
-- Executa como invoker → RLS do tenant corrente se aplica.
-- =====================================================================
CREATE FUNCTION slot_conflicts(
  p_type appointment_type, p_prof uuid, p_room uuid, p_eq uuid, p_chair uuid,
  p_start timestamptz, p_end timestamptz,
  p_patient uuid DEFAULT NULL, p_encaixe boolean DEFAULT false, p_ignore uuid DEFAULT NULL
) RETURNS text[] LANGUAGE sql STABLE AS $$
  WITH busy AS (
    SELECT a.* FROM appointments a
     WHERE a.status IN ('agendado','confirmado','em_atendimento')
       AND tstzrange(a.start_at, a.end_at) && tstzrange(p_start, p_end)
       AND a.id IS DISTINCT FROM p_ignore
  )
  SELECT array_remove(ARRAY[
    CASE WHEN p_prof IS NOT NULL AND NOT p_encaixe AND EXISTS
      (SELECT 1 FROM busy a WHERE a.professional_id = p_prof AND a.subtype <> 'encaixe') THEN 'profissional' END,
    CASE WHEN p_chair IS NULL AND p_type <> 'consulta' AND EXISTS
      (SELECT 1 FROM busy a WHERE a.room_id = p_room AND a.chair_id IS NULL AND a.type <> 'consulta') THEN 'sala' END,
    CASE WHEN p_eq IS NOT NULL AND EXISTS
      (SELECT 1 FROM busy a WHERE a.equipment_id = p_eq) THEN 'equipamento' END,
    CASE WHEN p_chair IS NOT NULL AND EXISTS
      (SELECT 1 FROM busy a WHERE a.chair_id = p_chair) THEN 'poltrona' END,
    CASE WHEN p_patient IS NOT NULL AND EXISTS
      (SELECT 1 FROM busy a WHERE a.patient_id = p_patient) THEN 'paciente' END,
    CASE WHEN EXISTS (SELECT 1 FROM schedule_blocks b
                       WHERE b.period && tstzrange(p_start, p_end)
                         AND (b.professional_id = p_prof OR b.room_id = p_room OR b.equipment_id = p_eq)) THEN 'bloqueio_agenda' END
  ], NULL)
$$;

-- Leito livre para o pós-operatório (período em dias a partir do fim da cirurgia)
CREATE FUNCTION free_bed(p_kind bed_kind, p_from timestamptz, p_days int)
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT b.id FROM beds b
   WHERE b.kind = p_kind AND b.active
     AND NOT EXISTS (SELECT 1 FROM bed_reservations r
                      WHERE r.bed_id = b.id AND r.status <> 'liberado'
                        AND r.period && tstzrange(p_from, p_from + make_interval(days => greatest(p_days, 1))))
   ORDER BY b.code LIMIT 1
$$;

GRANT EXECUTE ON FUNCTION slot_conflicts, free_bed, next_protocol, current_tenant TO ligasystem_app;
