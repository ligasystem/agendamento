/**
 * SUS AIH: laudo de solicitação, autorização do gestor, internação, alta, lote por competência e retorno do SIH (ADR-054).
 *  - laudo LA-AAAA-NNNNNN (recepção): paciente com CNS, procedimento SIGTAP hospitalar (grupos 03 clínicos, 04 cirúrgicos,
 *    05 transplantes), CID principal e secundário, justificativa, médico solicitante, média de permanência do procedimento;
 *    caráter eletivo (autoriza antes de internar) ou urgência (já internado; laudo em até 72 h da internação);
 *    uma AIH em aberto por paciente;
 *  - autorização (faturamento, registra o que o gestor emitiu): número de 13 dígitos, único; urgência vai direto para
 *    internado; negativa com motivo;
 *  - alta: motivo de saída do SIH (11, 12, 14, 15, 16, 18, 31, 41, 42, 43), procedimento realizado (diferente do solicitado
 *    só com a autorização de mudança registrada), diárias de UTI até o total de diárias, permanência acima do dobro da
 *    média só com justificativa; a competência é o mês da alta;
 *  - lote por competência (faturamento): altas da competência e das anteriores ainda no prazo de apresentação
 *    (6 competências); as fora do prazo ficam listadas; um lote por competência, com CSV para o sistema oficial;
 *  - retorno do SIH: aprovada com valor ou rejeitada com motivo; a rejeitada é corrigida e volta para o próximo lote;
 *  - painel: urgências sem autorização, eletivas sem internação, internados acima da média, altas aguardando lote e
 *    prazo, lotes recentes, rejeição, valor aprovado, permanência real x esperada e mortalidade.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { cnsValido } from '../lib/cns.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { celula } from './gestao.js';
import { resolvePatient } from './patients.js';
import { patientRefSchema } from './appointments.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : String(d).slice(0, 10));
const diasEntre = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 864e5);
const digitos = (v: string) => v.replace(/\D/g, '');
export const compSoma = (c: string, n: number) => { const [a, m] = c.split('-').map(Number); const t = a * 12 + (m - 1) + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
const fmtSigtap = (s: string | null) => (s ? `${s.slice(0, 2)}.${s.slice(2, 4)}.${s.slice(4, 6)}.${s.slice(6, 9)}-${s.slice(9)}` : null);
const r2 = (v: number) => Math.round(v * 100) / 100;

export const PRAZO_COMPETENCIAS = 6;
export const PRAZO_LAUDO_URGENCIA_DIAS = 3;
export const MOTIVOS_SAIDA: Record<string, string> = {
  '11': 'Alta curado', '12': 'Alta melhorado', '14': 'Alta a pedido', '15': 'Alta com previsão de retorno', '16': 'Alta por evasão',
  '18': 'Alta por outros motivos', '31': 'Transferência para outro estabelecimento', '41': 'Óbito com DO pelo médico assistente',
  '42': 'Óbito com DO pelo IML', '43': 'Óbito com DO pelo SVO',
};
const OBITO = ['41', '42', '43'];

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD');
const competencia = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'competência no formato AAAA-MM');
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const sigtap = z.string().transform(digitos).refine((v) => /^0[345]\d{8}$/.test(v), 'procedimento SIGTAP hospitalar (grupos 03, 04 ou 05), 10 dígitos');
const cid = z.string().trim().toUpperCase().transform((v) => v.replace(/^([A-Z]\d{2})\.?(\d)$/, '$1.$2'))
  .refine((v) => /^[A-Z]\d{2}(\.\d)?$/.test(v), 'CID-10 (ex.: J18.9)');

export const solicitarSchema = z.object({
  paciente: patientRefSchema,
  cns_paciente: z.string().transform(digitos).refine(cnsValido, 'CNS inválido (15 dígitos do Cartão Nacional de Saúde)').optional(),
  carater: z.enum(['eletivo', 'urgencia']),
  procedimento_sigtap: sigtap, procedimento_nome: texto(3, 200),
  cid_principal: cid, cid_secundario: cid.optional(),
  justificativa: texto(20, 2000),
  medico_id: z.string().uuid(),
  media_permanencia: z.number().int().min(1).max(365),
  data_internacao: dia.optional(),
}).refine((b) => (b.carater === 'urgencia') === !!b.data_internacao,
  { message: 'Urgência: informe a data da internação; eletivo: a internação vem depois da autorização', path: ['data_internacao'] });
export const autorizarSchema = z.object({
  numero: z.string().transform(digitos).refine((v) => /^\d{13}$/.test(v), 'número da AIH com 13 dígitos'), data: dia,
});
export const motivoSchema = z.object({ motivo: texto(5, 500) });
export const internarSchema = z.object({ data: dia });
export const altaSchema = z.object({
  data: dia, motivo_saida: z.enum(Object.keys(MOTIVOS_SAIDA) as [string, ...string[]]),
  procedimento_realizado: sigtap.optional(), procedimento_realizado_nome: texto(3, 200).optional(),
  autorizacao_mudanca: texto(5, 300).optional(),
  justificativa_permanencia: texto(10, 1000).optional(),
  uti_dias: z.number().int().min(0).max(365).default(0),
}).refine((b) => !b.procedimento_realizado || !!b.procedimento_realizado_nome, { message: 'Informe o nome do procedimento realizado', path: ['procedimento_realizado_nome'] });
export const loteSchema = z.object({ competencia });
export const retornoSchema = z.object({
  resultado: z.enum(['aprovada', 'rejeitada']), valor: z.number().positive().max(10_000_000).optional(), motivo: texto(3, 500).optional(),
}).refine((b) => b.resultado !== 'aprovada' || b.valor != null, { message: 'Aprovada: informe o valor aprovado', path: ['valor'] })
  .refine((b) => b.resultado !== 'rejeitada' || !!b.motivo, { message: 'Rejeitada: informe o motivo do SIH', path: ['motivo'] });
export const reapresentarSchema = z.object({
  correcao: texto(5, 500),
  cid_principal: cid.optional(), cid_secundario: cid.optional(), motivo_saida: z.enum(Object.keys(MOTIVOS_SAIDA) as [string, ...string[]]).optional(),
  procedimento_realizado: sigtap.optional(), procedimento_realizado_nome: texto(3, 200).optional(), autorizacao_mudanca: texto(5, 300).optional(),
  uti_dias: z.number().int().min(0).max(365).optional(), justificativa_permanencia: texto(10, 1000).optional(),
});
export const listaSchema = z.object({
  situacao: z.enum(['abertas', 'solicitada', 'autorizada', 'negada', 'internado', 'alta', 'apresentada', 'aprovada', 'rejeitada', 'cancelada', 'todas']).default('abertas'),
  competencia: competencia.optional(),
});

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

const BASE = `SELECT a.*, p.name AS p_name, p.medical_record, p.cns AS p_cns, p.birth_date::text AS p_birth, pr.name AS pr_name, pr.cns AS pr_cns,
                     (a.created_at AT TIME ZONE t.timezone)::date::text AS requested_on, b.competence AS batch_competence
                FROM aih_requests a JOIN patients p ON p.id = a.patient_id JOIN professionals pr ON pr.id = a.requesting_professional_id
                JOIN tenants t ON t.id = a.tenant_id LEFT JOIN aih_batches b ON b.id = a.batch_id`;

function dto(a: any, hoje: string) {
  const adm = ymd(a.admission_date), alta = ymd(a.discharge_date);
  const permanencia = adm ? Math.max(1, diasEntre(adm, alta ?? hoje)) : null;
  const prazoAte = a.competence ? compSoma(a.competence, PRAZO_COMPETENCIAS - 1) : null;
  return {
    id: a.id, codigo: a.code, situacao: a.status, carater: a.character,
    paciente: { id: a.patient_id, nome: a.p_name, prontuario: a.medical_record, cns: a.p_cns, nascimento: a.p_birth },
    procedimento: { sigtap: a.procedure_code, codigo: fmtSigtap(a.procedure_code), nome: a.procedure_name },
    realizado: a.performed_code ? { sigtap: a.performed_code, codigo: fmtSigtap(a.performed_code), nome: a.performed_name, mudanca: a.performed_code !== a.procedure_code, autorizacao: a.change_authorization } : null,
    cid_principal: a.cid_main, cid_secundario: a.cid_secondary, justificativa: a.justification,
    medico: { id: a.requesting_professional_id, nome: a.pr_name, cns: a.pr_cns },
    media_permanencia: a.expected_days, solicitada_em: a.requested_on, solicitada_por: a.created_by,
    aih: a.aih_number, autorizada_em: ymd(a.authorized_on), decidida_por: a.decided_by, negativa: a.denial_reason,
    internacao: adm, alta, motivo_saida: a.discharge_reason, motivo_saida_nome: a.discharge_reason ? MOTIVOS_SAIDA[a.discharge_reason] : null,
    permanencia, acima_da_media: permanencia != null && permanencia > a.expected_days, longa_permanencia: permanencia != null && permanencia > 2 * a.expected_days,
    justificativa_permanencia: a.long_stay_justification, uti_dias: a.icu_days,
    competencia: a.competence, apresentar_ate: prazoAte, lote: a.batch_competence ?? null, apresentacoes: a.presentations,
    valor_aprovado: a.approved_value == null ? null : Number(a.approved_value), motivo_rejeicao: a.rejection_reason, rejeicoes: a.rejections, retorno_em: a.returned_at,
    cancelamento: a.cancel_reason,
  };
}

async function travar(db: Db, id: string, esperado: string[]) {
  const { rows: [a] } = await db.query(`SELECT * FROM aih_requests WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw notFound('AIH');
  if (!esperado.includes(a.status)) throw new AppError(409, 'TRANSICAO_INVALIDA', `A AIH ${a.code} está "${a.status}"`);
  return a;
}

export async function obter(db: Db, ctx: Ctx, id: string) {
  const { rows: [a] } = await db.query(`${BASE} WHERE a.id = $1`, [id]);
  if (!a) throw notFound('AIH');
  return dto(a, hojeDe(ctx));
}

// ------------------------------------------------------------------ laudo
export async function solicitar(db: Db, ctx: Ctx, b: z.infer<typeof solicitarSchema>) {
  const hoje = hojeDe(ctx);
  const patient = await resolvePatient(db, ctx, b.paciente);
  const cnsAtual = patient.cns ?? null;
  if (!cnsAtual && !b.cns_paciente) throw new AppError(422, 'CNS_OBRIGATORIO', 'Informe o Cartão Nacional de Saúde (CNS) do paciente');
  if (b.cns_paciente && cnsAtual && cnsAtual !== b.cns_paciente) throw new AppError(409, 'CNS_DIVERGENTE', 'O CNS informado é diferente do cadastro do paciente: corrija o cadastro primeiro');
  const { rows: [m] } = await db.query(`SELECT kind, active FROM professionals WHERE id = $1`, [b.medico_id]);
  if (!m) throw notFound('Profissional');
  if (m.kind !== 'medico' || !m.active) throw new AppError(422, 'MEDICO_INVALIDO', 'O laudo de AIH é emitido por um médico ativo');
  if (b.data_internacao) {
    if (b.data_internacao > hoje) throw new AppError(422, 'DATA_FUTURA', 'A internação de urgência não pode estar no futuro');
    if (diasEntre(b.data_internacao, hoje) > PRAZO_LAUDO_URGENCIA_DIAS)
      throw new AppError(422, 'LAUDO_FORA_DO_PRAZO', `O laudo de urgência é emitido em até ${PRAZO_LAUDO_URGENCIA_DIAS * 24} horas da internação`);
  }
  const { rows: [ab] } = await db.query(`SELECT code, status FROM aih_requests WHERE patient_id = $1 AND status IN ('solicitada','autorizada','internado')`, [patient.id]);
  if (ab) throw new AppError(409, 'AIH_EM_ABERTO', `O paciente já tem a AIH ${ab.code} ${ab.status}`);
  if (b.cns_paciente && !cnsAtual) {
    await db.query(`UPDATE patients SET cns = $2 WHERE id = $1`, [patient.id, b.cns_paciente]);
    await audit(db, ctx, { entity: 'patient', entityId: patient.id, action: 'cns', diff: { cns: 'informado no laudo de AIH' } });
  }
  const code = await contador(db, ctx, 'LA');
  const { rows: [a] } = await db.query(
    `INSERT INTO aih_requests (tenant_id, code, patient_id, character, procedure_code, procedure_name, cid_main, cid_secondary, justification,
        requesting_professional_id, expected_days, admission_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [ctx.tenantId, code, patient.id, b.carater, b.procedimento_sigtap, b.procedimento_nome, b.cid_principal, b.cid_secundario ?? null, b.justificativa,
     b.medico_id, b.media_permanencia, b.data_internacao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'aih', entityId: a.id, action: 'laudo', newStatus: 'solicitada', diff: { codigo: code, carater: b.carater, sigtap: b.procedimento_sigtap, cid: b.cid_principal } });
  return obter(db, ctx, a.id);
}

export async function autorizar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof autorizarSchema>) {
  const a = await travar(db, id, ['solicitada']);
  const hoje = hojeDe(ctx);
  const { rows: [r] } = await db.query(`SELECT (created_at AT TIME ZONE $2)::date::text AS d FROM aih_requests WHERE id = $1`, [id, ctx.timezone]);
  if (b.data > hoje || b.data < r.d) throw new AppError(422, 'DATA_INVALIDA', 'A data da autorização fica entre o laudo e hoje');
  const { rows: [dup] } = await db.query(`SELECT code FROM aih_requests WHERE aih_number = $1`, [b.numero]);
  if (dup) throw new AppError(409, 'NUMERO_EM_USO', `O número de AIH já está no laudo ${dup.code}`);
  const novo = a.character === 'urgencia' ? 'internado' : 'autorizada';
  await db.query(`UPDATE aih_requests SET status = $2, aih_number = $3, authorized_on = $4, decided_by = $5, decided_at = now() WHERE id = $1`,
    [id, novo, b.numero, b.data, ator(ctx)]);
  await audit(db, ctx, { entity: 'aih', entityId: id, action: 'autorizacao', oldStatus: a.status, newStatus: novo, diff: { numero: b.numero, data: b.data } });
  return obter(db, ctx, id);
}

export async function negar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const a = await travar(db, id, ['solicitada']);
  await db.query(`UPDATE aih_requests SET status = 'negada', denial_reason = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [id, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'aih', entityId: id, action: 'negativa', oldStatus: a.status, newStatus: 'negada', reason: b.motivo });
  const avisos = a.character === 'urgencia' ? ['Urgência negada com o paciente já internado: a internação segue sem faturamento pelo SUS; recorra ao gestor se couber'] : [];
  return { ...(await obter(db, ctx, id)), avisos };
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof motivoSchema>) {
  const a = await travar(db, id, ['solicitada', 'autorizada']);
  await db.query(`UPDATE aih_requests SET status = 'cancelada', cancel_reason = $2 WHERE id = $1`, [id, b.motivo]);
  await audit(db, ctx, { entity: 'aih', entityId: id, action: 'cancelamento', oldStatus: a.status, newStatus: 'cancelada', reason: b.motivo });
  return obter(db, ctx, id);
}

export async function internar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof internarSchema>) {
  const a = await travar(db, id, ['autorizada']);
  if (b.data > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'A internação não pode estar no futuro');
  if (b.data < ymd(a.authorized_on)!) throw new AppError(422, 'ANTES_DA_AUTORIZACAO', 'A internação eletiva vem depois da autorização da AIH');
  await db.query(`UPDATE aih_requests SET status = 'internado', admission_date = $2 WHERE id = $1`, [id, b.data]);
  await audit(db, ctx, { entity: 'aih', entityId: id, action: 'internacao', oldStatus: 'autorizada', newStatus: 'internado', diff: { data: b.data } });
  return obter(db, ctx, id);
}

/** Regras do fechamento clínico da AIH, comuns à alta e à correção da rejeitada. */
function validarFechamento(a: any, f: { alta: string; realizado: string; autorizacao?: string | null; uti: number; justificativa?: string | null }) {
  const permanencia = Math.max(1, diasEntre(ymd(a.admission_date)!, f.alta));
  if (f.realizado !== a.procedure_code && !f.autorizacao)
    throw new AppError(422, 'MUDANCA_SEM_AUTORIZACAO', 'Procedimento realizado diferente do solicitado: registre a autorização de mudança de procedimento do gestor');
  if (f.uti > permanencia) throw new AppError(422, 'UTI_EXCEDE', `Diárias de UTI (${f.uti}) acima do total de diárias (${permanencia})`);
  if (permanencia > 2 * a.expected_days && !f.justificativa)
    throw new AppError(422, 'PERMANENCIA_SEM_JUSTIFICATIVA', `Permanência de ${permanencia} dias acima do dobro da média (${a.expected_days}): justifique a longa permanência`);
  return permanencia;
}

