/**
 * Tesouraria: caixa da recepção (ADR-042).
 *  - caixas (guichês) cadastrados pelo admin;
 *  - turno CX-AAAA-NNNNNN: abertura com troco; um turno aberto por caixa e por operador; só o operador movimenta;
 *  - recebimento do atendimento particular (dinheiro com troco, PIX ou cartão) marca o registro como pago; o pagamento
 *    pela tela do Financeiro também entra no turno aberto de quem recebeu;
 *  - sangria (com destino) e suprimento só em dinheiro; a sangria e o troco não passam do dinheiro na gaveta;
 *  - estorno de recebimento com motivo, no próprio turno aberto, devolve o atendimento para "particular pendente"
 *    (bloqueado se já conciliado no banco);
 *  - fechamento cego: o operador informa o contado por forma sem ver o esperado; com diferença, justificativa obrigatória;
 *  - conferência por outra pessoa (faturamento ou admin);
 *  - painel do dia: turnos, totais por forma, diferenças e recebimentos particulares fora do caixa.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { antesDoEstorno } from './nfse.js';
import { audit } from './audit.js';
import { cancelarDaVenda, cartaoVendaSchema, registrarVenda } from './cartoes.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const r2 = (v: number) => Math.round(v * 100) / 100;
const reais = z.number().finite().nonnegative().max(10_000_000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'no máximo 2 casas decimais');
const positivo = reais.refine((v) => v > 0, 'informe um valor maior que zero');
const FORMAS = ['dinheiro', 'pix', 'cartao'] as const;

export const caixaSchema = z.object({ nome: z.string().trim().min(2).max(60) });
export const abrirSchema = z.object({ caixa_id: z.string().uuid(), troco: reais });
export const receberSchema = z.object({ registro_id: z.string().uuid(), forma: z.enum(FORMAS), valor_entregue: positivo.optional(),
                                      cartao: cartaoVendaSchema.optional() });   // maquininha e modalidade (ADR-082)
export const sangriaSchema = z.object({ valor: positivo, destino: z.string().trim().min(5).max(200) });
export const suprimentoSchema = z.object({ valor: positivo, origem: z.string().trim().min(5).max(200) });
export const estornoSchema = z.object({ motivo: z.string().trim().min(10).max(500) });
export const fecharSchema = z.object({ dinheiro: reais, pix: reais, cartao: reais, justificativa: z.string().trim().min(10).max(1000).optional() });
export const conferirSchema = z.object({ observacao: z.string().trim().max(1000).optional() });
export const diaSchema = z.object({ data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

// ---------------------------------------------------------------- caixas
export async function listarCaixas(db: Db) {
  const { rows } = await db.query(
    `SELECT r.id, r.name, r.active, s.id AS turno_id, s.code, s.opened_by, s.opened_at
       FROM cash_registers r LEFT JOIN cash_sessions s ON s.register_id = r.id AND s.status = 'aberto' ORDER BY r.active DESC, r.name`);
  return { caixas: rows.map((r: any) => ({ id: r.id, nome: r.name, ativo: r.active,
    turno_aberto: r.turno_id ? { id: r.turno_id, codigo: r.code, operador: r.opened_by, abertura: r.opened_at } : null })) };
}
export async function criarCaixa(db: Db, ctx: Ctx, b: z.infer<typeof caixaSchema>) {
  const { rows: [r] } = await db.query(
    `INSERT INTO cash_registers (tenant_id, name, created_by) VALUES ($1,$2,$3) ON CONFLICT (tenant_id, name) DO NOTHING RETURNING id`, [ctx.tenantId, b.nome, ator(ctx)]);
  if (!r) throw new AppError(409, 'CAIXA_JA_EXISTE', 'Já existe um caixa com esse nome');
  await audit(db, ctx, { entity: 'cash_register', entityId: r.id, action: 'inclusao', diff: b });
  return listarCaixas(db);
}
export async function desativarCaixa(db: Db, ctx: Ctx, id: string) {
  const { rows: [r] } = await db.query(`SELECT * FROM cash_registers WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Caixa');
  const { rows: [s] } = await db.query(`SELECT code FROM cash_sessions WHERE register_id = $1 AND status = 'aberto'`, [id]);
  if (s) throw new AppError(409, 'TURNO_ABERTO', `Feche o turno ${s.code} antes de desativar o caixa`);
  await db.query(`UPDATE cash_registers SET active = false WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'cash_register', entityId: id, action: 'desativacao' });
  return listarCaixas(db);
}

// ---------------------------------------------------------------- turno
async function saldos(db: Db, sessionId: string) {
  const { rows } = await db.query(
    `SELECT method, kind, coalesce(sum(amount), 0)::float AS total, count(*)::int AS n FROM cash_movements WHERE session_id = $1 GROUP BY 1, 2`, [sessionId]);
  const v = (m: string, k: string) => rows.find((r: any) => r.method === m && r.kind === k)?.total ?? 0;
  return {
    recebido: { dinheiro: r2(v('dinheiro', 'recebimento') - v('dinheiro', 'estorno')), pix: r2(v('pix', 'recebimento') - v('pix', 'estorno')),
                cartao: r2(v('cartao', 'recebimento') - v('cartao', 'estorno')) },
    sangrias: v('dinheiro', 'sangria'), suprimentos: v('dinheiro', 'suprimento'),
    recebimentos: rows.filter((r: any) => r.kind === 'recebimento').reduce((s: number, r: any) => s + r.n, 0),
    estornos: rows.filter((r: any) => r.kind === 'estorno').reduce((s: number, r: any) => s + r.n, 0),
  };
}
async function esperado(db: Db, s: any) {
  const x = await saldos(db, s.id);
  return { ...x, dinheiro_na_gaveta: r2(Number(s.opening_cash) + x.recebido.dinheiro + x.suprimentos - x.sangrias) };
}

export async function obterTurno(db: Db, ctx: Ctx, id: string) {
  const { rows: [s] } = await db.query(`SELECT s.*, r.name AS caixa FROM cash_sessions s JOIN cash_registers r ON r.id = s.register_id WHERE s.id = $1`, [id]);
  if (!s) throw notFound('Turno de caixa');
  const meu = s.operator_id === ctx.actorId;
  const { rows: mv } = await db.query(
    `SELECT m.*, a.protocol, p.name AS paciente, (SELECT 1 FROM cash_movements e WHERE e.reverses_id = m.id) AS estornado
       FROM cash_movements m LEFT JOIN financial_records f ON f.id = m.financial_record_id LEFT JOIN appointments a ON a.id = f.appointment_id
       LEFT JOIN patients p ON p.id = f.patient_id WHERE m.session_id = $1 ORDER BY m.created_at, m.id`, [id]);
  const aberto = s.status === 'aberto';
  // fechamento cego: com o turno aberto, o operador não vê o esperado (só quem confere, e só depois de fechado)
  const e = aberto ? null : { dinheiro: Number(s.expected_cash), pix: Number(s.expected_pix), cartao: Number(s.expected_card) };
  const c = aberto ? null : { dinheiro: Number(s.counted_cash), pix: Number(s.counted_pix), cartao: Number(s.counted_card) };
  return {
    id: s.id, codigo: s.code, caixa: { id: s.register_id, nome: s.caixa }, situacao: s.status, operador: s.opened_by, meu_turno: meu,
    abertura: s.opened_at, troco_inicial: Number(s.opening_cash),
    movimentos: mv.map((m: any) => ({ id: m.id, tipo: m.kind, forma: m.method, valor: Number(m.amount), entregue: m.tendered == null ? null : Number(m.tendered),
      troco: m.change_given == null ? null : Number(m.change_given), atendimento: m.protocol ?? null, paciente: m.paciente ?? null,
      descricao: m.description, estornado: !!m.estornado, por: m.created_by, em: m.created_at })),
    fechamento: aberto ? null : { por: s.closed_by, em: s.closed_at, contado: c, esperado: e,
      diferenca: { dinheiro: r2(c!.dinheiro - e!.dinheiro), pix: r2(c!.pix - e!.pix), cartao: r2(c!.cartao - e!.cartao) }, justificativa: s.difference_note },
    conferencia: s.reviewed_at ? { por: s.reviewed_by, em: s.reviewed_at, observacao: s.review_note } : null,
  };
}

export async function meuTurno(db: Db, ctx: Ctx) {
  const { rows: [s] } = await db.query(`SELECT id FROM cash_sessions WHERE operator_id = $1 AND status = 'aberto'`, [ctx.actorId]);
  return { turno: s ? await obterTurno(db, ctx, s.id) : null };
}

export async function abrir(db: Db, ctx: Ctx, b: z.infer<typeof abrirSchema>) {
  const { rows: [r] } = await db.query(`SELECT * FROM cash_registers WHERE id = $1 FOR UPDATE`, [b.caixa_id]);
  if (!r) throw notFound('Caixa');
  if (!r.active) throw new AppError(422, 'CAIXA_INATIVO', 'Caixa desativado');
  const { rows: [ja] } = await db.query(`SELECT code, operator_id FROM cash_sessions WHERE status = 'aberto' AND (register_id = $1 OR operator_id = $2)`, [b.caixa_id, ctx.actorId]);
  if (ja) throw new AppError(409, ja.operator_id === ctx.actorId ? 'OPERADOR_COM_TURNO_ABERTO' : 'CAIXA_EM_USO',
    ja.operator_id === ctx.actorId ? `Você já tem o turno ${ja.code} aberto` : `O caixa está em uso no turno ${ja.code}`);
  const codigo = await contador(db, ctx, 'CX');
  const { rows: [s] } = await db.query(
    `INSERT INTO cash_sessions (tenant_id, code, register_id, operator_id, opened_by, opening_cash) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, codigo, b.caixa_id, ctx.actorId, ator(ctx), b.troco]);
  await audit(db, ctx, { entity: 'cash_session', entityId: s.id, action: 'abertura', newStatus: 'aberto', diff: { codigo, caixa: r.name, troco: b.troco } });
  return obterTurno(db, ctx, s.id);
}

async function turnoDoOperador(db: Db, ctx: Ctx, id: string) {
  const { rows: [s] } = await db.query(`SELECT * FROM cash_sessions WHERE id = $1 FOR UPDATE`, [id]);
  if (!s) throw notFound('Turno de caixa');
  if (s.status !== 'aberto') throw new AppError(409, 'TURNO_FECHADO', `O turno ${s.code} já foi fechado`);
  if (s.operator_id !== ctx.actorId) throw new AppError(403, 'TURNO_DE_OUTRO_OPERADOR', `Só ${s.opened_by} movimenta o turno ${s.code}`);
  return s;
}

/** Marca o atendimento particular como pago e, se houver turno, lança o recebimento nele. */
async function pagarRegistro(db: Db, ctx: Ctx, registroId: string, forma: string, sessao: any | null, valorEntregue?: number, motivo?: string,
                             cartao?: z.infer<typeof cartaoVendaSchema>) {
  const { rows: [f] } = await db.query(
    `SELECT f.*, a.protocol FROM financial_records f JOIN appointments a ON a.id = f.appointment_id WHERE f.id = $1 FOR UPDATE OF f`, [registroId]);
  if (!f) throw new AppError(404, 'NAO_ENCONTRADO', 'Registro financeiro não encontrado');
  if (f.status !== 'particular_pendente') throw new AppError(409, 'TRANSICAO_INVALIDA', `Status atual: ${f.status}`);
  const valor = Number(f.amount_expected);
  let mov: { id: string; troco: number | null } | null = null;
  if (sessao && forma !== 'boleto') {
    if (!(valor > 0)) throw new AppError(422, 'VALOR_ZERADO', 'Atendimento sem valor a receber: confira o preço particular do procedimento');
    let troco: number | null = null;
    if (forma === 'dinheiro' && valorEntregue != null) {
      if (valorEntregue < valor) throw new AppError(422, 'VALOR_INSUFICIENTE', `Valor entregue menor que o devido (${valor.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })})`);
      troco = r2(valorEntregue - valor);
    }
    const { rows: [m] } = await db.query(
      `INSERT INTO cash_movements (tenant_id, session_id, kind, method, amount, tendered, change_given, financial_record_id, created_by)
       VALUES ($1,$2,'recebimento',$3,$4,$5,$6,$7,$8) RETURNING id`,
      [ctx.tenantId, sessao.id, forma, valor, forma === 'dinheiro' ? valorEntregue ?? null : null, troco, registroId, ator(ctx)]);
    mov = { id: m.id, troco };
  }
  if (forma !== 'cartao' && cartao) throw new AppError(422, 'CARTAO_SEM_FORMA_CARTAO', 'Dados da maquininha só valem para pagamento no cartão');
  const venda = forma === 'cartao' && valor > 0 ? await registrarVenda(db, ctx, registroId, valor, mov?.id ?? null, cartao) : null;
  await db.query(`UPDATE financial_records SET status = 'particular_pago', billed_at = now() WHERE id = $1`, [registroId]);
  await audit(db, ctx, { entity: 'financial_record', entityId: registroId, action: 'pagamento', oldStatus: f.status, newStatus: 'particular_pago', reason: motivo,
                         diff: { forma, valor, caixa: sessao?.code ?? null, ...(venda ? { cartao: { maquininha: venda.maquininha, modalidade: venda.modalidade, parcelas: venda.parcelas } } : {}) } });
  return { id: registroId, status: 'particular_pago', atendimento: f.protocol, valor, caixa: mov ? sessao.code : null, troco: mov?.troco ?? null, cartao: venda };
}

