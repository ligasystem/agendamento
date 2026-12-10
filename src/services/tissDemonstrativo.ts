/**
 * Demonstrativo de análise de conta TISS 4.03.00 (demonstrativosRetorno / demonstrativoAnaliseConta), ADR-065.
 * A operadora devolve, por protocolo e por guia, o valor informado, o liberado e o glosado, com os códigos de glosa.
 * O import acha a conta pela guia de cobrança do lote (numeroGuiaPrestador; senão a guia da operadora) e registra pelo
 * mesmo caminho do retorno manual: valor liberado como pago e a diferença como glosa, com o código TISS. Prévia primeiro
 * (nada é gravado), depois a confirmação. Demonstrativo já registrado é pulado, para o mesmo arquivo poder ser reimportado.
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Ctx } from '../middleware/auth.js';
import { AppError } from '../lib/errors.js';
import { CODIGOS_GLOSA } from '../lib/tissDominios.js';
import { saldoAReceber } from './glosas.js';
import { registrarRetorno } from './retornoConvenio.js';
import { achar, lerXml, textosLidos, todos, txt, type Lido } from './tiss.js';

export const demonstrativoSchema = z.object({
  xml: z.string().min(50).max(250_000),                     // o corpo JSON aceita até 256 kB
  previa: z.boolean().default(true),
  categoria: z.enum(['administrativa', 'tecnica', 'linear']).default('administrativa'),   // categoria das glosas importadas
});

/** dm_statusProtocolo: só a guia com análise encerrada entra no retorno. */
const SITUACAO: Record<string, string> = { 1: 'recebido', 2: 'em análise', 3: 'liberado para pagamento', 4: 'encerrado sem pagamento',
  5: 'analisado, aguardando liberação', 6: 'pagamento efetuado', 7: 'não localizado', 8: 'aguardando informação complementar', 9: 'cancelado', 10: 'bloqueio judicial' };
const FINAL = new Set(['3', '4', '5', '6']);
const num = (n: Lido | undefined) => Math.round(Number(txt(n) ?? 0) * 100) / 100;
const r2 = (v: number) => Math.round(v * 100) / 100;

type Item = {
  guia: string; guia_operadora?: string; lote?: string; situacao: string; informado: number; liberado: number; glosado: number;
  glosas: { codigo: string; descricao?: string }[];
  conta?: { id: string; protocolo: string; paciente: string; saldo: number };
  acao: 'registrar' | 'pular'; motivo?: string;
};

