/**
 * Lote de faturamento TISS 4.03.00 (ENVIO_LOTE_GUIAS), ADR-064.
 * Contas de convênio realizadas e faturadas (financial_records.status = 'faturado') viram guias de cobrança:
 * consulta → guia de consulta; exame, quimio, radioterapia e procedimentos → guia SP/SADT. Um lote por operadora e por
 * tipo de guia, até 100 guias (limite do XSD). O número da guia de cobrança reaproveita o da guia de solicitação
 * (quando houve) ou ganha um novo do mesmo sequencial. O protocolo de recebimento da operadora é registrado à mão ou
 * importado do XML (recebimentoLote); lote recusado ou cancelado libera as contas para outro lote.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError, notFound } from '../lib/errors.js';
import { CBOS, CODIGOS_GLOSA, TISS_VERSAO, UF_IBGE } from '../lib/tissDominios.js';
import { audit } from './audit.js';
import { achar, el, hojeEm, horaEm, latin1, lerConselho, lerXml, mensagem, proximaGuia, textosLidos, todos, txt, type No } from './tiss.js';

type Pendencia = { campo: string; mensagem: string; nivel: 'erro' | 'aviso' };
const MAX_GUIAS = 100;
const dinheiro = (v: number | string) => Number(v).toFixed(2);

/** Complemento já em lote ativo: sai do valor da guia original (que foi cobrada pelo preço de antes). */
const EM_LOTE_COMPLEMENTAR = `coalesce((SELECT sum(pc.amount) FROM price_complements pc JOIN tiss_batch_items x ON x.complement_id = pc.id AND x.active
                                          WHERE pc.financial_record_id = f.id AND pc.status = 'aberto'), 0)`;
/**
 * Contas faturadas fora de lote. Com `comp`, os complementos de reajuste (ADR-077) abertos e fora de lote, de conta cuja guia
 * original está em lote ativo: o valor é a diferença, e o número da guia é novo (o da guia original vai como referência).
 */
const contasSql = (comp: boolean) => `
  SELECT f.id, ${comp ? 'pc.id' : 'NULL::uuid'} AS complemento_id, f.guide_number, f.authorization_number, to_char(f.authorization_valid_until, 'YYYY-MM-DD') AS aut_validade,
         ${comp ? 'pc.amount' : `f.amount_expected - ${EM_LOTE_COMPLEMENTAR}`} AS amount_expected, f.insurer_id, i.name AS convenio, i.ans_code, i.tiss_provider_code,
         a.id AS agendamento_id, a.protocol, a.type, a.subtype, a.start_at, a.end_at,
         to_char(a.start_at AT TIME ZONE t.timezone, 'YYYY-MM-DD') AS data_atend,
         to_char(a.start_at AT TIME ZONE t.timezone, 'HH24:MI:SS') AS hora_ini, to_char(a.end_at AT TIME ZONE t.timezone, 'HH24:MI:SS') AS hora_fim,
         p.name AS paciente, p.card_number, to_char(p.card_valid_until, 'YYYY-MM-DD') AS card_validade,
         pr.code AS proc_code, pr.name AS proc_name, pf.name AS prof_nome, pf.council AS prof_conselho, pf.cbo AS prof_cbo,
         t.name AS hospital, t.cnpj, t.timezone, tt.cnes, tt.uf,
         ${comp ? 'ant.guide_seq' : 'coalesce(g.seq, ant.guide_seq)'} AS sol_seq, ${comp ? 'ant.guide_number' : 'coalesce(g.guide_number, ant.guide_number)'} AS sol_numero,
         g.xml AS sol_xml, g.operator_guide_number AS sol_numero_op,
         to_char(g.responded_at AT TIME ZONE t.timezone, 'YYYY-MM-DD') AS sol_respondida,
         (SELECT to_char(max(l.created_at) AT TIME ZONE t.timezone, 'YYYY-MM-DD') FROM audit_logs l
           WHERE l.entity = 'financial_record' AND l.entity_id = f.id::text AND l.action = 'autorizacao') AS aut_registrada,
         aa.status AS auditoria,
         ${comp ? `pc.previous_amount AS comp_de, pc.new_amount AS comp_para, am.number AS comp_aditivo, to_char(am.effective_from, 'YYYY-MM-DD') AS comp_vigencia,
         (SELECT x.guide_number FROM tiss_batch_items x WHERE x.financial_record_id = f.id AND x.complement_id IS NULL AND x.active) AS guia_original`
                : 'NULL AS comp_de, NULL AS comp_para, NULL AS comp_aditivo, NULL AS comp_vigencia, NULL AS guia_original'}
    FROM ${comp ? `price_complements pc JOIN financial_records f ON f.id = pc.financial_record_id
                   LEFT JOIN insurer_price_amendments am ON am.id = pc.amendment_id` : 'financial_records f'}
    JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'convenio'
    JOIN appointments a ON a.id = f.appointment_id AND a.status = 'realizado'
    JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id
    JOIN tenants t ON t.id = f.tenant_id LEFT JOIN tenant_tiss tt ON tt.tenant_id = f.tenant_id
    LEFT JOIN professionals pf ON pf.id = a.professional_id
    LEFT JOIN tiss_guides g ON g.financial_record_id = f.id
    LEFT JOIN LATERAL (SELECT x.guide_seq, x.guide_number FROM tiss_batch_items x
                        WHERE ${comp ? 'x.complement_id = pc.id' : 'x.financial_record_id = f.id AND x.complement_id IS NULL'}
                        ORDER BY x.guide_seq DESC LIMIT 1) ant ON true                       -- relote: a guia mantém o número
    LEFT JOIN account_audits aa ON aa.financial_record_id = f.id
   WHERE f.status = 'faturado'
     AND ${comp ? `pc.status = 'aberto'
     AND NOT EXISTS (SELECT 1 FROM tiss_batch_items b WHERE b.complement_id = pc.id AND b.active)
     AND EXISTS (SELECT 1 FROM tiss_batch_items b WHERE b.financial_record_id = f.id AND b.complement_id IS NULL AND b.active)`
                : 'NOT EXISTS (SELECT 1 FROM tiss_batch_items b WHERE b.financial_record_id = f.id AND b.complement_id IS NULL AND b.active)'}`;
