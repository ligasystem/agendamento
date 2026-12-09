/**
 * Transplantes: lista de espera, ofertas da central, transplante e seguimento (ADR-052).
 *  - inscrição TX-AAAA-NNNNNN (recepção): órgão, tipo sanguíneo, PRA, HLA, RGCT da central (único), data de inscrição,
 *    início da diálise (rim), médico; uma inscrição em aberto por paciente e órgão; situação ativo, semiativo (motivo),
 *    removido (motivo) ou transplantado; soro da soroteca válido por 90 dias para rim e pâncreas (prova cruzada);
 *  - oferta OF-AAAA-NNNNNN (recepção): doador falecido da central, órgão, quantidade (até 2 rins), ABO e idade do doador;
 *    a tela ordena os compatíveis (prioridade, ABO idêntico, PRA, tempo em lista ou em diálise) só como apoio: a ordem
 *    oficial é a da central;
 *  - avaliação: candidato ativo do mesmo órgão e ABO compatível, com soro válido quando há prova cruzada; prova cruzada
 *    positiva recusa; aceite só com prova cruzada negativa (ou não aplicável) e até a quantidade da oferta;
 *  - transplante: pela avaliação aceita (falecido) ou doador vivo com parentesco; isquemia fria com aviso acima do limite
 *    do órgão; a inscrição passa a transplantado; a oferta encerra quando todos os aceitos foram transplantados;
 *  - seguimento: creatinina, tacrolimo, rejeição, diálise (na 1ª semana marca função tardia do enxerto), infecção e
 *    situação do enxerto (perda ou óbito encerram); periodicidade semanal no 1º mês, quinzenal até 3 meses, mensal até
 *    1 ano e trimestral depois;
 *  - painel: lista por órgão, semiativos, soro vencido, ofertas e recusas, transplantes, isquemia fria, função tardia,
 *    perdas em 12 meses e seguimentos atrasados.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : String(d).slice(0, 10));
const somaDias = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const diasEntre = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
const r1 = (v: number) => Math.round(v * 10) / 10;

export const ORGAOS = ['rim', 'figado', 'coracao', 'pulmao', 'pancreas', 'rim_pancreas'] as const;
const NOME_ORGAO: Record<string, string> = { rim: 'rim', figado: 'fígado', coracao: 'coração', pulmao: 'pulmão', pancreas: 'pâncreas', rim_pancreas: 'rim-pâncreas' };
export const COM_PROVA_CRUZADA = ['rim', 'pancreas', 'rim_pancreas'];
export const VALIDADE_SORO = 90;
export const ISQUEMIA_MAX: Record<string, number> = { rim: 24, rim_pancreas: 18, pancreas: 18, figado: 12, coracao: 6, pulmao: 8 };
/** Doador → receptores ABO compatíveis. */
export const ABO_RECEPTORES: Record<string, string[]> = { O: ['O', 'A', 'B', 'AB'], A: ['A', 'AB'], B: ['B', 'AB'], AB: ['AB'] };
const RECUSAS = ['prova_cruzada_positiva', 'orgao_inadequado', 'paciente_sem_condicao', 'paciente_nao_localizado', 'paciente_recusou', 'logistica', 'outros'] as const;

const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const data = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data AAAA-MM-DD');
const abo = z.enum(['O', 'A', 'B', 'AB']);
export const inscricaoSchema = z.object({
  paciente_id: z.string().uuid(), orgao: z.enum(ORGAOS), abo, pra: z.number().int().min(0).max(100).default(0), hla: texto(3, 200).optional(),
  rgct: z.string().trim().min(4).max(30), inscrito_em: data, dialise_desde: data.optional(), soro_coletado_em: data.optional(),
  prioridade: texto(5, 300).optional(), medico: texto(3, 120),
});
export const dadosSchema = z.object({ pra: z.number().int().min(0).max(100).optional(), hla: texto(3, 200).optional(), soro_coletado_em: data.optional(),
                                     prioridade: z.union([texto(5, 300), z.literal('')]).optional(), medico: texto(3, 120).optional() })
  .refine((b) => Object.keys(b).length > 0, 'nada para alterar');
export const situacaoSchema = z.object({ situacao: z.enum(['ativo', 'semiativo', 'removido']), motivo: texto(5, 500).optional() })
  .refine((b) => b.situacao === 'ativo' || !!b.motivo, { message: 'informe o motivo', path: ['motivo'] });
export const ofertaSchema = z.object({ doador_ref: z.string().trim().min(3).max(40), orgao: z.enum(ORGAOS), quantidade: z.number().int().min(1).max(2).default(1),
                                      doador_abo: abo, doador_idade: z.number().int().min(0).max(100), causa_obito: texto(3, 200).optional(),
                                      hospital_doador: texto(3, 160).optional(), clampeamento: z.string().datetime({ offset: true }).optional() })
  .refine((b) => b.quantidade === 1 || b.orgao === 'rim', { message: 'só a oferta de rim pode ter 2 órgãos', path: ['quantidade'] });