export async function receber(db: Db, ctx: Ctx, id: string, b: z.infer<typeof receberSchema>) {
  const s = await turnoDoOperador(db, ctx, id);
  const r = await pagarRegistro(db, ctx, b.registro_id, b.forma, s, b.valor_entregue, undefined, b.cartao);
  return { recebimento: r, turno: await obterTurno(db, ctx, id) };
}

/** Pagamento pela tela do Financeiro: entra no turno aberto de quem recebe (boleto nunca passa pelo caixa). */
export async function pagamentoFinanceiro(db: Db, ctx: Ctx, registroId: string, b: { forma: string; motivo?: string; cartao?: z.infer<typeof cartaoVendaSchema> }) {
  const { rows: [s] } = await db.query(`SELECT * FROM cash_sessions WHERE operator_id = $1 AND status = 'aberto' FOR UPDATE`, [ctx.actorId]);
  return pagarRegistro(db, ctx, registroId, b.forma, s ?? null, undefined, b.motivo, b.cartao);
}

async function lancarDinheiro(db: Db, ctx: Ctx, id: string, kind: 'sangria' | 'suprimento', valor: number, descricao: string) {
  const s = await turnoDoOperador(db, ctx, id);
  if (kind === 'sangria') {
    const gaveta = (await esperado(db, s)).dinheiro_na_gaveta;
    if (valor > gaveta) throw new AppError(422, 'SANGRIA_MAIOR_QUE_SALDO', 'A sangria passa do dinheiro que deveria estar na gaveta');
  }
  const { rows: [m] } = await db.query(
    `INSERT INTO cash_movements (tenant_id, session_id, kind, method, amount, description, created_by) VALUES ($1,$2,$3,'dinheiro',$4,$5,$6) RETURNING id`,
    [ctx.tenantId, id, kind, valor, descricao, ator(ctx)]);
  await audit(db, ctx, { entity: 'cash_session', entityId: id, action: kind, diff: { movimento: m.id, valor, descricao } });
  return obterTurno(db, ctx, id);
}
export const sangria = (db: Db, ctx: Ctx, id: string, b: z.infer<typeof sangriaSchema>) => lancarDinheiro(db, ctx, id, 'sangria', b.valor, b.destino);
export const suprimento = (db: Db, ctx: Ctx, id: string, b: z.infer<typeof suprimentoSchema>) => lancarDinheiro(db, ctx, id, 'suprimento', b.valor, b.origem);

