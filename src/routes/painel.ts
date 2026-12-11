/**
 * TV do painel de chamada (ADR-099): página pública pelo token do link, sem login e sem script. Atualiza sozinha
 * (meta refresh) e mostra só a senha, a sala e, se o painel permitir, o primeiro nome e a inicial do sobrenome.
 */
import express from 'express';
import { pool, withTenantTx } from '../db.js';
import * as ch from '../services/chamada.js';
import { esc } from './assinar.js';

export const painelRouter = express.Router();
/** Intervalo de atualização da TV, em segundos. */
export const ATUALIZA_S = 6;

const ESTILO = `body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0b1f2a;color:#f1f5f9;min-height:100vh}
header{display:flex;justify-content:space-between;align-items:baseline;padding:18px 32px;background:#0f2e3d;font-size:1.4rem}
header b{font-size:1.6rem}.atual{margin:28px 32px;padding:28px 36px;border-radius:18px;background:#0f766e;display:flex;justify-content:space-between;align-items:center;gap:24px}
.atual .senha{font-size:8rem;font-weight:800;letter-spacing:.04em;line-height:1}.atual .sala{font-size:3.2rem;font-weight:700;text-align:right}
.atual .nome{font-size:2.2rem;margin-top:8px;font-weight:500}.novo{animation:pisca 1s ease-in-out 6}
@keyframes pisca{0%,100%{background:#0f766e}50%{background:#14b8a6}}
h2{margin:8px 32px;font-size:1.3rem;color:#94a3b8;font-weight:600}table{width:calc(100% - 64px);margin:0 32px;border-collapse:collapse;font-size:2rem}
td{padding:12px 8px;border-bottom:1px solid #1e3a4a}td.s{font-weight:700;width:22%}td.h{color:#94a3b8;text-align:right;width:16%}
.vazio{margin:80px 32px;font-size:2.4rem;color:#94a3b8;text-align:center}`;

function html(res: express.Response, status: number, titulo: string, corpo: string, refresh = true) {
  res.status(status).type('html').setHeader('Referrer-Policy', 'no-referrer').setHeader('Cache-Control', 'no-store');
  res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${refresh ? `<meta http-equiv="refresh" content="${ATUALIZA_S}">` : ''}<meta name="robots" content="noindex"><title>${esc(titulo)}</title><style>${ESTILO}</style></head><body>${corpo}</body></html>`);
}

painelRouter.get('/:token', async (req, res, next) => {
  try {
    const c = await pool.connect();
    let p: Awaited<ReturnType<typeof ch.localizarPainel>>;
    try { p = await ch.localizarPainel(c, req.params.token); } finally { c.release(); }
    if (!p) return html(res, 404, 'Painel não encontrado', '<p class="vazio">Painel não encontrado ou desativado. Peça um novo link ao administrador.</p>', false);
    const t = await withTenantTx(p.tenant_id, (db) => ch.tela(db, p!.panel_id), 'painel');
    const hora = (d: Date) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: t.tz, hour: '2-digit', minute: '2-digit' });
    const agora = new Date().toLocaleTimeString('pt-BR', { timeZone: t.tz, hour: '2-digit', minute: '2-digit' });
    const [atual, ...antes] = t.chamadas;
    const novo = atual && Date.now() - new Date(atual.em).getTime() < 30_000;
    const corpo = `<header><span><b>${esc(t.hospital)}</b> · ${esc(t.painel)}</span><span>${esc(agora)}</span></header>
${atual ? `<div class="atual${novo ? ' novo' : ''}"><div><div class="senha">${esc(atual.senha)}</div>${atual.nome ? `<div class="nome">${esc(atual.nome)}</div>` : ''}</div><div class="sala">${esc(atual.sala)}</div></div>
${antes.length ? `<h2>Chamadas anteriores</h2><table>${antes.map((x) => `<tr><td class="s">${esc(x.senha)}</td><td>${x.nome ? `${esc(x.nome)} · ` : ''}${esc(x.sala)}</td><td class="h">${esc(hora(x.em))}</td></tr>`).join('')}</table>` : ''}`
  : '<p class="vazio">Aguarde: sua senha aparecerá aqui.</p>'}`;
    html(res, 200, `Chamada · ${t.painel}`, corpo);
  } catch (e) { next(e); }
});
