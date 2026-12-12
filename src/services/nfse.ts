/**
 * NFS-e: controle das notas emitidas no Emissor Nacional (ADR-087).
 * Sem certificado digital e sem custo: o LigaSystem monta a DPS (série e número próprios, tomador, discriminação,
 * valores, ISS e retenções) e mostra os dados prontos para copiar no Emissor Nacional; depois de emitida, o faturamento
 * registra o número e a chave de acesso. O envio automático (DPS assinada para a Sefin Nacional) fica para depois.
 *  - Particular: uma nota por conta paga (particular_pago); o tomador é o responsável financeiro (o mesmo da DMED) ou o
 *    próprio paciente, e o nome do paciente vai na discriminação (dedução no IR). Várias contas numa nota só, se forem do
 *    mesmo paciente.
 *  - Convênio: uma nota por operadora no período (contas faturadas), com as guias na discriminação; o tomador é a operadora
 *    (CNPJ obrigatório) e entram as retenções configuradas (ISS retido, IRRF, CSRF; abaixo de R$ 10 não se retém).
 *  - Competência = data do atendimento (fato gerador do ISS); o período escolhe as contas pela data do pagamento (particular)
 *    ou do faturamento (convênio).
 *  - A discriminação não leva o nome do procedimento (minimização, LGPD): só o protocolo e a data do atendimento.
 *  - Cada conta fica em no máximo uma nota ativa. Cancelar libera as contas; nota emitida só o admin cancela (e é preciso
 *    cancelar também no Emissor Nacional). Estorno de recebimento de conta com nota emitida é bloqueado; com DPS ainda
 *    pendente, a DPS é descartada junto.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const diaBR = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const cent = (v: number) => Math.round(v * 100) / 100;
const mascara = (doc: string | null) => (!doc ? null : doc.length === 11 ? `***.${doc.slice(3, 6)}.${doc.slice(6, 9)}-**` : doc);
/** IRRF e CSRF abaixo de R$ 10 não são retidos (dispensa de retenção). */
const retencao = (valor: number, pct: number) => { const r = cent((valor * pct) / 100); return r < 10 ? 0 : r; };

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'data AAAA-MM-DD');
const pct = z.number().min(0).max(30).multipleOf(0.01);
export const REGIMES = { simples_nacional: 'Simples Nacional', mei: 'MEI', lucro_presumido: 'Lucro presumido', lucro_real: 'Lucro real' } as const;

export const configSchema = z.object({
  inscricao_municipal: z.string().trim().regex(/^[0-9A-Za-z.\-/]{1,20}$/, 'inscrição municipal inválida').nullable().optional(),
  municipio_ibge: z.string().regex(/^\d{7}$/, 'código IBGE com 7 dígitos').nullable().optional(),
  regime: z.enum(Object.keys(REGIMES) as [keyof typeof REGIMES]).optional(),
  aliquota_iss: z.number().min(0).max(5).multipleOf(0.01).optional(),
  codigo_servico: z.string().regex(/^\d{6}$/, 'código de tributação nacional com 6 dígitos').optional(),
  nbs: z.string().regex(/^\d{9}$/, 'NBS com 9 dígitos').nullable().optional(),
  serie: z.string().regex(/^\d{1,5}$/, 'série com até 5 dígitos').optional(),
  discriminacao: z.string().trim().min(5).max(500).optional(),
  convenio: z.object({ iss_retido: z.boolean().optional(), irrf: pct.optional(), csrf: pct.optional() }).optional(),
});
export const gerarSchema = z.object({
  tipo: z.enum(['particular', 'convenio']),
  de: dia.optional(), ate: dia.optional(),
  convenio_id: z.string().uuid().optional(),
  registros: z.array(z.string().uuid()).min(1).max(500).optional(),     // contas escolhidas: uma nota só
  simular: z.boolean().default(false),
}).refine((b) => b.registros || (b.de && b.ate), 'informe o período (de, até) ou as contas')
  .refine((b) => !b.de || !b.ate || b.de <= b.ate, 'o período termina antes de começar');
