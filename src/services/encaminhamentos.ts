/**
 * Encaminhamento (ADR-101): guia de referência emitida a partir de um atendimento, em nome do médico do atendimento
 * (nome e conselho congelados), que assina à mão. Emite-se no dia do atendimento ou no seguinte.
 *  - interno: para uma especialidade do hospital. A guia aponta a consulta da especialidade (de preferência a primeira
 *    consulta). A situação não é gravada: um agendamento ativo ou realizado de consulta da especialidade, a partir da
 *    emissão, cumpre o encaminhamento (uma consulta anterior não cumpre um encaminhamento novo); se for cancelado ou o paciente faltar, volta à fila. Prazo para
 *    agendar pela prioridade (urgente 2 dias, prioritário 15, eletivo 60): passou, fica atrasado;
 *  - externo: para outro serviço (texto livre). A contrarreferência, a resposta do especialista, é registrada uma vez,
 *    quando o paciente a traz.
 * Conteúdo congelado (hash e gatilho), cancelamento com motivo, código de verificação em /verificar (sem o motivo e
 * sem o CID: sigilo). O paciente vê e imprime as suas no portal e, no interno, marca pelo portal se a consulta permitir.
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
/** Emite-se no dia do atendimento ou no seguinte (o encaminhamento é do ato médico). */
export const PRAZO_EMISSAO_DIAS = 1;
/** Dias para agendar o encaminhamento interno, pela prioridade. */
export const PRAZO_AGENDAR = { urgente: 2, prioritario: 15, eletivo: 60 } as const;
export const PRIORIDADE_NOME = { eletivo: 'Eletivo', prioritario: 'Prioritário', urgente: 'Urgente' } as const;
export const SITUACOES = ['pendente', 'atrasado', 'agendado', 'realizado', 'emitido', 'contrarreferido', 'cancelado'] as const;
export const SITUACAO_NOME = { pendente: 'A agendar', atrasado: 'Atrasado', agendado: 'Agendado', realizado: 'Realizado', emitido: 'Emitido',
  contrarreferido: 'Contrarreferência recebida', cancelado: 'Cancelado' } as const;

const prioridade = z.enum(['eletivo', 'prioritario', 'urgente']);
export const emitirSchema = z.discriminatedUnion('destino', [
  z.object({
    destino: z.literal('interno'),
    protocolo: z.string().trim().min(3).max(40),
    especialidade_id: z.string().uuid(),
    prioridade: prioridade.default('eletivo'),
    motivo: z.string().trim().min(10).max(1000),
    resumo_clinico: z.string().trim().min(1).max(2000).optional(),
    cid: z.string().trim().toUpperCase().regex(/^[A-Z]\d{2}(\.\d{1,2})?$/, 'CID-10 no formato A00 ou A00.0').optional(),
  }).strict(),
  z.object({
    destino: z.literal('externo'),
    protocolo: z.string().trim().min(3).max(40),
    especialidade: z.string().trim().min(3).max(120),
    servico: z.string().trim().min(3).max(200).optional(),
    prioridade: prioridade.default('eletivo'),
    motivo: z.string().trim().min(10).max(1000),
    resumo_clinico: z.string().trim().min(1).max(2000).optional(),
    cid: z.string().trim().toUpperCase().regex(/^[A-Z]\d{2}(\.\d{1,2})?$/, 'CID-10 no formato A00 ou A00.0').optional(),
  }).strict(),
]);
export const listaSchema = z.object({
  situacao: z.enum([...SITUACOES, 'abertos']).optional(),
  destino: z.enum(['interno', 'externo']).optional(),
  prioridade: prioridade.optional(),
  busca: z.string().trim().max(40).optional(),
});
export const contrarreferenciaSchema = z.object({
  de: z.string().trim().min(3).max(200),
  texto: z.string().trim().min(10).max(2000),
}).strict();
export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

// ---------------------------------------------------------------- consultar

