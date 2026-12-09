/**
 * SUS APAC em oncologia (quimioterapia e radioterapia): controle de solicitação, autorização, produção por competência
 * e encerramento. Regras: procedimento SIGTAP do grupo 03.04 (tratamento em oncologia), CID C ou D, paciente com CNS,
 * validade de 1 a 3 competências a partir da autorização. A 1ª competência é APAC inicial; as seguintes, continuidade.
 * A produção é contada das sessões REALIZADAS dentro da validade. O CSV por competência alimenta o sistema oficial
 * (SIA/APAC): o arquivo magnético do DATASUS não é gerado aqui.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { cnsValido } from '../lib/cns.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { celula } from './gestao.js';
import { resolvePatient } from './patients.js';
import { patientRefSchema } from './appointments.js';

const competencia = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'competência no formato AAAA-MM');
const somenteDigitos = (v: string) => v.replace(/\D/g, '');
const cns = z.string().transform(somenteDigitos).refine(cnsValido, 'CNS inválido (15 dígitos do Cartão Nacional de Saúde)');

export const FINALIDADES = ['curativa', 'paliativa', 'adjuvante', 'neoadjuvante', 'controle_tumoral'] as const;
export const solicitarSchema = z.object({
  paciente: patientRefSchema,
  cns_paciente: cns.optional(),                                    // grava no cadastro se ainda não houver
  modalidade: z.enum(['quimioterapia', 'radioterapia']),
  procedimento_sigtap: z.string().transform(somenteDigitos)
    .refine((v) => /^0304\d{6}$/.test(v), 'procedimento SIGTAP do grupo 03.04 (tratamento em oncologia), 10 dígitos'),
  procedimento_nome: z.string().trim().min(3).max(200),
  cid: z.string().trim().toUpperCase().regex(/^[CD]\d{2}(\.?\d)?$/, 'CID-10 de neoplasia (C00–D48)'),
  data_diagnostico: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  estadiamento: z.string().trim().max(40).optional(),
  finalidade: z.enum(FINALIDADES),
  profissional_id: z.string().uuid().optional(),
  plano_radioterapia_id: z.string().uuid().optional(),
  observacoes: z.string().max(500).optional(),
});
export const autorizarSchema = z.object({
  numero: z.string().transform(somenteDigitos).refine((v) => /^\d{13}$/.test(v), 'número da APAC com 13 dígitos'),
  competencia_inicial: competencia,
  meses: z.number().int().min(1).max(3).default(3),
});
export const negarSchema = z.object({ motivo: z.string().trim().min(3).max(300) });
export const encerrarSchema = z.object({
  motivo: z.enum(['termino_tratamento', 'alta', 'obito', 'transferencia', 'abandono', 'mudanca_procedimento']),
  observacao: z.string().trim().max(300).optional(),
});
export const listaApacSchema = z.object({ situacao: z.enum(['abertas', 'solicitada', 'autorizada', 'negada', 'encerrada', 'todas']).default('abertas') });
export const exportarSchema = z.object({ competencia });

const ultimoDia = (comp: string, meses: number) => {
  const [a, m] = comp.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1 + meses, 0)).toISOString().slice(0, 10);
};
const competencias = (de: string, ate: string) => {
  const out: string[] = []; let [a, m] = de.slice(0, 7).split('-').map(Number);
  const [af, mf] = ate.slice(0, 7).split('-').map(Number);
  while (a < af || (a === af && m <= mf)) { out.push(`${a}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; a++; } }
  return out;
};
/** Formatos de exibição oficiais: o Excel os mantém como texto (não corta o zero nem usa notação científica). */
const fmtSigtap = (c: string) => `${c.slice(0, 2)}.${c.slice(2, 4)}.${c.slice(4, 6)}.${c.slice(6, 9)}-${c.slice(9)}`;
const fmtCns = (c: string | null) => (c ? `${c.slice(0, 3)} ${c.slice(3, 7)} ${c.slice(7, 11)} ${c.slice(11)}` : null);
const iso = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : (d as string | null));

