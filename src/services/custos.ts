/**
 * Custos por absorção (ADR-036).
 *  - centros de custo produtivos (com os tipos de sala cujos atendimentos lhes pertencem), auxiliares e administrativos;
 *    catálogo padrão para revisar;
 *  - rateio de cada conta a pagar entre centros, somando 100%, substituído por inteiro a cada alteração;
 *  - relatório da competência (AAAA-MM), calculado na hora:
 *      despesas diretas = contas a pagar (não canceladas, vencimento na competência) × percentual do rateio;
 *      depreciação = bens do patrimônio do centro (ADR-038);
 *      materiais = baixas de estoque ligadas a atendimentos × custo médio de compra (pedidos recebidos);
 *      absorção = custo dos centros auxiliares e administrativos distribuído aos produtivos na proporção dos
 *        atendimentos realizados (método direto, um passo);
 *      receita = valor previsto das contas dos atendimentos realizados; resultado e margem por centro;
 *      custo por procedimento = material padrão (itens do procedimento × custo médio) + custo indireto por atendimento do centro;
 *  - pendências que distorcem o número: contas sem rateio, baixas sem atendimento, itens sem preço de compra.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { depreciacaoCompetencia, depreciacaoCompetencias } from './patrimonio.js';

const SALAS = ['consultorio', 'sala_exame', 'sala_cirurgica', 'infusao', 'rpa', 'laboratorio'] as const;
export const CENTROS_PADRAO: { codigo: string; nome: string; tipo: 'produtivo' | 'auxiliar' | 'administrativo'; salas: (typeof SALAS)[number][] }[] = [
  { codigo: 'AMB', nome: 'Ambulatório (consultas)', tipo: 'produtivo', salas: ['consultorio'] },
  { codigo: 'DIAG', nome: 'Diagnóstico por imagem', tipo: 'produtivo', salas: ['sala_exame'] },
  { codigo: 'CC', nome: 'Centro cirúrgico e recuperação', tipo: 'produtivo', salas: ['sala_cirurgica', 'rpa'] },
  { codigo: 'QT', nome: 'Central de infusão (quimioterapia)', tipo: 'produtivo', salas: ['infusao'] },
  { codigo: 'LAB', nome: 'Laboratório', tipo: 'produtivo', salas: ['laboratorio'] },
  { codigo: 'FARM', nome: 'Farmácia', tipo: 'auxiliar', salas: [] },
  { codigo: 'CME', nome: 'Central de material e esterilização', tipo: 'auxiliar', salas: [] },
  { codigo: 'HIG', nome: 'Higienização e rouparia', tipo: 'auxiliar', salas: [] },
  { codigo: 'MAN', nome: 'Manutenção', tipo: 'auxiliar', salas: [] },
  { codigo: 'ADM', nome: 'Administração e faturamento', tipo: 'administrativo', salas: [] },
];

export const centroSchema = z.object({
  codigo: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,12}$/),
  nome: z.string().trim().min(3).max(80),
  tipo: z.enum(['produtivo', 'auxiliar', 'administrativo']),
  salas: z.array(z.enum(SALAS)).max(SALAS.length).default([]),
}).refine((b) => b.tipo === 'produtivo' || b.salas.length === 0, { message: 'Só centro produtivo recebe tipos de sala', path: ['salas'] });
export const rateioSchema = z.object({
  rateio: z.array(z.object({ centro_id: z.string().uuid(), percentual: z.number().gt(0).max(100) })).min(1).max(20),
}).refine((b) => Math.abs(b.rateio.reduce((s, x) => s + x.percentual, 0) - 100) < 0.01, { message: 'O rateio precisa somar 100%', path: ['rateio'] })
  .refine((b) => new Set(b.rateio.map((x) => x.centro_id)).size === b.rateio.length, { message: 'Centro repetido no rateio', path: ['rateio'] });
export const competenciaSchema = z.object({ competencia: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use AAAA-MM') });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const r2 = (x: number) => Math.round(x * 100) / 100;

const centroView = (c: any) => ({ id: c.id, codigo: c.code, nome: c.name, tipo: c.kind, salas: c.room_kinds ?? [], ativo: c.active });

async function listar(db: Db) {
  const { rows } = await db.query(`SELECT id, code, name, kind, room_kinds::text[] AS room_kinds, active FROM cost_centers ORDER BY kind = 'produtivo' DESC, kind, code`);
  return rows.map(centroView);
}
export async function listarCentros(db: Db) { return { centros: await listar(db) }; }

async function salaEmUso(db: Db, salas: string[], exceto?: string) {
  if (!salas.length) return;
  const { rows: [c] } = await db.query(
    `SELECT code, room_kinds::text[] AS room_kinds FROM cost_centers WHERE active AND room_kinds && $1::room_kind[] AND ($2::uuid IS NULL OR id <> $2) LIMIT 1`,
    [salas, exceto ?? null]);
  if (c) throw new AppError(409, 'SALA_EM_USO', `O tipo de sala ${salas.filter((s) => c.room_kinds.includes(s)).join(', ')} já é do centro ${c.code}`);
}

export async function carregarCentrosPadrao(db: Db, ctx: Ctx) {
  let incluidos = 0;
  for (const c of CENTROS_PADRAO) {
    const { rows: [ex] } = await db.query(`SELECT 1 FROM cost_centers WHERE code = $1`, [c.codigo]);
    if (ex) continue;
    const { rows: [uso] } = await db.query(`SELECT 1 FROM cost_centers WHERE active AND room_kinds && $1::room_kind[]`, [c.salas]);
    await db.query(`INSERT INTO cost_centers (tenant_id, code, name, kind, room_kinds) VALUES ($1,$2,$3,$4,$5::room_kind[])`,
      [ctx.tenantId, c.codigo, c.nome, c.tipo, uso ? [] : c.salas]);
    incluidos++;
  }
  if (incluidos) await audit(db, ctx, { entity: 'cost_center', entityId: ctx.tenantId, action: 'catalogo_padrao', diff: { incluidos } });
  return { incluidos, centros: await listar(db) };
}

export async function incluirCentro(db: Db, ctx: Ctx, b: z.infer<typeof centroSchema>) {
  const { rows: [ex] } = await db.query(`SELECT 1 FROM cost_centers WHERE code = $1`, [b.codigo]);
  if (ex) throw new AppError(409, 'CENTRO_JA_EXISTE', `Já existe o centro ${b.codigo}`);
  await salaEmUso(db, b.salas);
  const { rows: [c] } = await db.query(
    `INSERT INTO cost_centers (tenant_id, code, name, kind, room_kinds) VALUES ($1,$2,$3,$4,$5::room_kind[]) RETURNING id, code, name, kind, room_kinds::text[] AS room_kinds, active`,
    [ctx.tenantId, b.codigo, b.nome, b.tipo, b.salas]);
  await audit(db, ctx, { entity: 'cost_center', entityId: c.id, action: 'inclusao', diff: b });
  return centroView(c);
}

export async function desativarCentro(db: Db, ctx: Ctx, id: string) {
  const { rows: [c] } = await db.query(`UPDATE cost_centers SET active = false, room_kinds = '{}' WHERE id = $1 AND active RETURNING id, code`, [id]);
  if (!c) throw notFound('Centro de custo ativo');
  await audit(db, ctx, { entity: 'cost_center', entityId: id, action: 'desativacao' });
  return { centros: await listar(db) };
}

export async function ratear(db: Db, ctx: Ctx, payableId: string, b: z.infer<typeof rateioSchema>) {
  const { rows: [p] } = await db.query(`SELECT id, status, coalesce(gross_amount, amount) AS amount, description FROM payables WHERE id = $1 FOR UPDATE`, [payableId]);
  if (!p) throw notFound('Conta a pagar');
  if (p.status === 'cancelado') throw new AppError(422, 'CONTA_CANCELADA', 'Conta cancelada não entra no custo');
  const ids = b.rateio.map((x) => x.centro_id);
  const { rows: cs } = await db.query(`SELECT id FROM cost_centers WHERE id = ANY($1) AND active`, [ids]);
  if (cs.length !== ids.length) throw new AppError(422, 'CENTRO_INVALIDO', 'Todos os centros do rateio precisam existir e estar ativos');
  await db.query(`DELETE FROM payable_allocations WHERE payable_id = $1`, [payableId]);
  for (const x of b.rateio)
    await db.query(`INSERT INTO payable_allocations (tenant_id, payable_id, cost_center_id, percent, created_by) VALUES ($1,$2,$3,$4,$5)`,
      [ctx.tenantId, payableId, x.centro_id, x.percentual, ator(ctx)]);
  await audit(db, ctx, { entity: 'payable', entityId: payableId, action: 'rateio', diff: { rateio: b.rateio } });
  const { rows } = await db.query(
    `SELECT a.percent, c.id, c.code, c.name FROM payable_allocations a JOIN cost_centers c ON c.id = a.cost_center_id WHERE a.payable_id = $1 ORDER BY a.percent DESC`, [payableId]);
  return { conta: { id: p.id, descricao: p.description, valor: Number(p.amount) },
           rateio: rows.map((r: any) => ({ centro_id: r.id, codigo: r.code, nome: r.name, percentual: Number(r.percent), valor: r2(Number(p.amount) * Number(r.percent) / 100) })) };
}

/** Custo médio de compra por item: média ponderada pelos recebimentos (pedidos de compra). */
export async function custoMedio(db: Db) {
  const { rows } = await db.query(
    `SELECT inventory_item_id AS id, sum(unit_price * received_quantity) / nullif(sum(received_quantity), 0) AS preco
       FROM purchase_order_items WHERE received_quantity > 0 GROUP BY 1`);
  return new Map<string, number>(rows.filter((r: any) => r.preco !== null).map((r: any) => [r.id, Number(r.preco)]));
}

