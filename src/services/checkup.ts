/**
 * Check-up: pacotes de exames e consultas em um só fluxo (ADR-049).
 *  - pacote (admin): procedimentos de consulta e exame, exatamente uma consulta como devolutiva (o médico entrega os
 *    resultados), preço fechado e validade em dias; o desconto aparece contra a soma dos preços particulares;
 *  - pedido CHK-AAAA-NNNNNN (recepção): paciente, pacote e empresa contratante (opcional); preço e validade copiados;
 *    o preço é rateado pelos itens na proporção do preço particular de cada procedimento;
 *  - vínculo de cada item a um agendamento feito pela agenda normal: mesmo paciente e procedimento, ativo, até a validade;
 *    a devolutiva só depois de todos os exames vinculados e depois do último deles; se o título do agendamento é
 *    particular em aberto, o valor previsto passa a ser a parte do pacote (sem cobrar o avulso);
 *    agendamento reagendado é seguido até o novo; cancelado ou falta volta o item para pendente;
 *  - dispensa de item (admin, com motivo; nunca a devolutiva); conclusão quando tudo foi realizado ou dispensado;
 *    cancelamento (admin, com motivo);
 *  - painel: pedidos abertos por etapa, vencendo em 7 dias, vencidos, concluídos no mês, dias até a devolutiva, por pacote.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : String(d).slice(0, 10));
const r2 = (v: number) => Math.round(v * 100) / 100;
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const somaDias = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const diasEntre = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const reais = z.number().finite().positive().max(1e7).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'no máximo 2 casas decimais');
const ATIVOS = ['agendado', 'confirmado', 'em_atendimento', 'realizado'];

export const pacoteSchema = z.object({
  codigo: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9\-]{1,19}$/, 'use letras, números ou hífen (2 a 20)'),
  nome: texto(5, 120), descricao: texto(5, 1000).optional(), preco: reais, validade_dias: z.number().int().min(1).max(180).default(30),
  procedimentos: z.array(z.string().trim().min(2)).min(2).max(30), devolutiva: z.string().trim().min(2),
}).refine((b) => new Set(b.procedimentos).size === b.procedimentos.length, { message: 'procedimento repetido', path: ['procedimentos'] })
  .refine((b) => b.procedimentos.includes(b.devolutiva), { message: 'a devolutiva deve estar entre os procedimentos', path: ['devolutiva'] });
export const pacoteAjusteSchema = z.object({ preco: reais.optional(), validade_dias: z.number().int().min(1).max(180).optional(), ativo: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, 'nada para alterar');
export const pedidoSchema = z.object({ paciente_id: z.string().uuid(), pacote_id: z.string().uuid(), empresa: texto(2, 160).optional() });
export const vinculoSchema = z.object({ agendamento_id: z.string().uuid() });
export const motivoSchema = z.object({ motivo: texto(10, 1000) });
export const listaSchema = z.object({ situacao: z.enum(['aberto', 'concluido', 'cancelado', 'todos']).default('aberto') });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

/** Rateio do preço do pacote na proporção dos preços particulares (o último item absorve o arredondamento). */
export function ratear(preco: number, bases: number[]) {
  const total = bases.reduce((s, v) => s + v, 0);
  const partes = bases.map((b) => r2(total > 0 ? (preco * b) / total : preco / bases.length));
  partes[partes.length - 1] = r2(preco - partes.slice(0, -1).reduce((s, v) => s + v, 0));
  return partes;
}

// ------------------------------------------------------------------ pacotes
export async function listarPacotes(db: Db) {
  const { rows: ps } = await db.query(`SELECT * FROM checkup_packages ORDER BY active DESC, name`);
  const { rows: is } = await db.query(
    `SELECT i.*, p.code AS proc_code, p.name AS proc_name, p.appointment_type, p.price_particular FROM checkup_package_items i
       JOIN procedures p ON p.id = i.procedure_id ORDER BY i.seq`);
  return { pacotes: ps.map((p: any) => {
    const itens = is.filter((i: any) => i.package_id === p.id).map((i: any) => ({ procedimento: { id: i.procedure_id, codigo: i.proc_code, nome: i.proc_name, tipo: i.appointment_type },
      devolutiva: i.is_feedback, preco_avulso: Number(i.price_particular) }));
    const avulso = r2(itens.reduce((s: number, i: any) => s + i.preco_avulso, 0));
    return { id: p.id, codigo: p.code, nome: p.name, descricao: p.description, preco: Number(p.price), validade_dias: p.validity_days, ativo: p.active,
             preco_avulso: avulso, desconto_pct: avulso > 0 ? Math.round(((avulso - Number(p.price)) / avulso) * 1000) / 10 : null, itens };
  }) };
}

