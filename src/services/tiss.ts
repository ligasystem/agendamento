/**
 * Padrão TISS 4.03.00 (ANS): guia de solicitação SP/SADT e resposta de autorização (ADR-063).
 * - Gera a mensagem SOLICITACAO_PROCEDIMENTOS de um atendimento que espera autorização, em ISO-8859-1, com o hash MD5
 *   do epílogo. O XML segue docs/tiss/schemas-4.03.00 (o e2e valida cada guia contra o XSD oficial).
 * - Antes de gerar, lista o que falta (carteirinha, registro ANS, CNES, conselho e CBO do solicitante…), em vez de
 *   deixar a operadora recusar o arquivo.
 * - Importa a resposta da operadora (autorizacaoServicos/situacaoAutorizacao) e atualiza a autorização do atendimento
 *   pelo mesmo caminho do registro manual (auditoria e webhook appointment.authorization_updated).
 * O envio pelo webservice de cada operadora fica fora: o faturamento baixa o XML e envia pelo portal da operadora.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { CBOS, CODIGOS_GLOSA, CONSELHO, STATUS_SOLICITACAO, TISS_VERSAO, UF_IBGE } from '../lib/tissDominios.js';
import { audit } from './audit.js';
import { updateAuthorization } from './appointments.js';

// ------------------------------------------------------------------ XML: montagem, hash e leitura
export type No = { nome: string; filhos?: No[]; texto?: string };
export const el = (nome: string, conteudo: string | number | (No | null | undefined | false)[]): No =>
  Array.isArray(conteudo) ? { nome, filhos: conteudo.filter(Boolean) as No[] } : { nome, texto: String(conteudo) };

/** Só caracteres de ISO-8859-1 (o resto vira "?"), sem quebras, no tamanho do campo. */
export const latin1 = (s: string, max: number) => s.replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7e\xa0-\xff]/g, '?').trim().slice(0, max);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function serializar(n: No, nivel = 0): string {
  const ind = '  '.repeat(nivel);
  if (n.texto !== undefined) return `${ind}<ans:${n.nome}>${esc(n.texto)}</ans:${n.nome}>\n`;
  return `${ind}<ans:${n.nome}>\n${n.filhos!.map((f) => serializar(f, nivel + 1)).join('')}${ind}</ans:${n.nome}>\n`;
}
const textos = (n: No): string => (n.texto !== undefined ? n.texto : n.filhos!.map(textos).join(''));
/** Hash do epílogo: MD5 do conteúdo de todos os elementos (sem as tags), em ordem, menos o epílogo, em ISO-8859-1. */
export const hashTiss = (partes: No[]) => crypto.createHash('md5').update(Buffer.from(partes.map(textos).join(''), 'latin1')).digest('hex');

export function mensagem(cabecalho: No, corpo: No) {
  const hash = hashTiss([cabecalho, corpo]);
  const xml = `<?xml version="1.0" encoding="ISO-8859-1"?>\n<ans:mensagemTISS xmlns:ans="http://www.ans.gov.br/padroes/tiss/schemas">\n`
    + serializar(cabecalho, 1) + serializar(corpo, 1) + serializar(el('epilogo', [el('hash', hash)]), 1) + '</ans:mensagemTISS>\n';
  return { xml, hash };
}

/** Leitor mínimo de XML (elementos, texto, CDATA, entidades); ignora atributos, prefixos, comentários e declarações. */
export type Lido = { nome: string; filhos: Lido[]; texto: string };
export function lerXml(xml: string): Lido {
  const raiz: Lido = { nome: '#', filhos: [], texto: '' };
  const pilha = [raiz];
  const ent = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
                 : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()]);
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w.:-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const topo = pilha[pilha.length - 1];
    if (m[1] !== undefined) topo.texto += m[1];
    else if (m[3]) {
      const nome = m[3].replace(/^.*:/, '');
      if (m[2]) { if (pilha.length > 1 && topo.nome === nome) pilha.pop(); else throw new AppError(422, 'XML_INVALIDO', `XML malformado perto de </${m[3]}>`); }
      else { const n: Lido = { nome, filhos: [], texto: '' }; topo.filhos.push(n); if (!m[5]) pilha.push(n); }
    } else if (m[6] !== undefined) topo.texto += ent(m[6]);
  }
  if (pilha.length !== 1) throw new AppError(422, 'XML_INVALIDO', 'XML incompleto (elemento sem fechamento)');
  return raiz;
}
export const achar = (n: Lido, nome: string): Lido | undefined => {
  for (const f of n.filhos) { if (f.nome === nome) return f; const r = achar(f, nome); if (r) return r; }
};
export const todos = (n: Lido, nome: string, out: Lido[] = []): Lido[] => { for (const f of n.filhos) { if (f.nome === nome) out.push(f); todos(f, nome, out); } return out; };
export const txt = (n: Lido | undefined) => n?.texto.trim() || undefined;
export const textosLidos = (n: Lido): string => (n.filhos.length ? n.filhos.map(textosLidos).join('') : n.texto.trim());

