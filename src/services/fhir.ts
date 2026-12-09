/**
 * FHIR R4 somente leitura (ADR-061): Patient, Practitioner, Location, Schedule, Slot e Appointment.
 * Para um prontuário ou outro sistema ler a agenda do hospital. Cada recurso é montado a partir das tabelas
 * de sempre, sob a mesma RLS por hospital. Nada é gravado por aqui.
 */
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';

export const SYS = {
  cpf: 'http://rnds.saude.gov.br/fhir/r4/NamingSystem/cpf',
  cns: 'http://rnds.saude.gov.br/fhir/r4/NamingSystem/cns',
  prontuario: 'urn:ligasystem:prontuario',
  protocolo: 'urn:ligasystem:protocolo',
  procedimento: 'urn:ligasystem:procedimento',
  conselho: 'urn:ligasystem:conselho-profissional',
} as const;

type Params = Record<string, string | string[] | undefined>;
const lista = (v: string | string[] | undefined) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const um = (v: string | string[] | undefined) => lista(v)[0];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** "Patient/abc" ou "abc" → "abc" */
const refId = (v: string, tipo: string) => {
  const id = v.startsWith(`${tipo}/`) ? v.slice(tipo.length + 1) : v;
  if (!UUID.test(id)) throw new AppError(400, 'PARAMETRO_INVALIDO', `${tipo} inválido: ${v}`);
  return id;
};

export const naoEncontrado = (tipo: string, id: string) => new AppError(404, 'NAO_ENCONTRADO', `${tipo}/${id} não existe`);

// ------------------------------------------------------------------ mapeamentos
const STATUS_FHIR: Record<string, string> = {
  agendado: 'booked', confirmado: 'booked', em_atendimento: 'arrived', realizado: 'fulfilled',
  faltou: 'noshow', cancelado: 'cancelled', reagendado: 'cancelled',
};
const STATUS_DE_FHIR: Record<string, string[]> = {
  booked: ['agendado', 'confirmado'], arrived: ['em_atendimento'], 'checked-in': ['em_atendimento'],
  fulfilled: ['realizado'], noshow: ['faltou'], cancelled: ['cancelado', 'reagendado'],
};

function patient(r: any) {
  return {
    resourceType: 'Patient', id: r.id,
    meta: { lastUpdated: new Date(r.created_at).toISOString() },
    identifier: [
      r.cpf && { use: 'official', system: SYS.cpf, value: r.cpf },
      r.cns && { system: SYS.cns, value: r.cns },
      r.medical_record && { use: 'usual', system: SYS.prontuario, value: r.medical_record },
    ].filter(Boolean),
    active: true,
    name: [{ use: 'official', text: r.name }],
    telecom: [
      r.phone_whatsapp && { system: 'phone', value: r.phone_whatsapp, use: 'mobile' },
      r.email && { system: 'email', value: r.email },
    ].filter(Boolean),
    birthDate: r.birth_date ? new Date(r.birth_date).toISOString().slice(0, 10) : undefined,
  };
}

function practitioner(r: any) {
  return {
    resourceType: 'Practitioner', id: r.id, active: r.active,
    identifier: [r.council && { system: SYS.conselho, value: r.council }, r.cns && { system: SYS.cns, value: r.cns }].filter(Boolean),
    name: [{ text: r.name }],
    qualification: [{ code: { text: [r.kind, r.specialty].filter(Boolean).join(' · ') } }],
  };
}

function location(r: any) {
  return {
    resourceType: 'Location', id: r.id, status: r.active ? 'active' : 'inactive', name: r.name, mode: 'instance',
    type: [{ text: r.kind }], physicalType: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/location-physical-type', code: 'ro', display: 'Room' }] },
    description: r.floor ? `Andar ${r.floor}` : undefined,
  };
}

/** Agenda de um profissional (prof-<id>) ou de uma sala sem profissional fixo, como os exames (sala-<id>). */
function schedule(r: any) {
  const prof = r.kind === 'prof';
  return {
    resourceType: 'Schedule', id: `${r.kind}-${r.id}`, active: true,
    actor: [{ reference: `${prof ? 'Practitioner' : 'Location'}/${r.id}`, display: r.name }],
    serviceType: r.servicos?.length ? r.servicos.map((s: string) => ({ text: s })) : undefined,
    comment: r.grade,
  };
}

