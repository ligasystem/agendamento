/**
 * Assinatura eletrônica de documentos pelo paciente (ADR-091). Assinatura eletrônica simples (Lei 14.063/2020, art. 4º, I):
 *  - Modelos por hospital (admin): título, categoria e texto com campos {{...}}; editar o texto sobe a versão.
 *  - Solicitação (recepção): escolhe o modelo e, se o texto pede, o agendamento. O texto é preenchido e congelado com o
 *    SHA-256; o paciente recebe um link pessoal (7 dias; só o hash do token no banco) pelo WhatsApp ou pela recepção.
 *  - Assinar: o link pede a data de nascimento (5 erros bloqueiam); depois o paciente lê, digita o nome, diz se é o
 *    titular ou o responsável legal e marca o aceite. Pelo portal do paciente (sessão já conferida) é o mesmo passo.
 *    Ficam: data, IP, navegador, canal e o hash da assinatura (texto + assinante + momento). Pode recusar, com motivo.
 *  - Documento assinado, recusado ou cancelado não muda (gatilho no banco). Comprovante em HTML para imprimir.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { config } from '../config.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { enqueue } from './outbox.js';

export const LINK_DIAS = 7;
export const TENTATIVAS = 5;
const TICKET_MIN = 20;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;

export const CATEGORIAS = {
  consentimento_procedimento: 'Consentimento para procedimento (TCLE)', contrato_particular: 'Contrato de serviços particulares',
  termo_responsabilidade: 'Termo de responsabilidade', autorizacao: 'Autorização', outro: 'Outro',
} as const;

export const CAMPOS = {
  'paciente.nome': 'nome do paciente', 'paciente.prontuario': 'prontuário', 'paciente.cpf': 'CPF mascarado (***.456.789-**)',
  'paciente.nascimento': 'data de nascimento', 'hospital.nome': 'nome do hospital', 'hospital.cnpj': 'CNPJ do hospital', data: 'data de hoje',
  'agendamento.protocolo': 'protocolo do agendamento', 'agendamento.data': 'data e hora do agendamento', procedimento: 'procedimento do agendamento',
  profissional: 'profissional do agendamento',
} as const;
const CAMPOS_AGENDAMENTO = ['agendamento.protocolo', 'agendamento.data', 'procedimento', 'profissional'];

export const MODELOS_PADRAO = {
  consentimento_procedimento: {
    titulo: 'Termo de consentimento livre e esclarecido',
    texto: `Eu, {{paciente.nome}}, prontuário {{paciente.prontuario}}, declaro que fui informado(a) de forma clara pelo(a) {{profissional}} sobre o procedimento {{procedimento}}, marcado para {{agendamento.data}} (protocolo {{agendamento.protocolo}}), no {{hospital.nome}}.
Recebi explicações sobre a indicação, os benefícios esperados, os riscos e as complicações mais frequentes, as alternativas de tratamento e o que pode acontecer se eu não fizer o procedimento. Tive a oportunidade de fazer perguntas, e elas foram respondidas.
Autorizo a equipe a realizar o procedimento e as condutas necessárias diante de situações imprevistas durante o atendimento.
Sei que posso retirar este consentimento a qualquer momento antes do procedimento, sem prejuízo do meu atendimento.
{{data}}`,
  },
  contrato_particular: {
    titulo: 'Contrato de prestação de serviços particulares',
    texto: `{{hospital.nome}}, CNPJ {{hospital.cnpj}}, e {{paciente.nome}}, CPF {{paciente.cpf}}, prontuário {{paciente.prontuario}}, combinam a prestação do serviço {{procedimento}} (protocolo {{agendamento.protocolo}}), em caráter particular, sem cobertura de plano de saúde.
O valor e a forma de pagamento são os informados pela recepção no orçamento. Materiais, medicamentos e diárias não previstos no orçamento serão cobrados à parte, com aviso prévio sempre que possível.
O paciente pode desistir antes do atendimento, sem custo, avisando a recepção. Os dados pessoais e de saúde são tratados conforme a Lei Geral de Proteção de Dados (Lei 13.709/2018).
{{data}}`,
  },
} as const;

const categoria = z.enum(Object.keys(CATEGORIAS) as [keyof typeof CATEGORIAS]);
export const modeloSchema = z.object({ titulo: z.string().trim().min(3).max(120), categoria, texto: z.string().trim().min(50).max(20000) });
export const editarModeloSchema = z.object({ titulo: z.string().trim().min(3).max(120).optional(), categoria: categoria.optional(),
                                             texto: z.string().trim().min(50).max(20000).optional(), ativo: z.boolean().optional() });
export const listaModelosSchema = z.object({ todos: z.enum(['sim', 'nao']).default('nao') });
export const solicitarSchema = z.object({
  prontuario: z.string().trim().min(1).max(40), modelo_id: z.string().uuid(),
  protocolo: z.string().trim().min(3).max(40).optional(), enviar_link: z.boolean().default(true),
});
export const listaSchema = z.object({
  situacao: z.enum(['pendentes', 'assinados', 'recusados', 'cancelados', 'todos']).default('pendentes'),
  prontuario: z.string().trim().min(1).max(40).optional(), protocolo: z.string().trim().min(3).max(40).optional(),
});
export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });
export const nascimentoSchema = z.object({ nascimento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
export const assinarSchema = z.object({ nome: z.string().trim().min(3).max(100), vinculo: z.enum(['titular', 'responsavel_legal']), aceito: z.literal('sim') });
export const recusarSchema = z.object({ motivo: z.string().trim().min(3).max(300) });

// ---------------------------------------------------------------- modelos

function camposDo(texto: string) {
  const usados = [...texto.matchAll(/\{\{\s*([a-z.]+)\s*\}\}/g)].map((m) => m[1]);
  const desconhecidos = usados.filter((c) => !(c in CAMPOS));
  if (desconhecidos.length) throw new AppError(422, 'CAMPO_DESCONHECIDO', `Campo(s) desconhecido(s) no texto: ${[...new Set(desconhecidos)].join(', ')}`);
  return [...new Set(usados)];
}
const modeloView = (m: any) => ({
  id: m.id, titulo: m.title, categoria: m.category, texto: m.body, versao: m.version, ativo: m.active,
  pede_agendamento: camposDo(m.body).some((c) => CAMPOS_AGENDAMENTO.includes(c)),
  criado_por: m.created_by, criado_em: m.created_at, atualizado_por: m.updated_by, atualizado_em: m.updated_at,
});

export async function listarModelos(db: Db, q: z.infer<typeof listaModelosSchema>) {
  const { rows } = await db.query(`SELECT * FROM signature_templates WHERE ($1 OR active) ORDER BY active DESC, title`, [q.todos === 'sim']);
  return { modelos: rows.map(modeloView), campos: CAMPOS, categorias: CATEGORIAS, padroes: MODELOS_PADRAO };
}

const tituloRepetido = (e: any) => { if (e?.code === '23505') throw new AppError(409, 'MODELO_REPETIDO', 'Já existe um modelo com esse título'); throw e; };

export async function criarModelo(db: Db, ctx: Ctx, b: z.infer<typeof modeloSchema>) {
  camposDo(b.texto);
  const { rows: [m] } = await db.query(
    `INSERT INTO signature_templates (tenant_id, title, category, body, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [ctx.tenantId, b.titulo, b.categoria, b.texto, ator(ctx)]).catch(tituloRepetido);
  await audit(db, ctx, { entity: 'signature_template', entityId: m.id, action: 'inclusao', diff: { titulo: b.titulo, categoria: b.categoria } });
  return modeloView(m);
}

export async function editarModelo(db: Db, ctx: Ctx, id: string, b: z.infer<typeof editarModeloSchema>) {
  const { rows: [a] } = await db.query(`SELECT * FROM signature_templates WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw notFound('Modelo');
  if (b.texto) camposDo(b.texto);
  const mudouTexto = b.texto !== undefined && b.texto !== a.body;
  const { rows: [m] } = await db.query(
    `UPDATE signature_templates SET title = coalesce($2, title), category = coalesce($3, category), body = coalesce($4, body),
            active = coalesce($5, active), version = version + $6, updated_by = $7, updated_at = now() WHERE id = $1 RETURNING *`,
    [id, b.titulo ?? null, b.categoria ?? null, b.texto ?? null, b.ativo ?? null, mudouTexto ? 1 : 0, ator(ctx)]).catch(tituloRepetido);
  await audit(db, ctx, { entity: 'signature_template', entityId: id, action: 'alteracao',
                         diff: { versao: { antes: a.version, depois: m.version }, ativo: { antes: a.active, depois: m.active }, titulo: b.titulo } });
  return modeloView(m);
}

// ---------------------------------------------------------------- solicitações (equipe)

const cpfMascarado = (cpf: string | null) => (cpf && cpf.length === 11 ? `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**` : 'não informado');

const situacaoDe = (r: any) => (r.status !== 'pendente' ? r.status : r.blocked_at ? 'bloqueado' : new Date(r.expires_at).getTime() < Date.now() ? 'vencido' : 'pendente');

const REQ_SQL = `
  SELECT r.*, p.name AS paciente, p.medical_record, a.protocol AS a_protocolo
    FROM signature_requests r JOIN patients p ON p.id = r.patient_id LEFT JOIN appointments a ON a.id = r.appointment_id`;
const reqView = (r: any, completo = false) => ({
  id: r.id, codigo: r.code, titulo: r.title, situacao: situacaoDe(r), paciente: { nome: r.paciente, prontuario: r.medical_record },
  agendamento: r.a_protocolo ?? null, modelo: { id: r.template_id, versao: r.template_version },
  criado_em: r.created_at, criado_por: r.created_by, vence_em: r.expires_at, enviado_em: r.sent_at, lido_em: r.viewed_at, tentativas_erradas: r.failed_attempts,
  assinatura: r.signed_at ? { em: r.signed_at, nome: r.signer_name, vinculo: r.signer_role, canal: r.signer_channel, ip: r.signer_ip,
                              navegador: completo ? r.signer_ua : undefined, hash: r.signature_sha256 } : null,
  recusa: r.refused_at ? { em: r.refused_at, motivo: r.refuse_reason } : null,
  cancelamento: r.cancelled_at ? { em: r.cancelled_at, por: r.cancelled_by, motivo: r.cancel_reason } : null,
  ...(completo ? { texto: r.body, hash_texto: r.body_sha256 } : {}),
});

async function pedido(db: Db, id: string, travar = false) {
  const { rows: [r] } = await db.query(`${REQ_SQL} WHERE r.id = $1${travar ? ' FOR UPDATE OF r' : ''}`, [id]);
  if (!r) throw notFound('Documento');
  return r;
}

async function enviarLink(db: Db, ctx: Ctx, r: any, telefone: string | null, link: string) {
  if (!telefone) return { enviado: false, aviso: 'Paciente sem WhatsApp no cadastro: copie o link e envie por outro canal' };
  const nome = String(r.paciente).split(' ')[0];
  await enqueue(db, ctx.tenantId, 'document.signature_requested', {
    documento: { codigo: r.code, titulo: r.title, link, vence_em: r.expires_at }, agendamento: r.a_protocolo ?? null,
    paciente: { nome: r.paciente, telefone, prontuario: r.medical_record },
    mensagem_whatsapp: [`✍️ *Documento para assinar — ${ctx.tenantName}*`, `Olá, ${nome}! O documento *${r.title}* está pronto para você ler e assinar.`, '',
      link, '', 'O link é pessoal e pede sua data de nascimento. Se tiver dúvidas, fale com a recepção antes de assinar.'].join('\n'),
  });
  await db.query(`UPDATE signature_requests SET sent_at = now() WHERE id = $1`, [r.id]);
  return { enviado: true, aviso: null };
}

async function novoToken(db: Db, id: string, base: string) {
  const token = randomBytes(24).toString('base64url');
  await db.query(`UPDATE signature_requests SET token_hash = $2 WHERE id = $1`, [id, sha(token)]);
  return `${base}/assinar/${token}`;
}

export async function solicitar(db: Db, ctx: Ctx, b: z.infer<typeof solicitarSchema>, baseUrl: string) {
  const { rows: [p] } = await db.query(`SELECT id, name, medical_record, cpf, birth_date, phone_whatsapp FROM patients WHERE medical_record = $1`, [b.prontuario]);
  if (!p) throw notFound('Paciente');
  if (!p.birth_date) throw new AppError(422, 'SEM_DATA_NASCIMENTO', 'A assinatura confere a data de nascimento: complete o cadastro do paciente antes');
  const { rows: [m] } = await db.query(`SELECT * FROM signature_templates WHERE id = $1`, [b.modelo_id]);
  if (!m) throw notFound('Modelo');
  if (!m.active) throw new AppError(422, 'MODELO_INATIVO', 'O modelo está inativo');
  const campos = camposDo(m.body);
  let ag: any = null;
  if (b.protocolo) {
    ({ rows: [ag] } = await db.query(
      `SELECT a.id, a.protocol, a.status, a.patient_id, a.start_at, pr.name AS procedimento, pf.name AS profissional
         FROM appointments a JOIN procedures pr ON pr.id = a.procedure_id LEFT JOIN professionals pf ON pf.id = a.professional_id WHERE a.protocol = $1`, [b.protocolo]));
    if (!ag) throw notFound('Agendamento');
    if (ag.patient_id !== p.id) throw new AppError(422, 'AGENDAMENTO_DE_OUTRO_PACIENTE', 'O agendamento é de outro paciente');
    if (['cancelado', 'reagendado'].includes(ag.status)) throw new AppError(409, 'AGENDAMENTO_CANCELADO', `O agendamento está ${ag.status}`);
  } else if (campos.some((c) => CAMPOS_AGENDAMENTO.includes(c))) {
    throw new AppError(422, 'AGENDAMENTO_OBRIGATORIO', 'Este modelo usa dados do agendamento: informe o protocolo');
  }
  const { rows: [t] } = await db.query(`SELECT name, cnpj FROM tenants WHERE id = $1`, [ctx.tenantId]);
  const fmtData = (d: Date) => new Date(d).toLocaleString('pt-BR', { timeZone: ctx.timezone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const valores: Record<string, string> = {
    'paciente.nome': p.name, 'paciente.prontuario': p.medical_record, 'paciente.cpf': cpfMascarado(p.cpf),
    'paciente.nascimento': new Date(p.birth_date).toLocaleDateString('pt-BR', { timeZone: 'UTC' }), 'hospital.nome': t.name, 'hospital.cnpj': t.cnpj ?? 'não informado',
    data: new Date().toLocaleDateString('pt-BR', { timeZone: ctx.timezone }),
    'agendamento.protocolo': ag?.protocol ?? '', 'agendamento.data': ag ? fmtData(ag.start_at) : '', procedimento: ag?.procedimento ?? '', profissional: ag?.profissional ?? 'médico responsável',
  };
  const texto = m.body.replace(/\{\{\s*([a-z.]+)\s*\}\}/g, (_: string, c: string) => valores[c] ?? '');
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('assinatura:codigo:' || $1))`, [ctx.tenantId]);
  const ano = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone }).slice(0, 4);
  const { rows: [n] } = await db.query(`SELECT count(*)::int + 1 AS n FROM signature_requests WHERE code LIKE $1`, [`ASS-${ano}-%`]);
  const { rows: [r0] } = await db.query(
    `INSERT INTO signature_requests (tenant_id, code, patient_id, appointment_id, template_id, template_version, title, body, body_sha256, token_hash, expires_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + make_interval(days => $11), $12) RETURNING id`,
    [ctx.tenantId, `ASS-${ano}-${String(n.n).padStart(6, '0')}`, p.id, ag?.id ?? null, m.id, m.version, m.title, texto, sha(texto),
     sha(randomBytes(24).toString('hex')), LINK_DIAS, ator(ctx)]);
  const link = await novoToken(db, r0.id, baseUrl);
  const r = await pedido(db, r0.id);
  const env = b.enviar_link ? await enviarLink(db, ctx, r, p.phone_whatsapp, link) : { enviado: false, aviso: null };
  await audit(db, ctx, { entity: 'signature_request', entityId: r.id, action: 'inclusao', newStatus: 'pendente',
                         diff: { codigo: r.code, modelo: m.title, versao: m.version, agendamento: ag?.protocol ?? null, enviado: env.enviado } });
  return { ...reqView(await pedido(db, r.id), true), link, link_enviado: env.enviado, avisos: env.aviso ? [env.aviso] : [] };
}

export async function listar(db: Db, q: z.infer<typeof listaSchema>) {
  const st = { pendentes: ['pendente'], assinados: ['assinado'], recusados: ['recusado'], cancelados: ['cancelado'], todos: null }[q.situacao];
  const { rows } = await db.query(
    `${REQ_SQL} WHERE ($1::text[] IS NULL OR r.status = ANY($1)) AND ($2::text IS NULL OR p.medical_record = $2) AND ($3::text IS NULL OR a.protocol = $3)
      ORDER BY r.created_at DESC LIMIT 200`, [st, q.prontuario ?? null, q.protocolo ?? null]);
  const v = rows.map((r: any) => reqView(r));
  return { documentos: v, resumo: { pendentes: v.filter((x) => x.situacao === 'pendente').length, vencidos_ou_bloqueados: v.filter((x) => ['vencido', 'bloqueado'].includes(x.situacao)).length } };
}

export async function ver(db: Db, id: string) { return reqView(await pedido(db, id), true); }

export async function reenviar(db: Db, ctx: Ctx, id: string, baseUrl: string) {
  const r = await pedido(db, id, true);
  if (r.status !== 'pendente') throw new AppError(409, 'DOCUMENTO_FECHADO', `O documento está ${r.status}`);
  // link novo: zera tentativas e bloqueio e renova o prazo
  await db.query(`UPDATE signature_requests SET failed_attempts = 0, blocked_at = NULL, expires_at = now() + make_interval(days => $2) WHERE id = $1`, [id, LINK_DIAS]);
  const link = await novoToken(db, id, baseUrl);
  const { rows: [p] } = await db.query(`SELECT phone_whatsapp FROM patients WHERE id = $1`, [r.patient_id]);
  const env = await enviarLink(db, ctx, await pedido(db, id), p.phone_whatsapp, link);
  await audit(db, ctx, { entity: 'signature_request', entityId: id, action: 'novo_link', diff: { enviado: env.enviado } });
  return { ...reqView(await pedido(db, id), true), link, link_enviado: env.enviado, avisos: env.aviso ? [env.aviso] : [] };
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const r = await pedido(db, id, true);
  if (r.status !== 'pendente') throw new AppError(409, 'DOCUMENTO_FECHADO', `O documento está ${r.status}`);
  await db.query(`UPDATE signature_requests SET status = 'cancelado', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'signature_request', entityId: id, action: 'cancelamento', oldStatus: 'pendente', newStatus: 'cancelado', reason: b.motivo });
  return reqView(await pedido(db, id), true);
}

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Comprovante para imprimir ou arquivar: texto, hashes e evidências. */
export async function comprovante(db: Db, ctx: Ctx, id: string) {
  const r = await pedido(db, id);
  const v = reqView(r, true);
  const q = (d: Date | null) => (d ? new Date(d).toLocaleString('pt-BR', { timeZone: ctx.timezone }) : '—');
  const linhas: [string, string][] = [
    ['Documento', `${r.code} · ${r.title} (modelo versão ${r.template_version})`], ['Paciente', `${r.paciente} · prontuário ${r.medical_record}`],
    ['Agendamento', r.a_protocolo ?? '—'], ['Situação', v.situacao], ['Solicitado', `${q(r.created_at)} por ${r.created_by}`],
    ['SHA-256 do texto', r.body_sha256],
    ...(r.signed_at ? [['Assinado', `${q(r.signed_at)} por ${r.signer_name} (${r.signer_role === 'titular' ? 'titular' : 'responsável legal'}), pelo ${r.signer_channel === 'portal' ? 'portal do paciente' : 'link pessoal'}`],
                       ['Conferência', 'link pessoal + data de nascimento do cadastro + aceite expresso'], ['IP · navegador', `${r.signer_ip ?? '—'} · ${r.signer_ua ?? '—'}`],
                       ['SHA-256 da assinatura', r.signature_sha256]] as [string, string][] : []),
    ...(r.refused_at ? [['Recusado', `${q(r.refused_at)}: ${r.refuse_reason}`]] as [string, string][] : []),
    ...(r.cancelled_at ? [['Cancelado', `${q(r.cancelled_at)} por ${r.cancelled_by}: ${r.cancel_reason}`]] as [string, string][] : []),
  ];
  const html = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(r.code)} — comprovante</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:24px auto;padding:0 16px;color:#1f2933;line-height:1.5}h1{font-size:1.2rem}
