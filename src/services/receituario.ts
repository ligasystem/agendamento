/**
 * Receituário ambulatorial (ADR-097): receita impressa a partir de um atendimento, em nome do médico do atendimento
 * (nome e conselho congelados), que assina à mão.
 *  - simples: uma via, sem validade sanitária;
 *  - controle especial (listas C1/C5 da Portaria SVS/MS 344/1998): duas vias (1ª farmácia, 2ª paciente), validade de
 *    30 dias, até 60 dias de tratamento por item, endereço do emitente e do paciente, campos do comprador e do fornecedor;
 *  - antimicrobiano (RDC 471/2021): duas vias (1ª paciente, 2ª farmácia), validade de 10 dias, com o campo da dispensação.
 * Notificação de Receita A e B não sai daqui: usa o talão numerado da Vigilância Sanitária (ou o SNCR).
 * A receita eletrônica de controle especial (RDC 1000/2025) pede assinatura ICP-Brasil e numeração do SNCR, fora deste módulo.
 * Emite-se no dia do atendimento ou no seguinte; cancelar exige motivo. Código de verificação conferido em /verificar.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { audit } from './audit.js';
import { ATIVOS, ESTILO_IMPRESSO, MEDICOS, abreviar, codigoVerificacao, diaIso, formatarVerificacao, somaDias } from './atestados.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const ator = (ctx: Ctx) => `${ctx.actorName} (${ctx.role})`;
export const VALIDADE_DIAS = { simples: null, controle_especial: 30, antimicrobiano: 10 } as const;
export const MAX_TRATAMENTO_CONTROLE = 60;
/** Emite-se no dia do atendimento ou no seguinte (a receita é do ato médico). */
export const PRAZO_EMISSAO_DIAS = 1;

export const VIAS = {
  oral: 'Uso oral', sublingual: 'Uso sublingual', topica: 'Uso tópico', oftalmica: 'Uso oftálmico', otologica: 'Uso otológico',
  nasal: 'Uso nasal', inalatoria: 'Uso inalatório', retal: 'Uso retal', vaginal: 'Uso vaginal', subcutanea: 'Uso subcutâneo',
  intramuscular: 'Uso intramuscular', endovenosa: 'Uso endovenoso', transdermica: 'Uso transdérmico',
} as const;
const item = z.object({
  medicamento: z.string().trim().min(2).max(200),
  quantidade: z.string().trim().min(1).max(80),
  posologia: z.string().trim().min(3).max(300),
  via: z.enum(Object.keys(VIAS) as [keyof typeof VIAS]).default('oral'),
  duracao_dias: z.number().int().min(1).max(365).optional(),
}).strict();
export const emitirSchema = z.object({
  tipo: z.enum(['simples', 'controle_especial', 'antimicrobiano']),
  protocolo: z.string().trim().min(3).max(40),
  itens: z.array(item).min(1).max(10),
  endereco_paciente: z.string().trim().min(10).max(300).optional(),
  // controle especial: quem emite confirma que são substâncias das listas C (A e B têm talão próprio)
  confirma_listas_c: z.boolean().optional(),
}).strict();
export const configSchema = z.object({
  endereco: z.string().trim().min(10).max(300),
  cidade_uf: z.string().trim().regex(/^.{2,80}\/[A-Z]{2}$/, 'use Cidade/UF, ex.: São Paulo/SP'),
  telefone: z.string().trim().min(8).max(30).optional(),
}).strict();
export const listaSchema = z.object({
  busca: z.string().trim().max(40).optional(),
  tipo: z.enum(['simples', 'controle_especial', 'antimicrobiano']).optional(),
});
export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });

export const TITULO = { simples: 'Receituário', controle_especial: 'Receituário de controle especial', antimicrobiano: 'Receituário de antimicrobiano' } as const;

// ---------------------------------------------------------------- configuração do emitente

