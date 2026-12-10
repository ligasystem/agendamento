import type { Db } from '../db.js';
import type { Procedure } from './catalog.js';

export type FinancialStatus = 'pendente_autorizacao' | 'autorizado' | 'negado' | 'isento_coberto'
  | 'particular_pendente' | 'particular_pago' | 'faturado' | 'cancelado';

export interface Coverage {
  tipo_pagamento: 'convenio' | 'particular';
  convenio: { id: string; nome: string } | null;
  plano: { id: string; nome: string } | null;
  coberto: boolean;
  exige_autorizacao: boolean;
  prazo_autorizacao_dias: number;
  coparticipacao: number;
  valor_previsto: number;
  status_financeiro_inicial: FinancialStatus | null;
  avisos: string[];
  bloqueios: { codigo: string; mensagem: string }[];
}

interface PatientFin { insurer_id: string | null; plan_id: string | null; card_valid_until: string | null }

/**
 * Regra de cobertura: convênio/plano × procedimento → status financeiro inicial do agendamento.
 * Regra específica do plano tem precedência sobre a regra genérica do convênio (plan_id NULL).
 */
export async function evaluateCoverage(db: Db, args: {
  procedure: Procedure; insurerId?: string | null; planId?: string | null;
  patient?: PatientFin | null; startAt?: Date | null; acceptParticular?: boolean;
  /** Memória da transação (vários agendamentos seguidos): convênio, plano e regra não mudam entre eles. */
  memo?: Map<string, Promise<unknown>>;
}): Promise<Coverage> {
  const umaVez = <T>(k: string, f: () => Promise<T>): Promise<T> => {
    if (!args.memo) return f();
    if (!args.memo.has(k)) args.memo.set(k, f());
    return args.memo.get(k) as Promise<T>;
  };
  const { procedure: p, patient, startAt } = args;
  const insurerId = args.insurerId ?? patient?.insurer_id ?? null;
  const planId = args.planId ?? (args.insurerId ? null : patient?.plan_id) ?? null;

  const particular = (avisos: string[] = []): Coverage => ({
    tipo_pagamento: 'particular', convenio: null, plano: null, coberto: true, exige_autorizacao: false,
    prazo_autorizacao_dias: 0, coparticipacao: 0, valor_previsto: Number(p.price_particular),
    status_financeiro_inicial: 'particular_pendente', avisos, bloqueios: [],
  });

  if (!insurerId) return particular();
  const ins: any = await umaVez(`convenio:${insurerId}`, async () => (await db.query(`SELECT id, name, kind FROM insurers WHERE id = $1 AND active`, [insurerId])).rows[0]);
  if (!ins) return { ...particular(), bloqueios: [{ codigo: 'CONVENIO_INVALIDO', mensagem: 'Convênio não encontrado ou inativo' }] };
  if (ins.kind === 'particular') return particular();

  const plan: any = planId ? await umaVez(`plano:${planId}`, async () => (await db.query(`SELECT id, name FROM insurance_plans WHERE id = $1`, [planId])).rows[0]) : null;
  const rule: any = await umaVez(`regra:${insurerId}:${p.id}:${planId}`, async () => (await db.query(
    `SELECT r.*, EXISTS (SELECT 1 FROM coverage_price_history h WHERE h.insurer_id = r.insurer_id AND h.plan_id IS NOT DISTINCT FROM r.plan_id
                                                                AND h.procedure_id = r.procedure_id) AS tem_historico
       FROM coverage_rules r WHERE r.insurer_id = $1 AND r.procedure_id = $2 AND (r.plan_id = $3 OR r.plan_id IS NULL)
     ORDER BY r.plan_id NULLS LAST LIMIT 1`, [insurerId, p.id, planId])).rows[0]);
  // reajuste com vigência (ADR-076): o preço vigente na data do atendimento (fuso do hospital); sem data, hoje
  const quando = startAt ?? new Date();
  const vigente: any = rule?.covered && rule.tem_historico ? await umaVez(`preco:${rule.id}:${quando.toISOString().slice(0, 13)}`, async () => (await db.query(
    `SELECT h.price FROM coverage_price_history h
      WHERE h.insurer_id = $1 AND h.plan_id IS NOT DISTINCT FROM $2 AND h.procedure_id = $3
        AND h.valid_from <= ($4::timestamptz AT TIME ZONE (SELECT timezone FROM tenants WHERE id = current_tenant()))::date
      ORDER BY h.valid_from DESC LIMIT 1`, [rule.insurer_id, rule.plan_id, rule.procedure_id, quando.toISOString()])).rows[0]) : null;

  const base: Coverage = {
    tipo_pagamento: 'convenio', convenio: { id: ins.id, nome: ins.name },
    plano: plan ? { id: plan.id, nome: plan.name } : null,
    coberto: !!rule?.covered, exige_autorizacao: !!rule?.requires_authorization,
    prazo_autorizacao_dias: rule?.auth_lead_days ?? 0, coparticipacao: Number(rule?.copay_amount ?? 0),
    valor_previsto: Number(vigente?.price ?? rule?.negotiated_price ?? p.price_particular),
    status_financeiro_inicial: null, avisos: [], bloqueios: [],
  };

  if (!rule?.covered) {
    const msg = `${p.name} não tem cobertura em ${ins.name}${plan ? ` (${plan.name})` : ''}.`;
    if (args.acceptParticular) return particular([`${msg} Agendado como PARTICULAR (R$ ${Number(p.price_particular).toFixed(2)}).`]);
    base.bloqueios.push({ codigo: 'NAO_COBERTO', mensagem: `${msg} Pode ser agendado como particular (aceita_particular=true).` });
    return base;
  }

  // Carteirinha vencida na data do atendimento
  if (patient?.card_valid_until && startAt && new Date(patient.card_valid_until + 'T23:59:59') < startAt
      && patient.insurer_id === insurerId)
    base.bloqueios.push({ codigo: 'CARTEIRINHA_VENCIDA',
      mensagem: `Carteirinha do convênio vencida em ${patient.card_valid_until.split('-').reverse().join('/')}. Solicite a carteirinha atualizada.` });

  if (rule.requires_authorization) {
    base.status_financeiro_inicial = 'pendente_autorizacao';
    base.avisos.push(`Exige guia/autorização prévia da operadora (prazo usual: ${rule.auth_lead_days} dia(s)).`);
    if (startAt && (startAt.getTime() - Date.now()) / 86_400_000 < rule.auth_lead_days)
      base.avisos.push('Atenção: antecedência menor que o prazo de autorização da operadora — risco de reagendamento.');
  } else {
    base.status_financeiro_inicial = 'isento_coberto';
  }
  if (base.coparticipacao > 0) base.avisos.push(`Coparticipação estimada: R$ ${base.coparticipacao.toFixed(2)}.`);
  return base;
}

/** Pendência financeira: atendimento particular já realizado e não quitado. */
export async function financialPendency(db: Db, patientId: string) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n, coalesce(sum(f.amount_expected),0) AS total
       FROM financial_records f JOIN appointments a ON a.id = f.appointment_id
      WHERE f.patient_id = $1 AND f.status = 'particular_pendente' AND a.status = 'realizado'`, [patientId]);
  return { quantidade: rows[0].n as number, total: Number(rows[0].total) };
}
