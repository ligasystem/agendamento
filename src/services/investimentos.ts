/**
 * Projetos de investimento (ADR-048).
 *  - projeto PI-AAAA-NNNNNN (faturamento ou admin): título, justificativa, categoria, patrocinador, responsável, TMA (% a.a.)
 *    e fluxo de caixa por ano (0..20, sem pular ano): investimento, entradas (receitas ou economias) e saídas operacionais;
 *    o fluxo só muda enquanto o projeto está proposto;
 *  - análise: VPL à TMA, TIR, payback simples e descontado (com fração de ano) e índice de lucratividade;
 *  - decisão (admin): aprovar com nota e valor aprovado (padrão: soma do investimento) — VPL negativo exige justificativa
 *    (projeto regulatório ou estratégico); rejeitar com nota; cancelar enquanto não houver desembolso;
 *  - execução: desembolsos (faturamento ou admin) até o valor aprovado, opcionalmente ligados a um contrato; estorno (admin);
 *    revisão do valor aprovado (admin, com motivo, nunca abaixo do realizado);
 *  - conclusão (admin) com nota e pós-avaliação: realizado contra o aprovado original e o vigente;
 *  - painel: carteira por situação, propostos por VPL, execução dos aprovados e os que passaram de 90% do aprovado.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : String(d).slice(0, 10));
const r2 = (v: number) => Math.round(v * 100) / 100;
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const reais0 = z.number().finite().nonnegative().max(1e10).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'no máximo 2 casas decimais');
const reais = reais0.refine((v) => v > 0, 'deve ser maior que zero');
const CATEGORIAS = ['equipamento', 'obra_reforma', 'tecnologia', 'expansao', 'outros'] as const;

const fluxosSchema = z.array(z.object({ ano: z.number().int().min(0).max(20), investimento: reais0.default(0), entradas: reais0.default(0), saidas: reais0.default(0) }))
  .min(2).max(21)
  .refine((fs) => new Set(fs.map((f) => f.ano)).size === fs.length, 'ano repetido no fluxo')
  .refine((fs) => fs.map((f) => f.ano).sort((a, b) => a - b).every((a, i) => a === i), 'o fluxo começa no ano 0 e não pula anos')
  .refine((fs) => fs.some((f) => f.investimento > 0), 'informe o investimento');
export const projetoSchema = z.object({
  titulo: texto(5, 160), justificativa: texto(20, 2000), categoria: z.enum(CATEGORIAS), patrocinador: texto(3, 120), responsavel: texto(3, 120),
  tma_pct: z.number().min(0).max(100).default(12), fluxos: fluxosSchema,
});
export const fluxosBodySchema = z.object({ tma_pct: z.number().min(0).max(100).optional(), fluxos: fluxosSchema });
export const aprovacaoSchema = z.object({ nota: texto(10, 2000), valor_aprovado: reais.optional(), justificativa_vpl: texto(20, 2000).optional() });
export const notaSchema = z.object({ nota: texto(10, 2000) });
export const desembolsoSchema = z.object({ data: dia, valor: reais, descricao: texto(3, 200), documento: texto(1, 60).optional(), contrato_id: z.string().uuid().optional() });
export const revisaoSchema = z.object({ novo_valor: reais, motivo: texto(10, 1000) });
export const motivoSchema = z.object({ motivo: texto(10, 1000) });
export const listaSchema = z.object({ situacao: z.enum(['proposto', 'aprovado', 'rejeitado', 'concluido', 'cancelado', 'todos']).default('todos') });

type Fluxo = { ano: number; investimento: number; entradas: number; saidas: number };

const vplA = (liq: number[], r: number) => liq.reduce((s, v, t) => s + v / (1 + r) ** t, 0);
function tir(liq: number[]) {
  // TIR por bissecção entre -99% e 1000% a.a.; nula se não houver troca de sinal
  let lo = -0.99, hi = 10, flo = vplA(liq, lo), fhi = vplA(liq, hi);
  if (!(flo * fhi < 0)) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2, fm = vplA(liq, mid);
    if (Math.abs(fm) < 1e-7) return mid;
    if (flo * fm < 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
  }
  return (lo + hi) / 2;
}
function payback(fluxos: number[]) {
  let acc = 0;
  for (let t = 0; t < fluxos.length; t++) {
    const ant = acc; acc += fluxos[t];
    if (t > 0 && ant < 0 && acc >= 0) return Math.round((t - 1 + -ant / fluxos[t]) * 100) / 100;
  }
  return acc >= 0 && fluxos[0] >= 0 ? 0 : null;
}
/** Análise do fluxo de caixa: VPL, TIR, paybacks e índice de lucratividade. */
export function analisar(fs: Fluxo[], tmaPct: number) {
  const r = tmaPct / 100;
  const ord = [...fs].sort((a, b) => a.ano - b.ano);
  const liq = ord.map((f) => f.entradas - f.saidas - f.investimento);
  const desc = liq.map((v, t) => v / (1 + r) ** t);
  const pvInv = ord.reduce((s, f, t) => s + f.investimento / (1 + r) ** t, 0);
  const pvOp = ord.reduce((s, f, t) => s + (f.entradas - f.saidas) / (1 + r) ** t, 0);
  const vpl = r2(vplA(liq, r)), x = tir(liq);
  let acc = 0, accD = 0;
  return {
    tma_pct: tmaPct, investimento_total: r2(ord.reduce((s, f) => s + f.investimento, 0)), vpl, viavel: vpl >= 0,
    tir_pct: x == null ? null : Math.round(x * 10000) / 100,
    payback_anos: payback(liq), payback_descontado_anos: payback(desc),
    indice_lucratividade: pvInv > 0 ? Math.round((pvOp / pvInv) * 100) / 100 : null,
    fluxo: ord.map((f, t) => { acc += liq[t]; accD += desc[t];
      return { ano: f.ano, investimento: f.investimento, entradas: f.entradas, saidas: f.saidas, liquido: r2(liq[t]), acumulado: r2(acc),
               descontado: r2(desc[t]), acumulado_descontado: r2(accD) }; }),
  };
}

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}
const fluxoDb = (r: any): Fluxo => ({ ano: r.year, investimento: Number(r.investment), entradas: Number(r.inflows), saidas: Number(r.outflows) });