export async function estornar(db: Db, ctx: Ctx, movId: string, b: z.infer<typeof estornoSchema>) {
  const { rows: [m] } = await db.query(`SELECT * FROM cash_movements WHERE id = $1`, [movId]);
  if (!m) throw notFound('Movimento');
  if (m.kind !== 'recebimento') throw new AppError(422, 'SO_RECEBIMENTO', 'Só recebimento é estornado; sangria e suprimento se corrigem com o lançamento contrário');
  const s = await turnoDoOperador(db, ctx, m.session_id);
  const { rows: [ja] } = await db.query(`SELECT 1 FROM cash_movements WHERE reverses_id = $1`, [movId]);
  if (ja) throw new AppError(409, 'JA_ESTORNADO', 'Recebimento já estornado');
  const { rows: [conc] } = await db.query(`SELECT 1 FROM bank_statement_lines WHERE financial_record_id = $1`, [m.financial_record_id]);
  if (conc) throw new AppError(409, 'CONCILIADO_NO_BANCO', 'O recebimento já foi conciliado no extrato: desfaça a conciliação antes');
  if (m.method === 'dinheiro' && Number(m.amount) > (await esperado(db, s)).dinheiro_na_gaveta)
    throw new AppError(422, 'SEM_DINHEIRO_NA_GAVETA', 'Não há dinheiro na gaveta para devolver');
  await antesDoEstorno(db, ctx, m.financial_record_id);     // NFS-e (ADR-087): emitida bloqueia; DPS pendente é descartada
  if (m.method === 'cartao') await cancelarDaVenda(db, m.financial_record_id, b.motivo);
  await db.query(
    `INSERT INTO cash_movements (tenant_id, session_id, kind, method, amount, financial_record_id, reverses_id, description, created_by)
     VALUES ($1,$2,'estorno',$3,$4,$5,$6,$7,$8)`, [ctx.tenantId, s.id, m.method, m.amount, m.financial_record_id, movId, b.motivo, ator(ctx)]);
  await db.query(`UPDATE financial_records SET status = 'particular_pendente', billed_at = NULL WHERE id = $1 AND status = 'particular_pago'`, [m.financial_record_id]);
  await audit(db, ctx, { entity: 'financial_record', entityId: m.financial_record_id, action: 'estorno', oldStatus: 'particular_pago', newStatus: 'particular_pendente',
                         reason: b.motivo, diff: { caixa: s.code, valor: Number(m.amount), forma: m.method } });
  return obterTurno(db, ctx, s.id);
}