const CONTAS_SQL = contasSql(false), COMPLEMENTOS_SQL = contasSql(true);
const chaveDe = (c: any) => c.complemento_id ?? c.id;

const tipoGuia = (c: any): 'consulta' | 'sp_sadt' => (c.type === 'consulta' ? 'consulta' : 'sp_sadt');
/** Tabela 50 da TUSS (tipo de atendimento, nov/2026), só para SP/SADT: 02 pequena cirurgia, 03 outras terapias, 08 quimioterapia, 09 radioterapia, 23 exame. */
const tipoAtendimento = (c: any) =>
  c.type === 'medicacao' ? '08' : /^415/.test(c.proc_code) ? '09' : c.type === 'exame' ? '23' : c.type === 'cirurgia' ? '02' : '03';

/** Solicitante da guia SP/SADT: o que foi na guia de solicitação; senão, o profissional do atendimento. */
function solicitante(c: any) {
  if (c.sol_xml) {
    const ps = achar(lerXml(c.sol_xml), 'profissionalSolicitante');
    if (ps) return { nome: txt(achar(ps, 'nomeProfissional')) ?? '', codigo: txt(achar(ps, 'conselhoProfissional'))!, numero: txt(achar(ps, 'numeroConselhoProfissional'))!,
                     ufIbge: txt(achar(ps, 'UF'))!, cbo: txt(achar(ps, 'CBOS'))!, carater: txt(achar(lerXml(c.sol_xml), 'caraterAtendimento')) ?? '1' };
  }
  const k = c.prof_nome && lerConselho(c.prof_conselho, c.uf);
  if (!k || !k.uf || !(k.uf in UF_IBGE) || !c.prof_cbo || !CBOS.has(c.prof_cbo)) return null;
  return { nome: c.prof_nome, codigo: k.codigo, numero: k.numero, ufIbge: UF_IBGE[k.uf], cbo: c.prof_cbo, carater: '1' };
}

