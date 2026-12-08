/**
 * Laboratório de análises clínicas (ADR-030).
 *  - catálogo de analitos por exame, com faixa de referência e valores críticos (o admin mantém; há um catálogo padrão para revisar);
 *  - pedido (médico solicitante) → coleta → resultados (sinalização automática) → liberação por outra pessoa;
 *  - valor crítico só libera depois de comunicado a alguém com confirmação da leitura de volta;
 *  - hemograma e creatinina liberados nos últimos 7 dias alimentam a prescrição de quimioterapia.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

type Padrao = [exam: string, examName: string, code: string, name: string, unit: string, dec: number,
               refLow: number | null, refHigh: number | null, critLow: number | null, critHigh: number | null];
/** Valores de referência usuais de adulto: ponto de partida, o laboratório revisa conforme o próprio método. */
export const CATALOGO_PADRAO: Padrao[] = [
  ['HEMOGRAMA', 'Hemograma', 'HB', 'Hemoglobina', 'g/dL', 1, 12, 16, 7, 20],
  ['HEMOGRAMA', 'Hemograma', 'HT', 'Hematócrito', '%', 1, 36, 48, 20, 60],
  ['HEMOGRAMA', 'Hemograma', 'LEUC', 'Leucócitos', '/mm³', 0, 4000, 11000, 1000, 50000],
  ['HEMOGRAMA', 'Hemograma', 'NEUT', 'Neutrófilos', '/mm³', 0, 1500, 7500, 500, null],
  ['HEMOGRAMA', 'Hemograma', 'LINF', 'Linfócitos', '/mm³', 0, 1000, 4000, null, null],
  ['HEMOGRAMA', 'Hemograma', 'PLAQ', 'Plaquetas', '/mm³', 0, 150000, 450000, 20000, 1000000],
  ['CREATININA', 'Creatinina', 'CREAT', 'Creatinina', 'mg/dL', 2, 0.6, 1.2, null, 5],
  ['UREIA', 'Ureia', 'UREIA', 'Ureia', 'mg/dL', 0, 15, 45, null, 200],
  ['ELETROLITOS', 'Eletrólitos', 'NA', 'Sódio', 'mmol/L', 0, 135, 145, 120, 160],
  ['ELETROLITOS', 'Eletrólitos', 'K', 'Potássio', 'mmol/L', 1, 3.5, 5.1, 2.8, 6.2],
  ['ELETROLITOS', 'Eletrólitos', 'MG', 'Magnésio', 'mg/dL', 1, 1.6, 2.6, 1, null],
  ['HEPATICA', 'Função hepática', 'TGO', 'TGO (AST)', 'U/L', 0, 0, 40, null, null],
  ['HEPATICA', 'Função hepática', 'TGP', 'TGP (ALT)', 'U/L', 0, 0, 41, null, null],
  ['HEPATICA', 'Função hepática', 'BT', 'Bilirrubina total', 'mg/dL', 2, 0.2, 1.2, null, 15],
  ['HEPATICA', 'Função hepática', 'FA', 'Fosfatase alcalina', 'U/L', 0, 40, 129, null, null],
  ['GLICEMIA', 'Glicemia', 'GLI', 'Glicose', 'mg/dL', 0, 70, 99, 50, 400],
  ['MARCADORES', 'Marcadores tumorais', 'CEA', 'CEA', 'ng/mL', 1, 0, 5, null, null],
  ['MARCADORES', 'Marcadores tumorais', 'CA125', 'CA 125', 'U/mL', 1, 0, 35, null, null],
  ['MARCADORES', 'Marcadores tumorais', 'CA153', 'CA 15-3', 'U/mL', 1, 0, 31, null, null],
  ['MARCADORES', 'Marcadores tumorais', 'CA199', 'CA 19-9', 'U/mL', 1, 0, 37, null, null],
  ['MARCADORES', 'Marcadores tumorais', 'PSA', 'PSA total', 'ng/mL', 2, 0, 4, null, null],
];

