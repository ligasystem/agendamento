/**
 * Integração com o LigaZap (atendimento de WhatsApp com assistente por regras).
 *
 * O LigaZap tem a própria agenda simples (especialidade → profissional → grade) e um conector de API
 * sem código que chama a agenda oficial do hospital. Este módulo é essa agenda oficial:
 *  - entrada (LigaZap lê):   especialidades, convênios, profissionais e horários OCUPADOS;
 *  - saída (LigaZap envia):  agendamento criado, remarcado, cancelado, confirmado e pedidos de horário.
 *
 * Regras:
 *  - Cada especialidade do LigaZap corresponde a UM procedimento de consulta agendável pelo WhatsApp
 *    (o de "primeira consulta"; sem ele, o primeiro em ordem alfabética). Retorno e parecer ficam com a recepção.
 *  - "Ocupado" = o dia inteiro do profissional MENOS os horários que o LigaSystem tem livres para esse
 *    procedimento (salas, bloqueios, antecedência mínima e regras do WhatsApp já aplicadas). Assim o LigaZap
 *    só oferece o que o LigaSystem aceita.
 *  - O agendamento é refeito aqui com a mesma checagem do agente (slot livre, cobertura, conflito do paciente,
 *    estoque) e só aceita o início exato de um horário livre do LigaSystem.
 *  - Idempotência pela referência externa (id da consulta ou do pedido no LigaZap): reenvio = mesma resposta.
 *  - Cancelar e confirmar só valem para agendamentos que vieram do LigaZap. Os prazos de cancelamento são
 *    do LigaZap (o paciente já foi avisado lá): aqui o cancelamento sempre é aceito e fica na auditoria.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { isValidCpf, normalizePhone } from '../lib/format.js';
import { encodeSlot } from '../lib/slotToken.js';
import { audit } from './audit.js';
import { getProcedure, occupancyMinutes, type Procedure } from './catalog.js';
import { findSlots, type SlotRow } from './availability.js';
import { cancelAppointment, confirmAppointment, createAppointment, getAppointment, rescheduleAppointment } from './appointments.js';
import { addToWaitlist } from './waitlist.js';

const ORIGEM = 'LigaZap';
const refConsulta = (id: string) => `ligazap:consulta:${id}`;
const refPedido = (id: string) => `ligazap:pedido:${id}`;

/** Ações que o LigaZap já decidiu com o paciente: os prazos do agente não se aplicam aqui. */
const asIntegration = (ctx: Ctx): Ctx => ({ ...ctx, isBot: false });

const isoDateTime = z.string().datetime({ offset: true });
const optText = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || undefined);
const optDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish().transform((v) => v || undefined);

const pacienteCampos = {
  paciente_nome: z.string().trim().min(2).max(120),
  paciente_nascimento: optDate,
  paciente_cpf: z.string().nullish().transform((v) => (v ? v.replace(/\D/g, '') : undefined)),
  telefone: z.string().nullish().transform((v) => (v ? v.replace(/\D/g, '') : undefined)),
};

