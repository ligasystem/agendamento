/**
 * Portal do paciente (ADR-090): páginas sem script (o CSP do painel vale aqui), geradas no servidor.
 *  - GET/POST /portal/l/:token → confere a data de nascimento e abre a sessão (cookie HttpOnly, SameSite=Lax, só em /portal).
 *  - GET /portal/ → agendamentos, laudos, histórico, financeiro e privacidade.
 *  - POST /portal/{confirmar,cancelar}/:id, /portal/consentimento, /portal/pedido, /portal/sair → com token anti-CSRF.
 *  - GET /portal/marcar, POST /portal/marcar e /portal/fila → autoagendamento de consulta e exame (ADR-095).
 *  - GET /portal/chegada?c=... (QR da TV) e POST /portal/chegada → a senha do painel de chamada (ADR-104).
 *  - GET/POST /portal/sintomas → diário de sintomas depois da quimio, com o aviso de alarme (ADR-105).
 * As mensagens de volta vão por código fixo na URL (?m=...), nunca por texto livre.
 */
import express, { type Request, type Response } from 'express';
import { createHash } from 'node:crypto';
import { pool, withTenantTx } from '../db.js';
import { AppError } from '../lib/errors.js';
import * as portal from '../services/portal.js';
import { TIPOS } from '../services/lgpd.js';
import * as ass from '../services/assinatura.js';
import * as agenda from '../services/portalAgenda.js';
import * as atd from '../services/atestados.js';
import * as rec from '../services/receituario.js';
import * as pre from '../services/preConsulta.js';
import * as encm from '../services/encaminhamentos.js';
import * as pex from '../services/pedidoExames.js';
import * as rlm from '../services/relatorioMedico.js';
import * as ch from '../services/chamada.js';
import * as ds from '../services/diarioSintomas.js';
import { corpoDocumento, corpoFechado } from './assinar.js';

export const portalRouter = express.Router();
portalRouter.use(express.urlencoded({ extended: false, limit: '32kb' }));   // o questionário pré-consulta tem textos livres

const COOKIE = 'lsportal';
/** Código da TV lido sem sessão: guardado 15 min para, depois de entrar pelo link, voltar à chegada. */
const COOKIE_CHEGADA = 'lschegada';
const cookieChegada = (req: Request, valor: string, maxAge: number) =>
  `${COOKIE_CHEGADA}=${valor}; Path=/portal; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? '; Secure' : ''}`;
