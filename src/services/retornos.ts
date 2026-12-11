/**
 * Retorno programado (ADR-098).
 * No atendimento (em andamento ou realizado, até 30 dias depois), a recepção registra o retorno: em quantos dias (ou a
 * data), a tolerância, o procedimento (padrão: a consulta de retorno da especialidade, se houver, ou o procedimento do
 * atendimento, se for consulta ou exame) e o profissional (padrão: o do atendimento). A situação não é gravada: um agendamento ativo ou realizado do mesmo procedimento, depois do atendimento
 * de origem, cumpre o retorno (função follow_up_appointment); se for cancelado ou o paciente faltar, o retorno volta à
 * fila. Assim a agenda não precisa saber de retornos: vale o agendamento feito pela recepção, pelo agente do WhatsApp
 * ou pelo próprio paciente no portal.
 *  - pendente: sem agendamento, dentro da data prevista + tolerância; atrasado: passou disso;
 *  - aviso pelo WhatsApp (evento follow_up.due) `retorno_aviso_dias` (padrão 7) antes da data e busca ativa quando atrasa,
 *    uma vez cada, das 8h às 20h (enqueue_follow_up_reminders, pelo worker ou pelo pg_cron). É aviso de cuidado, como o
 *    lembrete da consulta: não leva procedimento nem diagnóstico;
 *  - reprogramar a data volta os avisos; cancelar exige motivo.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { ATIVOS, diaIso, somaDias } from './atestados.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
/** Registra-se até 30 dias depois do atendimento de origem. */
export const PRAZO_REGISTRO_DIAS = 30;
export const TOLERANCIA_PADRAO = 7;
export const AVISO_PADRAO_DIAS = 7;
const TIPOS = ['consulta', 'exame'];
export const SITUACOES = ['pendente', 'atrasado', 'agendado', 'realizado', 'cancelado'] as const;
export const SITUACAO_NOME = { pendente: 'Pendente', atrasado: 'Atrasado', agendado: 'Agendado', realizado: 'Realizado', cancelado: 'Cancelado' } as const;

const dataIso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const criarSchema = z.object({
  protocolo: z.string().trim().min(3).max(40),
  dias: z.number().int().min(1).max(365).optional(),
  data: dataIso.optional(),
  procedimento_id: z.string().uuid().optional(),
  /** omitido: o profissional do atendimento; null: qualquer profissional */
  profissional_id: z.string().uuid().nullable().optional(),
  tolerancia_dias: z.number().int().min(0).max(60).default(TOLERANCIA_PADRAO),
  observacao: z.string().trim().min(1).max(300).optional(),
  avisar: z.boolean().default(true),
}).strict().refine((b) => (b.dias === undefined) !== (b.data === undefined), { message: 'Informe em quantos dias (dias) ou a data do retorno (data), um dos dois' });
export const alterarSchema = z.object({
  data: dataIso.optional(),
  tolerancia_dias: z.number().int().min(0).max(60).optional(),
  avisar: z.boolean().optional(),
  observacao: z.string().trim().max(300).nullable().optional(),
}).strict().refine((b) => Object.keys(b).length > 0, { message: 'Nada para alterar' });
export const listaSchema = z.object({
  situacao: z.enum([...SITUACOES, 'abertos']).optional(),
  busca: z.string().trim().max(40).optional(),
  profissional_id: z.string().uuid().optional(),
  ate: dataIso.optional(),
});
export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

