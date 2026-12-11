/**
 * Comissões de equipe e parceiros (ADR-093).
 *  - Comissionado: funcionário (recepção, comercial) ou parceiro não médico (empresa, corretora, agência). Parceiro pode
 *    ter código de indicação (o bot do WhatsApp atribui por ele) e o fornecedor para o título. Médico não recebe por
 *    encaminhar paciente (Código de Ética Médica): o repasse do médico é o honorário (ADR-080).
 *  - Regra por comissionado, com procedimento opcional e vigência: % do recebido (até 50%) ou valor fixo por venda paga.
 *    Vale a mais específica (procedimento > geral) e, entre iguais, a de vigência mais recente até a data do atendimento.
 *  - A conta particular (sem convênio) é atribuída a um comissionado: venda (recepção) ou indicação (código). Uma conta,
 *    um comissionado; tirar a atribuição só antes de a comissão ser apurada.
 *  - Apuração do mês: o recebido até o fim do mês menos o já apurado (estorno do pagamento vira desconto). Parceiro →
 *    título em contas a pagar (categoria serviços, documento COM-AAAA-MM, com retenções se PJ). Funcionário → extrato
 *    para a folha (a comissão de CLT entra no salário, com INSS e FGTS), marcado como lançado na folha.
 *  - Cancelar (admin): cancela o título ainda aberto e devolve as contas para a próxima apuração. Título pago ou extrato
 *    já lançado na folha → 409.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { cancelarTitulo, lancarTitulo, retencoesSchema } from './contasPagar.js';

const r2 = (v: number) => Math.round(v * 100) / 100;
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const fimDoMes = (c: string) => { const [a, m] = c.split('-').map(Number); return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10); };
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const competencia = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use AAAA-MM');
const mmaa = (c: string) => `${c.slice(5)}/${c.slice(0, 4)}`;
const brl = (v: number) => `R$ ${v.toFixed(2).replace('.', ',')}`;
const codigo = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3,20}$/, 'Código de 3 a 20 letras ou números');

export const comissionadoSchema = z.object({
  nome: z.string().trim().min(2).max(120),
  tipo: z.enum(['funcionario', 'parceiro']),
  codigo_indicacao: codigo.optional(),
  fornecedor_id: z.string().uuid().optional(),
  observacao: z.string().trim().max(300).optional(),
}).refine((b) => b.tipo === 'parceiro' || !b.fornecedor_id, { message: 'Fornecedor só para parceiro', path: ['fornecedor_id'] });
export const editarComissionadoSchema = z.object({
  nome: z.string().trim().min(2).max(120).optional(),
  codigo_indicacao: codigo.nullable().optional(),
  fornecedor_id: z.string().uuid().nullable().optional(),
  ativo: z.boolean().optional(),
  observacao: z.string().trim().max(300).nullable().optional(),
}).refine((b) => Object.keys(b).length > 0, { message: 'Nada para alterar' });
export const regraSchema = z.object({
  comissionado_id: z.string().uuid(),
  procedimento_id: z.string().uuid().optional(),
  tipo: z.enum(['percentual', 'fixo']),
  valor: z.number().positive().max(100_000).multipleOf(0.01),
  vigencia: dia,
  observacao: z.string().trim().max(300).optional(),
}).refine((r) => r.tipo !== 'percentual' || r.valor <= 50, { message: 'Percentual de até 50', path: ['valor'] });
export const encerrarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });
export const atribuirSchema = z.object({
  protocolo: z.string().trim().min(3).max(40).optional(),
  registro_id: z.string().uuid().optional(),
  comissionado_id: z.string().uuid().optional(),
  codigo_indicacao: codigo.optional(),
  observacao: z.string().trim().max(300).optional(),
}).refine((b) => !!b.protocolo !== !!b.registro_id, { message: 'Informe o protocolo ou o registro_id', path: ['protocolo'] })
  .refine((b) => !!b.comissionado_id !== !!b.codigo_indicacao, { message: 'Informe o comissionado_id ou o codigo_indicacao', path: ['comissionado_id'] });
export const listaAtribuicoesSchema = z.object({ comissionado_id: z.string().uuid().optional(), de: dia.optional(), ate: dia.optional() });
export const previaSchema = z.object({ competencia });
export const apurarSchema = z.object({
  competencia,
  vencimento: dia.optional(),                                            // obrigatório se houver parceiro (título)
  comissionados: z.array(z.string().uuid()).min(1).max(500).optional(),
  retencoes: retencoesSchema.optional(),                                 // parceiro PJ: IRRF, CSRF, ISS… sobre o bruto
});
export const listaApuracoesSchema = z.object({ competencia: competencia.optional(), comissionado_id: z.string().uuid().optional() });

// ------------------------------------------------------------------ comissionados e regras
const visaoComissionado = (a: any) => ({
  id: a.id, nome: a.name, tipo: a.kind, codigo_indicacao: a.referral_code, fornecedor: a.supplier_id ? { id: a.supplier_id, nome: a.fornecedor } : null,
  ativo: a.active, observacao: a.note, criado_por: a.created_by, criado_em: a.created_at,
  regras: (a.regras ?? []).map(visaoRegra), contas_atribuidas: a.contas ?? 0,
});
const descRegra = (r: any) => `${r.kind === 'percentual' ? `${String(r.value).replace('.', ',')}% do recebido` : `${brl(r.value)} por venda paga`}${r.procedimento ? ` · ${r.procedimento}` : ''}`;
const visaoRegra = (r: any) => ({ id: r.id, procedimento_id: r.procedure_id, procedimento: r.procedimento ?? null, tipo: r.kind, valor: Number(r.value), vigencia: r.valid_from,
                                  ativa: r.active, descricao: descRegra(r), observacao: r.note, criada_por: r.created_by, encerrada_em: r.ended_at });
const REGRA_SELECT = `SELECT r.id, r.agent_id, r.procedure_id, r.kind, r.value::float AS value, to_char(r.valid_from, 'YYYY-MM-DD') AS valid_from, r.active, r.note,
                             r.created_by, r.ended_at, pr.name AS procedimento
                        FROM commission_rules r LEFT JOIN procedures pr ON pr.id = r.procedure_id`;

export async function listarComissionados(db: Db) {
  const { rows } = await db.query(
    `SELECT a.*, s.name AS fornecedor,
            (SELECT count(*)::int FROM commission_attributions t WHERE t.agent_id = a.id AND t.removed_at IS NULL) AS contas,
            coalesce((SELECT json_agg(r ORDER BY r.active DESC, r.valid_from DESC) FROM (${REGRA_SELECT} WHERE r.agent_id = a.id) r), '[]') AS regras
       FROM commission_agents a LEFT JOIN suppliers s ON s.id = a.supplier_id ORDER BY a.active DESC, a.name`);
  return { comissionados: rows.map(visaoComissionado) };
}
async function umComissionado(db: Db, id: string) {
  const { comissionados } = await listarComissionados(db);
  const a = comissionados.find((x) => x.id === id);
  if (!a) throw notFound('Comissionado');
  return a;
}
const repetido = (e: any) => {
  if (e?.code !== '23505') throw e;
  if (String(e.constraint).includes('codigo')) throw new AppError(409, 'CODIGO_JA_USADO', 'Esse código de indicação já é de outro comissionado');
  throw new AppError(409, 'COMISSIONADO_JA_EXISTE', 'Já há comissionado com esse nome');
};
async function fornecedor(db: Db, id: string | null | undefined) {
  if (id && !(await db.query(`SELECT 1 FROM suppliers WHERE id = $1`, [id])).rowCount) throw notFound('Fornecedor');
}

export async function criarComissionado(db: Db, ctx: Ctx, b: z.infer<typeof comissionadoSchema>) {
  await fornecedor(db, b.fornecedor_id);
  await db.query('SAVEPOINT com_ag');
  const { rows: [a] } = await db.query(
    `INSERT INTO commission_agents (tenant_id, name, kind, referral_code, supplier_id, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ctx.tenantId, b.nome, b.tipo, b.codigo_indicacao ?? null, b.fornecedor_id ?? null, b.observacao ?? null, ator(ctx)])
    .catch(async (e) => { await db.query('ROLLBACK TO SAVEPOINT com_ag'); return repetido(e); });
  await audit(db, ctx, { entity: 'commission_agent', entityId: a.id, action: 'inclusao', diff: { nome: b.nome, tipo: b.tipo, codigo: b.codigo_indicacao ?? null } });
  return umComissionado(db, a.id);
}

export async function editarComissionado(db: Db, ctx: Ctx, id: string, b: z.infer<typeof editarComissionadoSchema>) {
  const { rows: [a] } = await db.query(`SELECT * FROM commission_agents WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw notFound('Comissionado');
  if (b.fornecedor_id && a.kind !== 'parceiro') throw new AppError(422, 'FORNECEDOR_SO_PARCEIRO', 'Fornecedor só para parceiro');
  await fornecedor(db, b.fornecedor_id);
  const sets: string[] = [], vals: unknown[] = [id];
  const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (b.nome !== undefined) set('name', b.nome);
  if (b.codigo_indicacao !== undefined) set('referral_code', b.codigo_indicacao);
  if (b.fornecedor_id !== undefined) set('supplier_id', b.fornecedor_id);
  if (b.ativo !== undefined) set('active', b.ativo);
  if (b.observacao !== undefined) set('note', b.observacao);
  await db.query('SAVEPOINT com_ed');
  await db.query(`UPDATE commission_agents SET ${sets.join(', ')} WHERE id = $1`, vals)
    .catch(async (e) => { await db.query('ROLLBACK TO SAVEPOINT com_ed'); return repetido(e); });
  await audit(db, ctx, { entity: 'commission_agent', entityId: id, action: 'alteracao', diff: b });
  return umComissionado(db, id);
}

export async function criarRegra(db: Db, ctx: Ctx, b: z.infer<typeof regraSchema>) {
  const { rows: [a] } = await db.query(`SELECT name FROM commission_agents WHERE id = $1`, [b.comissionado_id]);
  if (!a) throw notFound('Comissionado');
  if (b.procedimento_id && !(await db.query(`SELECT 1 FROM procedures WHERE id = $1`, [b.procedimento_id])).rowCount) throw notFound('Procedimento');
  const { rows: [r] } = await db.query(
    `INSERT INTO commission_rules (tenant_id, agent_id, procedure_id, kind, value, valid_from, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
    [ctx.tenantId, b.comissionado_id, b.procedimento_id ?? null, b.tipo, b.valor, b.vigencia, b.observacao ?? null, ator(ctx)]);
  if (!r) throw new AppError(409, 'REGRA_JA_EXISTE', 'Já há regra ativa para esse comissionado e procedimento com a mesma vigência: encerre-a antes');
  const { rows: [n] } = await db.query(`${REGRA_SELECT} WHERE r.id = $1`, [r.id]);
  await audit(db, ctx, { entity: 'commission_rule', entityId: r.id, action: 'regra_comissao', diff: { comissionado: a.name, regra: descRegra(n), vigencia: b.vigencia } });
  return visaoRegra(n);
}

export async function encerrarRegra(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarSchema>) {
  const { rows: [r] } = await db.query(`${REGRA_SELECT} WHERE r.id = $1 FOR UPDATE OF r`, [id]);
  if (!r) throw notFound('Regra de comissão');
  if (!r.active) throw new AppError(409, 'REGRA_ENCERRADA', 'A regra já foi encerrada');
  await db.query(`UPDATE commission_rules SET active = false, ended_by = $2, ended_at = now(), note = coalesce(note || ' · ', '') || $3 WHERE id = $1`,
                 [id, ator(ctx), `Encerrada: ${b.motivo}`]);
  await audit(db, ctx, { entity: 'commission_rule', entityId: id, action: 'regra_comissao_encerrada', reason: b.motivo, diff: { regra: descRegra(r) } });
  const { rows: [n] } = await db.query(`${REGRA_SELECT} WHERE r.id = $1`, [id]);
  return visaoRegra(n);
}

// ------------------------------------------------------------------ atribuição
const ATRIB_SELECT = `
  SELECT t.id, t.source, t.note, t.created_by, t.created_at, t.removed_by, t.removed_at, t.removed_reason, t.agent_id, ag.name AS comissionado, ag.kind,
         f.id AS conta_id, f.status::text AS conta_status, f.amount_expected::float AS valor, a.protocol, p.name AS paciente, pr.name AS procedimento,
         to_char((a.start_at AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS data,
         EXISTS (SELECT 1 FROM commission_items x WHERE x.financial_record_id = f.id AND x.active) AS apurada
    FROM commission_attributions t JOIN commission_agents ag ON ag.id = t.agent_id JOIN financial_records f ON f.id = t.financial_record_id
    JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id`;
const visaoAtrib = (t: any) => ({
  id: t.id, origem: t.source, comissionado_id: t.agent_id, comissionado: t.comissionado, tipo: t.kind, conta_id: t.conta_id, protocolo: t.protocol,
  data: t.data, paciente: t.paciente, procedimento: t.procedimento, valor: t.valor, conta_paga: t.conta_status === 'particular_pago', apurada: t.apurada,
  observacao: t.note, por: t.created_by, em: t.created_at,
  removida: t.removed_at ? { por: t.removed_by, em: t.removed_at, motivo: t.removed_reason } : null,
});

export async function atribuir(db: Db, ctx: Ctx, b: z.infer<typeof atribuirSchema>) {
  const { rows: [f] } = await db.query(
    `SELECT f.id, f.insurer_id, f.status::text AS status, a.protocol FROM financial_records f JOIN appointments a ON a.id = f.appointment_id
      WHERE ${b.registro_id ? 'f.id = $1' : 'a.protocol = $1'} ORDER BY f.created_at DESC LIMIT 1 FOR UPDATE OF f`, [b.registro_id ?? b.protocolo!.toUpperCase()]);
  if (!f) throw notFound('Conta do atendimento');
  if (f.insurer_id) throw new AppError(422, 'SO_PARTICULAR', 'Comissão só sobre atendimento particular (sem convênio)');
  if (f.status === 'cancelado') throw new AppError(422, 'CONTA_CANCELADA', 'A conta do atendimento está cancelada');
  const { rows: [ag] } = await db.query(
    `SELECT id, name, kind, active FROM commission_agents WHERE ${b.comissionado_id ? 'id = $1' : 'referral_code = $1'}`, [b.comissionado_id ?? b.codigo_indicacao]);
  if (!ag) throw b.codigo_indicacao ? new AppError(404, 'CODIGO_INVALIDO', 'Código de indicação não encontrado') : notFound('Comissionado');
  if (!ag.active) throw new AppError(422, 'COMISSIONADO_INATIVO', 'Comissionado inativo');
  const { rows: [ja] } = await db.query(`SELECT t.id, ag.name FROM commission_attributions t JOIN commission_agents ag ON ag.id = t.agent_id
                                          WHERE t.financial_record_id = $1 AND t.removed_at IS NULL`, [f.id]);
  if (ja) throw new AppError(409, 'CONTA_JA_ATRIBUIDA', `Esse atendimento já está atribuído a ${ja.name}`);
  const origem = b.codigo_indicacao ? 'indicacao' : ag.kind === 'parceiro' ? 'indicacao' : 'venda';
  const { rows: [t] } = await db.query(
    `INSERT INTO commission_attributions (tenant_id, financial_record_id, agent_id, source, note, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, f.id, ag.id, origem, b.observacao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'commission_attribution', entityId: t.id, action: 'atribuicao_comissao', diff: { protocolo: f.protocol, comissionado: ag.name, origem } });
  const { rows: [n] } = await db.query(`${ATRIB_SELECT} WHERE t.id = $2`, [ctx.timezone, t.id]);
  return visaoAtrib(n);
}

export async function listarAtribuicoes(db: Db, ctx: Ctx, q: z.infer<typeof listaAtribuicoesSchema>) {
  const { rows } = await db.query(
    `${ATRIB_SELECT} WHERE t.removed_at IS NULL AND ($2::uuid IS NULL OR t.agent_id = $2)
        AND ($3::date IS NULL OR (a.start_at AT TIME ZONE $1)::date >= $3) AND ($4::date IS NULL OR (a.start_at AT TIME ZONE $1)::date <= $4)
      ORDER BY a.start_at DESC LIMIT 500`, [ctx.timezone, q.comissionado_id ?? null, q.de ?? null, q.ate ?? null]);
  return { atribuicoes: rows.map(visaoAtrib) };
}

export async function removerAtribuicao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarSchema>) {
  const { rows: [t] } = await db.query(`${ATRIB_SELECT} WHERE t.id = $2 FOR UPDATE OF t`, [ctx.timezone, id]);
  if (!t) throw notFound('Atribuição');
  if (t.removed_at) throw new AppError(409, 'ATRIBUICAO_REMOVIDA', 'A atribuição já foi removida');
  if (t.apurada) throw new AppError(409, 'COMISSAO_JA_APURADA', 'A comissão desse atendimento já foi apurada: cancele a apuração antes');
  await db.query(`UPDATE commission_attributions SET removed_by = $2, removed_at = now(), removed_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'commission_attribution', entityId: id, action: 'atribuicao_removida', reason: b.motivo, diff: { protocolo: t.protocol, comissionado: t.comissionado } });
  return { id, removida: true };
}

// ------------------------------------------------------------------ apuração
type Item = { conta_id: string; protocolo: string; data: string; paciente: string; procedimento: string; base_valor: number; valor: number;
              regra_id: string; regra: string; estorno: boolean };

async function calcular(db: Db, ctx: Ctx, comp: string, ags: string[] | null) {
  const fim = fimDoMes(comp);
  const { rows: regras } = await db.query(`${REGRA_SELECT} WHERE r.active AND ($1::uuid[] IS NULL OR r.agent_id = ANY($1))`, [ags]);
  // contas atribuídas (a atribuição só é removida antes da apuração, então as removidas não têm o que descontar)
  const { rows } = await db.query(
    `SELECT f.id, ag.id AS agent_id, ag.name AS comissionado, ag.kind, a.procedure_id, a.protocol, p.name AS paciente, pr.name AS procedimento,
            to_char((a.start_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS data,
            CASE WHEN f.status = 'particular_pago' AND (f.billed_at AT TIME ZONE $2)::date <= $1 THEN f.amount_expected ELSE 0 END::float AS recebido,
            coalesce((SELECT sum(x.base_amount) FROM commission_items x WHERE x.financial_record_id = f.id AND x.active), 0)::float AS apurado,
            (SELECT x.rule_id FROM commission_items x WHERE x.financial_record_id = f.id AND x.active ORDER BY x.id LIMIT 1) AS regra_apurada
       FROM commission_attributions t JOIN commission_agents ag ON ag.id = t.agent_id JOIN financial_records f ON f.id = t.financial_record_id
       JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id
      WHERE t.removed_at IS NULL AND ($3::uuid[] IS NULL OR ag.id = ANY($3))
      ORDER BY ag.name, a.start_at`, [fim, ctx.timezone, ags]);
  const itens = new Map<string, Item[]>(), nomes = new Map<string, { nome: string; tipo: string }>(), semRegra: any[] = [];
  for (const c of rows) {
    const base = r2(c.recebido - c.apurado);
    if (Math.abs(base) < 0.005) continue;
    nomes.set(c.agent_id, { nome: c.comissionado, tipo: c.kind });
    // estorno: desconta pela mesma regra do que foi pago; senão a regra vigente na data do atendimento
    let r: any = base < 0 ? (await db.query(`${REGRA_SELECT} WHERE r.id = $1`, [c.regra_apurada])).rows[0] : null;
    if (!r) {
      let nota = -1;
      for (const x of regras) {
        if (x.agent_id !== c.agent_id || x.valid_from > c.data || (x.procedure_id && x.procedure_id !== c.procedure_id)) continue;
        const n = x.procedure_id ? 1 : 0;
        if (n > nota || (n === nota && x.valid_from > r.valid_from)) { r = x; nota = n; }
      }
    }
    if (!r) { semRegra.push({ comissionado_id: c.agent_id, comissionado: c.comissionado, conta_id: c.id, protocolo: c.protocol, data: c.data, procedimento: c.procedimento }); continue; }
    const valor = r2(r.kind === 'fixo' ? Math.sign(base) * r.value : base * r.value / 100);
    const lista = itens.get(c.agent_id) ?? [];
    lista.push({ conta_id: c.id, protocolo: c.protocol, data: c.data, paciente: c.paciente, procedimento: c.procedimento, base_valor: base, valor,
                 regra_id: r.id, regra: descRegra(r), estorno: base < 0 });
    itens.set(c.agent_id, lista);
  }
  const lista = [...itens.entries()].map(([id, its]) => ({
    comissionado_id: id, comissionado: nomes.get(id)!.nome, tipo: nomes.get(id)!.tipo, destino: nomes.get(id)!.tipo === 'parceiro' ? 'contas_pagar' : 'folha',
    vendas: its.length, recebido: r2(its.reduce((s, i) => s + i.base_valor, 0)), total: r2(its.reduce((s, i) => s + i.valor, 0)), itens: its,
  })).sort((a, b) => a.comissionado.localeCompare(b.comissionado));
  return { lista, semRegra };
}

export async function previa(db: Db, ctx: Ctx, q: z.infer<typeof previaSchema>) {
  const { lista, semRegra } = await calcular(db, ctx, q.competencia, null);
  const { rows: ja } = await db.query(`SELECT agent_id, id, total::float AS total FROM commission_statements WHERE competence = $1 AND status = 'fechado'`, [q.competencia]);
  const ags = lista.map((p) => ({ ...p, apuracao_do_mes: ja.find((x: any) => x.agent_id === p.comissionado_id) ?? null }));
  return { competencia: q.competencia, comissionados: ags, total: r2(ags.reduce((s, p) => s + p.total, 0)), sem_regra: semRegra };
}

export async function apurar(db: Db, ctx: Ctx, b: z.infer<typeof apurarSchema>) {
  if (b.competencia > hojeDe(ctx).slice(0, 7)) throw new AppError(422, 'COMPETENCIA_FUTURA', 'Só se apura competência já iniciada');
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('comissoes:' || $1))`, [ctx.tenantId]);
  const { lista } = await calcular(db, ctx, b.competencia, b.comissionados ?? null);
  const { rows: ja } = await db.query(`SELECT s.agent_id, ag.name FROM commission_statements s JOIN commission_agents ag ON ag.id = s.agent_id
                                        WHERE s.competence = $1 AND s.status = 'fechado' AND ($2::uuid[] IS NULL OR s.agent_id = ANY($2)) ORDER BY ag.name`,
                                      [b.competencia, b.comissionados ?? null]);
  const jaApurados = new Set(ja.map((x: any) => x.agent_id));
  if (b.comissionados?.some((p) => jaApurados.has(p)))
    throw new AppError(409, 'APURACAO_JA_FECHADA', `Já há apuração de ${mmaa(b.competencia)} para esse comissionado: cancele-a antes`);
  const pagar = lista.filter((p) => !jaApurados.has(p.comissionado_id) && p.total > 0);
  if (pagar.some((p) => p.destino === 'contas_pagar') && !b.vencimento)
    throw new AppError(422, 'INFORME_O_VENCIMENTO', 'Informe o vencimento do título dos parceiros');
  const criadas: any[] = [];
  for (const p of pagar) {
    let payable: string | null = null, liquido = p.total;
    if (p.destino === 'contas_pagar') {
      const { rows: [ag] } = await db.query(`SELECT supplier_id FROM commission_agents WHERE id = $1`, [p.comissionado_id]);
      const t = await lancarTitulo(db, ctx, { descricao: `Comissão ${mmaa(b.competencia)} · ${p.comissionado}`, categoria: 'servicos',
                                              fornecedor_id: ag.supplier_id ?? undefined, documento: `COM-${b.competencia}`, valor: p.total,
                                              vencimento: b.vencimento!, parcelas: 1, retencoes: b.retencoes });
      payable = t.titulos[0].id; liquido = t.titulos[0].valor;
    }
    const { rows: [s] } = await db.query(
      `INSERT INTO commission_statements (tenant_id, agent_id, competence, total, item_count, destination, due_date, payable_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [ctx.tenantId, p.comissionado_id, b.competencia, p.total, p.itens.length, p.destino, payable ? b.vencimento : null, payable, ator(ctx)]);
    await db.query(
      `INSERT INTO commission_items (tenant_id, statement_id, financial_record_id, rule_id, base_amount, amount)
       SELECT $1, $2, x.conta, x.regra, x.base_valor, x.valor FROM jsonb_to_recordset($3::jsonb) AS x(conta uuid, regra uuid, base_valor numeric, valor numeric)`,
      [ctx.tenantId, s.id, JSON.stringify(p.itens.map((i) => ({ conta: i.conta_id, regra: i.regra_id, base_valor: i.base_valor, valor: i.valor })))]);
    await audit(db, ctx, { entity: 'commission_statement', entityId: s.id, action: 'apuracao_comissoes', newStatus: 'fechado',
                           diff: { comissionado: p.comissionado, competencia: b.competencia, vendas: p.itens.length, total: p.total.toFixed(2), destino: p.destino, titulo: payable } });
    criadas.push({ id: s.id, comissionado_id: p.comissionado_id, comissionado: p.comissionado, destino: p.destino, vendas: p.itens.length, total: p.total,
                   titulo_id: payable, liquido });
  }
  return { competencia: b.competencia, apuracoes: criadas, total: r2(criadas.reduce((s, c) => s + c.total, 0)),
           sem_valor: lista.filter((p) => !jaApurados.has(p.comissionado_id) && p.total <= 0).map((p) => ({ comissionado: p.comissionado, total: p.total })),
           ja_apurados: ja.map((x: any) => x.name) };
}

const APURACAO_SELECT = `
  SELECT s.*, s.total::float AS total_f, to_char(s.due_date, 'YYYY-MM-DD') AS vencimento, ag.name AS comissionado, ag.kind,
         t.status AS titulo_status, to_char(t.paid_on, 'YYYY-MM-DD') AS pago_em
    FROM commission_statements s JOIN commission_agents ag ON ag.id = s.agent_id LEFT JOIN payables t ON t.id = s.payable_id`;
const visaoApuracao = (s: any) => ({
  id: s.id, comissionado_id: s.agent_id, comissionado: s.comissionado, tipo: s.kind, competencia: s.competence, total: s.total_f, vendas: s.item_count,
  destino: s.destination, vencimento: s.vencimento,
  situacao: s.status === 'cancelado' ? 'cancelada' : s.destination === 'folha' ? (s.payroll_at ? 'lancada_na_folha' : 'a_lancar_na_folha')
    : s.titulo_status === 'pago' ? 'paga' : s.titulo_status === 'cancelado' ? 'titulo_cancelado' : 'a_pagar',
  titulo: s.payable_id ? { id: s.payable_id, situacao: s.titulo_status, pago_em: s.pago_em } : null,
  folha: s.payroll_at ? { por: s.payroll_by, em: s.payroll_at } : null,
  apurada_por: s.created_by, apurada_em: s.created_at, cancelada_por: s.canceled_by, cancelada_em: s.canceled_at, motivo_cancelamento: s.cancel_reason,
});

export async function listarApuracoes(db: Db, q: z.infer<typeof listaApuracoesSchema>) {
  const { rows } = await db.query(`${APURACAO_SELECT} WHERE ($1::text IS NULL OR s.competence = $1) AND ($2::uuid IS NULL OR s.agent_id = $2)
                                    ORDER BY s.competence DESC, ag.name, s.created_at DESC LIMIT 500`, [q.competencia ?? null, q.comissionado_id ?? null]);
  return { apuracoes: rows.map(visaoApuracao) };
}

export async function obterApuracao(db: Db, ctx: Ctx, id: string) {
  const { rows: [s] } = await db.query(`${APURACAO_SELECT} WHERE s.id = $1`, [id]);
  if (!s) throw notFound('Apuração de comissões');
  const { rows } = await db.query(
    `SELECT x.base_amount::float AS base_valor, x.amount::float AS valor, a.protocol AS protocolo, to_char((a.start_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS data,
            p.name AS paciente, pr.name AS procedimento, r.kind, r.value::float AS value, rp.name AS procedimento_regra
       FROM commission_items x JOIN financial_records f ON f.id = x.financial_record_id JOIN appointments a ON a.id = f.appointment_id
       JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id
       JOIN commission_rules r ON r.id = x.rule_id LEFT JOIN procedures rp ON rp.id = r.procedure_id
      WHERE x.statement_id = $1 ORDER BY a.start_at`, [id, ctx.timezone]);
  return { ...visaoApuracao(s), itens: rows.map((i: any) => ({ protocolo: i.protocolo, data: i.data, paciente: i.paciente, procedimento: i.procedimento,
    base_valor: i.base_valor, valor: i.valor, estorno: i.base_valor < 0, regra: descRegra({ kind: i.kind, value: i.value, procedimento: i.procedimento_regra }) })) };
}

export async function lancarNaFolha(db: Db, ctx: Ctx, id: string) {
  const { rows: [s] } = await db.query(`${APURACAO_SELECT} WHERE s.id = $1 FOR UPDATE OF s`, [id]);
  if (!s) throw notFound('Apuração de comissões');
  if (s.destination !== 'folha') throw new AppError(422, 'NAO_E_FOLHA', 'A comissão do parceiro é paga pelo título em contas a pagar');
  if (s.status === 'cancelado') throw new AppError(409, 'APURACAO_CANCELADA', 'A apuração foi cancelada');
  if (s.payroll_at) throw new AppError(409, 'JA_LANCADA_NA_FOLHA', 'Já foi lançada na folha');
  await db.query(`UPDATE commission_statements SET payroll_at = now(), payroll_by = $2 WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'commission_statement', entityId: id, action: 'comissao_lancada_folha', diff: { comissionado: s.comissionado, competencia: s.competence, total: s.total_f.toFixed(2) } });
  return obterApuracao(db, ctx, id);
}

export async function cancelarApuracao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarSchema>) {
  const { rows: [s] } = await db.query(`${APURACAO_SELECT} WHERE s.id = $1 FOR UPDATE OF s`, [id]);
  if (!s) throw notFound('Apuração de comissões');
  if (s.status === 'cancelado') throw new AppError(409, 'APURACAO_CANCELADA', 'A apuração já foi cancelada');
  if (s.titulo_status === 'pago') throw new AppError(409, 'COMISSAO_PAGA', `O título da comissão já foi pago em ${s.pago_em}: lance a diferença na próxima apuração`);
  if (s.payroll_at) throw new AppError(409, 'JA_LANCADA_NA_FOLHA', 'A comissão já foi lançada na folha: corrija na próxima apuração');
  if (s.titulo_status === 'aberto') await cancelarTitulo(db, ctx, s.payable_id, { motivo: `Apuração de comissões cancelada: ${b.motivo}`.slice(0, 300) });
  await db.query(`UPDATE commission_items SET active = false WHERE statement_id = $1`, [id]);
  await db.query(`UPDATE commission_statements SET status = 'cancelado', canceled_by = $2, canceled_at = now(), cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'commission_statement', entityId: id, action: 'apuracao_comissoes_cancelada', oldStatus: 'fechado', newStatus: 'cancelado', reason: b.motivo,
                         diff: { comissionado: s.comissionado, competencia: s.competence, total: s.total_f.toFixed(2) } });
  return obterApuracao(db, ctx, id);
}