// ------------------------------------------------------------------ dados do hospital para o TISS
export const configSchema = z.object({
  cnes: z.string().transform((v) => v.replace(/\D/g, '')).refine((v) => /^\d{7}$/.test(v), 'CNES com 7 dígitos').nullable(),
  uf: z.string().trim().toUpperCase().refine((v) => v in UF_IBGE, 'UF inválida').nullable(),
});
export async function lerConfig(db: Db) {
  const { rows: [c] } = await db.query(`SELECT cnes, uf FROM tenant_tiss`);
  return { versao: TISS_VERSAO, cnes: c?.cnes ?? null, uf: c?.uf ?? null };
}
export async function salvarConfig(db: Db, ctx: Ctx, b: z.infer<typeof configSchema>) {
  await db.query(`INSERT INTO tenant_tiss (tenant_id, cnes, uf, updated_by) VALUES ($1,$2,$3,$4)
                  ON CONFLICT (tenant_id) DO UPDATE SET cnes = EXCLUDED.cnes, uf = EXCLUDED.uf, updated_at = now(), updated_by = EXCLUDED.updated_by`,
                 [ctx.tenantId, b.cnes, b.uf, ctx.actorName]);
  await audit(db, ctx, { entity: 'tenant_tiss', entityId: ctx.tenantId, action: 'tiss_configurado', diff: b });
  return lerConfig(db);
}

// ------------------------------------------------------------------ solicitação SP/SADT
/** "CRM-SP 100003", "COREN/SP 2001", "CRN-3 4001" → conselho, UF e número. */
export function lerConselho(c: string | null, ufHospital: string | null) {
  const m = (c ?? '').toUpperCase().match(/^\s*([A-Z]+)\s*[-/ ]?\s*([A-Z]{2}|\d{1,2})?\s*[- ]?\s*(\d[\d.\-]*)\s*$/);
  if (!m) return null;
  const uf = m[2] && /^[A-Z]{2}$/.test(m[2]) ? m[2] : ufHospital;
  return { sigla: m[1], codigo: CONSELHO[m[1]] ?? '10', numero: m[3].replace(/\D/g, ''), uf };
}

export const solicitanteSchema = z.object({
  nome: z.string().trim().min(3).max(70),
  conselho: z.string().trim().toUpperCase().max(10),
  numero: z.string().trim().regex(/^\d{1,15}$/, 'número do conselho só com dígitos'),
  uf: z.string().trim().toUpperCase().refine((v) => v in UF_IBGE, 'UF inválida'),
  cbo: z.string().trim().regex(/^\d{6}$/),
});
export const gerarSchema = z.object({
  agendamento_id: z.string().uuid(),
  carater: z.enum(['eletiva', 'urgencia']).default('eletiva'),
  indicacao_clinica: z.string().trim().max(500).optional(),
  quantidade: z.number().int().min(1).max(999).default(1),
  solicitante: solicitanteSchema.optional(),      // médico de fora (pedido externo) ou quando o atendimento não tem profissional
});

const SQL_ATENDIMENTO = `
  SELECT a.id, a.protocol, a.status AS ag_status, a.start_at, f.id AS fin_id, f.status AS fin_status, f.insurer_id,
            i.name AS convenio, i.kind AS convenio_tipo, i.ans_code, i.tiss_provider_code,
            p.name AS paciente, p.card_number, p.card_valid_until,
            pr.code AS proc_code, pr.name AS proc_name,
            pf.name AS prof_nome, pf.council AS prof_conselho, pf.cbo AS prof_cbo,
            t.name AS hospital, t.cnpj, t.timezone, tt.cnes, tt.uf,
            g.id AS guia_id, g.seq, g.guide_number, g.status AS guia_status
       FROM appointments a JOIN financial_records f ON f.appointment_id = a.id
       JOIN patients p ON p.id = a.patient_id JOIN procedures pr ON pr.id = a.procedure_id
       JOIN tenants t ON t.id = a.tenant_id LEFT JOIN tenant_tiss tt ON tt.tenant_id = a.tenant_id
       LEFT JOIN insurers i ON i.id = f.insurer_id LEFT JOIN professionals pf ON pf.id = a.professional_id
       LEFT JOIN tiss_guides g ON g.financial_record_id = f.id
      WHERE a.id = ANY($1::uuid[])`;
