/**
 * Prescrição de quimioterapia com cálculo de dose e dupla checagem da farmácia.
 *  - superfície corporal (SC) de Mosteller: √(altura cm × peso kg / 3600), com opção de limitar a 2,0 m²;
 *  - mg/m² × SC; mg/kg × peso; mg fixa; AUC pela fórmula de Calvert: AUC × (TFG + 25), com TFG = clearance de
 *    creatinina de Cockcroft-Gault ((140 − idade) × peso / (72 × creatinina), × 0,85 na mulher), limitado a 125 mL/min;
 *  - redução de dose por droga (%), teto por aplicação (ex.: vincristina 2 mg) e dose cumulativa (ex.: doxorrubicina
 *    450 mg/m²): passar do limite exige a ciência do médico;
 *  - o prescritor não valida a própria prescrição; validar ou devolver aqui é a validação farmacêutica do agendamento.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { laboratorioRecente } from './laboratorio.js';
import { vacinaVivaRecente } from './imunizacao.js';
import { avaliacaoNutricionalRecente } from './nutricao.js';
import { alergiasQueCasam } from './prontuario.js';
import { pharmaValidate } from './appointments.js';

const UNIDADES = ['mg/m2', 'mg/kg', 'mg', 'AUC', 'UI/m2'] as const;
export const drogaSchema = z.object({
  posicao: z.number().int().min(1).max(50).default(1),
  droga: z.string().trim().min(2).max(120),
  item_estoque_id: z.string().uuid().optional(),
  dose: z.number().positive().max(100000),
  unidade: z.enum(UNIDADES),
  via: z.enum(['IV', 'VO', 'SC', 'IM', 'IT']).default('IV'),
  dias: z.string().trim().min(2).max(40).default('D1'),
  infusao: z.string().trim().max(200).optional(),
  dose_maxima_mg: z.number().positive().max(100000).optional(),
  limite_cumulativo_mg_m2: z.number().positive().max(10000).optional(),
});
export const drogaUpdateSchema = z.object({
  dose: z.number().positive().max(100000).optional(),
  dose_maxima_mg: z.number().positive().max(100000).nullable().optional(),
  limite_cumulativo_mg_m2: z.number().positive().max(10000).nullable().optional(),
  infusao: z.string().trim().max(200).optional(),
  dias: z.string().trim().min(2).max(40).optional(),
  ativo: z.boolean().optional(),
}).refine((b) => Object.keys(b).length > 0, { message: 'Nada para alterar' });
export const prescricaoSchema = z.object({
  atendimento: z.string().trim().min(3).max(40),
  profissional_id: z.string().uuid(),
  ciclo: z.number().int().min(1).max(99).optional(),
  peso: z.number().min(2).max(350),
  altura: z.number().min(40).max(250),
  sexo: z.enum(['F', 'M']),
  idade: z.number().int().min(0).max(120).optional(),
  creatinina: z.number().min(0.1).max(20).optional(),
  limitar_sc: z.boolean().default(false),
  reducoes: z.record(z.string().uuid(), z.number().min(0).max(100)).default({}),
  ciencia_cumulativa: z.string().trim().min(10).max(500).optional(),
  observacao: z.string().trim().max(1000).optional(),
});
export const calculoSchema = prescricaoSchema.omit({ profissional_id: true, ciencia_cumulativa: true, observacao: true })
  .extend({ profissional_id: z.string().uuid().optional() });
export const devolucaoPqSchema = z.object({ motivo: z.string().trim().min(5).max(500) });
export const suspensaoSchema = z.object({ motivo: z.string().trim().min(5).max(500) });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
export const mosteller = (alturaCm: number, pesoKg: number) => r2(Math.sqrt((alturaCm * pesoKg) / 3600));
export const cockcroftGault = (idade: number, peso: number, creat: number, sexo: 'F' | 'M') =>
  r1((((140 - idade) * peso) / (72 * creat)) * (sexo === 'F' ? 0.85 : 1));

const drogaView = (d: any) => ({
  id: d.id, posicao: d.position, droga: d.drug, item_estoque_id: d.inventory_item_id, dose: Number(d.dose), unidade: d.dose_unit, via: d.route,
  dias: d.days, infusao: d.infusion, dose_maxima_mg: d.max_dose_mg === null ? null : Number(d.max_dose_mg),
  limite_cumulativo_mg_m2: d.cumulative_limit_mg_m2 === null ? null : Number(d.cumulative_limit_mg_m2), ativo: d.active,
});

export async function listarProtocolos(db: Db) {
  const { rows: ps } = await db.query(`SELECT id, code, name FROM therapy_protocols ORDER BY code`);
  const { rows: ds } = await db.query(`SELECT * FROM protocol_drugs ORDER BY protocol_id, position, drug`);
  return ps.map((p: any) => ({ id: p.id, codigo: p.code, nome: p.name, drogas: ds.filter((d: any) => d.protocol_id === p.id).map(drogaView) }));
}

export async function incluirDroga(db: Db, ctx: Ctx, protocolId: string, b: z.infer<typeof drogaSchema>) {
  const { rows: [p] } = await db.query(`SELECT id, code FROM therapy_protocols WHERE id = $1`, [protocolId]);
  if (!p) throw notFound('Protocolo');
  if (b.item_estoque_id && !(await db.query(`SELECT 1 FROM inventory_items WHERE id = $1`, [b.item_estoque_id])).rowCount)
    throw new AppError(404, 'ITEM_NAO_ENCONTRADO', 'Item de estoque não encontrado');
  const { rows: [d] } = await db.query(
    `INSERT INTO protocol_drugs (tenant_id, protocol_id, position, drug, inventory_item_id, dose, dose_unit, route, days, infusion, max_dose_mg, cumulative_limit_mg_m2)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [ctx.tenantId, protocolId, b.posicao, b.droga, b.item_estoque_id ?? null, b.dose, b.unidade, b.via, b.dias, b.infusao ?? null,
     b.dose_maxima_mg ?? null, b.limite_cumulativo_mg_m2 ?? null]);
  await audit(db, ctx, { entity: 'protocol_drug', entityId: d.id, action: 'cadastro', diff: { protocolo: p.code, ...b } });
  return drogaView(d);
}

export async function atualizarDroga(db: Db, ctx: Ctx, id: string, b: z.infer<typeof drogaUpdateSchema>) {
  const { rows: [d] } = await db.query(`SELECT * FROM protocol_drugs WHERE id = $1 FOR UPDATE`, [id]);
  if (!d) throw notFound('Droga do protocolo');
  const { rows: [x] } = await db.query(
    `UPDATE protocol_drugs SET dose = coalesce($2, dose), infusion = coalesce($3, infusion), days = coalesce($4, days), active = coalesce($5, active),
            max_dose_mg = CASE WHEN $6 THEN $7 ELSE max_dose_mg END, cumulative_limit_mg_m2 = CASE WHEN $8 THEN $9 ELSE cumulative_limit_mg_m2 END
      WHERE id = $1 RETURNING *`,
    [id, b.dose ?? null, b.infusao ?? null, b.dias ?? null, b.ativo ?? null, b.dose_maxima_mg !== undefined, b.dose_maxima_mg ?? null,
     b.limite_cumulativo_mg_m2 !== undefined, b.limite_cumulativo_mg_m2 ?? null]);
  await audit(db, ctx, { entity: 'protocol_drug', entityId: id, action: 'alteracao',
                         diff: { antes: { dose: Number(d.dose), dose_maxima_mg: d.max_dose_mg, limite: d.cumulative_limit_mg_m2, ativo: d.active }, depois: b } });
  return drogaView(x);
}

/** Calcula as doses sem gravar (prévia da tela e base da prescrição). */
export async function calcular(db: Db, ctx: Ctx, b: z.infer<typeof calculoSchema>) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.type, a.status, a.patient_id, a.therapy_protocol_id, a.cycle_number, a.start_at, p.name AS paciente, p.birth_date,
            t.code AS protocolo, t.name AS protocolo_nome
       FROM appointments a JOIN patients p ON p.id = a.patient_id LEFT JOIN therapy_protocols t ON t.id = a.therapy_protocol_id
      WHERE a.protocol = upper($1)`, [b.atendimento]);
  if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
  if (a.type !== 'medicacao' || !a.therapy_protocol_id) throw new AppError(422, 'ATENDIMENTO_SEM_PROTOCOLO', 'O atendimento não é uma infusão com protocolo terapêutico');
  if (!['agendado', 'confirmado', 'em_atendimento'].includes(a.status)) throw new AppError(422, 'ATENDIMENTO_INVALIDO', `O atendimento está ${a.status}`);
  const { rows: drogas } = await db.query(`SELECT * FROM protocol_drugs WHERE protocol_id = $1 AND active ORDER BY position, drug`, [a.therapy_protocol_id]);
  if (!drogas.length) throw new AppError(422, 'PROTOCOLO_SEM_DROGAS', `O protocolo ${a.protocolo} não tem drogas cadastradas (aba Prescrição de QT → Protocolos)`);
  for (const id of Object.keys(b.reducoes)) if (!drogas.some((d: any) => d.id === id)) throw new AppError(422, 'DROGA_FORA_DO_PROTOCOLO', 'Redução para droga que não é do protocolo');
  let idade = b.idade;
  if (idade === undefined) {
    if (!a.birth_date) throw new AppError(422, 'IDADE_OBRIGATORIA', 'Paciente sem data de nascimento: informe a idade');
    const nasc = new Date(a.birth_date), hoje = new Date();
    idade = hoje.getFullYear() - nasc.getFullYear() - (hoje < new Date(hoje.getFullYear(), nasc.getMonth(), nasc.getDate()) ? 1 : 0);
  }
  const usaAuc = drogas.some((d: any) => d.dose_unit === 'AUC');
  const lab = await laboratorioRecente(db, a.patient_id);
  const creatinina = b.creatinina ?? lab.CREAT?.valor;
  if (usaAuc && !creatinina) throw new AppError(422, 'CREATININA_OBRIGATORIA', 'O protocolo tem droga dosada por AUC: informe a creatinina (não há creatinina liberada nos últimos 7 dias)');
  const scReal = mosteller(b.altura, b.peso);
  const sc = b.limitar_sc && scReal > 2 ? 2 : scReal;
  const crcl = creatinina ? cockcroftGault(idade, b.peso, creatinina, b.sexo) : null;
  const alertas: string[] = [];
  if (sc !== scReal) alertas.push(`Superfície corporal limitada a 2,00 m² (real ${scReal.toFixed(2).replace('.', ',')} m²)`);
  const br = (x: number) => x.toLocaleString('pt-BR');
  if (lab.NEUT && lab.NEUT.valor < 1500) alertas.push(`Neutrófilos ${br(lab.NEUT.valor)}/mm³ (${lab.NEUT.pedido}): abaixo de 1.500, avaliar adiar o ciclo`);
  if (lab.PLAQ && lab.PLAQ.valor < 100000) alertas.push(`Plaquetas ${br(lab.PLAQ.valor)}/mm³ (${lab.PLAQ.pedido}): abaixo de 100.000, avaliar adiar o ciclo`);
  const viva = await vacinaVivaRecente(db, a.patient_id);
  if (viva) alertas.push(`Vacina de vírus vivo (${viva.vacina}) aplicada em ${new Date(viva.em).toLocaleDateString('pt-BR')}: avaliar com o médico antes de iniciar`);
  for (const al of await alergiasQueCasam(db, a.patient_id, drogas.map((d: any) => String(d.drug))))
    alertas.unshift(`ALERGIA: ${al.substancia} (${al.gravidade}: ${al.reacao}) registrada no prontuário; o protocolo tem ${al.nome}`);
  const nut = await avaliacaoNutricionalRecente(db, a.patient_id);
  if (nut) {
    const quando = new Date(nut.em).toLocaleDateString('pt-BR');
    if (nut.em_risco || nut.caquexia)
      alertas.push(`${nut.caquexia ? 'Caquexia' : 'Risco nutricional'} (NRS 2002 = ${nut.nrs}) na avaliação ${nut.codigo} de ${quando}: acompanhar com a nutrição`);
    if (Math.abs(b.peso - nut.peso) / nut.peso > 0.1)
      alertas.push(`Peso informado difere mais de 10% da avaliação nutricional de ${quando} (${String(nut.peso).replace('.', ',')} kg)`);
  }
  if (lab.HB && lab.HB.valor < 8) alertas.push(`Hemoglobina ${br(lab.HB.valor)} g/dL (${lab.HB.pedido}): avaliar transfusão`);
  if (crcl !== null && crcl < 30) alertas.push(`Clearance de creatinina ${String(crcl).replace('.', ',')} mL/min: revisar ajuste renal das drogas`);
  const { rows: [ant] } = await db.query(
    `SELECT weight_kg, code FROM chemo_prescriptions WHERE patient_id = $1 AND status = 'validada' ORDER BY prescribed_at DESC LIMIT 1`, [a.patient_id]);
  if (ant && Math.abs(b.peso - Number(ant.weight_kg)) / Number(ant.weight_kg) > 0.1)
    alertas.push(`Peso variou mais de 10% desde a prescrição ${ant.code} (${String(Number(ant.weight_kg)).replace('.', ',')} kg)`);
  // dose cumulativa anterior por droga (mg/m²), só de prescrições validadas
  const { rows: cum } = await db.query(
    `SELECT lower(i.drug) AS droga, sum(i.final_mg / p.bsa)::float AS mg_m2 FROM chemo_prescription_items i JOIN chemo_prescriptions p ON p.id = i.prescription_id
      WHERE p.patient_id = $1 AND p.status = 'validada' GROUP BY 1`, [a.patient_id]);
  let passouCumulativa = false;
  const itens = drogas.map((d: any) => {
    const dose = Number(d.dose);
    let calc: number;
    if (d.dose_unit === 'mg/m2' || d.dose_unit === 'UI/m2') calc = dose * sc;
    else if (d.dose_unit === 'mg/kg') calc = dose * b.peso;
    else if (d.dose_unit === 'AUC') calc = dose * (Math.min(crcl!, 125) + 25);
    else calc = dose;
    calc = r1(calc);
    const reducao = b.reducoes[d.id] ?? 0;
    let final = r1(calc * (1 - reducao / 100));
    let limitada = false;
    if (d.max_dose_mg !== null && final > Number(d.max_dose_mg)) { final = Number(d.max_dose_mg); limitada = true; alertas.push(`${d.drug}: limitada à dose máxima de ${Number(d.max_dose_mg)} mg`); }
    if (reducao) alertas.push(`${d.drug}: redução de ${reducao}%`);
    let cumulativa: number | null = null;
    if (d.cumulative_limit_mg_m2 !== null) {
      const antes = cum.find((c: any) => c.droga === String(d.drug).toLowerCase())?.mg_m2 ?? 0;
      cumulativa = r1(antes + final / sc);
      if (cumulativa > Number(d.cumulative_limit_mg_m2)) {
        passouCumulativa = true;
        alertas.push(`${d.drug}: dose cumulativa ${String(cumulativa).replace('.', ',')} mg/m² passa do limite de ${Number(d.cumulative_limit_mg_m2)} mg/m²`);
      }
    }
    return { protocolo_droga_id: d.id, posicao: d.position, droga: d.drug, dose_ref: dose, unidade: d.dose_unit, via: d.route, dias: d.days, infusao: d.infusion,
             calculada: calc, reducao_pct: reducao, final, limitada, cumulativa_mg_m2: cumulativa, limite_cumulativo_mg_m2: d.cumulative_limit_mg_m2 === null ? null : Number(d.cumulative_limit_mg_m2),
             unidade_final: d.dose_unit === 'UI/m2' ? 'UI' : 'mg' };
  });
  return {
    atendimento: { id: a.id, protocolo: a.protocol, inicio: a.start_at, ciclo: a.cycle_number }, paciente: { id: a.patient_id, nome: a.paciente },
    protocolo: { id: a.therapy_protocol_id, codigo: a.protocolo, nome: a.protocolo_nome },
    peso: b.peso, altura: b.altura, sexo: b.sexo, idade, creatinina: creatinina ?? null, creatinina_do_laboratorio: !b.creatinina && !!lab.CREAT, laboratorio: lab, sc, sc_real: scReal, sc_limitada: sc !== scReal, clcr: crcl,
    itens, alertas, passou_cumulativa: passouCumulativa,
  };
}

const PQ_SQL = `
  SELECT q.*, a.protocol AS atendimento, a.start_at, a.status AS atendimento_status, p.name AS paciente, p.medical_record AS prontuario,
         t.code AS protocolo, t.name AS protocolo_nome, pr.name AS prescritor
    FROM chemo_prescriptions q JOIN appointments a ON a.id = q.appointment_id JOIN patients p ON p.id = q.patient_id
    JOIN therapy_protocols t ON t.id = q.protocol_id JOIN professionals pr ON pr.id = q.prescriber_id`;

async function itensDe(db: Db, ids: string[]) {
  if (!ids.length) return new Map<string, any[]>();
  const { rows } = await db.query(`SELECT * FROM chemo_prescription_items WHERE prescription_id = ANY($1) ORDER BY position, drug`, [ids]);
  const m = new Map<string, any[]>();
  for (const i of rows) {
    const l = m.get(i.prescription_id) ?? [];
    l.push({ id: i.id, droga: i.drug, dose_ref: Number(i.dose_ref), unidade: i.dose_unit, via: i.route, dias: i.days, infusao: i.infusion,
             calculada: Number(i.calculated_mg), reducao_pct: Number(i.reduction_pct), final: Number(i.final_mg), limitada: i.capped,
             cumulativa_mg_m2: i.cumulative_mg_m2_after === null ? null : Number(i.cumulative_mg_m2_after), unidade_final: i.dose_unit === 'UI/m2' ? 'UI' : 'mg' });
    m.set(i.prescription_id, l);
  }
  return m;
}

const pqView = (q: any, itens: any[]) => ({
  id: q.id, codigo: q.code, situacao: q.status,
  atendimento: { id: q.appointment_id, protocolo: q.atendimento, inicio: q.start_at, situacao: q.atendimento_status },
  paciente: { id: q.patient_id, nome: q.paciente, prontuario: q.prontuario },
  protocolo: { id: q.protocol_id, codigo: q.protocolo, nome: q.protocolo_nome }, ciclo: q.cycle, prescritor: q.prescritor,
  peso: Number(q.weight_kg), altura: Number(q.height_cm), sexo: q.sex, idade: q.age, creatinina: q.creatinine === null ? null : Number(q.creatinine),
  sc: Number(q.bsa), sc_real: Number(q.bsa_real), sc_limitada: q.bsa_capped, clcr: q.crcl === null ? null : Number(q.crcl),
  alertas: q.alerts, ciencia_cumulativa: q.cumulative_ack, observacao: q.notes, itens,
  prescrita: { por: q.prescribed_by, em: q.prescribed_at },
  validacao: q.validated_at ? { por: q.validated_by, em: q.validated_at } : null,
  devolucao: q.returned_at ? { por: q.returned_by, em: q.returned_at, motivo: q.return_reason } : null,
  suspensao: q.suspended_at ? { por: q.suspended_by, em: q.suspended_at, motivo: q.suspend_reason } : null,
});

async function carregar(db: Db, id: string, lock = false) {
  if (lock) await db.query(`SELECT id FROM chemo_prescriptions WHERE id = $1 FOR UPDATE`, [id]);
  const { rows: [q] } = await db.query(`${PQ_SQL} WHERE q.id = $1`, [id]);
  if (!q) throw notFound('Prescrição');
  return q;
}

export async function obterPrescricao(db: Db, _ctx: Ctx, id: string) {
  const q = await carregar(db, id);
  return pqView(q, (await itensDe(db, [id])).get(id) ?? []);
}

export const painelQtSchema = z.object({ dias: z.coerce.number().int().min(1).max(60).default(7) });
export async function painelQuimio(db: Db, ctx: Ctx, q: z.infer<typeof painelQtSchema> = { dias: 7 }) {
  const { rows } = await db.query(
    `${PQ_SQL} WHERE q.status = 'prescrita' OR q.prescribed_at > now() - interval '30 days' OR (q.status = 'validada' AND a.start_at > now() - interval '1 day')
      ORDER BY (q.status = 'prescrita') DESC, a.start_at LIMIT 300`);
  const itens = await itensDe(db, rows.map((q: any) => q.id));
  const lista = rows.map((q: any) => pqView(q, itens.get(q.id) ?? []));
  const { rows: semPrescricao } = await db.query(
    `SELECT a.id, a.protocol, a.start_at, a.cycle_number, a.pharma_validation_status, p.name AS paciente, t.code AS protocolo
       FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN therapy_protocols t ON t.id = a.therapy_protocol_id
      WHERE a.type = 'medicacao' AND a.status IN ('agendado','confirmado') AND a.start_at BETWEEN now() - interval '1 day' AND now() + make_interval(days => $1)
        AND NOT EXISTS (SELECT 1 FROM chemo_prescriptions q WHERE q.appointment_id = a.id AND q.status IN ('prescrita','validada'))
      ORDER BY a.start_at LIMIT 200`, [q.dias]);
  const { rows: [m] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'validada')::int AS validadas, count(*) FILTER (WHERE status = 'devolvida')::int AS devolvidas,
            round(avg(extract(epoch FROM validated_at - prescribed_at) / 60) FILTER (WHERE status = 'validada'))::int AS minutos_validacao
       FROM chemo_prescriptions WHERE prescribed_at > now() - interval '30 days'`);
  return {
    horizonte_dias: q.dias,
    resumo: {
      aguardando_prescricao: semPrescricao.length, aguardando_validacao: lista.filter((q) => q.situacao === 'prescrita').length,
      com_alerta: lista.filter((q) => q.situacao === 'prescrita' && q.alertas.length).length,
      validadas_30_dias: m.validadas, devolvidas_30_dias: m.devolvidas, tempo_medio_validacao_min: m.minutos_validacao,
    },
    sem_prescricao: semPrescricao.map((a: any) => ({ id: a.id, atendimento: a.protocol, inicio: a.start_at, ciclo: a.cycle_number, paciente: a.paciente,
                                                     protocolo: a.protocolo, validacao_farmaceutica: a.pharma_validation_status })),
    prescricoes: lista,
  };
}

