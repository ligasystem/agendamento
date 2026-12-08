/**
 * Visitas: visitantes e acompanhantes na portaria (ADR-040).
 *  - entrada pelo prontuário do paciente: só com atendimento do dia em curso ou previsto (agendado, confirmado, em
 *    atendimento) ou leito ocupado agora; crachá VIS-AAAA-NNNNNN;
 *  - bloqueios: visitas suspensas para o paciente; pessoa impedida (pelo documento); a mesma pessoa não entra duas vezes;
 *  - limite simultâneo por paciente: 1 acompanhante e 2 visitantes;
 *  - paciente em precaução (CCIH): a entrada exige registrar que o visitante foi orientado (EPI, higiene das mãos);
 *    precaução protetora (imunossuprimido) suspende visitantes, mantém o acompanhante;
 *  - menor de 12 anos como visitante exige autorização registrada;
 *  - direito a acompanhante (Estatuto da Pessoa Idosa, 60+, e ECA, menor de 18) é sinalizado no painel;
 *  - painel: quem está dentro agora (tempo de permanência; visitante há mais de 2 h fica em destaque), saídas do dia e
 *    restrições ativas.
 */
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';

export const LIMITE = { acompanhante: 1, visitante: 2 } as const;
export const PERMANENCIA_VISITANTE_MIN = 120;
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
const hojeDe = (ctx: Ctx) => new Date().toLocaleDateString('sv-SE', { timeZone: ctx.timezone });
const ymd = (d: any) => (d == null ? null : d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const idadeEm = (nasc: string | null, hoje: string) => {
  if (!nasc) return null;
  let a = Number(hoje.slice(0, 4)) - Number(nasc.slice(0, 4));
  if (hoje.slice(5) < nasc.slice(5)) a--;
  return a;
};
const PREC = { contato: 'Contato', goticulas: 'Gotículas', aerossois: 'Aerossóis', protetora: 'Protetora' } as Record<string, string>;

const doc = {
  doc_tipo: z.enum(['cpf', 'rg', 'outro']),
  doc_numero: z.string().trim().min(3).max(30).transform((s) => s.replace(/[.\-\s/]/g, '').toUpperCase()),
};
const comCpf = (b: { doc_tipo: string; doc_numero: string }) => b.doc_tipo !== 'cpf' || /^\d{11}$/.test(b.doc_numero);
const MSG_CPF = { message: 'CPF com 11 dígitos', path: ['doc_numero'] };

export const entradaSchema = z.object({
  prontuario: z.string().trim().min(1).max(40),
  tipo: z.enum(['visitante', 'acompanhante']),
  nome: z.string().trim().min(3).max(120),
  ...doc,
  nascimento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  parentesco: z.string().trim().min(2).max(40),
  telefone: z.string().trim().max(20).optional(),
  orientado_precaucao: z.boolean().default(false),
  autorizacao_menor: z.string().trim().min(5).max(200).optional(),
}).refine(comCpf, MSG_CPF);
export const restricaoSchema = z.object({
  prontuario: z.string().trim().min(1).max(40),
  tipo: z.enum(['suspensas', 'pessoa']),
  doc_tipo: doc.doc_tipo.optional(),
  doc_numero: doc.doc_numero.optional(),
  nome_pessoa: z.string().trim().min(3).max(120).optional(),
  motivo: z.string().trim().min(5).max(300),
  solicitado_por: z.string().trim().min(3).max(120),
}).refine((b) => b.tipo === 'suspensas' || (!!b.doc_tipo && !!b.doc_numero), { message: 'Informe o documento da pessoa', path: ['doc_numero'] })
  .refine((b) => !b.doc_tipo || !b.doc_numero || comCpf(b as any), MSG_CPF);
export const encerrarRestricaoSchema = z.object({ motivo: z.string().trim().min(5).max(300) });
export const consultaSchema = z.object({ prontuario: z.string().trim().min(1).max(40) });

async function contador(db: Db, ctx: Ctx, prefixo: string) {
  const ano = hojeDe(ctx).slice(0, 4);
  const { rows: [k] } = await db.query(
    `INSERT INTO tenant_counters (tenant_id, name, value) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counters.value + 1 RETURNING value`, [ctx.tenantId, `${prefixo.toLowerCase()}_${ano}`]);
  return `${prefixo}-${ano}-${String(k.value).padStart(6, '0')}`;
}

async function paciente(db: Db, prontuario: string) {
  const { rows: [p] } = await db.query(`SELECT id, name, medical_record, birth_date FROM patients WHERE medical_record = upper($1)`, [prontuario]);
  if (!p) throw notFound('Paciente');
  return p;
}

/** Atendimento do dia que justifica a visita: em atendimento, leito ocupado agora, ou agendado/confirmado para hoje. */
async function atendimentoDoDia(db: Db, ctx: Ctx, patientId: string) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.status::text AS status, r.name AS sala, b.code AS leito
       FROM appointments a JOIN rooms r ON r.id = a.room_id
       LEFT JOIN bed_reservations br ON br.appointment_id = a.id AND br.status = 'ocupado' AND br.period @> now()
       LEFT JOIN beds b ON b.id = br.bed_id
      WHERE a.patient_id = $1 AND (br.id IS NOT NULL OR (a.status IN ('agendado','confirmado','em_atendimento') AND (a.start_at AT TIME ZONE $2)::date = $3::date))
      ORDER BY (a.status = 'em_atendimento') DESC, (br.id IS NOT NULL) DESC, a.start_at LIMIT 1`, [patientId, ctx.timezone, hojeDe(ctx)]);
  return a ?? null;
}

async function precaucoes(db: Db, patientId: string) {
  const { rows } = await db.query(`SELECT kind FROM patient_precautions WHERE patient_id = $1 AND ended_at IS NULL ORDER BY kind`, [patientId]);
  return rows.map((r: any) => r.kind as string);
}

async function restricoesAtivas(db: Db, patientId: string) {
  const { rows } = await db.query(`SELECT * FROM visit_restrictions WHERE patient_id = $1 AND ended_at IS NULL ORDER BY created_at`, [patientId]);
  return rows;
}
const restricaoView = (r: any) => ({ id: r.id, tipo: r.kind, pessoa: r.person_name, doc_tipo: r.doc_type,
  doc_final: r.doc_number ? `…${String(r.doc_number).slice(-4)}` : null, motivo: r.reason, solicitado_por: r.requested_by, por: r.created_by, em: r.created_at });

/** Situação do paciente para a portaria, antes de registrar a entrada. */
export async function consultar(db: Db, ctx: Ctx, q: z.infer<typeof consultaSchema>) {
  const p = await paciente(db, q.prontuario);
  const hoje = hojeDe(ctx);
  const [at, prec, rest] = await Promise.all([atendimentoDoDia(db, ctx, p.id), precaucoes(db, p.id), restricoesAtivas(db, p.id)]);
  const { rows: dentro } = await db.query(`SELECT kind, count(*)::int AS n FROM visits WHERE patient_id = $1 AND left_at IS NULL GROUP BY 1`, [p.id]);
  const n = (k: string) => dentro.find((d: any) => d.kind === k)?.n ?? 0;
  const idade = idadeEm(ymd(p.birth_date), hoje);
  const suspensas = rest.some((r: any) => r.kind === 'suspensas');
  return {
    paciente: { id: p.id, nome: p.name, prontuario: p.medical_record, idade },
    atendimento: at ? { id: at.id, protocolo: at.protocol, situacao: at.status, local: at.leito ? `Leito ${at.leito}` : at.sala } : null,
    precaucoes: prec.map((k) => ({ tipo: k, nome: PREC[k] })),
    restricoes: rest.map(restricaoView),
    dentro: { acompanhantes: n('acompanhante'), visitantes: n('visitante') },
    direito_acompanhante: idade !== null && (idade >= 60 || idade < 18) ? (idade >= 60 ? 'Pessoa idosa (60+)' : 'Criança ou adolescente') : null,
    pode_entrar: {
      acompanhante: !!at && !suspensas && n('acompanhante') < LIMITE.acompanhante,
      visitante: !!at && !suspensas && !prec.includes('protetora') && n('visitante') < LIMITE.visitante,
    },
  };
}

export async function registrarEntrada(db: Db, ctx: Ctx, b: z.infer<typeof entradaSchema>) {
  const p = await paciente(db, b.prontuario);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('visitas:' || $1))`, [p.id]); // limite simultâneo sem corrida
  const hoje = hojeDe(ctx);
  const at = await atendimentoDoDia(db, ctx, p.id);
  if (!at) throw new AppError(422, 'PACIENTE_SEM_ATENDIMENTO', 'O paciente não tem atendimento hoje nem leito ocupado');
  const rest = await restricoesAtivas(db, p.id);
  if (rest.some((r: any) => r.kind === 'suspensas'))
    throw new AppError(409, 'VISITAS_SUSPENSAS', `Visitas suspensas para este paciente: ${rest.find((r: any) => r.kind === 'suspensas').reason}`);
  if (rest.some((r: any) => r.kind === 'pessoa' && r.doc_type === b.doc_tipo && r.doc_number === b.doc_numero))
    throw new AppError(409, 'VISITANTE_IMPEDIDO', 'Esta pessoa está impedida de visitar o paciente');
  const { rows: [ja] } = await db.query(
    `SELECT v.badge, p.medical_record FROM visits v JOIN patients p ON p.id = v.patient_id WHERE v.doc_type = $1 AND v.doc_number = $2 AND v.left_at IS NULL`, [b.doc_tipo, b.doc_numero]);
  if (ja) throw new AppError(409, 'VISITANTE_JA_DENTRO', `Esta pessoa já está dentro (crachá ${ja.badge}): registre a saída antes`);
  const prec = await precaucoes(db, p.id);
  if (b.tipo === 'visitante' && prec.includes('protetora'))
    throw new AppError(409, 'PRECAUCAO_PROTETORA', 'Paciente em precaução protetora: só o acompanhante entra');
  if (prec.length && !b.orientado_precaucao)
    throw new AppError(422, 'ORIENTACAO_PRECAUCAO', `Paciente em precaução (${prec.map((k) => PREC[k]).join(', ')}): oriente o visitante sobre EPI e higiene das mãos e registre`);
  const idadeVis = idadeEm(b.nascimento ?? null, hoje);
  if (b.nascimento && b.nascimento > hoje) throw new AppError(422, 'NASCIMENTO_FUTURO', 'Data de nascimento futura');
  if (b.tipo === 'visitante' && idadeVis !== null && idadeVis < 12 && !b.autorizacao_menor)
    throw new AppError(422, 'MENOR_SEM_AUTORIZACAO', 'Visitante menor de 12 anos: registre a autorização da equipe');
  if (b.tipo === 'acompanhante' && idadeVis !== null && idadeVis < 18)
    throw new AppError(422, 'ACOMPANHANTE_MENOR', 'O acompanhante precisa ser maior de idade');
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM visits WHERE patient_id = $1 AND kind = $2 AND left_at IS NULL`, [p.id, b.tipo]);
  if (n >= LIMITE[b.tipo]) throw new AppError(409, 'LIMITE_DE_VISITANTES', `O paciente já tem ${n} ${b.tipo}(s) dentro (limite ${LIMITE[b.tipo]})`);
  const cracha = await contador(db, ctx, 'VIS');
  const { rows: [v] } = await db.query(
    `INSERT INTO visits (tenant_id, badge, kind, visitor_name, doc_type, doc_number, visitor_birth_date, relationship, phone, patient_id, appointment_id,
                         precaution_briefed, minor_authorization, entered_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [ctx.tenantId, cracha, b.tipo, b.nome, b.doc_tipo, b.doc_numero, b.nascimento ?? null, b.parentesco, b.telefone || null, p.id, at.id,
     b.orientado_precaucao && prec.length > 0, b.autorizacao_menor ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'visit', entityId: v.id, action: 'entrada', diff: { cracha, tipo: b.tipo, paciente: p.medical_record, atendimento: at.protocol } });
  return { id: v.id, cracha, tipo: b.tipo, nome: b.nome, paciente: { nome: p.name, prontuario: p.medical_record }, local: at.leito ? `Leito ${at.leito}` : at.sala,
           precaucoes: prec.map((k) => PREC[k]) };
}