export async function darAlta(db: Db, ctx: Ctx, id: string, b: z.infer<typeof altaSchema>) {
  const a = await travar(db, id, ['internado']);
  const hoje = hojeDe(ctx);
  if (b.data > hoje) throw new AppError(422, 'DATA_FUTURA', 'A alta não pode estar no futuro');
  if (b.data < ymd(a.admission_date)!) throw new AppError(422, 'ALTA_ANTES_DA_INTERNACAO', 'A alta não pode ser antes da internação');
  const realizado = b.procedimento_realizado ?? a.procedure_code;
  const permanencia = validarFechamento(a, { alta: b.data, realizado, autorizacao: b.autorizacao_mudanca, uti: b.uti_dias, justificativa: b.justificativa_permanencia });
  const comp = b.data.slice(0, 7);
  await db.query(
    `UPDATE aih_requests SET status = 'alta', discharge_date = $2, discharge_reason = $3, performed_code = $4, performed_name = $5, change_authorization = $6,
            long_stay_justification = $7, icu_days = $8, competence = $9 WHERE id = $1`,
    [id, b.data, b.motivo_saida, realizado, b.procedimento_realizado ? b.procedimento_realizado_nome : a.procedure_name,
     realizado !== a.procedure_code ? b.autorizacao_mudanca : null, b.justificativa_permanencia ?? null, b.uti_dias, comp]);
  await audit(db, ctx, { entity: 'aih', entityId: id, action: 'alta', oldStatus: 'internado', newStatus: 'alta',
                         diff: { data: b.data, motivo_saida: b.motivo_saida, realizado, permanencia, uti: b.uti_dias } });
  const avisos: string[] = [];
  if (OBITO.includes(b.motivo_saida)) avisos.push('Óbito: anexe o número da Declaração de Óbito no sistema oficial (SISAIH01)');
  if (realizado !== a.procedure_code) avisos.push('Mudança de procedimento: o laudo de mudança autorizado acompanha a AIH');
  if (permanencia > 2 * a.expected_days) avisos.push(`Longa permanência (${permanencia} dias para média de ${a.expected_days}): a justificativa acompanha a AIH`);
  return { ...(await obter(db, ctx, id)), avisos };
}

