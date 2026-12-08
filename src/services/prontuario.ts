/**
 * Prontuário eletrônico (ADR-034).
 *  - alergias com gravidade, inativação só com motivo; "nega alergias" registrado (null = não verificado);
 *  - lista de problemas por CID-10, um ativo por código, resolução com data;
 *  - evoluções clínicas (SOAP) assinadas pelo profissional: não se alteram nem se apagam (o banco só permite inclusão);
 *    a correção é um adendo ligado à evolução original;
 *  - resumo do paciente (alergias, problemas, precauções, quimioterapia, dieta, exames recentes) e linha do tempo
 *    que junta agenda, quimioterapia, laboratório, vacinas, nutrição, CCIH, pronto atendimento, patologia, transfusão e evoluções;
 *  - a alergia ativa entra nos alertas da prescrição de quimioterapia e na central de infusão.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { precaucoesAtivas } from './ccih.js';
import { emQuimioterapia } from './imunizacao.js';
import { laboratorioRecente } from './laboratorio.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const pacienteRef = { atendimento: z.string().trim().min(3).max(40).optional(), prontuario: z.string().trim().min(1).max(40).optional() };
const umDos = (b: { atendimento?: string; prontuario?: string }) => !!b.atendimento !== !!b.prontuario;
const MSG_REF = { message: 'Informe o atendimento ou o prontuário (um dos dois)' };
const texto = (max: number) => z.string().trim().min(2).max(max);

export const alergiaSchema = z.object({
  prontuario: z.string().trim().min(1).max(40),
  substancia: z.string().trim().min(2).max(120),
  categoria: z.enum(['medicamento', 'alimento', 'latex', 'contraste', 'outro']),
  reacao: z.string().trim().min(3).max(500),
  gravidade: z.enum(['leve', 'moderada', 'grave', 'anafilaxia']),
});
export const inativarAlergiaSchema = z.object({ motivo: z.string().trim().min(10).max(500) });
export const negaAlergiaSchema = z.object({ prontuario: z.string().trim().min(1).max(40) });
export const problemaSchema = z.object({
  prontuario: z.string().trim().min(1).max(40),
  cid10: z.string().trim().toUpperCase().regex(/^[A-Z][0-9]{2}(\.?[0-9A-Z])?$/, 'CID-10 no formato C50 ou C50.9'),
  descricao: z.string().trim().min(3).max(200),
  inicio: dia.optional(),
  observacao: z.string().trim().max(500).optional(),
});
export const resolverProblemaSchema = z.object({ data: dia.optional(), observacao: z.string().trim().min(3).max(500) });
export const evolucaoSchema = z.object({
  ...pacienteRef,
  profissional_id: z.string().uuid(),
  tipo: z.enum(['consulta', 'evolucao', 'intercorrencia', 'orientacao']),
  subjetivo: texto(4000).optional(),
  objetivo: texto(4000).optional(),
  avaliacao: texto(4000),
  plano: texto(4000),
}).refine(umDos, MSG_REF);
export const adendoSchema = z.object({ profissional_id: z.string().uuid(), texto: z.string().trim().min(5).max(4000) });
export const linhaDoTempoSchema = z.object({ prontuario: z.string().trim().min(1).max(40), tipo: z.string().trim().max(30).optional() });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : d == null ? null : String(d).slice(0, 10));
/** minúsculas sem acento, para comparar nomes de substâncias */
export const normaliza = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