export async function relatorio(db: Db, ctx: Ctx, q: z.infer<typeof competenciaSchema>) {
  const [ano, mes] = q.competencia.split('-').map(Number);
  const ini = `${q.competencia}-01`, fim = new Date(Date.UTC(ano, mes, 1)).toISOString().slice(0, 10); // [ini, fim)
  const tz = ctx.timezone;
  const centros = (await listar(db)).filter((c) => c.ativo);
  const porSala = new Map<string, string>();
  for (const c of centros) for (const s of c.salas) porSala.set(s, c.id);
  const preco = await custoMedio(db);
  const dep = await depreciacaoCompetencia(db, q.competencia);

  const [{ rows: desp }, { rows: semRateio }, { rows: baixas }, { rows: ats }, { rows: rec }, { rows: itensProc }] = await Promise.all([
    db.query(`SELECT a.cost_center_id AS centro, sum(coalesce(p.gross_amount, p.amount) * a.percent / 100)::float AS valor
                FROM payables p JOIN payable_allocations a ON a.payable_id = p.id
               WHERE p.status <> 'cancelado' AND p.withholding_tax IS NULL AND p.due_date >= $1 AND p.due_date < $2 GROUP BY 1`, [ini, fim]),
    db.query(`SELECT count(*)::int AS n, coalesce(sum(coalesce(p.gross_amount, p.amount)), 0)::float AS valor FROM payables p
               WHERE p.status <> 'cancelado' AND p.withholding_tax IS NULL AND p.due_date >= $1 AND p.due_date < $2
                 AND NOT EXISTS (SELECT 1 FROM payable_allocations a WHERE a.payable_id = p.id)`, [ini, fim]),
    db.query(`SELECT m.inventory_item_id AS item, i.name, m.quantity::float AS qtd, r.kind::text AS sala
                FROM inventory_movements m JOIN inventory_items i ON i.id = m.inventory_item_id
                LEFT JOIN appointments ap ON ap.id = m.appointment_id LEFT JOIN rooms r ON r.id = ap.room_id
               WHERE m.type = 'baixa' AND (m.created_at AT TIME ZONE $3)::date >= $1 AND (m.created_at AT TIME ZONE $3)::date < $2`, [ini, fim, tz]),
    db.query(`SELECT a.id, r.kind::text AS sala, a.procedure_id FROM appointments a JOIN rooms r ON r.id = a.room_id
               WHERE a.status = 'realizado' AND (a.start_at AT TIME ZONE $3)::date >= $1 AND (a.start_at AT TIME ZONE $3)::date < $2`, [ini, fim, tz]),
    db.query(`SELECT f.appointment_id AS id, (f.amount_expected + coalesce(f.copay_amount, 0))::float AS valor FROM financial_records f
                JOIN appointments a ON a.id = f.appointment_id
               WHERE a.status = 'realizado' AND f.status NOT IN ('cancelado','negado')
                 AND (a.start_at AT TIME ZONE $3)::date >= $1 AND (a.start_at AT TIME ZONE $3)::date < $2`, [ini, fim, tz]),
    db.query(`SELECT pi.procedure_id, pi.inventory_item_id AS item, pi.quantity::float AS qtd FROM procedure_items pi`),
  ]);

  const linha = new Map<string, any>(centros.map((c) => [c.id, { ...c, despesas_diretas: 0, materiais: 0, depreciacao: 0, rateio_recebido: 0, rateio_enviado: 0, atendimentos: 0, receita: 0 }]));
  for (const d of desp) if (linha.has(d.centro)) linha.get(d.centro).despesas_diretas += d.valor;
  let depForaDeCentro = dep.semCentro;
  for (const [c, v] of dep.porCentro) { if (linha.has(c)) linha.get(c).depreciacao += v; else depForaDeCentro += v; }
  const semPreco = new Set<string>();
  let baixasSemCentro = 0;
  for (const b of baixas) {
    const p = preco.get(b.item);
    if (p === undefined) { semPreco.add(b.name); continue; }
    const c = b.sala ? porSala.get(b.sala) : undefined;
    if (!c) { baixasSemCentro += b.qtd * p; continue; }
    linha.get(c).materiais += b.qtd * p;
  }
  const recPorAt = new Map<string, number>(rec.map((r: any) => [r.id, r.valor]));
  let atsSemCentro = 0;
  for (const a of ats) {
    const c = porSala.get(a.sala);
    if (!c) { atsSemCentro++; continue; }
    const l = linha.get(c); l.atendimentos++; l.receita += recPorAt.get(a.id) ?? 0;
  }
  // absorção pelo método direto: apoio → produtivos, proporcional aos atendimentos
  const produtivos = [...linha.values()].filter((l) => l.tipo === 'produtivo');
  const totalAts = produtivos.reduce((s, l) => s + l.atendimentos, 0);
  let naoAbsorvido = 0;
  for (const l of [...linha.values()].filter((x) => x.tipo !== 'produtivo')) {
    const custo = l.despesas_diretas + l.materiais + l.depreciacao;
    if (!custo) continue;
    if (!totalAts) { naoAbsorvido += custo; continue; }
    l.rateio_enviado = custo;
    for (const p of produtivos) p.rateio_recebido += custo * (p.atendimentos / totalAts);
  }
  const out = [...linha.values()].map((l) => {
    const custo = l.despesas_diretas + l.materiais + l.depreciacao + l.rateio_recebido - l.rateio_enviado;
    const resultado = l.tipo === 'produtivo' ? l.receita - custo : null;
    return {
      id: l.id, codigo: l.codigo, nome: l.nome, tipo: l.tipo, despesas_diretas: r2(l.despesas_diretas), materiais: r2(l.materiais), depreciacao: r2(l.depreciacao),
      rateio_recebido: r2(l.rateio_recebido), rateio_enviado: r2(l.rateio_enviado), custo_total: r2(custo), atendimentos: l.atendimentos,
      custo_por_atendimento: l.atendimentos ? r2(custo / l.atendimentos) : null,
      custo_indireto_por_atendimento: l.atendimentos ? r2((custo - l.materiais) / l.atendimentos) : null,
      receita: l.tipo === 'produtivo' ? r2(l.receita) : null, resultado: resultado === null ? null : r2(resultado),
      margem_pct: resultado !== null && l.receita ? Math.round((resultado / l.receita) * 1000) / 10 : null,
    };
  });
  // custo por procedimento realizado na competência
  const realizados = new Map<string, { n: number; centro?: string }>();
  for (const a of ats) {
    if (!a.procedure_id) continue;
    const r = realizados.get(a.procedure_id) ?? { n: 0, centro: porSala.get(a.sala) }; r.n++; realizados.set(a.procedure_id, r);
  }
  const procIds = [...realizados.keys()];
  const { rows: procs } = procIds.length
    ? await db.query(`SELECT id, code, name, price_particular::float AS preco FROM procedures WHERE id = ANY($1) ORDER BY name`, [procIds]) : { rows: [] as any[] };
  const procedimentos = procs.map((p: any) => {
    const r = realizados.get(p.id)!;
    const itens = itensProc.filter((i: any) => i.procedure_id === p.id);
    const material = itens.reduce((s: number, i: any) => s + i.qtd * (preco.get(i.item) ?? 0), 0);
    const semCusto = itens.filter((i: any) => !preco.has(i.item)).length;
    const c = out.find((x) => x.id === r.centro);
    const indireto = c?.custo_indireto_por_atendimento ?? 0;
    const custo = material + indireto;
    return { id: p.id, codigo: p.code, nome: p.name, centro: c?.codigo ?? null, realizados: r.n, material_padrao: r2(material), itens_sem_preco: semCusto,
             custo_indireto: r2(indireto), custo_estimado: r2(custo), preco_particular: p.preco, margem_particular_pct: p.preco ? Math.round(((p.preco - custo) / p.preco) * 1000) / 10 : null };
  });
  const soma = (k: string) => r2(out.reduce((s: number, x: any) => s + (x[k] ?? 0), 0));
  return {
    competencia: q.competencia, centros: out,
    totais: { despesas_diretas: soma('despesas_diretas'), materiais: soma('materiais'), depreciacao: soma('depreciacao'), receita: soma('receita'), atendimentos: totalAts,
              custo_total: r2(out.filter((x) => x.tipo === 'produtivo').reduce((s, x) => s + x.custo_total, 0)), nao_absorvido: r2(naoAbsorvido) },
    procedimentos,
    pendencias: {
      contas_sem_rateio: semRateio[0].n, valor_sem_rateio: r2(semRateio[0].valor), baixas_sem_centro: r2(baixasSemCentro),
      itens_sem_preco: [...semPreco].sort(), atendimentos_sem_centro: atsSemCentro, depreciacao_sem_centro: r2(depForaDeCentro), sem_centros: centros.length === 0,
    },
  };
}

