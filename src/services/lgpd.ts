/**
 * LGPD: pedidos do titular e consentimentos (ADR-086).
 *  - Pedido do titular (art. 18): protocolo LGPD-AAAA-NNNN, prazo de 15 dias corridos (art. 19, II), quem pediu (titular,
 *    responsável legal ou procurador) e a conferência de identidade. Responder é do administrador (encarregado): atendido
 *    exige identidade conferida; negado exige o fundamento (ex.: guarda do prontuário por 20 anos, Lei 13.787/2018).
 *  - Eliminação e anonimização não apagam nada: a análise mostra se há prontuário e até quando ele precisa ser guardado.
 *  - Relatório do titular (acesso e portabilidade): cadastro, responsável financeiro, atendimentos, contas, consentimentos,
 *    com quem os dados são compartilhados, pedidos anteriores e o histórico de acesso e alteração. Gerar fica na auditoria.
 *  - Consentimento por finalidade não essencial; vale o último registro. Sem consentimento para WhatsApp não essencial
 *    (oposição), a cobrança não manda lembrete.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const somaDias = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
export const PRAZO_DIAS = 15;
export const GUARDA_PRONTUARIO_ANOS = 20;

export const TIPOS = {
  confirmacao: 'Confirmação de tratamento', acesso: 'Acesso aos dados', correcao: 'Correção', anonimizacao: 'Anonimização ou bloqueio',
  eliminacao: 'Eliminação', portabilidade: 'Portabilidade', compartilhamento: 'Com quem compartilhamos', revogacao: 'Revogação de consentimento',
  oposicao: 'Oposição a um tratamento', informacao: 'Outras informações',
} as const;
export const FINALIDADES = {
  whatsapp_nao_essencial: 'Mensagens não essenciais pelo WhatsApp (cobrança, avisos)', pesquisa_satisfacao: 'Pesquisa de satisfação',
  pesquisa_clinica: 'Pesquisa clínica', uso_imagem: 'Uso de imagem', campanhas: 'Campanhas e divulgação',
} as const;
const canal = z.enum(['presencial', 'email', 'telefone', 'whatsapp', 'carta', 'site']);

export const pedidoSchema = z.object({
  prontuario: z.string().trim().min(1),
  tipo: z.enum(Object.keys(TIPOS) as [keyof typeof TIPOS]),
  canal,
  solicitante: z.object({ nome: z.string().trim().min(3).max(100), vinculo: z.enum(['titular', 'responsavel_legal', 'procurador']) }),
  identidade_conferida: z.boolean().default(false),
  identidade_obs: z.string().trim().max(200).optional(),
  detalhes: z.string().trim().max(2000).optional(),
  recebido_em: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export const listaPedidosSchema = z.object({ situacao: z.enum(['abertos', 'atrasados', 'respondidos', 'todos']).default('abertos') });
export const respostaSchema = z.object({
  situacao: z.enum(['atendido', 'negado']),
  resposta: z.string().trim().min(10).max(4000),
  fundamento: z.string().trim().min(5).max(300).optional(),
  identidade_conferida: z.boolean().optional(),
  identidade_obs: z.string().trim().max(200).optional(),
}).refine((b) => b.situacao !== 'negado' || !!b.fundamento, { message: 'Negar exige o fundamento legal', path: ['fundamento'] });
export const consentimentoSchema = z.object({
  finalidade: z.enum(Object.keys(FINALIDADES) as [keyof typeof FINALIDADES]),
  concedido: z.boolean(),
  canal: z.enum(['presencial', 'email', 'telefone', 'whatsapp', 'carta', 'site', 'termo_assinado']),
  observacao: z.string().trim().max(300).optional(),
  pedido_id: z.string().uuid().optional(),
});

async function paciente(db: Db, prontuario: string) {
  const { rows: [p] } = await db.query(`SELECT id, name, medical_record FROM patients WHERE medical_record = $1`, [prontuario]);
  if (!p) throw notFound('Paciente');
  return p;
}

/** Pacientes que recusaram (ou revogaram) a finalidade: vale o último registro. */
export async function semConsentimento(db: Db, ids: string[], finalidade: keyof typeof FINALIDADES) {
  if (!ids.length) return new Set<string>();
  const { rows } = await db.query(
    `SELECT DISTINCT ON (patient_id) patient_id, granted FROM patient_consents WHERE patient_id = ANY($1::uuid[]) AND purpose = $2
      ORDER BY patient_id, recorded_at DESC`, [ids, finalidade]);
  return new Set(rows.filter((r: any) => !r.granted).map((r: any) => r.patient_id as string));
}

