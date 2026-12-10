/**
 * Escala de plantão (ADR-088).
 *  - Cadastro (admin): setores da escala, turnos (nome, início, duração e valor do plantão) e cobertura mínima por setor,
 *    turno e categoria profissional (médico, enfermeiro…). O plantão grava início e fim: mudar o turno não mexe no passado.
 *  - Escalar (admin): um profissional ativo em vários dias de uma vez, com simulação. Recusa o dia com plantão sobreposto
 *    (em qualquer setor), repetido ou que faça uma jornada contínua acima de 24 h; descanso menor que 11 h entre plantões
 *    (CLT, art. 66) só avisa, porque médico PJ e escalas 12x36 seguem outras regras.
 *  - Troca (outro profissional assume) e permuta (dois plantões trocam de profissional) passam pelas mesmas checagens
 *    e ficam na auditoria com quem pediu e o motivo.
 *  - Confirmação depois do início: realizado ou falta (com motivo). Cancelar exige motivo; plantão fechado não muda.
 *  - Painel: quem está de plantão agora e nas próximas 12 h; furos de cobertura do mês; horas, noites e fins de semana
 *    por profissional. O valor do plantão só aparece para o faturamento e o admin.
 *  - Fechamento do mês (faturamento): por profissional, soma os plantões realizados com valor e lança o título em contas
 *    a pagar (serviços), como os honorários (ADR-080). Plantão do mês ainda sem confirmação impede. Cancelar (admin)
 *    cancela o título em aberto e devolve os plantões.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { cancelarTitulo, lancarTitulo, retencoesSchema } from './contasPagar.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const r2 = (v: number) => Math.round(v * 100) / 100;
const H = 3_600_000;
export const DESCANSO_MIN_HORAS = 11;
export const JORNADA_MAX_HORAS = 24;
const veValor = (ctx: Ctx) => ctx.role === 'admin' || ctx.role === 'faturamento';
const diaBR = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
const mmaa = (c: string) => `${c.slice(5)}/${c.slice(0, 4)}`;

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
const mes = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'use AAAA-MM');
const nome = z.string().trim().min(2).max(60);
const valor = z.number().min(0).max(100_000).multipleOf(0.01);
const motivo = z.string().trim().min(5).max(300);
export const setorSchema = z.object({ nome });
export const editarSetorSchema = z.object({ nome: nome.optional(), ativo: z.boolean().optional() });
export const turnoSchema = z.object({
  nome: z.string().trim().min(2).max(40),
  inicio: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM'),
  horas: z.number().positive().max(24).multipleOf(0.25),
  valor: valor.default(0),
});
export const editarTurnoSchema = z.object({ nome: z.string().trim().min(2).max(40).optional(), valor: valor.optional(), ativo: z.boolean().optional() });
export const coberturaSchema = z.object({
  setor_id: z.string().uuid(), turno_id: z.string().uuid(),
  categoria: z.string().trim().regex(/^[a-z_]{3,30}$/, 'categoria como no cadastro do profissional (ex.: medico, enfermeiro)'),
  minimo: z.number().int().min(0).max(50),                       // 0 tira a exigência
});
export const escalaQuerySchema = z.object({ mes, setor_id: z.string().uuid().optional(), profissional_id: z.string().uuid().optional() });
export const escalarSchema = z.object({
  setor_id: z.string().uuid(), turno_id: z.string().uuid(), profissional_id: z.string().uuid(),
  dias: z.array(dia).min(1).max(62),
  valor: valor.optional(),                                        // vazio: o valor do turno
  observacao: z.string().trim().max(300).optional(),
  simular: z.boolean().default(false),
});
export const motivoSchema = z.object({ motivo });
export const trocaSchema = z.object({ para_profissional_id: z.string().uuid(), motivo, solicitado_por: z.string().trim().min(3).max(100) });
export const permutaSchema = z.object({ com_plantao_id: z.string().uuid(), motivo, solicitado_por: z.string().trim().min(3).max(100) });
export const confirmarSchema = z.object({
  plantoes: z.array(z.string().uuid()).min(1).max(200),
  situacao: z.enum(['realizado', 'falta']),
  motivo: z.string().trim().min(5).max(300).optional(),
}).refine((b) => b.situacao !== 'falta' || !!b.motivo, { message: 'falta exige o motivo', path: ['motivo'] });
export const fechamentoSchema = z.object({
  competencia: mes, vencimento: dia, profissional_id: z.string().uuid().optional(),
  retencoes: retencoesSchema.optional(), simular: z.boolean().default(false),
});
export const fechamentosQuerySchema = z.object({ competencia: mes });

// ---------------------------------------------------------------- cadastro

export async function cadastro(db: Db) {
  const [s, t, c, k] = await Promise.all([
    db.query(`SELECT id, name AS nome, active AS ativo FROM duty_sectors ORDER BY active DESC, name`),
    db.query(`SELECT id, name AS nome, to_char(start_time, 'HH24:MI') AS inicio, hours::float AS horas, default_value::float AS valor, active AS ativo
                FROM duty_shift_types ORDER BY active DESC, start_time, name`),
    db.query(`SELECT r.sector_id AS setor_id, s.name AS setor, r.shift_type_id AS turno_id, t.name AS turno, r.kind AS categoria, r.min_count AS minimo
                FROM duty_requirements r JOIN duty_sectors s ON s.id = r.sector_id JOIN duty_shift_types t ON t.id = r.shift_type_id ORDER BY s.name, t.start_time, r.kind`),
    db.query(`SELECT DISTINCT kind FROM professionals WHERE active ORDER BY kind`),
  ]);
  return { setores: s.rows, turnos: t.rows, cobertura: c.rows, categorias: k.rows.map((x: any) => x.kind) };
}

async function nomeLivre(db: Db, tabela: 'duty_sectors' | 'duty_shift_types', n: string, exceto: string | null, oQue: string) {
  if ((await db.query(`SELECT 1 FROM ${tabela} WHERE lower(name) = lower($1) AND ($2::uuid IS NULL OR id <> $2)`, [n, exceto])).rowCount)
    throw new AppError(409, 'NOME_JA_EXISTE', `Já existe ${oQue} chamado ${n}`);
}

export async function criarSetor(db: Db, ctx: Ctx, b: z.infer<typeof setorSchema>) {
  await nomeLivre(db, 'duty_sectors', b.nome, null, 'um setor');
  const { rows: [s] } = await db.query(`INSERT INTO duty_sectors (tenant_id, name, created_by) VALUES ($1,$2,$3) RETURNING id`, [ctx.tenantId, b.nome, ator(ctx)]);
  await audit(db, ctx, { entity: 'duty_sector', entityId: s.id, action: 'inclusao', diff: b });
  return cadastro(db);
}

export async function editarSetor(db: Db, ctx: Ctx, id: string, b: z.infer<typeof editarSetorSchema>) {
  const { rows: [s] } = await db.query(`SELECT * FROM duty_sectors WHERE id = $1 FOR UPDATE`, [id]);
  if (!s) throw notFound('Setor da escala');
  if (b.nome) await nomeLivre(db, 'duty_sectors', b.nome, id, 'um setor');
  await db.query(`UPDATE duty_sectors SET name = $2, active = $3 WHERE id = $1`, [id, b.nome ?? s.name, b.ativo ?? s.active]);
  await audit(db, ctx, { entity: 'duty_sector', entityId: id, action: 'atualizacao', diff: { antes: { nome: s.name, ativo: s.active }, depois: b } });
  return cadastro(db);
}

export async function criarTurno(db: Db, ctx: Ctx, b: z.infer<typeof turnoSchema>) {
  await nomeLivre(db, 'duty_shift_types', b.nome, null, 'um turno');
  const { rows: [t] } = await db.query(
    `INSERT INTO duty_shift_types (tenant_id, name, start_time, hours, default_value, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, b.nome, b.inicio, b.horas, b.valor, ator(ctx)]);
  await audit(db, ctx, { entity: 'duty_shift_type', entityId: t.id, action: 'inclusao', diff: b });
  return cadastro(db);
}

export async function editarTurno(db: Db, ctx: Ctx, id: string, b: z.infer<typeof editarTurnoSchema>) {
  const { rows: [t] } = await db.query(`SELECT * FROM duty_shift_types WHERE id = $1 FOR UPDATE`, [id]);
  if (!t) throw notFound('Turno');
  if (b.nome) await nomeLivre(db, 'duty_shift_types', b.nome, id, 'um turno');
  await db.query(`UPDATE duty_shift_types SET name = $2, default_value = $3, active = $4 WHERE id = $1`,
                 [id, b.nome ?? t.name, b.valor ?? t.default_value, b.ativo ?? t.active]);
  await audit(db, ctx, { entity: 'duty_shift_type', entityId: id, action: 'atualizacao',
                         diff: { antes: { nome: t.name, valor: Number(t.default_value), ativo: t.active }, depois: b } });
  return cadastro(db);
}

export async function definirCobertura(db: Db, ctx: Ctx, b: z.infer<typeof coberturaSchema>) {
  const { rows: [ok] } = await db.query(
    `SELECT (SELECT active FROM duty_sectors WHERE id = $1) AS s, (SELECT active FROM duty_shift_types WHERE id = $2) AS t`, [b.setor_id, b.turno_id]);
  if (ok.s === null) throw notFound('Setor da escala');
  if (ok.t === null) throw notFound('Turno');
  if (b.minimo === 0) await db.query(`DELETE FROM duty_requirements WHERE sector_id = $1 AND shift_type_id = $2 AND kind = $3`, [b.setor_id, b.turno_id, b.categoria]);
  else await db.query(
    `INSERT INTO duty_requirements (tenant_id, sector_id, shift_type_id, kind, min_count, updated_by) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (tenant_id, sector_id, shift_type_id, kind) DO UPDATE SET min_count = $5, updated_by = $6, updated_at = now()`,
    [ctx.tenantId, b.setor_id, b.turno_id, b.categoria, b.minimo, ator(ctx)]);
  await audit(db, ctx, { entity: 'duty_requirement', entityId: b.setor_id, action: 'cobertura', diff: b });
  return cadastro(db);
}

// ---------------------------------------------------------------- conflitos

type Intervalo = { id?: string; ini: number; fim: number; dia: string; setor_id: string; turno_id: string; rotulo: string };
type Checado = Intervalo & { recusa?: { codigo: string; motivo: string }; avisos: string[] };

/** Plantões ativos do profissional ao redor do período (para sobreposição, jornada contínua e descanso). */
async function ocupacao(db: Db, profId: string, de: number, ate: number, excluir: string[]) {
  const { rows } = await db.query(
    `SELECT d.id, extract(epoch FROM d.starts_at) * 1000 AS ini, extract(epoch FROM d.ends_at) * 1000 AS fim, to_char(d.duty_date, 'YYYY-MM-DD') AS dia,
            d.sector_id, d.shift_type_id, s.name || ' · ' || t.name AS rotulo
       FROM duty_shifts d JOIN duty_sectors s ON s.id = d.sector_id JOIN duty_shift_types t ON t.id = d.shift_type_id
      WHERE d.professional_id = $1 AND d.status <> 'cancelado' AND d.ends_at >= to_timestamp($2 / 1000.0) AND d.starts_at <= to_timestamp($3 / 1000.0)
        AND NOT (d.id = ANY($4::uuid[]))`, [profId, de - 2 * JORNADA_MAX_HORAS * H, ate + 2 * JORNADA_MAX_HORAS * H, excluir]);
  return rows.map((x: any) => ({ id: x.id, ini: Number(x.ini), fim: Number(x.fim), dia: x.dia, setor_id: x.sector_id, turno_id: x.shift_type_id, rotulo: x.rotulo })) as Intervalo[];
}

