/**
 * Reajuste de tabela de convênio com vigência (ADR-076).
 *  - aditivo: número, data de início, reajuste geral (%) e/ou itens por procedimento (preço novo ou % próprio);
 *  - o preço de cada regra de cobertura (convênio × plano × procedimento) passa a ter histórico: o vigente numa data é o
 *    último do histórico até ela; antes do primeiro, o negotiated_price da regra (o preço base; vazio = preço particular);
 *  - o reajuste incide sobre o preço vigente na data de início (aditivos anteriores incluídos);
 *  - contas ainda não faturadas nem em lote, de atendimentos a partir da vigência, são atualizadas quando estavam no
 *    preço da tabela; as que estavam com outro valor ficam como estão, listadas; as faturadas ou em lote com preço antigo
 *    são listadas com a diferença, para cobrança complementar;
 *  - aditivo com vigência futura pode ser cancelado: os preços dele saem do histórico e as contas voltam ao preço anterior.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const r2 = (v: number) => Math.round(v * 100) / 100;
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const somaDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const pctReaj = z.number().min(-50).max(1000);
export const RETROATIVO_MAX_DIAS = 365;

export const aditivoSchema = z.object({
  numero: z.string().trim().min(1).max(40),
  vigencia: dia,
  reajuste_pct: pctReaj.optional(),
  itens: z.array(z.object({
    procedimento_id: z.string().uuid(),
    plano_id: z.string().uuid().nullable().optional(),             // ausente: todas as regras do procedimento (geral e planos)
    preco: z.number().min(0).max(10_000_000).multipleOf(0.01).optional(),
    reajuste_pct: pctReaj.optional(),
  }).refine((i) => (i.preco === undefined) !== (i.reajuste_pct === undefined), 'informe o preço novo ou o reajuste do item')).max(500).default([]),
  motivo: z.string().trim().max(500).optional(),
}).refine((b) => b.reajuste_pct !== undefined || b.itens.length > 0, { message: 'Informe o reajuste geral ou os itens', path: ['reajuste_pct'] })
  .refine((b) => new Set(b.itens.map((i) => `${i.procedimento_id}|${i.plano_id === undefined ? '*' : i.plano_id}`)).size === b.itens.length,
          { message: 'Item repetido', path: ['itens'] });
export const cancelarAditivoSchema = z.object({ motivo: z.string().trim().min(5).max(500) });
export const historicoSchema = z.object({ procedimento_id: z.string().uuid().optional() });

type Regra = { id: string; plan_id: string | null; procedure_id: string; negotiated_price: string | null; price_particular: string; proc_code: string; proc_name: string; plan_name: string | null };
type Hist = { plan_id: string | null; procedure_id: string; price: number; valid_from: string; amendment_id: string };
export const chave = (plan: string | null, proc: string) => `${plan ?? '-'}|${proc}`;

/** Preço vigente na data: último do histórico até a data; antes dele, o preço base da regra. */
export function precoNaData(base: number, hist: Hist[], d: string, ignorar?: string) {
  let melhor: Hist | null = null;
  for (const h of hist) if (h.valid_from <= d && h.amendment_id !== ignorar && (!melhor || h.valid_from > melhor.valid_from)) melhor = h;
  return melhor ? melhor.price : base;
}

