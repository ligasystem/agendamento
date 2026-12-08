/**
 * Glosas e recursos: o faturamento registra a glosa do demonstrativo da operadora (total ou parcial) num atendimento
 * já faturado, recorre dentro do prazo e registra a decisão (revertida, mantida ou parcial) ou aceita a glosa.
 * O painel soma glosado, recuperado, perdido e em disputa, por convênio e por categoria.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { fmtLocal } from '../lib/format.js';
import { audit } from './audit.js';

/** Prazo de recurso padrão (dias corridos após o demonstrativo); o contrato manda: settings.glosa_appeal_days. */
export const PRAZO_RECURSO_PADRAO = 30;

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const valor = z.number().positive().max(10_000_000).multipleOf(0.01);

export const glosaSchema = z.object({
  atendimento: z.string().trim().min(3).max(60),                 // protocolo do agendamento ou nº da guia TISS
  categoria: z.enum(['administrativa', 'tecnica', 'linear']),
  codigo_tiss: z.string().regex(/^\d{4}$/, 'código de glosa com 4 dígitos').optional(),
  motivo: z.string().trim().min(3).max(500),
  valor,
  data_demonstrativo: dia.optional(),                             // padrão: hoje
  prazo_recurso: dia.optional(),                                  // padrão: demonstrativo + prazo do contrato
});
export const recursoSchema = z.object({
  justificativa: z.string().trim().min(10, 'descreva a justificativa do recurso').max(4000),
  protocolo_operadora: z.string().trim().max(60).optional(),
});
export const aceiteSchema = z.object({ motivo: z.string().trim().min(3).max(500) });
export const decisaoSchema = z.object({
  resultado: z.enum(['revertida', 'mantida', 'parcial']),
  valor_recuperado: valor.optional(),
  observacao: z.string().trim().max(1000).optional(),
}).refine((b) => b.resultado !== 'parcial' || b.valor_recuperado !== undefined, 'parcial: informe o valor recuperado');
export const listaGlosasSchema = z.object({
  situacao: z.enum(['abertas', 'aguardando_recurso', 'recorridas', 'encerradas', 'todas']).default('abertas'),
  convenio_id: z.string().uuid().optional(),
  de: dia.optional(), ate: dia.optional(),
});

const SITUACOES: Record<string, string[]> = {
  abertas: ['aberta', 'recorrida'], aguardando_recurso: ['aberta'], recorridas: ['recorrida'], encerradas: ['revertida', 'mantida', 'parcial', 'aceita'],
};
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const hojeLocal = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;

const SELECT = `
  SELECT g.*, to_char(g.statement_date, 'YYYY-MM-DD') AS demonstrativo, to_char(g.appeal_deadline, 'YYYY-MM-DD') AS prazo,
         i.name AS convenio, a.protocol, a.start_at, p.name AS paciente, p.medical_record AS prontuario, pr.name AS procedimento,
         f.guide_number, f.amount_expected
    FROM claim_denials g
    JOIN insurers i ON i.id = g.insurer_id
    JOIN financial_records f ON f.id = g.financial_record_id
    JOIN appointments a ON a.id = f.appointment_id
    JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id`;