/** Checa cada candidato contra a ocupação e os já aceitos (na ordem de início). */
function checar(ocup: Intervalo[], candidatos: Intervalo[]): Checado[] {
  const aceitos = [...ocup];
  const out: Checado[] = [];
  for (const c of [...candidatos].sort((a, b) => a.ini - b.ini)) {
    const r: Checado = { ...c, avisos: [] };
    const rec = (codigo: string, m: string) => { r.recusa = { codigo, motivo: m }; };
    const dup = aceitos.find((s) => s.dia === c.dia && s.setor_id === c.setor_id && s.turno_id === c.turno_id);
    const sob = aceitos.find((s) => s.ini < c.fim && c.ini < s.fim);
    if (dup) rec('JA_ESCALADO', `Já escalado em ${diaBR(c.dia)} nesse setor e turno`);
    else if (sob) rec('PLANTAO_SOBREPOSTO', `Sobrepõe o plantão de ${diaBR(sob.dia)} (${sob.rotulo})`);
    else {
      // jornada contínua: plantões encostados (o fim de um é o início do outro)
      let ini = c.ini, fim = c.fim, mudou = true;
      while (mudou) {
        mudou = false;
        for (const s of aceitos) {
          if (s.fim === ini) { ini = s.ini; mudou = true; }
          if (s.ini === fim) { fim = s.fim; mudou = true; }
        }
      }
      if (fim - ini > JORNADA_MAX_HORAS * H) rec('JORNADA_ACIMA_DE_24H', `Com os plantões encostados, a jornada contínua seria de ${r2((fim - ini) / H)} h`);
      else {
        const antes = aceitos.filter((s) => s.fim < ini).sort((a, b) => b.fim - a.fim)[0];
        const depois = aceitos.filter((s) => s.ini > fim).sort((a, b) => a.ini - b.ini)[0];
        if (antes && ini - antes.fim < DESCANSO_MIN_HORAS * H)
          r.avisos.push(`${diaBR(c.dia)}: só ${r2((ini - antes.fim) / H)} h de descanso depois do plantão de ${diaBR(antes.dia)}`);
        if (depois && depois.ini - fim < DESCANSO_MIN_HORAS * H)
          r.avisos.push(`${diaBR(c.dia)}: só ${r2((depois.ini - fim) / H)} h de descanso antes do plantão de ${diaBR(depois.dia)}`);
      }
    }
    if (!r.recusa) aceitos.push(c);
    out.push(r);
  }
  return out;
}

