/**
 * Gestão de laudos: fila dos exames realizados, prazo em dias úteis por modalidade, início do laudo, liberação
 * (com registro de comunicação de achado crítico) e entrega ao paciente. O texto do laudo fica no RIS/PACS.
 * Exame realizado sem linha em exam_reports está "pendente". Frações de radioterapia não têm laudo.
 * Liberar sem achado crítico dispara `report.ready` (mensagem pronta para o WhatsApp); com achado crítico
 * o paciente não é avisado automaticamente: a conversa fica com o médico.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { fmtLocal } from '../lib/format.js';
import { audit } from './audit.js';
import { enqueue } from './outbox.js';

/** Prazo padrão em dias úteis após o exame; o hospital ajusta em tenants.settings.report_sla_days. */
export const PRAZO_PADRAO: Record<string, number> = {
  pet_ct: 3, tomografia: 2, ressonancia: 3, ultrassom: 1, mamografia: 3, biopsia: 7, laboratorio: 1, outros: 3,
};

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const listaLaudosSchema = z.object({
  situacao: z.enum(['abertos', 'pendentes', 'em_laudo', 'atrasados', 'liberados', 'entregues', 'todos']).default('abertos'),
  de: dia.optional(), ate: dia.optional(),
  modalidade: z.string().max(40).optional(),
});
export const iniciarLaudoSchema = z.object({ profissional_id: z.string().uuid().optional() });
export const liberarLaudoSchema = z.object({
  profissional_id: z.string().uuid().optional(),
  achado_critico: z.boolean().default(false),
  comunicado_a: z.string().trim().min(3).max(200).optional(),          // médico/pessoa avisada do achado crítico
  observacao: z.string().trim().max(500).optional(),
}).refine((b) => !b.achado_critico || !!b.comunicado_a, 'achado crítico: informe a quem foi comunicado');
export const entregarLaudoSchema = z.object({
  canal: z.enum(['retirada', 'whatsapp', 'email', 'portal', 'correio']),
  retirado_por: z.string().trim().min(3).max(120).optional(),
}).refine((b) => b.canal !== 'retirada' || !!b.retirado_por, 'retirada: informe quem retirou');

const ABERTOS = ['pendente', 'em_laudo'];

/** Soma n dias úteis (seg–sex) a uma data AAAA-MM-DD. */
export function somaDiasUteis(data: string, n: number) {
  const d = new Date(`${data}T12:00:00Z`);
  let falta = n;
  while (falta > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) falta--;
  }
  return d.toISOString().slice(0, 10);
}

const prazoDias = (ctx: Ctx, modalidade: string | null) => {
  const cfg = { ...PRAZO_PADRAO, ...((ctx.settings as any).report_sla_days ?? {}) };
  return Number(cfg[modalidade ?? 'outros'] ?? cfg.outros ?? 3);
};

const SELECT = `
  SELECT a.id AS appointment_id, a.protocol, a.start_at, a.status AS ap_status, a.type,
         to_char(a.start_at AT TIME ZONE $1, 'YYYY-MM-DD') AS data_exame,
         p.name AS paciente, p.medical_record AS prontuario, p.phone_whatsapp AS telefone,
         pr.name AS procedimento, coalesce(pr.exam_modality, 'outros') AS modalidade, rm.name AS sala,
         sol.name AS solicitante,
         r.id AS report_id, coalesce(r.status, 'pendente') AS situacao, r.started_at, r.released_at, r.released_by,
         r.critical, r.critical_notified_to, r.critical_notified_at, r.delivered_at, r.delivery_channel, r.delivered_to, r.notes,
         lau.id AS laudador_id, lau.name AS laudador
    FROM appointments a
    JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id JOIN rooms rm ON rm.id = a.room_id
    LEFT JOIN professionals sol ON sol.id = a.professional_id
    LEFT JOIN exam_reports r ON r.appointment_id = a.id
    LEFT JOIN professionals lau ON lau.id = r.reporting_professional_id
   WHERE a.type = 'exame' AND coalesce(pr.exam_modality, '') <> 'radioterapia'`;

