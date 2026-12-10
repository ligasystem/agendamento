/**
 * Teleconsulta (ADR-089).
 *  - Uma consulta agendada (ou confirmada, ainda por vir) vira teleconsulta pela recepção: sala de vídeo com nome
 *    imprevisível no Jitsi (gratuito; o hospital pode trocar por um servidor próprio) e link do paciente com token de
 *    192 bits (só o hash fica no banco). O link vai ao LigaZap no evento appointment.telehealth (é parte do atendimento,
 *    não mensagem não essencial); sem WhatsApp, a recepção copia e envia. Reenviar gera outro token e invalida o anterior.
 *  - Página pública do link (sem login): mostra a consulta e o termo; o paciente (ou responsável) aceita com o nome, e o
 *    aceite fica registrado com a versão e o hash do texto, data, IP e navegador (Resolução CFM 2.314/2022). A sala só
 *    abre de 30 min antes do início até 2 h depois do fim.
 *  - Médico: "entrar" abre a sala e põe a consulta em atendimento; "encerrar" registra se foi realizada (exige o aceite
 *    do paciente) e dá baixa na consulta, que segue o caminho normal (faturamento, eventos). Cancelar volta a presencial.
 *  - Aviso: sem consulta presencial com o mesmo profissional nos últimos 180 dias (seguimento de doença crônica, CFM).
 *  - Cancelar, reagendar ou registrar falta na consulta cancela junto a teleconsulta ainda não iniciada (no mesmo UPDATE
 *    que libera a consulta, em appointments.ts).
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { enqueue } from './outbox.js';
import { changeStatus, getAppointment, webhookData } from './appointments.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ABRE_ANTES_MIN = 30, FECHA_DEPOIS_MIN = 120, PRESENCIAL_DIAS = 180;

export const TERMO_PADRAO = [
  'Termo de consentimento para teleconsulta.',
  'Concordo em ser atendido(a) por teleconsulta, por vídeo, conforme a Resolução CFM nº 2.314/2022.',
  'Fui informado(a) de que o atendimento a distância tem limitações, porque não há exame físico presencial, e de que o médico pode indicar uma consulta presencial a qualquer momento.',
  'Posso recusar a teleconsulta e pedir o atendimento presencial.',
  'Os dados do atendimento ficam no meu prontuário, guardados com sigilo, conforme a Lei Geral de Proteção de Dados (Lei 13.709/2018).',
  'A videochamada não é gravada. Estou em local reservado, e quem me acompanha tem a minha autorização.',
].join('\n');

export const configSchema = z.object({
  url_base: z.string().trim().transform((u) => u.replace(/\/+$/, '').replace(/^https?:\/\/[^/]+/i, (h) => h.toLowerCase()))
    .pipe(z.string().regex(/^https:\/\/[a-z0-9.-]+(:\d{2,5})?(\/[A-Za-z0-9._~-]+)*$/, 'endereço https do servidor de vídeo (ex.: https://meet.jit.si)')).optional(),
  termo: z.string().trim().min(50).max(4000).optional(),
});
export const criarSchema = z.object({ protocolo: z.string().trim().min(3).max(40), enviar_link: z.boolean().default(true) });
export const listaSchema = z.object({ dia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
export const encerrarSchema = z.object({ realizada: z.boolean(), observacao: z.string().trim().max(500).optional() });
export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });
export const aceiteSchema = z.object({ nome: z.string().trim().min(3).max(100), aceito: z.literal('sim') });

// ---------------------------------------------------------------- configuração

async function lerConfig(db: Db, ctx: Pick<Ctx, 'tenantId'>) {
  const { rows: [c] } = await db.query(`SELECT * FROM tenant_telehealth WHERE tenant_id = $1`, [ctx.tenantId]);
  return { url_base: c?.base_url ?? 'https://meet.jit.si', termo: c?.consent_text ?? TERMO_PADRAO, versao: c?.consent_version ?? 1,
           atualizado_por: c?.updated_by ?? null, atualizado_em: c?.updated_at ?? null };
}
export const verConfig = (db: Db, ctx: Ctx) => lerConfig(db, ctx);

export async function salvarConfig(db: Db, ctx: Ctx, b: z.infer<typeof configSchema>) {
  const a = await lerConfig(db, ctx);
  const termo = b.termo ?? a.termo, url = b.url_base ?? a.url_base;
  const versao = termo !== a.termo ? a.versao + 1 : a.versao;
  await db.query(
    `INSERT INTO tenant_telehealth (tenant_id, base_url, consent_text, consent_version, updated_by) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id) DO UPDATE SET base_url = $2, consent_text = $3, consent_version = $4, updated_by = $5, updated_at = now()`,
    [ctx.tenantId, url, termo, versao, ator(ctx)]);
  await audit(db, ctx, { entity: 'telehealth_config', entityId: ctx.tenantId, action: 'atualizacao',
                         diff: { url_base: { antes: a.url_base, depois: url }, termo_versao: { antes: a.versao, depois: versao } } });
  return lerConfig(db, ctx);
}

// ---------------------------------------------------------------- sessões

const SESSAO_SQL = `
  SELECT s.*, a.protocol, a.status AS a_status, a.start_at, a.end_at, a.patient_id, a.professional_id, a.type AS a_tipo,
         p.name AS paciente, p.medical_record, pf.name AS profissional
    FROM telehealth_sessions s JOIN appointments a ON a.id = s.appointment_id JOIN patients p ON p.id = a.patient_id
    LEFT JOIN professionals pf ON pf.id = a.professional_id`;
const sala = (s: any) => `${s.base_url}/${s.room_name}`;
const comNome = (url: string, nome: string) => `${url}#userInfo.displayName=${encodeURIComponent(JSON.stringify(nome))}&config.prejoinPageEnabled=true`;
const janela = (s: any) => ({ abre: new Date(new Date(s.start_at).getTime() - ABRE_ANTES_MIN * 60_000), fecha: new Date(new Date(s.end_at).getTime() + FECHA_DEPOIS_MIN * 60_000) });

function visao(s: any) {
  const j = janela(s);
  return {
    id: s.id, situacao: s.status, consulta: { id: s.appointment_id, protocolo: s.protocol, situacao: s.a_status, inicio: s.start_at, fim: s.end_at },
    paciente: { nome: s.paciente, prontuario: s.medical_record }, profissional: s.profissional,
    sala: { abre: j.abre, fecha: j.fecha, link_medico: comNome(sala(s), s.profissional ?? 'Médico') },
    consentimento: s.consented_at ? { em: s.consented_at, nome: s.consent_name, versao: s.consent_version, ip: s.consent_ip } : null,
    paciente_entrou_em: s.patient_joined_at, medico_entrou_em: s.doctor_joined_at, link_enviado_em: s.link_sent_at,
    encerramento: s.ended_at ? { em: s.ended_at, por: s.ended_by, realizada: s.completed, observacao: s.end_note } : null,
    cancelamento: s.cancel_reason, criada_por: s.created_by, criada_em: s.created_at,
  };
}

async function sessao(db: Db, id: string, travar = false) {
  const { rows: [s] } = await db.query(`${SESSAO_SQL} WHERE s.id = $1${travar ? ' FOR UPDATE OF s' : ''}`, [id]);
  if (!s) throw notFound('Teleconsulta');
  return s;
}

/** Novo token do paciente: devolve o link e grava só o hash. */
async function novoLink(db: Db, id: string, base: string) {
  const token = randomBytes(24).toString('base64url');
  await db.query(`UPDATE telehealth_sessions SET token_hash = $2 WHERE id = $1`, [id, sha(token)]);
  return `${base}/tele/${token}`;
}

