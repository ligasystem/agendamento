/**
 * Contabilidade em partidas dobradas (ADR-055).
 *  - plano de contas hierárquico: 1 ativo, 2 passivo, 3 patrimônio líquido, 4 receitas, 5 custos e despesas; sintéticas agrupam,
 *    analíticas recebem lançamentos; natureza devedora (1 e 5) ou credora (2, 3 e 4), com contas redutoras (ex.: depreciação
 *    acumulada) de natureza invertida; plano padrão hospitalar carregado uma vez; conta só é inativada com saldo zero;
 *  - lançamento LC-AAAA-NNNNNN: data (não futura), histórico, duas ou mais partidas em contas analíticas ativas, débitos = créditos;
 *    nunca em competência fechada; estorno por lançamento inverso com motivo, na data de hoje;
 *  - integração por competência, sem duplicar (a origem e a referência não se repetem), pelas contas de integração:
 *      contas a pagar: provisão no vencimento (D despesa da categoria, C fornecedores) e pagamento (D fornecedores, C bancos ou
 *      caixa, juros em despesas financeiras e desconto em receitas financeiras); título cancelado depois de provisionado é estornado;
 *      particulares pagos: D caixa, C receita de particulares;
 *      repasses de convênio (demonstrativo registrado): D bancos, C receita de convênios; demonstrativo estornado é estornado;
 *      depreciação do patrimônio (ADR-038): D despesa de depreciação, C depreciação acumulada;
 *      retenção na fonte do repasse (ADR-070), na data do crédito conciliado: D tributos retidos a compensar, C bancos
 *      (o demonstrativo entrou bruto em bancos; o banco recebeu o líquido); conciliação desfeita ou refeita é estornada;
 *  - relatório das retenções na fonte por competência e convênio (fonte pagadora), para compensar na apuração;
 *  - fechamento da competência com a integração em dia; reabertura pelo admin com motivo;
 *  - relatórios: balancete (saldo anterior, débitos, créditos, saldo atual, somando nas sintéticas), razão de uma conta,
 *    DRE e balanço patrimonial (com o resultado do exercício no patrimônio líquido).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { depreciacaoCompetencias } from './patrimonio.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : String(d).slice(0, 10));
const r2 = (v: number) => Math.round(v * 100) / 100;
const cents = (v: number) => Math.round(v * 100);
const fimDoMes = (c: string) => { const [a, m] = c.split('-').map(Number); return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10); };

export const CHAVES = {
  caixa: 'Caixa', bancos: 'Bancos', fornecedores: 'Fornecedores', receita_convenios: 'Receita de convênios', receita_particular: 'Receita de particulares',
  despesa_materiais: 'Despesa: materiais', despesa_medicamentos: 'Despesa: medicamentos', despesa_servicos: 'Despesa: serviços',
  despesa_utilidades: 'Despesa: água, luz e telefone', despesa_impostos: 'Despesa: impostos e taxas', despesa_pessoal: 'Despesa: pessoal',
  despesa_outros: 'Despesa: outros', despesas_financeiras: 'Despesas financeiras (juros)', receitas_financeiras: 'Receitas financeiras (descontos)',
  depreciacao_despesa: 'Despesa de depreciação', depreciacao_acumulada: 'Depreciação acumulada',
  tributos_retidos: 'Tributos retidos na fonte a compensar', retencoes_recolher: 'Tributos retidos de terceiros a recolher',
  cartoes_receber: 'Cartões a receber', despesa_cartao: 'Taxas de cartão', despesa_antecipacao: 'Antecipação de recebíveis de cartão',
} as const;
type Chave = keyof typeof CHAVES;
const GRUPOS: Record<string, string> = { 1: 'Ativo', 2: 'Passivo', 3: 'Patrimônio líquido', 4: 'Receitas', 5: 'Custos e despesas' };
const naturezaDoGrupo = (code: string) => (['1', '5'].includes(code[0]) ? 'devedora' : 'credora');
const ORIGENS: Record<string, string> = { manual: 'Manual', contas_pagar_provisao: 'Contas a pagar (provisão)', contas_pagar_pagamento: 'Contas a pagar (pagamento)',
  particular: 'Particular', convenio: 'Convênio', depreciacao: 'Depreciação', retencao_convenio: 'Retenção na fonte (convênio)', cartao: 'Cartão (crédito da adquirente)', estorno: 'Estorno' };

/** Plano padrão: [código, nome, chave de integração?, natureza invertida?]. Sintética = tem filhas. */
const PLANO_PADRAO: [string, string, Chave?, boolean?][] = [
  ['1', 'Ativo'], ['1.1', 'Ativo circulante'], ['1.1.01', 'Disponibilidades'], ['1.1.01.001', 'Caixa', 'caixa'], ['1.1.01.002', 'Bancos conta movimento', 'bancos'],
  ['1.1.02', 'Créditos a receber'], ['1.1.02.001', 'Convênios a receber'], ['1.1.02.002', 'Pacientes particulares a receber'],
  ['1.1.02.003', 'Cartões a receber', 'cartoes_receber'],
  ['1.1.03', 'Estoques'], ['1.1.03.001', 'Materiais e medicamentos'],
  ['1.1.04', 'Tributos a recuperar'], ['1.1.04.001', 'Tributos retidos na fonte a compensar', 'tributos_retidos'],
  ['1.2', 'Ativo não circulante'], ['1.2.01', 'Imobilizado'], ['1.2.01.001', 'Equipamentos médico-hospitalares'], ['1.2.01.002', 'Móveis e utensílios'],
  ['1.2.01.003', '(-) Depreciação acumulada', 'depreciacao_acumulada', true],
  ['2', 'Passivo'], ['2.1', 'Passivo circulante'], ['2.1.01', 'Fornecedores'], ['2.1.01.001', 'Fornecedores', 'fornecedores'],
  ['2.1.02', 'Obrigações trabalhistas'], ['2.1.02.001', 'Salários a pagar'], ['2.1.03', 'Obrigações fiscais'], ['2.1.03.001', 'Impostos a recolher'],
  ['2.1.03.002', 'Tributos retidos de terceiros a recolher', 'retencoes_recolher'],
  ['3', 'Patrimônio líquido'], ['3.1', 'Capital social'], ['3.1.01', 'Capital'], ['3.1.01.001', 'Capital social integralizado'],
  ['3.2', 'Resultados'], ['3.2.01', 'Lucros ou prejuízos'], ['3.2.01.001', 'Lucros ou prejuízos acumulados'],
  ['4', 'Receitas'], ['4.1', 'Receita de serviços hospitalares'], ['4.1.01', 'Serviços de saúde'], ['4.1.01.001', 'Receita de convênios', 'receita_convenios'],
  ['4.1.01.002', 'Receita de particulares', 'receita_particular'], ['4.1.01.003', 'Receita SUS'],
  ['4.2', 'Receitas financeiras'], ['4.2.01', 'Receitas financeiras'], ['4.2.01.001', 'Descontos obtidos e rendimentos', 'receitas_financeiras'],
  ['5', 'Custos e despesas'], ['5.1', 'Custos dos serviços prestados'], ['5.1.01', 'Insumos e serviços'], ['5.1.01.001', 'Materiais', 'despesa_materiais'],
  ['5.1.01.002', 'Medicamentos', 'despesa_medicamentos'], ['5.1.01.003', 'Serviços de terceiros', 'despesa_servicos'],
  ['5.2', 'Despesas operacionais'], ['5.2.01', 'Despesas gerais'], ['5.2.01.001', 'Pessoal', 'despesa_pessoal'], ['5.2.01.002', 'Água, luz e telefone', 'despesa_utilidades'],
  ['5.2.01.003', 'Impostos e taxas', 'despesa_impostos'], ['5.2.01.004', 'Depreciação', 'depreciacao_despesa'], ['5.2.01.005', 'Outras despesas', 'despesa_outros'],
  ['5.3', 'Despesas financeiras'], ['5.3.01', 'Despesas financeiras'], ['5.3.01.001', 'Juros e tarifas bancárias', 'despesas_financeiras'],
  ['5.3.01.002', 'Taxas de cartão', 'despesa_cartao'],
  ['5.3.01.003', 'Antecipação de recebíveis de cartão', 'despesa_antecipacao'],
];

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD');
const competencia = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'competência no formato AAAA-MM');
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const valor = z.number().positive().max(1_000_000_000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'no máximo 2 casas decimais');

