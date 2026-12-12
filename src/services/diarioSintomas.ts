/**
 * Diário de sintomas (ADR-105): nos dias depois da quimioterapia, o paciente registra pelo portal (ou a equipe, por
 * telefone) os sintomas, em 4 graus (nenhum, leve, moderado, grave), e a temperatura. Regras fixas no servidor marcam
 * o sinal de alarme:
 *  - urgente (ligar em até 1 h): febre ≥ 37,8 °C até 21 dias depois da quimio (suspeita de neutropenia febril); falta
 *    de ar grave; sangramento moderado ou grave; vômito ou diarreia graves;
 *  - moderado (ligar em até 24 h): febre sem quimio recente; qualquer outro sintoma grave; vômito ou diarreia
 *    moderados; sangramento leve.
 * O alarme abre um alerta para a equipe, que liga e registra a conduta (uma vez). O relato não muda depois de gravado.
 * O paciente vê os seus relatos e se a equipe já registrou o contato; o aviso de urgência sempre manda procurar o
 * pronto atendimento se piorar.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { diaIso } from './atestados.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
export const SINTOMAS = {
  nausea: 'Enjoo (náusea)', vomito: 'Vômito', diarreia: 'Diarreia', constipacao: 'Intestino preso', mucosite: 'Feridas na boca',
  dor: 'Dor', fadiga: 'Cansaço', falta_de_ar: 'Falta de ar', sangramento: 'Sangramento', apetite: 'Falta de apetite',
} as const;
export type Sintoma = keyof typeof SINTOMAS;
export const GRAUS = ['nenhum', 'leve', 'moderado', 'grave'] as const;
export const DESFECHOS = {
  orientado: 'Orientado por telefone', consulta_antecipada: 'Consulta antecipada', pronto_atendimento: 'Encaminhado ao pronto atendimento',
  internacao: 'Internação', sem_contato: 'Sem contato após tentativas',
} as const;
/** Janela da febre após a quimio (neutropenia febril), prazos de contato e limite de relatos pelo portal. */
export const REGRAS = { DIAS_APOS_QUIMIO: 21, FEBRE: 37.8, PRAZO_URGENTE_MIN: 60, PRAZO_MODERADO_MIN: 24 * 60, POR_DIA_PORTAL: 6, PORTAL_DIAS: 60 } as const;

const chaves = Object.keys(SINTOMAS) as [Sintoma, ...Sintoma[]];
export const relatoSchema = z.object({
  itens: z.array(z.object({ sintoma: z.enum(chaves), grau: z.number().int().min(0).max(3) }).strict()).min(1).max(chaves.length)
    .refine((xs) => new Set(xs.map((x) => x.sintoma)).size === xs.length, 'sintoma repetido'),
  temperatura: z.number().min(34).max(43).optional(),
  observacao: z.string().trim().min(2).max(1000).optional(),
}).strict();
export const relatoEquipeSchema = relatoSchema.extend({ prontuario: z.string().trim().min(1).max(40) }).strict();
export const listaSchema = z.object({
  situacao: z.enum(['abertos', 'tratados', 'todos']).default('abertos'),
  busca: z.string().trim().max(40).optional(),
});
export const contatoSchema = z.object({
  desfecho: z.enum(Object.keys(DESFECHOS) as [keyof typeof DESFECHOS, ...(keyof typeof DESFECHOS)[]]),
  nota: z.string().trim().min(3).max(1000),
}).strict();

type Item = { sintoma: Sintoma; grau: number };

/** As regras do alarme: a gravidade e os motivos, em palavras da equipe. */
export function classificar(itens: Item[], temperatura: number | null, diasAposQuimio: number | null) {
  const urg: string[] = [], mod: string[] = [];
  const g = (s: Sintoma) => itens.find((i) => i.sintoma === s)?.grau ?? 0;
  const t = temperatura !== null ? temperatura.toFixed(1).replace('.', ',') : '';
  if (temperatura !== null && temperatura >= REGRAS.FEBRE) {
    if (diasAposQuimio !== null) urg.push(`Febre de ${t} °C ${diasAposQuimio} dia(s) após a quimioterapia: suspeita de neutropenia febril`);
    else mod.push(`Febre de ${t} °C`);
  }
  if (g('falta_de_ar') === 3) urg.push('Falta de ar grave');
  if (g('sangramento') >= 2) urg.push(`Sangramento ${GRAUS[g('sangramento')]}`);
  else if (g('sangramento') === 1) mod.push('Sangramento leve');
  for (const s of ['vomito', 'diarreia'] as const) {
    if (g(s) === 3) urg.push(`${SINTOMAS[s]} grave`);
    else if (g(s) === 2) mod.push(`${SINTOMAS[s]} moderado(a)`);
  }
  for (const i of itens) if (i.grau === 3 && !['falta_de_ar', 'sangramento', 'vomito', 'diarreia'].includes(i.sintoma)) mod.push(`${SINTOMAS[i.sintoma]} grave`);
  const severidade = urg.length ? 'urgente' : mod.length ? 'moderado' : 'sem_alarme';
  return { severidade: severidade as 'urgente' | 'moderado' | 'sem_alarme', motivos: [...urg, ...mod] };
}

