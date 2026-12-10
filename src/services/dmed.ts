/**
 * DMED — Declaração de Serviços Médicos e de Saúde (ADR-084), declarante prestador de serviço de saúde (DECPJ tipo 1).
 * Leiaute do PGD Dmed (Ato Declaratório Executivo Cofis nº 34/2024): registros Dmed, RESPO, DECPJ, PSS, RPPSS, BRPPSS e
 * FIMDmed; campos terminados por "|", um registro por linha; valores em centavos sem separador; datas AAAAMMDD.
 *  - Entra o que o particular pagou no ano-calendário: conta particular paga (data do pagamento); estornada volta a pendente
 *    e sai. Convênio e SUS não entram (quem paga é a operadora ou o governo).
 *  - Responsável pelo pagamento (RPPSS): o responsável financeiro cadastrado no paciente ou, sem ele, o próprio paciente.
 *    O que paga pelo próprio atendimento vai no campo de valor do RPPSS; o que paga por outros, num BRPPSS por beneficiário.
 *  - Pendências impedem o arquivo: responsável sem CPF (paciente sem CPF e sem responsável) ou beneficiário sem CPF e sem
 *    data de nascimento. O CPF aparece mascarado na prévia; completo só no arquivo.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const so = (s: string) => s.replace(/\D/g, '');

/** Dígitos verificadores do CPF. */
export function cpfValido(v: string) {
  const c = so(v);
  if (!/^\d{11}$/.test(c) || /^(\d)\1{10}$/.test(c)) return false;
  const dv = (n: number) => { let s = 0; for (let i = 0; i < n; i++) s += Number(c[i]) * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
  return dv(9) === Number(c[9]) && dv(10) === Number(c[10]);
}
const cpf = z.string().transform(so).refine(cpfValido, 'CPF inválido');
const mascara = (c: string | null) => (c ? `***.${c.slice(3, 6)}.${c.slice(6, 9)}-**` : null);
/** Texto do arquivo: sem o delimitador, sem quebra de linha, no tamanho do campo. */
const txt = (s: string, n: number) => s.replace(/[|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export const responsavelSchema = z.object({
  nome: z.string().trim().min(3).max(60),
  cpf,
  parentesco: z.string().trim().max(40).optional(),
});
export const anoSchema = z.object({ ano: z.coerce.number().int().min(2018).max(2100) });
export const arquivoSchema = z.object({
  ano: z.number().int().min(2018).max(2100),
  retificadora: z.boolean().default(false),
  recibo: z.string().regex(/^\d{12}$/, 'recibo com 12 dígitos').optional(),        // da última declaração entregue (retificadora sem certificado)
  situacao_especial: z.object({ data_evento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).optional(),   // extinção, fusão, cisão…
  responsavel_cnpj_cpf: cpf,                                                          // responsável pelo CNPJ perante a Receita
  preenchimento: z.object({                                                           // RESPO: quem preencheu a declaração
    cpf, nome: z.string().trim().min(3).max(60),
    ddd: z.string().regex(/^\d{2}$/), telefone: z.string().transform(so).refine((t) => /^\d{8,9}$/.test(t), 'telefone com 8 ou 9 dígitos'),
    ramal: z.string().regex(/^\d{1,6}$/).optional(), email: z.string().email().max(50).optional(),
  }),
});

// ---------------------------------------------------------------- responsável financeiro do paciente

async function paciente(db: Db, prontuario: string) {
  const { rows: [p] } = await db.query(`SELECT id, name, medical_record FROM patients WHERE medical_record = $1`, [prontuario]);
  if (!p) throw notFound('Paciente');
  return p;
}

export async function verResponsavel(db: Db, prontuario: string) {
  const p = await paciente(db, prontuario);
  const { rows: [r] } = await db.query(
    `SELECT name, private.pii_dec(cpf_enc) AS cpf, relationship, updated_by, updated_at FROM patient_payers WHERE patient_id = $1`, [p.id]);
  return { paciente: { nome: p.name, prontuario: p.medical_record },
           responsavel: r ? { nome: r.name, cpf: mascara(r.cpf), parentesco: r.relationship, por: r.updated_by, em: r.updated_at } : null };
}

export async function definirResponsavel(db: Db, ctx: Ctx, prontuario: string, b: z.infer<typeof responsavelSchema>) {
  const p = await paciente(db, prontuario);
  const { rows: [eu] } = await db.query(`SELECT cpf FROM patients WHERE id = $1`, [p.id]);
  if (eu.cpf && eu.cpf === b.cpf) throw new AppError(422, 'RESPONSAVEL_E_O_PACIENTE', 'O CPF é do próprio paciente: sem responsável, quem paga já é o paciente');
  await db.query(
    `INSERT INTO patient_payers (tenant_id, patient_id, name, cpf_enc, cpf_hash, relationship, updated_by)
     VALUES ($1, $2, $3, private.pii_enc($4), private.pii_hash($4), $5, $6)
     ON CONFLICT (tenant_id, patient_id) DO UPDATE SET name = EXCLUDED.name, cpf_enc = EXCLUDED.cpf_enc, cpf_hash = EXCLUDED.cpf_hash,
       relationship = EXCLUDED.relationship, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [ctx.tenantId, p.id, b.nome, b.cpf, b.parentesco || null, ator(ctx)]);
  await audit(db, ctx, { entity: 'patient', entityId: p.id, action: 'responsavel_financeiro', diff: { nome: b.nome, cpf: mascara(b.cpf), parentesco: b.parentesco } });
  return verResponsavel(db, prontuario);
}

export async function removerResponsavel(db: Db, ctx: Ctx, prontuario: string) {
  const p = await paciente(db, prontuario);
  const { rowCount } = await db.query(`DELETE FROM patient_payers WHERE patient_id = $1`, [p.id]);
  if (!rowCount) throw notFound('Responsável financeiro');
  await audit(db, ctx, { entity: 'patient', entityId: p.id, action: 'responsavel_financeiro_removido' });
  return verResponsavel(db, prontuario);
}

// ---------------------------------------------------------------- apuração

type Benef = { paciente_id: string; nome: string; prontuario: string; cpf: string | null; nascimento: string | null; valor: number };
type Resp = { cpf: string; nome: string; proprio: number; beneficiarios: Benef[] };

async function apurar(db: Db, ctx: Ctx, ano: number) {
  const { rows } = await db.query(
    `SELECT p.id, p.name, p.medical_record, p.cpf, to_char(p.birth_date, 'YYYY-MM-DD') AS nascimento,
            r.name AS r_nome, private.pii_dec(r.cpf_enc) AS r_cpf, sum(round(f.amount_expected * 100))::bigint AS centavos, count(*)::int AS n
       FROM financial_records f JOIN patients p ON p.id = f.patient_id LEFT JOIN patient_payers r ON r.patient_id = p.id
      WHERE f.status = 'particular_pago' AND f.amount_expected > 0
        AND (f.billed_at AT TIME ZONE $2) >= make_date($1, 1, 1) AND (f.billed_at AT TIME ZONE $2) < make_date($1 + 1, 1, 1)
      GROUP BY p.id, p.name, p.medical_record, p.cpf, p.birth_date, r.name, r.cpf_enc`, [ano, ctx.timezone]);
  const resp = new Map<string, Resp>();
  const pendencias: { prontuario: string; paciente: string; valor: number; motivo: string; codigo: string }[] = [];
  let pagamentos = 0;
  for (const x of rows) {
    const valor = Number(x.centavos);
    pagamentos += x.n;
    const pend = (codigo: string, motivo: string) => pendencias.push({ prontuario: x.medical_record, paciente: x.name, valor: valor / 100, codigo, motivo });
    if (x.r_cpf) {
      if (!x.cpf && !x.nascimento) { pend('BENEFICIARIO_SEM_IDENTIFICACAO', 'Paciente sem CPF e sem data de nascimento (beneficiário)'); continue; }
      const r = resp.get(x.r_cpf) ?? resp.set(x.r_cpf, { cpf: x.r_cpf, nome: x.r_nome, proprio: 0, beneficiarios: [] }).get(x.r_cpf)!;
      r.beneficiarios.push({ paciente_id: x.id, nome: x.name, prontuario: x.medical_record, cpf: x.cpf, nascimento: x.nascimento, valor });
    } else if (x.cpf) {
      const r = resp.get(x.cpf) ?? resp.set(x.cpf, { cpf: x.cpf, nome: x.name, proprio: 0, beneficiarios: [] }).get(x.cpf)!;
      r.nome = x.name;   // o titular do CPF é o próprio paciente
      r.proprio += valor;
    } else pend('SEM_CPF', 'Paciente sem CPF e sem responsável financeiro');
  }
  const lista = [...resp.values()].sort((a, b) => a.cpf.localeCompare(b.cpf));
  for (const r of lista) r.beneficiarios.sort((a, b) => (a.cpf ?? '').localeCompare(b.cpf ?? '') || (a.nascimento ?? '').localeCompare(b.nascimento ?? ''));
  return { lista, pendencias: pendencias.sort((a, b) => b.valor - a.valor), pagamentos };
}

export async function previa(db: Db, ctx: Ctx, ano: number) {
  const { lista, pendencias, pagamentos } = await apurar(db, ctx, ano);
  const total = lista.reduce((s, r) => s + r.proprio + r.beneficiarios.reduce((t, b) => t + b.valor, 0), 0);
  const { rows: [t] } = await db.query(`SELECT t.cnpj, t.name, tt.cnes FROM tenants t LEFT JOIN tenant_tiss tt ON tt.tenant_id = t.id WHERE t.id = $1`, [ctx.tenantId]);
  return {
    ano, declarante: { cnpj: t?.cnpj ?? null, nome: t?.name ?? null, cnes: t?.cnes ?? null },
    resumo: { pagamentos, responsaveis: lista.length, beneficiarios: lista.reduce((s, r) => s + r.beneficiarios.length, 0),
              total: total / 100, pendencias: pendencias.length, valor_pendente: pendencias.reduce((s, p) => s + p.valor, 0) },
    responsaveis: lista.map((r) => ({
      cpf: mascara(r.cpf), nome: r.nome, proprio: r.proprio / 100,
      beneficiarios: r.beneficiarios.map((b) => ({ nome: b.nome, prontuario: b.prontuario, cpf: mascara(b.cpf), nascimento: b.nascimento, valor: b.valor / 100 })),
      total: (r.proprio + r.beneficiarios.reduce((t, b) => t + b.valor, 0)) / 100,
    })),
    pendencias,
  };
}

/** Arquivo para importar no PGD Dmed. */
export async function arquivo(db: Db, ctx: Ctx, b: z.infer<typeof arquivoSchema>) {
  const hoje = hojeDe(ctx), anoAtual = Number(hoje.slice(0, 4));
  if (b.ano > anoAtual || (b.ano === anoAtual && !b.situacao_especial))
    throw new AppError(422, 'ANO_INVALIDO', 'A DMED normal é do ano-calendário encerrado; a do ano em curso só em situação especial (extinção, fusão, cisão)');
  if (b.retificadora && !b.recibo) throw new AppError(422, 'RECIBO_OBRIGATORIO', 'Retificadora: informe o número do recibo da última declaração entregue');
  const { rows: [t] } = await db.query(`SELECT t.cnpj, t.name, tt.cnes FROM tenants t LEFT JOIN tenant_tiss tt ON tt.tenant_id = t.id WHERE t.id = $1`, [ctx.tenantId]);
  const cnpj = so(t?.cnpj ?? '');
  if (!/^\d{14}$/.test(cnpj)) throw new AppError(422, 'CNPJ_AUSENTE', 'O hospital está sem CNPJ cadastrado: peça ao suporte para completar o cadastro');
  const { lista, pendencias } = await apurar(db, ctx, b.ano);
  if (pendencias.length) throw new AppError(422, 'DMED_COM_PENDENCIAS', `${pendencias.length} paciente(s) com pagamento sem CPF do responsável ou identificação do beneficiário: resolva na prévia`, { pendencias });
  if (!lista.length) throw new AppError(422, 'SEM_PAGAMENTOS', 'Nenhum pagamento particular no ano');
  const p = b.preenchimento, linha = (...c: (string | number | null | undefined)[]) => `${c.map((v) => v ?? '').join('|')}|`;
  const L = [
    linha('Dmed', anoAtual, b.ano, b.retificadora ? 'S' : 'N', b.retificadora ? b.recibo : '', ''),
    linha('RESPO', p.cpf, txt(p.nome, 60), p.ddd, p.telefone, p.ramal, '', p.email),
    linha('DECPJ', cnpj, txt(t.name, 150), 1, '', t.cnes ?? '', b.responsavel_cnpj_cpf, b.situacao_especial ? 'S' : 'N',
          b.situacao_especial ? b.situacao_especial.data_evento.replace(/-/g, '') : '', ''),
    linha('PSS'),
  ];
  for (const r of lista) {
    L.push(linha('RPPSS', r.cpf, txt(r.nome, 60), r.proprio > 0 ? r.proprio : ''));
    for (const x of r.beneficiarios) L.push(linha('BRPPSS', x.cpf ?? '', x.cpf ? '' : x.nascimento!.replace(/-/g, ''), txt(x.nome, 60), x.valor));
  }
  L.push(linha('FIMDmed'));
  const conteudo = Buffer.from(`${L.join('\r\n')}\r\n`, 'latin1');
  const total = lista.reduce((s, r) => s + r.proprio + r.beneficiarios.reduce((t2, x) => t2 + x.valor, 0), 0) / 100;
  const sha256 = createHash('sha256').update(conteudo).digest('hex');
  await audit(db, ctx, { entity: 'dmed', entityId: ctx.tenantId, action: 'arquivo_gerado',
                         diff: { ano: b.ano, retificadora: b.retificadora, situacao_especial: !!b.situacao_especial, responsaveis: lista.length, total, sha256 } });
  return { nome: `DMED-${b.ano}-${cnpj}${b.retificadora ? '-retificadora' : ''}.txt`, conteudo, responsaveis: lista.length, total, sha256 };
}
