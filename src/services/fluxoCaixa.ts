/**
 * Fluxo de caixa (financeiro = papel faturamento), só leitura sobre o que já existe:
 *   - realizado: créditos dos demonstrativos de convênio (data do crédito), particulares pagos e contas pagas;
 *   - previsto: contas a pagar em aberto (vencimento) e o saldo a receber de convênio, datado pelo prazo médio que cada
 *     convênio leva para pagar (histórico dos demonstrativos; sem histórico, 30 dias após o faturamento);
 *   - atrasado: conta vencida, convênio que passou do prazo e particular realizado e não pago (fora da curva diária).
 * Não há saldo bancário no sistema: o saldo inicial é informado por quem consulta.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { partesDoFaturado } from './glosas.js';

export const PRAZO_CONVENIO_PADRAO = 30;
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const fluxoSchema = z.object({
  de: dia.optional(), ate: dia.optional(),
  saldo_inicial: z.coerce.number().min(-1_000_000_000).max(1_000_000_000).default(0),
});

const r2 = (v: number) => Math.round(v * 100) / 100;
const somaDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const CATEGORIA_SAIDA: Record<string, string> = { materiais: 'Materiais', medicamentos: 'Medicamentos', servicos: 'Serviços',
  utilidades: 'Água, luz, telefone', impostos: 'Impostos e taxas', pessoal: 'Pessoal', outros: 'Outros' };

export async function fluxoDeCaixa(db: Db, ctx: Ctx, q: z.infer<typeof fluxoSchema>) {
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  const de = q.de ?? `${hoje.slice(0, 8)}01`;
  const ate = q.ate ?? somaDias(de, 59);
  if (ate < de) throw new AppError(400, 'PERIODO_INVALIDO', 'O fim do período é antes do início');
  if ((Date.parse(ate) - Date.parse(de)) / 864e5 > 366) throw new AppError(400, 'PERIODO_LONGO', 'Período de no máximo 1 ano');
  const tz = ctx.timezone;
  type Mov = { data: string; tipo: 'entrada' | 'saida'; situacao: 'realizado' | 'previsto'; origem: string; valor: number };
  const movs: Mov[] = [];
  const push = (rows: any[], tipo: Mov['tipo'], situacao: Mov['situacao']) =>
    rows.forEach((r) => movs.push({ data: r.data, tipo, situacao, origem: r.origem, valor: Number(r.valor) }));

  // ---- realizado
  push((await db.query(
    `SELECT to_char(ip.credit_date, 'YYYY-MM-DD') AS data, i.name AS origem, sum(pi.paid_amount) AS valor
       FROM insurer_payment_items pi JOIN insurer_payments ip ON ip.id = pi.payment_id JOIN insurers i ON i.id = ip.insurer_id
      WHERE ip.status = 'registrado' AND ip.credit_date BETWEEN $1 AND $2 GROUP BY 1, 2`, [de, ate])).rows, 'entrada', 'realizado');
  push((await db.query(
    `SELECT to_char((f.billed_at AT TIME ZONE $3)::date, 'YYYY-MM-DD') AS data, 'Particular' AS origem, sum(f.amount_expected) AS valor
       FROM financial_records f
      WHERE f.status = 'particular_pago' AND f.amount_expected > 0 AND (f.billed_at AT TIME ZONE $3)::date BETWEEN $1 AND $2 GROUP BY 1`, [de, ate, tz])).rows,
       'entrada', 'realizado');
  push((await db.query(
    `SELECT to_char(paid_on, 'YYYY-MM-DD') AS data, category AS origem, sum(paid_amount) AS valor
       FROM payables WHERE status = 'pago' AND paid_on BETWEEN $1 AND $2 GROUP BY 1, 2`, [de, ate])).rows, 'saida', 'realizado');

  // ---- previsto (de hoje em diante) e atrasado
  const inicioPrev = de > hoje ? de : hoje;
  push((await db.query(
    `SELECT to_char(due_date, 'YYYY-MM-DD') AS data, category AS origem, sum(amount) AS valor
       FROM payables WHERE status = 'aberto' AND due_date BETWEEN $1 AND $2 GROUP BY 1, 2`, [inicioPrev, ate])).rows, 'saida', 'previsto');
  const { rows: [pagarAtrasado] } = await db.query(
    `SELECT coalesce(sum(amount), 0) AS valor, count(*)::int AS qtd FROM payables WHERE status = 'aberto' AND due_date < $1`, [hoje]);

  // prazo médio de pagamento por convênio: do faturamento ao crédito, nos itens efetivamente pagos
  const { rows: prazos } = await db.query(
    `SELECT i.id, i.name AS convenio,
            round(avg(ip.credit_date - (f.billed_at AT TIME ZONE $1)::date))::int AS prazo, count(pi.id)::int AS base
       FROM insurers i
       LEFT JOIN insurer_payments ip ON ip.insurer_id = i.id AND ip.status = 'registrado'
       LEFT JOIN insurer_payment_items pi ON pi.payment_id = ip.id AND pi.paid_amount > 0
       LEFT JOIN financial_records f ON f.id = pi.financial_record_id
      WHERE i.kind IN ('convenio','sus') AND i.active GROUP BY i.id ORDER BY i.name`, [tz]);
  const prazoDe = new Map(prazos.map((p: any) => [p.id, p.base ? Math.max(0, p.prazo) : PRAZO_CONVENIO_PADRAO]));
  const { rows: receber } = await db.query(
    `SELECT x.insurer_id, x.convenio, x.faturado_dia, x.faturado - x.pago - x.glosa_retida AS saldo FROM (
       SELECT f.insurer_id, i.name AS convenio, to_char((f.billed_at AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS faturado_dia, ${partesDoFaturado('f')}
         FROM financial_records f JOIN insurers i ON i.id = f.insurer_id AND i.kind IN ('convenio','sus')
        WHERE f.status = 'faturado' AND f.amount_expected > 0) x
      WHERE x.faturado - x.pago - x.glosa_retida > 0.004`, [tz]);
  let convenioAtrasado = 0, convenioAtrasadoQtd = 0;
  for (const r of receber) {
    const previsao = somaDias(r.faturado_dia, prazoDe.get(r.insurer_id) ?? PRAZO_CONVENIO_PADRAO);
    if (previsao < hoje) { convenioAtrasado += Number(r.saldo); convenioAtrasadoQtd++; }
    else if (previsao >= inicioPrev && previsao <= ate) movs.push({ data: previsao, tipo: 'entrada', situacao: 'previsto', origem: r.convenio, valor: Number(r.saldo) });
  }
  const { rows: [partAtrasado] } = await db.query(
    `SELECT coalesce(sum(f.amount_expected), 0) AS valor, count(*)::int AS qtd FROM financial_records f JOIN appointments a ON a.id = f.appointment_id
      WHERE f.status = 'particular_pendente' AND a.status = 'realizado' AND f.amount_expected > 0`);

  // ---- consolidação
  const soma = (f: (m: Mov) => boolean) => r2(movs.filter(f).reduce((s, m) => s + m.valor, 0));
  const dias: any[] = [];
  let acumulado = q.saldo_inicial;
  for (let d = de; d <= ate; d = somaDias(d, 1)) {
    const doDia = (tipo: Mov['tipo'], sit: Mov['situacao']) => soma((m) => m.data === d && m.tipo === tipo && m.situacao === sit);
    const linha = { data: d, entradas_realizadas: doDia('entrada', 'realizado'), saidas_realizadas: doDia('saida', 'realizado'),
                    entradas_previstas: doDia('entrada', 'previsto'), saidas_previstas: doDia('saida', 'previsto') };
    acumulado = r2(acumulado + linha.entradas_realizadas - linha.saidas_realizadas + linha.entradas_previstas - linha.saidas_previstas);
    dias.push({ ...linha, saldo_acumulado: acumulado });
  }
  const porOrigem = (tipo: Mov['tipo']) => {
    const m = new Map<string, { realizado: number; previsto: number }>();
    for (const x of movs.filter((y) => y.tipo === tipo)) {
      const nome = tipo === 'saida' ? CATEGORIA_SAIDA[x.origem] ?? x.origem : x.origem;
      const c = m.get(nome) ?? { realizado: 0, previsto: 0 };
      c[x.situacao] += x.valor; m.set(nome, c);
    }
    return [...m.entries()].map(([origem, v]) => ({ origem, realizado: r2(v.realizado), previsto: r2(v.previsto) }))
      .sort((a, b) => b.realizado + b.previsto - a.realizado - a.previsto);
  };
  const real = { entradas: soma((m) => m.tipo === 'entrada' && m.situacao === 'realizado'), saidas: soma((m) => m.tipo === 'saida' && m.situacao === 'realizado') };
  const prev = { entradas: soma((m) => m.tipo === 'entrada' && m.situacao === 'previsto'), saidas: soma((m) => m.tipo === 'saida' && m.situacao === 'previsto') };
  return {
    periodo: { de, ate, hoje }, saldo_inicial: q.saldo_inicial,
    resumo: {
      realizado: { ...real, saldo: r2(real.entradas - real.saidas) },
      previsto: { ...prev, saldo: r2(prev.entradas - prev.saidas) },
      saldo_final_previsto: acumulado,
      menor_saldo: dias.reduce((min, d) => (d.saldo_acumulado < min.valor ? { data: d.data, valor: d.saldo_acumulado } : min),
                               { data: de, valor: Infinity as number }),
      atrasado: { a_pagar: Number(pagarAtrasado.valor), contas_vencidas: pagarAtrasado.qtd,
                  a_receber_convenio: r2(convenioAtrasado), atendimentos_convenio: convenioAtrasadoQtd,
                  a_receber_particular: Number(partAtrasado.valor), atendimentos_particular: partAtrasado.qtd },
    },
    entradas_por_origem: porOrigem('entrada'), saidas_por_categoria: porOrigem('saida'),
    prazos_convenio: prazos.map((p: any) => ({ convenio: p.convenio, prazo_dias: p.base ? Math.max(0, p.prazo) : PRAZO_CONVENIO_PADRAO,
                                               base: p.base ? `${p.base} pagamento(s)` : 'padrão (sem histórico)' })),
    dias,
  };
}
