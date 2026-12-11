/**
 * Imunização (ADR-032).
 *  - catálogo de vacinas (viva ou não viva, doses do esquema, intervalo mínimo, anual), com catálogo padrão para o admin revisar;
 *  - lotes com validade e estoque (farmácia), descarte com motivo;
 *  - aplicação: lote válido e com dose, esquema e intervalo respeitados; vacina viva bloqueada no paciente em quimioterapia
 *    (infusão nos últimos 90 dias, agendada nos próximos 30 ou prescrição ativa), salvo liberação justificada por médico;
 *  - carteira de vacinação e rede de frio (temperatura atual, mínima e máxima; fora de 2 a 8 °C exige conduta).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
type Padrao = [code: string, name: string, kind: 'viva' | 'nao_viva', doses: number, interval: number, annual: boolean, route: string, notes: string];
/** Ponto de partida para adultos; o serviço revisa conforme o calendário vigente (PNI e CRIE). */
export const VACINAS_PADRAO: Padrao[] = [
  ['INFLUENZA', 'Influenza (inativada)', 'nao_viva', 1, 180, true, 'IM', 'Anual'],
  ['COVID19', 'COVID-19', 'nao_viva', 1, 180, true, 'IM', 'Conforme a recomendação vigente'],
  ['PNEUMO20', 'Pneumocócica 20-valente', 'nao_viva', 1, 0, false, 'IM', ''],
  ['HEPB', 'Hepatite B', 'nao_viva', 3, 30, false, 'IM', 'Imunossuprimido: avaliar dose dobrada e sorologia'],
  ['ZOSTER_REC', 'Herpes-zóster recombinante', 'nao_viva', 2, 60, false, 'IM', ''],
  ['DTPA', 'Difteria, tétano e coqueluche (dTpa)', 'nao_viva', 1, 0, false, 'IM', ''],
  ['HPV', 'HPV', 'nao_viva', 3, 60, false, 'IM', 'Imunossuprimido: 3 doses'],
  ['FEBRE_AMARELA', 'Febre amarela', 'viva', 1, 0, false, 'SC', 'Vírus vivo'],
  ['SCR', 'Tríplice viral (sarampo, caxumba, rubéola)', 'viva', 2, 30, false, 'SC', 'Vírus vivo'],
  ['VARICELA', 'Varicela', 'viva', 2, 30, false, 'SC', 'Vírus vivo'],
];

export const vacinaSchema = z.object({
  codigo: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,20}$/), nome: z.string().trim().min(3).max(120), tipo: z.enum(['viva', 'nao_viva']),
  doses: z.number().int().min(1).max(10).default(1), intervalo_dias: z.number().int().min(0).max(3650).default(0), anual: z.boolean().default(false),
  via: z.enum(['IM', 'SC', 'VO', 'ID']).default('IM'), observacao: z.string().trim().max(300).optional(),
});
export const loteSchema = z.object({
  vacina_id: z.string().uuid(), lote: z.string().trim().min(2).max(40), fabricante: z.string().trim().min(2).max(80), validade: dia,
  doses: z.number().int().min(1).max(10000),
});
export const descarteLoteSchema = z.object({ motivo: z.string().trim().min(5).max(500) });
export const aplicacaoSchema = z.object({
  atendimento: z.string().trim().min(3).max(40).optional(), prontuario: z.string().trim().min(1).max(40).optional(),
  vacina_id: z.string().uuid(), lote_id: z.string().uuid(), local: z.string().trim().min(3).max(60), profissional_id: z.string().uuid(),
  liberacao_viva: z.object({ medico_id: z.string().uuid(), justificativa: z.string().trim().min(10).max(1000) }).optional(),
  observacao: z.string().trim().max(500).optional(),
}).refine((b) => !!b.atendimento !== !!b.prontuario, { message: 'Informe o atendimento ou o prontuário (um dos dois)' });
export const temperaturaSchema = z.object({
  equipamento: z.string().trim().min(3).max(60), atual: z.number().min(-30).max(40), minima: z.number().min(-30).max(40), maxima: z.number().min(-30).max(40),
  conduta: z.string().trim().min(5).max(1000).optional(),
}).refine((b) => b.minima <= b.atual && b.atual <= b.maxima, { message: 'A mínima e a máxima precisam envolver a temperatura atual' });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const br = (d: string) => d.split('-').reverse().join('/');
const n = (x: any) => (x === null || x === undefined ? null : Number(x));

const vacinaView = (v: any) => ({ id: v.id, codigo: v.code, nome: v.name, tipo: v.kind, doses: v.doses, intervalo_dias: v.min_interval_days, anual: v.annual,
                                  via: v.route, observacao: v.notes, ativa: v.active });
