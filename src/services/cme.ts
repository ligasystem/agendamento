/**
 * CME — Central de Material e Esterilização (RDC 15/2012).
 * Ciclo do kit: sujo → em esterilização (numa carga) → esterilizado (com validade) → em uso (no paciente) → sujo.
 * A carga é liberada com o indicador químico conforme; o biológico pode sair depois. Biológico positivo
 * recolhe a carga: os kits ainda guardados voltam a sujo e, para cada paciente em que um kit da carga foi usado,
 * abre-se uma notificação na Segurança do Paciente (rastreabilidade carga → paciente).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { notificarEvento } from './segurancaPaciente.js';

const VALIDADE_PADRAO: Record<string, number> = { vapor: 30, peroxido: 90, oxido_etileno: 180 };
export const kitSchema = z.object({
  codigo: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{1,29}$/, 'use letras, números e hífen'),
  nome: z.string().trim().min(3).max(120),
  tipo: z.enum(['caixa', 'pacote', 'avulso']).default('caixa'),
});
export const kitUpdateSchema = z.object({ nome: z.string().trim().min(3).max(120).optional(), ativo: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, { message: 'Nada para alterar' });
export const cargaSchema = z.object({
  esterilizador: z.string().trim().min(2).max(80),
  metodo: z.enum(['vapor', 'peroxido', 'oxido_etileno']).default('vapor'),
  validade_dias: z.number().int().min(1).max(365).optional(),
  kits: z.array(z.string().uuid()).min(1).max(100),
  observacao: z.string().trim().max(500).optional(),
});
export const resultadoCargaSchema = z.object({
  indicador_quimico_ok: z.boolean(),
  indicador_biologico: z.enum(['pendente', 'negativo', 'positivo', 'nao_realizado']).default('pendente'),
  observacao: z.string().trim().max(500).optional(),
});
export const biologicoSchema = z.object({ resultado: z.enum(['negativo', 'positivo']), observacao: z.string().trim().max(500).optional() });
export const usoKitSchema = z.object({ atendimento: z.string().trim().min(3).max(40) });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });

const KIT_SQL = `
  SELECT k.*, li.expires_on, to_char(li.expires_on, 'YYYY-MM-DD') AS validade, l.code AS carga, l.id AS carga_id, l.biological AS carga_biologico,
         u.id AS uso_id, a.protocol AS uso_atendimento, p.name AS uso_paciente, u.used_at AS uso_em,
         (SELECT count(*)::int FROM cme_kit_uses x WHERE x.kit_id = k.id) AS usos
    FROM cme_kits k
    LEFT JOIN sterilization_load_items li ON li.id = k.current_item_id
    LEFT JOIN sterilization_loads l ON l.id = li.load_id
    LEFT JOIN cme_kit_uses u ON u.kit_id = k.id AND u.returned_at IS NULL
    LEFT JOIN appointments a ON a.id = u.appointment_id LEFT JOIN patients p ON p.id = u.patient_id`;

function kitView(k: any, hoje: string) {
  const vencido = k.status === 'esterilizado' && k.validade && k.validade < hoje;
  return {
    id: k.id, codigo: k.code, nome: k.name, tipo: k.kind, ativo: k.active,
    situacao: vencido ? 'vencido' : k.status, status: k.status,
    esterilizacao: k.carga ? { carga: k.carga, carga_id: k.carga_id, validade: k.validade, biologico: k.carga_biologico } : null,
    uso: k.uso_id ? { atendimento: k.uso_atendimento, paciente: k.uso_paciente, em: k.uso_em } : null,
    usos: k.usos,
  };
}

async function proximoCodigo(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [c] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(c.value).padStart(6, '0')}`;
}

// ------------------------------------------------------------------ painel
export async function painelCme(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const { rows: kits } = await db.query(`${KIT_SQL} WHERE k.active ORDER BY k.code`);
  const lista = kits.map((k: any) => kitView(k, hoje));
  const conta = (s: string) => lista.filter((k) => k.situacao === s).length;
  const em3 = new Date(Date.parse(`${hoje}T12:00:00Z`) + 3 * 864e5).toISOString().slice(0, 10);
  const { rows: cargas } = await db.query(
    `SELECT l.*, (SELECT count(*)::int FROM sterilization_load_items i WHERE i.load_id = l.id) AS itens
       FROM sterilization_loads l WHERE l.started_at > now() - interval '60 days' OR l.status = 'em_processamento' OR l.biological = 'pendente'
      ORDER BY l.started_at DESC LIMIT 100`);
  const { rows: [tx] } = await db.query(
    `SELECT count(*) FILTER (WHERE status IN ('liberada','reprovada','recolhida'))::int AS concluidas,
            count(*) FILTER (WHERE status = 'reprovada' OR biological = 'positivo')::int AS falhas
       FROM sterilization_loads WHERE started_at > now() - interval '30 days'`);
  return {
    resumo: {
      kits: lista.length, disponiveis: conta('esterilizado'), sujos: conta('sujo'), em_esterilizacao: conta('em_esterilizacao'), em_uso: conta('em_uso'),
      vencidos: conta('vencido'),
      vencem_em_3_dias: lista.filter((k) => k.situacao === 'esterilizado' && k.esterilizacao!.validade! <= em3).length,
      cargas_em_processamento: cargas.filter((c: any) => c.status === 'em_processamento').length,
      biologico_pendente: cargas.filter((c: any) => c.status === 'liberada' && c.biological === 'pendente').length,
      falhas_30_dias: tx.falhas, cargas_30_dias: tx.concluidas,
    },
    kits: lista,
    cargas: cargas.map((c: any) => ({ id: c.id, codigo: c.code, esterilizador: c.sterilizer, metodo: c.method, validade_dias: c.validity_days,
      situacao: c.status, indicador_quimico_ok: c.chemical_ok, indicador_biologico: c.biological, itens: c.itens,
      inicio: { por: c.started_by, em: c.started_at }, resultado: c.result_at ? { por: c.result_by, em: c.result_at } : null, observacao: c.notes })),
  };
}

// ------------------------------------------------------------------ kits
export async function criarKit(db: Db, ctx: Ctx, b: z.infer<typeof kitSchema>) {
  const { rows: [dup] } = await db.query(`SELECT id FROM cme_kits WHERE code = $1`, [b.codigo]);
  if (dup) throw new AppError(409, 'KIT_JA_EXISTE', `Já existe o kit ${b.codigo}`);
  const { rows: [k] } = await db.query(`INSERT INTO cme_kits (tenant_id, code, name, kind) VALUES ($1,$2,$3,$4) RETURNING id`, [ctx.tenantId, b.codigo, b.nome, b.tipo]);
  await audit(db, ctx, { entity: 'cme_kit', entityId: k.id, action: 'cadastro', newStatus: 'sujo', diff: b });
  return obterKit(db, ctx, k.id);
}

export async function atualizarKit(db: Db, ctx: Ctx, id: string, b: z.infer<typeof kitUpdateSchema>) {
  const { rows: [k] } = await db.query(`SELECT * FROM cme_kits WHERE id = $1 FOR UPDATE`, [id]);
  if (!k) throw notFound('Kit');
  if (b.ativo === false && ['em_esterilizacao', 'em_uso'].includes(k.status))
    throw new AppError(422, 'KIT_EM_CIRCULACAO', `O kit está ${k.status.replace('_', ' ')}: desative depois que voltar`);
  await db.query(`UPDATE cme_kits SET name = coalesce($2, name), active = coalesce($3, active) WHERE id = $1`, [id, b.nome ?? null, b.ativo ?? null]);
  await audit(db, ctx, { entity: 'cme_kit', entityId: id, action: b.ativo === false ? 'desativacao' : b.ativo ? 'reativacao' : 'edicao', diff: b });
  return obterKit(db, ctx, id);
}

export async function obterKit(db: Db, ctx: Ctx, id: string) {
  const { rows: [k] } = await db.query(`${KIT_SQL} WHERE k.id = $1`, [id]);
  if (!k) throw notFound('Kit');
  const { rows: historico } = await db.query(
    `SELECT l.code AS carga, l.method AS metodo, l.status AS situacao_carga, l.biological AS biologico, to_char(li.expires_on, 'YYYY-MM-DD') AS validade,
            l.started_at AS esterilizado_em, a.protocol AS atendimento, p.name AS paciente, u.used_at AS usado_em, u.returned_at AS devolvido_em
       FROM sterilization_load_items li JOIN sterilization_loads l ON l.id = li.load_id
       LEFT JOIN cme_kit_uses u ON u.load_item_id = li.id LEFT JOIN appointments a ON a.id = u.appointment_id LEFT JOIN patients p ON p.id = u.patient_id
      WHERE li.kit_id = $1 ORDER BY l.started_at DESC LIMIT 50`, [id]);
  return { ...kitView(k, hojeDe(ctx)), historico };
}

// ------------------------------------------------------------------ cargas
export async function abrirCarga(db: Db, ctx: Ctx, b: z.infer<typeof cargaSchema>) {
  const ids = [...new Set(b.kits)];
  const { rows: kits } = await db.query(`SELECT k.id, k.code, k.status, k.active, to_char(li.expires_on, 'YYYY-MM-DD') AS validade
                                           FROM cme_kits k LEFT JOIN sterilization_load_items li ON li.id = k.current_item_id
                                          WHERE k.id = ANY($1) FOR UPDATE OF k`, [ids]);
  if (kits.length !== ids.length) throw new AppError(404, 'KIT_NAO_ENCONTRADO', 'Kit não encontrado');
  const hoje = hojeDe(ctx);
  // entram sujos ou esterilizados com validade vencida (reprocessamento)
  const fora = kits.filter((k: any) => !k.active || !(k.status === 'sujo' || (k.status === 'esterilizado' && k.validade < hoje)));
  if (fora.length) throw new AppError(422, 'KIT_INDISPONIVEL', `Kit(s) que não podem entrar na carga: ${fora.map((k: any) => `${k.code} (${k.active ? k.status.replace('_', ' ') : 'inativo'})`).join(', ')}`);
  const codigo = await proximoCodigo(db, ctx, 'CG');
  const { rows: [l] } = await db.query(
    `INSERT INTO sterilization_loads (tenant_id, code, sterilizer, method, validity_days, started_by, notes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ctx.tenantId, codigo, b.esterilizador, b.metodo, b.validade_dias ?? VALIDADE_PADRAO[b.metodo], ator(ctx), b.observacao ?? null]);
  await db.query(`INSERT INTO sterilization_load_items (tenant_id, load_id, kit_id) SELECT $1, $2, unnest($3::uuid[])`, [ctx.tenantId, l.id, ids]);
  await db.query(`UPDATE cme_kits SET status = 'em_esterilizacao' WHERE id = ANY($1)`, [ids]);
  await audit(db, ctx, { entity: 'sterilization_load', entityId: l.id, action: 'abertura', newStatus: 'em_processamento',
                         diff: { codigo, kits: kits.map((k: any) => k.code), metodo: b.metodo } });
  return obterCarga(db, ctx, l.id);
}

export async function obterCarga(db: Db, ctx: Ctx, id: string) {
  const { rows: [l] } = await db.query(`SELECT * FROM sterilization_loads WHERE id = $1`, [id]);
  if (!l) throw notFound('Carga');
  const { rows: itens } = await db.query(
    `SELECT k.id, k.code AS codigo, k.name AS nome, to_char(li.expires_on, 'YYYY-MM-DD') AS validade,
            coalesce((SELECT json_agg(json_build_object('atendimento', a.protocol, 'paciente', p.name, 'em', u.used_at) ORDER BY u.used_at)
                        FROM cme_kit_uses u JOIN appointments a ON a.id = u.appointment_id JOIN patients p ON p.id = u.patient_id
                       WHERE u.load_item_id = li.id), '[]') AS usos
       FROM sterilization_load_items li JOIN cme_kits k ON k.id = li.kit_id WHERE li.load_id = $1 ORDER BY k.code`, [id]);
  return { id: l.id, codigo: l.code, esterilizador: l.sterilizer, metodo: l.method, validade_dias: l.validity_days, situacao: l.status,
           indicador_quimico_ok: l.chemical_ok, indicador_biologico: l.biological, observacao: l.notes,
           inicio: { por: l.started_by, em: l.started_at }, resultado: l.result_at ? { por: l.result_by, em: l.result_at } : null,
           biologico: l.biological_at ? { por: l.biological_by, em: l.biological_at } : null, itens };
}

/** Fim do ciclo: indicador químico conforme libera (com validade); não conforme reprova e os kits voltam a sujo. */
export async function registrarResultado(db: Db, ctx: Ctx, id: string, b: z.infer<typeof resultadoCargaSchema>) {
  const { rows: [l] } = await db.query(`SELECT * FROM sterilization_loads WHERE id = $1 FOR UPDATE`, [id]);
  if (!l) throw notFound('Carga');
  if (l.status !== 'em_processamento') throw new AppError(409, 'CARGA_JA_CONCLUIDA', `Carga ${l.code} já ${l.status}`);
  const reprova = !b.indicador_quimico_ok || b.indicador_biologico === 'positivo';
  const status = reprova ? 'reprovada' : 'liberada';
  await db.query(
    `UPDATE sterilization_loads SET status = $2, chemical_ok = $3, biological = $4, result_by = $5, result_at = now(), notes = coalesce($6, notes),
            biological_by = CASE WHEN $4 IN ('negativo','positivo') THEN $5 END, biological_at = CASE WHEN $4 IN ('negativo','positivo') THEN now() END
      WHERE id = $1`, [id, status, b.indicador_quimico_ok, b.indicador_biologico, ator(ctx), b.observacao ?? null]);
  if (reprova) {
    await db.query(`UPDATE cme_kits SET status = 'sujo' WHERE id IN (SELECT kit_id FROM sterilization_load_items WHERE load_id = $1)`, [id]);
  } else {
    const validade = new Date(Date.parse(`${hojeDe(ctx)}T12:00:00Z`) + l.validity_days * 864e5).toISOString().slice(0, 10);
    await db.query(`UPDATE sterilization_load_items SET expires_on = $2 WHERE load_id = $1`, [id, validade]);
    await db.query(`UPDATE cme_kits k SET status = 'esterilizado', current_item_id = li.id FROM sterilization_load_items li
                     WHERE li.load_id = $1 AND li.kit_id = k.id`, [id]);
  }
  await audit(db, ctx, { entity: 'sterilization_load', entityId: id, action: reprova ? 'reprovacao' : 'liberacao', oldStatus: l.status, newStatus: status,
                         reason: b.observacao, diff: { quimico_ok: b.indicador_quimico_ok, biologico: b.indicador_biologico } });
  return obterCarga(db, ctx, id);
}

