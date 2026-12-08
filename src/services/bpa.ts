/**
 * SUS BPA (Boletim de Produção Ambulatorial): produção mensal das consultas e exames REALIZADOS com o SUS como fonte
 * pagadora. Cada procedimento tem código SIGTAP e instrumento de registro:
 *   - BPA-C (consolidado): quantidade por procedimento, CBO do profissional e idade do paciente;
 *   - BPA-I (individualizado): uma linha por atendimento, com CNS do paciente e do profissional;
 *   - APAC: não entra no BPA. A sessão contada numa APAC autorizada vai para a APAC; sem APAC, vira aviso (não faturável).
 * Cadastro incompleto (sem SIGTAP, CBO, CNS ou nascimento) é pendência e impede o fechamento. O fechamento guarda um
 * retrato do que foi apresentado; o que mudar depois aparece como divergência até o admin reabrir e fechar de novo.
 * O arquivo magnético do DATASUS não é gerado aqui: o CSV alimenta o sistema oficial (BPA Magnético/SIA).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { cnsValido } from '../lib/cns.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { celula } from './gestao.js';

const competencia = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'competência no formato AAAA-MM');
const somenteDigitos = (v: string) => v.replace(/\D/g, '');
export const competenciaSchema = z.object({ competencia });
export const exportarBpaSchema = z.object({ competencia, tipo: z.enum(['consolidado', 'individualizado']) });
export const reabrirSchema = z.object({ motivo: z.string().trim().min(3).max(300) });
export const procedimentoSusSchema = z.object({
  sigtap: z.string().transform(somenteDigitos).refine((v) => /^\d{10}$/.test(v), 'código SIGTAP com 10 dígitos').nullable(),
  instrumento: z.enum(['bpa_c', 'bpa_i', 'apac']).nullable(),
  cbo_padrao: z.string().transform(somenteDigitos).refine((v) => /^\d{6}$/.test(v), 'CBO com 6 dígitos').nullable().optional(),
}).refine((b) => (b.sigtap === null) === (b.instrumento === null), 'informe SIGTAP e instrumento juntos (ou limpe os dois)');
export const profissionalSusSchema = z.object({
  cbo: z.string().transform(somenteDigitos).refine((v) => /^\d{6}$/.test(v), 'CBO com 6 dígitos').nullable().optional(),
  cns: z.string().transform(somenteDigitos).refine(cnsValido, 'CNS inválido (15 dígitos)').nullable().optional(),
});

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const fmtSigtap = (c: string) => `${c.slice(0, 2)}.${c.slice(2, 4)}.${c.slice(4, 6)}.${c.slice(6, 9)}-${c.slice(9)}`;
const fmtCns = (c: string | null) => (c ? `${c.slice(0, 3)} ${c.slice(3, 7)} ${c.slice(7, 11)} ${c.slice(11)}` : null);
const INSTRUMENTO = { bpa_c: 'BPA-C', bpa_i: 'BPA-I', apac: 'APAC' } as const;

/** Atendimentos SUS realizados na competência ($1 = AAAA-MM, $2 = fuso), com o que o BPA precisa e se a APAC já os cobre. */
const ATENDIMENTOS = `
  SELECT a.id, a.protocol AS protocolo, to_char(a.start_at AT TIME ZONE $2, 'YYYY-MM-DD') AS data,
         p.id AS paciente_id, p.name AS paciente, p.medical_record AS prontuario, p.cns AS cns_paciente,
         date_part('year', age((a.start_at AT TIME ZONE $2)::date, p.birth_date))::int AS idade,
         pr.id AS procedimento_id, pr.name AS procedimento, pr.sigtap_code AS sigtap, pr.sus_instrument AS instrumento,
         pf.id AS profissional_id, pf.name AS profissional, pf.cns AS cns_profissional, coalesce(pf.cbo, pr.sus_cbo) AS cbo,
         pf.cbo AS cbo_profissional, pr.sus_cbo AS cbo_padrao,
         EXISTS (SELECT 1 FROM apacs x
                  WHERE x.patient_id = a.patient_id AND x.status IN ('autorizada','encerrada')
                    AND (a.start_at AT TIME ZONE $2)::date BETWEEN x.valid_from AND x.valid_until
                    AND CASE WHEN x.radiotherapy_course_id IS NOT NULL THEN a.radiotherapy_course_id = x.radiotherapy_course_id
                             WHEN x.modality = 'quimioterapia' THEN a.type = 'medicacao'
                             ELSE pr.exam_modality = 'radioterapia' END) AS na_apac
    FROM appointments a
    JOIN financial_records f ON f.appointment_id = a.id
    JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'sus'
    JOIN patients p ON p.id = a.patient_id
    JOIN procedures pr ON pr.id = a.procedure_id
    LEFT JOIN professionals pf ON pf.id = a.professional_id
   WHERE a.status = 'realizado'
     AND a.start_at >= (($1 || '-01')::date)::timestamp AT TIME ZONE $2
     AND a.start_at < ((($1 || '-01')::date + interval '1 month')::date)::timestamp AT TIME ZONE $2
   ORDER BY a.start_at`;

