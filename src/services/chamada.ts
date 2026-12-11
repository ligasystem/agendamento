/**
 * Painel de chamada (ADR-099).
 *  - Chegada: a recepção gera a senha do dia para um agendamento de hoje (agendado ou confirmado): N012, ou P013 no
 *    atendimento prioritário (Lei 10.048/2000: pessoa com deficiência, idoso de 60 anos ou mais, gestante, lactante,
 *    pessoa com criança de colo e obeso; Estatuto da Pessoa Idosa, art. 3º, § 2º: maiores de 80 anos antes dos demais
 *    idosos). A idade vem do cadastro; os outros motivos a recepção marca.
 *  - Chamar o próximo de uma sala: prioridade (80+, depois os prioritários), depois o horário marcado, depois a chegada.
 *    Rechamar conta as chamadas; quem não aparece fica "ausente" e pode voltar à fila.
 *  - Iniciar o atendimento põe o agendamento em atendimento (as regras da agenda continuam valendo).
 *  - A TV abre /painel/<token> sem login e sem script (atualiza sozinha): senha, sala e, se o painel permitir, o primeiro
 *    nome e a inicial do sobrenome. Painel criado e revogado pelo admin; o token só aparece na criação.
 *  - Espera: da chegada à primeira chamada, por sala, no dia.
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { changeStatus } from './appointments.js';
import { diaIso } from './atestados.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;

export const MOTIVOS = {
  idoso_80: 'Pessoa idosa com 80 anos ou mais', idoso_60: 'Pessoa idosa (60 anos ou mais)', gestante: 'Gestante', lactante: 'Lactante',
  crianca_colo: 'Pessoa com criança de colo', deficiencia: 'Pessoa com deficiência (inclui TEA)', obesidade: 'Pessoa obesa',
} as const;
type Motivo = keyof typeof MOTIVOS;
export const SITUACOES = ['aguardando', 'chamado', 'em_atendimento', 'ausente', 'cancelado'] as const;
/** Chamadas que aparecem na TV: as das últimas 3 horas; a mais recente pisca por 30 s. */
export const TV_HORAS = 3;