/** Biológico de carga já liberada. Positivo recolhe a carga e notifica cada paciente exposto. */
export async function registrarBiologico(db: Db, ctx: Ctx, id: string, b: z.infer<typeof biologicoSchema>) {
  const { rows: [l] } = await db.query(`SELECT * FROM sterilization_loads WHERE id = $1 FOR UPDATE`, [id]);
  if (!l) throw notFound('Carga');
  if (l.status !== 'liberada') throw new AppError(409, 'CARGA_NAO_LIBERADA', `Carga ${l.code} está ${l.status}`);
  if (l.biological !== 'pendente') throw new AppError(409, 'BIOLOGICO_JA_REGISTRADO', `Indicador biológico já ${l.biological}`);
  const recolhe = b.resultado === 'positivo';
  await db.query(`UPDATE sterilization_loads SET biological = $2, biological_by = $3, biological_at = now(), status = $4, notes = coalesce($5, notes) WHERE id = $1`,
                 [id, b.resultado, ator(ctx), recolhe ? 'recolhida' : 'liberada', b.observacao ?? null]);
  let recolhidos: string[] = [];
  const notificacoes: string[] = [];
  if (recolhe) {
    // kits ainda guardados (esterilizados por esta carga) voltam a sujo
    const { rows: rec } = await db.query(
      `UPDATE cme_kits k SET status = 'sujo', current_item_id = NULL FROM sterilization_load_items li
        WHERE li.load_id = $1 AND k.current_item_id = li.id AND k.status = 'esterilizado' RETURNING k.code`, [id]);
    recolhidos = rec.map((x: any) => x.code);
    // cada paciente em que um kit desta carga foi usado vira uma notificação de segurança
    const { rows: expostos } = await db.query(
      `SELECT DISTINCT ON (u.patient_id) u.patient_id, p.cpf, a.protocol, k.code AS kit, u.used_at
         FROM cme_kit_uses u JOIN sterilization_load_items li ON li.id = u.load_item_id JOIN patients p ON p.id = u.patient_id
         JOIN appointments a ON a.id = u.appointment_id JOIN cme_kits k ON k.id = u.kit_id
        WHERE li.load_id = $1 ORDER BY u.patient_id, u.used_at`, [id]);
    for (const e of expostos) {
      const ev = await notificarEvento(db, ctx, {
        ocorrido_em: new Date(e.used_at).toISOString(), local: 'CME / Centro cirúrgico', categoria: 'infeccao', tipo: 'incidente_sem_dano',
        descricao: `Kit ${e.kit} da carga ${l.code} (${l.sterilizer}) usado no atendimento ${e.protocol}: indicador biológico da carga positivo. Avaliar o paciente e acompanhar sinais de infecção.`,
        acao_imediata: `Carga ${l.code} recolhida pela CME`, atendimento: e.protocol,
      });
      notificacoes.push(ev.codigo);
    }
  }
  await audit(db, ctx, { entity: 'sterilization_load', entityId: id, action: recolhe ? 'recolhimento' : 'biologico_negativo', oldStatus: 'liberada',
                         newStatus: recolhe ? 'recolhida' : 'liberada', reason: b.observacao, diff: { kits_recolhidos: recolhidos, notificacoes } });
  return { ...(await obterCarga(db, ctx, id)), kits_recolhidos: recolhidos, notificacoes_seguranca: notificacoes };
}

