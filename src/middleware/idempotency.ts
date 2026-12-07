import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { withTenantTx } from '../db.js';
import { AppError } from '../lib/errors.js';

/**
 * Idempotência estilo Stripe: a chave é registrada ANTES da execução.
 *  - mesma chave + mesmo payload, concluída  → devolve a resposta original (Idempotent-Replayed: true)
 *  - mesma chave ainda em processamento      → 409 IDEMPOTENCIA_EM_PROCESSAMENTO
 *  - mesma chave + payload diferente         → 422 IDEMPOTENCIA_CHAVE_REUTILIZADA
 * Respostas 5xx liberam a chave para nova tentativa.
 */
export const idempotency = (opts: { requiredForBot?: boolean } = {}) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = req.header('idempotency-key');
      if (!key) {
        if (opts.requiredForBot && req.ctx.isBot)
          throw new AppError(400, 'IDEMPOTENCY_KEY_OBRIGATORIA', 'Envie o header Idempotency-Key (ex.: id da mensagem do WhatsApp)');
        return next();
      }
      if (key.length > 200) throw new AppError(400, 'IDEMPOTENCY_KEY_INVALIDA', 'Idempotency-Key muito longa');
      const { tenantId, apiKeyId } = req.ctx;
      const route = `${req.method} ${req.baseUrl}${req.path}`;
      const hash = crypto.createHash('sha256').update(route + JSON.stringify(req.body ?? {})).digest('hex');

      const existing = await withTenantTx(tenantId, async (db) => {
        const ins = await db.query(
          `INSERT INTO idempotency_keys (tenant_id, key, api_key_id, method, path, request_hash)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING key`,
          [tenantId, key, apiKeyId, req.method, route, hash]);
        if (ins.rowCount) return null;
        const { rows } = await db.query(`SELECT * FROM idempotency_keys WHERE key = $1`, [key]);
        return rows[0];
      });

      if (existing) {
        if (existing.request_hash !== hash)
          throw new AppError(422, 'IDEMPOTENCIA_CHAVE_REUTILIZADA', 'Idempotency-Key já usada com outro payload');
        if (existing.state !== 'concluido')
          throw new AppError(409, 'IDEMPOTENCIA_EM_PROCESSAMENTO', 'Requisição com esta chave ainda em processamento');
        res.setHeader('Idempotent-Replayed', 'true');
        return res.status(existing.response_status).json(existing.response_body);
      }

      // Persiste a resposta antes de enviá-la (evita janela de corrida no retry do cliente)
      const originalJson = res.json.bind(res);
      res.json = (body: any) => {
        const status = res.statusCode;
        const persist = status >= 500
          ? withTenantTx(tenantId, (db) => db.query(`DELETE FROM idempotency_keys WHERE key = $1`, [key]))
          : withTenantTx(tenantId, (db) => db.query(
              `UPDATE idempotency_keys SET state='concluido', response_status=$2, response_body=$3 WHERE key=$1`,
              [key, status, JSON.stringify(body)]));
        persist.catch((e) => console.error('[idempotency] falha ao persistir', e)).finally(() => originalJson(body));
        return res;
      };
      next();
    } catch (e) { next(e); }
  };
