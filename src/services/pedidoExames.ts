/**
 * Pedido de exames (ADR-102): solicitação impressa a partir de um atendimento, em nome do médico do atendimento (nome e
 * conselho congelados), que assina à mão, com a indicação clínica (e o CID, opcional). Emite-se no dia do atendimento
 * ou no seguinte.
 *  - item do hospital: um procedimento do tipo exame do cadastro. A situação não é gravada: o primeiro agendamento ativo
 *    ou realizado daquele exame, a partir da emissão, cumpre o item (cada agendamento cumpre um só item, do pedido mais
 *    antigo para o mais novo). A guia mostra o preparo;
 *  - item de fora: o nome do exame, para o paciente fazer em outro serviço.
 * Situação do pedido: pendente (algum exame do hospital sem agendamento), agendado, realizado (todos os do hospital
 * realizados), emitido (só exames de fora) ou cancelado. Conteúdo congelado (hash e gatilho), cancelamento com motivo,
 * código de verificação em /verificar com os exames (para notar acréscimo), sem a indicação e sem o CID.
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
export const PRAZO_EMISSAO_DIAS = 1;
export const MAX_ITENS = 15;
export const SITUACOES = ['pendente', 'agendado', 'realizado', 'emitido', 'cancelado'] as const;
const ATIVO_AGENDA = ['agendado', 'confirmado', 'em_atendimento', 'realizado'];

const itemSchema = z.object({
  procedimento_id: z.string().uuid().optional(),
  exame: z.string().trim().min(3).max(200).optional(),
  observacao: z.string().trim().min(1).max(200).optional(),
}).strict().refine((i) => (i.procedimento_id === undefined) !== (i.exame === undefined), { message: 'Cada item: um exame do hospital (procedimento_id) ou o nome do exame de fora (exame)' });
export const emitirSchema = z.object({
  protocolo: z.string().trim().min(3).max(40),
  itens: z.array(itemSchema).min(1).max(MAX_ITENS),
  indicacao_clinica: z.string().trim().min(10).max(1000),
  cid: z.string().trim().toUpperCase().regex(/^[A-Z]\d{2}(\.\d{1,2})?$/, 'CID-10 no formato A00 ou A00.0').optional(),
  urgente: z.boolean().default(false),
}).strict();
export const listaSchema = z.object({
  situacao: z.enum([...SITUACOES, 'abertos']).optional(),
  busca: z.string().trim().max(40).optional(),
});
export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

type ItemGravado = { exame: string; procedimento_id: string | null; observacao: string | null };

// ---------------------------------------------------------------- situação pela agenda

const SQL = `SELECT r.*, p.name AS paciente, p.medical_record, p.birth_date, o.protocol AS origem_protocolo, o.start_at AS origem_inicio
               FROM exam_requests r JOIN patients p ON p.id = r.patient_id JOIN appointments o ON o.id = r.appointment_id`;

/** Atribui a cada item do hospital o primeiro agendamento do exame a partir da emissão, sem repetir agendamento,
 *  percorrendo todos os pedidos não cancelados dos pacientes do mais antigo para o mais novo. */
async function agendaDosItens(db: Db, patientIds: string[]) {
  const m = new Map<string, ({ id: string; protocolo: string; situacao: string; inicio: Date } | null)[]>();
  if (!patientIds.length) return m;
  const { rows: pedidos } = await db.query(
    `SELECT r.id, r.patient_id, r.items, r.issued_at, o.start_at AS origem FROM exam_requests r JOIN appointments o ON o.id = r.appointment_id
      WHERE r.patient_id = ANY($1::uuid[]) AND r.cancelled_at IS NULL ORDER BY r.issued_at, r.id`, [patientIds]);
  const procs = [...new Set(pedidos.flatMap((r: any) => (r.items as ItemGravado[]).map((i) => i.procedimento_id).filter(Boolean)))];
  if (!procs.length) return m;
  const { rows: ags } = await db.query(
    `SELECT id, protocol, status, start_at, patient_id, procedure_id FROM appointments
      WHERE patient_id = ANY($1::uuid[]) AND procedure_id = ANY($2::uuid[]) AND status = ANY($3::appointment_status[]) ORDER BY start_at, id`,
    [patientIds, procs, ATIVO_AGENDA]);
  const usados = new Set<string>();
  for (const r of pedidos) {
    m.set(r.id, (r.items as ItemGravado[]).map((i) => {
      if (!i.procedimento_id) return null;
      const a = ags.find((x: any) => !usados.has(x.id) && x.patient_id === r.patient_id && x.procedure_id === i.procedimento_id
                                     && new Date(x.start_at) >= new Date(r.issued_at) && new Date(x.start_at) > new Date(r.origem));
      if (!a) return null;
      usados.add(a.id);
      return { id: a.id, protocolo: a.protocol, situacao: a.status, inicio: a.start_at };
    }));
  }
  return m;
}

