/**
 * Conferência pública de atestado e declaração de comparecimento (ADR-096): página sem script e sem login.
 *  - GET /verificar → campo para digitar o código (o formulário volta por GET ?c=...).
 *  - GET /verificar/:codigo → válido ou cancelado, com o nome do paciente abreviado, sem CID e sem o texto completo.
 *    O mesmo código serve para a receita (ADR-097): mostra a validade e os itens, para a farmácia notar rasura.
 *    E para o encaminhamento (ADR-101): destino, prioridade e médico, sem o motivo nem o CID.
 *    E para o pedido de exames (ADR-102): os exames pedidos, para notar acréscimo, sem a indicação nem o CID.
 *    E para o relatório médico (ADR-103): finalidade, destinatário e médico, sem o texto nem o CID.
 */
import express from 'express';
import { pool, withTenantTx } from '../db.js';
import * as atd from '../services/atestados.js';
import * as rec from '../services/receituario.js';
import * as encm from '../services/encaminhamentos.js';
import * as pex from '../services/pedidoExames.js';
import * as rlm from '../services/relatorioMedico.js';
import { esc, pagina } from './assinar.js';

export const verificarRouter = express.Router();

const dia = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
const hora = (d: Date | string, tz: string) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
const isoBR = (d: string) => d.split('-').reverse().join('/');

const formulario = (valor = '', erro?: string) => `<h1>Conferir atestado, declaração, receita, encaminhamento, pedido de exames ou relatório médico</h1>
<p class="muted">Digite o código de verificação impresso no rodapé do documento (10 letras e números).</p>
${erro ? `<div class="card aviso">${esc(erro)}</div>` : ''}
<form method="get" action="/verificar" class="card"><label for="c">Código de verificação</label>
<input type="text" id="c" name="c" value="${esc(valor)}" required maxlength="20" autocomplete="off" style="text-transform:uppercase">
<button type="submit">Conferir</button></form>`;