const num = z.number().min(-100000).max(10000000);
const codigo = z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{1,20}$/, 'use letras, números e _');
export const analitoSchema = z.object({
  exame: codigo, exame_nome: z.string().trim().min(2).max(80), codigo, nome: z.string().trim().min(2).max(80),
  unidade: z.string().trim().min(1).max(20), casas: z.number().int().min(0).max(4).default(1), posicao: z.number().int().min(1).max(999).optional(),
  ref_min: num.optional(), ref_max: num.optional(), critico_min: num.optional(), critico_max: num.optional(),
});
export const analitoUpdateSchema = z.object({
  ref_min: num.nullable().optional(), ref_max: num.nullable().optional(), critico_min: num.nullable().optional(), critico_max: num.nullable().optional(),
  ativo: z.boolean().optional(),
}).refine((b) => Object.keys(b).length > 0, { message: 'Nada para alterar' });
export const pedidoSchema = z.object({
  atendimento: z.string().trim().min(3).max(40).optional(),
  prontuario: z.string().trim().min(1).max(40).optional(),
  solicitante_id: z.string().uuid(),
  exames: z.array(codigo).min(1).max(20),
  prioridade: z.enum(['rotina', 'urgente']).default('rotina'),
  observacao: z.string().trim().max(1000).optional(),
}).refine((b) => !!b.atendimento !== !!b.prontuario, { message: 'Informe o atendimento ou o prontuário (um dos dois)' });
export const resultadosSchema = z.object({ valores: z.record(codigo, num).refine((v) => Object.keys(v).length > 0, { message: 'Informe ao menos um valor' }) });
export const comunicacaoSchema = z.object({
  comunicado_a: z.string().trim().min(3).max(120),                // quem recebeu (nome e função)
  leitura_confirmada: z.boolean(),                                // repetiu o valor de volta
});
export const cancelamentoLabSchema = z.object({ motivo: z.string().trim().min(5).max(500) });
export const painelLabSchema = z.object({ situacao: z.enum(['abertos', 'liberados', 'todos']).default('abertos') });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const n = (x: any) => (x === null || x === undefined ? null : Number(x));

const analitoView = (a: any) => ({
  id: a.id, exame: a.exam_code, exame_nome: a.exam_name, codigo: a.code, nome: a.name, unidade: a.unit, casas: a.decimals, posicao: a.position,
  ref_min: n(a.ref_low), ref_max: n(a.ref_high), critico_min: n(a.critical_low), critico_max: n(a.critical_high), ativo: a.active,
});

export async function listarAnalitos(db: Db) {
  const { rows } = await db.query(`SELECT * FROM lab_analytes ORDER BY position, exam_code, code`);
  const exames = new Map<string, any>();
  for (const a of rows) {
    const e = exames.get(a.exam_code) ?? { codigo: a.exam_code, nome: a.exam_name, analitos: [] as any[] };
    e.analitos.push(analitoView(a)); exames.set(a.exam_code, e);
  }
  return { exames: [...exames.values()] };
}

export async function carregarPadrao(db: Db, ctx: Ctx) {
  let incluidos = 0;
  for (const [i, p] of CATALOGO_PADRAO.entries()) {
    const r = await db.query(
      `INSERT INTO lab_analytes (tenant_id, exam_code, exam_name, code, name, unit, decimals, ref_low, ref_high, critical_low, critical_high, position)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (tenant_id, code) DO NOTHING`,
      [ctx.tenantId, ...p, i + 1]);
    incluidos += r.rowCount ?? 0;
  }
  await audit(db, ctx, { entity: 'lab_analyte', entityId: ctx.tenantId, action: 'catalogo_padrao', diff: { incluidos } });
  return { incluidos, ...(await listarAnalitos(db)) };
}

export async function incluirAnalito(db: Db, ctx: Ctx, b: z.infer<typeof analitoSchema>) {
  const { rows: [x] } = await db.query(`SELECT 1 FROM lab_analytes WHERE code = $1`, [b.codigo]);
  if (x) throw new AppError(409, 'ANALITO_JA_EXISTE', `O analito ${b.codigo} já existe`);
  const { rows: [a] } = await db.query(
    `INSERT INTO lab_analytes (tenant_id, exam_code, exam_name, code, name, unit, decimals, position, ref_low, ref_high, critical_low, critical_high)
     VALUES ($1,$2,$3,$4,$5,$6,$7,coalesce($8, (SELECT coalesce(max(position), 0) + 1 FROM lab_analytes)),$9,$10,$11,$12) RETURNING *`,
    [ctx.tenantId, b.exame, b.exame_nome, b.codigo, b.nome, b.unidade, b.casas, b.posicao ?? null, b.ref_min ?? null, b.ref_max ?? null, b.critico_min ?? null, b.critico_max ?? null]);
  await audit(db, ctx, { entity: 'lab_analyte', entityId: a.id, action: 'cadastro', diff: b });
  return analitoView(a);
}

