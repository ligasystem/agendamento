/**
 * Portal do paciente (ADR-090), sem senha:
 *  - A recepção (por prontuário) ou o agente do WhatsApp (pelo telefone da conversa) gera um link pessoal, que vale 7 dias.
 *    Gerar outro revoga o anterior. O link vai pelo WhatsApp (evento `patient.portal`) ou é copiado pela recepção.
 *  - Abrir o link pede a data de nascimento. Acertou: sessão de 30 min (renovada a cada acesso) num cookie HttpOnly.
 *    Cinco erros bloqueiam o link. No banco ficam só os hashes do link e da sessão.
 *  - No portal o paciente vê os próximos agendamentos (com o preparo), confirma presença ou cancela (mesmas regras do
 *    WhatsApp), acompanha os laudos e o histórico, vê o que está em aberto (particular) e cuida da privacidade:
 *    consentimentos e pedidos LGPD.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx, TenantSettings } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { normalizePhone } from '../lib/format.js';
import { audit } from './audit.js';
import { enqueue } from './outbox.js';
import { cancelAppointment, confirmAppointment } from './appointments.js';
import * as lgpd from './lgpd.js';
import { pendentesDoPaciente } from './assinatura.js';
import { doPaciente as documentosMedicos } from './atestados.js';
import { doPaciente as receitasDoPaciente } from './receituario.js';
import { doPaciente as retornosDoPaciente } from './retornos.js';
import { doPaciente as encaminhamentosDoPaciente } from './encaminhamentos.js';
import { doPaciente as pedidosDoPaciente } from './pedidoExames.js';
import { doPaciente as relatoriosDoPaciente, FINALIDADE_NOME } from './relatorioMedico.js';
import { doPaciente as sintomasDoPaciente, podeRelatar } from './diarioSintomas.js';
import { doPaciente as faltasDoPaciente } from './buscaAtiva.js';
import { doPacienteHoje as senhasDeHoje, chegadaDisponivel, chegadasPossiveis } from './chamada.js';
import { podeResponderPeloPortal, situacoes as questionarios } from './preConsulta.js';

export const LINK_DIAS = 7;
export const SESSAO_MIN = 30;
export const TENTATIVAS = 5;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;

export const linkSchema = z.object({
  prontuario: z.string().trim().min(1).max(40).optional(),
  telefone: z.string().trim().min(8).max(30).optional(),
  cpf: z.string().trim().max(20).optional(),
  enviar_link: z.boolean().default(true),
}).refine((b) => !!b.prontuario || !!b.telefone, { message: 'Informe o prontuário ou o telefone', path: ['prontuario'] });
export const listaLinksSchema = z.object({ prontuario: z.string().trim().min(1).max(40).optional() });
export const revogarSchema = z.object({ motivo: z.string().trim().min(5).max(200) });
export const nascimentoSchema = z.object({ nascimento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
export const cancelarSchema = z.object({ motivo: z.string().trim().min(3).max(300) });
export const consentSchema = z.object({ finalidade: z.enum(Object.keys(lgpd.FINALIDADES) as [keyof typeof lgpd.FINALIDADES]), concedido: z.enum(['sim', 'nao']) });
export const pedidoSchema = z.object({
  tipo: z.enum(Object.keys(lgpd.TIPOS) as [keyof typeof lgpd.TIPOS]),
  detalhes: z.string().trim().min(5).max(2000),
});

// ---------------------------------------------------------------- equipe: gerar, listar e revogar links

async function acharPaciente(db: Db, ctx: Ctx, b: z.infer<typeof linkSchema>) {
  if (ctx.isBot) {
    // o agente só gera link para o titular do telefone da conversa
    if (!b.telefone) throw new AppError(422, 'TELEFONE_OBRIGATORIO', 'Informe o telefone da conversa');
    const { rows } = await db.query(
      `SELECT id, name, medical_record, birth_date, phone_whatsapp, cpf FROM patients WHERE phone_hash = private.pii_hash($1) ORDER BY created_at`,
      [normalizePhone(b.telefone)]);
    const cpf = b.cpf?.replace(/\D/g, '');
    const alvo = cpf ? rows.filter((r: any) => r.cpf === cpf) : rows;
    if (!alvo.length) throw notFound('Paciente com esse telefone');
    if (alvo.length > 1) throw new AppError(409, 'VARIOS_PACIENTES', 'Mais de um paciente com esse telefone: informe o CPF do titular');
    return alvo[0];
  }
  if (!b.prontuario) throw new AppError(422, 'PRONTUARIO_OBRIGATORIO', 'Informe o prontuário');
  const { rows: [p] } = await db.query(`SELECT id, name, medical_record, birth_date, phone_whatsapp FROM patients WHERE medical_record = $1`, [b.prontuario]);
  if (!p) throw notFound('Paciente');
  return p;
}

const linkView = (l: any) => {
  const agora = Date.now();
  const situacao = l.revoked_at ? 'revogado' : l.blocked_at ? 'bloqueado' : new Date(l.expires_at).getTime() < agora ? 'vencido' : 'ativo';
  return {
    id: l.id, situacao, paciente: { nome: l.paciente, prontuario: l.medical_record }, criado_em: l.created_at, criado_por: l.created_by,
    vence_em: l.expires_at, enviado_em: l.sent_at, primeiro_acesso_em: l.verified_at, ultimo_acesso_em: l.last_access_at, acessos: l.access_count,
    tentativas_erradas: l.failed_attempts, revogado: l.revoked_at ? { em: l.revoked_at, por: l.revoked_by } : null,
  };
};
const LINK_SQL = `SELECT l.*, p.name AS paciente, p.medical_record FROM portal_links l JOIN patients p ON p.id = l.patient_id`;

export async function gerarLink(db: Db, ctx: Ctx, b: z.infer<typeof linkSchema>, baseUrl: string) {
  const p = await acharPaciente(db, ctx, b);
  if (!p.birth_date) throw new AppError(422, 'SEM_DATA_NASCIMENTO', 'O portal confere a data de nascimento: complete o cadastro do paciente antes');
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('portal:' || $1::text))`, [p.id]);
  const { rowCount: revogados } = await db.query(
    `UPDATE portal_links SET revoked_at = now(), revoked_by = $2 WHERE patient_id = $1 AND revoked_at IS NULL AND blocked_at IS NULL`, [p.id, `${ator(ctx)}: novo link`]);
  await db.query(`UPDATE portal_sessions s SET ended_at = now() FROM portal_links l WHERE l.id = s.link_id AND l.patient_id = $1 AND s.ended_at IS NULL`, [p.id]);
  const token = randomBytes(24).toString('base64url');
  const { rows: [l] } = await db.query(
    `INSERT INTO portal_links (tenant_id, patient_id, token_hash, expires_at, created_by) VALUES ($1,$2,$3, now() + make_interval(days => $4), $5) RETURNING id, expires_at`,
    [ctx.tenantId, p.id, sha(token), LINK_DIAS, ator(ctx)]);
  const link = `${baseUrl}/portal/l/${token}`;
  const avisos: string[] = [];
  let enviado = false;
  if (b.enviar_link) {
    if (!p.phone_whatsapp) avisos.push('Paciente sem WhatsApp no cadastro: copie o link e envie por outro canal');
    else {
      const nome = String(p.name).split(' ')[0];
      const venc = new Date(l.expires_at).toLocaleDateString('pt-BR', { timeZone: ctx.timezone });
      await enqueue(db, ctx.tenantId, 'patient.portal', {
        paciente: { nome: p.name, telefone: p.phone_whatsapp, prontuario: p.medical_record },
        portal: { link, vence_em: l.expires_at },
        mensagem_whatsapp: [`🔐 *Seu portal do paciente — ${ctx.tenantName}*`, `Olá, ${nome}! Pelo link abaixo você vê seus agendamentos e o preparo, `
          + 'confirma ou cancela, acompanha seus laudos e cuida dos seus dados.', '', link, '',
          `O link é pessoal, vale até ${venc} e pede sua data de nascimento. Não repasse.`].join('\n'),
      });
      await db.query(`UPDATE portal_links SET sent_at = now() WHERE id = $1`, [l.id]);
      enviado = true;
    }
  }
  await audit(db, ctx, { entity: 'portal_link', entityId: l.id, action: 'inclusao', diff: { prontuario: p.medical_record, enviado, anteriores_revogados: revogados } });
  const { rows: [v] } = await db.query(`${LINK_SQL} WHERE l.id = $1`, [l.id]);
  return { ...linkView(v), link, link_enviado: enviado, avisos };
}

export async function listarLinks(db: Db, q: z.infer<typeof listaLinksSchema>) {
  const { rows } = await db.query(`${LINK_SQL} WHERE ($1::text IS NULL OR p.medical_record = $1) ORDER BY l.created_at DESC LIMIT 100`, [q.prontuario ?? null]);
  return { links: rows.map(linkView) };
}

export async function revogarLink(db: Db, ctx: Ctx, id: string, b: z.infer<typeof revogarSchema>) {
  const { rows: [l] } = await db.query(`SELECT * FROM portal_links WHERE id = $1 FOR UPDATE`, [id]);
  if (!l) throw notFound('Link do portal');
  if (l.revoked_at) throw new AppError(409, 'LINK_JA_REVOGADO', 'O link já foi revogado');
  await db.query(`UPDATE portal_links SET revoked_at = now(), revoked_by = $2 WHERE id = $1`, [id, ator(ctx)]);
  await db.query(`UPDATE portal_sessions SET ended_at = now() WHERE link_id = $1 AND ended_at IS NULL`, [id]);
  await audit(db, ctx, { entity: 'portal_link', entityId: id, action: 'revogacao', reason: b.motivo });
  const { rows: [v] } = await db.query(`${LINK_SQL} WHERE l.id = $1`, [id]);
  return linkView(v);
}

// ---------------------------------------------------------------- acesso do paciente

const formatoToken = (t: string) => /^[A-Za-z0-9_-]{32}$/.test(t);

/** Sem login: do token do link ao hospital. */
export async function localizarLink(db: Db, token: string) {
  if (!formatoToken(token)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM portal_link_lookup($1)`, [sha(token)]);
  return (r ?? null) as { link_id: string; tenant_id: string } | null;
}
/** Sem login: do cookie da sessão ao hospital. */
export async function localizarSessao(db: Db, token: string) {
  if (!formatoToken(token)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM portal_session_lookup($1)`, [sha(token)]);
  return (r ?? null) as { session_id: string; link_id: string; tenant_id: string } | null;
}