export async function verConfig(db: Db) {
  const { rows: [c] } = await db.query(`SELECT address, city_uf, phone, updated_at, updated_by FROM tenant_prescription`);
  return c ? { endereco: c.address, cidade_uf: c.city_uf, telefone: c.phone, atualizado_em: c.updated_at, atualizado_por: c.updated_by } : null;
}
export async function salvarConfig(db: Db, ctx: Ctx, b: z.infer<typeof configSchema>) {
  await db.query(
    `INSERT INTO tenant_prescription (tenant_id, address, city_uf, phone, updated_by) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id) DO UPDATE SET address = EXCLUDED.address, city_uf = EXCLUDED.city_uf, phone = EXCLUDED.phone,
                                           updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [ctx.tenantId, b.endereco, b.cidade_uf, b.telefone ?? null, ator(ctx)]);
  await audit(db, ctx, { entity: 'tenant_prescription', entityId: ctx.tenantId, action: 'alteracao', diff: b });
  return verConfig(db);
}

// ---------------------------------------------------------------- emitir

export async function emitir(db: Db, ctx: Ctx, b: z.infer<typeof emitirSchema>) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.protocol, a.status, a.start_at, a.patient_id, pf.id AS prof_id, pf.name AS prof_nome, pf.kind AS prof_tipo, pf.council AS prof_conselho
       FROM appointments a LEFT JOIN professionals pf ON pf.id = a.professional_id WHERE a.protocol = $1`, [b.protocolo]);
  if (!a) throw notFound('Atendimento');
  if (!ATIVOS.includes(a.status)) throw new AppError(422, 'ATENDIMENTO_NAO_REALIZADO', 'Só se emite receita de um atendimento em andamento ou realizado');
  if (!a.prof_id || !MEDICOS.includes(a.prof_tipo)) throw new AppError(422, 'SEM_MEDICO', 'O atendimento não tem médico: a receita sai em nome do médico do atendimento');
  if (!a.prof_conselho) throw new AppError(422, 'SEM_CONSELHO', `Cadastre o CRM de ${a.prof_nome} (Cadastro → Profissionais) antes de emitir a receita`);
  const tz = ctx.timezone, dia = diaIso(a.start_at, tz), hoje = diaIso(new Date(), tz);
  if (hoje > somaDias(dia, PRAZO_EMISSAO_DIAS))
    throw new AppError(422, 'FORA_DO_PRAZO', 'A receita se emite no dia do atendimento ou no seguinte. Para uma 2ª via, imprima a já emitida');

  let emitente: { address: string; city_uf: string; phone: string | null } | null = null;
  if (b.tipo === 'controle_especial') {
    if (b.confirma_listas_c !== true)
      throw new AppError(422, 'CONFIRME_LISTA_C', 'Confirme que são substâncias das listas C (C1/C5). Listas A e B usam a notificação de receita (talão da Vigilância Sanitária)');
    if (!b.endereco_paciente) throw new AppError(422, 'SEM_ENDERECO_PACIENTE', 'A receita de controle especial exige o endereço completo do paciente');
    ({ rows: [emitente] } = await db.query(`SELECT address, city_uf, phone FROM tenant_prescription`));
    if (!emitente) throw new AppError(422, 'SEM_DADOS_DO_HOSPITAL', 'Cadastre o endereço do hospital para o receituário (aba Receitas → Dados do emitente) antes');
    const longo = b.itens.find((i) => !i.duracao_dias || i.duracao_dias > MAX_TRATAMENTO_CONTROLE);
    if (longo) throw new AppError(422, 'TRATAMENTO_ACIMA_DO_LIMITE',
      `Controle especial: informe a duração de cada item, até ${MAX_TRATAMENTO_CONTROLE} dias de tratamento (${longo.medicamento})`);
  }
  if (b.tipo === 'antimicrobiano' && b.itens.some((i) => !i.duracao_dias))
    throw new AppError(422, 'SEM_DURACAO', 'Antimicrobiano: informe a duração do tratamento de cada item');
  if (!emitente) emitente = (await db.query(`SELECT address, city_uf, phone FROM tenant_prescription`)).rows[0] ?? null;

  const validade = VALIDADE_DIAS[b.tipo] ? somaDias(hoje, VALIDADE_DIAS[b.tipo]!) : null;
  const ano = hoje.slice(0, 4);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('receita:codigo:' || $1))`, [ctx.tenantId]);
  const { rows: [n] } = await db.query(`SELECT count(*)::int + 1 AS n FROM outpatient_prescriptions WHERE code LIKE $1`, [`REC-${ano}-%`]);
  const code = `REC-${ano}-${String(n.n).padStart(6, '0')}`;
  const itens = b.itens.map((i) => ({ medicamento: i.medicamento, quantidade: i.quantidade, posologia: i.posologia, via: i.via, duracao_dias: i.duracao_dias ?? null }));
  const hash = sha(JSON.stringify({ code, tipo: b.tipo, hospital: ctx.tenantName, medico: [a.prof_nome, a.prof_conselho], paciente: a.patient_id, itens, validade,
                                    endereco_paciente: b.endereco_paciente ?? null }));
  const { rows: [r] } = await db.query(
    `INSERT INTO outpatient_prescriptions (tenant_id, code, kind, patient_id, appointment_id, professional_id, professional_name, professional_council,
        issuer_address, issuer_city_uf, issuer_phone, patient_address, items, valid_until, content_sha256, verification_code, issued_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [ctx.tenantId, code, b.tipo, a.patient_id, a.id, a.prof_id, a.prof_nome, a.prof_conselho,
     emitente?.address ?? null, emitente?.city_uf ?? null, emitente?.phone ?? null,
     b.tipo === 'controle_especial' ? b.endereco_paciente : null, JSON.stringify(itens), validade, hash, codigoVerificacao(), ator(ctx)]);
  await audit(db, ctx, { entity: 'prescription', entityId: r.id, action: 'emissao',
    diff: { codigo: code, tipo: b.tipo, protocolo: a.protocol, itens: itens.length } });
  return ver(db, r.id);
}

