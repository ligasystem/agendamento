/** Cadastro de pacientes pela recepção (Web UI): busca, cadastro completo e edição auditada. */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { isValidCpf, maskCpf, maskPhone, normalizePhone } from '../lib/format.js';
import { cnsValido } from '../lib/cns.js';
import { audit } from './audit.js';

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
/** Campo opcional em que "" (input vazio no formulário) vira null. */
const blankToNull = <T extends z.ZodTypeAny>(s: T) => z.preprocess((v) => (v === '' ? null : v), s.nullable().optional());

export const patientCreateSchema = z.object({
  nome: z.string().trim().min(3, 'informe o nome completo'),
  cpf: z.string().transform((v) => v.replace(/\D/g, '')).refine(isValidCpf, 'CPF inválido'),
  data_nascimento: dateStr,
  telefone: z.string().transform(normalizePhone).refine((v) => /^\+\d{10,15}$/.test(v), 'telefone inválido (DDD + número)'),
  email: blankToNull(z.string().trim().email('e-mail inválido')),
  prontuario: blankToNull(z.string().trim().min(1)),
  convenio_id: blankToNull(z.string().uuid()),
  plano_id: blankToNull(z.string().uuid()),
  carteirinha: blankToNull(z.string().trim()),
  carteirinha_validade: blankToNull(dateStr),
  cns: blankToNull(z.string().transform((v) => v.replace(/\D/g, '')).refine(cnsValido, 'CNS inválido (15 dígitos do Cartão Nacional de Saúde)')),
});
export const patientUpdateSchema = patientCreateSchema.partial();
type CreateInput = z.infer<typeof patientCreateSchema>;
type UpdateInput = z.infer<typeof patientUpdateSchema>;

const COLS = `p.id, p.name AS nome, p.cpf, p.birth_date::text AS data_nascimento, p.phone_whatsapp AS telefone, p.email,
  p.medical_record AS prontuario, p.insurer_id AS convenio_id, i.name AS convenio, p.plan_id AS plano_id, pl.name AS plano,
  p.card_number AS carteirinha, p.card_valid_until::text AS carteirinha_validade, p.cns`;
const FROM = `FROM patients p LEFT JOIN insurers i ON i.id = p.insurer_id LEFT JOIN insurance_plans pl ON pl.id = p.plan_id`;