async function carregar(db: Db, appointmentId: string) {
  const { rows: [r] } = await db.query(`${SQL_ATENDIMENTO} FOR UPDATE OF f`, [[appointmentId]]);
  if (!r) throw notFound('Agendamento');
  return r;
}

type Pendencia = { campo: string; mensagem: string };
function conferir(r: any, b: Pick<z.infer<typeof gerarSchema>, 'solicitante'>, hoje: string) {
  const p: Pendencia[] = [];
  const add = (campo: string, mensagem: string) => p.push({ campo, mensagem });
  if (r.convenio_tipo !== 'convenio') add('convenio', 'Só atendimento de convênio tem guia TISS');
  if (r.fin_status !== 'pendente_autorizacao') add('status', `A autorização está "${r.fin_status}", não pendente`);
  if (!['agendado', 'confirmado'].includes(r.ag_status)) add('agendamento', `Agendamento ${r.ag_status}`);
  if (!/^\d{6}$/.test(r.ans_code ?? '')) add('convenio.ans', `Cadastre o registro ANS do convênio ${r.convenio ?? ''} (6 dígitos)`);
  if (!r.cnes) add('hospital.cnes', 'Cadastre o CNES do hospital (TISS, admin)');
  if (!r.card_number) add('paciente.carteirinha', 'Paciente sem número da carteirinha');
  else if (r.card_number.length > 20) add('paciente.carteirinha', 'Carteirinha com mais de 20 caracteres');
  if (r.card_valid_until && String(r.card_valid_until) < hoje) add('paciente.carteirinha', `Carteirinha vencida em ${r.card_valid_until}`);
  if (!/^\d{8}/.test(r.proc_code)) add('procedimento.tuss', `O código do procedimento (${r.proc_code}) não começa pelo TUSS de 8 dígitos`);
  if (!b.solicitante) {
    if (!r.prof_nome) add('solicitante', 'Atendimento sem profissional: informe o médico solicitante');
    else {
      const c = lerConselho(r.prof_conselho, r.uf);
      if (!c) add('solicitante.conselho', `Conselho de ${r.prof_nome} ilegível ("${r.prof_conselho ?? ''}"); use o formato CRM-SP 123456`);
      else if (!c.uf || !(c.uf in UF_IBGE)) add('solicitante.uf', `UF do conselho de ${r.prof_nome}: cadastre a UF do hospital (TISS, admin)`);
      if (!r.prof_cbo) add('solicitante.cbo', `Cadastre o CBO de ${r.prof_nome}`);
      else if (!CBOS.has(r.prof_cbo)) add('solicitante.cbo', `CBO ${r.prof_cbo} de ${r.prof_nome} não está na tabela do TISS`);
    }
  } else if (!CBOS.has(b.solicitante.cbo)) add('solicitante.cbo', `CBO ${b.solicitante.cbo} não está na tabela do TISS`);
  return p;
}

