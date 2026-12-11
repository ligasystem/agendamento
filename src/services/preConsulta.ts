/**
 * Questionário pré-consulta (ADR-100).
 *  - O paciente responde pelo portal antes do agendamento (até 30 dias antes e até o horário marcado), e pode corrigir
 *    enquanto a equipe não revisar. A recepção pode responder por ele no dia (paciente sem portal).
 *  - Respostas: motivo, medicamentos em uso, alergias (sim/não/não sei, com a substância e a reação), doenças, outras
 *    doenças, cirurgias, gestação, tabaco, álcool, se traz exames e observações.
 *  - Conferência com o prontuário: a alergia informada que não está no prontuário (ou "não sei") vira alerta.
 *  - Revisar (recepção, farmácia ou admin) leva as alergias escolhidas para o prontuário, com categoria e gravidade
 *    definidas pela equipe, ou registra "nega alergias". Revisado não muda (gatilho).
 *  - Dado de saúde (LGPD, dado sensível): fica no banco com RLS e auditoria; não sai em evento nem na TV.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { alergiasAtivas, negarAlergias, normaliza, registrarAlergia } from './prontuario.js';
import { diaIso } from './atestados.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
/** O portal abre o questionário a partir de 30 dias antes do agendamento. */
export const JANELA_DIAS = 30;
const ATIVOS = ['agendado', 'confirmado'];

export const DOENCAS = {
  hipertensao: 'Pressão alta', diabetes: 'Diabetes', cardiopatia: 'Doença do coração', asma_dpoc: 'Asma, bronquite ou DPOC',
  renal: 'Doença nos rins', hepatica: 'Doença no fígado', avc: 'AVC (derrame)', cancer: 'Câncer (atual ou anterior)',
  tireoide: 'Doença da tireoide', hiv: 'HIV', depressao_ansiedade: 'Depressão ou ansiedade', coagulacao: 'Problema de coagulação ou uso de anticoagulante',
} as const;
export const ROTULO = {
  alergias: { sim: 'Sim', nao: 'Não', nao_sei: 'Não sei' }, gestante: { sim: 'Sim', nao: 'Não', nao_se_aplica: 'Não se aplica' },
  fuma: { nunca: 'Nunca fumou', ex: 'Ex-fumante', sim: 'Fuma' }, alcool: { nao: 'Não bebe', social: 'Socialmente', frequente: 'Com frequência' },
} as const;

const linha = (max: number) => z.string().trim().min(2).max(max);
export const respostasSchema = z.object({
  queixa: z.string().trim().min(3).max(1000),
  medicamentos: z.array(linha(150)).max(20).default([]),
  alergias: z.enum(['sim', 'nao', 'nao_sei']),
  alergias_itens: z.array(z.object({ substancia: linha(120), reacao: z.string().trim().max(200).optional() }).strict()).max(10).default([]),
  doencas: z.array(z.enum(Object.keys(DOENCAS) as [keyof typeof DOENCAS])).max(20).default([]),
  outras_doencas: z.string().trim().max(300).optional(),
  cirurgias: z.string().trim().max(500).optional(),
  gestante: z.enum(['sim', 'nao', 'nao_se_aplica']).optional(),
  fuma: z.enum(['nunca', 'ex', 'sim']).optional(),
  alcool: z.enum(['nao', 'social', 'frequente']).optional(),
  traz_exames: z.boolean().default(false),
  observacoes: z.string().trim().max(1000).optional(),
}).strict()
  .refine((r) => r.alergias !== 'sim' || r.alergias_itens.length > 0, { message: 'Informe ao menos uma alergia (substância)', path: ['alergias_itens'] })
  .refine((r) => r.alergias === 'sim' || r.alergias_itens.length === 0, { message: 'Só informe alergias se respondeu "sim"', path: ['alergias_itens'] });
export type Respostas = z.infer<typeof respostasSchema>;

