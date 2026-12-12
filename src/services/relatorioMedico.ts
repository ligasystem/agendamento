/**
 * Relatório médico (ADR-103): relatório impresso a partir de um atendimento, em nome do médico do atendimento (nome e
 * conselho congelados), que assina à mão, para uma finalidade: perícia médica (INSS), escola, trabalho ou outra (com o
 * destinatário). Traz o quadro clínico, o tratamento (opcional) e a conclusão; o CID só com a autorização expressa do
 * paciente (Res. CFM 1.658/2002, art. 5º), como no atestado. Emite-se até 30 dias depois do atendimento.
 *  - um relatório válido por atendimento e finalidade: para mudar, cancela (com motivo) e emite outro;
 *  - texto congelado (hash e gatilho), código de verificação em /verificar com a finalidade, o destinatário e o médico,
 *    sem o texto e sem o CID (sigilo); o paciente vê e imprime os seus no portal.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { ATIVOS, ESTILO_IMPRESSO, MEDICOS, abreviar, codigoVerificacao, diaIso, formatarVerificacao, somaDias } from './atestados.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
/** O relatório descreve o atendimento: emite-se até 30 dias depois (a perícia costuma pedir com antecedência). */
export const PRAZO_EMISSAO_DIAS = 30;
export const FINALIDADES = ['pericia', 'escola', 'trabalho', 'outro'] as const;
export const FINALIDADE_NOME: Record<(typeof FINALIDADES)[number], string> = {
  pericia: 'Perícia médica (INSS)', escola: 'Escola', trabalho: 'Trabalho', outro: 'Outra finalidade',
};
const PARA: Record<(typeof FINALIDADES)[number], string> = {
  pericia: 'para fins de perícia médica', escola: 'para apresentação à escola', trabalho: 'para apresentação ao trabalho', outro: 'para apresentação',
};

export const emitirSchema = z.object({
  protocolo: z.string().trim().min(3).max(40),
  finalidade: z.enum(FINALIDADES),
  destinatario: z.string().trim().min(2).max(120).optional(),
  quadro_clinico: z.string().trim().min(20).max(3000),
  tratamento: z.string().trim().min(5).max(1500).optional(),
  conclusao: z.string().trim().min(10).max(1500),
  cid: z.string().trim().toUpperCase().regex(/^[A-Z]\d{2}(\.\d{1,2})?$/, 'CID-10 no formato A00 ou A00.0').optional(),
  cid_autorizado: z.boolean().default(false),
}).strict();
export const listaSchema = z.object({
  situacao: z.enum(['valido', 'cancelado']).optional(),
  finalidade: z.enum(FINALIDADES).optional(),
  busca: z.string().trim().max(40).optional(),
});
export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

const isoBR = (d: string) => d.split('-').reverse().join('/');

// ---------------------------------------------------------------- consultar

const SQL = `SELECT r.*, p.name AS paciente, p.medical_record, p.birth_date, o.protocol AS origem_protocolo, o.start_at AS origem_inicio
               FROM medical_reports r JOIN patients p ON p.id = r.patient_id JOIN appointments o ON o.id = r.appointment_id`;

const view = (r: any, tz: string) => ({
  id: r.id as string, codigo: r.code as string, situacao: (r.cancelled_at ? 'cancelado' : 'valido') as 'valido' | 'cancelado',
  finalidade: r.purpose as (typeof FINALIDADES)[number], destinatario: r.recipient as string | null,
  paciente: { nome: r.paciente as string, prontuario: r.medical_record as string, nascimento: r.birth_date as string | null },
  origem: { protocolo: r.origem_protocolo as string, data: diaIso(r.origem_inicio, tz) },
  medico: { nome: r.professional_name as string, conselho: r.professional_council as string },
  quadro_clinico: r.clinical_summary as string, tratamento: r.treatment as string | null, conclusao: r.conclusion as string,
  cid: r.cid as string | null, texto: r.content as string,
  hash: r.content_sha256 as string, verificacao: formatarVerificacao(r.verification_code),
  emitido_por: r.issued_by as string, emitido_em: r.issued_at as Date,
  cancelamento: r.cancelled_at ? { em: r.cancelled_at as Date, por: r.cancelled_by as string, motivo: r.cancel_reason as string } : null,
});
export type RelatorioMedico = ReturnType<typeof view>;

