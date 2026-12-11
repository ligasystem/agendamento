import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { fmtLocal, weekdayLocal } from '../lib/format.js';
import { encodeSlot } from '../lib/slotToken.js';
import { getPreparo, getProcedure, getProtocol, occupancyMinutes, resolveSpecialty, type Procedure, type TherapyProtocol } from './catalog.js';
import { evaluateCoverage } from './financial.js';
import { diaLocal, evaluate, requirements, usoDaCota, type Requirement } from './inventory.js';
import { findPatients } from './patients.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD');

export const availabilityQuerySchema = z.object({
  tipo: z.enum(['consulta', 'exame', 'cirurgia', 'medicacao']),
  procedimento_id: z.string().optional(),          // UUID ou código
  procedimento_codigo: z.string().optional(),
  especialidade: z.string().optional(),             // UUID ou código (ONC_CLIN, HEMATO...)
  profissional_id: z.string().uuid().optional(),
  convenio_id: z.string().uuid().optional(),
  plano_id: z.string().uuid().optional(),
  protocolo: z.string().optional(),                 // protocolo terapêutico (infusão): UUID ou código
  paciente_id: z.string().uuid().optional(),
  telefone: z.string().optional(),
  cpf: z.string().optional(),
  data_inicio: isoDate,
  data_fim: isoDate,
  periodo: z.enum(['manha', 'tarde', 'qualquer']).optional(),
  limite: z.coerce.number().int().min(1).max(100).default(20),
  max_por_dia: z.coerce.number().int().min(1).max(50).default(6),
}).refine((q) => q.data_fim >= q.data_inicio, { message: 'data_fim deve ser >= data_inicio', path: ['data_fim'] })
  .refine((q) => (Date.parse(q.data_fim) - Date.parse(q.data_inicio)) / 86_400_000 <= 62,
          { message: 'intervalo máximo de 62 dias', path: ['data_fim'] });
export type AvailabilityQuery = z.infer<typeof availabilityQuerySchema>;

export interface SlotRow {
  template_id: string; professional_id: string | null; professional_name: string | null;
  room_id: string; room_name: string; room_floor: string | null;
  equipment_id: string | null; equipment_name: string | null;
  chair_id: string | null; chair_code: string | null; bed_id: string | null;
  start_at: Date; end_at: Date;
}

/** Gera os slots livres no fuso do tenant direto no Postgres (generate_series + slot_conflicts). */
export async function findSlots(db: Db, ctx: Ctx, a: {
  procedure: Procedure; protocol: TherapyProtocol | null; professionalId?: string | null;
  from: string; to: string; periodo?: string | null; patientId?: string | null;
  limit: number; perDay: number; minStart?: Date;
  /** dias (AAAA-MM-DD) a pular: estoque bloqueado no dia (lote vencido ou cota diária esgotada) */
  skipDays?: string[];
}): Promise<SlotRow[]> {
  const p = a.procedure;
  const dur = occupancyMinutes(p, a.protocol);
  const leadHours = ctx.isBot ? ctx.settings.bot_min_lead_hours : 0;
  const chairKind = p.appointment_type === 'medicacao' ? (a.protocol?.requires_bed ? 'leito' : 'poltrona') : null;
  const { rows } = await db.query(
    `WITH tpl AS (
       SELECT t.* FROM schedule_templates t
        LEFT JOIN equipments e ON e.id = t.equipment_id
        WHERE t.active AND t.appointment_type = $1
          AND (($2::uuid = ANY(t.procedure_ids)) OR (t.procedure_ids IS NULL AND (t.specialty_id IS NULL OR t.specialty_id = $3)))
          AND ($4::uuid IS NULL OR t.professional_id = $4)
          AND (NOT $5 OR t.allow_bot)
          AND ($15::text IS NULL OR t.equipment_id IS NULL OR e.modality = $15)
     ),
     cand AS (
       SELECT tpl.id AS template_id, tpl.professional_id, tpl.room_id, tpl.equipment_id,
              s AS start_at, s + make_interval(mins => $9) AS end_at
         FROM tpl
         JOIN generate_series($6::date, $7::date, interval '1 day') d(day)
           ON extract(isodow FROM d.day) = tpl.weekday
          AND d.day::date >= tpl.valid_from AND (tpl.valid_until IS NULL OR d.day::date <= tpl.valid_until)
          AND NOT (d.day::date = ANY($20::date[]))
         CROSS JOIN LATERAL generate_series(
              (d.day::date + tpl.start_time) AT TIME ZONE $8,
              (d.day::date + tpl.end_time)   AT TIME ZONE $8 - make_interval(mins => $9),
              make_interval(mins => tpl.slot_minutes)) s
        WHERE s >= greatest(now() + make_interval(hours => $10), $16::timestamptz)
          AND ($11::text IS NULL OR $11 = 'qualquer'
               OR ($11 = 'manha' AND extract(hour FROM s AT TIME ZONE $8) < 12)
               OR ($11 = 'tarde' AND extract(hour FROM s AT TIME ZONE $8) >= 12))
     ),
     free AS (
       SELECT c.*, ch.id AS chair_id, ch.code AS chair_code,
              CASE WHEN $13::bed_kind IS NOT NULL THEN free_bed($13::bed_kind, c.end_at, $14) END AS bed_id
         FROM cand c
         LEFT JOIN LATERAL (
           SELECT ch.id, ch.code FROM chairs ch
            WHERE $17::text IS NOT NULL AND ch.room_id = c.room_id AND ch.active AND ch.kind = $17
              AND cardinality(slot_conflicts('medicacao', NULL, c.room_id, NULL, ch.id, c.start_at, c.end_at)) = 0
            ORDER BY ch.code LIMIT 1) ch ON true
        WHERE ($17::text IS NULL OR ch.id IS NOT NULL)
          AND cardinality(slot_conflicts($1::appointment_type, c.professional_id, c.room_id, c.equipment_id,
                                         ch.id, c.start_at, c.end_at, $12::uuid)) = 0
     ),
     ranked AS (
       SELECT f.*, row_number() OVER (PARTITION BY (f.start_at AT TIME ZONE $8)::date ORDER BY f.start_at, f.room_id) AS rn
         FROM free f WHERE $13::bed_kind IS NULL OR f.bed_id IS NOT NULL
     )
     SELECT r.template_id, r.professional_id, pr.name AS professional_name, r.room_id, rm.name AS room_name, rm.floor AS room_floor,
            r.equipment_id, eq.name AS equipment_name, r.chair_id, r.chair_code, r.bed_id, r.start_at, r.end_at
       FROM ranked r
       JOIN rooms rm ON rm.id = r.room_id
       LEFT JOIN professionals pr ON pr.id = r.professional_id
       LEFT JOIN equipments eq ON eq.id = r.equipment_id
      WHERE r.rn <= $18
      ORDER BY r.start_at, pr.name NULLS LAST
      LIMIT $19`,
    [p.appointment_type, p.id, p.specialty_id, a.professionalId ?? null, ctx.isBot, a.from, a.to, ctx.timezone,
     dur, leadHours, a.periodo ?? null, a.patientId ?? null, p.postop_bed_kind, p.postop_days, p.exam_modality,
     a.minStart ?? new Date(0), chairKind, a.perDay, a.limit, a.skipDays ?? []]);
  return rows;
}

