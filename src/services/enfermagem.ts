/**
 * Enfermagem na central de infusão (ADR-029).
 *  - sinais vitais pré, durante e pós-infusão, com alertas (febre, hipotensão, taquicardia, SpO2, dor, peso diferente do da prescrição);
 *  - checagem à beira do leito: cada droga da prescrição validada só começa com a dupla conferência (quem administra e um segundo
 *    profissional), todos os itens da checagem confirmados, a dose do rótulo igual à prescrita e os sinais pré-infusão registrados;
 *  - reações infusionais e extravasamento com grau CTCAE; grau ≥ 3 ou extravasamento vira notificação na Segurança do paciente.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { notificarEvento } from './segurancaPaciente.js';
import { precaucoesAtivas } from './ccih.js';
import { alergiasAtivas } from './prontuario.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const CHECAGEM = ['paciente', 'droga', 'dose', 'via', 'tempo_infusao', 'validade', 'acesso_venoso'] as const;
const CHECAGEM_TXT: Record<string, string> = {
  paciente: 'paciente certo (2 identificadores)', droga: 'droga certa', dose: 'dose certa', via: 'via certa',
  tempo_infusao: 'tempo de infusão', validade: 'validade e integridade da bolsa', acesso_venoso: 'acesso venoso pérvio (refluxo)',
};
const TIPOS_REACAO = ['hipersensibilidade', 'reacao_infusional', 'extravasamento', 'nausea_vomito', 'hipotensao', 'outra'] as const;

export const painelEnfSchema = z.object({ data: dia.optional() });
export const sinaisSchema = z.object({
  atendimento: z.string().trim().min(3).max(40),
  profissional_id: z.string().uuid(),
  fase: z.enum(['pre', 'durante', 'pos']),
  temperatura: z.number().min(30).max(45).optional(),
  fc: z.number().int().min(20).max(250).optional(),
  fr: z.number().int().min(4).max(80).optional(),
  pas: z.number().int().min(40).max(300).optional(),
  pad: z.number().int().min(20).max(200).optional(),
  spo2: z.number().int().min(30).max(100).optional(),
  dor: z.number().int().min(0).max(10).optional(),
  peso: z.number().min(2).max(350).optional(),
  observacao: z.string().trim().max(1000).optional(),
}).refine((b) => ['temperatura', 'fc', 'fr', 'pas', 'pad', 'spo2', 'dor', 'peso'].some((k) => (b as any)[k] !== undefined),
  { message: 'Informe ao menos um sinal vital' });
export const administracaoSchema = z.object({
  item_id: z.string().uuid(),                         // droga da prescrição
  profissional_id: z.string().uuid(),                 // quem administra (enfermeiro)
  conferente_id: z.string().uuid(),                   // segunda conferência
  dose_mg: z.number().positive().max(100000),         // dose do rótulo da bolsa
  lote: z.string().trim().max(60).optional(),
  checagem: z.object(Object.fromEntries(CHECAGEM.map((c) => [c, z.boolean()])) as Record<(typeof CHECAGEM)[number], z.ZodBoolean>),
  observacao: z.string().trim().max(1000).optional(),
});
export const fimAdmSchema = z.object({ observacao: z.string().trim().max(1000).optional() });
export const interrupcaoSchema = z.object({ motivo: z.string().trim().min(5).max(500) });
export const reacaoSchema = z.object({
  atendimento: z.string().trim().min(3).max(40),
  administracao_id: z.string().uuid().optional(),
  profissional_id: z.string().uuid(),
  tipo: z.enum(TIPOS_REACAO),
  grau: z.number().int().min(1).max(5),
  descricao: z.string().trim().min(5).max(2000),
  conduta: z.string().trim().min(5).max(2000),
  interromper: z.boolean().default(false),
});

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const n = (x: any) => (x === null || x === undefined ? null : Number(x));
const virgula = (x: number) => String(x).replace('.', ',');

async function profissional(db: Db, id: string, kinds: string[], papel: string) {
  const { rows: [p] } = await db.query(`SELECT id, name, kind, active FROM professionals WHERE id = $1`, [id]);
  if (!p || !p.active || !kinds.includes(p.kind))
    throw new AppError(422, 'PROFISSIONAL_INVALIDO', `${papel} precisa ser ${kinds.length > 1 ? 'um profissional ativo (enfermeiro, farmacêutico ou médico)' : 'um enfermeiro ativo'}`);
  return p;
}

async function atendimentoPorProtocolo(db: Db, protocolo: string) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.type, a.status, a.patient_id, a.start_at, ch.code AS poltrona
       FROM appointments a LEFT JOIN chairs ch ON ch.id = a.chair_id WHERE a.protocol = upper($1)`, [protocolo]);
  if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${protocolo} não encontrado`);
  if (a.type !== 'medicacao') throw new AppError(422, 'ATENDIMENTO_NAO_E_INFUSAO', 'O atendimento não é uma infusão');
  return a;
}

/** Alertas dos sinais vitais; o peso é comparado ao da prescrição ativa (a dose foi calculada com ele). */
export function alertasSinais(b: Partial<z.infer<typeof sinaisSchema>>, pesoPrescricao?: number | null) {
  const al: string[] = [];
  if (b.temperatura !== undefined && b.temperatura >= 37.8) al.push(`Febre ${virgula(b.temperatura)} °C: avaliar neutropenia febril antes de infundir`);
  if (b.pas !== undefined && b.pas < 90) al.push(`Hipotensão (PAS ${b.pas} mmHg)`);
  if ((b.pas !== undefined && b.pas >= 180) || (b.pad !== undefined && b.pad >= 110)) al.push(`Pressão elevada (${b.pas ?? '—'}/${b.pad ?? '—'} mmHg)`);
  if (b.fc !== undefined && (b.fc > 120 || b.fc < 50)) al.push(`Frequência cardíaca ${b.fc} bpm`);
  if (b.fr !== undefined && b.fr > 24) al.push(`Frequência respiratória ${b.fr} irpm`);
  if (b.spo2 !== undefined && b.spo2 < 92) al.push(`SpO2 ${b.spo2}%`);
  if (b.dor !== undefined && b.dor >= 7) al.push(`Dor intensa (${b.dor}/10)`);
  if (b.peso !== undefined && pesoPrescricao && Math.abs(b.peso - pesoPrescricao) / pesoPrescricao > 0.05)
    al.push(`Peso ${virgula(b.peso)} kg difere mais de 5% do usado na prescrição (${virgula(pesoPrescricao)} kg): confirmar a dose com o médico`);
  return al;
}

