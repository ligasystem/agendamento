/**
 * Controle bancário (ADR-039).
 *  - contas da clínica com saldo de abertura;
 *  - extrato importado em OFX ou CSV (data;descrição;valor), sem duplicar: o identificador do lançamento (FITID do OFX,
 *    ou um hash de data, valor, descrição e ordem para CSV) é único por conta; lançamento manual para o que não veio;
 *  - conciliação de cada lançamento com: conta a pagar paga (saída de mesmo valor), repasse de convênio (entrada igual
 *    à soma do demonstrativo), pagamento particular (entrada igual ao valor) ou ajuste (tarifa, rendimento,
 *    transferência entre contas, imposto, estorno, outros);
 *  - repasse de convênio agrupado e líquido (ADR-069): um crédito pode pagar vários demonstrativos do mesmo convênio e chegar
 *    líquido das retenções na fonte (IR, PIS/COFINS/CSLL, ISS, outras): crédito = soma dos demonstrativos − retenções;
 *  - sugestões por valor e data (até 5 dias de diferença) e conciliação automática só quando o par é único dos dois lados;
 *  - saldo da conta = abertura + lançamentos; pendências: lançamentos sem conciliação e pagamentos/recebimentos do
 *    sistema que não apareceram em nenhum extrato.
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const r2 = (x: number) => Math.round(x * 100) / 100;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const dataStr = (d: any) => (d == null ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const somaDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const TOLERANCIA_DIAS = 5;
/** Retenção máxima sugerida num repasse (fração do bruto): IR 1,5% + PIS/COFINS/CSLL 4,65% + ISS até 5%, com folga. */
export const RETENCAO_MAX = 0.15;
const AJUSTES = ['tarifa', 'rendimento', 'transferencia', 'imposto', 'estorno', 'outros'] as const;

export const contaSchema = z.object({
  banco_codigo: z.string().regex(/^\d{3}$/, 'código do banco com 3 dígitos'),
  banco_nome: z.string().trim().min(2).max(60),
  agencia: z.string().trim().regex(/^[0-9-]{1,8}$/),
  numero: z.string().trim().regex(/^[0-9xX-]{1,20}$/),
  apelido: z.string().trim().min(2).max(60),
  saldo_abertura: z.number().min(-1_000_000_000).max(1_000_000_000).default(0),
  data_abertura: dia,
});
export const importSchema = z.object({ formato: z.enum(['ofx', 'csv']), conteudo: z.string().min(10).max(250_000) });
export const lancamentoSchema = z.object({
  data: dia, valor: z.number().refine((v) => v !== 0, 'valor diferente de zero').refine((v) => Math.abs(v) <= 1_000_000_000),
  descricao: z.string().trim().min(3).max(200),
});
export const extratoSchema = z.object({ de: dia.optional(), ate: dia.optional(), situacao: z.enum(['todos', 'pendentes', 'conciliados']).default('todos') });
const valorRet = z.number().min(0).max(1_000_000_000).multipleOf(0.01);
export const conciliacaoSchema = z.discriminatedUnion('tipo', [
  z.object({ tipo: z.literal('conta_pagar'), id: z.string().uuid() }),
  z.object({
    tipo: z.literal('repasse_convenio'), id: z.string().uuid().optional(), ids: z.array(z.string().uuid()).min(1).max(50).optional(),
    retencoes: z.object({ ir: valorRet, pis_cofins_csll: valorRet, iss: valorRet, outras: valorRet }).partial().optional(),
  }),
  z.object({ tipo: z.literal('particular'), id: z.string().uuid() }),
  z.object({ tipo: z.literal('cartao'), ids: z.array(z.string().uuid()).min(1).max(300) }),   // recebíveis da maquininha (ADR-082)
  z.object({ tipo: z.literal('antecipacao'), id: z.string().uuid() }),                          // antecipação de recebíveis (ADR-083)
  z.object({ tipo: z.literal('ajuste'), categoria: z.enum(AJUSTES), observacao: z.string().trim().max(300).optional() }),
]).refine((b) => b.tipo !== 'ajuste' || b.categoria !== 'outros' || (b.observacao ?? '').length >= 5,
  { message: 'Ajuste "outros" exige observação', path: ['observacao'] })
  .refine((b) => b.tipo !== 'repasse_convenio' || !!b.id || !!b.ids?.length, { message: 'Informe o demonstrativo (id) ou os demonstrativos (ids)', path: ['ids'] });
export const desfazerSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

// ---------------------------------------------------------------- parsers

type Linha = { data: string; valor: number; descricao: string; fitid: string };

function numeroBr(s: string) {
  const t = s.trim().replace(/\s|R\$/g, '');
  const n = t.includes(',') ? Number(t.replace(/\./g, '').replace(',', '.')) : Number(t);
  return Number.isFinite(n) ? r2(n) : NaN;
}

export function lerOfx(txt: string): Linha[] {
  const out: Linha[] = [];
  for (const m of txt.matchAll(/<STMTTRN>([\s\S]*?)(?=<\/STMTTRN>|<STMTTRN>|<\/BANKTRANLIST>)/gi)) {
    const bloco = m[1];
    const tag = (t: string) => (bloco.match(new RegExp(`<${t}>([^<\\r\\n]*)`, 'i'))?.[1] ?? '').trim();
    const dt = tag('DTPOSTED'); const valor = numeroBr(tag('TRNAMT'));
    if (!/^\d{8}/.test(dt) || !Number.isFinite(valor) || valor === 0) continue;
    const data = `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6, 8)}`;
    const descricao = (tag('MEMO') || tag('NAME') || tag('TRNTYPE') || 'Lançamento').slice(0, 200);
    out.push({ data, valor, descricao, fitid: tag('FITID') });
  }
  return comIdentificador(out);
}

