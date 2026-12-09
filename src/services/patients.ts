import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { isValidCpf, normalizePhone } from '../lib/format.js';
import { audit } from './audit.js';

export interface PatientInput {
  id?: string; cpf?: string; telefone?: string; prontuario?: string;
  nome?: string; data_nascimento?: string; convenio_id?: string; plano_id?: string;
  carteirinha?: string; carteirinha_validade?: string;
}

export interface PatientLookup { id?: string; cpf?: string; telefone?: string; prontuario?: string }

export async function findPatients(db: Db, q: PatientLookup) {
  if (q.id) return (await db.query(`SELECT * FROM patients WHERE id = $1`, [q.id])).rows;
  if (q.cpf) return (await db.query(`SELECT * FROM patients WHERE cpf_hash = private.pii_hash($1)`, [q.cpf.replace(/\D/g, '')])).rows;
  if (q.prontuario) return (await db.query(`SELECT * FROM patients WHERE medical_record = $1`, [q.prontuario])).rows;
  if (q.telefone) return (await db.query(`SELECT * FROM patients WHERE phone_hash = private.pii_hash($1) ORDER BY name`, [normalizePhone(q.telefone)])).rows;
  throw new AppError(400, 'IDENTIFICACAO_OBRIGATORIA', 'Informe telefone, cpf ou prontuario');
}

/**
 * Identifica o paciente (CPF > prontuário > id > telefone). Um telefone pode ser compartilhado
 * por familiares: se houver mais de um paciente, exige CPF. Opcionalmente cria um cadastro mínimo.
 * O registro do paciente é travado (FOR UPDATE) para serializar agendamentos simultâneos dele.
 */
export async function resolvePatient(db: Db, ctx: Ctx, input: PatientInput) {
  const keys: PatientLookup[] = [];
  if (input.cpf) keys.push({ cpf: input.cpf });
  if (input.prontuario) keys.push({ prontuario: input.prontuario });
  if (input.id && !ctx.isBot) keys.push({ id: input.id });
  if (input.telefone && !input.cpf) keys.push({ telefone: input.telefone });
  for (const k of keys) {
    const found = await findPatients(db, k);
    if (found.length > 1)
      throw new AppError(409, 'PACIENTE_AMBIGUO', 'Mais de um paciente com este telefone. Peça o CPF ao paciente.',
        found.map((p: any) => ({ nome: p.name.split(' ')[0] })));
    if (found.length === 1) {
      const p = found[0];
      // Para o bot: o telefone da conversa precisa bater com o cadastro quando identificado por CPF
      if (ctx.isBot && input.telefone && p.phone_whatsapp && p.phone_whatsapp !== normalizePhone(input.telefone) && !k.telefone)
        throw new AppError(403, 'TELEFONE_DIVERGENTE', 'O WhatsApp desta conversa não corresponde ao cadastro do paciente. Encaminhe para atendimento humano.');
      return (await db.query(`SELECT * FROM patients WHERE id = $1 FOR UPDATE`, [p.id])).rows[0];
    }
  }
  // Cadastro mínimo
  if (ctx.isBot && !ctx.settings.bot_can_create_patient)
    throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO', 'Paciente não cadastrado. Encaminhe para a recepção.');
  if (!input.nome || !input.cpf || !input.telefone || !input.data_nascimento)
    throw new AppError(404, 'PACIENTE_NAO_ENCONTRADO',
      'Paciente não cadastrado. Para cadastro mínimo envie nome, cpf, telefone e data_nascimento.');
  if (!isValidCpf(input.cpf)) throw new AppError(422, 'CPF_INVALIDO', 'CPF inválido');
  const { rows } = await db.query(
    `INSERT INTO patients (tenant_id, name, cpf, birth_date, phone_whatsapp, medical_record, insurer_id, plan_id, card_number, card_valid_until)
     VALUES ($1,$2,$3,$4,$5, 'PR-' || lpad(nextval('patient_mrn_seq')::text, 6, '0'), $6,$7,$8,$9) RETURNING *`,
    [ctx.tenantId, input.nome.trim(), input.cpf.replace(/\D/g, ''), input.data_nascimento, normalizePhone(input.telefone),
     input.convenio_id ?? null, input.plano_id ?? null, input.carteirinha ?? null, input.carteirinha_validade ?? null]);
  await audit(db, ctx, { entity: 'patient', entityId: rows[0].id, action: 'cadastro_minimo', newStatus: 'ativo',
                         reason: 'Cadastro criado durante agendamento' });
  return rows[0];
}