/** Prontuário: o último registro clínico (atendimento realizado ou evolução assinada) define a guarda mínima de 20 anos. */
async function guarda(db: Db, ctx: Ctx, pacienteId: string) {
  const { rows: [g] } = await db.query(
    `SELECT count(*)::int AS n, to_char(max(d), 'YYYY-MM-DD') AS ultimo FROM (
       SELECT (start_at AT TIME ZONE $2)::date AS d FROM appointments WHERE patient_id = $1 AND status IN ('realizado', 'em_atendimento')
       UNION ALL SELECT (signed_at AT TIME ZONE $2)::date FROM clinical_notes WHERE patient_id = $1) x`, [pacienteId, ctx.timezone]);
  const ate = g.ultimo ? `${Number(g.ultimo.slice(0, 4)) + GUARDA_PRONTUARIO_ANOS}${g.ultimo.slice(4)}` : null;
  return { tem_prontuario: g.n > 0, registros_clinicos: g.n, ultimo_registro: g.ultimo, guarda_ate: ate,
           pode_eliminar: g.n === 0,
           orientacao: g.n ? `Há prontuário: a guarda é obrigatória por ${GUARDA_PRONTUARIO_ANOS} anos desde o último registro (Lei 13.787/2018, art. 6º), até ${(ate ?? '').split('-').reverse().join('/')}. Cabe bloquear usos não essenciais (consentimentos) e corrigir dados; a eliminação deve ser negada com esse fundamento.`
             : 'Sem prontuário: os dados cadastrais podem ser eliminados ou anonimizados, salvo outra obrigação legal (ex.: fiscal).' };
}

const visaoPedido = (r: any, hoje: string) => ({
  id: r.id, protocolo: r.protocol, tipo: r.kind, tipo_nome: TIPOS[r.kind as keyof typeof TIPOS], canal: r.channel,
  paciente: { nome: r.paciente, prontuario: r.medical_record },
  solicitante: { nome: r.requester_name, vinculo: r.requester_role }, identidade_conferida: r.identity_checked, identidade_obs: r.identity_note,
  detalhes: r.details, recebido_em: r.recebido, prazo: r.prazo,
  situacao: r.status === 'aberto' && r.prazo < hoje ? 'atrasado' : r.status, dias_restantes: r.status === 'aberto' ? Math.round((Date.parse(r.prazo) - Date.parse(hoje)) / 864e5) : null,
  resposta: r.response, fundamento: r.legal_basis, respondido_por: r.answered_by, respondido_em: r.answered_at, registrado_por: r.created_by,
});
const PEDIDO_SQL = `SELECT r.*, p.name AS paciente, p.medical_record, to_char(r.received_on, 'YYYY-MM-DD') AS recebido, to_char(r.due_on, 'YYYY-MM-DD') AS prazo
                      FROM privacy_requests r JOIN patients p ON p.id = r.patient_id`;

export async function registrarPedido(db: Db, ctx: Ctx, b: z.infer<typeof pedidoSchema>) {
  const p = await paciente(db, b.prontuario);
  const hoje = hojeDe(ctx), recebido = b.recebido_em ?? hoje;
  if (recebido > hoje) throw new AppError(422, 'DATA_FUTURA', 'A data de recebimento não pode ser futura');
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('lgpd:protocolo:' || $1))`, [ctx.tenantId]);
  const ano = recebido.slice(0, 4);
  const { rows: [n] } = await db.query(`SELECT count(*)::int + 1 AS n FROM privacy_requests WHERE protocol LIKE $1`, [`LGPD-${ano}-%`]);
  const protocolo = `LGPD-${ano}-${String(n.n).padStart(4, '0')}`;
  const { rows: [r] } = await db.query(
    `INSERT INTO privacy_requests (tenant_id, protocol, patient_id, kind, channel, requester_name, requester_role, identity_checked, identity_note,
                                   details, received_on, due_on, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [ctx.tenantId, protocolo, p.id, b.tipo, b.canal, b.solicitante.nome, b.solicitante.vinculo, b.identidade_conferida, b.identidade_obs || null,
     b.detalhes || null, recebido, somaDias(recebido, PRAZO_DIAS), ator(ctx)]);
  await audit(db, ctx, { entity: 'privacy_request', entityId: r.id, action: 'inclusao', diff: { protocolo, tipo: b.tipo, vinculo: b.solicitante.vinculo } });
  return verPedido(db, ctx, r.id);
}

export async function verPedido(db: Db, ctx: Ctx, id: string) {
  const { rows: [r] } = await db.query(`${PEDIDO_SQL} WHERE r.id = $1`, [id]);
  if (!r) throw notFound('Pedido LGPD');
  const v = visaoPedido(r, hojeDe(ctx));
  return ['eliminacao', 'anonimizacao'].includes(r.kind) ? { ...v, analise: await guarda(db, ctx, r.patient_id) } : v;
}