const SQL = `SELECT * FROM (
  SELECT f.*, p.name AS paciente, p.medical_record, p.phone_whatsapp, o.protocol AS origem_protocolo, o.start_at AS origem_inicio,
         pr.name AS procedimento, pr.appointment_type AS proc_tipo, pr.bot_bookable, pf.name AS profissional,
         m.appointment_id AS ag_id, m.protocol AS ag_protocolo, m.status AS ag_status, m.start_at AS ag_inicio,
         CASE WHEN f.cancelled_at IS NOT NULL THEN 'cancelado' WHEN m.status = 'realizado' THEN 'realizado'
              WHEN m.appointment_id IS NOT NULL THEN 'agendado' WHEN $1::date > f.due_date + f.tolerance_days THEN 'atrasado'
              ELSE 'pendente' END AS situacao
    FROM follow_ups f JOIN patients p ON p.id = f.patient_id JOIN appointments o ON o.id = f.origin_appointment_id
    JOIN procedures pr ON pr.id = f.procedure_id LEFT JOIN professionals pf ON pf.id = f.professional_id
    LEFT JOIN LATERAL follow_up_appointment(f.tenant_id, f.patient_id, f.procedure_id, f.origin_appointment_id) m ON true) x`;

const diasEntre = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);

const view = (r: any, tz: string) => {
  const hoje = diaIso(new Date(), tz);
  return {
    id: r.id as string, situacao: r.situacao as (typeof SITUACOES)[number],
    paciente: { nome: r.paciente as string, prontuario: r.medical_record as string, tem_whatsapp: !!r.phone_whatsapp },
    origem: { protocolo: r.origem_protocolo as string, data: diaIso(r.origem_inicio, tz) },
    procedimento: { id: r.procedure_id as string, nome: r.procedimento as string, tipo: r.proc_tipo as string, portal: !!r.bot_bookable && TIPOS.includes(r.proc_tipo) },
    profissional: r.professional_id ? { id: r.professional_id as string, nome: r.profissional as string } : null,
    data_prevista: r.due_date as string, tolerancia_dias: r.tolerance_days as number, limite: somaDias(r.due_date, r.tolerance_days),
    dias_para_data: diasEntre(hoje, r.due_date),
    agendamento: r.ag_id ? { id: r.ag_id as string, protocolo: r.ag_protocolo as string, situacao: r.ag_status as string, inicio: r.ag_inicio as Date } : null,
    avisar: r.notify as boolean, avisado_em: r.notified_at as Date | null, busca_ativa_em: r.recalled_at as Date | null,
    observacao: r.note as string | null,
    criado_por: r.created_by as string, criado_em: r.created_at as Date,
    alterado: r.updated_at ? { em: r.updated_at, por: r.updated_by } : null,
    cancelamento: r.cancelled_at ? { em: r.cancelled_at, por: r.cancelled_by, motivo: r.cancel_reason } : null,
  };
};
export type Retorno = ReturnType<typeof view>;

export async function ver(db: Db, ctx: Ctx, id: string) {
  const { rows: [r] } = await db.query(`${SQL} WHERE x.id = $2`, [diaIso(new Date(), ctx.timezone), id]);
  if (!r) throw notFound('Retorno');
  return view(r, ctx.timezone);
}