.texto{white-space:pre-line;border:1px solid #ccd;padding:16px;border-radius:8px;margin:16px 0}table{border-collapse:collapse;width:100%;font-size:.92rem}
td{border-bottom:1px solid #e3e8ec;padding:6px 4px;vertical-align:top}td:first-child{width:190px;color:#5f6b76}code{word-break:break-all}</style></head><body>
<h1>${esc(ctx.tenantName)} — comprovante de assinatura eletrônica</h1>
<p>Assinatura eletrônica simples (Lei 14.063/2020, art. 4º, I). O texto abaixo é o que o paciente leu; o SHA-256 confere a integridade.</p>
<div class="texto">${esc(r.body)}</div>
<table>${linhas.map(([k, val]) => `<tr><td>${esc(k)}</td><td>${/SHA-256/.test(k) ? `<code>${esc(val)}</code>` : esc(val)}</td></tr>`).join('')}</table>
<p style="color:#5f6b76;font-size:.85rem">Emitido em ${esc(q(new Date()))} por ${esc(ator(ctx))}.</p></body></html>`;
  await audit(db, ctx, { entity: 'signature_request', entityId: id, action: 'comprovante' });
  return { nome: `${r.code}-comprovante.html`, html };
}

// ---------------------------------------------------------------- lado do paciente (link e portal)

/** Sem login: do token ao hospital. */
export async function localizar(db: Db, token: string) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM signature_lookup($1)`, [sha(token)]);
  return (r ?? null) as { request_id: string; tenant_id: string } | null;
}

