/**
 * Agência transfusional: bolsas de hemocomponentes, solicitação de transfusão, reserva com prova cruzada,
 * transfusão à beira do leito e reação transfusional.
 * Segurança:
 *  - compatibilidade ABO/Rh conferida na reserva (hemácias: doador compatível com o plasma do receptor;
 *    plasma: o inverso; plaquetas e crio aceitam qualquer ABO, com aviso);
 *  - tipagem do paciente diferente de uma anterior é recusada (repetir a amostra);
 *  - requisito de bolsa irradiada/filtrada (comum em onco-hematologia) conferido na reserva;
 *  - na instalação, o número da bolsa é conferido contra o reservado;
 *  - reação transfusional vira notificação na Segurança do Paciente (hemovigilância / Notivisa).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { notificarEvento } from './segurancaPaciente.js';

const COMPONENTES = ['hemacias', 'plaquetas', 'plasma', 'crioprecipitado'] as const;
const ABO = ['A', 'B', 'AB', 'O'] as const;
const RH = ['pos', 'neg'] as const;
export const REACOES = ['febril_nao_hemolitica', 'alergica', 'anafilatica', 'hemolitica_aguda', 'sobrecarga_volemica', 'trali',
  'contaminacao_bacteriana', 'hipotensiva', 'outra'] as const;

export const bolsaSchema = z.object({
  numero: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{3,39}$/, 'use letras, números e hífen'),
  componente: z.enum(COMPONENTES),
  abo: z.enum(ABO), rh: z.enum(RH),
  volume_ml: z.number().int().min(10).max(1000),
  irradiada: z.boolean().default(false),
  filtrada: z.boolean().default(false),
  validade: z.string().datetime({ offset: true }),
  hemocentro: z.string().trim().min(2).max(120),
});
export const descarteSchema = z.object({ motivo: z.string().trim().min(5).max(500) });
export const solicitacaoSchema = z.object({
  atendimento: z.string().trim().min(3).max(40).optional(),
  paciente_cpf: z.string().regex(/^\d{11}$/).optional(),
  profissional_id: z.string().uuid().optional(),
  componente: z.enum(COMPONENTES),
  quantidade: z.number().int().min(1).max(20),
  urgencia: z.enum(['programada', 'rotina', 'urgente', 'emergencia']).default('rotina'),
  indicacao: z.string().trim().min(5).max(500),
  exame: z.string().trim().max(120).optional(),
  abo: z.enum(ABO).optional(), rh: z.enum(RH).optional(),
  irradiada: z.boolean().default(false),
  filtrada: z.boolean().default(false),
}).refine((b) => b.atendimento || b.paciente_cpf, { message: 'Informe o atendimento ou o CPF do paciente' })
  .refine((b) => !!b.abo === !!b.rh, { message: 'Informe ABO e Rh juntos', path: ['rh'] });
export const reservaSchema = z.object({
  bolsas: z.array(z.string().uuid()).min(1).max(20),
  prova_cruzada: z.enum(['compativel', 'dispensada']).optional(),
});
export const inicioSchema = z.object({ bolsa: z.string().trim().toUpperCase().min(4).max(40), sinais_vitais: z.string().trim().min(5).max(300) });
export const fimSchema = z.object({
  sinais_vitais: z.string().trim().min(5).max(300),
  reacao: z.boolean().default(false),
  tipo_reacao: z.enum(REACOES).optional(),
  gravidade: z.enum(['leve', 'moderado', 'grave', 'obito']).optional(),
  descricao: z.string().trim().max(2000).optional(),
  interrompida: z.boolean().default(false),
}).refine((b) => !b.reacao || (b.tipo_reacao && b.gravidade && (b.descricao?.length ?? 0) >= 10),
  { message: 'Na reação informe o tipo, a gravidade e a descrição (10+ caracteres)', path: ['tipo_reacao'] })
  .refine((b) => !b.interrompida || b.reacao || (b.descricao?.length ?? 0) >= 5, { message: 'Informe o motivo da interrupção', path: ['descricao'] });
export const devolucaoSchema = z.object({ motivo: z.string().trim().min(5).max(500) });
export const cancelamentoStSchema = z.object({ motivo: z.string().trim().min(5).max(500) });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const ATIVAS = ['reservada', 'em_andamento', 'concluida', 'interrompida'];

/** Doadores ABO aceitos para o receptor. null no receptor = tipagem desconhecida (emergência). */
function aboAceito(componente: string, receptor: string | null, doador: string) {
  if (componente === 'hemacias') {
    if (!receptor) return doador === 'O';
    return ({ O: ['O'], A: ['A', 'O'], B: ['B', 'O'], AB: ['A', 'B', 'AB', 'O'] } as Record<string, string[]>)[receptor].includes(doador);
  }
  if (componente === 'plasma') {
    if (!receptor) return doador === 'AB';
    return ({ O: ['O', 'A', 'B', 'AB'], A: ['A', 'AB'], B: ['B', 'AB'], AB: ['AB'] } as Record<string, string[]>)[receptor].includes(doador);
  }
  return true;                                             // plaquetas e crio: qualquer ABO
}