async function preparos(db: Db, procIds: string[]) {
  const m = new Map<string, { nome: string; portal: boolean; preparo: { titulo: string; jejum_horas: number | null } | null }>();
  if (!procIds.length) return m;
  const { rows } = await db.query(
    `SELECT p.id, p.name, p.bot_bookable, p.appointment_type, pr.title, pr.fasting_hours FROM procedures p LEFT JOIN preparos pr ON pr.id = p.preparo_id
      WHERE p.id = ANY($1::uuid[])`, [procIds]);
  for (const r of rows) m.set(r.id, { nome: r.name, portal: !!r.bot_bookable && r.appointment_type === 'exame',
                                     preparo: r.title ? { titulo: r.title, jejum_horas: r.fasting_hours } : null });
  return m;
}

function view(r: any, tz: string, ags: ({ id: string; protocolo: string; situacao: string; inicio: Date } | null)[] | undefined, pp: Awaited<ReturnType<typeof preparos>>) {
  const itens = (r.items as ItemGravado[]).map((i, k) => {
    const ag = ags?.[k] ?? null, p = i.procedimento_id ? pp.get(i.procedimento_id) : undefined;
    return {
      exame: i.exame, observacao: i.observacao, no_hospital: !!i.procedimento_id, procedimento_id: i.procedimento_id,
      marcar_pelo_portal: !!p?.portal, preparo: p?.preparo ?? null,
      situacao: !i.procedimento_id ? 'fora' : ag ? (ag.situacao === 'realizado' ? 'realizado' : 'agendado') : 'pendente',
      agendamento: ag,
    };
  });
  const internos = itens.filter((i) => i.no_hospital);
  const situacao: (typeof SITUACOES)[number] = r.cancelled_at ? 'cancelado' : !internos.length ? 'emitido'
    : internos.every((i) => i.situacao === 'realizado') ? 'realizado' : internos.every((i) => i.situacao !== 'pendente') ? 'agendado' : 'pendente';
  return {
    id: r.id as string, codigo: r.code as string, situacao, urgente: r.urgent as boolean,
    paciente: { nome: r.paciente as string, prontuario: r.medical_record as string, nascimento: r.birth_date as string | null },
    origem: { protocolo: r.origem_protocolo as string, data: diaIso(r.origem_inicio, tz) },
    medico: { nome: r.professional_name as string, conselho: r.professional_council as string },
    itens, indicacao_clinica: r.clinical_indication as string, cid: r.cid as string | null,
    pendentes_no_hospital: r.cancelled_at ? 0 : internos.filter((i) => i.situacao === 'pendente').length,
    hash: r.content_sha256 as string, verificacao: formatarVerificacao(r.verification_code),
    emitido_por: r.issued_by as string, emitido_em: r.issued_at as Date,
    cancelamento: r.cancelled_at ? { em: r.cancelled_at as Date, por: r.cancelled_by as string, motivo: r.cancel_reason as string } : null,
  };
}
export type PedidoExames = ReturnType<typeof view>;

async function montar(db: Db, tz: string, rows: any[]) {
  const ags = await agendaDosItens(db, [...new Set(rows.map((r) => r.patient_id as string))]);
  const pp = await preparos(db, [...new Set(rows.flatMap((r) => (r.items as ItemGravado[]).map((i) => i.procedimento_id).filter(Boolean) as string[]))]);
  return rows.map((r) => view(r, tz, ags.get(r.id), pp));
}

export async function ver(db: Db, ctx: { timezone: string }, id: string) {
  const { rows } = await db.query(`${SQL} WHERE r.id = $1`, [id]);
  if (!rows.length) throw notFound('Pedido de exames');
  return (await montar(db, ctx.timezone, rows))[0];
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(
    `${SQL} WHERE ($1::text IS NULL OR upper(p.medical_record) = upper($1) OR upper(o.protocol) = upper($1) OR upper(r.code) = upper($1))
      ORDER BY r.issued_at DESC LIMIT 500`, [q.busca || null]);
  const todos = await montar(db, ctx.timezone, rows);
  const contagem = Object.fromEntries(SITUACOES.map((s) => [s, todos.filter((x) => x.situacao === s).length])) as Record<(typeof SITUACOES)[number], number>;
  const sel = todos.filter((x) => !q.situacao || (q.situacao === 'abertos' ? ['pendente', 'agendado'].includes(x.situacao) : x.situacao === q.situacao));
  return { pedidos: sel.slice(0, 200), contagem };
}

// ---------------------------------------------------------------- emitir e cancelar

