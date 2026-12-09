/**
 * Compras: fornecedores e pedidos de compra para o estoque.
 * Fluxo: solicitado (farmácia) → aprovado (admin, com fornecedor e preço de todos os itens) → enviado → recebido
 * (parcial ou total) ou cancelado. O recebimento dá entrada no estoque pelo ledger (inventory_movements 'entrada'),
 * com lote, validade e nota fiscal. A sugestão lista o que está abaixo do mínimo, descontando o que já foi pedido.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { fmtLocal } from '../lib/format.js';
import { audit } from './audit.js';

export function cnpjValido(raw: string) {
  const c = raw.replace(/\D/g, '');
  if (c.length !== 14 || /^(\d)\1{13}$/.test(c)) return false;
  const dv = (n: number) => {
    const pesos = n === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const s = pesos.reduce((acc, p, i) => acc + p * Number(c[i]), 0) % 11;
    return s < 2 ? 0 : 11 - s;
  };
  return dv(12) === Number(c[12]) && dv(13) === Number(c[13]);
}

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const qtd = z.number().positive().max(1_000_000);
const preco = z.number().min(0).max(10_000_000);

export const fornecedorSchema = z.object({
  nome: z.string().trim().min(2).max(160),
  cnpj: z.string().transform((v) => v.replace(/\D/g, '')).refine(cnpjValido, 'CNPJ inválido').optional(),
  email: z.string().trim().email().max(160).optional(),
  telefone: z.string().trim().max(30).optional(),
});
export const fornecedorAtivoSchema = z.object({ ativo: z.boolean() });

export const pedidoSchema = z.object({
  itens: z.array(z.object({ item_id: z.string().uuid(), quantidade: qtd, preco_unitario: preco.optional() })).min(1).max(100)
    .refine((xs) => new Set(xs.map((x) => x.item_id)).size === xs.length, 'item repetido no pedido'),
  fornecedor_id: z.string().uuid().optional(),
  urgente: z.boolean().default(false),
  observacao: z.string().trim().max(500).optional(),
});
export const aprovarSchema = z.object({
  fornecedor_id: z.string().uuid().optional(),
  precos: z.array(z.object({ item_id: z.string().uuid(), preco_unitario: preco })).max(100).default([]),
});
export const enviarSchema = z.object({ previsao_entrega: dia.optional() });
export const receberSchema = z.object({
  nota_fiscal: z.string().trim().min(1).max(60),
  itens: z.array(z.object({ item_id: z.string().uuid(), quantidade: qtd, lote: z.string().trim().max(60).optional(), validade: dia.optional() }))
    .min(1).max(100),
});
export const cancelarPedidoSchema = z.object({ motivo: z.string().trim().min(3).max(300) });
export const listaPedidosSchema = z.object({ situacao: z.enum(['abertos', 'recebidos', 'cancelados', 'todos']).default('abertos') });

const ABERTOS = ['solicitado', 'aprovado', 'enviado', 'recebido_parcial'];
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

// ------------------------------------------------------------------ fornecedores
export async function listarFornecedores(db: Db) {
  const { rows } = await db.query(
    `SELECT s.id, s.name AS nome, s.cnpj, s.email, s.phone AS telefone, s.active AS ativo,
            (SELECT count(*)::int FROM purchase_orders o WHERE o.supplier_id = s.id AND o.status IN ('aprovado','enviado','recebido_parcial')) AS pedidos_abertos
       FROM suppliers s ORDER BY s.active DESC, s.name`);
  return { fornecedores: rows };
}

export async function criarFornecedor(db: Db, ctx: Ctx, b: z.infer<typeof fornecedorSchema>) {
  if (b.cnpj && (await db.query(`SELECT 1 FROM suppliers WHERE cnpj = $1`, [b.cnpj])).rowCount) {
    throw new AppError(409, 'CNPJ_DUPLICADO', 'Já existe fornecedor com esse CNPJ');
  }
  const { rows: [s] } = await db.query(
    `INSERT INTO suppliers (tenant_id, name, cnpj, email, phone) VALUES ($1,$2,$3,$4,$5) RETURNING id, name AS nome, cnpj, email, phone AS telefone, active AS ativo`,
    [ctx.tenantId, b.nome, b.cnpj ?? null, b.email ?? null, b.telefone ?? null]);
  await audit(db, ctx, { entity: 'supplier', entityId: s.id, action: 'criacao', diff: b });
  return s;
}

export async function ativarFornecedor(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fornecedorAtivoSchema>) {
  const { rows: [s] } = await db.query(`UPDATE suppliers SET active = $2 WHERE id = $1 RETURNING id, name AS nome, active AS ativo`, [id, b.ativo]);
  if (!s) throw notFound('Fornecedor');
  await audit(db, ctx, { entity: 'supplier', entityId: id, action: b.ativo ? 'reativacao' : 'desativacao' });
  return s;
}

// ------------------------------------------------------------------ sugestão de compra
/** Itens com disponível abaixo do mínimo; sugere repor até o dobro do mínimo, descontando o que já está pedido. */
export async function sugestaoCompra(db: Db) {
  const { rows } = await db.query(
    `SELECT i.id, i.code AS codigo, i.name AS nome, i.category AS categoria, i.unit AS unidade, i.min_stock AS minimo,
            i.quantity_on_hand - i.quantity_reserved AS disponivel,
            coalesce((SELECT sum(pi.quantity - pi.received_quantity) FROM purchase_order_items pi JOIN purchase_orders o ON o.id = pi.order_id
                       WHERE pi.inventory_item_id = i.id AND o.status IN ('solicitado','aprovado','enviado','recebido_parcial')), 0) AS a_receber
       FROM inventory_items i
      WHERE i.active AND i.min_stock > 0 AND i.quantity_on_hand - i.quantity_reserved < i.min_stock
      ORDER BY (i.quantity_on_hand - i.quantity_reserved) / nullif(i.min_stock, 0), i.name`);
  return {
    criterio: 'disponível abaixo do mínimo; sugere repor até 2× o mínimo, descontando o que já está pedido',
    itens: rows.map((r: any) => {
      const [disp, min, rec] = [Number(r.disponivel), Number(r.minimo), Number(r.a_receber)];
      return { item_id: r.id, codigo: r.codigo, nome: r.nome, categoria: r.categoria, unidade: r.unidade, disponivel: disp, minimo: min,
               a_receber: rec, sugerido: Math.max(0, Math.ceil(2 * min - disp - rec)) };
    }),
  };
}

