/**
 * Hemodiálise: programa de diálise crônica (ADR-051).
 *  - máquinas (admin): código, modelo, série e dedicação (comum ou exclusiva HBV); situação ativa, manutenção ou inativa;
 *    o estado operacional vem das sessões: em uso, aguardando desinfecção ou disponível;
 *  - programa HD-AAAA-NNNNNN (recepção): nefrologista, acesso vascular, peso seco, prescrição (sessões, duração, Qb, Qd,
 *    heparina), escala (seg-qua-sex ou ter-qui-sáb) e turno, sorologia (HBsAg, anti-HCV, anti-HIV) de no máximo 90 dias;
 *  - sessão (equipe): só no dia; máquina ativa, livre e desinfetada; HBsAg reagente só em máquina HBV e não reagente nunca
 *    nela; meta de UF = peso pré − peso seco; avisos de ganho interdialítico acima de 4% do peso seco, taxa de UF acima de
 *    13 mL/kg/h, sorologia vencida e sessão fora da escala; fim com peso e PA pós, duração, intercorrências; interrupção com
 *    motivo; falta com motivo; desinfecção da máquina (térmica, química, termoquímica) libera a próxima sessão;
 *  - exames mensais na sessão de coleta: URR = 1 − ureia pós/pré; Kt/V de Daugirdas (2ª geração) com duração, UF e peso pós;
 *  - painel: escala do dia, máquinas por estado, sorologia vencida ou vencendo, adequação (Kt/V ≥ 1,2, URR ≥ 65%), Hb,
 *    fósforo e albumina fora da meta, cateter há mais de 90 dias, intercorrências e faltas em 30 dias.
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
const diaSemana = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDay();
const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;

export const VALIDADE_SOROLOGIA = 90;
export const ESCALAS: Record<string, number[]> = { seg_qua_sex: [1, 3, 5], ter_qui_sab: [2, 4, 6] };
export const COMPLICACOES = ['hipotensao', 'caibras', 'nauseas_vomitos', 'cefaleia', 'febre_calafrios', 'dor_toracica', 'arritmia',
                             'coagulacao_sistema', 'sangramento_acesso', 'disfuncao_acesso', 'hipertensao'] as const;
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const data = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data AAAA-MM-DD');
const pa = z.string().trim().regex(/^\d{2,3}x\d{2,3}$/, 'PA no formato 120x80');
const peso = z.number().min(20).max(250).refine((v) => Math.abs(v * 10 - Math.round(v * 10)) < 1e-6, 'peso com 1 casa decimal');
const res = z.enum(['reagente', 'nao_reagente']);

export const maquinaSchema = z.object({ codigo: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9\-]{0,19}$/, 'use letras, números ou hífen'),
                                       modelo: texto(2, 80), serie: texto(2, 60), dedicada: z.enum(['comum', 'hbv']).default('comum') });
export const maquinaSituacaoSchema = z.object({ situacao: z.enum(['ativa', 'manutencao', 'inativa']), nota: texto(5, 500) });
const prescricao = {
  peso_seco: peso, sessoes_semana: z.number().int().min(1).max(6).default(3), duracao_min: z.number().int().min(120).max(480).default(240),
  fluxo_sangue: z.number().int().min(150).max(500), fluxo_dialisato: z.number().int().min(300).max(800).default(500), heparina_ui: z.number().int().min(0).max(20000).default(0),
  escala: z.enum(['seg_qua_sex', 'ter_qui_sab']), turno: z.number().int().min(1).max(3),
};
const sorologia = { hbsag: res, anti_hcv: res, anti_hiv: res, data_sorologia: data };
export const programaSchema = z.object({
  paciente_id: z.string().uuid(), nefrologista: texto(3, 120),
  acesso: z.enum(['fav', 'protese', 'cateter_tunelizado', 'cateter_temporario']), acesso_desde: data, inicio: data.optional(),
  ...prescricao, ...sorologia,
});
export const prescricaoSchema = z.object({
  peso_seco: peso.optional(), sessoes_semana: prescricao.sessoes_semana.optional(), duracao_min: prescricao.duracao_min.optional(),
  fluxo_sangue: prescricao.fluxo_sangue.optional(), fluxo_dialisato: prescricao.fluxo_dialisato.optional(), heparina_ui: prescricao.heparina_ui.optional(),
  escala: prescricao.escala.optional(), turno: prescricao.turno.optional(),
  acesso: z.enum(['fav', 'protese', 'cateter_tunelizado', 'cateter_temporario']).optional(), acesso_desde: data.optional(),
  nefrologista: texto(3, 120).optional(), motivo: texto(5, 500),
}).refine((b) => Object.keys(b).some((k) => k !== 'motivo'), 'nada para alterar').refine((b) => !b.acesso === !b.acesso_desde, 'informe o acesso e a data juntos');
export const sorologiaSchema = z.object(sorologia);
export const encerrarSchema = z.object({ situacao: z.enum(['transferido', 'transplantado', 'obito', 'alta']), nota: texto(5, 1000) });
export const inicioSchema = z.object({ programa_id: z.string().uuid(), maquina_id: z.string().uuid(), peso_pre: peso, pa_pre: pa });
export const fimSchema = z.object({ peso_pos: peso, pa_pos: pa, duracao_min: z.number().int().min(0).max(600), intercorrencias: z.array(z.enum(COMPLICACOES)).max(11).default([]),
                                    observacoes: texto(3, 2000).optional(), interrupcao: texto(5, 500).optional() })
  .refine((b) => new Set(b.intercorrencias).size === b.intercorrencias.length, 'intercorrência repetida');
export const desinfeccaoSchema = z.object({ metodo: z.enum(['termica', 'quimica', 'termoquimica']) });
export const faltaSchema = z.object({ programa_id: z.string().uuid(), data: data.optional(), motivo: texto(3, 500) });
export const exameSchema = z.object({ sessao_id: z.string().uuid(), ureia_pre: z.number().positive().max(500), ureia_pos: z.number().positive().max(500),
                                      hemoglobina: z.number().min(2).max(25).optional(), albumina: z.number().min(0.5).max(7).optional(),
                                      fosforo: z.number().min(0.5).max(20).optional(), potassio: z.number().min(1).max(10).optional() });
export const diaSchema = z.object({ data: data.optional() });
export const listaSchema = z.object({ situacao: z.enum(['ativo', 'encerrados', 'todos']).default('ativo') });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

/** Kt/V de Daugirdas (2ª geração): −ln(R − 0,008·t) + (4 − 3,5·R) · UF/P, com t em horas, UF em litros e P = peso pós em kg. */
export function ktvDaugirdas(ureiaPre: number, ureiaPos: number, horas: number, ufLitros: number, pesoPos: number) {
  const R = ureiaPos / ureiaPre;
  const arg = R - 0.008 * horas;
  if (arg <= 0) return null;
  return r2(-Math.log(arg) + (4 - 3.5 * R) * (ufLitros / pesoPos));
}
const taxaUf = (ufMl: number, pesoSeco: number, minutos: number) => (minutos > 0 ? r1(ufMl / pesoSeco / (minutos / 60)) : null);

