/**
 * Feriados e bloqueios de agenda (schedule_blocks). Um bloqueio vale para sala, equipamento ou profissional;
 * "todo o hospital" = um bloqueio por sala ativa. Todos os caminhos de agendamento já respeitam bloqueios
 * (slot_conflicts): busca de horários, bot, LigaZap, encaixe e radioterapia.
 * A API não apaga linhas: remover um bloqueio esvazia o período (deixa de valer) e registra na auditoria.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const hora = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM');

export const listaBloqueiosSchema = z.object({ de: dia, ate: dia }).refine((p) => p.de <= p.ate, 'a data inicial deve vir antes da final');
export const bloqueioSchema = z.object({
  escopo: z.enum(['hospital', 'sala', 'equipamento', 'profissional']),
  recurso_id: z.string().uuid().optional(),
  data_inicio: dia, data_fim: dia,
  hora_inicio: hora.optional(), hora_fim: hora.optional(),     // sem horas = dias inteiros
  motivo: z.string().trim().min(3, 'informe o motivo').max(200),
}).refine((b) => b.data_inicio <= b.data_fim, 'a data inicial deve vir antes da final')
  .refine((b) => b.escopo === 'hospital' || !!b.recurso_id, 'escolha a sala, o equipamento ou o profissional')
  .refine((b) => !!b.hora_inicio === !!b.hora_fim, 'informe hora inicial e final, ou nenhuma (dia inteiro)')
  .refine((b) => !b.hora_inicio || b.data_inicio < b.data_fim || b.hora_inicio < b.hora_fim!, 'a hora final deve vir depois da inicial');
export const removerSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(500), motivo: z.string().trim().min(3).max(200) });
export const feriadosSchema = z.object({ ano: z.coerce.number().int().min(2000).max(2100) });
export const aplicarFeriadosSchema = z.object({ ano: z.number().int().min(2000).max(2100), datas: z.array(dia).min(1).max(20) });

// =====================================================================================
// Feriados nacionais (Lei 662/1949, Lei 6.802/1980 e Lei 14.759/2023) e pontos facultativos móveis
// =====================================================================================
function pascoa(ano: number): Date {          // algoritmo de Meeus/Jones/Butcher (calendário gregoriano)
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), diaM = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(ano, mes - 1, diaM));
}
const iso = (d: Date) => d.toISOString().slice(0, 10);
const desloca = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

export function feriadosNacionais(ano: number) {
  const p = pascoa(ano);
  const fixo = (mmdd: string, nome: string) => ({ data: `${ano}-${mmdd}`, nome, tipo: 'nacional' as const });
  const lista = [
    fixo('01-01', 'Confraternização Universal'),
    { data: iso(desloca(p, -48)), nome: 'Carnaval (segunda-feira)', tipo: 'facultativo' as const },
    { data: iso(desloca(p, -47)), nome: 'Carnaval (terça-feira)', tipo: 'facultativo' as const },
    { data: iso(desloca(p, -2)), nome: 'Paixão de Cristo', tipo: 'nacional' as const },
    fixo('04-21', 'Tiradentes'),
    fixo('05-01', 'Dia do Trabalho'),
    { data: iso(desloca(p, 60)), nome: 'Corpus Christi', tipo: 'facultativo' as const },
    fixo('09-07', 'Independência do Brasil'),
    fixo('10-12', 'Nossa Senhora Aparecida'),
    fixo('11-02', 'Finados'),
    fixo('11-15', 'Proclamação da República'),
    fixo('11-20', 'Dia Nacional de Zumbi e da Consciência Negra'),
    fixo('12-25', 'Natal'),
  ];
  return lista.sort((a, b) => a.data.localeCompare(b.data));
}

// =====================================================================================
// Leitura
// =====================================================================================
const JANELA = `tstzrange(($1::date)::timestamp AT TIME ZONE $3, ($2::date + 1)::timestamp AT TIME ZONE $3)`;

export async function listarBloqueios(db: Db, ctx: Ctx, q: z.infer<typeof listaBloqueiosSchema>) {
  const { rows } = await db.query(
    `SELECT b.id, b.reason AS motivo, lower(b.period) AS inicio, upper(b.period) AS fim, b.created_at,
            b.room_id, r.name AS sala, b.equipment_id, e.name AS equipamento, b.professional_id, pf.name AS profissional
       FROM schedule_blocks b LEFT JOIN rooms r ON r.id = b.room_id LEFT JOIN equipments e ON e.id = b.equipment_id
       LEFT JOIN professionals pf ON pf.id = b.professional_id
      WHERE NOT isempty(b.period) AND b.period && ${JANELA}
      ORDER BY lower(b.period), b.reason, r.name, e.name, pf.name`, [q.de, q.ate, ctx.timezone]);
  const salasAtivas = Number((await db.query(`SELECT count(*) FROM rooms WHERE active`)).rows[0].count);

  // Um "todo o hospital" vira N linhas (uma por sala): agrupa por motivo + período
  const grupos = new Map<string, any>();
  for (const r of rows) {
    const k = `${r.motivo}|${new Date(r.inicio).toISOString()}|${new Date(r.fim).toISOString()}`;
    const g = grupos.get(k) ?? { motivo: r.motivo, inicio: r.inicio, fim: r.fim, ids: [], salas: [], equipamentos: [], profissionais: [] };
    g.ids.push(r.id);
    if (r.sala) g.salas.push(r.sala);
    if (r.equipamento) g.equipamentos.push(r.equipamento);
    if (r.profissional) g.profissionais.push(r.profissional);
    grupos.set(k, g);
  }
  const bloqueios = [];
  for (const g of grupos.values()) {
    const afetados = (await db.query(
      `SELECT a.id, a.protocol AS protocolo, a.start_at, a.status, p.name AS paciente, pr.name AS procedimento, rm.name AS sala
         FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
         JOIN rooms rm ON rm.id = a.room_id
        WHERE a.status IN ('agendado','confirmado') AND tstzrange(a.start_at, a.end_at) && tstzrange($1, $2)
          AND EXISTS (SELECT 1 FROM schedule_blocks b WHERE b.id = ANY($3)
                       AND (b.room_id = a.room_id OR b.equipment_id = a.equipment_id OR b.professional_id = a.professional_id))
        ORDER BY a.start_at LIMIT 200`, [g.inicio, g.fim, g.ids])).rows;
    bloqueios.push({
      ...g, hospital_inteiro: g.salas.length > 0 && g.salas.length >= salasAtivas && !g.equipamentos.length && !g.profissionais.length,
      agendamentos_afetados: afetados,
    });
  }

  const recursos = {
    salas: (await db.query(`SELECT id, name AS nome FROM rooms WHERE active ORDER BY name`)).rows,
    equipamentos: (await db.query(`SELECT id, name AS nome FROM equipments WHERE active ORDER BY name`)).rows,
    profissionais: (await db.query(`SELECT id, name AS nome FROM professionals WHERE active ORDER BY name`)).rows,
  };
  return { periodo: q, bloqueios, recursos };
}

// =====================================================================================
// Escrita
// =====================================================================================
async function criar(db: Db, ctx: Ctx, b: z.infer<typeof bloqueioSchema>) {
  const col = { sala: 'room_id', equipamento: 'equipment_id', profissional: 'professional_id' } as const;
  const tabela = { sala: 'rooms', equipamento: 'equipments', profissional: 'professionals' } as const;
  let alvos: { coluna: string; id: string }[];
  if (b.escopo === 'hospital') {
    alvos = (await db.query(`SELECT id FROM rooms WHERE active ORDER BY name`)).rows.map((r: any) => ({ coluna: 'room_id', id: r.id }));
    if (!alvos.length) throw new AppError(422, 'SEM_SALAS', 'Nenhuma sala ativa para bloquear');
  } else {
    const ok = (await db.query(`SELECT 1 FROM ${tabela[b.escopo]} WHERE id = $1`, [b.recurso_id])).rowCount;
    if (!ok) throw notFound(b.escopo === 'sala' ? 'Sala' : b.escopo === 'equipamento' ? 'Equipamento' : 'Profissional');
    alvos = [{ coluna: col[b.escopo], id: b.recurso_id! }];
  }
  const { rows: [per] } = await db.query(
    `SELECT tstzrange(($1::date + $2::time) AT TIME ZONE $5,
                      CASE WHEN $6 THEN ($3::date + 1)::timestamp AT TIME ZONE $5 ELSE ($3::date + $4::time) AT TIME ZONE $5 END) AS p`,
    [b.data_inicio, b.hora_inicio ?? '00:00', b.data_fim, b.hora_fim ?? '00:00', ctx.timezone, !b.hora_inicio]);
  const ids: string[] = [];
  for (const a of alvos) {
    // idempotente: o mesmo bloqueio (recurso, período e motivo) não é criado duas vezes
    const { rows: [r] } = await db.query(
      `INSERT INTO schedule_blocks (tenant_id, ${a.coluna}, period, reason)
       SELECT $1, $2, $3::tstzrange, $4
        WHERE NOT EXISTS (SELECT 1 FROM schedule_blocks WHERE ${a.coluna} = $2 AND period = $3::tstzrange AND reason = $4)
       RETURNING id`, [ctx.tenantId, a.id, per.p, b.motivo]);
    if (r) ids.push(r.id);
  }
  return { ids, periodo: per.p };
}

export async function afetados(db: Db, ids: string[]) {
  if (!ids.length) return [];
  return (await db.query(
    `SELECT DISTINCT a.id, a.protocol AS protocolo, a.start_at, p.name AS paciente, pr.name AS procedimento
       FROM schedule_blocks b JOIN appointments a ON a.status IN ('agendado','confirmado') AND tstzrange(a.start_at, a.end_at) && b.period
        AND (b.room_id = a.room_id OR b.equipment_id = a.equipment_id OR b.professional_id = a.professional_id)
       JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
      WHERE b.id = ANY($1) ORDER BY a.start_at`, [ids])).rows;
}

export async function criarBloqueio(db: Db, ctx: Ctx, b: z.infer<typeof bloqueioSchema>) {
  const { ids, periodo } = await criar(db, ctx, b);
  const af = await afetados(db, ids);
  if (ids.length) await audit(db, ctx, { entity: 'schedule_block', entityId: ids[0], action: 'bloqueio', reason: b.motivo,
                                         diff: { ...b, periodo, bloqueios: ids.length, agendamentos_afetados: af.length } });
  return { criados: ids.length, agendamentos_afetados: af };
}

export async function removerBloqueios(db: Db, ctx: Ctx, b: z.infer<typeof removerSchema>) {
  const os = (await db.query(`SELECT code FROM maintenance_orders WHERE block_id = ANY($1) AND status IN ('aberta','em_andamento') LIMIT 1`, [b.ids])).rows[0];
  if (os) throw new AppError(409, 'BLOQUEIO_DE_OS', `Este bloqueio é da ${os.code}: conclua, cancele ou prorrogue a OS na aba Manutenção`);
  const { rows } = await db.query(
    `WITH alvo AS (SELECT id, period, reason FROM schedule_blocks WHERE id = ANY($1) AND NOT isempty(period) FOR UPDATE)
     UPDATE schedule_blocks s SET period = 'empty', reason = left(alvo.reason || ' [removido: ' || $2 || ']', 500)
       FROM alvo WHERE s.id = alvo.id RETURNING s.id, alvo.period::text AS periodo, alvo.reason AS motivo`, [b.ids, b.motivo]);
  if (!rows.length) throw new AppError(404, 'NAO_ENCONTRADO', 'Bloqueio não encontrado ou já removido');
  await audit(db, ctx, { entity: 'schedule_block', entityId: rows[0].id, action: 'remocao', reason: b.motivo,
                         diff: { removidos: rows.length, motivo_original: rows[0].motivo, periodo: rows[0].periodo } });
  return { removidos: rows.length };
}

const motivoFeriado = (nome: string) => `Feriado: ${nome}`;

export async function listarFeriados(db: Db, ctx: Ctx, q: z.infer<typeof feriadosSchema>) {
  const lista = feriadosNacionais(q.ano);
  const ja = new Set((await db.query(
    `SELECT DISTINCT reason FROM schedule_blocks WHERE NOT isempty(period) AND reason = ANY($1)
        AND period && tstzrange(($2::date)::timestamp AT TIME ZONE $4, ($3::date + 1)::timestamp AT TIME ZONE $4)`,
    [lista.map((f) => motivoFeriado(f.nome)), `${q.ano}-01-01`, `${q.ano}-12-31`, ctx.timezone])).rows.map((r: any) => r.reason));
  const dow = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
  return { ano: q.ano, feriados: lista.map((f) => ({ ...f, dia_semana: dow[new Date(f.data + 'T12:00:00Z').getUTCDay()],
                                                     ja_bloqueado: ja.has(motivoFeriado(f.nome)) })) };
}

/** Bloqueia o hospital inteiro nos feriados escolhidos (dia inteiro, todas as salas ativas). */
export async function aplicarFeriados(db: Db, ctx: Ctx, b: z.infer<typeof aplicarFeriadosSchema>) {
  const lista = feriadosNacionais(b.ano);
  const escolhidos = b.datas.map((d) => lista.find((f) => f.data === d) ?? (() => { throw new AppError(422, 'DATA_INVALIDA', `${d} não é feriado nacional nem ponto facultativo de ${b.ano}`); })());
  let criados = 0; const todos: string[] = [];
  for (const f of escolhidos) {
    const r = await criar(db, ctx, { escopo: 'hospital', data_inicio: f.data, data_fim: f.data, motivo: motivoFeriado(f.nome) });
    criados += r.ids.length; todos.push(...r.ids);
  }
  const af = await afetados(db, todos);
  await audit(db, ctx, { entity: 'schedule_block', entityId: `feriados-${b.ano}`, action: 'feriados',
                         diff: { ano: b.ano, datas: b.datas, bloqueios: criados, agendamentos_afetados: af.length } });
  return { feriados: escolhidos.length, bloqueios_criados: criados, agendamentos_afetados: af };
}