export function lerCsv(txt: string): Linha[] {
  const out: Linha[] = [];
  for (const bruta of txt.split(/\r?\n/)) {
    const l = bruta.trim(); if (!l) continue;
    const sep = l.includes(';') ? ';' : l.includes('\t') ? '\t' : ',';
    const c = l.split(sep).map((x) => x.trim().replace(/^"|"$/g, ''));
    if (c.length < 3) continue;
    const d = c[0];
    const data = /^\d{2}\/\d{2}\/\d{4}$/.test(d) ? `${d.slice(6)}-${d.slice(3, 5)}-${d.slice(0, 2)}` : /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
    if (!data) continue;                                          // cabeçalho ou linha de saldo
    const valor = numeroBr(c[c.length - 1]);
    if (!Number.isFinite(valor) || valor === 0) continue;
    out.push({ data, valor, descricao: (c.slice(1, -1).join(' ').trim() || 'Lançamento').slice(0, 200), fitid: '' });
  }
  return comIdentificador(out);
}

/** Sem FITID, o identificador é um hash estável: reimportar o mesmo arquivo não duplica. */
function comIdentificador(ls: Linha[]) {
  const vistos = new Map<string, number>();
  return ls.map((l) => {
    if (l.fitid) return l;
    const base = `${l.data}|${l.valor.toFixed(2)}|${l.descricao}`;
    const n = (vistos.get(base) ?? 0) + 1; vistos.set(base, n);
    return { ...l, fitid: `h:${createHash('sha1').update(`${base}|${n}`).digest('hex').slice(0, 24)}` };
  });
}

// ---------------------------------------------------------------- contas

async function conta(db: Db, id: string, ativa = true) {
  const { rows: [c] } = await db.query(`SELECT * FROM bank_accounts WHERE id = $1`, [id]);
  if (!c) throw notFound('Conta bancária');
  if (ativa && !c.active) throw new AppError(409, 'CONTA_INATIVA', 'Conta bancária desativada');
  return c;
}

export async function incluirConta(db: Db, ctx: Ctx, b: z.infer<typeof contaSchema>) {
  const { rows: [ex] } = await db.query(`SELECT 1 FROM bank_accounts WHERE bank_code = $1 AND agency = $2 AND number = $3`, [b.banco_codigo, b.agencia, b.numero]);
  if (ex) throw new AppError(409, 'CONTA_JA_EXISTE', 'Conta bancária já cadastrada');
  if (b.data_abertura > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'A data do saldo de abertura não pode ser futura');
  const { rows: [c] } = await db.query(
    `INSERT INTO bank_accounts (tenant_id, bank_code, bank_name, agency, number, nickname, opening_balance, opening_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [ctx.tenantId, b.banco_codigo, b.banco_nome, b.agencia, b.numero, b.apelido, b.saldo_abertura, b.data_abertura, ator(ctx)]);
  await audit(db, ctx, { entity: 'bank_account', entityId: c.id, action: 'inclusao', diff: b });
  return listarContas(db, ctx);
}

export async function desativarConta(db: Db, ctx: Ctx, id: string) {
  const c = await conta(db, id);
  const { rows: [p] } = await db.query(`SELECT count(*)::int AS n FROM bank_statement_lines WHERE account_id = $1 AND match_kind IS NULL`, [id]);
  if (p.n) throw new AppError(409, 'CONTA_COM_PENDENCIAS', `Há ${p.n} lançamento(s) sem conciliação nesta conta`);
  await db.query(`UPDATE bank_accounts SET active = false WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'bank_account', entityId: id, action: 'desativacao', diff: { apelido: c.nickname } });
  return listarContas(db, ctx);
}

export async function listarContas(db: Db, ctx: Ctx) {
  const { rows } = await db.query(
    `SELECT c.*, coalesce(sum(l.amount), 0)::float AS movimento, count(l.id) FILTER (WHERE l.match_kind IS NULL)::int AS pendentes,
            max(l.posted_on) AS ultimo
       FROM bank_accounts c LEFT JOIN bank_statement_lines l ON l.account_id = c.id
      GROUP BY c.id ORDER BY c.active DESC, c.nickname`);
  const contas = rows.map((c: any) => ({
    id: c.id, banco_codigo: c.bank_code, banco_nome: c.bank_name, agencia: c.agency, numero: c.number, apelido: c.nickname, ativa: c.active,
    saldo_abertura: Number(c.opening_balance), data_abertura: dataStr(c.opening_date),
    saldo: r2(Number(c.opening_balance) + c.movimento), pendentes: c.pendentes, ultimo_lancamento: dataStr(c.ultimo),
  }));
  return { contas, totais: { saldo: r2(contas.filter((c) => c.ativa).reduce((s, c) => s + c.saldo, 0)), pendentes: contas.reduce((s, c) => s + c.pendentes, 0) },
           nao_encontrados: await naoEncontrados(db, ctx) };
}

/** Pagamentos e recebimentos do sistema (desde a abertura da conta mais antiga, há mais de 5 dias) sem lançamento no extrato. */
async function naoEncontrados(db: Db, ctx: Ctx) {
  const { rows: [a] } = await db.query(`SELECT min(opening_date) AS d FROM bank_accounts WHERE active`);
  if (!a.d) return { contas_pagas: 0, valor_contas_pagas: 0, repasses: 0, valor_repasses: 0, cartoes: 0, valor_cartoes: 0 };
  const de = dataStr(a.d), ate = somaDias(hojeDe(ctx), -TOLERANCIA_DIAS);
  const { rows: [p] } = await db.query(
    `SELECT count(*)::int AS n, coalesce(sum(paid_amount), 0)::float AS v FROM payables p
      WHERE status = 'pago' AND paid_on > $1 AND paid_on <= $2 AND payment_method <> 'dinheiro'
        AND NOT EXISTS (SELECT 1 FROM bank_statement_lines l WHERE l.payable_id = p.id)`, [de, ate]);
  const { rows: [r] } = await db.query(
    `SELECT count(*)::int AS n, coalesce(sum((SELECT sum(paid_amount) FROM insurer_payment_items i WHERE i.payment_id = ip.id)), 0)::float AS v
       FROM insurer_payments ip WHERE status = 'registrado' AND credit_date > $1 AND credit_date <= $2
        AND NOT EXISTS (SELECT 1 FROM bank_line_insurer_payments v WHERE v.insurer_payment_id = ip.id)`, [de, ate]);
  const { rows: [k] } = await db.query(
    `SELECT count(*)::int AS n, coalesce(sum(v), 0)::float AS v FROM (
       SELECT net AS v FROM card_receivables WHERE status = 'previsto' AND advance_id IS NULL AND expected_date > $1 AND expected_date <= $2
       UNION ALL SELECT net FROM card_advances WHERE status = 'aberta' AND expected_date > $1 AND expected_date <= $2) x`, [de, ate]);
  return { contas_pagas: p.n, valor_contas_pagas: r2(p.v), repasses: r.n, valor_repasses: r2(r.v), cartoes: k.n, valor_cartoes: r2(k.v) };
}