const loteView = (l: any, hoje: string) => ({
  id: l.id, vacina_id: l.vaccine_id, vacina: l.vacina, lote: l.lot, fabricante: l.manufacturer, validade: ymd(l.expires_on), doses_recebidas: l.doses_received,
  doses_disponiveis: l.doses_available, vencido: ymd(l.expires_on) < hoje, descartado: l.discarded_at ? { por: l.discarded_by, em: l.discarded_at, motivo: l.discard_reason } : null,
});

export async function listarVacinas(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const [{ rows: vs }, { rows: ls }] = await Promise.all([
    db.query(`SELECT * FROM vaccines ORDER BY name`),
    db.query(`SELECT l.*, v.name AS vacina FROM vaccine_lots l JOIN vaccines v ON v.id = l.vaccine_id WHERE l.discarded_at IS NULL ORDER BY l.expires_on`),
  ]);
  return { vacinas: vs.map((v: any) => ({ ...vacinaView(v), lotes: ls.filter((l: any) => l.vaccine_id === v.id).map((l: any) => loteView(l, hoje)),
                                          estoque: ls.filter((l: any) => l.vaccine_id === v.id && ymd(l.expires_on) >= hoje).reduce((s: number, l: any) => s + l.doses_available, 0) })) };
}

export async function carregarVacinasPadrao(db: Db, ctx: Ctx) {
  let incluidas = 0;
  for (const p of VACINAS_PADRAO) {
    const r = await db.query(
      `INSERT INTO vaccines (tenant_id, code, name, kind, doses, min_interval_days, annual, route, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,nullif($9,''))
       ON CONFLICT (tenant_id, code) DO NOTHING`, [ctx.tenantId, ...p]);
    incluidas += r.rowCount ?? 0;
  }
  await audit(db, ctx, { entity: 'vaccine', entityId: ctx.tenantId, action: 'catalogo_padrao', diff: { incluidas } });
  return { incluidas, ...(await listarVacinas(db, ctx)) };
}

export async function incluirVacina(db: Db, ctx: Ctx, b: z.infer<typeof vacinaSchema>) {
  const { rows: [x] } = await db.query(`SELECT 1 FROM vaccines WHERE code = $1`, [b.codigo]);
  if (x) throw new AppError(409, 'VACINA_JA_EXISTE', `A vacina ${b.codigo} já existe`);
  const { rows: [v] } = await db.query(
    `INSERT INTO vaccines (tenant_id, code, name, kind, doses, min_interval_days, annual, route, notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [ctx.tenantId, b.codigo, b.nome, b.tipo, b.doses, b.intervalo_dias, b.anual, b.via, b.observacao ?? null]);
  await audit(db, ctx, { entity: 'vaccine', entityId: v.id, action: 'cadastro', diff: b });
  return vacinaView(v);
}

export async function receberLote(db: Db, ctx: Ctx, b: z.infer<typeof loteSchema>) {
  const { rows: [v] } = await db.query(`SELECT id, name FROM vaccines WHERE id = $1 AND active`, [b.vacina_id]);
  if (!v) throw notFound('Vacina');
  if (b.validade < hojeDe(ctx)) throw new AppError(422, 'LOTE_VENCIDO', 'Não se recebe lote vencido');
  const { rows: [dup] } = await db.query(`SELECT 1 FROM vaccine_lots WHERE vaccine_id = $1 AND lot = $2`, [b.vacina_id, b.lote]);
  if (dup) throw new AppError(409, 'LOTE_JA_EXISTE', `O lote ${b.lote} já foi recebido`);
  const { rows: [l] } = await db.query(
    `INSERT INTO vaccine_lots (tenant_id, vaccine_id, lot, manufacturer, expires_on, doses_received, doses_available, received_by)
     VALUES ($1,$2,$3,$4,$5,$6,$6,$7) RETURNING *`, [ctx.tenantId, b.vacina_id, b.lote, b.fabricante, b.validade, b.doses, ator(ctx)]);
  await audit(db, ctx, { entity: 'vaccine_lot', entityId: l.id, action: 'recebimento', diff: { vacina: v.name, lote: b.lote, validade: b.validade, doses: b.doses } });
  return loteView({ ...l, vacina: v.name }, hojeDe(ctx));
}

export async function descartarLote(db: Db, ctx: Ctx, id: string, b: z.infer<typeof descarteLoteSchema>) {
  const { rows: [l] } = await db.query(`SELECT l.*, v.name AS vacina FROM vaccine_lots l JOIN vaccines v ON v.id = l.vaccine_id WHERE l.id = $1 FOR UPDATE OF l`, [id]);
  if (!l) throw notFound('Lote');
  if (l.discarded_at) throw new AppError(422, 'LOTE_DESCARTADO', 'O lote já foi descartado');
  const { rows: [x] } = await db.query(
    `UPDATE vaccine_lots SET discarded_at = now(), discarded_by = $2, discard_reason = $3, doses_available = 0 WHERE id = $1 RETURNING *`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'vaccine_lot', entityId: id, action: 'descarte', reason: b.motivo, diff: { doses_perdidas: l.doses_available } });
  return loteView({ ...x, vacina: l.vacina }, hojeDe(ctx));
}

/** Paciente em quimioterapia: infusão realizada em 90 dias, agendada em 30 dias ou prescrição de QT ativa. */
export async function emQuimioterapia(db: Db, patientId: string): Promise<string | null> {
  const { rows: [q] } = await db.query(
    `SELECT (SELECT max(start_at) FROM appointments WHERE patient_id = $1 AND type = 'medicacao' AND status = 'realizado' AND start_at > now() - interval '90 days') AS ultima,
            (SELECT min(start_at) FROM appointments WHERE patient_id = $1 AND type = 'medicacao' AND status IN ('agendado','confirmado','em_atendimento')
                AND start_at BETWEEN now() - interval '1 day' AND now() + interval '30 days') AS proxima,
            (SELECT code FROM chemo_prescriptions WHERE patient_id = $1 AND status IN ('prescrita','validada') LIMIT 1) AS prescricao`, [patientId]);
  if (q.prescricao) return `prescrição de quimioterapia ativa (${q.prescricao})`;
  if (q.ultima) return `infusão em ${new Date(q.ultima).toLocaleDateString('pt-BR')} (menos de 90 dias)`;
  if (q.proxima) return `infusão agendada para ${new Date(q.proxima).toLocaleDateString('pt-BR')}`;
  return null;
}

async function pacientePor(db: Db, b: { atendimento?: string; prontuario?: string }) {
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT patient_id FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
    return a.patient_id as string;
  }
  const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE medical_record = $1`, [b.prontuario]);
  if (!p) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', `Prontuário ${b.prontuario} não encontrado`);
  return p.id as string;
}

