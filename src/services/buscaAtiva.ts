/**
 * Busca ativa de faltosos (ADR-106): a falta (agendamento "faltou") vira uma fila de trabalho da recepção.
 *  - Grupo e prioridade: quimioterapia (agendamento de medicação), radioterapia (procedimento da modalidade
 *    radioterapia) e primeira consulta são prioridade alta (interromper ou não começar o tratamento é o maior risco),
 *    com o primeiro contato em até 1 dia depois da falta; os demais, em até 3 dias.
 *  - Tentativas de contato (telefone, WhatsApp, presencial; sem resposta, recado ou contato feito) e o desfecho
 *    (desistiu, trata em outro serviço, internado, óbito ou sem contato depois de 3 tentativas) ficam num registro que só
 *    recebe linhas novas.
 *  - Situação calculada: remarcado (agendamento novo do mesmo procedimento, marcado depois da falta), encerrado (com
 *    desfecho), em contato (com tentativa) ou pendente; pendente depois do prazo fica atrasado.
 *  - A lista mostra as faltas dos últimos 60 dias. No portal, o paciente vê a falta dos últimos 30 dias e o link para
 *    remarcar, se o procedimento permitir.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
export const JANELA_DIAS = 60;
export const PORTAL_DIAS = 30;
export const PRAZO_DIAS = { alta: 1, normal: 3 } as const;
export const MIN_TENTATIVAS_SEM_CONTATO = 3;
export const GRUPOS = { quimioterapia: 'Quimioterapia', radioterapia: 'Radioterapia', primeira_consulta: 'Primeira consulta', outros: 'Outros' } as const;
export const DESFECHOS = {
  desistiu: 'Desistiu do tratamento', outro_servico: 'Trata em outro serviço', internado: 'Internado', obito: 'Óbito',
  sem_contato: 'Sem contato depois das tentativas',
} as const;
export const SITUACOES = ['pendente', 'em_contato', 'remarcado', 'encerrado'] as const;
const PORTAL_TIPOS = ['consulta', 'exame'];

export const listaSchema = z.object({
  situacao: z.enum(['abertos', ...SITUACOES, 'todos']).default('abertos'),
  grupo: z.enum(Object.keys(GRUPOS) as [keyof typeof GRUPOS, ...(keyof typeof GRUPOS)[]]).optional(),
  busca: z.string().trim().max(40).optional(),
});
export const tentativaSchema = z.object({
  canal: z.enum(['telefone', 'whatsapp', 'presencial']),
  resultado: z.enum(['sem_resposta', 'recado', 'contato']),
  nota: z.string().trim().min(3).max(1000).optional(),
}).strict();
export const desfechoSchema = z.object({
  desfecho: z.enum(Object.keys(DESFECHOS) as [keyof typeof DESFECHOS, ...(keyof typeof DESFECHOS)[]]),
  nota: z.string().trim().min(3).max(1000),
}).strict();

// ---------------------------------------------------------------- consultar

const SQL = `
  SELECT f.id, f.protocol, f.start_at, f.end_at, f.type, f.subtype, f.patient_id, f.procedure_id, f.cancel_reason,
         p.name AS paciente, p.medical_record, p.phone_whatsapp AS telefone, pr.name AS procedimento, pr.exam_modality,
         pr.bot_bookable, pr.appointment_type AS proc_tipo, pf.name AS profissional,
         nv.id AS novo_id, nv.protocol AS novo_protocolo, nv.start_at AS novo_inicio, nv.status AS novo_status,
         (SELECT count(*)::int FROM appointments x WHERE x.patient_id = f.patient_id AND x.status IN ('agendado','confirmado') AND x.start_at > now()) AS futuros,
         coalesce((SELECT json_agg(json_build_object('canal', n.channel, 'resultado', n.result, 'nota', n.notes, 'por', n.created_by, 'em', n.created_at) ORDER BY n.created_at)
                     FROM no_show_actions n WHERE n.appointment_id = f.id AND n.kind = 'tentativa'), '[]') AS tentativas,
         d.outcome, d.notes AS desfecho_nota, d.created_by AS desfecho_por, d.created_at AS desfecho_em
    FROM appointments f JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = f.procedure_id
    LEFT JOIN professionals pf ON pf.id = f.professional_id
    LEFT JOIN no_show_actions d ON d.appointment_id = f.id AND d.kind = 'desfecho'
    LEFT JOIN LATERAL (SELECT a.id, a.protocol, a.start_at, a.status FROM appointments a
                        WHERE a.patient_id = f.patient_id AND a.procedure_id = f.procedure_id AND a.id <> f.id AND a.created_at > f.start_at
                          AND a.start_at > f.start_at AND a.status IN ('agendado','confirmado','em_atendimento','realizado')
                        ORDER BY a.start_at LIMIT 1) nv ON true
   WHERE f.status = 'faltou'`;

const grupoDe = (r: any): keyof typeof GRUPOS => r.type === 'medicacao' ? 'quimioterapia' : r.exam_modality === 'radioterapia' ? 'radioterapia'
  : r.subtype === 'primeira_consulta' ? 'primeira_consulta' : 'outros';

function view(r: any) {
  const grupo = grupoDe(r), alta = grupo !== 'outros';
  const prazo = new Date(new Date(r.end_at).getTime() + (alta ? PRAZO_DIAS.alta : PRAZO_DIAS.normal) * 86_400_000);
  const tentativas = (r.tentativas as any[]).map((t) => ({ canal: t.canal as string, resultado: t.resultado as string, nota: t.nota as string | null, por: t.por as string, em: t.em as string }));
  const situacao: (typeof SITUACOES)[number] = r.outcome ? 'encerrado' : r.novo_id ? 'remarcado' : tentativas.length ? 'em_contato' : 'pendente';
  return {
    id: r.id as string, protocolo: r.protocol as string, data: r.start_at as Date, grupo, prioridade: (alta ? 'alta' : 'normal') as 'alta' | 'normal',
    paciente: { id: r.patient_id as string, nome: r.paciente as string, prontuario: r.medical_record as string, telefone: r.telefone as string | null },
    procedimento: { id: r.procedure_id as string, nome: r.procedimento as string, portal: !!r.bot_bookable && PORTAL_TIPOS.includes(r.proc_tipo) },
    profissional: r.profissional as string | null, motivo_registrado: r.cancel_reason as string | null,
    situacao, atrasado: situacao === 'pendente' && prazo < new Date(), prazo_contato: prazo,
    tentativas, remarcado: r.novo_id ? { protocolo: r.novo_protocolo as string, inicio: r.novo_inicio as Date, situacao: r.novo_status as string } : null,
    desfecho: r.outcome ? { tipo: r.outcome as keyof typeof DESFECHOS, nota: r.desfecho_nota as string, por: r.desfecho_por as string, em: r.desfecho_em as Date } : null,
    agendamentos_futuros: r.futuros as number,
  };
}
export type Falta = ReturnType<typeof view>;

export async function ver(db: Db, id: string) {
  const { rows: [r] } = await db.query(`${SQL} AND f.id = $1`, [id]);
  if (!r) throw notFound('Falta');
  return view(r);
}

export async function listar(db: Db, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(
    `${SQL} AND f.start_at > now() - make_interval(days => $1) AND ($2::text IS NULL OR upper(p.medical_record) = upper($2) OR upper(f.protocol) = upper($2))
      ORDER BY f.start_at DESC LIMIT 500`, [JANELA_DIAS, q.busca || null]);
  const todas = rows.map(view);
  const ordem = (x: Falta) => (x.atrasado ? 0 : 1) * 10 + (x.prioridade === 'alta' ? 0 : 1);
  const sel = todas.filter((x) => (!q.grupo || x.grupo === q.grupo)
      && (q.situacao === 'todos' || (q.situacao === 'abertos' ? ['pendente', 'em_contato'].includes(x.situacao) : x.situacao === q.situacao)))
    .sort((a, b) => ordem(a) - ordem(b) || new Date(a.data).getTime() - new Date(b.data).getTime());
  const abertas = todas.filter((x) => ['pendente', 'em_contato'].includes(x.situacao));
  return {
    faltas: sel.slice(0, 200),
    contagem: {
      abertas: abertas.length, alta_prioridade: abertas.filter((x) => x.prioridade === 'alta').length, atrasadas: todas.filter((x) => x.atrasado).length,
      remarcadas: todas.filter((x) => x.situacao === 'remarcado').length, encerradas: todas.filter((x) => x.situacao === 'encerrado').length,
      // das faltas que já saíram da fila, quantas voltaram à agenda
      taxa_recuperacao_pct: todas.length - abertas.length ? Math.round((100 * todas.filter((x) => x.situacao === 'remarcado').length) / (todas.length - abertas.length)) : null,
    },
  };
}

// ---------------------------------------------------------------- registrar

async function aberta(db: Db, id: string) {
  const { rows: [a] } = await db.query(`SELECT id, status, patient_id FROM appointments WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw notFound('Agendamento');
  if (a.status !== 'faltou') throw new AppError(422, 'NAO_E_FALTA', 'O agendamento não está como falta');
  const f = await ver(db, id);
  if (f.situacao === 'encerrado') throw new AppError(409, 'JA_ENCERRADO', 'A busca ativa desta falta já foi encerrada');
  if (f.situacao === 'remarcado') throw new AppError(409, 'JA_REMARCADO', `O paciente já remarcou (${f.remarcado!.protocolo})`);
  return f;
}

export async function registrarTentativa(db: Db, ctx: Ctx, id: string, b: z.infer<typeof tentativaSchema>) {
  const f = await aberta(db, id);
  const { rows: [n] } = await db.query(
    `INSERT INTO no_show_actions (tenant_id, appointment_id, patient_id, kind, channel, result, notes, created_by) VALUES ($1,$2,$3,'tentativa',$4,$5,$6,$7) RETURNING id`,
    [ctx.tenantId, id, f.paciente.id, b.canal, b.resultado, b.nota ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'no_show', entityId: n.id, action: 'tentativa', diff: { protocolo: f.protocolo, canal: b.canal, resultado: b.resultado } });
  return ver(db, id);
}

export async function registrarDesfecho(db: Db, ctx: Ctx, id: string, b: z.infer<typeof desfechoSchema>) {
  const f = await aberta(db, id);
  if (b.desfecho === 'sem_contato' && f.tentativas.length < MIN_TENTATIVAS_SEM_CONTATO)
    throw new AppError(422, 'POUCAS_TENTATIVAS', `"Sem contato" só depois de ${MIN_TENTATIVAS_SEM_CONTATO} tentativas registradas (há ${f.tentativas.length})`);
  const { rows: [n] } = await db.query(
    `INSERT INTO no_show_actions (tenant_id, appointment_id, patient_id, kind, outcome, notes, created_by) VALUES ($1,$2,$3,'desfecho',$4,$5,$6) RETURNING id`,
    [ctx.tenantId, id, f.paciente.id, b.desfecho, b.nota, ator(ctx)]);
  await audit(db, ctx, { entity: 'no_show', entityId: n.id, action: 'desfecho', oldStatus: f.situacao, newStatus: b.desfecho,
    diff: { protocolo: f.protocolo, agendamentos_futuros: f.agendamentos_futuros } });
  return ver(db, id);
}

// ---------------------------------------------------------------- portal

/** Faltas recentes ainda abertas: o paciente vê e remarca pelo portal quando o procedimento permite. */
export async function doPaciente(db: Db, patientId: string) {
  const { rows } = await db.query(`${SQL} AND f.patient_id = $1 AND f.start_at > now() - make_interval(days => $2) ORDER BY f.start_at DESC LIMIT 5`,
    [patientId, PORTAL_DIAS]);
  return rows.map(view).filter((x) => ['pendente', 'em_contato'].includes(x.situacao));
}