function visao(g: any, ctx: Ctx, hoje: string) {
  const dias = Math.round((Date.parse(g.prazo) - Date.parse(hoje)) / 864e5);
  const alertas: string[] = [];
  if (g.status === 'aberta') {
    if (dias < 0) alertas.push('Prazo de recurso vencido: aceite a glosa ou registre o recurso já enviado');
    else if (dias <= 5) alertas.push(dias === 0 ? 'Prazo de recurso vence hoje' : `Prazo de recurso vence em ${dias} dia(s)`);
  }
  return {
    id: g.id, situacao: g.status, categoria: g.category, codigo_tiss: g.tiss_code, motivo: g.reason,
    valor: Number(g.amount), valor_recuperado: num(g.recovered_amount),
    data_demonstrativo: g.demonstrativo, prazo_recurso: g.prazo, dias_para_prazo: g.status === 'aberta' ? dias : null, alertas,
    convenio: { id: g.insurer_id, nome: g.convenio },
    atendimento: { protocolo: g.protocol, data: fmtLocal(g.start_at, ctx.timezone), paciente: g.paciente, prontuario: g.prontuario,
                   procedimento: g.procedimento, guia: g.guide_number, valor_faturado: num(g.amount_expected) },
    recurso: g.appealed_at ? { justificativa: g.appeal_text, protocolo_operadora: g.appeal_protocol, em: fmtLocal(g.appealed_at, ctx.timezone), por: g.appealed_by } : null,
    decisao: g.decided_at ? { em: fmtLocal(g.decided_at, ctx.timezone), por: g.decided_by, observacao: g.decision_notes } : null,
    registrada_por: g.created_by, registrada_em: fmtLocal(g.created_at, ctx.timezone),
  };
}

/** Quanto ficou perdido de uma glosa encerrada. */
const perdido = (g: { situacao: string; valor: number; valor_recuperado: number | null }) =>
  g.situacao === 'aceita' || g.situacao === 'mantida' ? g.valor : g.situacao === 'parcial' ? g.valor - (g.valor_recuperado ?? 0) : 0;

export async function listarGlosas(db: Db, ctx: Ctx, q: z.infer<typeof listaGlosasSchema>) {
  const hoje = hojeLocal(ctx);
  const abertas = ['abertas', 'aguardando_recurso', 'recorridas'].includes(q.situacao);
  const de = q.de ?? new Date(Date.parse(hoje) - (abertas ? 365 : 90) * 864e5).toISOString().slice(0, 10);
  const ate = q.ate ?? hoje;
  const { rows } = await db.query(`${SELECT}
     WHERE g.statement_date BETWEEN $1::date AND $2::date AND ($3::uuid IS NULL OR g.insurer_id = $3)
     ORDER BY CASE WHEN g.status = 'aberta' THEN 0 WHEN g.status = 'recorrida' THEN 1 ELSE 2 END, g.appeal_deadline, g.created_at DESC`,
    [de, ate, q.convenio_id ?? null]);
  const todas = rows.map((g: any) => visao(g, ctx, hoje));
  // painel do período (todas as situações), para medir a recuperação
  const soma = (xs: typeof todas, f: (g: (typeof todas)[number]) => number) => Math.round(xs.reduce((s, g) => s + f(g), 0) * 100) / 100;
  const decididas = todas.filter((g) => ['revertida', 'mantida', 'parcial'].includes(g.situacao));
  const resumoDe = (xs: typeof todas) => ({
    quantidade: xs.length, glosado: soma(xs, (g) => g.valor), recuperado: soma(xs, (g) => g.valor_recuperado ?? 0),
    perdido: soma(xs, perdido), em_disputa: soma(xs.filter((g) => ['aberta', 'recorrida'].includes(g.situacao)), (g) => g.valor),
  });
  const porConvenio = [...new Map(todas.map((g) => [g.convenio.id, g.convenio.nome])).entries()]
    .map(([id, nome]) => ({ id, nome, ...resumoDe(todas.filter((g) => g.convenio.id === id)) })).sort((a, b) => b.glosado - a.glosado);
  const porCategoria = ['administrativa', 'tecnica', 'linear'].map((c) => ({ categoria: c, ...resumoDe(todas.filter((g) => g.categoria === c)) }));
  const recDecid = soma(decididas, (g) => g.valor_recuperado ?? 0), totDecid = soma(decididas, (g) => g.valor);
  const convenios = (await db.query(`SELECT id, name AS nome FROM insurers WHERE active AND kind IN ('convenio','sus') ORDER BY name`)).rows;
  return {
    periodo: { de, ate }, prazo_recurso_dias: Number((ctx.settings as any).glosa_appeal_days ?? PRAZO_RECURSO_PADRAO),
    resumo: { ...resumoDe(todas), taxa_recuperacao_recursos: totDecid ? Math.round((recDecid / totDecid) * 1000) / 10 : null,
              prazos_vencendo: todas.filter((g) => g.situacao === 'aberta' && g.dias_para_prazo! <= 5).length },
    por_convenio: porConvenio, por_categoria: porCategoria, convenios,
    glosas: q.situacao === 'todas' ? todas : todas.filter((g) => SITUACOES[q.situacao].includes(g.situacao)),
  };
}

