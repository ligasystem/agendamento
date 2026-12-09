/**
 * Conforto e Dietas: cardápio, mapa de dietas por refeição, jejum, acompanhantes e pedidos de conforto (ADR-053).
 *  - cardápio por dia, refeição (desjejum, colação, almoço, lanche, jantar, ceia) e consistência; editável com auditoria;
 *  - internado = leito ocupado agora (Gestão de Leitos); a dieta vem da prescrição ativa da Nutrição (ADR-033):
 *    oral gera bandeja com a consistência, as restrições, o suplemento e as alergias alimentares do prontuário;
 *    enteral não gera bandeja (lista à parte); sem prescrição fica como pendência da Nutrição;
 *  - mapa de hoje ou de amanhã, regerável: atualiza as bandejas previstas, cancela as de quem saiu ou mudou para
 *    enteral, e nunca mexe nas entregues;
 *  - jejum cobre as refeições cujo horário cai entre o início e o fim (ou até ser liberado): a bandeja fica suspensa;
 *    ao liberar, as refeições futuras voltam a prevista;
 *  - acompanhante: desjejum, almoço e jantar, só com acompanhante presente na portaria (Visitas) e direito legal
 *    (paciente com 60 anos ou mais, ou menor de 18) ou autorização do admin para a internação;
 *  - entrega só no dia, com o paciente ainda internado e fora de jejum; aceitação (total, parcial, recusou com motivo)
 *    só na bandeja do paciente; duas recusas nas três últimas refeições avisam a Nutrição;
 *  - pedidos de conforto do internado com prazo de 30 minutos; um aberto por item;
 *  - painel: refeições do dia, aceitação em 7 dias, baixa aceitação, jejuns (prolongado acima de 12 h), internados sem
 *    prescrição, cardápio faltando e pedidos atrasados.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ms = (d: any) => new Date(d).getTime();
const ymd = (d: any) => (d == null ? null : String(d).slice(0, 10));
const somaDias = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const idadeEm = (nasc: string | null, hoje: string) => {
  if (!nasc) return null;
  const [a, m, d] = nasc.split('-').map(Number); const [ha, hm, hd] = hoje.split('-').map(Number);
  return ha - a - (hm < m || (hm === m && hd < d) ? 1 : 0);
};

export const REFEICOES = ['desjejum', 'colacao', 'almoco', 'lanche', 'jantar', 'ceia'] as const;
export const HORARIO: Record<string, string> = { desjejum: '07:00', colacao: '09:30', almoco: '12:00', lanche: '15:00', jantar: '18:00', ceia: '21:00' };
export const REFEICOES_ACOMPANHANTE = ['desjejum', 'almoco', 'jantar'];
export const CONSISTENCIAS = ['geral', 'branda', 'pastosa', 'liquida_pastosa', 'liquida'] as const;
export const ITENS_CONFORTO = ['cobertor', 'travesseiro', 'kit_higiene', 'toalha', 'roupa_de_cama', 'climatizacao', 'controle_tv', 'poltrona_acompanhante', 'outro'] as const;
export const PRAZO_CONFORTO_MIN = 30;
export const JEJUM_PROLONGADO_H = 12;

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD');
const texto = (min: number, max: number) => z.string().trim().min(min).max(max);
const instante = z.string().datetime({ offset: true });

export const cardapioSchema = z.object({
  data: dia, refeicao: z.enum(REFEICOES), consistencia: z.enum(CONSISTENCIAS),
  preparacoes: texto(3, 1000), kcal: z.number().int().min(50).max(3000).optional(),
});
export const mapaSchema = z.object({ data: dia, refeicao: z.enum(REFEICOES) });
export const jejumSchema = z.object({
  paciente_id: z.string().uuid(), inicio: instante, fim: instante.optional(),
  motivo: z.enum(['exame', 'cirurgia', 'procedimento', 'clinico']), observacao: texto(3, 500).optional(),
}).refine((b) => !b.fim || Date.parse(b.fim) > Date.parse(b.inicio), { message: 'O fim do jejum deve ser depois do início', path: ['fim'] });
export const aceitacaoSchema = z.object({ aceitacao: z.enum(['total', 'parcial', 'recusou']), observacao: texto(3, 500).optional() })
  .refine((b) => b.aceitacao !== 'recusou' || !!b.observacao, { message: 'Recusa: informe o motivo', path: ['observacao'] });
export const autorizacaoSchema = z.object({ paciente_id: z.string().uuid(), motivo: texto(5, 300) });
export const pedidoSchema = z.object({ paciente_id: z.string().uuid(), item: z.enum(ITENS_CONFORTO), detalhe: texto(3, 300).optional() })
  .refine((b) => b.item !== 'outro' || !!b.detalhe, { message: 'Item "outro": descreva o pedido', path: ['detalhe'] });
export const fecharPedidoSchema = z.object({ situacao: z.enum(['atendido', 'cancelado']), observacao: texto(3, 300).optional() })
  .refine((b) => b.situacao !== 'cancelado' || !!b.observacao, { message: 'Cancelamento: informe o motivo', path: ['observacao'] });

// ------------------------------------------------------------------ internados
/** Internados agora: leito ocupado (Gestão de Leitos), com a prescrição dietética ativa e as alergias alimentares. */
async function internados(db: Db, patientId?: string) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (a.patient_id) a.patient_id, a.id AS appointment_id, b.code AS leito, p.name, p.medical_record, p.birth_date::text AS birth_date,
            d.id AS prescription_id, d.route, d.consistency, d.restrictions, d.supplement, d.supplement_ml, d.supplement_times, d.formula, d.volume_ml_day,
            COALESCE((SELECT array_agg(al.substance ORDER BY al.substance) FROM patient_allergies al
                       WHERE al.patient_id = a.patient_id AND al.status = 'ativa' AND al.category = 'alimento'), '{}') AS alergias
       FROM bed_reservations br JOIN appointments a ON a.id = br.appointment_id JOIN beds b ON b.id = br.bed_id JOIN patients p ON p.id = a.patient_id
       LEFT JOIN diet_prescriptions d ON d.patient_id = a.patient_id AND d.status = 'ativa'
      WHERE br.status = 'ocupado' AND br.period @> now() AND ($1::uuid IS NULL OR a.patient_id = $1)
      ORDER BY a.patient_id, lower(br.period) DESC`, [patientId ?? null]);
  return rows.sort((x: any, y: any) => x.leito.localeCompare(y.leito, 'pt-BR', { numeric: true }));
}
async function internado(db: Db, patientId: string) {
  const [i] = await internados(db, patientId);
  if (!i) throw new AppError(422, 'SEM_INTERNACAO', 'O paciente não está internado (sem leito ocupado agora)');
  return i;
}
const suplementoDe = (i: any) => (i.supplement ? `${i.supplement} ${i.supplement_ml} mL ${i.supplement_times}x/dia` : null);

async function direitoAcompanhante(db: Db, ctx: Ctx, i: any) {
  const idade = idadeEm(i.birth_date, hojeDe(ctx));
  if (idade != null && idade >= 60) return 'idoso';
  if (idade != null && idade < 18) return 'menor';
  const { rows: [a] } = await db.query(`SELECT 1 FROM comfort_companion_auth WHERE appointment_id = $1 AND revoked_at IS NULL`, [i.appointment_id]);
  return a ? 'autorizado' : null;
}
async function acompanhantePresente(db: Db, patientId: string) {
  const { rows: [v] } = await db.query(`SELECT visitor_name FROM visits WHERE patient_id = $1 AND kind = 'acompanhante' AND left_at IS NULL LIMIT 1`, [patientId]);
  return v?.visitor_name ?? null;
}
const momento = async (db: Db, ctx: Ctx, data: string, refeicao: string) =>
  (await db.query(`SELECT (($1::date + $2::time) AT TIME ZONE $3) AS t`, [data, HORARIO[refeicao], ctx.timezone])).rows[0].t as Date;
async function jejumEm(db: Db, patientId: string, t: Date) {
  const { rows: [f] } = await db.query(
    `SELECT id FROM diet_fasts WHERE patient_id = $1 AND starts_at <= $2 AND (ends_at IS NULL OR ends_at > $2) AND (lifted_at IS NULL OR lifted_at > $2) LIMIT 1`,
    [patientId, t]);
  return f?.id ?? null;
}

// ------------------------------------------------------------------ cardápio
export async function salvarCardapio(db: Db, ctx: Ctx, b: z.infer<typeof cardapioSchema>) {
  const hoje = hojeDe(ctx);
  if (b.data < hoje) throw new AppError(422, 'DATA_PASSADA', 'Não se altera o cardápio de um dia que já passou');
  if (b.data > somaDias(hoje, 30)) throw new AppError(422, 'DATA_DISTANTE', 'O cardápio é publicado até 30 dias à frente');
  const { rows: [antes] } = await db.query(`SELECT * FROM diet_menus WHERE menu_date = $1 AND meal = $2 AND consistency = $3`, [b.data, b.refeicao, b.consistencia]);
  const { rows: [m] } = await db.query(
    `INSERT INTO diet_menus (tenant_id, menu_date, meal, consistency, dishes, kcal, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (tenant_id, menu_date, meal, consistency) DO UPDATE SET dishes = EXCLUDED.dishes, kcal = EXCLUDED.kcal, updated_by = EXCLUDED.created_by
     RETURNING *`, [ctx.tenantId, b.data, b.refeicao, b.consistencia, b.preparacoes, b.kcal ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'diet_menu', entityId: m.id, action: antes ? 'cardapio.alterado' : 'cardapio.publicado',
    diff: antes ? { de: antes.dishes, para: b.preparacoes } : { data: b.data, refeicao: b.refeicao, consistencia: b.consistencia } });
  return { id: m.id, data: ymd(m.menu_date), refeicao: m.meal, consistencia: m.consistency, preparacoes: m.dishes, kcal: m.kcal, alterado: !!antes };
}

export async function listarCardapio(db: Db, ctx: Ctx, de?: string) {
  const inicio = de ?? hojeDe(ctx);
  const { rows } = await db.query(
    `SELECT id, menu_date::text AS data, meal, consistency, dishes, kcal FROM diet_menus WHERE menu_date BETWEEN $1 AND $2::date + 6
      ORDER BY menu_date, array_position($3::text[], meal), array_position($4::text[], consistency)`, [inicio, inicio, REFEICOES, CONSISTENCIAS]);
  return { de: inicio, ate: somaDias(inicio, 6), itens: rows.map((m: any) => ({ id: m.id, data: m.data, refeicao: m.meal, consistencia: m.consistency, preparacoes: m.dishes, kcal: m.kcal })) };
}

// ------------------------------------------------------------------ mapa de dietas
function bandejaDto(t: any) {
  return {
    id: t.id, data: ymd(t.service_date), refeicao: t.meal, tipo: t.kind, leito: t.bed_code,
    paciente: { id: t.patient_id, nome: t.name, prontuario: t.medical_record },
    consistencia: t.consistency, restricoes: t.restrictions, alergias: t.food_allergies, suplemento: t.supplement,
    situacao: t.status, motivo: t.status_reason, entregue_em: t.delivered_at, entregue_por: t.delivered_by,
    aceitacao: t.acceptance, aceitacao_obs: t.acceptance_note,
  };
}

export async function gerarMapa(db: Db, ctx: Ctx, b: z.infer<typeof mapaSchema>) {
  const hoje = hojeDe(ctx);
  if (b.data !== hoje && b.data !== somaDias(hoje, 1)) throw new AppError(422, 'FORA_DA_JANELA', 'O mapa de dietas é gerado para hoje ou amanhã');
  const t = await momento(db, ctx, b.data, b.refeicao);
  const lista = await internados(db);
  const acompanha = REFEICOES_ACOMPANHANTE.includes(b.refeicao);
  const res = { criadas: 0, atualizadas: 0, canceladas: 0 };
  const enterais: any[] = [], semPrescricao: any[] = [], semDireito: any[] = [];
  const vistos = new Set<string>();

  const upsert = async (i: any, kind: 'paciente' | 'acompanhante', status: string, motivo: string | null) => {
    const vals = kind === 'paciente'
      ? [i.prescription_id, i.consistency, i.restrictions, i.alergias, suplementoDe(i)]
      : [null, 'geral', [], [], null];
    const { rows: [ex] } = await db.query(`SELECT id, status FROM diet_trays WHERE service_date = $1 AND meal = $2 AND patient_id = $3 AND kind = $4 FOR UPDATE`,
      [b.data, b.refeicao, i.patient_id, kind]);
    vistos.add(`${i.patient_id}:${kind}`);
    if (!ex) {
      await db.query(
        `INSERT INTO diet_trays (tenant_id, service_date, meal, patient_id, appointment_id, kind, bed_code, prescription_id, consistency, restrictions, food_allergies, supplement, status, status_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [ctx.tenantId, b.data, b.refeicao, i.patient_id, i.appointment_id, kind, i.leito, ...vals, status, motivo]);
      res.criadas++;
    } else if (ex.status !== 'entregue') {
      await db.query(
        `UPDATE diet_trays SET appointment_id = $2, bed_code = $3, prescription_id = $4, consistency = $5, restrictions = $6, food_allergies = $7, supplement = $8,
                status = $9, status_reason = $10 WHERE id = $1`, [ex.id, i.appointment_id, i.leito, ...vals, status, motivo]);
      res.atualizadas++;
    }
  };

  for (const i of lista) {
    const ref = { id: i.patient_id, nome: i.name, prontuario: i.medical_record, leito: i.leito };
    if (!i.prescription_id) semPrescricao.push(ref);
    else if (i.route === 'enteral') enterais.push({ ...ref, formula: i.formula, volume_ml_dia: i.volume_ml_day });
    else {
      const f = await jejumEm(db, i.patient_id, t);
      await upsert(i, 'paciente', f ? 'suspensa' : 'prevista', f ? 'jejum' : null);
    }
    if (acompanha && await acompanhantePresente(db, i.patient_id)) {
      const direito = await direitoAcompanhante(db, ctx, i);
      if (direito) await upsert(i, 'acompanhante', 'prevista', null);
      else semDireito.push(ref);
    }
  }
  // quem saiu, mudou para enteral ou perdeu a prescrição oral: as bandejas não entregues são canceladas
  const { rows: restantes } = await db.query(
    `SELECT t.id, t.patient_id, t.kind FROM diet_trays t WHERE t.service_date = $1 AND t.meal = $2 AND t.status IN ('prevista','suspensa')`, [b.data, b.refeicao]);
  for (const r of restantes) {
    if (vistos.has(`${r.patient_id}:${r.kind}`)) continue;
    const aindaInternado = lista.some((i: any) => i.patient_id === r.patient_id);
    const motivo = !aindaInternado ? 'alta' : r.kind === 'paciente' ? 'prescricao_alterada' : 'sem_acompanhante';
    await db.query(`UPDATE diet_trays SET status = 'cancelada', status_reason = $2 WHERE id = $1`, [r.id, motivo]);
    res.canceladas++;
  }
  await audit(db, ctx, { entity: 'diet_tray', entityId: `${b.data}:${b.refeicao}`, action: 'dietas.mapa_gerado', diff: { ...res } });
  return { ...(await obterMapa(db, ctx, b)), ...res, enterais, sem_prescricao: semPrescricao, acompanhante_sem_direito: semDireito };
}