export const contaSchema = z.object({
  codigo: z.string().trim().regex(/^[1-5](\.\d+)*$/, 'código como 1.1.01.001'), nome: texto(2, 120),
  tipo: z.enum(['sintetica', 'analitica']), natureza: z.enum(['devedora', 'credora']).optional(),
});
export const editarContaSchema = z.object({ nome: texto(2, 120).optional(), ativa: z.boolean().optional() });
export const integracaoSchema = z.object({ chave: z.enum(Object.keys(CHAVES) as [Chave, ...Chave[]]), conta_id: z.string().uuid() });
export const lancamentoSchema = z.object({
  data: dia, historico: texto(5, 500),
  partidas: z.array(z.object({ conta_id: z.string().uuid(), debito: valor.optional(), credito: valor.optional(), memo: texto(1, 200).optional() })
    .refine((p) => (p.debito == null) !== (p.credito == null), { message: 'Cada partida tem débito ou crédito (um dos dois)' })).min(2).max(50),
});
export const estornoSchema = z.object({ motivo: texto(5, 500) });
export const competenciaSchema = z.object({ competencia });
export const periodoSchema = z.object({ de: competencia, ate: competencia }).refine((b) => b.ate >= b.de, { message: 'O fim vem depois do início', path: ['ate'] });
export const razaoSchema = z.object({ conta_id: z.string().uuid(), de: competencia, ate: competencia });
export const balancoSchema = z.object({ competencia });
export const listaSchema = z.object({ competencia: competencia.optional(), origem: z.enum(Object.keys(ORIGENS) as [string, ...string[]]).optional() });

/** Reserva n códigos seguidos (PREFIXO-AAAA-NNNNNN) numa consulta só. */
async function reservarCodigos(db: Db, ctx: Ctx, prefixo: string, n: number) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + $3 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`, n]);
  return Array.from({ length: n }, (_, i) => `${prefixo}-${ano}-${String(k.value - n + 1 + i).padStart(6, '0')}`);
}
const contador = async (db: Db, ctx: Ctx, prefixo: string) => (await reservarCodigos(db, ctx, prefixo, 1))[0];

// ------------------------------------------------------------------ plano de contas
const contaDto = (c: any) => ({
  id: c.id, codigo: c.code, nome: c.name, tipo: c.kind, natureza: c.nature, grupo: GRUPOS[c.code[0]], nivel: c.code.split('.').length,
  pai_id: c.parent_id, integracao: c.integration_key, integracao_nome: c.integration_key ? CHAVES[c.integration_key as Chave] : null, ativa: c.active,
  redutora: c.nature !== naturezaDoGrupo(c.code),
});
const ordemCodigo = `string_to_array(code, '.')::int[]`;

export async function listarContas(db: Db) {
  const { rows } = await db.query(`SELECT * FROM accounting_accounts ORDER BY ${ordemCodigo}`);
  const contas = rows.map(contaDto);
  const configuradas = new Set(contas.map((c) => c.integracao).filter(Boolean));
  return { contas, integracao: Object.entries(CHAVES).map(([k, nome]) => ({ chave: k, nome, conta: contas.find((c) => c.integracao === k) ?? null })),
           integracao_pendente: Object.keys(CHAVES).filter((k) => !configuradas.has(k)) };
}

export async function carregarPlanoPadrao(db: Db, ctx: Ctx) {
  const { rows: [n] } = await db.query(`SELECT count(*)::int AS n FROM accounting_accounts`);
  if (n.n) throw new AppError(409, 'PLANO_JA_EXISTE', 'O plano de contas já tem contas: o padrão só é carregado num plano vazio');
  const ids = new Map<string, string>();
  for (const [code, name, chave, redutora] of PLANO_PADRAO) {
    const temFilhas = PLANO_PADRAO.some(([c]) => c.startsWith(code + '.'));
    const pai = code.includes('.') ? ids.get(code.slice(0, code.lastIndexOf('.')))! : null;
    const nat = naturezaDoGrupo(code);
    const { rows: [c] } = await db.query(
      `INSERT INTO accounting_accounts (tenant_id, code, name, kind, nature, parent_id, integration_key, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [ctx.tenantId, code, name, temFilhas ? 'sintetica' : 'analitica', redutora ? (nat === 'devedora' ? 'credora' : 'devedora') : nat, pai, chave ?? null, ator(ctx)]);
    ids.set(code, c.id);
  }
  await audit(db, ctx, { entity: 'accounting_plan', entityId: 'padrao', action: 'carga', diff: { contas: PLANO_PADRAO.length } });
  return listarContas(db);
}