async function convenio(db: Db, id: string, lock = false) {
  const { rows: [i] } = await db.query(`SELECT id, name, kind, active FROM insurers WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!i) throw notFound('Convênio');
  if (i.kind === 'particular') throw new AppError(422, 'CONVENIO_PARTICULAR', 'O Particular é fixo: o preço vem do cadastro do procedimento');
  return i;
}
export async function regrasCobertas(db: Db, insurerId: string): Promise<Regra[]> {
  return (await db.query(
    `SELECT r.id, r.plan_id, r.procedure_id, r.negotiated_price, p.price_particular, p.code AS proc_code, p.name AS proc_name, pl.name AS plan_name
       FROM coverage_rules r JOIN procedures p ON p.id = r.procedure_id LEFT JOIN insurance_plans pl ON pl.id = r.plan_id
      WHERE r.insurer_id = $1 AND r.covered ORDER BY p.name, pl.name NULLS FIRST`, [insurerId])).rows;
}
export async function historico(db: Db, insurerId: string): Promise<Hist[]> {
  return (await db.query(
    `SELECT h.plan_id, h.procedure_id, h.price::float AS price, to_char(h.valid_from, 'YYYY-MM-DD') AS valid_from, h.amendment_id
       FROM coverage_price_history h WHERE h.insurer_id = $1`, [insurerId])).rows;
}
export const porChave = (hist: Hist[]) => {
  const m = new Map<string, Hist[]>();
  for (const h of hist) { const k = chave(h.plan_id, h.procedure_id); m.set(k, [...(m.get(k) ?? []), h]); }
  return m;
};
export const baseDe = (r: Regra) => Number(r.negotiated_price ?? r.price_particular);

/**
 * Atualiza o valor das contas do convênio com atendimento a partir de `desde`: o preço "antes" (sem o aditivo `semAditivo`, ou
 * com ele, ao cancelar) e o "depois". Conta aberta (não faturada, fora de lote) no preço de antes vai para o de depois;
 * com outro valor, fica; faturada ou em lote com preço diferente entra na lista da cobrança complementar.
 */
async function reprecificar(db: Db, ctx: Ctx, insurerId: string, desde: string, rotulo: string,
                        antes: (k: string, base: number, d: string) => number, depois: (k: string, base: number, d: string) => number) {
  const regras = await regrasCobertas(db, insurerId);
  const regraDe = (plan: string | null, proc: string) =>
    regras.find((r) => r.procedure_id === proc && plan && r.plan_id === plan) ?? regras.find((r) => r.procedure_id === proc && r.plan_id === null);
  const { rows } = await db.query(
    `SELECT f.id, f.status, f.plan_id, f.amount_expected::float AS valor, a.procedure_id, a.protocol,
            to_char((a.start_at AT TIME ZONE $3)::date, 'YYYY-MM-DD') AS data,
            EXISTS (SELECT 1 FROM tiss_batch_items b WHERE b.financial_record_id = f.id AND b.complement_id IS NULL AND b.active) AS em_lote
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id
      WHERE f.insurer_id = $1 AND (a.start_at AT TIME ZONE $3)::date >= $2::date
        AND a.status NOT IN ('cancelado','faltou','reagendado') AND f.status NOT IN ('cancelado','negado','particular_pendente','particular_pago')
      ORDER BY a.start_at FOR UPDATE OF f`, [insurerId, desde, ctx.timezone]);
  const out = { atualizadas: [] as any[], valor_diferente: [] as any[], faturadas_preco_antigo: [] as any[] };
  for (const c of rows) {
    const r = regraDe(c.plan_id, c.procedure_id);
    if (!r) continue;
    const k = chave(r.plan_id, r.procedure_id), base = baseDe(r);
    const de = r2(antes(k, base, c.data)), para = r2(depois(k, base, c.data));
    if (Math.abs(de - para) < 0.005) continue;
    const item = { conta_id: c.id, protocolo: c.protocol, data: c.data, valor_conta: c.valor, preco_antes: de, preco_novo: para };
    if (c.status === 'faturado' || c.em_lote) { out.faturadas_preco_antigo.push({ ...item, diferenca: r2(para - c.valor), em_lote: c.em_lote, situacao: c.status }); continue; }
    if (Math.abs(c.valor - de) > 0.004) { out.valor_diferente.push(item); continue; }
    await db.query(`UPDATE financial_records SET amount_expected = $2, warnings = warnings || jsonb_build_array($3::text), updated_at = now() WHERE id = $1`,
                   [c.id, para, `${rotulo}: R$ ${de.toFixed(2)} → R$ ${para.toFixed(2)}`]);
    out.atualizadas.push(item);
  }
  return {
    atualizadas: out.atualizadas.length, valor_atualizado: r2(out.atualizadas.reduce((s, x) => s + x.preco_novo - x.preco_antes, 0)), contas_atualizadas_lista: out.atualizadas.slice(0, 100),
    valor_diferente: out.valor_diferente.slice(0, 100),
    faturadas_preco_antigo: out.faturadas_preco_antigo.slice(0, 200), complemento: r2(out.faturadas_preco_antigo.reduce((s, x) => s + x.diferenca, 0)),
  };
}

function visao(a: any, hoje: string) {
  return {
    id: a.id, numero: a.number, vigencia: a.effective_from, reajuste_pct: a.general_pct === null ? null : Number(a.general_pct), motivo: a.reason,
    situacao: a.status === 'cancelado' ? 'cancelado' : a.effective_from > hoje ? 'agendado' : 'vigente',
    itens: a.itens ?? undefined, precos: a.precos ?? undefined,
    registrado_por: a.created_by, registrado_em: a.created_at, cancelado_por: a.canceled_by, cancelado_em: a.canceled_at, motivo_cancelamento: a.cancel_reason,
  };
}

export async function registrarAditivo(db: Db, ctx: Ctx, insurerId: string, b: z.infer<typeof aditivoSchema>) {
  const i = await convenio(db, insurerId, true);
  const hoje = hojeDe(ctx);
  if (b.vigencia < somaDias(hoje, -RETROATIVO_MAX_DIAS)) throw new AppError(422, 'VIGENCIA_ANTIGA', `Vigência de no máximo ${RETROATIVO_MAX_DIAS} dias atrás`);
  if ((await db.query(`SELECT 1 FROM insurer_price_amendments WHERE insurer_id = $1 AND number = $2`, [insurerId, b.numero])).rowCount)
    throw new AppError(409, 'ADITIVO_JA_EXISTE', `Já existe o aditivo ${b.numero} nesse convênio`);
  const regras = await regrasCobertas(db, insurerId);
  if (!regras.length) throw new AppError(422, 'SEM_TABELA', `${i.name} não tem procedimento coberto na tabela`);
  for (const it of b.itens) {
    if (!regras.some((r) => r.procedure_id === it.procedimento_id && (it.plano_id === undefined || r.plan_id === it.plano_id)))
      throw new AppError(422, 'PROCEDIMENTO_SEM_COBERTURA', 'Item de procedimento sem regra de cobertura no convênio', { procedimento_id: it.procedimento_id, plano_id: it.plano_id ?? null });
  }
  const hist = await historico(db, insurerId);
  const hk = porChave(hist);
  const mesmaData = hist.filter((h) => h.valid_from === b.vigencia);
  const novos: { r: Regra; de: number; para: number; pct: number | null }[] = [];
  for (const r of regras) {
    const it = b.itens.find((x) => x.procedimento_id === r.procedure_id && x.plano_id !== undefined && x.plano_id === r.plan_id)
            ?? b.itens.find((x) => x.procedimento_id === r.procedure_id && x.plano_id === undefined);
    const pct = it ? it.reajuste_pct ?? null : b.reajuste_pct ?? null;
    if (!it && pct === null) continue;
    const k = chave(r.plan_id, r.procedure_id);
    if (mesmaData.some((h) => chave(h.plan_id, h.procedure_id) === k))
      throw new AppError(409, 'PRECO_JA_REAJUSTADO_NA_DATA', `${r.proc_name}${r.plan_name ? ` (${r.plan_name})` : ''} já tem preço com vigência em ${b.vigencia.split('-').reverse().join('/')}`);
    const de = r2(precoNaData(baseDe(r), hk.get(k) ?? [], b.vigencia));
    const para = it?.preco !== undefined ? it.preco : r2(de * (1 + (pct as number) / 100));
    novos.push({ r, de, para, pct: it?.preco !== undefined ? null : pct });
  }
  const { rows: [a] } = await db.query(
    `INSERT INTO insurer_price_amendments (tenant_id, insurer_id, number, effective_from, general_pct, reason, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *, to_char(effective_from, 'YYYY-MM-DD') AS effective_from`,
    [ctx.tenantId, insurerId, b.numero, b.vigencia, b.reajuste_pct ?? null, b.motivo ?? null, ator(ctx)]);
  for (const n of novos)
    await db.query(`INSERT INTO coverage_price_history (tenant_id, insurer_id, plan_id, procedure_id, price, valid_from, amendment_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                   [ctx.tenantId, insurerId, n.r.plan_id, n.r.procedure_id, n.para, b.vigencia, a.id]);
  const comNovo = porChave([...hist, ...novos.map((n) => ({ plan_id: n.r.plan_id, procedure_id: n.r.procedure_id, price: n.para, valid_from: b.vigencia, amendment_id: a.id }))]);
  const contas = await reprecificar(db, ctx, insurerId, b.vigencia, `Aditivo ${b.numero}`,
    (k, base, d) => precoNaData(base, hk.get(k) ?? [], d), (k, base, d) => precoNaData(base, comNovo.get(k) ?? [], d));
  const precos = novos.map((n) => ({ procedimento_id: n.r.procedure_id, codigo: n.r.proc_code, procedimento: n.r.proc_name, plano_id: n.r.plan_id, plano: n.r.plan_name,
                                     preco_antes: n.de, preco_novo: n.para, reajuste_pct: n.pct ?? (n.de ? Math.round(((n.para / n.de) - 1) * 1000) / 10 : null) }));
  await audit(db, ctx, { entity: 'insurer', entityId: insurerId, action: 'aditivo',
    diff: { aditivo: b.numero, vigencia: b.vigencia, reajuste_pct: b.reajuste_pct ?? null, precos: precos.length, atualizadas: contas.atualizadas, complemento: contas.complemento } });
  return { aditivo: visao({ ...a, precos }, hoje), convenio: { id: i.id, nome: i.name }, contas };
}

export async function cancelarAditivo(db: Db, ctx: Ctx, insurerId: string, id: string, b: z.infer<typeof cancelarAditivoSchema>) {
  await convenio(db, insurerId, true);
  const { rows: [a] } = await db.query(`SELECT *, to_char(effective_from, 'YYYY-MM-DD') AS effective_from FROM insurer_price_amendments WHERE id = $1 AND insurer_id = $2 FOR UPDATE`, [id, insurerId]);
  if (!a) throw notFound('Aditivo');
  const hoje = hojeDe(ctx);
  if (a.status === 'cancelado') throw new AppError(422, 'ADITIVO_CANCELADO', 'O aditivo já está cancelado');
  if (a.effective_from <= hoje) throw new AppError(422, 'ADITIVO_VIGENTE', 'Aditivo já em vigor não se cancela: registre outro aditivo com o preço corrigido');
  const hist = await historico(db, insurerId), hk = porChave(hist);
  const contas = await reprecificar(db, ctx, insurerId, a.effective_from, `Aditivo ${a.number} cancelado`,
    (k, base, d) => precoNaData(base, hk.get(k) ?? [], d), (k, base, d) => precoNaData(base, hk.get(k) ?? [], d, id));
  await db.query(`DELETE FROM coverage_price_history WHERE amendment_id = $1`, [id]);
  const { rows: [c] } = await db.query(
    `UPDATE insurer_price_amendments SET status = 'cancelado', cancel_reason = $2, canceled_by = $3, canceled_at = now() WHERE id = $1
     RETURNING *, to_char(effective_from, 'YYYY-MM-DD') AS effective_from`, [id, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'insurer', entityId: insurerId, action: 'aditivo_cancelado', diff: { aditivo: a.number, motivo: b.motivo, atualizadas: contas.atualizadas } });
  return { aditivo: visao(c, hoje), contas };
}

export async function listarAditivos(db: Db, ctx: Ctx, insurerId: string) {
  const i = await convenio(db, insurerId);
  const { rows } = await db.query(
    `SELECT a.*, to_char(a.effective_from, 'YYYY-MM-DD') AS effective_from, (SELECT count(*)::int FROM coverage_price_history h WHERE h.amendment_id = a.id) AS itens
       FROM insurer_price_amendments a WHERE a.insurer_id = $1 ORDER BY a.effective_from DESC, a.created_at DESC`, [insurerId]);
  const hoje = hojeDe(ctx);
  return { convenio: { id: i.id, nome: i.name }, aditivos: rows.map((a: any) => visao(a, hoje)) };
}

/** Histórico de preço por regra: o base e cada preço com a vigência e o aditivo; o de hoje e o próximo. */
export async function historicoPrecos(db: Db, ctx: Ctx, insurerId: string, q: z.infer<typeof historicoSchema>) {
  const i = await convenio(db, insurerId);
  const hoje = hojeDe(ctx);
  const regras = (await regrasCobertas(db, insurerId)).filter((r) => !q.procedimento_id || r.procedure_id === q.procedimento_id);
  const { rows: hist } = await db.query(
    `SELECT h.plan_id, h.procedure_id, h.price::float AS price, to_char(h.valid_from, 'YYYY-MM-DD') AS valid_from, h.amendment_id, a.number
       FROM coverage_price_history h JOIN insurer_price_amendments a ON a.id = h.amendment_id
      WHERE h.insurer_id = $1 ORDER BY h.valid_from`, [insurerId]);
  return {
    convenio: { id: i.id, nome: i.name }, hoje,
    precos: regras.map((r) => {
      const hs = hist.filter((h: any) => h.procedure_id === r.procedure_id && h.plan_id === r.plan_id);
      const proximo = hs.find((h: any) => h.valid_from > hoje);
      return { procedimento_id: r.procedure_id, codigo: r.proc_code, procedimento: r.proc_name, plano_id: r.plan_id, plano: r.plan_name,
               preco_base: baseDe(r), preco_hoje: r2(precoNaData(baseDe(r), hs, hoje)),
               proximo: proximo ? { vigencia: proximo.valid_from, preco: proximo.price, aditivo: proximo.number } : null,
               historico: hs.map((h: any) => ({ vigencia: h.valid_from, preco: h.price, aditivo: h.number })) };
    }),
  };
}

/** Preço vigente de uma regra na data do atendimento (data no fuso do hospital); null se não há histórico até a data. */
export const PRECO_VIGENTE_SQL = (regra: string, data: string) =>
  `(SELECT h.price FROM coverage_price_history h WHERE h.insurer_id = ${regra}.insurer_id AND h.plan_id IS NOT DISTINCT FROM ${regra}.plan_id
       AND h.procedure_id = ${regra}.procedure_id AND h.valid_from <= ${data} ORDER BY h.valid_from DESC LIMIT 1)`;
