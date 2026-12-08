/**
 * Teste de contrato com o conector REAL do LigaZap (backend/conector.js do repositório ligazap/whatsapp).
 * Sobe a API em processo e executa cada operação exatamente como o LigaZap faz, com a configuração
 * devolvida por GET /api/v1/ligazap/configuracao.
 *
 *   npx tsx --env-file=.env scripts/ligazap-contract.ts ../whatsapp/backend/conector.js
 *
 * Requer banco recém-semeado (npm run db:reset). O conector só aceita https e IP público: o teste
 * entrega um "resolver" com IP público fictício e um fetch que redireciona para o servidor local.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.js';
import pg from 'pg';
import { pool } from '../src/db.js';

// Conferências direto no banco com o papel do worker (enxerga todos os hospitais)
const adm = new pg.Pool({ connectionString: process.env.WORKER_DATABASE_URL });

const BOT = 'ls_botesp01_demoBotEsperanca2026';
const BOT_OUTRO = 'ls_botvid01_demoBotVida2026';
let passed = 0, failed = 0;
function check(name: string, cond: boolean, info?: unknown) {
  if (cond) { passed++; console.log(`  ✔ ${name}`); }
  else { failed++; console.log(`  ✘ ${name}`); if (info !== undefined) console.log('    ', JSON.stringify(info).slice(0, 800)); }
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Informe o caminho do conector.js do LigaZap');
  const conector = await import(pathToFileURL(path.resolve(file)).href);

  const server = buildApp().listen(0);
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const opcoes = {
    resolver: async () => [{ address: '203.0.113.10' }],
    fetchImpl: (url: string, init: RequestInit) => fetch(url.replace('https://ligasystem.test', local), init),
  };
  try {
    const cfgResp = await fetch(`${local}/api/v1/ligazap/configuracao`, { headers: { authorization: `Bearer ${BOT}` } });
    const cfg = { ...(await cfgResp.json()), base_url: 'https://ligasystem.test/api/v1/ligazap' };
    const chamar = (op: string, params: Record<string, unknown>, chave = BOT) => conector.chamar(cfg, chave, op, params, opcoes);
    const erro = async (op: string, params: Record<string, unknown>) => {
      try { await chamar(op, params); return null; } catch (e: any) { return { status: e.status, msg: e.message as string }; }
    };

    console.log('\n▶ Catálogo');
    const esp = await chamar('listarEspecialidades', {});
    check('especialidades com id = código', esp.itens.some((i: any) => i.id === 'ONC_CLIN' && i.nome), esp.itens);
    const conv = await chamar('listarConvenios', {});
    check('convênios', conv.itens.length > 0 && conv.itens.every((i: any) => i.id && i.nome), conv.itens);
    const prof = await chamar('listarProfissionais', {});
    check('profissionais com especialidade', prof.itens.length > 0 && prof.itens.every((i: any) => i.especialidade_id), prof.itens);

    const grade = await chamar('listarGrade', {});
    const ana = prof.itens.find((i: any) => i.nome === 'Dra. Ana Souza');
    const gAna = grade.itens.filter((g: any) => g.profissional_id === ana?.id);
    check('grade no formato do LigaZap (0 = domingo; duração = 1ª consulta)', gAna.length === 5
      && gAna.every((g: any) => g.dia_semana >= 1 && g.dia_semana <= 5 && g.hora_inicio === '08:00' && g.hora_fim === '12:00' && g.duracao_min === 40)
      && grade.itens.every((g: any) => prof.itens.some((p: any) => p.id === g.profissional_id)), grade.itens.slice(0, 6));

    console.log('\n▶ Horários ocupados');
    const de = new Date(), ate = new Date(Date.now() + 14 * 864e5);
    const oc = await chamar('listarOcupados', { inicio: de.toISOString(), fim: ate.toISOString() });
    check('ocupados no formato do LigaZap', oc.itens.length > 0
      && oc.itens.every((i: any) => i.profissional_id && Date.parse(i.fim) > Date.parse(i.inicio) && Date.parse(i.fim) - Date.parse(i.inicio) <= 864e5),
      oc.itens.slice(0, 3));

    // Um horário livre do LigaSystem (o mesmo que o LigaZap ofereceria)
    const av = await (await fetch(`${local}/api/v1/availability?tipo=consulta&especialidade=ONC_CLIN&procedimento_codigo=10101012-ONC1`
      + `&data_inicio=${de.toISOString().slice(0, 10)}&data_fim=${ate.toISOString().slice(0, 10)}`, { headers: { authorization: `Bearer ${BOT}` } })).json();
    const slots = av.resultados[0].slots;
    const [s1, s2] = [slots[0], slots[slots.length - 1]];
    const livre = (s: any) => !oc.itens.some((i: any) => i.profissional_id === s.profissional.id
      && Date.parse(i.inicio) < Date.parse(s.inicio) + 40 * 6e4 && Date.parse(i.fim) > Date.parse(s.inicio));
    check('horário livre não aparece como ocupado', livre(s1) && livre(s2), { s1, s2 });

    console.log('\n▶ Agendar, reenviar, remarcar, confirmar e cancelar');
    const consulta = crypto.randomUUID();
    const base = { especialidade_id: 'ONC_CLIN', profissional_id: s1.profissional.id, convenio_id: null,
                   paciente_nome: 'Carlos Teste LigaZap', paciente_nascimento: '1970-05-20', paciente_cpf: '52998224725',
                   telefone: '5584988887777', codigo: 'AB12CD', observacao: null };
    const cria = await chamar('criarAgendamento', { ...base, consulta_id: consulta, inicio: s1.inicio });
    const externo = cria.itens[0]?.externo_id;
    check('criarAgendamento devolve o id (externo_id)', !!externo && cria.status === 201, cria.json);
    const de2 = await chamar('criarAgendamento', { ...base, consulta_id: consulta, inicio: s1.inicio });
    check('reenvio do mesmo evento não duplica', de2.itens[0]?.externo_id === externo && de2.status === 200, de2.json);
    const dup = await erro('criarAgendamento', { ...base, consulta_id: crypto.randomUUID(), inicio: s1.inicio, paciente_cpf: '11144477735',
                                                 paciente_nome: 'Outra Pessoa' });
    check('mesmo horário para outra consulta é recusado com motivo legível', dup?.status === 409 && /HORARIO_INDISPONIVEL/.test(dup.msg), dup);
    const fora = await erro('criarAgendamento', { ...base, consulta_id: crypto.randomUUID(), inicio: '2030-01-01T03:07:00Z' });
    check('horário fora da grade é recusado', fora?.status === 409, fora);

    const nova = crypto.randomUUID();
    const rem = await chamar('remarcarAgendamento', { consulta_id: nova, anterior_externo_id: externo, profissional_id: s2.profissional.id,
                                                      inicio: s2.inicio, motivo: null });
    const externo2 = rem.itens[0]?.externo_id;
    check('remarcarAgendamento cria o novo e devolve o id', !!externo2 && externo2 !== externo, rem.json);
    const { rows: [velho] } = await adm.query(`SELECT status FROM appointments WHERE id = $1`, [externo]);
    check('o agendamento antigo fica "reagendado"', velho?.status === 'reagendado', velho);
    const rem2 = await chamar('remarcarAgendamento', { consulta_id: nova, anterior_externo_id: externo, profissional_id: s2.profissional.id,
                                                       inicio: s2.inicio });
    check('reenvio da remarcação não duplica', rem2.itens[0]?.externo_id === externo2, rem2.json);

    const conf = await chamar('atualizarStatus', { externo_id: externo2, status: 'confirmada' });
    check('confirmação do paciente', conf.json?.status === 'confirmado', conf.json);
    const real = await chamar('atualizarStatus', { externo_id: externo2, status: 'realizada' });
    check('"realizada" vinda do LigaZap é ignorada (é da recepção)', real.json?.ignorado === true, real.json);
    const canc = await chamar('cancelarAgendamento', { externo_id: externo2, motivo: null });
    check('cancelamento', canc.json?.status === 'cancelado', canc.json);
    const canc2 = await chamar('cancelarAgendamento', { externo_id: externo2 });
    check('cancelar de novo responde ok (idempotente)', canc2.json?.ja_cancelado === true, canc2.json);

    console.log('\n▶ Remarcação como o LigaZap envia (cancela a antiga antes de remarcar)');
    const [s3, s4, s5] = [slots[1], slots[2], s2];   // s2 foi liberado pelo cancelamento acima
    const c3 = crypto.randomUUID();
    const ext3 = (await chamar('criarAgendamento', { ...base, consulta_id: c3, profissional_id: s3.profissional.id, inicio: s3.inicio })).itens[0]?.externo_id;
    await chamar('cancelarAgendamento', { externo_id: ext3, motivo: 'Remarcada' });
    const c4 = crypto.randomUUID();
    const rem3 = await chamar('remarcarAgendamento', { ...base, consulta_id: c4, anterior_externo_id: ext3,
                                                       profissional_id: s4.profissional.id, inicio: s4.inicio, motivo: null });
    const ext4 = rem3.itens[0]?.externo_id;
    const { rows: [n4] } = await adm.query(
      `SELECT a.rescheduled_from, a.patient_id = o.patient_id AS mesmo_paciente FROM appointments a, appointments o WHERE a.id = $1 AND o.id = $2`,
      [ext4, ext3]);
    check('anterior já cancelada: remarcar cria a nova com o mesmo paciente', !!ext4 && rem3.status === 201
      && n4?.mesmo_paciente && n4?.rescheduled_from === ext3, { json: rem3.json, n4 });
    const c5 = crypto.randomUUID();
    const rem4 = await chamar('remarcarAgendamento', { ...base, consulta_id: c5, anterior_externo_id: null,
                                                       profissional_id: s5.profissional.id, inicio: s5.inicio, motivo: null });
    check('anterior sem id do LigaSystem: remarcar cria a nova com os dados enviados', !!rem4.itens[0]?.externo_id && rem4.status === 201, rem4.json);
    const canc5 = await chamar('cancelarAgendamento', { externo_id: rem4.itens[0]?.externo_id, motivo: null });
    check('e a nova pode ser cancelada depois', canc5.json?.status === 'cancelado', canc5.json);

    console.log('\n▶ Segurança');
    const { rows: [alheio] } = await adm.query(
      `SELECT a.id FROM appointments a JOIN tenants t ON t.id = a.tenant_id WHERE t.slug = 'esperanca' AND a.external_ref IS NULL LIMIT 1`);
    const naoLigazap = await erro('cancelarAgendamento', { externo_id: alheio.id });
    check('não cancela agendamento que não veio do LigaZap', naoLigazap?.status === 404, naoLigazap);
    let outroTenant: any = null;
    try { await chamar('cancelarAgendamento', { externo_id: externo }, BOT_OUTRO); } catch (e: any) { outroTenant = e; }
    check('chave de outro hospital não enxerga o agendamento', outroTenant?.status === 404, outroTenant?.message);
    const sem = await fetch(`${local}/api/v1/ligazap/especialidades`);
    check('sem chave = 401', sem.status === 401);
    const rec = await fetch(`${local}/api/v1/ligazap/especialidades`, { headers: { authorization: 'Bearer ls_recesp01_demoRecepcao2026' } });
    check('chave da recepção não usa a integração (403)', rec.status === 403);

    console.log('\n▶ Pedido de horário (modo solicitação)');
    const pedido = crypto.randomUUID();
    const ped = await chamar('enviarPedido', { id: pedido, codigo: 'PD9X', especialidade_id: 'HEMATO', profissional_id: null, convenio_id: null,
                                               preferencia_dia: null, preferencia_periodo: 'manha', motivo: 'modo',
                                               paciente_nome: 'Lucia Sem Cpf', paciente_nascimento: '1980-01-02', paciente_cpf: null,
                                               telefone: '5584977776666' });
    check('enviarPedido entra na fila de espera', !!ped.itens[0]?.externo_id, ped.json);
    const ped2 = await chamar('enviarPedido', { id: pedido, especialidade_id: 'HEMATO', paciente_nome: 'Lucia Sem Cpf', telefone: '5584977776666' });
    check('reenvio do pedido não duplica', ped2.itens[0]?.externo_id === ped.itens[0]?.externo_id, ped2.json);
    const { rows: pac } = await adm.query(`SELECT count(*)::int AS n FROM patients WHERE phone_whatsapp = '+5584977776666'`);
    check('paciente sem CPF identificado pelo telefone + nome (um cadastro só)', pac[0].n === 1, pac);
  } finally {
    server.close();
    await pool.end();
    await adm.end();
  }
  console.log(`\n${passed} ok, ${failed} falha(s)`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
