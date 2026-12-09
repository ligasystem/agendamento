/**
 * Pronto-atendimento oncológico com classificação de risco.
 * Chegada → triagem (cor com tempo-alvo até o médico) → atendimento → observação → desfecho.
 * Na triagem o sistema pode só ELEVAR a cor escolhida pela enfermagem, nunca baixar:
 *  - suspeita de neutropenia febril: febre ≥ 37,8 °C com quimioterapia nos últimos 30 dias (informada ou da agenda);
 *  - alerta de sepse: qSOFA ≥ 2 (FR ≥ 22, PAS ≤ 100, alteração do nível de consciência);
 *  - SpO2 < 90% ou PAS < 90 mmHg; dor ≥ 8 (no mínimo amarelo).
 * Neutropenia febril e sepse pedem antibiótico em até 60 minutos da chegada; a alta sem antibiótico registrado exige motivo.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { isValidCpf } from '../lib/format.js';
import { audit } from './audit.js';

const CORES = ['vermelho', 'laranja', 'amarelo', 'verde', 'azul'] as const;
type Cor = typeof CORES[number];
/** Tempo-alvo da chegada ao médico, em minutos (Manchester). */
export const META_MIN: Record<Cor, number> = { vermelho: 0, laranja: 10, amarelo: 60, verde: 120, azul: 240 };
const ANTIBIOTICO_MIN = 60;
const ABERTOS = ['aguardando_triagem', 'aguardando_atendimento', 'em_atendimento', 'em_observacao'];