// ---------------------------------------------------------------- extrato

async function inserirLinhas(db: Db, ctx: Ctx, c: any, ls: Linha[], fonte: 'ofx' | 'csv' | 'manual') {
  const lote = randomUUID();
  const abertura = dataStr(c.opening_date)!;
  let incluidos = 0, duplicados = 0, antes = 0;
  for (const l of ls) {
    if (l.data < abertura) { antes++; continue; }
    const { rowCount } = await db.query(
      `INSERT INTO bank_statement_lines (tenant_id, account_id, posted_on, amount, description, fitid, source, import_batch)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id, account_id, fitid) DO NOTHING`,
      [ctx.tenantId, c.id, l.data, l.valor, l.descricao, l.fitid, fonte, lote]);
    if (rowCount) incluidos++; else duplicados++;
  }
  return { lote, incluidos, duplicados, ignorados_antes_da_abertura: antes };
}

export async function importar(db: Db, ctx: Ctx, contaId: string, b: z.infer<typeof importSchema>) {
  const c = await conta(db, contaId);
  const ls = b.formato === 'ofx' ? lerOfx(b.conteudo) : lerCsv(b.conteudo);
  if (!ls.length) throw new AppError(422, 'ARQUIVO_SEM_LANCAMENTOS', `Nenhum lançamento reconhecido no ${b.formato.toUpperCase()}`);
  const hoje = hojeDe(ctx);
  if (ls.some((l) => l.data > hoje)) throw new AppError(422, 'DATA_FUTURA', 'O extrato tem lançamento com data futura');
  const r = await inserirLinhas(db, ctx, c, ls, b.formato);
  const datas = ls.map((l) => l.data).sort();
  await audit(db, ctx, { entity: 'bank_account', entityId: contaId, action: 'importacao_extrato',
                         diff: { formato: b.formato, lidos: ls.length, ...r, de: datas[0], ate: datas.at(-1) } });
  return { lidos: ls.length, incluidos: r.incluidos, duplicados: r.duplicados, ignorados_antes_da_abertura: r.ignorados_antes_da_abertura,
           periodo: { de: datas[0], ate: datas.at(-1) } };
}

export async function lancar(db: Db, ctx: Ctx, contaId: string, b: z.infer<typeof lancamentoSchema>) {
  const c = await conta(db, contaId);
  if (b.data > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'Lançamento com data futura');
  if (b.data < dataStr(c.opening_date)!) throw new AppError(422, 'ANTES_DA_ABERTURA', 'Lançamento anterior ao saldo de abertura');
  await inserirLinhas(db, ctx, c, [{ data: b.data, valor: r2(b.valor), descricao: b.descricao, fitid: `m:${randomUUID()}` }], 'manual');
  await audit(db, ctx, { entity: 'bank_account', entityId: contaId, action: 'lancamento_manual', diff: b });
  return { ok: true };
}

const LINHA_SQL = `
  SELECT l.*, cr.maquininha, cr.n AS cartao_n, cr.bruto AS cartao_bruto, cr.taxa AS cartao_taxa, cr.desconto AS cartao_desconto, p.description AS conta_desc, s.name AS fornecedor, rp.convenio, rp.demonstrativos, rp.bruto,
         pt.name AS paciente, ap.protocol AS atendimento
    FROM bank_statement_lines l
    LEFT JOIN payables p ON p.id = l.payable_id LEFT JOIN suppliers s ON s.id = p.supplier_id
    LEFT JOIN LATERAL (SELECT string_agg(DISTINCT ins.name, ', ') AS convenio, json_agg(json_build_object('id', ip.id, 'numero', ip.statement_number,
                              'valor', (SELECT coalesce(sum(x.paid_amount), 0) FROM insurer_payment_items x WHERE x.payment_id = ip.id)) ORDER BY ip.statement_number) AS demonstrativos,
                              sum((SELECT coalesce(sum(x.paid_amount), 0) FROM insurer_payment_items x WHERE x.payment_id = ip.id))::float AS bruto
                         FROM bank_line_insurer_payments v JOIN insurer_payments ip ON ip.id = v.insurer_payment_id JOIN insurers ins ON ins.id = ip.insurer_id
                        WHERE v.line_id = l.id) rp ON l.match_kind = 'repasse_convenio'
    LEFT JOIN financial_records f ON f.id = l.financial_record_id LEFT JOIN appointments ap ON ap.id = f.appointment_id
    LEFT JOIN patients pt ON pt.id = ap.patient_id
    LEFT JOIN LATERAL (SELECT string_agg(DISTINCT m.name, ', ') AS maquininha, count(*)::int AS n, sum(c.gross)::float AS bruto, sum(c.fee)::float AS taxa,
                              (SELECT a.discount::float FROM card_advances a WHERE a.bank_line_id = l.id) AS desconto
                         FROM card_receivables c JOIN card_acquirers m ON m.id = c.acquirer_id WHERE c.bank_line_id = l.id) cr ON l.match_kind = 'cartao'`;

