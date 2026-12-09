/**
 * Agenda multidisciplinar (ADR-060): jornadas com várias etapas, cada etapa um agendamento comum, ligadas por um grupo.
 * - sequencial: etapa k começa depois do fim da etapa k-1, com espera de no máximo max_gap_minutes (mesmo dia).
 * - conjunta: todas as etapas no mesmo horário, cada uma com um profissional diferente.
 * A disponibilidade combina os horários livres de cada etapa; o agendamento cria todas as etapas numa transação só
 * (se uma falhar, nenhuma fica).
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { fmtLocal } from '../lib/format.js';
import { decodeSlot, encodeSlot } from '../lib/slotToken.js';
import { audit } from './audit.js';
import { getProcedure, occupancyMinutes, type Procedure } from './catalog.js';
import { findSlots, type SlotRow } from './availability.js';
import { createAppointment, patientRefSchema, releaseAppointments, webhookData, getAppointment, type Memo } from './appointments.js';
import { enqueue } from './outbox.js';
import { resolvePatient } from './patients.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');

export const jornadaSchema = z.object({
  codigo: z.string().trim().min(2).max(30).regex(/^[A-Z0-9-]+$/, 'use letras maiúsculas, números e hífen'),
  nome: z.string().trim().min(3).max(150),
  modo: z.enum(['sequencial', 'conjunta']),
  intervalo_max_min: z.number().int().min(0).max(240).default(30),
  etapas: z.array(z.string().min(1)).min(2).max(6),
});

export const jornadaDispSchema = z.object({
  data_inicio: isoDate,
  data_fim: isoDate,
  paciente_id: z.string().uuid().optional(),
  limite: z.coerce.number().int().min(1).max(50).default(10),
}).refine((q) => q.data_fim >= q.data_inicio, { message: 'data_fim deve ser >= data_inicio', path: ['data_fim'] })
  .refine((q) => (Date.parse(q.data_fim) - Date.parse(q.data_inicio)) / 86_400_000 <= 31,
          { message: 'intervalo máximo de 31 dias', path: ['data_fim'] });

export const agendarJornadaSchema = z.object({
  slot_tokens: z.array(z.string()).min(2).max(6),
  paciente: patientRefSchema,
  convenio_id: z.string().uuid().optional(),
  plano_id: z.string().uuid().optional(),
  aceita_particular: z.boolean().default(false),
  observacoes: z.string().max(500).optional(),
});

interface Jornada { id: string; codigo: string; nome: string; modo: 'sequencial' | 'conjunta'; intervalo_max_min: number; ativo: boolean; etapas: Procedure[] }

async function carregar(db: Db, idOuCodigo: string, soAtiva = true): Promise<Jornada> {
  const uuid = /^[0-9a-f-]{36}$/i.test(idOuCodigo);
  const { rows: [j] } = await db.query(
    `SELECT c.id, c.code, c.name, c.mode, c.max_gap_minutes, c.active, array_agg(s.procedure_id ORDER BY s.position) AS procs
       FROM care_pathways c JOIN care_pathway_steps s ON s.pathway_id = c.id
      WHERE ${uuid ? 'c.id = $1' : 'c.code = $1'} GROUP BY c.id`, [idOuCodigo]);
  if (!j || (soAtiva && !j.active)) throw notFound(`Jornada '${idOuCodigo}'`);
  const etapas = await Promise.all((j.procs as string[]).map((id) => getProcedure(db, id)));
  return { id: j.id, codigo: j.code, nome: j.name, modo: j.mode, intervalo_max_min: j.max_gap_minutes, ativo: j.active, etapas };
}

const resumo = (j: Jornada) => ({
  id: j.id, codigo: j.codigo, nome: j.nome, modo: j.modo, intervalo_max_min: j.intervalo_max_min, ativo: j.ativo,
  etapas: j.etapas.map((p, i) => ({ ordem: i + 1, procedimento: { id: p.id, codigo: p.code, nome: p.name }, duracao_minutos: occupancyMinutes(p, null) })),
});

export async function listarJornadas(db: Db) {
  const { rows } = await db.query(`SELECT id FROM care_pathways ORDER BY active DESC, name`);
  return { jornadas: await Promise.all(rows.map(async (r: any) => resumo(await carregar(db, r.id, false)))) };
}

export async function criarJornada(db: Db, ctx: Ctx, b: z.infer<typeof jornadaSchema>) {
  const etapas = await Promise.all(b.etapas.map((c) => getProcedure(db, c)));
  for (const p of etapas) {
    if (['cirurgia', 'medicacao'].includes(p.appointment_type))
      throw new AppError(422, 'ETAPA_INVALIDA', `${p.name}: jornadas aceitam consultas e exames (cirurgia e infusão têm agenda própria)`);
    if (b.modo === 'conjunta' && p.appointment_type !== 'consulta')
      throw new AppError(422, 'ETAPA_INVALIDA', `${p.name}: consulta conjunta só junta consultas`);
  }
  const { rows: [dup] } = await db.query(`SELECT 1 FROM care_pathways WHERE code = $1`, [b.codigo]);
  if (dup) throw new AppError(409, 'JORNADA_DUPLICADA', `Já existe a jornada ${b.codigo}`);
  const { rows: [j] } = await db.query(
    `INSERT INTO care_pathways (tenant_id, code, name, mode, max_gap_minutes) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [ctx.tenantId, b.codigo, b.nome, b.modo, b.modo === 'conjunta' ? 0 : b.intervalo_max_min]);
  await db.query(
    `INSERT INTO care_pathway_steps (tenant_id, pathway_id, position, procedure_id)
     SELECT $1, $2, ord, proc FROM unnest($3::uuid[]) WITH ORDINALITY AS x(proc, ord)`, [ctx.tenantId, j.id, etapas.map((p) => p.id)]);
  await audit(db, ctx, { entity: 'care_pathway', entityId: j.id, action: 'criacao', diff: b });
  return resumo(await carregar(db, j.id));
}

export async function ativarJornada(db: Db, ctx: Ctx, id: string, ativo: boolean) {
  const { rowCount } = await db.query(`UPDATE care_pathways SET active = $2 WHERE id = $1`, [id, ativo]);
  if (!rowCount) throw notFound('Jornada');
  await audit(db, ctx, { entity: 'care_pathway', entityId: id, action: ativo ? 'ativacao' : 'desativacao' });
  return resumo(await carregar(db, id, false));
}

// ------------------------------------------------------------------ disponibilidade
const minutos = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000;

/** Combina os horários livres das etapas: sequência sem sobreposição e com espera curta, ou mesmo horário com profissionais diferentes. */
export function combinar(modo: 'sequencial' | 'conjunta', gapMin: number, porEtapa: SlotRow[][], limite: number): SlotRow[][] {
  const out: SlotRow[][] = [];
  if (porEtapa.some((s) => !s.length)) return out;
  if (modo === 'conjunta') {
    const porInicio = porEtapa.map((s) => {
      const m = new Map<number, SlotRow[]>();
      for (const x of s) (m.get(x.start_at.getTime()) ?? m.set(x.start_at.getTime(), []).get(x.start_at.getTime())!).push(x);
      return m;
    });
    const inicios = [...porInicio[0].keys()].sort((a, b) => a - b);
    for (const t of inicios) {
      // escolhe um profissional diferente por etapa (backtracking curto: no máximo 6 etapas)
      const escolha: SlotRow[] = [];
      const tenta = (k: number): boolean => {
        if (k === porEtapa.length) return true;
        for (const c of porInicio[k].get(t) ?? []) {
          if (c.professional_id && escolha.some((e) => e.professional_id === c.professional_id)) continue;
          escolha.push(c);
          if (tenta(k + 1)) return true;
          escolha.pop();
        }
        return false;
      };
      if (tenta(0)) out.push([...escolha]);
      if (out.length >= limite) break;
    }
    return out;
  }
  const ordenados = porEtapa.map((s) => [...s].sort((a, b) => a.start_at.getTime() - b.start_at.getTime()));
  for (const primeiro of ordenados[0]) {
    const cadeia = [primeiro];
    for (let k = 1; k < ordenados.length; k++) {
      const fim = cadeia[k - 1].end_at;
      const prox = ordenados[k].find((s) => {
        const espera = minutos(fim, s.start_at);
        return espera >= 0 && espera <= gapMin;
      });
      if (!prox) break;
      cadeia.push(prox);
    }
    if (cadeia.length === ordenados.length) out.push(cadeia);
    if (out.length >= limite) break;
  }
  return out;
}