async function profissionalAtivo(db: Db, id: string) {
  const { rows: [p] } = await db.query(`SELECT id, name, kind, active FROM professionals WHERE id = $1`, [id]);
  if (!p) throw notFound('Profissional');
  if (!p.active) throw new AppError(422, 'PROFISSIONAL_INATIVO', `${p.name} está inativo`);
  return p;
}

// ---------------------------------------------------------------- escalar

export async function escalar(db: Db, ctx: Ctx, b: z.infer<typeof escalarSchema>) {
  const p = await profissionalAtivo(db, b.profissional_id);
  const { rows: [st] } = await db.query(
    `SELECT s.name AS setor, s.active AS s_ativo, t.name AS turno, t.active AS t_ativo, t.default_value::float AS valor
       FROM duty_sectors s, duty_shift_types t WHERE s.id = $1 AND t.id = $2`, [b.setor_id, b.turno_id]);
  if (!st) throw notFound('Setor ou turno');
  if (!st.s_ativo || !st.t_ativo) throw new AppError(422, 'CADASTRO_INATIVO', 'Setor ou turno inativo');
  const dias = [...new Set(b.dias)].sort();
  // trava por profissional: duas escalas simultâneas não passam pela checagem ao mesmo tempo
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('escala:' || $1))`, [b.profissional_id]);
  const { rows: horarios } = await db.query(
    `SELECT to_char(d, 'YYYY-MM-DD') AS dia, extract(epoch FROM (d + t.start_time) AT TIME ZONE $3) * 1000 AS ini,
            extract(epoch FROM ((d + t.start_time) AT TIME ZONE $3) + t.hours * interval '1 hour') * 1000 AS fim
       FROM unnest($1::date[]) AS d, duty_shift_types t WHERE t.id = $2`, [dias, b.turno_id, ctx.timezone]);
  const cands: Intervalo[] = horarios.map((x: any) => ({ ini: Number(x.ini), fim: Number(x.fim), dia: x.dia, setor_id: b.setor_id, turno_id: b.turno_id,
                                                         rotulo: `${st.setor} · ${st.turno}` }));
  const ocup = await ocupacao(db, b.profissional_id, Math.min(...cands.map((c) => c.ini)), Math.max(...cands.map((c) => c.fim)), []);
  const res = checar(ocup, cands);
  const ok = res.filter((r) => !r.recusa);
  const recusados = res.filter((r) => r.recusa).map((r) => ({ dia: r.dia, codigo: r.recusa!.codigo, motivo: r.recusa!.motivo }));
  const hoje = hojeDe(ctx);
  const avisos = [...ok.flatMap((r) => r.avisos), ...(ok.some((r) => r.dia < hoje) ? ['Há dias no passado: confirme depois se o plantão foi realizado'] : [])];
  const vl = b.valor ?? st.valor;
  const base = { profissional: { id: p.id, nome: p.name, categoria: p.kind }, setor: st.setor, turno: st.turno, valor: veValor(ctx) ? vl : undefined };
  if (b.simular) return { simulacao: true, ...base, escalados: ok.map((r) => r.dia), recusados, avisos };
  if (!ok.length) throw new AppError(409, recusados[0].codigo, recusados.map((r) => r.motivo).join('; '));
  const { rows: ins } = await db.query(
    `INSERT INTO duty_shifts (tenant_id, sector_id, shift_type_id, professional_id, duty_date, starts_at, ends_at, value, note, created_by)
     SELECT $1, $2, $3, $4, x.dia, to_timestamp(x.ini / 1000.0), to_timestamp(x.fim / 1000.0), $5, $6, $7
       FROM jsonb_to_recordset($8::jsonb) AS x(dia date, ini double precision, fim double precision) RETURNING id`,
    [ctx.tenantId, b.setor_id, b.turno_id, b.profissional_id, vl, b.observacao || null, ator(ctx), JSON.stringify(ok.map((r) => ({ dia: r.dia, ini: r.ini, fim: r.fim })))]);
  await audit(db, ctx, { entity: 'duty_shift', entityId: ins[0].id, action: 'escala',
                         diff: { profissional: p.name, setor: st.setor, turno: st.turno, dias: ok.map((r) => r.dia), valor: vl } });
  return { simulacao: false, ...base, escalados: ok.map((r) => r.dia), ids: ins.map((x: any) => x.id), recusados, avisos };
}

// ---------------------------------------------------------------- consulta

const PLANTAO_SQL = `
  SELECT d.id, to_char(d.duty_date, 'YYYY-MM-DD') AS dia, d.starts_at, d.ends_at, d.status, d.value::float AS valor, d.note, d.status_reason,
         d.closing_id, d.sector_id, s.name AS setor, d.shift_type_id, t.name AS turno, to_char(t.start_time, 'HH24:MI') AS t_inicio,
         d.professional_id, p.name AS profissional, p.kind AS categoria, d.confirmed_by, d.confirmed_at,
         extract(epoch FROM d.ends_at - d.starts_at) / 3600 AS horas, extract(isodow FROM d.duty_date)::int AS dow
    FROM duty_shifts d JOIN duty_sectors s ON s.id = d.sector_id JOIN duty_shift_types t ON t.id = d.shift_type_id
    JOIN professionals p ON p.id = d.professional_id`;
const noturno = (x: any) => x.t_inicio >= '18:00' || x.t_inicio < '05:00' || Number(x.horas) >= 24;
const visao = (ctx: Ctx, agora: number) => (x: any) => ({
  id: x.id, dia: x.dia, inicio: x.starts_at, fim: x.ends_at, horas: r2(Number(x.horas)),
  setor: { id: x.sector_id, nome: x.setor }, turno: { id: x.shift_type_id, nome: x.turno },
  profissional: { id: x.professional_id, nome: x.profissional, categoria: x.categoria },
  situacao: x.status === 'escalado' && new Date(x.starts_at).getTime() <= agora ? 'a_confirmar' : x.status,
  motivo: x.status_reason, observacao: x.note, fechado: !!x.closing_id, confirmado_por: x.confirmed_by,
  ...(veValor(ctx) ? { valor: Number(x.valor) } : {}),
});

export async function escala(db: Db, ctx: Ctx, q: z.infer<typeof escalaQuerySchema>) {
  const ini = `${q.mes}-01`;
  const { rows } = await db.query(
    `${PLANTAO_SQL}
      WHERE d.status <> 'cancelado' AND d.duty_date >= $1::date AND d.duty_date < $1::date + interval '1 month'
        AND ($2::uuid IS NULL OR d.sector_id = $2) AND ($3::uuid IS NULL OR d.professional_id = $3)
      ORDER BY d.starts_at, s.name, p.name`, [ini, q.setor_id ?? null, q.profissional_id ?? null]);
  const agora = Date.now();
  const plantoes = rows.map(visao(ctx, agora));
  // furos de cobertura: para cada dia do mês, setor e turno com exigência, quem está escalado por categoria
  const { rows: furos } = await db.query(
    `SELECT to_char(g::date, 'YYYY-MM-DD') AS dia, s.name AS setor, r.sector_id, t.name AS turno, r.shift_type_id, r.kind AS categoria, r.min_count AS minimo,
            (SELECT count(*) FROM duty_shifts d JOIN professionals p ON p.id = d.professional_id
              WHERE d.sector_id = r.sector_id AND d.shift_type_id = r.shift_type_id AND d.duty_date = g::date
                AND d.status IN ('escalado', 'realizado') AND p.kind = r.kind)::int AS escalados
       FROM generate_series($1::date, ($1::date + interval '1 month' - interval '1 day'), interval '1 day') AS g
       CROSS JOIN duty_requirements r JOIN duty_sectors s ON s.id = r.sector_id AND s.active JOIN duty_shift_types t ON t.id = r.shift_type_id AND t.active
      WHERE ($2::uuid IS NULL OR r.sector_id = $2)
      ORDER BY g, s.name, t.start_time, r.kind`, [ini, q.setor_id ?? null]);
  const descobertos = furos.filter((f: any) => f.escalados < f.minimo).map((f: any) => ({ ...f, faltam: f.minimo - f.escalados }));
  const porProf = new Map<string, any>();
  for (const x of rows) {
    const k = porProf.get(x.professional_id) ?? porProf.set(x.professional_id, { id: x.professional_id, nome: x.profissional, categoria: x.categoria,
      plantoes: 0, horas: 0, noites: 0, fins_de_semana: 0, faltas: 0, realizados: 0, ...(veValor(ctx) ? { valor_realizado: 0 } : {}) }).get(x.professional_id);
    if (x.status === 'falta') { k.faltas++; continue; }
    k.plantoes++; k.horas = r2(k.horas + Number(x.horas));
    if (noturno(x)) k.noites++;
    if (x.dow >= 6) k.fins_de_semana++;
    if (x.status === 'realizado') { k.realizados++; if (veValor(ctx)) k.valor_realizado = r2(k.valor_realizado + Number(x.valor)); }
  }
  return {
    mes: q.mes,
    resumo: { plantoes: plantoes.filter((p) => p.situacao !== 'falta').length, horas: r2(plantoes.filter((p) => p.situacao !== 'falta').reduce((s, p) => s + p.horas, 0)),
              a_confirmar: plantoes.filter((p) => p.situacao === 'a_confirmar').length, faltas: plantoes.filter((p) => p.situacao === 'falta').length,
              descobertos: descobertos.reduce((s: number, f: any) => s + f.faltam, 0) },
    plantoes, descobertos, profissionais: [...porProf.values()].sort((a, b) => b.horas - a.horas || a.nome.localeCompare(b.nome)),
  };
}

export async function agora(db: Db, ctx: Ctx) {
  const { rows } = await db.query(
    `${PLANTAO_SQL}
      WHERE d.status IN ('escalado', 'realizado') AND d.ends_at > now() AND d.starts_at < now() + interval '12 hours'
      ORDER BY s.name, d.starts_at, p.name`);
  const v = rows.map(visao(ctx, Date.now()));
  const agoraMs = Date.now();
  const dePlantao = v.filter((x) => new Date(x.inicio).getTime() <= agoraMs);
  const setores = new Map<string, any>();
  for (const x of dePlantao) (setores.get(x.setor.id) ?? setores.set(x.setor.id, { setor: x.setor.nome, profissionais: [] }).get(x.setor.id))
    .profissionais.push({ nome: x.profissional.nome, categoria: x.profissional.categoria, turno: x.turno.nome, ate: x.fim });
  return { agora: new Date().toISOString(), setores: [...setores.values()], proximos: v.filter((x) => new Date(x.inicio).getTime() > agoraMs) };
}

// ---------------------------------------------------------------- mudanças no plantão

async function plantao(db: Db, id: string) {
  const { rows: [x] } = await db.query(`${PLANTAO_SQL} WHERE d.id = $1 FOR UPDATE OF d`, [id]);
  if (!x) throw notFound('Plantão');
  return x;
}
const naoFechado = (x: any) => { if (x.closing_id) throw new AppError(409, 'PLANTAO_FECHADO', 'O plantão já está num fechamento do mês: cancele o fechamento antes'); };
const intervalo = (x: any): Intervalo => ({ id: x.id, ini: new Date(x.starts_at).getTime(), fim: new Date(x.ends_at).getTime(), dia: x.dia,
                                             setor_id: x.sector_id, turno_id: x.shift_type_id, rotulo: `${x.setor} · ${x.turno}` });
async function cabe(db: Db, profId: string, alvo: any, excluir: string[]) {
  const c = intervalo(alvo);
  const [r] = checar(await ocupacao(db, profId, c.ini, c.fim, excluir), [c]);
  if (r.recusa) throw new AppError(409, r.recusa.codigo, r.recusa.motivo);
  return r.avisos;
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const x = await plantao(db, id);
  naoFechado(x);
  if (x.status === 'cancelado') throw new AppError(409, 'PLANTAO_CANCELADO', 'O plantão já foi cancelado');
  await db.query(`UPDATE duty_shifts SET status = 'cancelado', status_reason = $2, confirmed_by = $3, confirmed_at = now() WHERE id = $1`, [id, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'duty_shift', entityId: id, action: 'cancelamento', oldStatus: x.status, newStatus: 'cancelado', reason: b.motivo,
                         diff: { profissional: x.profissional, dia: x.dia, setor: x.setor, turno: x.turno } });
  return visao(ctx, Date.now())((await plantao(db, id)));
}

export async function trocar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof trocaSchema>) {
  const x = await plantao(db, id);
  if (x.status !== 'escalado') throw new AppError(409, 'PLANTAO_NAO_ESCALADO', `O plantão está ${x.status}`);
  const p = await profissionalAtivo(db, b.para_profissional_id);
  if (p.id === x.professional_id) throw new AppError(422, 'MESMO_PROFISSIONAL', 'O plantão já é desse profissional');
  if (p.kind !== x.categoria) throw new AppError(422, 'CATEGORIA_DIFERENTE', `O plantão é de ${x.categoria}; ${p.name} é ${p.kind}`);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('escala:' || $1))`, [p.id]);
  const avisos = await cabe(db, p.id, x, [id]);
  await db.query(`UPDATE duty_shifts SET professional_id = $2 WHERE id = $1`, [id, p.id]);
  await audit(db, ctx, { entity: 'duty_shift', entityId: id, action: 'troca', reason: b.motivo,
                         diff: { de: x.profissional, para: p.name, dia: x.dia, setor: x.setor, turno: x.turno, solicitado_por: b.solicitado_por } });
  return { ...visao(ctx, Date.now())(await plantao(db, id)), avisos };
}

