/**
 * Link do paciente da teleconsulta (ADR-089): página sem login e sem script (o CSP do painel vale aqui), com o termo e o
 * formulário de aceite. O botão da sala é um link comum para o servidor de vídeo, que abre fora do painel.
 */
import express, { type Request, type Response } from 'express';
import { conectar, withTenantTx } from '../db.js';
import * as tele from '../services/teleconsulta.js';

export const teleRouter = express.Router();
teleRouter.use(express.urlencoded({ extended: false, limit: '4kb' }));

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const quando = (d: Date | string, tz: string) => new Date(d).toLocaleString('pt-BR', { timeZone: tz, weekday: 'long', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function pagina(res: Response, status: number, titulo: string, corpo: string) {
  res.status(status).type('html').setHeader('Referrer-Policy', 'no-referrer').setHeader('Cache-Control', 'no-store');
  res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(titulo)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:640px;margin:0 auto;padding:24px 16px;color:#1f2933;background:#f7f9fa;line-height:1.5}
h1{font-size:1.35rem;margin:0 0 4px}.muted{color:#5f6b76;font-size:.92rem}.card{background:#fff;border:1px solid #e3e8ec;border-radius:12px;padding:18px;margin:16px 0}
.termo{white-space:pre-line;font-size:.95rem}label{display:block;margin:12px 0 4px;font-weight:600}input[type=text]{width:100%;box-sizing:border-box;padding:10px;border:1px solid #c9d2d9;border-radius:8px;font-size:1rem}
.check{display:flex;gap:8px;align-items:flex-start;font-weight:400}button,.botao{display:inline-block;margin-top:16px;background:#0f766e;color:#fff;border:0;border-radius:8px;padding:12px 20px;font-size:1rem;text-decoration:none;cursor:pointer}
.aviso{background:#fff7e6;border-color:#f3d19c}</style></head><body>${corpo}</body></html>`);
}

const invalido = (res: Response) => pagina(res, 404, 'Link inválido', '<h1>Link inválido ou substituído</h1><p class="muted">Peça um novo link à recepção do hospital.</p>');

function tela(res: Response, p: Awaited<ReturnType<typeof tele.paginaPaciente>>, erro?: string) {
  const cab = `<p class="muted">${esc(p.hospital)}</p><h1>Teleconsulta${p.profissional ? ` com ${esc(p.profissional)}` : ''}</h1><p>${esc(quando(p.inicio, p.fuso))}</p>`;
  if (!p.ativa) return pagina(res, 410, 'Teleconsulta indisponível', `${cab}<div class="card aviso">Esta teleconsulta foi encerrada ou cancelada. Em caso de dúvida, fale com a recepção.</div>`);
  const sala = p.aberta
    ? `<a class="botao" href="${esc(p.sala)}" rel="noopener noreferrer">Entrar na sala de vídeo</a><p class="muted">Permita o uso da câmera e do microfone quando o navegador pedir.</p>`
    : `<div class="card aviso">A sala abre às ${esc(new Date(p.abre).toLocaleTimeString('pt-BR', { timeZone: p.fuso, hour: '2-digit', minute: '2-digit' }))} do dia da consulta. Volte por este mesmo link.</div>`;
  if (p.aceito) return pagina(res, 200, 'Teleconsulta', `${cab}<div class="card">Olá, ${esc(p.primeiro_nome)}. O termo da teleconsulta já foi aceito.</div>${sala}`);
  return pagina(res, erro ? 422 : 200, 'Teleconsulta', `${cab}<div class="card"><p>Olá, ${esc(p.primeiro_nome)}. Antes de entrar, leia e aceite o termo:</p>
<div class="termo">${esc(p.termo)}</div></div>${erro ? `<div class="card aviso">${esc(erro)}</div>` : ''}
<form method="post"><label for="nome">Seu nome completo (paciente ou responsável)</label><input type="text" id="nome" name="nome" required minlength="3" maxlength="100" autocomplete="name">
<label class="check"><input type="checkbox" name="aceito" value="sim" required> Li e aceito o termo da teleconsulta.</label>
<button type="submit">Aceitar${p.aberta ? ' e entrar' : ''}</button></form>`);
}

async function abrir(req: Request, res: Response, fn: (tenantId: string, sessaoId: string) => Promise<void>) {
  try {
    const token = String(req.params.token);
    const r = await (async () => { const c = await conectar(); try { return await tele.localizar(c, token); } finally { c.release(); } })();
    if (!r) return invalido(res);
    await fn(r.tenant_id, r.session_id);
  } catch (e) {
    console.error('[tele]', e);
    pagina(res, 500, 'Erro', '<h1>Não foi possível abrir a teleconsulta</h1><p class="muted">Tente de novo em instantes ou fale com a recepção.</p>');
  }
}

teleRouter.get('/:token', (req, res) => abrir(req, res, async (tenantId, id) => {
  tela(res, await withTenantTx(tenantId, (db) => tele.paginaPaciente(db, id, tenantId), 'tele.pagina'));
}));

teleRouter.post('/:token', (req, res) => abrir(req, res, async (tenantId, id) => {
  const b = tele.aceiteSchema.safeParse(req.body ?? {});
  if (!b.success) return tela(res, await withTenantTx(tenantId, (db) => tele.paginaPaciente(db, id, tenantId)), 'Informe o nome completo e marque o aceite do termo.');
  tela(res, await withTenantTx(tenantId, (db) => tele.aceitar(db, id, tenantId, b.data, req.ip ?? '', req.header('user-agent') ?? ''), 'tele.aceite'));
}));