export async function prescrever(db: Db, ctx: Ctx, b: z.infer<typeof prescricaoSchema>) {
  const c = await calcular(db, ctx, b);
  const { rows: [pr] } = await db.query(`SELECT id, kind FROM professionals WHERE id = $1 AND active`, [b.profissional_id]);
  if (!pr || pr.kind !== 'medico') throw new AppError(422, 'PRESCRITOR_INVALIDO', 'O prescritor precisa ser um médico ativo');
  await db.query(`SELECT id FROM appointments WHERE id = $1 FOR UPDATE`, [c.atendimento.id]);
  const { rows: [ativa] } = await db.query(`SELECT code FROM chemo_prescriptions WHERE appointment_id = $1 AND status IN ('prescrita','validada')`, [c.atendimento.id]);
  if (ativa) throw new AppError(409, 'PRESCRICAO_JA_EXISTE', `O atendimento já tem a prescrição ${ativa.code}: suspenda-a para prescrever de novo`);
  if (c.passou_cumulativa && !b.ciencia_cumulativa)
    throw new AppError(422, 'DOSE_CUMULATIVA_EXCEDIDA', 'A dose cumulativa passa do limite: o médico precisa registrar a ciência e a justificativa', c.alertas);
  let ciclo = b.ciclo ?? c.atendimento.ciclo;
  if (!ciclo) {
    const { rows: [n] } = await db.query(
      `SELECT count(*)::int AS n FROM chemo_prescriptions WHERE patient_id = $1 AND protocol_id = $2 AND status = 'validada'`, [c.paciente.id, c.protocolo.id]);
    ciclo = n.n + 1;
  }
  const ano = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone }).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `pq_${ano}`]);
  const codigo = `PQ-${ano}-${String(k.value).padStart(6, '0')}`;
  const { rows: [q] } = await db.query(
    `INSERT INTO chemo_prescriptions (tenant_id, code, appointment_id, patient_id, protocol_id, prescriber_id, cycle, weight_kg, height_cm, bsa, bsa_real,
                                      bsa_capped, sex, age, creatinine, crcl, alerts, cumulative_ack, notes, prescribed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
    [ctx.tenantId, codigo, c.atendimento.id, c.paciente.id, c.protocolo.id, b.profissional_id, ciclo, b.peso, b.altura, c.sc, c.sc_real, c.sc_limitada,
     b.sexo, c.idade, c.creatinina, c.clcr, JSON.stringify(c.alertas), c.passou_cumulativa ? b.ciencia_cumulativa : null, b.observacao ?? null, ator(ctx)]);
  for (const i of c.itens)
    await db.query(
      `INSERT INTO chemo_prescription_items (tenant_id, prescription_id, protocol_drug_id, position, drug, dose_ref, dose_unit, route, days, infusion,
                                             calculated_mg, reduction_pct, final_mg, capped, cumulative_mg_m2_after)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [ctx.tenantId, q.id, i.protocolo_droga_id, i.posicao, i.droga, i.dose_ref, i.unidade, i.via, i.dias, i.infusao, i.calculada, i.reducao_pct, i.final,
       i.limitada, i.cumulativa_mg_m2]);
  // nova prescrição: a farmácia precisa validar de novo
  await db.query(`UPDATE appointments SET pharma_validation_status = 'pendente', pharma_validated_by = NULL, pharma_validated_at = NULL, version = version + 1
                   WHERE id = $1 AND pharma_validation_status <> 'nao_aplicavel'`, [c.atendimento.id]);
  await audit(db, ctx, { entity: 'chemo_prescription', entityId: q.id, action: 'prescricao', newStatus: 'prescrita',
                         diff: { codigo, atendimento: c.atendimento.protocolo, protocolo: c.protocolo.codigo, ciclo, sc: c.sc, alertas: c.alertas } });
  return obterPrescricao(db, ctx, q.id);
}