export async function permutar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof permutaSchema>) {
  if (id === b.com_plantao_id) throw new AppError(422, 'MESMO_PLANTAO', 'Escolha outro plantão para a permuta');
  const [x, y] = [await plantao(db, id), await plantao(db, b.com_plantao_id)];
  for (const s of [x, y]) if (s.status !== 'escalado') throw new AppError(409, 'PLANTAO_NAO_ESCALADO', `O plantão de ${s.profissional} em ${diaBR(s.dia)} está ${s.status}`);
  if (x.professional_id === y.professional_id) throw new AppError(422, 'MESMO_PROFISSIONAL', 'Os dois plantões são do mesmo profissional');
  if (x.categoria !== y.categoria) throw new AppError(422, 'CATEGORIA_DIFERENTE', `Um plantão é de ${x.categoria} e o outro de ${y.categoria}`);
  for (const pid of [x.professional_id, y.professional_id].sort()) await db.query(`SELECT pg_advisory_xact_lock(hashtext('escala:' || $1))`, [pid]);
  const avisos = [...await cabe(db, y.professional_id, x, [x.id, y.id]), ...await cabe(db, x.professional_id, y, [x.id, y.id])];
  await db.query(`UPDATE duty_shifts SET professional_id = CASE WHEN id = $1 THEN $3::uuid ELSE $4::uuid END WHERE id IN ($1, $2)`,
                 [x.id, y.id, y.professional_id, x.professional_id]);
  await audit(db, ctx, { entity: 'duty_shift', entityId: x.id, action: 'permuta', reason: b.motivo,
                         diff: { plantao_a: { dia: x.dia, turno: x.turno, de: x.profissional, para: y.profissional },
                                 plantao_b: { dia: y.dia, turno: y.turno, de: y.profissional, para: x.profissional }, solicitado_por: b.solicitado_por } });
  const v = visao(ctx, Date.now());
  return { plantoes: [v(await plantao(db, x.id)), v(await plantao(db, y.id))], avisos };
}