// ------------------------------------------------------------------ pedidos
async function itensDosPedidos(db: Db, orderIds: string[]) {
  if (!orderIds.length) return [];
  return (await db.query(
    `SELECT pi.order_id, pi.inventory_item_id AS item_id, i.code AS codigo, i.name AS nome, i.unit AS unidade, pi.quantity, pi.unit_price, pi.received_quantity
       FROM purchase_order_items pi JOIN inventory_items i ON i.id = pi.inventory_item_id WHERE pi.order_id = ANY($1::uuid[]) ORDER BY i.name`, [orderIds])).rows;
}
const itensDoPedido = async (db: Db, orderId: string) => (await itensDosPedidos(db, [orderId])).map(({ order_id: _o, ...i }: any) => i);

function visao(o: any, itens: any[], ctx: Ctx) {
  const its = itens.map((i) => ({ item_id: i.item_id, codigo: i.codigo, nome: i.nome, unidade: i.unidade, quantidade: Number(i.quantity),
    preco_unitario: n(i.unit_price), recebido: Number(i.received_quantity),
    subtotal: i.unit_price === null ? null : Math.round(Number(i.quantity) * Number(i.unit_price) * 100) / 100 }));
  const total = its.every((i) => i.subtotal !== null) ? Math.round(its.reduce((s, i) => s + i.subtotal!, 0) * 100) / 100 : null;
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  const previsao = o.expected_on ? new Date(o.expected_on).toISOString().slice(0, 10) : null;
  return {
    id: o.id, codigo: o.code, situacao: o.status, urgente: o.urgent, observacao: o.notes,
    fornecedor: o.supplier_id ? { id: o.supplier_id, nome: o.fornecedor } : null,
    itens: its, total, atrasado: ['enviado', 'recebido_parcial'].includes(o.status) && !!previsao && previsao < hoje,
    solicitado_por: o.requested_by, solicitado_em: fmtLocal(o.created_at, ctx.timezone),
    aprovado_por: o.approved_by, aprovado_em: o.approved_at ? fmtLocal(o.approved_at, ctx.timezone) : null,
    enviado_em: o.sent_at ? fmtLocal(o.sent_at, ctx.timezone) : null, previsao_entrega: previsao,
    encerrado_em: o.closed_at ? fmtLocal(o.closed_at, ctx.timezone) : null, motivo_cancelamento: o.cancel_reason,
  };
}

const SELECT = `SELECT o.*, s.name AS fornecedor FROM purchase_orders o LEFT JOIN suppliers s ON s.id = o.supplier_id`;

async function carregar(db: Db, id: string, lock = false) {
  const { rows: [o] } = await db.query(`${SELECT} WHERE o.id = $1${lock ? ' FOR UPDATE OF o' : ''}`, [id]);
  if (!o) throw notFound('Pedido de compra');
  return o;
}

export async function obterPedido(db: Db, ctx: Ctx, id: string) {
  const o = await carregar(db, id);
  return visao(o, await itensDoPedido(db, id), ctx);
}