export const encerrarOfertaSchema = z.object({ nota: texto(5, 500) });
export const avaliarSchema = z.object({ candidato_id: z.string().uuid() });
export const provaSchema = z.object({ resultado: z.enum(['negativo', 'positivo']) });
export const decisaoSchema = z.discriminatedUnion('decisao', [
  z.object({ decisao: z.literal('aceito'), nota: texto(3, 500).optional() }),
  z.object({ decisao: z.literal('recusado'), motivo: z.enum(RECUSAS), nota: texto(3, 500).optional() }),
]);
export const transplanteSchema = z.object({ candidato_id: z.string().uuid(), avaliacao_id: z.string().uuid().optional(), doador_vivo: texto(3, 120).optional(),
                                           data, isquemia_fria_horas: z.number().min(0).max(72).optional(), cirurgiao: texto(3, 120), notas: texto(3, 2000).optional() })
  .refine((b) => !!b.avaliacao_id !== !!b.doador_vivo, { message: 'informe a avaliação aceita (doador falecido) ou o parentesco do doador vivo', path: ['avaliacao_id'] });
export const seguimentoSchema = z.object({ data, creatinina: z.number().min(0.1).max(30).optional(), tacrolimo: z.number().min(0).max(60).optional(),
                                          rejeicao: z.enum(['nao', 'suspeita', 'confirmada']).default('nao'), dialise: z.boolean().default(false), infeccao: texto(3, 300).optional(),
                                          enxerto: z.enum(['funcionante', 'perda', 'obito']).default('funcionante'), notas: texto(5, 2000), profissional: texto(3, 120) });
export const listaSchema = z.object({ orgao: z.enum(ORGAOS).optional(), situacao: z.enum(['ativo', 'semiativo', 'transplantado', 'removido', 'lista', 'todos']).default('lista') });
export const ofertasSchema = z.object({ situacao: z.enum(['aberta', 'encerrada', 'todas']).default('aberta') });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

/** Intervalo do próximo seguimento conforme o tempo desde o transplante. */
export function intervaloSeguimento(diasDesdeTx: number) {
  return diasDesdeTx < 30 ? 7 : diasDesdeTx < 90 ? 14 : diasDesdeTx < 365 ? 30 : 90;
}