const AJUSTE_NOME: Record<string, string> = { tarifa: 'Tarifa bancária', rendimento: 'Rendimento', transferencia: 'Transferência entre contas',
  imposto: 'Imposto (IOF etc.)', estorno: 'Estorno', outros: 'Outros' };
const retido = (l: any) => r2(Number(l.withheld_ir ?? 0) + Number(l.withheld_pcc ?? 0) + Number(l.withheld_iss ?? 0) + Number(l.withheld_other ?? 0));
function linhaView(l: any) {
  const ref = l.match_kind === 'conta_pagar' ? `Conta a pagar: ${l.conta_desc}${l.fornecedor ? ` · ${l.fornecedor}` : ''}`
    : l.match_kind === 'repasse_convenio' ? `Repasse ${l.convenio} · demonstrativo${l.demonstrativos?.length > 1 ? 's' : ''} ${(l.demonstrativos ?? []).map((d: any) => d.numero).join(', ')}${retido(l) ? ` · retenções R$ ${retido(l).toFixed(2).replace('.', ',')}` : ''}`
    : l.match_kind === 'particular' ? `Particular: ${l.paciente ?? ''}${l.atendimento ? ` · ${l.atendimento}` : ''}`
    : l.match_kind === 'cartao' ? `${l.cartao_desconto !== null && l.cartao_desconto !== undefined ? 'Antecipação' : 'Cartão'} ${l.maquininha ?? ''} · ${l.cartao_n} recebível(is) · bruto R$ ${Number(l.cartao_bruto ?? 0).toFixed(2).replace('.', ',')}, taxa R$ ${Number(l.cartao_taxa ?? 0).toFixed(2).replace('.', ',')}${l.cartao_desconto !== null && l.cartao_desconto !== undefined ? `, desconto da antecipação R$ ${Number(l.cartao_desconto).toFixed(2).replace('.', ',')}` : ''}`
    : l.match_kind === 'ajuste' ? `${AJUSTE_NOME[l.adjustment_category]}${l.match_note ? `: ${l.match_note}` : ''}` : null;
  return { id: l.id, data: dataStr(l.posted_on), valor: Number(l.amount), descricao: l.description, origem: l.source,
           conciliacao: l.match_kind ? { tipo: l.match_kind, referencia: ref, por: l.matched_by, em: l.matched_at,
             ...(l.match_kind === 'repasse_convenio' ? {
               demonstrativos: (l.demonstrativos ?? []).map((d: any) => ({ id: d.id, numero: d.numero, valor: r2(Number(d.valor)) })),
               valor_bruto: r2(Number(l.bruto ?? 0)),
               retencoes: { ir: Number(l.withheld_ir), pis_cofins_csll: Number(l.withheld_pcc), iss: Number(l.withheld_iss), outras: Number(l.withheld_other), total: retido(l) },
             } : {}) } : null };
}

export async function extrato(db: Db, ctx: Ctx, contaId: string, q: z.infer<typeof extratoSchema>) {
  const c = await conta(db, contaId, false);
  const hoje = hojeDe(ctx);
  const de = q.de ?? `${hoje.slice(0, 8)}01`, ate = q.ate ?? hoje;
  if (ate < de) throw new AppError(400, 'PERIODO_INVALIDO', 'O fim do período é antes do início');
  const { rows: [ant] } = await db.query(`SELECT coalesce(sum(amount), 0)::float AS v FROM bank_statement_lines WHERE account_id = $1 AND posted_on < $2`, [contaId, de]);
  const { rows } = await db.query(`${LINHA_SQL} WHERE l.account_id = $1 AND l.posted_on BETWEEN $2 AND $3 ORDER BY l.posted_on, l.created_at, l.id`, [contaId, de, ate]);
  const inicial = r2(Number(c.opening_balance) + ant.v);
  let saldo = inicial;
  const todas = rows.map((r: any) => { const v = linhaView(r); saldo = r2(saldo + v.valor); return { ...v, saldo }; });
  const linhas = todas.filter((l) => q.situacao === 'todos' || (q.situacao === 'pendentes' ? !l.conciliacao : !!l.conciliacao));
  const pend = todas.filter((l) => !l.conciliacao);
  return {
    conta: { id: c.id, apelido: c.nickname, banco: `${c.bank_code} ${c.bank_name}`, agencia: c.agency, numero: c.number, ativa: c.active },
    periodo: { de, ate }, saldo_inicial: inicial, saldo_final: saldo,
    entradas: r2(todas.filter((l) => l.valor > 0).reduce((s, l) => s + l.valor, 0)), saidas: r2(todas.filter((l) => l.valor < 0).reduce((s, l) => s + l.valor, 0)),
    conciliados: todas.length - pend.length, pendentes: pend.length, valor_pendente: r2(pend.reduce((s, l) => s + l.valor, 0)),
    linhas,
  };
}

// ---------------------------------------------------------------- conciliação

type Candidato = {
  tipo: 'conta_pagar' | 'repasse_convenio' | 'particular' | 'cartao' | 'antecipacao'; id: string; data: string; valor: number; descricao: string; dias: number;
  ids?: string[]; valor_bruto?: number; retencao?: number;      // repasse: demonstrativos, soma deles e o que falta para o crédito (retenções)
};
type Repasse = { id: string; insurer_id: string; convenio: string; numero: string; data: string; valor: number };

/** Repasses que casam com um crédito: um demonstrativo do valor exato; vários do mesmo convênio somando o valor exato;
 *  ou, com retenção na fonte (até RETENCAO_MAX do bruto), um demonstrativo ou todos os do convênio com crédito no mesmo dia. */