export async function listarPedidos(db: Db, ctx: Ctx, q: z.infer<typeof listaPedidosSchema>) {
  const filtro = { abertos: `o.status IN ('solicitado','aprovado','enviado','recebido_parcial')`, recebidos: `o.status = 'recebido'`,
                   cancelados: `o.status = 'cancelado'`, todos: 'true' }[q.situacao];
  const { rows } = await db.query(`${SELECT} WHERE ${filtro}
     ORDER BY CASE o.status WHEN 'solicitado' THEN 0 WHEN 'aprovado' THEN 1 WHEN 'recebido_parcial' THEN 2 WHEN 'enviado' THEN 3 ELSE 4 END,
              o.urgent DESC, o.created_at DESC LIMIT 200`);
  const itens = await itensDosPedidos(db, rows.map((o: any) => o.id));
  const pedidos = rows.map((o: any) => visao(o, itens.filter((i: any) => i.order_id === o.id).map(({ order_id: _o, ...i }: any) => i), ctx));
  return { pedidos };
}

async function fornecedorAtivo(db: Db, id: string) {
  const s = (await db.query(`SELECT active FROM suppliers WHERE id = $1`, [id])).rows[0];
  if (!s) throw notFound('Fornecedor');
  if (!s.active) throw new AppError(422, 'FORNECEDOR_INATIVO', 'Fornecedor inativo');
}