/** Sessões realizadas que contam para a APAC: as do plano de radioterapia ligado, ou as da modalidade do paciente. */
const SESSOES = `
  SELECT x.id AS apac_id, a.id, a.protocol AS protocolo, a.start_at, to_char(a.start_at AT TIME ZONE $2, 'YYYY-MM') AS competencia
    FROM appointments a JOIN procedures pr ON pr.id = a.procedure_id, apacs x
   WHERE x.id = ANY($1::uuid[]) AND a.patient_id = x.patient_id AND a.status = 'realizado'
     AND (a.start_at AT TIME ZONE $2)::date BETWEEN x.valid_from AND x.valid_until
     AND CASE WHEN x.radiotherapy_course_id IS NOT NULL THEN a.radiotherapy_course_id = x.radiotherapy_course_id
              WHEN x.modality = 'quimioterapia' THEN a.type = 'medicacao'
              ELSE pr.exam_modality = 'radioterapia' END
   ORDER BY a.start_at`;

const BASE = `
  SELECT x.*, p.name AS paciente, p.medical_record AS prontuario, p.cns AS cns_paciente, p.birth_date,
         pf.name AS profissional, pf.cns AS cns_profissional, pf.council AS conselho
    FROM apacs x JOIN patients p ON p.id = x.patient_id LEFT JOIN professionals pf ON pf.id = x.requesting_professional_id`;

/** Sessões realizadas de várias APACs numa consulta só. */
async function sessoesDe(db: Db, ctx: Ctx, ids: string[]) {
  return ids.length ? (await db.query(SESSOES, [ids, ctx.timezone])).rows : [];
}

async function visao(db: Db, ctx: Ctx, x: any, prontas?: any[]) {
  const sessoes = !x.valid_from ? [] : prontas ? prontas.filter((s) => s.apac_id === x.id) : await sessoesDe(db, ctx, [x.id]);
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  const comps = x.valid_from ? competencias(iso(x.valid_from)!, iso(x.valid_until)!) : [];
  const alertas: string[] = [];
  if (x.status === 'solicitada' && (Date.now() - new Date(x.created_at).getTime()) / 86_400_000 > 7)
    alertas.push('Aguardando autorização do gestor há mais de 7 dias');
  if (x.status === 'autorizada') {
    const dias = Math.round((Date.parse(iso(x.valid_until)! + 'T12:00:00Z') - Date.parse(hoje + 'T12:00:00Z')) / 86_400_000);
    if (dias < 0) alertas.push('Validade vencida: encerre a APAC ou solicite a continuidade do tratamento');
    else if (dias <= 15) alertas.push(`Vence em ${dias} dia(s): providencie a nova APAC se o tratamento continua`);
  }
  return {
    id: x.id, numero: x.number, situacao: x.status, modalidade: x.modality,
    paciente: { id: x.patient_id, nome: x.paciente, prontuario: x.prontuario, cns: x.cns_paciente, nascimento: iso(x.birth_date) },
    procedimento: { sigtap: x.procedure_code, nome: x.procedure_name }, cid: x.cid, data_diagnostico: iso(x.diagnosis_date),
    estadiamento: x.stage, finalidade: x.purpose,
    profissional: x.profissional ? { nome: x.profissional, cns: x.cns_profissional, conselho: x.conselho } : null,
    plano_radioterapia_id: x.radiotherapy_course_id,
    validade: x.valid_from ? { de: iso(x.valid_from), ate: iso(x.valid_until) } : null,
    competencias: comps.map((c, i) => ({ competencia: c, tipo: i === 0 ? 'inicial' : 'continuidade',
                                         sessoes: sessoes.filter((s: any) => s.competencia === c).length })),
    sessoes_realizadas: sessoes.length, alertas,
    motivo: x.decision_reason, observacoes: x.notes, criado_por: x.created_by, criado_em: x.created_at,
    decidido_por: x.decided_by, decidido_em: x.decided_at,
    _sessoes: sessoes,
  };
}

export async function obterApac(db: Db, ctx: Ctx, id: string) {
  const { rows: [x] } = await db.query(`${BASE} WHERE x.id = $1`, [id]);
  if (!x) throw notFound('APAC');
  const v = await visao(db, ctx, x);
  const { _sessoes, ...rest } = v;
  return { ...rest, sessoes: _sessoes };
}