export async function criar(db: Db, ctx: Ctx, b: z.infer<typeof criarSchema>) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.status, a.start_at, a.patient_id, a.procedure_id, a.professional_id, pr.appointment_type AS proc_tipo, pr.name AS proc_nome, pr.specialty_id
       FROM appointments a JOIN procedures pr ON pr.id = a.procedure_id WHERE a.protocol = $1`, [b.protocolo]);
  if (!a) throw notFound('Atendimento');
  if (!ATIVOS.includes(a.status)) throw new AppError(422, 'ATENDIMENTO_NAO_REALIZADO', 'Registra-se o retorno de um atendimento em andamento ou realizado');
  const tz = ctx.timezone, hoje = diaIso(new Date(), tz);
  if (hoje > somaDias(diaIso(a.start_at, tz), PRAZO_REGISTRO_DIAS))
    throw new AppError(422, 'FORA_DO_PRAZO', `O retorno se registra até ${PRAZO_REGISTRO_DIAS} dias depois do atendimento`);

  let procId = a.procedure_id as string;
  if (b.procedimento_id) {
    const { rows: [p] } = await db.query(`SELECT id, name, active, appointment_type FROM procedures WHERE id = $1`, [b.procedimento_id]);
    if (!p) throw notFound('Procedimento');
    if (!p.active) throw new AppError(422, 'PROCEDIMENTO_INATIVO', `${p.name} está inativo`);
    if (!TIPOS.includes(p.appointment_type)) throw new AppError(422, 'PROCEDIMENTO_INVALIDO', 'O retorno é uma consulta ou um exame');
    procId = p.id;
  } else if (!TIPOS.includes(a.proc_tipo)) {
    throw new AppError(422, 'INFORME_O_PROCEDIMENTO', `${a.proc_nome} não é consulta nem exame: escolha o procedimento do retorno`);
  } else if (a.proc_tipo === 'consulta' && a.specialty_id) {
    // consulta: o padrão é a consulta de retorno da mesma especialidade, se houver
    const { rows: [rt] } = await db.query(
      `SELECT id FROM procedures WHERE active AND appointment_type = 'consulta' AND default_subtype = 'retorno' AND specialty_id = $1 ORDER BY name LIMIT 1`, [a.specialty_id]);
    if (rt) procId = rt.id;
  }
  let profId: string | null = b.profissional_id === undefined ? a.professional_id : b.profissional_id;
  if (b.profissional_id) {
    const { rows: [pf] } = await db.query(`SELECT id, name, active FROM professionals WHERE id = $1`, [b.profissional_id]);
    if (!pf) throw notFound('Profissional');
    if (pf.active === false) throw new AppError(422, 'PROFISSIONAL_INATIVO', `${pf.name} está inativo`);
    profId = pf.id;
  }
  const data = b.data ?? somaDias(hoje, b.dias!);
  if (data <= hoje) throw new AppError(422, 'DATA_INVALIDA', 'A data do retorno precisa ser depois de hoje');
  if (data > somaDias(hoje, 400)) throw new AppError(422, 'DATA_INVALIDA', 'A data do retorno precisa estar nos próximos 400 dias');

  const { rows: [dup] } = await db.query(
    `SELECT 1 FROM follow_ups WHERE origin_appointment_id = $1 AND procedure_id = $2 AND cancelled_at IS NULL`, [a.id, procId]);
  if (dup) throw new AppError(409, 'RETORNO_JA_REGISTRADO', 'Este atendimento já tem retorno registrado para esse procedimento: altere ou cancele o existente');
  const { rows: [r] } = await db.query(
    `INSERT INTO follow_ups (tenant_id, patient_id, origin_appointment_id, procedure_id, professional_id, due_date, tolerance_days, note, notify, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [ctx.tenantId, a.patient_id, a.id, procId, profId, data, b.tolerancia_dias, b.observacao ?? null, b.avisar, ator(ctx)]);
  await audit(db, ctx, { entity: 'follow_up', entityId: r.id, action: 'inclusao',
    diff: { protocolo: a.protocol, data, tolerancia_dias: b.tolerancia_dias, procedimento_id: procId, profissional_id: profId, avisar: b.avisar } });
  const v = await ver(db, ctx, r.id);
  const avisos: string[] = [];
  if (b.avisar && !v.paciente.tem_whatsapp) avisos.push('Paciente sem WhatsApp no cadastro: o aviso automático não sai. Ligue para o paciente perto da data');
  if (b.avisar && !ctx.licenses.whatsapp) avisos.push('O hospital não tem a licença do WhatsApp: o aviso automático não sai');
  return { ...v, avisos };
}