export async function obterMapa(db: Db, ctx: Ctx, b: z.infer<typeof mapaSchema>) {
  const { rows } = await db.query(
    `SELECT t.*, p.name, p.medical_record FROM diet_trays t JOIN patients p ON p.id = t.patient_id
      WHERE t.service_date = $1 AND t.meal = $2 ORDER BY t.bed_code, t.kind DESC`, [b.data, b.refeicao]);
  const bandejas = rows.map(bandejaDto);
  const { rows: menus } = await db.query(`SELECT consistency, dishes FROM diet_menus WHERE menu_date = $1 AND meal = $2`, [b.data, b.refeicao]);
  const cardapio = Object.fromEntries(menus.map((m: any) => [m.consistency, m.dishes]));
  const ativas = bandejas.filter((x) => x.situacao === 'prevista' || x.situacao === 'entregue');
  const porConsistencia: Record<string, number> = {};
  for (const x of ativas) porConsistencia[x.consistencia] = (porConsistencia[x.consistencia] ?? 0) + 1;
  const avisos = Object.keys(porConsistencia).filter((c) => !cardapio[c]).map((c) => `Cardápio de ${b.refeicao} (${c}) não publicado para ${b.data.split('-').reverse().join('/')}`);
  return {
    data: b.data, refeicao: b.refeicao, horario: HORARIO[b.refeicao], cardapio, por_consistencia: porConsistencia, avisos,
    resumo: {
      previstas: bandejas.filter((x) => x.situacao === 'prevista').length, entregues: bandejas.filter((x) => x.situacao === 'entregue').length,
      suspensas: bandejas.filter((x) => x.situacao === 'suspensa').length, canceladas: bandejas.filter((x) => x.situacao === 'cancelada').length,
      acompanhantes: ativas.filter((x) => x.tipo === 'acompanhante').length,
    },
    bandejas,
  };
}