export async function confirmar(db: Db, ctx: Ctx, b: z.infer<typeof confirmarSchema>) {
  const { rows } = await db.query(`${PLANTAO_SQL} WHERE d.id = ANY($1::uuid[]) FOR UPDATE OF d`, [b.plantoes]);
  if (rows.length !== new Set(b.plantoes).size) throw notFound('Plantão');
  for (const x of rows) {
    naoFechado(x);
    if (x.status === 'cancelado') throw new AppError(409, 'PLANTAO_CANCELADO', `O plantão de ${x.profissional} em ${diaBR(x.dia)} foi cancelado`);
    if (new Date(x.starts_at).getTime() > Date.now()) throw new AppError(422, 'PLANTAO_FUTURO', `O plantão de ${x.profissional} em ${diaBR(x.dia)} ainda não começou`);
  }
  await db.query(`UPDATE duty_shifts SET status = $2, status_reason = $3, confirmed_by = $4, confirmed_at = now() WHERE id = ANY($1::uuid[])`,
                 [b.plantoes, b.situacao, b.situacao === 'falta' ? b.motivo : null, ator(ctx)]);
  for (const x of rows) await audit(db, ctx, { entity: 'duty_shift', entityId: x.id, action: b.situacao === 'falta' ? 'falta' : 'confirmacao',
    oldStatus: x.status, newStatus: b.situacao, reason: b.motivo ?? null, diff: { profissional: x.profissional, dia: x.dia, setor: x.setor, turno: x.turno } });
  const v = visao(ctx, Date.now());
  return { plantoes: (await db.query(`${PLANTAO_SQL} WHERE d.id = ANY($1::uuid[]) ORDER BY d.starts_at`, [b.plantoes])).rows.map(v) };
}

