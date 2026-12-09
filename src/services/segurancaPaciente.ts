/**
 * Segurança do paciente (RDC 36/2013). Qualquer pessoa da equipe notifica; o núcleo de segurança (admin) analisa,
 * define o plano de ação, registra a notificação à ANVISA (Notivisa) e conclui.
 * Notificação não punitiva: o nome de quem notificou só aparece para o admin.
 * Prazo Notivisa: óbito em 72 horas; demais eventos adversos até o 15º dia útil do mês seguinte.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { somaDiasUteis } from './laudos.js';

export const CATEGORIAS = ['medicacao', 'quimioterapia', 'extravasamento', 'queda', 'lesao_pressao', 'identificacao', 'cirurgia',
  'infeccao', 'transfusao', 'equipamento', 'dieta', 'comunicacao', 'outro'] as const;
export const FATORES = ['comunicacao', 'procedimento', 'equipe', 'paciente', 'ambiente', 'equipamento', 'medicamento', 'organizacao'] as const;
const TIPOS = ['quase_erro', 'incidente_sem_dano', 'evento_adverso'] as const;
const DANOS = ['leve', 'moderado', 'grave', 'obito'] as const;
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const comDano = <T extends { tipo?: string; dano?: string | null }>(s: z.ZodType<T>) => s.refine(
  (b) => !b.tipo || (b.tipo === 'evento_adverso') === !!b.dano, { message: 'Dano é obrigatório no evento adverso e só cabe nele', path: ['dano'] });

export const notificarSchema = comDano(z.object({
  ocorrido_em: z.string().datetime({ offset: true }),
  local: z.string().trim().min(2).max(120),
  categoria: z.enum(CATEGORIAS),
  tipo: z.enum(TIPOS),
  dano: z.enum(DANOS).optional(),
  descricao: z.string().trim().min(10).max(4000),
  acao_imediata: z.string().trim().max(2000).optional(),
  paciente_cpf: z.string().regex(/^\d{11}$/).optional(),
  atendimento: z.string().trim().max(40).optional(),               // protocolo do agendamento
}));
export const listaEventosSchema = z.object({
  situacao: z.enum(['abertos', 'concluidos', 'descartados', 'todos']).default('abertos'),
  categoria: z.enum(CATEGORIAS).optional(),
  de: dia.optional(), ate: dia.optional(),
});
export const analiseSchema = comDano(z.object({
  causa_raiz: z.string().trim().min(10).max(4000).optional(),
  fatores: z.array(z.enum(FATORES)).max(FATORES.length).optional(),
  paciente_informado: z.boolean().optional(),
  tipo: z.enum(TIPOS).optional(),                                  // reclassificação
  dano: z.enum(DANOS).nullable().optional(),
})).refine((b) => Object.keys(b).length > 0, { message: 'Nada para registrar' });
export const notivisaSchema = z.object({ protocolo: z.string().trim().min(3).max(60) });
export const acaoSchema = z.object({
  descricao: z.string().trim().min(5).max(1000), responsavel: z.string().trim().min(2).max(120), prazo: dia,
});
export const acaoFimSchema = z.object({ status: z.enum(['concluida', 'cancelada']), resultado: z.string().trim().min(3).max(2000) });
export const descartarSchema = z.object({ motivo: z.string().trim().min(5).max(1000) });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });

/** Prazo de notificação à ANVISA: óbito em 72 h; outro evento adverso, 15º dia útil do mês seguinte; sem dano, não há. */
export function prazoNotivisa(ocorridoDia: string, tipo: string, dano?: string | null): string | null {
  if (tipo !== 'evento_adverso') return null;
  if (dano === 'obito') return new Date(Date.parse(`${ocorridoDia}T12:00:00Z`) + 3 * 864e5).toISOString().slice(0, 10);
  const [y, m] = ocorridoDia.split('-').map(Number);
  const ultimoDia = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);     // último dia do mês do evento
  return somaDiasUteis(ultimoDia, 15);
}

