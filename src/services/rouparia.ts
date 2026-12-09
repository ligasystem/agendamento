/**
 * Rouparia: enxoval, distribuição por setor e lavanderia (ADR-044).
 *  - peças do enxoval com peso unitário; setores com cota (par) por peça (admin);
 *  - saldo por local = soma dos movimentos (só inclusão): fornecedor → central (entrada, admin) → setor (distribuição)
 *    → suja (coleta) → lavanderia (remessa LAV com kg) → central (retorno) | suja (relave) | baixa (condenada);
 *  - nenhum local fica negativo: movimentos sob trava do tenant e conferência de saldo;
 *  - distribuição sugerida = cota − saldo do setor, limitada ao saldo da central;
 *  - remessa encerrada pelo admin com as peças que não voltaram baixadas como extravio na lavanderia;
 *  - baixa com motivo (dano, perda, evasão, condenada, outros) a partir da central ou de um setor;
 *  - painel: saldos por local, enxoval × cota (giro), setores abaixo da cota, remessas abertas e em atraso, kg do mês,
 *    baixas do mês e índice de perda.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

export const PRAZO_LAVANDERIA_DIAS = 2;
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const r2 = (v: number) => Math.round(v * 100) / 100;
const CATEGORIAS = ['cama', 'banho', 'vestuario', 'cirurgico', 'outros'] as const;
const MOTIVOS = ['dano', 'perda', 'evasao', 'condenada', 'outros'] as const;
const qtd = z.number().int().positive().max(100000);
const kg = z.number().finite().positive().max(100000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'no máximo 2 casas decimais');
const linhas = z.array(z.object({ item_id: z.string().uuid(), quantidade: qtd })).min(1).max(100)
  .refine((l) => new Set(l.map((x) => x.item_id)).size === l.length, 'peça repetida');

export const itemSchema = z.object({ nome: z.string().trim().min(2).max(80), categoria: z.enum(CATEGORIAS), peso_kg: z.number().positive().max(50) });
export const setorSchema = z.object({ nome: z.string().trim().min(2).max(60) });
export const cotaSchema = z.object({ setor_id: z.string().uuid(), item_id: z.string().uuid(), cota: z.number().int().min(0).max(100000) });
export const entradaSchema = z.object({ item_id: z.string().uuid(), quantidade: qtd, nota: z.string().trim().min(3).max(200) });
export const distribuicaoSchema = z.object({ setor_id: z.string().uuid(), itens: linhas });
export const coletaSchema = distribuicaoSchema;
export const remessaSchema = z.object({ lavanderia: z.string().trim().min(2).max(80), kg, itens: linhas.optional() });
export const retornoSchema = z.object({
  kg: kg.optional(),
  itens: z.array(z.object({ item_id: z.string().uuid(), limpas: z.number().int().min(0).max(100000).default(0),
    relave: z.number().int().min(0).max(100000).default(0), condenadas: z.number().int().min(0).max(100000).default(0) }))
    .min(1).max(100).refine((l) => l.every((x) => x.limpas + x.relave + x.condenadas > 0), 'informe ao menos uma peça por linha')
    .refine((l) => new Set(l.map((x) => x.item_id)).size === l.length, 'peça repetida'),
});
export const encerrarSchema = z.object({ motivo: z.string().trim().min(10).max(500) });
export const baixaSchema = z.object({ item_id: z.string().uuid(), quantidade: qtd, local: z.enum(['central', 'setor']), setor_id: z.string().uuid().optional(),
  motivo: z.enum(MOTIVOS), nota: z.string().trim().min(5).max(300) })
  .refine((b) => (b.local === 'setor') === !!b.setor_id, { message: 'informe o setor (só na baixa do setor)', path: ['setor_id'] });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}
const trava = (db: Db, ctx: Ctx) => db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`rouparia:${ctx.tenantId}`]);

/** Saldo por peça em um local (setor exige o id). */
async function saldo(db: Db, loc: string, itemId: string, sectorId: string | null = null) {
  const { rows: [s] } = await db.query(
    `SELECT coalesce(sum(CASE WHEN to_loc = $1 THEN qty ELSE 0 END) - sum(CASE WHEN from_loc = $1 THEN qty ELSE 0 END), 0)::int AS n
       FROM linen_movements WHERE item_id = $2 AND (to_loc = $1 OR from_loc = $1) AND ($3::uuid IS NULL OR sector_id = $3)`, [loc, itemId, sectorId]);
  return s.n as number;
}
async function itemAtivo(db: Db, id: string) {
  const { rows: [i] } = await db.query(`SELECT * FROM linen_items WHERE id = $1`, [id]);
  if (!i) throw notFound('Peça');
  return i;
}
async function setorAtivo(db: Db, id: string) {
  const { rows: [s] } = await db.query(`SELECT * FROM linen_sectors WHERE id = $1`, [id]);
  if (!s) throw notFound('Setor');
  if (!s.active) throw new AppError(422, 'SETOR_INATIVO', 'Setor desativado');
  return s;
}
async function mover(db: Db, ctx: Ctx, m: { kind: string; item: string; qty: number; from: string; to: string; sector?: string | null; batch?: string | null; reason?: string | null; note?: string | null }) {
  await db.query(
    `INSERT INTO linen_movements (tenant_id, kind, item_id, qty, from_loc, to_loc, sector_id, batch_id, reason, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [ctx.tenantId, m.kind, m.item, m.qty, m.from, m.to, m.sector ?? null, m.batch ?? null, m.reason ?? null, m.note ?? null, ator(ctx)]);
}
async function exigeSaldo(db: Db, loc: string, itemId: string, qty: number, sectorId: string | null = null) {
  const s = await saldo(db, loc, itemId, sectorId);
  if (qty > s) {
    const i = await itemAtivo(db, itemId);
    const nome = { central: 'na rouparia central', setor: 'no setor', suja: 'na roupa suja' }[loc] ?? `em ${loc}`;
    throw new AppError(422, 'SALDO_INSUFICIENTE', `${i.name}: só há ${s} peça(s) ${nome}`);
  }
}

// ---------------------------------------------------------------- cadastro
export async function cadastro(db: Db) {
  const { rows: itens } = await db.query(`SELECT * FROM linen_items ORDER BY active DESC, category, name`);
  const { rows: setores } = await db.query(`SELECT * FROM linen_sectors ORDER BY active DESC, name`);
  const { rows: cotas } = await db.query(`SELECT sector_id, item_id, par FROM linen_pars WHERE par > 0`);
  return {
    itens: itens.map((i: any) => ({ id: i.id, nome: i.name, categoria: i.category, peso_kg: Number(i.unit_weight_kg), ativo: i.active })),
    setores: setores.map((s: any) => ({ id: s.id, nome: s.name, ativo: s.active,
      cotas: cotas.filter((c: any) => c.sector_id === s.id).map((c: any) => ({ item_id: c.item_id, cota: c.par })) })),
  };
}
export async function criarItem(db: Db, ctx: Ctx, b: z.infer<typeof itemSchema>) {
  const { rows: [i] } = await db.query(
    `INSERT INTO linen_items (tenant_id, name, category, unit_weight_kg, created_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`,
    [ctx.tenantId, b.nome, b.categoria, b.peso_kg, ator(ctx)]);
  if (!i) throw new AppError(409, 'PECA_JA_EXISTE', 'Já existe uma peça com esse nome');
  await audit(db, ctx, { entity: 'linen_item', entityId: i.id, action: 'inclusao', diff: b });
  return cadastro(db);
}
export async function criarSetor(db: Db, ctx: Ctx, b: z.infer<typeof setorSchema>) {
  const { rows: [s] } = await db.query(
    `INSERT INTO linen_sectors (tenant_id, name, created_by) VALUES ($1,$2,$3) ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`, [ctx.tenantId, b.nome, ator(ctx)]);
  if (!s) throw new AppError(409, 'SETOR_JA_EXISTE', 'Já existe um setor com esse nome');
  await audit(db, ctx, { entity: 'linen_sector', entityId: s.id, action: 'inclusao', diff: b });
  return cadastro(db);
}
export async function definirCota(db: Db, ctx: Ctx, b: z.infer<typeof cotaSchema>) {
  await setorAtivo(db, b.setor_id); await itemAtivo(db, b.item_id);
  const { rows: [c] } = await db.query(
    `INSERT INTO linen_pars (tenant_id, sector_id, item_id, par, updated_by) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, sector_id, item_id) DO UPDATE SET par = EXCLUDED.par, updated_by = EXCLUDED.updated_by RETURNING id`,
    [ctx.tenantId, b.setor_id, b.item_id, b.cota, ator(ctx)]);
  await audit(db, ctx, { entity: 'linen_par', entityId: c.id, action: 'cota', diff: b });
  return cadastro(db);
}

// ---------------------------------------------------------------- movimentos
export async function entrada(db: Db, ctx: Ctx, b: z.infer<typeof entradaSchema>) {
  const i = await itemAtivo(db, b.item_id);
  if (!i.active) throw new AppError(422, 'PECA_INATIVA', 'Peça desativada');
  await trava(db, ctx);
  await mover(db, ctx, { kind: 'entrada', item: i.id, qty: b.quantidade, from: 'fornecedor', to: 'central', note: b.nota });
  await audit(db, ctx, { entity: 'linen_item', entityId: i.id, action: 'entrada', diff: { quantidade: b.quantidade, nota: b.nota } });
  return { central: await saldo(db, 'central', i.id) };
}

export async function sugestao(db: Db, setorId: string) {
  const s = await setorAtivo(db, setorId);
  const { rows } = await db.query(`SELECT p.item_id, p.par, i.name FROM linen_pars p JOIN linen_items i ON i.id = p.item_id WHERE p.sector_id = $1 AND p.par > 0 AND i.active ORDER BY i.name`, [setorId]);
  const itens = [];
  for (const r of rows) {
    const noSetor = await saldo(db, 'setor', r.item_id, setorId), central = await saldo(db, 'central', r.item_id);
    const falta = Math.max(0, r.par - noSetor);
    itens.push({ item_id: r.item_id, nome: r.name, cota: r.par, no_setor: noSetor, central, sugerido: Math.min(falta, central), falta_na_central: Math.max(0, falta - central) });
  }
  return { setor: { id: s.id, nome: s.name }, itens };
}

export async function distribuir(db: Db, ctx: Ctx, b: z.infer<typeof distribuicaoSchema>) {
  const s = await setorAtivo(db, b.setor_id);
  await trava(db, ctx);
  for (const l of b.itens) {
    await exigeSaldo(db, 'central', l.item_id, l.quantidade);
    await mover(db, ctx, { kind: 'distribuicao', item: l.item_id, qty: l.quantidade, from: 'central', to: 'setor', sector: s.id });
  }
  await audit(db, ctx, { entity: 'linen_sector', entityId: s.id, action: 'distribuicao', diff: { itens: b.itens } });
  return sugestao(db, s.id);
}

export async function coletar(db: Db, ctx: Ctx, b: z.infer<typeof coletaSchema>) {
  const s = await setorAtivo(db, b.setor_id);
  await trava(db, ctx);
  for (const l of b.itens) {
    await exigeSaldo(db, 'setor', l.item_id, l.quantidade, s.id);
    await mover(db, ctx, { kind: 'coleta', item: l.item_id, qty: l.quantidade, from: 'setor', to: 'suja', sector: s.id });
  }
  await audit(db, ctx, { entity: 'linen_sector', entityId: s.id, action: 'coleta', diff: { itens: b.itens } });
  return painel(db, ctx);
}

export async function enviar(db: Db, ctx: Ctx, b: z.infer<typeof remessaSchema>) {
  await trava(db, ctx);
  let itens = b.itens;
  if (!itens) {
    const { rows } = await db.query(
      `SELECT item_id, (sum(CASE WHEN to_loc = 'suja' THEN qty ELSE 0 END) - sum(CASE WHEN from_loc = 'suja' THEN qty ELSE 0 END))::int AS n
         FROM linen_movements WHERE to_loc = 'suja' OR from_loc = 'suja' GROUP BY 1`);
    itens = rows.filter((r: any) => r.n > 0).map((r: any) => ({ item_id: r.item_id, quantidade: r.n }));
    if (!itens.length) throw new AppError(422, 'SEM_ROUPA_SUJA', 'Não há roupa suja para enviar');
  }
  for (const l of itens) await exigeSaldo(db, 'suja', l.item_id, l.quantidade);
  const codigo = await contador(db, ctx, 'LAV');
  const { rows: [r] } = await db.query(
    `INSERT INTO linen_batches (tenant_id, code, laundry, sent_kg, sent_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [ctx.tenantId, codigo, b.lavanderia, b.kg, ator(ctx)]);
  for (const l of itens) await mover(db, ctx, { kind: 'envio', item: l.item_id, qty: l.quantidade, from: 'suja', to: 'lavanderia', batch: r.id });
  await audit(db, ctx, { entity: 'linen_batch', entityId: r.id, action: 'envio', newStatus: 'enviada', diff: { codigo, lavanderia: b.lavanderia, kg: b.kg, itens } });
  return obterRemessa(db, ctx, r.id);
}

async function pendentes(db: Db, batchId: string) { return (await pendentesDe(db, [batchId])).get(batchId) ?? []; }

/** Peças por remessa (enviadas, devolvidas, pendentes) de várias remessas numa consulta: mapa remessa → itens. */
async function pendentesDe(db: Db, batchIds: string[]) {
  const { rows } = await db.query(
    `SELECT m.batch_id, m.item_id, i.name, i.unit_weight_kg::float AS peso,
            sum(CASE WHEN m.kind = 'envio' THEN m.qty ELSE 0 END)::int AS enviadas,
            sum(CASE WHEN m.kind = 'retorno' THEN m.qty ELSE 0 END)::int AS limpas,
            sum(CASE WHEN m.kind = 'relave' THEN m.qty ELSE 0 END)::int AS relave,
            sum(CASE WHEN m.kind = 'baixa' AND m.reason = 'condenada' THEN m.qty ELSE 0 END)::int AS condenadas,
            sum(CASE WHEN m.kind = 'baixa' AND m.reason = 'extravio_lavanderia' THEN m.qty ELSE 0 END)::int AS extraviadas
       FROM linen_movements m JOIN linen_items i ON i.id = m.item_id WHERE m.batch_id = ANY($1::uuid[]) GROUP BY 1, 2, 3, 4 ORDER BY 3`, [batchIds]);
  const out = new Map<string, any[]>();
  for (const r of rows) {
    const l = out.get(r.batch_id) ?? []; out.set(r.batch_id, l);
    l.push({ item_id: r.item_id, nome: r.name, enviadas: r.enviadas, limpas: r.limpas, relave: r.relave, condenadas: r.condenadas,
      extraviadas: r.extraviadas, pendentes: r.enviadas - r.limpas - r.relave - r.condenadas - r.extraviadas, peso: r.peso });
  }
  return out;
}

export async function obterRemessa(db: Db, _ctx: Ctx, id: string) {
  const { rows: [b] } = await db.query(`SELECT * FROM linen_batches WHERE id = $1`, [id]);
  if (!b) throw notFound('Remessa');
  return remessaView(b, await pendentes(db, id));
}

function remessaView(b: any, itens: Awaited<ReturnType<typeof pendentes>>) {
  const dias = Math.floor((Date.now() - new Date(b.sent_at).getTime()) / 864e5);
  const aberta = b.status === 'enviada' || b.status === 'parcial';
  return {
    id: b.id, codigo: b.code, lavanderia: b.laundry, situacao: b.status, enviada: { por: b.sent_by, em: b.sent_at, kg: Number(b.sent_kg) },
    kg_devolvido: Number(b.returned_kg), dias, atrasada: aberta && dias > PRAZO_LAVANDERIA_DIAS,
    pecas: { enviadas: itens.reduce((s, i) => s + i.enviadas, 0), pendentes: itens.reduce((s, i) => s + i.pendentes, 0) },
    itens: itens.map(({ peso: _p, ...i }) => i),
    encerramento: b.closed_at ? { por: b.closed_by, em: b.closed_at, nota: b.closed_note } : null,
  };
}

export async function receber(db: Db, ctx: Ctx, id: string, b: z.infer<typeof retornoSchema>) {
  const { rows: [r] } = await db.query(`SELECT * FROM linen_batches WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Remessa');
  if (!['enviada', 'parcial'].includes(r.status)) throw new AppError(409, 'REMESSA_FECHADA', `A remessa ${r.code} está ${r.status}`);
  await trava(db, ctx);
  const pend = await pendentes(db, id);
  for (const l of b.itens) {
    const p = pend.find((x) => x.item_id === l.item_id);
    if (!p) throw new AppError(422, 'PECA_FORA_DA_REMESSA', 'Essa peça não foi enviada nesta remessa');
    if (l.limpas + l.relave + l.condenadas > p.pendentes) throw new AppError(422, 'RETORNO_MAIOR_QUE_O_ENVIADO', `${p.nome}: só faltam ${p.pendentes} peça(s) desta remessa`);
    if (l.limpas) await mover(db, ctx, { kind: 'retorno', item: l.item_id, qty: l.limpas, from: 'lavanderia', to: 'central', batch: id });
    if (l.relave) await mover(db, ctx, { kind: 'relave', item: l.item_id, qty: l.relave, from: 'lavanderia', to: 'suja', batch: id, note: 'manchada: volta para lavar de novo' });
    if (l.condenadas) await mover(db, ctx, { kind: 'baixa', item: l.item_id, qty: l.condenadas, from: 'lavanderia', to: 'baixa', batch: id, reason: 'condenada', note: `condenada no retorno da ${r.code}` });
  }
  const resta = (await pendentes(db, id)).reduce((s, i) => s + i.pendentes, 0);
  const st = resta === 0 ? 'concluida' : 'parcial';
  await db.query(`UPDATE linen_batches SET returned_kg = returned_kg + $2, status = $3, closed_at = CASE WHEN $3 = 'concluida' THEN now() END,
                    closed_by = CASE WHEN $3 = 'concluida' THEN $4 END WHERE id = $1`, [id, b.kg ?? 0, st, ator(ctx)]);
  await audit(db, ctx, { entity: 'linen_batch', entityId: id, action: 'retorno', oldStatus: r.status, newStatus: st, diff: b });
  return obterRemessa(db, ctx, id);
}

export async function encerrar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarSchema>) {
  const { rows: [r] } = await db.query(`SELECT * FROM linen_batches WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Remessa');
  if (!['enviada', 'parcial'].includes(r.status)) throw new AppError(409, 'REMESSA_FECHADA', `A remessa ${r.code} está ${r.status}`);
  await trava(db, ctx);
  const pend = (await pendentes(db, id)).filter((p) => p.pendentes > 0);
  for (const p of pend) await mover(db, ctx, { kind: 'baixa', item: p.item_id, qty: p.pendentes, from: 'lavanderia', to: 'baixa', batch: id, reason: 'extravio_lavanderia', note: b.motivo });
  await db.query(`UPDATE linen_batches SET status = 'encerrada', closed_by = $2, closed_at = now(), closed_note = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'linen_batch', entityId: id, action: 'encerramento', oldStatus: r.status, newStatus: 'encerrada', reason: b.motivo,
                         diff: { extraviadas: pend.map((p) => ({ item: p.nome, quantidade: p.pendentes })) } });
  return obterRemessa(db, ctx, id);
}

export async function baixar(db: Db, ctx: Ctx, b: z.infer<typeof baixaSchema>) {
  await itemAtivo(db, b.item_id);
  if (b.setor_id) await setorAtivo(db, b.setor_id);
  await trava(db, ctx);
  await exigeSaldo(db, b.local, b.item_id, b.quantidade, b.setor_id ?? null);
  await mover(db, ctx, { kind: 'baixa', item: b.item_id, qty: b.quantidade, from: b.local, to: 'baixa', sector: b.setor_id ?? null, reason: b.motivo, note: b.nota });
  await audit(db, ctx, { entity: 'linen_item', entityId: b.item_id, action: 'baixa', reason: b.nota, diff: { quantidade: b.quantidade, local: b.local, motivo: b.motivo } });
  return painel(db, ctx);
}

export async function remessas(db: Db, ctx: Ctx, abertas: boolean) {
  const { rows } = await db.query(`SELECT * FROM linen_batches WHERE ($1::boolean IS NOT TRUE OR status IN ('enviada','parcial')) ORDER BY sent_at DESC LIMIT 100`, [abertas]);
  const itens = rows.length ? await pendentesDe(db, rows.map((b: any) => b.id)) : new Map<string, any[]>();
  return { remessas: rows.map((b: any) => remessaView(b, itens.get(b.id) ?? [])) };
}

export async function painel(db: Db, ctx: Ctx) {
  const mes = `${hojeDe(ctx).slice(0, 7)}-01`, tz = ctx.timezone;
  const { rows: sal } = await db.query(
    `WITH x AS (SELECT item_id, to_loc AS loc, sector_id, qty FROM linen_movements UNION ALL SELECT item_id, from_loc, sector_id, -qty FROM linen_movements)
     SELECT item_id, loc, sector_id, sum(qty)::int AS n FROM x WHERE loc IN ('central','setor','suja','lavanderia') GROUP BY 1, 2, 3 HAVING sum(qty) <> 0`);
  const { rows: itens } = await db.query(`SELECT id, name, category, unit_weight_kg::float AS peso FROM linen_items WHERE active ORDER BY category, name`);
  const { rows: pars } = await db.query(`SELECT p.sector_id, p.item_id, p.par, s.name AS setor FROM linen_pars p JOIN linen_sectors s ON s.id = p.sector_id WHERE p.par > 0 AND s.active`);
  const v = (item: string, loc: string, setor?: string) => sal.filter((s: any) => s.item_id === item && s.loc === loc && (!setor || s.sector_id === setor)).reduce((a: number, s: any) => a + s.n, 0);
  const porItem = itens.map((i: any) => {
    const central = v(i.id, 'central'), setores = v(i.id, 'setor'), suja = v(i.id, 'suja'), lavanderia = v(i.id, 'lavanderia');
    const enxoval = central + setores + suja + lavanderia;
    const cota = pars.filter((p: any) => p.item_id === i.id).reduce((a: number, p: any) => a + p.par, 0);
    return { item_id: i.id, nome: i.name, categoria: i.category, central, setores, suja, lavanderia, enxoval, cota_total: cota,
             giro: cota ? Math.round((enxoval / cota) * 10) / 10 : null };
  });
  const abaixo = pars.map((p: any) => ({ setor: p.setor, setor_id: p.sector_id, item: itens.find((i: any) => i.id === p.item_id)?.name, cota: p.par, no_setor: v(p.item_id, 'setor', p.sector_id) }))
    .filter((x: any) => x.item && x.no_setor < x.cota).sort((a: any, b: any) => a.no_setor / a.cota - b.no_setor / b.cota);
  const { rows: [kgm] } = await db.query(
    `SELECT coalesce(sum(sent_kg), 0)::float AS enviado, coalesce(sum(returned_kg), 0)::float AS devolvido, count(*)::int AS remessas
       FROM linen_batches WHERE (sent_at AT TIME ZONE $2)::date >= $1::date`, [mes, tz]);
  const { rows: bx } = await db.query(
    `SELECT m.reason, i.name, sum(m.qty)::int AS n FROM linen_movements m JOIN linen_items i ON i.id = m.item_id
      WHERE m.to_loc = 'baixa' AND (m.created_at AT TIME ZONE $2)::date >= $1::date GROUP BY 1, 2 ORDER BY 3 DESC`, [mes, tz]);
  const enxoval = porItem.reduce((a, i) => a + i.enxoval, 0), baixasMes = bx.reduce((a: number, b: any) => a + b.n, 0);
  const abertas = (await remessas(db, ctx, true)).remessas;
  return {
    por_item: porItem, setores_abaixo_da_cota: abaixo,
    remessas_abertas: abertas, remessas_atrasadas: abertas.filter((r) => r.atrasada).length,
    mes: { kg_enviado: r2(kgm.enviado), kg_devolvido: r2(kgm.devolvido), remessas: kgm.remessas,
           baixas: bx.map((b: any) => ({ motivo: b.reason, peca: b.name, quantidade: b.n })), pecas_baixadas: baixasMes,
           indice_perda_pct: enxoval + baixasMes ? Math.round((baixasMes / (enxoval + baixasMes)) * 1000) / 10 : null },
    totais: { enxoval, suja: porItem.reduce((a, i) => a + i.suja, 0), na_lavanderia: porItem.reduce((a, i) => a + i.lavanderia, 0) },
  };
}