// ---------------------------------------------------------------- consultar

const SQL = `SELECT r.*, p.name AS paciente, p.medical_record, a.protocol, t.timezone AS tz FROM outpatient_prescriptions r
               JOIN patients p ON p.id = r.patient_id JOIN appointments a ON a.id = r.appointment_id JOIN tenants t ON t.id = r.tenant_id`;
const view = (r: any) => {
  const validade = r.valid_until ? diaIso(r.valid_until, 'UTC') : null;
  const vencida = !!validade && validade < diaIso(new Date(), r.tz);   // hoje no fuso do hospital: em UTC, depois das 21h a receita venceria um dia antes
  return {
    id: r.id, codigo: r.code, tipo: r.kind as keyof typeof TITULO,
    situacao: r.cancelled_at ? 'cancelada' : vencida ? 'vencida' : 'valida',
    paciente: { nome: r.paciente as string, prontuario: r.medical_record as string, endereco: r.patient_address as string | null }, protocolo: r.protocol,
    medico: { nome: r.professional_name as string, conselho: r.professional_council as string },
    emitente: r.issuer_address ? { endereco: r.issuer_address as string, cidade_uf: r.issuer_city_uf as string, telefone: r.issuer_phone as string | null } : null,
    itens: r.items as { medicamento: string; quantidade: string; posologia: string; via: keyof typeof VIAS; duracao_dias: number | null }[],
    validade, hash: r.content_sha256 as string, verificacao: formatarVerificacao(r.verification_code),
    emitida_por: r.issued_by, emitida_em: r.issued_at as Date,
    cancelamento: r.cancelled_at ? { em: r.cancelled_at, por: r.cancelled_by, motivo: r.cancel_reason } : null,
  };
};
export type Receita = ReturnType<typeof view>;