async function hospital(db: Db, tenantId: string) {
  const { rows: [t] } = await db.query(`SELECT name, timezone, settings, licenses FROM tenants WHERE id = $1`, [tenantId]);
  return t as { name: string; timezone: string; settings: TenantSettings; licenses: Record<string, boolean> };
}

/** Estado do link para a tela de entrada. */
export async function estadoLink(db: Db, linkId: string, tenantId: string) {
  const { rows: [l] } = await db.query(`${LINK_SQL} WHERE l.id = $1`, [linkId]);
  const t = await hospital(db, tenantId);
  return { hospital: t.name, primeiro_nome: String(l.paciente).split(' ')[0], situacao: linkView(l).situacao, restantes: TENTATIVAS - l.failed_attempts };
}

/** Confere a data de nascimento: abre a sessão ou conta o erro (5 bloqueiam). */
export async function conferir(db: Db, linkId: string, tenantId: string, b: z.infer<typeof nascimentoSchema>, ip: string, ua: string) {
  const { rows: [l] } = await db.query(
    `SELECT l.*, to_char(p.birth_date, 'YYYY-MM-DD') AS nasc, p.name FROM portal_links l JOIN patients p ON p.id = l.patient_id WHERE l.id = $1 FOR UPDATE OF l`, [linkId]);
  const pac = { tenantId, actorName: String(l.name), ip };
  if (linkView(l).situacao !== 'ativo') return { ok: false as const, situacao: linkView(l).situacao, restantes: 0 };
  const certo = l.nasc && b.nascimento.length === l.nasc.length && timingSafeEqual(Buffer.from(b.nascimento), Buffer.from(l.nasc));
  if (!certo) {
    const n = l.failed_attempts + 1;
    await db.query(`UPDATE portal_links SET failed_attempts = $2::int, blocked_at = CASE WHEN $2::int >= $3::int THEN now() END WHERE id = $1`, [linkId, n, TENTATIVAS]);
    if (n >= TENTATIVAS) await registrar(db, pac, linkId, 'bloqueio', { tentativas: n });
    return { ok: false as const, situacao: n >= TENTATIVAS ? 'bloqueado' : 'ativo', restantes: TENTATIVAS - n };
  }
  const token = randomBytes(24).toString('base64url');
  await db.query(
    `INSERT INTO portal_sessions (tenant_id, link_id, session_hash, expires_at, ip, user_agent) VALUES ($1,$2,$3, now() + make_interval(mins => $4), $5, $6)`,
    [tenantId, linkId, sha(token), SESSAO_MIN, ip.slice(0, 60), ua.slice(0, 300) || null]);
  await db.query(`UPDATE portal_links SET failed_attempts = 0, verified_at = coalesce(verified_at, now()) WHERE id = $1`, [linkId]);
  await registrar(db, pac, linkId, 'acesso', null);
  return { ok: true as const, sessao: token };
}

