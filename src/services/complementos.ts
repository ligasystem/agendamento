/**
 * Cobrança complementar de reajuste (ADR-077).
 * Conta de convênio já faturada e em lote TISS com o preço de antes de um aditivo: o complemento é a diferença até o preço
 * vigente na data do atendimento. Ao registrar, o valor da conta (amount_expected) sobe para o preço novo — saldo a receber,
 * painel, margem e retorno do convênio passam a contar com ele — e a diferença sai numa guia própria, num lote complementar
 * (tissLotes, `complementar: true`), com a guia original como referência. Complemento fora de lote pode ser cancelado (o valor
 * da conta volta); se a guia original for relotada antes, ele é absorvido (a guia nova já sai pelo preço novo).
 * Conta faturada que ainda não foi para lote não precisa de complemento: o valor dela é atualizado direto.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { baseDe, chave, historico, porChave, precoNaData, regrasCobertas } from './aditivos.js';
import { saldoAReceber } from './glosas.js';

const r2 = (v: number) => Math.round(v * 100) / 100;
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const brl = (v: number) => `R$ ${v.toFixed(2).replace('.', ',')}`;

export const complementoSchema = z.object({
  contas: z.array(z.string().uuid()).min(1).max(200),
  aditivo_id: z.string().uuid().optional(),
});
export const listaComplementosSchema = z.object({
  situacao: z.enum(['pendente', 'em_lote', 'cancelado', 'absorvido']).optional(),
  convenio_id: z.string().uuid().optional(),
});
export const cancelarComplementoSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

type Ignorada = { conta_id: string; protocolo?: string; motivo: string };

export async function registrarComplementos(db: Db, ctx: Ctx, b: z.infer<typeof complementoSchema>) {
  const ids = [...new Set(b.contas)];
  const { rows } = await db.query(
    `SELECT f.id, f.status, f.plan_id, f.insurer_id, f.amount_expected::float AS valor, i.kind, i.name AS convenio, a.procedure_id, a.protocol,
            to_char((a.start_at AT TIME ZONE $2)::date, 'YYYY-MM-DD') AS data,
            EXISTS (SELECT 1 FROM tiss_batch_items x WHERE x.financial_record_id = f.id AND x.complement_id IS NULL AND x.active) AS em_lote,
            EXISTS (SELECT 1 FROM price_complements pc WHERE pc.financial_record_id = f.id AND pc.status = 'aberto'
                       AND NOT EXISTS (SELECT 1 FROM tiss_batch_items x WHERE x.complement_id = pc.id AND x.active)) AS pendente
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id LEFT JOIN insurers i ON i.id = f.insurer_id
      WHERE f.id = ANY($1::uuid[]) ORDER BY a.start_at FOR UPDATE OF f`, [ids, ctx.timezone]);
  const faltando = ids.filter((id) => !rows.some((r) => r.id === id));
  if (faltando.length) throw notFound(`Conta${faltando.length > 1 ? 's' : ''} ${faltando.join(', ')}`);
  const convenios = [...new Set(rows.map((r) => r.insurer_id))];
  let aditivo: any = null;
  if (b.aditivo_id) {
    aditivo = (await db.query(`SELECT id, insurer_id, number, status FROM insurer_price_amendments WHERE id = $1`, [b.aditivo_id])).rows[0];
    if (!aditivo) throw notFound('Aditivo');
    if (aditivo.status === 'cancelado') throw new AppError(422, 'ADITIVO_CANCELADO', `O aditivo ${aditivo.number} foi cancelado`);
    if (convenios.some((c) => c !== aditivo.insurer_id)) throw new AppError(422, 'ADITIVO_DE_OUTRO_CONVENIO', `O aditivo ${aditivo.number} é de outro convênio`);
  }
  const tabelas = new Map<string, { regras: Awaited<ReturnType<typeof regrasCobertas>>; hist: ReturnType<typeof porChave> }>();
  for (const c of convenios) if (c) tabelas.set(c, { regras: await regrasCobertas(db, c), hist: porChave(await historico(db, c)) });

  const registrados: any[] = [], atualizadas: any[] = [], ignoradas: Ignorada[] = [];
  for (const c of rows) {
    const pula = (motivo: string) => ignoradas.push({ conta_id: c.id, protocolo: c.protocol, motivo });
    if (c.kind !== 'convenio') { pula('Não é conta de convênio'); continue; }
    if (c.status !== 'faturado') { pula(`Conta ${c.status}: o reajuste nela é aplicado pelo próprio aditivo`); continue; }
    if (c.pendente) { pula('Já tem complemento aberto fora de lote'); continue; }
    const t = tabelas.get(c.insurer_id)!;
    const r = t.regras.find((x) => x.procedure_id === c.procedure_id && c.plan_id && x.plan_id === c.plan_id)
           ?? t.regras.find((x) => x.procedure_id === c.procedure_id && x.plan_id === null);
    if (!r) { pula('Procedimento sem regra de cobertura no convênio'); continue; }
    const vigente = r2(precoNaData(baseDe(r), t.hist.get(chave(r.plan_id, r.procedure_id)) ?? [], c.data));
    const dif = r2(vigente - c.valor);
    if (dif < 0.005) { pula(dif > -0.005 ? 'A conta já está no preço vigente' : `Preço vigente (${brl(vigente)}) menor que o da conta: não há o que complementar`); continue; }
    if (!c.em_lote) {
      // ainda não foi à operadora: o próximo lote já sai pelo preço novo
      await db.query(`UPDATE financial_records SET amount_expected = $2, warnings = warnings || jsonb_build_array($3::text), updated_at = now() WHERE id = $1`,
                     [c.id, vigente, `Reajuste${aditivo ? ` (aditivo ${aditivo.number})` : ''}: ${brl(c.valor)} → ${brl(vigente)}`]);
      atualizadas.push({ conta_id: c.id, protocolo: c.protocol, data: c.data, preco_antes: c.valor, preco_novo: vigente });
      continue;
    }
    const { rows: [pc] } = await db.query(
      `INSERT INTO price_complements (tenant_id, financial_record_id, amendment_id, previous_amount, new_amount, amount, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [ctx.tenantId, c.id, aditivo?.id ?? null, c.valor, vigente, dif, ator(ctx)]);
    await db.query(`UPDATE financial_records SET amount_expected = $2, warnings = warnings || jsonb_build_array($3::text), updated_at = now() WHERE id = $1`,
                   [c.id, vigente, `Cobrança complementar de ${brl(dif)}${aditivo ? ` (aditivo ${aditivo.number})` : ''}: ${brl(c.valor)} → ${brl(vigente)}`]);
    registrados.push({ id: pc.id, conta_id: c.id, protocolo: c.protocol, data: c.data, convenio: c.convenio, preco_antes: c.valor, preco_novo: vigente, complemento: dif });
  }
  const total = r2(registrados.reduce((s, x) => s + x.complemento, 0));
  if (registrados.length || atualizadas.length)
    await audit(db, ctx, { entity: 'price_complement', entityId: registrados[0]?.id ?? atualizadas[0].conta_id, action: 'complemento_registrado',
      diff: { aditivo: aditivo?.number ?? null, complementos: registrados.length, total: total.toFixed(2), contas_atualizadas: atualizadas.length,
              contas: [...registrados, ...atualizadas].map((x) => x.protocolo).slice(0, 50) } });
  return { registrados, total, atualizadas, ignoradas };
}

const SELECT = `
  SELECT pc.id, pc.status, pc.amount::float AS complemento, pc.previous_amount::float AS preco_antes, pc.new_amount::float AS preco_novo,
         pc.close_reason AS motivo, pc.created_by AS registrado_por, pc.created_at AS registrado_em, pc.closed_by AS encerrado_por, pc.closed_at AS encerrado_em,
         f.id AS conta_id, a.protocol AS protocolo, to_char((a.start_at AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS data, p.name AS paciente, pr.name AS procedimento,
         i.id AS convenio_id, i.name AS convenio, am.number AS aditivo,
         l.batch_id AS lote_id, l.batch_number AS lote, l.lote_status, l.guide_number AS guia
    FROM price_complements pc JOIN financial_records f ON f.id = pc.financial_record_id
    JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id
    JOIN insurers i ON i.id = f.insurer_id LEFT JOIN insurer_price_amendments am ON am.id = pc.amendment_id
    LEFT JOIN LATERAL (SELECT b.id AS batch_id, b.batch_number, b.status AS lote_status, x.guide_number FROM tiss_batch_items x JOIN tiss_batches b ON b.id = x.batch_id
                        WHERE x.complement_id = pc.id AND x.active LIMIT 1) l ON true`;
const situacao = (c: any) => (c.status !== 'aberto' ? c.status : c.lote_id ? 'em_lote' : 'pendente');
const visao = (c: any) => ({
  id: c.id, situacao: situacao(c), complemento: c.complemento, preco_antes: c.preco_antes, preco_novo: c.preco_novo, aditivo: c.aditivo,
  conta_id: c.conta_id, protocolo: c.protocolo, data: c.data, paciente: c.paciente, procedimento: c.procedimento, convenio_id: c.convenio_id, convenio: c.convenio,
  lote: c.lote_id ? { id: c.lote_id, numero: c.lote, situacao: c.lote_status, guia: c.guia } : null,
  motivo: c.motivo, registrado_por: c.registrado_por, registrado_em: c.registrado_em, encerrado_por: c.encerrado_por, encerrado_em: c.encerrado_em,
});

export async function listarComplementos(db: Db, ctx: Ctx, q: z.infer<typeof listaComplementosSchema>) {
  const { rows } = await db.query(`${SELECT} WHERE ($2::uuid IS NULL OR f.insurer_id = $2) ORDER BY pc.created_at DESC, a.start_at LIMIT 500`,
                                  [ctx.timezone, q.convenio_id ?? null]);
  const todos = rows.map(visao);
  const lista = q.situacao ? todos.filter((c) => c.situacao === q.situacao) : todos;
  const soma = (s: string) => r2(todos.filter((c) => c.situacao === s).reduce((t, c) => t + c.complemento, 0));
  return { complementos: lista, totais: { pendente: soma('pendente'), em_lote: soma('em_lote') } };
}

/** Só fora de lote ativo: o valor da conta volta ao de antes (se o saldo a receber comportar). */
export async function cancelarComplemento(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarComplementoSchema>) {
  const { rows: [c] } = await db.query(`${SELECT} WHERE pc.id = $2 FOR UPDATE OF pc, f`, [ctx.timezone, id]);
  if (!c) throw notFound('Complemento');
  if (c.status !== 'aberto') throw new AppError(409, 'COMPLEMENTO_ENCERRADO', `O complemento já está ${c.status}`);
  if (c.lote_id) throw new AppError(409, 'COMPLEMENTO_EM_LOTE', `O complemento está no lote ${c.lote}: cancele o lote antes (ou registre a recusa)`);
  const saldo = await saldoAReceber(db, c.conta_id);
  if (saldo < c.complemento - 0.004)
    throw new AppError(422, 'COMPLEMENTO_JA_RECEBIDO', `A conta ${c.protocolo} tem só ${brl(saldo)} a receber: parte do complemento já foi paga ou glosada`);
  await db.query(`UPDATE price_complements SET status = 'cancelado', close_reason = $2, closed_by = $3, closed_at = now() WHERE id = $1`, [id, b.motivo, ator(ctx)]);
  await db.query(`UPDATE financial_records SET amount_expected = amount_expected - $2, warnings = warnings || jsonb_build_array($3::text), updated_at = now() WHERE id = $1`,
                 [c.conta_id, c.complemento, `Cobrança complementar de ${brl(c.complemento)} cancelada: ${b.motivo}`]);
  await audit(db, ctx, { entity: 'price_complement', entityId: id, action: 'complemento_cancelado', reason: b.motivo,
                         diff: { protocolo: c.protocolo, complemento: c.complemento.toFixed(2) } });
  const { rows: [n] } = await db.query(`${SELECT} WHERE pc.id = $2`, [ctx.timezone, id]);
  return visao(n);
}