/** Busca por CPF, telefone, prontuário ou parte do nome (máx. 30 resultados). */
export async function searchPatients(db: Db, term: string) {
  const t = term.trim();
  const digits = t.replace(/\D/g, '');
  let where: string;
  let arg: string;
  if (/^[\d.\-\s]+$/.test(t) && digits.length === 11 && isValidCpf(digits)) {
    where = 'p.cpf_hash = private.pii_hash($1)'; arg = digits;
  } else if (/^[+\d()\-\s]+$/.test(t) && digits.length >= 10) {
    where = 'p.phone_hash = private.pii_hash($1)'; arg = normalizePhone(t);
  } else {
    where = 'p.name ILIKE $1 OR p.medical_record ILIKE $1 OR p.cpf LIKE $1';
    arg = `%${t.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
  }
  return (await db.query(`SELECT ${COLS} ${FROM} WHERE ${where} ORDER BY p.name LIMIT 30`, [arg])).rows;
}

export async function getPatient(db: Db, id: string) {
  const { rows } = await db.query(`SELECT ${COLS} ${FROM} WHERE p.id = $1`, [id]);
  if (!rows[0]) throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', 'Paciente não encontrado');
  return rows[0];
}

async function checkPlan(db: Db, convenioId?: string | null, planoId?: string | null) {
  if (planoId && !convenioId) throw new AppError(422, 'PLANO_SEM_CONVENIO', 'Escolha o convênio do plano');
  if (convenioId && !(await db.query(`SELECT 1 FROM insurers WHERE id = $1 AND active`, [convenioId])).rowCount)
    throw new AppError(422, 'CONVENIO_INVALIDO', 'Convênio não encontrado ou inativo');
  if (planoId && !(await db.query(`SELECT 1 FROM insurance_plans WHERE id = $1 AND insurer_id = $2`, [planoId, convenioId])).rowCount)
    throw new AppError(422, 'PLANO_INVALIDO', 'O plano não pertence a esse convênio');
}

/** Executa sob SAVEPOINT e traduz violação de unicidade (CPF/prontuário) em erro amigável. */
async function guarded<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  await db.query('SAVEPOINT patient_write');
  try {
    const out = await fn();
    await db.query('RELEASE SAVEPOINT patient_write');
    return out;
  } catch (e: any) {
    await db.query('ROLLBACK TO SAVEPOINT patient_write');
    if (e?.code === '23505' && String(e.constraint).includes('cpf'))
      throw new AppError(409, 'PACIENTE_JA_EXISTE', 'Já existe paciente com este CPF');
    if (e?.code === '23505' && String(e.constraint).includes('medical_record'))
      throw new AppError(409, 'PRONTUARIO_EM_USO', 'Este prontuário já é de outro paciente');
    throw e;
  }
}

export async function createPatient(db: Db, ctx: Ctx, b: CreateInput) {
  await checkPlan(db, b.convenio_id, b.plano_id);
  const id = await guarded(db, async () => (await db.query(
    `INSERT INTO patients (tenant_id, name, cpf, birth_date, phone_whatsapp, email, medical_record,
                           insurer_id, plan_id, card_number, card_valid_until, cns)
     VALUES ($1,$2,$3,$4,$5,$6, coalesce($7, 'PR-' || lpad(nextval('patient_mrn_seq')::text, 6, '0')), $8,$9,$10,$11,$12)
     RETURNING id`,
    [ctx.tenantId, b.nome, b.cpf, b.data_nascimento, b.telefone, b.email ?? null, b.prontuario ?? null,
     b.convenio_id ?? null, b.plano_id ?? null, b.carteirinha ?? null, b.carteirinha_validade ?? null, b.cns ?? null])).rows[0].id);
  await audit(db, ctx, { entity: 'patient', entityId: id, action: 'cadastro', newStatus: 'ativo', reason: 'Cadastro pela recepção' });
  return getPatient(db, id);
}

const COLUMN: Record<string, string> = {
  nome: 'name', cpf: 'cpf', data_nascimento: 'birth_date', telefone: 'phone_whatsapp', email: 'email',
  prontuario: 'medical_record', carteirinha: 'card_number', carteirinha_validade: 'card_valid_until', cns: 'cns',
};

export async function updatePatient(db: Db, ctx: Ctx, id: string, b: UpdateInput) {
  const before = await getPatient(db, id);
  // Trocar o convênio sem informar plano limpa o plano antigo (ele pertencia ao convênio anterior).
  const convenio = b.convenio_id !== undefined ? b.convenio_id : before.convenio_id;
  const plano = b.plano_id !== undefined ? b.plano_id : b.convenio_id !== undefined ? null : before.plano_id;
  await checkPlan(db, convenio, plano);

  const sets: string[] = [];
  const vals: unknown[] = [id];
  for (const [k, col] of Object.entries(COLUMN)) {
    const v = (b as Record<string, unknown>)[k];
    if (v === undefined || (k === 'prontuario' && !v)) continue;   // prontuário nunca fica vazio
    vals.push(v); sets.push(`${col} = $${vals.length}`);
  }
  vals.push(convenio ?? null); sets.push(`insurer_id = $${vals.length}`);
  vals.push(plano ?? null); sets.push(`plan_id = $${vals.length}`);
  await guarded(db, () => db.query(`UPDATE patients SET ${sets.join(', ')} WHERE id = $1`, vals));

  const after = await getPatient(db, id);
  const diff = Object.fromEntries(Object.keys(after)
    .filter((k) => after[k] !== before[k])
    // CPF e telefone ficam cifrados no banco: a auditoria guarda só a forma mascarada
    .map((k) => [k, k === 'cpf' ? { de: maskCpf(before[k]), para: maskCpf(after[k]) }
                  : k === 'telefone' ? { de: maskPhone(before[k]), para: maskPhone(after[k]) } : { de: before[k], para: after[k] }]));
  if (Object.keys(diff).length)
    await audit(db, ctx, { entity: 'patient', entityId: id, action: 'atualizacao_cadastro', diff });
  return after;
}