const ticketDe = (id: string, exp: number) => `${exp}.${createHmac('sha256', config.slotTokenSecret).update(`assinatura:${id}:${exp}`).digest('base64url')}`;
/** Comprovante curto de que a data de nascimento foi conferida (vai num campo oculto do formulário; sem cookie). */
export function emitirTicket(id: string) { return ticketDe(id, Math.floor(Date.now() / 1000) + TICKET_MIN * 60); }
export function ticketValido(id: string, t: unknown) {
  const m = typeof t === 'string' ? /^(\d{10})\.[A-Za-z0-9_-]{43}$/.exec(t) : null;
  if (!m || Number(m[1]) < Date.now() / 1000) return false;
  const esperado = Buffer.from(ticketDe(id, Number(m[1])));
  return esperado.length === Buffer.from(t as string).length && timingSafeEqual(esperado, Buffer.from(t as string));
}

/** O que a página do paciente mostra. */
export async function documento(db: Db, id: string, tenantId: string) {
  const r = await pedido(db, id);
  const { rows: [t] } = await db.query(`SELECT name, timezone FROM tenants WHERE id = $1`, [tenantId]);
  return { id: r.id, patient_id: r.patient_id as string, hospital: t.name as string, fuso: t.timezone as string, codigo: r.code, titulo: r.title,
           primeiro_nome: String(r.paciente).split(' ')[0], situacao: situacaoDe(r), texto: r.body as string, hash_texto: r.body_sha256 as string,
           restantes: TENTATIVAS - r.failed_attempts, assinatura: reqView(r).assinatura };
}

