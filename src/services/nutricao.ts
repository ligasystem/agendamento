/**
 * Nutrição (ADR-033).
 *  - avaliação nutricional pelo nutricionista: peso, altura, peso habitual e período da perda, ingestão da última semana,
 *    sintomas; o sistema calcula IMC, % de perda, a triagem NRS 2002 (estado nutricional + gravidade da doença + idade ≥ 70)
 *    e o critério de caquexia do consenso de Fearon (2011); metas de energia e proteína com alerta fora das faixas da ESPEN;
 *    reavaliação em 15 dias (em risco ou caquexia) ou 30 dias;
 *  - prescrição dietética (nutricionista ou médico) baseada numa avaliação dos últimos 30 dias: via oral (consistência,
 *    restrições, suplemento) ou enteral (fórmula, volume, acesso); uma ativa por paciente, a nova substitui a anterior;
 *  - a prescrição de quimioterapia avisa risco nutricional e peso diferente da última avaliação.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const SINTOMAS = ['anorexia', 'nausea', 'vomito', 'mucosite', 'diarreia', 'constipacao', 'disgeusia', 'xerostomia', 'disfagia', 'saciedade_precoce'] as const;
export const RESTRICOES = ['sem_lactose', 'hipossodica', 'para_diabetico', 'sem_gluten', 'hiperproteica', 'laxativa', 'obstipante', 'baixa_carga_microbiana'] as const;
const pacienteRef = { atendimento: z.string().trim().min(3).max(40).optional(), prontuario: z.string().trim().min(1).max(40).optional() };
const umDos = (b: { atendimento?: string; prontuario?: string }) => !!b.atendimento !== !!b.prontuario;
const MSG_REF = { message: 'Informe o atendimento ou o prontuário (um dos dois)' };

export const avaliacaoSchema = z.object({
  ...pacienteRef,
  nutricionista_id: z.string().uuid(),
  peso: z.number().min(2).max(350),
  altura: z.number().min(40).max(250),
  peso_habitual: z.number().min(2).max(350).optional(),
  periodo_perda_meses: z.number().int().min(1).max(12).optional(),
  ingestao_pct: z.number().int().min(0).max(100),
  condicao_geral_comprometida: z.boolean().default(false),
  sintomas: z.array(z.enum(SINTOMAS)).max(SINTOMAS.length).default([]),
  gravidade: z.number().int().min(0).max(3),                 // NRS 2002: gravidade da doença
  idade: z.number().int().min(0).max(130).optional(),
  meta_kcal: z.number().int().min(300).max(6000),
  meta_proteina_g: z.number().int().min(10).max(400),
  conduta: z.string().trim().min(5).max(2000),
}).refine(umDos, MSG_REF)
  .refine((b) => (b.peso_habitual === undefined) === (b.periodo_perda_meses === undefined),
    { message: 'Informe o peso habitual junto com o período (meses) em que o peso mudou', path: ['periodo_perda_meses'] });

export const dietaSchema = z.object({
  ...pacienteRef,
  prescritor_id: z.string().uuid(),
  via: z.enum(['oral', 'enteral']),
  consistencia: z.enum(['geral', 'branda', 'pastosa', 'liquida_pastosa', 'liquida']).optional(),
  restricoes: z.array(z.enum(RESTRICOES)).max(RESTRICOES.length).default([]),
  suplemento: z.object({ nome: z.string().trim().min(2).max(120), ml: z.number().int().min(10).max(1000), vezes_dia: z.number().int().min(1).max(8) }).optional(),
  enteral: z.object({
    formula: z.string().trim().min(2).max(120), volume_ml_dia: z.number().int().min(100).max(4000),
    acesso: z.enum(['sonda_nasoenteral', 'sonda_nasogastrica', 'gastrostomia', 'jejunostomia']),
  }).optional(),
  kcal_dia: z.number().int().min(300).max(6000),
  proteina_g_dia: z.number().int().min(10).max(400),
  inicio: dia.optional(),
  observacao: z.string().trim().max(1000).optional(),
}).refine(umDos, MSG_REF)
  .refine((b) => b.via !== 'oral' || !!b.consistencia, { message: 'Dieta oral: informe a consistência', path: ['consistencia'] })
  .refine((b) => b.via !== 'enteral' || !!b.enteral, { message: 'Dieta enteral: informe fórmula, volume e acesso', path: ['enteral'] })
  .refine((b) => b.via !== 'enteral' || !b.consistencia, { message: 'Dieta enteral não tem consistência', path: ['consistencia'] });
export const suspensaoDietaSchema = z.object({ motivo: z.string().trim().min(5).max(500) });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const somaDias = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const ymd = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const n = (x: any) => (x === null || x === undefined ? null : Number(x));
const r1 = (x: number) => Math.round(x * 10) / 10;
const br = (x: number) => String(x).replace('.', ',');

async function paciente(db: Db, b: { atendimento?: string; prontuario?: string }) {
  if (b.atendimento) {
    const { rows: [a] } = await db.query(
      `SELECT a.id, a.patient_id, p.birth_date FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.protocol = upper($1)`, [b.atendimento]);
    if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
    return { patientId: a.patient_id as string, apptId: a.id as string | null, nascimento: a.birth_date as Date | null };
  }
  const { rows: [p] } = await db.query(`SELECT id, birth_date FROM patients WHERE medical_record = $1`, [b.prontuario]);
  if (!p) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', `Prontuário ${b.prontuario} não encontrado`);
  return { patientId: p.id as string, apptId: null, nascimento: p.birth_date as Date | null };
}

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

// ------------------------------------------------------------------ cálculos
export const imc = (peso: number, alturaCm: number) => r1(peso / (alturaCm / 100) ** 2);

/** NRS 2002, componente "estado nutricional" (0 a 3): o maior entre perda de peso, IMC com condição geral e ingestão. */
export function nrsNutricional(x: { perdaPct: number | null; meses: number | null; imc: number; comprometida: boolean; ingestaoPct: number }) {
  let s = 0;
  if (x.perdaPct !== null && x.meses !== null && x.perdaPct > 5) {
    if (x.meses <= 1 || (x.perdaPct > 15 && x.meses <= 3)) s = Math.max(s, 3);
    else if (x.meses <= 2) s = Math.max(s, 2);
    else if (x.meses <= 3) s = Math.max(s, 1);
  }
  if (x.comprometida && x.imc < 18.5) s = Math.max(s, 3);
  else if (x.comprometida && x.imc < 20.5) s = Math.max(s, 2);
  if (x.ingestaoPct <= 25) s = Math.max(s, 3);
  else if (x.ingestaoPct <= 50) s = Math.max(s, 2);
  else if (x.ingestaoPct < 75) s = Math.max(s, 1);
  return s;
}