async function bandeja(db: Db, id: string) {
  const { rows: [t] } = await db.query(`SELECT t.*, p.name, p.medical_record FROM diet_trays t JOIN patients p ON p.id = t.patient_id WHERE t.id = $1 FOR UPDATE OF t`, [id]);
  if (!t) throw notFound('Bandeja');
  return t;
}

export async function entregar(db: Db, ctx: Ctx, id: string) {
  const t = await bandeja(db, id);
  if (t.status !== 'prevista') throw new AppError(409, 'BANDEJA_NAO_PREVISTA', `A bandeja está ${t.status}`);
  if (ymd(t.service_date) !== hojeDe(ctx)) throw new AppError(422, 'FORA_DO_DIA', 'A bandeja só é entregue no dia da refeição');
  const [i] = await internados(db, t.patient_id);
  if (!i) throw new AppError(422, 'SEM_INTERNACAO', 'O paciente não está mais internado: gere o mapa de novo');
  if (t.kind === 'paciente') {
    if (i.prescription_id !== t.prescription_id) throw new AppError(409, 'PRESCRICAO_ALTERADA', 'A prescrição dietética mudou depois do mapa: gere o mapa de novo');
    if (await jejumEm(db, t.patient_id, new Date())) throw new AppError(422, 'EM_JEJUM', 'O paciente está em jejum agora');
  }
  const { rows: [u] } = await db.query(`UPDATE diet_trays SET status = 'entregue', status_reason = NULL, delivered_at = now(), delivered_by = $2 WHERE id = $1 RETURNING *`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'diet_tray', entityId: id, action: 'dietas.bandeja_entregue', diff: { refeicao: t.meal, tipo: t.kind } });
  return bandejaDto({ ...u, name: t.name, medical_record: t.medical_record });
}