const EVENTO_SQL = `
  SELECT e.*, to_char(e.notivisa_due, 'YYYY-MM-DD') AS notivisa_prazo, to_char((e.occurred_at AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS ocorrido_dia,
         p.name AS paciente, p.medical_record AS prontuario, a.protocol AS protocolo_atendimento,
         (SELECT count(*)::int FROM safety_actions s WHERE s.event_id = e.id) AS acoes,
         (SELECT count(*)::int FROM safety_actions s WHERE s.event_id = e.id AND s.status = 'pendente') AS acoes_pendentes
    FROM safety_events e LEFT JOIN patients p ON p.id = e.patient_id LEFT JOIN appointments a ON a.id = e.appointment_id`;

function view(e: any, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  return {
    id: e.id, codigo: e.code, ocorrido_em: e.occurred_at, local: e.location, categoria: e.category, tipo: e.kind, dano: e.harm,
    descricao: e.description, acao_imediata: e.immediate_action, situacao: e.status,
    paciente: e.patient_id ? { id: e.patient_id, nome: e.paciente, prontuario: e.prontuario } : null, atendimento: e.protocolo_atendimento,
    notificado_em: e.reported_at, notificado_por: ctx.role === 'admin' ? e.reported_by : undefined,
    analise: { causa_raiz: e.root_cause, fatores: e.contributing_factors, paciente_informado: e.patient_informed, por: e.analysis_by, em: e.analysis_at },
    notivisa: e.notivisa_prazo || e.notivisa_protocol ? {
      prazo: e.notivisa_prazo, protocolo: e.notivisa_protocol, em: e.notivisa_at,
      situacao: e.notivisa_protocol ? 'notificado' : e.notivisa_prazo < hoje ? 'atrasado' : 'pendente' } : null,
    acoes: e.acoes, acoes_pendentes: e.acoes_pendentes,
    encerramento: e.closed_at ? { por: e.closed_by, em: e.closed_at, motivo: e.close_reason } : null,
  };
}

async function carregar(db: Db, ctx: Ctx, id: string, lock = false) {
  if (lock) {
    const { rows: [x] } = await db.query(`SELECT id FROM safety_events WHERE id = $1 FOR UPDATE`, [id]);
    if (!x) throw notFound('Evento');
  }
  const { rows: [e] } = await db.query(`${EVENTO_SQL} WHERE e.id = $2`, [ctx.timezone, id]);
  if (!e) throw notFound('Evento');
  return e;
}
const aberto = (e: any) => {
  if (!['notificado', 'em_analise'].includes(e.status)) throw new AppError(409, 'EVENTO_ENCERRADO', `Evento ${e.code} está ${e.status}`);
};

export async function notificarEvento(db: Db, ctx: Ctx, b: z.infer<typeof notificarSchema>) {
  const ocorrido = new Date(b.ocorrido_em);
  if (ocorrido.getTime() > Date.now() + 5 * 60_000) throw new AppError(422, 'DATA_FUTURA', 'O evento não pode ter ocorrido no futuro');
  let patientId: string | null = null, appointmentId: string | null = null;
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT id, patient_id FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
    appointmentId = a.id; patientId = a.patient_id;
  }
  if (b.paciente_cpf) {
    const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE cpf_hash = private.pii_hash($1)`, [b.paciente_cpf]);
    if (!p) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', 'Paciente não encontrado pelo CPF');
    if (patientId && patientId !== p.id) throw new AppError(422, 'PACIENTE_DIVERGENTE', 'O CPF não é do paciente do atendimento informado');
    patientId = p.id;
  }
  const ocorridoDia = ocorrido.toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  const ano = ocorridoDia.slice(0, 4);
  const { rows: [c] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `ev_${ano}`]);
  const codigo = `EV-${ano}-${String(c.value).padStart(6, '0')}`;
  const { rows: [e] } = await db.query(
    `INSERT INTO safety_events (tenant_id, code, occurred_at, location, patient_id, appointment_id, category, kind, harm, description,
                                immediate_action, reported_by, notivisa_due)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [ctx.tenantId, codigo, ocorrido, b.local, patientId, appointmentId, b.categoria, b.tipo, b.dano ?? null, b.descricao,
     b.acao_imediata ?? null, ator(ctx), prazoNotivisa(ocorridoDia, b.tipo, b.dano)]);
  await audit(db, ctx, { entity: 'safety_event', entityId: e.id, action: 'notificacao', newStatus: 'notificado',
                         diff: { codigo, categoria: b.categoria, tipo: b.tipo, dano: b.dano } });
  return view(await carregar(db, ctx, e.id), ctx);
}

