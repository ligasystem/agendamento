import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api } from './routes/api.js';
import { fhir } from './routes/fhir.js';
import { errorHandler } from './middleware/errors.js';
import { pool } from './db.js';
import { login, loginSchema } from './services/users.js';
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
  app.use('/api/v1', api);
  app.use('/fhir/R4', fhir);
  app.get('/docs/openapi.yaml', (_req, res) => res.sendFile(path.resolve(root, 'docs/openapi.yaml')));
  app.use(express.static(path.resolve(root, 'public')));
  app.use('/api', (_req, res) => res.status(404).json({ erro: { codigo: 'ROTA_INEXISTENTE', mensagem: 'Rota não encontrada' } }));
  app.use(errorHandler);
  return app;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