async function paciente(db: Db, b: { atendimento?: string; prontuario?: string }) {
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT id, patient_id FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
    return { patientId: a.patient_id as string, apptId: a.id as string | null };
  }
  const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE medical_record = upper($1)`, [b.prontuario]);
  if (!p) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', `Prontuário ${b.prontuario} não encontrado`);
  return { patientId: p.id as string, apptId: null };
}

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

async function profissionalAtivo(db: Db, id: string) {
  const { rows: [p] } = await db.query(`SELECT name, kind, active FROM professionals WHERE id = $1`, [id]);
  if (!p || !p.active) throw new AppError(422, 'PROFISSIONAL_INVALIDO', 'A evolução é assinada por um profissional ativo');
  return p;
}

// ------------------------------------------------------------------ alergias
const alergiaView = (a: any) => ({
  id: a.id, substancia: a.substance, categoria: a.category, reacao: a.reaction, gravidade: a.severity, situacao: a.status,
  registrado: { por: a.recorded_by, em: a.recorded_at },
  inativacao: a.inactivated_at ? { por: a.inactivated_by, em: a.inactivated_at, motivo: a.inactivation_reason } : null,
});

export async function registrarAlergia(db: Db, ctx: Ctx, b: z.infer<typeof alergiaSchema>) {
  const { patientId } = await paciente(db, b);
  const { rows: [dup] } = await db.query(
    `SELECT 1 FROM patient_allergies WHERE patient_id = $1 AND lower(substance) = lower($2) AND status = 'ativa'`, [patientId, b.substancia]);
  if (dup) throw new AppError(409, 'ALERGIA_JA_REGISTRADA', `Alergia a ${b.substancia} já está registrada`);
  const { rows: [a] } = await db.query(
    `INSERT INTO patient_allergies (tenant_id, patient_id, substance, category, reaction, severity, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [ctx.tenantId, patientId, b.substancia, b.categoria, b.reacao, b.gravidade, ator(ctx)]);
  await db.query(`UPDATE patients SET no_known_allergies = false, allergies_checked_by = $2, allergies_checked_at = now() WHERE id = $1`, [patientId, ator(ctx)]);
  await audit(db, ctx, { entity: 'patient_allergy', entityId: a.id, action: 'registro', newStatus: 'ativa',
                         diff: { substancia: b.substancia, categoria: b.categoria, gravidade: b.gravidade } });
  return alergiaView(a);
}