export const chegadaSchema = z.object({
  paciente: z.object({
    cpf: z.string().regex(/^\d{11}$/).optional(),
    prontuario: z.string().trim().max(40).optional(),
    nome: z.string().trim().min(3).max(160).optional(),
    data_nascimento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).refine((p) => p.cpf || p.prontuario || p.nome, { message: 'Identifique o paciente (CPF, prontuário ou nome)' }),
  queixa: z.string().trim().min(3).max(500),
  chegada: z.enum(['meios_proprios', 'ambulancia', 'samu', 'transferencia']).default('meios_proprios'),
});
export const triagemSchema = z.object({
  cor: z.enum(CORES),
  temperatura: z.number().min(30).max(45).optional(),
  fc: z.number().int().min(20).max(250).optional(),
  fr: z.number().int().min(4).max(80).optional(),
  pas: z.number().int().min(30).max(300).optional(),
  pad: z.number().int().min(10).max(200).optional(),
  spo2: z.number().int().min(30).max(100).optional(),
  dor: z.number().int().min(0).max(10).optional(),
  alteracao_consciencia: z.boolean().default(false),
  ultima_quimio: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  observacao: z.string().trim().max(1000).optional(),
});
export const chamadaSchema = z.object({ profissional_id: z.string().uuid().optional() });
export const desfechoSchema = z.object({
  desfecho: z.enum(['alta', 'internacao', 'transferencia', 'obito']),
  observacao: z.string().trim().max(1000).optional(),
  sem_antibiotico_motivo: z.string().trim().min(10).max(500).optional(),
});
export const evasaoSchema = z.object({ observacao: z.string().trim().max(500).optional() });
export const listaPaSchema = z.object({ dia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const minutos = (de: any, ate: any) => Math.round((new Date(ate).getTime() - new Date(de).getTime()) / 60000);
const pior = (a: Cor, b: Cor): Cor => (CORES.indexOf(a) <= CORES.indexOf(b) ? a : b);

/** Classificação com as regras de elevação. Exportada para teste e para a tela explicar a cor. */
export function classificar(t: z.infer<typeof triagemSchema>, diasDesdeQuimio: number | null) {
  const motivos: string[] = [];
  let cor: Cor = t.cor;
  const eleva = (min: Cor, motivo: string) => { motivos.push(motivo); cor = pior(cor, min); };
  const febre = t.temperatura !== undefined && t.temperatura >= 37.8;
  const neutropenia = febre && diasDesdeQuimio !== null && diasDesdeQuimio <= 30;
  if (neutropenia) eleva('laranja', `Suspeita de neutropenia febril: ${String(t.temperatura).replace('.', ',')} °C com quimioterapia há ${diasDesdeQuimio} dia(s). Antibiótico em até ${ANTIBIOTICO_MIN} min.`);
  const qsofa = [t.fr !== undefined && t.fr >= 22, t.pas !== undefined && t.pas <= 100, t.alteracao_consciencia].filter(Boolean).length;
  const sepse = qsofa >= 2;
  if (sepse) eleva('laranja', `Alerta de sepse: qSOFA ${qsofa}. Antibiótico em até ${ANTIBIOTICO_MIN} min.`);
  if (t.spo2 !== undefined && t.spo2 < 90) eleva('laranja', `SpO2 ${t.spo2}%`);
  if (t.pas !== undefined && t.pas < 90) eleva('laranja', `PAS ${t.pas} mmHg`);
  if (t.dor !== undefined && t.dor >= 8) eleva('amarelo', `Dor ${t.dor}/10`);
  return { cor, motivos, neutropenia, sepse, elevada: cor !== t.cor };
}

const VISITA_SQL = `
  SELECT v.*, to_char(v.last_chemo_on, 'YYYY-MM-DD') AS ultima_quimio_dia, p.name AS paciente, p.medical_record AS prontuario, p.birth_date, pr.name AS medico
    FROM emergency_visits v JOIN patients p ON p.id = v.patient_id LEFT JOIN professionals pr ON pr.id = v.professional_id`;

function view(v: any, agora = new Date()) {
  const aberto = ABERTOS.includes(v.status);
  const meta = v.risk_color ? META_MIN[v.risk_color as Cor] : null;
  const ateMedico = v.seen_at ? minutos(v.arrived_at, v.seen_at) : null;
  const esperando = !v.seen_at && aberto ? minutos(v.arrived_at, agora) : null;
  const precisaAtb = v.febrile_neutropenia_alert || v.sepsis_alert;
  const prazoAtb = precisaAtb ? new Date(new Date(v.arrived_at).getTime() + ANTIBIOTICO_MIN * 60000) : null;
  const idade = v.birth_date ? Math.floor((agora.getTime() - new Date(v.birth_date).getTime()) / (365.25 * 864e5)) : null;
  return {
    id: v.id, codigo: v.code, situacao: v.status,
    paciente: { id: v.patient_id, nome: v.paciente, prontuario: v.prontuario, idade },
    chegada: { em: v.arrived_at, modo: v.arrival_mode, por: v.registered_by }, queixa: v.complaint,
    triagem: v.triaged_at ? {
      em: v.triaged_at, por: v.triaged_by, cor: v.risk_color, cor_enfermagem: v.nurse_color, motivos_elevacao: v.escalation_reasons,
      sinais: { temperatura: v.temperature === null ? null : Number(v.temperature), fc: v.heart_rate, fr: v.resp_rate, pas: v.systolic_bp, pad: v.diastolic_bp,
                spo2: v.spo2, dor: v.pain, alteracao_consciencia: v.altered_mental },
      ultima_quimio: v.ultima_quimio_dia, observacao: v.triage_notes,
      porta_triagem_min: minutos(v.arrived_at, v.triaged_at),
    } : null,
    cor: v.risk_color, meta_min: meta,
    espera_min: esperando, porta_medico_min: ateMedico,
    acima_da_meta: meta === null ? false : (esperando !== null ? esperando > meta : ateMedico !== null && ateMedico > meta),
    alertas: { neutropenia_febril: v.febrile_neutropenia_alert, sepse: v.sepsis_alert },
    antibiotico: precisaAtb || v.antibiotic_at ? {
      exigido: precisaAtb, prazo: prazoAtb, em: v.antibiotic_at, por: v.antibiotic_by,
      porta_antibiotico_min: v.antibiotic_at ? minutos(v.arrived_at, v.antibiotic_at) : null,
      atrasado: precisaAtb && !v.antibiotic_at && aberto && agora > prazoAtb!,
      no_prazo: v.antibiotic_at && precisaAtb ? minutos(v.arrived_at, v.antibiotic_at) <= ANTIBIOTICO_MIN : null,
      sem_antibiotico_motivo: v.no_antibiotic_reason,
    } : null,
    atendimento: v.seen_at ? { em: v.seen_at, por: v.seen_by, medico: v.medico } : null,
    observacao_desde: v.observation_at,
    desfecho: v.outcome ? { tipo: v.outcome, em: v.outcome_at, por: v.outcome_by, observacao: v.outcome_notes } : null,
    permanencia_min: minutos(v.arrived_at, v.outcome_at ?? agora),
  };
}

async function carregar(db: Db, id: string, lock = false) {
  if (lock) await db.query(`SELECT id FROM emergency_visits WHERE id = $1 FOR UPDATE`, [id]);
  const { rows: [v] } = await db.query(`${VISITA_SQL} WHERE v.id = $1`, [id]);
  if (!v) throw notFound('Passagem pelo pronto-atendimento');
  return v;
}

export async function obterPassagem(db: Db, _ctx: Ctx, id: string) {
  return view(await carregar(db, id));
}

const ORDEM_FILA = (a: any, b: any) => {
  const ca = a.cor ? CORES.indexOf(a.cor) : -1, cb = b.cor ? CORES.indexOf(b.cor) : -1;   // sem triagem vem primeiro
  return ca - cb || new Date(a.chegada.em).getTime() - new Date(b.chegada.em).getTime();
};

export async function painelPa(db: Db, ctx: Ctx, q: z.infer<typeof listaPaSchema>) {
  const dia = q.dia ?? hojeDe(ctx);
  const { rows: abertos } = await db.query(`${VISITA_SQL} WHERE v.status = ANY($1) ORDER BY v.arrived_at`, [ABERTOS]);
  const { rows: doDia } = await db.query(
    `${VISITA_SQL} WHERE v.status IN ('finalizado','evadido') AND (v.outcome_at AT TIME ZONE $1)::date = $2 ORDER BY v.outcome_at DESC`, [ctx.timezone, dia]);
  const { rows: [m] } = await db.query(
    `SELECT round(avg(extract(epoch FROM triaged_at - arrived_at) / 60))::int AS porta_triagem,
            round(avg(extract(epoch FROM seen_at - arrived_at) / 60))::int AS porta_medico,
            count(*) FILTER (WHERE seen_at IS NOT NULL)::int AS atendidos,
            count(*) FILTER (WHERE seen_at IS NOT NULL AND extract(epoch FROM seen_at - arrived_at) / 60 <= CASE risk_color
              WHEN 'vermelho' THEN 0 WHEN 'laranja' THEN 10 WHEN 'amarelo' THEN 60 WHEN 'verde' THEN 120 ELSE 240 END)::int AS na_meta,
            count(*) FILTER (WHERE febrile_neutropenia_alert OR sepsis_alert)::int AS alertas,
            count(*) FILTER (WHERE (febrile_neutropenia_alert OR sepsis_alert) AND antibiotic_at <= arrived_at + interval '${ANTIBIOTICO_MIN} minutes')::int AS atb_no_prazo,
            count(*) FILTER (WHERE outcome = 'evasao')::int AS evasoes,
            count(*) FILTER (WHERE outcome = 'internacao')::int AS internacoes,
            count(*)::int AS passagens
       FROM emergency_visits WHERE arrived_at > now() - interval '30 days'`);
  const { rows: cores } = await db.query(
    `SELECT risk_color AS cor, count(*)::int AS n FROM emergency_visits
      WHERE (arrived_at AT TIME ZONE $1)::date = $2 AND risk_color IS NOT NULL GROUP BY 1`, [ctx.timezone, dia]);
  const lista = abertos.map((v: any) => view(v));
  const fila = lista.filter((v) => ['aguardando_triagem', 'aguardando_atendimento'].includes(v.situacao)).sort(ORDEM_FILA);
  return {
    resumo: {
      aguardando_triagem: fila.filter((v) => v.situacao === 'aguardando_triagem').length,
      aguardando_medico: fila.filter((v) => v.situacao === 'aguardando_atendimento').length,
      acima_da_meta: fila.filter((v) => v.acima_da_meta).length,
      antibiotico_pendente: lista.filter((v) => v.antibiotico?.exigido && !v.antibiotico.em).length,
      antibiotico_atrasado: lista.filter((v) => v.antibiotico?.atrasado).length,
      em_atendimento: lista.filter((v) => v.situacao === 'em_atendimento').length,
      em_observacao: lista.filter((v) => v.situacao === 'em_observacao').length,
      por_cor_no_dia: Object.fromEntries(CORES.map((c) => [c, cores.find((x: any) => x.cor === c)?.n ?? 0])),
      passagens_30_dias: m.passagens,
      porta_triagem_media_min: m.porta_triagem, porta_medico_media_min: m.porta_medico,
      na_meta_pct: m.atendidos ? Math.round((100 * m.na_meta) / m.atendidos) : null,
      antibiotico_60_min_pct: m.alertas ? Math.round((100 * m.atb_no_prazo) / m.alertas) : null,
      evasoes_30_dias: m.evasoes, internacoes_30_dias: m.internacoes,
    },
    metas_min: META_MIN,
    fila,
    em_atendimento: lista.filter((v) => ['em_atendimento', 'em_observacao'].includes(v.situacao)),
    encerrados_no_dia: doDia.map((v: any) => view(v)),
  };
}

export async function registrarChegada(db: Db, ctx: Ctx, b: z.infer<typeof chegadaSchema>) {
  let p: any = null;
  if (b.paciente.cpf) p = (await db.query(`SELECT id FROM patients WHERE cpf_hash = private.pii_hash($1)`, [b.paciente.cpf])).rows[0];
  if (!p && b.paciente.prontuario) p = (await db.query(`SELECT id FROM patients WHERE medical_record = $1`, [b.paciente.prontuario])).rows[0];
  if (!p) {
    if (!b.paciente.nome) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', 'Paciente não encontrado: informe o nome para o cadastro de urgência');
    if (b.paciente.cpf && !isValidCpf(b.paciente.cpf)) throw new AppError(422, 'CPF_INVALIDO', 'CPF inválido');
    ({ rows: [p] } = await db.query(
      `INSERT INTO patients (tenant_id, name, cpf, birth_date, medical_record)
       VALUES ($1,$2,$3,$4, 'PR-' || lpad(nextval('patient_mrn_seq')::text, 6, '0')) RETURNING id`,
      [ctx.tenantId, b.paciente.nome, b.paciente.cpf ?? null, b.paciente.data_nascimento ?? null]));
    await audit(db, ctx, { entity: 'patient', entityId: p.id, action: 'cadastro_minimo', newStatus: 'ativo', reason: 'Cadastro de urgência no pronto-atendimento' });
  }
  const { rows: [aberta] } = await db.query(`SELECT code FROM emergency_visits WHERE patient_id = $1 AND status = ANY($2)`, [p.id, ABERTOS]);
  if (aberta) throw new AppError(409, 'PASSAGEM_ABERTA', `O paciente já está no pronto-atendimento (${aberta.code})`);
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [c] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `pa_${ano}`]);
  const codigo = `PA-${ano}-${String(c.value).padStart(6, '0')}`;
  const { rows: [v] } = await db.query(
    `INSERT INTO emergency_visits (tenant_id, code, patient_id, arrival_mode, complaint, registered_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, codigo, p.id, b.chegada, b.queixa, ator(ctx)]);
  await audit(db, ctx, { entity: 'emergency_visit', entityId: v.id, action: 'chegada', newStatus: 'aguardando_triagem', diff: { codigo, queixa: b.queixa } });
  return obterPassagem(db, ctx, v.id);
}

export async function triar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof triagemSchema>) {
  const v = await carregar(db, id, true);
  if (!['aguardando_triagem', 'aguardando_atendimento', 'em_observacao'].includes(v.status))
    throw new AppError(422, 'TRIAGEM_NAO_PERMITIDA', `A passagem está ${v.status}`);
  const hoje = hojeDe(ctx);
  if (b.ultima_quimio && b.ultima_quimio > hoje) throw new AppError(422, 'DATA_FUTURA', 'A última quimioterapia não pode estar no futuro');
  let ultima = b.ultima_quimio ?? null;
  if (!ultima) {
    const { rows: [q] } = await db.query(
      `SELECT to_char(max((a.start_at AT TIME ZONE $3)::date), 'YYYY-MM-DD') AS dia FROM appointments a
        WHERE a.patient_id = $1 AND a.type = 'medicacao' AND a.status = 'realizado' AND a.start_at <= $2 AND a.start_at > $2::timestamptz - interval '30 days'`,
      [v.patient_id, v.arrived_at, ctx.timezone]);
    ultima = q?.dia ?? null;
  }
  const dias = ultima ? Math.round((Date.parse(`${hoje}T12:00:00Z`) - Date.parse(`${ultima}T12:00:00Z`)) / 864e5) : null;
  const r = classificar(b, dias);
  const novo = v.status === 'em_observacao' ? 'em_observacao' : 'aguardando_atendimento';
  await db.query(
    `UPDATE emergency_visits SET status = $2, triaged_at = now(), triaged_by = $3, risk_color = $4, nurse_color = $5, temperature = $6, heart_rate = $7,
            resp_rate = $8, systolic_bp = $9, diastolic_bp = $10, spo2 = $11, pain = $12, altered_mental = $13, last_chemo_on = $14,
            febrile_neutropenia_alert = febrile_neutropenia_alert OR $15, sepsis_alert = sepsis_alert OR $16, escalation_reasons = $17, triage_notes = $18
      WHERE id = $1`,
    [id, novo, ator(ctx), r.cor, b.cor, b.temperatura ?? null, b.fc ?? null, b.fr ?? null, b.pas ?? null, b.pad ?? null, b.spo2 ?? null, b.dor ?? null,
     b.alteracao_consciencia, ultima, r.neutropenia, r.sepse, JSON.stringify(r.motivos), b.observacao ?? null]);
  await audit(db, ctx, { entity: 'emergency_visit', entityId: id, action: v.triaged_at ? 'retriagem' : 'triagem', oldStatus: v.status, newStatus: novo,
                         diff: { cor: r.cor, cor_enfermagem: b.cor, motivos: r.motivos, cor_anterior: v.risk_color } });
  return obterPassagem(db, ctx, id);
}

export async function chamarPaciente(db: Db, ctx: Ctx, id: string, b: z.infer<typeof chamadaSchema>) {
  const v = await carregar(db, id, true);
  if (v.status === 'aguardando_triagem') throw new AppError(422, 'TRIAGEM_PENDENTE', 'Classifique o risco antes do atendimento médico');
  if (v.status !== 'aguardando_atendimento') throw new AppError(422, 'PACIENTE_JA_CHAMADO', `A passagem está ${v.status}`);
  if (b.profissional_id) {
    const { rows: [pr] } = await db.query(`SELECT id FROM professionals WHERE id = $1 AND active`, [b.profissional_id]);
    if (!pr) throw new AppError(404, 'PROFISSIONAL_NAO_ENCONTRADO', 'Médico não encontrado');
  }
  await db.query(`UPDATE emergency_visits SET status = 'em_atendimento', seen_at = now(), seen_by = $2, professional_id = $3 WHERE id = $1`,
                 [id, ator(ctx), b.profissional_id ?? null]);
  await audit(db, ctx, { entity: 'emergency_visit', entityId: id, action: 'atendimento', oldStatus: v.status, newStatus: 'em_atendimento' });
  return obterPassagem(db, ctx, id);
}

export async function registrarAntibiotico(db: Db, ctx: Ctx, id: string) {
  const v = await carregar(db, id, true);
  if (!ABERTOS.includes(v.status)) throw new AppError(422, 'PASSAGEM_ENCERRADA', `A passagem está ${v.status}`);
  if (v.antibiotic_at) throw new AppError(409, 'ANTIBIOTICO_JA_REGISTRADO', 'O antibiótico já foi registrado');
  await db.query(`UPDATE emergency_visits SET antibiotic_at = now(), antibiotic_by = $2 WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'emergency_visit', entityId: id, action: 'antibiotico', diff: { minutos_da_chegada: minutos(v.arrived_at, new Date()) } });
  return obterPassagem(db, ctx, id);
}