export async function emitir(db: Db, ctx: Ctx, b: z.infer<typeof emitirSchema>) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.status, a.start_at, a.patient_id, pf.id AS prof_id, pf.name AS prof_nome, pf.kind AS prof_tipo, pf.council AS prof_conselho
       FROM appointments a LEFT JOIN professionals pf ON pf.id = a.professional_id WHERE a.protocol = $1`, [b.protocolo]);
  if (!a) throw notFound('Atendimento');
  if (!ATIVOS.includes(a.status)) throw new AppError(422, 'ATENDIMENTO_NAO_REALIZADO', 'Só se pedem exames a partir de um atendimento em andamento ou realizado');
  if (!a.prof_id || !MEDICOS.includes(a.prof_tipo)) throw new AppError(422, 'SEM_MEDICO', 'O atendimento não tem médico: o pedido sai em nome do médico do atendimento');
  if (!a.prof_conselho) throw new AppError(422, 'SEM_CONSELHO', `Cadastre o CRM de ${a.prof_nome} (Cadastro → Profissionais) antes de pedir exames`);
  const tz = ctx.timezone, hoje = diaIso(new Date(), tz);
  if (hoje > somaDias(diaIso(a.start_at, tz), PRAZO_EMISSAO_DIAS))
    throw new AppError(422, 'FORA_DO_PRAZO', 'O pedido de exames se emite no dia do atendimento ou no seguinte. Para uma 2ª via, imprima o já emitido');

  const ids = b.itens.map((i) => i.procedimento_id).filter(Boolean) as string[];
  if (new Set(ids).size !== ids.length) throw new AppError(422, 'EXAME_REPETIDO', 'O mesmo exame do hospital aparece mais de uma vez');
  const { rows: procs } = ids.length ? await db.query(`SELECT id, name, active, appointment_type FROM procedures WHERE id = ANY($1::uuid[])`, [ids]) : { rows: [] as any[] };
  const itens: ItemGravado[] = b.itens.map((i) => {
    if (!i.procedimento_id) return { exame: i.exame!, procedimento_id: null, observacao: i.observacao ?? null };
    const p = procs.find((x: any) => x.id === i.procedimento_id);
    if (!p) throw notFound('Procedimento');
    if (!p.active) throw new AppError(422, 'PROCEDIMENTO_INATIVO', `${p.name} está inativo`);
    if (p.appointment_type !== 'exame') throw new AppError(422, 'NAO_E_EXAME', `${p.name} não é exame: peça consultas pelo encaminhamento`);
    return { exame: p.name, procedimento_id: p.id, observacao: i.observacao ?? null };
  });

  const ano = hoje.slice(0, 4);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('pedido_exames:codigo:' || $1))`, [ctx.tenantId]);
  const { rows: [n] } = await db.query(`SELECT count(*)::int + 1 AS n FROM exam_requests WHERE code LIKE $1`, [`PEX-${ano}-%`]);
  const code = `PEX-${ano}-${String(n.n).padStart(6, '0')}`;
  const hash = sha(JSON.stringify({ code, hospital: ctx.tenantName, medico: [a.prof_nome, a.prof_conselho], paciente: a.patient_id, itens,
                                    indicacao: b.indicacao_clinica, cid: b.cid ?? null, urgente: b.urgente }));
  const { rows: [r] } = await db.query(
    `INSERT INTO exam_requests (tenant_id, code, patient_id, appointment_id, professional_id, professional_name, professional_council, items,
        clinical_indication, cid, urgent, content_sha256, verification_code, issued_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [ctx.tenantId, code, a.patient_id, a.id, a.prof_id, a.prof_nome, a.prof_conselho, JSON.stringify(itens), b.indicacao_clinica, b.cid ?? null,
     b.urgente, hash, codigoVerificacao(), ator(ctx)]);
  await audit(db, ctx, { entity: 'exam_request', entityId: r.id, action: 'emissao',
    diff: { codigo: code, protocolo: a.protocol, itens: itens.length, no_hospital: ids.length, urgente: b.urgente } });
  return ver(db, ctx, r.id);
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  await db.query(`SELECT 1 FROM exam_requests WHERE id = $1 FOR UPDATE`, [id]);
  const atual = await ver(db, ctx, id);
  if (atual.cancelamento) throw new AppError(409, 'JA_CANCELADO', 'O pedido de exames já foi cancelado');
  if (atual.itens.some((i) => i.situacao === 'realizado'))
    throw new AppError(422, 'EXAME_REALIZADO', 'Há exame do pedido já realizado: o pedido não se cancela');
  await db.query(`UPDATE exam_requests SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'exam_request', entityId: id, action: 'cancelamento', oldStatus: atual.situacao, newStatus: 'cancelado', reason: b.motivo });
  return ver(db, ctx, id);
}