export async function atualizarAnalito(db: Db, ctx: Ctx, id: string, b: z.infer<typeof analitoUpdateSchema>) {
  const { rows: [a] } = await db.query(`SELECT * FROM lab_analytes WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw notFound('Analito');
  const v = (k: keyof typeof b, col: string) => (b[k] !== undefined ? b[k] : a[col]);
  const { rows: [x] } = await db.query(
    `UPDATE lab_analytes SET ref_low = $2, ref_high = $3, critical_low = $4, critical_high = $5, active = $6 WHERE id = $1 RETURNING *`,
    [id, v('ref_min', 'ref_low'), v('ref_max', 'ref_high'), v('critico_min', 'critical_low'), v('critico_max', 'critical_high'), b.ativo ?? a.active])
    .catch((e: any) => { if (e?.code === '23514') throw new AppError(422, 'FAIXA_INVALIDA', 'O mínimo de referência precisa ser menor que o máximo'); throw e; });
  await audit(db, ctx, { entity: 'lab_analyte', entityId: id, action: 'alteracao', diff: { antes: analitoView(a), depois: b } });
  return analitoView(x);
}

/** Sinalização do resultado pela faixa de referência e pelos valores críticos. */
export function sinalizar(v: number, a: { critical_low: any; critical_high: any; ref_low: any; ref_high: any }) {
  if (a.critical_low !== null && v < Number(a.critical_low)) return 'critico_baixo';
  if (a.critical_high !== null && v > Number(a.critical_high)) return 'critico_alto';
  if (a.ref_low !== null && v < Number(a.ref_low)) return 'baixo';
  if (a.ref_high !== null && v > Number(a.ref_high)) return 'alto';
  return 'normal';
}

const PEDIDO_SQL = `
  SELECT o.*, p.name AS paciente, p.medical_record AS prontuario, pr.name AS solicitante, a.protocol AS atendimento
    FROM lab_orders o JOIN patients p ON p.id = o.patient_id JOIN professionals pr ON pr.id = o.requester_id
    LEFT JOIN appointments a ON a.id = o.appointment_id`;

async function resultadosDe(db: Db, pedidos: any[]) {
  const m = new Map<string, any[]>();
  if (!pedidos.length) return m;
  const exames = [...new Set(pedidos.flatMap((o) => o.exams))];
  const [{ rows: analitos }, { rows: res }] = await Promise.all([
    db.query(`SELECT * FROM lab_analytes WHERE exam_code = ANY($1) ORDER BY position, exam_code, code`, [exames]),
    db.query(`SELECT * FROM lab_results WHERE order_id = ANY($1)`, [pedidos.map((o) => o.id)]),
  ]);
  for (const o of pedidos) {
    const linhas = analitos.filter((a: any) => o.exams.includes(a.exam_code) && (a.active || res.some((r: any) => r.order_id === o.id && r.analyte_id === a.id)))
      .map((a: any) => {
        const r = res.find((x: any) => x.order_id === o.id && x.analyte_id === a.id);
        return { analito_id: a.id, exame: a.exam_code, codigo: a.code, nome: a.name, unidade: a.unit, casas: a.decimals,
                 ref_min: n(a.ref_low), ref_max: n(a.ref_high), resultado_id: r?.id ?? null, valor: r ? Number(r.value) : null, sinal: r?.flag ?? null,
                 comunicacao: r?.communicated_at ? { a: r.communicated_to, em: r.communicated_at, por: r.communicated_by, leitura_confirmada: r.read_back } : null };
      });
    m.set(o.id, linhas);
  }
  return m;
}

const pedidoView = (o: any, linhas: any[]) => ({
  id: o.id, codigo: o.code, situacao: o.status, prioridade: o.priority, exames: o.exams, observacao: o.notes,
  paciente: { id: o.patient_id, nome: o.paciente, prontuario: o.prontuario }, atendimento: o.atendimento, solicitante: o.solicitante,
  solicitado: { por: o.requested_by, em: o.requested_at },
  coleta: o.collected_at ? { por: o.collected_by, em: o.collected_at, amostra: o.sample_id } : null,
  resultado: o.resulted_at ? { por: o.resulted_by, em: o.resulted_at } : null,
  liberacao: o.released_at ? { por: o.released_by, em: o.released_at } : null,
  cancelamento: o.cancelled_at ? { por: o.cancelled_by, em: o.cancelled_at, motivo: o.cancel_reason } : null,
  resultados: linhas,
  criticos_pendentes: linhas.filter((l) => l.sinal?.startsWith('critico') && !l.comunicacao).length,
  alterados: linhas.filter((l) => l.sinal && l.sinal !== 'normal').length,
});

export async function obterPedido(db: Db, ctx: Ctx, id: string) {
  const { rows: [o] } = await db.query(`${PEDIDO_SQL} WHERE o.id = $1`, [id]);
  if (!o) throw notFound('Pedido de exame');
  return pedidoView(o, (await resultadosDe(db, [o])).get(o.id) ?? []);
}

export async function solicitar(db: Db, ctx: Ctx, b: z.infer<typeof pedidoSchema>) {
  let patientId: string, apptId: string | null = null;
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT id, patient_id FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
    patientId = a.patient_id; apptId = a.id;
  } else {
    const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE medical_record = $1`, [b.prontuario]);
    if (!p) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', `Prontuário ${b.prontuario} não encontrado`);
    patientId = p.id;
  }
  const { rows: [med] } = await db.query(`SELECT kind, active FROM professionals WHERE id = $1`, [b.solicitante_id]);
  if (!med || !med.active || med.kind !== 'medico') throw new AppError(422, 'SOLICITANTE_INVALIDO', 'O solicitante precisa ser um médico ativo');
  const exames = [...new Set(b.exames)];
  const { rows: ok } = await db.query(`SELECT DISTINCT exam_code FROM lab_analytes WHERE active AND exam_code = ANY($1)`, [exames]);
  const desconhecidos = exames.filter((e) => !ok.some((x: any) => x.exam_code === e));
  if (desconhecidos.length) throw new AppError(422, 'EXAME_DESCONHECIDO', `Exame sem analitos ativos no catálogo: ${desconhecidos.join(', ')}`, { desconhecidos });
  const ano = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone }).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `lb_${ano}`]);
  const code = `LB-${ano}-${String(k.value).padStart(6, '0')}`;
  const { rows: [o] } = await db.query(
    `INSERT INTO lab_orders (tenant_id, code, patient_id, appointment_id, requester_id, exams, priority, notes, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [ctx.tenantId, code, patientId, apptId, b.solicitante_id, exames, b.prioridade, b.observacao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'lab_order', entityId: o.id, action: 'solicitacao', newStatus: 'solicitado', diff: { codigo: code, exames, prioridade: b.prioridade } });
  return obterPedido(db, ctx, o.id);
}

async function pedidoParaAlterar(db: Db, id: string) {
  const { rows: [o] } = await db.query(`SELECT * FROM lab_orders WHERE id = $1 FOR UPDATE`, [id]);
  if (!o) throw notFound('Pedido de exame');
  return o;
}

export async function coletar(db: Db, ctx: Ctx, id: string) {
  const o = await pedidoParaAlterar(db, id);
  if (o.status !== 'solicitado') throw new AppError(422, 'SITUACAO_INVALIDA', `O pedido está ${o.status}`);
  await db.query(`UPDATE lab_orders SET status = 'coletado', collected_at = now(), collected_by = $2, sample_id = code WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'lab_order', entityId: id, action: 'coleta', oldStatus: 'solicitado', newStatus: 'coletado' });
  return obterPedido(db, ctx, id);
}

