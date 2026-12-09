/**
 * BSC — Balanced Scorecard (ADR-046).
 *  - objetivo estratégico (admin) em uma das 4 perspectivas: financeira, clientes, processos internos, aprendizado e crescimento;
 *  - indicador (admin) do objetivo: fórmula, fonte, unidade, sentido (maior ou menor é melhor), periodicidade (mensal ou
 *    trimestral), linha de base, meta e tolerância (%) — a meta muda (admin, com motivo) sem reescrever o passado;
 *  - medição do período (equipe): guarda a meta e a tolerância da época e calcula o farol
 *      verde = meta atingida · amarelo = dentro da tolerância · vermelho = fora; vermelho exige análise crítica;
 *    um valor por período; correção só pelo admin, com motivo, guardando o valor anterior;
 *  - mapa estratégico: farol de cada indicador (última medição), de cada objetivo (o pior dos seus indicadores) e alertas:
 *    medição pendente do último período fechado, vermelho em 2 períodos seguidos e vermelho sem plano de ação ativo
 *    (plano do Planejamento com origem "indicador" e referência = código do indicador).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const num = (v: any) => (v == null ? null : Number(v));
const valor = z.number().finite().min(-1e9).max(1e9).refine((v) => Math.abs(v * 1e4 - Math.round(v * 1e4)) < 1e-6, 'no máximo 4 casas decimais');
const codigo = z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9.\-]{0,19}$/, 'use letras, números, ponto ou hífen (até 20)');

export const PERSPECTIVAS = ['financeira', 'clientes', 'processos', 'aprendizado'] as const;
const NOME_PERSPECTIVA: Record<string, string> = {
  financeira: 'Financeira', clientes: 'Clientes (pacientes)', processos: 'Processos internos', aprendizado: 'Aprendizado e crescimento',
};
const UNIDADES = ['percentual', 'numero', 'moeda', 'dias', 'horas', 'minutos'] as const;
const ORDEM: Record<string, number> = { vermelho: 3, amarelo: 2, verde: 1 };

export const objetivoSchema = z.object({
  codigo, perspectiva: z.enum(PERSPECTIVAS), titulo: texto(5, 160), descricao: texto(5, 1000).optional(), responsavel: texto(3, 120),
});
export const indicadorSchema = z.object({
  objetivo_id: z.string().uuid(), codigo, nome: texto(5, 160), formula: texto(5, 500), fonte: texto(3, 200),
  unidade: z.enum(UNIDADES), sentido: z.enum(['maior_melhor', 'menor_melhor']), periodicidade: z.enum(['mensal', 'trimestral']),
  linha_base: valor.optional(), meta: valor, tolerancia_pct: z.number().min(0).max(100).default(10), responsavel: texto(3, 120),
}).refine((b) => b.unidade !== 'percentual' || (b.meta >= 0 && b.meta <= 100), { message: 'meta percentual entre 0 e 100', path: ['meta'] });
export const metaSchema = z.object({ meta: valor, tolerancia_pct: z.number().min(0).max(100).optional(), motivo: texto(10, 500) });
export const medicaoSchema = z.object({
  periodo: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use AAAA-MM'), valor, analise: texto(20, 2000).optional(),
});
export const correcaoSchema = z.object({ valor, motivo: texto(10, 500), analise: texto(20, 2000).optional() });
export const motivoSchema = z.object({ motivo: texto(10, 500) });

/** Farol do valor contra a meta: verde atingiu, amarelo dentro da tolerância, vermelho fora. */
export function farol(v: number, meta: number, tolPct: number, sentido: string) {
  const margem = (Math.abs(meta) * tolPct) / 100;
  if (sentido === 'maior_melhor') return v >= meta ? 'verde' : v >= meta - margem - 1e-9 ? 'amarelo' : 'vermelho';
  return v <= meta ? 'verde' : v <= meta + margem + 1e-9 ? 'amarelo' : 'vermelho';
}
/** % de atingimento da meta (100 = na meta); nulo quando a divisão não faz sentido. */
function atingimento(v: number, meta: number, sentido: string) {
  const r = sentido === 'maior_melhor' ? (meta > 0 ? v / meta : null) : (v > 0 ? meta / v : v === 0 && meta >= 0 ? 1 : null);
  return r == null || r < 0 ? null : Math.round(r * 1000) / 10;
}
/** Último período fechado e o período corrente (AAAA-MM-01) conforme a periodicidade. */
function periodos(hoje: string, periodicidade: string) {
  const ano = Number(hoje.slice(0, 4)), mes = Number(hoje.slice(5, 7));
  const ini = periodicidade === 'mensal' ? mes : mes - ((mes - 1) % 3);
  const passo = periodicidade === 'mensal' ? 1 : 3;
  const f = (a: number, m: number) => `${a}-${String(m).padStart(2, '0')}-01`;
  const fm = ini - passo;
  return { corrente: f(ano, ini), fechado: fm >= 1 ? f(ano, fm) : f(ano - 1, fm + 12) };
}

