import pg from 'pg';
import { config } from './config.js';

// numeric -> number (quantidades/valores nesta escala cabem com folga em double)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// date -> string 'YYYY-MM-DD' (evita deslocamento de fuso)
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, ssl: config.dbSsl, max: Number(process.env.DB_POOL_MAX ?? 10) });
export type Db = pg.PoolClient;

const RETRYABLE = new Set(['40P01', '40001']); // deadlock / serialization failure

/**
 * Executa `fn` numa transação com o tenant fixado via SET LOCAL app.tenant_id.
 * A RLS do Postgres garante que nenhuma query enxergue outro tenant.
 * Deadlocks/serialização são repetidos automaticamente (até 3 tentativas).
 */
export async function withTenantTx<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      // Evita transações penduradas segurando locks de agenda
      await client.query(`SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if (RETRYABLE.has(err?.code) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 20 * attempt + Math.random() * 30));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
