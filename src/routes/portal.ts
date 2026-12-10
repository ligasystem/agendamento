/**
 * Portal do paciente (ADR-090): páginas sem script (o CSP do painel vale aqui), geradas no servidor.
 *  - GET/POST /portal/l/:token → confere a data de nascimento e abre a sessão (cookie HttpOnly, SameSite=Lax, só em /portal).
 *  - GET /portal/ → agendamentos, laudos, histórico, financeiro e privacidade.
 *  - POST /portal/{confirmar,cancelar}/:id, /portal/consentimento, /portal/pedido, /portal/sair → com token anti-CSRF.
 * As mensagens de volta vão por código fixo na URL (?m=...), nunca por texto livre.
 */
import express, { type Request, type Response } from 'express';
import { createHash } from 'node:crypto';
import { pool, withTenantTx } from '../db.js';
import { AppError } from '../lib/errors.js';
import * as portal from '../services/portal.js';
import { TIPOS } from '../services/lgpd.js';
import * as ass from '../services/assinatura.js';
import { corpoDocumento, corpoFechado } from './assinar.js';

export const portalRouter = express.Router();
portalRouter.use(express.urlencoded({ extended: false, limit: '8kb' }));

const COOKIE = 'lsportal';
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const quando = (d: Date | string, tz: string) => new Date(d).toLocaleString('pt-BR', { timeZone: tz, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const dia = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const csrfDe = (sessao: string) => createHash('sha256').update(`${sessao}:csrf`).digest('hex').slice(0, 32);

const MSG: Record<string, [string, boolean]> = {
  confirmado: ['Presença confirmada. Obrigado!', false],
  cancelado: ['Agendamento cancelado. Se quiser remarcar, fale com a recepção ou pelo WhatsApp.', false],
  consentimento: ['Preferência de privacidade registrada.', false],
  pedido: ['Pedido registrado. O hospital responde em até 15 dias.', false],
  assinado: ['Documento assinado. Obrigado!', false],
  recusado: ['Documento recusado. A recepção foi avisada.', false],
  DOCUMENTO_FECHADO: ['Esse documento não está mais disponível para assinatura.', true],
  CANCELAMENTO_FORA_DO_PRAZO: ['Esse agendamento está perto demais para cancelar pelo portal. Fale com a recepção.', true],
  HORARIO_PASSADO: ['Esse horário já passou.', true],
  TRANSICAO_INVALIDA: ['Esse agendamento não pode mais ser alterado pelo portal.', true],
  VALIDACAO: ['Confira os dados do formulário.', true],
  erro: ['Não foi possível concluir. Tente de novo ou fale com a recepção.', true],
};

function pagina(res: Response, status: number, titulo: string, corpo: string) {
  res.status(status).type('html').setHeader('Referrer-Policy', 'no-referrer').setHeader('Cache-Control', 'no-store');
  res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(titulo)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;padding:20px 16px 48px;color:#1f2933;background:#f7f9fa;line-height:1.5}
h1{font-size:1.35rem;margin:0 0 4px}h2{font-size:1.1rem;margin:28px 0 8px}.muted{color:#5f6b76;font-size:.92rem}
.card{background:#fff;border:1px solid #e3e8ec;border-radius:12px;padding:14px 16px;margin:10px 0}.card b{font-weight:600}
.aviso{background:#fff7e6;border-color:#f3d19c}.ok{background:#ecfdf3;border-color:#a6e3bf}.erro{background:#fdecec;border-color:#f3b2b2}
label{display:block;margin:10px 0 4px;font-weight:600}input[type=text],input[type=date],select,textarea{width:100%;box-sizing:border-box;padding:10px;border:1px solid #c9d2d9;border-radius:8px;font-size:1rem;font-family:inherit}
button{background:#0f766e;color:#fff;border:0;border-radius:8px;padding:10px 16px;font-size:.98rem;cursor:pointer;margin-top:8px}
button.sec{background:#fff;color:#0f766e;border:1px solid #0f766e}button.perigo{background:#fff;color:#b42318;border:1px solid #b42318}
.linha{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.linha form{margin:0}details{margin-top:6px}summary{cursor:pointer;color:#0f766e}
.tag{display:inline-block;font-size:.8rem;padding:1px 8px;border-radius:10px;background:#e8eef2;margin-left:6px}.topo{display:flex;justify-content:space-between;align-items:flex-start;gap:8px}
.pre{white-space:pre-line}table{width:100%;border-collapse:collapse}td{padding:6px 0;border-bottom:1px solid #eef1f3;vertical-align:top}td.v{text-align:right;white-space:nowrap}</style>
</head><body>${corpo}</body></html>`);
}
const simples = (res: Response, status: number, titulo: string, texto: string) =>
  pagina(res, status, titulo, `<h1>${esc(titulo)}</h1><div class="card aviso">${esc(texto)}</div>`);
const invalido = (res: Response) => simples(res, 404, 'Link inválido', 'Este link não existe ou foi substituído. Peça um novo link à recepção ou pelo WhatsApp do hospital.');

const SITUACAO_LINK: Record<string, string> = {
  revogado: 'Este link foi substituído ou cancelado. Use o link mais recente ou peça um novo à recepção.',
  bloqueado: 'Este link foi bloqueado depois de várias tentativas com a data de nascimento errada. Peça um novo link à recepção.',
  vencido: 'Este link venceu. Peça um novo link à recepção ou pelo WhatsApp do hospital.',
};

function lerCookie(req: Request) {
  const c = req.header('cookie') ?? '';
  const m = c.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{32})(?:;|$)`));
  return m?.[1] ?? null;
}
function gravarCookie(req: Request, res: Response, valor: string, maxAge: number) {
  res.setHeader('Set-Cookie', `${COOKIE}=${valor}; Path=/portal; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? '; Secure' : ''}`);
}

async function semLogin<T>(fn: (c: any) => Promise<T>) {
  const c = await pool.connect();
  try { return await fn(c); } finally { c.release(); }
}

function falha(res: Response, e: unknown) {
  console.error('[portal]', e);
  simples(res, 500, 'Portal indisponível', 'Não foi possível abrir o portal agora. Tente de novo em instantes ou fale com a recepção.');
}

// ---------------------------------------------------------------- entrada pelo link

function telaEntrada(res: Response, status: number, e: Awaited<ReturnType<typeof portal.estadoLink>>, erro?: string) {
  pagina(res, status, 'Portal do paciente', `<p class="muted">${esc(e.hospital)}</p><h1>Portal do paciente</h1>
<div class="card"><p>Olá, ${esc(e.primeiro_nome)}. Para sua segurança, confirme sua data de nascimento.</p>
${erro ? `<div class="card erro">${esc(erro)}</div>` : ''}
<form method="post"><label for="nascimento">Data de nascimento</label><input type="date" id="nascimento" name="nascimento" required autocomplete="bday">
<button type="submit">Entrar</button></form></div>
<p class="muted">O link é pessoal. Não repasse. A sessão fecha sozinha depois de ${portal.SESSAO_MIN} minutos sem uso.</p>`);
}

portalRouter.get('/l/:token', async (req, res) => {
  try {
    const r = await semLogin((c) => portal.localizarLink(c, String(req.params.token)));
    if (!r) return invalido(res);
    const e = await withTenantTx(r.tenant_id, (db) => portal.estadoLink(db, r.link_id, r.tenant_id), 'portal.link');
    if (e.situacao !== 'ativo') return simples(res, 410, 'Link indisponível', SITUACAO_LINK[e.situacao]);
    telaEntrada(res, 200, e);
  } catch (e) { falha(res, e); }
});

portalRouter.post('/l/:token', async (req, res) => {
  try {
    const r = await semLogin((c) => portal.localizarLink(c, String(req.params.token)));
    if (!r) return invalido(res);
    const b = portal.nascimentoSchema.safeParse(req.body ?? {});
    const out = await withTenantTx(r.tenant_id, async (db) => {
      const e = await portal.estadoLink(db, r.link_id, r.tenant_id);
      if (!b.success) return { e, v: null };
      return { e, v: await portal.conferir(db, r.link_id, r.tenant_id, b.data, req.ip ?? '', req.header('user-agent') ?? '') };
    }, 'portal.conferir');
    if (!out.v) return out.e.situacao !== 'ativo' ? simples(res, 410, 'Link indisponível', SITUACAO_LINK[out.e.situacao]) : telaEntrada(res, 422, out.e, 'Informe a data de nascimento.');
    if (out.v.ok) {
      gravarCookie(req, res, out.v.sessao, 4 * 3600);
      return res.redirect(303, '/portal/');
    }
    if (out.v.situacao !== 'ativo') return simples(res, 410, 'Link indisponível', SITUACAO_LINK[out.v.situacao]);
    telaEntrada(res, 422, out.e, `Data de nascimento não confere. Restam ${out.v.restantes} tentativa(s).`);
  } catch (e) { falha(res, e); }
});

// ---------------------------------------------------------------- área do paciente

async function comSessao(req: Request, res: Response, fn: (db: any, s: portal.Sessao, sessao: string) => Promise<void>) {
  try {
    const tok = lerCookie(req);
    const r = tok ? await semLogin((c) => portal.localizarSessao(c, tok)) : null;
    if (!tok || !r) {
      if (tok) gravarCookie(req, res, '', 0);
      return simples(res, 401, 'Sessão encerrada', 'Sua sessão terminou. Abra de novo o link do portal que você recebeu.');
    }
    const requestId = (req.header('x-request-id') ?? crypto.randomUUID()).slice(0, 64);
    let fechada = false;
    await withTenantTx(r.tenant_id, async (db) => {
      const s = await portal.abrirSessao(db, r, req.ip ?? '', requestId);
      if (!s) { fechada = true; return; }
      await fn(db, s, tok);
    }, `${req.method} /portal${req.route?.path ?? ''}`);
    if (fechada) { gravarCookie(req, res, '', 0); simples(res, 401, 'Sessão encerrada', 'Este link foi substituído ou bloqueado. Peça um novo link à recepção.'); }
  } catch (e) { falha(res, e); }
}

function home(res: Response, s: portal.Sessao, p: Awaited<ReturnType<typeof portal.painel>>, csrf: string, m?: string) {
  const tz = s.ctx.timezone, f = (acao: string, corpo: string, extra = '') => `<form method="post" action="/portal/${acao}"${extra}><input type="hidden" name="csrf" value="${csrf}">${corpo}</form>`;
  const msg = m && MSG[m] ? `<div class="card ${MSG[m][1] ? 'erro' : 'ok'}">${esc(MSG[m][0])}</div>` : '';
  const prox = p.proximos.length ? p.proximos.map((a) => `<div class="card"><div class="topo"><div><b>${esc(a.procedimento)}</b>${a.teleconsulta ? '<span class="tag">teleconsulta</span>' : ''}
<div>${esc(quando(a.inicio, tz))}</div><div class="muted">${esc(a.profissional ?? '')}${a.sala && !a.teleconsulta ? ` · ${esc(a.sala)}` : ''} · protocolo ${esc(a.protocolo)}</div></div>
<span class="tag">${a.situacao === 'confirmado' ? 'confirmado' : a.situacao === 'em_atendimento' ? 'em atendimento' : 'agendado'}</span></div>
${a.teleconsulta ? '<p class="muted">Para entrar na sala de vídeo, use o link da teleconsulta que você recebeu pelo WhatsApp.</p>' : ''}
${a.preparo ? `<details><summary>Preparo${a.preparo.jejum_horas ? ` · jejum de ${esc(a.preparo.jejum_horas)} h` : ''}${a.preparo.acompanhante ? ' · venha acompanhado(a)' : ''}</summary>
<div class="pre">${esc(a.preparo.titulo ?? '')}${a.preparo.instrucoes ? `\n${esc(a.preparo.instrucoes)}` : ''}</div></details>` : ''}
<div class="linha">${a.pode_confirmar ? f(`confirmar/${a.id}`, '<button type="submit">Confirmar presença</button>') : ''}
${a.pode_cancelar ? `<details><summary>Cancelar</summary>${f(`cancelar/${a.id}`, '<label>Motivo</label><input type="text" name="motivo" required minlength="3" maxlength="200"><button type="submit" class="perigo">Cancelar este agendamento</button>')}</details>` : ''}</div></div>`).join('')
    : '<div class="card muted">Nenhum agendamento futuro.</div>';
  const cancelNota = p.cancelamento_ate_horas ? `<p class="muted">Cancelamento pelo portal até ${p.cancelamento_ate_horas} h antes; depois disso, fale com a recepção.</p>` : '';
  const LAUDO: Record<string, string> = { aguardando: 'laudo: aguardando', em_andamento: 'laudo em elaboração', pronto: 'laudo pronto: retire na recepção com documento com foto',
    contato: 'laudo pronto: o hospital vai entrar em contato', entregue: 'laudo entregue' };
  const hist = p.historico.length ? `<div class="card"><table>${p.historico.map((h) => `<tr><td><b>${esc(h.procedimento)}</b><div class="muted">${esc(dia(h.inicio, tz))}${h.profissional ? ` · ${esc(h.profissional)}` : ''}</div></td>
<td class="v muted">${h.laudo ? esc(LAUDO[h.laudo]) : ''}</td></tr>`).join('')}</table></div>` : '<div class="card muted">Nenhum atendimento nos últimos 12 meses.</div>';
  const fin = p.financeiro.itens.length ? `<div class="card aviso"><table>${p.financeiro.itens.map((i) => `<tr><td>${esc(i.procedimento)}<div class="muted">${esc(dia(i.data, tz))}</div></td><td class="v">${brl(i.valor)}</td></tr>`).join('')}
<tr><td><b>Total em aberto</b></td><td class="v"><b>${brl(p.financeiro.total)}</b></td></tr></table><p class="muted">Para pagar ou negociar, fale com a recepção.</p></div>`
    : '<div class="card muted">Nada em aberto.</div>';
  const cons = p.privacidade.consentimentos.map((c) => `<div class="card"><div class="topo"><div>${esc(c.rotulo)}<div class="muted">${c.concedido === null ? 'sem registro' : c.concedido ? 'autorizado' : 'não autorizado'}</div></div>
${f('consentimento', `<input type="hidden" name="finalidade" value="${esc(c.finalidade)}"><input type="hidden" name="concedido" value="${c.concedido ? 'nao' : 'sim'}">
<button type="submit" class="sec">${c.concedido ? 'Retirar autorização' : 'Autorizar'}</button>`)}</div></div>`).join('');
  const peds = p.privacidade.pedidos.length ? `<div class="card"><table>${p.privacidade.pedidos.map((r) => `<tr><td><b>${esc(r.protocolo)}</b> · ${esc(r.tipo)}<div class="muted">recebido em ${esc(dia(r.recebido_em, 'UTC'))}</div></td>
<td class="v muted">${r.respondido_em ? 'respondido' : `prazo ${esc(dia(r.prazo, 'UTC'))}`}</td></tr>`).join('')}</table></div>` : '';
  const tipos = Object.entries(TIPOS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('');
  pagina(res, 200, 'Portal do paciente', `<div class="topo"><div><p class="muted">${esc(s.ctx.tenantName)}</p><h1>Olá, ${esc(s.paciente.nome.split(' ')[0])}</h1>
<p class="muted">Prontuário ${esc(s.paciente.prontuario)} · link válido até ${esc(dia(s.vence_em, tz))}</p></div>${f('sair', '<button type="submit" class="sec">Sair</button>')}</div>
${msg}${p.documentos.length ? `<h2>Documentos para assinar</h2>${p.documentos.map((d) => `<div class="card aviso"><div class="topo"><div><b>${esc(d.titulo)}</b>
<div class="muted">${esc(d.codigo)}${d.agendamento ? ` · agendamento ${esc(d.agendamento)}` : ''}</div></div><a href="/portal/documento/${d.id}">Ler e assinar</a></div></div>`).join('')}` : ''}<h2>Próximos agendamentos</h2>${prox}${cancelNota}<h2>Atendimentos e laudos (12 meses)</h2>${hist}<h2>Financeiro</h2>${fin}
<h2>Privacidade (LGPD)</h2><p class="muted">Avisos essenciais (confirmação, preparo, laudo) chegam sempre. Aqui você escolhe o resto.</p>${cons}${peds}
<details class="card"><summary>Fazer um pedido sobre os meus dados</summary>${f('pedido', `<label>Pedido</label><select name="tipo">${tipos}</select>
<label>Detalhes</label><textarea name="detalhes" rows="4" required minlength="5" maxlength="2000"></textarea><button type="submit">Enviar pedido</button>`)}</details>`);
}

portalRouter.get(['/', ''], (req, res) => comSessao(req, res, async (db, s, tok) => {
  const m = typeof req.query.m === 'string' ? req.query.m : undefined;
  home(res, s, await portal.painel(db, s), csrfDe(tok), m);
}));

/** Ação do paciente: confere o CSRF, executa e volta para o painel com uma mensagem de código fixo. */
function acao(caminho: string, fn: (db: any, s: portal.Sessao, req: Request) => Promise<string>) {
  portalRouter.post(caminho, (req, res) => comSessao(req, res, async (db, s, tok) => {
    if (req.body?.csrf !== csrfDe(tok)) return void simples(res, 403, 'Ação recusada', 'Abra o portal de novo e repita a ação.');
    let m: string;
    try { m = await fn(db, s, req); } catch (e) {
      if (e instanceof AppError) m = MSG[e.code] ? e.code : 'erro';
      else if ((e as any)?.name === 'ZodError') m = 'VALIDACAO';
      else throw e;
    }
    res.redirect(303, `/portal/?m=${m}`);
  }));
}
acao('/confirmar/:id', async (db, s, req) => { await portal.confirmar(db, s, String(req.params.id)); return 'confirmado'; });
acao('/cancelar/:id', async (db, s, req) => { await portal.cancelar(db, s, String(req.params.id), portal.cancelarSchema.parse(req.body)); return 'cancelado'; });
acao('/consentimento', async (db, s, req) => { await portal.consentir(db, s, portal.consentSchema.parse(req.body)); return 'consentimento'; });
acao('/pedido', async (db, s, req) => { await portal.pedir(db, s, portal.pedidoSchema.parse(req.body)); return 'pedido'; });

// Documento para assinar (ADR-091): a sessão do portal já conferiu a data de nascimento
async function docDoPaciente(db: any, s: portal.Sessao, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const d = await ass.documento(db, id, s.ctx.tenantId).catch(() => null);
  return d && d.patient_id === s.paciente.id ? d : null;
}
const voltar = '<p><a href="/portal/">← Voltar ao portal</a></p>';
portalRouter.get('/documento/:id', (req, res) => comSessao(req, res, async (db, s, tok) => {
  const d = await docDoPaciente(db, s, String(req.params.id));
  if (!d) return void simples(res, 404, 'Documento', 'Documento não encontrado.');
  if (d.situacao !== 'pendente') return void pagina(res, 200, d.titulo, voltar + corpoFechado(d));
  pagina(res, 200, d.titulo, voltar + corpoDocumento(d, `/portal/documento/${d.id}`, `<input type="hidden" name="csrf" value="${csrfDe(tok)}">`));
}));
portalRouter.post('/documento/:id', (req, res) => comSessao(req, res, async (db, s, tok) => {
  if (req.body?.csrf !== csrfDe(tok)) return void simples(res, 403, 'Ação recusada', 'Abra o portal de novo e repita a ação.');
  const d = await docDoPaciente(db, s, String(req.params.id));
  if (!d) return void simples(res, 404, 'Documento', 'Documento não encontrado.');
  const ocultos = `<input type="hidden" name="csrf" value="${csrfDe(tok)}">`;
  try {
    if (req.body?.etapa === 'recusar') {
      const b = ass.recusarSchema.safeParse(req.body);
      if (!b.success) return void pagina(res, 422, d.titulo, voltar + corpoDocumento(d, `/portal/documento/${d.id}`, ocultos, 'Informe o motivo da recusa.'));
      await ass.recusar(db, d.id, s.ctx.tenantId, b.data, s.ctx.ip);
      return void res.redirect(303, '/portal/?m=recusado');
    }
    const b = ass.assinarSchema.safeParse(req.body);
    if (!b.success) return void pagina(res, 422, d.titulo, voltar + corpoDocumento(d, `/portal/documento/${d.id}`, ocultos, 'Informe o nome completo e marque que leu e concorda.'));
    await ass.assinar(db, d.id, s.ctx.tenantId, b.data, 'portal', s.ctx.ip, req.header('user-agent') ?? '');
    res.redirect(303, '/portal/?m=assinado');
  } catch (e) {
    if (e instanceof AppError && e.code === 'DOCUMENTO_FECHADO') return void res.redirect(303, '/portal/?m=DOCUMENTO_FECHADO');
    throw e;
  }
}));

portalRouter.post('/sair', (req, res) => comSessao(req, res, async (db, s, tok) => {
  if (req.body?.csrf !== csrfDe(tok)) return void simples(res, 403, 'Ação recusada', 'Abra o portal de novo e repita a ação.');
  const r = await portal.localizarSessao(db, tok);
  if (r) await portal.sair(db, r.session_id);
  gravarCookie(req, res, '', 0);
  simples(res, 200, 'Você saiu do portal', 'Para voltar, abra de novo o link que você recebeu.');
}));

