/**
 * Link de assinatura do paciente (ADR-091): página sem script e sem login. Etapas no mesmo endereço:
 *  1. GET → pede a data de nascimento (o texto do documento só aparece depois);
 *  2. POST etapa=conferir → mostra o texto e o formulário de assinatura, com um ticket assinado (HMAC, 20 min) no campo
 *     oculto, que prova a conferência sem cookie;
 *  3. POST etapa=assinar | recusar → grava a assinatura (ou a recusa) com as evidências.
 */
import express, { type Request, type Response } from 'express';
import { conectar, withTenantTx } from '../db.js';
import { AppError } from '../lib/errors.js';
import * as ass from '../services/assinatura.js';

export const assinarRouter = express.Router();
assinarRouter.use(express.urlencoded({ extended: false, limit: '8kb' }));

export const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const quando = (d: Date | string, tz: string) => new Date(d).toLocaleString('pt-BR', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export const ESTILO = `body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;padding:20px 16px 48px;color:#1f2933;background:#f7f9fa;line-height:1.5}
h1{font-size:1.3rem;margin:0 0 4px}.muted{color:#5f6b76;font-size:.92rem}.card{background:#fff;border:1px solid #e3e8ec;border-radius:12px;padding:14px 16px;margin:12px 0}
.aviso{background:#fff7e6;border-color:#f3d19c}.ok{background:#ecfdf3;border-color:#a6e3bf}.erro{background:#fdecec;border-color:#f3b2b2}.texto{white-space:pre-line}
label{display:block;margin:10px 0 4px;font-weight:600}input[type=text],input[type=date],select,textarea{width:100%;box-sizing:border-box;padding:10px;border:1px solid #c9d2d9;border-radius:8px;font-size:1rem;font-family:inherit}
.check{display:flex;gap:8px;align-items:flex-start;font-weight:400}button{background:#0f766e;color:#fff;border:0;border-radius:8px;padding:11px 18px;font-size:1rem;cursor:pointer;margin-top:10px}
button.perigo{background:#fff;color:#b42318;border:1px solid #b42318}details{margin-top:8px}summary{cursor:pointer;color:#0f766e}code{word-break:break-all;font-size:.8rem}`;

export function pagina(res: Response, status: number, titulo: string, corpo: string) {
  res.status(status).type('html').setHeader('Referrer-Policy', 'no-referrer').setHeader('Cache-Control', 'no-store');
  res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(titulo)}</title><style>${ESTILO}</style></head><body>${corpo}</body></html>`);
}

type Doc = Awaited<ReturnType<typeof ass.documento>>;
const cab = (d: Doc) => `<p class="muted">${esc(d.hospital)}</p><h1>${esc(d.titulo)}</h1><p class="muted">Documento ${esc(d.codigo)}</p>`;

const FECHADO: Record<string, string> = {
  recusado: 'Você recusou este documento. Se mudou de ideia, fale com a recepção.',
  cancelado: 'O hospital cancelou este documento. Em caso de dúvida, fale com a recepção.',
  vencido: 'O prazo para assinar venceu. Peça um novo link à recepção.',
  bloqueado: 'O link foi bloqueado depois de várias tentativas com a data de nascimento errada. Peça um novo link à recepção.',
};
/** Documento fora de "pendente": assinado (com o resumo) ou indisponível. */
export function corpoFechado(d: Doc) {
  if (d.situacao === 'assinado' && d.assinatura)
    return `${cab(d)}<div class="card ok">Assinado em ${esc(quando(d.assinatura.em, d.fuso))} por ${esc(d.assinatura.nome)}.</div>
<p class="muted">Código da assinatura: <code>${esc(d.assinatura.hash)}</code></p><p class="muted">Se precisar de uma cópia, peça o comprovante à recepção.</p>`;
  return `${cab(d)}<div class="card aviso">${esc(FECHADO[d.situacao] ?? 'Documento indisponível.')}</div>`;
}

/** Texto + formulários de assinar e recusar (usado no link e no portal). */
export function corpoDocumento(d: Doc, acao: string, ocultos: string, erro?: string) {
  return `${cab(d)}<div class="card texto">${esc(d.texto)}</div>
<p class="muted">Integridade do texto (SHA-256): <code>${esc(d.hash_texto)}</code></p>${erro ? `<div class="card erro">${esc(erro)}</div>` : ''}
<form method="post" action="${esc(acao)}" class="card">${ocultos}<input type="hidden" name="etapa" value="assinar">
<label for="nome">Nome completo de quem assina</label><input type="text" id="nome" name="nome" required minlength="3" maxlength="100" autocomplete="name">
<label for="vinculo">Quem está assinando</label><select id="vinculo" name="vinculo"><option value="titular">O próprio paciente</option><option value="responsavel_legal">Responsável legal pelo paciente</option></select>
<label class="check"><input type="checkbox" name="aceito" value="sim" required> Li o documento e concordo. Sei que esta assinatura eletrônica tem validade legal.</label>
<button type="submit">Assinar</button></form>
<details class="card"><summary>Não concordo / quero recusar</summary><form method="post" action="${esc(acao)}">${ocultos}<input type="hidden" name="etapa" value="recusar">
<label for="motivo">Motivo</label><input type="text" id="motivo" name="motivo" required minlength="3" maxlength="300"><button type="submit" class="perigo">Recusar o documento</button></form></details>`;
}

const entrada = (d: Doc, erro?: string) => `${cab(d)}<div class="card"><p>Olá, ${esc(d.primeiro_nome)}. Para sua segurança, confirme sua data de nascimento antes de ler o documento.</p>
${erro ? `<div class="card erro">${esc(erro)}</div>` : ''}<form method="post"><input type="hidden" name="etapa" value="conferir">
<label for="nascimento">Data de nascimento</label><input type="date" id="nascimento" name="nascimento" required autocomplete="bday"><button type="submit">Continuar</button></form></div>`;

async function abrir(req: Request, res: Response, fn: (tenantId: string, id: string) => Promise<void>) {
  try {
    const token = String(req.params.token);
    const r = await (async () => { const c = await conectar(); try { return await ass.localizar(c, token); } finally { c.release(); } })();
    if (!r) return pagina(res, 404, 'Link inválido', '<h1>Link inválido ou substituído</h1><p class="muted">Peça um novo link à recepção do hospital.</p>');
    await fn(r.tenant_id, r.request_id);
  } catch (e) {
    console.error('[assinar]', e);
    pagina(res, 500, 'Erro', '<h1>Não foi possível abrir o documento</h1><p class="muted">Tente de novo em instantes ou fale com a recepção.</p>');
  }
}

assinarRouter.get('/:token', (req, res) => abrir(req, res, async (tenantId, id) => {
  const d = await withTenantTx(tenantId, (db) => ass.documento(db, id, tenantId), 'assinar.pagina');
  if (d.situacao !== 'pendente') return pagina(res, d.situacao === 'assinado' ? 200 : 410, d.titulo, corpoFechado(d));
  pagina(res, 200, d.titulo, entrada(d));
}));

assinarRouter.post('/:token', (req, res) => abrir(req, res, async (tenantId, id) => {
  const ip = req.ip ?? '', ua = req.header('user-agent') ?? '';
  const etapa = String(req.body?.etapa ?? '');
  const out = await withTenantTx(tenantId, async (db) => {
    const d = await ass.documento(db, id, tenantId);
    if (d.situacao !== 'pendente') return { st: d.situacao === 'assinado' ? 200 : 410, html: corpoFechado(d), d };
    if (etapa === 'conferir') {
      const b = ass.nascimentoSchema.safeParse(req.body);
      if (!b.success) return { st: 422, html: entrada(d, 'Informe a data de nascimento.'), d };
      const v = await ass.conferir(db, id, tenantId, b.data, ip);
      if (v.ok) return { st: 200, html: corpoDocumento(d, '', `<input type="hidden" name="ticket" value="${esc(v.ticket)}">`), d };
      const d2 = await ass.documento(db, id, tenantId);
      if (v.situacao !== 'pendente') return { st: 410, html: corpoFechado(d2), d };
      return { st: 422, html: entrada(d2, `Data de nascimento não confere. Restam ${v.restantes} tentativa(s).`), d };
    }
    // assinar ou recusar exigem o ticket da conferência
    if (!ass.ticketValido(id, req.body?.ticket)) return { st: 403, html: entrada(d, 'Por segurança, confirme de novo a data de nascimento.'), d };
    const ocultos = `<input type="hidden" name="ticket" value="${esc(req.body.ticket)}">`;
    if (etapa === 'assinar') {
      const b = ass.assinarSchema.safeParse(req.body);
      if (!b.success) return { st: 422, html: corpoDocumento(d, '', ocultos, 'Informe o nome completo e marque que leu e concorda.'), d };
      return { st: 200, html: corpoFechado(await ass.assinar(db, id, tenantId, b.data, 'link', ip, ua)), d };
    }
    if (etapa === 'recusar') {
      const b = ass.recusarSchema.safeParse(req.body);
      if (!b.success) return { st: 422, html: corpoDocumento(d, '', ocultos, 'Informe o motivo da recusa.'), d };
      return { st: 200, html: corpoFechado(await ass.recusar(db, id, tenantId, b.data, ip)), d };
    }
    return { st: 400, html: entrada(d), d };
  }, 'assinar.acao').catch((e) => {
    if (e instanceof AppError && e.code === 'DOCUMENTO_FECHADO') return null;
    throw e;
  });
  if (!out) return pagina(res, 409, 'Documento', '<h1>Documento já fechado</h1><p class="muted">Abra o link de novo para ver a situação.</p>');
  pagina(res, out.st, out.d.titulo, out.html);
}));
