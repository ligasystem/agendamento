/**
 * Auditoria de contas (médica e de contas) — papel faturamento.
 * Conta = atendimento de convênio realizado (financial_records de convênio com agendamento realizado).
 * Verificações automáticas apontam o que costuma virar glosa; o auditor aprova (com ressalva, se houver erro)
 * ou registra pendências, e pode corrigir guia, senha e validade da autorização na própria conta.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { PRECO_VIGENTE_SQL } from './aditivos.js';

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use AAAA-MM-DD');
export const listaAuditoriaSchema = z.object({
  de: dia.optional(), ate: dia.optional(),
  convenio_id: z.string().uuid().optional(),
  situacao: z.enum(['nao_auditadas', 'com_pendencia', 'aprovadas', 'a_revisar', 'todas']).default('nao_auditadas'),
});
export const auditarSchema = z.object({
  decisao: z.enum(['aprovada', 'com_pendencia']),
  pendencias: z.array(z.object({ codigo: z.string().trim().max(40).optional(), descricao: z.string().trim().min(3).max(300) })).max(20).default([]),
  observacao: z.string().trim().max(1000).optional(),
});
export const guiaSchema = z.object({
  guia: z.string().trim().min(1).max(40).optional(),
  senha: z.string().trim().min(1).max(40).optional(),
  validade: dia.optional(),
  motivo: z.string().trim().min(3).max(300),
}).refine((b) => b.guia || b.senha || b.validade, { message: 'Informe guia, senha ou validade' });

type Achado = { codigo: string; nivel: 'erro' | 'aviso'; mensagem: string };
const r2 = (v: number) => Math.round(v * 100) / 100;
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const diaBR = (d: string) => d.split('-').reverse().join('/');

// Uma linha por conta, com o que as verificações precisam. $1 = fuso.
const CONTAS_SQL = `
  SELECT f.id, f.status, f.guide_number, f.authorization_number, to_char(f.authorization_valid_until, 'YYYY-MM-DD') AS auth_validade,
         f.amount_expected, f.copay_amount, f.warnings, f.updated_at, f.insurer_id, i.name AS convenio, pl.name AS plano,
         a.id AS agendamento_id, a.protocol, a.type, a.pharma_validation_status, a.professional_id,
         to_char((a.start_at AT TIME ZONE $1)::date, 'YYYY-MM-DD') AS data_atendimento,
         p.name AS paciente, p.insurer_id AS pac_insurer, p.card_number, to_char(p.card_valid_until, 'YYYY-MM-DD') AS card_validade,
         pr.name AS procedimento, pr.price_particular, pf.name AS profissional,
         er.status AS laudo_status,
         cr.covered AS regra_coberto, cr.negotiated_price AS regra_valor,
         aa.status AS aud_status, aa.pending_items, aa.notes AS aud_notes, aa.audited_by, aa.audited_at, aa.findings AS aud_findings,
         coalesce((SELECT sum(d.amount) FROM claim_denials d WHERE d.financial_record_id = f.id), 0) AS glosado
    FROM financial_records f
    JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'convenio'
    JOIN appointments a ON a.id = f.appointment_id AND a.status = 'realizado'
    JOIN patients p ON p.id = f.patient_id
    JOIN procedures pr ON pr.id = a.procedure_id
    LEFT JOIN professionals pf ON pf.id = a.professional_id
    LEFT JOIN insurance_plans pl ON pl.id = f.plan_id
    LEFT JOIN exam_reports er ON er.appointment_id = a.id
    LEFT JOIN LATERAL (SELECT c.covered, coalesce(${PRECO_VIGENTE_SQL('c', '(a.start_at AT TIME ZONE $1)::date')}, c.negotiated_price) AS negotiated_price FROM coverage_rules c
                        WHERE c.insurer_id = f.insurer_id AND c.procedure_id = a.procedure_id AND (c.plan_id = f.plan_id OR c.plan_id IS NULL)
                        ORDER BY c.plan_id NULLS LAST LIMIT 1) cr ON true
    LEFT JOIN account_audits aa ON aa.financial_record_id = f.id`;

/** O que costuma virar glosa, verificado na conta como está agora. */
export function verificar(c: any): Achado[] {
  const out: Achado[] = [];
  const erro = (codigo: string, mensagem: string) => out.push({ codigo, nivel: 'erro', mensagem });
  const aviso = (codigo: string, mensagem: string) => out.push({ codigo, nivel: 'aviso', mensagem });
  if (c.status === 'pendente_autorizacao') erro('SEM_AUTORIZACAO', 'Realizado sem a senha de autorização da operadora');
  if (c.status === 'negado') erro('AUTORIZACAO_NEGADA', 'A operadora negou a autorização e o atendimento foi realizado');
  if (!c.guide_number) erro('SEM_GUIA', 'Conta sem número de guia');
  if (c.auth_validade && c.authorization_number && c.auth_validade < c.data_atendimento)
    erro('AUTORIZACAO_VENCIDA', `Autorização válida até ${diaBR(c.auth_validade)}, atendimento em ${diaBR(c.data_atendimento)}`);
  // em exame de imagem o executante é o médico do laudo (verificado em SEM_LAUDO)
  if (!c.professional_id && c.type !== 'exame') erro('SEM_PROFISSIONAL', 'Atendimento sem profissional executante');
  if (c.type === 'medicacao' && c.pharma_validation_status !== 'validado') erro('SEM_VALIDACAO_FARMACEUTICA', 'Infusão sem validação farmacêutica da prescrição');
  if (c.pac_insurer === c.insurer_id) {
    if (!c.card_number) erro('SEM_CARTEIRINHA', 'Paciente sem número de carteirinha');
    else if (c.card_validade && c.card_validade < c.data_atendimento) erro('CARTEIRINHA_VENCIDA', `Carteirinha vencida em ${diaBR(c.card_validade)}`);
  } else aviso('CARTEIRINHA_OUTRO_CONVENIO', 'O cadastro do paciente está em outro convênio: confira a carteirinha usada');
  if (c.type === 'exame' && !['liberado', 'entregue'].includes(c.laudo_status)) aviso('SEM_LAUDO', 'Exame sem laudo liberado');
  if (c.regra_coberto === false || c.regra_coberto === null) aviso('SEM_COBERTURA_HOJE', 'Pela tabela de cobertura atual, o procedimento não é coberto');
  else {
    const atual = Number(c.regra_valor ?? c.price_particular);
    if (Math.abs(atual - Number(c.amount_expected)) > 0.004)
      aviso('VALOR_DIVERGENTE', `Valor da conta R$ ${Number(c.amount_expected).toFixed(2)} difere da tabela vigente na data do atendimento (R$ ${atual.toFixed(2)})`);
  }
  return out;
}

