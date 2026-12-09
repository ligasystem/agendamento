/**
 * Cria uma API Key real e grava no banco APENAS o SHA-256 (a chave aparece uma única vez no terminal).
 *
 *   npm run key:create                          → admin, tenant "esperanca"
 *   npm run key:create -- recepcao "Recepção 1" → papel e nome
 *   npm run key:create -- admin "Admin" oncovida
 *
 * Papéis: admin | recepcao | farmacia | faturamento | api_bot_whatsapp
 * Usa WORKER_DATABASE_URL do .env (papel ligasystem_worker): a busca do tenant pelo slug
 * precisa atravessar tenants, o que a RLS do ligasystem_app (corretamente) não permite.
 */
import crypto from 'node:crypto';
import pg from 'pg';

const ROLES = ['admin', 'recepcao', 'farmacia', 'faturamento', 'api_bot_whatsapp'] as const;
const NAMES: Record<string, string> = {
  admin: 'Administrador', recepcao: 'Recepção', farmacia: 'Farmácia',
  faturamento: 'Faturamento', api_bot_whatsapp: 'Agente IA WhatsApp',
};

const [role = 'admin', nameArg, slug = 'esperanca'] = process.argv.slice(2);
if (!ROLES.includes(role as (typeof ROLES)[number])) {
  console.error(`Papel inválido: "${role}". Use um de: ${ROLES.join(', ')}`);
  process.exit(1);
}
if (!process.env.WORKER_DATABASE_URL) {
  console.error('WORKER_DATABASE_URL não definido. Rode na pasta do projeto, onde está o arquivo .env.');
  process.exit(1);
}

const prefix = (role === 'api_bot_whatsapp' ? 'bot' : role.slice(0, 3)) + crypto.randomBytes(3).toString('hex');
const key = `ls_${prefix}_${crypto.randomBytes(24).toString('hex')}`;
const hash = crypto.createHash('sha256').update(key).digest('hex');

const client = new pg.Client({ connectionString: process.env.WORKER_DATABASE_URL, connectionTimeoutMillis: 15000 });
try {
  await client.connect();
  const t = await client.query('SELECT id, name FROM tenants WHERE slug = $1 AND active', [slug]);
  if (!t.rows[0]) throw new Error(`Tenant "${slug}" não encontrado ou inativo`);
  await client.query('BEGIN');
  await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [t.rows[0].id]);
  await client.query(
    `INSERT INTO api_keys (tenant_id, name, key_prefix, key_hash, role) VALUES ($1, $2, $3, $4, $5::api_role)`,
    [t.rows[0].id, nameArg ?? NAMES[role], prefix, hash, role],
  );
  await client.query('COMMIT');
  console.log(`\n✔ API Key criada: papel ${role} · ${nameArg ?? NAMES[role]} · ${t.rows[0].name}\n`);
  console.log(`  ${key}\n`);
  console.log('  Guarde agora (gerenciador de senhas). Ela não será exibida de novo e o banco só guarda o hash.\n');
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('✖ Falha ao criar a chave:', (e as Error).message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