// ------------------------------------------------------------------ lote e retorno
export async function fecharLote(db: Db, ctx: Ctx, b: z.infer<typeof loteSchema>) {
  const atual = hojeDe(ctx).slice(0, 7);
  if (b.competencia > atual) throw new AppError(422, 'COMPETENCIA_FUTURA', 'Não se fecha o lote de uma competência futura');
  const { rows: [ex] } = await db.query(`SELECT id FROM aih_batches WHERE competence = $1`, [b.competencia]);
  if (ex) throw new AppError(409, 'LOTE_JA_FECHADO', `O lote da competência ${b.competencia} já foi fechado`);
  const limite = compSoma(b.competencia, -(PRAZO_COMPETENCIAS - 1));
  const { rows } = await db.query(`SELECT id, code, competence FROM aih_requests WHERE status = 'alta' AND competence <= $1 ORDER BY competence, code FOR UPDATE`, [b.competencia]);
  const dentro = rows.filter((r: any) => r.competence >= limite);
  const fora = rows.filter((r: any) => r.competence < limite).map((r: any) => ({ id: r.id, codigo: r.code, competencia: r.competence }));
  if (!dentro.length) throw new AppError(422, 'LOTE_VAZIO', 'Nenhuma AIH com alta no prazo de apresentação para esta competência');
  const { rows: [lote] } = await db.query(`INSERT INTO aih_batches (tenant_id, competence, aih_count, closed_by) VALUES ($1, $2, $3, $4) RETURNING *`,
    [ctx.tenantId, b.competencia, dentro.length, ator(ctx)]);
  await db.query(`UPDATE aih_requests SET status = 'apresentada', batch_id = $2, presentations = presentations + 1 WHERE id = ANY($1::uuid[])`, [dentro.map((r: any) => r.id), lote.id]);
  await audit(db, ctx, { entity: 'aih_batch', entityId: lote.id, action: 'fechamento', diff: { competencia: b.competencia, aihs: dentro.length, fora_do_prazo: fora.length } });
  return {
    id: lote.id, competencia: lote.competence, aihs: dentro.length, fechado_por: lote.closed_by, fechado_em: lote.closed_at,
    reapresentadas: dentro.filter((r: any) => r.competence < b.competencia).length, fora_do_prazo: fora,
  };
}