export async function criarPacote(db: Db, ctx: Ctx, b: z.infer<typeof pacoteSchema>) {
  const { rows: procs } = await db.query(`SELECT id, code, name, appointment_type, active FROM procedures WHERE code = ANY($1)`, [b.procedimentos]);
  const falta = b.procedimentos.filter((c) => !procs.some((p: any) => p.code === c));
  if (falta.length) throw new AppError(422, 'PROCEDIMENTO_INVALIDO', `Procedimento não encontrado: ${falta.join(', ')}`);
  const errado = procs.filter((p: any) => !['consulta', 'exame'].includes(p.appointment_type) || !p.active);
  if (errado.length) throw new AppError(422, 'PROCEDIMENTO_INVALIDO', `Check-up tem só consultas e exames ativos: ${errado.map((p: any) => p.code).join(', ')}`);
  const dev = procs.find((p: any) => p.code === b.devolutiva);
  if (dev.appointment_type !== 'consulta') throw new AppError(422, 'DEVOLUTIVA_NAO_CONSULTA', 'A devolutiva deve ser uma consulta');
  if (!procs.some((p: any) => p.appointment_type === 'exame')) throw new AppError(422, 'SEM_EXAME', 'O pacote precisa de ao menos um exame');
  const { rows: [p] } = await db.query(
    `INSERT INTO checkup_packages (tenant_id, code, name, description, price, validity_days, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, code) DO NOTHING RETURNING id`,
    [ctx.tenantId, b.codigo, b.nome, b.descricao ?? null, b.preco, b.validade_dias, ator(ctx)]);
  if (!p) throw new AppError(409, 'CODIGO_EM_USO', `Já existe pacote ${b.codigo}`);
  for (const [n, c] of b.procedimentos.entries()) {
    const pr = procs.find((x: any) => x.code === c);
    await db.query(`INSERT INTO checkup_package_items (tenant_id, package_id, seq, procedure_id, is_feedback) VALUES ($1,$2,$3,$4,$5)`,
      [ctx.tenantId, p.id, n + 1, pr.id, c === b.devolutiva]);
  }
  await audit(db, ctx, { entity: 'checkup_package', entityId: p.id, action: 'inclusao', diff: b });
  return (await listarPacotes(db)).pacotes.find((x) => x.id === p.id);
}

export async function ajustarPacote(db: Db, ctx: Ctx, id: string, b: z.infer<typeof pacoteAjusteSchema>) {
  const { rows: [p] } = await db.query(`SELECT * FROM checkup_packages WHERE id = $1 FOR UPDATE`, [id]);
  if (!p) throw notFound('Pacote');
  await db.query(`UPDATE checkup_packages SET price = coalesce($2, price), validity_days = coalesce($3, validity_days), active = coalesce($4, active) WHERE id = $1`,
    [id, b.preco ?? null, b.validade_dias ?? null, b.ativo ?? null]);
  await audit(db, ctx, { entity: 'checkup_package', entityId: id, action: 'alteracao', diff: { de: { preco: Number(p.price), validade_dias: p.validity_days, ativo: p.active }, para: b } });
  return (await listarPacotes(db)).pacotes.find((x) => x.id === id);
}

// ------------------------------------------------------------------ pedidos
/** Segue o agendamento reagendado até o atual (no máximo 10 saltos). */
/**
 * Agendamento atual de cada item, seguindo a cadeia de reagendamentos (até 10), com o financeiro, numa consulta só.
 * Devolve um mapa: agendamento original → linha do agendamento atual.
 */