function visao(x: any, ctx: Ctx, hoje: string) {
  const prazo = somaDiasUteis(x.data_exame, prazoDias(ctx, x.modalidade));
  const aberto = ABERTOS.includes(x.situacao);
  const liberadoEm = x.released_at ? new Date(x.released_at).toLocaleDateString('sv-SE', { timeZone: ctx.timezone }) : null;
  return {
    agendamento_id: x.appointment_id, protocolo: x.protocol, situacao: x.situacao,
    exame: { data: x.data_exame, inicio_local: fmtLocal(x.start_at, ctx.timezone), procedimento: x.procedimento, modalidade: x.modalidade, sala: x.sala },
    paciente: { nome: x.paciente, prontuario: x.prontuario },
    solicitante: x.solicitante, laudador: x.laudador_id ? { id: x.laudador_id, nome: x.laudador } : null,
    prazo, atrasado: aberto ? hoje > prazo : !!liberadoEm && liberadoEm > prazo,
    dias_para_prazo: aberto ? Math.round((Date.parse(prazo) - Date.parse(hoje)) / 864e5) : null,
    iniciado_em: x.started_at ? fmtLocal(x.started_at, ctx.timezone) : null,
    liberado_em: x.released_at ? fmtLocal(x.released_at, ctx.timezone) : null, liberado_por: x.released_by,
    achado_critico: x.critical ? { comunicado_a: x.critical_notified_to, em: fmtLocal(x.critical_notified_at, ctx.timezone) } : null,
    entrega: x.delivered_at ? { em: fmtLocal(x.delivered_at, ctx.timezone), canal: x.delivery_channel, retirado_por: x.delivered_to } : null,
    observacao: x.notes,
  };
}

const hojeLocal = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });

export async function listarLaudos(db: Db, ctx: Ctx, q: z.infer<typeof listaLaudosSchema>) {
  const hoje = hojeLocal(ctx);
  const abertos = ['abertos', 'pendentes', 'em_laudo', 'atrasados'].includes(q.situacao);
  // fila aberta olha 180 dias para trás (nada se perde); liberados/entregues, o período escolhido (padrão 30 dias)
  const de = q.de ?? new Date(Date.parse(hoje) - (abertos ? 180 : 30) * 864e5).toISOString().slice(0, 10);
  const ate = q.ate ?? (abertos ? '2999-12-31' : hoje);   // fila aberta: sem data final
  const filtro = { abertos: `coalesce(r.status, 'pendente') IN ('pendente','em_laudo')`, pendentes: 'r.id IS NULL',
                   em_laudo: `r.status = 'em_laudo'`, atrasados: `coalesce(r.status, 'pendente') IN ('pendente','em_laudo')`,
                   liberados: `r.status = 'liberado'`, entregues: `r.status = 'entregue'`, todos: 'true' }[q.situacao];
  const { rows } = await db.query(`${SELECT}
       AND a.status = 'realizado' AND ${filtro}
       AND (a.start_at AT TIME ZONE $1)::date BETWEEN $2::date AND $3::date
       AND ($4::text IS NULL OR coalesce(pr.exam_modality, 'outros') = $4)
     ORDER BY a.start_at LIMIT 500`, [ctx.timezone, de, ate, q.modalidade ?? null]);
  let laudos = rows.map((x: any) => visao(x, ctx, hoje));
  if (q.situacao === 'atrasados') laudos = laudos.filter((l) => l.atrasado);
  if (abertos) laudos.sort((a, b) => a.prazo.localeCompare(b.prazo) || a.exame.inicio_local.localeCompare(b.exame.inicio_local));
  const resumo = { pendentes: 0, em_laudo: 0, atrasados: 0 };
  if (abertos) {
    const { rows: all } = await db.query(`${SELECT} AND a.status = 'realizado' AND coalesce(r.status, 'pendente') IN ('pendente','em_laudo')
       AND (a.start_at AT TIME ZONE $1)::date >= $2::date`, [ctx.timezone, new Date(Date.parse(hoje) - 180 * 864e5).toISOString().slice(0, 10)]);
    for (const x of all) {
      const v = visao(x, ctx, hoje);
      if (v.situacao === 'pendente') resumo.pendentes++; else resumo.em_laudo++;
      if (v.atrasado) resumo.atrasados++;
    }
  }
  return { periodo: { de, ate }, prazos_dias_uteis: { ...PRAZO_PADRAO, ...((ctx.settings as any).report_sla_days ?? {}) },
           resumo: abertos ? resumo : undefined, laudos };
}

async function carregar(db: Db, ctx: Ctx, appointmentId: string) {
  const { rows: [x] } = await db.query(`${SELECT} AND a.id = $2`, [ctx.timezone, appointmentId]);
  if (!x) throw notFound('Exame');
  if (x.ap_status !== 'realizado') throw new AppError(422, 'EXAME_NAO_REALIZADO', 'O laudo só entra na fila depois que o exame é marcado como realizado');
  return x;
}

export async function obterLaudo(db: Db, ctx: Ctx, appointmentId: string) {
  return visao(await carregar(db, ctx, appointmentId), ctx, hojeLocal(ctx));
}

async function laudador(db: Db, id?: string) {
  if (!id) return null;
  const p = (await db.query(`SELECT id FROM professionals WHERE id = $1 AND kind = 'medico'`, [id])).rows[0];
  if (!p) throw notFound('Médico laudador');
  return p.id as string;
}

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;