export const revisarSchema = z.object({
  nota: z.string().trim().max(1000).optional(),
  alergias: z.array(z.object({
    indice: z.number().int().min(0).max(9),
    categoria: z.enum(['medicamento', 'alimento', 'latex', 'contraste', 'outro']),
    gravidade: z.enum(['leve', 'moderada', 'grave', 'anafilaxia']),
  }).strict()).max(10).default([]),
  nega_alergias: z.boolean().default(false),
}).strict();
export const listaSchema = z.object({
  data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  situacao: z.enum(['pendente', 'respondido', 'revisado', 'alerta']).optional(),
});

// ---------------------------------------------------------------- conferência com o prontuário
const conferir = (r: Respostas | null, ativas: { substancia: string; gravidade: string }[], nega: boolean | null) => {
  const tem = (s: string) => ativas.some((a) => normaliza(a.substancia) === normaliza(s));
  const novas = r ? r.alergias_itens.map((a, indice) => ({ ...a, indice })).filter((a) => !tem(a.substancia)) : [];
  const motivos: string[] = [];
  if (novas.length) motivos.push(`Alergia informada fora do prontuário: ${novas.map((a) => a.substancia).join(', ')}`);
  if (r?.alergias === 'nao_sei') motivos.push('O paciente não sabe se tem alergia');
  if (r?.alergias === 'nao' && ativas.length) motivos.push(`O paciente diz não ter alergia, mas o prontuário tem ${ativas.map((a) => a.substancia).join(', ')}`);
  return { alergias_prontuario: ativas, nega_alergias_prontuario: nega, alergias_novas: novas, alertas: motivos };
};

const SQL_AG = `SELECT a.id, a.protocol, a.status, a.start_at, a.patient_id, a.type, pr.name AS procedimento, pf.name AS profissional,
                       p.name AS paciente, p.medical_record, p.no_known_allergies, f.id AS form_id, f.answers, f.status AS form_status,
                       f.answered_via, f.answered_by, f.answered_at, f.edits, f.reviewed_by, f.reviewed_at, f.review_note
                  FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
                  LEFT JOIN professionals pf ON pf.id = a.professional_id LEFT JOIN pre_visit_forms f ON f.appointment_id = a.id`;
const view = (a: any, ativas: any[]) => ({
  agendamento: { id: a.id as string, protocolo: a.protocol as string, inicio: a.start_at as Date, situacao: a.status as string,
                 procedimento: a.procedimento as string, profissional: a.profissional as string | null },
  paciente: { nome: a.paciente as string, prontuario: a.medical_record as string },
  situacao: (a.form_status ?? 'pendente') as 'pendente' | 'respondido' | 'revisado',
  respostas: (a.answers ?? null) as Respostas | null,
  respondido: a.form_id ? { via: a.answered_via as string, por: a.answered_by as string, em: a.answered_at as Date, edicoes: a.edits as number } : null,
  revisao: a.reviewed_at ? { por: a.reviewed_by as string, em: a.reviewed_at as Date, nota: a.review_note as string | null } : null,
  conferencia: conferir(a.answers ?? null, ativas, a.no_known_allergies),
});
export type PreConsulta = ReturnType<typeof view>;

export async function ver(db: Db, appointmentId: string) {
  const { rows: [a] } = await db.query(`${SQL_AG} WHERE a.id = $1`, [appointmentId]);
  if (!a) throw notFound('Agendamento');
  return view(a, (await alergiasAtivas(db, [a.patient_id])).get(a.patient_id) ?? []);
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const dia = q.data ?? diaIso(new Date(), ctx.timezone);
  const { rows } = await db.query(
    `${SQL_AG} WHERE (a.start_at AT TIME ZONE $2)::date = $1::date AND a.status IN ('agendado','confirmado','em_atendimento','realizado')
      ORDER BY a.start_at LIMIT 500`, [dia, ctx.timezone]);
  const al = await alergiasAtivas(db, [...new Set(rows.map((r: any) => r.patient_id as string))]);
  const todos = rows.map((r: any) => view(r, al.get(r.patient_id) ?? []));
  const sel = todos.filter((x) => !q.situacao || (q.situacao === 'alerta' ? x.situacao === 'respondido' && x.conferencia.alertas.length > 0 : x.situacao === q.situacao));
  return {
    dia, questionarios: sel,
    contagem: { pendente: todos.filter((x) => x.situacao === 'pendente').length, respondido: todos.filter((x) => x.situacao === 'respondido').length,
                revisado: todos.filter((x) => x.situacao === 'revisado').length,
                alerta: todos.filter((x) => x.situacao === 'respondido' && x.conferencia.alertas.length > 0).length },
  };
}

