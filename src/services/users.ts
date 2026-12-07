/** Login por usuário (e-mail + senha), sessões e gestão de usuários pelo admin do hospital. */
import crypto from 'node:crypto';
import { z } from 'zod';
import { pool, type Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { dummyHash, hashPassword, passwordProblem, sha256, tempPassword, verifyPassword } from '../lib/password.js';
import { audit } from './audit.js';

export const SESSION_TTL_HOURS = 12;
export const SESSION_IDLE_MINUTES = 120;
export const SESSION_TOKEN_RE = /^lss_[A-Za-z0-9]{43}$/;
const ROLES = ['recepcao', 'farmacia', 'faturamento', 'admin'] as const;

const email = z.string().trim().toLowerCase().email('e-mail inválido').max(200);

// ------------------------------------------------------------------ login / sessão
export const loginSchema = z.object({ email, senha: z.string().min(1).max(200) });

/** Limite simples por IP (memória do processo): 20 tentativas em 15 min. */
const attemptsByIp = new Map<string, number[]>();
function ipLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (attemptsByIp.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
  recent.push(now);
  attemptsByIp.set(ip, recent);
  if (attemptsByIp.size > 10_000) attemptsByIp.clear();
  return recent.length > 20;
}

const invalid = () => new AppError(401, 'LOGIN_INVALIDO', 'E-mail ou senha incorretos');

export async function login(b: z.infer<typeof loginSchema>, ip: string, userAgent: string) {
  if (ipLimited(ip)) throw new AppError(429, 'MUITAS_TENTATIVAS', 'Muitas tentativas deste computador. Aguarde 15 minutos.');
  const u = (await pool.query('SELECT * FROM auth_user_lookup($1)', [b.email])).rows[0];
  // Confere a senha mesmo sem usuário, para não revelar pelo tempo quais e-mails existem.
  const ok = await verifyPassword(b.senha, u?.password_hash ?? (await dummyHash()));
  if (!u || !u.active || !u.tenant_active) throw invalid();
  if (u.locked_until && new Date(u.locked_until) > new Date())
    throw new AppError(423, 'USUARIO_BLOQUEADO', 'Usuário bloqueado por excesso de tentativas. Tente de novo em 15 minutos ou peça ao administrador para redefinir a senha.');
  if (!ok) {
    const lockedUntil = (await pool.query('SELECT auth_login_failed($1) AS l', [u.user_id])).rows[0].l;
    if (lockedUntil && new Date(lockedUntil) > new Date())
      throw new AppError(423, 'USUARIO_BLOQUEADO', 'Senha incorreta 5 vezes. Usuário bloqueado por 15 minutos.');
    throw invalid();
  }
  const token = 'lss_' + crypto.randomBytes(32).toString('base64url').replace(/[-_]/g, 'A').slice(0, 43);
  const exp = (await pool.query('SELECT auth_login_ok($1,$2,$3,$4,$5) AS e',
    [u.user_id, sha256(token), ip, userAgent, SESSION_TTL_HOURS])).rows[0].e;
  return { token, expira_em: exp };
}

/** Usado pelo middleware de autenticação. */
export async function sessionFromToken(token: string) {
  return (await pool.query('SELECT * FROM auth_session($1, $2)', [sha256(token), SESSION_IDLE_MINUTES])).rows[0] ?? null;
}

export async function logout(db: Db, ctx: Ctx) {
  if (ctx.sessionId) await db.query(`UPDATE user_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL`, [ctx.sessionId]);
}

export const changePasswordSchema = z.object({ senha_atual: z.string().min(1).max(200), nova_senha: z.string().max(200) });

export async function changePassword(db: Db, ctx: Ctx, b: z.infer<typeof changePasswordSchema>) {
  if (ctx.actorType !== 'user') throw new AppError(400, 'SOMENTE_USUARIOS', 'Chaves de API não têm senha');
  const u = (await db.query(`SELECT email, password_hash FROM users WHERE id = $1`, [ctx.actorId])).rows[0];
  if (!(await verifyPassword(b.senha_atual, u.password_hash))) throw new AppError(422, 'SENHA_ATUAL_INCORRETA', 'Senha atual incorreta');
  if (b.nova_senha === b.senha_atual) throw new AppError(422, 'SENHA_REPETIDA', 'A nova senha precisa ser diferente da atual');
  const problem = passwordProblem(b.nova_senha, u.email);
  if (problem) throw new AppError(422, 'SENHA_FRACA', problem);
  await db.query(`UPDATE users SET password_hash = $2, must_change_password = false, password_changed_at = now() WHERE id = $1`,
    [ctx.actorId, await hashPassword(b.nova_senha)]);
  // Encerra as outras sessões abertas desse usuário (ex.: outro computador)
  await db.query(`UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`, [ctx.actorId, ctx.sessionId]);
  await audit(db, ctx, { entity: 'user', entityId: ctx.actorId, action: 'troca_de_senha' });
  return { ok: true };
}

// ------------------------------------------------------------------ gestão (admin)
export const userCreateSchema = z.object({
  nome: z.string().trim().min(3, 'informe o nome completo').max(120),
  email,
  papel: z.enum(ROLES),
});
export const userUpdateSchema = z.object({
  nome: z.string().trim().min(3).max(120).optional(),
  papel: z.enum(ROLES).optional(),
  ativo: z.boolean().optional(),
});

const USER_COLS = `id, name AS nome, email, role AS papel, active AS ativo, must_change_password AS troca_senha_pendente,
  (locked_until IS NOT NULL AND locked_until > now()) AS bloqueado, last_login_at AS ultimo_acesso, created_at AS criado_em`;

export async function listUsers(db: Db) {
  return (await db.query(`SELECT ${USER_COLS} FROM users ORDER BY active DESC, name`)).rows;
}

export async function createUser(db: Db, ctx: Ctx, b: z.infer<typeof userCreateSchema>) {
  const senha = tempPassword();
  await db.query('SAVEPOINT user_ins');
  try {
    const { rows } = await db.query(
      `INSERT INTO users (tenant_id, name, email, role, password_hash, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${USER_COLS}`,
      [ctx.tenantId, b.nome, b.email, b.papel, await hashPassword(senha), ctx.actorName]);
    await db.query('RELEASE SAVEPOINT user_ins');
    await audit(db, ctx, { entity: 'user', entityId: rows[0].id, action: 'usuario_criado', newStatus: b.papel, reason: b.email });
    return { usuario: rows[0], senha_provisoria: senha };
  } catch (e: any) {
    await db.query('ROLLBACK TO SAVEPOINT user_ins');
    if (e?.code === '23505') throw new AppError(409, 'EMAIL_EM_USO', 'Já existe um usuário com este e-mail');
    throw e;
  }
}

async function getUser(db: Db, id: string) {
  const u = (await db.query(`SELECT ${USER_COLS} FROM users WHERE id = $1`, [id])).rows[0];
  if (!u) throw new AppError(404, 'USUARIO_NAO_ENCONTRADO', 'Usuário não encontrado');
  return u;
}

/** Não deixa o hospital ficar sem nenhum admin ativo. */
async function ensureAnotherAdmin(db: Db, exceptId: string) {
  const n = (await db.query(`SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND active AND id <> $1`, [exceptId])).rows[0].n;
  if (!n) throw new AppError(422, 'ULTIMO_ADMIN', 'O hospital precisa de pelo menos um administrador ativo');
}

export async function updateUser(db: Db, ctx: Ctx, id: string, b: z.infer<typeof userUpdateSchema>) {
  const before = await getUser(db, id);
  const losingAdmin = before.papel === 'admin' && before.ativo && ((b.papel && b.papel !== 'admin') || b.ativo === false);
  if (losingAdmin) await ensureAnotherAdmin(db, id);
  await db.query(`UPDATE users SET name = coalesce($2, name), role = coalesce($3::api_role, role), active = coalesce($4, active) WHERE id = $1`,
    [id, b.nome ?? null, b.papel ?? null, b.ativo ?? null]);
  // Desativar ou mudar o papel encerra as sessões abertas (o novo papel vale no próximo login).
  if (b.ativo === false || (b.papel && b.papel !== before.papel))
    await db.query(`UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
  const after = await getUser(db, id);
  const diff = Object.fromEntries(['nome', 'papel', 'ativo'].filter((k) => after[k] !== before[k]).map((k) => [k, { de: before[k], para: after[k] }]));
  if (Object.keys(diff).length)
    await audit(db, ctx, { entity: 'user', entityId: id, action: 'usuario_alterado', oldStatus: before.ativo ? 'ativo' : 'inativo',
                           newStatus: after.ativo ? 'ativo' : 'inativo', diff });
  return after;
}

export async function resetPassword(db: Db, ctx: Ctx, id: string) {
  const u = await getUser(db, id);
  const senha = tempPassword();
  await db.query(`UPDATE users SET password_hash = $2, must_change_password = true, failed_attempts = 0, locked_until = NULL WHERE id = $1`,
    [id, await hashPassword(senha)]);
  await db.query(`UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
  await audit(db, ctx, { entity: 'user', entityId: id, action: 'senha_redefinida', reason: u.email });
  return { usuario: await getUser(db, id), senha_provisoria: senha };
}