export async function obter(db: Db, ctx: Ctx, id: string) {
  const { rows: [p] } = await db.query(`SELECT * FROM investment_projects WHERE id = $1`, [id]);
  if (!p) throw notFound('Projeto');
  const { rows: fs } = await db.query(`SELECT * FROM investment_cashflows WHERE project_id = $1 ORDER BY year`, [id]);
  const { rows: ds } = await db.query(
    `SELECT d.*, c.code AS contract_code FROM investment_disbursements d LEFT JOIN contracts c ON c.id = d.contract_id WHERE d.project_id = $1 ORDER BY d.paid_on DESC, d.created_at DESC`, [id]);
  const { rows: rv } = await db.query(`SELECT * FROM investment_revisions WHERE project_id = $1 ORDER BY created_at`, [id]);
  const analise = analisar(fs.map(fluxoDb), Number(p.discount_rate_pct));
  const realizado = r2(ds.filter((d: any) => d.status === 'lancado').reduce((s: number, d: any) => s + Number(d.amount), 0));
  const aprovado = p.approved_value == null ? null : Number(p.approved_value);
  const original = rv.length ? Number(rv[0].previous_value) : aprovado;
  return {
    id: p.id, codigo: p.code, titulo: p.title, justificativa: p.justification, categoria: p.category, patrocinador: p.sponsor, responsavel: p.owner,
    situacao: p.status, analise,
    decisao: p.decided_at ? { por: p.decided_by, em: p.decided_at, nota: p.decision_note } : null,
    execucao: aprovado == null ? null : {
      aprovado_original: original, aprovado, realizado, saldo: r2(aprovado - realizado), executado_pct: Math.round((realizado / aprovado) * 1000) / 10,
      variacao_sobre_original_pct: original ? Math.round(((realizado - original) / original) * 1000) / 10 : null,
    },
    desembolsos: ds.map((d: any) => ({ id: d.id, data: ymd(d.paid_on), valor: Number(d.amount), descricao: d.description, documento: d.document,
      contrato: d.contract_id ? { id: d.contract_id, codigo: d.contract_code } : null, situacao: d.status, por: d.created_by,
      estorno: d.reversed_at ? { por: d.reversed_by, em: d.reversed_at, motivo: d.reversal_reason } : null })),
    revisoes: rv.map((r: any) => ({ de: Number(r.previous_value), para: Number(r.new_value), motivo: r.reason, por: r.created_by, em: r.created_at })),
    encerramento: p.closed_at ? { por: p.closed_by, em: p.closed_at, nota: p.closed_note } : null,
  };
}

