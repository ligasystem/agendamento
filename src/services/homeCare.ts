/**
 * Home Care: atendimento domiciliar (ADR-050).
 *  - admissão HC-AAAA-NNNNNN (recepção): elegibilidade obrigatória (cuidador definido, domicílio com condições, termo
 *    de consentimento), complexidade, endereço, cuidador, médico responsável e plano de visitas por categoria; um paciente
 *    tem no máximo uma admissão em aberto; complexidade alta exige visitas de médico e de enfermeiro no plano;
 *  - agenda da semana: gera as visitas do plano para as admissões ativas, de segunda a domingo, sem duplicar o que já
 *    existe e sem dias passados ou anteriores ao início;
 *  - registro da visita (equipe): realizada com profissional, duração, evolução e intercorrência; não realizada com
 *    motivo; visita avulsa já realizada; nunca no futuro;
 *  - suspensão (internação hospitalar) e reativação; alta com motivo; ambas cancelam as visitas agendadas a partir de hoje;
 *  - insumos (farmácia): envio ao domicílio baixa o estoque disponível; devolução até o saldo no domicílio volta ao estoque;
 *  - painel: ativos por complexidade, semana (agendadas, realizadas, não realizadas, atrasadas), aderência ao plano nos
 *    últimos 28 dias, intercorrências dos últimos 7 dias e altas do mês por motivo.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : String(d).slice(0, 10));
const somaDias = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const diasEntre = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
const segundaDe = (d: string) => somaDias(d, -((new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7));
const num3 = (v: number) => Math.round(v * 1000) / 1000;

export const CATEGORIAS = ['medico', 'enfermeiro', 'tecnico_enfermagem', 'fisioterapia', 'fonoaudiologia', 'nutricao', 'psicologia'] as const;
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const data = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data AAAA-MM-DD');
const plano = z.array(z.object({ categoria: z.enum(CATEGORIAS), visitas_semana: z.number().int().min(0).max(7) })).min(1).max(7)
  .refine((p) => new Set(p.map((x) => x.categoria)).size === p.length, 'categoria repetida no plano');

export const admissaoSchema = z.object({
  paciente_id: z.string().uuid(),
  origem: z.enum(['alta_hospitalar', 'ambulatorio', 'pronto_atendimento', 'externo']),
  complexidade: z.enum(['baixa', 'media', 'alta']),
  endereco: texto(10, 300), regiao: texto(2, 80).optional(),
  cuidador: texto(3, 120), cuidador_telefone: texto(8, 30),
  medico: texto(3, 120), diagnostico: texto(3, 300), inicio: data.optional(),
  elegibilidade: z.object({ cuidador: z.boolean(), domicilio: z.boolean(), termo: z.boolean() }),
  plano,
});
export const planoSchema = z.object({ complexidade: z.enum(['baixa', 'media', 'alta']).optional(), plano });
export const semanaSchema = z.object({ semana: data.optional() });
export const registroSchema = z.discriminatedUnion('resultado', [
  z.object({ resultado: z.literal('realizada'), profissional: texto(3, 120), duracao_min: z.number().int().min(5).max(600), evolucao: texto(10, 4000),
             intercorrencia: texto(5, 1000).optional() }),
  z.object({ resultado: z.literal('nao_realizada'), motivo: z.enum(['paciente_ausente', 'paciente_internado', 'recusa', 'equipe_indisponivel', 'acesso', 'outros']),
             nota: texto(3, 1000).optional() }),
]);
export const avulsaSchema = z.object({ categoria: z.enum(CATEGORIAS), data, profissional: texto(3, 120), duracao_min: z.number().int().min(5).max(600),
                                       evolucao: texto(10, 4000), intercorrencia: texto(5, 1000).optional() });
export const motivoSchema = z.object({ motivo: texto(5, 1000) });
export const altaSchema = z.object({ motivo: z.enum(['melhora', 'obito', 'internacao_prolongada', 'mudanca', 'a_pedido', 'outros']), nota: texto(5, 2000) });
export const insumoSchema = z.object({ item_codigo: z.string().trim().min(1), quantidade: z.number().positive().max(1e6), nota: texto(3, 500).optional() });
export const listaSchema = z.object({ situacao: z.enum(['ativo', 'suspenso', 'alta', 'abertas', 'todos']).default('abertas') });
export const diaSchema = z.object({ data: data.optional() });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

function validarPlano(complexidade: string, p: z.infer<typeof plano>) {
  const v = (c: string) => p.find((x) => x.categoria === c)?.visitas_semana ?? 0;
  if (p.every((x) => x.visitas_semana === 0)) throw new AppError(422, 'PLANO_VAZIO', 'O plano precisa de ao menos uma visita por semana');
  if (complexidade === 'alta' && (!v('medico') || !v('enfermeiro')))
    throw new AppError(422, 'PLANO_INSUFICIENTE', 'Complexidade alta exige visitas de médico e de enfermeiro no plano');
}

async function admissao(db: Db, id: string, lock = false) {
  const { rows: [a] } = await db.query(`SELECT * FROM homecare_admissions WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!a) throw notFound('Admissão de home care');
  return a;
}

async function cancelarFuturas(db: Db, ctx: Ctx, admId: string, nota: string) {
  const { rowCount } = await db.query(
    `UPDATE homecare_visits SET status = 'cancelada', missed_note = $3, recorded_by = $4, recorded_at = now()
      WHERE admission_id = $1 AND status = 'agendada' AND scheduled_on >= $2::date`, [admId, hojeDe(ctx), nota, ator(ctx)]);
  return rowCount ?? 0;
}

// ------------------------------------------------------------------ admissão
export async function admitir(db: Db, ctx: Ctx, b: z.infer<typeof admissaoSchema>) {
  const hoje = hojeDe(ctx);
  const faltam = Object.entries({ cuidador: 'cuidador definido e treinado', domicilio: 'domicílio com condições (energia, água, acesso)', termo: 'termo de consentimento assinado' })
    .filter(([k]) => !b.elegibilidade[k as keyof typeof b.elegibilidade]).map(([, v]) => v);
  if (faltam.length) throw new AppError(422, 'NAO_ELEGIVEL', `Paciente não elegível ao home care: falta ${faltam.join('; ')}`);
  validarPlano(b.complexidade, b.plano);
  const inicio = b.inicio ?? hoje;
  if (inicio < somaDias(hoje, -30) || inicio > somaDias(hoje, 30)) throw new AppError(422, 'INICIO_INVALIDO', 'O início deve estar a até 30 dias de hoje');
  if (!(await db.query(`SELECT 1 FROM patients WHERE id = $1`, [b.paciente_id])).rowCount) throw notFound('Paciente');
  const { rows: [ab] } = await db.query(`SELECT code, status FROM homecare_admissions WHERE patient_id = $1 AND status <> 'alta'`, [b.paciente_id]);
  if (ab) throw new AppError(409, 'JA_EM_HOME_CARE', `O paciente já está na admissão ${ab.code} (${ab.status})`);
  const code = await contador(db, ctx, 'HC');
  const { rows: [a] } = await db.query(
    `INSERT INTO homecare_admissions (tenant_id, code, patient_id, origin, complexity, address, region, caregiver_name, caregiver_phone, physician, diagnosis, start_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [ctx.tenantId, code, b.paciente_id, b.origem, b.complexidade, b.endereco, b.regiao ?? null, b.cuidador, b.cuidador_telefone, b.medico, b.diagnostico, inicio, ator(ctx)]);
  for (const p of b.plano)
    await db.query(`INSERT INTO homecare_plan (tenant_id, admission_id, category, visits_per_week, updated_by) VALUES ($1,$2,$3,$4,$5)`,
                   [ctx.tenantId, a.id, p.categoria, p.visitas_semana, ator(ctx)]);
  await audit(db, ctx, { entity: 'homecare_admission', entityId: a.id, action: 'admissao', newStatus: 'ativo',
                         diff: { codigo: code, complexidade: b.complexidade, plano: b.plano } });
  return obter(db, ctx, a.id);
}

export async function ajustarPlano(db: Db, ctx: Ctx, id: string, b: z.infer<typeof planoSchema>) {
  const a = await admissao(db, id, true);
  if (a.status === 'alta') throw new AppError(409, 'ADMISSAO_ENCERRADA', `A admissão ${a.code} teve alta`);
  const { rows: atual } = await db.query(`SELECT category, visits_per_week FROM homecare_plan WHERE admission_id = $1`, [id]);
  const novo = new Map<string, number>(atual.map((x: any) => [x.category, x.visits_per_week]));
  for (const p of b.plano) novo.set(p.categoria, p.visitas_semana);
  const complexidade = b.complexidade ?? a.complexity;
  validarPlano(complexidade, [...novo].map(([categoria, visitas_semana]) => ({ categoria: categoria as any, visitas_semana })));
  for (const p of b.plano)
    await db.query(
      `INSERT INTO homecare_plan (tenant_id, admission_id, category, visits_per_week, updated_by) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (tenant_id, admission_id, category) DO UPDATE SET visits_per_week = EXCLUDED.visits_per_week, updated_by = EXCLUDED.updated_by`,
      [ctx.tenantId, id, p.categoria, p.visitas_semana, ator(ctx)]);
  if (complexidade !== a.complexity) await db.query(`UPDATE homecare_admissions SET complexity = $2 WHERE id = $1`, [id, complexidade]);
  await audit(db, ctx, { entity: 'homecare_admission', entityId: id, action: 'plano',
                         diff: { de: Object.fromEntries(atual.map((x: any) => [x.category, x.visits_per_week])), para: Object.fromEntries(novo),
                                 ...(complexidade !== a.complexity ? { complexidade: { de: a.complexity, para: complexidade } } : {}) } });
  return obter(db, ctx, id);
}

// ------------------------------------------------------------------ agenda da semana
/** Dias da semana (0 = segunda) para n visitas: espalhadas nos dias úteis até 5, sábado e domingo a partir de 6. */
export function diasDaSemana(n: number) {
  if (n <= 0) return [];
  if (n >= 6) return [0, 1, 2, 3, 4, 5, 6].slice(0, n);
  return Array.from({ length: n }, (_, i) => Math.floor((i * 5) / n));
}