export async function fechar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fecharSchema>) {
  const { rows: [s0] } = await db.query(`SELECT operator_id FROM cash_sessions WHERE id = $1`, [id]);
  if (!s0) throw notFound('Turno de caixa');
  // o admin pode fechar o turno de outro operador (ex.: esqueceu aberto)
  const s = ctx.role === 'admin' && s0.operator_id !== ctx.actorId
    ? (await db.query(`SELECT * FROM cash_sessions WHERE id = $1 FOR UPDATE`, [id])).rows[0] : await turnoDoOperador(db, ctx, id);
  if (s.status !== 'aberto') throw new AppError(409, 'TURNO_FECHADO', `O turno ${s.code} já foi fechado`);
  const e = await esperado(db, s);
  const dif = { dinheiro: r2(b.dinheiro - e.dinheiro_na_gaveta), pix: r2(b.pix - e.recebido.pix), cartao: r2(b.cartao - e.recebido.cartao) };
  const temDif = Object.values(dif).some((v) => v !== 0);
  if (temDif && !b.justificativa) throw new AppError(422, 'JUSTIFIQUE_A_DIFERENCA', 'O contado não bate com o sistema: confira de novo ou informe a justificativa');
  await db.query(
    `UPDATE cash_sessions SET status = 'fechado', closed_by = $2, closed_at = now(), counted_cash = $3, counted_pix = $4, counted_card = $5,
            expected_cash = $6, expected_pix = $7, expected_card = $8, difference_note = $9 WHERE id = $1`,
    [id, ator(ctx), b.dinheiro, b.pix, b.cartao, e.dinheiro_na_gaveta, e.recebido.pix, e.recebido.cartao, temDif ? b.justificativa : b.justificativa ?? null]);
  await audit(db, ctx, { entity: 'cash_session', entityId: id, action: 'fechamento', oldStatus: 'aberto', newStatus: 'fechado', reason: b.justificativa,
                         diff: { contado: { dinheiro: b.dinheiro, pix: b.pix, cartao: b.cartao }, diferenca: dif } });
  return obterTurno(db, ctx, id);
}