export const listaSchema = z.object({
  status: z.enum(['pendente', 'emitida', 'cancelada']).optional(),
  mes: z.string().regex(/^\d{4}-\d{2}$/, 'mês AAAA-MM').optional(),
  tomador: z.string().trim().max(60).optional(),
});
export const emitidaSchema = z.object({
  numero: z.string().trim().regex(/^\d{1,15}$/, 'número da NFS-e com até 15 dígitos'),
  chave: z.string().transform((s) => s.replace(/\D/g, '')).refine((s) => /^\d{50}$/.test(s), 'chave de acesso com 50 dígitos'),
  emitida_em: dia,
});
export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });
export const mesSchema = z.object({ mes: z.string().regex(/^\d{4}-\d{2}$/, 'mês AAAA-MM') });

// ---------------------------------------------------------------- configuração

async function lerConfig(db: Db, ctx: Ctx) {
  const { rows: [c] } = await db.query(`SELECT * FROM tenant_nfse WHERE tenant_id = $1`, [ctx.tenantId]);
  const { rows: [t] } = await db.query(`SELECT cnpj, name FROM tenants WHERE id = $1`, [ctx.tenantId]);
  return {
    cnpj: (t?.cnpj ?? '').replace(/\D/g, '') || null, razao_social: t?.name ?? null,
    inscricao_municipal: c?.municipal_registration ?? null, municipio_ibge: c?.city_ibge ?? null,
    regime: (c?.tax_regime ?? 'simples_nacional') as keyof typeof REGIMES, aliquota_iss: Number(c?.iss_rate ?? 2),
    codigo_servico: c?.service_code ?? '040101', nbs: c?.nbs_code ?? null, serie: c?.series ?? '1',
    discriminacao: c?.description ?? 'Serviços médicos e hospitalares',
    convenio: { iss_retido: c?.insurer_iss_withheld ?? false, irrf: Number(c?.insurer_irrf_rate ?? 0), csrf: Number(c?.insurer_csrf_rate ?? 0) },
    atualizado_por: c?.updated_by ?? null, atualizado_em: c?.updated_at ?? null,
  };
}
type Config = Awaited<ReturnType<typeof lerConfig>>;
const faltando = (c: Config) => [!c.cnpj && 'CNPJ do hospital', !c.inscricao_municipal && 'inscrição municipal', !c.municipio_ibge && 'município (código IBGE)'].filter(Boolean) as string[];

export async function verConfig(db: Db, ctx: Ctx) {
  const c = await lerConfig(db, ctx);
  return { ...c, regime_nome: REGIMES[c.regime], pendencias: faltando(c) };
}

export async function salvarConfig(db: Db, ctx: Ctx, b: z.infer<typeof configSchema>) {
  const a = await lerConfig(db, ctx);
  const n = {
    inscricao_municipal: b.inscricao_municipal === undefined ? a.inscricao_municipal : b.inscricao_municipal,
    municipio_ibge: b.municipio_ibge === undefined ? a.municipio_ibge : b.municipio_ibge,
    regime: b.regime ?? a.regime, aliquota_iss: b.aliquota_iss ?? a.aliquota_iss, codigo_servico: b.codigo_servico ?? a.codigo_servico,
    nbs: b.nbs === undefined ? a.nbs : b.nbs, serie: b.serie ?? a.serie, discriminacao: b.discriminacao ?? a.discriminacao,
    convenio: { ...a.convenio, ...(b.convenio ?? {}) },
  };
  // LC 116/2003, art. 8º-A: alíquota mínima de 2% (o Simples Nacional segue a tabela do anexo; o MEI recolhe valor fixo no DAS)
  if ((n.regime === 'lucro_presumido' || n.regime === 'lucro_real') && n.aliquota_iss < 2)
    throw new AppError(422, 'ALIQUOTA_MINIMA', 'A alíquota do ISS não pode ser menor que 2% (LC 116/2003, art. 8º-A)');
  await db.query(
    `INSERT INTO tenant_nfse (tenant_id, municipal_registration, city_ibge, tax_regime, iss_rate, service_code, nbs_code, series, description,
                              insurer_iss_withheld, insurer_irrf_rate, insurer_csrf_rate, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now())
     ON CONFLICT (tenant_id) DO UPDATE SET municipal_registration = $2, city_ibge = $3, tax_regime = $4, iss_rate = $5, service_code = $6,
       nbs_code = $7, series = $8, description = $9, insurer_iss_withheld = $10, insurer_irrf_rate = $11, insurer_csrf_rate = $12,
       updated_by = $13, updated_at = now()`,
    [ctx.tenantId, n.inscricao_municipal, n.municipio_ibge, n.regime, n.aliquota_iss, n.codigo_servico, n.nbs, n.serie, n.discriminacao,
     n.convenio.iss_retido, n.convenio.irrf, n.convenio.csrf, ator(ctx)]);
  const { atualizado_por: _p, atualizado_em: _e, cnpj: _c, razao_social: _r, ...antes } = a;
  await audit(db, ctx, { entity: 'nfse_config', entityId: ctx.tenantId, action: 'atualizacao', diff: { antes, depois: n } });
  return verConfig(db, ctx);
}