const UNIDADE = (u: any, agora = Date.now()) => ({
  id: u.id, numero: u.bag_number, componente: u.component, abo: u.abo, rh: u.rh, tipo: `${u.abo}${u.rh === 'pos' ? '+' : '-'}`,
  volume_ml: u.volume_ml, irradiada: u.irradiated, filtrada: u.leukoreduced, validade: u.expires_at, hemocentro: u.supplier,
  situacao: u.status === 'disponivel' && new Date(u.expires_at).getTime() < agora ? 'vencida' : u.status, status: u.status,
  recebida: { por: u.received_by, em: u.received_at },
  descarte: u.discarded_at ? { por: u.discarded_by, em: u.discarded_at, motivo: u.discard_reason } : null,
});

const SOL_SQL = `
  SELECT r.*, p.name AS paciente, p.medical_record AS prontuario, p.cpf, a.protocol AS atendimento, pr.name AS solicitante
    FROM transfusion_requests r JOIN patients p ON p.id = r.patient_id
    LEFT JOIN appointments a ON a.id = r.appointment_id LEFT JOIN professionals pr ON pr.id = r.requesting_professional_id`;

async function transfusoesDe(db: Db, ids: string[]) {
  if (!ids.length) return new Map<string, any[]>();
  const { rows } = await db.query(
    `SELECT t.*, u.bag_number, u.abo, u.rh, u.component, u.expires_at, u.irradiated, u.leukoreduced
       FROM transfusions t JOIN blood_units u ON u.id = t.unit_id WHERE t.request_id = ANY($1) ORDER BY t.reserved_at`, [ids]);
  const m = new Map<string, any[]>();
  for (const t of rows) {
    const l = m.get(t.request_id) ?? [];
    l.push({
      id: t.id, bolsa: t.bag_number, tipo: `${t.abo}${t.rh === 'pos' ? '+' : '-'}`, validade: t.expires_at,
      irradiada: t.irradiated, filtrada: t.leukoreduced, prova_cruzada: t.crossmatch, situacao: t.status,
      reserva: { por: t.reserved_by, em: t.reserved_at },
      inicio: t.started_at ? { por: t.started_by, em: t.started_at, sinais_vitais: t.pre_vitals } : null,
      fim: t.finished_at ? { por: t.finished_by, em: t.finished_at, sinais_vitais: t.post_vitals } : null,
      reacao: t.reaction ? { tipo: t.reaction_kind, gravidade: t.reaction_severity, descricao: t.reaction_description, notificacao: t.safety_event_code } : null,
      devolucao: t.returned_reason,
    });
    m.set(t.request_id, l);
  }
  return m;
}