/** Caquexia (Fearon, 2011): perda > 5% em 6 meses, ou IMC < 20 com perda > 2%. */
export const caquexia = (perdaPct: number | null, meses: number | null, imcV: number) =>
  perdaPct !== null && meses !== null && meses <= 6 && (perdaPct > 5 || (imcV < 20 && perdaPct > 2));

function alertasAvaliacao(r: any) {
  const peso = Number(r.weight_kg), a: string[] = [];
  const kcalKg = r1(r.kcal_target / peso), protKg = r1(r.protein_target_g / peso);
  if (r.cachexia) a.push(`Caquexia: perda de ${br(Number(r.weight_loss_pct))}% em ${r.loss_period_months} ${r.loss_period_months > 1 ? 'meses' : 'mês'}`);
  if (Number(r.bmi) < 18.5) a.push(`Baixo peso (IMC ${br(Number(r.bmi))} kg/m²)`);
  if (r.intake_pct < 50) a.push(`Ingestão de ${r.intake_pct}% do habitual: considerar suplemento ou terapia enteral`);
  if (kcalKg < 25 || kcalKg > 30) a.push(`Meta de ${br(kcalKg)} kcal/kg fora da faixa usual de 25 a 30 kcal/kg (ESPEN)`);
  if (protKg < 1) a.push(`Proteína de ${br(protKg)} g/kg abaixo de 1,0 g/kg (ESPEN: acima de 1 g/kg, se possível 1,5)`);
  return { alertas: a, kcalKg, protKg };
}

