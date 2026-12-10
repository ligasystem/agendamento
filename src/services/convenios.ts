/**
 * Cadastro de convênios pelo painel (faturamento/admin): convênios e o SUS, planos e a tabela de cobertura por
 * procedimento. A regra geral do convênio (sem plano) vale para todos os planos; o plano pode ter regra própria, que
 * tem precedência e pode ser removida para voltar a seguir a geral. O "Particular" é fixo e não se edita aqui.
 * Desativar um convênio bloqueia novos agendamentos com ele (o financeiro recusa convênio inativo).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { cnpjValido } from './compras.js';

const nome = z.string().trim().min(2).max(120);
const ans = z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => /^\d{6}$/.test(v), 'registro ANS com 6 dígitos');
export const convenioSchema = z.object({
  nome,
  tipo: z.enum(['convenio', 'sus']).default('convenio'),
  ans: ans.optional(),
  planos: z.array(nome).max(50).default([]),
});
const codigoTiss = z.string().trim().min(1).max(14);   // código do hospital na operadora (TISS); sem ele vai o CNPJ
const cnpj = z.string().transform((v) => v.replace(/\D/g, '')).refine(cnpjValido, 'CNPJ inválido');   // tomador da NFS-e (ADR-087)
export const convenioUpdateSchema = z.object({ nome: nome.optional(), ans: ans.nullable().optional(), ativo: z.boolean().optional(),
                                               codigo_prestador: codigoTiss.nullable().optional(), cnpj: cnpj.nullable().optional() });
export const planoSchema = z.object({ nome });
export const coberturaQuerySchema = z.object({ plano_id: z.string().uuid().optional() });
const regra = z.object({
  procedimento_id: z.string().uuid(),
  seguir_geral: z.literal(true).optional(),                        // só em plano: remove a regra própria
  coberto: z.boolean().default(true),
  exige_autorizacao: z.boolean().default(false),
  prazo_autorizacao_dias: z.number().int().min(0).max(60).default(0),
  coparticipacao: z.number().min(0).max(100_000).multipleOf(0.01).default(0),
  valor: z.number().min(0).max(10_000_000).multipleOf(0.01).nullable().optional(),   // valor negociado; vazio = preço particular
  obs: z.string().trim().max(200).optional(),
});
export const coberturaSchema = z.object({
  plano_id: z.string().uuid().nullable().default(null),
  regras: z.array(regra).min(1).max(500)
    .refine((r) => new Set(r.map((x) => x.procedimento_id)).size === r.length, 'procedimento repetido'),
});

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

async function obterConvenio(db: Db, id: string, lock = false) {
  const { rows: [i] } = await db.query(`SELECT * FROM insurers WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!i) throw notFound('Convênio');
  return i;
}
const editavel = (i: any) => {
  if (i.kind === 'particular') throw new AppError(422, 'CONVENIO_PARTICULAR', 'O Particular é fixo: o preço vem do cadastro do procedimento');
};
async function nomeLivre(db: Db, n: string, exceto: string | null) {
  if ((await db.query(`SELECT 1 FROM insurers WHERE lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2)`, [n, exceto])).rowCount)
    throw new AppError(409, 'CONVENIO_JA_EXISTE', `Já existe um convênio chamado ${n}`);
}
async function planoLivre(db: Db, insurerId: string, n: string, exceto: string | null) {
  if ((await db.query(`SELECT 1 FROM insurance_plans WHERE insurer_id = $1 AND lower(name) = lower($2) AND ($3::uuid IS NULL OR id <> $3)`,
                      [insurerId, n, exceto])).rowCount) throw new AppError(409, 'PLANO_JA_EXISTE', `Esse convênio já tem o plano ${n}`);
}

export async function listarConvenios(db: Db) {
  const { rows } = await db.query(
    `SELECT i.id, i.name AS nome, i.kind AS tipo, i.ans_code AS ans, i.tiss_provider_code AS codigo_prestador, i.cnpj, i.active AS ativo,
            coalesce((SELECT json_agg(json_build_object('id', pl.id, 'nome', pl.name) ORDER BY pl.name) FROM insurance_plans pl WHERE pl.insurer_id = i.id), '[]') AS planos,
            (SELECT count(*) FROM coverage_rules r WHERE r.insurer_id = i.id AND r.covered)::int AS procedimentos_cobertos,
            (SELECT count(*) FROM patients p WHERE p.insurer_id = i.id)::int AS pacientes
       FROM insurers i ORDER BY i.kind = 'particular' DESC, i.active DESC, i.name`);
  return { convenios: rows };
}

export async function criarConvenio(db: Db, ctx: Ctx, b: z.infer<typeof convenioSchema>) {
  await nomeLivre(db, b.nome, null);
  if (b.tipo === 'sus' && (await db.query(`SELECT 1 FROM insurers WHERE kind = 'sus' AND active`)).rowCount)
    throw new AppError(409, 'SUS_JA_CADASTRADO', 'O SUS já está cadastrado');
  if (new Set(b.planos.map((p) => p.toLowerCase())).size !== b.planos.length) throw new AppError(400, 'PLANO_REPETIDO', 'Plano repetido');
  const { rows: [i] } = await db.query(`INSERT INTO insurers (tenant_id, name, ans_code, kind) VALUES ($1,$2,$3,$4) RETURNING id`,
                                       [ctx.tenantId, b.nome, b.ans ?? null, b.tipo]);
  for (const p of b.planos) await db.query(`INSERT INTO insurance_plans (tenant_id, insurer_id, name) VALUES ($1,$2,$3)`, [ctx.tenantId, i.id, p]);
  await audit(db, ctx, { entity: 'insurer', entityId: i.id, action: 'cadastro', newStatus: 'ativo', diff: b });
  return (await listarConvenios(db)).convenios.find((c: any) => c.id === i.id);
}

export async function atualizarConvenio(db: Db, ctx: Ctx, id: string, b: z.infer<typeof convenioUpdateSchema>) {
  const i = await obterConvenio(db, id, true);
  editavel(i);
  if (b.nome) await nomeLivre(db, b.nome, id);
  if (b.ativo === true && !i.active && i.kind === 'sus' && (await db.query(`SELECT 1 FROM insurers WHERE kind = 'sus' AND active`)).rowCount)
    throw new AppError(409, 'SUS_JA_CADASTRADO', 'Já há outro SUS ativo');
  const novo = { nome: b.nome ?? i.name, ans: b.ans === undefined ? i.ans_code : b.ans, ativo: b.ativo ?? i.active,
                 codigo_prestador: b.codigo_prestador === undefined ? i.tiss_provider_code : b.codigo_prestador,
                 cnpj: b.cnpj === undefined ? i.cnpj : b.cnpj };
  await db.query(`UPDATE insurers SET name = $2, ans_code = $3, active = $4, tiss_provider_code = $5, cnpj = $6 WHERE id = $1`,
                 [id, novo.nome, novo.ans, novo.ativo, novo.codigo_prestador, novo.cnpj]);
  await audit(db, ctx, { entity: 'insurer', entityId: id, action: novo.ativo !== i.active ? (novo.ativo ? 'reativacao' : 'desativacao') : 'atualizacao',
                         oldStatus: i.active ? 'ativo' : 'inativo', newStatus: novo.ativo ? 'ativo' : 'inativo',
                         diff: { antes: { nome: i.name, ans: i.ans_code, codigo_prestador: i.tiss_provider_code, cnpj: i.cnpj }, depois: { nome: novo.nome, ans: novo.ans, codigo_prestador: novo.codigo_prestador, cnpj: novo.cnpj } } });
  const out = (await listarConvenios(db)).convenios.find((c: any) => c.id === id);
  return { ...out, avisos: !novo.ativo && out.pacientes ? [`${out.pacientes} paciente(s) têm esse convênio no cadastro: novos agendamentos com ele serão recusados`] : [] };
}

export async function criarPlano(db: Db, ctx: Ctx, insurerId: string, b: z.infer<typeof planoSchema>) {
  const i = await obterConvenio(db, insurerId, true);
  editavel(i);
  await planoLivre(db, insurerId, b.nome, null);
  const { rows: [p] } = await db.query(`INSERT INTO insurance_plans (tenant_id, insurer_id, name) VALUES ($1,$2,$3) RETURNING id`, [ctx.tenantId, insurerId, b.nome]);
  await audit(db, ctx, { entity: 'insurer', entityId: insurerId, action: 'plano_cadastro', diff: { plano: b.nome } });
  return { id: p.id, nome: b.nome };
}

export async function renomearPlano(db: Db, ctx: Ctx, insurerId: string, planId: string, b: z.infer<typeof planoSchema>) {
  const { rows: [p] } = await db.query(`SELECT name FROM insurance_plans WHERE id = $1 AND insurer_id = $2 FOR UPDATE`, [planId, insurerId]);
  if (!p) throw notFound('Plano');
  await planoLivre(db, insurerId, b.nome, planId);
  await db.query(`UPDATE insurance_plans SET name = $2 WHERE id = $1`, [planId, b.nome]);
  await audit(db, ctx, { entity: 'insurer', entityId: insurerId, action: 'plano_renomeado', diff: { de: p.name, para: b.nome } });
  return { id: planId, nome: b.nome };
}

const visaoRegra = (r: any) => (r ? {
  coberto: r.covered, exige_autorizacao: r.requires_authorization, prazo_autorizacao_dias: r.auth_lead_days,
  coparticipacao: Number(r.copay_amount), valor: num(r.negotiated_price), obs: r.notes,
} : null);

/** Tabela de cobertura: todos os procedimentos ativos, com a regra geral, a do plano (se pedido) e a que vale. */
export async function coberturaConvenio(db: Db, insurerId: string, q: z.infer<typeof coberturaQuerySchema>) {
  const i = await obterConvenio(db, insurerId);
  if (q.plano_id && !(await db.query(`SELECT 1 FROM insurance_plans WHERE id = $1 AND insurer_id = $2`, [q.plano_id, insurerId])).rowCount) throw notFound('Plano');
  const { rows } = await db.query(
    `SELECT pr.id, pr.code AS codigo, pr.name AS nome, pr.appointment_type AS tipo, pr.price_particular,
            to_jsonb(g) AS geral, to_jsonb(pl) AS do_plano,
            to_char((now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date, 'YYYY-MM-DD') AS hoje
       FROM procedures pr
       LEFT JOIN coverage_rules g ON g.procedure_id = pr.id AND g.insurer_id = $1 AND g.plan_id IS NULL
       LEFT JOIN coverage_rules pl ON pl.procedure_id = pr.id AND pl.insurer_id = $1 AND $2::uuid IS NOT NULL AND pl.plan_id = $2
      WHERE pr.active ORDER BY pr.appointment_type, pr.name`, [insurerId, q.plano_id ?? null]);
  // reajustes com vigência (ADR-076): preço de hoje e o próximo, da regra que vale
  const hoje: string = rows[0]?.hoje ?? new Date().toISOString().slice(0, 10);
  const { rows: hist } = await db.query(
    `SELECT h.plan_id, h.procedure_id, h.price::float AS price, to_char(h.valid_from, 'YYYY-MM-DD') AS valid_from, a.number
       FROM coverage_price_history h JOIN insurer_price_amendments a ON a.id = h.amendment_id WHERE h.insurer_id = $1 ORDER BY h.valid_from`, [insurerId]);
  return {
    convenio: { id: i.id, nome: i.name, tipo: i.kind, ativo: i.active }, plano_id: q.plano_id ?? null,
    procedimentos: rows.map((r: any) => {
      const geral = visaoRegra(r.geral), plano = visaoRegra(r.do_plano), vale = plano ?? geral;
      const hs = hist.filter((h: any) => h.procedure_id === r.id && h.plan_id === (plano ? q.plano_id : null));
      const ate = hs.filter((h: any) => h.valid_from <= hoje).at(-1), prox = hs.find((h: any) => h.valid_from > hoje);
      const base = vale?.coberto ? (vale.valor ?? Number(r.price_particular)) : null;
      return { id: r.id, codigo: r.codigo, nome: r.nome, tipo: r.tipo, preco_particular: Number(r.price_particular), geral, do_plano: plano,
               origem: plano ? 'plano' : geral ? 'geral' : null,
               efetiva: vale ? { ...vale, valor_previsto: base === null ? null : (ate?.price ?? base), valor_base: base,
                                 aditivo_vigente: ate ? { numero: ate.number, vigencia: ate.valid_from } : null,
                                 proximo_reajuste: prox && vale.coberto ? { numero: prox.number, vigencia: prox.valid_from, valor: prox.price } : null } : null };
    }),
  };
}