export async function registrarAceitacao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof aceitacaoSchema>) {
  const t = await bandeja(db, id);
  if (t.kind !== 'paciente') throw new AppError(422, 'BANDEJA_ACOMPANHANTE', 'A aceitação é registrada só na bandeja do paciente');
  if (t.status !== 'entregue') throw new AppError(422, 'BANDEJA_NAO_ENTREGUE', 'Registre a entrega antes da aceitação');
  if (t.acceptance) throw new AppError(409, 'ACEITACAO_REGISTRADA', 'A aceitação desta bandeja já foi registrada');
  const { rows: [u] } = await db.query(
    `UPDATE diet_trays SET acceptance = $2, acceptance_note = $3, acceptance_by = $4, acceptance_at = now() WHERE id = $1 RETURNING *`,
    [id, b.aceitacao, b.observacao ?? null, ator(ctx)]);
  const { rows: ultimas } = await db.query(
    `SELECT acceptance FROM diet_trays WHERE patient_id = $1 AND kind = 'paciente' AND acceptance IS NOT NULL ORDER BY acceptance_at DESC LIMIT 3`, [t.patient_id]);
  const recusas = ultimas.filter((x: any) => x.acceptance === 'recusou').length;
  const avisos = recusas >= 2 ? [`${recusas} recusas nas últimas ${ultimas.length} refeições: comunicar a Nutrição para reavaliar a dieta`] : [];
  await audit(db, ctx, { entity: 'diet_tray', entityId: id, action: 'dietas.aceitacao', diff: { aceitacao: b.aceitacao } });
  return { ...bandejaDto({ ...u, name: t.name, medical_record: t.medical_record }), avisos };
}

