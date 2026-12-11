import pg from 'pg';
import { config } from './config.js';

// numeric -> number (quantidades/valores nesta escala cabem com folga em double)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// date -> string 'YYYY-MM-DD' (evita deslocamento de fuso)
pg.types.setTypeParser(1082, (v) => v);

// Conexões ociosas ficam abertas por 5 min (o padrão do pg é 10 s): abrir uma nova com TLS até o Supabase custa
// várias idas ao banco. keepAlive evita que o caminho de rede derrube a conexão parada.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl, ssl: config.dbSsl, max: Number(process.env.DB_POOL_MAX ?? 10),
  idleTimeoutMillis: Number(process.env.DB_IDLE_MS ?? 300_000), keepAlive: true,
});
export type Db = pg.PoolClient;

/**
 * Tira um cliente do pool com as consultas em fila: cada client.query() só sai depois que a anterior terminar.
 * O pg já manda uma consulta por vez pela conexão, mas chamar client.query() com outra em andamento
 * (por exemplo, várias consultas num Promise.all) está obsoleto e deixa de funcionar no pg@9.
 * A fila não muda o tempo: as consultas já iam uma depois da outra. Libere com release() como de costume.
 */
export async function conectar(): Promise<Db> {
  const client = await pool.connect();
  const original = client.query;
  let fila: Promise<unknown> = Promise.resolve();
  (client as any).query = function (this: Db, ...a: any[]) {
    const vez = fila.then(() => (original as any).apply(client, a));
    fila = vez.catch(() => {});   // uma consulta com erro não trava as próximas
    return vez;
  };
  const release = client.release;
  client.release = function (this: Db, ...a: any[]) { (client as any).query = original; client.release = release; return (release as any).apply(client, a); };
  return client;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: string) => { if (!UUID_RE.test(v)) throw new Error('tenant_id inválido'); return v; };

const RETRYABLE = new Set(['40P01', '40001']); // deadlock / serialization failure

/**
 * Executa `fn` numa transação com o tenant fixado via SET LOCAL app.tenant_id.
 * A RLS do Postgres garante que nenhuma query enxergue outro tenant.
 * Deadlocks/serialização são repetidos automaticamente (até 3 tentativas).
 */
/** Acima disto, a transação é registrada no log: sinal de consulta por linha (N+1), cara com o banco remoto. */
const QUERY_WARN = Number(process.env.QUERY_WARN ?? 50);
let observador: ((label: string, consultas: number) => void) | null = null;
/** Para testes: recebe o número de consultas de cada transação concluída (o e2e barra N+1 nas rotas GET). */
export function observarConsultas(fn: typeof observador) { observador = fn; }

export async function withTenantTx<T>(tenantId: string, fn: (db: Db) => Promise<T>, label?: string): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await conectar();
    let n = 0;
    const query = client.query;
    // Conta as consultas da transação (o próprio wrapper é removido no finally).
    (client as any).query = function (this: Db, ...a: any[]) { n++; return (query as any).apply(this, a); };
    const t0 = Date.now();
    try {
      // Abre a transação numa ida só ao banco (cada ida custa ~90 ms entre o Render e o Supabase).
      // O tenant vai como literal no protocolo simples, que aceita vários comandos: por isso só UUID passa.
      // lock_timeout/statement_timeout evitam transações penduradas segurando locks de agenda.
      await client.query(`BEGIN; SELECT set_config('app.tenant_id', '${uuid(tenantId)}', true); SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'`);
      const result = await fn(client);
      await client.query('COMMIT');
      observador?.(label ?? 'transação', n);
      if (QUERY_WARN > 0 && n > QUERY_WARN) console.warn(`[consultas] ${n} consultas em ${Date.now() - t0} ms · ${label ?? 'transação'}`);
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if (RETRYABLE.has(err?.code) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 20 * attempt + Math.random() * 30));
        continue;
      }
      throw err;
    } finally {
      (client as any).query = query;
      client.release();
    }
  }
}