async function registrar(db: Db, p: { tenantId: string; actorName: string; ip: string }, linkId: string, action: string, diff: unknown) {
  await db.query(
    `INSERT INTO audit_logs (tenant_id, entity, entity_id, action, origin, actor_type, actor_id, actor_name, ip, diff)
     VALUES ($1, 'portal_link', $2, $3, 'sistema', 'paciente', NULL, $4, $5, $6)`,
    [p.tenantId, linkId, action, `${p.actorName} (portal do paciente)`, p.ip.slice(0, 60), diff ? JSON.stringify(diff) : null]);
}

/** Sessão válida: renova a validade e devolve o contexto do paciente (as ações passam pelas mesmas regras do WhatsApp). */
export async function abrirSessao(db: Db, s: { session_id: string; link_id: string; tenant_id: string }, ip: string, requestId: string) {
  const { rows: [l] } = await db.query(
    `SELECT l.*, p.id AS pid, p.name, p.medical_record, p.phone_whatsapp, p.cpf FROM portal_links l JOIN patients p ON p.id = l.patient_id WHERE l.id = $1`, [s.link_id]);
  if (!l || linkView(l).situacao !== 'ativo') {
    await db.query(`UPDATE portal_sessions SET ended_at = now() WHERE id = $1`, [s.session_id]);
    return null;
  }
  await db.query(`UPDATE portal_sessions SET expires_at = now() + make_interval(mins => $2) WHERE id = $1`, [s.session_id, SESSAO_MIN]);
  await db.query(`UPDATE portal_links SET last_access_at = now(), access_count = access_count + 1 WHERE id = $1`, [s.link_id]);
  const t = await hospital(db, s.tenant_id);
  const ctx = {
    tenantId: s.tenant_id, tenantName: t.name, timezone: t.timezone, actorType: 'paciente', actorId: l.pid, actorName: l.name,
    role: 'paciente', origin: 'sistema', isBot: true, settings: t.settings, licenses: t.licenses ?? {}, requestId, ip,
  } as unknown as Ctx;
  return { ctx, paciente: { id: l.pid as string, nome: l.name as string, prontuario: l.medical_record as string, telefone: l.phone_whatsapp as string | null, cpf: l.cpf as string | null },
           vence_em: l.expires_at as Date };
}
export type Sessao = NonNullable<Awaited<ReturnType<typeof abrirSessao>>>;