// ------------------------------------------------------------------ jejum
function jejumDto(f: any) {
  const fim = f.lifted_at ?? f.ends_at;
  return {
    id: f.id, paciente: { id: f.patient_id, nome: f.name, prontuario: f.medical_record }, inicio: f.starts_at, fim: f.ends_at,
    motivo: f.reason, observacao: f.note, liberado_em: f.lifted_at, liberado_por: f.lifted_by, registrado_por: f.created_by,
    ativo: !f.lifted_at && ms(f.starts_at) <= Date.now() && (!f.ends_at || ms(f.ends_at) > Date.now()),
    horas: Math.round(((fim ? Math.min(ms(fim), Date.now()) : Date.now()) - ms(f.starts_at)) / 36e5 * 10) / 10,
  };
}

/** Bandejas de hoje e amanhã ainda não entregues, ajustadas ao jejum (suspensa ↔ prevista), sem tocar nas canceladas. */
async function reaplicarJejum(db: Db, ctx: Ctx, patientId: string) {
  const hoje = hojeDe(ctx);
  const { rows } = await db.query(
    `SELECT id, service_date::text AS d, meal, status, status_reason FROM diet_trays
      WHERE patient_id = $1 AND kind = 'paciente' AND service_date BETWEEN $2::date AND $2::date + 1 AND status IN ('prevista','suspensa')`, [patientId, hoje]);
  let suspensas = 0, liberadas = 0;
  for (const r of rows) {
    const t = await momento(db, ctx, r.d, r.meal);
    if (t.getTime() < Date.now()) continue;
    const f = await jejumEm(db, patientId, t);
    if (f && r.status === 'prevista') { await db.query(`UPDATE diet_trays SET status = 'suspensa', status_reason = 'jejum' WHERE id = $1`, [r.id]); suspensas++; }
    if (!f && r.status === 'suspensa' && r.status_reason === 'jejum') { await db.query(`UPDATE diet_trays SET status = 'prevista', status_reason = NULL WHERE id = $1`, [r.id]); liberadas++; }
  }
  return { suspensas, liberadas };
}