// ---------------------------------------------------------------- responder
async function gravar(db: Db, ctx: Ctx, a: any, r: Respostas, via: 'portal' | 'recepcao', quem: string) {
  const { rows: [f] } = await db.query(`SELECT id, status FROM pre_visit_forms WHERE appointment_id = $1 FOR UPDATE`, [a.id]);
  if (f?.status === 'revisado') throw new AppError(409, 'JA_REVISADO', 'A equipe já revisou o questionário: correções, só com a recepção');
  if (f) await db.query(`UPDATE pre_visit_forms SET answers = $2, answered_via = $3, answered_by = $4, answered_at = now(), edits = edits + 1 WHERE id = $1`,
                        [f.id, JSON.stringify(r), via, quem]);
  else await db.query(
    `INSERT INTO pre_visit_forms (tenant_id, appointment_id, patient_id, answers, answered_via, answered_by) VALUES ($1,$2,$3,$4,$5,$6)`,
    [ctx.tenantId, a.id, a.patient_id, JSON.stringify(r), via, quem]);
  await audit(db, ctx, { entity: 'pre_visit_form', entityId: a.id, action: f ? 'correcao' : 'resposta', newStatus: 'respondido',
    diff: { via, alergias: r.alergias, itens_alergia: r.alergias_itens.length, medicamentos: r.medicamentos.length } });
  return ver(db, a.id);
}

/** Pelo portal: agendamento do próprio paciente, ainda por vir e nos próximos 30 dias. */
export function podeResponderPeloPortal(a: { status: string; start_at: Date | string }) {
  const ini = new Date(a.start_at).getTime(), agora = Date.now();
  return ATIVOS.includes(a.status) && ini > agora && ini - agora <= JANELA_DIAS * 86_400_000;
}
export async function responderPeloPortal(db: Db, ctx: Ctx, patientId: string, nome: string, appointmentId: string, r: Respostas) {
  const { rows: [a] } = await db.query(`SELECT id, status, start_at, patient_id FROM appointments WHERE id = $1 AND patient_id = $2`, [appointmentId, patientId]);
  if (!a) throw notFound('Agendamento');
  if (!podeResponderPeloPortal(a)) throw new AppError(422, 'FORA_DA_JANELA', `O questionário se responde nos ${JANELA_DIAS} dias antes do agendamento, até o horário marcado`);
  return gravar(db, ctx, a, r, 'portal', `${nome} (paciente)`);
}
/** Pela recepção, por um paciente sem portal: agendamento ativo de hoje em diante. */
export async function responderPelaRecepcao(db: Db, ctx: Ctx, appointmentId: string, r: Respostas) {
  const { rows: [a] } = await db.query(`SELECT id, status, start_at, patient_id FROM appointments WHERE id = $1`, [appointmentId]);
  if (!a) throw notFound('Agendamento');
  if (!ATIVOS.includes(a.status) || diaIso(a.start_at, ctx.timezone) < diaIso(new Date(), ctx.timezone))
    throw new AppError(422, 'AGENDAMENTO_INATIVO', 'O questionário é de um agendamento ativo, de hoje em diante');
  return gravar(db, ctx, a, r, 'recepcao', ator(ctx));
}