export async function gerarSemana(db: Db, ctx: Ctx, b: z.infer<typeof semanaSchema>) {
  const hoje = hojeDe(ctx);
  const seg = segundaDe(b.semana ?? hoje);
  if (seg < segundaDe(hoje)) throw new AppError(422, 'SEMANA_PASSADA', 'Só é possível gerar a agenda da semana atual ou das próximas');
  if (seg > somaDias(segundaDe(hoje), 28)) throw new AppError(422, 'SEMANA_DISTANTE', 'Gere a agenda com até 4 semanas de antecedência');
  const dom = somaDias(seg, 6);
  const { rows: planos } = await db.query(
    `SELECT p.admission_id, p.category, p.visits_per_week, a.start_date, a.code FROM homecare_plan p
       JOIN homecare_admissions a ON a.id = p.admission_id WHERE a.status = 'ativo' AND p.visits_per_week > 0 ORDER BY a.code, p.category`);
  const { rows: existentes } = await db.query(
    `SELECT admission_id, category, scheduled_on::text AS dia FROM homecare_visits WHERE scheduled_on BETWEEN $1 AND $2 AND status <> 'cancelada'`, [seg, dom]);
  let criadas = 0; const admissoes = new Set<string>();
  for (const p of planos) {
    const ja = existentes.filter((e: any) => e.admission_id === p.admission_id && e.category === p.category);
    const usados = new Set(ja.map((e: any) => e.dia));
    let faltam = p.visits_per_week - ja.length;
    const candidatos = [...diasDaSemana(p.visits_per_week), 0, 1, 2, 3, 4, 5, 6].map((d) => somaDias(seg, d));
    for (const dia of candidatos) {
      if (faltam <= 0) break;
      if (usados.has(dia) || dia < hoje || dia < ymd(p.start_date)!) continue;
      await db.query(`INSERT INTO homecare_visits (tenant_id, admission_id, category, scheduled_on, created_by) VALUES ($1,$2,$3,$4,$5)`,
                     [ctx.tenantId, p.admission_id, p.category, dia, ator(ctx)]);
      usados.add(dia); faltam--; criadas++; admissoes.add(p.code);
    }
  }
  await audit(db, ctx, { entity: 'homecare_schedule', entityId: seg, action: 'gerar_semana', diff: { semana: seg, visitas: criadas } });
  return { semana: seg, ate: dom, visitas_criadas: criadas, admissoes: [...admissoes] };
}

