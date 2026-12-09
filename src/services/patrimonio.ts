/**
 * Patrimônio (ADR-038).
 *  - tombamento do bem com plaqueta PAT-AAAA-NNNNNN, categoria (vida útil padrão pelas taxas da IN RFB 1.700/2017),
 *    valor de aquisição e residual, centro de custo, sala e, se for o caso, o equipamento da agenda/manutenção;
 *  - depreciação linear mensal a partir do mês seguinte à aquisição, até completar a vida útil ou até o mês anterior
 *    à baixa; calculada na hora e lançada no custo do centro (ADR-036) na competência;
 *  - transferência entre centros/salas e baixa (venda, doação, sucata, perda, furto) com histórico só de inclusão;
 *  - inventário físico: um aberto por vez; cada bem conferido com estado e sala; ao encerrar, faltantes e divergências
 *    ficam no resumo.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

export const CATEGORIAS = {
  equipamento_medico: { nome: 'Equipamento médico-hospitalar', vida: 120 },
  informatica: { nome: 'Informática', vida: 60 },
  mobiliario: { nome: 'Móveis e utensílios', vida: 120 },
  veiculo: { nome: 'Veículos', vida: 60 },
  edificacao: { nome: 'Edificações e benfeitorias', vida: 300 },
  instalacao: { nome: 'Instalações', vida: 120 },
  outros: { nome: 'Outros', vida: 120 },
} as const;
type Categoria = keyof typeof CATEGORIAS;
const CAT = Object.keys(CATEGORIAS) as [Categoria, ...Categoria[]];
const MOTIVOS_BAIXA = ['venda', 'doacao', 'sucata', 'perda', 'furto'] as const;
const ESTADOS = ['bom', 'regular', 'ruim', 'inservivel'] as const;

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const r2 = (x: number) => Math.round(x * 100) / 100;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const dataStr = (d: any) => (d == null ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
/** índice do mês: ano*12 + (mês−1) */
const mi = (d: string) => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1;
const data = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');

export const bemSchema = z.object({
  descricao: z.string().trim().min(3).max(160),
  categoria: z.enum(CAT),
  data_aquisicao: data,
  valor_aquisicao: z.number().positive().max(1_000_000_000),
  valor_residual: z.number().min(0).default(0),
  vida_util_meses: z.number().int().min(12).max(600).optional(),
  centro_id: z.string().uuid().optional(),
  sala_id: z.string().uuid().optional(),
  equipamento_id: z.string().uuid().optional(),
  fornecedor_id: z.string().uuid().optional(),
  numero_serie: z.string().trim().max(80).optional(),
  nota_fiscal: z.string().trim().max(40).optional(),
}).refine((b) => b.valor_residual < b.valor_aquisicao, { message: 'O valor residual precisa ser menor que o de aquisição', path: ['valor_residual'] });
export const listaSchema = z.object({
  situacao: z.enum(['ativo', 'baixado', 'todos']).default('ativo'),
  centro_id: z.string().uuid().optional(),
  busca: z.string().trim().max(80).optional(),
});
export const transferenciaSchema = z.object({
  centro_id: z.string().uuid().nullable().optional(),
  sala_id: z.string().uuid().nullable().optional(),
  motivo: z.string().trim().min(5).max(300),
});
export const baixaSchema = z.object({
  data,
  motivo: z.enum(MOTIVOS_BAIXA),
  valor: z.number().min(0).optional(),
  justificativa: z.string().trim().min(10).max(500),
});
export const conferenciaSchema = z.object({
  codigo: z.string().trim().toUpperCase().min(3).max(40),
  estado: z.enum(ESTADOS),
  sala_id: z.string().uuid().optional(),
  observacao: z.string().trim().max(300).optional(),
});

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

