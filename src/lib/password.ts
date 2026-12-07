/** Senhas: scrypt (nativo do Node, sem dependências) com sal aleatório e comparação em tempo constante. */
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number, opts: crypto.ScryptOptions) => Promise<Buffer>;
const N = 16384, R = 8, P = 1, LEN = 64;

/** Formato guardado: scrypt$N$r$p$salt(base64)$hash(base64) */
export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(pw, salt, LEN, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 });
  return ['scrypt', N, R, P, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), expected.length,
    { N: Number(n), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024 });
  return crypto.timingSafeEqual(got, expected);
}

/** Hash fixo usado quando o e-mail não existe: o tempo de resposta não revela quem tem cadastro. */
let dummy: string | null = null;
export async function dummyHash(): Promise<string> {
  return (dummy ??= await hashPassword(crypto.randomBytes(16).toString('hex')));
}

/** Senha provisória legível (sem 0/O/1/l/I), 12 caracteres. */
export function tempPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(12), (b) => chars[b % chars.length]).join('');
}

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Regras mínimas de senha escolhida pelo usuário. Devolve a mensagem do problema ou null. */
export function passwordProblem(pw: string, email?: string): string | null {
  if (pw.length < 10) return 'A senha precisa ter pelo menos 10 caracteres';
  if (pw.length > 200) return 'Senha longa demais';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'Use letras e números';
  if (email && pw.toLowerCase().includes(email.split('@')[0].toLowerCase())) return 'A senha não pode conter o seu e-mail';
  return null;
}