export async function sair(db: Db, sessionId: string) {
  await db.query(`UPDATE portal_sessions SET ended_at = now() WHERE id = $1`, [sessionId]);
}

// ---------------------------------------------------------------- o que o paciente vê

export async function painel(db: Db, s: Sessao) {
  const pid = s.paciente.id;
  const [prox, hist, fin, ped] = await Promise.all([
    db.query(
      `SELECT a.id, a.protocol, a.type, a.status, a.start_at, a.end_at, pr.name AS procedimento, pf.name AS profissional, r.name AS sala,
              pp.title AS preparo_titulo, pp.instructions AS preparo, pp.fasting_hours, pp.requires_companion,
              EXISTS (SELECT 1 FROM telehealth_sessions t WHERE t.appointment_id = a.id AND t.status IN ('agendada','em_andamento')) AS tele
         FROM appointments a JOIN procedures pr ON pr.id = a.procedure_id LEFT JOIN professionals pf ON pf.id = a.professional_id
         LEFT JOIN rooms r ON r.id = a.room_id LEFT JOIN preparos pp ON pp.id = pr.preparo_id
        WHERE a.patient_id = $1 AND a.status IN ('agendado','confirmado','em_atendimento') AND a.end_at > now()
        ORDER BY a.start_at LIMIT 20`, [pid]),
    db.query(
      `SELECT a.id, a.protocol, a.type, a.start_at, pr.name AS procedimento, pf.name AS profissional,
              e.status AS laudo, e.released_at, e.critical, e.delivered_at, e.delivery_channel
         FROM appointments a JOIN procedures pr ON pr.id = a.procedure_id LEFT JOIN professionals pf ON pf.id = a.professional_id
         LEFT JOIN exam_reports e ON e.appointment_id = a.id
        WHERE a.patient_id = $1 AND a.status = 'realizado' AND a.start_at > now() - interval '12 months'
        ORDER BY a.start_at DESC LIMIT 30`, [pid]),
    db.query(
      `SELECT a.start_at, pr.name AS procedimento, f.amount_expected::float AS valor
         FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN procedures pr ON pr.id = a.procedure_id
        WHERE f.patient_id = $1 AND f.status = 'particular_pendente' AND a.status = 'realizado' AND f.amount_expected > 0
        ORDER BY a.start_at`, [pid]),
    db.query(
      `SELECT protocol, kind, status, received_on, due_on, answered_at FROM privacy_requests WHERE patient_id = $1 ORDER BY created_at DESC LIMIT 10`, [pid]),
  ]);
  const cons = await lgpd.consentimentos(db, s.paciente.prontuario);
  const documentos = await pendentesDoPaciente(db, pid);
  const atestados = (await documentosMedicos(db, pid)).map((d) => ({ id: d.id, codigo: d.codigo, tipo: d.tipo, emitido_em: d.emitido_em, acompanhante: d.acompanhante }));
  const cancelMin = s.ctx.settings.bot_cancel_min_hours ?? 0, agora = Date.now();
  const receitas = (await receitasDoPaciente(db, pid)).map((r) => ({ id: r.id, codigo: r.codigo, tipo: r.tipo, situacao: r.situacao, emitida_em: r.emitida_em, validade: r.validade, itens: r.itens.length }));
  const hojeP = new Date().toLocaleDateString('en-CA', { timeZone: s.ctx.timezone });
  const retornos = (await retornosDoPaciente(db, s.ctx, pid)).map((r) => {
    const de = new Date(Date.parse(`${r.data_prevista}T12:00:00Z`) - r.tolerancia_dias * 86_400_000).toISOString().slice(0, 10);
    return { id: r.id, situacao: r.situacao, data_prevista: r.data_prevista, profissional: r.profissional?.nome ?? null,
             procedimento: { id: r.procedimento.id, nome: r.procedimento.nome }, agendado_para: r.agendamento?.inicio ?? null,
             marcar_pelo_portal: r.procedimento.portal && r.situacao !== 'agendado', marcar_a_partir_de: de > hojeP ? de : hojeP };
  });
  const senhas = (await senhasDeHoje(db, s.ctx, pid)).map((q) => ({ senha: q.senha, situacao: q.situacao, sala: q.chamada?.sala ?? q.sala.nome,
    procedimento: q.agendamento.procedimento, chamada_em: q.chamada?.em ?? null }));
  const qst = await questionarios(db, prox.rows.map((a: any) => a.id));
  const encaminhamentos = (await encaminhamentosDoPaciente(db, s.ctx, pid)).map((e) => ({ id: e.id, codigo: e.codigo, destino: e.destino,
    especialidade: e.especialidade.nome, servico: e.servico, prioridade: e.prioridade, situacao: e.situacao, emitido_em: e.emitido_em,
    agendado_para: e.agendamento?.inicio ?? null, marcar_pelo_portal: !!e.procedimento?.portal && ['pendente', 'atrasado'].includes(e.situacao),
    procedimento_id: e.procedimento?.id ?? null }));
  const pedidosExames = (await pedidosDoPaciente(db, s.ctx, pid)).map((x) => ({ id: x.id, codigo: x.codigo, situacao: x.situacao, urgente: x.urgente,
    emitido_em: x.emitido_em, itens: x.itens.map((i) => ({ exame: i.exame, situacao: i.situacao, procedimento_id: i.procedimento_id,
      marcar_pelo_portal: i.marcar_pelo_portal && i.situacao === 'pendente', agendado_para: i.agendamento?.inicio ?? null })) }));
  const relatorios = (await relatoriosDoPaciente(db, s.ctx, pid)).map((r) => ({ id: r.id, codigo: r.codigo, finalidade: FINALIDADE_NOME[r.finalidade],
    destinatario: r.destinatario, medico: r.medico.nome, emitido_em: r.emitido_em }));
  const chegadas = await chegadaDisponivel(db) ? await chegadasPossiveis(db, s.ctx, pid) : [];
  const sintomas = { pode: await podeRelatar(db, pid), relatos: (await sintomasDoPaciente(db, pid)).slice(0, 5).map((r) => ({
    em: r.relatado_em, severidade: r.severidade, alerta: r.alerta?.situacao ?? null, contato_em: r.alerta?.contato?.em ?? null,
    temperatura: r.temperatura, sintomas: r.itens.filter((i) => i.grau > 0).map((i) => `${i.nome} (${i.grau_nome})`) })) };
  const faltas = (await faltasDoPaciente(db, pid)).map((f) => ({ em: f.data, procedimento: f.procedimento.nome, procedimento_id: f.procedimento.id,
    marcar_pelo_portal: f.procedimento.portal }));
  return {
    chegadas,
    sintomas,
    faltas,
    documentos,
    atestados,
    relatorios,
    receitas,
    retornos,
    encaminhamentos,
    pedidosExames,
    senhas,
    proximos: prox.rows.map((a: any) => ({
      id: a.id, protocolo: a.protocol, tipo: a.type, situacao: a.status, inicio: a.start_at, procedimento: a.procedimento, profissional: a.profissional,
      sala: a.sala, teleconsulta: a.tele,
      preparo: a.preparo || a.preparo_titulo ? { titulo: a.preparo_titulo, instrucoes: a.preparo, jejum_horas: a.fasting_hours, acompanhante: a.requires_companion } : null,
      questionario: (qst.get(a.id) ?? 'pendente') as 'pendente' | 'respondido' | 'revisado', pode_responder_questionario: podeResponderPeloPortal(a),
      pode_confirmar: a.status === 'agendado' && new Date(a.start_at).getTime() > agora,
      pode_cancelar: ['agendado', 'confirmado'].includes(a.status) && new Date(a.start_at).getTime() - agora >= cancelMin * 3_600_000,
    })),
    cancelamento_ate_horas: cancelMin,
    historico: hist.rows.map((a: any) => ({
      protocolo: a.protocol, tipo: a.type, inicio: a.start_at, procedimento: a.procedimento, profissional: a.profissional,
      // laudo com achado crítico: o médico conversa antes; o portal não antecipa
      laudo: !a.laudo ? (a.type === 'exame' ? 'aguardando' : null) : a.laudo === 'em_laudo' ? 'em_andamento'
        : a.delivered_at ? 'entregue' : a.critical ? 'contato' : 'pronto',
      laudo_entregue_em: a.delivered_at,
    })),
    financeiro: { total: Math.round(fin.rows.reduce((t: number, f: any) => t + f.valor, 0) * 100) / 100,
                  itens: fin.rows.map((f: any) => ({ data: f.start_at, procedimento: f.procedimento, valor: f.valor })) },
    privacidade: {
      consentimentos: Object.entries(lgpd.FINALIDADES).map(([k, rotulo]) => ({ finalidade: k, rotulo, concedido: cons.atual[k]?.concedido ?? null })),
      pedidos: ped.rows.map((r: any) => ({ protocolo: r.protocol, tipo: lgpd.TIPOS[r.kind as keyof typeof lgpd.TIPOS] ?? r.kind, situacao: r.status,
                                          recebido_em: r.received_on, prazo: r.due_on, respondido_em: r.answered_at })),
    },
  };
}