function situacaoDe(c: any) {
  if (!c.aud_status) return 'nao_auditada';
  if (new Date(c.updated_at) > new Date(c.audited_at)) return 'a_revisar';      // conta mudou depois da auditoria
  return c.aud_status;
}

function view(c: any) {
  const achados = verificar(c);
  return {
    id: c.id, protocolo: c.protocol, agendamento_id: c.agendamento_id, data_atendimento: c.data_atendimento,
    paciente: c.paciente, procedimento: c.procedimento, tipo: c.type, profissional: c.profissional,
    convenio: { id: c.insurer_id, nome: c.convenio }, plano: c.plano,
    status_financeiro: c.status, guia: c.guide_number, senha: c.authorization_number, validade_autorizacao: c.auth_validade,
    valor: Number(c.amount_expected), coparticipacao: Number(c.copay_amount), glosado: Number(c.glosado),
    achados, erros: achados.filter((a) => a.nivel === 'erro').length, avisos: achados.filter((a) => a.nivel === 'aviso').length,
    situacao: situacaoDe(c),
    auditoria: c.aud_status ? { status: c.aud_status, pendencias: c.pending_items, observacao: c.aud_notes, por: c.audited_by,
                                 em: c.audited_at, achados_na_auditoria: c.aud_findings } : null,
  };
}