function conferir(c: any): Pendencia[] {
  const p: Pendencia[] = [];
  const erro = (campo: string, mensagem: string) => p.push({ campo, mensagem, nivel: 'erro' });
  const aviso = (campo: string, mensagem: string) => p.push({ campo, mensagem, nivel: 'aviso' });
  if (!/^\d{6}$/.test(c.ans_code ?? '')) erro('convenio.ans', `Cadastre o registro ANS do convênio ${c.convenio}`);
  if (!c.cnes) erro('hospital.cnes', 'Cadastre o CNES do hospital (TISS, admin)');
  if (!c.card_number) erro('paciente.carteirinha', 'Paciente sem número da carteirinha');
  else if (c.card_validade && c.card_validade < c.data_atend) erro('paciente.carteirinha', `Carteirinha vencida em ${c.card_validade}, antes do atendimento`);
  if (!/^\d{8}/.test(c.proc_code)) erro('procedimento.tuss', `O código ${c.proc_code} não começa pelo TUSS de 8 dígitos`);
  if (!(Number(c.amount_expected) > 0)) erro('valor', 'Conta sem valor a cobrar');
  if (c.auditoria === 'com_pendencia') erro('auditoria', 'A auditoria de contas apontou pendência nesta conta');
  else if (!c.auditoria) aviso('auditoria', 'Conta ainda não auditada');
  if (c.aut_validade && c.authorization_number && c.aut_validade < c.data_atend) aviso('autorizacao', `Senha válida até ${c.aut_validade}, atendimento em ${c.data_atend}`);
  if (tipoGuia(c) === 'consulta') {
    const k = c.prof_nome && lerConselho(c.prof_conselho, c.uf);
    if (!c.prof_nome) erro('executante', 'Consulta sem profissional executante');
    else if (!k || !k.uf || !(k.uf in UF_IBGE)) erro('executante.conselho', `Conselho/UF de ${c.prof_nome} ilegível ("${c.prof_conselho ?? ''}")`);
    if (c.prof_nome && (!c.prof_cbo || !CBOS.has(c.prof_cbo))) erro('executante.cbo', `CBO de ${c.prof_nome} ausente ou fora da tabela do TISS`);
  } else if (!solicitante(c)) erro('solicitante', c.prof_nome ? `Conselho, UF ou CBO de ${c.prof_nome} incompletos` : 'Sem médico solicitante: gere antes a guia de solicitação TISS');
  return p;
}

const resumo = (c: any) => ({
  conta_id: c.id, agendamento_id: c.agendamento_id, protocolo: c.protocol, data: c.data_atend, paciente: c.paciente, procedimento: c.proc_name,
  convenio_id: c.insurer_id, convenio: c.convenio, tipo_guia: tipoGuia(c), valor: Number(c.amount_expected), guia: c.guide_number,
  complemento: c.complemento_id ? { id: c.complemento_id, preco_antes: Number(c.comp_de), preco_novo: Number(c.comp_para), aditivo: c.comp_aditivo,
                                    vigencia: c.comp_vigencia, guia_original: c.guia_original } : null,
  pendencias: conferir(c),
});

export const prontasSchema = z.object({ convenio_id: z.string().uuid().optional() });
/** Contas faturadas fora de lote, com o que impede (erro) ou merece atenção (aviso); e os complementos de reajuste fora de lote. */
export async function contasProntas(db: Db, q: z.infer<typeof prontasSchema>) {
  const { rows } = await db.query(`${CONTAS_SQL} AND ($1::uuid IS NULL OR f.insurer_id = $1) ORDER BY i.name, a.start_at LIMIT 500`, [q.convenio_id ?? null]);
  const { rows: comp } = await db.query(`${COMPLEMENTOS_SQL} AND ($1::uuid IS NULL OR f.insurer_id = $1) ORDER BY i.name, a.start_at LIMIT 500`, [q.convenio_id ?? null]);
  return { contas: rows.map(resumo), complementos: comp.map(resumo) };
}

/** Observação da guia de complemento: qual guia, qual aditivo, de quanto para quanto. */
const obsComplemento = (c: any) => c.complemento_id
  ? `Cobranca complementar da guia ${c.guia_original ?? c.guide_number}: reajuste${c.comp_aditivo ? ` do aditivo ${c.comp_aditivo}` : ''}${
      c.comp_vigencia ? ` vigente desde ${c.comp_vigencia.split('-').reverse().join('/')}` : ''}, de R$ ${dinheiro(c.comp_de)} para R$ ${dinheiro(c.comp_para)}`
  : null;