// ------------------------------------------------------------------ máquinas
async function estadoMaquinas(db: Db) {
  const { rows } = await db.query(
    `SELECT m.*, (SELECT s.id FROM dialysis_sessions s WHERE s.machine_id = m.id AND s.status = 'em_andamento') AS sessao_aberta,
            (SELECT s.id FROM dialysis_sessions s WHERE s.machine_id = m.id AND s.status IN ('concluida','interrompida') AND s.disinfected_at IS NULL
              ORDER BY s.finished_at DESC LIMIT 1) AS sem_desinfeccao,
            (SELECT max(s.disinfected_at) FROM dialysis_sessions s WHERE s.machine_id = m.id) AS ultima_desinfeccao,
            (SELECT count(*)::int FROM dialysis_sessions s WHERE s.machine_id = m.id AND s.session_date > (now() AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date - 30) AS sessoes_30_dias
       FROM dialysis_machines m ORDER BY m.status = 'inativa', m.dedicated DESC, m.code`);
  return rows.map((m: any) => ({
    id: m.id, codigo: m.code, modelo: m.model, serie: m.serial, dedicada: m.dedicated, situacao: m.status, nota: m.status_note,
    estado: m.status !== 'ativa' ? m.status : m.sessao_aberta ? 'em_uso' : m.sem_desinfeccao ? 'aguardando_desinfeccao' : 'disponivel',
    sessao_aberta: m.sessao_aberta, sessao_sem_desinfeccao: m.sem_desinfeccao, ultima_desinfeccao: m.ultima_desinfeccao, sessoes_30_dias: m.sessoes_30_dias,
  }));
}

export async function listarMaquinas(db: Db) { return { maquinas: await estadoMaquinas(db) }; }

export async function criarMaquina(db: Db, ctx: Ctx, b: z.infer<typeof maquinaSchema>) {
  if ((await db.query(`SELECT 1 FROM dialysis_machines WHERE code = $1 OR serial = $2`, [b.codigo, b.serie])).rowCount)
    throw new AppError(409, 'MAQUINA_JA_EXISTE', 'Já existe máquina com este código ou número de série');
  const { rows: [m] } = await db.query(
    `INSERT INTO dialysis_machines (tenant_id, code, model, serial, dedicated, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [ctx.tenantId, b.codigo, b.modelo, b.serie, b.dedicada, ator(ctx)]);
  await audit(db, ctx, { entity: 'dialysis_machine', entityId: m.id, action: 'cadastro', diff: b });
  return (await estadoMaquinas(db)).find((x) => x.id === m.id);
}

export async function situacaoMaquina(db: Db, ctx: Ctx, id: string, b: z.infer<typeof maquinaSituacaoSchema>) {
  const { rows: [m] } = await db.query(`SELECT * FROM dialysis_machines WHERE id = $1 FOR UPDATE`, [id]);
  if (!m) throw notFound('Máquina');
  const atual = (await estadoMaquinas(db)).find((x) => x.id === id)!;
  if (b.situacao !== 'ativa' && atual.estado === 'em_uso') throw new AppError(409, 'MAQUINA_EM_USO', 'Há uma sessão em andamento nesta máquina');
  await db.query(`UPDATE dialysis_machines SET status = $2, status_note = $3 WHERE id = $1`, [id, b.situacao, b.nota]);
  await audit(db, ctx, { entity: 'dialysis_machine', entityId: id, action: 'situacao', oldStatus: m.status, newStatus: b.situacao, reason: b.nota });
  return (await estadoMaquinas(db)).find((x) => x.id === id);
}

// ------------------------------------------------------------------ programa
async function programa(db: Db, id: string, lock = false) {
  const { rows: [p] } = await db.query(`SELECT * FROM dialysis_patients WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!p) throw notFound('Paciente do programa de hemodiálise');
  return p;
}
const soroVence = (p: any) => somaDias(ymd(p.serology_date)!, VALIDADE_SOROLOGIA);

