import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api } from './routes/api.js';
import { fhir } from './routes/fhir.js';
import { teleRouter } from './routes/tele.js';
import { portalRouter } from './routes/portal.js';
import { assinarRouter } from './routes/assinar.js';
import { orcamentoRouter } from './routes/orcamento.js';
import { verificarRouter } from './routes/verificar.js';
import { painelRouter } from './routes/painel.js';
import { errorHandler } from './middleware/errors.js';
import { pool } from './db.js';
import { login, loginSchema } from './services/users.js';
import * as sso from './services/sso.js';
import { AppError } from './lib/errors.js';
import { config } from './config.js';

/** Content-Security-Policy do painel. style 'unsafe-inline' só por causa de atributos style= no HTML. */
export const CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "connect-src 'self'", "font-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].join('; ');

export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '256kb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    // O painel só carrega scripts próprios (sem inline, sem CDN): um texto malicioso que escape para o HTML não executa.
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (config.isProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  // Usado pela hospedagem (health check). 503 se o banco não responde, sem derrubar o processo.
  app.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', ts: new Date().toISOString() });
    } catch {
      res.status(503).json({ status: 'db_indisponivel', ts: new Date().toISOString() });
    }
  });
  // Login por e-mail e senha: única rota da API sem credencial.
  app.post('/api/v1/auth/login', async (req, res, next) => {
    try {
      res.json(await login(loginSchema.parse(req.body), req.ip ?? '', req.header('user-agent') ?? ''));
    } catch (e) { next(e); }
  });
  // Login pelo provedor do hospital (OIDC): antes da autenticação, como o login por senha.
  const redirectUri = (req: express.Request) => `${process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get('host')}`}/api/v1/auth/sso/callback`;
  app.post('/api/v1/auth/sso/discover', async (req, res, next) => {
    try { sso.limitarIp(req.ip ?? ''); res.json(await sso.descobrirPorEmail(sso.descobrirSchema.parse(req.body).email)); } catch (e) { next(e); }
  });
  app.get('/api/v1/auth/sso/start', async (req, res) => {
    try { sso.limitarIp(req.ip ?? ''); res.redirect(302, await sso.iniciar(String(req.query.t ?? ''), redirectUri(req), req.query.login_hint ? String(req.query.login_hint) : undefined)); }
    catch (e: any) { res.redirect(302, `/#sso_erro=${encodeURIComponent(e?.message ?? 'Falha no login')}`); }
  });
  app.get('/api/v1/auth/sso/callback', async (req, res) => {
    try {
      const r = await sso.concluir(req.query as any, req.ip ?? '', req.header('user-agent') ?? '');
      // o token vai no fragmento: não aparece em logs de servidor nem no Referer
      res.redirect(302, `/#sso=${r.token}`);
    } catch (e: any) {
      if (!(e instanceof AppError)) console.error('[sso]', e);
      res.redirect(302, `/#sso_erro=${encodeURIComponent(e instanceof AppError ? e.message : 'Falha no login pelo provedor')}`);
    }
  });
  app.use('/api/v1', api);
  app.use('/fhir/R4', fhir);
  app.use('/tele', teleRouter);
  app.use('/assinar', assinarRouter); // link de assinatura do paciente (ADR-091)
  app.use('/orcamento', orcamentoRouter); // link do orçamento particular do paciente (ADR-094)
  app.use('/painel', painelRouter); // TV do painel de chamada (ADR-099): link com token, sem login
  app.use('/verificar', verificarRouter); // conferência pública de atestado e declaração (ADR-096)
  app.use('/portal', portalRouter); // portal do paciente (ADR-090): link pessoal + data de nascimento, sessão por cookie   // link do paciente da teleconsulta (ADR-089): sem login, pelo token
  app.get('/docs/openapi.yaml', (_req, res) => res.sendFile(path.resolve(root, 'docs/openapi.yaml')));
  app.use(express.static(path.resolve(root, 'public')));
  app.use('/api', (_req, res) => res.status(404).json({ erro: { codigo: 'ROTA_INEXISTENTE', mensagem: 'Rota não encontrada' } }));
  app.use(errorHandler);
  return app;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