export async function validarPrescricao(db: Db, ctx: Ctx, id: string) {
  const q = await carregar(db, id, true);
  if (q.status !== 'prescrita') throw new AppError(422, 'PRESCRICAO_NAO_PENDENTE', `A prescrição está ${q.status}`);
  if (q.prescribed_by === ator(ctx)) throw new AppError(422, 'MESMO_RESPONSAVEL', 'Quem registrou a prescrição não pode validá-la (dupla checagem)');
  await db.query(`UPDATE chemo_prescriptions SET status = 'validada', validated_by = $2, validated_at = now() WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'chemo_prescription', entityId: id, action: 'validacao', oldStatus: 'prescrita', newStatus: 'validada' });
  await pharmaValidate(db, ctx, q.appointment_id, { status: 'validado' });
  return obterPrescricao(db, ctx, id);
}

export async function devolverPrescricao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof devolucaoPqSchema>) {
  const q = await carregar(db, id, true);
  if (q.status !== 'prescrita') throw new AppError(422, 'PRESCRICAO_NAO_PENDENTE', `A prescrição está ${q.status}`);
  await db.query(`UPDATE chemo_prescriptions SET status = 'devolvida', returned_by = $2, returned_at = now(), return_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'chemo_prescription', entityId: id, action: 'devolucao', oldStatus: 'prescrita', newStatus: 'devolvida', reason: b.motivo });
  await pharmaValidate(db, ctx, q.appointment_id, { status: 'reprovado', motivo: `Prescrição ${q.code} devolvida: ${b.motivo}` });
  return obterPrescricao(db, ctx, id);
}