function appointment(r: any) {
  const participant = [
    { actor: { reference: `Patient/${r.patient_id}`, display: r.patient_name }, required: 'required', status: 'accepted' },
    r.professional_id && { actor: { reference: `Practitioner/${r.professional_id}`, display: r.prof_name }, required: 'required', status: 'accepted' },
    { actor: { reference: `Location/${r.room_id}`, display: r.room_name }, required: 'required', status: 'accepted' },
  ].filter(Boolean);
  return {
    resourceType: 'Appointment', id: r.id,
    meta: { lastUpdated: new Date(r.updated_at ?? r.created_at).toISOString(), versionId: String(r.version ?? 1) },
    identifier: [{ system: SYS.protocolo, value: r.protocol }],
    status: STATUS_FHIR[r.status] ?? 'proposed',
    cancelationReason: r.cancel_reason ? { text: r.cancel_reason } : undefined,
    serviceCategory: [{ text: r.type }],
    serviceType: [{ coding: [{ system: SYS.procedimento, code: r.proc_code, display: r.proc_name }], text: r.proc_name }],
    specialty: r.specialty_name ? [{ text: r.specialty_name }] : undefined,
    appointmentType: { text: r.subtype },
    description: r.proc_name,
    start: new Date(r.start_at).toISOString(),
    end: new Date(r.end_at).toISOString(),
    minutesDuration: Math.round((new Date(r.end_at).getTime() - new Date(r.start_at).getTime()) / 60_000),
    created: new Date(r.created_at).toISOString(),
    comment: r.notes ?? undefined,
    basedOn: undefined,
    extension: r.rescheduled_from ? [{ url: 'urn:ligasystem:reagendado-de', valueReference: { reference: `Appointment/${r.rescheduled_from}` } }] : undefined,
    participant,
  };
}

// ------------------------------------------------------------------ busca e paginação
export interface Pagina { count: number; offset: number }
export function pagina(q: Params): Pagina {
  const count = Math.min(200, Math.max(1, Number(um(q._count) ?? 50) || 50));
  const offset = Math.max(0, Number(um(q._offset) ?? 0) || 0);
  return { count, offset };
}

/** Prefixos de data do FHIR (eq, ge, gt, le, lt) → condições SQL sobre a coluna. Data sem hora vale o dia inteiro (no fuso do hospital). */
function filtroData(valores: string[], col: string, args: unknown[], tz: string): string[] {
  const out: string[] = [];
  for (const v of valores) {
    const m = /^(eq|ge|gt|le|lt)?(\d{4}-\d{2}-\d{2})(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.exec(v);
    if (!m) throw new AppError(400, 'PARAMETRO_INVALIDO', `data inválida: ${v} (use AAAA-MM-DD ou AAAA-MM-DDThh:mm:ssZ, com prefixo ge/gt/le/lt/eq)`);
    const [, pre = 'eq', dia, hora] = m;
    if (hora) {
      args.push(new Date(dia + hora));
      const op = { eq: '=', ge: '>=', gt: '>', le: '<=', lt: '<' }[pre]!;
      out.push(`${col} ${op} $${args.length}`);
      continue;
    }
    args.push(dia, tz);
    const d = `$${args.length - 1}::date`, z = `$${args.length}`;
    const ini = `(${d}::timestamp AT TIME ZONE ${z})`, fim = `((${d} + 1)::timestamp AT TIME ZONE ${z})`;
    out.push({ eq: `${col} >= ${ini} AND ${col} < ${fim}`, ge: `${col} >= ${ini}`, gt: `${col} >= ${fim}`,
               le: `${col} < ${fim}`, lt: `${col} < ${ini}` }[pre]!);
  }
  return out;
}

async function buscar(db: Db, sqlBase: string, where: string[], args: unknown[], ordem: string, p: Pagina) {
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows: [t] } = await db.query(`SELECT count(*)::int AS n FROM (${sqlBase}) x ${w}`, args);
  const { rows } = await db.query(`SELECT * FROM (${sqlBase}) x ${w} ORDER BY ${ordem} LIMIT ${p.count} OFFSET ${p.offset}`, args);
  return { total: t.n as number, rows };
}

/** Lê "system|value" (ou só "value") de um parâmetro identifier. */
function identificador(v: string) {
  const i = v.indexOf('|');
  return i < 0 ? { system: null, value: v } : { system: v.slice(0, i) || null, value: v.slice(i + 1) };
}

// ------------------------------------------------------------------ Patient
const PATIENT_SQL = `SELECT id, name, cpf, cns, birth_date, phone_whatsapp, email, medical_record, created_at FROM patients`;

