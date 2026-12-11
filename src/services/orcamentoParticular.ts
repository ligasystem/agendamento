/**
 * Orçamento particular (ADR-094).
 *  - Recepção ou faturamento monta o orçamento ORC-AAAA-NNNNNN do paciente: itens de procedimento (preço particular do
 *    cadastro, ou outro informado) e itens livres (material, diária, taxa), com quantidade; desconto em reais ou % com
 *    motivo (acima de 20% só o admin); validade de 1 a 90 dias; condições de pagamento. O conteúdo é congelado (hash) e
 *    não muda: para mudar, cancela-se e faz-se outro.
 *  - O total (com o desconto e os itens livres) é rateado pelos itens de procedimento, na proporção do valor de cada um.
 *  - O paciente abre o link pessoal (evento quote.sent para o WhatsApp), confere a data de nascimento (5 erros
 *    bloqueiam) e aceita, com nome e aceite expresso (data, IP, navegador e hash), ou recusa. Depois da validade, não aceita.
 *  - Aceito, cada unidade de procedimento é vinculada a um agendamento do mesmo paciente e procedimento, até 90 dias
 *    depois da validade: a conta particular em aberto passa a ser a parte do orçamento. Desvincular devolve o valor
 *    anterior (conta ainda não paga).
 *  - Resumo: em aberto, aceitos e recusados no mês, valor aceito e conversão.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { config } from '../config.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { enqueue } from './outbox.js';

export const TENTATIVAS = 5;
export const EXECUCAO_DIAS = 90;
export const DESCONTO_MAX_EQUIPE = 20;
const TICKET_MIN = 20;
const ATIVOS = ['agendado', 'confirmado', 'em_atendimento', 'realizado'];
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const r2 = (v: number) => Math.round(v * 100) / 100;
const hojeDe = (tz: string) => new Date().toLocaleDateString('sv-SE', { timeZone: tz });
const somaDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dataBR = (d: string) => d.split('-').reverse().join('/');
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const valor = z.number().positive().max(10_000_000).multipleOf(0.01);

const itemSchema = z.object({
  procedimento_id: z.string().uuid().optional(),
  descricao: z.string().trim().min(2).max(200).optional(),
  quantidade: z.number().int().min(1).max(99).default(1),
  valor_unitario: valor.optional(),
}).refine((i) => i.procedimento_id || (i.descricao && i.valor_unitario), { message: 'Item livre precisa de descrição e valor', path: ['descricao'] });
export const criarSchema = z.object({
  prontuario: z.string().trim().min(1).max(40),
  itens: z.array(itemSchema).min(1).max(50),
  desconto: z.object({ valor: valor.optional(), percentual: z.number().positive().max(100).multipleOf(0.01).optional(), motivo: z.string().trim().min(3).max(300) })
    .refine((d) => !!d.valor !== !!d.percentual, { message: 'Informe o valor ou o percentual', path: ['valor'] }).optional(),
  validade_dias: z.number().int().min(1).max(90).default(15),
  condicoes: z.string().trim().max(300).optional(),
  observacao: z.string().trim().max(1000).optional(),
  enviar_link: z.boolean().default(true),
});
export const listaSchema = z.object({
  situacao: z.enum(['abertos', 'aceitos', 'recusados', 'cancelados', 'vencidos', 'todos']).default('abertos'),
  prontuario: z.string().trim().max(40).optional(),
});
export const motivoSchema = z.object({ motivo: z.string().trim().min(5).max(300) });
export const vincularSchema = z.object({ protocolo: z.string().trim().min(3).max(40) });
export const nascimentoSchema = z.object({ nascimento: dia });
export const aceitarSchema = z.object({ nome: z.string().trim().min(3).max(100), aceito: z.literal('sim') });
export const recusarSchema = z.object({ motivo: z.string().trim().max(300).optional() });

// ------------------------------------------------------------------ leitura
const Q_SQL = `
  SELECT q.*, to_char(q.valid_until, 'YYYY-MM-DD') AS validade, p.name AS paciente, p.medical_record, p.phone_whatsapp
    FROM quotes q JOIN patients p ON p.id = q.patient_id`;
export const situacaoDe = (q: any, hoje: string) =>
  q.status !== 'aberto' ? q.status : q.blocked_at ? 'bloqueado' : q.validade < hoje ? 'vencido' : 'aberto';

async function carregar(db: Db, id: string, travar = false) {
  const { rows: [q] } = await db.query(`${Q_SQL} WHERE q.id = $1${travar ? ' FOR UPDATE OF q' : ''}`, [id]);
  if (!q) throw notFound('Orçamento');
  return q;
}
async function itensDe(db: Db, quoteId: string, tz: string) {
  const { rows } = await db.query(
    `SELECT i.*, i.unit_price::float AS unit, i.line_total::float AS line, i.share::float AS parte, pr.code AS proc_code,
            coalesce((SELECT json_agg(json_build_object('id', l.id, 'protocolo', a.protocol, 'situacao', a.status, 'parte', l.share::float,
                       'data', to_char((a.start_at AT TIME ZONE $2)::date, 'YYYY-MM-DD')) ORDER BY l.linked_at)
                        FROM quote_links l JOIN appointments a ON a.id = l.appointment_id WHERE l.item_id = i.id AND l.unlinked_at IS NULL), '[]') AS vinculos
       FROM quote_items i LEFT JOIN procedures pr ON pr.id = i.procedure_id WHERE i.quote_id = $1 ORDER BY i.seq`, [quoteId, tz]);
  return rows.map((i: any) => ({
    id: i.id, seq: i.seq, procedimento_id: i.procedure_id, procedimento_codigo: i.proc_code, descricao: i.description, quantidade: i.quantity,
    valor_unitario: i.unit, valor: i.line, parte_do_total: i.parte, agendamentos: i.vinculos,
    a_agendar: i.procedure_id ? i.quantity - i.vinculos.length : 0,
  }));
}
async function visao(db: Db, q: any, tz: string, completo = false) {
  const hoje = hojeDe(tz);
  const itens = await itensDe(db, q.id, tz);
  const aAgendar = itens.reduce((s, i) => s + i.a_agendar, 0), procs = itens.filter((i) => i.procedimento_id).reduce((s, i) => s + i.quantidade, 0);
  const sit = situacaoDe(q, hoje);
  return {
    id: q.id, codigo: q.code, paciente: { nome: q.paciente, prontuario: q.medical_record }, situacao: sit,
    execucao: sit === 'aceito' ? (aAgendar === 0 ? 'agendado' : aAgendar === procs ? 'a_agendar' : 'parcial') : null,
    validade: q.validade, executar_ate: somaDias(q.validade, EXECUCAO_DIAS), subtotal: Number(q.subtotal), desconto: Number(q.discount_amount),
    motivo_desconto: q.discount_reason, total: Number(q.total), condicoes: q.payment_terms, observacao: q.note, hash: q.content_sha256,
    itens, criado_por: q.created_by, criado_em: q.created_at, enviado_em: q.sent_at, visto_em: q.viewed_at, tentativas_erradas: q.failed_attempts,
    aceite: q.accepted_at ? { em: q.accepted_at, nome: q.accepted_name, ...(completo ? { ip: q.accepted_ip, navegador: q.accepted_ua } : {}), hash: q.acceptance_sha256 } : null,
    recusa: q.refused_at ? { em: q.refused_at, motivo: q.refuse_reason } : null,
    cancelamento: q.cancelled_at ? { em: q.cancelled_at, por: q.cancelled_by, motivo: q.cancel_reason } : null,
  };
}

// ------------------------------------------------------------------ criação e envio
async function novoToken(db: Db, id: string, base: string) {
  const token = randomBytes(24).toString('base64url');
  await db.query(`UPDATE quotes SET token_hash = $2 WHERE id = $1`, [id, sha(token)]);
  return `${base}/orcamento/${token}`;
}

async function enviar(db: Db, ctx: Ctx, q: any, link: string) {
  if (!q.phone_whatsapp) return { enviado: false, aviso: 'Paciente sem WhatsApp no cadastro: copie o link e envie por outro canal' };
  const nome = String(q.paciente).split(' ')[0];
  await enqueue(db, ctx.tenantId, 'quote.sent', {
    orcamento: { codigo: q.code, total: Number(q.total), validade: q.validade, link },
    paciente: { nome: q.paciente, telefone: q.phone_whatsapp, prontuario: q.medical_record },
    mensagem_whatsapp: [`💬 *Orçamento — ${ctx.tenantName}*`, `Olá, ${nome}! Seu orçamento *${q.code}* está pronto: ${brl(Number(q.total))}, válido até ${dataBR(q.validade)}.`, '',
      link, '', 'O link é pessoal e pede sua data de nascimento. Lá você vê os itens e pode aceitar ou recusar. Dúvidas? Fale com a recepção.'].join('\n'),
  });
  await db.query(`UPDATE quotes SET sent_at = now() WHERE id = $1`, [q.id]);
  return { enviado: true, aviso: null };
}

export async function criar(db: Db, ctx: Ctx, b: z.infer<typeof criarSchema>, base: string) {
  const { rows: [p] } = await db.query(`SELECT id, name, birth_date FROM patients WHERE medical_record = $1`, [b.prontuario]);
  if (!p) throw notFound('Paciente');
  if (!p.birth_date) throw new AppError(422, 'SEM_DATA_NASCIMENTO', 'O link do orçamento confere a data de nascimento: complete o cadastro do paciente antes');
  const ids = [...new Set(b.itens.map((i) => i.procedimento_id).filter(Boolean))] as string[];
  const { rows: procs } = await db.query(`SELECT id, code, name, price_particular::float AS preco, active FROM procedures WHERE id = ANY($1::uuid[])`, [ids]);
  const itens = b.itens.map((i, k) => {
    if (!i.procedimento_id) return { seq: k + 1, procedure_id: null, description: i.descricao!, quantity: i.quantidade, unit_price: i.valor_unitario! };
    const pr = procs.find((x: any) => x.id === i.procedimento_id);
    if (!pr) throw notFound('Procedimento');
    if (!pr.active) throw new AppError(422, 'PROCEDIMENTO_INATIVO', `${pr.name} está inativo`);
    const unit = i.valor_unitario ?? pr.preco;
    if (!(unit > 0)) throw new AppError(422, 'SEM_PRECO', `${pr.name} não tem preço particular: informe o valor`);
    return { seq: k + 1, procedure_id: pr.id, description: i.descricao ?? `${pr.name} (${pr.code})`, quantity: i.quantidade, unit_price: unit };
  }).map((i) => ({ ...i, line_total: r2(i.unit_price * i.quantity) }));
  if (!itens.some((i) => i.procedure_id)) throw new AppError(422, 'SEM_PROCEDIMENTO', 'O orçamento precisa de ao menos um procedimento (os itens livres são rateados por eles)');
  const subtotal = r2(itens.reduce((s, i) => s + i.line_total, 0));
  const desconto = b.desconto ? r2(b.desconto.valor ?? (subtotal * b.desconto.percentual!) / 100) : 0;
  if (desconto >= subtotal) throw new AppError(422, 'DESCONTO_INVALIDO', 'O desconto precisa ser menor que o subtotal');
  if (ctx.role !== 'admin' && desconto > r2((subtotal * DESCONTO_MAX_EQUIPE) / 100))
    throw new AppError(403, 'DESCONTO_ACIMA_DO_LIMITE', `Desconto acima de ${DESCONTO_MAX_EQUIPE}% só pelo administrador`);
  const total = r2(subtotal - desconto);
  // rateio do total pelos procedimentos, proporcional ao valor; a sobra de centavos vai para o maior
  const procItens = itens.filter((i) => i.procedure_id), baseProc = procItens.reduce((s, i) => s + i.line_total, 0);
  const partes = procItens.map((i) => r2((total * i.line_total) / baseProc));
  const maior = procItens.reduce((m, i, k) => (i.line_total > procItens[m].line_total ? k : m), 0);
  partes[maior] = r2(partes[maior] + total - partes.reduce((s, x) => s + x, 0));
  procItens.forEach((i: any, k) => { i.share = partes[k]; });
  const validade = somaDias(hojeDe(ctx.timezone), b.validade_dias);
  const conteudo = JSON.stringify({ prontuario: b.prontuario, itens: itens.map((i: any) => [i.description, i.quantity, i.unit_price, i.line_total]), subtotal, desconto, total, validade, condicoes: b.condicoes ?? null });
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('orcamento:codigo:' || $1))`, [ctx.tenantId]);
  const ano = hojeDe(ctx.timezone).slice(0, 4);
  const { rows: [n] } = await db.query(`SELECT count(*)::int + 1 AS n FROM quotes WHERE code LIKE $1`, [`ORC-${ano}-%`]);
  const { rows: [q0] } = await db.query(
    `INSERT INTO quotes (tenant_id, code, patient_id, valid_until, subtotal, discount_amount, discount_reason, total, payment_terms, note, content_sha256, token_hash, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [ctx.tenantId, `ORC-${ano}-${String(n.n).padStart(6, '0')}`, p.id, validade, subtotal, desconto, desconto ? b.desconto!.motivo : null, total,
     b.condicoes ?? null, b.observacao ?? null, sha(conteudo), sha(randomBytes(24).toString('hex')), ator(ctx)]);
  await db.query(
    `INSERT INTO quote_items (tenant_id, quote_id, seq, procedure_id, description, quantity, unit_price, line_total, share)
     SELECT $1, $2, x.seq, x.procedure_id, x.description, x.quantity, x.unit_price, x.line_total, x.share
       FROM jsonb_to_recordset($3::jsonb) AS x(seq int, procedure_id uuid, description text, quantity int, unit_price numeric, line_total numeric, share numeric)`,
    [ctx.tenantId, q0.id, JSON.stringify(itens)]);
  const link = await novoToken(db, q0.id, base);
  const q = await carregar(db, q0.id);
  const env = b.enviar_link ? await enviar(db, ctx, q, link) : { enviado: false, aviso: null };
  await audit(db, ctx, { entity: 'quote', entityId: q.id, action: 'inclusao', newStatus: 'aberto',
                         diff: { codigo: q.code, subtotal, desconto, motivo_desconto: q.discount_reason, total, validade, itens: itens.length, enviado: env.enviado } });
  return { ...(await visao(db, await carregar(db, q.id), ctx.timezone, true)), link, link_enviado: env.enviado, avisos: env.aviso ? [env.aviso] : [] };
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const hoje = hojeDe(ctx.timezone);
  const filtro: Record<string, string> = {
    abertos: `q.status = 'aberto' AND q.blocked_at IS NULL AND q.valid_until >= $1::date`, aceitos: `q.status = 'aceito'`, recusados: `q.status = 'recusado'`,
    cancelados: `q.status = 'cancelado'`, vencidos: `q.status = 'aberto' AND (q.blocked_at IS NOT NULL OR q.valid_until < $1::date)`, todos: 'true',
  };
  const { rows } = await db.query(`${Q_SQL} WHERE $1::date IS NOT NULL AND ${filtro[q.situacao]} AND ($2::text IS NULL OR p.medical_record = $2) ORDER BY q.created_at DESC LIMIT 300`,
                                  [hoje, q.prontuario ?? null]);
  const { rows: [r] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'aberto' AND blocked_at IS NULL AND valid_until >= $1::date)::int AS abertos,
            coalesce(sum(total) FILTER (WHERE status = 'aberto' AND blocked_at IS NULL AND valid_until >= $1::date), 0)::float AS valor_aberto,
            count(*) FILTER (WHERE date_trunc('month', created_at AT TIME ZONE $2) = date_trunc('month', now() AT TIME ZONE $2))::int AS criados_mes,
            count(*) FILTER (WHERE status = 'aceito' AND date_trunc('month', accepted_at AT TIME ZONE $2) = date_trunc('month', now() AT TIME ZONE $2))::int AS aceitos_mes,
            coalesce(sum(total) FILTER (WHERE status = 'aceito' AND date_trunc('month', accepted_at AT TIME ZONE $2) = date_trunc('month', now() AT TIME ZONE $2)), 0)::float AS valor_aceito_mes,
            count(*) FILTER (WHERE status = 'recusado' AND date_trunc('month', refused_at AT TIME ZONE $2) = date_trunc('month', now() AT TIME ZONE $2))::int AS recusados_mes,
            count(*) FILTER (WHERE status = 'aceito' AND date_trunc('month', created_at AT TIME ZONE $2) = date_trunc('month', now() AT TIME ZONE $2))::int AS aceitos_dos_criados
       FROM quotes`, [hoje, ctx.timezone]);
  return {
    resumo: { abertos: r.abertos, valor_aberto: r2(r.valor_aberto), criados_no_mes: r.criados_mes, aceitos_no_mes: r.aceitos_mes,
              valor_aceito_no_mes: r2(r.valor_aceito_mes), recusados_no_mes: r.recusados_mes,
              conversao_do_mes: r.criados_mes ? Math.round((r.aceitos_dos_criados / r.criados_mes) * 1000) / 10 : null },
    orcamentos: await Promise.all(rows.map((x: any) => visao(db, x, ctx.timezone))),
  };
}

export async function ver(db: Db, ctx: Ctx, id: string) { return visao(db, await carregar(db, id), ctx.timezone, true); }

export async function novoLink(db: Db, ctx: Ctx, id: string, base: string) {
  const q = await carregar(db, id, true);
  const sit = situacaoDe(q, hojeDe(ctx.timezone));
  if (!['aberto', 'bloqueado'].includes(sit)) throw new AppError(409, 'ORCAMENTO_FECHADO', `O orçamento está ${sit}`);
  await db.query(`UPDATE quotes SET failed_attempts = 0, blocked_at = NULL WHERE id = $1`, [id]);
  const link = await novoToken(db, id, base);
  const env = await enviar(db, ctx, q, link);
  await audit(db, ctx, { entity: 'quote', entityId: id, action: 'novo_link', diff: { codigo: q.code, enviado: env.enviado } });
  return { ...(await ver(db, ctx, id)), link, link_enviado: env.enviado, avisos: env.aviso ? [env.aviso] : [] };
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const q = await carregar(db, id, true);
  if (['recusado', 'cancelado'].includes(q.status)) throw new AppError(409, 'ORCAMENTO_FECHADO', `O orçamento está ${q.status}`);
  const { rows: [v] } = await db.query(`SELECT count(*)::int AS n FROM quote_links l JOIN quote_items i ON i.id = l.item_id WHERE i.quote_id = $1 AND l.unlinked_at IS NULL`, [id]);
  if (v.n) throw new AppError(409, 'ORCAMENTO_COM_AGENDAMENTO', 'Desvincule os agendamentos antes de cancelar');
  await db.query(`UPDATE quotes SET status = 'cancelado', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'quote', entityId: id, action: 'cancelamento', oldStatus: q.status, newStatus: 'cancelado', reason: b.motivo, diff: { codigo: q.code } });
  return ver(db, ctx, id);
}

// ------------------------------------------------------------------ conversão em agendamento
export async function vincular(db: Db, ctx: Ctx, itemId: string, b: z.infer<typeof vincularSchema>) {
  const { rows: [it] } = await db.query(`SELECT i.*, i.share::float AS parte FROM quote_items i WHERE i.id = $1 FOR UPDATE`, [itemId]);
  if (!it) throw notFound('Item do orçamento');
  const q = await carregar(db, it.quote_id, true);
  if (q.status !== 'aceito') throw new AppError(409, 'ORCAMENTO_NAO_ACEITO', 'Só orçamento aceito pelo paciente vira agendamento');
  if (!it.procedure_id) throw new AppError(422, 'ITEM_LIVRE', 'Item livre não tem agendamento: o valor dele já está rateado nos procedimentos');
  const { rows: ativos } = await db.query(`SELECT share::float AS s FROM quote_links WHERE item_id = $1 AND unlinked_at IS NULL`, [itemId]);
  if (ativos.length >= it.quantity) throw new AppError(409, 'ITEM_COMPLETO', `As ${it.quantity} unidade(s) do item já têm agendamento`);
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.status, a.patient_id, a.procedure_id, to_char((a.start_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS dia
       FROM appointments a WHERE a.protocol = $1 FOR UPDATE`, [b.protocolo.toUpperCase(), ctx.timezone]);
  if (!a) throw notFound('Agendamento');
  if (a.patient_id !== q.patient_id) throw new AppError(422, 'OUTRO_PACIENTE', 'O agendamento é de outro paciente');
  if (a.procedure_id !== it.procedure_id) throw new AppError(422, 'OUTRO_PROCEDIMENTO', `O item é ${it.description}`);
  if (!ATIVOS.includes(a.status)) throw new AppError(422, 'AGENDAMENTO_INATIVO', `O agendamento está ${a.status}`);
  const limite = somaDias(q.validade, EXECUCAO_DIAS);
  if (a.dia > limite) throw new AppError(422, 'FORA_DO_PRAZO', `O preço do orçamento vale para atendimentos até ${dataBR(limite)}`);
  if ((await db.query(`SELECT 1 FROM quote_links WHERE appointment_id = $1 AND unlinked_at IS NULL`, [a.id])).rowCount)
    throw new AppError(409, 'AGENDAMENTO_EM_USO', 'O agendamento já está em outro orçamento');
  const { rows: [f] } = await db.query(`SELECT id, status::text AS status, insurer_id, amount_expected::float AS valor FROM financial_records WHERE appointment_id = $1 FOR UPDATE`, [a.id]);
  if (!f || f.insurer_id) throw new AppError(422, 'CONTA_NAO_PARTICULAR', 'O agendamento não é particular');
  if (f.status !== 'particular_pendente') throw new AppError(409, 'CONTA_NAO_PENDENTE', `A conta do agendamento está ${f.status}`);
  // parte por unidade; a última unidade fecha a conta do item (sobra de centavos)
  const unidade = r2(it.parte / it.quantity);
  const parte = ativos.length + 1 === it.quantity ? r2(it.parte - ativos.reduce((s: number, x: any) => s + x.s, 0)) : unidade;
  const { rows: [l] } = await db.query(
    `INSERT INTO quote_links (tenant_id, item_id, appointment_id, share, previous_amount, linked_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, itemId, a.id, parte, f.valor, ator(ctx)]);
  await db.query(`UPDATE financial_records SET amount_expected = $2, warnings = warnings || jsonb_build_array($3::text) WHERE id = $1`,
                 [f.id, parte, `Orçamento ${q.code}: ${brl(parte)} (avulso ${brl(f.valor)})`]);
  await audit(db, ctx, { entity: 'quote', entityId: q.id, action: 'vinculo', diff: { codigo: q.code, item: it.seq, agendamento: a.protocol, de: f.valor, para: parte } });
  return { vinculo_id: l.id, ...(await ver(db, ctx, q.id)) };
}

export async function desvincular(db: Db, ctx: Ctx, linkId: string, b: z.infer<typeof motivoSchema>) {
  const { rows: [l] } = await db.query(
    `SELECT l.*, i.quote_id, a.protocol FROM quote_links l JOIN quote_items i ON i.id = l.item_id JOIN appointments a ON a.id = l.appointment_id WHERE l.id = $1 FOR UPDATE OF l`, [linkId]);
  if (!l) throw notFound('Vínculo');
  if (l.unlinked_at) throw new AppError(409, 'JA_DESVINCULADO', 'O agendamento já foi desvinculado');
  const { rows: [f] } = await db.query(`SELECT id, status::text AS status FROM financial_records WHERE appointment_id = $1 FOR UPDATE`, [l.appointment_id]);
  if (f?.status === 'particular_pago') throw new AppError(409, 'CONTA_JA_PAGA', 'A conta já foi paga pelo valor do orçamento');
  await db.query(`UPDATE quote_links SET unlinked_at = now(), unlinked_by = $2, unlink_reason = $3 WHERE id = $1`, [linkId, ator(ctx), b.motivo]);
  if (f?.status === 'particular_pendente') await db.query(`UPDATE financial_records SET amount_expected = $2 WHERE id = $1`, [f.id, l.previous_amount]);
  await audit(db, ctx, { entity: 'quote', entityId: l.quote_id, action: 'desvinculo', reason: b.motivo, diff: { agendamento: l.protocol, valor_restaurado: Number(l.previous_amount) } });
  return ver(db, ctx, l.quote_id);
}

// ------------------------------------------------------------------ página do paciente (sem login)
export async function localizar(db: Db, token: string) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM quote_lookup($1)`, [sha(token)]);
  return (r ?? null) as { quote_id: string; tenant_id: string } | null;
}
const ticketDe = (id: string, exp: number) => `${exp}.${createHmac('sha256', config.slotTokenSecret).update(`orcamento:${id}:${exp}`).digest('base64url')}`;
export function ticketValido(id: string, t: unknown) {
  const m = typeof t === 'string' ? /^(\d{10})\.[A-Za-z0-9_-]{43}$/.exec(t) : null;
  if (!m || Number(m[1]) < Date.now() / 1000) return false;
  const esperado = Buffer.from(ticketDe(id, Number(m[1])));
  return esperado.length === Buffer.from(t as string).length && timingSafeEqual(esperado, Buffer.from(t as string));
}

export async function paraPaciente(db: Db, id: string, tenantId: string) {
  const { rows: [t] } = await db.query(`SELECT name, timezone FROM tenants WHERE id = $1`, [tenantId]);
  const q = await carregar(db, id);
  const v = await visao(db, q, t.timezone);
  return { ...v, hospital: t.name as string, fuso: t.timezone as string, primeiro_nome: String(q.paciente).split(' ')[0], restantes: TENTATIVAS - q.failed_attempts };
}

async function registrar(db: Db, tenantId: string, id: string, nome: string, ip: string, action: string, diff: unknown) {
  await db.query(
    `INSERT INTO audit_logs (tenant_id, entity, entity_id, action, origin, actor_type, actor_id, actor_name, ip, diff)
     VALUES ($1, 'quote', $2, $3, 'sistema', 'paciente', NULL, $4, $5, $6)`,
    [tenantId, id, action, `${nome} (orçamento)`, ip.slice(0, 60), diff ? JSON.stringify(diff) : null]);
}

export async function conferir(db: Db, id: string, tenantId: string, b: z.infer<typeof nascimentoSchema>, ip: string) {
  const { rows: [r] } = await db.query(
    `SELECT q.*, to_char(q.valid_until, 'YYYY-MM-DD') AS validade, to_char(p.birth_date, 'YYYY-MM-DD') AS nasc, p.name, t.timezone
       FROM quotes q JOIN patients p ON p.id = q.patient_id JOIN tenants t ON t.id = q.tenant_id WHERE q.id = $1 FOR UPDATE OF q`, [id]);
  const sit = situacaoDe(r, hojeDe(r.timezone));
  if (sit !== 'aberto') return { ok: false as const, situacao: sit, restantes: 0 };
  const certo = r.nasc && b.nascimento.length === r.nasc.length && timingSafeEqual(Buffer.from(b.nascimento), Buffer.from(r.nasc));
  if (!certo) {
    const n = r.failed_attempts + 1;
    await db.query(`UPDATE quotes SET failed_attempts = $2::int, blocked_at = CASE WHEN $2::int >= $3::int THEN now() END WHERE id = $1`, [id, n, TENTATIVAS]);
    if (n >= TENTATIVAS) await registrar(db, tenantId, id, r.name, ip, 'bloqueio', { tentativas: n });
    return { ok: false as const, situacao: n >= TENTATIVAS ? 'bloqueado' : 'aberto', restantes: TENTATIVAS - n };
  }
  await db.query(`UPDATE quotes SET failed_attempts = 0, viewed_at = coalesce(viewed_at, now()) WHERE id = $1`, [id]);
  return { ok: true as const, ticket: ticketDe(id, Math.floor(Date.now() / 1000) + TICKET_MIN * 60) };
}

async function aberto(db: Db, id: string) {
  const { rows: [q] } = await db.query(
    `${Q_SQL.replace('FROM quotes q', ', t.timezone FROM quotes q JOIN tenants t ON t.id = q.tenant_id')} WHERE q.id = $1 FOR UPDATE OF q`, [id]);
  const sit = situacaoDe(q, hojeDe(q.timezone));
  if (sit !== 'aberto') throw new AppError(409, 'ORCAMENTO_FECHADO', `O orçamento está ${sit}`);
  return q;
}

export async function aceitar(db: Db, id: string, tenantId: string, b: z.infer<typeof aceitarSchema>, ip: string, ua: string) {
  const q = await aberto(db, id);
  const em = new Date();
  const hash = sha(JSON.stringify({ codigo: q.code, conteudo: q.content_sha256, nome: b.nome, em: em.toISOString(), ip }));
  await db.query(`UPDATE quotes SET status = 'aceito', accepted_at = $2, accepted_name = $3, accepted_ip = $4, accepted_ua = $5, acceptance_sha256 = $6,
                         viewed_at = coalesce(viewed_at, $2) WHERE id = $1`, [id, em, b.nome, ip.slice(0, 60), ua.slice(0, 300) || null, hash]);
  await registrar(db, tenantId, id, b.nome, ip, 'aceite', { codigo: q.code, total: Number(q.total), hash });
  return paraPaciente(db, id, tenantId);
}

export async function recusar(db: Db, id: string, tenantId: string, b: z.infer<typeof recusarSchema>, ip: string) {
  const q = await aberto(db, id);
  await db.query(`UPDATE quotes SET status = 'recusado', refused_at = now(), refuse_reason = $2 WHERE id = $1`, [id, b.motivo || null]);
  await registrar(db, tenantId, id, q.paciente, ip, 'recusa', { motivo: b.motivo || null });
  return paraPaciente(db, id, tenantId);
}