export async function disponibilidadeJornada(db: Db, ctx: Ctx, codigo: string, q: z.infer<typeof jornadaDispSchema>) {
  const j = await carregar(db, codigo);
  const porEtapa = await Promise.all(j.etapas.map((p) => findSlots(db, ctx, {
    procedure: p, protocol: null, from: q.data_inicio, to: q.data_fim, patientId: q.paciente_id, limit: 2000, perDay: 500,
  })));
  const opcoes = combinar(j.modo, j.intervalo_max_min, porEtapa, q.limite);
  const nomes = new Map<string, string | null>();
  for (const s of porEtapa.flat()) nomes.set(s.professional_id ?? '', s.professional_name);
  return {
    jornada: resumo(j),
    opcoes: opcoes.map((c) => ({
      inicio: c[0].start_at.toISOString(),
      fim: new Date(Math.max(...c.map((s) => s.end_at.getTime()))).toISOString(),
      inicio_local: fmtLocal(c[0].start_at, ctx.timezone),
      etapas: c.map((s, i) => ({
        ordem: i + 1, procedimento: j.etapas[i].name,
        inicio: s.start_at.toISOString(), fim: s.end_at.toISOString(), inicio_local: fmtLocal(s.start_at, ctx.timezone),
        profissional: s.professional_id ? { id: s.professional_id, nome: s.professional_name } : null,
        local: { sala: s.room_name, andar: s.room_floor, equipamento: s.equipment_name },
        slot_token: encodeSlot({ tn: ctx.tenantId, pc: j.etapas[i].id, tp: null, s: s.start_at.toISOString(), e: s.end_at.toISOString(),
                                 pf: s.professional_id, rm: s.room_id, eq: s.equipment_id, ch: null, bd: null }),
      })),
    })),
    sugestao: opcoes.length ? undefined : 'Sem combinação de horários no período. Tente outro período ou agende as etapas separadamente.',
  };
}