async function conferir(res: express.Response, codigo: string) {
  try {
    const c = await pool.connect();
    let r: Awaited<ReturnType<typeof atd.localizar>>, rc: Awaited<ReturnType<typeof rec.localizar>> = null, en: Awaited<ReturnType<typeof encm.localizar>> = null;
    let px: Awaited<ReturnType<typeof pex.localizar>> = null, rl: Awaited<ReturnType<typeof rlm.localizar>> = null;
    try {
      r = await atd.localizar(c, codigo);
      if (!r) rc = await rec.localizar(c, codigo);
      if (!r && !rc) en = await encm.localizar(c, codigo);
      if (!r && !rc && !en) px = await pex.localizar(c, codigo);
      if (!r && !rc && !en && !px) rl = await rlm.localizar(c, codigo);
    } finally { c.release(); }
    if (rc) return await receita(res, rc);
    if (en) return await encaminhamento(res, en);
    if (px) return await pedidoExames(res, px);
    if (rl) return await relatorio(res, rl);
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

const SIT_REC: Record<string, string> = {
  valida: '<div class="card ok"><b>Receita válida.</b> Emitida por este hospital, no prazo e não cancelada.</div>',
  vencida: '<div class="card aviso"><b>Receita vencida.</b> O prazo de validade já passou.</div>',
};
async function receita(res: express.Response, rc: NonNullable<Awaited<ReturnType<typeof rec.localizar>>>) {
  const d = await withTenantTx(rc.tenant_id, (db) => rec.conferencia(db, rc.prescription_id, rc.tenant_id), 'verificar.receita');
  const linhas: [string, string][] = [
    ['Documento', `${rec.TITULO[d.tipo]} ${d.codigo}`], ['Hospital', d.hospital], ['Emitida em', dia(d.emitida_em, d.tz)],
    ...(d.validade ? [['Válida até', isoBR(d.validade)] as [string, string]] : []),
    ['Paciente', d.paciente], ['Médico', `${d.medico.nome} · ${d.medico.conselho}`],
  ];
  const sit = d.situacao === 'cancelada' ? `<div class="card erro"><b>Receita cancelada</b> em ${esc(dia(d.cancelada_em!, d.tz))}. Não tem mais validade.</div>` : SIT_REC[d.situacao];
  pagina(res, 200, `Conferência ${d.codigo}`, `<h1>Conferência de receita</h1>${sit}
<div class="card"><table style="width:100%;border-collapse:collapse">${linhas.map(([k, v]) => `<tr><td class="muted" style="padding:6px 8px 6px 0;vertical-align:top">${esc(k)}</td><td style="padding:6px 0">${esc(v)}</td></tr>`).join('')}</table></div>
<div class="card"><b>O que foi receitado</b><ol>${d.itens.map((i) => `<li><b>${esc(i.medicamento)}</b> · ${esc(i.quantidade)}<br><span class="muted">${esc(i.via)}: ${esc(i.posologia)}${i.duracao_dias ? ` (por ${i.duracao_dias} dia${i.duracao_dias > 1 ? 's' : ''})` : ''}</span></li>`).join('')}</ol></div>
<p class="muted">Confira se o papel traz exatamente estes itens e quantidades: qualquer diferença indica rasura. Hash do conteúdo: <code style="word-break:break-all">${esc(d.hash)}</code></p>
<p><a href="/verificar">Conferir outro código</a></p>`);
}

async function encaminhamento(res: express.Response, en: NonNullable<Awaited<ReturnType<typeof encm.localizar>>>) {
  const d = await withTenantTx(en.tenant_id, (db) => encm.conferencia(db, en.referral_id, en.tenant_id), 'verificar.encaminhamento');
  const linhas: [string, string][] = [
    ['Documento', `Guia de encaminhamento ${d.codigo}`], ['Hospital', d.hospital], ['Emitido em', dia(d.emitido_em, d.tz)],
    ['Paciente', d.paciente], ['Encaminhado para', d.destino], ['Prioridade', d.prioridade], ['Médico', `${d.medico.nome} · ${d.medico.conselho}`],
  ];
  const sit = d.cancelado_em ? `<div class="card erro"><b>Encaminhamento cancelado</b> em ${esc(dia(d.cancelado_em, d.tz))}. Não tem mais validade.</div>`
    : '<div class="card ok"><b>Encaminhamento válido.</b> Emitido por este hospital e não cancelado.</div>';
  pagina(res, 200, `Conferência ${d.codigo}`, `<h1>Conferência de encaminhamento</h1>${sit}
<div class="card"><table style="width:100%;border-collapse:collapse">${linhas.map(([k, v]) => `<tr><td class="muted" style="padding:6px 8px 6px 0;vertical-align:top">${esc(k)}</td><td style="padding:6px 0">${esc(v)}</td></tr>`).join('')}</table></div>
<p class="muted">Confira se os dados batem com o papel. O motivo e o diagnóstico não aparecem aqui (sigilo médico). Hash do conteúdo: <code style="word-break:break-all">${esc(d.hash)}</code></p>
<p><a href="/verificar">Conferir outro código</a></p>`);
}

async function pedidoExames(res: express.Response, px: NonNullable<Awaited<ReturnType<typeof pex.localizar>>>) {
  const d = await withTenantTx(px.tenant_id, (db) => pex.conferencia(db, px.exam_request_id, px.tenant_id), 'verificar.pedido_exames');
  const linhas: [string, string][] = [
    ['Documento', `Solicitação de exames ${d.codigo}${d.urgente ? ' (urgente)' : ''}`], ['Hospital', d.hospital], ['Emitido em', dia(d.emitido_em, d.tz)],
    ['Paciente', d.paciente], ['Médico', `${d.medico.nome} · ${d.medico.conselho}`],
  ];
  const sit = d.cancelado_em ? `<div class="card erro"><b>Pedido cancelado</b> em ${esc(dia(d.cancelado_em, d.tz))}. Não tem mais validade.</div>`
    : '<div class="card ok"><b>Pedido válido.</b> Emitido por este hospital e não cancelado.</div>';
  pagina(res, 200, `Conferência ${d.codigo}`, `<h1>Conferência de pedido de exames</h1>${sit}
<div class="card"><table style="width:100%;border-collapse:collapse">${linhas.map(([k, v]) => `<tr><td class="muted" style="padding:6px 8px 6px 0;vertical-align:top">${esc(k)}</td><td style="padding:6px 0">${esc(v)}</td></tr>`).join('')}</table></div>
<div class="card"><b>Exames pedidos</b><ol>${d.exames.map((e) => `<li>${esc(e)}</li>`).join('')}</ol></div>
<p class="muted">Confira se o papel traz exatamente estes exames: qualquer acréscimo indica rasura. A indicação clínica e o diagnóstico não aparecem aqui (sigilo médico). Hash do conteúdo: <code style="word-break:break-all">${esc(d.hash)}</code></p>
<p><a href="/verificar">Conferir outro código</a></p>`);
}

async function relatorio(res: express.Response, rl: NonNullable<Awaited<ReturnType<typeof rlm.localizar>>>) {
  const d = await withTenantTx(rl.tenant_id, (db) => rlm.conferencia(db, rl.medical_report_id, rl.tenant_id), 'verificar.relatorio');
  const linhas: [string, string][] = [
    ['Documento', `Relatório médico ${d.codigo}`], ['Hospital', d.hospital], ['Emitido em', dia(d.emitido_em, d.tz)],
    ['Paciente', d.paciente], ['Atendido em', isoBR(d.atendido_em)], ['Finalidade', d.finalidade],
    ...(d.destinatario ? [['Destinatário', d.destinatario] as [string, string]] : []),
    ['Médico', `${d.medico.nome} · ${d.medico.conselho}`],
  ];
  const sit = d.cancelado_em ? `<div class="card erro"><b>Relatório cancelado</b> em ${esc(dia(d.cancelado_em, d.tz))}. Não tem mais validade.</div>`
    : '<div class="card ok"><b>Relatório válido.</b> Emitido por este hospital e não cancelado.</div>';
  pagina(res, 200, `Conferência ${d.codigo}`, `<h1>Conferência de relatório médico</h1>${sit}
<div class="card"><table style="width:100%;border-collapse:collapse">${linhas.map(([k, v]) => `<tr><td class="muted" style="padding:6px 8px 6px 0;vertical-align:top">${esc(k)}</td><td style="padding:6px 0">${esc(v)}</td></tr>`).join('')}</table></div>
<p class="muted">Confira se os dados batem com o papel. O texto do relatório e o diagnóstico não aparecem aqui (sigilo médico): para conferir o conteúdo, compare o hash do rodapé impresso. Hash do conteúdo: <code style="word-break:break-all">${esc(d.hash)}</code></p>
<p><a href="/verificar">Conferir outro código</a></p>`);
}

verificarRouter.get(['/', ''], (req, res) => {
  const c = typeof req.query.c === 'string' ? req.query.c.trim() : '';
  if (!c) return pagina(res, 200, 'Conferir documento', formulario());
  return conferir(res, c);
});
verificarRouter.get('/:codigo', (req, res) => conferir(res, String(req.params.codigo)));