export async function ver(db: Db, id: string) {
  const { rows: [r] } = await db.query(`${SQL} WHERE r.id = $1`, [id]);
  if (!r) throw notFound('Receita');
  return view(r);
}
export async function listar(db: Db, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(
    `${SQL} WHERE ($1::text IS NULL OR upper(p.medical_record) = upper($1) OR upper(a.protocol) = upper($1) OR upper(r.code) = upper($1))
        AND ($2::text IS NULL OR r.kind = $2) ORDER BY r.issued_at DESC LIMIT 200`, [q.busca || null, q.tipo ?? null]);
  return { receitas: rows.map(view) };
}
export async function cancelar(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const { rows: [r] } = await db.query(`SELECT cancelled_at FROM outpatient_prescriptions WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound('Receita');
  if (r.cancelled_at) throw new AppError(409, 'JA_CANCELADA', 'A receita já foi cancelada');
  await db.query(`UPDATE outpatient_prescriptions SET cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`, [id, ator(ctx), b.motivo]);
  await audit(db, ctx, { entity: 'prescription', entityId: id, action: 'cancelamento', reason: b.motivo });
  return ver(db, id);
}
/** Do paciente (portal): as não canceladas dos últimos 12 meses. */
export async function doPaciente(db: Db, patientId: string) {
  const { rows } = await db.query(`${SQL} WHERE r.patient_id = $1 AND r.cancelled_at IS NULL AND r.issued_at > now() - interval '12 months'
                                    ORDER BY r.issued_at DESC LIMIT 30`, [patientId]);
  return rows.map(view);
}

// ---------------------------------------------------------------- impressão

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const diaBR = (d: Date | string, tz: string) => new Date(d).toLocaleDateString('pt-BR', { timeZone: tz });
const isoBR = (d: string) => d.split('-').reverse().join('/');
const VIAS_PAPEL = {
  controle_especial: ['1ª via: farmácia (retida)', '2ª via: paciente'],
  antimicrobiano: ['1ª via: paciente', '2ª via: farmácia (retida)'],
} as const;

function uma(r: Receita, hospital: string, tz: string, url: string, rotuloVia: string | null) {
  const em = r.emitente;
  const itens = r.itens.map((i, k) => `<li><div class="med"><b>${esc(i.medicamento)}</b><span class="qt">${esc(i.quantidade)}</span></div>
<div>${esc(VIAS[i.via] ?? i.via)}: ${esc(i.posologia)}${i.duracao_dias ? ` (por ${i.duracao_dias} dia${i.duracao_dias > 1 ? 's' : ''})` : ''}</div></li>`).join('');
  const extra = r.tipo === 'controle_especial'
    ? `<div class="caixas"><div class="caixa"><b>Identificação do comprador</b><br>Nome:<br>RG: &nbsp; &nbsp; &nbsp; Órgão emissor:<br>Endereço:<br>Cidade/UF: &nbsp; &nbsp; Telefone:</div>
<div class="caixa"><b>Identificação do fornecedor</b><br><br>Assinatura do farmacêutico<br>Data: ___/___/_____</div></div>`
    : r.tipo === 'antimicrobiano' ? `<div class="caixa"><b>Dispensação</b> (farmácia): data ___/___/_____ · quantidade aviada ______ · lote ______</div>` : '';
  return `<div class="doc rec">${r.situacao === 'cancelada' ? `<div class="card erro">Receita CANCELADA em ${esc(diaBR(r.cancelamento!.em, tz))}: ${esc(r.cancelamento!.motivo)}</div>` : ''}
<div class="topo-rec"><div><b>${esc(hospital)}</b>${em ? `<br><span class="muted">${esc(em.endereco)} · ${esc(em.cidade_uf)}${em.telefone ? ` · ${esc(em.telefone)}` : ''}</span>` : ''}</div>
${rotuloVia ? `<div class="via">${esc(rotuloVia)}</div>` : ''}</div>
<h1>${esc(TITULO[r.tipo])}</h1>
<p><b>Paciente:</b> ${esc(r.paciente.nome)}${r.paciente.endereco ? `<br><b>Endereço:</b> ${esc(r.paciente.endereco)}` : ''}</p>
<ol class="itens">${itens}</ol>
<p>${esc(diaBR(r.emitida_em, tz))}.${r.validade ? ` Válida até ${esc(isoBR(r.validade))}.` : ''}</p>
<div class="assinatura"><div class="linha-ass"></div>${esc(r.medico.nome)}<br>${esc(r.medico.conselho)}<div class="muted">assinatura e carimbo</div></div>
${extra}
<p class="muted small">Receita ${esc(r.codigo)} · código de verificação <b>${esc(r.verificacao)}</b> · confira em ${esc(url)}</p></div>`;
}

export const ESTILO_RECEITA = `.rec .topo-rec{display:flex;justify-content:space-between;gap:12px;align-items:flex-start}.rec .via{border:1px solid #1f2933;border-radius:6px;padding:2px 8px;font-size:.85rem;white-space:nowrap}
.rec h1{text-align:center;margin:16px 0}.itens li{margin:10px 0}.med{display:flex;justify-content:space-between;gap:12px;border-bottom:1px dotted #9aa5ae}.qt{white-space:nowrap}
.caixas{display:flex;gap:10px;flex-wrap:wrap}.caixa{flex:1;min-width:240px;border:1px solid #9aa5ae;border-radius:6px;padding:8px 10px;margin:8px 0;font-size:.85rem;line-height:1.9}
.quebra{page-break-after:always;break-after:page;height:16px}`;

/** Corpo imprimível: uma via (simples) ou duas, uma por página. */
export function corpoImpresso(r: Receita, hospital: string, tz: string, url: string) {
  const vias = r.tipo === 'simples' ? [null] : VIAS_PAPEL[r.tipo];
  return vias.map((v) => uma(r, hospital, tz, url, v)).join('<div class="quebra"></div>');
}

export function paginaImpressa(r: Receita, hospital: string, tz: string, url: string, topo = '') {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(TITULO[r.tipo])} ${esc(r.codigo)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;padding:20px 16px 48px;color:#1f2933;background:#f7f9fa;line-height:1.5}
.muted{color:#5f6b76}.card{border:1px solid #f3b2b2;background:#fdecec;border-radius:12px;padding:10px 14px;margin:10px 0}${ESTILO_IMPRESSO}${ESTILO_RECEITA}</style></head>
<body>${topo}${corpoImpresso(r, hospital, tz, url)}<p class="muted small naoimprime">Imprima pelo navegador (Ctrl+P)${r.tipo === 'simples' ? '' : '; sai uma via por página'}. Hash do conteúdo: ${esc(r.hash)}</p></body></html>`;
}

// ---------------------------------------------------------------- conferência pública

/** Sem login: do código de verificação à receita. */
export async function localizar(db: Db, codigo: string) {
  const c = codigo.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-HJ-NP-Z2-9]{10}$/.test(c)) return null;
  const { rows: [r] } = await db.query(`SELECT * FROM prescription_lookup($1)`, [c]);
  return (r ?? null) as { prescription_id: string; tenant_id: string } | null;
}
/** A farmácia confere o que foi receitado (para notar rasura ou quantidade alterada), com o paciente abreviado e sem endereço. */
export async function conferencia(db: Db, id: string, tenantId: string) {
  const r = await ver(db, id);
  const { rows: [t] } = await db.query(`SELECT name, timezone FROM tenants WHERE id = $1`, [tenantId]);
  return { hospital: t.name as string, tz: t.timezone as string, codigo: r.codigo, tipo: r.tipo, situacao: r.situacao,
           cancelada_em: r.cancelamento?.em ?? null, paciente: abreviar(r.paciente.nome), medico: r.medico, emitida_em: r.emitida_em,
           validade: r.validade, itens: r.itens.map((i) => ({ medicamento: i.medicamento, quantidade: i.quantidade, posologia: i.posologia,
                                                             via: VIAS[i.via] ?? i.via, duracao_dias: i.duracao_dias })), hash: r.hash };
}