export async function inscrever(db: Db, ctx: Ctx, b: z.infer<typeof programaSchema>) {
  const hoje = hojeDe(ctx);
  if (b.data_sorologia > hoje) throw new AppError(422, 'DATA_FUTURA', 'A sorologia não pode ter data futura');
  if (diasEntre(b.data_sorologia, hoje) > VALIDADE_SOROLOGIA) throw new AppError(422, 'SOROLOGIA_VENCIDA', `A sorologia precisa ser dos últimos ${VALIDADE_SOROLOGIA} dias para entrar no programa`);
  if (b.acesso_desde > hoje) throw new AppError(422, 'DATA_FUTURA', 'A data do acesso não pode ser futura');
  const inicio = b.inicio ?? hoje;
  if (inicio < somaDias(hoje, -30) || inicio > somaDias(hoje, 30)) throw new AppError(422, 'INICIO_INVALIDO', 'O início deve estar a até 30 dias de hoje');
  if (b.sessoes_semana > 3) throw new AppError(422, 'SESSOES_ACIMA_DA_ESCALA', 'A escala tem 3 dias por semana: sessões extras são lançadas no dia');
  if (!(await db.query(`SELECT 1 FROM patients WHERE id = $1`, [b.paciente_id])).rowCount) throw notFound('Paciente');
  const { rows: [ja] } = await db.query(`SELECT code FROM dialysis_patients WHERE patient_id = $1 AND status = 'ativo'`, [b.paciente_id]);
  if (ja) throw new AppError(409, 'JA_NO_PROGRAMA', `O paciente já está no programa (${ja.code})`);
  const code = await contador(db, ctx, 'HD');
  const { rows: [p] } = await db.query(
    `INSERT INTO dialysis_patients (tenant_id, code, patient_id, nephrologist, access_type, access_since, dry_weight, sessions_per_week, duration_min, blood_flow,
                                    dialysate_flow, heparin_ui, schedule, shift, hbsag, anti_hcv, anti_hiv, serology_date, start_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
    [ctx.tenantId, code, b.paciente_id, b.nefrologista, b.acesso, b.acesso_desde, b.peso_seco, b.sessoes_semana, b.duracao_min, b.fluxo_sangue,
     b.fluxo_dialisato, b.heparina_ui, b.escala, b.turno, b.hbsag, b.anti_hcv, b.anti_hiv, b.data_sorologia, inicio, ator(ctx)]);
  await audit(db, ctx, { entity: 'dialysis_patient', entityId: p.id, action: 'inscricao', newStatus: 'ativo', diff: { codigo: code, escala: b.escala, turno: b.turno, hbsag: b.hbsag } });
  return obter(db, ctx, p.id);
}

export async function ajustarPrescricao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof prescricaoSchema>) {
  const p = await programa(db, id, true);
  if (p.status !== 'ativo') throw new AppError(409, 'PROGRAMA_ENCERRADO', `O programa ${p.code} está ${p.status}`);
  if (b.acesso_desde && b.acesso_desde > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'A data do acesso não pode ser futura');
  if ((b.sessoes_semana ?? 0) > 3) throw new AppError(422, 'SESSOES_ACIMA_DA_ESCALA', 'A escala tem 3 dias por semana: sessões extras são lançadas no dia');
  const map: Record<string, string> = { peso_seco: 'dry_weight', sessoes_semana: 'sessions_per_week', duracao_min: 'duration_min', fluxo_sangue: 'blood_flow',
    fluxo_dialisato: 'dialysate_flow', heparina_ui: 'heparin_ui', escala: 'schedule', turno: 'shift', acesso: 'access_type', acesso_desde: 'access_since', nefrologista: 'nephrologist' };
  const sets: string[] = [], vals: any[] = [id], diff: Record<string, any> = {};
  for (const [k, col] of Object.entries(map)) {
    const v = (b as any)[k];
    if (v === undefined) continue;
    const de = p[col] instanceof Date ? ymd(p[col].toISOString()) : typeof p[col] === 'string' && /^\d+(\.\d+)?$/.test(p[col]) ? Number(p[col]) : p[col];
    if (String(de) === String(v)) continue;
    vals.push(v); sets.push(`${col} = $${vals.length}`); diff[k] = { de, para: v };
  }
  if (!sets.length) throw new AppError(422, 'NADA_A_ALTERAR', 'Os valores informados são os atuais');
  await db.query(`UPDATE dialysis_patients SET ${sets.join(', ')} WHERE id = $1`, vals);
  await audit(db, ctx, { entity: 'dialysis_patient', entityId: id, action: 'prescricao', reason: b.motivo, diff });
  return obter(db, ctx, id);
}

export async function registrarSorologia(db: Db, ctx: Ctx, id: string, b: z.infer<typeof sorologiaSchema>) {
  const p = await programa(db, id, true);
  if (p.status !== 'ativo') throw new AppError(409, 'PROGRAMA_ENCERRADO', `O programa ${p.code} está ${p.status}`);
  if (b.data_sorologia > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'A sorologia não pode ter data futura');
  if (b.data_sorologia < ymd(p.serology_date)!) throw new AppError(422, 'SOROLOGIA_ANTERIOR', `Já há sorologia de ${ymd(p.serology_date)}`);
  const conversoes = (['hbsag', 'anti_hcv', 'anti_hiv'] as const).filter((k) => p[k] === 'nao_reagente' && b[k] === 'reagente');
  await db.query(`UPDATE dialysis_patients SET hbsag = $2, anti_hcv = $3, anti_hiv = $4, serology_date = $5 WHERE id = $1`, [id, b.hbsag, b.anti_hcv, b.anti_hiv, b.data_sorologia]);
  await audit(db, ctx, { entity: 'dialysis_patient', entityId: id, action: 'sorologia',
                         diff: { de: { hbsag: p.hbsag, anti_hcv: p.anti_hcv, anti_hiv: p.anti_hiv, data: ymd(p.serology_date) }, para: b, soroconversao: conversoes } });
  const nomes: Record<string, string> = { hbsag: 'HBsAg', anti_hcv: 'anti-HCV', anti_hiv: 'anti-HIV' };
  return { ...(await obter(db, ctx, id)),
           aviso: conversoes.length ? `Soroconversão: ${conversoes.map((c) => nomes[c]).join(', ')} reagente. Notifique a CCIH${conversoes.includes('hbsag') ? ' e passe a usar máquina dedicada HBV' : ''}.` : null };
}

export async function encerrar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarSchema>) {
  const p = await programa(db, id, true);
  if (p.status !== 'ativo') throw new AppError(409, 'PROGRAMA_ENCERRADO', `O programa ${p.code} já está ${p.status}`);
  if ((await db.query(`SELECT 1 FROM dialysis_sessions WHERE program_id = $1 AND status = 'em_andamento'`, [id])).rowCount)
    throw new AppError(409, 'SESSAO_EM_ANDAMENTO', 'Finalize a sessão em andamento antes');
  await db.query(`UPDATE dialysis_patients SET status = $2, closed_note = $3, closed_by = $4, closed_at = now() WHERE id = $1`, [id, b.situacao, b.nota, ator(ctx)]);
  await audit(db, ctx, { entity: 'dialysis_patient', entityId: id, action: 'encerramento', oldStatus: 'ativo', newStatus: b.situacao, reason: b.nota });
  return obter(db, ctx, id);
}

// ------------------------------------------------------------------ sessões
async function sessao(db: Db, id: string) {
  const { rows: [s] } = await db.query(`SELECT * FROM dialysis_sessions WHERE id = $1 FOR UPDATE`, [id]);
  if (!s) throw notFound('Sessão de hemodiálise');
  return s;
}

async function pesoPosAnterior(db: Db, programId: string, antesDe: string) {
  const { rows: [s] } = await db.query(
    `SELECT post_weight, session_date FROM dialysis_sessions WHERE program_id = $1 AND status IN ('concluida','interrompida') AND session_date < $2
      ORDER BY session_date DESC LIMIT 1`, [programId, antesDe]);
  return s ? { peso: Number(s.post_weight), data: ymd(s.session_date)! } : null;
}

export async function iniciar(db: Db, ctx: Ctx, b: z.infer<typeof inicioSchema>) {
  const hoje = hojeDe(ctx);
  const p = await programa(db, b.programa_id, true);
  if (p.status !== 'ativo') throw new AppError(409, 'PROGRAMA_ENCERRADO', `O programa ${p.code} está ${p.status}`);
  if (hoje < ymd(p.start_date)!) throw new AppError(422, 'ANTES_DO_INICIO', `O programa começa em ${ymd(p.start_date)}`);
  const { rows: [ja] } = await db.query(`SELECT status FROM dialysis_sessions WHERE program_id = $1 AND session_date = $2`, [p.id, hoje]);
  if (ja) throw new AppError(409, 'SESSAO_DO_DIA_EXISTE', `Já há registro de hoje para o paciente (${ja.status})`);
  const { rows: [mq] } = await db.query(`SELECT * FROM dialysis_machines WHERE id = $1 FOR UPDATE`, [b.maquina_id]);
  if (!mq) throw notFound('Máquina');
  const m = (await estadoMaquinas(db)).find((x) => x.id === mq.id)!;
  if (m.situacao !== 'ativa') throw new AppError(409, 'MAQUINA_INDISPONIVEL', `A máquina ${m.codigo} está ${m.situacao}`);
  if (m.estado === 'em_uso') throw new AppError(409, 'MAQUINA_EM_USO', `A máquina ${m.codigo} está com uma sessão em andamento`);
  if (m.estado === 'aguardando_desinfeccao') throw new AppError(409, 'MAQUINA_SEM_DESINFECCAO', `Registre a desinfecção da máquina ${m.codigo} depois da última sessão`);
  if (p.hbsag === 'reagente' && m.dedicada !== 'hbv') throw new AppError(422, 'MAQUINA_NAO_DEDICADA', 'Paciente HBsAg reagente só dialisa em máquina dedicada HBV');
  if (p.hbsag !== 'reagente' && m.dedicada === 'hbv') throw new AppError(422, 'MAQUINA_DEDICADA_HBV', `A máquina ${m.codigo} é exclusiva para pacientes HBsAg reagente`);
  const seco = Number(p.dry_weight);
  const meta = Math.max(0, Math.round((b.peso_pre - seco) * 1000));
  const avisos: string[] = [];
  if (diasEntre(ymd(p.serology_date)!, hoje) > VALIDADE_SOROLOGIA) avisos.push(`Sorologia vencida desde ${soroVence(p)}: colete hoje`);
  if (!ESCALAS[p.schedule].includes(diaSemana(hoje))) avisos.push('Sessão fora da escala do paciente (extra)');
  const ant = await pesoPosAnterior(db, p.id, hoje);
  if (ant && (b.peso_pre - ant.peso) > seco * 0.04) avisos.push(`Ganho interdialítico de ${r1(b.peso_pre - ant.peso)} kg (${r1(((b.peso_pre - ant.peso) / seco) * 100)}% do peso seco)`);
  const taxa = taxaUf(meta, seco, p.duration_min);
  if (taxa != null && taxa > 13) avisos.push(`Meta de UF de ${meta} mL dá ${taxa} mL/kg/h em ${p.duration_min} min: avalie estender a sessão`);
  if (b.peso_pre < seco) avisos.push(`Peso pré abaixo do peso seco (${seco} kg): reavalie o peso seco`);
  const { rows: [s] } = await db.query(
    `INSERT INTO dialysis_sessions (tenant_id, program_id, machine_id, session_date, shift, status, pre_weight, pre_bp, uf_goal_ml, started_at, started_by)
     VALUES ($1,$2,$3,$4,$5,'em_andamento',$6,$7,$8,now(),$9) RETURNING id`, [ctx.tenantId, p.id, mq.id, hoje, p.shift, b.peso_pre, b.pa_pre, meta, ator(ctx)]);
  await audit(db, ctx, { entity: 'dialysis_patient', entityId: p.id, action: 'sessao_inicio', diff: { sessao: s.id, maquina: m.codigo, peso_pre: b.peso_pre, meta_uf_ml: meta, avisos } });
  return { sessao: await sessaoView(db, s.id), avisos };
}

export async function finalizar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fimSchema>) {
  const s = await sessao(db, id);
  if (s.status !== 'em_andamento') throw new AppError(409, 'SESSAO_NAO_EM_ANDAMENTO', `A sessão está ${s.status}`);
  const p = await programa(db, s.program_id);
  const seco = Number(p.dry_weight);
  if (!b.interrupcao && b.duracao_min < 60) throw new AppError(422, 'DURACAO_CURTA', 'Sessão com menos de 60 minutos: registre como interrompida, com o motivo');
  const uf = Math.round((Number(s.pre_weight) - b.peso_pos) * 1000);
  const avisos: string[] = [];
  if (b.peso_pos > seco + 1) avisos.push(`Peso pós ${b.peso_pos} kg, ${r1(b.peso_pos - seco)} kg acima do peso seco`);
  if (uf < 0) avisos.push('Peso pós maior que o pré: confira as pesagens');
  const taxa = taxaUf(Math.max(0, uf), seco, b.duracao_min);
  if (taxa != null && taxa > 13) avisos.push(`Taxa de UF de ${taxa} mL/kg/h (acima de 13)`);
  if (!b.interrupcao && b.duracao_min < p.duration_min - 15) avisos.push(`Sessão de ${b.duracao_min} min, prescrição de ${p.duration_min} min`);
  const status = b.interrupcao ? 'interrompida' : 'concluida';
  await db.query(
    `UPDATE dialysis_sessions SET status = $2, post_weight = $3, post_bp = $4, duration_min = $5, uf_ml = $6, complications = $7, notes = $8, interruption_reason = $9,
            finished_at = now(), finished_by = $10 WHERE id = $1`,
    [id, status, b.peso_pos, b.pa_pos, b.duracao_min, uf, b.intercorrencias, b.observacoes ?? null, b.interrupcao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'dialysis_patient', entityId: p.id, action: 'sessao_fim', oldStatus: 'em_andamento', newStatus: status,
                         diff: { sessao: id, uf_ml: uf, duracao_min: b.duracao_min, intercorrencias: b.intercorrencias, avisos } });
  return { sessao: await sessaoView(db, id), avisos };
}

export async function desinfetar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof desinfeccaoSchema>) {
  const s = await sessao(db, id);
  if (!['concluida', 'interrompida'].includes(s.status)) throw new AppError(409, 'SESSAO_NAO_FINALIZADA', `A sessão está ${s.status}`);
  if (s.disinfected_at) throw new AppError(409, 'JA_DESINFETADA', 'A desinfecção desta sessão já foi registrada');
  await db.query(`UPDATE dialysis_sessions SET disinfected_at = now(), disinfected_by = $2, disinfection_method = $3 WHERE id = $1`, [id, ator(ctx), b.metodo]);
  await audit(db, ctx, { entity: 'dialysis_machine', entityId: s.machine_id, action: 'desinfeccao', diff: { sessao: id, metodo: b.metodo } });
  return { sessao: await sessaoView(db, id), maquina: (await estadoMaquinas(db)).find((x) => x.id === s.machine_id) };
}

export async function falta(db: Db, ctx: Ctx, b: z.infer<typeof faltaSchema>) {
  const hoje = hojeDe(ctx), dia = b.data ?? hoje;
  if (dia > hoje) throw new AppError(422, 'DATA_FUTURA', 'A falta é registrada no dia ou depois');
  if (dia < somaDias(hoje, -7)) throw new AppError(422, 'DATA_ANTIGA', 'Registre faltas em até 7 dias');
  const p = await programa(db, b.programa_id, true);
  if (p.status !== 'ativo') throw new AppError(409, 'PROGRAMA_ENCERRADO', `O programa ${p.code} está ${p.status}`);
  if (dia < ymd(p.start_date)!) throw new AppError(422, 'ANTES_DO_INICIO', `O programa começa em ${ymd(p.start_date)}`);
  const { rows: [ja] } = await db.query(`SELECT status FROM dialysis_sessions WHERE program_id = $1 AND session_date = $2`, [p.id, dia]);
  if (ja) throw new AppError(409, 'SESSAO_DO_DIA_EXISTE', `Já há registro do dia para o paciente (${ja.status})`);
  const { rows: [s] } = await db.query(
    `INSERT INTO dialysis_sessions (tenant_id, program_id, session_date, shift, status, missed_reason, finished_by, finished_at) VALUES ($1,$2,$3,$4,'falta',$5,$6,now()) RETURNING id`,
    [ctx.tenantId, p.id, dia, p.shift, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'dialysis_patient', entityId: p.id, action: 'falta', reason: b.motivo, diff: { dia } });
  const { rows: [n] } = await db.query(`SELECT count(*)::int AS n FROM dialysis_sessions WHERE program_id = $1 AND status = 'falta' AND session_date > $2::date - 30`, [p.id, hoje]);
  return { sessao: await sessaoView(db, s.id), faltas_30_dias: n.n,
           aviso: n.n >= 2 ? `${n.n} faltas em 30 dias: avise o nefrologista e a assistente social` : null };
}

export async function registrarExames(db: Db, ctx: Ctx, b: z.infer<typeof exameSchema>) {
  const s = await sessao(db, b.sessao_id);
  if (s.status !== 'concluida') throw new AppError(422, 'SESSAO_NAO_CONCLUIDA', 'Os exames mensais usam uma sessão concluída (a da coleta)');
  if (b.ureia_pos >= b.ureia_pre) throw new AppError(422, 'UREIA_INVALIDA', 'A ureia pós deve ser menor que a pré');
  const mes = `${ymd(s.session_date)!.slice(0, 7)}-01`;
  if ((await db.query(`SELECT 1 FROM dialysis_labs WHERE program_id = $1 AND month = $2`, [s.program_id, mes])).rowCount)
    throw new AppError(409, 'EXAMES_DO_MES_EXISTEM', `Os exames de ${mes.slice(0, 7)} já foram lançados`);
  const ktv = ktvDaugirdas(b.ureia_pre, b.ureia_pos, s.duration_min / 60, Math.max(0, s.uf_ml) / 1000, Number(s.post_weight));
  if (ktv == null) throw new AppError(422, 'UREIA_INVALIDA', 'Ureias incompatíveis com a duração da sessão: confira os valores');
  const urr = r1((1 - b.ureia_pos / b.ureia_pre) * 100);
  await db.query(
    `INSERT INTO dialysis_labs (tenant_id, program_id, session_id, month, urea_pre, urea_post, urr, ktv, hemoglobin, albumin, phosphorus, potassium, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [ctx.tenantId, s.program_id, s.id, mes, b.ureia_pre, b.ureia_pos, urr, ktv, b.hemoglobina ?? null, b.albumina ?? null, b.fosforo ?? null, b.potassio ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'dialysis_patient', entityId: s.program_id, action: 'exames_mensais', diff: { mes, urr, ktv } });
  const p = await obter(db, ctx, s.program_id);
  return { ...p, exame: p.exames[0] };
}

function metasExame(l: any) {
  const fora: string[] = [];
  if (l.ktv < 1.2) fora.push('Kt/V abaixo de 1,2');
  if (l.urr < 65) fora.push('URR abaixo de 65%');
  if (l.hemoglobina != null && (l.hemoglobina < 10 || l.hemoglobina > 12)) fora.push('Hb fora de 10–12 g/dL');
  if (l.albumina != null && l.albumina < 3.5) fora.push('Albumina abaixo de 3,5 g/dL');
  if (l.fosforo != null && l.fosforo > 5.5) fora.push('Fósforo acima de 5,5 mg/dL');
  if (l.potassio != null && l.potassio > 5.5) fora.push('Potássio acima de 5,5 mEq/L');
  return fora;
}
const exameView = (l: any) => {
  const x = { id: l.id, mes: ymd(l.month)!.slice(0, 7), sessao_id: l.session_id, ureia_pre: Number(l.urea_pre), ureia_pos: Number(l.urea_post), urr: Number(l.urr), ktv: Number(l.ktv),
              hemoglobina: l.hemoglobin == null ? null : Number(l.hemoglobin), albumina: l.albumin == null ? null : Number(l.albumin),
              fosforo: l.phosphorus == null ? null : Number(l.phosphorus), potassio: l.potassium == null ? null : Number(l.potassium), por: l.created_by };
  return { ...x, fora_da_meta: metasExame(x) };
};

/** Sessões com máquina e programa numa consulta só, para qualquer número de sessões. */
async function sessoesOnde(db: Db, where: string, params: unknown[]) {
  const { rows } = await db.query(
    `SELECT s.*, m.code AS machine_code, p.dry_weight, p.code AS program_code, pt.name AS patient_name FROM dialysis_sessions s
       JOIN dialysis_patients p ON p.id = s.program_id JOIN patients pt ON pt.id = p.patient_id LEFT JOIN dialysis_machines m ON m.id = s.machine_id
      WHERE ${where} ORDER BY s.session_date DESC`, params);
  return rows.map(sessaoDto);
}
async function sessaoView(db: Db, id: string) { return (await sessoesOnde(db, 's.id = $1', [id]))[0]; }

function sessaoDto(s: any) {
  return {
    id: s.id, data: ymd(s.session_date), turno: s.shift, situacao: s.status, programa: { id: s.program_id, codigo: s.program_code, paciente: s.patient_name },
    maquina: s.machine_id ? { id: s.machine_id, codigo: s.machine_code } : null,
    peso_pre: s.pre_weight == null ? null : Number(s.pre_weight), pa_pre: s.pre_bp, meta_uf_ml: s.uf_goal_ml, inicio: s.started_at, iniciada_por: s.started_by,
    peso_pos: s.post_weight == null ? null : Number(s.post_weight), pa_pos: s.post_bp, duracao_min: s.duration_min, uf_ml: s.uf_ml,
    taxa_uf: s.uf_ml != null ? taxaUf(Math.max(0, s.uf_ml), Number(s.dry_weight), s.duration_min) : null,
    intercorrencias: s.complications, observacoes: s.notes, interrupcao: s.interruption_reason, falta: s.missed_reason, fim: s.finished_at, finalizada_por: s.finished_by,
    desinfeccao: s.disinfected_at ? { em: s.disinfected_at, por: s.disinfected_by, metodo: s.disinfection_method } : null,
  };
}

// ------------------------------------------------------------------ consulta
export async function obter(db: Db, ctx: Ctx, id: string) {
  const [x] = await programas(db, ctx, [id]);
  if (!x) throw notFound('Paciente do programa de hemodiálise');
  return x;
}

/** Programas com sessões dos últimos 30 dias e os 6 últimos exames, em 3 consultas para qualquer número de programas. */
async function programas(db: Db, ctx: Ctx, ids: string[]) {
  if (!ids.length) return [];
  const hoje = hojeDe(ctx);
  const { rows: ps } = await db.query(
    `SELECT p.*, pt.name AS patient_name, pt.medical_record FROM dialysis_patients p JOIN patients pt ON pt.id = p.patient_id WHERE p.id = ANY($1::uuid[])`, [ids]);
  const todas = await sessoesOnde(db, `s.program_id = ANY($1::uuid[]) AND s.session_date > $2::date - 30`, [ids, hoje]);
  const { rows: labs } = await db.query(
    `SELECT * FROM (SELECT l.*, row_number() OVER (PARTITION BY program_id ORDER BY month DESC) AS n FROM dialysis_labs l WHERE program_id = ANY($1::uuid[])) x
      WHERE n <= 6 ORDER BY month DESC`, [ids]);
  const porId = new Map(ps.map((p: any) => [p.id, p]));
  return ids.filter((i) => porId.has(i)).map((i) => programaView(porId.get(i), hoje,
    todas.filter((s) => s.programa.id === i), labs.filter((l: any) => l.program_id === i)));
}

function programaView(p: any, hoje: string, sessoes: ReturnType<typeof sessaoDto>[], ls: any[]) {
  const feitas = sessoes.filter((s) => ['concluida', 'interrompida'].includes(s.situacao));
  const ganhos: number[] = [];
  const ord = [...feitas].sort((a, b) => a.data!.localeCompare(b.data!));
  for (let i = 1; i < ord.length; i++) ganhos.push(ord[i].peso_pre! - ord[i - 1].peso_pos!);
  const venc = soroVence(p);
  const exames = ls.map(exameView);
  const acessoDias = diasEntre(ymd(p.access_since)!, hoje);
  const alertas: string[] = [];
  if (p.status === 'ativo') {
    if (venc < hoje) alertas.push(`Sorologia vencida desde ${venc}`); else if (diasEntre(hoje, venc) <= 15) alertas.push(`Sorologia vence em ${venc}`);
    if (p.access_type.startsWith('cateter') && acessoDias > 90) alertas.push(`Cateter há ${acessoDias} dias: encaminhe para confecção de FAV`);
    if (exames[0]?.fora_da_meta.length) alertas.push(`Exames de ${exames[0].mes.split('-').reverse().join('/')}: ${exames[0].fora_da_meta.join('; ')}`);
    const f = sessoes.filter((s) => s.situacao === 'falta').length;
    if (f >= 2) alertas.push(`${f} faltas em 30 dias`);
  }
  return {
    id: p.id, codigo: p.code, paciente: { id: p.patient_id, nome: p.patient_name, prontuario: p.medical_record }, nefrologista: p.nephrologist,
    acesso: { tipo: p.access_type, desde: ymd(p.access_since), dias: acessoDias },
    prescricao: { peso_seco: Number(p.dry_weight), sessoes_semana: p.sessions_per_week, duracao_min: p.duration_min, fluxo_sangue: p.blood_flow,
                  fluxo_dialisato: p.dialysate_flow, heparina_ui: p.heparin_ui, escala: p.schedule, turno: p.shift },
    sorologia: { hbsag: p.hbsag, anti_hcv: p.anti_hcv, anti_hiv: p.anti_hiv, data: ymd(p.serology_date), vence: venc, vencida: venc < hoje },
    inicio: ymd(p.start_date), situacao: p.status, encerramento: p.status !== 'ativo' ? { nota: p.closed_note, por: p.closed_by, em: p.closed_at } : null,
    ultimos_30_dias: { sessoes: feitas.length, faltas: sessoes.filter((s) => s.situacao === 'falta').length, interrompidas: sessoes.filter((s) => s.situacao === 'interrompida').length,
                       intercorrencias: feitas.reduce((n, s) => n + s.intercorrencias.length, 0),
                       ganho_interdialitico_medio: ganhos.length ? r1(ganhos.reduce((a, v) => a + v, 0) / ganhos.length) : null },
    alertas, sessoes, exames,
  };
}

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(
    `SELECT id FROM dialysis_patients WHERE ($1 = 'todos' OR ($1 = 'ativo' AND status = 'ativo') OR ($1 = 'encerrados' AND status <> 'ativo'))
      ORDER BY status <> 'ativo', schedule, shift, code LIMIT 300`, [q.situacao]);
  return { programas: (await programas(db, ctx, rows.map((r: any) => r.id))).map(({ sessoes: _s, ...x }) => ({ ...x, exames: x.exames.slice(0, 1) })) };
}

