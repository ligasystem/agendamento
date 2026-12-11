/**
 * Conferência pública de atestado e declaração de comparecimento (ADR-096): página sem script e sem login.
 *  - GET /verificar → campo para digitar o código (o formulário volta por GET ?c=...).
 *  - GET /verificar/:codigo → válido ou cancelado, com o nome do paciente abreviado, sem CID e sem o texto completo.
 */
import express from 'express';
import { pool, withTenantTx } from '../db.js';
import * as atd from '../services/atestados.js';
import { esc, pagina } from './assinar.js';

export const verificarRouter = express.Router();

const dia = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
const hora = (d: Date | string, tz: string) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
const isoBR = (d: string) => d.split('-').reverse().join('/');

const formulario = (valor = '', erro?: string) => `<h1>Conferir atestado ou declaração</h1>
<p class="muted">Digite o código de verificação impresso no rodapé do documento (10 letras e números).</p>
${erro ? `<div class="card aviso">${esc(erro)}</div>` : ''}
<form method="get" action="/verificar" class="card"><label for="c">Código de verificação</label>
<input type="text" id="c" name="c" value="${esc(valor)}" required maxlength="20" autocomplete="off" style="text-transform:uppercase">
<button type="submit">Conferir</button></form>`;

async function conferir(res: express.Response, codigo: string) {
  try {
    const c = await pool.connect();
    let r: Awaited<ReturnType<typeof atd.localizar>>;
    try { r = await atd.localizar(c, codigo); } finally { c.release(); }
    if (!r) return pagina(res, 404, 'Documento não encontrado', formulario(codigo, 'Nenhum documento com esse código. Confira se digitou igual ao impresso.'));
    const d = await withTenantTx(r.tenant_id, (db) => atd.conferencia(db, r!.document_id, r!.tenant_id), 'verificar');
    const linhas: [string, string][] = [
      ['Documento', `${atd.TITULO[d.tipo as keyof typeof atd.TITULO]} ${d.codigo}`],
      ['Hospital', d.hospital],
      ['Emitido em', dia(d.emitido_em, d.tz)],
      [d.acompanhante ? 'Acompanhante' : 'Paciente', d.acompanhante ?? d.paciente],
      ...(d.acompanhante ? [['Paciente', d.paciente] as [string, string]] : []),
      ...(d.medico ? [['Médico', `${d.medico.nome} · ${d.medico.conselho ?? ''}`] as [string, string]] : []),
      ...(d.dias ? [['Afastamento', `${d.dias} dia${d.dias > 1 ? 's' : ''} a partir de ${isoBR(d.inicio!)}`] as [string, string]] : []),
      ...(d.periodo ? [['Comparecimento', `${dia(d.periodo.de, d.tz)}, das ${hora(d.periodo.de, d.tz)} às ${hora(d.periodo.ate, d.tz)}`] as [string, string]] : []),
    ];
    const situacao = d.situacao === 'valido'
      ? '<div class="card ok"><b>Documento válido.</b> Emitido por este hospital e não cancelado.</div>'
      : `<div class="card erro"><b>Documento cancelado</b> em ${esc(dia(d.cancelado_em!, d.tz))}. Não tem mais validade.</div>`;
    pagina(res, 200, `Conferência ${d.codigo}`, `<h1>Conferência de documento</h1>${situacao}
<div class="card"><table style="width:100%;border-collapse:collapse">${linhas.map(([k, v]) => `<tr><td class="muted" style="padding:6px 8px 6px 0;vertical-align:top">${esc(k)}</td><td style="padding:6px 0">${esc(v)}</td></tr>`).join('')}</table></div>
<p class="muted">Confira se os dados batem com o papel. O diagnóstico não aparece aqui (sigilo médico). Hash do conteúdo: <code style="word-break:break-all">${esc(d.hash)}</code></p>
<p><a href="/verificar">Conferir outro código</a></p>`);
  } catch (e) {
    console.error('[verificar]', e);
    pagina(res, 500, 'Erro', '<h1>Não foi possível conferir agora</h1><p class="muted">Tente de novo em instantes.</p>');
  }
}

verificarRouter.get(['/', ''], (req, res) => {
  const c = typeof req.query.c === 'string' ? req.query.c.trim() : '';
  if (!c) return pagina(res, 200, 'Conferir documento', formulario());
  return conferir(res, c);
});
verificarRouter.get('/:codigo', (req, res) => conferir(res, String(req.params.codigo)));