export async function listarApacs(db: Db, ctx: Ctx, q: z.infer<typeof listaApacSchema>) {
  const filtro = q.situacao === 'todas' ? 'true' : q.situacao === 'abertas' ? `x.status IN ('solicitada','autorizada')` : 'x.status = $1';
  const { rows } = await db.query(`${BASE} WHERE ${filtro} ORDER BY x.created_at DESC LIMIT 300`,
                                  ['todas', 'abertas'].includes(q.situacao) ? [] : [q.situacao]);
  const todas = await sessoesDe(db, ctx, rows.filter((x: any) => x.valid_from).map((x: any) => x.id));
  const apacs = [];
  for (const x of rows) { const { _sessoes, ...v } = await visao(db, ctx, x, todas); apacs.push(v); }
  return { apacs };
}

export async function solicitarApac(db: Db, ctx: Ctx, b: z.infer<typeof solicitarSchema>) {
  const patient = await resolvePatient(db, ctx, b.paciente);
  const cnsAtual = patient.cns ?? null;
  if (!cnsAtual && !b.cns_paciente) throw new AppError(422, 'CNS_OBRIGATORIO', 'Informe o Cartão Nacional de Saúde (CNS) do paciente');
  if (b.cns_paciente && cnsAtual && cnsAtual !== b.cns_paciente)
    throw new AppError(409, 'CNS_DIVERGENTE', 'O CNS informado é diferente do cadastro do paciente: corrija o cadastro primeiro');
  if (b.cns_paciente && !cnsAtual) {
    await db.query(`UPDATE patients SET cns = $2 WHERE id = $1`, [patient.id, b.cns_paciente]);
    await audit(db, ctx, { entity: 'patient', entityId: patient.id, action: 'cns', diff: { cns: 'informado na APAC' } });
  }
  if (b.plano_radioterapia_id) {
    if (b.modalidade !== 'radioterapia') throw new AppError(422, 'PLANO_INVALIDO', 'Plano de radioterapia só em APAC de radioterapia');
    const ok = (await db.query(`SELECT 1 FROM radiotherapy_courses WHERE id = $1 AND patient_id = $2`, [b.plano_radioterapia_id, patient.id])).rowCount;
    if (!ok) throw new AppError(422, 'PLANO_INVALIDO', 'Plano de radioterapia não encontrado para este paciente');
  }
  if (b.profissional_id && !(await db.query(`SELECT 1 FROM professionals WHERE id = $1`, [b.profissional_id])).rowCount) throw notFound('Profissional');
  const dup = (await db.query(
    `SELECT number, status FROM apacs WHERE patient_id = $1 AND procedure_code = $2 AND status IN ('solicitada','autorizada')
        AND (valid_until IS NULL OR valid_until >= (now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date) LIMIT 1`, [patient.id, b.procedimento_sigtap])).rows[0];
  if (dup) throw new AppError(409, 'APAC_DUPLICADA', `O paciente já tem APAC ${dup.status} vigente para este procedimento${dup.number ? ` (${dup.number})` : ''}`);

  const { rows: [x] } = await db.query(
    `INSERT INTO apacs (tenant_id, patient_id, modality, procedure_code, procedure_name, cid, diagnosis_date, stage, purpose,
        requesting_professional_id, radiotherapy_course_id, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [ctx.tenantId, patient.id, b.modalidade, b.procedimento_sigtap, b.procedimento_nome, b.cid.replace(/^([CD]\d{2})(\d)$/, '$1.$2'),
     b.data_diagnostico ?? null, b.estadiamento ?? null, b.finalidade, b.profissional_id ?? null, b.plano_radioterapia_id ?? null,
     b.observacoes ?? null, `${ctx.actorName} (${ctx.role})`]);
  await audit(db, ctx, { entity: 'apac', entityId: x.id, action: 'solicitacao', newStatus: 'solicitada',
                         diff: { modalidade: b.modalidade, sigtap: b.procedimento_sigtap, cid: b.cid } });
  return obterApac(db, ctx, x.id);
}

async function travar(db: Db, id: string, esperado: string[]) {
  const { rows: [x] } = await db.query(`SELECT id, status FROM apacs WHERE id = $1 FOR UPDATE`, [id]);
  if (!x) throw notFound('APAC');
  if (!esperado.includes(x.status)) throw new AppError(409, 'TRANSICAO_INVALIDA', `A APAC está "${x.status}"`);
  return x;
}

export async function autorizarApac(db: Db, ctx: Ctx, id: string, b: z.infer<typeof autorizarSchema>) {
  await travar(db, id, ['solicitada']);
  if ((await db.query(`SELECT 1 FROM apacs WHERE number = $1 AND id <> $2`, [b.numero, id])).rowCount)
    throw new AppError(409, 'NUMERO_DUPLICADO', 'Este número de APAC já está em outra autorização');
  const de = `${b.competencia_inicial}-01`, ate = ultimoDia(b.competencia_inicial, b.meses);
  await db.query(`UPDATE apacs SET status = 'autorizada', number = $2, valid_from = $3, valid_until = $4, decided_by = $5, decided_at = now()
                   WHERE id = $1`, [id, b.numero, de, ate, `${ctx.actorName} (${ctx.role})`]);
  await audit(db, ctx, { entity: 'apac', entityId: id, action: 'autorizacao', oldStatus: 'solicitada', newStatus: 'autorizada',
                         diff: { numero: b.numero, validade: { de, ate } } });
  return obterApac(db, ctx, id);
}

export async function negarApac(db: Db, ctx: Ctx, id: string, b: z.infer<typeof negarSchema>) {
  await travar(db, id, ['solicitada']);
  await db.query(`UPDATE apacs SET status = 'negada', decision_reason = $2, decided_by = $3, decided_at = now() WHERE id = $1`,
                 [id, b.motivo, `${ctx.actorName} (${ctx.role})`]);
  await audit(db, ctx, { entity: 'apac', entityId: id, action: 'negativa', oldStatus: 'solicitada', newStatus: 'negada', reason: b.motivo });
  return obterApac(db, ctx, id);
}

export async function encerrarApac(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarSchema>) {
  await travar(db, id, ['autorizada']);
  const motivo = b.observacao ? `${b.motivo}: ${b.observacao}` : b.motivo;
  await db.query(`UPDATE apacs SET status = 'encerrada', decision_reason = $2, decided_by = $3, decided_at = now() WHERE id = $1`,
                 [id, motivo, `${ctx.actorName} (${ctx.role})`]);
  await audit(db, ctx, { entity: 'apac', entityId: id, action: 'encerramento', oldStatus: 'autorizada', newStatus: 'encerrada', reason: motivo });
  return obterApac(db, ctx, id);
}

/** Produção da competência: uma linha por APAC autorizada/encerrada com validade na competência (inclui as com 0 sessões). */
export async function exportarCompetencia(db: Db, ctx: Ctx, q: z.infer<typeof exportarSchema>) {
  const de = `${q.competencia}-01`, ate = ultimoDia(q.competencia, 1);
  const { rows } = await db.query(`${BASE} WHERE x.status IN ('autorizada','encerrada') AND x.valid_from <= $2 AND x.valid_until >= $1
                                   ORDER BY x.number`, [de, ate]);
  const cols = ['competencia', 'numero_apac', 'tipo_apac', 'paciente', 'prontuario', 'cns_paciente', 'nascimento', 'cid',
                'procedimento_sigtap', 'procedimento', 'quantidade', 'finalidade', 'estadiamento', 'validade_inicio', 'validade_fim',
                'profissional_solicitante', 'cns_profissional', 'situacao'];
  const linhas = [cols.join(';')];
  for (const x of rows) {
    const v = await visao(db, ctx, x);
    const c = v.competencias.find((k) => k.competencia === q.competencia)!;
    const reg: Record<string, unknown> = {
      competencia: q.competencia, numero_apac: v.numero, tipo_apac: c.tipo === 'inicial' ? '1-inicial' : '2-continuidade',
      paciente: v.paciente.nome, prontuario: v.paciente.prontuario, cns_paciente: fmtCns(v.paciente.cns), nascimento: v.paciente.nascimento,
      cid: v.cid, procedimento_sigtap: fmtSigtap(v.procedimento.sigtap), procedimento: v.procedimento.nome, quantidade: c.sessoes,
      finalidade: v.finalidade, estadiamento: v.estadiamento, validade_inicio: v.validade?.de, validade_fim: v.validade?.ate,
      profissional_solicitante: v.profissional?.nome, cns_profissional: fmtCns(v.profissional?.cns ?? null), situacao: v.situacao,
    };
    linhas.push(cols.map((k) => celula(reg[k])).join(';'));
  }
  await audit(db, ctx, { entity: 'relatorio', entityId: 'apac', action: 'exportacao', diff: { competencia: q.competencia, linhas: rows.length } });
  return { nome: `ligasystem-apac-${q.competencia}.csv`, csv: '﻿' + linhas.join('\r\n') + '\r\n', linhas: rows.length };
}
