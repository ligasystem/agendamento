/**
 * SAC / Ouvidoria e pesquisa de satisfação (ADR-041).
 *  - manifestação com protocolo OUV-AAAA-NNNNNN: reclamação, elogio, sugestão, solicitação, denúncia ou informação;
 *    canal, área envolvida, manifestante identificado ou anônimo, paciente/atendimento opcionais;
 *  - prazo de resposta em dias úteis (sem sábados, domingos e feriados nacionais): 10, ou 5 na prioridade alta
 *    (denúncia é sempre alta); vencidas em destaque;
 *  - fluxo: aberta → em análise (encaminhada à área e ao responsável; a área registra parecer) → respondida (resposta
 *    ao manifestante pelo meio escolhido; anônimo é "sem retorno") → encerrada (avaliação 1–5 e se considerou
 *    resolvida); reabertura em até 30 dias, com motivo e novo prazo de 5 dias úteis;
 *  - histórico só de inclusão;
 *  - pesquisa de satisfação: nota 0–10 por atendimento realizado (uma por atendimento), NPS do período (promotores 9–10,
 *    detratores 0–6), por tipo de atendimento; o detrator vira reclamação com um clique (uma por pesquisa).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { feriadosNacionais } from './bloqueios.js';

export const PRAZO_DIAS_UTEIS = { normal: 10, alta: 5 } as const;
export const REABERTURA_DIAS = 30;
const TIPOS = ['reclamacao', 'elogio', 'sugestao', 'solicitacao', 'denuncia', 'informacao'] as const;
const CANAIS = ['presencial', 'telefone', 'whatsapp', 'email', 'site', 'caixa_sugestoes'] as const;
const AREAS = ['recepcao', 'enfermagem', 'medica', 'farmacia', 'faturamento', 'higienizacao', 'nutricao', 'estrutura', 'agendamento', 'outros'] as const;
const AREA_NOME: Record<string, string> = { recepcao: 'Recepção', enfermagem: 'Enfermagem', medica: 'Equipe médica', farmacia: 'Farmácia', faturamento: 'Faturamento',
  higienizacao: 'Higienização', nutricao: 'Nutrição', estrutura: 'Estrutura / conforto', agendamento: 'Agendamento', outros: 'Outros' };
const MEIOS = ['telefone', 'whatsapp', 'email', 'presencial', 'carta', 'sem_retorno'] as const;

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');

/** Soma n dias úteis, pulando sábado, domingo e feriado nacional. */
export function somaDiasUteis(data: string, n: number) {
  const fer = new Set<string>();
  const d = new Date(`${data}T12:00:00Z`);
  for (const a of [d.getUTCFullYear(), d.getUTCFullYear() + 1]) feriadosNacionais(a).filter((f) => f.tipo === 'nacional').forEach((f) => fer.add(f.data));
  let falta = n;
  while (falta > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const s = d.toISOString().slice(0, 10);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !fer.has(s)) falta--;
  }
  return d.toISOString().slice(0, 10);
}
const diasEntre = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);

export const manifestacaoSchema = z.object({
  tipo: z.enum(TIPOS),
  canal: z.enum(CANAIS),
  anonimo: z.boolean().default(false),
  nome: z.string().trim().min(3).max(120).optional(),
  contato: z.string().trim().min(5).max(120).optional(),
  prontuario: z.string().trim().min(1).max(40).optional(),
  atendimento: z.string().trim().min(3).max(40).optional(),
  area: z.enum(AREAS),
  descricao: z.string().trim().min(10).max(4000),
  prioridade: z.enum(['normal', 'alta']).default('normal'),
}).refine((b) => b.anonimo || !!b.nome, { message: 'Informe o nome do manifestante (ou marque anônimo)', path: ['nome'] })
  .refine((b) => !b.anonimo || (!b.nome && !b.contato && !b.prontuario && !b.atendimento),
    { message: 'Manifestação anônima não leva nome, contato nem paciente', path: ['anonimo'] });
