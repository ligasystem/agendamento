/**
 * CCIH: controle de infecção (ADR-031).
 *  - antimicrobiano: pedido com indicação, sítio, cultura e duração prevista; a CCIH (admin) aprova ou reprova, sem decidir o que ela
 *    mesma registrou; revisão obrigatória no 3º dia (manter, descalonar, trocar, suspender) e encerramento;
 *  - IRAS: notificação de infecção relacionada à assistência com dispositivo e germe; germe multirresistente abre precaução de contato;
 *    a CCIH confirma (critério) ou descarta;
 *  - precauções de isolamento ativas por paciente, visíveis na central de infusão; só a CCIH encerra.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const SITIOS_ATB = ['neutropenia_febril', 'corrente_sanguinea', 'pulmonar', 'urinaria', 'pele_partes_moles', 'abdominal', 'sitio_cirurgico', 'outro'] as const;
const SITIOS_IRAS = ['corrente_sanguinea', 'pulmonar', 'urinaria', 'pele_partes_moles', 'sitio_cirurgico', 'outro'] as const;
const RESISTENCIAS = ['nenhuma', 'mrsa', 'vre', 'esbl', 'kpc', 'carbapenem_resistente', 'outra_mr'] as const;
const RES_TXT: Record<string, string> = { mrsa: 'MRSA', vre: 'VRE', esbl: 'ESBL', kpc: 'KPC', carbapenem_resistente: 'resistente a carbapenêmico', outra_mr: 'multirresistente' };
const pacienteRef = { atendimento: z.string().trim().min(3).max(40).optional(), prontuario: z.string().trim().min(1).max(40).optional() };
const umDos = (b: { atendimento?: string; prontuario?: string }) => !!b.atendimento !== !!b.prontuario;
const MSG_REF = { message: 'Informe o atendimento ou o prontuário (um dos dois)' };

export const atbSchema = z.object({
  ...pacienteRef,
  prescritor_id: z.string().uuid(),
  droga: z.string().trim().min(3).max(120),
  dose: z.string().trim().min(2).max(120),
  via: z.enum(['IV', 'VO', 'IM']).default('IV'),
  indicacao: z.enum(['empirica', 'terapeutica', 'profilatica']),
  sitio: z.enum(SITIOS_ATB),
  cultura_coletada: z.boolean(),
  inicio: dia.optional(),
  dias_previstos: z.number().int().min(1).max(60),
  justificativa: z.string().trim().min(10).max(2000),
}).refine(umDos, MSG_REF);
export const decisaoAtbSchema = z.object({ decisao: z.enum(['aprovada', 'reprovada']), observacao: z.string().trim().max(1000).optional() })
  .refine((b) => b.decisao === 'aprovada' || (b.observacao?.length ?? 0) >= 5, { message: 'Explique a reprovação (o que a CCIH recomenda)', path: ['observacao'] });
export const revisaoAtbSchema = z.object({ conduta: z.enum(['manter', 'descalonar', 'trocar', 'suspender']), observacao: z.string().trim().min(5).max(1000) });
export const fimAtbSchema = z.object({ motivo: z.string().trim().min(5).max(500) });
export const irasSchema = z.object({
  ...pacienteRef,
  sitio: z.enum(SITIOS_IRAS),
  dispositivo: z.enum(['nenhum', 'cateter_central', 'cateter_implantado', 'picc', 'sonda_vesical', 'ventilacao']).default('nenhum'),
  inicio: dia,
  microrganismo: z.string().trim().max(120).optional(),
  resistencia: z.enum(RESISTENCIAS).default('nenhuma'),
  descricao: z.string().trim().min(10).max(2000),
}).refine(umDos, MSG_REF).refine((b) => b.resistencia === 'nenhuma' || !!b.microrganismo, { message: 'Informe o microrganismo resistente', path: ['microrganismo'] });
export const fechamentoIrasSchema = z.object({ situacao: z.enum(['confirmada', 'descartada']), criterio: z.string().trim().min(5).max(1000) });
export const precaucaoSchema = z.object({ ...pacienteRef, tipo: z.enum(['contato', 'goticulas', 'aerossois', 'protetora']), motivo: z.string().trim().min(5).max(500) })
  .refine(umDos, MSG_REF);
export const fimPrecaucaoSchema = z.object({ motivo: z.string().trim().min(5).max(500) });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const somaDias = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const diasEntre = (a: string, b: string) => Math.round((new Date(`${b}T12:00:00Z`).getTime() - new Date(`${a}T12:00:00Z`).getTime()) / 864e5);
const ymd = (d: any) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));

async function paciente(db: Db, b: { atendimento?: string; prontuario?: string }) {
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT id, patient_id FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
    return { patientId: a.patient_id as string, apptId: a.id as string | null };
  }
  const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE medical_record = $1`, [b.prontuario]);
  if (!p) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', `Prontuário ${b.prontuario} não encontrado`);
  return { patientId: p.id as string, apptId: null };
}

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

// ------------------------------------------------------------------ antimicrobianos
const ATB_SQL = `
  SELECT r.*, p.name AS paciente, p.medical_record AS prontuario, pr.name AS prescritor, a.protocol AS atendimento
    FROM antimicrobial_requests r JOIN patients p ON p.id = r.patient_id JOIN professionals pr ON pr.id = r.prescriber_id
    LEFT JOIN appointments a ON a.id = r.appointment_id`;

function atbView(r: any, hoje: string) {
  const inicio = ymd(r.started_on), fimPrevisto = somaDias(inicio, r.planned_days - 1), revisao = ymd(r.review_due);
  const ativo = r.status === 'aprovada';
  const alertas: string[] = [];
  if (!r.culture_collected && r.indication !== 'profilatica') alertas.push('Sem cultura coletada antes do antimicrobiano');
  if (r.indication === 'profilatica' && r.planned_days > 1) alertas.push(`Profilaxia por ${r.planned_days} dias: a recomendação usual é até 24 horas`);
  if (ativo && !r.reviewed_at && hoje >= revisao) alertas.push(`Revisão do 3º dia pendente desde ${revisao.split('-').reverse().join('/')}`);
  if (ativo && hoje >= fimPrevisto) alertas.push(hoje > fimPrevisto ? 'Passou da duração prevista: encerrar ou justificar' : 'Último dia previsto');
  return {
    id: r.id, codigo: r.code, situacao: r.status, paciente: { id: r.patient_id, nome: r.paciente, prontuario: r.prontuario }, atendimento: r.atendimento,
    prescritor: r.prescritor, droga: r.drug, dose: r.dose, via: r.route, indicacao: r.indication, sitio: r.infection_site, cultura_coletada: r.culture_collected,
    inicio, dias_previstos: r.planned_days, fim_previsto: fimPrevisto, dia_atual: ativo ? diasEntre(inicio, hoje) + 1 : null, justificativa: r.justification,
    solicitado: { por: r.requested_by, em: r.requested_at },
    decisao: r.decided_at ? { por: r.decided_by, em: r.decided_at, observacao: r.decision_notes } : null,
    revisao_prevista: revisao, revisao: r.reviewed_at ? { por: r.reviewed_by, em: r.reviewed_at, conduta: r.review_conduct, observacao: r.review_notes } : null,
    encerramento: r.ended_at ? { por: r.ended_by, em: r.ended_at, motivo: r.end_reason } : null,
    alertas,
  };
}

async function obterAtb(db: Db, ctx: Ctx, id: string) {
  const { rows: [r] } = await db.query(`${ATB_SQL} WHERE r.id = $1`, [id]);
  if (!r) throw notFound('Pedido de antimicrobiano');
  return atbView(r, hojeDe(ctx));
}

export async function solicitarAtb(db: Db, ctx: Ctx, b: z.infer<typeof atbSchema>) {
  const { patientId, apptId } = await paciente(db, b);
  const { rows: [med] } = await db.query(`SELECT kind, active FROM professionals WHERE id = $1`, [b.prescritor_id]);
  if (!med || !med.active || med.kind !== 'medico') throw new AppError(422, 'PRESCRITOR_INVALIDO', 'O prescritor precisa ser um médico ativo');
  const hoje = hojeDe(ctx), inicio = b.inicio ?? hoje;
  if (inicio > somaDias(hoje, 1) || inicio < somaDias(hoje, -7)) throw new AppError(422, 'INICIO_INVALIDO', 'O início precisa estar entre 7 dias atrás e amanhã');
  const { rows: [dup] } = await db.query(
    `SELECT code FROM antimicrobial_requests WHERE patient_id = $1 AND lower(drug) = lower($2) AND status IN ('aguardando','aprovada')`, [patientId, b.droga]);
  if (dup) throw new AppError(409, 'ANTIMICROBIANO_JA_ATIVO', `${b.droga} já está em uso ou aguardando a CCIH (${dup.code})`);
  const code = await contador(db, ctx, 'AM');
  const { rows: [r] } = await db.query(
    `INSERT INTO antimicrobial_requests (tenant_id, code, patient_id, appointment_id, prescriber_id, drug, dose, route, indication, infection_site,
                                         culture_collected, started_on, planned_days, justification, requested_by, review_due)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
    [ctx.tenantId, code, patientId, apptId, b.prescritor_id, b.droga, b.dose, b.via, b.indicacao, b.sitio, b.cultura_coletada, inicio,
     b.dias_previstos, b.justificativa, ator(ctx), somaDias(inicio, 2)]);
  await audit(db, ctx, { entity: 'antimicrobial_request', entityId: r.id, action: 'solicitacao', newStatus: 'aguardando',
                         diff: { codigo: code, droga: b.droga, indicacao: b.indicacao, sitio: b.sitio, dias: b.dias_previstos } });
  return obterAtb(db, ctx, r.id);
}

async function atbParaAlterar(db: Db, id: string) {
  const { rows: [r] } = await db.query(`SELECT * FROM antimicrobial_requests WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Pedido de antimicrobiano');
  return r;
}

export async function decidirAtb(db: Db, ctx: Ctx, id: string, b: z.infer<typeof decisaoAtbSchema>) {
  const r = await atbParaAlterar(db, id);
  if (r.status !== 'aguardando') throw new AppError(422, 'SITUACAO_INVALIDA', `O pedido está ${r.status}`);
  if (r.requested_by === ator(ctx)) throw new AppError(422, 'MESMO_RESPONSAVEL', 'Quem registrou o pedido não decide: outra pessoa da CCIH avalia');
  const ended = b.decisao === 'reprovada';
  await db.query(
    `UPDATE antimicrobial_requests SET status = $2, decided_by = $3, decided_at = now(), decision_notes = $4,
            ended_at = CASE WHEN $5 THEN now() END, ended_by = CASE WHEN $5 THEN $3 END WHERE id = $1`,
    [id, b.decisao, ator(ctx), b.observacao ?? null, ended]);
  await audit(db, ctx, { entity: 'antimicrobial_request', entityId: id, action: b.decisao === 'aprovada' ? 'aprovacao' : 'reprovacao',
                         oldStatus: 'aguardando', newStatus: b.decisao, reason: b.observacao });
  return obterAtb(db, ctx, id);
}

export async function revisarAtb(db: Db, ctx: Ctx, id: string, b: z.infer<typeof revisaoAtbSchema>) {
  const r = await atbParaAlterar(db, id);
  if (r.status !== 'aprovada') throw new AppError(422, 'SITUACAO_INVALIDA', `O pedido está ${r.status}: só o antimicrobiano em uso é revisado`);
  const suspende = b.conduta === 'suspender';
  await db.query(
    `UPDATE antimicrobial_requests SET reviewed_by = $2, reviewed_at = now(), review_conduct = $3, review_notes = $4,
            status = CASE WHEN $5 THEN 'suspensa' ELSE status END, ended_at = CASE WHEN $5 THEN now() ELSE ended_at END,
            ended_by = CASE WHEN $5 THEN $2 ELSE ended_by END, end_reason = CASE WHEN $5 THEN $4 ELSE end_reason END WHERE id = $1`,
    [id, ator(ctx), b.conduta, b.observacao, suspende]);
  await audit(db, ctx, { entity: 'antimicrobial_request', entityId: id, action: 'revisao', oldStatus: 'aprovada', newStatus: suspende ? 'suspensa' : 'aprovada',
                         reason: b.observacao, diff: { conduta: b.conduta } });
  return obterAtb(db, ctx, id);
}

export async function encerrarAtb(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fimAtbSchema>) {
  const r = await atbParaAlterar(db, id);
  if (r.status !== 'aprovada') throw new AppError(422, 'SITUACAO_INVALIDA', `O pedido está ${r.status}`);
  await db.query(`UPDATE antimicrobial_requests SET status = 'encerrada', ended_by = $2, ended_at = now(), end_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'antimicrobial_request', entityId: id, action: 'encerramento', oldStatus: 'aprovada', newStatus: 'encerrada', reason: b.motivo });
  return obterAtb(db, ctx, id);
}

// ------------------------------------------------------------------ IRAS e precauções
const CASO_SQL = `
  SELECT c.*, p.name AS paciente, p.medical_record AS prontuario, a.protocol AS atendimento
    FROM infection_cases c JOIN patients p ON p.id = c.patient_id LEFT JOIN appointments a ON a.id = c.appointment_id`;
const casoView = (c: any) => ({
  id: c.id, codigo: c.code, situacao: c.status, paciente: { id: c.patient_id, nome: c.paciente, prontuario: c.prontuario }, atendimento: c.atendimento,
  sitio: c.site, dispositivo: c.device, inicio: ymd(c.onset_on), microrganismo: c.microorganism, resistencia: c.resistance, descricao: c.description,
  notificado: { por: c.reported_by, em: c.reported_at }, fechamento: c.closed_at ? { por: c.closed_by, em: c.closed_at, criterio: c.criteria } : null,
  associada_a_cateter: c.site === 'corrente_sanguinea' && ['cateter_central', 'cateter_implantado', 'picc'].includes(c.device),
});
const precaucaoView = (x: any) => ({
  id: x.id, tipo: x.kind, motivo: x.reason, paciente: { id: x.patient_id, nome: x.paciente, prontuario: x.prontuario },
  caso: x.caso ?? null, inicio: { por: x.started_by, em: x.started_at }, fim: x.ended_at ? { por: x.ended_by, em: x.ended_at, motivo: x.end_reason } : null,
});

async function obterCaso(db: Db, id: string) {
  const { rows: [c] } = await db.query(`${CASO_SQL} WHERE c.id = $1`, [id]);
  if (!c) throw notFound('Caso de IRAS');
  return casoView(c);
}

async function abrirPrecaucao(db: Db, ctx: Ctx, patientId: string, tipo: string, motivo: string, casoId: string | null) {
  const { rows: [ja] } = await db.query(`SELECT id FROM patient_precautions WHERE patient_id = $1 AND kind = $2 AND ended_at IS NULL`, [patientId, tipo]);
  if (ja) return { id: ja.id, nova: false };
  const { rows: [x] } = await db.query(
    `INSERT INTO patient_precautions (tenant_id, patient_id, kind, reason, infection_case_id, started_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, patientId, tipo, motivo, casoId, ator(ctx)]);
  await audit(db, ctx, { entity: 'patient_precaution', entityId: x.id, action: 'inicio', diff: { tipo, motivo } });
  return { id: x.id, nova: true };
}

export async function notificarIras(db: Db, ctx: Ctx, b: z.infer<typeof irasSchema>) {
  const { patientId, apptId } = await paciente(db, b);
  const hoje = hojeDe(ctx);
  if (b.inicio > hoje) throw new AppError(422, 'DATA_FUTURA', 'O início da infecção não pode ser no futuro');
  const code = await contador(db, ctx, 'IR');
  const { rows: [c] } = await db.query(
    `INSERT INTO infection_cases (tenant_id, code, patient_id, appointment_id, site, device, onset_on, microorganism, resistance, description, reported_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [ctx.tenantId, code, patientId, apptId, b.sitio, b.dispositivo, b.inicio, b.microrganismo ?? null, b.resistencia, b.descricao, ator(ctx)]);
  await audit(db, ctx, { entity: 'infection_case', entityId: c.id, action: 'notificacao', newStatus: 'investigacao',
                         diff: { codigo: code, sitio: b.sitio, dispositivo: b.dispositivo, resistencia: b.resistencia } });
  let precaucao = null;
  if (b.resistencia !== 'nenhuma')
    precaucao = await abrirPrecaucao(db, ctx, patientId, 'contato', `${b.microrganismo} ${RES_TXT[b.resistencia]} (${code})`, c.id);
  return { ...(await obterCaso(db, c.id)), precaucao_contato: precaucao ? { id: precaucao.id, aberta_agora: precaucao.nova } : null };
}

export async function fecharIras(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fechamentoIrasSchema>) {
  const { rows: [c] } = await db.query(`SELECT status FROM infection_cases WHERE id = $1 FOR UPDATE`, [id]);
  if (!c) throw notFound('Caso de IRAS');
  if (c.status !== 'investigacao') throw new AppError(422, 'SITUACAO_INVALIDA', `O caso já está ${c.status}`);
  await db.query(`UPDATE infection_cases SET status = $2, closed_by = $3, closed_at = now(), criteria = $4 WHERE id = $1`, [id, b.situacao, ator(ctx), b.criterio]);
  await audit(db, ctx, { entity: 'infection_case', entityId: id, action: b.situacao === 'confirmada' ? 'confirmacao' : 'descarte',
                         oldStatus: 'investigacao', newStatus: b.situacao, reason: b.criterio });
  return obterCaso(db, id);
}

export async function iniciarPrecaucao(db: Db, ctx: Ctx, b: z.infer<typeof precaucaoSchema>) {
  const { patientId } = await paciente(db, b);
  const r = await abrirPrecaucao(db, ctx, patientId, b.tipo, b.motivo, null);
  if (!r.nova) throw new AppError(409, 'PRECAUCAO_JA_ATIVA', `O paciente já está em precaução de ${b.tipo}`);
  return (await precaucoesAtivas(db, [patientId])).get(patientId)!.find((x) => x.id === r.id);
}

export async function encerrarPrecaucao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fimPrecaucaoSchema>) {
  const { rows: [x] } = await db.query(`SELECT * FROM patient_precautions WHERE id = $1 FOR UPDATE`, [id]);
  if (!x) throw notFound('Precaução');
  if (x.ended_at) throw new AppError(422, 'PRECAUCAO_ENCERRADA', 'A precaução já foi encerrada');
  await db.query(`UPDATE patient_precautions SET ended_by = $2, ended_at = now(), end_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'patient_precaution', entityId: id, action: 'fim', reason: b.motivo, diff: { tipo: x.kind } });
  return { id, tipo: x.kind, encerrada: true };
}

/** Precauções ativas por paciente (usadas também pela central de infusão). */
export async function precaucoesAtivas(db: Db, patientIds: string[]) {
  const m = new Map<string, any[]>();
  if (!patientIds.length) return m;
  const { rows } = await db.query(
    `SELECT x.*, p.name AS paciente, p.medical_record AS prontuario, c.code AS caso FROM patient_precautions x JOIN patients p ON p.id = x.patient_id
       LEFT JOIN infection_cases c ON c.id = x.infection_case_id WHERE x.patient_id = ANY($1) AND x.ended_at IS NULL ORDER BY x.started_at`, [patientIds]);
  for (const x of rows) { const l = m.get(x.patient_id) ?? []; l.push(precaucaoView(x)); m.set(x.patient_id, l); }
  return m;
}