// ---------------------------------------------------------------- fechamento do mês

export async function fechar(db: Db, ctx: Ctx, b: z.infer<typeof fechamentoSchema>) {
  const ini = `${b.competencia}-01`;
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('escala:fechamento:' || $1))`, [ctx.tenantId]);
  const { rows: pend } = await db.query(
    `SELECT count(*)::int AS n FROM duty_shifts WHERE status = 'escalado' AND duty_date >= $1::date AND duty_date < $1::date + interval '1 month'
        AND ($2::uuid IS NULL OR professional_id = $2)`, [ini, b.profissional_id ?? null]);
  if (pend[0].n) throw new AppError(422, 'PLANTOES_A_CONFIRMAR', `Há ${pend[0].n} plantão(ões) de ${mmaa(b.competencia)} sem confirmação (realizado ou falta)`);
  const { rows } = await db.query(
    `SELECT d.professional_id AS id, p.name AS nome, count(*)::int AS n, sum(d.value)::float AS total,
            sum(extract(epoch FROM d.ends_at - d.starts_at) / 3600)::float AS horas, array_agg(d.id) AS ids,
            EXISTS (SELECT 1 FROM duty_closings c WHERE c.professional_id = d.professional_id AND c.competence = $2 AND c.status = 'fechado') AS ja
       FROM duty_shifts d JOIN professionals p ON p.id = d.professional_id
      WHERE d.status = 'realizado' AND d.closing_id IS NULL AND d.value > 0 AND d.duty_date >= $1::date AND d.duty_date < $1::date + interval '1 month'
        AND ($3::uuid IS NULL OR d.professional_id = $3)
      GROUP BY d.professional_id, p.name ORDER BY p.name`, [ini, b.competencia, b.profissional_id ?? null]);
  const jaFechados = rows.filter((r: any) => r.ja).map((r: any) => r.nome);
  const lista = rows.filter((r: any) => !r.ja).map((r: any) => ({ profissional_id: r.id, profissional: r.nome, plantoes: r.n, horas: r2(r.horas), total: r2(r.total), ids: r.ids }));
  const resumo = { profissionais: lista.length, plantoes: lista.reduce((s, r) => s + r.plantoes, 0), total: r2(lista.reduce((s, r) => s + r.total, 0)) };
  const semIds = (r: any) => { const { ids: _i, ...x } = r; return x; };
  if (b.simular) return { simulacao: true, competencia: b.competencia, resumo, profissionais: lista.map(semIds), ja_fechados: jaFechados };
  if (!lista.length) throw new AppError(422, 'SEM_PLANTOES', jaFechados.length ? `Já fechado: ${jaFechados.join(', ')}` : `Nenhum plantão realizado com valor em ${mmaa(b.competencia)}`);
  const fechamentos: string[] = [];
  for (const r of lista) {
    const t = await lancarTitulo(db, ctx, { descricao: `Plantões ${mmaa(b.competencia)} · ${r.profissional}`, categoria: 'servicos',
                                            documento: `PLT-${b.competencia}`, valor: r.total, vencimento: b.vencimento, parcelas: 1, retencoes: b.retencoes });
    const { rows: [c] } = await db.query(
      `INSERT INTO duty_closings (tenant_id, professional_id, competence, total, shift_count, hours, due_date, payable_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [ctx.tenantId, r.profissional_id, b.competencia, r.total, r.plantoes, r.horas, b.vencimento, t.titulos[0].id, ator(ctx)]);
    await db.query(`UPDATE duty_shifts SET closing_id = $2 WHERE id = ANY($1::uuid[])`, [r.ids, c.id]);
    await audit(db, ctx, { entity: 'duty_closing', entityId: c.id, action: 'fechamento_plantoes', newStatus: 'fechado',
                           diff: { profissional: r.profissional, competencia: b.competencia, plantoes: r.plantoes, total: r.total } });
    fechamentos.push(c.id);
  }
  return { simulacao: false, competencia: b.competencia, resumo, fechamentos: (await listarFechamentos(db, { competencia: b.competencia })).fechamentos
    .filter((f: any) => fechamentos.includes(f.id)), ja_fechados: jaFechados };
}