// ------------------------------------------------------------------ guias de cobrança
function guiaSpSadt(c: any, numero: string, prestador: () => No): No {
  const s = solicitante(c)!;
  const autorizacao = c.authorization_number
    ? el('dadosAutorizacao', [
        c.sol_numero_op || (c.guide_number && c.guide_number !== numero) ? el('numeroGuiaOperadora', latin1(c.sol_numero_op ?? c.guide_number, 20)) : null,
        el('dataAutorizacao', c.sol_respondida ?? c.aut_registrada ?? c.data_atend),
        el('senha', latin1(c.authorization_number, 20)),
        c.aut_validade ? el('dataValidadeSenha', c.aut_validade) : null,
      ])
    : null;
  const v = dinheiro(c.amount_expected);
  return el('guiaSP-SADT', [
    el('cabecalhoGuia', [el('registroANS', c.ans_code), el('numeroGuiaPrestador', numero)]),
    autorizacao,
    el('dadosBeneficiario', [el('numeroCarteira', latin1(c.card_number, 20)), el('atendimentoRN', 'N')]),
    el('dadosSolicitante', [
      el('contratadoSolicitante', [prestador()]),
      el('nomeContratadoSolicitante', latin1(c.hospital, 70)),
      el('profissionalSolicitante', [el('nomeProfissional', latin1(s.nome, 70)), el('conselhoProfissional', s.codigo),
        el('numeroConselhoProfissional', s.numero.slice(0, 15)), el('UF', s.ufIbge), el('CBOS', s.cbo)]),
    ]),
    el('dadosSolicitacao', [el('caraterAtendimento', s.carater)]),
    el('dadosExecutante', [el('contratadoExecutante', [prestador()]), el('CNES', c.cnes)]),
    el('dadosAtendimento', [el('tipoAtendimento', tipoAtendimento(c)), el('indicacaoAcidente', '9'), el('regimeAtendimento', '01')]),
    el('procedimentosExecutados', [el('procedimentoExecutado', [
      el('sequencialItem', 1), el('dataExecucao', c.data_atend), el('horaInicial', c.hora_ini), el('horaFinal', c.hora_fim),
      el('procedimento', [el('codigoTabela', '22'), el('codigoProcedimento', c.proc_code.slice(0, 8)), el('descricaoProcedimento', latin1(c.proc_name, 150))]),
      el('quantidadeExecutada', 1), el('reducaoAcrescimo', '1.00'), el('valorUnitario', v), el('valorTotal', v),
    ])]),
    el('valorTotal', [el('valorProcedimentos', v), el('valorTotalGeral', v)]),
    obsComplemento(c) ? el('observacao', latin1(obsComplemento(c)!, 500)) : null,
  ]);
}

function guiaConsulta(c: any, numero: string, prestador: () => No): No {
  const k = lerConselho(c.prof_conselho, c.uf)!;
  return el('guiaConsulta', [
    el('cabecalhoConsulta', [el('registroANS', c.ans_code), el('numeroGuiaPrestador', numero)]),
    c.sol_numero_op || (c.guide_number && c.guide_number !== numero) ? el('numeroGuiaOperadora', latin1(c.sol_numero_op ?? c.guide_number, 20)) : null,
    el('dadosBeneficiario', [el('numeroCarteira', latin1(c.card_number, 20)), el('atendimentoRN', 'N')]),
    el('contratadoExecutante', [prestador(), el('CNES', c.cnes)]),
    el('profissionalExecutante', [el('nomeProfissional', latin1(c.prof_nome, 70)), el('conselhoProfissional', k.codigo),
      el('numeroConselhoProfissional', k.numero.slice(0, 15)), el('UF', UF_IBGE[k.uf!]), el('CBOS', c.prof_cbo)]),
    el('indicacaoAcidente', '9'),
    el('dadosAtendimento', [el('regimeAtendimento', '01'), el('dataAtendimento', c.data_atend), el('tipoConsulta', c.subtype === 'retorno' ? '2' : '1'),
      el('procedimento', [el('codigoTabela', '22'), el('codigoProcedimento', c.proc_code.slice(0, 8)), el('valorProcedimento', dinheiro(c.amount_expected))])]),
    c.authorization_number || c.complemento_id
      ? el('observacao', latin1([c.authorization_number ? `Senha ${c.authorization_number}` : null, obsComplemento(c)].filter(Boolean).join('. '), 500)) : null,
  ]);
}

export const loteSchema = z.object({
  convenio_id: z.string().uuid(),
  tipo_guia: z.enum(['sp_sadt', 'consulta']),
  contas: z.array(z.string().uuid()).min(1).max(MAX_GUIAS).optional(),   // sem a lista: todas as prontas, até 100
  complementar: z.boolean().optional(),   // lote dos complementos de reajuste (ADR-077); aí `contas` são ids de complemento
});