/**
 * Custo direto (despesas rateadas + materiais + depreciação) e receita por centro em várias competências, com um número
 * fixo de consultas agrupadas por mês: é o que o orçamento compara com o previsto. Usa as mesmas regras de `relatorio`,
 * sem a absorção (que não entra no orçamento).
 */
export async function realizadoDireto(db: Db, ctx: Ctx, competencias: string[]) {
  const out = new Map<string, { porCentro: Map<string, { despesa: number; receita: number }>; pendencias: { contas_sem_rateio: number; valor_sem_rateio: number; itens_sem_preco: string[] } }>();
  if (!competencias.length) return out;
  const ord = [...competencias].sort();
  const ini = `${ord[0]}-01`;
  const [a, m] = ord[ord.length - 1].split('-').map(Number);
  const fim = new Date(Date.UTC(a, m, 1)).toISOString().slice(0, 10); // [ini, fim)
  const tz = ctx.timezone;
  const centros = (await listar(db)).filter((c) => c.ativo);
  const porSala = new Map<string, string>();
  for (const c of centros) for (const sl of c.salas) porSala.set(sl, c.id);
  const preco = await custoMedio(db);
  const deps = await depreciacaoCompetencias(db, ord);
  const { rows: desp } = await db.query(
    `SELECT to_char(p.due_date, 'YYYY-MM') AS comp, a.cost_center_id AS centro, sum(coalesce(p.gross_amount, p.amount) * a.percent / 100)::float AS valor
       FROM payables p JOIN payable_allocations a ON a.payable_id = p.id
      WHERE p.status <> 'cancelado' AND p.withholding_tax IS NULL AND p.due_date >= $1 AND p.due_date < $2 GROUP BY 1, 2`, [ini, fim]);
  const { rows: semRateio } = await db.query(
    `SELECT to_char(p.due_date, 'YYYY-MM') AS comp, count(*)::int AS n, coalesce(sum(coalesce(p.gross_amount, p.amount)), 0)::float AS valor FROM payables p
      WHERE p.status <> 'cancelado' AND p.withholding_tax IS NULL AND p.due_date >= $1 AND p.due_date < $2
        AND NOT EXISTS (SELECT 1 FROM payable_allocations a WHERE a.payable_id = p.id) GROUP BY 1`, [ini, fim]);
  const { rows: baixas } = await db.query(
    `SELECT to_char(m.created_at AT TIME ZONE $3, 'YYYY-MM') AS comp, m.inventory_item_id AS item, i.name, m.quantity::float AS qtd, r.kind::text AS sala
       FROM inventory_movements m JOIN inventory_items i ON i.id = m.inventory_item_id
       LEFT JOIN appointments ap ON ap.id = m.appointment_id LEFT JOIN rooms r ON r.id = ap.room_id
      WHERE m.type = 'baixa' AND (m.created_at AT TIME ZONE $3)::date >= $1 AND (m.created_at AT TIME ZONE $3)::date < $2`, [ini, fim, tz]);
  const { rows: rec } = await db.query(
    `SELECT to_char(a.start_at AT TIME ZONE $3, 'YYYY-MM') AS comp, r.kind::text AS sala,
            coalesce(sum(f.amount_expected + coalesce(f.copay_amount, 0)) FILTER (WHERE f.status NOT IN ('cancelado','negado')), 0)::float AS valor
       FROM appointments a JOIN rooms r ON r.id = a.room_id LEFT JOIN financial_records f ON f.appointment_id = a.id
      WHERE a.status = 'realizado' AND (a.start_at AT TIME ZONE $3)::date >= $1 AND (a.start_at AT TIME ZONE $3)::date < $2 GROUP BY 1, 2`, [ini, fim, tz]);
  for (const comp of ord) {
    const porCentro = new Map(centros.map((c) => [c.id, { despesa: 0, receita: 0 }]));
    for (const d of desp) if (d.comp === comp && porCentro.has(d.centro)) porCentro.get(d.centro)!.despesa += d.valor;
    for (const [c, v] of deps.get(comp)?.porCentro ?? []) if (porCentro.has(c)) porCentro.get(c)!.despesa += v;
    const semPreco = new Set<string>();
    for (const b of baixas) {
      if (b.comp !== comp) continue;
      const p = preco.get(b.item);
      if (p === undefined) { semPreco.add(b.name); continue; }
      const c = b.sala ? porSala.get(b.sala) : undefined;
      if (c) porCentro.get(c)!.despesa += b.qtd * p;
    }
    const produtivo = new Set(centros.filter((c) => c.tipo === 'produtivo').map((c) => c.id));
    for (const r of rec) { const c = r.comp === comp ? porSala.get(r.sala) : undefined; if (c && produtivo.has(c)) porCentro.get(c)!.receita += r.valor; }
    const sr = semRateio.find((x: any) => x.comp === comp);
    out.set(comp, { porCentro, pendencias: { contas_sem_rateio: sr?.n ?? 0, valor_sem_rateio: r2(sr?.valor ?? 0), itens_sem_preco: [...semPreco].sort() } });
  }
  return out;
}

