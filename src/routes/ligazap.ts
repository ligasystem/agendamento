/**
 * Rotas no formato do conector de API do LigaZap (Configurações → Integração da agenda).
 * Montadas em /api/v1/ligazap, com a chave do agente do WhatsApp (papel api_bot_whatsapp).
 * GET /configuracao devolve o JSON pronto para colar no LigaZap.
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { ZodError, z } from 'zod';
import { withTenantTx } from '../db.js';
import { AppError } from '../lib/errors.js';
import { errorHandler } from '../middleware/errors.js';
import {
  connectorConfig, ligazapBusySchema, ligazapCancel, ligazapCancelSchema, ligazapCreate, ligazapCreateSchema, ligazapRequest,
  ligazapRequestSchema, ligazapReschedule, ligazapRescheduleSchema, ligazapStatus, ligazapStatusSchema, listBusy,
  listInsurers, listProfessionals, listSchedule, listSpecialties,
} from '../services/ligazap.js';

const h = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const tx = <T>(req: Request, fn: (db: any) => Promise<T>) => withTenantTx(req.ctx.tenantId, fn, `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`);
const idParam = (req: Request) => z.string().uuid({ message: 'id do agendamento inválido' }).parse(req.params.id);

export const ligazap = Router();

ligazap.get('/configuracao', h(async (req, res) => {
  res.json({
    instrucoes: 'No LigaZap: Configurações → Integração da agenda. Copie base_url e operacoes; autenticação Bearer com a '
      + 'chave do agente do WhatsApp do LigaSystem (cole a chave só no campo de segredo do LigaZap).',
    ...connectorConfig(`${req.protocol}://${req.get('host')}`),
  });
}));

ligazap.get('/especialidades', h(async (req, res) => { res.json({ itens: await tx(req, listSpecialties) }); }));
ligazap.get('/convenios', h(async (req, res) => { res.json({ itens: await tx(req, listInsurers) }); }));
ligazap.get('/profissionais', h(async (req, res) => { res.json({ itens: await tx(req, listProfessionals) }); }));

ligazap.get('/grade', h(async (req, res) => { res.json({ itens: await tx(req, listSchedule) }); }));

ligazap.get('/ocupados', h(async (req, res) => {
  const q = ligazapBusySchema.parse(req.query);
  res.json({ itens: await tx(req, (db) => listBusy(db, req.ctx, q)) });
}));

ligazap.post('/agendamentos', h(async (req, res) => {
  const b = ligazapCreateSchema.parse(req.body);
  const r = await tx(req, (db) => ligazapCreate(db, req.ctx, b));
  res.status(r.ja_existente ? 200 : 201).json(r);
}));

// "//remarcar": a consulta anterior nunca recebeu id do LigaSystem (o LigaZap manda o caminho com o id vazio).
ligazap.post(['/agendamentos/:id/remarcar', '/agendamentos//remarcar', '/agendamentos/remarcar'], h(async (req, res) => {
  const id = req.params.id ? idParam(req) : null;
  const b = ligazapRescheduleSchema.parse(req.body);
  const r = await tx(req, (db) => ligazapReschedule(db, req.ctx, id, b));
  res.status(r.ja_existente ? 200 : 201).json(r);
}));

ligazap.post('/agendamentos/:id/cancelar', h(async (req, res) => {
  const id = idParam(req);
  const b = ligazapCancelSchema.parse(req.body ?? {});
  res.json(await tx(req, (db) => ligazapCancel(db, req.ctx, id, b)));
}));

ligazap.post('/agendamentos/:id/status', h(async (req, res) => {
  const id = idParam(req);
  const b = ligazapStatusSchema.parse(req.body ?? {});
  res.json(await tx(req, (db) => ligazapStatus(db, req.ctx, id, b)));
}));

ligazap.post('/pedidos', h(async (req, res) => {
  const b = ligazapRequestSchema.parse(req.body);
  const r = await tx(req, (db) => ligazapRequest(db, req.ctx, b));
  res.status(r.ja_existente ? 200 : 201).json(r);
}));

/**
 * O diário do LigaZap mostra só um resumo do erro lido de "mensagem" no topo do JSON
 * (nunca o corpo inteiro). Por isso o código e o texto também vão ali.
 */
ligazap.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.status).json({
      mensagem: `${err.code}: ${err.message}`,
      erro: { codigo: err.code, mensagem: err.message, detalhes: err.details }, request_id: req.ctx?.requestId,
    });
  }
  if (err instanceof ZodError) {
    const campos = err.issues.map((i) => `${i.path.join('.') || 'corpo'}: ${i.message}`).join('; ');
    return res.status(400).json({ mensagem: `VALIDACAO: ${campos}`.slice(0, 300),
                                  erro: { codigo: 'VALIDACAO', mensagem: 'Parâmetros inválidos' }, request_id: req.ctx?.requestId });
  }
  return errorHandler(err, req, res, next);
});