export async function registrarSaida(db: Db, ctx: Ctx, id: string) {
  const { rows: [v] } = await db.query(`UPDATE visits SET left_at = now(), left_by = $2 WHERE id = $1 AND left_at IS NULL RETURNING badge`, [id, ator(ctx)]);
  if (!v) {
    const { rows: [x] } = await db.query(`SELECT badge FROM visits WHERE id = $1`, [id]);
    if (!x) throw notFound('Visita');
    throw new AppError(409, 'JA_SAIU', `O crachá ${x.badge} já teve a saída registrada`);
  }
  await audit(db, ctx, { entity: 'visit', entityId: id, action: 'saida', diff: { cracha: v.badge } });
  return painel(db, ctx);
}

export async function saidaPorCracha(db: Db, ctx: Ctx, cracha: string) {
  const { rows: [v] } = await db.query(`SELECT id FROM visits WHERE badge = upper($1)`, [cracha.trim()]);
  if (!v) throw new AppError(404, 'CRACHA_NAO_ENCONTRADO', `Crachá ${cracha} não encontrado`);
  return registrarSaida(db, ctx, v.id);
}

export async function restringir(db: Db, ctx: Ctx, b: z.infer<typeof restricaoSchema>) {
  const p = await paciente(db, b.prontuario);
  const rest = await restricoesAtivas(db, p.id);
  if (b.tipo === 'suspensas' && rest.some((r: any) => r.kind === 'suspensas'))
    throw new AppError(409, 'RESTRICAO_JA_EXISTE', 'As visitas já estão suspensas para este paciente');
  if (b.tipo === 'pessoa' && rest.some((r: any) => r.kind === 'pessoa' && r.doc_type === b.doc_tipo && r.doc_number === b.doc_numero))
    throw new AppError(409, 'RESTRICAO_JA_EXISTE', 'Esta pessoa já está impedida');
  const { rows: [r] } = await db.query(
    `INSERT INTO visit_restrictions (tenant_id, patient_id, kind, doc_type, doc_number, person_name, reason, requested_by, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [ctx.tenantId, p.id, b.tipo, b.tipo === 'pessoa' ? b.doc_tipo : null, b.tipo === 'pessoa' ? b.doc_numero : null, b.nome_pessoa ?? null, b.motivo, b.solicitado_por, ator(ctx)]);
  // quem já está dentro e passou a estar impedido aparece no painel; a saída é registrada pela portaria
  await audit(db, ctx, { entity: 'visit_restriction', entityId: r.id, action: 'inclusao', reason: b.motivo,
                         diff: { tipo: b.tipo, paciente: p.medical_record, solicitado_por: b.solicitado_por } });
  return consultar(db, ctx, { prontuario: p.medical_record });
}

export async function encerrarRestricao(db: Db, ctx: Ctx, id: string, b: z.infer<typeof encerrarRestricaoSchema>) {
  const { rows: [r] } = await db.query(
    `UPDATE visit_restrictions SET ended_at = now(), ended_by = $2, end_reason = $3 WHERE id = $1 AND ended_at IS NULL RETURNING patient_id`, [id, ator(ctx), b.motivo]);
  if (!r) throw notFound('Restrição ativa');
  await audit(db, ctx, { entity: 'visit_restriction', entityId: id, action: 'encerramento', reason: b.motivo });
  const { rows: [p] } = await db.query(`SELECT medical_record FROM patients WHERE id = $1`, [r.patient_id]);
  return consultar(db, ctx, { prontuario: p.medical_record });
}

export async function painel(db: Db, ctx: Ctx) {
  const hoje = hojeDe(ctx);
  const { rows } = await db.query(
    `SELECT v.*, p.name AS paciente, p.medical_record, p.birth_date, coalesce('Leito ' || b.code, r.name) AS local,
            extract(epoch FROM (coalesce(v.left_at, now()) - v.entered_at)) / 60 AS minutos,
            (v.entered_at AT TIME ZONE $1)::date = $2::date AS de_hoje,
            EXISTS (SELECT 1 FROM visit_restrictions x WHERE x.patient_id = v.patient_id AND x.ended_at IS NULL
                     AND (x.kind = 'suspensas' OR (x.doc_type = v.doc_type AND x.doc_number = v.doc_number))) AS impedido_agora
       FROM visits v JOIN patients p ON p.id = v.patient_id JOIN appointments a ON a.id = v.appointment_id JOIN rooms r ON r.id = a.room_id
       LEFT JOIN bed_reservations br ON br.appointment_id = a.id AND br.status = 'ocupado' AND br.period @> now() LEFT JOIN beds b ON b.id = br.bed_id
      WHERE v.left_at IS NULL OR (v.entered_at AT TIME ZONE $1)::date = $2::date
      ORDER BY v.left_at IS NULL DESC, v.entered_at DESC`, [ctx.timezone, hoje]);
  const view = (v: any) => {
    const min = Math.round(Number(v.minutos));
    const alertas: string[] = [];
    if (!v.left_at && v.kind === 'visitante' && min > PERMANENCIA_VISITANTE_MIN) alertas.push('permanencia');
    if (!v.left_at && v.impedido_agora) alertas.push('restricao');
    return { id: v.id, cracha: v.badge, tipo: v.kind, nome: v.visitor_name, doc_tipo: v.doc_type, doc_final: `…${String(v.doc_number).slice(-4)}`,
             parentesco: v.relationship, paciente: { nome: v.paciente, prontuario: v.medical_record }, local: v.local, entrada: v.entered_at, saida: v.left_at,
             minutos: min, orientado_precaucao: v.precaution_briefed, alertas, de_hoje: v.de_hoje };
  };
  const todas = rows.map(view);
  const dentro = todas.filter((v) => !v.saida);
  const { rows: rest } = await db.query(
    `SELECT x.*, p.name AS paciente, p.medical_record FROM visit_restrictions x JOIN patients p ON p.id = x.patient_id WHERE x.ended_at IS NULL ORDER BY x.created_at DESC`);
  return {
    dentro, saidas_hoje: todas.filter((v) => v.saida),
    totais: { dentro: dentro.length, acompanhantes: dentro.filter((v) => v.tipo === 'acompanhante').length, visitantes: dentro.filter((v) => v.tipo === 'visitante').length,
              entradas_hoje: todas.filter((v) => v.de_hoje).length,
              com_alerta: dentro.filter((v) => v.alertas.length).length },
    restricoes: rest.map((r: any) => ({ ...restricaoView(r), paciente: { nome: r.paciente, prontuario: r.medical_record } })),
    limites: { ...LIMITE, permanencia_visitante_min: PERMANENCIA_VISITANTE_MIN },
  };
}