export async function conferir(db: Db, ctx: Ctx, id: string, b: z.infer<typeof conferirSchema>) {
  const { rows: [s] } = await db.query(`SELECT * FROM cash_sessions WHERE id = $1 FOR UPDATE`, [id]);
  if (!s) throw notFound('Turno de caixa');
  if (s.status !== 'fechado') throw new AppError(409, 'SITUACAO_INVALIDA', s.status === 'aberto' ? 'Feche o turno antes de conferir' : 'Turno já conferido');
  if (s.operator_id === ctx.actorId) throw new AppError(422, 'CONFERENCIA_PELO_OPERADOR', 'A conferência é feita por outra pessoa');
  const dif = [Number(s.counted_cash) - Number(s.expected_cash), Number(s.counted_pix) - Number(s.expected_pix), Number(s.counted_card) - Number(s.expected_card)];
  if (dif.some((v) => Math.abs(v) >= 0.005) && !b.observacao)
    throw new AppError(422, 'OBSERVACAO_OBRIGATORIA', 'Turno com diferença: registre a providência na conferência');
  await db.query(`UPDATE cash_sessions SET status = 'conferido', reviewed_by = $2, reviewed_at = now(), review_note = $3 WHERE id = $1`, [id, ator(ctx), b.observacao ?? null]);
  await audit(db, ctx, { entity: 'cash_session', entityId: id, action: 'conferencia', oldStatus: 'fechado', newStatus: 'conferido', reason: b.observacao });
  return obterTurno(db, ctx, id);
}