/** Próximo número de guia do prestador: um só sequencial para solicitações (tiss_guides) e cobranças (lotes). */
export async function proximaGuia(db: Db, tenantId: string) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('tiss:' || $1))`, [tenantId]);
  return (await db.query(`SELECT greatest((SELECT max(seq) FROM tiss_guides), (SELECT max(guide_seq) FROM tiss_batch_items), (SELECT max(seq) FROM tiss_appeals), 0) + 1 AS n`)).rows[0].n as number;
}
export const hojeEm = (tz: string) => new Date().toLocaleDateString('sv-SE', { timeZone: tz });
export const horaEm = (tz: string) => new Date().toLocaleTimeString('sv-SE', { timeZone: tz, hour12: false });

/** Atendimentos de convênio esperando autorização, com a guia (se já gerada) e o que falta para gerar. */
export async function pendentes(db: Db, insurerId?: string) {
  const { rows } = await db.query(
    `SELECT a.id FROM appointments a JOIN financial_records f ON f.appointment_id = a.id JOIN insurers i ON i.id = f.insurer_id
      WHERE f.status = 'pendente_autorizacao' AND i.kind = 'convenio' AND a.status IN ('agendado','confirmado')
        AND ($1::uuid IS NULL OR f.insurer_id = $1) ORDER BY a.start_at LIMIT 200`, [insurerId ?? null]);
  const lidos = rows.length ? (await db.query(`${SQL_ATENDIMENTO} ORDER BY a.start_at`, [rows.map((x) => x.id)])).rows : [];
  const out = [];
  for (const r of lidos) {
    const id = r.id;
    out.push({ agendamento_id: id, protocolo: r.protocol, data: r.start_at, paciente: r.paciente, procedimento: r.proc_name, convenio: r.convenio,
               profissional: r.prof_nome, guia: r.guia_id ? { id: r.guia_id, numero: r.guide_number, status: r.guia_status } : null,
               pendencias: conferir(r, {}, hojeEm(r.timezone)) });
  }
  return { atendimentos: out };
}

export async function gerarGuia(db: Db, ctx: Ctx, b: z.infer<typeof gerarSchema>) {
  const r = await carregar(db, b.agendamento_id);
  const hoje = hojeEm(r.timezone);
  const pend = conferir(r, b, hoje);
  if (r.guia_id && !['gerada', 'em_analise', 'aguardando_justificativa', 'aguardando_documentacao'].includes(r.guia_status))
    pend.push({ campo: 'guia', mensagem: `A guia ${r.guide_number} já foi respondida (${r.guia_status})` });
  if (pend.length) throw new AppError(422, 'TISS_PENDENCIAS', `Faltam dados para a guia TISS: ${pend.map((x) => x.mensagem).join('; ')}`, pend);

  // número da guia do prestador: sequencial por hospital; gerar de novo (dados corrigidos) mantém o número
  let seq = r.seq as number | null;
  if (!seq) seq = await proximaGuia(db, ctx.tenantId);
  const numero = String(seq).padStart(8, '0');
  const prestador = r.tiss_provider_code ? el('codigoPrestadorNaOperadora', latin1(r.tiss_provider_code, 14)) : el('cnpjContratado', r.cnpj);
  const c = b.solicitante
    ? { nome: b.solicitante.nome, codigo: CONSELHO[b.solicitante.conselho] ?? '10', numero: b.solicitante.numero, uf: b.solicitante.uf, cbo: b.solicitante.cbo }
    : { nome: r.prof_nome, ...lerConselho(r.prof_conselho, r.uf)!, cbo: r.prof_cbo };

  const cabecalho = el('cabecalho', [
    el('identificacaoTransacao', [
      el('tipoTransacao', 'SOLICITACAO_PROCEDIMENTOS'), el('sequencialTransacao', seq),
      el('dataRegistroTransacao', hoje), el('horaRegistroTransacao', horaEm(r.timezone)),
    ]),
    el('origem', [el('identificacaoPrestador', [r.tiss_provider_code ? el('codigoPrestadorNaOperadora', latin1(r.tiss_provider_code, 14)) : el('CNPJ', r.cnpj)])]),
    el('destino', [el('registroANS', r.ans_code)]),
    el('Padrao', TISS_VERSAO),
  ]);
  const corpo = el('prestadorParaOperadora', [el('solicitacaoProcedimento', [el('solicitacaoSP-SADT', [
    el('cabecalhoSolicitacao', [el('registroANS', r.ans_code), el('numeroGuiaPrestador', numero)]),
    el('tipoEtapaAutorizacao', '1'),
    el('dadosBeneficiario', [el('numeroCarteira', latin1(r.card_number, 20)), el('atendimentoRN', 'N')]),
    el('dadosSolicitante', [
      el('contratadoSolicitante', [prestador]),
      el('nomeContratadoSolicitante', latin1(r.hospital, 70)),
      el('profissionalSolicitante', [
        el('nomeProfissional', latin1(c.nome, 70)), el('conselhoProfissional', c.codigo), el('numeroConselhoProfissional', c.numero.slice(0, 15)),
        el('UF', UF_IBGE[c.uf!]), el('CBOS', c.cbo),
      ]),
    ]),
    el('caraterAtendimento', b.carater === 'urgencia' ? '2' : '1'),
    el('dataSolicitacao', hoje),
    b.indicacao_clinica ? el('indicacaoClinica', latin1(b.indicacao_clinica, 500)) : null,
    el('procedimentosSolicitados', [
      el('procedimento', [el('codigoTabela', '22'), el('codigoProcedimento', r.proc_code.slice(0, 8)), el('descricaoProcedimento', latin1(r.proc_name, 150))]),
      el('quantidadeSolicitada', b.quantidade),
    ]),
    el('dadosExecutante', [el('codigonaOperadora', latin1(r.tiss_provider_code ?? r.cnpj, 14)), el('CNES', r.cnes)]),
  ])])]);
  const { xml, hash } = mensagem(cabecalho, corpo);

  const { rows: [g] } = await db.query(
    `INSERT INTO tiss_guides (tenant_id, financial_record_id, appointment_id, insurer_id, seq, guide_number, tiss_version, xml, hash, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (tenant_id, financial_record_id) DO UPDATE SET xml = EXCLUDED.xml, hash = EXCLUDED.hash, tiss_version = EXCLUDED.tiss_version,
       insurer_id = EXCLUDED.insurer_id, status = 'gerada', updated_at = now()
     RETURNING id, (xmax = 0) AS nova`,
    [ctx.tenantId, r.fin_id, r.id, r.insurer_id, seq, numero, TISS_VERSAO, xml, hash, ctx.actorName]);
  await db.query(`UPDATE financial_records SET guide_number = coalesce(guide_number, $2) WHERE id = $1`, [r.fin_id, numero]);
  await audit(db, ctx, { entity: 'tiss_guide', entityId: g.id, action: g.nova ? 'guia_gerada' : 'guia_regerada',
                         diff: { agendamento: r.protocol, guia: numero, convenio: r.convenio, hash } });
  return { ...(await obterGuia(db, g.id)), xml_url: `/api/v1/tiss/guias/${g.id}/xml` };
}

const GUIA_COLS = `g.id, g.guide_number AS numero, g.status, g.tiss_version AS versao, g.hash, g.operator_guide_number AS numero_operadora,
  g.password AS senha, to_char(g.password_valid_until, 'YYYY-MM-DD') AS validade_senha, g.denial_codes AS negativas, g.operator_note AS observacao,
  g.responded_at AS respondida_em, g.created_by AS gerada_por, g.created_at AS gerada_em, g.updated_at AS atualizada_em,
  a.id AS agendamento_id, a.protocol AS protocolo, a.start_at AS data, p.name AS paciente, pr.name AS procedimento, i.name AS convenio`;
const GUIA_FROM = `FROM tiss_guides g JOIN appointments a ON a.id = g.appointment_id JOIN patients p ON p.id = a.patient_id
  JOIN procedures pr ON pr.id = a.procedure_id JOIN insurers i ON i.id = g.insurer_id`;

export async function obterGuia(db: Db, id: string) {
  const { rows: [g] } = await db.query(`SELECT ${GUIA_COLS} ${GUIA_FROM} WHERE g.id = $1`, [id]);
  if (!g) throw notFound('Guia TISS');
  return g;
}
export const listaSchema = z.object({ status: z.string().optional(), convenio_id: z.string().uuid().optional() });
export async function listarGuias(db: Db, q: z.infer<typeof listaSchema>) {
  const { rows } = await db.query(`SELECT ${GUIA_COLS} ${GUIA_FROM} WHERE ($1::text IS NULL OR g.status = $1) AND ($2::uuid IS NULL OR g.insurer_id = $2)
                                   ORDER BY g.created_at DESC LIMIT 200`, [q.status ?? null, q.convenio_id ?? null]);
  return { guias: rows };
}
export async function xmlDaGuia(db: Db, id: string) {
  const { rows: [g] } = await db.query(`SELECT guide_number, xml FROM tiss_guides WHERE id = $1`, [id]);
  if (!g) throw notFound('Guia TISS');
  return { nome: `guia-spsadt-${g.guide_number}.xml`, corpo: Buffer.from(g.xml, 'latin1') };
}

// ------------------------------------------------------------------ resposta da operadora
export const respostaSchema = z.object({ xml: z.string().min(50).max(200_000) });

export async function importarResposta(db: Db, ctx: Ctx, b: z.infer<typeof respostaSchema>) {
  const doc = lerXml(b.xml);
  const msg = achar(doc, 'mensagemTISS');
  if (!msg) throw new AppError(422, 'TISS_NAO_RECONHECIDO', 'Não é uma mensagem TISS (falta mensagemTISS)');
  const avisos: string[] = [];
  const cab = achar(msg, 'cabecalho'), corpo = achar(msg, 'operadoraParaPrestador'), hash = txt(achar(achar(msg, 'epilogo') ?? msg, 'hash'));
  if (cab && corpo && hash) {
    const calc = crypto.createHash('md5').update(Buffer.from(textosLidos(cab) + textosLidos(corpo), 'latin1')).digest('hex');
    if (calc !== hash.toLowerCase()) avisos.push('O hash do epílogo não confere com o conteúdo: confira se o arquivo é o original da operadora');
  }
  const sit = corpo && (achar(corpo, 'autorizacaoServicos') ?? achar(corpo, 'situacaoAutorizacao'));
  if (!sit) throw new AppError(422, 'TISS_NAO_RECONHECIDO', 'O arquivo não é uma resposta de autorização (autorizacaoServicos ou situacaoAutorizacao)');
  const erro = achar(sit, 'mensagemErro');
  if (erro) throw new AppError(422, 'TISS_OPERADORA_RECUSOU', `A operadora recusou a mensagem: glosa ${txt(achar(erro, 'codigoGlosa'))} ${txt(achar(erro, 'descricaoGlosa')) ?? ''}`.trim());
  const aut = achar(sit, 'autorizacaoServico');
  if (!aut) throw new AppError(422, 'TISS_NAO_SUPORTADO', 'Só a resposta de SP/SADT (autorizacaoServico) é importada');
  const dados = achar(aut, 'dadosAutorizacao');
  const numero = txt(dados && achar(dados, 'numeroGuiaPrestador'));
  const codStatus = txt(achar(aut, 'statusSolicitacao'));
  const status = codStatus && STATUS_SOLICITACAO[codStatus];
  if (!numero || !status) throw new AppError(422, 'TISS_RESPOSTA_INCOMPLETA', 'Resposta sem numeroGuiaPrestador ou statusSolicitacao');

  const { rows: [g] } = await db.query(`SELECT * FROM tiss_guides WHERE guide_number = $1 FOR UPDATE`, [numero]);
  if (!g) throw new AppError(404, 'TISS_GUIA_DESCONHECIDA', `Nenhuma guia ${numero} gerada por este hospital`);
  const numOp = txt(dados && achar(dados, 'numeroGuiaOperadora'));
  const senha = txt(dados && achar(dados, 'senha'));
  const validade = txt(dados && achar(dados, 'dataValidadeSenha'));
  const negativas = todos(achar(aut, 'motivosNegativa') ?? { nome: '', filhos: [], texto: '' }, 'codigoGlosa').map((n) => n.texto.trim());
  const obs = txt(achar(aut, 'observacao'));
  for (const c of negativas) if (!CODIGOS_GLOSA.has(c)) avisos.push(`Código de negativa ${c} fora da tabela do TISS`);
  if (['autorizada', 'autorizada_parcial', 'negada'].includes(g.status) && g.status !== status)
    throw new AppError(409, 'TISS_JA_RESPONDIDA', `A guia ${numero} já foi respondida como ${g.status}`);

  await db.query(
    `UPDATE tiss_guides SET status = $2, operator_guide_number = $3, password = $4, password_valid_until = $5::date, denial_codes = $6,
            operator_note = $7, response_xml = $8, responded_at = now(), updated_at = now() WHERE id = $1`,
    [g.id, status, numOp ?? null, senha ?? null, validade ?? null, negativas, obs ?? null, b.xml]);
  await audit(db, ctx, { entity: 'tiss_guide', entityId: g.id, action: 'resposta_importada', oldStatus: g.status, newStatus: status,
                         diff: { guia: numero, numero_operadora: numOp, negativas } });

  // autorização do atendimento pelo mesmo caminho do registro manual
  let atendimento: unknown = null;
  if (status === 'autorizada' || status === 'autorizada_parcial') {
    if (!senha && !numOp) throw new AppError(422, 'TISS_SEM_SENHA', 'Resposta autorizada sem senha nem número da guia da operadora');
    if (status === 'autorizada_parcial') avisos.push('Autorização parcial: confira a quantidade autorizada antes do atendimento');
    atendimento = await updateAuthorization(db, ctx, g.appointment_id, { status: 'autorizado', numero_guia: numOp ?? undefined,
                                                                         senha: senha ?? numOp, validade: validade ?? undefined });
  } else if (status === 'negada') {
    atendimento = await updateAuthorization(db, ctx, g.appointment_id, { status: 'negado', numero_guia: numOp ?? undefined,
      motivo: `Negado pela operadora${negativas.length ? ` (glosa ${negativas.join(', ')})` : ''}${obs ? `: ${obs}` : ''}`.slice(0, 300) });
  }
  return { guia: await obterGuia(db, g.id), atendimento, avisos };
}