/** Confere a data de nascimento pelo link: devolve o ticket ou conta o erro (5 bloqueiam). */
export async function conferir(db: Db, id: string, tenantId: string, b: z.infer<typeof nascimentoSchema>, ip: string) {
  const { rows: [r] } = await db.query(
    `SELECT r.*, to_char(p.birth_date, 'YYYY-MM-DD') AS nasc, p.name FROM signature_requests r JOIN patients p ON p.id = r.patient_id WHERE r.id = $1 FOR UPDATE OF r`, [id]);
  if (situacaoDe(r) !== 'pendente') return { ok: false as const, situacao: situacaoDe(r), restantes: 0 };
  const certo = r.nasc && b.nascimento.length === r.nasc.length && timingSafeEqual(Buffer.from(b.nascimento), Buffer.from(r.nasc));
  if (!certo) {
    const n = r.failed_attempts + 1;
    await db.query(`UPDATE signature_requests SET failed_attempts = $2::int, blocked_at = CASE WHEN $2::int >= $3::int THEN now() END WHERE id = $1`, [id, n, TENTATIVAS]);
    if (n >= TENTATIVAS) await registrar(db, tenantId, id, r.name, ip, 'bloqueio', { tentativas: n });
    return { ok: false as const, situacao: n >= TENTATIVAS ? 'bloqueado' : 'pendente', restantes: TENTATIVAS - n };
  }
  await db.query(`UPDATE signature_requests SET failed_attempts = 0, viewed_at = coalesce(viewed_at, now()) WHERE id = $1`, [id]);
  return { ok: true as const, ticket: emitirTicket(id) };
}