export async function listarPedidos(db: Db, ctx: Ctx, q: z.infer<typeof listaPedidosSchema>) {
  const hoje = hojeDe(ctx);
  const cond = { abertos: `r.status = 'aberto' AND $1::date IS NOT NULL`, atrasados: `r.status = 'aberto' AND r.due_on < $1`,
                 respondidos: `r.status <> 'aberto' AND $1::date IS NOT NULL`, todos: '$1::date IS NOT NULL' }[q.situacao];
  const { rows } = await db.query(`${PEDIDO_SQL} WHERE ${cond} ORDER BY r.status = 'aberto' DESC, r.due_on, r.created_at DESC LIMIT 500`, [hoje]);
  const { rows: [s] } = await db.query(
    `SELECT count(*) FILTER (WHERE status = 'aberto')::int AS abertos, count(*) FILTER (WHERE status = 'aberto' AND due_on < $1)::int AS atrasados,
            count(*) FILTER (WHERE status = 'aberto' AND due_on BETWEEN $1 AND $1::date + 3)::int AS vencem_em_3_dias,
            count(*) FILTER (WHERE status <> 'aberto' AND answered_at >= date_trunc('year', $1::date))::int AS respondidos_no_ano,
            count(*) FILTER (WHERE status <> 'aberto' AND answered_at >= date_trunc('year', $1::date) AND (answered_at AT TIME ZONE $2)::date > due_on)::int AS respondidos_fora_do_prazo
       FROM privacy_requests`, [hoje, ctx.timezone]);
  return { resumo: s, pedidos: rows.map((r: any) => visaoPedido(r, hoje)) };
}

