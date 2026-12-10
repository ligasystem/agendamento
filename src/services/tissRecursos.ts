/**
 * Recurso de glosa TISS 4.03.00 (RECURSO_GLOSA), ADR-066.
 * As glosas abertas, com código TISS, de contas que foram cobradas num lote já protocolado, viram uma guia de recurso
 * por lote (objeto "recurso de guia"): cada conta é um recursoGuia, com uma justificativa por código de glosa.
 * Gerar o recurso marca as glosas como recorridas (o mesmo caminho do recurso manual em Glosas). O protocolo de
 * recebimento da operadora é importado do recibo (recebimentoRecursoGlosa) ou digitado; a decisão continua em Glosas.
 * Cancelar (antes do protocolo) ou a operadora recusar o arquivo devolve as glosas para "aberta".
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { CODIGOS_GLOSA, TISS_VERSAO } from '../lib/tissDominios.js';
import { audit } from './audit.js';
import { recorrerGlosa } from './glosas.js';
import { achar, el, hojeEm, horaEm, latin1, lerXml, mensagem, proximaGuia, textosLidos, todos, txt, type No } from './tiss.js';

type Pendencia = { campo: string; mensagem: string };
const MAX_GUIAS = 100;

const GLOSAS_SQL = `
  SELECT g.id, g.amount, g.tiss_code, g.reason, g.category, to_char(g.appeal_deadline, 'YYYY-MM-DD') AS prazo,
         to_char(g.statement_date, 'YYYY-MM-DD') AS demonstrativo, g.insurer_id, i.name AS convenio, i.ans_code, i.tiss_provider_code,
         f.id AS conta_id, f.guide_number AS fin_guia, f.authorization_number AS senha, a.protocol, p.name AS paciente, pr.name AS procedimento,
         t.cnpj, t.timezone, l.batch_id, l.batch_number, l.protocol_number, l.guide_number AS guia
    FROM claim_denials g
    JOIN insurers i ON i.id = g.insurer_id AND i.kind = 'convenio'
    JOIN financial_records f ON f.id = g.financial_record_id
    JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id
    JOIN tenants t ON t.id = g.tenant_id
    LEFT JOIN LATERAL (SELECT b.id AS batch_id, b.batch_number, b.protocol_number, it.guide_number FROM tiss_batch_items it
                         JOIN tiss_batches b ON b.id = it.batch_id WHERE it.financial_record_id = f.id AND it.active AND b.status = 'protocolado' AND it.complement_id IS NULL
                        ORDER BY b.created_at DESC LIMIT 1) l ON true
   WHERE g.status = 'aberta'
     AND NOT EXISTS (SELECT 1 FROM tiss_appeal_items x WHERE x.claim_denial_id = g.id AND x.active)`;

function conferir(g: any, hoje: string): Pendencia[] {
  const p: Pendencia[] = [];
  if (!g.batch_id) p.push({ campo: 'lote', mensagem: 'A conta não foi cobrada em lote TISS protocolado: registre o recurso à mão em Glosas' });
  else if (!/^\d{1,12}$/.test(g.protocol_number)) p.push({ campo: 'lote.protocolo', mensagem: `O protocolo do lote ${g.batch_number} ("${g.protocol_number}") não é numérico, como o TISS exige no recurso` });
  if (!g.tiss_code) p.push({ campo: 'glosa.codigo', mensagem: 'Glosa sem código TISS: informe o código do demonstrativo' });
  else if (!CODIGOS_GLOSA.has(g.tiss_code)) p.push({ campo: 'glosa.codigo', mensagem: `Código de glosa ${g.tiss_code} fora da tabela do TISS` });
  if (g.prazo < hoje) p.push({ campo: 'prazo', mensagem: `O prazo de recurso venceu em ${g.prazo.split('-').reverse().join('/')}` });
  if (!/^\d{6}$/.test(g.ans_code ?? '')) p.push({ campo: 'convenio.ans', mensagem: `Cadastre o registro ANS do convênio ${g.convenio}` });
  return p;
}

const resumo = (g: any, hoje: string) => ({
  glosa_id: g.id, valor: Number(g.amount), codigo_tiss: g.tiss_code, motivo: g.reason, prazo_recurso: g.prazo, data_demonstrativo: g.demonstrativo,
  convenio: { id: g.insurer_id, nome: g.convenio }, protocolo: g.protocol, paciente: g.paciente, procedimento: g.procedimento,
  lote: g.batch_id ? { id: g.batch_id, numero: g.batch_number, protocolo: g.protocol_number, guia: g.guia } : null,
  pendencias: conferir(g, hoje),
});

export const glosasSchema = z.object({ convenio_id: z.string().uuid().optional() });
/** Glosas abertas fora de recurso TISS, com o lote de origem e o que impede o recurso eletrônico. */
export async function glosasRecorriveis(db: Db, ctx: Ctx, q: z.infer<typeof glosasSchema>) {
  const hoje = hojeEm(ctx.timezone);
  const { rows } = await db.query(`${GLOSAS_SQL} AND ($1::uuid IS NULL OR g.insurer_id = $1) ORDER BY g.appeal_deadline, a.protocol LIMIT 500`, [q.convenio_id ?? null]);
  return { glosas: rows.map((g) => resumo(g, hoje)) };
}