export const encaminharSchema = z.object({ area: z.enum(AREAS).optional(), responsavel: z.string().trim().min(3).max(120), observacao: z.string().trim().max(1000).optional() });
export const parecerSchema = z.object({ texto: z.string().trim().min(10).max(4000) });
export const respostaSchema = z.object({ resposta: z.string().trim().min(20).max(4000), meio: z.enum(MEIOS) });
export const encerrarSchema = z.object({ satisfacao: z.number().int().min(1).max(5).optional(), resolvida: z.boolean().optional() });
export const reabrirSchema = z.object({ motivo: z.string().trim().min(10).max(1000) });
export const listaSchema = z.object({
  situacao: z.enum(['pendentes', 'aberta', 'em_analise', 'respondida', 'encerrada', 'todas']).default('pendentes'),
  tipo: z.enum(TIPOS).optional(),
  vencidas: z.enum(['1', 'true']).optional(),
  busca: z.string().trim().max(60).optional(),
});
export const periodoSchema = z.object({ de: dia.optional(), ate: dia.optional() });
export const pesquisaSchema = z.object({
  atendimento: z.string().trim().min(3).max(40),
  nota: z.number().int().min(0).max(10),
  comentario: z.string().trim().max(2000).optional(),
  canal: z.enum(['presencial', 'telefone', 'whatsapp', 'email', 'site']),
});
export const daPesquisaSchema = z.object({ area: z.enum(AREAS), descricao: z.string().trim().min(10).max(4000).optional() });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}
async function evento(db: Db, ctx: Ctx, caseId: string, kind: string, note?: string | null) {
  await db.query(`INSERT INTO ombudsman_events (tenant_id, case_id, kind, note, created_by) VALUES ($1,$2,$3,$4,$5)`, [ctx.tenantId, caseId, kind, note ?? null, ator(ctx)]);
}

const CASO_SQL = `
  SELECT c.*, p.name AS paciente, p.medical_record AS prontuario, a.protocol AS atendimento
    FROM ombudsman_cases c LEFT JOIN patients p ON p.id = c.patient_id LEFT JOIN appointments a ON a.id = c.appointment_id`;
function casoView(c: any, hoje: string, timezone: string) {
  const prazo = ymd(c.due_on)!;
  const pendente = c.status === 'aberta' || c.status === 'em_analise';
  return {
    id: c.id, protocolo: c.code, tipo: c.kind, canal: c.channel, anonimo: c.anonymous, nome: c.requester_name, contato: c.requester_contact,
    paciente: c.patient_id ? { nome: c.paciente, prontuario: c.prontuario } : null, atendimento: c.atendimento ?? null, area: c.area,
    descricao: c.description, prioridade: c.priority, situacao: c.status, prazo, responsavel: c.assigned_to,
    dias_restantes: pendente ? diasEntre(hoje, prazo) : null, vencida: pendente && prazo < hoje,
    resposta: c.response ? { texto: c.response, meio: c.response_channel, por: c.responded_by, em: c.responded_at,
                             // dia da resposta no fuso do hospital (em UTC, depois das 21h já é o dia seguinte e a resposta no último dia contaria fora do prazo)
                             no_prazo: new Date(c.responded_at).toLocaleDateString('sv-SE', { timeZone: timezone }) <= prazo } : null,
    encerramento: c.closed_at ? { por: c.closed_by, em: c.closed_at, satisfacao: c.satisfaction, resolvida: c.resolved } : null,
    reaberturas: c.reopen_count, registrada_por: c.created_by, registrada_em: c.created_at, origem_pesquisa: !!c.survey_id,
  };
}

async function referencias(db: Db, b: { prontuario?: string; atendimento?: string }) {
  let patientId: string | null = null, appointmentId: string | null = null;
  if (b.atendimento) {
    const { rows: [a] } = await db.query(`SELECT id, patient_id FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
    if (!a) throw notFound('Atendimento');
    appointmentId = a.id; patientId = a.patient_id;
  }
  if (b.prontuario) {
    const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE medical_record = upper($1)`, [b.prontuario]);
    if (!p) throw notFound('Paciente');
    if (patientId && patientId !== p.id) throw new AppError(422, 'ATENDIMENTO_DE_OUTRO_PACIENTE', 'O atendimento é de outro paciente');
    patientId = p.id;
  }
  return { patientId, appointmentId };
}