export async function criarPedido(db: Db, ctx: Ctx, b: z.infer<typeof pedidoSchema>) {
  const ids = b.itens.map((i) => i.item_id);
  const ok = (await db.query(`SELECT id FROM inventory_items WHERE id = ANY($1) AND active`, [ids])).rows.map((r: any) => r.id);
  const falta = ids.find((i) => !ok.includes(i));
  if (falta) throw new AppError(404, 'ITEM_NAO_ENCONTRADO', `Item de estoque ${falta} não encontrado ou inativo`);
  if (b.fornecedor_id) await fornecedorAtivo(db, b.fornecedor_id);
  const ano = (await db.query(`SELECT to_char(now() AT TIME ZONE $1, 'YYYY') AS y`, [ctx.timezone])).rows[0].y;
  const { rows: [c] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `pc_${ano}`]);
  const codigo = `PC-${ano}-${String(c.value).padStart(6, '0')}`;
  const { rows: [o] } = await db.query(
    `INSERT INTO purchase_orders (tenant_id, code, supplier_id, urgent, notes, requested_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, codigo, b.fornecedor_id ?? null, b.urgente, b.observacao ?? null, ator(ctx)]);
  for (const i of b.itens) {
    await db.query(`INSERT INTO purchase_order_items (tenant_id, order_id, inventory_item_id, quantity, unit_price) VALUES ($1,$2,$3,$4,$5)`,
                   [ctx.tenantId, o.id, i.item_id, i.quantidade, i.preco_unitario ?? null]);
  }
  await audit(db, ctx, { entity: 'purchase_order', entityId: o.id, action: 'solicitacao', newStatus: 'solicitado',
                         diff: { codigo, itens: b.itens.length, urgente: b.urgente } });
  return obterPedido(db, ctx, o.id);
}

export async function aprovarPedido(db: Db, ctx: Ctx, id: string, b: z.infer<typeof aprovarSchema>) {
  const o = await carregar(db, id, true);
  if (o.status !== 'solicitado') throw new AppError(409, 'PEDIDO_NAO_SOLICITADO', `O pedido está ${o.status}`);
  const fornecedor = b.fornecedor_id ?? o.supplier_id;
  if (!fornecedor) throw new AppError(422, 'SEM_FORNECEDOR', 'Escolha o fornecedor para aprovar');
  await fornecedorAtivo(db, fornecedor);
  for (const p of b.precos) {
    const r = await db.query(`UPDATE purchase_order_items SET unit_price = $3 WHERE order_id = $1 AND inventory_item_id = $2`, [id, p.item_id, p.preco_unitario]);
    if (!r.rowCount) throw new AppError(422, 'ITEM_FORA_DO_PEDIDO', 'Preço informado para item que não está no pedido');
  }
  const semPreco = (await db.query(`SELECT count(*)::int AS n FROM purchase_order_items WHERE order_id = $1 AND unit_price IS NULL`, [id])).rows[0].n;
  if (semPreco) throw new AppError(422, 'ITEM_SEM_PRECO', `${semPreco} item(ns) sem preço: informe o preço da cotação para aprovar`);
  await db.query(`UPDATE purchase_orders SET status = 'aprovado', supplier_id = $2, approved_by = $3, approved_at = now() WHERE id = $1`, [id, fornecedor, ator(ctx)]);
  const v = await obterPedido(db, ctx, id);
  await audit(db, ctx, { entity: 'purchase_order', entityId: id, action: 'aprovacao', oldStatus: 'solicitado', newStatus: 'aprovado',
                         diff: { fornecedor: v.fornecedor?.nome, total: v.total } });
  return v;
}

export async function enviarPedido(db: Db, ctx: Ctx, id: string, b: z.infer<typeof enviarSchema>) {
  const o = await carregar(db, id, true);
  if (o.status !== 'aprovado') throw new AppError(409, 'PEDIDO_NAO_APROVADO', o.status === 'solicitado' ? 'O pedido ainda não foi aprovado' : `O pedido está ${o.status}`);
  await db.query(`UPDATE purchase_orders SET status = 'enviado', sent_at = now(), expected_on = $2 WHERE id = $1`, [id, b.previsao_entrega ?? null]);
  await audit(db, ctx, { entity: 'purchase_order', entityId: id, action: 'envio', oldStatus: 'aprovado', newStatus: 'enviado', diff: b });
  return obterPedido(db, ctx, id);
}

export async function receberPedido(db: Db, ctx: Ctx, id: string, b: z.infer<typeof receberSchema>) {
  const o = await carregar(db, id, true);
  if (!['enviado', 'recebido_parcial'].includes(o.status)) {
    throw new AppError(409, 'PEDIDO_NAO_ENVIADO', o.status === 'recebido' ? 'O pedido já foi recebido' : `O pedido está ${o.status}: só se recebe pedido enviado`);
  }
  const itens = await itensDoPedido(db, id);
  for (const r of b.itens) {
    const it = itens.find((i: any) => i.item_id === r.item_id);
    if (!it) throw new AppError(422, 'ITEM_FORA_DO_PEDIDO', 'Item recebido que não está no pedido');
    const saldo = Number(it.quantity) - Number(it.received_quantity);
    if (r.quantidade > saldo + 1e-9) {
      throw new AppError(422, 'QUANTIDADE_ACIMA_DO_PEDIDO', `${it.nome}: faltam receber ${saldo} ${it.unidade}, chegou ${r.quantidade}`);
    }
    await db.query(`UPDATE purchase_order_items SET received_quantity = received_quantity + $3 WHERE order_id = $1 AND inventory_item_id = $2`,
                   [id, r.item_id, r.quantidade]);
    await db.query(`UPDATE inventory_items SET quantity_on_hand = quantity_on_hand + $2, lot = coalesce($3, lot), expires_at = coalesce($4::date, expires_at) WHERE id = $1`,
                   [r.item_id, r.quantidade, r.lote ?? null, r.validade ?? null]);
    await db.query(`INSERT INTO inventory_movements (tenant_id, inventory_item_id, type, quantity, actor, note) VALUES ($1,$2,'entrada',$3,$4,$5)`,
                   [ctx.tenantId, r.item_id, r.quantidade, ctx.actorName, `${o.code} · NF ${b.nota_fiscal}${r.lote ? ` · lote ${r.lote}` : ''}`]);
  }
  const { rows: [p] } = await db.query(`SELECT bool_and(received_quantity >= quantity) AS completo FROM purchase_order_items WHERE order_id = $1`, [id]);
  const novo = p.completo ? 'recebido' : 'recebido_parcial';
  await db.query(`UPDATE purchase_orders SET status = $2, closed_at = CASE WHEN $2 = 'recebido' THEN now() END WHERE id = $1`, [id, novo]);
  await audit(db, ctx, { entity: 'purchase_order', entityId: id, action: 'recebimento', oldStatus: o.status, newStatus: novo,
                         diff: { nota_fiscal: b.nota_fiscal, itens: b.itens } });
  return obterPedido(db, ctx, id);
}

export async function cancelarPedido(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarPedidoSchema>) {
  const o = await carregar(db, id, true);
  if (!ABERTOS.includes(o.status)) throw new AppError(409, 'PEDIDO_ENCERRADO', `O pedido já está ${o.status}`);
  // a farmácia só cancela o que ainda não foi aprovado; depois disso é decisão do admin
  if (o.status !== 'solicitado' && ctx.role !== 'admin') throw new AppError(403, 'SEM_PERMISSAO', 'Pedido aprovado só o admin cancela');
  // recebido parcial: o que já chegou fica no estoque; o restante deixa de ser esperado (a sugestão ignora cancelados)
  await db.query(`UPDATE purchase_orders SET status = 'cancelado', cancel_reason = $2, closed_at = now() WHERE id = $1`, [id, b.motivo]);
  await audit(db, ctx, { entity: 'purchase_order', entityId: id, action: 'cancelamento', oldStatus: o.status, newStatus: 'cancelado', reason: b.motivo });
  return obterPedido(db, ctx, id);
}