/** Depreciação de um bem: mensal, acumulada até a competência (AAAA-MM) inclusive e a do próprio mês. */
export function depreciacao(a: { valor: number; residual: number; vida: number; aquisicao: string; baixa: string | null }, competencia: string) {
  const deprec = a.valor - a.residual;
  const mensal = deprec / a.vida;
  const ini = mi(a.aquisicao) + 1;                       // mês seguinte à aquisição
  const fimExcl = Math.min(ini + a.vida, a.baixa ? mi(a.baixa) : Infinity); // sem depreciação no mês da baixa
  const acum = (c: number) => { const n = Math.max(0, Math.min(c, fimExcl - 1) - ini + 1); return n >= a.vida ? deprec : r2(mensal * n); };
  const c = mi(`${competencia}-01`);
  const acumulada = acum(c);
  return { mensal: r2(mensal), acumulada: r2(acumulada), do_mes: r2(acumulada - acum(c - 1)), contabil: r2(a.valor - acumulada),
           pct: Math.round((acumulada / a.valor) * 1000) / 10, totalmente_depreciado: acumulada >= deprec - 0.005 };
}
const paraCalc = (r: any) => ({ valor: Number(r.acquisition_value), residual: Number(r.residual_value), vida: r.useful_life_months,
                                aquisicao: dataStr(r.acquired_on)!, baixa: dataStr(r.disposed_on) });

const BEM_SQL = `
  SELECT f.*, c.code AS centro_codigo, c.name AS centro_nome, r.name AS sala, e.name AS equipamento, s.name AS fornecedor
    FROM fixed_assets f LEFT JOIN cost_centers c ON c.id = f.cost_center_id LEFT JOIN rooms r ON r.id = f.room_id
    LEFT JOIN equipments e ON e.id = f.equipment_id LEFT JOIN suppliers s ON s.id = f.supplier_id`;

function view(r: any, hoje: string) {
  const d = depreciacao(paraCalc(r), (dataStr(r.disposed_on) ?? hoje).slice(0, 7));
  return {
    id: r.id, codigo: r.code, descricao: r.description, categoria: r.category, categoria_nome: CATEGORIAS[r.category as Categoria]?.nome,
    data_aquisicao: dataStr(r.acquired_on), valor_aquisicao: Number(r.acquisition_value), valor_residual: Number(r.residual_value),
    vida_util_meses: r.useful_life_months, centro: r.cost_center_id ? { id: r.cost_center_id, codigo: r.centro_codigo, nome: r.centro_nome } : null,
    sala: r.room_id ? { id: r.room_id, nome: r.sala } : null, equipamento: r.equipment_id ? { id: r.equipment_id, nome: r.equipamento } : null,
    fornecedor: r.fornecedor ?? null, numero_serie: r.serial_number, nota_fiscal: r.invoice_number, situacao: r.status,
    baixa: r.disposed_on ? { data: dataStr(r.disposed_on), motivo: r.disposal_reason, valor: r.disposal_value === null ? null : Number(r.disposal_value) } : null,
    depreciacao_mensal: d.mensal, depreciacao_acumulada: d.acumulada, valor_contabil: d.contabil, depreciado_pct: d.pct, totalmente_depreciado: d.totalmente_depreciado,
  };
}

async function centroAtivo(db: Db, id?: string | null) {
  if (!id) return;
  const { rows: [c] } = await db.query(`SELECT 1 FROM cost_centers WHERE id = $1 AND active`, [id]);
  if (!c) throw new AppError(422, 'CENTRO_INVALIDO', 'Centro de custo inexistente ou inativo');
}
async function salaExiste(db: Db, id?: string | null) {
  if (!id) return;
  const { rows: [r] } = await db.query(`SELECT 1 FROM rooms WHERE id = $1`, [id]);
  if (!r) throw notFound('Sala');
}

