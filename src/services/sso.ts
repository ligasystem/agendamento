/**
 * Login pelo provedor do hospital: OpenID Connect, fluxo authorization code com PKCE (ADR-062).
 * Sem dependências novas: descoberta e JWKS por fetch, assinatura do id_token conferida com node:crypto (RS256/ES256).
 * O usuário precisa existir no LigaSystem (mesmo e-mail); o SSO só substitui a senha, não cria contas nem muda papéis.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { pool, type Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { audit } from './audit.js';
import { SESSION_TTL_HOURS } from './users.js';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const b64url = (b: Buffer) => b.toString('base64url');
const aleatorio = () => b64url(crypto.randomBytes(32));

// ------------------------------------------------------------------ descoberta e chaves (cache de 1 h)
interface Descoberta { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }
const cache = new Map<string, { em: number; doc: Descoberta; jwks?: { em: number; keys: any[] } }>();

async function buscarJson(url: string, init?: RequestInit) {
  let r: Response;
  try { r = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) }); }
  catch { throw new AppError(502, 'SSO_PROVEDOR_ERRO', `O provedor não respondeu em ${new URL(url).host}`); }
  const corpo = await r.json().catch(() => null);
  if (!r.ok) throw new AppError(502, 'SSO_PROVEDOR_ERRO', `O provedor respondeu ${r.status} em ${new URL(url).pathname}`, corpo?.error ?? undefined);
  return corpo;
}

export async function descobrir(issuer: string): Promise<Descoberta> {
  const c = cache.get(issuer);
  if (c && Date.now() - c.em < 3_600_000) return c.doc;
  const doc = await buscarJson(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  if (!doc?.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri)
    throw new AppError(502, 'SSO_PROVEDOR_ERRO', 'A configuração OpenID do provedor está incompleta');
  if (doc.issuer.replace(/\/$/, '') !== issuer.replace(/\/$/, ''))
    throw new AppError(502, 'SSO_PROVEDOR_ERRO', `O provedor se identifica como ${doc.issuer}, não ${issuer}`);
  cache.set(issuer, { em: Date.now(), doc });
  return doc;
}

async function chave(issuer: string, kid: string | undefined, forcar = false) {
  const c = cache.get(issuer)!;
  if (forcar || !c.jwks || Date.now() - c.jwks.em > 3_600_000) c.jwks = { em: Date.now(), keys: (await buscarJson(c.doc.jwks_uri)).keys ?? [] };
  return c.jwks.keys.find((k) => (kid ? k.kid === kid : true) && (!k.use || k.use === 'sig'));
}

/** Confere assinatura e claims do id_token. Devolve as claims. */
export async function validarIdToken(idToken: string, o: { issuer: string; clientId: string; nonce: string }) {
  const partes = idToken.split('.');
  if (partes.length !== 3) throw new AppError(401, 'SSO_TOKEN_INVALIDO', 'id_token malformado');
  const [h, p, s] = partes;
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  const alg = header.alg as string;
  if (!['RS256', 'ES256'].includes(alg)) throw new AppError(401, 'SSO_TOKEN_INVALIDO', `Algoritmo não aceito: ${alg}`);
  await descobrir(o.issuer);
  const jwk = (await chave(o.issuer, header.kid)) ?? (await chave(o.issuer, header.kid, true));   // chave nova do provedor
  if (!jwk) throw new AppError(401, 'SSO_TOKEN_INVALIDO', 'Chave de assinatura desconhecida');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${p}`), alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key, Buffer.from(s, 'base64url'));
  if (!ok) throw new AppError(401, 'SSO_TOKEN_INVALIDO', 'Assinatura do id_token inválida');
  const agora = Date.now() / 1000;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss?.replace(/\/$/, '') !== o.issuer.replace(/\/$/, '')) throw new AppError(401, 'SSO_TOKEN_INVALIDO', 'Emissor do id_token não confere');
  if (!aud.includes(o.clientId) || (aud.length > 1 && claims.azp && claims.azp !== o.clientId))
    throw new AppError(401, 'SSO_TOKEN_INVALIDO', 'id_token emitido para outro cliente');
  if (typeof claims.exp !== 'number' || claims.exp < agora - 60) throw new AppError(401, 'SSO_TOKEN_INVALIDO', 'id_token vencido');
  if (typeof claims.iat === 'number' && claims.iat > agora + 300) throw new AppError(401, 'SSO_TOKEN_INVALIDO', 'id_token emitido no futuro');
  if (claims.nonce !== o.nonce) throw new AppError(401, 'SSO_TOKEN_INVALIDO', 'nonce não confere');
  if (!claims.sub) throw new AppError(401, 'SSO_TOKEN_INVALIDO', 'id_token sem sub');
  return claims;
}

// ------------------------------------------------------------------ fluxo de login
/** Cada início grava uma linha (10 min): 60 inícios/descobertas por IP a cada 15 min, como o login por senha. */
const porIp = new Map<string, number[]>();
export function limitarIp(ip: string) {
  const agora = Date.now();
  const r = (porIp.get(ip) ?? []).filter((t) => agora - t < 15 * 60_000);
  r.push(agora); porIp.set(ip, r);
  if (porIp.size > 10_000) porIp.clear();
  if (r.length > 60) throw new AppError(429, 'MUITAS_TENTATIVAS', 'Muitas tentativas de login. Aguarde alguns minutos.');
}

export const descobrirSchema = z.object({ email: z.string().trim().toLowerCase().email() });

/** E-mail → hospital com SSO para o domínio. Só revela se o domínio usa SSO, não se o e-mail existe. */
export async function descobrirPorEmail(email: string) {
  const { rows: [t] } = await pool.query(`SELECT tenant_id FROM auth_sso_discover($1)`, [email]);
  return t ? { sso: true, url: `/api/v1/auth/sso/start?t=${t.tenant_id}&login_hint=${encodeURIComponent(email)}` } : { sso: false };
}

/** Monta a ida ao provedor: state, nonce e PKCE guardados por 10 minutos. */
export async function iniciar(tenantId: string, redirectUri: string, loginHint?: string) {
  if (!/^[0-9a-f-]{36}$/i.test(tenantId)) throw new AppError(400, 'SSO_INDISPONIVEL', 'Hospital inválido');
  const { rows: [cfg] } = await pool.query(`SELECT * FROM auth_sso_config($1)`, [tenantId]);
  if (!cfg) throw new AppError(404, 'SSO_INDISPONIVEL', 'Este hospital não usa login pelo provedor');
  const doc = await descobrir(cfg.issuer);
  const [state, nonce, verifier] = [aleatorio(), aleatorio(), aleatorio()];
  await pool.query(`SELECT auth_sso_begin($1, $2, $3, $4, $5)`, [tenantId, sha256(state), nonce, verifier, redirectUri]);
  const u = new URL(doc.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code', client_id: cfg.client_id, redirect_uri: redirectUri, scope: 'openid email profile',
    state, nonce, code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
    ...(loginHint && loginHint.length <= 254 ? { login_hint: loginHint } : {}),
  }).toString();
  return u.toString();
}

/** Volta do provedor: consome o state, troca o código, valida o id_token e abre a sessão do usuário. */
export async function concluir(q: { code?: string; state?: string; error?: string; error_description?: string }, ip: string, userAgent: string) {
  if (q.error) throw new AppError(401, 'SSO_CANCELADO', q.error_description ?? `O provedor recusou: ${q.error}`);
  if (!q.code || !q.state) throw new AppError(400, 'SSO_RESPOSTA_INVALIDA', 'Resposta do provedor sem code ou state');
  const { rows: [st] } = await pool.query(`SELECT * FROM auth_sso_consume($1)`, [sha256(q.state)]);
  if (!st) throw new AppError(401, 'SSO_ESTADO_INVALIDO', 'Login expirado ou já usado. Comece de novo.');
  const { rows: [cfg] } = await pool.query(`SELECT * FROM auth_sso_config($1)`, [st.tenant_id]);
  if (!cfg) throw new AppError(404, 'SSO_INDISPONIVEL', 'O login pelo provedor foi desligado neste hospital');
  const doc = await descobrir(cfg.issuer);
  const tok = await buscarJson(doc.token_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: q.code, redirect_uri: st.redirect_uri,
                                client_id: cfg.client_id, ...(cfg.client_secret ? { client_secret: cfg.client_secret } : {}),
                                code_verifier: st.code_verifier }),
  });
  if (!tok?.id_token) throw new AppError(502, 'SSO_PROVEDOR_ERRO', 'O provedor não devolveu id_token');
  const c = await validarIdToken(tok.id_token, { issuer: cfg.issuer, clientId: cfg.client_id, nonce: st.nonce });
  const email = String(c.email ?? (String(c.preferred_username ?? '').includes('@') ? c.preferred_username : '')).trim().toLowerCase();
  if (!email) throw new AppError(401, 'SSO_SEM_EMAIL', 'O provedor não informou o e-mail. Peça ao TI para liberar o escopo email.');
  if (c.email_verified === false) throw new AppError(401, 'SSO_EMAIL_NAO_VERIFICADO', 'O e-mail não está verificado no provedor');
  if (!cfg.domains.includes(email.split('@')[1])) throw new AppError(403, 'SSO_DOMINIO', `O e-mail ${email} não é de um domínio deste hospital`);
  const { rows: [u] } = await pool.query(`SELECT auth_sso_user($1, $2, $3) AS id`, [st.tenant_id, email, String(c.sub)]);
  if (!u.id) throw new AppError(403, 'SSO_SEM_USUARIO', `Não há usuário ativo com o e-mail ${email} neste hospital (ou a conta está ligada a outra identidade do provedor). Fale com o administrador.`);
  const token = 'lss_' + crypto.randomBytes(32).toString('base64url').replace(/[-_]/g, 'A').slice(0, 43);
  const exp = (await pool.query('SELECT auth_sso_login($1,$2,$3,$4,$5) AS e', [u.id, sha256(token), ip, userAgent, SESSION_TTL_HOURS])).rows[0].e;
  return { token, expira_em: exp };
}

// ------------------------------------------------------------------ configuração (admin do hospital)
const dominio = z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/, 'domínio inválido (ex.: hospital.org.br)');
export const ssoConfigSchema = z.object({
  emissor: z.string().trim().url().refine((u) => u.startsWith('https://') || !process.env.NODE_ENV?.startsWith('prod'), 'use https'),
  client_id: z.string().trim().min(1).max(300),
  client_secret: z.string().min(1).max(500).optional(),     // só se troca; nunca volta na leitura
  dominios: z.array(dominio).min(1).max(10),
  ativo: z.boolean(),
  exigir_sso: z.boolean().default(false),
});

export async function lerConfig(db: Db, redirectUri: string) {
  const { rows: [s] } = await db.query(`SELECT issuer, client_id, domains, enabled, require_sso, client_secret_enc IS NOT NULL AS tem_segredo, updated_at, updated_by FROM tenant_sso`);
  return {
    configurado: !!s, emissor: s?.issuer ?? null, client_id: s?.client_id ?? null, dominios: s?.domains ?? [], ativo: s?.enabled ?? false,
    exigir_sso: s?.require_sso ?? false, segredo_definido: s?.tem_segredo ?? false, atualizado_em: s?.updated_at ?? null, atualizado_por: s?.updated_by ?? null,
    redirect_uri: redirectUri,
  };
}

export async function salvarConfig(db: Db, ctx: Ctx, b: z.infer<typeof ssoConfigSchema>, redirectUri: string) {
  const dominios = [...new Set(b.dominios)];
  const { rows: [o] } = await db.query(`SELECT sso_dominios_de_outros($1::text[]) AS d`, [dominios]);
  if (o.d.length) throw new AppError(409, 'SSO_DOMINIO_EM_USO', `Domínio já usado por outro hospital: ${o.d.join(', ')}`);
  // Ligar exige o provedor respondendo: melhor descobrir agora do que na hora do login.
  if (b.ativo) await descobrir(b.emissor);
  await db.query(
    `INSERT INTO tenant_sso (tenant_id, issuer, client_id, client_secret_enc, domains, enabled, require_sso, updated_at, updated_by)
     VALUES ($1, $2, $3, CASE WHEN $4::text IS NULL THEN NULL ELSE private.pii_enc($4) END, $5, $6, $7, now(), $8)
     ON CONFLICT (tenant_id) DO UPDATE SET issuer = EXCLUDED.issuer, client_id = EXCLUDED.client_id,
       client_secret_enc = CASE WHEN $4::text IS NULL THEN tenant_sso.client_secret_enc ELSE EXCLUDED.client_secret_enc END,
       domains = EXCLUDED.domains, enabled = EXCLUDED.enabled, require_sso = EXCLUDED.require_sso, updated_at = now(), updated_by = EXCLUDED.updated_by`,
    [ctx.tenantId, b.emissor.replace(/\/$/, ''), b.client_id, b.client_secret ?? null, dominios, b.ativo, b.exigir_sso, ctx.actorName]);
  await audit(db, ctx, { entity: 'tenant_sso', entityId: ctx.tenantId, action: 'sso_configurado',
                         diff: { emissor: b.emissor, client_id: b.client_id, dominios, ativo: b.ativo, exigir_sso: b.exigir_sso, segredo_trocado: !!b.client_secret } });
  return lerConfig(db, redirectUri);
}

/** Admin desfaz o vínculo de um usuário com a identidade do provedor (ex.: conta recriada no Google/Microsoft). */
export async function desvincular(db: Db, ctx: Ctx, userId: string) {
  const { rowCount } = await db.query(`UPDATE users SET sso_subject = NULL WHERE id = $1 AND sso_subject IS NOT NULL`, [userId]);
  if (!rowCount) throw new AppError(409, 'SSO_SEM_VINCULO', 'Este usuário não tem vínculo com o provedor');
  await audit(db, ctx, { entity: 'user', entityId: userId, action: 'sso_desvinculado' });
  return { ok: true };
}