const SQL = `SELECT * FROM (
  SELECT r.*, p.name AS paciente, p.medical_record, p.birth_date, o.protocol AS origem_protocolo, o.start_at AS origem_inicio,
         pr.name AS procedimento, pr.bot_bookable, pr.appointment_type AS proc_tipo,
         m.id AS ag_id, m.protocol AS ag_protocolo, m.status AS ag_status, m.start_at AS ag_inicio,
         CASE WHEN r.cancelled_at IS NOT NULL THEN 'cancelado'
              WHEN r.destination = 'externo' THEN CASE WHEN r.counter_at IS NOT NULL THEN 'contrarreferido' ELSE 'emitido' END
              WHEN m.status = 'realizado' THEN 'realizado' WHEN m.id IS NOT NULL THEN 'agendado'
              WHEN $1::date > (r.issued_at AT TIME ZONE $2)::date
                              + CASE r.priority WHEN 'urgente' THEN ${PRAZO_AGENDAR.urgente} WHEN 'prioritario' THEN ${PRAZO_AGENDAR.prioritario} ELSE ${PRAZO_AGENDAR.eletivo} END
                THEN 'atrasado'
              ELSE 'pendente' END AS situacao
    FROM referrals r JOIN patients p ON p.id = r.patient_id JOIN appointments o ON o.id = r.appointment_id
    LEFT JOIN procedures pr ON pr.id = r.procedure_id
    LEFT JOIN LATERAL (
      SELECT a.id, a.protocol, a.status, a.start_at FROM appointments a JOIN procedures ap ON ap.id = a.procedure_id
       WHERE r.destination = 'interno' AND a.patient_id = r.patient_id AND ap.specialty_id = r.specialty_id AND ap.appointment_type = 'consulta'
         AND a.id <> r.appointment_id AND a.start_at > o.start_at AND a.start_at >= r.issued_at AND a.status IN ('agendado','confirmado','em_atendimento','realizado')
       ORDER BY a.start_at LIMIT 1) m ON true) x`;

const view = (r: any, tz: string) => {
  const emitido = diaIso(r.issued_at, tz);
  return {
    id: r.id as string, codigo: r.code as string, situacao: r.situacao as (typeof SITUACOES)[number],
    destino: r.destination as 'interno' | 'externo',
    especialidade: { id: r.specialty_id as string | null, nome: r.specialty_name as string }, servico: r.external_service as string | null,
    procedimento: r.procedure_id ? { id: r.procedure_id as string, nome: r.procedimento as string, portal: !!r.bot_bookable && r.proc_tipo === 'consulta' } : null,
    prioridade: r.priority as keyof typeof PRIORIDADE_NOME,
    agendar_ate: r.destination === 'interno' ? somaDias(emitido, PRAZO_AGENDAR[r.priority as keyof typeof PRAZO_AGENDAR]) : null,
    paciente: { nome: r.paciente as string, prontuario: r.medical_record as string, nascimento: r.birth_date as string | null },
    origem: { protocolo: r.origem_protocolo as string, data: diaIso(r.origem_inicio, tz) },
    medico: { nome: r.professional_name as string, conselho: r.professional_council as string },
    motivo: r.reason as string, resumo_clinico: r.clinical_summary as string | null, cid: r.cid as string | null,
    agendamento: r.ag_id ? { id: r.ag_id as string, protocolo: r.ag_protocolo as string, situacao: r.ag_status as string, inicio: r.ag_inicio as Date } : null,
    contrarreferencia: r.counter_at ? { de: r.counter_from as string, texto: r.counter_note as string, em: r.counter_at as Date, por: r.counter_by as string } : null,
    hash: r.content_sha256 as string, verificacao: formatarVerificacao(r.verification_code),
    emitido_por: r.issued_by as string, emitido_em: r.issued_at as Date,
    cancelamento: r.cancelled_at ? { em: r.cancelled_at as Date, por: r.cancelled_by as string, motivo: r.cancel_reason as string } : null,
  };
};
export type Encaminhamento = ReturnType<typeof view>;

const params = (ctx: { timezone: string }) => [diaIso(new Date(), ctx.timezone), ctx.timezone];

