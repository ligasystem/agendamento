import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { pool } from '../db.js';
import { AppError, forbidden } from '../lib/errors.js';

export type Role = 'api_bot_whatsapp' | 'recepcao' | 'farmacia' | 'faturamento' | 'admin';
export type Origin = 'whatsapp_ia' | 'recepcao' | 'sistema';

export interface TenantSettings {
  bot_min_lead_hours: number;
  bot_cancel_min_hours: number;
  bot_can_create_patient: boolean;
  block_on_financial_pendency: boolean;
  inventory_policy: 'block' | 'alert';
  reminder_hours: number[];
}

/** Contexto de segurança de cada requisição (quem, de qual tenant, por qual canal). */
export interface Ctx {
  tenantId: string;
  tenantName: string;
  timezone: string;
  apiKeyId: string;
  actorName: string;
  role: Role;
  origin: Origin;
  isBot: boolean;
  settings: TenantSettings;
  licenses: Record<string, boolean>;
  requestId: string;
  ip: string;
}

declare global {
  namespace Express {
    interface Request { ctx: Ctx }
  }
}

/** Aceita "Authorization: Bearer onco_<prefixo>_<segredo>" ou "X-API-Key: ...". */
export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.header('authorization');
    const raw = header?.startsWith('Bearer ') ? header.slice(7).trim() : req.header('x-api-key');
    const m = raw?.match(/^onco_([a-z0-9]+)_([A-Za-z0-9]+)$/);
    if (!raw || !m) throw new AppError(401, 'NAO_AUTENTICADO', 'API Key ausente ou malformada');
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    const { rows } = await pool.query('SELECT * FROM auth_api_key($1, $2)', [m[1], hash]);
    if (!rows[0]) throw new AppError(401, 'NAO_AUTENTICADO', 'API Key inválida, expirada ou tenant inativo');
    const r = rows[0];
    const isBot = r.role === 'api_bot_whatsapp';
    if (!r.licenses?.agendamento) throw new AppError(402, 'LICENCA_INATIVA', 'Licença do módulo de agendamento inativa');
    if (isBot && !r.licenses?.whatsapp) throw new AppError(402, 'LICENCA_INATIVA', 'Licença do módulo WhatsApp inativa');
    req.ctx = {
      tenantId: r.tenant_id, tenantName: r.tenant_name, timezone: r.tenant_timezone,
      apiKeyId: r.api_key_id, actorName: r.key_name, role: r.role,
      origin: isBot ? 'whatsapp_ia' : 'recepcao', isBot,
      settings: r.settings, licenses: r.licenses,
      requestId: (req.header('x-request-id') ?? crypto.randomUUID()).slice(0, 64),
      ip: req.ip ?? '',
    };
    next();
  } catch (e) { next(e); }
}

export const allow = (...roles: Role[]) => (req: Request, _res: Response, next: NextFunction) =>
  roles.includes(req.ctx.role) || req.ctx.role === 'admin' ? next() : next(forbidden());

export const BOT_AND_STAFF: Role[] = ['api_bot_whatsapp', 'recepcao', 'admin'];
export const STAFF: Role[] = ['recepcao', 'farmacia', 'faturamento', 'admin'];
