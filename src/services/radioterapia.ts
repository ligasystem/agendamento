/**
 * Radioterapia: plano de tratamento (curso) com N frações diárias em dias úteis no acelerador linear.
 * Cada fração é um agendamento comum (tipo exame), criado pelo mesmo núcleo transacional da agenda
 * (conflitos, estoque, cobertura, financeiro, auditoria). O plano inteiro é tudo-ou-nada: se uma fração
 * falha por cobertura ou pendência financeira, nenhuma é criada.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { fmtLocal } from '../lib/format.js';
import { audit } from './audit.js';
import { getProcedure } from './catalog.js';
import { createAppointmentResumo, getAppointment, patientRefSchema, releaseAppointment, type Memo } from './appointments.js';
import { resolvePatient } from './patients.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const PENDENTE = ['agendado', 'confirmado', 'em_atendimento'];
const VALIDA = [...PENDENTE, 'realizado'];       // fração que conta para o plano

export const cursoSchema = z.object({
  paciente: patientRefSchema,
  procedimento: z.string().min(1, 'informe o procedimento (id ou código TUSS)'),
  profissional_id: z.string().uuid().optional(),
  cid: z.string().trim().toUpperCase().regex(/^[A-Z]\d{2}(\.?\d)?$/, 'CID-10 inválido (ex.: C50.9)'),
  tecnica: z.string().trim().max(40).optional(),
  regiao: z.string().trim().min(2, 'informe a região ou volume alvo').max(120),
  dose_total_gy: z.number().positive().max(100),
  fracoes: z.number().int().min(1).max(60),
  data_inicio: dia,
  horario: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM'),
  convenio_id: z.string().uuid().optional(),
  plano_id: z.string().uuid().optional(),
  aceita_particular: z.boolean().default(false),
  guia: z.object({ numero: z.string(), senha: z.string().optional(), validade: z.string().optional() }).optional(),
  observacoes: z.string().max(500).optional(),
});
export const suspenderSchema = z.object({ motivo: z.string().trim().min(3).max(300) });
export const listaCursosSchema = z.object({ situacao: z.enum(['ativo', 'suspenso', 'todos']).default('ativo') });

const proximoDia = (d: string) => new Date(Date.parse(d + 'T12:00:00Z') + 86_400_000).toISOString().slice(0, 10);
const isoDow = (d: string) => ((new Date(d + 'T12:00:00Z').getUTCDay() + 6) % 7) + 1;   // 1 = segunda
const hm = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const fmtHm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

interface Curso {
  id: string; patient_id: string; procedure_id: string; room_id: string; equipment_id: string | null;
  fractions: number; preferred_time: string; status: string;
}

/**
 * Agenda `quantas` frações a partir de `desde` (inclusive), numeradas a partir de `primeira`.
 * Dia sem grade do acelerador (fim de semana, feriado bloqueado) ou sem horário livre: a fração passa para o próximo dia útil.
 * No dia, tenta o horário preferido e depois o horário livre mais próximo dele dentro da grade.
 */
