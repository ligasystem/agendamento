/**
 * Conferência das vendas da adquirente (ADR-092).
 *  - Importa o relatório de vendas da maquininha (CSV de Stone, Cielo, Rede, PagSeguro, Getnet…): as colunas são
 *    reconhecidas pelo título (data, NSU, autorização, modalidade/produto, parcelas, valor bruto, taxa/MDR ou líquido,
 *    bandeira, situação). Venda cancelada/estornada/negada e Pix/voucher ficam de fora. Separador ; , ou tab; número
 *    em 1.234,56 ou 1234.56; data DD/MM/AAAA ou AAAA-MM-DD. Taxa em % vira reais sobre o bruto.
 *  - Reimportar o mesmo arquivo → 409; período sobreposto não duplica (chave por data, NSU, autorização, valor e parcelas).
 *  - Conferência com as vendas do sistema da mesma maquininha (recebíveis agrupados pelo recebimento): primeiro pelo NSU
 *    ou código de autorização; senão por data (±1 dia), valor e parcelas. Resultado por linha: conferida, taxa divergente
 *    (cobrada ≠ contratada), divergente (valor, modalidade ou parcelas) ou só na maquininha; e as vendas só no sistema.
 *  - Linha com divergência pode ser dada como resolvida, com observação. Importação pode ser desfeita.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const r2 = (v: number) => Math.round(v * 100) / 100;
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const sha = (s: string, n = 64) => createHash(n === 40 ? 'sha1' : 'sha256').update(s).digest('hex');

export const importarSchema = z.object({
  maquininha_id: z.string().uuid(), nome_arquivo: z.string().trim().min(1).max(200), conteudo: z.string().min(20).max(250_000),
});
export const periodoSchema = z.object({ maquininha_id: z.string().uuid(), de: dia, ate: dia })
  .refine((b) => b.ate >= b.de, { message: 'Período invertido', path: ['ate'] });
export const listaImportsSchema = z.object({ maquininha_id: z.string().uuid().optional() });
export const resolverSchema = z.object({ observacao: z.string().trim().min(5).max(300) });
export const desfazerSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

// ---------------------------------------------------------------- leitura do CSV

type Coluna = 'data' | 'nsu' | 'autorizacao' | 'modalidade' | 'parcelas' | 'bruto' | 'taxa' | 'liquido' | 'bandeira' | 'situacao';
const SINONIMOS: Record<Coluna, string[]> = {
  data: ['data da venda', 'data venda', 'data de venda', 'data da transacao', 'data transacao', 'data'],
  nsu: ['nsu', 'cv nsu', 'nsu doc', 'nsu cv', 'numero nsu', 'id da transacao', 'id transacao', 'stonecode transacao'],
  autorizacao: ['codigo de autorizacao', 'cod autorizacao', 'codigo autorizacao', 'numero da autorizacao', 'autorizacao'],
  modalidade: ['modalidade', 'produto', 'tipo de venda', 'tipo da venda', 'forma de pagamento', 'tipo de transacao', 'tipo'],
  parcelas: ['quantidade de parcelas', 'qtd de parcelas', 'qtd parcelas', 'numero de parcelas', 'parcelas', 'plano'],
  bruto: ['valor bruto', 'valor da venda', 'valor original', 'valor total', 'valor bruto da venda', 'valor'],
  taxa: ['valor da taxa', 'valor taxa', 'taxa mdr', 'valor mdr', 'mdr', 'taxa', 'tarifa', 'desconto'],
  liquido: ['valor liquido', 'liquido', 'valor liquido da venda'],
  bandeira: ['bandeira'],
  situacao: ['situacao', 'status', 'status da venda'],
};
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function numero(s: string) {
  const t = s.trim().replace(/\s|R\$/g, '');
  if (!t) return NaN;
  const n = t.includes(',') ? Number(t.replace(/\./g, '').replace(',', '.')) : Number(t);
  return Number.isFinite(n) ? n : NaN;
}
function data(s: string) {
  const t = s.trim().slice(0, 10);
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(t)) return `${t.slice(6)}-${t.slice(3, 5)}-${t.slice(0, 2)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  if (/^\d{2}-\d{2}-\d{4}$/.test(t)) return `${t.slice(6)}-${t.slice(3, 5)}-${t.slice(0, 2)}`;
  return null;
}
function dividir(l: string, sep: string) {
  const out: string[] = []; let cur = '', q = false;
  for (const ch of l) {
    if (ch === '"') q = !q;
    else if (ch === sep && !q) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

export type LinhaVenda = { data: string; nsu: string | null; autorizacao: string | null; modalidade: 'debito' | 'credito' | 'parcelado' | null;
                          parcelas: number; bruto: number; taxa: number | null; bandeira: string | null };

/** Lê o relatório: devolve as vendas, quantas linhas ficaram de fora e por quê. */
export function lerRelatorio(txt: string) {
  const linhas = txt.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  // cabeçalho: a primeira linha (até a 20ª) com coluna de data e de valor
  let cab = -1, sep = ';', mapa: Partial<Record<Coluna, number>> = {};
  for (let i = 0; i < Math.min(linhas.length, 20) && cab < 0; i++) {
    const s = linhas[i].includes(';') ? ';' : linhas[i].includes('\t') ? '\t' : ',';
    const cols = dividir(linhas[i], s).map(norm);
    const m: Partial<Record<Coluna, number>> = {};
    for (const c of Object.keys(SINONIMOS) as Coluna[]) {
      // nome exato primeiro; depois "começa com" (ex.: "valor bruto (r$)"), na ordem de preferência dos sinônimos
      const livre = (j: number) => !Object.values(m).includes(j);
      let k = -1;
      for (const y of SINONIMOS[c]) { k = cols.findIndex((x, j) => x === y && livre(j)); if (k >= 0) break; }
      if (k < 0) for (const y of SINONIMOS[c]) { k = cols.findIndex((x, j) => y.length > 3 && x.startsWith(`${y} `) && livre(j)); if (k >= 0) break; }
      if (k >= 0) m[c] = k;
    }
    if (m.data !== undefined && m.bruto !== undefined) { cab = i; sep = s; mapa = m; }
  }
  if (cab < 0) throw new AppError(422, 'CABECALHO_NAO_RECONHECIDO', 'Não achei o cabeçalho com as colunas de data e de valor da venda. Exporte o relatório de vendas em CSV com cabeçalho');
  const vendas: LinhaVenda[] = [];
  const ignoradas: Record<string, number> = {};
  const fora = (m: string) => { ignoradas[m] = (ignoradas[m] ?? 0) + 1; };
  for (const l of linhas.slice(cab + 1)) {
    const c = dividir(l, sep);
    const v = (k: Coluna) => (mapa[k] !== undefined ? (c[mapa[k]!] ?? '').trim() : '');
    const d = data(v('data'));
    if (!d) { fora('sem data (total, rodapé)'); continue; }
    const sit = norm(v('situacao'));
    if (/cancel|estorn|negad|recusad|desfeit|chargeback/.test(sit)) { fora('cancelada ou negada'); continue; }
    const prod = norm(v('modalidade'));
    if (/pix|voucher|boleto|link/.test(prod)) { fora('Pix, voucher ou outro meio'); continue; }
    const bruto = numero(v('bruto'));
    if (!Number.isFinite(bruto) || bruto <= 0) { fora('valor inválido'); continue; }
    const pTxt = v('parcelas'); const pNum = Number(pTxt.replace(/\D/g, '')) || 1;
    const parcelas = Math.min(Math.max(pNum, 1), 24);
    const modalidade = /debit/.test(prod) ? 'debito' : /parcel/.test(prod) || parcelas > 1 ? 'parcelado' : /credit|vista/.test(prod) ? 'credito' : null;
    let taxa: number | null = null;
    const tTxt = v('taxa');
    if (tTxt) {
      const n = numero(tTxt.replace('%', ''));
      if (Number.isFinite(n)) taxa = tTxt.includes('%') ? r2((bruto * n) / 100) : r2(Math.abs(n));
    } else if (v('liquido')) {
      const liq = numero(v('liquido'));
      if (Number.isFinite(liq)) taxa = r2(bruto - liq);
    }
    const cod = (k: Coluna) => (v(k).replace(/[^A-Za-z0-9]/g, '').slice(0, 40) || null);
    vendas.push({ data: d, nsu: cod('nsu'), autorizacao: cod('autorizacao'), modalidade: modalidade as LinhaVenda['modalidade'],
                  parcelas: modalidade === 'parcelado' ? Math.max(parcelas, 2) : 1, bruto: r2(bruto), taxa: taxa !== null && taxa >= 0 ? taxa : null,
                  bandeira: v('bandeira').slice(0, 40) || null });
  }
  if (!vendas.length) throw new AppError(422, 'SEM_VENDAS', 'Nenhuma venda aproveitável no arquivo');
  return { vendas, ignoradas, colunas: Object.keys(mapa) };
}