export async function listarEventos(db: Db, ctx: Ctx, q: z.infer<typeof listaEventosSchema>) {
  const sit: Record<string, string[]> = { abertos: ['notificado', 'em_analise'], concluidos: ['concluido'], descartados: ['descartado'],
                                          todos: ['notificado', 'em_analise', 'concluido', 'descartado'] };
  const { rows } = await db.query(
    `${EVENTO_SQL} WHERE e.status = ANY($2) AND ($3::text IS NULL OR e.category = $3)
        AND ($4::date IS NULL OR (e.occurred_at AT TIME ZONE $1)::date >= $4) AND ($5::date IS NULL OR (e.occurred_at AT TIME ZONE $1)::date <= $5)
      ORDER BY e.occurred_at DESC LIMIT 500`, [ctx.timezone, sit[q.situacao], q.categoria ?? null, q.de ?? null, q.ate ?? null]);
  const hoje = hojeDe(ctx);
  const ano = hoje.slice(0, 4);
  const { rows: [r] } = await db.query(
    `SELECT count(*) FILTER (WHERE status IN ('notificado','em_analise'))::int AS abertos,
            count(*) FILTER (WHERE status = 'notificado')::int AS aguardando_analise,
            count(*) FILTER (WHERE notivisa_due IS NOT NULL AND notivisa_protocol IS NULL AND status <> 'descartado' AND notivisa_due < $1)::int AS notivisa_atrasada,
            count(*) FILTER (WHERE notivisa_due IS NOT NULL AND notivisa_protocol IS NULL AND status <> 'descartado' AND notivisa_due BETWEEN $1 AND $1::date + 3)::int AS notivisa_vence_3_dias,
            count(*) FILTER (WHERE status <> 'descartado' AND to_char(occurred_at AT TIME ZONE $3, 'YYYY') = $2)::int AS no_ano,
            count(*) FILTER (WHERE status <> 'descartado' AND kind = 'quase_erro' AND to_char(occurred_at AT TIME ZONE $3, 'YYYY') = $2)::int AS quase_erros_no_ano,
            to_char(max((occurred_at AT TIME ZONE $3)::date) FILTER (WHERE status <> 'descartado' AND harm IN ('grave','obito')), 'YYYY-MM-DD') AS ultimo_grave
       FROM safety_events`, [hoje, ano, ctx.timezone]);
  const { rows: [ac] } = await db.query(`SELECT count(*)::int AS atrasadas FROM safety_actions WHERE status = 'pendente' AND due_date < $1`, [hoje]);
  const { rows: porCategoria } = await db.query(
    `SELECT category AS categoria, count(*)::int AS total, count(*) FILTER (WHERE kind = 'evento_adverso')::int AS eventos_adversos
       FROM safety_events WHERE status <> 'descartado' AND to_char(occurred_at AT TIME ZONE $2, 'YYYY') = $1 GROUP BY 1 ORDER BY 2 DESC`, [ano, ctx.timezone]);
  const { rows: porDano } = await db.query(
    `SELECT coalesce(harm, kind) AS classificacao, count(*)::int AS total FROM safety_events
      WHERE status <> 'descartado' AND to_char(occurred_at AT TIME ZONE $2, 'YYYY') = $1 GROUP BY 1`, [ano, ctx.timezone]);
  return {
    resumo: { abertos: r.abertos, aguardando_analise: r.aguardando_analise, notivisa_atrasada: r.notivisa_atrasada,
              notivisa_vence_3_dias: r.notivisa_vence_3_dias, acoes_atrasadas: ac.atrasadas, no_ano: r.no_ano, quase_erros_no_ano: r.quase_erros_no_ano,
              dias_sem_evento_grave: r.ultimo_grave ? Math.round((Date.parse(hoje) - Date.parse(r.ultimo_grave)) / 864e5) : null },
    por_categoria: porCategoria, por_classificacao: porDano,
    eventos: rows.map((e: any) => view(e, ctx)),
  };
}