export async function listarFechamentos(db: Db, q: z.infer<typeof fechamentosQuerySchema>) {
  const { rows } = await db.query(
    `SELECT c.id, c.competence AS competencia, p.name AS profissional, c.professional_id AS profissional_id, c.total::float AS total, c.shift_count AS plantoes,
            c.hours::float AS horas, to_char(c.due_date, 'YYYY-MM-DD') AS vencimento, c.status AS situacao, c.cancel_reason AS motivo_cancelamento,
            c.payable_id AS titulo_id, y.status AS titulo_situacao, c.created_by AS fechado_por, c.created_at AS fechado_em
       FROM duty_closings c JOIN professionals p ON p.id = c.professional_id LEFT JOIN payables y ON y.id = c.payable_id
      WHERE c.competence = $1 ORDER BY c.status, p.name`, [q.competencia]);
  return { competencia: q.competencia, fechamentos: rows };
}

export async function cancelarFechamento(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const { rows: [c] } = await db.query(
    `SELECT c.*, p.name AS profissional, y.status AS titulo_status FROM duty_closings c JOIN professionals p ON p.id = c.professional_id
       LEFT JOIN payables y ON y.id = c.payable_id WHERE c.id = $1 FOR UPDATE OF c`, [id]);
  if (!c) throw notFound('Fechamento de plantões');
  if (c.status === 'cancelado') throw new AppError(409, 'FECHAMENTO_CANCELADO', 'O fechamento já foi cancelado');
  if (c.titulo_status === 'pago') throw new AppError(409, 'PLANTOES_PAGOS', 'O título dos plantões já foi pago: lance a diferença no próximo mês');
  if (c.titulo_status === 'aberto') await cancelarTitulo(db, ctx, c.payable_id, { motivo: `Fechamento de plantões cancelado: ${b.motivo}`.slice(0, 300) });
  await db.query(`UPDATE duty_shifts SET closing_id = NULL WHERE closing_id = $1`, [id]);
  await db.query(`UPDATE duty_closings SET status = 'cancelado', cancel_reason = $2, canceled_by = $3, canceled_at = now() WHERE id = $1`, [id, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'duty_closing', entityId: id, action: 'fechamento_plantoes_cancelado', oldStatus: 'fechado', newStatus: 'cancelado', reason: b.motivo,
                         diff: { profissional: c.profissional, competencia: c.competence, total: Number(c.total) } });
  return (await listarFechamentos(db, { competencia: c.competence })).fechamentos.find((f: any) => f.id === id);
}