// ------------------------------------------------------------------ avaliação
const AV_SQL = `
  SELECT n.*, p.name AS paciente, p.medical_record AS prontuario, pr.name AS nutricionista, a.protocol AS atendimento
    FROM nutrition_assessments n JOIN patients p ON p.id = n.patient_id JOIN professionals pr ON pr.id = n.nutritionist_id
    LEFT JOIN appointments a ON a.id = n.appointment_id`;

function avaliacaoView(r: any, hoje: string) {
  const { alertas, kcalKg, protKg } = alertasAvaliacao(r);
  const reavaliar = ymd(r.reassess_on);
  return {
    id: r.id, codigo: r.code, em: r.assessed_at, paciente: { id: r.patient_id, nome: r.paciente, prontuario: r.prontuario }, atendimento: r.atendimento,
    nutricionista: r.nutricionista, idade: r.age, peso: n(r.weight_kg), altura: n(r.height_cm), imc: n(r.bmi),
    peso_habitual: n(r.usual_weight_kg), periodo_perda_meses: r.loss_period_months, perda_pct: n(r.weight_loss_pct),
    ingestao_pct: r.intake_pct, condicao_geral_comprometida: r.general_condition_impaired, sintomas: r.symptoms,
    nrs: { estado_nutricional: r.nrs_nutritional, gravidade: r.nrs_severity, idade: r.nrs_age, total: r.nrs_total }, em_risco: r.at_risk, caquexia: r.cachexia,
    metas: { kcal: r.kcal_target, proteina_g: r.protein_target_g, kcal_kg: kcalKg, proteina_g_kg: protKg },
    conduta: r.conduct, reavaliar_em: reavaliar, reavaliacao_vencida: hoje > reavaliar, registrado_por: r.assessed_by, alertas,
  };
}

export async function avaliar(db: Db, ctx: Ctx, b: z.infer<typeof avaliacaoSchema>) {
  const { patientId, apptId, nascimento } = await paciente(db, b);
  const { rows: [nu] } = await db.query(`SELECT kind, active FROM professionals WHERE id = $1`, [b.nutricionista_id]);
  if (!nu || !nu.active || nu.kind !== 'nutricionista') throw new AppError(422, 'PROFISSIONAL_INVALIDO', 'A avaliação é feita por um nutricionista ativo');
  let idade = b.idade;
  if (idade === undefined) {
    if (!nascimento) throw new AppError(422, 'IDADE_OBRIGATORIA', 'Paciente sem data de nascimento: informe a idade');
    const nasc = new Date(nascimento), h = new Date();
    idade = h.getFullYear() - nasc.getFullYear() - (h < new Date(h.getFullYear(), nasc.getMonth(), nasc.getDate()) ? 1 : 0);
  }
  const imcV = imc(b.peso, b.altura);
  const perda = b.peso_habitual !== undefined ? r1(((b.peso_habitual - b.peso) / b.peso_habitual) * 100) : null;
  const meses = b.periodo_perda_meses ?? null;
  const nut = nrsNutricional({ perdaPct: perda, meses, imc: imcV, comprometida: b.condicao_geral_comprometida, ingestaoPct: b.ingestao_pct });
  const pIdade = idade >= 70 ? 1 : 0, total = nut + b.gravidade + pIdade;
  const risco = total >= 3, caq = caquexia(perda, meses, imcV);
  const hoje = hojeDe(ctx), reavaliar = somaDias(hoje, risco || caq ? 15 : 30);
  const code = await contador(db, ctx, 'AN');
  const { rows: [r] } = await db.query(
    `INSERT INTO nutrition_assessments (tenant_id, code, patient_id, appointment_id, nutritionist_id, age, weight_kg, height_cm, usual_weight_kg,
        loss_period_months, intake_pct, general_condition_impaired, symptoms, bmi, weight_loss_pct, nrs_nutritional, nrs_severity, nrs_age, nrs_total,
        at_risk, cachexia, kcal_target, protein_target_g, conduct, reassess_on, assessed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) RETURNING id`,
    [ctx.tenantId, code, patientId, apptId, b.nutricionista_id, idade, b.peso, b.altura, b.peso_habitual ?? null, meses, b.ingestao_pct,
     b.condicao_geral_comprometida, b.sintomas, imcV, perda, nut, b.gravidade, pIdade, total, risco, caq, b.meta_kcal, b.meta_proteina_g, b.conduta,
     reavaliar, ator(ctx)]);
  await audit(db, ctx, { entity: 'nutrition_assessment', entityId: r.id, action: 'avaliacao',
                         diff: { codigo: code, peso: b.peso, imc: imcV, perda_pct: perda, nrs_total: total, em_risco: risco, caquexia: caq } });
  const { rows: [v] } = await db.query(`${AV_SQL} WHERE n.id = $1`, [r.id]);
  return avaliacaoView(v, hoje);
}