function solView(r: any, trans: any[]) {
  const ativas = trans.filter((t) => ATIVAS.includes(t.situacao));
  const feitas = trans.filter((t) => ['concluida', 'interrompida'].includes(t.situacao)).length;
  return {
    id: r.id, codigo: r.code, situacao: r.status,
    paciente: { id: r.patient_id, nome: r.paciente, prontuario: r.prontuario }, atendimento: r.atendimento, solicitante: r.solicitante,
    componente: r.component, quantidade: r.quantity, urgencia: r.urgency, indicacao: r.indication, exame: r.lab_value,
    tipagem: r.patient_abo ? `${r.patient_abo}${r.patient_rh === 'pos' ? '+' : '-'}` : null,
    irradiada: r.needs_irradiated, filtrada: r.needs_leukoreduced,
    reservadas: ativas.length, transfundidas: feitas, faltam_reservar: Math.max(0, r.quantity - ativas.length),
    solicitada: { por: r.requested_by, em: r.requested_at }, encerrada_em: r.closed_at, cancelamento: r.cancel_reason,
    transfusoes: trans,
  };
}

async function carregarSol(db: Db, id: string, lock = false) {
  if (lock) await db.query(`SELECT id FROM transfusion_requests WHERE id = $1 FOR UPDATE`, [id]);
  const { rows: [r] } = await db.query(`${SOL_SQL} WHERE r.id = $1`, [id]);
  if (!r) throw notFound('Solicitação de transfusão');
  return r;
}

export async function obterSolicitacao(db: Db, _ctx: Ctx, id: string) {
  const r = await carregarSol(db, id);
  return solView(r, (await transfusoesDe(db, [id])).get(id) ?? []);
}

export async function painelAgencia(db: Db, _ctx: Ctx) {
  const { rows: unidades } = await db.query(
    `SELECT * FROM blood_units WHERE status IN ('disponivel','reservada','em_uso') ORDER BY expires_at`);
  const agora = Date.now(), em48 = agora + 48 * 3600_000;
  const bolsas = unidades.map((u: any) => UNIDADE(u, agora));
  const estoque: Record<string, Record<string, number>> = {};
  for (const c of COMPONENTES) estoque[c] = Object.fromEntries(ABO.flatMap((a) => RH.map((r) => [`${a}${r === 'pos' ? '+' : '-'}`, 0])));
  for (const b of bolsas) if (b.situacao === 'disponivel') estoque[b.componente][b.tipo]++;
  const { rows: sols } = await db.query(
    `${SOL_SQL} WHERE r.status = 'aberta' OR r.requested_at > now() - interval '30 days'
      ORDER BY (r.status = 'aberta') DESC, CASE r.urgency WHEN 'emergencia' THEN 0 WHEN 'urgente' THEN 1 WHEN 'rotina' THEN 2 ELSE 3 END, r.requested_at DESC LIMIT 200`);
  const trans = await transfusoesDe(db, sols.map((s: any) => s.id));
  const lista = sols.map((s: any) => solView(s, trans.get(s.id) ?? []));
  const todas = lista.flatMap((s) => s.transfusoes);
  const { rows: [m] } = await db.query(
    `SELECT count(*) FILTER (WHERE t.reaction AND t.finished_at > now() - interval '30 days')::int AS reacoes,
            count(*) FILTER (WHERE t.status IN ('concluida','interrompida') AND t.finished_at > now() - interval '30 days')::int AS transfusoes,
            (SELECT count(*)::int FROM blood_units WHERE status = 'descartada' AND discarded_at > now() - interval '30 days') AS descartes
       FROM transfusions t`);
  return {
    resumo: {
      bolsas_disponiveis: bolsas.filter((b) => b.situacao === 'disponivel').length,
      vencem_48h: bolsas.filter((b) => b.situacao === 'disponivel' && new Date(b.validade).getTime() <= em48).length,
      vencidas_para_descarte: bolsas.filter((b) => b.situacao === 'vencida').length,
      solicitacoes_abertas: lista.filter((s) => s.situacao === 'aberta').length,
      aguardando_reserva: lista.filter((s) => s.situacao === 'aberta' && s.faltam_reservar > 0).length,
      emergencias_abertas: lista.filter((s) => s.situacao === 'aberta' && s.urgencia === 'emergencia').length,
      reservadas: todas.filter((t) => t.situacao === 'reservada').length,
      em_andamento: todas.filter((t) => t.situacao === 'em_andamento').length,
      transfusoes_30_dias: m.transfusoes, reacoes_30_dias: m.reacoes, descartes_30_dias: m.descartes,
    },
    estoque, bolsas, solicitacoes: lista,
  };
}