function medicaoView(m: any, sentido: string) {
  return {
    id: m.id, periodo: ymd(m.period)!.slice(0, 7), valor: num(m.value), meta: num(m.target), tolerancia_pct: num(m.tolerance_pct),
    farol: m.status, atingimento_pct: atingimento(Number(m.value), Number(m.target), sentido), analise: m.analysis,
    registrado: { por: m.recorded_by, em: m.recorded_at },
    correcao: m.corrected_at ? { por: m.corrected_by, em: m.corrected_at, motivo: m.correction_reason, valor_anterior: num(m.previous_value) } : null,
  };
}

async function planosDoIndicador(db: Db, codigos: string[]) {
  if (!codigos.length) return new Map<string, any[]>();
  const { rows } = await db.query(
    `SELECT id, code, title, upper(origin_ref) AS ref FROM action_plans WHERE status = 'ativo' AND origin = 'indicador' AND upper(origin_ref) = ANY($1)`, [codigos]);
  const m = new Map<string, any[]>();
  for (const r of rows) m.set(r.ref, [...(m.get(r.ref) ?? []), { id: r.id, codigo: r.code, titulo: r.title }]);
  return m;
}

function indicadorView(i: any, ms: any[], hoje: string, planos: any[]) {
  const serie = ms.map((m) => medicaoView(m, i.direction)); // da mais recente para a mais antiga
  const ult = serie[0] ?? null, ant = serie[1] ?? null;
  const { fechado, corrente } = periodos(hoje, i.frequency);
  const criadoAntes = ymd(i.created_local)! < corrente;
  const pendente = i.active && criadoAntes && !serie.some((m) => `${m.periodo}-01` === fechado);
  let tendencia: string | null = null;
  if (ult && ant) {
    const d = ult.valor! - ant.valor!;
    tendencia = Math.abs(d) < 1e-9 ? 'estavel' : (d > 0) === (i.direction === 'maior_melhor') ? 'melhorou' : 'piorou';
  }
  const vermelhoSeguido = serie.length >= 2 && serie[0].farol === 'vermelho' && serie[1].farol === 'vermelho';
  return {
    id: i.id, codigo: i.code, objetivo_id: i.objective_id, nome: i.name, formula: i.formula, fonte: i.source, unidade: i.unit,
    sentido: i.direction, periodicidade: i.frequency, linha_base: num(i.baseline), meta: num(i.target), tolerancia_pct: num(i.tolerance_pct),
    responsavel: i.owner, ativo: i.active, motivo_inativacao: i.inactive_reason,
    ultima: ult, tendencia, farol: ult?.farol ?? null,
    alertas: { medicao_pendente: pendente ? fechado.slice(0, 7) : null, vermelho_seguido: vermelhoSeguido,
               vermelho_sem_plano: ult?.farol === 'vermelho' && i.active && planos.length === 0 },
    planos_de_acao: planos, serie,
  };
}

async function carregarIndicadores(db: Db, ctx: Ctx, where: string, args: any[], limite = 12) {
  const hoje = hojeDe(ctx);
  const { rows: is } = await db.query(
    `SELECT *, (created_at AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date AS created_local
       FROM bsc_indicators WHERE ${where} ORDER BY code`, args);
  const { rows: ms } = await db.query(
    `SELECT * FROM (SELECT m.*, row_number() OVER (PARTITION BY indicator_id ORDER BY period DESC) AS rn FROM bsc_measurements m WHERE indicator_id = ANY($1)) x
      WHERE rn <= $2 ORDER BY period DESC`, [is.map((i: any) => i.id), limite]);
  const planos = await planosDoIndicador(db, is.map((i: any) => String(i.code).toUpperCase()));
  return is.map((i: any) => indicadorView(i, ms.filter((m: any) => m.indicator_id === i.id), hoje, planos.get(String(i.code).toUpperCase()) ?? []));
}

