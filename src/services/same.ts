/**
 * SAME: arquivo de prontuários físicos (ADR-043).
 *  - volumes físicos por paciente (1, 2, 3...) com localização no arquivo; nada é descartado (guarda mínima de 20 anos, Lei 13.787/2018);
 *  - pedido SM-AAAA-NNNNNN: solicitado → entregue (a quem) → devolvido; cancelar só antes da entrega;
 *    um pedido em aberto por volume; prazo em dias úteis pela finalidade (assistencial 1, faturamento/auditoria 3,
 *    jurídico/pesquisa 5, outros 2) ou informado (até 30 dias corridos);
 *  - jurídico e pesquisa exigem autorização do admin;
 *  - extravio (admin) e localização do volume extraviado; mudança de local só com o volume no arquivo;
 *  - lista de separação da agenda do dia: volumes no arquivo dos pacientes agendados, com pedido em lote;
 *  - painel: em atraso, pedidos a separar, emprestados por setor, devolução no prazo (30 dias).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { somaDiasUteis } from './ouvidoria.js';

export const PRAZO_FINALIDADE = { assistencial: 1, faturamento: 3, auditoria: 3, juridico: 5, pesquisa: 5, outros: 2 } as const;
const FINALIDADES = ['assistencial', 'faturamento', 'auditoria', 'juridico', 'pesquisa', 'outros'] as const;
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const local = z.string().trim().min(2).max(80);

export const consultaSchema = z.object({ prontuario: z.string().trim().min(1).max(40) });
export const volumeSchema = z.object({ prontuario: z.string().trim().min(1).max(40), local, observacao: z.string().trim().max(500).optional() });
export const localSchema = z.object({ local });
export const pedidoSchema = z.object({
  volume_id: z.string().uuid(), setor: z.string().trim().min(2).max(60), solicitante: z.string().trim().min(3).max(120),
  finalidade: z.enum(FINALIDADES), atendimento: z.string().trim().min(3).max(40).optional(), prazo: dia.optional(),
});
export const entregaSchema = z.object({ entregue_a: z.string().trim().min(3).max(120) });
export const devolucaoSchema = z.object({ local: local.optional() });
export const motivoSchema = z.object({ motivo: z.string().trim().min(10).max(500) });
export const localizadoSchema = z.object({ local, nota: z.string().trim().min(5).max(500) });
export const separacaoSchema = z.object({ data: dia.optional() });
export const loteSchema = z.object({ data: dia, setor: z.string().trim().min(2).max(60), solicitante: z.string().trim().min(3).max(120) });
export const listaSchema = z.object({ situacao: z.enum(['abertos', 'solicitado', 'entregue', 'atrasados', 'devolvido', 'todos']).default('abertos'), setor: z.string().trim().max(60).optional() });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}
async function evento(db: Db, ctx: Ctx, volumeId: string, kind: string, note: string | null, loanId: string | null = null) {
  await db.query(`INSERT INTO record_volume_events (tenant_id, volume_id, loan_id, kind, note, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
    [ctx.tenantId, volumeId, loanId, kind, note, ator(ctx)]);
}
async function paciente(db: Db, prontuario: string) {
  const { rows: [p] } = await db.query(`SELECT id, name, medical_record, birth_date FROM patients WHERE medical_record = upper($1)`, [prontuario]);
  if (!p) throw notFound('Paciente');
  return p;
}

const PEDIDO_SQL = `
  SELECT l.*, v.number, v.location, v.patient_id, p.name AS paciente, p.medical_record AS prontuario, a.protocol
    FROM record_loans l JOIN record_volumes v ON v.id = l.volume_id JOIN patients p ON p.id = v.patient_id
    LEFT JOIN appointments a ON a.id = l.appointment_id`;
function pedidoView(l: any, hoje: string, timezone: string) {
  const prazo = ymd(l.due_on);
  const aberto = l.status === 'solicitado' || l.status === 'entregue';
  const devolvidoEm = l.returned_at ? new Date(l.returned_at).toLocaleDateString('sv-SE', { timeZone: timezone }) : null;   // dia no fuso do hospital
  return {
    id: l.id, codigo: l.code, situacao: l.status, paciente: { nome: l.paciente, prontuario: l.prontuario }, volume: { id: l.volume_id, numero: l.number, local: l.location },
    setor: l.sector, solicitante: l.requester, finalidade: l.purpose, atendimento: l.protocol ?? null, autorizado_por: l.authorized_by, prazo,
    atrasado: aberto && l.status === 'entregue' && prazo < hoje, dias_atraso: aberto && l.status === 'entregue' && prazo < hoje
      ? Math.round((Date.parse(`${hoje}T12:00:00Z`) - Date.parse(`${prazo}T12:00:00Z`)) / 864e5) : 0,
    solicitado: { por: l.requested_by, em: l.requested_at }, entrega: l.delivered_at ? { por: l.delivered_by, a: l.delivered_to, em: l.delivered_at } : null,
    devolucao: l.returned_at ? { por: l.returned_by, em: l.returned_at, no_prazo: devolvidoEm! <= prazo } : null, motivo: l.closed_reason,
  };
}

export async function consultar(db: Db, ctx: Ctx, q: z.infer<typeof consultaSchema>) {
  const p = await paciente(db, q.prontuario);
  const hoje = hojeDe(ctx);
  const { rows: vs } = await db.query(`SELECT * FROM record_volumes WHERE patient_id = $1 ORDER BY number`, [p.id]);
  const volumes = [];
  for (const v of vs) {
    const { rows: [l] } = await db.query(`${PEDIDO_SQL} WHERE l.volume_id = $1 AND l.status IN ('solicitado','entregue')`, [v.id]);
    const { rows: ev } = await db.query(`SELECT kind, note, created_by, created_at FROM record_volume_events WHERE volume_id = $1 ORDER BY created_at DESC, id LIMIT 20`, [v.id]);
    volumes.push({ id: v.id, numero: v.number, local: v.location, situacao: v.status, observacao: v.notes, pedido_aberto: l ? pedidoView(l, hoje, ctx.timezone) : null,
      historico: ev.map((e: any) => ({ tipo: e.kind, nota: e.note, por: e.created_by, em: e.created_at })) });
  }
  return { paciente: { id: p.id, nome: p.name, prontuario: p.medical_record }, volumes };
}

export async function abrirVolume(db: Db, ctx: Ctx, b: z.infer<typeof volumeSchema>) {
  const p = await paciente(db, b.prontuario);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`same:${p.id}`]);
  const { rows: [m] } = await db.query(`SELECT coalesce(max(number), 0)::int AS n FROM record_volumes WHERE patient_id = $1`, [p.id]);
  if (m.n >= 99) throw new AppError(422, 'LIMITE_DE_VOLUMES', 'Limite de 99 volumes');
  const { rows: [v] } = await db.query(
    `INSERT INTO record_volumes (tenant_id, patient_id, number, location, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, p.id, m.n + 1, b.local, b.observacao ?? null, ator(ctx)]);
  await evento(db, ctx, v.id, 'abertura', `Volume ${m.n + 1} · ${b.local}`);
  await audit(db, ctx, { entity: 'record_volume', entityId: v.id, action: 'abertura', newStatus: 'arquivado', diff: { prontuario: p.medical_record, volume: m.n + 1, local: b.local } });
  return consultar(db, ctx, { prontuario: p.medical_record });
}

async function volume(db: Db, id: string) {
  const { rows: [v] } = await db.query(`SELECT v.*, p.medical_record FROM record_volumes v JOIN patients p ON p.id = v.patient_id WHERE v.id = $1 FOR UPDATE OF v`, [id]);
  if (!v) throw notFound('Volume');
  return v;
}

export async function mudarLocal(db: Db, ctx: Ctx, id: string, b: z.infer<typeof localSchema>) {
  const v = await volume(db, id);
  if (v.status !== 'arquivado') throw new AppError(409, 'VOLUME_FORA_DO_ARQUIVO', 'Só muda de local com o volume no arquivo');
  if (v.location === b.local) throw new AppError(422, 'MESMO_LOCAL', 'O volume já está nesse local');
  await db.query(`UPDATE record_volumes SET location = $2 WHERE id = $1`, [id, b.local]);
  await evento(db, ctx, id, 'mudanca_local', `${v.location} → ${b.local}`);
  return consultar(db, ctx, { prontuario: v.medical_record });
}

async function criarPedido(db: Db, ctx: Ctx, v: any, b: { setor: string; solicitante: string; finalidade: (typeof FINALIDADES)[number]; prazo?: string },
                           appointmentId: string | null) {
  const hoje = hojeDe(ctx);
  if (v.status === 'extraviado') throw new AppError(409, 'VOLUME_EXTRAVIADO', `O volume ${v.number} está extraviado`);
  const { rows: [aberto] } = await db.query(`SELECT code, sector FROM record_loans WHERE volume_id = $1 AND status IN ('solicitado','entregue')`, [v.id]);
  if (aberto) throw new AppError(409, 'VOLUME_JA_SOLICITADO', `O volume ${v.number} já está no pedido ${aberto.code} (${aberto.sector})`);
  let autorizado: string | null = null;
  if (b.finalidade === 'juridico' || b.finalidade === 'pesquisa') {
    if (ctx.role !== 'admin') throw new AppError(403, 'AUTORIZACAO_NECESSARIA', 'Pedido jurídico ou de pesquisa precisa de autorização do admin');
    autorizado = ator(ctx);
  }
  let prazo = somaDiasUteis(hoje, PRAZO_FINALIDADE[b.finalidade]);
  if (b.prazo) {
    const lim = new Date(`${hoje}T12:00:00Z`); lim.setUTCDate(lim.getUTCDate() + 30);
    if (b.prazo < hoje || b.prazo > lim.toISOString().slice(0, 10)) throw new AppError(422, 'PRAZO_INVALIDO', 'O prazo de devolução vai de hoje a 30 dias');
    prazo = b.prazo;
  }
  const codigo = await contador(db, ctx, 'SM');
  const { rows: [l] } = await db.query(
    `INSERT INTO record_loans (tenant_id, code, volume_id, sector, requester, purpose, appointment_id, authorized_by, due_on, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [ctx.tenantId, codigo, v.id, b.setor, b.solicitante, b.finalidade, appointmentId, autorizado, prazo, ator(ctx)]);
  await evento(db, ctx, v.id, 'solicitacao', `${codigo} · ${b.setor} (${b.solicitante}) · ${b.finalidade}`, l.id);
  await audit(db, ctx, { entity: 'record_loan', entityId: l.id, action: 'solicitacao', newStatus: 'solicitado',
                         diff: { codigo, prontuario: v.medical_record, volume: v.number, setor: b.setor, finalidade: b.finalidade, prazo } });
  return l.id as string;
}

export async function solicitar(db: Db, ctx: Ctx, b: z.infer<typeof pedidoSchema>) {
  const v = await volume(db, b.volume_id);
  let appointmentId: string | null = null;
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT id, patient_id FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw notFound('Atendimento');
    if (a.patient_id !== v.patient_id) throw new AppError(422, 'ATENDIMENTO_DE_OUTRO_PACIENTE', 'O atendimento é de outro paciente');
    appointmentId = a.id;
  }
  return obterPedido(db, ctx, await criarPedido(db, ctx, v, b, appointmentId));
}

export async function obterPedido(db: Db, ctx: Ctx, id: string) {
  const { rows: [l] } = await db.query(`${PEDIDO_SQL} WHERE l.id = $1`, [id]);
  if (!l) throw notFound('Pedido');
  return pedidoView(l, hojeDe(ctx), ctx.timezone);
}

async function pedido(db: Db, id: string) {
  const { rows: [l] } = await db.query(`SELECT * FROM record_loans WHERE id = $1 FOR UPDATE`, [id]);
  if (!l) throw notFound('Pedido');
  return l;
}
const exige = (l: any, st: string) => {
  if (l.status !== st) throw new AppError(409, 'SITUACAO_INVALIDA', `O pedido ${l.code} está ${l.status}`);
};

export async function entregar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof entregaSchema>) {
  const l = await pedido(db, id);
  exige(l, 'solicitado');
  const v = await volume(db, l.volume_id);
  if (v.status !== 'arquivado') throw new AppError(409, 'VOLUME_FORA_DO_ARQUIVO', `O volume está ${v.status}`);
  await db.query(`UPDATE record_loans SET status = 'entregue', delivered_by = $2, delivered_to = $3, delivered_at = now() WHERE id = $1`, [id, ator(ctx), b.entregue_a]);
  await db.query(`UPDATE record_volumes SET status = 'emprestado' WHERE id = $1`, [v.id]);
  await evento(db, ctx, v.id, 'entrega', `${l.code} · entregue a ${b.entregue_a} (${l.sector})`, id);
  await audit(db, ctx, { entity: 'record_loan', entityId: id, action: 'entrega', oldStatus: 'solicitado', newStatus: 'entregue', diff: b });
  return obterPedido(db, ctx, id);
}

export async function devolver(db: Db, ctx: Ctx, id: string, b: z.infer<typeof devolucaoSchema>) {
  const l = await pedido(db, id);
  exige(l, 'entregue');
  const v = await volume(db, l.volume_id);
  await db.query(`UPDATE record_loans SET status = 'devolvido', returned_by = $2, returned_at = now() WHERE id = $1`, [id, ator(ctx)]);
  await db.query(`UPDATE record_volumes SET status = 'arquivado', location = coalesce($2, location) WHERE id = $1`, [v.id, b.local ?? null]);
  const atraso = ymd(l.due_on) < hojeDe(ctx);
  await evento(db, ctx, v.id, 'devolucao', `${l.code}${atraso ? ' · com atraso' : ''}${b.local && b.local !== v.location ? ` · novo local ${b.local}` : ''}`, id);
  await audit(db, ctx, { entity: 'record_loan', entityId: id, action: 'devolucao', oldStatus: 'entregue', newStatus: 'devolvido', diff: { atraso, local: b.local ?? null } });
  return obterPedido(db, ctx, id);
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const l = await pedido(db, id);
  exige(l, 'solicitado');
  await db.query(`UPDATE record_loans SET status = 'cancelado', closed_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await evento(db, ctx, l.volume_id, 'cancelamento', `${l.code} · ${b.motivo}`, id);
  await audit(db, ctx, { entity: 'record_loan', entityId: id, action: 'cancelamento', oldStatus: 'solicitado', newStatus: 'cancelado', reason: b.motivo });
  return obterPedido(db, ctx, id);
}

export async function extravio(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const l = await pedido(db, id);
  exige(l, 'entregue');
  await db.query(`UPDATE record_loans SET status = 'extraviado', closed_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await db.query(`UPDATE record_volumes SET status = 'extraviado' WHERE id = $1`, [l.volume_id]);
  await evento(db, ctx, l.volume_id, 'extravio', `${l.code} · ${l.sector} · ${b.motivo}`, id);
  await audit(db, ctx, { entity: 'record_loan', entityId: id, action: 'extravio', oldStatus: 'entregue', newStatus: 'extraviado', reason: b.motivo });
  return obterPedido(db, ctx, id);
}

export async function localizado(db: Db, ctx: Ctx, volumeId: string, b: z.infer<typeof localizadoSchema>) {
  const v = await volume(db, volumeId);
  if (v.status !== 'extraviado') throw new AppError(409, 'VOLUME_NAO_EXTRAVIADO', 'O volume não está extraviado');
  await db.query(`UPDATE record_volumes SET status = 'arquivado', location = $2 WHERE id = $1`, [volumeId, b.local]);
  await evento(db, ctx, volumeId, 'localizado', `${b.nota} · arquivado em ${b.local}`);
  await audit(db, ctx, { entity: 'record_volume', entityId: volumeId, action: 'localizado', oldStatus: 'extraviado', newStatus: 'arquivado', reason: b.nota });
  return consultar(db, ctx, { prontuario: v.medical_record });
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const hoje = hojeDe(ctx);
  const sts = { abertos: ['solicitado', 'entregue'], atrasados: ['entregue'], todos: ['solicitado', 'entregue', 'devolvido', 'cancelado', 'extraviado'] }[q.situacao as string] ?? [q.situacao];
  const { rows } = await db.query(
    `${PEDIDO_SQL} WHERE l.status = ANY($1) AND ($2::boolean IS NOT TRUE OR l.due_on < $3::date) AND ($4::text IS NULL OR l.sector ILIKE $4)
     ORDER BY (l.status = 'entregue' AND l.due_on < $3::date) DESC, l.status = 'solicitado' DESC, l.due_on, l.requested_at DESC LIMIT 300`,
    [sts, q.situacao === 'atrasados', hoje, q.setor || null]);
  return { pedidos: rows.map((r: any) => pedidoView(r, hoje, ctx.timezone)) };
}

/** Volumes a separar para a agenda do dia: o volume mais recente de cada paciente agendado. */
export async function separacao(db: Db, ctx: Ctx, q: z.infer<typeof separacaoSchema>) {
  const data = q.data ?? somaDiasUteis(hojeDe(ctx), 1);
  const { rows } = await db.query(
    `SELECT DISTINCT ON (a.patient_id) a.id AS appointment_id, a.protocol, a.start_at, p.name, p.medical_record, pr.name AS procedimento,
            v.id AS volume_id, v.number, v.location, v.status AS volume_status,
            (SELECT l.code || '|' || l.status || '|' || l.sector FROM record_loans l WHERE l.volume_id = v.id AND l.status IN ('solicitado','entregue')) AS pedido
       FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
       JOIN LATERAL (SELECT * FROM record_volumes v WHERE v.patient_id = a.patient_id ORDER BY v.number DESC LIMIT 1) v ON true
      WHERE (a.start_at AT TIME ZONE $2)::date = $1 AND a.status IN ('agendado','confirmado','em_atendimento')
      ORDER BY a.patient_id, a.start_at`, [data, ctx.timezone]);
  const itens = rows.sort((x: any, y: any) => +new Date(x.start_at) - +new Date(y.start_at)).map((r: any) => {
    const [codigo, situacao, setor] = r.pedido ? r.pedido.split('|') : [null, null, null];
    return { atendimento: r.protocol, inicio: r.start_at, paciente: r.name, prontuario: r.medical_record, procedimento: r.procedimento,
             volume: { id: r.volume_id, numero: r.number, local: r.location, situacao: r.volume_status },
             pedido: codigo ? { codigo, situacao, setor } : null, a_separar: r.volume_status === 'arquivado' && !codigo };
  });
  return { data, itens, a_separar: itens.filter((i) => i.a_separar).length };
}

