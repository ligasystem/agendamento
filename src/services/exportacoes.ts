/**
 * Exportação em planilha (CSV) das telas financeiras (ADR-071): painel do faturamento, análise de glosas, extrato bancário
 * conciliado e retenções na fonte. Cada uma reaproveita o relatório da tela (os mesmos números) e fica na auditoria
 * (quem, quando, qual e com que filtros), porque o extrato e a análise podem citar pacientes e profissionais.
 * Também os livros e demonstrações da contabilidade para o contador (ADR-072): diário, balancete, razão, DRE e balanço.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { paraCsv, type Coluna } from '../lib/csv.js';
import { audit } from './audit.js';
import { painel, painelSchema } from './painelFaturamento.js';
import { analiseGlosas, analiseSchema } from './analiseGlosas.js';
import { extrato, extratoSchema } from './banco.js';
import { margemPorConvenio, margemSchema } from './margemConvenio.js';
import { bancoContabil, bancoContabilSchema } from './bancoContabil.js';
import { retencoes, periodoSchema, listaSchema, listarLancamentos, balancete, razao, razaoSchema, dre, balanco, balancoSchema, previaIntegracao, listarPeriodos } from './contabilidade.js';
import { zip } from '../lib/zip.js';
import { obterApuracao } from './honorarios.js';
import { listarRetencoes, TRIBUTOS } from './retencoes.js';
import { AppError } from '../lib/errors.js';

export type Arquivo = { nome: string; csv: string; linhas: number };
const ETAPAS = ['sem_lote', 'em_lote', 'protocolado', 'com_retorno', 'quitada'] as const;
const ETAPA_NOME = { sem_lote: 'Sem lote', em_lote: 'Em lote', protocolado: 'Protocolada', com_retorno: 'Com retorno', quitada: 'Quitada' };

/** Planilhas geradas dentro do pacote do contador: a auditoria é uma só, a do pacote. */
const dentroDoPacote = new WeakSet<Ctx>();
async function registrar(db: Db, ctx: Ctx, qual: string, filtros: unknown, linhas: number) {
  if (dentroDoPacote.has(ctx)) return;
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

// ---------------------------------------------------------------- contabilidade (ADR-072): o que o contador pede todo mês
const situacaoLanc = (e: any) => (e.situacao === 'estornado' ? `estornado por ${e.estornado_por ?? ''}`.trim() : e.estorno_de ? `estorno de ${e.estorno_de}` : 'lançado');

/** Livro diário da competência: uma linha por partida, para conferir débito = crédito em cada lançamento. */
export const diarioCsvSchema = listaSchema;
export async function diarioCsv(db: Db, ctx: Ctx, q: z.infer<typeof diarioCsvSchema>): Promise<Arquivo> {
  const r = await listarLancamentos(db, ctx, q);
  const linhas = r.lancamentos.flatMap((e) => e.partidas.map((p) => ({ e, p })));
  const cols: Coluna<{ e: any; p: any }>[] = [
    ['Data', (x) => x.e.data], ['Lançamento', (x) => x.e.codigo], ['Origem', (x) => x.e.origem_nome], ['Histórico', (x) => x.e.historico],
    ['Conta', (x) => x.p.conta.codigo, 'texto'], ['Nome da conta', (x) => x.p.conta.nome], ['Débito', (x) => x.p.debito], ['Crédito', (x) => x.p.credito],
    ['Complemento', (x) => x.p.memo], ['Situação', (x) => situacaoLanc(x.e)], ['Motivo do estorno', (x) => x.e.motivo_estorno],
  ];
  await registrar(db, ctx, 'contabil_diario', { competencia: r.competencia, origem: q.origem ?? null }, linhas.length);
  return { nome: `ligasystem-diario-${r.competencia}${q.origem ? `-${q.origem}` : ''}.csv`, csv: paraCsv(cols, linhas), linhas: linhas.length };
}

const periodoNome = (de: string, ate: string) => (de === ate ? de : `${de}-a-${ate}`);

export const balanceteCsvSchema = periodoSchema;
export async function balanceteCsv(db: Db, ctx: Ctx, q: z.infer<typeof balanceteCsvSchema>, pronto?: Awaited<ReturnType<typeof balancete>>): Promise<Arquivo> {
  const r = pronto ?? await balancete(db, ctx, q);
  const linhas: any[] = [...r.contas, { codigo: 'TOTAL', nome: r.totais.fechado ? 'Débitos = créditos' : 'NÃO FECHA', debitos: r.totais.debitos, creditos: r.totais.creditos, saldo_anterior: null, saldo_atual: null }];
  const cols: Coluna<any>[] = [
    ['Conta', (c) => c.codigo, 'texto'], ['Nome', (c) => c.nome], ['Tipo', (c) => c.tipo], ['Natureza', (c) => c.natureza], ['Nível', (c) => c.nivel],
    ['Saldo anterior', (c) => c.saldo_anterior], ['Débitos', (c) => c.debitos], ['Créditos', (c) => c.creditos], ['Saldo atual', (c) => c.saldo_atual],
  ];
  await registrar(db, ctx, 'contabil_balancete', q, r.contas.length);
  return { nome: `ligasystem-balancete-${periodoNome(q.de, q.ate)}.csv`, csv: paraCsv(cols, linhas), linhas: r.contas.length };
}

export const razaoCsvSchema = razaoSchema;
export async function razaoCsv(db: Db, ctx: Ctx, q: z.infer<typeof razaoCsvSchema>): Promise<Arquivo> {
  const r = await razao(db, ctx, q);
  const linhas: any[] = [{ data: null, codigo: null, historico: 'Saldo anterior', saldo: r.saldo_anterior }, ...r.movimentos,
    { data: null, codigo: null, historico: 'Saldo final', saldo: r.saldo_final }];
  const cols: Coluna<any>[] = [
    ['Data', (m) => m.data], ['Lançamento', (m) => m.codigo], ['Histórico', (m) => m.historico], ['Origem', (m) => m.origem], ['Complemento', (m) => m.memo],
    ['Débito', (m) => m.debito], ['Crédito', (m) => m.credito], ['Saldo', (m) => m.saldo],
  ];
  await registrar(db, ctx, 'contabil_razao', { ...q, conta: r.conta.codigo }, r.movimentos.length);
  return { nome: `ligasystem-razao-${r.conta.codigo}-${periodoNome(q.de, q.ate)}.csv`, csv: paraCsv(cols, linhas), linhas: r.movimentos.length };
}

/** DRE em linhas: grupo, contas do grupo e os subtotais na ordem da tela. */
export const dreCsvSchema = periodoSchema;
export async function dreCsv(db: Db, ctx: Ctx, q: z.infer<typeof dreCsvSchema>): Promise<Arquivo> {
  const r = await dre(db, ctx, q);
  type L = { linha: string; codigo: string | null; nome: string; valor: number | null };
  const bloco = (g: any): L[] => [{ linha: 'grupo', codigo: g.codigo, nome: g.nome, valor: g.valor }, ...g.contas.map((c: any) => ({ linha: 'conta', codigo: c.codigo, nome: c.nome, valor: c.valor }))];
  const sub = (nome: string, valor: number | null): L => ({ linha: 'subtotal', codigo: null, nome, valor });
  const linhas: L[] = [
    ...r.receitas.flatMap(bloco), sub('Receita total', r.total_receitas), sub('Resultado bruto (receitas − custos dos serviços)', r.resultado_bruto),
    ...r.despesas.flatMap(bloco), sub('Custos e despesas', r.total_custos_despesas), sub('Resultado do período', r.resultado), sub('Margem (%)', r.margem_pct),
  ];
  const cols: Coluna<L>[] = [['Linha', (l) => l.linha], ['Conta', (l) => l.codigo, 'texto'], ['Descrição', (l) => l.nome], ['Valor', (l) => l.valor]];
  await registrar(db, ctx, 'contabil_dre', q, linhas.length);
  return { nome: `ligasystem-dre-${periodoNome(q.de, q.ate)}.csv`, csv: paraCsv(cols, linhas), linhas: linhas.length };
}

export const balancoCsvSchema = balancoSchema;
export async function balancoCsv(db: Db, ctx: Ctx, q: z.infer<typeof balancoCsvSchema>): Promise<Arquivo> {
  const r = await balanco(db, ctx, q);
  type L = { grupo: string; codigo: string | null; nome: string; nivel: number | null; saldo: number };
  const de = (grupo: string, g: { contas: any[] }): L[] => g.contas.map((c) => ({ grupo, codigo: c.codigo, nome: c.nome, nivel: c.nivel, saldo: c.saldo }));
  const linhas: L[] = [
    ...de('Ativo', r.ativo), { grupo: 'Ativo', codigo: null, nome: 'Total do ativo', nivel: null, saldo: r.ativo.total },
    ...de('Passivo', r.passivo), { grupo: 'Passivo', codigo: null, nome: 'Total do passivo', nivel: null, saldo: r.passivo.total },
    ...de('Patrimônio líquido', r.patrimonio_liquido),
    { grupo: 'Patrimônio líquido', codigo: null, nome: 'Resultado do exercício (receitas − despesas)', nivel: null, saldo: r.patrimonio_liquido.resultado_do_exercicio },
    { grupo: 'Patrimônio líquido', codigo: null, nome: 'Total do patrimônio líquido', nivel: null, saldo: r.patrimonio_liquido.total },
    { grupo: 'Passivo + PL', codigo: null, nome: r.fechado ? 'Passivo + patrimônio líquido (fecha com o ativo)' : 'Passivo + patrimônio líquido (NÃO FECHA)', nivel: null, saldo: r.passivo_mais_pl },
  ];
  const cols: Coluna<L>[] = [['Grupo', (l) => l.grupo], ['Conta', (l) => l.codigo, 'texto'], ['Nome', (l) => l.nome], ['Nível', (l) => l.nivel], ['Saldo', (l) => l.saldo]];
  await registrar(db, ctx, 'contabil_balanco', { competencia: q.competencia, ate: r.ate }, linhas.length);
  return { nome: `ligasystem-balanco-${q.competencia}.csv`, csv: paraCsv(cols, linhas), linhas: linhas.length };
}

// ---------------------------------------------------------------- banco × contabilidade (ADR-078)
export const bancoContabilCsvSchema = bancoContabilSchema;
export async function bancoContabilCsv(db: Db, ctx: Ctx, q: z.infer<typeof bancoContabilSchema>, pronto?: Awaited<ReturnType<typeof bancoContabil>>): Promise<Arquivo> {
  const r = pronto ?? await bancoContabil(db, ctx, q);
  type L = { secao: string; data: string | null; tipo: string | null; descricao: string; conta: string | null; extrato: number | null; contabil: number | null; diferenca: number | null };
  const linhas: L[] = [
    { secao: 'Saldo', data: null, tipo: null, descricao: 'Saldo inicial', conta: null, extrato: r.extrato.saldo_inicial, contabil: r.contabil.saldo_inicial, diferenca: r.diferenca.inicial },
    { secao: 'Saldo', data: null, tipo: null, descricao: 'Entradas / débitos do mês', conta: null, extrato: r.extrato.entradas, contabil: r.contabil.debitos, diferenca: null },
    { secao: 'Saldo', data: null, tipo: null, descricao: 'Saídas / créditos do mês', conta: null, extrato: r.extrato.saidas, contabil: r.contabil.creditos, diferenca: null },
    { secao: 'Saldo', data: null, tipo: null, descricao: 'Saldo final', conta: null, extrato: r.extrato.saldo_final, contabil: r.contabil.saldo_final, diferenca: r.diferenca.final },
    ...r.extrato.contas.map((c) => ({ secao: 'Conta bancária', data: c.extrato_ate, tipo: null, descricao: `${c.apelido} (extrato até a data)`, conta: c.apelido,
                                      extrato: c.saldo_final, contabil: null, diferenca: null })),
    ...r.itens.map((i) => ({ secao: 'Diferença do mês', data: i.data, tipo: i.tipo_nome, descricao: i.descricao, conta: i.conta, extrato: i.extrato, contabil: i.contabil, diferenca: i.valor })),
  ];
  const cols: Coluna<L>[] = [['Seção', (l) => l.secao], ['Data', (l) => l.data], ['Motivo', (l) => l.tipo], ['Descrição', (l) => l.descricao], ['Conta bancária', (l) => l.conta],
    ['Extrato', (l) => l.extrato], ['Contabilidade', (l) => l.contabil], ['Diferença (extrato − contábil)', (l) => l.diferenca]];
  await registrar(db, ctx, 'contabil_banco', { competencia: q.competencia, diferenca: r.diferenca.final }, linhas.length);
  return { nome: `ligasystem-banco-contabil-${q.competencia}.csv`, csv: paraCsv(cols, linhas), linhas: linhas.length };
}

// ---------------------------------------------------------------- margem por convênio (ADR-074)
export const margemCsvSchema = margemSchema.and(z.object({ nivel: z.enum(['convenio', 'procedimento', 'convenio_procedimento']).default('convenio') }));
export async function margemCsv(db: Db, ctx: Ctx, q: z.infer<typeof margemCsvSchema>): Promise<Arquivo> {
  const r = await margemPorConvenio(db, ctx, q);
  const valores: Coluna<any>[] = [['Atendimentos', (x) => x.atendimentos], ['Receita prevista', (x) => x.receita_prevista], ['Glosa perdida', (x) => x.glosa_perdida],
    ['Em disputa', (x) => x.em_disputa], ['Receita líquida', (x) => x.receita_liquida], ['Recebido', (x) => x.recebido], ['Custo', (x) => x.custo],
    ['Margem', (x) => x.margem], ['Margem (%)', (x) => x.margem_pct], ['Margem se perder a disputa', (x) => x.margem_se_perder_disputa],
    ['Ticket líquido', (x) => x.ticket_liquido], ['Custo por atendimento', (x) => x.custo_por_atendimento], ['Atendimentos com custo incompleto', (x) => x.atendimentos_sem_custo]];
  const [linhas, cols]: [any[], Coluna<any>[]] =
    q.nivel === 'convenio' ? [[...r.por_convenio, { nome: 'TOTAL', registro_ans: null, ...r.total }], [['Convênio', (c) => c.nome], ['Registro ANS', (c) => c.registro_ans, 'texto'], ...valores]]
    : q.nivel === 'procedimento' ? [r.por_procedimento, [['Código', (p) => p.codigo, 'texto'], ['Procedimento', (p) => p.nome], ['Convênios', (p) => p.convenios.join(', ')], ...valores]]
    : [r.por_convenio.flatMap((c) => c.procedimentos.map((p) => ({ ...p, convenio: c.nome }))),
       [['Convênio', (p) => p.convenio], ['Código', (p) => p.codigo, 'texto'], ['Procedimento', (p) => p.nome], ...valores]];
  await registrar(db, ctx, `margem_${q.nivel}`, { de: r.periodo.de, ate: r.periodo.ate, convenio_id: q.convenio_id ?? null }, linhas.length);
  return { nome: `ligasystem-margem-${q.nivel.replace('_', '-')}-${r.periodo.de}${r.periodo.de === r.periodo.ate ? '' : `-a-${r.periodo.ate}`}.csv`, csv: paraCsv(cols, linhas), linhas: linhas.length };
}

// ---------------------------------------------------------------- pacote do contador (ADR-079): um ZIP por competência
export const pacoteSchema = z.object({ competencia: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use AAAA-MM') });
export async function pacoteContador(db: Db, ctx: Ctx, q: z.infer<typeof pacoteSchema>) {
  const comp = q.competencia;
  const silencioso: Ctx = { ...ctx };
  dentroDoPacote.add(silencioso);
  const planilhas: { arquivo: string; titulo: string; a: Arquivo | null; erro?: string }[] = [];
  const junta = async (arquivo: string, titulo: string, f: () => Promise<Arquivo>) => {
    try { planilhas.push({ arquivo, titulo, a: await f() }); }
    catch (e) { if (e instanceof AppError) planilhas.push({ arquivo, titulo, a: null, erro: e.message }); else throw e; }
  };
  const bal = await balancete(db, ctx, { de: comp, ate: comp });
  const banco = await bancoContabil(db, ctx, { competencia: comp }).catch((e) => { if (e instanceof AppError) return e; throw e; });
  await junta(`01-diario-${comp}.csv`, 'Livro diário (uma linha por partida)', () => diarioCsv(db, silencioso, { competencia: comp }));
  await junta(`02-balancete-${comp}.csv`, 'Balancete de verificação', () => balanceteCsv(db, silencioso, { de: comp, ate: comp }, bal));
  await junta(`03-dre-${comp}.csv`, 'DRE do mês', () => dreCsv(db, silencioso, { de: comp, ate: comp }));
  await junta(`04-balanco-${comp}.csv`, 'Balanço patrimonial no fim do mês', () => balancoCsv(db, silencioso, { competencia: comp }));
  await junta(`05-retencoes-por-convenio-${comp}.csv`, 'Retenções na fonte por convênio', () => retencoesCsv(db, silencioso, { de: comp, ate: comp, nivel: 'convenio' }));
  await junta(`06-retencoes-creditos-${comp}.csv`, 'Retenções na fonte por crédito no banco', () => retencoesCsv(db, silencioso, { de: comp, ate: comp, nivel: 'creditos' }));
  await junta(`07-banco-contabilidade-${comp}.csv`, 'Banco × contabilidade', async () => { if (banco instanceof AppError) throw banco; return bancoContabilCsv(db, silencioso, { competencia: comp }, banco); });

  const { rows: [t] } = await db.query(`SELECT name, cnpj FROM tenants WHERE id = $1`, [ctx.tenantId]);
  const per = (await listarPeriodos(db)).periodos.find((x) => x.competencia === comp);
  const pend = await previaIntegracao(db, ctx, comp);
  const agora = new Date();
  const quando = agora.toLocaleString('pt-BR', { timeZone: ctx.timezone });
  const mmaa = `${comp.slice(5)}/${comp.slice(0, 4)}`;
  const brl = (v: number) => `${v < 0 ? '-' : ''}R$ ${Math.abs(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const situacao = ({ fechado: 'fechada', reaberto: 'reaberta' } as Record<string, string>)[per?.situacao ?? ''] ?? 'aberta';
  const avisos = [
    per?.situacao !== 'fechado' ? `A competência ${mmaa} está ${situacao}: os números ainda podem mudar. Feche a competência antes de enviar.` : null,
    pend.pendentes || pend.a_estornar ? `Há ${pend.pendentes} fato(s) do operacional a integrar e ${pend.a_estornar} estorno(s) pendente(s) em ${mmaa}: rode "Integrar o operacional".` : null,
    !bal.totais.fechado ? 'O balancete não fecha (débitos diferentes de créditos).' : null,
    !(banco instanceof AppError) && !banco.conferido ? `O saldo do extrato e o de Bancos diferem em ${brl(banco.diferenca.final)} no fim do mês: veja a planilha 07.` : null,
    ...planilhas.filter((p) => !p.a).map((p) => `${p.titulo}: ${p.erro}`),
  ].filter(Boolean) as string[];
  const leiame = [
    `Pacote do contador - ${t?.name ?? ''}${t?.cnpj ? ` (CNPJ ${t.cnpj})` : ''}`,
    `Competência: ${mmaa}`,
    `Situação da competência: ${situacao}${per?.situacao === 'fechado' && per.fechado_em ? ` (por ${per.fechado_por})` : per?.situacao === 'reaberto' ? ` (motivo: ${per.motivo_reabertura ?? '-'})` : ''}`,
    `Gerado em ${quando} por ${ctx.actorName}`,
    '',
    'Arquivos (CSV com ponto e vírgula, vírgula decimal e UTF-8; abrem direto no Excel ou LibreOffice):',
    ...planilhas.map((p) => `  ${p.arquivo.padEnd(42)} ${p.titulo}${p.a ? ` - ${p.a.linhas} linha(s)` : ' - não gerado'}`),
    '',
    'Conferência:',
    `  Balancete: débitos ${brl(bal.totais.debitos)}, créditos ${brl(bal.totais.creditos)} - ${bal.totais.fechado ? 'fecha' : 'NÃO FECHA'}`,
    !(banco instanceof AppError) ? `  Banco × contabilidade: extrato ${brl(banco.extrato.saldo_final)}, Bancos ${brl(banco.contabil.saldo_final)} - ${banco.conferido ? 'confere' : `diferença de ${brl(banco.diferenca.final)}`}` : '  Banco × contabilidade: sem a conta de integração de Bancos',
    `  Fatos do operacional a integrar: ${pend.pendentes}; estornos pendentes: ${pend.a_estornar}`,
    '',
    avisos.length ? 'ATENÇÃO:' : 'Nenhuma pendência encontrada.',
    ...avisos.map((a) => `  - ${a}`),
    '',
  ].join('\r\n');
  const arquivos = [{ nome: 'LEIAME.txt', conteudo: '\ufeff' + leiame }, ...planilhas.filter((p) => p.a).map((p) => ({ nome: p.arquivo, conteudo: p.a!.csv }))];
  const corpo = zip(arquivos, agora, ctx.timezone);
  await audit(db, ctx, { entity: 'exportacao', entityId: 'contabil_pacote', action: 'exportacao',
    diff: { filtros: { competencia: comp }, arquivos: arquivos.map((a) => a.nome), avisos: avisos.length, bytes: corpo.length } });
  return { nome: `ligasystem-contador-${comp}.zip`, corpo, arquivos: arquivos.length, avisos };
}

// ---------------------------------------------------------------- extrato de honorários do profissional (ADR-080)
export async function honorariosCsv(db: Db, ctx: Ctx, id: string): Promise<Arquivo> {
  const r = await obterApuracao(db, ctx, id);
  type L = (typeof r.itens)[number];
  const cols: Coluna<L>[] = [['Data', (i) => i.data], ['Atendimento', (i) => i.protocolo], ['Paciente', (i) => i.paciente], ['Procedimento', (i) => i.procedimento],
    ['Convênio', (i) => i.convenio ?? 'Particular'], ['Base', (i) => (i.base === 'producao' ? 'Produção (previsto)' : 'Recebido no mês')], ['Valor da base', (i) => i.base_valor],
    ['Regra', (i) => i.regra], ['Honorário', (i) => i.valor]];
  await registrar(db, ctx, 'honorarios_extrato', { apuracao: id, profissional: r.profissional, competencia: r.competencia }, r.itens.length);
  const nome = r.profissional.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
  return { nome: `ligasystem-honorarios-${r.competencia}-${nome}.csv`, csv: paraCsv(cols, r.itens), linhas: r.itens.length };
}

// ---------------------------------------------------------------- retenções na fonte de contas a pagar (ADR-081)
export async function retencoesPagarCsv(db: Db, ctx: Ctx, competencia: string): Promise<Arquivo> {
  const r = await listarRetencoes(db, ctx, { competencia });
  type L = (typeof r.itens)[number];
  const cols: Coluna<L>[] = [['Tributo', (i) => TRIBUTOS[i.tributo as keyof typeof TRIBUTOS].nome], ['Código', (i) => TRIBUTOS[i.tributo as keyof typeof TRIBUTOS].codigo, 'texto'],
    ['Fornecedor', (i) => i.fornecedor], ['CNPJ', (i) => i.cnpj, 'texto'], ['Nota', (i) => i.titulo.documento, 'texto'], ['Descrição', (i) => i.titulo.descricao],
    ['Emissão', (i) => i.titulo.emissao], ['Pagamento', (i) => i.titulo.pago_em], ['Base', (i) => i.base], ['Alíquota (%)', (i) => i.aliquota], ['Retido', (i) => i.valor],
    ['Guia', (i) => i.guia && i.guia.situacao !== 'cancelado' ? i.guia.documento : '', 'texto'], ['Situação da guia', (i) => (i.guia && i.guia.situacao !== 'cancelado' ? i.guia.situacao : 'pendente')]];
  await registrar(db, ctx, 'retencoes_pagar', { competencia }, r.itens.length);
  return { nome: `ligasystem-retencoes-pagar-${competencia}.csv`, csv: paraCsv(cols, r.itens), linhas: r.itens.length };
}