// ------------------------------------------------------------------ visitas
async function visita(db: Db, id: string) {
  const { rows: [v] } = await db.query(`SELECT * FROM homecare_visits WHERE id = $1 FOR UPDATE`, [id]);
  if (!v) throw notFound('Visita');
  return v;
}

export async function registrar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof registroSchema>) {
  const v = await visita(db, id);
  if (v.status !== 'agendada') throw new AppError(409, 'VISITA_JA_REGISTRADA', `A visita está ${v.status}`);
  const a = await admissao(db, v.admission_id, true);
  let aviso: string | null = null;
  if (b.resultado === 'realizada') {
    if (ymd(v.scheduled_on)! > hojeDe(ctx)) throw new AppError(422, 'VISITA_FUTURA', `A visita é de ${ymd(v.scheduled_on)}: registre no dia`);
    if (a.status !== 'ativo') throw new AppError(409, 'ADMISSAO_NAO_ATIVA', `A admissão ${a.code} está ${a.status}`);
    await db.query(
      `UPDATE homecare_visits SET status = 'realizada', professional = $2, duration_min = $3, notes = $4, intercurrence = $5, intercurrence_note = $6,
              recorded_by = $7, recorded_at = now() WHERE id = $1`,
      [id, b.profissional, b.duracao_min, b.evolucao, !!b.intercorrencia, b.intercorrencia ?? null, ator(ctx)]);
  } else {
    await db.query(`UPDATE homecare_visits SET status = 'nao_realizada', missed_reason = $2, missed_note = $3, recorded_by = $4, recorded_at = now() WHERE id = $1`,
                   [id, b.motivo, b.nota ?? null, ator(ctx)]);
    if (b.motivo === 'paciente_internado' && a.status === 'ativo') aviso = 'Paciente internado: suspenda a admissão para cancelar as próximas visitas';
  }
  await audit(db, ctx, { entity: 'homecare_admission', entityId: a.id, action: 'visita', oldStatus: 'agendada', newStatus: b.resultado,
                         diff: { visita: id, categoria: v.category, dia: ymd(v.scheduled_on), ...(b.resultado === 'nao_realizada' ? { motivo: b.motivo } : { intercorrencia: !!b.intercorrencia }) } });
  return { ...(await obter(db, ctx, a.id)), aviso };
}