async function prescricaoAtiva(db: Db, apptId: string) {
  const { rows: [q] } = await db.query(
    `SELECT id, code, status, weight_kg FROM chemo_prescriptions WHERE appointment_id = $1 AND status IN ('prescrita','validada')`, [apptId]);
  return q ?? null;
}

export async function registrarSinais(db: Db, ctx: Ctx, b: z.infer<typeof sinaisSchema>) {
  const a = await atendimentoPorProtocolo(db, b.atendimento);
  const ok = b.fase === 'pre' ? ['agendado', 'confirmado', 'em_atendimento'] : b.fase === 'durante' ? ['em_atendimento'] : ['em_atendimento', 'realizado'];
  if (!ok.includes(a.status)) throw new AppError(422, 'FASE_INVALIDA', `Sinais ${b.fase === 'pre' ? 'pré' : b.fase === 'pos' ? 'pós' : 'durante a'}-infusão não cabem com o atendimento ${a.status}`);
  const nurse = await profissional(db, b.profissional_id, ['enfermeiro'], 'Quem afere');
  const q = await prescricaoAtiva(db, a.id);
  const alertas = alertasSinais(b, n(q?.weight_kg));
  const { rows: [v] } = await db.query(
    `INSERT INTO vital_signs (tenant_id, appointment_id, patient_id, phase, temperature, heart_rate, resp_rate, systolic_bp, diastolic_bp, spo2, pain,
                              weight_kg, alerts, notes, nurse_id, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
    [ctx.tenantId, a.id, a.patient_id, b.fase, b.temperatura ?? null, b.fc ?? null, b.fr ?? null, b.pas ?? null, b.pad ?? null, b.spo2 ?? null,
     b.dor ?? null, b.peso ?? null, JSON.stringify(alertas), b.observacao ?? null, nurse.id, ator(ctx)]);
  await audit(db, ctx, { entity: 'vital_signs', entityId: v.id, action: 'afericao', diff: { atendimento: a.protocol, fase: b.fase, alertas } });
  return { ...sinaisView({ ...v, enfermeiro: nurse.name }), atendimento: a.protocol };
}

const sinaisView = (v: any) => ({
  id: v.id, fase: v.phase, em: v.measured_at, temperatura: n(v.temperature), fc: v.heart_rate, fr: v.resp_rate, pas: v.systolic_bp, pad: v.diastolic_bp,
  spo2: v.spo2, dor: v.pain, peso: n(v.weight_kg), alertas: v.alerts, observacao: v.notes, enfermeiro: v.enfermeiro, registrado_por: v.recorded_by,
});
const admView = (d: any) => ({
  id: d.id, item_id: d.prescription_item_id, droga: d.droga, situacao: d.status, dose_mg: n(d.dose_mg), lote: d.batch,
  enfermeiro: d.enfermeiro, conferente: d.conferente, inicio: d.started_at, fim: d.ended_at,
  duracao_min: d.ended_at ? Math.round((new Date(d.ended_at).getTime() - new Date(d.started_at).getTime()) / 60000) : null,
  motivo_interrupcao: d.interruption_reason, observacao: d.notes,
});
const reacaoView = (r: any) => ({
  id: r.id, tipo: r.kind, grau: r.grade, em: r.occurred_at, descricao: r.description, conduta: r.conduct, infusao_interrompida: r.infusion_interrupted,
  administracao_id: r.administration_id, notificacao: r.evento ?? null, enfermeiro: r.enfermeiro,
});

export async function iniciarAdministracao(db: Db, ctx: Ctx, b: z.infer<typeof administracaoSchema>) {
  const { rows: [i] } = await db.query(
    `SELECT i.*, q.status AS presc_status, q.code AS presc_code, q.appointment_id, a.status AS appt_status, a.protocol
       FROM chemo_prescription_items i JOIN chemo_prescriptions q ON q.id = i.prescription_id JOIN appointments a ON a.id = q.appointment_id
      WHERE i.id = $1 FOR UPDATE OF i`, [b.item_id]);
  if (!i) throw notFound('Droga da prescrição');
  if (i.presc_status !== 'validada') throw new AppError(422, 'PRESCRICAO_NAO_VALIDADA', `A prescrição ${i.presc_code} está ${i.presc_status}: só a validada pela farmácia vai para a poltrona`);
  if (i.appt_status !== 'em_atendimento') throw new AppError(422, 'ATENDIMENTO_NAO_INICIADO', 'Faça o check-in do paciente na poltrona (atendimento em andamento) antes de administrar');
  const faltando = CHECAGEM.filter((c) => !b.checagem[c]);
  if (faltando.length) throw new AppError(422, 'CHECAGEM_INCOMPLETA', `Checagem à beira do leito incompleta: ${faltando.map((c) => CHECAGEM_TXT[c]).join(', ')}`, { faltando });
  if (b.profissional_id === b.conferente_id) throw new AppError(422, 'MESMO_RESPONSAVEL', 'A dupla checagem precisa de dois profissionais diferentes');
  const nurse = await profissional(db, b.profissional_id, ['enfermeiro'], 'Quem administra');
  const conf = await profissional(db, b.conferente_id, ['enfermeiro', 'farmaceutico', 'medico'], 'Quem confere');
  const prescrita = Number(i.final_mg);
  if (Math.abs(b.dose_mg - prescrita) > Math.max(0.01, prescrita * 0.01))
    throw new AppError(422, 'DOSE_DIVERGENTE', `A bolsa tem ${virgula(b.dose_mg)} e a prescrição validada ${virgula(prescrita)} ${i.dose_unit === 'UI/m2' ? 'UI' : 'mg'}: não administre, devolva à farmácia`,
                       { rotulo: b.dose_mg, prescrita });
  const { rows: [pre] } = await db.query(
    `SELECT 1 FROM vital_signs WHERE appointment_id = $1 AND phase = 'pre' AND measured_at > now() - interval '6 hours'`, [i.appointment_id]);
  if (!pre) throw new AppError(422, 'SINAIS_PRE_OBRIGATORIOS', 'Registre os sinais vitais pré-infusão (das últimas 6 horas) antes de começar');
  const { rows: [ja] } = await db.query(
    `SELECT status FROM drug_administrations WHERE prescription_item_id = $1 AND status <> 'interrompida'`, [i.id]);
  if (ja) throw new AppError(409, 'JA_ADMINISTRADA', `${i.drug} já foi ${ja.status === 'concluida' ? 'administrada' : 'iniciada'} neste atendimento`);
  const { rows: [outra] } = await db.query(
    `SELECT ci.drug FROM drug_administrations d JOIN chemo_prescription_items ci ON ci.id = d.prescription_item_id
      WHERE d.appointment_id = $1 AND d.status = 'em_andamento'`, [i.appointment_id]);
  if (outra) throw new AppError(409, 'OUTRA_EM_ANDAMENTO', `${outra.drug} ainda está em infusão: conclua ou interrompa antes da próxima droga`);
  const { rows: [d] } = await db.query(
    `INSERT INTO drug_administrations (tenant_id, appointment_id, prescription_item_id, dose_mg, batch, checklist, nurse_id, checker_id, started_by, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [ctx.tenantId, i.appointment_id, i.id, b.dose_mg, b.lote ?? null, JSON.stringify(b.checagem), nurse.id, conf.id, ator(ctx), b.observacao ?? null]);
  await audit(db, ctx, { entity: 'drug_administration', entityId: d.id, action: 'inicio', newStatus: 'em_andamento',
                         diff: { atendimento: i.protocol, prescricao: i.presc_code, droga: i.drug, dose_mg: b.dose_mg, lote: b.lote, enfermeiro: nurse.name, conferente: conf.name } });
  return admView({ ...d, droga: i.drug, enfermeiro: nurse.name, conferente: conf.name });
}

async function admAtual(db: Db, id: string) {
  const { rows: [d] } = await db.query(
    `SELECT d.*, i.drug AS droga, n.name AS enfermeiro, c.name AS conferente FROM drug_administrations d
       JOIN chemo_prescription_items i ON i.id = d.prescription_item_id JOIN professionals n ON n.id = d.nurse_id JOIN professionals c ON c.id = d.checker_id
      WHERE d.id = $1 FOR UPDATE OF d`, [id]);
  if (!d) throw notFound('Administração');
  return d;
}

export async function concluirAdministracao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fimAdmSchema>) {
  const d = await admAtual(db, id);
  if (d.status !== 'em_andamento') throw new AppError(422, 'ADMINISTRACAO_ENCERRADA', `A administração já está ${d.status}`);
  const { rows: [x] } = await db.query(
    `UPDATE drug_administrations SET status = 'concluida', ended_at = now(), ended_by = $2, notes = coalesce($3, notes) WHERE id = $1 RETURNING *`,
    [id, ator(ctx), b.observacao ?? null]);
  await audit(db, ctx, { entity: 'drug_administration', entityId: id, action: 'conclusao', oldStatus: 'em_andamento', newStatus: 'concluida' });
  return admView({ ...x, droga: d.droga, enfermeiro: d.enfermeiro, conferente: d.conferente });
}