/** Partes do valor faturado de um atendimento ($1 = registro financeiro): pago (demonstrativos não estornados),
 *  glosa retida (glosado − recuperado; em disputa conta inteira) e em disputa (glosa aberta ou recorrida). */
export const partesDoFaturado = (f = 'f') => `
  ${f}.amount_expected AS faturado,
  coalesce((SELECT sum(pi.paid_amount) FROM insurer_payment_items pi JOIN insurer_payments ip ON ip.id = pi.payment_id
             WHERE pi.financial_record_id = ${f}.id AND ip.status = 'registrado'), 0) AS pago,
  coalesce((SELECT sum(g.amount - coalesce(g.recovered_amount, 0)) FROM claim_denials g WHERE g.financial_record_id = ${f}.id), 0) AS glosa_retida,
  coalesce((SELECT sum(g.amount) FROM claim_denials g WHERE g.financial_record_id = ${f}.id AND g.status IN ('aberta','recorrida')), 0) AS em_disputa`;
/** Saldo a receber = faturado − pago − glosa retida. */
export async function saldoAReceber(db: Db, financialRecordId: string) {
  const { rows: [r] } = await db.query(`SELECT ${partesDoFaturado('f')} FROM financial_records f WHERE f.id = $1`, [financialRecordId]);
  return Math.round((Number(r.faturado) - Number(r.pago) - Number(r.glosa_retida)) * 100) / 100;
}

async function obter(db: Db, id: string, lock = false) {
  const { rows: [g] } = await db.query(`${SELECT} WHERE g.id = $1${lock ? ' FOR UPDATE OF g' : ''}`, [id]);
  if (!g) throw notFound('Glosa');
  return g;
}
export async function obterGlosa(db: Db, ctx: Ctx, id: string) { return visao(await obter(db, id), ctx, hojeLocal(ctx)); }