export const recursoSchema = z.object({
  lote_id: z.string().uuid(),
  glosas: z.array(z.object({ glosa_id: z.string().uuid(), justificativa: z.string().trim().min(10, 'justifique o recurso').max(500) }))
    .min(1).max(500).refine((g) => new Set(g.map((x) => x.glosa_id)).size === g.length, 'glosa repetida'),
});

export async function gerarRecurso(db: Db, ctx: Ctx, b: z.infer<typeof recursoSchema>) {
  const hoje = hojeEm(ctx.timezone);
  const { rows } = await db.query(`${GLOSAS_SQL} AND g.id = ANY($1::uuid[]) FOR UPDATE OF g`, [b.glosas.map((x) => x.glosa_id)]);
  const achadas = new Map(rows.map((g) => [g.id, g]));
  const fora = b.glosas.filter((x) => !achadas.has(x.glosa_id) || achadas.get(x.glosa_id).batch_id !== b.lote_id);
  if (fora.length) throw new AppError(422, 'TISS_GLOSA_FORA', `${fora.length} glosa(s) não estão abertas, fora de recurso, numa conta deste lote`, fora.map((x) => x.glosa_id));
  const bloqueadas = rows.map((g) => ({ g, p: conferir(g, hoje) })).filter((x) => x.p.length);
  if (bloqueadas.length) throw new AppError(422, 'TISS_PENDENCIAS', `Há glosas com pendência: ${bloqueadas.map((x) => x.g.protocol).join(', ')}`,
    bloqueadas.map((x) => ({ glosa_id: x.g.id, protocolo: x.g.protocol, pendencias: x.p })));
  // uma guia de recurso por conta, uma justificativa por código de glosa
  const porGuia = new Map<string, { g0: any; itens: { g: any; justificativa: string }[] }>();
  for (const x of b.glosas) {
    const g = achadas.get(x.glosa_id);
    const k = porGuia.get(g.guia) ?? { g0: g, itens: [] };
    k.itens.push({ g, justificativa: x.justificativa });
    porGuia.set(g.guia, k);
  }
  if (porGuia.size > MAX_GUIAS) throw new AppError(422, 'TISS_LIMITE', `Um recurso leva até ${MAX_GUIAS} guias; este tem ${porGuia.size}`);
  for (const k of porGuia.values()) {
    const codigos = k.itens.map((i) => i.g.tiss_code);
    if (new Set(codigos).size !== codigos.length) throw new AppError(422, 'TISS_CODIGO_REPETIDO', `A guia ${k.g0.guia} tem duas glosas com o mesmo código: junte as justificativas numa só`);
  }

  const c0 = rows[0];
  const seq = await proximaGuia(db, ctx.tenantId);
  const numero = String(seq).padStart(8, '0');
  const total = rows.reduce((s, g) => s + Number(g.amount), 0);
  const prestador = (): No => (c0.tiss_provider_code ? el('codigoPrestadorNaOperadora', latin1(c0.tiss_provider_code, 14)) : el('cnpjContratado', c0.cnpj));
  const cabecalho = el('cabecalho', [
    el('identificacaoTransacao', [el('tipoTransacao', 'RECURSO_GLOSA'), el('sequencialTransacao', seq),
      el('dataRegistroTransacao', hoje), el('horaRegistroTransacao', horaEm(c0.timezone))]),
    el('origem', [el('identificacaoPrestador', [c0.tiss_provider_code ? el('codigoPrestadorNaOperadora', latin1(c0.tiss_provider_code, 14)) : el('CNPJ', c0.cnpj)])]),
    el('destino', [el('registroANS', c0.ans_code)]),
    el('Padrao', TISS_VERSAO),
  ]);
  const corpo = el('prestadorParaOperadora', [el('recursoGlosa', [el('guiaRecursoGlosa', [
    el('registroANS', c0.ans_code), el('numeroGuiaRecGlosaPrestador', numero), el('nomeOperadora', latin1(c0.convenio, 70)),
    el('objetoRecurso', '2'), el('dadosContratado', [prestador()]), el('numeroLote', c0.batch_number), el('numeroProtocolo', String(Number(c0.protocol_number))),
    el('opcaoRecurso', [...porGuia.values()].map((k) => el('recursoGuia', [
      el('numeroGuiaOrigem', k.g0.guia),
      k.g0.fin_guia && k.g0.fin_guia !== k.g0.guia ? el('numeroGuiaOperadora', latin1(k.g0.fin_guia, 20)) : null,
      k.g0.senha ? el('senha', latin1(k.g0.senha, 20)) : null,
      el('opcaoRecursoGuia', k.itens.map((i) => el('recursoGuiaCompleta', [el('codGlosaGuia', i.g.tiss_code), el('justificativaGuia', latin1(i.justificativa, 500))]))),
    ]))),
    el('valorTotalRecursado', total.toFixed(2)), el('dataRecurso', hoje),
  ])])]);
  const { xml, hash } = mensagem(cabecalho, corpo);

  const { rows: [r] } = await db.query(
    `INSERT INTO tiss_appeals (tenant_id, insurer_id, batch_id, seq, appeal_number, tiss_version, xml, hash, guide_count, total, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [ctx.tenantId, c0.insurer_id, b.lote_id, seq, numero, TISS_VERSAO, xml, hash, porGuia.size, total.toFixed(2), ctx.actorName]);
  for (const x of b.glosas) {
    const g = achadas.get(x.glosa_id);
    await db.query(`INSERT INTO tiss_appeal_items (tenant_id, appeal_id, claim_denial_id, guide_number, amount) VALUES ($1,$2,$3,$4,$5)`,
                   [ctx.tenantId, r.id, g.id, g.guia, g.amount]);
    await recorrerGlosa(db, ctx, g.id, { justificativa: `Recurso TISS ${numero}: ${x.justificativa}` });
  }
  await audit(db, ctx, { entity: 'tiss_appeal', entityId: r.id, action: 'recurso_gerado',
                         diff: { recurso: numero, lote: c0.batch_number, convenio: c0.convenio, guias: porGuia.size, glosas: b.glosas.length, total: total.toFixed(2), hash } });
  return { ...(await obterRecurso(db, r.id)), xml_url: `/api/v1/tiss/recursos/${r.id}/xml` };
}

// ------------------------------------------------------------------ consulta, protocolo, recusa e cancelamento
const COLS = `r.id, r.appeal_number AS numero, r.status, r.guide_count AS guias, r.total, r.hash, r.tiss_version AS versao,
  r.protocol_number AS protocolo, to_char(r.protocol_date, 'YYYY-MM-DD') AS data_protocolo, r.refusal_code AS codigo_recusa, r.refusal_note AS motivo_recusa,
  r.cancel_reason AS motivo_cancelamento, r.created_by AS gerado_por, r.created_at AS gerado_em, r.insurer_id AS convenio_id, i.name AS convenio,
  b.batch_number AS lote, b.protocol_number AS protocolo_lote`;
const FROM = `FROM tiss_appeals r JOIN insurers i ON i.id = r.insurer_id JOIN tiss_batches b ON b.id = r.batch_id`;

export async function obterRecurso(db: Db, id: string) {
  const { rows: [r] } = await db.query(`SELECT ${COLS} ${FROM} WHERE r.id = $1`, [id]);
  if (!r) throw notFound('Recurso TISS');
  const { rows: itens } = await db.query(
    `SELECT it.claim_denial_id AS glosa_id, it.guide_number AS guia, it.amount AS valor, it.active AS ativo, g.tiss_code AS codigo_tiss,
            g.status AS situacao_glosa, a.protocol AS protocolo, p.name AS paciente
       FROM tiss_appeal_items it JOIN claim_denials g ON g.id = it.claim_denial_id JOIN financial_records f ON f.id = g.financial_record_id
       JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id
      WHERE it.appeal_id = $1 ORDER BY it.guide_number, g.tiss_code`, [id]);
  return { ...r, total: Number(r.total), itens: itens.map((i) => ({ ...i, valor: Number(i.valor) })) };
}

export const listaSchema = z.object({ status: z.enum(['gerado', 'protocolado', 'recusado', 'cancelado']).optional(), convenio_id: z.string().uuid().optional() });
export async function listarRecursos(db: Db, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(`SELECT ${COLS} ${FROM} WHERE ($1::text IS NULL OR r.status = $1) AND ($2::uuid IS NULL OR r.insurer_id = $2)
                                   ORDER BY r.created_at DESC LIMIT 200`, [q.status ?? null, q.convenio_id ?? null]);
  return { recursos: rows.map((r) => ({ ...r, total: Number(r.total) })) };
}

export async function xmlDoRecurso(db: Db, id: string) {
  const { rows: [r] } = await db.query(`SELECT appeal_number, xml FROM tiss_appeals WHERE id = $1`, [id]);
  if (!r) throw notFound('Recurso TISS');
  return { nome: `recurso-glosa-tiss-${r.appeal_number}.xml`, corpo: Buffer.from(r.xml, 'latin1') };
}

async function paraAtualizar(db: Db, id: string) {
  const { rows: [r] } = await db.query(`SELECT * FROM tiss_appeals WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Recurso TISS');
  return r;
}

/** Devolve as glosas do recurso para "aberta" (recurso cancelado ou recusado: nada chegou à análise da operadora). */
async function devolverGlosas(db: Db, ctx: Ctx, id: string, numero: string, motivo: string) {
  const { rows } = await db.query(`UPDATE tiss_appeal_items SET active = false WHERE appeal_id = $1 AND active RETURNING claim_denial_id`, [id]);
  for (const { claim_denial_id: g } of rows) {
    await db.query(`UPDATE claim_denials SET status = 'aberta', appeal_text = NULL, appeal_protocol = NULL, appealed_at = NULL, appealed_by = NULL
                     WHERE id = $1 AND status = 'recorrida'`, [g]);
    await audit(db, ctx, { entity: 'claim_denial', entityId: g, action: 'recurso_desfeito', oldStatus: 'recorrida', newStatus: 'aberta', reason: motivo,
                           diff: { recurso_tiss: numero } });
  }
}

export const protocoloSchema = z.object({ numero: z.string().trim().min(1).max(12), data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
export async function registrarProtocolo(db: Db, ctx: Ctx, id: string, b: z.infer<typeof protocoloSchema>, recibo?: string) {
  const r = await paraAtualizar(db, id);
  if (r.status === 'protocolado' && r.protocol_number === b.numero) return obterRecurso(db, id);
  if (r.status !== 'gerado') throw new AppError(409, 'TISS_RECURSO_FECHADO', `O recurso ${r.appeal_number} está ${r.status}`);
  await db.query(`UPDATE tiss_appeals SET status = 'protocolado', protocol_number = $2, protocol_date = coalesce($3::date, (now() AT TIME ZONE $5)::date),
                    receipt_xml = coalesce($4, receipt_xml), updated_at = now() WHERE id = $1`, [id, b.numero, b.data ?? null, recibo ?? null, ctx.timezone]);
  await db.query(`UPDATE claim_denials g SET appeal_protocol = $2 FROM tiss_appeal_items it
                   WHERE it.appeal_id = $1 AND it.active AND g.id = it.claim_denial_id`, [id, b.numero]);
  await audit(db, ctx, { entity: 'tiss_appeal', entityId: id, action: 'recurso_protocolado', oldStatus: r.status, newStatus: 'protocolado',
                         diff: { recurso: r.appeal_number, protocolo: b.numero, via: recibo ? 'xml' : 'manual' } });
  return obterRecurso(db, id);
}

export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });
export async function cancelarRecurso(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const r = await paraAtualizar(db, id);
  if (r.status !== 'gerado') throw new AppError(409, 'TISS_RECURSO_FECHADO', `Só recurso ainda não protocolado pode ser cancelado (o ${r.appeal_number} está ${r.status})`);
  await db.query(`UPDATE tiss_appeals SET status = 'cancelado', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, b.motivo]);
  await devolverGlosas(db, ctx, id, r.appeal_number, b.motivo);
  await audit(db, ctx, { entity: 'tiss_appeal', entityId: id, action: 'recurso_cancelado', oldStatus: 'gerado', newStatus: 'cancelado', reason: b.motivo,
                         diff: { recurso: r.appeal_number } });
  return obterRecurso(db, id);
}

async function recusar(db: Db, ctx: Ctx, id: string, codigo: string | undefined, motivo: string, recibo: string) {
  const r = await paraAtualizar(db, id);
  if (r.status !== 'gerado') throw new AppError(409, 'TISS_RECURSO_FECHADO', `O recurso ${r.appeal_number} está ${r.status}`);
  await db.query(`UPDATE tiss_appeals SET status = 'recusado', refusal_code = $2, refusal_note = $3, receipt_xml = $4, updated_at = now() WHERE id = $1`,
                 [id, codigo ?? null, motivo, recibo]);
  await devolverGlosas(db, ctx, id, r.appeal_number, motivo);
  await audit(db, ctx, { entity: 'tiss_appeal', entityId: id, action: 'recurso_recusado', oldStatus: 'gerado', newStatus: 'recusado', reason: motivo,
                         diff: { recurso: r.appeal_number, glosa: codigo } });
  return obterRecurso(db, id);
}

export const reciboSchema = z.object({ xml: z.string().min(50).max(200_000), recurso_id: z.string().uuid().optional() });
/** Recibo da operadora (recebimentoRecursoGlosa): protocolo do recurso, ou recusa do arquivo (que não diz qual recurso). */
export async function importarRecibo(db: Db, ctx: Ctx, b: z.infer<typeof reciboSchema>) {
  const doc = lerXml(b.xml);
  const msg = achar(doc, 'mensagemTISS') ?? (doc.nome === 'mensagemTISS' ? doc : undefined);
  const corpo = msg && achar(msg, 'operadoraParaPrestador');
  const rec = corpo && achar(corpo, 'recebimentoRecursoGlosa');
  if (!rec) throw new AppError(422, 'TISS_NAO_RECONHECIDO', 'O arquivo não é um recibo de recurso de glosa TISS (recebimentoRecursoGlosa)');
  const avisos: string[] = [];
  const cab = achar(msg!, 'cabecalho'), hash = txt(achar(msg!, 'hash'));
  if (cab && hash && crypto.createHash('md5').update(Buffer.from(textosLidos(cab) + textosLidos(corpo!), 'latin1')).digest('hex') !== hash.toLowerCase())
    avisos.push('O hash do epílogo não confere com o conteúdo: confira se o arquivo é o original da operadora');
  const erro = achar(rec, 'mensagemErro');
  if (erro) {
    const codigo = txt(achar(erro, 'codigoGlosa'));
    const motivo = `Recusado pela operadora${codigo ? ` (glosa ${codigo})` : ''}: ${txt(achar(erro, 'descricaoGlosa')) ?? 'sem descrição'}`;
    if (!b.recurso_id) throw new AppError(422, 'TISS_INFORME_O_RECURSO', `${motivo}. O recibo de recusa não traz o número do recurso: informe qual foi`);
    return { recurso: await recusar(db, ctx, b.recurso_id, codigo && CODIGOS_GLOSA.has(codigo) ? codigo : undefined, motivo.slice(0, 300), b.xml), avisos };
  }
  const prot = achar(rec, 'protocoloRecebimento');
  const numero = txt(prot && achar(prot, 'nrProtocoloRecursoGlosa')), lote = txt(prot && achar(prot, 'numeroLote'));
  if (!prot || !numero || !lote) throw new AppError(422, 'TISS_RESPOSTA_INCOMPLETA', 'Recibo sem nrProtocoloRecursoGlosa ou numeroLote');
  // o recibo traz o lote e as guias recorridas; acha o recurso deste lote que cobre essas guias
  const guias = new Set(todos(prot, 'numeroGuiaOrigem').map((g) => g.texto.trim()));
  const { rows } = await db.query(
    `SELECT r.id, r.status, r.protocol_number, array_agg(it.guide_number) AS guias FROM tiss_appeals r JOIN tiss_batches b ON b.id = r.batch_id
       JOIN tiss_appeal_items it ON it.appeal_id = r.id
      WHERE b.batch_number = $1 AND (r.status = 'gerado' OR r.protocol_number = $2) AND ($3::uuid IS NULL OR r.id = $3) GROUP BY r.id`, [lote, numero, b.recurso_id ?? null]);
  const cand = rows.filter((r) => r.protocol_number === numero || !guias.size || [...guias].every((g) => r.guias.includes(g)));
  if (!cand.length) throw new AppError(404, 'TISS_RECURSO_DESCONHECIDO', `Nenhum recurso em aberto do lote ${lote} com essas guias`);
  if (cand.length > 1) throw new AppError(409, 'TISS_RECURSO_AMBIGUO', `Mais de um recurso em aberto do lote ${lote}: informe qual`, cand.map((r) => r.id));
  const recebido = txt(achar(prot, 'dataRecebimentoRecurso'));
  return { recurso: await registrarProtocolo(db, ctx, cand[0].id, { numero, data: recebido }, b.xml), avisos };
}