export async function registrarJejum(db: Db, ctx: Ctx, b: z.infer<typeof jejumSchema>) {
  const i = await internado(db, b.paciente_id);
  if (Date.parse(b.inicio) < Date.now() - 6 * 36e5) throw new AppError(422, 'INICIO_ANTIGO', 'O início do jejum não pode ser mais de 6 horas atrás');
  const { rows: [sob] } = await db.query(
    `SELECT id FROM diet_fasts WHERE patient_id = $1 AND lifted_at IS NULL
        AND tstzrange(starts_at, ends_at) && tstzrange($2::timestamptz, $3::timestamptz)`, [b.paciente_id, b.inicio, b.fim ?? null]);
  if (sob) throw new AppError(409, 'JEJUM_SOBREPOSTO', 'Já há um jejum registrado nesse período');
  const { rows: [f] } = await db.query(
    `INSERT INTO diet_fasts (tenant_id, patient_id, appointment_id, starts_at, ends_at, reason, note, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [ctx.tenantId, b.paciente_id, i.appointment_id, b.inicio, b.fim ?? null, b.motivo, b.observacao ?? null, ator(ctx)]);
  const efeito = await reaplicarJejum(db, ctx, b.paciente_id);
  const avisos: string[] = [];
  if (b.fim && (Date.parse(b.fim) - Date.parse(b.inicio)) / 36e5 > JEJUM_PROLONGADO_H) avisos.push(`Jejum previsto acima de ${JEJUM_PROLONGADO_H} h: avaliar hidratação venosa com a equipe`);
  if (!b.fim) avisos.push('Jejum sem horário de término: libere a dieta assim que o exame ou o procedimento terminar');
  await audit(db, ctx, { entity: 'diet_fast', entityId: f.id, action: 'dietas.jejum', diff: { motivo: b.motivo, inicio: b.inicio, fim: b.fim ?? null } });
  return { ...jejumDto({ ...f, name: i.name, medical_record: i.medical_record }), bandejas_suspensas: efeito.suspensas, avisos };
}

export async function liberarJejum(db: Db, ctx: Ctx, id: string) {
  const { rows: [f] } = await db.query(`SELECT f.*, p.name, p.medical_record FROM diet_fasts f JOIN patients p ON p.id = f.patient_id WHERE f.id = $1 FOR UPDATE OF f`, [id]);
  if (!f) throw notFound('Jejum');
  if (f.lifted_at || (f.ends_at && ms(f.ends_at) <= Date.now())) throw new AppError(409, 'JEJUM_ENCERRADO', 'O jejum já terminou');
  const { rows: [u] } = await db.query(`UPDATE diet_fasts SET lifted_at = greatest(now(), starts_at), lifted_by = $2 WHERE id = $1 RETURNING *`, [id, ator(ctx)]);
  const efeito = await reaplicarJejum(db, ctx, f.patient_id);
  await audit(db, ctx, { entity: 'diet_fast', entityId: id, action: 'dietas.jejum_liberado', diff: {} });
  return { ...jejumDto({ ...u, name: f.name, medical_record: f.medical_record }), bandejas_liberadas: efeito.liberadas };
}

// ------------------------------------------------------------------ acompanhante
export async function autorizarAcompanhante(db: Db, ctx: Ctx, b: z.infer<typeof autorizacaoSchema>) {
  const i = await internado(db, b.paciente_id);
  const legal = idadeEm(i.birth_date, hojeDe(ctx));
  if (legal != null && (legal >= 60 || legal < 18)) throw new AppError(422, 'DIREITO_LEGAL', 'O paciente já tem direito legal a acompanhante (Estatuto da Pessoa Idosa ou ECA)');
  const { rows: [ex] } = await db.query(`SELECT id FROM comfort_companion_auth WHERE appointment_id = $1 AND revoked_at IS NULL`, [i.appointment_id]);
  if (ex) throw new AppError(409, 'JA_AUTORIZADO', 'A refeição de acompanhante já está autorizada nesta internação');
  const { rows: [a] } = await db.query(
    `INSERT INTO comfort_companion_auth (tenant_id, patient_id, appointment_id, reason, authorized_by) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [ctx.tenantId, b.paciente_id, i.appointment_id, b.motivo, ator(ctx)]);
  await audit(db, ctx, { entity: 'comfort_companion_auth', entityId: a.id, action: 'acompanhante.autorizado', diff: { motivo: b.motivo } });
  return { id: a.id, paciente: { id: i.patient_id, nome: i.name }, motivo: a.reason, autorizado_por: a.authorized_by, autorizado_em: a.authorized_at };
}

export async function revogarAutorizacao(db: Db, ctx: Ctx, id: string) {
  const { rows: [a] } = await db.query(`SELECT * FROM comfort_companion_auth WHERE id = $1 FOR UPDATE`, [id]);
  if (!a) throw notFound('Autorização de acompanhante');
  if (a.revoked_at) throw new AppError(409, 'JA_REVOGADA', 'A autorização já foi revogada');
  await db.query(`UPDATE comfort_companion_auth SET revoked_at = now(), revoked_by = $2 WHERE id = $1`, [id, ator(ctx)]);
  await audit(db, ctx, { entity: 'comfort_companion_auth', entityId: id, action: 'acompanhante.revogado', diff: {} });
  return { id, revogada: true };
}

// ------------------------------------------------------------------ pedidos de conforto
function pedidoDto(r: any) {
  const fim = r.closed_at ? ms(r.closed_at) : Date.now();
  const minutos = Math.round((fim - ms(r.requested_at)) / 60000);
  return {
    id: r.id, paciente: { id: r.patient_id, nome: r.name, prontuario: r.medical_record }, leito: r.bed_code, item: r.item, detalhe: r.detail,
    situacao: r.status, solicitado_em: r.requested_at, solicitado_por: r.requested_by, fechado_em: r.closed_at, fechado_por: r.closed_by,
    observacao: r.close_note, minutos, atrasado: r.status === 'aberto' && minutos > PRAZO_CONFORTO_MIN,
  };
}