export async function pedirLote(db: Db, ctx: Ctx, b: z.infer<typeof loteSchema>) {
  const { itens } = await separacao(db, ctx, { data: b.data });
  const criados: string[] = [];
  for (const i of itens.filter((x) => x.a_separar)) {
    const v = await volume(db, i.volume.id);
    const { rows: [a] } = await db.query(`SELECT id FROM appointments WHERE protocol = $1`, [i.atendimento]);
    const prazo = somaDiasUteis(b.data, PRAZO_FINALIDADE.assistencial);
    const id = await criarPedido(db, ctx, v, { setor: b.setor, solicitante: b.solicitante, finalidade: 'assistencial', prazo: prazo }, a.id);
    criados.push((await obterPedido(db, ctx, id)).codigo);
  }
  return { criados, ...(await separacao(db, ctx, { data: b.data })) };
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const { rows: [v] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'arquivado')::int AS arquivados, count(*) FILTER (WHERE status = 'emprestado')::int AS emprestados,
            count(*) FILTER (WHERE status = 'extraviado')::int AS extraviados FROM record_volumes`);
  const { rows: [l] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'solicitado')::int AS a_separar, count(*) FILTER (WHERE status = 'entregue' AND due_on < $1)::int AS atrasados,
            count(*) FILTER (WHERE status = 'devolvido' AND returned_at > now() - interval '30 days')::int AS devolvidos_30d,
            count(*) FILTER (WHERE status = 'devolvido' AND returned_at > now() - interval '30 days' AND (returned_at AT TIME ZONE $2)::date <= due_on)::int AS no_prazo_30d
       FROM record_loans`, [hoje, ctx.timezone]);
  const { rows: setores } = await db.query(
    `SELECT sector, count(*)::int AS emprestados, count(*) FILTER (WHERE due_on < $1)::int AS atrasados FROM record_loans
      WHERE status = 'entregue' GROUP BY 1 ORDER BY 3 DESC, 2 DESC`, [hoje]);
  const { rows: extr } = await db.query(
    `SELECT v.id, v.number, p.name, p.medical_record, (SELECT l.code || ' · ' || l.sector FROM record_loans l WHERE l.volume_id = v.id AND l.status = 'extraviado' ORDER BY l.updated_at DESC LIMIT 1) AS pedido
       FROM record_volumes v JOIN patients p ON p.id = v.patient_id WHERE v.status = 'extraviado' ORDER BY v.updated_at DESC`);
  return {
    volumes: v, a_separar: l.a_separar, atrasados: l.atrasados,
    devolucao_no_prazo_pct: l.devolvidos_30d ? Math.round((l.no_prazo_30d / l.devolvidos_30d) * 1000) / 10 : null,
    por_setor: setores.map((s: any) => ({ setor: s.sector, emprestados: s.emprestados, atrasados: s.atrasados })),
    extraviados: extr.map((x: any) => ({ volume_id: x.id, numero: x.number, paciente: x.name, prontuario: x.medical_record, pedido: x.pedido })),
  };
}
