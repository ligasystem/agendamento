/**
 * Telas de gestão do menu Liga System: Indicadores Hospitalares, Gestão de Leitos, Centro Cirúrgico e Relatórios (CSV).
 * Tudo roda no contexto do tenant (RLS); as datas são dias LOCAIS do hospital (ctx.timezone).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { audit } from './audit.js';
import { abrirTerminalDoLeito, exigirLeitoLimpo } from './higienizacao.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const MAX_DIAS = 366;

export const periodoSchema = z.object({ de: dia, ate: dia }).refine((p) => p.de <= p.ate, 'a data inicial deve vir antes da final')
  .refine((p) => (Date.parse(p.ate) - Date.parse(p.de)) / 86_400_000 < MAX_DIAS, `período máximo de ${MAX_DIAS} dias`);
export const diaSchema = z.object({ data: dia });

/** Janela [início do dia "de", início do dia seguinte a "ate") no fuso do hospital, como tstzrange. */
const JANELA = `tstzrange(($1::date)::timestamp AT TIME ZONE $3, ($2::date + 1)::timestamp AT TIME ZONE $3)`;
const OCUPA = `('agendado','confirmado','em_atendimento','realizado')`;

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

// =====================================================================================
// Indicadores Hospitalares
// =====================================================================================
export async function indicadores(db: Db, ctx: Ctx, p: z.infer<typeof periodoSchema>) {
  const args = [p.de, p.ate, ctx.timezone];
  const doPeriodo = `(a.start_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date`;

  const { rows: [g] } = await db.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE status = 'realizado')::int AS realizados,
            count(*) FILTER (WHERE status = 'faltou')::int AS faltas,
            count(*) FILTER (WHERE status = 'cancelado')::int AS cancelados,
            count(*) FILTER (WHERE status = 'reagendado')::int AS reagendados,
            count(*) FILTER (WHERE status IN ('agendado','confirmado','em_atendimento'))::int AS em_aberto,
            count(*) FILTER (WHERE confirmed_at IS NOT NULL)::int AS confirmados,
            count(*) FILTER (WHERE subtype = 'encaixe')::int AS encaixes,
            round((avg(extract(epoch FROM start_at - created_at)) FILTER (WHERE start_at > created_at) / 86400)::numeric, 1)::float AS antecedencia_media_dias
       FROM appointments a WHERE ${doPeriodo}`, args);

  const porOrigem = (await db.query(
    `SELECT source::text AS origem, count(*)::int AS total,
            count(*) FILTER (WHERE status = 'faltou')::int AS faltas
       FROM appointments a WHERE ${doPeriodo} GROUP BY 1 ORDER BY 2 DESC`, args)).rows;

  // Ocupação da grade: minutos agendados ÷ minutos de grade (na infusão, a grade vale uma vez por poltrona/leito ativo)
  const ocupacao = (await db.query(
    `WITH cap AS (
       SELECT t.appointment_type AS tipo,
              sum(extract(epoch FROM t.end_time - t.start_time) / 60
                  * CASE WHEN t.appointment_type = 'medicacao'
                         THEN greatest((SELECT count(*) FROM chairs c WHERE c.room_id = t.room_id AND c.active), 1) ELSE 1 END) AS minutos
         FROM schedule_templates t
         JOIN generate_series($1::date, $2::date, interval '1 day') d(dia) ON extract(isodow FROM d.dia) = t.weekday
        WHERE t.active AND d.dia::date >= t.valid_from AND (t.valid_until IS NULL OR d.dia::date <= t.valid_until)
        GROUP BY 1),
     uso AS (
       SELECT a.type AS tipo, count(*)::int AS agendamentos,
              sum(extract(epoch FROM a.end_at - a.start_at) / 60) AS minutos
         FROM appointments a WHERE ${doPeriodo} AND a.status IN ${OCUPA} GROUP BY 1)
     SELECT t.tipo::text, coalesce(uso.agendamentos, 0) AS agendamentos,
            round(coalesce(uso.minutos, 0))::int AS minutos_ocupados, round(coalesce(cap.minutos, 0))::int AS minutos_grade
       FROM unnest(enum_range(NULL::appointment_type)) t(tipo)
       LEFT JOIN cap ON cap.tipo = t.tipo LEFT JOIN uso ON uso.tipo = t.tipo`, args)).rows
    .map((r: any) => ({ ...r, ocupacao_pct: pct(r.minutos_ocupados, r.minutos_grade) }));

  const { rows: [l] } = await db.query(
    `SELECT (SELECT count(*) FROM beds WHERE active)::int AS leitos,
            coalesce((SELECT sum(extract(epoch FROM upper(br.period * ${JANELA}) - lower(br.period * ${JANELA})))
                        FROM bed_reservations br JOIN beds b ON b.id = br.bed_id
                       WHERE b.active AND br.status <> 'liberado' AND br.period && ${JANELA}), 0) / 3600 AS horas_ocupadas,
            extract(epoch FROM upper(${JANELA}) - lower(${JANELA})) / 3600 AS horas_periodo`, args);
  const horasLeito = l.leitos * Number(l.horas_periodo);

  const fechados = g.realizados + g.faltas;
  return {
    periodo: { de: p.de, ate: p.ate },
    agendamentos: g,
    taxas: {
      absenteismo_pct: pct(g.faltas, fechados),            // faltas ÷ (realizados + faltas)
      cancelamento_pct: pct(g.cancelados, g.total),
      reagendamento_pct: pct(g.reagendados, g.total),
      confirmacao_pct: pct(g.confirmados, g.total - g.cancelados - g.reagendados),
    },
    origem: porOrigem.map((o: any) => ({ ...o, participacao_pct: pct(o.total, g.total) })),
    ocupacao,
    leitos: { ativos: l.leitos, horas_ocupadas: Math.round(Number(l.horas_ocupadas)), ocupacao_pct: pct(Number(l.horas_ocupadas), horasLeito) },
  };
}

// =====================================================================================
// Gestão de Leitos
// =====================================================================================
export async function mapaLeitos(db: Db, ctx: Ctx, q: z.infer<typeof diaSchema>) {
  const { rows } = await db.query(
    `SELECT b.id, b.code AS leito, b.kind::text AS tipo, b.unit AS unidade,
            coalesce((SELECT json_agg(json_build_object(
                        'id', br.id, 'status', br.status, 'inicio', lower(br.period), 'fim', upper(br.period),
                        'agendamento_id', a.id, 'protocolo', a.protocol, 'paciente', p.name, 'prontuario', p.medical_record,
                        'procedimento', pr.name) ORDER BY lower(br.period))
                        FROM bed_reservations br JOIN appointments a ON a.id = br.appointment_id
                        JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
                       WHERE br.bed_id = b.id AND br.status <> 'liberado' AND br.period && ${JANELA}), '[]') AS reservas,
            (SELECT json_build_object('id', t.id, 'status', t.status, 'desde', t.requested_at, 'isolamento', t.isolation)
               FROM cleaning_tasks t WHERE t.bed_id = b.id AND t.kind = 'terminal' AND t.status IN ('pendente','em_andamento')) AS higienizacao
       FROM beds b WHERE b.active ORDER BY b.unit NULLS LAST, b.code`, [q.data, q.data, ctx.timezone]);
  const leitos = rows.map((b: any) => ({
    ...b, situacao: b.reservas.some((r: any) => r.status === 'ocupado') ? 'ocupado' : b.higienizacao ? 'higienizacao' : b.reservas.length ? 'reservado' : 'livre',
  }));
  const conta = (s: string) => leitos.filter((b: any) => b.situacao === s).length;
  return { data: q.data, resumo: { total: leitos.length, livres: conta('livre'), reservados: conta('reservado'), ocupados: conta('ocupado'),
                                   em_higienizacao: conta('higienizacao') }, leitos };
}

export const reservaLeitoSchema = z.object({ status: z.enum(['ocupado', 'liberado']), motivo: z.string().trim().max(300).optional(),
  isolamento: z.boolean().optional() });   // na alta: paciente em precaução/isolamento (terminal com desinfecção)
const TRANSICAO_LEITO: Record<string, string[]> = { reservado: ['ocupado', 'liberado'], ocupado: ['liberado'] };

/** Internação (reservado → ocupado) e alta/liberação (→ liberado), auditadas. */
export async function mudarReservaLeito(db: Db, ctx: Ctx, id: string, b: z.infer<typeof reservaLeitoSchema>) {
  const { rows: [r] } = await db.query(`SELECT id, status, appointment_id, bed_id FROM bed_reservations WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw new AppError(404, 'NAO_ENCONTRADO', 'Reserva de leito não encontrada');
  if (!TRANSICAO_LEITO[r.status]?.includes(b.status))
    throw new AppError(409, 'TRANSICAO_INVALIDA', `Reserva está "${r.status}": não pode passar para "${b.status}"`);
  if (b.status === 'ocupado') await exigirLeitoLimpo(db, r.bed_id);
  await db.query(`UPDATE bed_reservations SET status = $2 WHERE id = $1`, [id, b.status]);
  await audit(db, ctx, { entity: 'bed_reservation', entityId: id, action: b.status === 'ocupado' ? 'internacao' : 'liberacao',
                         oldStatus: r.status, newStatus: b.status, reason: b.motivo, diff: { agendamento_id: r.appointment_id } });
  // alta de leito ocupado: abre a limpeza terminal, que bloqueia nova internação até ser concluída
  const limpeza = r.status === 'ocupado' && b.status === 'liberado' ? await abrirTerminalDoLeito(db, ctx, r.bed_id, id, !!b.isolamento) : undefined;
  return { id, status: b.status, limpeza_terminal_id: limpeza };
}

