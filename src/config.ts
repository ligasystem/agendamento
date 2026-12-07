import type { ConnectionOptions } from 'node:tls';

const isProd = process.env.NODE_ENV === 'production';

/** Em produção não há valores padrão: variável ausente derruba o processo na partida. */
function req(name: string, devFallback?: string): string {
  const v = process.env[name] ?? (isProd ? undefined : devFallback);
  if (v === undefined || v === '') throw new Error(`Variável de ambiente ausente: ${name}`);
  return v;
}

/**
 * TLS da conexão com o Postgres.
 *  DATABASE_SSL=disable (padrão fora de produção) · require (padrão em produção: criptografa)
 *  DATABASE_SSL=verify + DATABASE_CA_CERT=<PEM do Supabase> → criptografa E valida o certificado.
 */
function pgSsl(): false | ConnectionOptions {
  const mode = process.env.DATABASE_SSL ?? (isProd ? 'require' : 'disable');
  if (mode === 'disable') return false;
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify') {
    const ca = process.env.DATABASE_CA_CERT?.replace(/\\n/g, '\n');
    if (!ca) throw new Error('DATABASE_SSL=verify exige DATABASE_CA_CERT (certificado PEM do Supabase)');
    return { ca, rejectUnauthorized: true };
  }
  throw new Error(`DATABASE_SSL inválido: "${mode}" (use disable, require ou verify)`);
}

export const config = {
  isProd,
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: req('DATABASE_URL', 'postgres://ligasystem_app:ligasystem_app@localhost:5432/ligasystem'),
  /** Papel com BYPASSRLS: só o worker Node e o `key:create` usam. Opcional na API em produção (menor privilégio). */
  workerDatabaseUrl: process.env.WORKER_DATABASE_URL
    ?? (isProd ? '' : 'postgres://ligasystem_worker:ligasystem_worker@localhost:5432/ligasystem'),
  dbSsl: pgSsl(),
  slotTokenSecret: req('SLOT_TOKEN_SECRET', 'dev-only-change-me-0123456789abcdef'),
  slotTokenTtlSeconds: Number(process.env.SLOT_TOKEN_TTL_SECONDS ?? 900),
  workerPollMs: Number(process.env.WORKER_POLL_MS ?? 2000),
  /** true → o worker (webhooks + lembretes) roda dentro do processo da API: um único serviço na hospedagem. */
  runWorkerInProcess: process.env.RUN_WORKER === 'true',
};

if (config.runWorkerInProcess && !config.workerDatabaseUrl) {
  throw new Error('RUN_WORKER=true exige WORKER_DATABASE_URL');
}

if (isProd && (config.slotTokenSecret.length < 32 || config.slotTokenSecret.startsWith('dev-only'))) {
  throw new Error('SLOT_TOKEN_SECRET de produção deve ter >= 32 caracteres aleatórios');
}