// ---------------------------------------------------------------- contas a faturar

type Conta = {
  id: string; valor: number; data: string; atendido: string; protocolo: string; guia: string | null;
  paciente_id: string; paciente: string; prontuario: string; paciente_cpf: string | null; r_nome: string | null; r_cpf: string | null;
  convenio_id: string | null; convenio: string | null; convenio_cnpj: string | null;
};

async function contas(db: Db, ctx: Ctx, b: z.infer<typeof gerarSchema>): Promise<Conta[]> {
  const { rows } = await db.query(
    `SELECT f.id, f.amount_expected::float AS valor, to_char(f.billed_at AT TIME ZONE $1, 'YYYY-MM-DD') AS data,
            to_char(a.start_at AT TIME ZONE $1, 'YYYY-MM-DD') AS atendido, a.protocol AS protocolo,
            f.guide_number AS guia, p.id AS paciente_id, p.name AS paciente, p.medical_record AS prontuario, p.cpf AS paciente_cpf,
            r.name AS r_nome, private.pii_dec(r.cpf_enc) AS r_cpf, i.id AS convenio_id, i.name AS convenio, i.cnpj AS convenio_cnpj,
            f.status::text AS status, i.kind::text AS kind
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id
       LEFT JOIN patient_payers r ON r.patient_id = p.id LEFT JOIN insurers i ON i.id = f.insurer_id
      WHERE f.amount_expected > 0
        AND NOT EXISTS (SELECT 1 FROM service_invoice_items s WHERE s.financial_record_id = f.id AND s.active)
        AND ($2::uuid[] IS NOT NULL OR (f.status::text = $3 AND (f.billed_at AT TIME ZONE $1)::date BETWEEN $4::date AND $5::date))
        AND ($2::uuid[] IS NULL OR f.id = ANY($2::uuid[]))
        AND ($6::uuid IS NULL OR f.insurer_id = $6)
      ORDER BY f.billed_at, a.protocol`,
    [ctx.timezone, b.registros ?? null, b.tipo === 'particular' ? 'particular_pago' : 'faturado', b.de ?? '1900-01-01', b.ate ?? '1900-01-01',
     b.convenio_id ?? null]);
  if (b.registros) {
    const achadas = new Set(rows.map((x: any) => x.id));
    const fora = b.registros.filter((id) => !achadas.has(id));
    if (fora.length) throw new AppError(409, 'CONTA_INDISPONIVEL', `${fora.length} conta(s) não existem, estão sem valor ou já estão numa NFS-e`);
    const esperado = b.tipo === 'particular' ? 'particular_pago' : 'faturado';
    const ruins = rows.filter((x: any) => x.status !== esperado);
    if (ruins.length) throw new AppError(422, 'CONTA_FORA_DO_TIPO',
      b.tipo === 'particular' ? `Só entram contas particulares pagas: ${ruins.map((x: any) => x.protocolo).join(', ')}`
                              : `Só entram contas de convênio faturadas: ${ruins.map((x: any) => x.protocolo).join(', ')}`);
  }
  return rows.filter((x: any) => b.tipo === 'particular' || x.kind === 'convenio');
}

type Rascunho = {
  tomador: { tipo: 'pf' | 'pj'; nome: string; documento: string | null }; paciente_id: string | null; convenio_id: string | null;
  competencia: string; discriminacao: string; valor: number; iss: number; iss_retido: boolean; irrf: number; csrf: number; liquido: number;
  contas: Conta[]; avisos: string[];
};