async function inserir(db: Db, ctx: Ctx, b: z.infer<typeof manifestacaoSchema> & { canal: string }, extra: { patientId: string | null; appointmentId: string | null; surveyId?: string }) {
  const prioridade = b.tipo === 'denuncia' ? 'alta' : b.prioridade;
  const codigo = await contador(db, ctx, 'OUV');
  const prazo = somaDiasUteis(hojeDe(ctx), PRAZO_DIAS_UTEIS[prioridade]);
  const { rows: [c] } = await db.query(
    `INSERT INTO ombudsman_cases (tenant_id, code, kind, channel, anonymous, requester_name, requester_contact, patient_id, appointment_id, survey_id,
                                  area, description, priority, due_on, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [ctx.tenantId, codigo, b.tipo, b.canal, b.anonimo, b.anonimo ? null : b.nome ?? null, b.anonimo ? null : b.contato ?? null,
     extra.patientId, extra.appointmentId, extra.surveyId ?? null, b.area, b.descricao, prioridade, prazo, ator(ctx)]);
  await evento(db, ctx, c.id, 'registro', null);
  await audit(db, ctx, { entity: 'ombudsman_case', entityId: c.id, action: 'registro', newStatus: 'aberta',
                         diff: { protocolo: codigo, tipo: b.tipo, canal: b.canal, area: b.area, prioridade, anonimo: b.anonimo } });
  return c.id as string;
}

export async function registrar(db: Db, ctx: Ctx, b: z.infer<typeof manifestacaoSchema>) {
  const id = await inserir(db, ctx, b, await referencias(db, b));
  return obter(db, ctx, id);
}

export async function obter(db: Db, ctx: Ctx, id: string) {
  const { rows: [c] } = await db.query(`${CASO_SQL} WHERE c.id = $1`, [id]);
  if (!c) throw notFound('Manifestação');
  const { rows: ev } = await db.query(`SELECT kind, note, created_by, created_at FROM ombudsman_events WHERE case_id = $1 ORDER BY created_at, id`, [id]);
  return { ...casoView(c, hojeDe(ctx), ctx.timezone), historico: ev.map((e: any) => ({ tipo: e.kind, nota: e.note, por: e.created_by, em: e.created_at })) };
}

async function caso(db: Db, id: string) {
  const { rows: [c] } = await db.query(`SELECT * FROM ombudsman_cases WHERE id = $1 FOR UPDATE`, [id]);
  if (!c) throw notFound('Manifestação');
  return c;
}
const exige = (c: any, ...sts: string[]) => {
  if (!sts.includes(c.status)) throw new AppError(409, 'SITUACAO_INVALIDA', `A manifestação ${c.code} está ${c.status.replace('_', ' ')}`);
};

export async function encaminhar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encaminharSchema>) {
  const c = await caso(db, id);
  exige(c, 'aberta', 'em_analise');
  await db.query(`UPDATE ombudsman_cases SET status = 'em_analise', assigned_to = $2, area = coalesce($3, area) WHERE id = $1`, [id, b.responsavel, b.area ?? null]);
  await evento(db, ctx, id, 'encaminhamento', `${b.area ? `Área: ${AREA_NOME[b.area]}. ` : ''}Responsável: ${b.responsavel}${b.observacao ? `. ${b.observacao}` : ''}`);
  await audit(db, ctx, { entity: 'ombudsman_case', entityId: id, action: 'encaminhamento', oldStatus: c.status, newStatus: 'em_analise', diff: b });
  return obter(db, ctx, id);
}

export async function parecer(db: Db, ctx: Ctx, id: string, b: z.infer<typeof parecerSchema>) {
  const c = await caso(db, id);
  exige(c, 'em_analise');
  await evento(db, ctx, id, 'parecer', b.texto);
  return obter(db, ctx, id);
}

export async function responder(db: Db, ctx: Ctx, id: string, b: z.infer<typeof respostaSchema>) {
  const c = await caso(db, id);
  if (c.status === 'aberta') throw new AppError(409, 'ENCAMINHE_ANTES', 'Encaminhe à área antes de responder');
  exige(c, 'em_analise');
  if (c.anonymous && b.meio !== 'sem_retorno') throw new AppError(422, 'ANONIMO_SEM_RETORNO', 'Manifestação anônima: a resposta fica registrada, sem retorno');
  if (!c.anonymous && c.requester_contact && b.meio === 'sem_retorno') throw new AppError(422, 'RETORNO_OBRIGATORIO', 'O manifestante deixou contato: informe o meio da resposta');
  const { rows: [p] } = await db.query(`SELECT count(*)::int AS n FROM ombudsman_events WHERE case_id = $1 AND kind = 'parecer'`, [id]);
  if (['reclamacao', 'denuncia'].includes(c.kind) && !p.n) throw new AppError(422, 'PARECER_OBRIGATORIO', 'Reclamação e denúncia precisam do parecer da área antes da resposta');
  await db.query(`UPDATE ombudsman_cases SET status = 'respondida', response = $2, response_channel = $3, responded_by = $4, responded_at = now() WHERE id = $1`,
    [id, b.resposta, b.meio, ator(ctx)]);
  await evento(db, ctx, id, 'resposta', `(${b.meio}) ${b.resposta}`);
  await audit(db, ctx, { entity: 'ombudsman_case', entityId: id, action: 'resposta', oldStatus: 'em_analise', newStatus: 'respondida', diff: { meio: b.meio } });
  return obter(db, ctx, id);
}

export async function encerrar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarSchema>) {
  const c = await caso(db, id);
  exige(c, 'respondida');
  await db.query(`UPDATE ombudsman_cases SET status = 'encerrada', closed_by = $2, closed_at = now(), satisfaction = $3, resolved = $4 WHERE id = $1`,
    [id, ator(ctx), b.satisfacao ?? null, b.resolvida ?? null]);
  await evento(db, ctx, id, 'encerramento', [b.satisfacao ? `Avaliação ${b.satisfacao}/5` : null, b.resolvida === undefined ? null : b.resolvida ? 'resolvida' : 'não resolvida'].filter(Boolean).join(' · ') || null);
  await audit(db, ctx, { entity: 'ombudsman_case', entityId: id, action: 'encerramento', oldStatus: 'respondida', newStatus: 'encerrada', diff: b });
  return obter(db, ctx, id);
}

export async function reabrir(db: Db, ctx: Ctx, id: string, b: z.infer<typeof reabrirSchema>) {
  const c = await caso(db, id);
  exige(c, 'encerrada');
  const hoje = hojeDe(ctx);
  const fechada = new Date(c.closed_at).toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  if (diasEntre(fechada, hoje) > REABERTURA_DIAS) throw new AppError(422, 'PRAZO_REABERTURA_VENCIDO', `Só reabre em até ${REABERTURA_DIAS} dias do encerramento: registre nova manifestação`);
  const prazo = somaDiasUteis(hoje, PRAZO_DIAS_UTEIS.alta);
  await db.query(`UPDATE ombudsman_cases SET status = 'em_analise', due_on = $2, reopen_count = reopen_count + 1, closed_by = NULL, closed_at = NULL,
                    satisfaction = NULL, resolved = NULL, response = NULL, response_channel = NULL, responded_by = NULL, responded_at = NULL WHERE id = $1`, [id, prazo]);
  await evento(db, ctx, id, 'reabertura', b.motivo);
  await audit(db, ctx, { entity: 'ombudsman_case', entityId: id, action: 'reabertura', oldStatus: 'encerrada', newStatus: 'em_analise', reason: b.motivo });
  return obter(db, ctx, id);
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const hoje = hojeDe(ctx);
  const sts = q.situacao === 'pendentes' ? ['aberta', 'em_analise'] : q.situacao === 'todas' ? ['aberta', 'em_analise', 'respondida', 'encerrada'] : [q.situacao];
  const { rows } = await db.query(
    `${CASO_SQL} WHERE c.status = ANY($1) AND ($2::text IS NULL OR c.kind = $2) AND ($3::boolean IS NOT TRUE OR (c.status IN ('aberta','em_analise') AND c.due_on < $4::date))
       AND ($5::text IS NULL OR c.code ILIKE '%' || $5 || '%' OR c.description ILIKE '%' || $5 || '%' OR c.requester_name ILIKE '%' || $5 || '%' OR p.name ILIKE '%' || $5 || '%')
     ORDER BY (c.status IN ('aberta','em_analise')) DESC, c.due_on, c.created_at LIMIT 300`,
    [sts, q.tipo ?? null, !!q.vencidas, hoje, q.busca || null]);
  return { manifestacoes: rows.map((r: any) => casoView(r, hoje, ctx.timezone)) };
}

const periodo = (ctx: Ctx, q: z.infer<typeof periodoSchema>) => {
  const hoje = hojeDe(ctx);
  const de = q.de ?? `${hoje.slice(0, 8)}01`, ate = q.ate ?? hoje;
  if (ate < de) throw new AppError(400, 'PERIODO_INVALIDO', 'O fim do período é antes do início');
  return { de, ate };
};

export async function painel(db: Db, ctx: Ctx, q: z.infer<typeof periodoSchema>) {
  const { de, ate } = periodo(ctx, q);
  const hoje = hojeDe(ctx), tz = ctx.timezone;
  const { rows: [pend] } = await db.query(
    `SELECT count(*)::int AS pendentes, count(*) FILTER (WHERE due_on < $1)::int AS vencidas,
            count(*) FILTER (WHERE status = 'respondida')::int AS aguardando_encerramento
       FROM ombudsman_cases WHERE status IN ('aberta','em_analise','respondida')`, [hoje]);
  const { rows: porTipo } = await db.query(
    `SELECT kind, count(*)::int AS n FROM ombudsman_cases WHERE (created_at AT TIME ZONE $3)::date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 2 DESC`, [de, ate, tz]);
  const { rows: porArea } = await db.query(
    `SELECT area, count(*)::int AS n, count(*) FILTER (WHERE kind IN ('reclamacao','denuncia'))::int AS reclamacoes, count(*) FILTER (WHERE kind = 'elogio')::int AS elogios
       FROM ombudsman_cases WHERE (created_at AT TIME ZONE $3)::date BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 3 DESC, 2 DESC`, [de, ate, tz]);
  const { rows: [resp] } = await db.query(
    `SELECT count(*)::int AS respondidas, count(*) FILTER (WHERE (responded_at AT TIME ZONE $3)::date <= due_on)::int AS no_prazo,
            round(avg(extract(epoch FROM responded_at - created_at) / 86400)::numeric, 1)::float AS dias_medios,
            round(avg(satisfaction)::numeric, 1)::float AS satisfacao_media,
            count(*) FILTER (WHERE resolved)::int AS resolvidas, count(*) FILTER (WHERE resolved IS NOT NULL)::int AS avaliadas
       FROM ombudsman_cases WHERE responded_at IS NOT NULL AND (responded_at AT TIME ZONE $3)::date BETWEEN $1 AND $2`, [de, ate, tz]);
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
  return {
    periodo: { de, ate },
    pendentes: pend.pendentes - pend.aguardando_encerramento, vencidas: pend.vencidas, aguardando_encerramento: pend.aguardando_encerramento,
    por_tipo: porTipo.map((r: any) => ({ tipo: r.kind, quantidade: r.n })),
    por_area: porArea.map((r: any) => ({ area: r.area, quantidade: r.n, reclamacoes: r.reclamacoes, elogios: r.elogios })),
    respostas: { quantidade: resp.respondidas, no_prazo_pct: pct(resp.no_prazo, resp.respondidas), dias_medios: resp.dias_medios,
                 satisfacao_media: resp.satisfacao_media, resolvidas_pct: pct(resp.resolvidas, resp.avaliadas) },
    nps: await nps(db, ctx, { de, ate }),
  };
}

// ---------------------------------------------------------------- pesquisa de satisfação

export async function registrarPesquisa(db: Db, ctx: Ctx, b: z.infer<typeof pesquisaSchema>) {
  const { rows: [a] } = await db.query(`SELECT id, patient_id, status::text AS status, protocol FROM appointments WHERE protocol = upper($1)`, [b.atendimento]);
  if (!a) throw notFound('Atendimento');
  if (a.status !== 'realizado') throw new AppError(422, 'ATENDIMENTO_NAO_REALIZADO', 'A pesquisa é sobre atendimento realizado');
  const { rows: [ja] } = await db.query(`SELECT 1 FROM satisfaction_surveys WHERE appointment_id = $1`, [a.id]);
  if (ja) throw new AppError(409, 'PESQUISA_JA_RESPONDIDA', 'Este atendimento já tem pesquisa respondida');
  const { rows: [s] } = await db.query(
    `INSERT INTO satisfaction_surveys (tenant_id, appointment_id, patient_id, score, comment, channel, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ctx.tenantId, a.id, a.patient_id, b.nota, b.comentario || null, b.canal, ator(ctx)]);
  await audit(db, ctx, { entity: 'satisfaction_survey', entityId: s.id, action: 'registro', diff: { atendimento: a.protocol, nota: b.nota, canal: b.canal } });
  return { id: s.id, atendimento: a.protocol, nota: b.nota, classificacao: b.nota >= 9 ? 'promotor' : b.nota >= 7 ? 'neutro' : 'detrator' };
}