export const ligazapCreateSchema = z.object({
  consulta_id: z.string().uuid({ message: 'consulta_id (id da consulta no LigaZap) obrigatório' }),
  codigo: optText(20),
  especialidade_id: z.string().trim().min(1, 'especialidade_id obrigatório'),
  profissional_id: z.string().uuid({ message: 'profissional_id inválido (use o id do LigaSystem)' }),
  convenio_id: z.string().uuid().nullish().transform((v) => v || undefined),
  inicio: isoDateTime,
  observacao: optText(500),
  ...pacienteCampos,
});
export const ligazapRescheduleSchema = z.object({
  consulta_id: z.string().uuid(),
  profissional_id: z.string().uuid(),
  inicio: isoDateTime,
  motivo: optText(300),
  // Opcionais: usados quando o LigaSystem não tem a consulta anterior (ela nunca chegou aqui).
  codigo: optText(20),
  especialidade_id: z.string().trim().nullish().transform((v) => v || undefined),
  convenio_id: z.string().uuid().nullish().or(z.literal('')).transform((v) => v || undefined),
  observacao: optText(500),
  paciente_nome: z.string().trim().max(120).nullish().transform((v) => (v && v.length >= 2 ? v : undefined)),
  paciente_nascimento: optDate,
  paciente_cpf: pacienteCampos.paciente_cpf,
  telefone: pacienteCampos.telefone,
});
export const ligazapCancelSchema = z.object({ motivo: optText(300) });
export const ligazapStatusSchema = z.object({ status: z.string().trim().min(1) });
export const ligazapRequestSchema = z.object({
  id: z.string().uuid({ message: 'id (do pedido no LigaZap) obrigatório' }),
  codigo: optText(20),
  especialidade_id: z.string().trim().min(1),
  profissional_id: z.string().uuid().nullish().transform((v) => v || undefined),
  convenio_id: z.string().uuid().nullish().transform((v) => v || undefined),
  preferencia_dia: optDate,
  preferencia_periodo: z.enum(['manha', 'tarde', 'noite']).nullish(),
  motivo: optText(40),
  ...pacienteCampos,
});
export const ligazapBusySchema = z.object({ inicio: isoDateTime, fim: isoDateTime })
  .refine((q) => Date.parse(q.fim) > Date.parse(q.inicio), { message: 'fim deve ser depois de inicio', path: ['fim'] })
  .refine((q) => Date.parse(q.fim) - Date.parse(q.inicio) <= 92 * 86_400_000, { message: 'janela máxima de 92 dias', path: ['fim'] });