export async function colocarEmObservacao(db: Db, ctx: Ctx, id: string) {
  const v = await carregar(db, id, true);
  if (v.status !== 'em_atendimento') throw new AppError(422, 'OBSERVACAO_NAO_PERMITIDA', `A passagem está ${v.status}`);
  await db.query(`UPDATE emergency_visits SET status = 'em_observacao', observation_at = now() WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'emergency_visit', entityId: id, action: 'observacao', oldStatus: 'em_atendimento', newStatus: 'em_observacao' });
  return obterPassagem(db, ctx, id);
}

export async function registrarDesfecho(db: Db, ctx: Ctx, id: string, b: z.infer<typeof desfechoSchema>) {
  const v = await carregar(db, id, true);
  if (!['em_atendimento', 'em_observacao'].includes(v.status)) throw new AppError(422, 'DESFECHO_NAO_PERMITIDO', `A passagem está ${v.status}`);
  if ((v.febrile_neutropenia_alert || v.sepsis_alert) && !v.antibiotic_at && b.desfecho !== 'obito' && !b.sem_antibiotico_motivo)
    throw new AppError(422, 'ANTIBIOTICO_PENDENTE', 'Paciente com alerta de neutropenia febril/sepse sem antibiótico registrado: registre o antibiótico ou informe o motivo');
  await db.query(
    `UPDATE emergency_visits SET status = 'finalizado', outcome = $2, outcome_at = now(), outcome_by = $3, outcome_notes = $4, no_antibiotic_reason = $5 WHERE id = $1`,
    [id, b.desfecho, ator(ctx), b.observacao ?? null, b.sem_antibiotico_motivo ?? null]);
  await audit(db, ctx, { entity: 'emergency_visit', entityId: id, action: 'desfecho', oldStatus: v.status, newStatus: 'finalizado',
                         diff: { desfecho: b.desfecho, sem_antibiotico_motivo: b.sem_antibiotico_motivo } });
  return obterPassagem(db, ctx, id);
}

export async function registrarEvasao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof evasaoSchema>) {
  const v = await carregar(db, id, true);
  if (!ABERTOS.includes(v.status)) throw new AppError(422, 'PASSAGEM_ENCERRADA', `A passagem está ${v.status}`);
  await db.query(`UPDATE emergency_visits SET status = 'evadido', outcome = 'evasao', outcome_at = now(), outcome_by = $2, outcome_notes = $3 WHERE id = $1`,
                 [id, ator(ctx), b.observacao ?? null]);
  await audit(db, ctx, { entity: 'emergency_visit', entityId: id, action: 'evasao', oldStatus: v.status, newStatus: 'evadido' });
  return obterPassagem(db, ctx, id);
}