export async function ver(db: Db, ctx: { timezone: string }, id: string) {
  const { rows: [r] } = await db.query(`${SQL} WHERE r.id = $1`, [id]);
  if (!r) throw notFound('Relatório médico');
  return view(r, ctx.timezone);
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(
    `${SQL} WHERE ($1::text IS NULL OR upper(p.medical_record) = upper($1) OR upper(o.protocol) = upper($1) OR upper(r.code) = upper($1))
        AND ($2::text IS NULL OR r.purpose = $2)
        AND ($3::text IS NULL OR ($3 = 'cancelado') = (r.cancelled_at IS NOT NULL))
      ORDER BY r.issued_at DESC LIMIT 200`, [q.busca || null, q.finalidade ?? null, q.situacao ?? null]);
  return { relatorios: rows.map((r) => view(r, ctx.timezone)) };
}

// ---------------------------------------------------------------- emitir e cancelar

export async function emitir(db: Db, ctx: Ctx, b: z.infer<typeof emitirSchema>) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.status, a.start_at, a.patient_id, p.name AS paciente,
            pf.id AS prof_id, pf.name AS prof_nome, pf.kind AS prof_tipo, pf.council AS prof_conselho
       FROM appointments a JOIN patients p ON p.id = a.patient_id LEFT JOIN professionals pf ON pf.id = a.professional_id
      WHERE a.protocol = $1`, [b.protocolo]);
  if (!a) throw notFound('Atendimento');
  if (!ATIVOS.includes(a.status)) throw new AppError(422, 'ATENDIMENTO_NAO_REALIZADO', 'O relatório médico se emite a partir de um atendimento em andamento ou realizado');
  if (!a.prof_id || !MEDICOS.includes(a.prof_tipo)) throw new AppError(422, 'SEM_MEDICO', 'O atendimento não tem médico: o relatório sai em nome do médico do atendimento');
  if (!a.prof_conselho) throw new AppError(422, 'SEM_CONSELHO', `Cadastre o CRM de ${a.prof_nome} (Cadastro → Profissionais) antes de emitir o relatório`);
  const tz = ctx.timezone, dia = diaIso(a.start_at, tz), hoje = diaIso(new Date(), tz);
  if (hoje > somaDias(dia, PRAZO_EMISSAO_DIAS))
    throw new AppError(422, 'FORA_DO_PRAZO', `O relatório se emite até ${PRAZO_EMISSAO_DIAS} dias depois do atendimento. Para um relatório novo, use um atendimento recente`);
  if (b.finalidade === 'outro' && !b.destinatario) throw new AppError(422, 'SEM_DESTINATARIO', 'Para outra finalidade, diga a quem o relatório se destina');
  if (b.cid && !b.cid_autorizado)
    throw new AppError(422, 'CID_SEM_AUTORIZACAO', 'O CID só vai no relatório com a autorização expressa do paciente (marque a autorização)');

  const para = b.finalidade === 'outro' ? `${PARA.outro} a ${b.destinatario}` : `${PARA[b.finalidade]}${b.destinatario ? ` (${b.destinatario})` : ''}`;
  const texto = `Declaro, ${para}, que ${a.paciente} foi atendido(a) por mim neste hospital em ${isoBR(dia)}.`
    + `\n\nQuadro clínico: ${b.quadro_clinico}`
    + `${b.tratamento ? `\n\nTratamento: ${b.tratamento}` : ''}`
    + `\n\nConclusão: ${b.conclusao}`
    + `${b.cid ? `\n\nCID-10 ${b.cid} (informado com a autorização do paciente).` : ''}`;

  const ano = hoje.slice(0, 4);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('relatorio_medico:codigo:' || $1))`, [ctx.tenantId]);
  const { rows: [n] } = await db.query(`SELECT count(*)::int + 1 AS n FROM medical_reports WHERE code LIKE $1`, [`REL-${ano}-%`]);
  const code = `REL-${ano}-${String(n.n).padStart(6, '0')}`;
  const hash = sha(JSON.stringify({ code, hospital: ctx.tenantName, medico: [a.prof_nome, a.prof_conselho], paciente: a.patient_id, finalidade: b.finalidade,
                                    destinatario: b.destinatario ?? null, texto }));
  let r: any;
  try {
    ({ rows: [r] } = await db.query(
      `INSERT INTO medical_reports (tenant_id, code, patient_id, appointment_id, professional_id, professional_name, professional_council, purpose, recipient,
          clinical_summary, treatment, conclusion, cid, cid_authorized, content, content_sha256, verification_code, issued_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [ctx.tenantId, code, a.patient_id, a.id, a.prof_id, a.prof_nome, a.prof_conselho, b.finalidade, b.destinatario ?? null,
       b.quadro_clinico, b.tratamento ?? null, b.conclusao, b.cid ?? null, !!b.cid && b.cid_autorizado, texto, hash, codigoVerificacao(), ator(ctx)]));
  } catch (e: any) {
    if (e?.code === '23505' && String(e.constraint).includes('um_ativo'))
      throw new AppError(409, 'JA_EMITIDO', 'Este atendimento já tem um relatório para essa finalidade. Para mudar, cancele o atual e emita outro');
    throw e;
  }
  await audit(db, ctx, { entity: 'medical_report', entityId: r.id, action: 'emissao',
    diff: { codigo: code, protocolo: a.protocol, finalidade: b.finalidade, com_cid: !!b.cid } });
  return ver(db, ctx, r.id);
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const { rows: [d] } = await db.query(`SELECT cancelled_at FROM medical_reports WHERE id = $1 FOR UPDATE`, [id]);
  if (!d) throw notFound('Relatório médico');
  if (d.cancelled_at) throw new AppError(409, 'JA_CANCELADO', 'O relatório já foi cancelado');
  await db.query(`UPDATE medical_reports SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'medical_report', entityId: id, action: 'cancelamento', oldStatus: 'valido', newStatus: 'cancelado', reason: b.motivo });
  return ver(db, ctx, id);
}