// ------------------------------------------------------------------ prescrição dietética
const PD_SQL = `
  SELECT d.*, p.name AS paciente, p.medical_record AS prontuario, pr.name AS prescritor, n.code AS avaliacao, n.kcal_target, n.protein_target_g, n.intake_pct
    FROM diet_prescriptions d JOIN patients p ON p.id = d.patient_id JOIN professionals pr ON pr.id = d.prescriber_id
    JOIN nutrition_assessments n ON n.id = d.assessment_id`;

function dietaView(d: any) {
  const alertas: string[] = [];
  const cobKcal = Math.round((d.kcal_day / d.kcal_target) * 100), cobProt = Math.round((d.protein_g_day / d.protein_target_g) * 100);
  if (d.status === 'ativa') {
    if (cobKcal < 75) alertas.push(`A dieta cobre ${cobKcal}% da meta calórica da avaliação ${d.avaliacao}`);
    if (cobProt < 75) alertas.push(`A dieta cobre ${cobProt}% da meta de proteína da avaliação ${d.avaliacao}`);
    if (d.route === 'oral' && d.intake_pct < 50 && !d.supplement) alertas.push(`Ingestão de ${d.intake_pct}% do habitual e dieta oral sem suplemento`);
  }
  return {
    id: d.id, codigo: d.code, situacao: d.status, paciente: { id: d.patient_id, nome: d.paciente, prontuario: d.prontuario }, avaliacao: d.avaliacao,
    prescritor: d.prescritor, via: d.route, consistencia: d.consistency, restricoes: d.restrictions,
    suplemento: d.supplement ? { nome: d.supplement, ml: d.supplement_ml, vezes_dia: d.supplement_times } : null,
    enteral: d.route === 'enteral' ? { formula: d.formula, volume_ml_dia: d.volume_ml_day, acesso: d.access } : null,
    kcal_dia: d.kcal_day, proteina_g_dia: d.protein_g_day, cobertura: { kcal_pct: cobKcal, proteina_pct: cobProt }, inicio: ymd(d.started_on),
    observacao: d.notes, prescrito: { por: d.prescribed_by, em: d.prescribed_at },
    encerramento: d.ended_at ? { por: d.ended_by, em: d.ended_at, motivo: d.end_reason } : null, alertas,
  };
}