async function gravarFluxos(db: Db, ctx: Ctx, id: string, fs: Fluxo[]) {
  await db.query(`DELETE FROM investment_cashflows WHERE project_id = $1`, [id]);
  for (const f of fs)
    await db.query(`INSERT INTO investment_cashflows (tenant_id, project_id, year, investment, inflows, outflows) VALUES ($1,$2,$3,$4,$5,$6)`,
      [ctx.tenantId, id, f.ano, f.investimento, f.entradas, f.saidas]);
}

export async function criar(db: Db, ctx: Ctx, b: z.infer<typeof projetoSchema>) {
  const codigo = await contador(db, ctx, 'PI');
  const { rows: [p] } = await db.query(
    `INSERT INTO investment_projects (tenant_id, code, title, justification, category, sponsor, owner, discount_rate_pct, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [ctx.tenantId, codigo, b.titulo, b.justificativa, b.categoria, b.patrocinador, b.responsavel, b.tma_pct, ator(ctx)]);
  await gravarFluxos(db, ctx, p.id, b.fluxos as Fluxo[]);
  await audit(db, ctx, { entity: 'investment', entityId: p.id, action: 'inclusao', newStatus: 'proposto', diff: { codigo, ...b } });
  return obter(db, ctx, p.id);
}

async function projeto(db: Db, id: string, situacoes: string[]) {
  const { rows: [p] } = await db.query(`SELECT * FROM investment_projects WHERE id = $1 FOR UPDATE`, [id]);
  if (!p) throw notFound('Projeto');
  if (!situacoes.includes(p.status)) throw new AppError(409, 'SITUACAO_INVALIDA', `O projeto ${p.code} está ${p.status}`);
  return p;
}
async function realizadoDe(db: Db, id: string) {
  const { rows: [r] } = await db.query(`SELECT coalesce(sum(amount), 0) AS v FROM investment_disbursements WHERE project_id = $1 AND status = 'lancado'`, [id]);
  return Number(r.v);
}

export async function atualizarFluxos(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fluxosBodySchema>) {
  const p = await projeto(db, id, ['proposto']);
  await gravarFluxos(db, ctx, id, b.fluxos as Fluxo[]);
  if (b.tma_pct != null) await db.query(`UPDATE investment_projects SET discount_rate_pct = $2 WHERE id = $1`, [id, b.tma_pct]);
  await audit(db, ctx, { entity: 'investment', entityId: id, action: 'fluxo', diff: { codigo: p.code, ...b } });
  return obter(db, ctx, id);
}

export async function aprovar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof aprovacaoSchema>) {
  const p = await projeto(db, id, ['proposto']);
  const { rows: fs } = await db.query(`SELECT * FROM investment_cashflows WHERE project_id = $1`, [id]);
  const a = analisar(fs.map(fluxoDb), Number(p.discount_rate_pct));
  if (!a.viavel && !b.justificativa_vpl)
    throw new AppError(422, 'APROVACAO_VPL_NEGATIVO', `VPL negativo (${brl(a.vpl)}) à TMA de ${a.tma_pct}%: justifique (projeto regulatório ou estratégico)`);
  const valor = b.valor_aprovado ?? a.investimento_total;
  const nota = a.viavel ? b.nota : `${b.nota} · VPL negativo: ${b.justificativa_vpl}`;
  await db.query(`UPDATE investment_projects SET status = 'aprovado', approved_value = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1`,
    [id, valor, ator(ctx), nota]);
  await audit(db, ctx, { entity: 'investment', entityId: id, action: 'aprovacao', oldStatus: 'proposto', newStatus: 'aprovado', reason: nota,
                         diff: { valor_aprovado: valor, vpl: a.vpl, tir_pct: a.tir_pct } });
  return obter(db, ctx, id);
}

export async function rejeitar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof notaSchema>) {
  await projeto(db, id, ['proposto']);
  await db.query(`UPDATE investment_projects SET status = 'rejeitado', decided_by = $2, decided_at = now(), decision_note = $3 WHERE id = $1`, [id, ator(ctx), b.nota]);
  await audit(db, ctx, { entity: 'investment', entityId: id, action: 'rejeicao', oldStatus: 'proposto', newStatus: 'rejeitado', reason: b.nota });
  return obter(db, ctx, id);
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const p = await projeto(db, id, ['proposto', 'aprovado']);
  if (await realizadoDe(db, id) > 0) throw new AppError(422, 'TEM_DESEMBOLSO', 'O projeto já teve desembolso: conclua com a pós-avaliação');
  await db.query(`UPDATE investment_projects SET status = 'cancelado', closed_by = $2, closed_at = now(), closed_note = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'investment', entityId: id, action: 'cancelamento', oldStatus: p.status, newStatus: 'cancelado', reason: b.motivo });
  return obter(db, ctx, id);
}