export async function lancarResultados(db: Db, ctx: Ctx, id: string, b: z.infer<typeof resultadosSchema>) {
  const o = await pedidoParaAlterar(db, id);
  if (!['coletado', 'em_analise'].includes(o.status))
    throw new AppError(422, o.status === 'liberado' ? 'LAUDO_LIBERADO' : 'SITUACAO_INVALIDA',
                       o.status === 'liberado' ? 'O laudo já foi liberado: não pode ser alterado' : `O pedido está ${o.status}: colete a amostra antes`);
  const codigos = Object.keys(b.valores);
  const { rows: analitos } = await db.query(`SELECT * FROM lab_analytes WHERE code = ANY($1) AND exam_code = ANY($2)`, [codigos, o.exams]);
  const fora = codigos.filter((c) => !analitos.some((a: any) => a.code === c));
  if (fora.length) throw new AppError(422, 'ANALITO_FORA_DO_PEDIDO', `Analito que não é dos exames do pedido: ${fora.join(', ')}`, { fora });
  const sinais: Record<string, string> = {};
  for (const a of analitos) {
    const v = b.valores[a.code], flag = sinalizar(v, a);
    sinais[a.code] = flag;
    // valor alterado depois de comunicado: a comunicação anterior deixa de valer
    await db.query(
      `INSERT INTO lab_results (tenant_id, order_id, analyte_id, value, flag) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (tenant_id, order_id, analyte_id) DO UPDATE SET value = EXCLUDED.value, flag = EXCLUDED.flag,
         communicated_to = CASE WHEN lab_results.value = EXCLUDED.value THEN lab_results.communicated_to END,
         communicated_at = CASE WHEN lab_results.value = EXCLUDED.value THEN lab_results.communicated_at END,
         communicated_by = CASE WHEN lab_results.value = EXCLUDED.value THEN lab_results.communicated_by END,
         read_back = CASE WHEN lab_results.value = EXCLUDED.value THEN lab_results.read_back END`,
      [ctx.tenantId, id, a.id, v, flag]);
  }
  await db.query(`UPDATE lab_orders SET status = 'em_analise', resulted_at = now(), resulted_by = $2 WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'lab_order', entityId: id, action: 'resultado', oldStatus: o.status, newStatus: 'em_analise', diff: { valores: b.valores, sinais } });
  return obterPedido(db, ctx, id);
}

export async function comunicarCritico(db: Db, ctx: Ctx, resultadoId: string, b: z.infer<typeof comunicacaoSchema>) {
  const { rows: [r] } = await db.query(
    `SELECT r.*, a.code, a.name, o.status AS order_status FROM lab_results r JOIN lab_analytes a ON a.id = r.analyte_id
       JOIN lab_orders o ON o.id = r.order_id WHERE r.id = $1 FOR UPDATE OF r`, [resultadoId]);
  if (!r) throw notFound('Resultado');
  if (!r.flag.startsWith('critico')) throw new AppError(422, 'NAO_E_CRITICO', `${r.name} não é valor crítico`);
  if (!b.leitura_confirmada)
    throw new AppError(422, 'LEITURA_NAO_CONFIRMADA', 'Peça a quem recebeu que repita o valor (leitura de volta) antes de registrar a comunicação');
  await db.query(`UPDATE lab_results SET communicated_to = $2, communicated_at = now(), communicated_by = $3, read_back = true WHERE id = $1`,
                 [resultadoId, b.comunicado_a, ator(ctx)]);
  await audit(db, ctx, { entity: 'lab_order', entityId: r.order_id, action: 'comunicacao_critico',
                         diff: { analito: r.code, valor: Number(r.value), sinal: r.flag, comunicado_a: b.comunicado_a } });
  return obterPedido(db, ctx, r.order_id);
}

export async function liberar(db: Db, ctx: Ctx, id: string) {
  const o = await pedidoParaAlterar(db, id);
  if (o.status !== 'em_analise') throw new AppError(422, 'SITUACAO_INVALIDA', `O pedido está ${o.status}`);
  if (o.resulted_by === ator(ctx)) throw new AppError(422, 'MESMO_RESPONSAVEL', 'Quem lançou os resultados não libera o laudo: peça a outra pessoa que confira');
  const linhas = (await resultadosDe(db, [o])).get(o.id) ?? [];
  const faltam = linhas.filter((l) => l.valor === null).map((l) => l.codigo);
  if (faltam.length) throw new AppError(422, 'RESULTADOS_INCOMPLETOS', `Faltam resultados: ${faltam.join(', ')}`, { faltam });
  const criticos = linhas.filter((l) => l.sinal?.startsWith('critico') && !l.comunicacao).map((l) => l.codigo);
  if (criticos.length) throw new AppError(422, 'CRITICO_NAO_COMUNICADO', `Valor crítico sem comunicação registrada: ${criticos.join(', ')}`, { criticos });
  await db.query(`UPDATE lab_orders SET status = 'liberado', released_at = now(), released_by = $2 WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'lab_order', entityId: id, action: 'liberacao', oldStatus: 'em_analise', newStatus: 'liberado' });
  return obterPedido(db, ctx, id);
}