// =====================================================================================
// Catálogo
// =====================================================================================
/** Procedimento que representa a especialidade no LigaZap (null = especialidade não vai para o LigaZap). */
async function mainProcedures(db: Db): Promise<Map<string, Procedure & { specialty_code: string; specialty_name: string }>> {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (p.specialty_id) p.*, s.code AS specialty_code, s.name AS specialty_name
       FROM procedures p JOIN specialties s ON s.id = p.specialty_id
      WHERE p.active AND p.bot_bookable AND p.appointment_type = 'consulta'
      ORDER BY p.specialty_id, (p.default_subtype = 'primeira_consulta') DESC, p.name`);
  return new Map(rows.map((r: any) => [r.specialty_code, r]));
}

async function procedureForSpecialty(db: Db, code: string) {
  const p = (await mainProcedures(db)).get(code);
  if (!p) throw new AppError(422, 'ESPECIALIDADE_SEM_AGENDA',
    `A especialidade '${code}' não tem consulta agendável pelo WhatsApp no LigaSystem. Sincronize o catálogo no LigaZap.`);
  return p;
}

export async function listSpecialties(db: Db) {
  const map = await mainProcedures(db);
  return [...map.values()]
    .map((p) => ({ id: p.specialty_code, nome: p.specialty_name, tipo: 'consulta', procedimento: p.code, duracao_minutos: p.duration_minutes }))
    .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
}

export async function listInsurers(db: Db) {
  return (await db.query(`SELECT id, name AS nome FROM insurers WHERE active AND kind = 'convenio' ORDER BY name`)).rows;
}

/** Médicos ativos com agenda de consulta liberada para o WhatsApp numa especialidade que vai para o LigaZap. */
async function bookableProfessionals(db: Db) {
  const codes = [...(await mainProcedures(db)).keys()];
  if (!codes.length) return [];
  const { rows } = await db.query(
    `SELECT pf.id, pf.name AS nome, s.code AS especialidade_id, pf.council AS registro
       FROM professionals pf JOIN specialties s ON s.id = pf.specialty_id
      WHERE pf.active AND pf.kind = 'medico' AND s.code = ANY($1)
        AND EXISTS (SELECT 1 FROM schedule_templates t WHERE t.professional_id = pf.id AND t.active AND t.allow_bot
                      AND t.appointment_type = 'consulta' AND (t.valid_until IS NULL OR t.valid_until >= (now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date))
      ORDER BY pf.name`, [codes]);
  return rows as { id: string; nome: string; especialidade_id: string; registro: string | null }[];
}
export const listProfessionals = bookableProfessionals;

// =====================================================================================
// Grade (a grade é cadastrada só no LigaSystem; o LigaZap copia de hora em hora)
// =====================================================================================
/**
 * Uma linha por grade de consulta liberada para o WhatsApp e válida hoje. dia_semana no padrão do LigaZap
 * (0 = domingo); duracao_min = ocupação do procedimento da especialidade (os inícios do LigaZap caem na grade daqui).
 */
export async function listSchedule(db: Db) {
  const procs = await mainProcedures(db);
  const profs = await bookableProfessionals(db);
  if (!profs.length) return [];
  const { rows } = await db.query(
    `SELECT t.professional_id, t.weekday % 7 AS dia_semana, to_char(t.start_time, 'HH24:MI') AS hora_inicio,
            to_char(t.end_time, 'HH24:MI') AS hora_fim, t.procedure_ids
       FROM schedule_templates t
      WHERE t.active AND t.allow_bot AND t.appointment_type = 'consulta' AND t.professional_id = ANY($1)
        AND t.valid_from <= (now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date AND (t.valid_until IS NULL OR t.valid_until >= (now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date)
      ORDER BY t.professional_id, t.weekday, t.start_time`, [profs.map((p) => p.id)]);
  const specOf = new Map(profs.map((p) => [p.id, p.especialidade_id]));
  return rows.flatMap((r: any) => {
    const p = procs.get(specOf.get(r.professional_id)!);
    if (!p || (r.procedure_ids && !r.procedure_ids.includes(p.id))) return [];
    return [{ profissional_id: r.professional_id, dia_semana: r.dia_semana, hora_inicio: r.hora_inicio, hora_fim: r.hora_fim,
              duracao_min: occupancyMinutes(p, null) }];
  });
}

// =====================================================================================
// Horários ocupados
// =====================================================================================
export async function listBusy(db: Db, ctx: Ctx, q: z.infer<typeof ligazapBusySchema>) {
  const from = new Date(q.inicio), to = new Date(q.fim);
  const days: { dia: string; ini: Date; fim: Date }[] = (await db.query(
    `SELECT d::date::text AS dia, (d::date::timestamp AT TIME ZONE $3) AS ini, ((d::date + 1)::timestamp AT TIME ZONE $3) AS fim
       FROM generate_series(($1::timestamptz AT TIME ZONE $3)::date, ($2::timestamptz AT TIME ZONE $3)::date, interval '1 day') d`,
    [from, to, ctx.timezone])).rows;
  const profs = await bookableProfessionals(db);
  const procs = await mainProcedures(db);
  const itens: { profissional_id: string; inicio: string; fim: string }[] = [];
  const bySpecialty = new Map<string, string[]>();
  for (const pf of profs) bySpecialty.set(pf.especialidade_id, [...(bySpecialty.get(pf.especialidade_id) ?? []), pf.id]);

  for (const [code, ids] of bySpecialty) {
    const p = procs.get(code)!;
    const free = await findSlots(db, ctx, {
      procedure: p, protocol: null, from: days[0].dia, to: days[days.length - 1].dia,
      limit: 20_000, perDay: 5_000, minStart: from,
    });
    for (const pfId of ids) {
      const mine = free.filter((s) => s.professional_id === pfId)
        .map((s) => [s.start_at.getTime(), s.end_at.getTime()] as [number, number]).sort((a, b) => a[0] - b[0]);
      // União dos livres; ocupado = dia − união (recortado à janela pedida)
      const merged: [number, number][] = [];
      for (const [a, b] of mine) {
        const last = merged[merged.length - 1];
        if (last && a <= last[1]) last[1] = Math.max(last[1], b); else merged.push([a, b]);
      }
      for (const d of days) {
        let cursor = Math.max(new Date(d.ini).getTime(), from.getTime());
        const end = Math.min(new Date(d.fim).getTime(), to.getTime());
        for (const [a, b] of merged) {
          if (b <= cursor || a >= end) continue;
          if (a > cursor) itens.push({ profissional_id: pfId, inicio: new Date(cursor).toISOString(), fim: new Date(a).toISOString() });
          cursor = Math.max(cursor, b);
        }
        if (cursor < end) itens.push({ profissional_id: pfId, inicio: new Date(cursor).toISOString(), fim: new Date(end).toISOString() });
      }
    }
  }
  return itens;
}

// =====================================================================================
// Paciente
// =====================================================================================
const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Identifica o paciente pelo CPF; sem CPF, pelo telefone da conversa + nome (um telefone pode ser de uma
 * família inteira). Não achou: cadastro mínimo (nome, telefone, nascimento e CPF se veio), se o hospital permite.
 */
async function resolveLigazapPatient(db: Db, ctx: Ctx, b: { paciente_nome: string; paciente_nascimento?: string; paciente_cpf?: string; telefone?: string }) {
  if (b.paciente_cpf && !isValidCpf(b.paciente_cpf)) throw new AppError(422, 'CPF_INVALIDO', 'CPF inválido');
  if (b.paciente_cpf) {
    const { rows } = await db.query(`SELECT * FROM patients WHERE cpf_hash = private.pii_hash($1) FOR UPDATE`, [b.paciente_cpf]);
    if (rows[0]) return rows[0];
  }
  const phone = b.telefone && b.telefone.length >= 10 ? normalizePhone(b.telefone) : null;
  if (phone) {
    const { rows } = await db.query(
      `SELECT * FROM patients WHERE phone_hash = private.pii_hash($1) AND ($2::date IS NULL OR birth_date IS NULL OR birth_date = $2::date)`,
      [phone, b.paciente_nascimento ?? null]);
    const same = rows.filter((r: any) => plain(r.name) === plain(b.paciente_nome));
    if (same.length === 1 && (!b.paciente_cpf || !same[0].cpf))
      return (await db.query(`SELECT * FROM patients WHERE id = $1 FOR UPDATE`, [same[0].id])).rows[0];
  }
  if (!ctx.settings.bot_can_create_patient)
    throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', 'Paciente não cadastrado no LigaSystem e o cadastro pelo WhatsApp está desligado.');
  if (!phone) throw new AppError(422, 'TELEFONE_OBRIGATORIO', 'Sem CPF, o telefone da conversa é obrigatório para identificar o paciente.');
  const { rows: [p] } = await db.query(
    `INSERT INTO patients (tenant_id, name, cpf, birth_date, phone_whatsapp, medical_record)
     VALUES ($1, $2, $3, $4, $5, 'PR-' || lpad(nextval('patient_mrn_seq')::text, 6, '0')) RETURNING *`,
    [ctx.tenantId, b.paciente_nome.trim(), b.paciente_cpf ?? null, b.paciente_nascimento ?? null, phone]);
  await audit(db, ctx, { entity: 'patient', entityId: p.id, action: 'cadastro_minimo', newStatus: 'ativo',
                         reason: `Cadastro criado por agendamento do WhatsApp (${ORIGEM})${b.paciente_cpf ? '' : ', sem CPF'}` });
  return p;
}

// =====================================================================================
// Agendamentos
// =====================================================================================
async function byRef(db: Db, ref: string) {
  return (await db.query(`SELECT id, protocol, status FROM appointments WHERE external_ref = $1`, [ref])).rows[0] as
    { id: string; protocol: string; status: string } | undefined;
}

/** Só agendamentos que vieram do LigaZap podem ser alterados por ele. */
async function ligazapAppointment(db: Db, id: string) {
  const { rows: [a] } = await db.query(`SELECT id, status, external_ref FROM appointments WHERE id = $1`, [id]);
  if (!a || !a.external_ref?.startsWith('ligazap:')) throw notFound('Agendamento do LigaZap');
  return a as { id: string; status: string };
}

/** Horário livre do LigaSystem que começa exatamente em `inicio` para o profissional. */
async function exactSlot(db: Db, ctx: Ctx, p: Procedure, professionalId: string, inicio: string, dayLocal: string): Promise<SlotRow> {
  const start = new Date(inicio);
  const slots = await findSlots(db, ctx, { procedure: p, protocol: null, professionalId, from: dayLocal, to: dayLocal,
                                           limit: 500, perDay: 500, minStart: start });
  const s = slots.find((x) => x.start_at.getTime() === start.getTime());
  if (!s) throw new AppError(409, 'HORARIO_INDISPONIVEL',
    'Este horário não está livre no LigaSystem (já ocupado ou fora da grade). A recepção precisa remarcar com o paciente.');
  return s;
}

const localDay = async (db: Db, ctx: Ctx, iso: string) =>
  (await db.query(`SELECT ($1::timestamptz AT TIME ZONE $2)::date::text AS d`, [iso, ctx.timezone])).rows[0].d as string;

const tokenFor = (ctx: Ctx, p: Procedure, s: SlotRow) => encodeSlot({
  tn: ctx.tenantId, pc: p.id, tp: null, s: s.start_at.toISOString(), e: s.end_at.toISOString(),
  pf: s.professional_id, rm: s.room_id, eq: s.equipment_id, ch: s.chair_id, bd: s.bed_id,
});

export async function ligazapCreate(db: Db, ctx: Ctx, b: z.infer<typeof ligazapCreateSchema>) {
  const ref = refConsulta(b.consulta_id);
  const prev = await byRef(db, ref);
  if (prev) return { id: prev.id, protocolo: prev.protocol, status: prev.status, ja_existente: true };

  const p = await procedureForSpecialty(db, b.especialidade_id);
  const slot = await exactSlot(db, ctx, p, b.profissional_id, b.inicio, await localDay(db, ctx, b.inicio));
  const patient = await resolveLigazapPatient(db, ctx, b);
  return book(db, ctx, ref, p, slot, patient, b.convenio_id,
    [`WhatsApp (${ORIGEM})${b.codigo ? ` · consulta ${b.codigo}` : ''}`, b.observacao]);
}

async function book(db: Db, ctx: Ctx, ref: string, p: Procedure, slot: SlotRow,
                    patient: { id: string; insurer_id?: string | null; plan_id?: string | null },
                    convenioId: string | undefined, notes: (string | undefined)[], rescheduledFrom?: string) {
  const sameInsurer = convenioId && patient.insurer_id === convenioId;
  const created = await createAppointment(db, asIntegration(ctx), {
    slot_token: tokenFor(ctx, p, slot),
    paciente: { id: patient.id },
    convenio_id: convenioId,
    plano_id: sameInsurer ? patient.plan_id ?? undefined : undefined,
    aceita_particular: !convenioId,
    observacoes: notes.filter(Boolean).join(' — ').slice(0, 500),
  }, rescheduledFrom ? { rescheduledFrom } : {});
  await db.query(`UPDATE appointments SET external_ref = $2 WHERE id = $1`, [created.id, ref]);
  return { id: created.id, protocolo: created.protocolo, status: created.status, ja_existente: false };
}

/**
 * O LigaZap remarca cancelando a consulta antiga e criando outra; os dois eventos saem juntos e o
 * "cancelada" da antiga costuma chegar primeiro. Por isso:
 *  - anterior ainda ativa → remarcação normal do LigaSystem (libera o horário e cria o novo);
 *  - anterior já cancelada/remarcada, ou desconhecida (nunca chegou aqui) → cria a nova consulta,
 *    com o paciente e a especialidade da anterior quando houver, senão com os dados enviados.
 */
export async function ligazapReschedule(db: Db, ctx: Ctx, oldId: string | null, b: z.infer<typeof ligazapRescheduleSchema>) {
  const ref = refConsulta(b.consulta_id);
  const prev = await byRef(db, ref);
  if (prev) return { id: prev.id, protocolo: prev.protocol, status: prev.status, ja_existente: true };

  const { rows: [old] } = oldId ? await db.query(
    `SELECT a.id, a.status, a.protocol, a.patient_id, a.procedure_id, a.external_ref, s.code AS specialty_code, f.insurer_id
       FROM appointments a JOIN specialties s ON s.id = a.specialty_id
       LEFT JOIN financial_records f ON f.appointment_id = a.id
      WHERE a.id = $1 AND a.external_ref LIKE 'ligazap:%'`, [oldId]) : { rows: [] as any[] };

  if (old && ['agendado', 'confirmado'].includes(old.status)) {
    const p = await getProcedure(db, old.procedure_id);
    const slot = await exactSlot(db, ctx, p, b.profissional_id, b.inicio, await localDay(db, ctx, b.inicio));
    const r = await rescheduleAppointment(db, asIntegration(ctx), oldId!, {
      slot_token: tokenFor(ctx, p, slot), motivo: b.motivo ?? `Remarcado pelo paciente no WhatsApp (${ORIGEM})`,
    });
    await db.query(`UPDATE appointments SET external_ref = $2 WHERE id = $1`, [r.novo_agendamento.id, ref]);
    return { id: r.novo_agendamento.id, protocolo: r.novo_agendamento.protocolo, status: r.novo_agendamento.status, ja_existente: false };
  }

  const code = b.especialidade_id ?? old?.specialty_code;
  if (!code) throw new AppError(422, 'ESPECIALIDADE_OBRIGATORIA',
    'A consulta anterior não está no LigaSystem: envie especialidade_id e os dados do paciente na operação remarcarAgendamento.');
  const p = await procedureForSpecialty(db, code);
  const slot = await exactSlot(db, ctx, p, b.profissional_id, b.inicio, await localDay(db, ctx, b.inicio));
  let patient: { id: string; insurer_id?: string | null; plan_id?: string | null };
  if (old) {
    patient = (await db.query(`SELECT id, insurer_id, plan_id FROM patients WHERE id = $1`, [old.patient_id])).rows[0];
  } else {
    if (!b.paciente_nome) throw new AppError(422, 'PACIENTE_OBRIGATORIO',
      'A consulta anterior não está no LigaSystem: envie paciente_nome (e telefone ou CPF) na operação remarcarAgendamento.');
    patient = await resolveLigazapPatient(db, ctx, { ...b, paciente_nome: b.paciente_nome });
  }
  const convenio = b.convenio_id ?? (old?.insurer_id || undefined);
  return book(db, ctx, ref, p, slot, patient, convenio,
    [`WhatsApp (${ORIGEM})${b.codigo ? ` · consulta ${b.codigo}` : ''}`,
     old ? `Remarcada de ${old.protocol}` : 'Remarcada no LigaZap', b.observacao], old?.id);
}

export async function ligazapCancel(db: Db, ctx: Ctx, id: string, b: z.infer<typeof ligazapCancelSchema>) {
  const a = await ligazapAppointment(db, id);
  if (['cancelado', 'reagendado'].includes(a.status)) return { id, status: a.status, ja_cancelado: true };
  const r = await cancelAppointment(db, asIntegration(ctx), id, {
    motivo: b.motivo ? `${b.motivo} (${ORIGEM})` : `Cancelado pelo paciente no WhatsApp (${ORIGEM})`,
  });
  return { id, status: r.status, ja_cancelado: false };
}

/** Do LigaZap só vem a confirmação do paciente; realizado e falta são registrados pela recepção do LigaSystem. */
export async function ligazapStatus(db: Db, ctx: Ctx, id: string, b: z.infer<typeof ligazapStatusSchema>) {
  const a = await ligazapAppointment(db, id);
  const s = b.status.toLowerCase();
  if (!['confirmada', 'confirmado'].includes(s)) return { id, status: a.status, ignorado: true };
  if (a.status === 'confirmado') return { id, status: a.status, ignorado: false };
  const r = await confirmAppointment(db, asIntegration(ctx), id, {});
  return { id, status: r.status, ignorado: false };
}

// =====================================================================================
// Pedidos (modo solicitação do LigaZap ou sem horário livre) → fila de espera
// =====================================================================================
export async function ligazapRequest(db: Db, ctx: Ctx, b: z.infer<typeof ligazapRequestSchema>) {
  const ref = refPedido(b.id);
  const prev = (await db.query(`SELECT id, status FROM waitlist WHERE external_ref = $1`, [ref])).rows[0];
  if (prev) return { id: prev.id, status: prev.status, ja_existente: true };
  const p = await procedureForSpecialty(db, b.especialidade_id);
  const patient = await resolveLigazapPatient(db, ctx, b);
  const w = await addToWaitlist(db, asIntegration(ctx), {
    paciente: { id: patient.id },
    tipo: 'consulta',
    procedimento_id: p.id,
    especialidade: b.especialidade_id,
    profissional_id: b.profissional_id,
    convenio_id: b.convenio_id,
    periodo_preferido: b.preferencia_periodo === 'manha' || b.preferencia_periodo === 'tarde' ? b.preferencia_periodo : 'qualquer',
    data_desejada_inicio: b.preferencia_dia,
    data_desejada_fim: b.preferencia_dia,
    prioridade: 'normal',
    observacoes: `Pedido ${b.codigo ?? ''} do WhatsApp (${ORIGEM})${b.motivo === 'sem_horario' ? ': sem horário livre na hora do pedido' : ''}`
      .replace('Pedido  ', 'Pedido ').slice(0, 500),
  });
  await db.query(`UPDATE waitlist SET external_ref = $2 WHERE id = $1 AND external_ref IS NULL`, [w.id, ref]);
  return { id: w.id, status: w.status, ja_existente: w.ja_existente };
}

// =====================================================================================
// Configuração pronta para colar no LigaZap (Configurações → Integração da agenda)
// =====================================================================================
export function connectorConfig(baseUrl: string) {
  const paciente = {
    paciente_nome: '{{paciente_nome}}', paciente_nascimento: '{{paciente_nascimento}}', paciente_cpf: '{{paciente_cpf}}',
    telefone: '{{telefone}}',
  };
  return {
    base_url: `${baseUrl.replace(/\/+$/, '')}/api/v1/ligazap`,
    auth_tipo: 'bearer',
    timeout_s: 20,
    sincronizar_catalogo: true,
    sincronizar_ocupados: true,
    ocupados_dias: 30,
    operacoes: {
      listarEspecialidades: { metodo: 'GET', caminho: '/especialidades', lista: 'itens' },
      listarConvenios: { metodo: 'GET', caminho: '/convenios', lista: 'itens' },
      listarProfissionais: { metodo: 'GET', caminho: '/profissionais', lista: 'itens' },
      listarGrade: { metodo: 'GET', caminho: '/grade', lista: 'itens' },
      listarOcupados: { metodo: 'GET', caminho: '/ocupados', query: { inicio: '{{inicio}}', fim: '{{fim}}' }, lista: 'itens' },
      criarAgendamento: {
        metodo: 'POST', caminho: '/agendamentos',
        corpo: { consulta_id: '{{consulta_id}}', codigo: '{{codigo}}', especialidade_id: '{{especialidade_id}}',
                 profissional_id: '{{profissional_id}}', convenio_id: '{{convenio_id}}', inicio: '{{inicio}}',
                 observacao: '{{observacao}}', ...paciente },
      },
      remarcarAgendamento: {
        metodo: 'POST', caminho: '/agendamentos/{{anterior_externo_id}}/remarcar',
        corpo: { consulta_id: '{{consulta_id}}', codigo: '{{codigo}}', especialidade_id: '{{especialidade_id}}',
                 profissional_id: '{{profissional_id}}', convenio_id: '{{convenio_id}}', inicio: '{{inicio}}', motivo: '{{motivo}}',
                 observacao: '{{observacao}}', ...paciente },
      },
      cancelarAgendamento: { metodo: 'POST', caminho: '/agendamentos/{{externo_id}}/cancelar', corpo: { motivo: '{{motivo}}' } },
      atualizarStatus: { metodo: 'POST', caminho: '/agendamentos/{{externo_id}}/status', corpo: { status: '{{status}}' } },
      enviarPedido: {
        metodo: 'POST', caminho: '/pedidos',
        corpo: { id: '{{id}}', codigo: '{{codigo}}', especialidade_id: '{{especialidade_id}}', profissional_id: '{{profissional_id}}',
                 convenio_id: '{{convenio_id}}', preferencia_dia: '{{preferencia_dia}}', preferencia_periodo: '{{preferencia_periodo}}',
                 motivo: '{{motivo}}', ...paciente },
      },
    },
  };
}