async function agendarFracoes(db: Db, ctx: Ctx, c: Curso, b: { quantas: number; desde: string; primeira: number; extras: Partial<z.infer<typeof cursoSchema>> }) {
  const p = await getProcedure(db, c.procedure_id);
  const dur = p.duration_minutes + p.turnover_minutes;
  const pref = hm(c.preferred_time.slice(0, 5));
  const criadas: { fracao: number; id: string; protocolo: string; inicio: string }[] = [];
  const deslocadas: { data: string; motivo: string }[] = [];
  let d = b.desde, n = b.primeira, tentativas = 0;
  const memo: Memo = new Map();
  // Grade do acelerador carregada uma vez; filtrada por dia da semana e validade a cada dia.
  const { rows: gradeToda } = await db.query(
    `SELECT weekday, valid_from::text AS de, valid_until::text AS ate, start_time::text AS ini, end_time::text AS fim, slot_minutes AS passo FROM schedule_templates
      WHERE active AND room_id = $1 AND appointment_type = 'exame' AND (procedure_ids IS NULL OR $2 = ANY(procedure_ids))`, [c.room_id, c.procedure_id]);

  while (criadas.length < b.quantas) {
    if (++tentativas > b.quantas * 2 + 60) throw new AppError(409, 'SEM_AGENDA_RADIOTERAPIA',
      `Não há horários suficientes no acelerador para ${b.quantas} fração(ões) a partir de ${b.desde.split('-').reverse().join('/')}.`);
    const grades = gradeToda.filter((g: any) => g.weekday === isoDow(d) && d >= g.de && (g.ate == null || d <= g.ate));
    if (!grades.length) { if (isoDow(d) <= 5) deslocadas.push({ data: d, motivo: 'sem grade do acelerador' }); d = proximoDia(d); continue; }

    // candidatos: horário preferido + cada slot da grade, do mais próximo ao mais distante do preferido
    const cand = new Set<number>([pref]);
    for (const g of grades) for (let t = hm(g.ini); t + dur <= hm(g.fim); t += g.passo) cand.add(t);
    const dentro = (t: number) => grades.some((g: any) => t >= hm(g.ini) && t + dur <= hm(g.fim));
    const ordem = [...cand].filter(dentro).sort((a, z) => Math.abs(a - pref) - Math.abs(z - pref) || a - z);

    // Todos os horários candidatos do dia numa consulta só, na ordem de preferência: vale o primeiro livre e no futuro.
    let inicio: Date | null = null;
    if (ordem.length) {
      const { rows: [r] } = await db.query(
        `SELECT s FROM (SELECT ($1::date + h::time) AT TIME ZONE $6 AS s, n FROM unnest($2::text[]) WITH ORDINALITY AS u(h, n)) x
          WHERE s > now() + interval '5 minutes' AND cardinality(slot_conflicts('exame', NULL, $3, $4, NULL, s, s + make_interval(mins => $5), $7)) = 0
          ORDER BY n LIMIT 1`,
        [d, ordem.map(fmtHm), c.room_id, c.equipment_id, dur, ctx.timezone, c.patient_id]);
      if (r) inicio = new Date(r.s);
    }
    if (!inicio) {
      const blq = (await db.query(
        `SELECT reason FROM schedule_blocks WHERE (room_id = $1 OR equipment_id = $2) AND NOT isempty(period)
            AND period && tstzrange(($3::date)::timestamp AT TIME ZONE $4, ($3::date + 1)::timestamp AT TIME ZONE $4)
          ORDER BY lower(period) LIMIT 1`, [c.room_id, c.equipment_id, d, ctx.timezone])).rows[0];
      deslocadas.push({ data: d, motivo: blq?.reason ?? 'acelerador ou paciente sem horário livre' }); d = proximoDia(d); continue;
    }

    const ap = await createAppointmentResumo(db, ctx, {
      procedimento_id: c.procedure_id, inicio: inicio.toISOString(), sala_id: c.room_id, equipamento_id: c.equipment_id ?? undefined,
      paciente: { id: c.patient_id }, aceita_particular: b.extras.aceita_particular ?? false,
      convenio_id: b.extras.convenio_id, plano_id: b.extras.plano_id, guia: b.extras.guia,
      observacoes: `Radioterapia: fração ${n}/${c.fractions}`,
    }, { silent: n > 1, memo });   // o paciente recebe a confirmação da 1ª fração; as demais vão no cronograma impresso
    await db.query(`UPDATE appointments SET radiotherapy_course_id = $2, fraction_number = $3 WHERE id = $1`, [ap.id, c.id, n]);
    criadas.push({ fracao: n, id: ap.id, protocolo: ap.protocolo, inicio: ap.inicio });
    n++; d = proximoDia(d);
  }
  return { criadas, deslocadas };
}