/** Acrescenta ao plano as contas do padrão que faltam (pelo código), com a conta-mãe, e liga as chaves de integração livres. */
export async function completarPlanoPadrao(db: Db, ctx: Ctx) {
  const { rows } = await db.query(`SELECT id, code, integration_key FROM accounting_accounts`);
  if (!rows.length) throw new AppError(409, 'PLANO_VAZIO', 'O plano está vazio: carregue o plano padrão');
  const ids = new Map<string, string>(rows.map((r: any) => [r.code, r.id]));
  const usadas = new Set(rows.map((r: any) => r.integration_key).filter(Boolean));
  const criadas: string[] = [], ligadas: string[] = [];
  for (const [code, name, chave, redutora] of PLANO_PADRAO) {
    if (ids.has(code)) {
      if (chave && !usadas.has(chave)) {
        const { rowCount } = await db.query(`UPDATE accounting_accounts SET integration_key = $2 WHERE id = $1 AND kind = 'analitica' AND active AND integration_key IS NULL`, [ids.get(code), chave]);
        if (rowCount) { usadas.add(chave); ligadas.push(code); }
      }
      continue;
    }
    const paiCod = code.includes('.') ? code.slice(0, code.lastIndexOf('.')) : null;
    if (paiCod && !ids.has(paiCod)) continue;
    const { rows: [pai] } = paiCod ? await db.query(`SELECT kind, (SELECT count(*) FROM accounting_entry_lines x WHERE x.account_id = a.id)::int AS usos FROM accounting_accounts a WHERE id = $1`, [ids.get(paiCod)]) : { rows: [null] };
    if (pai && pai.kind === 'analitica' && pai.usos > 0) continue;      // a conta-mãe já recebeu lançamentos: não vira sintética
    if (pai?.kind === 'analitica') await db.query(`UPDATE accounting_accounts SET kind = 'sintetica' WHERE id = $1`, [ids.get(paiCod!)]);
    const temFilhas = PLANO_PADRAO.some(([c]) => c.startsWith(code + '.'));
    const nat = naturezaDoGrupo(code);
    const k = chave && !usadas.has(chave) ? chave : null;
    const { rows: [c] } = await db.query(
      `INSERT INTO accounting_accounts (tenant_id, code, name, kind, nature, parent_id, integration_key, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [ctx.tenantId, code, name, temFilhas ? 'sintetica' : 'analitica', redutora ? (nat === 'devedora' ? 'credora' : 'devedora') : nat, paiCod ? ids.get(paiCod) : null, k, ator(ctx)]);
    ids.set(code, c.id); criadas.push(code);
    if (k) { usadas.add(k); ligadas.push(code); }
  }
  if (criadas.length || ligadas.length) await audit(db, ctx, { entity: 'accounting_plan', entityId: 'padrao', action: 'complemento', diff: { criadas, ligadas } });
  return { criadas, integracoes_ligadas: ligadas, ...(await listarContas(db)) };
}

/** Retenções na fonte dos repasses de convênio conciliados, por competência e convênio (fonte pagadora). */
export async function retencoes(db: Db, _ctx: Ctx, q: z.infer<typeof periodoSchema>) {
  const de = `${q.de}-01`, ate = fimDoMes(q.ate);
  const { rows } = await db.query(
    `SELECT l.id, l.posted_on::text AS data, to_char(l.posted_on, 'YYYY-MM') AS competencia, l.amount::float AS liquido, b.nickname AS conta,
            l.withheld_ir::float AS ir, l.withheld_pcc::float AS pcc, l.withheld_iss::float AS iss, l.withheld_other::float AS outras,
            r.insurer_id, r.convenio, r.registro_ans, r.demonstrativos, r.bruto
       FROM bank_statement_lines l JOIN bank_accounts b ON b.id = l.account_id
       JOIN LATERAL (SELECT min(i.id::text)::uuid AS insurer_id, string_agg(DISTINCT i.name, ', ') AS convenio,
                            string_agg(DISTINCT i.ans_code, ', ') AS registro_ans,
                            string_agg(ip.statement_number, ', ' ORDER BY ip.statement_number) AS demonstrativos,
                            sum((SELECT coalesce(sum(x.paid_amount), 0) FROM insurer_payment_items x WHERE x.payment_id = ip.id))::float AS bruto
                       FROM bank_line_insurer_payments v JOIN insurer_payments ip ON ip.id = v.insurer_payment_id JOIN insurers i ON i.id = ip.insurer_id
                      WHERE v.line_id = l.id) r ON true
      WHERE l.match_kind = 'repasse_convenio' AND l.posted_on BETWEEN $1 AND $2
        AND l.withheld_ir + l.withheld_pcc + l.withheld_iss + l.withheld_other > 0
      ORDER BY l.posted_on, r.convenio`, [de, ate]);
  const zero = () => ({ creditos: 0, bruto: 0, ir: 0, pis_cofins_csll: 0, iss: 0, outras: 0, total_retido: 0, liquido: 0 });
  const somar = (a: ReturnType<typeof zero>, r: any) => {
    a.creditos++; a.bruto += r.bruto; a.ir += r.ir; a.pis_cofins_csll += r.pcc; a.iss += r.iss; a.outras += r.outras;
    a.total_retido += r.ir + r.pcc + r.iss + r.outras; a.liquido += r.liquido;
  };
  const fechar = (a: ReturnType<typeof zero>) => Object.fromEntries(Object.keys(zero()).map((k) => [k, k === 'creditos' ? (a as any)[k] : r2((a as any)[k])])) as ReturnType<typeof zero>;
  const total = zero(), grupos = new Map<string, any>();
  for (const r of rows) {
    somar(total, r);
    const k = `${r.competencia}|${r.insurer_id}`;
    const g = grupos.get(k) ?? grupos.set(k, { competencia: r.competencia, convenio: { id: r.insurer_id, nome: r.convenio, registro_ans: r.registro_ans }, ...zero() }).get(k);
    somar(g, r);
  }
  return {
    periodo: { de: q.de, ate: q.ate }, total: fechar(total),
    por_competencia_convenio: [...grupos.values()].map((g) => ({ ...g, ...fechar(g) })),
    creditos: rows.map((r: any) => ({ id: r.id, data: r.data, conta: r.conta, convenio: r.convenio, demonstrativos: r.demonstrativos, bruto: r2(r.bruto),
      ir: r.ir, pis_cofins_csll: r.pcc, iss: r.iss, outras: r.outras, total_retido: r2(r.ir + r.pcc + r.iss + r.outras), liquido: r.liquido })),
  };
}

export async function criarConta(db: Db, ctx: Ctx, b: z.infer<typeof contaSchema>) {
  const { rows: [ex] } = await db.query(`SELECT id FROM accounting_accounts WHERE code = $1`, [b.codigo]);
  if (ex) throw new AppError(409, 'CODIGO_EM_USO', `Já existe a conta ${b.codigo}`);
  let pai: any = null;
  if (b.codigo.includes('.')) {
    const codPai = b.codigo.slice(0, b.codigo.lastIndexOf('.'));
    ({ rows: [pai] } = await db.query(`SELECT * FROM accounting_accounts WHERE code = $1`, [codPai]));
    if (!pai) throw new AppError(422, 'CONTA_PAI_INEXISTENTE', `Crie antes a conta ${codPai}`);
    if (pai.kind !== 'sintetica') throw new AppError(422, 'PAI_ANALITICO', `A conta ${codPai} é analítica e não agrupa outras`);
    if (!pai.active) throw new AppError(422, 'PAI_INATIVO', `A conta ${codPai} está inativa`);
  } else if (b.tipo !== 'sintetica') throw new AppError(422, 'GRUPO_SINTETICO', 'Os grupos de 1 a 5 são contas sintéticas');
  const natureza = b.natureza ?? (pai ? pai.nature : naturezaDoGrupo(b.codigo));
  const { rows: [c] } = await db.query(
    `INSERT INTO accounting_accounts (tenant_id, code, name, kind, nature, parent_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [ctx.tenantId, b.codigo, b.nome, b.tipo, natureza, pai?.id ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'accounting_account', entityId: c.id, action: 'criacao', diff: { codigo: b.codigo, nome: b.nome, tipo: b.tipo, natureza } });
  return contaDto(c);
}

async function saldoConta(db: Db, contaId: string) {
  const { rows: [s] } = await db.query(`SELECT COALESCE(sum(debit - credit), 0)::float AS s FROM accounting_entry_lines WHERE account_id = $1`, [contaId]);
  return r2(s.s);
}

export async function editarConta(db: Db, ctx: Ctx, id: string, b: z.infer<typeof editarContaSchema>) {
  const { rows: [c] } = await db.query(`SELECT * FROM accounting_accounts WHERE id = $1 FOR UPDATE`, [id]);
  if (!c) throw notFound('Conta contábil');
  if (b.ativa === false && c.active) {
    if (c.integration_key) throw new AppError(422, 'CONTA_DE_INTEGRACAO', `A conta ${c.code} é usada na integração (${CHAVES[c.integration_key as Chave]}): troque antes`);
    if (c.kind === 'analitica' && (await saldoConta(db, id)) !== 0) throw new AppError(422, 'SALDO_NAO_ZERADO', `A conta ${c.code} tem saldo: zere antes de inativar`);
    const { rows: [f] } = await db.query(`SELECT count(*)::int AS n FROM accounting_accounts WHERE parent_id = $1 AND active`, [id]);
    if (f.n) throw new AppError(422, 'FILHAS_ATIVAS', `A conta ${c.code} tem contas ativas abaixo dela`);
  }
  const { rows: [u] } = await db.query(`UPDATE accounting_accounts SET name = COALESCE($2, name), active = COALESCE($3, active) WHERE id = $1 RETURNING *`,
    [id, b.nome ?? null, b.ativa ?? null]);
  await audit(db, ctx, { entity: 'accounting_account', entityId: id, action: 'alteracao', diff: { de: { nome: c.name, ativa: c.active }, para: b } });
  return contaDto(u);
}

export async function definirIntegracao(db: Db, ctx: Ctx, b: z.infer<typeof integracaoSchema>) {
  const { rows: [c] } = await db.query(`SELECT * FROM accounting_accounts WHERE id = $1 FOR UPDATE`, [b.conta_id]);
  if (!c) throw notFound('Conta contábil');
  if (c.kind !== 'analitica' || !c.active) throw new AppError(422, 'CONTA_INVALIDA', 'A integração usa uma conta analítica ativa');
  if (c.integration_key && c.integration_key !== b.chave) throw new AppError(409, 'CONTA_EM_USO', `A conta ${c.code} já integra "${CHAVES[c.integration_key as Chave]}"`);
  const { rows: [ant] } = await db.query(`SELECT code FROM accounting_accounts WHERE integration_key = $1`, [b.chave]);
  await db.query(`UPDATE accounting_accounts SET integration_key = NULL WHERE integration_key = $1`, [b.chave]);
  await db.query(`UPDATE accounting_accounts SET integration_key = $2 WHERE id = $1`, [b.conta_id, b.chave]);
  await audit(db, ctx, { entity: 'accounting_account', entityId: b.conta_id, action: 'integracao', diff: { chave: b.chave, de: ant?.code ?? null, para: c.code } });
  return listarContas(db);
}

// ------------------------------------------------------------------ lançamentos
async function periodoFechado(db: Db, comp: string) {
  const { rows: [p] } = await db.query(`SELECT status FROM accounting_periods WHERE competence = $1`, [comp]);
  return p?.status === 'fechado';
}

type Partida = { conta_id: string; debito?: number; credito?: number; memo?: string };
/**
 * Grava um lançamento e as partidas numa consulta só. A integração passa `validado` (competência aberta e contas de
 * integração ativas e analíticas já conferidas uma vez) e o `codigo` já reservado, para não repetir idas ao banco.
 */
async function gravar(db: Db, ctx: Ctx, e: { data: string; historico: string; origem: string; ref?: string | null; estornoDe?: string; motivo?: string },
                      partidas: Partida[], opts: { validado?: boolean; codigo?: string } = {}) {
  const comp = e.data.slice(0, 7);
  if (!opts.validado) {
    if (await periodoFechado(db, comp)) throw new AppError(422, 'PERIODO_FECHADO', `A competência ${comp} está fechada`);
    const ids = [...new Set(partidas.map((p) => p.conta_id))];
    const { rows: contas } = await db.query(`SELECT id, code, kind, active FROM accounting_accounts WHERE id = ANY($1::uuid[])`, [ids]);
    for (const id of ids) {
      const c = contas.find((x: any) => x.id === id);
      if (!c) throw new AppError(422, 'CONTA_INEXISTENTE', 'Conta contábil não encontrada');
      if (c.kind !== 'analitica') throw new AppError(422, 'CONTA_SINTETICA', `A conta ${c.code} é sintética: lance numa conta analítica`);
      if (!c.active) throw new AppError(422, 'CONTA_INATIVA', `A conta ${c.code} está inativa`);
    }
  }
  const deb = partidas.reduce((s, p) => s + cents(p.debito ?? 0), 0), cred = partidas.reduce((s, p) => s + cents(p.credito ?? 0), 0);
  if (deb !== cred) throw new AppError(422, 'PARTIDAS_DESIGUAIS', `Débitos (${(deb / 100).toFixed(2)}) diferentes dos créditos (${(cred / 100).toFixed(2)})`);
  if (!partidas.some((p) => p.debito) || !partidas.some((p) => p.credito)) throw new AppError(422, 'PARTIDAS_DESIGUAIS', 'O lançamento precisa de ao menos um débito e um crédito');
  const code = opts.codigo ?? await contador(db, ctx, 'LC');
  const { rows: [x] } = await db.query(
    `WITH e AS (
       INSERT INTO accounting_entries (tenant_id, code, entry_date, competence, history, origin, source_ref, amount, reversal_of, reversal_reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id)
     , l AS (
       INSERT INTO accounting_entry_lines (tenant_id, entry_id, account_id, debit, credit, memo)
       SELECT $1, e.id, p.conta, p.deb, p.cred, p.memo FROM e, unnest($12::uuid[], $13::numeric[], $14::numeric[], $15::text[]) AS p(conta, deb, cred, memo))
     SELECT id FROM e`,
    [ctx.tenantId, code, e.data, comp, e.historico, e.origem, e.ref ?? null, deb / 100, e.estornoDe ?? null, e.motivo ?? null, ator(ctx),
     partidas.map((p) => p.conta_id), partidas.map((p) => p.debito ?? 0), partidas.map((p) => p.credito ?? 0), partidas.map((p) => p.memo ?? null)]);
  return x.id as string;
}

/** Lançamentos com as partidas em duas consultas, para qualquer número de lançamentos. */
async function carregarLancamentos(db: Db, where: string, params: unknown[]) {
  const { rows: es } = await db.query(
    `SELECT e.*, r.code AS reversal_code, (SELECT x.code FROM accounting_entries x WHERE x.reversal_of = e.id) AS reversed_by_code
       FROM accounting_entries e LEFT JOIN accounting_entries r ON r.id = e.reversal_of WHERE ${where} ORDER BY e.entry_date, e.code LIMIT 500`, params);
  if (!es.length) return [];
  const { rows: ls } = await db.query(
    `SELECT l.*, a.code, a.name FROM accounting_entry_lines l JOIN accounting_accounts a ON a.id = l.account_id
      WHERE l.entry_id = ANY($1::uuid[]) ORDER BY l.credit > 0, a.code`, [es.map((e: any) => e.id)]);
  const porLanc = new Map<string, any[]>();
  for (const l of ls) { const x = porLanc.get(l.entry_id) ?? []; x.push(l); porLanc.set(l.entry_id, x); }
  return es.map((e: any) => lancamentoDto(e, porLanc.get(e.id) ?? []));
}

export async function obterLancamento(db: Db, id: string) {
  const [e] = await carregarLancamentos(db, 'e.id = $1', [id]);
  if (!e) throw notFound('Lançamento contábil');
  return e;
}

function lancamentoDto(e: any, ls: any[]) {
  return {
    id: e.id, codigo: e.code, data: ymd(e.entry_date), competencia: e.competence, historico: e.history, origem: e.origin, origem_nome: ORIGENS[e.origin],
    referencia: e.source_ref, valor: Number(e.amount), situacao: e.status, estorno_de: e.reversal_code, estornado_por: e.reversed_by_code, motivo_estorno: e.reversal_reason,
    lancado_por: e.created_by, lancado_em: e.created_at,
    partidas: ls.map((l: any) => ({ conta: { id: l.account_id, codigo: l.code, nome: l.name }, debito: Number(l.debit) || null, credito: Number(l.credit) || null, memo: l.memo })),
  };
}

export async function lancar(db: Db, ctx: Ctx, b: z.infer<typeof lancamentoSchema>) {
  if (b.data > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'O lançamento não pode ter data futura');
  const id = await gravar(db, ctx, { data: b.data, historico: b.historico, origem: 'manual' }, b.partidas);
  await audit(db, ctx, { entity: 'accounting_entry', entityId: id, action: 'lancamento', diff: { data: b.data, partidas: b.partidas.length } });
  return obterLancamento(db, id);
}

async function estornarInterno(db: Db, ctx: Ctx, id: string, motivo: string) {
  const { rows: [e] } = await db.query(`SELECT * FROM accounting_entries WHERE id = $1 FOR UPDATE`, [id]);
  if (!e) throw notFound('Lançamento contábil');
  if (e.origin === 'estorno') throw new AppError(422, 'ESTORNO_DE_ESTORNO', 'Um estorno não é estornado: faça um novo lançamento');
  if (e.status === 'estornado') throw new AppError(409, 'JA_ESTORNADO', `O lançamento ${e.code} já foi estornado`);
  const { rows: ls } = await db.query(`SELECT account_id, debit, credit FROM accounting_entry_lines WHERE entry_id = $1`, [id]);
  const novo = await gravar(db, ctx, { data: hojeDe(ctx), historico: `Estorno de ${e.code}: ${e.history}`.slice(0, 500), origem: 'estorno', estornoDe: id, motivo },
    ls.map((l: any) => ({ conta_id: l.account_id, debito: Number(l.credit) || undefined, credito: Number(l.debit) || undefined })));
  await db.query(`UPDATE accounting_entries SET status = 'estornado' WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'accounting_entry', entityId: id, action: 'estorno', oldStatus: 'lancado', newStatus: 'estornado', reason: motivo });
  return novo;
}

export async function estornar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof estornoSchema>) {
  const novo = await estornarInterno(db, ctx, id, b.motivo);
  return obterLancamento(db, novo);
}

export async function listarLancamentos(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const comp = q.competencia ?? hojeDe(ctx).slice(0, 7);
  return { competencia: comp, lancamentos: await carregarLancamentos(db, `e.competence = $1 AND ($2::text IS NULL OR e.origin = $2)`, [comp, q.origem ?? null]) };
}

// ------------------------------------------------------------------ integração
const CAT_CHAVE: Record<string, Chave> = { materiais: 'despesa_materiais', medicamentos: 'despesa_medicamentos', servicos: 'despesa_servicos',
  utilidades: 'despesa_utilidades', impostos: 'despesa_impostos', pessoal: 'despesa_pessoal', outros: 'despesa_outros' };

async function contasIntegracao(db: Db) {
  const { rows } = await db.query(`SELECT integration_key, id FROM accounting_accounts WHERE integration_key IS NOT NULL AND active`);
  return Object.fromEntries(rows.map((r: any) => [r.integration_key, r.id])) as Partial<Record<Chave, string>>;
}

/** Referência do fato de retenção: o lançamento do extrato e o instante (ms) da conciliação. */
export const REF_RETENCAO = `l.id::text || '@' || (extract(epoch FROM l.matched_at) * 1000)::bigint::text`;

type Fato = { origem: string; ref: string; data: string; historico: string; partidas: [Chave, number, 'D' | 'C'][] };
type Estorno = { id: string; codigo: string; motivo: string };

/** Fatos do operacional da competência ainda sem lançamento, e lançamentos de integração cujo fato deixou de existir. */
async function pendencias(db: Db, ctx: Ctx, comp: string) {
  return (await pendenciasDe(db, ctx, [comp])).get(comp)!;
}

/** Mesma apuração para várias competências, com as consultas cobrindo o intervalo todo. */
async function pendenciasDe(db: Db, ctx: Ctx, comps: string[]) {
  const ord = [...new Set(comps)].sort();
  const ini = `${ord[0]}-01`, fim = fimDoMes(ord[ord.length - 1]);
  const fatos: Fato[] = [];
  const { rows: prov } = await db.query(
    `SELECT p.id, p.category, p.description, p.amount::float AS amount, p.gross_amount::float AS gross, p.withholding_tax, p.due_date::text AS d,
            s.name AS fornecedor, p.installment, p.installments
       FROM payables p LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE p.status <> 'cancelado' AND p.due_date BETWEEN $1 AND $2 ORDER BY p.due_date`, [ini, fim]);
  for (const p of prov) {
    const parc = p.installments > 1 ? ` (${p.installment}/${p.installments})` : '';
    // nota com retenção: despesa pelo bruto, fornecedor pelo líquido e o retido a recolher; guia de retenção: baixa o a recolher (ADR-081)
    const partidas: Fato['partidas'] = p.withholding_tax ? [['retencoes_recolher', p.amount, 'D'], ['fornecedores', p.amount, 'C']]
      : p.gross ? [[CAT_CHAVE[p.category], p.gross, 'D'], ['fornecedores', p.amount, 'C'], ['retencoes_recolher', r2(p.gross - p.amount), 'C']]
      : [[CAT_CHAVE[p.category], p.amount, 'D'], ['fornecedores', p.amount, 'C']];
    fatos.push({ origem: 'contas_pagar_provisao', ref: p.id, data: p.d, historico: `Provisão: ${p.description}${parc}${p.fornecedor ? ` · ${p.fornecedor}` : ''}`, partidas });
  }
  const { rows: pagos } = await db.query(
    `SELECT p.id, p.description, p.amount::float AS amount, p.paid_amount::float AS paid, p.paid_on::text AS d, p.payment_method
       FROM payables p WHERE p.status = 'pago' AND p.paid_on BETWEEN $1 AND $2 ORDER BY p.paid_on`, [ini, fim]);
  for (const p of pagos) {
    const dif = r2(p.paid - p.amount);
    const partidas: Fato['partidas'] = [['fornecedores', p.amount, 'D'], [p.payment_method === 'dinheiro' ? 'caixa' : 'bancos', p.paid, 'C']];
    if (dif > 0) partidas.push(['despesas_financeiras', dif, 'D']);
    if (dif < 0) partidas.push(['receitas_financeiras', -dif, 'C']);
    fatos.push({ origem: 'contas_pagar_pagamento', ref: p.id, data: p.d, historico: `Pagamento: ${p.description}`, partidas });
  }
  const { rows: part } = await db.query(
    `SELECT f.id, f.amount_expected::float AS v, (f.billed_at AT TIME ZONE $3)::date::text AS d, p.name,
            EXISTS (SELECT 1 FROM card_receivables c WHERE c.financial_record_id = f.id AND c.status <> 'cancelado') AS cartao
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = a.patient_id
      WHERE f.status = 'particular_pago' AND f.amount_expected > 0 AND (f.billed_at AT TIME ZONE $3)::date BETWEEN $1 AND $2`, [ini, fim, ctx.timezone]);
  for (const f of part) {
    // no cartão com maquininha (ADR-082): a receber da adquirente, que liquida no crédito do extrato
    fatos.push({ origem: 'particular', ref: f.id, data: f.d, historico: `Recebimento particular${f.cartao ? ' no cartão' : ''}: ${f.name}`,
      partidas: [[f.cartao ? 'cartoes_receber' : 'caixa', f.v, 'D'], ['receita_particular', f.v, 'C']] });
  }
  const { rows: conv } = await db.query(
    `SELECT ip.id, ip.statement_number, ip.credit_date::text AS d, i.name, COALESCE(sum(pi.paid_amount), 0)::float AS v
       FROM insurer_payments ip JOIN insurers i ON i.id = ip.insurer_id LEFT JOIN insurer_payment_items pi ON pi.payment_id = ip.id
      WHERE ip.status = 'registrado' AND ip.credit_date BETWEEN $1 AND $2 GROUP BY ip.id, i.name`, [ini, fim]);
  for (const c of conv) {
    if (c.v <= 0) continue;
    fatos.push({ origem: 'convenio', ref: c.id, data: c.d, historico: `Repasse ${c.name}: demonstrativo ${c.statement_number}`, partidas: [['bancos', r2(c.v), 'D'], ['receita_convenios', r2(c.v), 'C']] });
  }
  // retenção na fonte do repasse: a referência é o lançamento do extrato + o instante da conciliação (refeita = outro fato)
  const { rows: ret } = await db.query(
    `SELECT ${REF_RETENCAO} AS ref, l.posted_on::text AS d, (l.withheld_ir + l.withheld_pcc + l.withheld_iss + l.withheld_other)::float AS v,
            (SELECT string_agg(DISTINCT i.name, ', ') FROM bank_line_insurer_payments x JOIN insurer_payments ip ON ip.id = x.insurer_payment_id
               JOIN insurers i ON i.id = ip.insurer_id WHERE x.line_id = l.id) AS convenio
       FROM bank_statement_lines l
      WHERE l.match_kind = 'repasse_convenio' AND l.posted_on BETWEEN $1 AND $2
        AND l.withheld_ir + l.withheld_pcc + l.withheld_iss + l.withheld_other > 0`, [ini, fim]);
  for (const r of ret) {
    fatos.push({ origem: 'retencao_convenio', ref: r.ref, data: r.d, historico: `Retenção na fonte: repasse ${r.convenio ?? ''} de ${r.d.split('-').reverse().join('/')}`,
      partidas: [['tributos_retidos', r2(r.v), 'D'], ['bancos', r2(r.v), 'C']] });
  }
  // crédito da adquirente conciliado no extrato: D bancos (líquido) + D taxas de cartão, C cartões a receber (bruto);
  // na antecipação (ADR-083), o desconto vai a despesa financeira de antecipação
  const { rows: liq } = await db.query(
    `SELECT ${REF_RETENCAO} AS ref, l.posted_on::text AS d, l.amount::float AS v, sum(c.gross)::float AS bruto, sum(c.fee)::float AS taxa,
            string_agg(DISTINCT m.name, ', ') AS maquininha, count(*)::int AS n,
            (SELECT a.discount::float FROM card_advances a WHERE a.bank_line_id = l.id) AS desconto
       FROM bank_statement_lines l JOIN card_receivables c ON c.bank_line_id = l.id JOIN card_acquirers m ON m.id = c.acquirer_id
      WHERE l.match_kind = 'cartao' AND l.posted_on BETWEEN $1 AND $2 GROUP BY l.id`, [ini, fim]);
  for (const c of liq) {
    const partidas: Fato['partidas'] = [['bancos', r2(c.v), 'D'], ['cartoes_receber', r2(c.bruto), 'C']];
    if (c.desconto > 0) partidas.splice(1, 0, ['despesa_antecipacao', r2(c.desconto), 'D']);
    if (c.taxa > 0) partidas.splice(1, 0, ['despesa_cartao', r2(c.taxa), 'D']);
    fatos.push({ origem: 'cartao', ref: c.ref, data: c.d, historico: `${c.desconto !== null ? 'Antecipação' : 'Crédito'} de cartão ${c.maquininha}: ${c.n} recebível(is)`, partidas });
  }
  const deps = await depreciacaoCompetencias(db, ord);
  for (const comp of ord) {
    const dep = deps.get(comp)!;
    const totalDep = r2([...dep.porCentro.values()].reduce((s, v) => s + v, 0) + dep.semCentro);
    if (totalDep > 0)
      fatos.push({ origem: 'depreciacao', ref: comp, data: fimDoMes(comp), historico: `Depreciação do imobilizado ${comp.slice(5)}/${comp.slice(0, 4)}`,
        partidas: [['depreciacao_despesa', totalDep, 'D'], ['depreciacao_acumulada', totalDep, 'C']] });
  }
  // Uma consulta só para saber o que já foi lançado (em qualquer competência: a data do fato pode ter mudado).
  const { rows: ja } = fatos.length ? await db.query(
    `SELECT origin || ':' || source_ref AS k FROM accounting_entries WHERE status = 'lancado' AND source_ref = ANY($1::text[])`,
    [[...new Set(fatos.map((f) => f.ref))]]) : { rows: [] as any[] };
  const lancados = new Set(ja.map((r: any) => r.k));
  fatos.splice(0, fatos.length, ...fatos.filter((f) => !lancados.has(`${f.origem}:${f.ref}`)));
  // lançamentos de integração cujo fato foi desfeito (título cancelado, demonstrativo estornado)
  const out = new Map(ord.map((c) => [c, { fatos: [] as Fato[], estornos: [] as Estorno[] }]));
  for (const f of fatos) out.get(f.data.slice(0, 7))?.fatos.push(f);
  const { rows: desfeitos } = await db.query(
    `SELECT e.id, e.code, e.origin, e.competence FROM accounting_entries e
      WHERE e.status = 'lancado' AND e.competence = ANY($1::text[]) AND (
        (e.origin = 'contas_pagar_provisao' AND EXISTS (SELECT 1 FROM payables p WHERE p.id::text = e.source_ref AND p.status = 'cancelado'))
        OR (e.origin = 'convenio' AND EXISTS (SELECT 1 FROM insurer_payments ip WHERE ip.id::text = e.source_ref AND ip.status = 'estornado'))
        OR (e.origin = 'cartao' AND NOT EXISTS (SELECT 1 FROM bank_statement_lines l WHERE ${REF_RETENCAO} = e.source_ref AND l.match_kind = 'cartao'))
        OR (e.origin = 'retencao_convenio' AND NOT EXISTS (SELECT 1 FROM bank_statement_lines l WHERE ${REF_RETENCAO} = e.source_ref
              AND l.match_kind = 'repasse_convenio' AND l.withheld_ir + l.withheld_pcc + l.withheld_iss + l.withheld_other > 0)))`, [ord]);
  const MOTIVO: Record<string, string> = { convenio: 'Demonstrativo de convênio estornado', retencao_convenio: 'Conciliação do repasse desfeita ou refeita',
                                           contas_pagar_provisao: 'Conta a pagar cancelada', cartao: 'Conciliação do crédito de cartão desfeita ou refeita' };
  for (const d of desfeitos)
    out.get(d.competence)?.estornos.push({ id: d.id, codigo: d.code, motivo: MOTIVO[d.origin] });
  return out;
}

export async function previaIntegracao(db: Db, ctx: Ctx, comp: string, pronta?: { fatos: Fato[]; estornos: Estorno[] }) {
  const { fatos, estornos } = pronta ?? await pendencias(db, ctx, comp);
  const porOrigem: Record<string, { quantidade: number; valor: number }> = {};
  for (const f of fatos) {
    const v = f.partidas.filter((p) => p[2] === 'D').reduce((s, p) => s + p[1], 0);
    const o = (porOrigem[f.origem] ??= { quantidade: 0, valor: 0 }); o.quantidade++; o.valor = r2(o.valor + v);
  }
  return { competencia: comp, pendentes: fatos.length, a_estornar: estornos.length, por_origem: porOrigem,
           fatos: fatos.slice(0, 100).map((f) => ({ origem: f.origem, origem_nome: ORIGENS[f.origem], data: f.data, historico: f.historico,
             valor: r2(f.partidas.filter((p) => p[2] === 'D').reduce((s, p) => s + p[1], 0)) })), estornos };
}

export async function integrar(db: Db, ctx: Ctx, b: z.infer<typeof competenciaSchema>) {
  if (b.competencia > hojeDe(ctx).slice(0, 7)) throw new AppError(422, 'COMPETENCIA_FUTURA', 'A integração é feita para a competência atual ou anteriores');
  if (await periodoFechado(db, b.competencia)) throw new AppError(422, 'PERIODO_FECHADO', `A competência ${b.competencia} está fechada`);
  const contas = await contasIntegracao(db);
  const { fatos, estornos } = await pendencias(db, ctx, b.competencia);
  const faltam = [...new Set(fatos.flatMap((f) => f.partidas.map((p) => p[0])))].filter((k) => !contas[k]);
  if (faltam.length) throw new AppError(422, 'INTEGRACAO_SEM_CONTA', `Defina as contas de integração: ${faltam.map((k) => CHAVES[k]).join(', ')}`, { chaves: faltam });
  const criados: Record<string, number> = {};
  // Competência aberta e contas de integração (ativas, analíticas) conferidas acima: uma ida ao banco por lançamento.
  const codigos = fatos.length ? await reservarCodigos(db, ctx, 'LC', fatos.length) : [];
  for (const [i, f] of fatos.entries()) {
    await gravar(db, ctx, { data: f.data, historico: f.historico, origem: f.origem, ref: f.ref },
      f.partidas.map(([k, v, dc]) => ({ conta_id: contas[k]!, ...(dc === 'D' ? { debito: v } : { credito: v }) })), { validado: true, codigo: codigos[i] });
    criados[f.origem] = (criados[f.origem] ?? 0) + 1;
  }
  for (const e of estornos) await estornarInterno(db, ctx, e.id, e.motivo);
  await audit(db, ctx, { entity: 'accounting_integration', entityId: b.competencia, action: 'integracao', diff: { criados, estornados: estornos.length } });
  return { competencia: b.competencia, lancamentos: fatos.length, por_origem: criados, estornados: estornos.map((e) => e.codigo) };
}

// ------------------------------------------------------------------ períodos
export async function fecharPeriodo(db: Db, ctx: Ctx, b: z.infer<typeof competenciaSchema>) {
  if (b.competencia > hojeDe(ctx).slice(0, 7)) throw new AppError(422, 'COMPETENCIA_FUTURA', 'Não se fecha uma competência futura');
  const { rows: [p] } = await db.query(`SELECT * FROM accounting_periods WHERE competence = $1 FOR UPDATE`, [b.competencia]);
  if (p?.status === 'fechado') throw new AppError(409, 'PERIODO_JA_FECHADO', `A competência ${b.competencia} já está fechada`);
  const pend = await pendencias(db, ctx, b.competencia);
  if (pend.fatos.length || pend.estornos.length)
    throw new AppError(422, 'INTEGRACAO_PENDENTE', `Há ${pend.fatos.length} fato(s) do operacional sem lançamento e ${pend.estornos.length} estorno(s) pendente(s): integre a competência antes`);
  const { rows: [ant] } = await db.query(
    `SELECT competence FROM accounting_entries WHERE competence < $1 AND competence NOT IN (SELECT competence FROM accounting_periods WHERE status = 'fechado')
      ORDER BY competence LIMIT 1`, [b.competencia]);
  if (ant) throw new AppError(422, 'PERIODO_ANTERIOR_ABERTO', `Feche antes a competência ${ant.competence}`);
  if (p) await db.query(`UPDATE accounting_periods SET status = 'fechado', closed_by = $2, closed_at = now() WHERE id = $1`, [p.id, ator(ctx)]);
  else await db.query(`INSERT INTO accounting_periods (tenant_id, competence, status, closed_by, closed_at) VALUES ($1, $2, 'fechado', $3, now())`, [ctx.tenantId, b.competencia, ator(ctx)]);
  await audit(db, ctx, { entity: 'accounting_period', entityId: b.competencia, action: 'fechamento', newStatus: 'fechado' });
  return { competencia: b.competencia, situacao: 'fechado', balancete: (await balancete(db, ctx, { de: b.competencia, ate: b.competencia })).totais };
}

export async function reabrirPeriodo(db: Db, ctx: Ctx, b: z.infer<typeof competenciaSchema> & { motivo: string }) {
  const { rows: [p] } = await db.query(`SELECT * FROM accounting_periods WHERE competence = $1 FOR UPDATE`, [b.competencia]);
  if (p?.status !== 'fechado') throw new AppError(409, 'PERIODO_ABERTO', `A competência ${b.competencia} não está fechada`);
  const { rows: [post] } = await db.query(`SELECT competence FROM accounting_periods WHERE competence > $1 AND status = 'fechado' ORDER BY competence DESC LIMIT 1`, [b.competencia]);
  if (post) throw new AppError(422, 'PERIODO_POSTERIOR_FECHADO', `Reabra antes a competência ${post.competence}`);
  await db.query(`UPDATE accounting_periods SET status = 'reaberto', reopened_by = $2, reopened_at = now(), reopen_reason = $3 WHERE id = $1`, [p.id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'accounting_period', entityId: b.competencia, action: 'reabertura', oldStatus: 'fechado', newStatus: 'reaberto', reason: b.motivo });
  return { competencia: b.competencia, situacao: 'reaberto', motivo: b.motivo };
}

export async function listarPeriodos(db: Db) {
  const { rows } = await db.query(
    `SELECT c.competence, p.status, p.closed_by, p.closed_at, p.reopened_by, p.reopened_at, p.reopen_reason,
            (SELECT count(*)::int FROM accounting_entries e WHERE e.competence = c.competence) AS lancamentos
       FROM (SELECT competence FROM accounting_entries UNION SELECT competence FROM accounting_periods) c
       LEFT JOIN accounting_periods p ON p.competence = c.competence ORDER BY c.competence DESC LIMIT 36`);
  return { periodos: rows.map((r: any) => ({ competencia: r.competence, situacao: r.status ?? 'aberto', lancamentos: r.lancamentos, fechado_por: r.closed_by, fechado_em: r.closed_at,
    reaberto_por: r.reopened_by, reaberto_em: r.reopened_at, motivo_reabertura: r.reopen_reason })) };
}

// ------------------------------------------------------------------ relatórios
/** Saldo com o sinal da natureza: devedora = D − C; credora = C − D. */
const comSinal = (nat: string, d: number, c: number) => r2(nat === 'devedora' ? d - c : c - d);

export async function balancete(db: Db, _ctx: Ctx, q: z.infer<typeof periodoSchema>) {
  const ini = `${q.de}-01`, fim = fimDoMes(q.ate);
  const { rows: contas } = await db.query(`SELECT * FROM accounting_accounts ORDER BY ${ordemCodigo}`);
  const { rows: movs } = await db.query(
    `SELECT l.account_id, COALESCE(sum(l.debit) FILTER (WHERE e.entry_date < $1), 0)::float AS d0, COALESCE(sum(l.credit) FILTER (WHERE e.entry_date < $1), 0)::float AS c0,
            COALESCE(sum(l.debit) FILTER (WHERE e.entry_date BETWEEN $1 AND $2), 0)::float AS d, COALESCE(sum(l.credit) FILTER (WHERE e.entry_date BETWEEN $1 AND $2), 0)::float AS c
       FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id WHERE e.entry_date <= $2 GROUP BY l.account_id`, [ini, fim]);
  const mov = new Map(movs.map((m: any) => [m.account_id, m]));
  const linhas = contas.map((c: any) => {
    const filhas = contas.filter((x: any) => x.kind === 'analitica' && (x.code === c.code || x.code.startsWith(c.code + '.')));
    const t = filhas.reduce((s: any, x: any) => { const m: any = mov.get(x.id); if (m) { s.d0 += m.d0; s.c0 += m.c0; s.d += m.d; s.c += m.c; } return s; }, { d0: 0, c0: 0, d: 0, c: 0 });
    return { ...contaDto(c), saldo_anterior: comSinal(c.nature, t.d0, t.c0), debitos: r2(t.d), creditos: r2(t.c), saldo_atual: comSinal(c.nature, t.d0 + t.d, t.c0 + t.c),
             movimento: t.d0 + t.c0 + t.d + t.c > 0 };
  });
  const an = linhas.filter((l) => l.tipo === 'analitica');
  const deb = r2(an.reduce((s, l) => s + l.debitos, 0)), cred = r2(an.reduce((s, l) => s + l.creditos, 0));
  return { de: q.de, ate: q.ate, contas: linhas.filter((l) => l.movimento), totais: { debitos: deb, creditos: cred, fechado: cents(deb) === cents(cred) } };
}

export async function razao(db: Db, _ctx: Ctx, q: z.infer<typeof razaoSchema>) {
  const { rows: [c] } = await db.query(`SELECT * FROM accounting_accounts WHERE id = $1`, [q.conta_id]);
  if (!c) throw notFound('Conta contábil');
  if (c.kind !== 'analitica') throw new AppError(422, 'CONTA_SINTETICA', 'O razão é de uma conta analítica');
  const ini = `${q.de}-01`, fim = fimDoMes(q.ate);
  const { rows: [s0] } = await db.query(
    `SELECT COALESCE(sum(l.debit), 0)::float AS d, COALESCE(sum(l.credit), 0)::float AS c FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id
      WHERE l.account_id = $1 AND e.entry_date < $2`, [q.conta_id, ini]);
  const { rows } = await db.query(
    `SELECT e.id, e.code, e.entry_date::text AS d, e.history, e.origin, l.debit::float AS deb, l.credit::float AS cred, l.memo
       FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id WHERE l.account_id = $1 AND e.entry_date BETWEEN $2 AND $3
      ORDER BY e.entry_date, e.code`, [q.conta_id, ini, fim]);
  let saldo = comSinal(c.nature, s0.d, s0.c);
  const anterior = saldo;
  const movimentos = rows.map((r: any) => {
    saldo = r2(saldo + (c.nature === 'devedora' ? r.deb - r.cred : r.cred - r.deb));
    return { lancamento_id: r.id, codigo: r.code, data: r.d, historico: r.history, origem: ORIGENS[r.origin], memo: r.memo, debito: r.deb || null, credito: r.cred || null, saldo };
  });
  return { conta: contaDto(c), de: q.de, ate: q.ate, saldo_anterior: anterior, movimentos, saldo_final: saldo };
}

export async function dre(db: Db, ctx: Ctx, q: z.infer<typeof periodoSchema>, pronto?: Awaited<ReturnType<typeof balancete>>) {
  const b = pronto ?? await balancete(db, ctx, q);
  const mov = (c: any) => (c.natureza === 'credora' ? r2(c.creditos - c.debitos) : r2(c.debitos - c.creditos));
  const nivel2 = (g: string) => b.contas.filter((c) => c.codigo.startsWith(g + '.') && c.nivel === 2).map((c) => ({ codigo: c.codigo, nome: c.nome, valor: mov(c),
    contas: b.contas.filter((x) => x.tipo === 'analitica' && x.codigo.startsWith(c.codigo + '.')).map((x) => ({ codigo: x.codigo, nome: x.nome, valor: mov(x) })).filter((x) => x.valor) }));
  const receitas = nivel2('4'), despesas = nivel2('5');
  const totalR = r2(receitas.reduce((s, x) => s + x.valor, 0)), totalD = r2(despesas.reduce((s, x) => s + x.valor, 0));
  const custos = despesas.find((x) => x.codigo === '5.1')?.valor ?? 0;
  return { de: q.de, ate: q.ate, receitas, total_receitas: totalR, custos_dos_servicos: custos, resultado_bruto: r2(totalR - custos),
           despesas, total_custos_despesas: totalD, resultado: r2(totalR - totalD), margem_pct: totalR ? Math.round(((totalR - totalD) / totalR) * 1000) / 10 : null };
}

export async function balanco(db: Db, ctx: Ctx, q: z.infer<typeof balancoSchema>) {
  const b = await balancete(db, ctx, { de: q.competencia, ate: q.competencia });
  const grupo = (g: string) => b.contas.filter((c) => c.codigo.startsWith(g + '.') && c.nivel <= 3).map((c) => ({ codigo: c.codigo, nome: c.nome, nivel: c.nivel, saldo: c.saldo_atual }));
  const total = (g: string) => b.contas.find((c) => c.codigo === g)?.saldo_atual ?? 0;
  const resultado = r2(total('4') - total('5'));
  const ativo = total('1'), passivo = total('2'), pl = r2(total('3') + resultado);
  return { competencia: q.competencia, ate: fimDoMes(q.competencia), ativo: { total: ativo, contas: grupo('1') }, passivo: { total: passivo, contas: grupo('2') },
           patrimonio_liquido: { total: pl, contas: grupo('3'), resultado_do_exercicio: resultado },
           passivo_mais_pl: r2(passivo + pl), fechado: cents(ativo) === cents(passivo + pl) };
}

export async function painel(db: Db, ctx: Ctx) {
  const atual = hojeDe(ctx).slice(0, 7);
  const [a, m] = atual.split('-').map(Number);
  const anterior = m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, '0')}`;
  const plano = await listarContas(db);
  const vazio = plano.contas.length === 0;
  const pend = vazio ? null : await pendenciasDe(db, ctx, [anterior, atual]);
  const prev = pend ? { atual: await previaIntegracao(db, ctx, atual, pend.get(atual)), anterior: await previaIntegracao(db, ctx, anterior, pend.get(anterior)) } : null;
  const { periodos } = await listarPeriodos(db);
  const bal = vazio ? null : await balancete(db, ctx, { de: atual, ate: atual });
  const d = bal ? await dre(db, ctx, { de: atual, ate: atual }, bal) : null;
  const disp = bal?.contas.find((c) => c.codigo === '1.1.01')?.saldo_atual ?? null;
  // listarPeriodos já traz os lançamentos por competência (as mais recentes primeiro)
  const n = { n: periodos.find((p) => p.competencia === atual)?.lancamentos ?? 0 };
  return {
    competencia: atual, plano_vazio: vazio, contas: plano.contas.length, integracao_sem_conta: plano.integracao_pendente.map((k) => ({ chave: k, nome: CHAVES[k as Chave] })),
    pendencias: prev ? { [atual]: { fatos: prev.atual.pendentes, estornos: prev.atual.a_estornar }, [anterior]: { fatos: prev.anterior.pendentes, estornos: prev.anterior.a_estornar } } : {},
    lancamentos_no_mes: n.n, resultado_do_mes: d?.resultado ?? null, receitas_do_mes: d?.total_receitas ?? null, disponibilidades: disp,
    balancete_fechado: bal?.totais.fechado ?? true,
    periodos: periodos.slice(0, 12),
  };
}