export async function contasParaRatear(db: Db, _ctx: Ctx, q: z.infer<typeof competenciaSchema>) {
  const [ano, mes] = q.competencia.split('-').map(Number);
  const ini = `${q.competencia}-01`, fim = new Date(Date.UTC(ano, mes, 1)).toISOString().slice(0, 10);
  const { rows } = await db.query(
    `SELECT p.id, p.description, p.category, coalesce(p.gross_amount, p.amount)::float AS valor, p.due_date, p.status, s.name AS fornecedor,
            coalesce(json_agg(json_build_object('codigo', c.code, 'percentual', a.percent::float) ORDER BY a.percent DESC) FILTER (WHERE a.id IS NOT NULL), '[]') AS rateio
       FROM payables p LEFT JOIN suppliers s ON s.id = p.supplier_id LEFT JOIN payable_allocations a ON a.payable_id = p.id
       LEFT JOIN cost_centers c ON c.id = a.cost_center_id
      WHERE p.status <> 'cancelado' AND p.withholding_tax IS NULL AND p.due_date >= $1 AND p.due_date < $2
      GROUP BY p.id, s.name ORDER BY (count(a.id) = 0) DESC, p.due_date`, [ini, fim]);
  return { contas: rows.map((r: any) => ({ id: r.id, descricao: r.description, categoria: r.category, fornecedor: r.fornecedor, valor: r.valor,
                                            vencimento: r.due_date instanceof Date ? r.due_date.toISOString().slice(0, 10) : String(r.due_date).slice(0, 10),
                                            situacao: r.status, rateio: r.rateio })) };
}
