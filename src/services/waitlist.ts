import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { fmtLocal } from '../lib/format.js';
import { audit } from './audit.js';
import { getProcedure, resolveSpecialty } from './catalog.js';
import { enqueue } from './outbox.js';
import { resolvePatient } from './patients.js';

export const waitlistSchema = z.object({
  paciente: z.object({
    cpf: z.string().optional(), telefone: z.string().optional(), prontuario: z.string().optional(), id: z.string().uuid().optional(),
    nome: z.string().optional(), data_nascimento: z.string().optional(),
  }),
  tipo: z.enum(['consulta', 'exame', 'cirurgia', 'medicacao']),
  procedimento_id: z.string().optional(),
  especialidade: z.string().optional(),
  profissional_id: z.string().uuid().optional(),
  convenio_id: z.string().uuid().optional(),
  periodo_preferido: z.enum(['manha', 'tarde', 'qualquer']).default('qualquer'),
  data_desejada_inicio: z.string().optional(),
  data_desejada_fim: z.string().optional(),
  prioridade: z.enum(['urgente', 'alta', 'normal']).default('normal'),
  observacoes: z.string().max(500).optional(),
});

export async function addToWaitlist(db: Db, ctx: Ctx, body: z.infer<typeof waitlistSchema>) {
  const patient = await resolvePatient(db, ctx, body.paciente);
  const proc = body.procedimento_id ? await getProcedure(db, body.procedimento_id) : null;
  const specialtyId = body.especialidade ? await resolveSpecialty(db, body.especialidade) : proc?.specialty_id ?? null;
  // Prioridade "urgente" pelo bot é rebaixada para "alta" e sinalizada: triagem clínica é humana.
  const priority = ctx.isBot && body.prioridade === 'urgente' ? 'alta' : body.prioridade;

  const dup = await db.query(
    `SELECT id FROM waitlist WHERE patient_id = $1 AND type = $2 AND status IN ('aguardando','notificado')
       AND procedure_id IS NOT DISTINCT FROM $3 AND specialty_id IS NOT DISTINCT FROM $4`,
    [patient.id, body.tipo, proc?.id ?? null, specialtyId]);
  if (dup.rows[0]) return { id: dup.rows[0].id, ja_existente: true, status: 'aguardando' };

  const { rows } = await db.query(
    `INSERT INTO waitlist (tenant_id, patient_id, type, procedure_id, specialty_id, professional_id, insurer_id,
                           preferred_period, desired_from, desired_until, priority, source, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, status, priority, created_at`,
    [ctx.tenantId, patient.id, body.tipo, proc?.id ?? null, specialtyId, body.profissional_id ?? null,
     body.convenio_id ?? patient.insurer_id, body.periodo_preferido, body.data_desejada_inicio ?? null,
     body.data_desejada_fim ?? null, priority, ctx.origin, body.observacoes ?? null]);
  const w = rows[0];
  await audit(db, ctx, { entity: 'waitlist', entityId: w.id, action: 'inclusao', newStatus: 'aguardando',
                         reason: body.observacoes, diff: { prioridade: priority, solicitada: body.prioridade } });
  const position = (await db.query(
    `SELECT count(*)::int AS n FROM waitlist WHERE status = 'aguardando' AND type = $1
       AND (procedure_id IS NOT DISTINCT FROM $2) AND
       (CASE priority WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1 ELSE 2 END,created_at) <=
       (CASE $3::waitlist_priority WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1 ELSE 2 END, $4::timestamptz)`,
    [body.tipo, proc?.id ?? null, priority, w.created_at])).rows[0].n;
  await enqueue(db, ctx.tenantId, 'waitlist.added', {
    waitlist_id: w.id, paciente: { nome: patient.name, telefone: patient.phone_whatsapp },
    tipo: body.tipo, procedimento: proc?.name ?? null, prioridade: priority, posicao: position });
  return {
    id: w.id, status: w.status, prioridade: priority, posicao_na_fila: position, ja_existente: false,
    aviso: priority !== body.prioridade ? 'Prioridade urgente requer triagem da equipe; registrada como alta e sinalizada.' : undefined,
  };
}

/**
 * Vaga liberada (cancelamento/falta/reagendamento): notifica até 3 candidatos compatíveis,
 * por prioridade e ordem de chegada. O agente de IA oferece a vaga via WhatsApp —
 * quem agendar primeiro leva (o slot continua protegido por lock + EXCLUDE).
 */
export async function notifyWaitlist(db: Db, ctx: Ctx, freed: {
  id: string; type: string; procedure_id: string; specialty_id: string | null; professional_id: string | null;
  start_at: Date; procedure_name: string;
}) {
  const { rows } = await db.query(
    `SELECT w.id, p.name, p.phone_whatsapp FROM waitlist w JOIN patients p ON p.id = w.patient_id
      WHERE w.status = 'aguardando' AND w.type = $1
        AND (w.procedure_id = $2 OR (w.procedure_id IS NULL AND w.specialty_id IS NOT DISTINCT FROM $3))
        AND (w.professional_id IS NULL OR w.professional_id = $4)
        AND (w.desired_until IS NULL OR w.desired_until >= ($5::timestamptz AT TIME ZONE $6)::date)
      ORDER BY CASE w.priority WHEN 'urgente' THEN 0 WHEN 'alta' THEN 1 ELSE 2 END, w.created_at
      LIMIT 3 FOR UPDATE OF w SKIP LOCKED`,
    [freed.type, freed.procedure_id, freed.specialty_id, freed.professional_id, freed.start_at, ctx.timezone]);
  for (const w of rows) {
    await db.query(`UPDATE waitlist SET status = 'notificado', notified_at = now() WHERE id = $1`, [w.id]);
    await audit(db, ctx, { entity: 'waitlist', entityId: w.id, action: 'notificacao_vaga', oldStatus: 'aguardando',
                           newStatus: 'notificado', reason: `Vaga liberada pelo agendamento ${freed.id}` });
    await enqueue(db, ctx.tenantId, 'waitlist.slot_available', {
      waitlist_id: w.id, paciente: { nome: w.name, telefone: w.phone_whatsapp },
      vaga: { procedimento_id: freed.procedure_id, procedimento: freed.procedure_name,
              inicio: freed.start_at.toISOString(), inicio_local: fmtLocal(freed.start_at, ctx.timezone) },
      acao_sugerida: 'Oferecer a vaga ao paciente; consultar GET /api/v1/availability e agendar com waitlist_id.',
    });
  }
  return rows.length;
}
