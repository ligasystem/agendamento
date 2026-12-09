/**
 * Licitações e contratos (ADR-047).
 *  - processo LIC-AAAA-NNNNNN (admin): objeto, modalidade (cotação prévia, pregão eletrônico, concorrência, dispensa,
 *    inexigibilidade — as duas últimas com justificativa), categoria, prazo das propostas e itens com preço estimado;
 *  - proposta por fornecedor (compras): validade, preço por item (nem todos os itens precisam ser cotados), até o prazo;
 *    inexigibilidade aceita uma só; desclassificação (admin) com motivo;
 *  - homologação (admin), depois do prazo: menor preço por item entre as propostas válidas e na validade (empate: a que
 *    chegou primeiro); cotação prévia pede 3 propostas válidas ou justificativa; total acima do estimado pede justificativa;
 *    sem vencedor o processo é encerrado como deserto (sem proposta), fracassado (todas desclassificadas) ou cancelado;
 *  - contrato CT-AAAA-NNNNNN (admin) por fornecedor vencedor: valor = itens que ganhou, vigência até 60 meses, gestor e
 *    fiscal pessoas diferentes;
 *  - aditivos (admin): prazo (só antes de vencer), acréscimo e supressão limitados a 25% do valor inicial no acumulado;
 *    a supressão não deixa o valor abaixo do já executado;
 *  - execução (compras) com nota fiscal dentro da vigência e do saldo: lança o título em contas a pagar; estorno (admin)
 *    cancela o título enquanto não pago;
 *  - painel: processos abertos, economia sobre o estimado, contratos a vencer em 90 dias, vencidos e com saldo baixo.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : String(d).slice(0, 10));
const somaDias = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const somaMeses = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCMonth(x.getUTCMonth() + n); return x.toISOString().slice(0, 10); };
const diasEntre = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
const r2 = (v: number) => Math.round(v * 100) / 100;
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const casas = (n: number) => (v: number) => Math.abs(v * 10 ** n - Math.round(v * 10 ** n)) < 1e-6;
const reais = z.number().finite().positive().max(1e10).refine(casas(2), 'no máximo 2 casas decimais');
const preco = z.number().finite().nonnegative().max(1e9).refine(casas(4), 'no máximo 4 casas decimais');
const qtd = z.number().finite().positive().max(1e9).refine(casas(3), 'no máximo 3 casas decimais');

export const MODALIDADES = ['cotacao_previa', 'pregao_eletronico', 'concorrencia', 'dispensa', 'inexigibilidade'] as const;
const CATEGORIAS = ['materiais', 'medicamentos', 'servicos', 'utilidades', 'outros'] as const;
const COMPETITIVAS = ['cotacao_previa', 'pregao_eletronico', 'concorrencia'];
const LIMITE_ADITIVO = 0.25;

export const processoSchema = z.object({
  objeto: texto(10, 500), modalidade: z.enum(MODALIDADES), categoria: z.enum(CATEGORIAS), justificativa: texto(20, 2000).optional(),
  propostas_ate: dia,
  itens: z.array(z.object({ descricao: texto(3, 200), unidade: texto(1, 20), quantidade: qtd, preco_estimado: preco })).min(1).max(100),
}).refine((b) => !['dispensa', 'inexigibilidade'].includes(b.modalidade) || b.justificativa, { message: 'dispensa e inexigibilidade exigem justificativa', path: ['justificativa'] });
export const propostaSchema = z.object({
  fornecedor_id: z.string().uuid(), validade: dia, observacao: texto(3, 500).optional(),
  precos: z.array(z.object({ item_id: z.string().uuid(), preco_unitario: preco })).min(1).max(100)
    .refine((ps) => new Set(ps.map((p) => p.item_id)).size === ps.length, 'item repetido na proposta'),
});
export const homologacaoSchema = z.object({ justificativa_poucas_propostas: texto(20, 1000).optional(), justificativa_preco: texto(20, 1000).optional() });
export const encerramentoSchema = z.object({ situacao: z.enum(['deserto', 'fracassado', 'cancelado']), motivo: texto(10, 1000) });
export const motivoSchema = z.object({ motivo: texto(10, 1000) });
export const contratoSchema = z.object({
  fornecedor_id: z.string().uuid(), inicio: dia, fim: dia, gestor: texto(3, 120), fiscal: texto(3, 120), objeto: texto(10, 500).optional(),
}).refine((b) => b.fim > b.inicio, { message: 'o fim deve ser depois do início', path: ['fim'] })
  .refine((b) => b.gestor.toLowerCase() !== b.fiscal.toLowerCase(), { message: 'gestor e fiscal devem ser pessoas diferentes', path: ['fiscal'] });
export const aditivoSchema = z.object({
  tipo: z.enum(['prazo', 'acrescimo', 'supressao']), valor: reais.optional(), novo_fim: dia.optional(), motivo: texto(10, 1000), assinado_em: dia.optional(),
}).refine((b) => (b.tipo === 'prazo' ? !!b.novo_fim && b.valor == null : b.valor != null && !b.novo_fim),
  { message: 'prazo pede novo_fim; acréscimo e supressão pedem valor', path: ['tipo'] });
export const execucaoSchema = z.object({ data: dia, valor: reais, nota_fiscal: texto(1, 60), descricao: texto(3, 200), vencimento: dia });
export const encerrarContratoSchema = z.object({ situacao: z.enum(['encerrado', 'rescindido']), motivo: texto(10, 1000) });
export const listaProcessosSchema = z.object({ situacao: z.enum(['aberto', 'homologado', 'deserto', 'fracassado', 'cancelado', 'todos']).default('aberto') });
export const listaContratosSchema = z.object({ situacao: z.enum(['vigente', 'encerrado', 'rescindido', 'todos']).default('vigente') });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

// ------------------------------------------------------------------ processos
export async function obterProcesso(db: Db, ctx: Ctx, id: string) {
  const hoje = hojeDe(ctx);
  const { rows: [p] } = await db.query(`SELECT * FROM procurement_processes WHERE id = $1`, [id]);
  if (!p) throw notFound('Processo');
  const { rows: its } = await db.query(`SELECT * FROM procurement_items WHERE process_id = $1 ORDER BY seq`, [id]);
  const { rows: bs } = await db.query(
    `SELECT b.*, s.name AS supplier_name, s.cnpj FROM procurement_bids b JOIN suppliers s ON s.id = b.supplier_id WHERE b.process_id = $1 ORDER BY b.received_at, b.id`, [id]);
  const { rows: bis } = await db.query(`SELECT bi.* FROM procurement_bid_items bi JOIN procurement_bids b ON b.id = bi.bid_id WHERE b.process_id = $1`, [id]);
  const { rows: cs } = await db.query(`SELECT id, code, supplier_id, current_value, status FROM contracts WHERE process_id = $1 ORDER BY code`, [id]);
  const fornecedor = new Map(bs.map((b: any) => [b.id, { id: b.supplier_id, nome: b.supplier_name }]));
  const itens = its.map((i: any) => {
    const q = Number(i.quantity), est = Number(i.estimated_unit_price);
    const cot = bis.filter((x: any) => x.item_id === i.id).map((x: any) => {
      const b = bs.find((y: any) => y.id === x.bid_id);
      return { proposta_id: x.bid_id, fornecedor: b.supplier_name, preco_unitario: Number(x.unit_price),
               valida: b.status === 'valida' && ymd(b.valid_until)! >= hoje };
    }).sort((a: any, b: any) => a.preco_unitario - b.preco_unitario);
    return {
      id: i.id, numero: i.seq, descricao: i.description, unidade: i.unit, quantidade: q, preco_estimado: est, total_estimado: r2(q * est),
      cotacoes: cot,
      vencedor: i.winner_bid_id ? { proposta_id: i.winner_bid_id, fornecedor: fornecedor.get(i.winner_bid_id), preco_unitario: Number(i.awarded_unit_price),
                                    total: r2(q * Number(i.awarded_unit_price)) } : null,
    };
  });
  const propostas = bs.map((b: any) => {
    const ps = bis.filter((x: any) => x.bid_id === b.id);
    return {
      id: b.id, fornecedor: { id: b.supplier_id, nome: b.supplier_name, cnpj: b.cnpj }, validade: ymd(b.valid_until), recebida_em: b.received_at,
      situacao: b.status, vencida: ymd(b.valid_until)! < hoje, motivo_desclassificacao: b.disqualify_reason, observacao: b.note,
      itens_cotados: ps.length,
      total: r2(ps.reduce((s: number, x: any) => s + Number(x.unit_price) * Number(its.find((i: any) => i.id === x.item_id).quantity), 0)),
      itens_vencidos: itens.filter((i) => i.vencedor?.proposta_id === b.id).length,
    };
  });
  const estimado = r2(itens.reduce((s, i) => s + i.total_estimado, 0));
  const adjudicados = itens.filter((i) => i.vencedor);
  const homologado = r2(adjudicados.reduce((s, i) => s + i.vencedor!.total, 0));
  const estimadoAdj = r2(adjudicados.reduce((s, i) => s + i.total_estimado, 0));
  const vencedores = [...new Map(adjudicados.map((i) => [i.vencedor!.fornecedor!.id, i.vencedor!.fornecedor!])).values()].map((f: any) => ({
    ...f, valor: r2(adjudicados.filter((i) => i.vencedor!.fornecedor!.id === f.id).reduce((s, i) => s + i.vencedor!.total, 0)),
    contrato: cs.find((c: any) => c.supplier_id === f.id) ? { id: cs.find((c: any) => c.supplier_id === f.id).id, codigo: cs.find((c: any) => c.supplier_id === f.id).code } : null,
  }));
  return {
    id: p.id, codigo: p.code, objeto: p.object, modalidade: p.modality, categoria: p.category, justificativa: p.justification,
    propostas_ate: ymd(p.proposals_until), prazo_aberto: hoje <= ymd(p.proposals_until)!, situacao: p.status,
    resumo: { itens: itens.length, propostas: propostas.length, propostas_validas: propostas.filter((x) => x.situacao === 'valida' && !x.vencida).length,
              estimado, homologado: p.status === 'homologado' ? homologado : null,
              economia: p.status === 'homologado' ? r2(estimadoAdj - homologado) : null,
              economia_pct: p.status === 'homologado' && estimadoAdj > 0 ? Math.round(((estimadoAdj - homologado) / estimadoAdj) * 1000) / 10 : null,
              itens_sem_vencedor: p.status === 'homologado' ? itens.length - adjudicados.length : null },
    justificativas: { poucas_propostas: p.few_bids_reason, preco: p.above_estimate_reason },
    encerramento: p.closed_at ? { por: p.closed_by, em: p.closed_at, nota: p.closed_note } : null,
    itens, propostas, vencedores,
  };
}

export async function criarProcesso(db: Db, ctx: Ctx, b: z.infer<typeof processoSchema>) {
  if (b.propostas_ate < hojeDe(ctx)) throw new AppError(422, 'PRAZO_NO_PASSADO', 'O prazo das propostas já passou');
  const codigo = await contador(db, ctx, 'LIC');
  const { rows: [p] } = await db.query(
    `INSERT INTO procurement_processes (tenant_id, code, object, modality, category, justification, proposals_until, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [ctx.tenantId, codigo, b.objeto, b.modalidade, b.categoria, b.justificativa ?? null, b.propostas_ate, ator(ctx)]);
  for (const [n, i] of b.itens.entries())
    await db.query(`INSERT INTO procurement_items (tenant_id, process_id, seq, description, unit, quantity, estimated_unit_price) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [ctx.tenantId, p.id, n + 1, i.descricao, i.unidade, i.quantidade, i.preco_estimado]);
  await audit(db, ctx, { entity: 'procurement', entityId: p.id, action: 'inclusao', newStatus: 'aberto', diff: { codigo, ...b } });
  return obterProcesso(db, ctx, p.id);
}

async function processoAberto(db: Db, id: string) {
  const { rows: [p] } = await db.query(`SELECT * FROM procurement_processes WHERE id = $1 FOR UPDATE`, [id]);
  if (!p) throw notFound('Processo');
  if (p.status !== 'aberto') throw new AppError(409, 'PROCESSO_ENCERRADO', `O processo ${p.code} está ${p.status}`);
  return p;
}

export async function registrarProposta(db: Db, ctx: Ctx, id: string, b: z.infer<typeof propostaSchema>) {
  const p = await processoAberto(db, id);
  const hoje = hojeDe(ctx);
  if (hoje > ymd(p.proposals_until)!) throw new AppError(422, 'PRAZO_ENCERRADO', `O prazo das propostas terminou em ${ymd(p.proposals_until)}`);
  if (b.validade < hoje) throw new AppError(422, 'PROPOSTA_VENCIDA', 'A validade da proposta já passou');
  const { rows: [s] } = await db.query(`SELECT id, name, active FROM suppliers WHERE id = $1`, [b.fornecedor_id]);
  if (!s) throw notFound('Fornecedor');
  if (!s.active) throw new AppError(409, 'FORNECEDOR_INATIVO', `O fornecedor ${s.name} está inativo`);
  const { rows: its } = await db.query(`SELECT id FROM procurement_items WHERE process_id = $1`, [id]);
  const meus = new Set(its.map((i: any) => i.id));
  if (b.precos.some((x) => !meus.has(x.item_id))) throw new AppError(422, 'ITEM_DE_OUTRO_PROCESSO', 'Há item que não é deste processo');
  if (p.modality === 'inexigibilidade' && (await db.query(`SELECT 1 FROM procurement_bids WHERE process_id = $1 AND status = 'valida'`, [id])).rowCount)
    throw new AppError(422, 'INEXIGIBILIDADE_UNICA', 'Inexigibilidade tem um só fornecedor: já há proposta válida');
  const { rows: [bid] } = await db.query(
    `INSERT INTO procurement_bids (tenant_id, process_id, supplier_id, valid_until, note, created_by) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (tenant_id, process_id, supplier_id) DO NOTHING RETURNING id`,
    [ctx.tenantId, id, b.fornecedor_id, b.validade, b.observacao ?? null, ator(ctx)]);
  if (!bid) throw new AppError(409, 'PROPOSTA_DUPLICADA', `${s.name} já tem proposta neste processo`);
  for (const x of b.precos)
    await db.query(`INSERT INTO procurement_bid_items (tenant_id, bid_id, item_id, unit_price) VALUES ($1,$2,$3,$4)`, [ctx.tenantId, bid.id, x.item_id, x.preco_unitario]);
  await audit(db, ctx, { entity: 'procurement_bid', entityId: bid.id, action: 'inclusao', diff: { processo: p.code, fornecedor: s.name, itens: b.precos.length } });
  return obterProcesso(db, ctx, id);
}

export async function desclassificar(db: Db, ctx: Ctx, bidId: string, b: z.infer<typeof motivoSchema>) {
  const { rows: [x] } = await db.query(`SELECT process_id, status FROM procurement_bids WHERE id = $1`, [bidId]);
  if (!x) throw notFound('Proposta');
  const p = await processoAberto(db, x.process_id);
  if (x.status !== 'valida') throw new AppError(409, 'JA_DESCLASSIFICADA', 'A proposta já foi desclassificada');
  await db.query(`UPDATE procurement_bids SET status = 'desclassificada', disqualify_reason = $2 WHERE id = $1`, [bidId, b.motivo]);
  await audit(db, ctx, { entity: 'procurement_bid', entityId: bidId, action: 'desclassificacao', oldStatus: 'valida', newStatus: 'desclassificada', reason: b.motivo, diff: { processo: p.code } });
  return obterProcesso(db, ctx, x.process_id);
}

export async function homologar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof homologacaoSchema>) {
  const p = await processoAberto(db, id);
  const hoje = hojeDe(ctx);
  if (COMPETITIVAS.includes(p.modality) && hoje <= ymd(p.proposals_until)!)
    throw new AppError(422, 'PRAZO_EM_ANDAMENTO', `As propostas podem chegar até ${ymd(p.proposals_until)}: homologue depois`);
  const { rows: validas } = await db.query(
    `SELECT id, received_at FROM procurement_bids WHERE process_id = $1 AND status = 'valida' AND valid_until >= $2 ORDER BY received_at, id`, [id, hoje]);
  if (!validas.length) throw new AppError(422, 'SEM_PROPOSTA_VALIDA', 'Sem proposta válida e na validade: encerre como deserto ou fracassado');
  if (p.modality === 'cotacao_previa' && validas.length < 3 && !b.justificativa_poucas_propostas)
    throw new AppError(422, 'MIN_PROPOSTAS', `Cotação prévia com ${validas.length} proposta(s) válida(s): são 3 ou a justificativa`);
  const ordem = new Map(validas.map((v: any, i: number) => [v.id, i]));
  const { rows: its } = await db.query(`SELECT * FROM procurement_items WHERE process_id = $1 ORDER BY seq`, [id]);
  const { rows: cot } = await db.query(`SELECT * FROM procurement_bid_items WHERE bid_id = ANY($1)`, [validas.map((v: any) => v.id)]);
  let estimado = 0, homologado = 0;
  const vencedores: { item: string; bid: string; preco: number }[] = [];
  for (const i of its) {
    const melhor = cot.filter((c: any) => c.item_id === i.id)
      .sort((a: any, c: any) => Number(a.unit_price) - Number(c.unit_price) || ordem.get(a.bid_id)! - ordem.get(c.bid_id)!)[0];
    if (!melhor) continue;
    vencedores.push({ item: i.id, bid: melhor.bid_id, preco: Number(melhor.unit_price) });
    estimado += Number(i.quantity) * Number(i.estimated_unit_price); homologado += Number(i.quantity) * Number(melhor.unit_price);
  }
  estimado = r2(estimado); homologado = r2(homologado);
  if (homologado > estimado && !b.justificativa_preco)
    throw new AppError(422, 'ACIMA_DO_ESTIMADO', `O total homologado (${brl(homologado)}) passa do estimado (${brl(estimado)}): justifique o preço`);
  for (const v of vencedores) await db.query(`UPDATE procurement_items SET winner_bid_id = $2, awarded_unit_price = $3 WHERE id = $1`, [v.item, v.bid, v.preco]);
  await db.query(
    `UPDATE procurement_processes SET status = 'homologado', closed_by = $2, closed_at = now(), few_bids_reason = $3, above_estimate_reason = $4 WHERE id = $1`,
    [id, ator(ctx), b.justificativa_poucas_propostas ?? null, homologado > estimado ? b.justificativa_preco : null]);
  await audit(db, ctx, { entity: 'procurement', entityId: id, action: 'homologacao', oldStatus: 'aberto', newStatus: 'homologado',
                         diff: { estimado, homologado, itens_adjudicados: vencedores.length, itens_sem_vencedor: its.length - vencedores.length } });
  return obterProcesso(db, ctx, id);
}

export async function encerrarProcesso(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerramentoSchema>) {
  await processoAberto(db, id);
  const { rows: [c] } = await db.query(`SELECT count(*)::int AS todas, count(*) FILTER (WHERE status = 'valida')::int AS validas FROM procurement_bids WHERE process_id = $1`, [id]);
  if (b.situacao === 'deserto' && c.todas) throw new AppError(422, 'TEM_PROPOSTA', 'Deserto é sem nenhuma proposta; este processo recebeu propostas');
  if (b.situacao === 'fracassado' && (!c.todas || c.validas)) throw new AppError(422, 'NAO_FRACASSADO', 'Fracassado é quando todas as propostas foram desclassificadas');
  await db.query(`UPDATE procurement_processes SET status = $2, closed_by = $3, closed_at = now(), closed_note = $4 WHERE id = $1`, [id, b.situacao, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'procurement', entityId: id, action: 'encerramento', oldStatus: 'aberto', newStatus: b.situacao, reason: b.motivo });
  return obterProcesso(db, ctx, id);
}

export async function listarProcessos(db: Db, ctx: Ctx, q: z.infer<typeof listaProcessosSchema>) {
  const { rows } = await db.query(
    `SELECT p.*, (SELECT count(*)::int FROM procurement_bids b WHERE b.process_id = p.id) AS bids,
            (SELECT coalesce(sum(quantity * estimated_unit_price), 0) FROM procurement_items i WHERE i.process_id = p.id) AS estimated,
            (SELECT sum(quantity * awarded_unit_price) FROM procurement_items i WHERE i.process_id = p.id) AS awarded
       FROM procurement_processes p WHERE ($1 = 'todos' OR p.status = $1) ORDER BY p.status = 'aberto' DESC, p.proposals_until, p.created_at DESC LIMIT 200`, [q.situacao]);
  const hoje = hojeDe(ctx);
  return { processos: rows.map((p: any) => ({
    id: p.id, codigo: p.code, objeto: p.object, modalidade: p.modality, categoria: p.category, propostas_ate: ymd(p.proposals_until),
    prazo_aberto: hoje <= ymd(p.proposals_until)!, situacao: p.status, propostas: p.bids, estimado: r2(Number(p.estimated)),
    homologado: p.awarded == null ? null : r2(Number(p.awarded)),
  })) };
}

// ------------------------------------------------------------------ contratos
export async function obterContrato(db: Db, ctx: Ctx, id: string) {
  const hoje = hojeDe(ctx);
  const { rows: [c] } = await db.query(
    `SELECT c.*, s.name AS supplier_name, s.cnpj, p.code AS process_code, p.modality FROM contracts c JOIN suppliers s ON s.id = c.supplier_id
       JOIN procurement_processes p ON p.id = c.process_id WHERE c.id = $1`, [id]);
  if (!c) throw notFound('Contrato');
  const { rows: ads } = await db.query(`SELECT * FROM contract_amendments WHERE contract_id = $1 ORDER BY seq`, [id]);
  const { rows: exs } = await db.query(
    `SELECT e.*, t.status AS payable_status, t.due_date FROM contract_executions e JOIN payables t ON t.id = e.payable_id WHERE e.contract_id = $1 ORDER BY e.executed_on DESC, e.created_at DESC`, [id]);
  const inicial = Number(c.initial_value), atual = Number(c.current_value);
  const executado = r2(exs.filter((e: any) => e.status === 'lancada').reduce((s: number, e: any) => s + Number(e.amount), 0));
  const acresc = r2(ads.filter((a: any) => a.kind === 'acrescimo').reduce((s: number, a: any) => s + Number(a.value_delta), 0));
  const supr = r2(-ads.filter((a: any) => a.kind === 'supressao').reduce((s: number, a: any) => s + Number(a.value_delta), 0));
  const fim = ymd(c.ends_on)!;
  return {
    id: c.id, codigo: c.code, processo: { id: c.process_id, codigo: c.process_code, modalidade: c.modality },
    fornecedor: { id: c.supplier_id, nome: c.supplier_name, cnpj: c.cnpj }, objeto: c.object, categoria: c.category,
    inicio: ymd(c.starts_on), fim, gestor: c.manager, fiscal: c.inspector, situacao: c.status,
    vencido: c.status === 'vigente' && fim < hoje, dias_para_vencer: c.status === 'vigente' ? diasEntre(hoje, fim) : null,
    valores: { inicial, atual, executado, saldo: r2(atual - executado), executado_pct: Math.round((executado / atual) * 1000) / 10,
               acrescimos: acresc, supressoes: supr, limite_aditivo: r2(inicial * LIMITE_ADITIVO),
               acrescimo_disponivel: r2(inicial * LIMITE_ADITIVO - acresc), supressao_disponivel: r2(inicial * LIMITE_ADITIVO - supr) },
    aditivos: ads.map((a: any) => ({ numero: a.seq, tipo: a.kind, valor: Number(a.value_delta), fim_anterior: ymd(a.previous_ends_on), novo_fim: ymd(a.new_ends_on),
                                     motivo: a.reason, assinado_em: ymd(a.signed_on), por: a.created_by })),
    execucoes: exs.map((e: any) => ({ id: e.id, data: ymd(e.executed_on), valor: Number(e.amount), nota_fiscal: e.invoice, descricao: e.description,
                                      situacao: e.status, titulo: { id: e.payable_id, situacao: e.payable_status, vencimento: ymd(e.due_date) },
                                      estorno: e.reversed_at ? { por: e.reversed_by, em: e.reversed_at, motivo: e.reversal_reason } : null, por: e.created_by })),
    encerramento: c.closed_at ? { por: c.closed_by, em: c.closed_at, nota: c.closed_note } : null,
  };
}

export async function gerarContrato(db: Db, ctx: Ctx, processId: string, b: z.infer<typeof contratoSchema>) {
  const { rows: [p] } = await db.query(`SELECT * FROM procurement_processes WHERE id = $1 FOR UPDATE`, [processId]);
  if (!p) throw notFound('Processo');
  if (p.status !== 'homologado') throw new AppError(409, 'PROCESSO_NAO_HOMOLOGADO', `O processo ${p.code} está ${p.status}`);
  if (b.fim > somaMeses(b.inicio, 60)) throw new AppError(422, 'VIGENCIA_LONGA', 'A vigência passa de 60 meses');
  const { rows: [v] } = await db.query(
    `SELECT sum(i.quantity * i.awarded_unit_price) AS total FROM procurement_items i JOIN procurement_bids b ON b.id = i.winner_bid_id
      WHERE i.process_id = $1 AND b.supplier_id = $2`, [processId, b.fornecedor_id]);
  if (v.total == null) throw new AppError(422, 'FORNECEDOR_NAO_VENCEDOR', 'O fornecedor não venceu item deste processo');
  const valor = r2(Number(v.total));
  if (valor <= 0) throw new AppError(422, 'VALOR_ZERADO', 'Os itens vencidos somam R$ 0,00');
  if ((await db.query(`SELECT 1 FROM contracts WHERE process_id = $1 AND supplier_id = $2`, [processId, b.fornecedor_id])).rowCount)
    throw new AppError(409, 'CONTRATO_EXISTENTE', 'Já há contrato deste fornecedor para o processo');
  const codigo = await contador(db, ctx, 'CT');
  const { rows: [c] } = await db.query(
    `INSERT INTO contracts (tenant_id, code, process_id, supplier_id, object, category, initial_value, current_value, starts_on, ends_on, manager, inspector, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [ctx.tenantId, codigo, processId, b.fornecedor_id, b.objeto ?? p.object, p.category, valor, b.inicio, b.fim, b.gestor, b.fiscal, ator(ctx)]);
  await audit(db, ctx, { entity: 'contract', entityId: c.id, action: 'inclusao', newStatus: 'vigente', diff: { codigo, processo: p.code, valor, ...b } });
  return obterContrato(db, ctx, c.id);
}

async function contratoVigente(db: Db, id: string) {
  const { rows: [c] } = await db.query(`SELECT * FROM contracts WHERE id = $1 FOR UPDATE`, [id]);
  if (!c) throw notFound('Contrato');
  if (c.status !== 'vigente') throw new AppError(409, 'CONTRATO_ENCERRADO', `O contrato ${c.code} está ${c.status}`);
  return c;
}
async function executadoDe(db: Db, id: string) {
  const { rows: [e] } = await db.query(`SELECT coalesce(sum(amount), 0) AS v FROM contract_executions WHERE contract_id = $1 AND status = 'lancada'`, [id]);
  return Number(e.v);
}

export async function aditar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof aditivoSchema>) {
  const c = await contratoVigente(db, id);
  const hoje = hojeDe(ctx), fim = ymd(c.ends_on)!;
  if (fim < hoje) throw new AppError(422, 'CONTRATO_VENCIDO', `O contrato venceu em ${fim}: não se adita contrato vencido`);
  const inicial = Number(c.initial_value), limite = r2(inicial * LIMITE_ADITIVO);
  const { rows: [s] } = await db.query(
    `SELECT coalesce(sum(value_delta) FILTER (WHERE kind = 'acrescimo'), 0) AS acr, coalesce(-sum(value_delta) FILTER (WHERE kind = 'supressao'), 0) AS sup,
            coalesce(max(seq), 0)::int + 1 AS n FROM contract_amendments WHERE contract_id = $1`, [id]);
  let delta = 0, novoFim: string | null = null;
  if (b.tipo === 'prazo') {
    if (b.novo_fim! <= fim) throw new AppError(422, 'PRAZO_NAO_POSTERGA', 'O novo fim deve ser depois do atual');
    if (b.novo_fim! > somaMeses(ymd(c.starts_on)!, 60)) throw new AppError(422, 'VIGENCIA_LONGA', 'A vigência total passa de 60 meses');
    novoFim = b.novo_fim!;
  } else if (b.tipo === 'acrescimo') {
    if (r2(Number(s.acr) + b.valor!) > limite)
      throw new AppError(422, 'ADITIVO_ACIMA_LIMITE', `Acréscimos somariam ${brl(r2(Number(s.acr) + b.valor!))}: o limite é 25% do valor inicial (${brl(limite)})`);
    delta = b.valor!;
  } else {
    if (r2(Number(s.sup) + b.valor!) > limite)
      throw new AppError(422, 'ADITIVO_ACIMA_LIMITE', `Supressões somariam ${brl(r2(Number(s.sup) + b.valor!))}: o limite é 25% do valor inicial (${brl(limite)})`);
    const exec = await executadoDe(db, id);
    if (r2(Number(c.current_value) - b.valor!) < exec)
      throw new AppError(422, 'SUPRESSAO_ABAIXO_EXECUTADO', `O valor ficaria abaixo do já executado (${brl(exec)})`);
    delta = -b.valor!;
  }
  await db.query(
    `INSERT INTO contract_amendments (tenant_id, contract_id, seq, kind, value_delta, previous_ends_on, new_ends_on, reason, signed_on, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [ctx.tenantId, id, s.n, b.tipo, delta, novoFim ? fim : null, novoFim, b.motivo, b.assinado_em ?? hoje, ator(ctx)]);
  await db.query(`UPDATE contracts SET current_value = current_value + $2, ends_on = coalesce($3::date, ends_on) WHERE id = $1`, [id, delta, novoFim]);
  await audit(db, ctx, { entity: 'contract', entityId: id, action: `aditivo_${b.tipo}`, reason: b.motivo, diff: { numero: s.n, valor: delta, de: novoFim ? fim : undefined, para: novoFim ?? undefined } });
  return obterContrato(db, ctx, id);
}

export async function executar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof execucaoSchema>) {
  const c = await contratoVigente(db, id);
  const hoje = hojeDe(ctx);
  if (b.data > hoje) throw new AppError(422, 'DATA_FUTURA', 'A execução não pode ser no futuro');
  if (b.data < ymd(c.starts_on)! || b.data > ymd(c.ends_on)!) throw new AppError(422, 'FORA_DA_VIGENCIA', `A vigência é de ${ymd(c.starts_on)} a ${ymd(c.ends_on)}`);
  if (b.vencimento < b.data) throw new AppError(422, 'VENCIMENTO_INVALIDO', 'O vencimento é antes da execução');
  const saldo = r2(Number(c.current_value) - (await executadoDe(db, id)));
  if (b.valor > saldo) throw new AppError(422, 'SALDO_INSUFICIENTE', `Saldo do contrato: ${brl(saldo)}`);
  if ((await db.query(`SELECT 1 FROM contract_executions WHERE contract_id = $1 AND lower(invoice) = lower($2) AND status = 'lancada'`, [id, b.nota_fiscal])).rowCount)
    throw new AppError(409, 'NOTA_DUPLICADA', `A nota ${b.nota_fiscal} já foi lançada neste contrato`);
  const { rows: [t] } = await db.query(
    `INSERT INTO payables (tenant_id, supplier_id, category, description, document, amount, due_date, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [ctx.tenantId, c.supplier_id, c.category, `${c.code} · ${b.descricao}`, `NF ${b.nota_fiscal}`, b.valor, b.vencimento, ator(ctx)]);
  const { rows: [e] } = await db.query(
    `INSERT INTO contract_executions (tenant_id, contract_id, executed_on, amount, invoice, description, payable_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [ctx.tenantId, id, b.data, b.valor, b.nota_fiscal, b.descricao, t.id, ator(ctx)]);
  await audit(db, ctx, { entity: 'contract_execution', entityId: e.id, action: 'inclusao', diff: { contrato: c.code, titulo: t.id, ...b } });
  return obterContrato(db, ctx, id);
}

export async function estornar(db: Db, ctx: Ctx, execId: string, b: z.infer<typeof motivoSchema>) {
  const { rows: [e] } = await db.query(
    `SELECT e.*, t.status AS payable_status FROM contract_executions e JOIN payables t ON t.id = e.payable_id WHERE e.id = $1 FOR UPDATE OF e, t`, [execId]);
  if (!e) throw notFound('Execução');
  if (e.status !== 'lancada') throw new AppError(409, 'JA_ESTORNADA', 'A execução já foi estornada');
  if (e.payable_status !== 'aberto') throw new AppError(409, 'TITULO_NAO_ABERTO', `O título está ${e.payable_status}: estorne no contas a pagar antes`);
  await db.query(`UPDATE payables SET status = 'cancelado', cancel_reason = $2 WHERE id = $1`, [e.payable_id, `Estorno da execução do contrato: ${b.motivo}`]);
  await db.query(`UPDATE contract_executions SET status = 'estornada', reversal_reason = $2, reversed_by = $3, reversed_at = now() WHERE id = $1`, [execId, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'contract_execution', entityId: execId, action: 'estorno', oldStatus: 'lancada', newStatus: 'estornada', reason: b.motivo });
  return obterContrato(db, ctx, e.contract_id);
}

export async function encerrarContrato(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarContratoSchema>) {
  await contratoVigente(db, id);
  await db.query(`UPDATE contracts SET status = $2, closed_by = $3, closed_at = now(), closed_note = $4 WHERE id = $1`, [id, b.situacao, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'contract', entityId: id, action: b.situacao === 'rescindido' ? 'rescisao' : 'encerramento', oldStatus: 'vigente', newStatus: b.situacao, reason: b.motivo });
  return obterContrato(db, ctx, id);
}

function contratoLinha(c: any, hoje: string) {
  const atual = Number(c.current_value), exec = Number(c.executed), fim = ymd(c.ends_on)!;
  return { id: c.id, codigo: c.code, fornecedor: c.supplier_name, objeto: c.object, inicio: ymd(c.starts_on), fim, gestor: c.manager, fiscal: c.inspector,
           situacao: c.status, vencido: c.status === 'vigente' && fim < hoje, dias_para_vencer: c.status === 'vigente' ? diasEntre(hoje, fim) : null,
           valor: atual, executado: r2(exec), saldo: r2(atual - exec), executado_pct: Math.round((exec / atual) * 1000) / 10 };
}
const SELECT_CONTRATOS = `SELECT c.*, s.name AS supplier_name,
    (SELECT coalesce(sum(amount), 0) FROM contract_executions e WHERE e.contract_id = c.id AND e.status = 'lancada') AS executed
  FROM contracts c JOIN suppliers s ON s.id = c.supplier_id`;

export async function listarContratos(db: Db, ctx: Ctx, q: z.infer<typeof listaContratosSchema>) {
  const { rows } = await db.query(`${SELECT_CONTRATOS} WHERE ($1 = 'todos' OR c.status = $1) ORDER BY c.status = 'vigente' DESC, c.ends_on LIMIT 300`, [q.situacao]);
  const hoje = hojeDe(ctx);
  return { contratos: rows.map((c: any) => contratoLinha(c, hoje)) };
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx), em90 = somaDias(hoje, 90);
  const { rows: ps } = await db.query(
    `SELECT p.status, p.proposals_until, p.closed_at,
            (SELECT sum(quantity * estimated_unit_price) FROM procurement_items i WHERE i.process_id = p.id AND i.winner_bid_id IS NOT NULL) AS est,
            (SELECT sum(quantity * awarded_unit_price) FROM procurement_items i WHERE i.process_id = p.id) AS adj
       FROM procurement_processes p WHERE p.status = 'aberto' OR p.closed_at >= now() - interval '365 days'`);
  const hom = ps.filter((p: any) => p.status === 'homologado');
  const est = r2(hom.reduce((s: number, p: any) => s + Number(p.est ?? 0), 0)), adj = r2(hom.reduce((s: number, p: any) => s + Number(p.adj ?? 0), 0));
  const { rows: cs } = await db.query(`${SELECT_CONTRATOS} WHERE c.status = 'vigente' ORDER BY c.ends_on`);
  const contratos = cs.map((c: any) => contratoLinha(c, hoje));
  const { rows: [m] } = await db.query(
    `SELECT coalesce(sum(amount), 0) AS v FROM contract_executions WHERE status = 'lancada' AND date_trunc('month', executed_on) = date_trunc('month', $1::date)`, [hoje]);
  return {
    processos: { abertos: ps.filter((p: any) => p.status === 'aberto').length,
                 aguardando_homologacao: ps.filter((p: any) => p.status === 'aberto' && ymd(p.proposals_until)! < hoje).length,
                 homologados_12_meses: hom.length, sem_vencedor_12_meses: ps.filter((p: any) => ['deserto', 'fracassado'].includes(p.status)).length },
    economia: { estimado: est, homologado: adj, valor: r2(est - adj), pct: est > 0 ? Math.round(((est - adj) / est) * 1000) / 10 : null },
    contratos: { vigentes: contratos.length, valor_vigente: r2(contratos.reduce((s, c) => s + c.valor, 0)), saldo: r2(contratos.reduce((s, c) => s + c.saldo, 0)),
                 executado_no_mes: r2(Number(m.v)) },
    vencidos: contratos.filter((c) => c.vencido),
    vencem_em_90_dias: contratos.filter((c) => !c.vencido && c.fim <= em90),
    saldo_baixo: contratos.filter((c) => !c.vencido && c.executado_pct >= 80),
  };
}