// ------------------------------------------------------------------ agendamento
/** Confere os horários escolhidos contra a jornada: uma etapa por token, na ordem, e a regra de horário do modo. */
function validarHorarios(j: Jornada, tokens: string[], ctx: Ctx) {
  if (tokens.length !== j.etapas.length)
    throw new AppError(422, 'JORNADA_INCOMPLETA', `A jornada ${j.codigo} tem ${j.etapas.length} etapas; vieram ${tokens.length} horários`);
  const slots = tokens.map((t) => decodeSlot(t, ctx.tenantId));
  slots.forEach((s, i) => {
    if (s.pc !== j.etapas[i].id)
      throw new AppError(422, 'JORNADA_FORA_DE_ORDEM', `A etapa ${i + 1} da jornada é ${j.etapas[i].name}`);
  });
  for (let k = 1; k < slots.length; k++) {
    const [ini, fimAnt, iniAnt] = [new Date(slots[k].s), new Date(slots[k - 1].e), new Date(slots[k - 1].s)];
    if (j.modo === 'conjunta') {
      if (ini.getTime() !== iniAnt.getTime()) throw new AppError(422, 'JORNADA_HORARIOS_INCOMPATIVEIS', 'Na consulta conjunta todas as etapas começam juntas');
      if (slots[k].pf && slots.slice(0, k).some((s) => s.pf === slots[k].pf))
        throw new AppError(422, 'JORNADA_HORARIOS_INCOMPATIVEIS', 'Na consulta conjunta cada etapa tem um profissional diferente');
    } else {
      const espera = minutos(fimAnt, ini);
      if (espera < 0 || espera > j.intervalo_max_min)
        throw new AppError(422, 'JORNADA_HORARIOS_INCOMPATIVEIS',
          `A etapa ${k + 1} deve começar até ${j.intervalo_max_min} min depois do fim da etapa ${k} (espera de ${Math.round(espera)} min)`);
    }
  }
}

