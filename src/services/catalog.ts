import type { Db } from '../db.js';
import { AppError, notFound } from '../lib/errors.js';

export interface Procedure {
  id: string; code: string; name: string;
  appointment_type: 'consulta' | 'exame' | 'cirurgia' | 'medicacao';
  default_subtype: 'primeira_consulta' | 'retorno' | 'parecer' | 'exame' | 'cirurgia' | 'infusao';
  exam_modality: string | null; specialty_id: string | null;
  duration_minutes: number; turnover_minutes: number; room_kind: string;
  preparo_id: string | null; bot_bookable: boolean; requires_pharma_validation: boolean;
  rpa_minutes: number; postop_bed_kind: 'enfermaria' | 'apartamento' | 'uti' | null; postop_days: number;
  price_particular: number;
}
export interface TherapyProtocol {
  id: string; code: string; name: string; procedure_id: string;
  premedication_minutes: number; infusion_minutes: number; observation_minutes: number; requires_bed: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Aceita UUID ou código (TUSS interno) — códigos são mais robustos para LLMs. */
export async function getProcedure(db: Db, idOrCode: string): Promise<Procedure> {
  const col = UUID.test(idOrCode) ? 'id' : 'code';
  const { rows } = await db.query(`SELECT * FROM procedures WHERE ${col} = $1 AND active`, [idOrCode]);
  if (!rows[0]) throw notFound(`Procedimento '${idOrCode}'`);
  return rows[0];
}

export async function getProtocol(db: Db, idOrCode: string, procedure?: Procedure): Promise<TherapyProtocol> {
  const col = UUID.test(idOrCode) ? 'id' : 'code';
  const { rows } = await db.query(`SELECT * FROM therapy_protocols WHERE ${col} = $1`, [idOrCode]);
  if (!rows[0]) throw notFound(`Protocolo terapêutico '${idOrCode}'`);
  if (procedure && rows[0].procedure_id !== procedure.id)
    throw new AppError(422, 'PROTOCOLO_INCOMPATIVEL', `Protocolo ${rows[0].code} não pertence ao procedimento ${procedure.code}`);
  return rows[0];
}

export async function resolveSpecialty(db: Db, idOrCode: string): Promise<string> {
  const col = UUID.test(idOrCode) ? 'id' : 'code';
  const { rows } = await db.query(`SELECT id FROM specialties WHERE ${col} = $1`, [idOrCode]);
  if (!rows[0]) throw notFound(`Especialidade '${idOrCode}'`);
  return rows[0].id;
}

/**
 * Tempo de ocupação do recurso:
 *  - infusão: duração DINÂMICA = pré-medicação + infusão + observação (protocolo) + setup da poltrona
 *  - demais: duração do procedimento + turnover (limpeza/preparo de sala)
 */
export function occupancyMinutes(p: Procedure, protocol?: TherapyProtocol | null): number {
  if (p.appointment_type === 'medicacao' && protocol)
    return protocol.premedication_minutes + protocol.infusion_minutes + protocol.observation_minutes + p.turnover_minutes;
  return p.duration_minutes + p.turnover_minutes;
}

export async function getPreparo(db: Db, preparoId: string | null) {
  if (!preparoId) return null;
  const { rows } = await db.query(
    `SELECT code, title, fasting_hours, suspend_medications, requires_contrast, requires_companion, instructions, whatsapp_text
       FROM preparos WHERE id = $1`, [preparoId]);
  const p = rows[0];
  return p && {
    codigo: p.code, titulo: p.title, jejum_horas: p.fasting_hours, suspender_medicamentos: p.suspend_medications,
    usa_contraste: p.requires_contrast, exige_acompanhante: p.requires_companion,
    instrucoes: p.instructions, texto_whatsapp: p.whatsapp_text,
  };
}