export async function listarContas(db: Db, ctx: Ctx, q: z.infer<typeof listaAuditoriaSchema>) {
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
  const ate = q.ate ?? hoje;
  const de = q.de ?? new Date(Date.parse(`${ate}T12:00:00Z`) - 30 * 864e5).toISOString().slice(0, 10);
  if (ate < de) throw new AppError(400, 'PERIODO_INVALIDO', 'O fim do período é antes do início');
  const { rows } = await db.query(
    `${CONTAS_SQL} WHERE (a.start_at AT TIME ZONE $1)::date BETWEEN $2 AND $3 AND ($4::uuid IS NULL OR f.insurer_id = $4)
      ORDER BY a.start_at DESC`, [ctx.timezone, de, ate, q.convenio_id ?? null]);
  const todas = rows.map(view);
  const filtro: Record<string, (c: any) => boolean> = {
    nao_auditadas: (c) => c.situacao === 'nao_auditada', com_pendencia: (c) => c.situacao === 'com_pendencia',
    aprovadas: (c) => c.situacao === 'aprovada', a_revisar: (c) => c.situacao === 'a_revisar', todas: () => true,
  };
  const conta = (s: string) => todas.filter((c) => c.situacao === s).length;
  // efetividade: glosa nas contas aprovadas × nas não auditadas, no mesmo período
  const grupo = (f: (c: any) => boolean) => {
    const g = todas.filter(f), faturado = r2(g.reduce((s, c) => s + c.valor, 0)), glosado = r2(g.reduce((s, c) => s + c.glosado, 0));
    return { contas: g.length, faturado, glosado, taxa_glosa: faturado ? r2((glosado / faturado) * 100) : 0 };
  };
  const porCodigo = new Map<string, { codigo: string; nivel: string; contas: number }>();
  for (const c of todas.filter((x) => x.situacao !== 'aprovada'))
    for (const a of c.achados) {
      const k = porCodigo.get(a.codigo) ?? { codigo: a.codigo, nivel: a.nivel, contas: 0 };
      k.contas++; porCodigo.set(a.codigo, k);
    }
  const { rows: convenios } = await db.query(`SELECT id, name AS nome FROM insurers WHERE kind = 'convenio' ORDER BY name`);
  return {
    periodo: { de, ate },
    resumo: { contas: todas.length, valor: r2(todas.reduce((s, c) => s + c.valor, 0)),
              nao_auditadas: conta('nao_auditada'), com_pendencia: conta('com_pendencia'), aprovadas: conta('aprovada'), a_revisar: conta('a_revisar'),
              com_erro: todas.filter((c) => c.erros && c.situacao !== 'aprovada').length },
    efetividade: { aprovadas: grupo((c) => c.situacao === 'aprovada'), nao_auditadas: grupo((c) => c.situacao === 'nao_auditada') },
    achados_por_codigo: [...porCodigo.values()].sort((a, b) => b.contas - a.contas),
    convenios,
    contas: todas.filter(filtro[q.situacao]),
  };
}

async function carregar(db: Db, ctx: Ctx, id: string, lock = false) {
  if (lock) {
    const { rows: [f] } = await db.query(`SELECT id FROM financial_records WHERE id = $1 FOR UPDATE`, [id]);
    if (!f) throw notFound('Conta');
  }
  const { rows: [c] } = await db.query(`${CONTAS_SQL} WHERE f.id = $2`, [ctx.timezone, id]);
  if (!c) {
    const { rows: [f] } = await db.query(`SELECT id FROM financial_records WHERE id = $1`, [id]);
    if (!f) throw notFound('Conta');
    throw new AppError(422, 'CONTA_NAO_AUDITAVEL', 'Só se audita conta de convênio com o atendimento realizado');
  }
  return c;
}