// ---------------------------------------------------------------- consultar

const SQL = `SELECT r.*, p.name AS paciente, p.medical_record, p.phone_whatsapp AS telefone, q.protocol AS quimio_protocolo, q.start_at AS quimio_inicio
               FROM symptom_reports r JOIN patients p ON p.id = r.patient_id LEFT JOIN appointments q ON q.id = r.chemo_appointment_id`;
const view = (r: any) => {
  const aberto = r.severity !== 'sem_alarme' && !r.handled_at;
  return {
    id: r.id as string, canal: r.channel as 'portal' | 'equipe',
    paciente: { id: r.patient_id as string, nome: r.paciente as string, prontuario: r.medical_record as string, telefone: r.telefone as string | null },
    itens: (r.items as Item[]).map((i) => ({ ...i, nome: SINTOMAS[i.sintoma], grau_nome: GRAUS[i.grau] })),
    temperatura: r.temperature === null ? null : Number(r.temperature), observacao: r.notes as string | null,
    quimio: r.chemo_appointment_id ? { protocolo: r.quimio_protocolo as string, data: r.quimio_inicio as Date, dias_depois: r.days_after_chemo as number } : null,
    severidade: r.severity as 'urgente' | 'moderado' | 'sem_alarme', motivos: r.alarm_reasons as string[],
    alerta: r.severity === 'sem_alarme' ? null : {
      situacao: (aberto ? (new Date(r.due_at) < new Date() ? 'atrasado' : 'aberto') : 'tratado') as 'aberto' | 'atrasado' | 'tratado',
      prazo: r.due_at as Date,
      contato: r.handled_at ? { em: r.handled_at as Date, por: r.handled_by as string, desfecho: r.outcome as keyof typeof DESFECHOS, nota: r.outcome_notes as string } : null,
    },
    relatado_por: r.reported_by as string, relatado_em: r.reported_at as Date,
  };
};
export type Relato = ReturnType<typeof view>;

export async function ver(db: Db, id: string) {
  const { rows: [r] } = await db.query(`${SQL} WHERE r.id = $1`, [id]);
  if (!r) throw notFound('Relato de sintomas');
  return view(r);
}

/** Fila da equipe: os alertas abertos (urgentes e atrasados primeiro), os tratados ou todos os relatos. */
export async function listar(db: Db, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(
    `${SQL} WHERE ($1::text IS NULL OR upper(p.medical_record) = upper($1))
        AND CASE $2::text WHEN 'abertos' THEN r.severity <> 'sem_alarme' AND r.handled_at IS NULL
                          WHEN 'tratados' THEN r.handled_at IS NOT NULL ELSE true END
      ORDER BY CASE WHEN r.severity <> 'sem_alarme' AND r.handled_at IS NULL THEN 0 ELSE 1 END,
               CASE r.severity WHEN 'urgente' THEN 0 WHEN 'moderado' THEN 1 ELSE 2 END, r.due_at, r.reported_at DESC LIMIT 200`,
    [q.busca || null, q.situacao]);
  const { rows: [c] } = await db.query(
    `SELECT count(*) FILTER (WHERE severity <> 'sem_alarme' AND handled_at IS NULL)::int AS abertos,
            count(*) FILTER (WHERE severity = 'urgente' AND handled_at IS NULL)::int AS urgentes,
            count(*) FILTER (WHERE severity <> 'sem_alarme' AND handled_at IS NULL AND due_at < now())::int AS atrasados,
            count(*) FILTER (WHERE reported_at > now() - interval '24 hours')::int AS relatos_24h
       FROM symptom_reports`);
  return { relatos: rows.map(view), contagem: c as { abertos: number; urgentes: number; atrasados: number; relatos_24h: number } };
}

// ---------------------------------------------------------------- registrar e tratar

/** A última quimio realizada até 21 dias antes (agendamento do tipo medicação). */
async function ultimaQuimio(db: Db, ctx: { timezone: string }, patientId: string) {
  const { rows: [q] } = await db.query(
    `SELECT id, start_at FROM appointments WHERE patient_id = $1 AND type = 'medicacao' AND status = 'realizado'
        AND start_at <= now() AND start_at > now() - make_interval(days => $2 + 1) ORDER BY start_at DESC LIMIT 1`, [patientId, REGRAS.DIAS_APOS_QUIMIO]);
  if (!q) return null;
  const dias = Math.round((Date.parse(`${diaIso(new Date(), ctx.timezone)}T12:00:00Z`) - Date.parse(`${diaIso(q.start_at, ctx.timezone)}T12:00:00Z`)) / 86_400_000);
  return dias <= REGRAS.DIAS_APOS_QUIMIO ? { id: q.id as string, dias } : null;
}

