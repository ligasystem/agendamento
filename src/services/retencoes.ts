/**
 * Retenções na fonte de contas a pagar (ADR-081): o que foi retido das notas de serviço e as guias de recolhimento.
 *  - IRRF (DARF 1708) e PIS/COFINS/CSLL (DARF 5952): competência do mês do pagamento ao fornecedor; vencimento no último
 *    dia útil do 2º decêndio do mês seguinte (dia 20, antecipado no fim de semana).
 *  - INSS (11%, cessão de mão de obra): competência da emissão da nota; vencimento dia 20 do mês seguinte (antecipado).
 *  - ISS: competência da emissão; vencimento padrão dia 10 do mês seguinte (o município pode mudar: informe ao gerar).
 *  - A guia é um título de impostos em contas a pagar, um por tributo; cancelada, as retenções voltam a pendentes.
 *    Retenção que chega depois da guia (pagamento com data retroativa) vai numa guia complementar.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { audit } from './audit.js';
import { lancarTitulo, type Tributo } from './contasPagar.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const competencia = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use AAAA-MM');
const r2 = (v: number) => Math.round(v * 100) / 100;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const mmaa = (c: string) => `${c.slice(5)}/${c.slice(0, 4)}`;

export const TRIBUTOS: Record<Tributo, { nome: string; guia: string; codigo: string | null; fato: 'pagamento' | 'emissao'; dia: number }> = {
  irrf: { nome: 'IRRF', guia: 'DARF', codigo: '1708', fato: 'pagamento', dia: 20 },
  csrf: { nome: 'PIS/COFINS/CSLL', guia: 'DARF', codigo: '5952', fato: 'pagamento', dia: 20 },
  inss: { nome: 'INSS retido', guia: 'DCTFWeb', codigo: null, fato: 'emissao', dia: 20 },
  iss: { nome: 'ISS retido', guia: 'Guia municipal', codigo: null, fato: 'emissao', dia: 10 },
};
const ORDEM: Tributo[] = ['irrf', 'csrf', 'inss', 'iss'];

export const listaRetencoesSchema = z.object({ competencia });
export const gerarGuiasSchema = z.object({
  competencia,
  tributos: z.array(z.enum(['irrf', 'csrf', 'inss', 'iss'])).min(1).optional(),
  vencimentos: z.object({ irrf: dia.optional(), csrf: dia.optional(), inss: dia.optional(), iss: dia.optional() }).default({}),
});

/** Dia `d` do mês seguinte à competência, antecipado para sexta se cair no fim de semana (feriados não são considerados). */
export function vencimentoPadrao(comp: string, d: number) {
  const [a, m] = comp.split('-').map(Number);
  const dt = new Date(Date.UTC(a, m, d));
  while ([0, 6].includes(dt.getUTCDay())) dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}

// competência da retenção: mês do pagamento (IRRF, CSRF; só título pago) ou da emissão (INSS, ISS)
const COMP_SQL = `CASE WHEN w.tax IN ('irrf','csrf') THEN CASE WHEN t.status = 'pago' THEN to_char(t.paid_on, 'YYYY-MM') END
                       ELSE to_char(coalesce(t.issued_on, t.created_at::date), 'YYYY-MM') END`;
const ITENS_SQL = `
  SELECT w.id, w.tax, w.rate::float AS aliquota, w.base::float AS base, w.amount::float AS valor, w.guide_id,
         t.id AS titulo_id, t.description, t.document, t.status AS titulo_status, to_char(t.issued_on, 'YYYY-MM-DD') AS emissao,
         to_char(t.paid_on, 'YYYY-MM-DD') AS pago_em, s.name AS fornecedor, s.cnpj,
         g.document AS guia_documento, g.status AS guia_status, to_char(g.due_date, 'YYYY-MM-DD') AS guia_vencimento, ${COMP_SQL} AS comp
    FROM payable_withholdings w JOIN payables t ON t.id = w.payable_id LEFT JOIN suppliers s ON s.id = t.supplier_id
    LEFT JOIN payables g ON g.id = w.guide_id
   WHERE w.active`;

const visaoItem = (i: any) => ({
  id: i.id, tributo: i.tax, aliquota: i.aliquota, base: i.base, valor: i.valor,
  titulo: { id: i.titulo_id, descricao: i.description, documento: i.document, situacao: i.titulo_status, emissao: i.emissao, pago_em: i.pago_em },
  fornecedor: i.fornecedor, cnpj: i.cnpj,
  guia: i.guide_id ? { id: i.guide_id, documento: i.guia_documento, situacao: i.guia_status, vencimento: i.guia_vencimento } : null,
});

