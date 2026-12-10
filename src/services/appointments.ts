import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, forbidden, notFound } from '../lib/errors.js';
import { fmtLocal, maskCpf, normalizePhone, weekdayLocal } from '../lib/format.js';
import { decodeSlot } from '../lib/slotToken.js';
import { audit, auditMany } from './audit.js';
import { abrirTerminalDoLeito } from './higienizacao.js';
import { getPreparo, getProcedure, getProtocol, occupancyMinutes, type Procedure, type TherapyProtocol } from './catalog.js';
import { evaluateCoverage, financialPendency, type FinancialStatus } from './financial.js';
import { diaLocal, requirements, reserve, settle, settlePorAgendamento } from './inventory.js';
import { enqueue } from './outbox.js';
import { resolvePatient, findPatients } from './patients.js';
import { notifyWaitlist } from './waitlist.js';

// =====================================================================================
// Schemas
// =====================================================================================
export const patientRefSchema = z.object({
  id: z.string().uuid().optional(),
  cpf: z.string().regex(/^\d{3}\.?\d{3}\.?\d{3}-?\d{2}$/, 'CPF inválido').optional(),
  telefone: z.string().min(10).optional(),
  prontuario: z.string().optional(),
  nome: z.string().min(3).optional(),
  data_nascimento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  convenio_id: z.string().uuid().optional(),
  plano_id: z.string().uuid().optional(),
  carteirinha: z.string().optional(),
  carteirinha_validade: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).refine((p) => p.id || p.cpf || p.telefone || p.prontuario, 'Informe id, cpf, telefone ou prontuario');

export const createAppointmentSchema = z.object({
  slot_token: z.string().optional(),
  // ---- modo explícito (somente equipe: recepção/central) — ex.: encaixe
  procedimento_id: z.string().optional(),
  protocolo: z.string().optional(),
  inicio: z.string().datetime({ offset: true }).optional(),
  profissional_id: z.string().uuid().optional(),
  sala_id: z.string().uuid().optional(),
  equipamento_id: z.string().uuid().optional(),
  poltrona_id: z.string().uuid().optional(),
  // ----
  subtipo: z.enum(['primeira_consulta', 'retorno', 'parecer', 'encaixe']).optional(),
  encaixe_motivo: z.string().min(5).optional(),
  paciente: patientRefSchema,
  convenio_id: z.string().uuid().optional(),
  plano_id: z.string().uuid().optional(),
  aceita_particular: z.boolean().default(false),
  guia: z.object({ numero: z.string(), senha: z.string().optional(), validade: z.string().optional() }).optional(),
  ciclo: z.number().int().min(1).max(99).optional(),
  waitlist_id: z.string().uuid().optional(),
  observacoes: z.string().max(500).optional(),
  cirurgia: z.object({
    anestesia: z.string().optional(),
    lateralidade: z.enum(['direita', 'esquerda', 'bilateral', 'nao_se_aplica']).optional(),
    equipe: z.array(z.object({ profissional_id: z.string().uuid(),
      papel: z.enum(['auxiliar', 'anestesista', 'instrumentador', 'enfermeiro']) })).default([]),
  }).optional(),
});
export type CreateAppointmentInput = z.infer<typeof createAppointmentSchema>;

/** Para o bot, toda ação sobre um agendamento exige o telefone (ou CPF) do titular. */
export const ownershipSchema = z.object({ telefone: z.string().optional(), cpf: z.string().optional() });
export const cancelSchema = ownershipSchema.extend({ motivo: z.string().min(3).max(300) });
export const rescheduleSchema = ownershipSchema.extend({ slot_token: z.string(), motivo: z.string().min(3).max(300) });
export const statusSchema = z.object({ status: z.enum(['em_atendimento', 'realizado', 'faltou']), motivo: z.string().max(300).optional() });
export const pharmaSchema = z.object({ status: z.enum(['validado', 'reprovado']), motivo: z.string().max(500).optional() });
export const authorizationSchema = z.object({
  status: z.enum(['autorizado', 'negado']),
  numero_guia: z.string().optional(), senha: z.string().optional(), validade: z.string().optional(),
  motivo: z.string().max(300).optional(),
});

const ACTIVE = ['agendado', 'confirmado', 'em_atendimento'];

// =====================================================================================
// Criação (núcleo transacional)
// =====================================================================================
interface ResolvedSlot {
  procedure: Procedure; protocol: TherapyProtocol | null;
  start: Date; end: Date;
  professionalId: string | null; roomId: string; equipmentId: string | null; chairId: string | null; bedId: string | null;
  viaToken: boolean;
}

/**
 * Memória de uma transação com vários agendamentos do mesmo paciente e recurso (ex.: frações da radioterapia):
 * guarda o que não muda entre eles (procedimento, sala, paciente, locks, regras do convênio). Nunca o estoque,
 * cujo saldo muda a cada reserva. Sem memória, cada chamada consulta o banco normalmente.
 */
export type Memo = Map<string, Promise<unknown>>;
const umaVez = <T>(memo: Memo | undefined, chave: string, f: () => Promise<T>): Promise<T> => {
  if (!memo) return f();
  if (!memo.has(chave)) memo.set(chave, f());
  return memo.get(chave) as Promise<T>;
};

async function resolveSlot(db: Db, ctx: Ctx, b: CreateAppointmentInput, memo?: Memo): Promise<ResolvedSlot> {
  if (b.slot_token) {
    const s = decodeSlot(b.slot_token, ctx.tenantId);
    const procedure = await getProcedure(db, s.pc);
    const protocol = s.tp ? await getProtocol(db, s.tp, procedure) : null;
    const start = new Date(s.s);
    const end = new Date(start.getTime() + occupancyMinutes(procedure, protocol) * 60_000);
    if (end.toISOString() !== new Date(s.e).toISOString())
      throw new AppError(409, 'SLOT_DESATUALIZADO', 'A duração do procedimento mudou; consulte a disponibilidade novamente');
    return { procedure, protocol, start, end, professionalId: s.pf, roomId: s.rm, equipmentId: s.eq, chairId: s.ch, bedId: s.bd, viaToken: true };
  }
  if (ctx.isBot) throw new AppError(400, 'SLOT_TOKEN_OBRIGATORIO', 'O agente deve agendar usando um slot_token obtido em /availability');
  if (!b.procedimento_id || !b.inicio || !b.sala_id)
    throw new AppError(400, 'VALIDACAO', 'Sem slot_token, informe procedimento_id, inicio e sala_id');
  const procedure = await umaVez(memo, `proc:${b.procedimento_id}`, () => getProcedure(db, b.procedimento_id!));
  const protocol = b.protocolo ? await getProtocol(db, b.protocolo, procedure) : null;
  if (procedure.appointment_type === 'medicacao' && !protocol)
    throw new AppError(422, 'PROTOCOLO_OBRIGATORIO', 'Informe o protocolo terapêutico da infusão');
  const room = await umaVez(memo, `sala:${b.sala_id}`, async () => (await db.query(`SELECT * FROM rooms WHERE id = $1 AND active`, [b.sala_id])).rows[0] as any);
  if (!room) throw notFound('Sala');
  if (room.kind !== procedure.room_kind)
    throw new AppError(422, 'SALA_INCOMPATIVEL', `${procedure.name} exige sala do tipo ${procedure.room_kind}`);
  const start = new Date(b.inicio);
  const end = new Date(start.getTime() + occupancyMinutes(procedure, protocol) * 60_000);
  let equipmentId = b.equipamento_id ?? null;
  if (!equipmentId && procedure.exam_modality)
    equipmentId = (await db.query(`SELECT id FROM equipments WHERE room_id = $1 AND modality = $2 AND active LIMIT 1`,
                                  [room.id, procedure.exam_modality])).rows[0]?.id ?? null;
  let chairId = b.poltrona_id ?? null;
  if (procedure.appointment_type === 'medicacao' && !chairId) {
    chairId = (await db.query(
      `SELECT ch.id FROM chairs ch WHERE ch.room_id = $1 AND ch.active AND ch.kind = $2
          AND cardinality(slot_conflicts('medicacao', NULL, ch.room_id, NULL, ch.id, $3, $4)) = 0
        ORDER BY ch.code LIMIT 1`, [room.id, protocol?.requires_bed ? 'leito' : 'poltrona', start, end])).rows[0]?.id ?? null;
    if (!chairId) throw new AppError(409, 'SLOT_INDISPONIVEL', 'Nenhuma poltrona/leito livre neste horário');
  }
  return { procedure, protocol, start, end, professionalId: b.profissional_id ?? null, roomId: room.id,
           equipmentId, chairId, bedId: null, viaToken: false };
}

/** Lock pessimista nos recursos, sempre na mesma ordem (evita deadlock entre transações concorrentes). */
async function lockResources(db: Db, s: { professionalId: string | null; roomId: string; equipmentId: string | null; chairId: string | null }) {
  if (s.professionalId) await db.query(`SELECT id FROM professionals WHERE id = $1 FOR UPDATE`, [s.professionalId]);
  await db.query(`SELECT id FROM rooms WHERE id = $1 FOR UPDATE`, [s.roomId]);
  if (s.equipmentId) await db.query(`SELECT id FROM equipments WHERE id = $1 FOR UPDATE`, [s.equipmentId]);
  if (s.chairId) await db.query(`SELECT id FROM chairs WHERE id = $1 FOR UPDATE`, [s.chairId]);
}

export async function createAppointment(db: Db, ctx: Ctx, b: CreateAppointmentInput,
                                        opts: { rescheduledFrom?: string; ignoreId?: string; silent?: boolean; memo?: Memo; grupo?: EtapaDeGrupo } = {}) {
  const r = await criarAgendamento(db, ctx, b, opts);
  return r.dto ?? getAppointment(db, ctx, r.id);
}

/**
 * Vários agendamentos na mesma transação (frações da radioterapia): reaproveita a memória entre eles e devolve só
 * id, protocolo e início dos silenciosos, sem remontar o agendamento completo.
 */
export async function createAppointmentResumo(db: Db, ctx: Ctx, b: CreateAppointmentInput, opts: { silent?: boolean; memo: Memo }) {
  const r = await criarAgendamento(db, ctx, b, opts);
  return r.dto ? { id: r.dto.id, protocolo: r.dto.protocolo, inicio: r.dto.inicio } : { id: r.id, protocolo: r.protocolo, inicio: r.inicio };
}

/** Etapa de jornada multidisciplinar: liga ao grupo e não acusa conflito do paciente com as outras etapas do mesmo grupo. */
export interface EtapaDeGrupo { id: string; irmaos: string[] }

async function criarAgendamento(db: Db, ctx: Ctx, b: CreateAppointmentInput,
                                opts: { rescheduledFrom?: string; ignoreId?: string; silent?: boolean; memo?: Memo; grupo?: EtapaDeGrupo }) {
  const memo = opts.memo;
  // 1. Slot (token assinado ou modo explícito da equipe)
  const slot = await resolveSlot(db, ctx, b, memo);
  const p = slot.procedure;
  const subtype = b.subtipo ?? p.default_subtype;
  const isEncaixe = subtype === 'encaixe';

  // 2. Regras do canal
  if (ctx.isBot) {
    if (!p.bot_bookable) throw new AppError(403, 'REQUER_ATENDIMENTO_HUMANO', `${p.name} é agendado somente pela equipe.`);
    if (isEncaixe) throw new AppError(403, 'REQUER_ATENDIMENTO_HUMANO', 'Encaixe só pode ser feito pela recepção.');
    if (slot.start.getTime() < Date.now() + ctx.settings.bot_min_lead_hours * 3_600_000)
      throw new AppError(422, 'ANTECEDENCIA_INSUFICIENTE', `O agente só agenda com ${ctx.settings.bot_min_lead_hours}h de antecedência.`);
  }
  if (isEncaixe && !b.encaixe_motivo) throw new AppError(422, 'ENCAIXE_SEM_MOTIVO', 'Encaixe exige encaixe_motivo (justificativa).');
  if (isEncaixe && p.appointment_type !== 'consulta') throw new AppError(422, 'ENCAIXE_INVALIDO', 'Encaixe aplica-se a consultas.');
  if (['primeira_consulta', 'retorno', 'parecer'].includes(subtype) && p.appointment_type !== 'consulta')
    throw new AppError(422, 'SUBTIPO_INVALIDO', `Subtipo ${subtype} só se aplica a consultas.`);
  if (slot.start.getTime() < Date.now() - 5 * 60_000) throw new AppError(422, 'HORARIO_PASSADO', 'Horário no passado');

  // 3. Paciente (travado FOR UPDATE: serializa agendamentos simultâneos do mesmo paciente)
  const patient = await umaVez(memo, `paciente:${JSON.stringify(b.paciente)}`, () => resolvePatient(db, ctx, b.paciente));

  // 4. Locks de agenda (valem até o fim da transação) + revalidação de conflitos (fonte única: slot_conflicts)
  await umaVez(memo, `locks:${slot.professionalId}:${slot.roomId}:${slot.equipmentId}:${slot.chairId}`, () => lockResources(db, slot));
  const conflicts: string[] = (await db.query(
    `SELECT slot_conflicts($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS c`,
    [p.appointment_type, slot.professionalId, slot.roomId, slot.equipmentId, slot.chairId, slot.start, slot.end,
     patient.id, isEncaixe, opts.ignoreId ?? null])).rows[0].c;
  // Consulta conjunta: as outras etapas do mesmo grupo ocupam o paciente no mesmo horário de propósito.
  if (conflicts.includes('paciente') && opts.grupo?.irmaos.length) {
    const { rows: [o] } = await db.query(
      `SELECT EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = $1 AND a.status IN ('agendado','confirmado','em_atendimento')
                         AND tstzrange(a.start_at, a.end_at) && tstzrange($2, $3) AND a.id <> ALL($4::uuid[])) AS outro`,
      [patient.id, slot.start, slot.end, opts.grupo.irmaos]);
    if (!o.outro) conflicts.splice(conflicts.indexOf('paciente'), 1);
  }
  if (conflicts.includes('paciente'))
    throw new AppError(409, 'PACIENTE_COM_CONFLITO', 'O paciente já possui outro agendamento neste horário.');
  if (conflicts.length)
    throw new AppError(409, 'SLOT_INDISPONIVEL', 'Este horário acabou de ser ocupado. Consulte a disponibilidade novamente.', { conflitos: conflicts });

  // 5. Financeiro: cobertura, carteirinha, pendência
  const cov = await evaluateCoverage(db, { procedure: p, insurerId: b.convenio_id, planId: b.plano_id, patient,
                                           startAt: slot.start, acceptParticular: b.aceita_particular, memo });
  if (cov.bloqueios.length) {
    const first = cov.bloqueios[0];
    throw new AppError(422, first.codigo, first.mensagem, { cobertura: cov });
  }
  if (ctx.settings.block_on_financial_pendency) {
    const pend = await umaVez(memo, `pendencia:${patient.id}`, () => financialPendency(db, patient.id));
    if (pend.quantidade > 0)
      throw new AppError(422, 'PENDENCIA_FINANCEIRA',
        `Paciente possui ${pend.quantidade} pendência(s) financeira(s) (R$ ${pend.total.toFixed(2)}). Encaminhe ao setor financeiro.`, pend);
  }
  let finStatus = cov.status_financeiro_inicial as FinancialStatus;
  if (finStatus === 'pendente_autorizacao' && b.guia?.senha && !ctx.isBot) finStatus = 'autorizado';

  // 6. Agendamento (EXCLUDE gist é a última linha de defesa contra overbooking)
  const { rows: [ap] } = await db.query(
    `INSERT INTO appointments (tenant_id, protocol, type, subtype, patient_id, procedure_id, therapy_protocol_id, specialty_id,
        professional_id, room_id, equipment_id, chair_id, start_at, end_at, pharma_validation_status, encaixe_reason,
        source, created_by, cycle_number, notes, waitlist_id, rescheduled_from, group_id)
     VALUES ($1, next_protocol(), $2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
     RETURNING *`,
    [ctx.tenantId, p.appointment_type, subtype, patient.id, p.id, slot.protocol?.id ?? null, p.specialty_id,
     slot.professionalId, slot.roomId, slot.equipmentId, slot.chairId, slot.start, slot.end,
     p.requires_pharma_validation ? 'pendente' : 'nao_aplicavel', b.encaixe_motivo ?? null,
     ctx.origin, `${ctx.actorName} (${ctx.role})`, b.ciclo ?? null, b.observacoes ?? null, b.waitlist_id ?? null,
     opts.rescheduledFrom ?? null, opts.grupo?.id ?? null]);

  // 7. Estoque: lock dos itens + reserva (rollback total se item crítico faltar)
  const reqs = await requirements(db, p.id, slot.protocol?.id ?? null, true, { data: diaLocal(slot.start, ctx.timezone), tz: ctx.timezone, agendamento: ap.id });
  const stock = await reserve(db, ctx, ap.id, reqs, slot.start);
  if (stock.alertas.length)
    await db.query(`UPDATE appointments SET inventory_alerts = $2 WHERE id = $1`, [ap.id, JSON.stringify(stock.alertas)]);

  // 8. Registro financeiro
  await db.query(
    `INSERT INTO financial_records (tenant_id, appointment_id, patient_id, insurer_id, plan_id, status, guide_number,
        authorization_number, authorization_valid_until, amount_expected, copay_amount, warnings)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [ctx.tenantId, ap.id, patient.id, cov.convenio?.id ?? null, cov.plano?.id ?? null, finStatus,
     b.guia?.numero ?? null, ctx.isBot ? null : b.guia?.senha ?? null, b.guia?.validade ?? null,
     cov.valor_previsto, cov.coparticipacao, JSON.stringify(cov.avisos)]);

  // 9. Mapa cirúrgico: sala + RPA + equipe + leito/UTI pós-operatório
  if (p.appointment_type === 'cirurgia') await bookSurgery(db, ctx, ap, p, slot, b);

  // 10. Fila de espera atendida
  if (b.waitlist_id)
    await db.query(`UPDATE waitlist SET status = 'agendado', appointment_id = $2 WHERE id = $1 AND patient_id = $3`,
                   [b.waitlist_id, ap.id, patient.id]);

  // 11. Auditoria + eventos (outbox, mesma transação)
  await audit(db, ctx, { entity: 'appointment', entityId: ap.id, action: opts.rescheduledFrom ? 'reagendamento' : 'criacao',
    newStatus: 'agendado', reason: b.encaixe_motivo ?? b.observacoes,
    diff: { protocolo: ap.protocol, procedimento: p.code, inicio: slot.start, financeiro: finStatus, estoque: stock.status } });
  // ex.: frações 2..N da radioterapia: sem uma mensagem de WhatsApp por sessão (e sem remontar o agendamento)
  if (opts.silent) return { id: ap.id as string, protocolo: ap.protocol as string, inicio: new Date(ap.start_at).toISOString(), dto: null };
  const dto = await getAppointment(db, ctx, ap.id);
  await enqueue(db, ctx.tenantId, opts.rescheduledFrom ? 'appointment.rescheduled' : 'appointment.created',
                webhookData(dto, { agendamento_anterior_id: opts.rescheduledFrom }));
  if (dto.preparo) await enqueue(db, ctx.tenantId, 'appointment.preparo', webhookData(dto));
  return { id: dto.id, protocolo: dto.protocolo, inicio: dto.inicio, dto };
}

async function bookSurgery(db: Db, ctx: Ctx, ap: any, p: Procedure, slot: ResolvedSlot, b: CreateAppointmentInput) {
  const opEnd = new Date(slot.start.getTime() + p.duration_minutes * 60_000);
  const rpaEnd = new Date(opEnd.getTime() + p.rpa_minutes * 60_000);
  const hasOpme = (await db.query(
    `SELECT 1 FROM procedure_items pi JOIN inventory_items i ON i.id = pi.inventory_item_id
      WHERE pi.procedure_id = $1 AND i.category = 'opme' LIMIT 1`, [p.id])).rowCount! > 0;
  const { rows: [sg] } = await db.query(
    `INSERT INTO surgeries (tenant_id, appointment_id, anesthesia_type, laterality, estimated_room_minutes, rpa_start, rpa_end, opme_required)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [ctx.tenantId, ap.id, b.cirurgia?.anestesia ?? null, b.cirurgia?.lateralidade ?? null,
     p.duration_minutes + p.turnover_minutes, opEnd, rpaEnd, hasOpme]);
  const team = [{ profissional_id: slot.professionalId, papel: 'cirurgiao' }, ...(b.cirurgia?.equipe ?? [])]
    .filter((t) => t.profissional_id);
  for (const t of team) {
    if (t.papel !== 'cirurgiao') {
      // Membro da equipe não pode estar em outra cirurgia/consulta no mesmo período
      const busy = await db.query(
        `SELECT 1 FROM appointments a LEFT JOIN surgery_team st ON st.surgery_id IN (SELECT id FROM surgeries WHERE appointment_id = a.id)
          WHERE a.status = ANY($4) AND tstzrange(a.start_at, a.end_at) && tstzrange($2, $3) AND a.id <> $5
            AND (a.professional_id = $1 OR st.professional_id = $1) LIMIT 1`,
        [t.profissional_id, slot.start, slot.end, ACTIVE, ap.id]);
      if (busy.rowCount) throw new AppError(409, 'EQUIPE_INDISPONIVEL', `Profissional ${t.profissional_id} (${t.papel}) indisponível no horário`);
    }
    await db.query(`INSERT INTO surgery_team (tenant_id, surgery_id, professional_id, role) VALUES ($1,$2,$3,$4)`,
                   [ctx.tenantId, sg.id, t.profissional_id, t.papel]);
  }
  if (p.postop_bed_kind) {
    let bedId = slot.bedId;
    if (bedId) {
      await db.query(`SELECT id FROM beds WHERE id = $1 FOR UPDATE`, [bedId]);
      const taken = await db.query(
        `SELECT 1 FROM bed_reservations WHERE bed_id = $1 AND status <> 'liberado'
            AND period && tstzrange($2::timestamptz, $2::timestamptz + make_interval(days => $3))`, [bedId, rpaEnd, Math.max(p.postop_days, 1)]);
      if (taken.rowCount) bedId = null;
    }
    bedId ??= (await db.query(`SELECT free_bed($1, $2, $3) AS id`, [p.postop_bed_kind, rpaEnd, p.postop_days])).rows[0].id;
    if (!bedId) throw new AppError(409, 'LEITO_INDISPONIVEL', `Sem leito ${p.postop_bed_kind} disponível para o pós-operatório`);
    await db.query(
      `INSERT INTO bed_reservations (tenant_id, bed_id, appointment_id, period)
       VALUES ($1,$2,$3, tstzrange($4::timestamptz, $4::timestamptz + make_interval(days => $5)))`,
      [ctx.tenantId, bedId, ap.id, rpaEnd, Math.max(p.postop_days, 1)]);
  }
}

// =====================================================================================
// Leitura
// =====================================================================================
export async function getAppointment(db: Db, ctx: Ctx, id: string, lock = false) {
  const { rows: [a] } = await db.query(
    `SELECT a.*, p.name AS patient_name, p.cpf, p.medical_record, p.phone_whatsapp,
            pr.code AS proc_code, pr.name AS proc_name, pr.preparo_id,
            tp.code AS tp_code, tp.name AS tp_name,
            prof.name AS prof_name, r.name AS room_name, r.floor AS room_floor,
            e.name AS eq_name, ch.code AS chair_code, sp.name AS specialty_name
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       JOIN procedures pr ON pr.id = a.procedure_id
       JOIN rooms r ON r.id = a.room_id
       LEFT JOIN therapy_protocols tp ON tp.id = a.therapy_protocol_id
       LEFT JOIN professionals prof ON prof.id = a.professional_id
       LEFT JOIN equipments e ON e.id = a.equipment_id
       LEFT JOIN chairs ch ON ch.id = a.chair_id
       LEFT JOIN specialties sp ON sp.id = a.specialty_id
      WHERE a.id = $1 ${lock ? 'FOR UPDATE OF a' : ''}`, [id]);
  if (!a) throw notFound('Agendamento');
  const fin = (await db.query(
    `SELECT f.*, i.name AS insurer_name, pl.name AS plan_name FROM financial_records f
       LEFT JOIN insurers i ON i.id = f.insurer_id LEFT JOIN insurance_plans pl ON pl.id = f.plan_id
      WHERE f.appointment_id = $1`, [id])).rows[0];
  const res = (await db.query(
    `SELECT i.code, i.name, i.category, r.quantity, r.status FROM inventory_reservations r
       JOIN inventory_items i ON i.id = r.inventory_item_id WHERE r.appointment_id = $1 ORDER BY i.code`, [id])).rows;
  const surgery = a.type === 'cirurgia' ? (await db.query(
    `SELECT s.*, (SELECT json_agg(json_build_object('nome', pf.name, 'papel', st.role)) FROM surgery_team st
                    JOIN professionals pf ON pf.id = st.professional_id WHERE st.surgery_id = s.id) AS equipe,
            (SELECT json_build_object('leito', b.code, 'tipo', b.kind, 'inicio', lower(br.period), 'fim', upper(br.period), 'status', br.status)
               FROM bed_reservations br JOIN beds b ON b.id = br.bed_id WHERE br.appointment_id = s.appointment_id
              ORDER BY br.created_at DESC LIMIT 1) AS leito
       FROM surgeries s WHERE s.appointment_id = $1`, [id])).rows[0] : null;
  const preparo = await getPreparo(db, a.preparo_id);
  const tz = ctx.timezone;

  return {
    id: a.id as string,
    protocolo: a.protocol as string,
    status: a.status as string,
    tipo: a.type as string,
    subtipo: a.subtype as string,
    grupo_id: (a.group_id ?? null) as string | null,
    paciente: {
      id: ctx.isBot ? undefined : a.patient_id,
      nome: a.patient_name, cpf: maskCpf(a.cpf), prontuario: a.medical_record,
      telefone: ctx.isBot ? undefined : a.phone_whatsapp,
    },
    procedimento: { codigo: a.proc_code, nome: a.proc_name },
    protocolo_terapeutico: a.tp_code ? { codigo: a.tp_code, nome: a.tp_name, ciclo: a.cycle_number } : null,
    especialidade: a.specialty_name,
    inicio: a.start_at.toISOString(), fim: a.end_at.toISOString(),
    inicio_local: fmtLocal(a.start_at, tz), dia_semana: weekdayLocal(a.start_at, tz),
    profissional: a.professional_id ? { id: a.professional_id, nome: a.prof_name } : null,
    local: { sala: a.room_name, andar: a.room_floor, equipamento: a.eq_name, poltrona: a.chair_code },
    validacao_farmaceutica: a.pharma_validation_status,
    encaixe_motivo: a.encaixe_reason,
    cancelamento_motivo: a.cancel_reason,
    origem: a.source,
    confirmado_em: a.confirmed_at,
    financeiro: fin && {
      id: ctx.isBot ? undefined : fin.id,
      status: fin.status, convenio: fin.insurer_name ?? 'Particular', plano: fin.plan_name,
      guia: fin.guide_number, autorizacao: ctx.isBot ? undefined : fin.authorization_number,
      valor_previsto: ctx.isBot ? undefined : fin.amount_expected, coparticipacao: fin.copay_amount, avisos: fin.warnings,
    },
    estoque: { reservas: res.map((r) => ({ item: r.name, codigo: r.code, categoria: r.category, quantidade: r.quantity, status: r.status })),
               alertas: a.inventory_alerts },
    cirurgia: surgery && {
      status_mapa: surgery.map_status, anestesia: surgery.anesthesia_type, lateralidade: surgery.laterality,
      tempo_sala_min: surgery.estimated_room_minutes, rpa_inicio: surgery.rpa_start, rpa_fim: surgery.rpa_end,
      opme: surgery.opme_required, equipe: surgery.equipe, leito_pos_operatorio: surgery.leito,
    },
    preparo,
    mensagem_whatsapp: buildMessage(a, preparo, fin, tz),
    criado_em: a.created_at,
    _internal: { patient_id: a.patient_id, phone: a.phone_whatsapp, cpf: a.cpf, procedure_id: a.procedure_id,
                 specialty_id: a.specialty_id, professional_id: a.professional_id, start_at: a.start_at, version: a.version },
  };
}
export type AppointmentDTO = Awaited<ReturnType<typeof getAppointment>>;

function buildMessage(a: any, preparo: any, fin: any, tz: string): string {
  const lines = [
    `✅ *${a.proc_name}*`,
    `📅 ${weekdayLocal(a.start_at, tz)}, ${fmtLocal(a.start_at, tz)}`,
    `📍 ${a.room_name}${a.room_floor ? ` – ${/\d/.test(a.room_floor) ? a.room_floor + ' andar' : a.room_floor}` : ''}${a.chair_code ? ` – ${a.chair_code}` : ''}`,
  ];
  if (a.prof_name) lines.push(`👩‍⚕️ ${a.prof_name}`);
  lines.push(`🔖 Protocolo: *${a.protocol}*`);
  if (fin?.status === 'pendente_autorizacao') lines.push('📝 Aguardando autorização do convênio. Avisaremos quando a guia for liberada.');
  if (fin?.status === 'particular_pendente') lines.push('💳 Atendimento particular: pagamento na recepção.');
  if (a.pharma_validation_status === 'pendente') lines.push('💊 Sua prescrição passará pela validação da farmácia antes da sessão.');
  if (preparo) lines.push('', preparo.texto_whatsapp);
  return lines.join('\n');
}

/** Payload enviado à plataforma de WhatsApp (contém o telefone para disparo). */
export function webhookData(dto: AppointmentDTO, extra: Record<string, unknown> = {}) {
  const { _internal, ...pub } = dto;
  return { ...pub, paciente: { ...pub.paciente, telefone: _internal.phone }, ...extra };
}

export function publicView(dto: AppointmentDTO) {
  const { _internal, ...pub } = dto;
  return pub;
}

export async function listByPatient(db: Db, ctx: Ctx, q: { telefone?: string; cpf?: string; prontuario?: string; incluir_passados?: boolean }) {
  const patients = await findPatients(db, q);
  if (!patients.length) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', 'Nenhum paciente encontrado com os dados informados');
  const out = [];
  for (const p of patients) {
    const { rows } = await db.query(
      `SELECT id FROM appointments WHERE patient_id = $1
          AND ($2 OR (start_at >= now() - interval '1 day' AND status IN ('agendado','confirmado','em_atendimento')))
        ORDER BY start_at LIMIT 50`, [p.id, !!q.incluir_passados]);
    const ags = [];
    for (const r of rows) {
      const d = publicView(await getAppointment(db, ctx, r.id));
      ags.push(ctx.isBot ? { ...d, preparo: d.preparo ? { titulo: d.preparo.titulo } : null, mensagem_whatsapp: undefined } : d);
    }
    out.push({
      paciente: { id: ctx.isBot ? undefined : p.id, nome: p.name, cpf: maskCpf(p.cpf), prontuario: p.medical_record,
                  convenio_id: p.insurer_id, plano_id: p.plan_id },
      agendamentos: ags,
    });
  }
  return { pacientes: out };
}

// =====================================================================================
// Transições de status
// =====================================================================================
function assertOwnership(ctx: Ctx, dto: AppointmentDTO, o: { telefone?: string; cpf?: string }) {
  if (!ctx.isBot) return;
  const okPhone = o.telefone && dto._internal.phone === normalizePhone(o.telefone);
  const okCpf = o.cpf && dto._internal.cpf === o.cpf.replace(/\D/g, '');
  if (!okPhone && !okCpf)
    throw forbidden('Agendamento não pertence ao paciente desta conversa (informe telefone ou cpf do titular).');
}

const TRANSITIONS: Record<string, string[]> = {
  agendado: ['confirmado', 'em_atendimento', 'realizado', 'faltou', 'cancelado', 'reagendado'],
  confirmado: ['em_atendimento', 'realizado', 'faltou', 'cancelado', 'reagendado'],
  em_atendimento: ['realizado'],
};
function assertTransition(from: string, to: string) {
  if (!TRANSITIONS[from]?.includes(to))
    throw new AppError(409, 'TRANSICAO_INVALIDA', `Não é possível passar de '${from}' para '${to}'`);
}

async function setStatus(db: Db, id: string, status: string, extra: Record<string, unknown> = {}) {
  const cols = Object.keys(extra);
  await db.query(
    `UPDATE appointments SET status = $2, version = version + 1 ${cols.map((c, i) => `, ${c} = $${i + 3}`).join('')} WHERE id = $1`,
    [id, status, ...cols.map((c) => extra[c])]);
}

export async function confirmAppointment(db: Db, ctx: Ctx, id: string, o: z.infer<typeof ownershipSchema>) {
  const dto = await getAppointment(db, ctx, id, true);
  assertOwnership(ctx, dto, o);
  if (dto.status === 'confirmado') return { ...publicView(dto), ja_confirmado: true };
  assertTransition(dto.status, 'confirmado');
  if (new Date(dto.inicio) < new Date()) throw new AppError(422, 'HORARIO_PASSADO', 'Agendamento já passou');
  await setStatus(db, id, 'confirmado', { confirmed_at: new Date() });
  await audit(db, ctx, { entity: 'appointment', entityId: id, action: 'confirmacao', oldStatus: dto.status, newStatus: 'confirmado',
                         reason: (ctx.role as string) === 'paciente' ? 'Paciente confirmou presença pelo portal' : ctx.isBot ? 'Paciente confirmou presença via WhatsApp' : 'Confirmado pela recepção' });
  const out = await getAppointment(db, ctx, id);
  await enqueue(db, ctx.tenantId, 'appointment.confirmed', webhookData(out));
  return publicView(out);
}

interface Liberar {
  id: string; status: string; type: string; procedure_id: string; specialty_id: string | null;
  professional_id: string | null; start_at: Date; procedure_name: string;
}

/** Libera agenda, estorna estoque, cancela financeiro, libera leito e avisa a fila de espera. */
export async function releaseAppointment(db: Db, ctx: Ctx, dto: AppointmentDTO, newStatus: 'cancelado' | 'faltou' | 'reagendado', reason: string) {
  return liberar(db, ctx, [{ id: dto.id, status: dto.status, type: dto.tipo, procedure_id: dto._internal.procedure_id,
    specialty_id: dto._internal.specialty_id, professional_id: dto._internal.professional_id,
    start_at: dto._internal.start_at, procedure_name: dto.procedimento.nome }], newStatus, reason);
}

/** Mesma liberação para vários agendamentos (ex.: suspensão de plano), com um número fixo de idas ao banco. */
export async function releaseAppointments(db: Db, ctx: Ctx, ids: string[], newStatus: 'cancelado' | 'faltou' | 'reagendado', reason: string) {
  if (!ids.length) return { estornos: 0, notified: 0 };
  const { rows } = await db.query(
    `SELECT a.id, a.status, a.type, a.procedure_id, a.specialty_id, a.professional_id, a.start_at, p.name AS procedure_name
       FROM appointments a JOIN procedures p ON p.id = a.procedure_id
      WHERE a.id = ANY($1::uuid[]) ORDER BY a.start_at, a.id FOR UPDATE OF a`, [ids]);
  return liberar(db, ctx, rows, newStatus, reason);
}

async function liberar(db: Db, ctx: Ctx, alvos: Liberar[], newStatus: 'cancelado' | 'faltou' | 'reagendado', reason: string) {
  const ids = alvos.map((a) => a.id);
  // status, financeiro, leitos e mapa cirúrgico numa ida; devolve os leitos que estavam ocupados
  const { rows: ocupados } = await db.query(
    `WITH ap AS (UPDATE appointments SET status = $2::text::appointment_status, version = version + 1,
                        cancel_reason = CASE WHEN $2::text = 'faltou' THEN cancel_reason ELSE $3 END
                  WHERE id = ANY($1::uuid[]))
        , fin AS (UPDATE financial_records SET status = 'cancelado'
                   WHERE appointment_id = ANY($1::uuid[]) AND status NOT IN ('faturado','particular_pago'))
        , cir AS (UPDATE surgeries SET map_status = 'suspenso' WHERE appointment_id = ANY($1::uuid[]))
        , tel AS (UPDATE telehealth_sessions SET status = 'cancelada', cancel_reason = left('Consulta ' || $2::text || ': ' || coalesce($3, ''), 300)
                   WHERE appointment_id = ANY($1::uuid[]) AND status = 'agendada')
        , br AS (SELECT id, bed_id, status FROM bed_reservations WHERE appointment_id = ANY($1::uuid[]) FOR UPDATE)
        , lib AS (UPDATE bed_reservations x SET status = 'liberado' FROM br WHERE x.id = br.id)
     SELECT id, bed_id FROM br WHERE status = 'ocupado'`, [ids, newStatus, reason]);
  const { total: estornos, porAgendamento } = await settlePorAgendamento(db, ctx, ids, 'estorno');
  // leito que estava ocupado precisa de limpeza terminal antes de receber outro paciente
  for (const o of ocupados) await abrirTerminalDoLeito(db, ctx, o.bed_id, o.id);
  await auditMany(db, ctx, alvos.map((a) => ({ entity: 'appointment', entityId: a.id, action: newStatus, oldStatus: a.status, newStatus, reason,
                                                diff: { estoque_estornado_itens: porAgendamento.get(a.id) ?? 0 } })));
  let notified = 0;
  let futuros = alvos.filter((a) => new Date(a.start_at) > new Date());
  if (futuros.length > 1) {
    // em lote, só percorre a fila se houver alguém aguardando um desses tipos
    const { rows: [f] } = await db.query(
      `SELECT EXISTS (SELECT 1 FROM waitlist WHERE status = 'aguardando' AND type::text = ANY($1::text[])) AS tem`,
      [[...new Set(futuros.map((a) => a.type))]]);
    if (!f.tem) futuros = [];
  }
  for (const a of futuros)
    notified += await notifyWaitlist(db, ctx, { id: a.id, type: a.type, procedure_id: a.procedure_id, specialty_id: a.specialty_id,
      professional_id: a.professional_id, start_at: new Date(a.start_at), procedure_name: a.procedure_name });
  return { estornos, notified };
}

export async function cancelAppointment(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelSchema>) {
  const dto = await getAppointment(db, ctx, id, true);
  assertOwnership(ctx, dto, b);
  if (dto.status === 'cancelado') return { ...publicView(dto), ja_cancelado: true };
  assertTransition(dto.status, 'cancelado');
  if (ctx.isBot && new Date(dto.inicio).getTime() - Date.now() < ctx.settings.bot_cancel_min_hours * 3_600_000)
    throw new AppError(422, 'CANCELAMENTO_FORA_DO_PRAZO',
      `Cancelamento pelo WhatsApp só até ${ctx.settings.bot_cancel_min_hours}h antes. Encaminhe para a recepção.`);
  const r = await releaseAppointment(db, ctx, dto, 'cancelado', b.motivo);
  const out = await getAppointment(db, ctx, id);
  await enqueue(db, ctx.tenantId, 'appointment.cancelled', webhookData(out, { motivo: b.motivo }));
  return { ...publicView(out), estoque_estornado_itens: r.estornos, fila_espera_notificados: r.notified };
}

export async function rescheduleAppointment(db: Db, ctx: Ctx, id: string, b: z.infer<typeof rescheduleSchema>) {
  const old = await getAppointment(db, ctx, id, true);
  assertOwnership(ctx, old, b);
  assertTransition(old.status, 'reagendado');
  if (ctx.isBot && new Date(old.inicio).getTime() - Date.now() < ctx.settings.bot_cancel_min_hours * 3_600_000)
    throw new AppError(422, 'REAGENDAMENTO_FORA_DO_PRAZO',
      `Reagendamento pelo WhatsApp só até ${ctx.settings.bot_cancel_min_hours}h antes. Encaminhe para a recepção.`);
  const fin = (await db.query(`SELECT * FROM financial_records WHERE appointment_id = $1`, [id])).rows[0];
  const { rows: [ap] } = await db.query(`SELECT * FROM appointments WHERE id = $1`, [id]);
  // Libera o horário antigo ANTES (mesma transação): se o novo falhar, tudo volta.
  await releaseAppointment(db, ctx, old, 'reagendado', b.motivo);
  const created = await createAppointment(db, ctx, {
    slot_token: b.slot_token,
    paciente: { id: old._internal.patient_id, cpf: old._internal.cpf ?? undefined, prontuario: old.paciente.prontuario ?? undefined },
    subtipo: ['primeira_consulta', 'retorno', 'parecer'].includes(ap.subtype) ? ap.subtype : undefined,
    convenio_id: fin?.insurer_id ?? undefined, plano_id: fin?.plan_id ?? undefined,
    aceita_particular: fin?.status?.startsWith('particular') ?? false, ciclo: ap.cycle_number ?? undefined,
    guia: fin?.guide_number ? { numero: fin.guide_number, senha: fin.authorization_number ?? undefined } : undefined,
    observacoes: `Reagendado de ${old.protocolo}: ${b.motivo}`,
  }, { rescheduledFrom: id, ignoreId: id });
  // Autorização obtida para o agendamento original é aproveitada
  if (fin?.status === 'autorizado')
    await db.query(`UPDATE financial_records SET status = 'autorizado', authorization_number = $2 WHERE appointment_id = $1`,
                   [created.id, fin.authorization_number]);
  return { agendamento_anterior: { id, protocolo: old.protocolo, status: 'reagendado' }, novo_agendamento: publicView(await getAppointment(db, ctx, created.id)) };
}

/** Recepção/enfermagem: check-in, realização (baixa de estoque + faturamento), falta. */
export async function changeStatus(db: Db, ctx: Ctx, id: string, b: z.infer<typeof statusSchema>) {
  const dto = await getAppointment(db, ctx, id, true);
  assertTransition(dto.status, b.status);
  if (b.status === 'em_atendimento' && dto.tipo === 'medicacao' && dto.validacao_farmaceutica !== 'validado')
    throw new AppError(422, 'VALIDACAO_FARMACEUTICA_PENDENTE', 'Infusão só pode iniciar após validação farmacêutica da prescrição.');
  if (b.status === 'realizado' && dto.tipo === 'medicacao') {
    const { rows: [em] } = await db.query(
      `SELECT i.drug FROM drug_administrations d JOIN chemo_prescription_items i ON i.id = d.prescription_item_id
        WHERE d.appointment_id = $1 AND d.status = 'em_andamento' LIMIT 1`, [id]);
    if (em) throw new AppError(422, 'ADMINISTRACAO_EM_ANDAMENTO', `${em.drug} ainda está em infusão: conclua ou interrompa na aba Enfermagem antes de dar alta`);
  }
  if (b.status === 'faltou') {
    const r = await releaseAppointment(db, ctx, dto, 'faltou', b.motivo ?? 'Paciente não compareceu');
    const out = await getAppointment(db, ctx, id);
    await enqueue(db, ctx.tenantId, 'appointment.no_show', webhookData(out));
    return { ...publicView(out), fila_espera_notificados: r.notified };
  }
  await setStatus(db, id, b.status);
  if (b.status === 'realizado') {
    await settle(db, ctx, id, 'baixa');
    await db.query(
      `UPDATE financial_records SET status = 'faturado', billed_at = now() WHERE appointment_id = $1 AND status IN ('autorizado','isento_coberto')`, [id]);
    await db.query(
      `UPDATE financial_records SET warnings = warnings || '["Realizado sem autorização da operadora: risco de glosa"]'::jsonb
        WHERE appointment_id = $1 AND status = 'pendente_autorizacao'`, [id]);
    await db.query(`UPDATE surgeries SET map_status = 'finalizado' WHERE appointment_id = $1`, [id]);
  }
  if (b.status === 'em_atendimento') await db.query(`UPDATE surgeries SET map_status = 'em_sala' WHERE appointment_id = $1`, [id]);
  await audit(db, ctx, { entity: 'appointment', entityId: id, action: b.status, oldStatus: dto.status, newStatus: b.status, reason: b.motivo });
  const out = await getAppointment(db, ctx, id);
  if (b.status === 'realizado') await enqueue(db, ctx.tenantId, 'appointment.completed', webhookData(out));
  return publicView(out);
}

export async function pharmaValidate(db: Db, ctx: Ctx, id: string, b: z.infer<typeof pharmaSchema>) {
  const dto = await getAppointment(db, ctx, id, true);
  if (dto.validacao_farmaceutica === 'nao_aplicavel') throw new AppError(422, 'NAO_APLICAVEL', 'Agendamento não exige validação farmacêutica');
  if (!ACTIVE.includes(dto.status)) throw new AppError(409, 'TRANSICAO_INVALIDA', `Agendamento ${dto.status}`);
  if (b.status === 'reprovado' && !b.motivo) throw new AppError(422, 'MOTIVO_OBRIGATORIO', 'Reprovação exige motivo');
  await db.query(`UPDATE appointments SET pharma_validation_status = $2, pharma_validated_by = $3, pharma_validated_at = now(),
                    version = version + 1 WHERE id = $1`, [id, b.status, ctx.actorName]);
  await audit(db, ctx, { entity: 'appointment', entityId: id, action: 'validacao_farmaceutica',
                         oldStatus: dto.validacao_farmaceutica, newStatus: b.status, reason: b.motivo });
  const out = await getAppointment(db, ctx, id);
  await enqueue(db, ctx.tenantId, 'appointment.pharma_validated', webhookData(out, { motivo: b.motivo }));
  return publicView(out);
}

export async function updateAuthorization(db: Db, ctx: Ctx, id: string, b: z.infer<typeof authorizationSchema>) {
  const dto = await getAppointment(db, ctx, id, true);
  const fin = (await db.query(`SELECT * FROM financial_records WHERE appointment_id = $1 FOR UPDATE`, [id])).rows[0];
  if (!fin || !['pendente_autorizacao', 'negado', 'autorizado'].includes(fin.status))
    throw new AppError(409, 'TRANSICAO_INVALIDA', `Status financeiro atual '${fin?.status}' não admite autorização`);
  if (b.status === 'autorizado' && !b.senha) throw new AppError(422, 'SENHA_OBRIGATORIA', 'Informe a senha de autorização da operadora');
  await db.query(
    `UPDATE financial_records SET status = $2, guide_number = coalesce($3, guide_number), authorization_number = coalesce($4, authorization_number),
            authorization_valid_until = coalesce($5::date, authorization_valid_until) WHERE id = $1`,
    [fin.id, b.status, b.numero_guia ?? null, b.senha ?? null, b.validade ?? null]);
  await audit(db, ctx, { entity: 'financial_record', entityId: fin.id, action: 'autorizacao', oldStatus: fin.status, newStatus: b.status,
                         reason: b.motivo, diff: { agendamento: dto.protocolo, guia: b.numero_guia } });
  const out = await getAppointment(db, ctx, id);
  await enqueue(db, ctx.tenantId, 'appointment.authorization_updated', webhookData(out, { motivo: b.motivo }));
  return publicView(out);
}