export async function prescreverDieta(db: Db, ctx: Ctx, b: z.infer<typeof dietaSchema>) {
  const { patientId } = await paciente(db, b);
  const { rows: [pr] } = await db.query(`SELECT kind, active FROM professionals WHERE id = $1`, [b.prescritor_id]);
  if (!pr || !pr.active || !['nutricionista', 'medico'].includes(pr.kind))
    throw new AppError(422, 'PRESCRITOR_INVALIDO', 'A prescrição dietética é de um nutricionista ou médico ativo');
  const hoje = hojeDe(ctx), inicio = b.inicio ?? hoje;
  if (inicio < hoje || inicio > somaDias(hoje, 7)) throw new AppError(422, 'INICIO_INVALIDO', 'O início precisa estar entre hoje e 7 dias à frente');
  const { rows: [av] } = await db.query(
    `SELECT id, code FROM nutrition_assessments WHERE patient_id = $1 AND assessed_at > now() - interval '30 days' ORDER BY assessed_at DESC LIMIT 1`, [patientId]);
  if (!av) throw new AppError(422, 'SEM_AVALIACAO_RECENTE', 'A prescrição dietética parte de uma avaliação nutricional dos últimos 30 dias');
  const code = await contador(db, ctx, 'PD');
  const { rows: ant } = await db.query(
    `UPDATE diet_prescriptions SET status = 'substituida', ended_at = now(), ended_by = $2, end_reason = $3
      WHERE patient_id = $1 AND status = 'ativa' RETURNING id, code`, [patientId, ator(ctx), `Substituída por ${code}`]);
  const { rows: [d] } = await db.query(
    `INSERT INTO diet_prescriptions (tenant_id, code, patient_id, assessment_id, prescriber_id, route, consistency, restrictions, supplement, supplement_ml,
        supplement_times, formula, volume_ml_day, access, kcal_day, protein_g_day, notes, started_on, prescribed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
    [ctx.tenantId, code, patientId, av.id, b.prescritor_id, b.via, b.consistencia ?? null, b.restricoes, b.suplemento?.nome ?? null, b.suplemento?.ml ?? null,
     b.suplemento?.vezes_dia ?? null, b.enteral?.formula ?? null, b.enteral?.volume_ml_dia ?? null, b.enteral?.acesso ?? null, b.kcal_dia, b.proteina_g_dia,
     b.observacao ?? null, inicio, ator(ctx)]);
  for (const x of ant)
    await audit(db, ctx, { entity: 'diet_prescription', entityId: x.id, action: 'substituicao', oldStatus: 'ativa', newStatus: 'substituida', reason: `Substituída por ${code}` });
  await audit(db, ctx, { entity: 'diet_prescription', entityId: d.id, action: 'prescricao', newStatus: 'ativa',
                         diff: { codigo: code, avaliacao: av.code, via: b.via, kcal: b.kcal_dia, proteina: b.proteina_g_dia, substitui: ant.map((x: any) => x.code) } });
  const { rows: [v] } = await db.query(`${PD_SQL} WHERE d.id = $1`, [d.id]);
  return { ...dietaView(v), substituiu: ant.map((x: any) => x.code) };
}

export async function suspenderDieta(db: Db, ctx: Ctx, id: string, b: z.infer<typeof suspensaoDietaSchema>) {
  const { rows: [d] } = await db.query(`SELECT * FROM diet_prescriptions WHERE id = $1 FOR UPDATE`, [id]);
  if (!d) throw notFound('Prescrição dietética');
  if (d.status !== 'ativa') throw new AppError(422, 'DIETA_NAO_ATIVA', `A prescrição ${d.code} não está ativa`);
  await db.query(`UPDATE diet_prescriptions SET status = 'suspensa', ended_at = now(), ended_by = $2, end_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'diet_prescription', entityId: id, action: 'suspensao', oldStatus: 'ativa', newStatus: 'suspensa', reason: b.motivo });
  const { rows: [v] } = await db.query(`${PD_SQL} WHERE d.id = $1`, [id]);
  return dietaView(v);
}