function valores(c: Config, valor: number, pj: boolean) {
  const aliq = c.regime === 'mei' ? 0 : c.aliquota_iss;
  const iss = cent((valor * aliq) / 100);
  const iss_retido = pj && c.convenio.iss_retido && iss > 0;
  const irrf = pj ? retencao(valor, c.convenio.irrf) : 0, csrf = pj ? retencao(valor, c.convenio.csrf) : 0;
  return { aliq, iss, iss_retido, irrf, csrf, liquido: cent(valor - irrf - csrf - (iss_retido ? iss : 0)) };
}

function rascunhoParticular(c: Config, cs: Conta[]): Rascunho {
  const x = cs[0];
  const valor = cent(cs.reduce((s, k) => s + k.valor, 0));
  const doc = x.r_cpf ?? x.paciente_cpf;
  const atend = cs.map((k) => `${k.protocolo} em ${diaBR(k.atendido)}`).join('; ');
  const v = valores(c, valor, false);
  return {
    tomador: { tipo: 'pf', nome: x.r_nome ?? x.paciente, documento: doc }, paciente_id: x.paciente_id, convenio_id: null,
    competencia: cs.map((k) => k.atendido).sort().at(-1)!, valor, ...v,
    discriminacao: `${c.discriminacao}. Paciente: ${x.paciente}${x.r_nome ? ` (responsável pelo pagamento: ${x.r_nome})` : ''}. Atendimento(s): ${atend}.`.slice(0, 2000),
    contas: cs, avisos: doc ? [] : [`${x.paciente}: sem CPF do tomador; a nota sai sem identificação e não serve para dedução no IR`],
  };
}

function rascunhoConvenio(c: Config, cs: Conta[]): Rascunho {
  const x = cs[0];
  const valor = cent(cs.reduce((s, k) => s + k.valor, 0));
  const datas = cs.map((k) => k.atendido).sort();
  const guias = cs.map((k) => k.guia ?? k.protocolo);
  const v = valores(c, valor, true);
  return {
    tomador: { tipo: 'pj', nome: x.convenio!, documento: x.convenio_cnpj }, paciente_id: null, convenio_id: x.convenio_id,
    competencia: datas.at(-1)!, valor, ...v,
    discriminacao: `${c.discriminacao}. ${cs.length} atendimento(s) de ${diaBR(datas[0])} a ${diaBR(datas.at(-1)!)}. Guias: ${guias.join(', ')}.`.slice(0, 2000),
    contas: cs, avisos: [],
  };
}