// ------------------------------------------------------------------ inscrição
async function candidato(db: Db, id: string, lock = false) {
  const { rows: [c] } = await db.query(`SELECT * FROM transplant_candidates WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!c) throw notFound('Inscrição na lista de transplante');
  return c;
}

function candidatoView(c: any, hoje: string) {
  const soroVence = c.serum_collected_on ? somaDias(ymd(c.serum_collected_on)!, VALIDADE_SORO) : null;
  const precisaSoro = COM_PROVA_CRUZADA.includes(c.organ);
  return {
    id: c.id, codigo: c.code, paciente: { id: c.patient_id, nome: c.patient_name, prontuario: c.medical_record }, orgao: c.organ, abo: c.abo, pra: c.pra,
    hla: c.hla, rgct: c.rgct, inscrito_em: ymd(c.listed_on), dias_em_lista: diasEntre(ymd(c.listed_on)!, hoje),
    dialise_desde: ymd(c.dialysis_since), meses_em_dialise: c.dialysis_since ? Math.floor(diasEntre(ymd(c.dialysis_since)!, hoje) / 30.4) : null,
    prioridade: c.priority ? c.priority_reason : null, medico: c.physician,
    soro: precisaSoro ? { coletado_em: ymd(c.serum_collected_on), vence: soroVence, valido: !!soroVence && soroVence >= hoje } : null,
    situacao: c.status, motivo: c.status_reason, situacao_em: c.status_at,
  };
}

const SEL = `SELECT c.*, pt.name AS patient_name, pt.medical_record FROM transplant_candidates c JOIN patients pt ON pt.id = c.patient_id`;

export async function inscrever(db: Db, ctx: Ctx, b: z.infer<typeof inscricaoSchema>) {
  const hoje = hojeDe(ctx);
  for (const [k, v] of [['inscrito_em', b.inscrito_em], ['dialise_desde', b.dialise_desde], ['soro_coletado_em', b.soro_coletado_em]] as const)
    if (v && v > hoje) throw new AppError(422, 'DATA_FUTURA', `${k.replace(/_/g, ' ')} não pode ser futura`);
  if (['rim', 'rim_pancreas'].includes(b.orgao) && !b.dialise_desde) throw new AppError(422, 'DIALISE_OBRIGATORIA', 'Informe o início da diálise para a lista de rim');
  if (!(await db.query(`SELECT 1 FROM patients WHERE id = $1`, [b.paciente_id])).rowCount) throw notFound('Paciente');
  const { rows: [ja] } = await db.query(`SELECT code FROM transplant_candidates WHERE patient_id = $1 AND organ = $2 AND status IN ('ativo','semiativo')`, [b.paciente_id, b.orgao]);
  if (ja) throw new AppError(409, 'JA_INSCRITO', `O paciente já está na lista deste órgão (${ja.code})`);
  if ((await db.query(`SELECT 1 FROM transplant_candidates WHERE rgct = $1`, [b.rgct])).rowCount) throw new AppError(409, 'RGCT_EM_USO', 'Este RGCT já está em outra inscrição');
  const code = await contador(db, ctx, 'TX');
  const { rows: [c] } = await db.query(
    `INSERT INTO transplant_candidates (tenant_id, code, patient_id, organ, abo, pra, hla, rgct, listed_on, dialysis_since, priority, priority_reason, serum_collected_on, physician, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [ctx.tenantId, code, b.paciente_id, b.orgao, b.abo, b.pra, b.hla ?? null, b.rgct, b.inscrito_em, b.dialise_desde ?? null, !!b.prioridade, b.prioridade ?? null,
     b.soro_coletado_em ?? null, b.medico, ator(ctx)]);
  await audit(db, ctx, { entity: 'transplant_candidate', entityId: c.id, action: 'inscricao', newStatus: 'ativo', diff: { codigo: code, orgao: b.orgao, abo: b.abo, rgct: b.rgct } });
  return obterCandidato(db, ctx, c.id);
}

export async function atualizarDados(db: Db, ctx: Ctx, id: string, b: z.infer<typeof dadosSchema>) {
  const c = await candidato(db, id, true);
  if (!['ativo', 'semiativo'].includes(c.status)) throw new AppError(409, 'INSCRICAO_ENCERRADA', `A inscrição ${c.code} está ${c.status}`);
  if (b.soro_coletado_em && b.soro_coletado_em > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'A coleta do soro não pode ser futura');
  if (b.soro_coletado_em && c.serum_collected_on && b.soro_coletado_em < ymd(c.serum_collected_on)!) throw new AppError(422, 'SORO_ANTERIOR', `Já há soro de ${ymd(c.serum_collected_on)}`);
  const diff: Record<string, any> = {};
  if (b.pra !== undefined) diff.pra = { de: c.pra, para: b.pra };
  if (b.hla !== undefined) diff.hla = { de: c.hla, para: b.hla };
  if (b.soro_coletado_em !== undefined) diff.soro = { de: ymd(c.serum_collected_on), para: b.soro_coletado_em };
  if (b.prioridade !== undefined) diff.prioridade = { de: c.priority_reason, para: b.prioridade || null };
  if (b.medico !== undefined) diff.medico = { de: c.physician, para: b.medico };
  await db.query(
    `UPDATE transplant_candidates SET pra = coalesce($2, pra), hla = coalesce($3, hla), serum_collected_on = coalesce($4::date, serum_collected_on),
            priority = CASE WHEN $5::text IS NULL THEN priority ELSE $5 <> '' END, priority_reason = CASE WHEN $5::text IS NULL THEN priority_reason ELSE nullif($5, '') END,
            physician = coalesce($6, physician) WHERE id = $1`,
    [id, b.pra ?? null, b.hla ?? null, b.soro_coletado_em ?? null, b.prioridade ?? null, b.medico ?? null]);
  await audit(db, ctx, { entity: 'transplant_candidate', entityId: id, action: 'dados', diff });
  return obterCandidato(db, ctx, id);
}

export async function mudarSituacao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof situacaoSchema>) {
  const c = await candidato(db, id, true);
  if (!['ativo', 'semiativo'].includes(c.status)) throw new AppError(409, 'INSCRICAO_ENCERRADA', `A inscrição ${c.code} está ${c.status}`);
  if (c.status === b.situacao) throw new AppError(409, 'MESMA_SITUACAO', `A inscrição já está ${c.status}`);
  if (b.situacao !== 'ativo' && (await db.query(`SELECT 1 FROM transplant_evaluations e JOIN transplant_offers o ON o.id = e.offer_id
                                                  WHERE e.candidate_id = $1 AND o.status = 'aberta' AND e.decision IN ('em_avaliacao','aceito')`, [id])).rowCount)
    throw new AppError(409, 'EM_OFERTA', 'O paciente está numa oferta aberta: decida a avaliação antes');
  await db.query(`UPDATE transplant_candidates SET status = $2, status_reason = $3, status_at = now() WHERE id = $1`, [id, b.situacao, b.situacao === 'ativo' ? null : b.motivo]);
  await audit(db, ctx, { entity: 'transplant_candidate', entityId: id, action: 'situacao', oldStatus: c.status, newStatus: b.situacao, reason: b.motivo });
  return obterCandidato(db, ctx, id);
}