// ------------------------------------------------------------------ bolsas
export async function receberBolsa(db: Db, ctx: Ctx, b: z.infer<typeof bolsaSchema>) {
  if (new Date(b.validade).getTime() <= Date.now()) throw new AppError(422, 'BOLSA_VENCIDA', 'A bolsa já está vencida');
  const { rows: [dup] } = await db.query(`SELECT id FROM blood_units WHERE bag_number = $1`, [b.numero]);
  if (dup) throw new AppError(409, 'BOLSA_JA_EXISTE', `A bolsa ${b.numero} já foi recebida`);
  const { rows: [u] } = await db.query(
    `INSERT INTO blood_units (tenant_id, bag_number, component, abo, rh, volume_ml, irradiated, leukoreduced, expires_at, supplier, received_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [ctx.tenantId, b.numero, b.componente, b.abo, b.rh, b.volume_ml, b.irradiada, b.filtrada, b.validade, b.hemocentro, ator(ctx)]);
  await audit(db, ctx, { entity: 'blood_unit', entityId: u.id, action: 'recebimento', newStatus: 'disponivel', diff: b });
  return UNIDADE(u);
}

export async function descartarBolsa(db: Db, ctx: Ctx, id: string, b: z.infer<typeof descarteSchema>) {
  const { rows: [u] } = await db.query(`SELECT * FROM blood_units WHERE id = $1 FOR UPDATE`, [id]);
  if (!u) throw notFound('Bolsa');
  if (u.status !== 'disponivel') throw new AppError(422, 'BOLSA_NAO_DESCARTAVEL', `A bolsa está ${u.status}`);
  const { rows: [x] } = await db.query(
    `UPDATE blood_units SET status = 'descartada', discarded_by = $2, discarded_at = now(), discard_reason = $3 WHERE id = $1 RETURNING *`,
    [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'blood_unit', entityId: id, action: 'descarte', oldStatus: 'disponivel', newStatus: 'descartada', reason: b.motivo });
  return UNIDADE(x);
}

// ------------------------------------------------------------------ solicitações
export async function solicitarTransfusao(db: Db, ctx: Ctx, b: z.infer<typeof solicitacaoSchema>) {
  if (!b.abo && b.urgencia !== 'emergencia') throw new AppError(422, 'TIPAGEM_OBRIGATORIA', 'Informe a tipagem ABO/Rh do paciente (só a emergência pode ir sem)');
  let patientId: string | null = null, appointmentId: string | null = null;
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT id, patient_id, status FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
    if (['cancelado', 'faltou', 'reagendado'].includes(a.status)) throw new AppError(422, 'ATENDIMENTO_INVALIDO', `O atendimento está ${a.status}`);
    appointmentId = a.id; patientId = a.patient_id;
  }
  if (b.paciente_cpf) {
    const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE cpf_hash = private.pii_hash($1)`, [b.paciente_cpf]);
    if (!p) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', 'Paciente não encontrado pelo CPF');
    if (patientId && patientId !== p.id) throw new AppError(422, 'PACIENTE_DIVERGENTE', 'O CPF não é do paciente do atendimento informado');
    patientId = p.id;
  }
  if (b.profissional_id) {
    const { rows: [pr] } = await db.query(`SELECT id FROM professionals WHERE id = $1 AND active`, [b.profissional_id]);
    if (!pr) throw new AppError(404, 'PROFISSIONAL_NAO_ENCONTRADO', 'Médico solicitante não encontrado');
  }
  if (b.abo) {
    const { rows: [ant] } = await db.query(
      `SELECT code, patient_abo, patient_rh FROM transfusion_requests WHERE patient_id = $1 AND patient_abo IS NOT NULL AND status <> 'cancelada'
        AND (patient_abo <> $2 OR patient_rh <> $3) ORDER BY requested_at DESC LIMIT 1`, [patientId, b.abo, b.rh]);
    if (ant) throw new AppError(422, 'TIPAGEM_DIVERGENTE',
      `A tipagem informada difere da registrada na solicitação ${ant.code} (${ant.patient_abo}${ant.patient_rh === 'pos' ? '+' : '-'}). Colha nova amostra e repita a tipagem.`);
  }
  const ano = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone }).slice(0, 4);
  const { rows: [c] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `st_${ano}`]);
  const codigo = `ST-${ano}-${String(c.value).padStart(6, '0')}`;
  const { rows: [r] } = await db.query(
    `INSERT INTO transfusion_requests (tenant_id, code, patient_id, appointment_id, requesting_professional_id, component, quantity, urgency,
                                       indication, lab_value, patient_abo, patient_rh, needs_irradiated, needs_leukoreduced, requested_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [ctx.tenantId, codigo, patientId, appointmentId, b.profissional_id ?? null, b.componente, b.quantidade, b.urgencia, b.indicacao,
     b.exame ?? null, b.abo ?? null, b.rh ?? null, b.irradiada, b.filtrada, ator(ctx)]);
  await audit(db, ctx, { entity: 'transfusion_request', entityId: r.id, action: 'solicitacao', newStatus: 'aberta',
                         diff: { codigo, componente: b.componente, quantidade: b.quantidade, urgencia: b.urgencia, tipagem: b.abo ? `${b.abo}${b.rh}` : null } });
  return obterSolicitacao(db, ctx, r.id);
}

export async function reservarBolsas(db: Db, ctx: Ctx, id: string, b: z.infer<typeof reservaSchema>) {
  const r = await carregarSol(db, id, true);
  if (r.status !== 'aberta') throw new AppError(422, 'SOLICITACAO_ENCERRADA', `A solicitação está ${r.status}`);
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM transfusions WHERE request_id = $1 AND status = ANY($2)`, [id, ATIVAS]);
  if (n + b.bolsas.length > r.quantity) throw new AppError(422, 'QUANTIDADE_EXCEDIDA', `A solicitação pede ${r.quantity} bolsa(s) e já tem ${n} reservada(s)`);
  let cruzada: string;
  if (r.component === 'hemacias') {
    if (!b.prova_cruzada) throw new AppError(422, 'PROVA_CRUZADA_OBRIGATORIA', 'Hemácias exigem a prova cruzada compatível');
    if (b.prova_cruzada === 'dispensada' && r.urgency !== 'emergencia')
      throw new AppError(422, 'PROVA_CRUZADA_OBRIGATORIA', 'A prova cruzada só pode ser dispensada na emergência (com termo do médico)');
    cruzada = b.prova_cruzada;
  } else cruzada = 'nao_aplicavel';
  const { rows: unidades } = await db.query(`SELECT * FROM blood_units WHERE id = ANY($1) ORDER BY bag_number FOR UPDATE`, [b.bolsas]);
  if (unidades.length !== new Set(b.bolsas).size) throw new AppError(404, 'BOLSA_NAO_ENCONTRADA', 'Bolsa não encontrada');
  const avisos: string[] = [];
  for (const u of unidades) {
    const nome = `Bolsa ${u.bag_number}`;
    if (u.status !== 'disponivel') throw new AppError(422, 'BOLSA_INDISPONIVEL', `${nome} está ${u.status}`);
    if (new Date(u.expires_at).getTime() <= Date.now()) throw new AppError(422, 'BOLSA_VENCIDA', `${nome} está vencida`);
    if (u.component !== r.component) throw new AppError(422, 'COMPONENTE_DIFERENTE', `${nome} não é do componente solicitado`);
    if (!aboAceito(r.component, r.patient_abo, u.abo))
      throw new AppError(422, 'ABO_INCOMPATIVEL', `${nome} (${u.abo}) é ABO incompatível com o paciente (${r.patient_abo ?? 'tipagem desconhecida'})`);
    if (r.component === 'hemacias' && u.rh === 'pos' && r.patient_rh !== 'pos') {
      if (r.patient_rh === 'neg') throw new AppError(422, 'RH_INCOMPATIVEL', `${nome} é Rh positivo e o paciente é Rh negativo`);
      avisos.push(`${nome}: O+ em paciente sem tipagem (emergência). Prefira O- em mulher em idade fértil.`);
    }
    if (r.needs_irradiated && !u.irradiated) throw new AppError(422, 'BOLSA_NAO_IRRADIADA', `${nome} não é irradiada e o paciente exige`);
    if (r.needs_leukoreduced && !u.leukoreduced) throw new AppError(422, 'BOLSA_NAO_FILTRADA', `${nome} não é filtrada (leucorreduzida) e o paciente exige`);
    if (r.component === 'plaquetas' && r.patient_abo && u.abo !== r.patient_abo) avisos.push(`${nome}: plaquetas ABO não idênticas (${u.abo} para ${r.patient_abo}).`);
    if (r.component === 'plaquetas' && r.patient_rh === 'neg' && u.rh === 'pos') avisos.push(`${nome}: plaquetas Rh+ em paciente Rh-: avaliar imunoglobulina anti-D.`);
  }
  for (const u of unidades) {
    await db.query(`UPDATE blood_units SET status = 'reservada' WHERE id = $1`, [u.id]);
    await db.query(`INSERT INTO transfusions (tenant_id, request_id, unit_id, crossmatch, reserved_by) VALUES ($1,$2,$3,$4,$5)`,
                   [ctx.tenantId, id, u.id, cruzada, ator(ctx)]);
  }
  await audit(db, ctx, { entity: 'transfusion_request', entityId: id, action: 'reserva',
                         diff: { bolsas: unidades.map((u: any) => u.bag_number), prova_cruzada: cruzada, avisos } });
  return { ...(await obterSolicitacao(db, ctx, id)), avisos };
}