export async function suspenderPrescricao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof suspensaoSchema>) {
  const q = await carregar(db, id, true);
  if (!['prescrita', 'validada'].includes(q.status)) throw new AppError(422, 'PRESCRICAO_NAO_ATIVA', `A prescrição está ${q.status}`);
  if (!['agendado', 'confirmado'].includes(q.atendimento_status)) throw new AppError(422, 'INFUSAO_INICIADA', `O atendimento está ${q.atendimento_status}: a prescrição não pode mais ser suspensa`);
  await db.query(`UPDATE chemo_prescriptions SET status = 'suspensa', suspended_by = $2, suspended_at = now(), suspend_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await db.query(`UPDATE appointments SET pharma_validation_status = 'pendente', pharma_validated_by = NULL, pharma_validated_at = NULL, version = version + 1
                   WHERE id = $1 AND pharma_validation_status <> 'nao_aplicavel'`, [q.appointment_id]);
  await audit(db, ctx, { entity: 'chemo_prescription', entityId: id, action: 'suspensao', oldStatus: q.status, newStatus: 'suspensa', reason: b.motivo });
  return obterPrescricao(db, ctx, id);
}

/** Usada pela validação farmacêutica direta do agendamento: com prescrição pendente, a validação é pela prescrição. */
export async function prescricaoPendente(db: Db, appointmentId: string) {
  const { rows: [q] } = await db.query(`SELECT code FROM chemo_prescriptions WHERE appointment_id = $1 AND status = 'prescrita'`, [appointmentId]);
  return q?.code as string | undefined;
}