export async function exportarLote(db: Db, ctx: Ctx, loteId: string) {
  const { rows: [lote] } = await db.query(`SELECT * FROM aih_batches WHERE id = $1`, [loteId]);
  if (!lote) throw notFound('Lote de AIH');
  const { rows } = await db.query(`${BASE} WHERE a.batch_id = $1 ORDER BY a.aih_number`, [loteId]);
  const cols = ['competencia_apresentacao', 'numero_aih', 'carater', 'paciente', 'prontuario', 'cns_paciente', 'nascimento', 'internacao', 'alta', 'diarias', 'diarias_uti',
    'motivo_saida', 'cid_principal', 'cid_secundario', 'procedimento_solicitado', 'procedimento_realizado', 'mudanca_autorizada', 'medico_solicitante', 'cns_medico',
    'competencia_alta', 'apresentacao'];
  const hoje = hojeDe(ctx);
  const linhas = [cols.join(';')];
  for (const r of rows) {
    const v = dto(r, hoje);
    const reg: Record<string, unknown> = {
      competencia_apresentacao: lote.competence, numero_aih: v.aih, carater: v.carater === 'urgencia' ? '02-urgencia' : '01-eletivo',
      paciente: v.paciente.nome, prontuario: v.paciente.prontuario, cns_paciente: v.paciente.cns, nascimento: v.paciente.nascimento,
      internacao: v.internacao, alta: v.alta, diarias: v.permanencia, diarias_uti: v.uti_dias, motivo_saida: `${v.motivo_saida}-${v.motivo_saida_nome}`,
      cid_principal: v.cid_principal, cid_secundario: v.cid_secundario, procedimento_solicitado: v.procedimento.codigo,
      procedimento_realizado: v.realizado?.codigo, mudanca_autorizada: v.realizado?.mudanca ? v.realizado.autorizacao : '', medico_solicitante: v.medico.nome,
      cns_medico: v.medico.cns, competencia_alta: v.competencia, apresentacao: v.apresentacoes,
    };
    linhas.push(cols.map((k) => celula(reg[k])).join(';'));
  }
  await audit(db, ctx, { entity: 'relatorio', entityId: 'aih', action: 'exportacao', diff: { competencia: lote.competence, linhas: rows.length } });
  return { nome: `ligasystem-aih-${lote.competence}.csv`, csv: '﻿' + linhas.join('\r\n') + '\r\n', linhas: rows.length };
}