export async function obterEvento(db: Db, ctx: Ctx, id: string) {
  const e = view(await carregar(db, ctx, id), ctx);
  const { rows } = await db.query(
    `SELECT id, description AS descricao, responsible AS responsavel, to_char(due_date, 'YYYY-MM-DD') AS prazo, status, result AS resultado,
            done_by AS concluida_por, done_at AS concluida_em, created_by AS criada_por
       FROM safety_actions WHERE event_id = $1 ORDER BY created_at`, [id]);
  const hoje = hojeDe(ctx);
  return { ...e, plano_de_acao: rows.map((a: any) => ({ ...a, atrasada: a.status === 'pendente' && a.prazo < hoje })) };
}

export async function analisarEvento(db: Db, ctx: Ctx, id: string, b: z.infer<typeof analiseSchema>) {
  const e = await carregar(db, ctx, id, true);
  aberto(e);
  const tipo = b.tipo ?? e.kind;
  const dano = b.tipo ? (b.dano ?? null) : b.dano !== undefined ? b.dano : e.harm;
  if ((tipo === 'evento_adverso') !== !!dano) throw new AppError(422, 'DANO_INVALIDO', 'Dano é obrigatório no evento adverso e só cabe nele');
  const reclass = tipo !== e.kind || dano !== e.harm;
  const prazo = reclass && !e.notivisa_protocol ? prazoNotivisa(e.ocorrido_dia, tipo, dano) : e.notivisa_prazo;
  await db.query(
    `UPDATE safety_events SET status = 'em_analise', root_cause = coalesce($2, root_cause),
            contributing_factors = coalesce($3, contributing_factors), patient_informed = coalesce($4, patient_informed),
            kind = $5, harm = $6, notivisa_due = $7, analysis_by = $8, analysis_at = now() WHERE id = $1`,
    [id, b.causa_raiz ?? null, b.fatores ? JSON.stringify(b.fatores) : null, b.paciente_informado ?? null, tipo, dano, prazo, ator(ctx)]);
  await audit(db, ctx, { entity: 'safety_event', entityId: id, action: reclass ? 'reclassificacao' : 'analise', oldStatus: e.status, newStatus: 'em_analise',
                         diff: reclass ? { de: { tipo: e.kind, dano: e.harm }, para: { tipo, dano } } : { fatores: b.fatores } });
  return obterEvento(db, ctx, id);
}

export async function registrarNotivisa(db: Db, ctx: Ctx, id: string, b: z.infer<typeof notivisaSchema>) {
  const e = await carregar(db, ctx, id, true);
  if (e.status === 'descartado') throw new AppError(409, 'EVENTO_ENCERRADO', `Evento ${e.code} descartado`);
  if (e.kind !== 'evento_adverso') throw new AppError(422, 'SEM_NOTIFICACAO_ANVISA', 'Só evento adverso é notificado à ANVISA');
  if (e.notivisa_protocol) throw new AppError(409, 'NOTIVISA_JA_REGISTRADO', `Já notificado: ${e.notivisa_protocol}`);
  await db.query(`UPDATE safety_events SET notivisa_protocol = $2, notivisa_at = now() WHERE id = $1`, [id, b.protocolo]);
  await audit(db, ctx, { entity: 'safety_event', entityId: id, action: 'notivisa', diff: { protocolo: b.protocolo, prazo: e.notivisa_prazo } });
  return obterEvento(db, ctx, id);
}

