/**
 * Anatomia patológica: o exame (biópsia, peça, punção) da coleta ao laudo e à comunicação ao médico.
 * Fluxo: coletado → enviado ao laboratório → laudado → comunicado (ou cancelado, antes do laudo).
 * Prazos do paciente oncológico:
 *  - Lei 13.896/2019: com suspeita de câncer, até 30 dias da coleta ao laudo;
 *  - Lei 12.732/2012: diagnóstico inicial de câncer, até 60 dias do laudo ao início do tratamento.
 *    O início é o primeiro atendimento realizado de quimioterapia/medicação, cirurgia ou radioterapia
 *    a partir da data do laudo, ou a data informada (tratamento em outro serviço), a que vier primeiro.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const dataISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const coletaSchema = z.object({
  atendimento: z.string().trim().min(3).max(40).optional(),
  paciente_cpf: z.string().regex(/^\d{11}$/).optional(),
  profissional_id: z.string().uuid().optional(),
  exame: z.enum(['histopatologico', 'imuno_histoquimica', 'citologia', 'congelacao']).default('histopatologico'),
  material: z.enum(['biopsia', 'peca_cirurgica', 'puncao', 'outro']),
  topografia: z.string().trim().min(3).max(160),
  lateralidade: z.enum(['direita', 'esquerda', 'bilateral', 'nao_se_aplica']).optional(),
  frascos: z.number().int().min(1).max(50).default(1),
  suspeita_cancer: z.boolean().default(true),
  coletado_em: z.string().datetime({ offset: true }),
  fixacao_em: z.string().datetime({ offset: true }).optional(),
  laboratorio: z.string().trim().min(2).max(120),
  observacao: z.string().trim().max(500).optional(),
}).refine((b) => b.atendimento || b.paciente_cpf, { message: 'Informe o atendimento ou o CPF do paciente' });
export const envioSchema = z.object({ laboratorio: z.string().trim().min(2).max(120).optional() });
export const resultadoSchema = z.object({
  data_laudo: dataISO,
  numero_laudo: z.string().trim().max(40).optional(),
  diagnostico: z.string().trim().min(5).max(2000),
  maligno: z.boolean(),
  cid10: z.string().trim().toUpperCase().regex(/^[A-Z]\d{2}(\.\d{1,2})?$/, 'CID-10 inválido (ex.: C50.4)').optional(),
  morfologia: z.string().trim().regex(/^\d{4}\/\d$/, 'morfologia CID-O inválida (ex.: 8500/3)').optional(),
  diagnostico_inicial: z.boolean().optional(),
});
export const comunicacaoSchema = z.object({ comunicado_a: z.string().trim().min(3).max(120), observacao: z.string().trim().max(500).optional() });
export const tratamentoSchema = z.object({ iniciado_em: dataISO, observacao: z.string().trim().min(5).max(500) });
export const cancelamentoSchema = z.object({ motivo: z.string().trim().min(5).max(500) });
export const listaApSchema = z.object({
  situacao: z.enum(['abertos', 'comunicados', 'cancelados', 'todos']).default('abertos'),
  busca: z.string().trim().max(80).optional(),
});

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const somaDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const difDias = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
export const PRAZO_LAUDO = 30;
export const PRAZO_TRATAMENTO = 60;
const ALERTA_TRATAMENTO = 45;

// tratamento oncológico: medicação (quimio), cirurgia ou sessão de radioterapia
const TRATAMENTO = `(a.type IN ('medicacao','cirurgia') OR a.radiotherapy_course_id IS NOT NULL)`;
const EXAME_SQL = `
  SELECT e.*, p.name AS paciente, p.medical_record AS prontuario, a0.protocol AS atendimento, pr.name AS solicitante,
         to_char((e.collected_at AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS coleta_dia,
         to_char(e.result_on, 'YYYY-MM-DD') AS laudo_dia,
         to_char(e.treatment_started_on, 'YYYY-MM-DD') AS tratamento_informado,
         (SELECT to_char(min((a.start_at AT TIME ZONE $1)::date), 'YYYY-MM-DD') FROM appointments a
           WHERE a.patient_id = e.patient_id AND a.status IN ('realizado','em_atendimento') AND ${TRATAMENTO} AND a.start_at <= now()
             AND (a.start_at AT TIME ZONE $1)::date >= e.result_on) AS tratamento_auto,
         (SELECT a.protocol || '|' || to_char(a.start_at AT TIME ZONE $1, 'YYYY-MM-DD') FROM appointments a
           WHERE a.patient_id = e.patient_id AND a.status IN ('agendado','confirmado') AND ${TRATAMENTO}
             AND (a.start_at AT TIME ZONE $1)::date >= e.result_on ORDER BY a.start_at LIMIT 1) AS tratamento_agendado
    FROM pathology_exams e
    JOIN patients p ON p.id = e.patient_id
    LEFT JOIN appointments a0 ON a0.id = e.appointment_id
    LEFT JOIN professionals pr ON pr.id = e.requesting_professional_id`;

function prazo60(e: any, hoje: string) {
  if (!e.starts_treatment_clock || !e.laudo_dia) return null;
  const inicios = [e.tratamento_auto, e.tratamento_informado].filter(Boolean).sort();
  const inicio: string | null = inicios[0] ?? null;
  const limite = somaDias(e.laudo_dia, PRAZO_TRATAMENTO);
  const dias = difDias(e.laudo_dia, inicio ?? hoje);
  const [protAg, diaAg] = e.tratamento_agendado ? String(e.tratamento_agendado).split('|') : [null, null];
  let situacao: string;
  if (inicio) situacao = dias <= PRAZO_TRATAMENTO ? 'iniciado_no_prazo' : 'iniciado_fora_do_prazo';
  else if (dias > PRAZO_TRATAMENTO) situacao = 'vencido';
  else if (dias > ALERTA_TRATAMENTO) situacao = 'em_risco';
  else situacao = 'aguardando';
  return {
    situacao, prazo: limite, dias, restam: inicio ? null : PRAZO_TRATAMENTO - dias,
    inicio, origem_inicio: inicio ? (inicio === e.tratamento_informado ? 'informado' : 'atendimento') : null,
    agendado: inicio ? null : protAg ? { atendimento: protAg, dia: diaAg, no_prazo: diaAg! <= limite } : null,
    observacao: e.treatment_note,
  };
}

function view(e: any, hoje: string) {
  const prazoLaudo = e.suspected_cancer ? somaDias(e.coleta_dia, PRAZO_LAUDO) : null;
  const aberto = ['coletado', 'enviado'].includes(e.status);
  const isquemia = e.fixation_at ? Math.round((new Date(e.fixation_at).getTime() - new Date(e.collected_at).getTime()) / 60000) : null;
  return {
    id: e.id, codigo: e.code, situacao: e.status,
    paciente: { id: e.patient_id, nome: e.paciente, prontuario: e.prontuario }, atendimento: e.atendimento,
    solicitante: e.solicitante, exame: e.exam_kind, material: e.specimen, topografia: e.site, lateralidade: e.laterality,
    frascos: e.containers, suspeita_cancer: e.suspected_cancer, laboratorio: e.lab,
    coleta: { em: e.collected_at, dia: e.coleta_dia, por: e.created_by }, fixacao_em: e.fixation_at,
    isquemia_fria_min: isquemia, isquemia_acima_1h: isquemia !== null && isquemia > 60,
    envio: e.sent_at ? { em: e.sent_at, por: e.sent_by } : null,
    prazo_laudo: prazoLaudo,
    laudo_atrasado: !!prazoLaudo && aberto && hoje > prazoLaudo,
    dias_em_aberto: aberto ? difDias(e.coleta_dia, hoje) : null,
    resultado: e.laudo_dia ? {
      data: e.laudo_dia, numero: e.lab_report_number, diagnostico: e.diagnosis, maligno: e.malignant, cid10: e.cid10, morfologia: e.morphology,
      diagnostico_inicial: e.starts_treatment_clock, dias_ate_laudo: difDias(e.coleta_dia, e.laudo_dia),
      no_prazo: prazoLaudo ? e.laudo_dia <= prazoLaudo : null, registrado: { por: e.result_by, em: e.result_recorded_at },
    } : null,
    comunicacao: e.communicated_at ? { a: e.communicated_to, por: e.communicated_by, em: e.communicated_at } : null,
    prazo_tratamento: prazo60(e, hoje),
    cancelamento: e.cancel_reason, observacao: e.notes,
  };
}

async function carregar(db: Db, ctx: Ctx, id: string, lock = false) {
  if (lock) await db.query(`SELECT id FROM pathology_exams WHERE id = $1 FOR UPDATE`, [id]);
  const { rows: [e] } = await db.query(`${EXAME_SQL} WHERE e.id = $2`, [ctx.timezone, id]);
  if (!e) throw notFound('Exame de anatomia patológica');
  return e;
}

export async function obterExameAp(db: Db, ctx: Ctx, id: string) {
  return view(await carregar(db, ctx, id), hojeDe(ctx));
}

export async function painelAp(db: Db, ctx: Ctx, q: z.infer<typeof listaApSchema>) {
  const hoje = hojeDe(ctx);
  const sit: Record<string, string[]> = { abertos: ['coletado', 'enviado', 'laudado'], comunicados: ['comunicado'], cancelados: ['cancelado'],
                                          todos: ['coletado', 'enviado', 'laudado', 'comunicado', 'cancelado'] };
  const busca = q.busca ? `%${q.busca}%` : null;
  const { rows } = await db.query(
    `${EXAME_SQL} WHERE e.status = ANY($2) AND ($3::text IS NULL OR e.code ILIKE $3 OR p.name ILIKE $3 OR p.cpf_hash = private.pii_hash($4))
      ORDER BY CASE e.status WHEN 'laudado' THEN 0 WHEN 'coletado' THEN 1 WHEN 'enviado' THEN 2 ELSE 3 END, e.collected_at LIMIT 500`,
    [ctx.timezone, sit[q.situacao], busca, q.busca ?? null]);
  // casos do prazo de 60 dias: diagnósticos iniciais do último ano e os ainda sem tratamento
  const { rows: casos } = await db.query(
    `${EXAME_SQL} WHERE e.starts_treatment_clock AND e.status IN ('laudado','comunicado') AND e.result_on >= ($2::date - 365)
      ORDER BY e.result_on`, [ctx.timezone, hoje]);
  const { rows: abertos } = await db.query(`${EXAME_SQL} WHERE e.status IN ('coletado','enviado','laudado')`, [ctx.timezone]);
  const { rows: [m] } = await db.query(
    `SELECT round(avg(e.result_on - (e.collected_at AT TIME ZONE $1)::date) FILTER (WHERE e.result_on >= $2::date - 90), 1)::float AS media,
            count(*) FILTER (WHERE e.suspected_cancer)::int AS suspeitos,
            count(*) FILTER (WHERE e.suspected_cancer AND e.result_on - (e.collected_at AT TIME ZONE $1)::date <= ${PRAZO_LAUDO})::int AS no_prazo
       FROM pathology_exams e WHERE e.status IN ('laudado','comunicado') AND e.result_on >= $2::date - 365`, [ctx.timezone, hoje]);
  const { rows: [isq] } = await db.query(
    `SELECT count(*) FILTER (WHERE fixation_at - collected_at > interval '1 hour')::int AS acima, count(fixation_at)::int AS com_fixacao
       FROM pathology_exams WHERE collected_at > now() - interval '30 days' AND status <> 'cancelado'`);
  const abertosV = abertos.map((e: any) => view(e, hoje));
  const casosV = casos.map((e: any) => view(e, hoje));
  const sit60 = (s: string) => casosV.filter((c) => c.prazo_tratamento!.situacao === s).length;
  const decididos = casosV.filter((c) => ['iniciado_no_prazo', 'iniciado_fora_do_prazo', 'vencido'].includes(c.prazo_tratamento!.situacao));
  return {
    resumo: {
      nao_enviados: abertosV.filter((e) => e.situacao === 'coletado').length,
      no_laboratorio: abertosV.filter((e) => e.situacao === 'enviado').length,
      laudo_atrasado: abertosV.filter((e) => e.laudo_atrasado).length,
      aguardando_comunicacao: abertosV.filter((e) => e.situacao === 'laudado').length,
      malignos_nao_comunicados: abertosV.filter((e) => e.situacao === 'laudado' && e.resultado?.maligno).length,
      tempo_medio_laudo_dias: m.media,
      laudos_no_prazo_pct: m.suspeitos ? Math.round((100 * m.no_prazo) / m.suspeitos) : null,
      tratamento_aguardando: sit60('aguardando'), tratamento_em_risco: sit60('em_risco'), tratamento_vencido: sit60('vencido'),
      tratamento_no_prazo_pct: decididos.length
        ? Math.round((100 * decididos.filter((c) => c.prazo_tratamento!.situacao === 'iniciado_no_prazo').length) / decididos.length) : null,
      isquemia_acima_1h_30_dias: isq.acima, com_fixacao_30_dias: isq.com_fixacao,
    },
    exames: rows.map((e: any) => view(e, hoje)),
    prazo_60_dias: casosV.filter((c) => !c.prazo_tratamento!.inicio || c.resultado!.data >= somaDias(hoje, -90))
      .sort((a, b) => (a.prazo_tratamento!.restam ?? 999) - (b.prazo_tratamento!.restam ?? 999)),
  };
}

export async function registrarColeta(db: Db, ctx: Ctx, b: z.infer<typeof coletaSchema>) {
  const coletado = new Date(b.coletado_em);
  if (coletado.getTime() > Date.now() + 5 * 60_000) throw new AppError(422, 'DATA_FUTURA', 'A coleta não pode estar no futuro');
  if (b.fixacao_em && new Date(b.fixacao_em) < coletado) throw new AppError(422, 'FIXACAO_ANTES_DA_COLETA', 'A fixação não pode ser antes da coleta');
  let patientId: string | null = null, appointmentId: string | null = null;
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT id, patient_id, status FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
    if (['cancelado', 'faltou', 'reagendado'].includes(a.status)) throw new AppError(422, 'ATENDIMENTO_INVALIDO', `O atendimento está ${a.status}`);
    appointmentId = a.id; patientId = a.patient_id;
  }
  if (b.paciente_cpf) {
    const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE cpf_hash = private.pii_hash($1)`, [b.paciente_cpf]);
    if (!p) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', 'Paciente não encontrado pelo CPF');
    if (patientId && patientId !== p.id) throw new AppError(422, 'PACIENTE_DIVERGENTE', 'O CPF não é do paciente do atendimento informado');
    patientId = p.id;
  }
  if (b.profissional_id) {
    const { rows: [pr] } = await db.query(`SELECT id FROM professionals WHERE id = $1 AND active`, [b.profissional_id]);
    if (!pr) throw new AppError(404, 'PROFISSIONAL_NAO_ENCONTRADO', 'Médico solicitante não encontrado');
  }
  const ano = coletado.toLocaleDateString('sv-SE', { timeZone: ctx.timezone }).slice(0, 4);
  const { rows: [c] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `ap_${ano}`]);
  const codigo = `AP-${ano}-${String(c.value).padStart(6, '0')}`;
  const { rows: [e] } = await db.query(
    `INSERT INTO pathology_exams (tenant_id, code, patient_id, appointment_id, requesting_professional_id, exam_kind, specimen, site, laterality,
                                  containers, suspected_cancer, collected_at, fixation_at, lab, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
    [ctx.tenantId, codigo, patientId, appointmentId, b.profissional_id ?? null, b.exame, b.material, b.topografia, b.lateralidade ?? null,
     b.frascos, b.suspeita_cancer, coletado, b.fixacao_em ?? null, b.laboratorio, b.observacao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'pathology_exam', entityId: e.id, action: 'coleta', newStatus: 'coletado',
                         diff: { codigo, exame: b.exame, material: b.material, laboratorio: b.laboratorio } });
  return obterExameAp(db, ctx, e.id);
}

export async function enviarAoLaboratorio(db: Db, ctx: Ctx, id: string, b: z.infer<typeof envioSchema>) {
  const e = await carregar(db, ctx, id, true);
  if (e.status !== 'coletado') throw new AppError(422, 'EXAME_JA_ENVIADO', `O exame está ${e.status}`);
  await db.query(`UPDATE pathology_exams SET status = 'enviado', sent_by = $2, sent_at = now(), lab = coalesce($3, lab) WHERE id = $1`,
                 [id, ator(ctx), b.laboratorio ?? null]);
  await audit(db, ctx, { entity: 'pathology_exam', entityId: id, action: 'envio', oldStatus: 'coletado', newStatus: 'enviado',
                         diff: { laboratorio: b.laboratorio ?? e.lab } });
  return obterExameAp(db, ctx, id);
}

export async function registrarResultadoAp(db: Db, ctx: Ctx, id: string, b: z.infer<typeof resultadoSchema>) {
  const e = await carregar(db, ctx, id, true);
  if (!['coletado', 'enviado'].includes(e.status)) throw new AppError(422, 'LAUDO_JA_REGISTRADO', `O exame está ${e.status}`);
  const hoje = hojeDe(ctx);
  if (b.data_laudo > hoje) throw new AppError(422, 'DATA_FUTURA', 'A data do laudo não pode estar no futuro');
  if (b.data_laudo < e.coleta_dia) throw new AppError(422, 'LAUDO_ANTES_DA_COLETA', 'A data do laudo não pode ser antes da coleta');
  if (b.maligno && !b.cid10) throw new AppError(422, 'CID_OBRIGATORIO', 'Informe o CID-10 do diagnóstico de malignidade');
  const inicial = b.diagnostico_inicial ?? (b.maligno && e.specimen !== 'peca_cirurgica');
  if (inicial && !b.maligno) throw new AppError(422, 'DIAGNOSTICO_INICIAL_SEM_MALIGNIDADE', 'Só um laudo de malignidade inicia o prazo de 60 dias');
  await db.query(
    `UPDATE pathology_exams SET status = 'laudado', result_on = $2, lab_report_number = $3, diagnosis = $4, malignant = $5, cid10 = $6,
            morphology = $7, starts_treatment_clock = $8, result_by = $9, result_recorded_at = now() WHERE id = $1`,
    [id, b.data_laudo, b.numero_laudo ?? null, b.diagnostico, b.maligno, b.cid10 ?? null, b.morfologia ?? null, inicial, ator(ctx)]);
  await audit(db, ctx, { entity: 'pathology_exam', entityId: id, action: 'laudo', oldStatus: e.status, newStatus: 'laudado',
                         diff: { data_laudo: b.data_laudo, maligno: b.maligno, cid10: b.cid10, diagnostico_inicial: inicial } });
  return obterExameAp(db, ctx, id);
}

export async function comunicarResultado(db: Db, ctx: Ctx, id: string, b: z.infer<typeof comunicacaoSchema>) {
  const e = await carregar(db, ctx, id, true);
  if (e.status !== 'laudado') throw new AppError(422, e.status === 'comunicado' ? 'JA_COMUNICADO' : 'SEM_LAUDO', `O exame está ${e.status}`);
  await db.query(
    `UPDATE pathology_exams SET status = 'comunicado', communicated_to = $2, communicated_by = $3, communicated_at = now(),
            notes = coalesce($4, notes) WHERE id = $1`, [id, b.comunicado_a, ator(ctx), b.observacao ?? null]);
  await audit(db, ctx, { entity: 'pathology_exam', entityId: id, action: 'comunicacao', oldStatus: 'laudado', newStatus: 'comunicado',
                         diff: { comunicado_a: b.comunicado_a, maligno: e.malignant } });
  return obterExameAp(db, ctx, id);
}

export async function informarInicioTratamento(db: Db, ctx: Ctx, id: string, b: z.infer<typeof tratamentoSchema>) {
  const e = await carregar(db, ctx, id, true);
  if (!e.starts_treatment_clock) throw new AppError(422, 'SEM_PRAZO_DE_TRATAMENTO', 'O exame não é um diagnóstico inicial de câncer');
  if (b.iniciado_em > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'O início do tratamento não pode estar no futuro');
  if (b.iniciado_em < e.laudo_dia) throw new AppError(422, 'INICIO_ANTES_DO_LAUDO', 'O início do tratamento não pode ser antes do laudo');
  await db.query(`UPDATE pathology_exams SET treatment_started_on = $2, treatment_note = $3 WHERE id = $1`, [id, b.iniciado_em, b.observacao]);
  await audit(db, ctx, { entity: 'pathology_exam', entityId: id, action: 'inicio_tratamento', diff: b });
  return obterExameAp(db, ctx, id);
}

export async function cancelarExameAp(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelamentoSchema>) {
  const e = await carregar(db, ctx, id, true);
  if (!['coletado', 'enviado'].includes(e.status)) throw new AppError(422, 'EXAME_NAO_CANCELAVEL', `O exame está ${e.status}`);
  await db.query(`UPDATE pathology_exams SET status = 'cancelado', cancel_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await audit(db, ctx, { entity: 'pathology_exam', entityId: id, action: 'cancelamento', oldStatus: e.status, newStatus: 'cancelado', reason: b.motivo });
  return obterExameAp(db, ctx, id);
}
