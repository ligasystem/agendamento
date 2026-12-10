/**
 * Exportação em planilha (CSV) das telas financeiras (ADR-071): painel do faturamento, análise de glosas, extrato bancário
 * conciliado e retenções na fonte. Cada uma reaproveita o relatório da tela (os mesmos números) e fica na auditoria
 * (quem, quando, qual e com que filtros), porque o extrato e a análise podem citar pacientes e profissionais.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { paraCsv, type Coluna } from '../lib/csv.js';
import { audit } from './audit.js';
import { painel, painelSchema } from './painelFaturamento.js';
import { analiseGlosas, analiseSchema } from './analiseGlosas.js';
import { extrato, extratoSchema } from './banco.js';
import { retencoes, periodoSchema } from './contabilidade.js';

export type Arquivo = { nome: string; csv: string; linhas: number };
const ETAPAS = ['sem_lote', 'em_lote', 'protocolado', 'com_retorno', 'quitada'] as const;
const ETAPA_NOME = { sem_lote: 'Sem lote', em_lote: 'Em lote', protocolado: 'Protocolada', com_retorno: 'Com retorno', quitada: 'Quitada' };

async function registrar(db: Db, ctx: Ctx, qual: string, filtros: unknown, linhas: number) {
  await audit(db, ctx, { entity: 'exportacao', entityId: qual, action: 'exportacao', diff: { filtros, linhas } });
}

// ---------------------------------------------------------------- painel do faturamento: uma linha por convênio e o total
export const painelCsvSchema = painelSchema;
export async function painelCsv(db: Db, ctx: Ctx, q: z.infer<typeof painelCsvSchema>): Promise<Arquivo> {
  const r = await painel(db, ctx, q);
  const linhas = [...r.por_convenio.map((c: any) => ({ ...c, nome: c.nome })), { ...r.total, nome: 'TOTAL' }];
  const cols: Coluna<any>[] = [
    ['Convênio', (c) => c.nome], ['Contas', (c) => c.contas], ['Faturado', (c) => c.faturado],
    ...ETAPAS.map((e): Coluna<any> => [`${ETAPA_NOME[e]} (valor)`, (c) => c.etapas[e].valor]),
    ...ETAPAS.map((e): Coluna<any> => [`${ETAPA_NOME[e]} (contas)`, (c) => c.etapas[e].contas]),
    ['Pago', (c) => c.pago], ['Glosado', (c) => c.glosado], ['Taxa de glosa (%)', (c) => c.taxa_glosa], ['Recuperado', (c) => c.recuperado],
    ['Taxa de recuperação (%)', (c) => c.taxa_recuperacao], ['Perdido', (c) => c.perdido], ['Em disputa', (c) => c.em_disputa], ['A receber', (c) => c.a_receber],
    ['Prazo médio de recebimento (dias)', (c) => c.prazo_medio_recebimento?.dias ?? null],
  ];
  await registrar(db, ctx, 'painel_faturamento', { ...q, ...r.periodo }, linhas.length);
  return { nome: `ligasystem-painel-faturamento-${r.periodo.de}-a-${r.periodo.ate}.csv`, csv: paraCsv(cols, linhas), linhas: linhas.length };
}

// ---------------------------------------------------------------- análise de glosas: por motivo ou por uma dimensão
export const analiseCsvSchema = analiseSchema.extend({
  dimensao: z.enum(['motivo', 'convenio', 'procedimento', 'profissional', 'mes']).default('motivo'),
});
export async function analiseCsv(db: Db, ctx: Ctx, q: z.infer<typeof analiseCsvSchema>): Promise<Arquivo> {
  const { dimensao, ...filtro } = q;
  const r = await analiseGlosas(db, ctx, filtro);
  const comuns: Coluna<any>[] = [
    ['Glosas', (x) => x.glosas], ['Contas glosadas', (x) => x.contas], ['Glosado', (x) => x.glosado], ['Recuperado', (x) => x.recuperado],
    ['Perdido', (x) => x.perdido], ['Em disputa', (x) => x.em_disputa], ['Recorridas', (x) => x.recorridas], ['Decididas', (x) => x.decididas],
    ['Reversão nos recursos (%)', (x) => x.taxa_reversao], ['Aceitas sem recurso', (x) => x.aceitas_sem_recurso.glosas],
    ['Valor aceito sem recurso', (x) => x.aceitas_sem_recurso.valor],
  ];
  const faturado: Coluna<any>[] = [['Contas faturadas', (x) => x.contas_faturadas], ['Faturado', (x) => x.faturado]];
  const depois: Coluna<any>[] = [['Taxa de glosa (%)', (x) => x.taxa_glosa], ['Motivo principal', (x) => (x.motivo_principal ? `${x.motivo_principal.codigo ?? ''} ${x.motivo_principal.descricao}`.trim() : null)]];
  const conf: Record<typeof dimensao, { linhas: any[]; cols: Coluna<any>[] }> = {
    motivo: { linhas: r.motivos, cols: [['Código TISS', (m) => m.codigo], ['Motivo (Tabela 38)', (m) => m.descricao], ['Categoria', (m) => m.categoria],
      ...comuns, ['Participação no glosado (%)', (m) => m.participacao], ['Principais (80%)', (m) => (m.pareto ? 'sim' : 'não')],
      ['Convênios', (m) => m.convenios.map((c: any) => `${c.nome} ${c.glosado.toFixed(2).replace('.', ',')}`).join(' | ')],
      ['Sugestões', (m) => m.sugestoes.map((s: any) => s.texto).join(' | ')]] },
    convenio: { linhas: r.por_convenio, cols: [['Convênio', (x) => x.nome], ...faturado, ...comuns, ...depois] },
    procedimento: { linhas: r.por_procedimento, cols: [['Código', (x) => x.codigo], ['Procedimento', (x) => x.nome], ...faturado, ...comuns, ...depois] },
    profissional: { linhas: r.por_profissional, cols: [['Profissional', (x) => x.nome], ...faturado, ...comuns, ...depois] },
    mes: { linhas: r.por_mes, cols: [['Mês', (x) => x.mes], ...faturado, ...comuns, ...depois] },
  };
  const { linhas, cols } = conf[dimensao];
  await registrar(db, ctx, `analise_glosas_${dimensao}`, { ...filtro, ...r.periodo }, linhas.length);
  return { nome: `ligasystem-glosas-por-${dimensao}-${r.periodo.de}-a-${r.periodo.ate}.csv`, csv: paraCsv(cols, linhas), linhas: linhas.length };
}

// ---------------------------------------------------------------- extrato bancário com a conciliação
export const extratoCsvSchema = extratoSchema;
export async function extratoCsv(db: Db, ctx: Ctx, contaId: string, q: z.infer<typeof extratoCsvSchema>): Promise<Arquivo> {
  const e = await extrato(db, ctx, contaId, q);
  const ret = (l: any, k: string) => l.conciliacao?.retencoes?.[k] ?? null;
  const cols: Coluna<any>[] = [
    ['Data', (l) => l.data], ['Descrição', (l) => l.descricao], ['Origem', (l) => l.origem], ['Valor', (l) => l.valor], ['Saldo', (l) => l.saldo],
    ['Conciliação', (l) => l.conciliacao?.tipo ?? 'pendente'], ['Referência', (l) => l.conciliacao?.referencia ?? null],
    ['Bruto do repasse', (l) => l.conciliacao?.valor_bruto ?? null], ['IR retido', (l) => ret(l, 'ir')], ['PIS/COFINS/CSLL retidos', (l) => ret(l, 'pis_cofins_csll')],
    ['ISS retido', (l) => ret(l, 'iss')], ['Outras retenções', (l) => ret(l, 'outras')], ['Conciliado por', (l) => l.conciliacao?.por ?? null],
  ];
  await registrar(db, ctx, 'extrato_bancario', { conta: contaId, ...q, ...e.periodo }, e.linhas.length);
  const apelido = String(e.conta.apelido).normalize('NFD').replace(/[^\w-]+/g, '-').replace(/-+/g, '-').toLowerCase();
  return { nome: `ligasystem-extrato-${apelido}-${e.periodo.de}-a-${e.periodo.ate}.csv`, csv: paraCsv(cols, e.linhas), linhas: e.linhas.length };
}

// ---------------------------------------------------------------- retenções na fonte: por competência e convênio, ou crédito a crédito
export const retencoesCsvSchema = periodoSchema.and(z.object({ nivel: z.enum(['convenio', 'creditos']).default('convenio') }));
export async function retencoesCsv(db: Db, ctx: Ctx, q: z.infer<typeof retencoesCsvSchema>): Promise<Arquivo> {
  const r = await retencoes(db, ctx, { de: q.de, ate: q.ate });
  const valores: Coluna<any>[] = [['Bruto', (x) => x.bruto], ['IR', (x) => x.ir], ['PIS/COFINS/CSLL', (x) => x.pis_cofins_csll], ['ISS', (x) => x.iss],
    ['Outras', (x) => x.outras], ['Total retido', (x) => x.total_retido], ['Líquido', (x) => x.liquido]];
  const [linhas, cols]: [any[], Coluna<any>[]] = q.nivel === 'convenio'
    ? [r.por_competencia_convenio, [['Competência', (g) => g.competencia], ['Convênio', (g) => g.convenio.nome], ['Registro ANS', (g) => g.convenio.registro_ans],
        ['Créditos', (g) => g.creditos], ...valores]]
    : [r.creditos, [['Data', (c) => c.data], ['Conta bancária', (c) => c.conta], ['Convênio', (c) => c.convenio], ['Demonstrativos', (c) => c.demonstrativos], ...valores]];
  await registrar(db, ctx, `retencoes_${q.nivel}`, { de: q.de, ate: q.ate }, linhas.length);
  return { nome: `ligasystem-retencoes-${q.nivel}-${q.de}-a-${q.ate}.csv`, csv: paraCsv(cols, linhas), linhas: linhas.length };
}
