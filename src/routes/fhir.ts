/**
 * FHIR R4 somente leitura em /fhir/R4 (ADR-061). Mesma autenticação e limite da API; respostas application/fhir+json
 * e erros como OperationOutcome.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { withTenantTx } from '../db.js';
import { authenticate, allow } from '../middleware/auth.js';
import { limitarPorCredencial } from '../middleware/rateLimit.js';
import { AppError } from '../lib/errors.js';
import * as F from '../services/fhir.js';

const FHIR_JSON = 'application/fhir+json; charset=utf-8';
const LEITORES = ['integracao_fhir', 'recepcao', 'faturamento'] as const;   // admin sempre passa

const base = (req: Request) => `${req.protocol}://${req.get('host')}${req.baseUrl}`;
const enviar = (res: Response, corpo: unknown, status = 200) => res.status(status).type(FHIR_JSON).send(JSON.stringify(corpo));
const h = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const tx = <T>(req: Request, fn: (db: any) => Promise<T>) =>
  withTenantTx(req.ctx.tenantId, fn, `FHIR ${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`);

export const fhir = Router();

// metadata é público (os clientes FHIR consultam antes de autenticar)
fhir.get('/metadata', (req, res) => enviar(res, F.capabilityStatement(base(req))));

fhir.use(authenticate);
fhir.use(limitarPorCredencial);
fhir.use(allow(...LEITORES));

const leitura: Record<string, (db: any, id: string) => Promise<unknown>> = {
  Patient: F.lerPatient, Practitioner: F.lerPractitioner, Location: F.lerLocation, Schedule: F.lerSchedule, Appointment: F.lerAppointment,
};

for (const tipo of Object.keys(leitura)) {
  fhir.get(`/${tipo}/:id`, h(async (req, res) => enviar(res, await tx(req, (db) => leitura[tipo](db, String(req.params.id))))));
}

const busca: Record<string, (db: any, req: Request) => Promise<any>> = {
  Patient: (db, req) => F.buscarPatient(db, req.query as any),
  Practitioner: (db, req) => F.buscarPractitioner(db, req.query as any),
  Location: (db, req) => F.buscarLocation(db, req.query as any),
  Schedule: (db, req) => F.buscarSchedule(db, req.query as any),
  Slot: (db, req) => F.buscarSlot(db, req.ctx, req.query as any),
  Appointment: (db, req) => F.buscarAppointment(db, req.ctx, req.query as any),
};
for (const [tipo, fn] of Object.entries(busca)) {
  fhir.get(`/${tipo}`, h(async (req, res) => enviar(res, F.bundle(base(req), tipo, req.query as any, await tx(req, (db) => fn(db, req))))));
}

// somente leitura: qualquer escrita é recusada no formato FHIR
fhir.all('*', (req, res) => {
  if (req.method === 'GET') return enviar(res, F.operationOutcome('error', 'not-supported', `Recurso não suportado: ${req.path}`), 404);
  enviar(res, F.operationOutcome('error', 'not-supported', 'Esta API FHIR é somente leitura'), 405);
});

// erros → OperationOutcome
fhir.use((err: any, req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof AppError) {
    const code = err.status === 404 ? 'not-found' : err.status === 401 ? 'login' : err.status === 403 ? 'forbidden'
               : err.status === 429 ? 'throttled' : err.status === 400 ? 'invalid' : 'processing';
    return enviar(res, F.operationOutcome('error', code, err.message, err.code), err.status);
  }
  console.error(`[${req.ctx?.requestId}] FHIR`, err);
  enviar(res, F.operationOutcome('fatal', 'exception', 'Erro interno'), 500);
});