export async function gerar(db: Db, ctx: Ctx, b: z.infer<typeof gerarSchema>) {
  const c = await lerConfig(db, ctx);
  const falta = faltando(c);
  if (falta.length && !b.simular) throw new AppError(422, 'NFSE_NAO_CONFIGURADA', `Complete a configuração da NFS-e: ${falta.join(', ')}`);
  const cs = await contas(db, ctx, b);
  if (!cs.length) throw new AppError(422, 'SEM_CONTAS', 'Não há contas para faturar nesse período');
  const pendencias: { convenio: string; contas: number; valor: number; codigo: string; motivo: string }[] = [];
  let rascunhos: Rascunho[];
  if (b.tipo === 'particular') {
    if (b.registros) {
      if (new Set(cs.map((k) => k.paciente_id)).size > 1) throw new AppError(422, 'MAIS_DE_UM_PACIENTE', 'Uma NFS-e de particular é de um paciente só');
      rascunhos = [rascunhoParticular(c, cs)];
    } else rascunhos = cs.map((k) => rascunhoParticular(c, [k]));
  } else {
    const grupos = new Map<string, Conta[]>();
    for (const k of cs) (grupos.get(k.convenio_id!) ?? grupos.set(k.convenio_id!, []).get(k.convenio_id!)!).push(k);
    if (b.registros && grupos.size > 1) throw new AppError(422, 'MAIS_DE_UM_CONVENIO', 'Uma NFS-e de convênio é de uma operadora só');
    rascunhos = [];
    for (const g of grupos.values()) {
      if (!g[0].convenio_cnpj) {
        pendencias.push({ convenio: g[0].convenio!, contas: g.length, valor: cent(g.reduce((s, k) => s + k.valor, 0)), codigo: 'CONVENIO_SEM_CNPJ',
                          motivo: 'Operadora sem CNPJ: cadastre na aba Convênios' });
        continue;
      }
      rascunhos.push(rascunhoConvenio(c, g));
    }
    if (!rascunhos.length && !b.simular) throw new AppError(422, 'CONVENIO_SEM_CNPJ', pendencias.map((p) => `${p.convenio}: ${p.motivo}`).join('; '));
  }
  const resumo = { notas: rascunhos.length, valor: cent(rascunhos.reduce((s, r) => s + r.valor, 0)), iss: cent(rascunhos.reduce((s, r) => s + r.iss, 0)),
                   retencoes: cent(rascunhos.reduce((s, r) => s + r.irrf + r.csrf + (r.iss_retido ? r.iss : 0), 0)) };
  const visao = (r: Rascunho) => ({ tomador: { ...r.tomador, documento: mascara(r.tomador.documento) }, competencia: r.competencia, valor: r.valor,
    iss: r.iss, iss_retido: r.iss_retido, irrf: r.irrf, csrf: r.csrf, liquido: r.liquido, contas: r.contas.length, avisos: r.avisos });
  if (b.simular) return { simulacao: true, configuracao_pendente: falta, resumo, notas: rascunhos.map(visao), pendencias };

  await db.query(`SELECT pg_advisory_xact_lock(hashtext('nfse:dps:' || $1))`, [ctx.tenantId]);
  const { rows: [m] } = await db.query(`SELECT coalesce(max(dps_number), 0)::int AS n FROM service_invoices WHERE series = $1`, [c.serie]);
  let numero = m.n;
  const criadas: string[] = [];
  for (const r of rascunhos) {
    numero++;
    const { rows: [n] } = await db.query(
      `INSERT INTO service_invoices (tenant_id, series, dps_number, taker_kind, patient_id, insurer_id, taker_name, taker_doc_enc, competence,
                                     service_code, nbs_code, city_ibge, description, amount, iss_rate, iss_amount, iss_withheld, irrf_amount,
                                     csrf_amount, net_amount, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $8::text IS NULL THEN NULL ELSE private.pii_enc($8::text) END, $9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       RETURNING id`,
      [ctx.tenantId, c.serie, numero, r.tomador.tipo, r.paciente_id, r.convenio_id, r.tomador.nome.slice(0, 150), r.tomador.documento, r.competencia,
       c.codigo_servico, c.nbs, c.municipio_ibge, r.discriminacao, r.valor, valores(c, r.valor, r.tomador.tipo === 'pj').aliq, r.iss, r.iss_retido,
       r.irrf, r.csrf, r.liquido, ator(ctx)]);
    await db.query(
      `INSERT INTO service_invoice_items (tenant_id, invoice_id, financial_record_id, amount) SELECT $1, $2, x.id, x.v
         FROM jsonb_to_recordset($3::jsonb) AS x(id uuid, v numeric)`,
      [ctx.tenantId, n.id, JSON.stringify(r.contas.map((k) => ({ id: k.id, v: k.valor })))]);
    await audit(db, ctx, { entity: 'service_invoice', entityId: n.id, action: 'inclusao', newStatus: 'pendente',
                           diff: { dps: `${c.serie}/${numero}`, tomador: r.tomador.tipo, valor: r.valor, contas: r.contas.length } });
    criadas.push(n.id);
  }
  const { rows } = await db.query(`${LISTA_SQL} WHERE s.id = ANY($1::uuid[]) ORDER BY s.dps_number`, [criadas]);
  return { simulacao: false, resumo, notas: rows.map(visaoNota), pendencias, avisos: rascunhos.flatMap((r) => r.avisos) };
}

// ---------------------------------------------------------------- consulta

const LISTA_SQL = `SELECT s.*, to_char(s.competence, 'YYYY-MM-DD') AS comp, to_char(s.issued_on, 'YYYY-MM-DD') AS emissao,
                          (SELECT count(*) FROM service_invoice_items i WHERE i.invoice_id = s.id)::int AS n_contas
                     FROM service_invoices s`;
