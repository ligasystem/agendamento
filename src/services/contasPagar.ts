/**
 * Contas a pagar: títulos gerados do pedido de compra encerrado (recebido, ou cancelado com parte recebida) (à vista ou parcelado, pelo valor efetivamente recebido)
 * e despesas avulsas (luz, serviços, impostos…). Pagamento com data, valor (juros/desconto), forma e comprovante.
 * Cancelar é do admin. O painel mostra vencido, vencendo em 7 dias, em aberto e pago no período.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const valor = z.number().positive().max(100_000_000).multipleOf(0.01);
export const CATEGORIAS = ['materiais', 'medicamentos', 'servicos', 'utilidades', 'impostos', 'pessoal', 'outros'] as const;

const pct = z.number().positive().max(30).multipleOf(0.01);
export const retencoesSchema = z.object({ irrf: pct.optional(), csrf: pct.optional(), inss: pct.optional(), iss: pct.optional() });
export type Tributo = keyof z.infer<typeof retencoesSchema>;
/** IRRF e CSRF de até R$ 10 não são retidos (Lei 9.430/96, art. 67; Lei 10.833/03, art. 31, § 3º). */
export const DISPENSA_ATE = 10;

export const tituloSchema = z.object({
  descricao: z.string().trim().min(3).max(200),
  categoria: z.enum(CATEGORIAS),
  fornecedor_id: z.string().uuid().optional(),
  documento: z.string().trim().max(60).optional(),
  valor,
  vencimento: dia,
  parcelas: z.number().int().min(1).max(24).default(1),         // valor = total; parcelas mensais a partir do vencimento
  emissao: dia.optional(),                                         // emissão da nota (competência do INSS e do ISS retidos)
  retencoes: retencoesSchema.optional(),                           // % sobre o valor (bruto); o título sai pelo líquido (ADR-081)
});
export const doPedidoSchema = z.object({
  parcelas: z.number().int().min(1).max(24).default(1),
  primeiro_vencimento: dia,
  documento: z.string().trim().max(60).optional(),
});
export const pagarSchema = z.object({
  data_pagamento: dia,
  valor_pago: valor.optional(),                                    // padrão: o valor do título
  forma: z.enum(['pix', 'boleto', 'transferencia', 'cartao', 'dinheiro']),
  comprovante: z.string().trim().max(120).optional(),
});
export const cancelarTituloSchema = z.object({ motivo: z.string().trim().min(3).max(300) });
export const listaTitulosSchema = z.object({
  situacao: z.enum(['abertos', 'vencidos', 'proximos', 'pagos', 'cancelados', 'todos']).default('abertos'),
  de: dia.optional(), ate: dia.optional(),                         // período: vencimento (abertos) ou pagamento (pagos)
});

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeLocal = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const somaMeses = (d: string, n: number) => {
  const [y, m, dd] = d.split('-').map(Number);
  const alvo = new Date(Date.UTC(y, m - 1 + n, 1));
  const ultimo = new Date(Date.UTC(alvo.getUTCFullYear(), alvo.getUTCMonth() + 1, 0)).getUTCDate();
  alvo.setUTCDate(Math.min(dd, ultimo));                         // 31/01 + 1 mês = 28/02
  return alvo.toISOString().slice(0, 10);
};
/** Divide um total em n parcelas em centavos; a diferença de arredondamento vai na 1ª. */
export function parcelar(total: number, n: number) {
  const cents = Math.round(total * 100), base = Math.floor(cents / n);
  return Array.from({ length: n }, (_, i) => (base + (i === 0 ? cents - base * n : 0)) / 100);
}

const SELECT = `
  SELECT t.*, to_char(t.due_date, 'YYYY-MM-DD') AS venc, to_char(t.paid_on, 'YYYY-MM-DD') AS pago_em,
         s.name AS fornecedor, o.code AS pedido, to_char(t.issued_on, 'YYYY-MM-DD') AS emissao_d,
         (SELECT json_agg(json_build_object('tributo', w.tax, 'aliquota', w.rate::float, 'base', w.base::float, 'valor', w.amount::float, 'guia_id', w.guide_id) ORDER BY w.tax)
            FROM payable_withholdings w WHERE w.payable_id = t.id AND w.active) AS retencoes_j
    FROM payables t LEFT JOIN suppliers s ON s.id = t.supplier_id LEFT JOIN purchase_orders o ON o.id = t.purchase_order_id`;