export async function gerarLote(db: Db, ctx: Ctx, b: z.infer<typeof loteSchema>) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('tiss-lote:' || $1))`, [ctx.tenantId]);
  const comp = !!b.complementar;
  const { rows } = await db.query(`${comp ? COMPLEMENTOS_SQL : CONTAS_SQL} AND f.insurer_id = $1 AND ($2::uuid[] IS NULL OR ${comp ? 'pc.id' : 'f.id'} = ANY($2::uuid[]))
                                   ORDER BY a.start_at FOR UPDATE OF f${comp ? ', pc' : ''}`, [b.convenio_id, b.contas ?? null]);
  const doTipo = rows.filter((c) => tipoGuia(c) === b.tipo_guia);
  if (b.contas) {
    const achadas = new Set(doTipo.map(chaveDe));
    const fora = b.contas.filter((id) => !achadas.has(id));
    if (fora.length) throw new AppError(422, 'TISS_CONTA_FORA', comp ? `${fora.length} complemento(s) não estão abertos fora de lote neste convênio e tipo de guia`
                                                                    : `${fora.length} conta(s) não estão faturadas fora de lote neste convênio e tipo de guia`, fora);
  }
  const bloqueadas = doTipo.map((c) => ({ c, erros: conferir(c).filter((p) => p.nivel === 'erro') })).filter((x) => x.erros.length);
  if (b.contas && bloqueadas.length)
    throw new AppError(422, 'TISS_PENDENCIAS', `Há contas com pendência: ${bloqueadas.map((x) => x.c.protocol).join(', ')}`,
                       bloqueadas.map((x) => ({ conta_id: x.c.id, protocolo: x.c.protocol, pendencias: x.erros })));
  const contas = doTipo.filter((c) => !bloqueadas.some((x) => x.c === c)).slice(0, MAX_GUIAS);
  if (!contas.length) throw new AppError(422, 'TISS_SEM_CONTAS', comp ? 'Nenhum complemento pronto para este convênio e tipo de guia' : 'Nenhuma conta pronta para este convênio e tipo de guia');

  const c0 = contas[0];
  const prestador = (): No => (c0.tiss_provider_code ? el('codigoPrestadorNaOperadora', latin1(c0.tiss_provider_code, 14)) : el('cnpjContratado', c0.cnpj));
  const itens: { conta: any; seq: number; numero: string }[] = [];
  for (const c of contas) {
    const seq = c.sol_seq ?? (await proximaGuia(db, ctx.tenantId));
    itens.push({ conta: c, seq, numero: c.sol_numero ?? String(seq).padStart(8, '0') });
  }
  const seqLote = (await db.query(`SELECT coalesce(max(seq), 0) + 1 AS n FROM tiss_batches`)).rows[0].n as number;
  const numeroLote = String(seqLote).padStart(8, '0');
  const total = itens.reduce((s, i) => s + Number(i.conta.amount_expected), 0);
  const cabecalho = el('cabecalho', [
    el('identificacaoTransacao', [el('tipoTransacao', 'ENVIO_LOTE_GUIAS'), el('sequencialTransacao', seqLote),
      el('dataRegistroTransacao', hojeEm(c0.timezone)), el('horaRegistroTransacao', horaEm(c0.timezone))]),
    el('origem', [el('identificacaoPrestador', [c0.tiss_provider_code ? el('codigoPrestadorNaOperadora', latin1(c0.tiss_provider_code, 14)) : el('CNPJ', c0.cnpj)])]),
    el('destino', [el('registroANS', c0.ans_code)]),
    el('Padrao', TISS_VERSAO),
  ]);
  const corpo = el('prestadorParaOperadora', [el('loteGuias', [el('numeroLote', numeroLote), el('guiasTISS',
    itens.map((i) => (b.tipo_guia === 'consulta' ? guiaConsulta(i.conta, i.numero, prestador) : guiaSpSadt(i.conta, i.numero, prestador))))])]);
  const { xml, hash } = mensagem(cabecalho, corpo);

  const { rows: [lote] } = await db.query(
    `INSERT INTO tiss_batches (tenant_id, insurer_id, guide_type, seq, batch_number, tiss_version, xml, hash, guide_count, total, created_by, complementary)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [ctx.tenantId, b.convenio_id, b.tipo_guia, seqLote, numeroLote, TISS_VERSAO, xml, hash, itens.length, total.toFixed(2), ctx.actorName, comp]);
  for (const i of itens) {
    await db.query(`INSERT INTO tiss_batch_items (tenant_id, batch_id, financial_record_id, guide_seq, guide_number, amount, complement_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                   [ctx.tenantId, lote.id, i.conta.id, i.seq, i.numero, i.conta.amount_expected, i.conta.complemento_id]);
    if (!comp) await db.query(`UPDATE financial_records SET guide_number = coalesce(guide_number, $2) WHERE id = $1`, [i.conta.id, i.numero]);
  }
  // relote da guia original: ela já sai pelo preço novo, então o complemento ainda fora de lote deixa de existir à parte
  const absorvidos = comp ? [] : (await db.query(
    `UPDATE price_complements pc SET status = 'absorvido', closed_at = now(), closed_by = $2, close_reason = $3
      WHERE pc.financial_record_id = ANY($1::uuid[]) AND pc.status = 'aberto'
        AND NOT EXISTS (SELECT 1 FROM tiss_batch_items x WHERE x.complement_id = pc.id AND x.active) RETURNING pc.id`,
    [itens.map((i) => i.conta.id), ctx.actorName, `Guia original relotada no lote ${numeroLote} pelo preço novo`])).rows.map((r) => r.id);
  await audit(db, ctx, { entity: 'tiss_batch', entityId: lote.id, action: 'lote_gerado',
                         diff: { lote: numeroLote, convenio: c0.convenio, tipo_guia: b.tipo_guia, guias: itens.length, total: total.toFixed(2), hash,
                                 ...(comp ? { complementar: true } : {}), ...(absorvidos.length ? { complementos_absorvidos: absorvidos.length } : {}) } });
  return { ...(await obterLote(db, lote.id)), xml_url: `/api/v1/tiss/lotes/${lote.id}/xml`,
           complementos_absorvidos: absorvidos.length,
           fora_do_lote: bloqueadas.map((x) => ({ conta_id: x.c.id, complemento_id: x.c.complemento_id ?? undefined, protocolo: x.c.protocol, pendencias: x.erros })),
           restantes: Math.max(0, doTipo.length - bloqueadas.length - itens.length) };
}

// ------------------------------------------------------------------ consulta, protocolo e cancelamento
const LOTE_COLS = `b.id, b.batch_number AS numero, b.guide_type AS tipo_guia, b.complementary AS complementar, b.status, b.guide_count AS guias, b.total, b.hash, b.tiss_version AS versao,
  b.protocol_number AS protocolo, to_char(b.protocol_date, 'YYYY-MM-DD') AS data_protocolo, b.refusal_code AS codigo_recusa, b.refusal_note AS motivo_recusa,
  b.cancel_reason AS motivo_cancelamento, b.created_by AS gerado_por, b.created_at AS gerado_em, b.insurer_id AS convenio_id, i.name AS convenio`;

export async function obterLote(db: Db, id: string) {
  const { rows: [l] } = await db.query(`SELECT ${LOTE_COLS} FROM tiss_batches b JOIN insurers i ON i.id = b.insurer_id WHERE b.id = $1`, [id]);
  if (!l) throw notFound('Lote TISS');
  const { rows: itens } = await db.query(
    `SELECT it.guide_number AS guia, it.amount AS valor, it.active AS ativo, it.complement_id AS complemento_id, a.protocol AS protocolo, p.name AS paciente, pr.name AS procedimento
       FROM tiss_batch_items it JOIN financial_records f ON f.id = it.financial_record_id JOIN appointments a ON a.id = f.appointment_id
       JOIN patients p ON p.id = f.patient_id JOIN procedures pr ON pr.id = a.procedure_id
      WHERE it.batch_id = $1 ORDER BY it.guide_number`, [id]);
  return { ...l, total: Number(l.total), itens: itens.map((i) => ({ ...i, valor: Number(i.valor) })) };
}

export const lotesSchema = z.object({ status: z.enum(['gerado', 'protocolado', 'recusado', 'cancelado']).optional(), convenio_id: z.string().uuid().optional() });
export async function listarLotes(db: Db, q: z.infer<typeof lotesSchema>) {
  const { rows } = await db.query(`SELECT ${LOTE_COLS} FROM tiss_batches b JOIN insurers i ON i.id = b.insurer_id
                                    WHERE ($1::text IS NULL OR b.status = $1) AND ($2::uuid IS NULL OR b.insurer_id = $2)
                                    ORDER BY b.created_at DESC LIMIT 200`, [q.status ?? null, q.convenio_id ?? null]);
  return { lotes: rows.map((l) => ({ ...l, total: Number(l.total) })) };
}

export async function xmlDoLote(db: Db, id: string) {
  const { rows: [l] } = await db.query(`SELECT batch_number, xml FROM tiss_batches WHERE id = $1`, [id]);
  if (!l) throw notFound('Lote TISS');
  return { nome: `lote-tiss-${l.batch_number}.xml`, corpo: Buffer.from(l.xml, 'latin1') };
}

async function loteParaAtualizar(db: Db, where: string, valor: string) {
  const { rows: [l] } = await db.query(`SELECT * FROM tiss_batches WHERE ${where} FOR UPDATE`, [valor]);
  if (!l) throw new AppError(404, 'TISS_LOTE_DESCONHECIDO', `Nenhum lote ${valor} gerado por este hospital`);
  return l;
}

export const protocoloSchema = z.object({ numero: z.string().trim().min(1).max(12), data: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });
export async function registrarProtocolo(db: Db, ctx: Ctx, id: string, b: z.infer<typeof protocoloSchema>, recibo?: string) {
  const l = await loteParaAtualizar(db, 'id = $1', id);
  if (l.status === 'protocolado' && l.protocol_number === b.numero) return obterLote(db, id);
  if (l.status !== 'gerado') throw new AppError(409, 'TISS_LOTE_FECHADO', `O lote ${l.batch_number} está ${l.status}`);
  await db.query(`UPDATE tiss_batches SET status = 'protocolado', protocol_number = $2, protocol_date = coalesce($3::date, (now() AT TIME ZONE $5)::date),
                    receipt_xml = coalesce($4, receipt_xml), updated_at = now() WHERE id = $1`, [id, b.numero, b.data ?? null, recibo ?? null, ctx.timezone]);
  await audit(db, ctx, { entity: 'tiss_batch', entityId: id, action: 'lote_protocolado', oldStatus: l.status, newStatus: 'protocolado',
                         diff: { lote: l.batch_number, protocolo: b.numero, via: recibo ? 'xml' : 'manual' } });
  return obterLote(db, id);
}

export const cancelarSchema = z.object({ motivo: z.string().trim().min(5).max(300) });
export async function cancelarLote(db: Db, ctx: Ctx, id: string, b: z.infer<typeof cancelarSchema>) {
  const l = await loteParaAtualizar(db, 'id = $1', id);
  if (l.status !== 'gerado') throw new AppError(409, 'TISS_LOTE_FECHADO', `Só lote ainda não protocolado pode ser cancelado (o ${l.batch_number} está ${l.status})`);
  await db.query(`UPDATE tiss_batches SET status = 'cancelado', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, b.motivo]);
  await db.query(`UPDATE tiss_batch_items SET active = false WHERE batch_id = $1`, [id]);
  await audit(db, ctx, { entity: 'tiss_batch', entityId: id, action: 'lote_cancelado', oldStatus: l.status, newStatus: 'cancelado', reason: b.motivo,
                         diff: { lote: l.batch_number } });
  return obterLote(db, id);
}