// ---------------------------------------------------------------- importação e conferência

async function maquininha(db: Db, id: string) {
  const { rows: [m] } = await db.query(`SELECT * FROM card_acquirers WHERE id = $1`, [id]);
  if (!m) throw notFound('Maquininha');
  return m;
}
const somaDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const codigo = (s: string | null) => (s ? s.replace(/^0+/, '').toUpperCase() : null);

export async function importar(db: Db, ctx: Ctx, b: z.infer<typeof importarSchema>) {
  const m = await maquininha(db, b.maquininha_id);
  const hashArq = sha(b.conteudo);
  if ((await db.query(`SELECT 1 FROM card_sale_imports WHERE acquirer_id = $1 AND file_sha256 = $2`, [m.id, hashArq])).rowCount)
    throw new AppError(409, 'ARQUIVO_JA_IMPORTADO', 'Esse arquivo já foi importado para essa maquininha');
  const { vendas, ignoradas, colunas } = lerRelatorio(b.conteudo);
  const vistos = new Map<string, number>();
  const comChave = vendas.map((v) => {
    const base = `${v.data}|${v.nsu ?? ''}|${v.autorizacao ?? ''}|${v.bruto.toFixed(2)}|${v.parcelas}`;
    const n = (vistos.get(base) ?? 0) + 1; vistos.set(base, n);
    return { ...v, chave: sha(`${base}|${n}`, 40) };
  });
  const datas = vendas.map((v) => v.data).sort();
  const { rows: [imp] } = await db.query(
    `INSERT INTO card_sale_imports (tenant_id, acquirer_id, file_name, file_sha256, period_from, period_to, lines_read, lines_new, lines_ignored, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9) RETURNING id`,
    [ctx.tenantId, m.id, b.nome_arquivo, hashArq, datas[0], datas[datas.length - 1], vendas.length,
     Object.values(ignoradas).reduce((s, n) => s + n, 0), ator(ctx)]);
  const { rowCount: novas } = await db.query(
    `INSERT INTO card_sale_lines (tenant_id, import_id, acquirer_id, line_key, sale_date, nsu, auth_code, modality, installments, gross, fee, brand)
     SELECT $1, $2, $3, x.chave, x.data, x.nsu, x.autorizacao, x.modalidade, x.parcelas, x.bruto, x.taxa, x.bandeira
       FROM jsonb_to_recordset($4::jsonb) AS x(chave text, data date, nsu text, autorizacao text, modalidade text, parcelas int, bruto numeric, taxa numeric, bandeira text)
     ON CONFLICT (tenant_id, acquirer_id, line_key) DO NOTHING`,
    [ctx.tenantId, imp.id, m.id, JSON.stringify(comChave)]);
  await db.query(`UPDATE card_sale_imports SET lines_new = $2 WHERE id = $1`, [imp.id, novas]);
  const conf = await conferir(db, m.id, datas[0], datas[datas.length - 1]);
  await audit(db, ctx, { entity: 'card_sale_import', entityId: imp.id, action: 'importacao',
                         diff: { maquininha: m.name, arquivo: b.nome_arquivo, lidas: vendas.length, novas, ignoradas, colunas } });
  return { id: imp.id, maquininha: m.name, periodo: { de: datas[0], ate: datas[datas.length - 1] }, lidas: vendas.length, novas,
           ja_importadas: vendas.length - (novas ?? 0), ignoradas, colunas_reconhecidas: colunas, conferencia: conf };
}