async function doPaciente(db: Db, s: Sessao, id: string) {
  if (!z.string().uuid().safeParse(id).success) throw notFound('Agendamento');
  const { rows: [a] } = await db.query(`SELECT 1 FROM appointments WHERE id = $1 AND patient_id = $2`, [id, s.paciente.id]);
  if (!a) throw notFound('Agendamento');
}
const titular = (s: Sessao) => (s.paciente.telefone ? { telefone: s.paciente.telefone } : { cpf: s.paciente.cpf ?? '' });

export async function confirmar(db: Db, s: Sessao, id: string) {
  await doPaciente(db, s, id);
  return confirmAppointment(db, s.ctx, id, titular(s));
}

export async function cancelar(db: Db, s: Sessao, id: string, b: z.infer<typeof cancelarSchema>) {
  await doPaciente(db, s, id);
  return cancelAppointment(db, s.ctx, id, { ...titular(s), motivo: `Pelo portal do paciente: ${b.motivo}` });
}

export async function consentir(db: Db, s: Sessao, b: z.infer<typeof consentSchema>) {
  return lgpd.registrarConsentimento(db, s.ctx, s.paciente.prontuario,
    { finalidade: b.finalidade, concedido: b.concedido === 'sim', canal: 'site', observacao: 'Pelo portal do paciente' });
}

export async function pedir(db: Db, s: Sessao, b: z.infer<typeof pedidoSchema>) {
  return lgpd.registrarPedido(db, s.ctx, {
    prontuario: s.paciente.prontuario, tipo: b.tipo, canal: 'site', solicitante: { nome: s.paciente.nome, vinculo: 'titular' },
    identidade_conferida: false, identidade_obs: 'Portal do paciente: link pessoal e data de nascimento', detalhes: b.detalhes,
  });
}