export async function dia(db: Db, ctx: Ctx, q: z.infer<typeof diaSchema>) {
  const d = q.data ?? hojeDe(ctx), ds = diaSemana(d);
  const escala = Object.entries(ESCALAS).find(([, v]) => v.includes(ds))?.[0] ?? null;
  const { rows } = await db.query(
    `SELECT p.id, p.code, p.shift, p.schedule, p.hbsag, p.dry_weight, pt.name, s.id AS sessao_id FROM dialysis_patients p JOIN patients pt ON pt.id = p.patient_id
       LEFT JOIN dialysis_sessions s ON s.program_id = p.id AND s.session_date = $1
      WHERE (p.status = 'ativo' AND p.schedule = $2 AND p.start_date <= $1) OR s.id IS NOT NULL ORDER BY p.shift, pt.name`, [d, escala]);
  const ids = rows.filter((r: any) => r.sessao_id).map((r: any) => r.sessao_id);
  const sess = new Map((ids.length ? await sessoesOnde(db, 's.id = ANY($1::uuid[])', [ids]) : []).map((x) => [x.id, x]));
  const pacientes = rows.map((r: any) => ({ programa: { id: r.id, codigo: r.code, paciente: r.name, hbsag: r.hbsag, peso_seco: Number(r.dry_weight) },
    turno: r.shift, extra: r.schedule !== escala, sessao: r.sessao_id ? sess.get(r.sessao_id) ?? null : null }));
  return { data: d, escala, turnos: [1, 2, 3].map((t) => ({ turno: t, pacientes: pacientes.filter((p) => p.turno === t) })), maquinas: await estadoMaquinas(db) };
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const { programas } = await listar(db, ctx, { situacao: 'ativo' });
  const d = await dia(db, ctx, {});
  const doDia = d.turnos.flatMap((t) => t.pacientes);
  const maquinas = d.maquinas;
  const { rows: [k] } = await db.query(
    `SELECT
       (SELECT row_to_json(x) FROM (
          SELECT count(*) FILTER (WHERE status IN ('concluida','interrompida'))::int AS sessoes, count(*) FILTER (WHERE status = 'falta')::int AS faltas,
                 count(*) FILTER (WHERE status = 'interrompida')::int AS interrompidas
            FROM dialysis_sessions WHERE session_date > $1::date - 30) x) AS s30,
       (SELECT COALESCE(json_agg(x ORDER BY x.n DESC), '[]') FROM (
          SELECT c AS tipo, count(*)::int AS n FROM dialysis_sessions, unnest(complications) c WHERE session_date > $1::date - 30 GROUP BY 1) x) AS comp`, [hoje]);
  const { s30, comp } = k;
  const mesAnt = `${somaDias(`${hoje.slice(0, 7)}-01`, -1).slice(0, 7)}-01`;
  const { rows: labs } = await db.query(
    `SELECT DISTINCT ON (l.program_id) l.* FROM dialysis_labs l JOIN dialysis_patients p ON p.id = l.program_id
      WHERE p.status = 'ativo' AND l.month >= $1 ORDER BY l.program_id, l.month DESC`, [mesAnt]);
  const ex = labs.map(exameView);
  const pct = (n: number) => (ex.length ? r1((n / ex.length) * 100) : null);
  const conta = (f: (p: any) => boolean) => programas.filter(f).map((p) => ({ id: p.id, codigo: p.codigo, paciente: p.paciente.nome }));
  return {
    ativos: programas.length, hbsag_reagente: programas.filter((p) => p.sorologia.hbsag === 'reagente').length,
    hoje: { escala: d.escala, previstos: doDia.filter((p) => !p.extra).length, em_andamento: doDia.filter((p) => p.sessao?.situacao === 'em_andamento').length,
            concluidas: doDia.filter((p) => ['concluida', 'interrompida'].includes(p.sessao?.situacao ?? '')).length, faltas: doDia.filter((p) => p.sessao?.situacao === 'falta').length,
            aguardando: doDia.filter((p) => !p.sessao).length },
    maquinas: { total: maquinas.length, por_estado: Object.fromEntries(['disponivel', 'em_uso', 'aguardando_desinfeccao', 'manutencao', 'inativa'].map((e) => [e, maquinas.filter((m) => m.estado === e).length])),
                hbv: maquinas.filter((m) => m.dedicada === 'hbv' && m.situacao === 'ativa').length },
    sorologia_vencida: conta((p) => p.sorologia.vencida), sorologia_vence_15_dias: conta((p) => !p.sorologia.vencida && diasEntre(hoje, p.sorologia.vence) <= 15),
    cateter_mais_90_dias: conta((p) => p.acesso.tipo.startsWith('cateter') && p.acesso.dias > 90),
    adequacao: { com_exame: ex.length, sem_exame: programas.length - ex.length, ktv_ok_pct: pct(ex.filter((l) => l.ktv >= 1.2).length), urr_ok_pct: pct(ex.filter((l) => l.urr >= 65).length),
                 hb_na_meta_pct: pct(ex.filter((l) => l.hemoglobina != null && l.hemoglobina >= 10 && l.hemoglobina <= 12).length),
                 fosforo_alto: ex.filter((l) => l.fosforo != null && l.fosforo > 5.5).length, albumina_baixa: ex.filter((l) => l.albumina != null && l.albumina < 3.5).length },
    ultimos_30_dias: { ...s30, intercorrencias: comp, intercorrencias_por_100_sessoes: s30.sessoes ? r1((comp.reduce((n: number, c: any) => n + c.n, 0) / s30.sessoes) * 100) : null },
    com_alerta: programas.filter((p) => p.alertas.length).map((p) => ({ id: p.id, codigo: p.codigo, paciente: p.paciente.nome, alertas: p.alertas })),
  };
}