export async function cancelarPedido(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelamentoLabSchema>) {
  const o = await pedidoParaAlterar(db, id);
  if (['liberado', 'cancelado'].includes(o.status)) throw new AppError(422, 'SITUACAO_INVALIDA', `O pedido está ${o.status}`);
  await db.query(`UPDATE lab_orders SET status = 'cancelado', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'lab_order', entityId: id, action: 'cancelamento', oldStatus: o.status, newStatus: 'cancelado', reason: b.motivo });
  return obterPedido(db, ctx, id);
}

export async function painelLaboratorio(db: Db, ctx: Ctx, q: z.infer<typeof painelLabSchema>) {
  const filtro = q.situacao === 'abertos' ? `o.status IN ('solicitado','coletado','em_analise')`
    : q.situacao === 'liberados' ? `o.status = 'liberado' AND o.released_at > now() - interval '30 days'` : `o.requested_at > now() - interval '30 days'`;
  const { rows } = await db.query(`${PEDIDO_SQL} WHERE ${filtro} ORDER BY (o.priority = 'urgente') DESC, o.requested_at LIMIT 300`);
  const res = await resultadosDe(db, rows);
  const pedidos = rows.map((o: any) => pedidoView(o, res.get(o.id) ?? []));
  const { rows: [m] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'solicitado')::int AS solicitados, count(*) FILTER (WHERE status = 'coletado')::int AS coletados,
            count(*) FILTER (WHERE status = 'em_analise')::int AS em_analise,
            count(*) FILTER (WHERE status = 'liberado' AND (released_at AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date)::int AS liberados_hoje,
            round(avg(extract(epoch FROM released_at - collected_at) / 60) FILTER (WHERE status = 'liberado' AND released_at > now() - interval '30 days'))::int AS tat_min
       FROM lab_orders`, [ctx.timezone]);
  const { rows: [c] } = await db.query(
    `SELECT count(*)::int AS n FROM lab_results r JOIN lab_orders o ON o.id = r.order_id
      WHERE r.flag LIKE 'critico%' AND r.communicated_at IS NULL AND o.status <> 'cancelado'`);
  return {
    situacao: q.situacao,
    resumo: { solicitados: m.solicitados, coletados: m.coletados, em_analise: m.em_analise, criticos_sem_comunicacao: c.n,
              liberados_hoje: m.liberados_hoje, tempo_medio_coleta_liberacao_min: m.tat_min },
    pedidos,
  };
}

/** Últimos valores liberados (até 7 dias) de hemograma e creatinina, para a prescrição de quimioterapia. */
export async function laboratorioRecente(db: Db, patientId: string) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (a.code) a.code, a.name, a.unit, r.value, r.flag, o.code AS pedido, o.released_at
       FROM lab_results r JOIN lab_analytes a ON a.id = r.analyte_id JOIN lab_orders o ON o.id = r.order_id
      WHERE o.patient_id = $1 AND o.status = 'liberado' AND o.released_at > now() - interval '7 days' AND a.code IN ('NEUT','PLAQ','HB','CREAT')
      ORDER BY a.code, o.released_at DESC`, [patientId]);
  return Object.fromEntries(rows.map((r: any) => [r.code, { nome: r.name, valor: Number(r.value), unidade: r.unit, sinal: r.flag, pedido: r.pedido, em: r.released_at }]));
}