/** Cria as etapas do grupo, uma por token; se uma falhar, a transação inteira é desfeita e o erro diz qual etapa. */
async function criarEtapas(db: Db, ctx: Ctx, j: Jornada, grupoId: string, tokens: string[], memo: Memo,
                           porEtapa: (i: number) => { body: Record<string, unknown>; rescheduledFrom?: string }) {
  const criados: any[] = [];
  for (const [i, t] of tokens.entries()) {
    const { body, rescheduledFrom } = porEtapa(i);
    try {
      criados.push(await createAppointment(db, ctx, { slot_token: t, ...body } as any,
                                           { memo, rescheduledFrom, grupo: { id: grupoId, irmaos: criados.map((c) => c.id) } }));
    } catch (e) {
      if (e instanceof AppError) throw new AppError(e.status, e.code, `Etapa ${i + 1} (${j.etapas[i].name}): ${e.message}`, e.details);
      throw e;
    }
  }
  return criados;
}

export async function agendarJornada(db: Db, ctx: Ctx, codigo: string, b: z.infer<typeof agendarJornadaSchema>) {
  const j = await carregar(db, codigo);
  validarHorarios(j, b.slot_tokens, ctx);
  // Paciente uma vez só (e já travado); as etapas reaproveitam pela memória da transação.
  const memo: Memo = new Map();
  const patient = await resolvePatient(db, ctx, b.paciente);
  memo.set(`paciente:${JSON.stringify(b.paciente)}`, Promise.resolve(patient));
  const { rows: [g] } = await db.query(
    `INSERT INTO appointment_groups (tenant_id, pathway_id, patient_id, created_by) VALUES ($1,$2,$3,$4) RETURNING id`,
    [ctx.tenantId, j.id, patient.id, `${ctx.actorName} (${ctx.role})`]);
  const criados = await criarEtapas(db, ctx, j, g.id, b.slot_tokens, memo, () => ({ body: {
    paciente: b.paciente, convenio_id: b.convenio_id, plano_id: b.plano_id,
    aceita_particular: b.aceita_particular, observacoes: b.observacoes ?? `Jornada ${j.codigo}`,
  } }));
  await audit(db, ctx, { entity: 'appointment_group', entityId: g.id, action: 'criacao',
                         diff: { jornada: j.codigo, agendamentos: criados.map((c) => c.protocolo) } });
  return obterGrupo(db, ctx, g.id);
}

export const reagendarGrupoSchema = z.object({ slot_tokens: z.array(z.string()).min(2).max(6), motivo: z.string().trim().min(3).max(300) });

/**
 * Move a jornada inteira para outros horários numa transação: as etapas atuais ficam 'reagendado' e apontam para as novas
 * (mesmo grupo), como no reagendamento de um agendamento só. Convênio, guia e autorização de cada etapa são mantidos.
 */