export async function registrarRetorno(db: Db, ctx: Ctx, id: string, b: z.infer<typeof retornoSchema>) {
  const a = await travar(db, id, ['apresentada']);
  await db.query(`UPDATE aih_requests SET status = $2, approved_value = $3, rejection_reason = $4, returned_by = $5, returned_at = now(),
            rejections = rejections + CASE WHEN $2 = 'rejeitada' THEN 1 ELSE 0 END WHERE id = $1`,
    [id, b.resultado, b.resultado === 'aprovada' ? b.valor : null, b.resultado === 'rejeitada' ? b.motivo : null, ator(ctx)]);
  await audit(db, ctx, { entity: 'aih', entityId: id, action: 'retorno_sih', oldStatus: a.status, newStatus: b.resultado, reason: b.motivo, diff: { valor: b.valor ?? null } });
  return obter(db, ctx, id);
}

export async function reapresentar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof reapresentarSchema>) {
  const a = await travar(db, id, ['rejeitada']);
  const hoje = hojeDe(ctx);
  const realizado = b.procedimento_realizado ?? a.performed_code;
  const autorizacao = b.autorizacao_mudanca ?? (realizado === a.performed_code ? a.change_authorization : null);
  const uti = b.uti_dias ?? a.icu_days ?? 0;
  const justificativa = b.justificativa_permanencia ?? a.long_stay_justification;
  validarFechamento(a, { alta: ymd(a.discharge_date)!, realizado, autorizacao, uti, justificativa });
  if (compSoma(a.competence, PRAZO_COMPETENCIAS - 1) < hoje.slice(0, 7))
    throw new AppError(422, 'FORA_DO_PRAZO', `A alta de ${a.competence} passou do prazo de apresentação (${PRAZO_COMPETENCIAS} competências)`);
  await db.query(
    `UPDATE aih_requests SET status = 'alta', batch_id = NULL, rejection_reason = NULL, returned_by = NULL, returned_at = NULL,
            cid_main = $2, cid_secondary = $3, discharge_reason = $4, performed_code = $5, performed_name = $6, change_authorization = $7, icu_days = $8,
            long_stay_justification = $9 WHERE id = $1`,
    [id, b.cid_principal ?? a.cid_main, b.cid_secundario ?? a.cid_secondary, b.motivo_saida ?? a.discharge_reason, realizado,
     b.procedimento_realizado ? b.procedimento_realizado_nome ?? a.performed_name : a.performed_name, realizado !== a.procedure_code ? autorizacao : null, uti, justificativa]);
  await audit(db, ctx, { entity: 'aih', entityId: id, action: 'reapresentacao', oldStatus: 'rejeitada', newStatus: 'alta', reason: b.correcao,
                         diff: { motivo_rejeicao: a.rejection_reason, ...b } });
  return obter(db, ctx, id);
}