// =====================================================================================
// Centro Cirúrgico
// =====================================================================================
export async function mapaCirurgico(db: Db, ctx: Ctx, q: z.infer<typeof diaSchema>) {
  const { rows } = await db.query(
    `SELECT s.id, s.map_status AS status_mapa, s.anesthesia_type AS anestesia, s.laterality AS lateralidade,
            s.estimated_room_minutes AS minutos_sala, s.opme_required AS opme, s.rpa_start AS rpa_inicio, s.rpa_end AS rpa_fim,
            a.id AS agendamento_id, a.protocol AS protocolo, a.status, a.start_at, a.end_at,
            p.name AS paciente, p.medical_record AS prontuario, pr.name AS procedimento, pr.code AS codigo,
            r.name AS sala, f.status AS status_financeiro,
            coalesce((SELECT json_agg(json_build_object('nome', pf.name, 'papel', st.role)
                               ORDER BY array_position(ARRAY['cirurgiao','auxiliar','anestesista','instrumentador','enfermeiro'], st.role))
                        FROM surgery_team st JOIN professionals pf ON pf.id = st.professional_id WHERE st.surgery_id = s.id), '[]') AS equipe,
            (SELECT json_build_object('leito', b.code, 'tipo', b.kind, 'status', br.status, 'inicio', lower(br.period))
               FROM bed_reservations br JOIN beds b ON b.id = br.bed_id
              WHERE br.appointment_id = a.id AND br.status <> 'liberado' ORDER BY br.created_at DESC LIMIT 1) AS leito
       FROM surgeries s JOIN appointments a ON a.id = s.appointment_id
       JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id JOIN rooms r ON r.id = a.room_id
       LEFT JOIN financial_records f ON f.appointment_id = a.id
      WHERE (a.start_at AT TIME ZONE $2)::date = $1::date
      ORDER BY r.name, a.start_at`, [q.data, ctx.timezone]);
  const salas: Record<string, any[]> = {};
  rows.forEach((c: any) => (salas[c.sala] ??= []).push(c));
  return { data: q.data, total: rows.length, salas: Object.entries(salas).map(([sala, cirurgias]) => ({ sala, cirurgias })) };
}

