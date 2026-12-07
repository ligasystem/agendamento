import type { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../lib/errors.js';

const PG_MAP: Record<string, [number, string, string]> = {
  '23P01': [409, 'SLOT_INDISPONIVEL', 'Horário/recurso acabou de ser ocupado. Consulte a disponibilidade novamente.'],
  '23505': [409, 'REGISTRO_DUPLICADO', 'Registro duplicado'],
  '23514': [422, 'REGRA_VIOLADA', 'Dados violam uma regra de negócio'],
  '23503': [422, 'REFERENCIA_INVALIDA', 'Referência a registro inexistente'],
  '55P03': [409, 'RECURSO_OCUPADO', 'Recurso em uso por outra operação; tente novamente'],
  '22P02': [400, 'FORMATO_INVALIDO', 'Identificador ou valor em formato inválido'],
};

export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction) {
  const requestId = req.ctx?.requestId;
  if (err instanceof AppError)
    return res.status(err.status).json({ erro: { codigo: err.code, mensagem: err.message, detalhes: err.details }, request_id: requestId });
  if (err instanceof ZodError)
    return res.status(400).json({
      erro: { codigo: 'VALIDACAO', mensagem: 'Parâmetros inválidos',
              detalhes: err.issues.map((i) => ({ campo: i.path.join('.'), mensagem: i.message })) },
      request_id: requestId });
  if (err?.code && PG_MAP[err.code]) {
    const [status, codigo, mensagem] = PG_MAP[err.code];
    return res.status(status).json({ erro: { codigo, mensagem, detalhes: err.constraint ?? err.detail }, request_id: requestId });
  }
  if (err?.type === 'entity.parse.failed')
    return res.status(400).json({ erro: { codigo: 'JSON_INVALIDO', mensagem: 'Corpo JSON inválido' } });
  console.error(`[${requestId}]`, err);
  res.status(500).json({ erro: { codigo: 'ERRO_INTERNO', mensagem: 'Erro interno' }, request_id: requestId });
}