async function agendamentosAtuais(db: Db, ids: string[]) {
  if (!ids.length) return new Map<string, any>();
  const { rows } = await db.query(
    `WITH RECURSIVE c(origem, id, status, nivel) AS (
       SELECT a.id, a.id, a.status::text, 0 FROM appointments a WHERE a.id = ANY($1::uuid[])
       UNION ALL
       SELECT c.origem, n.id, n.status::text, c.nivel + 1 FROM c
         CROSS JOIN LATERAL (SELECT x.id, x.status FROM appointments x WHERE x.rescheduled_from = c.id ORDER BY x.created_at DESC LIMIT 1) n
        WHERE c.status = 'reagendado' AND c.nivel < 10)
     SELECT DISTINCT ON (c.origem) c.origem, a.id, a.protocol, a.status, a.start_at, a.end_at, f.status AS fin_status, f.amount_expected
       FROM c JOIN appointments a ON a.id = c.id LEFT JOIN financial_records f ON f.appointment_id = a.id
      ORDER BY c.origem, c.nivel DESC`, [ids]);
  return new Map(rows.map((r: any) => [r.origem, r]));
}

async function itensDoPedido(db: Db, orderId: string) { return (await itensDosPedidos(db, [orderId])).get(orderId) ?? []; }

/** Itens de vários pedidos em 2 consultas: mapa pedido → itens. */
async function itensDosPedidos(db: Db, orderIds: string[]) {
  const porPedido = new Map<string, any[]>();
  if (!orderIds.length) return porPedido;
  const { rows } = await db.query(
    `SELECT i.*, p.code AS proc_code, p.name AS proc_name, p.appointment_type FROM checkup_order_items i JOIN procedures p ON p.id = i.procedure_id
      WHERE i.order_id = ANY($1::uuid[]) ORDER BY i.seq`, [orderIds]);
  const atuais = await agendamentosAtuais(db, rows.filter((i: any) => i.appointment_id).map((i: any) => i.appointment_id));
  for (const i of rows) {
    const out = porPedido.get(i.order_id) ?? []; porPedido.set(i.order_id, out);
    const ag: any = i.appointment_id ? atuais.get(i.appointment_id) ?? null : null;
    const ativo = ag && ATIVOS.includes(ag.status);
    const etapa = i.waived ? 'dispensado' : !ativo ? 'pendente' : ag.status === 'realizado' ? 'realizado' : 'agendado';
    out.push({ id: i.id, numero: i.seq, procedimento: { id: i.procedure_id, codigo: i.proc_code, nome: i.proc_name, tipo: i.appointment_type },
               devolutiva: i.is_feedback, parte: Number(i.share), etapa,
               agendamento: ag ? { id: ag.id, protocolo: ag.protocol, situacao: ag.status, inicio: ag.start_at, fim: ag.end_at,
                                   financeiro: ag.fin_status ? { situacao: ag.fin_status, valor_previsto: Number(ag.amount_expected) } : null } : null,
               ultimo_agendamento_inativo: ag && !ativo ? ag.status : null,
               dispensa: i.waived ? { motivo: i.waive_reason, por: i.waived_by } : null });
  }
  return porPedido;
}

export async function obterPedido(db: Db, ctx: Ctx, id: string) {
  const [p] = await pedidosView(db, ctx, [id], true);
  if (!p) throw notFound('Pedido de check-up');
  return p;
}

/** Pedidos em 4 consultas para qualquer número; `candidatos` (agendamentos vinculáveis) só no pedido aberto na tela. */
async function pedidosView(db: Db, ctx: Ctx, ids: string[], candidatos: boolean) {
  if (!ids.length) return [];
  const { rows: os } = await db.query(
    `SELECT o.*, pt.name AS patient_name, pt.medical_record, pk.code AS package_code, pk.name AS package_name
       FROM checkup_orders o JOIN patients pt ON pt.id = o.patient_id JOIN checkup_packages pk ON pk.id = o.package_id WHERE o.id = ANY($1::uuid[])`, [ids]);
  const itensPor = await itensDosPedidos(db, ids);
  const porId = new Map(os.map((o: any) => [o.id, o]));
  const out = [];
  for (const id of ids) if (porId.has(id)) out.push(await pedidoView(db, ctx, porId.get(id), itensPor.get(id) ?? [], candidatos));
  return out;
}