export async function obterIndicador(db: Db, ctx: Ctx, id: string) {
  const [i] = await carregarIndicadores(db, ctx, 'id = $1', [id], 36);
  if (!i) throw notFound('Indicador');
  const { rows: [o] } = await db.query(`SELECT code, title, perspective FROM bsc_objectives WHERE id = $1`, [i.objetivo_id]);
  return { ...i, objetivo: { id: i.objetivo_id, codigo: o.code, titulo: o.title, perspectiva: o.perspective } };
}

export async function criarObjetivo(db: Db, ctx: Ctx, b: z.infer<typeof objetivoSchema>) {
  const { rows: [o] } = await db.query(
    `INSERT INTO bsc_objectives (tenant_id, code, perspective, title, description, owner, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, code) DO NOTHING RETURNING id`,
    [ctx.tenantId, b.codigo, b.perspectiva, b.titulo, b.descricao ?? null, b.responsavel, ator(ctx)]);
  if (!o) throw new AppError(409, 'CODIGO_EM_USO', `Já existe objetivo com o código ${b.codigo}`);
  await audit(db, ctx, { entity: 'bsc_objective', entityId: o.id, action: 'inclusao', diff: b });
  return { id: o.id, ...b };
}

export async function criarIndicador(db: Db, ctx: Ctx, b: z.infer<typeof indicadorSchema>) {
  const { rows: [o] } = await db.query(`SELECT id, active FROM bsc_objectives WHERE id = $1`, [b.objetivo_id]);
  if (!o) throw notFound('Objetivo');
  if (!o.active) throw new AppError(409, 'OBJETIVO_INATIVO', 'O objetivo está inativo');
  const { rows: [i] } = await db.query(
    `INSERT INTO bsc_indicators (tenant_id, objective_id, code, name, formula, unit, direction, frequency, baseline, target, tolerance_pct, source, owner, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (tenant_id, code) DO NOTHING RETURNING id`,
    [ctx.tenantId, b.objetivo_id, b.codigo, b.nome, b.formula, b.unidade, b.sentido, b.periodicidade, b.linha_base ?? null, b.meta, b.tolerancia_pct,
     b.fonte, b.responsavel, ator(ctx)]);
  if (!i) throw new AppError(409, 'CODIGO_EM_USO', `Já existe indicador com o código ${b.codigo}`);
  await audit(db, ctx, { entity: 'bsc_indicator', entityId: i.id, action: 'inclusao', diff: b });
  return obterIndicador(db, ctx, i.id);
}

async function indicadorAtivo(db: Db, id: string) {
  const { rows: [i] } = await db.query(`SELECT * FROM bsc_indicators WHERE id = $1 FOR UPDATE`, [id]);
  if (!i) throw notFound('Indicador');
  if (!i.active) throw new AppError(409, 'INDICADOR_INATIVO', `O indicador ${i.code} está inativo`);
  return i;
}

export async function alterarMeta(db: Db, ctx: Ctx, id: string, b: z.infer<typeof metaSchema>) {
  const i = await indicadorAtivo(db, id);
  if (i.unit === 'percentual' && (b.meta < 0 || b.meta > 100)) throw new AppError(422, 'META_INVALIDA', 'Meta percentual entre 0 e 100');
  const tol = b.tolerancia_pct ?? Number(i.tolerance_pct);
  if (Number(i.target) === b.meta && Number(i.tolerance_pct) === tol) throw new AppError(422, 'META_IGUAL', 'A meta e a tolerância já são essas');
  await db.query(`UPDATE bsc_indicators SET target = $2, tolerance_pct = $3 WHERE id = $1`, [id, b.meta, tol]);
  await audit(db, ctx, { entity: 'bsc_indicator', entityId: id, action: 'meta', reason: b.motivo,
                         diff: { de: { meta: Number(i.target), tolerancia_pct: Number(i.tolerance_pct) }, para: { meta: b.meta, tolerancia_pct: tol } } });
  return obterIndicador(db, ctx, id);
}

