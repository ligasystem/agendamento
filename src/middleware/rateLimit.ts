import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../lib/errors.js';

/**
 * Limite de requisições por credencial (usuário logado ou chave de API), em memória do processo.
 * Balde de fichas: até `porMinuto` de rajada, repondo porMinuto/60 por segundo. Protege o banco
 * (Supabase Free) de um agente de WhatsApp em laço ou de uma chave vazada usada em massa.
 * Um processo só (Render Free); com réplicas, cada uma conta o seu.
 */
export function criarLimitador(porMinuto: number, agora: () => number = Date.now) {
  const baldes = new Map<string, { fichas: number; em: number }>();
  const taxa = porMinuto / 60_000;
  return function consumir(chave: string): { ok: boolean; esperarSeg: number } {
    const t = agora();
    const b = baldes.get(chave) ?? { fichas: porMinuto, em: t };
    b.fichas = Math.min(porMinuto, b.fichas + (t - b.em) * taxa); b.em = t;
    if (baldes.size > 50_000) baldes.clear();
    baldes.set(chave, b);
    if (b.fichas < 1) return { ok: false, esperarSeg: Math.ceil((1 - b.fichas) / taxa / 1000) };
    b.fichas -= 1;
    return { ok: true, esperarSeg: 0 };
  };
}

const LIMITE = Number(process.env.RATE_LIMIT_PER_MIN ?? 600);
const consumir = LIMITE > 0 ? criarLimitador(LIMITE) : null;

/** Depois de `authenticate`: 429 com Retry-After quando a credencial passa do limite. */
export function limitarPorCredencial(req: Request, res: Response, next: NextFunction) {
  if (!consumir) return next();
  const r = consumir(`${req.ctx.actorType}:${req.ctx.actorId}`);
  if (r.ok) return next();
  res.setHeader('Retry-After', String(r.esperarSeg));
  next(new AppError(429, 'LIMITE_DE_REQUISICOES', `Muitas requisições desta credencial. Tente de novo em ${r.esperarSeg} s.`));
}