/** Confere as linhas ainda não conferidas nem resolvidas de uma maquininha no período. */
async function conferir(db: Db, acquirerId: string, de: string, ate: string) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('vendas_adquirente:' || $1::text))`, [acquirerId]);
  const { rows: linhas } = await db.query(
    `UPDATE card_sale_lines SET status = 'pendente', financial_record_id = NULL, expected_fee = NULL, divergences = '{}'
      WHERE acquirer_id = $1 AND sale_date BETWEEN $2 AND $3 AND status <> 'conferida' AND resolved_at IS NULL
      RETURNING id, to_char(sale_date, 'YYYY-MM-DD') AS d, nsu, auth_code, modality, installments, gross::float AS gross, fee::float AS fee`,
    [acquirerId, de, ate]);
  if (!linhas.length) return { conferidas: 0, taxa_divergente: 0, divergentes: 0, so_na_maquininha: 0 };
  const { rows: vendas } = await db.query(
    `SELECT c.financial_record_id AS fr, to_char(min(c.sale_date), 'YYYY-MM-DD') AS d, max(c.authorization_code) AS cod, max(c.modality) AS modality,
            max(c.installments) AS installments, sum(c.gross)::float AS gross, sum(c.fee)::float AS fee
       FROM card_receivables c
      WHERE c.acquirer_id = $1 AND c.status <> 'cancelado' AND c.sale_date BETWEEN $2::date - 1 AND $3::date + 1
        AND NOT EXISTS (SELECT 1 FROM card_sale_lines l WHERE l.financial_record_id = c.financial_record_id)
      GROUP BY c.financial_record_id ORDER BY min(c.created_at)`, [acquirerId, de, ate]);
  const livres = new Map<string, any>(vendas.map((v: any) => [v.fr, v]));
  const perto = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) <= 864e5;
  const cont = { conferidas: 0, taxa_divergente: 0, divergentes: 0, so_na_maquininha: 0 };
  // primeiro as linhas com código (casam pelo NSU/autorização), depois as demais
  const ordem = [...linhas].sort((a: any, b: any) => Number(!(a.nsu || a.auth_code)) - Number(!(b.nsu || b.auth_code)));
  for (const l of ordem as any[]) {
    const cods = [codigo(l.nsu), codigo(l.auth_code)].filter(Boolean);
    const lista = [...livres.values()];
    let v = cods.length ? lista.find((x) => x.cod && cods.includes(codigo(x.cod)) && perto(x.d, l.d)) : undefined;
    v ??= lista.find((x) => perto(x.d, l.d) && Math.abs(x.gross - l.gross) < 0.005 && x.installments === l.installments && (!l.modality || x.modality === l.modality));
    v ??= lista.find((x) => x.d === l.d && Math.abs(x.gross - l.gross) < 0.005);
    if (!v) {
      await db.query(`UPDATE card_sale_lines SET status = 'so_na_maquininha' WHERE id = $1`, [l.id]);
      cont.so_na_maquininha++; continue;
    }
    livres.delete(v.fr);
    const div: string[] = [];
    if (Math.abs(v.gross - l.gross) >= 0.005) div.push('valor');
    if (l.modality && v.modality !== l.modality) div.push('modalidade');
    if (v.installments !== l.installments) div.push('parcelas');
    const taxaDif = l.fee !== null && Math.abs(l.fee - v.fee) >= 0.01;
    const status = div.length ? 'divergente' : taxaDif ? 'taxa_divergente' : 'conferida';
    if (taxaDif) div.push('taxa');
    await db.query(`UPDATE card_sale_lines SET status = $2, financial_record_id = $3, expected_fee = $4, divergences = $5 WHERE id = $1`,
                   [l.id, status, v.fr, r2(v.fee), div]);
    cont[status === 'conferida' ? 'conferidas' : status === 'divergente' ? 'divergentes' : 'taxa_divergente']++;
  }
  return cont;
}

export async function reconferir(db: Db, ctx: Ctx, b: z.infer<typeof periodoSchema>) {
  const m = await maquininha(db, b.maquininha_id);
  const r = await conferir(db, m.id, b.de, b.ate);
  await audit(db, ctx, { entity: 'card_acquirer', entityId: m.id, action: 'conferencia_vendas', diff: { de: b.de, ate: b.ate, ...r } });
  return relatorio(db, ctx, b);
}

/** Relatório da conferência: resumo, linhas da maquininha e vendas só no sistema. */
export async function relatorio(db: Db, ctx: Ctx, b: z.infer<typeof periodoSchema>) {
  const m = await maquininha(db, b.maquininha_id);
  const { rows: ls } = await db.query(
    `SELECT l.*, to_char(l.sale_date, 'YYYY-MM-DD') AS d, i.file_name, a.protocol, p.name AS paciente
       FROM card_sale_lines l JOIN card_sale_imports i ON i.id = l.import_id
       LEFT JOIN financial_records f ON f.id = l.financial_record_id LEFT JOIN appointments a ON a.id = f.appointment_id LEFT JOIN patients p ON p.id = f.patient_id
      WHERE l.acquirer_id = $1 AND l.sale_date BETWEEN $2 AND $3 ORDER BY l.sale_date, l.created_at`, [m.id, b.de, b.ate]);
  // vendas do sistema sem linha na maquininha, só nos dias cobertos por algum relatório importado
  const { rows: cobertos } = await db.query(
    `SELECT DISTINCT d::date AS d FROM card_sale_imports i, generate_series(greatest(i.period_from, $2::date), least(i.period_to, $3::date), interval '1 day') d
      WHERE i.acquirer_id = $1 AND i.period_to >= $2 AND i.period_from <= $3`, [m.id, b.de, b.ate]);
  const { rows: soSistema } = await db.query(
    `SELECT c.financial_record_id AS fr, to_char(min(c.sale_date), 'YYYY-MM-DD') AS d, max(c.authorization_code) AS cod, max(c.modality) AS modality,
            max(c.installments) AS installments, sum(c.gross)::float AS gross, sum(c.fee)::float AS fee, a.protocol, p.name AS paciente
       FROM card_receivables c JOIN financial_records f ON f.id = c.financial_record_id LEFT JOIN appointments a ON a.id = f.appointment_id LEFT JOIN patients p ON p.id = f.patient_id
      WHERE c.acquirer_id = $1 AND c.status <> 'cancelado' AND c.sale_date = ANY($2::date[])
        AND NOT EXISTS (SELECT 1 FROM card_sale_lines l WHERE l.financial_record_id = c.financial_record_id)
      GROUP BY c.financial_record_id, a.protocol, p.name ORDER BY min(c.sale_date)`, [m.id, cobertos.map((c: any) => c.d)]);
  const linhas = ls.map((l: any) => ({
    id: l.id, data: l.d, nsu: l.nsu, autorizacao: l.auth_code, modalidade: l.modality, parcelas: l.installments, bandeira: l.brand,
    bruto: Number(l.gross), taxa_cobrada: l.fee === null ? null : Number(l.fee), taxa_contratada: l.expected_fee === null ? null : Number(l.expected_fee),
    diferenca_taxa: l.fee !== null && l.expected_fee !== null ? r2(Number(l.fee) - Number(l.expected_fee)) : null,
    situacao: l.status, divergencias: l.divergences, atendimento: l.protocol ?? null, paciente: l.paciente ?? null, arquivo: l.file_name,
    resolvida: l.resolved_at ? { em: l.resolved_at, por: l.resolved_by, observacao: l.resolution_note } : null,
  }));
  const pend = (s: string) => linhas.filter((x) => x.situacao === s && !x.resolvida).length;
  const taxaAMais = r2(linhas.reduce((s, x) => s + (x.diferenca_taxa && x.diferenca_taxa > 0 ? x.diferenca_taxa : 0), 0));
  return {
    maquininha: { id: m.id, nome: m.name }, periodo: { de: b.de, ate: b.ate }, dias_com_relatorio: cobertos.length,
    resumo: {
      vendas_maquininha: linhas.length, bruto_maquininha: r2(linhas.reduce((s, x) => s + x.bruto, 0)),
      conferidas: linhas.filter((x) => x.situacao === 'conferida').length, taxa_divergente: pend('taxa_divergente'), divergentes: pend('divergente'),
      so_na_maquininha: pend('so_na_maquininha'), so_no_sistema: soSistema.length, resolvidas: linhas.filter((x) => x.resolvida).length,
      taxa_cobrada: r2(linhas.reduce((s, x) => s + (x.taxa_cobrada ?? 0), 0)), taxa_a_mais: taxaAMais,
    },
    linhas,
    so_no_sistema: soSistema.map((v: any) => ({ registro_id: v.fr, data: v.d, autorizacao: v.cod, modalidade: v.modality, parcelas: v.installments,
                                               bruto: v.gross, taxa_contratada: r2(v.fee), atendimento: v.protocol, paciente: v.paciente })),
  };
}

export async function resolver(db: Db, ctx: Ctx, id: string, b: z.infer<typeof resolverSchema>) {
  const { rows: [l] } = await db.query(`SELECT * FROM card_sale_lines WHERE id = $1 FOR UPDATE`, [id]);
  if (!l) throw notFound('Linha da maquininha');
  if (l.status === 'conferida') throw new AppError(409, 'LINHA_CONFERIDA', 'A linha já está conferida');
  if (l.resolved_at) throw new AppError(409, 'LINHA_JA_RESOLVIDA', 'A linha já foi resolvida');
  await db.query(`UPDATE card_sale_lines SET resolved_at = now(), resolved_by = $2, resolution_note = $3 WHERE id = $1`, [id, ator(ctx), b.observacao]);
  await audit(db, ctx, { entity: 'card_sale_line', entityId: id, action: 'resolucao', reason: b.observacao, diff: { situacao: l.status, divergencias: l.divergences } });
  return { id, resolvida: true };
}

export async function listarImportacoes(db: Db, q: z.infer<typeof listaImportsSchema>) {
  const { rows } = await db.query(
    `SELECT i.*, m.name AS maquininha, to_char(i.period_from, 'YYYY-MM-DD') AS de, to_char(i.period_to, 'YYYY-MM-DD') AS ate
       FROM card_sale_imports i JOIN card_acquirers m ON m.id = i.acquirer_id
      WHERE ($1::uuid IS NULL OR i.acquirer_id = $1) ORDER BY i.created_at DESC LIMIT 100`, [q.maquininha_id ?? null]);
  return { importacoes: rows.map((i: any) => ({ id: i.id, maquininha: i.maquininha, arquivo: i.file_name, de: i.de, ate: i.ate, lidas: i.lines_read,
                                               novas: i.lines_new, ignoradas: i.lines_ignored, por: i.created_by, em: i.created_at })) };
}

export async function desfazerImportacao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof desfazerSchema>) {
  const { rows: [i] } = await db.query(`SELECT * FROM card_sale_imports WHERE id = $1 FOR UPDATE`, [id]);
  if (!i) throw notFound('Importação');
  const { rows: [n] } = await db.query(`SELECT count(*)::int AS n FROM card_sale_lines WHERE import_id = $1`, [id]);
  await db.query(`DELETE FROM card_sale_imports WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'card_sale_import', entityId: id, action: 'desfeita', reason: b.motivo, diff: { arquivo: i.file_name, linhas_apagadas: n.n } });
  return { id, linhas_apagadas: n.n };
}