/** Do paciente (portal): os não cancelados dos últimos 12 meses. */
export async function doPaciente(db: Db, ctx: { timezone: string }, patientId: string) {
  const { rows } = await db.query(`${SQL} WHERE r.patient_id = $1 AND r.cancelled_at IS NULL AND r.issued_at > now() - interval '12 months'
                                    ORDER BY r.issued_at DESC LIMIT 30`, [patientId]);
  return rows.map((r) => view(r, ctx.timezone));
}

// ---------------------------------------------------------------- impressão

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const diaBR = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });

export function corpoImpresso(r: RelatorioMedico, hospital: string, tz: string, url: string) {
  return `<div class="doc">${r.cancelamento ? `<div class="card erro">Relatório CANCELADO em ${esc(diaBR(r.cancelamento.em, tz))}: ${esc(r.cancelamento.motivo)}</div>` : ''}
<p class="muted">${esc(hospital)}</p><h1>Relatório médico</h1>
<p class="muted small">Paciente: ${esc(r.paciente.nome)}${r.paciente.nascimento ? ` · nascimento ${esc(isoBR(String(r.paciente.nascimento).slice(0, 10)))}` : ''} · prontuário ${esc(r.paciente.prontuario)}</p>
<p class="texto">${esc(r.texto).replace(/\n/g, '<br>')}</p>
<p>${esc(diaBR(r.emitido_em, tz))}.</p>
<div class="assinatura"><div class="linha-ass"></div>${esc(r.medico.nome)}<br>${esc(r.medico.conselho)}<div class="muted">assinatura e carimbo</div></div>
<p class="muted small">Relatório ${esc(r.codigo)} · código de verificação <b>${esc(r.verificacao)}</b> · confira em ${esc(url)}</p></div>`;
}

export function paginaImpressa(r: RelatorioMedico, hospital: string, tz: string, url: string, topo = '') {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Relatório médico ${esc(r.codigo)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;padding:20px 16px 48px;color:#1f2933;background:#f7f9fa;line-height:1.5}
.muted{color:#5f6b76}.card{border:1px solid #f3b2b2;background:#fdecec;border-radius:12px;padding:10px 14px;margin:10px 0}${ESTILO_IMPRESSO}</style></head>
<body>${topo}${corpoImpresso(r, hospital, tz, url)}<p class="muted small naoimprime">Imprima pelo navegador (Ctrl+P). Hash do conteúdo: ${esc(r.hash)}</p></body></html>`;
}

// ---------------------------------------------------------------- conferência pública

export async function localizar(db: Db, codigo: string) {
  const c = codigo.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-HJ-NP-Z2-9]{10}$/.test(c)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM medical_report_lookup($1)`, [c]);
  return (r ?? null) as { medical_report_id: string; tenant_id: string } | null;
}
/** A perícia, a escola ou a empresa confere que o relatório existe, a finalidade e o médico; sem o texto e sem o CID. */
export async function conferencia(db: Db, id: string, tenantId: string) {
  const { rows: [t] } = await db.query(`SELECT name, timezone FROM tenants WHERE id = $1`, [tenantId]);
  const r = await ver(db, { timezone: t.timezone }, id);
  return { hospital: t.name as string, tz: t.timezone as string, codigo: r.codigo, cancelado_em: r.cancelamento?.em ?? null,
           finalidade: FINALIDADE_NOME[r.finalidade], destinatario: r.destinatario, atendido_em: r.origem.data,
           paciente: abreviar(r.paciente.nome), medico: r.medico, emitido_em: r.emitido_em, hash: r.hash };
}