/** Paciente sai da sala para a recuperação pós-anestésica: em_sala → rpa, mantendo a duração prevista da RPA a partir de agora
 *  (o "Realizado" da agenda finaliza). */
export async function enviarRpa(db: Db, ctx: Ctx, id: string) {
  const { rows: [s] } = await db.query(`SELECT id, map_status FROM surgeries WHERE id = $1 FOR UPDATE`, [id]);
  if (!s) throw new AppError(404, 'NAO_ENCONTRADO', 'Cirurgia não encontrada');
  if (s.map_status !== 'em_sala') throw new AppError(409, 'TRANSICAO_INVALIDA', `A cirurgia está "${s.map_status}": faça o check-in na sala antes`);
  await db.query(`UPDATE surgeries SET map_status = 'rpa', rpa_end = now() + coalesce(rpa_end - rpa_start, interval '0'), rpa_start = now() WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'surgery', entityId: id, action: 'rpa', oldStatus: 'em_sala', newStatus: 'rpa' });
  return { id, status_mapa: 'rpa' };
}

// =====================================================================================
// Relatórios (CSV)
// =====================================================================================
export const RELATORIOS = ['agenda', 'faltas', 'financeiro', 'estoque', 'producao'] as const;
export const relatorioSchema = periodoSchema;

const local = (col: string) => `to_char(${col} AT TIME ZONE $3, 'DD/MM/YYYY HH24:MI')`;
const AGENDA_SQL = (extra: string) => `
  SELECT a.protocol AS protocolo, ${local('a.start_at')} AS inicio, ${local('a.end_at')} AS fim, a.type AS tipo, a.subtype AS subtipo,
         a.status, a.source AS origem, p.name AS paciente, p.medical_record AS prontuario, pr.code AS codigo_tuss, pr.name AS procedimento,
         pf.name AS profissional, r.name AS sala, coalesce(i.name, 'Particular') AS convenio, f.status AS status_financeiro,
         a.cancel_reason AS motivo_cancelamento, ${local('a.created_at')} AS criado_em
    FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
    JOIN rooms r ON r.id = a.room_id LEFT JOIN professionals pf ON pf.id = a.professional_id
    LEFT JOIN financial_records f ON f.appointment_id = a.id LEFT JOIN insurers i ON i.id = f.insurer_id
   WHERE (a.start_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date ${extra}
   ORDER BY a.start_at, r.name`;

const SQL: Record<(typeof RELATORIOS)[number], string> = {
  agenda: AGENDA_SQL(''),
  faltas: AGENDA_SQL(`AND a.status = 'faltou'`),
  financeiro: `
  SELECT a.protocol AS protocolo, ${local('a.start_at')} AS atendimento, p.name AS paciente, pr.name AS procedimento,
         coalesce(i.name, 'Particular') AS convenio, pl.name AS plano, f.status, f.guide_number AS guia, f.authorization_number AS senha,
         f.amount_expected AS valor_previsto, f.copay_amount AS coparticipacao, a.status AS status_agendamento
    FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id
    JOIN procedures pr ON pr.id = a.procedure_id LEFT JOIN insurers i ON i.id = f.insurer_id LEFT JOIN insurance_plans pl ON pl.id = f.plan_id
   WHERE (a.start_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
   ORDER BY a.start_at`,
  estoque: `
  SELECT ${local('m.created_at')} AS quando, i.code AS codigo, i.name AS item, i.category AS categoria, m.type AS movimento,
         m.quantity AS quantidade, i.unit AS unidade, ap.protocol AS agendamento, m.actor AS responsavel, m.note AS observacao
    FROM inventory_movements m JOIN inventory_items i ON i.id = m.inventory_item_id
    LEFT JOIN appointments ap ON ap.id = m.appointment_id
   WHERE (m.created_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
   ORDER BY m.created_at`,
  // Base para repasse de honorários: o responsável pelo atendimento e, nas cirurgias, os demais membros da equipe
  producao: `
  WITH feitos AS (
    SELECT a.id, a.professional_id, a.procedure_id, f.amount_expected FROM appointments a
      LEFT JOIN financial_records f ON f.appointment_id = a.id
     WHERE a.status = 'realizado' AND (a.start_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date),
  participacao AS (
    SELECT professional_id, CASE WHEN EXISTS (SELECT 1 FROM surgeries s WHERE s.appointment_id = feitos.id) THEN 'cirurgiao' ELSE 'responsavel' END AS papel,
           procedure_id, amount_expected FROM feitos WHERE professional_id IS NOT NULL
    UNION ALL
    SELECT st.professional_id, st.role, feitos.procedure_id, feitos.amount_expected FROM feitos
      JOIN surgeries s ON s.appointment_id = feitos.id JOIN surgery_team st ON st.surgery_id = s.id
     WHERE st.role <> 'cirurgiao')
  SELECT pf.name AS profissional, pf.council AS conselho, x.papel, pr.code AS codigo_tuss, pr.name AS procedimento,
         count(*)::int AS atendimentos, sum(x.amount_expected) AS valor_atendimentos
    FROM participacao x JOIN professionals pf ON pf.id = x.professional_id JOIN procedures pr ON pr.id = x.procedure_id
   GROUP BY pf.name, pf.council, x.papel, pr.code, pr.name
   ORDER BY pf.name, x.papel, pr.name`,
};

/** Célula CSV (separador ";", padrão do Excel em pt-BR). Neutraliza fórmulas (=, +, -, @) contra CSV injection. */
export function celula(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'number' ? String(v).replace('.', ',') : String(v);
  if (typeof v === 'string' && /^\d+\.\d+$/.test(s)) s = s.replace('.', ',');   // numeric do pg chega como texto
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function relatorioCsv(db: Db, ctx: Ctx, tipo: string, p: z.infer<typeof relatorioSchema>) {
  if (!(RELATORIOS as readonly string[]).includes(tipo)) throw new AppError(404, 'NAO_ENCONTRADO', `Relatório desconhecido: ${tipo}`);
  const r = await db.query(SQL[tipo as (typeof RELATORIOS)[number]], [p.de, p.ate, ctx.timezone]);
  const cols = r.fields.map((f: any) => f.name);
  const linhas = [cols.join(';'), ...r.rows.map((row: any) => cols.map((c: string) => celula(row[c])).join(';'))];
  // Exportar dados de pacientes fica registrado (LGPD): quem, quando, qual relatório e período
  await audit(db, ctx, { entity: 'relatorio', entityId: tipo, action: 'exportacao', diff: { ...p, linhas: r.rowCount } });
  return { nome: `ligasystem-${tipo}-${p.de}-a-${p.ate}.csv`, csv: '﻿' + linhas.join('\r\n') + '\r\n', linhas: r.rowCount ?? 0 };
}