function repassesCandidatos(v: number, d: string, reps: Repasse[]): Candidato[] {
  const out: Candidato[] = [];
  const cand = (xs: Repasse[]): Candidato => {
    const bruto = r2(xs.reduce((s, x) => s + x.valor, 0));
    const data = xs.map((x) => x.data).sort()[0];
    return { tipo: 'repasse_convenio', id: xs[0].id, ids: xs.map((x) => x.id), data, valor: v, valor_bruto: bruto, retencao: r2(bruto - v),
             descricao: `${xs[0].convenio} · demonstrativo${xs.length > 1 ? 's' : ''} ${xs.map((x) => x.numero).join(', ')}`,
             dias: Math.abs(Math.round((Date.parse(data) - Date.parse(d)) / 864e5)) };
  };
  const chave = (xs: Repasse[]) => xs.map((x) => x.id).sort().join(',');
  const vistos = new Set<string>();
  const add = (xs: Repasse[]) => { const k = chave(xs); if (!vistos.has(k)) { vistos.add(k); out.push(cand(xs)); } };
  const cabe = (bruto: number) => bruto >= v - 0.004 && bruto - v <= bruto * RETENCAO_MAX + 0.004;
  for (const x of reps) if (Math.abs(x.valor - v) < 0.005) add([x]);
  const porConv = new Map<string, Repasse[]>();
  for (const x of reps) (porConv.get(x.insurer_id) ?? porConv.set(x.insurer_id, []).get(x.insurer_id)!).push(x);
  for (const xs of porConv.values()) {
    // soma exata de 2 ou mais demonstrativos do convênio (até 12 na janela: 4 mil combinações)
    const n = Math.min(xs.length, 12);
    for (let m = 1; m < 1 << n; m++) {
      if ((m & (m - 1)) === 0) continue;
      const sub = xs.filter((_, i) => m & (1 << i));
      if (Math.abs(sub.reduce((s, x) => s + x.valor, 0) - v) < 0.005) add(sub);
    }
  }
  for (const x of reps) if (x.valor > v + 0.004 && cabe(x.valor)) add([x]);
  for (const xs of porConv.values()) {
    const porDia = new Map<string, Repasse[]>();
    for (const x of xs) (porDia.get(x.data) ?? porDia.set(x.data, []).get(x.data)!).push(x);
    for (const g of porDia.values()) if (g.length > 1 && cabe(g.reduce((s, x) => s + x.valor, 0))) add(g);
  }
  return out;
}

async function candidatos(db: Db, ctx: Ctx, l: { posted_on: any; amount: any; account_id?: string }): Promise<Candidato[]> {
  const d = dataStr(l.posted_on)!, v = Number(l.amount);
  const de = somaDias(d, -TOLERANCIA_DIAS), ate = somaDias(d, TOLERANCIA_DIAS);
  const out: Candidato[] = [];
  if (v < 0) {
    const { rows } = await db.query(
      `SELECT p.id, p.paid_on AS data, p.paid_amount::float AS valor, p.description || coalesce(' · ' || s.name, '') AS descricao
         FROM payables p LEFT JOIN suppliers s ON s.id = p.supplier_id
        WHERE p.status = 'pago' AND p.paid_amount = $1 AND p.paid_on BETWEEN $2 AND $3
          AND NOT EXISTS (SELECT 1 FROM bank_statement_lines x WHERE x.payable_id = p.id)`, [-v, de, ate]);
    rows.forEach((r: any) => out.push({ tipo: 'conta_pagar', id: r.id, data: dataStr(r.data)!, valor: -r.valor, descricao: r.descricao, dias: 0 }));
  } else {
    const { rows: rep } = await db.query(
      `SELECT ip.id, ip.insurer_id, i.name AS convenio, ip.statement_number AS numero, ip.credit_date AS data, round(t.v, 2)::float AS valor
         FROM insurer_payments ip JOIN insurers i ON i.id = ip.insurer_id
         JOIN LATERAL (SELECT sum(paid_amount) AS v FROM insurer_payment_items x WHERE x.payment_id = ip.id) t ON true
        WHERE ip.status = 'registrado' AND ip.credit_date BETWEEN $1 AND $2 AND t.v > 0
          AND NOT EXISTS (SELECT 1 FROM bank_line_insurer_payments x WHERE x.insurer_payment_id = ip.id)
        ORDER BY abs(ip.credit_date - $3::date), ip.statement_number LIMIT 60`, [de, ate, d]);
    out.push(...repassesCandidatos(v, d, rep.map((r: any) => ({ ...r, data: dataStr(r.data)! }))));
    const { rows: par } = await db.query(
      `SELECT f.id, (f.billed_at AT TIME ZONE $4)::date AS data, f.amount_expected::float AS valor,
              'Particular · ' || coalesce(pt.name, '') || coalesce(' · ' || a.protocol, '') AS descricao
         FROM financial_records f LEFT JOIN appointments a ON a.id = f.appointment_id LEFT JOIN patients pt ON pt.id = a.patient_id
        WHERE f.status = 'particular_pago' AND f.amount_expected = $1 AND (f.billed_at AT TIME ZONE $4)::date BETWEEN $2 AND $3
          AND NOT EXISTS (SELECT 1 FROM bank_statement_lines x WHERE x.financial_record_id = f.id)`, [v, de, ate, ctx.timezone]);
    par.forEach((r: any) => out.push({ tipo: 'particular', id: r.id, data: dataStr(r.data)!, valor: r.valor, descricao: r.descricao, dias: 0 }));
    // cartão: recebíveis previstos de uma maquininha (que credita nesta conta, ou sem conta definida) numa data, ou um só, somando o crédito
    const { rows: cr } = await db.query(
      `SELECT c.id, c.acquirer_id, m.name AS maquininha, to_char(c.expected_date, 'YYYY-MM-DD') AS data, c.net::float AS valor
         FROM card_receivables c JOIN card_acquirers m ON m.id = c.acquirer_id
        WHERE c.status = 'previsto' AND c.advance_id IS NULL AND c.expected_date BETWEEN $1 AND $2 AND (m.bank_account_id IS NULL OR m.bank_account_id = $3::uuid)
        ORDER BY c.expected_date, c.created_at LIMIT 500`, [de, ate, l.account_id ?? null]);
    const grupos = new Map<string, any[]>();
    for (const c of cr) { const k = `${c.acquirer_id}|${c.data}`; (grupos.get(k) ?? grupos.set(k, []).get(k)!).push(c); }
    const vistos = new Set<string>();
    const addCartao = (xs: any[]) => {
      const k = xs.map((x) => x.id).sort().join(',');
      if (vistos.has(k)) return; vistos.add(k);
      out.push({ tipo: 'cartao', id: xs[0].id, ids: xs.map((x) => x.id), data: xs[0].data, valor: v,
                 descricao: `Cartão ${xs[0].maquininha} · ${xs.length} recebível(is) previsto(s) para ${xs[0].data.split('-').reverse().join('/')}`, dias: 0 });
    };
    for (const xs of grupos.values()) if (Math.abs(r2(xs.reduce((s2, x) => s2 + x.valor, 0)) - v) < 0.005) addCartao(xs);
    for (const c of cr) if (Math.abs(c.valor - v) < 0.005) addCartao([c]);
    // antecipação em aberto com o valor exato do crédito (ADR-083)
    const { rows: ant } = await db.query(
      `SELECT a.id, to_char(a.expected_date, 'YYYY-MM-DD') AS data, a.net::float AS valor, m.name AS maquininha,
              (SELECT count(*)::int FROM card_receivables c WHERE c.advance_id = a.id) AS n
         FROM card_advances a JOIN card_acquirers m ON m.id = a.acquirer_id
        WHERE a.status = 'aberta' AND a.net = $1 AND a.expected_date BETWEEN $2 AND $3 AND (m.bank_account_id IS NULL OR m.bank_account_id = $4::uuid)`,
      [v, de, ate, l.account_id ?? null]);
    ant.forEach((a: any) => out.push({ tipo: 'antecipacao', id: a.id, data: a.data, valor: a.valor,
      descricao: `Antecipação ${a.maquininha} · ${a.n} recebível(is), crédito previsto ${a.data.split('-').reverse().join('/')}`, dias: 0 }));
  }
  for (const c of out) c.dias = Math.abs(Math.round((Date.parse(c.data) - Date.parse(d)) / 864e5));
  // exatos primeiro (sem retenção), depois os mais próximos na data; com retenção, a menor primeiro
  return out.sort((a, b) => Number((a.retencao ?? 0) > 0) - Number((b.retencao ?? 0) > 0) || a.dias - b.dias || (a.retencao ?? 0) - (b.retencao ?? 0)).slice(0, 15);
}