async function enviar(db: Db, ctx: Ctx, s: any, link: string) {
  const dto = await getAppointment(db, ctx, s.appointment_id);
  if (!dto._internal.phone) return { enviado: false, aviso: 'Paciente sem WhatsApp no cadastro: copie o link e envie por outro canal' };
  const mensagem = [`📹 *Teleconsulta* com ${dto.profissional?.nome ?? 'o médico'}`, `📅 ${dto.dia_semana}, ${dto.inicio_local}`,
    `🔖 Protocolo: *${dto.protocolo}*`, '', `Entre pelo link (abre 30 min antes): ${link}`,
    'Antes de entrar, você lê e aceita o termo da teleconsulta. Use fone de ouvido e fique num local reservado.'].join('\n');
  await enqueue(db, ctx.tenantId, 'appointment.telehealth', webhookData(dto, { teleconsulta: { link, abre_em: janela(s).abre }, mensagem_whatsapp: mensagem }));
  await db.query(`UPDATE telehealth_sessions SET link_sent_at = now() WHERE id = $1`, [s.id]);
  return { enviado: true, aviso: null };
}

export async function criar(db: Db, ctx: Ctx, b: z.infer<typeof criarSchema>, baseUrl: string) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.type, a.status, a.end_at, a.patient_id, a.professional_id FROM appointments a WHERE a.protocol = $1 FOR UPDATE`, [b.protocolo]);
  if (!a) throw notFound('Agendamento');
  if (a.type !== 'consulta') throw new AppError(422, 'SO_CONSULTA', 'Teleconsulta é só para consultas');
  if (!['agendado', 'confirmado'].includes(a.status)) throw new AppError(409, 'CONSULTA_NAO_AGENDADA', `A consulta está ${a.status}`);
  if (new Date(a.end_at).getTime() < Date.now()) throw new AppError(422, 'CONSULTA_PASSADA', 'A consulta já terminou');
  if ((await db.query(`SELECT 1 FROM telehealth_sessions WHERE appointment_id = $1 AND status <> 'cancelada'`, [a.id])).rowCount)
    throw new AppError(409, 'JA_E_TELECONSULTA', 'Essa consulta já é teleconsulta');
  const c = await lerConfig(db, ctx);
  const { rows: [s] } = await db.query(
    `INSERT INTO telehealth_sessions (tenant_id, appointment_id, room_name, base_url, token_hash, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, a.id, `ls-${randomBytes(12).toString('hex')}`, c.url_base, sha(randomBytes(24).toString('hex')), ator(ctx)]);
  const link = await novoLink(db, s.id, baseUrl);
  const avisos: string[] = [];
  if (a.professional_id) {
    const { rows: [pr] } = await db.query(
      `SELECT EXISTS (SELECT 1 FROM appointments x WHERE x.patient_id = $1 AND x.professional_id = $2 AND x.status = 'realizado'
                        AND x.start_at >= now() - make_interval(days => $3)
                        AND NOT EXISTS (SELECT 1 FROM telehealth_sessions t WHERE t.appointment_id = x.id AND t.status = 'encerrada')) AS ok`,
      [a.patient_id, a.professional_id, PRESENCIAL_DIAS]);
    if (!pr.ok) avisos.push(`Sem consulta presencial com esse profissional nos últimos ${PRESENCIAL_DIAS} dias: no seguimento de doença crônica, o CFM pede consulta presencial nesse intervalo`);
  }
  const env = b.enviar_link ? await enviar(db, ctx, await sessao(db, s.id), link) : { enviado: false, aviso: null };
  if (env.aviso) avisos.push(env.aviso);
  await audit(db, ctx, { entity: 'telehealth_session', entityId: s.id, action: 'inclusao', newStatus: 'agendada',
                         diff: { protocolo: b.protocolo, link_enviado: env.enviado } });
  return { ...visao(await sessao(db, s.id)), link_paciente: link, link_enviado: env.enviado, avisos };
}