type Pendencia = { codigo: string; mensagem: string; protocolo: string; paciente: string; procedimento_id?: string; profissional_id?: string | null; paciente_id?: string };

/** Classifica os atendimentos: linhas de BPA-C/BPA-I, pendências de cadastro e avisos (APAC sem autorização). */
function apurar(rows: any[]) {
  const individualizado: any[] = [], pendencias: Pendencia[] = [], avisos: Pendencia[] = [];
  const consol = new Map<string, any>();
  let naApac = 0;
  for (const r of rows) {
    if (r.na_apac) { naApac++; continue; }
    const base = { protocolo: r.protocolo, paciente: r.paciente };
    const pend = (codigo: string, mensagem: string, extra: Partial<Pendencia> = {}) => pendencias.push({ codigo, mensagem, ...base, ...extra });
    if (!r.sigtap || !r.instrumento) { pend('SEM_SIGTAP', `${r.procedimento}: sem código SIGTAP/instrumento`, { procedimento_id: r.procedimento_id }); continue; }
    if (r.instrumento === 'apac') {
      avisos.push({ codigo: 'SEM_APAC', mensagem: `${r.procedimento} em ${r.data.split('-').reverse().join('/')}: sem APAC autorizada no período (não faturável)`,
                    ...base, paciente_id: r.paciente_id });
      continue;
    }
    const antes = pendencias.length;
    if (r.instrumento === 'bpa_i' && !r.profissional_id) pend('SEM_PROFISSIONAL', `${r.procedimento}: BPA-I exige o profissional que atendeu`);
    else if (!r.cbo) {
      if (r.profissional_id) pend('SEM_CBO', `${r.profissional}: sem CBO`, { profissional_id: r.profissional_id });
      else pend('SEM_CBO', `${r.procedimento}: sem profissional e sem CBO padrão do procedimento`, { procedimento_id: r.procedimento_id });
    }
    if (r.instrumento === 'bpa_c' && r.idade === null) pend('SEM_NASCIMENTO', `${r.paciente}: sem data de nascimento`, { paciente_id: r.paciente_id });
    if (r.instrumento === 'bpa_i') {
      if (!r.cns_paciente) pend('SEM_CNS_PACIENTE', `${r.paciente}: sem CNS`, { paciente_id: r.paciente_id });
      if (r.profissional_id && !r.cns_profissional) pend('SEM_CNS_PROFISSIONAL', `${r.profissional}: sem CNS`, { profissional_id: r.profissional_id });
    }
    if (pendencias.length > antes) continue;
    if (r.instrumento === 'bpa_c') {
      const k = `${r.sigtap}|${r.cbo}|${r.idade}`;
      const c = consol.get(k) ?? { sigtap: r.sigtap, procedimento: r.procedimento, cbo: r.cbo, idade: r.idade, quantidade: 0, protocolos: [] as string[] };
      c.quantidade++; c.protocolos.push(r.protocolo); consol.set(k, c);
    } else {
      individualizado.push({ data: r.data, protocolo: r.protocolo, paciente: r.paciente, prontuario: r.prontuario, cns_paciente: r.cns_paciente,
        idade: r.idade, sigtap: r.sigtap, procedimento: r.procedimento, profissional: r.profissional, cns_profissional: r.cns_profissional,
        cbo: r.cbo, quantidade: 1 });
    }
  }
  const consolidado = [...consol.values()].sort((a, b) => a.sigtap.localeCompare(b.sigtap) || a.cbo.localeCompare(b.cbo) || a.idade - b.idade);
  return { consolidado, individualizado, pendencias, avisos, naApac };
}

const protocolos = (s: { consolidado: any[]; individualizado: any[] }) =>
  new Set([...s.consolidado.flatMap((c) => c.protocolos), ...s.individualizado.map((i) => i.protocolo)]);

async function fechamento(db: Db, comp: string, lock = false) {
  return (await db.query(`SELECT *, to_char(closed_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS fechado_em FROM bpa_closings
                           WHERE competence = $1${lock ? ' FOR UPDATE' : ''}`, [comp])).rows[0] ?? null;
}