export async function avulsa(db: Db, ctx: Ctx, admId: string, b: z.infer<typeof avulsaSchema>) {
  const a = await admissao(db, admId, true);
  if (a.status !== 'ativo') throw new AppError(409, 'ADMISSAO_NAO_ATIVA', `A admissão ${a.code} está ${a.status}`);
  if (b.data > hojeDe(ctx)) throw new AppError(422, 'VISITA_FUTURA', 'Visita avulsa é registrada depois de feita');
  if (b.data < ymd(a.start_date)!) throw new AppError(422, 'ANTES_DO_INICIO', `A admissão começou em ${ymd(a.start_date)}`);
  const { rows: [v] } = await db.query(
    `INSERT INTO homecare_visits (tenant_id, admission_id, category, scheduled_on, unscheduled, status, professional, duration_min, notes, intercurrence, intercurrence_note,
                                  recorded_by, recorded_at, created_by)
     VALUES ($1,$2,$3,$4,true,'realizada',$5,$6,$7,$8,$9,$10,now(),$10) RETURNING id`,
    [ctx.tenantId, admId, b.categoria, b.data, b.profissional, b.duracao_min, b.evolucao, !!b.intercorrencia, b.intercorrencia ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'homecare_admission', entityId: admId, action: 'visita_avulsa', diff: { visita: v.id, categoria: b.categoria, dia: b.data, intercorrencia: !!b.intercorrencia } });
  return obter(db, ctx, admId);
}

export async function cancelarVisita(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const v = await visita(db, id);
  if (v.status !== 'agendada') throw new AppError(409, 'VISITA_JA_REGISTRADA', `A visita está ${v.status}`);
  await db.query(`UPDATE homecare_visits SET status = 'cancelada', missed_note = $2, recorded_by = $3, recorded_at = now() WHERE id = $1`, [id, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'homecare_admission', entityId: v.admission_id, action: 'visita_cancelada', reason: b.motivo, diff: { visita: id, dia: ymd(v.scheduled_on) } });
  return obter(db, ctx, v.admission_id);
}

export async function agendaDoDia(db: Db, ctx: Ctx, q: z.infer<typeof diaSchema>) {
  const dia = q.data ?? hojeDe(ctx);
  const { rows } = await db.query(
    `SELECT v.id, v.category, v.status, v.unscheduled, v.professional, v.intercurrence, v.missed_reason, a.id AS adm_id, a.code, a.address, a.region, a.complexity,
            a.caregiver_name, a.caregiver_phone, pt.name AS patient_name
       FROM homecare_visits v JOIN homecare_admissions a ON a.id = v.admission_id JOIN patients pt ON pt.id = a.patient_id
      WHERE v.scheduled_on = $1 ORDER BY a.region NULLS LAST, a.code, v.category`, [dia]);
  return { data: dia, visitas: rows.map((r: any) => ({ id: r.id, categoria: r.category, situacao: r.status, avulsa: r.unscheduled, profissional: r.professional,
    intercorrencia: r.intercurrence, motivo: r.missed_reason,
    admissao: { id: r.adm_id, codigo: r.code, paciente: r.patient_name, endereco: r.address, regiao: r.region, complexidade: r.complexity,
                cuidador: r.caregiver_name, cuidador_telefone: r.caregiver_phone } })) };
}