export async function desembolsar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof desembolsoSchema>) {
  const p = await projeto(db, id, ['aprovado']);
  if (b.data > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'O desembolso não pode ser no futuro');
  if (b.contrato_id && !(await db.query(`SELECT 1 FROM contracts WHERE id = $1`, [b.contrato_id])).rowCount) throw notFound('Contrato');
  const saldo = r2(Number(p.approved_value) - (await realizadoDe(db, id)));
  if (b.valor > saldo) throw new AppError(422, 'ACIMA_DO_APROVADO', `Saldo aprovado: ${brl(saldo)}. Para gastar mais, revise o valor aprovado`);
  const { rows: [d] } = await db.query(
    `INSERT INTO investment_disbursements (tenant_id, project_id, paid_on, amount, description, document, contract_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [ctx.tenantId, id, b.data, b.valor, b.descricao, b.documento ?? null, b.contrato_id ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'investment_disbursement', entityId: d.id, action: 'inclusao', diff: { projeto: p.code, ...b } });
  return obter(db, ctx, id);
}

export async function estornar(db: Db, ctx: Ctx, dId: string, b: z.infer<typeof motivoSchema>) {
  const { rows: [d] } = await db.query(`SELECT * FROM investment_disbursements WHERE id = $1 FOR UPDATE`, [dId]);
  if (!d) throw notFound('Desembolso');
  await projeto(db, d.project_id, ['aprovado']);
  if (d.status !== 'lancado') throw new AppError(409, 'JA_ESTORNADO', 'O desembolso já foi estornado');
  await db.query(`UPDATE investment_disbursements SET status = 'estornado', reversal_reason = $2, reversed_by = $3, reversed_at = now() WHERE id = $1`, [dId, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'investment_disbursement', entityId: dId, action: 'estorno', oldStatus: 'lancado', newStatus: 'estornado', reason: b.motivo });
  return obter(db, ctx, d.project_id);
}

export async function revisar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof revisaoSchema>) {
  const p = await projeto(db, id, ['aprovado']);
  const atual = Number(p.approved_value);
  if (b.novo_valor === atual) throw new AppError(422, 'VALOR_IGUAL', 'O valor aprovado já é esse');
  const realizado = await realizadoDe(db, id);
  if (b.novo_valor < realizado) throw new AppError(422, 'ABAIXO_DO_REALIZADO', `Já foram desembolsados ${brl(realizado)}`);
  await db.query(`INSERT INTO investment_revisions (tenant_id, project_id, previous_value, new_value, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
    [ctx.tenantId, id, atual, b.novo_valor, b.motivo, ator(ctx)]);
  await db.query(`UPDATE investment_projects SET approved_value = $2 WHERE id = $1`, [id, b.novo_valor]);
  await audit(db, ctx, { entity: 'investment', entityId: id, action: 'revisao', reason: b.motivo, diff: { de: atual, para: b.novo_valor } });
  return obter(db, ctx, id);
}

export async function concluir(db: Db, ctx: Ctx, id: string, b: z.infer<typeof notaSchema>) {
  await projeto(db, id, ['aprovado']);
  if (!(await realizadoDe(db, id))) throw new AppError(422, 'SEM_DESEMBOLSO', 'Sem desembolso: cancele o projeto');
  await db.query(`UPDATE investment_projects SET status = 'concluido', closed_by = $2, closed_at = now(), closed_note = $3 WHERE id = $1`, [id, ator(ctx), b.nota]);
  const r = await obter(db, ctx, id);
  await audit(db, ctx, { entity: 'investment', entityId: id, action: 'conclusao', oldStatus: 'aprovado', newStatus: 'concluido', reason: b.nota, diff: r.execucao ?? undefined });
  return r;
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const { rows: ps } = await db.query(
    `SELECT p.*, (SELECT coalesce(sum(amount), 0) FROM investment_disbursements d WHERE d.project_id = p.id AND d.status = 'lancado') AS realized
       FROM investment_projects p WHERE ($1 = 'todos' OR p.status = $1)
      ORDER BY array_position(ARRAY['proposto','aprovado','concluido','rejeitado','cancelado'], p.status), p.created_at DESC LIMIT 300`, [q.situacao]);
  const { rows: fs } = await db.query(`SELECT * FROM investment_cashflows WHERE project_id = ANY($1)`, [ps.map((p: any) => p.id)]);
  return { projetos: ps.map((p: any) => {
    const a = analisar(fs.filter((f: any) => f.project_id === p.id).map(fluxoDb), Number(p.discount_rate_pct));
    const aprovado = p.approved_value == null ? null : Number(p.approved_value), realizado = Number(p.realized);
    return { id: p.id, codigo: p.code, titulo: p.title, categoria: p.category, responsavel: p.owner, situacao: p.status,
             investimento: a.investimento_total, vpl: a.vpl, tir_pct: a.tir_pct, payback_anos: a.payback_anos, tma_pct: a.tma_pct,
             aprovado, realizado: r2(realizado), executado_pct: aprovado ? Math.round((realizado / aprovado) * 1000) / 10 : null };
  }) };
}

export async function painel(db: Db, ctx: Ctx) {
  const { projetos } = await listar(db, ctx, { situacao: 'todos' });
  const por = (s: string) => projetos.filter((p) => p.situacao === s);
  const aprov = por('aprovado');
  const somaAprov = r2(aprov.reduce((s, p) => s + (p.aprovado ?? 0), 0)), somaReal = r2(aprov.reduce((s, p) => s + p.realizado, 0));
  return {
    carteira: { propostos: por('proposto').length, aprovados: aprov.length, concluidos: por('concluido').length, rejeitados: por('rejeitado').length },
    propostos: { investimento: r2(por('proposto').reduce((s, p) => s + p.investimento, 0)),
                 por_vpl: por('proposto').sort((a, b) => b.vpl - a.vpl), vpl_negativo: por('proposto').filter((p) => p.vpl < 0).length },
    em_execucao: { aprovado: somaAprov, realizado: somaReal, saldo: r2(somaAprov - somaReal), executado_pct: somaAprov ? Math.round((somaReal / somaAprov) * 1000) / 10 : null },
    acima_de_90_pct: aprov.filter((p) => (p.executado_pct ?? 0) >= 90),
  };
}