export async function ver(db: Db, ctx: { timezone: string }, id: string) {
  const { rows: [r] } = await db.query(`${SQL} WHERE x.id = $3`, [...params(ctx), id]);
  if (!r) throw notFound('Encaminhamento');
  return view(r, ctx.timezone);
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(
    `${SQL} WHERE ($3::text IS NULL OR upper(x.medical_record) = upper($3) OR upper(x.origem_protocolo) = upper($3) OR upper(x.code) = upper($3))
        AND ($4::text IS NULL OR x.destination = $4) AND ($5::text IS NULL OR x.priority = $5)
      ORDER BY x.issued_at DESC LIMIT 500`, [...params(ctx), q.busca || null, q.destino ?? null, q.prioridade ?? null]);
  const todos = rows.map((r: any) => view(r, ctx.timezone));
  const contagem = Object.fromEntries(SITUACOES.map((s) => [s, todos.filter((x) => x.situacao === s).length])) as Record<(typeof SITUACOES)[number], number>;
  const abertos = ['pendente', 'atrasado', 'agendado', 'emitido'];
  const sel = todos.filter((x) => !q.situacao || (q.situacao === 'abertos' ? abertos.includes(x.situacao) : x.situacao === q.situacao));
  return { encaminhamentos: sel.slice(0, 200), contagem };
}

// ---------------------------------------------------------------- emitir