const visaoNota = (s: any) => ({
  id: s.id, dps: `${s.series}/${s.dps_number}`, serie: s.series, numero_dps: s.dps_number, situacao: s.status,
  tomador: { tipo: s.taker_kind, nome: s.taker_name }, competencia: s.comp, valor: Number(s.amount), aliquota_iss: Number(s.iss_rate),
  iss: Number(s.iss_amount), iss_retido: s.iss_withheld, irrf: Number(s.irrf_amount), csrf: Number(s.csrf_amount), liquido: Number(s.net_amount),
  nfse: s.nfse_number ? { numero: s.nfse_number, chave: s.access_key, emitida_em: s.emissao } : null,
  cancelamento: s.canceled_at ? { motivo: s.cancel_reason, por: s.canceled_by, em: s.canceled_at, era_emitida: s.was_issued } : null,
  contas: s.n_contas, registrada_por: s.created_by, registrada_em: s.created_at,
});

export async function listar(db: Db, ctx: Ctx, q: z.infer<typeof listaSchema>) {
  const mes = q.mes ?? hojeDe(ctx).slice(0, 7);
  const ini = `${mes}-01`;
  const { rows } = await db.query(
    `${LISTA_SQL}
      WHERE ($1::text IS NULL OR s.status = $1) AND ($3::text IS NULL OR s.taker_name ILIKE '%' || $3 || '%')
        AND (s.status = 'pendente' OR s.competence >= $2::date AND s.competence < ($2::date + interval '1 month')
             OR s.issued_on >= $2::date AND s.issued_on < ($2::date + interval '1 month'))
      ORDER BY s.status = 'pendente' DESC, s.series, s.dps_number DESC LIMIT 500`, [q.status ?? null, ini, q.tomador || null]);
  const { rows: [r] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'pendente')::int AS pendentes,
            count(*) FILTER (WHERE status = 'emitida' AND issued_on >= $1::date AND issued_on < $1::date + interval '1 month')::int AS emitidas,
            coalesce(sum(amount) FILTER (WHERE status = 'emitida' AND issued_on >= $1::date AND issued_on < $1::date + interval '1 month'), 0)::float AS valor,
            coalesce(sum(iss_amount) FILTER (WHERE status = 'emitida' AND NOT iss_withheld AND issued_on >= $1::date AND issued_on < $1::date + interval '1 month'), 0)::float AS iss_a_recolher,
            coalesce(sum(iss_amount) FILTER (WHERE status = 'emitida' AND iss_withheld AND issued_on >= $1::date AND issued_on < $1::date + interval '1 month'), 0)::float AS iss_retido,
            coalesce(sum(irrf_amount + csrf_amount) FILTER (WHERE status = 'emitida' AND issued_on >= $1::date AND issued_on < $1::date + interval '1 month'), 0)::float AS retencoes_federais,
            count(*) FILTER (WHERE status = 'cancelada' AND (canceled_at AT TIME ZONE $2) >= $1::date AND (canceled_at AT TIME ZONE $2) < $1::date + interval '1 month')::int AS canceladas
       FROM service_invoices`, [ini, ctx.timezone]);   // mês do cancelamento no fuso do hospital, não em UTC (depois das 21h do último dia já é o mês seguinte em UTC)
  const { rows: [g] } = await db.query(
    `SELECT count(*) FILTER (WHERE f.status = 'particular_pago')::int AS particular, count(*) FILTER (WHERE f.status = 'faturado' AND i.kind = 'convenio')::int AS convenio
       FROM financial_records f LEFT JOIN insurers i ON i.id = f.insurer_id
      WHERE f.amount_expected > 0 AND f.status IN ('particular_pago', 'faturado')
        AND (f.billed_at AT TIME ZONE $2) >= $1::date AND (f.billed_at AT TIME ZONE $2) < $1::date + interval '1 month'
        AND NOT EXISTS (SELECT 1 FROM service_invoice_items s WHERE s.financial_record_id = f.id AND s.active)`, [ini, ctx.timezone]);
  return { mes, resumo: { ...r, sem_nota_no_mes: g }, notas: rows.map(visaoNota) };
}

async function nota(db: Db, id: string, travar = false) {
  const { rows: [s] } = await db.query(`${LISTA_SQL} WHERE s.id = $1${travar ? ' FOR UPDATE OF s' : ''}`, [id]);
  if (!s) throw notFound('NFS-e');
  return s;
}

export async function ver(db: Db, ctx: Ctx, id: string) {
  const s = await nota(db, id);
  const c = await lerConfig(db, ctx);
  const { rows: [d] } = await db.query(`SELECT private.pii_dec(taker_doc_enc) AS doc FROM service_invoices WHERE id = $1`, [id]);
  const { rows: itens } = await db.query(
    `SELECT f.id, a.protocol AS protocolo, to_char(a.start_at AT TIME ZONE $2, 'YYYY-MM-DD') AS data, p.name AS paciente, p.medical_record AS prontuario,
            f.guide_number AS guia, i.amount::float AS valor, i.active AS ativa
       FROM service_invoice_items i JOIN financial_records f ON f.id = i.financial_record_id JOIN appointments a ON a.id = f.appointment_id
       JOIN patients p ON p.id = f.patient_id WHERE i.invoice_id = $1 ORDER BY a.start_at`, [id, ctx.timezone]);
  return {
    ...visaoNota(s), itens,
    // campos na ordem do Emissor Nacional, prontos para copiar
    emissor: {
      prestador: { cnpj: c.cnpj, inscricao_municipal: c.inscricao_municipal, regime: REGIMES[c.regime] },
      dps: { serie: s.series, numero: s.dps_number, competencia: s.comp },
      tomador: { tipo: s.taker_kind === 'pf' ? 'CPF' : 'CNPJ', documento: d?.doc ?? null, nome: s.taker_name,
                 sem_identificacao: !d?.doc },
      servico: { municipio_prestacao_ibge: s.city_ibge, codigo_tributacao_nacional: s.service_code, nbs: s.nbs_code, discriminacao: s.description },
      valores: { servico: Number(s.amount), aliquota_iss: Number(s.iss_rate), iss: Number(s.iss_amount), iss_retido: s.iss_withheld,
                 irrf: Number(s.irrf_amount), csrf: Number(s.csrf_amount), liquido: Number(s.net_amount) },
    },
  };
}

// ---------------------------------------------------------------- emissão e cancelamento

export async function registrarEmissao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof emitidaSchema>) {
  const s = await nota(db, id, true);
  if (s.status !== 'pendente') throw new AppError(409, 'NFSE_NAO_PENDENTE', `A DPS ${s.series}/${s.dps_number} está ${s.status}`);
  if (b.emitida_em > hojeDe(ctx)) throw new AppError(422, 'DATA_FUTURA', 'A data de emissão não pode ser futura');
  if (b.emitida_em < s.comp) throw new AppError(422, 'EMISSAO_ANTES_DA_COMPETENCIA', `A competência da DPS é ${diaBR(s.comp)}`);
  const { rows: [dup] } = await db.query(`SELECT series, dps_number FROM service_invoices WHERE access_key = $1`, [b.chave]);
  if (dup) throw new AppError(409, 'CHAVE_JA_USADA', `Essa chave já está na DPS ${dup.series}/${dup.dps_number}`);
  // chave de acesso da NFS-e nacional: município (7), ambiente (1), tipo de inscrição (1), CNPJ/CPF (14), número (13), AAMM (4), código (9), DV (1)
  const c = await lerConfig(db, ctx);
  const avisos: string[] = [];
  if (c.cnpj && b.chave.slice(9, 23) !== c.cnpj) avisos.push('A chave não traz o CNPJ do hospital: confira se copiou a chave da nota certa');
  if (b.chave.slice(23, 36) !== b.numero.padStart(13, '0')) avisos.push('O número da nota não aparece na chave: confira o número e a chave');
  await db.query(`UPDATE service_invoices SET status = 'emitida', nfse_number = $2, access_key = $3, issued_on = $4, was_issued = true WHERE id = $1`,
                 [id, b.numero, b.chave, b.emitida_em]);
  await audit(db, ctx, { entity: 'service_invoice', entityId: id, action: 'emissao', oldStatus: 'pendente', newStatus: 'emitida',
                         diff: { dps: `${s.series}/${s.dps_number}`, numero: b.numero, emitida_em: b.emitida_em } });
  return { ...(await ver(db, ctx, id)), avisos };
}

async function cancelarNota(db: Db, ctx: Ctx, s: any, motivo: string) {
  await db.query(`UPDATE service_invoices SET status = 'cancelada', cancel_reason = $2, canceled_by = $3, canceled_at = now() WHERE id = $1`,
                 [s.id, motivo, ator(ctx)]);
  await db.query(`UPDATE service_invoice_items SET active = false WHERE invoice_id = $1`, [s.id]);
  await audit(db, ctx, { entity: 'service_invoice', entityId: s.id, action: 'cancelamento', oldStatus: s.status, newStatus: 'cancelada', reason: motivo,
                         diff: { dps: `${s.series}/${s.dps_number}`, numero: s.nfse_number } });
}

export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const s = await nota(db, id, true);
  if (s.status === 'cancelada') throw new AppError(409, 'NFSE_JA_CANCELADA', `A DPS ${s.series}/${s.dps_number} já foi cancelada`);
  if (s.status === 'emitida' && ctx.role !== 'admin')
    throw new AppError(403, 'SO_ADMIN_CANCELA_EMITIDA', 'Nota já emitida: só o administrador cancela (e precisa cancelar também no Emissor Nacional)');
  await cancelarNota(db, ctx, s, b.motivo);
  return { ...(await ver(db, ctx, id)),
           avisos: s.status === 'emitida' ? [`Cancele também a NFS-e ${s.nfse_number} no Emissor Nacional; as contas voltaram para "sem nota"`] : [] };
}

/** Chamado no estorno de recebimento particular: com nota emitida, bloqueia; com DPS pendente, descarta a DPS. */
export async function antesDoEstorno(db: Db, ctx: Ctx, registroId: string) {
  const { rows: [s] } = await db.query(
    `SELECT s.* FROM service_invoice_items i JOIN service_invoices s ON s.id = i.invoice_id
      WHERE i.financial_record_id = $1 AND i.active FOR UPDATE OF s`, [registroId]);
  if (!s) return;
  if (s.status === 'emitida')
    throw new AppError(409, 'NFSE_EMITIDA', `A conta está na NFS-e ${s.nfse_number}: o administrador cancela a nota antes do estorno`);
  await cancelarNota(db, ctx, s, 'Recebimento estornado antes da emissão');
}

// ---------------------------------------------------------------- livro do mês (para o contador)

export async function livro(db: Db, ctx: Ctx, mes: string) {
  const ini = `${mes}-01`;
  const { rows } = await db.query(
    `${LISTA_SQL}
      WHERE s.was_issued AND (s.issued_on >= $1::date AND s.issued_on < $1::date + interval '1 month'
                              OR (s.canceled_at AT TIME ZONE $2) >= $1::date AND (s.canceled_at AT TIME ZONE $2) < $1::date + interval '1 month')
      ORDER BY s.issued_on, s.nfse_number`, [ini, ctx.timezone]);
  const { rows: docs } = await db.query(`SELECT id, private.pii_dec(taker_doc_enc) AS doc FROM service_invoices WHERE id = ANY($1::uuid[])`,
                                        [rows.map((s: any) => s.id)]);
  const doc = new Map(docs.map((d: any) => [d.id, d.doc]));
  const v = (n: any) => Number(n).toFixed(2).replace('.', ',');
  const csv = (x: unknown) => { const t = String(x ?? ''); return /[;"\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const linhas = [
    ['Número NFS-e', 'Chave de acesso', 'Emissão', 'DPS', 'Competência', 'Situação', 'Tomador', 'CPF/CNPJ do tomador', 'Valor do serviço',
     'Alíquota ISS', 'ISS', 'ISS retido', 'IRRF', 'CSRF', 'Valor líquido', 'Motivo do cancelamento'],
    ...rows.map((s: any) => [s.nfse_number, s.access_key, s.emissao, `${s.series}/${s.dps_number}`, s.comp, s.status, s.taker_name,
      s.taker_kind === 'pf' ? mascara(doc.get(s.id) ?? null) : doc.get(s.id), v(s.amount), v(s.iss_rate), v(s.iss_amount), s.iss_withheld ? 'sim' : 'não',
      v(s.irrf_amount), v(s.csrf_amount), v(s.net_amount), s.cancel_reason]),
  ];
  await audit(db, ctx, { entity: 'nfse_livro', entityId: ctx.tenantId, action: 'exportacao', diff: { mes, notas: rows.length } });
  return { nome: `nfse-${mes}.csv`, conteudo: '﻿' + linhas.map((l) => l.map(csv).join(';')).join('\r\n') + '\r\n', notas: rows.length };
}