async function interromper(db: Db, ctx: Ctx, d: any, motivo: string) {
  const { rows: [x] } = await db.query(
    `UPDATE drug_administrations SET status = 'interrompida', ended_at = now(), ended_by = $2, interruption_reason = $3 WHERE id = $1 RETURNING *`,
    [d.id, ator(ctx), motivo]);
  await audit(db, ctx, { entity: 'drug_administration', entityId: d.id, action: 'interrupcao', oldStatus: 'em_andamento', newStatus: 'interrompida', reason: motivo });
  return admView({ ...x, droga: d.droga, enfermeiro: d.enfermeiro, conferente: d.conferente });
}

export async function interromperAdministracao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof interrupcaoSchema>) {
  const d = await admAtual(db, id);
  if (d.status !== 'em_andamento') throw new AppError(422, 'ADMINISTRACAO_ENCERRADA', `A administração já está ${d.status}`);
  return interromper(db, ctx, d, b.motivo);
}

const TIPO_TXT: Record<string, string> = {
  hipersensibilidade: 'Reação de hipersensibilidade', reacao_infusional: 'Reação infusional', extravasamento: 'Extravasamento',
  nausea_vomito: 'Náusea e vômito', hipotensao: 'Hipotensão', outra: 'Reação',
};
const DANO_POR_GRAU = (g: number) => (g >= 5 ? 'obito' : g === 4 ? 'grave' : g === 3 ? 'moderado' : 'leve');