export async function lerPatient(db: Db, id: string) {
  if (!UUID.test(id)) throw naoEncontrado('Patient', id);
  const { rows: [r] } = await db.query(`${PATIENT_SQL} WHERE id = $1`, [id]);
  if (!r) throw naoEncontrado('Patient', id);
  return patient(r);
}

export async function buscarPatient(db: Db, q: Params) {
  const args: unknown[] = []; const where: string[] = [];
  if (um(q._id)) { args.push(refId(um(q._id)!, 'Patient')); where.push(`id = $${args.length}`); }
  for (const v of lista(q.identifier)) {
    const { system, value } = identificador(v);
    const digitos = value.replace(/\D/g, '');
    if (system === SYS.cpf || (!system && /^\d{11}$/.test(digitos) && value.replace(/[.\-\s]/g, '') === digitos)) {
      // CPF é cifrado: busca exata pelo hash, como no resto do sistema (ADR-058)
      args.push(digitos); where.push(`id IN (SELECT id FROM patients WHERE cpf_hash = private.pii_hash($${args.length}))`);
    } else if (system === SYS.cns) { args.push(digitos); where.push(`cns = $${args.length}`); }
    else if (system === SYS.prontuario || !system) { args.push(value); where.push(`medical_record = $${args.length}`); }
    else throw new AppError(400, 'PARAMETRO_INVALIDO', `identifier: sistema desconhecido ${system}`);
  }
  if (um(q.name)) { args.push(`%${um(q.name)}%`); where.push(`name ILIKE $${args.length}`); }
  if (um(q.birthdate)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(um(q.birthdate)!)) throw new AppError(400, 'PARAMETRO_INVALIDO', 'birthdate: use AAAA-MM-DD');
    args.push(um(q.birthdate)); where.push(`birth_date = $${args.length}::date`);
  }
  if (!where.length) throw new AppError(400, 'BUSCA_SEM_FILTRO', 'Busca de pacientes exige _id, identifier, name ou birthdate');
  const p = pagina(q);
  const r = await buscar(db, PATIENT_SQL, where, args, 'name, id', p);
  return { ...r, recursos: r.rows.map(patient), p };
}

// ------------------------------------------------------------------ Practitioner / Location
const PRACT_SQL = `SELECT pr.id, pr.name, pr.kind, pr.council, pr.cns, pr.active, s.name AS specialty
                     FROM professionals pr LEFT JOIN specialties s ON s.id = pr.specialty_id`;

export async function lerPractitioner(db: Db, id: string) {
  if (!UUID.test(id)) throw naoEncontrado('Practitioner', id);
  const { rows: [r] } = await db.query(`${PRACT_SQL} WHERE pr.id = $1`, [id]);
  if (!r) throw naoEncontrado('Practitioner', id);
  return practitioner(r);
}

export async function buscarPractitioner(db: Db, q: Params) {
  const args: unknown[] = []; const where: string[] = [];
  if (um(q._id)) { args.push(refId(um(q._id)!, 'Practitioner')); where.push(`id = $${args.length}`); }
  if (um(q.name)) { args.push(`%${um(q.name)}%`); where.push(`name ILIKE $${args.length}`); }
  if (um(q.identifier)) { args.push(identificador(um(q.identifier)!).value); where.push(`(council = $${args.length} OR cns = $${args.length})`); }
  if (um(q.active)) { args.push(um(q.active) === 'true'); where.push(`active = $${args.length}`); }
  const p = pagina(q);
  const r = await buscar(db, PRACT_SQL, where, args, 'name, id', p);
  return { ...r, recursos: r.rows.map(practitioner), p };
}

const LOC_SQL = `SELECT id, name, kind::text AS kind, floor, active FROM rooms`;
export async function lerLocation(db: Db, id: string) {
  if (!UUID.test(id)) throw naoEncontrado('Location', id);
  const { rows: [r] } = await db.query(`${LOC_SQL} WHERE id = $1`, [id]);
  if (!r) throw naoEncontrado('Location', id);
  return location(r);
}
export async function buscarLocation(db: Db, q: Params) {
  const args: unknown[] = []; const where: string[] = [];
  if (um(q.name)) { args.push(`%${um(q.name)}%`); where.push(`name ILIKE $${args.length}`); }
  if (um(q.status)) { args.push(um(q.status) === 'active'); where.push(`active = $${args.length}`); }
  const p = pagina(q);
  const r = await buscar(db, LOC_SQL, where, args, 'name, id', p);
  return { ...r, recursos: r.rows.map(location), p };
}