export async function manifestacaoDaPesquisa(db: Db, ctx: Ctx, surveyId: string, b: z.infer<typeof daPesquisaSchema>) {
  const { rows: [s] } = await db.query(
    `SELECT s.*, p.name, p.phone_whatsapp, p.email FROM satisfaction_surveys s JOIN patients p ON p.id = s.patient_id WHERE s.id = $1`, [surveyId]);
  if (!s) throw notFound('Pesquisa');
  if (s.score > 6) throw new AppError(422, 'NAO_E_DETRATOR', 'Só a nota de 0 a 6 abre reclamação a partir da pesquisa');
  const { rows: [ja] } = await db.query(`SELECT code FROM ombudsman_cases WHERE survey_id = $1`, [surveyId]);
  if (ja) throw new AppError(409, 'MANIFESTACAO_JA_ABERTA', `Esta pesquisa já virou a manifestação ${ja.code}`);
  const descricao = b.descricao ?? `Pesquisa de satisfação com nota ${s.score}/10.${s.comment ? ` Comentário: ${s.comment}` : ''}`;
  const id = await inserir(db, ctx, { tipo: 'reclamacao', canal: 'pesquisa', anonimo: false, nome: s.name, contato: s.phone_whatsapp ?? s.email ?? undefined,
                                      area: b.area, descricao, prioridade: 'normal' } as any,
                           { patientId: s.patient_id, appointmentId: s.appointment_id, surveyId });
  return obter(db, ctx, id);
}

