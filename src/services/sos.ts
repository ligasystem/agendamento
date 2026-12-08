/**
 * SOS / emergência interna (ADR-035).
 *  - acionamento por código: azul (parada cardiorrespiratória), amarelo (time de resposta rápida, com os critérios que
 *    dispararam), vermelho (incêndio), laranja (múltiplas vítimas), cinza (violência); local, paciente opcional;
 *    não se abre o mesmo código duas vezes no mesmo local;
 *  - chegada do time com o líder (médico nos códigos clínicos); cronologia de intervenções com horário (RCP, choque,
 *    adrenalina, via aérea, retorno da circulação), que pode ser lançada depois, dentro da janela do chamado;
 *  - encerramento com desfecho próprio de cada código; no azul, ritmo inicial e debriefing obrigatórios;
 *  - indicadores: tempo de chegada do time e, no azul, primeiro choque em até 2 min no ritmo chocável e adrenalina em
 *    até 5 min no não chocável (metas da AHA para a parada intra-hospitalar);
 *  - checagem diária do carrinho de emergência (lacre, itens, desfibrilador, validades), com pendência obrigatória.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

export const CORES = ['azul', 'amarelo', 'vermelho', 'laranja', 'cinza'] as const;
const CLINICOS = new Set(['azul', 'amarelo']);
export const GATILHOS = ['queda_saturacao', 'hipotensao', 'taquicardia', 'bradicardia', 'taquipneia', 'rebaixamento_consciencia', 'convulsao',
  'sangramento', 'reacao_infusional', 'preocupacao_equipe'] as const;
const EVENTOS = ['rcp_inicio', 'choque', 'adrenalina', 'amiodarona', 'via_aerea', 'acesso_venoso', 'rosc', 'rcp_fim', 'medicacao', 'outro'] as const;
const DESFECHOS: Record<string, string[]> = {
  azul: ['rosc_sustentado', 'obito', 'falso_alarme'],
  amarelo: ['estabilizado', 'transferido_uti', 'transferido_pa', 'obito', 'falso_alarme'],
  vermelho: ['controlado', 'evacuacao', 'falso_alarme'], laranja: ['controlado', 'evacuacao', 'falso_alarme'], cinza: ['controlado', 'falso_alarme'],
};
export const META_RESPOSTA_MIN = 5, META_CHOQUE_MIN = 2, META_ADRENALINA_MIN = 5;

export const acionamentoSchema = z.object({
  codigo: z.enum(CORES),
  local: z.string().trim().min(3).max(120),
  atendimento: z.string().trim().min(3).max(40).optional(),
  prontuario: z.string().trim().min(1).max(40).optional(),
  motivo: z.string().trim().min(3).max(500),
  gatilhos: z.array(z.enum(GATILHOS)).max(GATILHOS.length).default([]),
}).refine((b) => !(b.atendimento && b.prontuario), { message: 'Informe o atendimento ou o prontuário, não os dois' })
  .refine((b) => b.codigo !== 'amarelo' || b.gatilhos.length > 0, { message: 'Código amarelo: marque o critério que disparou', path: ['gatilhos'] })
  .refine((b) => b.codigo === 'amarelo' || b.gatilhos.length === 0, { message: 'Critérios só no código amarelo', path: ['gatilhos'] });
export const chegadaSchema = z.object({ lider_id: z.string().uuid() });
export const eventoSchema = z.object({ tipo: z.enum(EVENTOS), em: z.string().datetime({ offset: true }).optional(), detalhe: z.string().trim().max(500).optional() })
  .refine((b) => !['medicacao', 'outro'].includes(b.tipo) || (b.detalhe?.length ?? 0) >= 3, { message: 'Descreva a medicação ou o evento', path: ['detalhe'] });
export const encerramentoSchema = z.object({
  desfecho: z.enum(['rosc_sustentado', 'obito', 'estabilizado', 'transferido_uti', 'transferido_pa', 'controlado', 'evacuacao', 'falso_alarme']),
  ritmo_inicial: z.enum(['fv_tvsp', 'aesp', 'assistolia', 'nao_registrado']).optional(),
  debriefing: z.string().trim().max(3000).optional(),
});
export const carrinhoSchema = z.object({
  carrinho: z.string().trim().min(3).max(80), lacre: z.string().trim().min(2).max(40),
  itens_ok: z.boolean(), desfibrilador_ok: z.boolean(), validades_ok: z.boolean(), pendencias: z.string().trim().max(1000).optional(),
}).refine((b) => (b.itens_ok && b.desfibrilador_ok && b.validades_ok) || (b.pendencias?.length ?? 0) >= 5,
  { message: 'Descreva a pendência (o que falta, o que venceu, o que falhou no teste)', path: ['pendencias'] });

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const minEntre = (a: Date | string, b: Date | string) => Math.round(((+new Date(b) - +new Date(a)) / 60000) * 10) / 10;
const br = (x: number) => String(x).replace('.', ',');

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

const CALL_SQL = `
  SELECT c.*, p.name AS paciente, p.medical_record AS prontuario, a.protocol AS atendimento, l.name AS lider
    FROM rapid_response_calls c LEFT JOIN patients p ON p.id = c.patient_id LEFT JOIN appointments a ON a.id = c.appointment_id
    LEFT JOIN professionals l ON l.id = c.leader_id`;

function chamadoView(c: any, evs: any[]) {
  const eventos = evs.map((e) => ({ id: e.id, tipo: e.kind, em: e.occurred_at, detalhe: e.detail, por: e.recorded_by,
                                    minuto: minEntre(c.called_at, e.occurred_at) }));
  const primeiro = (k: string) => evs.find((e) => e.kind === k)?.occurred_at as Date | undefined;
  const rcp = primeiro('rcp_inicio'), choque = primeiro('choque'), adr = primeiro('adrenalina'), rosc = primeiro('rosc');
  const reconhecimento = rcp && +new Date(rcp) < +new Date(c.called_at) ? rcp : c.called_at;
  const ind: Record<string, number | null> = {
    resposta_min: c.arrived_at ? minEntre(c.called_at, c.arrived_at) : null,
    duracao_min: c.ended_at ? minEntre(c.called_at, c.ended_at) : null,
  };
  const alertas: string[] = [];
  if (CLINICOS.has(c.color) && ind.resposta_min !== null && ind.resposta_min > META_RESPOSTA_MIN)
    alertas.push(`Time chegou em ${br(ind.resposta_min)} min (meta de ${META_RESPOSTA_MIN} min)`);
  if (c.color === 'azul') {
    ind.rcp_min = rcp ? Math.max(0, minEntre(c.called_at, rcp)) : null;
    ind.choque_min = choque ? Math.max(0, minEntre(reconhecimento, choque)) : null;
    ind.adrenalina_min = adr ? Math.max(0, minEntre(reconhecimento, adr)) : null;
    ind.rosc_min = rosc ? Math.max(0, minEntre(reconhecimento, rosc)) : null;
    if (c.initial_rhythm === 'fv_tvsp') {
      if (ind.choque_min === null) alertas.push('Ritmo chocável sem choque registrado');
      else if (ind.choque_min > META_CHOQUE_MIN) alertas.push(`Primeiro choque em ${br(ind.choque_min)} min (meta de ${META_CHOQUE_MIN} min no ritmo chocável)`);
    }
    if (c.initial_rhythm === 'aesp' || c.initial_rhythm === 'assistolia') {
      if (ind.adrenalina_min === null) alertas.push('Ritmo não chocável sem adrenalina registrada');
      else if (ind.adrenalina_min > META_ADRENALINA_MIN) alertas.push(`Adrenalina em ${br(ind.adrenalina_min)} min (meta de ${META_ADRENALINA_MIN} min no ritmo não chocável)`);
    }
    if (!c.ended_at && !rcp) alertas.push('RCP ainda não registrada');
  }
  return {
    id: c.id, codigo: c.code, cor: c.color, local: c.location, motivo: c.reason, gatilhos: c.triggers,
    paciente: c.patient_id ? { id: c.patient_id, nome: c.paciente, prontuario: c.prontuario } : null, atendimento: c.atendimento,
    acionado: { por: c.called_by, em: c.called_at }, chegada: c.arrived_at ? { em: c.arrived_at, lider: c.lider } : null,
    situacao: c.ended_at ? 'encerrado' : c.arrived_at ? 'em_atendimento' : 'acionado',
    ritmo_inicial: c.initial_rhythm, desfecho: c.outcome, encerrado: c.ended_at ? { por: c.ended_by, em: c.ended_at } : null, debriefing: c.debriefing,
    eventos, indicadores: ind, alertas,
  };
}

async function obter(db: Db, id: string) {
  const { rows: [c] } = await db.query(`${CALL_SQL} WHERE c.id = $1`, [id]);
  if (!c) throw notFound('Chamado');
  const { rows: evs } = await db.query(`SELECT * FROM rapid_response_events WHERE call_id = $1 ORDER BY occurred_at, created_at`, [id]);
  return chamadoView(c, evs);
}

async function paraAlterar(db: Db, id: string) {
  const { rows: [c] } = await db.query(`SELECT * FROM rapid_response_calls WHERE id = $1 FOR UPDATE`, [id]);
  if (!c) throw notFound('Chamado');
  if (c.ended_at) throw new AppError(422, 'CHAMADO_ENCERRADO', `${c.code} já foi encerrado`);
  return c;
}

export async function acionar(db: Db, ctx: Ctx, b: z.infer<typeof acionamentoSchema>) {
  let patientId: string | null = null, apptId: string | null = null;
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT id, patient_id FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw new AppError(404, 'ATENDIMENTO_NAO_ENCONTRADO', `Atendimento ${b.atendimento} não encontrado`);
    patientId = a.patient_id; apptId = a.id;
  } else if (b.prontuario) {
    const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE medical_record = upper($1)`, [b.prontuario]);
    if (!p) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', `Prontuário ${b.prontuario} não encontrado`);
    patientId = p.id;
  }
  const { rows: [dup] } = await db.query(
    `SELECT code FROM rapid_response_calls WHERE color = $1 AND lower(location) = lower($2) AND ended_at IS NULL`, [b.codigo, b.local]);
  if (dup) throw new AppError(409, 'CHAMADO_ABERTO', `Já há código ${b.codigo} aberto neste local (${dup.code})`);
  const code = await contador(db, ctx, 'SOS');
  const { rows: [c] } = await db.query(
    `INSERT INTO rapid_response_calls (tenant_id, code, color, location, patient_id, appointment_id, reason, triggers, called_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [ctx.tenantId, code, b.codigo, b.local, patientId, apptId, b.motivo, b.gatilhos, ator(ctx)]);
  await audit(db, ctx, { entity: 'rapid_response_call', entityId: c.id, action: 'acionamento', newStatus: 'acionado',
                         diff: { codigo: code, cor: b.codigo, local: b.local, gatilhos: b.gatilhos } });
  return obter(db, c.id);
}

export async function chegada(db: Db, ctx: Ctx, id: string, b: z.infer<typeof chegadaSchema>) {
  const c = await paraAlterar(db, id);
  if (c.arrived_at) throw new AppError(422, 'CHEGADA_JA_REGISTRADA', 'A chegada do time já foi registrada');
  const { rows: [l] } = await db.query(`SELECT kind, active FROM professionals WHERE id = $1`, [b.lider_id]);
  if (!l || !l.active || (CLINICOS.has(c.color) && l.kind !== 'medico'))
    throw new AppError(422, 'LIDER_INVALIDO', CLINICOS.has(c.color) ? 'O líder do código clínico é um médico ativo' : 'Informe um profissional ativo');
  await db.query(`UPDATE rapid_response_calls SET arrived_at = now(), leader_id = $2 WHERE id = $1`, [id, b.lider_id]);
  await audit(db, ctx, { entity: 'rapid_response_call', entityId: id, action: 'chegada', oldStatus: 'acionado', newStatus: 'em_atendimento' });
  return obter(db, id);
}

export async function registrarEvento(db: Db, ctx: Ctx, id: string, b: z.infer<typeof eventoSchema>) {
  const c = await paraAlterar(db, id);
  if (!CLINICOS.has(c.color) && b.tipo !== 'outro') throw new AppError(422, 'EVENTO_SO_CLINICO', 'Intervenções clínicas só nos códigos azul e amarelo');
  const em = b.em ? new Date(b.em) : new Date();
  if (+em > Date.now() + 60_000 || +em < +new Date(c.called_at) - 15 * 60_000)
    throw new AppError(422, 'HORARIO_INVALIDO', 'O horário vai de 15 minutos antes do acionamento até agora');
  if (b.tipo === 'rosc') {
    const { rows: [r] } = await db.query(`SELECT 1 FROM rapid_response_events WHERE call_id = $1 AND kind = 'rcp_inicio' AND occurred_at <= $2`, [id, em]);
    if (!r) throw new AppError(422, 'ROSC_SEM_RCP', 'Registre o início da RCP antes do retorno da circulação');
  }
  const { rows: [e] } = await db.query(
    `INSERT INTO rapid_response_events (tenant_id, call_id, kind, occurred_at, detail, recorded_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, id, b.tipo, em, b.detalhe ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'rapid_response_event', entityId: e.id, action: b.tipo, diff: { chamado: c.code, em: em.toISOString(), detalhe: b.detalhe } });
  return obter(db, id);
}

export async function encerrar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerramentoSchema>) {
  const c = await paraAlterar(db, id);
  if (!DESFECHOS[c.color].includes(b.desfecho))
    throw new AppError(422, 'DESFECHO_INVALIDO', `Desfechos do código ${c.color}: ${DESFECHOS[c.color].join(', ')}`);
  if (b.desfecho !== 'falso_alarme' && CLINICOS.has(c.color) && !c.arrived_at)
    throw new AppError(422, 'SEM_CHEGADA', 'Registre a chegada do time antes de encerrar');
  if (c.color === 'azul' && b.desfecho !== 'falso_alarme') {
    if (!b.ritmo_inicial) throw new AppError(422, 'RITMO_OBRIGATORIO', 'Código azul: informe o ritmo inicial');
    if ((b.debriefing?.length ?? 0) < 10) throw new AppError(422, 'DEBRIEFING_OBRIGATORIO', 'Código azul: registre o debriefing da equipe');
    if (b.desfecho === 'rosc_sustentado') {
      const { rows: [r] } = await db.query(`SELECT 1 FROM rapid_response_events WHERE call_id = $1 AND kind = 'rosc'`, [id]);
      if (!r) throw new AppError(422, 'ROSC_NAO_REGISTRADO', 'Registre o horário do retorno da circulação');
    }
  }
  const ritmo = c.color === 'azul' ? (b.ritmo_inicial ?? 'nao_registrado') : null;
  await db.query(`UPDATE rapid_response_calls SET outcome = $2, initial_rhythm = $3, debriefing = $4, ended_at = now(), ended_by = $5 WHERE id = $1`,
    [id, b.desfecho, ritmo, b.debriefing ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'rapid_response_call', entityId: id, action: 'encerramento', newStatus: 'encerrado',
                         diff: { desfecho: b.desfecho, ritmo_inicial: ritmo } });
  return obter(db, id);
}

// ------------------------------------------------------------------ carrinho de emergência
const checagemView = (r: any) => ({
  id: r.id, carrinho: r.cart, lacre: r.seal_number, itens_ok: r.items_ok, desfibrilador_ok: r.defibrillator_ok, validades_ok: r.expiry_ok,
  ok: r.items_ok && r.defibrillator_ok && r.expiry_ok, pendencias: r.issues, em: r.checked_at, por: r.checked_by,
});

export async function checarCarrinho(db: Db, ctx: Ctx, b: z.infer<typeof carrinhoSchema>) {
  const { rows: [r] } = await db.query(
    `INSERT INTO crash_cart_checks (tenant_id, cart, seal_number, items_ok, defibrillator_ok, expiry_ok, issues, checked_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [ctx.tenantId, b.carrinho, b.lacre, b.itens_ok, b.desfibrilador_ok, b.validades_ok, b.pendencias || null, ator(ctx)]);
  await audit(db, ctx, { entity: 'crash_cart_check', entityId: r.id, action: 'checagem', diff: { carrinho: b.carrinho, ok: checagemView(r).ok } });
  return checagemView(r);
}

// ------------------------------------------------------------------ painel
export async function painelSos(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const [{ rows: cs }, { rows: ultimas }, { rows: pend }] = await Promise.all([
    db.query(`${CALL_SQL} WHERE c.ended_at IS NULL OR c.called_at > now() - interval '30 days' ORDER BY c.called_at DESC LIMIT 300`),
    db.query(`SELECT DISTINCT ON (cart) * FROM crash_cart_checks ORDER BY cart, checked_at DESC`),
    db.query(`SELECT * FROM crash_cart_checks WHERE checked_at > now() - interval '7 days' AND NOT (items_ok AND defibrillator_ok AND expiry_ok) ORDER BY checked_at DESC`),
  ]);
  const ids = cs.map((c: any) => c.id);
  const { rows: evs } = ids.length
    ? await db.query(`SELECT * FROM rapid_response_events WHERE call_id = ANY($1) ORDER BY occurred_at, created_at`, [ids]) : { rows: [] as any[] };
  const chamados = cs.map((c: any) => chamadoView(c, evs.filter((e: any) => e.call_id === c.id)));
  const mes = chamados.filter((c) => +new Date(c.acionado.em) > Date.now() - 30 * 864e5);
  const respostas = mes.filter((c) => (c.cor === 'azul' || c.cor === 'amarelo') && c.indicadores.resposta_min !== null).map((c) => c.indicadores.resposta_min as number);
  const carrinhos = ultimas.map(checagemView).map((x) => ({ ...x, checado_hoje: new Date(x.em).toLocaleDateString('sv-SE', { timeZone: ctx.timezone }) === hoje }));
  return {
    resumo: {
      abertos: chamados.filter((c) => c.situacao !== 'encerrado').length,
      azul_30_dias: mes.filter((c) => c.cor === 'azul').length,
      amarelo_30_dias: mes.filter((c) => c.cor === 'amarelo').length,
      nao_clinicos_30_dias: mes.filter((c) => !CLINICOS.has(c.cor)).length,
      tempo_medio_resposta_min: respostas.length ? Math.round((respostas.reduce((s, x) => s + x, 0) / respostas.length) * 10) / 10 : null,
      fora_da_meta_30_dias: mes.filter((c) => c.alertas.length > 0 && c.situacao === 'encerrado').length,
      rosc_30_dias: mes.filter((c) => c.desfecho === 'rosc_sustentado').length,
      obitos_30_dias: mes.filter((c) => c.desfecho === 'obito').length,
      carrinhos_sem_checagem_hoje: carrinhos.filter((x) => !x.checado_hoje).map((x) => x.carrinho),
      checagens_com_pendencia_7_dias: pend.length,
    },
    abertos: chamados.filter((c) => c.situacao !== 'encerrado'),
    encerrados: chamados.filter((c) => c.situacao === 'encerrado'),
    carrinhos, pendencias: pend.map(checagemView),
  };
}

export async function obterChamado(db: Db, _ctx: Ctx, id: string) { return obter(db, id); }