async function linhaPendente(db: Db, id: string) {
  const { rows: [l] } = await db.query(`SELECT * FROM bank_statement_lines WHERE id = $1 FOR UPDATE`, [id]);
  if (!l) throw notFound('Lançamento do extrato');
  return l;
}

export async function sugestoes(db: Db, ctx: Ctx, lineId: string) {
  const l = await linhaPendente(db, lineId);
  return { lancamento: linhaView(l), candidatos: l.match_kind ? [] : await candidatos(db, ctx, l) };
}

/** Repasse: os demonstrativos (do mesmo convênio, registrados, não conciliados) somam o crédito mais as retenções na fonte. */
async function aplicarRepasse(db: Db, ctx: Ctx, l: any, b: Extract<z.infer<typeof conciliacaoSchema>, { tipo: 'repasse_convenio' }>) {
  const ids = [...new Set(b.ids?.length ? b.ids : [b.id!])];
  const { rows } = await db.query(
    `SELECT ip.id, ip.status, ip.insurer_id, ip.statement_number AS numero, (SELECT coalesce(sum(paid_amount), 0) FROM insurer_payment_items x WHERE x.payment_id = ip.id)::float AS v,
            EXISTS (SELECT 1 FROM bank_line_insurer_payments x WHERE x.insurer_payment_id = ip.id) AS conciliado
       FROM insurer_payments ip WHERE ip.id = ANY($1::uuid[]) FOR UPDATE OF ip`, [ids]);
  if (rows.length !== ids.length) throw notFound('Repasse de convênio');
  if (rows.some((p: any) => p.status !== 'registrado')) throw new AppError(422, 'REPASSE_ESTORNADO', `Repasse estornado: ${rows.filter((p: any) => p.status !== 'registrado').map((p: any) => p.numero).join(', ')}`);
  if (new Set(rows.map((p: any) => p.insurer_id)).size > 1) throw new AppError(422, 'CONVENIOS_DIFERENTES', 'Um crédito concilia demonstrativos de um convênio só');
  const ja = rows.filter((p: any) => p.conciliado);
  if (ja.length) throw new AppError(409, 'TITULO_JA_CONCILIADO', `Demonstrativo já conciliado com outro lançamento: ${ja.map((p: any) => p.numero).join(', ')}`);
  const ret = { ir: b.retencoes?.ir ?? 0, pcc: b.retencoes?.pis_cofins_csll ?? 0, iss: b.retencoes?.iss ?? 0, outras: b.retencoes?.outras ?? 0 };
  const bruto = r2(rows.reduce((s: number, p: any) => s + p.v, 0)), retido = r2(ret.ir + ret.pcc + ret.iss + ret.outras), v = Number(l.amount);
  if (Math.abs(bruto - retido - v) > 0.004) {
    const fmt = (x: number) => x.toFixed(2).replace('.', ',');
    throw new AppError(422, 'VALOR_DIFERENTE', retido
      ? `Os demonstrativos somam R$ ${fmt(bruto)}; menos R$ ${fmt(retido)} de retenções dá R$ ${fmt(r2(bruto - retido))}, e o crédito é de R$ ${fmt(v)}`
      : `Os demonstrativos somam R$ ${fmt(bruto)} e o crédito é de R$ ${fmt(v)}${bruto > v ? `: se a diferença (R$ ${fmt(r2(bruto - v))}) é retenção de imposto, informe as retenções` : ''}`);
  }
  await db.query(`UPDATE bank_statement_lines SET match_kind = 'repasse_convenio', withheld_ir = $2, withheld_pcc = $3, withheld_iss = $4, withheld_other = $5,
                    matched_by = $6, matched_at = now() WHERE id = $1`, [l.id, ret.ir, ret.pcc, ret.iss, ret.outras, ator(ctx)]);
  for (const p of rows) {
    await db.query(`INSERT INTO bank_line_insurer_payments (tenant_id, line_id, insurer_payment_id) VALUES ($1, $2, $3)`, [ctx.tenantId, l.id, p.id]);
  }
}