export async function painel(db: Db, ctx: Ctx, q: z.infer<typeof diaSchema>) {
  const dia = q.data ?? hojeDe(ctx), tz = ctx.timezone;
  const { rows: ss } = await db.query(
    `SELECT s.*, r.name AS caixa FROM cash_sessions s JOIN cash_registers r ON r.id = s.register_id
      WHERE (s.opened_at AT TIME ZONE $2)::date = $1 OR s.status = 'aberto' OR (s.status = 'fechado' AND (s.opened_at AT TIME ZONE $2)::date < $1)
      ORDER BY s.opened_at`, [dia, tz]);
  const turnos = [];
  const tot = { dinheiro: 0, pix: 0, cartao: 0, sangrias: 0, diferenca: 0 };
  for (const s of ss) {
    const x = await saldos(db, s.id);
    const doDia = new Date(s.opened_at).toLocaleDateString('sv-SE', { timeZone: tz }) === dia;
    if (doDia) { tot.dinheiro += x.recebido.dinheiro; tot.pix += x.recebido.pix; tot.cartao += x.recebido.cartao; tot.sangrias += x.sangrias; }
    const diferenca = s.status === 'aberto' ? null
      : r2(Number(s.counted_cash) - Number(s.expected_cash) + Number(s.counted_pix) - Number(s.expected_pix) + Number(s.counted_card) - Number(s.expected_card));
    if (doDia && diferenca) tot.diferenca += diferenca;
    turnos.push({ id: s.id, codigo: s.code, caixa: s.caixa, operador: s.opened_by, situacao: s.status, abertura: s.opened_at, fechamento: s.closed_at,
                  recebido: x.recebido, recebimentos: x.recebimentos, estornos: x.estornos, sangrias: x.sangrias, suprimentos: x.suprimentos,
                  diferenca, justificativa: s.difference_note, de_outro_dia: !doDia, conferido_por: s.reviewed_by });
  }
  const { rows: fora } = await db.query(
    `SELECT f.id, f.amount_expected::float AS valor, f.billed_at, a.protocol, p.name AS paciente,
            (SELECT l.diff->>'forma' FROM audit_logs l WHERE l.entity = 'financial_record' AND l.entity_id = f.id::text AND l.action = 'pagamento' ORDER BY l.created_at DESC LIMIT 1) AS forma
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id
      WHERE f.status = 'particular_pago' AND (f.billed_at AT TIME ZONE $2)::date = $1
        AND NOT EXISTS (SELECT 1 FROM cash_movements m WHERE m.financial_record_id = f.id AND m.kind = 'recebimento'
                          AND NOT EXISTS (SELECT 1 FROM cash_movements e WHERE e.reverses_id = m.id))
      ORDER BY f.billed_at`, [dia, tz]);
  return {
    data: dia,
    totais: { dinheiro: r2(tot.dinheiro), pix: r2(tot.pix), cartao: r2(tot.cartao), total: r2(tot.dinheiro + tot.pix + tot.cartao), sangrias: r2(tot.sangrias),
              diferenca: r2(tot.diferenca), turnos_abertos: turnos.filter((t) => t.situacao === 'aberto').length,
              a_conferir: turnos.filter((t) => t.situacao === 'fechado').length },
    turnos,
    fora_do_caixa: fora.map((f: any) => ({ id: f.id, valor: f.valor, atendimento: f.protocol, paciente: f.paciente, forma: f.forma, em: f.billed_at })),
  };
}

export async function aReceber(db: Db) {
  const { rows } = await db.query(
    `SELECT f.id, f.amount_expected::float AS valor, a.protocol, a.start_at, a.status::text AS situacao, p.name AS paciente, p.medical_record, pr.name AS procedimento
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id
      WHERE f.status = 'particular_pendente' AND a.status NOT IN ('cancelado') ORDER BY a.start_at LIMIT 200`);
  return { pendentes: rows.map((r: any) => ({ id: r.id, valor: r.valor, atendimento: r.protocol, inicio: r.start_at, situacao: r.situacao,
    paciente: r.paciente, prontuario: r.medical_record, procedimento: r.procedimento })) };
}