export async function producaoBpa(db: Db, ctx: Ctx, comp: string) {
  const vivo = apurar((await db.query(ATENDIMENTOS, [comp, ctx.timezone])).rows);
  const f = await fechamento(db, comp);
  const fechada = f?.status === 'fechada';
  const usado = fechada ? f.snapshot : vivo;
  let divergencias = null;
  if (fechada) {
    const antes = protocolos(f.snapshot), agora = protocolos(vivo);
    divergencias = { novos: [...agora].filter((p) => !antes.has(p)), removidos: [...antes].filter((p) => !agora.has(p)) };
  }
  const qtdC = usado.consolidado.reduce((s: number, c: any) => s + c.quantidade, 0);
  return {
    competencia: comp,
    situacao: fechada ? 'fechada' : f?.status === 'reaberta' ? 'reaberta' : 'aberta',
    fechamento: f ? { por: f.closed_by, em: f.fechado_em, quantidade: f.total_quantity,
                      reaberta: f.reopened_by ? { por: f.reopened_by, motivo: f.reopen_reason } : null } : null,
    resumo: { bpa_c: qtdC, bpa_i: usado.individualizado.length, total: qtdC + usado.individualizado.length,
              na_apac: vivo.naApac, sem_apac: vivo.avisos.length, pendencias: vivo.pendencias.length },
    consolidado: usado.consolidado.map(({ protocolos: _p, ...c }: any) => c),
    individualizado: usado.individualizado,
    pendencias: vivo.pendencias, avisos: vivo.avisos, divergencias,
  };
}