const uuid = z.string().uuid();
export const chegadaSchema = z.object({
  protocolo: z.string().trim().min(3).max(40),
  prioridade: z.enum(['gestante', 'lactante', 'crianca_colo', 'deficiencia', 'obesidade']).optional(),
}).strict();
export const filaSchema = z.object({ sala_id: uuid.optional(), data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
export const proximoSchema = z.object({ sala_id: uuid }).strict();
export const chamarSchema = z.object({ sala_id: uuid.optional() }).strict();
export const cancelarSchema = z.object({ motivo: z.string().trim().min(3).max(200) });
export const painelSchema = z.object({
  nome: z.string().trim().min(2).max(80),
  salas: z.array(uuid).max(50).default([]),
  mostrar_nome: z.boolean().default(false),
}).strict();

const idade = (nasc: string | null, hoje: string) => {
  if (!nasc) return null;
  const [a, m, d] = nasc.split('-').map(Number), [ha, hm, hd] = hoje.split('-').map(Number);
  return ha - a - (hm < m || (hm === m && hd < d) ? 1 : 0);
};
/** "Maria Aparecida da Silva" → "Maria S." (TV, quando o painel mostra nome). */
export const nomeTv = (nome: string) => {
  const p = nome.trim().split(/\s+/).filter((x) => !/^(da|de|do|das|dos|e)$/i.test(x));
  return p.length > 1 ? `${p[0]} ${p[p.length - 1][0].toUpperCase()}.` : p[0];
};

const SQL = `SELECT q.*, p.name AS paciente, p.medical_record, a.protocol, a.start_at, a.status AS ag_status, pr.name AS procedimento,
                    r.name AS sala, cr.name AS sala_chamada
               FROM queue_tickets q JOIN patients p ON p.id = q.patient_id JOIN appointments a ON a.id = q.appointment_id
               JOIN procedures pr ON pr.id = a.procedure_id JOIN rooms r ON r.id = q.room_id LEFT JOIN rooms cr ON cr.id = q.called_room_id`;
const minutos = (de: Date | string | null, ate: Date | string | null) => (de && ate ? Math.max(0, Math.round((new Date(ate).getTime() - new Date(de).getTime()) / 60_000)) : null);
const view = (q: any) => ({
  id: q.id as string, senha: q.code as string, dia: q.day as string,
  situacao: (q.status === 'em_atendimento' && q.ag_status === 'realizado' ? 'concluido' : q.status) as (typeof SITUACOES)[number] | 'concluido',
  prioridade: q.priority as number, motivo_prioridade: q.priority_reason as Motivo | null,
  paciente: { nome: q.paciente as string, prontuario: q.medical_record as string },
  agendamento: { id: q.appointment_id as string, protocolo: q.protocol as string, inicio: q.start_at as Date, situacao: q.ag_status as string, procedimento: q.procedimento as string },
  sala: { id: q.room_id as string, nome: q.sala as string },
  chamada: q.called_at ? { em: q.called_at as Date, primeira_em: q.first_called_at as Date, sala: q.sala_chamada as string, vezes: q.call_count as number, por: q.called_by as string } : null,
  chegada_em: q.arrived_at as Date, inicio_atendimento_em: q.served_at as Date | null,
  espera_min: minutos(q.arrived_at, q.first_called_at ?? (q.status === 'aguardando' ? new Date() : q.served_at)),
  cancelamento: q.cancelled_at ? { em: q.cancelled_at, por: q.cancelled_by, motivo: q.cancel_reason } : null,
});
export type Senha = ReturnType<typeof view>;

export async function ver(db: Db, id: string) {
  const { rows: [q] } = await db.query(`${SQL} WHERE q.id = $1`, [id]);
  if (!q) throw notFound('Senha');
  return view(q);
}

// ---------------------------------------------------------------- chegada
export async function chegada(db: Db, ctx: Ctx, b: z.infer<typeof chegadaSchema>) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.status, a.start_at, a.room_id, a.patient_id, p.birth_date
       FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE a.protocol = $1`, [b.protocolo]);
  if (!a) throw notFound('Agendamento');
  const hoje = diaIso(new Date(), ctx.timezone);
  if (diaIso(a.start_at, ctx.timezone) !== hoje) throw new AppError(422, 'NAO_E_HOJE', 'A senha é para um agendamento de hoje');
  if (!['agendado', 'confirmado'].includes(a.status)) throw new AppError(422, 'AGENDAMENTO_INATIVO', `O agendamento está "${a.status}"`);
  const { rows: [ja] } = await db.query(`SELECT code FROM queue_tickets WHERE appointment_id = $1 AND status <> 'cancelado'`, [a.id]);
  if (ja) throw new AppError(409, 'JA_TEM_SENHA', `O paciente já tem a senha ${ja.code}`);
  const anos = idade(a.birth_date, hoje);
  const motivo: Motivo | null = anos !== null && anos >= 80 ? 'idoso_80' : b.prioridade ?? (anos !== null && anos >= 60 ? 'idoso_60' : null);
  const prioridade = motivo === 'idoso_80' ? 2 : motivo ? 1 : 0;
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('senha:' || $1 || ':' || $2))`, [ctx.tenantId, hoje]);
  const { rows: [n] } = await db.query(`SELECT coalesce(max(seq), 0) + 1 AS n FROM queue_tickets WHERE day = $1`, [hoje]);
  if (n.n > 9999) throw new AppError(422, 'LIMITE_DE_SENHAS', 'Limite de senhas do dia');
  const code = `${prioridade ? 'P' : 'N'}${String(n.n).padStart(3, '0')}`;
  const { rows: [q] } = await db.query(
    `INSERT INTO queue_tickets (tenant_id, day, seq, code, appointment_id, patient_id, room_id, priority, priority_reason, checked_in_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [ctx.tenantId, hoje, n.n, code, a.id, a.patient_id, a.room_id, prioridade, motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'queue_ticket', entityId: q.id, action: 'chegada', newStatus: 'aguardando',
    diff: { senha: code, protocolo: a.protocol, prioridade: motivo } });
  return ver(db, q.id);
}

// ---------------------------------------------------------------- fila e chamada
export async function fila(db: Db, ctx: Ctx, q: z.infer<typeof filaSchema>) {
  const dia = q.data ?? diaIso(new Date(), ctx.timezone);
  const { rows } = await db.query(
    `${SQL} WHERE q.day = $1 AND ($2::uuid IS NULL OR q.room_id = $2 OR q.called_room_id = $2)
      ORDER BY CASE q.status WHEN 'chamado' THEN 0 WHEN 'aguardando' THEN 1 WHEN 'em_atendimento' THEN 2 WHEN 'ausente' THEN 3 ELSE 4 END,
               q.priority DESC, a.start_at, q.arrived_at LIMIT 500`, [dia, q.sala_id ?? null]);
  const senhas = rows.map(view);
  const esperas = senhas.filter((s) => s.chamada).map((s) => s.espera_min!).sort((x, y) => x - y);
  return {
    dia, senhas,
    resumo: {
      aguardando: senhas.filter((s) => s.situacao === 'aguardando').length,
      chamados: senhas.filter((s) => s.situacao === 'chamado').length,
      em_atendimento: senhas.filter((s) => s.situacao === 'em_atendimento').length,
      ausentes: senhas.filter((s) => s.situacao === 'ausente').length,
      espera_media_min: esperas.length ? Math.round(esperas.reduce((x, y) => x + y, 0) / esperas.length) : null,
      espera_mediana_min: esperas.length ? esperas[Math.floor((esperas.length - 1) / 2)] : null,
      espera_maxima_min: esperas.length ? esperas[esperas.length - 1] : null,
    },
  };
}

async function sala(db: Db, id: string) {
  const { rows: [r] } = await db.query(`SELECT id, name, active FROM rooms WHERE id = $1`, [id]);
  if (!r || !r.active) throw notFound('Sala');
  return r as { id: string; name: string };
}

export async function chamar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof chamarSchema>) {
  const { rows: [q] } = await db.query(`SELECT * FROM queue_tickets WHERE id = $1 FOR UPDATE`, [id]);
  if (!q) throw notFound('Senha');
  if (!['aguardando', 'chamado', 'ausente'].includes(q.status)) throw new AppError(409, 'TRANSICAO_INVALIDA', `A senha está "${q.status}"`);
  if (q.day !== diaIso(new Date(), ctx.timezone)) throw new AppError(409, 'SENHA_DE_OUTRO_DIA', 'A senha é de outro dia');
  const s = await sala(db, b.sala_id ?? q.room_id);
  await db.query(
    `UPDATE queue_tickets SET status = 'chamado', called_at = now(), first_called_at = coalesce(first_called_at, now()), called_by = $2,
            called_room_id = $3, call_count = call_count + 1 WHERE id = $1`, [id, ator(ctx), s.id]);
  await audit(db, ctx, { entity: 'queue_ticket', entityId: id, action: q.status === 'chamado' ? 'rechamada' : 'chamada', oldStatus: q.status, newStatus: 'chamado',
    diff: { sala: s.name, vez: q.call_count + 1 } });
  return ver(db, id);
}

/** Próximo da sala: prioridade (80+, depois os prioritários), depois o horário marcado, depois a chegada. */
export async function proximo(db: Db, ctx: Ctx, b: z.infer<typeof proximoSchema>) {
  const s = await sala(db, b.sala_id);
  const { rows: [q] } = await db.query(
    `SELECT q.id FROM queue_tickets q JOIN appointments a ON a.id = q.appointment_id
      WHERE q.day = $1 AND q.room_id = $2 AND q.status = 'aguardando'
      ORDER BY q.priority DESC, a.start_at, q.arrived_at LIMIT 1 FOR UPDATE OF q SKIP LOCKED`, [diaIso(new Date(), ctx.timezone), s.id]);
  if (!q) throw new AppError(404, 'FILA_VAZIA', `Ninguém aguardando para ${s.name}`);
  return chamar(db, ctx, q.id, { sala_id: s.id });
}

export async function iniciar(db: Db, ctx: Ctx, id: string) {
  const { rows: [q] } = await db.query(`SELECT q.*, a.status AS ag_status FROM queue_tickets q JOIN appointments a ON a.id = q.appointment_id WHERE q.id = $1 FOR UPDATE OF q`, [id]);
  if (!q) throw notFound('Senha');
  if (!['aguardando', 'chamado'].includes(q.status)) throw new AppError(409, 'TRANSICAO_INVALIDA', `A senha está "${q.status}"`);
  if (['agendado', 'confirmado'].includes(q.ag_status)) await changeStatus(db, ctx, q.appointment_id, { status: 'em_atendimento' } as any);
  await db.query(`UPDATE queue_tickets SET status = 'em_atendimento', served_at = now() WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'queue_ticket', entityId: id, action: 'inicio', oldStatus: q.status, newStatus: 'em_atendimento' });
  return ver(db, id);
}