async function carregarTransf(db: Db, id: string) {
  const { rows: [t] } = await db.query(
    `SELECT t.*, u.bag_number, u.expires_at, r.status AS req_status, r.quantity, r.code AS req_code, r.patient_id, r.component,
            a.protocol, p.cpf
       FROM transfusions t JOIN blood_units u ON u.id = t.unit_id JOIN transfusion_requests r ON r.id = t.request_id
       JOIN patients p ON p.id = r.patient_id LEFT JOIN appointments a ON a.id = r.appointment_id
      WHERE t.id = $1 FOR UPDATE OF t`, [id]);
  if (!t) throw notFound('Transfusão');
  return t;
}

export async function iniciarTransfusao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof inicioSchema>) {
  const t = await carregarTransf(db, id);
  if (t.status !== 'reservada') throw new AppError(422, 'TRANSFUSAO_JA_INICIADA', `A transfusão está ${t.status}`);
  if (b.bolsa !== t.bag_number) throw new AppError(422, 'CONFERENCIA_DIVERGENTE', 'O número da bolsa à beira do leito não confere com a bolsa reservada. Não instale.');
  if (new Date(t.expires_at).getTime() <= Date.now()) throw new AppError(422, 'BOLSA_VENCIDA', 'A bolsa venceu depois da reserva. Devolva à agência.');
  await db.query(`UPDATE transfusions SET status = 'em_andamento', started_by = $2, started_at = now(), pre_vitals = $3 WHERE id = $1`, [id, ator(ctx), b.sinais_vitais]);
  await db.query(`UPDATE blood_units SET status = 'em_uso' WHERE id = $1`, [t.unit_id]);
  await audit(db, ctx, { entity: 'transfusion_request', entityId: t.request_id, action: 'inicio_transfusao', diff: { bolsa: t.bag_number } });
  return obterSolicitacao(db, ctx, t.request_id);
}