// ------------------------------------------------------------------ uso e devolução
export async function usarKit(db: Db, ctx: Ctx, id: string, b: z.infer<typeof usoKitSchema>) {
  const { rows: [k] } = await db.query(
    `SELECT k.*, to_char(li.expires_on, 'YYYY-MM-DD') AS validade, l.code AS carga, l.status AS carga_status
       FROM cme_kits k LEFT JOIN sterilization_load_items li ON li.id = k.current_item_id LEFT JOIN sterilization_loads l ON l.id = li.load_id
      WHERE k.id = $1 FOR UPDATE OF k`, [id]);
  if (!k) throw notFound('Kit');
  if (k.status !== 'esterilizado' || k.carga_status !== 'liberada') throw new AppError(422, 'KIT_NAO_ESTERIL', `Kit ${k.code} está ${k.status.replace('_', ' ')}`);
  if (k.validade < hojeDe(ctx)) throw new AppError(422, 'KIT_VENCIDO', `Kit ${k.code} com esterilização vencida em ${k.validade.split('-').reverse().join('/')}: reprocessar`);
  const { rows: [a] } = await db.query(`SELECT id, patient_id, status, protocol FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
  if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
  if (['cancelado', 'faltou', 'reagendado'].includes(a.status)) throw new AppError(422, 'ATENDIMENTO_INVALIDO', `Atendimento ${a.protocol} está ${a.status}`);
  await db.query(`INSERT INTO cme_kit_uses (tenant_id, kit_id, load_item_id, appointment_id, patient_id, used_by) VALUES ($1,$2,$3,$4,$5,$6)`,
                 [ctx.tenantId, id, k.current_item_id, a.id, a.patient_id, ator(ctx)]);
  await db.query(`UPDATE cme_kits SET status = 'em_uso' WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'cme_kit', entityId: id, action: 'uso', oldStatus: 'esterilizado', newStatus: 'em_uso', diff: { atendimento: a.protocol, carga: k.carga } });
  return obterKit(db, ctx, id);
}

export async function devolverKit(db: Db, ctx: Ctx, id: string) {
  const { rows: [k] } = await db.query(`SELECT * FROM cme_kits WHERE id = $1 FOR UPDATE`, [id]);
  if (!k) throw notFound('Kit');
  if (k.status !== 'em_uso') throw new AppError(409, 'KIT_NAO_EM_USO', `Kit ${k.code} está ${k.status.replace('_', ' ')}`);
  await db.query(`UPDATE cme_kit_uses SET returned_by = $2, returned_at = now() WHERE kit_id = $1 AND returned_at IS NULL`, [id, ator(ctx)]);
  await db.query(`UPDATE cme_kits SET status = 'sujo', current_item_id = NULL WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'cme_kit', entityId: id, action: 'devolucao', oldStatus: 'em_uso', newStatus: 'sujo' });
  return obterKit(db, ctx, id);
}