async function mudar(db: Db, ctx: Ctx, id: string, de: string[], para: string, acao: string, motivo?: string) {
  const { rows: [q] } = await db.query(`SELECT status FROM queue_tickets WHERE id = $1 FOR UPDATE`, [id]);
  if (!q) throw notFound('Senha');
  if (!de.includes(q.status)) throw new AppError(409, 'TRANSICAO_INVALIDA', `A senha está "${q.status}"`);
  if (para === 'cancelado') await db.query(`UPDATE queue_tickets SET status = 'cancelado', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), motivo]);
  else await db.query(`UPDATE queue_tickets SET status = $2 WHERE id = $1`, [id, para]);
  await audit(db, ctx, { entity: 'queue_ticket', entityId: id, action: acao, oldStatus: q.status, newStatus: para, reason: motivo });
  return ver(db, id);
}
export const ausente = (db: Db, ctx: Ctx, id: string) => mudar(db, ctx, id, ['chamado'], 'ausente', 'ausente');
export const voltar = (db: Db, ctx: Ctx, id: string) => mudar(db, ctx, id, ['ausente'], 'aguardando', 'volta_a_fila');
export const cancelar = (db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) =>
  mudar(db, ctx, id, ['aguardando', 'chamado', 'ausente'], 'cancelado', 'cancelamento', b.motivo);

/** A senha de hoje do paciente (portal). */
export async function doPacienteHoje(db: Db, ctx: Ctx, patientId: string) {
  const { rows } = await db.query(`${SQL} WHERE q.patient_id = $1 AND q.day = $2 AND q.status <> 'cancelado' ORDER BY q.seq`,
    [patientId, diaIso(new Date(), ctx.timezone)]);
  return rows.map(view);
}

// ---------------------------------------------------------------- painéis de TV
const painelView = (p: any) => ({ id: p.id as string, nome: p.name as string, salas: p.room_ids as string[], mostrar_nome: p.show_name as boolean,
  criado_por: p.created_by as string, criado_em: p.created_at as Date, revogado: p.revoked_at ? { em: p.revoked_at, por: p.revoked_by } : null });
export async function paineis(db: Db) {
  const { rows } = await db.query(`SELECT * FROM call_panels ORDER BY revoked_at NULLS FIRST, created_at DESC LIMIT 100`);
  return { paineis: rows.map(painelView) };
}
export async function criarPainel(db: Db, ctx: Ctx, b: z.infer<typeof painelSchema>, base: string) {
  if (b.salas.length) {
    const { rows: [c] } = await db.query(`SELECT count(*)::int AS n FROM rooms WHERE id = ANY($1::uuid[]) AND active`, [b.salas]);
    if (c.n !== new Set(b.salas).size) throw notFound('Sala');
  }
  const token = randomBytes(24).toString('base64url');
  const { rows: [p] } = await db.query(
    `INSERT INTO call_panels (tenant_id, name, room_ids, show_name, token_hash, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [ctx.tenantId, b.nome, [...new Set(b.salas)], b.mostrar_nome, sha(token), ator(ctx)]);
  await audit(db, ctx, { entity: 'call_panel', entityId: p.id, action: 'inclusao', diff: { nome: b.nome, salas: b.salas.length, mostrar_nome: b.mostrar_nome } });
  return { ...painelView(p), link: `${base}/painel/${token}` };
}
export async function revogarPainel(db: Db, ctx: Ctx, id: string) {
  const { rows: [p] } = await db.query(`SELECT revoked_at FROM call_panels WHERE id = $1 FOR UPDATE`, [id]);
  if (!p) throw notFound('Painel');
  if (p.revoked_at) throw new AppError(409, 'JA_REVOGADO', 'O painel já foi revogado');
  await db.query(`UPDATE call_panels SET revoked_at = now(), revoked_by = $2 WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'call_panel', entityId: id, action: 'revogacao' });
  const { rows: [r] } = await db.query(`SELECT * FROM call_panels WHERE id = $1`, [id]);
  return painelView(r);
}

/** Do token do link ao painel (página pública da TV). */
export async function localizarPainel(db: Db, token: string) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM call_panel_lookup($1)`, [sha(token)]);
  return (r ?? null) as { panel_id: string; tenant_id: string } | null;
}
/** O que a TV mostra: só a senha, a sala e (se o painel permitir) "Maria S."; nada de procedimento ou prontuário. */
export async function tela(db: Db, panelId: string) {
  const { rows: [p] } = await db.query(
    `SELECT c.*, t.name AS hospital, t.timezone FROM call_panels c JOIN tenants t ON t.id = c.tenant_id WHERE c.id = $1`, [panelId]);
  const hoje = diaIso(new Date(), p.timezone);
  const { rows } = await db.query(
    `SELECT q.code, q.called_at, q.call_count, pt.name, cr.name AS sala FROM queue_tickets q JOIN patients pt ON pt.id = q.patient_id
       JOIN rooms cr ON cr.id = q.called_room_id
      WHERE q.day = $1 AND q.status = 'chamado' AND q.called_at > now() - make_interval(hours => $2)
        AND (cardinality($3::uuid[]) = 0 OR q.called_room_id = ANY($3::uuid[]))
      ORDER BY q.called_at DESC LIMIT 7`, [hoje, TV_HORAS, p.room_ids]);
  return {
    hospital: p.hospital as string, painel: p.name as string, tz: p.timezone as string,
    chamadas: rows.map((r: any) => ({ senha: r.code as string, sala: r.sala as string, nome: p.show_name ? nomeTv(r.name) : null,
                                      em: r.called_at as Date, vezes: r.call_count as number })),
  };
}
