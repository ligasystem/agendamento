import { buildApp } from './app.js';
import { config } from './config.js';

buildApp().listen(config.port, () => {
  console.log(`OncoAgenda API em http://localhost:${config.port}  (UI: /  ·  API: /api/v1  ·  contrato: /docs/openapi.yaml)`);
});