async function pedidoView(db: Db, ctx: Ctx, o: any, itens: any[], candidatos: boolean) {
  const hoje = hojeDe(ctx);
  if (o.status === 'aberto' && candidatos) {
    // Agendamentos do paciente que podem ser vinculados aos itens pendentes (mesmo procedimento, ativos, dentro da validade, livres).
    const { rows: cs } = await db.query(
      `SELECT a.id, a.protocol, a.status, a.start_at, a.procedure_id FROM appointments a
        WHERE a.patient_id = $1 AND a.status = ANY($2) AND (a.start_at AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date <= $3::date
          AND NOT EXISTS (SELECT 1 FROM checkup_order_items x WHERE x.appointment_id = a.id) ORDER BY a.start_at`, [o.patient_id, ATIVOS, ymd(o.expires_on)]);
    for (const i of itens) if (i.etapa === 'pendente')
      i.candidatos = cs.filter((c: any) => c.procedure_id === i.procedimento.id).map((c: any) => ({ id: c.id, protocolo: c.protocol, situacao: c.status, inicio: c.start_at }));
  }
  const conta = (e: string) => itens.filter((i) => i.etapa === e).length;
  const exames = itens.filter((i) => !i.devolutiva);
  const etapa = o.status !== 'aberto' ? o.status
    : exames.some((i) => i.etapa === 'pendente') ? 'agendando'
    : exames.some((i) => i.etapa === 'agendado') ? 'em_exames'
    : itens.find((i) => i.devolutiva)!.etapa === 'realizado' ? 'pronto_para_concluir' : 'aguardando_devolutiva';
  const venc = ymd(o.expires_on)!;
  return {
    id: o.id, codigo: o.code, paciente: { id: o.patient_id, nome: o.patient_name, prontuario: o.medical_record },
    pacote: { id: o.package_id, codigo: o.package_code, nome: o.package_name }, empresa: o.company, preco: Number(o.price),
    validade: venc, vencido: o.status === 'aberto' && venc < hoje, dias_para_vencer: o.status === 'aberto' ? diasEntre(hoje, venc) : null,
    situacao: o.status, etapa, resumo: { itens: itens.length, pendentes: conta('pendente'), agendados: conta('agendado'), realizados: conta('realizado'), dispensados: conta('dispensado') },
    itens, aberto_em: o.created_at, por: o.created_by,
    encerramento: o.closed_at ? { por: o.closed_by, em: o.closed_at, nota: o.closed_note } : null,
  };
}