export async function abrirPedido(db: Db, ctx: Ctx, b: z.infer<typeof pedidoSchema>) {
  const i = await internado(db, b.paciente_id);
  if (b.item !== 'outro') {
    const { rows: [ex] } = await db.query(`SELECT id FROM comfort_requests WHERE patient_id = $1 AND item = $2 AND status = 'aberto'`, [b.paciente_id, b.item]);
    if (ex) throw new AppError(409, 'PEDIDO_ABERTO', 'Já há um pedido aberto deste item para o paciente');
  }
  const { rows: [r] } = await db.query(
    `INSERT INTO comfort_requests (tenant_id, patient_id, appointment_id, bed_code, item, detail, requested_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [ctx.tenantId, b.paciente_id, i.appointment_id, i.leito, b.item, b.detalhe ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'comfort_request', entityId: r.id, action: 'conforto.pedido', diff: { item: b.item } });
  return pedidoDto({ ...r, name: i.name, medical_record: i.medical_record });
}

export async function fecharPedido(db: Db, ctx: Ctx, id: string, b: z.infer<typeof fecharPedidoSchema>) {
  const { rows: [r] } = await db.query(`SELECT c.*, p.name, p.medical_record FROM comfort_requests c JOIN patients p ON p.id = c.patient_id WHERE c.id = $1 FOR UPDATE OF c`, [id]);
  if (!r) throw notFound('Pedido de conforto');
  if (r.status !== 'aberto') throw new AppError(409, 'PEDIDO_FECHADO', `O pedido já está ${r.status}`);
  const { rows: [u] } = await db.query(`UPDATE comfort_requests SET status = $2, closed_at = now(), closed_by = $3, close_note = $4 WHERE id = $1 RETURNING *`,
    [id, b.situacao, ator(ctx), b.observacao ?? null]);
  await audit(db, ctx, { entity: 'comfort_request', entityId: id, action: `conforto.${b.situacao}`, diff: {} });
  return pedidoDto({ ...u, name: r.name, medical_record: r.medical_record });
}

export async function listarPedidos(db: Db, ctx: Ctx, situacao: string) {
  const { rows } = await db.query(
    `SELECT c.*, p.name, p.medical_record FROM comfort_requests c JOIN patients p ON p.id = c.patient_id
      WHERE ($1 = 'todos' AND c.requested_at > now() - interval '7 days') OR c.status = $1 ORDER BY c.status = 'aberto' DESC, c.requested_at LIMIT 300`, [situacao]);
  return { pedidos: rows.map(pedidoDto) };
}

// ------------------------------------------------------------------ paciente e painel
export async function obterPaciente(db: Db, ctx: Ctx, patientId: string) {
  const i = await internado(db, patientId);
  const { rows: jejuns } = await db.query(`SELECT f.*, $2::text AS name, $3::text AS medical_record FROM diet_fasts f WHERE f.appointment_id = $1 ORDER BY f.starts_at DESC`,
    [i.appointment_id, i.name, i.medical_record]);
  const { rows: bandejas } = await db.query(
    `SELECT t.*, $2::text AS name, $3::text AS medical_record FROM diet_trays t WHERE t.appointment_id = $1 ORDER BY t.service_date DESC, array_position($4::text[], t.meal) DESC LIMIT 30`,
    [i.appointment_id, i.name, i.medical_record, REFEICOES]);
  const { rows: [aut] } = await db.query(`SELECT id, reason, authorized_by FROM comfort_companion_auth WHERE appointment_id = $1 AND revoked_at IS NULL`, [i.appointment_id]);
  const { rows: pedidos } = await db.query(`SELECT c.*, $2::text AS name, $3::text AS medical_record FROM comfort_requests c WHERE c.appointment_id = $1 ORDER BY c.requested_at DESC`,
    [i.appointment_id, i.name, i.medical_record]);
  const idade = idadeEm(i.birth_date, hojeDe(ctx));
  return {
    paciente: { id: i.patient_id, nome: i.name, prontuario: i.medical_record, idade }, leito: i.leito,
    dieta: !i.prescription_id ? null : i.route === 'enteral'
      ? { via: 'enteral', formula: i.formula, volume_ml_dia: i.volume_ml_day }
      : { via: 'oral', consistencia: i.consistency, restricoes: i.restrictions, suplemento: suplementoDe(i) },
    alergias_alimentares: i.alergias,
    acompanhante: {
      presente: await acompanhantePresente(db, i.patient_id),
      direito: await direitoAcompanhante(db, ctx, i),
      autorizacao: aut ? { id: aut.id, motivo: aut.reason, por: aut.authorized_by } : null,
    },
    jejuns: jejuns.map(jejumDto), bandejas: bandejas.map(bandejaDto), pedidos: pedidos.map(pedidoDto),
  };
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const lista = await internados(db);
  const { rows: porRefeicao } = await db.query(
    `SELECT meal, count(*) FILTER (WHERE status = 'prevista')::int AS previstas, count(*) FILTER (WHERE status = 'entregue')::int AS entregues,
            count(*) FILTER (WHERE status = 'suspensa')::int AS suspensas, count(*) FILTER (WHERE kind = 'acompanhante' AND status IN ('prevista','entregue'))::int AS acompanhantes
       FROM diet_trays WHERE service_date = $1 GROUP BY meal`, [hoje]);
  const refeicoes = REFEICOES.map((m) => {
    const r = porRefeicao.find((x: any) => x.meal === m);
    return { refeicao: m, horario: HORARIO[m], gerado: !!r, previstas: r?.previstas ?? 0, entregues: r?.entregues ?? 0, suspensas: r?.suspensas ?? 0, acompanhantes: r?.acompanhantes ?? 0 };
  });
  const { rows: [ac] } = await db.query(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE acceptance = 'total')::int AS total, count(*) FILTER (WHERE acceptance = 'parcial')::int AS parcial,
            count(*) FILTER (WHERE acceptance = 'recusou')::int AS recusou
       FROM diet_trays WHERE kind = 'paciente' AND acceptance IS NOT NULL AND service_date > $1::date - 7`, [hoje]);
  const pct = (v: number) => (ac.n ? Math.round((v / ac.n) * 1000) / 10 : null);
  const { rows: baixa } = await db.query(
    `SELECT patient_id, name, medical_record, count(*) FILTER (WHERE acceptance = 'recusou')::int AS recusas FROM (
        SELECT t.patient_id, p.name, p.medical_record, t.acceptance, row_number() OVER (PARTITION BY t.patient_id ORDER BY t.acceptance_at DESC) AS rn
          FROM diet_trays t JOIN patients p ON p.id = t.patient_id
         WHERE t.kind = 'paciente' AND t.acceptance IS NOT NULL AND t.patient_id = ANY($1::uuid[])) x
      WHERE rn <= 3 GROUP BY patient_id, name, medical_record HAVING count(*) FILTER (WHERE acceptance = 'recusou') >= 2`, [lista.map((i: any) => i.patient_id)]);
  const { rows: jejuns } = await db.query(
    `SELECT f.*, p.name, p.medical_record FROM diet_fasts f JOIN patients p ON p.id = f.patient_id
      WHERE f.lifted_at IS NULL AND f.starts_at <= now() AND (f.ends_at IS NULL OR f.ends_at > now()) ORDER BY f.starts_at`);
  const ativos = jejuns.map(jejumDto).map((j) => ({ ...j, prolongado: j.horas > JEJUM_PROLONGADO_H }));
  const consistenciasEmUso = [...new Set(lista.filter((i: any) => i.route === 'oral').map((i: any) => i.consistency as string))];
  const { rows: menus } = await db.query(`SELECT menu_date::text AS d, meal, consistency FROM diet_menus WHERE menu_date BETWEEN $1::date AND $1::date + 1`, [hoje]);
  const faltando: any[] = [];
  const agora = new Date().toLocaleTimeString('sv-SE', { timeZone: ctx.timezone, hour: '2-digit', minute: '2-digit' });
  for (const d of [hoje, somaDias(hoje, 1)]) for (const m of REFEICOES) {
    if (d === hoje && HORARIO[m] < agora) continue;
    const falta = consistenciasEmUso.filter((c) => !menus.some((x: any) => x.d === d && x.meal === m && x.consistency === c));
    if (falta.length) faltando.push({ data: d, refeicao: m, consistencias: falta });
  }
  const { rows: pedidos } = await db.query(`SELECT c.*, p.name, p.medical_record FROM comfort_requests c JOIN patients p ON p.id = c.patient_id WHERE c.status = 'aberto' ORDER BY c.requested_at`);
  const abertos = pedidos.map(pedidoDto);
  const { rows: [tm] } = await db.query(
    `SELECT round(avg(extract(epoch FROM closed_at - requested_at) / 60))::int AS min FROM comfort_requests WHERE status = 'atendido' AND closed_at > now() - interval '7 days'`);
  return {
    data: hoje,
    internados: {
      total: lista.length, oral: lista.filter((i: any) => i.route === 'oral').length, enteral: lista.filter((i: any) => i.route === 'enteral').length,
      sem_prescricao: lista.filter((i: any) => !i.prescription_id).map((i: any) => ({ id: i.patient_id, nome: i.name, prontuario: i.medical_record, leito: i.leito })),
      lista: lista.map((i: any) => ({
        id: i.patient_id, nome: i.name, prontuario: i.medical_record, leito: i.leito,
        dieta: !i.prescription_id ? null : i.route === 'enteral' ? 'enteral' : i.consistency, restricoes: i.restrictions ?? [], alergias: i.alergias,
        em_jejum: ativos.some((j) => j.paciente.id === i.patient_id),
      })),
    },
    refeicoes,
    aceitacao_7d: { registradas: ac.n, total_pct: pct(ac.total), parcial_pct: pct(ac.parcial), recusa_pct: pct(ac.recusou) },
    baixa_aceitacao: baixa.map((r: any) => ({ id: r.patient_id, nome: r.name, prontuario: r.medical_record, recusas: r.recusas })),
    jejuns: ativos, cardapio_faltando: faltando,
    conforto: { abertos, atrasados: abertos.filter((p) => p.atrasado).length, tempo_medio_min_7d: tm.min },
  };
}