/** Do paciente (portal): os não cancelados dos últimos 12 meses. */
export async function doPaciente(db: Db, ctx: { timezone: string }, patientId: string) {
  const { rows } = await db.query(`${SQL} WHERE r.patient_id = $1 AND r.cancelled_at IS NULL AND r.issued_at > now() - interval '12 months'
                                    ORDER BY r.issued_at DESC LIMIT 30`, [patientId]);
  return montar(db, ctx.timezone, rows);
}

// ---------------------------------------------------------------- impressão

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const diaBR = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
const isoBR = (d: string) => d.split('-').reverse().join('/');

export const ESTILO_PEDIDO = `.pex h1{text-align:center;margin:8px 0 18px}.pex .bloco{margin:10px 0}.pex .rot{color:#5f6b76;font-size:.85rem;display:block}
.pex .itens li{margin:8px 0}.pex .urg{border:1px solid #b42318;color:#b42318;border-radius:6px;padding:2px 8px;font-weight:700;float:right}`;

export function corpoImpresso(r: PedidoExames, hospital: string, tz: string, url: string) {
  const itens = r.itens.map((i) => `<li><b>${esc(i.exame)}</b>${i.observacao ? ` · ${esc(i.observacao)}` : ''}
${i.no_hospital ? `<div class="muted small">Realizar neste hospital${i.preparo ? ` · preparo: ${esc(i.preparo.titulo)}${i.preparo.jejum_horas ? ` (jejum de ${i.preparo.jejum_horas} h)` : ''}` : ''}</div>` : ''}</li>`).join('');
  return `<div class="doc pex">${r.cancelamento ? `<div class="card erro">Pedido CANCELADO em ${esc(diaBR(r.cancelamento.em, tz))}: ${esc(r.cancelamento.motivo)}</div>` : ''}
<div><b>${esc(hospital)}</b>${r.urgente ? '<span class="urg">URGENTE</span>' : ''}</div>
<h1>Solicitação de exames</h1>
<div class="bloco"><span class="rot">Paciente</span>${esc(r.paciente.nome)}${r.paciente.nascimento ? ` · nascimento ${esc(isoBR(String(r.paciente.nascimento).slice(0, 10)))}` : ''} · prontuário ${esc(r.paciente.prontuario)}</div>
<div class="bloco"><span class="rot">Exames solicitados</span><ol class="itens">${itens}</ol></div>
<div class="bloco"><span class="rot">Indicação clínica</span>${esc(r.indicacao_clinica).replace(/\n/g, '<br>')}</div>
${r.cid ? `<div class="bloco"><span class="rot">Hipótese diagnóstica</span>CID-10 ${esc(r.cid)}</div>` : ''}
<p>${esc(diaBR(r.emitido_em, tz))}.</p>
<div class="assinatura"><div class="linha-ass"></div>${esc(r.medico.nome)}<br>${esc(r.medico.conselho)}<div class="muted">assinatura e carimbo</div></div>
<p class="muted small">Pedido ${esc(r.codigo)} · código de verificação <b>${esc(r.verificacao)}</b> · confira em ${esc(url)}</p></div>`;
}

export function paginaImpressa(r: PedidoExames, hospital: string, tz: string, url: string, topo = '') {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Pedido de exames ${esc(r.codigo)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;padding:20px 16px 48px;color:#1f2933;background:#f7f9fa;line-height:1.5}
.muted{color:#5f6b76}.card{border:1px solid #f3b2b2;background:#fdecec;border-radius:12px;padding:10px 14px;margin:10px 0}${ESTILO_IMPRESSO}${ESTILO_PEDIDO}</style></head>
<body>${topo}${corpoImpresso(r, hospital, tz, url)}<p class="muted small naoimprime">Imprima pelo navegador (Ctrl+P). Hash do conteúdo: ${esc(r.hash)}</p></body></html>`;
}

// ---------------------------------------------------------------- conferência pública

export async function localizar(db: Db, codigo: string) {
  const c = codigo.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-HJ-NP-Z2-9]{10}$/.test(c)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM exam_request_lookup($1)`, [c]);
  return (r ?? null) as { exam_request_id: string; tenant_id: string } | null;
}
/** O laboratório ou a clínica confere os exames (para notar acréscimo), com o paciente abreviado; sem indicação nem CID. */
export async function conferencia(db: Db, id: string, tenantId: string) {
  const { rows: [t] } = await db.query(`SELECT name, timezone FROM tenants WHERE id = $1`, [tenantId]);
  const r = await ver(db, { timezone: t.timezone }, id);
  return { hospital: t.name as string, tz: t.timezone as string, codigo: r.codigo, cancelado_em: r.cancelamento?.em ?? null, urgente: r.urgente,
           paciente: abreviar(r.paciente.nome), medico: r.medico, emitido_em: r.emitido_em, exames: r.itens.map((i) => i.exame), hash: r.hash };
}