// ------------------------------------------------------------------ ofertas
async function oferta(db: Db, id: string, lock = false) {
  const { rows: [o] } = await db.query(`SELECT * FROM transplant_offers WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!o) throw notFound('Oferta de órgão');
  return o;
}

export async function criarOferta(db: Db, ctx: Ctx, b: z.infer<typeof ofertaSchema>) {
  if (b.clampeamento && new Date(b.clampeamento) > new Date(Date.now() + 5 * 60e3)) throw new AppError(422, 'DATA_FUTURA', 'O clampeamento não pode ser futuro');
  if ((await db.query(`SELECT 1 FROM transplant_offers WHERE donor_ref = $1 AND organ = $2`, [b.doador_ref, b.orgao])).rowCount)
    throw new AppError(409, 'OFERTA_JA_REGISTRADA', 'Esta oferta (doador e órgão) já foi registrada');
  const code = await contador(db, ctx, 'OF');
  const { rows: [o] } = await db.query(
    `INSERT INTO transplant_offers (tenant_id, code, donor_ref, organ, quantity, donor_abo, donor_age, donor_cause, donor_hospital, cross_clamp_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [ctx.tenantId, code, b.doador_ref, b.orgao, b.quantidade, b.doador_abo, b.doador_idade, b.causa_obito ?? null, b.hospital_doador ?? null, b.clampeamento ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'transplant_offer', entityId: o.id, action: 'oferta', diff: { codigo: code, doador: b.doador_ref, orgao: b.orgao, abo: b.doador_abo } });
  return obterOferta(db, ctx, o.id);
}

export async function obterOferta(db: Db, ctx: Ctx, id: string) {
  await oferta(db, id);
  return (await ofertasView(db, ctx, [id]))[0];
}

/** Ofertas com avaliações e candidatos compatíveis em 3 consultas, para qualquer número de ofertas. */
async function ofertasView(db: Db, ctx: Ctx, ids: string[]) {
  if (!ids.length) return [];
  const hoje = hojeDe(ctx);
  const { rows: os } = await db.query(`SELECT * FROM transplant_offers WHERE id = ANY($1::uuid[])`, [ids]);
  const { rows: evs } = await db.query(
    `SELECT e.*, c.code, c.abo, c.pra, pt.name, (SELECT p.id FROM transplant_procedures p WHERE p.evaluation_id = e.id) AS procedure_id
       FROM transplant_evaluations e JOIN transplant_candidates c ON c.id = e.candidate_id JOIN patients pt ON pt.id = c.patient_id
      WHERE e.offer_id = ANY($1::uuid[]) ORDER BY e.created_at`, [ids]);
  const { rows: css } = await db.query(`${SEL} WHERE c.organ = ANY($1::text[]) AND c.status = 'ativo'`, [[...new Set(os.map((o: any) => o.organ))]]);
  const porId = new Map(os.map((o: any) => [o.id, o]));
  return ids.filter((i) => porId.has(i)).map((i) => {
    const o: any = porId.get(i);
    return ofertaView(o, hoje, evs.filter((e: any) => e.offer_id === i),
      css.filter((c: any) => c.organ === o.organ && ABO_RECEPTORES[o.donor_abo as keyof typeof ABO_RECEPTORES].includes(c.abo)));
  });
}

function ofertaView(o: any, hoje: string, ev: any[], cs: any[]) {
  const avaliados = new Set(ev.map((e: any) => e.candidate_id));
  const compat = cs.map((c: any) => candidatoView(c, hoje)).filter((c) => !avaliados.has(c.id))
    .sort((a, b) => Number(!!b.prioridade) - Number(!!a.prioridade) || Number(b.abo === o.donor_abo) - Number(a.abo === o.donor_abo) || b.pra - a.pra
                    || ((b.meses_em_dialise ?? 0) - (a.meses_em_dialise ?? 0)) || b.dias_em_lista - a.dias_em_lista);
  const horasClamp = o.cross_clamp_at ? r1((Date.now() - new Date(o.cross_clamp_at).getTime()) / 36e5) : null;
  return {
    id: o.id, codigo: o.code, doador: { ref: o.donor_ref, abo: o.donor_abo, idade: o.donor_age, causa: o.donor_cause, hospital: o.donor_hospital },
    orgao: o.organ, quantidade: o.quantity, clampeamento: o.cross_clamp_at, horas_desde_clampeamento: o.status === 'aberta' ? horasClamp : null,
    limite_isquemia_horas: ISQUEMIA_MAX[o.organ], prova_cruzada: COM_PROVA_CRUZADA.includes(o.organ), situacao: o.status, nota: o.close_note, registrada_em: o.created_at,
    aceitos: ev.filter((e: any) => e.decision === 'aceito').length,
    avaliacoes: ev.map((e: any) => ({ id: e.id, candidato: { id: e.candidate_id, codigo: e.code, paciente: e.name, abo: e.abo, pra: e.pra },
      prova_cruzada: e.crossmatch, decisao: e.decision, motivo: e.refusal_reason, nota: e.note, por: e.decided_by, em: e.decided_at, transplante_id: e.procedure_id })),
    compativeis: o.status === 'aberta' ? compat.slice(0, 30) : [],
  };
}

export async function listarOfertas(db: Db, ctx: Ctx, q: z.infer<typeof ofertasSchema>) {
  const { rows } = await db.query(`SELECT id FROM transplant_offers WHERE ($1 = 'todas' OR status = $1) ORDER BY created_at DESC LIMIT 100`, [q.situacao]);
  return { ofertas: (await ofertasView(db, ctx, rows.map((r: any) => r.id))).map(({ compativeis, ...o }) => ({ ...o, compativeis: compativeis.length })) };
}

export async function encerrarOferta(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarOfertaSchema>) {
  const o = await oferta(db, id, true);
  if (o.status !== 'aberta') throw new AppError(409, 'OFERTA_ENCERRADA', 'A oferta já está encerrada');
  if ((await db.query(`SELECT 1 FROM transplant_evaluations WHERE offer_id = $1 AND decision = 'em_avaliacao'`, [id])).rowCount)
    throw new AppError(409, 'AVALIACOES_PENDENTES', 'Decida as avaliações em andamento antes de encerrar');
  await db.query(`UPDATE transplant_offers SET status = 'encerrada', close_note = $2 WHERE id = $1`, [id, b.nota]);
  await audit(db, ctx, { entity: 'transplant_offer', entityId: id, action: 'encerramento', oldStatus: 'aberta', newStatus: 'encerrada', reason: b.nota });
  return obterOferta(db, ctx, id);
}

export async function avaliar(db: Db, ctx: Ctx, offerId: string, b: z.infer<typeof avaliarSchema>) {
  const o = await oferta(db, offerId, true);
  if (o.status !== 'aberta') throw new AppError(409, 'OFERTA_ENCERRADA', 'A oferta está encerrada');
  const c = await candidato(db, b.candidato_id, true);
  if (c.organ !== o.organ) throw new AppError(422, 'OUTRO_ORGAO', `O paciente está na lista de ${NOME_ORGAO[c.organ]}`);
  if (c.status !== 'ativo') throw new AppError(422, 'CANDIDATO_NAO_ATIVO', `A inscrição ${c.code} está ${c.status}`);
  if (!ABO_RECEPTORES[o.donor_abo].includes(c.abo)) throw new AppError(422, 'ABO_INCOMPATIVEL', `Doador ${o.donor_abo} não é compatível com receptor ${c.abo}`);
  const prova = COM_PROVA_CRUZADA.includes(o.organ);
  if (prova) {
    const v = candidatoView(c, hojeDe(ctx)).soro!;
    if (!v.valido) throw new AppError(422, 'SORO_VENCIDO', v.coletado_em ? `O soro da soroteca venceu em ${v.vence}: sem soro válido não há prova cruzada` : 'Sem soro na soroteca: não há como fazer a prova cruzada');
  }
  if ((await db.query(`SELECT 1 FROM transplant_evaluations WHERE offer_id = $1 AND candidate_id = $2`, [offerId, c.id])).rowCount)
    throw new AppError(409, 'JA_AVALIADO', 'O paciente já foi avaliado nesta oferta');
  await db.query(`INSERT INTO transplant_evaluations (tenant_id, offer_id, candidate_id, crossmatch, created_by) VALUES ($1,$2,$3,$4,$5)`,
                 [ctx.tenantId, offerId, c.id, prova ? 'pendente' : 'nao_se_aplica', ator(ctx)]);
  await audit(db, ctx, { entity: 'transplant_offer', entityId: offerId, action: 'avaliacao', diff: { candidato: c.code } });
  return obterOferta(db, ctx, offerId);
}

async function avaliacao(db: Db, id: string) {
  const { rows: [e] } = await db.query(`SELECT * FROM transplant_evaluations WHERE id = $1 FOR UPDATE`, [id]);
  if (!e) throw notFound('Avaliação');
  return e;
}

export async function provaCruzada(db: Db, ctx: Ctx, id: string, b: z.infer<typeof provaSchema>) {
  const e = await avaliacao(db, id);
  const o = await oferta(db, e.offer_id, true);
  if (o.status !== 'aberta') throw new AppError(409, 'OFERTA_ENCERRADA', 'A oferta está encerrada');
  if (e.crossmatch !== 'pendente') throw new AppError(409, 'PROVA_JA_REGISTRADA', e.crossmatch === 'nao_se_aplica' ? 'Este órgão não exige prova cruzada' : `A prova cruzada já é ${e.crossmatch}`);
  if (b.resultado === 'positivo')
    await db.query(`UPDATE transplant_evaluations SET crossmatch = 'positivo', decision = 'recusado', refusal_reason = 'prova_cruzada_positiva', decided_by = $2, decided_at = now() WHERE id = $1`, [id, ator(ctx)]);
  else await db.query(`UPDATE transplant_evaluations SET crossmatch = 'negativo' WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'transplant_offer', entityId: o.id, action: 'prova_cruzada', diff: { avaliacao: id, resultado: b.resultado } });
  return obterOferta(db, ctx, o.id);
}

export async function decidir(db: Db, ctx: Ctx, id: string, b: z.infer<typeof decisaoSchema>) {
  const e = await avaliacao(db, id);
  const o = await oferta(db, e.offer_id, true);
  if (o.status !== 'aberta') throw new AppError(409, 'OFERTA_ENCERRADA', 'A oferta está encerrada');
  if (e.decision !== 'em_avaliacao') throw new AppError(409, 'JA_DECIDIDA', `A avaliação já está ${e.decision}`);
  if (b.decisao === 'aceito') {
    if (e.crossmatch === 'pendente') throw new AppError(422, 'PROVA_CRUZADA_PENDENTE', 'Registre a prova cruzada antes do aceite');
    const { rows: [n] } = await db.query(`SELECT count(*)::int AS n FROM transplant_evaluations WHERE offer_id = $1 AND decision = 'aceito'`, [o.id]);
    if (n.n >= o.quantity) throw new AppError(409, 'OFERTA_COMPLETA', `A oferta já tem ${n.n} aceite(s) para ${o.quantity} órgão(s)`);
    const c = await candidato(db, e.candidate_id);
    if (c.status !== 'ativo') throw new AppError(422, 'CANDIDATO_NAO_ATIVO', `A inscrição ${c.code} está ${c.status}`);
  }
  await db.query(`UPDATE transplant_evaluations SET decision = $2, refusal_reason = $3, note = $4, decided_by = $5, decided_at = now() WHERE id = $1`,
                 [id, b.decisao, b.decisao === 'recusado' ? b.motivo : null, b.nota ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'transplant_offer', entityId: o.id, action: 'decisao', newStatus: b.decisao,
                         diff: { avaliacao: id, ...(b.decisao === 'recusado' ? { motivo: b.motivo } : {}) } });
  return obterOferta(db, ctx, o.id);
}

// ------------------------------------------------------------------ transplante e seguimento
export async function transplantar(db: Db, ctx: Ctx, b: z.infer<typeof transplanteSchema>) {
  const hoje = hojeDe(ctx);
  if (b.data > hoje) throw new AppError(422, 'DATA_FUTURA', 'Registre o transplante depois de feito');
  const c = await candidato(db, b.candidato_id, true);
  if (c.status === 'transplantado') throw new AppError(409, 'JA_TRANSPLANTADO', `A inscrição ${c.code} já tem transplante`);
  let o: any = null;
  if (b.avaliacao_id) {
    const e = await avaliacao(db, b.avaliacao_id);
    if (e.candidate_id !== c.id) throw new AppError(422, 'OUTRO_CANDIDATO', 'A avaliação é de outro paciente');
    if (e.decision !== 'aceito') throw new AppError(422, 'AVALIACAO_NAO_ACEITA', `A avaliação está ${e.decision}`);
    o = await oferta(db, e.offer_id, true);
    const diaOferta = new Date(o.created_at).toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
    if (b.data < somaDias(diaOferta, -1)) throw new AppError(422, 'ANTES_DA_OFERTA', `A oferta foi registrada em ${diaOferta}`);
  } else if (c.status !== 'ativo') throw new AppError(422, 'CANDIDATO_NAO_ATIVO', `A inscrição ${c.code} está ${c.status}`);
  const avisos: string[] = [];
  if (b.isquemia_fria_horas != null && b.isquemia_fria_horas > ISQUEMIA_MAX[c.organ]) avisos.push(`Isquemia fria de ${b.isquemia_fria_horas.toLocaleString('pt-BR')} h acima do limite de ${ISQUEMIA_MAX[c.organ]} h para ${NOME_ORGAO[c.organ]}`);
  if (b.avaliacao_id && b.isquemia_fria_horas == null) avisos.push('Isquemia fria não informada');
  const { rows: [p] } = await db.query(
    `INSERT INTO transplant_procedures (tenant_id, candidate_id, evaluation_id, donor_type, living_donor_relation, performed_on, cold_ischemia_hours, surgeon, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [ctx.tenantId, c.id, b.avaliacao_id ?? null, b.avaliacao_id ? 'falecido' : 'vivo', b.doador_vivo ?? null, b.data, b.isquemia_fria_horas ?? null, b.cirurgiao, b.notas ?? null, ator(ctx)]);
  await db.query(`UPDATE transplant_candidates SET status = 'transplantado', status_reason = NULL, status_at = now() WHERE id = $1`, [c.id]);
  if (o) {
    const { rows: [k] } = await db.query(
      `SELECT count(*) FILTER (WHERE e.decision = 'aceito')::int AS aceitos, count(p.id)::int AS feitos, count(*) FILTER (WHERE e.decision = 'em_avaliacao')::int AS pendentes
         FROM transplant_evaluations e LEFT JOIN transplant_procedures p ON p.evaluation_id = e.id WHERE e.offer_id = $1`, [o.id]);
    if (k.aceitos >= o.quantity && k.feitos >= k.aceitos && !k.pendentes) await db.query(`UPDATE transplant_offers SET status = 'encerrada', close_note = 'Órgão(s) transplantado(s)' WHERE id = $1`, [o.id]);
  }
  await audit(db, ctx, { entity: 'transplant_candidate', entityId: c.id, action: 'transplante', oldStatus: c.status, newStatus: 'transplantado',
                         diff: { transplante: p.id, doador: b.avaliacao_id ? 'falecido' : 'vivo', data: b.data, isquemia_fria_horas: b.isquemia_fria_horas ?? null } });
  return { ...(await obterTransplante(db, ctx, p.id)), avisos };
}

export async function seguimento(db: Db, ctx: Ctx, id: string, b: z.infer<typeof seguimentoSchema>) {
  const { rows: [p] } = await db.query(`SELECT * FROM transplant_procedures WHERE id = $1 FOR UPDATE`, [id]);
  if (!p) throw notFound('Transplante');
  if (p.graft_status !== 'funcionante') throw new AppError(409, 'ENXERTO_ENCERRADO', `O seguimento terminou (${p.graft_status === 'perda' ? 'perda do enxerto' : 'óbito'})`);
  if (b.data > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'Registre a consulta depois de feita');
  if (b.data < ymd(p.performed_on)!) throw new AppError(422, 'ANTES_DO_TRANSPLANTE', `O transplante foi em ${ymd(p.performed_on)}`);
  await db.query(
    `INSERT INTO transplant_followups (tenant_id, procedure_id, seen_on, creatinine, tacrolimus, rejection, needed_dialysis, infection, graft_status, notes, professional, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [ctx.tenantId, id, b.data, b.creatinina ?? null, b.tacrolimo ?? null, b.rejeicao, b.dialise, b.infeccao ?? null, b.enxerto, b.notas, b.profissional, ator(ctx)]);
  const dias = diasEntre(ymd(p.performed_on)!, b.data);
  const avisos: string[] = [];
  if (b.dialise && dias <= 7 && !p.delayed_graft_function) {
    await db.query(`UPDATE transplant_procedures SET delayed_graft_function = true WHERE id = $1`, [id]);
    avisos.push('Diálise na primeira semana: função tardia do enxerto registrada');
  }
  if (b.enxerto !== 'funcionante') {
    await db.query(`UPDATE transplant_procedures SET graft_status = $2, graft_status_on = $3 WHERE id = $1`, [id, b.enxerto, b.data]);
    const { rows: [c] } = await db.query(`SELECT organ FROM transplant_candidates WHERE id = $1`, [p.candidate_id]);
    if (b.enxerto === 'perda') avisos.push(['rim', 'rim_pancreas'].includes(c.organ) ? 'Perda do enxerto: retorno à diálise e nova inscrição na lista, se indicado' : 'Perda do enxerto: avalie nova inscrição na lista');
  }
  if (b.rejeicao === 'confirmada') avisos.push('Rejeição confirmada: registre o tratamento e antecipe o próximo retorno');
  await audit(db, ctx, { entity: 'transplant_procedure', entityId: id, action: 'seguimento', diff: { data: b.data, rejeicao: b.rejeicao, dialise: b.dialise, enxerto: b.enxerto } });
  return { ...(await obterTransplante(db, ctx, id)), avisos };
}

export async function obterTransplante(db: Db, ctx: Ctx, id: string) {
  const [t] = await transplantesView(db, ctx, [id]);
  if (!t) throw notFound('Transplante');
  return t;
}

/** Transplantes com os seguimentos em 2 consultas, para qualquer número de transplantes. */
async function transplantesView(db: Db, ctx: Ctx, ids: string[]) {
  if (!ids.length) return [];
  const hoje = hojeDe(ctx);
  const { rows: ps } = await db.query(
    `SELECT p.*, c.code, c.organ, c.abo, pt.name, pt.id AS patient_id, o.code AS offer_code, o.donor_ref, o.donor_abo, o.donor_age
       FROM transplant_procedures p JOIN transplant_candidates c ON c.id = p.candidate_id JOIN patients pt ON pt.id = c.patient_id
       LEFT JOIN transplant_evaluations e ON e.id = p.evaluation_id LEFT JOIN transplant_offers o ON o.id = e.offer_id WHERE p.id = ANY($1::uuid[])`, [ids]);
  const { rows: fss } = await db.query(`SELECT * FROM transplant_followups WHERE procedure_id = ANY($1::uuid[]) ORDER BY seen_on DESC, created_at DESC`, [ids]);
  const porId = new Map(ps.map((p: any) => [p.id, p]));
  return ids.filter((i) => porId.has(i)).map((i) => transplanteView(porId.get(i), hoje, fss.filter((f: any) => f.procedure_id === i)));
}

function transplanteView(p: any, hoje: string, fs: any[]) {
  const tx = ymd(p.performed_on)!;
  const ultimo = fs[0] ? ymd(fs[0].seen_on)! : tx;
  const proximo = p.graft_status === 'funcionante' ? somaDias(ultimo, intervaloSeguimento(diasEntre(tx, ultimo))) : null;
  return {
    id: p.id, inscricao: { id: p.candidate_id, codigo: p.code, orgao: p.organ, abo: p.abo }, paciente: { id: p.patient_id, nome: p.name },
    doador: p.donor_type === 'vivo' ? { tipo: 'vivo', parentesco: p.living_donor_relation } : { tipo: 'falecido', oferta: p.offer_code, ref: p.donor_ref, abo: p.donor_abo, idade: p.donor_age },
    data: tx, dias_desde: diasEntre(tx, hoje), isquemia_fria_horas: p.cold_ischemia_hours == null ? null : Number(p.cold_ischemia_hours), cirurgiao: p.surgeon, notas: p.notes,
    funcao_tardia: p.delayed_graft_function, enxerto: p.graft_status, enxerto_em: ymd(p.graft_status_on),
    proximo_seguimento: proximo, seguimento_atrasado: !!proximo && proximo < hoje,
    seguimentos: fs.map((f: any) => ({ id: f.id, data: ymd(f.seen_on), creatinina: f.creatinine == null ? null : Number(f.creatinine), tacrolimo: f.tacrolimus == null ? null : Number(f.tacrolimus),
      rejeicao: f.rejection, dialise: f.needed_dialysis, infeccao: f.infection, enxerto: f.graft_status, notas: f.notes, profissional: f.professional })),
  };
}

export async function listarTransplantes(db: Db, ctx: Ctx) {
  const { rows } = await db.query(`SELECT id FROM transplant_procedures ORDER BY graft_status <> 'funcionante', performed_on DESC LIMIT 300`);
  return { transplantes: (await transplantesView(db, ctx, rows.map((r: any) => r.id))).map(({ seguimentos, ...t }) => ({ ...t, ultimo_seguimento: seguimentos[0] ?? null })) };
}

export async function obterCandidato(db: Db, ctx: Ctx, id: string) {
  const hoje = hojeDe(ctx);
  const { rows: [c] } = await db.query(`${SEL} WHERE c.id = $1`, [id]);
  if (!c) throw notFound('Inscrição na lista de transplante');
  const { rows: ev } = await db.query(
    `SELECT e.*, o.code, o.donor_abo, o.donor_age, o.organ FROM transplant_evaluations e JOIN transplant_offers o ON o.id = e.offer_id WHERE e.candidate_id = $1 ORDER BY e.created_at DESC`, [id]);
  const { rows: [p] } = await db.query(`SELECT id FROM transplant_procedures WHERE candidate_id = $1`, [id]);
  return { ...candidatoView(c, hoje),
           ofertas: ev.map((e: any) => ({ avaliacao: e.id, oferta: e.code, doador_abo: e.donor_abo, doador_idade: e.donor_age, prova_cruzada: e.crossmatch, decisao: e.decision, motivo: e.refusal_reason, em: e.created_at })),
           transplante: p ? await obterTransplante(db, ctx, p.id) : null };
}

export async function listarCandidatos(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const hoje = hojeDe(ctx);
  const { rows } = await db.query(
    `${SEL} WHERE ($1::text IS NULL OR c.organ = $1) AND ($2 = 'todos' OR ($2 = 'lista' AND c.status IN ('ativo','semiativo')) OR c.status = $2)
      ORDER BY c.organ, c.status, c.priority DESC, c.listed_on LIMIT 500`, [q.orgao ?? null, q.situacao]);
  return { candidatos: rows.map((c: any) => candidatoView(c, hoje)) };
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const { candidatos } = await listarCandidatos(db, ctx, { situacao: 'lista' });
  const porOrgao: Record<string, { ativos: number; semiativos: number; mediana_dias_em_lista: number | null }> = {};
  for (const o of ORGAOS) {
    const cs = candidatos.filter((c) => c.orgao === o);
    if (!cs.length) continue;
    const d = cs.filter((c) => c.situacao === 'ativo').map((c) => c.dias_em_lista).sort((a, b) => a - b);
    porOrgao[o] = { ativos: d.length, semiativos: cs.filter((c) => c.situacao === 'semiativo').length, mediana_dias_em_lista: d.length ? d[Math.floor((d.length - 1) / 2)] : null };
  }
  // indicadores numa ida ao banco: cada bloco é uma subconsulta (linha ou lista em JSON)
  const { rows: [k] } = await db.query(
    `SELECT
       (SELECT row_to_json(x) FROM (
          SELECT count(DISTINCT o.id)::int AS ofertas, count(*) FILTER (WHERE e.decision = 'aceito')::int AS aceites, count(*) FILTER (WHERE e.decision = 'recusado')::int AS recusas
            FROM transplant_offers o LEFT JOIN transplant_evaluations e ON e.offer_id = o.id WHERE o.created_at > now() - interval '90 days') x) AS "of",
       (SELECT COALESCE(json_agg(x ORDER BY x.n DESC), '[]') FROM (
          SELECT e.refusal_reason AS motivo, count(*)::int AS n FROM transplant_evaluations e
           WHERE e.decision = 'recusado' AND e.decided_at > now() - interval '90 days' GROUP BY 1) x) AS rec,
       (SELECT COALESCE(json_agg(x ORDER BY x.organ, x.donor_type), '[]') FROM (
          SELECT c.organ, p.donor_type, count(*)::int AS n, avg(p.cold_ischemia_hours)::numeric(4,1) AS isquemia, count(*) FILTER (WHERE p.delayed_graft_function)::int AS dgf,
                 count(*) FILTER (WHERE p.graft_status <> 'funcionante' AND p.graft_status_on <= p.performed_on + 365)::int AS perdas_1_ano
            FROM transplant_procedures p JOIN transplant_candidates c ON c.id = p.candidate_id WHERE p.performed_on > $1::date - 365 GROUP BY 1, 2) x) AS tx`, [hoje]);
  const { of, rec, tx } = k;
  const { transplantes } = await listarTransplantes(db, ctx);
  const total = tx.reduce((n: number, t: any) => n + t.n, 0);
  return {
    lista: { ativos: candidatos.filter((c) => c.situacao === 'ativo').length, semiativos: candidatos.filter((c) => c.situacao === 'semiativo').length, por_orgao: porOrgao,
             prioridade: candidatos.filter((c) => c.prioridade && c.situacao === 'ativo').map((c) => ({ id: c.id, codigo: c.codigo, paciente: c.paciente.nome, orgao: c.orgao, motivo: c.prioridade })),
             soro_vencido: candidatos.filter((c) => c.situacao === 'ativo' && c.soro && !c.soro.valido).map((c) => ({ id: c.id, codigo: c.codigo, paciente: c.paciente.nome, vence: c.soro!.vence })) },
    ofertas_90_dias: { ...of, recusas_por_motivo: rec },
    ofertas_abertas: (await listarOfertas(db, ctx, { situacao: 'aberta' })).ofertas.map((o) => ({ id: o.id, codigo: o.codigo, orgao: o.orgao, horas_desde_clampeamento: o.horas_desde_clampeamento, aceitos: o.aceitos, quantidade: o.quantidade })),
    transplantes_12_meses: { total, por_orgao: tx.map((t: any) => ({ orgao: t.organ, doador: t.donor_type, n: t.n, isquemia_fria_media: t.isquemia == null ? null : Number(t.isquemia), funcao_tardia: t.dgf, perdas_1_ano: t.perdas_1_ano })),
                             funcao_tardia_pct: total ? r1((tx.reduce((n: number, t: any) => n + t.dgf, 0) / total) * 100) : null },
    seguimento: { em_acompanhamento: transplantes.filter((t) => t.enxerto === 'funcionante').length,
                  atrasados: transplantes.filter((t) => t.seguimento_atrasado).map((t) => ({ id: t.id, paciente: t.paciente.nome, orgao: t.inscricao.orgao, proximo: t.proximo_seguimento })) },
  };
}