export async function alterar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof alterarSchema>) {
  const { rows: [f] } = await db.query(`SELECT * FROM follow_ups WHERE id = $1 FOR UPDATE`, [id]);
  if (!f) throw notFound('Retorno');
  if (f.cancelled_at) throw new AppError(409, 'RETORNO_CANCELADO', 'O retorno foi cancelado');
  const hoje = diaIso(new Date(), ctx.timezone);
  if (b.data !== undefined && (b.data <= hoje || b.data > somaDias(hoje, 400)))
    throw new AppError(422, 'DATA_INVALIDA', 'A nova data precisa ser depois de hoje e nos próximos 400 dias');
  const novo = {
    due_date: b.data ?? f.due_date, tolerance_days: b.tolerancia_dias ?? f.tolerance_days,
    notify: b.avisar ?? f.notify, note: b.observacao === undefined ? f.note : b.observacao || null,
  };
  // nova data ou tolerância: os avisos recomeçam
  const reprogramado = novo.due_date !== f.due_date || novo.tolerance_days !== f.tolerance_days;
  await db.query(
    `UPDATE follow_ups SET due_date = $2, tolerance_days = $3, notify = $4, note = $5, updated_at = now(), updated_by = $6
        ${reprogramado ? ', notified_at = NULL, recalled_at = NULL' : ''} WHERE id = $1`,
    [id, novo.due_date, novo.tolerance_days, novo.notify, novo.note, ator(ctx)]);
  await audit(db, ctx, { entity: 'follow_up', entityId: id, action: 'alteracao',
    diff: { antes: { data: f.due_date, tolerancia_dias: f.tolerance_days, avisar: f.notify }, depois: { data: novo.due_date, tolerancia_dias: novo.tolerance_days, avisar: novo.notify } } });
  return ver(db, ctx, id);
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const { rows: [f] } = await db.query(`SELECT cancelled_at FROM follow_ups WHERE id = $1 FOR UPDATE`, [id]);
  if (!f) throw notFound('Retorno');
  if (f.cancelled_at) throw new AppError(409, 'JA_CANCELADO', 'O retorno já foi cancelado');
  await db.query(`UPDATE follow_ups SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'follow_up', entityId: id, action: 'cancelamento', reason: b.motivo });
  return ver(db, ctx, id);
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const hoje = diaIso(new Date(), ctx.timezone);
  const { rows } = await db.query(
    `${SQL} WHERE ($2::text IS NULL OR upper(x.medical_record) = upper($2) OR upper(x.origem_protocolo) = upper($2) OR upper(x.ag_protocolo) = upper($2))
        AND ($3::uuid IS NULL OR x.professional_id = $3) AND ($4::date IS NULL OR x.due_date <= $4)
        AND ($5::text IS NULL OR x.situacao = $5 OR ($5 = 'abertos' AND x.situacao IN ('pendente','atrasado')))
      ORDER BY (x.situacao = 'atrasado') DESC, x.due_date, x.created_at LIMIT 300`,
    [hoje, q.busca || null, q.profissional_id ?? null, q.ate ?? null, q.situacao ?? null]);
  const { rows: [c] } = await db.query(
    `SELECT count(*) FILTER (WHERE situacao = 'pendente')::int AS pendente, count(*) FILTER (WHERE situacao = 'atrasado')::int AS atrasado,
            count(*) FILTER (WHERE situacao = 'pendente' AND due_date <= $1::date + 7)::int AS proximos_7_dias,
            count(*) FILTER (WHERE situacao = 'agendado')::int AS agendado
       FROM (${SQL}) y WHERE y.cancelled_at IS NULL AND y.due_date > $1::date - 120`, [hoje]);
  return { retornos: rows.map((r) => view(r, ctx.timezone)), contagem: c };
}

/** Do paciente (portal): os abertos (pendentes ou atrasados) e os agendados. */
export async function doPaciente(db: Db, ctx: Ctx, patientId: string) {
  const { rows } = await db.query(`${SQL} WHERE x.patient_id = $2 AND x.situacao IN ('pendente','atrasado','agendado') ORDER BY x.due_date LIMIT 20`,
    [diaIso(new Date(), ctx.timezone), patientId]);
  return rows.map((r) => view(r, ctx.timezone));
}