export async function inativarAlergia(db: Db, ctx: Ctx, id: string, b: z.infer<typeof inativarAlergiaSchema>) {
  const { rows: [a] } = await db.query(`SELECT * FROM patient_allergies WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw notFound('Alergia');
  if (a.status !== 'ativa') throw new AppError(422, 'ALERGIA_INATIVA', 'A alergia já foi inativada');
  const { rows: [r] } = await db.query(
    `UPDATE patient_allergies SET status = 'inativada', inactivated_by = $2, inactivated_at = now(), inactivation_reason = $3 WHERE id = $1 RETURNING *`,
    [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'patient_allergy', entityId: id, action: 'inativacao', oldStatus: 'ativa', newStatus: 'inativada', reason: b.motivo });
  return alergiaView(r);
}

export async function negarAlergias(db: Db, ctx: Ctx, b: z.infer<typeof negaAlergiaSchema>) {
  const { patientId } = await paciente(db, b);
  const { rows: [c] } = await db.query(`SELECT count(*)::int AS n FROM patient_allergies WHERE patient_id = $1 AND status = 'ativa'`, [patientId]);
  if (c.n) throw new AppError(422, 'ALERGIAS_ATIVAS', `O paciente tem ${c.n} alergia(s) ativa(s): inative antes de registrar que nega alergias`);
  await db.query(`UPDATE patients SET no_known_allergies = true, allergies_checked_by = $2, allergies_checked_at = now() WHERE id = $1`, [patientId, ator(ctx)]);
  await audit(db, ctx, { entity: 'patient', entityId: patientId, action: 'nega_alergias' });
  return resumo(db, ctx, { prontuario: b.prontuario });
}

/** Alergias ativas por paciente (central de infusão). */
export async function alergiasAtivas(db: Db, patientIds: string[]) {
  const m = new Map<string, any[]>();
  if (!patientIds.length) return m;
  const { rows } = await db.query(`SELECT * FROM patient_allergies WHERE patient_id = ANY($1) AND status = 'ativa' ORDER BY recorded_at`, [patientIds]);
  for (const a of rows) { const l = m.get(a.patient_id) ?? []; l.push({ substancia: a.substance, gravidade: a.severity, reacao: a.reaction }); m.set(a.patient_id, l); }
  return m;
}

/** Alergias ativas cujo nome casa com algum dos nomes (droga contém a substância ou o contrário, sem acento). */
export async function alergiasQueCasam(db: Db, patientId: string, nomes: string[]) {
  const { rows } = await db.query(`SELECT substance, severity, reaction FROM patient_allergies WHERE patient_id = $1 AND status = 'ativa'`, [patientId]);
  const out: { substancia: string; gravidade: string; reacao: string; nome: string }[] = [];
  for (const a of rows) {
    const s = normaliza(a.substance);
    const nome = nomes.find((x) => { const d = normaliza(x); return s.length >= 4 && (d.includes(s) || s.includes(d)); });
    if (nome) out.push({ substancia: a.substance, gravidade: a.severity, reacao: a.reaction, nome });
  }
  return out;
}

// ------------------------------------------------------------------ problemas
const problemaView = (p: any) => ({
  id: p.id, cid10: p.cid10, descricao: p.description, inicio: ymd(p.onset_on), situacao: p.status, observacao: p.notes,
  registrado: { por: p.recorded_by, em: p.recorded_at }, resolucao: p.resolved_on ? { por: p.resolved_by, data: ymd(p.resolved_on), observacao: p.resolution_note } : null,
});

export async function registrarProblema(db: Db, ctx: Ctx, b: z.infer<typeof problemaSchema>) {
  const { patientId } = await paciente(db, b);
  const cid = b.cid10.replace(/^([A-Z][0-9]{2})([0-9A-Z])$/, '$1.$2');
  if (b.inicio && b.inicio > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'O início do problema não pode ser no futuro');
  const { rows: [dup] } = await db.query(`SELECT 1 FROM patient_problems WHERE patient_id = $1 AND cid10 = $2 AND status = 'ativo'`, [patientId, cid]);
  if (dup) throw new AppError(409, 'PROBLEMA_JA_ATIVO', `${cid} já está na lista de problemas ativos`);
  const { rows: [p] } = await db.query(
    `INSERT INTO patient_problems (tenant_id, patient_id, cid10, description, onset_on, notes, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [ctx.tenantId, patientId, cid, b.descricao, b.inicio ?? null, b.observacao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'patient_problem', entityId: p.id, action: 'registro', newStatus: 'ativo', diff: { cid10: cid, descricao: b.descricao } });
  return problemaView(p);
}

export async function resolverProblema(db: Db, ctx: Ctx, id: string, b: z.infer<typeof resolverProblemaSchema>) {
  const { rows: [p] } = await db.query(`SELECT * FROM patient_problems WHERE id = $1 FOR UPDATE`, [id]);
  if (!p) throw notFound('Problema');
  if (p.status !== 'ativo') throw new AppError(422, 'PROBLEMA_RESOLVIDO', 'O problema já foi resolvido');
  const data = b.data ?? hojeDe(ctx);
  if (data > hojeDe(ctx) || (p.onset_on && data < ymd(p.onset_on)!)) throw new AppError(422, 'DATA_INVALIDA', 'A resolução fica entre o início e hoje');
  const { rows: [r] } = await db.query(
    `UPDATE patient_problems SET status = 'resolvido', resolved_by = $2, resolved_on = $3, resolution_note = $4 WHERE id = $1 RETURNING *`,
    [id, ator(ctx), data, b.observacao]);
  await audit(db, ctx, { entity: 'patient_problem', entityId: id, action: 'resolucao', oldStatus: 'ativo', newStatus: 'resolvido', reason: b.observacao });
  return problemaView(r);
}

// ------------------------------------------------------------------ evoluções
const NOTA_SQL = `
  SELECT n.*, pr.name AS profissional, pr.kind AS categoria, a.protocol AS atendimento
    FROM clinical_notes n JOIN professionals pr ON pr.id = n.professional_id LEFT JOIN appointments a ON a.id = n.appointment_id`;
const notaView = (n: any, adendos: any[] = []) => ({
  id: n.id, codigo: n.code, tipo: n.kind, atendimento: n.atendimento, profissional: n.profissional, categoria: n.categoria,
  subjetivo: n.subjective, objetivo: n.objective, avaliacao: n.assessment, plano: n.plan, assinado: { por: n.signed_by, em: n.signed_at },
  adendos: adendos.map((d) => ({ id: d.id, codigo: d.code, texto: d.addendum_text, profissional: d.profissional, assinado: { por: d.signed_by, em: d.signed_at } })),
});

async function evolucoesDe(db: Db, patientId: string) {
  const { rows } = await db.query(`${NOTA_SQL} WHERE n.patient_id = $1 ORDER BY n.signed_at DESC`, [patientId]);
  return rows.filter((n: any) => n.kind !== 'adendo')
    .map((n: any) => notaView(n, rows.filter((d: any) => d.addendum_of === n.id).sort((x: any, y: any) => +new Date(x.signed_at) - +new Date(y.signed_at))));
}

export async function evoluir(db: Db, ctx: Ctx, b: z.infer<typeof evolucaoSchema>) {
  const { patientId, apptId } = await paciente(db, b);
  await profissionalAtivo(db, b.profissional_id);
  const code = await contador(db, ctx, 'EVO');
  const { rows: [n] } = await db.query(
    `INSERT INTO clinical_notes (tenant_id, code, patient_id, appointment_id, professional_id, kind, subjective, objective, assessment, plan, signed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [ctx.tenantId, code, patientId, apptId, b.profissional_id, b.tipo, b.subjetivo ?? null, b.objetivo ?? null, b.avaliacao, b.plano, ator(ctx)]);
  await audit(db, ctx, { entity: 'clinical_note', entityId: n.id, action: 'assinatura', diff: { codigo: code, tipo: b.tipo } });
  const { rows: [v] } = await db.query(`${NOTA_SQL} WHERE n.id = $1`, [n.id]);
  return notaView(v);
}

export async function adendo(db: Db, ctx: Ctx, id: string, b: z.infer<typeof adendoSchema>) {
  const { rows: [orig] } = await db.query(`SELECT * FROM clinical_notes WHERE id = $1`, [id]);
  if (!orig) throw notFound('Evolução');
  if (orig.kind === 'adendo') throw new AppError(422, 'ADENDO_DE_ADENDO', 'O adendo é feito na evolução original');
  await profissionalAtivo(db, b.profissional_id);
  const code = await contador(db, ctx, 'EVO');
  const { rows: [n] } = await db.query(
    `INSERT INTO clinical_notes (tenant_id, code, patient_id, appointment_id, professional_id, kind, addendum_of, addendum_text, signed_by)
     VALUES ($1,$2,$3,$4,$5,'adendo',$6,$7,$8) RETURNING id`,
    [ctx.tenantId, code, orig.patient_id, orig.appointment_id, b.profissional_id, id, b.texto, ator(ctx)]);
  await audit(db, ctx, { entity: 'clinical_note', entityId: n.id, action: 'adendo', diff: { codigo: code, evolucao: orig.code } });
  const { rows } = await db.query(`${NOTA_SQL} WHERE n.id = $1 OR n.addendum_of = $1 ORDER BY n.signed_at`, [id]);
  return notaView(rows.find((x: any) => x.id === id), rows.filter((x: any) => x.id !== id));
}

// ------------------------------------------------------------------ resumo e linha do tempo
export async function resumo(db: Db, ctx: Ctx, q: { prontuario: string }) {
  const { patientId } = await paciente(db, q);
  const { rows: [p] } = await db.query(
    `SELECT p.*, i.name AS convenio FROM patients p LEFT JOIN insurers i ON i.id = p.insurer_id WHERE p.id = $1`, [patientId]);
  const [{ rows: als }, { rows: prs }, prec, quimio, lab, { rows: [dieta] }, { rows: [nut] }, evolucoes] = await Promise.all([
    db.query(`SELECT * FROM patient_allergies WHERE patient_id = $1 ORDER BY status, recorded_at DESC`, [patientId]),
    db.query(`SELECT * FROM patient_problems WHERE patient_id = $1 ORDER BY status, recorded_at DESC`, [patientId]),
    precaucoesAtivas(db, [patientId]),
    emQuimioterapia(db, patientId),
    laboratorioRecente(db, patientId),
    db.query(`SELECT code, route, consistency, kcal_day, protein_g_day FROM diet_prescriptions WHERE patient_id = $1 AND status = 'ativa'`, [patientId]),
    db.query(`SELECT code, assessed_at, weight_kg, bmi, nrs_total, at_risk, cachexia FROM nutrition_assessments WHERE patient_id = $1 ORDER BY assessed_at DESC LIMIT 1`, [patientId]),
    evolucoesDe(db, patientId),
  ]);
  const alergias = als.map(alergiaView), ativas = alergias.filter((a) => a.situacao === 'ativa');
  let idade: number | null = null;
  if (p.birth_date) {
    const nasc = new Date(p.birth_date), h = new Date();
    idade = h.getFullYear() - nasc.getFullYear() - (h < new Date(h.getFullYear(), nasc.getMonth(), nasc.getDate()) ? 1 : 0);
  }
  return {
    paciente: { id: p.id, nome: p.name, prontuario: p.medical_record, nascimento: ymd(p.birth_date), idade, convenio: p.convenio ?? 'Particular/SUS', cns: p.cns },
    alergias: {
      situacao: ativas.length ? 'com_alergias' : p.no_known_allergies ? 'nega' : 'nao_verificado',
      verificado: p.allergies_checked_at ? { por: p.allergies_checked_by, em: p.allergies_checked_at } : null,
      ativas, inativadas: alergias.filter((a) => a.situacao !== 'ativa'),
    },
    problemas: prs.map(problemaView),
    precaucoes: (prec.get(patientId) ?? []).map((x: any) => ({ tipo: x.tipo, motivo: x.motivo })),
    em_quimioterapia: quimio,
    laboratorio: lab,
    nutricao: nut ? { avaliacao: nut.code, em: nut.assessed_at, peso: Number(nut.weight_kg), imc: Number(nut.bmi), nrs: nut.nrs_total, em_risco: nut.at_risk,
                      caquexia: nut.cachexia, dieta: dieta ? { codigo: dieta.code, via: dieta.route, consistencia: dieta.consistency, kcal: dieta.kcal_day,
                      proteina_g: dieta.protein_g_day } : null } : null,
    evolucoes,
  };
}

const TIMELINE_SQL = `
  SELECT * FROM (
    SELECT a.start_at AS em, 'agendamento'::text AS tipo, coalesce(pc.name, a.type::text) AS titulo, a.protocol::text AS ref, a.status::text AS situacao, NULL::text AS detalhe
      FROM appointments a LEFT JOIN procedures pc ON pc.id = a.procedure_id WHERE a.patient_id = $1
    UNION ALL
    SELECT q.prescribed_at, 'quimioterapia', coalesce(tp.name, 'Prescrição') || ' · ciclo ' || q.cycle, q.code, q.status, NULL
      FROM chemo_prescriptions q LEFT JOIN therapy_protocols tp ON tp.id = q.protocol_id WHERE q.patient_id = $1
    UNION ALL
    SELECT coalesce(l.released_at, l.requested_at), 'laboratorio', array_to_string(l.exams, ', '), l.code, l.status, NULL FROM lab_orders l WHERE l.patient_id = $1
    UNION ALL
    SELECT i.applied_at, 'vacina', v.name || ' · dose ' || i.dose_number, NULL, 'aplicada', i.site
      FROM immunizations i JOIN vaccines v ON v.id = i.vaccine_id WHERE i.patient_id = $1
    UNION ALL
    SELECT n.assessed_at, 'nutricao', 'Avaliação nutricional · NRS 2002 = ' || n.nrs_total, n.code, CASE WHEN n.at_risk THEN 'em_risco' ELSE 'sem_risco' END, n.conduct
      FROM nutrition_assessments n WHERE n.patient_id = $1
    UNION ALL
    SELECT d.prescribed_at, 'dieta', 'Dieta ' || d.route, d.code, d.status, NULL FROM diet_prescriptions d WHERE d.patient_id = $1
    UNION ALL
    SELECT r.requested_at, 'antimicrobiano', r.drug || ' ' || r.dose, r.code, r.status, NULL FROM antimicrobial_requests r WHERE r.patient_id = $1
    UNION ALL
    SELECT c.reported_at, 'iras', 'Infecção relacionada à assistência · ' || c.site, c.code, c.status, c.microorganism FROM infection_cases c WHERE c.patient_id = $1
    UNION ALL
    SELECT e.arrived_at, 'pronto_atendimento', e.complaint, e.code, e.status, e.outcome FROM emergency_visits e WHERE e.patient_id = $1
    UNION ALL
    SELECT coalesce(pe.result_recorded_at, pe.created_at), 'patologia', pe.exam_kind || ' · ' || pe.specimen, pe.code, pe.status, pe.diagnosis
      FROM pathology_exams pe WHERE pe.patient_id = $1
    UNION ALL
    SELECT t.requested_at, 'transfusao', t.component || ' × ' || t.quantity, t.code, t.status, t.indication FROM transfusion_requests t WHERE t.patient_id = $1
    UNION ALL
    SELECT x.occurred_at, 'reacao_infusional', 'Reação ' || x.kind || ' grau ' || x.grade, NULL, NULL, x.conduct FROM infusion_reactions x WHERE x.patient_id = $1
    UNION ALL
    SELECT rc.created_at, 'radioterapia', coalesce(rc.technique, 'Radioterapia') || ' · ' || rc.total_dose_gy || ' Gy em ' || rc.fractions, NULL, rc.status, rc.target
      FROM radiotherapy_courses rc WHERE rc.patient_id = $1
    UNION ALL
    SELECT cn.signed_at, 'evolucao', initcap(cn.kind) || ' · ' || pr.name, cn.code, NULL, left(coalesce(cn.assessment, cn.addendum_text), 160)
      FROM clinical_notes cn JOIN professionals pr ON pr.id = cn.professional_id WHERE cn.patient_id = $1
    UNION ALL
    SELECT rr.called_at, 'sos', 'Código ' || rr.color || ' · ' || rr.location, rr.code, coalesce(rr.outcome, 'aberto'), rr.reason
      FROM rapid_response_calls rr WHERE rr.patient_id = $1
    UNION ALL
    SELECT pa.recorded_at, 'alergia', 'Alergia a ' || pa.substance || ' (' || pa.severity || ')', NULL, pa.status, pa.reaction FROM patient_allergies pa WHERE pa.patient_id = $1
  ) t WHERE ($2::text IS NULL OR t.tipo = $2) ORDER BY t.em DESC LIMIT 300`;

export async function linhaDoTempo(db: Db, _ctx: Ctx, q: z.infer<typeof linhaDoTempoSchema>) {
  const { patientId } = await paciente(db, q);
  const { rows } = await db.query(TIMELINE_SQL, [patientId, q.tipo || null]);
  return { eventos: rows.map((r: any) => ({ em: r.em, tipo: r.tipo, titulo: r.titulo, ref: r.ref, situacao: r.situacao, detalhe: r.detalhe })) };
}