/** Cartão: recebíveis previstos de uma maquininha cujo líquido soma exatamente o crédito. */
async function aplicarCartao(db: Db, ctx: Ctx, l: any, idsIn: string[]) {
  const ids = [...new Set(idsIn)];
  const { rows } = await db.query(
    `SELECT c.id, c.status, c.acquirer_id, c.advance_id, c.net::float AS v, m.bank_account_id FROM card_receivables c JOIN card_acquirers m ON m.id = c.acquirer_id
      WHERE c.id = ANY($1::uuid[]) FOR UPDATE OF c`, [ids]);
  if (rows.length !== ids.length) throw notFound('Recebível de cartão');
  if (rows.some((c: any) => c.status !== 'previsto')) throw new AppError(409, 'RECEBIVEL_NAO_PREVISTO', 'Há recebível já recebido ou cancelado na seleção');
  if (rows.some((c: any) => c.advance_id)) throw new AppError(409, 'RECEBIVEL_ANTECIPADO', 'Há recebível antecipado na seleção: concilie o crédito pela antecipação');
  if (new Set(rows.map((c: any) => c.acquirer_id)).size > 1) throw new AppError(422, 'MAQUININHAS_DIFERENTES', 'Um crédito concilia recebíveis de uma maquininha só');
  if (rows[0].bank_account_id && rows[0].bank_account_id !== l.account_id) throw new AppError(422, 'CONTA_DA_MAQUININHA', 'Essa maquininha credita em outra conta bancária');
  const soma = r2(rows.reduce((s: number, c: any) => s + c.v, 0)), v = Number(l.amount);
  if (Math.abs(soma - v) > 0.004)
    throw new AppError(422, 'VALOR_DIFERENTE', `Os recebíveis somam R$ ${soma.toFixed(2).replace('.', ',')} líquidos e o crédito é de R$ ${v.toFixed(2).replace('.', ',')}`);
  await db.query(`UPDATE bank_statement_lines SET match_kind = 'cartao', matched_by = $2, matched_at = now() WHERE id = $1`, [l.id, ator(ctx)]);
  await db.query(`UPDATE card_receivables SET status = 'recebido', bank_line_id = $2, received_on = $3 WHERE id = ANY($1::uuid[])`, [ids, l.id, dataStr(l.posted_on)]);
}

/** Antecipação: o crédito único da adquirente liquida todos os recebíveis antecipados (ADR-083). */
async function aplicarAntecipacao(db: Db, ctx: Ctx, l: any, id: string) {
  const { rows: [a] } = await db.query(
    `SELECT a.*, m.bank_account_id AS conta FROM card_advances a JOIN card_acquirers m ON m.id = a.acquirer_id WHERE a.id = $1 FOR UPDATE OF a`, [id]);
  if (!a) throw notFound('Antecipação');
  if (a.status !== 'aberta') throw new AppError(409, 'ANTECIPACAO_NAO_ABERTA', 'A antecipação já foi creditada ou cancelada');
  if (a.conta && a.conta !== l.account_id) throw new AppError(422, 'CONTA_DA_MAQUININHA', 'Essa maquininha credita em outra conta bancária');
  const v = Number(l.amount);
  if (Math.abs(Number(a.net) - v) > 0.004)
    throw new AppError(422, 'VALOR_DIFERENTE', `A antecipação é de R$ ${Number(a.net).toFixed(2).replace('.', ',')} e o crédito é de R$ ${v.toFixed(2).replace('.', ',')}`);
  await db.query(`UPDATE bank_statement_lines SET match_kind = 'cartao', matched_by = $2, matched_at = now() WHERE id = $1`, [l.id, ator(ctx)]);
  await db.query(`UPDATE card_receivables SET status = 'recebido', bank_line_id = $2, received_on = $3 WHERE advance_id = $1 AND status = 'previsto'`, [id, l.id, dataStr(l.posted_on)]);
  await db.query(`UPDATE card_advances SET status = 'recebida', bank_line_id = $2, received_on = $3 WHERE id = $1`, [id, l.id, dataStr(l.posted_on)]);
}

