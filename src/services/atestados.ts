/**
 * Atestado médico e declaração de comparecimento (ADR-096).
 *  - Emitidos pela recepção (ou admin) a partir de um atendimento realizado ou em andamento.
 *  - Atestado: o médico do atendimento (nome e conselho congelados), dias de afastamento a partir do dia do
 *    atendimento (ou do seguinte) e o CID só com a autorização expressa do paciente (Res. CFM 1.658/2002, art. 5º).
 *    O impresso sai com o nome e o conselho do médico, que assina e carimba.
 *  - Declaração de comparecimento: o período em que o paciente esteve no hospital (das marcações de chegada e de
 *    término, ou informado), para ele ou para um acompanhante. Não cita o procedimento (sigilo).
 *  - O texto é congelado com SHA-256 e não muda (gatilho); cancelar exige motivo e mantém o registro.
 *  - Código de verificação (10 caracteres, sem 0/O/1/I): /verificar/<código> confirma que o documento existe e se
 *    está válido, com o nome do paciente abreviado e sem CID.
 */
import { createHash, randomInt } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const ALFABETO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ATIVOS = ['em_atendimento', 'realizado'];
export const MEDICOS = ['medico', 'anestesista'];
/** Até quantos dias depois do atendimento se emite: o atestado é do momento do atendimento (sem afastamento retroativo). */
export const PRAZO_DIAS = { atestado: 7, comparecimento: 90 } as const;

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');
export const emitirSchema = z.discriminatedUnion('tipo', [
  z.object({
    tipo: z.literal('atestado'),
    protocolo: z.string().trim().min(3).max(40),
    dias: z.number().int().min(1).max(365),
    inicio: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    cid: z.string().trim().toUpperCase().regex(/^[A-Z]\d{2}(\.\d{1,2})?$/, 'CID-10 no formato A00 ou A00.0').optional(),
    cid_autorizado: z.boolean().default(false),
    observacao: z.string().trim().max(500).optional(),
  }).strict(),
  z.object({
    tipo: z.literal('comparecimento'),
    protocolo: z.string().trim().min(3).max(40),
    entrada: hhmm.optional(),
    saida: hhmm.optional(),
    acompanhante: z.string().trim().min(3).max(120).optional(),
  }).strict(),
]);
export const listaSchema = z.object({
  prontuario: z.string().trim().max(40).optional(),
  protocolo: z.string().trim().max(40).optional(),
  busca: z.string().trim().max(40).optional(),   // prontuário ou protocolo
  tipo: z.enum(['atestado', 'comparecimento']).optional(),
  de: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

// ---------------------------------------------------------------- texto

const UNI = ['', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'quatorze',
  'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const DEZ = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const CEN = ['', 'cento', 'duzentos', 'trezentos'];
/** Número por extenso (1 a 399), como se escreve no atestado: "15 (quinze) dias". */
export function extenso(n: number): string {
  if (n === 100) return 'cem';
  const c = Math.floor(n / 100), r = n % 100;
  const dz = r < 20 ? UNI[r] : `${DEZ[Math.floor(r / 10)]}${r % 10 ? ` e ${UNI[r % 10]}` : ''}`;
  return [CEN[c], dz].filter(Boolean).join(' e ');
}
const diaBR = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
export const diaIso = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('en-CA', { timeZone: tz });
const horaBR = (d: Date | string, tz: string) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
const isoBR = (iso: string) => iso.split('-').reverse().join('/');
export const somaDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** "Maria Aparecida da Silva" → "Maria A. da S." (página pública de conferência). */
export const abreviar = (nome: string) => {
  const [p, ...r] = nome.trim().split(/\s+/);
  return [p, ...r.map((x) => (/^(da|de|do|das|dos|e)$/i.test(x) ? x.toLowerCase() : `${x[0].toUpperCase()}.`))].join(' ');
};
/** O horário local (HH:MM) no dia do atendimento, no fuso do hospital. */
async function noDia(db: Db, dia: string, hora: string, tz: string): Promise<Date> {
  const { rows: [r] } = await db.query(`SELECT (($1::date + $2::time) AT TIME ZONE $3) AS t`, [dia, hora, tz]);
  return r.t;
}
export const codigoVerificacao = () => Array.from({ length: 10 }, () => ALFABETO[randomInt(ALFABETO.length)]).join('');
export const formatarVerificacao = (c: string) => `${c.slice(0, 5)}-${c.slice(5)}`;

// ---------------------------------------------------------------- emitir

export async function emitir(db: Db, ctx: Ctx, b: z.infer<typeof emitirSchema>) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.status, a.start_at, a.end_at, a.type, a.patient_id, p.name AS paciente, p.medical_record,
            pf.id AS prof_id, pf.name AS prof_nome, pf.kind AS prof_tipo, pf.council AS prof_conselho
       FROM appointments a JOIN patients p ON p.id = a.patient_id LEFT JOIN professionals pf ON pf.id = a.professional_id
      WHERE a.protocol = $1 FOR UPDATE OF a`, [b.protocolo]);
  if (!a) throw notFound('Atendimento');
  if (!ATIVOS.includes(a.status))
    throw new AppError(422, 'ATENDIMENTO_NAO_REALIZADO', 'Só se emite atestado ou declaração de um atendimento em andamento ou realizado');
  const tz = ctx.timezone, dia = diaIso(a.start_at, tz);
  if (diaIso(new Date(), tz) > somaDias(dia, PRAZO_DIAS[b.tipo]))
    throw new AppError(422, 'FORA_DO_PRAZO', b.tipo === 'atestado'
      ? `O atestado se emite até ${PRAZO_DIAS.atestado} dias depois do atendimento. Para uma 2ª via, imprima o já emitido`
      : `A declaração se emite até ${PRAZO_DIAS.comparecimento} dias depois do atendimento`);
  const base = { tenant: ctx.tenantName, paciente: String(a.paciente) };
  let texto: string, campos: Record<string, unknown>;

  if (b.tipo === 'atestado') {
    if (!a.prof_id) throw new AppError(422, 'SEM_MEDICO', 'O atendimento não tem médico: só a declaração de comparecimento pode ser emitida');
    if (!MEDICOS.includes(a.prof_tipo)) throw new AppError(422, 'SEM_MEDICO', `${a.prof_nome} não é médico: emita a declaração de comparecimento`);
    if (!a.prof_conselho) throw new AppError(422, 'SEM_CONSELHO', `Cadastre o CRM de ${a.prof_nome} (Cadastro → Profissionais) antes de emitir o atestado`);
    if (b.cid && !b.cid_autorizado)
      throw new AppError(422, 'CID_SEM_AUTORIZACAO', 'O CID só vai no atestado com a autorização expressa do paciente (marque a autorização)');
    const inicio = b.inicio ?? dia;
    if (inicio < dia || inicio > somaDias(dia, 1))
      throw new AppError(422, 'INICIO_INVALIDO', 'O afastamento começa no dia do atendimento ou no dia seguinte');
    texto = `Atesto, para os devidos fins, que ${base.paciente} esteve sob cuidados médicos em ${isoBR(dia)} e necessita de `
      + `${b.dias} (${extenso(b.dias)}) dia${b.dias > 1 ? 's' : ''} de afastamento de suas atividades a partir de ${isoBR(inicio)}`
      + `${b.cid ? `, CID-10 ${b.cid} (informado com a autorização do paciente)` : ''}.${b.observacao ? `\n\n${b.observacao}` : ''}`;
    campos = { professional_id: a.prof_id, professional_name: a.prof_nome, professional_council: a.prof_conselho,
               leave_days: b.dias, start_date: inicio, cid: b.cid ?? null, cid_authorized: !!b.cid && b.cid_autorizado };
  } else {
    // período: o informado, ou as marcações do atendimento (chegada e término), ou o horário agendado
    const { rows: marcas } = await db.query(
      `SELECT new_status, min(created_at) AS t FROM audit_logs WHERE entity = 'appointment' AND entity_id = $1
          AND new_status IN ('em_atendimento','realizado') GROUP BY new_status`, [a.id]);
    const marca = (s: string) => marcas.find((m: any) => m.new_status === s)?.t as Date | undefined;
    const de = b.entrada ? await noDia(db, dia, b.entrada, tz) : marca('em_atendimento') ?? a.start_at;
    let ate = b.saida ? await noDia(db, dia, b.saida, tz) : marca('realizado') ?? a.end_at;
    if (!b.saida && a.status === 'em_atendimento' && new Date(ate) < new Date()) ate = new Date();
    if (new Date(ate) <= new Date(de)) throw new AppError(422, 'PERIODO_INVALIDO', 'A saída precisa ser depois da entrada');
    if (diaIso(de, tz) !== dia || diaIso(ate, tz) !== dia) throw new AppError(422, 'PERIODO_INVALIDO', 'O período precisa ser no dia do atendimento');
    const periodo = `em ${isoBR(dia)}, das ${horaBR(de, tz)} às ${horaBR(ate, tz)}`;
    texto = b.acompanhante
      ? `Declaro, para os devidos fins, que ${b.acompanhante} esteve neste hospital ${periodo}, acompanhando o(a) paciente ${base.paciente} em atendimento.`
      : `Declaro, para os devidos fins, que ${base.paciente} esteve neste hospital ${periodo}, em atendimento.`;
    campos = { period_from: de, period_to: ate, companion_name: b.acompanhante ?? null };
  }

  const prefixo = b.tipo === 'atestado' ? 'ATE' : 'DEC', ano = dia.slice(0, 4);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('documento-medico:codigo:' || $1))`, [ctx.tenantId]);
  const { rows: [n] } = await db.query(`SELECT count(*)::int + 1 AS n FROM medical_documents WHERE code LIKE $1`, [`${prefixo}-${ano}-%`]);
  const code = `${prefixo}-${ano}-${String(n.n).padStart(6, '0')}`;
  const verif = codigoVerificacao();
  const hash = sha(JSON.stringify({ code, hospital: ctx.tenantName, texto, ...campos }));
  let d: any;
  try {
    ({ rows: [d] } = await db.query(
      `INSERT INTO medical_documents (tenant_id, code, kind, patient_id, appointment_id, professional_id, professional_name, professional_council,
          leave_days, start_date, cid, cid_authorized, period_from, period_to, companion_name, content, content_sha256, verification_code, issued_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
      [ctx.tenantId, code, b.tipo, a.patient_id, a.id, campos.professional_id ?? null, campos.professional_name ?? null, campos.professional_council ?? null,
       campos.leave_days ?? null, campos.start_date ?? null, campos.cid ?? null, campos.cid_authorized ?? false,
       campos.period_from ?? null, campos.period_to ?? null, campos.companion_name ?? null, texto, hash, verif, ator(ctx)]));
  } catch (e: any) {
    if (e?.code === '23505' && String(e.constraint).includes('um_ativo'))
      throw new AppError(409, 'JA_EMITIDO', b.tipo === 'atestado'
        ? 'Este atendimento já tem um atestado. Para mudar, cancele o atual e emita outro'
        : 'Já existe declaração deste atendimento para essa pessoa. Para mudar, cancele a atual e emita outra');
    throw e;
  }
  await audit(db, ctx, { entity: 'medical_document', entityId: d.id, action: 'emissao',
    diff: { codigo: code, tipo: b.tipo, protocolo: a.protocol, dias: campos.leave_days, com_cid: !!campos.cid, acompanhante: !!campos.companion_name } });
  return ver(db, ctx, d.id);
}

// ---------------------------------------------------------------- consultar

const SQL = `SELECT d.*, p.name AS paciente, p.medical_record, a.protocol FROM medical_documents d
               JOIN patients p ON p.id = d.patient_id JOIN appointments a ON a.id = d.appointment_id`;
const view = (d: any) => ({
  id: d.id, codigo: d.code, tipo: d.kind, situacao: d.cancelled_at ? 'cancelado' : 'valido',
  paciente: { nome: d.paciente, prontuario: d.medical_record }, protocolo: d.protocol,
  medico: d.professional_name ? { nome: d.professional_name, conselho: d.professional_council } : null,
  dias: d.leave_days, inicio: d.start_date ? diaIso(d.start_date, 'UTC') : null, cid: d.cid,
  periodo: d.period_from ? { de: d.period_from, ate: d.period_to } : null, acompanhante: d.companion_name,
  texto: d.content, hash: d.content_sha256, verificacao: formatarVerificacao(d.verification_code),
  emitido_por: d.issued_by, emitido_em: d.issued_at,
  cancelamento: d.cancelled_at ? { em: d.cancelled_at, por: d.cancelled_by, motivo: d.cancel_reason } : null,
});
export type DocumentoMedico = ReturnType<typeof view>;

export async function ver(db: Db, _ctx: Ctx, id: string) {
  const { rows: [d] } = await db.query(`${SQL} WHERE d.id = $1`, [id]);
  if (!d) throw notFound('Documento');
  return view(d);
}

export async function listar(db: Db, q: z.infer<typeof listaSchema>, timezone: string) {
  const { rows } = await db.query(
    `${SQL} WHERE ($1::text IS NULL OR p.medical_record = $1) AND ($2::text IS NULL OR a.protocol = $2) AND ($3::text IS NULL OR d.kind = $3)
        AND ($4::date IS NULL OR (d.issued_at AT TIME ZONE $6) >= $4::date) AND ($5::text IS NULL OR upper(p.medical_record) = upper($5) OR upper(a.protocol) = upper($5))
      ORDER BY d.issued_at DESC LIMIT 200`,
    [q.prontuario ?? null, q.protocolo ?? null, q.tipo ?? null, q.de ?? null, q.busca || null, timezone]);   // "de" é o dia do hospital, não o de UTC
  return { documentos: rows.map(view) };
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const { rows: [d] } = await db.query(`SELECT cancelled_at FROM medical_documents WHERE id = $1 FOR UPDATE`, [id]);
  if (!d) throw notFound('Documento');
  if (d.cancelled_at) throw new AppError(409, 'JA_CANCELADO', 'O documento já foi cancelado');
  await db.query(`UPDATE medical_documents SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'medical_document', entityId: id, action: 'cancelamento', reason: b.motivo });
  return ver(db, ctx, id);
}

/** Do paciente (portal): os válidos, mais recentes primeiro. */
export async function doPaciente(db: Db, patientId: string) {
  const { rows } = await db.query(`${SQL} WHERE d.patient_id = $1 AND d.cancelled_at IS NULL ORDER BY d.issued_at DESC LIMIT 30`, [patientId]);
  return rows.map(view);
}

// ---------------------------------------------------------------- impressão e conferência pública

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export const TITULO = { atestado: 'Atestado médico', comparecimento: 'Declaração de comparecimento' } as const;

/** Corpo imprimível (sem script): usado na impressão da equipe e no portal. */
export function corpoImpresso(d: DocumentoMedico, hospital: string, tz: string, urlVerificacao: string) {
  const assin = d.medico ? `${esc(d.medico.nome)}<br>${esc(d.medico.conselho ?? '')}` : `${esc(hospital)}<br>Recepção`;
  return `<div class="doc"><p class="muted">${esc(hospital)}</p><h1>${esc(TITULO[d.tipo as keyof typeof TITULO])}</h1>
${d.situacao === 'cancelado' ? `<div class="card erro">Documento CANCELADO em ${esc(diaBR(d.cancelamento!.em, tz))}: ${esc(d.cancelamento!.motivo)}</div>` : ''}
<p class="texto">${esc(d.texto).replace(/\n/g, '<br>')}</p>
<p>${esc(diaBR(d.emitido_em, tz))}.</p>
<div class="assinatura"><div class="linha-ass"></div>${assin}${d.medico ? '<div class="muted">assinatura e carimbo</div>' : ''}</div>
<p class="muted small">Documento ${esc(d.codigo)} · código de verificação <b>${esc(d.verificacao)}</b><br>Confira em ${esc(urlVerificacao)}</p></div>`;
}
export const ESTILO_IMPRESSO = `.doc{background:#fff;border:1px solid #e3e8ec;border-radius:12px;padding:28px 24px}.doc h1{text-align:center;margin:8px 0 24px}
.texto{font-size:1.05rem;line-height:1.8;text-align:justify}.assinatura{margin:56px auto 24px;text-align:center;max-width:320px}
.linha-ass{border-top:1px solid #1f2933;margin-bottom:6px}.small{font-size:.82rem}
@media print{body{background:#fff;padding:0}.doc{border:0}.naoimprime{display:none}}`;

export function paginaImpressa(d: DocumentoMedico, hospital: string, tz: string, urlVerificacao: string, topo = '') {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(TITULO[d.tipo as keyof typeof TITULO])} ${esc(d.codigo)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;padding:20px 16px 48px;color:#1f2933;background:#f7f9fa;line-height:1.5}
.muted{color:#5f6b76}.card{border:1px solid #f3b2b2;background:#fdecec;border-radius:12px;padding:10px 14px;margin:10px 0}${ESTILO_IMPRESSO}</style></head>
<body>${topo}${corpoImpresso(d, hospital, tz, urlVerificacao)}<p class="muted small naoimprime">Imprima pelo navegador (Ctrl+P). Hash do conteúdo: ${esc(d.hash)}</p></body></html>`;
}

/** Sem login: do código de verificação ao documento. Aceita com ou sem hífen e em minúsculas. */
export async function localizar(db: Db, codigo: string) {
  const c = codigo.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-HJ-NP-Z2-9]{10}$/.test(c)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM medical_document_lookup($1)`, [c]);
  return (r ?? null) as { document_id: string; tenant_id: string } | null;
}

/** O que a página pública mostra: o suficiente para conferir, sem CID e com o nome abreviado. */
export async function conferencia(db: Db, id: string, tenantId: string) {
  const { rows: [d] } = await db.query(`${SQL} WHERE d.id = $1`, [id]);
  const { rows: [t] } = await db.query(`SELECT name, timezone FROM tenants WHERE id = $1`, [tenantId]);
  const v = view(d);
  return {
    hospital: t.name as string, tz: t.timezone as string, codigo: v.codigo, tipo: v.tipo, situacao: v.situacao,
    cancelado_em: v.cancelamento?.em ?? null, paciente: abreviar(v.paciente.nome), acompanhante: v.acompanhante ? abreviar(v.acompanhante) : null,
    medico: v.medico, dias: v.dias, inicio: v.inicio, periodo: v.periodo, emitido_em: v.emitido_em, hash: v.hash,
  };
}