export async function fecharBpa(db: Db, ctx: Ctx, comp: string) {
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  if (comp > hoje.slice(0, 7)) throw new AppError(422, 'COMPETENCIA_FUTURA', 'Só dá para fechar a competência depois que ela começa');
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('bpa:' || $1))`, [comp]);
  const f = await fechamento(db, comp, true);
  if (f?.status === 'fechada') throw new AppError(409, 'BPA_JA_FECHADO', `A competência ${comp} já está fechada`);
  const vivo = apurar((await db.query(ATENDIMENTOS, [comp, ctx.timezone])).rows);
  if (vivo.pendencias.length) throw new AppError(422, 'BPA_COM_PENDENCIAS', `Resolva ${vivo.pendencias.length} pendência(s) de cadastro antes de fechar`);
  const snapshot = { consolidado: vivo.consolidado, individualizado: vivo.individualizado };
  const total = vivo.consolidado.reduce((s, c) => s + c.quantidade, 0) + vivo.individualizado.length;
  const { rows: [r] } = await db.query(
    `INSERT INTO bpa_closings (tenant_id, competence, snapshot, total_quantity, closed_by) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, competence) DO UPDATE SET status = 'fechada', snapshot = EXCLUDED.snapshot, total_quantity = EXCLUDED.total_quantity,
       closed_by = EXCLUDED.closed_by, closed_at = now()
     RETURNING id`, [ctx.tenantId, comp, JSON.stringify(snapshot), total, ator(ctx)]);
  await audit(db, ctx, { entity: 'bpa', entityId: r.id, action: 'fechamento', oldStatus: f?.status ?? 'aberta', newStatus: 'fechada',
                         diff: { competencia: comp, quantidade: total, avisos_sem_apac: vivo.avisos.length } });
  return producaoBpa(db, ctx, comp);
}

export async function reabrirBpa(db: Db, ctx: Ctx, comp: string, b: z.infer<typeof reabrirSchema>) {
  const f = await fechamento(db, comp, true);
  if (f?.status !== 'fechada') throw new AppError(409, 'BPA_NAO_FECHADO', `A competência ${comp} não está fechada`);
  await db.query(`UPDATE bpa_closings SET status = 'reaberta', reopened_by = $2, reopened_at = now(), reopen_reason = $3 WHERE id = $1`,
                 [f.id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'bpa', entityId: f.id, action: 'reabertura', oldStatus: 'fechada', newStatus: 'reaberta', reason: b.motivo,
                         diff: { competencia: comp } });
  return producaoBpa(db, ctx, comp);
}

/** CSV de conferência para digitar/importar no BPA Magnético. Competência aberta sai como prévia. */
export async function exportarBpa(db: Db, ctx: Ctx, q: z.infer<typeof exportarBpaSchema>) {
  const p = await producaoBpa(db, ctx, q.competencia);
  const linhas: string[] = [];
  if (q.tipo === 'consolidado') {
    linhas.push(['competencia', 'procedimento_sigtap', 'procedimento', 'cbo', 'idade', 'quantidade'].join(';'));
    for (const c of p.consolidado) linhas.push([q.competencia, fmtSigtap(c.sigtap), c.procedimento, c.cbo, c.idade, c.quantidade].map(celula).join(';'));
  } else {
    linhas.push(['competencia', 'data_atendimento', 'protocolo', 'paciente', 'prontuario', 'cns_paciente', 'idade', 'procedimento_sigtap',
                 'procedimento', 'quantidade', 'profissional', 'cns_profissional', 'cbo'].join(';'));
    for (const i of p.individualizado) linhas.push([q.competencia, i.data, i.protocolo, i.paciente, i.prontuario, fmtCns(i.cns_paciente), i.idade,
      fmtSigtap(i.sigtap), i.procedimento, i.quantidade, i.profissional, fmtCns(i.cns_profissional), i.cbo].map(celula).join(';'));
  }
  const previa = p.situacao !== 'fechada';
  await audit(db, ctx, { entity: 'relatorio', entityId: 'bpa', action: 'exportacao', diff: { competencia: q.competencia, tipo: q.tipo, previa, linhas: linhas.length - 1 } });
  return { nome: `ligasystem-bpa-${q.tipo === 'consolidado' ? 'c' : 'i'}-${q.competencia}${previa ? '-previa' : ''}.csv`,
           csv: '﻿' + linhas.join('\r\n') + '\r\n', linhas: linhas.length - 1 };
}

/** Cadastro SUS: procedimentos (SIGTAP e instrumento) e profissionais (CBO e CNS). */
export async function cadastroSus(db: Db) {
  const procedimentos = (await db.query(
    `SELECT id, code AS codigo, name AS nome, appointment_type AS tipo, sigtap_code AS sigtap, sus_instrument AS instrumento, sus_cbo AS cbo_padrao
       FROM procedures WHERE active ORDER BY appointment_type, name`)).rows
    .map((p: any) => ({ ...p, sigtap_formatado: p.sigtap ? fmtSigtap(p.sigtap) : null, instrumento_nome: p.instrumento ? INSTRUMENTO[p.instrumento as keyof typeof INSTRUMENTO] : null }));
  const profissionais = (await db.query(
    `SELECT id, name AS nome, kind AS categoria, council AS conselho, cbo, cns FROM professionals WHERE active ORDER BY name`)).rows;
  return { procedimentos, profissionais };
}

export async function atualizarProcedimentoSus(db: Db, ctx: Ctx, id: string, b: z.infer<typeof procedimentoSusSchema>) {
  const { rows: [old] } = await db.query(`SELECT sigtap_code, sus_instrument, sus_cbo FROM procedures WHERE id = $1 FOR UPDATE`, [id]);
  if (!old) throw notFound('Procedimento');
  const cbo = b.cbo_padrao === undefined ? old.sus_cbo : b.cbo_padrao;
  await db.query(`UPDATE procedures SET sigtap_code = $2, sus_instrument = $3, sus_cbo = $4 WHERE id = $1`, [id, b.sigtap, b.instrumento, cbo]);
  await audit(db, ctx, { entity: 'procedure', entityId: id, action: 'cadastro_sus',
                         diff: { antes: { sigtap: old.sigtap_code, instrumento: old.sus_instrument, cbo_padrao: old.sus_cbo }, depois: { ...b, cbo_padrao: cbo } } });
  return (await cadastroSus(db)).procedimentos.find((p: any) => p.id === id);
}

export async function atualizarProfissionalSus(db: Db, ctx: Ctx, id: string, b: z.infer<typeof profissionalSusSchema>) {
  const { rows: [old] } = await db.query(`SELECT cbo, cns FROM professionals WHERE id = $1 FOR UPDATE`, [id]);
  if (!old) throw notFound('Profissional');
  const novo = { cbo: b.cbo === undefined ? old.cbo : b.cbo, cns: b.cns === undefined ? old.cns : b.cns };
  await db.query(`UPDATE professionals SET cbo = $2, cns = $3 WHERE id = $1`, [id, novo.cbo, novo.cns]);
  await audit(db, ctx, { entity: 'professional', entityId: id, action: 'cadastro_sus', diff: { antes: old, depois: novo } });
  return (await cadastroSus(db)).profissionais.find((p: any) => p.id === id);
}

export const pacienteSusSchema = z.object({ cns: z.string().transform(somenteDigitos).refine(cnsValido, 'CNS inválido (15 dígitos)') });

/** O faturamento completa só o CNS do paciente (o restante do cadastro é da recepção). */
export async function atualizarPacienteSus(db: Db, ctx: Ctx, id: string, b: z.infer<typeof pacienteSusSchema>) {
  const { rows: [old] } = await db.query(`SELECT cns FROM patients WHERE id = $1 FOR UPDATE`, [id]);
  if (!old) throw notFound('Paciente');
  await db.query(`UPDATE patients SET cns = $2 WHERE id = $1`, [id, b.cns]);
  await audit(db, ctx, { entity: 'patient', entityId: id, action: 'cadastro_sus', diff: { cns: { de: old.cns, para: b.cns } } });
  return { id, cns: b.cns };
}