export async function criarAcao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof acaoSchema>) {
  const e = await carregar(db, ctx, id, true);
  aberto(e);
  if (b.prazo < hojeDe(ctx)) throw new AppError(422, 'PRAZO_PASSADO', 'O prazo da ação já passou');
  const { rows: [a] } = await db.query(
    `INSERT INTO safety_actions (tenant_id, event_id, description, responsible, due_date, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, id, b.descricao, b.responsavel, b.prazo, ator(ctx)]);
  if (e.status === 'notificado') await db.query(`UPDATE safety_events SET status = 'em_analise' WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'safety_event', entityId: id, action: 'acao_criada', diff: { acao: a.id, descricao: b.descricao, prazo: b.prazo } });
  return obterEvento(db, ctx, id);
}

export async function encerrarAcao(db: Db, ctx: Ctx, acaoId: string, b: z.infer<typeof acaoFimSchema>) {
  const { rows: [a] } = await db.query(`SELECT * FROM safety_actions WHERE id = $1 FOR UPDATE`, [acaoId]);
  if (!a) throw notFound('Ação');
  if (a.status !== 'pendente') throw new AppError(409, 'ACAO_ENCERRADA', `Ação já ${a.status}`);
  await db.query(`UPDATE safety_actions SET status = $2, result = $3, done_by = $4, done_at = now() WHERE id = $1`, [acaoId, b.status, b.resultado, ator(ctx)]);
  await audit(db, ctx, { entity: 'safety_event', entityId: a.event_id, action: `acao_${b.status}`, reason: b.resultado, diff: { acao: acaoId } });
  return obterEvento(db, ctx, a.event_id);
}

export async function concluirEvento(db: Db, ctx: Ctx, id: string) {
  const e = await carregar(db, ctx, id, true);
  aberto(e);
  if (!e.root_cause) throw new AppError(422, 'SEM_CAUSA_RAIZ', 'Registre a análise de causa antes de concluir');
  if (e.acoes_pendentes) throw new AppError(422, 'ACOES_PENDENTES', `Há ${e.acoes_pendentes} ação(ões) do plano ainda pendente(s)`);
  if (e.kind === 'evento_adverso' && !e.notivisa_protocol) throw new AppError(422, 'NOTIVISA_PENDENTE', 'Evento adverso: registre o protocolo da notificação à ANVISA');
  if (e.kind === 'evento_adverso' && e.patient_informed === null) throw new AppError(422, 'COMUNICACAO_PENDENTE', 'Informe se o paciente/família foi comunicado do evento');
  await db.query(`UPDATE safety_events SET status = 'concluido', closed_by = $2, closed_at = now() WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'safety_event', entityId: id, action: 'conclusao', oldStatus: e.status, newStatus: 'concluido' });
  return obterEvento(db, ctx, id);
}

export async function descartarEvento(db: Db, ctx: Ctx, id: string, b: z.infer<typeof descartarSchema>) {
  const e = await carregar(db, ctx, id, true);
  aberto(e);
  if (e.notivisa_protocol) throw new AppError(422, 'JA_NOTIFICADO_ANVISA', 'Evento já notificado à ANVISA não pode ser descartado');
  await db.query(`UPDATE safety_events SET status = 'descartado', close_reason = $2, closed_by = $3, closed_at = now() WHERE id = $1`, [id, b.motivo, ator(ctx)]);
  await db.query(`UPDATE safety_actions SET status = 'cancelada', result = 'Evento descartado', done_by = $2, done_at = now() WHERE event_id = $1 AND status = 'pendente'`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'safety_event', entityId: id, action: 'descarte', oldStatus: e.status, newStatus: 'descartado', reason: b.motivo });
  return obterEvento(db, ctx, id);
}