const NOME_REACAO: Record<string, string> = {
  febril_nao_hemolitica: 'febril não hemolítica', alergica: 'alérgica', anafilatica: 'anafilática', hemolitica_aguda: 'hemolítica aguda',
  sobrecarga_volemica: 'sobrecarga volêmica (TACO)', trali: 'TRALI', contaminacao_bacteriana: 'contaminação bacteriana', hipotensiva: 'hipotensiva', outra: 'outra',
};

export async function finalizarTransfusao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fimSchema>) {
  const t = await carregarTransf(db, id);
  if (t.status !== 'em_andamento') throw new AppError(422, 'TRANSFUSAO_NAO_INICIADA', `A transfusão está ${t.status}`);
  let evento: string | null = null;
  if (b.reacao) {
    const ev = await notificarEvento(db, ctx, {
      ocorrido_em: new Date().toISOString(), local: 'Agência transfusional / beira do leito', categoria: 'transfusao', tipo: 'evento_adverso', dano: b.gravidade,
      descricao: `Reação transfusional ${NOME_REACAO[b.tipo_reacao!]} na bolsa ${t.bag_number} (${t.component}), solicitação ${t.req_code}. ${b.descricao}`,
      acao_imediata: b.interrompida ? 'Transfusão interrompida; bolsa e amostra do paciente enviadas à agência transfusional' : 'Transfusão concluída sob observação',
      atendimento: t.protocol ?? undefined, paciente_cpf: t.protocol ? undefined : (t.cpf ?? undefined),
    });
    evento = ev.codigo;
  }
  const fim = b.interrompida ? 'interrompida' : 'concluida';
  await db.query(
    `UPDATE transfusions SET status = $2, finished_by = $3, finished_at = now(), post_vitals = $4, reaction = $5, reaction_kind = $6,
            reaction_severity = $7, reaction_description = $8, safety_event_code = $9 WHERE id = $1`,
    [id, fim, ator(ctx), b.sinais_vitais, b.reacao, b.tipo_reacao ?? null, b.gravidade ?? null, b.descricao ?? null, evento]);
  await db.query(`UPDATE blood_units SET status = 'transfundida' WHERE id = $1`, [t.unit_id]);
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM transfusions WHERE request_id = $1 AND status IN ('concluida','interrompida')`, [t.request_id]);
  if (n >= t.quantity) await db.query(`UPDATE transfusion_requests SET status = 'concluida', closed_at = now() WHERE id = $1`, [t.request_id]);
  await audit(db, ctx, { entity: 'transfusion_request', entityId: t.request_id, action: b.reacao ? 'reacao_transfusional' : 'fim_transfusao',
                         diff: { bolsa: t.bag_number, situacao: fim, reacao: b.tipo_reacao, gravidade: b.gravidade, notificacao: evento } });
  return { ...(await obterSolicitacao(db, ctx, t.request_id)), notificacao_seguranca: evento };
}

export async function devolverBolsa(db: Db, ctx: Ctx, id: string, b: z.infer<typeof devolucaoSchema>) {
  const t = await carregarTransf(db, id);
  if (t.status !== 'reservada') throw new AppError(422, 'BOLSA_NAO_DEVOLVIVEL', `A transfusão está ${t.status}`);
  await db.query(`UPDATE transfusions SET status = 'devolvida', returned_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await db.query(`UPDATE blood_units SET status = 'disponivel' WHERE id = $1`, [t.unit_id]);
  await audit(db, ctx, { entity: 'transfusion_request', entityId: t.request_id, action: 'devolucao', reason: b.motivo, diff: { bolsa: t.bag_number } });
  return obterSolicitacao(db, ctx, t.request_id);
}