export async function getAvailability(db: Db, ctx: Ctx, q: AvailabilityQuery, opts: { paciente?: any } = {}) {
  // ---- paciente (opcional) para checar cobertura/carteirinha/conflitos do próprio paciente
  // (o portal já sabe quem é o paciente pela sessão e o passa direto)
  let patient: any = opts.paciente ?? null;
  if (!patient && (q.paciente_id || q.cpf || q.telefone)) {
    const found = await findPatients(db, q.cpf ? { cpf: q.cpf } : q.paciente_id && !ctx.isBot ? { id: q.paciente_id } : { telefone: q.telefone });
    patient = found.length === 1 ? found[0] : null;
  }

  // ---- procedimentos candidatos
  const procRef = q.procedimento_id ?? q.procedimento_codigo;
  let protocol: TherapyProtocol | null = null;
  let procedures: Procedure[];
  if (procRef) procedures = [await getProcedure(db, procRef)];
  else if (q.protocolo) {
    protocol = await getProtocol(db, q.protocolo);
    procedures = [await getProcedure(db, protocol.procedure_id)];
  } else {
    const specialtyId = q.especialidade ? await resolveSpecialty(db, q.especialidade) : null;
    procedures = (await db.query(
      `SELECT * FROM procedures WHERE active AND appointment_type = $1 AND ($2::uuid IS NULL OR specialty_id = $2)
         AND (NOT $3 OR bot_bookable) ORDER BY name LIMIT 6`, [q.tipo, specialtyId, ctx.isBot])).rows;
    if (!procedures.length) throw new AppError(404, 'NAO_ENCONTRADO', 'Nenhum procedimento para os filtros informados');
  }

  const resultados = [];
  for (const p of procedures) {
    if (p.appointment_type !== q.tipo)
      throw new AppError(422, 'TIPO_INCOMPATIVEL', `Procedimento ${p.code} é do tipo ${p.appointment_type}, não ${q.tipo}`);
    let proto = protocol;
    if (p.appointment_type === 'medicacao') {
      if (!proto && !q.protocolo)
        throw new AppError(422, 'PROTOCOLO_OBRIGATORIO', 'Para infusão informe o protocolo terapêutico (ex.: FOLFOX6, AC, PEMBRO)');
      proto ??= await getProtocol(db, q.protocolo!, p);
    }
    const bloqueios: { codigo: string; mensagem: string }[] = [];
    if (ctx.isBot && !p.bot_bookable)
      bloqueios.push({ codigo: 'REQUER_ATENDIMENTO_HUMANO', mensagem: `${p.name} é agendado somente pela equipe (central de agendamento).` });

    const firstDay = new Date(`${q.data_inicio}T12:00:00Z`);
    const cobertura = await evaluateCoverage(db, { procedure: p, insurerId: q.convenio_id, planId: q.plano_id, patient, startAt: firstDay });
    bloqueios.push(...cobertura.bloqueios);
    const reqs = await requirements(db, p.id, proto?.id ?? null);
    const estoque = evaluate(reqs, ctx.settings.inventory_policy, firstDay, ctx.timezone);
    bloqueios.push(...estoque.bloqueios);

    const hardBlock = bloqueios.some((b) => ['REQUER_ATENDIMENTO_HUMANO', 'ESTOQUE_INSUFICIENTE'].includes(b.codigo));
    // Estoque por dia: pula os dias em que um item crítico estaria vencido ou com a cota diária esgotada.
    const skipDays = hardBlock ? [] : await diasBloqueados(db, ctx, reqs, q.data_inicio, q.data_fim);
    if (skipDays.length)
      estoque.alertas.push(`Sem estoque de item crítico (lote vencido ou cota diária esgotada) em ${skipDays.length} dia(s): ${skipDays.slice(0, 10).join(', ')}${skipDays.length > 10 ? '…' : ''}`);
    const slots = hardBlock ? [] : await findSlots(db, ctx, {
      procedure: p, protocol: proto, professionalId: q.profissional_id, from: q.data_inicio, to: q.data_fim,
      periodo: q.periodo, patientId: patient?.id, limit: q.limite, perDay: q.max_por_dia, skipDays,
    });

    resultados.push({
      procedimento: { id: p.id, codigo: p.code, nome: p.name, tipo: p.appointment_type },
      protocolo: proto && { id: proto.id, codigo: proto.code, nome: proto.name },
      duracao_minutos: occupancyMinutes(p, proto),
      agendavel: bloqueios.length === 0,
      bloqueios,
      cobertura: { ...cobertura, bloqueios: undefined },
      estoque: { status: estoque.status, alertas: estoque.alertas },
      validacao_farmaceutica: p.requires_pharma_validation ? 'necessaria_antes_da_infusao' : 'nao_aplicavel',
      preparo: await getPreparo(db, p.preparo_id),
      sugestao: slots.length === 0 && !bloqueios.some((b) => b.codigo === 'REQUER_ATENDIMENTO_HUMANO')
        ? 'Sem vagas no período. Ofereça outro período ou a fila de espera (POST /api/v1/waitlist).' : undefined,
      slots: slots.map((s) => ({
        slot_token: encodeSlot({ tn: ctx.tenantId, pc: p.id, tp: proto?.id ?? null, s: s.start_at.toISOString(),
                                 e: s.end_at.toISOString(), pf: s.professional_id, rm: s.room_id, eq: s.equipment_id,
                                 ch: s.chair_id, bd: s.bed_id }),
        inicio: s.start_at.toISOString(),
        fim: s.end_at.toISOString(),
        inicio_local: fmtLocal(s.start_at, ctx.timezone),
        dia_semana: weekdayLocal(s.start_at, ctx.timezone),
        profissional: s.professional_id ? { id: s.professional_id, nome: s.professional_name } : null,
        local: { sala: s.room_name, andar: s.room_floor, equipamento: s.equipment_name, poltrona: s.chair_code },
        leito_pos_operatorio_reservavel: p.postop_bed_kind ? !!s.bed_id : undefined,
      })),
    });
  }
  return { tenant: ctx.tenantName, fuso_horario: ctx.timezone, paciente_identificado: !!patient, resultados };
}

/** Dias do intervalo em que o estoque bloquearia o agendamento (lote vencido no dia ou cota diária esgotada). */
async function diasBloqueados(db: Db, ctx: Ctx, reqs: Requirement[], de: string, ate: string): Promise<string[]> {
  if (ctx.settings.inventory_policy !== 'block') return [];
  const criticos = reqs.filter((r) => r.critical);
  // Sem lote com validade e sem cota, o saldo é o mesmo em todos os dias: a avaliação geral já cobre.
  if (!criticos.some((r) => r.daily_quota != null || r.lots.some((l) => l.v != null))) return [];
  const dias: string[] = [];
  for (let t = Date.parse(de); t <= Date.parse(ate); t += 86_400_000) dias.push(new Date(t).toISOString().slice(0, 10));
  const uso = await usoDaCota(db, criticos.filter((r) => r.daily_quota != null).map((r) => r.id), de, ate, ctx.timezone);
  return dias.filter((d) => evaluate(criticos.map((r) => ({ ...r, used_on_day: uso.get(r.id)?.get(d) ?? 0 })),
                                     'block', new Date(`${d}T12:00:00Z`), 'UTC').bloqueios.length > 0);
}