export async function abrirPedido(db: Db, ctx: Ctx, b: z.infer<typeof pedidoSchema>) {
  const { rows: [pk] } = await db.query(`SELECT * FROM checkup_packages WHERE id = $1`, [b.pacote_id]);
  if (!pk) throw notFound('Pacote');
  if (!pk.active) throw new AppError(409, 'PACOTE_INATIVO', `O pacote ${pk.code} está inativo`);
  if (!(await db.query(`SELECT 1 FROM patients WHERE id = $1`, [b.paciente_id])).rowCount) throw notFound('Paciente');
  if ((await db.query(`SELECT 1 FROM checkup_orders WHERE patient_id = $1 AND package_id = $2 AND status = 'aberto'`, [b.paciente_id, b.pacote_id])).rowCount)
    throw new AppError(409, 'PEDIDO_ABERTO', 'O paciente já tem um pedido aberto deste pacote');
  const { rows: its } = await db.query(
    `SELECT i.*, p.price_particular FROM checkup_package_items i JOIN procedures p ON p.id = i.procedure_id WHERE i.package_id = $1 ORDER BY i.seq`, [pk.id]);
  const partes = ratear(Number(pk.price), its.map((i: any) => Number(i.price_particular)));
  const codigo = await contador(db, ctx, 'CHK');
  const { rows: [o] } = await db.query(
    `INSERT INTO checkup_orders (tenant_id, code, patient_id, package_id, price, expires_on, company, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [ctx.tenantId, codigo, b.paciente_id, pk.id, pk.price, somaDias(hojeDe(ctx), pk.validity_days), b.empresa ?? null, ator(ctx)]);
  for (const [n, i] of its.entries())
    await db.query(`INSERT INTO checkup_order_items (tenant_id, order_id, seq, procedure_id, is_feedback, share) VALUES ($1,$2,$3,$4,$5,$6)`,
      [ctx.tenantId, o.id, i.seq, i.procedure_id, i.is_feedback, partes[n]]);
  await audit(db, ctx, { entity: 'checkup_order', entityId: o.id, action: 'inclusao', newStatus: 'aberto', diff: { codigo, pacote: pk.code, preco: Number(pk.price), ...b } });
  return obterPedido(db, ctx, o.id);
}

async function pedidoAberto(db: Db, ctx: Ctx, id: string) {
  const { rows: [o] } = await db.query(`SELECT * FROM checkup_orders WHERE id = $1 FOR UPDATE`, [id]);
  if (!o) throw notFound('Pedido de check-up');
  if (o.status !== 'aberto') throw new AppError(409, 'PEDIDO_ENCERRADO', `O pedido ${o.code} está ${o.status}`);
  return o;
}

export async function vincular(db: Db, ctx: Ctx, itemId: string, b: z.infer<typeof vinculoSchema>) {
  const { rows: [it] } = await db.query(`SELECT * FROM checkup_order_items WHERE id = $1 FOR UPDATE`, [itemId]);
  if (!it) throw notFound('Item do check-up');
  const o = await pedidoAberto(db, ctx, it.order_id);
  if (ymd(o.expires_on)! < hojeDe(ctx)) throw new AppError(422, 'PEDIDO_VENCIDO', `O pedido venceu em ${ymd(o.expires_on)}`);
  if (it.waived) throw new AppError(409, 'ITEM_DISPENSADO', 'O item foi dispensado');
  const itens = await itensDoPedido(db, it.order_id);
  const meu = itens.find((i) => i.id === itemId)!;
  if (meu.etapa !== 'pendente') throw new AppError(409, 'ITEM_JA_AGENDADO', `O item já está ${meu.etapa} (${meu.agendamento?.protocolo})`);
  const { rows: [a] } = await db.query(
    `SELECT a.*, (a.start_at AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date AS dia_local FROM appointments a WHERE a.id = $1 FOR UPDATE`, [b.agendamento_id]);
  if (!a) throw notFound('Agendamento');
  if (a.patient_id !== o.patient_id) throw new AppError(422, 'OUTRO_PACIENTE', 'O agendamento é de outro paciente');
  if (a.procedure_id !== it.procedure_id) throw new AppError(422, 'OUTRO_PROCEDIMENTO', `O item é ${meu.procedimento.codigo}`);
  if (!ATIVOS.includes(a.status)) throw new AppError(422, 'AGENDAMENTO_INATIVO', `O agendamento está ${a.status}`);
  if (ymd(a.dia_local)! > ymd(o.expires_on)!) throw new AppError(422, 'FORA_DA_VALIDADE', `O pedido vale até ${ymd(o.expires_on)}`);
  if ((await db.query(`SELECT 1 FROM checkup_order_items WHERE appointment_id = $1 AND id <> $2`, [b.agendamento_id, itemId])).rowCount)
    throw new AppError(409, 'AGENDAMENTO_EM_USO', 'O agendamento já está em outro item de check-up');
  if (it.is_feedback) {
    const exames = itens.filter((i) => !i.devolutiva && i.etapa !== 'dispensado');
    if (exames.some((i) => i.etapa === 'pendente')) throw new AppError(422, 'EXAMES_PENDENTES', 'Agende todos os exames antes da devolutiva');
    const ultimo = exames.reduce((m, i) => (i.agendamento && new Date(i.agendamento.fim) > m ? new Date(i.agendamento.fim) : m), new Date(0));
    if (new Date(a.start_at) < ultimo) throw new AppError(422, 'DEVOLUTIVA_ANTES_DOS_EXAMES', 'A devolutiva deve ser depois do último exame');
  }
  await db.query(`UPDATE checkup_order_items SET appointment_id = $2, linked_by = $3, linked_at = now() WHERE id = $1`, [itemId, b.agendamento_id, ator(ctx)]);
  const { rows: [f] } = await db.query(`SELECT id, status, amount_expected FROM financial_records WHERE appointment_id = $1 FOR UPDATE`, [b.agendamento_id]);
  if (f?.status === 'particular_pendente') {
    const aviso = `Check-up ${o.code}: parte do pacote ${brl(Number(it.share))} (avulso ${brl(Number(f.amount_expected))})`;
    await db.query(`UPDATE financial_records SET amount_expected = $2, warnings = warnings || jsonb_build_array($3::text) WHERE id = $1`, [f.id, it.share, aviso]);
  }
  await audit(db, ctx, { entity: 'checkup_order', entityId: o.id, action: 'vinculo', diff: { item: it.seq, agendamento: a.protocol, parte: Number(it.share),
                                                                                              financeiro: f ? { de: Number(f.amount_expected), para: f.status === 'particular_pendente' ? Number(it.share) : null } : null } });
  return obterPedido(db, ctx, o.id);
}

export async function dispensar(db: Db, ctx: Ctx, itemId: string, b: z.infer<typeof motivoSchema>) {
  const { rows: [it] } = await db.query(`SELECT * FROM checkup_order_items WHERE id = $1 FOR UPDATE`, [itemId]);
  if (!it) throw notFound('Item do check-up');
  const o = await pedidoAberto(db, ctx, it.order_id);
  if (it.is_feedback) throw new AppError(422, 'DEVOLUTIVA_OBRIGATORIA', 'A devolutiva não pode ser dispensada');
  const meu = (await itensDoPedido(db, it.order_id)).find((i) => i.id === itemId)!;
  if (meu.etapa !== 'pendente') throw new AppError(409, 'ITEM_JA_AGENDADO', `O item está ${meu.etapa}: cancele o agendamento antes`);
  await db.query(`UPDATE checkup_order_items SET waived = true, waive_reason = $2, waived_by = $3 WHERE id = $1`, [itemId, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'checkup_order', entityId: o.id, action: 'dispensa', reason: b.motivo, diff: { item: it.seq } });
  return obterPedido(db, ctx, o.id);
}

export async function concluir(db: Db, ctx: Ctx, id: string) {
  await pedidoAberto(db, ctx, id);
  const p = await obterPedido(db, ctx, id);
  const faltam = p.itens.filter((i) => !['realizado', 'dispensado'].includes(i.etapa));
  if (faltam.length) throw new AppError(422, 'ITENS_PENDENTES', `Faltam: ${faltam.map((i) => i.procedimento.nome).join(', ')}`);
  await db.query(`UPDATE checkup_orders SET status = 'concluido', closed_by = $2, closed_at = now() WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'checkup_order', entityId: id, action: 'conclusao', oldStatus: 'aberto', newStatus: 'concluido' });
  return obterPedido(db, ctx, id);
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  await pedidoAberto(db, ctx, id);
  await db.query(`UPDATE checkup_orders SET status = 'cancelado', closed_by = $2, closed_at = now(), closed_note = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'checkup_order', entityId: id, action: 'cancelamento', oldStatus: 'aberto', newStatus: 'cancelado', reason: b.motivo });
  return obterPedido(db, ctx, id);
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(`SELECT id FROM checkup_orders WHERE ($1 = 'todos' OR status = $1) ORDER BY status = 'aberto' DESC, expires_on, created_at DESC LIMIT 200`, [q.situacao]);
  return { pedidos: (await pedidosView(db, ctx, rows.map((r: any) => r.id), false)).map(({ itens: _i, ...p }) => p) };
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const { pedidos } = await listar(db, ctx, { situacao: 'aberto' });
  const { rows: [m] } = await db.query(
    `SELECT count(*)::int AS concluidos,
            avg(((o.closed_at AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date
                 - (o.created_at AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date))::numeric(6,1) AS dias
       FROM checkup_orders o WHERE o.status = 'concluido' AND date_trunc('month', o.closed_at AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant())) = date_trunc('month', $1::date)`, [hoje]);
  const { rows: pk } = await db.query(
    `SELECT pk.code, pk.name, count(o.*) FILTER (WHERE o.status = 'aberto')::int AS abertos, count(o.*) FILTER (WHERE o.status = 'concluido')::int AS concluidos,
            coalesce(sum(o.price) FILTER (WHERE o.status <> 'cancelado'), 0) AS receita
       FROM checkup_packages pk LEFT JOIN checkup_orders o ON o.package_id = pk.id AND o.created_at >= now() - interval '365 days'
      GROUP BY pk.id ORDER BY 3 DESC, 4 DESC`);
  const etapas: Record<string, number> = {};
  for (const p of pedidos) etapas[p.etapa] = (etapas[p.etapa] ?? 0) + 1;
  return {
    abertos: pedidos.length, por_etapa: etapas,
    vencidos: pedidos.filter((p) => p.vencido), vencem_em_7_dias: pedidos.filter((p) => !p.vencido && (p.dias_para_vencer ?? 99) <= 7),
    mes: { concluidos: m.concluidos, dias_medios_ate_concluir: m.dias == null ? null : Number(m.dias) },
    por_pacote: pk.map((x: any) => ({ codigo: x.code, nome: x.name, abertos: x.abertos, concluidos: x.concluidos, receita_12_meses: r2(Number(x.receita)) })),
  };
}
