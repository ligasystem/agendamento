/**
 * Orçamento anual por centro de custo: planejado x realizado (ADR-037).
 *  - um orçamento por ano, criado do zero ou a partir do realizado do ano anterior com reajuste percentual;
 *  - por centro e mês: despesa prevista (todos os centros) e receita prevista (só os produtivos);
 *  - aprovado pelo administrador fica travado; reabrir exige motivo e vai para a auditoria;
 *  - realizado calculado na hora a partir do relatório de custos (ADR-036): despesa = despesas rateadas + materiais + depreciação
 *    do próprio centro (custo direto, antes da absorção, porque o orçamento é de quem gasta); receita = receita prevista
 *    dos atendimentos realizados;
 *  - comparação acumulada até o mês corrente (meses fechados e o mês em curso), com situação por centro:
 *    despesa acima de 110% do orçado → 'acima', acima de 100% → 'atencao'; receita abaixo de 90% → 'abaixo'.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { realizadoDireto } from './custos.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const r2 = (x: number) => Math.round(x * 100) / 100;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const doze = z.array(z.number().min(0).max(100_000_000)).length(12);

export const anoSchema = z.object({ ano: z.coerce.number().int().min(2020).max(2100) });
export const criarSchema = z.object({
  ano: z.number().int().min(2020).max(2100),
  base: z.enum(['zero', 'realizado_anterior']),
  reajuste_pct: z.number().min(-50).max(100).default(0),
});
export const linhaSchema = z.object({
  centro_id: z.string().uuid(),
  despesa: doze,
  receita: doze.optional(),
});
export const reabrirSchema = z.object({ motivo: z.string().trim().min(10).max(500) });

const comp = (ano: number, mes: number) => `${ano}-${String(mes).padStart(2, '0')}`;

async function centrosAtivos(db: Db) {
  const { rows } = await db.query(`SELECT id, code, name, kind FROM cost_centers WHERE active ORDER BY kind = 'produtivo' DESC, kind, code`);
  return rows;
}

export async function criar(db: Db, ctx: Ctx, b: z.infer<typeof criarSchema>) {
  const { rows: [ex] } = await db.query(`SELECT 1 FROM budgets WHERE year = $1`, [b.ano]);
  if (ex) throw new AppError(409, 'ORCAMENTO_JA_EXISTE', `Já existe orçamento para ${b.ano}`);
  const centros = await centrosAtivos(db);
  if (!centros.length) throw new AppError(422, 'SEM_CENTROS', 'Cadastre os centros de custo antes do orçamento');
  const { rows: [o] } = await db.query(
    `INSERT INTO budgets (tenant_id, year, base, adjustment_pct, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [ctx.tenantId, b.ano, b.base, b.reajuste_pct, ator(ctx)]);
  const f = 1 + b.reajuste_pct / 100;
  // Realizado do ano anterior (custo direto, antes da absorção) com consultas agrupadas por mês, e as 12 × centros linhas num INSERT só.
  const real = b.base === 'realizado_anterior' ? await realizadoDireto(db, ctx, [...Array(12)].map((_, i) => comp(b.ano - 1, i + 1))) : null;
  const ls = [...Array(12)].flatMap((_, i) => centros.map((c: any) => {
    const x = real?.get(comp(b.ano - 1, i + 1))?.porCentro.get(c.id);
    return { m: i + 1, c: c.id, d: r2((x?.despesa ?? 0) * f), r: c.kind === 'produtivo' ? r2((x?.receita ?? 0) * f) : 0 };
  }));
  await db.query(
    `INSERT INTO budget_lines (tenant_id, budget_id, cost_center_id, month, expense, revenue, updated_by)
     SELECT $1, $2, l.c, l.m, l.d, l.r, $3 FROM unnest($4::uuid[], $5::int[], $6::numeric[], $7::numeric[]) AS l(c, m, d, r)`,
    [ctx.tenantId, o.id, ator(ctx), ls.map((l) => l.c), ls.map((l) => l.m), ls.map((l) => l.d), ls.map((l) => l.r)]);
  await audit(db, ctx, { entity: 'budget', entityId: o.id, action: 'criacao', newStatus: 'rascunho', diff: b });
  return obter(db, ctx, { ano: b.ano });
}

async function orcamentoDoAno(db: Db, ano: number, lock = false) {
  const { rows: [o] } = await db.query(`SELECT * FROM budgets WHERE year = $1${lock ? ' FOR UPDATE' : ''}`, [ano]);
  return o;
}
async function porId(db: Db, id: string) {
  const { rows: [o] } = await db.query(`SELECT * FROM budgets WHERE id = $1 FOR UPDATE`, [id]);
  if (!o) throw notFound('Orçamento');
  return o;
}

export async function definirLinha(db: Db, ctx: Ctx, id: string, b: z.infer<typeof linhaSchema>) {
  const o = await porId(db, id);
  if (o.status === 'aprovado') throw new AppError(409, 'ORCAMENTO_APROVADO', 'Orçamento aprovado: reabra para alterar');
  const { rows: [c] } = await db.query(`SELECT id, kind FROM cost_centers WHERE id = $1 AND active`, [b.centro_id]);
  if (!c) throw new AppError(422, 'CENTRO_INVALIDO', 'Centro de custo inexistente ou inativo');
  if (c.kind !== 'produtivo' && b.receita?.some((x) => x > 0))
    throw new AppError(422, 'RECEITA_SO_PRODUTIVO', 'Só centro produtivo tem receita prevista');
  const { rows: antes } = await db.query(`SELECT month, expense::float AS d, revenue::float AS r FROM budget_lines WHERE budget_id = $1 AND cost_center_id = $2 ORDER BY month`, [id, b.centro_id]);
  await db.query(
    `INSERT INTO budget_lines (tenant_id, budget_id, cost_center_id, month, expense, revenue, updated_by)
     SELECT $1, $2, $3, l.m, l.d, l.r, $4 FROM unnest($5::int[], $6::numeric[], $7::numeric[]) AS l(m, d, r)
     ON CONFLICT (tenant_id, budget_id, cost_center_id, month) DO UPDATE SET expense = EXCLUDED.expense, revenue = EXCLUDED.revenue, updated_by = EXCLUDED.updated_by`,
    [ctx.tenantId, id, b.centro_id, ator(ctx), [...Array(12)].map((_, i) => i + 1), b.despesa.map((v) => r2(v)),
     [...Array(12)].map((_, i) => (c.kind === 'produtivo' ? r2(b.receita?.[i] ?? 0) : 0))]);
  await audit(db, ctx, { entity: 'budget', entityId: id, action: 'linha', diff: {
    centro_id: b.centro_id, despesa_antes: r2(antes.reduce((s: number, x: any) => s + x.d, 0)), despesa: r2(b.despesa.reduce((s, x) => s + x, 0)),
    receita_antes: r2(antes.reduce((s: number, x: any) => s + x.r, 0)), receita: r2((b.receita ?? []).reduce((s, x) => s + x, 0)) } });
  return obter(db, ctx, { ano: o.year });
}

export async function aprovar(db: Db, ctx: Ctx, id: string) {
  const o = await porId(db, id);
  if (o.status === 'aprovado') throw new AppError(409, 'ORCAMENTO_APROVADO', 'Orçamento já aprovado');
  const { rows: [t] } = await db.query(`SELECT coalesce(sum(expense + revenue), 0)::float AS v FROM budget_lines WHERE budget_id = $1`, [id]);
  if (!t.v) throw new AppError(422, 'ORCAMENTO_VAZIO', 'Orçamento sem valores');
  await db.query(`UPDATE budgets SET status = 'aprovado', approved_by = $2, approved_at = now() WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'budget', entityId: id, action: 'aprovacao', oldStatus: 'rascunho', newStatus: 'aprovado' });
  return obter(db, ctx, { ano: o.year });
}

export async function reabrir(db: Db, ctx: Ctx, id: string, b: z.infer<typeof reabrirSchema>) {
  const o = await porId(db, id);
  if (o.status !== 'aprovado') throw new AppError(409, 'ORCAMENTO_EM_RASCUNHO', 'O orçamento já está em rascunho');
  await db.query(`UPDATE budgets SET status = 'rascunho', approved_by = NULL, approved_at = NULL WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'budget', entityId: id, action: 'reabertura', oldStatus: 'aprovado', newStatus: 'rascunho', reason: b.motivo });
  return obter(db, ctx, { ano: o.year });
}

/** Orçamento do ano com o realizado acumulado até o mês corrente. */
export async function obter(db: Db, ctx: Ctx, q: z.infer<typeof anoSchema>) {
  const hoje = hojeDe(ctx);
  const anoAtual = Number(hoje.slice(0, 4)), mesAtual = Number(hoje.slice(5, 7));
  const ate = q.ano < anoAtual ? 12 : q.ano > anoAtual ? 0 : mesAtual; // meses com realizado
  const o = await orcamentoDoAno(db, q.ano);
  const centros = await centrosAtivos(db);
  const { rows: linhas } = o ? await db.query(
    `SELECT l.cost_center_id AS centro, l.month, l.expense::float AS d, l.revenue::float AS r, c.code, c.name, c.kind, c.active
       FROM budget_lines l JOIN cost_centers c ON c.id = l.cost_center_id WHERE l.budget_id = $1`, [o.id]) : { rows: [] as any[] };
  // centros: os ativos e os inativos que têm linha no orçamento
  const lista = new Map<string, any>(centros.map((c: any) => [c.id, { id: c.id, codigo: c.code, nome: c.name, tipo: c.kind, ativo: true }]));
  for (const l of linhas) if (!lista.has(l.centro)) lista.set(l.centro, { id: l.centro, codigo: l.code, nome: l.name, tipo: l.kind, ativo: l.active });
  const zero = () => Array(12).fill(0) as number[];
  const linha = new Map<string, any>([...lista.values()].map((c) => [c.id, { ...c, despesa: zero(), receita: zero(), despesa_real: zero(), receita_real: zero() }]));
  for (const l of linhas) { const x = linha.get(l.centro); x.despesa[l.month - 1] = l.d; x.receita[l.month - 1] = l.r; }

  const pend = { contas_sem_rateio: 0, valor_sem_rateio: 0, itens_sem_preco: new Set<string>() };
  let foraDoOrcamento = 0;
  const reais = await realizadoDireto(db, ctx, [...Array(ate)].map((_, i) => comp(q.ano, i + 1)));
  for (let m = 1; m <= ate; m++) {
    const r = reais.get(comp(q.ano, m))!;
    pend.contas_sem_rateio += r.pendencias.contas_sem_rateio; pend.valor_sem_rateio += r.pendencias.valor_sem_rateio;
    for (const i of r.pendencias.itens_sem_preco) pend.itens_sem_preco.add(i);
    for (const [id, v] of r.porCentro) {
      const x = linha.get(id);
      if (!x) { foraDoOrcamento += v.despesa; continue; }
      x.despesa_real[m - 1] = r2(v.despesa); x.receita_real[m - 1] = r2(v.receita);
    }
  }
  const soma = (a: number[], n = 12) => r2(a.slice(0, n).reduce((s, x) => s + x, 0));
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
  const out = [...linha.values()].map((x) => {
    const dAte = soma(x.despesa, ate), dReal = soma(x.despesa_real, ate), rAte = soma(x.receita, ate), rReal = soma(x.receita_real, ate);
    const execD = pct(dReal, dAte), execR = pct(rReal, rAte);
    const alertas: string[] = [];
    if (ate && (dAte ? dReal > dAte * 1.1 : dReal > 0)) alertas.push('despesa_acima');
    else if (ate && dAte && dReal > dAte) alertas.push('despesa_atencao');
    if (ate && x.tipo === 'produtivo' && rAte && rReal < rAte * 0.9) alertas.push('receita_abaixo');
    return {
      id: x.id, codigo: x.codigo, nome: x.nome, tipo: x.tipo, ativo: x.ativo,
      despesa_mensal: x.despesa, receita_mensal: x.receita, despesa_real_mensal: x.despesa_real, receita_real_mensal: x.receita_real,
      despesa_ano: soma(x.despesa), receita_ano: soma(x.receita),
      despesa_ate: dAte, despesa_real: dReal, variacao_despesa: r2(dReal - dAte), execucao_despesa_pct: execD,
      receita_ate: rAte, receita_real: rReal, variacao_receita: r2(rReal - rAte), execucao_receita_pct: execR,
      situacao: alertas.includes('despesa_acima') ? 'acima' : alertas.includes('receita_abaixo') ? 'abaixo' : alertas.includes('despesa_atencao') ? 'atencao' : 'ok',
      alertas,
    };
  });
  const tot = (k: string) => r2(out.reduce((s: number, x: any) => s + x[k], 0));
  const mensal = (k: string) => Array.from({ length: 12 }, (_, i) => r2(out.reduce((s: number, x: any) => s + x[k][i], 0)));
  return {
    ano: q.ano, meses_realizados: ate,
    orcamento: o ? { id: o.id, situacao: o.status, base: o.base, reajuste_pct: Number(o.adjustment_pct), criado_por: o.created_by,
                     aprovado_por: o.approved_by, aprovado_em: o.approved_at } : null,
    centros: out,
    totais: {
      despesa_ano: tot('despesa_ano'), receita_ano: tot('receita_ano'), resultado_ano: r2(tot('receita_ano') - tot('despesa_ano')),
      despesa_ate: tot('despesa_ate'), despesa_real: tot('despesa_real'), receita_ate: tot('receita_ate'), receita_real: tot('receita_real'),
      execucao_despesa_pct: pct(tot('despesa_real'), tot('despesa_ate')), execucao_receita_pct: pct(tot('receita_real'), tot('receita_ate')),
      despesa_mensal: mensal('despesa_mensal'), despesa_real_mensal: mensal('despesa_real_mensal'),
      receita_mensal: mensal('receita_mensal'), receita_real_mensal: mensal('receita_real_mensal'),
    },
    pendencias: { contas_sem_rateio: pend.contas_sem_rateio, valor_sem_rateio: r2(pend.valor_sem_rateio), itens_sem_preco: [...pend.itens_sem_preco].sort(),
                  sem_centros: centros.length === 0, realizado_fora_do_orcamento: r2(foraDoOrcamento) },
  };
}