export async function importarDemonstrativo(db: Db, ctx: Ctx, b: z.infer<typeof demonstrativoSchema>) {
  const doc = lerXml(b.xml);
  const msg = achar(doc, 'mensagemTISS') ?? (doc.nome === 'mensagemTISS' ? doc : undefined);
  const corpo = msg && achar(msg, 'operadoraParaPrestador');
  const ret = corpo && achar(corpo, 'demonstrativosRetorno');
  if (!ret) throw new AppError(422, 'TISS_NAO_RECONHECIDO', 'O arquivo não é um demonstrativo TISS (demonstrativosRetorno)');
  const erro = achar(ret, 'mensagemErro');
  if (erro) throw new AppError(422, 'TISS_OPERADORA_RECUSOU', `A operadora devolveu erro (glosa ${txt(achar(erro, 'codigoGlosa'))}): ${txt(achar(erro, 'descricaoGlosa')) ?? 'sem descrição'}`);
  const dems = ret.filhos.filter((f) => f.nome === 'demonstrativoAnaliseConta');
  if (!dems.length) throw new AppError(422, 'TISS_DEMONSTRATIVO_NAO_SUPORTADO',
    'Só o demonstrativo de análise de conta é importado; o de pagamento (sem as guias) é registrado à mão em Retorno de convênio');

  const avisos: string[] = [];
  const cab = achar(msg!, 'cabecalho'), hash = txt(achar(msg!, 'hash'));
  if (cab && hash && crypto.createHash('md5').update(Buffer.from(textosLidos(cab) + textosLidos(corpo!), 'latin1')).digest('hex') !== hash.toLowerCase())
    avisos.push('O hash do epílogo não confere com o conteúdo: confira se o arquivo é o original da operadora');

  const saida = [];
  for (const d of dems) {
    const cd = achar(d, 'cabecalhoDemonstrativo')!;
    const ans = txt(achar(cd, 'registroANS')), numero = txt(achar(cd, 'numeroDemonstrativo'))!, emissao = txt(achar(cd, 'dataEmissao'))!;
    const { rows: ins } = await db.query(`SELECT id, name FROM insurers WHERE ans_code = $1 AND kind = 'convenio' AND active`, [ans]);
    if (ins.length !== 1) throw new AppError(422, ins.length ? 'TISS_CONVENIO_AMBIGUO' : 'TISS_CONVENIO_DESCONHECIDO',
      ins.length ? `Mais de um convênio com o registro ANS ${ans}` : `Nenhum convênio ativo com o registro ANS ${ans}: cadastre-o em Convênios`);
    const conv = ins[0];
    const ja = (await db.query(`SELECT 1 FROM insurer_payments WHERE insurer_id = $1 AND statement_number = $2 AND status <> 'estornado'`, [conv.id, numero])).rowCount;

    // guias do demonstrativo, com os totais e os códigos de glosa (da guia e dos itens)
    const lidas: Item[] = [];
    for (const p of todos(d, 'dadosProtocolo')) {
      const lote = txt(achar(p, 'numeroLotePrestador'));
      for (const g of p.filhos.filter((f) => f.nome === 'relacaoGuias')) {
        const codigos = [...g.filhos.filter((f) => f.nome === 'motivoGlosaGuia'), ...todos(g, 'relacaoGlosa')]
          .map((m) => ({ codigo: txt(achar(m, 'codigoGlosa') ?? achar(m, 'tipoGlosa'))!, descricao: txt(achar(m, 'descricaoGlosa')) }))
          .filter((m) => m.codigo);
        const informado = num(achar(g, 'valorInformadoGuia')), liberado = num(achar(g, 'valorLiberadoGuia'));
        const glosado = achar(g, 'valorGlosaGuia') ? num(achar(g, 'valorGlosaGuia')) : r2(Math.max(0, informado - liberado));
        lidas.push({ guia: txt(achar(g, 'numeroGuiaPrestador'))!, guia_operadora: txt(achar(g, 'numeroGuiaOperadora')), lote, situacao: txt(achar(g, 'situacaoGuia')) ?? '',
                     informado, liberado, glosado, glosas: [...new Map(codigos.map((c) => [c.codigo, c])).values()], acao: 'pular' });
      }
    }
    // contas: pela guia de cobrança dos lotes deste convênio (a mais recente) e, se não houver, pelo número da guia da operadora
    const { rows: contas } = await db.query(
      `SELECT DISTINCT ON (k.chave) k.chave, f.id, a.protocol, p.name AS paciente
         FROM (SELECT it.guide_number AS chave, it.financial_record_id AS fid, b.created_at AS em FROM tiss_batch_items it
                 JOIN tiss_batches b ON b.id = it.batch_id WHERE b.insurer_id = $1 AND it.guide_number = ANY($2::text[])
               UNION ALL
               SELECT 'op:' || f.guide_number, f.id, f.created_at FROM financial_records f WHERE f.insurer_id = $1 AND f.guide_number = ANY($3::text[])) k
         JOIN financial_records f ON f.id = k.fid AND f.status = 'faturado'
         JOIN appointments a ON a.id = f.appointment_id JOIN patients p ON p.id = f.patient_id
        ORDER BY k.chave, k.em DESC`,
      [conv.id, lidas.map((l) => l.guia), lidas.map((l) => l.guia_operadora).filter(Boolean)]);
    const porChave = new Map(contas.map((c) => [c.chave, c]));
    // guia original e guia de cobrança complementar (ADR-077) da mesma conta: os valores se somam na primeira
    const primeira = new Map<string, any>();
    const daConta = new Map<any, any>();
    for (const l of lidas) {
      const c = porChave.get(l.guia) ?? (l.guia_operadora ? porChave.get(`op:${l.guia_operadora}`) : undefined);
      if (!FINAL.has(l.situacao)) { l.motivo = `Guia ${SITUACAO[l.situacao] ?? `situação ${l.situacao}`}: entra num próximo demonstrativo`; continue; }
      if (!c) { l.motivo = 'Nenhuma conta faturada deste convênio com esta guia'; continue; }
      const p = primeira.get(c.id);
      if (!p) { primeira.set(c.id, l); daConta.set(l, c); continue; }
      if (p.guia === l.guia) { l.motivo = 'Guia repetida no demonstrativo'; continue; }
      p.informado = r2(p.informado + l.informado); p.liberado = r2(p.liberado + l.liberado); p.glosado = r2(p.glosado + l.glosado);
      p.glosas = [...new Map([...p.glosas, ...l.glosas].map((g: any) => [g.codigo, g])).values()];
      l.motivo = `Somada à guia ${p.guia}, da mesma conta`;
    }
    for (const [l, c] of daConta) {
      const saldo = await saldoAReceber(db, c.id);
      l.conta = { id: c.id, protocolo: c.protocol, paciente: c.paciente, saldo };
      if (saldo <= 0.004) { l.motivo = 'Conta já quitada'; continue; }
      if (l.liberado === 0 && l.glosado === 0) { l.motivo = 'Sem valor liberado nem glosado'; continue; }
      if (l.liberado > saldo + 0.004) { l.motivo = `Liberado (R$ ${l.liberado.toFixed(2)}) passa do saldo a receber (R$ ${saldo.toFixed(2)})`; continue; }
      l.glosado = r2(Math.min(l.glosado, saldo - l.liberado));
      l.acao = 'registrar';
    }
    const registrar = lidas.filter((l) => l.acao === 'registrar');
    const resumo = {
      convenio: { id: conv.id, nome: conv.name }, numero, data_emissao: emissao, ja_registrado: !!ja,
      valor_informado: num(achar(d, 'valorInformadoGeral')), valor_liberado: num(achar(d, 'valorLiberadoGeral')), valor_glosado: num(achar(d, 'valorGlosaGeral')),
      guias: lidas.map(({ conta, ...l }) => ({ ...l, conta: conta ? { protocolo: conta.protocolo, paciente: conta.paciente, saldo: conta.saldo } : null,
        situacao: SITUACAO[l.situacao] ?? l.situacao })),
      a_registrar: { guias: registrar.length, pago: r2(registrar.reduce((s, l) => s + l.liberado, 0)), glosado: r2(registrar.reduce((s, l) => s + l.glosado, 0)) },
      retorno: null as unknown,
    };
    if (lidas.some((l) => l.glosas.some((g) => !CODIGOS_GLOSA.has(g.codigo)))) avisos.push(`Demonstrativo ${numero}: há código de glosa fora da tabela do TISS`);
    if (!b.previa && !ja && registrar.length) {
      const motivo = (l: Item) => (l.glosas.length ? l.glosas.map((g) => `${g.codigo}${g.descricao ? ` ${g.descricao}` : ''}`).join('; ') : 'Glosa sem código no demonstrativo');
      const codigo = (l: Item) => l.glosas.map((g) => g.codigo).find((c) => /^\d{4}$/.test(c));
      resumo.retorno = await registrarRetorno(db, ctx, {
        convenio_id: conv.id, numero, data_demonstrativo: emissao, observacao: `Importado do demonstrativo TISS ${numero}`.slice(0, 500),
        itens: registrar.map((l) => ({ atendimento: l.conta!.protocolo, valor_pago: l.liberado,
          glosa: l.glosado > 0 ? { valor: l.glosado, categoria: b.categoria, codigo_tiss: codigo(l), motivo: `Demonstrativo ${numero}: ${motivo(l)}`.slice(0, 500) } : undefined })),
      });
    } else if (!b.previa && ja) avisos.push(`Demonstrativo ${numero} de ${conv.name} já registrado: nada foi gravado de novo`);
    saida.push(resumo);
  }
  return { previa: b.previa, demonstrativos: saida, avisos };
}