export async function reagendarGrupo(db: Db, ctx: Ctx, id: string, b: z.infer<typeof reagendarGrupoSchema>) {
  const { rows: [g] } = await db.query(`SELECT id, pathway_id, patient_id FROM appointment_groups WHERE id = $1`, [id]);
  if (!g) throw notFound('Grupo de agendamentos');
  const j = await carregar(db, g.pathway_id, false);
  const { rows: atuais } = await db.query(
    `SELECT a.id, a.procedure_id, a.subtype, a.status::text AS status, a.protocol, a.start_at,
            f.insurer_id, f.plan_id, f.status::text AS fin_status, f.guide_number, f.authorization_number
       FROM appointments a LEFT JOIN financial_records f ON f.appointment_id = a.id
      WHERE a.group_id = $1 AND a.status IN ('agendado','confirmado','em_atendimento','realizado','faltou')
      ORDER BY a.start_at, a.id FOR UPDATE OF a`, [id]);
  if (atuais.length !== j.etapas.length || atuais.some((a: any) => !['agendado', 'confirmado'].includes(a.status)))
    throw new AppError(409, 'GRUPO_NAO_REAGENDAVEL', 'Só se reagenda a jornada inteira com todas as etapas agendadas ou confirmadas; reagende as etapas restantes uma a uma');
  // Etapa i da jornada ↔ agendamento atual do mesmo procedimento (na consulta conjunta o horário não diz a ordem).
  const livres = [...atuais];
  const antigos = j.etapas.map((p) => {
    const k = livres.findIndex((a: any) => a.procedure_id === p.id);
    if (k < 0) throw new AppError(409, 'GRUPO_NAO_REAGENDAVEL', `A etapa ${p.name} não está entre os agendamentos do grupo`);
    return livres.splice(k, 1)[0];
  });
  validarHorarios(j, b.slot_tokens, ctx);

  // Libera os horários antigos antes (mesma transação): se uma etapa nova falhar, tudo volta.
  await releaseAppointments(db, ctx, antigos.map((a: any) => a.id), 'reagendado', b.motivo);
  const memo: Memo = new Map();
  const paciente = { id: g.patient_id as string };
  const criados = await criarEtapas(db, ctx, j, id, b.slot_tokens, memo, (i) => {
    const a = antigos[i];
    return { rescheduledFrom: a.id, body: {
      paciente, subtipo: ['primeira_consulta', 'retorno', 'parecer'].includes(a.subtype) ? a.subtype : undefined,
      convenio_id: a.insurer_id ?? undefined, plano_id: a.plan_id ?? undefined,
      aceita_particular: a.fin_status?.startsWith('particular') ?? false,
      guia: a.guide_number ? { numero: a.guide_number, senha: a.authorization_number ?? undefined } : undefined,
      observacoes: `Reagendado de ${a.protocol}: ${b.motivo}`,
    } };
  });
  // Autorização obtida para a etapa original é aproveitada
  for (const [i, a] of antigos.entries())
    if (a.fin_status === 'autorizado')
      await db.query(`UPDATE financial_records SET status = 'autorizado', authorization_number = $2 WHERE appointment_id = $1`,
                     [criados[i].id, a.authorization_number]);
  await audit(db, ctx, { entity: 'appointment_group', entityId: id, action: 'reagendamento', reason: b.motivo,
                         diff: { de: antigos.map((a: any) => a.protocol), para: criados.map((c) => c.protocolo) } });
  return obterGrupo(db, ctx, id);
}

export async function obterGrupo(db: Db, ctx: Ctx, id: string) {
  const { rows: [g] } = await db.query(
    `SELECT g.id, g.created_at, g.created_by, c.code, c.name, c.mode FROM appointment_groups g JOIN care_pathways c ON c.id = g.pathway_id WHERE g.id = $1`, [id]);
  if (!g) throw notFound('Grupo de agendamentos');
  const { rows } = await db.query(`SELECT id FROM appointments WHERE group_id = $1 ORDER BY start_at, created_at`, [id]);
  const agendamentos = await Promise.all(rows.map((r: any) => getAppointment(db, ctx, r.id)));
  return {
    id: g.id, jornada: { codigo: g.code, nome: g.name, modo: g.mode }, criado_em: g.created_at, criado_por: g.created_by,
    agendamentos: agendamentos.map(({ _internal, ...a }: any) => a),
  };
}

/** Cancela as etapas ainda ativas do grupo (as já realizadas ficam). */
export async function cancelarGrupo(db: Db, ctx: Ctx, id: string, motivo: string) {
  const { rows: [g] } = await db.query(`SELECT id FROM appointment_groups WHERE id = $1`, [id]);
  if (!g) throw notFound('Grupo de agendamentos');
  const { rows } = await db.query(
    `SELECT id FROM appointments WHERE group_id = $1 AND status IN ('agendado','confirmado') ORDER BY start_at FOR UPDATE`, [id]);
  if (!rows.length) throw new AppError(409, 'GRUPO_SEM_ETAPA_ATIVA', 'Nenhuma etapa deste grupo está agendada ou confirmada');
  const ids = rows.map((r: any) => r.id as string);
  const r = await releaseAppointments(db, ctx, ids, 'cancelado', motivo);
  for (const aid of ids) await enqueue(db, ctx.tenantId, 'appointment.cancelled', webhookData(await getAppointment(db, ctx, aid), { motivo }));
  await audit(db, ctx, { entity: 'appointment_group', entityId: id, action: 'cancelamento', reason: motivo, diff: { etapas: ids.length } });
  return { ...(await obterGrupo(db, ctx, id)), etapas_canceladas: ids.length, estoque_estornado_itens: r.estornos };
}
