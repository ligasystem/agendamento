function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Variável de ambiente ausente: ${name}`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: req('DATABASE_URL', 'postgres://ligasystem_app:ligasystem_app@localhost:5432/ligasystem'),
  workerDatabaseUrl: req('WORKER_DATABASE_URL', 'postgres://ligasystem_worker:ligasystem_worker@localhost:5432/ligasystem'),
  slotTokenSecret: req('SLOT_TOKEN_SECRET', 'dev-only-change-me-0123456789abcdef'),
  slotTokenTtlSeconds: Number(process.env.SLOT_TOKEN_TTL_SECONDS ?? 900),
  workerPollMs: Number(process.env.WORKER_POLL_MS ?? 2000),
};