export async function emitir(db: Db, ctx: Ctx, b: z.infer<typeof emitirSchema>) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.status, a.start_at, a.patient_id, pf.id AS prof_id, pf.name AS prof_nome, pf.kind AS prof_tipo, pf.council AS prof_conselho
       FROM appointments a LEFT JOIN professionals pf ON pf.id = a.professional_id WHERE a.protocol = $1`, [b.protocolo]);
  if (!a) throw notFound('Atendimento');
  if (!ATIVOS.includes(a.status)) throw new AppError(422, 'ATENDIMENTO_NAO_REALIZADO', 'Só se encaminha a partir de um atendimento em andamento ou realizado');
  if (!a.prof_id || !MEDICOS.includes(a.prof_tipo)) throw new AppError(422, 'SEM_MEDICO', 'O atendimento não tem médico: o encaminhamento sai em nome do médico do atendimento');
  if (!a.prof_conselho) throw new AppError(422, 'SEM_CONSELHO', `Cadastre o CRM de ${a.prof_nome} (Cadastro → Profissionais) antes de encaminhar`);
  const tz = ctx.timezone, hoje = diaIso(new Date(), tz);
  if (hoje > somaDias(diaIso(a.start_at, tz), PRAZO_EMISSAO_DIAS))
    throw new AppError(422, 'FORA_DO_PRAZO', 'O encaminhamento se emite no dia do atendimento ou no seguinte. Para uma 2ª via, imprima o já emitido');

  let esp: { id: string | null; nome: string }, procId: string | null = null;
  if (b.destino === 'interno') {
    const { rows: [s] } = await db.query(`SELECT id, name FROM specialties WHERE id = $1`, [b.especialidade_id]);
    if (!s) throw notFound('Especialidade');
    const { rows: [p] } = await db.query(
      `SELECT id FROM procedures WHERE active AND appointment_type = 'consulta' AND specialty_id = $1
        ORDER BY (default_subtype = 'primeira_consulta') DESC, (default_subtype = 'retorno'), name LIMIT 1`, [s.id]);
    if (!p) throw new AppError(422, 'SEM_CONSULTA_NA_ESPECIALIDADE', `${s.name} não tem consulta ativa no cadastro: cadastre a consulta ou encaminhe para fora`);
    const { rows: [dup] } = await db.query(`${SQL} WHERE x.patient_id = $3 AND x.specialty_id = $4 AND x.situacao IN ('pendente','atrasado','agendado') LIMIT 1`,
                                            [...params(ctx), a.patient_id, s.id]);
    if (dup) throw new AppError(409, 'JA_ENCAMINHADO', `O paciente já tem encaminhamento em aberto para ${s.name} (${dup.code})`);
    esp = { id: s.id, nome: s.name }; procId = p.id;
  } else {
    esp = { id: null, nome: b.especialidade };
  }

  const ano = hoje.slice(0, 4);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('encaminhamento:codigo:' || $1))`, [ctx.tenantId]);
  const { rows: [n] } = await db.query(`SELECT count(*)::int + 1 AS n FROM referrals WHERE code LIKE $1`, [`ENC-${ano}-%`]);
  const code = `ENC-${ano}-${String(n.n).padStart(6, '0')}`;
  const servico = b.destino === 'externo' ? b.servico ?? null : null;
  const hash = sha(JSON.stringify({ code, hospital: ctx.tenantName, medico: [a.prof_nome, a.prof_conselho], paciente: a.patient_id, destino: b.destino,
                                    especialidade: esp.nome, servico, prioridade: b.prioridade, motivo: b.motivo, resumo: b.resumo_clinico ?? null, cid: b.cid ?? null }));
  const { rows: [r] } = await db.query(
    `INSERT INTO referrals (tenant_id, code, patient_id, appointment_id, professional_id, professional_name, professional_council, destination,
        specialty_id, specialty_name, procedure_id, external_service, priority, reason, clinical_summary, cid, content_sha256, verification_code, issued_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
    [ctx.tenantId, code, a.patient_id, a.id, a.prof_id, a.prof_nome, a.prof_conselho, b.destino, esp.id, esp.nome, procId, servico,
     b.prioridade, b.motivo, b.resumo_clinico ?? null, b.cid ?? null, hash, codigoVerificacao(), ator(ctx)]);
  await audit(db, ctx, { entity: 'referral', entityId: r.id, action: 'emissao',
    diff: { codigo: code, protocolo: a.protocol, destino: b.destino, especialidade: esp.nome, prioridade: b.prioridade } });
  return ver(db, ctx, r.id);
}

// ---------------------------------------------------------------- contrarreferência e cancelamento

export async function contrarreferir(db: Db, ctx: Ctx, id: string, b: z.infer<typeof contrarreferenciaSchema>) {
  const { rows: [r] } = await db.query(`SELECT destination, counter_at, cancelled_at FROM referrals WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Encaminhamento');
  if (r.cancelled_at) throw new AppError(409, 'ENCAMINHAMENTO_CANCELADO', 'O encaminhamento foi cancelado');
  if (r.destination !== 'externo') throw new AppError(422, 'SO_EXTERNO', 'No encaminhamento interno, a resposta do especialista fica no atendimento dele');
  if (r.counter_at) throw new AppError(409, 'JA_CONTRARREFERIDO', 'A contrarreferência já foi registrada');
  await db.query(`UPDATE referrals SET counter_from = $2, counter_note = $3, counter_at = now(), counter_by = $4 WHERE id = $1`, [id, b.de, b.texto, ator(ctx)]);
  await audit(db, ctx, { entity: 'referral', entityId: id, action: 'contrarreferencia', oldStatus: 'emitido', newStatus: 'contrarreferido', diff: { de: b.de } });
  return ver(db, ctx, id);
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const atual = await ver(db, ctx, id);
  await db.query(`SELECT 1 FROM referrals WHERE id = $1 FOR UPDATE`, [id]);
  if (atual.cancelamento) throw new AppError(409, 'JA_CANCELADO', 'O encaminhamento já foi cancelado');
  if (atual.situacao === 'realizado') throw new AppError(422, 'JA_REALIZADO', 'O encaminhamento já foi cumprido: a consulta da especialidade foi realizada');
  await db.query(`UPDATE referrals SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'referral', entityId: id, action: 'cancelamento', oldStatus: atual.situacao, newStatus: 'cancelado', reason: b.motivo });
  return ver(db, ctx, id);
}

/** Do paciente (portal): os não cancelados dos últimos 12 meses. */
export async function doPaciente(db: Db, ctx: { timezone: string }, patientId: string) {
  const { rows } = await db.query(`${SQL} WHERE x.patient_id = $3 AND x.cancelled_at IS NULL AND x.issued_at > now() - interval '12 months'
                                    ORDER BY x.issued_at DESC LIMIT 30`, [...params(ctx), patientId]);
  return rows.map((r: any) => view(r, ctx.timezone));
}

// ---------------------------------------------------------------- impressão

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const diaBR = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
const isoBR = (d: string) => d.split('-').reverse().join('/');

export const ESTILO_ENCAMINHAMENTO = `.enc h1{text-align:center;margin:8px 0 18px}.enc .bloco{margin:10px 0}.enc .rot{color:#5f6b76;font-size:.85rem;display:block}
.enc .caixa{border:1px solid #9aa5ae;border-radius:6px;padding:8px 10px;margin:16px 0;font-size:.9rem;line-height:2.1}.enc .pri{font-weight:700;text-transform:uppercase}
.enc .linha{border-bottom:1px solid #9aa5ae;height:1.9em}`;

export function corpoImpresso(r: Encaminhamento, hospital: string, tz: string, url: string) {
  const para = r.destino === 'interno' ? `${r.especialidade.nome} · ${hospital}` : `${r.especialidade.nome}${r.servico ? ` · ${r.servico}` : ''}`;
  return `<div class="doc enc">${r.cancelamento ? `<div class="card erro">Encaminhamento CANCELADO em ${esc(diaBR(r.cancelamento.em, tz))}: ${esc(r.cancelamento.motivo)}</div>` : ''}
<div><b>${esc(hospital)}</b></div>
<h1>Guia de encaminhamento</h1>
<div class="bloco"><span class="rot">Ao serviço de</span><b>${esc(para)}</b> · prioridade <span class="pri">${esc(PRIORIDADE_NOME[r.prioridade])}</span></div>
<div class="bloco"><span class="rot">Paciente</span>${esc(r.paciente.nome)}${r.paciente.nascimento ? ` · nascimento ${esc(isoBR(String(r.paciente.nascimento).slice(0, 10)))}` : ''} · prontuário ${esc(r.paciente.prontuario)}</div>
<div class="bloco"><span class="rot">Motivo do encaminhamento</span>${esc(r.motivo).replace(/\n/g, '<br>')}</div>
${r.resumo_clinico ? `<div class="bloco"><span class="rot">Resumo clínico (história, exames, tratamento em curso)</span>${esc(r.resumo_clinico).replace(/\n/g, '<br>')}</div>` : ''}
${r.cid ? `<div class="bloco"><span class="rot">Hipótese diagnóstica</span>CID-10 ${esc(r.cid)}</div>` : ''}
<p>${esc(diaBR(r.emitido_em, tz))}.${r.agendar_ate ? ` Agendar até ${esc(isoBR(r.agendar_ate))}.` : ''}</p>
<div class="assinatura"><div class="linha-ass"></div>${esc(r.medico.nome)}<br>${esc(r.medico.conselho)}<div class="muted">assinatura e carimbo</div></div>
<div class="caixa"><b>Contrarreferência</b> (para o especialista preencher e o paciente trazer de volta)<br>
Avaliação e diagnóstico:<div class="linha"></div><div class="linha"></div>Conduta e tratamento:<div class="linha"></div><div class="linha"></div>
Seguimento: ( ) volta ao médico de origem &nbsp; ( ) continua no especialista &nbsp; ( ) alta<br>Especialista, conselho e data: ________________________________</div>
<p class="muted small">Encaminhamento ${esc(r.codigo)} · código de verificação <b>${esc(r.verificacao)}</b> · confira em ${esc(url)}</p></div>`;
}

export function paginaImpressa(r: Encaminhamento, hospital: string, tz: string, url: string, topo = '') {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Encaminhamento ${esc(r.codigo)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;padding:20px 16px 48px;color:#1f2933;background:#f7f9fa;line-height:1.5}
.muted{color:#5f6b76}.card{border:1px solid #f3b2b2;background:#fdecec;border-radius:12px;padding:10px 14px;margin:10px 0}${ESTILO_IMPRESSO}${ESTILO_ENCAMINHAMENTO}</style></head>
<body>${topo}${corpoImpresso(r, hospital, tz, url)}<p class="muted small naoimprime">Imprima pelo navegador (Ctrl+P). Hash do conteúdo: ${esc(r.hash)}</p></body></html>`;
}

// ---------------------------------------------------------------- conferência pública

/** Sem login: do código de verificação ao encaminhamento. */
export async function localizar(db: Db, codigo: string) {
  const c = codigo.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-HJ-NP-Z2-9]{10}$/.test(c)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM referral_lookup($1)`, [c]);
  return (r ?? null) as { referral_id: string; tenant_id: string } | null;
}
/** Quem recebe a guia confere a autenticidade: paciente abreviado, destino e médico; sem motivo, resumo nem CID. */
export async function conferencia(db: Db, id: string, tenantId: string) {
  const { rows: [t] } = await db.query(`SELECT name, timezone FROM tenants WHERE id = $1`, [tenantId]);
  const r = await ver(db, { timezone: t.timezone }, id);
  return { hospital: t.name as string, tz: t.timezone as string, codigo: r.codigo, cancelado_em: r.cancelamento?.em ?? null,
           paciente: abreviar(r.paciente.nome), medico: r.medico, emitido_em: r.emitido_em,
           destino: r.destino === 'interno' ? `${r.especialidade.nome} (${t.name})` : `${r.especialidade.nome}${r.servico ? ` · ${r.servico}` : ''}`,
           prioridade: PRIORIDADE_NOME[r.prioridade], hash: r.hash };
}