// ------------------------------------------------------------------ Schedule / Slot
const DIAS = ['', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb', 'dom'];
const SCHED_SQL = `
  SELECT kind, id, name, array_agg(DISTINCT servico) FILTER (WHERE servico IS NOT NULL) AS servicos,
         string_agg(DISTINCT faixa, '; ') AS grade
    FROM (SELECT CASE WHEN t.professional_id IS NOT NULL THEN 'prof' ELSE 'sala' END AS kind,
                 coalesce(t.professional_id, t.room_id) AS id, coalesce(pr.name, r.name) AS name,
                 t.appointment_type::text AS servico,
                 t.weekday || ':' || to_char(t.start_time, 'HH24:MI') || '-' || to_char(t.end_time, 'HH24:MI') AS faixa
            FROM schedule_templates t LEFT JOIN professionals pr ON pr.id = t.professional_id JOIN rooms r ON r.id = t.room_id
           WHERE t.active) s
   GROUP BY kind, id, name`;

const grade = (r: any) => ({
  ...r,
  grade: (r.grade as string | null)?.split('; ').sort().map((f) => { const [d, h] = f.split(':', 2); return `${DIAS[Number(d)]} ${f.slice(d.length + 1)}`; }).join('; '),
});

function idAgenda(id: string) {
  const m = /^(prof|sala)-(.+)$/.exec(id);
  if (!m || !UUID.test(m[2])) return null;
  return { kind: m[1], id: m[2] };
}

export async function lerSchedule(db: Db, id: string) {
  const a = idAgenda(id);
  if (!a) throw naoEncontrado('Schedule', id);
  const { rows: [r] } = await db.query(`SELECT * FROM (${SCHED_SQL}) x WHERE kind = $1 AND id = $2`, [a.kind, a.id]);
  if (!r) throw naoEncontrado('Schedule', id);
  return schedule(grade(r));
}

export async function buscarSchedule(db: Db, q: Params) {
  const args: unknown[] = []; const where: string[] = [];
  const actor = um(q.actor);
  if (actor) {
    const [tipo, id] = actor.includes('/') ? actor.split('/') : ['', actor];
    if (!UUID.test(id)) throw new AppError(400, 'PARAMETRO_INVALIDO', `actor inválido: ${actor}`);
    args.push(id); where.push(`id = $${args.length}`);
    if (tipo === 'Practitioner') where.push(`kind = 'prof'`);
    if (tipo === 'Location') where.push(`kind = 'sala'`);
  }
  const p = pagina(q);
  const r = await buscar(db, SCHED_SQL, where, args, 'kind, name, id', p);
  return { ...r, recursos: r.rows.map((x: any) => schedule(grade(x))), p };
}

/**
 * Slots da grade de uma agenda num intervalo (até 31 dias): cada célula da grade, livre ou ocupada.
 * Ocupada = agendamento ativo do profissional (ou da sala/equipamento, nas agendas de sala) ou bloqueio de agenda.
 * Para agendar de fato, use a disponibilidade da API, que também confere cobertura, estoque e preparo.
 */
export async function buscarSlot(db: Db, ctx: Ctx, q: Params) {
  const sch = um(q.schedule);
  if (!sch) throw new AppError(400, 'PARAMETRO_OBRIGATORIO', 'Slot exige schedule=Schedule/<id>');
  const a = idAgenda(sch.replace(/^Schedule\//, ''));
  if (!a) throw new AppError(400, 'PARAMETRO_INVALIDO', `schedule inválido: ${sch}`);
  const starts = lista(q.start);
  const de = starts.map((s) => /^(ge|gt)?(\d{4}-\d{2}-\d{2})/.exec(s)).find((m) => m && !/^(le|lt)/.test(m[0]))?.[2];
  const ate = starts.map((s) => /^(le|lt)(\d{4}-\d{2}-\d{2})/.exec(s)).find(Boolean)?.[2];
  if (!de || !ate) throw new AppError(400, 'PARAMETRO_OBRIGATORIO', 'Slot exige start=geAAAA-MM-DD e start=ltAAAA-MM-DD (até 31 dias)');
  const dias = (Date.parse(ate) - Date.parse(de)) / 86_400_000;
  if (!(dias > 0 && dias <= 31)) throw new AppError(400, 'PARAMETRO_INVALIDO', 'Intervalo de start entre 1 e 31 dias');
  const status = um(q.status);
  const p = pagina(q);
  const base = `
    WITH tpl AS (
      SELECT t.* FROM schedule_templates t
       WHERE t.active AND ${a.kind === 'prof' ? 't.professional_id = $1' : 't.professional_id IS NULL AND t.room_id = $1'}),
    cel AS (
      SELECT tpl.id AS template_id, tpl.room_id, tpl.equipment_id, tpl.appointment_type, s AS ini, s + make_interval(mins => tpl.slot_minutes) AS fim
        FROM tpl JOIN generate_series($2::date, $3::date - 1, interval '1 day') d(day)
          ON extract(isodow FROM d.day) = tpl.weekday
         AND d.day::date >= tpl.valid_from AND (tpl.valid_until IS NULL OR d.day::date <= tpl.valid_until)
       CROSS JOIN LATERAL generate_series((d.day::date + tpl.start_time) AT TIME ZONE $4,
                                          (d.day::date + tpl.end_time) AT TIME ZONE $4 - make_interval(mins => tpl.slot_minutes),
                                          make_interval(mins => tpl.slot_minutes)) s)
    SELECT c.template_id || '.' || extract(epoch FROM c.ini)::bigint AS id, c.ini, c.fim, c.appointment_type::text AS servico,
           CASE WHEN EXISTS (SELECT 1 FROM appointments x WHERE x.status IN ('agendado','confirmado','em_atendimento')
                               AND tstzrange(x.start_at, x.end_at) && tstzrange(c.ini, c.fim)
                               AND ${a.kind === 'prof' ? 'x.professional_id = $1 AND x.subtype <> \'encaixe\''
                                                       : '(x.equipment_id = c.equipment_id OR (c.equipment_id IS NULL AND x.room_id = c.room_id AND x.chair_id IS NULL))'})
                  THEN 'busy'
                WHEN EXISTS (SELECT 1 FROM schedule_blocks b WHERE b.period && tstzrange(c.ini, c.fim)
                               AND (${a.kind === 'prof' ? 'b.professional_id = $1' : 'b.room_id = c.room_id OR b.equipment_id = c.equipment_id'}))
                  THEN 'busy-unavailable'
                ELSE 'free' END AS status
      FROM cel c`;
  const args: unknown[] = [a.id, de, ate, ctx.timezone];
  const where: string[] = [];
  if (status) { args.push(status); where.push(`status = $${args.length}`); }
  const r = await buscar(db, base, where, args, 'ini, id', p);
  const ref = `Schedule/${a.kind}-${a.id}`;
  return { ...r, p, recursos: r.rows.map((s: any) => ({
    resourceType: 'Slot', id: `${a.kind}-${a.id}.${s.id.split('.')[1]}`,
    schedule: { reference: ref }, status: s.status, serviceCategory: [{ text: s.servico }],
    start: new Date(s.ini).toISOString(), end: new Date(s.fim).toISOString(),
  })) };
}

// ------------------------------------------------------------------ Appointment
const APPT_SQL = `
  SELECT a.id, a.protocol, a.type::text AS type, a.subtype::text AS subtype, a.status::text AS status, a.patient_id, a.professional_id,
         a.room_id, a.start_at, a.end_at, a.cancel_reason, a.notes, a.rescheduled_from, a.version, a.created_at, a.updated_at,
         p.name AS patient_name, pr.code AS proc_code, pr.name AS proc_name, prof.name AS prof_name, r.name AS room_name,
         sp.name AS specialty_name
    FROM appointments a JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
    JOIN rooms r ON r.id = a.room_id LEFT JOIN professionals prof ON prof.id = a.professional_id
    LEFT JOIN specialties sp ON sp.id = a.specialty_id`;

export async function lerAppointment(db: Db, id: string) {
  if (!UUID.test(id)) throw naoEncontrado('Appointment', id);
  const { rows: [r] } = await db.query(`${APPT_SQL} WHERE a.id = $1`, [id]);
  if (!r) throw naoEncontrado('Appointment', id);
  return appointment(r);
}

export async function buscarAppointment(db: Db, ctx: Ctx, q: Params) {
  const args: unknown[] = []; const where: string[] = [];
  if (um(q._id)) { args.push(refId(um(q._id)!, 'Appointment')); where.push(`id = $${args.length}`); }
  for (const v of lista(q.patient)) { args.push(refId(v, 'Patient')); where.push(`patient_id = $${args.length}`); }
  for (const v of lista(q.practitioner)) { args.push(refId(v, 'Practitioner')); where.push(`professional_id = $${args.length}`); }
  for (const v of lista(q.location)) { args.push(refId(v, 'Location')); where.push(`room_id = $${args.length}`); }
  for (const v of lista(q.actor)) {
    const [tipo] = v.split('/');
    const col = { Patient: 'patient_id', Practitioner: 'professional_id', Location: 'room_id' }[tipo];
    if (!col) throw new AppError(400, 'PARAMETRO_INVALIDO', `actor: use Patient/, Practitioner/ ou Location/ (${v})`);
    args.push(refId(v, tipo)); where.push(`${col} = $${args.length}`);
  }
  if (um(q.identifier)) { args.push(identificador(um(q.identifier)!).value); where.push(`protocol = $${args.length}`); }
  const st = lista(q.status).flatMap((s) => s.split(','));
  if (st.length) {
    const internos = st.flatMap((s) => {
      if (!STATUS_DE_FHIR[s]) throw new AppError(400, 'PARAMETRO_INVALIDO', `status desconhecido: ${s}`);
      return STATUS_DE_FHIR[s];
    });
    args.push(internos); where.push(`status = ANY($${args.length}::text[])`);
  }
  where.push(...filtroData(lista(q.date), 'start_at', args, ctx.timezone));
  if (!where.length) throw new AppError(400, 'BUSCA_SEM_FILTRO', 'Busca de agendamentos exige ao menos um filtro (patient, practitioner, location, actor, date, status, identifier)');
  const p = pagina(q);
  const r = await buscar(db, APPT_SQL, where, args, 'start_at, id', p);
  return { ...r, recursos: r.rows.map(appointment), p };
}

// ------------------------------------------------------------------ envelopes
export function bundle(base: string, tipo: string, query: Params, r: { total: number; recursos: any[]; p: Pagina }) {
  const qs = (offset: number) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (k !== '_offset') for (const x of lista(v)) u.append(k, x);
    u.set('_offset', String(offset)); u.set('_count', String(r.p.count));
    return `${base}/${tipo}?${u}`;
  };
  const link = [{ relation: 'self', url: qs(r.p.offset) }];
  if (r.p.offset + r.p.count < r.total) link.push({ relation: 'next', url: qs(r.p.offset + r.p.count) });
  if (r.p.offset > 0) link.push({ relation: 'previous', url: qs(Math.max(0, r.p.offset - r.p.count)) });
  return {
    resourceType: 'Bundle', type: 'searchset', total: r.total, link,
    entry: r.recursos.map((x) => ({ fullUrl: `${base}/${x.resourceType}/${x.id}`, resource: x, search: { mode: 'match' } })),
  };
}

export function operationOutcome(severity: 'error' | 'fatal', code: string, texto: string, detalhe?: string) {
  return { resourceType: 'OperationOutcome', issue: [{ severity, code, diagnostics: texto, details: detalhe ? { text: detalhe } : undefined }] };
}

export function capabilityStatement(base: string) {
  const busca = (nomes: [string, string][]) => nomes.map(([name, type]) => ({ name, type }));
  const recurso = (type: string, params: [string, string][]) => ({
    type, interaction: [{ code: 'read' }, { code: 'search-type' }], searchParam: busca([...params, ['_count', 'number'], ['_offset', 'number']]),
  });
  return {
    resourceType: 'CapabilityStatement', status: 'active', date: '2026-12-09', kind: 'instance', fhirVersion: '4.0.1',
    format: ['application/fhir+json', 'json'],
    software: { name: 'LigaSystem' }, implementation: { description: 'Agenda do hospital, somente leitura', url: base },
    rest: [{
      mode: 'server',
      security: { description: 'Authorization: Bearer <chave de API ou sessão>. Use uma chave com papel integracao_fhir.' },
      resource: [
        recurso('Patient', [['_id', 'token'], ['identifier', 'token'], ['name', 'string'], ['birthdate', 'date']]),
        recurso('Practitioner', [['_id', 'token'], ['identifier', 'token'], ['name', 'string'], ['active', 'token']]),
        recurso('Location', [['name', 'string'], ['status', 'token']]),
        recurso('Schedule', [['actor', 'reference']]),
        { type: 'Slot', interaction: [{ code: 'search-type' }],
          searchParam: busca([['schedule', 'reference'], ['start', 'date'], ['status', 'token'], ['_count', 'number'], ['_offset', 'number']]) },
        recurso('Appointment', [['_id', 'token'], ['patient', 'reference'], ['practitioner', 'reference'], ['location', 'reference'],
                                ['actor', 'reference'], ['date', 'date'], ['status', 'token'], ['identifier', 'token']]),
      ],
    }],
  };
}