export async function iniciarLaudo(db: Db, ctx: Ctx, appointmentId: string, b: z.infer<typeof iniciarLaudoSchema>) {
  await db.query(`SELECT 1 FROM appointments WHERE id = $1 FOR UPDATE`, [appointmentId]);
  const x = await carregar(db, ctx, appointmentId);
  if (x.situacao !== 'pendente') throw new AppError(409, 'LAUDO_JA_INICIADO', `O laudo já está ${x.situacao.replace('_', ' ')}`);
  const prof = await laudador(db, b.profissional_id);
  await db.query(`INSERT INTO exam_reports (tenant_id, appointment_id, status, reporting_professional_id, started_at, created_by)
                  VALUES ($1,$2,'em_laudo',$3,now(),$4)`, [ctx.tenantId, appointmentId, prof, ator(ctx)]);
  await audit(db, ctx, { entity: 'exam_report', entityId: appointmentId, action: 'inicio_laudo', oldStatus: 'pendente', newStatus: 'em_laudo' });
  return obterLaudo(db, ctx, appointmentId);
}

export async function liberarLaudo(db: Db, ctx: Ctx, appointmentId: string, b: z.infer<typeof liberarLaudoSchema>) {
  await db.query(`SELECT 1 FROM appointments WHERE id = $1 FOR UPDATE`, [appointmentId]);
  const x = await carregar(db, ctx, appointmentId);
  if (!ABERTOS.includes(x.situacao)) throw new AppError(409, 'LAUDO_JA_LIBERADO', `O laudo já está ${x.situacao}`);
  const prof = await laudador(db, b.profissional_id);
  const critico = [b.achado_critico, b.achado_critico ? b.comunicado_a : null];
  if (x.report_id) {
    await db.query(
      `UPDATE exam_reports SET status = 'liberado', released_at = now(), released_by = $2, reporting_professional_id = coalesce($3, reporting_professional_id),
              critical = $4, critical_notified_to = $5, critical_notified_at = CASE WHEN $4 THEN now() END, notes = coalesce($6, notes)
        WHERE id = $1`, [x.report_id, ator(ctx), prof, ...critico, b.observacao ?? null]);
  } else {
    await db.query(
      `INSERT INTO exam_reports (tenant_id, appointment_id, status, reporting_professional_id, started_at, released_at, released_by,
                                 critical, critical_notified_to, critical_notified_at, notes, created_by)
       VALUES ($1,$2,'liberado',$3,now(),now(),$4,$5,$6,CASE WHEN $5 THEN now() END,$7,$4)`,
      [ctx.tenantId, appointmentId, prof, ator(ctx), ...critico, b.observacao ?? null]);
  }
  await audit(db, ctx, { entity: 'exam_report', entityId: appointmentId, action: 'liberacao', oldStatus: x.situacao, newStatus: 'liberado',
                         diff: { achado_critico: b.achado_critico, comunicado_a: b.comunicado_a ?? null } });
  const v = await obterLaudo(db, ctx, appointmentId);
  if (!b.achado_critico) {
    const nome = String(x.paciente).split(' ')[0];
    await enqueue(db, ctx.tenantId, 'report.ready', {
      agendamento_id: appointmentId, protocolo: x.protocol,
      paciente: { nome: x.paciente, telefone: x.telefone, prontuario: x.prontuario },
      procedimento: x.procedimento, data_exame_local: v.exame.inicio_local, liberado_em: v.liberado_em,
      mensagem_whatsapp: `📄 *Laudo pronto*\nOlá, ${nome}! O laudo do exame *${x.procedimento}* de ${v.exame.inicio_local.slice(0, 10)} já está disponível.\n`
        + `Retire na recepção com um documento com foto, ou responda aqui para combinar o envio.\nProtocolo: ${x.protocol}`,
    });
  }
  return v;
}

export async function entregarLaudo(db: Db, ctx: Ctx, appointmentId: string, b: z.infer<typeof entregarLaudoSchema>) {
  await db.query(`SELECT 1 FROM appointments WHERE id = $1 FOR UPDATE`, [appointmentId]);
  const x = await carregar(db, ctx, appointmentId);
  if (x.situacao !== 'liberado') {
    throw new AppError(409, x.situacao === 'entregue' ? 'LAUDO_JA_ENTREGUE' : 'LAUDO_NAO_LIBERADO',
                       x.situacao === 'entregue' ? 'O laudo já foi entregue' : 'O laudo ainda não foi liberado');
  }
  await db.query(`UPDATE exam_reports SET status = 'entregue', delivered_at = now(), delivery_channel = $2, delivered_to = $3 WHERE id = $1`,
                 [x.report_id, b.canal, b.retirado_por ?? null]);
  await audit(db, ctx, { entity: 'exam_report', entityId: appointmentId, action: 'entrega', oldStatus: 'liberado', newStatus: 'entregue',
                         diff: { canal: b.canal, retirado_por: b.retirado_por ?? null } });
  return obterLaudo(db, ctx, appointmentId);
}