export async function reenviar(db: Db, ctx: Ctx, id: string, baseUrl: string) {
  const s = await sessao(db, id, true);
  if (s.status !== 'agendada' && s.status !== 'em_andamento') throw new AppError(409, 'TELECONSULTA_ENCERRADA', `A teleconsulta está ${s.status}`);
  const link = await novoLink(db, id, baseUrl);
  const env = await enviar(db, ctx, s, link);
  await audit(db, ctx, { entity: 'telehealth_session', entityId: id, action: 'novo_link', diff: { enviado: env.enviado } });
  return { ...visao(await sessao(db, id)), link_paciente: link, link_enviado: env.enviado, avisos: env.aviso ? [env.aviso] : [] };
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(
    `${SESSAO_SQL} WHERE (a.start_at AT TIME ZONE $2)::date = $1::date ORDER BY a.start_at, s.created_at`, [q.dia, ctx.timezone]);
  const v = rows.map(visao);
  return { dia: q.dia, resumo: { total: v.filter((x) => x.situacao !== 'cancelada').length, com_aceite: v.filter((x) => x.consentimento && x.situacao !== 'cancelada').length,
                                  realizadas: v.filter((x) => x.encerramento?.realizada).length }, teleconsultas: v };
}

export async function ver(db: Db, id: string) { return visao(await sessao(db, id)); }

export async function iniciar(db: Db, ctx: Ctx, id: string) {
  const s = await sessao(db, id, true);
  if (s.status !== 'agendada' && s.status !== 'em_andamento') throw new AppError(409, 'TELECONSULTA_ENCERRADA', `A teleconsulta está ${s.status}`);
  const j = janela(s), agora = Date.now();
  if (agora < j.abre.getTime() || agora > j.fecha.getTime()) throw new AppError(422, 'FORA_DO_HORARIO', `A sala abre às ${j.abre.toISOString()} e fecha às ${j.fecha.toISOString()}`);
  if (['agendado', 'confirmado'].includes(s.a_status)) await changeStatus(db, ctx, s.appointment_id, { status: 'em_atendimento' });
  await db.query(`UPDATE telehealth_sessions SET status = 'em_andamento', doctor_joined_at = coalesce(doctor_joined_at, now()) WHERE id = $1`, [id]);
  if (s.status === 'agendada') await audit(db, ctx, { entity: 'telehealth_session', entityId: id, action: 'inicio', oldStatus: 'agendada', newStatus: 'em_andamento' });
  const v = visao(await sessao(db, id));
  return { ...v, avisos: v.consentimento ? [] : ['O paciente ainda não aceitou o termo: ele aceita pelo link antes de entrar'] };
}

