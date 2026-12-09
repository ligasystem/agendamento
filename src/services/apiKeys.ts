/**
 * Chaves de API do hospital (agente do WhatsApp, LigaZap, estações e integrações), geridas pelo admin.
 * O banco guarda só o SHA-256: a chave aparece uma única vez, na criação ou na troca.
 * Troca sem interrupção: a chave nova vale na hora e a antiga continua valendo pelo prazo de transição
 * (padrão 24 h), tempo de atualizar a chave no LigaZap ou na integração.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const PAPEIS = ['admin', 'recepcao', 'farmacia', 'faturamento', 'api_bot_whatsapp', 'integracao_fhir'] as const;

export const chaveCriarSchema = z.object({
  nome: z.string().trim().min(3).max(80),
  papel: z.enum(PAPEIS),
  validade_dias: z.number().int().min(1).max(730).optional(),
});
export const chaveTrocarSchema = z.object({ transicao_horas: z.number().int().min(0).max(168).default(24) });

function gerar(papel: string) {
  const prefixo = (papel === 'api_bot_whatsapp' ? 'bot' : papel === 'integracao_fhir' ? 'fhir' : papel.slice(0, 3)) + crypto.randomBytes(3).toString('hex');
  const chave = `ls_${prefixo}_${crypto.randomBytes(24).toString('hex')}`;
  return { prefixo, chave, hash: crypto.createHash('sha256').update(chave).digest('hex') };
}

const COLS = `id, name AS nome, role AS papel, key_prefix AS prefixo, active AS ativa, expires_at AS expira_em,
              last_used_at AS ultimo_uso, created_at AS criada_em`;

function view(r: any, ctx: Ctx) {
  const vencida = r.expira_em != null && new Date(r.expira_em) <= new Date();
  return { ...r, situacao: !r.ativa ? 'revogada' : vencida ? 'vencida' : r.expira_em ? 'com_validade' : 'ativa', em_uso_agora: r.id === ctx.actorId };
}

export async function listarChaves(db: Db, ctx: Ctx) {
  const { rows } = await db.query(`SELECT ${COLS} FROM api_keys ORDER BY active DESC, (expires_at IS NOT NULL AND expires_at <= now()), name, created_at DESC`);
  return { chaves: rows.map((r) => view(r, ctx)) };
}

async function inserir(db: Db, ctx: Ctx, nome: string, papel: string, expira: Date | null) {
  const g = gerar(papel);
  const { rows: [r] } = await db.query(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, role, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${COLS}`,
    [ctx.tenantId, nome, g.prefixo, g.hash, papel, expira]);
  return { r, chave: g.chave };
}

export async function criarChave(db: Db, ctx: Ctx, b: z.infer<typeof chaveCriarSchema>) {
  if (b.papel === 'api_bot_whatsapp' && !ctx.licenses?.whatsapp)
    throw new AppError(402, 'LICENCA_INATIVA', 'Licença do módulo WhatsApp inativa: a chave do agente não funcionaria');
  const expira = b.validade_dias ? new Date(Date.now() + b.validade_dias * 86_400_000) : null;
  const { r, chave } = await inserir(db, ctx, b.nome, b.papel, expira);
  await audit(db, ctx, { entity: 'api_key', entityId: r.id, action: 'chave_criada', newStatus: b.papel, reason: b.nome,
                         diff: { prefixo: r.prefixo, expira_em: expira } });
  return { chave_api: view(r, ctx), chave, aviso: 'Copie agora: a chave não aparece de novo.' };
}

async function carregar(db: Db, id: string) {
  const { rows: [k] } = await db.query(`SELECT * FROM api_keys WHERE id = $1 FOR UPDATE`, [id]);
  if (!k) throw notFound('Chave de API');
  return k;
}

/** Gera a substituta (mesmo nome, papel e validade restante) e põe prazo de transição na antiga. */
export async function trocarChave(db: Db, ctx: Ctx, id: string, b: z.infer<typeof chaveTrocarSchema>) {
  const k = await carregar(db, id);
  if (!k.active) throw new AppError(409, 'CHAVE_REVOGADA', 'Chave revogada: crie uma nova');
  if (k.expires_at && new Date(k.expires_at) <= new Date()) throw new AppError(409, 'CHAVE_VENCIDA', 'Chave vencida: crie uma nova');
  const fimTransicao = new Date(Date.now() + b.transicao_horas * 3_600_000);
  // a nova herda a validade total original, contada de agora
  const validade = k.expires_at ? new Date(k.expires_at).getTime() - new Date(k.created_at).getTime() : null;
  const { r, chave } = await inserir(db, ctx, k.name, k.role, validade ? new Date(Date.now() + validade) : null);
  const antigaAte = k.expires_at && new Date(k.expires_at) < fimTransicao ? new Date(k.expires_at) : fimTransicao;
  await db.query(`UPDATE api_keys SET expires_at = $2 WHERE id = $1`, [id, antigaAte]);
  await audit(db, ctx, { entity: 'api_key', entityId: id, action: 'chave_trocada', reason: k.name,
                         diff: { substituta: r.id, prefixo_novo: r.prefixo, antiga_vale_ate: antigaAte } });
  return { chave_api: view(r, ctx), chave, antiga: { id, prefixo: k.key_prefix, vale_ate: antigaAte },
           aviso: `Copie agora: a chave não aparece de novo. A antiga continua valendo até ${antigaAte.toISOString()}.` };
}

export async function revogarChave(db: Db, ctx: Ctx, id: string) {
  if (id === ctx.actorId) throw new AppError(422, 'CHAVE_EM_USO', 'Esta é a chave desta sessão: entre com outra credencial para revogá-la');
  const k = await carregar(db, id);
  if (!k.active) return { id, situacao: 'revogada', ja_revogada: true };
  await db.query(`UPDATE api_keys SET active = false WHERE id = $1`, [id]);
  await audit(db, ctx, { entity: 'api_key', entityId: id, action: 'chave_revogada', oldStatus: 'ativa', newStatus: 'revogada', reason: k.name });
  return { id, situacao: 'revogada' };
}