export async function cancelarSolicitacao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelamentoStSchema>) {
  const r = await carregarSol(db, id, true);
  if (r.status !== 'aberta') throw new AppError(422, 'SOLICITACAO_ENCERRADA', `A solicitação está ${r.status}`);
  const { rows: tr } = await db.query(`SELECT id, unit_id, status FROM transfusions WHERE request_id = $1 AND status IN ('reservada','em_andamento','concluida','interrompida')`, [id]);
  if (tr.some((t: any) => t.status !== 'reservada'))
    throw new AppError(422, 'TRANSFUSAO_INICIADA', 'A solicitação já tem transfusão iniciada: finalize-a em vez de cancelar');
  for (const t of tr) {
    await db.query(`UPDATE transfusions SET status = 'devolvida', returned_reason = $2 WHERE id = $1`, [t.id, `Solicitação cancelada: ${b.motivo}`]);
    await db.query(`UPDATE blood_units SET status = 'disponivel' WHERE id = $1`, [t.unit_id]);
  }
  await db.query(`UPDATE transfusion_requests SET status = 'cancelada', cancel_reason = $2, closed_at = now() WHERE id = $1`, [id, b.motivo]);
  await audit(db, ctx, { entity: 'transfusion_request', entityId: id, action: 'cancelamento', oldStatus: 'aberta', newStatus: 'cancelada', reason: b.motivo });
  return obterSolicitacao(db, ctx, id);
}