async function registrar(db: Db, tenantId: string, id: string, nome: string, ip: string, action: string, diff: unknown) {
  await db.query(
    `INSERT INTO audit_logs (tenant_id, entity, entity_id, action, origin, actor_type, actor_id, actor_name, ip, diff)
     VALUES ($1, 'signature_request', $2, $3, 'sistema', 'paciente', NULL, $4, $5, $6)`,
    [tenantId, id, action, `${nome} (assinatura eletrônica)`, ip.slice(0, 60), diff ? JSON.stringify(diff) : null]);
}

/** Assina: o chamador já conferiu a identidade (ticket do link ou sessão do portal). */
export async function assinar(db: Db, id: string, tenantId: string, b: z.infer<typeof assinarSchema>, canal: 'link' | 'portal', ip: string, ua: string) {
  const r = await pedido(db, id, true);
  if (situacaoDe(r) !== 'pendente') throw new AppError(409, 'DOCUMENTO_FECHADO', `O documento está ${situacaoDe(r)}`);
  const em = new Date();
  const hash = sha(JSON.stringify({ codigo: r.code, texto: r.body_sha256, nome: b.nome, vinculo: b.vinculo, canal, em: em.toISOString(), ip }));
  await db.query(
    `UPDATE signature_requests SET status = 'assinado', signed_at = $2, signer_name = $3, signer_role = $4, signer_channel = $5, signer_ip = $6, signer_ua = $7,
            signature_sha256 = $8, viewed_at = coalesce(viewed_at, $2) WHERE id = $1`,
    [id, em, b.nome, b.vinculo, canal, ip.slice(0, 60), ua.slice(0, 300) || null, hash]);
  await registrar(db, tenantId, id, b.nome, ip, 'assinatura', { codigo: r.code, vinculo: b.vinculo, canal, hash });
  return documento(db, id, tenantId);
}

export async function recusar(db: Db, id: string, tenantId: string, b: z.infer<typeof recusarSchema>, ip: string) {
  const r = await pedido(db, id, true);
  if (situacaoDe(r) !== 'pendente') throw new AppError(409, 'DOCUMENTO_FECHADO', `O documento está ${situacaoDe(r)}`);
  await db.query(`UPDATE signature_requests SET status = 'recusado', refused_at = now(), refuse_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await registrar(db, tenantId, id, r.paciente, ip, 'recusa', { motivo: b.motivo });
  return documento(db, id, tenantId);
}

/** Pendentes do paciente, para o portal. */
export async function pendentesDoPaciente(db: Db, patientId: string) {
  const { rows } = await db.query(`${REQ_SQL} WHERE r.patient_id = $1 AND r.status = 'pendente' AND r.blocked_at IS NULL AND r.expires_at > now() ORDER BY r.created_at`, [patientId]);
  return rows.map((r: any) => ({ id: r.id, codigo: r.code, titulo: r.title, agendamento: r.a_protocolo, criado_em: r.created_at }));
}
