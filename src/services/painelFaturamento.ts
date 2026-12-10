/**
 * Painel do faturamento de convênios (ADR-067): o ciclo TISS numa tela só, por convênio.
 * Funil das contas faturadas no período: sem lote → em lote (gerado) → protocolado → com retorno (demonstrativo) → quitada,
 * com os valores faturado, pago, glosado, recuperado, perdido, em disputa e a receber; prazo médio de recebimento; e os
 * alertas do que está parado (conta sem lote, lote sem protocolo, glosa com prazo de recurso vencendo, recurso sem
 * protocolo, lote protocolado sem retorno, atendimento realizado travado na autorização). Só leitura, poucas consultas.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { DATA_CREDITO } from './fluxoCaixa.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const painelSchema = z.object({ de: dia.optional(), ate: dia.optional(), convenio_id: z.string().uuid().optional() });

/** Limites dos alertas, em dias. */
export const LIMITES = { sem_lote: 15, lote_sem_protocolo: 7, prazo_recurso: 5, recurso_sem_protocolo: 7, sem_retorno: 45 };
const ETAPAS = ['sem_lote', 'em_lote', 'protocolado', 'com_retorno', 'quitada'] as const;
type Etapa = (typeof ETAPAS)[number];
const r2 = (v: number) => Math.round(v * 100) / 100;

const CONTAS = `
  SELECT f.id, f.insurer_id, i.name AS convenio, a.protocol, p.name AS paciente, f.amount_expected::numeric AS faturado,
         ($1::date - (f.billed_at AT TIME ZONE $2)::date) AS dias,
         l.status AS lote_status, l.batch_number AS lote, ($1::date - (coalesce(l.protocol_date, (l.created_at AT TIME ZONE $2)::date))) AS dias_lote,
         coalesce(pg.pago, 0) AS pago, pg.ultimo_credito,
         coalesce(gl.glosado, 0) AS glosado, coalesce(gl.recuperado, 0) AS recuperado, coalesce(gl.perdido, 0) AS perdido,
         coalesce(gl.em_disputa, 0) AS em_disputa
    FROM financial_records f
    JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'convenio'
    JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id
    LEFT JOIN LATERAL (SELECT b.status, b.batch_number, b.protocol_date, b.created_at FROM tiss_batch_items it JOIN tiss_batches b ON b.id = it.batch_id
                        WHERE it.financial_record_id = f.id AND it.active AND it.complement_id IS NULL ORDER BY b.created_at DESC LIMIT 1) l ON true
    LEFT JOIN LATERAL (SELECT sum(pi.paid_amount) AS pago, max(ip.credit_date) AS ultimo_credito FROM insurer_payment_items pi
                         JOIN insurer_payments ip ON ip.id = pi.payment_id AND ip.status = 'registrado' WHERE pi.financial_record_id = f.id) pg ON true
    LEFT JOIN LATERAL (SELECT sum(g.amount) AS glosado, sum(coalesce(g.recovered_amount, 0)) AS recuperado,
                              sum(CASE WHEN g.status IN ('aceita','mantida') THEN g.amount WHEN g.status = 'parcial' THEN g.amount - g.recovered_amount ELSE 0 END) AS perdido,
                              sum(CASE WHEN g.status IN ('aberta','recorrida') THEN g.amount ELSE 0 END) AS em_disputa
                         FROM claim_denials g WHERE g.financial_record_id = f.id) gl ON true
   WHERE f.status = 'faturado' AND f.amount_expected > 0
     AND (f.billed_at AT TIME ZONE $2)::date BETWEEN $3::date AND $4::date AND ($5::uuid IS NULL OR f.insurer_id = $5)`;

function etapa(c: any): Etapa {
  const saldo = Number(c.faturado) - Number(c.pago) - (Number(c.glosado) - Number(c.recuperado));
  if (saldo <= 0.004 && Number(c.em_disputa) === 0) return 'quitada';
  if (Number(c.pago) > 0 || Number(c.glosado) > 0) return 'com_retorno';
  if (c.lote_status === 'protocolado') return 'protocolado';
  if (c.lote_status === 'gerado') return 'em_lote';
  return 'sem_lote';
}