export async function salvarCobertura(db: Db, ctx: Ctx, insurerId: string, b: z.infer<typeof coberturaSchema>) {
  const i = await obterConvenio(db, insurerId, true);
  editavel(i);
  if (b.plano_id && !(await db.query(`SELECT 1 FROM insurance_plans WHERE id = $1 AND insurer_id = $2`, [b.plano_id, insurerId])).rowCount) throw notFound('Plano');
  const ids = b.regras.map((r) => r.procedimento_id);
  const { rows: procs } = await db.query(`SELECT id FROM procedures WHERE id = ANY($1)`, [ids]);
  if (procs.length !== ids.length) throw new AppError(404, 'PROCEDIMENTO_NAO_ENCONTRADO', 'Procedimento não encontrado');
  const resumo = { gravadas: 0, removidas: 0 };
  for (const r of b.regras) {
    const atual = (await db.query(`SELECT id, negotiated_price FROM coverage_rules WHERE insurer_id = $1 AND plan_id IS NOT DISTINCT FROM $2 AND procedure_id = $3 FOR UPDATE`,
                                  [insurerId, b.plano_id, r.procedimento_id])).rows[0];
    if (r.seguir_geral) {
      if (!b.plano_id) throw new AppError(422, 'SEM_PLANO', 'Seguir a regra geral só vale para a regra de um plano');
      if (atual) { await db.query(`DELETE FROM coverage_rules WHERE id = $1`, [atual.id]); resumo.removidas++; }
      continue;
    }
    if (atual && r.coberto && (r.valor ?? null) !== (atual.negotiated_price === null ? null : Number(atual.negotiated_price))
        && (await db.query(`SELECT 1 FROM coverage_price_history WHERE insurer_id = $1 AND plan_id IS NOT DISTINCT FROM $2 AND procedure_id = $3 LIMIT 1`,
                           [insurerId, b.plano_id, r.procedimento_id])).rowCount)
      throw new AppError(422, 'PRECO_COM_ADITIVO', 'Esse preço já tem reajuste com vigência: registre um aditivo com o preço novo e a data de início',
                         { procedimento_id: r.procedimento_id });
    const vals = [r.coberto, r.coberto && r.exige_autorizacao, r.coberto && r.exige_autorizacao ? r.prazo_autorizacao_dias : 0,
                  r.coberto ? r.coparticipacao : 0, r.coberto ? r.valor ?? null : null, r.obs ?? null];
    if (atual) {
      await db.query(`UPDATE coverage_rules SET covered = $2, requires_authorization = $3, auth_lead_days = $4, copay_amount = $5,
                      negotiated_price = $6, notes = $7 WHERE id = $1`, [atual.id, ...vals]);
    } else {
      await db.query(`INSERT INTO coverage_rules (tenant_id, insurer_id, plan_id, procedure_id, covered, requires_authorization, auth_lead_days,
                      copay_amount, negotiated_price, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                     [ctx.tenantId, insurerId, b.plano_id, r.procedimento_id, ...vals]);
    }
    resumo.gravadas++;
  }
  await audit(db, ctx, { entity: 'insurer', entityId: insurerId, action: 'cobertura', diff: { plano_id: b.plano_id, ...resumo, regras: b.regras } });
  return { ...(await coberturaConvenio(db, insurerId, { plano_id: b.plano_id ?? undefined })), ...resumo };
}