export const reciboSchema = z.object({ xml: z.string().min(50).max(200_000), lote_id: z.string().uuid().optional() });
/** Recibo da operadora (recebimentoLote): protocolo de recebimento, ou recusa do lote inteiro (mensagemErro, que não traz o
 *  número do lote: aí é preciso dizer qual lote, em lote_id). */
export async function importarRecibo(db: Db, ctx: Ctx, b: z.infer<typeof reciboSchema>) {
  const doc = lerXml(b.xml);
  const msg = achar(doc, 'mensagemTISS') ?? (doc.nome === 'mensagemTISS' ? doc : undefined);
  const corpo = msg && achar(msg, 'operadoraParaPrestador');
  const rec = corpo && achar(corpo, 'recebimentoLote');
  if (!rec) throw new AppError(422, 'TISS_NAO_RECONHECIDO', 'O arquivo não é um recibo de lote TISS (recebimentoLote)');
  const avisos: string[] = [];
  const cab = achar(msg!, 'cabecalho'), hash = txt(achar(msg!, 'hash'));
  if (cab && hash && crypto.createHash('md5').update(Buffer.from(textosLidos(cab) + textosLidos(corpo!), 'latin1')).digest('hex') !== hash.toLowerCase())
    avisos.push('O hash do epílogo não confere com o conteúdo: confira se o arquivo é o original da operadora');
  const erro = achar(rec, 'mensagemErro');
  if (erro) {
    const codigo = txt(achar(erro, 'codigoGlosa'));
    const motivo = `Recusado pela operadora${codigo ? ` (glosa ${codigo})` : ''}: ${txt(achar(erro, 'descricaoGlosa')) ?? 'sem descrição'}`;
    if (!b.lote_id) throw new AppError(422, 'TISS_INFORME_O_LOTE', `${motivo}. O recibo de recusa não traz o número do lote: informe qual lote foi recusado`);
    const lote = await registrarRecusa(db, ctx, b.lote_id, { codigo_glosa: codigo && CODIGOS_GLOSA.has(codigo) ? codigo : undefined, motivo: motivo.slice(0, 300) }, b.xml);
    return { lote, avisos };
  }
  const prot = achar(rec, 'protocoloRecebimento')!;
  const numeroLote = txt(achar(prot, 'numeroLote'));
  const detalhe = achar(prot, 'detalheProtocolo');
  const numero = txt(detalhe && achar(detalhe, 'numeroProtocolo'));
  if (!numeroLote || !numero) throw new AppError(422, 'TISS_RESPOSTA_INCOMPLETA', 'Recibo sem numeroLote ou numeroProtocolo');
  const l = await loteParaAtualizar(db, 'batch_number = $1', numeroLote);
  if (b.lote_id && b.lote_id !== l.id) throw new AppError(422, 'TISS_LOTE_DIVERGENTE', `O recibo é do lote ${numeroLote}, não do lote escolhido`);
  const valor = txt(detalhe && achar(detalhe, 'valorTotalProtocolo'));
  if (valor && Number(valor) !== Number(l.total)) avisos.push(`A operadora protocolou R$ ${valor}; o lote tem R$ ${Number(l.total).toFixed(2)}`);
  const gp = detalhe && achar(detalhe, 'glosaProtocolo');
  const glosas = gp ? [...new Set(todos(gp, 'codigoGlosa').map((g) => g.texto.trim()))] : [];
  if (glosas.length) avisos.push(`Glosa no protocolo: ${glosas.join(', ')}${glosas.some((g) => !CODIGOS_GLOSA.has(g)) ? ' (código fora da tabela do TISS)' : ''}`);
  const lote = await registrarProtocolo(db, ctx, l.id, { numero, data: txt(achar(prot, 'dataEnvioLote')) }, b.xml);
  return { lote, avisos };
}