// ---------------------------------------------------------------- revisar
export async function revisar(db: Db, ctx: Ctx, appointmentId: string, b: z.infer<typeof revisarSchema>) {
  const { rows: [f] } = await db.query(`SELECT f.*, p.medical_record FROM pre_visit_forms f JOIN patients p ON p.id = f.patient_id
                                         WHERE f.appointment_id = $1 FOR UPDATE OF f`, [appointmentId]);
  if (!f) throw new AppError(409, 'NAO_RESPONDIDO', 'O paciente ainda não respondeu o questionário');
  if (f.status === 'revisado') throw new AppError(409, 'JA_REVISADO', 'O questionário já foi revisado');
  const r = f.answers as Respostas;
  if (b.nega_alergias && (r.alergias !== 'nao' || b.alergias.length))
    throw new AppError(422, 'NEGA_ALERGIAS_INVALIDO', 'Só registre "nega alergias" quando o paciente respondeu que não tem alergia');
  const levadas: string[] = [], ja: string[] = [];
  for (const sel of b.alergias) {
    const item = r.alergias_itens[sel.indice];
    if (!item) throw new AppError(422, 'ALERGIA_INEXISTENTE', `Não há alergia na posição ${sel.indice + 1} do questionário`);
    try {
      await db.query('SAVEPOINT pre_alergia');
      await registrarAlergia(db, ctx, { prontuario: f.medical_record, substancia: item.substancia, categoria: sel.categoria, gravidade: sel.gravidade,
        reacao: item.reacao && item.reacao.length >= 3 ? item.reacao : 'Informada pelo paciente no questionário pré-consulta' });
      await db.query('RELEASE SAVEPOINT pre_alergia');
      levadas.push(item.substancia);
    } catch (e) {
      await db.query('ROLLBACK TO SAVEPOINT pre_alergia');
      if (e instanceof AppError && e.code === 'ALERGIA_JA_REGISTRADA') ja.push(item.substancia); else throw e;
    }
  }
  if (b.nega_alergias) await negarAlergias(db, ctx, { prontuario: f.medical_record });
  await db.query(`UPDATE pre_visit_forms SET status = 'revisado', reviewed_by = $2, reviewed_at = now(), review_note = $3 WHERE id = $1`,
                 [f.id, ator(ctx), b.nota ?? null]);
  await audit(db, ctx, { entity: 'pre_visit_form', entityId: appointmentId, action: 'revisao', oldStatus: 'respondido', newStatus: 'revisado',
    diff: { alergias_no_prontuario: levadas, ja_registradas: ja, nega_alergias: b.nega_alergias } });
  return { ...(await ver(db, appointmentId)), alergias_registradas: levadas, alergias_ja_registradas: ja };
}

// ---------------------------------------------------------------- portal
/** Situação do questionário por agendamento (painel do portal). */
export async function situacoes(db: Db, ids: string[]) {
  const m = new Map<string, string>();
  if (!ids.length) return m;
  const { rows } = await db.query(`SELECT appointment_id, status FROM pre_visit_forms WHERE appointment_id = ANY($1::uuid[])`, [ids]);
  for (const r of rows) m.set(r.appointment_id, r.status);
  return m;
}

/** Formulário do portal (sem script) → respostas. Medicamentos e alergias: um por linha ("substância - reação"). */
export function doFormulario(f: Record<string, unknown>): Respostas {
  const txt = (k: string) => (typeof f[k] === 'string' ? (f[k] as string).trim() : '');
  const linhas = (k: string) => txt(k).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const lista = (k: string) => (Array.isArray(f[k]) ? (f[k] as string[]) : typeof f[k] === 'string' && f[k] ? [f[k] as string] : []);
  const opc = (k: string) => txt(k) || undefined;
  const alergias = txt('alergias');
  return respostasSchema.parse({
    queixa: txt('queixa'),
    medicamentos: linhas('medicamentos'),
    alergias,
    alergias_itens: alergias === 'sim' ? linhas('alergias_itens').map((l) => {
      const [s, ...resto] = l.split(/\s+-\s+|:|;/);
      return { substancia: s.trim(), reacao: resto.join(' ').trim() || undefined };
    }) : [],
    doencas: lista('doencas'),
    outras_doencas: opc('outras_doencas'), cirurgias: opc('cirurgias'),
    gestante: opc('gestante'), fuma: opc('fuma'), alcool: opc('alcool'),
    traz_exames: txt('traz_exames') === 'sim',
    observacoes: opc('observacoes'),
  });
}
