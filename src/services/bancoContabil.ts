/**
 * Banco × contabilidade (ADR-078): o saldo do extrato (todas as contas bancárias) contra o saldo da conta contábil de
 * integração "bancos", numa competência, com a lista do que explica a diferença do mês.
 * Cada lançamento do extrato no mês procura a contrapartida contábil:
 *  - conta paga → lançamento de pagamento (contas_pagar_pagamento) do título;
 *  - repasse de convênio → recebimentos (convenio) dos demonstrativos do crédito + a retenção na fonte do crédito;
 *  - crédito de cartão → o lançamento da liquidação (cartao) do próprio crédito (ADR-082);
 *  - particular, ajuste (tarifa, rendimento…), não conciliado e saldo de abertura → lançamento manual em Bancos de mesmo
 *    valor no mês (de preferência na mesma data).
 * O que a contrapartida lançou em Bancos dentro do mês abate o valor do extrato; o resto é item da lista, com o motivo.
 * Os lançamentos contábeis em Bancos no mês que não serviram de contrapartida também viram itens (com sinal trocado).
 * A soma dos itens é exatamente a diferença de movimento do mês; a diferença final = a do início + a do mês.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { REF_RETENCAO } from './contabilidade.js';

const r2 = (v: number) => Math.round(v * 100) / 100;
const fimDoMes = (c: string) => { const [a, m] = c.split('-').map(Number); return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10); };
const br = (d: string) => d.split('-').reverse().join('/');
const brl = (v: number) => `R$ ${v.toFixed(2).replace('.', ',')}`;

export const bancoContabilSchema = z.object({ competencia: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use AAAA-MM') });

export const TIPOS: Record<string, string> = {
  nao_conciliado: 'Extrato não conciliado',
  ajuste_sem_lancamento: 'Ajuste do extrato sem lançamento contábil',
  particular_no_banco: 'Particular recebido no banco',
  abertura_sem_lancamento: 'Saldo de abertura sem lançamento contábil',
  nao_integrado: 'Ainda não integrado à contabilidade',
  outra_data: 'Na contabilidade em outro mês',
  pago_em_dinheiro: 'Contabilizado em Caixa',
  valor_diferente: 'Valor diferente na contabilidade',
  manual_sem_extrato: 'Lançamento manual em Bancos sem extrato',
  sem_extrato_no_mes: 'Lançamento contábil sem extrato no mês',
};

type Item = { tipo: string; tipo_nome: string; data: string; descricao: string; conta: string | null; valor: number; extrato: number | null; contabil: number | null };
type Lanc = { chave: string; origem: string; ref: string | null; codigo: string; data: string; historico: string; efeito: number; usado?: boolean };

export async function bancoContabil(db: Db, _ctx: Ctx, q: z.infer<typeof bancoContabilSchema>) {
  const ini = `${q.competencia}-01`, fim = fimDoMes(q.competencia);
  const { rows: [conta] } = await db.query(`SELECT id, code, name FROM accounting_accounts WHERE integration_key = 'bancos'`);
  if (!conta) throw new AppError(422, 'SEM_CONTA_BANCOS', 'Ligue a conta contábil de Bancos na integração (Contabilidade › Plano de contas)');

  // extrato: saldo por conta bancária no início e no fim da competência
  const { rows: contas } = await db.query(
    `SELECT a.id, a.nickname AS apelido, a.opening_balance::float AS abertura, to_char(a.opening_date, 'YYYY-MM-DD') AS abertura_em,
            coalesce((SELECT sum(l.amount) FROM bank_statement_lines l WHERE l.account_id = a.id AND l.posted_on < $1), 0)::float AS antes,
            coalesce((SELECT sum(l.amount) FILTER (WHERE l.amount > 0) FROM bank_statement_lines l WHERE l.account_id = a.id AND l.posted_on BETWEEN $1 AND $2), 0)::float AS entradas,
            coalesce((SELECT -sum(l.amount) FILTER (WHERE l.amount < 0) FROM bank_statement_lines l WHERE l.account_id = a.id AND l.posted_on BETWEEN $1 AND $2), 0)::float AS saidas,
            to_char((SELECT max(l.posted_on) FROM bank_statement_lines l WHERE l.account_id = a.id), 'YYYY-MM-DD') AS extrato_ate
       FROM bank_accounts a WHERE a.opening_date <= $2 ORDER BY a.nickname`, [ini, fim]);
  const porConta = contas.map((c: any) => {
    const abreAntes = c.abertura_em < ini;
    const inicial = r2((abreAntes ? c.abertura : 0) + c.antes);
    const final = r2(inicial + (abreAntes ? 0 : c.abertura) + c.entradas - c.saidas);
    return { id: c.id, apelido: c.apelido, saldo_inicial: inicial, entradas: r2(c.entradas + (!abreAntes && c.abertura > 0 ? c.abertura : 0)),
             saidas: r2(c.saidas + (!abreAntes && c.abertura < 0 ? -c.abertura : 0)), saldo_final: final, extrato_ate: c.extrato_ate,
             abertura_no_mes: abreAntes ? null : { data: c.abertura_em, valor: c.abertura } };
  });
  const ext = { saldo_inicial: r2(porConta.reduce((s, c) => s + c.saldo_inicial, 0)), entradas: r2(porConta.reduce((s, c) => s + c.entradas, 0)),
                saidas: r2(porConta.reduce((s, c) => s + c.saidas, 0)), saldo_final: r2(porConta.reduce((s, c) => s + c.saldo_final, 0)) };

  // contábil: saldo de Bancos (devedora) no início e no fim
  const { rows: [ct] } = await db.query(
    `SELECT coalesce(sum(l.debit - l.credit) FILTER (WHERE e.entry_date < $2), 0)::float AS inicial,
            coalesce(sum(l.debit) FILTER (WHERE e.entry_date BETWEEN $2 AND $3), 0)::float AS d, coalesce(sum(l.credit) FILTER (WHERE e.entry_date BETWEEN $2 AND $3), 0)::float AS c
       FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id WHERE l.account_id = $1 AND e.entry_date <= $3`, [conta.id, ini, fim]);
  const ctb = { saldo_inicial: r2(ct.inicial), debitos: r2(ct.d), creditos: r2(ct.c), saldo_final: r2(ct.inicial + ct.d - ct.c) };

  // lançamentos contábeis em Bancos no mês, pela origem do fato (o estorno conta como o original)
  const { rows: lr } = await db.query(
    `SELECT e.code, to_char(e.entry_date, 'YYYY-MM-DD') AS data, e.history, coalesce(o.origin, e.origin) AS origem, coalesce(o.source_ref, e.source_ref) AS ref,
            coalesce(o.id, e.id) AS fato_id, (l.debit - l.credit)::float AS efeito
       FROM accounting_entry_lines l JOIN accounting_entries e ON e.id = l.entry_id LEFT JOIN accounting_entries o ON o.id = e.reversal_of
      WHERE l.account_id = $1 AND e.entry_date BETWEEN $2 AND $3 ORDER BY e.entry_date, e.code`, [conta.id, ini, fim]);
  const lancs: Lanc[] = lr.map((x: any) => ({ chave: x.origem === 'manual' || !x.ref ? `${x.origem}:${x.fato_id}` : `${x.origem}:${x.ref}`, origem: x.origem, ref: x.ref,
                                               codigo: x.code, data: x.data, historico: x.history, efeito: x.efeito }));
  const doFato = (chaves: string[]) => {
    const ls = lancs.filter((l) => !l.usado && chaves.includes(l.chave));
    ls.forEach((l) => { l.usado = true; });
    return r2(ls.reduce((s, l) => s + l.efeito, 0));
  };
  // lançamento manual de mesmo valor no mês, de preferência na mesma data
  const manual = (valor: number, data: string) => {
    const cands = lancs.filter((l) => !l.usado && l.origem === 'manual' && Math.abs(l.efeito - valor) < 0.005);
    const m = cands.find((l) => l.data === data) ?? cands[0];
    if (m) m.usado = true;
    return m;
  };

  // extrato do mês com a contrapartida esperada
  const { rows: linhas } = await db.query(
    `SELECT l.id, to_char(l.posted_on, 'YYYY-MM-DD') AS data, l.amount::float AS valor, l.description, l.match_kind, l.adjustment_category, a.nickname AS conta,
            l.payable_id, p.payment_method, to_char(p.paid_on, 'YYYY-MM-DD') AS pago_em, ${REF_RETENCAO} AS ref_retencao,
            (l.withheld_ir + l.withheld_pcc + l.withheld_iss + l.withheld_other)::float AS retido,
            coalesce((SELECT array_agg(x.insurer_payment_id::text) FROM bank_line_insurer_payments x WHERE x.line_id = l.id), '{}') AS repasses,
            (SELECT to_char(min(ip.credit_date), 'YYYY-MM-DD') FROM bank_line_insurer_payments x JOIN insurer_payments ip ON ip.id = x.insurer_payment_id WHERE x.line_id = l.id) AS credito_em
       FROM bank_statement_lines l JOIN bank_accounts a ON a.id = l.account_id LEFT JOIN payables p ON p.id = l.payable_id
      WHERE l.posted_on BETWEEN $1 AND $2 ORDER BY l.posted_on, l.amount DESC`, [ini, fim]);
  // onde está, fora do mês, a contrapartida de cada linha (para dizer "em outro mês" ou "não integrado")
  const chavesDe = (l: any): string[] => l.match_kind === 'conta_pagar' ? [`contas_pagar_pagamento:${l.payable_id}`]
    : l.match_kind === 'repasse_convenio' ? [...l.repasses.map((r: string) => `convenio:${r}`), ...(l.retido > 0 ? [`retencao_convenio:${l.ref_retencao}`] : [])]
    : l.match_kind === 'cartao' ? [`cartao:${l.ref_retencao}`] : [];
  const todasChaves = linhas.flatMap(chavesDe);
  const { rows: fora } = todasChaves.length ? await db.query(
    `SELECT e.origin || ':' || e.source_ref AS chave, to_char(e.entry_date, 'YYYY-MM-DD') AS data FROM accounting_entries e
      WHERE e.status = 'lancado' AND e.origin <> 'estorno' AND e.origin || ':' || e.source_ref = ANY($1::text[])`, [todasChaves]) : { rows: [] as any[] };
  const lancadoEm = new Map(fora.map((f: any) => [f.chave, f.data]));

  const itens: Item[] = [];
  const item = (tipo: string, data: string, descricao: string, conta: string | null, valor: number, extrato: number | null, contabil: number | null) => {
    if (Math.abs(valor) >= 0.005) itens.push({ tipo, tipo_nome: TIPOS[tipo], data, descricao, conta, valor: r2(valor), extrato, contabil });
  };
  for (const c of porConta) {
    if (!c.abertura_no_mes || Math.abs(c.abertura_no_mes.valor) < 0.005) continue;
    if (!manual(c.abertura_no_mes.valor, c.abertura_no_mes.data))
      item('abertura_sem_lancamento', c.abertura_no_mes.data, `Saldo de abertura da conta ${c.apelido}: lance a implantação do saldo no diário`, c.apelido, c.abertura_no_mes.valor, c.abertura_no_mes.valor, null);
  }
  for (const l of linhas) {
    const chaves = chavesDe(l);
    if (!chaves.length) {
      if (manual(l.valor, l.data)) continue;
      const [tipo, desc] = l.match_kind === 'ajuste' ? ['ajuste_sem_lancamento', `${l.description} (${l.adjustment_category}): lance no diário`]
        : l.match_kind === 'particular' ? ['particular_no_banco', `${l.description}: a integração lança o particular em Caixa; transfira para Bancos no diário`]
        : ['nao_conciliado', `${l.description}: concilie na aba Banco`];
      item(tipo, l.data, desc, l.conta, l.valor, l.valor, null);
      continue;
    }
    const noMes = doFato(chaves);
    const resto = r2(l.valor - noMes);
    if (Math.abs(resto) < 0.005) continue;
    const datas = chaves.map((k) => lancadoEm.get(k)).filter(Boolean) as string[];
    const outra = datas.find((d) => d < ini || d > fim);
    if (l.match_kind === 'conta_pagar' && l.payment_method === 'dinheiro')
      item('pago_em_dinheiro', l.data, `${l.description}: o título foi baixado como pago em dinheiro, e a integração creditou Caixa`, l.conta, resto, l.valor, noMes || null);
    else if (outra)
      item('outra_data', l.data, `${l.description}: lançado na contabilidade em ${br(outra)} (${l.match_kind === 'conta_pagar' ? `pagamento em ${br(l.pago_em)}` : l.match_kind === 'cartao' ? `crédito em ${br(l.data)}` : `crédito do demonstrativo em ${br(l.credito_em)}`})`,
           l.conta, resto, l.valor, noMes || null);
    else if (datas.length < chaves.length && !noMes)
      item('nao_integrado', l.data, `${l.description}: integre o operacional da competência ${l.match_kind === 'conta_pagar' ? (l.pago_em ?? '').slice(0, 7) : l.match_kind === 'cartao' ? l.data.slice(0, 7) : (l.credito_em ?? '').slice(0, 7)}`,
           l.conta, resto, l.valor, null);
    else
      item('valor_diferente', l.data, `${l.description}: extrato ${brl(l.valor)}, contabilidade ${brl(noMes)}${datas.length < chaves.length ? ' (parte ainda não integrada)' : ''}`,
           l.conta, resto, l.valor, noMes);
  }
  // o que a contabilidade lançou em Bancos no mês e o extrato do mês não tem
  // agrupados pelo fato: lançamento estornado e o estorno dele no mesmo mês se anulam e não aparecem
  const sobras = new Map<string, Lanc[]>();
  for (const l of lancs.filter((x) => !x.usado)) sobras.set(l.chave, [...(sobras.get(l.chave) ?? []), l]);
  for (const ls of sobras.values()) {
    const efeito = r2(ls.reduce((s, l) => s + l.efeito, 0)), l = ls[0];
    const manualL = l.origem === 'manual';
    item(manualL ? 'manual_sem_extrato' : 'sem_extrato_no_mes', l.data, `${ls.map((x) => x.codigo).join(', ')} · ${l.historico}${
      manualL ? '' : ': sem o lançamento correspondente no extrato do mês (importe o extrato ou concilie)'}`, null, -efeito, null, efeito);
  }
  itens.sort((a, b) => a.data.localeCompare(b.data) || a.tipo.localeCompare(b.tipo));
  const difIni = r2(ext.saldo_inicial - ctb.saldo_inicial), difFim = r2(ext.saldo_final - ctb.saldo_final);
  const porTipo = Object.entries(itens.reduce((m: Record<string, { quantidade: number; valor: number }>, i) => {
    const t = (m[i.tipo] ??= { quantidade: 0, valor: 0 }); t.quantidade++; t.valor = r2(t.valor + i.valor); return m; }, {}))
    .map(([tipo, v]) => ({ tipo, tipo_nome: TIPOS[tipo], ...v }));
  return {
    competencia: q.competencia, conta_contabil: { id: conta.id, codigo: conta.code, nome: conta.name },
    extrato: { ...ext, contas: porConta.map(({ abertura_no_mes, ...c }) => c) }, contabil: ctb,
    diferenca: { inicial: difIni, do_mes: r2(difFim - difIni), final: difFim },
    conferido: Math.abs(difFim) < 0.005,
    itens, por_tipo: porTipo, explicado: r2(itens.reduce((s, i) => s + i.valor, 0)),
  };
}