async function gravar(db: Db, ctx: Ctx, patientId: string, b: z.infer<typeof relatoSchema>, canal: 'portal' | 'equipe') {
  if (canal === 'portal') {
    const { rows: [n] } = await db.query(`SELECT count(*)::int AS n FROM symptom_reports WHERE patient_id = $1 AND channel = 'portal' AND reported_at > now() - interval '24 hours'`, [patientId]);
    if (n.n >= REGRAS.POR_DIA_PORTAL) throw new AppError(422, 'LIMITE_DE_RELATOS', 'Muitos relatos em 24 horas: se piorou, ligue para o hospital ou vá ao pronto atendimento');
  }
  const qt = await ultimaQuimio(db, ctx, patientId);
  const c = classificar(b.itens, b.temperatura ?? null, qt?.dias ?? null);
  const prazo = c.severidade === 'urgente' ? REGRAS.PRAZO_URGENTE_MIN : c.severidade === 'moderado' ? REGRAS.PRAZO_MODERADO_MIN : null;
  const { rows: [r] } = await db.query(
    `INSERT INTO symptom_reports (tenant_id, patient_id, channel, items, temperature, notes, chemo_appointment_id, days_after_chemo, severity, alarm_reasons, due_at, reported_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $11::int IS NULL THEN NULL ELSE now() + make_interval(mins => $11::int) END, $12) RETURNING id`,
    [ctx.tenantId, patientId, canal, JSON.stringify(b.itens), b.temperatura ?? null, b.observacao ?? null, qt?.id ?? null, qt?.dias ?? null,
     c.severidade, c.motivos, prazo, canal === 'portal' ? `${ctx.actorName} (portal do paciente)` : ator(ctx)]);
  await audit(db, ctx, { entity: 'symptom_report', entityId: r.id, action: 'relato', newStatus: c.severidade,
    diff: { canal, alarme: c.severidade, motivos: c.motivos.length, dias_apos_quimio: qt?.dias ?? null } });
  return ver(db, r.id);
}

export const relatarPeloPortal = (db: Db, ctx: Ctx, patientId: string, b: z.infer<typeof relatoSchema>) => gravar(db, ctx, patientId, b, 'portal');

export async function relatarPelaEquipe(db: Db, ctx: Ctx, b: z.infer<typeof relatoEquipeSchema>) {
  const { prontuario, ...relato } = b;
  const { rows: [p] } = await db.query(`SELECT id FROM patients WHERE upper(medical_record) = upper($1)`, [prontuario]);
  if (!p) throw notFound('Paciente');
  return gravar(db, ctx, p.id, relato, 'equipe');
}

export async function registrarContato(db: Db, ctx: Ctx, id: string, b: z.infer<typeof contatoSchema>) {
  const { rows: [r] } = await db.query(`SELECT severity, handled_at FROM symptom_reports WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Relato de sintomas');
  if (r.severity === 'sem_alarme') throw new AppError(422, 'SEM_ALERTA', 'Este relato não tem sinal de alarme');
  if (r.handled_at) throw new AppError(409, 'JA_TRATADO', 'O contato deste alerta já foi registrado');
  await db.query(`UPDATE symptom_reports SET handled_at = now(), handled_by = $2, outcome = $3, outcome_notes = $4 WHERE id = $1`, [id, ator(ctx), b.desfecho, b.nota]);
  await audit(db, ctx, { entity: 'symptom_report', entityId: id, action: 'contato', oldStatus: 'aberto', newStatus: b.desfecho });
  return ver(db, id);
}

// ---------------------------------------------------------------- portal

/** O portal oferece o diário a quem fez quimio nos últimos 60 dias ou tem uma marcada. */
export async function podeRelatar(db: Db, patientId: string) {
  const { rows: [r] } = await db.query(
    `SELECT EXISTS (SELECT 1 FROM appointments WHERE patient_id = $1 AND type = 'medicacao'
        AND ((status = 'realizado' AND start_at > now() - make_interval(days => $2)) OR (status IN ('agendado','confirmado') AND start_at > now()))) AS ok`,
    [patientId, REGRAS.PORTAL_DIAS]);
  return r.ok as boolean;
}
export async function doPaciente(db: Db, patientId: string) {
  const { rows } = await db.query(`${SQL} WHERE r.patient_id = $1 AND r.reported_at > now() - make_interval(days => $2) ORDER BY r.reported_at DESC LIMIT 10`,
    [patientId, REGRAS.PORTAL_DIAS]);
  return rows.map(view);
}