async function aplicar(db: Db, ctx: Ctx, l: any, b: z.infer<typeof conciliacaoSchema>) {
  if (l.match_kind) throw new AppError(409, 'JA_CONCILIADO', 'Lançamento já conciliado: desfaça antes');
  const v = Number(l.amount);
  if (b.tipo === 'ajuste') {
    if ((b.categoria === 'rendimento' && v < 0) || (b.categoria === 'tarifa' && v > 0) || (b.categoria === 'imposto' && v > 0))
      throw new AppError(422, 'SINAL_INCOMPATIVEL', `${AJUSTE_NOME[b.categoria]} com sinal invertido`);
    await db.query(`UPDATE bank_statement_lines SET match_kind = 'ajuste', adjustment_category = $2, match_note = $3, matched_by = $4, matched_at = now() WHERE id = $1`,
      [l.id, b.categoria, b.observacao || null, ator(ctx)]);
    return;
  }
  if ((b.tipo === 'conta_pagar') !== (v < 0)) throw new AppError(422, 'SINAL_INCOMPATIVEL', b.tipo === 'conta_pagar' ? 'Conta paga concilia com saída' : 'Recebimento concilia com entrada');
  if (b.tipo === 'repasse_convenio') return aplicarRepasse(db, ctx, l, b);
  if (b.tipo === 'cartao') return aplicarCartao(db, ctx, l, b.ids);
  if (b.tipo === 'antecipacao') return aplicarAntecipacao(db, ctx, l, b.id);
  const col = { conta_pagar: 'payable_id', particular: 'financial_record_id' }[b.tipo];
  let valor = 0;
  if (b.tipo === 'conta_pagar') {
    const { rows: [p] } = await db.query(`SELECT status, paid_amount::float AS v FROM payables WHERE id = $1`, [b.id]);
    if (!p) throw notFound('Conta a pagar');
    if (p.status !== 'pago') throw new AppError(422, 'TITULO_NAO_PAGO', 'Registre o pagamento da conta antes de conciliar');
    valor = -p.v;
  } else {
    const { rows: [f] } = await db.query(`SELECT status, amount_expected::float AS v FROM financial_records WHERE id = $1`, [b.id]);
    if (!f) throw notFound('Conta do atendimento');
    if (f.status !== 'particular_pago') throw new AppError(422, 'PARTICULAR_NAO_PAGO', 'O atendimento particular não está pago');
    valor = f.v;
  }
  if (Math.abs(valor - v) > 0.004) throw new AppError(422, 'VALOR_DIFERENTE', `O lançamento é de ${v.toFixed(2)} e o título de ${valor.toFixed(2)}`);
  const { rows: [ja] } = await db.query(`SELECT 1 FROM bank_statement_lines WHERE ${col} = $1`, [b.id]);
  if (ja) throw new AppError(409, 'TITULO_JA_CONCILIADO', 'Este título já foi conciliado com outro lançamento');
  await db.query(`UPDATE bank_statement_lines SET match_kind = $2, ${col} = $3, matched_by = $4, matched_at = now() WHERE id = $1`, [l.id, b.tipo, b.id, ator(ctx)]);
}

export async function conciliar(db: Db, ctx: Ctx, lineId: string, b: z.infer<typeof conciliacaoSchema>) {
  const l = await linhaPendente(db, lineId);
  await aplicar(db, ctx, l, b);
  await audit(db, ctx, { entity: 'bank_statement_line', entityId: lineId, action: 'conciliacao', diff: b });
  const { rows: [n] } = await db.query(`${LINHA_SQL} WHERE l.id = $1`, [lineId]);
  return linhaView(n);
}

export async function desfazer(db: Db, ctx: Ctx, lineId: string, b: z.infer<typeof desfazerSchema>) {
  const l = await linhaPendente(db, lineId);
  if (!l.match_kind) throw new AppError(409, 'NAO_CONCILIADO', 'O lançamento não está conciliado');
  const { rows: vinc } = await db.query(`DELETE FROM bank_line_insurer_payments WHERE line_id = $1 RETURNING insurer_payment_id`, [lineId]);
  const { rows: cartoes } = await db.query(`UPDATE card_receivables SET status = 'previsto', bank_line_id = NULL, received_on = NULL WHERE bank_line_id = $1 RETURNING id`, [lineId]);
  const { rows: antec } = await db.query(`UPDATE card_advances SET status = 'aberta', bank_line_id = NULL, received_on = NULL WHERE bank_line_id = $1 RETURNING id`, [lineId]);
  await db.query(`UPDATE bank_statement_lines SET match_kind = NULL, payable_id = NULL, insurer_payment_id = NULL, financial_record_id = NULL,
                    adjustment_category = NULL, match_note = NULL, matched_by = NULL, matched_at = NULL,
                    withheld_ir = 0, withheld_pcc = 0, withheld_iss = 0, withheld_other = 0 WHERE id = $1`, [lineId]);
  await audit(db, ctx, { entity: 'bank_statement_line', entityId: lineId, action: 'conciliacao_desfeita', reason: b.motivo,
                         diff: { tipo: l.match_kind, payable_id: l.payable_id, repasses: vinc.map((x: any) => x.insurer_payment_id), financial_record_id: l.financial_record_id,
                                 categoria: l.adjustment_category, retencoes: retido(l) || undefined, recebiveis_cartao: cartoes.length ? cartoes.map((c: any) => c.id) : undefined,
                                 antecipacao: antec[0]?.id } });
  const { rows: [n] } = await db.query(`${LINHA_SQL} WHERE l.id = $1`, [lineId]);
  return linhaView(n);
}

/** Concilia sozinho só o par sem ambiguidade: o lançamento tem um único candidato e o candidato só serve a ele. */
export async function automatico(db: Db, ctx: Ctx, contaId: string) {
  await conta(db, contaId);
  const { rows } = await db.query(`SELECT * FROM bank_statement_lines WHERE account_id = $1 AND match_kind IS NULL ORDER BY posted_on FOR UPDATE`, [contaId]);
  const cand = new Map<string, Candidato[]>();
  const usos = new Map<string, number>();
  for (const l of rows) {
    const cs = (await candidatos(db, ctx, l)).filter((c) => !c.retencao);   // com retenção, só à mão: os valores de cada imposto vêm do informe
    cand.set(l.id, cs);
    for (const c of cs) for (const id of c.ids ?? [c.id]) usos.set(`${c.tipo}:${id}`, (usos.get(`${c.tipo}:${id}`) ?? 0) + 1);
  }
  let conciliados = 0, ambiguos = 0;
  for (const l of rows) {
    const cs = cand.get(l.id)!;
    if (cs.length !== 1) { if (cs.length > 1) ambiguos++; continue; }
    if ((cs[0].ids ?? [cs[0].id]).some((id) => usos.get(`${cs[0].tipo}:${id}`)! > 1)) { ambiguos++; continue; }
    await aplicar(db, ctx, l, (cs[0].tipo === 'repasse_convenio' || cs[0].tipo === 'cartao' ? { tipo: cs[0].tipo, ids: cs[0].ids } : { tipo: cs[0].tipo, id: cs[0].id }) as any);
    conciliados++;
  }
  if (conciliados) await audit(db, ctx, { entity: 'bank_account', entityId: contaId, action: 'conciliacao_automatica', diff: { conciliados } });
  return { conciliados, ambiguos, pendentes: rows.length - conciliados };
}