export async function painel(db: Db, ctx: Ctx, q: z.infer<typeof painelSchema>) {
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  const de = q.de ?? new Date(Date.parse(hoje) - 180 * 864e5).toISOString().slice(0, 10), ate = q.ate ?? hoje;
  if (de > ate) throw new AppError(422, 'PERIODO_INVALIDO', 'A data inicial passa da final');
  const conv = q.convenio_id ?? null;
  const { rows } = await db.query(`${CONTAS} ORDER BY f.billed_at LIMIT 20000`, [hoje, ctx.timezone, de, ate, conv]);

  // por convênio: funil (quantidade e valor por etapa) e valores
  const vazio = () => ({
    contas: 0, faturado: 0, pago: 0, glosado: 0, recuperado: 0, perdido: 0, em_disputa: 0, a_receber: 0,
    etapas: Object.fromEntries(ETAPAS.map((e) => [e, { contas: 0, valor: 0 }])) as Record<Etapa, { contas: number; valor: number }>,
  });
  const total = vazio();
  const porConv = new Map<string, any>();
  const semLote: any[] = [], semRetorno: any[] = [];
  for (const c of rows) {
    const e = etapa(c);
    const v = { faturado: Number(c.faturado), pago: Number(c.pago), glosado: Number(c.glosado), recuperado: Number(c.recuperado),
                perdido: Number(c.perdido), em_disputa: Number(c.em_disputa) };
    const aReceber = Math.max(0, v.faturado - v.pago - (v.glosado - v.recuperado));
    for (const alvo of [total, porConv.get(c.insurer_id) ?? porConv.set(c.insurer_id, { id: c.insurer_id, nome: c.convenio, ...vazio() }).get(c.insurer_id)]) {
      alvo.contas++; alvo.faturado += v.faturado; alvo.pago += v.pago; alvo.glosado += v.glosado; alvo.recuperado += v.recuperado;
      alvo.perdido += v.perdido; alvo.em_disputa += v.em_disputa; alvo.a_receber += aReceber;
      alvo.etapas[e].contas++; alvo.etapas[e].valor += v.faturado;
    }
    const item = { protocolo: c.protocol, paciente: c.paciente, convenio: c.convenio, valor: v.faturado, dias: c.dias, lote: c.lote };
    if (e === 'sem_lote' && c.dias > LIMITES.sem_lote) semLote.push(item);
    if (e === 'protocolado' && c.dias_lote > LIMITES.sem_retorno) semRetorno.push({ ...item, dias: c.dias_lote });
  }
  const fechar = (x: any) => ({
    ...x, faturado: r2(x.faturado), pago: r2(x.pago), glosado: r2(x.glosado), recuperado: r2(x.recuperado), perdido: r2(x.perdido),
    em_disputa: r2(x.em_disputa), a_receber: r2(x.a_receber),
    taxa_glosa: x.faturado ? r2((x.glosado / x.faturado) * 100) : null,
    taxa_recuperacao: x.glosado - x.em_disputa > 0 ? r2((x.recuperado / (x.glosado - x.em_disputa)) * 100) : null,
    etapas: Object.fromEntries(ETAPAS.map((e) => [e, { contas: x.etapas[e].contas, valor: r2(x.etapas[e].valor) }])),
  });

  // prazo médio de recebimento (faturamento → crédito, pela data do banco quando conciliado), pelas contas pagas no período
  const { rows: prazos } = await db.query(
    `SELECT f.insurer_id, round(avg(${DATA_CREDITO()} - (f.billed_at AT TIME ZONE $1)::date))::int AS dias, count(DISTINCT f.id)::int AS contas
       FROM insurer_payment_items pi JOIN insurer_payments ip ON ip.id = pi.payment_id AND ip.status = 'registrado'
       JOIN financial_records f ON f.id = pi.financial_record_id JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'convenio'
      WHERE ${DATA_CREDITO()} BETWEEN $2::date AND $3::date AND ($4::uuid IS NULL OR f.insurer_id = $4)
      GROUP BY ROLLUP (f.insurer_id)`, [ctx.timezone, de, ate, conv]);
  const prazo = new Map(prazos.map((p) => [p.insurer_id ?? 'total', { dias: p.dias, contas: p.contas }]));

  // alertas que não dependem do período: lotes e recursos sem protocolo, glosas com prazo, atendimentos travados na autorização
  const { rows: [al] } = await db.query(
    `SELECT
       (SELECT coalesce(json_agg(x ORDER BY x.dias DESC), '[]') FROM (
          SELECT b.id, b.batch_number AS numero, i.name AS convenio, b.guide_count AS guias, b.total::float AS valor,
                 ($1::date - (b.created_at AT TIME ZONE $2)::date) AS dias
            FROM tiss_batches b JOIN insurers i ON i.id = b.insurer_id
           WHERE b.status = 'gerado' AND ($1::date - (b.created_at AT TIME ZONE $2)::date) > $3 AND ($6::uuid IS NULL OR b.insurer_id = $6)) x) AS lotes,
       (SELECT coalesce(json_agg(x ORDER BY x.dias DESC), '[]') FROM (
          SELECT r.id, r.appeal_number AS numero, i.name AS convenio, r.total::float AS valor, ($1::date - (r.created_at AT TIME ZONE $2)::date) AS dias
            FROM tiss_appeals r JOIN insurers i ON i.id = r.insurer_id
           WHERE r.status = 'gerado' AND ($1::date - (r.created_at AT TIME ZONE $2)::date) > $4 AND ($6::uuid IS NULL OR r.insurer_id = $6)) x) AS recursos,
       (SELECT coalesce(json_agg(x ORDER BY x.prazo), '[]') FROM (
          SELECT g.id, a.protocol AS protocolo, i.name AS convenio, g.amount::float AS valor, to_char(g.appeal_deadline, 'YYYY-MM-DD') AS prazo,
                 (g.appeal_deadline - $1::date) AS dias
            FROM claim_denials g JOIN insurers i ON i.id = g.insurer_id JOIN financial_records f ON f.id = g.financial_record_id
            JOIN appointments a ON a.id = f.appointment_id
           WHERE g.status = 'aberta' AND g.appeal_deadline - $1::date <= $5 AND ($6::uuid IS NULL OR g.insurer_id = $6)) x) AS glosas,
       (SELECT coalesce(json_agg(x ORDER BY x.dias DESC), '[]') FROM (
          SELECT a.protocol AS protocolo, p.name AS paciente, i.name AS convenio, f.amount_expected::float AS valor,
                 ($1::date - (a.start_at AT TIME ZONE $2)::date) AS dias, to_char(a.start_at AT TIME ZONE $2, 'YYYY-MM-DD') AS data
            FROM financial_records f JOIN appointments a ON a.id = f.appointment_id AND a.status = 'realizado'
            JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'convenio' JOIN patients p ON p.id = f.patient_id
           WHERE f.status = 'pendente_autorizacao' AND ($6::uuid IS NULL OR f.insurer_id = $6)) x) AS travados`,
    [hoje, ctx.timezone, LIMITES.lote_sem_protocolo, LIMITES.recurso_sem_protocolo, LIMITES.prazo_recurso, conv]);

  const travados = al.travados as any[];
  return {
    periodo: { de, ate }, limites: LIMITES,
    total: { ...fechar(total), prazo_medio_recebimento: prazo.get('total') ?? null },
    por_convenio: [...porConv.values()].map((c) => ({ ...fechar(c), prazo_medio_recebimento: prazo.get(c.id) ?? null }))
      .sort((a, b) => b.a_receber - a.a_receber),
    alertas: {
      sem_lote: { contas: semLote.length, valor: r2(semLote.reduce((s, x) => s + x.valor, 0)), itens: semLote.sort((a, b) => b.dias - a.dias).slice(0, 50) },
      lotes_sem_protocolo: al.lotes, recursos_sem_protocolo: al.recursos,
      glosas_prazo: al.glosas,
      sem_retorno: { contas: semRetorno.length, valor: r2(semRetorno.reduce((s, x) => s + x.valor, 0)), itens: semRetorno.sort((a, b) => b.dias - a.dias).slice(0, 50) },
      travados_autorizacao: { contas: travados.length, valor: r2(travados.reduce((s, x) => s + x.valor, 0)), itens: travados.slice(0, 50) },
    },
  };
}