export async function criarCurso(db: Db, ctx: Ctx, b: z.infer<typeof cursoSchema>) {
  const p = await getProcedure(db, b.procedimento);
  if (p.exam_modality !== 'radioterapia')
    throw new AppError(422, 'PROCEDIMENTO_INVALIDO', `${p.name} não é um procedimento de radioterapia`);
  const eq = (await db.query(
    `SELECT e.id, e.room_id FROM equipments e JOIN rooms r ON r.id = e.room_id
      WHERE e.modality = 'radioterapia' AND e.active AND r.active ORDER BY e.name LIMIT 1`)).rows[0];
  if (!eq) throw new AppError(422, 'SEM_ACELERADOR', 'Nenhum acelerador linear ativo cadastrado');
  if (b.profissional_id && !(await db.query(`SELECT 1 FROM professionals WHERE id = $1 AND active`, [b.profissional_id])).rowCount)
    throw notFound('Profissional');
  const patient = await resolvePatient(db, ctx, b.paciente);

  const { rows: [c] } = await db.query(
    `INSERT INTO radiotherapy_courses (tenant_id, patient_id, procedure_id, room_id, equipment_id, professional_id, cid, technique,
        target, total_dose_gy, fractions, start_date, preferred_time, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [ctx.tenantId, patient.id, p.id, eq.room_id, eq.id, b.profissional_id ?? null, b.cid, b.tecnica ?? null, b.regiao,
     b.dose_total_gy, b.fracoes, b.data_inicio, b.horario, b.observacoes ?? null, `${ctx.actorName} (${ctx.role})`]);
  const r = await agendarFracoes(db, ctx, c, { quantas: b.fracoes, desde: b.data_inicio, primeira: 1, extras: b });
  await audit(db, ctx, { entity: 'radiotherapy_course', entityId: c.id, action: 'criacao', newStatus: 'ativo',
    diff: { cid: b.cid, regiao: b.regiao, dose_total_gy: b.dose_total_gy, fracoes: b.fracoes, deslocadas: r.deslocadas } });
  return { ...(await obterCurso(db, ctx, c.id)), dias_deslocados: r.deslocadas };
}

export async function obterCurso(db: Db, ctx: Ctx, id: string) {
  const { rows: [c] } = await db.query(
    `SELECT c.*, p.name AS paciente, p.medical_record AS prontuario, pr.code AS proc_code, pr.name AS proc_name,
            r.name AS sala, e.name AS equipamento, pf.name AS profissional
       FROM radiotherapy_courses c JOIN patients p ON p.id = c.patient_id JOIN procedures pr ON pr.id = c.procedure_id
       JOIN rooms r ON r.id = c.room_id LEFT JOIN equipments e ON e.id = c.equipment_id
       LEFT JOIN professionals pf ON pf.id = c.professional_id WHERE c.id = $1`, [id]);
  if (!c) throw notFound('Plano de radioterapia');
  const sessoes = (await db.query(
    `SELECT a.id, a.protocol AS protocolo, a.fraction_number AS fracao, a.status, a.start_at, a.end_at
       FROM appointments a WHERE a.radiotherapy_course_id = $1 ORDER BY a.start_at`, [id])).rows
    .map((s: any) => ({ ...s, inicio_local: fmtLocal(s.start_at, ctx.timezone) }));
  return { ...resumo(c, sessoes), sessoes };
}

function resumo(c: any, sessoes: { status: string; start_at: Date }[]) {
  const realizadas = sessoes.filter((s) => s.status === 'realizado').length;
  const pendentes = sessoes.filter((s) => PENDENTE.includes(s.status));
  const validas = sessoes.filter((s) => VALIDA.includes(s.status)).length;
  return {
    id: c.id, situacao: c.status === 'suspenso' ? 'suspenso' : realizadas >= c.fractions ? 'concluido' : 'ativo',
    paciente: { id: c.patient_id, nome: c.paciente, prontuario: c.prontuario },
    procedimento: { codigo: c.proc_code, nome: c.proc_name }, cid: c.cid, tecnica: c.technique, regiao: c.target,
    dose_total_gy: Number(c.total_dose_gy), fracoes: c.fractions,
    dose_por_fracao_gy: Math.round((Number(c.total_dose_gy) / c.fractions) * 100) / 100,
    local: { sala: c.sala, equipamento: c.equipamento }, profissional: c.profissional,
    data_inicio: c.start_date instanceof Date ? c.start_date.toISOString().slice(0, 10) : c.start_date,
    horario: String(c.preferred_time).slice(0, 5),
    realizadas, agendadas: pendentes.length,
    a_repor: c.status === 'suspenso' ? 0 : Math.max(c.fractions - validas, 0),   // faltas/cancelamentos ainda sem nova fração
    proxima_sessao: pendentes[0]?.start_at ?? null,
    motivo_suspensao: c.suspend_reason, criado_por: c.created_by, criado_em: c.created_at,
  };
}

export async function listarCursos(db: Db, ctx: Ctx, q: z.infer<typeof listaCursosSchema>) {
  const { rows } = await db.query(
    `SELECT c.*, p.name AS paciente, p.medical_record AS prontuario, pr.code AS proc_code, pr.name AS proc_name,
            r.name AS sala, e.name AS equipamento, pf.name AS profissional,
            coalesce((SELECT json_agg(json_build_object('status', a.status, 'start_at', a.start_at) ORDER BY a.start_at)
                        FROM appointments a WHERE a.radiotherapy_course_id = c.id), '[]') AS sessoes
       FROM radiotherapy_courses c JOIN patients p ON p.id = c.patient_id JOIN procedures pr ON pr.id = c.procedure_id
       JOIN rooms r ON r.id = c.room_id LEFT JOIN equipments e ON e.id = c.equipment_id
       LEFT JOIN professionals pf ON pf.id = c.professional_id
      WHERE ($1 = 'todos' OR c.status = $1) ORDER BY c.start_date DESC, p.name LIMIT 300`, [q.situacao]);
  return { planos: rows.map((c: any) => resumo(c, c.sessoes)) };
}

/** Repõe no fim do plano as frações perdidas (falta, cancelamento avulso), em dias úteis depois da última sessão. */
export async function reporFracoes(db: Db, ctx: Ctx, id: string) {
  const { rows: [c] } = await db.query(`SELECT * FROM radiotherapy_courses WHERE id = $1 FOR UPDATE`, [id]);
  if (!c) throw notFound('Plano de radioterapia');
  if (c.status !== 'ativo') throw new AppError(409, 'PLANO_SUSPENSO', 'Plano suspenso: crie um novo plano para retomar');
  const { rows: [s] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = ANY($2))::int AS validas, max(fraction_number) AS ultima_fracao,
            max((start_at AT TIME ZONE $3)::date)::text AS ultimo_dia,
            (SELECT f.insurer_id FROM financial_records f JOIN appointments a2 ON a2.id = f.appointment_id
              WHERE a2.radiotherapy_course_id = $1 ORDER BY a2.start_at DESC LIMIT 1) AS convenio_id,
            (SELECT row_to_json(f) FROM (SELECT f.plan_id, f.guide_number, f.authorization_number, f.status FROM financial_records f
               JOIN appointments a2 ON a2.id = f.appointment_id WHERE a2.radiotherapy_course_id = $1 ORDER BY a2.start_at DESC LIMIT 1) f) AS fin
       FROM appointments WHERE radiotherapy_course_id = $1`, [id, VALIDA, ctx.timezone]);
  const faltam = c.fractions - s.validas;
  if (faltam <= 0) throw new AppError(409, 'NADA_A_REPOR', 'Todas as frações do plano já estão agendadas ou realizadas');
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  const desde = s.ultimo_dia && s.ultimo_dia >= hoje ? proximoDia(s.ultimo_dia) : hoje;
  const r = await agendarFracoes(db, ctx, c, { quantas: faltam, desde, primeira: (s.ultima_fracao ?? 0) + 1, extras: {
    convenio_id: s.convenio_id ?? undefined, plano_id: s.fin?.plan_id ?? undefined,
    aceita_particular: String(s.fin?.status ?? '').startsWith('particular'),
    guia: s.fin?.guide_number ? { numero: s.fin.guide_number, senha: s.fin.authorization_number ?? undefined } : undefined,
  } });
  await audit(db, ctx, { entity: 'radiotherapy_course', entityId: id, action: 'reposicao', diff: { fracoes: faltam, deslocadas: r.deslocadas } });
  return { ...(await obterCurso(db, ctx, id)), repostas: r.criadas.length, dias_deslocados: r.deslocadas };
}