export async function responderPedido(db: Db, ctx: Ctx, id: string, b: z.infer<typeof respostaSchema>) {
  const { rows: [r] } = await db.query(`SELECT * FROM privacy_requests WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Pedido LGPD');
  if (r.status !== 'aberto') throw new AppError(409, 'PEDIDO_JA_RESPONDIDO', 'O pedido já foi respondido');
  const identidade = b.identidade_conferida ?? r.identity_checked;
  if (b.situacao === 'atendido' && !identidade)
    throw new AppError(422, 'IDENTIDADE_NAO_CONFERIDA', 'Confira a identidade de quem pediu (documento com foto; procuração ou guarda para terceiros) antes de atender');
  await db.query(
    `UPDATE privacy_requests SET status = $2, response = $3, legal_basis = $4, identity_checked = $5, identity_note = coalesce($6, identity_note),
            answered_by = $7, answered_at = now() WHERE id = $1`,
    [id, b.situacao, b.resposta, b.fundamento ?? null, identidade, b.identidade_obs || null, ator(ctx)]);
  await audit(db, ctx, { entity: 'privacy_request', entityId: id, action: 'resposta', oldStatus: 'aberto', newStatus: b.situacao, reason: b.fundamento });
  return verPedido(db, ctx, id);
}

// ---------------------------------------------------------------- consentimentos

export async function consentimentos(db: Db, prontuario: string) {
  const p = await paciente(db, prontuario);
  const { rows } = await db.query(
    `SELECT c.purpose, c.granted, c.channel, c.note, c.recorded_by, c.recorded_at, r.protocol FROM patient_consents c LEFT JOIN privacy_requests r ON r.id = c.request_id
      WHERE c.patient_id = $1 ORDER BY c.recorded_at DESC LIMIT 200`, [p.id]);
  const atual = Object.fromEntries(Object.keys(FINALIDADES).map((k) => {
    const u = rows.find((r: any) => r.purpose === k);
    return [k, u ? { concedido: u.granted, em: u.recorded_at, canal: u.channel } : null];
  }));
  return {
    paciente: { nome: p.name, prontuario: p.medical_record }, atual,
    historico: rows.map((r: any) => ({ finalidade: r.purpose, concedido: r.granted, canal: r.channel, observacao: r.note, pedido: r.protocol, por: r.recorded_by, em: r.recorded_at })),
  };
}

export async function registrarConsentimento(db: Db, ctx: Ctx, prontuario: string, b: z.infer<typeof consentimentoSchema>) {
  const p = await paciente(db, prontuario);
  if (b.pedido_id && !(await db.query(`SELECT 1 FROM privacy_requests WHERE id = $1 AND patient_id = $2`, [b.pedido_id, p.id])).rowCount) throw notFound('Pedido LGPD do paciente');
  await db.query(
    `INSERT INTO patient_consents (tenant_id, patient_id, purpose, granted, channel, note, request_id, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [ctx.tenantId, p.id, b.finalidade, b.concedido, b.canal, b.observacao || null, b.pedido_id ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'patient', entityId: p.id, action: b.concedido ? 'consentimento' : 'consentimento_revogado', diff: { finalidade: b.finalidade, canal: b.canal } });
  return consentimentos(db, prontuario);
}

// ---------------------------------------------------------------- relatório do titular (acesso e portabilidade)

export async function relatorioTitular(db: Db, ctx: Ctx, prontuario: string) {
  const p0 = await paciente(db, prontuario);
  const { rows: [p] } = await db.query(
    `SELECT p.name, p.cpf, to_char(p.birth_date, 'YYYY-MM-DD') AS nascimento, p.phone_whatsapp, p.email, p.medical_record, p.cns, p.card_number,
            to_char(p.card_valid_until, 'YYYY-MM-DD') AS validade, p.created_at, i.name AS convenio, pl.name AS plano
       FROM patients p LEFT JOIN insurers i ON i.id = p.insurer_id LEFT JOIN insurance_plans pl ON pl.id = p.plan_id WHERE p.id = $1`, [p0.id]);
  const { rows: [resp] } = await db.query(`SELECT name, private.pii_dec(cpf_enc) AS cpf, relationship FROM patient_payers WHERE patient_id = $1`, [p0.id]);
  const { rows: at } = await db.query(
    `SELECT a.protocol, to_char(a.start_at AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI') AS inicio, a.type::text AS tipo, a.status::text AS situacao, pr.name AS procedimento,
            pf.name AS profissional, f.status::text AS financeiro, f.amount_expected::float AS valor, ins.name AS convenio
       FROM appointments a JOIN procedures pr ON pr.id = a.procedure_id LEFT JOIN professionals pf ON pf.id = a.professional_id
       LEFT JOIN financial_records f ON f.appointment_id = a.id LEFT JOIN insurers ins ON ins.id = f.insurer_id
      WHERE a.patient_id = $1 ORDER BY a.start_at DESC LIMIT 1000`, [p0.id, ctx.timezone]);
  const cs = await consentimentos(db, prontuario);
  const { rows: pedidos } = await db.query(`${PEDIDO_SQL} WHERE r.patient_id = $1 ORDER BY r.created_at DESC`, [p0.id]);
  const { rows: log } = await db.query(
    `SELECT action, actor_name, created_at, reason FROM audit_logs WHERE entity = 'patient' AND entity_id = $1 ORDER BY created_at DESC LIMIT 300`, [p0.id]);
  const convenios = [...new Set(at.map((a: any) => a.convenio).filter(Boolean))];
  const compartilhamento = [
    ...convenios.map((c) => ({ com: c, finalidade: 'Autorização e faturamento dos atendimentos pelo convênio (guias TISS)', base_legal: 'Execução de contrato e tutela da saúde (art. 11, II, "f")' })),
    ...(p.phone_whatsapp ? [{ com: 'LigaZap (operador de WhatsApp)', finalidade: 'Agendamento, confirmação, lembretes e avisos ao paciente', base_legal: 'Execução de contrato e tutela da saúde' }] : []),
    ...(at.some((a: any) => a.financeiro === 'particular_pago') ? [{ com: 'Receita Federal (DMED)', finalidade: 'Declaração dos pagamentos de serviços de saúde', base_legal: 'Obrigação legal (art. 7º, II)' }] : []),
  ];
  await audit(db, ctx, { entity: 'patient', entityId: p0.id, action: 'relatorio_titular', diff: { atendimentos: at.length } });
  return {
    gerado_em: new Date().toISOString(), controlador: (await db.query(`SELECT name, cnpj FROM tenants WHERE id = $1`, [ctx.tenantId])).rows[0],
    titular: { nome: p.name, cpf: p.cpf, nascimento: p.nascimento, whatsapp: p.phone_whatsapp, email: p.email, prontuario: p.medical_record, cns: p.cns,
               convenio: p.convenio, plano: p.plano, carteirinha: p.card_number, validade_carteirinha: p.validade, cadastrado_em: p.created_at },
    responsavel_financeiro: resp ? { nome: resp.name, cpf: resp.cpf, parentesco: resp.relationship } : null,
    atendimentos: at.map((a: any) => ({ protocolo: a.protocol, inicio: a.inicio, tipo: a.tipo, situacao: a.situacao, procedimento: a.procedimento, profissional: a.profissional,
                                        convenio: a.convenio ?? (a.financeiro?.startsWith('particular') ? 'particular' : null), valor: a.valor })),
    consentimentos: cs.atual, compartilhamento,
    guarda: await guarda(db, ctx, p0.id),
    pedidos_lgpd: pedidos.map((r: any) => ({ protocolo: r.protocol, tipo: TIPOS[r.kind as keyof typeof TIPOS], recebido_em: r.recebido, situacao: r.status })),
    historico_de_acesso_e_alteracao: log.map((l: any) => ({ acao: l.action, por: l.actor_name, em: l.created_at, motivo: l.reason })),
    observacao: 'O conteúdo clínico do prontuário (evoluções, exames, laudos) é entregue em cópia pelo SAME, mediante pedido de acesso ao prontuário.',
  };
}