function visao(t: any, hoje: string) {
  const dias = Math.round((Date.parse(t.venc) - Date.parse(hoje)) / 864e5);
  return {
    id: t.id, situacao: t.status, descricao: t.description, categoria: t.category, documento: t.document,
    fornecedor: t.supplier_id ? { id: t.supplier_id, nome: t.fornecedor } : null,
    pedido: t.purchase_order_id ? { id: t.purchase_order_id, codigo: t.pedido } : null,
    parcela: t.installment, parcelas: t.installments, valor: Number(t.amount), vencimento: t.venc,
    vencido: t.status === 'aberto' && dias < 0, dias_para_vencer: t.status === 'aberto' ? dias : null,
    pagamento: t.status === 'pago' ? { data: t.pago_em, valor: Number(t.paid_amount), forma: t.payment_method, comprovante: t.payment_ref, por: t.paid_by } : null,
    motivo_cancelamento: t.cancel_reason, lancado_por: t.created_by,
    bruto: t.gross_amount === null || t.gross_amount === undefined ? null : Number(t.gross_amount), emissao: t.emissao_d ?? null, retencoes: t.retencoes_j ?? [],
    guia_retencao: t.withholding_tax ? { tributo: t.withholding_tax, competencia: t.withholding_competence } : null,
  };
}

export async function listarTitulos(db: Db, ctx: Ctx, q: z.infer<typeof listaTitulosSchema>) {
  const hoje = hojeLocal(ctx);
  const em7 = new Date(Date.parse(hoje) + 7 * 864e5).toISOString().slice(0, 10);
  const inicioMes = `${hoje.slice(0, 8)}01`;
  const [cond, params]: [string, unknown[]] = {
    abertos: [`t.status = 'aberto' AND ($1::date IS NULL OR t.due_date >= $1) AND ($2::date IS NULL OR t.due_date <= $2)`, [q.de ?? null, q.ate ?? null]],
    vencidos: [`t.status = 'aberto' AND t.due_date < $1`, [hoje]],
    proximos: [`t.status = 'aberto' AND t.due_date BETWEEN $1 AND $2`, [hoje, em7]],
    pagos: [`t.status = 'pago' AND t.paid_on BETWEEN $1 AND $2`, [q.de ?? inicioMes, q.ate ?? hoje]],
    cancelados: [`t.status = 'cancelado' AND t.due_date BETWEEN $1 AND $2`, [q.de ?? `${hoje.slice(0, 4)}-01-01`, q.ate ?? '2999-12-31']],
    todos: [`t.due_date BETWEEN $1 AND $2`, [q.de ?? `${hoje.slice(0, 4)}-01-01`, q.ate ?? '2999-12-31']],
  }[q.situacao] as [string, unknown[]];
  const { rows } = await db.query(`${SELECT} WHERE ${cond} ORDER BY t.due_date, t.created_at LIMIT 500`, params);
  const { rows: [r] } = await db.query(
    `SELECT coalesce(sum(amount) FILTER (WHERE status = 'aberto'), 0) AS aberto,
            coalesce(sum(amount) FILTER (WHERE status = 'aberto' AND due_date < $1), 0) AS vencido,
            count(*) FILTER (WHERE status = 'aberto' AND due_date < $1)::int AS qtd_vencidos,
            coalesce(sum(amount) FILTER (WHERE status = 'aberto' AND due_date BETWEEN $1 AND $2), 0) AS proximos_7_dias,
            coalesce(sum(paid_amount) FILTER (WHERE status = 'pago' AND paid_on >= $3), 0) AS pago_no_mes
       FROM payables`, [hoje, em7, inicioMes]);
  const pendentes = (await db.query(
    `SELECT o.id, o.code AS codigo, s.name AS fornecedor, o.status AS situacao,
            round(sum(pi.received_quantity * pi.unit_price), 2) AS valor_recebido
       FROM purchase_orders o JOIN suppliers s ON s.id = o.supplier_id JOIN purchase_order_items pi ON pi.order_id = o.id
      WHERE o.status IN ('recebido','cancelado')
        AND NOT EXISTS (SELECT 1 FROM payables t WHERE t.purchase_order_id = o.id AND t.status <> 'cancelado')
      GROUP BY o.id, s.name HAVING sum(pi.received_quantity * pi.unit_price) > 0 ORDER BY o.created_at`)).rows
    .map((p: any) => ({ ...p, valor_recebido: Number(p.valor_recebido) }));
  return {
    resumo: { em_aberto: Number(r.aberto), vencido: Number(r.vencido), titulos_vencidos: r.qtd_vencidos,
              vence_em_7_dias: Number(r.proximos_7_dias), pago_no_mes: Number(r.pago_no_mes) },
    pedidos_sem_titulo: pendentes,
    fornecedores: (await db.query(`SELECT id, name AS nome FROM suppliers WHERE active ORDER BY name`)).rows,
    titulos: rows.map((t: any) => visao(t, hoje)),
  };
}