// ------------------------------------------------------------------ consultas e painel
export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const filtro = q.situacao === 'abertas' ? `a.status IN ('solicitada','autorizada','internado','alta','rejeitada')`
    : q.situacao === 'todas' ? 'true' : `a.status = '${q.situacao}'`;
  const { rows } = await db.query(`${BASE} WHERE ${filtro} AND ($1::text IS NULL OR a.competence = $1) ORDER BY a.created_at DESC LIMIT 500`, [q.competencia ?? null]);
  const hoje = hojeDe(ctx);
  return { aihs: rows.map((r: any) => dto(r, hoje)) };
}

export async function listarLotes(db: Db) {
  const { rows } = await db.query(
    `SELECT b.*, count(a.id)::int AS atuais, count(a.id) FILTER (WHERE a.status = 'aprovada')::int AS aprovadas,
            count(a.id) FILTER (WHERE a.status = 'rejeitada')::int AS rejeitadas, count(a.id) FILTER (WHERE a.status = 'apresentada')::int AS aguardando,
            COALESCE(sum(a.approved_value), 0)::float AS valor
       FROM aih_batches b LEFT JOIN aih_requests a ON a.batch_id = b.id GROUP BY b.id ORDER BY b.competence DESC LIMIT 24`);
  return {
    lotes: rows.map((l: any) => ({
      id: l.id, competencia: l.competence, aihs: l.aih_count, fechado_por: l.closed_by, fechado_em: l.closed_at,
      aprovadas: l.aprovadas, rejeitadas: l.rejeitadas, aguardando_retorno: l.aguardando, valor_aprovado: r2(l.valor),
    })),
  };
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx), atual = hoje.slice(0, 7);
  const { rows } = await db.query(`${BASE} WHERE a.status IN ('solicitada','autorizada','internado','alta','rejeitada') ORDER BY a.created_at`);
  const ab = rows.map((r: any) => dto(r, hoje));
  const { rows: cont } = await db.query(`SELECT status, count(*)::int AS n FROM aih_requests GROUP BY status`);
  const porSituacao = Object.fromEntries(cont.map((c: any) => [c.status, c.n]));
  const limite = compSoma(atual, -(PRAZO_COMPETENCIAS - 1));
  const altas = ab.filter((a) => a.situacao === 'alta');
  const porComp: Record<string, number> = {};
  for (const a of altas) porComp[a.competencia!] = (porComp[a.competencia!] ?? 0) + 1;
  const { rows: [doze] } = await db.query(
    `SELECT (count(*) FILTER (WHERE status = 'aprovada') + COALESCE(sum(rejections), 0))::int AS retornadas, COALESCE(sum(rejections), 0)::int AS rejeitadas,
            COALESCE(sum(approved_value), 0)::float AS valor,
            count(*) FILTER (WHERE discharge_date IS NOT NULL)::int AS altas,
            count(*) FILTER (WHERE discharge_reason IN ('41','42','43'))::int AS obitos,
            avg(GREATEST(1, discharge_date - admission_date))::float AS perm_real, avg(expected_days) FILTER (WHERE discharge_date IS NOT NULL)::float AS perm_esperada,
            count(*) FILTER (WHERE performed_code IS NOT NULL AND performed_code <> procedure_code)::int AS mudancas
       FROM aih_requests WHERE discharge_date >= $1::date - 365`, [hoje]);
  const { lotes } = await listarLotes(db);
  const ref = (a: any) => ({ id: a.id, codigo: a.codigo, paciente: a.paciente.nome, procedimento: a.procedimento.nome, aih: a.aih });
  return {
    competencia_atual: atual, por_situacao: porSituacao,
    urgencias_sem_autorizacao: ab.filter((a) => a.situacao === 'solicitada' && a.carater === 'urgencia').map((a) => ({ ...ref(a), internacao: a.internacao, dias: diasEntre(a.internacao!, hoje) })),
    eletivas_sem_internacao: ab.filter((a) => a.situacao === 'autorizada').map((a) => ({ ...ref(a), autorizada_em: a.autorizada_em, dias: diasEntre(a.autorizada_em!, hoje) })),
    internados: ab.filter((a) => a.situacao === 'internado').map((a) => ({ ...ref(a), internacao: a.internacao, permanencia: a.permanencia, media: a.media_permanencia, acima_da_media: a.acima_da_media, longa: a.longa_permanencia })),
    altas_aguardando_lote: { total: altas.length, por_competencia: porComp,
      vencem_nesta_competencia: altas.filter((a) => a.competencia === limite).map(ref), fora_do_prazo: altas.filter((a) => a.competencia! < limite).map(ref) },
    rejeitadas_para_corrigir: ab.filter((a) => a.situacao === 'rejeitada').map((a) => ({ ...ref(a), motivo: a.motivo_rejeicao, apresentar_ate: a.apresentar_ate })),
    lotes: lotes.slice(0, 6),
    doze_meses: {
      altas: doze.altas, retornadas: doze.retornadas, rejeicao_pct: doze.retornadas ? Math.round((doze.rejeitadas / doze.retornadas) * 1000) / 10 : null,
      valor_aprovado: r2(doze.valor), mortalidade_pct: doze.altas ? Math.round((doze.obitos / doze.altas) * 1000) / 10 : null,
      permanencia_media: doze.perm_real == null ? null : Math.round(doze.perm_real * 10) / 10, permanencia_esperada: doze.perm_esperada == null ? null : Math.round(doze.perm_esperada * 10) / 10,
      mudancas_de_procedimento: doze.mudancas,
    },
    lote_sugerido: altas.length && !lotes.some((l) => l.competencia === compSoma(atual, -1)) ? compSoma(atual, -1) : null,
  };
}
