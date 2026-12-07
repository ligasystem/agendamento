import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api } from './routes/api.js';
import { errorHandler } from './middleware/errors.js';
import { pool } from './db.js';
import { login, loginSchema } from './services/users.js';

export function buildApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '256kb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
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
  app.get('/docs/openapi.yaml', (_req, res) => res.sendFile(path.resolve(root, 'docs/openapi.yaml')));
  app.use(express.static(path.resolve(root, 'public')));
  app.use('/api', (_req, res) => res.status(404).json({ erro: { codigo: 'ROTA_INEXISTENTE', mensagem: 'Rota não encontrada' } }));
  app.use(errorHandler);
  return app;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
