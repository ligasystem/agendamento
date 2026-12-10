/**
 * Análise de glosas (ADR-068): de onde vêm as glosas dos convênios e o que fazer com cada causa.
 * Base: as contas de convênio faturadas no período (pela data do faturamento, como o painel do faturamento) e as glosas delas.
 * Agrupa por motivo (código da Tabela 38 da TUSS, com a descrição oficial), convênio, procedimento, profissional e mês, com
 * glosado, recuperado, perdido, em disputa, taxa de glosa sobre o faturado e taxa de reversão nos recursos já decididos.
 * Por motivo, aponta o que fazer: recorrer (os recursos costumam ser revertidos e há glosa aceita sem recurso ou em aberto),
 * não insistir (os recursos quase nunca revertem) ou corrigir na origem (motivo administrativo recorrente). Só leitura.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { descricaoGlosa } from '../lib/tissMotivosGlosa.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const analiseSchema = z.object({ de: dia.optional(), ate: dia.optional(), convenio_id: z.string().uuid().optional() });

/** Regras das sugestões por motivo. */
export const REGRAS = {
  min_decididas: 3,          // recursos decididos para a taxa de reversão valer como evidência
  reversao_alta: 50,         // % do valor decidido que voltou: vale recorrer
  reversao_baixa: 10,        // % abaixo do qual recorrer não compensa
  min_recorrente: 3,         // glosas administrativas do mesmo motivo para pedir correção na origem
  pareto: 80,                // % do glosado que os principais motivos somam
};
const r2 = (v: number) => Math.round(v * 100) / 100;
const brl = (v: number) => `R$ ${r2(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (a: number, b: number) => (b > 0 ? r2((a / b) * 100) : null);
const rotuloMotivo = (cod: string) =>
  cod === '-' ? 'Sem código TISS (glosa registrada à mão)' : descricaoGlosa(cod) ?? 'Sem descrição na Tabela 38 vigente (código antigo ou fora da tabela)';
const DECIDIDAS = ['revertida', 'mantida', 'parcial'];

type Soma = {
  glosas: number; glosado: number; recuperado: number; perdido: number; em_disputa: number;
  recorridas: number; decididas: number; valor_decidido: number; recuperado_decidido: number;
  aceitas_sem_recurso: number; valor_aceito_sem_recurso: number; abertas: number; valor_aberto: number;
  categorias: Record<string, number>; convenios: Map<string, { nome: string; glosado: number }>; contas: Set<string>;
};
const nova = (): Soma => ({
  glosas: 0, glosado: 0, recuperado: 0, perdido: 0, em_disputa: 0, recorridas: 0, decididas: 0, valor_decidido: 0, recuperado_decidido: 0,
  aceitas_sem_recurso: 0, valor_aceito_sem_recurso: 0, abertas: 0, valor_aberto: 0, categorias: {}, convenios: new Map(), contas: new Set(),
});

function somar(s: Soma, g: any) {
  const valor = Number(g.amount), rec = Number(g.recovered_amount ?? 0);
  s.glosas++; s.glosado += valor; s.recuperado += rec; s.contas.add(g.financial_record_id);
  if (g.status === 'aceita' || g.status === 'mantida') s.perdido += valor;
  else if (g.status === 'parcial') s.perdido += valor - rec;
  if (g.status === 'aberta' || g.status === 'recorrida') s.em_disputa += valor;
  if (g.appealed_at) s.recorridas++;
  if (DECIDIDAS.includes(g.status)) { s.decididas++; s.valor_decidido += valor; s.recuperado_decidido += rec; }
  if (g.status === 'aceita' && !g.appealed_at) { s.aceitas_sem_recurso++; s.valor_aceito_sem_recurso += valor; }
  if (g.status === 'aberta') { s.abertas++; s.valor_aberto += valor; }
  s.categorias[g.category] = (s.categorias[g.category] ?? 0) + 1;
  const c = s.convenios.get(g.insurer_id) ?? s.convenios.set(g.insurer_id, { nome: g.convenio, glosado: 0 }).get(g.insurer_id)!;
  c.glosado += valor;
}

function fechar(s: Soma) {
  return {
    glosas: s.glosas, contas: s.contas.size, glosado: r2(s.glosado), recuperado: r2(s.recuperado), perdido: r2(s.perdido),
    em_disputa: r2(s.em_disputa), recorridas: s.recorridas, decididas: s.decididas,
    taxa_reversao: pct(s.recuperado_decidido, s.valor_decidido),
    aceitas_sem_recurso: { glosas: s.aceitas_sem_recurso, valor: r2(s.valor_aceito_sem_recurso) },
  };
}

/** O que fazer com um motivo, pelas regras acima. */
function sugestoes(s: Soma) {
  const out: { tipo: string; texto: string }[] = [];
  const rev = pct(s.recuperado_decidido, s.valor_decidido);
  const categoria = Object.entries(s.categorias).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (s.decididas >= REGRAS.min_decididas && rev !== null && rev >= REGRAS.reversao_alta && (s.aceitas_sem_recurso > 0 || s.abertas > 0)) {
    const partes = [s.abertas ? `${s.abertas} em aberto (${brl(s.valor_aberto)})` : '',
                    s.aceitas_sem_recurso ? `${s.aceitas_sem_recurso} aceita(s) sem recurso (${brl(s.valor_aceito_sem_recurso)})` : '']
      .filter(Boolean).join(' e ');
    out.push({ tipo: 'recorrer', texto: `Os recursos deste motivo recuperaram ${rev}% do valor decidido; vale recorrer: ${partes}` });
  }
  if (s.decididas >= REGRAS.min_decididas && rev !== null && rev < REGRAS.reversao_baixa) {
    out.push({ tipo: 'nao_insistir', texto: `Os recursos deste motivo recuperaram só ${rev}% do valor decidido em ${s.decididas} decisões; corrija a causa em vez de recorrer` });
  }
  if (categoria === 'administrativa' && s.glosas >= REGRAS.min_recorrente) {
    out.push({ tipo: 'corrigir_na_origem', texto: `Glosa administrativa recorrente (${s.glosas} no período): corrija no cadastro, na guia ou na autorização antes de enviar o lote` });
  }
  return out;
}

export async function analiseGlosas(db: Db, ctx: Ctx, q: z.infer<typeof analiseSchema>) {
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  const de = q.de ?? new Date(Date.parse(hoje) - 365 * 864e5).toISOString().slice(0, 10), ate = q.ate ?? hoje;
  if (de > ate) throw new AppError(422, 'PERIODO_INVALIDO', 'A data inicial passa da final');
  const params = [ctx.timezone, de, ate, q.convenio_id ?? null];

  // contas de convênio faturadas no período (denominador da taxa de glosa) e as glosas delas
  const BASE = `
    FROM financial_records f
    JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'convenio'
    JOIN appointments a ON a.id = f.appointment_id
    JOIN procedures pr ON pr.id = a.procedure_id
    LEFT JOIN professionals pf ON pf.id = a.professional_id
   WHERE f.status = 'faturado' AND f.amount_expected > 0
     AND (f.billed_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date AND ($4::uuid IS NULL OR f.insurer_id = $4)`;
  const { rows: contas } = await db.query(
    `SELECT f.id, f.insurer_id, i.name AS convenio, f.amount_expected::float AS faturado, pr.id AS procedimento_id, pr.code AS procedimento_codigo,
            pr.name AS procedimento, pf.id AS profissional_id, pf.name AS profissional, to_char(f.billed_at AT TIME ZONE $1, 'YYYY-MM') AS mes
     ${BASE} LIMIT 50000`, params);
  const { rows: glosas } = await db.query(
    `SELECT g.id, g.financial_record_id, g.insurer_id, i.name AS convenio, g.category, g.tiss_code, g.reason, g.amount, g.recovered_amount,
            g.status, g.appealed_at
       FROM claim_denials g JOIN insurers i ON i.id = g.insurer_id
      WHERE g.financial_record_id IN (SELECT f.id ${BASE})`, params);

  const conta = new Map(contas.map((c: any) => [c.id, c]));
  const total = nova();
  const porMotivo = new Map<string, { soma: Soma; motivos_digitados: Map<string, number> }>();
  const dims = { convenio: new Map<string, Soma>(), procedimento: new Map<string, Soma>(), profissional: new Map<string, Soma>(), mes: new Map<string, Soma>() };
  const chave = (c: any) => ({ convenio: c.insurer_id, procedimento: c.procedimento_id, profissional: c.profissional_id ?? '-', mes: c.mes });
  for (const g of glosas) {
    const c = conta.get(g.financial_record_id);
    if (!c) continue;
    somar(total, g);
    const k = g.tiss_code ?? '-';
    const m = porMotivo.get(k) ?? porMotivo.set(k, { soma: nova(), motivos_digitados: new Map() }).get(k)!;
    somar(m.soma, g);
    const texto = String(g.reason).trim();
    m.motivos_digitados.set(texto, (m.motivos_digitados.get(texto) ?? 0) + 1);
    const ks = chave(c);
    for (const d of Object.keys(dims) as (keyof typeof dims)[]) {
      const mapa = dims[d];
      somar(mapa.get(ks[d]) ?? mapa.set(ks[d], nova()).get(ks[d])!, g);
    }
  }

  // faturado e contas por dimensão (inclusive as sem glosa)
  const base = { convenio: new Map<string, any>(), procedimento: new Map<string, any>(), profissional: new Map<string, any>(), mes: new Map<string, any>() };
  let faturado = 0;
  for (const c of contas) {
    faturado += c.faturado;
    const ks = chave(c);
    const rotulo = {
      convenio: { id: c.insurer_id, nome: c.convenio },
      procedimento: { id: c.procedimento_id, codigo: c.procedimento_codigo, nome: c.procedimento },
      profissional: { id: c.profissional_id, nome: c.profissional ?? 'Sem profissional' },
      mes: { mes: c.mes },
    };
    for (const d of Object.keys(base) as (keyof typeof base)[]) {
      const b = base[d].get(ks[d]) ?? base[d].set(ks[d], { ...rotulo[d], contas_faturadas: 0, faturado: 0 }).get(ks[d]);
      b.contas_faturadas++; b.faturado += c.faturado;
    }
  }
  const dimensao = (d: keyof typeof base) => [...base[d].entries()].map(([k, b]) => {
    const s = dims[d].get(k) ?? nova();
    return { chave: k, ...b, faturado: r2(b.faturado), ...fechar(s), taxa_glosa: pct(s.glosado, b.faturado) };
  });

  // motivo principal por dimensão (o de maior valor glosado)
  const principalPor = (d: keyof typeof base) => {
    const acc = new Map<string, Map<string, number>>();
    for (const g of glosas) {
      const c = conta.get(g.financial_record_id); if (!c) continue;
      const k = chave(c)[d]; const mm = acc.get(k) ?? acc.set(k, new Map()).get(k)!;
      const cod = g.tiss_code ?? '-'; mm.set(cod, (mm.get(cod) ?? 0) + Number(g.amount));
    }
    return (k: string) => {
      const top = [...(acc.get(k)?.entries() ?? [])].sort((a, b) => b[1] - a[1])[0];
      return top ? { codigo: top[0] === '-' ? null : top[0], descricao: rotuloMotivo(top[0]), glosado: r2(top[1]) } : null;
    };
  };
  const comPrincipal = (d: keyof typeof base, ordem: (a: any, b: any) => number) => {
    const p = principalPor(d);
    return dimensao(d).map(({ chave: k, ...x }: any) => ({ ...x, motivo_principal: p(k) })).sort(ordem);
  };

  // motivos, do maior glosado ao menor, com a curva de Pareto
  let acumulado = 0;
  const motivos = [...porMotivo.entries()]
    .map(([cod, m]) => ({ cod, m }))
    .sort((a, b) => b.m.soma.glosado - a.m.soma.glosado)
    .map(({ cod, m }) => {
      const antes = acumulado; acumulado += m.soma.glosado;
      const categorias = Object.entries(m.soma.categorias).sort((a, b) => b[1] - a[1]);
      return {
        codigo: cod === '-' ? null : cod,
        descricao: rotuloMotivo(cod),
        categoria: categorias[0]?.[0] ?? null,
        ...fechar(m.soma),
        participacao: pct(m.soma.glosado, total.glosado),
        pareto: total.glosado > 0 && (antes / total.glosado) * 100 < REGRAS.pareto,
        convenios: [...m.soma.convenios.entries()].map(([id, c]) => ({ id, nome: c.nome, glosado: r2(c.glosado) })).sort((a, b) => b.glosado - a.glosado),
        motivos_digitados: [...m.motivos_digitados.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([texto, n]) => ({ texto, glosas: n })),
        sugestoes: sugestoes(m.soma),
      };
    });

  const convenios = (await db.query(`SELECT id, name AS nome FROM insurers WHERE active AND kind = 'convenio' ORDER BY name`)).rows;
  return {
    periodo: { de, ate }, regras: REGRAS, convenios,
    total: { contas_faturadas: contas.length, faturado: r2(faturado), ...fechar(total), taxa_glosa: pct(total.glosado, faturado) },
    motivos,
    por_convenio: comPrincipal('convenio', (a, b) => b.glosado - a.glosado),
    por_procedimento: comPrincipal('procedimento', (a, b) => b.glosado - a.glosado || b.faturado - a.faturado).slice(0, 50),
    por_profissional: comPrincipal('profissional', (a, b) => b.glosado - a.glosado || b.faturado - a.faturado).slice(0, 50),
    por_mes: comPrincipal('mes', (a, b) => a.mes.localeCompare(b.mes)),
  };
}