async function obter(db: Db, id: string, lock = false) {
  const { rows: [t] } = await db.query(`${SELECT} WHERE t.id = $1${lock ? ' FOR UPDATE OF t' : ''}`, [id]);
  if (!t) throw notFound('Título');
  return t;
}

async function inserirParcelas(db: Db, ctx: Ctx, base: { fornecedor: string | null; pedido: string | null; categoria: string; descricao: string;
  documento: string | null; total: number; vencimento: string; parcelas: number }) {
  const valores = parcelar(base.total, base.parcelas);
  if (valores.some((v) => v <= 0)) throw new AppError(422, 'PARCELA_ZERADA', 'Parcelas demais para esse valor');
  const ids: string[] = [];
  for (let i = 0; i < base.parcelas; i++) {
    const { rows: [t] } = await db.query(
      `INSERT INTO payables (tenant_id, supplier_id, purchase_order_id, category, description, document, installment, installments, amount, due_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [ctx.tenantId, base.fornecedor, base.pedido, base.categoria, base.descricao, base.documento, i + 1, base.parcelas, valores[i],
       somaMeses(base.vencimento, i), ator(ctx)]);
    ids.push(t.id);
  }
  return ids;
}

async function devolver(db: Db, ctx: Ctx, ids: string[]) {
  const { rows } = await db.query(`${SELECT} WHERE t.id = ANY($1) ORDER BY t.installment`, [ids]);
  return { titulos: rows.map((t: any) => visao(t, hojeLocal(ctx))) };
}

/** Retenções da nota: valor por tributo (centavos arredondados), com IRRF e CSRF de até R$ 10 dispensados. */
export function calcularRetencoes(bruto: number, r: z.infer<typeof retencoesSchema> = {}) {
  const retidas: { tributo: Tributo; aliquota: number; base: number; valor: number }[] = [], dispensadas: typeof retidas = [];
  for (const k of ['irrf', 'csrf', 'inss', 'iss'] as Tributo[]) {
    const aliq = r[k];
    if (!aliq) continue;
    const item = { tributo: k, aliquota: aliq, base: bruto, valor: Math.round(bruto * aliq) / 100 };
    if (item.valor <= 0 || ((k === 'irrf' || k === 'csrf') && item.valor <= DISPENSA_ATE)) dispensadas.push(item); else retidas.push(item);
  }
  return { retidas, dispensadas, total: Math.round(retidas.reduce((s, x) => s + x.valor * 100, 0)) / 100 };
}

export async function lancarTitulo(db: Db, ctx: Ctx, b: z.input<typeof tituloSchema>) {
  if (b.fornecedor_id && !(await db.query(`SELECT 1 FROM suppliers WHERE id = $1`, [b.fornecedor_id])).rowCount) throw notFound('Fornecedor');
  const parcelas = b.parcelas ?? 1;
  const ret = calcularRetencoes(b.valor, b.retencoes);
  if (ret.retidas.length && parcelas > 1) throw new AppError(422, 'RETENCAO_PARCELADA', 'Nota com retenção na fonte é lançada em parcela única');
  const liquido = Math.round((b.valor - ret.total) * 100) / 100;
  if (liquido <= 0) throw new AppError(422, 'RETENCAO_MAIOR_QUE_VALOR', 'As retenções não podem consumir o valor da nota');
  const ids = await inserirParcelas(db, ctx, { fornecedor: b.fornecedor_id ?? null, pedido: null, categoria: b.categoria, descricao: b.descricao,
    documento: b.documento ?? null, total: liquido, vencimento: b.vencimento, parcelas });
  const emissao = b.emissao ?? (ret.retidas.length ? hojeLocal(ctx) : null);
  if (emissao || ret.retidas.length)
    await db.query(`UPDATE payables SET issued_on = $2, gross_amount = $3 WHERE id = ANY($1)`, [ids, emissao, ret.retidas.length ? b.valor : null]);
  if (ret.retidas.length)
    await db.query(`INSERT INTO payable_withholdings (tenant_id, payable_id, tax, rate, base, amount)
                    SELECT $1, $2, x.tributo, x.aliquota, x.base, x.valor FROM jsonb_to_recordset($3::jsonb) AS x(tributo text, aliquota numeric, base numeric, valor numeric)`,
                   [ctx.tenantId, ids[0], JSON.stringify(ret.retidas)]);
  await audit(db, ctx, { entity: 'payable', entityId: ids[0], action: 'lancamento', newStatus: 'aberto',
                         diff: { ...b, titulos: ids.length, ...(ret.retidas.length ? { liquido, retido: ret.total } : {}) } });
  return { ...(await devolver(db, ctx, ids)), retencoes_dispensadas: ret.dispensadas };
}

export async function lancarDoPedido(db: Db, ctx: Ctx, orderId: string, b: z.infer<typeof doPedidoSchema>) {
  // trava o pedido (dois lançamentos simultâneos do mesmo pedido) e só então soma o recebido
  const { rows: [o] } = await db.query(`SELECT id, code, status, supplier_id FROM purchase_orders WHERE id = $1 FOR UPDATE`, [orderId]);
  if (!o) throw notFound('Pedido de compra');
  Object.assign(o, (await db.query(
    `SELECT round(sum(pi.received_quantity * pi.unit_price), 2) AS valor,
            bool_or(i.category IN ('quimioterapico','medicamento','radiofarmaco','contraste')) AS tem_medicamento
       FROM purchase_order_items pi JOIN inventory_items i ON i.id = pi.inventory_item_id WHERE pi.order_id = $1`, [orderId])).rows[0]);
  if (!['recebido', 'cancelado'].includes(o.status) || !(Number(o.valor) > 0)) {
    throw new AppError(422, 'PEDIDO_SEM_RECEBIMENTO', o.status === 'recebido_parcial'
      ? `O ${o.code} ainda está recebendo: lance quando chegar tudo (ou cancele o restante)` : `O ${o.code} não tem mercadoria recebida para pagar`);
  }
  if ((await db.query(`SELECT 1 FROM payables WHERE purchase_order_id = $1 AND status <> 'cancelado'`, [orderId])).rowCount) {
    throw new AppError(409, 'PEDIDO_JA_LANCADO', `O ${o.code} já tem títulos lançados`);
  }
  const ids = await inserirParcelas(db, ctx, { fornecedor: o.supplier_id, pedido: o.id, categoria: o.tem_medicamento ? 'medicamentos' : 'materiais',
    descricao: `Pedido ${o.code}`, documento: b.documento ?? null, total: Number(o.valor), vencimento: b.primeiro_vencimento, parcelas: b.parcelas });
  await audit(db, ctx, { entity: 'payable', entityId: ids[0], action: 'lancamento_pedido', newStatus: 'aberto',
                         diff: { pedido: o.code, valor: Number(o.valor), parcelas: b.parcelas } });
  return devolver(db, ctx, ids);
}

export async function pagarTitulo(db: Db, ctx: Ctx, id: string, b: z.infer<typeof pagarSchema>) {
  const t = await obter(db, id, true);
  if (t.status !== 'aberto') throw new AppError(409, 'TITULO_NAO_ABERTO', `O título já está ${t.status}`);
  if (b.data_pagamento > hojeLocal(ctx)) throw new AppError(422, 'DATA_FUTURA', 'Registre o pagamento depois de feito (data futura)');
  const pago = b.valor_pago ?? Number(t.amount);
  await db.query(`UPDATE payables SET status = 'pago', paid_on = $2, paid_amount = $3, payment_method = $4, payment_ref = $5, paid_by = $6 WHERE id = $1`,
                 [id, b.data_pagamento, pago, b.forma, b.comprovante ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'payable', entityId: id, action: 'pagamento', oldStatus: 'aberto', newStatus: 'pago',
                         diff: { valor: Number(t.amount), valor_pago: pago, forma: b.forma, data: b.data_pagamento } });
  return visao(await obter(db, id), hojeLocal(ctx));
}

export async function cancelarTitulo(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarTituloSchema>) {
  const t = await obter(db, id, true);
  if (t.status !== 'aberto') throw new AppError(409, 'TITULO_NAO_ABERTO', `O título já está ${t.status}`);
  if (t.withholding_tax) {
    // guia de retenção cancelada: as retenções voltam a pendentes, para a próxima guia
    await db.query(`UPDATE payable_withholdings SET guide_id = NULL WHERE guide_id = $1`, [id]);
  } else {
    const { rows: emGuia } = await db.query(
      `SELECT g.document FROM payable_withholdings w JOIN payables g ON g.id = w.guide_id WHERE w.payable_id = $1 AND w.active AND g.status <> 'cancelado'`, [id]);
    if (emGuia.length) throw new AppError(409, 'RETENCAO_EM_GUIA', `A retenção desta nota já está na guia ${emGuia.map((g: any) => g.document).join(', ')}: cancele a guia antes`);
    await db.query(`UPDATE payable_withholdings SET active = false WHERE payable_id = $1`, [id]);
  }
  await db.query(`UPDATE payables SET status = 'cancelado', cancel_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await audit(db, ctx, { entity: 'payable', entityId: id, action: 'cancelamento', oldStatus: 'aberto', newStatus: 'cancelado', reason: b.motivo });
  return visao(await obter(db, id), hojeLocal(ctx));
}