// ------------------------------------------------------------------ painel
export async function painelCcih(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const { rows: atbs } = await db.query(
    `${ATB_SQL} WHERE r.status IN ('aguardando','aprovada') OR r.requested_at > now() - interval '30 days'
      ORDER BY (r.status = 'aguardando') DESC, (r.status = 'aprovada') DESC, r.requested_at DESC LIMIT 300`);
  const antimicrobianos = atbs.map((r: any) => atbView(r, hoje));
  const { rows: casos } = await db.query(`${CASO_SQL} WHERE c.status = 'investigacao' OR c.onset_on > now() - interval '60 days' ORDER BY (c.status = 'investigacao') DESC, c.onset_on DESC LIMIT 300`);
  const { rows: prec } = await db.query(
    `SELECT x.*, p.name AS paciente, p.medical_record AS prontuario, c.code AS caso FROM patient_precautions x JOIN patients p ON p.id = x.patient_id
       LEFT JOIN infection_cases c ON c.id = x.infection_case_id WHERE x.ended_at IS NULL ORDER BY x.started_at`);
  const { rows: [m] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'confirmada' AND onset_on > now() - interval '30 days')::int AS confirmadas,
            count(*) FILTER (WHERE status = 'confirmada' AND onset_on > now() - interval '30 days' AND site = 'corrente_sanguinea'
                             AND device IN ('cateter_central','cateter_implantado','picc'))::int AS ics_cateter,
            count(*) FILTER (WHERE status <> 'descartada' AND resistance <> 'nenhuma' AND onset_on > now() - interval '30 days')::int AS mr
       FROM infection_cases`);
  const { rows: [d] } = await db.query(
    `SELECT round(avg(extract(epoch FROM decided_at - requested_at) / 3600)::numeric, 1)::float AS horas,
            count(*) FILTER (WHERE status = 'reprovada')::int AS reprovadas, count(*) FILTER (WHERE decided_at IS NOT NULL)::int AS decididas
       FROM antimicrobial_requests WHERE requested_at > now() - interval '30 days'`);
  const ativos = antimicrobianos.filter((a) => a.situacao === 'aprovada');
  return {
    resumo: {
      atb_aguardando: antimicrobianos.filter((a) => a.situacao === 'aguardando').length,
      atb_em_uso: ativos.length,
      revisao_3_dia_pendente: ativos.filter((a) => !a.revisao && hoje >= a.revisao_prevista).length,
      passou_da_duracao: ativos.filter((a) => hoje > a.fim_previsto).length,
      tempo_medio_decisao_h: d.horas, reprovadas_30_dias: d.reprovadas, decididas_30_dias: d.decididas,
      iras_em_investigacao: casos.filter((c: any) => c.status === 'investigacao').length,
      iras_confirmadas_30_dias: m.confirmadas, ics_cateter_30_dias: m.ics_cateter, germes_mr_30_dias: m.mr,
      precaucoes_ativas: prec.length,
    },
    antimicrobianos, casos: casos.map(casoView), precaucoes: prec.map(precaucaoView),
  };
}