export async function aplicar(db: Db, ctx: Ctx, b: z.infer<typeof aplicacaoSchema>) {
  const patientId = await pacientePor(db, b);
  const hoje = hojeDe(ctx);
  const { rows: [v] } = await db.query(`SELECT * FROM vaccines WHERE id = $1`, [b.vacina_id]);
  if (!v || !v.active) throw new AppError(422, 'VACINA_INATIVA', 'Vacina inexistente ou inativa');
  const { rows: [l] } = await db.query(`SELECT * FROM vaccine_lots WHERE id = $1 FOR UPDATE`, [b.lote_id]);
  if (!l || l.vaccine_id !== v.id) throw new AppError(422, 'LOTE_INVALIDO', 'O lote não é desta vacina');
  if (l.discarded_at) throw new AppError(422, 'LOTE_DESCARTADO', `O lote ${l.lot} foi descartado: ${l.discard_reason}`);
  if (ymd(l.expires_on) < hoje) throw new AppError(422, 'LOTE_VENCIDO', `O lote ${l.lot} venceu em ${br(ymd(l.expires_on))}`);
  if (l.doses_available < 1) throw new AppError(422, 'SEM_ESTOQUE', `O lote ${l.lot} não tem doses`);
  const { rows: [nurse] } = await db.query(`SELECT name, kind, active FROM professionals WHERE id = $1`, [b.profissional_id]);
  if (!nurse || !nurse.active || nurse.kind !== 'enfermeiro') throw new AppError(422, 'PROFISSIONAL_INVALIDO', 'Quem aplica precisa ser um enfermeiro ativo');
  const { rows: ant } = await db.query(
    `SELECT applied_at FROM immunizations WHERE patient_id = $1 AND vaccine_id = $2 ORDER BY applied_at`, [patientId, v.id]);
  const ultima = ant[ant.length - 1]?.applied_at as Date | undefined;
  const noAno = ant.filter((x: any) => new Date(x.applied_at).getTime() > Date.now() - 365 * 864e5).length;
  if (!v.annual && ant.length >= v.doses) throw new AppError(422, 'ESQUEMA_COMPLETO', `${v.name}: esquema de ${v.doses} dose(s) já completo`);
  if (ultima && v.min_interval_days > 0) {
    const libera = new Date(new Date(ultima).getTime() + v.min_interval_days * 864e5).toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
    if (libera > hoje) throw new AppError(422, 'INTERVALO_MINIMO', `${v.name}: intervalo mínimo de ${v.min_interval_days} dias, próxima dose a partir de ${br(libera)}`, { a_partir_de: libera });
  }
  let liberacao: { medico_id: string; justificativa: string } | null = null;
  if (v.kind === 'viva') {
    const motivo = await emQuimioterapia(db, patientId);
    if (motivo && !b.liberacao_viva)
      throw new AppError(422, 'VACINA_VIVA_CONTRAINDICADA', `${v.name} é de vírus vivo e o paciente está em quimioterapia (${motivo}): só com liberação justificada do médico`, { motivo });
    if (motivo && b.liberacao_viva) {
      const { rows: [m] } = await db.query(`SELECT kind, active FROM professionals WHERE id = $1`, [b.liberacao_viva.medico_id]);
      if (!m || !m.active || m.kind !== 'medico') throw new AppError(422, 'MEDICO_INVALIDO', 'A liberação precisa ser de um médico ativo');
      liberacao = b.liberacao_viva;
    }
  }
  const dose = v.annual ? noAno + 1 : ant.length + 1;
  await db.query(`UPDATE vaccine_lots SET doses_available = doses_available - 1 WHERE id = $1`, [l.id]);
  const { rows: [im] } = await db.query(
    `INSERT INTO immunizations (tenant_id, patient_id, vaccine_id, lot_id, dose_number, site, nurse_id, live_release, live_release_by, notes, applied_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [ctx.tenantId, patientId, v.id, l.id, dose, b.local, b.profissional_id, liberacao?.justificativa ?? null, liberacao?.medico_id ?? null, b.observacao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'immunization', entityId: im.id, action: 'aplicacao',
                         diff: { vacina: v.name, lote: l.lot, dose, liberacao_viva: liberacao ? liberacao.justificativa : undefined } });
  return carteira(db, ctx, { paciente_id: patientId });
}

export async function carteira(db: Db, ctx: Ctx, q: { paciente_id?: string; prontuario?: string }) {
  const patientId = q.paciente_id ?? await pacientePor(db, { prontuario: q.prontuario });
  const hoje = hojeDe(ctx);
  const { rows: [p] } = await db.query(`SELECT id, name, medical_record, birth_date FROM patients WHERE id = $1`, [patientId]);
  if (!p) throw notFound('Paciente');
  const [{ rows: vs }, { rows: ds }] = await Promise.all([
    db.query(`SELECT * FROM vaccines WHERE active ORDER BY name`),
    db.query(`SELECT i.*, v.name AS vacina, v.kind, l.lot, l.manufacturer, n.name AS enfermeiro, m.name AS medico_liberacao
                FROM immunizations i JOIN vaccines v ON v.id = i.vaccine_id JOIN vaccine_lots l ON l.id = i.lot_id
                JOIN professionals n ON n.id = i.nurse_id LEFT JOIN professionals m ON m.id = i.live_release_by
               WHERE i.patient_id = $1 ORDER BY i.applied_at DESC`, [patientId]),
  ]);
  const quimio = await emQuimioterapia(db, patientId);
  const esquemas = vs.map((v: any) => {
    const feitas = ds.filter((d: any) => d.vaccine_id === v.id);
    const ultima = feitas[0]?.applied_at as Date | undefined;
    const noAno = feitas.filter((d: any) => new Date(d.applied_at).getTime() > Date.now() - 365 * 864e5).length;
    const completo = v.annual ? noAno >= 1 : feitas.length >= v.doses;
    const proxima = !completo ? (ultima && v.min_interval_days ? new Date(new Date(ultima).getTime() + v.min_interval_days * 864e5).toLocaleDateString('sv-SE', { timeZone: ctx.timezone }) : hoje)
      : v.annual && ultima ? new Date(new Date(ultima).getTime() + 365 * 864e5).toLocaleDateString('sv-SE', { timeZone: ctx.timezone }) : null;
    return { vacina_id: v.id, vacina: v.name, tipo: v.kind, anual: v.annual, doses_esquema: v.doses, doses_aplicadas: feitas.length, completo,
             proxima_a_partir_de: proxima, contraindicada_agora: v.kind === 'viva' && !!quimio };
  });
  return {
    paciente: { id: p.id, nome: p.name, prontuario: p.medical_record }, em_quimioterapia: quimio,
    doses: ds.map((d: any) => ({ id: d.id, vacina: d.vacina, tipo: d.kind, dose: d.dose_number, em: d.applied_at, lote: d.lot, fabricante: d.manufacturer, local: d.site,
                                 enfermeiro: d.enfermeiro, liberacao_viva: d.live_release ? { medico: d.medico_liberacao, justificativa: d.live_release } : null, observacao: d.notes })),
    esquemas,
  };
}

export async function registrarTemperatura(db: Db, ctx: Ctx, b: z.infer<typeof temperaturaSchema>) {
  const fora = b.minima < 2 || b.maxima > 8;
  if (fora && !b.conduta)
    throw new AppError(422, 'CONDUTA_OBRIGATORIA', 'Temperatura fora de 2 a 8 °C: registre a conduta (ajuste, transferência das vacinas, contato com a coordenação de imunização)');
  const { rows: [r] } = await db.query(
    `INSERT INTO cold_chain_readings (tenant_id, equipment, temp_current, temp_min, temp_max, out_of_range, conduct, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [ctx.tenantId, b.equipamento, b.atual, b.minima, b.maxima, fora, b.conduta ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'cold_chain', entityId: r.id, action: 'leitura', diff: { ...b, fora_da_faixa: fora } });
  return leituraView(r);
}
const leituraView = (r: any) => ({ id: r.id, equipamento: r.equipment, em: r.measured_at, atual: n(r.temp_current), minima: n(r.temp_min), maxima: n(r.temp_max),
                                   fora_da_faixa: r.out_of_range, conduta: r.conduct, registrado_por: r.recorded_by });

export async function painelImunizacao(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const { vacinas } = await listarVacinas(db, ctx);
  const lotes = vacinas.flatMap((v: any) => v.lotes);
  const em30 = new Date(Date.parse(`${hoje}T12:00:00Z`) + 30 * 864e5).toISOString().slice(0, 10);   // a partir do dia do hospital
  const { rows: leituras } = await db.query(`SELECT * FROM cold_chain_readings WHERE measured_at > now() - interval '7 days' ORDER BY measured_at DESC LIMIT 200`);
  const { rows: ultimas } = await db.query(
    `SELECT DISTINCT ON (equipment) * FROM cold_chain_readings ORDER BY equipment, measured_at DESC`);
  const { rows: aplic } = await db.query(
    `SELECT i.id, i.applied_at, i.dose_number, i.live_release, p.name AS paciente, p.medical_record AS prontuario, v.name AS vacina, l.lot
       FROM immunizations i JOIN patients p ON p.id = i.patient_id JOIN vaccines v ON v.id = i.vaccine_id JOIN vaccine_lots l ON l.id = i.lot_id
      WHERE i.applied_at > now() - interval '30 days' ORDER BY i.applied_at DESC LIMIT 200`);
  return {
    resumo: {
      aplicacoes_hoje: aplic.filter((a: any) => new Date(a.applied_at).toLocaleDateString('sv-SE', { timeZone: ctx.timezone }) === hoje).length,
      aplicacoes_30_dias: aplic.length, liberacoes_viva_30_dias: aplic.filter((a: any) => a.live_release).length,
      lotes_vencendo_30_dias: lotes.filter((l: any) => !l.vencido && l.validade <= em30 && l.doses_disponiveis > 0).length,
      lotes_vencidos_com_doses: lotes.filter((l: any) => l.vencido && l.doses_disponiveis > 0).length,
      vacinas_sem_estoque: vacinas.filter((v: any) => v.ativa && v.estoque === 0).length,
      leituras_fora_7_dias: leituras.filter((r: any) => r.out_of_range).length,
      equipamentos_sem_leitura_hoje: ultimas.filter((r: any) => new Date(r.measured_at).toLocaleDateString('sv-SE', { timeZone: ctx.timezone }) !== hoje).map((r: any) => r.equipment),
    },
    vacinas, leituras: leituras.map(leituraView),
    aplicacoes: aplic.map((a: any) => ({ id: a.id, em: a.applied_at, paciente: a.paciente, prontuario: a.prontuario, vacina: a.vacina, dose: a.dose_number, lote: a.lot,
                                         liberacao_viva: !!a.live_release })),
  };
}

/** Vacina de vírus vivo aplicada nos últimos 30 dias (alerta na prescrição de quimioterapia). */
export async function vacinaVivaRecente(db: Db, patientId: string) {
  const { rows: [r] } = await db.query(
    `SELECT v.name, i.applied_at FROM immunizations i JOIN vaccines v ON v.id = i.vaccine_id
      WHERE i.patient_id = $1 AND v.kind = 'viva' AND i.applied_at > now() - interval '30 days' ORDER BY i.applied_at DESC LIMIT 1`, [patientId]);
  return r ? { vacina: r.name as string, em: r.applied_at as Date } : null;
}