export async function registrarReacao(db: Db, ctx: Ctx, b: z.infer<typeof reacaoSchema>) {
  const a = await atendimentoPorProtocolo(db, b.atendimento);
  if (!['em_atendimento', 'realizado'].includes(a.status)) throw new AppError(422, 'ATENDIMENTO_NAO_INICIADO', `O atendimento está ${a.status}`);
  const nurse = await profissional(db, b.profissional_id, ['enfermeiro'], 'Quem registra');
  let adm: any = null;
  if (b.administracao_id) {
    adm = await admAtual(db, b.administracao_id);
    if (adm.appointment_id !== a.id) throw new AppError(422, 'ADMINISTRACAO_DE_OUTRO_ATENDIMENTO', 'A administração é de outro atendimento');
  } else if (b.interromper) {
    const { rows: [x] } = await db.query(`SELECT id FROM drug_administrations WHERE appointment_id = $1 AND status = 'em_andamento'`, [a.id]);
    if (x) adm = await admAtual(db, x.id);
  }
  const interrompida = b.interromper && adm?.status === 'em_andamento';
  if (interrompida) await interromper(db, ctx, adm, `${TIPO_TXT[b.tipo]} grau ${b.grau}: ${b.descricao}`.slice(0, 500));
  let evento: { id: string; codigo: string } | null = null;
  if (b.grau >= 3 || b.tipo === 'extravasamento') {
    const e = await notificarEvento(db, ctx, {
      ocorrido_em: new Date().toISOString(), local: `Central de infusão${a.poltrona ? ` · poltrona ${a.poltrona}` : ''}`,
      categoria: b.tipo === 'extravasamento' ? 'extravasamento' : 'quimioterapia', tipo: 'evento_adverso', dano: DANO_POR_GRAU(b.grau) as any,
      descricao: `${TIPO_TXT[b.tipo]} grau ${b.grau} (CTCAE)${adm ? ` durante ${adm.droga}` : ''}: ${b.descricao}`.slice(0, 4000),
      acao_imediata: b.conduta, atendimento: a.protocol,
    });
    evento = { id: e.id, codigo: e.codigo };
  }
  const { rows: [r] } = await db.query(
    `INSERT INTO infusion_reactions (tenant_id, appointment_id, patient_id, administration_id, kind, grade, description, conduct, infusion_interrupted,
                                     safety_event_id, nurse_id, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [ctx.tenantId, a.id, a.patient_id, adm?.id ?? null, b.tipo, b.grau, b.descricao, b.conduta, interrompida, evento?.id ?? null, nurse.id, ator(ctx)]);
  await audit(db, ctx, { entity: 'infusion_reaction', entityId: r.id, action: 'registro',
                         diff: { atendimento: a.protocol, tipo: b.tipo, grau: b.grau, interrompida, notificacao: evento?.codigo } });
  return { ...reacaoView({ ...r, evento, enfermeiro: nurse.name }), atendimento: a.protocol };
}

/** Painel do dia: infusões com poltrona, prescrição, drogas e o que já foi administrado, sinais e reações. */
export async function painelEnfermagem(db: Db, ctx: Ctx, q: z.infer<typeof painelEnfSchema>) {
  const data = q.data ?? hojeDe(ctx);
  const { rows: ats } = await db.query(
    `SELECT a.id, a.protocol, a.status, a.start_at, a.end_at, a.cycle_number, a.pharma_validation_status, a.patient_id, p.name AS paciente,
            p.medical_record AS prontuario, t.code AS protocolo, ch.code AS poltrona
       FROM appointments a JOIN patients p ON p.id = a.patient_id LEFT JOIN therapy_protocols t ON t.id = a.therapy_protocol_id
       LEFT JOIN chairs ch ON ch.id = a.chair_id
      WHERE a.type = 'medicacao' AND (a.start_at AT TIME ZONE $1)::date = $2::date AND a.status NOT IN ('cancelado','reagendado')
      ORDER BY a.start_at, ch.code`, [ctx.timezone, data]);
  const ids = ats.map((a: any) => a.id);
  const det = await detalhes(db, ids);
  const prec = await precaucoesAtivas(db, [...new Set(ats.map((a: any) => a.patient_id as string))]);
  const alg = await alergiasAtivas(db, [...new Set(ats.map((a: any) => a.patient_id as string))]);
  const infusoes = ats.map((a: any) => {
    const d = det.get(a.id)!;
    const pre = d.sinais.find((s: any) => s.fase === 'pre');
    const ultimo = d.sinais[d.sinais.length - 1] ?? null;
    const itens = d.prescricao?.itens ?? [];
    return {
      id: a.id, atendimento: a.protocol, situacao: a.status, inicio: a.start_at, fim: a.end_at, ciclo: a.cycle_number, poltrona: a.poltrona,
      paciente: { id: a.patient_id, nome: a.paciente, prontuario: a.prontuario, precaucoes: (prec.get(a.patient_id) ?? []).map((x: any) => ({ tipo: x.tipo, motivo: x.motivo })),
                  alergias: alg.get(a.patient_id) ?? [] },
      protocolo: a.protocolo, validacao_farmaceutica: a.pharma_validation_status,
      prescricao: d.prescricao, sinais_pre: !!pre, ultimos_sinais: ultimo, sinais: d.sinais, administracoes: d.adm, reacoes: d.reacoes,
      em_infusao: d.adm.find((x: any) => x.situacao === 'em_andamento')?.droga ?? null,
      drogas_concluidas: itens.filter((i: any) => i.administracao?.situacao === 'concluida').length, drogas_total: itens.length,
      pendencias: [
        ...(!d.prescricao ? ['sem prescrição'] : d.prescricao.situacao !== 'validada' ? ['prescrição não validada'] : []),
        ...(!pre && a.status !== 'realizado' ? ['sinais pré-infusão'] : []),
      ],
    };
  });
  const { rows: [m] } = await db.query(
    `SELECT count(*) FILTER (WHERE kind = 'extravasamento')::int AS extravasamentos, count(*) FILTER (WHERE grade >= 3)::int AS graves,
            count(*)::int AS reacoes FROM infusion_reactions WHERE occurred_at > now() - interval '30 days'`);
  return {
    data,
    resumo: {
      infusoes: infusoes.length, na_poltrona: infusoes.filter((i: any) => i.situacao === 'em_atendimento').length,
      em_infusao: infusoes.filter((i: any) => i.em_infusao).length,
      sem_sinais_pre: infusoes.filter((i: any) => !i.sinais_pre && ['confirmado', 'agendado', 'em_atendimento'].includes(i.situacao)).length,
      sem_prescricao_validada: infusoes.filter((i: any) => i.prescricao?.situacao !== 'validada' && i.situacao !== 'realizado').length,
      reacoes_hoje: infusoes.reduce((s: number, i: any) => s + i.reacoes.length, 0),
      reacoes_30_dias: m.reacoes, graves_30_dias: m.graves, extravasamentos_30_dias: m.extravasamentos,
    },
    infusoes,
  };
}

async function detalhes(db: Db, ids: string[]) {
  const out = new Map<string, { prescricao: any; sinais: any[]; adm: any[]; reacoes: any[] }>();
  for (const id of ids) out.set(id, { prescricao: null, sinais: [], adm: [], reacoes: [] });
  if (!ids.length) return out;
  const [{ rows: qs }, { rows: its }, { rows: ss }, { rows: ds }, { rows: rs }] = await Promise.all([
    db.query(`SELECT q.id, q.code, q.status, q.appointment_id, q.weight_kg, q.bsa, pr.name AS prescritor FROM chemo_prescriptions q
                JOIN professionals pr ON pr.id = q.prescriber_id
               WHERE q.appointment_id = ANY($1) AND q.status IN ('prescrita','validada')`, [ids]),
    db.query(`SELECT i.* FROM chemo_prescription_items i JOIN chemo_prescriptions q ON q.id = i.prescription_id
               WHERE q.appointment_id = ANY($1) AND q.status IN ('prescrita','validada') ORDER BY i.position, i.drug`, [ids]),
    db.query(`SELECT v.*, n.name AS enfermeiro FROM vital_signs v JOIN professionals n ON n.id = v.nurse_id
               WHERE v.appointment_id = ANY($1) ORDER BY v.measured_at`, [ids]),
    db.query(`SELECT d.*, i.drug AS droga, n.name AS enfermeiro, c.name AS conferente FROM drug_administrations d
                JOIN chemo_prescription_items i ON i.id = d.prescription_item_id JOIN professionals n ON n.id = d.nurse_id
                JOIN professionals c ON c.id = d.checker_id WHERE d.appointment_id = ANY($1) ORDER BY d.started_at`, [ids]),
    db.query(`SELECT r.*, n.name AS enfermeiro, e.code AS evento_codigo FROM infusion_reactions r JOIN professionals n ON n.id = r.nurse_id
                LEFT JOIN safety_events e ON e.id = r.safety_event_id WHERE r.appointment_id = ANY($1) ORDER BY r.occurred_at`, [ids]),
  ]);
  for (const v of ss) out.get(v.appointment_id)!.sinais.push(sinaisView(v));
  for (const d of ds) out.get(d.appointment_id)!.adm.push(admView(d));
  for (const r of rs) out.get(r.appointment_id)!.reacoes.push(reacaoView({ ...r, evento: r.safety_event_id ? { id: r.safety_event_id, codigo: r.evento_codigo } : null }));
  for (const q of qs) {
    const adm = out.get(q.appointment_id)!.adm;
    out.get(q.appointment_id)!.prescricao = {
      id: q.id, codigo: q.code, situacao: q.status, prescritor: q.prescritor, peso: n(q.weight_kg), sc: n(q.bsa),
      itens: its.filter((i: any) => i.prescription_id === q.id).map((i: any) => {
        const feitas = adm.filter((x: any) => x.item_id === i.id);
        return { id: i.id, posicao: i.position, droga: i.drug, dose: Number(i.final_mg), unidade: i.dose_unit === 'UI/m2' ? 'UI' : 'mg', via: i.route,
                 infusao: i.infusion, administracao: feitas.find((x: any) => x.situacao !== 'interrompida') ?? feitas[feitas.length - 1] ?? null };
      }),
    };
  }
  return out;
}
