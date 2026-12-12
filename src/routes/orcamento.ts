/**
 * Link do orçamento do paciente (ADR-094): página sem script e sem login, como a de assinatura (ADR-091).
 *  1. GET → pede a data de nascimento (itens e valores só depois);
 *  2. POST etapa=conferir → mostra o orçamento e os formulários de aceite e de recusa, com o ticket (HMAC, 20 min);
 *  3. POST etapa=aceitar | recusar → grava o aceite (nome, data, IP, navegador e hash) ou a recusa.
 */
import express, { type Request, type Response } from 'express';
import { conectar, withTenantTx } from '../db.js';
import { AppError } from '../lib/errors.js';
import * as orc from '../services/orcamentoParticular.js';
import { esc, pagina } from './assinar.js';

export const orcamentoRouter = express.Router();
orcamentoRouter.use(express.urlencoded({ extended: false, limit: '8kb' }));

type Orc = Awaited<ReturnType<typeof orc.paraPaciente>>;
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dataBR = (d: string) => d.split('-').reverse().join('/');
const quando = (d: Date | string, tz: string) => new Date(d).toLocaleString('pt-BR', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const cab = (o: Orc) => `<p class="muted">${esc(o.hospital)}</p><h1>Orçamento ${esc(o.codigo)}</h1>`;
const tabela = (o: Orc) => `<div class="card"><table style="width:100%;border-collapse:collapse">
<thead><tr><th style="text-align:left">Item</th><th>Qtd.</th><th style="text-align:right">Valor</th></tr></thead><tbody>
${o.itens.map((i) => `<tr><td>${esc(i.descricao)}</td><td style="text-align:center">${i.quantidade}</td><td style="text-align:right">${esc(brl(i.valor))}</td></tr>`).join('')}
</tbody></table>
<p style="text-align:right">Subtotal ${esc(brl(o.subtotal))}${o.desconto ? `<br>Desconto − ${esc(brl(o.desconto))}` : ''}<br><b>Total ${esc(brl(o.total))}</b></p>
${o.condicoes ? `<p><b>Condições:</b> ${esc(o.condicoes)}</p>` : ''}${o.observacao ? `<p class="texto">${esc(o.observacao)}</p>` : ''}
<p class="muted">Válido para aceite até ${esc(dataBR(o.validade))}. O preço vale para atendimentos realizados até ${esc(dataBR(o.executar_ate))}.</p></div>`;

const FECHADO: Record<string, string> = {
  recusado: 'Você recusou este orçamento. Se mudou de ideia, fale com a recepção.',
  cancelado: 'O hospital cancelou este orçamento. Em caso de dúvida, fale com a recepção.',
  vencido: 'O prazo deste orçamento venceu. Peça um novo à recepção.',
  bloqueado: 'O link foi bloqueado depois de várias tentativas com a data de nascimento errada. Peça um novo link à recepção.',
};
const fechado = (o: Orc) => (o.situacao === 'aceito' && o.aceite
  ? `${cab(o)}<div class="card ok">Orçamento aceito em ${esc(quando(o.aceite.em, o.fuso))} por ${esc(o.aceite.nome)}. A recepção vai combinar os agendamentos com você.</div>${tabela(o)}
<p class="muted">Código do aceite: <code>${esc(o.aceite.hash)}</code></p>`
  : `${cab(o)}<div class="card aviso">${esc(FECHADO[o.situacao] ?? 'Orçamento indisponível.')}</div>`);

const entrada = (o: Orc, erro?: string) => `${cab(o)}<div class="card"><p>Olá, ${esc(o.primeiro_nome)}. Para sua segurança, confirme sua data de nascimento antes de ver o orçamento.</p>
${erro ? `<div class="card erro">${esc(erro)}</div>` : ''}<form method="post"><input type="hidden" name="etapa" value="conferir">
<label for="nascimento">Data de nascimento</label><input type="date" id="nascimento" name="nascimento" required autocomplete="bday"><button type="submit">Continuar</button></form></div>`;

const proposta = (o: Orc, ticket: string, erro?: string) => {
  const oculto = `<input type="hidden" name="ticket" value="${esc(ticket)}">`;
  return `${cab(o)}${tabela(o)}<p class="muted">Integridade do orçamento (SHA-256): <code>${esc(o.hash)}</code></p>${erro ? `<div class="card erro">${esc(erro)}</div>` : ''}
<form method="post" class="card">${oculto}<input type="hidden" name="etapa" value="aceitar">
<label for="nome">Nome completo</label><input type="text" id="nome" name="nome" required minlength="3" maxlength="100" autocomplete="name">
<label class="check"><input type="checkbox" name="aceito" value="sim" required> Li o orçamento e aceito os itens, os valores e as condições.</label>
<button type="submit">Aceitar o orçamento</button></form>
<details class="card"><summary>Não quero / recusar</summary><form method="post">${oculto}<input type="hidden" name="etapa" value="recusar">
<label for="motivo">Motivo (opcional)</label><input type="text" id="motivo" name="motivo" maxlength="300"><button type="submit" class="perigo">Recusar o orçamento</button></form></details>`;
};

async function abrir(req: Request, res: Response, fn: (tenantId: string, id: string) => Promise<void>) {
  try {
    const r = await (async () => { const c = await conectar(); try { return await orc.localizar(c, String(req.params.token)); } finally { c.release(); } })();
    if (!r) return pagina(res, 404, 'Link inválido', '<h1>Link inválido ou substituído</h1><p class="muted">Peça um novo link à recepção do hospital.</p>');
    await fn(r.tenant_id, r.quote_id);
  } catch (e) {
    console.error('[orcamento]', e);
    pagina(res, 500, 'Erro', '<h1>Não foi possível abrir o orçamento</h1><p class="muted">Tente de novo em instantes ou fale com a recepção.</p>');
  }
}

orcamentoRouter.get('/:token', (req, res) => abrir(req, res, async (tenantId, id) => {
  const o = await withTenantTx(tenantId, (db) => orc.paraPaciente(db, id, tenantId), 'orcamento.pagina');
  if (o.situacao !== 'aberto') return pagina(res, o.situacao === 'aceito' ? 200 : 410, `Orçamento ${o.codigo}`, fechado(o));
  pagina(res, 200, `Orçamento ${o.codigo}`, entrada(o));
}));

orcamentoRouter.post('/:token', (req, res) => abrir(req, res, async (tenantId, id) => {
  const ip = req.ip ?? '', ua = req.header('user-agent') ?? '';
  const etapa = String(req.body?.etapa ?? '');
  const out = await withTenantTx(tenantId, async (db) => {
    const o = await orc.paraPaciente(db, id, tenantId);
    if (o.situacao !== 'aberto') return { st: o.situacao === 'aceito' ? 200 : 410, html: fechado(o), o };
    if (etapa === 'conferir') {
      const b = orc.nascimentoSchema.safeParse(req.body);
      if (!b.success) return { st: 422, html: entrada(o, 'Informe a data de nascimento.'), o };
      const v = await orc.conferir(db, id, tenantId, b.data, ip);
      if (v.ok) return { st: 200, html: proposta(o, v.ticket), o };
      const o2 = await orc.paraPaciente(db, id, tenantId);
      if (v.situacao !== 'aberto') return { st: 410, html: fechado(o2), o };
      return { st: 422, html: entrada(o2, `Data de nascimento não confere. Restam ${v.restantes} tentativa(s).`), o };
    }
    if (!orc.ticketValido(id, req.body?.ticket)) return { st: 403, html: entrada(o, 'Por segurança, confirme de novo a data de nascimento.'), o };
    if (etapa === 'aceitar') {
      const b = orc.aceitarSchema.safeParse(req.body);
      if (!b.success) return { st: 422, html: proposta(o, String(req.body.ticket), 'Informe o nome completo e marque que aceita.'), o };
      return { st: 200, html: fechado(await orc.aceitar(db, id, tenantId, b.data, ip, ua)), o };
    }
    if (etapa === 'recusar') {
      const b = orc.recusarSchema.safeParse(req.body);
      if (!b.success) return { st: 422, html: proposta(o, String(req.body.ticket), 'Motivo muito longo.'), o };
      return { st: 200, html: fechado(await orc.recusar(db, id, tenantId, b.data, ip)), o };
    }
    return { st: 400, html: entrada(o), o };
  }, 'orcamento.acao').catch((e) => {
    if (e instanceof AppError && e.code === 'ORCAMENTO_FECHADO') return null;
    throw e;
  });
  if (!out) return pagina(res, 409, 'Orçamento', '<h1>Orçamento já fechado</h1><p class="muted">Abra o link de novo para ver a situação.</p>');
  pagina(res, out.st, `Orçamento ${out.o.codigo}`, out.html);
}));