// ------------------------------------------------------------------ suspensão e alta
export async function suspender(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const a = await admissao(db, id, true);
  if (a.status !== 'ativo') throw new AppError(409, 'ADMISSAO_NAO_ATIVA', `A admissão ${a.code} está ${a.status}`);
  await db.query(`UPDATE homecare_admissions SET status = 'suspenso', suspended_reason = $2, suspended_at = now() WHERE id = $1`, [id, b.motivo]);
  const canceladas = await cancelarFuturas(db, ctx, id, `Suspensão: ${b.motivo}`);
  await audit(db, ctx, { entity: 'homecare_admission', entityId: id, action: 'suspensao', oldStatus: 'ativo', newStatus: 'suspenso', reason: b.motivo, diff: { visitas_canceladas: canceladas } });
  return { ...(await obter(db, ctx, id)), visitas_canceladas: canceladas };
}

export async function reativar(db: Db, ctx: Ctx, id: string) {
  const a = await admissao(db, id, true);
  if (a.status !== 'suspenso') throw new AppError(409, 'ADMISSAO_NAO_SUSPENSA', `A admissão ${a.code} está ${a.status}`);
  await db.query(`UPDATE homecare_admissions SET status = 'ativo', suspended_reason = NULL, suspended_at = NULL WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'homecare_admission', entityId: id, action: 'reativacao', oldStatus: 'suspenso', newStatus: 'ativo', diff: { suspensa_por: a.suspended_reason } });
  return obter(db, ctx, id);
}

export async function darAlta(db: Db, ctx: Ctx, id: string, b: z.infer<typeof altaSchema>) {
  const a = await admissao(db, id, true);
  if (a.status === 'alta') throw new AppError(409, 'ADMISSAO_ENCERRADA', `A admissão ${a.code} já teve alta`);
  const canceladas = await cancelarFuturas(db, ctx, id, `Alta: ${b.motivo}`);
  await db.query(`UPDATE homecare_admissions SET status = 'alta', discharge_reason = $2, discharge_note = $3, discharged_by = $4, discharged_at = now() WHERE id = $1`,
                 [id, b.motivo, b.nota, ator(ctx)]);
  await audit(db, ctx, { entity: 'homecare_admission', entityId: id, action: 'alta', oldStatus: a.status, newStatus: 'alta', reason: b.nota, diff: { motivo: b.motivo, visitas_canceladas: canceladas } });
  const p = await obter(db, ctx, id);
  return { ...p, visitas_canceladas: canceladas,
           aviso: p.insumos_no_domicilio.length ? `Recolher do domicílio: ${p.insumos_no_domicilio.map((i: any) => `${i.saldo} ${i.unidade} de ${i.nome}`).join(', ')}` : null };
}

// ------------------------------------------------------------------ insumos
async function itemPorCodigo(db: Db, codigo: string) {
  const { rows: [i] } = await db.query(`SELECT * FROM inventory_items WHERE code = $1 AND active FOR UPDATE`, [codigo]);
  if (!i) throw new AppError(404, 'ITEM_NAO_ENCONTRADO', `Item de estoque ${codigo} não encontrado`);
  return i;
}

async function saldoNoDomicilio(db: Db, admId: string, itemId: string) {
  const { rows: [s] } = await db.query(
    `SELECT coalesce(sum(CASE kind WHEN 'envio' THEN quantity ELSE -quantity END), 0) AS saldo FROM homecare_supplies WHERE admission_id = $1 AND inventory_item_id = $2`, [admId, itemId]);
  return Number(s.saldo);
}

export async function enviarInsumo(db: Db, ctx: Ctx, admId: string, b: z.infer<typeof insumoSchema>) {
  const a = await admissao(db, admId, true);
  if (a.status === 'alta') throw new AppError(409, 'ADMISSAO_ENCERRADA', `A admissão ${a.code} teve alta`);
  const i = await itemPorCodigo(db, b.item_codigo);
  const disponivel = Number(i.quantity_on_hand) - Number(i.quantity_reserved);
  if (b.quantidade > disponivel)
    throw new AppError(409, 'ESTOQUE_INSUFICIENTE', `${i.name}: disponível ${num3(Math.max(0, disponivel))} ${i.unit} (o restante está reservado para agendamentos)`);
  await db.query(`UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - $2 WHERE id = $1`, [i.id, b.quantidade]);
  await db.query(`INSERT INTO inventory_movements (tenant_id, inventory_item_id, type, quantity, actor, note) VALUES ($1,$2,'baixa',$3,$4,$5)`,
                 [ctx.tenantId, i.id, b.quantidade, ctx.actorName, `Home care ${a.code}: envio ao domicílio${b.nota ? ` (${b.nota})` : ''}`]);
  await db.query(`INSERT INTO homecare_supplies (tenant_id, admission_id, inventory_item_id, kind, quantity, note, created_by) VALUES ($1,$2,$3,'envio',$4,$5,$6)`,
                 [ctx.tenantId, admId, i.id, b.quantidade, b.nota ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'homecare_admission', entityId: admId, action: 'insumo_envio', diff: { item: i.code, quantidade: b.quantidade } });
  const restante = disponivel - b.quantidade;
  return { ...(await obter(db, ctx, admId)), aviso: restante < Number(i.min_stock) ? `${i.name} abaixo do estoque mínimo (${num3(restante)} ${i.unit})` : null };
}

export async function devolverInsumo(db: Db, ctx: Ctx, admId: string, b: z.infer<typeof insumoSchema>) {
  const a = await admissao(db, admId, true);
  const i = await itemPorCodigo(db, b.item_codigo);
  const saldo = await saldoNoDomicilio(db, admId, i.id);
  if (b.quantidade > saldo + 1e-9) throw new AppError(422, 'DEVOLUCAO_ACIMA_DO_ENVIADO', `No domicílio há ${num3(saldo)} ${i.unit} de ${i.name}`);
  await db.query(`UPDATE inventory_items SET quantity_on_hand = quantity_on_hand + $2 WHERE id = $1`, [i.id, b.quantidade]);
  await db.query(`INSERT INTO inventory_movements (tenant_id, inventory_item_id, type, quantity, actor, note) VALUES ($1,$2,'entrada',$3,$4,$5)`,
                 [ctx.tenantId, i.id, b.quantidade, ctx.actorName, `Home care ${a.code}: devolução do domicílio${b.nota ? ` (${b.nota})` : ''}`]);
  await db.query(`INSERT INTO homecare_supplies (tenant_id, admission_id, inventory_item_id, kind, quantity, note, created_by) VALUES ($1,$2,$3,'devolucao',$4,$5,$6)`,
                 [ctx.tenantId, admId, i.id, b.quantidade, b.nota ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'homecare_admission', entityId: admId, action: 'insumo_devolucao', diff: { item: i.code, quantidade: b.quantidade } });
  return obter(db, ctx, admId);
}

// ------------------------------------------------------------------ consulta
/** Aderência ao plano nos últimos 28 dias (ou desde o início): visitas realizadas ÷ esperadas pelo plano atual; só a partir de 7 dias de atendimento. */
function aderencia(plano: any[], realizadas: Record<string, number>, dias: number) {
  return plano.filter((p) => p.visits_per_week > 0).map((p) => {
    const esperadas = Math.round((p.visits_per_week * dias) / 7);
    const feitas = realizadas[p.category] ?? 0;
    return { categoria: p.category, visitas_semana: p.visits_per_week, esperadas, realizadas: feitas,
             pct: dias >= 7 && esperadas > 0 ? Math.round((feitas / esperadas) * 1000) / 10 : null };
  });
}

export async function obter(db: Db, ctx: Ctx, id: string) {
  const [x] = await admissoesView(db, ctx, [id]);
  if (!x) throw notFound('Admissão de home care');
  return x;
}

/** Admissões completas em 5 consultas, para qualquer número de admissões (cada ida ao banco custa ~90 ms em produção). */
async function admissoesView(db: Db, ctx: Ctx, ids: string[]) {
  if (!ids.length) return [];
  const hoje = hojeDe(ctx);
  const { rows: as } = await db.query(
    `SELECT a.*, pt.name AS patient_name, pt.medical_record FROM homecare_admissions a JOIN patients pt ON pt.id = a.patient_id WHERE a.id = ANY($1::uuid[])`, [ids]);
  const janela = new Map(as.map((a: any) => {
    const ini = ymd(a.start_date)!;
    const fim = a.status === 'alta' ? new Date(a.discharged_at).toLocaleDateString('sv-SE', { timeZone: ctx.timezone }) : hoje;
    return [a.id, { ini, fim, desde: [ini, somaDias(fim, -27)].sort()[1] }];
  }));
  const ws = [...janela.entries()];
  const [{ rows: planos }, { rows: rss }, { rows: vss }, { rows: inss }] = [
    await db.query(`SELECT admission_id, category, visits_per_week FROM homecare_plan WHERE admission_id = ANY($1::uuid[]) ORDER BY category`, [ids]),
    await db.query(
      `SELECT v.admission_id, v.category, count(*)::int AS n FROM homecare_visits v
         JOIN unnest($1::uuid[], $2::date[], $3::date[]) AS j(id, desde, fim) ON j.id = v.admission_id
        WHERE v.status = 'realizada' AND v.scheduled_on BETWEEN j.desde AND j.fim GROUP BY v.admission_id, v.category`,
      [ws.map(([i]) => i), ws.map(([, w]) => w.desde), ws.map(([, w]) => w.fim)]),
    await db.query(`SELECT * FROM homecare_visits WHERE admission_id = ANY($1::uuid[]) AND scheduled_on >= $2::date - 60 ORDER BY scheduled_on DESC, category`, [ids, hoje]),
    await db.query(
      `SELECT s.*, i.code, i.name, i.unit FROM homecare_supplies s JOIN inventory_items i ON i.id = s.inventory_item_id WHERE s.admission_id = ANY($1::uuid[]) ORDER BY s.created_at DESC`, [ids]),
  ];
  const porId = new Map(as.map((a: any) => [a.id, a]));
  const de = (rows: any[], id: string) => rows.filter((r) => r.admission_id === id);
  return ids.filter((i) => porId.has(i)).map((i) => admissaoView(porId.get(i), hoje, janela.get(i)!, de(planos, i), de(rss, i), de(vss, i), de(inss, i)));
}

function admissaoView(a: any, hoje: string, w: { ini: string; fim: string; desde: string }, plano: any[], rs: any[], vs: any[], ins: any[]) {
  const { ini, fim, desde } = w;
  const dias = Math.max(0, diasEntre(desde, fim) + 1);
  const saldos = new Map<string, any>();
  for (const s of ins) {
    const x = saldos.get(s.code) ?? { codigo: s.code, nome: s.name, unidade: s.unit, enviado: 0, devolvido: 0, saldo: 0 };
    x[s.kind === 'envio' ? 'enviado' : 'devolvido'] += Number(s.quantity); x.saldo = num3(x.enviado - x.devolvido);
    saldos.set(s.code, x);
  }
  return {
    id: a.id, codigo: a.code, paciente: { id: a.patient_id, nome: a.patient_name, prontuario: a.medical_record },
    origem: a.origin, complexidade: a.complexity, endereco: a.address, regiao: a.region, cuidador: a.caregiver_name, cuidador_telefone: a.caregiver_phone,
    medico: a.physician, diagnostico: a.diagnosis, inicio: ini, dias_em_atendimento: diasEntre(ini, fim) + 1, situacao: a.status,
    suspensao: a.status === 'suspenso' ? { motivo: a.suspended_reason, em: a.suspended_at } : null,
    alta: a.status === 'alta' ? { motivo: a.discharge_reason, nota: a.discharge_note, por: a.discharged_by, em: a.discharged_at } : null,
    plano: plano.map((p: any) => ({ categoria: p.category, visitas_semana: p.visits_per_week })),
    aderencia: { desde, dias, categorias: aderencia(plano, Object.fromEntries(rs.map((r: any) => [r.category, r.n])), dias) },
    visitas: vs.map((v: any) => ({ id: v.id, categoria: v.category, data: ymd(v.scheduled_on), avulsa: v.unscheduled, situacao: v.status, atrasada: v.status === 'agendada' && ymd(v.scheduled_on)! < hoje,
      profissional: v.professional, duracao_min: v.duration_min, evolucao: v.notes, intercorrencia: v.intercurrence ? v.intercurrence_note : null,
      motivo: v.missed_reason, nota: v.missed_note, registrada_por: v.recorded_by })),
    insumos_no_domicilio: [...saldos.values()].filter((x) => x.saldo > 0),
    insumos: ins.map((s: any) => ({ id: s.id, tipo: s.kind, item: { codigo: s.code, nome: s.name, unidade: s.unit }, quantidade: Number(s.quantity), nota: s.note, por: s.created_by, em: s.created_at })),
    admitido_por: a.created_by,
  };
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(
    `SELECT id FROM homecare_admissions WHERE ($1 = 'todos' OR ($1 = 'abertas' AND status <> 'alta') OR status = $1)
      ORDER BY status = 'alta', CASE complexity WHEN 'alta' THEN 0 WHEN 'media' THEN 1 ELSE 2 END, code DESC LIMIT 200`, [q.situacao]);
  const admissoes = [];
  for (const { visitas, insumos: _i, ...x } of await admissoesView(db, ctx, rows.map((r: any) => r.id))) {
    const cats = x.aderencia.categorias.filter((c) => c.esperadas > 0);
    const esperadas = cats.reduce((s, c) => s + c.esperadas, 0), feitas = cats.reduce((s, c) => s + Math.min(c.realizadas, c.esperadas), 0);
    admissoes.push({ ...x, aderencia_pct: x.aderencia.dias >= 7 && esperadas > 0 ? Math.round((feitas / esperadas) * 1000) / 10 : null,
                     proxima_visita: visitas.filter((v) => v.situacao === 'agendada' && !v.atrasada).map((v) => v.data).sort()[0] ?? null,
                     visitas_atrasadas: visitas.filter((v) => v.atrasada).length });
  }
  return { admissoes };
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const seg = segundaDe(hoje), dom = somaDias(seg, 6);
  const { admissoes } = await listar(db, ctx, { situacao: 'abertas' });
  const ativos = admissoes.filter((a) => a.situacao === 'ativo');
  // indicadores numa ida ao banco: cada bloco é uma subconsulta (linha ou lista em JSON)
  const { rows: [k] } = await db.query(
    `SELECT
       (SELECT row_to_json(x) FROM (
          SELECT count(*) FILTER (WHERE status <> 'cancelada')::int AS previstas, count(*) FILTER (WHERE status = 'realizada')::int AS realizadas,
                 count(*) FILTER (WHERE status = 'nao_realizada')::int AS nao_realizadas, count(*) FILTER (WHERE status = 'agendada' AND scheduled_on < $3)::int AS atrasadas,
                 count(*) FILTER (WHERE status = 'agendada' AND scheduled_on = $3)::int AS hoje
            FROM homecare_visits WHERE scheduled_on BETWEEN $1 AND $2) x) AS sem,
       (SELECT count(*)::int FROM homecare_visits WHERE status = 'agendada' AND scheduled_on < $3) AS atrasadas,
       (SELECT COALESCE(json_agg(x ORDER BY x.n DESC), '[]') FROM (
          SELECT missed_reason AS motivo, count(*)::int AS n FROM homecare_visits WHERE status = 'nao_realizada' AND scheduled_on > $3::date - 28 GROUP BY 1) x) AS motivos,
       (SELECT COALESCE(json_agg(x ORDER BY x.data DESC), '[]') FROM (
          SELECT v.id, v.scheduled_on::text AS data, v.category, v.intercurrence_note, v.professional, a.id AS adm_id, a.code, pt.name
            FROM homecare_visits v JOIN homecare_admissions a ON a.id = v.admission_id JOIN patients pt ON pt.id = a.patient_id
           WHERE v.intercurrence AND v.scheduled_on > $3::date - 7) x) AS inter,
       (SELECT COALESCE(json_agg(x ORDER BY x.n DESC), '[]') FROM (
          SELECT discharge_reason AS motivo, count(*)::int AS n FROM homecare_admissions
           WHERE status = 'alta' AND date_trunc('month', discharged_at AT TIME ZONE $4) = date_trunc('month', $3::date) GROUP BY 1) x) AS altas,
       (SELECT count(*)::int FROM homecare_admissions a WHERE a.status = 'ativo'
           AND EXISTS (SELECT 1 FROM homecare_plan p WHERE p.admission_id = a.id AND p.visits_per_week > 0)
           AND NOT EXISTS (SELECT 1 FROM homecare_visits v WHERE v.admission_id = a.id AND v.scheduled_on BETWEEN $1 AND $2)) AS sem_agenda`,
    [seg, dom, hoje, ctx.timezone]);
  const { sem, motivos, inter, altas } = k, atr = { n: k.atrasadas }, sem_agenda = { n: k.sem_agenda };
  return {
    ativos: ativos.length, suspensos: admissoes.filter((a) => a.situacao === 'suspenso').length,
    por_complexidade: { alta: ativos.filter((a) => a.complexidade === 'alta').length, media: ativos.filter((a) => a.complexidade === 'media').length,
                        baixa: ativos.filter((a) => a.complexidade === 'baixa').length },
    semana: { de: seg, ate: dom, ...sem, admissoes_sem_agenda: sem_agenda.n }, visitas_atrasadas: atr.n,
    nao_realizadas_28_dias: motivos,
    aderencia_baixa: ativos.filter((a) => a.aderencia_pct != null && a.aderencia_pct < 80 && a.aderencia.dias >= 7)
      .map((a) => ({ id: a.id, codigo: a.codigo, paciente: a.paciente.nome, aderencia_pct: a.aderencia_pct })),
    intercorrencias_7_dias: inter.map((r: any) => ({ visita: r.id, data: r.data, categoria: r.category, nota: r.intercurrence_note, profissional: r.professional,
                                                     admissao: { id: r.adm_id, codigo: r.code, paciente: r.name } })),
    altas_no_mes: altas,
  };
}