/** Suspende o plano: cancela as frações futuras (estorna estoque e financeiro), sem uma mensagem por sessão. */
export async function suspenderCurso(db: Db, ctx: Ctx, id: string, b: z.infer<typeof suspenderSchema>) {
  const { rows: [c] } = await db.query(`SELECT id, status FROM radiotherapy_courses WHERE id = $1 FOR UPDATE`, [id]);
  if (!c) throw notFound('Plano de radioterapia');
  if (c.status === 'suspenso') throw new AppError(409, 'PLANO_SUSPENSO', 'O plano já está suspenso');
  const futuras = (await db.query(
    `SELECT id FROM appointments WHERE radiotherapy_course_id = $1 AND status IN ('agendado','confirmado') ORDER BY start_at`, [id])).rows;
  for (const f of futuras) await releaseAppointment(db, ctx, await getAppointment(db, ctx, f.id, true), 'cancelado', `Plano suspenso: ${b.motivo}`);
  await db.query(`UPDATE radiotherapy_courses SET status = 'suspenso', suspend_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await audit(db, ctx, { entity: 'radiotherapy_course', entityId: id, action: 'suspensao', oldStatus: 'ativo', newStatus: 'suspenso',
                         reason: b.motivo, diff: { fracoes_canceladas: futuras.length } });
  return { ...(await obterCurso(db, ctx, id)), fracoes_canceladas: futuras.length };
}