export async function encerrar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarSchema>) {
  const s = await sessao(db, id, true);
  if (s.status !== 'em_andamento') throw new AppError(409, 'TELECONSULTA_NAO_INICIADA', s.status === 'agendada' ? 'O médico ainda não entrou na sala' : `A teleconsulta está ${s.status}`);
  if (b.realizada && !s.consented_at) throw new AppError(422, 'SEM_CONSENTIMENTO', 'O paciente não aceitou o termo da teleconsulta: não dá para registrá-la como realizada');
  await db.query(`UPDATE telehealth_sessions SET status = 'encerrada', ended_at = now(), ended_by = $2, completed = $3, end_note = $4 WHERE id = $1`,
                 [id, ator(ctx), b.realizada, b.observacao || null]);
  if (b.realizada && s.a_status === 'em_atendimento') await changeStatus(db, ctx, s.appointment_id, { status: 'realizado' });
  await audit(db, ctx, { entity: 'telehealth_session', entityId: id, action: 'encerramento', oldStatus: 'em_andamento', newStatus: 'encerrada',
                         reason: b.observacao, diff: { realizada: b.realizada } });
  const v = visao(await sessao(db, id));
  return { ...v, avisos: b.realizada ? ['Registre a evolução no prontuário (aba Prontuário), com a modalidade teleconsulta'] : ['A consulta continua em atendimento: dê baixa (realizado) ou reagende na agenda'] };
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const s = await sessao(db, id, true);
  if (s.status !== 'agendada') throw new AppError(409, 'TELECONSULTA_NAO_AGENDADA', s.status === 'em_andamento' ? 'A teleconsulta já começou: encerre-a' : `A teleconsulta está ${s.status}`);
  await db.query(`UPDATE telehealth_sessions SET status = 'cancelada', cancel_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await audit(db, ctx, { entity: 'telehealth_session', entityId: id, action: 'cancelamento', oldStatus: 'agendada', newStatus: 'cancelada', reason: b.motivo });
  return { ...visao(await sessao(db, id)), avisos: ['A consulta segue agendada como presencial: avise o paciente'] };
}

// ---------------------------------------------------------------- link público do paciente

/** Sem login: do token ao hospital e à sessão. */
export async function localizar(db: Db, token: string) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM telehealth_lookup($1)`, [sha(token)]);
  return r ?? null;
}

export async function paginaPaciente(db: Db, sessaoId: string, tenantId: string) {
  const s = await sessao(db, sessaoId);
  const { rows: [t] } = await db.query(`SELECT name, timezone FROM tenants WHERE id = $1`, [tenantId]);
  const c = await lerConfig(db, { tenantId });
  const j = janela(s), agora = Date.now();
  const ativa = (s.status === 'agendada' || s.status === 'em_andamento') && ['agendado', 'confirmado', 'em_atendimento'].includes(s.a_status);
  return {
    hospital: t.name, fuso: t.timezone as string, primeiro_nome: String(s.paciente).split(' ')[0], profissional: s.profissional, inicio: s.start_at,
    ativa, aberta: ativa && agora >= j.abre.getTime() && agora <= j.fecha.getTime(), abre: j.abre,
    termo: c.termo, versao: c.versao, aceito: !!s.consented_at, sala: comNome(sala(s), String(s.paciente).split(' ')[0]),
  };
}

export async function aceitar(db: Db, sessaoId: string, tenantId: string, b: z.infer<typeof aceiteSchema>, ip: string, ua: string) {
  const s = await sessao(db, sessaoId, true);
  const p = await paginaPaciente(db, sessaoId, tenantId);
  if (!p.ativa) return p;
  if (!s.consented_at) {
    await db.query(`UPDATE telehealth_sessions SET consented_at = now(), consent_version = $2, consent_sha256 = $3, consent_name = $4, consent_ip = $5, consent_ua = $6
                     WHERE id = $1`, [sessaoId, p.versao, sha(p.termo), b.nome, ip.slice(0, 60), ua.slice(0, 300)]);
    await db.query(
      `INSERT INTO audit_logs (tenant_id, entity, entity_id, action, origin, actor_type, actor_id, actor_name, ip, diff)
       VALUES ($1, 'telehealth_session', $2, 'consentimento', 'sistema', 'paciente', NULL, $3, $4, $5)`,
      [tenantId, sessaoId, `${b.nome} (link do paciente)`, ip.slice(0, 60), JSON.stringify({ versao: p.versao })]);
  }
  if (p.aberta) await db.query(`UPDATE telehealth_sessions SET patient_joined_at = coalesce(patient_joined_at, now()) WHERE id = $1`, [sessaoId]);
  return { ...p, aceito: true };
}
