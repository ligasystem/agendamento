/**
 * Cria um usuário (login por e-mail e senha) e mostra a senha provisória UMA vez.
 * Use para o primeiro administrador de cada hospital; os demais o admin cria pelo painel (aba Usuários).
 *
 *   npm run user:create -- <email> "<Nome completo>" <slug-do-hospital> [papel]
 *   npm run user:create -- ana@hospital.com.br "Ana Souza" hospital-exemplo          → admin
 *   npm run user:create -- rec@hospital.com.br "Recepção 1" hospital-exemplo recepcao
 *
 * Papéis: admin | recepcao | farmacia | faturamento. No primeiro login a pessoa troca a senha.
 * Se o e-mail já existir no mesmo hospital, redefine a senha (útil se o admin esquecer a dele).
 * Usa WORKER_DATABASE_URL do .env.
 */
import pg from 'pg';
import { hashPassword, tempPassword } from '../src/lib/password.js';

const ROLES = ['admin', 'recepcao', 'farmacia', 'faturamento'];
const [emailArg, name, slug, role = 'admin'] = process.argv.slice(2);
const email = emailArg?.trim().toLowerCase();

if (!email || !name || !slug) {
  console.error('Uso: npm run user:create -- <email> "<Nome completo>" <slug-do-hospital> [papel]');
  process.exit(1);
}
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { console.error(`E-mail inválido: ${email}`); process.exit(1); }
if (!ROLES.includes(role)) { console.error(`Papel inválido: "${role}". Use um de: ${ROLES.join(', ')}`); process.exit(1); }
if (!process.env.WORKER_DATABASE_URL) {
  console.error('WORKER_DATABASE_URL não definido. Rode na pasta do projeto, onde está o arquivo .env.');
  process.exit(1);
}

const senha = tempPassword();
const client = new pg.Client({ connectionString: process.env.WORKER_DATABASE_URL, connectionTimeoutMillis: 15000 });
try {
  await client.connect();
  const t = await client.query('SELECT id, name FROM tenants WHERE slug = $1 AND active', [slug]);
  if (!t.rows[0]) throw new Error(`Hospital "${slug}" não encontrado ou inativo`);
  await client.query('BEGIN');
  await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [t.rows[0].id]);
  const other = await client.query(`SELECT tenant_id FROM users WHERE email = $1`, [email]);
  if (other.rows[0] && other.rows[0].tenant_id !== t.rows[0].id) throw new Error('Este e-mail já é usado em outro hospital');
  const hash = await hashPassword(senha);
  const r = await client.query(
    `INSERT INTO users (tenant_id, name, email, role, password_hash, created_by) VALUES ($1,$2,$3,$4,$5,'terminal (user:create)')
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, must_change_password = true,
       failed_attempts = 0, locked_until = NULL, active = true
     RETURNING (xmax = 0) AS novo, role`,
    [t.rows[0].id, name.trim(), email, role, hash]);
  await client.query(`UPDATE user_sessions SET revoked_at = now() WHERE user_id = (SELECT id FROM users WHERE email = $1) AND revoked_at IS NULL`, [email]);
  await client.query('COMMIT');
  const novo = r.rows[0].novo;
  console.log(`\n✔ ${novo ? 'Usuário criado' : 'Senha redefinida'}: ${email} · papel ${r.rows[0].role} · ${t.rows[0].name}\n`);
  console.log(`  Senha provisória:  ${senha}\n`);
  console.log('  Entre no painel com o e-mail e essa senha; o sistema vai pedir uma senha nova.');
  console.log('  Ela não será exibida de novo e o banco só guarda o hash.\n');
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error(`\n✖ Falha ao criar o usuário: ${(e as Error).message}\n`);
  process.exitCode = 1;
} finally {
  await client.end();
}