export async function inativar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  await indicadorAtivo(db, id);
  await db.query(`UPDATE bsc_indicators SET active = false, inactive_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await audit(db, ctx, { entity: 'bsc_indicator', entityId: id, action: 'inativacao', reason: b.motivo });
  return obterIndicador(db, ctx, id);
}

export async function registrarMedicao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof medicaoSchema>) {
  const i = await indicadorAtivo(db, id);
  const periodo = `${b.periodo}-01`;
  if (periodo > `${hojeDe(ctx).slice(0, 7)}-01`) throw new AppError(422, 'PERIODO_FUTURO', 'O período ainda não começou');
  if (i.frequency === 'trimestral' && ![1, 4, 7, 10].includes(Number(b.periodo.slice(5, 7))))
    throw new AppError(422, 'PERIODO_TRIMESTRAL', 'Indicador trimestral: informe o 1º mês do trimestre (01, 04, 07 ou 10)');
  const cor = farol(b.valor, Number(i.target), Number(i.tolerance_pct), i.direction);
  if (cor === 'vermelho' && !b.analise) throw new AppError(422, 'ANALISE_OBRIGATORIA', 'Fora da meta e da tolerância: registre a análise crítica (causa e o que será feito)');
  const { rows: [m] } = await db.query(
    `INSERT INTO bsc_measurements (tenant_id, indicator_id, period, value, target, tolerance_pct, status, analysis, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id, indicator_id, period) DO NOTHING RETURNING id`,
    [ctx.tenantId, id, periodo, b.valor, i.target, i.tolerance_pct, cor, b.analise ?? null, ator(ctx)]);
  if (!m) throw new AppError(409, 'PERIODO_JA_MEDIDO', `O período ${b.periodo} já tem medição: peça a correção ao admin`);
  await audit(db, ctx, { entity: 'bsc_measurement', entityId: m.id, action: 'inclusao', newStatus: cor, diff: { indicador: i.code, ...b } });
  return obterIndicador(db, ctx, id);
}

export async function corrigirMedicao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof correcaoSchema>) {
  const { rows: [m] } = await db.query(
    `SELECT m.*, i.direction, i.code, i.active FROM bsc_measurements m JOIN bsc_indicators i ON i.id = m.indicator_id WHERE m.id = $1 FOR UPDATE OF m`, [id]);
  if (!m) throw notFound('Medição');
  if (Number(m.value) === b.valor) throw new AppError(422, 'VALOR_IGUAL', 'O valor é o mesmo já registrado');
  const cor = farol(b.valor, Number(m.target), Number(m.tolerance_pct), m.direction);
  const analise = b.analise ?? m.analysis;
  if (cor === 'vermelho' && !analise) throw new AppError(422, 'ANALISE_OBRIGATORIA', 'Com o valor corrigido fica fora da meta: registre a análise crítica');
  await db.query(
    `UPDATE bsc_measurements SET previous_value = value, value = $2, status = $3, analysis = $4, corrected_by = $5, corrected_at = now(), correction_reason = $6 WHERE id = $1`,
    [id, b.valor, cor, analise, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'bsc_measurement', entityId: id, action: 'correcao', oldStatus: m.status, newStatus: cor, reason: b.motivo,
                         diff: { indicador: m.code, periodo: ymd(m.period)!.slice(0, 7), de: Number(m.value), para: b.valor } });
  return obterIndicador(db, ctx, m.indicator_id);
}

export async function mapa(db: Db, ctx: Ctx) {
  const { rows: os } = await db.query(`SELECT * FROM bsc_objectives WHERE active ORDER BY code`);
  const inds = await carregarIndicadores(db, ctx, 'active', [], 12);
  const objetivos = os.map((o: any) => {
    const is = inds.filter((i: any) => i.objetivo_id === o.id).map(({ serie, ...i }: any) => ({ ...i, serie: serie.slice(0, 12).reverse() }));
    const cores = is.map((i: any) => i.farol).filter(Boolean);
    const farolObj = cores.length ? cores.sort((a: string, b: string) => ORDEM[b] - ORDEM[a])[0] : null;
    return { id: o.id, codigo: o.code, perspectiva: o.perspective, titulo: o.title, descricao: o.description, responsavel: o.owner, farol: farolObj, indicadores: is };
  });
  const conta = (f: string | null) => inds.filter((i: any) => i.farol === f).length;
  return {
    resumo: { objetivos: objetivos.length, indicadores: inds.length, verde: conta('verde'), amarelo: conta('amarelo'), vermelho: conta('vermelho'),
              sem_medicao: conta(null), medicao_pendente: inds.filter((i: any) => i.alertas.medicao_pendente).length,
              vermelho_sem_plano: inds.filter((i: any) => i.alertas.vermelho_sem_plano).length },
    perspectivas: PERSPECTIVAS.map((p) => ({ perspectiva: p, nome: NOME_PERSPECTIVA[p], objetivos: objetivos.filter((o: any) => o.perspectiva === p) })),
    alertas: inds.filter((i: any) => i.alertas.medicao_pendente || i.alertas.vermelho_seguido || i.alertas.vermelho_sem_plano)
      .map((i: any) => ({ id: i.id, codigo: i.codigo, nome: i.nome, responsavel: i.responsavel, farol: i.farol, ...i.alertas })),
  };
}