export async function listarRetencoes(db: Db, ctx: Ctx, q: z.infer<typeof listaRetencoesSchema>) {
  const { rows } = await db.query(`${ITENS_SQL} AND ${COMP_SQL} = $1 ORDER BY w.tax, t.paid_on NULLS LAST, t.issued_on, t.created_at`, [q.competencia]);
  // IRRF e CSRF de notas ainda não pagas: entram na competência do pagamento
  const { rows: [ag] } = await db.query(
    `SELECT count(*)::int AS n, coalesce(sum(w.amount), 0)::float AS v FROM payable_withholdings w JOIN payables t ON t.id = w.payable_id
      WHERE w.active AND w.tax IN ('irrf','csrf') AND t.status = 'aberto'`);
  const { rows: guias } = await db.query(
    `SELECT g.id, g.withholding_tax AS tax, g.document AS documento, g.description AS descricao, g.amount::float AS valor, g.status AS situacao, to_char(g.due_date, 'YYYY-MM-DD') AS vencimento,
            to_char(g.paid_on, 'YYYY-MM-DD') AS pago_em
       FROM payables g WHERE g.withholding_tax IS NOT NULL AND g.withholding_competence = $1 ORDER BY g.created_at`, [q.competencia]);
  const itens = rows.map(visaoItem);
  const tributos = ORDEM.map((k) => {
    const its = itens.filter((i) => i.tributo === k);
    const pend = its.filter((i) => !i.guia || i.guia.situacao === 'cancelado');
    return { tributo: k, ...TRIBUTOS[k], retido: r2(its.reduce((s, i) => s + i.valor, 0)), notas: its.length,
             pendente: r2(pend.reduce((s, i) => s + i.valor, 0)), notas_pendentes: pend.length,
             vencimento_padrao: vencimentoPadrao(q.competencia, TRIBUTOS[k].dia),
             guias: guias.filter((g: any) => g.tax === k).map(({ tax, ...g }: any) => g) };
  });
  return { competencia: q.competencia, tributos, total_retido: r2(tributos.reduce((s, t) => s + t.retido, 0)),
           total_pendente: r2(tributos.reduce((s, t) => s + t.pendente, 0)),
           aguardando_pagamento: { notas: ag.n, valor: ag.v }, itens };
}

export async function gerarGuias(db: Db, ctx: Ctx, b: z.infer<typeof gerarGuiasSchema>) {
  if (b.competencia > hojeDe(ctx).slice(0, 7)) throw new AppError(422, 'COMPETENCIA_FUTURA', 'Só se gera guia de competência já iniciada');
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('guias_retencao:' || $1))`, [ctx.tenantId]);
  const quais = b.tributos ?? ORDEM;
  const { rows } = await db.query(
    `${ITENS_SQL} AND w.tax = ANY($2) AND ${COMP_SQL} = $1 AND (w.guide_id IS NULL OR g.status = 'cancelado') FOR UPDATE OF w`, [b.competencia, quais]);
  const guias: any[] = [];
  for (const k of ORDEM.filter((x) => quais.includes(x))) {
    const its = rows.filter((i: any) => i.tax === k);
    if (!its.length) continue;
    const total = r2(its.reduce((s: number, i: any) => s + i.valor, 0));
    const tr = TRIBUTOS[k];
    const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM payables WHERE withholding_tax = $1 AND withholding_competence = $2 AND status <> 'cancelado'`, [k, b.competencia]);
    const doc = `RET-${k.toUpperCase()}-${b.competencia}${n ? `-C${n}` : ''}`;
    const venc = b.vencimentos[k] ?? vencimentoPadrao(b.competencia, tr.dia);
    const t = await lancarTitulo(db, ctx, { descricao: `${tr.guia}${tr.codigo ? ` ${tr.codigo}` : ''} · ${tr.nome} ${mmaa(b.competencia)}${n ? ' (complementar)' : ''}`,
                                            categoria: 'impostos', documento: doc, valor: total, vencimento: venc, parcelas: 1 });
    const id = t.titulos[0].id;
    await db.query(`UPDATE payables SET withholding_tax = $2, withholding_competence = $3 WHERE id = $1`, [id, k, b.competencia]);
    await db.query(`UPDATE payable_withholdings SET guide_id = $2 WHERE id = ANY($1)`, [its.map((i: any) => i.id), id]);
    await audit(db, ctx, { entity: 'payable', entityId: id, action: 'guia_retencao', newStatus: 'aberto',
                           diff: { tributo: k, competencia: b.competencia, notas: its.length, total: total.toFixed(2), vencimento: venc } });
    guias.push({ id, tributo: k, documento: doc, descricao: t.titulos[0].descricao, valor: total, vencimento: venc, notas: its.length, complementar: n > 0 });
  }
  return { competencia: b.competencia, guias, total: r2(guias.reduce((s, g) => s + g.valor, 0)) };
}
