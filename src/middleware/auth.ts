import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { pool } from '../db.js';
import { AppError, forbidden } from '../lib/errors.js';
import { SESSION_TOKEN_RE, sessionFromToken } from '../services/users.js';

export type Role = 'api_bot_whatsapp' | 'recepcao' | 'farmacia' | 'faturamento' | 'admin' | 'integracao_fhir';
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
  /** 'user' = pessoa logada (e-mail/senha); 'api_key' = integração ou estação com chave. */
  actorType: 'user' | 'api_key';
  /** id do usuário ou da chave de API */
  actorId: string;
  actorName: string;
  /** só para usuários */
  sessionId?: string;
  email?: string;
  mustChangePassword?: boolean;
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

/** Rotas liberadas enquanto o usuário ainda precisa trocar a senha provisória. */
const ALLOWED_BEFORE_PASSWORD_CHANGE = new Set(['GET /me', 'POST /auth/password', 'POST /auth/logout']);

/**
 * Aceita "Authorization: Bearer <credencial>" ou "X-API-Key: ...":
 *  - lss_<token>              → sessão de usuário (login por e-mail e senha)
 *  - ls_<prefixo>_<segredo>   → chave de API (agente do WhatsApp e integrações)
 */
export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.header('authorization');
    const raw = header?.startsWith('Bearer ') ? header.slice(7).trim() : req.header('x-api-key');
    const requestId = (req.header('x-request-id') ?? crypto.randomUUID()).slice(0, 64);

    if (raw && SESSION_TOKEN_RE.test(raw)) {
      const s = await sessionFromToken(raw);
      if (!s) throw new AppError(401, 'SESSAO_EXPIRADA', 'Sessão encerrada ou expirada. Entre de novo.');
      if (!s.licenses?.agendamento) throw new AppError(402, 'LICENCA_INATIVA', 'Licença do módulo de agendamento inativa');
      req.ctx = {
        tenantId: s.tenant_id, tenantName: s.tenant_name, timezone: s.tenant_timezone,
        actorType: 'user', actorId: s.user_id, actorName: s.user_name, sessionId: s.session_id, email: s.email,
        mustChangePassword: s.must_change_password, role: s.role, origin: 'recepcao', isBot: false,
        settings: s.settings, licenses: s.licenses, requestId, ip: req.ip ?? '',
      };
      if (s.must_change_password && !ALLOWED_BEFORE_PASSWORD_CHANGE.has(`${req.method} ${req.path}`))
        throw new AppError(403, 'TROCA_DE_SENHA_OBRIGATORIA', 'Troque a senha provisória antes de continuar');
      return next();
    }

    const m = raw?.match(/^ls_([a-z0-9]+)_([A-Za-z0-9]+)$/);
    if (!raw || !m) throw new AppError(401, 'NAO_AUTENTICADO', 'Credencial ausente ou malformada');
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    const { rows } = await pool.query('SELECT * FROM auth_api_key($1, $2)', [m[1], hash]);
    if (!rows[0]) throw new AppError(401, 'NAO_AUTENTICADO', 'API Key inválida, expirada ou tenant inativo');
    const r = rows[0];
    const isBot = r.role === 'api_bot_whatsapp';
    if (!r.licenses?.agendamento) throw new AppError(402, 'LICENCA_INATIVA', 'Licença do módulo de agendamento inativa');
    if (isBot && !r.licenses?.whatsapp) throw new AppError(402, 'LICENCA_INATIVA', 'Licença do módulo WhatsApp inativa');
    req.ctx = {
      tenantId: r.tenant_id, tenantName: r.tenant_name, timezone: r.tenant_timezone,
      actorType: 'api_key', actorId: r.api_key_id, actorName: r.key_name, role: r.role,
      origin: isBot ? 'whatsapp_ia' : 'recepcao', isBot,
      settings: r.settings, licenses: r.licenses, requestId, ip: req.ip ?? '',
    };
    next();
  } catch (e) { next(e); }
}

export const allow = (...roles: Role[]) => (req: Request, _res: Response, next: NextFunction) =>
  roles.includes(req.ctx.role) || req.ctx.role === 'admin' ? next() : next(forbidden());

export const BOT_AND_STAFF: Role[] = ['api_bot_whatsapp', 'recepcao', 'admin'];
export const STAFF: Role[] = ['recepcao', 'farmacia', 'faturamento', 'admin'];