export const recusaSchema = z.object({ codigo_glosa: z.string().regex(/^\d{4}$/).optional(), motivo: z.string().trim().min(5).max(300) });
/** A operadora recusou o arquivo inteiro: as contas voltam para entrar em outro lote. */
export async function registrarRecusa(db: Db, ctx: Ctx, id: string, b: z.infer<typeof recusaSchema>, recibo?: string) {
  const l = await loteParaAtualizar(db, 'id = $1', id);
  if (l.status !== 'gerado') throw new AppError(409, 'TISS_LOTE_FECHADO', `O lote ${l.batch_number} está ${l.status}`);
  if (b.codigo_glosa && !CODIGOS_GLOSA.has(b.codigo_glosa)) throw new AppError(422, 'TISS_GLOSA_DESCONHECIDA', `Código de glosa ${b.codigo_glosa} fora da tabela do TISS`);
  await db.query(`UPDATE tiss_batches SET status = 'recusado', refusal_code = $2, refusal_note = $3, receipt_xml = coalesce($4, receipt_xml), updated_at = now() WHERE id = $1`, [id, b.codigo_glosa ?? null, b.motivo, recibo ?? null]);
  await db.query(`UPDATE tiss_batch_items SET active = false WHERE batch_id = $1`, [id]);
  await audit(db, ctx, { entity: 'tiss_batch', entityId: id, action: 'lote_recusado', oldStatus: l.status, newStatus: 'recusado', reason: b.motivo,
                         diff: { lote: l.batch_number, glosa: b.codigo_glosa, via: recibo ? 'xml' : 'manual' } });
  return obterLote(db, id);
}