export async function registrarGlosa(db: Db, ctx: Ctx, b: z.infer<typeof glosaSchema>) {
  const { rows } = await db.query(
    `SELECT f.id, f.status, f.amount_expected, f.insurer_id, i.kind, a.protocol
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id LEFT JOIN insurers i ON i.id = f.insurer_id
      WHERE a.protocol = upper($1) OR f.guide_number = $1 FOR UPDATE OF f`, [b.atendimento]);
  if (!rows.length) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', 'Nenhum atendimento com esse protocolo ou número de guia');
  if (rows.length > 1) throw new AppError(409, 'ATENDIMENTO_AMBIGUO', 'Mais de um atendimento com essa guia: informe o protocolo');
  const f = rows[0];
  if (!f.insurer_id || !['convenio', 'sus'].includes(f.kind)) throw new AppError(422, 'SEM_CONVENIO', 'Glosa só existe em atendimento de convênio ou SUS');
  if (f.status !== 'faturado') throw new AppError(422, 'NAO_FATURADO', `O atendimento ${f.protocol} ainda não foi faturado`);
  const saldo = await saldoAReceber(db, f.id);
  if (b.valor > saldo + 0.001) {
    throw new AppError(422, 'VALOR_ACIMA_DO_FATURADO', `A glosa passa do saldo do atendimento: restam R$ ${saldo.toFixed(2).replace('.', ',')} sem pagamento nem glosa`);
  }
  const demonstrativo = b.data_demonstrativo ?? hojeLocal(ctx);
  if (demonstrativo > hojeLocal(ctx)) throw new AppError(422, 'DATA_FUTURA', 'A data do demonstrativo não pode ser futura');
  const dias = Number((ctx.settings as any).glosa_appeal_days ?? PRAZO_RECURSO_PADRAO);
  const prazo = b.prazo_recurso ?? new Date(Date.parse(demonstrativo) + dias * 864e5).toISOString().slice(0, 10);
  if (prazo < demonstrativo) throw new AppError(422, 'PRAZO_INVALIDO', 'O prazo de recurso não pode ser antes do demonstrativo');
  const { rows: [g] } = await db.query(
    `INSERT INTO claim_denials (tenant_id, financial_record_id, insurer_id, category, tiss_code, reason, amount, statement_date, appeal_deadline, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [ctx.tenantId, f.id, f.insurer_id, b.categoria, b.codigo_tiss ?? null, b.motivo, b.valor, demonstrativo, prazo, ator(ctx)]);
  await audit(db, ctx, { entity: 'claim_denial', entityId: g.id, action: 'registro', newStatus: 'aberta',
                         diff: { protocolo: f.protocol, categoria: b.categoria, codigo_tiss: b.codigo_tiss ?? null, valor: b.valor, prazo } });
  return obterGlosa(db, ctx, g.id);
}

export async function recorrerGlosa(db: Db, ctx: Ctx, id: string, b: z.infer<typeof recursoSchema>) {
  const g = await obter(db, id, true);
  if (g.status !== 'aberta') throw new AppError(409, 'GLOSA_NAO_ABERTA', `A glosa já está ${g.status}`);
  if (g.prazo < hojeLocal(ctx)) throw new AppError(422, 'PRAZO_RECURSO_VENCIDO', `O prazo de recurso venceu em ${g.prazo.split('-').reverse().join('/')}`);
  await db.query(`UPDATE claim_denials SET status = 'recorrida', appeal_text = $2, appeal_protocol = $3, appealed_at = now(), appealed_by = $4 WHERE id = $1`,
                 [id, b.justificativa, b.protocolo_operadora ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'claim_denial', entityId: id, action: 'recurso', oldStatus: 'aberta', newStatus: 'recorrida',
                         diff: { protocolo_operadora: b.protocolo_operadora ?? null } });
  return obterGlosa(db, ctx, id);
}

export async function aceitarGlosa(db: Db, ctx: Ctx, id: string, b: z.infer<typeof aceiteSchema>) {
  const g = await obter(db, id, true);
  if (g.status !== 'aberta') throw new AppError(409, 'GLOSA_NAO_ABERTA', `A glosa já está ${g.status}`);
  await db.query(`UPDATE claim_denials SET status = 'aceita', decision_notes = $2, decided_at = now(), decided_by = $3 WHERE id = $1`, [id, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'claim_denial', entityId: id, action: 'aceite', oldStatus: 'aberta', newStatus: 'aceita', reason: b.motivo });
  return obterGlosa(db, ctx, id);
}

export async function decidirRecurso(db: Db, ctx: Ctx, id: string, b: z.infer<typeof decisaoSchema>) {
  const g = await obter(db, id, true);
  if (g.status !== 'recorrida') throw new AppError(409, 'GLOSA_NAO_RECORRIDA', 'Só glosa com recurso enviado recebe decisão da operadora');
  const valorGlosa = Number(g.amount);
  const recuperado = b.resultado === 'revertida' ? valorGlosa : b.resultado === 'mantida' ? 0 : b.valor_recuperado!;
  if (b.resultado === 'parcial' && !(recuperado > 0 && recuperado < valorGlosa)) {
    throw new AppError(422, 'VALOR_RECUPERADO_INVALIDO', 'No resultado parcial, o valor recuperado fica entre zero e o valor da glosa');
  }
  await db.query(`UPDATE claim_denials SET status = $2, recovered_amount = $3, decision_notes = $4, decided_at = now(), decided_by = $5 WHERE id = $1`,
                 [id, b.resultado, recuperado, b.observacao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'claim_denial', entityId: id, action: 'decisao_recurso', oldStatus: 'recorrida', newStatus: b.resultado,
                         diff: { valor_glosa: valorGlosa, valor_recuperado: recuperado } });
  return obterGlosa(db, ctx, id);
}
