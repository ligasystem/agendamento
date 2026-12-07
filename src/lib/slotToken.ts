import crypto from 'node:crypto';
import { config } from '../config.js';
import { AppError } from './errors.js';

/**
 * Slot "selado": o agente de IA recebe um token opaco por horário disponível e
 * só pode agendar exatamente aquele recurso/horário. A disponibilidade é
 * sempre revalidada sob lock dentro da transação de agendamento.
 */
export interface SlotPayload {
  tn: string;              // tenant
  pc: string;              // procedure_id
  tp: string | null;       // therapy_protocol_id
  s: string;               // start ISO
  e: string;               // end ISO
  pf: string | null;       // professional_id
  rm: string;              // room_id
  eq: string | null;       // equipment_id
  ch: string | null;       // chair_id
  bd: string | null;       // bed_id (cirurgia)
  exp: number;             // epoch seconds
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const sign = (data: string) => crypto.createHmac('sha256', config.slotTokenSecret).update(data).digest('base64url');

export function encodeSlot(p: Omit<SlotPayload, 'exp'>): string {
  const body = b64(JSON.stringify({ ...p, exp: Math.floor(Date.now() / 1000) + config.slotTokenTtlSeconds }));
  return `${body}.${sign(body)}`;
}

export function decodeSlot(token: string, tenantId: string): SlotPayload {
  const [body, sig] = token.split('.');
  if (!body || !sig) throw new AppError(400, 'SLOT_TOKEN_INVALIDO', 'slot_token malformado');
  const expected = sign(body);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)))
    throw new AppError(400, 'SLOT_TOKEN_INVALIDO', 'Assinatura do slot_token inválida');
  const p = JSON.parse(Buffer.from(body, 'base64url').toString()) as SlotPayload;
  if (p.tn !== tenantId) throw new AppError(400, 'SLOT_TOKEN_INVALIDO', 'slot_token de outro tenant');
  if (p.exp < Date.now() / 1000)
    throw new AppError(410, 'SLOT_TOKEN_EXPIRADO', 'O horário consultado expirou; consulte /availability novamente');
  return p;
}