export async function obterConta(db: Db, ctx: Ctx, id: string) {
  return view(await carregar(db, ctx, id));
}

export async function auditarConta(db: Db, ctx: Ctx, id: string, b: z.infer<typeof auditarSchema>) {
  const c = await carregar(db, ctx, id, true);
  const achados = verificar(c), erros = achados.filter((a) => a.nivel === 'erro');
  let pendencias = b.pendencias.map((p) => ({ codigo: p.codigo ?? 'MANUAL', descricao: p.descricao }));
  if (b.decisao === 'com_pendencia') {
    // os erros automáticos entram como pendência junto com os que o auditor apontou
    for (const e of erros) if (!pendencias.some((p) => p.codigo === e.codigo)) pendencias.unshift({ codigo: e.codigo, descricao: e.mensagem });
    if (!pendencias.length) throw new AppError(422, 'SEM_PENDENCIA', 'Aponte ao menos uma pendência');
  } else {
    if (erros.length && (b.observacao ?? '').length < 10)
      throw new AppError(422, 'CONTA_COM_ERROS', `A conta tem ${erros.length} erro(s): ${erros.map((e) => e.codigo).join(', ')}. Corrija ou aprove com ressalva (observação de ao menos 10 caracteres).`);
    pendencias = [];
  }
  const antes = c.aud_status ?? null;
  await db.query(
    `INSERT INTO account_audits (tenant_id, financial_record_id, status, findings, pending_items, notes, audited_by, audited_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (tenant_id, financial_record_id) DO UPDATE
       SET status = EXCLUDED.status, findings = EXCLUDED.findings, pending_items = EXCLUDED.pending_items, notes = EXCLUDED.notes,
           audited_by = EXCLUDED.audited_by, audited_at = now()`,
    [ctx.tenantId, id, b.decisao, JSON.stringify(achados), JSON.stringify(pendencias), b.observacao ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'financial_record', entityId: id, action: 'auditoria_conta', oldStatus: antes, newStatus: b.decisao,
                         reason: b.observacao, diff: { protocolo: c.protocol, erros: erros.map((e) => e.codigo), pendencias: pendencias.map((p) => p.codigo) } });
  return obterConta(db, ctx, id);
}

/** Corrige guia/senha/validade. Senha numa conta realizada sem autorização (ou negada) fatura a conta. */
export async function corrigirGuia(db: Db, ctx: Ctx, id: string, b: z.infer<typeof guiaSchema>) {
  const c = await carregar(db, ctx, id, true);
  if (!['faturado', 'pendente_autorizacao', 'negado'].includes(c.status))
    throw new AppError(409, 'TRANSICAO_INVALIDA', `Status financeiro atual: ${c.status}`);
  const fatura = !!b.senha && c.status !== 'faturado';
  await db.query(
    `UPDATE financial_records SET guide_number = coalesce($2, guide_number), authorization_number = coalesce($3, authorization_number),
            authorization_valid_until = coalesce($4::date, authorization_valid_until),
            status = CASE WHEN $5 THEN 'faturado'::financial_status ELSE status END,
            billed_at = CASE WHEN $5 THEN now() ELSE billed_at END,
            warnings = CASE WHEN $5 THEN coalesce((SELECT jsonb_agg(w) FROM jsonb_array_elements(warnings) w
                                                    WHERE w::text NOT ILIKE '%sem autorização%'), '[]'::jsonb) ELSE warnings END
      WHERE id = $1`, [id, b.guia ?? null, b.senha ?? null, b.validade ?? null, fatura]);
  await audit(db, ctx, { entity: 'financial_record', entityId: id, action: 'correcao_guia', oldStatus: c.status, newStatus: fatura ? 'faturado' : c.status,
                         reason: b.motivo, diff: { protocolo: c.protocol, guia: b.guia, senha: b.senha ? 'informada' : undefined, validade: b.validade } });
  return obterConta(db, ctx, id);
}