export async function incluir(db: Db, ctx: Ctx, b: z.infer<typeof bemSchema>) {
  if (b.data_aquisicao > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'A data de aquisição não pode ser futura');
  await centroAtivo(db, b.centro_id);
  let sala = b.sala_id ?? null;
  if (b.equipamento_id) {
    const { rows: [e] } = await db.query(`SELECT room_id FROM equipments WHERE id = $1`, [b.equipamento_id]);
    if (!e) throw notFound('Equipamento');
    const { rows: [ja] } = await db.query(`SELECT code FROM fixed_assets WHERE equipment_id = $1`, [b.equipamento_id]);
    if (ja) throw new AppError(409, 'EQUIPAMENTO_JA_TOMBADO', `Este equipamento já é o bem ${ja.code}`);
    sala ??= e.room_id;
  }
  await salaExiste(db, sala);
  if (b.fornecedor_id) {
    const { rows: [s] } = await db.query(`SELECT 1 FROM suppliers WHERE id = $1`, [b.fornecedor_id]);
    if (!s) throw notFound('Fornecedor');
  }
  const codigo = await contador(db, ctx, 'PAT');
  const vida = b.vida_util_meses ?? CATEGORIAS[b.categoria].vida;
  const { rows: [f] } = await db.query(
    `INSERT INTO fixed_assets (tenant_id, code, description, category, acquired_on, acquisition_value, residual_value, useful_life_months,
                               cost_center_id, room_id, equipment_id, supplier_id, serial_number, invoice_number, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [ctx.tenantId, codigo, b.descricao, b.categoria, b.data_aquisicao, b.valor_aquisicao, b.valor_residual, vida,
     b.centro_id ?? null, sala, b.equipamento_id ?? null, b.fornecedor_id ?? null, b.numero_serie || null, b.nota_fiscal || null, ator(ctx)]);
  await db.query(`INSERT INTO asset_movements (tenant_id, asset_id, kind, to_center_id, to_room_id, created_by) VALUES ($1,$2,'tombamento',$3,$4,$5)`,
    [ctx.tenantId, f.id, b.centro_id ?? null, sala, ator(ctx)]);
  await audit(db, ctx, { entity: 'fixed_asset', entityId: f.id, action: 'tombamento', newStatus: 'ativo', diff: { codigo, ...b, vida_util_meses: vida } });
  return obter(db, ctx, f.id);
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const hoje = hojeDe(ctx);
  const { rows } = await db.query(
    `${BEM_SQL} WHERE ($1::text = 'todos' OR f.status = $1::text) AND ($2::uuid IS NULL OR f.cost_center_id = $2)
       AND ($3::text IS NULL OR f.code ILIKE '%' || $3 || '%' OR f.description ILIKE '%' || $3 || '%' OR f.serial_number ILIKE '%' || $3 || '%')
     ORDER BY f.code`, [q.situacao, q.centro_id ?? null, q.busca || null]);
  const bens = rows.map((r: any) => view(r, hoje));
  const ativos = bens.filter((b) => b.situacao === 'ativo');
  const soma = (k: 'valor_aquisicao' | 'depreciacao_acumulada' | 'valor_contabil' | 'depreciacao_mensal') => r2(ativos.reduce((s, b) => s + b[k], 0));
  const mesDep = (await depreciacaoCompetencia(db, hoje.slice(0, 7)));
  return {
    bens,
    totais: { quantidade: ativos.length, valor_aquisicao: soma('valor_aquisicao'), depreciacao_acumulada: soma('depreciacao_acumulada'),
              valor_contabil: soma('valor_contabil'), depreciacao_do_mes: r2([...mesDep.porCentro.values()].reduce((x, y) => x + y, 0) + mesDep.semCentro), sem_centro: ativos.filter((b) => !b.centro).length,
              totalmente_depreciados: ativos.filter((b) => b.totalmente_depreciado).length },
    categorias: Object.entries(CATEGORIAS).map(([k, v]) => ({ id: k, nome: v.nome, vida_util_meses: v.vida })),
  };
}

export async function obter(db: Db, ctx: Ctx, id: string) {
  const { rows: [r] } = await db.query(`${BEM_SQL} WHERE f.id = $1`, [id]);
  if (!r) throw notFound('Bem patrimonial');
  const { rows: mov } = await db.query(
    `SELECT m.kind, m.reason, m.created_by, m.created_at, c1.code AS de_centro, c2.code AS para_centro, r1.name AS de_sala, r2.name AS para_sala
       FROM asset_movements m LEFT JOIN cost_centers c1 ON c1.id = m.from_center_id LEFT JOIN cost_centers c2 ON c2.id = m.to_center_id
       LEFT JOIN rooms r1 ON r1.id = m.from_room_id LEFT JOIN rooms r2 ON r2.id = m.to_room_id
      WHERE m.asset_id = $1 ORDER BY m.created_at, m.kind = 'tombamento' DESC`, [id]);
  const { rows: [conf] } = await db.query(
    `SELECT i.code, n.condition, n.counted_at, n.counted_by FROM asset_inventory_counts n JOIN asset_inventories i ON i.id = n.inventory_id
      WHERE n.asset_id = $1 ORDER BY n.counted_at DESC LIMIT 1`, [id]);
  return { ...view(r, hojeDe(ctx)),
           historico: mov.map((m: any) => ({ tipo: m.kind, motivo: m.reason, por: m.created_by, em: m.created_at, de_centro: m.de_centro, para_centro: m.para_centro,
                                             de_sala: m.de_sala, para_sala: m.para_sala })),
           ultima_conferencia: conf ? { inventario: conf.code, estado: conf.condition, em: conf.counted_at, por: conf.counted_by } : null };
}

async function bemAtivo(db: Db, id: string) {
  const { rows: [f] } = await db.query(`SELECT * FROM fixed_assets WHERE id = $1 FOR UPDATE`, [id]);
  if (!f) throw notFound('Bem patrimonial');
  if (f.status === 'baixado') throw new AppError(409, 'BEM_BAIXADO', `O bem ${f.code} já foi baixado`);
  return f;
}

export async function transferir(db: Db, ctx: Ctx, id: string, b: z.infer<typeof transferenciaSchema>) {
  const f = await bemAtivo(db, id);
  const centro = b.centro_id === undefined ? f.cost_center_id : b.centro_id;
  const sala = b.sala_id === undefined ? f.room_id : b.sala_id;
  if (centro === f.cost_center_id && sala === f.room_id) throw new AppError(422, 'SEM_MUDANCA', 'Informe outro centro ou outra sala');
  if (centro !== f.cost_center_id) await centroAtivo(db, centro);
  if (sala !== f.room_id) await salaExiste(db, sala);
  await db.query(`UPDATE fixed_assets SET cost_center_id = $2, room_id = $3 WHERE id = $1`, [id, centro, sala]);
  await db.query(
    `INSERT INTO asset_movements (tenant_id, asset_id, kind, from_center_id, to_center_id, from_room_id, to_room_id, reason, created_by)
     VALUES ($1,$2,'transferencia',$3,$4,$5,$6,$7,$8)`, [ctx.tenantId, id, f.cost_center_id, centro, f.room_id, sala, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'fixed_asset', entityId: id, action: 'transferencia', reason: b.motivo,
                         diff: { de: { centro: f.cost_center_id, sala: f.room_id }, para: { centro, sala } } });
  return obter(db, ctx, id);
}

export async function baixar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof baixaSchema>) {
  const f = await bemAtivo(db, id);
  if (b.data > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'A data da baixa não pode ser futura');
  if (b.data < dataStr(f.acquired_on)!) throw new AppError(422, 'BAIXA_ANTES_DA_AQUISICAO', 'A baixa não pode ser anterior à aquisição');
  if (b.motivo === 'venda' && b.valor === undefined) throw new AppError(422, 'VALOR_OBRIGATORIO', 'Informe o valor da venda');
  const d = depreciacao({ ...paraCalc(f), baixa: b.data }, b.data.slice(0, 7));
  await db.query(`UPDATE fixed_assets SET status = 'baixado', disposed_on = $2, disposal_reason = $3, disposal_value = $4 WHERE id = $1`,
    [id, b.data, b.motivo, b.valor ?? null]);
  await db.query(`INSERT INTO asset_movements (tenant_id, asset_id, kind, from_center_id, from_room_id, reason, created_by) VALUES ($1,$2,'baixa',$3,$4,$5,$6)`,
    [ctx.tenantId, id, f.cost_center_id, f.room_id, `${b.motivo}: ${b.justificativa}`, ator(ctx)]);
  const resultado = r2((b.valor ?? 0) - d.contabil);
  await audit(db, ctx, { entity: 'fixed_asset', entityId: id, action: 'baixa', oldStatus: 'ativo', newStatus: 'baixado', reason: b.justificativa,
                         diff: { motivo: b.motivo, data: b.data, valor: b.valor ?? null, valor_contabil: d.contabil, resultado } });
  return { ...(await obter(db, ctx, id)), resultado_baixa: resultado, valor_contabil_na_baixa: d.contabil };
}

/** Depreciação da competência por centro de custo (usada no relatório de custos). */
/** Depreciação de várias competências com uma consulta só: mapa competência → { porCentro, semCentro }. */
export async function depreciacaoCompetencias(db: Db, competencias: string[]) {
  const out = new Map<string, { porCentro: Map<string, number>; semCentro: number }>();
  if (!competencias.length) return out;
  const fim = Math.max(...competencias.map((c) => mi(`${c}-01`)));
  const { rows } = await db.query(
    `SELECT id, code, cost_center_id, acquisition_value, residual_value, useful_life_months, acquired_on, disposed_on FROM fixed_assets
      WHERE acquired_on < make_date($1, $2, 1)`, [Math.floor(fim / 12), (fim % 12) + 1]);
  for (const comp of competencias) {
    const porCentro = new Map<string, number>();
    let semCentro = 0;
    for (const r of rows) {
      if (ymdDe(r.acquired_on) >= `${comp}-01`) continue;
      const v = depreciacao(paraCalc(r), comp).do_mes;
      if (!v) continue;
      if (r.cost_center_id) porCentro.set(r.cost_center_id, (porCentro.get(r.cost_center_id) ?? 0) + v);
      else semCentro += v;
    }
    out.set(comp, { porCentro, semCentro: r2(semCentro) });
  }
  return out;
}
const ymdDe = (d: unknown) => (typeof d === 'string' ? d : (d as Date).toISOString()).slice(0, 10);

export async function depreciacaoCompetencia(db: Db, competencia: string) {
  const fim = mi(`${competencia}-01`);
  const { rows } = await db.query(
    `SELECT id, code, cost_center_id, acquisition_value, residual_value, useful_life_months, acquired_on, disposed_on FROM fixed_assets
      WHERE acquired_on < make_date($1, $2, 1)`, [Math.floor(fim / 12), (fim % 12) + 1]);
  const porCentro = new Map<string, number>();
  let semCentro = 0;
  for (const r of rows) {
    const v = depreciacao(paraCalc(r), competencia).do_mes;
    if (!v) continue;
    if (r.cost_center_id) porCentro.set(r.cost_center_id, (porCentro.get(r.cost_center_id) ?? 0) + v);
    else semCentro += v;
  }
  return { porCentro, semCentro: r2(semCentro) };
}

// ---------------------------------------------------------------- inventário físico

export async function abrirInventario(db: Db, ctx: Ctx) {
  const { rows: [ab] } = await db.query(`SELECT code FROM asset_inventories WHERE status = 'aberto'`);
  if (ab) throw new AppError(409, 'INVENTARIO_ABERTO', `O inventário ${ab.code} ainda está aberto`);
  const codigo = await contador(db, ctx, 'INV');
  const { rows: [i] } = await db.query(`INSERT INTO asset_inventories (tenant_id, code, opened_by) VALUES ($1,$2,$3) RETURNING id`, [ctx.tenantId, codigo, ator(ctx)]);
  await audit(db, ctx, { entity: 'asset_inventory', entityId: i.id, action: 'abertura', newStatus: 'aberto' });
  return obterInventario(db, ctx, i.id);
}

async function inventarioAberto(db: Db, id: string) {
  const { rows: [i] } = await db.query(`SELECT * FROM asset_inventories WHERE id = $1 FOR UPDATE`, [id]);
  if (!i) throw notFound('Inventário');
  if (i.status !== 'aberto') throw new AppError(409, 'INVENTARIO_ENCERRADO', `O inventário ${i.code} já foi encerrado`);
  return i;
}

export async function conferir(db: Db, ctx: Ctx, invId: string, b: z.infer<typeof conferenciaSchema>) {
  await inventarioAberto(db, invId);
  const { rows: [f] } = await db.query(`SELECT id, code, status, room_id FROM fixed_assets WHERE code = $1`, [b.codigo]);
  if (!f) throw new AppError(404, 'PLAQUETA_NAO_ENCONTRADA', `Nenhum bem com a plaqueta ${b.codigo}`);
  if (f.status === 'baixado') throw new AppError(409, 'BEM_BAIXADO', `O bem ${f.code} foi baixado: confira a baixa`);
  await salaExiste(db, b.sala_id);
  await db.query(
    `INSERT INTO asset_inventory_counts (tenant_id, inventory_id, asset_id, condition, room_id, note, counted_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, inventory_id, asset_id) DO UPDATE SET condition = EXCLUDED.condition, room_id = EXCLUDED.room_id, note = EXCLUDED.note,
       counted_by = EXCLUDED.counted_by, counted_at = now()`,
    [ctx.tenantId, invId, f.id, b.estado, b.sala_id ?? f.room_id, b.observacao || null, ator(ctx)]);
  const divergente = !!b.sala_id && b.sala_id !== f.room_id;
  return { codigo: f.code, estado: b.estado, sala_divergente: divergente, inventario: await obterInventario(db, ctx, invId) };
}

export async function obterInventario(db: Db, _ctx: Ctx, id: string) {
  const { rows: [i] } = await db.query(`SELECT * FROM asset_inventories WHERE id = $1`, [id]);
  if (!i) throw notFound('Inventário');
  if (i.status === 'encerrado')
    return { id: i.id, codigo: i.code, situacao: i.status, aberto_por: i.opened_by, aberto_em: i.opened_at, encerrado_por: i.closed_by, encerrado_em: i.closed_at, ...i.summary };
  const { rows } = await db.query(
    `SELECT f.id, f.code, f.description, r.name AS sala, c.code AS centro, n.condition, n.room_id AS sala_conferida, f.room_id, rn.name AS sala_conferida_nome
       FROM fixed_assets f LEFT JOIN rooms r ON r.id = f.room_id LEFT JOIN cost_centers c ON c.id = f.cost_center_id
       LEFT JOIN asset_inventory_counts n ON n.asset_id = f.id AND n.inventory_id = $1 LEFT JOIN rooms rn ON rn.id = n.room_id
      WHERE f.status = 'ativo' ORDER BY f.code`, [id]);
  return { id: i.id, codigo: i.code, situacao: i.status, aberto_por: i.opened_by, aberto_em: i.opened_at, ...resumo(rows) };
}

function resumo(rows: any[]) {
  const item = (r: any) => ({ codigo: r.code, descricao: r.description, sala: r.sala, centro: r.centro });
  const conferidos = rows.filter((r) => r.condition);
  return {
    total: rows.length, conferidos: conferidos.length, progresso_pct: rows.length ? Math.round((conferidos.length / rows.length) * 1000) / 10 : 0,
    faltantes: rows.filter((r) => !r.condition).map(item),
    divergencias_sala: conferidos.filter((r) => r.sala_conferida !== r.room_id).map((r) => ({ ...item(r), sala_encontrada: r.sala_conferida_nome })),
    em_mau_estado: conferidos.filter((r) => r.condition === 'ruim' || r.condition === 'inservivel').map((r) => ({ ...item(r), estado: r.condition })),
  };
}

export async function encerrarInventario(db: Db, ctx: Ctx, id: string) {
  const i = await inventarioAberto(db, id);
  const atual = await obterInventario(db, ctx, id) as any;
  const { id: _a, codigo: _b, situacao: _c, aberto_por: _d, aberto_em: _e, ...summary } = atual;
  await db.query(`UPDATE asset_inventories SET status = 'encerrado', closed_by = $2, closed_at = now(), summary = $3 WHERE id = $1`, [id, ator(ctx), JSON.stringify(summary)]);
  await audit(db, ctx, { entity: 'asset_inventory', entityId: id, action: 'encerramento', oldStatus: 'aberto', newStatus: 'encerrado',
                         diff: { codigo: i.code, total: summary.total, conferidos: summary.conferidos, faltantes: summary.faltantes.length } });
  return obterInventario(db, ctx, id);
}

export async function listarInventarios(db: Db) {
  const { rows } = await db.query(`SELECT id, code, status, opened_by, opened_at, closed_at, summary FROM asset_inventories ORDER BY opened_at DESC LIMIT 20`);
  return { inventarios: rows.map((r: any) => ({ id: r.id, codigo: r.code, situacao: r.status, aberto_por: r.opened_by, aberto_em: r.opened_at, encerrado_em: r.closed_at,
                                               total: r.summary?.total ?? null, conferidos: r.summary?.conferidos ?? null, faltantes: r.summary?.faltantes?.length ?? null })) };
}