// ------------------------------------------------------------------ consultas
export async function historico(db: Db, ctx: Ctx, q: { prontuario: string }) {
  const { patientId } = await paciente(db, { prontuario: q.prontuario });
  const hoje = hojeDe(ctx);
  const { rows: [p] } = await db.query(`SELECT id, name, medical_record FROM patients WHERE id = $1`, [patientId]);
  const [{ rows: avs }, { rows: ds }] = await Promise.all([
    db.query(`${AV_SQL} WHERE n.patient_id = $1 ORDER BY n.assessed_at DESC`, [patientId]),
    db.query(`${PD_SQL} WHERE d.patient_id = $1 ORDER BY d.prescribed_at DESC`, [patientId]),
  ]);
  return {
    paciente: { id: p.id, nome: p.name, prontuario: p.medical_record },
    avaliacoes: avs.map((r: any) => avaliacaoView(r, hoje)),
    prescricoes: ds.map(dietaView),
    peso: avs.map((r: any) => ({ em: r.assessed_at, peso: n(r.weight_kg), imc: n(r.bmi) })).reverse(),
  };
}

export async function painelNutricao(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const [{ rows: ult }, { rows: ds }, { rows: [h] }] = await Promise.all([
    db.query(`SELECT * FROM (SELECT DISTINCT ON (n.patient_id) n.*, p.name AS paciente, p.medical_record AS prontuario, pr.name AS nutricionista, a.protocol AS atendimento
                FROM nutrition_assessments n JOIN patients p ON p.id = n.patient_id JOIN professionals pr ON pr.id = n.nutritionist_id
                LEFT JOIN appointments a ON a.id = n.appointment_id
               ORDER BY n.patient_id, n.assessed_at DESC) x ORDER BY x.at_risk DESC, x.reassess_on LIMIT 300`),
    db.query(`${PD_SQL} WHERE d.status = 'ativa' ORDER BY d.prescribed_at DESC LIMIT 300`),
    db.query(`SELECT count(*)::int AS c FROM nutrition_assessments WHERE (assessed_at AT TIME ZONE $1)::date = $2::date`, [ctx.timezone, hoje]),
  ]);
  const pacientes = ult.map((r: any) => avaliacaoView(r, hoje));
  const dietas = ds.map(dietaView);
  return {
    resumo: {
      avaliacoes_hoje: h.c,
      em_risco: pacientes.filter((x) => x.em_risco).length,
      caquexia: pacientes.filter((x) => x.caquexia).length,
      reavaliacoes_vencidas: pacientes.filter((x) => x.reavaliacao_vencida).length,
      dietas_ativas: dietas.length,
      com_suplemento: dietas.filter((x) => x.suplemento).length,
      enterais: dietas.filter((x) => x.via === 'enteral').length,
      em_risco_sem_dieta: pacientes.filter((x) => x.em_risco && !dietas.some((d) => d.paciente.id === x.paciente.id)).length,
    },
    pacientes: pacientes.map((x) => ({ ...x, dieta: dietas.find((d) => d.paciente.id === x.paciente.id)?.codigo ?? null })),
    dietas,
  };
}

/** Última avaliação nutricional dos últimos 60 dias (alerta na prescrição de quimioterapia). */
export async function avaliacaoNutricionalRecente(db: Db, patientId: string) {
  const { rows: [r] } = await db.query(
    `SELECT code, assessed_at, weight_kg, nrs_total, at_risk, cachexia FROM nutrition_assessments
      WHERE patient_id = $1 AND assessed_at > now() - interval '60 days' ORDER BY assessed_at DESC LIMIT 1`, [patientId]);
  return r ? { codigo: r.code as string, em: r.assessed_at as Date, peso: Number(r.weight_kg), nrs: r.nrs_total as number, em_risco: r.at_risk as boolean,
               caquexia: r.cachexia as boolean } : null;
}