export async function nps(db: Db, ctx: Ctx, q: z.infer<typeof periodoSchema>) {
  const { de, ate } = periodo(ctx, q);
  const tz = ctx.timezone;
  const { rows } = await db.query(
    `SELECT s.id, s.score, s.comment, s.channel, s.created_at, a.type::text AS tipo, a.protocol, p.name AS paciente, pr.name AS procedimento,
            (SELECT code FROM ombudsman_cases c WHERE c.survey_id = s.id) AS manifestacao
       FROM satisfaction_surveys s JOIN appointments a ON a.id = s.appointment_id JOIN patients p ON p.id = s.patient_id
       JOIN procedures pr ON pr.id = a.procedure_id
      WHERE (s.created_at AT TIME ZONE $3)::date BETWEEN $1 AND $2 ORDER BY s.created_at DESC`, [de, ate, tz]);
  const calc = (rs: any[]) => {
    const n = rs.length, prom = rs.filter((r) => r.score >= 9).length, det = rs.filter((r) => r.score <= 6).length;
    return { respostas: n, promotores: prom, neutros: n - prom - det, detratores: det, nps: n ? Math.round(((prom - det) / n) * 100) : null,
             media: n ? Math.round((rs.reduce((s, r) => s + r.score, 0) / n) * 10) / 10 : null };
  };
  const tipos = [...new Set(rows.map((r: any) => r.tipo))].sort();
  return {
    periodo: { de, ate }, ...calc(rows),
    por_tipo: tipos.map((t) => ({ tipo: t, ...calc(rows.filter((r: any) => r.tipo === t)) })),
    lista_detratores: rows.filter((r: any) => r.score <= 6).map((r: any) => ({ id: r.id, nota: r.score, comentario: r.comment, atendimento: r.protocol, paciente: r.paciente,
                                                                         procedimento: r.procedimento, em: r.created_at, manifestacao: r.manifestacao })),
    comentarios: rows.filter((r: any) => r.comment).slice(0, 30).map((r: any) => ({ nota: r.score, comentario: r.comment, procedimento: r.procedimento, em: r.created_at })),
  };
}
