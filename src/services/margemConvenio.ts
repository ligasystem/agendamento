/**
 * Margem por convênio (ADR-074): para a renegociação de tabela, o que cada convênio deixa depois da glosa e do custo.
 *  - base: atendimentos realizados nas competências (data do atendimento, fuso do hospital), conta não cancelada nem negada;
 *  - receita prevista = valor da conta + coparticipação; glosa perdida = glosa retida fora de disputa; em disputa à parte;
 *  - receita líquida = receita prevista − glosa perdida; recebido = repasses registrados (ou particular pago);
 *  - custo = custo estimado do procedimento na competência (custos por absorção, ADR-036: material padrão + custo
 *    indireto do centro por atendimento) × atendimentos; margem = receita líquida − custo;
 *  - "se perder a disputa": margem − em disputa, o pior caso enquanto o recurso não é julgado.
 * Só leitura, sem migration. As pendências dos custos (conta sem rateio, item sem preço, centro sem sala) vêm junto,
 * porque deixam o custo menor do que é.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { relatorio as custosDaCompetencia } from './custos.js';
import { partesDoFaturado } from './glosas.js';

const competencia = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use AAAA-MM');
export const margemSchema = z.object({
  de: competencia.optional(), ate: competencia.optional(),
  convenio_id: z.union([z.string().uuid(), z.literal('particular')]).optional(),
});
export const MAX_COMPETENCIAS = 12;

const r2 = (v: number) => Math.round(v * 100) / 100;
const pct = (v: number, base: number) => (base > 0.004 ? Math.round((v / base) * 1000) / 10 : null);
const mesAnterior = (c: string) => { const [a, m] = c.split('-').map(Number); return m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, '0')}`; };
const proximo = (c: string) => { const [a, m] = c.split('-').map(Number); return m === 12 ? `${a + 1}-01` : `${a}-${String(m + 1).padStart(2, '0')}`; };

type Soma = { atendimentos: number; receita_prevista: number; glosa_perdida: number; em_disputa: number; recebido: number; custo: number; sem_custo: number };
const zero = (): Soma => ({ atendimentos: 0, receita_prevista: 0, glosa_perdida: 0, em_disputa: 0, recebido: 0, custo: 0, sem_custo: 0 });
const fechar = (s: Soma) => {
  const liquida = r2(s.receita_prevista - s.glosa_perdida), custo = r2(s.custo), margem = r2(liquida - custo);
  return {
    atendimentos: s.atendimentos, receita_prevista: r2(s.receita_prevista), glosa_perdida: r2(s.glosa_perdida), em_disputa: r2(s.em_disputa),
    receita_liquida: liquida, recebido: r2(s.recebido), custo, margem, margem_pct: pct(margem, liquida),
    margem_se_perder_disputa: r2(margem - s.em_disputa), ticket_liquido: s.atendimentos ? r2(liquida / s.atendimentos) : null,
    custo_por_atendimento: s.atendimentos ? r2(custo / s.atendimentos) : null, atendimentos_sem_custo: s.sem_custo,
  };
};

export async function margemPorConvenio(db: Db, ctx: Ctx, q: z.infer<typeof margemSchema>) {
  const atual = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone }).slice(0, 7);
  const ate = q.ate ?? mesAnterior(atual);            // o mês corrente ainda não tem as despesas todas
  const de = q.de ?? ate;
  if (ate < de) throw new AppError(400, 'PERIODO_INVALIDO', 'A competência final é antes da inicial');
  const comps: string[] = [];
  for (let c = de; c <= ate; c = proximo(c)) { comps.push(c); if (comps.length > MAX_COMPETENCIAS) throw new AppError(400, 'PERIODO_LONGO', `No máximo ${MAX_COMPETENCIAS} competências`); }

  // custo estimado por procedimento em cada competência (o mesmo relatório da tela de custos)
  const custos = new Map<string, Map<string, { custo: number; centro: string | null; itens_sem_preco: number }>>();
  const pend = { contas_sem_rateio: 0, valor_sem_rateio: 0, itens_sem_preco: new Set<string>(), atendimentos_sem_centro: 0, sem_centros: false };
  for (const c of comps) {
    const r = await custosDaCompetencia(db, ctx, { competencia: c });
    custos.set(c, new Map(r.procedimentos.map((p: any) => [p.id, { custo: p.custo_estimado, centro: p.centro, itens_sem_preco: p.itens_sem_preco }])));
    pend.contas_sem_rateio += r.pendencias.contas_sem_rateio; pend.valor_sem_rateio += r.pendencias.valor_sem_rateio;
    r.pendencias.itens_sem_preco.forEach((i: string) => pend.itens_sem_preco.add(i));
    pend.atendimentos_sem_centro += r.pendencias.atendimentos_sem_centro; pend.sem_centros ||= r.pendencias.sem_centros;
  }

  const [anoF, mesF] = ate.split('-').map(Number);
  const fim = new Date(Date.UTC(anoF, mesF, 1)).toISOString().slice(0, 10);
  const { rows } = await db.query(
    `SELECT to_char((a.start_at AT TIME ZONE $3)::date, 'YYYY-MM') AS comp, a.procedure_id, p.code AS proc_codigo, p.name AS proc_nome,
            CASE WHEN i.kind IN ('convenio','sus') THEN i.id::text ELSE 'particular' END AS conv, CASE WHEN i.kind IN ('convenio','sus') THEN i.name ELSE 'Particular' END AS conv_nome,
            i.ans_code AS registro_ans, f.status, coalesce(f.copay_amount, 0)::float AS copart, x.faturado::float, x.pago::float, x.glosa_retida::float, x.em_disputa::float
       FROM appointments a JOIN financial_records f ON f.appointment_id = a.id
       LEFT JOIN insurers i ON i.id = f.insurer_id LEFT JOIN procedures p ON p.id = a.procedure_id
       CROSS JOIN LATERAL (SELECT ${partesDoFaturado('f')}) x
      WHERE a.status = 'realizado' AND f.status NOT IN ('cancelado','negado')
        AND (a.start_at AT TIME ZONE $3)::date >= $1::date AND (a.start_at AT TIME ZONE $3)::date < $2::date
        AND ($4::text IS NULL OR (CASE WHEN i.kind IN ('convenio','sus') THEN i.id::text ELSE 'particular' END) = $4)`,
    [`${de}-01`, fim, ctx.timezone, q.convenio_id ?? null]);

  const total = zero();
  const porConv = new Map<string, { id: string; nome: string; registro_ans: string | null; s: Soma; procs: Map<string, { id: string | null; codigo: string | null; nome: string; s: Soma }> }>();
  const porProc = new Map<string, { id: string | null; codigo: string | null; nome: string; s: Soma; convenios: Set<string> }>();
  for (const r of rows) {
    const c = custos.get(r.comp)?.get(r.procedure_id);
    const v = {
      receita: r.faturado + r.copart, perdida: Math.max(0, r.glosa_retida - r.em_disputa), disputa: r.em_disputa,
      recebido: r.conv === 'particular' ? (r.status === 'particular_pago' ? r.faturado : 0) : r.pago, custo: c?.custo ?? 0, semCusto: !c || !c.centro ? 1 : 0,
    };
    const add = (s: Soma) => {
      s.atendimentos++; s.receita_prevista += v.receita; s.glosa_perdida += v.perdida; s.em_disputa += v.disputa;
      s.recebido += v.recebido; s.custo += v.custo; s.sem_custo += v.semCusto;
    };
    const conv = porConv.get(r.conv) ?? { id: r.conv, nome: r.conv_nome, registro_ans: r.registro_ans ?? null, s: zero(), procs: new Map() };
    porConv.set(r.conv, conv);
    const pk = r.procedure_id ?? 'sem';
    const cp = conv.procs.get(pk) ?? { id: r.procedure_id, codigo: r.proc_codigo, nome: r.proc_nome ?? 'Sem procedimento', s: zero() };
    conv.procs.set(pk, cp);
    const pp = porProc.get(pk) ?? { id: r.procedure_id, codigo: r.proc_codigo, nome: r.proc_nome ?? 'Sem procedimento', s: zero(), convenios: new Set<string>() };
    porProc.set(pk, pp); pp.convenios.add(r.conv_nome);
    add(total); add(conv.s); add(cp.s); add(pp.s);
  }
  const porMargem = (a: { margem: number }, b: { margem: number }) => a.margem - b.margem;   // a pior primeiro
  const por_convenio = [...porConv.values()].map((c) => ({
    id: c.id, nome: c.nome, registro_ans: c.registro_ans, ...fechar(c.s),
    procedimentos: [...c.procs.values()].map((p) => ({ id: p.id, codigo: p.codigo, nome: p.nome, ...fechar(p.s) })).sort(porMargem),
  })).sort(porMargem);
  const t = fechar(total);
  return {
    periodo: { de, ate, competencias: comps.length },
    total: t,
    por_convenio,
    por_procedimento: [...porProc.values()].map((p) => ({ id: p.id, codigo: p.codigo, nome: p.nome, convenios: [...p.convenios].sort(), ...fechar(p.s) })).sort(porMargem),
    prejuizo: por_convenio.flatMap((c) => c.procedimentos.filter((p) => p.margem < 0).map((p) => ({ convenio: c.nome, ...p }))).sort(porMargem).slice(0, 20),
    pendencias: { ...pend, valor_sem_rateio: r2(pend.valor_sem_rateio), itens_sem_preco: [...pend.itens_sem_preco].sort(), atendimentos_sem_custo: total.sem_custo },
  };
}
