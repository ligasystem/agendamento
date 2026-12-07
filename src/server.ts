import { buildApp } from './app.js';
import { config } from './config.js';
import { pool } from './db.js';

const server = buildApp().listen(config.port, () => {
  console.log(`LigaSystem API em http://localhost:${config.port}  (UI: /  ·  API: /api/v1  ·  contrato: /docs/openapi.yaml)`);
});

// Em hospedagem com um único serviço, o worker roda no mesmo processo (RUN_WORKER=true).
const worker = config.runWorkerInProcess ? await import('./worker.js') : undefined;
worker?.startWorker();

// Desligamento limpo: a hospedagem envia SIGTERM a cada deploy/reinício.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    console.log(`${sig} recebido: encerrando…`);
    server.close(async () => {
      await worker?.stopWorker();
      await pool.end().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