const lerCodigoChegada = (req: Request) => (req.header('cookie') ?? '').match(/(?:^|;\s*)lschegada=([A-HJ-NP-Z2-9]{6})(?:;|$)/)?.[1] ?? null;
const codigoValido = (c: unknown) => (typeof c === 'string' ? c.toUpperCase().replace(/[^A-Z0-9]/g, '') : '').match(/^[A-HJ-NP-Z2-9]{6}$/)?.[0] ?? null;
/** Chegada pelo portal (ADR-104): agendamentos de hoje que aceitam a chegada agora, com o código da TV. */
function chegadaForm(cs: { id: string; procedimento: string; sala: string; inicio: Date }[], csrf: string, tz: string, codigo = '') {
  const hora = (d: Date) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
  return `<div class="card aviso"><b>Chegou ao hospital?</b><p class="muted">Leia com a câmera do celular o QR da TV da recepção, ou digite o código de 6 letras que aparece nela, para pegar a sua senha.</p>
${cs.map((c) => `<form method="post" action="/portal/chegada"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="agendamento_id" value="${esc(c.id)}">
<div><b>${esc(c.procedimento)}</b> · ${esc(hora(c.inicio))} · ${esc(c.sala)}</div>
${codigo ? `<input type="hidden" name="codigo" value="${esc(codigo)}">` : '<label>Código da TV</label><input type="text" name="codigo" required minlength="6" maxlength="7" autocomplete="off" style="text-transform:uppercase">'}
<button type="submit">Confirmar chegada e pegar a senha</button></form>`).join('')}
<p class="muted">Tem direito a atendimento prioritário (gestante, lactante, criança de colo, pessoa com deficiência ou obesa)? Avise a recepção depois de pegar a senha. A prioridade por idade já vem do cadastro.</p></div>`;
}
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const quando = (d: Date | string, tz: string) => new Date(d).toLocaleString('pt-BR', { timeZone: tz, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const dia = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
/** Senha de hoje (ADR-099): o paciente acompanha a chamada pelo celular. */
function senhasHoje(ss: Awaited<ReturnType<typeof portal.painel>>['senhas']) {
  const ativas = ss.filter((q) => q.situacao === 'aguardando' || q.situacao === 'chamado' || q.situacao === 'ausente');
  if (!ativas.length) return '';
  const SIT: Record<string, string> = { aguardando: 'Aguarde ser chamado pela TV da recepção.', chamado: 'Você foi chamado: dirija-se à sala.',
    ausente: 'Você foi chamado e não apareceu. Fale com a recepção.' };
  return ativas.map((q) => `<div class="card ${q.situacao === 'chamado' ? 'ok' : q.situacao === 'ausente' ? 'aviso' : ''}"><div class="muted">Sua senha de hoje · ${esc(q.procedimento)}</div>
<div style="font-size:2.4rem;font-weight:800;letter-spacing:.04em">${esc(q.senha)}</div><div><b>${esc(q.sala)}</b></div><div class="muted">${esc(SIT[q.situacao])}</div></div>`).join('');
}
/** Diário de sintomas (ADR-105): o atalho e os últimos relatos, com o que a equipe fez. */
function sintomasDoPortal(sd: Awaited<ReturnType<typeof portal.painel>>['sintomas'], tz: string) {
  if (!sd.pode && !sd.relatos.length) return '';
  const hora = (d: Date | string) => new Date(d).toLocaleString('pt-BR', { timeZone: tz, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const sit = (r: (typeof sd.relatos)[number]) => r.alerta === 'tratado' ? `a equipe registrou o contato em ${hora(r.contato_em!)}`
    : r.severidade === 'urgente' ? 'sinal de alarme: a equipe vai ligar em até 1 hora' : r.severidade === 'moderado' ? 'a equipe vai ligar em até 24 horas' : 'registrado';
  return `<h2>Como você está?</h2><div class="card"><p>Depois da quimioterapia, conte para a equipe como você está: febre, enjoo, diarreia, feridas na boca, falta de ar.</p>
${sd.pode ? '<p><a href="/portal/sintomas">Registrar sintomas</a></p>' : ''}${sd.relatos.map((r) => `<div style="border-top:1px solid #e3e8ec;padding:8px 0"><b>${esc(hora(r.em))}</b> · ${esc(sit(r))}
<div class="muted">${esc([r.temperatura !== null ? `${String(r.temperatura).replace('.', ',')} °C` : '', ...r.sintomas].filter(Boolean).join(', ') || 'sem sintomas')}</div></div>`).join('')}
<p class="muted">Em emergência (falta de ar forte, sangramento, desmaio), não espere: vá ao pronto atendimento ou ligue 192.</p></div>`;
}
/** Busca ativa de faltosos (ADR-106): a falta recente, sem julgamento, com o caminho para remarcar. */
function faltasDoPortal(fs: Awaited<ReturnType<typeof portal.painel>>['faltas'], tz: string) {
  if (!fs.length) return '';
  const quando = (d: Date | string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
  return `<h2>Sentimos sua falta</h2>${fs.map((f) => `<div class="card aviso"><b>${esc(f.procedimento)}</b> · ${esc(quando(f.em))}
<div class="muted">Você não veio a este atendimento. Seguir o tratamento é importante: vamos remarcar.</div>
${f.marcar_pelo_portal ? `<p><a href="/portal/marcar?proc=${esc(f.procedimento_id)}">Remarcar</a></p>`
  : '<p class="muted">Para remarcar, fale com a recepção ou responda pelo WhatsApp.</p>'}</div>`).join('')}`;
}
/** Retornos programados ainda sem agendamento (ADR-098): marcar pelo portal quando o procedimento permite. */
function retornosAbertos(rs: Awaited<ReturnType<typeof portal.painel>>['retornos']) {
  const abertos = rs.filter((r) => r.situacao === 'pendente' || r.situacao === 'atrasado');
  if (!abertos.length) return '';
  const br = (iso: string) => iso.split('-').reverse().join('/');
  return `<h2>Retornos</h2>${abertos.map((r) => `<div class="card${r.situacao === 'atrasado' ? ' aviso' : ''}"><b>Retorno${r.profissional ? ` com ${esc(r.profissional)}` : ''}</b>
<div class="muted">${esc(r.procedimento.nome)} · ${r.situacao === 'atrasado' ? 'estava previsto para' : 'previsto para'} ${esc(br(r.data_prevista))}</div>
${r.marcar_pelo_portal ? `<p><a href="/portal/marcar?proc=${esc(r.procedimento.id)}&amp;de=${esc(r.marcar_a_partir_de)}">Marcar o retorno</a></p>`
  : '<p class="muted">Para marcar, fale com a recepção ou responda pelo WhatsApp.</p>'}</div>`).join('')}`;
}
/** Encaminhamentos (ADR-101): ver e imprimir; no interno ainda sem agendamento, marcar pelo portal quando a consulta permite. */
function encaminhamentosDoPortal(es: Awaited<ReturnType<typeof portal.painel>>['encaminhamentos'], tz: string) {
  if (!es.length) return '';
  const dia = (d: Date | string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
  const situ = (e: (typeof es)[number]) => e.destino === 'externo' ? (e.situacao === 'contrarreferido' ? 'resposta do especialista recebida' : 'leve a guia ao serviço indicado')
    : e.situacao === 'realizado' ? 'consulta realizada' : e.situacao === 'agendado' ? `consulta marcada para ${dia(e.agendado_para!)}` : 'falta marcar a consulta';
  return `<h2>Encaminhamentos (12 meses)</h2><div class="card"><table>${es.map((e) => `<tr><td><b>${esc(e.especialidade)}</b>${e.servico ? ` · ${esc(e.servico)}` : ''}${e.prioridade === 'eletivo' ? '' : ` · ${esc(encm.PRIORIDADE_NOME[e.prioridade])}`}
<div class="muted">${esc(e.codigo)} · ${esc(dia(e.emitido_em))} · ${esc(situ(e))}</div>${['pendente', 'atrasado'].includes(e.situacao) ? (e.marcar_pelo_portal
  ? `<div><a href="/portal/marcar?proc=${esc(e.procedimento_id!)}">Marcar a consulta</a></div>` : '<div class="muted">Para marcar, fale com a recepção ou pelo WhatsApp.</div>') : ''}</td>
<td class="v"><a href="/portal/encaminhamento/${e.id}">Ver e imprimir</a></td></tr>`).join('')}</table></div>`;
}
/** Pedidos de exame (ADR-102): ver e imprimir; exame do hospital ainda sem agendamento, marcar pelo portal quando permitido. */
function pedidosDoPortal(ps: Awaited<ReturnType<typeof portal.painel>>['pedidosExames'], tz: string) {
  if (!ps.length) return '';
  const dia = (d: Date | string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
  const item = (i: (typeof ps)[number]['itens'][number]) => `<div>${esc(i.exame)} · <span class="muted">${i.situacao === 'fora' ? 'fazer em outro serviço'
    : i.situacao === 'realizado' ? 'realizado' : i.situacao === 'agendado' ? `marcado para ${dia(i.agendado_para!)}` : 'falta marcar'}</span>${i.marcar_pelo_portal
    ? ` · <a href="/portal/marcar?proc=${esc(i.procedimento_id!)}">Marcar</a>` : ''}</div>`;
  return `<h2>Pedidos de exame (12 meses)</h2><div class="card"><table>${ps.map((x) => `<tr><td><b>${esc(x.codigo)}</b>${x.urgente ? ' · urgente' : ''} <span class="muted">· ${esc(dia(x.emitido_em))}</span>
${x.itens.map(item).join('')}${x.itens.some((i) => i.situacao === 'pendente' && !i.marcar_pelo_portal) ? '<div class="muted">Para marcar os exames do hospital, fale com a recepção ou pelo WhatsApp.</div>' : ''}</td>
<td class="v"><a href="/portal/pedido-exames/${x.id}">Ver e imprimir</a></td></tr>`).join('')}</table></div>`;
}
/** Relatórios médicos (ADR-103): ver e imprimir os válidos dos últimos 12 meses. */
function relatoriosDoPortal(rs: Awaited<ReturnType<typeof portal.painel>>['relatorios'], tz: string) {
  if (!rs.length) return '';
  const dia = (d: Date | string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
  return `<h2>Relatórios médicos (12 meses)</h2><div class="card"><table>${rs.map((r) => `<tr><td><b>${esc(r.finalidade)}</b>${r.destinatario ? ` · ${esc(r.destinatario)}` : ''}
<div class="muted">${esc(r.codigo)} · ${esc(dia(r.emitido_em))} · ${esc(r.medico)}</div></td><td class="v"><a href="/portal/relatorio/${r.id}">Ver e imprimir</a></td></tr>`).join('')}</table></div>`;
}
const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const csrfDe = (sessao: string) => createHash('sha256').update(`${sessao}:csrf`).digest('hex').slice(0, 32);

const MSG: Record<string, [string, boolean]> = {
  confirmado: ['Presença confirmada. Obrigado!', false],
  cancelado: ['Agendamento cancelado. Se quiser remarcar, fale com a recepção ou pelo WhatsApp.', false],
  consentimento: ['Preferência de privacidade registrada.', false],
  pedido: ['Pedido registrado. O hospital responde em até 15 dias.', false],
  assinado: ['Documento assinado. Obrigado!', false],
  questionario: ['Questionário enviado. Obrigado! A equipe confere as respostas no seu atendimento.', false],
  agendado: ['Agendamento marcado! Ele já aparece abaixo, com o preparo. Você também recebe a confirmação pelo WhatsApp.', false],
  fila: ['Você entrou na fila de espera. Quando abrir um horário, o hospital avisa pelo WhatsApp.', false],
  chegada: ['Chegada confirmada! Sua senha está abaixo: acompanhe a chamada pela TV.', false],
  sintomas_ok: ['Sintomas registrados. Obrigado! A equipe vê o seu relato na próxima consulta.', false],
  sintomas_moderado: ['Sintomas registrados. A equipe vai ligar para você em até 24 horas. Se piorar, ligue para o hospital ou vá ao pronto atendimento.', true],
  sintomas_urgente: ['ATENÇÃO: o que você relatou é um sinal de alarme. A equipe vai ligar em até 1 hora. Se piorar ou se não receber a ligação, vá agora ao pronto atendimento.', true],
  LIMITE_DE_RELATOS: ['Muitos relatos em 24 horas. Se piorou, ligue para o hospital ou vá ao pronto atendimento.', true],
  CODIGO_CHEGADA_INVALIDO: ['Código vencido ou errado. Leia de novo o QR da TV do hospital (ele muda a cada 5 minutos).', true],
  CEDO_DEMAIS: ['Ainda é cedo: a chegada pelo portal abre 2 horas antes do horário marcado.', true],
  HORARIO_PASSOU: ['O horário desse agendamento já passou. Fale com a recepção.', true],
  JA_TEM_SENHA: ['Esse agendamento já tem senha. Ela está abaixo.', true],
  NAO_E_HOJE: ['A chegada é só para agendamentos de hoje.', true],
  AGENDAMENTO_INATIVO: ['Esse agendamento não está ativo. Fale com a recepção.', true],
  LIMITE_PORTAL: ['Você já tem o máximo de agendamentos marcados pelo portal. Para marcar mais, fale com a recepção.', true],
  JA_AGENDADO: ['Você já tem esse procedimento marcado. Para trocar o horário, cancele o atual ou fale com a recepção.', true],
  SLOT_INDISPONIVEL: ['Esse horário acabou de ser ocupado. Escolha outro.', true],
  SLOT_TOKEN_EXPIRADO: ['A lista de horários ficou desatualizada. Escolha de novo.', true],
  SLOT_TOKEN_INVALIDO: ['A lista de horários ficou desatualizada. Escolha de novo.', true],
  SLOT_DESATUALIZADO: ['A lista de horários ficou desatualizada. Escolha de novo.', true],
  PACIENTE_COM_CONFLITO: ['Você já tem outro agendamento nesse horário. Escolha outro.', true],
  ANTECEDENCIA_INSUFICIENTE: ['Esse horário está perto demais para marcar pelo portal. Escolha outro ou fale com a recepção.', true],
  REQUER_ATENDIMENTO_HUMANO: ['Esse procedimento é marcado somente pela equipe. Fale com a recepção.', true],
  PROCEDIMENTO_INDISPONIVEL: ['Esse procedimento não está disponível para marcar pelo portal.', true],
  PENDENCIA_FINANCEIRA: ['Há uma pendência financeira no seu cadastro. Fale com a recepção para marcar.', true],
  NAO_COBERTO: ['Seu convênio não cobre esse procedimento. Fale com a recepção para ver as opções.', true],
  CARTEIRINHA_VENCIDA: ['A carteirinha do convênio estará vencida na data. Atualize na recepção.', true],
  CONVENIO_INVALIDO: ['Há um problema no convênio do seu cadastro. Fale com a recepção.', true],
  ESTOQUE_INSUFICIENTE: ['Não há material disponível para esse horário. Escolha outro dia.', true],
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
  res.append('Set-Cookie', `${COOKIE}=${valor}; Path=/portal; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${req.secure ? '; Secure' : ''}`);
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
      const cod = lerCodigoChegada(req);   // veio do QR da TV sem sessão: volta para a chegada
      if (cod) { res.append('Set-Cookie', cookieChegada(req, '', 0)); return res.redirect(303, `/portal/chegada?c=${cod}`); }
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
    // A resposta só sai depois do COMMIT: sem isso o navegador seguia o redirect (ou o teste pedia o painel)
    // antes de a transação terminar e via o estado antigo (sessão ainda aberta, agendamento ainda ausente).
    const end = res.end.bind(res) as (...a: any[]) => Response;
    let segurada: any[] | null = null;
    (res as any).end = (...a: any[]) => { segurada = a; return res; };
    try {
      await withTenantTx(r.tenant_id, async (db) => {
        const s = await portal.abrirSessao(db, r, req.ip ?? '', requestId);
        if (!s) { fechada = true; return; }
        await fn(db, s, tok);
      }, `${req.method} /portal${req.route?.path ?? ''}`);
    } catch (e) {
      (res as any).end = end;
      res.removeHeader('Set-Cookie'); res.removeHeader('Location');
      throw e;
    }
    (res as any).end = end;
    if (segurada) return void end(...(segurada as any[]));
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
${a.questionario === 'revisado' ? '<p class="muted">Questionário pré-consulta: conferido pela equipe.</p>'
  : a.pode_responder_questionario ? `<p><a href="/portal/questionario/${a.id}">${a.questionario === 'respondido' ? 'Questionário pré-consulta respondido: ver ou corrigir' : 'Responder o questionário pré-consulta (5 minutos)'}</a></p>` : ''}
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
<div class="muted">${esc(d.codigo)}${d.agendamento ? ` · agendamento ${esc(d.agendamento)}` : ''}</div></div><a href="/portal/documento/${d.id}">Ler e assinar</a></div></div>`).join('')}` : ''}${p.chegadas.length ? chegadaForm(p.chegadas, csrf, tz) : ''}${senhasHoje(p.senhas)}${faltasDoPortal(p.faltas, tz)}${sintomasDoPortal(p.sintomas, tz)}${retornosAbertos(p.retornos)}<div class="topo"><h2>Próximos agendamentos</h2><a href="/portal/marcar" style="margin-top:28px">+ Marcar consulta ou exame</a></div>${prox}${cancelNota}<h2>Atendimentos e laudos (12 meses)</h2>${hist}${p.atestados.length ? `<h2>Atestados e declarações</h2><div class="card"><table>${p.atestados.map((d) => `<tr><td><b>${esc(atd.TITULO[d.tipo as keyof typeof atd.TITULO])}</b>${d.acompanhante ? ` · acompanhante ${esc(d.acompanhante)}` : ''}<div class="muted">${esc(d.codigo)} · ${esc(dia(d.emitido_em, tz))}</div></td><td class="v"><a href="/portal/atestado/${d.id}">Ver e imprimir</a></td></tr>`).join('')}</table></div>` : ''}${p.receitas.length ? `<h2>Receitas (12 meses)</h2><div class="card"><table>${p.receitas.map((r) => `<tr><td><b>${esc(rec.TITULO[r.tipo])}</b> · ${r.itens} item(ns)<div class="muted">${esc(r.codigo)} · ${esc(dia(r.emitida_em, tz))}${r.validade ? ` · ${r.situacao === 'vencida' ? 'vencida em' : 'válida até'} ${esc(r.validade.split('-').reverse().join('/'))}` : ''}</div></td><td class="v"><a href="/portal/receita/${r.id}">Ver e imprimir</a></td></tr>`).join('')}</table><p class="muted">A receita de controle especial e a de antimicrobiano valem com a assinatura do médico no papel, nas duas vias.</p></div>` : ''}${relatoriosDoPortal(p.relatorios, tz)}${encaminhamentosDoPortal(p.encaminhamentos, tz)}${pedidosDoPortal(p.pedidosExames, tz)}<h2>Financeiro</h2>${fin}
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
acao('/chegada', async (db, s, req) => {
  const b = ch.chegadaPortalSchema.safeParse(req.body);
  if (!b.success) throw new AppError(422, 'CODIGO_CHEGADA_INVALIDO', 'código');
  await ch.chegadaPortal(db, s.ctx, s.paciente.id, b.data); return 'chegada';
});

// Diário de sintomas (ADR-105)
const opcoesGrau = (sel = 0) => ds.GRAUS.map((g, i) => `<option value="${i}"${i === sel ? ' selected' : ''}>${esc(g[0].toUpperCase() + g.slice(1))}</option>`).join('');
portalRouter.get('/sintomas', (req, res) => comSessao(req, res, async (db, s, tok) => {
  if (!(await ds.podeRelatar(db, s.paciente.id))) return void simples(res, 404, 'Diário de sintomas', 'O diário de sintomas é para quem está em quimioterapia. Fale com a equipe.');
  pagina(res, 200, 'Diário de sintomas', `<p><a href="/portal/">← Voltar ao portal</a></p><h1>Como você está?</h1>
<div class="card aviso">Em emergência (falta de ar forte, sangramento, desmaio), não espere: vá ao pronto atendimento ou ligue 192.</div>
<form method="post" action="/portal/sintomas" class="card"><input type="hidden" name="csrf" value="${csrfDe(tok)}">
<label for="temperatura">Temperatura (se mediu), em °C</label><input type="text" id="temperatura" name="temperatura" inputmode="decimal" maxlength="4" placeholder="ex.: 37,5">
${(Object.keys(ds.SINTOMAS) as ds.Sintoma[]).map((k) => `<label for="g_${k}">${esc(ds.SINTOMAS[k])}</label><select id="g_${k}" name="g_${k}">${opcoesGrau()}</select>`).join('')}
<label for="observacao">Quer contar mais alguma coisa? (opcional)</label><textarea id="observacao" name="observacao" rows="3" maxlength="1000"></textarea>
<button type="submit">Enviar para a equipe</button></form>`);
}));
acao('/sintomas', async (db, s, req) => {
  const b = req.body ?? {};
  const t = String(b.temperatura ?? '').trim().replace(',', '.');
  const r = await ds.relatarPeloPortal(db, s.ctx, s.paciente.id, ds.relatoSchema.parse({
    itens: (Object.keys(ds.SINTOMAS) as ds.Sintoma[]).map((k) => ({ sintoma: k, grau: Number(b[`g_${k}`] ?? 0) })),
    temperatura: t ? Number(t) : undefined, observacao: String(b.observacao ?? '').trim() || undefined,
  }));
  return r.severidade === 'urgente' ? 'sintomas_urgente' : r.severidade === 'moderado' ? 'sintomas_moderado' : 'sintomas_ok';
});

// Chegada pelo QR da TV (ADR-104): com sessão, mostra os agendamentos de hoje; sem sessão, guarda o código e pede o link.
portalRouter.get('/chegada', (req, res) => {
  const cod = codigoValido(req.query.c);
  const tok = lerCookie(req);
  if (cod) res.append('Set-Cookie', cookieChegada(req, cod, 900));   // se a sessão tiver vencido, volta aqui depois do link
  if (!tok) {
    return simples(res, 401, 'Confirmar chegada', 'Para pegar a sua senha, abra o link do portal que você recebeu pelo WhatsApp e informe a data de nascimento: a confirmação da chegada aparece em seguida. Sem o link, fale com a recepção.');
  }
  return comSessao(req, res, async (db, s, t) => {
    if (cod) res.setHeader('Set-Cookie', cookieChegada(req, '', 0));   // com sessão, o código não precisa ficar guardado
    const cs = await ch.chegadasPossiveis(db, s.ctx, s.paciente.id);
    const senhas = (await ch.doPacienteHoje(db, s.ctx, s.paciente.id)).filter((q) => ['aguardando', 'chamado'].includes(q.situacao));
    const corpo = cs.length ? chegadaForm(cs, csrfDe(t), s.ctx.timezone, cod ?? '')
      : `<div class="card">${senhas.length ? `Você já tem a senha <b>${esc(senhas.map((q) => q.senha).join(', '))}</b>.` : 'Nenhum agendamento seu de hoje aceita a chegada pelo portal agora (ela abre 2 horas antes do horário). Fale com a recepção.'}</div>`;
    pagina(res, 200, 'Confirmar chegada', `<p><a href="/portal/">← Voltar ao portal</a></p><h1>Confirmar chegada</h1>${corpo}`);
  });
});

// Questionário pré-consulta (ADR-100)
type ValoresQ = Record<string, string | string[] | undefined>;
const valoresDe = (r: pre.Respostas | null): ValoresQ => !r ? {} : {
  queixa: r.queixa, medicamentos: r.medicamentos.join('\n'), alergias: r.alergias,
  alergias_itens: r.alergias_itens.map((a) => (a.reacao ? `${a.substancia} - ${a.reacao}` : a.substancia)).join('\n'),
  doencas: r.doencas, outras_doencas: r.outras_doencas, cirurgias: r.cirurgias, gestante: r.gestante, fuma: r.fuma, alcool: r.alcool,
  traz_exames: r.traz_exames ? 'sim' : 'nao', observacoes: r.observacoes,
};
function telaQuestionario(res: Response, q: pre.PreConsulta, tz: string, csrf: string, v: ValoresQ, erro?: string) {
  const val = (k: string) => esc(typeof v[k] === 'string' ? v[k] : '');
  const radio = (k: string, ops: Record<string, string>) => Object.entries(ops).map(([o, t]) =>
    `<label class="check"><input type="radio" name="${k}" value="${o}"${v[k] === o ? ' checked' : ''}> ${esc(t)}</label>`).join('');
  const doencas = Array.isArray(v.doencas) ? v.doencas : v.doencas ? [v.doencas] : [];
  const area = (k: string, rot: string, max: number, rows = 3, extra = '', ajuda = '') => `<label for="${k}">${rot}</label>${ajuda ? `<div class="muted">${ajuda}</div>` : ''}<textarea id="${k}" name="${k}" rows="${rows}" maxlength="${max}"${extra}>${val(k)}</textarea>`;
  pagina(res, erro ? 422 : 200, 'Questionário pré-consulta', `<p><a href="/portal/">← Voltar ao portal</a></p><h1>Questionário pré-consulta</h1>
<p class="muted">${esc(q.agendamento.procedimento)} · ${esc(quando(q.agendamento.inicio, tz))}${q.agendamento.profissional ? ` · ${esc(q.agendamento.profissional)}` : ''}</p>
<p class="muted">Suas respostas ajudam a equipe a preparar o atendimento. Elas são conferidas com você na consulta e ficam no seu prontuário, protegidas pela LGPD. Em caso de urgência, não espere: procure o pronto-socorro.</p>
${erro ? `<div class="card erro">${esc(erro)}</div>` : ''}
<form method="post" action="/portal/questionario/${q.agendamento.id}" class="card"><input type="hidden" name="csrf" value="${csrf}">
${area('queixa', 'Qual o motivo da consulta? O que você está sentindo e desde quando?', 1000, 4, ' required minlength="3"')}
${area('medicamentos', 'Remédios que você usa', 3000, 4, '', 'Um por linha, com a dose e quantas vezes ao dia (ex.: Losartana 50 mg, 1 vez ao dia). Deixe em branco se não usa.')}
<label>Você tem alergia a algum remédio, alimento, látex ou contraste?</label>${radio('alergias', pre.ROTULO.alergias)}
${area('alergias_itens', 'Se sim, a que e o que aconteceu', 1500, 3, '', 'Uma por linha: substância - reação (ex.: Dipirona - placas vermelhas na pele).')}
<label>Você tem ou já teve</label>${Object.entries(pre.DOENCAS).map(([k, t]) => `<label class="check"><input type="checkbox" name="doencas" value="${k}"${doencas.includes(k) ? ' checked' : ''}> ${esc(t)}</label>`).join('')}
${area('outras_doencas', 'Outras doenças', 300, 2)}
${area('cirurgias', 'Cirurgias que já fez (qual e quando)', 500, 2)}
<label>Está grávida?</label>${radio('gestante', pre.ROTULO.gestante)}
<label>Cigarro</label>${radio('fuma', pre.ROTULO.fuma)}
<label>Bebida alcoólica</label>${radio('alcool', pre.ROTULO.alcool)}
<label>Vai trazer exames recentes?</label>${radio('traz_exames', { sim: 'Sim', nao: 'Não' })}
${area('observacoes', 'Algo mais que a equipe deve saber?', 1000, 3)}
<label class="check"><input type="checkbox" name="declaracao" value="sim" required> As informações são verdadeiras, pelo que sei. Elas serão conferidas no atendimento.</label>
<button type="submit">Enviar respostas</button></form>`);
}
async function questionarioDoPaciente(db: any, s: portal.Sessao, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const { rows: [a] } = await db.query(`SELECT id, status, start_at FROM appointments WHERE id = $1 AND patient_id = $2`, [id, s.paciente.id]);
  return a ?? null;
}
portalRouter.get('/questionario/:id', (req, res) => comSessao(req, res, async (db, s, tok) => {
  const a = await questionarioDoPaciente(db, s, String(req.params.id));
  if (!a) return void simples(res, 404, 'Agendamento não encontrado', 'Volte ao portal e escolha o agendamento.');
  const q = await pre.ver(db, a.id);
  if (q.situacao === 'revisado') return void simples(res, 200, 'Questionário conferido', 'A equipe já conferiu suas respostas. Para corrigir algo, fale com a recepção.');
  if (!pre.podeResponderPeloPortal(a)) return void simples(res, 200, 'Questionário fechado', `O questionário abre ${pre.JANELA_DIAS} dias antes do agendamento e fecha no horário marcado.`);
  telaQuestionario(res, q, s.ctx.timezone, csrfDe(tok), valoresDe(q.respostas));
}));
portalRouter.post('/questionario/:id', (req, res) => comSessao(req, res, async (db, s, tok) => {
  if (req.body?.csrf !== csrfDe(tok)) return void simples(res, 403, 'Ação recusada', 'Abra o portal de novo e repita a ação.');
  const a = await questionarioDoPaciente(db, s, String(req.params.id));
  if (!a) return void simples(res, 404, 'Agendamento não encontrado', 'Volte ao portal e escolha o agendamento.');
  const reaparece = async (erro: string) => telaQuestionario(res, await pre.ver(db, a.id), s.ctx.timezone, csrfDe(tok), req.body as ValoresQ, erro);
  if (req.body?.declaracao !== 'sim') return void (await reaparece('Marque a declaração no fim do questionário.'));
  let r: pre.Respostas;
  try { r = pre.doFormulario(req.body); } catch (e: any) {
    if (e?.name !== 'ZodError') throw e;
    const campo = String(e.issues?.[0]?.path?.[0] ?? '');
    const MSGQ: Record<string, string> = { queixa: 'Conte o motivo da consulta (pelo menos 3 letras).', alergias: 'Responda se tem alergia.',
      alergias_itens: 'Se tem alergia, escreva a que (uma por linha); se não tem, deixe o campo em branco.', medicamentos: 'Confira a lista de remédios (até 20, um por linha).' };
    return void (await reaparece(MSGQ[campo] ?? 'Confira as respostas e envie de novo.'));
  }
  try { await pre.responderPeloPortal(db, s.ctx, s.paciente.id, s.paciente.nome, a.id, r); } catch (e) {
    if (e instanceof AppError && ['JA_REVISADO', 'FORA_DA_JANELA'].includes(e.code)) return void simples(res, 409, 'Questionário fechado', e.message);
    throw e;
  }
  res.redirect(303, '/portal/?m=questionario');
}));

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

// Atestado e declaração (ADR-096): o paciente abre e imprime os seus, válidos
portalRouter.get('/atestado/:id', (req, res) => comSessao(req, res, async (db, s) => {
  const id = String(req.params.id);
  const d = /^[0-9a-f-]{36}$/.test(id) ? (await atd.doPaciente(db, s.paciente.id)).find((x) => x.id === id) : undefined;
  if (!d) return void simples(res, 404, 'Documento', 'Documento não encontrado.');
  const base = process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`;
  res.status(200).type('html').setHeader('Referrer-Policy', 'no-referrer').setHeader('Cache-Control', 'no-store');
  res.send(atd.paginaImpressa(d, s.ctx.tenantName, s.ctx.timezone, `${base}/verificar/${d.verificacao}`, '<p class="naoimprime"><a href="/portal/">← Voltar ao portal</a></p>'));
}));

// Receita (ADR-097): o paciente abre e imprime as suas (não canceladas, 12 meses)
portalRouter.get('/receita/:id', (req, res) => comSessao(req, res, async (db, s) => {
  const id = String(req.params.id);
  const r = /^[0-9a-f-]{36}$/.test(id) ? (await rec.doPaciente(db, s.paciente.id)).find((x) => x.id === id) : undefined;
  if (!r) return void simples(res, 404, 'Receita', 'Receita não encontrada.');
  const base = process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`;
  res.status(200).type('html').setHeader('Referrer-Policy', 'no-referrer').setHeader('Cache-Control', 'no-store');
  res.send(rec.paginaImpressa(r, s.ctx.tenantName, s.ctx.timezone, `${base}/verificar/${r.verificacao}`, '<p class="naoimprime"><a href="/portal/">← Voltar ao portal</a></p>'));
}));

// Encaminhamento (ADR-101): o paciente abre e imprime os seus (não cancelados, 12 meses)
portalRouter.get('/encaminhamento/:id', (req, res) => comSessao(req, res, async (db, s) => {
  const id = String(req.params.id);
  const r = /^[0-9a-f-]{36}$/.test(id) ? (await encm.doPaciente(db, s.ctx, s.paciente.id)).find((x) => x.id === id) : undefined;
  if (!r) return void simples(res, 404, 'Encaminhamento', 'Encaminhamento não encontrado.');
  const base = process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`;
  res.status(200).type('html').setHeader('Referrer-Policy', 'no-referrer').setHeader('Cache-Control', 'no-store');
  res.send(encm.paginaImpressa(r, s.ctx.tenantName, s.ctx.timezone, `${base}/verificar/${r.verificacao}`, '<p class="naoimprime"><a href="/portal/">← Voltar ao portal</a></p>'));
}));

// Pedido de exames (ADR-102): o paciente abre e imprime os seus (não cancelados, 12 meses)
portalRouter.get('/pedido-exames/:id', (req, res) => comSessao(req, res, async (db, s) => {
  const id = String(req.params.id);
  const r = /^[0-9a-f-]{36}$/.test(id) ? (await pex.doPaciente(db, s.ctx, s.paciente.id)).find((x) => x.id === id) : undefined;
  if (!r) return void simples(res, 404, 'Pedido de exames', 'Pedido não encontrado.');
  const base = process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`;
  res.status(200).type('html').setHeader('Referrer-Policy', 'no-referrer').setHeader('Cache-Control', 'no-store');
  res.send(pex.paginaImpressa(r, s.ctx.tenantName, s.ctx.timezone, `${base}/verificar/${r.verificacao}`, '<p class="naoimprime"><a href="/portal/">← Voltar ao portal</a></p>'));
}));

// Relatório médico (ADR-103): o paciente abre e imprime os seus (não cancelados, 12 meses)
portalRouter.get('/relatorio/:id', (req, res) => comSessao(req, res, async (db, s) => {
  const id = String(req.params.id);
  const r = /^[0-9a-f-]{36}$/.test(id) ? (await rlm.doPaciente(db, s.ctx, s.paciente.id)).find((x) => x.id === id) : undefined;
  if (!r) return void simples(res, 404, 'Relatório médico', 'Relatório não encontrado.');
  const base = process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`;
  res.status(200).type('html').setHeader('Referrer-Policy', 'no-referrer').setHeader('Cache-Control', 'no-store');
  res.send(rlm.paginaImpressa(r, s.ctx.tenantName, s.ctx.timezone, `${base}/verificar/${r.verificacao}`, '<p class="naoimprime"><a href="/portal/">← Voltar ao portal</a></p>'));
}));

// ---------------------------------------------------------------- autoagendamento (ADR-095)

const PERIODOS: Record<string, string> = { qualquer: 'Qualquer horário', manha: 'Manhã', tarde: 'Tarde' };
const TIPO_NOME: Record<string, string> = { consulta: 'Consultas', exame: 'Exames' };
const hora = (d: Date | string, tz: string) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
const diaLongo = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz, weekday: 'long', day: '2-digit', month: '2-digit' });

function telaMarcar(res: Response, s: portal.Sessao, o: Awaited<ReturnType<typeof agenda.opcoes>>, h: Awaited<ReturnType<typeof agenda.horarios>> | null,
                    q: { proc?: string; de?: string; periodo?: string }, csrf: string, m?: string) {
  const tz = s.ctx.timezone;
  const msg = m && MSG[m] ? `<div class="card ${MSG[m][1] ? 'erro' : 'ok'}">${esc(MSG[m][0])}</div>` : '';
  const grupos = new Map<string, typeof o.procedimentos>();
  for (const p of o.procedimentos) grupos.set(p.tipo, [...(grupos.get(p.tipo) ?? []), p]);
  const opts = [...grupos].map(([t, ps]) => `<optgroup label="${esc(TIPO_NOME[t] ?? t)}">${ps.map((p: any) =>
    `<option value="${p.id}"${p.id === q.proc ? ' selected' : ''}>${esc(p.nome)}${p.especialidade && !p.nome.includes(p.especialidade) ? ` · ${esc(p.especialidade)}` : ''}</option>`).join('')}</optgroup>`).join('');
  const busca = o.procedimentos.length ? `<form method="get" action="/portal/marcar" class="card">
<label for="proc">O que você quer marcar?</label><select id="proc" name="proc" required>${q.proc ? '' : '<option value="">Escolha…</option>'}${opts}</select>
<label for="de">A partir de</label><input type="date" id="de" name="de" value="${esc(h?.de ?? q.de ?? agenda.hojeLocal(tz))}" min="${agenda.hojeLocal(tz)}">
<label for="periodo">Período</label><select id="periodo" name="periodo">${Object.entries(PERIODOS).map(([k, v]) => `<option value="${k}"${(q.periodo ?? 'qualquer') === k ? ' selected' : ''}>${v}</option>`).join('')}</select>
<button type="submit">Ver horários livres</button></form>` : '<div class="card muted">No momento não há consultas ou exames para marcar pelo portal. Fale com a recepção ou pelo WhatsApp.</div>';
  const conv = o.convenio ? `Convênio do cadastro: <b>${esc(o.convenio)}</b>${o.plano ? ` (${esc(o.plano)})` : ''}.` : 'Sem convênio no cadastro: o atendimento é particular.';
  const limiteTxt = o.limite === 0 ? '<div class="card aviso">A marcação pelo portal está desligada neste hospital. Fale com a recepção ou pelo WhatsApp.</div>'
    : `<p class="muted">${conv} Pelo portal você pode ter até ${o.limite} agendamento(s) futuro(s) marcado(s) por você${o.marcados ? ` (já tem ${o.marcados})` : ''}. Se o convênio mudou, avise a recepção antes.</p>`;
  let corpo = '';
  if (h) {
    const ocultos = `<input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="proc" value="${h.procedimento.id}">`;
    const avisos: string[] = [];
    if (h.ja_marcado) avisos.push(`Você já tem ${esc(h.procedimento.nome)} marcado para ${esc(quando(h.ja_marcado, tz))}. Para trocar o horário, cancele o atual no portal ou fale com a recepção.`);
    else if (h.limite_atingido) avisos.push(MSG.LIMITE_PORTAL[0]);
    for (const b of h.bloqueios) avisos.push(MSG[b.codigo]?.[0] ?? 'Esse procedimento não pode ser marcado pelo portal agora. Fale com a recepção.');
    const travado = avisos.length > 0;
    const cob = h.cobertura.particular ? `Particular: ${brl(h.cobertura.valor ?? 0)}, pago na recepção no dia.`
      : `Pelo convênio ${esc(h.cobertura.convenio ?? '')}.${h.cobertura.coparticipacao ? ` Coparticipação: ${brl(h.cobertura.coparticipacao)}.` : ''}${h.cobertura.exige_autorizacao
        ? ` Precisa de autorização do convênio: o hospital pede${h.cobertura.prazo_autorizacao_dias ? ` (até ${h.cobertura.prazo_autorizacao_dias} dia(s))` : ''} e avisa se faltar algo; leve o pedido médico.` : ''}`;
    const dias = new Map<string, typeof h.slots>();
    for (const x of h.slots) { const k = diaLongo(x.inicio, tz); dias.set(k, [...(dias.get(k) ?? []), x]); }
    const lista = travado ? '' : h.slots.length ? [...dias].map(([d, xs]) => `<div class="card"><b>${esc(d)}</b><div class="linha">${xs.map((x) =>
      `<form method="post" action="/portal/marcar">${ocultos}<input type="hidden" name="slot" value="${esc(x.token)}"><button type="submit" class="sec" title="${esc(x.profissional ?? '')}">${esc(hora(x.inicio, tz))}${x.profissional ? ` · ${esc(x.profissional)}` : ''}</button></form>`).join('')}</div></div>`).join('')
      : `<div class="card aviso">Sem horário livre entre ${esc(dia(`${h.de}T12:00:00Z`, 'UTC'))} e ${esc(dia(`${h.ate}T12:00:00Z`, 'UTC'))}${h.periodo !== 'qualquer' ? ` (${esc(PERIODOS[h.periodo].toLowerCase())})` : ''}.
<form method="post" action="/portal/fila">${ocultos}<input type="hidden" name="periodo" value="${esc(h.periodo)}"><button type="submit">Entrar na fila de espera</button></form></div>`;
    const nav = (de: string | null, rot: string) => de ? `<a href="/portal/marcar?proc=${h.procedimento.id}&amp;de=${de}&amp;periodo=${esc(h.periodo)}">${rot}</a>` : '';
    corpo = `<h2>${esc(h.procedimento.nome)}</h2><p class="muted">${h.procedimento.especialidade && !h.procedimento.nome.includes(h.procedimento.especialidade) ? `${esc(h.procedimento.especialidade)} · ` : ''}${cob}</p>
${avisos.map((a) => `<div class="card aviso">${esc(a)}</div>`).join('')}
${h.preparo && !travado ? `<details class="card"><summary>Preparo${h.preparo.jejum_horas ? ` · jejum de ${esc(h.preparo.jejum_horas)} h` : ''}</summary><div class="pre">${esc(h.preparo.titulo ?? '')}${h.preparo.instrucoes ? `\n${esc(h.preparo.instrucoes)}` : ''}</div></details>` : ''}
${travado ? '' : `<p class="muted">Toque no horário para marcar. Horários de ${esc(dia(`${h.de}T12:00:00Z`, 'UTC'))} a ${esc(dia(`${h.ate}T12:00:00Z`, 'UTC'))}.</p>`}${lista}
${travado ? '' : `<div class="linha" style="justify-content:space-between">${nav(h.anterior_de, '← Semanas anteriores')}${nav(h.proximo_de, 'Próximas semanas →')}</div>`}`;
  }
  pagina(res, 200, 'Marcar consulta ou exame', `<p><a href="/portal/">← Voltar ao portal</a></p><h1>Marcar consulta ou exame</h1>${msg}${limiteTxt}${o.limite === 0 ? '' : busca + corpo}`);
}

portalRouter.get('/marcar', (req, res) => comSessao(req, res, async (db, s, tok) => {
  const m = typeof req.query.m === 'string' ? req.query.m : undefined;
  const o = await agenda.opcoes(db, s);
  const raw = { proc: typeof req.query.proc === 'string' ? req.query.proc : undefined, de: typeof req.query.de === 'string' ? req.query.de : undefined,
                periodo: typeof req.query.periodo === 'string' ? req.query.periodo : undefined };
  let h = null, erro: string | undefined;
  if (raw.proc && o.limite > 0) {
    const q = agenda.buscaSchema.safeParse(raw);
    if (!q.success) erro = 'VALIDACAO';
    else {
      try { h = await agenda.horarios(db, s, q.data); } catch (e) { if (e instanceof AppError) erro = MSG[e.code] ? e.code : 'erro'; else throw e; }
    }
  }
  telaMarcar(res, s, o, h, raw, csrfDe(tok), erro ?? m);
}));

/** Ação de agendamento: savepoint para que um erro no meio (estoque, conflito) não deixe nada gravado. */
function acaoAgenda(caminho: string, fn: (db: any, s: portal.Sessao, req: Request) => Promise<string>) {
  portalRouter.post(caminho, (req, res) => comSessao(req, res, async (db, s, tok) => {
    if (req.body?.csrf !== csrfDe(tok)) return void simples(res, 403, 'Ação recusada', 'Abra o portal de novo e repita a ação.');
    const proc = /^[0-9a-f-]{36}$/.test(String(req.body?.proc ?? '')) ? String(req.body.proc) : '';
    await db.query('SAVEPOINT portal_agenda');
    try {
      const m = await fn(db, s, req);
      await db.query('RELEASE SAVEPOINT portal_agenda');
      res.redirect(303, `/portal/?m=${m}`);
    } catch (e) {
      await db.query('ROLLBACK TO SAVEPOINT portal_agenda');
      const code = e instanceof AppError ? (MSG[e.code] ? e.code : 'erro') : (e as any)?.name === 'ZodError' ? 'VALIDACAO'
        : (e as any)?.code === '23P01' ? 'SLOT_INDISPONIVEL' : null;
      if (!code) throw e;
      res.redirect(303, `/portal/marcar?${proc ? `proc=${proc}&` : ''}m=${code}`);
    }
  }));
}
acaoAgenda('/marcar', async (db, s, req) => { await agenda.marcar(db, s, agenda.marcarSchema.parse(req.body)); return 'agendado'; });
acaoAgenda('/fila', async (db, s, req) => { await agenda.entrarNaFila(db, s, agenda.filaSchema.parse(req.body)); return 'fila'; });

portalRouter.post('/sair', (req, res) => comSessao(req, res, async (db, s, tok) => {
  if (req.body?.csrf !== csrfDe(tok)) return void simples(res, 403, 'Ação recusada', 'Abra o portal de novo e repita a ação.');
  const r = await portal.localizarSessao(db, tok);
  if (r) await portal.sair(db, r.session_id);
  gravarCookie(req, res, '', 0);
  simples(res, 200, 'Você saiu do portal', 'Para voltar, abra de novo o link que você recebeu.');
}));

