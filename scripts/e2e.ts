/**
 * Teste ponta a ponta do fluxo do Agente de IA no WhatsApp + backoffice.
 * Sobe a API em processo (porta 3999), o mock do WhatsApp (4010) e o worker (processo filho).
 * Requer banco recém-semeado:  npm run e2e   (o script npm já executa db:reset antes)
 */
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { buildApp } from '../src/app.js';
import { pool, observarConsultas } from '../src/db.js';
import { criarLimitador } from '../src/middleware/rateLimit.js';
import { somaDiasUteis } from '../src/services/laudos.js';
import { crc32 } from '../src/lib/zip.js';
import { startReceiver, type ReceivedEvent } from './mock-whatsapp.js';

const KEYS = {
  bot: 'ls_botesp01_demoBotEsperanca2026',
  recepcao: 'ls_recesp01_demoRecepcao2026',
  farmacia: 'ls_faresp01_demoFarmacia2026',
  faturamento: 'ls_fatesp01_demoFaturamento2026',
  admin: 'ls_admesp01_demoAdmin2026',
  botVida: 'ls_botvid01_demoBotVida2026',
  recVida: 'ls_recvid01_demoRecepcaoVida2026',
};
const MARIA = '+5511999990001', JOAO = '+5511999990002', ANA = '+5511999990003', PEDRO = '+5511999990004';

let BASE = '';
let passed = 0, failed = 0;
const events: ReceivedEvent[] = [];

async function call(key: keyof typeof KEYS, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(BASE + path, {
    method, headers: { authorization: `Bearer ${KEYS[key]}`, 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json: any = await r.json().catch(() => null);
  return { status: r.status, body: json, headers: r.headers };
}

function check(name: string, cond: boolean, info?: unknown) {
  if (cond) { passed++; console.log(`  ✔ ${name}`); }
  else { failed++; console.log(`  ✘ ${name}`); if (info !== undefined) console.log('    ', JSON.stringify(info, null, 1).slice(0, 1200)); }
}
const section = (t: string) => console.log(`\n▶ ${t}`);

/** Próximo dia útil a partir de hoje + n dias (YYYY-MM-DD). */
function weekday(n: number, wanted?: number[]): string {
  const d = new Date(Date.now() + n * 86_400_000);
  while ([0, 6].includes(d.getUTCDay()) || (wanted && !wanted.includes(d.getUTCDay()))) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
function cpf(seed: number): string {
  const base = String(100000000 + seed * 7919).slice(0, 9).split('').map(Number);
  const dv = (arr: number[]) => { const s = arr.reduce((a, n, i) => a + n * (arr.length + 1 - i), 0); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
  const d1 = dv(base); const d2 = dv([...base, d1]);
  return [...base, d1, d2].join('');
}
const newPatient = (i: number) => ({ cpf: cpf(i), telefone: `+55119888${String(10000 + i).slice(-5)}`, nome: `Paciente Teste ${i}`, data_nascimento: '1970-01-01' });
const avail = (key: keyof typeof KEYS, qs: Record<string, string | number>) =>
  call(key, 'GET', '/api/v1/availability?' + new URLSearchParams(Object.entries(qs).map(([k, v]) => [k, String(v)])));
const waitFor = async (pred: () => boolean, ms = 8000) => { const t = Date.now(); while (!pred() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 200)); return pred(); };

/** Teto de consultas por leitura (GET): cada ida ao banco custa ~90 ms em produção, e uma consulta por linha (N+1) cresce com os dados. */
const TETO_CONSULTAS_GET = 30;
const consultasGet = new Map<string, number>();
observarConsultas((rota, n) => { if (rota.startsWith('GET ')) consultasGet.set(rota, Math.max(n, consultasGet.get(rota) ?? 0)); });

async function main() {
  const server = buildApp().listen(3999);
  BASE = `http://localhost:${(server.address() as AddressInfo).port}`;
  const receiver = await startReceiver(4010, (e) => events.push(e), true);
  const worker = spawn('npx', ['tsx', '--env-file=.env', 'src/worker.ts'], { stdio: 'ignore', env: { ...process.env, WORKER_POLL_MS: '300' } });

  const D1 = weekday(3), D2 = weekday(10);

  section('1. Autenticação, licença e catálogo');
  check('sem API key → 401', (await fetch(BASE + '/api/v1/me')).status === 401);
  const me = await call('bot', 'GET', '/api/v1/me');
  check('bot autenticado com tenant e papel api_bot_whatsapp', me.body?.papel === 'api_bot_whatsapp', me.body);
  const cat = await call('bot', 'GET', '/api/v1/catalog');
  check('catálogo lista procedimentos e protocolos', cat.body?.procedimentos?.length > 5 && cat.body?.protocolos_terapeuticos?.length === 5);
  check('bot não acessa backoffice (estoque) → 403', (await call('bot', 'GET', '/api/v1/inventory')).status === 403);

  section('2. Identificação do paciente pelo WhatsApp');
  const pm = await call('bot', 'GET', `/api/v1/appointments/patient?telefone=${encodeURIComponent(MARIA)}`);
  check('paciente encontrado pelo telefone, CPF mascarado', pm.body?.pacientes?.[0]?.paciente?.cpf?.startsWith('***'), pm.body);

  section('3. Disponibilidade PET-CT (Unimed Nacional) com cobertura, estoque e preparo');
  const a1 = await avail('bot', { tipo: 'exame', procedimento_codigo: '41001060-PET', telefone: MARIA, data_inicio: D1, data_fim: D2, limite: 10 });
  const pet = a1.body?.resultados?.[0];
  check('slots retornados com slot_token', pet?.slots?.length > 0 && !!pet.slots[0].slot_token, a1.body);
  check('cobertura: exige autorização (pendente_autorizacao)', pet?.cobertura?.status_financeiro_inicial === 'pendente_autorizacao');
  check('estoque avaliado (FDG-18F)', ['ok', 'alerta'].includes(pet?.estoque?.status), pet?.estoque);
  check('preparo PET-CT anexado (jejum 6h)', pet?.preparo?.jejum_horas === 6);

  section('4. Agendamento automático + idempotência');
  const body1 = { slot_token: pet.slots[0].slot_token, paciente: { telefone: MARIA } };
  const c1 = await call('bot', 'POST', '/api/v1/appointments', body1, { 'idempotency-key': 'wamid.MARIA-PET-001' });
  check('201 criado com protocolo', c1.status === 201 && /^ONC-\d{4}-\d{6}$/.test(c1.body?.protocolo), c1.body);
  check('financeiro pendente_autorizacao', c1.body?.financeiro?.status === 'pendente_autorizacao');
  check('reserva de estoque FDG-18F', c1.body?.estoque?.reservas?.some((r: any) => r.codigo === 'RF-FDG18F' && r.status === 'reservada'));
  check('mensagem pronta para WhatsApp', c1.body?.mensagem_whatsapp?.includes(c1.body?.protocolo));
  const c1b = await call('bot', 'POST', '/api/v1/appointments', body1, { 'idempotency-key': 'wamid.MARIA-PET-001' });
  check('retry com mesma Idempotency-Key devolve o MESMO agendamento', c1b.body?.id === c1.body?.id && c1b.headers.get('idempotent-replayed') === 'true');
  const c1c = await call('bot', 'POST', '/api/v1/appointments', { ...body1, observacoes: 'x' }, { 'idempotency-key': 'wamid.MARIA-PET-001' });
  check('mesma chave com payload diferente → 422', c1c.status === 422 && c1c.body?.erro?.codigo === 'IDEMPOTENCIA_CHAVE_REUTILIZADA');
  const c1d = await call('bot', 'POST', '/api/v1/appointments', body1);
  check('bot sem Idempotency-Key → 400', c1d.status === 400);
  const petId = c1.body.id;

  section('5. Concorrência: 6 conversas disputando o MESMO horário de tomografia');
  const tc = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41001095-TC', data_inicio: D1, data_fim: D1, limite: 1 })).body.resultados[0];
  const racers = await Promise.all(Array.from({ length: 6 }, (_, i) => call('bot', 'POST', '/api/v1/appointments',
    { slot_token: tc.slots[0].slot_token, paciente: newPatient(i + 1) }, { 'idempotency-key': `race-${i}` })));
  const ok = racers.filter((r) => r.status === 201), conflict = racers.filter((r) => r.status === 409);
  check(`exatamente 1 sucesso e 5 × 409 SLOT_INDISPONIVEL (obtido ${ok.length}/${conflict.length})`,
        ok.length === 1 && conflict.length === 5 && conflict.every((r) => r.body?.erro?.codigo === 'SLOT_INDISPONIVEL'),
        racers.map((r) => [r.status, r.body?.erro?.codigo]));
  check('cadastro mínimo criou paciente particular', ok[0]?.body?.financeiro?.status === 'particular_pendente');
  const tcId = ok[0]?.body?.id;

  section('6. Estoque crítico: cota de FDG-18F (4 doses) se esgota');
  const petSlots = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41001060-PET', data_inicio: D1, data_fim: D2, limite: 10, max_por_dia: 1 })).body.resultados[0].slots;
  const extra = [];
  for (let i = 0; i < 3; i++)
    extra.push(await call('bot', 'POST', '/api/v1/appointments', { slot_token: petSlots[i].slot_token, paciente: newPatient(20 + i), aceita_particular: true },
                          { 'idempotency-key': `pet-extra-${i}` }));
  check('3 PET-CT adicionais agendados (4/4 doses)', extra.every((r) => r.status === 201), extra.map((r) => r.body?.erro ?? r.status));
  const a6 = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41001060-PET', data_inicio: D1, data_fim: D2 })).body.resultados[0];
  check('disponibilidade sinaliza ESTOQUE_INSUFICIENTE e sugere fila', a6.agendavel === false && a6.bloqueios[0]?.codigo === 'ESTOQUE_INSUFICIENTE' && !!a6.sugestao, a6.bloqueios);
  const c6 = await call('bot', 'POST', '/api/v1/appointments', { slot_token: petSlots[4].slot_token, paciente: newPatient(30) }, { 'idempotency-key': 'pet-sem-estoque' });
  check('5º PET-CT recusado → 409 ESTOQUE_INSUFICIENTE (rollback total)', c6.status === 409 && c6.body?.erro?.codigo === 'ESTOQUE_INSUFICIENTE', c6.body);

  section('7. Fila de espera + cancelamento libera vaga, estorna estoque e notifica a fila');
  const w = await call('bot', 'POST', '/api/v1/waitlist', { paciente: { telefone: JOAO }, tipo: 'exame', procedimento_id: '41001060-PET', prioridade: 'urgente' });
  check('João na fila; prioridade urgente do bot rebaixada para alta', w.status === 201 && w.body?.prioridade === 'alta', w.body);
  const cx = await call('bot', 'PATCH', `/api/v1/appointments/${extra[0].body.id}/cancel`, { telefone: newPatient(20).telefone, motivo: 'Paciente viajará' });
  check('cancelado com estorno de estoque e fila notificada', cx.body?.status === 'cancelado' && cx.body?.estoque_estornado_itens >= 1 && cx.body?.fila_espera_notificados === 1, cx.body);
  const a7 = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41001060-PET', data_inicio: D1, data_fim: D2 })).body.resultados[0];
  check('PET-CT volta a ficar agendável após estorno', a7.agendavel === true && a7.slots.length > 0);
  const notOwner = await call('bot', 'PATCH', `/api/v1/appointments/${petId}/cancel`, { telefone: JOAO, motivo: 'teste' });
  check('bot não cancela agendamento de outro paciente → 403', notOwner.status === 403);

  section('8. Regras financeiras');
  const aj = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41001060-PET', telefone: JOAO, data_inicio: D1, data_fim: D2 })).body.resultados[0];
  check('Unimed Básico: PET-CT NAO_COBERTO sinalizado na disponibilidade', aj.bloqueios.some((b: any) => b.codigo === 'NAO_COBERTO'), aj.bloqueios);
  const cj = await call('bot', 'POST', '/api/v1/appointments', { slot_token: aj.slots[0].slot_token, paciente: { telefone: JOAO } }, { 'idempotency-key': 'joao-1' });
  check('sem aceite → 422 NAO_COBERTO', cj.status === 422 && cj.body?.erro?.codigo === 'NAO_COBERTO');
  const cj2 = await call('bot', 'POST', '/api/v1/appointments', { slot_token: aj.slots[0].slot_token, paciente: { telefone: JOAO }, aceita_particular: true, waitlist_id: w.body.id }, { 'idempotency-key': 'joao-2' });
  check('com aceita_particular → particular_pendente', cj2.status === 201 && cj2.body?.financeiro?.status === 'particular_pendente', cj2.body);
  const us = (await avail('bot', { tipo: 'exame', procedimento_codigo: '40901122-US', data_inicio: D1, data_fim: D2 })).body.resultados[0];
  const ca = await call('bot', 'POST', '/api/v1/appointments', { slot_token: us.slots[0].slot_token, paciente: { telefone: ANA } }, { 'idempotency-key': 'ana-1' });
  check('Ana: carteirinha vencida → 422 CARTEIRINHA_VENCIDA', ca.body?.erro?.codigo === 'CARTEIRINHA_VENCIDA', ca.body);
  const cp = await call('bot', 'POST', '/api/v1/appointments', { slot_token: us.slots[1].slot_token, paciente: { telefone: PEDRO } }, { 'idempotency-key': 'pedro-1' });
  check('Pedro: pendência financeira → 422 PENDENCIA_FINANCEIRA', cp.body?.erro?.codigo === 'PENDENCIA_FINANCEIRA', cp.body);

  section('9. Preparo e confirmação via WhatsApp');
  const pr = await call('bot', 'GET', `/api/v1/appointments/${petId}/preparo?telefone=${encodeURIComponent(MARIA)}`);
  check('preparo retornado com texto para WhatsApp', pr.body?.mensagem_whatsapp?.includes('Jejum'));
  check('preparo de outro paciente → 403', (await call('bot', 'GET', `/api/v1/appointments/${petId}/preparo?telefone=${encodeURIComponent(JOAO)}`)).status === 403);
  const cf = await call('bot', 'PATCH', `/api/v1/appointments/${petId}/confirm`, { telefone: MARIA });
  check('presença confirmada', cf.body?.status === 'confirmado');

  section('10. Central de Infusão: duração dinâmica + validação farmacêutica');
  const inf = (await avail('bot', { tipo: 'medicacao', protocolo: 'FOLFOX6', telefone: MARIA, data_inicio: D1, data_fim: D2, limite: 3 })).body.resultados[0];
  check('FOLFOX6 = 30 pré + 150 infusão + 30 obs + 15 setup = 225 min', inf?.duracao_minutos === 225, inf);
  check('slot aloca poltrona', !!inf?.slots?.[0]?.local?.poltrona);
  const ci = await call('bot', 'POST', '/api/v1/appointments', { slot_token: inf.slots[0].slot_token, paciente: { telefone: MARIA }, ciclo: 3 }, { 'idempotency-key': 'maria-qt-c3' });
  check('infusão agendada com validação farmacêutica pendente e quimioterápicos reservados',
        ci.status === 201 && ci.body?.validacao_farmaceutica === 'pendente' && ci.body?.estoque?.reservas?.length === 4, ci.body);
  const start1 = await call('recepcao', 'PATCH', `/api/v1/appointments/${ci.body.id}/status`, { status: 'em_atendimento' });
  check('início da infusão bloqueado sem validação → 422', start1.body?.erro?.codigo === 'VALIDACAO_FARMACEUTICA_PENDENTE');
  const ph = await call('farmacia', 'PATCH', `/api/v1/appointments/${ci.body.id}/pharma-validation`, { status: 'validado' });
  check('farmácia valida prescrição', ph.body?.validacao_farmaceutica === 'validado');
  check('recepção não valida farmácia → 403', (await call('recepcao', 'PATCH', `/api/v1/appointments/${ci.body.id}/pharma-validation`, { status: 'validado' })).status === 403);
  await call('faturamento', 'PATCH', `/api/v1/appointments/${ci.body.id}/authorization`, { status: 'autorizado', numero_guia: 'G-778899', senha: 'SENHA123' });
  await call('recepcao', 'PATCH', `/api/v1/appointments/${ci.body.id}/status`, { status: 'em_atendimento' });
  const done = await call('recepcao', 'PATCH', `/api/v1/appointments/${ci.body.id}/status`, { status: 'realizado' });
  check('realizado → baixa de estoque (consumida) e financeiro faturado',
        done.body?.estoque?.reservas?.every((r: any) => r.status === 'consumida') && done.body?.financeiro?.status === 'faturado', done.body);

  section('11. Mapa cirúrgico (somente equipe) com leito pós-operatório');
  const sb = (await avail('bot', { tipo: 'cirurgia', procedimento_codigo: '30602238-MAST', data_inicio: D1, data_fim: D2 })).body.resultados[0];
  check('bot: cirurgia → REQUER_ATENDIMENTO_HUMANO', sb.bloqueios[0]?.codigo === 'REQUER_ATENDIMENTO_HUMANO' && sb.slots.length === 0);
  const sr = (await avail('recepcao', { tipo: 'cirurgia', procedimento_codigo: '30602238-MAST', cpf: '52998224725', data_inicio: D1, data_fim: D2, limite: 2 })).body.resultados[0];
  const cs = await call('recepcao', 'POST', '/api/v1/appointments', {
    slot_token: sr.slots[0].slot_token, paciente: { cpf: '52998224725' },
    guia: { numero: 'G-55001', senha: 'AUT-9981' },
    cirurgia: { anestesia: 'geral', lateralidade: 'esquerda', equipe: [{ profissional_id: '30000000-0000-4000-8000-000000000005', papel: 'anestesista' }] },
  });
  check('cirurgia agendada: RPA, equipe, OPME reservado e leito de enfermaria',
        cs.status === 201 && cs.body?.cirurgia?.leito_pos_operatorio?.tipo === 'enfermaria' && cs.body?.cirurgia?.opme === true
        && cs.body?.cirurgia?.equipe?.length === 2 && cs.body?.financeiro?.status === 'autorizado', cs.body);

  section('11b. Telas de gestão: centro cirúrgico, leitos, indicadores e relatórios CSV');
  const diaCir = new Date(sr.slots[0].inicio).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const mc = await call('farmacia', 'GET', `/api/v1/surgeries/map?data=${diaCir}`);
  const cir = mc.body?.salas?.flatMap((s: any) => s.cirurgias).find((c: any) => c.agendamento_id === cs.body?.id);
  check('mapa cirúrgico do dia: sala, equipe (cirurgião primeiro) e leito pós-op',
        mc.status === 200 && cir?.equipe?.[0]?.papel === 'cirurgiao' && cir?.equipe?.length === 2 && cir?.leito?.tipo === 'enfermaria', mc.body);
  check('RPA só depois do check-in na sala', (await call('recepcao', 'PATCH', `/api/v1/surgeries/${cir?.id}/rpa`)).body?.erro?.codigo === 'TRANSICAO_INVALIDA');
  check('farmácia não movimenta o mapa cirúrgico', (await call('farmacia', 'PATCH', `/api/v1/surgeries/${cir?.id}/rpa`)).status === 403);
  await call('recepcao', 'PATCH', `/api/v1/appointments/${cs.body?.id}/status`, { status: 'em_atendimento' });
  const rpa = await call('recepcao', 'PATCH', `/api/v1/surgeries/${cir?.id}/rpa`);
  const mc2 = await call('recepcao', 'GET', `/api/v1/surgeries/map?data=${diaCir}`);
  check('check-in → em sala → RPA', rpa.status === 200
        && mc2.body.salas.flatMap((s: any) => s.cirurgias).find((c: any) => c.id === cir?.id)?.status_mapa === 'rpa', rpa.body);

  const diaLeito = new Date(new Date(sr.slots[0].inicio).getTime() + 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const ml = await call('recepcao', 'GET', `/api/v1/beds/map?data=${diaLeito}`);
  const leito = ml.body?.leitos?.find((b: any) => b.reservas.some((r: any) => r.agendamento_id === cs.body?.id));
  check('mapa de leitos: leito reservado para o pós-operatório', ml.status === 200 && leito?.situacao === 'reservado'
        && ml.body.resumo.total === 4 && ml.body.resumo.reservados >= 1, ml.body);
  const resId = leito?.reservas[0]?.id;
  check('internação: reservado → ocupado', (await call('recepcao', 'PATCH', `/api/v1/bed-reservations/${resId}`, { status: 'ocupado' })).body?.status === 'ocupado');
  check('ocupado não volta a reservado', (await call('recepcao', 'PATCH', `/api/v1/bed-reservations/${resId}`, { status: 'reservado' })).status === 400);
  check('mapa mostra o leito ocupado',
        (await call('recepcao', 'GET', `/api/v1/beds/map?data=${diaLeito}`)).body?.leitos?.find((b: any) => b.id === leito?.id)?.situacao === 'ocupado');

  const ind = await call('faturamento', 'GET', `/api/v1/indicators?de=${today()}&ate=${D2}`);
  const occ = (t: string) => ind.body?.ocupacao?.find((o: any) => o.tipo === t);
  check('indicadores: totais, taxas, origem e ocupação da grade e dos leitos',
        ind.status === 200 && ind.body.agendamentos.total > 0 && ind.body.origem.some((o: any) => o.origem === 'whatsapp_ia')
        && occ('exame')?.minutos_grade > 0 && occ('exame')?.ocupacao_pct > 0 && ind.body.leitos.ocupacao_pct > 0
        && typeof ind.body.taxas.cancelamento_pct === 'number', ind.body);
  check('indicadores: período invertido recusado', (await call('faturamento', 'GET', `/api/v1/indicators?de=${D2}&ate=${today()}`)).status === 400);

  const csvR = await fetch(`${BASE}/api/v1/reports/agenda?de=${today()}&ate=${D2}`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
  const csvBytes = new Uint8Array(await csvR.arrayBuffer());
  const csv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
  check('relatório CSV da agenda (BOM, ";" e uma linha por agendamento)',
        csvR.status === 200 && /text\/csv/.test(csvR.headers.get('content-type') ?? '') && csv.startsWith('﻿protocolo;inicio;')
        && csv.trim().split('\r\n').length - 1 === ind.body?.agendamentos?.total, csv.slice(0, 300));
  const csvE = await fetch(`${BASE}/api/v1/reports/estoque?de=${today()}&ate=${D2}`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
  check('relatório CSV do estoque traz as movimentações', csvE.status === 200 && /reserva/.test(await csvE.text()));
  check('relatório desconhecido → 404', (await call('faturamento', 'GET', `/api/v1/reports/senhas?de=${today()}&ate=${D2}`)).status === 404);
  check('bot não acessa relatórios', (await call('bot', 'GET', `/api/v1/reports/agenda?de=${today()}&ate=${D2}`)).status === 403);
  await call('recepcao', 'PATCH', `/api/v1/appointments/${cs.body?.id}/status`, { status: 'realizado' });
  const prod = await (await fetch(`${BASE}/api/v1/reports/producao?de=${today()}&ate=${D2}`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } })).text();
  check('produção por profissional: cirurgião e anestesista da cirurgia realizada',
        /;cirurgiao;30602238-MAST;Mastectomia[^;]*;1;/.test(prod) && /;anestesista;30602238-MAST;Mastectomia[^;]*;1;/.test(prod), prod.slice(0, 600));
  check('exportação fica na auditoria', (await call('admin', 'GET', '/api/v1/audit?entidade_id=agenda')).body?.eventos?.some((e: any) => e.acao === 'exportacao'));

  section('11c. Radioterapia: plano com frações em dias úteis, deslocamento, reposição e suspensão');
  const RT = '70000000-0000-4000-8000-000000000017', BUNKER = '40000000-0000-4000-8000-000000000016', LINAC = '41000000-0000-4000-8000-000000000007';
  const qui = weekday(4, [4]);                                   // quinta-feira
  const addD = (d: string, n: number) => new Date(Date.parse(d + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10);
  const sex = addD(qui, 1), seg = addD(qui, 4), ter = addD(qui, 5);
  const localHm = (iso: string) => new Date(iso).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  const localD = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  // sexta 08:00 já ocupada no acelerador por outro paciente; segunda bloqueada (manutenção)
  const ocup = await call('recepcao', 'POST', '/api/v1/appointments', { procedimento_id: RT, sala_id: BUNKER, equipamento_id: LINAC,
    inicio: new Date(`${sex}T11:00:00Z`).toISOString(), paciente: newPatient(1901) });
  const blk = await pool.connect();
  await blk.query('BEGIN'); await blk.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  await blk.query(`INSERT INTO schedule_blocks (tenant_id, equipment_id, period, reason) VALUES ('10000000-0000-4000-8000-000000000001', $1,
                   tstzrange(($2::date)::timestamp AT TIME ZONE 'America/Sao_Paulo', ($2::date + 1)::timestamp AT TIME ZONE 'America/Sao_Paulo'), 'Manutenção preventiva do acelerador')`, [LINAC, seg]);
  await blk.query('COMMIT'); blk.release();
  const plano = { paciente: newPatient(900), procedimento: '41501012-IMRT', profissional_id: '30000000-0000-4000-8000-000000000009',
    cid: 'c50.9', tecnica: 'IMRT', regiao: 'Mama esquerda e fossa supraclavicular', dose_total_gy: 10, fracoes: 5, data_inicio: qui, horario: '08:00' };
  check('bot não cria plano de radioterapia', (await call('bot', 'POST', '/api/v1/radiotherapy/courses', plano)).status === 403);
  check('procedimento que não é de radioterapia → 422',
        (await call('recepcao', 'POST', '/api/v1/radiotherapy/courses', { ...plano, procedimento: '41001095-TC' })).body?.erro?.codigo === 'PROCEDIMENTO_INVALIDO');
  const rt = await call('recepcao', 'POST', '/api/v1/radiotherapy/courses', plano);
  const rtSes = rt.body?.sessoes ?? [];
  check('plano criado: 5 frações, 2 Gy/fração, CID normalizado', rt.status === 201 && rtSes.length === 5 && rt.body.dose_por_fracao_gy === 2
        && rt.body.cid === 'C50.9' && rtSes.map((x: any) => x.fracao).join() === '1,2,3,4,5', rt.body);
  check('frações em dias úteis: pula o fim de semana e a segunda bloqueada',
        rtSes.map((x: any) => localD(x.start_at)).join() === [qui, sex, ter, addD(ter, 1), addD(ter, 2)].join()
        && rt.body.dias_deslocados?.some((x: any) => x.data === seg), { sessoes: rtSes.map((x: any) => x.start_at), desl: rt.body?.dias_deslocados });
  check('sexta com 08:00 ocupado: fração no horário livre mais próximo (07:40)', ocup.status === 201
        && localHm(rtSes[1]?.start_at) === '07:40' && localHm(rtSes[0]?.start_at) === '08:00', rtSes.map((x: any) => localHm(x.start_at)));
  const agSex = await call('recepcao', 'GET', `/api/v1/appointments?data=${sex}&tipo=exame`);
  check('agenda do dia mostra a fração (2/5)', agSex.body?.agendamentos?.some((a: any) => a.fracao === 2 && a.fracoes === 5));
  const ob = await pool.connect();
  await ob.query('BEGIN'); await ob.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  const evs = (await ob.query(`SELECT count(*)::int AS n FROM webhook_outbox WHERE event_type = 'appointment.created' AND payload->>'id' = ANY($1)`,
                               [rtSes.map((x: any) => x.id)])).rows[0].n;
  await ob.query('ROLLBACK'); ob.release();
  check('WhatsApp: só a 1ª fração gera mensagem de confirmação', evs === 1, evs);
  await call('recepcao', 'PATCH', `/api/v1/appointments/${rtSes[0].id}/status`, { status: 'faltou', motivo: 'Não compareceu' });
  const aRepor = await call('farmacia', 'GET', `/api/v1/radiotherapy/courses/${rt.body.id}`);
  check('falta deixa 1 fração a repor', aRepor.body?.a_repor === 1 && aRepor.body?.agendadas === 4, aRepor.body);
  const rep = await call('recepcao', 'POST', `/api/v1/radiotherapy/courses/${rt.body.id}/replace-missing`);
  const nova = rep.body?.sessoes?.find((x: any) => x.fracao === 6);
  check('reposição: fração 6 no dia útil seguinte à última', rep.status === 200 && rep.body.repostas === 1 && rep.body.a_repor === 0
        && localD(nova?.start_at) === addD(ter, 3), rep.body);
  check('nada mais a repor → 409', (await call('recepcao', 'POST', `/api/v1/radiotherapy/courses/${rt.body.id}/replace-missing`)).body?.erro?.codigo === 'NADA_A_REPOR');
  const sus = await call('recepcao', 'PATCH', `/api/v1/radiotherapy/courses/${rt.body.id}/suspend`, { motivo: 'Radiodermite grau 3' });
  check('suspensão cancela as 5 frações futuras', sus.body?.situacao === 'suspenso' && sus.body?.fracoes_canceladas === 5
        && sus.body.sessoes.filter((x: any) => x.status === 'cancelado').length === 5, sus.body);
  const lst = await call('faturamento', 'GET', '/api/v1/radiotherapy/courses?situacao=todos');
  check('lista de planos traz o plano suspenso', lst.body?.planos?.some((x: any) => x.id === rt.body.id && x.situacao === 'suspenso'));

  section('11d. Feriados e bloqueios de agenda');
  const TC_ROOM = '40000000-0000-4000-8000-000000000011', D3 = weekday(12);
  const slotsTC = async () => (await avail('recepcao', { tipo: 'exame', procedimento_codigo: '41001095-TC', data_inicio: D3, data_fim: D3, limite: 50 })).body?.resultados?.[0]?.slots?.length ?? -1;
  const antes = await slotsTC();
  check('farmácia não cria bloqueio', (await call('farmacia', 'POST', '/api/v1/blocks', { escopo: 'hospital', data_inicio: D3, data_fim: D3, motivo: 'Teste' })).status === 403);
  check('bloqueio de sala sem a sala → 400', (await call('recepcao', 'POST', '/api/v1/blocks', { escopo: 'sala', data_inicio: D3, data_fim: D3, motivo: 'Manutenção' })).status === 400);
  const bq = await call('recepcao', 'POST', '/api/v1/blocks', { escopo: 'sala', recurso_id: TC_ROOM, data_inicio: D3, data_fim: D3, motivo: 'Manutenção do tomógrafo' });
  check('bloqueio da sala de tomografia some com os horários do dia', bq.status === 201 && bq.body.criados === 1 && antes > 0 && (await slotsTC()) === 0, { antes, bq: bq.body });
  check('mesmo bloqueio de novo não duplica', (await call('recepcao', 'POST', '/api/v1/blocks', { escopo: 'sala', recurso_id: TC_ROOM, data_inicio: D3, data_fim: D3, motivo: 'Manutenção do tomógrafo' })).body?.criados === 0);
  const lb = await call('farmacia', 'GET', `/api/v1/blocks?de=${D3}&ate=${D3}`);
  const g = lb.body?.bloqueios?.find((x: any) => x.motivo === 'Manutenção do tomógrafo');
  check('lista de bloqueios traz a sala e os recursos para escolher', lb.status === 200 && g?.salas?.[0] === 'Sala Tomografia'
        && lb.body.recursos.salas.length > 0 && lb.body.recursos.equipamentos.length > 0);
  const rm = await call('recepcao', 'POST', '/api/v1/blocks/remove', { ids: g?.ids ?? [], motivo: 'Manutenção adiada' });
  check('remover o bloqueio devolve os horários', rm.body?.removidos === 1 && (await slotsTC()) === antes, rm.body);
  check('remover de novo → 404', (await call('recepcao', 'POST', '/api/v1/blocks/remove', { ids: g?.ids ?? [], motivo: 'de novo' })).status === 404);

  const anoQV = Number(today().slice(0, 4)) + 1;
  const fer = await call('recepcao', 'GET', `/api/v1/holidays?ano=${anoQV}`);
  check('feriados nacionais do ano (10 nacionais + 3 facultativos)', fer.body?.feriados?.length === 13
        && fer.body.feriados.filter((f: any) => f.tipo === 'nacional').length === 10 && fer.body.feriados.every((f: any) => !f.ja_bloqueado), fer.body);
  // um feriado nacional em dia útil cujo dia útil seguinte também é dia útil comum
  const isoDowE = (d: string) => ((new Date(d + 'T12:00:00Z').getUTCDay() + 6) % 7) + 1;
  const datasFer = new Set(fer.body.feriados.map((f: any) => f.data));
  const alvo = fer.body.feriados.find((f: any) => f.tipo === 'nacional' && isoDowE(f.data) <= 4 && isoDowE(f.data) >= 2
                                       && !datasFer.has(addD(f.data, 1)) && !datasFer.has(addD(f.data, -1)));
  const ap = await call('recepcao', 'POST', '/api/v1/holidays/apply', { ano: anoQV, datas: [alvo.data] });
  const salasA = lb.body.recursos.salas.length;
  check(`feriado (${alvo.nome}) bloqueia todas as salas`, ap.status === 201 && ap.body.bloqueios_criados === salasA, ap.body);
  check('aplicar de novo não duplica', (await call('recepcao', 'POST', '/api/v1/holidays/apply', { ano: anoQV, datas: [alvo.data] })).body?.bloqueios_criados === 0);
  check('feriado marcado como já bloqueado', (await call('recepcao', 'GET', `/api/v1/holidays?ano=${anoQV}`)).body?.feriados?.find((f: any) => f.data === alvo.data)?.ja_bloqueado === true);
  check('data que não é feriado → 422', (await call('recepcao', 'POST', '/api/v1/holidays/apply', { ano: anoQV, datas: [`${anoQV}-03-03`] })).status === 422);
  const lbF = await call('recepcao', 'GET', `/api/v1/blocks?de=${alvo.data}&ate=${alvo.data}`);
  check('lista mostra o feriado como hospital inteiro', lbF.body?.bloqueios?.some((x: any) => x.motivo === `Feriado: ${alvo.nome}` && x.hospital_inteiro));
  const rtF = await call('recepcao', 'POST', '/api/v1/radiotherapy/courses', { ...plano, paciente: newPatient(1902), data_inicio: addD(alvo.data, -1), fracoes: 2, dose_total_gy: 4 });
  check('radioterapia pula o feriado e diz o motivo', rtF.status === 201
        && rtF.body.sessoes.map((x: any) => localD(x.start_at)).join() === [addD(alvo.data, -1), addD(alvo.data, 1)].join()
        && rtF.body.dias_deslocados?.some((x: any) => x.data === alvo.data && x.motivo === `Feriado: ${alvo.nome}`), rtF.body);

  section('11e. SUS APAC (oncologia): solicitação, autorização, produção por competência e exportação');
  const pac902 = { cpf: newPatient(1902).cpf };
  const apacBase = { paciente: pac902, modalidade: 'radioterapia', procedimento_sigtap: '03.04.01.999-9', procedimento_nome: 'Radioterapia (teste e2e)',
    cid: 'c509', data_diagnostico: '2026-10-01', estadiamento: 'T2N1M0', finalidade: 'adjuvante',
    profissional_id: '30000000-0000-4000-8000-000000000009', plano_radioterapia_id: rtF.body.id };
  check('sem CNS do paciente → 422', (await call('recepcao', 'POST', '/api/v1/apac', apacBase)).body?.erro?.codigo === 'CNS_OBRIGATORIO');
  check('CNS inválido → 400', (await call('recepcao', 'POST', '/api/v1/apac', { ...apacBase, cns_paciente: '123456789012345' })).status === 400);
  check('procedimento fora do grupo 03.04 → 400', (await call('recepcao', 'POST', '/api/v1/apac', { ...apacBase, cns_paciente: '198765432100003', procedimento_sigtap: '0201010011' })).status === 400);
  check('bot não solicita APAC', (await call('bot', 'POST', '/api/v1/apac', { ...apacBase, cns_paciente: '198765432100003' })).status === 403);
  const ap1 = await call('recepcao', 'POST', '/api/v1/apac', { ...apacBase, cns_paciente: '198 7654 3210 0003' });
  check('APAC solicitada; CID normalizado e CNS gravado no cadastro', ap1.status === 201 && ap1.body.situacao === 'solicitada'
        && ap1.body.cid === 'C50.9' && ap1.body.paciente.cns === '198765432100003', ap1.body);
  check('mesma APAC vigente de novo → 409', (await call('recepcao', 'POST', '/api/v1/apac', apacBase)).body?.erro?.codigo === 'APAC_DUPLICADA');
  const compIni = localD(rtF.body.sessoes[0].start_at).slice(0, 7);
  check('farmácia não autoriza', (await call('farmacia', 'PATCH', `/api/v1/apac/${ap1.body.id}/authorize`, { numero: '3526100012345', competencia_inicial: compIni })).status === 403);
  check('número com 12 dígitos → 400', (await call('faturamento', 'PATCH', `/api/v1/apac/${ap1.body.id}/authorize`, { numero: '352610001234', competencia_inicial: compIni })).status === 400);
  const aut = await call('faturamento', 'PATCH', `/api/v1/apac/${ap1.body.id}/authorize`, { numero: '3526100012345', competencia_inicial: compIni });
  check('autorizada por 3 competências (1ª inicial, demais continuidade)', aut.body?.situacao === 'autorizada' && aut.body.validade.de === `${compIni}-01`
        && aut.body.competencias.length === 3 && aut.body.competencias.map((c: any) => c.tipo).join() === 'inicial,continuidade,continuidade', aut.body);
  const ap2 = await call('faturamento', 'POST', '/api/v1/apac', { ...apacBase, modalidade: 'quimioterapia', plano_radioterapia_id: undefined,
                                                                  procedimento_sigtap: '0304020000', procedimento_nome: 'Quimioterapia (teste e2e)' });
  check('mesmo número em outra APAC → 409', (await call('faturamento', 'PATCH', `/api/v1/apac/${ap2.body?.id}/authorize`, { numero: '3526100012345', competencia_inicial: compIni })).body?.erro?.codigo === 'NUMERO_DUPLICADO');
  check('gestor nega a segunda', (await call('faturamento', 'PATCH', `/api/v1/apac/${ap2.body?.id}/deny`, { motivo: 'Laudo incompleto' })).body?.situacao === 'negada');
  await call('recepcao', 'PATCH', `/api/v1/appointments/${rtF.body.sessoes[0].id}/status`, { status: 'realizado' });
  const ver = await call('farmacia', 'GET', `/api/v1/apac/${ap1.body.id}`);
  check('produção: sessão realizada conta na competência inicial', ver.body?.sessoes_realizadas === 1 && ver.body.competencias[0].sessoes === 1, ver.body);
  check('recepção não exporta a competência', (await call('recepcao', 'GET', `/api/v1/apac/export?competencia=${compIni}`)).status === 403);
  const exp = await fetch(`${BASE}/api/v1/apac/export?competencia=${compIni}`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
  const expTxt = await exp.text();
  check('CSV da competência: número, APAC inicial, SIGTAP e CNS em formato de texto, quantidade 1',
        exp.status === 200 && /;3526100012345;1-inicial;/.test(expTxt) && /;03\.04\.01\.999-9;/.test(expTxt) && /;198 7654 3210 0003;/.test(expTxt)
        && /;Radioterapia \(teste e2e\);1;adjuvante;/.test(expTxt) && !/Quimioterapia \(teste e2e\)/.test(expTxt), expTxt);
  check('encerrar ao fim do tratamento', (await call('faturamento', 'PATCH', `/api/v1/apac/${ap1.body.id}/close`, { motivo: 'termino_tratamento' })).body?.situacao === 'encerrada');
  check('encerrar de novo → 409', (await call('faturamento', 'PATCH', `/api/v1/apac/${ap1.body.id}/close`, { motivo: 'alta' })).status === 409);
  const abertas = await call('recepcao', 'GET', '/api/v1/apac');
  check('lista de abertas não traz encerrada nem negada', abertas.status === 200 && !abertas.body.apacs.some((a: any) => [ap1.body.id, ap2.body?.id].includes(a.id)));

  section('11f. Manutenção de equipamentos: OS, parada na agenda e planos de preventiva');
  const EQ_TC = '41000000-0000-4000-8000-000000000002', EQ_PET = '41000000-0000-4000-8000-000000000001', EQ_COLETA = '41000000-0000-4000-8000-000000000006';
  const D4 = weekday(13);
  const slotsTC4 = async () => (await avail('recepcao', { tipo: 'exame', procedimento_codigo: '41001095-TC', data_inicio: D4, data_fim: D4, limite: 50 })).body?.resultados?.[0]?.slots?.length ?? -1;
  const antesOs = await slotsTC4();
  const osTC = { equipamento_id: EQ_TC, tipo: 'corretiva', prioridade: 'alta', descricao: 'Tubo de raios X com falha', parada: { inicio: `${D4}T00:00`, previsao_fim: `${addD(D4, 1)}T00:00` } };
  check('farmácia não abre OS', (await call('farmacia', 'POST', '/api/v1/maintenance/orders', osTC)).status === 403);
  check('parada com retorno antes do início → 400', (await call('recepcao', 'POST', '/api/v1/maintenance/orders', { ...osTC, parada: { inicio: `${D4}T10:00`, previsao_fim: `${D4}T09:00` } })).status === 400);
  check('data inexistente → 400', (await call('recepcao', 'POST', '/api/v1/maintenance/orders', { ...osTC, parada: { inicio: '2027-02-30T10:00', previsao_fim: '2027-03-01T10:00' } })).status === 400);
  const os1 = await call('recepcao', 'POST', '/api/v1/maintenance/orders', osTC);
  check('OS com parada tira o tomógrafo da agenda no dia', os1.status === 201 && /^OS-\d{4}-\d{6}$/.test(os1.body.codigo) && os1.body.situacao === 'aberta'
        && antesOs > 0 && (await slotsTC4()) === 0, { antesOs, os: os1.body });
  const blOs = (await call('recepcao', 'GET', `/api/v1/blocks?de=${D4}&ate=${D4}`)).body?.bloqueios?.find((x: any) => x.motivo.startsWith(`Manutenção ${os1.body.codigo}`));
  check('bloqueio da OS aparece em Bloqueios, mas só sai pela OS', !!blOs && (await call('recepcao', 'POST', '/api/v1/blocks/remove', { ids: blOs.ids, motivo: 'teste' })).body?.erro?.codigo === 'BLOQUEIO_DE_OS');
  const pn1 = await call('farmacia', 'GET', '/api/v1/maintenance');
  const tcEq = pn1.body?.equipamentos?.find((e: any) => e.id === EQ_TC);
  const sitPlano = (b: any, eq: string) => b?.planos?.find((p: any) => p.equipamento.id === eq)?.situacao;
  check('painel: tomógrafo com parada programada; planos vencido, a vencer e em dia', pn1.status === 200 && tcEq?.situacao === 'parada_programada'
        && tcEq.proxima_parada?.os === os1.body.codigo && sitPlano(pn1.body, '41000000-0000-4000-8000-000000000007') === 'vencida'
        && sitPlano(pn1.body, EQ_PET) === 'a_vencer' && sitPlano(pn1.body, EQ_TC) === 'em_dia', { tcEq, planos: pn1.body?.planos });
  const prE = await call('recepcao', 'PATCH', `/api/v1/maintenance/orders/${os1.body.id}/extend`, { previsao_fim: `${addD(D4, -1)}T12:00`, motivo: 'peça atrasou' });
  check('prorrogar para antes do início → 422', prE.status === 422, prE.body);
  const pr1 = await call('recepcao', 'PATCH', `/api/v1/maintenance/orders/${os1.body.id}/extend`, { previsao_fim: `${addD(D4, 2)}T00:00`, motivo: 'Peça vem do fabricante' });
  check('prorrogar estende a parada', pr1.status === 200 && pr1.body.parada?.horas === 48, pr1.body);
  check('iniciar a OS', (await call('recepcao', 'PATCH', `/api/v1/maintenance/orders/${os1.body.id}/start`, { tecnico: 'Eng. Clínica' })).body?.situacao === 'em_andamento');
  check('iniciar de novo → 409', (await call('recepcao', 'PATCH', `/api/v1/maintenance/orders/${os1.body.id}/start`, {})).status === 409);
  const cn1 = await call('recepcao', 'PATCH', `/api/v1/maintenance/orders/${os1.body.id}/cancel`, { motivo: 'Defeito era no cabo, resolvido sem parar' });
  check('cancelar devolve os horários do tomógrafo', cn1.body?.situacao === 'cancelada' && (await slotsTC4()) === antesOs, cn1.body);
  check('cancelar de novo → 409', (await call('recepcao', 'PATCH', `/api/v1/maintenance/orders/${os1.body.id}/cancel`, { motivo: 'de novo' })).status === 409);

  // equipamento parado agora: concluir encurta o bloqueio até o momento da conclusão
  const os2 = await call('recepcao', 'POST', '/api/v1/maintenance/orders', { equipamento_id: EQ_COLETA, tipo: 'corretiva', prioridade: 'critica',
    descricao: 'Centrífuga sem rotação', parada: { inicio: `${today()}T00:00`, previsao_fim: `${addD(today(), 3)}T00:00` } });
  const pn2 = await call('recepcao', 'GET', '/api/v1/maintenance');
  check('painel: box de coleta parado agora, OS crítica no topo', os2.status === 201 && pn2.body?.equipamentos?.find((e: any) => e.id === EQ_COLETA)?.situacao === 'parado'
        && pn2.body.ordens[0]?.id === os2.body.id, pn2.body?.ordens?.[0]);
  const fi2 = await call('recepcao', 'PATCH', `/api/v1/maintenance/orders/${os2.body.id}/finish`, { solucao: 'Troca da correia', custo: 350.5 });
  check('concluir encurta a parada até agora e guarda solução e custo', fi2.body?.situacao === 'concluida' && fi2.body.custo === 350.5
        && fi2.body.parada.horas < 72 && fi2.body.concluida_em, fi2.body);
  check('box de coleta volta a operar', (await call('recepcao', 'GET', '/api/v1/maintenance')).body?.equipamentos?.find((e: any) => e.id === EQ_COLETA)?.situacao === 'operando');

  // planos de preventiva
  const planoPet = pn1.body.planos.find((p: any) => p.equipamento.id === EQ_PET);
  check('OS de plano com outro equipamento → 422', (await call('recepcao', 'POST', '/api/v1/maintenance/orders', { equipamento_id: EQ_TC, tipo: 'preventiva', descricao: 'Preventiva', plano_id: planoPet.id })).body?.erro?.codigo === 'PLANO_DE_OUTRO_EQUIPAMENTO');
  const os3 = await call('recepcao', 'POST', '/api/v1/maintenance/orders', { equipamento_id: EQ_PET, tipo: 'preventiva', descricao: 'Preventiva trimestral', plano_id: planoPet.id, empresa: 'Fabricante' });
  check('segunda OS do mesmo plano → 409', os3.status === 201 && (await call('recepcao', 'POST', '/api/v1/maintenance/orders', { equipamento_id: EQ_PET, tipo: 'preventiva', descricao: 'De novo', plano_id: planoPet.id })).body?.erro?.codigo === 'OS_DO_PLANO_ABERTA');
  await call('recepcao', 'PATCH', `/api/v1/maintenance/orders/${os3.body.id}/finish`, { solucao: 'Checklist do fabricante ok' });
  const pPet = (await call('recepcao', 'GET', '/api/v1/maintenance')).body?.planos?.find((p: any) => p.id === planoPet.id);
  check('concluir a OS do plano renova a preventiva', pPet?.ultima_execucao === today() && pPet.situacao === 'em_dia' && pPet.dias_para_vencer === 90, pPet);
  check('recepção não cria plano', (await call('recepcao', 'POST', '/api/v1/maintenance/plans', { equipamento_id: EQ_COLETA, nome: 'Calibração', intervalo_dias: 365 })).status === 403);
  const pl = await call('admin', 'POST', '/api/v1/maintenance/plans', { equipamento_id: EQ_COLETA, nome: 'Calibração anual', tipo: 'calibracao', intervalo_dias: 365 });
  check('admin cria plano (sem registro anterior)', pl.status === 201 && pl.body.situacao === 'sem_registro', pl.body);
  check('admin desativa plano', (await call('admin', 'PATCH', `/api/v1/maintenance/plans/${pl.body.id}`, { ativo: false })).body?.situacao === 'inativo');
  const audOs = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${os1.body.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria da OS (abertura, prorrogação, início, cancelamento)', audOs.join() === 'abertura,prorrogacao,inicio,cancelamento', audOs);

  section('11g. Gestão de laudos: fila, prazo, achado crítico e entrega');
  check('prazo em dias úteis pula o fim de semana (sex + 2 = ter)', somaDiasUteis('2026-12-11', 2) === '2026-12-15' && somaDiasUteis('2026-12-14', 1) === '2026-12-15');
  const D5 = weekday(15);
  const tcL = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41001095-TC', data_inicio: D5, data_fim: D5, limite: 5 })).body.resultados[0];
  const ex: any[] = [];
  for (let i = 0; i < 2; i++) ex.push((await call('bot', 'POST', '/api/v1/appointments', { slot_token: tcL.slots[i].slot_token, paciente: newPatient(910 + i) }, { 'idempotency-key': `laudo-${i}` })).body);
  check('exame ainda não realizado → 422', (await call('recepcao', 'POST', `/api/v1/reports/${ex[0].id}/start`, {})).body?.erro?.codigo === 'EXAME_NAO_REALIZADO');
  for (const e of ex) {
    await call('recepcao', 'PATCH', `/api/v1/appointments/${e.id}/status`, { status: 'em_atendimento' });
    await call('recepcao', 'PATCH', `/api/v1/appointments/${e.id}/status`, { status: 'realizado' });
  }
  const fila = await call('farmacia', 'GET', '/api/v1/reports');
  const l0 = fila.body?.laudos?.find((l: any) => l.agendamento_id === ex[0].id);
  check('exame realizado entra pendente, com prazo de 2 dias úteis (tomografia)', fila.status === 200 && l0?.situacao === 'pendente'
        && l0.prazo === somaDiasUteis(D5, 2) && l0.exame.modalidade === 'tomografia' && fila.body.resumo.pendentes >= 2, l0);
  check('frações de radioterapia não entram na fila', !(await call('recepcao', 'GET', '/api/v1/reports?situacao=todos&de=2026-01-01&ate=2030-12-31')).body?.laudos?.some((l: any) => l.exame.modalidade === 'radioterapia'));
  check('farmácia não inicia laudo', (await call('farmacia', 'POST', `/api/v1/reports/${ex[0].id}/start`, {})).status === 403);
  const st = await call('recepcao', 'POST', `/api/v1/reports/${ex[0].id}/start`, { profissional_id: '30000000-0000-4000-8000-000000000002' });
  check('laudo iniciado com o médico laudador', st.body?.situacao === 'em_laudo' && st.body.laudador?.nome === 'Dr. Bruno Lima', st.body);
  check('iniciar de novo → 409', (await call('recepcao', 'POST', `/api/v1/reports/${ex[0].id}/start`, {})).body?.erro?.codigo === 'LAUDO_JA_INICIADO');
  check('laudador que não é médico → 404', (await call('recepcao', 'POST', `/api/v1/reports/${ex[1].id}/start`, { profissional_id: '30000000-0000-4000-8000-000000000006' })).status === 404);
  check('achado crítico sem dizer a quem foi comunicado → 400', (await call('recepcao', 'POST', `/api/v1/reports/${ex[1].id}/release`, { achado_critico: true })).status === 400);
  const lb0 = await call('recepcao', 'POST', `/api/v1/reports/${ex[0].id}/release`, {});
  check('laudo liberado', lb0.body?.situacao === 'liberado' && !!lb0.body.liberado_em && lb0.body.achado_critico === null, lb0.body);
  const lb1 = await call('recepcao', 'POST', `/api/v1/reports/${ex[1].id}/release`, { achado_critico: true, comunicado_a: 'Dra. Ana Souza (oncologista), por telefone' });
  check('achado crítico liberado direto da fila, com a comunicação registrada', lb1.body?.situacao === 'liberado' && lb1.body.achado_critico?.comunicado_a?.startsWith('Dra. Ana'), lb1.body);
  const obL = await pool.connect();
  await obL.query('BEGIN'); await obL.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  const rr = (await obL.query(`SELECT payload->>'agendamento_id' AS id, payload->>'mensagem_whatsapp' AS msg FROM webhook_outbox WHERE event_type = 'report.ready'`)).rows;
  await obL.query('ROLLBACK'); obL.release();
  check('report.ready só do laudo sem achado crítico, com a mensagem para o WhatsApp', rr.length === 1 && rr[0].id === ex[0].id && /Laudo pronto/.test(rr[0].msg), rr);
  check('retirada sem dizer quem retirou → 400', (await call('recepcao', 'POST', `/api/v1/reports/${ex[0].id}/deliver`, { canal: 'retirada' })).status === 400);
  check('iniciar laudo já liberado → 409', (await call('recepcao', 'POST', `/api/v1/reports/${ex[1].id}/start`, {})).status === 409);
  const en = await call('recepcao', 'POST', `/api/v1/reports/${ex[0].id}/deliver`, { canal: 'retirada', retirado_por: 'Paciente Teste 910 (RG)' });
  check('laudo entregue', en.body?.situacao === 'entregue' && en.body.entrega?.canal === 'retirada', en.body);
  check('entregar de novo → 409', (await call('recepcao', 'POST', `/api/v1/reports/${ex[0].id}/deliver`, { canal: 'whatsapp' })).body?.erro?.codigo === 'LAUDO_JA_ENTREGUE');
  const ent = await call('recepcao', 'GET', `/api/v1/reports?situacao=entregues&de=${D5}&ate=${D5}`);
  check('lista de entregues do dia', ent.body?.laudos?.length === 1 && ent.body.laudos[0].agendamento_id === ex[0].id && ent.body.resumo === undefined, ent.body);
  const audL = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${ex[0].id}`)).body?.eventos ?? []).filter((e: any) => e.entidade === 'exam_report').map((e: any) => e.acao).reverse();
  check('auditoria do laudo (início, liberação, entrega)', audL.join() === 'inicio_laudo,liberacao,entrega', audL);

  section('11h. Glosas e recursos (faturamento)');
  const protQT = ci.body.protocolo as string;                 // infusão da seção 10: convênio, faturada
  const hojeG = today(), menos = (n: number) => addD(hojeG, -n);
  const gBase = { atendimento: protQT, categoria: 'administrativa', codigo_tiss: '1702', motivo: 'Cobrança de taxa não prevista em contrato', valor: 100 };
  check('recepção não vê glosas', (await call('recepcao', 'GET', '/api/v1/denials')).status === 403);
  check('protocolo inexistente → 404', (await call('faturamento', 'POST', '/api/v1/denials', { ...gBase, atendimento: 'ONC-1999-000001' })).body?.erro?.codigo === 'ATENDIMENTO_NAO_ENCONTRADO');
  check('atendimento particular não tem glosa → 422', (await call('faturamento', 'POST', '/api/v1/denials', { ...gBase, atendimento: ex[0].protocolo })).body?.erro?.codigo === 'SEM_CONVENIO');
  check('glosa acima do valor faturado → 422', (await call('faturamento', 'POST', '/api/v1/denials', { ...gBase, valor: 9_999_999 })).body?.erro?.codigo === 'VALOR_ACIMA_DO_FATURADO');
  check('código TISS com 3 dígitos → 400', (await call('faturamento', 'POST', '/api/v1/denials', { ...gBase, codigo_tiss: '170' })).status === 400);
  const g1 = await call('faturamento', 'POST', '/api/v1/denials', gBase);
  check('glosa registrada com prazo de recurso de 30 dias', g1.status === 201 && g1.body.situacao === 'aberta' && g1.body.prazo_recurso === addD(hojeG, 30)
        && g1.body.atendimento.protocolo === protQT && g1.body.atendimento.valor_faturado > 180, g1.body);
  const g2 = await call('faturamento', 'POST', '/api/v1/denials', { ...gBase, categoria: 'linear', codigo_tiss: undefined, motivo: 'Glosa linear de 10%', valor: 50, data_demonstrativo: menos(40) });
  check('demonstrativo antigo: prazo vencido aparece como alerta', g2.body?.alertas?.[0]?.startsWith('Prazo de recurso vencido'), g2.body);
  check('recurso fora do prazo → 422', (await call('faturamento', 'POST', `/api/v1/denials/${g2.body.id}/appeal`, { justificativa: 'Contrato prevê o valor integral' })).body?.erro?.codigo === 'PRAZO_RECURSO_VENCIDO');
  check('aceitar a glosa vencida', (await call('faturamento', 'POST', `/api/v1/denials/${g2.body.id}/accept`, { motivo: 'Prazo perdido' })).body?.situacao === 'aceita');
  check('recurso sem justificativa → 400', (await call('faturamento', 'POST', `/api/v1/denials/${g1.body.id}/appeal`, { justificativa: 'curta' })).status === 400);
  const rc = await call('faturamento', 'POST', `/api/v1/denials/${g1.body.id}/appeal`, { justificativa: 'Taxa prevista no anexo II do contrato (cláusula 4.2)', protocolo_operadora: 'REC-2026-55' });
  check('recurso enviado', rc.body?.situacao === 'recorrida' && rc.body.recurso?.protocolo_operadora === 'REC-2026-55', rc.body);
  check('recorrer de novo → 409', (await call('faturamento', 'POST', `/api/v1/denials/${g1.body.id}/appeal`, { justificativa: 'De novo, mesmo texto longo' })).status === 409);
  check('decisão parcial sem valor → 400', (await call('faturamento', 'POST', `/api/v1/denials/${g1.body.id}/decision`, { resultado: 'parcial' })).status === 400);
  check('parcial com o valor inteiro → 422', (await call('faturamento', 'POST', `/api/v1/denials/${g1.body.id}/decision`, { resultado: 'parcial', valor_recuperado: 100 })).body?.erro?.codigo === 'VALOR_RECUPERADO_INVALIDO');
  check('operadora reverte parte (R$ 60)', (await call('faturamento', 'POST', `/api/v1/denials/${g1.body.id}/decision`, { resultado: 'parcial', valor_recuperado: 60 })).body?.valor_recuperado === 60);
  const g3 = await call('faturamento', 'POST', '/api/v1/denials', { ...gBase, categoria: 'tecnica', codigo_tiss: '3052', motivo: 'Procedimento sem justificativa clínica', valor: 30 });
  await call('faturamento', 'POST', `/api/v1/denials/${g3.body.id}/appeal`, { justificativa: 'Segue relatório médico com a indicação' });
  check('operadora reverte toda a glosa técnica', (await call('faturamento', 'POST', `/api/v1/denials/${g3.body.id}/decision`, { resultado: 'revertida' })).body?.valor_recuperado === 30);
  check('decidir glosa já decidida → 409', (await call('faturamento', 'POST', `/api/v1/denials/${g3.body.id}/decision`, { resultado: 'mantida' })).status === 409);
  const pg = await call('faturamento', 'GET', `/api/v1/denials?situacao=todas&de=${menos(60)}&ate=${hojeG}`);
  const rsG = pg.body?.resumo;
  check('painel: glosado 180, recuperado 90, perdido 90, recuperação de 69,2% nos recursos', rsG?.glosado === 180 && rsG.recuperado === 90 && rsG.perdido === 90
        && rsG.em_disputa === 0 && rsG.taxa_recuperacao_recursos === 69.2 && pg.body.por_convenio.length === 1
        && pg.body.por_categoria.find((c: any) => c.categoria === 'linear')?.perdido === 50, rsG);
  check('nenhuma glosa aberta sobrou', (await call('faturamento', 'GET', '/api/v1/denials')).body?.glosas?.length === 0);
  const audG = ((await call('faturamento', 'GET', `/api/v1/audit?entidade_id=${g1.body.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria da glosa (registro, recurso, decisão)', audG.join() === 'registro,recurso,decisao_recurso', audG);

  section('11i. Compras: sugestão, pedido, aprovação, envio e recebimento no estoque');
  const SF = '80000000-0000-4000-8000-000000000030', GADO = '80000000-0000-4000-8000-000000000003', FORN = '44000000-0000-4000-8000-000000000001';
  const saldoItem = async (id: string) => Number((await call('farmacia', 'GET', '/api/v1/inventory')).body?.itens?.find((i: any) => i.id === id)?.saldo);
  check('recepção não acessa compras', (await call('recepcao', 'GET', '/api/v1/purchase-orders')).status === 403);
  check('fornecedor com CNPJ inválido → 400', (await call('farmacia', 'POST', '/api/v1/suppliers', { nome: 'X', cnpj: '11.222.333/0001-80' })).status === 400);
  check('CNPJ já cadastrado → 409', (await call('farmacia', 'POST', '/api/v1/suppliers', { nome: 'Outra', cnpj: '11.222.333/0001-81' })).body?.erro?.codigo === 'CNPJ_DUPLICADO');
  const f2 = await call('farmacia', 'POST', '/api/v1/suppliers', { nome: 'Oncofarma Demo', cnpj: '44.555.666/0001-81', email: 'vendas@oncofarma.example' });
  check('fornecedor cadastrado (CNPJ só com dígitos)', f2.status === 201 && f2.body.cnpj === '44555666000181', f2.body);
  const sug = await call('farmacia', 'GET', '/api/v1/purchase-orders/suggestion');
  const sSF = sug.body?.itens?.find((i: any) => i.item_id === SF);
  check('sugestão: soro abaixo do mínimo, repor até 2× o mínimo (32)', sSF?.disponivel === 8 && sSF.minimo === 20 && sSF.sugerido === 32, sSF);
  check('item repetido no pedido → 400', (await call('farmacia', 'POST', '/api/v1/purchase-orders', { itens: [{ item_id: SF, quantidade: 1 }, { item_id: SF, quantidade: 2 }] })).status === 400);
  const pcA = await call('farmacia', 'POST', '/api/v1/purchase-orders', { itens: [{ item_id: SF, quantidade: 32 }], urgente: true });
  check('pedido solicitado sem preço (total em aberto)', pcA.status === 201 && /^PC-\d{4}-\d{6}$/.test(pcA.body.codigo) && pcA.body.situacao === 'solicitado' && pcA.body.total === null, pcA.body);
  check('sugestão desconta o que já foi pedido', (await call('farmacia', 'GET', '/api/v1/purchase-orders/suggestion')).body?.itens?.find((i: any) => i.item_id === SF)?.sugerido === 0);
  check('farmácia não aprova → 403', (await call('farmacia', 'POST', `/api/v1/purchase-orders/${pcA.body.id}/approve`, {})).status === 403);
  check('aprovar sem fornecedor → 422', (await call('admin', 'POST', `/api/v1/purchase-orders/${pcA.body.id}/approve`, {})).body?.erro?.codigo === 'SEM_FORNECEDOR');
  check('aprovar sem preço → 422', (await call('admin', 'POST', `/api/v1/purchase-orders/${pcA.body.id}/approve`, { fornecedor_id: FORN })).body?.erro?.codigo === 'ITEM_SEM_PRECO');
  const apv = await call('admin', 'POST', `/api/v1/purchase-orders/${pcA.body.id}/approve`, { fornecedor_id: FORN, precos: [{ item_id: SF, preco_unitario: 2.35 }] });
  check('admin aprova com fornecedor e preço (total R$ 75,20)', apv.body?.situacao === 'aprovado' && apv.body.total === 75.2 && apv.body.fornecedor?.id === FORN, apv.body);
  check('receber antes de enviar → 409', (await call('farmacia', 'POST', `/api/v1/purchase-orders/${pcA.body.id}/receive`, { nota_fiscal: '1', itens: [{ item_id: SF, quantidade: 1 }] })).body?.erro?.codigo === 'PEDIDO_NAO_ENVIADO');
  check('pedido enviado ao fornecedor', (await call('farmacia', 'POST', `/api/v1/purchase-orders/${pcA.body.id}/send`, { previsao_entrega: addD(today(), 3) })).body?.situacao === 'enviado');
  const rc1 = await call('farmacia', 'POST', `/api/v1/purchase-orders/${pcA.body.id}/receive`, { nota_fiscal: '000123', itens: [{ item_id: SF, quantidade: 20, lote: 'SF-2612', validade: '2028-06-30' }] });
  check('recebimento parcial dá entrada no estoque (8 + 20)', rc1.body?.situacao === 'recebido_parcial' && rc1.body.itens[0].recebido === 20 && (await saldoItem(SF)) === 28, rc1.body);
  check('receber mais do que falta → 422', (await call('farmacia', 'POST', `/api/v1/purchase-orders/${pcA.body.id}/receive`, { nota_fiscal: '000124', itens: [{ item_id: SF, quantidade: 20 }] })).body?.erro?.codigo === 'QUANTIDADE_ACIMA_DO_PEDIDO');
  const rc2 = await call('farmacia', 'POST', `/api/v1/purchase-orders/${pcA.body.id}/receive`, { nota_fiscal: '000124', itens: [{ item_id: SF, quantidade: 12 }] });
  check('recebimento completo fecha o pedido (estoque 40)', rc2.body?.situacao === 'recebido' && !!rc2.body.encerrado_em && (await saldoItem(SF)) === 40, rc2.body);
  check('soro sai da sugestão de compra', !(await call('farmacia', 'GET', '/api/v1/purchase-orders/suggestion')).body?.itens?.some((i: any) => i.item_id === SF));
  const pcB = await call('farmacia', 'POST', '/api/v1/purchase-orders', { itens: [{ item_id: GADO, quantidade: 10, preco_unitario: 180 }], fornecedor_id: f2.body.id });
  await call('admin', 'POST', `/api/v1/purchase-orders/${pcB.body.id}/approve`, {});
  check('farmácia não cancela pedido já aprovado → 403', (await call('farmacia', 'POST', `/api/v1/purchase-orders/${pcB.body.id}/cancel`, { motivo: 'Mudou o fornecedor' })).body?.erro?.codigo === 'SEM_PERMISSAO');
  check('admin cancela', (await call('admin', 'POST', `/api/v1/purchase-orders/${pcB.body.id}/cancel`, { motivo: 'Fornecedor sem estoque' })).body?.situacao === 'cancelado');
  check('cancelar de novo → 409', (await call('admin', 'POST', `/api/v1/purchase-orders/${pcB.body.id}/cancel`, { motivo: 'de novo' })).status === 409);
  const audPc = ((await call('farmacia', 'GET', `/api/v1/audit?entidade_id=${pcA.body.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria do pedido (solicitação, aprovação, envio, 2 recebimentos)', audPc.join() === 'solicitacao,aprovacao,envio,recebimento,recebimento', audPc);

  section('11j. Contas a pagar: título do pedido recebido, parcelas, pagamento e cancelamento');
  check('recepção e farmácia não acessam contas a pagar', (await call('recepcao', 'GET', '/api/v1/payables')).status === 403
        && (await call('farmacia', 'GET', '/api/v1/payables')).status === 403);
  const cp0 = await call('faturamento', 'GET', '/api/v1/payables');
  const pend = cp0.body?.pedidos_sem_titulo ?? [];
  check('pedido recebido aparece sem título (R$ 75,20); cancelado sem recebimento não', pend.some((p: any) => p.id === pcA.body.id && p.valor_recebido === 75.2)
        && !pend.some((p: any) => p.id === pcB.body.id), pend);
  const luz = await call('faturamento', 'POST', '/api/v1/payables', { descricao: 'Energia elétrica', categoria: 'utilidades', valor: 1000.01, vencimento: '2030-01-31', parcelas: 3, documento: 'Fatura 01/27' });
  const lt = luz.body?.titulos ?? [];
  check('avulso em 3 parcelas: centavo na 1ª e vencimento no fim do mês', luz.status === 201 && lt.map((t: any) => t.valor).join() === '333.35,333.33,333.33'
        && lt.map((t: any) => t.vencimento).join() === '2030-01-31,2030-02-28,2030-03-31' && lt[2].parcela === 3 && lt[2].parcelas === 3, lt);
  check('parcelas demais para o valor → 422', (await call('faturamento', 'POST', '/api/v1/payables', { descricao: 'Tarifa', categoria: 'outros', valor: 0.1, vencimento: '2027-01-10', parcelas: 12 })).body?.erro?.codigo === 'PARCELA_ZERADA');
  check('pedido cancelado sem recebimento → 422', (await call('faturamento', 'POST', `/api/v1/payables/from-order/${pcB.body.id}`, { primeiro_vencimento: addD(today(), 30) })).body?.erro?.codigo === 'PEDIDO_SEM_RECEBIMENTO');
  const doPc = await call('faturamento', 'POST', `/api/v1/payables/from-order/${pcA.body.id}`, { parcelas: 2, primeiro_vencimento: addD(today(), 3), documento: 'NF 000123/000124' });
  const dt = doPc.body?.titulos ?? [];
  check('título do pedido: 2 × R$ 37,60, materiais, fornecedor e pedido vinculados', doPc.status === 201 && dt.length === 2 && dt.every((t: any) => t.valor === 37.6)
        && dt[0].categoria === 'materiais' && dt[0].fornecedor?.id === FORN && dt[0].pedido?.codigo === pcA.body.codigo && dt[0].dias_para_vencer === 3, dt);
  check('lançar o mesmo pedido de novo → 409', (await call('faturamento', 'POST', `/api/v1/payables/from-order/${pcA.body.id}`, { primeiro_vencimento: addD(today(), 3) })).body?.erro?.codigo === 'PEDIDO_JA_LANCADO');
  const atr = await call('faturamento', 'POST', '/api/v1/payables', { descricao: 'Manutenção do ar-condicionado', categoria: 'servicos', valor: 450, vencimento: addD(today(), -5) });
  const cp1 = (await call('faturamento', 'GET', '/api/v1/payables')).body;
  check('resumo: em aberto, vencido e a vencer em 7 dias', cp1?.resumo?.em_aberto === 1525.21 && cp1.resumo.vencido === 450 && cp1.resumo.titulos_vencidos === 1
        && cp1.resumo.vence_em_7_dias === 37.6 && !cp1.pedidos_sem_titulo.some((p: any) => p.id === pcA.body.id), cp1?.resumo);
  const venc = (await call('faturamento', 'GET', '/api/v1/payables?situacao=vencidos')).body?.titulos ?? [];
  check('filtro de vencidos', venc.length === 1 && venc[0].id === atr.body.titulos[0].id && venc[0].vencido === true && venc[0].dias_para_vencer === -5, venc);
  check('pagamento com data futura → 422', (await call('faturamento', 'POST', `/api/v1/payables/${dt[0].id}/pay`, { data_pagamento: addD(today(), 1), forma: 'pix' })).body?.erro?.codigo === 'DATA_FUTURA');
  const pgA = await call('faturamento', 'POST', `/api/v1/payables/${atr.body.titulos[0].id}/pay`, { data_pagamento: today(), valor_pago: 459.9, forma: 'boleto', comprovante: 'AUT-55821' });
  check('pagamento com juros registra valor pago e forma', pgA.body?.situacao === 'pago' && pgA.body.pagamento?.valor === 459.9 && pgA.body.pagamento.forma === 'boleto' && pgA.body.vencido === false, pgA.body);
  check('pagar de novo → 409', (await call('faturamento', 'POST', `/api/v1/payables/${atr.body.titulos[0].id}/pay`, { data_pagamento: today(), forma: 'pix' })).body?.erro?.codigo === 'TITULO_NAO_ABERTO');
  const pgB = await call('faturamento', 'POST', `/api/v1/payables/${dt[0].id}/pay`, { data_pagamento: today(), forma: 'pix' });
  check('valor pago padrão = valor do título', pgB.body?.pagamento?.valor === 37.6, pgB.body);
  check('faturamento não cancela título → 403', (await call('faturamento', 'POST', `/api/v1/payables/${lt[2].id}/cancel`, { motivo: 'Fatura contestada' })).status === 403);
  check('admin cancela título em aberto', (await call('admin', 'POST', `/api/v1/payables/${lt[2].id}/cancel`, { motivo: 'Fatura contestada' })).body?.situacao === 'cancelado');
  check('não cancela título pago → 409', (await call('admin', 'POST', `/api/v1/payables/${dt[0].id}/cancel`, { motivo: 'engano' })).body?.erro?.codigo === 'TITULO_NAO_ABERTO');
  const cp2 = (await call('faturamento', 'GET', '/api/v1/payables?situacao=pagos')).body;
  check('pagos no mês somam o valor efetivamente pago (459,90 + 37,60)', cp2?.resumo?.pago_no_mes === 497.5 && cp2.titulos.length === 2 && cp2.resumo.em_aberto === 704.28, cp2?.resumo);
  const audT = ((await call('faturamento', 'GET', `/api/v1/audit?entidade_id=${dt[0].id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria do título (lançamento do pedido, pagamento)', audT.join() === 'lancamento_pedido,pagamento', audT);

  section('11k. SUS BPA: produção ambulatorial, pendências de cadastro e fechamento da competência');
  const SUS = '50000000-0000-4000-8000-000000000004', BRUNO = '30000000-0000-4000-8000-000000000002', DRA_ANA = '30000000-0000-4000-8000-000000000001';
  const COMP = today().slice(0, 7);
  check('recepção não acessa o BPA', (await call('recepcao', 'GET', `/api/v1/bpa?competencia=${COMP}`)).status === 403);
  const setup = (await call('faturamento', 'GET', '/api/v1/bpa/setup')).body;
  check('cadastro SUS: consulta com SIGTAP e BPA-I; médica com CBO', setup?.procedimentos?.find((p: any) => p.codigo === '10101012-ONC1')?.sigtap_formatado === '03.01.01.007-2'
        && setup.procedimentos.find((p: any) => p.codigo === '10101012-ONC1').instrumento === 'bpa_i' && setup.profissionais.find((p: any) => p.id === DRA_ANA)?.cbo === '225121', setup?.procedimentos?.[0]);
  check('SIGTAP sem instrumento → 400', (await call('faturamento', 'PATCH', '/api/v1/bpa/setup/procedures/70000000-0000-4000-8000-000000000012', { sigtap: '0207030014', instrumento: null })).status === 400);
  check('paciente com CNS inválido → 400', (await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(1901), convenio_id: SUS, cns: '123456789012345' })).status === 400);
  const pSus = await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(1901), cpf: '31415926590', nome: 'Rosa SUS Teste', data_nascimento: '1960-05-10', convenio_id: SUS });
  check('paciente SUS cadastrado sem CNS', pSus.status === 201 && pSus.body.convenio === 'SUS' && pSus.body.cns === null, pSus.body);
  const DS = weekday(7);
  const bk = (proc: string, hora: string, sala: string, prof?: string) => call('recepcao', 'POST', '/api/v1/appointments',
    { procedimento_id: proc, inicio: `${DS}T${hora}:00-03:00`, sala_id: sala, profissional_id: prof, paciente: { cpf: pSus.body.cpf }, convenio_id: SUS });
  const susAg = [await bk('10101012-ONC1', '14:00', '40000000-0000-4000-8000-000000000001', DRA_ANA), await bk('10101012-HEM1', '15:00', '40000000-0000-4000-8000-000000000002', BRUNO),
                 await bk('40304361-LAB', '16:00', '40000000-0000-4000-8000-000000000015'), await bk('40304361-LAB', '16:30', '40000000-0000-4000-8000-000000000015')];
  check('4 atendimentos SUS agendados (consultas e coletas)', susAg.every((a) => a.status === 201), susAg.map((a) => a.body?.erro ?? a.body?.financeiro));
  // simula atendimentos feitos no início do mês corrente (não se agenda no passado): realiza e traz as datas para o dia 1º
  const paraOInicioDoMes = async (ids: string[]) => {
    for (const id of ids) await call('recepcao', 'PATCH', `/api/v1/appointments/${id}/status`, { status: 'realizado' });
    const dias = Math.round((Date.parse(DS) - Date.parse(`${COMP}-01`)) / 864e5);
    const cl = await pool.connect();
    await cl.query('BEGIN'); await cl.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
    await cl.query(`UPDATE appointments SET start_at = start_at - $2 * interval '1 day', end_at = end_at - $2 * interval '1 day' WHERE id = ANY($1)`, [ids, dias]);
    await cl.query('COMMIT'); cl.release();
  };
  await paraOInicioDoMes(susAg.map((a) => a.body.id));
  const bpa1 = (await call('faturamento', 'GET', `/api/v1/bpa?competencia=${COMP}`)).body;
  const cods = (bpa1?.pendencias ?? []).map((p: any) => p.codigo).sort().join();
  check('pendências: CNS da paciente (2 consultas), CBO e CNS do médico sem cadastro', cods === 'SEM_CBO,SEM_CNS_PACIENTE,SEM_CNS_PACIENTE,SEM_CNS_PROFISSIONAL', bpa1?.pendencias);
  check('BPA-C: 2 coletas consolidadas no CBO padrão do procedimento', bpa1?.consolidado?.length === 1 && bpa1.consolidado[0].quantidade === 2
        && bpa1.consolidado[0].cbo === '221205' && bpa1.consolidado[0].sigtap === '0202020380' && bpa1.individualizado.length === 0 && bpa1.situacao === 'aberta', bpa1);
  check('fechar com pendências → 422', (await call('faturamento', 'POST', '/api/v1/bpa/close', { competencia: COMP })).body?.erro?.codigo === 'BPA_COM_PENDENCIAS');
  check('fechar competência futura → 422', (await call('faturamento', 'POST', '/api/v1/bpa/close', { competencia: '2999-01' })).body?.erro?.codigo === 'COMPETENCIA_FUTURA');
  const prev = await fetch(`${BASE}/api/v1/bpa/export?competencia=${COMP}&tipo=consolidado`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
  const prevTxt = await prev.text();
  check('CSV do BPA-C sai como prévia enquanto a competência está aberta', /-previa\.csv/.test(prev.headers.get('content-disposition') ?? '') && prevTxt.includes('02.02.02.038-0;'), prevTxt);
  check('recepção grava o CNS no cadastro do paciente', (await call('recepcao', 'PATCH', `/api/v1/patients/${pSus.body.id}`, { cns: '700000000000013' })).body?.cns === '700000000000013');
  check('faturamento completa o CNS pela aba BPA (CNS inválido → 400)', (await call('faturamento', 'PATCH', `/api/v1/bpa/setup/patients/${pSus.body.id}`, { cns: '700000000000014' })).status === 400
        && (await call('faturamento', 'PATCH', `/api/v1/bpa/setup/patients/${pSus.body.id}`, { cns: '700 0000 0000 0013' })).body?.cns === '700000000000013');
  const prof = await call('faturamento', 'PATCH', `/api/v1/bpa/setup/professionals/${BRUNO}`, { cbo: '225185', cns: '7000 0000 0000 021' });
  check('faturamento completa CBO e CNS do médico', prof.body?.cbo === '225185' && prof.body.cns === '700000000000021', prof.body);
  const bpa2 = (await call('faturamento', 'GET', `/api/v1/bpa?competencia=${COMP}`)).body;
  check('sem pendências: 2 linhas de BPA-I e total 4', bpa2?.pendencias?.length === 0 && bpa2.individualizado.length === 2 && bpa2.resumo.total === 4
        && bpa2.individualizado.every((i: any) => i.cns_paciente === '700000000000013'), bpa2?.resumo);
  const fch = await call('faturamento', 'POST', '/api/v1/bpa/close', { competencia: COMP });
  check('competência fechada com o total apresentado', fch.body?.situacao === 'fechada' && fch.body.fechamento?.quantidade === 4, fch.body);
  check('fechar de novo → 409', (await call('faturamento', 'POST', '/api/v1/bpa/close', { competencia: COMP })).body?.erro?.codigo === 'BPA_JA_FECHADO');
  const tarde = await bk('40304361-LAB', '17:00', '40000000-0000-4000-8000-000000000015');
  await paraOInicioDoMes([tarde.body.id]);
  const bpa3 = (await call('faturamento', 'GET', `/api/v1/bpa?competencia=${COMP}`)).body;
  check('atendimento lançado depois do fechamento aparece como divergência (retrato mantido)', bpa3?.situacao === 'fechada' && bpa3.consolidado[0].quantidade === 2
        && bpa3.divergencias?.novos?.join() === tarde.body.protocolo, bpa3?.divergencias);
  const fin = await fetch(`${BASE}/api/v1/bpa/export?competencia=${COMP}&tipo=individualizado`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
  const finTxt = await fin.text();
  check('CSV do BPA-I da competência fechada (CNS formatado)', !/previa/.test(fin.headers.get('content-disposition') ?? '') && finTxt.split('\r\n').length === 4
        && finTxt.includes('700 0000 0000 0013'), finTxt);
  check('faturamento não reabre → 403', (await call('faturamento', 'POST', '/api/v1/bpa/reopen', { competencia: COMP, motivo: 'Coleta esquecida' })).status === 403);
  const reab = await call('admin', 'POST', '/api/v1/bpa/reopen', { competencia: COMP, motivo: 'Coleta esquecida' });
  check('admin reabre: produção volta a ser a atual (3 coletas)', reab.body?.situacao === 'reaberta' && reab.body.consolidado[0].quantidade === 3 && reab.body.fechamento?.reaberta?.motivo === 'Coleta esquecida', reab.body);
  check('fecha de novo com o total corrigido', (await call('faturamento', 'POST', '/api/v1/bpa/close', { competencia: COMP })).body?.fechamento?.quantidade === 5);
  const audB = ((await call('faturamento', 'GET', `/api/v1/audit?entidade_id=${BRUNO}`)).body?.eventos ?? []).map((e: any) => e.acao);
  check('cadastro SUS do profissional auditado', audB.includes('cadastro_sus'), audB);

  section('11l. Retorno de convênio: demonstrativo de pagamento, diferença como glosa, saldo a receber e estorno');
  const BRAD = '50000000-0000-4000-8000-000000000003';
  const pBrad = await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(1902), cpf: '27182818205', nome: 'Caio Bradesco Teste', convenio_id: BRAD });
  const DB8 = weekday(8);
  const cons: any[] = [];
  for (const h of ['09:00', '10:00']) {
    const a = await call('recepcao', 'POST', '/api/v1/appointments', { procedimento_id: '10101012-ONC1', inicio: `${DB8}T${h}:00-03:00`,
      sala_id: '40000000-0000-4000-8000-000000000001', profissional_id: DRA_ANA, paciente: { cpf: pBrad.body?.cpf }, convenio_id: BRAD });
    await call('recepcao', 'PATCH', `/api/v1/appointments/${a.body?.id}/status`, { status: 'realizado' });
    cons.push(a.body);
  }
  check('recepção não vê o retorno de convênio', (await call('recepcao', 'GET', '/api/v1/receivables')).status === 403);
  const rcv0 = (await call('faturamento', 'GET', `/api/v1/receivables?convenio_id=${BRAD}`)).body;
  const doCaio = (r: any) => (r?.atendimentos ?? []).filter((x: any) => cons.some((c) => c?.protocolo === x.protocolo));
  check('2 consultas faturadas a receber (R$ 487,50 cada), na faixa de até 30 dias', doCaio(rcv0).length === 2 && doCaio(rcv0).every((x: any) => x.saldo === 487.5 && x.dias === 0)
        && rcv0.resumo.por_idade.ate_30 === 975 && rcv0.resumo.a_receber === 975, rcv0?.resumo);
  const dem = (numero: string, itens: any[], extra = {}) => call('faturamento', 'POST', '/api/v1/insurer-payments', { convenio_id: BRAD, numero, data_demonstrativo: today(), itens, ...extra });
  check('demonstrativo com data futura → 422', (await dem('DEM-001', [{ atendimento: cons[0].protocolo, valor_pago: 1 }], { data_credito: addD(today(), 2) })).body?.erro?.codigo === 'DATA_FUTURA');
  check('atendimento de outro convênio → 422', (await dem('DEM-001', [{ atendimento: protQT, valor_pago: 1 }])).body?.erro?.codigo === 'OUTRO_CONVENIO');
  check('pago acima do saldo → 422', (await dem('DEM-001', [{ atendimento: cons[0].protocolo, valor_pago: 500 }])).body?.erro?.codigo === 'VALOR_ACIMA_DO_SALDO');
  check('atendimento repetido no demonstrativo → 400', (await dem('DEM-001', [{ atendimento: cons[0].protocolo, valor_pago: 1 }, { atendimento: cons[0].protocolo.toLowerCase(), valor_pago: 1 }])).status === 400);
  const d1 = await dem('DEM-001', [{ atendimento: cons[0].protocolo, valor_pago: 487.5 },
    { atendimento: cons[1].protocolo, valor_pago: 400, glosa: { categoria: 'tecnica', codigo_tiss: '2001', motivo: 'Consulta sem relatório médico' } }], { data_credito: today() });
  check('demonstrativo registrado: R$ 887,50 pagos e a diferença (R$ 87,50) vira glosa aberta', d1.status === 201 && d1.body.total_pago === 887.5
        && d1.body.total_glosado === 87.5 && d1.body.itens.find((i: any) => i.protocolo === cons[1].protocolo)?.glosa?.situacao === 'aberta', d1.body);
  check('mesmo demonstrativo de novo → 409', (await dem('DEM-001', [{ atendimento: cons[0].protocolo, valor_pago: 1 }])).body?.erro?.codigo === 'DEMONSTRATIVO_JA_REGISTRADO');
  const rcv1 = (await call('faturamento', 'GET', `/api/v1/receivables?convenio_id=${BRAD}&situacao=todos`)).body;
  const c2 = doCaio(rcv1).find((x: any) => x.protocolo === cons[1].protocolo);
  check('saldo zerado; a glosa fica em disputa', doCaio(rcv1).every((x: any) => x.saldo === 0) && c2?.pago === 400 && c2.em_disputa === 87.5 && rcv1.resumo.a_receber === 0
        && rcv1.resumo.em_disputa === 87.5 && rcv1.resumo.recebido_no_mes === 887.5, rcv1?.resumo);
  check('glosa não passa do saldo depois do pagamento → 422', (await call('faturamento', 'POST', '/api/v1/denials',
    { atendimento: cons[0].protocolo, categoria: 'administrativa', motivo: 'Teste', valor: 10 })).body?.erro?.codigo === 'VALOR_ACIMA_DO_FATURADO');
  const gR = d1.body.itens.find((i: any) => i.glosa).glosa.id;
  await call('faturamento', 'POST', `/api/v1/denials/${gR}/appeal`, { justificativa: 'Relatório médico anexado ao recurso' });
  await call('faturamento', 'POST', `/api/v1/denials/${gR}/decision`, { resultado: 'revertida' });
  check('glosa revertida volta a ser saldo a receber', (await call('faturamento', 'GET', `/api/v1/receivables?convenio_id=${BRAD}`)).body?.resumo?.a_receber === 87.5);
  const d2 = await dem('DEM-002', [{ atendimento: cons[1].guia ?? cons[1].protocolo, valor_pago: 87.5 }]);
  check('pagamento do recurso quita o atendimento', d2.status === 201 && (await call('faturamento', 'GET', `/api/v1/receivables?convenio_id=${BRAD}`)).body?.resumo?.a_receber === 0, d2.body);
  check('faturamento não estorna → 403', (await call('faturamento', 'POST', `/api/v1/insurer-payments/${d2.body.id}/reverse`, { motivo: 'Lançado em duplicidade' })).status === 403);
  const est = await call('admin', 'POST', `/api/v1/insurer-payments/${d2.body.id}/reverse`, { motivo: 'Crédito não caiu na conta' });
  check('admin estorna: o valor volta a receber', est.body?.situacao === 'estornado' && est.body.avisos.length === 0
        && (await call('faturamento', 'GET', `/api/v1/receivables?convenio_id=${BRAD}`)).body?.resumo?.a_receber === 87.5, est.body);
  check('estornar de novo → 409', (await call('admin', 'POST', `/api/v1/insurer-payments/${d2.body.id}/reverse`, { motivo: 'de novo' })).body?.erro?.codigo === 'JA_ESTORNADO');
  check('número estornado pode ser registrado de novo', (await dem('DEM-002', [{ atendimento: cons[1].protocolo, valor_pago: 87.5 }])).status === 201);
  const est1 = await call('admin', 'POST', `/api/v1/insurer-payments/${d1.body.id}/reverse`, { motivo: 'Demonstrativo trocado' });
  check('estorno avisa que a glosa gerada continua na aba Glosas', est1.body?.avisos?.length === 1, est1.body);
  const lstRet = (await call('faturamento', 'GET', `/api/v1/insurer-payments?convenio_id=${BRAD}`)).body?.retornos ?? [];
  check('lista de demonstrativos com situação', lstRet.length === 3 && lstRet.filter((r: any) => r.situacao === 'estornado').length === 2, lstRet.map((r: any) => [r.numero, r.situacao]));
  const audR = ((await call('faturamento', 'GET', `/api/v1/audit?entidade_id=${d2.body.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria do demonstrativo (registro, estorno)', audR.join() === 'registro,estorno', audR);

  section('11m. Cadastro de convênios: convênio, planos e tabela de cobertura por procedimento');
  const ONC1 = '70000000-0000-4000-8000-000000000001', PET = '70000000-0000-4000-8000-000000000010', MAST = '70000000-0000-4000-8000-000000000020';
  check('recepção não gerencia convênios', (await call('recepcao', 'GET', '/api/v1/insurers')).status === 403);
  const cv0 = (await call('faturamento', 'GET', '/api/v1/insurers')).body?.convenios ?? [];
  check('lista com Particular, convênios e SUS', ['Particular', 'Unimed', 'Bradesco Saúde', 'SUS'].every((n) => cv0.some((c: any) => c.nome === n)) && cv0[0].tipo === 'particular', cv0.map((c: any) => c.nome));
  check('segundo SUS → 409', (await call('faturamento', 'POST', '/api/v1/insurers', { nome: 'SUS Municipal', tipo: 'sus' })).body?.erro?.codigo === 'SUS_JA_CADASTRADO');
  check('nome repetido (sem diferenciar maiúsculas) → 409', (await call('faturamento', 'POST', '/api/v1/insurers', { nome: 'unimed' })).body?.erro?.codigo === 'CONVENIO_JA_EXISTE');
  check('registro ANS com 5 dígitos → 400', (await call('faturamento', 'POST', '/api/v1/insurers', { nome: 'Amil Teste', ans: '32630' })).status === 400);
  check('plano repetido no cadastro → 400', (await call('faturamento', 'POST', '/api/v1/insurers', { nome: 'Amil Teste', planos: ['Amil 400', 'amil 400'] })).status === 400);
  const amil = await call('faturamento', 'POST', '/api/v1/insurers', { nome: 'Amil Teste', ans: '32.630-5', planos: ['Amil 400'] });
  check('convênio cadastrado com plano e ANS só com dígitos', amil.status === 201 && amil.body.ans === '326305' && amil.body.planos.length === 1 && amil.body.ativo, amil.body);
  check('Particular não se edita → 422', (await call('faturamento', 'PATCH', `/api/v1/insurers/${cv0[0].id}`, { nome: 'Particular 2' })).body?.erro?.codigo === 'CONVENIO_PARTICULAR');
  const one = await call('faturamento', 'POST', `/api/v1/insurers/${amil.body.id}/plans`, { nome: 'Amil One' });
  check('plano novo; repetido → 409', one.status === 201 && (await call('faturamento', 'POST', `/api/v1/insurers/${amil.body.id}/plans`, { nome: 'AMIL ONE' })).body?.erro?.codigo === 'PLANO_JA_EXISTE');
  const cob0 = (await call('faturamento', 'GET', `/api/v1/insurers/${amil.body.id}/coverage`)).body;
  check('convênio novo: nenhum procedimento coberto', cob0?.procedimentos?.length > 10 && cob0.procedimentos.every((p: any) => p.efetiva === null), cob0?.procedimentos?.[0]);
  const cobG = await call('faturamento', 'PUT', `/api/v1/insurers/${amil.body.id}/coverage`, { regras: [
    { procedimento_id: ONC1, coberto: true, valor: 300 },
    { procedimento_id: PET, coberto: true, exige_autorizacao: true, prazo_autorizacao_dias: 3, valor: 4000 },
    { procedimento_id: MAST, coberto: false, exige_autorizacao: true, valor: 1 }] });
  const pG = (id: string, r = cobG.body) => r?.procedimentos?.find((p: any) => p.id === id);
  check('regra geral: consulta R$ 300, PET com autorização em 3 dias, mastectomia sem cobertura (campos zerados)', cobG.body?.gravadas === 3
        && pG(ONC1)?.efetiva?.valor_previsto === 300 && pG(PET)?.efetiva?.exige_autorizacao && pG(PET).efetiva.prazo_autorizacao_dias === 3
        && pG(MAST)?.efetiva?.coberto === false && pG(MAST).efetiva.exige_autorizacao === false && pG(MAST).efetiva.valor === null, cobG.body?.gravadas);
  const cobP = await call('faturamento', 'PUT', `/api/v1/insurers/${amil.body.id}/coverage`, { plano_id: one.body.id, regras: [{ procedimento_id: ONC1, coberto: true, valor: 350, coparticipacao: 25 }] });
  check('regra do plano tem precedência; os demais seguem a geral', pG(ONC1, cobP.body)?.origem === 'plano' && pG(ONC1, cobP.body).efetiva.valor_previsto === 350
        && pG(PET, cobP.body)?.origem === 'geral', pG(ONC1, cobP.body));
  const pAmil = await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(903), cpf: '16180339805', nome: 'Davi Amil Teste',
                                                                    convenio_id: amil.body.id, plano_id: one.body.id });
  const agA = await call('recepcao', 'POST', '/api/v1/appointments', { procedimento_id: '10101012-ONC1', inicio: `${weekday(9)}T11:00:00-03:00`,
    sala_id: '40000000-0000-4000-8000-000000000002', profissional_id: DRA_ANA, paciente: { cpf: pAmil.body?.cpf } });
  check('agendamento usa a cobertura do plano (R$ 350, coparticipação R$ 25)', agA.status === 201 && Number(agA.body.financeiro?.valor_previsto) === 350
        && Number(agA.body.financeiro.coparticipacao) === 25 && agA.body.financeiro.plano === 'Amil One', agA.body?.financeiro ?? agA.body);
  check('seguir a geral sem plano → 422', (await call('faturamento', 'PUT', `/api/v1/insurers/${amil.body.id}/coverage`, { regras: [{ procedimento_id: ONC1, seguir_geral: true }] })).body?.erro?.codigo === 'SEM_PLANO');
  const volta = await call('faturamento', 'PUT', `/api/v1/insurers/${amil.body.id}/coverage`, { plano_id: one.body.id, regras: [{ procedimento_id: ONC1, seguir_geral: true }] });
  check('plano volta a seguir a regra geral (R$ 300)', volta.body?.removidas === 1 && pG(ONC1, volta.body)?.origem === 'geral' && pG(ONC1, volta.body).efetiva.valor_previsto === 300, pG(ONC1, volta.body));
  const des = await call('faturamento', 'PATCH', `/api/v1/insurers/${amil.body.id}`, { ativo: false });
  check('desativar avisa dos pacientes com o convênio', des.body?.ativo === false && des.body.avisos?.length === 1, des.body);
  const agB = await call('recepcao', 'POST', '/api/v1/appointments', { procedimento_id: '10101012-ONC1', inicio: `${weekday(9)}T12:00:00-03:00`,
    sala_id: '40000000-0000-4000-8000-000000000002', profissional_id: DRA_ANA, paciente: { cpf: pAmil.body?.cpf }, convenio_id: amil.body.id });
  check('convênio inativo recusa novos agendamentos', agB.body?.erro?.codigo === 'CONVENIO_INVALIDO', agB.body);
  const audC = ((await call('faturamento', 'GET', `/api/v1/audit?entidade_id=${amil.body.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria do convênio', audC.join() === 'cadastro,plano_cadastro,cobertura,cobertura,cobertura,desativacao', audC);

  section('11n. Fluxo de caixa: realizado, previsto, atrasado e saldo acumulado');
  check('recepção não vê o fluxo de caixa', (await call('recepcao', 'GET', '/api/v1/cash-flow')).status === 403);
  check('período invertido → 400', (await call('faturamento', 'GET', `/api/v1/cash-flow?de=${addD(today(), 5)}&ate=${today()}`)).body?.erro?.codigo === 'PERIODO_INVALIDO');
  check('período acima de 1 ano → 400', (await call('faturamento', 'GET', `/api/v1/cash-flow?de=${today()}&ate=${addD(today(), 400)}`)).body?.erro?.codigo === 'PERIODO_LONGO');
  const fcUrl = `/api/v1/cash-flow?de=${today()}&ate=${addD(today(), 40)}`;
  const fc0 = (await call('faturamento', 'GET', fcUrl)).body;
  const fcDia = (r: any, d: string) => r?.dias?.find((x: any) => x.data === d);
  check('padrão: do dia 1º do mês, 60 dias', (await call('faturamento', 'GET', '/api/v1/cash-flow')).body?.dias?.length === 60 && fc0?.dias?.length === 41, fc0?.periodo);
  const imp = await call('faturamento', 'POST', '/api/v1/payables', { descricao: 'ISS do mês', categoria: 'impostos', valor: 200, vencimento: addD(today(), 10) });
  await call('faturamento', 'POST', '/api/v1/payables', { descricao: 'Aluguel atrasado', categoria: 'outros', valor: 90, vencimento: addD(today(), -2) });
  const tar = await call('faturamento', 'POST', '/api/v1/payables', { descricao: 'Tarifa bancária', categoria: 'outros', valor: 120, vencimento: today() });
  await call('faturamento', 'POST', `/api/v1/payables/${tar.body?.titulos?.[0]?.id}/pay`, { data_pagamento: today(), forma: 'pix' });
  const pend0 = ((await call('faturamento', 'GET', '/api/v1/financial?status=particular_pendente')).body?.registros ?? []).find((r: any) => Number(r.valor_previsto) > 0);
  if (pend0) await call('faturamento', 'PATCH', `/api/v1/financial/${pend0.id}/payment`, { forma: 'dinheiro' });
  const fc1 = (await call('faturamento', 'GET', `${fcUrl}&saldo_inicial=1000`)).body;
  const dv = (k: string, d: string) => Math.round((fcDia(fc1, d)?.[k] - fcDia(fc0, d)?.[k]) * 100) / 100;
  check('conta em aberto entra como saída prevista no vencimento', imp.status === 201 && dv('saidas_previstas', addD(today(), 10)) === 200, fcDia(fc1, addD(today(), 10)));
  check('conta paga hoje entra como saída realizada, não prevista', dv('saidas_realizadas', today()) === 120 && dv('saidas_previstas', today()) === 0, fcDia(fc1, today()));
  check('particular pago hoje entra como entrada realizada', !pend0 || dv('entradas_realizadas', today()) === Number(pend0.valor_previsto), { pend0, hoje: fcDia(fc1, today()) });
  const ult = fc1?.dias?.[fc1.dias.length - 1];
  check('saldo acumulado parte do saldo inicial e fecha com o resumo', fc1?.saldo_inicial === 1000 && ult?.saldo_acumulado === fc1.resumo.saldo_final_previsto
        && Math.abs(1000 + fc1.resumo.realizado.saldo + fc1.resumo.previsto.saldo - ult.saldo_acumulado) < 0.01, fc1?.resumo);
  check('saídas por categoria com nome legível', fc1?.saidas_por_categoria?.some((c: any) => c.origem === 'Impostos e taxas' && c.previsto >= 200), fc1?.saidas_por_categoria);
  check('atrasado: contas vencidas fora da curva diária', fc1?.resumo?.atrasado?.contas_vencidas >= 1 && fc1.resumo.atrasado.a_pagar >= 90
        && fc1.dias.every((d: any) => d.data >= today() || d.saidas_previstas === 0), fc1?.resumo?.atrasado);
  check('prazo de pagamento por convênio (histórico ou padrão de 30 dias)', fc1?.prazos_convenio?.length >= 2 && fc1.prazos_convenio.every((p: any) => p.prazo_dias >= 0)
        && fc1.prazos_convenio.some((p: any) => /pagamento/.test(p.base)), fc1?.prazos_convenio);

  section('11o. Auditoria de contas: verificações automáticas, pendência, correção de guia e aprovação');
  const DA = weekday(11);
  const pAud = await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(904), cpf: '14142135651', nome: 'Elisa Auditoria Teste', convenio_id: BRAD,
                                                                   carteirinha: '0012345678', carteirinha_validade: '2031-12-31' });
  const cA = await call('recepcao', 'POST', '/api/v1/appointments', { procedimento_id: '10101012-ONC1', inicio: `${DA}T09:00:00-03:00`,
    sala_id: '40000000-0000-4000-8000-000000000001', profissional_id: DRA_ANA, paciente: { cpf: pAud.body?.cpf }, convenio_id: BRAD });
  await call('recepcao', 'PATCH', `/api/v1/appointments/${cA.body?.id}/status`, { status: 'realizado' });
  const cNR = await call('recepcao', 'POST', '/api/v1/appointments', { procedimento_id: '10101012-ONC1', inicio: `${DA}T10:00:00-03:00`,
    sala_id: '40000000-0000-4000-8000-000000000001', profissional_id: DRA_ANA, paciente: { cpf: pAud.body?.cpf }, convenio_id: BRAD });
  const rmS = (await avail('recepcao', { tipo: 'exame', procedimento_codigo: '41101227-RM', data_inicio: DA, data_fim: DA, limite: 1 })).body?.resultados?.[0];
  const cB = await call('recepcao', 'POST', '/api/v1/appointments', { slot_token: rmS?.slots?.[0]?.slot_token, paciente: { cpf: pAud.body?.cpf }, convenio_id: BRAD });
  await call('recepcao', 'PATCH', `/api/v1/appointments/${cB.body?.id}/status`, { status: 'em_atendimento' });
  await call('recepcao', 'PATCH', `/api/v1/appointments/${cB.body?.id}/status`, { status: 'realizado' });
  check('recepção não audita contas', (await call('recepcao', 'GET', '/api/v1/account-audits')).status === 403);
  const audUrl = `/api/v1/account-audits?de=${DA}&ate=${DA}&convenio_id=${BRAD}&situacao=todas`;
  const au0 = (await call('faturamento', 'GET', audUrl)).body;
  const ct = (r: any, ag: any) => r?.contas?.find((c: any) => c.agendamento_id === ag?.id);
  const achC = (c: any, nivel?: string) => (c?.achados ?? []).filter((a: any) => !nivel || a.nivel === nivel).map((a: any) => a.codigo);
  const contaA = ct(au0, cA.body), contaB = ct(au0, cB.body);
  check('só contas de convênio realizadas entram na auditoria', au0?.contas?.length === 2 && contaA && contaB && !ct(au0, cNR.body), au0?.contas?.map((c: any) => c.protocolo));
  check('consulta faturada sem guia → erro SEM_GUIA', contaA?.status_financeiro === 'faturado' && achC(contaA, 'erro').join() === 'SEM_GUIA' && contaA.situacao === 'nao_auditada', contaA?.achados);
  check('RM realizada sem autorização → SEM_AUTORIZACAO e SEM_GUIA; sem laudo → aviso', contaB?.status_financeiro === 'pendente_autorizacao'
        && ['SEM_AUTORIZACAO', 'SEM_GUIA'].every((x) => achC(contaB, 'erro').includes(x)) && achC(contaB, 'aviso').includes('SEM_LAUDO'), contaB?.achados ?? cB.body);
  const finNR = ((await call('faturamento', 'GET', '/api/v1/financial')).body?.registros ?? []).find((r: any) => r.agendamento_id === cNR.body?.id);
  check('conta não realizada → 422', (await call('faturamento', 'POST', `/api/v1/account-audits/${finNR?.id}`, { decisao: 'aprovada' })).body?.erro?.codigo === 'CONTA_NAO_AUDITAVEL');
  check('aprovar conta com erro sem ressalva → 422', (await call('faturamento', 'POST', `/api/v1/account-audits/${contaA?.id}`, { decisao: 'aprovada' })).body?.erro?.codigo === 'CONTA_COM_ERROS');
  const pB = await call('faturamento', 'POST', `/api/v1/account-audits/${contaB?.id}`, { decisao: 'com_pendencia', pendencias: [{ descricao: 'Anexar o pedido médico' }] });
  check('pendência: os erros automáticos entram junto com o apontado', pB.body?.situacao === 'com_pendencia'
        && pB.body.auditoria.pendencias.map((p: any) => p.codigo).sort().join() === 'MANUAL,SEM_AUTORIZACAO,SEM_GUIA', pB.body?.auditoria ?? pB.body);
  const gA = await call('faturamento', 'PATCH', `/api/v1/account-audits/${contaA?.id}/guide`, { guia: 'G-778899', motivo: 'Guia emitida na recepção' });
  check('guia corrigida → conta sem erro', gA.body?.guia === 'G-778899' && gA.body.erros === 0, gA.body?.achados ?? gA.body);
  const okA = await call('faturamento', 'POST', `/api/v1/account-audits/${contaA?.id}`, { decisao: 'aprovada' });
  check('conta aprovada', okA.body?.situacao === 'aprovada' && okA.body.auditoria?.por?.includes('faturamento'), okA.body);
  const gB = await call('faturamento', 'PATCH', `/api/v1/account-audits/${contaB?.id}/guide`, { guia: 'G-112233', senha: 'SENHA-9', validade: addD(DA, -1), motivo: 'Autorização obtida depois do exame' });
  check('senha informada depois fatura a conta; validade antes do atendimento → AUTORIZACAO_VENCIDA; conta auditada fica a revisar',
        gB.body?.status_financeiro === 'faturado' && achC(gB.body, 'erro').join() === 'AUTORIZACAO_VENCIDA' && gB.body.situacao === 'a_revisar', gB.body?.achados ?? gB.body);
  check('aprovar com ressalva curta → 422', (await call('faturamento', 'POST', `/api/v1/account-audits/${contaB?.id}`, { decisao: 'aprovada', observacao: 'ok' })).body?.erro?.codigo === 'CONTA_COM_ERROS');
  await call('faturamento', 'PATCH', `/api/v1/account-audits/${contaB?.id}/guide`, { validade: addD(DA, 30), motivo: 'Validade conferida na operadora' });
  const okB = await call('faturamento', 'POST', `/api/v1/account-audits/${contaB?.id}`, { decisao: 'aprovada', observacao: 'Laudo em andamento' });
  check('validade corrigida, aprovada com aviso de laudo', okB.body?.situacao === 'aprovada' && okB.body.erros === 0 && achC(okB.body).includes('SEM_LAUDO'), okB.body);
  const au1 = (await call('faturamento', 'GET', audUrl)).body;
  check('resumo e efetividade: 2 aprovadas, nenhuma pendente', au1?.resumo?.aprovadas === 2 && au1.resumo.nao_auditadas === 0 && au1.resumo.com_pendencia === 0
        && au1.efetividade.aprovadas.contas === 2 && au1.efetividade.aprovadas.faturado > 0, au1?.resumo);
  check('RM entra no saldo a receber depois da senha', ((await call('faturamento', 'GET', `/api/v1/receivables?convenio_id=${BRAD}`)).body?.atendimentos ?? []).some((x: any) => x.protocolo === contaB?.protocolo));
  const audCB = ((await call('faturamento', 'GET', `/api/v1/audit?entidade_id=${contaB?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria registra decisões e correções', audCB.join() === 'auditoria_conta,correcao_guia,correcao_guia,auditoria_conta', audCB);

  section('11p. Segurança do paciente: notificação, análise, plano de ação, Notivisa e conclusão');
  const ontem = `${addD(today(), -1)}T15:30:00-03:00`;
  check('notificação sem dano no evento adverso → 400', (await call('farmacia', 'POST', '/api/v1/safety-events', { ocorrido_em: ontem, local: 'Central de quimioterapia',
    categoria: 'extravasamento', tipo: 'evento_adverso', descricao: 'Extravasamento de antraciclina no acesso periférico' })).status === 400);
  check('evento no futuro → 422', (await call('farmacia', 'POST', '/api/v1/safety-events', { ocorrido_em: `${addD(today(), 2)}T10:00:00-03:00`, local: 'Infusão',
    categoria: 'queda', tipo: 'quase_erro', descricao: 'Paciente quase caiu ao levantar da poltrona' })).body?.erro?.codigo === 'DATA_FUTURA');
  check('CPF de outro paciente que não o do atendimento → 422', (await call('recepcao', 'POST', '/api/v1/safety-events', { ocorrido_em: ontem, local: 'Recepção',
    categoria: 'identificacao', tipo: 'quase_erro', descricao: 'Pulseira com nome trocado percebida antes do exame', atendimento: cA.body?.protocolo,
    paciente_cpf: '27182818205' })).body?.erro?.codigo === 'PACIENTE_DIVERGENTE');
  const ev1 = await call('farmacia', 'POST', '/api/v1/safety-events', { ocorrido_em: ontem, local: 'Central de quimioterapia', categoria: 'extravasamento',
    tipo: 'evento_adverso', dano: 'moderado', descricao: 'Extravasamento de antraciclina no acesso periférico', acao_imediata: 'Infusão suspensa, compressa fria',
    atendimento: cA.body?.protocolo });
  const fim = new Date(Date.parse(`${today()}T12:00:00Z`)); const ultimoDia = new Date(Date.UTC(fim.getUTCFullYear(), fim.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  const ev1Dia = addD(today(), -1), ultimoDoMesEv = new Date(Date.UTC(+ev1Dia.slice(0, 4), +ev1Dia.slice(5, 7), 0)).toISOString().slice(0, 10);
  check('evento adverso: código EV, paciente do atendimento, prazo Notivisa no 15º dia útil do mês seguinte', ev1.status === 201 && /^EV-\d{4}-\d{6}$/.test(ev1.body.codigo)
        && ev1.body.paciente?.nome === 'Elisa Auditoria Teste' && ev1.body.notivisa?.prazo === somaDiasUteis(ultimoDoMesEv, 15) && ev1.body.notivisa.situacao === 'pendente'
        && ev1.body.notificado_por === undefined, { body: ev1.body, ultimoDia });
  const ev2 = await call('recepcao', 'POST', '/api/v1/safety-events', { ocorrido_em: ontem, local: 'Recepção', categoria: 'identificacao', tipo: 'quase_erro',
    descricao: 'Pulseira com nome trocado percebida antes do exame', paciente_cpf: '14142135651' });
  check('quase erro não tem prazo Notivisa', ev2.status === 201 && ev2.body.notivisa === null && ev2.body.tipo === 'quase_erro', ev2.body);
  const lsR = (await call('recepcao', 'GET', '/api/v1/safety-events')).body;
  check('equipe vê a lista sem o nome de quem notificou', lsR?.eventos?.length >= 2 && lsR.eventos.every((e: any) => e.notificado_por === undefined)
        && lsR.resumo.abertos >= 2 && lsR.resumo.aguardando_analise >= 2, lsR?.resumo);
  const audEv = (await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${ev1.body?.id}`)).body?.eventos ?? [];
  check('nem no log de auditoria a equipe vê quem notificou', audEv.length === 1 && audEv[0].ator === null, audEv);
  check('admin vê quem notificou', (await call('admin', 'GET', `/api/v1/safety-events/${ev1.body?.id}`)).body?.notificado_por?.includes('farmacia'));
  check('só o admin analisa', (await call('farmacia', 'POST', `/api/v1/safety-events/${ev1.body?.id}/analysis`, { causa_raiz: 'Acesso periférico em veia frágil' })).status === 403);
  check('concluir sem causa raiz → 422', (await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/close`, {})).body?.erro?.codigo === 'SEM_CAUSA_RAIZ');
  const an = await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/analysis`, { causa_raiz: 'Vesicante infundido em acesso periférico de veia frágil, sem cateter central',
    fatores: ['procedimento', 'paciente'], dano: 'grave' });
  check('análise reclassifica o dano para grave e o evento fica em análise', an.body?.situacao === 'em_analise' && an.body.dano === 'grave'
        && an.body.analise.fatores.join() === 'procedimento,paciente', an.body);
  const evOb = await call('admin', 'POST', `/api/v1/safety-events/${ev2.body?.id}/analysis`, { tipo: 'evento_adverso', dano: 'obito' });
  check('reclassificar para óbito: prazo Notivisa em 72 horas', evOb.body?.notivisa?.prazo === addD(ev1Dia, 3) && evOb.body.notivisa.situacao === 'pendente', evOb.body?.notivisa);
  check('reclassificação inválida (quase erro com dano) → 422', (await call('admin', 'POST', `/api/v1/safety-events/${ev2.body?.id}/analysis`, { tipo: 'quase_erro', dano: 'leve' })).status >= 400);
  check('ação com prazo passado → 422', (await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/actions`, { descricao: 'Revisar protocolo de vesicantes',
    responsavel: 'Enf. Joana', prazo: addD(today(), -1) })).body?.erro?.codigo === 'PRAZO_PASSADO');
  const acao1 = await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/actions`, { descricao: 'Revisar protocolo de vesicantes: cateter central obrigatório',
    responsavel: 'Enf. Joana', prazo: addD(today(), 15) });
  check('plano de ação com 1 ação pendente', acao1.status === 201 && acao1.body.plano_de_acao.length === 1 && acao1.body.acoes_pendentes === 1, acao1.body?.plano_de_acao);
  check('concluir com ação pendente → 422', (await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/close`, {})).body?.erro?.codigo === 'ACOES_PENDENTES');
  const fa = await call('admin', 'POST', `/api/v1/safety-actions/${acao1.body?.plano_de_acao?.[0]?.id}/finish`, { status: 'concluida', resultado: 'Protocolo revisado e equipe treinada' });
  check('ação concluída', fa.body?.plano_de_acao?.[0]?.status === 'concluida' && fa.body.acoes_pendentes === 0, fa.body?.plano_de_acao);
  check('concluir sem Notivisa → 422', (await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/close`, {})).body?.erro?.codigo === 'NOTIVISA_PENDENTE');
  await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/notivisa`, { protocolo: 'NOTIVISA-2026-123' });
  check('Notivisa duplicado → 409', (await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/notivisa`, { protocolo: 'X-1' })).body?.erro?.codigo === 'NOTIVISA_JA_REGISTRADO');
  check('concluir sem dizer se o paciente foi comunicado → 422', (await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/close`, {})).body?.erro?.codigo === 'COMUNICACAO_PENDENTE');
  await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/analysis`, { paciente_informado: true });
  const cl = await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/close`, {});
  check('evento concluído', cl.body?.situacao === 'concluido' && cl.body.notivisa.situacao === 'notificado' && cl.body.encerramento?.por?.includes('admin'), cl.body);
  check('evento concluído não recebe nova ação → 409', (await call('admin', 'POST', `/api/v1/safety-events/${ev1.body?.id}/actions`, { descricao: 'Outra ação qualquer',
    responsavel: 'Enf. Joana', prazo: addD(today(), 5) })).body?.erro?.codigo === 'EVENTO_ENCERRADO');
  const ev3 = await call('recepcao', 'POST', '/api/v1/safety-events', { ocorrido_em: ontem, local: 'Estacionamento', categoria: 'outro', tipo: 'incidente_sem_dano',
    descricao: 'Visitante escorregou na rampa, sem relação com assistência' });
  const ds = await call('admin', 'POST', `/api/v1/safety-events/${ev3.body?.id}/discard`, { motivo: 'Não envolve paciente nem assistência' });
  check('descarte com motivo', ds.body?.situacao === 'descartado' && ds.body.encerramento?.motivo === 'Não envolve paciente nem assistência', ds.body);
  const lsA = (await call('admin', 'GET', '/api/v1/safety-events?situacao=todos')).body;
  check('indicadores: Notivisa vencendo em 72h, dias sem evento grave, por categoria; descartado fora da contagem',
        lsA?.resumo?.notivisa_vence_3_dias >= 1 && lsA.resumo.dias_sem_evento_grave === 1 && lsA.por_categoria.some((c: any) => c.categoria === 'extravasamento')
        && !lsA.por_categoria.some((c: any) => c.categoria === 'outro'), lsA?.resumo);
  const audE = ((await call('admin', 'GET', `/api/v1/audit?entidade_id=${ev1.body?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria do evento', audE.join() === 'notificacao,reclassificacao,acao_criada,acao_concluida,notivisa,analise,conclusao', audE);

  section('11q. Higienização: terminal na alta, bloqueio do leito, checklist e rotina concorrente');
  const rot1 = await call('recepcao', 'POST', '/api/v1/cleaning/routine', {});
  const rot2 = await call('recepcao', 'POST', '/api/v1/cleaning/routine', {});
  check('rotina concorrente: uma por leito ocupado, sem repetir no dia', rot1.body?.criadas >= 1 && rot2.body?.criadas === 0, [rot1.body, rot2.body]);
  const alta = await call('recepcao', 'PATCH', `/api/v1/bed-reservations/${resId}`, { status: 'liberado', motivo: 'Alta hospitalar', isolamento: true });
  check('alta de leito ocupado abre a limpeza terminal', alta.body?.status === 'liberado' && !!alta.body.limpeza_terminal_id, alta.body);
  const concDoLeito = ((await call('recepcao', 'GET', '/api/v1/cleaning?situacao=todas')).body?.limpezas ?? []).filter((t: any) => t.local.id === leito?.id && t.tipo === 'concorrente');
  check('a terminal substitui a concorrente aberta do leito', concDoLeito.length >= 1 && concDoLeito.every((t: any) => t.situacao === 'cancelada'), concDoLeito);
  const mlH = (await call('recepcao', 'GET', `/api/v1/beds/map?data=${diaLeito}`)).body;
  check('mapa: leito em higienização, fora dos livres', mlH?.leitos?.find((b: any) => b.id === leito?.id)?.situacao === 'higienizacao' && mlH.resumo.em_higienizacao === 1, mlH?.resumo);
  const hg = await pool.connect();
  await hg.query('BEGIN'); await hg.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  const { rows: [novaRes] } = await hg.query(
    `INSERT INTO bed_reservations (tenant_id, bed_id, appointment_id, period) VALUES ('10000000-0000-4000-8000-000000000001', $1, $2,
       tstzrange(now() + interval '2 hours', now() + interval '3 days')) RETURNING id`, [leito?.id, cs.body?.id]);
  await hg.query('COMMIT'); hg.release();
  check('leito com terminal aberta não recebe internação → 422', (await call('recepcao', 'PATCH', `/api/v1/bed-reservations/${novaRes.id}`, { status: 'ocupado' })).body?.erro?.codigo === 'LEITO_EM_HIGIENIZACAO');
  check('segunda terminal no mesmo leito → 409', (await call('recepcao', 'POST', '/api/v1/cleaning', { leito_id: leito?.id, tipo: 'terminal' })).body?.erro?.codigo === 'LIMPEZA_JA_ABERTA');
  const lim0 = (await call('farmacia', 'GET', '/api/v1/cleaning')).body;
  const term = lim0?.limpezas?.find((t: any) => t.id === alta.body?.limpeza_terminal_id);
  check('fila: terminal da alta primeiro, com isolamento, próxima reserva e checklist com desinfecção', lim0?.limpezas?.[0]?.id === term?.id && term?.origem === 'alta'
        && term.isolamento && !!term.proxima_reserva && term.checklist_itens.includes('desinfeccao_isolamento') && lim0.resumo.leitos_bloqueados === 1, { term, resumo: lim0?.resumo });
  check('concluir sem iniciar → 409', (await call('recepcao', 'POST', `/api/v1/cleaning/${term?.id}/finish`, { checklist: term?.checklist_itens })).status === 409);
  check('iniciar', (await call('recepcao', 'POST', `/api/v1/cleaning/${term?.id}/start`, {})).body?.situacao === 'em_andamento');
  const inc = await call('recepcao', 'POST', `/api/v1/cleaning/${term?.id}/finish`, { checklist: ['superficies', 'cama_colchao', 'banheiro', 'piso', 'enxoval', 'residuos'] });
  check('checklist sem a desinfecção de isolamento → 422', inc.body?.erro?.codigo === 'CHECKLIST_INCOMPLETO' && /desinfeccao_isolamento/.test(inc.body.erro.mensagem), inc.body);
  const fimT = await call('recepcao', 'POST', `/api/v1/cleaning/${term?.id}/finish`, { checklist: term?.checklist_itens, observacao: 'Hipoclorito 1%' });
  check('terminal concluída com checklist', fimT.body?.situacao === 'concluida' && fimT.body.checklist.length === 7 && fimT.body.conclusao?.por?.includes('recepcao'), fimT.body);
  check('leito liberado: internação permitida', (await call('recepcao', 'PATCH', `/api/v1/bed-reservations/${novaRes.id}`, { status: 'ocupado' })).body?.status === 'ocupado');
  const sala = await call('recepcao', 'POST', '/api/v1/cleaning', { sala_id: '40000000-0000-4000-8000-000000000001', tipo: 'concorrente' });
  check('limpeza pedida para sala', sala.status === 201 && sala.body.local.tipo === 'sala' && sala.body.checklist_itens.length === 3, sala.body);
  check('só o admin cancela', (await call('recepcao', 'POST', `/api/v1/cleaning/${sala.body?.id}/cancel`, { motivo: 'Sala interditada' })).status === 403
        && (await call('admin', 'POST', `/api/v1/cleaning/${sala.body?.id}/cancel`, { motivo: 'Sala interditada' })).body?.situacao === 'cancelada');
  const lim1 = (await call('recepcao', 'GET', '/api/v1/cleaning')).body;
  check('indicadores: leito desbloqueado e tempo médio de liberação', lim1?.resumo?.leitos_bloqueados === 0 && lim1.resumo.terminal_liberacao_media_min !== null
        && lim1.resumo.concluidas_hoje >= 1, lim1?.resumo);
  const audHg = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${term?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria da limpeza', audHg.join() === 'pedido,inicio,conclusao', audHg);

  section('11r. CME: carga com indicadores, validade, uso no paciente e recolhimento por biológico positivo');
  const KM1 = '44000000-0000-4000-8000-000000000001', KM2 = '44000000-0000-4000-8000-000000000002', KB1 = '44000000-0000-4000-8000-000000000003';
  check('kit repetido → 409', (await call('recepcao', 'POST', '/api/v1/cme/kits', { codigo: 'cx-mama-01', nome: 'Outra caixa' })).body?.erro?.codigo === 'KIT_JA_EXISTE');
  const kNovo = await call('recepcao', 'POST', '/api/v1/cme/kits', { codigo: 'cx-geral-01', nome: 'Caixa de cirurgia geral 01' });
  check('kit cadastrado (código em maiúsculas, começa sujo)', kNovo.status === 201 && kNovo.body.codigo === 'CX-GERAL-01' && kNovo.body.situacao === 'sujo', kNovo.body);
  check('kit sujo não vai para o paciente → 422', (await call('recepcao', 'POST', `/api/v1/cme/kits/${KM1}/use`, { atendimento: cA.body?.protocolo })).body?.erro?.codigo === 'KIT_NAO_ESTERIL');
  const cg1 = await call('recepcao', 'POST', '/api/v1/cme/loads', { esterilizador: 'Autoclave 1', metodo: 'vapor', kits: [KM1, KM2, KB1] });
  check('carga aberta: código CG, kits em esterilização, validade padrão do vapor 30 dias', cg1.status === 201 && /^CG-\d{4}-\d{6}$/.test(cg1.body.codigo)
        && cg1.body.validade_dias === 30 && cg1.body.itens.length === 3, cg1.body);
  check('kit já em outra carga → 422', (await call('recepcao', 'POST', '/api/v1/cme/loads', { esterilizador: 'Autoclave 2', kits: [KM1] })).body?.erro?.codigo === 'KIT_INDISPONIVEL');
  const cgR = await call('recepcao', 'POST', '/api/v1/cme/loads', { esterilizador: 'Autoclave 2', kits: [kNovo.body?.id] });
  const repCg = await call('recepcao', 'POST', `/api/v1/cme/loads/${cgR.body?.id}/result`, { indicador_quimico_ok: false, observacao: 'Fita sem viragem' });
  check('indicador químico não conforme reprova a carga e o kit volta a sujo', repCg.body?.situacao === 'reprovada'
        && (await call('recepcao', 'GET', `/api/v1/cme/kits/${kNovo.body?.id}`)).body?.situacao === 'sujo', repCg.body);
  const lib = await call('recepcao', 'POST', `/api/v1/cme/loads/${cg1.body?.id}/result`, { indicador_quimico_ok: true });
  check('carga liberada com biológico pendente: kits esterilizados com validade', lib.body?.situacao === 'liberada' && lib.body.indicador_biologico === 'pendente'
        && lib.body.itens.every((i: any) => i.validade === addD(today(), 30)), lib.body);
  check('resultado duas vezes → 409', (await call('recepcao', 'POST', `/api/v1/cme/loads/${cg1.body?.id}/result`, { indicador_quimico_ok: true })).body?.erro?.codigo === 'CARGA_JA_CONCLUIDA');
  check('uso em atendimento inexistente → 404', (await call('recepcao', 'POST', `/api/v1/cme/kits/${KM1}/use`, { atendimento: 'ONC-1999-000001' })).status === 404);
  const uso = await call('recepcao', 'POST', `/api/v1/cme/kits/${KM1}/use`, { atendimento: cA.body?.protocolo });
  check('kit usado no paciente: rastreia carga e atendimento', uso.body?.situacao === 'em_uso' && uso.body.uso?.paciente === 'Elisa Auditoria Teste'
        && uso.body.esterilizacao?.carga === cg1.body?.codigo, uso.body);
  check('kit em uso não vai para outro paciente → 422', (await call('recepcao', 'POST', `/api/v1/cme/kits/${KM1}/use`, { atendimento: cA.body?.protocolo })).body?.erro?.codigo === 'KIT_NAO_ESTERIL');
  const dev = await call('recepcao', 'POST', `/api/v1/cme/kits/${KM1}/return`, {});
  check('devolução: kit volta a sujo e o histórico guarda o uso', dev.body?.situacao === 'sujo' && dev.body.historico?.[0]?.atendimento === cA.body?.protocolo
        && dev.body.historico[0].carga === cg1.body?.codigo, dev.body?.historico);
  const ven = await pool.connect();
  await ven.query('BEGIN'); await ven.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  await ven.query(`UPDATE sterilization_load_items SET expires_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 1 WHERE load_id = $1 AND kit_id = $2`, [cg1.body?.id, KB1]);
  await ven.query('COMMIT'); ven.release();
  check('kit com validade vencida não é usado → 422', (await call('recepcao', 'POST', `/api/v1/cme/kits/${KB1}/use`, { atendimento: cA.body?.protocolo })).body?.erro?.codigo === 'KIT_VENCIDO');
  const p0 = (await call('recepcao', 'GET', '/api/v1/cme')).body;
  check('painel: vencido, disponível, biológico pendente e falha no mês', p0?.resumo?.vencidos === 1 && p0.resumo.disponiveis === 1 && p0.resumo.biologico_pendente === 1
        && p0.resumo.falhas_30_dias === 1 && p0.kits.find((k: any) => k.id === KB1)?.situacao === 'vencido', p0?.resumo);
  const bio = await call('recepcao', 'POST', `/api/v1/cme/loads/${cg1.body?.id}/biological`, { resultado: 'positivo', observacao: 'Crescimento em 24 h' });
  check('biológico positivo: carga recolhida, kits guardados (inclusive o vencido) voltam a sujo, paciente exposto vira notificação de segurança',
        bio.body?.situacao === 'recolhida' && [...bio.body.kits_recolhidos].sort().join() === 'CX-MAMA-02,PCT-BIOP-01' && bio.body.notificacoes_seguranca.length === 1, bio.body);
  const evCme = ((await call('admin', 'GET', '/api/v1/safety-events?situacao=abertos&categoria=infeccao')).body?.eventos ?? [])
    .find((e: any) => e.codigo === bio.body?.notificacoes_seguranca?.[0]);
  check('notificação aberta para o paciente, ligada ao atendimento', evCme?.paciente?.nome === 'Elisa Auditoria Teste' && evCme.atendimento === cA.body?.protocolo
        && evCme.tipo === 'incidente_sem_dano' && /CX-MAMA-01/.test(evCme.descricao), evCme);
  check('biológico duas vezes → 409', (await call('recepcao', 'POST', `/api/v1/cme/loads/${cg1.body?.id}/biological`, { resultado: 'negativo' })).status === 409);
  check('kits recolhidos são reprocessados em nova carga (peróxido: 90 dias)', (await call('recepcao', 'POST', '/api/v1/cme/loads', { esterilizador: 'Autoclave 1', metodo: 'peroxido', kits: [KB1, KM2] })).body?.validade_dias === 90);
  check('kit em esterilização não é desativado → 422', (await call('recepcao', 'PATCH', `/api/v1/cme/kits/${KB1}`, { ativo: false })).body?.erro?.codigo === 'KIT_EM_CIRCULACAO');
  const audCg = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${cg1.body?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria da carga', audCg.join() === 'abertura,liberacao,recolhimento', audCg);

  section('11s. Anatomia patológica: coleta, laudo, comunicação e prazos de 30 e 60 dias');
  const agoraMenos = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const baseAp = { material: 'biopsia', topografia: 'Mama esquerda, QSE', lateralidade: 'esquerda', laboratorio: 'Lab. Patologia Central' };
  check('coleta sem atendimento nem CPF → 400', (await call('recepcao', 'POST', '/api/v1/pathology', { ...baseAp, coletado_em: agoraMenos(60) })).status === 400);
  check('coleta no futuro → 422', (await call('recepcao', 'POST', '/api/v1/pathology', { ...baseAp, atendimento: cA.body?.protocolo,
        coletado_em: new Date(Date.now() + 3 * 3600_000).toISOString() })).body?.erro?.codigo === 'DATA_FUTURA');
  check('fixação antes da coleta → 422', (await call('recepcao', 'POST', '/api/v1/pathology', { ...baseAp, atendimento: cA.body?.protocolo,
        coletado_em: agoraMenos(60), fixacao_em: agoraMenos(90) })).body?.erro?.codigo === 'FIXACAO_ANTES_DA_COLETA');
  const xp1 = await call('recepcao', 'POST', '/api/v1/pathology', { ...baseAp, atendimento: cA.body?.protocolo.toLowerCase(), frascos: 2,
                                                                     coletado_em: agoraMenos(120), fixacao_em: agoraMenos(90) });
  check('coleta registrada: código AP, paciente do atendimento, isquemia fria e prazo de 30 dias', xp1.status === 201 && /^AP-\d{4}-\d{6}$/.test(xp1.body.codigo)
        && xp1.body.paciente.nome === 'Elisa Auditoria Teste' && xp1.body.isquemia_fria_min === 30 && !xp1.body.isquemia_acima_1h
        && xp1.body.prazo_laudo === addD(xp1.body.coleta?.dia, 30) && xp1.body.situacao === 'coletado', xp1.body);
  const xp2 = await call('recepcao', 'POST', '/api/v1/pathology', { ...baseAp, material: 'peca_cirurgica', topografia: 'Mama esquerda (mastectomia)',
                                                                     atendimento: cA.body?.protocolo, coletado_em: agoraMenos(180), fixacao_em: agoraMenos(60) });
  check('peça com 2 h até o formol: isquemia acima de 1 h', xp2.body?.isquemia_fria_min === 120 && xp2.body.isquemia_acima_1h, xp2.body);
  const envAp = await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/send`, {});
  check('enviado ao laboratório', envAp.body?.situacao === 'enviado' && !!envAp.body.envio?.por, envAp.body);
  check('envio repetido → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/send`, {})).body?.erro?.codigo === 'EXAME_JA_ENVIADO');
  check('comunicar sem laudo → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/communicate`, { comunicado_a: 'Dra. Ana' })).body?.erro?.codigo === 'SEM_LAUDO');
  const laudoAp = { data_laudo: today(), numero_laudo: 'LP-26-4411', diagnostico: 'Carcinoma invasivo de tipo não especial, grau histológico 2', maligno: true };
  check('maligno sem CID → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/result`, laudoAp)).body?.erro?.codigo === 'CID_OBRIGATORIO');
  check('laudo com data futura → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/result`, { ...laudoAp, cid10: 'C50.2', data_laudo: addD(today(), 1) })).body?.erro?.codigo === 'DATA_FUTURA');
  check('CID inválido → 400', (await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/result`, { ...laudoAp, cid10: 'mama' })).status === 400);
  const resAp = await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/result`, { ...laudoAp, cid10: 'c50.2', morfologia: '8500/3' });
  check('laudo maligno da biópsia inicia o prazo de 60 dias', resAp.body?.situacao === 'laudado' && resAp.body.resultado?.cid10 === 'C50.2'
        && resAp.body.resultado.diagnostico_inicial && resAp.body.resultado.no_prazo && resAp.body.prazo_tratamento?.situacao === 'aguardando'
        && resAp.body.prazo_tratamento.restam === 60 && resAp.body.prazo_tratamento.prazo === addD(today(), 60), resAp.body);
  check('laudo repetido → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/result`, { ...laudoAp, cid10: 'C50.2' })).body?.erro?.codigo === 'LAUDO_JA_REGISTRADO');
  const pAp = (await call('recepcao', 'GET', '/api/v1/pathology')).body;
  check('painel: maligno aguardando comunicação, peça não enviada, isquemia > 1 h e caso no prazo de 60 dias', pAp?.resumo?.malignos_nao_comunicados === 1
        && pAp.resumo.nao_enviados === 1 && pAp.resumo.isquemia_acima_1h_30_dias === 1 && pAp.resumo.tratamento_aguardando === 1
        && pAp.exames[0].id === xp1.body?.id && pAp.prazo_60_dias.some((c: any) => c.id === xp1.body?.id), pAp?.resumo);
  const comAp = await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/communicate`, { comunicado_a: 'Dra. Ana Oncologista (presencial)' });
  check('resultado comunicado ao médico', comAp.body?.situacao === 'comunicado' && comAp.body.comunicacao?.a === 'Dra. Ana Oncologista (presencial)', comAp.body);
  check('comunicar de novo → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/communicate`, { comunicado_a: 'Dra. Ana' })).body?.erro?.codigo === 'JA_COMUNICADO');
  check('benigno como diagnóstico inicial → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp2.body?.id}/result`,
        { data_laudo: today(), diagnostico: 'Tecido mamário sem neoplasia', maligno: false, diagnostico_inicial: true })).body?.erro?.codigo === 'DIAGNOSTICO_INICIAL_SEM_MALIGNIDADE');
  const resAp2 = await call('recepcao', 'POST', `/api/v1/pathology/${xp2.body?.id}/result`, { data_laudo: today(), diagnostico: 'Carcinoma residual 1,2 cm, margens livres', maligno: true, cid10: 'C50.2' });
  check('peça cirúrgica maligna não reinicia o prazo de 60 dias', resAp2.body?.situacao === 'laudado' && !resAp2.body.resultado?.diagnostico_inicial && resAp2.body.prazo_tratamento === null, resAp2.body);
  check('início de tratamento fora do prazo de 60 dias → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp2.body?.id}/treatment`,
        { iniciado_em: today(), observacao: 'Teste de recusa' })).body?.erro?.codigo === 'SEM_PRAZO_DE_TRATAMENTO');
  const apDb = await pool.connect();
  await apDb.query('BEGIN'); await apDb.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  await apDb.query(`UPDATE pathology_exams SET collected_at = collected_at - interval '85 days', fixation_at = fixation_at - interval '85 days',
                           result_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 50 WHERE id = $1`, [xp1.body?.id]);
  await apDb.query('COMMIT'); apDb.release();
  const risco = await call('recepcao', 'GET', `/api/v1/pathology/${xp1.body?.id}`);
  check('50 dias sem tratamento: em risco; laudo saiu fora dos 30 dias', risco.body?.prazo_tratamento?.situacao === 'em_risco' && risco.body.prazo_tratamento.restam === 10
        // logo depois da meia-noite a coleta "2 h atrás" cai no dia anterior: os dias até o laudo contam a partir dela
        && risco.body.resultado?.dias_ate_laudo === 35 + Math.round((Date.parse(today()) - Date.parse(xp1.body?.coleta?.dia)) / 864e5)
        && risco.body.resultado.no_prazo === false, risco.body);
  const pAp2 = (await call('recepcao', 'GET', '/api/v1/pathology')).body;
  check('painel: caso em risco e laudos no prazo abaixo de 100%', pAp2?.resumo?.tratamento_em_risco === 1 && pAp2.resumo.laudos_no_prazo_pct < 100
        && pAp2.prazo_60_dias[0]?.id === xp1.body?.id, pAp2?.resumo);
  check('início antes do laudo → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/treatment`,
        { iniciado_em: addD(today(), -60), observacao: 'Quimioterapia em outro serviço' })).body?.erro?.codigo === 'INICIO_ANTES_DO_LAUDO');
  const trAp = await call('recepcao', 'POST', `/api/v1/pathology/${xp1.body?.id}/treatment`, { iniciado_em: addD(today(), -2), observacao: 'Quimioterapia neoadjuvante em outro serviço' });
  check('início informado: tratamento em 48 dias, no prazo', trAp.body?.prazo_tratamento?.situacao === 'iniciado_no_prazo' && trAp.body.prazo_tratamento.dias === 48
        && trAp.body.prazo_tratamento.origem_inicio === 'informado', trAp.body?.prazo_tratamento);
  const ciDb = await pool.connect();   // a infusão realizada de teste está no futuro: traz para agora (tratamento só conta se já ocorreu)
  await ciDb.query('BEGIN'); await ciDb.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  await ciDb.query(`UPDATE appointments SET end_at = now() - interval '1 minute' + (end_at - start_at), start_at = now() - interval '1 minute' WHERE id = $1`, [ci.body?.id]);
  await ciDb.query('COMMIT'); ciDb.release();
  const xp3 = await call('recepcao', 'POST', '/api/v1/pathology', { ...baseAp, atendimento: ci.body?.protocolo, topografia: 'Cólon sigmoide', lateralidade: 'nao_se_aplica',
                                                                     coletado_em: agoraMenos(30) });
  const resAp3 = await call('recepcao', 'POST', `/api/v1/pathology/${xp3.body?.id}/result`, { data_laudo: today(), diagnostico: 'Adenocarcinoma moderadamente diferenciado', maligno: true, cid10: 'C18.7' });
  check('tratamento detectado pela infusão realizada do paciente', resAp3.body?.prazo_tratamento?.origem_inicio === 'atendimento'
        && resAp3.body.prazo_tratamento.situacao === 'iniciado_no_prazo', resAp3.body?.prazo_tratamento);
  const xp4 = await call('recepcao', 'POST', '/api/v1/pathology', { ...baseAp, paciente_cpf: '17320508052', coletado_em: agoraMenos(10) });
  check('CPF de paciente inexistente → 404', xp4.body?.erro?.codigo === 'PACIENTE_NAO_ENCONTRADO');
  const xp5 = await call('recepcao', 'POST', '/api/v1/pathology', { ...baseAp, atendimento: cA.body?.protocolo, exame: 'citologia', material: 'puncao', coletado_em: agoraMenos(10) });
  check('cancelamento sem motivo → 400', (await call('recepcao', 'POST', `/api/v1/pathology/${xp5.body?.id}/cancel`, {})).status === 400);
  check('amostra cancelada com motivo', (await call('recepcao', 'POST', `/api/v1/pathology/${xp5.body?.id}/cancel`, { motivo: 'Frasco chegou sem identificação' })).body?.situacao === 'cancelado');
  check('exame laudado não é cancelado → 422', (await call('recepcao', 'POST', `/api/v1/pathology/${xp2.body?.id}/cancel`, { motivo: 'Teste de recusa' })).body?.erro?.codigo === 'EXAME_NAO_CANCELAVEL');
  check('busca por código', (await call('recepcao', 'GET', `/api/v1/pathology?situacao=todos&busca=${xp5.body?.codigo}`)).body?.exames?.length === 1);
  const audAp = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${xp1.body?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria do exame', audAp.join() === 'coleta,envio,laudo,comunicacao,inicio_tratamento', audAp);

  section('11t. Agência transfusional: tipagem, compatibilidade, prova cruzada, conferência à beira do leito e reação');
  const BU = (n: number) => `45000000-0000-4000-8000-00000000000${n}`;
  const stBase = { atendimento: cA.body?.protocolo, componente: 'hemacias', quantidade: 2, urgencia: 'urgente', indicacao: 'Anemia sintomática pós-quimioterapia', exame: 'Hb 6,9 g/dL' };
  check('sem tipagem fora da emergência → 422', (await call('recepcao', 'POST', '/api/v1/blood-bank/requests', stBase)).body?.erro?.codigo === 'TIPAGEM_OBRIGATORIA');
  check('ABO sem Rh → 400', (await call('recepcao', 'POST', '/api/v1/blood-bank/requests', { ...stBase, abo: 'A' })).status === 400);
  const st1 = await call('recepcao', 'POST', '/api/v1/blood-bank/requests', { ...stBase, abo: 'A', rh: 'pos', irradiada: true });
  check('solicitação aberta: código ST, tipagem e 2 bolsas a reservar', st1.status === 201 && /^ST-\d{4}-\d{6}$/.test(st1.body.codigo) && st1.body.tipagem === 'A+'
        && st1.body.faltam_reservar === 2 && st1.body.paciente.nome === 'Elisa Auditoria Teste', st1.body);
  check('tipagem diferente da anterior → 422', (await call('recepcao', 'POST', '/api/v1/blood-bank/requests', { ...stBase, abo: 'B', rh: 'pos' })).body?.erro?.codigo === 'TIPAGEM_DIVERGENTE');
  const rsv = (sid: string, body: any) => call('recepcao', 'POST', `/api/v1/blood-bank/requests/${sid}/reserve`, body);
  check('hemácias sem prova cruzada → 422', (await rsv(st1.body?.id, { bolsas: [BU(3)] })).body?.erro?.codigo === 'PROVA_CRUZADA_OBRIGATORIA');
  check('prova cruzada dispensada fora da emergência → 422', (await rsv(st1.body?.id, { bolsas: [BU(3)], prova_cruzada: 'dispensada' })).body?.erro?.codigo === 'PROVA_CRUZADA_OBRIGATORIA');
  check('B+ para paciente A+ → ABO incompatível', (await rsv(st1.body?.id, { bolsas: [BU(4)], prova_cruzada: 'compativel' })).body?.erro?.codigo === 'ABO_INCOMPATIVEL');
  check('paciente exige irradiada → bolsa comum recusada', (await rsv(st1.body?.id, { bolsas: [BU(2)], prova_cruzada: 'compativel' })).body?.erro?.codigo === 'BOLSA_NAO_IRRADIADA');
  check('plaquetas numa solicitação de hemácias → 422', (await rsv(st1.body?.id, { bolsas: [BU(5)], prova_cruzada: 'compativel' })).body?.erro?.codigo === 'COMPONENTE_DIFERENTE');
  const r1 = await rsv(st1.body?.id, { bolsas: [BU(3)], prova_cruzada: 'compativel' });
  check('A+ irradiada reservada com prova cruzada compatível', r1.body?.reservadas === 1 && r1.body.transfusoes[0]?.prova_cruzada === 'compativel', r1.body);
  check('reservar além da quantidade → 422', (await rsv(st1.body?.id, { bolsas: [BU(1), BU(2)], prova_cruzada: 'compativel' })).body?.erro?.codigo === 'QUANTIDADE_EXCEDIDA');
  check('bolsa já reservada → 422', (await rsv(st1.body?.id, { bolsas: [BU(3)], prova_cruzada: 'compativel' })).body?.erro?.codigo === 'BOLSA_INDISPONIVEL');
  const r2 = await rsv(st1.body?.id, { bolsas: [BU(1)], prova_cruzada: 'compativel' });
  check('O- é compatível com A+', r2.body?.reservadas === 2 && r2.body.faltam_reservar === 0, r2.body);
  const tA = r2.body?.transfusoes?.find((t: any) => t.bolsa === 'HC-26-100003')?.id, tO = r2.body?.transfusoes?.find((t: any) => t.bolsa === 'HC-26-100001')?.id;
  const trf = (tid: string, acao: string, body: any) => call('recepcao', 'POST', `/api/v1/blood-bank/transfusions/${tid}/${acao}`, body);
  check('número da bolsa não confere à beira do leito → 422', (await trf(tA, 'start', { bolsa: 'HC-26-100001', sinais_vitais: 'PA 120x80, FC 88, T 36,5' })).body?.erro?.codigo === 'CONFERENCIA_DIVERGENTE');
  const iniA = await trf(tA, 'start', { bolsa: 'hc-26-100003', sinais_vitais: 'PA 120x80, FC 88, T 36,5' });
  check('transfusão instalada após conferência', iniA.body?.transfusoes?.find((t: any) => t.id === tA)?.situacao === 'em_andamento', iniA.body);
  check('instalar de novo → 422', (await trf(tA, 'start', { bolsa: 'HC-26-100003', sinais_vitais: 'PA 120x80' })).body?.erro?.codigo === 'TRANSFUSAO_JA_INICIADA');
  check('cancelar com transfusão iniciada → 422', (await call('recepcao', 'POST', `/api/v1/blood-bank/requests/${st1.body?.id}/cancel`, { motivo: 'Teste de recusa' })).body?.erro?.codigo === 'TRANSFUSAO_INICIADA');
  const fimA = await trf(tA, 'finish', { sinais_vitais: 'PA 118x76, FC 84, T 36,6' });
  check('primeira bolsa concluída; solicitação segue aberta', fimA.body?.transfundidas === 1 && fimA.body.situacao === 'aberta' && fimA.body.notificacao_seguranca === null, fimA.body);
  const devO = await trf(tO, 'return', { motivo: 'Paciente com febre antes da instalação' });
  check('bolsa reservada devolvida volta ao estoque', devO.body?.reservadas === 1 && devO.body.faltam_reservar === 1, devO.body);
  const r3 = await rsv(st1.body?.id, { bolsas: [BU(1)], prova_cruzada: 'compativel' });
  const tO2 = r3.body?.transfusoes?.find((t: any) => t.bolsa === 'HC-26-100001' && t.situacao === 'reservada')?.id;
  check('a mesma bolsa pode ser reservada de novo depois da devolução', !!tO2, r3.body);
  await trf(tO2, 'start', { bolsa: 'HC-26-100001', sinais_vitais: 'PA 120x80, FC 90, T 36,8' });
  check('reação sem tipo → 400', (await trf(tO2, 'finish', { sinais_vitais: 'PA 110x70, FC 110, T 38,4', reacao: true })).status === 400);
  const reac = await trf(tO2, 'finish', { sinais_vitais: 'PA 110x70, FC 110, T 38,4', reacao: true, tipo_reacao: 'febril_nao_hemolitica', gravidade: 'leve',
                                          descricao: 'Febre 38,4 e calafrios aos 20 minutos', interrompida: true });
  check('reação: transfusão interrompida, notificação gerada, solicitação concluída', reac.body?.situacao === 'concluida' && /^EV-/.test(reac.body.notificacao_seguranca ?? '')
        && reac.body.transfusoes.find((t: any) => t.id === tO2)?.situacao === 'interrompida', reac.body);
  const evT = ((await call('admin', 'GET', '/api/v1/safety-events?situacao=abertos&categoria=transfusao')).body?.eventos ?? []).find((e: any) => e.codigo === reac.body?.notificacao_seguranca);
  check('hemovigilância: evento adverso leve do paciente na Segurança do Paciente', evT?.paciente?.nome === 'Elisa Auditoria Teste' && evT.tipo === 'evento_adverso'
        && evT.dano === 'leve' && /HC-26-100001/.test(evT.descricao), evT);
  check('solicitação concluída não recebe reserva → 422', (await rsv(st1.body?.id, { bolsas: [BU(2)], prova_cruzada: 'compativel' })).body?.erro?.codigo === 'SOLICITACAO_ENCERRADA');
  const st2 = await call('recepcao', 'POST', '/api/v1/blood-bank/requests', { ...stBase, quantidade: 1, urgencia: 'emergencia', indicacao: 'Sangramento ativo com instabilidade' });
  check('emergência sem tipagem é aceita', st2.status === 201 && st2.body.tipagem === null, st2.body);
  check('emergência sem tipagem: só hemácias O', (await rsv(st2.body?.id, { bolsas: [BU(4)], prova_cruzada: 'dispensada' })).body?.erro?.codigo === 'ABO_INCOMPATIVEL');
  const r4 = await rsv(st2.body?.id, { bolsas: [BU(2)], prova_cruzada: 'dispensada' });
  check('O+ com prova cruzada dispensada, com aviso', r4.body?.transfusoes?.[0]?.prova_cruzada === 'dispensada' && r4.body.avisos?.length === 1, r4.body);
  check('bolsa vencida não é recebida → 422', (await call('recepcao', 'POST', '/api/v1/blood-bank/units', { numero: 'HC-E2E-0001', componente: 'hemacias', abo: 'O', rh: 'pos',
        volume_ml: 300, validade: new Date(Date.now() - 3600_000).toISOString(), hemocentro: 'Hemocentro Regional' })).body?.erro?.codigo === 'BOLSA_VENCIDA');
  const nb = await call('recepcao', 'POST', '/api/v1/blood-bank/units', { numero: 'hc-e2e-0001', componente: 'hemacias', abo: 'O', rh: 'pos', volume_ml: 300,
                                                                          validade: new Date(Date.now() + 20 * 864e5).toISOString(), hemocentro: 'Hemocentro Regional' });
  check('bolsa recebida', nb.status === 201 && nb.body.numero === 'HC-E2E-0001' && nb.body.tipo === 'O+' && nb.body.situacao === 'disponivel', nb.body);
  check('bolsa repetida → 409', (await call('recepcao', 'POST', '/api/v1/blood-bank/units', { numero: 'HC-E2E-0001', componente: 'hemacias', abo: 'O', rh: 'pos', volume_ml: 300,
        validade: new Date(Date.now() + 20 * 864e5).toISOString(), hemocentro: 'Hemocentro Regional' })).status === 409);
  const st4 = await call('recepcao', 'POST', '/api/v1/blood-bank/requests', { ...stBase, atendimento: ci.body?.protocolo, quantidade: 1, abo: 'O', rh: 'neg', urgencia: 'rotina' });
  check('O+ para paciente O- → Rh incompatível', (await rsv(st4.body?.id, { bolsas: [nb.body?.id], prova_cruzada: 'compativel' })).body?.erro?.codigo === 'RH_INCOMPATIVEL');
  check('solicitação cancelada com motivo', (await call('recepcao', 'POST', `/api/v1/blood-bank/requests/${st4.body?.id}/cancel`, { motivo: 'Hb de controle 8,2 g/dL' })).body?.situacao === 'cancelada');
  check('cancelar de novo → 422', (await call('recepcao', 'POST', `/api/v1/blood-bank/requests/${st4.body?.id}/cancel`, { motivo: 'Teste de recusa' })).body?.erro?.codigo === 'SOLICITACAO_ENCERRADA');
  const st5 = await call('recepcao', 'POST', '/api/v1/blood-bank/requests', { ...stBase, atendimento: ci.body?.protocolo, componente: 'plaquetas', quantidade: 1, abo: 'O', rh: 'neg',
                                                                                indicacao: 'Plaquetopenia grave pós-quimioterapia', exame: 'Plaquetas 8.000' });
  const r5 = await rsv(st5.body?.id, { bolsas: [BU(5)] });
  check('plaquetas A+ para O-: aceitas com avisos de ABO e anti-D, sem prova cruzada', r5.body?.reservadas === 1 && r5.body.avisos?.length === 2
        && r5.body.transfusoes[0].prova_cruzada === 'nao_aplicavel', r5.body);
  check('bolsa descartada com motivo', (await call('recepcao', 'POST', `/api/v1/blood-bank/units/${BU(6)}/discard`, { motivo: 'Grumos na inspeção visual' })).body?.situacao === 'descartada');
  check('bolsa reservada não é descartada → 422', (await call('recepcao', 'POST', `/api/v1/blood-bank/units/${BU(5)}/discard`, { motivo: 'Teste de recusa' })).body?.erro?.codigo === 'BOLSA_NAO_DESCARTAVEL');
  const pBB = (await call('recepcao', 'GET', '/api/v1/blood-bank')).body;
  check('painel: estoque por tipo, reservas, reação e descarte no mês', pBB?.estoque?.hemacias?.['O+'] === 1 && pBB.estoque.hemacias['B+'] === 1 && pBB.estoque.hemacias['O-'] === 0
        && pBB.resumo.reservadas === 2 && pBB.resumo.reacoes_30_dias === 1 && pBB.resumo.descartes_30_dias === 1 && pBB.resumo.emergencias_abertas === 1
        && pBB.solicitacoes[0]?.urgencia === 'emergencia', { estoque: pBB?.estoque?.hemacias, resumo: pBB?.resumo });
  const audSt = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${st1.body?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria da solicitação', audSt.join() === 'solicitacao,reserva,reserva,inicio_transfusao,fim_transfusao,devolucao,reserva,inicio_transfusao,reacao_transfusional', audSt);

  section('11u. Pronto-atendimento: classificação de risco, neutropenia febril, sepse, antibiótico em 60 min e desfecho');
  const pa = (id: string, acao: string, body: any = {}) => call('recepcao', 'POST', `/api/v1/emergency/${id}/${acao}`, body);
  check('chegada sem identificação → 400', (await call('recepcao', 'POST', '/api/v1/emergency', { paciente: {}, queixa: 'Febre' })).status === 400);
  check('CPF sem cadastro e sem nome → 404', (await call('recepcao', 'POST', '/api/v1/emergency', { paciente: { cpf: '17320508052' }, queixa: 'Febre' })).body?.erro?.codigo === 'PACIENTE_NAO_ENCONTRADO');
  const paM = await call('recepcao', 'POST', '/api/v1/emergency', { paciente: { prontuario: xp3.body?.paciente?.prontuario }, queixa: 'Febre e calafrios desde a madrugada' });
  check('chegada: código PA, aguardando triagem', paM.status === 201 && /^PA-\d{4}-\d{6}$/.test(paM.body.codigo) && paM.body.situacao === 'aguardando_triagem'
        && paM.body.paciente.nome === xp3.body?.paciente?.nome, paM.body);
  check('paciente já no PA → 409', (await call('recepcao', 'POST', '/api/v1/emergency', { paciente: { prontuario: xp3.body?.paciente?.prontuario }, queixa: 'Febre' })).body?.erro?.codigo === 'PASSAGEM_ABERTA');
  const paR = await call('recepcao', 'POST', '/api/v1/emergency', { paciente: { cpf: '17320508052', nome: 'Rui Urgência Teste', data_nascimento: '1958-03-02' },
                                                                    queixa: 'Prostração e falta de ar', chegada: 'samu' });
  check('cadastro de urgência de paciente novo', paR.status === 201 && paR.body.paciente.nome === 'Rui Urgência Teste' && /^PR-/.test(paR.body.paciente.prontuario ?? ''), paR.body);
  check('médico não chama antes da triagem → 422', (await pa(paM.body?.id, 'call')).body?.erro?.codigo === 'TRIAGEM_PENDENTE');
  const trM = await pa(paM.body?.id, 'triage', { cor: 'verde', temperatura: 38.3, fc: 112, fr: 18, pas: 118, pad: 70, spo2: 96, dor: 2 });
  check('febre com quimioterapia recente (da agenda): neutropenia febril, eleva a laranja, antibiótico em 60 min', trM.body?.cor === 'laranja'
        && trM.body.triagem.cor_enfermagem === 'verde' && trM.body.alertas.neutropenia_febril && trM.body.triagem.ultima_quimio === today()
        && trM.body.antibiotico?.exigido && trM.body.meta_min === 10 && trM.body.triagem.motivos_elevacao.length === 1, trM.body);
  const trR = await pa(paR.body?.id, 'triage', { cor: 'azul', temperatura: 36.9, fr: 26, pas: 96, spo2: 93, alteracao_consciencia: false });
  check('qSOFA 2: alerta de sepse, eleva a laranja', trR.body?.cor === 'laranja' && trR.body.alertas.sepse && !trR.body.alertas.neutropenia_febril, trR.body);
  const paE = await call('recepcao', 'POST', '/api/v1/emergency', { paciente: { prontuario: xp1.body?.paciente?.prontuario }, queixa: 'Dor lombar intensa' });
  const trE = await pa(paE.body?.id, 'triage', { cor: 'verde', temperatura: 36.5, dor: 8 });
  check('dor 8: no mínimo amarelo; febre sem quimio não alerta', trE.body?.cor === 'amarelo' && !trE.body.alertas.neutropenia_febril && trE.body.antibiotico === null, trE.body);
  check('vermelho da enfermagem nunca é rebaixado', (await pa(paE.body?.id, 'triage', { cor: 'vermelho', dor: 0 })).body?.cor === 'vermelho');
  await pa(paE.body?.id, 'triage', { cor: 'verde', temperatura: 36.5, dor: 8 });
  const pPa = (await call('recepcao', 'GET', '/api/v1/emergency')).body;
  check('fila por cor e chegada; 2 antibióticos pendentes', pPa?.fila?.map((v: any) => v.id).join() === [paM.body?.id, paR.body?.id, paE.body?.id].join()
        && pPa.resumo.antibiotico_pendente === 2 && pPa.resumo.aguardando_medico === 3, pPa?.resumo);
  const paDb = await pool.connect();
  await paDb.query('BEGIN'); await paDb.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  await paDb.query(`UPDATE emergency_visits SET arrived_at = arrived_at - interval '90 minutes' WHERE id = $1`, [paM.body?.id]);
  await paDb.query('COMMIT'); paDb.release();
  const atrasM = await call('recepcao', 'GET', `/api/v1/emergency/${paM.body?.id}`);
  check('90 min sem antibiótico nem médico: atrasado e acima da meta', atrasM.body?.antibiotico?.atrasado && atrasM.body.acima_da_meta && atrasM.body.espera_min >= 90, atrasM.body);
  check('painel: antibiótico atrasado e paciente acima da meta', (await call('recepcao', 'GET', '/api/v1/emergency')).body?.resumo?.antibiotico_atrasado === 1);
  const chM = await pa(paM.body?.id, 'call', { profissional_id: DRA_ANA });
  check('chamado pelo médico: porta-médico fora da meta', chM.body?.situacao === 'em_atendimento' && chM.body.porta_medico_min >= 90 && chM.body.acima_da_meta && !!chM.body.atendimento?.medico, chM.body);
  check('chamar de novo → 422', (await pa(paM.body?.id, 'call')).body?.erro?.codigo === 'PACIENTE_JA_CHAMADO');
  check('alta sem antibiótico nem motivo → 422', (await pa(paM.body?.id, 'outcome', { desfecho: 'alta' })).body?.erro?.codigo === 'ANTIBIOTICO_PENDENTE');
  const atbM = await pa(paM.body?.id, 'antibiotic');
  check('antibiótico registrado fora dos 60 min', atbM.body?.antibiotico?.porta_antibiotico_min >= 90 && atbM.body.antibiotico.no_prazo === false, atbM.body?.antibiotico);
  check('antibiótico duas vezes → 409', (await pa(paM.body?.id, 'antibiotic')).status === 409);
  check('em observação', (await pa(paM.body?.id, 'observation')).body?.situacao === 'em_observacao');
  check('retriagem na observação mantém a situação', (await pa(paM.body?.id, 'triage', { cor: 'amarelo', temperatura: 37.2, fc: 92 })).body?.situacao === 'em_observacao');
  const fimM = await pa(paM.body?.id, 'outcome', { desfecho: 'internacao', observacao: 'Interna na enfermaria oncológica' });
  check('desfecho internação', fimM.body?.situacao === 'finalizado' && fimM.body.desfecho?.tipo === 'internacao', fimM.body);
  await pa(paR.body?.id, 'call');
  check('alta sem antibiótico com motivo é aceita', (await pa(paR.body?.id, 'outcome', { desfecho: 'alta', sem_antibiotico_motivo: 'Lactato normal e foco não infeccioso (DPOC)' })).body?.antibiotico?.sem_antibiotico_motivo?.length > 10);
  check('evasão na fila', (await pa(paE.body?.id, 'evasion', { observacao: 'Saiu sem avisar' })).body?.situacao === 'evadido');
  check('triagem de passagem encerrada → 422', (await pa(paM.body?.id, 'triage', { cor: 'verde' })).body?.erro?.codigo === 'TRIAGEM_NAO_PERMITIDA');
  const pPa2 = (await call('recepcao', 'GET', '/api/v1/emergency')).body;
  check('painel do dia: encerrados, cores, evasão e antibiótico em 60 min', pPa2?.encerrados_no_dia?.length === 3 && pPa2.resumo.por_cor_no_dia.laranja === 1
        && pPa2.resumo.evasoes_30_dias === 1 && pPa2.resumo.antibiotico_60_min_pct === 0 && pPa2.fila.length === 0, pPa2?.resumo);
  const audPa = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${paM.body?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria da passagem', audPa.join() === 'chegada,triagem,atendimento,antibiotico,observacao,retriagem,desfecho', audPa);

  section('11w. Prescrição de quimioterapia: SC, AUC, teto, cumulativa e dupla checagem da farmácia');
  const qtSlot = async (protocolo: string, tel: string, de: string, ate: string, idem: string) => {
    const r = (await avail('bot', { tipo: 'medicacao', protocolo, telefone: tel, data_inicio: de, data_fim: ate, limite: 3 })).body?.resultados?.[0];
    return call('bot', 'POST', '/api/v1/appointments', { slot_token: r?.slots?.[0]?.slot_token, paciente: { telefone: tel }, ciclo: 1 }, { 'idempotency-key': idem });
  };
  const acA = await qtSlot('AC', MARIA, weekday(12), weekday(16), 'maria-ac-1');
  const acB = await qtSlot('AC', MARIA, weekday(26), weekday(30), 'maria-ac-2');
  const qtPc = await qtSlot('PACLI_SEM', MARIA, weekday(19), weekday(23), 'maria-pacli-1');
  check('infusões agendadas para prescrever', acA.status === 201 && acB.status === 201 && qtPc.status === 201, [acA.body?.erro, acB.body?.erro, qtPc.body?.erro]);
  const prots = (await call('recepcao', 'GET', '/api/v1/chemo/protocols')).body?.protocolos ?? [];
  const pAC = prots.find((p: any) => p.codigo === 'AC'), pPac = prots.find((p: any) => p.codigo === 'PACLI_SEM');
  const doxo = pAC?.drogas?.find((d: any) => d.droga === 'Doxorrubicina'), ciclo = pAC?.drogas?.find((d: any) => d.droga === 'Ciclofosfamida');
  const pacli = pPac?.drogas?.find((d: any) => d.droga === 'Paclitaxel');
  check('protocolos com drogas e limites (doxorrubicina 450 mg/m²)', doxo?.limite_cumulativo_mg_m2 === 450 && pacli?.dose === 80, pAC);
  check('recepção não cadastra droga de protocolo → 403', (await call('recepcao', 'POST', `/api/v1/chemo/protocols/${pPac?.id}/drugs`, { droga: 'Carboplatina', dose: 2, unidade: 'AUC' })).status === 403);
  const carbo = await call('farmacia', 'POST', `/api/v1/chemo/protocols/${pPac?.id}/drugs`, { posicao: 2, droga: 'Carboplatina', dose: 2, unidade: 'AUC', infusao: 'SG 5% 250 mL em 30 min' });
  check('farmácia inclui carboplatina AUC 2 no protocolo', carbo.status === 201 && carbo.body.unidade === 'AUC', carbo.body);
  const presAC = { atendimento: acA.body?.protocolo, profissional_id: DRA_ANA, peso: 70, altura: 170, sexo: 'F', idade: 52 };
  check('prescritor que não é médico ativo → 422', (await call('recepcao', 'POST', '/api/v1/chemo/prescriptions', { ...presAC, profissional_id: '30000000-0000-4000-8000-0000000000ff' })).body?.erro?.codigo === 'PRESCRITOR_INVALIDO');
  check('atendimento que não é infusão → 422', (await call('recepcao', 'POST', '/api/v1/chemo/calculate', { ...presAC, atendimento: cA.body?.protocolo })).body?.erro?.codigo === 'ATENDIMENTO_SEM_PROTOCOLO');
  const q1 = await call('recepcao', 'POST', '/api/v1/chemo/prescriptions', presAC);
  const q1d = q1.body?.itens?.find((i: any) => i.droga === 'Doxorrubicina'), q1c = q1.body?.itens?.find((i: any) => i.droga === 'Ciclofosfamida');
  check('AC: SC de Mosteller 1,82 m²; doxorrubicina 109,2 mg; ciclofosfamida 1092 mg; cumulativa 60 mg/m²', q1.status === 201 && /^PQ-\d{4}-\d{6}$/.test(q1.body.codigo)
        && q1.body.sc === 1.82 && q1d?.final === 109.2 && q1c?.final === 1092 && q1d?.cumulativa_mg_m2 === 60 && q1.body.situacao === 'prescrita', q1.body);
  check('segunda prescrição no mesmo atendimento → 409', (await call('recepcao', 'POST', '/api/v1/chemo/prescriptions', presAC)).status === 409);
  check('validação farmacêutica direta com prescrição pendente → 422', (await call('farmacia', 'PATCH', `/api/v1/appointments/${acA.body?.id}/pharma-validation`, { status: 'validado' })).body?.erro?.codigo === 'PRESCRICAO_PENDENTE');
  check('recepção não valida prescrição → 403', (await call('recepcao', 'POST', `/api/v1/chemo/prescriptions/${q1.body?.id}/validate`, {})).status === 403);
  const v1 = await call('farmacia', 'POST', `/api/v1/chemo/prescriptions/${q1.body?.id}/validate`, {});
  const ag1 = await call('recepcao', 'GET', `/api/v1/appointments/${acA.body?.id}`);
  check('farmácia valida: prescrição validada e validação farmacêutica do agendamento feita', v1.body?.situacao === 'validada' && ag1.body?.validacao_farmaceutica === 'validado', [v1.body, ag1.body?.validacao_farmaceutica]);
  await call('farmacia', 'PATCH', `/api/v1/chemo/protocol-drugs/${doxo?.id}`, { limite_cumulativo_mg_m2: 100 });
  const presB = { ...presAC, atendimento: acB.body?.protocolo, peso: 62, reducoes: { [ciclo?.id]: 25 } };
  const q2x = await call('recepcao', 'POST', '/api/v1/chemo/prescriptions', presB);
  check('dose cumulativa acima do limite sem ciência do médico → 422', q2x.body?.erro?.codigo === 'DOSE_CUMULATIVA_EXCEDIDA', q2x.body);
  const q2 = await call('recepcao', 'POST', '/api/v1/chemo/prescriptions', { ...presB, ciencia_cumulativa: 'Ciente; ecocardiograma com FEVE 62% em 01/12' });
  const q2c = q2.body?.itens?.find((i: any) => i.droga === 'Ciclofosfamida');
  check('com ciência: alertas de cumulativa, peso (>10%) e redução de 25% aplicada', q2.status === 201 && q2.body.alertas.some((a: string) => /cumulativa/.test(a))
        && q2.body.alertas.some((a: string) => /Peso variou/.test(a)) && q2c?.reducao_pct === 25 && q2c.final === Math.round(q2c.calculada * 0.75 * 10) / 10
        && !!q2.body.ciencia_cumulativa, q2.body);
  await call('farmacia', 'PATCH', `/api/v1/chemo/protocol-drugs/${doxo?.id}`, { limite_cumulativo_mg_m2: 450 });
  const presP = { atendimento: qtPc.body?.protocolo, profissional_id: DRA_ANA, peso: 60, altura: 160, sexo: 'F', idade: 60 };
  check('AUC sem creatinina → 422', (await call('farmacia', 'POST', '/api/v1/chemo/calculate', presP)).body?.erro?.codigo === 'CREATININA_OBRIGATORIA');
  await call('farmacia', 'PATCH', `/api/v1/chemo/protocol-drugs/${pacli?.id}`, { dose_maxima_mg: 100 });
  const q3 = await call('farmacia', 'POST', '/api/v1/chemo/prescriptions', { ...presP, creatinina: 1.0 });
  const q3c = q3.body?.itens?.find((i: any) => i.droga === 'Carboplatina'), q3p = q3.body?.itens?.find((i: any) => i.droga === 'Paclitaxel');
  check('Calvert com Cockcroft-Gault (ClCr 56,7): carboplatina 163,4 mg; paclitaxel limitado a 100 mg', q3.body?.clcr === 56.7 && q3c?.final === 163.4
        && q3p?.calculada === 130.4 && q3p.final === 100 && q3p.limitada, q3.body);
  await call('farmacia', 'PATCH', `/api/v1/chemo/protocol-drugs/${pacli?.id}`, { dose_maxima_mg: null });
  check('quem registrou não valida (dupla checagem) → 422', (await call('farmacia', 'POST', `/api/v1/chemo/prescriptions/${q3.body?.id}/validate`, {})).body?.erro?.codigo === 'MESMO_RESPONSAVEL');
  const qtDv = await call('admin', 'POST', `/api/v1/chemo/prescriptions/${q3.body?.id}/return`, { motivo: 'Confirmar creatinina do dia' });
  const ag3 = await call('recepcao', 'GET', `/api/v1/appointments/${qtPc.body?.id}`);
  check('devolvida: validação farmacêutica do agendamento reprovada', qtDv.body?.situacao === 'devolvida' && ag3.body?.validacao_farmaceutica === 'reprovado', [qtDv.body?.devolucao, ag3.body?.validacao_farmaceutica]);
  const q3b = await call('farmacia', 'POST', '/api/v1/chemo/prescriptions', { ...presP, creatinina: 0.8 });
  check('depois da devolução, nova prescrição no mesmo atendimento', q3b.status === 201 && q3b.body.clcr === 70.8, q3b.body);
  const big = await call('recepcao', 'POST', '/api/v1/chemo/calculate', { ...presP, creatinina: 1.0, peso: 120, altura: 190, limitar_sc: true });
  check('SC limitada a 2,00 m² (real 2,52) com alerta', big.body?.sc === 2 && big.body.sc_real === 2.52 && big.body.alertas.some((a: string) => /limitada a 2,00/.test(a)), big.body);
  const qtSus = await call('recepcao', 'POST', `/api/v1/chemo/prescriptions/${q1.body?.id}/suspend`, { motivo: 'Neutropenia: adiar o ciclo' });
  const ag1b = await call('recepcao', 'GET', `/api/v1/appointments/${acA.body?.id}`);
  check('suspensa: agendamento volta a aguardar a farmácia', qtSus.body?.situacao === 'suspensa' && ag1b.body?.validacao_farmaceutica === 'pendente', [qtSus.body?.suspensao, ag1b.body?.validacao_farmaceutica]);
  check('suspender de novo → 422', (await call('recepcao', 'POST', `/api/v1/chemo/prescriptions/${q1.body?.id}/suspend`, { motivo: 'Teste de recusa' })).body?.erro?.codigo === 'PRESCRICAO_NAO_ATIVA');
  const pQt = (await call('farmacia', 'GET', '/api/v1/chemo?dias=30')).body;
  check('painel: aguardando validação (com alerta) e infusão sem prescrição', pQt?.resumo?.aguardando_validacao === 2 && pQt.resumo.com_alerta >= 1
        && pQt.sem_prescricao.some((a: any) => a.id === acA.body?.id) && pQt.resumo.devolvidas_30_dias === 1, pQt?.resumo);
  const audQ = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${q1.body?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria da prescrição', audQ.join() === 'prescricao,validacao,suspensao', audQ);

  section('11x. Enfermagem: sinais vitais, checagem à beira do leito com dupla conferência, reações e extravasamento');
  const en_ENF = '30000000-0000-4000-8000-000000000006', en_FARM = '30000000-0000-4000-8000-000000000007';
  const en_qn = await call('recepcao', 'POST', '/api/v1/chemo/prescriptions', presAC);
  await call('farmacia', 'POST', `/api/v1/chemo/prescriptions/${en_qn.body?.id}/validate`, {});
  const en_nDoxo = en_qn.body?.itens?.find((i: any) => i.droga === 'Doxorrubicina'), en_nCiclo = en_qn.body?.itens?.find((i: any) => i.droga === 'Ciclofosfamida');
  const en_chk = { paciente: true, droga: true, dose: true, via: true, tempo_infusao: true, validade: true, acesso_venoso: true };
  const en_adm = (item: any, extra: Record<string, unknown> = {}) => call('recepcao', 'POST', '/api/v1/nursing/administrations',
    { item_id: item?.id, profissional_id: en_ENF, conferente_id: en_FARM, dose_mg: item?.final, lote: 'MAN-2026-0042', checagem: en_chk, ...extra });
  check('prescrição validada com o id de cada droga', en_qn.status === 201 && !!en_nDoxo?.id && !!en_nCiclo?.id, en_qn.body?.erro);
  check('administrar antes do check-in na poltrona → 422', (await en_adm(en_nDoxo)).body?.erro?.codigo === 'ATENDIMENTO_NAO_INICIADO');
  check('sinais "durante" antes do check-in → 422', (await call('recepcao', 'POST', '/api/v1/nursing/vital-signs',
    { atendimento: acA.body?.protocolo, profissional_id: en_ENF, fase: 'durante', fc: 80 })).body?.erro?.codigo === 'FASE_INVALIDA');
  const en_ckin = await call('recepcao', 'PATCH', `/api/v1/appointments/${acA.body?.id}/status`, { status: 'em_atendimento' });
  check('check-in na poltrona (validação farmacêutica feita pela prescrição)', en_ckin.status === 200 && en_ckin.body?.status === 'em_atendimento', en_ckin.body);
  check('sem sinais pré-infusão → 422', (await en_adm(en_nDoxo)).body?.erro?.codigo === 'SINAIS_PRE_OBRIGATORIOS');
  check('aferição por quem não é enfermeiro → 422', (await call('recepcao', 'POST', '/api/v1/nursing/vital-signs',
    { atendimento: acA.body?.protocolo, profissional_id: en_FARM, fase: 'pre', fc: 80 })).body?.erro?.codigo === 'PROFISSIONAL_INVALIDO');
  const en_sv = await call('recepcao', 'POST', '/api/v1/nursing/vital-signs',
    { atendimento: acA.body?.protocolo, profissional_id: en_ENF, fase: 'pre', temperatura: 38.0, fc: 92, pas: 118, pad: 76, spo2: 97, dor: 1, peso: 75 });
  check('sinais pré com alertas de febre e de peso diferente do da prescrição (> 5%)', en_sv.status === 201 && en_sv.body.alertas.some((a: string) => /Febre 38/.test(a))
        && en_sv.body.alertas.some((a: string) => /difere mais de 5%/.test(a)), en_sv.body);
  const en_inc = await en_adm(en_nDoxo, { checagem: { ...en_chk, acesso_venoso: false } });
  check('checagem incompleta → 422 com o item que falta', en_inc.body?.erro?.codigo === 'CHECAGEM_INCOMPLETA' && /acesso venoso/.test(en_inc.body.erro.mensagem), en_inc.body);
  check('mesmo profissional administra e confere → 422', (await en_adm(en_nDoxo, { conferente_id: en_ENF })).body?.erro?.codigo === 'MESMO_RESPONSAVEL');
  check('dose do rótulo diferente da prescrita → 422', (await en_adm(en_nDoxo, { dose_mg: 100 })).body?.erro?.codigo === 'DOSE_DIVERGENTE');
  const en_a1 = await en_adm(en_nDoxo);
  check('doxorrubicina iniciada com dupla checagem (enfermeira + farmacêutico)', en_a1.status === 201 && en_a1.body.situacao === 'em_andamento'
        && en_a1.body.conferente === 'Farm. Gustavo Nunes' && en_a1.body.dose_mg === 109.2, en_a1.body);
  check('outra droga com uma em infusão → 409', (await en_adm(en_nCiclo)).body?.erro?.codigo === 'OUTRA_EM_ANDAMENTO');
  check('alta com droga em infusão → 422', (await call('recepcao', 'PATCH', `/api/v1/appointments/${acA.body?.id}/status`, { status: 'realizado' })).body?.erro?.codigo === 'ADMINISTRACAO_EM_ANDAMENTO');
  const en_ext = await call('recepcao', 'POST', '/api/v1/nursing/reactions', { atendimento: acA.body?.protocolo, profissional_id: en_ENF, tipo: 'extravasamento', grau: 2,
    descricao: 'Edema e dor no sítio de punção do antebraço', conduta: 'Infusão suspensa, aspiração, compressa fria, dexrazoxano avaliado com o médico', interromper: true });
  check('extravasamento: infusão interrompida e notificação de segurança do paciente gerada', en_ext.status === 201 && en_ext.body.infusao_interrompida
        && /^EV-\d{4}-\d{6}$/.test(en_ext.body.notificacao?.codigo ?? ''), en_ext.body);
  const en_ev = (await call('admin', 'GET', `/api/v1/safety-events/${en_ext.body?.notificacao?.id}`)).body;
  check('notificação com categoria extravasamento, evento adverso leve, ligada ao atendimento', en_ev?.categoria === 'extravasamento' && en_ev.tipo === 'evento_adverso'
        && en_ev.dano === 'leve', en_ev);
  const en_a2 = await en_adm(en_nDoxo, { observacao: 'Novo acesso venoso no membro contralateral' });
  check('droga interrompida pode recomeçar (novo acesso)', en_a2.status === 201, en_a2.body);
  const en_f2 = await call('recepcao', 'POST', `/api/v1/nursing/administrations/${en_a2.body?.id}/finish`, {});
  check('doxorrubicina concluída', en_f2.body?.situacao === 'concluida' && en_f2.body.duracao_min !== null, en_f2.body);
  check('administrar de novo a mesma droga → 409', (await en_adm(en_nDoxo)).body?.erro?.codigo === 'JA_ADMINISTRADA');
  check('concluir de novo → 422', (await call('recepcao', 'POST', `/api/v1/nursing/administrations/${en_a2.body?.id}/finish`, {})).body?.erro?.codigo === 'ADMINISTRACAO_ENCERRADA');
  const en_a3 = await en_adm(en_nCiclo);
  await call('recepcao', 'POST', `/api/v1/nursing/administrations/${en_a3.body?.id}/finish`, { observacao: 'Sem intercorrências' });
  const en_nau = await call('recepcao', 'POST', '/api/v1/nursing/reactions', { atendimento: acA.body?.protocolo, profissional_id: en_ENF, tipo: 'nausea_vomito', grau: 1,
    descricao: 'Náusea leve ao fim da infusão', conduta: 'Ondansetrona conforme prescrição' });
  check('náusea grau 1: registrada sem notificação', en_nau.status === 201 && en_nau.body.notificacao === null && !en_nau.body.infusao_interrompida, en_nau.body);
  const en_diaA = new Date(en_ckin.body?.inicio ?? acA.body?.inicio).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const en_pe = (await call('recepcao', 'GET', `/api/v1/nursing?data=${en_diaA}`)).body;
  const en_inf = en_pe?.infusoes?.find((i: any) => i.id === acA.body?.id);
  check('painel da enfermagem: 2/2 drogas, sinais pré, reações e administrações (com a interrompida)', en_inf?.drogas_concluidas === 2 && en_inf.drogas_total === 2
        && en_inf.sinais_pre && en_inf.reacoes.length === 2 && en_inf.administracoes.length === 3 && en_inf.em_infusao === null
        && en_inf.prescricao.itens.every((i: any) => i.administracao?.situacao === 'concluida') && en_pe.resumo.extravasamentos_30_dias >= 1, [en_pe?.resumo, en_inf]);
  const en_pos = await call('recepcao', 'POST', '/api/v1/nursing/vital-signs', { atendimento: acA.body?.protocolo, profissional_id: en_ENF, fase: 'pos', pas: 84, fc: 104 });
  check('sinais pós com alerta de hipotensão', en_pos.status === 201 && en_pos.body.alertas.some((a: string) => /Hipotensão/.test(a)), en_pos.body);
  const en_alta = await call('recepcao', 'PATCH', `/api/v1/appointments/${acA.body?.id}/status`, { status: 'realizado' });
  check('alta depois de concluir as drogas', en_alta.status === 200 && en_alta.body?.status === 'realizado', en_alta.body);
  const en_audA = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${en_a1.body?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria da administração', en_audA.join() === 'inicio,interrupcao', en_audA);

  section('11y. Laboratório: pedido, coleta, resultados, valor crítico comunicado, liberação por outra pessoa e uso na prescrição');
  check('recepção não carrega o catálogo → 403', (await call('recepcao', 'POST', '/api/v1/lab/analytes/default', {})).status === 403);
  const lb_cat = await call('admin', 'POST', '/api/v1/lab/analytes/default', {});
  const lb_cat2 = await call('admin', 'POST', '/api/v1/lab/analytes/default', {});
  check('catálogo padrão carregado uma vez (21 analitos, hemograma com neutrófilos crítico < 500)', lb_cat.body?.incluidos === 21 && lb_cat2.body?.incluidos === 0
        && lb_cat.body.exames.find((e: any) => e.codigo === 'HEMOGRAMA')?.analitos.find((x: any) => x.codigo === 'NEUT')?.critico_min === 500, lb_cat.body?.incluidos);
  const lb_neut = lb_cat.body?.exames?.find((e: any) => e.codigo === 'HEMOGRAMA')?.analitos.find((x: any) => x.codigo === 'NEUT');
  check('faixa de referência invertida → 422', (await call('admin', 'PATCH', `/api/v1/lab/analytes/${lb_neut?.id}`, { ref_min: 9000 })).body?.erro?.codigo === 'FAIXA_INVALIDA');
  const lb_ped = { prontuario: 'PR-000101', solicitante_id: DRA_ANA, exames: ['HEMOGRAMA', 'CREATININA'], prioridade: 'urgente' };
  check('exame fora do catálogo → 422', (await call('recepcao', 'POST', '/api/v1/lab/orders', { ...lb_ped, exames: ['HEMOGRAMA', 'TSH'] })).body?.erro?.codigo === 'EXAME_DESCONHECIDO');
  check('solicitante que não é médico → 422', (await call('recepcao', 'POST', '/api/v1/lab/orders',
    { ...lb_ped, solicitante_id: '30000000-0000-4000-8000-000000000006' })).body?.erro?.codigo === 'SOLICITANTE_INVALIDO');
  const lb_o = await call('recepcao', 'POST', '/api/v1/lab/orders', lb_ped);
  check('pedido LB urgente com 7 analitos aguardando', lb_o.status === 201 && /^LB-\d{4}-\d{6}$/.test(lb_o.body.codigo) && lb_o.body.resultados.length === 7
        && lb_o.body.situacao === 'solicitado', lb_o.body);
  const lb_id = lb_o.body?.id;
  check('resultado antes da coleta → 422', (await call('recepcao', 'POST', `/api/v1/lab/orders/${lb_id}/results`, { valores: { HB: 10 } })).body?.erro?.codigo === 'SITUACAO_INVALIDA');
  const lb_col = await call('recepcao', 'POST', `/api/v1/lab/orders/${lb_id}/collect`, {});
  check('coleta registrada com a amostra', lb_col.body?.situacao === 'coletado' && lb_col.body.coleta?.amostra === lb_o.body?.codigo, lb_col.body);
  check('analito que não é do pedido → 422', (await call('recepcao', 'POST', `/api/v1/lab/orders/${lb_id}/results`, { valores: { K: 4 } })).body?.erro?.codigo === 'ANALITO_FORA_DO_PEDIDO');
  const lb_r1 = await call('recepcao', 'POST', `/api/v1/lab/orders/${lb_id}/results`,
    { valores: { HB: 9.5, HT: 30, LEUC: 1800, NEUT: 400, PLAQ: 85000, CREAT: 1.0 } });
  const lb_s = (c: string) => lb_r1.body?.resultados?.find((x: any) => x.codigo === c)?.sinal;
  check('sinalização: neutrófilos crítico baixo, plaquetas baixas, creatinina normal', lb_s('NEUT') === 'critico_baixo' && lb_s('PLAQ') === 'baixo'
        && lb_s('CREAT') === 'normal' && lb_r1.body.criticos_pendentes === 1 && lb_r1.body.situacao === 'em_analise', lb_r1.body?.resultados);
  check('liberar sem todos os resultados → 422', (await call('farmacia', 'POST', `/api/v1/lab/orders/${lb_id}/release`, {})).body?.erro?.codigo === 'RESULTADOS_INCOMPLETOS');
  await call('recepcao', 'POST', `/api/v1/lab/orders/${lb_id}/results`, { valores: { LINF: 900 } });
  check('quem lançou não libera → 422', (await call('recepcao', 'POST', `/api/v1/lab/orders/${lb_id}/release`, {})).body?.erro?.codigo === 'MESMO_RESPONSAVEL');
  check('crítico sem comunicação não libera → 422', (await call('farmacia', 'POST', `/api/v1/lab/orders/${lb_id}/release`, {})).body?.erro?.codigo === 'CRITICO_NAO_COMUNICADO');
  const lb_rn = lb_r1.body?.resultados?.find((x: any) => x.codigo === 'NEUT')?.resultado_id, lb_rh = lb_r1.body?.resultados?.find((x: any) => x.codigo === 'HB')?.resultado_id;
  check('comunicação sem leitura de volta → 422', (await call('recepcao', 'POST', `/api/v1/lab/results/${lb_rn}/communicate`,
    { comunicado_a: 'Dra. Ana Souza (oncologista)', leitura_confirmada: false })).body?.erro?.codigo === 'LEITURA_NAO_CONFIRMADA');
  check('comunicar valor que não é crítico → 422', (await call('recepcao', 'POST', `/api/v1/lab/results/${lb_rh}/communicate`,
    { comunicado_a: 'Dra. Ana Souza', leitura_confirmada: true })).body?.erro?.codigo === 'NAO_E_CRITICO');
  const lb_com = await call('recepcao', 'POST', `/api/v1/lab/results/${lb_rn}/communicate`, { comunicado_a: 'Dra. Ana Souza (oncologista)', leitura_confirmada: true });
  check('crítico comunicado com leitura de volta', lb_com.body?.criticos_pendentes === 0
        && lb_com.body.resultados.find((x: any) => x.codigo === 'NEUT')?.comunicacao?.leitura_confirmada === true, lb_com.body);
  const lb_lib = await call('farmacia', 'POST', `/api/v1/lab/orders/${lb_id}/release`, {});
  check('laudo liberado por outra pessoa', lb_lib.body?.situacao === 'liberado' && /farmacia/.test(lb_lib.body.liberacao?.por ?? ''), lb_lib.body);
  check('laudo liberado não muda → 422', (await call('recepcao', 'POST', `/api/v1/lab/orders/${lb_id}/results`, { valores: { HB: 11 } })).body?.erro?.codigo === 'LAUDO_LIBERADO');
  const lb_calc = await call('recepcao', 'POST', '/api/v1/chemo/calculate', { atendimento: qtPc.body?.protocolo, peso: 60, altura: 160, sexo: 'F', idade: 60 });
  check('prescrição usa a creatinina liberada (ClCr 56,7) e alerta neutrófilos e plaquetas', lb_calc.body?.creatinina === 1 && lb_calc.body.creatinina_do_laboratorio
        && lb_calc.body.clcr === 56.7 && lb_calc.body.alertas.some((x: string) => /Neutrófilos 400/.test(x)) && lb_calc.body.alertas.some((x: string) => /Plaquetas 85\.000/.test(x)), lb_calc.body);
  const lb_o2 = await call('recepcao', 'POST', '/api/v1/lab/orders', { atendimento: qtPc.body?.protocolo, solicitante_id: DRA_ANA, exames: ['ELETROLITOS'] });
  const lb_can = await call('recepcao', 'POST', `/api/v1/lab/orders/${lb_o2.body?.id}/cancel`, { motivo: 'Pedido em duplicidade' });
  check('pedido ligado ao atendimento e cancelado com motivo', lb_o2.body?.atendimento === qtPc.body?.protocolo && lb_can.body?.situacao === 'cancelado', lb_can.body);
  check('cancelar de novo → 422', (await call('recepcao', 'POST', `/api/v1/lab/orders/${lb_o2.body?.id}/cancel`, { motivo: 'Outra vez' })).body?.erro?.codigo === 'SITUACAO_INVALIDA');
  const lb_pn = (await call('recepcao', 'GET', '/api/v1/lab?situacao=liberados')).body;
  check('painel: liberado hoje com tempo de coleta à liberação', lb_pn?.pedidos?.some((x: any) => x.id === lb_id) && lb_pn.resumo.liberados_hoje >= 1
        && lb_pn.resumo.tempo_medio_coleta_liberacao_min !== null && lb_pn.resumo.criticos_sem_comunicacao === 0, lb_pn?.resumo);
  const lb_aud = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${lb_id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria do pedido', lb_aud.join() === 'solicitacao,coleta,resultado,resultado,comunicacao_critico,liberacao', lb_aud);

  section('11z. CCIH: antimicrobiano com revisão no 3º dia, IRAS com germe multirresistente e precauções de isolamento');
  const ih_d = (n: number) => { const x = new Date(`${today()}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const ih_atb = { prontuario: 'PR-000101', prescritor_id: DRA_ANA, droga: 'Meropeném', dose: '1 g de 8/8 h', indicacao: 'empirica', sitio: 'neutropenia_febril',
                   cultura_coletada: false, inicio: ih_d(-3), dias_previstos: 7, justificativa: 'Neutropenia febril com instabilidade, foco não definido' };
  check('prescritor que não é médico → 422', (await call('recepcao', 'POST', '/api/v1/ccih/antimicrobials',
    { ...ih_atb, prescritor_id: '30000000-0000-4000-8000-000000000006' })).body?.erro?.codigo === 'PRESCRITOR_INVALIDO');
  check('início fora da janela → 422', (await call('recepcao', 'POST', '/api/v1/ccih/antimicrobials', { ...ih_atb, inicio: ih_d(-20) })).body?.erro?.codigo === 'INICIO_INVALIDO');
  const ih_m = await call('recepcao', 'POST', '/api/v1/ccih/antimicrobials', ih_atb);
  check('pedido AM aguardando a CCIH, revisão prevista no 3º dia e alerta de cultura', ih_m.status === 201 && /^AM-\d{4}-\d{6}$/.test(ih_m.body.codigo)
        && ih_m.body.situacao === 'aguardando' && ih_m.body.revisao_prevista === ih_d(-1) && ih_m.body.alertas.some((x: string) => /Sem cultura/.test(x)), ih_m.body);
  check('mesmo antimicrobiano ativo → 409', (await call('recepcao', 'POST', '/api/v1/ccih/antimicrobials', ih_atb)).status === 409);
  check('recepção não decide → 403', (await call('recepcao', 'POST', `/api/v1/ccih/antimicrobials/${ih_m.body?.id}/decide`, { decisao: 'aprovada' })).status === 403);
  const ih_v = await call('admin', 'POST', '/api/v1/ccih/antimicrobials', { ...ih_atb, droga: 'Vancomicina', dose: '1 g de 12/12 h', cultura_coletada: true });
  check('quem registrou não decide → 422', (await call('admin', 'POST', `/api/v1/ccih/antimicrobials/${ih_v.body?.id}/decide`, { decisao: 'aprovada' })).body?.erro?.codigo === 'MESMO_RESPONSAVEL');
  check('reprovar sem explicar → 400', (await call('admin', 'POST', `/api/v1/ccih/antimicrobials/${ih_m.body?.id}/decide`, { decisao: 'reprovada' })).status === 400);
  const ih_ap = await call('admin', 'POST', `/api/v1/ccih/antimicrobials/${ih_m.body?.id}/decide`, { decisao: 'aprovada', observacao: 'Coletar hemoculturas hoje' });
  check('aprovado no 4º dia com revisão do 3º dia pendente', ih_ap.body?.situacao === 'aprovada' && ih_ap.body.dia_atual === 4
        && ih_ap.body.alertas.some((x: string) => /Revisão do 3º dia pendente/.test(x)), ih_ap.body);
  const ih_p = await call('recepcao', 'POST', '/api/v1/ccih/antimicrobials', { ...ih_atb, droga: 'Cefazolina', dose: '2 g', indicacao: 'profilatica', sitio: 'sitio_cirurgico',
    inicio: today(), dias_previstos: 3, justificativa: 'Profilaxia de implante de cateter' });
  check('profilaxia por mais de 24 h alerta', ih_p.body?.alertas?.some((x: string) => /Profilaxia por 3 dias/.test(x)), ih_p.body);
  const ih_pn = (await call('admin', 'GET', '/api/v1/ccih')).body;
  check('painel: aguardando e revisão do 3º dia pendente', ih_pn?.resumo?.atb_aguardando === 2 && ih_pn.resumo.revisao_3_dia_pendente === 1 && ih_pn.resumo.atb_em_uso === 1, ih_pn?.resumo);
  const ih_rv = await call('recepcao', 'POST', `/api/v1/ccih/antimicrobials/${ih_m.body?.id}/review`, { conduta: 'descalonar', observacao: 'Hemocultura negativa: trocar por cefepime' });
  check('revisão registrada tira o alerta', ih_rv.body?.revisao?.conduta === 'descalonar' && ih_rv.body.situacao === 'aprovada'
        && !ih_rv.body.alertas.some((x: string) => /Revisão/.test(x)), ih_rv.body);
  const ih_fim = await call('recepcao', 'POST', `/api/v1/ccih/antimicrobials/${ih_m.body?.id}/end`, { motivo: 'Descalonado para cefepime' });
  check('antimicrobiano encerrado', ih_fim.body?.situacao === 'encerrada' && !!ih_fim.body.encerramento, ih_fim.body);
  check('encerrar de novo → 422', (await call('recepcao', 'POST', `/api/v1/ccih/antimicrobials/${ih_m.body?.id}/end`, { motivo: 'Outra vez' })).body?.erro?.codigo === 'SITUACAO_INVALIDA');
  const ih_ir = { atendimento: acA.body?.protocolo, sitio: 'corrente_sanguinea', dispositivo: 'cateter_implantado', inicio: ih_d(-1), resistencia: 'kpc',
                  descricao: 'Febre e calafrios na infusão do cateter; hemocultura do cateter e periférica positivas' };
  check('germe resistente sem o microrganismo → 400', (await call('recepcao', 'POST', '/api/v1/ccih/infections', ih_ir)).status === 400);
  check('início no futuro → 422', (await call('recepcao', 'POST', '/api/v1/ccih/infections', { ...ih_ir, microrganismo: 'Klebsiella pneumoniae', inicio: ih_d(2) })).body?.erro?.codigo === 'DATA_FUTURA');
  const ih_c = await call('recepcao', 'POST', '/api/v1/ccih/infections', { ...ih_ir, microrganismo: 'Klebsiella pneumoniae' });
  check('IRAS: infecção de corrente sanguínea por cateter, KPC abre precaução de contato', ih_c.status === 201 && /^IR-\d{4}-\d{6}$/.test(ih_c.body.codigo)
        && ih_c.body.associada_a_cateter && ih_c.body.precaucao_contato?.aberta_agora === true, ih_c.body);
  const ih_c2 = await call('recepcao', 'POST', '/api/v1/ccih/infections', { ...ih_ir, sitio: 'urinaria', dispositivo: 'nenhum', microrganismo: 'E. coli', resistencia: 'esbl',
    descricao: 'Urocultura com E. coli ESBL' });
  check('segundo germe MR não duplica a precaução', ih_c2.body?.precaucao_contato?.aberta_agora === false, ih_c2.body);
  const ih_enf = (await call('recepcao', 'GET', `/api/v1/nursing?data=${en_diaA}`)).body?.infusoes?.find((i: any) => i.id === acA.body?.id);
  check('central de infusão mostra a precaução de contato', ih_enf?.paciente?.precaucoes?.some((x: any) => x.tipo === 'contato' && /KPC/.test(x.motivo)), ih_enf?.paciente);
  check('precaução do mesmo tipo já ativa → 409', (await call('recepcao', 'POST', '/api/v1/ccih/precautions',
    { prontuario: 'PR-000101', tipo: 'contato', motivo: 'Teste de duplicidade' })).body?.erro?.codigo === 'PRECAUCAO_JA_ATIVA');
  const ih_g = await call('recepcao', 'POST', '/api/v1/ccih/precautions', { prontuario: 'PR-000102', tipo: 'goticulas', motivo: 'Suspeita de influenza' });
  check('precaução por gotículas iniciada', ih_g.status === 201 && ih_g.body?.tipo === 'goticulas', ih_g.body);
  check('recepção não confirma IRAS → 403', (await call('recepcao', 'POST', `/api/v1/ccih/infections/${ih_c.body?.id}/close`, { situacao: 'confirmada', criterio: 'Critério ANVISA' })).status === 403);
  const ih_cf = await call('admin', 'POST', `/api/v1/ccih/infections/${ih_c.body?.id}/close`, { situacao: 'confirmada', criterio: 'IPCSL: hemoculturas pareadas positivas, tempo diferencial > 2 h' });
  check('IRAS confirmada com critério', ih_cf.body?.situacao === 'confirmada' && !!ih_cf.body.fechamento?.criterio, ih_cf.body);
  check('fechar de novo → 422', (await call('admin', 'POST', `/api/v1/ccih/infections/${ih_c.body?.id}/close`, { situacao: 'descartada', criterio: 'Outra vez' })).body?.erro?.codigo === 'SITUACAO_INVALIDA');
  const ih_pn2 = (await call('admin', 'GET', '/api/v1/ccih')).body;
  check('painel: infecção por cateter confirmada, germes MR e precauções ativas', ih_pn2?.resumo?.ics_cateter_30_dias === 1 && ih_pn2.resumo.germes_mr_30_dias === 2
        && ih_pn2.resumo.precaucoes_ativas === 2 && ih_pn2.resumo.iras_em_investigacao === 1, ih_pn2?.resumo);
  check('recepção não encerra precaução → 403', (await call('recepcao', 'POST', `/api/v1/ccih/precautions/${ih_g.body?.id}/end`, { motivo: 'Painel viral negativo' })).status === 403);
  const ih_eg = await call('admin', 'POST', `/api/v1/ccih/precautions/${ih_g.body?.id}/end`, { motivo: 'Painel viral negativo' });
  check('CCIH encerra a precaução', ih_eg.body?.encerrada === true, ih_eg.body);
  check('encerrar de novo → 422', (await call('admin', 'POST', `/api/v1/ccih/precautions/${ih_g.body?.id}/end`, { motivo: 'Outra vez' })).body?.erro?.codigo === 'PRECAUCAO_ENCERRADA');
  const ih_aud = ((await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${ih_m.body?.id}`)).body?.eventos ?? []).map((e: any) => e.acao).reverse();
  check('auditoria do antimicrobiano', ih_aud.join() === 'solicitacao,aprovacao,revisao,encerramento', ih_aud);

  section('11za. Imunização: lotes, esquema e intervalo, vacina viva bloqueada em quimioterapia, carteira e rede de frio');
  const im_d = (n: number) => { const x = new Date(`${today()}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const im_enf = '30000000-0000-4000-8000-000000000006';
  check('recepção não carrega o catálogo → 403', (await call('recepcao', 'POST', '/api/v1/immunization/vaccines/default', {})).status === 403);
  const im_cat = await call('admin', 'POST', '/api/v1/immunization/vaccines/default', {});
  check('catálogo padrão: 10 vacinas, 3 de vírus vivo, carregado uma vez', im_cat.body?.incluidas === 10
        && im_cat.body.vacinas.filter((v: any) => v.tipo === 'viva').length === 3
        && (await call('admin', 'POST', '/api/v1/immunization/vaccines/default', {})).body?.incluidas === 0, im_cat.body?.incluidas);
  const im_v = (c: string) => im_cat.body?.vacinas?.find((v: any) => v.nome.startsWith(c));
  const im_flu = im_v('Influenza'), im_hb = im_v('Hepatite B'), im_scr = im_v('Tríplice viral');
  check('recepção não recebe lote → 403', (await call('recepcao', 'POST', '/api/v1/immunization/lots', { vacina_id: im_flu?.id, lote: 'X1', fabricante: 'Y', validade: im_d(90), doses: 1 })).status === 403);
  check('lote vencido não entra → 422', (await call('farmacia', 'POST', '/api/v1/immunization/lots',
    { vacina_id: im_flu?.id, lote: 'FLU-OLD', fabricante: 'Butantan', validade: im_d(-1), doses: 10 })).body?.erro?.codigo === 'LOTE_VENCIDO');
  const im_lf = await call('farmacia', 'POST', '/api/v1/immunization/lots', { vacina_id: im_flu?.id, lote: 'FLU2026A', fabricante: 'Butantan', validade: im_d(180), doses: 20 });
  const im_lh = await call('farmacia', 'POST', '/api/v1/immunization/lots', { vacina_id: im_hb?.id, lote: 'HB-778', fabricante: 'Butantan', validade: im_d(300), doses: 10 });
  const im_ls = await call('farmacia', 'POST', '/api/v1/immunization/lots', { vacina_id: im_scr?.id, lote: 'SCR-55', fabricante: 'Bio-Manguinhos', validade: im_d(200), doses: 5 });
  check('lotes recebidos', im_lf.status === 201 && im_lh.status === 201 && im_ls.status === 201 && im_lf.body.doses_disponiveis === 20, [im_lf.body, im_ls.body]);
  check('mesmo lote de novo → 409', (await call('farmacia', 'POST', '/api/v1/immunization/lots',
    { vacina_id: im_flu?.id, lote: 'FLU2026A', fabricante: 'Butantan', validade: im_d(180), doses: 5 })).status === 409);
  const im_ap = (pr: string, v: any, l: any, extra: Record<string, unknown> = {}) => call('recepcao', 'POST', '/api/v1/immunization/applications',
    { prontuario: pr, vacina_id: v?.id, lote_id: l?.body?.id, local: 'Deltoide esquerdo', profissional_id: im_enf, ...extra });
  check('quem aplica não é enfermeiro → 422', (await im_ap('PR-000102', im_flu, im_lf, { profissional_id: '30000000-0000-4000-8000-000000000007' })).body?.erro?.codigo === 'PROFISSIONAL_INVALIDO');
  check('lote de outra vacina → 422', (await im_ap('PR-000102', im_flu, im_lh)).body?.erro?.codigo === 'LOTE_INVALIDO');
  const im_a1 = await im_ap('PR-000102', im_flu, im_lf);
  check('influenza aplicada (dose 1 do ano), João fora de quimioterapia', im_a1.status === 201 && im_a1.body.doses[0]?.vacina.startsWith('Influenza')
        && im_a1.body.doses[0].dose === 1 && im_a1.body.em_quimioterapia === null, im_a1.body);
  check('influenza de novo no mesmo semestre → 422', (await im_ap('PR-000102', im_flu, im_lf)).body?.erro?.codigo === 'INTERVALO_MINIMO');
  await im_ap('PR-000102', im_hb, im_lh);
  const im_hb2 = await im_ap('PR-000102', im_hb, im_lh);
  check('hepatite B: 2ª dose antes de 30 dias → 422 com a data', im_hb2.body?.erro?.codigo === 'INTERVALO_MINIMO' && im_hb2.body.erro.detalhes?.a_partir_de === im_d(30), im_hb2.body);
  const im_volta = async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN'); await c.query(`SELECT set_config('app.tenant_id','10000000-0000-4000-8000-000000000001',true)`);
      await c.query(`UPDATE immunizations SET applied_at = applied_at - interval '31 days' WHERE vaccine_id = $1`, [im_hb?.id]); await c.query('COMMIT');
    } finally { c.release(); }
  };
  await im_volta(); const im_hb2b = await im_ap('PR-000102', im_hb, im_lh);
  await im_volta(); const im_hb3 = await im_ap('PR-000102', im_hb, im_lh);
  await im_volta();
  check('hepatite B: 2ª e 3ª doses respeitando o intervalo', im_hb2b.status === 201 && im_hb3.status === 201 && im_hb3.body.doses[0].dose === 3, [im_hb2b.body?.erro, im_hb3.body?.erro]);
  check('4ª dose de hepatite B → 422 esquema completo', (await im_ap('PR-000102', im_hb, im_lh)).body?.erro?.codigo === 'ESQUEMA_COMPLETO');
  const im_viva = await im_ap('PR-000101', im_scr, im_ls);
  check('tríplice viral em paciente em quimioterapia → 422', im_viva.body?.erro?.codigo === 'VACINA_VIVA_CONTRAINDICADA' && !!im_viva.body.erro.detalhes?.motivo, im_viva.body);
  check('liberação por quem não é médico → 422', (await im_ap('PR-000101', im_scr, im_ls,
    { liberacao_viva: { medico_id: im_enf, justificativa: 'Surto de sarampo, benefício maior' } })).body?.erro?.codigo === 'MEDICO_INVALIDO');
  const im_lib = await im_ap('PR-000101', im_scr, im_ls, { liberacao_viva: { medico_id: DRA_ANA, justificativa: 'Surto de sarampo na família; QT suspensa por 4 semanas' } });
  check('vacina viva com liberação médica registrada', im_lib.status === 201 && im_lib.body.doses[0].liberacao_viva?.medico === 'Dra. Ana Souza'
        && im_lib.body.esquemas.find((e: any) => e.vacina.startsWith('Tríplice'))?.contraindicada_agora === true, im_lib.body);
  const im_qc = await call('recepcao', 'POST', '/api/v1/chemo/calculate', { atendimento: qtPc.body?.protocolo, peso: 60, altura: 160, sexo: 'F', idade: 60 });
  check('prescrição de QT alerta a vacina viva recente', im_qc.body?.alertas?.some((x: string) => /Vacina de vírus vivo \(Tríplice/.test(x)), im_qc.body?.alertas);
  const im_sj = await im_ap('PR-000102', im_scr, im_ls);
  check('tríplice viral em paciente fora de quimioterapia, sem liberação', im_sj.status === 201, im_sj.body?.erro);
  const im_desc = await call('farmacia', 'POST', `/api/v1/immunization/lots/${im_ls.body?.id}/discard`, { motivo: 'Exposição a 12 °C por 3 horas' });
  check('lote descartado zera as doses', im_desc.body?.doses_disponiveis === 0 && !!im_desc.body.descartado, im_desc.body);
  check('aplicar de lote descartado → 422', (await im_ap('PR-000103', im_scr, im_ls)).body?.erro?.codigo === 'LOTE_DESCARTADO');
  const im_cart = (await call('recepcao', 'GET', '/api/v1/immunization/card?prontuario=PR-000102')).body;
  const im_ehb = im_cart?.esquemas?.find((e: any) => e.vacina === 'Hepatite B'), im_eflu = im_cart?.esquemas?.find((e: any) => e.vacina.startsWith('Influenza'));
  check('carteira: hepatite B completa, influenza com próxima dose daqui a um ano', im_ehb?.completo && im_ehb.doses_aplicadas === 3 && im_eflu?.completo
        && im_eflu.proxima_a_partir_de === im_d(365) && im_cart.doses.length === 5, im_cart?.esquemas);
  const im_t1 = await call('recepcao', 'POST', '/api/v1/immunization/cold-chain', { equipamento: 'Câmara de vacinas 1', atual: 4.5, minima: 3.1, maxima: 6.8 });
  check('leitura da câmara dentro da faixa', im_t1.status === 201 && !im_t1.body.fora_da_faixa, im_t1.body);
  check('fora de 2 a 8 °C sem conduta → 422', (await call('recepcao', 'POST', '/api/v1/immunization/cold-chain',
    { equipamento: 'Câmara de vacinas 1', atual: 7.9, minima: 4, maxima: 9.5 })).body?.erro?.codigo === 'CONDUTA_OBRIGATORIA');
  check('mínima acima da atual → 400', (await call('recepcao', 'POST', '/api/v1/immunization/cold-chain', { equipamento: 'Câmara de vacinas 1', atual: 3, minima: 4, maxima: 6 })).status === 400);
  const im_t2 = await call('recepcao', 'POST', '/api/v1/immunization/cold-chain', { equipamento: 'Câmara de vacinas 1', atual: 7.9, minima: 4, maxima: 9.5,
    conduta: 'Porta mal fechada; ajustada e lote SCR-55 descartado após consulta à coordenação' });
  check('leitura fora da faixa com conduta', im_t2.body?.fora_da_faixa === true, im_t2.body);
  const im_pn = (await call('recepcao', 'GET', '/api/v1/immunization')).body;
  check('painel: aplicações, liberação de vacina viva, leitura fora e vacinas sem estoque', im_pn?.resumo?.aplicacoes_hoje === 3 && im_pn.resumo.aplicacoes_30_dias === 3 && im_pn.resumo.liberacoes_viva_30_dias === 1
        && im_pn.resumo.leituras_fora_7_dias === 1 && im_pn.resumo.vacinas_sem_estoque >= 7, im_pn?.resumo);

  section('11zb. Nutrição: NRS 2002, caquexia, metas, prescrição dietética e alerta na quimioterapia');
  const nu_d = (k: number) => { const x = new Date(`${today()}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + k); return x.toISOString().slice(0, 10); };
  const NUTRI = '30000000-0000-4000-8000-000000000008';
  const nu_av = (b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/nutrition/assessments', b);
  const nu_maria = { prontuario: 'PR-000101', nutricionista_id: NUTRI, peso: 52, altura: 160, peso_habitual: 58, periodo_perda_meses: 2, ingestao_pct: 40,
    condicao_geral_comprometida: true, sintomas: ['anorexia', 'disgeusia'], gravidade: 1, meta_kcal: 1560, meta_proteina_g: 70,
    conduta: 'Suplemento hiperproteico 2x/dia, fracionar refeições, reavaliar em 15 dias' };
  check('avaliação por quem não é nutricionista → 422', (await nu_av({ ...nu_maria, nutricionista_id: '30000000-0000-4000-8000-000000000006' })).body?.erro?.codigo === 'PROFISSIONAL_INVALIDO');
  check('peso habitual sem o período → 400', (await nu_av({ ...nu_maria, periodo_perda_meses: undefined })).status === 400);
  const nu_a1 = await nu_av(nu_maria);
  check('Maria: IMC 20,3, perda de 10,3% em 2 meses, NRS 2002 = 3 (2 + 1 + 0), em risco, caquexia, reavaliar em 15 dias', nu_a1.status === 201
        && nu_a1.body.imc === 20.3 && nu_a1.body.perda_pct === 10.3 && nu_a1.body.nrs.estado_nutricional === 2 && nu_a1.body.nrs.total === 3
        && nu_a1.body.em_risco && nu_a1.body.caquexia && nu_a1.body.reavaliar_em === nu_d(15) && /^AN-\d{4}-000001$/.test(nu_a1.body.codigo), nu_a1.body);
  check('alertas: caquexia e ingestão abaixo de 50%, metas dentro da faixa', nu_a1.body?.alertas?.length === 2 && nu_a1.body.alertas.some((x: string) => x.startsWith('Caquexia'))
        && nu_a1.body.alertas.some((x: string) => /Ingestão de 40%/.test(x)), nu_a1.body?.alertas);
  const nu_a2 = await nu_av({ prontuario: 'PR-000102', nutricionista_id: NUTRI, peso: 80, altura: 175, ingestao_pct: 90, gravidade: 1, meta_kcal: 1500,
    meta_proteina_g: 60, conduta: 'Orientação alimentar, manter dieta habitual' });
  check('João (71 anos): NRS 2002 = 2 (0 + 1 + 1), sem risco, reavaliar em 30 dias; metas baixas alertadas', nu_a2.status === 201 && nu_a2.body.nrs.idade === 1
        && nu_a2.body.nrs.total === 2 && !nu_a2.body.em_risco && !nu_a2.body.caquexia && nu_a2.body.reavaliar_em === nu_d(30)
        && nu_a2.body.alertas.some((x: string) => /18,8 kcal\/kg/.test(x)) && nu_a2.body.alertas.some((x: string) => /0,8 g\/kg/.test(x)), nu_a2.body);
  const nu_dt = (b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/nutrition/diets', b);
  const nu_oral = { prontuario: 'PR-000101', prescritor_id: NUTRI, via: 'oral', consistencia: 'branda', restricoes: ['hiperproteica'],
    suplemento: { nome: 'Suplemento hiperproteico', ml: 200, vezes_dia: 2 }, kcal_dia: 1500, proteina_g_dia: 70 };
  check('dieta sem avaliação nos últimos 30 dias → 422', (await nu_dt({ ...nu_oral, prontuario: 'PR-000103' })).body?.erro?.codigo === 'SEM_AVALIACAO_RECENTE');
  check('farmacêutico não prescreve dieta → 422', (await nu_dt({ ...nu_oral, prescritor_id: '30000000-0000-4000-8000-000000000007' })).body?.erro?.codigo === 'PRESCRITOR_INVALIDO');
  check('dieta oral sem consistência → 400', (await nu_dt({ ...nu_oral, consistencia: undefined })).status === 400);
  check('dieta enteral sem fórmula → 400', (await nu_dt({ ...nu_oral, via: 'enteral', consistencia: undefined })).status === 400);
  const nu_p1 = await nu_dt(nu_oral);
  check('dieta oral branda com suplemento, cobrindo as metas', nu_p1.status === 201 && nu_p1.body.situacao === 'ativa' && nu_p1.body.suplemento?.ml === 200
        && nu_p1.body.cobertura.kcal_pct === 96 && nu_p1.body.alertas.length === 0 && nu_p1.body.avaliacao === nu_a1.body.codigo, nu_p1.body);
  const nu_p2 = await nu_dt({ prontuario: 'PR-000101', prescritor_id: DRA_ANA, via: 'enteral', enteral: { formula: 'Fórmula polimérica hipercalórica', volume_ml_dia: 1000,
    acesso: 'sonda_nasoenteral' }, kcal_dia: 1000, proteina_g_dia: 50 });
  check('enteral pelo médico substitui a oral e alerta cobertura abaixo de 75%', nu_p2.status === 201 && nu_p2.body.substituiu?.[0] === nu_p1.body.codigo
        && nu_p2.body.alertas.some((x: string) => /cobre 64% da meta calórica/.test(x)) && nu_p2.body.alertas.some((x: string) => /cobre 71% da meta de proteína/.test(x)), nu_p2.body);
  const nu_s = await call('recepcao', 'POST', `/api/v1/nutrition/diets/${nu_p2.body?.id}/suspend`, { motivo: 'Sonda sacada pelo paciente; retorno à via oral em avaliação' });
  check('dieta suspensa; de novo → 422', nu_s.body?.situacao === 'suspensa' && (await call('recepcao', 'POST', `/api/v1/nutrition/diets/${nu_p2.body?.id}/suspend`,
    { motivo: 'outra vez' })).body?.erro?.codigo === 'DIETA_NAO_ATIVA', nu_s.body);
  await nu_dt({ prontuario: 'PR-000102', prescritor_id: NUTRI, via: 'oral', consistencia: 'geral', kcal_dia: 1600, proteina_g_dia: 70 });
  const nu_h = (await call('recepcao', 'GET', '/api/v1/nutrition/patient?prontuario=PR-000101')).body;
  check('histórico: 1 avaliação, 2 prescrições (substituída e suspensa), curva de peso', nu_h?.avaliacoes?.length === 1 && nu_h.prescricoes.length === 2
        && nu_h.prescricoes.map((x: any) => x.situacao).sort().join() === 'substituida,suspensa' && nu_h.peso[0]?.peso === 52, nu_h?.prescricoes?.map((x: any) => x.situacao));
  const nu_qc = await call('recepcao', 'POST', '/api/v1/chemo/calculate', { atendimento: qtPc.body?.protocolo, peso: 60, altura: 160, sexo: 'F', idade: 60, creatinina: 0.9 });
  check('prescrição de QT alerta caquexia e peso 15% acima da avaliação nutricional', nu_qc.body?.alertas?.some((x: string) => /^Caquexia \(NRS 2002 = 3\)/.test(x))
        && nu_qc.body.alertas.some((x: string) => /difere mais de 10% da avaliação nutricional .* \(52 kg\)/.test(x)), nu_qc.body?.alertas);
  const nu_vence = await pool.connect();
  try {
    await nu_vence.query('BEGIN'); await nu_vence.query(`SELECT set_config('app.tenant_id','10000000-0000-4000-8000-000000000001',true)`);
    await nu_vence.query(`UPDATE nutrition_assessments SET reassess_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 1 WHERE id = $1`, [nu_a2.body?.id]); await nu_vence.query('COMMIT');
  } finally { nu_vence.release(); }
  const nu_pn = (await call('recepcao', 'GET', '/api/v1/nutrition')).body;
  check('painel: 2 avaliações hoje, 1 em risco sem dieta ativa, 1 caquexia, 1 reavaliação vencida, 1 dieta ativa', nu_pn?.resumo?.avaliacoes_hoje === 2
        && nu_pn.resumo.em_risco === 1 && nu_pn.resumo.em_risco_sem_dieta === 1 && nu_pn.resumo.caquexia === 1 && nu_pn.resumo.reavaliacoes_vencidas === 1
        && nu_pn.resumo.dietas_ativas === 1 && nu_pn.pacientes[0]?.paciente.prontuario === 'PR-000101', nu_pn?.resumo);

  section('11zc. Prontuário eletrônico: alergias, problemas, evoluções assinadas com adendo, resumo e linha do tempo');
  const pe_r = (await call('recepcao', 'GET', '/api/v1/records?prontuario=PR-000101')).body;
  check('resumo: alergias não verificadas, em quimioterapia, nutrição e exames recentes', pe_r?.alergias?.situacao === 'nao_verificado' && !!pe_r.em_quimioterapia
        && pe_r.nutricao?.caquexia === true && pe_r.paciente?.idade >= 57 && pe_r.evolucoes?.length === 0, pe_r?.alergias);
  const pe_al = (b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/records/allergies', { prontuario: 'PR-000101', ...b });
  const pe_a1 = await pe_al({ substancia: 'Paclitaxel', categoria: 'medicamento', reacao: 'Broncoespasmo e hipotensão no 1º ciclo', gravidade: 'anafilaxia' });
  check('alergia registrada', pe_a1.status === 201 && pe_a1.body.situacao === 'ativa', pe_a1.body);
  check('mesma substância de novo (outra grafia) → 409', (await pe_al({ substancia: 'PACLITAXEL', categoria: 'medicamento', reacao: 'Rash', gravidade: 'leve' })).status === 409);
  check('gravidade inválida → 400', (await pe_al({ substancia: 'Dipirona', categoria: 'medicamento', reacao: 'Urticária', gravidade: 'severa' })).status === 400);
  const pe_a2 = await pe_al({ substancia: 'Látex', categoria: 'latex', reacao: 'Dermatite de contato', gravidade: 'leve' });
  check('nega alergias com alergia ativa → 422', (await call('recepcao', 'POST', '/api/v1/records/no-known-allergies', { prontuario: 'PR-000101' })).body?.erro?.codigo === 'ALERGIAS_ATIVAS');
  const pe_nka = await call('recepcao', 'POST', '/api/v1/records/no-known-allergies', { prontuario: 'PR-000102' });
  check('João: nega alergias registrado', pe_nka.body?.alergias?.situacao === 'nega' && !!pe_nka.body.alergias.verificado, pe_nka.body?.alergias);
  const pe_qc = await call('recepcao', 'POST', '/api/v1/chemo/calculate', { atendimento: qtPc.body?.protocolo, peso: 52, altura: 160, sexo: 'F', idade: 60, creatinina: 0.9 });
  check('prescrição de QT: alerta de alergia ao paclitaxel em primeiro lugar', /^ALERGIA: Paclitaxel \(anafilaxia/.test(pe_qc.body?.alertas?.[0] ?? ''), pe_qc.body?.alertas);
  const pe_enf = (await call('recepcao', 'GET', `/api/v1/nursing?data=${en_diaA}`)).body?.infusoes?.find((i: any) => i.id === acA.body?.id);
  check('central de infusão mostra as alergias', pe_enf?.paciente?.alergias?.map((x: any) => x.substancia).sort().join() === 'Látex,Paclitaxel', pe_enf?.paciente);
  check('inativar com motivo curto → 400', (await call('recepcao', 'POST', `/api/v1/records/allergies/${pe_a2.body?.id}/inactivate`, { motivo: 'erro' })).status === 400);
  const pe_in = await call('recepcao', 'POST', `/api/v1/records/allergies/${pe_a2.body?.id}/inactivate`, { motivo: 'Registrada no paciente errado; confirmado com a família' });
  check('alergia inativada com motivo; de novo → 422', pe_in.body?.situacao === 'inativada' && (await call('recepcao', 'POST',
    `/api/v1/records/allergies/${pe_a2.body?.id}/inactivate`, { motivo: 'Registrada no paciente errado de novo' })).body?.erro?.codigo === 'ALERGIA_INATIVA', pe_in.body);
  const pe_pb = (b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/records/problems', { prontuario: 'PR-000101', ...b });
  const pe_p1 = await pe_pb({ cid10: 'c509', descricao: 'Neoplasia maligna da mama', inicio: '2026-03-10' });
  check('problema por CID-10 (normalizado C50.9)', pe_p1.status === 201 && pe_p1.body.cid10 === 'C50.9', pe_p1.body);
  check('mesmo CID ativo → 409; CID inválido → 400; início futuro → 422', (await pe_pb({ cid10: 'C50.9', descricao: 'Repetido' })).status === 409
        && (await pe_pb({ cid10: '50X', descricao: 'Inválido' })).status === 400 && (await pe_pb({ cid10: 'D70', descricao: 'Neutropenia', inicio: '2099-01-01' })).body?.erro?.codigo === 'DATA_FUTURA');
  const pe_p2 = await pe_pb({ cid10: 'D70', descricao: 'Neutropenia induzida por quimioterapia', inicio: today() });
  const pe_res = await call('recepcao', 'POST', `/api/v1/records/problems/${pe_p2.body?.id}/resolve`, { observacao: 'Neutrófilos recuperados após G-CSF' });
  check('problema resolvido', pe_res.body?.situacao === 'resolvido' && pe_res.body.resolucao?.data === today(), pe_res.body);
  const pe_ev = (b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/records/notes', { prontuario: 'PR-000101', profissional_id: DRA_ANA, tipo: 'consulta', ...b });
  check('evolução sem avaliação e plano → 400', (await pe_ev({ subjetivo: 'Cansaço' })).status === 400);
  check('profissional inexistente → 422', (await pe_ev({ profissional_id: '30000000-0000-4000-8000-000000000999', avaliacao: 'Estável', plano: 'Manter' })).body?.erro?.codigo === 'PROFISSIONAL_INVALIDO');
  const pe_e1 = await pe_ev({ subjetivo: 'Refere náusea grau 1 e inapetência', objetivo: 'PA 120x80, afebril, mucosas hipocoradas +/4',
    avaliacao: 'Tolerando o ciclo; perda de peso em acompanhamento com a nutrição', plano: 'Manter protocolo, ondansetrona se náusea, retorno em 21 dias' });
  check('evolução assinada (EVO-AAAA-000001)', pe_e1.status === 201 && /^EVO-\d{4}-000001$/.test(pe_e1.body.codigo) && pe_e1.body.assinado.por.includes('recep'), pe_e1.body);
  const pe_ad = await call('recepcao', 'POST', `/api/v1/records/notes/${pe_e1.body?.id}/addendum`, { profissional_id: DRA_ANA, texto: 'Correção: PA 130x80 (digitação)' });
  check('adendo ligado à evolução original', pe_ad.status === 201 && pe_ad.body.adendos?.length === 1 && pe_ad.body.adendos[0].texto.startsWith('Correção'), pe_ad.body);
  check('adendo de adendo → 422', (await call('recepcao', 'POST', `/api/v1/records/notes/${pe_ad.body?.adendos?.[0]?.id}/addendum`,
    { profissional_id: DRA_ANA, texto: 'Mais uma correção' })).body?.erro?.codigo === 'ADENDO_DE_ADENDO');
  let pe_imut = '';
  const pe_c = await pool.connect();
  try {
    await pe_c.query('BEGIN'); await pe_c.query(`SELECT set_config('app.tenant_id','10000000-0000-4000-8000-000000000001',true)`);
    await pe_c.query(`UPDATE clinical_notes SET plan = 'alterado' WHERE id = $1`, [pe_e1.body?.id]);
  } catch (e: any) { pe_imut = e.code; } finally { await pe_c.query('ROLLBACK').catch(() => {}); pe_c.release(); }
  check('a aplicação não consegue alterar uma evolução assinada (permissão negada no banco)', pe_imut === '42501', pe_imut);
  const pe_r2 = (await call('recepcao', 'GET', '/api/v1/records?prontuario=PR-000101')).body;
  check('resumo: 1 alergia ativa, 1 inativada, 2 problemas, 1 evolução com adendo', pe_r2?.alergias?.situacao === 'com_alergias' && pe_r2.alergias.ativas.length === 1
        && pe_r2.alergias.inativadas.length === 1 && pe_r2.problemas.length === 2 && pe_r2.evolucoes.length === 1 && pe_r2.evolucoes[0].adendos.length === 1, pe_r2?.alergias);
  const pe_tl = (await call('recepcao', 'GET', '/api/v1/records/timeline?prontuario=PR-000101')).body?.eventos ?? [];
  const pe_tipos = new Set(pe_tl.map((x: any) => x.tipo));
  check('linha do tempo junta agenda, quimioterapia, laboratório, vacina, nutrição, CCIH, evolução e alergia',
        ['agendamento', 'quimioterapia', 'laboratorio', 'vacina', 'nutricao', 'dieta', 'antimicrobiano', 'evolucao', 'alergia'].every((t) => pe_tipos.has(t)), [...pe_tipos]);
  const pe_tf = (await call('recepcao', 'GET', '/api/v1/records/timeline?prontuario=PR-000101&tipo=evolucao')).body?.eventos ?? [];
  check('linha do tempo filtrada por tipo', pe_tf.length === 2 && pe_tf.every((x: any) => x.tipo === 'evolucao'), pe_tf.length);
  check('prontuário inexistente → 404', (await call('recepcao', 'GET', '/api/v1/records?prontuario=PR-999999')).status === 404);

  section('11zd. SOS: código azul com cronologia e metas, time de resposta rápida, códigos não clínicos e carrinho de emergência');
  const so_ac = (b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/sos/calls', b);
  const so_ev = (id: string, b: Record<string, unknown>) => call('recepcao', 'POST', `/api/v1/sos/calls/${id}/events`, b);
  const so_fim = (id: string, b: Record<string, unknown>) => call('recepcao', 'POST', `/api/v1/sos/calls/${id}/close`, b);
  const so_min = (m: number) => new Date(Date.now() + m * 60000).toISOString();
  check('amarelo sem critério → 400; critério no azul → 400', (await so_ac({ codigo: 'amarelo', local: 'Recepção', motivo: 'Paciente pálido' })).status === 400
        && (await so_ac({ codigo: 'azul', local: 'Recepção', motivo: 'PCR', gatilhos: ['hipotensao'] })).status === 400);
  const so_az = await so_ac({ codigo: 'azul', local: 'Central de infusão, poltrona P01', atendimento: acA.body?.protocolo, motivo: 'Paciente irresponsiva, sem pulso, durante a infusão' });
  check('código azul acionado com o paciente da poltrona', so_az.status === 201 && /^SOS-\d{4}-000001$/.test(so_az.body.codigo) && so_az.body.situacao === 'acionado'
        && so_az.body.paciente?.prontuario === 'PR-000101' && so_az.body.alertas.includes('RCP ainda não registrada'), so_az.body);
  check('mesmo código no mesmo local → 409', (await so_ac({ codigo: 'azul', local: 'central de infusão, poltrona p01', motivo: 'Duplicado' })).status === 409);
  const so_id = so_az.body?.id;
  check('retorno da circulação antes da RCP → 422', (await so_ev(so_id, { tipo: 'rosc' })).body?.erro?.codigo === 'ROSC_SEM_RCP');
  check('horário 20 min antes do acionamento → 422', (await so_ev(so_id, { tipo: 'rcp_inicio', em: so_min(-20) })).body?.erro?.codigo === 'HORARIO_INVALIDO');
  check('medicação sem descrição → 400', (await so_ev(so_id, { tipo: 'medicacao' })).status === 400);
  const so_rcp = await so_ev(so_id, { tipo: 'rcp_inicio', em: so_min(-4), detalhe: 'Enfermagem iniciou compressões antes de acionar' });
  check('RCP iniciada 4 min antes do acionamento (lançada depois)', so_rcp.status === 201 && so_rcp.body.indicadores.rcp_min === 0, so_rcp.body?.indicadores);
  check('líder enfermeiro no código azul → 422', (await call('recepcao', 'POST', `/api/v1/sos/calls/${so_id}/arrival`,
    { lider_id: '30000000-0000-4000-8000-000000000006' })).body?.erro?.codigo === 'LIDER_INVALIDO');
  const so_ch = await call('recepcao', 'POST', `/api/v1/sos/calls/${so_id}/arrival`, { lider_id: DRA_ANA });
  check('time chegou com a Dra. Ana; de novo → 422', so_ch.body?.situacao === 'em_atendimento' && so_ch.body.chegada?.lider === 'Dra. Ana Souza'
        && (await call('recepcao', 'POST', `/api/v1/sos/calls/${so_id}/arrival`, { lider_id: DRA_ANA })).body?.erro?.codigo === 'CHEGADA_JA_REGISTRADA', so_ch.body);
  await so_ev(so_id, { tipo: 'choque', detalhe: '200 J bifásico' });
  await so_ev(so_id, { tipo: 'adrenalina', detalhe: '1 mg IV' });
  const so_rosc = await so_ev(so_id, { tipo: 'rosc' });
  check('cronologia: RCP, choque, adrenalina e retorno da circulação', so_rosc.body?.eventos?.map((e: any) => e.tipo).join() === 'rcp_inicio,choque,adrenalina,rosc'
        && so_rosc.body.indicadores.choque_min >= 4 && so_rosc.body.indicadores.choque_min < 5, so_rosc.body?.indicadores);
  check('desfecho de outro código → 422', (await so_fim(so_id, { desfecho: 'controlado' })).body?.erro?.codigo === 'DESFECHO_INVALIDO');
  check('azul sem ritmo inicial → 422', (await so_fim(so_id, { desfecho: 'rosc_sustentado', debriefing: 'Equipe rápida' })).body?.erro?.codigo === 'RITMO_OBRIGATORIO');
  check('azul sem debriefing → 422', (await so_fim(so_id, { desfecho: 'rosc_sustentado', ritmo_inicial: 'fv_tvsp' })).body?.erro?.codigo === 'DEBRIEFING_OBRIGATORIO');
  const so_enc = await so_fim(so_id, { desfecho: 'rosc_sustentado', ritmo_inicial: 'fv_tvsp',
    debriefing: 'Desfibrilador estava no fim do corredor; atraso no primeiro choque. Ação: carrinho fixo na central de infusão.' });
  check('azul encerrado com circulação de volta; alerta de choque fora da meta de 2 min', so_enc.body?.situacao === 'encerrado' && so_enc.body.desfecho === 'rosc_sustentado'
        && so_enc.body.alertas.some((x: string) => /^Primeiro choque em 4/.test(x)), so_enc.body?.alertas);
  check('evento depois de encerrado → 422', (await so_ev(so_id, { tipo: 'adrenalina' })).body?.erro?.codigo === 'CHAMADO_ENCERRADO');
  const so_am = await so_ac({ codigo: 'amarelo', local: 'Central de infusão, poltrona P03', prontuario: 'PR-000102', motivo: 'Hipotensão após rituximabe',
    gatilhos: ['hipotensao', 'reacao_infusional'] });
  check('amarelo sem chegada do time → 422 ao encerrar', so_am.status === 201 && (await so_fim(so_am.body.id, { desfecho: 'estabilizado' })).body?.erro?.codigo === 'SEM_CHEGADA', so_am.body);
  await call('recepcao', 'POST', `/api/v1/sos/calls/${so_am.body?.id}/arrival`, { lider_id: '30000000-0000-4000-8000-000000000002' });
  await so_ev(so_am.body?.id, { tipo: 'medicacao', detalhe: 'SF 0,9% 500 mL em bolus' });
  const so_am2 = await so_fim(so_am.body?.id, { desfecho: 'estabilizado' });
  check('amarelo estabilizado, dentro da meta de chegada', so_am2.body?.desfecho === 'estabilizado' && so_am2.body.alertas.length === 0 && so_am2.body.indicadores.resposta_min < 5, so_am2.body);
  const so_vm = await so_ac({ codigo: 'vermelho', local: 'Copa do 2º andar', motivo: 'Fumaça na copa' });
  check('código vermelho: intervenção clínica → 422; encerrado como falso alarme', (await so_ev(so_vm.body?.id, { tipo: 'adrenalina' })).body?.erro?.codigo === 'EVENTO_SO_CLINICO'
        && (await so_fim(so_vm.body?.id, { desfecho: 'falso_alarme' })).body?.desfecho === 'falso_alarme');
  await so_ac({ codigo: 'amarelo', local: 'Recepção principal', motivo: 'Acompanhante com dor torácica', gatilhos: ['preocupacao_equipe'] });
  const so_cc = (b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/sos/cart-checks', { carrinho: 'Carrinho da central de infusão', lacre: '004512', ...b });
  check('carrinho com falha sem pendência → 400', (await so_cc({ itens_ok: true, desfibrilador_ok: false, validades_ok: true })).status === 400);
  const so_c1 = await so_cc({ itens_ok: false, desfibrilador_ok: true, validades_ok: true, pendencias: 'Faltando 2 ampolas de adrenalina (usadas no SOS)' });
  const so_c2 = await so_cc({ lacre: '004513', itens_ok: true, desfibrilador_ok: true, validades_ok: true });
  check('checagens do carrinho: com pendência e reposto', so_c1.status === 201 && !so_c1.body.ok && so_c2.body?.ok === true, [so_c1.body, so_c2.body]);
  const so_pn = (await call('recepcao', 'GET', '/api/v1/sos')).body;
  check('painel: 1 aberto, 1 azul, 2 amarelos, 1 fora da meta, 1 retorno da circulação, carrinho checado hoje, 1 pendência', so_pn?.resumo?.abertos === 1
        && so_pn.resumo.azul_30_dias === 1 && so_pn.resumo.amarelo_30_dias === 2 && so_pn.resumo.nao_clinicos_30_dias === 1 && so_pn.resumo.fora_da_meta_30_dias === 1
        && so_pn.resumo.rosc_30_dias === 1 && so_pn.resumo.carrinhos_sem_checagem_hoje.length === 0 && so_pn.resumo.checagens_com_pendencia_7_dias === 1
        && so_pn.carrinhos[0]?.lacre === '004513', so_pn?.resumo);
  const so_tl = (await call('recepcao', 'GET', '/api/v1/records/timeline?prontuario=PR-000101&tipo=sos')).body?.eventos ?? [];
  check('o código azul aparece na linha do tempo do prontuário', so_tl.length === 1 && so_tl[0].situacao === 'rosc_sustentado', so_tl);

  section('11ze. Custos: centros de custo, rateio das contas, materiais ao custo médio, absorção e custo por procedimento');
  const cs_comp = today().slice(0, 7);
  check('recepção não vê custos → 403', (await call('recepcao', 'GET', `/api/v1/costs/report?competencia=${cs_comp}`)).status === 403);
  check('competência inválida → 400', (await call('faturamento', 'GET', '/api/v1/costs/report?competencia=2026-13')).status === 400);
  check('sem centros: o relatório avisa', (await call('faturamento', 'GET', `/api/v1/costs/report?competencia=${cs_comp}`)).body?.pendencias?.sem_centros === true);
  check('faturamento não carrega o catálogo → 403', (await call('faturamento', 'POST', '/api/v1/costs/centers/default', {})).status === 403);
  const cs_cat = await call('admin', 'POST', '/api/v1/costs/centers/default', {});
  check('catálogo padrão: 10 centros, 5 produtivos com salas; carregado uma vez', cs_cat.body?.incluidos === 10
        && cs_cat.body.centros.filter((c: any) => c.tipo === 'produtivo').length === 5 && cs_cat.body.centros.find((c: any) => c.codigo === 'QT')?.salas.join() === 'infusao'
        && (await call('admin', 'POST', '/api/v1/costs/centers/default', {})).body?.incluidos === 0, cs_cat.body?.incluidos);
  const cs_c = (k: string) => cs_cat.body?.centros?.find((c: any) => c.codigo === k);
  check('tipo de sala já usado por outro centro → 409', (await call('admin', 'POST', '/api/v1/costs/centers', { codigo: 'QT2', nome: 'Infusão 2', tipo: 'produtivo', salas: ['infusao'] })).body?.erro?.codigo === 'SALA_EM_USO');
  check('centro auxiliar com sala → 400', (await call('admin', 'POST', '/api/v1/costs/centers', { codigo: 'NUT', nome: 'Nutrição', tipo: 'auxiliar', salas: ['consultorio'] })).status === 400);
  const cs_rt = await call('admin', 'POST', '/api/v1/costs/centers', { codigo: 'RT', nome: 'Radioterapia', tipo: 'produtivo' });
  check('centro novo incluído e desativado', cs_rt.status === 201 && (await call('admin', 'POST', `/api/v1/costs/centers/${cs_rt.body.id}/deactivate`, {})).body?.centros
        ?.find((c: any) => c.codigo === 'RT')?.ativo === false, cs_rt.body);
  const cs_pg = await call('faturamento', 'POST', '/api/v1/payables', { descricao: 'Folha da enfermagem e administração', categoria: 'pessoal', valor: 10000, vencimento: today() });
  const cs_id = cs_pg.body?.titulos?.[0]?.id;
  const cs_rat = (id: string, rateio: unknown) => call('faturamento', 'POST', `/api/v1/costs/payables/${id}/allocation`, { rateio });
  check('rateio que não soma 100% → 400; centro repetido → 400', (await cs_rat(cs_id, [{ centro_id: cs_c('QT')?.id, percentual: 90 }])).status === 400
        && (await cs_rat(cs_id, [{ centro_id: cs_c('QT')?.id, percentual: 50 }, { centro_id: cs_c('QT')?.id, percentual: 50 }])).status === 400);
  check('centro desativado no rateio → 422', (await cs_rat(cs_id, [{ centro_id: cs_rt.body?.id, percentual: 100 }])).body?.erro?.codigo === 'CENTRO_INVALIDO');
  const cs_r1 = await cs_rat(cs_id, [{ centro_id: cs_c('ADM')?.id, percentual: 60 }, { centro_id: cs_c('QT')?.id, percentual: 40 }]);
  check('rateio 60% administração, 40% infusão', cs_r1.body?.rateio?.map((x: any) => `${x.codigo}:${x.valor}`).join() === 'ADM:6000,QT:4000', cs_r1.body);
  const cs_lista = (await call('faturamento', 'GET', `/api/v1/costs/payables?competencia=${cs_comp}`)).body?.contas ?? [];
  check('contas da competência com o rateio', cs_lista.find((c: any) => c.id === cs_id)?.rateio?.length === 2, cs_lista.length);
  const cs_rep = (await call('faturamento', 'GET', `/api/v1/costs/report?competencia=${cs_comp}`)).body;
  const cs_l = (k: string) => cs_rep?.centros?.find((c: any) => c.codigo === k);
  const cs_prod = (cs_rep?.centros ?? []).filter((c: any) => c.tipo === 'produtivo');
  const cs_recebido = cs_prod.reduce((s: number, c: any) => s + c.rateio_recebido, 0);
  check('relatório: infusão com 4.000 diretos, administração absorvida pelos produtivos proporcional aos atendimentos', cs_l('QT')?.despesas_diretas === 4000
        && cs_l('ADM')?.rateio_enviado === 6000 && cs_l('ADM')?.custo_total === 0 && Math.abs(cs_recebido - 6000) < 0.05 && cs_rep.totais.atendimentos > 0
        && cs_prod.every((c: any) => c.atendimentos === 0 || Math.abs(c.rateio_recebido - 6000 * c.atendimentos / cs_rep.totais.atendimentos) < 0.02), cs_rep?.centros);
  check('custo total dos produtivos = diretos + materiais (tudo absorvido)', Math.abs(cs_rep?.totais?.custo_total - (cs_rep?.totais?.despesas_diretas + cs_rep?.totais?.materiais)) < 0.05
        && cs_rep.totais.nao_absorvido === 0, cs_rep?.totais);
  check('resultado = receita − custo, custo por atendimento', cs_prod.every((c: any) => Math.abs(c.resultado - (c.receita - c.custo_total)) < 0.02
        && (c.atendimentos === 0 || Math.abs(c.custo_por_atendimento - c.custo_total / c.atendimentos) < 0.02)), cs_prod);
  check('pendências: contas sem rateio e itens sem preço de compra listados', cs_rep?.pendencias?.contas_sem_rateio >= 0 && Array.isArray(cs_rep.pendencias.itens_sem_preco)
        && typeof cs_rep.pendencias.baixas_sem_centro === 'number', cs_rep?.pendencias);
  const cs_proc = cs_rep?.procedimentos ?? [];
  check('custo por procedimento = material padrão + indireto do centro', cs_proc.length > 0 && cs_proc.every((p: any) => Math.abs(p.custo_estimado - (p.material_padrao + p.custo_indireto)) < 0.02
        && (p.centro === null || p.custo_indireto === (cs_rep.centros.find((c: any) => c.codigo === p.centro)?.custo_indireto_por_atendimento ?? 0))), cs_proc.slice(0, 3));
  await cs_rat(cs_id, [{ centro_id: cs_c('QT')?.id, percentual: 100 }]);
  const cs_rep2 = (await call('faturamento', 'GET', `/api/v1/costs/report?competencia=${cs_comp}`)).body;
  check('novo rateio substitui o anterior', cs_rep2?.centros?.find((c: any) => c.codigo === 'QT')?.despesas_diretas === 10000
        && cs_rep2.centros.find((c: any) => c.codigo === 'ADM')?.rateio_enviado === 0, cs_rep2?.centros?.find((c: any) => c.codigo === 'QT'));
  const cs_futuro = (await call('faturamento', 'GET', '/api/v1/payables?status=aberto')).body;
  const cs_luz = (cs_futuro?.titulos ?? cs_futuro?.contas ?? []).find((t: any) => t.vencimento === '2030-01-31');
  if (cs_luz) await cs_rat(cs_luz.id, [{ centro_id: cs_c('ADM')?.id, percentual: 100 }]);
  const cs_rep3 = (await call('faturamento', 'GET', '/api/v1/costs/report?competencia=2030-01')).body;
  check('competência sem atendimentos: custo de apoio fica não absorvido', !!cs_luz && cs_rep3?.totais?.nao_absorvido === cs_luz.valor && cs_rep3.totais.atendimentos === 0, cs_rep3?.totais);

  section('11zf. Orçamento anual por centro de custo: planejado x realizado, aprovação e reabertura');
  const oc_ano = Number(today().slice(0, 4)), oc_mes = Number(today().slice(5, 7));
  check('recepção não vê orçamento → 403', (await call('recepcao', 'GET', `/api/v1/budgets?ano=${oc_ano}`)).status === 403);
  const oc_v0 = (await call('faturamento', 'GET', `/api/v1/budgets?ano=${oc_ano}`)).body;
  check('ano sem orçamento: centros listados, orçamento nulo', oc_v0?.orcamento === null && oc_v0.centros.length >= 10 && oc_v0.meses_realizados === oc_mes, oc_v0?.orcamento);
  const oc_cr = await call('faturamento', 'POST', '/api/v1/budgets', { ano: oc_ano, base: 'zero' });
  check('orçamento do ano criado em rascunho, zerado', oc_cr.status === 201 && oc_cr.body?.orcamento?.situacao === 'rascunho' && oc_cr.body.totais.despesa_ano === 0, oc_cr.body?.orcamento);
  check('segundo orçamento no mesmo ano → 409', (await call('faturamento', 'POST', '/api/v1/budgets', { ano: oc_ano, base: 'zero' })).body?.erro?.codigo === 'ORCAMENTO_JA_EXISTE');
  const oc_id = oc_cr.body?.orcamento?.id;
  const oc_c = (k: string, v = oc_cr.body) => v?.centros?.find((c: any) => c.codigo === k);
  check('aprovar orçamento vazio → 422', (await call('admin', 'POST', `/api/v1/budgets/${oc_id}/approve`, {})).body?.erro?.codigo === 'ORCAMENTO_VAZIO');
  const oc_12 = (v: number) => Array(12).fill(v);
  check('lista com 11 meses → 400', (await call('faturamento', 'PUT', `/api/v1/budgets/${oc_id}/lines`, { centro_id: oc_c('QT')?.id, despesa: Array(11).fill(1) })).status === 400);
  check('receita em centro administrativo → 422', (await call('faturamento', 'PUT', `/api/v1/budgets/${oc_id}/lines`,
    { centro_id: oc_c('ADM')?.id, despesa: oc_12(1000), receita: oc_12(5) })).body?.erro?.codigo === 'RECEITA_SO_PRODUTIVO');
  await call('faturamento', 'PUT', `/api/v1/budgets/${oc_id}/lines`, { centro_id: oc_c('ADM')?.id, despesa: oc_12(1000) });
  const oc_l = await call('faturamento', 'PUT', `/api/v1/budgets/${oc_id}/lines`, { centro_id: oc_c('QT')?.id, despesa: oc_12(100), receita: oc_12(1_000_000) });
  const oc_qt = oc_c('QT', oc_l.body);
  check('linha da infusão: 12 meses, totais do ano', oc_qt?.despesa_ano === 1200 && oc_qt.receita_ano === 12_000_000 && oc_l.body.totais.despesa_ano === 13200
        && oc_l.body.totais.despesa_mensal[0] === 1100, oc_qt);
  check('realizado da infusão: contas rateadas do mês (10.000) contra 100/mês orçados → acima', oc_qt?.despesa_ate === 100 * oc_mes && oc_qt.despesa_real >= 10000
        && oc_qt.situacao === 'acima' && oc_qt.alertas.includes('despesa_acima') && oc_qt.despesa_real_mensal[oc_mes - 1] >= 10000
        && oc_qt.execucao_despesa_pct === Math.round(oc_qt.despesa_real / oc_qt.despesa_ate * 1000) / 10, oc_qt);
  check('receita muito abaixo do orçado → alerta', oc_qt?.alertas?.includes('receita_abaixo') && oc_qt.receita_real < oc_qt.receita_ate, oc_qt?.alertas);
  check('administração sem gasto no ano → ok', oc_c('ADM', oc_l.body)?.situacao === 'ok' && oc_c('ADM', oc_l.body)?.despesa_real === 0, oc_c('ADM', oc_l.body));
  check('faturamento não aprova → 403', (await call('faturamento', 'POST', `/api/v1/budgets/${oc_id}/approve`, {})).status === 403);
  const oc_ap = await call('admin', 'POST', `/api/v1/budgets/${oc_id}/approve`, {});
  check('administrador aprova', oc_ap.body?.orcamento?.situacao === 'aprovado' && !!oc_ap.body.orcamento.aprovado_em, oc_ap.body?.orcamento);
  check('orçamento aprovado não muda → 409', (await call('faturamento', 'PUT', `/api/v1/budgets/${oc_id}/lines`, { centro_id: oc_c('QT')?.id, despesa: oc_12(1) })).body?.erro?.codigo === 'ORCAMENTO_APROVADO');
  check('reabrir sem motivo → 400', (await call('admin', 'POST', `/api/v1/budgets/${oc_id}/reopen`, { motivo: 'erro' })).status === 400);
  const oc_re = await call('admin', 'POST', `/api/v1/budgets/${oc_id}/reopen`, { motivo: 'Revisão do orçamento da infusão no segundo semestre' });
  const oc_cl = await pool.connect();
  await oc_cl.query('BEGIN'); await oc_cl.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  const { rows: [oc_au] } = await oc_cl.query(`SELECT reason FROM audit_logs WHERE entity = 'budget' AND entity_id = $1 AND action = 'reabertura'`, [oc_id]);
  await oc_cl.query('COMMIT'); oc_cl.release();
  check('reaberto em rascunho, motivo na auditoria', oc_re.body?.orcamento?.situacao === 'rascunho' && oc_re.body.orcamento.aprovado_em === null && /segundo semestre/.test(oc_au?.reason ?? ''), oc_re.body?.orcamento);
  const oc_fut = await call('faturamento', 'POST', '/api/v1/budgets', { ano: 2031, base: 'realizado_anterior', reajuste_pct: 10 });
  const oc_cl2 = await pool.connect();
  await oc_cl2.query('BEGIN'); await oc_cl2.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  const { rows: [oc_luz] } = await oc_cl2.query(`SELECT sum(p.amount * a.percent / 100)::float AS v FROM payables p JOIN payable_allocations a ON a.payable_id = p.id
                                                  WHERE p.due_date >= '2030-01-01' AND p.due_date < '2030-02-01' AND p.status <> 'cancelado'`);
  await oc_cl2.query('COMMIT'); oc_cl2.release();
  check('orçamento de 2031 a partir do realizado de 2030 com reajuste de 10%', oc_fut.status === 201 && oc_fut.body.meses_realizados === 0
        && !!oc_luz && Math.abs(oc_c('ADM', oc_fut.body)?.despesa_mensal[0] - oc_luz.v * 1.1) < 0.011 && oc_luz.v > 0 && oc_c('ADM', oc_fut.body).despesa_mensal[1] === 0, oc_c('ADM', oc_fut.body)?.despesa_mensal);

  section('11zg. Patrimônio: tombamento, depreciação linear no custo do centro, transferência, baixa e inventário físico');
  const pt_hoje = today(), pt_ano = Number(pt_hoje.slice(0, 4)), pt_mes = Number(pt_hoje.slice(5, 7)), pt_comp = pt_hoje.slice(0, 7);
  const pt_mesAnt = pt_mes === 1 ? `${pt_ano - 1}-12-10` : `${pt_ano}-${String(pt_mes - 1).padStart(2, '0')}-10`;
  check('recepção não vê patrimônio → 403', (await call('recepcao', 'GET', '/api/v1/assets')).status === 403);
  const pt_tc = await call('faturamento', 'POST', '/api/v1/assets', { descricao: 'Tomógrafo 64 canais', categoria: 'equipamento_medico', data_aquisicao: `${pt_ano - 2}-01-15`,
    valor_aquisicao: 120000, centro_id: cs_c('DIAG')?.id, equipamento_id: EQ_TC, numero_serie: 'TC64-0099', nota_fiscal: '12345' });
  const pt_n = 24 + pt_mes - 1;
  check('tomógrafo tombado: plaqueta, vida útil padrão de 120 meses, sala do equipamento, depreciação de 1.000/mês',
        pt_tc.status === 201 && /^PAT-\d{4}-\d{6}$/.test(pt_tc.body.codigo) && pt_tc.body.vida_util_meses === 120 && pt_tc.body.sala?.id === TC_ROOM
        && pt_tc.body.depreciacao_mensal === 1000 && pt_tc.body.depreciacao_acumulada === 1000 * pt_n && pt_tc.body.valor_contabil === 120000 - 1000 * pt_n
        && pt_tc.body.historico?.[0]?.tipo === 'tombamento', pt_tc.body);
  check('mesmo equipamento tombado de novo → 409', (await call('faturamento', 'POST', '/api/v1/assets', { descricao: 'Tomógrafo', categoria: 'equipamento_medico',
    data_aquisicao: pt_hoje, valor_aquisicao: 1000, equipamento_id: EQ_TC })).body?.erro?.codigo === 'EQUIPAMENTO_JA_TOMBADO');
  check('residual maior que o valor → 400; aquisição futura → 422', (await call('faturamento', 'POST', '/api/v1/assets', { descricao: 'Maca', categoria: 'mobiliario',
    data_aquisicao: pt_hoje, valor_aquisicao: 1000, valor_residual: 1000 })).status === 400
    && (await call('faturamento', 'POST', '/api/v1/assets', { descricao: 'Maca', categoria: 'mobiliario', data_aquisicao: `${pt_ano + 1}-01-01`, valor_aquisicao: 1000 })).body?.erro?.codigo === 'DATA_FUTURA');
  const pt_nb = await call('faturamento', 'POST', '/api/v1/assets', { descricao: 'Notebook da recepção', categoria: 'informatica', data_aquisicao: pt_mesAnt,
    valor_aquisicao: 6000, centro_id: cs_c('ADM')?.id });
  check('informática: vida útil de 60 meses, deprecia a partir do mês seguinte (100 neste mês)', pt_nb.body?.vida_util_meses === 60 && pt_nb.body.depreciacao_acumulada === 100, pt_nb.body);
  const pt_vei = await call('faturamento', 'POST', '/api/v1/assets', { descricao: 'Van de transporte de pacientes', categoria: 'veiculo', data_aquisicao: `${pt_ano - 6}-03-01`,
    valor_aquisicao: 50000, valor_residual: 5000, centro_id: cs_c('ADM')?.id, sala_id: '40000000-0000-4000-8000-000000000001' });
  check('veículo de 6 anos: totalmente depreciado até o residual', pt_vei.body?.totalmente_depreciado === true && pt_vei.body.valor_contabil === 5000
        && pt_vei.body.depreciacao_acumulada === 45000, pt_vei.body);
  const pt_cus = (await call('faturamento', 'GET', `/api/v1/costs/report?competencia=${pt_comp}`)).body;
  check('custos do mês: depreciação no centro do bem (diagnóstico 1.000; administração 100, a van já não deprecia)',
        pt_cus?.centros?.find((c: any) => c.codigo === 'DIAG')?.depreciacao === 1000 && pt_cus.centros.find((c: any) => c.codigo === 'ADM')?.depreciacao === 100
        && pt_cus.totais.depreciacao === 1100 && pt_cus.pendencias.depreciacao_sem_centro === 0, pt_cus?.totais);
  const pt_l = (await call('faturamento', 'GET', '/api/v1/assets')).body;
  check('lista: 3 bens ativos, totais de aquisição e valor contábil, depreciação do mês', pt_l?.totais?.quantidade === 3 && pt_l.totais.valor_aquisicao === 176000
        && pt_l.totais.depreciacao_do_mes === 1100 && pt_l.totais.totalmente_depreciados === 1 && pt_l.categorias.length === 7, pt_l?.totais);
  check('busca pelo número de série', (await call('faturamento', 'GET', '/api/v1/assets?busca=TC64')).body?.bens?.length === 1);
  check('transferência sem mudança → 422', (await call('faturamento', 'POST', `/api/v1/assets/${pt_nb.body?.id}/transfer`, { centro_id: cs_c('ADM')?.id, motivo: 'Teste' })).body?.erro?.codigo === 'SEM_MUDANCA');
  const pt_tr = await call('faturamento', 'POST', `/api/v1/assets/${pt_nb.body?.id}/transfer`, { centro_id: cs_c('AMB')?.id, sala_id: '40000000-0000-4000-8000-000000000002', motivo: 'Remanejado para o consultório 2' });
  check('transferido para o ambulatório, histórico com origem e destino', pt_tr.body?.centro?.codigo === 'AMB' && pt_tr.body.historico.length === 2
        && pt_tr.body.historico[1].de_centro === 'ADM' && pt_tr.body.historico[1].para_centro === 'AMB', pt_tr.body?.historico);
  // inventário
  const pt_inv = await call('faturamento', 'POST', '/api/v1/assets/inventories', {});
  check('inventário aberto com os 3 bens ativos', pt_inv.status === 201 && /^INV-\d{4}-\d{6}$/.test(pt_inv.body.codigo) && pt_inv.body.total === 3 && pt_inv.body.conferidos === 0, pt_inv.body);
  check('segundo inventário aberto → 409', (await call('faturamento', 'POST', '/api/v1/assets/inventories', {})).body?.erro?.codigo === 'INVENTARIO_ABERTO');
  const pt_conf = (b: unknown) => call('faturamento', 'POST', `/api/v1/assets/inventories/${pt_inv.body?.id}/counts`, b);
  check('plaqueta inexistente → 404', (await pt_conf({ codigo: 'PAT-1999-000001', estado: 'bom' })).body?.erro?.codigo === 'PLAQUETA_NAO_ENCONTRADA');
  const pt_c1 = await pt_conf({ codigo: pt_tc.body?.codigo.toLowerCase(), estado: 'bom' });
  const pt_c2 = await pt_conf({ codigo: pt_vei.body?.codigo, estado: 'ruim', sala_id: '40000000-0000-4000-8000-000000000003', observacao: 'Encontrada no pátio' });
  check('conferência: tomógrafo no lugar; van em outra sala e em mau estado', pt_c1.body?.sala_divergente === false && pt_c2.body?.sala_divergente === true
        && pt_c2.body.inventario.conferidos === 2 && pt_c2.body.inventario.divergencias_sala.length === 1 && pt_c2.body.inventario.em_mau_estado[0]?.estado === 'ruim', pt_c2.body?.inventario);
  // baixa
  check('faturamento não baixa bem → 403', (await call('faturamento', 'POST', `/api/v1/assets/${pt_nb.body?.id}/dispose`, { data: pt_hoje, motivo: 'sucata', justificativa: 'Placa-mãe queimada' })).status === 403);
  check('venda sem valor → 422', (await call('admin', 'POST', `/api/v1/assets/${pt_nb.body?.id}/dispose`, { data: pt_hoje, motivo: 'venda', justificativa: 'Venda para funcionário' })).body?.erro?.codigo === 'VALOR_OBRIGATORIO');
  const pt_bx = await call('admin', 'POST', `/api/v1/assets/${pt_nb.body?.id}/dispose`, { data: pt_hoje, motivo: 'venda', valor: 5000, justificativa: 'Venda para funcionário' });
  check('notebook vendido no mês: sem depreciação no mês da baixa, prejuízo de 1.000', pt_bx.body?.situacao === 'baixado' && pt_bx.body.valor_contabil_na_baixa === 6000
        && pt_bx.body.resultado_baixa === -1000 && pt_bx.body.historico.at(-1)?.tipo === 'baixa', pt_bx.body);
  check('bem baixado não é transferido → 409', (await call('faturamento', 'POST', `/api/v1/assets/${pt_nb.body?.id}/transfer`, { centro_id: cs_c('ADM')?.id, motivo: 'Volta' })).body?.erro?.codigo === 'BEM_BAIXADO');
  check('bem baixado não entra no custo do mês', (await call('faturamento', 'GET', `/api/v1/costs/report?competencia=${pt_comp}`)).body?.totais?.depreciacao === 1000);
  const pt_enc = await call('faturamento', 'POST', `/api/v1/assets/inventories/${pt_inv.body?.id}/close`, {});
  check('inventário encerrado: 2 bens ativos, ambos conferidos, resumo guardado', pt_enc.body?.situacao === 'encerrado' && pt_enc.body.total === 2 && pt_enc.body.faltantes.length === 0
        && pt_enc.body.divergencias_sala.length === 1, pt_enc.body);
  check('conferir em inventário encerrado → 409', (await pt_conf({ codigo: pt_tc.body?.codigo, estado: 'bom' })).body?.erro?.codigo === 'INVENTARIO_ENCERRADO');
  const pt_inv2 = await call('faturamento', 'POST', '/api/v1/assets/inventories', {});
  await call('faturamento', 'POST', `/api/v1/assets/inventories/${pt_inv2.body?.id}/close`, {});
  const pt_li = (await call('faturamento', 'GET', '/api/v1/assets/inventories')).body?.inventarios ?? [];
  check('novo inventário encerrado sem conferir: os 2 bens faltantes; lista de inventários', pt_li.length === 2 && pt_li[0].faltantes === 2 && pt_li[1].faltantes === 0, pt_li);
  check('detalhe do bem: última conferência', (await call('faturamento', 'GET', `/api/v1/assets/${pt_vei.body?.id}`)).body?.ultima_conferencia?.estado === 'ruim');

  section('11zh. Controle bancário: contas, extrato OFX/CSV sem duplicar, conciliação sugerida, automática e manual');
  const bc_h = today(), bc_d = (n: number) => addD(bc_h, n);
  const bc_ofxd = (d: string) => d.replaceAll('-', '') + '120000[-3:BRT]';
  check('recepção não vê contas bancárias → 403', (await call('recepcao', 'GET', '/api/v1/bank/accounts')).status === 403);
  const bc_nova = { banco_codigo: '001', banco_nome: 'Banco do Brasil', agencia: '1234-5', numero: '98765-0', apelido: 'Conta movimento', saldo_abertura: 50000, data_abertura: bc_d(-30) };
  check('faturamento não cadastra conta → 403', (await call('faturamento', 'POST', '/api/v1/bank/accounts', bc_nova)).status === 403);
  const bc_c = await call('admin', 'POST', '/api/v1/bank/accounts', bc_nova);
  const bc_id = bc_c.body?.contas?.find((c: any) => c.apelido === 'Conta movimento')?.id;
  check('conta cadastrada com saldo de abertura', bc_c.status === 201 && !!bc_id && bc_c.body.contas.find((c: any) => c.id === bc_id).saldo === 50000, bc_c.body);
  check('mesma conta de novo → 409', (await call('admin', 'POST', '/api/v1/bank/accounts', bc_nova)).body?.erro?.codigo === 'CONTA_JA_EXISTE');
  const bc_pag = async (descricao: string, valor: number, dias: number, forma = 'pix') => {
    const t = await call('faturamento', 'POST', '/api/v1/payables', { descricao, categoria: 'servicos', valor, vencimento: bc_h });
    const id = t.body?.titulos?.[0]?.id;
    await call('faturamento', 'POST', `/api/v1/payables/${id}/pay`, { data_pagamento: bc_d(dias), forma });
    return id as string;
  };
  const bc_pA = await bc_pag('Laudo terceirizado', 1234.56, -2), bc_pB = await bc_pag('Coleta de resíduos', 777.77, -1);
  const bc_pC = await bc_pag('Dedetização bloco A', 300, -3), bc_pD = await bc_pag('Dedetização bloco B', 300, -3);
  const bc_pE = await bc_pag('Chaveiro', 50, -10);
  const bc_cl = await pool.connect();
  await bc_cl.query('BEGIN'); await bc_cl.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  const { rows: [bc_rep] } = await bc_cl.query(
    `SELECT ip.id, ip.credit_date::text AS d, (SELECT sum(paid_amount) FROM insurer_payment_items x WHERE x.payment_id = ip.id)::float AS v
       FROM insurer_payments ip WHERE ip.status = 'registrado' AND ip.credit_date >= $1 ORDER BY ip.created_at LIMIT 1`, [bc_d(-25)]);
  const { rows: [bc_par] } = await bc_cl.query(
    `SELECT id, (billed_at AT TIME ZONE 'America/Sao_Paulo')::date::text AS d, amount_expected::float AS v FROM financial_records
      WHERE status = 'particular_pago' AND amount_expected > 0 ORDER BY billed_at DESC LIMIT 1`);
  await bc_cl.query('COMMIT'); bc_cl.release();
  check('base: repasse de convênio e particular pago já registrados', !!bc_rep?.v && !!bc_par?.v, { bc_rep, bc_par });
  const bc_t = (fitid: string, d: string, v: number, memo: string) => `<STMTTRN>\n<TRNTYPE>${v < 0 ? 'DEBIT' : 'CREDIT'}\n<DTPOSTED>${bc_ofxd(d)}\n<TRNAMT>${v.toFixed(2)}\n<FITID>${fitid}\n<MEMO>${memo}\n</STMTTRN>`;
  const bc_ofx = `OFXHEADER:100\nDATA:OFXSGML\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>\n${[
    bc_t('A1', bc_d(-2), -1234.56, 'PIX ENVIADO LAUDOS LTDA'), bc_t('A2', bc_d(-1), -777.77, 'PAG BOLETO RESIDUOS'),
    bc_t('A3', bc_d(-3), -300, 'PIX DEDETIZADORA'), bc_t('A4', bc_d(-3), -300, 'PIX DEDETIZADORA'),
    bc_t('A5', bc_rep?.d ?? bc_h, bc_rep?.v ?? 1, 'TED CONVENIO'), bc_t('A6', bc_par?.d ?? bc_h, bc_par?.v ?? 1, 'PIX RECEBIDO PACIENTE'),
    bc_t('A7', bc_d(-1), -12.9, 'TARIFA PACOTE SERVICOS'), bc_t('A8', bc_d(-1), 5.43, 'RENDE FACIL'), bc_t('A9', bc_d(-40), -99, 'ANTIGO')].join('\n')}\n</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const bc_imp = await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/import`, { formato: 'ofx', conteudo: bc_ofx });
  check('OFX importado: 9 lidos, 8 incluídos, 1 anterior à abertura ignorado', bc_imp.body?.lidos === 9 && bc_imp.body.incluidos === 8 && bc_imp.body.ignorados_antes_da_abertura === 1, bc_imp.body);
  check('mesmo OFX de novo não duplica', (await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/import`, { formato: 'ofx', conteudo: bc_ofx })).body?.duplicados === 8);
  const bc_br = bc_d(-1).split('-').reverse().join('/');
  const bc_csv = `Data;Histórico;Valor\n${bc_br};TED RECEBIDA CONTA POUPANCA;1.500,00\nSaldo do dia;;51.000,00\n`;
  const bc_ci = await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/import`, { formato: 'csv', conteudo: bc_csv });
  check('CSV com data dd/mm/aaaa e valor 1.500,00; cabeçalho e saldo ignorados; reimportar não duplica', bc_ci.body?.incluidos === 1
        && (await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/import`, { formato: 'csv', conteudo: bc_csv })).body?.duplicados === 1, bc_ci.body);
  check('arquivo sem lançamentos → 422', (await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/import`, { formato: 'csv', conteudo: 'nada aqui de util' })).body?.erro?.codigo === 'ARQUIVO_SEM_LANCAMENTOS');
  const bc_ext = async (q = '') => (await call('faturamento', 'GET', `/api/v1/bank/accounts/${bc_id}/statement?de=${bc_d(-30)}${q}`)).body;
  const bc_e1 = await bc_ext();
  const bc_l = (desc: string, n = 0) => bc_e1?.linhas?.filter((l: any) => l.descricao === desc)[n];
  const bc_sug = (await call('faturamento', 'GET', `/api/v1/bank/lines/${bc_l('PIX ENVIADO LAUDOS LTDA')?.id}/suggestions`)).body;
  check('sugestão: a conta paga de mesmo valor a 2 dias', bc_sug?.candidatos?.[0]?.tipo === 'conta_pagar' && bc_sug.candidatos[0].id === bc_pA && bc_sug.candidatos[0].dias === 0, bc_sug);
  const bc_auto = (await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/auto-match`, {})).body;
  check('conciliação automática: 4 pares únicos (2 contas, repasse, particular); as duas de 300 ficam ambíguas', bc_auto?.conciliados === 4 && bc_auto.ambiguos === 2, bc_auto);
  const bc_m = (id: string, b: unknown) => call('faturamento', 'POST', `/api/v1/bank/lines/${id}/match`, b);
  const bc_3a = bc_l('PIX DEDETIZADORA', 0)?.id, bc_3b = bc_l('PIX DEDETIZADORA', 1)?.id;
  check('conciliação manual da primeira de 300', (await bc_m(bc_3a, { tipo: 'conta_pagar', id: bc_pC })).body?.conciliacao?.referencia?.includes('Dedetização bloco A'));
  check('o mesmo título em outro lançamento → 409', (await bc_m(bc_3b, { tipo: 'conta_pagar', id: bc_pC })).body?.erro?.codigo === 'TITULO_JA_CONCILIADO');
  await bc_m(bc_3b, { tipo: 'conta_pagar', id: bc_pD });
  check('valor diferente → 422; recebimento numa saída → 422', (await bc_m(bc_l('TARIFA PACOTE SERVICOS')?.id, { tipo: 'conta_pagar', id: bc_pE })).body?.erro?.codigo === 'VALOR_DIFERENTE'
        && (await bc_m(bc_l('TARIFA PACOTE SERVICOS')?.id, { tipo: 'particular', id: bc_par?.id })).body?.erro?.codigo === 'SINAL_INCOMPATIVEL');
  check('tarifa numa entrada → 422; "outros" sem observação → 400', (await bc_m(bc_l('RENDE FACIL')?.id, { tipo: 'ajuste', categoria: 'tarifa' })).body?.erro?.codigo === 'SINAL_INCOMPATIVEL'
        && (await bc_m(bc_l('RENDE FACIL')?.id, { tipo: 'ajuste', categoria: 'outros' })).status === 400);
  await bc_m(bc_l('TARIFA PACOTE SERVICOS')?.id, { tipo: 'ajuste', categoria: 'tarifa' });
  await bc_m(bc_l('RENDE FACIL')?.id, { tipo: 'ajuste', categoria: 'rendimento' });
  const bc_ted = bc_l('TED RECEBIDA CONTA POUPANCA');
  check('ajuste de transferência entre contas', (await bc_m(bc_ted?.id, { tipo: 'ajuste', categoria: 'transferencia', observacao: 'Resgate da poupança' })).body?.conciliacao?.referencia === 'Transferência entre contas: Resgate da poupança');
  check('lançamento já conciliado → 409', (await bc_m(bc_ted?.id, { tipo: 'ajuste', categoria: 'outros', observacao: 'teste de novo' })).body?.erro?.codigo === 'JA_CONCILIADO');
  const bc_e2 = await bc_ext();
  const bc_mov = -1234.56 - 777.77 - 600 + (bc_rep?.v ?? 0) + (bc_par?.v ?? 0) - 12.9 + 5.43 + 1500;
  check('extrato: saldo inicial = abertura, final = abertura + lançamentos, tudo conciliado', bc_e2?.saldo_inicial === 50000 && Math.abs(bc_e2.saldo_final - (50000 + bc_mov)) < 0.01
        && bc_e2.pendentes === 0 && bc_e2.conciliados === 9 && bc_e2.linhas.at(-1).saldo === bc_e2.saldo_final, { ini: bc_e2?.saldo_inicial, fim: bc_e2?.saldo_final, p: bc_e2?.pendentes });
  check('desfazer sem motivo → 400', (await call('faturamento', 'POST', `/api/v1/bank/lines/${bc_ted?.id}/unmatch`, {})).status === 400);
  const bc_un = await call('faturamento', 'POST', `/api/v1/bank/lines/${bc_ted?.id}/unmatch`, { motivo: 'Era aplicação, não poupança' });
  check('conciliação desfeita: lançamento pendente de novo', bc_un.body?.conciliacao === null && (await bc_ext('&situacao=pendentes'))?.linhas?.length === 1, bc_un.body);
  check('conta com pendências não é desativada → 409', (await call('admin', 'POST', `/api/v1/bank/accounts/${bc_id}/deactivate`, {})).body?.erro?.codigo === 'CONTA_COM_PENDENCIAS');
  const bc_lc = (await call('faturamento', 'GET', '/api/v1/bank/accounts')).body;
  check('contas: saldo e pendências; conta paga há 10 dias sem lançamento no extrato aparece', Math.abs(bc_lc?.contas?.find((c: any) => c.id === bc_id)?.saldo - (50000 + bc_mov)) < 0.01
        && bc_lc.totais.pendentes === 1 && bc_lc.nao_encontrados.contas_pagas >= 1 && bc_lc.nao_encontrados.valor_contas_pagas >= 50, bc_lc?.nao_encontrados);
  check('lançamento manual com data futura → 422; manual válido', (await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/lines`, { data: bc_d(1), valor: -10, descricao: 'Futuro' })).body?.erro?.codigo === 'DATA_FUTURA'
        && (await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/lines`, { data: bc_h, valor: -8.5, descricao: 'Tarifa de TED' })).status === 201);

  section('11zi. Visitas: portaria com atendimento do dia, limites, documento, menores, precauções e restrições');
  const vs_cl = await pool.connect();
  await vs_cl.query('BEGIN'); await vs_cl.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  // atendimento em curso agora para o João (a agenda do e2e é toda futura)
  const { rows: [vs_at] } = await vs_cl.query(
    `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, specialty_id, professional_id, room_id, start_at, end_at, source, created_by)
     SELECT '10000000-0000-4000-8000-000000000001', 'VIS-E2E-000001', 'consulta', 'retorno', 'em_atendimento', p.id, '70000000-0000-4000-8000-000000000001',
            '20000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000008', '40000000-0000-4000-8000-000000000003',
            -- começa há 10 min, mas nunca antes da meia-noite de hoje no fuso do hospital (o e2e roda a qualquer hora)
            greatest(now() - interval '10 minutes', date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'),
            now() + interval '50 minutes', 'recepcao', 'e2e'
       FROM patients p WHERE p.medical_record = 'PR-000102' RETURNING id`);
  const vs_p1 = { pr: 'PR-000102' };
  const { rows: [vs_p0] } = await vs_cl.query(
    `SELECT p.medical_record AS pr FROM patients p WHERE NOT EXISTS (SELECT 1 FROM appointments a WHERE a.patient_id = p.id
       AND (a.start_at AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date)
       AND NOT EXISTS (SELECT 1 FROM bed_reservations b JOIN appointments a ON a.id = b.appointment_id WHERE a.patient_id = p.id AND b.status = 'ocupado') ORDER BY p.medical_record LIMIT 1`);
  await vs_cl.query('COMMIT'); vs_cl.release();
  check('base: paciente com atendimento hoje e paciente sem', !!vs_at && !!vs_p0, { vs_at, vs_p0 });
  const vs_ent = (b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/visits', { prontuario: vs_p1?.pr, parentesco: 'filho(a)', ...b });
  const vs_q0 = (await call('recepcao', 'GET', `/api/v1/visits/patient?prontuario=${vs_p0?.pr}`)).body;
  check('paciente sem atendimento hoje: não pode receber visita', vs_q0?.atendimento === null && vs_q0.pode_entrar.visitante === false
        && (await call('recepcao', 'POST', '/api/v1/visits', { prontuario: vs_p0?.pr, tipo: 'visitante', nome: 'Fulano de Tal', doc_tipo: 'rg', doc_numero: '1234567', parentesco: 'amigo' })).body?.erro?.codigo === 'PACIENTE_SEM_ATENDIMENTO');
  const vs_q1 = (await call('recepcao', 'GET', `/api/v1/visits/patient?prontuario=${vs_p1?.pr}`)).body;
  check('paciente com atendimento hoje: local e vagas', !!vs_q1?.atendimento?.protocolo && vs_q1.pode_entrar.acompanhante === true && vs_q1.dentro.visitantes === 0, vs_q1);
  check('CPF com 10 dígitos → 400', (await vs_ent({ tipo: 'acompanhante', nome: 'Ana Souza', doc_tipo: 'cpf', doc_numero: '123.456.789-0' })).status === 400);
  const vs_a1 = await vs_ent({ tipo: 'acompanhante', nome: 'Ana Souza', doc_tipo: 'cpf', doc_numero: '529.982.247-25', nascimento: '1990-05-01' });
  check('acompanhante entra com crachá', vs_a1.status === 201 && /^VIS-\d{4}-\d{6}$/.test(vs_a1.body.cracha) && !!vs_a1.body.local, vs_a1.body);
  check('acompanhante menor de idade → 422', (await vs_ent({ tipo: 'acompanhante', nome: 'Pedro Souza', doc_tipo: 'rg', doc_numero: 'MG1234567', nascimento: addD(today(), -365 * 15) })).body?.erro?.codigo === 'ACOMPANHANTE_MENOR');
  check('segundo acompanhante → 409', (await vs_ent({ tipo: 'acompanhante', nome: 'Carlos Souza', doc_tipo: 'rg', doc_numero: 'SP998877' })).body?.erro?.codigo === 'LIMITE_DE_VISITANTES');
  check('mesma pessoa já dentro → 409', (await vs_ent({ tipo: 'visitante', nome: 'Ana Souza', doc_tipo: 'cpf', doc_numero: '52998224725' })).body?.erro?.codigo === 'VISITANTE_JA_DENTRO');
  const vs_crianca = { tipo: 'visitante', nome: 'Lia Souza', doc_tipo: 'outro', doc_numero: 'CERT-00991', nascimento: addD(today(), -365 * 8) };
  check('visitante de 8 anos sem autorização → 422', (await vs_ent(vs_crianca)).body?.erro?.codigo === 'MENOR_SEM_AUTORIZACAO');
  const vs_v1 = await vs_ent({ ...vs_crianca, autorizacao_menor: 'Autorizada pela enfermeira Fernanda' });
  const vs_v2 = await vs_ent({ tipo: 'visitante', nome: 'Bruno Lima', doc_tipo: 'rg', doc_numero: 'RJ445566' });
  check('dois visitantes dentro; terceiro → 409', vs_v1.status === 201 && vs_v2.status === 201
        && (await vs_ent({ tipo: 'visitante', nome: 'Carla Dias', doc_tipo: 'rg', doc_numero: 'BA112233' })).body?.erro?.codigo === 'LIMITE_DE_VISITANTES');
  const vs_s1 = await call('recepcao', 'POST', '/api/v1/visits/exit', { cracha: vs_v1.body?.cracha?.toLowerCase() });
  check('saída pelo crachá; saída de novo → 409', vs_s1.body?.saidas_hoje?.some((v: any) => v.cracha === vs_v1.body.cracha)
        && (await call('recepcao', 'POST', `/api/v1/visits/${vs_v1.body?.id}/exit`, {})).body?.erro?.codigo === 'JA_SAIU', vs_s1.body?.totais);
  check('impedir pessoa sem documento → 400', (await call('recepcao', 'POST', '/api/v1/visits/restrictions', { prontuario: vs_p1?.pr, tipo: 'pessoa', motivo: 'Pedido da família', solicitado_por: 'Filha do paciente' })).status === 400);
  const vs_r1 = await call('recepcao', 'POST', '/api/v1/visits/restrictions', { prontuario: vs_p1?.pr, tipo: 'pessoa', doc_tipo: 'rg', doc_numero: 'rj-445.566',
    nome_pessoa: 'Bruno Lima', motivo: 'Pedido do paciente', solicitado_por: 'O próprio paciente' });
  check('pessoa impedida (documento normalizado); quem está dentro aparece com alerta', vs_r1.status === 201 && vs_r1.body.restricoes.length === 1
        && (await call('recepcao', 'GET', '/api/v1/visits')).body?.dentro?.find((v: any) => v.id === vs_v2.body?.id)?.alertas?.includes('restricao'), vs_r1.body?.restricoes);
  await call('recepcao', 'POST', `/api/v1/visits/${vs_v2.body?.id}/exit`, {});
  check('pessoa impedida não entra → 409', (await vs_ent({ tipo: 'visitante', nome: 'Bruno Lima', doc_tipo: 'rg', doc_numero: 'RJ445566' })).body?.erro?.codigo === 'VISITANTE_IMPEDIDO');
  const vs_pc = await call('recepcao', 'POST', '/api/v1/ccih/precautions', { prontuario: vs_p1?.pr, tipo: 'contato', motivo: 'Teste da portaria: KPC' });
  const vs_vis3 = { tipo: 'visitante', nome: 'Carla Dias', doc_tipo: 'rg', doc_numero: 'BA112233' };
  check('paciente em precaução: sem orientação → 422; orientado entra', (await vs_ent(vs_vis3)).body?.erro?.codigo === 'ORIENTACAO_PRECAUCAO'
        && (await vs_ent({ ...vs_vis3, orientado_precaucao: true })).status === 201);
  const vs_pp = await call('recepcao', 'POST', '/api/v1/ccih/precautions', { prontuario: vs_p1?.pr, tipo: 'protetora', motivo: 'Neutropenia febril' });
  check('precaução protetora: visitante não entra', (await vs_ent({ tipo: 'visitante', nome: 'Davi Reis', doc_tipo: 'rg', doc_numero: 'PE776655', orientado_precaucao: true })).body?.erro?.codigo === 'PRECAUCAO_PROTETORA');
  const vs_r2 = await call('recepcao', 'POST', '/api/v1/visits/restrictions', { prontuario: vs_p1?.pr, tipo: 'suspensas', motivo: 'Paciente instável', solicitado_por: 'Dr. Bruno' });
  check('visitas suspensas: ninguém entra; suspender de novo → 409', vs_r2.status === 201 && vs_r2.body.pode_entrar.acompanhante === false
        && (await vs_ent({ tipo: 'visitante', nome: 'Davi Reis', doc_tipo: 'rg', doc_numero: 'PE776655', orientado_precaucao: true })).body?.erro?.codigo === 'VISITAS_SUSPENSAS'
        && (await call('recepcao', 'POST', '/api/v1/visits/restrictions', { prontuario: vs_p1?.pr, tipo: 'suspensas', motivo: 'De novo', solicitado_por: 'Dr. Bruno' })).body?.erro?.codigo === 'RESTRICAO_JA_EXISTE');
  const vs_susp = vs_r2.body?.restricoes?.find((r: any) => r.tipo === 'suspensas');
  check('encerrar restrição sem motivo → 400', (await call('recepcao', 'POST', `/api/v1/visits/restrictions/${vs_susp?.id}/end`, {})).status === 400);
  const vs_fim = await call('recepcao', 'POST', `/api/v1/visits/restrictions/${vs_susp?.id}/end`, { motivo: 'Paciente estabilizado' });
  check('restrição encerrada: só a pessoa impedida continua', vs_fim.body?.restricoes?.length === 1 && vs_fim.body.restricoes[0].tipo === 'pessoa', vs_fim.body?.restricoes);
  for (const id of [vs_pc.body?.id, vs_pp.body?.id]) if (id) await call('admin', 'POST', `/api/v1/ccih/precautions/${id}/end`, { motivo: 'Fim do teste da portaria' });
  const vs_pn = (await call('farmacia', 'GET', '/api/v1/visits')).body;
  check('painel: dentro (acompanhante e 1 visitante orientado), saídas do dia, restrições ativas', vs_pn?.totais?.dentro === 2 && vs_pn.totais.acompanhantes === 1
        && vs_pn.saidas_hoje.length === 2 && vs_pn.dentro.some((v: any) => v.orientado_precaucao) && vs_pn.restricoes.length === 1 && vs_pn.totais.entradas_hoje === 4
        && vs_pn.dentro.every((v: any) => v.doc_final.startsWith('…')), vs_pn?.totais);

  section('11zj. SAC / Ouvidoria: manifestações com prazo em dias úteis, fluxo de resposta, reabertura e pesquisa de satisfação (NPS)');
  const ov_sql = async (q: string, args: unknown[] = []) => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
          const r = await c.query(q, args); await c.query('COMMIT'); return r; } finally { c.release(); }
  };
  await ov_sql(`UPDATE appointments SET status = 'realizado' WHERE protocol = 'VIS-E2E-000001'`);
  const ov_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'recepcao') => call(role, 'POST', `/api/v1/ombudsman${path}`, b);
  check('identificada sem nome → 400', (await ov_post('', { tipo: 'reclamacao', canal: 'presencial', area: 'recepcao', descricao: 'Demora no atendimento da recepção' })).status === 400);
  check('anônima com nome → 400', (await ov_post('', { tipo: 'reclamacao', canal: 'site', anonimo: true, nome: 'Fulano', area: 'recepcao', descricao: 'Demora no atendimento da recepção' })).status === 400);
  check('atendimento inexistente → 404', (await ov_post('', { tipo: 'elogio', canal: 'presencial', nome: 'Ana Souza', atendimento: 'XX-0000', area: 'medica', descricao: 'Ótimo atendimento do médico' })).status === 404);
  const ov_r1 = await ov_post('', { tipo: 'reclamacao', canal: 'whatsapp', nome: 'Ana Souza', contato: '(11) 98888-7777', atendimento: 'VIS-E2E-000001',
    area: 'recepcao', descricao: 'Esperei 2 horas na recepção sem nenhuma informação' });
  const ov_c1 = ov_r1.body;
  check('reclamação registrada: protocolo OUV, paciente pelo atendimento, prazo de 10 dias úteis', ov_r1.status === 201 && /^OUV-\d{4}-\d{6}$/.test(ov_c1.protocolo)
        && ov_c1.paciente?.prontuario === 'PR-000102' && ov_c1.situacao === 'aberta' && ov_c1.prazo > addD(today(), 13) && ov_c1.prazo <= addD(today(), 18)
        && ov_c1.historico.length === 1, ov_c1);
  const ov_r2 = await ov_post('', { tipo: 'denuncia', canal: 'site', anonimo: true, area: 'enfermagem', descricao: 'Profissional usando celular durante o preparo de medicação' });
  check('denúncia anônima: prioridade alta e prazo de 5 dias úteis', ov_r2.status === 201 && ov_r2.body.prioridade === 'alta' && ov_r2.body.nome === null
        && ov_r2.body.prazo < ov_c1.prazo && ov_r2.body.prazo >= addD(today(), 5), ov_r2.body);   // 5 dias úteis: de um sábado, a sexta seguinte (+6); de um domingo, +5
  check('responder antes de encaminhar → 409', (await ov_post(`/${ov_c1.id}/answer`, { resposta: 'Pedimos desculpas pela demora no atendimento.', meio: 'whatsapp' })).body?.erro?.codigo === 'ENCAMINHE_ANTES');
  check('parecer antes de encaminhar → 409', (await ov_post(`/${ov_c1.id}/opinion`, { texto: 'A recepção estava com uma pessoa a menos.' })).body?.erro?.codigo === 'SITUACAO_INVALIDA');
  const ov_e1 = await ov_post(`/${ov_c1.id}/forward`, { responsavel: 'Coordenação da recepção', observacao: 'Verificar escala do dia' });
  check('encaminhada: em análise com responsável', ov_e1.body?.situacao === 'em_analise' && ov_e1.body.responsavel === 'Coordenação da recepção', ov_e1.body);
  check('reclamação sem parecer não é respondida → 422', (await ov_post(`/${ov_c1.id}/answer`, { resposta: 'Pedimos desculpas pela demora no atendimento.', meio: 'whatsapp' })).body?.erro?.codigo === 'PARECER_OBRIGATORIO');
  await ov_post(`/${ov_c1.id}/opinion`, { texto: 'A recepção estava com uma pessoa a menos; escala revista.' });
  check('resposta curta → 400; quem deixou contato precisa de retorno → 422',
        (await ov_post(`/${ov_c1.id}/answer`, { resposta: 'Desculpe.', meio: 'whatsapp' })).status === 400
        && (await ov_post(`/${ov_c1.id}/answer`, { resposta: 'Pedimos desculpas pela demora no atendimento.', meio: 'sem_retorno' })).body?.erro?.codigo === 'RETORNO_OBRIGATORIO');
  const ov_a1 = await ov_post(`/${ov_c1.id}/answer`, { resposta: 'Pedimos desculpas pela demora; a escala da recepção foi reforçada.', meio: 'whatsapp' });
  check('respondida no prazo', ov_a1.body?.situacao === 'respondida' && ov_a1.body.resposta?.no_prazo === true && ov_a1.body.historico.length === 4, ov_a1.body);
  check('encerrar com avaliação 6 → 400', (await ov_post(`/${ov_c1.id}/close`, { satisfacao: 6 })).status === 400);
  const ov_f1 = await ov_post(`/${ov_c1.id}/close`, { satisfacao: 2, resolvida: false });
  check('encerrada com avaliação', ov_f1.body?.situacao === 'encerrada' && ov_f1.body.encerramento?.satisfacao === 2 && ov_f1.body.encerramento.resolvida === false, ov_f1.body);
  check('reabrir sem motivo → 400', (await ov_post(`/${ov_c1.id}/reopen`, {})).status === 400);
  const ov_ro = await ov_post(`/${ov_c1.id}/reopen`, { motivo: 'A paciente voltou e esperou de novo' });
  check('reaberta: em análise, novo prazo de 5 dias úteis, resposta limpa', ov_ro.body?.situacao === 'em_analise' && ov_ro.body.reaberturas === 1 && ov_ro.body.resposta === null
        && ov_ro.body.prazo < ov_c1.prazo && ov_ro.body.historico.at(-1)?.tipo === 'reabertura', ov_ro.body);
  await ov_post(`/${ov_c1.id}/answer`, { resposta: 'Conversamos com a equipe e ajustamos o fluxo de chamada.', meio: 'telefone' });
  await ov_post(`/${ov_c1.id}/close`, { satisfacao: 4, resolvida: true });
  await ov_sql(`UPDATE ombudsman_cases SET closed_at = now() - interval '31 days' WHERE id = $1`, [ov_c1.id]);
  check('reabrir depois de 30 dias → 422', (await ov_post(`/${ov_c1.id}/reopen`, { motivo: 'Mais uma tentativa de reabrir' })).body?.erro?.codigo === 'PRAZO_REABERTURA_VENCIDO');
  const ov_d = ov_r2.body;
  await ov_post(`/${ov_d.id}/forward`, { area: 'farmacia', responsavel: 'Farmacêutica responsável' });
  await ov_post(`/${ov_d.id}/opinion`, { texto: 'Apurado; a equipe foi orientada sobre o uso do celular.' });
  check('anônima só tem resposta "sem retorno"', (await ov_post(`/${ov_d.id}/answer`, { resposta: 'A equipe foi orientada e o caso apurado.', meio: 'email' })).body?.erro?.codigo === 'ANONIMO_SEM_RETORNO'
        && (await ov_post(`/${ov_d.id}/answer`, { resposta: 'A equipe foi orientada e o caso apurado.', meio: 'sem_retorno' })).body?.situacao === 'respondida');
  const ov_r3 = await ov_post('', { tipo: 'sugestao', canal: 'caixa_sugestoes', nome: 'Carlos Lima', area: 'estrutura', descricao: 'Colocar mais cadeiras na sala de espera' });
  await ov_sql(`UPDATE ombudsman_cases SET due_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 1 WHERE id = $1`, [ov_r3.body?.id]);
  const ov_l = (await call('farmacia', 'GET', '/api/v1/ombudsman?vencidas=1')).body;
  check('lista de vencidas', ov_l?.manifestacoes?.length === 1 && ov_l.manifestacoes[0].id === ov_r3.body?.id && ov_l.manifestacoes[0].vencida === true, ov_l);
  check('busca por protocolo em todas', (await call('recepcao', 'GET', `/api/v1/ombudsman?situacao=todas&busca=${ov_c1.protocolo}`)).body?.manifestacoes?.length === 1);
  // pesquisa de satisfação
  check('nota 11 → 400', (await ov_post('/surveys', { atendimento: 'VIS-E2E-000001', nota: 11, canal: 'whatsapp' })).status === 400);
  const ov_ag = (await ov_sql(`SELECT protocol FROM appointments WHERE status <> 'realizado' ORDER BY protocol LIMIT 1`)).rows[0];
  check('atendimento não realizado → 422', (await ov_post('/surveys', { atendimento: ov_ag?.protocol, nota: 9, canal: 'whatsapp' })).body?.erro?.codigo === 'ATENDIMENTO_NAO_REALIZADO');
  const ov_s1 = await ov_post('/surveys', { atendimento: 'vis-e2e-000001', nota: 4, comentario: 'Demorou muito para ser chamado', canal: 'whatsapp' });
  check('pesquisa registrada (detrator); segunda do mesmo atendimento → 409', ov_s1.status === 201 && ov_s1.body.classificacao === 'detrator'
        && (await ov_post('/surveys', { atendimento: 'VIS-E2E-000001', nota: 10, canal: 'telefone' })).body?.erro?.codigo === 'PESQUISA_JA_RESPONDIDA', ov_s1.body);
  const ov_n1 = (await call('recepcao', 'GET', '/api/v1/ombudsman/nps')).body;
  check('NPS -100 com 1 detrator sem manifestação', ov_n1?.respostas === 1 && ov_n1.nps === -100 && ov_n1.lista_detratores[0]?.manifestacao === null && ov_n1.por_tipo[0]?.tipo === 'consulta', ov_n1);
  const ov_m = await ov_post(`/surveys/${ov_s1.body?.id}/case`, { area: 'recepcao' });
  check('detrator vira reclamação pelo canal pesquisa, com o paciente; de novo → 409', ov_m.status === 201 && ov_m.body.canal === 'pesquisa' && ov_m.body.origem_pesquisa
        && ov_m.body.paciente?.prontuario === 'PR-000102' && ov_m.body.descricao.includes('4/10')
        && (await ov_post(`/surveys/${ov_s1.body?.id}/case`, { area: 'recepcao' })).body?.erro?.codigo === 'MANIFESTACAO_JA_ABERTA', ov_m.body);
  const ov_pn = (await call('admin', 'GET', '/api/v1/ombudsman/dashboard')).body;
  check('painel: pendentes, vencidas, por tipo e área, respostas e NPS', ov_pn?.pendentes === 2 && ov_pn.vencidas === 1 && ov_pn.aguardando_encerramento === 1
        && ov_pn.por_tipo.length === 3 && ov_pn.por_area[0]?.area === 'recepcao' && ov_pn.respostas.quantidade === 2 && ov_pn.respostas.no_prazo_pct === 100
        && ov_pn.respostas.satisfacao_media === 4 && ov_pn.respostas.resolvidas_pct === 100 && ov_pn.nps.lista_detratores[0]?.manifestacao === ov_m.body.protocolo, ov_pn);
  const ov_cl = await pool.connect();
  await ov_cl.query('BEGIN'); await ov_cl.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  const { rows: [ov_au] } = await ov_cl.query(`SELECT count(*) FILTER (WHERE action = 'reabertura')::int AS reab, count(*) FILTER (WHERE entity = 'satisfaction_survey')::int AS pesq
    FROM audit_logs WHERE entity IN ('ombudsman_case','satisfaction_survey')`);
  await ov_cl.query('COMMIT'); ov_cl.release();
  check('auditoria da reabertura e da pesquisa', ov_au?.reab === 1 && ov_au.pesq === 1, ov_au);

  section('11zk. Tesouraria: turno de caixa, recebimento particular com troco, sangria, estorno, fechamento cego e conferência');
  const cx_r2 = (v: number) => Math.round(v * 100) / 100;
  check('recepção não cadastra caixa → 403', (await call('recepcao', 'POST', '/api/v1/cash/registers', { nome: 'Guichê 1' })).status === 403);
  const cx_c = await call('admin', 'POST', '/api/v1/cash/registers', { nome: 'Guichê 1' });
  await call('admin', 'POST', '/api/v1/cash/registers', { nome: 'Guichê 2' });
  const cx_g1 = cx_c.body?.caixas?.find((c: any) => c.nome === 'Guichê 1');
  const cx_g2 = (await call('recepcao', 'GET', '/api/v1/cash/registers')).body?.caixas?.find((c: any) => c.nome === 'Guichê 2');
  check('caixas cadastrados; nome repetido → 409', cx_c.status === 201 && !!cx_g1 && !!cx_g2
        && (await call('admin', 'POST', '/api/v1/cash/registers', { nome: 'Guichê 1' })).body?.erro?.codigo === 'CAIXA_JA_EXISTE');
  check('sem turno aberto', (await call('recepcao', 'GET', '/api/v1/cash/mine')).body?.turno === null);
  const cx_ab = await call('recepcao', 'POST', '/api/v1/cash/sessions', { caixa_id: cx_g1?.id, troco: 100 });
  const cx_t = cx_ab.body;
  check('turno aberto com troco de R$ 100', cx_ab.status === 201 && /^CX-\d{4}-\d{6}$/.test(cx_t?.codigo) && cx_t.troco_inicial === 100 && cx_t.meu_turno, cx_t);
  check('mesmo operador abre outro turno → 409; outro operador no mesmo caixa → 409',
        (await call('recepcao', 'POST', '/api/v1/cash/sessions', { caixa_id: cx_g2?.id, troco: 0 })).body?.erro?.codigo === 'OPERADOR_COM_TURNO_ABERTO'
        && (await call('faturamento', 'POST', '/api/v1/cash/sessions', { caixa_id: cx_g1?.id, troco: 0 })).body?.erro?.codigo === 'CAIXA_EM_USO');
  const cx_pend = (await call('recepcao', 'GET', '/api/v1/cash/receivables')).body?.pendentes ?? [];
  check('atendimentos particulares a receber', cx_pend.length >= 3, cx_pend.length);
  const [cx_f1, cx_f2, cx_f3] = cx_pend;
  const cx_rec = (b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'recepcao') => call(role, 'POST', `/api/v1/cash/sessions/${cx_t?.id}/receive`, b);
  check('dinheiro entregue menor que o devido → 422', (await cx_rec({ registro_id: cx_f1?.id, forma: 'dinheiro', valor_entregue: cx_r2(cx_f1?.valor - 1) })).body?.erro?.codigo === 'VALOR_INSUFICIENTE');
  const cx_ent = Math.ceil((cx_f1?.valor + 1) / 50) * 50;
  const cx_p1 = await cx_rec({ registro_id: cx_f1?.id, forma: 'dinheiro', valor_entregue: cx_ent });
  check('recebimento em dinheiro com troco', cx_p1.body?.recebimento?.status === 'particular_pago' && cx_p1.body.recebimento.troco === cx_r2(cx_ent - cx_f1.valor)
        && cx_p1.body.turno.movimentos.length === 1, cx_p1.body?.recebimento);
  check('outro operador não movimenta o turno → 403', (await cx_rec({ registro_id: cx_f2?.id, forma: 'pix' }, 'faturamento')).body?.erro?.codigo === 'TURNO_DE_OUTRO_OPERADOR');
  const cx_p2 = await cx_rec({ registro_id: cx_f2?.id, forma: 'pix' });
  check('PIX recebido; receber de novo → 409', cx_p2.body?.recebimento?.valor === cx_f2.valor
        && (await cx_rec({ registro_id: cx_f2?.id, forma: 'pix' })).body?.erro?.codigo === 'TRANSICAO_INVALIDA');
  const cx_p3 = await call('recepcao', 'PATCH', `/api/v1/financial/${cx_f3?.id}/payment`, { forma: 'cartao' });
  check('pagamento pela tela do Financeiro entra no turno aberto', cx_p3.body?.status === 'particular_pago' && cx_p3.body.caixa === cx_t?.codigo, cx_p3.body);
  const cx_gav = cx_r2(100 + cx_f1.valor);
  const cx_sg = (valor: number) => call('recepcao', 'POST', `/api/v1/cash/sessions/${cx_t?.id}/withdrawal`, { valor, destino: 'Cofre da tesouraria' });
  check('sangria maior que a gaveta → 422', (await cx_sg(cx_r2(cx_gav + 0.01))).body?.erro?.codigo === 'SANGRIA_MAIOR_QUE_SALDO');
  const cx_s1 = await cx_sg(50);
  const cx_su = await call('recepcao', 'POST', `/api/v1/cash/sessions/${cx_t?.id}/deposit`, { valor: 20, origem: 'Troco vindo do cofre' });
  check('sangria e suprimento lançados', cx_s1.body?.movimentos?.some((m: any) => m.tipo === 'sangria' && m.valor === 50) && cx_su.body?.movimentos?.length === 5);
  const cx_mv = cx_su.body?.movimentos ?? [];
  const cx_m2 = cx_mv.find((m: any) => m.tipo === 'recebimento' && m.forma === 'pix');
  check('estorno sem motivo → 400; sangria não se estorna → 422',
        (await call('recepcao', 'POST', `/api/v1/cash/movements/${cx_m2?.id}/reverse`, {})).status === 400
        && (await call('recepcao', 'POST', `/api/v1/cash/movements/${cx_mv.find((m: any) => m.tipo === 'sangria')?.id}/reverse`, { motivo: 'Lançada por engano' })).body?.erro?.codigo === 'SO_RECEBIMENTO');
  const cx_es = await call('recepcao', 'POST', `/api/v1/cash/movements/${cx_m2?.id}/reverse`, { motivo: 'PIX caiu em duplicidade, devolvido ao paciente' });
  const cx_pend2 = (await call('recepcao', 'GET', '/api/v1/cash/receivables')).body?.pendentes ?? [];
  check('estorno devolve o atendimento para a pendência; de novo → 409', cx_es.body?.movimentos?.find((m: any) => m.id === cx_m2?.id)?.estornado === true
        && cx_pend2.some((p: any) => p.id === cx_f2.id)
        && (await call('recepcao', 'POST', `/api/v1/cash/movements/${cx_m2?.id}/reverse`, { motivo: 'PIX caiu em duplicidade de novo' })).body?.erro?.codigo === 'JA_ESTORNADO');
  check('fechamento cego: o turno aberto não mostra o esperado', cx_es.body?.fechamento === null && !('esperado' in (cx_es.body ?? {})));
  const cx_din = cx_r2(100 + cx_f1.valor + 20 - 50);
  const cx_fc = (b: Record<string, unknown>) => call('recepcao', 'POST', `/api/v1/cash/sessions/${cx_t?.id}/close`, { pix: 0, cartao: cx_f3.valor, ...b });
  check('contado diferente sem justificativa → 422', (await cx_fc({ dinheiro: cx_r2(cx_din - 5) })).body?.erro?.codigo === 'JUSTIFIQUE_A_DIFERENCA');
  const cx_fe = await cx_fc({ dinheiro: cx_r2(cx_din - 5), justificativa: 'Troco dado a mais para um paciente' });
  check('turno fechado com a diferença de R$ -5 em dinheiro', cx_fe.body?.situacao === 'fechado' && cx_fe.body.fechamento?.diferenca?.dinheiro === -5
        && cx_fe.body.fechamento.diferenca.cartao === 0 && cx_fe.body.fechamento.esperado.dinheiro === cx_din, cx_fe.body?.fechamento);
  check('turno fechado não recebe → 409', (await cx_rec({ registro_id: cx_f2?.id, forma: 'pix' })).body?.erro?.codigo === 'TURNO_FECHADO');
  check('recepção não confere → 403; com diferença, conferência sem observação → 422',
        (await call('recepcao', 'POST', `/api/v1/cash/sessions/${cx_t?.id}/review`, { observacao: 'ok' })).status === 403
        && (await call('faturamento', 'POST', `/api/v1/cash/sessions/${cx_t?.id}/review`, {})).body?.erro?.codigo === 'OBSERVACAO_OBRIGATORIA');
  const cx_cf = await call('faturamento', 'POST', `/api/v1/cash/sessions/${cx_t?.id}/review`, { observacao: 'Diferença descontada conforme política do caixa' });
  check('turno conferido pelo faturamento', cx_cf.body?.situacao === 'conferido' && /faturamento/.test(cx_cf.body.conferencia?.por), cx_cf.body?.conferencia);
  const cx_t2 = (await call('faturamento', 'POST', '/api/v1/cash/sessions', { caixa_id: cx_g2?.id, troco: 0 })).body;
  await call('faturamento', 'POST', `/api/v1/cash/sessions/${cx_t2?.id}/close`, { dinheiro: 0, pix: 0, cartao: 0 });
  check('o operador não confere o próprio turno; o admin confere', (await call('faturamento', 'POST', `/api/v1/cash/sessions/${cx_t2?.id}/review`, {})).body?.erro?.codigo === 'CONFERENCIA_PELO_OPERADOR'
        && (await call('admin', 'POST', `/api/v1/cash/sessions/${cx_t2?.id}/review`, {})).body?.situacao === 'conferido');
  const cx_pn = (await call('faturamento', 'GET', '/api/v1/cash')).body;
  check('painel do dia: totais por forma, sangria, diferença e pagamento fora do caixa', cx_pn?.totais?.dinheiro === cx_f1.valor && cx_pn.totais.pix === 0
        && cx_pn.totais.cartao === cx_f3.valor && cx_pn.totais.sangrias === 50 && cx_pn.totais.diferenca === -5 && cx_pn.totais.a_conferir === 0
        && cx_pn.turnos.length === 2 && !cx_pn.fora_do_caixa.some((f: any) => [cx_f1.id, cx_f3.id].includes(f.id))
        && (!pend0 || cx_pn.fora_do_caixa.some((f: any) => f.id === pend0.id && f.forma === 'dinheiro')), cx_pn?.totais);
  check('desativar caixa; abrir em caixa inativo → 422', (await call('admin', 'POST', `/api/v1/cash/registers/${cx_g1?.id}/deactivate`, {})).body?.caixas?.find((c: any) => c.id === cx_g1?.id)?.ativo === false
        && (await call('recepcao', 'POST', '/api/v1/cash/sessions', { caixa_id: cx_g1?.id, troco: 0 })).body?.erro?.codigo === 'CAIXA_INATIVO');

  section('11zl. SAME: volumes físicos, pedidos com prazo por finalidade, devolução, extravio e separação da agenda');
  const sm_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'recepcao') => call(role, 'POST', `/api/v1/same${path}`, b);
  check('paciente sem volume físico', (await call('recepcao', 'GET', '/api/v1/same/patient?prontuario=PR-000101')).body?.volumes?.length === 0);
  check('prontuário inexistente → 404', (await call('recepcao', 'GET', '/api/v1/same/patient?prontuario=PR-999999')).status === 404);
  await sm_post('/volumes', { prontuario: 'pr-000101', local: 'Arquivo A · Estante 3 · Prateleira 2' });
  const sm_q = await sm_post('/volumes', { prontuario: 'PR-000101', local: 'Arquivo A · Estante 3 · Prateleira 2', observacao: 'Quimioterapia 2026' });
  const [sm_v1, sm_v2] = sm_q.body?.volumes ?? [];
  check('volumes 1 e 2 abertos no arquivo', sm_q.status === 201 && sm_v1?.numero === 1 && sm_v2?.numero === 2 && sm_v2.situacao === 'arquivado' && sm_v1.historico[0]?.tipo === 'abertura', sm_q.body);
  const sm_p1 = await sm_post('/loans', { volume_id: sm_v1?.id, setor: 'Faturamento', solicitante: 'Ana do faturamento', finalidade: 'faturamento' });
  check('pedido de faturamento com prazo de 3 dias úteis', sm_p1.status === 201 && /^SM-\d{4}-\d{6}$/.test(sm_p1.body.codigo) && sm_p1.body.situacao === 'solicitado'
        && sm_p1.body.prazo > addD(today(), 2) && sm_p1.body.prazo <= addD(today(), 7), sm_p1.body);
  check('segundo pedido do mesmo volume → 409', (await sm_post('/loans', { volume_id: sm_v1?.id, setor: 'Ambulatório', solicitante: 'Dra. Paula', finalidade: 'assistencial' })).body?.erro?.codigo === 'VOLUME_JA_SOLICITADO');
  check('jurídico pela recepção → 403', (await sm_post('/loans', { volume_id: sm_v2?.id, setor: 'Jurídico', solicitante: 'Dr. Marcos', finalidade: 'juridico' })).body?.erro?.codigo === 'AUTORIZACAO_NECESSARIA');
  const sm_pj = await sm_post('/loans', { volume_id: sm_v2?.id, setor: 'Jurídico', solicitante: 'Dr. Marcos', finalidade: 'juridico' }, 'admin');
  check('jurídico autorizado pelo admin', sm_pj.status === 201 && /admin/.test(sm_pj.body.autorizado_por), sm_pj.body);
  check('devolver antes da entrega → 409', (await sm_post(`/loans/${sm_pj.body?.id}/return`, {})).body?.erro?.codigo === 'SITUACAO_INVALIDA');
  check('cancelar sem motivo → 400', (await sm_post(`/loans/${sm_pj.body?.id}/cancel`, {})).status === 400);
  const sm_cn = await sm_post(`/loans/${sm_pj.body?.id}/cancel`, { motivo: 'Processo arquivado pelo jurídico' });
  check('pedido cancelado', sm_cn.body?.situacao === 'cancelado' && sm_cn.body.motivo === 'Processo arquivado pelo jurídico');
  check('prazo além de 30 dias → 422', (await sm_post('/loans', { volume_id: sm_v2?.id, setor: 'Auditoria', solicitante: 'Enf. Rita', finalidade: 'auditoria', prazo: addD(today(), 40) })).body?.erro?.codigo === 'PRAZO_INVALIDO');
  const sm_e1 = await sm_post(`/loans/${sm_p1.body?.id}/deliver`, { entregue_a: 'Ana do faturamento' });
  const sm_c1 = (await call('recepcao', 'GET', '/api/v1/same/patient?prontuario=PR-000101')).body;
  check('entregue: volume emprestado e pedido aberto no volume', sm_e1.body?.situacao === 'entregue' && sm_e1.body.entrega?.a === 'Ana do faturamento'
        && sm_c1?.volumes?.[0]?.situacao === 'emprestado' && sm_c1.volumes[0].pedido_aberto?.codigo === sm_p1.body.codigo, sm_c1?.volumes?.[0]);
  check('mudar local de volume emprestado → 409', (await sm_post(`/volumes/${sm_v1?.id}/location`, { local: 'Arquivo B' })).body?.erro?.codigo === 'VOLUME_FORA_DO_ARQUIVO');
  await ov_sql(`UPDATE record_loans SET due_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 2 WHERE id = $1`, [sm_p1.body?.id]);
  const sm_at = (await call('faturamento', 'GET', '/api/v1/same/loans?situacao=atrasados')).body;
  check('lista de atrasados com dias de atraso', sm_at?.pedidos?.length === 1 && sm_at.pedidos[0].dias_atraso === 2 && sm_at.pedidos[0].atrasado, sm_at);
  const sm_pn = (await call('recepcao', 'GET', '/api/v1/same')).body;
  check('painel: emprestado, atrasado e por setor', sm_pn?.volumes?.emprestados === 1 && sm_pn.atrasados === 1 && sm_pn.por_setor[0]?.setor === 'Faturamento' && sm_pn.por_setor[0].atrasados === 1, sm_pn);
  const sm_d1 = await sm_post(`/loans/${sm_p1.body?.id}/return`, { local: 'Arquivo B · Estante 1' });
  const sm_c2 = (await call('recepcao', 'GET', '/api/v1/same/patient?prontuario=PR-000101')).body;
  check('devolvido com atraso; volume de volta ao arquivo no novo local', sm_d1.body?.situacao === 'devolvido' && sm_d1.body.devolucao?.no_prazo === false
        && sm_c2?.volumes?.[0]?.situacao === 'arquivado' && sm_c2.volumes[0].local === 'Arquivo B · Estante 1' && sm_c2.volumes[0].pedido_aberto === null
        && sm_c2.volumes[0].historico[0]?.nota?.includes('com atraso'), sm_c2?.volumes?.[0]);
  const sm_p2 = await sm_post('/loans', { volume_id: sm_v2?.id, setor: 'Centro de infusão', solicitante: 'Enf. Rita', finalidade: 'assistencial' });
  await sm_post(`/loans/${sm_p2.body?.id}/deliver`, { entregue_a: 'Enf. Rita' });
  check('extravio pela recepção → 403', (await sm_post(`/loans/${sm_p2.body?.id}/lost`, { motivo: 'Não encontrado no setor após busca' })).status === 403);
  const sm_x = await sm_post(`/loans/${sm_p2.body?.id}/lost`, { motivo: 'Não encontrado no setor após busca' }, 'admin');
  check('extraviado; novo pedido do volume → 409', sm_x.body?.situacao === 'extraviado'
        && (await sm_post('/loans', { volume_id: sm_v2?.id, setor: 'Ambulatório', solicitante: 'Dra. Paula', finalidade: 'assistencial' })).body?.erro?.codigo === 'VOLUME_EXTRAVIADO'
        && (await call('recepcao', 'GET', '/api/v1/same')).body?.extraviados?.[0]?.numero === 2);
  const sm_lz = await sm_post(`/volumes/${sm_v2?.id}/found`, { local: 'Arquivo A · Estante 3', nota: 'Achado na sala de prescrição' });
  check('volume localizado volta ao arquivo', sm_lz.body?.volumes?.[1]?.situacao === 'arquivado' && sm_lz.body.volumes[1].historico[0]?.tipo === 'localizado'
        && (await sm_post(`/volumes/${sm_v2?.id}/found`, { local: 'Arquivo A', nota: 'De novo, por engano' })).body?.erro?.codigo === 'VOLUME_NAO_EXTRAVIADO');
  // separação da agenda
  const { rows: [sm_ag] } = await ov_sql(
    `SELECT (a.start_at AT TIME ZONE 'America/Sao_Paulo')::date::text AS d FROM appointments a JOIN patients p ON p.id = a.patient_id
      WHERE p.medical_record = 'PR-000101' AND a.status IN ('agendado','confirmado') AND a.start_at > now() ORDER BY a.start_at LIMIT 1`);
  await sm_post('/volumes', { prontuario: 'PR-000102', local: 'Arquivo A · Estante 4' });
  const sm_sp = (await call('recepcao', 'GET', `/api/v1/same/pull-list?data=${sm_ag?.d}`)).body;
  const sm_it = sm_sp?.itens?.find((i: any) => i.prontuario === 'PR-000101');
  check('lista de separação: volume mais recente do paciente agendado', !!sm_ag && sm_it?.volume?.numero === 2 && sm_it.a_separar && sm_sp.a_separar >= 1, sm_sp);
  const sm_lt = await sm_post('/pull-list', { data: sm_ag?.d, setor: 'Ambulatório', solicitante: 'Recepção do ambulatório' });
  check('pedido em lote para os volumes a separar; de novo não duplica', sm_lt.status === 201 && sm_lt.body.criados.length === sm_sp.a_separar && sm_lt.body.a_separar === 0
        && sm_lt.body.itens.find((i: any) => i.prontuario === 'PR-000101')?.pedido?.situacao === 'solicitado'
        && (await sm_post('/pull-list', { data: sm_ag?.d, setor: 'Ambulatório', solicitante: 'Recepção do ambulatório' })).body?.criados?.length === 0, sm_lt.body);
  const sm_ab = (await call('recepcao', 'GET', '/api/v1/same/loans')).body?.pedidos ?? [];
  check('pedido do lote ligado ao atendimento', sm_ab.some((p: any) => p.paciente.prontuario === 'PR-000101' && p.atendimento && p.finalidade === 'assistencial'));
  const { rows: [sm_au] } = await ov_sql(`SELECT count(*) FILTER (WHERE action = 'extravio')::int AS ex, count(*) FILTER (WHERE action = 'localizado')::int AS lz
    FROM audit_logs WHERE entity IN ('record_loan','record_volume')`);
  check('auditoria do extravio e da localização', sm_au?.ex === 1 && sm_au.lz === 1, sm_au);

  section('11zm. Rouparia: enxoval, cota por setor, distribuição, coleta, lavanderia (relave, condenada, extravio) e baixas');
  const ro_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'recepcao') => call(role, 'POST', `/api/v1/linen${path}`, b);
  check('recepção não cadastra peça → 403', (await ro_post('/items', { nome: 'Lençol', categoria: 'cama', peso_kg: 0.6 })).status === 403);
  await ro_post('/items', { nome: 'Lençol', categoria: 'cama', peso_kg: 0.6 }, 'admin');
  await ro_post('/items', { nome: 'Fronha', categoria: 'cama', peso_kg: 0.15 }, 'admin');
  await ro_post('/items', { nome: 'Campo cirúrgico', categoria: 'cirurgico', peso_kg: 0.4 }, 'admin');
  await ro_post('/sectors', { nome: 'Internação' }, 'admin');
  const ro_cad = (await ro_post('/sectors', { nome: 'Centro cirúrgico' }, 'admin')).body;
  const ro_i = (n: string) => ro_cad?.itens?.find((i: any) => i.nome === n)?.id;
  const ro_s = (n: string) => ro_cad?.setores?.find((s: any) => s.nome === n)?.id;
  const [RO_LEN, RO_FRO, RO_CAM, RO_INT, RO_CC] = [ro_i('Lençol'), ro_i('Fronha'), ro_i('Campo cirúrgico'), ro_s('Internação'), ro_s('Centro cirúrgico')];
  check('peças e setores cadastrados; nome repetido → 409', !!RO_LEN && !!RO_FRO && !!RO_CAM && !!RO_INT && !!RO_CC
        && (await ro_post('/items', { nome: 'Lençol', categoria: 'cama', peso_kg: 0.6 }, 'admin')).body?.erro?.codigo === 'PECA_JA_EXISTE');
  for (const [s, i, c] of [[RO_INT, RO_LEN, 40], [RO_INT, RO_FRO, 20], [RO_CC, RO_CAM, 30]] as const) await ro_post('/pars', { setor_id: s, item_id: i, cota: c }, 'admin');
  check('recepção não lança entrada → 403', (await ro_post('/stock-in', { item_id: RO_LEN, quantidade: 100, nota: 'NF 123' })).status === 403);
  for (const [i, q] of [[RO_LEN, 100], [RO_FRO, 50], [RO_CAM, 20]] as const) await ro_post('/stock-in', { item_id: i, quantidade: q, nota: 'NF 4512 — enxoval inicial' }, 'admin');
  const ro_sg = (await call('recepcao', 'GET', `/api/v1/linen/sectors/${RO_CC}/suggestion`)).body;
  check('sugestão limitada à central (falta 10 campos)', ro_sg?.itens?.[0]?.sugerido === 20 && ro_sg.itens[0].falta_na_central === 10, ro_sg);
  const ro_d1 = await ro_post('/distribution', { setor_id: RO_INT, itens: [{ item_id: RO_LEN, quantidade: 40 }, { item_id: RO_FRO, quantidade: 20 }] });
  check('distribuição para a internação zera a sugestão', ro_d1.body?.itens?.every((x: any) => x.sugerido === 0 && x.no_setor === x.cota), ro_d1.body);
  check('distribuir mais que a central → 422 e nada é lançado', (await ro_post('/distribution', { setor_id: RO_CC, itens: [{ item_id: RO_CAM, quantidade: 30 }] })).body?.erro?.codigo === 'SALDO_INSUFICIENTE'
        && (await call('recepcao', 'GET', `/api/v1/linen/sectors/${RO_CC}/suggestion`)).body?.itens?.[0]?.central === 20);
  await ro_post('/distribution', { setor_id: RO_CC, itens: [{ item_id: RO_CAM, quantidade: 20 }] });
  check('peça repetida na lista → 400', (await ro_post('/collection', { setor_id: RO_INT, itens: [{ item_id: RO_LEN, quantidade: 1 }, { item_id: RO_LEN, quantidade: 1 }] })).status === 400);
  check('coletar mais que o setor tem → 422', (await ro_post('/collection', { setor_id: RO_INT, itens: [{ item_id: RO_LEN, quantidade: 41 }] })).body?.erro?.codigo === 'SALDO_INSUFICIENTE');
  const ro_c1 = await ro_post('/collection', { setor_id: RO_INT, itens: [{ item_id: RO_LEN, quantidade: 25 }, { item_id: RO_FRO, quantidade: 10 }] });
  const ro_len1 = ro_c1.body?.por_item?.find((i: any) => i.item_id === RO_LEN);
  check('coleta: saldos por local e setor abaixo da cota', ro_len1?.central === 60 && ro_len1.setores === 15 && ro_len1.suja === 25
        && ro_c1.body.setores_abaixo_da_cota.some((x: any) => x.setor === 'Internação' && x.item === 'Lençol' && x.no_setor === 15), ro_len1);
  const ro_r1 = await ro_post('/batches', { lavanderia: 'Lavanderia Industrial Ltda', kg: 18.5 });
  check('remessa leva toda a roupa suja; sem roupa suja → 422', ro_r1.status === 201 && /^LAV-\d{4}-\d{6}$/.test(ro_r1.body.codigo) && ro_r1.body.pecas.enviadas === 35
        && (await ro_post('/batches', { lavanderia: 'Lavanderia Industrial Ltda', kg: 1 })).body?.erro?.codigo === 'SEM_ROUPA_SUJA', ro_r1.body);
  check('retorno maior que o enviado → 422', (await ro_post(`/batches/${ro_r1.body?.id}/return`, { itens: [{ item_id: RO_FRO, limpas: 11 }] })).body?.erro?.codigo === 'RETORNO_MAIOR_QUE_O_ENVIADO');
  const ro_rt = await ro_post(`/batches/${ro_r1.body?.id}/return`, { kg: 15, itens: [{ item_id: RO_LEN, limpas: 20, relave: 2, condenadas: 1 }, { item_id: RO_FRO, limpas: 10 }] });
  check('retorno parcial: limpas, relave e condenada; faltam 2 lençóis', ro_rt.body?.situacao === 'parcial' && ro_rt.body.pecas.pendentes === 2 && ro_rt.body.kg_devolvido === 15
        && ro_rt.body.itens.find((i: any) => i.item_id === RO_LEN)?.relave === 2, ro_rt.body);
  const ro_r2 = await ro_post('/batches', { lavanderia: 'Lavanderia Industrial Ltda', kg: 1.2, itens: [{ item_id: RO_LEN, quantidade: 2 }] });
  check('relave reenviado em nova remessa', ro_r2.status === 201 && ro_r2.body.pecas.enviadas === 2);
  check('recepção não encerra remessa → 403', (await ro_post(`/batches/${ro_r1.body?.id}/close`, { motivo: 'Lavanderia não localizou as peças' })).status === 403);
  const ro_en = await ro_post(`/batches/${ro_r1.body?.id}/close`, { motivo: 'Lavanderia não localizou as peças' }, 'admin');
  check('remessa encerrada: pendentes baixadas como extravio; retorno depois → 409', ro_en.body?.situacao === 'encerrada' && ro_en.body.pecas.pendentes === 0
        && ro_en.body.itens.find((i: any) => i.item_id === RO_LEN)?.extraviadas === 2
        && (await ro_post(`/batches/${ro_r1.body?.id}/return`, { itens: [{ item_id: RO_LEN, limpas: 1 }] })).body?.erro?.codigo === 'REMESSA_FECHADA', ro_en.body);
  check('baixa do setor sem setor → 400; baixa maior que a central → 422',
        (await ro_post('/write-off', { item_id: RO_FRO, quantidade: 1, local: 'setor', motivo: 'evasao', nota: 'Levada na alta' })).status === 400
        && (await ro_post('/write-off', { item_id: RO_CAM, quantidade: 1, local: 'central', motivo: 'dano', nota: 'Rasgado' })).body?.erro?.codigo === 'SALDO_INSUFICIENTE');
  await ro_post('/write-off', { item_id: RO_FRO, quantidade: 1, local: 'setor', setor_id: RO_INT, motivo: 'evasao', nota: 'Levada na alta do paciente' });
  const ro_pn = (await call('farmacia', 'GET', '/api/v1/linen')).body;
  const ro_len = ro_pn?.por_item?.find((i: any) => i.item_id === RO_LEN);
  check('painel: enxoval, giro, kg do mês, baixas por motivo e índice de perda', ro_len?.central === 80 && ro_len.lavanderia === 2 && ro_len.enxoval === 97 && ro_len.giro === 2.4
        && ro_pn.mes.kg_enviado === 19.7 && ro_pn.mes.kg_devolvido === 15 && ro_pn.mes.pecas_baixadas === 4 && ro_pn.remessas_abertas.length === 1
        && ro_pn.totais.enxoval === 166 && ro_pn.mes.indice_perda_pct === 2.4
        && ro_pn.mes.baixas.some((b: any) => b.motivo === 'extravio_lavanderia' && b.quantidade === 2), { ro_len, mes: ro_pn?.mes, totais: ro_pn?.totais });

  section('11zn. Planejamento estratégico: plano 5W2H, andamento, reprogramação, conclusão com evidência e painel');
  const pl_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'admin') => call(role, 'POST', `/api/v1/plans${path}`, b);
  const pl_plano = { titulo: 'Reduzir o tempo de espera na recepção', objetivo: 'Atender 90% dos pacientes em até 15 minutos da chegada', origem: 'ouvidoria',
    referencia: 'OUV-2026-000001', responsavel: 'Coordenação da recepção', inicio: today(), fim: addD(today(), 90) };
  check('recepção não cria plano → 403', (await pl_post('', pl_plano, 'recepcao')).status === 403);
  check('fim antes do início → 400; período já encerrado → 422', (await pl_post('', { ...pl_plano, fim: addD(today(), -1) })).status === 400
        && (await pl_post('', { ...pl_plano, inicio: addD(today(), -60), fim: addD(today(), -1) })).body?.erro?.codigo === 'PLANO_NO_PASSADO');
  const pl_p = await pl_post('', pl_plano);
  check('plano criado com código PL', pl_p.status === 201 && /^PL-\d{4}-\d{6}$/.test(pl_p.body.codigo) && pl_p.body.situacao === 'ativo' && pl_p.body.resumo.acoes === 0, pl_p.body);
  const pl_ac = (o: string, prazo: string, quanto = 0) => pl_post(`/${pl_p.body?.id}/actions`, { o_que: o, por_que: 'Fila na chegada passa de 30 minutos', onde: 'Recepção central',
    quem: 'Fernanda (recepção)', prazo, como: 'Conforme o procedimento operacional da recepção', quanto });
  check('prazo fora do período do plano → 422', (await pl_ac('Abrir guichê extra no pico', addD(today(), 120))).body?.erro?.codigo === 'PRAZO_FORA_DO_PLANO');
  await pl_ac('Abrir guichê extra no pico da manhã', addD(today(), 10), 1500);
  await pl_ac('Implantar senha preferencial por tipo', addD(today(), 20));
  const pl_p3 = await pl_ac('Treinar a equipe no novo fluxo', addD(today(), 30), 800);
  const [pl_a1, pl_a2, pl_a3] = pl_p3.body?.acoes ?? [];
  check('três ações 5W2H numeradas, custo previsto somado', pl_p3.status === 201 && pl_a3?.numero === 3 && pl_p3.body.resumo.custo_previsto === 2300 && pl_a1.historico[0]?.tipo === 'criacao', pl_p3.body?.resumo);
  check('andamento com 100% → 400; sem nota → 400', (await pl_post(`/actions/${pl_a1?.id}/progress`, { progresso: 100, nota: 'Tudo pronto já' }, 'recepcao')).status === 400
        && (await pl_post(`/actions/${pl_a1?.id}/progress`, { progresso: 50 }, 'recepcao')).status === 400);
  const pl_an = await pl_post(`/actions/${pl_a1?.id}/progress`, { progresso: 60, nota: 'Guichê montado, falta a escala' }, 'recepcao');
  check('andamento: em andamento com 60%', pl_an.body?.acoes?.[0]?.situacao === 'em_andamento' && pl_an.body.acoes[0].progresso === 60 && pl_an.body.resumo.progresso_medio === 20, pl_an.body?.resumo);
  check('recepção não reprograma → 403; prazo anterior → 422', (await pl_post(`/actions/${pl_a2?.id}/reschedule`, { prazo: addD(today(), 40), motivo: 'Fornecedor do totem atrasou' }, 'recepcao')).status === 403
        && (await pl_post(`/actions/${pl_a2?.id}/reschedule`, { prazo: addD(today(), 15), motivo: 'Fornecedor do totem atrasou' })).body?.erro?.codigo === 'PRAZO_NAO_POSTERGA');
  const pl_rp = await pl_post(`/actions/${pl_a2?.id}/reschedule`, { prazo: addD(today(), 40), motivo: 'Fornecedor do totem atrasou a entrega' });
  check('reprogramada: prazo novo, original guardado, contagem', pl_rp.body?.acoes?.[1]?.prazo === addD(today(), 40) && pl_rp.body.acoes[1].prazo_original === addD(today(), 20)
        && pl_rp.body.acoes[1].reprogramacoes === 1, pl_rp.body?.acoes?.[1]);
  check('concluir sem evidência → 400', (await pl_post(`/actions/${pl_a1?.id}/done`, {}, 'recepcao')).status === 400);
  const pl_cc = await pl_post(`/actions/${pl_a1?.id}/done`, { evidencia: 'Escala publicada e guichê 3 abrindo às 7h', custo_real: 1320.5 }, 'recepcao');
  check('ação concluída no prazo com custo real', pl_cc.body?.acoes?.[0]?.situacao === 'concluida' && pl_cc.body.acoes[0].progresso === 100
        && pl_cc.body.acoes[0].conclusao?.no_prazo_original === true && pl_cc.body.resumo.custo_realizado === 1320.5 && pl_cc.body.resumo.concluido_pct === 33, pl_cc.body?.resumo);
  check('ação concluída não recebe andamento → 409', (await pl_post(`/actions/${pl_a1?.id}/progress`, { progresso: 10, nota: 'Nota depois de concluída' }, 'recepcao')).body?.erro?.codigo === 'ACAO_ENCERRADA');
  check('concluir plano com ações abertas → 422', (await pl_post(`/${pl_p.body?.id}/complete`, { balanco: 'Tempo médio caiu para 12 minutos' })).body?.erro?.codigo === 'ACOES_ABERTAS');
  await ov_sql(`UPDATE plan_actions SET due_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 3 WHERE id = $1`, [pl_a3?.id]);
  const pl_pn = (await call('faturamento', 'GET', '/api/v1/plans/dashboard')).body;
  check('painel: abertas, atrasada, por responsável, no prazo e custo', pl_pn?.planos_ativos === 1 && pl_pn.acoes_abertas === 2 && pl_pn.atrasadas === 1
        && pl_pn.por_responsavel[0]?.atrasadas === 1 && pl_pn.no_prazo_original_pct === 100 && pl_pn.custo.realizado === 1320.5
        && pl_pn.proximas[0]?.dias_atraso === 3 && pl_pn.por_origem[0]?.origem === 'ouvidoria', pl_pn);
  check('recepção não cancela ação → 403', (await pl_post(`/actions/${pl_a3?.id}/cancel`, { motivo: 'Treinamento incorporado ao integração' }, 'recepcao')).status === 403);
  await pl_post(`/actions/${pl_a3?.id}/cancel`, { motivo: 'Treinamento incorporado à integração de novos funcionários' });
  await pl_post(`/actions/${pl_a2?.id}/done`, { evidencia: 'Totem de senhas instalado e funcionando' }, 'recepcao');
  const pl_fim = await pl_post(`/${pl_p.body?.id}/complete`, { balanco: 'Tempo médio de espera caiu de 32 para 12 minutos' });
  check('plano concluído com balanço; nova ação → 409', pl_fim.body?.situacao === 'concluido' && pl_fim.body.resumo.acoes === 2 && pl_fim.body.resumo.concluido_pct === 100
        && (await pl_ac('Ação depois de concluído', addD(today(), 5))).body?.erro?.codigo === 'PLANO_ENCERRADO', pl_fim.body?.resumo);
  const pl_q = await pl_post('', { ...pl_plano, titulo: 'Plano que será cancelado', origem: 'auditoria' });
  await pl_post(`/${pl_q.body?.id}/actions`, { o_que: 'Ação qualquer do plano', por_que: 'Motivo qualquer', onde: 'Recepção', quem: 'Fulano de Tal', prazo: addD(today(), 5), como: 'De algum modo', quanto: 0 });
  check('plano sem ação concluída não conclui → 422', (await pl_post(`/${pl_q.body?.id}/complete`, { balanco: 'Nada foi feito ainda aqui' })).body?.erro?.codigo === 'ACOES_ABERTAS');
  const pl_cn = await pl_post(`/${pl_q.body?.id}/cancel`, { motivo: 'Auditoria reavaliou e retirou o apontamento' });
  check('plano cancelado cancela as ações abertas', pl_cn.body?.situacao === 'cancelado' && pl_cn.body.acoes.every((a: any) => a.situacao === 'cancelada'), pl_cn.body?.acoes);
  check('lista por situação', (await call('recepcao', 'GET', '/api/v1/plans?situacao=todos')).body?.planos?.length === 2
        && (await call('recepcao', 'GET', '/api/v1/plans')).body?.planos?.length === 0);

  section('11zo. BSC: objetivos por perspectiva, indicadores com meta, farol, análise crítica, correção e vínculo com plano de ação');
  const bs_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'admin') => call(role, 'POST', `/api/v1/bsc${path}`, b);
  const bs_mes = (n: number) => { const [a, m] = today().slice(0, 7).split('-').map(Number); const t = a * 12 + (m - 1) + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
  check('recepção não cria objetivo → 403', (await bs_post('/objectives', { codigo: 'F1', perspectiva: 'financeira', titulo: 'Sustentabilidade financeira', responsavel: 'Diretoria' }, 'recepcao')).status === 403);
  const bs_f = await bs_post('/objectives', { codigo: 'f1', perspectiva: 'financeira', titulo: 'Sustentabilidade financeira', responsavel: 'Diretoria administrativa' });
  const bs_c = await bs_post('/objectives', { codigo: 'C1', perspectiva: 'clientes', titulo: 'Experiência do paciente', responsavel: 'Coordenação de atendimento' });
  check('objetivos criados (código em maiúsculas); código repetido → 409', bs_f.status === 201 && bs_f.body.codigo === 'F1' && bs_c.status === 201
        && (await bs_post('/objectives', { codigo: 'F1', perspectiva: 'processos', titulo: 'Outro objetivo qualquer', responsavel: 'Fulano' })).body?.erro?.codigo === 'CODIGO_EM_USO', bs_f.body);
  const bs_ind = (b: Record<string, unknown>) => bs_post('/indicators', { formula: 'Conforme a ficha técnica do indicador', fonte: 'Sistema de gestão', responsavel: 'Controladoria', ...b });
  check('meta percentual acima de 100 → 400', (await bs_ind({ objetivo_id: bs_f.body?.id, codigo: 'F1.9', nome: 'Indicador inválido', unidade: 'percentual', sentido: 'maior_melhor', periodicidade: 'mensal', meta: 120 })).status === 400);
  const bs_mg = await bs_ind({ objetivo_id: bs_f.body?.id, codigo: 'F1.1', nome: 'Margem EBITDA', unidade: 'percentual', sentido: 'maior_melhor', periodicidade: 'mensal', linha_base: 11.2, meta: 15, tolerancia_pct: 10 });
  const bs_te = await bs_ind({ objetivo_id: bs_c.body?.id, codigo: 'C1.1', nome: 'Tempo médio de espera na recepção', unidade: 'minutos', sentido: 'menor_melhor', periodicidade: 'mensal', meta: 15, tolerancia_pct: 20 });
  const bs_np = await bs_ind({ objetivo_id: bs_c.body?.id, codigo: 'C1.2', nome: 'NPS dos pacientes', unidade: 'numero', sentido: 'maior_melhor', periodicidade: 'trimestral', meta: 70 });
  check('três indicadores, sem medição ainda', bs_mg.status === 201 && bs_te.status === 201 && bs_np.status === 201 && bs_mg.body.farol === null && bs_mg.body.serie.length === 0
        && bs_mg.body.alertas.medicao_pendente === null, bs_mg.body);
  const bs_med = (id: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'recepcao') => bs_post(`/indicators/${id}/measurements`, b, role);
  check('período futuro → 422; trimestral fora do 1º mês → 422', (await bs_med(bs_mg.body?.id, { periodo: bs_mes(1), valor: 16 })).body?.erro?.codigo === 'PERIODO_FUTURO'
        && (await bs_med(bs_np.body?.id, { periodo: '2026-02', valor: 72 })).body?.erro?.codigo === 'PERIODO_TRIMESTRAL');
  const bs_m1 = await bs_med(bs_mg.body?.id, { periodo: bs_mes(-2), valor: 16.2 });
  const bs_m2 = await bs_med(bs_mg.body?.id, { periodo: bs_mes(-1), valor: 13.8 });
  check('farol: acima da meta verde, dentro da tolerância amarelo; tendência piorou', bs_m1.body?.serie?.[0]?.farol === 'verde' && bs_m2.body?.farol === 'amarelo'
        && bs_m2.body.tendencia === 'piorou' && bs_m2.body.ultima.atingimento_pct === 92 && bs_m2.body.ultima.meta === 15, bs_m2.body?.ultima);
  check('mesmo período de novo → 409', (await bs_med(bs_mg.body?.id, { periodo: bs_mes(-1), valor: 14 })).body?.erro?.codigo === 'PERIODO_JA_MEDIDO');
  check('vermelho sem análise crítica → 422', (await bs_med(bs_te.body?.id, { periodo: bs_mes(-2), valor: 24 })).body?.erro?.codigo === 'ANALISE_OBRIGATORIA');
  await bs_med(bs_te.body?.id, { periodo: bs_mes(-2), valor: 24, analise: 'Falta de pessoal no turno da manhã por afastamentos' });
  const bs_t2 = await bs_med(bs_te.body?.id, { periodo: bs_mes(-1), valor: 19, analise: 'Afastamentos continuam; escala ainda incompleta no pico' });
  check('menor é melhor: vermelho seguido, melhorou, sem plano de ação', bs_t2.body?.farol === 'vermelho' && bs_t2.body.tendencia === 'melhorou'
        && bs_t2.body.alertas.vermelho_seguido === true && bs_t2.body.alertas.vermelho_sem_plano === true, bs_t2.body?.alertas);
  const bs_mp1 = (await call('faturamento', 'GET', '/api/v1/bsc')).body;
  check('mapa: alerta de vermelho sem plano e farol do objetivo é o pior', bs_mp1?.resumo?.vermelho_sem_plano === 1 && bs_mp1.resumo.vermelho === 1 && bs_mp1.resumo.amarelo === 1
        && bs_mp1.resumo.sem_medicao === 1 && bs_mp1.alertas.some((a: any) => a.codigo === 'C1.1' && a.vermelho_sem_plano)
        && bs_mp1.perspectivas.find((p: any) => p.perspectiva === 'clientes')?.objetivos[0]?.farol === 'vermelho', bs_mp1?.resumo);
  await call('admin', 'POST', '/api/v1/plans', { titulo: 'Reduzir a espera na recepção', objetivo: 'Voltar a atender em até 15 minutos da chegada', origem: 'indicador',
    referencia: 'c1.1', responsavel: 'Coordenação de atendimento', inicio: today(), fim: addD(today(), 60) });
  const bs_t3 = (await call('recepcao', 'GET', `/api/v1/bsc/indicators/${bs_te.body?.id}`)).body;
  check('com plano de ação (origem indicador) o alerta sai', bs_t3?.alertas?.vermelho_sem_plano === false && bs_t3.planos_de_acao.length === 1
        && /^PL-/.test(bs_t3.planos_de_acao[0].codigo) && bs_t3.objetivo?.perspectiva === 'clientes', bs_t3?.planos_de_acao);
  check('recepção não corrige medição → 403', (await bs_post(`/measurements/${bs_t3?.serie?.[0]?.id}/correct`, { valor: 17, motivo: 'Erro de digitação no relatório' }, 'recepcao')).status === 403);
  const bs_cr = await bs_post(`/measurements/${bs_t3?.serie?.[0]?.id}/correct`, { valor: 17, motivo: 'Relatório da senha tinha minutos duplicados' });
  check('correção: novo farol, valor anterior guardado', bs_cr.body?.farol === 'amarelo' && bs_cr.body.ultima.valor === 17 && bs_cr.body.ultima.correcao?.valor_anterior === 19
        && bs_cr.body.alertas.vermelho_seguido === false, bs_cr.body?.ultima);
  check('recepção não muda meta → 403; meta igual → 422', (await bs_post(`/indicators/${bs_mg.body?.id}/target`, { meta: 18, motivo: 'Revisão do planejamento anual' }, 'recepcao')).status === 403
        && (await bs_post(`/indicators/${bs_mg.body?.id}/target`, { meta: 15, motivo: 'Revisão do planejamento anual' })).body?.erro?.codigo === 'META_IGUAL');
  const bs_mt = await bs_post(`/indicators/${bs_mg.body?.id}/target`, { meta: 18, motivo: 'Revisão do planejamento anual' });
  check('nova meta não reescreve o passado', bs_mt.body?.meta === 18 && bs_mt.body.serie.every((m: any) => m.meta === 15) && bs_mt.body.farol === 'amarelo', bs_mt.body?.serie);
  await ov_sql(`UPDATE bsc_indicators SET created_at = now() - interval '200 days' WHERE id = $1`, [bs_np.body?.id]);
  const bs_mp2 = (await call('recepcao', 'GET', '/api/v1/bsc')).body;
  const bs_pa = bs_mp2?.alertas?.find((a: any) => a.codigo === 'C1.2');
  check('medição do último trimestre fechado pendente', /^\d{4}-(01|04|07|10)$/.test(bs_pa?.medicao_pendente ?? '') && bs_pa.medicao_pendente < bs_mes(0)
        && bs_mp2.resumo.medicao_pendente === 1 && bs_mp2.resumo.vermelho_sem_plano === 0, bs_mp2?.alertas);
  const bs_in = await bs_post(`/indicators/${bs_np.body?.id}/deactivate`, { motivo: 'Pesquisa NPS substituída pela do SAC' });
  check('inativado: sai do mapa e não recebe medição → 409', bs_in.body?.ativo === false
        && (await bs_med(bs_np.body?.id, { periodo: '2026-01', valor: 72 })).body?.erro?.codigo === 'INDICADOR_INATIVO'
        && (await call('recepcao', 'GET', '/api/v1/bsc')).body?.resumo?.indicadores === 2);

  section('11zp. Licitações e contratos: propostas, homologação por menor preço, contrato, aditivos até 25%, execução com título a pagar');
  const lc_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'admin') => call(role, 'POST', `/api/v1${path}`, b);
  const lc_hoje = today();
  const [lc_fa, lc_fb, lc_fc] = await Promise.all(['Medsul Distribuidora', 'Hospimais Produtos', 'Cirúrgica Norte'].map((nome) => lc_post('/suppliers', { nome }, 'farmacia')));
  const lc_proc = { objeto: 'Aquisição de luvas e seringas para 6 meses', modalidade: 'cotacao_previa', categoria: 'materiais', propostas_ate: lc_hoje,
    itens: [{ descricao: 'Luva de procedimento M (caixa 100)', unidade: 'cx', quantidade: 1000, preco_estimado: 20 }, { descricao: 'Seringa 10 ml', unidade: 'un', quantidade: 500, preco_estimado: 1.5 }] };
  check('recepção não abre processo → 403; dispensa sem justificativa → 400', (await lc_post('/procurement', lc_proc, 'recepcao')).status === 403
        && (await lc_post('/procurement', { ...lc_proc, modalidade: 'dispensa' })).status === 400);
  const lc_p = await lc_post('/procurement', lc_proc);
  const [lc_i1, lc_i2] = lc_p.body?.itens ?? [];
  check('processo LIC aberto com estimado', lc_p.status === 201 && /^LIC-\d{4}-\d{6}$/.test(lc_p.body.codigo) && lc_p.body.resumo.estimado === 20750 && lc_p.body.prazo_aberto === true, lc_p.body?.resumo);
  const lc_bid = (f: any, precos: [any, number][], role: Parameters<typeof call>[0] = 'farmacia', extra: Record<string, unknown> = {}) =>
    lc_post(`/procurement/${lc_p.body?.id}/bids`, { fornecedor_id: f.body?.id, validade: addD(lc_hoje, 30), precos: precos.map(([i, v]) => ({ item_id: i?.id, preco_unitario: v })), ...extra }, role);
  check('recepção não registra proposta → 403; validade vencida → 422; item de outro processo → 422', (await lc_bid(lc_fa, [[lc_i1, 19]], 'recepcao')).status === 403
        && (await lc_bid(lc_fa, [[lc_i1, 19]], 'farmacia', { validade: addD(lc_hoje, -1) })).body?.erro?.codigo === 'PROPOSTA_VENCIDA'
        && (await lc_bid(lc_fa, [[{ id: '00000000-0000-4000-8000-000000000001' }, 19]])).body?.erro?.codigo === 'ITEM_DE_OUTRO_PROCESSO');
  await lc_bid(lc_fa, [[lc_i1, 19], [lc_i2, 1.6]]);
  await lc_bid(lc_fb, [[lc_i1, 18.5]], 'faturamento');
  const lc_b3 = await lc_bid(lc_fc, [[lc_i1, 18.5], [lc_i2, 1.4]]);
  check('três propostas, cotações por item ordenadas', lc_b3.status === 201 && lc_b3.body.resumo.propostas === 3 && lc_b3.body.itens[0].cotacoes[0].preco_unitario === 18.5
        && lc_b3.body.propostas[2].total === 19200, lc_b3.body?.propostas);
  check('mesmo fornecedor de novo → 409', (await lc_bid(lc_fa, [[lc_i1, 17]])).body?.erro?.codigo === 'PROPOSTA_DUPLICADA');
  check('homologar no prazo das propostas → 422', (await lc_post(`/procurement/${lc_p.body?.id}/award`, {})).body?.erro?.codigo === 'PRAZO_EM_ANDAMENTO');
  await ov_sql(`UPDATE procurement_processes SET proposals_until = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 1 WHERE id = $1`, [lc_p.body?.id]);
  check('proposta depois do prazo → 422', (await lc_bid(lc_fa, [[lc_i1, 17]], 'faturamento')).body?.erro?.codigo === 'PRAZO_ENCERRADO');
  check('recepção não desclassifica → 403', (await lc_post(`/procurement/bids/${lc_b3.body?.propostas?.[0]?.id}/disqualify`, { motivo: 'Sem certidão negativa de débitos' }, 'recepcao')).status === 403);
  await lc_post(`/procurement/bids/${lc_b3.body?.propostas?.[0]?.id}/disqualify`, { motivo: 'Sem certidão negativa de débitos válida' });
  check('cotação prévia com 2 válidas sem justificativa → 422', (await lc_post(`/procurement/${lc_p.body?.id}/award`, {})).body?.erro?.codigo === 'MIN_PROPOSTAS');
  const lc_h = await lc_post(`/procurement/${lc_p.body?.id}/award`, { justificativa_poucas_propostas: 'Só três distribuidores atendem a região; um foi desclassificado' });
  check('homologado: menor preço por item, empate fica com a proposta que chegou antes, economia', lc_h.body?.situacao === 'homologado'
        && lc_h.body.itens[0].vencedor?.fornecedor?.nome === 'Hospimais Produtos' && lc_h.body.itens[1].vencedor?.fornecedor?.nome === 'Cirúrgica Norte'
        && lc_h.body.resumo.homologado === 19200 && lc_h.body.resumo.economia === 1550 && lc_h.body.resumo.economia_pct === 7.5 && lc_h.body.vencedores.length === 2, lc_h.body?.resumo);
  // dispensa acima do estimado; inexigibilidade com fornecedor único; deserto e fracassado
  const lc_d = await lc_post('/procurement', { ...lc_proc, objeto: 'Conserto emergencial da autoclave', modalidade: 'dispensa', categoria: 'servicos',
    justificativa: 'Equipamento parado e risco de desabastecimento de material estéril', itens: [{ descricao: 'Troca da válvula', unidade: 'sv', quantidade: 1, preco_estimado: 100 }] });
  await lc_post(`/procurement/${lc_d.body?.id}/bids`, { fornecedor_id: lc_fa.body?.id, validade: addD(lc_hoje, 10), precos: [{ item_id: lc_d.body?.itens?.[0]?.id, preco_unitario: 120 }] }, 'farmacia');
  check('acima do estimado sem justificativa → 422; com ela homologa', (await lc_post(`/procurement/${lc_d.body?.id}/award`, {})).body?.erro?.codigo === 'ACIMA_DO_ESTIMADO'
        && (await lc_post(`/procurement/${lc_d.body?.id}/award`, { justificativa_preco: 'Peça importada com variação cambial no mês' })).body?.justificativas?.preco?.startsWith('Peça'));
  const lc_x = await lc_post('/procurement', { ...lc_proc, objeto: 'Manutenção do acelerador linear', modalidade: 'inexigibilidade', categoria: 'servicos',
    justificativa: 'Fabricante é o único autorizado a manter o equipamento', itens: [{ descricao: 'Manutenção preventiva anual', unidade: 'sv', quantidade: 1, preco_estimado: 90000 }] });
  const lc_xb = (f: any) => lc_post(`/procurement/${lc_x.body?.id}/bids`, { fornecedor_id: f.body?.id, validade: addD(lc_hoje, 10), precos: [{ item_id: lc_x.body?.itens?.[0]?.id, preco_unitario: 88000 }] }, 'farmacia');
  await lc_xb(lc_fb);
  check('inexigibilidade aceita uma só proposta → 422; deserto com proposta → 422; cancela', (await lc_xb(lc_fc)).body?.erro?.codigo === 'INEXIGIBILIDADE_UNICA'
        && (await lc_post(`/procurement/${lc_x.body?.id}/close`, { situacao: 'deserto', motivo: 'Nenhum interessado apareceu' })).body?.erro?.codigo === 'TEM_PROPOSTA'
        && (await lc_post(`/procurement/${lc_x.body?.id}/close`, { situacao: 'cancelado', motivo: 'Equipamento será substituído no ano que vem' })).body?.situacao === 'cancelado');
  const lc_v = await lc_post('/procurement', { ...lc_proc, objeto: 'Aquisição de cadeiras de quimioterapia', modalidade: 'pregao_eletronico', itens: [{ descricao: 'Poltrona reclinável', unidade: 'un', quantidade: 4, preco_estimado: 7000 }] });
  check('fracassado sem proposta → 422; deserto encerra', (await lc_post(`/procurement/${lc_v.body?.id}/close`, { situacao: 'fracassado', motivo: 'Todas desclassificadas no pregão' })).body?.erro?.codigo === 'NAO_FRACASSADO'
        && (await lc_post(`/procurement/${lc_v.body?.id}/close`, { situacao: 'deserto', motivo: 'Pregão sem nenhum lance registrado' })).body?.situacao === 'deserto');
  // contrato
  const lc_ct = (f: any, extra: Record<string, unknown> = {}) => lc_post(`/procurement/${lc_p.body?.id}/contracts`,
    { fornecedor_id: f.body?.id, inicio: addD(lc_hoje, -30), fim: addD(lc_hoje, 150), gestor: 'Marcos (suprimentos)', fiscal: 'Paula (farmácia)', ...extra });
  check('contrato: não vencedor → 422; gestor = fiscal → 400; vigência > 60 meses → 422', (await lc_ct(lc_fa)).body?.erro?.codigo === 'FORNECEDOR_NAO_VENCEDOR'
        && (await lc_ct(lc_fb, { fiscal: 'marcos (suprimentos)' })).status === 400 && (await lc_ct(lc_fb, { fim: addD(lc_hoje, 1900) })).body?.erro?.codigo === 'VIGENCIA_LONGA');
  const lc_c = await lc_ct(lc_fb);
  check('contrato CT com o valor dos itens vencidos', lc_c.status === 201 && /^CT-\d{4}-\d{6}$/.test(lc_c.body.codigo) && lc_c.body.valores.inicial === 18500
        && lc_c.body.valores.limite_aditivo === 4625 && lc_c.body.dias_para_vencer === 150 && (await lc_ct(lc_fb)).body?.erro?.codigo === 'CONTRATO_EXISTENTE', lc_c.body?.valores);
  const lc_ad = (b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'admin') => lc_post(`/contracts/${lc_c.body?.id}/amendments`, { motivo: 'Aumento do consumo no setor de infusão', ...b }, role);
  check('recepção não adita → 403; acréscimo acima de 25% → 422', (await lc_ad({ tipo: 'acrescimo', valor: 1000 }, 'recepcao')).status === 403
        && (await lc_ad({ tipo: 'acrescimo', valor: 5000 })).body?.erro?.codigo === 'ADITIVO_ACIMA_LIMITE');
  await lc_ad({ tipo: 'acrescimo', valor: 3000 });
  check('acréscimos somam no limite → 422', (await lc_ad({ tipo: 'acrescimo', valor: 2000 })).body?.erro?.codigo === 'ADITIVO_ACIMA_LIMITE');
  const lc_pz = await lc_ad({ tipo: 'prazo', novo_fim: addD(lc_hoje, 400) });
  check('aditivo de prazo e de valor: valor atual e fim novos', lc_pz.body?.valores?.atual === 21500 && lc_pz.body.fim === addD(lc_hoje, 400)
        && lc_pz.body.aditivos.length === 2 && lc_pz.body.aditivos[1].fim_anterior === addD(lc_hoje, 150) && lc_pz.body.valores.acrescimo_disponivel === 1625, lc_pz.body?.valores);
  const lc_ex = (b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'farmacia') => lc_post(`/contracts/${lc_c.body?.id}/executions`,
    { data: lc_hoje, valor: 9000, nota_fiscal: '1234', descricao: 'Entrega de 486 caixas de luva', vencimento: addD(lc_hoje, 28), ...b }, role);
  check('recepção não lança execução → 403; data futura → 422; acima do saldo → 422', (await lc_ex({}, 'recepcao')).status === 403
        && (await lc_ex({ data: addD(lc_hoje, 1) })).body?.erro?.codigo === 'DATA_FUTURA' && (await lc_ex({ valor: 30000 })).body?.erro?.codigo === 'SALDO_INSUFICIENTE');
  const lc_e1 = await lc_ex({});
  const lc_t1 = (await ov_sql(`SELECT amount, status, category, document, supplier_id FROM payables WHERE id = $1`, [lc_e1.body?.execucoes?.[0]?.titulo?.id])).rows[0];
  check('execução lança o título a pagar do fornecedor', lc_e1.status === 201 && lc_e1.body.valores.executado === 9000 && lc_e1.body.valores.saldo === 12500
        && Number(lc_t1?.amount) === 9000 && lc_t1.status === 'aberto' && lc_t1.category === 'materiais' && lc_t1.document === 'NF 1234' && lc_t1.supplier_id === lc_fb.body?.id, lc_t1);
  check('mesma nota de novo → 409', (await lc_ex({ valor: 100 })).body?.erro?.codigo === 'NOTA_DUPLICADA');
  const lc_e2 = await lc_ex({ valor: 10000, nota_fiscal: '1235' }, 'faturamento');
  check('supressão acima de 25% → 422; abaixo do executado → 422', (await lc_ad({ tipo: 'supressao', valor: 5000 })).body?.erro?.codigo === 'ADITIVO_ACIMA_LIMITE'
        && (await lc_ad({ tipo: 'supressao', valor: 4000 })).body?.erro?.codigo === 'SUPRESSAO_ABAIXO_EXECUTADO');
  const lc_sp = await lc_ad({ tipo: 'supressao', valor: 2000 });
  check('supressão reduz o valor atual', lc_sp.body?.valores?.atual === 19500 && lc_sp.body.valores.saldo === 500 && lc_sp.body.valores.supressoes === 2000, lc_sp.body?.valores);
  const lc_c2 = await lc_post(`/procurement/${lc_p.body?.id}/contracts`, { fornecedor_id: lc_fc.body?.id, inicio: lc_hoje, fim: addD(lc_hoje, 45), gestor: 'Marcos (suprimentos)', fiscal: 'Paula (farmácia)' });
  const lc_pn = (await call('faturamento', 'GET', '/api/v1/procurement/dashboard')).body;
  check('painel: economia, vigentes, saldo baixo e a vencer em 90 dias', lc_pn?.contratos?.vigentes === 2 && lc_pn.contratos.executado_no_mes === 19000
        && lc_pn.saldo_baixo.some((c: any) => c.codigo === lc_c.body?.codigo && c.executado_pct === 97.4) && lc_pn.vencem_em_90_dias[0]?.codigo === lc_c2.body?.codigo
        && lc_pn.processos.homologados_12_meses === 2 && lc_pn.processos.sem_vencedor_12_meses === 1 && lc_pn.economia.valor === 1530, lc_pn);
  check('recepção não estorna → 403', (await lc_post(`/contracts/executions/${lc_e2.body?.execucoes?.[0]?.id}/reverse`, { motivo: 'Nota emitida com valor errado' }, 'recepcao')).status === 403);
  const lc_es = await lc_post(`/contracts/executions/${lc_e2.body?.execucoes?.[0]?.id}/reverse`, { motivo: 'Nota emitida com valor errado' });
  const lc_t2 = (await ov_sql(`SELECT status FROM payables WHERE id = $1`, [lc_e2.body?.execucoes?.[0]?.titulo?.id])).rows[0];
  check('estorno devolve o saldo e cancela o título; de novo → 409', lc_es.body?.valores?.saldo === 10500 && lc_t2?.status === 'cancelado'
        && (await lc_post(`/contracts/executions/${lc_e2.body?.execucoes?.[0]?.id}/reverse`, { motivo: 'Nota emitida com valor errado' })).body?.erro?.codigo === 'JA_ESTORNADA', lc_es.body?.valores);
  await ov_sql(`UPDATE payables SET status = 'pago', paid_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date, paid_amount = amount, payment_method = 'pix' WHERE id = $1`, [lc_e1.body?.execucoes?.[0]?.titulo?.id]);
  check('título já pago não estorna → 409', (await lc_post(`/contracts/executions/${lc_e1.body?.execucoes?.[0]?.id}/reverse`, { motivo: 'Tentativa de estorno indevida' })).body?.erro?.codigo === 'TITULO_NAO_ABERTO');
  await ov_sql(`UPDATE contracts SET starts_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 40, ends_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 1 WHERE id = $1`, [lc_c2.body?.id]);
  const lc_c2v = (await call('recepcao', 'GET', `/api/v1/contracts/${lc_c2.body?.id}`)).body;
  check('contrato vencido não adita → 422', lc_c2v?.vencido === true
        && (await lc_post(`/contracts/${lc_c2.body?.id}/amendments`, { tipo: 'prazo', novo_fim: addD(lc_hoje, 90), motivo: 'Prorrogar o fornecimento de seringas' })).body?.erro?.codigo === 'CONTRATO_VENCIDO');
  const lc_rs = await lc_post(`/contracts/${lc_c.body?.id}/close`, { situacao: 'rescindido', motivo: 'Atrasos recorrentes nas entregas' });
  check('rescindido: sem execução nova; listas', lc_rs.body?.situacao === 'rescindido' && (await lc_ex({ valor: 10, nota_fiscal: '9999' })).body?.erro?.codigo === 'CONTRATO_ENCERRADO'
        && (await call('recepcao', 'GET', '/api/v1/contracts')).body?.contratos?.length === 1 && (await call('recepcao', 'GET', '/api/v1/contracts?situacao=todos')).body?.contratos?.length === 2
        && (await call('recepcao', 'GET', '/api/v1/procurement?situacao=todos')).body?.processos?.length === 4);

  section('11zq. Projetos de investimento: VPL, TIR e payback, aprovação, desembolsos até o aprovado, revisão e pós-avaliação');
  const iv_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'admin') => call(role, 'POST', `/api/v1/investments${path}`, b);
  const iv_fl = (anual: number) => [{ ano: 0, investimento: 100000, entradas: 0, saidas: 0 }, ...[1, 2, 3, 4, 5].map((ano) => ({ ano, investimento: 0, entradas: anual + 20000, saidas: 20000 }))];
  const iv_proj = { titulo: 'Segundo ultrassom para a central de exames', justificativa: 'Fila de ultrassom passa de 20 dias e há demanda reprimida de convênios',
    categoria: 'equipamento', patrocinador: 'Diretoria técnica', responsavel: 'Coordenação de imagem', tma_pct: 10, fluxos: iv_fl(30000) };
  check('recepção não propõe → 403; fluxo pulando ano → 400; sem investimento → 400', (await iv_post('', iv_proj, 'recepcao')).status === 403
        && (await iv_post('', { ...iv_proj, fluxos: [iv_fl(1)[0], { ...iv_fl(1)[2], ano: 2 }] }, 'faturamento')).status === 400
        && (await iv_post('', { ...iv_proj, fluxos: iv_fl(30000).map((f) => ({ ...f, investimento: 0 })) }, 'faturamento')).status === 400);
  const iv_p = await iv_post('', iv_proj, 'faturamento');
  const iv_a = iv_p.body?.analise;
  check('análise: VPL, TIR, paybacks e índice de lucratividade', iv_p.status === 201 && /^PI-\d{4}-\d{6}$/.test(iv_p.body.codigo) && iv_a?.vpl === 13723.6 && iv_a.tir_pct === 15.24
        && iv_a.payback_anos === 3.33 && iv_a.payback_descontado_anos === 4.26 && iv_a.indice_lucratividade === 1.14 && iv_a.fluxo[5].acumulado === 50000, iv_a);
  const iv_tma = await iv_post(`/${iv_p.body?.id}/cashflows`, { tma_pct: 16, fluxos: iv_fl(30000) }, 'faturamento');
  check('TMA acima da TIR: VPL negativo', iv_tma.body?.analise?.vpl < 0 && iv_tma.body.analise.viavel === false, iv_tma.body?.analise);
  check('recepção não aprova → 403; VPL negativo sem justificativa → 422', (await iv_post(`/${iv_p.body?.id}/approve`, { nota: 'Aprovado na reunião de diretoria' }, 'recepcao')).status === 403
        && (await iv_post(`/${iv_p.body?.id}/approve`, { nota: 'Aprovado na reunião de diretoria' })).body?.erro?.codigo === 'APROVACAO_VPL_NEGATIVO');
  const iv_ap = await iv_post(`/${iv_p.body?.id}/approve`, { nota: 'Aprovado na reunião de diretoria de dezembro', justificativa_vpl: 'Exigência de prazo dos convênios para exames de estadiamento oncológico' });
  check('aprovado com o investimento como valor e a justificativa na decisão', iv_ap.body?.situacao === 'aprovado' && iv_ap.body.execucao?.aprovado === 100000
        && iv_ap.body.decisao?.nota?.includes('VPL negativo') && (await iv_post(`/${iv_p.body?.id}/cashflows`, { fluxos: iv_fl(1000) }, 'faturamento')).body?.erro?.codigo === 'SITUACAO_INVALIDA', iv_ap.body?.decisao);
  const iv_ds = (b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'faturamento') => iv_post(`/${iv_p.body?.id}/disbursements`, { data: today(), valor: 60000, descricao: 'Sinal do equipamento', ...b }, role);
  check('desembolso: recepção → 403; futuro → 422; contrato inexistente → 404', (await iv_ds({}, 'recepcao')).status === 403
        && (await iv_ds({ data: addD(today(), 1) })).body?.erro?.codigo === 'DATA_FUTURA' && (await iv_ds({ contrato_id: '00000000-0000-4000-8000-000000000009' })).status === 404);
  const iv_d1 = await iv_ds({ documento: 'NF 7781', contrato_id: lc_c2.body?.id });
  check('desembolso ligado a contrato; acima do saldo aprovado → 422', iv_d1.status === 201 && iv_d1.body.execucao.realizado === 60000 && iv_d1.body.desembolsos[0].contrato?.codigo === lc_c2.body?.codigo
        && (await iv_ds({ valor: 50000, descricao: 'Instalação e treinamento' })).body?.erro?.codigo === 'ACIMA_DO_APROVADO', iv_d1.body?.execucao);
  check('revisão abaixo do realizado → 422; recepção → 403', (await iv_post(`/${iv_p.body?.id}/revise`, { novo_valor: 50000, motivo: 'Desconto negociado com o fabricante' })).body?.erro?.codigo === 'ABAIXO_DO_REALIZADO'
        && (await iv_post(`/${iv_p.body?.id}/revise`, { novo_valor: 120000, motivo: 'Inclusão de transdutor endocavitário' }, 'recepcao')).status === 403);
  const iv_rv = await iv_post(`/${iv_p.body?.id}/revise`, { novo_valor: 120000, motivo: 'Inclusão de transdutor endocavitário' });
  check('revisão: aprovado novo, original guardado', iv_rv.body?.execucao?.aprovado === 120000 && iv_rv.body.execucao.aprovado_original === 100000 && iv_rv.body.revisoes.length === 1, iv_rv.body?.execucao);
  const iv_d2 = await iv_ds({ valor: 55000, descricao: 'Saldo do equipamento e transdutor' });
  const iv_p2 = await iv_post('', { ...iv_proj, titulo: 'Painel solar no telhado do bloco B', categoria: 'obra_reforma', fluxos: iv_fl(45000) }, 'faturamento');
  const iv_p3 = await iv_post('', { ...iv_proj, titulo: 'Sistema de prontuário com assinatura em nuvem', categoria: 'tecnologia', fluxos: iv_fl(26000) }, 'faturamento');
  const iv_pn = (await call('recepcao', 'GET', '/api/v1/investments/dashboard')).body;
  check('painel: carteira, propostos por VPL, execução e acima de 90%', iv_pn?.carteira?.propostos === 2 && iv_pn.carteira.aprovados === 1
        && iv_pn.propostos.por_vpl[0]?.codigo === iv_p2.body?.codigo && iv_pn.propostos.vpl_negativo === 1 && iv_pn.em_execucao.realizado === 115000
        && iv_pn.acima_de_90_pct[0]?.executado_pct === 95.8, iv_pn);
  const iv_es = await iv_post(`/disbursements/${iv_d2.body?.desembolsos?.[0]?.id}/reverse`, { motivo: 'Lançado em duplicidade com a NF do contrato' });
  check('estorno devolve o saldo; de novo → 409', iv_es.body?.execucao?.realizado === 60000
        && (await iv_post(`/disbursements/${iv_d2.body?.desembolsos?.[0]?.id}/reverse`, { motivo: 'Lançado em duplicidade com a NF' })).body?.erro?.codigo === 'JA_ESTORNADO');
  check('com desembolso não cancela → 422', (await iv_post(`/${iv_p.body?.id}/cancel`, { motivo: 'Diretoria desistiu da compra' })).body?.erro?.codigo === 'TEM_DESEMBOLSO');
  await iv_ds({ valor: 45000, descricao: 'Saldo do equipamento e transdutor' });
  const iv_cl = await iv_post(`/${iv_p.body?.id}/complete`, { nota: 'Equipamento em uso desde a semana passada' });
  check('concluído com pós-avaliação contra o aprovado original', iv_cl.body?.situacao === 'concluido' && iv_cl.body.execucao.realizado === 105000
        && iv_cl.body.execucao.variacao_sobre_original_pct === 5 && iv_cl.body.encerramento?.nota?.startsWith('Equipamento'), iv_cl.body?.execucao);
  check('rejeitar e cancelar propostos; concluir sem desembolso → 409', (await iv_post(`/${iv_p2.body?.id}/reject`, { nota: 'Telhado precisa de reforço estrutural antes' })).body?.situacao === 'rejeitado'
        && (await iv_post(`/${iv_p3.body?.id}/cancel`, { motivo: 'Fornecedor descontinuou o produto' })).body?.situacao === 'cancelado'
        && (await iv_post(`/${iv_p3.body?.id}/complete`, { nota: 'Tentativa de concluir cancelado' })).body?.erro?.codigo === 'SITUACAO_INVALIDA'
        && (await call('recepcao', 'GET', '/api/v1/investments')).body?.projetos?.length === 3 && (await call('recepcao', 'GET', '/api/v1/investments?situacao=concluido')).body?.projetos?.length === 1);

  section('11zr. Check-up: pacote com devolutiva, pedido com rateio do preço, vínculo com a agenda, falta, dispensa e conclusão');
  const ck_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'admin') => call(role, 'POST', `/api/v1/checkup${path}`, b);
  const ck_pac = { codigo: 'ck-mama', nome: 'Check-up da mama', preco: 990, validade_dias: 60,
    procedimentos: ['40808041-MAMO', '40901122-US', '40304361-LAB', '10101012-MAS1'], devolutiva: '10101012-MAS1' };
  check('recepção não cria pacote → 403; devolutiva que não é consulta → 422; quimioterapia no pacote → 422', (await ck_post('/packages', ck_pac, 'recepcao')).status === 403
        && (await ck_post('/packages', { ...ck_pac, devolutiva: '40901122-US' })).body?.erro?.codigo === 'DEVOLUTIVA_NAO_CONSULTA'
        && (await ck_post('/packages', { ...ck_pac, procedimentos: [...ck_pac.procedimentos, '20104219-QT'] })).body?.erro?.codigo === 'PROCEDIMENTO_INVALIDO');
  const ck_pk = await ck_post('/packages', ck_pac);
  check('pacote com preço avulso e desconto', ck_pk.status === 201 && ck_pk.body.codigo === 'CK-MAMA' && ck_pk.body.preco_avulso === 1330 && ck_pk.body.desconto_pct === 25.6
        && ck_pk.body.itens.filter((i: any) => i.devolutiva).length === 1, ck_pk.body);
  const ck_E = weekday(20), ck_C0 = weekday(14), ck_C = weekday(30);
  const ck_book = async (codigo: string, dia: string, n: number, i = 0) => {
    const r = (await avail('recepcao', { tipo: codigo.startsWith('10101012') ? 'consulta' : 'exame', procedimento_codigo: codigo, data_inicio: dia, data_fim: dia, limite: 20 })).body?.resultados?.[0];
    return call('recepcao', 'POST', '/api/v1/appointments', { slot_token: r?.slots?.[i]?.slot_token, paciente: newPatient(n), aceita_particular: true });
  };
  const ck_mamo = await ck_book('40808041-MAMO', ck_E, 960);
  const ck_pid = ck_mamo.body?.paciente?.id;
  const ck_o = await ck_post('/orders', { paciente_id: ck_pid, pacote_id: ck_pk.body?.id, empresa: 'Metalúrgica Exemplo' }, 'recepcao');
  const ck_it = (o: any, cod: string) => o?.itens?.find((i: any) => i.procedimento.codigo === cod);
  check('pedido CHK com preço rateado pelo preço particular', ck_o.status === 201 && /^CHK-\d{4}-\d{6}$/.test(ck_o.body.codigo) && ck_it(ck_o.body, '40808041-MAMO')?.parte === 223.31
        && ck_it(ck_o.body, '10101012-MAS1')?.parte === 372.18 && ck_o.body.itens.reduce((s: number, i: any) => s + i.parte, 0) === 990 && ck_o.body.etapa === 'agendando', ck_o.body?.itens);
  check('mesmo pacote aberto de novo → 409', (await ck_post('/orders', { paciente_id: ck_pid, pacote_id: ck_pk.body?.id }, 'recepcao')).body?.erro?.codigo === 'PEDIDO_ABERTO');
  const ck_link = (o: any, cod: string, ag: any, role: Parameters<typeof call>[0] = 'recepcao') => ck_post(`/items/${ck_it(o, cod)?.id}/link`, { agendamento_id: ag?.body?.id ?? ag }, role);
  check('procedimento diferente → 422; devolutiva antes de agendar os exames → 422', (await ck_link(ck_o.body, '40901122-US', ck_mamo)).body?.erro?.codigo === 'OUTRO_PROCEDIMENTO'
        && (await ck_link(ck_o.body, '10101012-MAS1', await ck_book('10101012-MAS1', ck_C, 960))).body?.erro?.codigo === 'EXAMES_PENDENTES');
  const ck_l1 = await ck_link(ck_o.body, '40808041-MAMO', ck_mamo);
  check('vínculo: o título particular passa a ser a parte do pacote', ck_it(ck_l1.body, '40808041-MAMO')?.etapa === 'agendado'
        && ck_it(ck_l1.body, '40808041-MAMO')?.agendamento?.financeiro?.valor_previsto === 223.31, ck_it(ck_l1.body, '40808041-MAMO'));
  check('agendamento já usado → 409', (await ck_link(ck_l1.body, '40808041-MAMO', ck_mamo)).body?.erro?.codigo === 'ITEM_JA_AGENDADO');
  const ck_us = await ck_book('40901122-US', weekday(21), 960);
  const ck_cand = (await call('recepcao', 'GET', `/api/v1/checkup/orders/${ck_o.body?.id}`)).body?.itens;
  check('item pendente lista os agendamentos vinculáveis do paciente', ck_it({ itens: ck_cand }, '40901122-US')?.candidatos?.some((c: any) => c.id === ck_us.body?.id)
        && !ck_it({ itens: ck_cand }, '40901122-US')?.candidatos?.some((c: any) => c.id === ck_mamo.body?.id) && ck_it({ itens: ck_cand }, '40808041-MAMO')?.candidatos === undefined);
  const ck_l2 = await ck_link(ck_o.body, '40901122-US', ck_us);
  check('segundo exame agendado e vinculado', ck_us.status === 201 && ck_it(ck_l2.body, '40901122-US')?.etapa === 'agendado', ck_us.body?.erro ?? ck_l2.body?.erro);
  check('recepção não dispensa → 403; devolutiva não se dispensa → 422', (await ck_post(`/items/${ck_it(ck_o.body, '40304361-LAB')?.id}/waive`, { motivo: 'Exame feito há 15 dias em outro laboratório' }, 'recepcao')).status === 403
        && (await ck_post(`/items/${ck_it(ck_o.body, '10101012-MAS1')?.id}/waive`, { motivo: 'Paciente não quer a consulta de devolutiva' })).body?.erro?.codigo === 'DEVOLUTIVA_OBRIGATORIA');
  const ck_wv = await ck_post(`/items/${ck_it(ck_o.body, '40304361-LAB')?.id}/waive`, { motivo: 'Exame feito há 15 dias em outro laboratório' });
  check('item dispensado com motivo; etapa em exames', ck_it(ck_wv.body, '40304361-LAB')?.etapa === 'dispensado' && ck_wv.body.etapa === 'em_exames', ck_wv.body?.resumo);
  // devolutiva num dia antes dos exames (dia 20): o primeiro dia útil, a partir do 14, com horário de mastologia
  let ck_dv0: any, ck_dia0 = ck_C0;
  for (let n = 14; n < 20 && !(ck_dv0?.status === 201); n++) { ck_dia0 = weekday(n); if (ck_dia0 < ck_E) ck_dv0 = await ck_book('10101012-MAS1', ck_dia0, 960); }
  const ck_dv0l = await ck_link(ck_o.body, '10101012-MAS1', ck_dv0);
  check('devolutiva antes do último exame → 422', ck_dv0l.body?.erro?.codigo === 'DEVOLUTIVA_ANTES_DOS_EXAMES', [ck_dia0, ck_dv0?.body?.erro ?? ck_dv0?.body?.inicio, ck_dv0l.body?.erro]);
  const ck_cons = await ck_book('10101012-MAS1', ck_C, 960, 1);
  const ck_l3 = await ck_link(ck_o.body, '10101012-MAS1', ck_cons);
  check('devolutiva vinculada depois dos exames', ck_it(ck_l3.body, '10101012-MAS1')?.etapa === 'agendado' && ck_l3.body.etapa === 'em_exames', ck_l3.body?.erro ?? ck_l3.body?.resumo);
  check('concluir com itens pendentes → 422', (await ck_post(`/orders/${ck_o.body?.id}/complete`, {}, 'recepcao')).body?.erro?.codigo === 'ITENS_PENDENTES');
  await call('recepcao', 'PATCH', `/api/v1/appointments/${ck_us.body?.id}/status`, { status: 'faltou', motivo: 'Não compareceu' });
  const ck_f = (await call('recepcao', 'GET', `/api/v1/checkup/orders/${ck_o.body?.id}`)).body;
  check('falta devolve o item para pendente', ck_it(ck_f, '40901122-US')?.etapa === 'pendente' && ck_it(ck_f, '40901122-US')?.ultimo_agendamento_inativo === 'faltou' && ck_f.etapa === 'agendando', ck_it(ck_f, '40901122-US'));
  const ck_us2 = await ck_book('40901122-US', weekday(22), 960);
  await ck_link(ck_o.body, '40901122-US', ck_us2);
  for (const ag of [ck_mamo, ck_us2, ck_cons]) {
    await call('recepcao', 'PATCH', `/api/v1/appointments/${ag.body?.id}/status`, { status: 'em_atendimento' });
    await call('recepcao', 'PATCH', `/api/v1/appointments/${ag.body?.id}/status`, { status: 'realizado' });
  }
  const ck_cl = await ck_post(`/orders/${ck_o.body?.id}/complete`, {}, 'recepcao');
  check('concluído com exames e devolutiva realizados', ck_cl.body?.situacao === 'concluido' && ck_cl.body.resumo.realizados === 3 && ck_cl.body.resumo.dispensados === 1, ck_cl.body?.erro ?? ck_cl.body?.resumo);
  const ck_lab2 = await ck_book('40304361-LAB', ck_E, 961);
  const ck_o2 = await ck_post('/orders', { paciente_id: ck_lab2.body?.paciente?.id, pacote_id: ck_pk.body?.id }, 'recepcao');
  await ov_sql(`UPDATE checkup_orders SET expires_on = (now() AT TIME ZONE 'America/Sao_Paulo')::date - 1 WHERE id = $1`, [ck_o2.body?.id]);
  check('pedido vencido não vincula → 422', (await ck_link(ck_o2.body, '40304361-LAB', ck_lab2)).body?.erro?.codigo === 'PEDIDO_VENCIDO');
  const ck_pn = (await call('faturamento', 'GET', '/api/v1/checkup/dashboard')).body;
  check('painel: abertos, vencidos, concluídos no mês e por pacote', ck_pn?.abertos === 1 && ck_pn.vencidos.length === 1 && ck_pn.mes.concluidos === 1
        && ck_pn.por_pacote[0]?.codigo === 'CK-MAMA' && ck_pn.por_pacote[0].receita_12_meses === 1980, ck_pn);
  check('recepção não cancela → 403; admin cancela', (await ck_post(`/orders/${ck_o2.body?.id}/cancel`, { motivo: 'Empresa desistiu do convênio de check-up' }, 'recepcao')).status === 403
        && (await ck_post(`/orders/${ck_o2.body?.id}/cancel`, { motivo: 'Empresa desistiu do convênio de check-up' })).body?.situacao === 'cancelado');
  const ck_in = await ck_post(`/packages/${ck_pk.body?.id}`, { ativo: false });
  check('pacote inativo não abre pedido → 409', ck_in.body?.ativo === false
        && (await ck_post('/orders', { paciente_id: ck_pid, pacote_id: ck_pk.body?.id }, 'recepcao')).body?.erro?.codigo === 'PACOTE_INATIVO');

  section('11zs. Home Care: elegibilidade, plano, agenda da semana, visitas, insumos do estoque, suspensão e alta');
  const hc_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'recepcao') => call(role, 'POST', `/api/v1/homecare${path}`, b);
  const hc_pac = await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(970), nome: 'Joaquim Domiciliar Teste' });
  const hc_base = { paciente_id: hc_pac.body?.id, origem: 'alta_hospitalar', complexidade: 'alta', endereco: 'Rua das Acácias, 120, apto 31 - Jardim Teste', regiao: 'Zona Sul',
    cuidador: 'Marta (filha)', cuidador_telefone: '+5511977770001', medico: 'Dra. Paula Teste', diagnostico: 'Neoplasia de pulmão em cuidados paliativos',
    elegibilidade: { cuidador: true, domicilio: true, termo: true },
    plano: [{ categoria: 'medico', visitas_semana: 1 }, { categoria: 'enfermeiro', visitas_semana: 3 }, { categoria: 'tecnico_enfermagem', visitas_semana: 7 }] };
  check('sem termo → 422; complexidade alta sem médico → 422; farmácia não admite → 403',
        (await hc_post('/admissions', { ...hc_base, elegibilidade: { cuidador: true, domicilio: true, termo: false } })).body?.erro?.codigo === 'NAO_ELEGIVEL'
        && (await hc_post('/admissions', { ...hc_base, plano: hc_base.plano.slice(1) })).body?.erro?.codigo === 'PLANO_INSUFICIENTE'
        && (await hc_post('/admissions', hc_base, 'farmacia')).status === 403);
  const hc_a = await hc_post('/admissions', hc_base);
  const hc_id = hc_a.body?.id;
  check('admissão HC ativa com plano; segunda admissão do mesmo paciente → 409', hc_a.status === 201 && /^HC-\d{4}-\d{6}$/.test(hc_a.body.codigo) && hc_a.body.situacao === 'ativo'
        && hc_a.body.plano.length === 3 && (await hc_post('/admissions', hc_base)).body?.erro?.codigo === 'JA_EM_HOME_CARE', hc_a.body);
  const hc_seg = (() => { const d = new Date(Date.parse(today() + 'T12:00:00Z')); return addD(today(), -((d.getUTCDay() + 6) % 7)); })();
  const hc_g1 = await hc_post('/schedule', { semana: addD(hc_seg, 7) });
  const hc_g2 = await hc_post('/schedule', { semana: addD(hc_seg, 9) });
  check('agenda da próxima semana gera 11 visitas; gerar de novo não duplica', hc_g1.body?.visitas_criadas === 11 && hc_g1.body.semana === addD(hc_seg, 7)
        && hc_g2.body?.visitas_criadas === 0 && hc_g2.body.semana === addD(hc_seg, 7), [hc_g1.body, hc_g2.body]);
  const hc_d1 = (await call('recepcao', 'GET', `/api/v1/homecare/admissions/${hc_id}`)).body;
  const hc_enf = hc_d1?.visitas?.filter((v: any) => v.categoria === 'enfermeiro').map((v: any) => v.data).sort();
  check('enfermeiro 3x/semana: segunda, terça e quinta', JSON.stringify(hc_enf) === JSON.stringify([addD(hc_seg, 7), addD(hc_seg, 8), addD(hc_seg, 10)]), hc_enf);
  check('semana passada → 422; mais de 4 semanas à frente → 422', (await hc_post('/schedule', { semana: addD(hc_seg, -7) })).body?.erro?.codigo === 'SEMANA_PASSADA'
        && (await hc_post('/schedule', { semana: addD(hc_seg, 35) })).body?.erro?.codigo === 'SEMANA_DISTANTE');
  const hc_g0 = await hc_post('/schedule', {});
  const hc_dia = (await call('farmacia', 'GET', '/api/v1/homecare/visits')).body;
  const hc_tec = hc_dia?.visitas?.find((v: any) => v.categoria === 'tecnico_enfermagem' && v.admissao.id === hc_id);
  check('semana atual gerada e a visita do técnico está na agenda de hoje com endereço e cuidador', hc_g0.body?.visitas_criadas > 0 && hc_tec?.situacao === 'agendada'
        && hc_tec.admissao.endereco.startsWith('Rua das Acácias') && hc_tec.admissao.cuidador_telefone === '+5511977770001', hc_dia);
  const hc_reg = { resultado: 'realizada', profissional: 'Téc. Ana Teste', duracao_min: 60, evolucao: 'Curativo da lesão sacral, sinais vitais estáveis, sem dor' };
  const hc_r1 = await hc_post(`/visits/${hc_tec?.id}/record`, hc_reg, 'farmacia');
  check('visita realizada registrada pela equipe', hc_r1.status === 200 && hc_r1.body.visitas.find((v: any) => v.id === hc_tec?.id)?.situacao === 'realizada', hc_r1.body);
  const hc_fut = hc_d1?.visitas?.find((v: any) => v.categoria === 'medico');
  check('registrar de novo → 409; visita futura realizada → 422', (await hc_post(`/visits/${hc_tec?.id}/record`, hc_reg)).body?.erro?.codigo === 'VISITA_JA_REGISTRADA'
        && (await hc_post(`/visits/${hc_fut?.id}/record`, hc_reg)).body?.erro?.codigo === 'VISITA_FUTURA');
  const hc_nr = await hc_post(`/visits/${hc_d1?.visitas?.find((v: any) => v.categoria === 'enfermeiro')?.id}/record`, { resultado: 'nao_realizada', motivo: 'paciente_internado', nota: 'Internado pelo PA' });
  check('não realizada por internação sugere suspender', hc_nr.body?.aviso?.includes('suspenda'), hc_nr.body);
  const hc_av = await hc_post(`/admissions/${hc_id}/visits`, { categoria: 'enfermeiro', data: today(), profissional: 'Enf. Carlos Teste', duracao_min: 45,
    evolucao: 'Visita extra por dispneia relatada pela cuidadora', intercorrencia: 'Dispneia moderada, saturação 89%, orientada oxigenoterapia' });
  check('visita avulsa com intercorrência; avulsa no futuro → 422', hc_av.status === 201 && hc_av.body.visitas.some((v: any) => v.avulsa && v.intercorrencia?.startsWith('Dispneia'))
        && (await hc_post(`/admissions/${hc_id}/visits`, { categoria: 'medico', data: addD(today(), 1), profissional: 'Dra. Paula Teste', duracao_min: 30, evolucao: 'Visita que ainda não aconteceu' })).body?.erro?.codigo === 'VISITA_FUTURA');
  check('plano: tirar o médico com complexidade alta → 422; baixar para média e tirar → ok',
        (await hc_post(`/admissions/${hc_id}/plan`, { plano: [{ categoria: 'medico', visitas_semana: 0 }] })).body?.erro?.codigo === 'PLANO_INSUFICIENTE'
        && (await hc_post(`/admissions/${hc_id}/plan`, { complexidade: 'media', plano: [{ categoria: 'medico', visitas_semana: 0 }, { categoria: 'fisioterapia', visitas_semana: 2 }] })).body?.complexidade === 'media');
  const hc_est = async () => (await call('farmacia', 'GET', '/api/v1/inventory')).body?.itens?.find((i: any) => i.codigo === 'KIT-AVP');
  const hc_e0 = await hc_est();
  const hc_s1 = await hc_post(`/admissions/${hc_id}/supplies`, { item_codigo: 'KIT-AVP', quantidade: 10, nota: 'Troca semanal' }, 'farmacia');
  const hc_e1 = await hc_est();
  check('envio ao domicílio baixa o estoque', hc_s1.status === 200 && Number(hc_e0?.saldo) - Number(hc_e1?.saldo) === 10
        && hc_s1.body.insumos_no_domicilio[0]?.saldo === 10, [hc_e0, hc_e1, hc_s1.body?.insumos_no_domicilio]);
  check('recepção não envia → 403; acima do disponível → 409', (await hc_post(`/admissions/${hc_id}/supplies`, { item_codigo: 'KIT-AVP', quantidade: 1 })).status === 403
        && (await hc_post(`/admissions/${hc_id}/supplies`, { item_codigo: 'KIT-AVP', quantidade: 100000 }, 'farmacia')).body?.erro?.codigo === 'ESTOQUE_INSUFICIENTE');
  const hc_dv = await hc_post(`/admissions/${hc_id}/supplies/return`, { item_codigo: 'KIT-AVP', quantidade: 4 }, 'farmacia');
  check('devolução volta ao estoque; acima do enviado → 422', hc_dv.body?.insumos_no_domicilio?.[0]?.saldo === 6 && Number((await hc_est())?.saldo) === Number(hc_e1?.saldo) + 4
        && (await hc_post(`/admissions/${hc_id}/supplies/return`, { item_codigo: 'KIT-AVP', quantidade: 7 }, 'farmacia')).body?.erro?.codigo === 'DEVOLUCAO_ACIMA_DO_ENVIADO');
  const hc_pn1 = (await call('faturamento', 'GET', '/api/v1/homecare/dashboard')).body;
  check('painel: ativo, semana e intercorrência dos últimos 7 dias', hc_pn1?.ativos === 1 && hc_pn1.por_complexidade.media === 1 && hc_pn1.semana.realizadas >= 2
        && hc_pn1.intercorrencias_7_dias.some((i: any) => i.admissao.id === hc_id && i.nota.startsWith('Dispneia')), hc_pn1);
  const hc_su = await hc_post(`/admissions/${hc_id}/suspend`, { motivo: 'Internado pelo pronto-atendimento com pneumonia' });
  check('suspensão cancela as visitas agendadas a partir de hoje', hc_su.body?.situacao === 'suspenso' && hc_su.body.visitas_canceladas > 0
        && !hc_su.body.visitas.some((v: any) => v.situacao === 'agendada' && v.data >= today()), hc_su.body);
  check('suspensa: avulsa → 409; não entra na agenda gerada; reativar → ativo',
        (await hc_post(`/admissions/${hc_id}/visits`, { categoria: 'enfermeiro', data: today(), profissional: 'Enf. Carlos Teste', duracao_min: 30, evolucao: 'Tentativa durante a internação' })).body?.erro?.codigo === 'ADMISSAO_NAO_ATIVA'
        && (await hc_post('/schedule', { semana: addD(hc_seg, 14) })).body?.visitas_criadas === 0
        && (await hc_post(`/admissions/${hc_id}/resume`, {})).body?.situacao === 'ativo');
  const hc_g3 = await hc_post('/schedule', { semana: addD(hc_seg, 14) });
  check('reativada volta para a agenda com o plano novo (enfermeiro 3, técnico 7, fisio 2)', hc_g3.body?.visitas_criadas === 12, hc_g3.body);
  const hc_al = await hc_post(`/admissions/${hc_id}/discharge`, { motivo: 'melhora', nota: 'Lesão cicatrizada, segue no ambulatório' });
  check('alta cancela as futuras e avisa os insumos a recolher', hc_al.body?.situacao === 'alta' && hc_al.body.alta.motivo === 'melhora' && hc_al.body.visitas_canceladas > 0
        && hc_al.body.aviso?.includes('Kit acesso venoso'), hc_al.body);
  check('depois da alta: envio → 409, devolução ainda aceita; nova admissão do paciente permitida',
        (await hc_post(`/admissions/${hc_id}/supplies`, { item_codigo: 'KIT-AVP', quantidade: 1 }, 'farmacia')).body?.erro?.codigo === 'ADMISSAO_ENCERRADA'
        && (await hc_post(`/admissions/${hc_id}/supplies/return`, { item_codigo: 'KIT-AVP', quantidade: 6 }, 'farmacia')).body?.insumos_no_domicilio?.length === 0
        && (await hc_post('/admissions', { ...hc_base, complexidade: 'baixa', plano: [{ categoria: 'enfermeiro', visitas_semana: 1 }] })).status === 201);
  const hc_pn2 = (await call('recepcao', 'GET', '/api/v1/homecare/dashboard')).body;
  const hc_ls = (await call('recepcao', 'GET', '/api/v1/homecare/admissions?situacao=todos')).body;
  check('painel com a alta do mês; lista com as duas admissões', hc_pn2?.altas_no_mes?.some((x: any) => x.motivo === 'melhora') && hc_pn2.ativos === 1 && hc_ls?.admissoes?.length === 2, [hc_pn2, hc_ls?.admissoes?.length]);

  const hc_p2 = await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(971), nome: 'Iracema Domiciliar Teste' });
  const hc_b = await hc_post('/admissions', { ...hc_base, paciente_id: hc_p2.body?.id, complexidade: 'media', inicio: addD(today(), -14), plano: [{ categoria: 'enfermeiro', visitas_semana: 2 }] });
  await hc_post(`/admissions/${hc_b.body?.id}/visits`, { categoria: 'enfermeiro', data: addD(today(), -10), profissional: 'Enf. Carlos Teste', duracao_min: 40, evolucao: 'Primeira visita de avaliação domiciliar' });
  const hc_bd = (await call('recepcao', 'GET', `/api/v1/homecare/admissions/${hc_b.body?.id}`)).body;
  const hc_pn3 = (await call('recepcao', 'GET', '/api/v1/homecare/dashboard')).body;
  check('aderência: 1 de 4 visitas esperadas em 15 dias → 25% e alerta; admissão de hoje ainda sem percentual', hc_bd?.aderencia?.categorias?.[0]?.esperadas === 4
        && hc_bd.aderencia.categorias[0].pct === 25 && hc_pn3?.aderencia_baixa?.some((x: any) => x.id === hc_b.body?.id && x.aderencia_pct === 25)
        && !hc_pn3.aderencia_baixa.some((x: any) => x.id !== hc_b.body?.id), [hc_bd?.aderencia, hc_pn3?.aderencia_baixa]);

  section('11zt. Hemodiálise: máquinas e dedicação HBV, programa, sessão com UF e desinfecção, falta, sorologia e Kt/V');
  const hd_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'farmacia') => call(role, 'POST', `/api/v1/dialysis${path}`, b);
  const hd_maq = (codigo: string, serie: string, dedicada = 'comum') => hd_post('/machines', { codigo, modelo: 'Fresenius 4008S', serie, dedicada }, 'admin');
  check('farmácia não cadastra máquina → 403', (await hd_post('/machines', { codigo: 'X1', modelo: 'Fresenius 4008S', serie: 'SX1' })).status === 403);
  const hd_m1 = await hd_maq('m01', 'SN-1001'), hd_m2 = await hd_maq('m02', 'SN-1002'), hd_h1 = await hd_maq('h01', 'SN-2001', 'hbv');
  check('máquinas comuns e HBV disponíveis; série repetida → 409', hd_m1.status === 201 && hd_m1.body.codigo === 'M01' && hd_m1.body.estado === 'disponivel'
        && hd_h1.body?.dedicada === 'hbv' && (await hd_maq('m03', 'SN-1001')).body?.erro?.codigo === 'MAQUINA_JA_EXISTE', hd_m1.body);
  const hd_ds = new Date(Date.parse(today() + 'T12:00:00Z')).getUTCDay();
  const hd_esc = [2, 4, 6].includes(hd_ds) ? 'ter_qui_sab' : 'seg_qua_sex', hd_out = hd_esc === 'seg_qua_sex' ? 'ter_qui_sab' : 'seg_qua_sex';
  const hd_pac = async (n: number, nome: string) => (await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(n), nome })).body?.id;
  const hd_base = { nefrologista: 'Dr. Renato Rim', acesso: 'fav', acesso_desde: addD(today(), -400), peso_seco: 70, fluxo_sangue: 350, heparina_ui: 5000,
    escala: hd_esc, turno: 1, hbsag: 'nao_reagente', anti_hcv: 'nao_reagente', anti_hiv: 'nao_reagente', data_sorologia: addD(today(), -80), inicio: addD(today(), -20) };
  const hd_pa1 = await hd_pac(980, 'Geraldo Diálise Teste');
  check('sorologia de 120 dias → 422; 4 sessões na escala de 3 dias → 422',
        (await hd_post('/patients', { ...hd_base, paciente_id: hd_pa1, data_sorologia: addD(today(), -120) }, 'recepcao')).body?.erro?.codigo === 'SOROLOGIA_VENCIDA'
        && (await hd_post('/patients', { ...hd_base, paciente_id: hd_pa1, sessoes_semana: 4 }, 'recepcao')).body?.erro?.codigo === 'SESSOES_ACIMA_DA_ESCALA');
  const hd_p1 = await hd_post('/patients', { ...hd_base, paciente_id: hd_pa1 }, 'recepcao');
  check('programa HD com alerta de sorologia vencendo; segundo programa → 409', hd_p1.status === 201 && /^HD-\d{4}-\d{6}$/.test(hd_p1.body.codigo)
        && hd_p1.body.alertas.some((a: string) => a.startsWith('Sorologia vence')) && (await hd_post('/patients', { ...hd_base, paciente_id: hd_pa1 }, 'recepcao')).body?.erro?.codigo === 'JA_NO_PROGRAMA', hd_p1.body);
  const hd_p2 = await hd_post('/patients', { ...hd_base, paciente_id: await hd_pac(981, 'Lourdes HBV Teste'), hbsag: 'reagente', acesso: 'cateter_temporario', acesso_desde: addD(today(), -100),
    data_sorologia: addD(today(), -10), peso_seco: 55, turno: 2 }, 'recepcao');
  const hd_p3 = await hd_post('/patients', { ...hd_base, paciente_id: await hd_pac(982, 'Osvaldo Extra Teste'), escala: hd_out, peso_seco: 60, data_sorologia: addD(today(), -5) }, 'recepcao');
  check('paciente com cateter há 100 dias recebe alerta de FAV', hd_p2.body?.alertas?.some((a: string) => a.startsWith('Cateter há 100 dias')), hd_p2.body?.alertas);
  const hd_dia = (await call('recepcao', 'GET', '/api/v1/dialysis/day')).body;
  check('escala do dia: pacientes da escala de hoje por turno (P3 fora)', hd_ds === 0 || (hd_dia?.turnos?.[0]?.pacientes?.some((p: any) => p.programa.id === hd_p1.body?.id)
        && hd_dia.turnos[1].pacientes.some((p: any) => p.programa.id === hd_p2.body?.id) && !hd_dia.turnos.some((t: any) => t.pacientes.some((p: any) => p.programa.id === hd_p3.body?.id))), hd_dia?.turnos);
  check('não reagente em máquina HBV → 422; HBsAg reagente em máquina comum → 422',
        (await hd_post('/sessions', { programa_id: hd_p1.body?.id, maquina_id: hd_h1.body?.id, peso_pre: 72, pa_pre: '140x90' })).body?.erro?.codigo === 'MAQUINA_DEDICADA_HBV'
        && (await hd_post('/sessions', { programa_id: hd_p2.body?.id, maquina_id: hd_m1.body?.id, peso_pre: 57, pa_pre: '130x80' })).body?.erro?.codigo === 'MAQUINA_NAO_DEDICADA');
  const hd_s1 = await hd_post('/sessions', { programa_id: hd_p1.body?.id, maquina_id: hd_m1.body?.id, peso_pre: 72, pa_pre: '140x90' });
  check('sessão iniciada com meta de UF de 2.000 mL; segunda do dia → 409; PA mal formatada → 400', hd_s1.status === 201 && hd_s1.body.sessao.meta_uf_ml === 2000
        && hd_s1.body.sessao.situacao === 'em_andamento' && (await hd_post('/sessions', { programa_id: hd_p1.body?.id, maquina_id: hd_m2.body?.id, peso_pre: 72, pa_pre: '140x90' })).body?.erro?.codigo === 'SESSAO_DO_DIA_EXISTE'
        && (await hd_post('/sessions', { programa_id: hd_p3.body?.id, maquina_id: hd_m2.body?.id, peso_pre: 66, pa_pre: '14/9' })).status === 400, hd_s1.body);
  check('máquina em uso → 409', (await hd_post('/sessions', { programa_id: hd_p3.body?.id, maquina_id: hd_m1.body?.id, peso_pre: 66, pa_pre: '150x90' })).body?.erro?.codigo === 'MAQUINA_EM_USO');
  const hd_s3 = await hd_post('/sessions', { programa_id: hd_p3.body?.id, maquina_id: hd_m2.body?.id, peso_pre: 66, pa_pre: '150x90' });
  check('sessão extra com taxa de UF alta gera avisos', hd_s3.status === 201 && hd_s3.body.sessao.meta_uf_ml === 6000 && hd_s3.body.avisos.some((a: string) => a.includes('fora da escala'))
        && hd_s3.body.avisos.some((a: string) => a.includes('25 mL/kg/h')), hd_s3.body);
  check('manutenção com sessão em andamento → 409', (await hd_post(`/machines/${hd_m2.body?.id}/status`, { situacao: 'manutencao', nota: 'Troca da bomba de sangue' }, 'admin')).body?.erro?.codigo === 'MAQUINA_EM_USO');
  check('fim com menos de 60 min sem interrupção → 422', (await hd_post(`/sessions/${hd_s1.body?.sessao?.id}/finish`, { peso_pos: 70, pa_pos: '120x80', duracao_min: 30 })).body?.erro?.codigo === 'DURACAO_CURTA');
  const hd_f1 = await hd_post(`/sessions/${hd_s1.body?.sessao?.id}/finish`, { peso_pos: 69.5, pa_pos: '120x80', duracao_min: 240, intercorrencias: ['caibras'] });
  check('sessão concluída com UF 2.500 mL e taxa 8,9 mL/kg/h, sem avisos', hd_f1.body?.sessao?.situacao === 'concluida' && hd_f1.body.sessao.uf_ml === 2500 && hd_f1.body.sessao.taxa_uf === 8.9
        && hd_f1.body.avisos.length === 0, hd_f1.body);
  const hd_mq = async (id: string) => (await call('farmacia', 'GET', '/api/v1/dialysis/machines')).body?.maquinas?.find((m: any) => m.id === id);
  check('máquina aguarda desinfecção depois da sessão', (await hd_mq(hd_m1.body?.id))?.estado === 'aguardando_desinfeccao');
  const hd_p4 = await hd_post('/patients', { ...hd_base, paciente_id: await hd_pac(983, 'Rita Fila Teste'), data_sorologia: addD(today(), -5) }, 'recepcao');
  check('sessão em máquina sem desinfecção → 409', (await hd_post('/sessions', { programa_id: hd_p4.body?.id, maquina_id: hd_m1.body?.id, peso_pre: 72, pa_pre: '140x90' })).body?.erro?.codigo === 'MAQUINA_SEM_DESINFECCAO');
  const hd_dz = await hd_post(`/sessions/${hd_s1.body?.sessao?.id}/disinfection`, { metodo: 'termica' });
  check('desinfecção libera a máquina; duas vezes → 409', hd_dz.body?.maquina?.estado === 'disponivel' && hd_dz.body.sessao.desinfeccao?.metodo === 'termica'
        && (await hd_post(`/sessions/${hd_s1.body?.sessao?.id}/disinfection`, { metodo: 'quimica' })).body?.erro?.codigo === 'JA_DESINFETADA');
  const hd_s2 = await hd_post('/sessions', { programa_id: hd_p2.body?.id, maquina_id: hd_h1.body?.id, peso_pre: 57, pa_pre: '130x80' });
  const hd_f2 = await hd_post(`/sessions/${hd_s2.body?.sessao?.id}/finish`, { peso_pos: 56.5, pa_pos: '110x70', duracao_min: 50, intercorrencias: ['coagulacao_sistema'], interrupcao: 'Coagulação do sistema extracorpóreo' });
  const hd_f3 = await hd_post(`/sessions/${hd_s3.body?.sessao?.id}/finish`, { peso_pos: 63.5, pa_pos: '140x85', duracao_min: 240, intercorrencias: ['hipotensao'] });
  check('HBsAg reagente na máquina HBV, interrompida com motivo; peso pós acima do seco avisa', hd_f2.body?.sessao?.situacao === 'interrompida'
        && hd_f3.body?.avisos?.some((a: string) => a.includes('acima do peso seco')), [hd_f2.body, hd_f3.body]);
  const hd_l1 = await hd_post('/labs', { sessao_id: hd_s1.body?.sessao?.id, ureia_pre: 150, ureia_pos: 45, hemoglobina: 11.2, albumina: 3.9, fosforo: 4.8, potassio: 5.0 });
  check('exames: URR 70% e Kt/V de Daugirdas 1,42 na meta', hd_l1.status === 201 && hd_l1.body.exame.urr === 70 && hd_l1.body.exame.ktv === 1.42 && hd_l1.body.exame.fora_da_meta.length === 0, hd_l1.body?.exame);
  const hd_l3 = await hd_post('/labs', { sessao_id: hd_s3.body?.sessao?.id, ureia_pre: 120, ureia_pos: 60, fosforo: 6.8 });
  check('Kt/V 0,85 e fósforo alto fora da meta; mês repetido → 409; sessão interrompida → 422', hd_l3.body?.exame?.ktv === 0.85
        && hd_l3.body.exame.fora_da_meta.includes('Kt/V abaixo de 1,2') && hd_l3.body.exame.fora_da_meta.includes('Fósforo acima de 5,5 mg/dL')
        && (await hd_post('/labs', { sessao_id: hd_s1.body?.sessao?.id, ureia_pre: 140, ureia_pos: 40 })).body?.erro?.codigo === 'EXAMES_DO_MES_EXISTEM'
        && (await hd_post('/labs', { sessao_id: hd_s2.body?.sessao?.id, ureia_pre: 140, ureia_pos: 40 })).body?.erro?.codigo === 'SESSAO_NAO_CONCLUIDA', hd_l3.body?.exame);
  const hd_fa1 = await hd_post('/absences', { programa_id: hd_p1.body?.id, data: addD(today(), -2), motivo: 'Sem transporte' });
  const hd_fa2 = await hd_post('/absences', { programa_id: hd_p1.body?.id, data: addD(today(), -4), motivo: 'Mal-estar em casa' });
  check('faltas: a segunda em 30 dias avisa; no dia com sessão → 409; futura → 422', hd_fa1.status === 201 && hd_fa2.body?.faltas_30_dias === 2 && hd_fa2.body.aviso?.includes('2 faltas')
        && (await hd_post('/absences', { programa_id: hd_p1.body?.id, motivo: 'Teste' })).body?.erro?.codigo === 'SESSAO_DO_DIA_EXISTE'
        && (await hd_post('/absences', { programa_id: hd_p1.body?.id, data: addD(today(), 1), motivo: 'Teste' })).body?.erro?.codigo === 'DATA_FUTURA', hd_fa2.body);
  const hd_sr = await hd_post(`/patients/${hd_p1.body?.id}/serology`, { hbsag: 'nao_reagente', anti_hcv: 'reagente', anti_hiv: 'nao_reagente', data_sorologia: today() });
  check('soroconversão anti-HCV avisa a CCIH; sorologia anterior → 422', hd_sr.body?.aviso?.includes('anti-HCV') && hd_sr.body.sorologia.vence === addD(today(), 90)
        && (await hd_post(`/patients/${hd_p1.body?.id}/serology`, { hbsag: 'nao_reagente', anti_hcv: 'reagente', anti_hiv: 'nao_reagente', data_sorologia: addD(today(), -3) })).body?.erro?.codigo === 'SOROLOGIA_ANTERIOR', hd_sr.body?.aviso);
  const hd_pr = await hd_post(`/patients/${hd_p1.body?.id}/prescription`, { peso_seco: 69, duracao_min: 270, motivo: 'Edema persistente e hipertensão pré-diálise' });
  check('prescrição ajustada; mesmos valores → 422; acesso sem data → 400', hd_pr.body?.prescricao?.peso_seco === 69 && hd_pr.body.prescricao.duracao_min === 270
        && (await hd_post(`/patients/${hd_p1.body?.id}/prescription`, { peso_seco: 69, motivo: 'Repetindo o mesmo valor' })).body?.erro?.codigo === 'NADA_A_ALTERAR'
        && (await hd_post(`/patients/${hd_p1.body?.id}/prescription`, { acesso: 'protese', motivo: 'Nova prótese' })).status === 400, hd_pr.body?.prescricao);
  check('máquina em manutenção; encerrar programa (transplante) e de novo → 409',
        (await hd_post(`/machines/${hd_m2.body?.id}/status`, { situacao: 'manutencao', nota: 'Troca da bomba de sangue' }, 'admin')).body?.estado === 'manutencao'
        && (await hd_post(`/patients/${hd_p3.body?.id}/close`, { situacao: 'transplantado', nota: 'Transplante renal de doador falecido' }, 'recepcao')).body?.situacao === 'transplantado'
        && (await hd_post(`/patients/${hd_p3.body?.id}/close`, { situacao: 'alta', nota: 'Tentativa repetida' }, 'recepcao')).body?.erro?.codigo === 'PROGRAMA_ENCERRADO');
  const hd_pn = (await call('faturamento', 'GET', '/api/v1/dialysis/dashboard')).body;
  check('painel: ativos, HBV, cateter, adequação, intercorrências e máquinas', hd_pn?.ativos === 3 && hd_pn.hbsag_reagente === 1 && hd_pn.cateter_mais_90_dias.some((p: any) => p.id === hd_p2.body?.id)
        && hd_pn.adequacao.com_exame === 1 && hd_pn.adequacao.ktv_ok_pct === 100 && hd_pn.maquinas.por_estado.manutencao === 1 && hd_pn.maquinas.por_estado.aguardando_desinfeccao === 1
        && hd_pn.ultimos_30_dias.sessoes === 3 && hd_pn.ultimos_30_dias.faltas === 2 && hd_pn.ultimos_30_dias.intercorrencias.length === 3, hd_pn);

  section('11zu. Transplantes: lista com soro e prioridade, oferta com ABO e prova cruzada, transplante e seguimento');
  const tp_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'recepcao') => call(role, 'POST', `/api/v1/transplants${path}`, b);
  const tp_pac = async (n: number, nome: string) => (await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(n), nome })).body?.id;
  const tp_base = { orgao: 'rim', abo: 'A', pra: 20, inscrito_em: addD(today(), -400), dialise_desde: addD(today(), -900), soro_coletado_em: addD(today(), -30), medico: 'Dr. Paulo Nefro' };
  const tp_pa1 = await tp_pac(990, 'Célia Rim Teste');
  check('rim sem início da diálise → 422; farmácia não inscreve → 403',
        (await tp_post('/candidates', { ...tp_base, paciente_id: tp_pa1, rgct: 'RG-0001', dialise_desde: undefined })).body?.erro?.codigo === 'DIALISE_OBRIGATORIA'
        && (await tp_post('/candidates', { ...tp_base, paciente_id: tp_pa1, rgct: 'RG-0001' }, 'farmacia')).status === 403);
  const tp_c1 = await tp_post('/candidates', { ...tp_base, paciente_id: tp_pa1, rgct: 'RG-0001' });
  const tp_c2 = await tp_post('/candidates', { ...tp_base, paciente_id: await tp_pac(991, 'Davi Rim O Teste'), abo: 'O', rgct: 'RG-0002', soro_coletado_em: addD(today(), -120) });
  const tp_c3 = await tp_post('/candidates', { ...tp_base, paciente_id: await tp_pac(992, 'Elza Rim B Teste'), abo: 'B', pra: 80, rgct: 'RG-0003', prioridade: 'Falência de acesso vascular para diálise' });
  const tp_c4 = await tp_post('/candidates', { ...tp_base, paciente_id: await tp_pac(993, 'Fábio Fígado Teste'), orgao: 'figado', rgct: 'RG-0004', dialise_desde: undefined, soro_coletado_em: undefined });
  const tp_c5 = await tp_post('/candidates', { ...tp_base, paciente_id: await tp_pac(994, 'Glória Rim AB Teste'), abo: 'AB', rgct: 'RG-0005', soro_coletado_em: addD(today(), -10), dialise_desde: addD(today(), -500) });
  check('inscrições com soro e prioridade; repetida → 409; RGCT repetido → 409', tp_c1.status === 201 && /^TX-\d{4}-\d{6}$/.test(tp_c1.body.codigo) && tp_c1.body.soro.valido
        && tp_c2.body?.soro?.valido === false && tp_c3.body?.prioridade?.startsWith('Falência') && tp_c4.body?.soro === null && tp_c1.body.meses_em_dialise === 29
        && (await tp_post('/candidates', { ...tp_base, paciente_id: tp_pa1, rgct: 'RG-0099' })).body?.erro?.codigo === 'JA_INSCRITO'
        && (await tp_post('/candidates', { ...tp_base, paciente_id: await tp_pac(995, 'Hugo Duplicado Teste'), rgct: 'RG-0001' })).body?.erro?.codigo === 'RGCT_EM_USO', [tp_c1.body, tp_c2.body?.soro]);
  check('fígado com 2 órgãos → 400', (await tp_post('/offers', { doador_ref: 'RGCT-D-77', orgao: 'figado', quantidade: 2, doador_abo: 'O', doador_idade: 40 })).status === 400);
  const tp_o1 = await tp_post('/offers', { doador_ref: 'RGCT-D-77', orgao: 'rim', quantidade: 2, doador_abo: 'O', doador_idade: 38, causa_obito: 'AVC hemorrágico', clampeamento: new Date(Date.now() - 2 * 36e5).toISOString() });
  check('oferta OF de 2 rins com compatíveis ordenados (prioridade, ABO idêntico, PRA)', tp_o1.status === 201 && /^OF-\d{4}-\d{6}$/.test(tp_o1.body.codigo)
        && JSON.stringify(tp_o1.body.compativeis.map((c: any) => c.id)) === JSON.stringify([tp_c3.body?.id, tp_c2.body?.id, tp_c1.body?.id, tp_c5.body?.id])
        && tp_o1.body.horas_desde_clampeamento === 2 && (await tp_post('/offers', { doador_ref: 'RGCT-D-77', orgao: 'rim', doador_abo: 'O', doador_idade: 38 })).body?.erro?.codigo === 'OFERTA_JA_REGISTRADA',
        tp_o1.body?.compativeis?.map((c: any) => c.codigo));
  const tp_o2 = await tp_post('/offers', { doador_ref: 'RGCT-D-78', orgao: 'rim', doador_abo: 'A', doador_idade: 55 });
  const tp_av = (o: any, c: any) => tp_post(`/offers/${o.body?.id}/evaluations`, { candidato_id: c.body?.id });
  check('soro vencido → 422; outro órgão → 422; doador A para receptor B → 422', (await tp_av(tp_o1, tp_c2)).body?.erro?.codigo === 'SORO_VENCIDO'
        && (await tp_av(tp_o1, tp_c4)).body?.erro?.codigo === 'OUTRO_ORGAO' && (await tp_av(tp_o2, tp_c3)).body?.erro?.codigo === 'ABO_INCOMPATIVEL');
  await tp_av(tp_o1, tp_c3); const tp_ev1 = await tp_av(tp_o1, tp_c1);
  const tp_eid = (o: any, c: any) => o.body?.avaliacoes?.find((e: any) => e.candidato.id === c.body?.id)?.id;
  const tp_e3 = tp_eid(tp_ev1, tp_c3), tp_e1 = tp_eid(tp_ev1, tp_c1);
  check('avaliação com prova cruzada pendente; aceite antes da prova → 422; recepção não decide → 403', tp_ev1.body?.avaliacoes?.every((e: any) => e.prova_cruzada === 'pendente')
        && (await tp_post(`/evaluations/${tp_e1}/decision`, { decisao: 'aceito' }, 'admin')).body?.erro?.codigo === 'PROVA_CRUZADA_PENDENTE'
        && (await tp_post(`/evaluations/${tp_e1}/decision`, { decisao: 'aceito' })).status === 403);
  const tp_x3 = await tp_post(`/evaluations/${tp_e3}/crossmatch`, { resultado: 'positivo' }, 'farmacia');
  await tp_post(`/evaluations/${tp_e1}/crossmatch`, { resultado: 'negativo' }, 'farmacia');
  const tp_a1 = await tp_post(`/evaluations/${tp_e1}/decision`, { decisao: 'aceito', nota: 'Equipe de plantão confirmou' }, 'admin');
  check('prova cruzada positiva recusa sozinha; negativa permite o aceite', tp_x3.body?.avaliacoes?.find((e: any) => e.id === tp_e3)?.motivo === 'prova_cruzada_positiva'
        && tp_a1.body?.aceitos === 1, tp_a1.body?.avaliacoes);
  await tp_post(`/candidates/${tp_c2.body?.id}/data`, { soro_coletado_em: today() }, 'farmacia');
  const tp_ev2 = await tp_av(tp_o1, tp_c2); const tp_e2 = tp_eid(tp_ev2, tp_c2);
  await tp_post(`/evaluations/${tp_e2}/crossmatch`, { resultado: 'negativo' }, 'farmacia');
  const tp_a2 = await tp_post(`/evaluations/${tp_e2}/decision`, { decisao: 'aceito' }, 'admin');
  const tp_ev5 = await tp_av(tp_o1, tp_c5); const tp_e5 = tp_eid(tp_ev5, tp_c5);
  await tp_post(`/evaluations/${tp_e5}/crossmatch`, { resultado: 'negativo' }, 'farmacia');
  check('soro atualizado permite avaliar; terceiro aceite em oferta de 2 → 409', tp_a2.body?.aceitos === 2
        && (await tp_post(`/evaluations/${tp_e5}/decision`, { decisao: 'aceito' }, 'admin')).body?.erro?.codigo === 'OFERTA_COMPLETA');
  check('em oferta aberta não vai para semiativo → 409; encerrar com avaliação pendente → 409',
        (await tp_post(`/candidates/${tp_c1.body?.id}/status`, { situacao: 'semiativo', motivo: 'Infecção urinária em tratamento' })).body?.erro?.codigo === 'EM_OFERTA'
        && (await tp_post(`/offers/${tp_o1.body?.id}/close`, { nota: 'Tentativa de encerrar' })).body?.erro?.codigo === 'AVALIACOES_PENDENTES');
  await tp_post(`/evaluations/${tp_e5}/decision`, { decisao: 'recusado', motivo: 'logistica', nota: 'Oferta já completa' }, 'admin');
  check('transplante antes da oferta → 422; avaliação e doador vivo juntos → 400',
        (await tp_post('/procedures', { candidato_id: tp_c1.body?.id, avaliacao_id: tp_e1, data: addD(today(), -3), cirurgiao: 'Dr. Marcos Uro' })).body?.erro?.codigo === 'ANTES_DA_OFERTA'
        && (await tp_post('/procedures', { candidato_id: tp_c1.body?.id, avaliacao_id: tp_e1, doador_vivo: 'Irmã', data: today(), cirurgiao: 'Dr. Marcos Uro' })).status === 400);
  const tp_t1 = await tp_post('/procedures', { candidato_id: tp_c1.body?.id, avaliacao_id: tp_e1, data: addD(today(), -1), isquemia_fria_horas: 30, cirurgiao: 'Dr. Marcos Uro' });
  check('transplante com aviso de isquemia; inscrição transplantada; repetido → 409', tp_t1.status === 201 && tp_t1.body.avisos.some((a: string) => a.includes('acima do limite de 24 h'))
        && tp_t1.body.doador.tipo === 'falecido' && tp_t1.body.proximo_seguimento === addD(today(), 6)
        && (await call('recepcao', 'GET', `/api/v1/transplants/candidates/${tp_c1.body?.id}`)).body?.situacao === 'transplantado'
        && (await tp_post('/procedures', { candidato_id: tp_c1.body?.id, avaliacao_id: tp_e1, data: today(), cirurgiao: 'Dr. Marcos Uro' })).body?.erro?.codigo === 'JA_TRANSPLANTADO', tp_t1.body);
  const tp_t2 = await tp_post('/procedures', { candidato_id: tp_c2.body?.id, avaliacao_id: tp_e2, data: today(), isquemia_fria_horas: 14, cirurgiao: 'Dr. Marcos Uro' });
  check('a oferta encerra quando os 2 aceitos foram transplantados', (await call('recepcao', 'GET', `/api/v1/transplants/offers/${tp_o1.body?.id}`)).body?.situacao === 'encerrada' && tp_t2.status === 201);
  const tp_t4 = await tp_post('/procedures', { candidato_id: tp_c4.body?.id, doador_vivo: 'Irmão', data: today(), isquemia_fria_horas: 1.5, cirurgiao: 'Dra. Lia Hepato' });
  check('transplante intervivos de fígado', tp_t4.body?.doador?.tipo === 'vivo' && tp_t4.body.doador.parentesco === 'Irmão' && tp_t4.body.avisos.length === 0, tp_t4.body);
  const tp_sg = (t: any, b: Record<string, unknown>) => tp_post(`/procedures/${t.body?.id}/followups`, { profissional: 'Dr. Paulo Nefro', notas: 'Consulta de seguimento ambulatorial', ...b }, 'farmacia');
  const tp_s1 = await tp_sg(tp_t1, { data: today(), creatinina: 6.2, tacrolimo: 8.5, dialise: true });
  check('diálise na 1ª semana marca função tardia; seguimento antes do transplante ou futuro → 422', tp_s1.body?.funcao_tardia === true && tp_s1.body.avisos.some((a: string) => a.includes('função tardia'))
        && tp_s1.body.proximo_seguimento === addD(today(), 7) && (await tp_sg(tp_t1, { data: addD(today(), -2) })).body?.erro?.codigo === 'ANTES_DO_TRANSPLANTE'
        && (await tp_sg(tp_t1, { data: addD(today(), 1) })).body?.erro?.codigo === 'DATA_FUTURA', tp_s1.body);
  const tp_s2 = await tp_sg(tp_t2, { data: today(), creatinina: 9.1, rejeicao: 'confirmada', enxerto: 'perda' });
  check('perda do enxerto encerra o seguimento e orienta voltar à diálise', tp_s2.body?.enxerto === 'perda' && tp_s2.body.avisos.some((a: string) => a.includes('retorno à diálise'))
        && tp_s2.body.proximo_seguimento === null && (await tp_sg(tp_t2, { data: today() })).body?.erro?.codigo === 'ENXERTO_ENCERRADO', tp_s2.body);
  check('semiativo exige motivo; semiativo → ativo → removido; removido não muda → 409',
        (await tp_post(`/candidates/${tp_c3.body?.id}/status`, { situacao: 'semiativo' })).status === 400
        && (await tp_post(`/candidates/${tp_c3.body?.id}/status`, { situacao: 'semiativo', motivo: 'Cirurgia cardíaca programada' })).body?.situacao === 'semiativo'
        && (await tp_post(`/candidates/${tp_c3.body?.id}/status`, { situacao: 'ativo' })).body?.situacao === 'ativo'
        && (await tp_post(`/candidates/${tp_c3.body?.id}/status`, { situacao: 'removido', motivo: 'Mudou para outro estado' })).body?.situacao === 'removido'
        && (await tp_post(`/candidates/${tp_c3.body?.id}/status`, { situacao: 'ativo' })).body?.erro?.codigo === 'INSCRICAO_ENCERRADA');
  const tp_pn = (await call('faturamento', 'GET', '/api/v1/transplants/dashboard')).body;
  check('painel: lista, ofertas e recusas, transplantes, função tardia e perdas', tp_pn?.lista?.ativos === 1 && tp_pn.lista.por_orgao.rim.ativos === 1
        && tp_pn.ofertas_90_dias.ofertas === 2 && tp_pn.ofertas_90_dias.recusas_por_motivo.length === 2 && tp_pn.ofertas_abertas.length === 1
        && tp_pn.transplantes_12_meses.total === 3 && tp_pn.transplantes_12_meses.funcao_tardia_pct === 33.3
        && tp_pn.transplantes_12_meses.por_orgao.find((x: any) => x.orgao === 'rim')?.perdas_1_ano === 1 && tp_pn.seguimento.em_acompanhamento === 2, tp_pn);

  section('11zv. Conforto e Dietas: cardápio, mapa de dietas, jejum, acompanhante, aceitação e pedidos de conforto');
  const cf_t = '10000000-0000-4000-8000-000000000001', CF_NUTRI = '30000000-0000-4000-8000-000000000008';
  const cf_pac = async (n: number, nome: string, nasc = '1970-01-01') => (await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(n), nome, data_nascimento: nasc })).body?.id;
  const cf_A = await cf_pac(1030, 'Alice Dieta Teste'), cf_B = await cf_pac(1031, 'Bruno Enteral Teste'), cf_C = await cf_pac(1032, 'Clara Sem Dieta Teste'),
        cf_D = await cf_pac(1033, 'Dario Idoso Teste', '1950-03-03');
  const cf_cl = await pool.connect();
  await cf_cl.query('BEGIN'); await cf_cl.query(`SELECT set_config('app.tenant_id', $1, true)`, [cf_t]);
  const cf_res: Record<string, string> = {}, cf_pr: Record<string, string> = {};
  for (const [k, pid, n] of [['A', cf_A, 1], ['B', cf_B, 2], ['C', cf_C, 3], ['D', cf_D, 4]] as const) {
    const { rows: [bd] } = await cf_cl.query(`INSERT INTO beds (tenant_id, code, kind, unit) VALUES ($1, $2, 'apartamento', 'Clínica Médica') RETURNING id`, [cf_t, `CF-0${n}`]);
    const { rows: [ap] } = await cf_cl.query(
      `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, specialty_id, professional_id, room_id, start_at, end_at, source, created_by)
       VALUES ($1, $2, 'consulta', 'retorno', 'realizado', $3, '70000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001',
               '30000000-0000-4000-8000-000000000008', '40000000-0000-4000-8000-000000000003', now() - interval '40 days' - $4 * interval '1 hour',
               now() - interval '40 days' - $4 * interval '1 hour' + interval '30 minutes', 'recepcao', 'e2e') RETURNING id`, [cf_t, `CF-E2E-00000${n}`, pid, n]);
    const { rows: [br] } = await cf_cl.query(
      `INSERT INTO bed_reservations (tenant_id, bed_id, appointment_id, period, status) VALUES ($1, $2, $3, tstzrange(now() - interval '1 day', now() + interval '5 days'), 'ocupado') RETURNING id`,
      [cf_t, bd.id, ap.id]);
    cf_res[k] = br.id;
    cf_pr[k] = (await cf_cl.query(`SELECT medical_record FROM patients WHERE id = $1`, [pid])).rows[0].medical_record;
  }
  await cf_cl.query(`INSERT INTO patient_allergies (tenant_id, patient_id, substance, category, reaction, severity, recorded_by) VALUES ($1, $2, 'Amendoim', 'alimento', 'Urticária', 'moderada', 'e2e'),
                     ($1, $2, 'Dipirona', 'medicamento', 'Rash', 'leve', 'e2e')`, [cf_t, cf_A]);
  await cf_cl.query('COMMIT'); cf_cl.release();
  const cf_aval = (pr: string) => call('recepcao', 'POST', '/api/v1/nutrition/assessments', { prontuario: pr, nutricionista_id: CF_NUTRI, peso: 70, altura: 170, ingestao_pct: 80,
    gravidade: 1, meta_kcal: 1800, meta_proteina_g: 80, conduta: 'Manter dieta conforme aceitação' });
  const cf_dieta = (pr: string, b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/nutrition/diets', { prontuario: pr, prescritor_id: CF_NUTRI, kcal_dia: 1800, proteina_g_dia: 80, ...b });
  for (const k of ['A', 'B', 'D']) await cf_aval(cf_pr[k]);
  const cf_dA = await cf_dieta(cf_pr.A, { via: 'oral', consistencia: 'branda', restricoes: ['sem_lactose'], suplemento: { nome: 'Suplemento hipercalórico', ml: 200, vezes_dia: 2 } });
  const cf_dB = await cf_dieta(cf_pr.B, { via: 'enteral', enteral: { formula: 'Fórmula polimérica 1,5', volume_ml_dia: 1200, acesso: 'sonda_nasoenteral' } });
  const cf_dD = await cf_dieta(cf_pr.D, { via: 'oral', consistencia: 'geral' });
  const cf_vis = (pr: string, nome: string, doc: string) => call('recepcao', 'POST', '/api/v1/visits', { prontuario: pr, tipo: 'acompanhante', nome, doc_tipo: 'cpf', doc_numero: doc, parentesco: 'filho(a)' });
  const cf_vA = await cf_vis(cf_pr.A, 'Acompanhante da Alice', cpf(1034)), cf_vD = await cf_vis(cf_pr.D, 'Acompanhante do Dario', cpf(1035));
  check('base: 4 internados, dietas oral/enteral/oral, acompanhantes de Alice e Dario na portaria',
        !!cf_res.D && cf_dA.status === 201 && cf_dB.status === 201 && cf_dD.status === 201 && cf_vA.status === 201 && cf_vD.status === 201, [cf_dA.body, cf_vA.body, cf_vD.body]);

  const cf_h = today(), cf_am = addD(today(), 1);
  const cf_menu = (b: Record<string, unknown>) => call('farmacia', 'PUT', '/api/v1/comfort/menus', b);
  check('cardápio de ontem → 422; a 31 dias → 422', (await cf_menu({ data: addD(cf_h, -1), refeicao: 'almoco', consistencia: 'geral', preparacoes: 'Arroz, feijão' })).body?.erro?.codigo === 'DATA_PASSADA'
        && (await cf_menu({ data: addD(cf_h, 31), refeicao: 'almoco', consistencia: 'geral', preparacoes: 'Arroz, feijão' })).body?.erro?.codigo === 'DATA_DISTANTE');
  const cf_m1 = await cf_menu({ data: cf_h, refeicao: 'almoco', consistencia: 'geral', preparacoes: 'Arroz, feijão, frango grelhado, salada', kcal: 650 });
  await cf_menu({ data: cf_h, refeicao: 'almoco', consistencia: 'branda', preparacoes: 'Arroz papa, frango desfiado, purê de abóbora' });
  const cf_m2 = await cf_menu({ data: cf_h, refeicao: 'almoco', consistencia: 'geral', preparacoes: 'Arroz, feijão, peixe assado, salada', kcal: 620 });
  check('cardápio publicado e alterado (mesma refeição e consistência)', cf_m1.status === 200 && !cf_m1.body.alterado && cf_m2.body?.alterado === true && cf_m2.body.id === cf_m1.body.id, cf_m2.body);
  const cf_ls = (await call('recepcao', 'GET', `/api/v1/comfort/menus?de=${cf_h}`)).body;
  check('cardápio da semana: almoço de hoje em geral e branda', cf_ls?.itens?.filter((m: any) => m.data === cf_h && m.refeicao === 'almoco').length === 2, cf_ls);

  const cf_map = (data: string, refeicao: string) => call('farmacia', 'POST', '/api/v1/comfort/map', { data, refeicao });
  check('mapa para depois de amanhã → 422', (await cf_map(addD(cf_h, 2), 'almoco')).body?.erro?.codigo === 'FORA_DA_JANELA');
  const cf_g1 = (await cf_map(cf_h, 'almoco')).body;
  const cf_tr = (m: any, pid: string, tipo = 'paciente') => m?.bandejas?.find((x: any) => x.paciente.id === pid && x.tipo === tipo);
  const cf_tA = cf_tr(cf_g1, cf_A), cf_tD = cf_tr(cf_g1, cf_D), cf_tDa = cf_tr(cf_g1, cf_D, 'acompanhante');
  check('mapa do almoço: Alice branda sem lactose, alergia a amendoim (só alimentar) e suplemento', cf_tA?.consistencia === 'branda' && cf_tA.restricoes.join() === 'sem_lactose'
        && cf_tA.alergias.join() === 'Amendoim' && /Suplemento hipercalórico 200 mL 2x\/dia/.test(cf_tA.suplemento) && cf_tA.leito === 'CF-01', cf_tA);
  check('Bruno enteral fora das bandejas; Clara sem prescrição como pendência', !cf_tr(cf_g1, cf_B) && cf_g1.enterais.some((x: any) => x.id === cf_B && x.volume_ml_dia === 1200)
        && !cf_tr(cf_g1, cf_C) && cf_g1.sem_prescricao.some((x: any) => x.id === cf_C), { enterais: cf_g1?.enterais, sem: cf_g1?.sem_prescricao });
  check('acompanhante: Dario (75 anos) tem bandeja; Alice (56) sem direito', cf_tD?.consistencia === 'geral' && cf_tDa?.situacao === 'prevista' && !cf_tr(cf_g1, cf_A, 'acompanhante')
        && cf_g1.acompanhante_sem_direito.some((x: any) => x.id === cf_A), cf_g1?.acompanhante_sem_direito);
  check('cardápio publicado para as consistências em uso: sem aviso de geral/branda', !cf_g1.avisos.some((a: string) => /\((geral|branda)\)/.test(a)), cf_g1?.avisos);
  const cf_g2 = (await cf_map(cf_h, 'almoco')).body;
  check('regerar o mapa não duplica bandejas', cf_g2?.criadas === 0 && cf_g2.atualizadas >= 3, cf_g2);
  const cf_gl = (await cf_map(cf_h, 'lanche')).body;
  check('lanche: sem bandeja de acompanhante; aviso de cardápio não publicado', !cf_tr(cf_gl, cf_D, 'acompanhante') && !!cf_tr(cf_gl, cf_D)
        && cf_gl.avisos.some((a: string) => /lanche \(geral\) não publicado/.test(a)), cf_gl?.avisos);

  const cf_aut = (b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'admin') => call(role, 'POST', '/api/v1/comfort/companion-auth', b);
  check('autorizar refeição de acompanhante: farmácia → 403; Dario já tem direito legal → 422',
        (await cf_aut({ paciente_id: cf_A, motivo: 'Paciente com limitação de mobilidade' }, 'farmacia')).status === 403
        && (await cf_aut({ paciente_id: cf_D, motivo: 'Paciente idoso com acompanhante' })).body?.erro?.codigo === 'DIREITO_LEGAL');
  const cf_au = await cf_aut({ paciente_id: cf_A, motivo: 'Paciente com limitação de mobilidade' });
  check('Alice autorizada (admin); de novo → 409', cf_au.status === 201 && (await cf_aut({ paciente_id: cf_A, motivo: 'Outra vez o mesmo motivo' })).body?.erro?.codigo === 'JA_AUTORIZADO', cf_au.body);
  const cf_g3 = (await cf_map(cf_h, 'almoco')).body;
  check('regerado: bandeja da acompanhante da Alice', cf_g3?.criadas === 1 && cf_tr(cf_g3, cf_A, 'acompanhante')?.situacao === 'prevista', cf_g3?.criadas);

  // jejum do Dario: o almoço de amanhã fica suspenso, o acompanhante mantém a bandeja
  const cf_gAm = (await cf_map(cf_am, 'almoco')).body;
  check('almoço de amanhã: Dario previsto', cf_tr(cf_gAm, cf_D)?.situacao === 'prevista', cf_tr(cf_gAm, cf_D));
  const cf_jj = (b: Record<string, unknown>) => call('farmacia', 'POST', '/api/v1/comfort/fasts', { paciente_id: cf_D, motivo: 'exame', ...b });
  const cf_ag = Date.now();
  check('jejum começando há 7 h → 422; paciente não internado → 422', (await cf_jj({ inicio: new Date(cf_ag - 7 * 36e5).toISOString() })).body?.erro?.codigo === 'INICIO_ANTIGO'
        && (await call('farmacia', 'POST', '/api/v1/comfort/fasts', { paciente_id: hd_pa1, motivo: 'exame', inicio: new Date(cf_ag).toISOString() })).body?.erro?.codigo === 'SEM_INTERNACAO');
  const cf_j1 = await cf_jj({ inicio: new Date(cf_ag - 60000).toISOString(), observacao: 'Colonoscopia amanhã à tarde' });
  check('jejum sem término: suspende as refeições futuras e avisa para liberar', cf_j1.status === 201 && cf_j1.body.ativo && cf_j1.body.bandejas_suspensas >= 1
        && cf_j1.body.avisos.some((a: string) => /sem horário de término/.test(a)), cf_j1.body);
  const cf_mAm = (await call('recepcao', 'GET', `/api/v1/comfort/map?data=${cf_am}&refeicao=almoco`)).body;
  check('mapa de amanhã: Dario suspenso por jejum; acompanhante mantido', cf_tr(cf_mAm, cf_D)?.situacao === 'suspensa' && cf_tr(cf_mAm, cf_D).motivo === 'jejum'
        && cf_tr(cf_mAm, cf_D, 'acompanhante')?.situacao === 'prevista' && cf_mAm.resumo.suspensas >= 1, cf_tr(cf_mAm, cf_D));
  check('segundo jejum sobreposto → 409', (await cf_jj({ inicio: new Date(cf_ag + 36e5).toISOString(), fim: new Date(cf_ag + 3 * 36e5).toISOString() })).body?.erro?.codigo === 'JEJUM_SOBREPOSTO');
  const cf_eD = (await call('farmacia', 'POST', `/api/v1/comfort/trays/${cf_tD?.id}/deliver`)).body;
  check('bandeja do Dario hoje durante o jejum: não entrega', ['EM_JEJUM', 'BANDEJA_NAO_PREVISTA'].includes(cf_eD?.erro?.codigo), cf_eD);
  const cf_lj = await call('farmacia', 'POST', `/api/v1/comfort/fasts/${cf_j1.body?.id}/lift`);
  check('jejum liberado: o almoço de amanhã volta a previsto; liberar de novo → 409', cf_lj.body?.bandejas_liberadas >= 1 && !!cf_lj.body.liberado_em
        && cf_tr((await call('recepcao', 'GET', `/api/v1/comfort/map?data=${cf_am}&refeicao=almoco`)).body, cf_D)?.situacao === 'prevista'
        && (await call('farmacia', 'POST', `/api/v1/comfort/fasts/${cf_j1.body?.id}/lift`)).body?.erro?.codigo === 'JEJUM_ENCERRADO', cf_lj.body);
  const cf_j2 = await cf_jj({ inicio: new Date(cf_ag + 36e5).toISOString(), fim: new Date(cf_ag + 15 * 36e5).toISOString(), motivo: 'cirurgia' });
  check('jejum de 14 h previsto: aviso de jejum prolongado', cf_j2.status === 201 && !cf_j2.body.ativo && cf_j2.body.avisos.some((a: string) => /acima de 12 h/.test(a)), cf_j2.body);
  await call('farmacia', 'POST', `/api/v1/comfort/fasts/${cf_j2.body?.id}/lift`);

  // entrega e aceitação
  const cf_ent = (id: string) => call('farmacia', 'POST', `/api/v1/comfort/trays/${id}/deliver`);
  const cf_e1 = await cf_ent(cf_tA?.id);
  check('bandeja da Alice entregue; de novo → 409; bandeja de amanhã → 422', cf_e1.body?.situacao === 'entregue' && !!cf_e1.body.entregue_em
        && (await cf_ent(cf_tA?.id)).body?.erro?.codigo === 'BANDEJA_NAO_PREVISTA' && (await cf_ent(cf_tr(cf_gAm, cf_D)?.id)).body?.erro?.codigo === 'FORA_DO_DIA', cf_e1.body);
  const cf_ac = (id: string, b: Record<string, unknown>) => call('farmacia', 'POST', `/api/v1/comfort/trays/${id}/acceptance`, b);
  const cf_tAa = cf_tr(cf_g3, cf_A, 'acompanhante');
  await cf_ent(cf_tAa?.id);
  check('aceitação: bandeja de acompanhante → 422; não entregue → 422; recusa sem motivo → 400',
        (await cf_ac(cf_tAa?.id, { aceitacao: 'total' })).body?.erro?.codigo === 'BANDEJA_ACOMPANHANTE'
        && (await cf_ac(cf_tr(cf_gl, cf_A)?.id, { aceitacao: 'total' })).body?.erro?.codigo === 'BANDEJA_NAO_ENTREGUE'
        && (await cf_ac(cf_tA?.id, { aceitacao: 'recusou' })).status === 400);
  const cf_a1 = await cf_ac(cf_tA?.id, { aceitacao: 'recusou', observacao: 'Náusea, não quis comer' });
  check('primeira recusa: sem aviso; registrar de novo → 409', cf_a1.body?.aceitacao === 'recusou' && cf_a1.body.avisos.length === 0
        && (await cf_ac(cf_tA?.id, { aceitacao: 'total' })).body?.erro?.codigo === 'ACEITACAO_REGISTRADA', cf_a1.body);
  await cf_ent(cf_tr(cf_gl, cf_A)?.id);
  const cf_a2 = await cf_ac(cf_tr(cf_gl, cf_A)?.id, { aceitacao: 'recusou', observacao: 'Sem apetite' });
  check('segunda recusa em 2 refeições: avisa a Nutrição', cf_a2.body?.avisos?.some((a: string) => /2 recusas nas últimas 2 refeições/.test(a)), cf_a2.body);

  // prescrição alterada depois do mapa
  const cf_gc = (await cf_map(cf_h, 'ceia')).body;
  await cf_dieta(cf_pr.A, { via: 'oral', consistencia: 'pastosa', restricoes: ['sem_lactose', 'hiperproteica'] });
  check('dieta trocada depois do mapa: entrega → 409', (await cf_ent(cf_tr(cf_gc, cf_A)?.id)).body?.erro?.codigo === 'PRESCRICAO_ALTERADA');
  const cf_gc2 = (await cf_map(cf_h, 'ceia')).body;
  check('mapa regerado: ceia da Alice pastosa e hiperproteica; entrega liberada', cf_tr(cf_gc2, cf_A)?.consistencia === 'pastosa'
        && cf_tr(cf_gc2, cf_A).restricoes.includes('hiperproteica') && (await cf_ent(cf_tr(cf_gc2, cf_A)?.id)).body?.situacao === 'entregue', cf_tr(cf_gc2, cf_A));

  // pedidos de conforto
  const cf_ped = (b: Record<string, unknown>) => call('recepcao', 'POST', '/api/v1/comfort/requests', b);
  const cf_p1 = await cf_ped({ paciente_id: cf_A, item: 'cobertor' });
  check('pedido de cobertor; outro igual aberto → 409; "outro" sem descrição → 400', cf_p1.status === 201 && cf_p1.body.leito === 'CF-01' && cf_p1.body.situacao === 'aberto'
        && (await cf_ped({ paciente_id: cf_A, item: 'cobertor' })).body?.erro?.codigo === 'PEDIDO_ABERTO' && (await cf_ped({ paciente_id: cf_A, item: 'outro' })).status === 400, cf_p1.body);
  const cf_p2 = await cf_ped({ paciente_id: cf_C, item: 'kit_higiene' });
  const cf_c2 = await pool.connect();
  await cf_c2.query('BEGIN'); await cf_c2.query(`SELECT set_config('app.tenant_id', $1, true)`, [cf_t]);
  await cf_c2.query(`UPDATE comfort_requests SET requested_at = now() - interval '45 minutes' WHERE id = $1`, [cf_p2.body?.id]);
  await cf_c2.query('COMMIT'); cf_c2.release();
  const cf_pl = (await call('recepcao', 'GET', '/api/v1/comfort/requests')).body;
  check('lista de abertos: kit de higiene há 45 min atrasado', cf_pl?.pedidos?.find((p: any) => p.id === cf_p2.body?.id)?.atrasado === true
        && cf_pl.pedidos.find((p: any) => p.id === cf_p1.body?.id)?.atrasado === false, cf_pl?.pedidos?.length);
  const cf_fp = (id: string, b: Record<string, unknown>) => call('recepcao', 'POST', `/api/v1/comfort/requests/${id}/close`, b);
  check('cancelar sem motivo → 400; atendido; fechar de novo → 409', (await cf_fp(cf_p1.body?.id, { situacao: 'cancelado' })).status === 400
        && (await cf_fp(cf_p1.body?.id, { situacao: 'atendido' })).body?.situacao === 'atendido'
        && (await cf_fp(cf_p1.body?.id, { situacao: 'atendido' })).body?.erro?.codigo === 'PEDIDO_FECHADO');

  // ficha do paciente e painel
  const cf_fa = (await call('recepcao', 'GET', `/api/v1/comfort/patients/${cf_A}`)).body;
  check('ficha da Alice: dieta pastosa, alergia alimentar, acompanhante autorizada, bandejas e pedidos', cf_fa?.dieta?.consistencia === 'pastosa' && cf_fa.alergias_alimentares.join() === 'Amendoim'
        && cf_fa.acompanhante.direito === 'autorizado' && cf_fa.acompanhante.presente === 'Acompanhante da Alice' && cf_fa.bandejas.length >= 4 && cf_fa.pedidos.length === 1, cf_fa?.acompanhante);
  const cf_pn = (await call('recepcao', 'GET', '/api/v1/comfort/dashboard')).body;
  check('painel: internados (Clara sem prescrição), refeições do dia, aceitação, baixa aceitação da Alice e pedido atrasado',
        cf_pn?.internados?.total >= 4 && cf_pn.internados.sem_prescricao.some((x: any) => x.id === cf_C) && cf_pn.internados.enteral >= 1
        && cf_pn.refeicoes.find((r: any) => r.refeicao === 'almoco')?.gerado && cf_pn.refeicoes.find((r: any) => r.refeicao === 'almoco').entregues >= 2
        && cf_pn.aceitacao_7d.registradas >= 2 && cf_pn.aceitacao_7d.recusa_pct > 0 && cf_pn.baixa_aceitacao.some((x: any) => x.id === cf_A)
        && cf_pn.conforto.atrasados >= 1 && cf_pn.cardapio_faltando.some((f: any) => f.data === cf_am && f.refeicao === 'desjejum'), cf_pn?.aceitacao_7d);

  // alta: as bandejas não entregues do Dario são canceladas
  check('alta do Dario (leito liberado)', (await call('recepcao', 'PATCH', `/api/v1/bed-reservations/${cf_res.D}`, { status: 'liberado' })).body?.status === 'liberado');
  const cf_gA2 = (await cf_map(cf_am, 'almoco')).body;
  check('mapa regerado após a alta: bandejas do Dario e do acompanhante canceladas', cf_tr(cf_gA2, cf_D)?.situacao === 'cancelada' && cf_tr(cf_gA2, cf_D).motivo === 'alta'
        && cf_tr(cf_gA2, cf_D, 'acompanhante')?.situacao === 'cancelada' && cf_gA2.canceladas >= 2, cf_gA2?.canceladas);
  check('após a alta: pedido de conforto e ficha → 422', (await cf_ped({ paciente_id: cf_D, item: 'toalha' })).body?.erro?.codigo === 'SEM_INTERNACAO'
        && (await call('recepcao', 'GET', `/api/v1/comfort/patients/${cf_D}`)).body?.erro?.codigo === 'SEM_INTERNACAO');
  const cf_rv = await call('admin', 'POST', `/api/v1/comfort/companion-auth/${cf_au.body?.id}/revoke`);
  check('autorização revogada; de novo → 409', cf_rv.body?.revogada === true
        && (await call('admin', 'POST', `/api/v1/comfort/companion-auth/${cf_au.body?.id}/revoke`)).body?.erro?.codigo === 'JA_REVOGADA');

  section('11zw. SUS AIH: laudo com CNS e caráter, autorização do gestor, internação, alta, lote por competência e retorno do SIH');
  const ai_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'faturamento') => call(role, 'POST', `/api/v1/aih${path}`, b);
  const ai_pac = async (n: number, nome: string) => (await call('recepcao', 'POST', '/api/v1/patients', { ...newPatient(n), nome })).body?.id;
  const ai_E = await ai_pac(1040, 'Elisa Eletiva AIH'), ai_U = await ai_pac(1041, 'Ulisses Urgência AIH'), ai_L = await ai_pac(1042, 'Lauro Longa AIH'),
        ai_N = await ai_pac(1043, 'Nair Negada AIH'), ai_O = await ai_pac(1044, 'Otto Antiga AIH');
  const ai_comp = today().slice(0, 7);
  const ai_cs = (c: string, n: number) => { const [a, m] = c.split('-').map(Number); const t = a * 12 + (m - 1) + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
  const ai_base = { carater: 'eletivo', procedimento_sigtap: '04.07.03.002-6', procedimento_nome: 'Colecistectomia', cid_principal: 'k802',
    justificativa: 'Colelitíase sintomática com cólicas biliares de repetição, indicação cirúrgica', medico_id: '30000000-0000-4000-8000-000000000001', media_permanencia: 3 };
  const ai_laudo = (b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'recepcao') => ai_post('', b, role);
  check('laudo: sem CNS → 422; SIGTAP do grupo 02 → 400; enfermeira como médica → 422; faturamento não emite → 403',
        (await ai_laudo({ ...ai_base, paciente: { id: ai_E } })).body?.erro?.codigo === 'CNS_OBRIGATORIO'
        && (await ai_laudo({ ...ai_base, paciente: { id: ai_E }, cns_paciente: '700000000000005', procedimento_sigtap: '0201010011' })).status === 400
        && (await ai_laudo({ ...ai_base, paciente: { id: ai_E }, cns_paciente: '700000000000005', medico_id: '30000000-0000-4000-8000-000000000006' })).body?.erro?.codigo === 'MEDICO_INVALIDO'
        && (await ai_laudo({ ...ai_base, paciente: { id: ai_E }, cns_paciente: '700000000000005' }, 'faturamento')).status === 403);
  check('eletivo com data de internação → 400; urgência internada há 4 dias → 422',
        (await ai_laudo({ ...ai_base, paciente: { id: ai_E }, cns_paciente: '700000000000005', data_internacao: today() })).status === 400
        && (await ai_laudo({ ...ai_base, paciente: { id: ai_U }, cns_paciente: '700000001000009', carater: 'urgencia', data_internacao: addD(today(), -4) })).body?.erro?.codigo === 'LAUDO_FORA_DO_PRAZO');
  const ai_e1 = await ai_laudo({ ...ai_base, paciente: { id: ai_E }, cns_paciente: '700000000000005' });
  check('laudo eletivo: LA-AAAA-NNNNNN, CID normalizado K80.2, SIGTAP formatado, CNS gravado no cadastro', ai_e1.status === 201 && /^LA-\d{4}-000001$/.test(ai_e1.body.codigo)
        && ai_e1.body.cid_principal === 'K80.2' && ai_e1.body.procedimento.codigo === '04.07.03.002-6' && ai_e1.body.paciente.cns === '700000000000005' && ai_e1.body.situacao === 'solicitada', ai_e1.body);
  check('segundo laudo com AIH em aberto → 409', (await ai_laudo({ ...ai_base, paciente: { id: ai_E } })).body?.erro?.codigo === 'AIH_EM_ABERTO');
  const ai_aut = (id: string, numero: string, data = today(), role: Parameters<typeof call>[0] = 'faturamento') => ai_post(`/${id}/authorize`, { numero, data }, role);
  check('autorização: recepção → 403; 12 dígitos → 400; data futura → 422', (await ai_aut(ai_e1.body?.id, '3526100000011', today(), 'recepcao')).status === 403
        && (await ai_aut(ai_e1.body?.id, '352610000001')).status === 400 && (await ai_aut(ai_e1.body?.id, '3526100000011', addD(today(), 1))).body?.erro?.codigo === 'DATA_INVALIDA');
  const ai_ea = await ai_aut(ai_e1.body?.id, '3526100000011');
  check('eletiva autorizada (aguarda internação)', ai_ea.body?.situacao === 'autorizada' && ai_ea.body.aih === '3526100000011' && ai_ea.body.autorizada_em === today(), ai_ea.body);
  check('internação antes da autorização → 422; internada hoje', (await ai_post(`/${ai_e1.body?.id}/admit`, { data: addD(today(), -1) }, 'recepcao')).body?.erro?.codigo === 'ANTES_DA_AUTORIZACAO'
        && (await ai_post(`/${ai_e1.body?.id}/admit`, { data: today() }, 'recepcao')).body?.situacao === 'internado');
  const ai_u1 = await ai_laudo({ ...ai_base, paciente: { id: ai_U }, cns_paciente: '700000001000009', carater: 'urgencia', data_internacao: addD(today(), -2),
    procedimento_sigtap: '0303140151', procedimento_nome: 'Tratamento de pneumonias ou influenza', cid_principal: 'J18.9', media_permanencia: 6 });
  check('urgência: número já usado → 409; autorizada vai direto para internado', ai_u1.status === 201
        && (await ai_aut(ai_u1.body?.id, '3526100000011')).body?.erro?.codigo === 'NUMERO_EM_USO'
        && (await ai_aut(ai_u1.body?.id, '3526100000022')).body?.situacao === 'internado', ai_u1.body);
  const ai_alta = (id: string, b: Record<string, unknown>) => ai_post(`/${id}/discharge`, { data: today(), motivo_saida: '12', ...b }, 'recepcao');
  check('alta: antes da internação → 422; futura → 422; procedimento trocado sem autorização → 422; UTI acima das diárias → 422',
        (await ai_alta(ai_u1.body?.id, { data: addD(today(), -3) })).body?.erro?.codigo === 'ALTA_ANTES_DA_INTERNACAO'
        && (await ai_alta(ai_u1.body?.id, { data: addD(today(), 1) })).body?.erro?.codigo === 'DATA_FUTURA'
        && (await ai_alta(ai_u1.body?.id, { procedimento_realizado: '0303140160', procedimento_realizado_nome: 'Outro tratamento' })).body?.erro?.codigo === 'MUDANCA_SEM_AUTORIZACAO'
        && (await ai_alta(ai_u1.body?.id, { uti_dias: 5 })).body?.erro?.codigo === 'UTI_EXCEDE');
  const ai_ua = await ai_alta(ai_u1.body?.id, { uti_dias: 1 });
  check('alta melhorado: 2 diárias, 1 de UTI, competência do mês da alta', ai_ua.body?.situacao === 'alta' && ai_ua.body.permanencia === 2 && ai_ua.body.uti_dias === 1
        && ai_ua.body.competencia === ai_comp && ai_ua.body.motivo_saida_nome === 'Alta melhorado' && ai_ua.body.apresentar_ate === ai_cs(ai_comp, 5), ai_ua.body);
  const ai_ma = await ai_alta(ai_e1.body?.id, { procedimento_realizado: '0407030034', procedimento_realizado_nome: 'Colecistectomia videolaparoscópica',
    autorizacao_mudanca: 'Laudo de mudança autorizado pelo gestor em ' + today() });
  check('mudança de procedimento com autorização: registrada e avisada', ai_ma.body?.realizado?.mudanca === true && ai_ma.body.realizado.codigo === '04.07.03.003-4'
        && ai_ma.body.avisos.some((a: string) => /Mudança de procedimento/.test(a)), ai_ma.body);
  const ai_l1 = await ai_laudo({ ...ai_base, paciente: { id: ai_L }, cns_paciente: '700000002000029', carater: 'urgencia', data_internacao: addD(today(), -3),
    procedimento_sigtap: '0303060212', procedimento_nome: 'Tratamento de insuficiência cardíaca', cid_principal: 'I50.0', media_permanencia: 1 });
  await ai_aut(ai_l1.body?.id, '3526100000033');
  check('3 diárias com média de 1: sem justificativa → 422', (await ai_alta(ai_l1.body?.id, { motivo_saida: '41' })).body?.erro?.codigo === 'PERMANENCIA_SEM_JUSTIFICATIVA');
  const ai_la = await ai_alta(ai_l1.body?.id, { motivo_saida: '41', justificativa_permanencia: 'Instabilidade hemodinâmica com necessidade de drogas vasoativas' });
  check('óbito com longa permanência justificada: avisos de DO e de longa permanência', ai_la.body?.situacao === 'alta' && ai_la.body.longa_permanencia
        && ai_la.body.avisos.some((a: string) => /Declaração de Óbito/.test(a)) && ai_la.body.avisos.some((a: string) => /Longa permanência \(3 dias/.test(a)), ai_la.body);
  const ai_n1 = await ai_laudo({ ...ai_base, paciente: { id: ai_N }, cns_paciente: '700000003000049' });
  check('negativa com motivo; cancelar a negada → 409', (await ai_post(`/${ai_n1.body?.id}/deny`, { motivo: 'Procedimento sem cota no mês' })).body?.situacao === 'negada'
        && (await ai_post(`/${ai_n1.body?.id}/cancel`, { motivo: 'Desistência do paciente' }, 'recepcao')).body?.erro?.codigo === 'TRANSICAO_INVALIDA');
  const ai_n2 = await ai_laudo({ ...ai_base, paciente: { id: ai_N } });
  check('novo laudo após a negativa; cancelado com motivo', ai_n2.status === 201
        && (await ai_post(`/${ai_n2.body?.id}/cancel`, { motivo: 'Paciente transferido para outro hospital' }, 'recepcao')).body?.situacao === 'cancelada');

  // alta antiga, fora do prazo de apresentação
  const ai_o1 = await ai_laudo({ ...ai_base, paciente: { id: ai_O }, cns_paciente: '700000004000069', carater: 'urgencia', data_internacao: today(), media_permanencia: 2 });
  await ai_aut(ai_o1.body?.id, '3526100000044'); await ai_alta(ai_o1.body?.id, {});
  const ai_velha = ai_cs(ai_comp, -7);
  const ai_cl = await pool.connect();
  await ai_cl.query('BEGIN'); await ai_cl.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  await ai_cl.query(`UPDATE aih_requests SET admission_date = $2::date, discharge_date = $2::date + 1, authorized_on = $2::date, competence = $3 WHERE id = $1`, [ai_o1.body?.id, `${ai_velha}-05`, ai_velha]);
  await ai_cl.query('COMMIT'); ai_cl.release();
  const ai_p0 = (await call('faturamento', 'GET', '/api/v1/aih/dashboard')).body;
  check('painel: 3 altas no prazo da competência e 1 fora do prazo', ai_p0?.altas_aguardando_lote?.por_competencia?.[ai_comp] === 3
        && ai_p0.altas_aguardando_lote.fora_do_prazo.some((a: any) => a.id === ai_o1.body?.id) && ai_p0.por_situacao.negada === 1 && ai_p0.por_situacao.cancelada === 1, ai_p0?.altas_aguardando_lote);
  check('lote: recepção → 403; competência futura → 422', (await ai_post('/batches', { competencia: ai_comp }, 'recepcao')).status === 403
        && (await ai_post('/batches', { competencia: ai_cs(ai_comp, 1) })).body?.erro?.codigo === 'COMPETENCIA_FUTURA');
  const ai_lt = await ai_post('/batches', { competencia: ai_comp });
  check('lote da competência: 3 AIHs, a antiga fica fora do prazo', ai_lt.status === 201 && ai_lt.body.aihs === 3 && ai_lt.body.fora_do_prazo.length === 1
        && ai_lt.body.fora_do_prazo[0].competencia === ai_velha, ai_lt.body);
  check('lote repetido → 409; competência anterior sem altas no prazo → 422', (await ai_post('/batches', { competencia: ai_comp })).body?.erro?.codigo === 'LOTE_JA_FECHADO'
        && (await ai_post('/batches', { competencia: ai_cs(ai_comp, -1) })).body?.erro?.codigo === 'LOTE_VAZIO');
  const ai_csv = await fetch(`${BASE}/api/v1/aih/batches/${ai_lt.body?.id}/export`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
  const ai_txt = await ai_csv.text();
  check('CSV do lote: 3 linhas, número da AIH, CID, mudança autorizada e motivo de saída', ai_csv.status === 200 && ai_csv.headers.get('x-total-linhas') === '3'
        && /numero_aih;carater/.test(ai_txt) && ai_txt.includes('3526100000011') && ai_txt.includes('K80.2') && ai_txt.includes('Laudo de mudança autorizado') && ai_txt.includes('41-Óbito'), ai_txt.slice(0, 300));
  const ai_ret = (id: string, b: Record<string, unknown>) => ai_post(`/${id}/return`, b);
  check('retorno: AIH fora do lote → 409; aprovada sem valor → 400', (await ai_ret(ai_o1.body?.id, { resultado: 'aprovada', valor: 100 })).body?.erro?.codigo === 'TRANSICAO_INVALIDA'
        && (await ai_ret(ai_u1.body?.id, { resultado: 'aprovada' })).status === 400);
  const ai_r1 = await ai_ret(ai_u1.body?.id, { resultado: 'aprovada', valor: 1234.56 });
  const ai_r2 = await ai_ret(ai_e1.body?.id, { resultado: 'rejeitada', motivo: 'CID principal incompatível com o procedimento' });
  check('aprovada com valor; rejeitada com motivo', ai_r1.body?.situacao === 'aprovada' && ai_r1.body.valor_aprovado === 1234.56 && ai_r2.body?.situacao === 'rejeitada', [ai_r1.body, ai_r2.body]);
  const ai_rp = await ai_post(`/${ai_e1.body?.id}/resubmit`, { correcao: 'CID principal corrigido conforme a descrição cirúrgica', cid_principal: 'K80.1' });
  check('rejeitada corrigida: volta para o próximo lote com o novo CID', ai_rp.body?.situacao === 'alta' && ai_rp.body.cid_principal === 'K80.1' && ai_rp.body.lote === null && ai_rp.body.apresentacoes === 1, ai_rp.body);
  await ai_ret(ai_l1.body?.id, { resultado: 'rejeitada', motivo: 'Permanência incompatível' });
  const ai_c2 = await pool.connect();
  await ai_c2.query('BEGIN'); await ai_c2.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  await ai_c2.query(`UPDATE aih_requests SET competence = $2 WHERE id = $1`, [ai_l1.body?.id, ai_velha]);
  await ai_c2.query('COMMIT'); ai_c2.release();
  check('reapresentação fora do prazo de 6 competências → 422', (await ai_post(`/${ai_l1.body?.id}/resubmit`, { correcao: 'Justificativa ampliada' })).body?.erro?.codigo === 'FORA_DO_PRAZO');
  const ai_ls = (await call('faturamento', 'GET', '/api/v1/aih/batches')).body?.lotes?.find((l: any) => l.id === ai_lt.body?.id);
  check('lote: 1 aprovada, 1 rejeitada, valor aprovado', ai_ls?.aprovadas === 1 && ai_ls.rejeitadas === 1 && ai_ls.valor_aprovado === 1234.56 && ai_ls.aihs === 3, ai_ls);
  const ai_p1 = (await call('recepcao', 'GET', '/api/v1/aih/dashboard')).body;
  check('painel: rejeição, valor, mortalidade, mudança de procedimento e rejeitada para corrigir', ai_p1?.doze_meses?.retornadas === 3 && ai_p1.doze_meses.rejeicao_pct === 66.7
        && ai_p1.doze_meses.valor_aprovado === 1234.56 && ai_p1.doze_meses.mortalidade_pct > 0 && ai_p1.doze_meses.mudancas_de_procedimento === 1
        && ai_p1.rejeitadas_para_corrigir.some((a: any) => a.id === ai_l1.body?.id) && ai_p1.altas_aguardando_lote.total === 2, ai_p1?.doze_meses);
  const ai_lst = (await call('recepcao', 'GET', `/api/v1/aih?situacao=todas&competencia=${ai_comp}`)).body;
  check('lista por competência', ai_lst?.aihs?.length === 2 && ai_lst.aihs.every((a: any) => a.competencia === ai_comp), ai_lst?.aihs?.map((a: any) => a.competencia));

  section('11zx. Contabilidade: plano de contas, partidas dobradas, estorno, integração com o operacional, fechamento e relatórios');
  const ct_get = (path: string, role: Parameters<typeof call>[0] = 'faturamento') => call(role, 'GET', `/api/v1/accounting${path}`);
  const ct_post = (path: string, b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'faturamento') => call(role, 'POST', `/api/v1/accounting${path}`, b);
  const ct_comp = today().slice(0, 7);
  check('painel com plano vazio; recepção não acessa → 403', (await ct_get('/dashboard')).body?.plano_vazio === true && (await ct_get('/dashboard', 'recepcao')).status === 403);
  check('faturamento não carrega o plano → 403', (await ct_post('/accounts/default', {})).status === 403);
  const ct_pl = await ct_post('/accounts/default', {}, 'admin');
  const ct_c = (codigo: string) => ct_pl.body?.contas?.find((c: any) => c.codigo === codigo);
  check('plano padrão: grupos 1 a 5, analíticas, natureza e depreciação acumulada redutora; integração completa', ct_pl.status === 201 && ct_pl.body.contas.length > 40
        && ct_c('1').tipo === 'sintetica' && ct_c('1.1.01.002').integracao === 'bancos' && ct_c('2.1.01.001').natureza === 'credora'
        && ct_c('1.2.01.003').natureza === 'credora' && ct_c('1.2.01.003').redutora && ct_pl.body.integracao_pendente.length === 0, ct_pl.body?.integracao_pendente);
  check('carregar de novo → 409', (await ct_post('/accounts/default', {}, 'admin')).body?.erro?.codigo === 'PLANO_JA_EXISTE');
  const ct_nova = await ct_post('/accounts', { codigo: '1.1.01.003', nome: 'Aplicações financeiras', tipo: 'analitica' }, 'admin');
  check('nova conta analítica (natureza do pai); código repetido, pai analítico e pai inexistente → 4xx', ct_nova.status === 201 && ct_nova.body.natureza === 'devedora' && ct_nova.body.nivel === 4
        && (await ct_post('/accounts', { codigo: '1.1.01.003', nome: 'Outra', tipo: 'analitica' }, 'admin')).body?.erro?.codigo === 'CODIGO_EM_USO'
        && (await ct_post('/accounts', { codigo: '1.1.01.001.01', nome: 'Caixa da recepção', tipo: 'analitica' }, 'admin')).body?.erro?.codigo === 'PAI_ANALITICO'
        && (await ct_post('/accounts', { codigo: '1.9.01', nome: 'Sem pai', tipo: 'sintetica' }, 'admin')).body?.erro?.codigo === 'CONTA_PAI_INEXISTENTE', ct_nova.body);
  const BANCOS = ct_c('1.1.01.002')?.id, CAPITAL = ct_c('3.1.01.001')?.id, APLIC = ct_nova.body?.id, SALARIOS = ct_c('2.1.02.001')?.id, PESSOAL = ct_c('5.2.01.001')?.id;
  const ct_lc = (b: Record<string, unknown>, role: Parameters<typeof call>[0] = 'faturamento') => ct_post('/entries', { data: today(), historico: 'Integralização do capital social', ...b }, role);
  check('lançamento: débito ≠ crédito → 422; conta sintética → 422; data futura → 422; recepção → 403',
        (await ct_lc({ partidas: [{ conta_id: BANCOS, debito: 100000 }, { conta_id: CAPITAL, credito: 99999.99 }] })).body?.erro?.codigo === 'PARTIDAS_DESIGUAIS'
        && (await ct_lc({ partidas: [{ conta_id: ct_c('1.1.01')?.id, debito: 10 }, { conta_id: CAPITAL, credito: 10 }] })).body?.erro?.codigo === 'CONTA_SINTETICA'
        && (await ct_lc({ data: addD(today(), 1), partidas: [{ conta_id: BANCOS, debito: 10 }, { conta_id: CAPITAL, credito: 10 }] })).body?.erro?.codigo === 'DATA_FUTURA'
        && (await ct_lc({ partidas: [{ conta_id: BANCOS, debito: 10 }, { conta_id: CAPITAL, credito: 10 }] }, 'recepcao')).status === 403);
  check('partida com débito e crédito juntos → 400', (await ct_lc({ partidas: [{ conta_id: BANCOS, debito: 10, credito: 10 }, { conta_id: CAPITAL, credito: 10 }] })).status === 400);
  const ct_l1 = await ct_lc({ partidas: [{ conta_id: BANCOS, debito: 100000 }, { conta_id: CAPITAL, credito: 100000 }] });
  check('integralização do capital: LC-AAAA-NNNNNN, manual, 2 partidas', ct_l1.status === 201 && /^LC-\d{4}-\d{6}$/.test(ct_l1.body.codigo) && ct_l1.body.origem === 'manual'
        && ct_l1.body.valor === 100000 && ct_l1.body.partidas.length === 2 && ct_l1.body.partidas[0].debito === 100000, ct_l1.body);
  const ct_l2 = await ct_lc({ historico: 'Aplicação em CDB', partidas: [{ conta_id: APLIC, debito: 20000 }, { conta_id: BANCOS, credito: 20000 }] });
  const ct_l3 = await ct_lc({ historico: 'Folha do mês', partidas: [{ conta_id: PESSOAL, debito: 30000.5 }, { conta_id: SALARIOS, credito: 25000.5 }, { conta_id: BANCOS, credito: 5000 }] });
  check('lançamento com 3 partidas (1 débito, 2 créditos)', ct_l3.status === 201 && ct_l3.body.partidas.length === 3 && ct_l3.body.valor === 30000.5, ct_l3.body);
  const ct_es = await ct_post(`/entries/${ct_l2.body?.id}/reverse`, { motivo: 'Aplicação não realizada pelo banco' });
  check('estorno: lançamento inverso, original estornado; de novo → 409; estorno do estorno → 422', ct_es.status === 201 && ct_es.body.origem === 'estorno'
        && ct_es.body.estorno_de === ct_l2.body?.codigo && ct_es.body.partidas.find((p: any) => p.conta.id === APLIC)?.credito === 20000
        && (await ct_get(`/entries/${ct_l2.body?.id}`)).body?.situacao === 'estornado'
        && (await ct_post(`/entries/${ct_l2.body?.id}/reverse`, { motivo: 'Outra vez o estorno' })).body?.erro?.codigo === 'JA_ESTORNADO'
        && (await ct_post(`/entries/${ct_es.body?.id}/reverse`, { motivo: 'Estornar o estorno' })).body?.erro?.codigo === 'ESTORNO_DE_ESTORNO', ct_es.body);

  // integração com o operacional
  const ct_t1 = (await call('faturamento', 'POST', '/api/v1/payables', { descricao: 'Manutenção do gerador (contábil)', categoria: 'servicos', valor: 1500, vencimento: today() })).body?.titulos?.[0];
  const ct_t2 = (await call('faturamento', 'POST', '/api/v1/payables', { descricao: 'Taxa de alvará (contábil)', categoria: 'impostos', valor: 300, vencimento: today() })).body?.titulos?.[0];
  await call('faturamento', 'POST', `/api/v1/payables/${ct_t1?.id}/pay`, { data_pagamento: today(), valor_pago: 1530.25, forma: 'pix' });
  const ct_pv = (await ct_get(`/integration/preview?competencia=${ct_comp}`)).body;
  check('prévia: provisões e pagamento dos títulos novos entre os fatos pendentes', ct_pv?.pendentes >= 3 && ct_pv.por_origem.contas_pagar_provisao?.quantidade >= 2
        && ct_pv.fatos.some((f: any) => /Manutenção do gerador/.test(f.historico) && f.origem === 'contas_pagar_pagamento' && f.valor === 1530.25), ct_pv?.por_origem);
  check('integração de competência futura → 422; recepção → 403', (await ct_post('/integration/run', { competencia: `${Number(ct_comp.slice(0, 4)) + 1}-01` })).body?.erro?.codigo === 'COMPETENCIA_FUTURA'
        && (await ct_post('/integration/run', { competencia: ct_comp }, 'recepcao')).status === 403);
  const ct_in = await ct_post('/integration/run', { competencia: ct_comp });
  check('integração: lança todos os pendentes', ct_in.status === 200 && ct_in.body.lancamentos === ct_pv.pendentes && ct_in.body.por_origem.contas_pagar_provisao >= 2, ct_in.body);
  check('integrar de novo não duplica', (await ct_post('/integration/run', { competencia: ct_comp })).body?.lancamentos === 0
        && (await ct_get(`/integration/preview?competencia=${ct_comp}`)).body?.pendentes === 0);
  const ct_ls = (await ct_get(`/entries?competencia=${ct_comp}&origem=contas_pagar_pagamento`)).body?.lancamentos ?? [];
  const ct_pg = ct_ls.find((l: any) => /Manutenção do gerador/.test(l.historico));
  check('pagamento com juros: D fornecedores 1.500, D despesas financeiras 30,25, C bancos 1.530,25', ct_pg?.valor === 1530.25
        && ct_pg.partidas.some((p: any) => p.conta.codigo === '2.1.01.001' && p.debito === 1500) && ct_pg.partidas.some((p: any) => p.conta.codigo === '5.3.01.001' && p.debito === 30.25)
        && ct_pg.partidas.some((p: any) => p.conta.codigo === '1.1.01.002' && p.credito === 1530.25), ct_pg);
  await call('admin', 'POST', `/api/v1/payables/${ct_t2?.id}/cancel`, { motivo: 'Lançado em duplicidade' });
  const ct_pv2 = (await ct_get(`/integration/preview?competencia=${ct_comp}`)).body;
  check('título cancelado depois de provisionado: estorno pendente', ct_pv2?.a_estornar === 1 && ct_pv2.estornos[0].motivo === 'Conta a pagar cancelada', ct_pv2);
  check('fechar com estorno pendente → 422', (await ct_post('/periods/close', { competencia: ct_comp })).body?.erro?.codigo === 'INTEGRACAO_PENDENTE');
  const ct_in2 = await ct_post('/integration/run', { competencia: ct_comp });
  check('integração estorna a provisão do título cancelado', ct_in2.body?.estornados?.length === 1 && ct_in2.body.lancamentos === 0, ct_in2.body);

  // relatórios
  const ct_bl = (await ct_get(`/reports/trial-balance?de=${ct_comp}&ate=${ct_comp}`)).body;
  const ct_bc = (cod: string) => ct_bl?.contas?.find((c: any) => c.codigo === cod);
  check('balancete: débitos = créditos; capital 100.000 credor; aplicações zeradas pelo estorno; sintética soma as filhas', ct_bl?.totais?.fechado === true
        && ct_bc('3.1.01.001')?.saldo_atual === 100000 && ct_bc('1.1.01.003')?.saldo_atual === 0 && ct_bc('1.1.01.003')?.debitos === 20000
        && Math.abs(ct_bc('1.1.01')?.saldo_atual - (ct_bc('1.1.01.001')?.saldo_atual ?? 0) - ct_bc('1.1.01.002')?.saldo_atual - ct_bc('1.1.01.003')?.saldo_atual) < 0.005, ct_bl?.totais);
  const ct_rz = (await ct_get(`/reports/ledger?conta_id=${BANCOS}&de=${ct_comp}&ate=${ct_comp}`)).body;
  check('razão de bancos: saldo corrido igual ao balancete', ct_rz?.movimentos?.length >= 4 && ct_rz.saldo_final === ct_bc('1.1.01.002')?.saldo_atual
        && ct_rz.movimentos[0].saldo !== undefined, { final: ct_rz?.saldo_final, balancete: ct_bc('1.1.01.002')?.saldo_atual });
  check('razão de conta sintética → 422', (await ct_get(`/reports/ledger?conta_id=${ct_c('1.1')?.id}&de=${ct_comp}&ate=${ct_comp}`)).body?.erro?.codigo === 'CONTA_SINTETICA');
  const ct_dr = (await ct_get(`/reports/income?de=${ct_comp}&ate=${ct_comp}`)).body;
  check('DRE: resultado = receitas − custos e despesas; pessoal e juros nas despesas', ct_dr && Math.abs(ct_dr.resultado - (ct_dr.total_receitas - ct_dr.total_custos_despesas)) < 0.005
        && ct_dr.despesas.find((x: any) => x.codigo === '5.2')?.contas.some((c: any) => c.codigo === '5.2.01.001' && c.valor >= 30000.5)
        && ct_dr.despesas.find((x: any) => x.codigo === '5.3')?.valor >= 30.25, ct_dr?.despesas);
  const ct_bp = (await ct_get(`/reports/balance-sheet?competencia=${ct_comp}`)).body;
  check('balanço: ativo = passivo + PL (com o resultado do exercício)', ct_bp?.fechado === true && ct_bp.patrimonio_liquido.resultado_do_exercicio === ct_dr.resultado
        && ct_bp.ativo.total === ct_bp.passivo_mais_pl, { ativo: ct_bp?.ativo?.total, ppl: ct_bp?.passivo_mais_pl });

  // contas: inativação e integração
  const ct_i1 = await call('admin', 'PATCH', `/api/v1/accounting/accounts/${CAPITAL}`, { ativa: false });
  const ct_i2 = await call('admin', 'PATCH', `/api/v1/accounting/accounts/${BANCOS}`, { ativa: false });
  const ct_i3 = await call('admin', 'PATCH', `/api/v1/accounting/accounts/${APLIC}`, { ativa: false });
  check('inativar: conta com saldo → 422; conta de integração → 422; aplicações zeradas → ok', ct_i1.body?.erro?.codigo === 'SALDO_NAO_ZERADO'
        && ct_i2.body?.erro?.codigo === 'CONTA_DE_INTEGRACAO' && ct_i3.body?.ativa === false, [ct_i1.body, ct_i2.body, ct_i3.body]);
  const ct_i4 = await ct_lc({ partidas: [{ conta_id: APLIC, debito: 10 }, { conta_id: BANCOS, credito: 10 }] });
  const ct_i5 = await call('admin', 'PUT', '/api/v1/accounting/integration', { chave: 'caixa', conta_id: BANCOS });
  check('lançar em conta inativa → 422; integrar caixa numa conta que já integra bancos → 409', ct_i4.body?.erro?.codigo === 'CONTA_INATIVA'
        && ct_i5.body?.erro?.codigo === 'CONTA_EM_USO', [ct_i4.body, ct_i5.body?.erro ?? ct_i5.status]);

  // fechamento
  const ct_fc = await ct_post('/periods/close', { competencia: ct_comp });
  check('competência fechada com o balancete batendo; de novo → 409', ct_fc.body?.situacao === 'fechado' && ct_fc.body.balancete.fechado === true
        && (await ct_post('/periods/close', { competencia: ct_comp })).body?.erro?.codigo === 'PERIODO_JA_FECHADO', ct_fc.body);
  check('competência fechada: lançamento, estorno e integração → 422', (await ct_lc({ partidas: [{ conta_id: BANCOS, debito: 10 }, { conta_id: CAPITAL, credito: 10 }] })).body?.erro?.codigo === 'PERIODO_FECHADO'
        && (await ct_post(`/entries/${ct_l3.body?.id}/reverse`, { motivo: 'Folha lançada errada' })).body?.erro?.codigo === 'PERIODO_FECHADO'
        && (await ct_post('/integration/run', { competencia: ct_comp })).body?.erro?.codigo === 'PERIODO_FECHADO');
  check('reabrir: faturamento → 403; admin sem motivo → 400', (await ct_post('/periods/reopen', { competencia: ct_comp, motivo: 'Ajuste da folha' })).status === 403
        && (await ct_post('/periods/reopen', { competencia: ct_comp }, 'admin')).status === 400);
  const ct_rb = await ct_post('/periods/reopen', { competencia: ct_comp, motivo: 'Ajuste da folha de pagamento' }, 'admin');
  check('reaberta pelo admin com motivo: lançamento volta a ser aceito', ct_rb.body?.situacao === 'reaberto'
        && (await ct_lc({ historico: 'Ajuste da folha', partidas: [{ conta_id: SALARIOS, debito: 0.5 }, { conta_id: PESSOAL, credito: 0.5 }] })).status === 201, ct_rb.body);
  const ct_pe = (await ct_get('/periods')).body?.periodos?.find((p: any) => p.competencia === ct_comp);
  const ct_pn = (await ct_get('/dashboard')).body;
  check('períodos e painel: reaberto com motivo, lançamentos do mês, balancete batendo', ct_pe?.situacao === 'reaberto' && ct_pe.motivo_reabertura === 'Ajuste da folha de pagamento'
        && ct_pn?.plano_vazio === false && ct_pn.lancamentos_no_mes >= 6 && ct_pn.balancete_fechado === true && ct_pn.integracao_sem_conta.length === 0, ct_pn);

  section('12. Encaixe (recepção) com justificativa obrigatória');
  const enc = { procedimento_id: '10101012-ONCR', inicio: `${weekday(4)}T11:00:00-03:00`, sala_id: '40000000-0000-4000-8000-000000000001',
                profissional_id: '30000000-0000-4000-8000-000000000001', subtipo: 'encaixe', paciente: { telefone: JOAO } };
  check('encaixe sem motivo → 422', (await call('recepcao', 'POST', '/api/v1/appointments', enc)).status === 422);
  const e1 = await call('recepcao', 'POST', '/api/v1/appointments', { ...enc, encaixe_motivo: 'Neutropenia febril — reavaliação urgente' });
  check('encaixe criado', e1.status === 201 && e1.body?.subtipo === 'encaixe', e1.body);
  check('bot não faz encaixe (sem slot_token) → 400', (await call('bot', 'POST', '/api/v1/appointments', enc, { 'idempotency-key': 'enc-bot' })).status === 400);

  section('13. Reagendamento pelo WhatsApp');
  const tcSlots = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41001095-TC', data_inicio: D2, data_fim: D2, limite: 1 })).body.resultados[0].slots;
  const rs = await call('bot', 'PATCH', `/api/v1/appointments/${tcId}/reschedule`, { slot_token: tcSlots[0].slot_token, telefone: newPatient(ok[0] ? Number(racers.indexOf(ok[0])) + 1 : 1).telefone, motivo: 'Conflito com trabalho' }, { 'idempotency-key': 'resched-1' });
  check('antigo = reagendado, novo agendamento criado', rs.body?.agendamento_anterior?.status === 'reagendado' && rs.body?.novo_agendamento?.status === 'agendado', rs.body);

  section('14. Isolamento multi-tenant');
  const vida = await call('botVida', 'GET', `/api/v1/appointments/patient?telefone=${encodeURIComponent(MARIA)}`);
  check('tenant B vê apenas a SUA Maria (prontuário OV-0001), sem agendamentos do tenant A',
        vida.body?.pacientes?.length === 1 && vida.body.pacientes[0].paciente.prontuario === 'OV-0001' && vida.body.pacientes[0].agendamentos.length === 0, vida.body);
  const forged = await call('botVida', 'POST', '/api/v1/appointments', { slot_token: tcSlots[0].slot_token, paciente: { telefone: MARIA } }, { 'idempotency-key': 'x-tenant' });
  check('slot_token do tenant A rejeitado no tenant B', forged.status === 400 && forged.body?.erro?.codigo === 'SLOT_TOKEN_INVALIDO');
  check('preparo de agendamento do tenant A pelo tenant B → 404', (await call('botVida', 'GET', `/api/v1/appointments/${petId}/preparo?telefone=${encodeURIComponent(MARIA)}`)).status === 404);

  section('15. Auditoria e webhooks');
  const au = await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${extra[0].body.id}`);
  check('auditoria: criação e cancelamento com origem whatsapp_ia e motivo',
        au.body?.eventos?.some((e: any) => e.acao === 'cancelado' && e.origem === 'whatsapp_ia' && e.status_anterior === 'agendado' && e.motivo === 'Paciente viajará'), au.body);
  let immutable = false;
  try { await pool.query(`UPDATE audit_logs SET reason = 'x'`); } catch { immutable = true; }
  check('audit_logs é imutável para o papel da aplicação', immutable);
  const gotAll = await waitFor(() => ['appointment.created', 'appointment.preparo', 'appointment.confirmed', 'appointment.cancelled',
    'waitlist.slot_available', 'appointment.pharma_validated', 'appointment.rescheduled', 'inventory.low_stock'].every((t) => events.some((e) => e.event_type === t)));
  check(`webhooks entregues e assinados (${events.length} eventos recebidos)`, gotAll && events.every((e) => e.signature_ok),
        [...new Set(events.map((e) => e.event_type))]);

  section('16. Cadastro de pacientes pela recepção');
  const novo = { nome: 'Clara Recepção Souza', cpf: '935.411.347-80', data_nascimento: '1985-04-02', telefone: '(11) 98888-1234',
                 convenio_id: '50000000-0000-4000-8000-000000000002', plano_id: '51000000-0000-4000-8000-000000000001' };
  const pc = await call('recepcao', 'POST', '/api/v1/patients', novo);
  check('cadastro: CPF e telefone normalizados, prontuário gerado, convênio/plano gravados',
        pc.status === 201 && pc.body.cpf === '93541134780' && pc.body.telefone === '+5511988881234'
        && /^PR-\d{6}$/.test(pc.body.prontuario) && pc.body.plano === 'Unimed Nacional', pc.body);
  check('CPF repetido → 409 PACIENTE_JA_EXISTE', (await call('recepcao', 'POST', '/api/v1/patients', novo)).body?.erro?.codigo === 'PACIENTE_JA_EXISTE');
  check('CPF inválido → 400', (await call('recepcao', 'POST', '/api/v1/patients', { ...novo, cpf: '11111111111' })).status === 400);
  check('plano de outro convênio → 422 PLANO_INVALIDO', (await call('recepcao', 'POST', '/api/v1/patients',
    { ...novo, cpf: '15350946056', plano_id: '51000000-0000-4000-8000-000000000003' })).body?.erro?.codigo === 'PLANO_INVALIDO');
  const busca = await call('recepcao', 'GET', `/api/v1/patients?busca=${encodeURIComponent('clara rec')}`);
  check('busca por parte do nome (sem diferenciar maiúsculas)', busca.body?.pacientes?.length === 1, busca.body);
  check('busca por CPF formatado', (await call('recepcao', 'GET', `/api/v1/patients?busca=${encodeURIComponent('935.411.347-80')}`)).body?.pacientes?.[0]?.id === pc.body.id);
  const ed = await call('recepcao', 'PATCH', `/api/v1/patients/${pc.body.id}`, { convenio_id: '50000000-0000-4000-8000-000000000003' });
  check('trocar convênio limpa o plano do convênio anterior', ed.body?.convenio === 'Bradesco Saúde' && ed.body?.plano_id === null, ed.body);
  const auP = await call('recepcao', 'GET', `/api/v1/audit?entidade_id=${pc.body.id}`);
  check('cadastro e edição auditados', ['cadastro', 'atualizacao_cadastro'].every((a) => auP.body?.eventos?.some((e: any) => e.acao === a)), auP.body);
  check('bot do WhatsApp não acessa a lista de pacientes', (await call('bot', 'GET', '/api/v1/patients?busca=clara')).status === 403);
  check('recepção de outro hospital não enxerga o paciente (RLS) → 404', (await call('recVida', 'GET', `/api/v1/patients/${pc.body.id}`)).status === 404);

  section('17. Login por usuário (e-mail e senha), troca de senha e gestão pelo admin');
  const raw = async (method: string, path: string, body?: unknown, token?: string) => {
    const r = await fetch(BASE + path, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };
  const nu = await call('admin', 'POST', '/api/v1/users', { nome: 'Rita Recepção', email: 'Rita@Hospital.Test', papel: 'recepcao' });
  const tmp = nu.body?.senha_provisoria;
  check('admin cria usuário: e-mail em minúsculas, senha provisória de 12 caracteres', nu.status === 201 && nu.body.usuario.email === 'rita@hospital.test' && tmp?.length === 12, nu.body);
  check('e-mail repetido → 409 EMAIL_EM_USO', (await call('admin', 'POST', '/api/v1/users', { nome: 'Outra', email: 'rita@hospital.test', papel: 'recepcao' })).body?.erro?.codigo === 'EMAIL_EM_USO');
  check('recepção não gerencia usuários → 403', (await call('recepcao', 'GET', '/api/v1/users')).status === 403);
  const bad = await raw('POST', '/api/v1/auth/login', { email: 'rita@hospital.test', senha: 'errada123' });
  const ghost = await raw('POST', '/api/v1/auth/login', { email: 'ninguem@hospital.test', senha: 'errada123' });
  check('senha errada e e-mail inexistente dão a MESMA resposta (não revela quem existe)',
        bad.status === 401 && ghost.status === 401 && bad.body?.erro?.mensagem === ghost.body?.erro?.mensagem, [bad.body, ghost.body]);
  const lg = await raw('POST', '/api/v1/auth/login', { email: 'RITA@hospital.test ', senha: tmp });
  const tok = lg.body?.token;
  check('login com a senha provisória devolve token de sessão', lg.status === 200 && /^lss_/.test(tok ?? ''), lg.body);
  const me1 = await raw('GET', '/api/v1/me', undefined, tok);
  check('/me: usuário com troca de senha obrigatória', me1.body?.tipo_acesso === 'usuario' && me1.body?.troca_senha_obrigatoria === true && me1.body?.nome === 'Rita Recepção', me1.body);
  check('antes de trocar a senha, as demais rotas são bloqueadas', (await raw('GET', '/api/v1/catalog', undefined, tok)).body?.erro?.codigo === 'TROCA_DE_SENHA_OBRIGATORIA');
  check('senha fraca recusada', (await raw('POST', '/api/v1/auth/password', { senha_atual: tmp, nova_senha: 'curta1' }, tok)).body?.erro?.codigo === 'SENHA_FRACA');
  check('senha atual errada recusada', (await raw('POST', '/api/v1/auth/password', { senha_atual: 'x', nova_senha: 'NovaSenha2026' }, tok)).body?.erro?.codigo === 'SENHA_ATUAL_INCORRETA');
  check('troca de senha ok', (await raw('POST', '/api/v1/auth/password', { senha_atual: tmp, nova_senha: 'NovaSenha2026' }, tok)).status === 200);
  check('depois da troca, acesso liberado', (await raw('GET', '/api/v1/catalog', undefined, tok)).status === 200);
  const prR = await raw('POST', '/api/v1/patients', { nome: 'Paciente da Rita', cpf: '15350946056', data_nascimento: '1970-01-01', telefone: '11977770000' }, tok);
  const auR = await call('admin', 'GET', `/api/v1/audit?entidade_id=${prR.body?.id}`);
  check('auditoria registra a PESSOA (actor user), não a chave',
        auR.body?.eventos?.some((e: any) => e.acao === 'cadastro' && /Rita Recepção/.test(e.ator)), auR.body?.eventos);
  check('senha provisória antiga não entra mais', (await raw('POST', '/api/v1/auth/login', { email: 'rita@hospital.test', senha: tmp })).status === 401);
  const lg2 = await raw('POST', '/api/v1/auth/login', { email: 'rita@hospital.test', senha: 'NovaSenha2026' });
  check('logout encerra a sessão', (await raw('POST', '/api/v1/auth/logout', undefined, lg2.body?.token)).status === 200
        && (await raw('GET', '/api/v1/me', undefined, lg2.body?.token)).body?.erro?.codigo === 'SESSAO_EXPIRADA');
  await call('admin', 'PATCH', `/api/v1/users/${nu.body.usuario.id}`, { ativo: false });
  check('usuário desativado perde a sessão na hora e não entra mais',
        (await raw('GET', '/api/v1/me', undefined, tok)).status === 401
        && (await raw('POST', '/api/v1/auth/login', { email: 'rita@hospital.test', senha: 'NovaSenha2026' })).status === 401);
  await call('admin', 'PATCH', `/api/v1/users/${nu.body.usuario.id}`, { ativo: true });
  for (let i = 0; i < 4; i++) await raw('POST', '/api/v1/auth/login', { email: 'rita@hospital.test', senha: 'errada' + i });
  const lock = await raw('POST', '/api/v1/auth/login', { email: 'rita@hospital.test', senha: 'errada5' });
  check('5 senhas erradas não bloqueiam o usuário: a senha certa ainda entra', lock.status === 401
        && (await raw('POST', '/api/v1/auth/login', { email: 'rita@hospital.test', senha: 'NovaSenha2026' })).status === 200, lock.body);
  const rs2 = await call('admin', 'POST', `/api/v1/users/${nu.body.usuario.id}/reset-password`);
  check('admin redefine a senha e exige troca de novo',
        (await raw('POST', '/api/v1/auth/login', { email: 'rita@hospital.test', senha: rs2.body?.senha_provisoria })).status === 200, rs2.body);
  const ad = await call('admin', 'POST', '/api/v1/users', { nome: 'Único Admin', email: 'admin@hospital.test', papel: 'admin' });
  check('não deixa o hospital sem admin ativo', (await call('admin', 'PATCH', `/api/v1/users/${ad.body.usuario.id}`, { papel: 'recepcao' })).body?.erro?.codigo === 'ULTIMO_ADMIN');
  const cli = await pool.connect();
  await cli.query('BEGIN');
  await cli.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
  const dbu = await cli.query(`SELECT password_hash FROM users WHERE email = 'rita@hospital.test'`);
  const ses = await cli.query(`SELECT token_hash FROM user_sessions LIMIT 1`);
  await cli.query('ROLLBACK'); cli.release();
  check('banco guarda só hashes (scrypt da senha, sha256 do token)',
        dbu.rows[0]?.password_hash.startsWith('scrypt$') && /^[0-9a-f]{64}$/.test(ses.rows[0]?.token_hash ?? ''), dbu.rows[0]);

  section('98. Cabeçalhos de segurança do painel');
  const painel = await fetch('http://localhost:3999/');
  const csp = painel.headers.get('content-security-policy') ?? '';
  check('painel com CSP sem script inline/externo, sem iframe e sem referrer',
        painel.ok && /script-src 'self'(;|$)/.test(csp) && csp.includes("frame-ancestors 'none'") && csp.includes("object-src 'none'")
        && painel.headers.get('x-frame-options') === 'DENY' && painel.headers.get('referrer-policy') === 'no-referrer', { csp });
  check('API também responde com os cabeçalhos', (await fetch('http://localhost:3999/health')).headers.get('x-frame-options') === 'DENY');

  section('98b. Limite de requisições por credencial');
  {
    let t = 0; const lim = criarLimitador(60, () => t);
    const rajada = Array.from({ length: 61 }, () => lim('k').ok);
    check('rajada: 60 passam, a 61ª é recusada', rajada.slice(0, 60).every(Boolean) && !rajada[60]);
    const r = lim('k');
    check('recusa informa quando tentar de novo', !r.ok && r.esperarSeg === 1, r);
    t += 1000;
    check('repõe uma ficha por segundo (60/min)', lim('k').ok && !lim('k').ok);
    check('credenciais independentes', lim('outra').ok);
    t += 120_000;
    check('balde não passa da capacidade depois de ocioso', Array.from({ length: 61 }, () => lim('k').ok).filter(Boolean).length === 60);
  }

  section('98c. Chaves de API: criar, trocar sem interrupção e revogar');
  {
    const comChave = (k: string, path = '/api/v1/me') => fetch(BASE + path, { headers: { authorization: `Bearer ${k}` } });
    check('recepção não gerencia chaves → 403', (await call('recepcao', 'GET', '/api/v1/api-keys')).status === 403);
    const nova = await call('admin', 'POST', '/api/v1/api-keys', { nome: 'Integração laboratório', papel: 'faturamento', validade_dias: 90 });
    const k1: string = nova.body?.chave;
    check('admin cria chave: aparece uma vez, no formato ls_<prefixo>_<segredo>, com validade',
          nova.status === 201 && /^ls_[a-z0-9]+_[a-f0-9]{48}$/.test(k1 ?? '') && !!nova.body.chave_api.expira_em && nova.body.chave_api.papel === 'faturamento', nova.body);
    check('chave nova autentica', (await comChave(k1)).status === 200);
    const lista = await call('admin', 'GET', '/api/v1/api-keys');
    const item = lista.body?.chaves?.find((c: any) => c.id === nova.body?.chave_api?.id);
    check('lista não expõe a chave nem o hash; marca a chave desta sessão',
          !!item && !JSON.stringify(lista.body).includes(k1.split('_')[2]) && !JSON.stringify(lista.body).includes('key_hash')
          && lista.body.chaves.some((c: any) => c.em_uso_agora), item);
    const troca = await call('admin', 'POST', `/api/v1/api-keys/${item.id}/rotate`, { transicao_horas: 2 });
    const k2: string = troca.body?.chave;
    const valeAte = new Date(troca.body?.antiga?.vale_ate).getTime() - Date.now();
    check('troca: chave nova diferente, antiga com 2 h de transição, mesma validade total',
          troca.status === 201 && !!k2 && k2 !== k1 && valeAte > 1.9 * 3_600_000 && valeAte <= 2 * 3_600_000
          && Math.abs(new Date(troca.body.chave_api.expira_em).getTime() - Date.now() - 90 * 86_400_000) < 120_000, troca.body);
    check('durante a transição as duas autenticam', (await comChave(k1)).status === 200 && (await comChave(k2)).status === 200);
    const sem = await call('admin', 'POST', `/api/v1/api-keys/${troca.body.chave_api.id}/rotate`, { transicao_horas: 0 });
    check('troca sem transição: a anterior para na hora', sem.status === 201 && (await comChave(k2)).status === 401 && (await comChave(sem.body.chave)).status === 200);
    const rev = await call('admin', 'POST', `/api/v1/api-keys/${sem.body.chave_api.id}/revoke`);
    check('revogar corta o acesso na hora', rev.body?.situacao === 'revogada' && (await comChave(sem.body.chave)).status === 401);
    const propria = lista.body.chaves.find((c: any) => c.em_uso_agora);
    check('não revoga a chave da própria sessão → 422', (await call('admin', 'POST', `/api/v1/api-keys/${propria.id}/revoke`)).body?.erro?.codigo === 'CHAVE_EM_USO');
    const kc = await pool.connect();
    await kc.query('BEGIN'); await kc.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
    const aud = await kc.query(`SELECT action FROM audit_logs WHERE entity = 'api_key' AND entity_id = $1 ORDER BY id`, [item.id]);
    await kc.query('COMMIT'); kc.release();
    check('auditoria registra criação e troca', aud.rows.map((r) => r.action).join(',') === 'chave_criada,chave_trocada', aud.rows);
  }

  section('98d. Estoque por lote: FEFO, validade no dia do atendimento, cota diária e descarte');
  {
    const tenantEsp = '10000000-0000-4000-8000-000000000001';
    const comTenant = async <T>(f: (c: any) => Promise<T>) => {
      const c = await pool.connect();
      try { await c.query('BEGIN'); await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantEsp]); return await f(c); }
      finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
    };
    const soma = (ls: any[]) => ls.reduce((s, l) => s + Number(l.quantidade), 0);
    const dataMais = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
    const diaDe = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    const gado = (await call('farmacia', 'GET', '/api/v1/inventory')).body.itens.find((i: any) => i.codigo === 'CTR-GADO15');
    const l0 = await call('farmacia', 'GET', `/api/v1/inventory/${gado.id}/lots`);
    check('saldo do item = soma dos lotes', l0.status === 200 && Math.abs(soma(l0.body.lotes) - Number(gado.saldo)) < 1e-9, l0.body);
    check('recepção consulta lotes, mas não descarta nem define cota',
          (await call('recepcao', 'GET', `/api/v1/inventory/${gado.id}/lots`)).status === 200
          && (await call('recepcao', 'PATCH', `/api/v1/inventory/${gado.id}`, { cota_diaria: 1 })).status === 403);

    const guarda = await comTenant(async (c) => {
      try { await c.query(`UPDATE inventory_items SET quantity_on_hand = quantity_on_hand + 1 WHERE id = $1`, [gado.id]); return 'aceitou'; }
      catch (e: any) { return e.constraint ?? e.code; }
    });
    check('escrita direta no saldo do item é recusada (o saldo muda pelos lotes)', guarda === 'inventory_items_saldo_por_lote', guarda);

    // Dia com ao menos 3 vagas de RM, longe o bastante para caber lotes que vencem antes e depois dele.
    const rm = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41101227-RM', data_inicio: weekday(30), data_fim: weekday(44), limite: 100, max_por_dia: 10 })).body.resultados[0];
    const porDia = new Map<string, any[]>();
    for (const s of rm.slots) (porDia.get(diaDe(s.inicio)) ?? porDia.set(diaDe(s.inicio), []).get(diaDe(s.inicio))!).push(s);
    const [diaQ, vagasQ] = [...porDia].find(([, v]) => v.length >= 3)!;

    // Entradas em dois lotes: um vence antes do dia escolhido, outro depois.
    const curto = dataMais(diaQ, -3), longo = dataMais(diaQ, 200);
    const e1 = await call('farmacia', 'POST', `/api/v1/inventory/${gado.id}/entries`, { quantidade: 4, lote: 'GD-CURTO', validade: curto, nota: 'NF 1' });
    const e2 = await call('farmacia', 'POST', `/api/v1/inventory/${gado.id}/entries`, { quantidade: 2, lote: 'GD-LONGO', validade: longo });
    const e3 = await call('farmacia', 'POST', `/api/v1/inventory/${gado.id}/entries`, { quantidade: 1, lote: 'GD-CURTO', validade: curto });
    const l1 = (await call('farmacia', 'GET', `/api/v1/inventory/${gado.id}/lots`)).body;
    const lc = l1.lotes.find((l: any) => l.lote === 'GD-CURTO'), ll = l1.lotes.find((l: any) => l.lote === 'GD-LONGO');
    check('entrada soma no mesmo lote+validade; outro lote vira outra linha', e1.status === 201 && e2.status === 201 && e3.body?.lote_id === e1.body?.lote_id
          && Number(lc?.quantidade) === 5 && Number(ll?.quantidade) === 2, l1);
    check('saldo do item acompanha os lotes', Number(l1.saldo) === Number(gado.saldo) + 7 && Math.abs(soma(l1.lotes) - Number(l1.saldo)) < 1e-9);

    const fefo = await comTenant(async (c) => {
      const { rows } = await c.query(`SELECT l.lot, x.quantidade::float AS q FROM inventory_consumir($1, $2, $3::date) x LEFT JOIN inventory_lots l ON l.id = x.lot_id`,
                                     [gado.id, Number(l1.saldo) + 1, today()]);
      return rows;
    });
    const lotesComValidade = l1.lotes.filter((l: any) => Number(l.quantidade) > 0 && l.validade).map((l: any) => l.validade.slice(0, 10)).sort();
    check('baixa FEFO: começa pelo lote que vence primeiro, sem validade depois, e o que faltar sai sem lote',
          fefo.length >= 3 && fefo[fefo.length - 1].lot === null && fefo[fefo.length - 1].q === 1
          && fefo.findIndex((r: any) => r.lot === 'GD-CURTO') < fefo.findIndex((r: any) => r.lot === 'GD-LONGO')
          && lotesComValidade[0] <= curto, fefo);

    // Validade no dia: deixa só os dois lotes novos (descarta os demais) e pede 6 unidades a mais do que vale no dia.
    for (const l of l1.lotes.filter((x: any) => Number(x.quantidade) > 0 && !x.lote?.startsWith('GD-'))) {
      const d = await call('farmacia', 'POST', `/api/v1/inventory/lots/${l.id}/discard`, { motivo: 'teste de validade' });
      if (d.status !== 200) check('descarte de lote', false, d.body);
    }
    const reservado = Number((await call('farmacia', 'GET', '/api/v1/inventory')).body.itens.find((i: any) => i.codigo === 'CTR-GADO15').reservado);
    const l2 = (await call('farmacia', 'GET', `/api/v1/inventory/${gado.id}/lots`)).body;
    check('descarte zera o lote, mantém o histórico e o saldo vira os 7 dos lotes novos',
          Number(l2.saldo) === 7 && l2.lotes.some((l: any) => l.descartado_em && Number(l.quantidade) === 0), l2);
    const mov = await comTenant(async (c) => (await c.query(
      `SELECT count(*)::int AS n FROM inventory_movements WHERE inventory_item_id = $1 AND type = 'descarte' AND lot_id IS NOT NULL`, [gado.id])).rows[0].n);
    check('descarte gera movimento por lote', mov >= 1, mov);
    {
      // vencido pelo dia do hospital, não pelo current_date (UTC) do banco: vence hoje ainda vale, venceu ontem não
      const gl = l2.lotes.find((l: any) => l.lote?.startsWith('GD-') && Number(l.quantidade) > 0);
      const setVal = (d: string) => comTenant(async (c) => { await c.query(`UPDATE inventory_lots SET expires_on = $2::date WHERE id = $1`, [gl.id, d]); await c.query('COMMIT'); });
      await setVal(today());
      const vHoje = (await call('farmacia', 'GET', `/api/v1/inventory/${gado.id}/lots`)).body.lotes.find((l: any) => l.id === gl.id)?.vencido;
      await setVal(dataMais(today(), -1));
      const vOntem = (await call('farmacia', 'GET', `/api/v1/inventory/${gado.id}/lots`)).body.lotes.find((l: any) => l.id === gl.id)?.vencido;
      await setVal(gl.validade.slice(0, 10));
      check('lote que vence hoje (no fuso do hospital) não aparece vencido; o de ontem aparece', vHoje === false && vOntem === true, [today(), vHoje, vOntem]);
    }
    check('descartar lote sem saldo → 409', (await call('farmacia', 'POST', `/api/v1/inventory/lots/${l2.lotes.find((l: any) => l.descartado_em).id}/discard`, { motivo: 'de novo' })).body?.erro?.codigo === 'LOTE_SEM_SALDO');
    const venc = (await call('farmacia', 'GET', `/api/v1/inventory/expiring?dias=${Math.round((Date.parse(curto) - Date.parse(today())) / 86_400_000) + 1}`)).body;
    check('lista de lotes a vencer traz o GD-CURTO e não o GD-LONGO',
          venc.lotes.some((l: any) => l.lote === 'GD-CURTO' && l.dias_para_vencer >= 0) && !venc.lotes.some((l: any) => l.lote === 'GD-LONGO'), venc);

    // No dia escolhido só valem os 2 do GD-LONGO (menos o reservado): com reservado >= 2, o dia some da disponibilidade.
    const validosNoDia = 2 - reservado;
    const aDia = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41101227-RM', data_inicio: diaQ, data_fim: diaQ, limite: 20, max_por_dia: 10 })).body.resultados[0];
    const aAntes = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41101227-RM', data_inicio: dataMais(curto, -14) < weekday(1) ? weekday(1) : dataMais(curto, -14), data_fim: curto, limite: 5 })).body.resultados[0];
    check(`dia depois do vencimento do lote curto: ${validosNoDia >= 1 ? 'vagas mantidas pelo lote longo' : 'sem vagas (estoque válido esgotado)'}`,
          validosNoDia >= 1 ? aDia.slots.length > 0 : aDia.slots.length === 0, { reservado, aDia: aDia.estoque });
    check('antes do vencimento o lote curto ainda vale', aAntes.slots.length > 0 && aAntes.agendavel, aAntes.bloqueios);

    // Cota diária: 1 por dia. Agenda uma RM no dia; a segunda no mesmo dia é recusada e o dia some da disponibilidade.
    const cota = await call('farmacia', 'PATCH', `/api/v1/inventory/${gado.id}`, { cota_diaria: 1 });
    check('farmácia define a cota diária', cota.status === 200 && Number(cota.body.cota_diaria) === 1, cota.body);
    const diaAntes = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41101227-RM', data_inicio: aAntes.slots[0].inicio.slice(0, 10), data_fim: curto, limite: 100, max_por_dia: 10 })).body.resultados[0];
    const vagas = new Map<string, any[]>();
    for (const s of diaAntes.slots) (vagas.get(diaDe(s.inicio)) ?? vagas.set(diaDe(s.inicio), []).get(diaDe(s.inicio))!).push(s);
    const [diaC, vagasC] = [...vagas].find(([, v]) => v.length >= 2) ?? [];
    const r1 = await call('bot', 'POST', '/api/v1/appointments', { slot_token: vagasC?.[0].slot_token, paciente: newPatient(4801), aceita_particular: true }, { 'idempotency-key': 'lote-cota-1' });
    const r2 = await call('bot', 'POST', '/api/v1/appointments', { slot_token: vagasC?.[1].slot_token, paciente: newPatient(4802), aceita_particular: true }, { 'idempotency-key': 'lote-cota-2' });
    check('1ª RM do dia reserva; a 2ª no mesmo dia → 409 cota diária esgotada',
          r1.status === 201 && r2.status === 409 && r2.body?.erro?.codigo === 'ESTOQUE_INSUFICIENTE'
          && r2.body.erro.detalhes?.itens?.some((i: any) => i.codigo === 'CTR-GADO15' && i.situacao === 'cota_diaria_esgotada'), [r1.body?.erro ?? r1.status, r2.body]);
    const aCota = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41101227-RM', data_inicio: diaC!, data_fim: dataMais(diaC!, 7), limite: 100, max_por_dia: 10 })).body.resultados[0];
    check('disponibilidade pula o dia da cota esgotada e avisa', !aCota.slots.some((s: any) => diaDe(s.inicio) === diaC)
          && aCota.estoque.alertas.some((a: string) => a.includes(diaC!)), aCota.estoque);
    const canc = await call('recepcao', 'PATCH', `/api/v1/appointments/${r1.body?.id}/cancel`, { motivo: 'teste da cota' });
    const aVolta = (await avail('bot', { tipo: 'exame', procedimento_codigo: '41101227-RM', data_inicio: diaC!, data_fim: diaC!, limite: 20 })).body.resultados[0];
    check('cancelar devolve a cota do dia', canc.status === 200 && aVolta.slots.length > 0, [canc.body, aVolta.estoque]);
    check('cota nula tira o limite', (await call('farmacia', 'PATCH', `/api/v1/inventory/${gado.id}`, { cota_diaria: null })).body?.cota_diaria === null);
    check('auditoria de descarte e cota', await comTenant(async (c) => (await c.query(
      `SELECT array_agg(DISTINCT action) AS a FROM audit_logs WHERE entity = 'inventory_item' AND entity_id = $1`, [gado.id])).rows[0].a.includes('cota_diaria')));
  }

  section('98e. Agenda multidisciplinar: jornada sequencial, consulta conjunta, tudo ou nada e cancelamento do grupo');
  {
    const comTenant = async <T>(f: (c: any) => Promise<T>) => {
      const c = await pool.connect();
      try { await c.query('BEGIN'); await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`); return await f(c); }
      finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
    };
    const diaDe = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    const dispJ = (cod: string, qs: Record<string, string | number>) =>
      call('recepcao', 'GET', `/api/v1/pathways/${cod}/availability?` + new URLSearchParams(Object.entries(qs).map(([k, v]) => [k, String(v)])));
    const agendaDoPaciente = (cpf: string) => comTenant(async (c) => (await c.query(
      `SELECT a.status::text, a.group_id FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE p.cpf = $1`, [cpf])).rows);

    const lista = await call('recepcao', 'GET', '/api/v1/pathways');
    check('jornadas cadastradas: sequencial (3 etapas) e conjunta (2)', lista.status === 200
          && lista.body.jornadas.some((j: any) => j.codigo === 'MAMA-1A' && j.modo === 'sequencial' && j.etapas.length === 3)
          && lista.body.jornadas.some((j: any) => j.codigo === 'CONJ-SUP' && j.modo === 'conjunta'), lista.body);
    check('bot não usa jornadas → 403', (await call('bot', 'GET', '/api/v1/pathways/MAMA-1A/availability?data_inicio=2030-01-01&data_fim=2030-01-02')).status === 403);

    const [di, df] = [weekday(15), weekday(28)];
    const d1 = (await dispJ('MAMA-1A', { data_inicio: di, data_fim: df, limite: 20 })).body;
    const ok3 = d1.opcoes?.length > 0 && d1.opcoes.every((o: any) => o.etapas.length === 3 && o.etapas.every((e: any, i: number) => {
      if (!i) return true;
      const espera = (Date.parse(e.inicio) - Date.parse(o.etapas[i - 1].fim)) / 60_000;
      return espera >= 0 && espera <= 30 && diaDe(e.inicio) === diaDe(o.etapas[0].inicio);
    }));
    check('sequencial: mastologia → nutrição → psico no mesmo dia, sem sobreposição e espera ≤ 30 min', ok3, d1.opcoes?.slice(0, 2));
    const opA = d1.opcoes[0], opB = d1.opcoes.find((o: any) => diaDe(o.inicio) !== diaDe(opA.inicio));

    check('etapas fora de ordem → 422', (await call('recepcao', 'POST', '/api/v1/pathways/MAMA-1A/appointments',
      { slot_tokens: [opA.etapas[1].slot_token, opA.etapas[0].slot_token, opA.etapas[2].slot_token], paciente: newPatient(4811), aceita_particular: true })).body?.erro?.codigo === 'JORNADA_FORA_DE_ORDEM');
    check('etapas de dias diferentes → 422', !opB || (await call('recepcao', 'POST', '/api/v1/pathways/MAMA-1A/appointments',
      { slot_tokens: [opA.etapas[0].slot_token, opB.etapas[1].slot_token, opB.etapas[2].slot_token], paciente: newPatient(4811), aceita_particular: true })).body?.erro?.codigo === 'JORNADA_HORARIOS_INCOMPATIVEIS');

    const pA = newPatient(4811);
    const ag = await call('recepcao', 'POST', '/api/v1/pathways/MAMA-1A/appointments', { slot_tokens: opA.etapas.map((e: any) => e.slot_token), paciente: pA, aceita_particular: true });
    check('jornada agendada: 3 agendamentos do mesmo grupo, um protocolo cada', ag.status === 201 && ag.body.agendamentos.length === 3
          && ag.body.agendamentos.every((a: any) => a.grupo_id === ag.body.id && a.status === 'agendado')
          && new Set(ag.body.agendamentos.map((a: any) => a.protocolo)).size === 3, ag.body);
    const d1b = (await dispJ('MAMA-1A', { data_inicio: di, data_fim: df, limite: 20 })).body;
    check('horário da mastologia usado sai das opções', !d1b.opcoes.some((o: any) => o.etapas[0].inicio === opA.etapas[0].inicio && o.etapas[0].profissional?.id === opA.etapas[0].profissional?.id));
    check('grupo consultável', (await call('farmacia', 'GET', `/api/v1/appointment-groups/${ag.body.id}`)).body?.jornada?.codigo === 'MAMA-1A');

    // Tudo ou nada: a 3ª etapa é ocupada antes; as duas primeiras não podem ficar.
    const opC = d1b.opcoes.find((o: any) => o.etapas[0].inicio !== opA.etapas[0].inicio && o.etapas[2].inicio !== opA.etapas[2].inicio)!;
    const ocupa = await call('recepcao', 'POST', '/api/v1/appointments', { slot_token: opC.etapas[2].slot_token, paciente: newPatient(4812), aceita_particular: true });
    const pB = newPatient(4813);
    const falha = await call('recepcao', 'POST', '/api/v1/pathways/MAMA-1A/appointments', { slot_tokens: opC.etapas.map((e: any) => e.slot_token), paciente: pB, aceita_particular: true });
    check('3ª etapa ocupada → 409 apontando a etapa, e nenhuma etapa fica agendada',
          ocupa.status === 201 && falha.status === 409 && falha.body?.erro?.codigo === 'SLOT_INDISPONIVEL' && /Etapa 3/.test(falha.body.erro.mensagem)
          && (await agendaDoPaciente(pB.cpf)).length === 0, [ocupa.body?.erro, falha.body]);

    // Consulta conjunta: nutrição e psico no mesmo horário, profissionais diferentes, mesmo paciente.
    const dc = (await dispJ('CONJ-SUP', { data_inicio: di, data_fim: df, limite: 10 })).body;
    check('conjunta: as etapas começam juntas, cada uma com um profissional',
          dc.opcoes?.length > 0 && dc.opcoes.every((o: any) => o.etapas.every((e: any) => e.inicio === o.inicio) && o.etapas[0].profissional.id !== o.etapas[1].profissional.id), dc.opcoes?.[0]);
    const pC = newPatient(4814);
    const cj = await call('recepcao', 'POST', '/api/v1/pathways/CONJ-SUP/appointments', { slot_tokens: dc.opcoes[0].etapas.map((e: any) => e.slot_token), paciente: pC, aceita_particular: true });
    check('conjunta agendada: o paciente pode estar nas duas etapas ao mesmo tempo', cj.status === 201 && cj.body.agendamentos.length === 2
          && cj.body.agendamentos[0].inicio === cj.body.agendamentos[1].inicio, cj.body);

    // Mas o conflito com outro agendamento do paciente continua valendo.
    const masto = (await avail('recepcao', { tipo: 'consulta', procedimento_codigo: '10101012-MAS1', data_inicio: di, data_fim: df, limite: 100 })).body.resultados[0].slots;
    const opD = dc.opcoes.find((o: any) => o.inicio !== dc.opcoes[0].inicio && masto.some((s: any) => s.inicio === o.inicio));
    const pD = newPatient(4815);
    const m1 = opD && await call('recepcao', 'POST', '/api/v1/appointments', { slot_token: masto.find((s: any) => s.inicio === opD.inicio).slot_token, paciente: pD, aceita_particular: true });
    const cjD = opD && await call('recepcao', 'POST', '/api/v1/pathways/CONJ-SUP/appointments', { slot_tokens: opD.etapas.map((e: any) => e.slot_token), paciente: pD, aceita_particular: true });
    check('paciente com outra consulta no horário → 409 PACIENTE_COM_CONFLITO', !!opD && m1.status === 201 && cjD.body?.erro?.codigo === 'PACIENTE_COM_CONFLITO', [opD?.inicio, m1?.body?.erro, cjD?.body]);

    // Reagendar a jornada inteira: as etapas antigas ficam 'reagendado' e apontam para as novas, no mesmo grupo.
    const livres = (await dispJ('MAMA-1A', { data_inicio: di, data_fim: df, limite: 20 })).body.opcoes;
    const opE = livres.find((o: any) => diaDe(o.inicio) !== diaDe(opA.inicio)) ?? livres[0];
    const reBad = await call('recepcao', 'POST', `/api/v1/appointment-groups/${ag.body.id}/reschedule`,
      { slot_tokens: [opE.etapas[0].slot_token, opE.etapas[2].slot_token, opE.etapas[1].slot_token], motivo: 'paciente pediu outro dia' });
    const grpAntes = (await call('recepcao', 'GET', `/api/v1/appointment-groups/${ag.body.id}`)).body;
    check('reagendar com etapas trocadas → 422 e a jornada fica como estava', reBad.body?.erro?.codigo === 'JORNADA_FORA_DE_ORDEM'
          && grpAntes.agendamentos.filter((a: any) => a.status === 'agendado').length === 3, reBad.body);
    const re = await call('recepcao', 'POST', `/api/v1/appointment-groups/${ag.body.id}/reschedule`,
      { slot_tokens: opE.etapas.map((e: any) => e.slot_token), motivo: 'paciente pediu outro dia' });
    const novos = re.body?.agendamentos?.filter((a: any) => a.status === 'agendado') ?? [];
    check('jornada reagendada: 3 etapas antigas reagendadas e 3 novas nos novos horários, mesmo grupo',
          re.status === 200 && re.body.agendamentos.filter((a: any) => a.status === 'reagendado').length === 3 && novos.length === 3
          && novos.map((a: any) => a.inicio).sort().join() === opE.etapas.map((e: any) => e.inicio).sort().join()
          && novos.every((a: any) => a.grupo_id === ag.body.id), re.body);
    const ligados = await comTenant(async (c) => (await c.query(
      `SELECT count(*)::int AS n FROM appointments n JOIN appointments o ON o.id = n.rescheduled_from
        WHERE n.group_id = $1 AND o.group_id = $1 AND o.status = 'reagendado' AND n.procedure_id = o.procedure_id`, [ag.body.id])).rows[0].n);
    check('cada etapa nova aponta para a antiga do mesmo procedimento', ligados === 3, ligados);
    const dLib = (await dispJ('MAMA-1A', { data_inicio: diaDe(opA.inicio), data_fim: diaDe(opA.inicio), limite: 50 })).body;
    check('os horários antigos voltam para a disponibilidade', dLib.opcoes.some((o: any) => o.etapas[0].inicio === opA.etapas[0].inicio));

    // Cancelar o grupo cancela todas as etapas ativas.
    const canc = await call('recepcao', 'POST', `/api/v1/appointment-groups/${ag.body.id}/cancel`, { motivo: 'paciente remarcou' });
    check('cancelar o grupo cancela as 3 etapas ativas', canc.status === 200 && canc.body.etapas_canceladas === 3
          && canc.body.agendamentos.every((a: any) => ['cancelado', 'reagendado'].includes(a.status)), canc.body);
    check('jornada cancelada não se reagenda → 409', (await call('recepcao', 'POST', `/api/v1/appointment-groups/${ag.body.id}/reschedule`,
      { slot_tokens: opE.etapas.map((e: any) => e.slot_token), motivo: 'de novo' })).body?.erro?.codigo === 'GRUPO_NAO_REAGENDAVEL');
    check('cancelar de novo → 409', (await call('recepcao', 'POST', `/api/v1/appointment-groups/${ag.body.id}/cancel`, { motivo: 'de novo' })).body?.erro?.codigo === 'GRUPO_SEM_ETAPA_ATIVA');

    // Cadastro pelo admin.
    check('recepção não cria jornada → 403', (await call('recepcao', 'POST', '/api/v1/pathways', { codigo: 'X-1', nome: 'Teste', modo: 'sequencial', etapas: ['10101012-ONC1', '50000187-NUT'] })).status === 403);
    check('conjunta com exame → 422', (await call('admin', 'POST', '/api/v1/pathways', { codigo: 'X-2', nome: 'Inválida', modo: 'conjunta', etapas: ['10101012-ONC1', '41001095-TC'] })).body?.erro?.codigo === 'ETAPA_INVALIDA');
    const nova = await call('admin', 'POST', '/api/v1/pathways', { codigo: 'ONC-1A', nome: 'Primeira consulta oncológica com nutrição', modo: 'sequencial', intervalo_max_min: 60, etapas: ['10101012-ONC1', '50000187-NUT'] });
    check('admin cria jornada sequencial', nova.status === 201 && nova.body.etapas.length === 2 && nova.body.intervalo_max_min === 60, nova.body);
    check('código repetido → 409', (await call('admin', 'POST', '/api/v1/pathways', { codigo: 'ONC-1A', nome: 'De novo', modo: 'sequencial', etapas: ['10101012-ONC1', '50000187-NUT'] })).status === 409);
    await call('admin', 'PATCH', `/api/v1/pathways/${nova.body.id}`, { ativo: false });
    check('jornada desativada some da disponibilidade → 404', (await dispJ('ONC-1A', { data_inicio: di, data_fim: df })).status === 404);
  }

  section('98f. FHIR R4 somente leitura: metadata, Patient, Practitioner, Location, Schedule, Slot e Appointment');
  {
    const fk = (await call('admin', 'POST', '/api/v1/api-keys', { nome: 'Prontuário (FHIR)', papel: 'integracao_fhir', validade_dias: 30 })).body;
    const F = async (path: string, key: string | null = fk?.chave, method = 'GET') => {
      const r = await fetch(BASE + '/fhir/R4' + path, { method, headers: key ? { authorization: `Bearer ${key}` } : {} });
      return { status: r.status, ct: r.headers.get('content-type') ?? '', body: await r.json().catch(() => null) as any };
    };
    check('admin cria chave de integração FHIR (prefixo fhir)', /^ls_fhir[a-f0-9]{6}_/.test(fk?.chave ?? ''), fk);
    const meta = await F('/metadata', null);
    check('metadata público: CapabilityStatement 4.0.1 em application/fhir+json', meta.status === 200 && meta.ct.startsWith('application/fhir+json')
          && meta.body?.fhirVersion === '4.0.1' && meta.body.rest[0].resource.some((r: any) => r.type === 'Slot'), meta.body);
    const sem = await F('/Patient?name=Maria', null);
    check('sem credencial → 401 OperationOutcome', sem.status === 401 && sem.body?.resourceType === 'OperationOutcome' && sem.body.issue[0].code === 'login', sem.body);
    check('chave FHIR não usa a API do backoffice → 403', (await fetch(BASE + '/api/v1/appointments/patient?cpf=52998224725', { headers: { authorization: `Bearer ${fk.chave}` } })).status === 403);
    check('farmácia não lê FHIR → 403', (await F('/Location', KEYS.farmacia)).status === 403);

    const pac = await F('/Patient?identifier=' + encodeURIComponent('http://rnds.saude.gov.br/fhir/r4/NamingSystem/cpf|52998224725'));
    const maria = pac.body?.entry?.[0]?.resource;
    check('Patient por CPF (busca pelo hash): Maria, com CPF, prontuário e telefone', pac.status === 200 && pac.body.resourceType === 'Bundle'
          && pac.body.total === 1 && maria?.name?.[0]?.text?.startsWith('Maria') && maria.identifier.some((i: any) => i.value === '52998224725')
          && maria.telecom.some((t: any) => t.value === MARIA), pac.body);
    check('Patient/:id lê o mesmo recurso', (await F(`/Patient/${maria?.id}`)).body?.id === maria?.id);
    const nf = await F('/Patient/00000000-0000-4000-8000-000000000000');
    check('Patient inexistente → 404 not-found', nf.status === 404 && nf.body?.issue?.[0]?.code === 'not-found', nf.body);
    check('busca de Patient sem filtro → 400', (await F('/Patient')).status === 400);
    check('isolamento: a mesma paciente no outro hospital (mesmo CPF) não aparece nem por id', pac.body?.total === 1
          && (await F('/Patient/90000000-0000-4000-8000-000000000101')).status === 404);

    const carla = (await F('/Practitioner?name=Carla')).body?.entry?.[0]?.resource;
    check('Practitioner por nome, com conselho', carla?.name?.[0]?.text === 'Dra. Carla Mendes' && carla.identifier.some((i: any) => i.value === 'CRM-SP 100003'), carla);
    const locs = (await F('/Location')).body;
    check('Location lista as salas', locs?.total >= 10 && locs.entry.every((e: any) => e.resource.resourceType === 'Location'), locs?.total);
    const sch = (await F(`/Schedule?actor=Practitioner/${carla.id}`)).body;
    const agenda = sch?.entry?.[0]?.resource;
    check('Schedule do profissional com a grade da semana', sch?.total === 1 && agenda.id === `prof-${carla.id}` && /seg 08:00-12:00/.test(agenda.comment), agenda);
    check('agendas de sala (exames) também aparecem', (await F('/Schedule?_count=200')).body?.entry?.some((e: any) => e.resource.id.startsWith('sala-')));

    // Slot: agenda uma mastologia e vê a célula ficar ocupada.
    const dia = weekday(35, [1, 3, 5]);
    const ms = (await avail('recepcao', { tipo: 'consulta', procedimento_codigo: '10101012-MAS1', data_inicio: dia, data_fim: dia, limite: 3 })).body.resultados[0].slots;
    const bk = await call('recepcao', 'POST', '/api/v1/appointments', { slot_token: ms[1].slot_token, paciente: newPatient(4821), aceita_particular: true });
    const fim = new Date(Date.parse(dia) + 86_400_000).toISOString().slice(0, 10);
    const sl = (await F(`/Slot?schedule=Schedule/prof-${carla.id}&start=ge${dia}&start=lt${fim}`)).body;
    const cel = sl?.entry?.map((e: any) => e.resource) ?? [];
    check('Slot: grade do dia com a célula agendada ocupada e as outras livres', bk.status === 201 && cel.length === 8
          && cel.find((s: any) => s.start === ms[1].inicio)?.status === 'busy' && cel.find((s: any) => s.start === ms[0].inicio)?.status === 'free', cel.map((s: any) => [s.start, s.status]));
    check('Slot?status=free filtra', (await F(`/Slot?schedule=Schedule/prof-${carla.id}&start=ge${dia}&start=lt${fim}&status=free`)).body?.total === 7);
    check('Slot sem intervalo → 400', (await F(`/Slot?schedule=Schedule/prof-${carla.id}`)).status === 400);

    // Appointment
    const ap = (await F(`/Appointment?identifier=${bk.body.protocolo}`)).body?.entry?.[0]?.resource;
    check('Appointment pelo protocolo: booked, procedimento, paciente, profissional e sala', ap?.status === 'booked' && ap.start === ms[1].inicio
          && ap.serviceType[0].coding[0].code === '10101012-MAS1' && ap.participant.length === 3
          && ap.participant.some((p: any) => p.actor.reference === `Practitioner/${carla.id}`), ap);
    const doDia = (await F(`/Appointment?practitioner=${carla.id}&date=${dia}`)).body;
    check('Appointment por profissional e dia (fuso do hospital)', doDia?.total === 1 && doDia.entry[0].resource.id === ap.id, doDia?.total);
    const daMaria = (await F(`/Appointment?patient=Patient/${maria.id}&_count=1`)).body;
    check('paginação: total, 1 por página e link next', daMaria?.total > 1 && daMaria.entry.length === 1 && daMaria.link.some((l: any) => l.relation === 'next'), daMaria?.link);
    const prox = daMaria.link.find((l: any) => l.relation === 'next').url.replace(/^https?:\/\/[^/]+\/fhir\/R4/, '');
    const pag2 = (await F(prox)).body;
    check('página seguinte traz outro agendamento', pag2?.entry?.[0]?.resource?.id && pag2.entry[0].resource.id !== daMaria.entry[0].resource.id);
    await call('recepcao', 'PATCH', `/api/v1/appointments/${bk.body.id}/cancel`, { motivo: 'teste FHIR' });
    const canc = (await F(`/Appointment?identifier=${bk.body.protocolo}&status=cancelled`)).body;
    check('cancelado aparece como cancelled, com motivo', canc?.total === 1 && canc.entry[0].resource.cancelationReason?.text === 'teste FHIR', canc);
    check('data inválida → 400', (await F('/Appointment?date=ontem')).status === 400);
    const esc = await F('/Patient', fk.chave, 'POST');
    check('escrita → 405 (somente leitura)', esc.status === 405 && esc.body?.issue?.[0]?.code === 'not-supported', esc.body);
  }

  section('98g. Login pelo provedor do hospital (OIDC): descoberta, PKCE, id_token assinado, vínculo do sub e senha bloqueada');
  {
    const http = await import('node:http');
    const nc = await import('node:crypto');
    const { privateKey, publicKey } = nc.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const outra = nc.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;   // assina tokens "falsos"
    const jwk = { ...(publicKey.export({ format: 'jwk' }) as object), kid: 'k1', use: 'sig', alg: 'RS256' };
    const codes = new Map<string, any>();
    const P: { sub: string; email?: string; tamper?: 'nonce' | 'sig' | 'aud' | 'unverified'; tokenCalls: number; lastAuth?: URLSearchParams } = { sub: 'sub-enf-1', tokenCalls: 0 };
    const assinar = (claims: object, key = privateKey) => {
      const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const hp = `${enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${enc(claims)}`;
      return `${hp}.${nc.sign('sha256', Buffer.from(hp), key).toString('base64url')}`;
    };
    const idp = http.createServer(async (req, res) => {
      const u = new URL(req.url!, ISS);
      const j = (code: number, o: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/.well-known/openid-configuration')
        return j(200, { issuer: ISS, authorization_endpoint: `${ISS}/authorize`, token_endpoint: `${ISS}/token`, jwks_uri: `${ISS}/jwks` });
      if (u.pathname === '/jwks') return j(200, { keys: [jwk] });
      if (u.pathname === '/authorize') {
        P.lastAuth = u.searchParams;
        const code = nc.randomBytes(12).toString('hex');
        codes.set(code, { nonce: u.searchParams.get('nonce'), challenge: u.searchParams.get('code_challenge'), redirect: u.searchParams.get('redirect_uri'),
                          email: P.email ?? u.searchParams.get('login_hint'), sub: P.sub });
        res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${u.searchParams.get('state')}` }); return res.end();
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        P.tokenCalls++;
        let raw = ''; for await (const c of req) raw += c;
        const f = new URLSearchParams(raw);
        const c = codes.get(f.get('code') ?? ''); codes.delete(f.get('code') ?? '');
        if (!c || f.get('client_secret') !== 'segredo-oidc' || f.get('client_id') !== 'ligasystem-e2e' || f.get('redirect_uri') !== c.redirect
            || nc.createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') !== c.challenge)
          return j(400, { error: 'invalid_grant' });
        const agora = Math.floor(Date.now() / 1000);
        const claims: any = { iss: ISS, aud: P.tamper === 'aud' ? 'outro-app' : 'ligasystem-e2e', sub: c.sub, email: c.email,
                              email_verified: P.tamper !== 'unverified', nonce: P.tamper === 'nonce' ? 'x' : c.nonce, iat: agora, exp: agora + 300 };
        return j(200, { access_token: 'at', token_type: 'Bearer', id_token: assinar(claims, P.tamper === 'sig' ? outra : privateKey) });
      }
      j(404, {});
    });
    await new Promise<void>((r) => idp.listen(0, '127.0.0.1', r));
    const ISS = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    const go = async (url: string) => {     // segue os redirecionamentos até voltar ao painel (/#...)
      for (let i = 0; i < 4; i++) {
        const r = await fetch(url.startsWith('/') ? BASE + url : url, { redirect: 'manual' });
        const loc = r.headers.get('location') ?? '';
        if (loc.startsWith('/#')) return Object.fromEntries(new URLSearchParams(loc.slice(2)));
        url = loc;
      }
      return {};
    };
    const R = async (method: string, path: string, body?: unknown, token?: string) => {
      const r = await fetch(BASE + path, { method, body: body ? JSON.stringify(body) : undefined,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } });
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };

    const enf = (await call('admin', 'POST', '/api/v1/users', { nome: 'Enf. Lúcia SSO', email: 'lucia@hsp-sso.test', papel: 'recepcao' })).body;
    const ini = await call('admin', 'GET', '/api/v1/sso');
    check('GET /sso sem configuração: desligado, com a redirect_uri para registrar no provedor', ini.status === 200 && ini.body.configurado === false
          && ini.body.redirect_uri.endsWith('/api/v1/auth/sso/callback'), ini.body);
    check('recepção não configura SSO → 403', (await call('recepcao', 'GET', '/api/v1/sso')).status === 403);
    const cfg = { emissor: ISS, client_id: 'ligasystem-e2e', client_secret: 'segredo-oidc', dominios: ['HSP-SSO.test'], ativo: true };
    check('emissor que não responde → 502 ao ligar', (await call('admin', 'PUT', '/api/v1/sso', { ...cfg, emissor: 'http://127.0.0.1:9' })).status === 502);
    const cli2 = await pool.connect();
    await cli2.query('BEGIN'); await cli2.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
    await cli2.query(`INSERT INTO tenant_sso (tenant_id, issuer, client_id, domains, enabled) VALUES (current_tenant(), $1, 'x', '{onco-vida.test}', true)`, [ISS]);
    await cli2.query('COMMIT'); cli2.release();
    check('domínio de outro hospital → 409', (await call('admin', 'PUT', '/api/v1/sso', { ...cfg, dominios: ['onco-vida.test'] })).body?.erro?.codigo === 'SSO_DOMINIO_EM_USO');
    const sv = await call('admin', 'PUT', '/api/v1/sso', cfg);
    check('admin liga o SSO: domínio em minúsculas, segredo nunca volta', sv.status === 200 && sv.body.ativo && sv.body.dominios[0] === 'hsp-sso.test'
          && sv.body.segredo_definido === true && !JSON.stringify(sv.body).includes('segredo-oidc'), sv.body);
    const cli3 = await pool.connect();
    await cli3.query('BEGIN'); await cli3.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
    const enc = (await cli3.query(`SELECT client_secret_enc FROM tenant_sso`)).rows[0]?.client_secret_enc;
    await cli3.query('ROLLBACK'); cli3.release();
    check('segredo do cliente guardado cifrado', !!enc && !enc.toString('latin1').includes('segredo-oidc'));

    const disc = await R('POST', '/api/v1/auth/sso/discover', { email: 'Lucia@HSP-SSO.test' });
    check('descoberta pelo e-mail aponta o hospital certo', disc.body?.sso === true && disc.body.url.includes('t=10000000-0000-4000-8000-000000000001'), disc.body);
    check('domínio sem SSO → sso:false', (await R('POST', '/api/v1/auth/sso/discover', { email: 'x@gmail.com' })).body?.sso === false);

    const ok = await go(disc.body.url);
    check('fluxo completo: provedor recebe PKCE S256, nonce e login_hint; volta com token de sessão', /^lss_[A-Za-z0-9]{43}$/.test(ok.sso ?? '')
          && P.lastAuth?.get('code_challenge_method') === 'S256' && P.lastAuth.get('scope') === 'openid email profile'
          && P.lastAuth.get('login_hint') === 'lucia@hsp-sso.test', ok);
    const me = await R('GET', '/api/v1/me', undefined, ok.sso);
    check('a sessão aberta pelo SSO é a da usuária nominal', me.status === 200 && me.body?.nome === 'Enf. Lúcia SSO' && me.body.papel === 'recepcao', me.body);
    check('sessão do SSO não cai na troca da senha provisória (a pessoa nunca a viu)', me.body?.troca_senha_obrigatoria === false
          && (await R('GET', '/api/v1/catalog', undefined, ok.sso)).status === 200, me.body);
    const lu = (await call('admin', 'GET', '/api/v1/users')).body.usuarios.find((u: any) => u.id === enf.usuario.id);
    check('primeiro login vincula a identidade do provedor (sub)', lu?.sso_vinculado === true, lu);

    // repetir o mesmo state não funciona
    const s1 = await fetch(BASE + disc.body.url, { redirect: 'manual' });
    const a1 = await fetch(s1.headers.get('location')!, { redirect: 'manual' });
    const cb = a1.headers.get('location')!;
    const r1 = await go(cb);
    const r2 = await go(cb.replace(/code=[^&]+/, 'code=outro'));
    check('state só vale uma vez', !!r1.sso && /expirado ou já usado/.test(r2.sso_erro ?? ''), [r1, r2]);

    P.sub = 'sub-intruso';
    check('outra identidade do provedor com o mesmo e-mail é recusada', /outra identidade|Não há usuário/.test((await go(disc.body.url)).sso_erro ?? ''));
    check('admin desfaz o vínculo e o novo sub entra', (await call('admin', 'DELETE', `/api/v1/users/${enf.usuario.id}/sso`)).status === 200
          && !!(await go(disc.body.url)).sso);
    P.sub = 'sub-enf-1';
    await call('admin', 'DELETE', `/api/v1/users/${enf.usuario.id}/sso`);

    P.tamper = 'nonce'; const e1 = await go(disc.body.url);
    P.tamper = 'sig'; const e2 = await go(disc.body.url);
    P.tamper = 'aud'; const e3 = await go(disc.body.url);
    P.tamper = 'unverified'; const e4 = await go(disc.body.url);
    P.tamper = undefined;
    check('id_token com nonce, assinatura ou audiência errados, ou e-mail não verificado, é recusado',
          /nonce/.test(e1.sso_erro) && /Assinatura|Chave/.test(e2.sso_erro) && /outro cliente/.test(e3.sso_erro) && /verificado/.test(e4.sso_erro) && !e1.sso && !e2.sso, [e1, e2, e3, e4]);
    P.email = 'alguem@gmail.com';
    check('e-mail fora dos domínios do hospital é recusado', /não é de um domínio/.test((await go(disc.body.url)).sso_erro ?? ''));
    P.email = 'ninguem@hsp-sso.test';
    check('e-mail do domínio sem usuário cadastrado → não cria conta', /Não há usuário ativo/.test((await go(disc.body.url)).sso_erro ?? ''));
    P.email = undefined;
    check('provedor recusou (error=access_denied) → mensagem no painel', !!(await go('/api/v1/auth/sso/callback?error=access_denied')).sso_erro);
    check('start de hospital sem SSO → erro no painel', !!(await go('/api/v1/auth/sso/start?t=00000000-0000-4000-8000-000000000000')).sso_erro);

    // senha ainda funciona até o admin exigir SSO
    const rp = (await call('admin', 'POST', `/api/v1/users/${enf.usuario.id}/reset-password`)).body;
    check('sem "exigir SSO", a senha continua valendo', (await R('POST', '/api/v1/auth/login', { email: 'lucia@hsp-sso.test', senha: rp.senha_provisoria })).status === 200);
    await call('admin', 'PUT', '/api/v1/sso', { ...cfg, client_secret: undefined, exigir_sso: true });
    const bl = await R('POST', '/api/v1/auth/login', { email: 'lucia@hsp-sso.test', senha: rp.senha_provisoria });
    check('com "exigir SSO", senha de não-admin → 403 SSO_OBRIGATORIO', bl.status === 403 && bl.body?.erro?.codigo === 'SSO_OBRIGATORIO', bl.body);
    check('trocar a config sem mandar o segredo mantém o segredo (login ainda funciona)', !!(await go(disc.body.url)).sso);
    const adm = (await call('admin', 'POST', '/api/v1/users', { nome: 'Admin SSO', email: 'adm@hsp-sso.test', papel: 'admin' })).body;
    check('admin mantém a senha (acesso de emergência se o provedor cair)',
          (await R('POST', '/api/v1/auth/login', { email: 'adm@hsp-sso.test', senha: adm.senha_provisoria })).status === 200);
    const au = await call('admin', 'GET', '/api/v1/audit?entidade_id=10000000-0000-4000-8000-000000000001');
    check('configuração auditada sem o segredo', au.body?.eventos?.some((e: any) => e.acao === 'sso_configurado') && !JSON.stringify(au.body).includes('segredo-oidc'), au.body?.eventos?.length);
    await call('admin', 'PUT', '/api/v1/sso', { ...cfg, client_secret: undefined, ativo: false });
    check('desligado: descoberta some e a senha volta a valer', (await R('POST', '/api/v1/auth/sso/discover', { email: 'lucia@hsp-sso.test' })).body?.sso === false
          && (await R('POST', '/api/v1/auth/login', { email: 'lucia@hsp-sso.test', senha: rp.senha_provisoria })).status === 200);
    idp.close();
  }

  section('98h. TISS 4.03.00: guia SP/SADT validada no XSD da ANS, pendências, hash do epílogo e resposta da operadora');
  {
    const { execFileSync } = await import('node:child_process');
    const fs = await import('node:fs');
    const nc = await import('node:crypto');
    const { CODIGOS_GLOSA } = await import('../src/lib/tissDominios.js');
    const XSD = 'docs/tiss/schemas-4.03.00/tissV4_03_00.xsd';
    const xsdOk = (xml: Buffer | string) => {
      const f = `/tmp/tiss-e2e-${process.pid}.xml`; fs.writeFileSync(f, xml);
      try { execFileSync('xmllint', ['--noout', '--schema', XSD, f], { stdio: 'pipe' }); return 'ok'; }
      catch (e: any) { return String(e.stderr ?? e.message).slice(0, 600); }
    };
    // hash calculado à parte: texto de cabecalho + corpo, sem tags, em ISO-8859-1
    const hashDe = (xml: string) => {
      const m = xml.match(/<ans:cabecalho>[\s\S]*<\/ans:(prestadorParaOperadora|operadoraParaPrestador)>/)![0];
      const t = m.replace(/>\s+</g, '><').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      return nc.createHash('md5').update(Buffer.from(t, 'latin1')).digest('hex');
    };
    const q1 = async (sql: string, params: unknown[] = []) => {
      const c = await pool.connect();
      try { await c.query('BEGIN'); await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000001', true)`);
            const r = await c.query(sql, params); await c.query('COMMIT'); return r.rows; } finally { c.release(); }
    };

    // RM (exame sem profissional) para a Maria, Unimed Nacional: exige autorização
    const dRm = weekday(45, [1, 2, 3, 4, 5]);
    const rmSlots = (await avail('recepcao', { tipo: 'exame', procedimento_codigo: '41101227-RM', telefone: MARIA, data_inicio: dRm, data_fim: weekday(55), limite: 3 })).body?.resultados?.[0]?.slots;
    const rm = await call('recepcao', 'POST', '/api/v1/appointments', { slot_token: rmSlots?.[0]?.slot_token, paciente: { telefone: MARIA } });
    check('RM da Maria (Unimed) agendada com autorização pendente', rm.status === 201 && rm.body?.financeiro?.status === 'pendente_autorizacao', rm.body);

    check('farmácia não acessa TISS → 403', (await call('farmacia', 'GET', '/api/v1/tiss/guias')).status === 403);
    const pd = await call('faturamento', 'GET', '/api/v1/tiss/pendentes');
    const itRm = pd.body?.atendimentos?.find((a: any) => a.agendamento_id === rm.body?.id);
    const campos = (itRm?.pendencias ?? []).map((p: any) => p.campo);
    check('pendentes lista a RM com o que falta: CNES do hospital e médico solicitante', campos.includes('hospital.cnes') && campos.includes('solicitante') && !campos.includes('convenio.ans'), itRm);
    const sem = await call('faturamento', 'POST', '/api/v1/tiss/guias', { agendamento_id: rm.body?.id });
    check('gerar com pendência → 422 TISS_PENDENCIAS com a lista', sem.status === 422 && sem.body?.erro?.codigo === 'TISS_PENDENCIAS'
          && sem.body.erro.detalhes.some((d: any) => d.campo === 'hospital.cnes'), sem.body);
    check('recepção não configura o CNES → 403', (await call('recepcao', 'PUT', '/api/v1/tiss/config', { cnes: '2077485', uf: 'SP' })).status === 403);
    check('CNES inválido → 400', (await call('admin', 'PUT', '/api/v1/tiss/config', { cnes: '123', uf: 'SP' })).status === 400);
    const cfg = await call('admin', 'PUT', '/api/v1/tiss/config', { cnes: '2077485', uf: 'sp' });
    check('admin cadastra CNES e UF', cfg.status === 200 && cfg.body.cnes === '2077485' && cfg.body.uf === 'SP' && cfg.body.versao === '4.03.00', cfg.body);

    const sol = { nome: 'Dr. Solicitante Externo', conselho: 'CRM', numero: '123456', uf: 'SP', cbo: '225121' };
    const cboRuim = await call('faturamento', 'POST', '/api/v1/tiss/guias', { agendamento_id: rm.body?.id, solicitante: { ...sol, cbo: '123456' } });
    check('CBO fora da tabela do TISS → pendência', cboRuim.body?.erro?.detalhes?.some((d: any) => d.campo === 'solicitante.cbo'), cboRuim.body);
    const g1 = await call('faturamento', 'POST', '/api/v1/tiss/guias', { agendamento_id: rm.body?.id, solicitante: sol, indicacao_clinica: 'Estadiamento de neoplasia de mama' });
    check('guia gerada: número do prestador sequencial, status gerada', g1.status === 201 && /^\d{8}$/.test(g1.body?.numero) && g1.body.status === 'gerada', g1.body);
    const x1 = await fetch(BASE + g1.body.xml_url, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
    const bin = Buffer.from(await x1.arrayBuffer()), xml1 = bin.toString('latin1');
    check('XML em ISO-8859-1, para baixar', /iso-8859-1/i.test(x1.headers.get('content-type') ?? '') && /attachment; filename="guia-spsadt-\d{8}\.xml"/.test(x1.headers.get('content-disposition') ?? ''), [x1.headers.get('content-type'), x1.headers.get('content-disposition')]);
    check('XML válido no XSD oficial do TISS 4.03.00 (xmllint)', xsdOk(bin) === 'ok', xsdOk(bin));
    check('hash do epílogo confere (MD5 do conteúdo, ISO-8859-1)', xml1.includes(`<ans:hash>${hashDe(xml1)}</ans:hash>`) && g1.body.hash === hashDe(xml1));
    check('XML traz ANS da Unimed, carteirinha, CNES, TUSS 41101227 e o solicitante (CRM=06, SP=35)',
          xml1.includes('<ans:registroANS>343889</ans:registroANS>') && xml1.includes('<ans:numeroCarteira>0 994 000012345678 0</ans:numeroCarteira>')
          && xml1.includes('<ans:CNES>2077485</ans:CNES>') && xml1.includes('<ans:codigoProcedimento>41101227</ans:codigoProcedimento>')
          && xml1.includes('<ans:conselhoProfissional>06</ans:conselhoProfissional>') && xml1.includes('<ans:UF>35</ans:UF>')
          && xml1.includes('<ans:cnpjContratado>11222333000181</ans:cnpjContratado>'));
    const fin1 = (await q1(`SELECT guide_number FROM financial_records WHERE appointment_id = $1`, [rm.body.id]))[0];
    check('o número da guia vai para o financeiro do atendimento', fin1?.guide_number === g1.body.numero, fin1);
    const g1b = await call('faturamento', 'POST', '/api/v1/tiss/guias', { agendamento_id: rm.body?.id, solicitante: { ...sol, nome: 'Dr. Solicitante Corrigido' } });
    check('gerar de novo (dado corrigido) mantém o número e troca o XML', g1b.status === 201 && g1b.body.numero === g1.body.numero && g1b.body.hash !== g1.body.hash);

    // consulta com profissional do hospital: conselho e CBO vêm do cadastro
    const uni = (await q1(`SELECT i.id, p.plan_id FROM insurers i JOIN patients p ON p.insurer_id = i.id WHERE i.name = 'Unimed' AND p.name LIKE 'João%'`))[0];
    const onc = (await q1(`SELECT id FROM procedures WHERE code = '10101012-ONC1'`))[0];
    const ana = (await q1(`SELECT id FROM professionals WHERE name = 'Dra. Ana Souza'`))[0];
    await call('faturamento', 'PUT', `/api/v1/insurers/${uni.id}/coverage`, { plano_id: uni.plan_id, regras: [{ procedimento_id: onc.id, coberto: true, exige_autorizacao: true }] });
    check('código do prestador na operadora no cadastro do convênio', (await call('faturamento', 'PATCH', `/api/v1/insurers/${uni.id}`, { codigo_prestador: 'HOSP-778' })).body?.codigo_prestador === 'HOSP-778');
    const onSlots = (await avail('recepcao', { tipo: 'consulta', procedimento_codigo: '10101012-ONC1', telefone: JOAO, profissional_id: ana.id, data_inicio: weekday(40), data_fim: weekday(60), limite: 2 })).body?.resultados?.[0]?.slots;
    const on = await call('recepcao', 'POST', '/api/v1/appointments', { slot_token: onSlots?.[0]?.slot_token, paciente: { telefone: JOAO } });
    check('consulta do João com a Dra. Ana, autorização pendente', on.status === 201 && on.body?.financeiro?.status === 'pendente_autorizacao', on.body);
    const g2 = await call('recepcao', 'POST', '/api/v1/tiss/guias', { agendamento_id: on.body?.id, carater: 'urgencia' });
    const x2 = await (await fetch(BASE + g2.body?.xml_url, { headers: { authorization: `Bearer ${KEYS.recepcao}` } })).arrayBuffer();
    const xml2 = Buffer.from(x2).toString('latin1');
    check('guia com o profissional do cadastro (CRM-SP 100001, CBO 225121) e o código do prestador; válida no XSD',
          g2.status === 201 && Number(g2.body.numero) === Number(g1.body.numero) + 1 && xsdOk(Buffer.from(x2)) === 'ok'
          && xml2.includes('<ans:numeroConselhoProfissional>100001</ans:numeroConselhoProfissional>') && xml2.includes('<ans:CBOS>225121</ans:CBOS>')
          && xml2.includes('<ans:codigoPrestadorNaOperadora>HOSP-778</ans:codigoPrestadorNaOperadora>') && xml2.includes('<ans:caraterAtendimento>2</ans:caraterAtendimento>'),
          [g2.body, xsdOk(Buffer.from(x2))]);

    // resposta da operadora
    const resposta = (o: { guia: string; status: string; senha?: string; numOp?: string; validade?: string; glosas?: string[]; erro?: string; hash?: string }) => {
      const corpo = o.erro
        ? `<ans:mensagemErro><ans:codigoGlosa>${o.erro}</ans:codigoGlosa><ans:descricaoGlosa>Beneficiário não identificado</ans:descricaoGlosa></ans:mensagemErro>`
        : `<ans:autorizacaoServico>
        <ans:dadosAutorizacao><ans:numeroGuiaPrestador>${o.guia}</ans:numeroGuiaPrestador>${o.numOp ? `<ans:numeroGuiaOperadora>${o.numOp}</ans:numeroGuiaOperadora>` : ''}
          <ans:dataAutorizacao>2026-12-09</ans:dataAutorizacao>${o.senha ? `<ans:senha>${o.senha}</ans:senha>` : ''}${o.validade ? `<ans:dataValidadeSenha>${o.validade}</ans:dataValidadeSenha>` : ''}</ans:dadosAutorizacao>
        <ans:tipoEtapaAutorizacao>1</ans:tipoEtapaAutorizacao>
        <ans:dadosBeneficiario><ans:numeroCarteira>0 994 000012345678 0</ans:numeroCarteira><ans:atendimentoRN>N</ans:atendimentoRN></ans:dadosBeneficiario>
        <ans:nomeBeneficiario>Maria Aparecida da Silva</ans:nomeBeneficiario>
        <ans:statusSolicitacao>${o.status}</ans:statusSolicitacao>${o.glosas ? `<ans:motivosNegativa>${o.glosas.map((g) => `<ans:codigoGlosa>${g}</ans:codigoGlosa>`).join('')}</ans:motivosNegativa>` : ''}
        <ans:observacao>Análise &amp; parecer da auditoria médica</ans:observacao>
      </ans:autorizacaoServico>`;
      let xml = `<?xml version="1.0" encoding="ISO-8859-1"?>
<ans:mensagemTISS xmlns:ans="http://www.ans.gov.br/padroes/tiss/schemas">
  <ans:cabecalho>
    <ans:identificacaoTransacao><ans:tipoTransacao>RESPOSTA_SOLICITACAO</ans:tipoTransacao><ans:sequencialTransacao>9001</ans:sequencialTransacao>
      <ans:dataRegistroTransacao>2026-12-09</ans:dataRegistroTransacao><ans:horaRegistroTransacao>10:15:00</ans:horaRegistroTransacao></ans:identificacaoTransacao>
    <ans:origem><ans:registroANS>343889</ans:registroANS></ans:origem>
    <ans:destino><ans:identificacaoPrestador><ans:CNPJ>11222333000181</ans:CNPJ></ans:identificacaoPrestador></ans:destino>
    <ans:Padrao>4.03.00</ans:Padrao>
  </ans:cabecalho>
  <ans:operadoraParaPrestador><ans:autorizacaoServicos>${corpo}</ans:autorizacaoServicos></ans:operadoraParaPrestador>
  <ans:epilogo><ans:hash>HASH</ans:hash></ans:epilogo>
</ans:mensagemTISS>`;
      return xml.replace('HASH', o.hash ?? hashDe(xml));
    };
    const r1 = resposta({ guia: g1.body.numero, status: '1', senha: 'SNH778899', numOp: 'OP-2026-555', validade: '2027-01-08' });
    check('resposta de teste também é válida no XSD (a fixture é realista)', xsdOk(r1) === 'ok', xsdOk(r1));
    const im = await call('faturamento', 'POST', '/api/v1/tiss/respostas', { xml: r1 });
    check('resposta "autorizado" importada: guia autorizada e atendimento autorizado com a senha',
          im.status === 200 && im.body.guia.status === 'autorizada' && im.body.guia.senha === 'SNH778899' && im.body.guia.numero_operadora === 'OP-2026-555'
          && im.body.avisos.length === 0, im.body);
    const fin2 = (await q1(`SELECT status, authorization_number, guide_number, to_char(authorization_valid_until,'YYYY-MM-DD') AS v FROM financial_records WHERE appointment_id = $1`, [rm.body.id]))[0];
    check('financeiro: autorizado, senha, número da operadora e validade', fin2?.status === 'autorizado' && fin2.authorization_number === 'SNH778899'
          && fin2.guide_number === 'OP-2026-555' && fin2.v === '2027-01-08', fin2);
    const au = await call('admin', 'GET', `/api/v1/audit?entidade_id=${g1.body.id}`);
    check('auditoria: guia gerada, regerada e resposta importada', ['guia_gerada', 'guia_regerada', 'resposta_importada'].every((a) => au.body?.eventos?.some((e: any) => e.acao === a)), au.body?.eventos?.map((e: any) => e.acao));
    check('gerar de novo guia já respondida → 422', (await call('faturamento', 'POST', '/api/v1/tiss/guias', { agendamento_id: rm.body.id, solicitante: sol })).status === 422);

    const glosa = [...CODIGOS_GLOSA][0];
    check('códigos de glosa do domínio: todos com 4 dígitos (só as enumerações do dm_tipoGlosa)', [...CODIGOS_GLOSA].every((c) => /^\d{4}$/.test(c)) && CODIGOS_GLOSA.size === 768, CODIGOS_GLOSA.size);
    const neg = await call('faturamento', 'POST', '/api/v1/tiss/respostas', { xml: resposta({ guia: g2.body.numero, status: '3', glosas: [glosa] }) });
    check('resposta "negado" com código de glosa: atendimento negado com o motivo', neg.body?.guia?.status === 'negada' && neg.body.guia.negativas[0] === glosa
          && neg.body.atendimento?.financeiro?.status === 'negado', neg.body);
    check('não troca uma resposta final por outra → 409', (await call('faturamento', 'POST', '/api/v1/tiss/respostas',
          { xml: resposta({ guia: g2.body.numero, status: '1', senha: 'X1' }) })).body?.erro?.codigo === 'TISS_JA_RESPONDIDA');
    const adulterada = await call('faturamento', 'POST', '/api/v1/tiss/respostas',
          { xml: resposta({ guia: g1.body.numero, status: '1', senha: 'SNH778899', numOp: 'OP-2026-555', validade: '2027-01-08', hash: '0'.repeat(32) }) });
    check('hash do epílogo que não confere → aviso', adulterada.status === 200 && adulterada.body.avisos.some((a: string) => /hash/.test(a)), adulterada.body);
    check('guia que não é deste hospital → 404', (await call('faturamento', 'POST', '/api/v1/tiss/respostas', { xml: resposta({ guia: '99999999', status: '1', senha: 'x' }) })).body?.erro?.codigo === 'TISS_GUIA_DESCONHECIDA');
    check('mensagem de erro da operadora → 422 com a glosa', (await call('faturamento', 'POST', '/api/v1/tiss/respostas', { xml: resposta({ guia: '1', status: '1', erro: glosa }) })).body?.erro?.codigo === 'TISS_OPERADORA_RECUSOU');
    check('arquivo que não é TISS → 422', (await call('faturamento', 'POST', '/api/v1/tiss/respostas', { xml: '<?xml version="1.0"?><nota><de>x</de><para>y</para><texto>zzzzzzzzzzzzz</texto></nota>' })).status === 422);
    check('XML malformado → 422', (await call('faturamento', 'POST', '/api/v1/tiss/respostas', { xml: '<ans:mensagemTISS><ans:cabecalho></ans:x></ans:mensagemTISS>' + ' '.repeat(40) })).body?.erro?.codigo === 'XML_INVALIDO');
    const lst = await call('recepcao', 'GET', '/api/v1/tiss/guias?status=autorizada');
    check('lista de guias por situação', lst.body?.guias?.some((g: any) => g.id === g1.body.id) && lst.body.guias.every((g: any) => g.status === 'autorizada'));
    check('isolamento: outro hospital não vê a guia', (await call('recVida', 'GET', `/api/v1/tiss/guias/${g1.body.id}`)).status === 404);

    section('98i. Lote de faturamento TISS: guias de cobrança SP/SADT e consulta no XSD, pendências, protocolo, recusa e cancelamento');
    const xmlLote = async (url: string) => Buffer.from(await (await fetch(BASE + url, { headers: { authorization: `Bearer ${KEYS.faturamento}` } })).arrayBuffer());
    // a RM autorizada é realizada → faturada
    await call('recepcao', 'PATCH', `/api/v1/appointments/${rm.body.id}/status`, { status: 'realizado' });
    const contaRm = (await q1(`SELECT id, status FROM financial_records WHERE appointment_id = $1`, [rm.body.id]))[0];
    check('RM realizada: conta faturada', contaRm?.status === 'faturado', contaRm);
    // consulta do João com a Dra. Ana, autorizada à mão (guia e senha da operadora) e realizada
    const c2Slots = (await avail('recepcao', { tipo: 'consulta', procedimento_codigo: '10101012-ONC1', telefone: JOAO, profissional_id: ana.id, data_inicio: weekday(61), data_fim: weekday(80), limite: 2 })).body?.resultados?.[0]?.slots;
    const c2 = await call('recepcao', 'POST', '/api/v1/appointments', { slot_token: c2Slots?.[0]?.slot_token, paciente: { telefone: JOAO } });
    await call('faturamento', 'PATCH', `/api/v1/appointments/${c2.body?.id}/authorization`, { status: 'autorizado', numero_guia: 'UNI-CONS-41', senha: 'SC4141' });
    await call('recepcao', 'PATCH', `/api/v1/appointments/${c2.body?.id}/status`, { status: 'realizado' });
    const contaC2 = (await q1(`SELECT id, status FROM financial_records WHERE appointment_id = $1`, [c2.body?.id]))[0];
    check('consulta autorizada e realizada: conta faturada', contaC2?.status === 'faturado', contaC2);

    check('recepção não monta lote de faturamento → 403', (await call('recepcao', 'GET', '/api/v1/tiss/faturamento')).status === 403);
    const pr1 = await call('faturamento', 'GET', `/api/v1/tiss/faturamento?convenio_id=${uni.id}`);
    const itR = pr1.body?.contas?.find((c: any) => c.conta_id === contaRm.id), itC = pr1.body?.contas?.find((c: any) => c.conta_id === contaC2?.id);
    check('contas prontas: RM como SP/SADT e consulta como guia de consulta, sem erro (só o aviso de não auditada)',
          itR?.tipo_guia === 'sp_sadt' && itC?.tipo_guia === 'consulta' && ![...itR.pendencias, ...itC.pendencias].some((p: any) => p.nivel === 'erro')
          && itR.pendencias.some((p: any) => p.campo === 'auditoria' && p.nivel === 'aviso'), [itR, itC]);

    // carteirinha vencida antes do atendimento bloqueia
    const joao = (await q1(`SELECT id, card_valid_until FROM patients WHERE name LIKE 'João%' AND insurer_id = $1`, [uni.id]))[0];
    await q1(`UPDATE patients SET card_valid_until = '2020-01-31' WHERE id = $1`, [joao.id]);
    const pr2 = await call('faturamento', 'GET', `/api/v1/tiss/faturamento?convenio_id=${uni.id}`);
    check('carteirinha vencida → pendência de erro', pr2.body?.contas?.find((c: any) => c.conta_id === contaC2?.id)?.pendencias.some((p: any) => p.campo === 'paciente.carteirinha' && p.nivel === 'erro'));
    const bloq = await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: uni.id, tipo_guia: 'consulta', contas: [contaC2?.id] });
    check('lote com conta pendente → 422 TISS_PENDENCIAS com a lista', bloq.status === 422 && bloq.body?.erro?.codigo === 'TISS_PENDENCIAS'
          && bloq.body.erro.detalhes[0].pendencias.some((p: any) => p.campo === 'paciente.carteirinha'), bloq.body);
    await q1(`UPDATE patients SET card_valid_until = $2 WHERE id = $1`, [joao.id, joao.card_valid_until]);
    check('conta de outro tipo de guia → 422 TISS_CONTA_FORA', (await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: uni.id, tipo_guia: 'sp_sadt', contas: [contaC2?.id] })).body?.erro?.codigo === 'TISS_CONTA_FORA');

    // lote SP/SADT
    const l1 = await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: uni.id, tipo_guia: 'sp_sadt', contas: [contaRm.id] });
    check('lote SP/SADT gerado: número de 8 dígitos, 1 guia, total da conta', l1.status === 201 && /^\d{8}$/.test(l1.body?.numero) && l1.body.guias === 1
          && l1.body.status === 'gerado' && l1.body.itens[0].guia === g1.body.numero, l1.body);
    const b1 = await xmlLote(l1.body.xml_url), lx1 = b1.toString('latin1');
    check('lote SP/SADT válido no XSD oficial do TISS 4.03.00 (xmllint)', xsdOk(b1) === 'ok', xsdOk(b1));
    check('hash do epílogo do lote confere', l1.body.hash === hashDe(lx1) && lx1.includes(`<ans:hash>${hashDe(lx1)}</ans:hash>`));
    check('guia de cobrança: ENVIO_LOTE_GUIAS, mesmo número da solicitação, senha e guia da operadora, solicitante, exame (23), valor',
          lx1.includes('<ans:tipoTransacao>ENVIO_LOTE_GUIAS</ans:tipoTransacao>') && lx1.includes(`<ans:numeroGuiaPrestador>${g1.body.numero}</ans:numeroGuiaPrestador>`)
          && lx1.includes('<ans:senha>SNH778899</ans:senha>') && lx1.includes('<ans:numeroGuiaOperadora>OP-2026-555</ans:numeroGuiaOperadora>')
          && lx1.includes('<ans:nomeProfissional>Dr. Solicitante Corrigido</ans:nomeProfissional>') && lx1.includes('<ans:tipoAtendimento>23</ans:tipoAtendimento>')
          && lx1.includes(`<ans:valorTotalGeral>${l1.body.total.toFixed(2)}</ans:valorTotalGeral>`) && lx1.includes('<ans:codigoPrestadorNaOperadora>HOSP-778</ans:codigoPrestadorNaOperadora>'));
    check('conta já em lote não entra em outro → 422', (await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: uni.id, tipo_guia: 'sp_sadt', contas: [contaRm.id] })).body?.erro?.codigo === 'TISS_CONTA_FORA');
    check('conta em lote sai das prontas', !(await call('faturamento', 'GET', `/api/v1/tiss/faturamento?convenio_id=${uni.id}`)).body?.contas?.some((c: any) => c.conta_id === contaRm.id));

    // lote de consultas (todas as prontas do convênio)
    const l2 = await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: uni.id, tipo_guia: 'consulta' });
    const b2 = await xmlLote(l2.body?.xml_url ?? '/x'), lx2 = b2.toString('latin1');
    check('lote de consultas válido no XSD, com a consulta do João (Dra. Ana, primeira consulta, guia da operadora)',
          l2.status === 201 && Number(l2.body.numero) === Number(l1.body.numero) + 1 && xsdOk(b2) === 'ok' && l2.body.itens.some((i: any) => i.protocolo === c2.body.protocolo)
          && lx2.includes('<ans:guiaConsulta>') && lx2.includes('<ans:tipoConsulta>1</ans:tipoConsulta>') && lx2.includes('<ans:numeroGuiaOperadora>UNI-CONS-41</ans:numeroGuiaOperadora>') && lx2.includes('<ans:CBOS>225121</ans:CBOS>'),
          [l2.body, xsdOk(b2)]);
    const numC2 = l2.body?.itens?.find((i: any) => i.protocolo === c2.body.protocolo)?.guia;
    check('consulta sem guia de solicitação ganha número novo do mesmo sequencial', /^\d{8}$/.test(numC2 ?? '') && Number(numC2) > Number(g2.body.numero), numC2);
    check('cancelar sem motivo → 400', (await call('faturamento', 'POST', `/api/v1/tiss/lotes/${l2.body.id}/cancelar`, { motivo: 'x' })).status === 400);
    const cn = await call('faturamento', 'POST', `/api/v1/tiss/lotes/${l2.body.id}/cancelar`, { motivo: 'Valor da consulta reajustado' });
    check('lote cancelado libera as contas', cn.body?.status === 'cancelado' && cn.body.itens.every((i: any) => !i.ativo)
          && (await call('faturamento', 'GET', `/api/v1/tiss/faturamento?convenio_id=${uni.id}`)).body?.contas?.some((c: any) => c.conta_id === contaC2.id), cn.body);
    check('protocolo em lote cancelado → 409', (await call('faturamento', 'POST', `/api/v1/tiss/lotes/${l2.body.id}/protocolo`, { numero: 'P1' })).body?.erro?.codigo === 'TISS_LOTE_FECHADO');
    const l3 = await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: uni.id, tipo_guia: 'consulta', contas: [contaC2.id] });
    check('relote: mesma conta, mesmo número de guia, lote novo', l3.status === 201 && l3.body.itens[0].guia === numC2 && l3.body.numero !== l2.body.numero, l3.body);

    // recibo da operadora
    const recibo = (o: { lote?: string; protocolo?: string; valor?: string; erro?: string; hash?: string }) => {
      const corpo = o.erro
        ? `<ans:mensagemErro><ans:codigoGlosa>${o.erro}</ans:codigoGlosa><ans:descricaoGlosa>Arquivo fora do padrão</ans:descricaoGlosa></ans:mensagemErro>`
        : `<ans:protocoloRecebimento><ans:registroANS>343889</ans:registroANS><ans:dadosPrestador><ans:codigoPrestadorNaOperadora>HOSP-778</ans:codigoPrestadorNaOperadora></ans:dadosPrestador>
          <ans:numeroLote>${o.lote}</ans:numeroLote><ans:dataEnvioLote>2026-12-09</ans:dataEnvioLote>
          <ans:detalheProtocolo><ans:numeroProtocolo>${o.protocolo}</ans:numeroProtocolo><ans:valorTotalProtocolo>${o.valor}</ans:valorTotalProtocolo>
            <ans:dadosGuiasProtocolo><ans:dadosGuias><ans:numeroGuiaPrestador>${g1.body.numero}</ans:numeroGuiaPrestador>
              <ans:dadosBeneficiario><ans:numeroCarteira>0 994 000012345678 0</ans:numeroCarteira><ans:atendimentoRN>N</ans:atendimentoRN></ans:dadosBeneficiario></ans:dadosGuias></ans:dadosGuiasProtocolo>
          </ans:detalheProtocolo></ans:protocoloRecebimento>`;
      const xml = `<?xml version="1.0" encoding="ISO-8859-1"?>
<ans:mensagemTISS xmlns:ans="http://www.ans.gov.br/padroes/tiss/schemas">
  <ans:cabecalho>
    <ans:identificacaoTransacao><ans:tipoTransacao>PROTOCOLO_RECEBIMENTO</ans:tipoTransacao><ans:sequencialTransacao>9101</ans:sequencialTransacao>
      <ans:dataRegistroTransacao>2026-12-09</ans:dataRegistroTransacao><ans:horaRegistroTransacao>11:00:00</ans:horaRegistroTransacao></ans:identificacaoTransacao>
    <ans:origem><ans:registroANS>343889</ans:registroANS></ans:origem>
    <ans:destino><ans:identificacaoPrestador><ans:codigoPrestadorNaOperadora>HOSP-778</ans:codigoPrestadorNaOperadora></ans:identificacaoPrestador></ans:destino>
    <ans:Padrao>4.03.00</ans:Padrao>
  </ans:cabecalho>
  <ans:operadoraParaPrestador><ans:recebimentoLote>${corpo}</ans:recebimentoLote></ans:operadoraParaPrestador>
  <ans:epilogo><ans:hash>HASH</ans:hash></ans:epilogo>
</ans:mensagemTISS>`;
      return xml.replace('HASH', o.hash ?? hashDe(xml));
    };
    const rc1 = recibo({ lote: l1.body.numero, protocolo: '202600090', valor: l1.body.total.toFixed(2) });
    check('recibo de teste válido no XSD (a fixture é realista)', xsdOk(rc1) === 'ok', xsdOk(rc1));
    const ir = await call('faturamento', 'POST', '/api/v1/tiss/recibos', { xml: rc1 });
    check('recibo importado: lote protocolado com o número da operadora, sem avisos', ir.status === 200 && ir.body.lote.status === 'protocolado'
          && ir.body.lote.protocolo === '202600090' && ir.body.lote.data_protocolo === '2026-12-09' && ir.body.avisos.length === 0, ir.body);
    check('importar o mesmo recibo de novo não muda nada', (await call('faturamento', 'POST', '/api/v1/tiss/recibos', { xml: rc1 })).body?.lote?.status === 'protocolado');
    check('lote protocolado não é cancelado → 409', (await call('faturamento', 'POST', `/api/v1/tiss/lotes/${l1.body.id}/cancelar`, { motivo: 'Tentativa indevida' })).body?.erro?.codigo === 'TISS_LOTE_FECHADO');
    check('recibo de lote que não é deste hospital → 404', (await call('faturamento', 'POST', '/api/v1/tiss/recibos', { xml: recibo({ lote: '99999999', protocolo: 'X', valor: '1.00' }) })).body?.erro?.codigo === 'TISS_LOTE_DESCONHECIDO');
    const rcErro = recibo({ erro: glosa });
    check('recusa sem dizer qual lote → 422', (await call('faturamento', 'POST', '/api/v1/tiss/recibos', { xml: rcErro })).body?.erro?.codigo === 'TISS_INFORME_O_LOTE');
    const rec = await call('faturamento', 'POST', '/api/v1/tiss/recibos', { xml: rcErro, lote_id: l3.body.id });
    check('recusa da operadora: lote recusado com a glosa, contas liberadas', rec.body?.lote?.status === 'recusado' && rec.body.lote.codigo_recusa === glosa
          && rec.body.lote.itens.every((i: any) => !i.ativo), rec.body);
    const l4 = await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: uni.id, tipo_guia: 'consulta', contas: [contaC2.id] });
    const p4 = await call('faturamento', 'POST', `/api/v1/tiss/lotes/${l4.body?.id}/protocolo`, { numero: '202600001' });
    check('protocolo registrado à mão, com a data do dia do hospital', p4.body?.status === 'protocolado' && p4.body.protocolo === '202600001' && p4.body.data_protocolo === today(), [today(), p4.body]);
    const rcDiv = recibo({ lote: l4.body.numero, protocolo: '202600001', valor: '1.00', hash: '0'.repeat(32) });
    const dv = await call('faturamento', 'POST', '/api/v1/tiss/recibos', { xml: rcDiv });
    check('recibo com valor divergente e hash que não confere → avisos', dv.status === 200 && dv.body.avisos.some((a: string) => /hash/.test(a)) && dv.body.avisos.some((a: string) => /R\$ 1\.00/.test(a)), dv.body);
    const ls = await call('faturamento', 'GET', '/api/v1/tiss/lotes?status=protocolado');
    check('lista de lotes por situação', ls.body?.lotes?.some((l: any) => l.id === l1.body.id) && ls.body.lotes.every((l: any) => l.status === 'protocolado'));
    const auL = await call('admin', 'GET', `/api/v1/audit?entidade_id=${l1.body.id}`);
    check('auditoria: lote gerado e protocolado', ['lote_gerado', 'lote_protocolado'].every((a) => auL.body?.eventos?.some((e: any) => e.acao === a)), auL.body?.eventos?.map((e: any) => e.acao));
    const vidaVe = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM tiss_batches)::int + (SELECT count(*) FROM tiss_batch_items)::int AS n`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga lotes nem itens', vidaVe === 0, vidaVe);

    section('98j. Demonstrativo de análise de conta TISS: prévia, pago e glosa por guia, reimportação e guias fora da conta');
    const hojeSP = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
    const totRm = l1.body.total, glosaRm = 100, liberadoRm = Math.round((totRm - glosaRm) * 100) / 100;
    const vC2 = l4.body.total, codGl = '1705';
    const guiaDem = (o: { guia: string; sit: string; inf: number; lib: number; gl?: number; cod?: string; det?: boolean }) => `
          <ans:relacaoGuias><ans:numeroGuiaPrestador>${o.guia}</ans:numeroGuiaPrestador><ans:numeroCarteira>0 994 000012345678 0</ans:numeroCarteira>
            <ans:dataInicioFat>2026-12-01</ans:dataInicioFat>${o.cod ? `<ans:motivoGlosaGuia><ans:codigoGlosa>${o.cod}</ans:codigoGlosa><ans:descricaoGlosa>Valor acima do contratado</ans:descricaoGlosa></ans:motivoGlosaGuia>` : ''}
            <ans:situacaoGuia>${o.sit}</ans:situacaoGuia>${o.det ? `<ans:detalhesGuia><ans:sequencialItem>1</ans:sequencialItem><ans:dataRealizacao>2026-12-01</ans:dataRealizacao>
              <ans:procedimento><ans:codigoTabela>22</ans:codigoTabela><ans:codigoProcedimento>41101227</ans:codigoProcedimento><ans:descricaoProcedimento>RM</ans:descricaoProcedimento></ans:procedimento>
              <ans:valorInformado>${o.inf.toFixed(2)}</ans:valorInformado><ans:qtdExecutada>1.0000</ans:qtdExecutada><ans:valorProcessado>${o.inf.toFixed(2)}</ans:valorProcessado>
              <ans:valorLiberado>${o.lib.toFixed(2)}</ans:valorLiberado><ans:relacaoGlosa><ans:valorGlosa>${(o.gl ?? 0).toFixed(2)}</ans:valorGlosa><ans:tipoGlosa>${o.cod}</ans:tipoGlosa></ans:relacaoGlosa></ans:detalhesGuia>` : ''}
            <ans:valorInformadoGuia>${o.inf.toFixed(2)}</ans:valorInformadoGuia><ans:valorProcessadoGuia>${o.inf.toFixed(2)}</ans:valorProcessadoGuia>
            <ans:valorLiberadoGuia>${o.lib.toFixed(2)}</ans:valorLiberadoGuia>${o.gl ? `<ans:valorGlosaGuia>${o.gl.toFixed(2)}</ans:valorGlosaGuia>` : ''}</ans:relacaoGuias>`;
    const demonstrativo = (numero: string, corpoDem?: string, hash?: string) => {
      const protocolo = (lote: string, prot: string, guias: string, inf: number, lib: number) => `<ans:dadosProtocolo><ans:numeroLotePrestador>${lote}</ans:numeroLotePrestador>
          <ans:numeroProtocolo>${prot}</ans:numeroProtocolo><ans:dataProtocolo>2026-12-09</ans:dataProtocolo><ans:situacaoProtocolo>3</ans:situacaoProtocolo>${guias}
          <ans:valorInformadoProtocolo>${inf.toFixed(2)}</ans:valorInformadoProtocolo><ans:valorProcessadoProtocolo>${inf.toFixed(2)}</ans:valorProcessadoProtocolo>
          <ans:valorLiberadoProtocolo>${lib.toFixed(2)}</ans:valorLiberadoProtocolo></ans:dadosProtocolo>`;
      const corpo = corpoDem ?? `<ans:demonstrativoAnaliseConta>
        <ans:cabecalhoDemonstrativo><ans:registroANS>343889</ans:registroANS><ans:numeroDemonstrativo>${numero}</ans:numeroDemonstrativo>
          <ans:nomeOperadora>Unimed</ans:nomeOperadora><ans:numeroCNPJ>11222333000181</ans:numeroCNPJ><ans:dataEmissao>${hojeSP}</ans:dataEmissao></ans:cabecalhoDemonstrativo>
        <ans:dadosPrestador><ans:dadosContratado><ans:codigoPrestadorNaOperadora>HOSP-778</ans:codigoPrestadorNaOperadora></ans:dadosContratado><ans:CNES>2077485</ans:CNES></ans:dadosPrestador>
        <ans:dadosConta>
          ${protocolo(l1.body.numero, '202600090', guiaDem({ guia: g1.body.numero, sit: '3', inf: totRm, lib: liberadoRm, gl: glosaRm, cod: codGl, det: true })
                      + guiaDem({ guia: '77777777', sit: '3', inf: 50, lib: 50 }), totRm + 50, liberadoRm + 50)}
          ${protocolo(l4.body.numero, '202600001', guiaDem({ guia: numC2, sit: '6', inf: vC2, lib: vC2 }) + guiaDem({ guia: '88888888', sit: '2', inf: 10, lib: 0 }), vC2 + 10, vC2)}
        </ans:dadosConta>
        <ans:valorInformadoGeral>${(totRm + vC2 + 60).toFixed(2)}</ans:valorInformadoGeral><ans:valorProcessadoGeral>${(totRm + vC2 + 60).toFixed(2)}</ans:valorProcessadoGeral>
        <ans:valorLiberadoGeral>${(liberadoRm + vC2 + 50).toFixed(2)}</ans:valorLiberadoGeral><ans:valorGlosaGeral>${glosaRm.toFixed(2)}</ans:valorGlosaGeral>
      </ans:demonstrativoAnaliseConta>`;
      const xml = `<?xml version="1.0" encoding="ISO-8859-1"?>
<ans:mensagemTISS xmlns:ans="http://www.ans.gov.br/padroes/tiss/schemas">
  <ans:cabecalho>
    <ans:identificacaoTransacao><ans:tipoTransacao>DEMONSTRATIVO_ANALISE_CONTA</ans:tipoTransacao><ans:sequencialTransacao>9201</ans:sequencialTransacao>
      <ans:dataRegistroTransacao>2026-12-09</ans:dataRegistroTransacao><ans:horaRegistroTransacao>12:00:00</ans:horaRegistroTransacao></ans:identificacaoTransacao>
    <ans:origem><ans:registroANS>343889</ans:registroANS></ans:origem>
    <ans:destino><ans:identificacaoPrestador><ans:codigoPrestadorNaOperadora>HOSP-778</ans:codigoPrestadorNaOperadora></ans:identificacaoPrestador></ans:destino>
    <ans:Padrao>4.03.00</ans:Padrao>
  </ans:cabecalho>
  <ans:operadoraParaPrestador><ans:demonstrativosRetorno>${corpo}</ans:demonstrativosRetorno></ans:operadoraParaPrestador>
  <ans:epilogo><ans:hash>HASH</ans:hash></ans:epilogo>
</ans:mensagemTISS>`;
      return xml.replace('HASH', hash ?? hashDe(xml));
    };
    const dm = demonstrativo('DEM-2026-0042');
    check('demonstrativo de teste válido no XSD (a fixture é realista)', xsdOk(dm) === 'ok', xsdOk(dm));
    check('recepção não importa demonstrativo → 403', (await call('recepcao', 'POST', '/api/v1/tiss/demonstrativos', { xml: dm })).status === 403);
    const pv = await call('faturamento', 'POST', '/api/v1/tiss/demonstrativos', { xml: dm });
    const d0 = pv.body?.demonstrativos?.[0];
    const gRm = d0?.guias?.find((g: any) => g.guia === g1.body.numero), gC2 = d0?.guias?.find((g: any) => g.guia === numC2);
    check('prévia: Unimed pelo registro ANS, 4 guias lidas, 2 a registrar com pago e glosa', pv.status === 200 && pv.body.previa === true && d0.convenio.id === uni.id
          && d0.guias.length === 4 && d0.a_registrar.guias === 2 && d0.a_registrar.glosado === glosaRm && d0.a_registrar.pago === Math.round((liberadoRm + vC2) * 100) / 100, pv.body);
    check('prévia: RM com a glosa e o código (da guia e do item), consulta paga inteira',
          gRm?.acao === 'registrar' && gRm.conta.protocolo === rm.body.protocolo && gRm.glosas.length === 1 && gRm.glosas[0].codigo === codGl
          && gC2?.acao === 'registrar' && gC2.glosado === 0 && gC2.situacao === 'pagamento efetuado', [gRm, gC2]);
    check('prévia: guia desconhecida e guia ainda em análise ficam de fora, com o motivo',
          /Nenhuma conta/.test(d0?.guias?.find((g: any) => g.guia === '77777777')?.motivo ?? '') && /em análise/.test(d0?.guias?.find((g: any) => g.guia === '88888888')?.motivo ?? ''));
    check('prévia não grava nada', (await q1(`SELECT count(*)::int AS n FROM insurer_payments WHERE statement_number = 'DEM-2026-0042'`))[0].n === 0);
    const cf = await call('faturamento', 'POST', '/api/v1/tiss/demonstrativos', { xml: dm, previa: false, categoria: 'tecnica' });
    const rt = cf.body?.demonstrativos?.[0]?.retorno;
    check('confirmado: retorno de convênio registrado com o pago e a glosa', cf.status === 200 && rt?.numero === 'DEM-2026-0042' && rt.atendimentos === 2
          && rt.total_glosado === glosaRm && rt.total_pago === Math.round((liberadoRm + vC2) * 100) / 100 && cf.body.avisos.length === 0, cf.body);
    const gl = (await q1(`SELECT g.category, g.tiss_code, g.amount, g.reason FROM claim_denials g JOIN financial_records f ON f.id = g.financial_record_id WHERE f.appointment_id = $1`, [rm.body.id]))[0];
    check('glosa da RM na aba Glosas: código TISS, categoria escolhida, valor e motivo do demonstrativo',
          gl?.tiss_code === codGl && gl.category === 'tecnica' && Number(gl.amount) === glosaRm && /DEM-2026-0042/.test(gl.reason), gl);
    const rcb = await call('faturamento', 'GET', `/api/v1/receivables?situacao=todos&convenio_id=${uni.id}`);
    check('recebíveis: RM e consulta sem saldo a receber', [rm.body.protocolo, c2.body.protocolo].every((p) => rcb.body?.atendimentos?.find((a: any) => a.protocolo === p)?.saldo === 0), rcb.body?.atendimentos?.filter((a: any) => [rm.body.protocolo, c2.body.protocolo].includes(a.protocolo)));
    const re = await call('faturamento', 'POST', '/api/v1/tiss/demonstrativos', { xml: dm, previa: false });
    check('reimportar o mesmo demonstrativo não duplica (aviso)', re.status === 200 && re.body.demonstrativos[0].ja_registrado && re.body.avisos.some((a: string) => /já registrado/.test(a))
          && (await q1(`SELECT count(*)::int AS n FROM insurer_payments WHERE statement_number = 'DEM-2026-0042'`))[0].n === 1, re.body);
    const dm2 = await call('faturamento', 'POST', '/api/v1/tiss/demonstrativos', { xml: demonstrativo('DEM-2026-0043', undefined, '0'.repeat(32)) });
    check('outro demonstrativo das mesmas guias: contas quitadas ficam de fora; hash errado → aviso',
          dm2.body?.demonstrativos?.[0]?.a_registrar?.guias === 0 && dm2.body.demonstrativos[0].guias.some((g: any) => /quitada/.test(g.motivo ?? '')) && dm2.body.avisos.some((a: string) => /hash/.test(a)), dm2.body);
    check('demonstrativo de pagamento (sem guias) → 422', (await call('faturamento', 'POST', '/api/v1/tiss/demonstrativos',
          { xml: demonstrativo('X', '<ans:demonstrativoPagamento><ans:cabecalhoDemonstrativo/></ans:demonstrativoPagamento>') })).body?.erro?.codigo === 'TISS_DEMONSTRATIVO_NAO_SUPORTADO');
    check('arquivo que não é demonstrativo → 422', (await call('faturamento', 'POST', '/api/v1/tiss/demonstrativos', { xml: rc1 })).body?.erro?.codigo === 'TISS_NAO_RECONHECIDO');

    section('98k. Recurso de glosa TISS: guia de recurso no XSD, glosa recorrida, cancelamento, recibo e decisão');
    const glRm = (await q1(`SELECT g.id FROM claim_denials g JOIN financial_records f ON f.id = g.financial_record_id WHERE f.appointment_id = $1`, [rm.body.id]))[0];
    // glosa manual numa conta faturada que não passou por lote TISS
    const semLote = (await q1(`SELECT a.protocol FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'convenio'
       WHERE f.status = 'faturado' AND f.amount_expected > 20 AND NOT EXISTS (SELECT 1 FROM tiss_batch_items b WHERE b.financial_record_id = f.id)
         AND NOT EXISTS (SELECT 1 FROM insurer_payment_items x WHERE x.financial_record_id = f.id) AND NOT EXISTS (SELECT 1 FROM claim_denials d WHERE d.financial_record_id = f.id)
       LIMIT 1`))[0];
    const gMan = await call('faturamento', 'POST', '/api/v1/denials', { atendimento: semLote?.protocol, categoria: 'administrativa', codigo_tiss: '1705', motivo: 'Glosa lançada à mão', valor: 10 });
    check('glosa manual (conta sem lote TISS) registrada', gMan.status === 201, gMan.body);
    check('recepção não vê recurso TISS → 403', (await call('recepcao', 'GET', '/api/v1/tiss/recursos/glosas')).status === 403);
    const rg = await call('faturamento', 'GET', '/api/v1/tiss/recursos/glosas');
    const itG = rg.body?.glosas?.find((g: any) => g.glosa_id === glRm.id);
    check('glosa da RM pronta para recurso, com o lote protocolado de origem', itG?.lote?.id === l1.body.id && itG.lote.protocolo === '202600090'
          && itG.lote.guia === g1.body.numero && itG.pendencias.length === 0 && itG.codigo_tiss === codGl, itG);
    check('glosa de conta sem lote TISS → pendência (recurso manual em Glosas)', rg.body.glosas.find((g: any) => g.glosa_id === gMan.body?.id)?.pendencias.some((p: any) => p.campo === 'lote'));
    check('justificativa curta → 400', (await call('faturamento', 'POST', '/api/v1/tiss/recursos', { lote_id: l1.body.id, glosas: [{ glosa_id: glRm.id, justificativa: 'curta' }] })).status === 400);
    check('glosa de outro lote → 422 TISS_GLOSA_FORA', (await call('faturamento', 'POST', '/api/v1/tiss/recursos',
          { lote_id: l4.body.id, glosas: [{ glosa_id: glRm.id, justificativa: 'Valor conforme tabela contratual vigente' }] })).body?.erro?.codigo === 'TISS_GLOSA_FORA');
    const jus = 'Valor cobrado conforme a tabela do contrato vigente (anexo II, item 4.2)';
    const rc = await call('faturamento', 'POST', '/api/v1/tiss/recursos', { lote_id: l1.body.id, glosas: [{ glosa_id: glRm.id, justificativa: jus }] });
    check('recurso gerado: número do mesmo sequencial das guias, 1 guia, valor da glosa', rc.status === 201 && /^\d{8}$/.test(rc.body?.numero) && Number(rc.body.numero) > Number(numC2)
          && rc.body.guias === 1 && rc.body.total === glosaRm && rc.body.lote === l1.body.numero && rc.body.status === 'gerado', rc.body);
    const bR = Buffer.from(await (await fetch(BASE + rc.body.xml_url, { headers: { authorization: `Bearer ${KEYS.faturamento}` } })).arrayBuffer()), xR = bR.toString('latin1');
    check('recurso válido no XSD oficial do TISS 4.03.00 (xmllint)', xsdOk(bR) === 'ok', xsdOk(bR));
    check('hash do epílogo do recurso confere', rc.body.hash === hashDe(xR));
    check('XML: RECURSO_GLOSA de guia, lote e protocolo numérico, guia de origem, guia da operadora, senha, código e justificativa',
          xR.includes('<ans:tipoTransacao>RECURSO_GLOSA</ans:tipoTransacao>') && xR.includes('<ans:objetoRecurso>2</ans:objetoRecurso>')
          && xR.includes(`<ans:numeroLote>${l1.body.numero}</ans:numeroLote>`) && xR.includes('<ans:numeroProtocolo>202600090</ans:numeroProtocolo>')
          && xR.includes(`<ans:numeroGuiaOrigem>${g1.body.numero}</ans:numeroGuiaOrigem>`) && xR.includes('<ans:numeroGuiaOperadora>OP-2026-555</ans:numeroGuiaOperadora>')
          && xR.includes('<ans:senha>SNH778899</ans:senha>') && xR.includes(`<ans:codGlosaGuia>${codGl}</ans:codGlosaGuia>`)
          && xR.includes(`<ans:valorTotalRecursado>${glosaRm.toFixed(2)}</ans:valorTotalRecursado>`));
    const gS = async () => (await q1(`SELECT status, appeal_text, appeal_protocol FROM claim_denials WHERE id = $1`, [glRm.id]))[0];
    let gs = await gS();
    check('glosa recorrida com a justificativa e o número do recurso', gs.status === 'recorrida' && gs.appeal_text.includes(rc.body.numero) && gs.appeal_text.includes('anexo II'), gs);
    check('glosa em recurso sai da lista de recorríveis', !(await call('faturamento', 'GET', '/api/v1/tiss/recursos/glosas')).body?.glosas?.some((g: any) => g.glosa_id === glRm.id));
    const cr = await call('faturamento', 'POST', `/api/v1/tiss/recursos/${rc.body.id}/cancelar`, { motivo: 'Faltou anexar o contrato' });
    gs = await gS();
    check('recurso cancelado devolve a glosa para aberta', cr.body?.status === 'cancelado' && cr.body.itens.every((i: any) => !i.ativo) && gs.status === 'aberta' && gs.appeal_text === null, [cr.body?.status, gs]);
    const rc2 = await call('faturamento', 'POST', '/api/v1/tiss/recursos', { lote_id: l1.body.id, glosas: [{ glosa_id: glRm.id, justificativa: `${jus}; contrato anexo` }] });
    check('novo recurso da mesma glosa, com número novo', rc2.status === 201 && rc2.body.numero !== rc.body.numero, rc2.body);
    const reciboRec = (o: { erro?: string; guia?: string }) => {
      const corpo = o.erro
        ? `<ans:mensagemErro><ans:codigoGlosa>${o.erro}</ans:codigoGlosa><ans:descricaoGlosa>Arquivo fora do padrão</ans:descricaoGlosa></ans:mensagemErro>`
        : `<ans:protocoloRecebimento><ans:nrProtocoloRecursoGlosa>990011</ans:nrProtocoloRecursoGlosa><ans:dataEnvioRecurso>2026-12-09</ans:dataEnvioRecurso>
            <ans:dataRecebimentoRecurso>2026-12-09</ans:dataRecebimentoRecurso><ans:numeroLote>${l1.body.numero}</ans:numeroLote><ans:registroANS>343889</ans:registroANS>
            <ans:dadosPrestador><ans:codigoPrestadorNaOperadora>HOSP-778</ans:codigoPrestadorNaOperadora></ans:dadosPrestador><ans:nrProtocoloRecursado>202600090</ans:nrProtocoloRecursado>
            <ans:qtGuiasRecurso>1</ans:qtGuiasRecurso><ans:guiasRecurso><ans:numeroGuiaOrigem>${o.guia}</ans:numeroGuiaOrigem>
              <ans:opcaoRecursoGuia><ans:recursoGuia><ans:codGlosaGuia>${codGl}</ans:codGlosaGuia><ans:justificativaGuia>Contrato vigente</ans:justificativaGuia></ans:recursoGuia></ans:opcaoRecursoGuia></ans:guiasRecurso>
            <ans:valorTotalRecursado>${glosaRm.toFixed(2)}</ans:valorTotalRecursado></ans:protocoloRecebimento>`;
      const xml = `<?xml version="1.0" encoding="ISO-8859-1"?>
<ans:mensagemTISS xmlns:ans="http://www.ans.gov.br/padroes/tiss/schemas">
  <ans:cabecalho>
    <ans:identificacaoTransacao><ans:tipoTransacao>RECEBIMENTO_RECURSO_GLOSA</ans:tipoTransacao><ans:sequencialTransacao>9301</ans:sequencialTransacao>
      <ans:dataRegistroTransacao>2026-12-09</ans:dataRegistroTransacao><ans:horaRegistroTransacao>13:00:00</ans:horaRegistroTransacao></ans:identificacaoTransacao>
    <ans:origem><ans:registroANS>343889</ans:registroANS></ans:origem>
    <ans:destino><ans:identificacaoPrestador><ans:codigoPrestadorNaOperadora>HOSP-778</ans:codigoPrestadorNaOperadora></ans:identificacaoPrestador></ans:destino>
    <ans:Padrao>4.03.00</ans:Padrao>
  </ans:cabecalho>
  <ans:operadoraParaPrestador><ans:recebimentoRecursoGlosa>${corpo}</ans:recebimentoRecursoGlosa></ans:operadoraParaPrestador>
  <ans:epilogo><ans:hash>HASH</ans:hash></ans:epilogo>
</ans:mensagemTISS>`;
      return xml.replace('HASH', hashDe(xml));
    };
    const rr = reciboRec({ guia: g1.body.numero });
    check('recibo de recurso de teste válido no XSD (a fixture é realista)', xsdOk(rr) === 'ok', xsdOk(rr));
    check('recusa sem dizer qual recurso → 422', (await call('faturamento', 'POST', '/api/v1/tiss/recursos-recibos', { xml: reciboRec({ erro: '5001' }) })).body?.erro?.codigo === 'TISS_INFORME_O_RECURSO');
    check('recibo de guia que não está em recurso → 404', (await call('faturamento', 'POST', '/api/v1/tiss/recursos-recibos', { xml: reciboRec({ guia: '55555555' }) })).body?.erro?.codigo === 'TISS_RECURSO_DESCONHECIDO');
    const ir2 = await call('faturamento', 'POST', '/api/v1/tiss/recursos-recibos', { xml: rr });
    gs = await gS();
    check('recibo importado: recurso protocolado e o protocolo vai para a glosa', ir2.status === 200 && ir2.body.recurso.id === rc2.body.id && ir2.body.recurso.status === 'protocolado'
          && ir2.body.recurso.protocolo === '990011' && gs.status === 'recorrida' && gs.appeal_protocol === '990011' && ir2.body.avisos.length === 0, [ir2.body, gs]);
    check('importar o mesmo recibo de novo não muda nada', (await call('faturamento', 'POST', '/api/v1/tiss/recursos-recibos', { xml: rr })).body?.recurso?.status === 'protocolado');
    check('recurso protocolado não é cancelado → 409', (await call('faturamento', 'POST', `/api/v1/tiss/recursos/${rc2.body.id}/cancelar`, { motivo: 'Tentativa indevida' })).body?.erro?.codigo === 'TISS_RECURSO_FECHADO');
    const dec = await call('faturamento', 'POST', `/api/v1/denials/${glRm.id}/decision`, { resultado: 'revertida', observacao: 'Operadora acatou o recurso' });
    check('decisão da operadora segue em Glosas: revertida recupera o valor', dec.status === 200 && dec.body?.situacao === 'revertida' && dec.body.valor_recuperado === glosaRm, dec.body);
    const lr = await call('faturamento', 'GET', '/api/v1/tiss/recursos?status=protocolado');
    check('lista de recursos por situação', lr.body?.recursos?.some((r: any) => r.id === rc2.body.id) && lr.body.recursos.every((r: any) => r.status === 'protocolado'));
    const auR = await call('admin', 'GET', `/api/v1/audit?entidade_id=${rc2.body.id}`);
    check('auditoria: recurso gerado e protocolado', ['recurso_gerado', 'recurso_protocolado'].every((a) => auR.body?.eventos?.some((e: any) => e.acao === a)), auR.body?.eventos?.map((e: any) => e.acao));
    const vidaRec = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM tiss_appeals)::int + (SELECT count(*) FROM tiss_appeal_items)::int AS n`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga recursos', vidaRec === 0, vidaRec);

    section('98l. Painel do faturamento: funil do ciclo TISS por convênio, valores e alertas');
    check('recepção não vê o painel do faturamento → 403', (await call('recepcao', 'GET', '/api/v1/faturamento/painel')).status === 403);
    check('período invertido → 422', (await call('faturamento', 'GET', '/api/v1/faturamento/painel?de=2026-12-31&ate=2026-01-01')).body?.erro?.codigo === 'PERIODO_INVALIDO');
    // conta sem lote há 30 dias e glosa manual com prazo vencendo em 2 dias
    const parada = (await q1(`SELECT a.protocol FROM financial_records f JOIN appointments a ON a.id = f.appointment_id JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'convenio'
       WHERE f.status = 'faturado' AND f.amount_expected > 0 AND NOT EXISTS (SELECT 1 FROM tiss_batch_items b WHERE b.financial_record_id = f.id)
         AND NOT EXISTS (SELECT 1 FROM insurer_payment_items x WHERE x.financial_record_id = f.id) AND NOT EXISTS (SELECT 1 FROM claim_denials d WHERE d.financial_record_id = f.id)
       LIMIT 1`))[0];
    await q1(`UPDATE financial_records f SET billed_at = now() - interval '30 days' FROM appointments a WHERE a.id = f.appointment_id AND a.protocol = $1`, [parada?.protocol]);
    await q1(`UPDATE claim_denials SET appeal_deadline = $2::date + 2 WHERE id = $1`, [gMan.body.id, today()]);   // dia do hospital, não o current_date (UTC) do banco
    const pn = await call('faturamento', 'GET', '/api/v1/faturamento/painel');
    const pu = pn.body?.por_convenio?.find((c: any) => c.id === uni.id);
    const somaEtapas = (x: any) => Math.round(Object.values(x.etapas).reduce((s: number, e: any) => s + e.valor, 0) * 100) / 100;
    check('painel: total e Unimed, com o funil somando o faturado', pn.status === 200 && pn.body.total.contas > 0 && pu && somaEtapas(pu) === pu.faturado
          && somaEtapas(pn.body.total) === pn.body.total.faturado, pn.body?.total);
    check('Unimed: consulta quitada, RM com retorno (glosa revertida ainda a receber), pago e recuperado',
          pu?.etapas.quitada.contas >= 1 && pu.etapas.com_retorno.contas >= 1 && pu.pago >= Math.round((liberadoRm + vC2) * 100) / 100 && pu.recuperado >= glosaRm
          && pu.a_receber >= glosaRm && pu.taxa_glosa > 0, pu);
    check('prazo médio de recebimento (faturamento → crédito) por convênio e no total', pu?.prazo_medio_recebimento?.contas >= 2 && typeof pu.prazo_medio_recebimento.dias === 'number'
          && pn.body.total.prazo_medio_recebimento?.contas >= 2, [pu?.prazo_medio_recebimento, pn.body?.total?.prazo_medio_recebimento]);
    check('alerta: conta faturada há 30 dias sem lote', pn.body?.alertas?.sem_lote?.itens?.some((x: any) => x.protocolo === parada?.protocol && x.dias >= 30), pn.body?.alertas?.sem_lote);
    check('alerta: glosa com prazo de recurso em 2 dias', pn.body?.alertas?.glosas_prazo?.some((g: any) => g.id === gMan.body.id && g.dias === 2), pn.body?.alertas?.glosas_prazo);
    check('alertas de lote e recurso sem protocolo e de atendimento travado na autorização vêm como listas',
          Array.isArray(pn.body?.alertas?.lotes_sem_protocolo) && Array.isArray(pn.body.alertas.recursos_sem_protocolo) && Array.isArray(pn.body.alertas.travados_autorizacao.itens));
    const pf = await call('faturamento', 'GET', `/api/v1/faturamento/painel?convenio_id=${uni.id}`);
    check('filtro por convênio', pf.body?.por_convenio?.length === 1 && pf.body.por_convenio[0].id === uni.id && pf.body.total.faturado === pf.body.por_convenio[0].faturado, pf.body?.por_convenio?.map((c: any) => c.nome));

    section('98m. Análise de glosas: motivo (Tabela 38), convênio, procedimento, profissional e mês, com sugestões');
    check('recepção não vê a análise de glosas → 403', (await call('recepcao', 'GET', '/api/v1/faturamento/glosas/analise')).status === 403);
    check('análise: período invertido → 422', (await call('faturamento', 'GET', '/api/v1/faturamento/glosas/analise?de=2026-12-31&ate=2026-01-01')).body?.erro?.codigo === 'PERIODO_INVALIDO');
    // uma conta de convênio com saldo: 4 glosas de 1801 (3 revertidas, 1 aberta), 3 de 1806 (mantidas) e 3 de 1001 (administrativa, aceitas)
    const alvo = (await q1(`SELECT a.protocol, f.insurer_id, a.procedure_id, a.professional_id FROM financial_records f
         JOIN appointments a ON a.id = f.appointment_id JOIN insurers i ON i.id = f.insurer_id AND i.kind = 'convenio'
        WHERE f.status = 'faturado' AND f.amount_expected - coalesce((SELECT sum(x.paid_amount) FROM insurer_payment_items x WHERE x.financial_record_id = f.id), 0)
              - coalesce((SELECT sum(d.amount) FROM claim_denials d WHERE d.financial_record_id = f.id), 0) >= 10
          AND f.billed_at > now() - interval '300 days' LIMIT 1`))[0];
    const novaGlosa = async (codigo: string, categoria: string) => (await call('faturamento', 'POST', '/api/v1/denials',
      { atendimento: alvo.protocol, categoria, codigo_tiss: codigo, motivo: `Teste ${codigo}`, valor: 1 })).body;
    const decidir = async (id: string, resultado: string) => {
      await call('faturamento', 'POST', `/api/v1/denials/${id}/appeal`, { justificativa: 'Recurso de teste da análise de glosas' });
      return call('faturamento', 'POST', `/api/v1/denials/${id}/decision`, { resultado });
    };
    for (let k = 0; k < 3; k++) { const g = await novaGlosa('1801', 'tecnica'); await decidir(g.id, 'revertida'); }
    await novaGlosa('1801', 'tecnica');
    for (let k = 0; k < 3; k++) { const g = await novaGlosa('1806', 'tecnica'); await decidir(g.id, 'mantida'); }
    for (let k = 0; k < 3; k++) { const g = await novaGlosa('1001', 'administrativa'); await call('faturamento', 'POST', `/api/v1/denials/${g.id}/accept`, { motivo: 'carteira errada' }); }
    const an = await call('faturamento', 'GET', `/api/v1/faturamento/glosas/analise?convenio_id=${alvo.insurer_id}`);
    const mot = (c: string) => an.body?.motivos?.find((m: any) => m.codigo === c);
    const m1801 = mot('1801'), m1806 = mot('1806'), m1001 = mot('1001');
    check('motivo com a descrição oficial da Tabela 38, glosado, recorridas e taxa de reversão',
          an.status === 200 && m1801?.descricao === 'PROCEDIMENTO INVÁLIDO' && m1801.glosas === 4 && m1801.glosado === 4 && m1801.recorridas === 3
          && m1801.decididas === 3 && m1801.taxa_reversao === 100 && m1801.recuperado === 3 && m1801.em_disputa === 1, m1801);
    check('sugestão: recorrer o motivo que costuma ser revertido e tem glosa em aberto', m1801?.sugestoes?.some((x: any) => x.tipo === 'recorrer'), m1801?.sugestoes);
    check('sugestão: não insistir no motivo que os recursos não revertem', m1806?.taxa_reversao === 0 && m1806.perdido === 3
          && m1806.sugestoes.some((x: any) => x.tipo === 'nao_insistir') && !m1806.sugestoes.some((x: any) => x.tipo === 'recorrer'), m1806);
    check('sugestão: corrigir na origem o motivo administrativo recorrente; aceitas sem recurso contadas',
          m1001?.categoria === 'administrativa' && m1001.aceitas_sem_recurso.glosas === 3 && m1001.perdido === 3
          && m1001.sugestoes.some((x: any) => x.tipo === 'corrigir_na_origem'), m1001);
    const somaMot = Math.round(an.body.motivos.reduce((s: number, m: any) => s + m.glosado, 0) * 100) / 100;
    check('motivos somam o glosado total, do maior ao menor, e o primeiro entra no Pareto',
          somaMot === an.body.total.glosado && an.body.motivos.every((m: any, k: number, xs: any[]) => k === 0 || xs[k - 1].glosado >= m.glosado)
          && an.body.motivos[0].pareto === true && an.body.total.taxa_glosa > 0, [somaMot, an.body?.total]);
    const proc = an.body?.por_procedimento?.find((x: any) => x.id === alvo.procedure_id);
    check('por procedimento: faturado, glosado, taxa de glosa e motivo principal', proc && proc.glosado >= 10 && proc.faturado > 0
          && proc.taxa_glosa === Math.round((proc.glosado / proc.faturado) * 10000) / 100 && proc.motivo_principal?.codigo && proc.motivo_principal.descricao, proc);
    check('por profissional e por mês somam o mesmo glosado do total',
          Math.round(an.body.por_profissional.reduce((s: number, x: any) => s + x.glosado, 0) * 100) / 100 === an.body.total.glosado
          && Math.round(an.body.por_mes.reduce((s: number, x: any) => s + x.glosado, 0) * 100) / 100 === an.body.total.glosado
          && an.body.por_mes.every((x: any, k: number, xs: any[]) => k === 0 || xs[k - 1].mes < x.mes), [an.body?.por_mes, an.body?.total?.glosado]);
    check('por convênio: só o filtrado', an.body?.por_convenio?.length === 1 && an.body.por_convenio[0].id === alvo.insurer_id
          && an.body.por_convenio[0].glosado === an.body.total.glosado, an.body?.por_convenio);

    section('98n. Conciliação de repasse agrupado e líquido de impostos: um crédito, vários demonstrativos, retenções na fonte');
    // demonstrativos de pagamento da Unimed (dois no mesmo dia somando o crédito; um pago líquido de IR e PIS/COFINS/CSLL) e um da Bradesco
    const rpConta = (await q1(`SELECT f.id FROM financial_records f WHERE f.insurer_id = $1 AND f.status = 'faturado' LIMIT 1`, [uni.id]))[0].id;
    const rpBrad = (await q1(`SELECT f.id FROM financial_records f WHERE f.insurer_id = $1 AND f.status = 'faturado' LIMIT 1`, [BRAD]))[0]?.id ?? rpConta;
    const rpNovo = async (insurer: string, numero: string, credito: string, valor: number, conta = rpConta) => {
      const [ip] = await q1(`INSERT INTO insurer_payments (tenant_id, insurer_id, statement_number, statement_date, credit_date, created_by)
                             VALUES ('10000000-0000-4000-8000-000000000001', $1, $2, $3, $3, 'e2e') RETURNING id`, [insurer, numero, credito]);
      await q1(`INSERT INTO insurer_payment_items (tenant_id, payment_id, financial_record_id, paid_amount) VALUES ('10000000-0000-4000-8000-000000000001', $1, $2, $3)`, [ip.id, conta, valor]);
      return ip.id as string;
    };
    const rpP1 = await rpNovo(uni.id, 'DP-98N-1', bc_d(-1), 611.11), rpP2 = await rpNovo(uni.id, 'DP-98N-2', bc_d(-1), 389.17);
    const rpP3 = await rpNovo(uni.id, 'DP-98N-3', bc_d(-3), 850);
    const rpP4 = await rpNovo(BRAD, 'DP-98N-4', bc_d(-1), 100, rpBrad);
    const rpOfx = `OFXHEADER:100\nDATA:OFXSGML\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>\n${[
      bc_t('R1', bc_d(-1), 1000.28, 'TED UNIMED REPASSE'), bc_t('R2', bc_d(-3), 797.72, 'TED UNIMED LIQUIDO')].join('\n')}\n</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/import`, { formato: 'ofx', conteudo: rpOfx });
    const rpLin = async (desc: string) => (await bc_ext('&situacao=todos'))?.linhas?.find((l: any) => l.descricao === desc);
    const rpL1 = await rpLin('TED UNIMED REPASSE'), rpL2 = await rpLin('TED UNIMED LIQUIDO');
    const rpS1 = (await call('faturamento', 'GET', `/api/v1/bank/lines/${rpL1?.id}/suggestions`)).body;
    check('sugestão: os dois demonstrativos do dia somam o crédito', rpS1?.candidatos?.[0]?.tipo === 'repasse_convenio'
          && [...(rpS1.candidatos[0].ids ?? [])].sort().join() === [rpP1, rpP2].sort().join() && rpS1.candidatos[0].retencao === 0 && rpS1.candidatos[0].valor_bruto === 1000.28, rpS1?.candidatos);
    const rpS2 = (await call('faturamento', 'GET', `/api/v1/bank/lines/${rpL2?.id}/suggestions`)).body;
    const rpC2 = rpS2?.candidatos?.find((c: any) => c.id === rpP3);
    check('sugestão: demonstrativo de 850,00 para o crédito de 797,72, com 52,28 de retenção', rpC2?.retencao === 52.28 && rpC2.valor_bruto === 850, rpS2?.candidatos);
    const rpAuto = (await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/auto-match`, {})).body;
    const rpL1b = await rpLin('TED UNIMED REPASSE'), rpL2b = await rpLin('TED UNIMED LIQUIDO');
    check('automática: concilia o agrupado exato; o líquido de impostos fica para conferir à mão', rpAuto?.conciliados >= 1
          && rpL1b?.conciliacao?.demonstrativos?.length === 2 && rpL1b.conciliacao.valor_bruto === 1000.28 && rpL1b.conciliacao.retencoes.total === 0
          && rpL1b.conciliacao.referencia.includes('DP-98N-1, DP-98N-2') && rpL2b?.conciliacao === null, [rpAuto, rpL1b?.conciliacao, rpL2b?.conciliacao]);
    const rpSem = await bc_m(rpL2?.id, { tipo: 'repasse_convenio', ids: [rpP3] });
    check('líquido sem informar as retenções → 422 com a diferença', rpSem.body?.erro?.codigo === 'VALOR_DIFERENTE' && /52,28/.test(rpSem.body.erro.mensagem ?? rpSem.body.erro.message ?? JSON.stringify(rpSem.body)), rpSem.body);
    check('retenções que não fecham → 422', (await bc_m(rpL2?.id, { tipo: 'repasse_convenio', ids: [rpP3], retencoes: { ir: 12.75 } })).body?.erro?.codigo === 'VALOR_DIFERENTE');
    check('demonstrativo já conciliado em outro crédito → 409', (await bc_m(rpL2?.id, { tipo: 'repasse_convenio', ids: [rpP1], retencoes: { outras: -1 } })).status === 400
          && (await bc_m(rpL2?.id, { tipo: 'repasse_convenio', ids: [rpP3, rpP1], retencoes: { outras: 663.39 } })).body?.erro?.codigo === 'TITULO_JA_CONCILIADO');
    const rpOk = await bc_m(rpL2?.id, { tipo: 'repasse_convenio', ids: [rpP3], retencoes: { ir: 12.75, pis_cofins_csll: 39.53 } });
    check('conciliado com IR e PIS/COFINS/CSLL retidos', rpOk.body?.conciliacao?.retencoes?.ir === 12.75 && rpOk.body.conciliacao.retencoes.pis_cofins_csll === 39.53
          && rpOk.body.conciliacao.retencoes.total === 52.28 && rpOk.body.conciliacao.valor_bruto === 850 && /retenções R\$ 52,28/.test(rpOk.body.conciliacao.referencia), rpOk.body);
    check('estornar demonstrativo conciliado no banco → 409', (await call('admin', 'POST', `/api/v1/insurer-payments/${rpP3}/reverse`, { motivo: 'teste de estorno' })).body?.erro?.codigo === 'REPASSE_CONCILIADO');
    const rpUn = await call('faturamento', 'POST', `/api/v1/bank/lines/${rpL1?.id}/unmatch`, { motivo: 'Conferência do repasse' });
    check('desfazer o agrupado libera os dois demonstrativos', rpUn.body?.conciliacao === null
          && (await call('faturamento', 'GET', `/api/v1/bank/lines/${rpL1?.id}/suggestions`)).body?.candidatos?.some((c: any) => c.ids?.length === 2), rpUn.body);
    check('demonstrativos de convênios diferentes no mesmo crédito → 422', (await bc_m(rpL1?.id, { tipo: 'repasse_convenio', ids: [rpP1, rpP4], retencoes: { outras: -0 } })).body?.erro?.codigo === 'CONVENIOS_DIFERENTES');
    check('sem demonstrativo → 400', (await bc_m(rpL1?.id, { tipo: 'repasse_convenio' })).status === 400);
    check('reconciliar à mão com ids', (await bc_m(rpL1?.id, { tipo: 'repasse_convenio', ids: [rpP1, rpP2] })).body?.conciliacao?.demonstrativos?.length === 2);
    const rpVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT count(*)::int AS n FROM bank_line_insurer_payments`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga os vínculos de repasse', rpVida === 0, rpVida);

    section('98o. Retenções na fonte na contabilidade: lançamento da retenção, plano completado, estorno ao refazer e relatório por convênio');
    const rtComp = rpL2.data.slice(0, 7);
    // um plano carregado antes da conta de tributos retidos: tira a conta e a integração
    await q1(`UPDATE accounting_accounts SET code = replace(code, '1.1.04', '1.1.09'), name = 'Outros créditos', integration_key = NULL WHERE code IN ('1.1.04.001', '1.1.04')`);
    check('painel: integração sem a conta de tributos retidos', (await ct_get('/dashboard')).body?.integracao_sem_conta?.some((x: any) => x.chave === 'tributos_retidos'));
    const rtPv = (await ct_get(`/integration/preview?competencia=${rtComp}`)).body;
    check('prévia: retenção do repasse conciliado (D tributos retidos, C bancos) entre os fatos', rtPv?.fatos?.some((f: any) => f.origem === 'retencao_convenio' && f.valor === 52.28 && /Unimed/.test(f.historico)), rtPv?.fatos?.filter((f: any) => f.origem === 'retencao_convenio'));
    const rtSem = await ct_post('/integration/run', { competencia: rtComp });
    check('integrar sem a conta → 422 pedindo a conta de tributos retidos', rtSem.body?.erro?.codigo === 'INTEGRACAO_SEM_CONTA' && rtSem.body.erro.detalhes?.chaves?.includes('tributos_retidos'), rtSem.body);
    check('completar o plano: faturamento → 403', (await ct_post('/accounts/default/complete', {})).status === 403);
    const rtCp = await ct_post('/accounts/default/complete', {}, 'admin');
    check('completar o plano cria 1.1.04 e 1.1.04.001 ligada aos tributos retidos, sem mexer no resto', rtCp.status === 200
          && rtCp.body.criadas.join() === '1.1.04,1.1.04.001' && rtCp.body.contas.find((c: any) => c.codigo === '1.1.04.001')?.integracao === 'tributos_retidos'
          && rtCp.body.contas.find((c: any) => c.codigo === '1.1.04')?.tipo === 'sintetica' && rtCp.body.integracao_pendente.length === 0, rtCp.body?.criadas);
    check('completar de novo não cria nada', (await ct_post('/accounts/default/complete', {}, 'admin')).body?.criadas?.length === 0);
    const rtIn = await ct_post('/integration/run', { competencia: rtComp });
    const rtLc = ((await ct_get(`/entries?competencia=${rtComp}&origem=retencao_convenio`)).body?.lancamentos ?? []);
    check('lançamento da retenção: D 1.1.04.001 e C bancos de 52,28', rtIn.body?.por_origem?.retencao_convenio === 1 && rtLc.length === 1
          && rtLc[0].partidas.some((x: any) => x.conta.codigo === '1.1.04.001' && x.debito === 52.28) && rtLc[0].partidas.some((x: any) => x.conta.codigo === '1.1.01.002' && x.credito === 52.28), rtLc);
    // refazer a conciliação: a retenção antiga é estornada e a nova entra
    await call('faturamento', 'POST', `/api/v1/bank/lines/${rpL2.id}/unmatch`, { motivo: 'Informe corrigido pela operadora' });
    const rtPv2 = (await ct_get(`/integration/preview?competencia=${rtComp}`)).body;
    check('conciliação desfeita: estorno pendente da retenção', rtPv2?.estornos?.some((e: any) => e.motivo === 'Conciliação do repasse desfeita ou refeita'), rtPv2?.estornos);
    await bc_m(rpL2.id, { tipo: 'repasse_convenio', ids: [rpP3], retencoes: { ir: 12.75, pis_cofins_csll: 30, iss: 9.53 } });
    const rtIn2 = await ct_post('/integration/run', { competencia: rtComp });
    const rtBl = (await ct_get(`/reports/trial-balance?de=${rtComp}&ate=${rtComp}`)).body;
    check('integração estorna a antiga e lança a nova; tributos a compensar continua em 52,28', rtIn2.body?.estornados?.length === 1 && rtIn2.body.por_origem?.retencao_convenio === 1
          && rtBl?.contas?.find((c: any) => c.codigo === '1.1.04.001')?.saldo_atual === 52.28 && rtBl.totais.fechado === true, [rtIn2.body, rtBl?.contas?.find((c: any) => c.codigo === '1.1.04.001')]);
    check('recepção não vê o relatório de retenções → 403', (await ct_get(`/reports/withholdings?de=${rtComp}&ate=${rtComp}`, 'recepcao')).status === 403);
    const rtRel = (await ct_get(`/reports/withholdings?de=${rtComp}&ate=${rtComp}`)).body;
    const rtUni = rtRel?.por_competencia_convenio?.find((g: any) => g.convenio.id === uni.id);
    check('relatório: IR, PIS/COFINS/CSLL e ISS retidos por convênio, bruto e líquido', rtRel?.total?.ir === 12.75 && rtRel.total.pis_cofins_csll === 30 && rtRel.total.iss === 9.53
          && rtRel.total.total_retido === 52.28 && rtRel.total.bruto === 850 && rtRel.total.liquido === 797.72 && rtUni?.creditos === 1 && rtUni.competencia === rtComp
          && rtRel.creditos.length === 1 && rtRel.creditos[0].demonstrativos === 'DP-98N-3', rtRel);

    section('98p. Exportação em planilha (CSV): painel do faturamento, análise de glosas, extrato conciliado e retenções');
    const baixar = async (path: string, key: keyof typeof KEYS = 'faturamento') => {
      const r = await fetch(`${BASE}/api/v1${path}`, { headers: { authorization: `Bearer ${KEYS[key]}` } });
      const bytes = new Uint8Array(await r.arrayBuffer()), txt = new TextDecoder().decode(bytes);   // o decoder tira o BOM: confere nos bytes
      const linhas = txt.replace(/^\uFEFF/, '').split('\r\n').filter(Boolean).map((l) => l.split(';'));
      return { status: r.status, tipo: r.headers.get('content-type') ?? '', nome: /filename="([^"]+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? '',
               total: Number(r.headers.get('x-total-linhas')), bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, linhas };
    };
    check('recepção não baixa as planilhas do faturamento → 403', (await baixar('/faturamento/painel.csv', 'recepcao')).status === 403
          && (await baixar(`/bank/accounts/${bc_id}/statement.csv`, 'recepcao')).status === 403);
    const xPn = await baixar(`/faturamento/painel.csv?convenio_id=${uni.id}`);
    const xPnTot = xPn.linhas.at(-1)!, xPnCab = xPn.linhas[0];
    check('painel em CSV: cabeçalho, uma linha por convênio e o total, vírgula decimal, BOM e nome com o período', xPn.status === 200 && /text\/csv/.test(xPn.tipo) && xPn.bom
          && /^ligasystem-painel-faturamento-\d{4}-\d{2}-\d{2}-a-\d{4}-\d{2}-\d{2}\.csv$/.test(xPn.nome) && xPnCab[0] === 'Convênio' && xPn.linhas.length === 3 && xPn.total === 2
          && xPn.linhas[1][0] === 'Unimed' && xPnTot[0] === 'TOTAL' && xPnTot[2] === xPn.linhas[1][2] && /^\d+(,\d+)?$/.test(xPnTot[2]), [xPn.nome, xPn.tipo, xPn.total, xPn.bom, xPn.linhas.length]);
    const xGl = await baixar(`/faturamento/glosas/analise.csv?convenio_id=${uni.id}`);
    const xGl1801 = xGl.linhas.find((l) => l[0] === '1801');
    check('glosas por motivo em CSV: descrição da Tabela 38 e sugestão', xGl.status === 200 && xGl.linhas[0][0] === 'Código TISS' && xGl1801?.[1] === 'PROCEDIMENTO INVÁLIDO'
          && !!xGl1801.at(-1)?.includes('vale recorrer'), xGl1801);
    const xGp = await baixar(`/faturamento/glosas/analise.csv?convenio_id=${uni.id}&dimensao=procedimento`);
    check('glosas por procedimento em CSV; dimensão inválida → 400', xGp.status === 200 && xGp.linhas[0][0] === 'Código' && xGp.linhas[0].includes('Taxa de glosa (%)') && xGp.linhas.length > 1
          && (await baixar('/faturamento/glosas/analise.csv?dimensao=paciente')).status === 400, xGp.linhas[0]);
    const xEx = await baixar(`/bank/accounts/${bc_id}/statement.csv?de=${bc_d(-30)}`);
    const xExR2 = xEx.linhas.find((l) => l[1] === 'TED UNIMED LIQUIDO'), xExNeg = xEx.linhas.find((l) => l[1] === 'PIX ENVIADO LAUDOS LTDA');
    check('extrato em CSV: saída negativa como número (sem apóstrofo) e repasse com bruto e retenções', xEx.status === 200 && xExNeg?.[3] === '-1234,56'
          && xExR2?.[3] === '797,72' && xExR2[5] === 'repasse_convenio' && xExR2[7] === '850' && xExR2[8] === '12,75' && xExR2[10] === '9,53', [xExNeg, xExR2]);
    const xRt = await baixar(`/accounting/reports/withholdings.csv?de=${rtComp}&ate=${rtComp}`);
    const xRc = await baixar(`/accounting/reports/withholdings.csv?de=${rtComp}&ate=${rtComp}&nivel=creditos`);
    check('retenções em CSV por convênio e por crédito', xRt.status === 200 && xRt.linhas[1]?.[1] === 'Unimed' && xRt.linhas[1].at(-2) === '52,28'
          && xRc.linhas[1]?.[3] === 'DP-98N-3' && xRc.linhas[1].at(-1) === '797,72', [xRt.linhas, xRc.linhas]);
    const xAud = await q1(`SELECT entity_id, diff->>'linhas' AS linhas FROM audit_logs WHERE entity = 'exportacao' ORDER BY created_at`);
    check('cada exportação fica na auditoria (qual, filtros e linhas)', ['painel_faturamento', 'analise_glosas_motivo', 'analise_glosas_procedimento', 'extrato_bancario', 'retencoes_convenio', 'retencoes_creditos']
          .every((k) => xAud.some((a: any) => a.entity_id === k)) && xAud.find((a: any) => a.entity_id === 'painel_faturamento')?.linhas === '2', xAud);

    section('98q. Planilhas da contabilidade: diário, balancete, razão, DRE e balanço');
    check('recepção não baixa os livros contábeis → 403', (await baixar(`/accounting/reports/trial-balance.csv?de=${rtComp}&ate=${rtComp}`, 'recepcao')).status === 403);
    const xDi = await baixar(`/accounting/entries.csv?competencia=${rtComp}&origem=retencao_convenio`);
    const xDiRet = xDi.linhas.filter((l) => l[4] === '1.1.04.001');
    check('diário em CSV: uma linha por partida, filtro de origem, débito da retenção e situação do estornado', xDi.status === 200 && xDi.bom && xDi.linhas[0][0] === 'Data'
          && xDi.nome === `ligasystem-diario-${rtComp}-retencao_convenio.csv` && xDi.total === xDi.linhas.length - 1 && xDi.linhas.slice(1).every((l) => l[2] === 'Retenções na fonte (convênio)' || l[2] === 'Estorno' || l[2].length > 0)
          && xDiRet.some((l) => l[6] === '52,28' && l[9] === 'lançado') && xDiRet.some((l) => /^estornado por /.test(l[9])), [xDi.nome, xDi.total, xDiRet]);
    const xBl = await baixar(`/accounting/reports/trial-balance.csv?de=${rtComp}&ate=${rtComp}`);
    const xBlTot = xBl.linhas.at(-1)!, xBlRet = xBl.linhas.find((l) => l[0] === '1.1.04.001');
    check('balancete em CSV: contas com movimento, código "1.1" como texto, saldo da retenção e linha de total que fecha', xBl.status === 200 && xBl.nome === `ligasystem-balancete-${rtComp}.csv`
          && xBlRet?.[8] === '52,28' && xBl.linhas.some((l) => l[0] === '1.1') && xBlTot[0] === 'TOTAL' && xBlTot[1] === 'Débitos = créditos' && xBlTot[6] === xBlTot[7] && xBl.total === rtBl.contas.length, [xBlRet, xBlTot]);
    const rtConta = rtBl.contas.find((c: any) => c.codigo === '1.1.04.001');
    const xRz = await baixar(`/accounting/reports/ledger.csv?conta_id=${rtConta.id}&de=${rtComp}&ate=${rtComp}`);
    check('razão em CSV: saldo anterior, movimentos e saldo final da conta', xRz.status === 200 && xRz.nome === `ligasystem-razao-1.1.04.001-${rtComp}.csv`
          && xRz.linhas[1][2] === 'Saldo anterior' && xRz.linhas.at(-1)![2] === 'Saldo final' && xRz.linhas.at(-1)![7] === '52,28' && xRz.total === xRz.linhas.length - 3, xRz.linhas);
    check('razão de conta sintética → 422', (await baixar(`/accounting/reports/ledger.csv?conta_id=${rtBl.contas.find((c: any) => c.codigo === '1.1.04').id}&de=${rtComp}&ate=${rtComp}`)).status === 422);
    const rtDre = (await ct_get(`/reports/income?de=${rtComp}&ate=${rtComp}`)).body;
    const xDr = await baixar(`/accounting/reports/income.csv?de=${rtComp}&ate=${rtComp}`);
    const xDrRes = xDr.linhas.find((l) => l[2] === 'Resultado do período');
    check('DRE em CSV: grupos, contas e subtotais com o mesmo resultado da tela', xDr.status === 200 && xDr.linhas[0].join() === 'Linha,Conta,Descrição,Valor'
          && xDr.linhas.some((l) => l[0] === 'grupo' && l[1] === '4.1') && Number(xDrRes?.[3]?.replace(',', '.')) === rtDre.resultado, [xDrRes, rtDre?.resultado, xDr.linhas.slice(0, 3)]);
    const rtBp = (await ct_get(`/reports/balance-sheet?competencia=${rtComp}`)).body;
    const xBp = await baixar(`/accounting/reports/balance-sheet.csv?competencia=${rtComp}`);
    check('balanço em CSV: ativo, passivo, PL com o resultado do exercício e passivo + PL', xBp.status === 200 && xBp.nome === `ligasystem-balanco-${rtComp}.csv`
          && Number(xBp.linhas.find((l) => l[2] === 'Total do ativo')?.[4]?.replace(',', '.')) === rtBp.ativo.total
          && xBp.linhas.some((l) => l[2].startsWith('Resultado do exercício')) && /fecha com o ativo/.test(xBp.linhas.at(-1)![2]) === rtBp.fechado, xBp.linhas.slice(-4));
    check('competência inválida → 400', (await baixar('/accounting/reports/balance-sheet.csv?competencia=2026-13')).status === 400);
    const xAc = await q1(`SELECT entity_id FROM audit_logs WHERE entity = 'exportacao' AND entity_id LIKE 'contabil_%'`);
    check('livros contábeis exportados ficam na auditoria', ['contabil_diario', 'contabil_balancete', 'contabil_razao', 'contabil_dre', 'contabil_balanco'].every((k) => xAc.some((a: any) => a.entity_id === k)), xAc);

    section('98r. Fluxo de caixa pelo banco: saldo inicial do extrato, crédito na data do banco e prazo pela mediana de 12 meses');
    const fx = async (qs: string) => (await call('faturamento', 'GET', `/api/v1/cash-flow?${qs}`)).body;
    const fxAm = addD(today(), 1);
    const fxBancos = (await call('faturamento', 'GET', '/api/v1/bank/accounts')).body;
    const fxB = await fx(`de=${fxAm}&ate=${addD(fxAm, 10)}`);
    check('sem saldo informado: saldo inicial = saldo das contas bancárias no início do período', fxB?.saldo_inicial === fxBancos?.totais?.saldo
          && fxB.saldo_inicial_origem?.origem === 'banco' && fxB.saldo_inicial_origem.contas.some((c: any) => c.apelido === 'Conta movimento' && c.extrato_ate)
          && fxB.dias[0].saldo_acumulado === Math.round((fxB.saldo_inicial + fxB.dias[0].entradas_previstas - fxB.dias[0].saidas_previstas) * 100) / 100,
          [fxB?.saldo_inicial, fxBancos?.totais, fxB?.saldo_inicial_origem]);
    const fxInf = await fx(`de=${fxAm}&ate=${addD(fxAm, 10)}&saldo_inicial=0`);
    check('saldo informado prevalece sobre o banco', fxInf?.saldo_inicial === 0 && fxInf.saldo_inicial_origem?.origem === 'informado');
    const fxAntes = await fx(`de=${bc_d(-40)}&ate=${bc_d(-35)}`);
    check('conta aberta depois do início do período fica de fora do saldo inicial', fxAntes?.saldo_inicial_origem?.contas_abertas_depois?.includes('Conta movimento')
          && !fxAntes.saldo_inicial_origem.contas.some((c: any) => c.apelido === 'Conta movimento'), fxAntes?.saldo_inicial_origem);
    // o demonstrativo DP-98N-3 diz crédito 20 dias atrás, mas o repasse caiu (conciliado) há 3 dias: vale a data do banco
    const fxUrl = `de=${bc_d(-25)}&ate=${today()}&saldo_inicial=0`;
    const fxDia = (r: any, d: string) => r?.dias?.find((x: any) => x.data === d)?.entradas_realizadas;
    const fx0 = await fx(fxUrl);
    await q1(`UPDATE insurer_payments SET credit_date = $2 WHERE id = $1`, [rpP3, bc_d(-20)]);
    const fx1 = await fx(fxUrl);
    check('repasse conciliado entra no realizado na data do banco, não na do demonstrativo', fxDia(fx0, bc_d(-3)) >= 850 && fxDia(fx1, bc_d(-3)) === fxDia(fx0, bc_d(-3))
          && fxDia(fx1, bc_d(-20)) === fxDia(fx0, bc_d(-20)), [fxDia(fx0, bc_d(-3)), fxDia(fx1, bc_d(-3)), fxDia(fx0, bc_d(-20)), fxDia(fx1, bc_d(-20))]);
    const uniNome = (await q1(`SELECT name FROM insurers WHERE id = $1`, [uni.id]))[0].name;
    // pagamento de mais de 12 meses atrás não entra no prazo
    const fxPrz0 = fx1?.prazos_convenio?.find((p: any) => p.convenio === uniNome);
    await rpNovo(uni.id, 'DP-98R-ANTIGO', addD(today(), -400), 10);
    const fxPrz = (await fx(fxUrl))?.prazos_convenio?.find((p: any) => p.convenio === uniNome);
    const fxDias = (await q1(
      `SELECT coalesce((SELECT bl.posted_on FROM bank_line_insurer_payments v JOIN bank_statement_lines bl ON bl.id = v.line_id WHERE v.insurer_payment_id = ip.id), ip.credit_date)
              - (f.billed_at AT TIME ZONE 'America/Sao_Paulo')::date AS d
         FROM insurer_payments ip JOIN insurer_payment_items pi ON pi.payment_id = ip.id AND pi.paid_amount > 0 JOIN financial_records f ON f.id = pi.financial_record_id
        WHERE ip.insurer_id = $1 AND ip.status = 'registrado'
          AND coalesce((SELECT bl.posted_on FROM bank_line_insurer_payments v JOIN bank_statement_lines bl ON bl.id = v.line_id WHERE v.insurer_payment_id = ip.id), ip.credit_date) >= $2::date - 365`,
      [uni.id, today()])).map((r: any) => Number(r.d)).sort((a: number, b: number) => a - b);
    const fxMed = fxDias.length % 2 ? fxDias[(fxDias.length - 1) / 2] : Math.round((fxDias[fxDias.length / 2 - 1] + fxDias[fxDias.length / 2]) / 2);
    check('prazo do convênio: mediana dos pagamentos dos últimos 12 meses, com a média ao lado e quantos pela data do banco',
          fxPrz?.pagamentos === fxDias.length && fxPrz0?.pagamentos === fxPrz.pagamentos && fxPrz.prazo_dias === Math.max(0, fxMed)
          && typeof fxPrz.media_dias === 'number' && fxPrz.conciliados_no_banco >= 3 && /mediana de \d+ pagamento\(s\) em 12 meses, \d+ pela data do banco/.test(fxPrz.base),
          [fxPrz0, fxPrz, fxDias, fxMed]);

    section('98s. Margem por convênio: receita líquida da glosa, custo por absorção do procedimento e margem');
    const mgComp = today().slice(0, 7);
    const r2t = (v: number) => Math.round(v * 100) / 100;
    const mg = async (qs: string, key: keyof typeof KEYS = 'faturamento') => call(key, 'GET', `/api/v1/faturamento/margem?${qs}`);
    check('recepção não vê a margem → 403', (await mg('', 'recepcao')).status === 403);
    const mgPad = (await mg('')).body;
    const mgAnt = (() => { const [a, m] = mgComp.split('-').map(Number); return m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, '0')}`; })();
    check('padrão: a competência anterior (o mês corrente ainda não tem as despesas todas)', mgPad?.periodo?.de === mgAnt && mgPad.periodo.ate === mgAnt, mgPad?.periodo);
    check('competência final antes da inicial → 400; mais de 12 → 400', (await mg(`de=${mgComp}&ate=${mgAnt}`)).body?.erro?.codigo === 'PERIODO_INVALIDO'
          && (await mg(`de=${Number(mgComp.slice(0, 4)) - 2}-01&ate=${mgComp}`)).body?.erro?.codigo === 'PERIODO_LONGO');
    const mgR = (await mg(`de=${mgComp}&ate=${mgComp}`)).body;
    const [mgN] = await q1(`SELECT count(*)::int AS n FROM appointments a JOIN financial_records f ON f.appointment_id = a.id
                             WHERE a.status = 'realizado' AND f.status NOT IN ('cancelado','negado') AND to_char((a.start_at AT TIME ZONE 'America/Sao_Paulo')::date, 'YYYY-MM') = $1`, [mgComp]);
    const mgSoma = (k: string) => Math.round(mgR.por_convenio.reduce((s: number, c: any) => s + c[k], 0) * 100) / 100;
    check('base: atendimentos realizados da competência; convênios somam o total', mgR?.total?.atendimentos === mgN.n && mgN.n > 0
          && mgSoma('margem') === mgR.total.margem && mgSoma('custo') === mgR.total.custo && mgSoma('receita_liquida') === mgR.total.receita_liquida, [mgN, mgR?.total]);
    check('receita líquida = prevista − glosa perdida; margem = líquida − custo; pior caso = margem − em disputa',
          [mgR.total, ...mgR.por_convenio].every((x: any) => Math.abs(x.receita_liquida - (x.receita_prevista - x.glosa_perdida)) < 0.01
            && Math.abs(x.margem - (x.receita_liquida - x.custo)) < 0.01 && Math.abs(x.margem_se_perder_disputa - (x.margem - x.em_disputa)) < 0.01), mgR?.total);
    check('ordenado da pior margem para a melhor, com Particular à parte',
          mgR.por_convenio.every((c: any, k: number, xs: any[]) => k === 0 || xs[k - 1].margem <= c.margem) && mgR.por_convenio.some((c: any) => c.id === 'particular' && c.nome === 'Particular'), mgR.por_convenio.map((c: any) => [c.nome, c.margem]));
    const mgCst = (await call('faturamento', 'GET', `/api/v1/costs/report?competencia=${mgComp}`)).body;
    const mgUni = mgR.por_convenio.find((c: any) => c.id === uni.id);
    const mgP = mgUni?.procedimentos?.find((p: any) => p.id && mgCst?.procedimentos?.some((x: any) => x.id === p.id && x.custo_estimado > 0));
    const mgPc = mgCst?.procedimentos?.find((x: any) => x.id === mgP?.id);
    check('custo do procedimento no convênio = custo estimado da tela de custos × atendimentos', !!mgP && Math.abs(mgP.custo - mgPc.custo_estimado * mgP.atendimentos) < 0.02
          && mgP.custo_por_atendimento === mgPc.custo_estimado, [mgP, mgPc]);
    check('Unimed: glosa perdida e em disputa vindas das glosas das contas', mgUni && mgUni.glosa_perdida >= 0 && mgUni.glosa_perdida + mgUni.em_disputa > 0
          && mgUni.procedimentos.every((p: any, k: number, xs: any[]) => k === 0 || xs[k - 1].margem <= p.margem), mgUni);
    const mgPart = (await mg(`de=${mgComp}&ate=${mgComp}&convenio_id=particular`)).body;
    check('filtro Particular: só o particular, recebido = particular pago', mgPart?.por_convenio?.length === 1 && mgPart.por_convenio[0].id === 'particular'
          && mgPart.total.glosa_perdida === 0 && mgPart.total.recebido <= mgPart.total.receita_prevista, mgPart?.total);
    check('prejuízo: só procedimentos com margem negativa, do pior ao melhor', mgR.prejuizo.every((p: any, k: number, xs: any[]) => p.margem < 0 && (k === 0 || xs[k - 1].margem <= p.margem)));
    const xMg = await baixar(`/faturamento/margem.csv?de=${mgComp}&ate=${mgComp}`);
    const xMgP = await baixar(`/faturamento/margem.csv?de=${mgComp}&ate=${mgComp}&nivel=convenio_procedimento`);
    check('margem em CSV: por convênio com TOTAL e por convênio e procedimento', xMg.status === 200 && xMg.nome === `ligasystem-margem-convenio-${mgComp}.csv`
          && xMg.linhas[0][0] === 'Convênio' && xMg.linhas.at(-1)![0] === 'TOTAL' && xMg.total === mgR.por_convenio.length + 1
          && xMgP.total === mgR.por_convenio.reduce((s: number, c: any) => s + c.procedimentos.length, 0) && xMgP.linhas[0].slice(0, 3).join() === 'Convênio,Código,Procedimento', [xMg.nome, xMg.total, xMgP.total]);
    check('exportação da margem na auditoria', (await q1(`SELECT 1 FROM audit_logs WHERE entity = 'exportacao' AND entity_id = 'margem_convenio_procedimento'`)).length === 1);

    section('98t. Simulador de reajuste: margem nova, reajuste para empatar e para a margem alvo, sem gravar nada');
    const sim = async (b: any, key: keyof typeof KEYS = 'faturamento') => call(key, 'POST', '/api/v1/faturamento/margem/simulacao', { de: mgComp, ate: mgComp, ...b });
    const [simAud0] = await q1(`SELECT count(*)::int AS n FROM audit_logs`);
    check('recepção não simula → 403', (await sim({}, 'recepcao')).status === 403);
    check('dois cenários para o mesmo convênio → 400; convênio sem atendimento → 422', (await sim({ cenarios: [{ convenio_id: uni.id }, { convenio_id: uni.id }] })).status === 400
          && (await sim({ cenarios: [{ convenio_id: '00000000-0000-4000-8000-0000000000aa', reajuste_pct: 5 }] })).body?.erro?.codigo === 'CONVENIO_SEM_ATENDIMENTO');
    const s0 = (await sim({})).body;
    check('sem cenário: simulado = hoje em todos os convênios', s0?.total?.simulado?.margem === mgR.total.margem && s0.total.simulado.ganho === 0
          && s0.por_convenio.every((c: any) => c.simulado.margem === c.atual.margem && c.cenario === null) && /nada foi gravado/.test(s0.aviso), s0?.total);
    const sPre = mgUni.procedimentos.find((p: any) => p.margem < 0 && p.id);
    const s10 = (await sim({ cenarios: [{ convenio_id: uni.id, reajuste_pct: 10 }] })).body;
    const s10U = s10?.por_convenio?.find((c: any) => c.id === uni.id), s10P = s10U?.procedimentos?.find((p: any) => p.id === sPre?.id);
    const s10B = s10?.por_convenio?.find((c: any) => c.id !== uni.id && c.atual.margem !== undefined);
    check('reajuste de 10% na Unimed: receita prevista × 1,1, mesma taxa de glosa, custo igual; os outros convênios não mudam',
          !!sPre && Math.abs(s10P.simulado.receita_prevista - r2t(sPre.receita_prevista * 1.1)) < 0.02 && s10P.simulado.custo === sPre.custo
          && Math.abs(s10P.simulado.glosa_perdida - r2t(s10P.simulado.receita_prevista * sPre.glosa_perdida / sPre.receita_prevista)) < 0.02
          && Math.abs(s10U.simulado.ganho - (s10U.simulado.margem - s10U.atual.margem)) < 0.01 && s10U.simulado.ganho > 0
          && s10B?.simulado?.margem === s10B?.atual?.margem && s10U.cenario?.reajuste_pct === 10, [sPre, s10P]);
    const emp = s10P?.simulado?.reajuste_para_empatar_pct;
    const sEmp = (await sim({ margem_alvo_pct: 20, cenarios: [{ convenio_id: uni.id, reajuste_pct: 10, procedimentos: [{ procedimento_id: sPre?.id, reajuste_pct: emp }] }] })).body;
    const sEmpP = sEmp?.por_convenio?.find((c: any) => c.id === uni.id)?.procedimentos?.find((p: any) => p.id === sPre?.id);
    check('aplicar o "reajuste para empatar" no procedimento zera o prejuízo (por pouco); reajuste próprio vale sobre o geral',
          emp > 0 && sEmpP?.simulado?.reajuste_pct === emp && sEmpP.simulado.margem >= 0 && sEmpP.simulado.margem <= sPre.receita_prevista * 0.0011 + 0.02
          && !sEmp.ainda_com_prejuizo.some((p: any) => p.id === sPre.id && p.convenio === mgUni.nome), [emp, sEmpP?.simulado]);
    const alvoR = sEmpP?.simulado?.reajuste_para_alvo_pct;
    const sAlvo = (await sim({ margem_alvo_pct: 20, cenarios: [{ convenio_id: uni.id, procedimentos: [{ procedimento_id: sPre?.id, reajuste_pct: alvoR }] }] })).body;
    const sAlvoP = sAlvo?.por_convenio?.find((c: any) => c.id === uni.id)?.procedimentos?.find((p: any) => p.id === sPre?.id);
    check('"reajuste para a margem alvo" (20%) leva o procedimento a pelo menos 20% de margem', alvoR > emp && sAlvoP?.simulado?.margem_pct >= 20 && sAlvoP.simulado.margem_pct < 20.2, [alvoR, sAlvoP?.simulado]);
    const sG0 = (await sim({ cenarios: [{ convenio_id: uni.id, glosa_meta_pct: 0 }] })).body?.por_convenio?.find((c: any) => c.id === uni.id);
    check('meta de glosa zero: sem glosa perdida, margem sobe exatamente a glosa perdida de hoje', sG0?.simulado?.glosa_perdida === 0
          && Math.abs(sG0.simulado.ganho - mgUni.glosa_perdida) < 0.02, [sG0?.simulado, mgUni.glosa_perdida]);
    const [simAud] = await q1(`SELECT count(*)::int AS n FROM audit_logs`);
    check('nada gravado: margem de hoje igual depois das simulações e nenhuma linha nova na auditoria', (await mg(`de=${mgComp}&ate=${mgComp}`)).body?.total?.margem === mgR.total.margem
          && simAud.n === simAud0.n, [simAud0, simAud]);
    check('reajuste acima de 1000% → 400', (await sim({ cenarios: [{ convenio_id: uni.id, reajuste_pct: 1001 }] })).status === 400);

    section('98u. Reajuste de tabela com vigência: aditivo, preço pela data do atendimento, contas atualizadas, cancelamento e histórico');
    const ad = async (b: any, key: keyof typeof KEYS = 'faturamento', conv = BRAD) => call(key, 'POST', `/api/v1/insurers/${conv}/amendments`, b);
    const adCob = async () => ((await call('faturamento', 'GET', `/api/v1/insurers/${BRAD}/coverage`)).body?.procedimentos ?? []).find((p: any) => p.id === ONC1);
    const adVal = async (agId: string) => Number((await call('faturamento', 'GET', `/api/v1/appointments/${agId}`)).body?.financeiro?.valor_previsto);
    const adAg = async (d: string, hora: string) => call('recepcao', 'POST', '/api/v1/appointments', { procedimento_id: '10101012-ONC1', inicio: `${d}T${hora}:00-03:00`,
      sala_id: '40000000-0000-4000-8000-000000000002', profissional_id: DRA_ANA, paciente: { cpf: '14142135651' }, convenio_id: BRAD });
    const partId = ((await call('faturamento', 'GET', '/api/v1/insurers')).body?.convenios ?? []).find((c: any) => c.tipo === 'particular')?.id;
    check('recepção não registra aditivo → 403; sem reajuste nem itens → 400; Particular → 422; vigência de mais de um ano atrás → 422',
          (await ad({ numero: 'X', vigencia: today(), reajuste_pct: 5 }, 'recepcao')).status === 403 && (await ad({ numero: 'X', vigencia: today() })).status === 400
          && (await ad({ numero: 'X', vigencia: today(), reajuste_pct: 5 }, 'faturamento', partId)).body?.erro?.codigo === 'CONVENIO_PARTICULAR'
          && (await ad({ numero: 'X', vigencia: addD(today(), -400), reajuste_pct: 5 })).body?.erro?.codigo === 'VIGENCIA_ANTIGA');
    const adP0 = (await adCob())?.efetiva?.valor_previsto;
    const adD1 = weekday(5), adD2 = weekday(70);
    const adA1 = await adAg(adD1, '17:00'), adA2 = await adAg(adD2, '17:00');
    check('atendimentos antes do aditivo no preço de hoje', adA1.status === 201 && adA2.status === 201 && adP0 > 0 && (await adVal(adA2.body.id)) === adP0, [adA1.body?.erro ?? adA1.status, adA2.body?.erro ?? adA2.status, adP0]);
    const adV1 = addD(today(), 30);
    const ad1 = await ad({ numero: 'AD-98U-1', vigencia: adV1, reajuste_pct: 10, motivo: 'Reajuste anual negociado' });
    const ad1P = ad1.body?.precos ?? ad1.body?.aditivo?.precos;
    const adP1 = Math.round(adP0 * 1.1 * 100) / 100;
    check('aditivo de 10% a partir de daqui a 30 dias: preço novo de cada regra coberta; conta aberta depois da vigência atualizada, antes não',
          ad1.status === 201 && ad1.body.aditivo.situacao === 'agendado' && ad1P.some((p: any) => p.procedimento_id === ONC1 && p.preco_antes === adP0 && p.preco_novo === adP1)
          && ad1.body.contas.contas_atualizadas_lista.some((c: any) => c.protocolo === adA2.body.protocolo && c.preco_novo === adP1)
          && (await adVal(adA2.body.id)) === adP1 && (await adVal(adA1.body.id)) === adP0, [ad1.status, ad1.body?.erro, ad1.body?.contas]);
    const adD3 = (() => { let n = 72; while (weekday(n) === adD2) n++; return weekday(n); })();   // fim de semana pode juntar +70 e +72 na mesma segunda
    const adA3 = await adAg(adD3, '17:00');
    check('agendamento novo depois da vigência já sai no preço novo', adA3.status === 201 && Number(adA3.body.financeiro?.valor_previsto) === adP1, adA3.body?.financeiro ?? adA3.body);
    const adC1 = await adCob();
    check('tabela de cobertura: preço de hoje e o próximo reajuste com o aditivo', adC1?.efetiva?.valor_previsto === adP0
          && adC1.efetiva.proximo_reajuste?.numero === 'AD-98U-1' && adC1.efetiva.proximo_reajuste.valor === adP1 && adC1.efetiva.proximo_reajuste.vigencia === adV1, adC1?.efetiva);
    check('mudar o preço na tabela de cobertura de regra com aditivo → 422 (use um aditivo)', (await call('faturamento', 'PUT', `/api/v1/insurers/${BRAD}/coverage`,
          { regras: [{ procedimento_id: ONC1, coberto: true, valor: adP0 + 1 }] })).body?.erro?.codigo === 'PRECO_COM_ADITIVO');
    check('número repetido → 409; outro aditivo na mesma data para o mesmo preço → 409', (await ad({ numero: 'AD-98U-1', vigencia: addD(today(), 40), reajuste_pct: 1 })).body?.erro?.codigo === 'ADITIVO_JA_EXISTE'
          && (await ad({ numero: 'AD-98U-X', vigencia: adV1, itens: [{ procedimento_id: ONC1, preco: 1 }] })).body?.erro?.codigo === 'PRECO_JA_REAJUSTADO_NA_DATA');
    check('item de procedimento sem cobertura no convênio → 422', (await ad({ numero: 'AD-98U-Y', vigencia: adV1, itens: [{ procedimento_id: '00000000-0000-4000-8000-0000000000ab', preco: 1 }] })).body?.erro?.codigo === 'PROCEDIMENTO_SEM_COBERTURA');
    const ad2 = await ad({ numero: 'AD-98U-2', vigencia: addD(today(), 60), itens: [{ procedimento_id: ONC1, preco: 999 }] });
    check('aditivo com preço próprio do procedimento: só ele muda, e a conta depois dessa vigência vai para 999', ad2.status === 201 && ad2.body.aditivo.precos.length >= 1
          && ad2.body.aditivo.precos.every((p: any) => p.procedimento_id === ONC1) && (await adVal(adA2.body.id)) === 999 && (await adVal(adA3.body.id)) === 999, ad2.body?.contas ?? ad2.body);
    // retroativo: a conta faturada (11o) fica com o preço antigo e entra na cobrança complementar
    const ad3 = await ad({ numero: 'AD-98U-3', vigencia: addD(today(), -10), itens: [{ procedimento_id: ONC1, reajuste_pct: 5 }] });
    const adP3 = Math.round(adP0 * 1.05 * 100) / 100;
    const ad3F = ad3.body?.contas?.faturadas_preco_antigo?.find((c: any) => c.conta_id === contaA?.id);
    check('aditivo retroativo: conta aberta no período atualizada; faturada listada com a diferença para cobrança complementar', ad3.status === 201 && ad3.body.aditivo.situacao === 'vigente'
          && (await adVal(adA1.body.id)) === adP3 && ad3F?.preco_novo === adP3 && ad3F.diferenca === Math.round((adP3 - ad3F.valor_conta) * 100) / 100 && ad3.body.contas.complemento >= ad3F.diferenca
          && (await adVal(adA2.body.id)) === 999, [ad3.body?.contas, ad3.body?.erro]);
    const adAu = ((await call('faturamento', 'GET', `/api/v1/account-audits?de=${DA}&ate=${DA}&convenio_id=${BRAD}&situacao=todas`)).body?.contas ?? []).find((c: any) => c.id === contaA?.id);
    check('auditoria de contas compara com o preço vigente na data do atendimento', adAu?.achados?.some((a: any) => a.codigo === 'VALOR_DIVERGENTE' && /vigente na data/.test(a.mensagem) && a.mensagem.includes(adP3.toFixed(2))), adAu?.achados);
    const ad2C = await call('faturamento', 'POST', `/api/v1/insurers/${BRAD}/amendments/${ad2.body?.aditivo?.id}/cancel`, { motivo: 'Proposta recusada pela operadora' });
    check('cancelar aditivo agendado: preços saem e as contas voltam ao preço anterior', ad2C.status === 200 && ad2C.body.aditivo.situacao === 'cancelado'
          && (await adVal(adA2.body.id)) === adP1 && (await adVal(adA3.body.id)) === adP1 && ad2C.body.contas.atualizadas >= 2, ad2C.body);
    check('cancelar de novo → 422; cancelar aditivo já vigente → 422', (await call('faturamento', 'POST', `/api/v1/insurers/${BRAD}/amendments/${ad2.body?.aditivo?.id}/cancel`, { motivo: 'de novo, teste' })).body?.erro?.codigo === 'ADITIVO_CANCELADO'
          && (await call('faturamento', 'POST', `/api/v1/insurers/${BRAD}/amendments/${ad3.body?.aditivo?.id}/cancel`, { motivo: 'Erro de digitação' })).body?.erro?.codigo === 'ADITIVO_VIGENTE');
    const adL = (await call('faturamento', 'GET', `/api/v1/insurers/${BRAD}/amendments`)).body;
    check('lista de aditivos com a situação de cada um', ['AD-98U-1:agendado', 'AD-98U-2:cancelado', 'AD-98U-3:vigente'].every((x) => adL?.aditivos?.some((a: any) => `${a.numero}:${a.situacao}` === x)), adL?.aditivos);
    const adH = (await call('faturamento', 'GET', `/api/v1/insurers/${BRAD}/price-history?procedimento_id=${ONC1}`)).body;
    const adHg = adH?.precos?.find((p: any) => p.plano_id === null);
    check('histórico de preço: base, o de hoje (retroativo) e o próximo, sem o cancelado', adHg?.preco_base === adP0 && adHg.preco_hoje === adP3
          && adHg.historico.map((h: any) => h.aditivo).join() === 'AD-98U-3,AD-98U-1' && adHg.proximo?.aditivo === 'AD-98U-1', adHg);
    const adAud = ((await call('faturamento', 'GET', `/api/v1/audit?entidade_id=${BRAD}`)).body?.eventos ?? []).map((e: any) => e.acao);
    check('auditoria do convênio: aditivos e cancelamento', adAud.filter((x: string) => x === 'aditivo').length === 3 && adAud.includes('aditivo_cancelado'), adAud);
    const adVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM coverage_price_history)::int + (SELECT count(*) FROM insurer_price_amendments)::int AS n`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga aditivos nem preços', adVida === 0, adVida);

    section('98v. Cobrança complementar de reajuste: complemento da conta em lote, lote complementar no XSD, absorção no relote e demonstrativo somando as guias');
    const cpConta = contaA?.id as string;
    const cpPost = (b: any, key: keyof typeof KEYS = 'faturamento') => call(key, 'POST', '/api/v1/faturamento/complementos', b);
    const cpV = async (id: string) => Number((await q1(`SELECT amount_expected FROM financial_records WHERE id = $1`, [id]))[0]?.amount_expected);
    const cpLista = async (qs = '') => (await call('faturamento', 'GET', `/api/v1/faturamento/complementos?convenio_id=${BRAD}${qs}`)).body;
    const cpProntas = async () => (await call('faturamento', 'GET', `/api/v1/tiss/faturamento?convenio_id=${BRAD}`)).body;
    const cpCancel = (id: string, motivo = 'Operadora pediu para refaturar') => call('faturamento', 'POST', `/api/v1/faturamento/complementos/${id}/cancel`, { motivo });
    check('recepção não registra complemento → 403; sem contas → 400', (await cpPost({ contas: [cpConta] }, 'recepcao')).status === 403 && (await cpPost({ contas: [] })).status === 400);
    const cpAntes = ad3F?.valor_conta;
    const cpL = await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: BRAD, tipo_guia: 'consulta', contas: [cpConta] });
    const cpGuia = cpL.body?.itens?.[0]?.guia;
    check('conta faturada com o preço de antes do aditivo retroativo vai para um lote de consultas', cpL.status === 201 && cpL.body.total === cpAntes, cpL.body);
    const cpFora = ad3.body?.contas?.faturadas_preco_antigo?.find((c: any) => c.conta_id !== cpConta && !c.em_lote);
    const cp1 = await cpPost({ contas: [cpConta, cpFora?.conta_id], aditivo_id: ad3.body?.aditivo?.id });
    const cpR = cp1.body?.registrados?.[0];
    check('complemento da conta em lote = preço vigente na data − valor cobrado; a faturada ainda fora de lote é atualizada direto',
          cp1.status === 201 && cp1.body.registrados.length === 1 && cpR.conta_id === cpConta && cpR.preco_antes === cpAntes && cpR.preco_novo === adP3
          && cpR.complemento === Math.round((adP3 - cpAntes) * 100) / 100 && cp1.body.total === cpR.complemento
          && cp1.body.atualizadas.some((x: any) => x.conta_id === cpFora?.conta_id && x.preco_novo === adP3), cp1.body);
    check('valor das duas contas já no preço vigente (entra no saldo a receber, painel e margem)', (await cpV(cpConta)) === adP3 && (await cpV(cpFora?.conta_id)) === adP3);
    const cpDe2 = await cpPost({ contas: [cpConta] });
    check('pedir de novo: ignorada (complemento aberto fora de lote); aditivo de outro convênio → 422',
          cpDe2.body?.registrados?.length === 0 && /complemento aberto/.test(cpDe2.body?.ignoradas?.[0]?.motivo ?? '')
          && (await cpPost({ contas: [contaRm.id], aditivo_id: ad3.body?.aditivo?.id })).body?.erro?.codigo === 'ADITIVO_DE_OUTRO_CONVENIO', cpDe2.body);
    const cpP = await cpProntas();
    const cpPr = cpP?.complementos?.find((c: any) => c.complemento?.id === cpR?.id);
    check('complemento nas prontas para lote, com a guia original e o aditivo; a conta não volta às prontas',
          cpPr?.valor === cpR?.complemento && cpPr.complemento.guia_original === cpGuia && cpPr.complemento.aditivo === 'AD-98U-3' && !cpP.contas.some((c: any) => c.conta_id === cpConta), cpPr);
    const cpL2 = await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: BRAD, tipo_guia: 'consulta', complementar: true, contas: [cpR?.id] });
    const cpB2 = await xmlLote(cpL2.body?.xml_url ?? '/x'), cpX2 = cpB2.toString('latin1');
    check('lote complementar válido no XSD: guia nova com o valor da diferença, a guia original citada e o aditivo',
          cpL2.status === 201 && cpL2.body.complementar === true && cpL2.body.total === cpR.complemento && cpL2.body.itens[0].complemento_id === cpR.id
          && xsdOk(cpB2) === 'ok' && cpL2.body.itens[0].guia !== cpGuia && cpX2.includes(`<ans:valorProcedimento>${cpR.complemento.toFixed(2)}</ans:valorProcedimento>`)
          && cpX2.includes(`Cobranca complementar da guia ${cpGuia}`) && cpX2.includes('AD-98U-3'), [cpL2.body, xsdOk(cpB2)]);
    check('complemento em lote: lista mostra o lote; cancelar → 409', (await cpLista('&situacao=em_lote'))?.complementos?.some((c: any) => c.id === cpR.id && c.lote?.numero === cpL2.body.numero)
          && (await cpCancel(cpR.id)).body?.erro?.codigo === 'COMPLEMENTO_EM_LOTE');
    await call('faturamento', 'POST', `/api/v1/tiss/lotes/${cpL2.body.id}/cancelar`, { motivo: 'Refazer o complemento' });
    const cpC = await cpCancel(cpR.id);
    check('lote complementar cancelado devolve o complemento; cancelado, o valor da conta volta ao de antes',
          cpC.status === 200 && cpC.body.situacao === 'cancelado' && (await cpV(cpConta)) === cpAntes && (await cpCancel(cpR.id)).body?.erro?.codigo === 'COMPLEMENTO_ENCERRADO', cpC.body);
    // complemento pendente e a guia original relotada: ela já sai pelo preço novo e o complemento é absorvido
    const cp2 = (await cpPost({ contas: [cpConta] })).body?.registrados?.[0];
    await call('faturamento', 'POST', `/api/v1/tiss/lotes/${cpL.body.id}/cancelar`, { motivo: 'Relote pelo preço novo' });
    check('guia original fora de lote: o complemento sai das prontas', !(await cpProntas())?.complementos?.some((c: any) => c.complemento?.id === cp2?.id));
    const cpL4 = await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: BRAD, tipo_guia: 'consulta', contas: [cpConta] });
    check('relote da guia original: mesmo número, preço novo, complemento absorvido', cpL4.status === 201 && cpL4.body.itens[0].guia === cpGuia && cpL4.body.total === adP3
          && cpL4.body.complementos_absorvidos === 1 && (await cpLista('&situacao=absorvido'))?.complementos?.some((c: any) => c.id === cp2?.id), cpL4.body);
    // outro aditivo retroativo: a conta, agora em lote pelo preço de AD-98U-3, ganha novo complemento
    const ad4 = await ad({ numero: 'AD-98V-1', vigencia: addD(today(), -5), itens: [{ procedimento_id: ONC1, reajuste_pct: 2 }] });
    const ad4F = ad4.body?.contas?.faturadas_preco_antigo?.find((c: any) => c.conta_id === cpConta);
    const cp3 = (await cpPost({ contas: [cpConta], aditivo_id: ad4.body?.aditivo?.id })).body?.registrados?.[0];
    check('segundo aditivo: novo complemento sobre o preço já cobrado', ad4F?.em_lote === true && cp3?.complemento === ad4F.diferenca && cp3.preco_antes === adP3, [ad4F, cp3]);
    const cpL5 = await call('faturamento', 'POST', '/api/v1/tiss/lotes', { convenio_id: BRAD, tipo_guia: 'consulta', complementar: true });
    const cpG5 = cpL5.body?.itens?.find((i: any) => i.complemento_id === cp3?.id)?.guia;
    check('lote complementar com todas as prontas do convênio', cpL5.status === 201 && !!cpG5 && cpL5.body.total === cp3.complemento, cpL5.body);
    // demonstrativo da operadora pagando a guia original e a complementar (com glosa de R$ 5 no complemento)
    const cpSaldo = async () => (await call('faturamento', 'GET', `/api/v1/receivables?situacao=todos&convenio_id=${BRAD}`)).body?.atendimentos?.find((a: any) => a.protocolo === ad3F?.protocolo)?.saldo;
    const cpS0 = await cpSaldo();   // a conta já teve pagamento/glosa nas seções anteriores: a guia original paga o que falta dela
    const cpLib = Math.round((cp3.complemento - 5) * 100) / 100, cpLibO = Math.round((cpS0 - cp3.complemento) * 100) / 100;
    const cpTot = Math.round((adP3 + cp3.complemento) * 100) / 100, cpLibT = Math.round((cpLibO + cpLib) * 100) / 100;
    const cpDem = demonstrativo('DEM-98V-1', `<ans:demonstrativoAnaliseConta>
        <ans:cabecalhoDemonstrativo><ans:registroANS>005711</ans:registroANS><ans:numeroDemonstrativo>DEM-98V-1</ans:numeroDemonstrativo>
          <ans:nomeOperadora>Bradesco</ans:nomeOperadora><ans:numeroCNPJ>11222333000181</ans:numeroCNPJ><ans:dataEmissao>${hojeSP}</ans:dataEmissao></ans:cabecalhoDemonstrativo>
        <ans:dadosPrestador><ans:dadosContratado><ans:codigoPrestadorNaOperadora>HOSP-778</ans:codigoPrestadorNaOperadora></ans:dadosContratado><ans:CNES>2077485</ans:CNES></ans:dadosPrestador>
        <ans:dadosConta><ans:dadosProtocolo><ans:numeroLotePrestador>${cpL4.body.numero}</ans:numeroLotePrestador>
          <ans:numeroProtocolo>202600777</ans:numeroProtocolo><ans:dataProtocolo>2026-12-09</ans:dataProtocolo><ans:situacaoProtocolo>3</ans:situacaoProtocolo>
          ${guiaDem({ guia: cpGuia, sit: '3', inf: adP3, lib: cpLibO, gl: adP3 - cpLibO > 0.004 ? Math.round((adP3 - cpLibO) * 100) / 100 : undefined, cod: adP3 - cpLibO > 0.004 ? codGl : undefined })}${guiaDem({ guia: cpG5, sit: '3', inf: cp3.complemento, lib: cpLib, gl: 5, cod: codGl })}
          <ans:valorInformadoProtocolo>${cpTot.toFixed(2)}</ans:valorInformadoProtocolo><ans:valorProcessadoProtocolo>${cpTot.toFixed(2)}</ans:valorProcessadoProtocolo>
          <ans:valorLiberadoProtocolo>${cpLibT.toFixed(2)}</ans:valorLiberadoProtocolo></ans:dadosProtocolo></ans:dadosConta>
        <ans:valorInformadoGeral>${cpTot.toFixed(2)}</ans:valorInformadoGeral><ans:valorProcessadoGeral>${cpTot.toFixed(2)}</ans:valorProcessadoGeral>
        <ans:valorLiberadoGeral>${cpLibT.toFixed(2)}</ans:valorLiberadoGeral><ans:valorGlosaGeral>${(cpTot - cpLibT).toFixed(2)}</ans:valorGlosaGeral>
      </ans:demonstrativoAnaliseConta>`);
    const cpPv = (await call('faturamento', 'POST', '/api/v1/tiss/demonstrativos', { xml: cpDem })).body?.demonstrativos?.[0];
    const cpG1 = cpPv?.guias?.find((g: any) => g.guia === cpGuia), cpG2 = cpPv?.guias?.find((g: any) => g.guia === cpG5);
    check('demonstrativo: guia original e complementar da mesma conta se somam (pago e glosa)', cpG1?.acao === 'registrar' && cpG1.liberado === cpLibT && cpS0 > cp3.complemento
          && cpG1.glosado === Math.round((cpS0 - cpLibT) * 100) / 100 && cpG2?.acao === 'pular' && /Somada à guia/.test(cpG2.motivo), cpPv);
    const cpCf = await call('faturamento', 'POST', '/api/v1/tiss/demonstrativos', { xml: cpDem, previa: false });
    check('confirmado: conta quitada (preço novo pago, glosa de R$ 5 no complemento)', cpCf.status === 200 && (await cpSaldo()) === 0, [cpCf.body?.demonstrativos?.[0]?.retorno, cpCf.body?.erro]);
    await call('faturamento', 'POST', `/api/v1/tiss/lotes/${cpL5.body.id}/cancelar`, { motivo: 'Teste: complemento já recebido' });
    check('complemento já recebido não pode ser cancelado → 422', (await cpCancel(cp3.id)).body?.erro?.codigo === 'COMPLEMENTO_JA_RECEBIDO');
    const cpAud = (await q1(`SELECT action FROM audit_logs WHERE entity = 'price_complement'`)).map((e: any) => e.action);
    check('auditoria: complementos registrados e cancelado', cpAud.filter((x: string) => x === 'complemento_registrado').length >= 3 && cpAud.includes('complemento_cancelado'), cpAud);
    const cpVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT count(*)::int AS n FROM price_complements`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga complementos', cpVida === 0, cpVida);

    section('98w. Banco × contabilidade: saldo do extrato contra a conta de Bancos, com o que explica a diferença do mês');
    const bkTar = bc_l('TARIFA PACOTE SERVICOS'), bkPar = bc_l('PIX RECEBIDO PACIENTE'), bkTed = bc_l('TED RECEBIDA CONTA POUPANCA');
    const bk = async (comp: string, key: keyof typeof KEYS = 'faturamento') => call(key, 'GET', `/api/v1/accounting/reports/bank-reconciliation?competencia=${comp}`);
    const bkC = bkTar?.data?.slice(0, 7);
    check('recepção → 403; competência inválida → 400', (await bk(bkC, 'recepcao')).status === 403 && (await bk('2026-13')).status === 400);
    const bk1 = (await bk(bkC)).body;
    const bkContas = (await call('faturamento', 'GET', '/api/v1/bank/accounts')).body?.contas ?? [];
    check('extrato: saldo final de todas as contas; contábil: saldo da conta de Bancos (1.1.01.002); diferença = a de antes + a do mês',
          bk1?.conta_contabil?.codigo === '1.1.01.002' && bk1.extrato.contas.length >= 1
          && Math.abs(bk1.extrato.saldo_final - (bk1.extrato.saldo_inicial + bk1.extrato.entradas - bk1.extrato.saidas)) < 0.01
          && Math.abs(bk1.diferenca.final - (bk1.extrato.saldo_final - bk1.contabil.saldo_final)) < 0.01 && Math.abs(bk1.diferenca.final - bk1.diferenca.inicial - bk1.diferenca.do_mes) < 0.01
          && (bkC !== today().slice(0, 7) || Math.abs(bk1.extrato.saldo_final - bkContas.reduce((s: number, c: any) => s + c.saldo, 0)) < 0.01), bk1 && { ...bk1, itens: bk1.itens.length });
    check('os itens explicam exatamente a diferença do mês', Math.abs(bk1?.explicado - bk1?.diferenca?.do_mes) < 0.01, [bk1?.explicado, bk1?.diferenca]);
    const bkIt = (r: any, desc: string) => r?.itens?.find((i: any) => i.descricao.startsWith(desc));
    check('tarifa conciliada como ajuste e sem lançamento contábil: item com −12,90', bkIt(bk1, 'TARIFA PACOTE SERVICOS')?.tipo === 'ajuste_sem_lancamento' && bkIt(bk1, 'TARIFA PACOTE SERVICOS').valor === -12.9, bk1?.itens);
    check('TED não conciliada: item "não conciliado" com o valor', bkTed?.data?.slice(0, 7) !== bkC || (bkIt(bk1, 'TED RECEBIDA CONTA POUPANCA')?.tipo === 'nao_conciliado' && bkIt(bk1, 'TED RECEBIDA CONTA POUPANCA').valor === 1500), bk1?.itens);
    const bkP = (await bk(bkPar?.data?.slice(0, 7))).body;
    check('particular recebido no banco: a integração lança em Caixa, então aparece como item', bkIt(bkP, 'PIX RECEBIDO PACIENTE')?.tipo === 'particular_no_banco' && bkIt(bkP, 'PIX RECEBIDO PACIENTE').valor === bkPar.valor, bkP?.itens);
    // o contador lança a tarifa no diário: a linha encontra a contrapartida e sai da lista
    const bkInt = (await ct_get('/accounts')).body?.integracao ?? [];
    const bkBancos = bkInt.find((i: any) => i.chave === 'bancos')?.conta?.id, bkDesp = bkInt.find((i: any) => i.chave === 'despesas_financeiras')?.conta?.id;
    const bkLc = await ct_post('/entries', { data: bkTar.data, historico: 'Tarifa bancária do pacote de serviços', partidas: [{ conta_id: bkDesp, debito: 12.9 }, { conta_id: bkBancos, credito: 12.9 }] });
    const bk2 = (await bk(bkC)).body;
    check('lançamento manual de mesmo valor em Bancos casa com a tarifa: item some, diferença do mês muda 12,90', bkLc.status === 201 && !bkIt(bk2, 'TARIFA PACOTE SERVICOS')
          && Math.abs(bk2.diferenca.do_mes - bk1.diferenca.do_mes - 12.9) < 0.01 && Math.abs(bk2.explicado - bk2.diferenca.do_mes) < 0.01, [bkLc.body?.erro, bk2?.diferenca]);
    const bkLc2 = await ct_post('/entries', { data: bkTar.data, historico: 'Lançamento em Bancos sem extrato (teste)', partidas: [{ conta_id: bkBancos, debito: 3.21 }, { conta_id: bkDesp, credito: 3.21 }] });
    const bk3 = (await bk(bkC)).body;
    check('lançamento manual em Bancos sem extrato: item com o sinal trocado', bkLc2.status === 201 && bk3?.itens?.some((i: any) => i.tipo === 'manual_sem_extrato' && i.valor === -3.21 && i.contabil === 3.21)
          && Math.abs(bk3.explicado - bk3.diferenca.do_mes) < 0.01, bk3?.itens?.filter((i: any) => i.tipo === 'manual_sem_extrato'));
    const bkCsv = await fetch(`${BASE}/api/v1/accounting/reports/bank-reconciliation.csv?competencia=${bkC}`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
    const bkTx = await bkCsv.text();
    check('planilha: saldos, contas e itens, com a auditoria da exportação', bkCsv.status === 200 && /banco-contabil-\d{4}-\d{2}\.csv/.test(bkCsv.headers.get('content-disposition') ?? '')
          && bkTx.includes('Saldo final') && bkTx.includes('Lançamento manual em Bancos sem extrato')
          && (await q1(`SELECT count(*)::int AS n FROM audit_logs WHERE entity = 'exportacao' AND entity_id = 'contabil_banco'`))[0].n >= 1, bkTx.slice(0, 400));

    section('98x. Pacote do contador: diário, balancete, DRE, balanço, retenções e banco × contabilidade num ZIP, com LEIAME');
    // leitor mínimo de ZIP (método 0): diretório central, cabeçalhos locais e CRC-32
    const lerZip = (b: Buffer) => {
      const fim = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      const n = b.readUInt16LE(fim + 10), ini = b.readUInt32LE(fim + 16);
      const out: { nome: string; dados: Buffer; crcOk: boolean; metodo: number; utf8: boolean }[] = [];
      for (let i = 0, p = ini; i < n; i++) {
        if (b.readUInt32LE(p) !== 0x02014b50) throw new Error('diretório central inválido');
        const metodo = b.readUInt16LE(p + 10), crc = b.readUInt32LE(p + 16), tam = b.readUInt32LE(p + 20), ln = b.readUInt16LE(p + 28), off = b.readUInt32LE(p + 42);
        const nome = b.subarray(p + 46, p + 46 + ln).toString('utf8');
        if (b.readUInt32LE(off) !== 0x04034b50) throw new Error('cabeçalho local inválido');
        const ini2 = off + 30 + b.readUInt16LE(off + 26) + b.readUInt16LE(off + 28);
        const dados = b.subarray(ini2, ini2 + tam);
        out.push({ nome, dados, crcOk: crc32(dados) === crc, metodo, utf8: (b.readUInt16LE(p + 8) & 0x0800) !== 0 });
        p += 46 + ln + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
      }
      return out;
    };
    const pkC = bkC;
    const pkGet = (comp: string, key: keyof typeof KEYS = 'faturamento') => fetch(`${BASE}/api/v1/accounting/package.zip?competencia=${comp}`, { headers: { authorization: `Bearer ${KEYS[key]}` } });
    check('recepção → 403; competência inválida → 400', (await pkGet(pkC, 'recepcao')).status === 403 && (await pkGet('2026-00')).status === 400);
    const pkAud0 = (await q1(`SELECT count(*)::int AS n FROM audit_logs WHERE entity = 'exportacao' AND entity_id LIKE 'contabil_%'`))[0].n;
    const pkR = await pkGet(pkC);
    const pkB = Buffer.from(await pkR.arrayBuffer());
    const pkZ = (() => { try { return lerZip(pkB); } catch (e) { return String(e); } })();
    const pkNomes = Array.isArray(pkZ) ? pkZ.map((f) => f.nome) : [];
    check('ZIP com o LEIAME e as 7 planilhas da competência, sem compressão, CRC-32 conferido, nomes em UTF-8',
          pkR.status === 200 && pkR.headers.get('content-type') === 'application/zip' && (pkR.headers.get('content-disposition') ?? '').includes(`ligasystem-contador-${pkC}.zip`)
          && Array.isArray(pkZ) && pkZ.length === 8 && pkR.headers.get('x-total-arquivos') === '8' && pkZ.every((f) => f.crcOk && f.metodo === 0 && f.utf8)
          && ['LEIAME.txt', `01-diario-${pkC}.csv`, `02-balancete-${pkC}.csv`, `03-dre-${pkC}.csv`, `04-balanco-${pkC}.csv`, `05-retencoes-por-convenio-${pkC}.csv`,
              `06-retencoes-creditos-${pkC}.csv`, `07-banco-contabilidade-${pkC}.csv`].every((n) => pkNomes.includes(n)), Array.isArray(pkZ) ? pkNomes : pkZ);
    const pkF = (n: string) => (Array.isArray(pkZ) ? pkZ.find((f) => f.nome.startsWith(n))?.dados : undefined) ?? Buffer.alloc(0);
    const pkBaixa = async (u: string) => Buffer.from(await (await fetch(`${BASE}/api/v1${u}`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } })).arrayBuffer());
    const pkDiario = await pkBaixa(`/accounting/entries.csv?competencia=${pkC}`), pkBal = await pkBaixa(`/accounting/reports/trial-balance.csv?de=${pkC}&ate=${pkC}`);
    check('as planilhas do pacote são as mesmas das telas (diário e balancete idênticos byte a byte)', pkF('01-diario').equals(pkDiario) && pkF('02-balancete').equals(pkBal) && pkDiario.length > 100);
    const pkLe = pkF('LEIAME').toString('utf8');
    check('LEIAME: competência, situação, arquivos com linhas, conferência do balancete e do banco, e os avisos',
          pkLe.includes(`Competência: ${pkC.slice(5)}/${pkC.slice(0, 4)}`) && /Situação da competência: (aberta|fechada|reaberta)/.test(pkLe)
          && /01-diario-\d{4}-\d{2}\.csv\s+Livro diário .* - \d+ linha\(s\)/.test(pkLe) && /Balancete: débitos R\$ .* - fecha/.test(pkLe)
          && /Banco × contabilidade: extrato R\$ .*diferença de/.test(pkLe) && pkLe.includes('ATENÇÃO:') && pkLe.includes('veja a planilha 07')
          && Number(pkR.headers.get('x-avisos')) >= 1, pkLe);
    const pkAud = await q1(`SELECT entity_id, diff FROM audit_logs WHERE entity = 'exportacao' AND entity_id LIKE 'contabil_%' ORDER BY id DESC LIMIT 3`);
    const pkAud1 = (await q1(`SELECT count(*)::int AS n FROM audit_logs WHERE entity = 'exportacao' AND entity_id LIKE 'contabil_%'`))[0].n;
    check('auditoria: uma exportação "contabil_pacote" com os arquivos (as planilhas de dentro não geram registro próprio)',
          pkAud1 - pkAud0 === 3 && pkAud.some((a: any) => a.entity_id === 'contabil_pacote' && a.diff?.arquivos?.length === 8 && a.diff.filtros?.competencia === pkC), [pkAud1 - pkAud0, pkAud]);
    const pkVazio = await pkGet('2020-01');
    const pkZv = lerZip(Buffer.from(await pkVazio.arrayBuffer()));
    check('competência sem movimento: pacote com as planilhas só com o cabeçalho', pkVazio.status === 200 && pkZv.length === 8 && pkZv.every((f) => f.crcOk)
          && /Fatos do operacional a integrar: 0/.test(pkZv.find((f) => f.nome === 'LEIAME.txt')!.dados.toString('utf8')));

    section('98y. Honorários médicos: regras por profissional, prévia, apuração com título em contas a pagar, extrato e cancelamento');
    const T1 = '10000000-0000-4000-8000-000000000001';
    const hnM = today().slice(0, 7), [hnA, hnMm] = hnM.split('-').map(Number);
    const hnP = new Date(Date.UTC(hnA, hnMm - 2, 1)).toISOString().slice(0, 7), hnN = new Date(Date.UTC(hnA, hnMm, 1)).toISOString().slice(0, 7);
    const ONCP = '70000000-0000-4000-8000-000000000001', ONCRT = '70000000-0000-4000-8000-000000000002';
    const [hnProf] = await q1(`INSERT INTO professionals (tenant_id, name, council) VALUES ($1, 'Dra. Helena Honorato', 'CRM-SP 98765') RETURNING id`, [T1]);
    const [hnProf2] = await q1(`INSERT INTO professionals (tenant_id, name) VALUES ($1, 'Dr. Sem Regra Geral') RETURNING id`, [T1]);
    const [hnPac] = await q1(`SELECT id FROM patients_data WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [T1]);
    const [hnSala] = await q1(`SELECT id FROM rooms WHERE tenant_id = $1 ORDER BY name LIMIT 1`, [T1]);
    let hnSeq = 0;
    const hnConta = async (o: { prof?: string; proc: string; dia: string; ins?: string | null; status: string; valor: number; billed?: string }) => {
      const [a] = await q1(`INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
                            VALUES ($1, $2, 'consulta', 'primeira_consulta', 'realizado', $3, $4, $5, $6, ($7::date + time '10:00') AT TIME ZONE 'America/Sao_Paulo',
                                    ($7::date + time '10:30') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
                         [T1, `HON-E2E-${++hnSeq}`, hnPac.id, o.proc, o.prof ?? hnProf.id, hnSala.id, o.dia]);
      const [f] = await q1(`INSERT INTO financial_records (tenant_id, appointment_id, patient_id, insurer_id, status, amount_expected, billed_at)
                            VALUES ($1, $2, $3, $4, $5, $6, ($7::date + time '12:00') AT TIME ZONE 'America/Sao_Paulo') RETURNING id`,
                         [T1, a.id, hnPac.id, o.ins ?? null, o.status, o.valor, o.billed ?? null]);
      return { id: f.id as string, protocolo: a.protocol as string };
    };
    // competência anterior (P): convênio pago parcialmente, particular pago, particular pendente; e um atendimento sem regra de outro profissional
    const hnA1 = await hnConta({ proc: ONCP, dia: `${hnP}-05`, ins: BRAD, status: 'faturado', valor: 200, billed: `${hnP}-06` });
    const hnA2 = await hnConta({ proc: ONCP, dia: `${hnP}-06`, status: 'particular_pago', valor: 150, billed: `${hnP}-06` });
    const hnA3 = await hnConta({ proc: ONCRT, dia: `${hnP}-07`, status: 'particular_pendente', valor: 300 });
    const hnA5 = await hnConta({ prof: hnProf2.id, proc: ONCP, dia: `${hnP}-08`, status: 'particular_pago', valor: 90, billed: `${hnP}-08` });
    const [hnPg] = await q1(`INSERT INTO insurer_payments (tenant_id, insurer_id, statement_number, statement_date, credit_date, created_by)
                             VALUES ($1, $2, 'DEM-HON-E2E', $3, $3, 'e2e') RETURNING id`, [T1, BRAD, `${hnP}-20`]);
    await q1(`INSERT INTO insurer_payment_items (tenant_id, payment_id, financial_record_id, paid_amount) VALUES ($1, $2, $3, 180)`, [T1, hnPg.id, hnA1.id]);

    const hnRegra = (b: any, key: keyof typeof KEYS = 'faturamento') => call(key, 'POST', '/api/v1/honorarios/regras', b);
    check('recepção não vê honorários → 403; percentual acima de 100 e valor fixo sobre o recebido → 400',
          (await call('recepcao', 'GET', '/api/v1/honorarios/regras')).status === 403
          && (await hnRegra({ profissional_id: hnProf.id, base: 'producao', tipo: 'percentual', valor: 150, vigencia: `${hnP}-01` })).status === 400
          && (await hnRegra({ profissional_id: hnProf.id, base: 'recebido', tipo: 'fixo', valor: 50, vigencia: `${hnP}-01` })).status === 400);
    const hnR1 = await hnRegra({ profissional_id: hnProf.id, base: 'producao', tipo: 'percentual', valor: 30, vigencia: `${hnP}-01`, observacao: 'Contrato PJ' });
    const hnR2 = await hnRegra({ profissional_id: hnProf.id, convenio_id: BRAD, base: 'recebido', tipo: 'percentual', valor: 50, vigencia: `${hnP}-01` });
    const hnR3 = await hnRegra({ profissional_id: hnProf.id, procedimento_id: ONCRT, base: 'producao', tipo: 'fixo', valor: 40, vigencia: `${hnP}-01` });
    const hnR4 = await hnRegra({ profissional_id: hnProf.id, base: 'producao', tipo: 'percentual', valor: 20, vigencia: `${hnM}-01` });
    await hnRegra({ profissional_id: hnProf2.id, procedimento_id: ONCRT, base: 'producao', tipo: 'fixo', valor: 10, vigencia: `${hnP}-01` });
    check('regras cadastradas com a descrição', hnR1.status === 201 && hnR1.body.descricao === '30% do previsto' && hnR2.body?.descricao?.startsWith('50% do recebido · ')
          && hnR3.body?.descricao === 'R$ 40,00 por atendimento · Retorno - Oncologia Clínica' && hnR4.status === 201, [hnR1.body, hnR2.body, hnR3.body]);
    check('mesma regra com a mesma vigência → 409', (await hnRegra({ profissional_id: hnProf.id, base: 'producao', tipo: 'percentual', valor: 25, vigencia: `${hnP}-01` })).body?.erro?.codigo === 'REGRA_JA_EXISTE');
    const hnR6 = await hnRegra({ profissional_id: hnProf.id, procedimento_id: ONCP, convenio_id: BRAD, base: 'producao', tipo: 'percentual', valor: 99, vigencia: `${hnP}-01` });
    const hnE = await call('faturamento', 'POST', `/api/v1/honorarios/regras/${hnR6.body?.id}/encerrar`, { motivo: 'Cadastrada por engano' });
    check('encerrar regra; de novo → 409; encerrada sai da lista de ativas', hnE.status === 200 && hnE.body.ativa === false && /Encerrada: Cadastrada por engano/.test(hnE.body.observacao)
          && (await call('faturamento', 'POST', `/api/v1/honorarios/regras/${hnR6.body?.id}/encerrar`, { motivo: 'de novo' })).body?.erro?.codigo === 'REGRA_ENCERRADA'
          && !(await call('faturamento', 'GET', `/api/v1/honorarios/regras?profissional_id=${hnProf.id}`)).body?.regras?.some((r: any) => r.id === hnR6.body?.id)
          && (await call('faturamento', 'GET', `/api/v1/honorarios/regras?profissional_id=${hnProf.id}&todas=true`)).body?.regras?.length === 5, hnE.body);

    const hnPv = (await call('faturamento', 'GET', `/api/v1/honorarios/previa?competencia=${hnP}`)).body;
    const hnPp = hnPv?.profissionais?.find((p: any) => p.profissional_id === hnProf.id);
    const hnIt = (its: any[], c: any) => its?.find((i: any) => i.conta_id === c.id);
    check('prévia: convênio pela regra do convênio (50% dos R$ 180 recebidos), particular pela geral (30%), procedimento pela fixa (R$ 40)',
          hnPp?.total === 175 && hnPp.atendimentos === 3 && hnPp.producao === 85 && hnPp.recebido === 90
          && hnIt(hnPp.itens, hnA1)?.valor === 90 && hnIt(hnPp.itens, hnA1)?.base === 'recebido' && hnIt(hnPp.itens, hnA1)?.base_valor === 180
          && hnIt(hnPp.itens, hnA2)?.valor === 45 && hnIt(hnPp.itens, hnA3)?.valor === 40 && hnPp.apuracao_do_mes === null, hnPp);
    check('prévia: atendimento de profissional com regra que não o cobre aparece em "sem regra"', hnPv?.sem_regra?.some((c: any) => c.conta_id === hnA5.id)
          && !hnPv.profissionais.some((p: any) => p.profissional_id === hnProf2.id), hnPv?.sem_regra);

    const hnAp = (b: any, key: keyof typeof KEYS = 'faturamento') => call(key, 'POST', '/api/v1/honorarios/apuracoes', b);
    check('competência futura → 422; recepção → 403', (await hnAp({ competencia: hnN, vencimento: `${hnN}-10` })).body?.erro?.codigo === 'COMPETENCIA_FUTURA'
          && (await hnAp({ competencia: hnP, vencimento: `${hnM}-10` }, 'recepcao')).status === 403);
    const hnAp1 = await hnAp({ competencia: hnP, vencimento: `${hnM}-10`, profissionais: [hnProf.id] });
    const hnS1 = hnAp1.body?.apuracoes?.[0];
    const hnTit = async (id: string) => (await call('faturamento', 'GET', '/api/v1/payables?situacao=todos')).body?.titulos?.find((t: any) => t.id === id);
    const hnT1 = await hnTit(hnS1?.titulo_id);
    check('apuração: um título por profissional em contas a pagar (serviços, documento HON-AAAA-MM)', hnAp1.status === 201 && hnAp1.body.apuracoes.length === 1 && hnS1.total === 175
          && hnT1?.valor === 175 && hnT1.categoria === 'servicos' && hnT1.documento === `HON-${hnP}` && hnT1.vencimento === `${hnM}-10` && hnT1.descricao.includes('Dra. Helena Honorato'), [hnAp1.body, hnT1]);
    check('apurar de novo o mesmo profissional → 409; sem lista, ele fica de fora como já apurado',
          (await hnAp({ competencia: hnP, vencimento: `${hnM}-10`, profissionais: [hnProf.id] })).body?.erro?.codigo === 'APURACAO_JA_FECHADA'
          && (await hnAp({ competencia: hnP, vencimento: `${hnM}-10` })).body?.ja_apurados?.includes('Dra. Helena Honorato'));
    const hnPv2 = (await call('faturamento', 'GET', `/api/v1/honorarios/previa?competencia=${hnP}&profissional_id=${hnProf.id}`)).body;
    check('depois de apurado, a prévia do mês fica vazia (nada é pago duas vezes)', hnPv2?.profissionais?.length === 0, hnPv2);
    const hnX = (await call('faturamento', 'GET', `/api/v1/honorarios/apuracoes/${hnS1?.id}`)).body;
    check('extrato: itens por atendimento com a regra aplicada', hnX?.situacao === 'a_pagar' && hnX.itens.length === 3 && hnX.conselho === 'CRM-SP 98765'
          && hnX.itens.map((i: any) => i.protocolo).join() === [hnA1, hnA2, hnA3].map((c) => c.protocolo).join() && hnX.itens[2].regra === 'R$ 40,00 por atendimento · Retorno - Oncologia Clínica', hnX);
    const hnCsv = await baixar(`/honorarios/apuracoes/${hnS1?.id}/extrato.csv`);
    check('extrato em CSV (BOM, ;) com o nome do profissional no arquivo', hnCsv.status === 200 && hnCsv.bom && hnCsv.total === 3 && hnCsv.linhas[0][0] === 'Data'
          && hnCsv.nome === `ligasystem-honorarios-${hnP}-dra-helena-honorato.csv` && hnCsv.linhas[1].at(-1) === '90' && hnCsv.linhas[2].at(-1) === '45', [hnCsv.nome, hnCsv.linhas]);
    check('lista de apurações da competência', (await call('faturamento', 'GET', `/api/v1/honorarios/apuracoes?competencia=${hnP}`)).body?.apuracoes?.some((a: any) => a.id === hnS1?.id && a.total === 175));

    const hnCan = (id: string, key: keyof typeof KEYS = 'admin') => call(key, 'POST', `/api/v1/honorarios/apuracoes/${id}/cancel`, { motivo: 'Regra revista com o médico' });
    check('faturamento não cancela apuração → 403', (await hnCan(hnS1?.id, 'faturamento')).status === 403);
    const hnC = await hnCan(hnS1?.id);
    check('admin cancela: título cancelado, atendimentos voltam para a prévia; de novo → 409', hnC.status === 200 && hnC.body.situacao === 'cancelada'
          && (await hnTit(hnS1?.titulo_id))?.situacao === 'cancelado' && (await hnCan(hnS1?.id)).body?.erro?.codigo === 'APURACAO_CANCELADA'
          && (await call('faturamento', 'GET', `/api/v1/honorarios/previa?competencia=${hnP}&profissional_id=${hnProf.id}`)).body?.profissionais?.[0]?.total === 175, hnC.body);
    const hnAp2 = await hnAp({ competencia: hnP, vencimento: `${hnM}-15`, profissionais: [hnProf.id] });
    const hnS2 = hnAp2.body?.apuracoes?.[0];
    const hnPay = await call('faturamento', 'POST', `/api/v1/payables/${hnS2?.titulo_id}/pay`, { data_pagamento: today(), forma: 'pix' });
    check('reapurado e pago: situação "paga"; cancelar a paga → 409', hnAp2.status === 201 && hnS2.total === 175 && hnPay.status === 200
          && (await call('faturamento', 'GET', `/api/v1/honorarios/apuracoes/${hnS2.id}`)).body?.situacao === 'paga'
          && (await hnCan(hnS2.id)).body?.erro?.codigo === 'HONORARIO_PAGO', [hnAp2.body, hnPay.body]);

    // competência atual (M): estorno do pagamento do convênio vira desconto; nova regra geral (20%) vale a partir de M
    await q1(`UPDATE insurer_payments SET status = 'estornado', reversal_reason = 'Teste e2e', reversed_by = 'e2e', reversed_at = now() WHERE id = $1`, [hnPg.id]);
    const hnA4 = await hnConta({ proc: ONCP, dia: `${hnM}-01`, status: 'particular_pago', valor: 1000, billed: `${hnM}-01` });
    const hnA6 = await hnConta({ proc: ONCRT, dia: `${hnM}-01`, status: 'particular_pendente', valor: 300 });
    const hnPvM = (await call('faturamento', 'GET', `/api/v1/honorarios/previa?competencia=${hnM}&profissional_id=${hnProf.id}`)).body?.profissionais?.[0];
    check('mês seguinte: estorno desconta o que já foi pago (−R$ 90), vigência nova (20%) e produção já apurada não volta',
          hnPvM?.total === 150 && hnPvM.atendimentos === 3 && hnIt(hnPvM.itens, hnA1)?.valor === -90 && hnIt(hnPvM.itens, hnA1)?.base_valor === -180
          && hnIt(hnPvM.itens, hnA4)?.valor === 200 && hnIt(hnPvM.itens, hnA6)?.valor === 40 && !hnIt(hnPvM.itens, hnA2), hnPvM);
    const hnAp3 = await hnAp({ competencia: hnM, vencimento: `${hnN}-10` });
    check('apuração do mês com o desconto', hnAp3.status === 201 && hnAp3.body.apuracoes.some((a: any) => a.profissional_id === hnProf.id && a.total === 150), hnAp3.body);

    const hnAud = (await q1(`SELECT action FROM audit_logs WHERE entity IN ('fee_rule','fee_statement','exportacao')`)).map((e: any) => e.action);
    check('auditoria: regras, encerramento, apurações, cancelamento e extrato baixado', hnAud.filter((x: string) => x === 'regra_honorario').length >= 5
          && ['regra_honorario_encerrada', 'apuracao_honorarios', 'apuracao_honorarios_cancelada'].every((x) => hnAud.includes(x)), hnAud);
    const hnVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM fee_rules)::int + (SELECT count(*) FROM fee_statements)::int + (SELECT count(*) FROM fee_items)::int AS n`);
      await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga regras nem apurações', hnVida === 0, hnVida);

    section('98z. Retenções na fonte em contas a pagar: nota pelo bruto, título pelo líquido, guias por tributo e competência, contabilidade');
    const rtP = hnP, rtM = hnM;
    const [rtForn] = await q1(`INSERT INTO suppliers (tenant_id, name, cnpj) VALUES ($1, 'Limpa Bem Serviços Ltda', '45997418000153') RETURNING id`, [T1]);
    const rtNota = (b: any, key: keyof typeof KEYS = 'faturamento') => call(key, 'POST', '/api/v1/payables', { categoria: 'servicos', ...b });
    const rtLista = async (c: string) => (await call('faturamento', 'GET', `/api/v1/payables/withholdings?competencia=${c}`)).body;
    const rtTrib = (l: any, k: string) => l?.tributos?.find((t: any) => t.tributo === k);
    check('alíquota acima de 30% → 400; parcelada com retenção → 422; retenções maiores que a nota → 422',
          (await rtNota({ descricao: 'Teste', valor: 100, vencimento: today(), retencoes: { irrf: 40 } })).status === 400
          && (await rtNota({ descricao: 'Teste', valor: 1000, vencimento: today(), parcelas: 2, retencoes: { iss: 5 } })).body?.erro?.codigo === 'RETENCAO_PARCELADA'
          && (await rtNota({ descricao: 'Teste', valor: 100, vencimento: today(), retencoes: { irrf: 30, csrf: 30, inss: 30, iss: 30 } })).body?.erro?.codigo === 'RETENCAO_MAIOR_QUE_VALOR');
    const rtN1 = await rtNota({ descricao: 'Limpeza e higienização (cessão de mão de obra)', fornecedor_id: rtForn.id, documento: 'NFS-e 1201', valor: 10000,
                                vencimento: `${rtP}-25`, emissao: `${rtP}-15`, retencoes: { irrf: 1, csrf: 4.65, inss: 11, iss: 5 } });
    const rtT1 = rtN1.body?.titulos?.[0];
    check('nota com retenções: título pelo líquido, bruto e retenções por tributo', rtN1.status === 201 && rtT1.valor === 7835 && rtT1.bruto === 10000 && rtT1.emissao === `${rtP}-15`
          && rtT1.retencoes.map((x: any) => `${x.tributo}:${x.valor}`).join() === 'csrf:465,inss:1100,irrf:100,iss:500' && rtN1.body.retencoes_dispensadas.length === 0, rtN1.body);
    const rtN2 = await rtNota({ descricao: 'Consultoria tributária', documento: 'NFS-e 88', valor: 500, vencimento: today(), retencoes: { irrf: 1.5, csrf: 4.65, iss: 2 } });
    const rtT2 = rtN2.body?.titulos?.[0];
    check('IRRF de até R$ 10 dispensado (R$ 7,50); CSRF R$ 23,25 e ISS R$ 10 retidos; emissão padrão hoje', rtN2.status === 201 && rtT2.valor === 466.75
          && rtN2.body.retencoes_dispensadas.map((d: any) => `${d.tributo}:${d.valor}`).join() === 'irrf:7.5' && rtT2.retencoes.length === 2 && rtT2.emissao === today(), rtN2.body);
    const rtL1 = await rtLista(rtP);
    check('competência da emissão: INSS e ISS da nota de P; IRRF/CSRF só quando paga (aguardando pagamento)', rtTrib(rtL1, 'inss')?.retido === 1100 && rtTrib(rtL1, 'iss')?.retido === 500
          && rtTrib(rtL1, 'irrf')?.retido === 0 && rtL1.total_pendente === 1600 && rtL1.aguardando_pagamento.valor === 588.25 && rtL1.aguardando_pagamento.notas === 3
          && rtTrib(rtL1, 'inss').vencimento_padrao.slice(0, 7) === rtM && rtL1.itens.every((i: any) => i.cnpj === '45997418000153'), rtL1);
    check('recepção não vê retenções → 403; competência futura → 422', (await call('recepcao', 'GET', `/api/v1/payables/withholdings?competencia=${rtP}`)).status === 403
          && (await call('faturamento', 'POST', '/api/v1/payables/withholdings/guides', { competencia: hnN })).body?.erro?.codigo === 'COMPETENCIA_FUTURA');
    const rtG1 = await call('faturamento', 'POST', '/api/v1/payables/withholdings/guides', { competencia: rtP, vencimentos: { iss: `${rtM}-08` } });
    const rtGi = rtG1.body?.guias?.find((g: any) => g.tributo === 'inss'), rtGs = rtG1.body?.guias?.find((g: any) => g.tributo === 'iss');
    check('guias de P: INSS (dia 20 do mês seguinte, antecipado) e ISS (vencimento informado) lançadas em contas a pagar', rtG1.status === 201 && rtG1.body.guias.length === 2
          && rtGi?.valor === 1100 && rtGi.documento === `RET-INSS-${rtP}` && rtGi.vencimento === rtTrib(rtL1, 'inss').vencimento_padrao && rtGs?.vencimento === `${rtM}-08`
          && (await hnTit(rtGi?.id))?.categoria === 'impostos' && (await hnTit(rtGi?.id))?.guia_retencao?.competencia === rtP, rtG1.body);
    check('gerar de novo: nada pendente; a lista mostra a guia', (await call('faturamento', 'POST', '/api/v1/payables/withholdings/guides', { competencia: rtP })).body?.guias?.length === 0
          && rtTrib(await rtLista(rtP), 'inss')?.guias?.[0]?.documento === `RET-INSS-${rtP}` && (await rtLista(rtP)).total_pendente === 0);
    check('cancelar nota com retenção em guia → 409', (await call('admin', 'POST', `/api/v1/payables/${rtT1?.id}/cancel`, { motivo: 'Teste de cancelamento' })).body?.erro?.codigo === 'RETENCAO_EM_GUIA');
    // pagamento: IRRF e CSRF entram na competência do mês do pagamento
    await call('faturamento', 'POST', `/api/v1/payables/${rtT1?.id}/pay`, { data_pagamento: today(), forma: 'transferencia' });
    await call('faturamento', 'POST', `/api/v1/payables/${rtT2?.id}/pay`, { data_pagamento: today(), forma: 'pix' });
    const rtL2 = await rtLista(rtM);
    check('pagas no mês: IRRF R$ 100 e CSRF R$ 488,25 na competência do pagamento; ISS da nota emitida no mês', rtTrib(rtL2, 'irrf')?.retido === 100
          && rtTrib(rtL2, 'csrf')?.retido === 488.25 && rtTrib(rtL2, 'iss')?.retido === 10 && rtL2.aguardando_pagamento.notas === 0, rtL2?.tributos);
    const rtG2 = await call('faturamento', 'POST', '/api/v1/payables/withholdings/guides', { competencia: rtM, tributos: ['irrf', 'csrf'] });
    const rtGir = rtG2.body?.guias?.find((g: any) => g.tributo === 'irrf');
    check('guias federais do mês: DARF 1708 e 5952', rtG2.body?.guias?.length === 2 && rtGir?.descricao?.startsWith('DARF 1708 · IRRF')
          && rtG2.body.guias.find((g: any) => g.tributo === 'csrf')?.valor === 488.25 && rtTrib(await rtLista(rtM), 'iss')?.pendente === 10, rtG2.body);
    // guia cancelada devolve as retenções; retenção que chega depois vai em guia complementar
    const rtCg = await call('admin', 'POST', `/api/v1/payables/${rtGir?.id}/cancel`, { motivo: 'Valor conferido de novo' });
    check('guia cancelada: IRRF volta a pendente', rtCg.status === 200 && rtTrib(await rtLista(rtM), 'irrf')?.pendente === 100);
    const rtG3 = await call('faturamento', 'POST', '/api/v1/payables/withholdings/guides', { competencia: rtM, tributos: ['irrf'] });
    const rtN3 = await rtNota({ descricao: 'Manutenção de autoclave', valor: 2000, vencimento: today(), retencoes: { irrf: 1.5 } });
    await call('faturamento', 'POST', `/api/v1/payables/${rtN3.body?.titulos?.[0]?.id}/pay`, { data_pagamento: today(), forma: 'pix' });
    const rtG4 = await call('faturamento', 'POST', '/api/v1/payables/withholdings/guides', { competencia: rtM, tributos: ['irrf'] });
    check('nova guia de IRRF; retenção posterior em guia complementar', rtG3.body?.guias?.[0]?.documento === `RET-IRRF-${rtM}` && rtG3.body.guias[0].valor === 100
          && rtG4.body?.guias?.[0]?.documento === `RET-IRRF-${rtM}-C1` && rtG4.body.guias[0].complementar === true && rtG4.body.guias[0].valor === 30, [rtG3.body, rtG4.body]);
    const rtCsv = await baixar(`/payables/withholdings.csv?competencia=${rtM}`);
    check('planilha das retenções do mês com CNPJ e guia', rtCsv.status === 200 && rtCsv.bom && rtCsv.total === 5 && rtCsv.linhas[0].includes('CNPJ')
          && rtCsv.linhas.some((l) => l[0] === 'IRRF' && l[3] === '45997418000153' && l.includes(`RET-IRRF-${rtM}`)), rtCsv.linhas);
    // contabilidade: provisão pelo bruto com o retido a recolher; a guia baixa o a recolher
    const rtInt = await call('faturamento', 'POST', '/api/v1/accounting/integration/run', { competencia: rtP });
    const rtLin = async (ref: string) => (await q1(`SELECT a.integration_key AS k, l.debit::float AS d, l.credit::float AS c FROM accounting_entries e
        JOIN accounting_entry_lines l ON l.entry_id = e.id JOIN accounting_accounts a ON a.id = l.account_id
       WHERE e.origin = 'contas_pagar_provisao' AND e.source_ref = $1 AND e.status = 'lancado' ORDER BY l.debit DESC, l.credit DESC`, [ref])).map((x: any) => `${x.k}:${x.d || -x.c}`).join();
    check('provisão da nota: despesa de serviços pelo bruto, fornecedor pelo líquido, retido a recolher', rtInt.status === 200
          && (await rtLin(rtT1?.id)) === 'despesa_servicos:10000,fornecedores:-7835,retencoes_recolher:-2165', [rtInt.body?.erro ?? rtInt.status, await rtLin(rtT1?.id)]);
    const rtCt = (await call('faturamento', 'GET', `/api/v1/costs/payables?competencia=${rtP}`)).body?.contas;
    const rtCtM = (await call('faturamento', 'GET', `/api/v1/costs/payables?competencia=${rtM}`)).body?.contas;
    check('custos (rateio): a nota entra pelo bruto e a guia de retenção não é custo', rtCt?.find((c: any) => c.id === rtT1?.id)?.valor === 10000
          && rtCtM?.some((c: any) => c.id === rtT2?.id && c.valor === 500) && !rtCtM.some((c: any) => [rtGi?.id, rtG3.body?.guias?.[0]?.id].includes(c.id)), rtCt?.find((c: any) => c.id === rtT1?.id));
    const rtAud = (await q1(`SELECT action FROM audit_logs WHERE entity = 'payable' AND action = 'guia_retencao'`)).length;
    check('auditoria: uma por guia gerada', rtAud === 6, rtAud);
    const rtVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT count(*)::int AS n FROM payable_withholdings`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga retenções', rtVida === 0, rtVida);

    section('98za. Recebíveis de cartão: maquininha com taxa e prazo, recebível por parcela, conciliação do crédito, contabilidade e fluxo de caixa');
    const crHoje = today();
    const crDU = (d: string) => { const x = new Date(`${d}T12:00:00Z`); while ([0, 6].includes(x.getUTCDay())) x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
    const crMaqB = { nome: 'Stone recepção', debito: { taxa: 1.2, dias: 1 }, credito: { taxa: 3, dias: 30 }, parcelado: { taxa: 4, dias_por_parcela: 30, max_parcelas: 6 } };
    check('recepção não cadastra maquininha → 403; taxa acima de 20% → 400', (await call('recepcao', 'POST', '/api/v1/card/acquirers', crMaqB)).status === 403
          && (await call('admin', 'POST', '/api/v1/card/acquirers', { ...crMaqB, debito: { taxa: 25, dias: 1 } })).status === 400);
    const crMaq = await call('admin', 'POST', '/api/v1/card/acquirers', crMaqB);
    check('maquininha cadastrada; mesmo nome → 409', crMaq.status === 201 && crMaq.body.credito.taxa === 3 && crMaq.body.parcelado.max_parcelas === 6
          && (await call('admin', 'POST', '/api/v1/card/acquirers', crMaqB)).body?.erro?.codigo === 'MAQUININHA_JA_EXISTE', crMaq.body);
    const crA = await hnConta({ proc: ONCP, dia: crHoje, status: 'particular_pendente', valor: 500 });
    const crB = await hnConta({ proc: ONCP, dia: crHoje, status: 'particular_pendente', valor: 1000 });
    const crC = await hnConta({ proc: ONCRT, dia: crHoje, status: 'particular_pendente', valor: 300 });
    const crT = (await call('recepcao', 'POST', '/api/v1/cash/sessions', { caixa_id: cx_g2?.id, troco: 0 })).body;
    const crRec = (b: any) => call('recepcao', 'POST', `/api/v1/cash/sessions/${crT?.id}/receive`, b);
    check('com maquininha ativa, cartão sem maquininha → 422; parcelas acima do máximo → 422', (await crRec({ registro_id: crA.id, forma: 'cartao' })).body?.erro?.codigo === 'INFORME_A_MAQUININHA'
          && (await call('faturamento', 'PATCH', `/api/v1/financial/${crB.id}/payment`, { forma: 'cartao', cartao: { maquininha_id: crMaq.body?.id, modalidade: 'parcelado', parcelas: 8 } })).body?.erro?.codigo === 'PARCELAS_INVALIDAS'
          && (await crRec({ registro_id: crA.id, forma: 'pix', cartao: { maquininha_id: crMaq.body?.id, modalidade: 'debito' } })).body?.erro?.codigo === 'CARTAO_SEM_FORMA_CARTAO', crT?.codigo);
    const crVa = await crRec({ registro_id: crA.id, forma: 'cartao', cartao: { maquininha_id: crMaq.body?.id, modalidade: 'debito', autorizacao: '123456' } });
    check('débito no caixa: taxa de 1,2% (R$ 6), líquido R$ 494 no próximo dia útil', crVa.body?.recebimento?.cartao?.liquido === 494 && crVa.body.recebimento.cartao.taxa === 6
          && crVa.body.recebimento.cartao.recebiveis[0].previsto === crDU(addD(crHoje, 1)), crVa.body?.recebimento ?? crVa.body);
    const crVb = await call('faturamento', 'PATCH', `/api/v1/financial/${crB.id}/payment`, { forma: 'cartao', cartao: { maquininha_id: crMaq.body?.id, modalidade: 'parcelado', parcelas: 3 } });
    check('parcelado 3x pelo Financeiro: parcelas de 333,34/333,33/333,33, taxa de 4% em cada, a cada 30 dias', crVb.status === 200 && crVb.body.cartao.parcelas === 3
          && crVb.body.cartao.liquido === 960.01 && crVb.body.cartao.taxa === 39.99
          && crVb.body.cartao.recebiveis.map((r: any) => `${r.valor}@${r.previsto}`).join() === [320.01, 320, 320].map((v, i) => `${v}@${crDU(addD(crHoje, 30 * (i + 1)))}`).join(), crVb.body);
    const crVc = await crRec({ registro_id: crC.id, forma: 'cartao', cartao: { maquininha_id: crMaq.body?.id, modalidade: 'credito' } });
    const crMovC = crVc.body?.turno?.movimentos?.find((m: any) => m.tipo === 'recebimento' && m.atendimento === crC.protocolo);
    const crEst = await call('recepcao', 'POST', `/api/v1/cash/movements/${crMovC?.id}/reverse`, { motivo: 'Paciente desistiu do pagamento' });
    const crLista = async (sit: string) => (await call('faturamento', 'GET', `/api/v1/card/receivables?situacao=${sit}&maquininha_id=${crMaq.body?.id}`)).body;
    const crCanc = await crLista('cancelados');
    check('estorno do recebimento no cartão cancela o recebível', crEst.status === 200 && crCanc?.recebiveis?.length === 1 && crCanc.recebiveis[0].bruto === 300
          && /Paciente desistiu/.test(crCanc.recebiveis[0].motivo_cancelamento), crCanc?.recebiveis ?? crEst.body);
    const crPrev = await crLista('previstos');
    check('agenda: 4 recebíveis a receber (R$ 1.454,01 líquidos), taxas das vendas do mês', crPrev?.recebiveis?.length === 4 && crPrev.resumo.a_receber === 1454.01
          && crPrev.resumo.taxas_vendas_do_mes === 45.99 && crPrev.recebiveis[0].autorizacao === '123456', crPrev?.resumo);
    check('recepção não vê a agenda de recebíveis → 403', (await call('recepcao', 'GET', '/api/v1/card/receivables')).status === 403);
    // crédito da adquirente no extrato: R$ 494 hoje (previsto para o próximo dia útil, dentro da tolerância)
    await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/lines`, { data: crHoje, valor: 494, descricao: 'CRED STONE DEBITO' });
    const crLin = (await call('faturamento', 'GET', `/api/v1/bank/accounts/${bc_id}/statement?de=${crHoje}&ate=${crHoje}&situacao=pendentes`)).body?.linhas?.find((l: any) => l.descricao === 'CRED STONE DEBITO');
    const crSug = (await call('faturamento', 'GET', `/api/v1/bank/lines/${crLin?.id}/suggestions`)).body?.candidatos?.find((c: any) => c.tipo === 'cartao');
    check('sugestão de conciliação: o recebível do débito', crSug?.ids?.length === 1 && /Stone recepção/.test(crSug.descricao), crSug);
    const crRecA = crPrev?.recebiveis?.find((r: any) => r.modalidade === 'debito');
    check('valor que não fecha → 422', (await call('faturamento', 'POST', `/api/v1/bank/lines/${crLin?.id}/match`, { tipo: 'cartao', ids: crPrev?.recebiveis?.slice(0, 2).map((r: any) => r.id) })).body?.erro?.codigo === 'VALOR_DIFERENTE');
    const crMt = await call('faturamento', 'POST', `/api/v1/bank/lines/${crLin?.id}/match`, { tipo: 'cartao', ids: crSug?.ids });
    check('conciliado: recebível recebido na data do extrato', crMt.status === 200 && crMt.body.conciliacao.tipo === 'cartao' && /taxa R\$ 6,00/.test(crMt.body.conciliacao.referencia)
          && (await crLista('recebidos'))?.recebiveis?.some((r: any) => r.id === crRecA?.id && r.recebido_em === crHoje), crMt.body);
    const crMovA = crVa.body?.turno?.movimentos?.find((m: any) => m.atendimento === crA.protocolo);
    check('estornar venda com parcela já recebida no banco → 409', (await call('recepcao', 'POST', `/api/v1/cash/movements/${crMovA?.id}/reverse`, { motivo: 'Teste de estorno após crédito' })).body?.erro?.codigo === 'CARTAO_JA_RECEBIDO');
    const crUn = await call('faturamento', 'POST', `/api/v1/bank/lines/${crLin?.id}/unmatch`, { motivo: 'Conferir de novo' });
    check('desfazer a conciliação devolve o recebível a previsto', crUn.status === 200 && (await crLista('previstos'))?.recebiveis?.some((r: any) => r.id === crRecA?.id));
    await call('faturamento', 'POST', `/api/v1/bank/lines/${crLin?.id}/match`, { tipo: 'cartao', ids: [crRecA?.id] });
    // contabilidade: venda em cartões a receber; crédito = bancos (líquido) + taxa, contra cartões a receber (bruto)
    const crPv = (await call('faturamento', 'GET', `/api/v1/accounting/integration/preview?competencia=${crHoje.slice(0, 7)}`)).body;
    check('integração: crédito de cartão (R$ 500 = 494 no banco + 6 de taxa) e as vendas no cartão', crPv?.por_origem?.cartao?.quantidade === 1 && crPv.por_origem.cartao.valor === 500
          && crPv.fatos.filter((f: any) => f.origem === 'particular' && /no cartão/.test(f.historico)).length >= 2, crPv?.por_origem);
    const crFx = (await call('faturamento', 'GET', `/api/v1/cash-flow?de=${crHoje}&ate=${addD(crHoje, 100)}`)).body;
    const crFo = crFx?.entradas_por_origem?.find((o: any) => o.origem === 'Cartão Stone recepção');
    check('fluxo de caixa: cartão pelo líquido (recebido hoje R$ 494; R$ 960,01 previstos nas datas das parcelas)', crFo?.realizado === 494 && crFo.previsto === 960.01, crFo);
    const crEd = await call('admin', 'PATCH', `/api/v1/card/acquirers/${crMaq.body?.id}`, { ativa: false });
    check('maquininha desativada: venda no cartão volta a não exigir maquininha', crEd.body?.ativa === false
          && (await crRec({ registro_id: crC.id, forma: 'cartao' })).body?.recebimento?.cartao === null);
    const crAud = (await q1(`SELECT action FROM audit_logs WHERE entity = 'card_acquirer'`)).map((e: any) => e.action);
    check('auditoria da maquininha', crAud.includes('inclusao') && crAud.includes('alteracao'), crAud);
    const crVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM card_acquirers)::int + (SELECT count(*) FROM card_receivables)::int AS n`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga maquininhas nem recebíveis', crVida === 0, crVida);

    section('98zb. Antecipação de recebíveis de cartão: simulação, desconto pela taxa ao mês, conciliação do crédito único, cancelamento e contabilidade');
    await call('admin', 'PATCH', `/api/v1/card/acquirers/${crMaq.body?.id}`, { ativa: true });
    const crD = await hnConta({ proc: ONCP, dia: crHoje, status: 'particular_pendente', valor: 400 });
    const crVd = await crRec({ registro_id: crD.id, forma: 'cartao', cartao: { maquininha_id: crMaq.body?.id, modalidade: 'credito' } });
    check('venda no crédito à vista: líquido R$ 388 em 30 dias', crVd.body?.recebimento?.cartao?.liquido === 388, crVd.body?.recebimento ?? crVd.body);
    const atCred = crDU(crHoje), atAte = addD(crHoje, 70);
    const atDias = (d: string) => Math.round((Date.parse(`${d}T12:00:00Z`) - Date.parse(`${atCred}T12:00:00Z`)) / 864e5);
    const atAlvo = ((await crLista('previstos'))?.recebiveis ?? []).filter((r: any) => r.previsto > atCred && r.previsto <= atAte);
    const atDescEsp = Math.round(atAlvo.reduce((s2: number, r: any) => s2 + r.liquido * 0.02 * atDias(r.previsto) / 30, 0) * 100) / 100;
    const atBase = { maquininha_id: crMaq.body?.id, ate: atAte, data_credito: crHoje };
    check('recepção não antecipa → 403; recebíveis e data limite juntos → 400', (await call('recepcao', 'POST', '/api/v1/card/advances', { ...atBase, taxa_mes: 2 })).status === 403
          && (await call('faturamento', 'POST', '/api/v1/card/advances', { ...atBase, ids: [crRecA?.id], taxa_mes: 2 })).status === 400
          && (await call('recepcao', 'GET', '/api/v1/card/advances')).status === 403);
    const atSim = await call('faturamento', 'POST', '/api/v1/card/advances', { ...atBase, taxa_mes: 2, simular: true });
    check('simulação: 3 recebíveis (2 parcelas + crédito à vista), desconto de 2% a.m. pro rata dia, nada gravado', atSim.status === 200 && atSim.body.simulacao === true
          && atSim.body.recebiveis === 3 && atAlvo.length === 3 && atSim.body.bruto === 1028.01 && atSim.body.desconto === atDescEsp
          && atSim.body.liquido === Math.round((1028.01 - atDescEsp) * 100) / 100 && (await q1(`SELECT 1 FROM card_advances`)).length === 0, { sim: atSim.body, atDescEsp });
    check('recebível já recebido → 409; desconto maior que o antecipado → 422; crédito em data passada → 422',
          (await call('faturamento', 'POST', '/api/v1/card/advances', { maquininha_id: crMaq.body?.id, ids: [crRecA?.id], desconto: 1 })).body?.erro?.codigo === 'RECEBIVEL_NAO_PREVISTO'
          && (await call('faturamento', 'POST', '/api/v1/card/advances', { ...atBase, desconto: 2000 })).body?.erro?.codigo === 'DESCONTO_INVALIDO'
          && (await call('faturamento', 'POST', '/api/v1/card/advances', { ...atBase, data_credito: addD(crHoje, -7), taxa_mes: 2 })).body?.erro?.codigo === 'DATA_CREDITO_PASSADA');
    const at1 = await call('faturamento', 'POST', '/api/v1/card/advances', { ...atBase, taxa_mes: 2, observacao: 'Proposta Stone' });
    check('antecipação registrada (201) com o mesmo cálculo da simulação', at1.status === 201 && at1.body.desconto === atDescEsp && at1.body.recebiveis === 3, at1.body);
    const atPrev = await crLista('previstos');
    check('agenda: recebíveis antecipados saem do "a receber" e aparecem como antecipados', atPrev?.recebiveis?.filter((r: any) => r.situacao === 'antecipado' && r.antecipacao_id === at1.body?.id).length === 3
          && atPrev.resumo.a_receber === 320 && atPrev.resumo.antecipado_em_aberto === 1028.01, atPrev?.resumo);
    check('antecipar de novo o mesmo período → 422 (nada sobrou)', (await call('faturamento', 'POST', '/api/v1/card/advances', { ...atBase, taxa_mes: 2 })).body?.erro?.codigo === 'SEM_RECEBIVEIS');
    const crMovD = crVd.body?.turno?.movimentos?.find((m: any) => m.tipo === 'recebimento' && m.atendimento === crD.protocolo);
    check('estornar venda com parcela em antecipação aberta → 409', (await call('recepcao', 'POST', `/api/v1/cash/movements/${crMovD?.id}/reverse`, { motivo: 'Paciente pediu cancelamento' })).body?.erro?.codigo === 'CARTAO_ANTECIPADO');
    const atCan = await call('faturamento', 'POST', `/api/v1/card/advances/${at1.body?.id}/cancel`, { motivo: 'Taxa alta, renegociar' });
    check('cancelar a antecipação libera os recebíveis; cancelar de novo → 409', atCan.body?.recebiveis_liberados === 3
          && (await call('faturamento', 'POST', `/api/v1/card/advances/${at1.body?.id}/cancel`, { motivo: 'De novo' })).body?.erro?.codigo === 'ANTECIPACAO_CANCELADA'
          && (await crLista('previstos'))?.resumo?.antecipado_em_aberto === 0, atCan.body);
    check('sem antecipação, o estorno da venda volta a funcionar', (await call('recepcao', 'POST', `/api/v1/cash/movements/${crMovD?.id}/reverse`, { motivo: 'Paciente pediu cancelamento' })).status === 200);
    const atParc = (atPrev?.recebiveis ?? []).filter((r: any) => r.modalidade === 'parcelado' && r.parcela <= 2).map((r: any) => r.id);
    const at2 = await call('faturamento', 'POST', '/api/v1/card/advances', { maquininha_id: crMaq.body?.id, ids: atParc, desconto: 20.01 });
    check('antecipação das parcelas 1 e 2 com desconto em reais: R$ 640,01 − 20,01 = R$ 620', at2.status === 201 && at2.body.bruto === 640.01 && at2.body.liquido === 620 && at2.body.taxa_mes === null, at2.body);
    await call('faturamento', 'POST', `/api/v1/bank/accounts/${bc_id}/lines`, { data: crHoje, valor: 620, descricao: 'CRED STONE ANTECIPACAO' });
    const atLin = (await call('faturamento', 'GET', `/api/v1/bank/accounts/${bc_id}/statement?de=${crHoje}&ate=${crHoje}&situacao=pendentes`)).body?.linhas?.find((l: any) => l.descricao === 'CRED STONE ANTECIPACAO');
    check('recebível antecipado não concilia avulso → 409', (await call('faturamento', 'POST', `/api/v1/bank/lines/${atLin?.id}/match`, { tipo: 'cartao', ids: atParc })).body?.erro?.codigo === 'RECEBIVEL_ANTECIPADO');
    const atSug = (await call('faturamento', 'GET', `/api/v1/bank/lines/${atLin?.id}/suggestions`)).body?.candidatos ?? [];
    check('sugestão: a antecipação (e não as parcelas soltas)', atSug.some((c: any) => c.tipo === 'antecipacao' && c.id === at2.body?.id) && !atSug.some((c: any) => c.tipo === 'cartao'), atSug);
    const atMt = await call('faturamento', 'POST', `/api/v1/bank/lines/${atLin?.id}/match`, { tipo: 'antecipacao', id: at2.body?.id });
    const atList = async () => (await call('faturamento', 'GET', '/api/v1/card/advances')).body;
    check('conciliada: antecipação creditada e as parcelas recebidas na data do extrato', atMt.status === 200 && /Antecipação Stone recepção/.test(atMt.body.conciliacao.referencia)
          && /desconto da antecipação R\$ 20,01/.test(atMt.body.conciliacao.referencia)
          && (await atList())?.antecipacoes?.find((a: any) => a.id === at2.body?.id)?.situacao === 'recebida'
          && (await crLista('recebidos'))?.recebiveis?.filter((r: any) => atParc.includes(r.id) && r.recebido_em === crHoje).length === 2, atMt.body);
    check('antecipação creditada não cancela → 409', (await call('faturamento', 'POST', `/api/v1/card/advances/${at2.body?.id}/cancel`, { motivo: 'Tentativa' })).body?.erro?.codigo === 'ANTECIPACAO_RECEBIDA');
    await call('faturamento', 'POST', `/api/v1/bank/lines/${atLin?.id}/unmatch`, { motivo: 'Conferir' });
    check('desfazer a conciliação reabre a antecipação', (await atList())?.antecipacoes?.find((a: any) => a.id === at2.body?.id)?.situacao === 'aberta'
          && (await crLista('previstos'))?.resumo?.antecipado_em_aberto === 640.01);
    await call('faturamento', 'POST', `/api/v1/bank/lines/${atLin?.id}/match`, { tipo: 'antecipacao', id: at2.body?.id });
    const atPv = (await call('faturamento', 'GET', `/api/v1/accounting/integration/preview?competencia=${crHoje.slice(0, 7)}`)).body;
    check('integração: antecipação = R$ 620 no banco + 26,66 de taxa + 20,01 de desconto, contra 666,67 de cartões a receber (bruto)', atPv?.por_origem?.cartao?.quantidade === 2
          && atPv.fatos.some((f: any) => f.origem === 'cartao' && /Antecipação de cartão/.test(f.historico) && f.valor === 666.67), atPv?.fatos?.filter((f: any) => f.origem === 'cartao'));
    const atFx = (await call('faturamento', 'GET', `/api/v1/cash-flow?de=${crHoje}&ate=${addD(crHoje, 100)}`)).body;
    const atFa = atFx?.entradas_por_origem?.find((o: any) => o.origem === 'Antecipação cartão Stone recepção');
    const atFc = atFx?.entradas_por_origem?.find((o: any) => o.origem === 'Cartão Stone recepção');
    check('fluxo de caixa: antecipação realizada R$ 620; cartão segue com R$ 494 recebidos e só a 3ª parcela prevista', atFa?.realizado === 620 && atFc?.realizado === 494 && atFc.previsto === 320, { atFa, atFc });
    const atAud = (await q1(`SELECT action FROM audit_logs WHERE entity = 'card_advance'`)).map((e: any) => e.action);
    check('auditoria da antecipação', atAud.includes('inclusao') && atAud.includes('cancelamento'), atAud);
    const atVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT count(*)::int AS n FROM card_advances`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga antecipações', atVida === 0, atVida);

    section('98zc. DMED: responsável financeiro, prévia do ano, pendências e arquivo do PGD');
    const dmY = Number(crHoje.slice(0, 4)) - 2, dmCur = Number(crHoje.slice(0, 4));
    const dmCpf = (b9: string) => { const d = (s2: string, n: number) => { let t = 0; for (let i = 0; i < n; i++) t += Number(s2[i]) * (n + 1 - i); const r = (t * 10) % 11; return r === 10 ? 0 : r; };
      const x = b9 + d(b9, 9); return x + d(x, 10); };
    const [dmC1, dmC4, dmCQ] = [dmCpf('847261093'), dmCpf('615739284'), dmCpf('902184736')];
    const dmPac = async (nome: string, cpf: string | null, nasc: string | null, pront: string) =>
      (await q1(`INSERT INTO patients (tenant_id, name, cpf, birth_date, medical_record) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [T1, nome, cpf, nasc, pront]))[0].id as string;
    const dmP1 = await dmPac('Ana Titular DMED', dmC1, '1980-03-10', 'DMED-E2E-1');
    const dmP2 = await dmPac('Bruno Filho DMED', null, '2015-07-01', 'DMED-E2E-2');
    const dmP3 = await dmPac('Carla Sem Dados DMED', null, null, 'DMED-E2E-3');
    const dmP4 = await dmPac('Davi Filho DMED', dmC4, '2012-01-20', 'DMED-E2E-4');
    const dmConta = async (pac: string, valor: number, dia: string, status = 'particular_pago', ins: string | null = null) => {
      const [a] = await q1(`INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
                            VALUES ($1, $2, 'consulta', 'primeira_consulta', 'realizado', $3, $4, $5, $6, ($7::date + time '10:00') AT TIME ZONE 'America/Sao_Paulo',
                                    ($7::date + time '10:30') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id`,
                         [T1, `HON-E2E-${++hnSeq}`, pac, ONCP, hnProf.id, hnSala.id, dia]);
      await q1(`INSERT INTO financial_records (tenant_id, appointment_id, patient_id, insurer_id, status, amount_expected, billed_at)
                VALUES ($1, $2, $3, $4, $5, $6, ($7::date + time '12:00') AT TIME ZONE 'America/Sao_Paulo')`,
               [T1, a.id, pac, ins, status, valor, status === 'particular_pendente' ? null : dia]);
    };
    await dmConta(dmP1, 200, `${dmY}-02-10`); await dmConta(dmP1, 100.5, `${dmY}-12-31`);
    await dmConta(dmP1, 999, `${dmY}-05-05`, 'particular_pendente');        // estornado: volta a pendente e sai
    await dmConta(dmP1, 777, `${dmY}-05-06`, 'faturado', BRAD);              // convênio não entra
    await dmConta(dmP1, 50, `${dmY + 1}-01-01`);                              // outro ano
    await dmConta(dmP2, 150, `${dmY}-06-01`); await dmConta(dmP3, 80, `${dmY}-08-01`); await dmConta(dmP4, 120.25, `${dmY}-09-01`);
    const dmPrev = async () => (await call('faturamento', 'GET', `/api/v1/dmed?ano=${dmY}`)).body;
    check('recepção não vê a DMED → 403', (await call('recepcao', 'GET', `/api/v1/dmed?ano=${dmY}`)).status === 403);
    const dmx1 = await dmPrev();
    check('prévia: só particular pago no ano (sem estorno, convênio ou outro ano); sem CPF e sem responsável vira pendência',
          dmx1?.resumo?.total === 420.75 && dmx1.resumo.responsaveis === 2 && dmx1.resumo.pendencias === 2 && dmx1.resumo.valor_pendente === 230
          && dmx1.pendencias.every((p: any) => p.codigo === 'SEM_CPF') && dmx1.responsaveis.find((r: any) => r.cpf === `***.${dmC1.slice(3, 6)}.${dmC1.slice(6, 9)}-**`)?.proprio === 300.5, dmx1?.resumo);
    const dmPut = (pront: string, b: any, key: keyof typeof KEYS = 'recepcao') => call(key, 'PUT', `/api/v1/patients/by-record/${pront}/payer`, b);
    check('responsável com CPF inválido → 400; CPF do próprio paciente → 422', (await dmPut('DMED-E2E-2', { nome: 'Mãe', cpf: '12345678900' })).status === 400
          && (await dmPut('DMED-E2E-4', { nome: 'Davi', cpf: dmC4 })).body?.erro?.codigo === 'RESPONSAVEL_E_O_PACIENTE');
    const dmR2 = await dmPut('DMED-E2E-2', { nome: 'Quitéria Responsável', cpf: dmCQ, parentesco: 'mãe' });
    await dmPut('DMED-E2E-3', { nome: 'Quitéria Responsável', cpf: dmCQ });
    await dmPut('DMED-E2E-4', { nome: 'Ana Titular DMED', cpf: dmC1, parentesco: 'mãe' }, 'faturamento');
    check('responsável salvo pela recepção, com CPF mascarado', dmR2.status === 200 && dmR2.body.responsavel?.cpf === `***.${dmCQ.slice(3, 6)}.${dmCQ.slice(6, 9)}-**`
          && dmR2.body.responsavel.parentesco === 'mãe', dmR2.body);
    const [dmCif] = await q1(`SELECT count(*)::int AS n FROM patient_payers WHERE position($1::bytea in cpf_enc) > 0`, [dmCQ]);
    check('CPF do responsável cifrado no banco', dmCif.n === 0, dmCif);
    const dmx2 = await dmPrev();
    check('beneficiário sem CPF e sem nascimento → pendência', dmx2?.pendencias?.length === 1 && dmx2.pendencias[0].codigo === 'BENEFICIARIO_SEM_IDENTIFICACAO', dmx2?.pendencias);
    const dmFile = async (b: any) => {
      const r = await fetch(`${BASE}/api/v1/dmed/file`, { method: 'POST', headers: { authorization: `Bearer ${KEYS.faturamento}`, 'content-type': 'application/json' }, body: JSON.stringify(b) });
      const bytes = Buffer.from(await r.arrayBuffer());
      return { status: r.status, tipo: r.headers.get('content-type') ?? '', nome: /filename="([^"]+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? '',
               texto: bytes.toString('latin1'), json: (() => { try { return JSON.parse(bytes.toString('utf8')); } catch { return null; } })() };
    };
    const dmBody = { ano: dmY, responsavel_cnpj_cpf: dmC1, preenchimento: { cpf: dmCQ, nome: 'Contadora Teste', ddd: '11', telefone: '3333-4444', email: 'contabil@exemplo.com' } };
    const dmF1 = await dmFile(dmBody);
    check('arquivo com pendência → 422 com a lista', dmF1.json?.erro?.codigo === 'DMED_COM_PENDENCIAS' && dmF1.json.erro.detalhes?.pendencias?.length === 1, dmF1.json);
    await q1(`UPDATE patients SET birth_date = '1990-04-04' WHERE id = $1`, [dmP3]);
    const dmx3 = await dmPrev();
    const dmQ = dmx3?.responsaveis?.find((r: any) => r.nome === 'Quitéria Responsável');
    check('prévia sem pendências: a mãe paga pelos dois filhos; a titular paga por si e pelo filho', dmx3?.resumo?.pendencias === 0 && dmx3.resumo.total === 650.75
          && dmQ?.proprio === 0 && dmQ.beneficiarios.length === 2 && dmQ.total === 230
          && dmx3.responsaveis.find((r: any) => r.nome === 'Ana Titular DMED')?.beneficiarios?.[0]?.valor === 120.25, dmx3);
    check('ano em curso → 422; retificadora sem recibo → 422', (await dmFile({ ...dmBody, ano: dmCur })).json?.erro?.codigo === 'ANO_INVALIDO'
          && (await dmFile({ ...dmBody, retificadora: true })).json?.erro?.codigo === 'RECIBO_OBRIGATORIO');
    const dmF = await dmFile(dmBody);
    const dmL = dmF.texto.split('\r\n');
    const dmEsp = [
      `Dmed|${dmCur}|${dmY}|N|||`, `RESPO|${dmCQ}|Contadora Teste|11|33334444|||contabil@exemplo.com|`,
      `DECPJ|11222333000181|`, 'PSS|',
    ];
    const dmRp = dmL.filter((l) => l.startsWith('RPPSS|')), dmBr = dmL.filter((l) => l.startsWith('BRPPSS|'));
    const dmOrd = [dmC1, dmCQ].sort();
    check('arquivo: cabeçalho, declarante prestador (tipo 1), PSS e fim, com CRLF', dmF.status === 200 && /text\/plain/.test(dmF.tipo) && dmF.nome === `DMED-${dmY}-11222333000181.txt`
          && dmL[0] === dmEsp[0] && dmL[1] === dmEsp[1] && dmL[2].startsWith(dmEsp[2]) && dmL[2].split('|')[3] === '1' && dmL[2].split('|')[6] === dmC1 && dmL[2].split('|')[7] === 'N'
          && dmL[3] === 'PSS|' && dmL.at(-2) === 'FIMDmed|' && dmL.at(-1) === '', dmL.slice(0, 4));
    check('RPPSS em ordem de CPF, valor em centavos (próprio só quando há)', dmRp.length === 2 && dmRp.map((l) => l.split('|')[1]).join() === dmOrd.join()
          && dmRp.includes(`RPPSS|${dmC1}|Ana Titular DMED|30050|`) && dmRp.includes(`RPPSS|${dmCQ}|Quitéria Responsável||`), dmRp);
    check('BRPPSS: com CPF sem data; sem CPF com a data de nascimento', dmBr.includes(`BRPPSS|${dmC4}||Davi Filho DMED|12025|`)
          && dmBr.includes('BRPPSS||20150701|Bruno Filho DMED|15000|') && dmBr.includes('BRPPSS||19900404|Carla Sem Dados DMED|8000|')
          && dmF.texto.includes('Quitéria') && Buffer.from(dmF.texto, 'latin1').includes(Buffer.from([0xe9])), dmBr);
    const dmBrQ = dmL.slice(dmL.findIndex((l) => l.startsWith(`RPPSS|${dmCQ}|`)) + 1).filter((l, i, arr) => arr.slice(0, i + 1).every((x) => x.startsWith('BRPPSS|')));
    check('beneficiários sem CPF ordenados pela data de nascimento, logo abaixo do responsável', dmBrQ.map((l) => l.split('|')[2]).join() === '19900404,20150701', dmBrQ);
    const dmFr = await dmFile({ ...dmBody, retificadora: true, recibo: '123456789012' });
    check('retificadora com recibo', dmFr.texto.startsWith(`Dmed|${dmCur}|${dmY}|S|123456789012||`) && /retificadora/.test(dmFr.nome), dmFr.texto.slice(0, 40));
    const dmDel = await call('recepcao', 'DELETE', '/api/v1/patients/by-record/DMED-E2E-3/payer');
    check('remover o responsável: o paciente volta a ser o pagador (sem CPF → pendência)', dmDel.body?.responsavel === null && (await dmPrev())?.resumo?.pendencias === 1
          && (await call('recepcao', 'DELETE', '/api/v1/patients/by-record/DMED-E2E-3/payer')).status === 404);
    const dmAud = (await q1(`SELECT action FROM audit_logs WHERE entity IN ('dmed', 'patient') AND action IN ('arquivo_gerado', 'responsavel_financeiro', 'responsavel_financeiro_removido')`)).map((e: any) => e.action);
    check('auditoria: arquivo gerado e responsável financeiro', dmAud.includes('arquivo_gerado') && dmAud.includes('responsavel_financeiro') && dmAud.includes('responsavel_financeiro_removido'), dmAud);
    const dmVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT count(*)::int AS n FROM patient_payers`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga responsáveis financeiros', dmVida === 0, dmVida);

    section('98zd. Cobrança de particulares: carteira por idade, contatos e promessas, lembrete pelo LigaZap, régua e desconto');
    const cbPac = async (nome: string, fone: string | null, pront: string) =>
      (await q1(`INSERT INTO patients (tenant_id, name, phone_whatsapp, medical_record) VALUES ($1, $2, $3, $4) RETURNING id`, [T1, nome, fone, pront]))[0].id as string;
    const cbA = await cbPac('Paciente Cobrança E2E Alfa', '+5511988887701', 'COB-E2E-A');
    const cbB = await cbPac('Paciente Cobrança E2E Beta', null, 'COB-E2E-B');
    const cbC = await cbPac('Paciente Cobrança E2E Gama', '+5511988887703', 'COB-E2E-C');
    const cbConta = async (pac: string, valor: number, dias: number, status = 'particular_pendente', ast = 'realizado') => {
      const dia = addD(crHoje, -dias);
      const [a] = await q1(`INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
                            VALUES ($1, $2, 'consulta', 'primeira_consulta', $8, $3, $4, $5, $6, ($7::date + time '10:00') AT TIME ZONE 'America/Sao_Paulo',
                                    ($7::date + time '10:30') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id`,
                         [T1, `HON-E2E-${++hnSeq}`, pac, ONCP, hnProf.id, hnSala.id, dia, ast]);
      const [f] = await q1(`INSERT INTO financial_records (tenant_id, appointment_id, patient_id, status, amount_expected, billed_at)
                            VALUES ($1, $2, $3, $4, $5, ($6::date + time '12:00') AT TIME ZONE 'America/Sao_Paulo') RETURNING id`,
                           [T1, a.id, pac, status, valor, status === 'particular_pago' ? dia : null]);
      return f.id as string;
    };
    const cbF1 = await cbConta(cbA, 100, 10); await cbConta(cbA, 50, 95);
    await cbConta(cbA, 999, 5, 'particular_pago');                  // pago não entra
    await cbConta(cbA, 888, -3, 'particular_pendente', 'agendado'); // ainda não realizado não é dívida
    await cbConta(cbB, 200, 40); await cbConta(cbC, 80, 2);
    const cbCart = async (qs = '') => (await call('faturamento', 'GET', `/api/v1/collections?busca=${encodeURIComponent('cobrança e2e')}${qs}`)).body;
    check('recepção não vê a carteira → 403, mas abre o paciente', (await call('recepcao', 'GET', '/api/v1/collections')).status === 403
          && (await call('recepcao', 'GET', '/api/v1/collections/patients/COB-E2E-A')).status === 200);
    const cb1 = await cbCart();
    const cbDa = cb1?.devedores?.find((d: any) => d.prontuario === 'COB-E2E-A');
    check('carteira: só realizado e não pago, idade pelo atendimento mais antigo', cb1?.devedores?.length === 3 && cbDa?.total === 150 && cbDa.atendimentos === 2
          && cbDa.dias === 95 && cbDa.faixa === 'acima_90' && cb1.devedores.find((d: any) => d.prontuario === 'COB-E2E-B')?.faixa === '31_60'
          && cb1.resumo.faixas.acima_90 >= 50 && cb1.devedores[0].prontuario === 'COB-E2E-A', cb1?.devedores);
    const cbCt = (pront: string, b: any, key: keyof typeof KEYS = 'recepcao') => call(key, 'POST', `/api/v1/collections/patients/${pront}/contacts`, b);
    check('promessa sem data → 400; data passada → 422; acima do saldo → 422', (await cbCt('COB-E2E-A', { canal: 'telefone', resultado: 'promessa' })).status === 400
          && (await cbCt('COB-E2E-A', { canal: 'telefone', resultado: 'promessa', promessa_data: addD(crHoje, -1) })).body?.erro?.codigo === 'PROMESSA_NO_PASSADO'
          && (await cbCt('COB-E2E-A', { canal: 'telefone', resultado: 'promessa', promessa_data: addD(crHoje, 5), promessa_valor: 151 })).body?.erro?.codigo === 'PROMESSA_ACIMA_DO_SALDO');
    const cbP = await cbCt('COB-E2E-A', { canal: 'telefone', resultado: 'promessa', promessa_data: addD(crHoje, 5), promessa_valor: 150, observacao: 'Paga na sexta' });
    check('promessa registrada pela recepção, com o saldo do momento', cbP.status === 201 && cbP.body.contatos[0].resultado === 'promessa' && cbP.body.contatos[0].saldo === 150
          && (await cbCart('&situacao=promessa_em_dia'))?.devedores?.map((d: any) => d.prontuario).join() === 'COB-E2E-A', cbP.body?.contatos);
    await q1(`INSERT INTO collection_contacts (tenant_id, patient_id, channel, outcome, promised_on, debt_amount, created_by) VALUES ($1, $2, 'whatsapp', 'promessa', $3, 200, 'e2e')`,
             [T1, cbB, addD(crHoje, -2)]);
    check('promessa vencida com saldo → quebrada; paciente sem contato no filtro', (await cbCart('&situacao=promessa_quebrada'))?.devedores?.map((d: any) => d.prontuario).join() === 'COB-E2E-B'
          && (await cbCart('&situacao=sem_contato'))?.devedores?.map((d: any) => d.prontuario).join() === 'COB-E2E-C'
          && (await cbCt('COB-E2E-NAO', { canal: 'telefone', resultado: 'recusa' })).status === 404);
    const cbLb = (pront: string) => call('recepcao', 'POST', `/api/v1/collections/patients/${pront}/reminder`);
    const cbL1 = await cbLb('COB-E2E-A');
    const cbOut = async () => q1(`SELECT payload->>'mensagem_whatsapp' AS msg, payload->'paciente'->>'telefone' AS tel FROM webhook_outbox WHERE event_type = 'billing.reminder' ORDER BY created_at`);
    const cbO1 = await cbOut();
    check('lembrete: evento billing.reminder com valor e datas, sem o procedimento', cbL1.status === 200 && /R\$ 150,00/.test(cbL1.body.mensagem_whatsapp)
          && cbO1.length >= 1 && cbO1.some((o: any) => o.tel === '+5511988887701' && /Pagamento em aberto/.test(o.msg) && !/consulta/i.test(o.msg)), { msg: cbL1.body, cbO1 });
    check('sem WhatsApp → 422; lembrete de novo em menos de 3 dias → 409', (await cbLb('COB-E2E-B')).body?.erro?.codigo === 'SEM_WHATSAPP'
          && (await cbLb('COB-E2E-A')).body?.erro?.codigo === 'LEMBRETE_RECENTE');
    const cbRg = (b: any) => call('faturamento', 'POST', '/api/v1/collections/reminders', b);
    const cbS = await cbRg({ dias_minimos: 1, intervalo_dias: 7, simular: true });
    const cbAlvo = (cbS.body?.pacientes ?? []).map((x: any) => x.prontuario).filter((x: string) => x.startsWith('COB-E2E'));
    check('régua (simulação): fora quem tem promessa em dia, lembrete recente ou não tem WhatsApp', cbS.status === 200 && cbS.body.simulacao === true
          && cbAlvo.join() === 'COB-E2E-C' && cbS.body.fora_da_regua.sem_whatsapp >= 1 && cbS.body.enviados === 0, cbS.body);
    const cbAntes = (await cbOut()).length;
    const cbR = await cbRg({ dias_minimos: 1, intervalo_dias: 7 });
    const cbDepois = (await cbOut()).length;
    check('régua enviada: um evento por paciente na régua, e a régua de novo não repete', cbR.body?.enviados === cbR.body?.alvo && cbDepois - cbAntes === cbR.body.enviados
          && (await cbRg({ dias_minimos: 1, intervalo_dias: 7, simular: true })).body?.alvo === 0, { r: cbR.body, cbAntes, cbDepois });
    check('recepção não dispara a régua → 403', (await call('recepcao', 'POST', '/api/v1/collections/reminders', { simular: true })).status === 403);
    const cbDs = (id: string, b: any, key: keyof typeof KEYS = 'faturamento') => call(key, 'POST', `/api/v1/financial/${id}/discount`, b);
    check('desconto acima de 30% pelo faturamento → 403; desconto ≥ valor → 422; recepção → 403', (await cbDs(cbF1, { valor: 40, motivo: 'Negociação' })).body?.erro?.codigo === 'DESCONTO_ACIMA_DO_LIMITE'
          && (await cbDs(cbF1, { valor: 100, motivo: 'Negociação' }, 'admin')).body?.erro?.codigo === 'DESCONTO_INVALIDO'
          && (await cbDs(cbF1, { valor: 10, motivo: 'Negociação' }, 'recepcao')).status === 403);
    const cbD1 = await cbDs(cbF1, { valor: 20, motivo: 'Pagamento à vista combinado' });
    const cbD2 = await cbDs(cbF1, { valor: 15, motivo: 'Autorizado pela diretoria' }, 'admin');
    const cbDet = (await call('faturamento', 'GET', '/api/v1/collections/patients/COB-E2E-A')).body;
    check('desconto de 20% e depois +15% pelo admin: valor 65, motivos acumulados, saldo da carteira cai', cbD1.body?.valor === 80 && cbD1.body.percentual === 20
          && cbD2.body?.valor === 65 && cbD2.body.desconto === 35 && cbDet?.situacao?.total === 115
          && /à vista.*diretoria/.test(cbDet.contas.find((c: any) => c.id === cbF1)?.motivo_desconto ?? ''), { cbD1: cbD1.body, cbD2: cbD2.body });
    const cbAud = (await q1(`SELECT action FROM audit_logs WHERE action IN ('contato_cobranca', 'desconto', 'regua_cobranca')`)).map((e: any) => e.action);
    check('auditoria: contato, desconto e régua', cbAud.includes('contato_cobranca') && cbAud.includes('desconto') && cbAud.includes('regua_cobranca'), cbAud);
    const cbVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT count(*)::int AS n FROM collection_contacts`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga contatos de cobrança', cbVida === 0, cbVida);

    section('98ze. LGPD: pedidos do titular com prazo, identidade e resposta; guarda do prontuário; consentimentos; relatório do titular');
    const lgPed = (b: any, key: keyof typeof KEYS = 'recepcao') => call(key, 'POST', '/api/v1/privacy/requests', b);
    const lgBase = { canal: 'presencial', solicitante: { nome: 'Ana Titular DMED', vinculo: 'titular' } };
    check('farmácia não vê pedidos LGPD → 403', (await call('farmacia', 'GET', '/api/v1/privacy/requests')).status === 403);
    const lg1 = await lgPed({ ...lgBase, prontuario: 'DMED-E2E-1', tipo: 'eliminacao', detalhes: 'Quero apagar meus dados' });
    check('pedido de eliminação: protocolo, prazo de 15 dias e análise da guarda do prontuário (20 anos)', lg1.status === 201
          && new RegExp(`^LGPD-${crHoje.slice(0, 4)}-\\d{4}$`).test(lg1.body.protocolo) && lg1.body.prazo === addD(crHoje, 15) && lg1.body.situacao === 'aberto'
          && lg1.body.analise?.tem_prontuario === true && lg1.body.analise.pode_eliminar === false
          && lg1.body.analise.guarda_ate === `${Number(lg1.body.analise.ultimo_registro.slice(0, 4)) + 20}${lg1.body.analise.ultimo_registro.slice(4)}`, lg1.body);
    const [lgNovo] = await q1(`INSERT INTO patients (tenant_id, name, medical_record) VALUES ($1, 'Paciente Só Cadastro LGPD', 'LGPD-E2E-0') RETURNING id`, [T1]);
    const lg0 = await lgPed({ ...lgBase, prontuario: 'LGPD-E2E-0', tipo: 'eliminacao', solicitante: { nome: 'Paciente Só Cadastro LGPD', vinculo: 'titular' } });
    check('sem prontuário: pode eliminar; protocolo seguinte', lg0.body?.analise?.pode_eliminar === true && lg0.body.analise.tem_prontuario === false
          && Number(lg0.body.protocolo.slice(-4)) === Number(lg1.body.protocolo.slice(-4)) + 1 && !!lgNovo, lg0.body);
    check('data futura → 422; paciente inexistente → 404; tipo inválido → 400', (await lgPed({ ...lgBase, prontuario: 'DMED-E2E-1', tipo: 'acesso', recebido_em: addD(crHoje, 2) })).body?.erro?.codigo === 'DATA_FUTURA'
          && (await lgPed({ ...lgBase, prontuario: 'NAO-EXISTE', tipo: 'acesso' })).status === 404
          && (await lgPed({ ...lgBase, prontuario: 'DMED-E2E-1', tipo: 'apagar_tudo' })).status === 400);
    const lg2 = await lgPed({ ...lgBase, prontuario: 'DMED-E2E-4', tipo: 'acesso', solicitante: { nome: 'Ana Titular DMED', vinculo: 'responsavel_legal' } }, 'faturamento');
    const lgResp = (id: string, b: any, key: keyof typeof KEYS = 'admin') => call(key, 'POST', `/api/v1/privacy/requests/${id}/answer`, b);
    check('responder: recepção → 403; atender sem identidade → 422; negar sem fundamento → 400',
          (await lgResp(lg1.body?.id, { situacao: 'negado', resposta: 'Resposta qualquer', fundamento: 'x x x x x' }, 'recepcao')).status === 403
          && (await lgResp(lg2.body?.id, { situacao: 'atendido', resposta: 'Segue o relatório dos seus dados.' })).body?.erro?.codigo === 'IDENTIDADE_NAO_CONFERIDA'
          && (await lgResp(lg1.body?.id, { situacao: 'negado', resposta: 'Não é possível eliminar.' })).status === 400);
    const lgN = await lgResp(lg1.body?.id, { situacao: 'negado', resposta: 'O prontuário precisa ser guardado; bloqueamos as mensagens não essenciais.', fundamento: 'Lei 13.787/2018, art. 6º; LGPD art. 16, I' });
    const lgA = await lgResp(lg2.body?.id, { situacao: 'atendido', resposta: 'Relatório entregue em mãos ao responsável legal.', identidade_conferida: true, identidade_obs: 'RG e certidão de nascimento' });
    check('negado com fundamento; atendido conferindo a identidade; responder de novo → 409', lgN.body?.situacao === 'negado' && /13\.787/.test(lgN.body.fundamento)
          && lgA.body?.situacao === 'atendido' && lgA.body.identidade_conferida === true && !!lgA.body.respondido_em
          && (await lgResp(lg2.body?.id, { situacao: 'atendido', resposta: 'De novo, repetido.' })).body?.erro?.codigo === 'PEDIDO_JA_RESPONDIDO', { lgN: lgN.body, lgA: lgA.body });
    await q1(`UPDATE privacy_requests SET received_on = $2::date - 20, due_on = $2::date - 5 WHERE id = $1`, [lg0.body?.id, crHoje]);
    const lgL = (await call('recepcao', 'GET', '/api/v1/privacy/requests?situacao=atrasados')).body;
    check('pedido vencido aparece como atrasado no painel', lgL?.pedidos?.some((p: any) => p.id === lg0.body?.id && p.situacao === 'atrasado' && p.dias_restantes === -5)
          && lgL.resumo.atrasados >= 1, lgL?.resumo);
    const lgCs = (pront: string, b: any) => call('recepcao', 'POST', `/api/v1/privacy/patients/${pront}/consents`, b);
    const lgC1 = await lgCs('COB-E2E-C', { finalidade: 'whatsapp_nao_essencial', concedido: false, canal: 'telefone', observacao: 'Pediu para não receber cobrança no WhatsApp' });
    check('oposição registrada: lembrete de cobrança → 422 e a régua deixa de fora', lgC1.status === 201 && lgC1.body.atual.whatsapp_nao_essencial?.concedido === false
          && (await call('recepcao', 'POST', '/api/v1/collections/patients/COB-E2E-C/reminder')).body?.erro?.codigo === 'OPOSICAO_WHATSAPP'
          && ((await call('faturamento', 'POST', '/api/v1/collections/reminders', { dias_minimos: 1, intervalo_dias: 3, simular: true })).body?.fora_da_regua?.oposicao_lgpd ?? 0) >= 1, lgC1.body);
    const lgC2 = await lgCs('COB-E2E-C', { finalidade: 'whatsapp_nao_essencial', concedido: true, canal: 'termo_assinado', pedido_id: lg2.body?.id });
    check('vale o último registro; pedido de outro paciente → 404', lgC2.status === 404
          && (await lgCs('COB-E2E-C', { finalidade: 'whatsapp_nao_essencial', concedido: true, canal: 'termo_assinado' })).body?.atual?.whatsapp_nao_essencial?.concedido === true
          && (await call('recepcao', 'GET', '/api/v1/privacy/patients/COB-E2E-C/consents')).body?.historico?.length === 2);
    check('relatório do titular só pelo admin → 403', (await call('recepcao', 'GET', '/api/v1/privacy/patients/DMED-E2E-4/report')).status === 403);
    const lgRel = await call('admin', 'GET', '/api/v1/privacy/patients/DMED-E2E-4/report?download=1');
    const lgR = lgRel.body;
    check('relatório: cadastro completo, responsável financeiro, atendimentos, DMED no compartilhamento, guarda e pedidos', lgRel.status === 200
          && /attachment; filename="dados-titular-DMED-E2E-4.json"/.test(lgRel.headers.get('content-disposition') ?? '')
          && lgR.titular.cpf === dmC4 && lgR.responsavel_financeiro?.cpf === dmC1 && lgR.atendimentos.length >= 1
          && lgR.compartilhamento.some((c: any) => /Receita Federal/.test(c.com)) && !lgR.compartilhamento.some((c: any) => /LigaZap/.test(c.com))
          && lgR.guarda.tem_prontuario === true && lgR.pedidos_lgpd.some((p: any) => p.protocolo === lg2.body?.protocolo)
          && lgR.historico_de_acesso_e_alteracao.some((h: any) => h.acao === 'responsavel_financeiro'), { ...lgR, atendimentos: lgR?.atendimentos?.length });
    const lgAud = (await q1(`SELECT action FROM audit_logs WHERE action IN ('relatorio_titular', 'resposta', 'consentimento_revogado') OR (entity = 'privacy_request' AND action = 'inclusao')`)).map((e: any) => e.action);
    check('auditoria: pedido, resposta, revogação e relatório', ['inclusao', 'resposta', 'consentimento_revogado', 'relatorio_titular'].every((x) => lgAud.includes(x)), lgAud);
    const lgVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM privacy_requests)::int + (SELECT count(*) FROM patient_consents)::int AS n`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga pedidos nem consentimentos', lgVida === 0, lgVida);
    section('98zf. NFS-e: configuração, DPS de particular e de convênio, retenções, emissão no Emissor Nacional, cancelamento, estorno e livro do mês');
    const nfP = (b: any, key: keyof typeof KEYS = 'faturamento') => call(key, 'POST', '/api/v1/nfse', b);
    const nfDia = addD(crHoje, -747);
    const nfPac = async (nome: string, cpf: string | null, pront: string) =>
      (await q1(`INSERT INTO patients (tenant_id, name, cpf, medical_record) VALUES ($1, $2, $3, $4) RETURNING id`, [T1, nome, cpf, pront]))[0].id as string;
    const nfCa = dmCpf('531864207'), nfCr = dmCpf('418027365');
    const nfA = await nfPac('Paciente NFSE E2E Alfa', nfCa, 'NFSE-E2E-A');
    const nfB = await nfPac('Paciente NFSE E2E Beta', null, 'NFSE-E2E-B');
    const nfC = await nfPac('Paciente NFSE E2E Gama', dmCpf('620497318'), 'NFSE-E2E-C');
    await call('recepcao', 'PUT', '/api/v1/patients/by-record/NFSE-E2E-C/payer', { nome: 'Responsável NFSE Gama', cpf: nfCr, parentesco: 'mãe' });
    const nfA1 = await cbConta(nfA, 300, 747, 'particular_pago'), nfA2 = await cbConta(nfA, 200, 747, 'particular_pago');
    const nfB1 = await cbConta(nfB, 150, 747, 'particular_pago'), nfC1 = await cbConta(nfC, 400, 747, 'particular_pago');
    const nfA3 = await cbConta(nfA, 100, 747);                                   // não pago: não entra
    check('recepção não vê NFS-e → 403; faturamento não configura → 403', (await call('recepcao', 'GET', '/api/v1/nfse')).status === 403
          && (await call('faturamento', 'PUT', '/api/v1/nfse/config', { aliquota_iss: 3 })).status === 403);
    const nfS = await nfP({ tipo: 'particular', de: nfDia, ate: nfDia, simular: true });
    const nfSc = nfS.body?.notas?.find((n: any) => n.tomador.nome === 'Responsável NFSE Gama');
    check('simulação sem configuração: uma DPS por conta paga, tomador é o responsável (CPF mascarado), aviso de tomador sem CPF', nfS.status === 200
          && nfS.body.simulacao === true && nfS.body.configuracao_pendente.length === 2 && nfS.body.notas.length === 4 && nfS.body.resumo.valor === 1050
          && nfS.body.resumo.iss === 21 && nfSc?.tomador.documento === `***.${nfCr.slice(3, 6)}.${nfCr.slice(6, 9)}-**`
          && nfS.body.notas.filter((n: any) => n.avisos.length).length === 1, nfS.body);
    check('gerar sem configuração → 422', (await nfP({ tipo: 'particular', de: nfDia, ate: nfDia })).body?.erro?.codigo === 'NFSE_NAO_CONFIGURADA');
    const nfCfg = (b: any) => call('admin', 'PUT', '/api/v1/nfse/config', b);
    check('lucro presumido com ISS abaixo de 2% → 422; IBGE inválido → 400', (await nfCfg({ regime: 'lucro_presumido', aliquota_iss: 1 })).body?.erro?.codigo === 'ALIQUOTA_MINIMA'
          && (await nfCfg({ municipio_ibge: '355030' })).status === 400);
    const nfC0 = await nfCfg({ inscricao_municipal: '1234567', municipio_ibge: '3550308', regime: 'lucro_presumido', aliquota_iss: 3,
                               convenio: { iss_retido: true, irrf: 1.5, csrf: 4.65 } });
    check('configuração salva pelo admin', nfC0.status === 200 && nfC0.body.pendencias.length === 0 && nfC0.body.aliquota_iss === 3 && nfC0.body.serie === '1'
          && nfC0.body.convenio.csrf === 4.65, nfC0.body);
    check('contas de dois pacientes numa nota → 422; conta não paga → 422', (await nfP({ tipo: 'particular', registros: [nfA1, nfB1] })).body?.erro?.codigo === 'MAIS_DE_UM_PACIENTE'
          && (await nfP({ tipo: 'particular', registros: [nfA1, nfA3] })).body?.erro?.codigo === 'CONTA_FORA_DO_TIPO');
    const nfG1 = await nfP({ tipo: 'particular', registros: [nfA1, nfA2] });
    const nfN1 = nfG1.body?.notas?.[0];
    check('DPS com duas contas do mesmo paciente: série/número, ISS de 3%, sem retenção para pessoa física', nfG1.status === 201 && nfN1?.dps === '1/1'
          && nfN1.valor === 500 && nfN1.iss === 15 && nfN1.iss_retido === false && nfN1.liquido === 500 && nfN1.contas === 2 && nfN1.situacao === 'pendente', nfG1.body);
    const nfG2 = await nfP({ tipo: 'particular', de: nfDia, ate: nfDia });
    check('no período, só as contas ainda sem nota; de novo → 422', nfG2.status === 201 && nfG2.body.notas.map((n: any) => n.dps).join() === '1/2,1/3'
          && (await nfP({ tipo: 'particular', de: nfDia, ate: nfDia })).body?.erro?.codigo === 'SEM_CONTAS'
          && (await nfP({ tipo: 'particular', registros: [nfA1] })).body?.erro?.codigo === 'CONTA_INDISPONIVEL', nfG2.body);
    const nfIdC = nfG2.body?.notas?.find((n: any) => n.tomador.nome === 'Responsável NFSE Gama')?.id;
    const nfVc = (await call('faturamento', 'GET', `/api/v1/nfse/${nfIdC}`)).body;
    const [nfProc] = await q1(`SELECT name FROM procedures WHERE id = $1`, [ONCP]);
    check('dados para o Emissor Nacional: CPF completo do responsável, paciente na discriminação, sem o procedimento', nfVc?.emissor?.tomador?.documento === nfCr
          && nfVc.emissor.tomador.tipo === 'CPF' && nfVc.emissor.prestador.cnpj === '11222333000181' && nfVc.emissor.servico.codigo_tributacao_nacional === '040101'
          && nfVc.emissor.servico.municipio_prestacao_ibge === '3550308' && /Paciente NFSE E2E Gama/.test(nfVc.emissor.servico.discriminacao)
          && /responsável pelo pagamento: Responsável NFSE Gama/.test(nfVc.emissor.servico.discriminacao)
          && !nfVc.emissor.servico.discriminacao.includes(nfProc.name) && nfVc.itens.length === 1, nfVc);
    const nfChave = (cnpj: string, num: string) => `3550308` + '1' + '2' + cnpj + num.padStart(13, '0') + crHoje.slice(2, 4) + crHoje.slice(5, 7) + '123456789' + '7';
    const nfEm = (id: string, b: any, key: keyof typeof KEYS = 'faturamento') => call(key, 'POST', `/api/v1/nfse/${id}/issued`, b);
    check('emissão: data futura → 422; antes da competência → 422; chave curta → 400',
          (await nfEm(nfN1.id, { numero: '123', chave: nfChave('11222333000181', '123'), emitida_em: addD(crHoje, 1) })).body?.erro?.codigo === 'DATA_FUTURA'
          && (await nfEm(nfN1.id, { numero: '123', chave: nfChave('11222333000181', '123'), emitida_em: addD(nfDia, -1) })).body?.erro?.codigo === 'EMISSAO_ANTES_DA_COMPETENCIA'
          && (await nfEm(nfN1.id, { numero: '123', chave: '123', emitida_em: crHoje })).status === 400);
    const nfE1 = await nfEm(nfN1.id, { numero: '123', chave: nfChave('11222333000181', '123'), emitida_em: crHoje });
    check('NFS-e registrada: número, chave e data; chave confere com o CNPJ e o número', nfE1.status === 200 && nfE1.body.situacao === 'emitida'
          && nfE1.body.nfse.numero === '123' && nfE1.body.nfse.emitida_em === crHoje && nfE1.body.avisos.length === 0, nfE1.body);
    const nfIdB = nfG2.body?.notas?.find((n: any) => n.tomador.nome === 'Paciente NFSE E2E Beta')?.id;
    check('mesma chave em outra DPS → 409; emitir de novo → 409', (await nfEm(nfIdB, { numero: '123', chave: nfChave('11222333000181', '123'), emitida_em: crHoje })).body?.erro?.codigo === 'CHAVE_JA_USADA'
          && (await nfEm(nfN1.id, { numero: '124', chave: nfChave('11222333000181', '124'), emitida_em: crHoje })).body?.erro?.codigo === 'NFSE_NAO_PENDENTE');
    const nfE2 = await nfEm(nfIdB, { numero: '125', chave: nfChave('99888777000166', '125'), emitida_em: crHoje });
    check('chave de outro CNPJ: registra com aviso', nfE2.status === 200 && nfE2.body.avisos.length === 1 && /CNPJ/.test(nfE2.body.avisos[0]), nfE2.body);
    const nfCn = (id: string, key: keyof typeof KEYS) => call(key, 'POST', `/api/v1/nfse/${id}/cancel`, { motivo: 'Valor lançado errado na nota' });
    check('nota emitida: faturamento não cancela → 403', (await nfCn(nfN1.id, 'faturamento')).body?.erro?.codigo === 'SO_ADMIN_CANCELA_EMITIDA');
    const nfX = await nfCn(nfN1.id, 'admin');
    check('admin cancela a emitida: aviso do Emissor Nacional e as contas voltam a ficar sem nota', nfX.body?.situacao === 'cancelada' && nfX.body.cancelamento.era_emitida === true
          && nfX.body.avisos.length === 1 && nfX.body.nfse.numero === '123' && (await nfP({ tipo: 'particular', registros: [nfA1, nfA2], simular: true })).status === 200
          && (await nfCn(nfN1.id, 'admin')).body?.erro?.codigo === 'NFSE_JA_CANCELADA', nfX.body);
    check('DPS pendente: faturamento descarta', (await nfCn(nfIdC, 'faturamento')).body?.situacao === 'cancelada');
    // convênio: operadora tomadora, guias na discriminação e retenções
    const [nfOp] = await q1(`INSERT INTO insurers (tenant_id, name, kind) VALUES ($1, 'Operadora NFSE E2E', 'convenio') RETURNING id`, [T1]);
    const nfK = async (valor: number, guia: string) => {
      const id = await cbConta(nfA, valor, 747, 'faturado');
      await q1(`UPDATE financial_records SET insurer_id = $2, guide_number = $3, billed_at = ($4::date + time '12:00') AT TIME ZONE 'America/Sao_Paulo' WHERE id = $1`, [id, nfOp.id, guia, nfDia]);
      return id;
    };
    await nfK(500, 'G-NF-001'); await nfK(1000, 'G-NF-002');
    const nfKb = { tipo: 'convenio', de: nfDia, ate: nfDia, convenio_id: nfOp.id };
    check('operadora sem CNPJ: pendência na simulação e 422 ao gerar', (await nfP({ ...nfKb, simular: true })).body?.pendencias?.[0]?.codigo === 'CONVENIO_SEM_CNPJ'
          && (await nfP(nfKb)).body?.erro?.codigo === 'CONVENIO_SEM_CNPJ');
    check('CNPJ da operadora: inválido → 400; válido salvo', (await call('faturamento', 'PATCH', `/api/v1/insurers/${nfOp.id}`, { cnpj: '11444777000100' })).status === 400
          && (await call('faturamento', 'PATCH', `/api/v1/insurers/${nfOp.id}`, { cnpj: '11.444.777/0001-61' })).body?.cnpj === '11444777000161');
    const nfGk = await nfP(nfKb);
    const nfNk = nfGk.body?.notas?.[0];
    const nfVk = (await call('faturamento', 'GET', `/api/v1/nfse/${nfNk?.id}`)).body;
    check('DPS de convênio: uma por operadora, ISS retido, IRRF 1,5% e CSRF 4,65%, líquido e guias', nfGk.status === 201 && nfGk.body.notas.length === 1
          && nfNk.tomador.tipo === 'pj' && nfNk.valor === 1500 && nfNk.iss === 45 && nfNk.iss_retido === true && nfNk.irrf === 22.5 && nfNk.csrf === 69.75
          && nfNk.liquido === 1362.75 && nfVk.emissor.tomador.documento === '11444777000161' && /G-NF-001, G-NF-002/.test(nfVk.emissor.servico.discriminacao), nfGk.body);
    // estorno do recebimento: DPS pendente é descartada; nota emitida bloqueia
    const nfCx = (await call('admin', 'POST', '/api/v1/cash/registers', { nome: 'Guichê NFS-e' })).body?.caixas?.find((c: any) => c.nome === 'Guichê NFS-e');
    const nfTurno = await call('admin', 'POST', '/api/v1/cash/sessions', { caixa_id: nfCx?.id, troco: 0 });
    const nfE = await cbConta(nfA, 77.77, 0);
    const nfRec = async () => {
      const r = await call('admin', 'POST', `/api/v1/cash/sessions/${nfTurno.body?.id}/receive`, { registro_id: nfE, forma: 'pix' });
      return (r.body?.turno?.movimentos ?? []).filter((m: any) => m.tipo === 'recebimento' && m.valor === 77.77 && !m.estornado).at(-1)?.id as string;
    };
    const nfM1 = await nfRec();
    const nfGe = await nfP({ tipo: 'particular', registros: [nfE] });
    const nfEs = await call('admin', 'POST', `/api/v1/cash/movements/${nfM1}/reverse`, { motivo: 'PIX devolvido ao paciente' });
    const nfVe = (await call('faturamento', 'GET', `/api/v1/nfse/${nfGe.body?.notas?.[0]?.id}`)).body;
    check('estorno com DPS pendente: estorna e descarta a DPS', nfTurno.status === 201 && nfEs.status === 200 && nfVe?.situacao === 'cancelada'
          && /estornado/.test(nfVe.cancelamento?.motivo ?? ''), { t: nfTurno.body, es: nfEs.body, ve: nfVe?.cancelamento });
    const nfM2 = await nfRec();
    const nfGe2 = await nfP({ tipo: 'particular', registros: [nfE] });
    await nfEm(nfGe2.body?.notas?.[0]?.id, { numero: '130', chave: nfChave('11222333000181', '130'), emitida_em: crHoje });
    check('estorno com NFS-e emitida → 409', (await call('admin', 'POST', `/api/v1/cash/movements/${nfM2}/reverse`, { motivo: 'PIX devolvido ao paciente' })).body?.erro?.codigo === 'NFSE_EMITIDA');
    const nfL = (await call('faturamento', 'GET', `/api/v1/nfse?mes=${crHoje.slice(0, 7)}`)).body;
    check('painel do mês: emitidas, valor, ISS e canceladas', nfL?.resumo?.emitidas === 2 && nfL.resumo.valor === 227.77 && nfL.resumo.canceladas === 3
          && nfL.resumo.iss_a_recolher === 6.83 && nfL.resumo.pendentes === 1 && nfL.notas.some((n: any) => n.situacao === 'pendente'), nfL?.resumo);
    const nfBk = await fetch(`${BASE}/api/v1/nfse/book?mes=${crHoje.slice(0, 7)}`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
    const nfTx = await nfBk.text();
    check('livro do mês em CSV: emitidas e canceladas no mês, CPF mascarado', nfBk.status === 200 && /nfse-\d{4}-\d{2}\.csv/.test(nfBk.headers.get('content-disposition') ?? '')
          && nfTx.split('\r\n').filter(Boolean).length === 4 && nfTx.includes('\r\n123;') && nfTx.includes('cancelada') && !nfTx.includes(nfCa)
          && nfTx.includes(`***.${nfCa.slice(3, 6)}`), nfTx);
    const nfAud = (await q1(`SELECT action FROM audit_logs WHERE entity = 'service_invoice'`)).map((e: any) => e.action);
    check('auditoria: inclusão, emissão e cancelamento', ['inclusao', 'emissao', 'cancelamento'].every((x) => nfAud.includes(x)), nfAud);
    const nfVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM service_invoices)::int + (SELECT count(*) FROM service_invoice_items)::int AS n`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga as notas', nfVida === 0, nfVida);
    section('98zg. Escala de plantão: setores, turnos e cobertura; escalar com sobreposição, jornada e descanso; troca, permuta, confirmação e fechamento do mês');
    const ePost = (path: string, b: any, key: keyof typeof KEYS = 'admin') => call(key, 'POST', `/api/v1/duty${path}`, b);
    const eProf = async (nome: string, kind: string, ativo = true) =>
      (await q1(`INSERT INTO professionals (tenant_id, name, kind, active) VALUES ($1, $2, $3, $4) RETURNING id`, [T1, nome, kind, ativo]))[0].id as string;
    const [eA, eB, eC, eD, eX] = [await eProf('Dr. Plantonista E2E A', 'medico'), await eProf('Dr. Plantonista E2E B', 'medico'),
      await eProf('Dra. Plantonista E2E C', 'medico'), await eProf('Enf. Plantonista E2E D', 'enfermeiro'), await eProf('Dr. Inativo E2E', 'medico', false)];
    const eF = addD(crHoje, 62).slice(0, 7), eP = addD(crHoje, -75).slice(0, 7);
    const eDia = (m: string, d: number) => `${m}-${String(d).padStart(2, '0')}`;
    check('recepção não cadastra setor → 403; farmácia vê o cadastro', (await ePost('/sectors', { nome: 'UTI E2E' }, 'recepcao')).status === 403
          && (await call('farmacia', 'GET', '/api/v1/duty/setup')).status === 200);
    await ePost('/sectors', { nome: 'UTI E2E' }); const eS1 = await ePost('/sectors', { nome: 'PA E2E' });
    const eUti = eS1.body?.setores?.find((s: any) => s.nome === 'UTI E2E')?.id, ePa = eS1.body?.setores?.find((s: any) => s.nome === 'PA E2E')?.id;
    check('setores criados; nome repetido (maiúsculas) → 409', eS1.status === 201 && !!eUti && !!ePa && (await ePost('/sectors', { nome: 'uti e2e' })).body?.erro?.codigo === 'NOME_JA_EXISTE');
    const eTurnos: Record<string, string> = {};
    for (const [nome, inicio, horas, valor] of [['Diurno E2E', '07:00', 12, 1200], ['Noturno E2E', '19:00', 12, 1500], ['Tarde E2E', '13:00', 6, 600],
                                                 ['Madrugada E2E', '01:00', 6, 700], ['Dia inteiro E2E', '00:00', 24, 2000]] as const)
      eTurnos[nome] = (await ePost('/shift-types', { nome, inicio, horas, valor })).body?.turnos?.find((t: any) => t.nome === nome)?.id;
    check('turnos criados; início inválido → 400', Object.values(eTurnos).every(Boolean) && (await ePost('/shift-types', { nome: 'X E2E', inicio: '25:00', horas: 6 })).status === 400);
    const eCob = (categoria: string, minimo: number) => call('admin', 'PUT', '/api/v1/duty/requirements', { setor_id: eUti, turno_id: eTurnos['Diurno E2E'], categoria, minimo });
    await eCob('medico', 2); const eCb = await eCob('enfermeiro', 1);
    check('cobertura mínima por categoria; categoria fora do padrão → 400', eCb.body?.cobertura?.filter((c: any) => c.setor === 'UTI E2E').length === 2
          && (await eCob('Médico', 1)).status === 400 && eCb.body.categorias.includes('enfermeiro'));
    const eEsc = (prof: string, setor: string, turno: string, dias: string[], extra: any = {}) =>
      ePost('/shifts', { setor_id: setor, turno_id: eTurnos[turno], profissional_id: prof, dias, ...extra });
    const eSim = await eEsc(eA, eUti, 'Diurno E2E', [eDia(eF, 5), eDia(eF, 7)], { simular: true });
    check('simulação: escala dois dias pelo valor do turno, sem gravar', eSim.status === 200 && eSim.body.escalados.length === 2 && eSim.body.valor === 1200
          && (await q1(`SELECT count(*)::int AS n FROM duty_shifts WHERE professional_id = $1`, [eA]))[0].n === 0, eSim.body);
    const eE1 = await eEsc(eA, eUti, 'Diurno E2E', [eDia(eF, 5), eDia(eF, 7)]);
    const eE2 = await eEsc(eA, eUti, 'Noturno E2E', [eDia(eF, 5)]);
    check('escalados; diurno + noturno encostados = 24 h, permitido', eE1.status === 201 && eE1.body.ids.length === 2 && eE2.status === 201 && eE2.body.recusados.length === 0, eE2.body);
    check('dia inteiro por cima do diurno → 409 sobreposto; noturno na véspera faria 48 h contínuas → 409', (await eEsc(eA, ePa, 'Dia inteiro E2E', [eDia(eF, 6)])).body?.erro?.codigo === 'PLANTAO_SOBREPOSTO'
          && (await eEsc(eA, ePa, 'Noturno E2E', [eDia(eF, 4)])).body?.erro?.codigo === 'JORNADA_ACIMA_DE_24H');
    const eE3 = await eEsc(eA, eUti, 'Diurno E2E', [eDia(eF, 7), eDia(eF, 8)]);
    check('lote com dia repetido: escala o resto e devolve o recusado', eE3.status === 201 && eE3.body.escalados.join() === eDia(eF, 8)
          && eE3.body.recusados[0]?.codigo === 'JA_ESCALADO', eE3.body);
    await eEsc(eB, ePa, 'Tarde E2E', [eDia(eF, 10)]);
    const eE4 = await eEsc(eB, ePa, 'Madrugada E2E', [eDia(eF, 11)]);
    check('descanso menor que 11 h: escala com aviso', eE4.status === 201 && eE4.body.avisos.length === 1 && /6 h de descanso/.test(eE4.body.avisos[0]), eE4.body);
    check('profissional inativo → 422', (await eEsc(eX, eUti, 'Diurno E2E', [eDia(eF, 8)])).body?.erro?.codigo === 'PROFISSIONAL_INATIVO');
    await eEsc(eC, eUti, 'Diurno E2E', [eDia(eF, 5)]);
    const eMes = (key: keyof typeof KEYS = 'faturamento') => call(key, 'GET', `/api/v1/duty?mes=${eF}&setor_id=${eUti}`);
    const eM1 = (await eMes()).body;
    const eFuro = (d: number, cat: string) => eM1?.descobertos?.find((f: any) => f.dia === eDia(eF, d) && f.categoria === cat);
    const ePA = eM1?.profissionais?.find((p: any) => p.id === eA);
    check('cobertura: dia 5 com 2 médicos coberto, sem enfermeiro descoberto; dia 7 falta 1 médico', !eFuro(5, 'medico') && eFuro(5, 'enfermeiro')?.faltam === 1
          && eFuro(7, 'medico')?.faltam === 1 && eFuro(9, 'medico')?.faltam === 2, eM1?.descobertos?.slice(0, 8));
    check('horas por profissional: 4 plantões, 48 h, 1 noite', ePA?.plantoes === 4 && ePA.horas === 48 && ePA.noites === 1, ePA);
    const eRc = (await eMes('recepcao')).body;
    check('valor do plantão só para faturamento e admin', eM1.plantoes[0].valor === 1200 && eRc?.plantoes?.length > 0 && eRc.plantoes[0].valor === undefined);
    const eId = (prof: string, d: number, turno: string) => eM1.plantoes.find((p: any) => p.profissional.id === prof && p.dia === eDia(eF, d) && p.turno.nome === turno)?.id;
    const eT = (id: string, para: string) => ePost(`/shifts/${id}/swap`, { para_profissional_id: para, motivo: 'Congresso médico', solicitado_por: 'Dr. Plantonista E2E A' });
    check('troca: para enfermeiro → 422; para quem já está no mesmo plantão → 409', (await eT(eId(eA, 7, 'Diurno E2E'), eD)).body?.erro?.codigo === 'CATEGORIA_DIFERENTE'
          && (await eT(eId(eA, 5, 'Diurno E2E'), eC)).body?.erro?.codigo === 'JA_ESCALADO');
    const eTr = await eT(eId(eA, 7, 'Diurno E2E'), eC);
    check('troca registrada: a Dra. C assume', eTr.status === 200 && eTr.body.profissional.id === eC, eTr.body);
    const eBt = (await call('admin', 'GET', `/api/v1/duty?mes=${eF}&profissional_id=${eB}`)).body?.plantoes?.find((p: any) => p.turno.nome === 'Tarde E2E')?.id;
    const ePm = await ePost(`/shifts/${eId(eA, 8, 'Diurno E2E')}/exchange`, { com_plantao_id: eBt, motivo: 'Acerto entre os dois', solicitado_por: 'Dr. Plantonista E2E B' });
    check('permuta: os dois plantões trocam de profissional', ePm.status === 200 && ePm.body.plantoes[0].profissional.id === eB && ePm.body.plantoes[1].profissional.id === eA, ePm.body);
    check('cancelar sem motivo → 400; com motivo, o dia volta a ficar livre', (await ePost(`/shifts/${eId(eC, 5, 'Diurno E2E')}/cancel`, {})).status === 400
          && (await ePost(`/shifts/${eId(eC, 5, 'Diurno E2E')}/cancel`, { motivo: 'Mudança de escala' })).body?.situacao === 'cancelado'
          && (await eEsc(eC, eUti, 'Diurno E2E', [eDia(eF, 5)], { simular: true })).body?.escalados?.length === 1);
    // mês passado: confirmação e fechamento
    const eEp = await eEsc(eD, eUti, 'Diurno E2E', [eDia(eP, 3), eDia(eP, 4)], { valor: 800 });
    await eEsc(eC, eUti, 'Diurno E2E', [eDia(eP, 3)]); await eEsc(eC, eUti, 'Noturno E2E', [eDia(eP, 4)]);
    check('escala no passado: avisa para confirmar', eEp.status === 201 && eEp.body.avisos.some((a: string) => /passado/.test(a)), eEp.body);
    const eMp = async () => (await call('admin', 'GET', `/api/v1/duty?mes=${eP}&setor_id=${eUti}`)).body;
    const eP1 = await eMp();
    const ePid = (prof: string, d: number, turno: string) => eP1.plantoes.find((p: any) => p.profissional.id === prof && p.dia === eDia(eP, d) && p.turno.nome === turno)?.id;
    const eCf = (ids: string[], situacao: string, motivo?: string) => ePost('/shifts/confirm', { plantoes: ids, situacao, motivo });
    check('a confirmar no painel; futuro → 422; falta sem motivo → 400', eP1.resumo.a_confirmar === 4
          && (await eCf([eId(eA, 5, 'Diurno E2E')], 'realizado')).body?.erro?.codigo === 'PLANTAO_FUTURO'
          && (await eCf([ePid(eC, 4, 'Noturno E2E')], 'falta')).status === 400);
    await eCf([ePid(eC, 3, 'Diurno E2E')], 'realizado'); await eCf([ePid(eC, 4, 'Noturno E2E')], 'falta', 'Atestado médico');
    const eFc = (b: any, key: keyof typeof KEYS = 'faturamento') => ePost('/closings', { competencia: eP, vencimento: addD(crHoje, 10), ...b }, key);
    check('fechamento com plantão sem confirmação → 422', (await eFc({ simular: true })).body?.erro?.codigo === 'PLANTOES_A_CONFIRMAR');
    await eCf([ePid(eD, 3, 'Diurno E2E'), ePid(eD, 4, 'Diurno E2E')], 'realizado');
    const eFs = await eFc({ simular: true });
    check('simulação do fechamento: só realizados com valor (falta fora)', eFs.status === 200 && eFs.body.resumo.profissionais === 2 && eFs.body.resumo.total === 2800
          && eFs.body.profissionais.find((p: any) => p.profissional_id === eD)?.total === 1600 && eFs.body.profissionais.find((p: any) => p.profissional_id === eC)?.plantoes === 1, eFs.body);
    const eFr = await eFc({});
    const eTit = await q1(`SELECT description, amount::float AS v, status FROM payables WHERE document = $1 ORDER BY description`, [`PLT-${eP}`]);
    check('fechado: um título por profissional em contas a pagar', eFr.status === 201 && eFr.body.fechamentos.length === 2 && eTit.length === 2
          && eTit.every((t: any) => t.status === 'aberto') && eTit.some((t: any) => t.v === 1600 && /Plantões .* Enf\. Plantonista E2E D/.test(t.description)), { r: eFr.body, eTit });
    check('fechar de novo → 422; mexer em plantão fechado → 409', (await eFc({})).body?.erro?.codigo === 'SEM_PLANTOES'
          && (await eCf([ePid(eD, 3, 'Diurno E2E')], 'falta', 'Engano no lançamento')).body?.erro?.codigo === 'PLANTAO_FECHADO');
    const eFd = eFr.body.fechamentos.find((f: any) => f.profissional_id === eD);
    check('faturamento não cancela fechamento → 403', (await ePost(`/closings/${eFd?.id}/cancel`, { motivo: 'Valor errado' }, 'faturamento')).status === 403);
    const eFx = await ePost(`/closings/${eFd?.id}/cancel`, { motivo: 'Valor do plantão errado' });
    check('admin cancela: título cancelado e os plantões voltam para o próximo fechamento', eFx.status === 200 && eFx.body.situacao === 'cancelado' && eFx.body.titulo_situacao === 'cancelado'
          && (await eFc({ profissional_id: eD })).status === 201, eFx.body);
    // quem está de plantão agora
    await eEsc(eB, ePa, 'Dia inteiro E2E', [crHoje]);
    const eAg = (await call('recepcao', 'GET', '/api/v1/duty/now')).body;
    check('de plantão agora (recepção vê)', eAg?.setores?.find((s: any) => s.setor === 'PA E2E')?.profissionais?.some((p: any) => p.nome === 'Dr. Plantonista E2E B'), eAg);
    const eAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity IN ('duty_shift', 'duty_closing')`)).map((e: any) => e.action);
    check('auditoria: escala, troca, permuta, cancelamento, confirmação, falta e fechamento',
          ['escala', 'troca', 'permuta', 'cancelamento', 'confirmacao', 'falta', 'fechamento_plantoes', 'fechamento_plantoes_cancelado'].every((x) => eAud.includes(x)), eAud);
    const eVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM duty_shifts)::int + (SELECT count(*) FROM duty_sectors)::int + (SELECT count(*) FROM duty_closings)::int AS n`);
      await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga a escala', eVida === 0, eVida);
    section('98zh. Teleconsulta: link do paciente, termo de consentimento, sala de vídeo e baixa da consulta');
    const [tlProf] = await q1(`INSERT INTO professionals (tenant_id, name, council) VALUES ($1, 'Dra. Tele E2E', 'CRM-SP 11223') RETURNING id`, [T1]);
    const [tlSala] = await q1(`INSERT INTO rooms (tenant_id, name, kind) SELECT tenant_id, 'Consultório Tele E2E', kind FROM rooms WHERE id = $1 RETURNING id`, [hnSala.id]);
    let tlSeq = 0;
    const tlCons = async (pac: string, minutos: number, o: { tipo?: string; prof?: string; status?: string } = {}) => {
      const [a] = await q1(`INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
                            VALUES ($1, $2, $3::appointment_type, $4::appointment_subtype, $5, $6, $7, $8, $10, now() + make_interval(mins => $9), now() + make_interval(mins => $9 + 30), 'recepcao', 'e2e')
                            RETURNING id, protocol`,
                         [T1, `TEL-E2E-${++tlSeq}`, o.tipo ?? 'consulta', o.tipo === 'exame' ? 'exame' : 'retorno', o.status ?? 'agendado', pac, ONCP, o.prof ?? tlProf.id, minutos, tlSala.id]);
      return a as { id: string; protocol: string };
    };
    // presencial realizado com a Dra. Tele há 20 dias (o seguimento a distância pode)
    await q1(`INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
              VALUES ($1, 'TEL-E2E-P', 'consulta', 'primeira_consulta', 'realizado', $2, $3, $4, $5, now() - interval '20 days', now() - interval '20 days' + interval '30 minutes', 'recepcao', 'e2e')`,
             [T1, cbA, ONCP, tlProf.id, tlSala.id]);
    const tlA = await tlCons(cbA, 10);                             // começa daqui a 10 min: sala aberta
    const tlB = await tlCons(cbB, 60 * 24 * 3, { prof: hnProf2.id }); // daqui a 3 dias, sem WhatsApp, sem presencial
    const tlX = await tlCons(cbA, 60 * 24 * 4, { tipo: 'exame' });
    const tlR = await tlCons(cbA, -60 * 24 * 2, { status: 'realizado' });
    const tlCr = (protocolo: string, key: keyof typeof KEYS = 'recepcao', extra: any = {}) => call(key, 'POST', '/api/v1/telehealth', { protocolo, ...extra });
    check('farmácia não cria teleconsulta → 403; protocolo inexistente → 404', (await tlCr(tlA.protocol, 'farmacia')).status === 403
          && (await tlCr('TEL-NAO-EXISTE')).status === 404);
    check('só consulta (exame → 422) e só agendada (realizada → 409)', (await tlCr(tlX.protocol)).body?.erro?.codigo === 'SO_CONSULTA'
          && (await tlCr(tlR.protocol)).body?.erro?.codigo === 'CONSULTA_NAO_AGENDADA');
    const tl1 = await tlCr(tlA.protocol);
    const tlTok = (link: string) => String(link).split('/tele/')[1];
    check('teleconsulta criada: link pessoal enviado, sala Jitsi, sem aviso de presencial', tl1.status === 201 && tl1.body.situacao === 'agendada' && tl1.body.link_enviado === true
          && /\/tele\/[A-Za-z0-9_-]{32}$/.test(tl1.body.link_paciente) && /^https:\/\/meet\.jit\.si\/ls-[a-f0-9]{24}#userInfo\.displayName=/.test(tl1.body.sala.link_medico)
          && tl1.body.avisos.length === 0, tl1.body);
    check('a mesma consulta não vira duas teleconsultas → 409', (await tlCr(tlA.protocol)).body?.erro?.codigo === 'JA_E_TELECONSULTA');
    const tlOut = await q1(`SELECT payload->'teleconsulta'->>'link' AS link, payload->>'mensagem_whatsapp' AS msg, payload->'paciente'->>'telefone' AS tel
                             FROM webhook_outbox WHERE event_type = 'appointment.telehealth' ORDER BY created_at`);
    check('evento appointment.telehealth para o LigaZap, com o link e a mensagem', tlOut.length === 1 && tlOut[0].link === tl1.body.link_paciente
          && tlOut[0].msg.includes(tl1.body.link_paciente) && tlOut[0].msg.includes(tlA.protocol) && tlOut[0].tel === '+5511988887701', tlOut);
    const tl2 = await tlCr(tlB.protocol, 'recepcao');
    check('sem WhatsApp e sem presencial recente → cria com avisos, sem evento', tl2.status === 201 && tl2.body.link_enviado === false
          && tl2.body.avisos.some((x: string) => x.includes('presencial')) && tl2.body.avisos.some((x: string) => x.includes('sem WhatsApp'))
          && (await q1(`SELECT count(*)::int AS n FROM webhook_outbox WHERE event_type = 'appointment.telehealth'`))[0].n === 1, tl2.body);
    // página pública do paciente
    const tlPg = (tok: string, body?: string) => fetch(`${BASE}/tele/${tok}`, body === undefined ? {} :
      { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'E2E-Browser/1.0' }, body });
    const tlG = await tlPg(tlTok(tl1.body.link_paciente)); const tlGh = await tlG.text();
    check('link do paciente abre sem login: termo, nome e sem script', tlG.status === 200 && tlGh.includes('Resolução CFM') && tlGh.includes('Paciente')
          && !tlGh.includes('<script') && !tlGh.includes('meet.jit.si') && (tlG.headers.get('cache-control') ?? '').includes('no-store'), tlGh.slice(0, 400));
    check('link inválido → 404', (await tlPg('x'.repeat(32))).status === 404 && (await tlPg('curto')).status === 404);
    check('aceite sem marcar o termo → 422', (await tlPg(tlTok(tl1.body.link_paciente), 'nome=Paciente+Alfa')).status === 422);
    // reenvio invalida o link anterior
    const tlRe = await call('recepcao', 'POST', `/api/v1/telehealth/${tl1.body.id}/link`);
    check('reenvio gera link novo e o antigo para de valer', tlRe.status === 200 && tlRe.body.link_paciente !== tl1.body.link_paciente
          && (await tlPg(tlTok(tl1.body.link_paciente))).status === 404 && (await tlPg(tlTok(tlRe.body.link_paciente))).status === 200, tlRe.body);
    const tlTk = tlTok(tlRe.body.link_paciente);
    // médico entra antes do aceite: avisa; encerrar como realizada sem aceite → 422
    const tlI = await call('faturamento', 'POST', `/api/v1/telehealth/${tl1.body.id}/start`);
    check('médico entra na sala aberta: teleconsulta em andamento, consulta em atendimento, aviso de termo pendente',
          tlI.status === 200 && tlI.body.situacao === 'em_andamento' && tlI.body.consulta.situacao === 'em_atendimento' && tlI.body.avisos.length === 1, tlI.body);
    check('sem aceite não dá para registrar como realizada → 422', (await call('faturamento', 'POST', `/api/v1/telehealth/${tl1.body.id}/end`, { realizada: true })).body?.erro?.codigo === 'SEM_CONSENTIMENTO');
    const tlP = await tlPg(tlTk, 'nome=Paciente+Cobran%C3%A7a+Alfa&aceito=sim'); const tlPh = await tlP.text();
    check('paciente aceita o termo e recebe o botão da sala', tlP.status === 200 && tlPh.includes('meet.jit.si/ls-') && tlPh.includes('Entrar na sala'), tlPh.slice(0, 400));
    await tlPg(tlTk, 'nome=Outro+Nome&aceito=sim'); // segundo aceite não sobrescreve
    const [tlC] = await q1(`SELECT consent_name, consent_version, consent_sha256, consent_ua, patient_joined_at FROM telehealth_sessions WHERE id = $1`, [tl1.body.id]);
    check('aceite gravado uma vez: nome, versão, hash do termo, navegador e entrada do paciente', tlC.consent_name === 'Paciente Cobrança Alfa' && tlC.consent_version === 1
          && /^[a-f0-9]{64}$/.test(tlC.consent_sha256) && tlC.consent_ua === 'E2E-Browser/1.0' && tlC.patient_joined_at !== null, tlC);
    const tlE = await call('faturamento', 'POST', `/api/v1/telehealth/${tl1.body.id}/end`, { realizada: true, observacao: 'Boa conexão' });
    const [tlAs] = await q1(`SELECT status FROM appointments WHERE id = $1`, [tlA.id]);
    check('encerrada como realizada: a consulta vira realizado', tlE.status === 200 && tlE.body.situacao === 'encerrada' && tlE.body.encerramento.realizada === true
          && tlAs.status === 'realizado', { b: tlE.body, tlAs });
    check('encerrada: link do paciente vira página de encerrada e não reabre', (await tlPg(tlTk)).status === 410
          && (await call('faturamento', 'POST', `/api/v1/telehealth/${tl1.body.id}/start`)).body?.erro?.codigo === 'TELECONSULTA_ENCERRADA');
    // fora do horário, cancelamento e consulta cancelada
    check('sala fechada antes do horário → 422', (await call('faturamento', 'POST', `/api/v1/telehealth/${tl2.body.id}/start`)).body?.erro?.codigo === 'FORA_DO_HORARIO');
    check('encerrar sem o médico ter entrado → 409', (await call('faturamento', 'POST', `/api/v1/telehealth/${tl2.body.id}/end`, { realizada: false })).body?.erro?.codigo === 'TELECONSULTA_NAO_INICIADA');
    const tlK = await call('recepcao', 'POST', `/api/v1/telehealth/${tl2.body.id}/cancel`, { motivo: 'Paciente prefere presencial' });
    check('cancelar a teleconsulta: consulta segue presencial; depois dá para recriar', tlK.status === 200 && tlK.body.situacao === 'cancelada'
          && (await q1(`SELECT status FROM appointments WHERE id = $1`, [tlB.id]))[0].status === 'agendado' && (await tlCr(tlB.protocol)).status === 201, tlK.body);
    const tlCa = await call('recepcao', 'PATCH', `/api/v1/appointments/${tlB.id}/cancel`, { motivo: 'Paciente desistiu' });
    const tlL = (await call('recepcao', 'GET', `/api/v1/telehealth?dia=${addD(crHoje, 3)}`)).body;
    check('cancelar a consulta cancela a teleconsulta junto', tlCa.status === 200 && tlL?.teleconsultas?.length === 2
          && tlL.teleconsultas.every((t: any) => t.situacao === 'cancelada') && tlL.resumo.total === 0
          && tlL.teleconsultas.some((t: any) => t.cancelamento?.includes('Paciente desistiu')), tlL);
    const tlH = (await call('recepcao', 'GET', `/api/v1/telehealth?dia=${crHoje}`)).body;
    check('lista do dia: resumo com aceite e realizadas', tlH?.resumo?.total >= 1 && tlH.resumo.com_aceite >= 1 && tlH.resumo.realizadas >= 1
          && tlH.teleconsultas.some((t: any) => t.consentimento?.versao === 1), tlH?.resumo);
    // configuração: só admin; termo novo sobe a versão
    check('configuração: recepção não altera → 403; URL sem https → 400', (await call('recepcao', 'PUT', '/api/v1/telehealth/config', { url_base: 'https://meet.hospital.org' })).status === 403
          && (await call('admin', 'PUT', '/api/v1/telehealth/config', { url_base: 'http://meet.hospital.org' })).status === 400);
    const tlCf = await call('admin', 'PUT', '/api/v1/telehealth/config', { url_base: 'https://meet.hospital.org/', termo: 'Termo do hospital E2E para teleconsulta, com sigilo, gravação proibida e direito de recusar a qualquer momento.' });
    check('admin troca o servidor e o termo: versão 2, URL sem barra final', tlCf.status === 200 && tlCf.body.versao === 2 && tlCf.body.url_base === 'https://meet.hospital.org', tlCf.body);
    const tlD = await tlCons(cbC, 60 * 24 * 5);
    const tl3 = await tlCr(tlD.protocol, 'recepcao', { enviar_link: false });
    check('nova sala usa o servidor configurado; sem envio quando pedido', tl3.status === 201 && tl3.body.sala.link_medico.startsWith('https://meet.hospital.org/ls-')
          && tl3.body.link_enviado === false, tl3.body);
    const tlAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity IN ('telehealth_session', 'telehealth_config')`)).map((e: any) => e.action);
    check('auditoria: inclusão, novo link, início, consentimento, encerramento, cancelamento e configuração',
          ['inclusao', 'novo_link', 'inicio', 'consentimento', 'encerramento', 'cancelamento', 'atualizacao'].every((x) => tlAud.includes(x)), tlAud);
    const tlVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM telehealth_sessions)::int + (SELECT count(*) FROM tenant_telehealth)::int AS n`);
      await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga as teleconsultas', tlVida === 0, tlVida);
    section('98zi. Portal do paciente: link pessoal, data de nascimento, agendamentos, laudos, financeiro e privacidade');
    const [ptProf] = await q1(`INSERT INTO professionals (tenant_id, name) VALUES ($1, 'Dr. Portal E2E') RETURNING id`, [T1]);
    const [ptSala] = await q1(`INSERT INTO rooms (tenant_id, name, kind) SELECT tenant_id, 'Sala Portal E2E', kind FROM rooms WHERE id = $1 RETURNING id`, [hnSala.id]);
    const ptPac = async (nome: string, fone: string | null, pront: string, nasc: string | null) =>
      (await q1(`INSERT INTO patients (tenant_id, name, phone_whatsapp, medical_record, birth_date) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [T1, nome, fone, pront, nasc]))[0].id as string;
    const ptA = await ptPac('Paciente Portal E2E Alfa', '+5511988887791', 'POR-E2E-A', '1980-05-17');
    await ptPac('Paciente Portal E2E Beta', null, 'POR-E2E-B', null);
    let ptSeq = 0;
    const ptAg = async (pac: string, minutos: number, status = 'agendado', tipo = 'consulta') => (await q1(
      `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
       VALUES ($1, $2, $3::appointment_type, $4::appointment_subtype, $5, $6, $7, $8, $9, now() + make_interval(mins => $10), now() + make_interval(mins => $10 + 30), 'recepcao', 'e2e')
       RETURNING id, protocol`, [T1, `POR-E2E-${++ptSeq}`, tipo, tipo === 'exame' ? 'exame' : 'retorno', status, pac, ONCP, ptProf.id, ptSala.id, minutos]))[0] as { id: string; protocol: string };
    const ptPerto = await ptAg(ptA, 180);              // daqui a 3 h: fora do prazo de cancelamento (12 h)
    const ptLonge = await ptAg(ptA, 60 * 24 * 6);
    const ptLonge2 = await ptAg(ptA, 60 * 24 * 8);
    const ptOutro = await ptAg(cbA, 60 * 24 * 9);      // de outro paciente
    const ptEx = await ptAg(ptA, -60 * 24 * 15, 'realizado', 'exame');
    await q1(`INSERT INTO exam_reports (tenant_id, appointment_id, status, released_at, released_by, created_by) VALUES ($1, $2, 'liberado', now(), 'e2e', 'e2e')`, [T1, ptEx.id]);
    await q1(`INSERT INTO financial_records (tenant_id, appointment_id, patient_id, status, amount_expected) VALUES ($1, $2, $3, 'particular_pendente', 123.45)`, [T1, ptEx.id, ptA]);
    const ptLk = (b: any, key: keyof typeof KEYS = 'recepcao') => call(key, 'POST', '/api/v1/portal/links', b);
    check('farmácia não gera link → 403; sem prontuário → 400; sem data de nascimento → 422', (await ptLk({ prontuario: 'POR-E2E-A' }, 'farmacia')).status === 403
          && (await ptLk({})).status === 400 && (await ptLk({ prontuario: 'POR-E2E-B' })).body?.erro?.codigo === 'SEM_DATA_NASCIMENTO');
    const pt1 = await ptLk({ prontuario: 'POR-E2E-A' });
    const ptTok = (l: string) => String(l).split('/portal/l/')[1];
    check('link gerado e enviado pelo WhatsApp (evento patient.portal)', pt1.status === 201 && pt1.body.situacao === 'ativo' && pt1.body.link_enviado === true
          && /\/portal\/l\/[A-Za-z0-9_-]{32}$/.test(pt1.body.link)
          && (await q1(`SELECT count(*)::int AS n FROM webhook_outbox WHERE event_type = 'patient.portal' AND payload->'portal'->>'link' = $1 AND payload->>'mensagem_whatsapp' LIKE '%data de nascimento%'`, [pt1.body.link]))[0].n === 1, pt1.body);
    check('agente: telefone desconhecido → 404; sem telefone → 422', (await ptLk({ telefone: '+5511900000000' }, 'bot')).status === 404
          && (await ptLk({ prontuario: 'POR-E2E-A' }, 'bot')).body?.erro?.codigo === 'TELEFONE_OBRIGATORIO');
    const pt2 = await ptLk({ telefone: '+5511988887791' }, 'bot');
    const ptPg = (tok: string, body?: string, cookie?: string) => fetch(`${BASE}/portal/l/${tok}`, { redirect: 'manual',
      ...(body === undefined ? {} : { method: 'POST', body }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'E2E-Portal/1.0', ...(cookie ? { cookie } : {}) } });
    check('agente gera pelo telefone e o link anterior deixa de valer (410)', pt2.status === 201 && (await ptPg(ptTok(pt1.body.link))).status === 410
          && (await call('recepcao', 'GET', '/api/v1/portal/links?prontuario=POR-E2E-A')).body?.links?.map((l: any) => l.situacao).join() === 'ativo,revogado', pt2.body);
    const ptT = ptTok(pt2.body.link);
    const ptG = await ptPg(ptT); const ptGh = await ptG.text();
    check('link abre sem login: pede a data de nascimento, sem script', ptG.status === 200 && ptGh.includes('data de nascimento') && ptGh.includes('Olá, Paciente')
          && !ptGh.includes('<script') && !ptGh.includes('POR-E2E-1'), ptGh.slice(0, 300));
    check('link inválido → 404', (await ptPg('y'.repeat(32))).status === 404 && (await ptPg('curto')).status === 404);
    const ptE = await ptPg(ptT, 'nascimento=1980-05-18');
    check('data errada → 422 e conta a tentativa', ptE.status === 422 && (await ptE.text()).includes('Restam 4'));
    const ptOk = await ptPg(ptT, 'nascimento=1980-05-17');
    const ptCk = ptOk.headers.get('set-cookie') ?? '';
    const ptSess = ptCk.match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? '';
    check('data certa → sessão por cookie HttpOnly só no /portal', ptOk.status === 303 && ptOk.headers.get('location') === '/portal/' && !!ptSess
          && /HttpOnly/.test(ptCk) && /Path=\/portal/.test(ptCk) && /SameSite=Lax/.test(ptCk), ptCk);
    const ptCsrf = createHash('sha256').update(`${ptSess}:csrf`).digest('hex').slice(0, 32);
    const ptHome = (cookie = `lsportal=${ptSess}`) => fetch(`${BASE}/portal/`, { headers: { cookie } });
    const ptAct = (acao: string, campos: Record<string, string>, csrf = ptCsrf) => fetch(`${BASE}/portal/${acao}`, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `lsportal=${ptSess}` }, body: new URLSearchParams({ csrf, ...campos }).toString() });
    const ptH = await ptHome(); const ptHh = await ptH.text();
    check('portal: agendamentos, laudo pronto, financeiro e privacidade; sem cookie → 401', ptH.status === 200 && ptHh.includes(ptLonge.protocol) && ptHh.includes(ptPerto.protocol)
          && !ptHh.includes(ptOutro.protocol) && ptHh.includes('laudo pronto') && ptHh.includes('R$') && ptHh.includes('123,45') && ptHh.includes('Pesquisa de satisfação')
          && ptHh.includes('Confirmar presença') && !ptHh.includes('<script') && (await ptHome('lsportal=' + 'z'.repeat(32))).status === 401 && (await fetch(`${BASE}/portal/`)).status === 401,
          ptHh.slice(0, 500));
    check('ação sem o token anti-CSRF → 403', (await ptAct(`confirmar/${ptLonge.id}`, {}, 'x')).status === 403
          && (await q1(`SELECT status FROM appointments WHERE id = $1`, [ptLonge.id]))[0].status === 'agendado');
    const ptCf = await ptAct(`confirmar/${ptLonge.id}`, {});
    const [ptCfa] = await q1(`SELECT reason, actor_type, actor_name FROM audit_logs WHERE entity = 'appointment' AND entity_id = $1 AND action = 'confirmacao'`, [ptLonge.id]);
    check('paciente confirma presença: consulta confirmada, auditoria do portal', ptCf.status === 303 && ptCf.headers.get('location') === '/portal/?m=confirmado'
          && (await q1(`SELECT status FROM appointments WHERE id = $1`, [ptLonge.id]))[0].status === 'confirmado'
          && ptCfa?.reason?.includes('portal') && ptCfa.actor_type === 'paciente', ptCfa);
    check('agendamento de outro paciente → recusado, sem alteração', (await ptAct(`confirmar/${ptOutro.id}`, {})).headers.get('location') === '/portal/?m=erro'
          && (await q1(`SELECT status FROM appointments WHERE id = $1`, [ptOutro.id]))[0].status === 'agendado');
    check('cancelar a menos de 12 h → recusado (mesma regra do WhatsApp)', (await ptAct(`cancelar/${ptPerto.id}`, { motivo: 'Imprevisto' })).headers.get('location') === '/portal/?m=CANCELAMENTO_FORA_DO_PRAZO'
          && (await q1(`SELECT status FROM appointments WHERE id = $1`, [ptPerto.id]))[0].status === 'agendado');
    check('cancelar sem motivo → validação', (await ptAct(`cancelar/${ptLonge2.id}`, { motivo: '' })).headers.get('location') === '/portal/?m=VALIDACAO');
    const ptCn = await ptAct(`cancelar/${ptLonge2.id}`, { motivo: 'Viagem marcada' });
    const [ptCna] = await q1(`SELECT status, cancel_reason FROM appointments WHERE id = $1`, [ptLonge2.id]);
    check('paciente cancela com antecedência: agenda liberada e evento appointment.cancelled', ptCn.headers.get('location') === '/portal/?m=cancelado' && ptCna.status === 'cancelado'
          && ptCna.cancel_reason.includes('portal') && (await q1(`SELECT count(*)::int AS n FROM webhook_outbox WHERE event_type = 'appointment.cancelled' AND payload->>'id' = $1`, [ptLonge2.id]))[0].n === 1, ptCna);
    await ptAct('consentimento', { finalidade: 'pesquisa_satisfacao', concedido: 'nao' });
    const [ptCs] = await q1(`SELECT granted, channel FROM patient_consents WHERE patient_id = $1 ORDER BY recorded_at DESC LIMIT 1`, [ptA]);
    check('paciente registra a preferência de privacidade (canal site)', ptCs?.granted === false && ptCs.channel === 'site', ptCs);
    const ptPd = await ptAct('pedido', { tipo: 'acesso', detalhes: 'Quero a cópia dos meus dados' });
    const [ptPr] = await q1(`SELECT channel, identity_checked, requester_role, identity_note FROM privacy_requests WHERE patient_id = $1`, [ptA]);
    check('pedido LGPD pelo portal: titular, canal site, identidade a conferir pelo encarregado', ptPd.headers.get('location') === '/portal/?m=pedido' && ptPr?.channel === 'site'
          && ptPr.identity_checked === false && ptPr.requester_role === 'titular' && ptPr.identity_note.includes('data de nascimento')
          && (await (await ptHome()).text()).includes('LGPD-'), ptPr);
    const ptSai = await ptAct('sair', {});
    check('sair encerra a sessão', ptSai.status === 200 && /Max-Age=0/.test(ptSai.headers.get('set-cookie') ?? '') && (await ptHome()).status === 401);
    // bloqueio por tentativas
    for (let i = 0; i < 4; i++) await ptPg(ptT, 'nascimento=2001-01-01');
    const [ptBl] = await q1(`SELECT failed_attempts, blocked_at FROM portal_links WHERE patient_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`, [ptA]);
    check('5 datas erradas bloqueiam o link (o acerto zera a contagem)', ptBl?.failed_attempts === 4 && ptBl.blocked_at === null
          && (await ptPg(ptT, 'nascimento=2001-01-01')).status === 410 && (await ptPg(ptT, 'nascimento=1980-05-17')).status === 410, ptBl);
    // revogação pela recepção derruba a sessão
    const pt3 = await ptLk({ prontuario: 'POR-E2E-A', enviar_link: false });
    const pt3ok = await ptPg(ptTok(pt3.body.link), 'nascimento=1980-05-17');
    const pt3s = (pt3ok.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? '';
    check('novo link depois do bloqueio (sem envio) abre a sessão', pt3.status === 201 && pt3.body.link_enviado === false && (await ptHome(`lsportal=${pt3s}`)).status === 200);
    check('revogar: farmácia → 403; sem motivo → 400', (await call('farmacia', 'POST', `/api/v1/portal/links/${pt3.body.id}/revoke`, { motivo: 'Teste e2e' })).status === 403
          && (await call('recepcao', 'POST', `/api/v1/portal/links/${pt3.body.id}/revoke`, {})).status === 400);
    const ptRv = await call('recepcao', 'POST', `/api/v1/portal/links/${pt3.body.id}/revoke`, { motivo: 'Paciente perdeu o celular' });
    check('recepção revoga: link e sessão caem; revogar de novo → 409', ptRv.status === 200 && ptRv.body.situacao === 'revogado' && (await ptHome(`lsportal=${pt3s}`)).status === 401
          && (await ptPg(ptTok(pt3.body.link))).status === 410 && (await call('recepcao', 'POST', `/api/v1/portal/links/${pt3.body.id}/revoke`, { motivo: 'De novo' })).status === 409, ptRv.body);
    const ptAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'portal_link'`)).map((e: any) => e.action);
    check('auditoria: geração, acesso, bloqueio e revogação', ['inclusao', 'acesso', 'bloqueio', 'revogacao'].every((x) => ptAud.includes(x)), ptAud);
    const ptVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM portal_links)::int + (SELECT count(*) FROM portal_sessions)::int AS n`);
      await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga os links do portal', ptVida === 0, ptVida);
    section('98zj. Assinatura eletrônica: modelos, link com data de nascimento, assinatura, recusa, portal e comprovante');
    const asPad = (await call('recepcao', 'GET', '/api/v1/signature/templates')).body;
    const asMod = (b: any, key: keyof typeof KEYS = 'admin') => call(key, 'POST', '/api/v1/signature/templates', b);
    check('modelos: recepção não cria → 403; campo desconhecido → 422', (await asMod({ titulo: 'X E2E', categoria: 'outro', texto: 'x'.repeat(60) }, 'recepcao')).status === 403
          && (await asMod({ titulo: 'Campo ruim E2E', categoria: 'outro', texto: 'Eu, {{paciente.apelido}}, declaro que li tudo isto com muita atenção.' })).body?.erro?.codigo === 'CAMPO_DESCONHECIDO');
    const asTcle = await asMod({ titulo: 'TCLE E2E', categoria: 'consentimento_procedimento', texto: asPad.padroes.consentimento_procedimento.texto });
    const asAut = await asMod({ titulo: 'Autorização de imagem E2E', categoria: 'autorizacao',
      texto: 'Eu, {{paciente.nome}}, prontuário {{paciente.prontuario}}, autorizo o uso de imagens do meu tratamento para fins de ensino, sem identificação. {{data}}' });
    check('modelo criado (pede agendamento quando usa os campos); título repetido → 409', asTcle.status === 201 && asTcle.body.pede_agendamento === true
          && asAut.body.pede_agendamento === false && (await asMod({ titulo: 'tcle e2e', categoria: 'outro', texto: 'y'.repeat(60) })).status === 409, asTcle.body);
    const asSol = (b: any, key: keyof typeof KEYS = 'recepcao') => call(key, 'POST', '/api/v1/signatures', b);
    check('solicitar: farmácia → 403; sem protocolo num modelo que pede → 422; agendamento de outro paciente → 422; sem data de nascimento → 422',
          (await asSol({ prontuario: 'POR-E2E-A', modelo_id: asAut.body.id }, 'farmacia')).status === 403
          && (await asSol({ prontuario: 'POR-E2E-A', modelo_id: asTcle.body.id })).body?.erro?.codigo === 'AGENDAMENTO_OBRIGATORIO'
          && (await asSol({ prontuario: 'POR-E2E-A', modelo_id: asTcle.body.id, protocolo: ptOutro.protocol })).body?.erro?.codigo === 'AGENDAMENTO_DE_OUTRO_PACIENTE'
          && (await asSol({ prontuario: 'POR-E2E-B', modelo_id: asAut.body.id })).body?.erro?.codigo === 'SEM_DATA_NASCIMENTO');
    const as1 = await asSol({ prontuario: 'POR-E2E-A', modelo_id: asTcle.body.id, protocolo: ptLonge.protocol });
    check('documento preenchido e congelado (SHA-256 do texto), link enviado (evento)', as1.status === 201 && /^ASS-\d{4}-000001$/.test(as1.body.codigo)
          && as1.body.texto.includes('Paciente Portal E2E Alfa') && as1.body.texto.includes(ptLonge.protocol) && !as1.body.texto.includes('{{')
          && as1.body.hash_texto === createHash('sha256').update(as1.body.texto).digest('hex') && as1.body.link_enviado === true
          && (await q1(`SELECT count(*)::int AS n FROM webhook_outbox WHERE event_type = 'document.signature_requested' AND payload->'documento'->>'link' = $1`, [as1.body.link]))[0].n === 1, as1.body);
    const asTok = (l: string) => String(l).split('/assinar/')[1];
    const asPg = (tok: string, campos?: Record<string, string>) => fetch(`${BASE}/assinar/${tok}`, { redirect: 'manual',
      ...(campos ? { method: 'POST', body: new URLSearchParams(campos).toString() } : {}),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'E2E-Assina/1.0' } });
    const as1t = asTok(as1.body.link);
    const asG = await asPg(as1t); const asGh = await asG.text();
    check('link abre pedindo a data de nascimento, sem mostrar o texto; link inválido → 404', asG.status === 200 && asGh.includes('data de nascimento')
          && !asGh.includes('Recebi explicações') && !asGh.includes('<script') && (await asPg('w'.repeat(32))).status === 404, asGh.slice(0, 300));
    const asE = await asPg(as1t, { etapa: 'conferir', nascimento: '1980-05-18' });
    check('data errada → 422 com tentativas restantes', asE.status === 422 && (await asE.text()).includes('Restam 4'));
    const asC = await asPg(as1t, { etapa: 'conferir', nascimento: '1980-05-17' }); const asCh = await asC.text();
    const asTk = asCh.match(/name="ticket" value="([^"]+)"/)?.[1] ?? '';
    check('data certa → mostra o texto e o formulário com o ticket da conferência', asC.status === 200 && asCh.includes('Recebi explicações') && !!asTk && asCh.includes(as1.body.hash_texto));
    check('assinar sem ticket válido → 403; sem marcar o aceite → 422', (await asPg(as1t, { etapa: 'assinar', ticket: '1999999999.' + 'a'.repeat(43), nome: 'Paciente Alfa', vinculo: 'titular', aceito: 'sim' })).status === 403
          && (await asPg(as1t, { etapa: 'assinar', ticket: asTk, nome: 'Paciente Alfa', vinculo: 'titular' })).status === 422);
    const asA = await asPg(as1t, { etapa: 'assinar', ticket: asTk, nome: 'Paciente Portal E2E Alfa', vinculo: 'titular', aceito: 'sim' }); const asAh = await asA.text();
    const [asR] = await q1(`SELECT status, signer_name, signer_role, signer_channel, signer_ua, signature_sha256 FROM signature_requests WHERE id = $1`, [as1.body.id]);
    check('assinado: nome, vínculo, canal, navegador e hash da assinatura', asA.status === 200 && asAh.includes('Assinado em') && asR.status === 'assinado'
          && asR.signer_role === 'titular' && asR.signer_channel === 'link' && asR.signer_ua === 'E2E-Assina/1.0' && /^[a-f0-9]{64}$/.test(asR.signature_sha256), asR);
    check('assinado não assina de novo; o link mostra o resumo', (await (await asPg(as1t, { etapa: 'assinar', ticket: asTk, nome: 'Outro Nome', vinculo: 'titular', aceito: 'sim' })).text()).includes('Assinado em')
          && (await q1(`SELECT signer_name FROM signature_requests WHERE id = $1`, [as1.body.id]))[0].signer_name === 'Paciente Portal E2E Alfa' && (await asPg(as1t)).status === 200);
    const asImut = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
      await c.query(`UPDATE signature_requests SET body = body || ' alterado' WHERE id = $1`, [as1.body.id]); return 'alterou';
    } catch (e) { return String((e as Error).message); } finally { await c.query('ROLLBACK'); c.release(); } })();
    check('documento assinado não muda nem pelo banco (gatilho)', asImut.includes('não pode ser alterado'), asImut);
    // recusa pelo link
    const as2 = await asSol({ prontuario: 'POR-E2E-A', modelo_id: asAut.body.id, enviar_link: false });
    const as2t = asTok(as2.body.link);
    const as2tk = (await (await asPg(as2t, { etapa: 'conferir', nascimento: '1980-05-17' })).text()).match(/name="ticket" value="([^"]+)"/)?.[1] ?? '';
    const as2r = await asPg(as2t, { etapa: 'recusar', ticket: as2tk, motivo: 'Prefiro não autorizar' });
    check('paciente recusa com motivo', as2.body.link_enviado === false && as2r.status === 200
          && (await q1(`SELECT status, refuse_reason FROM signature_requests WHERE id = $1`, [as2.body.id]))[0].refuse_reason === 'Prefiro não autorizar',
          { st: as2.status, b: as2.body?.erro, tk: !!as2tk, r: as2r.status, h: (await as2r.text()).slice(0, 300) });
    // assinatura pelo portal do paciente
    const as3 = await asSol({ prontuario: 'POR-E2E-A', modelo_id: asAut.body.id, enviar_link: false });
    const asPl = await ptLk({ prontuario: 'POR-E2E-A', enviar_link: false });
    const asPs = ((await ptPg(ptTok(asPl.body.link), 'nascimento=1980-05-17')).headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? '';
    const asPcsrf = createHash('sha256').update(`${asPs}:csrf`).digest('hex').slice(0, 32);
    const asPh = await (await fetch(`${BASE}/portal/`, { headers: { cookie: `lsportal=${asPs}` } })).text();
    const asPd = await fetch(`${BASE}/portal/documento/${as3.body.id}`, { headers: { cookie: `lsportal=${asPs}` } }); const asPdh = await asPd.text();
    check('portal lista o documento pendente e abre o texto (sessão já conferida)', asPh.includes('Documentos para assinar') && asPh.includes(as3.body.codigo)
          && asPd.status === 200 && asPdh.includes('autorizo o uso de imagens') && asPdh.includes('name="csrf"'), asPh.slice(0, 200));
    const asOutro = (await q1(`SELECT id FROM signature_requests WHERE patient_id <> $1 LIMIT 1`, [ptA]))[0];
    check('portal: documento de outro paciente → 404', !asOutro || (await fetch(`${BASE}/portal/documento/${asOutro.id}`, { headers: { cookie: `lsportal=${asPs}` } })).status === 404);
    const asPa = await fetch(`${BASE}/portal/documento/${as3.body.id}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `lsportal=${asPs}` },
      body: new URLSearchParams({ csrf: asPcsrf, etapa: 'assinar', nome: 'Responsável E2E Alfa', vinculo: 'responsavel_legal', aceito: 'sim' }).toString() });
    const [as3r] = await q1(`SELECT status, signer_channel, signer_role FROM signature_requests WHERE id = $1`, [as3.body.id]);
    check('assinado pelo portal, como responsável legal', asPa.status === 303 && asPa.headers.get('location') === '/portal/?m=assinado' && as3r.status === 'assinado'
          && as3r.signer_channel === 'portal' && as3r.signer_role === 'responsavel_legal', as3r);
    // bloqueio, novo link e cancelamento
    const as4 = await asSol({ prontuario: 'POR-E2E-A', modelo_id: asAut.body.id, enviar_link: false });
    for (let i = 0; i < 5; i++) await asPg(asTok(as4.body.link), { etapa: 'conferir', nascimento: '2002-02-02' });
    check('5 datas erradas bloqueiam (410) e a lista mostra bloqueado', (await asPg(asTok(as4.body.link))).status === 410
          && (await call('recepcao', 'GET', '/api/v1/signatures?prontuario=POR-E2E-A')).body?.documentos?.find((d: any) => d.id === as4.body.id)?.situacao === 'bloqueado');
    const as4n = await call('recepcao', 'POST', `/api/v1/signatures/${as4.body.id}/link`);
    check('novo link desbloqueia; o antigo deixa de valer', as4n.status === 200 && as4n.body.situacao === 'pendente' && as4n.body.tentativas_erradas === 0
          && (await asPg(asTok(as4.body.link))).status === 404 && (await asPg(asTok(as4n.body.link))).status === 200, as4n.body);
    check('cancelar: farmácia → 403; sem motivo → 400', (await call('farmacia', 'POST', `/api/v1/signatures/${as4.body.id}/cancel`, { motivo: 'Teste e2e' })).status === 403
          && (await call('recepcao', 'POST', `/api/v1/signatures/${as4.body.id}/cancel`, {})).status === 400);
    const as4c = await call('recepcao', 'POST', `/api/v1/signatures/${as4.body.id}/cancel`, { motivo: 'Gerado por engano' });
    check('cancelado: link → 410; cancelar de novo ou reenviar → 409', as4c.status === 200 && as4c.body.situacao === 'cancelado' && (await asPg(asTok(as4n.body.link))).status === 410
          && (await call('recepcao', 'POST', `/api/v1/signatures/${as4.body.id}/cancel`, { motivo: 'De novo aqui' })).status === 409
          && (await call('recepcao', 'POST', `/api/v1/signatures/${as1.body.id}/link`)).body?.erro?.codigo === 'DOCUMENTO_FECHADO');
    const asRc = await fetch(`${BASE}/api/v1/signatures/${as1.body.id}/receipt`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } }); const asRch = await asRc.text();
    check('comprovante: texto, hashes, assinante e evidências', asRc.status === 200 && (asRc.headers.get('content-disposition') ?? '').includes(`${as1.body.codigo}-comprovante.html`)
          && asRch.includes(as1.body.hash_texto) && asRch.includes(asR.signature_sha256) && asRch.includes('Paciente Portal E2E Alfa') && asRch.includes('Lei 14.063/2020'));
    const asL = (await call('recepcao', 'GET', `/api/v1/signatures?situacao=todos&protocolo=${ptLonge.protocol}`)).body;
    check('lista por agendamento e por situação', asL?.documentos?.length === 1 && asL.documentos[0].situacao === 'assinado'
          && (await call('recepcao', 'GET', '/api/v1/signatures?situacao=recusados&prontuario=POR-E2E-A')).body?.documentos?.length === 1);
    const asEd = await call('admin', 'PATCH', `/api/v1/signature/templates/${asAut.body.id}`, { texto: asAut.body.texto + ' Posso revogar a qualquer momento.' });
    check('editar o texto sobe a versão; o assinado guarda a versão que foi lida', asEd.status === 200 && asEd.body.versao === 2
          && (await call('recepcao', 'GET', `/api/v1/signatures/${as3.body.id}`)).body?.modelo?.versao === 1, asEd.body);
    const asIn = await call('admin', 'PATCH', `/api/v1/signature/templates/${asAut.body.id}`, { ativo: false });
    check('modelo inativo não gera documento', asIn.body?.ativo === false && (await asSol({ prontuario: 'POR-E2E-A', modelo_id: asAut.body.id })).body?.erro?.codigo === 'MODELO_INATIVO');
    const asAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity IN ('signature_request', 'signature_template')`)).map((e: any) => e.action);
    check('auditoria: modelo, solicitação, assinatura, recusa, bloqueio, novo link, cancelamento e comprovante',
          ['inclusao', 'alteracao', 'assinatura', 'recusa', 'bloqueio', 'novo_link', 'cancelamento', 'comprovante'].every((x) => asAud.includes(x)), asAud);
    const asVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM signature_requests)::int + (SELECT count(*) FROM signature_templates)::int AS n`);
      await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga documentos nem modelos', asVida === 0, asVida);

    section('98zk. Vendas da adquirente: relatório da maquininha, conferência de taxa, valor e parcelas, só de um lado e resolução');
    const vaMaq = await call('admin', 'POST', '/api/v1/card/acquirers', { nome: 'Cielo conferência', debito: { taxa: 1.5, dias: 1 }, credito: { taxa: 3, dias: 30 }, parcelado: { taxa: 4, dias_por_parcela: 30, max_parcelas: 6 } });
    const vaPaga = async (valor: number, cartao: any) => {
      const c = await hnConta({ proc: ONCP, dia: crHoje, status: 'particular_pendente', valor });
      const r = await call('faturamento', 'PATCH', `/api/v1/financial/${c.id}/payment`, { forma: 'cartao', cartao: { maquininha_id: vaMaq.body?.id, ...cartao } });
      return { ...c, ok: r.status === 200 };
    };
    const vaA = await vaPaga(200, { modalidade: 'debito', autorizacao: '123987' });
    const vaB = await vaPaga(400, { modalidade: 'credito' });
    const vaC = await vaPaga(600, { modalidade: 'parcelado', parcelas: 3 });
    const vaD = await vaPaga(100, { modalidade: 'debito' });
    check('quatro vendas no cartão da maquininha nova', vaMaq.status === 201 && [vaA, vaB, vaC, vaD].every((v) => v.ok));
    const vaBr = crHoje.split('-').reverse().join('/');
    const vaCsv1 = ['Relatório de vendas - Cielo conferência', '',
      'Data da venda;Produto;Bandeira;Parcelas;NSU;Código de autorização;Valor bruto (R$);Valor líquido (R$);Status',
      `${vaBr} 09:12;Débito;Visa;1;55501;0123987;200,00;197,00;Aprovada`,
      `${vaBr} 10:40;Crédito à vista;Master;1;55502;;400,00;386,00;Aprovada`,
      `${vaBr} 11:05;Crédito à vista;Elo;1;55503;;600,00;576,00;Aprovada`,
      `${vaBr} 15:30;Débito;Visa;1;55504;;50,00;49,25;Aprovada`,
      `${vaBr} 16:00;Débito;Visa;1;55505;;80,00;78,80;Cancelada`,
      `${vaBr} 16:10;Pix;;1;55506;;90,00;90,00;Aprovada`,
      'Total;;;;;;1.420,00;1.377,05;'].join('\n');
    const vaImp = (b: any, k: Parameters<typeof call>[0] = 'faturamento') => call(k, 'POST', '/api/v1/card/sales/imports', { maquininha_id: vaMaq.body?.id, nome_arquivo: 'vendas.csv', ...b });
    check('recepção não importa (403); arquivo sem cabeçalho → 422', (await vaImp({ conteudo: vaCsv1 }, 'recepcao')).status === 403
          && (await vaImp({ conteudo: 'linha 1;linha 2;linha 3\n1;2;3\n4;5;6' })).body?.erro?.codigo === 'CABECALHO_NAO_RECONHECIDO');
    const va1 = await vaImp({ conteudo: vaCsv1 });
    check('relatório importado: 4 vendas, cancelada, Pix e total de fora; colunas reconhecidas pelo título', va1.status === 201 && va1.body.lidas === 4 && va1.body.novas === 4
          && va1.body.ignoradas?.['cancelada ou negada'] === 1 && va1.body.ignoradas?.['Pix, voucher ou outro meio'] === 1 && va1.body.ignoradas?.['sem data (total, rodapé)'] === 1
          && ['data', 'nsu', 'autorizacao', 'modalidade', 'parcelas', 'bruto', 'liquido', 'bandeira', 'situacao'].every((c) => va1.body.colunas_reconhecidas.includes(c)), va1.body);
    check('conferência: 1 conferida (pelo código de autorização), 1 taxa divergente, 1 divergente, 1 só na maquininha',
          JSON.stringify(va1.body?.conferencia) === JSON.stringify({ conferidas: 1, taxa_divergente: 1, divergentes: 1, so_na_maquininha: 1 }), va1.body?.conferencia);
    check('mesmo arquivo de novo → 409', (await vaImp({ conteudo: vaCsv1 })).body?.erro?.codigo === 'ARQUIVO_JA_IMPORTADO');
    const vaRel = async () => (await call('faturamento', 'GET', `/api/v1/card/sales/reconciliation?maquininha_id=${vaMaq.body?.id}&de=${crHoje}&ate=${crHoje}`)).body;
    const vr1 = await vaRel();
    const vaL = (bruto: number) => vr1?.linhas?.find((l: any) => l.bruto === bruto);
    check('relatório: taxa cobrada x contratada, divergências e venda só no sistema', vr1?.resumo?.so_no_sistema === 1 && vr1.so_no_sistema[0].registro_id === vaD.id
          && vr1.resumo.taxa_a_mais === 2 && vaL(400)?.situacao === 'taxa_divergente' && vaL(400)?.taxa_contratada === 12 && vaL(400)?.diferenca_taxa === 2
          && vaL(600)?.situacao === 'divergente' && vaL(600)?.divergencias.join() === 'modalidade,parcelas' && vaL(200)?.situacao === 'conferida' && vaL(200)?.atendimento === vaA.protocolo
          && vaL(50)?.situacao === 'so_na_maquininha' && vaL(50)?.atendimento === null, vr1);
    // outro formato (vírgula, data ISO, taxa em %): período sobreposto não duplica e a venda que faltava confere
    const vaCsv2 = ['data,tipo,parcelas,nsu,autorizacao,valor,taxa',
      `${crHoje},debito,1,55501,0123987,200.00,1.5%`, `${crHoje},debito,1,55507,,100.00,1.5%`].join('\n');
    const va2 = await vaImp({ nome_arquivo: 'vendas-2.csv', conteudo: vaCsv2 });
    const vr2 = await vaRel();
    check('segundo relatório: a linha repetida não duplica; a venda só no sistema passa a conferida', va2.status === 201 && va2.body.lidas === 2 && va2.body.novas === 1
          && va2.body.ja_importadas === 1 && vr2?.resumo?.so_no_sistema === 0 && vr2.resumo.conferidas === 2 && vr2.linhas.length === 5, [va2.body, vr2?.resumo]);
    const vaRes = (id: string, b: any) => call('faturamento', 'POST', `/api/v1/card/sales/lines/${id}/resolve`, b);
    const vrs = await vaRes(vaL(400)?.id, { observacao: 'Taxa promocional cobrada errado; aberto chamado na Cielo' });
    check('resolver a taxa divergente; de novo → 409; linha conferida → 409', vrs.status === 200
          && (await vaRes(vaL(400)?.id, { observacao: 'de novo aqui' })).body?.erro?.codigo === 'LINHA_JA_RESOLVIDA'
          && (await vaRes(vaL(200)?.id, { observacao: 'não precisa' })).body?.erro?.codigo === 'LINHA_CONFERIDA', vrs.body);
    const vr3 = (await call('faturamento', 'POST', '/api/v1/card/sales/reconciliation', { maquininha_id: vaMaq.body?.id, de: crHoje, ate: crHoje })).body;
    check('conferir de novo mantém a resolvida e as conferidas', vr3?.resumo?.resolvidas === 1 && vr3.resumo.taxa_divergente === 0 && vr3.resumo.conferidas === 2
          && vr3.resumo.divergentes === 1 && vr3.resumo.so_na_maquininha === 1, vr3?.resumo);
    const vaImps = (await call('faturamento', 'GET', `/api/v1/card/sales/imports?maquininha_id=${vaMaq.body?.id}`)).body?.importacoes;
    const vaUn = await call('faturamento', 'POST', `/api/v1/card/sales/imports/${va2.body?.id}/undo`, { motivo: 'Importado na maquininha errada' });
    const vr4 = await vaRel();
    check('desfazer o segundo relatório apaga só as linhas dele; a venda volta a só no sistema', vaImps?.length === 2 && vaUn.status === 200 && vaUn.body.linhas_apagadas === 1
          && vr4?.linhas?.length === 4 && vr4.resumo.so_no_sistema === 1, [vaUn.body, vr4?.resumo]);
    const vaAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity IN ('card_sale_import', 'card_sale_line', 'card_acquirer') AND action IN ('importacao', 'resolucao', 'desfeita', 'conferencia_vendas')`)).map((e: any) => e.action);
    check('auditoria: importação, resolução, desfazer e conferência', vaAud.length === 4, vaAud);
    const vaVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
      await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
      const r = await c.query(`SELECT (SELECT count(*) FROM card_sale_imports)::int + (SELECT count(*) FROM card_sale_lines)::int AS n`);
      await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
    check('isolamento (RLS): outro hospital não enxerga relatórios nem linhas', vaVida === 0, vaVida);

    await (async () => {
      section('98zl. Comissões: comissionados, regras, atribuição por venda e por código, apuração (título do parceiro, folha do funcionário), estorno e cancelamento');
      const cmComp = crHoje.slice(0, 7), cmVenc = addD(crHoje, 10);
      const cmAg = (b: any, k: Parameters<typeof call>[0] = 'admin') => call(k, 'POST', '/api/v1/comissoes/comissionados', b);
      check('recepção não cadastra comissionado → 403', (await cmAg({ nome: 'X', tipo: 'parceiro' }, 'recepcao')).status === 403);
      const cmPar = await cmAg({ nome: 'Corretora Vida Mais', tipo: 'parceiro', codigo_indicacao: 'vida10' });
      const cmFun = await cmAg({ nome: 'Ana Comercial', tipo: 'funcionario' });
      const cmSem = await cmAg({ nome: 'Clínica Parceira', tipo: 'parceiro' });
      check('parceiro com código (em maiúsculas) e funcionário; nome repetido → 409; código repetido → 409; fornecedor só para parceiro → 400',
            cmPar.status === 201 && cmPar.body.codigo_indicacao === 'VIDA10' && cmFun.status === 201 && cmSem.status === 201
            && (await cmAg({ nome: 'corretora vida mais', tipo: 'parceiro' })).body?.erro?.codigo === 'COMISSIONADO_JA_EXISTE'
            && (await cmAg({ nome: 'Outra', tipo: 'parceiro', codigo_indicacao: 'VIDA10' })).body?.erro?.codigo === 'CODIGO_JA_USADO'
            && (await cmAg({ nome: 'Outro', tipo: 'funcionario', fornecedor_id: cmPar.body.id })).status === 400, cmPar.body);
      const cmRegra = (b: any) => call('admin', 'POST', '/api/v1/comissoes/regras', b);
      const cmR1 = await cmRegra({ comissionado_id: cmPar.body?.id, tipo: 'percentual', valor: 10, vigencia: `${cmComp}-01` });
      const cmR2 = await cmRegra({ comissionado_id: cmPar.body?.id, procedimento_id: ONCRT, tipo: 'fixo', valor: 50, vigencia: `${cmComp}-01` });
      const cmR3 = await cmRegra({ comissionado_id: cmFun.body?.id, tipo: 'percentual', valor: 2, vigencia: `${cmComp}-01` });
      check('regras: 10% geral, R$ 50 fixo num procedimento, 2% do funcionário; percentual acima de 50 → 400; repetida → 409',
            [cmR1, cmR2, cmR3].every((r) => r.status === 201) && cmR2.body.descricao.startsWith('R$ 50,00 por venda paga')
            && (await cmRegra({ comissionado_id: cmFun.body?.id, tipo: 'percentual', valor: 60, vigencia: `${cmComp}-01` })).status === 400
            && (await cmRegra({ comissionado_id: cmPar.body?.id, tipo: 'percentual', valor: 12, vigencia: `${cmComp}-01` })).body?.erro?.codigo === 'REGRA_JA_EXISTE');
      const cmA = await hnConta({ proc: ONCP, dia: crHoje, status: 'particular_pago', valor: 1000, billed: crHoje });
      const cmB = await hnConta({ proc: ONCRT, dia: crHoje, status: 'particular_pago', valor: 300, billed: crHoje });
      const cmC = await hnConta({ proc: ONCP, dia: crHoje, status: 'particular_pendente', valor: 500 });
      const cmD = await hnConta({ proc: ONCP, dia: crHoje, ins: BRAD, status: 'faturado', valor: 800, billed: crHoje });
      const cmE = await hnConta({ proc: ONCP, dia: crHoje, status: 'particular_pago', valor: 200, billed: crHoje });
      const cmAt = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/comissoes/atribuicoes', b);
      const cmAtA = await cmAt({ protocolo: cmA.protocolo.toLowerCase(), codigo_indicacao: 'vida10' }, 'bot');
      const cmAtB = await cmAt({ registro_id: cmB.id, comissionado_id: cmPar.body?.id });
      const cmAtC = await cmAt({ protocolo: cmC.protocolo, comissionado_id: cmFun.body?.id, observacao: 'Fechou o pacote no balcão' });
      const cmAtE = await cmAt({ protocolo: cmE.protocolo, comissionado_id: cmSem.body?.id });
      check('atribuição pelo bot com o código (indicação) e pela recepção (venda)', cmAtA.status === 201 && cmAtA.body.origem === 'indicacao' && cmAtA.body.comissionado === 'Corretora Vida Mais'
            && cmAtC.status === 201 && cmAtC.body.origem === 'venda' && cmAtB.status === 201 && cmAtE.status === 201, [cmAtA.body, cmAtC.body]);
      check('convênio → 422; já atribuída → 409; código inválido → 404; sem comissionado → 400; o bot não lista → 403',
            (await cmAt({ protocolo: cmD.protocolo, comissionado_id: cmPar.body?.id })).body?.erro?.codigo === 'SO_PARTICULAR'
            && (await cmAt({ protocolo: cmA.protocolo, comissionado_id: cmFun.body?.id })).body?.erro?.codigo === 'CONTA_JA_ATRIBUIDA'
            && (await cmAt({ protocolo: cmC.protocolo, codigo_indicacao: 'NAOEXISTE' })).body?.erro?.codigo === 'CODIGO_INVALIDO'
            && (await cmAt({ protocolo: cmC.protocolo })).status === 400 && (await call('bot', 'GET', '/api/v1/comissoes/atribuicoes')).status === 403);
      const cmPrev = async () => (await call('faturamento', 'GET', `/api/v1/comissoes/previa?competencia=${cmComp}`)).body;
      const cmp1 = await cmPrev();
      const cpAg = (p: any, id: string) => p?.comissionados?.find((x: any) => x.comissionado_id === id);
      check('prévia: parceiro 10% de 1000 + R$ 50 fixo; conta não paga fica de fora; comissionado sem regra aparece em "sem regra"',
            cpAg(cmp1, cmPar.body?.id)?.total === 150 && cpAg(cmp1, cmPar.body?.id)?.destino === 'contas_pagar' && !cpAg(cmp1, cmFun.body?.id)
            && cmp1?.sem_regra?.length === 1 && cmp1.sem_regra[0].protocolo === cmE.protocolo, cmp1);
      await q1(`UPDATE financial_records SET status = 'particular_pago', billed_at = now() WHERE id = $1`, [cmC.id]);
      const cmAp = (b: any) => call('faturamento', 'POST', '/api/v1/comissoes/apuracoes', { competencia: cmComp, ...b });
      check('parceiro sem vencimento → 422', (await cmAp({})).body?.erro?.codigo === 'INFORME_O_VENCIMENTO');
      const ca1 = await cmAp({ vencimento: cmVenc });
      const caPar = ca1.body?.apuracoes?.find((x: any) => x.comissionado_id === cmPar.body?.id), caFun = ca1.body?.apuracoes?.find((x: any) => x.comissionado_id === cmFun.body?.id);
      const cmTit = caPar ? (await q1(`SELECT document, amount::float AS v, category, status FROM payables WHERE id = $1`, [caPar.titulo_id]))[0] : null;
      check('apuração: título do parceiro em contas a pagar (COM-AAAA-MM); funcionário vai para a folha, sem título', ca1.status === 201 && ca1.body.apuracoes.length === 2
            && caPar?.total === 150 && cmTit?.document === `COM-${cmComp}` && cmTit.v === 150 && cmTit.category === 'servicos'
            && caFun?.destino === 'folha' && caFun.total === 10 && caFun.titulo_id === null, [ca1.body, cmTit]);
      check('apurar de novo não duplica; pedir o mesmo comissionado → 409', (await cmAp({ vencimento: cmVenc })).body?.apuracoes?.length === 0
            && (await cmAp({ vencimento: cmVenc, comissionados: [cmPar.body?.id] })).body?.erro?.codigo === 'APURACAO_JA_FECHADA');
      check('atribuição já apurada não é removida → 409', (await call('recepcao', 'POST', `/api/v1/comissoes/atribuicoes/${cmAtA.body?.id}/remover`, { motivo: 'Indicação errada' })).body?.erro?.codigo === 'COMISSAO_JA_APURADA');
      const cmFol = (id: string) => call('faturamento', 'POST', `/api/v1/comissoes/apuracoes/${id}/folha`, {});
      const cf1 = await cmFol(caFun?.id);
      check('lançada na folha; de novo → 409; parceiro → 422; cancelar a já lançada → 409', cf1.status === 200 && cf1.body.situacao === 'lancada_na_folha'
            && (await cmFol(caFun?.id)).body?.erro?.codigo === 'JA_LANCADA_NA_FOLHA' && (await cmFol(caPar?.id)).body?.erro?.codigo === 'NAO_E_FOLHA'
            && (await call('admin', 'POST', `/api/v1/comissoes/apuracoes/${caFun?.id}/cancel`, { motivo: 'Teste de cancelamento' })).body?.erro?.codigo === 'JA_LANCADA_NA_FOLHA', cf1.body);
      // estorno do pagamento: a próxima apuração desconta
      await q1(`UPDATE financial_records SET status = 'particular_pendente' WHERE id = $1`, [cmA.id]);
      const cmp2 = await cmPrev();
      check('estorno do pagamento vira desconto na prévia (−10% de 1000), pela mesma regra', cpAg(cmp2, cmPar.body?.id)?.total === -100
            && cpAg(cmp2, cmPar.body?.id)?.itens?.[0]?.estorno === true && cpAg(cmp2, cmPar.body?.id)?.apuracao_do_mes?.id === caPar?.id, cpAg(cmp2, cmPar.body?.id));
      const cmCan = (k: Parameters<typeof call>[0]) => call(k, 'POST', `/api/v1/comissoes/apuracoes/${caPar?.id}/cancel`, { motivo: 'Pagamento da conta estornado' });
      const cc1 = await cmCan('faturamento').then(async (r) => [r, await cmCan('admin')]);
      const cmTit2 = (await q1(`SELECT status FROM payables WHERE id = $1`, [caPar?.titulo_id]))[0];
      const cmp3 = await cmPrev();
      check('cancelar: faturamento → 403; admin cancela o título aberto e devolve as contas (fica só o R$ 50)', cc1[0].status === 403 && cc1[1].status === 200
            && cc1[1].body.situacao === 'cancelada' && cmTit2?.status === 'cancelado' && cpAg(cmp3, cmPar.body?.id)?.total === 50, [cc1[1].body?.situacao, cmTit2, cpAg(cmp3, cmPar.body?.id)]);
      const ca2 = await cmAp({ vencimento: cmVenc, comissionados: [cmPar.body?.id] });
      const cx = await call('faturamento', 'GET', `/api/v1/comissoes/apuracoes/${ca2.body?.apuracoes?.[0]?.id}`);
      check('nova apuração do parceiro e extrato com a venda e a regra', ca2.status === 201 && ca2.body.apuracoes[0].total === 50
            && cx.body?.itens?.length === 1 && cx.body.itens[0].protocolo === cmB.protocolo && cx.body.itens[0].regra.includes('R$ 50,00'), cx.body);
      const cmLs = (await call('faturamento', 'GET', `/api/v1/comissoes/apuracoes?competencia=${cmComp}`)).body?.apuracoes;
      const cmRm = await call('recepcao', 'POST', `/api/v1/comissoes/atribuicoes/${cmAtE.body?.id}/remover`, { motivo: 'Paciente veio sozinho' });
      check('lista das apurações; atribuição não apurada é removida; de novo → 409', cmLs?.length === 3 && cmLs.filter((x: any) => x.situacao === 'cancelada').length === 1
            && cmRm.status === 200 && (await call('recepcao', 'POST', `/api/v1/comissoes/atribuicoes/${cmAtE.body?.id}/remover`, { motivo: 'de novo aqui' })).body?.erro?.codigo === 'ATRIBUICAO_REMOVIDA');
      const cmLst = (await call('faturamento', 'GET', `/api/v1/comissoes/comissionados`)).body?.comissionados;
      check('lista dos comissionados com regras e contas', cmLst?.find((x: any) => x.id === cmPar.body?.id)?.regras?.length === 2
            && cmLst.find((x: any) => x.id === cmPar.body?.id).contas_atribuidas === 2 && cmLst.find((x: any) => x.id === cmSem.body?.id).contas_atribuidas === 0);
      const cmAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity LIKE 'commission_%'`)).map((e: any) => e.action);
      check('auditoria: cadastro, regra, atribuição, remoção, apuração, folha e cancelamento',
            ['inclusao', 'regra_comissao', 'atribuicao_comissao', 'atribuicao_removida', 'apuracao_comissoes', 'comissao_lancada_folha', 'apuracao_comissoes_cancelada'].every((x) => cmAud.includes(x)), cmAud);
      const cmVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT (SELECT count(*) FROM commission_agents)::int + (SELECT count(*) FROM commission_attributions)::int + (SELECT count(*) FROM commission_statements)::int AS n`);
        await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('isolamento (RLS): outro hospital não enxerga comissionados, atribuições nem apurações', cmVida === 0, cmVida);
    })();
    await (async () => {
      section('98zm. Orçamento particular: itens, desconto e rateio, link com data de nascimento, aceite, recusa, bloqueio e conversão em agendamento');
      const opA = await ptPac('Paciente Orçamento E2E', '+5511988887799', 'ORC-E2E-A', '1985-07-20');
      const opB = await ptPac('Paciente Orçamento Sem Nascimento', '+5511988887798', 'ORC-E2E-B', null);
      const opAg = async (pac: string, proc: string, dias: number, ins: string | null = null) => {
        const [a] = await q1(`INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
                              VALUES ($1, next_protocol(), 'consulta', 'primeira_consulta', 'confirmado', $2, $3, $4, $5, ($6::date + time '14:00') AT TIME ZONE 'America/Sao_Paulo',
                                      ($6::date + time '14:30') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
                           [T1, pac, proc, hnProf.id, hnSala.id, addD(crHoje, dias)]);
        await q1(`INSERT INTO financial_records (tenant_id, appointment_id, patient_id, insurer_id, status, amount_expected) VALUES ($1, $2, $3, $4, $5, 480)`,
                 [T1, a.id, pac, ins, ins ? 'pendente_autorizacao' : 'particular_pendente']);
        return a.protocol as string;
      };
      const opSol = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/quotes', b);
      const opItens = [{ procedimento_id: ONCP, quantidade: 2, valor_unitario: 500 }, { procedimento_id: ONCRT, valor_unitario: 300 }, { descricao: 'Material descartável', valor_unitario: 200 }];
      check('farmácia não orça (403); sem data de nascimento → 422; só item livre → 422; desconto acima de 20% pela recepção → 403',
            (await opSol({ prontuario: 'ORC-E2E-A', itens: opItens }, 'farmacia')).status === 403
            && (await opSol({ prontuario: 'ORC-E2E-B', itens: opItens })).body?.erro?.codigo === 'SEM_DATA_NASCIMENTO'
            && (await opSol({ prontuario: 'ORC-E2E-A', itens: [{ descricao: 'Diária', valor_unitario: 100 }] })).body?.erro?.codigo === 'SEM_PROCEDIMENTO'
            && (await opSol({ prontuario: 'ORC-E2E-A', itens: opItens, desconto: { percentual: 25, motivo: 'Negociação' } })).body?.erro?.codigo === 'DESCONTO_ACIMA_DO_LIMITE');
      const op1 = await opSol({ prontuario: 'ORC-E2E-A', itens: opItens, desconto: { percentual: 10, motivo: 'Pacote fechado' }, condicoes: 'Pix ou cartão em até 3x', validade_dias: 15 });
      const opPart = (b: any) => b?.itens?.map((i: any) => i.parte_do_total).join();
      check('orçamento criado: subtotal 1500, desconto 10% (150), total 1350, rateado pelos procedimentos (itens livres sem parte)', op1.status === 201
            && /^ORC-\d{4}-\d{6}$/.test(op1.body.codigo) && op1.body.subtotal === 1500 && op1.body.desconto === 150 && op1.body.total === 1350
            && opPart(op1.body) === '1038.46,311.54,' && op1.body.situacao === 'aberto' && op1.body.link_enviado === true
            && (await q1(`SELECT count(*)::int AS n FROM webhook_outbox WHERE event_type = 'quote.sent' AND payload->'orcamento'->>'link' = $1`, [op1.body.link]))[0].n === 1, op1.body);
      const opPg = (tok: string, campos?: Record<string, string>) => fetch(`${BASE}/orcamento/${tok}`, { redirect: 'manual',
        ...(campos ? { method: 'POST', body: new URLSearchParams(campos).toString() } : {}),
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'E2E-Orcamento/1.0' } });
      const opTok = (l: string) => String(l).split('/orcamento/')[1];
      const op1t = opTok(op1.body.link);
      const opG = await opPg(op1t); const opGh = await opG.text();
      check('link pede a data de nascimento sem mostrar os itens; sem script; link inválido → 404', opG.status === 200 && opGh.includes('data de nascimento')
            && !opGh.includes('Material descartável') && !opGh.includes('<script') && (await opPg('x'.repeat(32))).status === 404, opGh.slice(0, 300));
      check('data errada → 422 com tentativas restantes', (await (await opPg(op1t, { etapa: 'conferir', nascimento: '1985-07-21' })).text()).includes('Restam 4'));
      const opC = await opPg(op1t, { etapa: 'conferir', nascimento: '1985-07-20' }); const opCh = await opC.text();
      const opTk = opCh.match(/name="ticket" value="([^"]+)"/)?.[1] ?? '';
      check('data certa → itens, desconto, total, condições e o formulário com o ticket', opC.status === 200 && opCh.includes('Material descartável') && opCh.includes('1.350,00')
            && opCh.includes('Pix ou cartão') && !!opTk && opCh.includes(op1.body.hash));
      check('aceitar sem ticket → 403; sem marcar o aceite → 422', (await opPg(op1t, { etapa: 'aceitar', ticket: '1999999999.' + 'a'.repeat(43), nome: 'Paciente Orçamento E2E', aceito: 'sim' })).status === 403
            && (await opPg(op1t, { etapa: 'aceitar', ticket: opTk, nome: 'Paciente Orçamento E2E' })).status === 422);
      const opA1 = await opPg(op1t, { etapa: 'aceitar', ticket: opTk, nome: 'Paciente Orçamento E2E', aceito: 'sim' }); const opA1h = await opA1.text();
      const [opR] = await q1(`SELECT status, accepted_name, accepted_ua, acceptance_sha256 FROM quotes WHERE id = $1`, [op1.body.id]);
      check('aceito: nome, navegador e hash do aceite; o link depois mostra o aceite', opA1.status === 200 && opA1h.includes('Orçamento aceito em') && opR.status === 'aceito'
            && opR.accepted_ua === 'E2E-Orcamento/1.0' && /^[a-f0-9]{64}$/.test(opR.acceptance_sha256) && (await (await opPg(op1t)).text()).includes('Orçamento aceito em'), opR);
      const opImut = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
        try { await c.query(`UPDATE quotes SET total = 1, subtotal = 1, discount_amount = 0, discount_reason = NULL WHERE id = $1`, [op1.body.id]); return 'alterou'; }
        catch (e: any) { return String(e.message); } finally { await c.query('ROLLBACK'); } } finally { c.release(); } })();
      check('orçamento não muda depois de criado (gatilho no banco)', opImut.includes('não pode ser alterado'), opImut);
      // conversão em agendamento
      const ag1 = await opAg(opA, ONCP, 3), ag2 = await opAg(opA, ONCP, 4), ag3 = await opAg(opA, ONCP, 5), agR = await opAg(opA, ONCRT, 6);
      const agOutro = await opAg(opB, ONCP, 7), agConv = await opAg(opA, ONCP, 8, BRAD), agLonge = await opAg(opA, ONCP, 15 + 91);
      const [itP, itR, itL] = op1.body.itens.map((i: any) => i.id);
      const opVin = (it: string, protocolo: string) => call('recepcao', 'POST', `/api/v1/quotes/items/${it}/link`, { protocolo });
      check('vínculo: item livre → 422; outro paciente → 422; outro procedimento → 422; convênio → 422; fora do prazo → 422',
            (await opVin(itL, ag1)).body?.erro?.codigo === 'ITEM_LIVRE' && (await opVin(itP, agOutro)).body?.erro?.codigo === 'OUTRO_PACIENTE'
            && (await opVin(itP, agR)).body?.erro?.codigo === 'OUTRO_PROCEDIMENTO' && (await opVin(itP, agConv)).body?.erro?.codigo === 'CONTA_NAO_PARTICULAR'
            && (await opVin(itP, agLonge)).body?.erro?.codigo === 'FORA_DO_PRAZO');
      const v1 = await opVin(itP, ag1.toLowerCase()), v2 = await opVin(itP, ag2), vR = await opVin(itR, agR);
      const opVal = async (prot: string) => (await q1(`SELECT f.amount_expected::float AS v FROM financial_records f JOIN appointments a ON a.id = f.appointment_id WHERE a.protocol = $1`, [prot]))[0].v;
      check('cada unidade vira a parte do orçamento na conta (519,23 + 519,23 + 311,54 = 1350); a 3ª unidade → 409', v1.status === 200 && v2.status === 200 && vR.status === 200
            && (await opVal(ag1)) === 519.23 && (await opVal(ag2)) === 519.23 && (await opVal(agR)) === 311.54 && vR.body.execucao === 'agendado'
            && (await opVin(itP, ag3)).body?.erro?.codigo === 'ITEM_COMPLETO', [v2.body?.erro, vR.body?.execucao]);
      const lk2 = v2.body.itens[0].agendamentos.find((x: any) => x.protocolo === ag2)?.id;
      const un = await call('recepcao', 'POST', `/api/v1/quotes/links/${lk2}/unlink`, { motivo: 'Paciente remarcou' });
      check('desvincular devolve o valor anterior; de novo → 409; cancelar com agendamento vinculado → 409', un.status === 200 && (await opVal(ag2)) === 480 && un.body.execucao === 'parcial'
            && (await call('recepcao', 'POST', `/api/v1/quotes/links/${lk2}/unlink`, { motivo: 'de novo aqui' })).body?.erro?.codigo === 'JA_DESVINCULADO'
            && (await call('recepcao', 'POST', `/api/v1/quotes/${op1.body.id}/cancel`, { motivo: 'Paciente desistiu' })).body?.erro?.codigo === 'ORCAMENTO_COM_AGENDAMENTO');
      check('a 2ª unidade de novo, com outro agendamento, fecha a conta do item', (await opVin(itP, ag3)).status === 200 && (await opVal(ag3)) === 519.23);
      // recusa, bloqueio, novo link e cancelamento
      const op2 = await opSol({ prontuario: 'ORC-E2E-A', itens: [{ procedimento_id: ONCP, valor_unitario: 450 }] });
      const op2t = opTok(op2.body.link);
      const op2tk = (await (await opPg(op2t, { etapa: 'conferir', nascimento: '1985-07-20' })).text()).match(/name="ticket" value="([^"]+)"/)?.[1] ?? '';
      const op2r = await opPg(op2t, { etapa: 'recusar', ticket: op2tk, motivo: 'Achei caro' });
      check('recusado pelo paciente (motivo); novo link → 409', op2r.status === 200 && (await q1(`SELECT refuse_reason FROM quotes WHERE id = $1`, [op2.body.id]))[0].refuse_reason === 'Achei caro'
            && (await call('recepcao', 'POST', `/api/v1/quotes/${op2.body.id}/link`, {})).body?.erro?.codigo === 'ORCAMENTO_FECHADO');
      const op3 = await opSol({ prontuario: 'ORC-E2E-A', itens: [{ procedimento_id: ONCP, valor_unitario: 400 }], enviar_link: false });
      for (let k = 0; k < 5; k++) await opPg(opTok(op3.body.link), { etapa: 'conferir', nascimento: '2000-01-01' });
      const op3v = (await call('recepcao', 'GET', `/api/v1/quotes/${op3.body.id}`)).body;
      const op3n = await call('recepcao', 'POST', `/api/v1/quotes/${op3.body.id}/link`, {});
      check('5 datas erradas bloqueiam; o link antigo morre e o novo reabre', op3.body.link_enviado === false && op3v?.situacao === 'bloqueado'
            && op3n.status === 200 && op3n.body.situacao === 'aberto' && (await opPg(opTok(op3.body.link))).status === 404 && (await opPg(opTok(op3n.body.link))).status === 200, op3v?.situacao);
      const op3c = await call('recepcao', 'POST', `/api/v1/quotes/${op3.body.id}/cancel`, { motivo: 'Orçamento refeito' });
      check('cancelado; o link mostra cancelado (410)', op3c.status === 200 && op3c.body.situacao === 'cancelado' && (await opPg(opTok(op3n.body.link))).status === 410);
      const opL = (await call('faturamento', 'GET', '/api/v1/quotes?situacao=todos&prontuario=ORC-E2E-A')).body;
      check('lista e resumo do mês: aceitos, recusados e conversão', opL?.orcamentos?.length === 3 && opL.resumo.aceitos_no_mes >= 1 && opL.resumo.recusados_no_mes >= 1
            && opL.resumo.conversao_do_mes !== null && (await call('recepcao', 'GET', '/api/v1/quotes?situacao=aceitos&prontuario=ORC-E2E-A')).body?.orcamentos?.length === 1, opL?.resumo);
      const opAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'quote'`)).map((e: any) => e.action);
      check('auditoria: inclusão, aceite, recusa, bloqueio, novo link, cancelamento, vínculo e desvínculo',
            ['inclusao', 'aceite', 'recusa', 'bloqueio', 'novo_link', 'cancelamento', 'vinculo', 'desvinculo'].every((x) => opAud.includes(x)), opAud);
      const opVida = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT (SELECT count(*) FROM quotes)::int + (SELECT count(*) FROM quote_items)::int + (SELECT count(*) FROM quote_links)::int AS n`);
        await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('isolamento (RLS): outro hospital não enxerga orçamentos', opVida === 0, opVida);
    })();
    await (async () => {
      section('98zn. Autoagendamento pelo portal: procedimentos do bot, horários livres, cobertura, marcação, duplicidade, limite, pendência e fila de espera');
      const paA = await ptPac('Paciente Autoagenda E2E', '+5511988887781', 'PAG-E2E-A', '1977-02-03');
      const paLk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'PAG-E2E-A', enviar_link: false })).body.link as string;
      const paOk = await fetch(`${BASE}/portal/l/${paLk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: 'nascimento=1977-02-03',
        headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const paS = (paOk.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? '';
      const paCsrf = createHash('sha256').update(`${paS}:csrf`).digest('hex').slice(0, 32);
      const paGet = async (qs = '') => { const r = await fetch(`${BASE}/portal/marcar${qs}`, { headers: { cookie: `lsportal=${paS}` } }); return { status: r.status, html: await r.text() }; };
      const paPost = async (acao: string, campos: Record<string, string>, csrf = paCsrf) => {
        const r = await fetch(`${BASE}/portal/${acao}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: `lsportal=${paS}` },
                                                         body: new URLSearchParams({ csrf, ...campos }).toString() });
        return { status: r.status, loc: r.headers.get('location') ?? '' };
      };
      const paSlots = (html: string) => [...html.matchAll(/name="slot" value="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
      const NAO_BOT = '70000000-0000-4000-8000-000000000005', CIRURG = '70000000-0000-4000-8000-000000000020', USG = '70000000-0000-4000-8000-000000000013', MAMO = '70000000-0000-4000-8000-000000000014';
      const pa1 = await paGet();
      check('sem sessão → 401; lista só consulta/exame liberados ao bot, sem script', (await fetch(`${BASE}/portal/marcar`)).status === 401 && pa1.status === 200
            && pa1.html.includes(`value="${ONCP}"`) && !pa1.html.includes(`value="${NAO_BOT}"`) && !pa1.html.includes(`value="${CIRURG}"`) && !pa1.html.includes('<script')
            && (await (await fetch(`${BASE}/portal/`, { headers: { cookie: `lsportal=${paS}` } })).text()).includes('Marcar consulta ou exame'), pa1.html.slice(0, 300));
      const paDe = addD(crHoje, 21);
      const pa2 = await paGet(`?proc=${ONCP}&de=${paDe}`);
      const paTk = paSlots(pa2.html);
      check('horários livres a partir da data, com preço particular e um formulário por horário', pa2.status === 200 && paTk.length >= 2 && pa2.html.includes('Particular')
            && pa2.html.includes(`/portal/marcar?proc=${ONCP}&amp;de=${addD(paDe, 14)}`), pa2.html.slice(0, 400));
      check('procedimento só da equipe ou cirurgia → indisponível, sem horários', paSlots((await paGet(`?proc=${NAO_BOT}`)).html).length === 0
            && (await paGet(`?proc=${CIRURG}`)).html.includes('não está disponível para marcar pelo portal'));
      check('CSRF errado → 403; slot adulterado → volta com SLOT_TOKEN_INVALIDO', (await paPost('marcar', { slot: paTk[0], proc: ONCP }, 'x'.repeat(32))).status === 403
            && (await paPost('marcar', { slot: paTk[0].slice(0, -3) + 'AAA', proc: ONCP })).loc === `/portal/marcar?proc=${ONCP}&m=SLOT_TOKEN_INVALIDO`);
      const pa3 = await paPost('marcar', { slot: paTk[0], proc: ONCP });
      const [paAp] = await q1(`SELECT a.id, a.protocol, a.source::text, a.created_by, a.notes, f.status::text AS fin FROM appointments a JOIN financial_records f ON f.appointment_id = a.id
                                WHERE a.patient_id = $1`, [paA]);
      check('marca: agendamento do paciente pelo portal, particular pendente, auditoria e evento', pa3.loc === '/portal/?m=agendado' && paAp?.created_by === 'Paciente Autoagenda E2E (paciente)'
            && paAp.source === 'sistema' && paAp.notes === 'Marcado pelo portal do paciente' && paAp.fin === 'particular_pendente'
            && (await q1(`SELECT count(*)::int AS n FROM audit_logs WHERE entity = 'appointment' AND entity_id = $1 AND action = 'criacao' AND actor_type = 'paciente'`, [paAp.id]))[0].n === 1
            && (await q1(`SELECT count(*)::int AS n FROM webhook_outbox WHERE event_type = 'appointment.created' AND payload->>'protocolo' = $1`, [paAp.protocol]))[0].n === 1
            && (await (await fetch(`${BASE}/portal/?m=agendado`, { headers: { cookie: `lsportal=${paS}` } })).text()).includes(paAp.protocol), { pa3, paAp });
      check('mesmo procedimento de novo → JA_AGENDADO (e a tela avisa); horário já tomado também não passa',
            (await paPost('marcar', { slot: paTk[1], proc: ONCP })).loc.endsWith('m=JA_AGENDADO') && (await paGet(`?proc=${ONCP}&de=${paDe}`)).html.includes('Você já tem')
            && paSlots((await paGet(`?proc=${ONCP}&de=${paDe}`)).html).length === 0);
      const paMarca = async (proc: string) => { const t = paSlots((await paGet(`?proc=${proc}&de=${paDe}`)).html); return { n: t.length, r: await paPost('marcar', { slot: t[0] ?? 'x'.repeat(30), proc }) }; };
      const paEx = await paMarca(USG), paEx2 = await paMarca(MAMO), paLim = await paMarca(ONCRT);
      // com o limite atingido a tela não mostra horários; um slot antigo também é barrado pelo limite
      check('até 3 agendamentos futuros marcados pelo portal (padrão): o 4º → LIMITE_PORTAL e a tela avisa', paEx.r.loc === '/portal/?m=agendado' && paEx2.r.loc === '/portal/?m=agendado'
            && paLim.n === 0 && paLim.r.loc.endsWith('m=LIMITE_PORTAL') && (await paPost('marcar', { slot: paTk[2], proc: ONCP })).loc.endsWith('m=LIMITE_PORTAL') && (await paGet(`?proc=${ONCRT}&de=${paDe}`)).html.includes('o máximo de agendamentos'), { paEx, paEx2, paLim });
      const paFila = await paPost('fila', { proc: NAO_BOT, periodo: 'tarde' });
      const paF2 = await paPost('fila', { proc: ONCRT, periodo: 'tarde' });
      check('fila de espera: procedimento só da equipe → recusa; liberado → entra na fila pelo portal', paFila.loc.endsWith('m=PROCEDIMENTO_INDISPONIVEL') && paF2.loc === '/portal/?m=fila'
            && (await q1(`SELECT count(*)::int AS n FROM waitlist WHERE patient_id = $1 AND procedure_id = $2 AND preferred_period = 'tarde' AND notes LIKE '%portal%'`, [paA, ONCRT]))[0].n === 1);
      const [paPend] = await q1(`INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
                                 VALUES ($1, next_protocol(), 'consulta', 'retorno', 'realizado', $2, $3, $4, $5, now() - interval '30 days', now() - interval '30 days' + interval '30 min', 'recepcao', 'e2e')
                                 RETURNING id`, [T1, paA, ONCRT, hnProf.id, hnSala.id]);
      await q1(`INSERT INTO financial_records (tenant_id, appointment_id, patient_id, status, amount_expected) VALUES ($1, $2, $3, 'particular_pendente', 90)`, [T1, paPend.id, paA]);
      const paP = await paGet(`?proc=${ONCRT}&de=${paDe}`);
      check('pendência financeira aparece antes da escolha e não há horários para tocar', paP.html.includes('pendência financeira') && paSlots(paP.html).length === 0, paP.html.slice(0, 300));
    })();
    await (async () => {
      section('98zo. Atestado e declaração de comparecimento: médico com CRM, CID com autorização, período do atendimento, código de verificação, conferência pública, cancelamento e portal');
      const mdA = await ptPac('Joana Beatriz de Souza Lima', '+5511988887771', 'ATE-E2E-A', '1990-08-15');
      const [mdMed] = await q1(`INSERT INTO professionals (tenant_id, name, kind, council) VALUES ($1, 'Dra. Atestado E2E', 'medico', 'CRM-SP 123456') RETURNING id`, [T1]);
      const [mdSemCrm] = await q1(`INSERT INTO professionals (tenant_id, name, kind) VALUES ($1, 'Dr. Sem CRM E2E', 'medico') RETURNING id`, [T1]);
      const [mdEnf] = await q1(`INSERT INTO professionals (tenant_id, name, kind, council) VALUES ($1, 'Enf. E2E', 'enfermeiro', 'COREN-SP 1') RETURNING id`, [T1]);
      const mdDia = addD(crHoje, -1);
      const mdAg = async (prof: string | null, status: string, tipo = 'consulta') => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), $2::appointment_type, $3::appointment_subtype, $4, $5, $6, $7, $8, ($9::date + time '14:00') AT TIME ZONE 'America/Sao_Paulo',
                 ($9::date + time '14:30') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
        [T1, tipo, tipo === 'exame' ? 'exame' : 'retorno', status, mdA, ONCP, prof, hnSala.id, mdDia]))[0] as { id: string; protocol: string };
      const mdOk = await mdAg(mdMed.id, 'realizado');
      const mdVelho = await mdAg(mdMed.id, 'realizado'); await q1(`UPDATE appointments SET start_at = start_at - interval '9 days', end_at = end_at - interval '9 days' WHERE id = $1`, [mdVelho.id]);
      const mdAgendado = await mdAg(mdMed.id, 'agendado');
      const mdSem = await mdAg(mdSemCrm.id, 'realizado');
      const mdEx = await mdAg(null, 'realizado', 'exame');
      const mdEn = await mdAg(mdEnf.id, 'realizado');
      // marcações do atendimento: chegada 14:05 e término 15:10 (hora de São Paulo)
      for (const [st, h] of [['em_atendimento', '14:05'], ['realizado', '15:10']])
        await q1(`INSERT INTO audit_logs (tenant_id, entity, entity_id, action, new_status, origin, actor_type, actor_name, created_at)
                  VALUES ($1, 'appointment', $2, 'status', $3, 'recepcao', 'api_key', 'e2e', ($4::date + $5::time) AT TIME ZONE 'America/Sao_Paulo')`, [T1, mdOk.id, st, mdDia, h]);
      const mdEm = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/medical-documents', b);
      const atb = (protocolo: string, extra: any = {}) => ({ tipo: 'atestado', protocolo, dias: 3, ...extra });
      const cod = async (b: any) => (await mdEm(b)).body?.erro?.codigo;
      check('farmácia e faturamento não emitem (403); atendimento não realizado → 422', (await mdEm(atb(mdOk.protocol), 'farmacia')).status === 403
            && (await mdEm(atb(mdOk.protocol), 'faturamento')).status === 403 && await cod(atb(mdAgendado.protocol)) === 'ATENDIMENTO_NAO_REALIZADO');
      check('atestado: sem CRM, sem médico (exame), não médico, CID sem autorização, início fora do dia e mais de 7 dias depois → 422 (a declaração ainda sai)',
            await cod(atb(mdSem.protocol)) === 'SEM_CONSELHO' && await cod(atb(mdEx.protocol)) === 'SEM_MEDICO' && await cod(atb(mdEn.protocol)) === 'SEM_MEDICO'
            && await cod(atb(mdOk.protocol, { cid: 'C50.9' })) === 'CID_SEM_AUTORIZACAO' && await cod(atb(mdOk.protocol, { inicio: addD(mdDia, 2) })) === 'INICIO_INVALIDO'
            && await cod(atb(mdOk.protocol, { inicio: addD(mdDia, -1) })) === 'INICIO_INVALIDO' && await cod(atb(mdVelho.protocol)) === 'FORA_DO_PRAZO'
            && (await mdEm({ tipo: 'comparecimento', protocolo: mdVelho.protocol })).status === 201);
      const md1 = await mdEm(atb(mdOk.protocol, { cid: 'c50.9', cid_autorizado: true, inicio: addD(mdDia, 1) }));
      check('atestado emitido: médico e CRM congelados, dias por extenso, CID autorizado, código de verificação', md1.status === 201
            && /^ATE-\d{4}-\d{6}$/.test(md1.body.codigo) && md1.body.medico?.conselho === 'CRM-SP 123456' && md1.body.texto.includes('3 (três) dias')
            && md1.body.texto.includes('CID-10 C50.9') && md1.body.texto.includes(mdDia.split('-').reverse().join('/'))
            && /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/.test(md1.body.verificacao) && /^[a-f0-9]{64}$/.test(md1.body.hash), md1.body);
      check('um atestado por atendimento → 409 JA_EMITIDO', await cod(atb(mdOk.protocol)) === 'JA_EMITIDO');
      const md2 = await mdEm({ tipo: 'comparecimento', protocolo: mdOk.protocol });
      check('declaração: período das marcações do atendimento, sem citar o procedimento', md2.status === 201 && /^DEC-\d{4}-\d{6}$/.test(md2.body.codigo)
            && md2.body.texto.includes('das 14:05 às 15:10') && !md2.body.texto.includes('Oncologia') && !md2.body.texto.includes('consulta'), md2.body?.texto ?? md2.body);
      const md3 = await mdEm({ tipo: 'comparecimento', protocolo: mdOk.protocol, acompanhante: 'Carlos Eduardo Lima', entrada: '13:50', saida: '15:20' });
      check('declaração do acompanhante, com horário informado; repetida → 409; saída antes da entrada → 422', md3.status === 201
            && md3.body.texto.startsWith('Declaro, para os devidos fins, que Carlos Eduardo Lima') && md3.body.texto.includes('das 13:50 às 15:20')
            && await cod({ tipo: 'comparecimento', protocolo: mdOk.protocol }) === 'JA_EMITIDO'
            && await cod({ tipo: 'comparecimento', protocolo: mdEx.protocol, entrada: '15:00', saida: '14:00' }) === 'PERIODO_INVALIDO', md3.body);
      const mdPr = await fetch(`${BASE}/api/v1/medical-documents/${md1.body.id}/print`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
      const mdPh = await mdPr.text();
      check('impressão: nome e CRM do médico, código e endereço de conferência, sem script', mdPr.status === 200 && mdPh.includes('Dra. Atestado E2E') && mdPh.includes('CRM-SP 123456')
            && mdPh.includes(md1.body.verificacao) && mdPh.includes(`/verificar/${md1.body.verificacao}`) && !mdPh.includes('<script'));
      const mdV = async (c: string) => { const r = await fetch(`${BASE}/verificar/${c}`); return { status: r.status, html: await r.text() }; };
      const mdV1 = await mdV(md1.body.verificacao);
      check('conferência pública: válido, nome abreviado, médico e afastamento, sem CID nem texto completo', mdV1.status === 200 && mdV1.html.includes('Documento válido')
            && mdV1.html.includes('Joana B. de S. L.') && !mdV1.html.includes('Joana Beatriz') && mdV1.html.includes('CRM-SP 123456') && mdV1.html.includes('3 dias')
            && !mdV1.html.includes('C50') && !mdV1.html.includes('Atesto') && !mdV1.html.includes('<script'), mdV1.html.slice(0, 400));
      check('conferência aceita minúsculas e sem hífen, e pelo formulário; código inexistente → 404',
            (await mdV(md1.body.verificacao.replace('-', '').toLowerCase())).status === 200 && (await fetch(`${BASE}/verificar?c=${md2.body.verificacao}`)).status === 200
            && (await mdV('ZZZZZ-ZZZZZ')).status === 404 && (await mdV('0')).status === 404 && (await fetch(`${BASE}/verificar`)).status === 200);
      const mdGat = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
        await c.query(`UPDATE medical_documents SET content = content || ' (alterado)' WHERE id = $1`, [md1.body.id]); return 'alterou'; }
        catch (e: any) { return String(e.message); } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); } })();
      check('documento emitido não muda (gatilho)', mdGat.includes('não pode ser alterado'), mdGat);
      // portal: o paciente vê e abre os seus
      const mdLk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'ATE-E2E-A', enviar_link: false })).body.link as string;
      const mdOkL = await fetch(`${BASE}/portal/l/${mdLk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: 'nascimento=1990-08-15', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const mdCk = `lsportal=${(mdOkL.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      const mdHome = await (await fetch(`${BASE}/portal/`, { headers: { cookie: mdCk } })).text();
      const mdPa = await fetch(`${BASE}/portal/atestado/${md1.body.id}`, { headers: { cookie: mdCk } });
      check('portal: lista atestado e declarações e abre o impresso do próprio paciente', mdHome.includes('Atestados e declarações') && mdHome.includes(md1.body.codigo)
            && mdHome.includes(md3.body.codigo) && mdPa.status === 200 && (await mdPa.text()).includes('Atesto, para os devidos fins')
            && (await fetch(`${BASE}/portal/atestado/${crypto.randomUUID()}`, { headers: { cookie: mdCk } })).status === 404);
      const mdC = (id: string, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/medical-documents/${id}/cancel`, { motivo: 'Emitido com dias errados' });
      const mdC1 = await mdC(md1.body.id);
      check('cancelar: faturamento 403; recepção cancela; de novo → 409; conferência mostra cancelado e o portal deixa de listar',
            (await mdC(md2.body.id, 'faturamento')).status === 403 && mdC1.status === 200 && mdC1.body.situacao === 'cancelado' && (await mdC(md1.body.id)).body?.erro?.codigo === 'JA_CANCELADO'
            && (await mdV(md1.body.verificacao)).html.includes('Documento cancelado') && !(await (await fetch(`${BASE}/portal/`, { headers: { cookie: mdCk } })).text()).includes(md1.body.codigo)
            && (await fetch(`${BASE}/portal/atestado/${md1.body.id}`, { headers: { cookie: mdCk } })).status === 404, mdC1.body);
      const md4 = await mdEm(atb(mdOk.protocol, { dias: 2 }));
      const mdL = (await call('faturamento', 'GET', `/api/v1/medical-documents?protocolo=${mdOk.protocol}`)).body;
      check('depois de cancelar, emite outro; lista por protocolo, tipo e busca (prontuário ou protocolo)', md4.status === 201 && md4.body.texto.includes('2 (dois) dias') && !md4.body.cid
            && mdL?.documentos?.length === 4 && (await call('recepcao', 'GET', `/api/v1/medical-documents?prontuario=ATE-E2E-A&tipo=atestado`)).body?.documentos?.length === 2
            && (await call('recepcao', 'GET', `/api/v1/medical-documents?busca=${mdOk.protocol.toLowerCase()}`)).body?.documentos?.length === 4
            && (await call('recepcao', 'GET', `/api/v1/medical-documents?busca=ATE-E2E-A`)).body?.documentos?.length === 5, mdL);
      const mdAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'medical_document'`)).map((e: any) => e.action);
      const mdRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT count(*)::int AS n FROM medical_documents`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (emissão e cancelamento) e isolamento (RLS)', ['emissao', 'cancelamento'].every((x) => mdAud.includes(x)) && mdRls === 0, { mdAud, mdRls });
    })();
    await (async () => {
      section('98zp. Receituário ambulatorial: simples, controle especial (2 vias, 30 dias, até 60 dias, endereços) e antimicrobiano (2 vias, 10 dias), prazo, verificação e portal');
      const rxA = await ptPac('Renata Cristina Moraes', '+5511988887761', 'REC-E2E-A', '1983-03-21');
      const [rxMed] = await q1(`INSERT INTO professionals (tenant_id, name, kind, council) VALUES ($1, 'Dr. Receita E2E', 'medico', 'CRM-SP 654321') RETURNING id`, [T1]);
      const [rxSemCrm] = await q1(`INSERT INTO professionals (tenant_id, name, kind) VALUES ($1, 'Dra. Receita Sem CRM', 'medico') RETURNING id`, [T1]);
      const rxAg = async (prof: string | null, status: string, diasAtras: number) => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), 'consulta', 'retorno', $2, $3, $4, $5, $6, ($7::date + time '10:00') AT TIME ZONE 'America/Sao_Paulo',
                 ($7::date + time '10:30') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
        [T1, status, rxA, ONCP, prof, hnSala.id, addD(crHoje, -diasAtras)]))[0] as { id: string; protocol: string };
      const rxOk = await rxAg(rxMed.id, 'realizado', 0);
      const rxOntem = await rxAg(rxMed.id, 'realizado', 1);
      const rxVelho = await rxAg(rxMed.id, 'realizado', 3);
      const rxAgd = await rxAg(rxMed.id, 'agendado', 0);
      const rxSem = await rxAg(rxSemCrm.id, 'realizado', 0);
      const rxSemMed = await rxAg(null, 'realizado', 0);
      const it = (extra: any = {}) => ({ medicamento: 'Ondansetrona 8 mg comprimido', quantidade: '10 comprimidos', posologia: '1 comprimido de 8 em 8 horas se náusea', ...extra });
      const rxEm = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/prescriptions', b);
      const rxCod = async (b: any) => (await rxEm(b)).body?.erro?.codigo;
      const simp = (protocolo: string, itens = [it()]) => ({ tipo: 'simples', protocolo, itens });
      check('permissões (farmácia e faturamento 403); atendimento não realizado; sem médico; sem CRM; mais de 1 dia depois → 422',
            (await rxEm(simp(rxOk.protocol), 'farmacia')).status === 403 && (await rxEm(simp(rxOk.protocol), 'faturamento')).status === 403
            && await rxCod(simp(rxAgd.protocol)) === 'ATENDIMENTO_NAO_REALIZADO' && await rxCod(simp(rxSemMed.protocol)) === 'SEM_MEDICO'
            && await rxCod(simp(rxSem.protocol)) === 'SEM_CONSELHO' && await rxCod(simp(rxVelho.protocol)) === 'FORA_DO_PRAZO'
            && (await rxEm({ ...simp(rxOk.protocol), itens: [] })).status === 400);
      const rx1 = await rxEm(simp(rxOntem.protocol, [it(), it({ medicamento: 'Dipirona 500 mg', quantidade: '20 comprimidos', posologia: '1 comprimido até de 6 em 6 horas se dor', duracao_dias: 5 })]));
      check('receita simples (no dia seguinte ao atendimento): médico e CRM congelados, sem validade, código de verificação', rx1.status === 201
            && /^REC-\d{4}-\d{6}$/.test(rx1.body.codigo) && rx1.body.tipo === 'simples' && rx1.body.validade === null && rx1.body.medico.conselho === 'CRM-SP 654321'
            && rx1.body.itens.length === 2 && rx1.body.itens[1].duracao_dias === 5 && rx1.body.situacao === 'valida' && /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/.test(rx1.body.verificacao), rx1.body);
      const ce = (extra: any = {}) => ({ tipo: 'controle_especial', protocolo: rxOk.protocol, confirma_listas_c: true, endereco_paciente: 'Rua das Acácias, 120, Jardim Paulista, São Paulo/SP',
        itens: [it({ medicamento: 'Sertralina 50 mg comprimido', quantidade: '30 comprimidos', posologia: '1 comprimido pela manhã', duracao_dias: 30 })], ...extra });
      check('controle especial: sem confirmar listas C, sem endereço do paciente, sem dados do hospital, sem duração ou acima de 60 dias → 422',
            await rxCod(ce({ confirma_listas_c: false })) === 'CONFIRME_LISTA_C' && await rxCod(ce({ endereco_paciente: undefined })) === 'SEM_ENDERECO_PACIENTE'
            && await rxCod(ce()) === 'SEM_DADOS_DO_HOSPITAL');
      const rxCfgF = await call('recepcao', 'PUT', '/api/v1/prescriptions/config', { endereco: 'Av. Brasil, 1000, Centro', cidade_uf: 'São Paulo/SP' });
      const rxCfg = await call('admin', 'PUT', '/api/v1/prescriptions/config', { endereco: 'Av. Brasil, 1000, Centro', cidade_uf: 'São Paulo/SP', telefone: '(11) 3000-0000' });
      check('dados do emitente: só o admin grava; cidade/UF validada', rxCfgF.status === 403 && rxCfg.status === 200 && rxCfg.body.emitente.cidade_uf === 'São Paulo/SP'
            && (await call('admin', 'PUT', '/api/v1/prescriptions/config', { endereco: 'Av. Brasil, 1000', cidade_uf: 'São Paulo' })).status === 400
            && await rxCod(ce({ itens: [it({ duracao_dias: 61 })] })) === 'TRATAMENTO_ACIMA_DO_LIMITE' && await rxCod(ce({ itens: [it()] })) === 'TRATAMENTO_ACIMA_DO_LIMITE');
      const rx2 = await rxEm(ce());
      const rxHoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      check('controle especial emitido: validade de 30 dias, endereços do emitente e do paciente', rx2.status === 201 && rx2.body.validade === addD(rxHoje, 30)
            && rx2.body.emitente?.endereco === 'Av. Brasil, 1000, Centro' && rx2.body.paciente.endereco.startsWith('Rua das Acácias'), rx2.body);
      const rxPr = async (id: string) => (await fetch(`${BASE}/api/v1/prescriptions/${id}/print`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } })).text();
      const rx2h = await rxPr(rx2.body.id), rx1h = await rxPr(rx1.body.id);
      check('impressão: controle especial em 2 vias (farmácia e paciente) com comprador e fornecedor; simples em 1 via; sem script',
            rx2h.includes('1ª via: farmácia (retida)') && rx2h.includes('2ª via: paciente') && (rx2h.match(/Identificação do comprador/g) ?? []).length === 2
            && rx2h.includes('Uso oral: 1 comprimido pela manhã (por 30 dias)') && rx2h.includes('Av. Brasil, 1000') && rx2h.includes('CRM-SP 654321')
            && !rx1h.includes('1ª via') && rx1h.includes('Ondansetrona') && !rx1h.includes('<script') && !rx2h.includes('<script'));
      check('antimicrobiano: sem duração → 422; emitido com validade de 10 dias e 2 vias (paciente e farmácia) com a dispensação',
            await rxCod({ tipo: 'antimicrobiano', protocolo: rxOk.protocol, itens: [it({ medicamento: 'Amoxicilina 500 mg' })] }) === 'SEM_DURACAO'
            && await (async () => { const r = await rxEm({ tipo: 'antimicrobiano', protocolo: rxOk.protocol, itens: [it({ medicamento: 'Amoxicilina 500 mg cápsula', quantidade: '21 cápsulas', posologia: '1 cápsula de 8 em 8 horas', duracao_dias: 7 })] });
              const h = await rxPr(r.body.id);
              return r.status === 201 && r.body.validade === addD(rxHoje, 10) && h.includes('1ª via: paciente') && h.includes('2ª via: farmácia (retida)') && h.includes('Dispensação'); })());
      const rxV = async (c: string) => { const r = await fetch(`${BASE}/verificar/${c}`); return { status: r.status, html: await r.text() }; };
      const rxV2 = await rxV(rx2.body.verificacao.replace('-', '').toLowerCase());
      check('conferência pública da receita: válida, validade, itens e quantidades, paciente abreviado, sem endereço', rxV2.status === 200 && rxV2.html.includes('Receita válida')
            && rxV2.html.includes('Sertralina 50 mg comprimido') && rxV2.html.includes('30 comprimidos') && rxV2.html.includes('Renata C. M.')
            && !rxV2.html.includes('Renata Cristina') && !rxV2.html.includes('Acácias') && rxV2.html.includes(addD(rxHoje, 30).split('-').reverse().join('/')), rxV2.html.slice(0, 300));
      const rxGat = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
        await c.query(`UPDATE outpatient_prescriptions SET items = '[{"medicamento":"Outro","quantidade":"90","posologia":"xxx"}]' WHERE id = $1`, [rx2.body.id]); return 'alterou'; }
        catch (e: any) { return String(e.message); } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); } })();
      check('receita emitida não muda (gatilho)', rxGat.includes('não pode ser alterada'), rxGat);
      const rxLk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'REC-E2E-A', enviar_link: false })).body.link as string;
      const rxOkL = await fetch(`${BASE}/portal/l/${rxLk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: 'nascimento=1983-03-21', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const rxCk = `lsportal=${(rxOkL.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      const rxHome = await (await fetch(`${BASE}/portal/`, { headers: { cookie: rxCk } })).text();
      const rxPa = await fetch(`${BASE}/portal/receita/${rx2.body.id}`, { headers: { cookie: rxCk } });
      check('portal: lista as receitas e abre a impressão das duas vias', rxHome.includes('Receitas (12 meses)') && rxHome.includes(rx1.body.codigo) && rxHome.includes(rx2.body.codigo)
            && rxPa.status === 200 && (await rxPa.text()).includes('2ª via: paciente') && (await fetch(`${BASE}/portal/receita/${crypto.randomUUID()}`, { headers: { cookie: rxCk } })).status === 404);
      const rxC = (id: string, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/prescriptions/${id}/cancel`, { motivo: 'Dose prescrita errada' });
      const rxC1 = await rxC(rx1.body.id);
      check('cancelar: faturamento 403; recepção cancela; de novo → 409; conferência e portal refletem', (await rxC(rx2.body.id, 'faturamento')).status === 403
            && rxC1.body?.situacao === 'cancelada' && (await rxC(rx1.body.id)).body?.erro?.codigo === 'JA_CANCELADA' && (await rxV(rx1.body.verificacao)).html.includes('Receita cancelada')
            && !(await (await fetch(`${BASE}/portal/`, { headers: { cookie: rxCk } })).text()).includes(rx1.body.codigo), rxC1.body);
      const rxL = (await call('faturamento', 'GET', `/api/v1/prescriptions?busca=rec-e2e-a`)).body;
      check('lista por prontuário, protocolo, código e tipo', rxL?.receitas?.length === 3 && (await call('recepcao', 'GET', `/api/v1/prescriptions?busca=${rx2.body.codigo}`)).body?.receitas?.length === 1
            && (await call('recepcao', 'GET', `/api/v1/prescriptions?busca=${rxOk.protocol}&tipo=antimicrobiano`)).body?.receitas?.length === 1, rxL?.receitas?.length);
      const rxAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'prescription'`)).map((e: any) => e.action);
      const rxRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT (SELECT count(*) FROM outpatient_prescriptions)::int + (SELECT count(*) FROM tenant_prescription)::int AS n`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (emissão e cancelamento) e isolamento (RLS)', ['emissao', 'cancelamento'].every((x) => rxAud.includes(x)) && rxRls === 0, { rxAud, rxRls });
    })();

    await (async () => {
      section('98zq. Retorno programado: registro no atendimento, situação pela agenda, aviso e busca ativa pelo WhatsApp (8h–20h), portal');
      const fuA = await ptPac('Lucas Retorno Ferreira', '+5511988887771', 'RET-E2E-A', '1979-08-14');
      const fuB = await ptPac('Beatriz Retorno Lima', null, 'RET-E2E-B', '1990-02-02');
      const [fuMed] = await q1(`INSERT INTO professionals (tenant_id, name, kind, council) VALUES ($1, 'Dra. Retorno E2E', 'medico', 'CRM-SP 777001') RETURNING id`, [T1]);
      const fuAg = async (pac: string, proc: string, status: string, dia: string, hora = '10:00') => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), 'consulta', 'retorno', $2, $3, $4, $5, $6, ($7::date + $8::time) AT TIME ZONE 'America/Sao_Paulo',
                 ($7::date + $8::time + interval '30 minutes') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
        [T1, status, pac, proc, fuMed.id, hnSala.id, dia, hora]))[0] as { id: string; protocol: string };
      const fuHoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const fuOrig = await fuAg(fuA, ONCP, 'realizado', fuHoje);
      const fuOrigB = await fuAg(fuB, ONCP, 'realizado', fuHoje);
      const fuAgd = await fuAg(fuA, ONCP, 'agendado', addD(fuHoje, 3));
      const fuVelho = await fuAg(fuA, ONCP, 'realizado', addD(fuHoje, -31));
      const fuP = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/follow-ups', b);
      const fuCod = async (b: any) => (await fuP(b)).body?.erro?.codigo;
      check('permissões (farmácia e faturamento 403); atendimento não realizado; mais de 30 dias depois; dias e data juntos ou nenhum → 400; data de hoje → 422',
            (await fuP({ protocolo: fuOrig.protocol, dias: 30 }, 'farmacia')).status === 403 && (await fuP({ protocolo: fuOrig.protocol, dias: 30 }, 'faturamento')).status === 403
            && await fuCod({ protocolo: fuAgd.protocol, dias: 30 }) === 'ATENDIMENTO_NAO_REALIZADO' && await fuCod({ protocolo: fuVelho.protocol, dias: 30 }) === 'FORA_DO_PRAZO'
            && (await fuP({ protocolo: fuOrig.protocol, dias: 30, data: addD(fuHoje, 30) })).status === 400 && (await fuP({ protocolo: fuOrig.protocol })).status === 400
            && await fuCod({ protocolo: fuOrig.protocol, data: fuHoje }) === 'DATA_INVALIDA');
      const fu1 = await fuP({ protocolo: fuOrig.protocol, dias: 30, procedimento_id: ONCRT, tolerancia_dias: 7, observacao: 'Trazer exames de imagem' });
      check('retorno registrado: procedimento escolhido, profissional do atendimento, data e limite, pendente', fu1.status === 201 && fu1.body.situacao === 'pendente'
            && fu1.body.procedimento.id === ONCRT && fu1.body.procedimento.portal === true && fu1.body.profissional?.id === fuMed.id
            && fu1.body.data_prevista === addD(fuHoje, 30) && fu1.body.limite === addD(fuHoje, 37) && fu1.body.dias_para_data === 30
            && fu1.body.origem.protocolo === fuOrig.protocol && fu1.body.avisos.length === 0, fu1.body);
      check('o mesmo retorno de novo → 409', await fuCod({ protocolo: fuOrig.protocol, dias: 20, procedimento_id: ONCRT }) === 'RETORNO_JA_REGISTRADO');
      const fu2 = await fuP({ protocolo: fuOrigB.protocol, data: addD(fuHoje, 15), profissional_id: null });
      check('paciente sem WhatsApp: aviso na resposta; procedimento padrão (a consulta de retorno da especialidade); qualquer profissional', fu2.status === 201 && fu2.body.procedimento.id === ONCRT
            && fu2.body.profissional === null && fu2.body.avisos.some((a: string) => a.includes('sem WhatsApp')), fu2.body);

      // aviso e busca ativa: transação própria (desfeita), para o worker em segundo plano não interferir
      const fuTx = async (fn: (c: any) => Promise<any>) => {
        const c = new (await import('pg')).default.Client({ connectionString: process.env.WORKER_DATABASE_URL });   // papel do worker (BYPASSRLS)
        await c.connect();
        try { await c.query('BEGIN'); return await fn(c); } finally { await c.query('ROLLBACK').catch(() => {}); await c.end(); } };
      const enq = async (c: any, hora: string) => (await c.query(`SELECT enqueue_follow_up_reminders(($1::date + $2::time) AT TIME ZONE 'America/Sao_Paulo') AS n`, [fuHoje, hora])).rows[0].n;
      const outFu = async (c: any) => (await c.query(`SELECT payload FROM webhook_outbox WHERE event_type = 'follow_up.due' AND payload->'retorno'->>'id' = $1 ORDER BY id`, [fu1.body.id])).rows.map((r: any) => r.payload);
      const fuAviso = await fuTx(async (c) => {
        await c.query(`UPDATE follow_ups SET due_date = $2 WHERE id = $1`, [fu1.body.id, addD(fuHoje, 5)]);
        const noite = await enq(c, '03:00'), dia1 = await enq(c, '12:00'), dia2 = await enq(c, '12:30');
        return { noite, dia1, dia2, out: await outFu(c) };
      });
      const av = fuAviso.out[0];
      check('aviso: 5 dias antes sai uma vez, só de dia; mensagem com o profissional e a data, sem o procedimento',
            fuAviso.noite === 0 && fuAviso.dia1 === 1 && fuAviso.dia2 === 0 && fuAviso.out.length === 1 && av.retorno.etapa === 'aviso'
            && av.paciente.telefone === '+5511988887771' && av.mensagem_whatsapp.includes('Dra. Retorno E2E') && av.mensagem_whatsapp.includes(addD(fuHoje, 5).split('-').reverse().join('/'))
            && !/Oncologia|Retorno - /.test(av.mensagem_whatsapp), fuAviso);
      const fuAtraso = await fuTx(async (c) => {
        await c.query(`UPDATE follow_ups SET due_date = $2 WHERE id = $1`, [fu1.body.id, addD(fuHoje, -10)]);
        const n1 = await enq(c, '12:00'), n2 = await enq(c, '13:00');
        const { rows: [f] } = await c.query(`SELECT notified_at, recalled_at FROM follow_ups WHERE id = $1`, [fu1.body.id]);
        return { n1, n2, f, out: await outFu(c) };
      });
      check('busca ativa: passou da tolerância sem agendar → mensagem de atraso uma vez', fuAtraso.n1 === 1 && fuAtraso.n2 === 0 && !!fuAtraso.f.recalled_at
            && fuAtraso.out.length === 1 && fuAtraso.out[0].retorno.etapa === 'atraso' && fuAtraso.out[0].mensagem_whatsapp.includes('ainda não foi agendado'), fuAtraso);
      const fuJaAg = await fuTx(async (c) => {
        await c.query(`UPDATE follow_ups SET due_date = $2 WHERE id = $1`, [fu1.body.id, addD(fuHoje, 5)]);
        await c.query(`UPDATE appointments SET procedure_id = $2 WHERE id = $1`, [fuAgd.id, ONCRT]);
        return enq(c, '12:00');
      });
      check('com o retorno já agendado, não sai aviso', fuJaAg === 0, fuJaAg);

      // portal: o retorno pendente aparece com o link para marcar
      const fuLk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'RET-E2E-A', enviar_link: false })).body.link as string;
      const fuOkL = await fetch(`${BASE}/portal/l/${fuLk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: 'nascimento=1979-08-14', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const fuCk = `lsportal=${(fuOkL.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      const fuHome = await (await fetch(`${BASE}/portal/`, { headers: { cookie: fuCk } })).text();
      check('portal: retorno pendente com o profissional, a data e o link para marcar', fuHome.includes('<h2>Retornos</h2>') && fuHome.includes('Retorno com Dra. Retorno E2E')
            && fuHome.includes(`/portal/marcar?proc=${ONCRT}&amp;de=${addD(fuHoje, 23)}`) && fuHome.includes(addD(fuHoje, 30).split('-').reverse().join('/')), fuHome.slice(0, 200));

      // situação pela agenda: agendado → cancelado volta a pendente → realizado
      const fuGet = async (id: string) => (await call('faturamento', 'GET', `/api/v1/follow-ups/${id}`)).body;
      const fuR = await fuAg(fuA, ONCRT, 'agendado', addD(fuHoje, 28));
      const s1 = await fuGet(fu1.body.id);
      await q1(`UPDATE appointments SET status = 'cancelado', cancel_reason = 'e2e' WHERE id = $1`, [fuR.id]);
      const s2 = await fuGet(fu1.body.id);
      const fuFeito = await fuAg(fuA, ONCRT, 'realizado', fuHoje, '15:00');
      const s3 = await fuGet(fu1.body.id);
      check('situação vem da agenda: agendado (com o protocolo) → cancelado volta a pendente → realizado', s1.situacao === 'agendado' && s1.agendamento?.protocolo === fuR.protocol
            && s2.situacao === 'pendente' && s2.agendamento === null && s3.situacao === 'realizado' && s3.agendamento?.protocolo === fuFeito.protocol, { s1: s1.situacao, s2: s2.situacao, s3: s3.situacao });
      const fuHome2 = await (await fetch(`${BASE}/portal/`, { headers: { cookie: fuCk } })).text();
      check('portal: retorno realizado sai da lista', !fuHome2.includes('<h2>Retornos</h2>'));

      // atrasado, lista e reprogramação
      await q1(`UPDATE follow_ups SET due_date = $2, notified_at = now(), recalled_at = now() WHERE id = $1`, [fu2.body.id, addD(fuHoje, -10)]);
      const fuL = (await call('faturamento', 'GET', '/api/v1/follow-ups?situacao=atrasado')).body;
      const fuLA = (await call('recepcao', 'GET', '/api/v1/follow-ups?busca=ret-e2e-a')).body;
      check('lista: atrasado no filtro e na contagem; busca por prontuário', fuL.retornos.some((r: any) => r.id === fu2.body.id) && fuL.contagem.atrasado >= 1
            && fuLA.retornos.length === 1 && fuLA.retornos[0].situacao === 'realizado'
            && (await call('recepcao', 'GET', '/api/v1/follow-ups?situacao=abertos&busca=RET-E2E-B')).body.retornos.length === 1, fuL.contagem);
      const fuE = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'PATCH', `/api/v1/follow-ups/${fu2.body.id}`, b);
      const fuE1 = await fuE({ data: addD(fuHoje, 12), tolerancia_dias: 3 });
      check('reprogramar: faturamento 403; data passada 422; nova data volta a pendente e zera os avisos', (await fuE({ data: addD(fuHoje, 12) }, 'faturamento')).status === 403
            && (await fuE({ data: addD(fuHoje, -1) })).body?.erro?.codigo === 'DATA_INVALIDA' && fuE1.status === 200 && fuE1.body.situacao === 'pendente'
            && fuE1.body.data_prevista === addD(fuHoje, 12) && fuE1.body.tolerancia_dias === 3 && fuE1.body.avisado_em === null && fuE1.body.busca_ativa_em === null, fuE1.body);
      const fuC = (k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/follow-ups/${fu2.body.id}/cancel`, { motivo: 'Paciente seguirá em outro serviço' });
      const fuC1 = await fuC();
      check('cancelar: faturamento 403; recepção cancela; de novo → 409; reprogramar cancelado → 409', (await fuC('faturamento')).status === 403
            && fuC1.body?.situacao === 'cancelado' && (await fuC()).body?.erro?.codigo === 'JA_CANCELADO'
            && (await fuE({ tolerancia_dias: 5 })).body?.erro?.codigo === 'RETORNO_CANCELADO', fuC1.body);
      const fuAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'follow_up'`)).map((e: any) => e.action);
      const fuRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT count(*)::int AS n FROM follow_ups`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (inclusão, alteração e cancelamento) e isolamento (RLS)', ['inclusao', 'alteracao', 'cancelamento'].every((x) => fuAud.includes(x)) && fuRls === 0, { fuAud, fuRls });
    })();

    await (async () => {
      section('98zr. Painel de chamada: senha na chegada, prioridade legal (80+, 60+, gestante), próximo da sala, ausente, início do atendimento, TV e portal');
      const qcHoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const [qcSala1] = await q1(`SELECT id, name FROM rooms WHERE id = $1`, [hnSala.id]);
      const [qcSala2] = await q1(`SELECT id, name FROM rooms WHERE tenant_id = $1 AND active AND id <> $2 ORDER BY name LIMIT 1`, [T1, hnSala.id]);
      const ano = Number(qcHoje.slice(0, 4));
      const qc80 = await ptPac('Antonio Chamada Pereira', '+5511988887781', 'QC-E2E-80', `${ano - 82}-01-10`);
      const qc65 = await ptPac('Helena Chamada Souza', '+5511988887782', 'QC-E2E-65', `${ano - 65}-01-10`);
      const qcAd = await ptPac('Paulo Chamada Nunes', '+5511988887783', 'QC-E2E-AD', `${ano - 30}-01-10`);
      const qcGe = await ptPac('Carla Chamada Dias', '+5511988887784', 'QC-E2E-GE', `${ano - 28}-01-10`);
      const qcAg = async (pac: string, hora: string, status = 'agendado', dia = qcHoje) => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, room_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), 'consulta', 'retorno', $2, $3, $4, $5, ($6::date + $7::time) AT TIME ZONE 'America/Sao_Paulo',
                 ($6::date + $7::time + interval '20 minutes') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
        [T1, status, pac, ONCRT, hnSala.id, dia, hora]))[0] as { id: string; protocol: string };
      const aAd = await qcAg(qcAd, '09:00'), a80 = await qcAg(qc80, '11:00'), a65 = await qcAg(qc65, '10:00'), aGe = await qcAg(qcGe, '10:30');
      const aAmanha = await qcAg(qcAd, '09:00', 'agendado', addD(qcHoje, 1)), aFeito = await qcAg(qcAd, '08:00', 'realizado');
      const ck = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/queue/tickets', b);
      check('chegada: faturamento 403; agendamento de outro dia ou já realizado → 422', (await ck({ protocolo: aAd.protocol }, 'faturamento')).status === 403
            && (await ck({ protocolo: aAmanha.protocol })).body?.erro?.codigo === 'NAO_E_HOJE' && (await ck({ protocolo: aFeito.protocol })).body?.erro?.codigo === 'AGENDAMENTO_INATIVO');
      const tAd = (await ck({ protocolo: aAd.protocol })).body, t80 = (await ck({ protocolo: a80.protocol })).body;
      const t65 = (await ck({ protocolo: a65.protocol })).body, tGe = (await ck({ protocolo: aGe.protocol, prioridade: 'gestante' })).body;
      check('senhas: N para o adulto; P com prioridade 2 para 80+ e 1 para 60+ (pela data de nascimento) e gestante (marcada)', /^N\d{3}$/.test(tAd.senha)
            && tAd.prioridade === 0 && /^P\d{3}$/.test(t80.senha) && t80.prioridade === 2 && t80.motivo_prioridade === 'idoso_80'
            && t65.prioridade === 1 && t65.motivo_prioridade === 'idoso_60' && tGe.motivo_prioridade === 'gestante' && tAd.situacao === 'aguardando'
            && Number(t80.senha.slice(1)) === Number(tAd.senha.slice(1)) + 1, { tAd, t80: t80.senha });
      check('a mesma chegada de novo → 409', (await ck({ protocolo: aAd.protocol })).body?.erro?.codigo === 'JA_TEM_SENHA');
      const nx = (k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/queue/next', { sala_id: hnSala.id });
      const c1 = (await nx()).body, c2 = (await nx('farmacia')).body, c3 = (await nx()).body;
      check('próximo da sala: 80+ primeiro, depois os prioritários pelo horário marcado (60+ às 10h, gestante às 10h30); faturamento 403',
            c1.id === t80.id && c2.id === t65.id && c3.id === tGe.id && c1.situacao === 'chamado' && c1.chamada.sala === qcSala1.name && c1.chamada.vezes === 1
            && (await nx('faturamento')).status === 403, [c1.senha, c2.senha, c3.senha]);
      const tv = (await call('recepcao', 'POST', `/api/v1/queue/tickets/${t80.id}/call`, {})).body;
      const aus = (await call('recepcao', 'POST', `/api/v1/queue/tickets/${t80.id}/absent`, {})).body;
      const vol = (await call('recepcao', 'POST', `/api/v1/queue/tickets/${t80.id}/requeue`, {})).body;
      const out2 = (await call('recepcao', 'POST', `/api/v1/queue/tickets/${t80.id}/call`, { sala_id: qcSala2.id })).body;
      check('rechamar conta as vezes; não apareceu → ausente; volta à fila; chamar para outra sala', tv.chamada.vezes === 2 && aus.situacao === 'ausente'
            && vol.situacao === 'aguardando' && out2.situacao === 'chamado' && out2.chamada.sala === qcSala2.name && out2.chamada.vezes === 3);
      const ini = await call('recepcao', 'POST', `/api/v1/queue/tickets/${t65.id}/start`, {});
      const ag65 = (await call('recepcao', 'GET', `/api/v1/appointments/${a65.id}`)).body;
      check('iniciar atendimento: senha em atendimento e o agendamento também; de novo → 409', ini.status === 200 && ini.body.situacao === 'em_atendimento'
            && ag65.status === 'em_atendimento' && (await call('recepcao', 'POST', `/api/v1/queue/tickets/${t65.id}/start`, {})).status === 409, { ini: ini.body?.situacao, ag: ag65.status });
      const nxFim = (await nx()).body, nxVazio = await nx();
      check('o adulto por último; depois fila vazia → 404', nxFim.id === tAd.id && nxVazio.status === 404 && nxVazio.body?.erro?.codigo === 'FILA_VAZIA');
      const fl = (await call('faturamento', 'GET', '/api/v1/queue')).body, fl2 = (await call('recepcao', 'GET', `/api/v1/queue?sala_id=${qcSala2.id}`)).body;
      check('fila do dia: resumo e espera; filtro pela sala chamada', fl.senhas.length === 4 && fl.resumo.chamados === 3 && fl.resumo.em_atendimento === 1
            && fl.resumo.espera_media_min !== null && fl2.senhas.length === 1 && fl2.senhas[0].id === t80.id, fl.resumo);
      const cn = await call('recepcao', 'POST', `/api/v1/queue/tickets/${tGe.id}/cancel`, { motivo: 'Senha duplicada' });
      const tGe2 = await ck({ protocolo: aGe.protocol, prioridade: 'gestante' });
      check('cancelar a senha libera nova chegada para o agendamento', cn.body?.situacao === 'cancelado' && tGe2.status === 201 && tGe2.body.senha !== tGe.senha
            && (await call('farmacia', 'POST', `/api/v1/queue/tickets/${tAd.id}/cancel`, { motivo: 'x x x' })).status === 403);

      // TV
      const pn = (b: any, k: Parameters<typeof call>[0] = 'admin') => call(k, 'POST', '/api/v1/queue/panels', b);
      const p1 = await pn({ nome: 'TV da recepção' }), p2 = await pn({ nome: 'TV do 2º andar', salas: [qcSala2.id], mostrar_nome: true });
      const tvGet = async (link: string) => { const r = await fetch(`${BASE}/painel/${link.split('/painel/')[1]}`); return { status: r.status, html: await r.text() }; };
      const v1 = await tvGet(p1.body.link), v2 = await tvGet(p2.body.link);
      check('painel de TV: só o admin cria; mostra a senha e a sala, atualiza sozinho, sem script e sem nome', (await pn({ nome: 'X TV' }, 'recepcao')).status === 403
            && p1.status === 201 && v1.status === 200 && v1.html.includes('http-equiv="refresh"') && v1.html.includes(nxFim.senha) && v1.html.includes(qcSala1.name)
            && !v1.html.includes('Paulo') && !v1.html.includes('Antonio') && !v1.html.includes('QC-E2E') && !v1.html.includes('<script'), v1.html.slice(0, 300));
      check('painel só da outra sala, com nome: "Antonio P." e só a senha chamada para ela', v2.status === 200 && v2.html.includes(t80.senha) && v2.html.includes('Antonio P.')
            && !v2.html.includes(nxFim.senha) && !v2.html.includes('Pereira'), v2.html.slice(0, 300));
      const rv = await call('admin', 'POST', `/api/v1/queue/panels/${p1.body.id}/revoke`, {});
      check('revogado ou token inválido → 404; lista sem o token', rv.body?.revogado && (await tvGet(p1.body.link)).status === 404
            && (await fetch(`${BASE}/painel/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`)).status === 404
            && !JSON.stringify((await call('admin', 'GET', '/api/v1/queue/panels')).body).includes(p1.body.link.split('/painel/')[1]));

      // portal
      const qcLk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'QC-E2E-AD', enviar_link: false })).body.link as string;
      const qcOkL = await fetch(`${BASE}/portal/l/${qcLk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: `nascimento=${ano - 30}-01-10`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const qcCk = `lsportal=${(qcOkL.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      const qcHome = await (await fetch(`${BASE}/portal/`, { headers: { cookie: qcCk } })).text();
      check('portal: o paciente vê a senha de hoje e a sala', qcHome.includes('Sua senha de hoje') && qcHome.includes(tAd.senha) && qcHome.includes('dirija-se à sala'), qcHome.slice(0, 200));
      const qcAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity IN ('queue_ticket','call_panel')`)).map((e: any) => e.action);
      const qcRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT (SELECT count(*) FROM queue_tickets)::int + (SELECT count(*) FROM call_panels)::int AS n`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (chegada, chamada, rechamada, ausente, volta, início, cancelamento, painel) e isolamento (RLS)',
            ['chegada', 'chamada', 'rechamada', 'ausente', 'volta_a_fila', 'inicio', 'cancelamento', 'inclusao', 'revogacao'].every((x) => qcAud.includes(x)) && qcRls === 0, { qcAud, qcRls });
    })();

    await (async () => {
      section('98zs. Questionário pré-consulta: resposta pelo portal (30 dias antes), pela recepção, conferência com o prontuário e revisão que leva as alergias');
      const pvHoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }), pvDia = addD(pvHoje, 5);
      const pvA = await ptPac('Marina Questionário Rocha', '+5511988887801', 'PV-E2E-A', '1985-03-03');
      const pvB = await ptPac('Rafael Questionário Melo', null, 'PV-E2E-B', '1970-07-07');
      await q1(`INSERT INTO patient_allergies (tenant_id, patient_id, substance, category, reaction, severity, recorded_by) VALUES ($1, $2, 'Dipirona', 'medicamento', 'Urticária', 'moderada', 'e2e')`, [T1, pvA]);
      const pvAg = async (pac: string, dia: string, hora = '10:00') => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, room_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), 'consulta', 'retorno', 'agendado', $2, $3, $4, ($5::date + $6::time) AT TIME ZONE 'America/Sao_Paulo',
                 ($5::date + $6::time + interval '20 minutes') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
        [T1, pac, ONCRT, hnSala.id, dia, hora]))[0] as { id: string; protocol: string };
      const apA = await pvAg(pvA, pvDia), apLonge = await pvAg(pvA, addD(pvHoje, 40)), apB = await pvAg(pvB, pvDia, '11:00');

      // portal
      const pvLk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'PV-E2E-A', enviar_link: false })).body.link as string;
      const pvOkL = await fetch(`${BASE}/portal/l/${pvLk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: 'nascimento=1985-03-03', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const pvCk = `lsportal=${(pvOkL.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      const pvGet = async (id: string) => { const r = await fetch(`${BASE}/portal/questionario/${id}`, { headers: { cookie: pvCk } }); return { status: r.status, html: await r.text() }; };
      const pvHome = await (await fetch(`${BASE}/portal/`, { headers: { cookie: pvCk } })).text();
      check('portal: link do questionário só no agendamento dos próximos 30 dias', pvHome.includes(`/portal/questionario/${apA.id}`) && pvHome.includes('Responder o questionário pré-consulta')
            && !pvHome.includes(`/portal/questionario/${apLonge.id}`), pvHome.slice(0, 200));
      const f1 = await pvGet(apA.id);
      const pvCsrf = f1.html.match(/name="csrf" value="([0-9a-f]{32})"/)?.[1] ?? '';
      check('formulário sem script, com a declaração obrigatória', f1.status === 200 && !!pvCsrf && f1.html.includes('name="declaracao"') && !f1.html.includes('<script')
            && f1.html.includes('Pressão alta'), f1.html.slice(0, 200));
      const pvPost = async (id: string, campos: [string, string][]) => {
        const r = await fetch(`${BASE}/portal/questionario/${id}`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(campos).toString(),
          headers: { cookie: pvCk, 'content-type': 'application/x-www-form-urlencoded' } });
        return { status: r.status, location: r.headers.get('location'), html: await r.text() };
      };
      const base: [string, string][] = [['csrf', pvCsrf], ['queixa', 'Dor de cabeça há duas semanas'], ['medicamentos', 'Losartana 50 mg, 1 vez ao dia\nMetformina 850 mg, 2 vezes ao dia'],
        ['alergias', 'sim'], ['alergias_itens', 'Dipirona - placas na pele\nAmoxicilina - falta de ar\nCamarão'], ['doencas', 'hipertensao'], ['doencas', 'diabetes'],
        ['fuma', 'ex'], ['traz_exames', 'sim']];
      const semDecl = await pvPost(apA.id, base);
      const semItens = await pvPost(apA.id, [...base.filter(([k]) => k !== 'alergias_itens'), ['declaracao', 'sim']]);
      const csrfRuim = await pvPost(apA.id, [['csrf', 'x'.repeat(32)], ...base.slice(1), ['declaracao', 'sim']]);
      check('sem a declaração ou alergia "sim" sem dizer a que → 422 com o formulário preenchido; CSRF inválido → 403', semDecl.status === 422 && semDecl.html.includes('Marque a declaração')
            && semDecl.html.includes('Dor de cabeça há duas semanas') && semItens.status === 422 && semItens.html.includes('escreva a que') && csrfRuim.status === 403);
      const ok1 = await pvPost(apA.id, [...base, ['declaracao', 'sim']]);
      const ok2 = await pvPost(apA.id, [...base, ['observacoes', 'Estou em jejum de exames'], ['declaracao', 'sim']]);
      const [pvF] = await q1(`SELECT edits, answered_via, status, answers FROM pre_visit_forms WHERE appointment_id = $1`, [apA.id]);
      check('resposta e correção pelo portal: redireciona com aviso; uma correção contada', ok1.status === 303 && ok1.location === '/portal/?m=questionario' && ok2.status === 303
            && pvF.edits === 1 && pvF.answered_via === 'portal' && pvF.status === 'respondido' && pvF.answers.medicamentos.length === 2 && pvF.answers.alergias_itens.length === 3
            && pvF.answers.alergias_itens[1].reacao === 'falta de ar' && pvF.answers.observacoes === 'Estou em jejum de exames' && pvF.answers.doencas.join() === 'hipertensao,diabetes', pvF);
      const fLonge = await pvGet(apLonge.id), pLonge = await pvPost(apLonge.id, [...base, ['declaracao', 'sim']]), fB = await pvGet(apB.id);
      check('fora da janela de 30 dias → fechado (e o envio → 409); agendamento de outro paciente → 404', fLonge.status === 200 && fLonge.html.includes('Questionário fechado')
            && pLonge.status === 409 && fB.status === 404);

      // equipe: lista, conferência e resposta pela recepção
      const pvLista = async (sit = '') => (await call('faturamento', 'GET', `/api/v1/pre-visits?data=${pvDia}${sit ? `&situacao=${sit}` : ''}`)).body;
      const l1 = await pvLista(), l1A = l1.questionarios.find((x: any) => x.agendamento.id === apA.id), l1B = l1.questionarios.find((x: any) => x.agendamento.id === apB.id);
      const lAl = await pvLista('alerta');
      check('lista do dia: respondido com alerta de alergia fora do prontuário (Amoxicilina, Camarão; Dipirona já está), pendente sem resposta',
            l1A?.situacao === 'respondido' && l1A.respondido.via === 'portal' && l1A.respondido.edicoes === 1 && l1B?.situacao === 'pendente' && l1B.respostas === null
            && l1A.conferencia.alergias_novas.map((a: any) => `${a.indice}:${a.substancia}`).join() === '1:Amoxicilina,2:Camarão'
            && l1A.conferencia.alertas.some((a: string) => a.includes('fora do prontuário')) && l1.contagem.alerta >= 1 && l1.contagem.pendente >= 1
            && lAl.questionarios.some((x: any) => x.agendamento.id === apA.id) && !lAl.questionarios.some((x: any) => x.agendamento.id === apB.id), l1A?.conferencia);
      const pvPut = (id: string, b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'PUT', `/api/v1/pre-visits/${id}`, b);
      const rB = { queixa: 'Revisão de rotina', medicamentos: [], alergias: 'nao', alergias_itens: [], doencas: [] };
      const putB = await pvPut(apB.id, rB);
      check('pela recepção: faturamento e farmácia 403; "sim" sem alergias → 400; registrado como recepção', (await pvPut(apB.id, rB, 'faturamento')).status === 403
            && (await pvPut(apB.id, rB, 'farmacia')).status === 403 && (await pvPut(apB.id, { ...rB, alergias: 'sim' })).status === 400
            && putB.status === 200 && putB.body.situacao === 'respondido' && putB.body.respondido.via === 'recepcao' && putB.body.conferencia.alertas.length === 0, putB.body);

      // revisão
      const pvRev = (id: string, b: any, k: Parameters<typeof call>[0] = 'farmacia') => call(k, 'POST', `/api/v1/pre-visits/${id}/review`, b);
      check('revisão: faturamento 403; sem resposta → 409; "nega alergias" de quem disse sim → 422; posição inexistente → 422',
            (await pvRev(apA.id, {}, 'faturamento')).status === 403 && (await pvRev(apLonge.id, {})).body?.erro?.codigo === 'NAO_RESPONDIDO'
            && (await pvRev(apA.id, { nega_alergias: true })).body?.erro?.codigo === 'NEGA_ALERGIAS_INVALIDO'
            && (await pvRev(apA.id, { alergias: [{ indice: 5, categoria: 'outro', gravidade: 'leve' }] })).body?.erro?.codigo === 'ALERGIA_INEXISTENTE');
      const revA = await pvRev(apA.id, { nota: 'Conferido com a paciente', alergias: [{ indice: 0, categoria: 'medicamento', gravidade: 'moderada' },
        { indice: 1, categoria: 'medicamento', gravidade: 'anafilaxia' }, { indice: 2, categoria: 'alimento', gravidade: 'moderada' }] });
      const alA = await q1(`SELECT substance, category, severity, reaction FROM patient_allergies WHERE patient_id = $1 AND status = 'ativa' ORDER BY substance`, [pvA]);
      check('revisão leva as alergias ao prontuário (a já registrada é pulada); reação padrão quando o paciente não disse', revA.status === 200 && revA.body.situacao === 'revisado'
            && revA.body.alergias_registradas.join() === 'Amoxicilina,Camarão' && revA.body.alergias_ja_registradas.join() === 'Dipirona' && revA.body.revisao.nota === 'Conferido com a paciente'
            && revA.body.conferencia.alergias_novas.length === 0 && alA.length === 3 && alA.find((a: any) => a.substance === 'Amoxicilina')?.severity === 'anafilaxia'
            && alA.find((a: any) => a.substance === 'Camarão')?.reaction.includes('questionário pré-consulta'), { body: revA.body, alA });
      const revB = await pvRev(apB.id, { nega_alergias: true }, 'recepcao');
      const [pB] = await q1(`SELECT no_known_allergies FROM patients WHERE id = $1`, [pvB]);
      check('revisão de quem disse não ter alergia registra "nega alergias"; revisar de novo → 409', revB.status === 200 && pB.no_known_allergies === true
            && (await pvRev(apB.id, {})).body?.erro?.codigo === 'JA_REVISADO');

      // depois da revisão
      const pvHome2 = await (await fetch(`${BASE}/portal/`, { headers: { cookie: pvCk } })).text();
      const f2 = await pvGet(apA.id), p2 = await pvPost(apA.id, [...base, ['declaracao', 'sim']]);
      const trava = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
        try { await c.query(`UPDATE pre_visit_forms SET answers = '{"x":1}' WHERE appointment_id = $1`, [apA.id]); return 'alterou'; } catch (e: any) { return e.message as string; }
        finally { await c.query('ROLLBACK'); } } finally { c.release(); } })();
      check('revisado: portal mostra "conferido", não abre nem aceita correção; recepção → 409; o banco recusa alteração', pvHome2.includes('conferido pela equipe')
            && f2.html.includes('Questionário conferido') && p2.status === 409 && (await pvPut(apA.id, rB)).body?.erro?.codigo === 'JA_REVISADO'
            && trava.includes('revisado'), trava);
      const pvAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'pre_visit_form'`)).map((e: any) => e.action);
      const pvRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT count(*)::int AS n FROM pre_visit_forms`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (resposta, correção, revisão) e isolamento (RLS)', ['resposta', 'correcao', 'revisao'].every((x) => pvAud.includes(x)) && pvRls === 0, { pvAud, pvRls });
    })();

    await (async () => {
      section('98zt. Encaminhamento: interno (situação pela agenda, prazo pela prioridade) e externo (contrarreferência), conferência pública e portal');
      const ecHoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const HEMATO = '20000000-0000-4000-8000-000000000002', MASTO = '20000000-0000-4000-8000-000000000003', CIRONC = '20000000-0000-4000-8000-000000000004';
      const [ecHemProc] = await q1(`SELECT id FROM procedures WHERE specialty_id = $1 AND appointment_type = 'consulta' AND active ORDER BY name LIMIT 1`, [HEMATO]);
      const [ecMed] = await q1(`INSERT INTO professionals (tenant_id, name, kind, council) VALUES ($1, 'Dra. Encaminha E2E', 'medico', 'CRM-SP 777101') RETURNING id`, [T1]);
      const [ecSemCrm] = await q1(`INSERT INTO professionals (tenant_id, name, kind) VALUES ($1, 'Dr. Sem Conselho E2E', 'medico') RETURNING id`, [T1]);
      const ecA = await ptPac('Sandra Encaminhada Lopes', '+5511988887811', 'ENC-E2E-A', '1975-05-05');
      const ecB = await ptPac('Otávio Encaminhado Reis', null, 'ENC-E2E-B', '1960-06-06');
      const ecAg = async (pac: string, proc: string, status: string, dia: string, hora = '09:00', prof: string | null = ecMed.id) => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), 'consulta', 'retorno', $2, $3, $4, $5, $6, ($7::date + $8::time) AT TIME ZONE 'America/Sao_Paulo',
                 ($7::date + $8::time + interval '30 minutes') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
        [T1, status, pac, proc, prof, hnSala.id, dia, hora]))[0] as { id: string; protocol: string };
      const oA = await ecAg(ecA, ONCP, 'realizado', ecHoje), oB = await ecAg(ecB, ONCP, 'realizado', ecHoje, '10:00');
      const oAgd = await ecAg(ecA, ONCP, 'agendado', addD(ecHoje, 2)), oVelho = await ecAg(ecA, ONCP, 'realizado', addD(ecHoje, -3));
      const oSemCrm = await ecAg(ecB, ONCP, 'realizado', ecHoje, '11:00', ecSemCrm.id);
      const motivo = 'Anemia persistente a esclarecer, sem resposta ao ferro oral';
      const ecP = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/referrals', b);
      const ecCod = async (b: any) => (await ecP(b)).body?.erro?.codigo;
      const intA = { destino: 'interno', protocolo: oA.protocol, especialidade_id: HEMATO, prioridade: 'urgente', motivo, resumo_clinico: 'Hb 9,1 g/dL em 10/2026', cid: 'd50.9' };
      check('permissões (farmácia e faturamento 403); atendimento não realizado; fora do prazo; médico sem CRM; especialidade sem consulta; validação → 400',
            (await ecP(intA, 'farmacia')).status === 403 && (await ecP(intA, 'faturamento')).status === 403
            && await ecCod({ ...intA, protocolo: oAgd.protocol }) === 'ATENDIMENTO_NAO_REALIZADO' && await ecCod({ ...intA, protocolo: oVelho.protocol }) === 'FORA_DO_PRAZO'
            && await ecCod({ ...intA, protocolo: oSemCrm.protocol }) === 'SEM_CONSELHO' && await ecCod({ ...intA, especialidade_id: CIRONC }) === 'SEM_CONSULTA_NA_ESPECIALIDADE'
            && (await ecP({ ...intA, especialidade_id: undefined })).status === 400 && (await ecP({ ...intA, motivo: 'curto' })).status === 400
            && (await ecP({ ...intA, cid: 'XYZ' })).status === 400);
      const e1 = await ecP(intA);
      check('interno emitido: código ENC, médico do atendimento, consulta da especialidade, prazo de 2 dias (urgente), a agendar', e1.status === 201
            && /^ENC-\d{4}-\d{6}$/.test(e1.body.codigo) && e1.body.situacao === 'pendente' && e1.body.procedimento?.id === ecHemProc.id && e1.body.procedimento.portal === true
            && e1.body.medico.conselho === 'CRM-SP 777101' && e1.body.agendar_ate === addD(ecHoje, 2) && e1.body.cid === 'D50.9' && /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(e1.body.verificacao), e1.body);
      check('o mesmo encaminhamento interno em aberto → 409', await ecCod(intA) === 'JA_ENCAMINHADO');
      const e2 = await ecP({ destino: 'externo', protocolo: oA.protocol, especialidade: 'Cardiologia', servico: 'Ambulatório de Cardiologia do Hospital Regional', motivo: 'Sopro sistólico novo, avaliar valvopatia antes da quimioterapia', cid: 'R01.1' });
      check('externo emitido: sem prazo de agenda, aguardando a contrarreferência', e2.status === 201 && e2.body.situacao === 'emitido' && e2.body.agendar_ate === null
            && e2.body.procedimento === null && e2.body.servico.includes('Hospital Regional'), e2.body);

      // situação pela agenda
      const ecGet = async (id: string) => (await call('faturamento', 'GET', `/api/v1/referrals/${id}`)).body;
      const marcada = await ecAg(ecA, ecHemProc.id, 'agendado', addD(ecHoje, 5), '14:00', null);
      const s1 = await ecGet(e1.body.id);
      await q1(`UPDATE appointments SET status = 'cancelado', cancel_reason = 'e2e' WHERE id = $1`, [marcada.id]);
      const s2 = await ecGet(e1.body.id);
      check('situação vem da agenda: consulta da especialidade marcada → agendado; cancelada volta a "a agendar"',
            s1.situacao === 'agendado' && s1.agendamento?.protocolo === marcada.protocol && s2.situacao === 'pendente' && s2.agendamento === null, { s1: s1.situacao, s2: s2.situacao });
      // realizado: emitido há 3 dias (do atendimento de 3 dias atrás), consulta da mastologia ontem
      const [real] = await q1(`INSERT INTO referrals (tenant_id, code, patient_id, appointment_id, professional_id, professional_name, professional_council, destination,
          specialty_id, specialty_name, procedure_id, priority, reason, content_sha256, verification_code, issued_by, issued_at)
        SELECT $1, 'ENC-2026-900002', $2, $3, $4, 'Dra. Encaminha E2E', 'CRM-SP 777101', 'interno', $5, 'Mastologia', p.id, 'eletivo', 'Rastreamento de alto risco',
               repeat('b', 64), 'ENCREAL22Z', 'e2e', now() - interval '3 days'
          FROM procedures p WHERE p.specialty_id = $5 AND p.appointment_type = 'consulta' LIMIT 1 RETURNING id, procedure_id`, [T1, ecA, oVelho.id, ecMed.id, MASTO]);
      const feita = await ecAg(ecA, real.procedure_id, 'realizado', addD(ecHoje, -1), '10:00', null);
      const s3 = await ecGet(real.id);
      const novoMasto = await ecP({ ...intA, especialidade_id: MASTO, prioridade: 'eletivo' });
      check('consulta realizada depois da emissão → realizado; não se cancela; novo encaminhamento à especialidade é aceito e a consulta anterior não o cumpre',
            s3.situacao === 'realizado' && s3.agendamento?.protocolo === feita.protocol
            && (await call('recepcao', 'POST', `/api/v1/referrals/${real.id}/cancel`, { motivo: 'Teste de cancelamento' })).body?.erro?.codigo === 'JA_REALIZADO'
            && novoMasto.status === 201 && novoMasto.body.situacao === 'pendente', { s3: s3.situacao, novo: novoMasto.body?.situacao });

      // atrasado: emitido há 20 dias, prioritário (15 dias)
      const [atr] = await q1(`INSERT INTO referrals (tenant_id, code, patient_id, appointment_id, professional_id, professional_name, professional_council, destination,
          specialty_id, specialty_name, procedure_id, priority, reason, content_sha256, verification_code, issued_by, issued_at)
        SELECT $1, 'ENC-2026-900001', $2, $3, $4, 'Dra. Encaminha E2E', 'CRM-SP 777101', 'interno', $5, 'Mastologia', p.id, 'prioritario', 'Nódulo palpável em mama esquerda',
               repeat('a', 64), 'ENCATRAS2Z', 'e2e', now() - interval '20 days'
          FROM procedures p WHERE p.specialty_id = $5 AND p.appointment_type = 'consulta' LIMIT 1 RETURNING id`, [T1, ecB, oB.id, ecMed.id, MASTO]);
      const lAtr = (await call('faturamento', 'GET', '/api/v1/referrals?situacao=atrasado')).body;
      const lBusca = (await call('recepcao', 'GET', '/api/v1/referrals?busca=enc-e2e-a&situacao=abertos')).body;
      check('lista: atrasado no filtro e na contagem; busca por prontuário com os em aberto', lAtr.encaminhamentos.some((x: any) => x.id === atr.id) && lAtr.contagem.atrasado >= 1
            && lBusca.encaminhamentos.length === 3 && lBusca.encaminhamentos.every((x: any) => ['pendente', 'emitido'].includes(x.situacao))
            && (await call('recepcao', 'GET', '/api/v1/referrals?destino=externo&busca=ENC-E2E-A')).body.encaminhamentos.length === 1, lAtr.contagem);

      // contrarreferência e cancelamento
      const ct = (id: string, b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/referrals/${id}/counter-referral`, b);
      const ctB = { de: 'Dr. Paulo Cardio, CRM-SP 123456', texto: 'Ecocardiograma normal. Liberado para quimioterapia. Retorna ao médico de origem.' };
      const ct1 = await ct(e2.body.id, ctB);
      check('contrarreferência: faturamento 403; no interno → 422; no externo registra uma vez (de novo → 409)', (await ct(e2.body.id, ctB, 'faturamento')).status === 403
            && (await ct(atr.id, ctB)).body?.erro?.codigo === 'SO_EXTERNO' && ct1.status === 200 && ct1.body.situacao === 'contrarreferido'
            && ct1.body.contrarreferencia?.de === ctB.de && (await ct(e2.body.id, ctB)).body?.erro?.codigo === 'JA_CONTRARREFERIDO', ct1.body);
      const cn = (id: string, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/referrals/${id}/cancel`, { motivo: 'Paciente seguirá em outro serviço' });
      const cn1 = await cn(atr.id);
      check('cancelar: faturamento 403; cancela com motivo; de novo → 409', (await cn(atr.id, 'faturamento')).status === 403 && cn1.body?.situacao === 'cancelado'
            && cn1.body.cancelamento?.motivo.includes('outro serviço') && (await cn(atr.id)).body?.erro?.codigo === 'JA_CANCELADO');
      const trava = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
        try { await c.query(`UPDATE referrals SET reason = 'Motivo alterado depois da emissão' WHERE id = $1`, [e2.body.id]); return 'alterou'; } catch (e: any) { return e.message as string; }
        finally { await c.query('ROLLBACK'); } } finally { c.release(); } })();
      check('o banco recusa alterar o encaminhamento emitido', trava.includes('não pode ser alterado'), trava);

      // impressão e conferência pública
      const pr = await fetch(`${BASE}/api/v1/referrals/${e2.body.id}/print`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } });
      const prHtml = await pr.text();
      check('impressão: guia com destino, motivo, CID, assinatura e o campo da contrarreferência', pr.status === 200 && prHtml.includes('Guia de encaminhamento')
            && prHtml.includes('Cardiologia') && prHtml.includes('Sopro sistólico') && prHtml.includes('CID-10 R01.1') && prHtml.includes('CRM-SP 777101')
            && prHtml.includes('Contrarreferência') && prHtml.includes(e2.body.verificacao));
      const vf = await fetch(`${BASE}/verificar/${e1.body.verificacao}`), vfHtml = await vf.text();
      const vfC = await (await fetch(`${BASE}/verificar?c=${encodeURIComponent('encatras2z')}`)).text();
      check('/verificar: válido, nome abreviado, destino e médico, sem motivo nem CID; cancelado aparece como cancelado', vf.status === 200
            && vfHtml.includes('Conferência de encaminhamento') && vfHtml.includes('Encaminhamento válido') && vfHtml.includes('Sandra E. L.') && vfHtml.includes('Hematologia')
            && !vfHtml.includes('Anemia') && !vfHtml.includes('D50') && !vfHtml.includes('Lopes') && vfC.includes('Encaminhamento cancelado'), vfHtml.slice(0, 300));

      // portal
      const ecLk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'ENC-E2E-A', enviar_link: false })).body.link as string;
      const ecOkL = await fetch(`${BASE}/portal/l/${ecLk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: 'nascimento=1975-05-05', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const ecCk = `lsportal=${(ecOkL.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      const ecHome = await (await fetch(`${BASE}/portal/`, { headers: { cookie: ecCk } })).text();
      const ecPg = await fetch(`${BASE}/portal/encaminhamento/${e2.body.id}`, { headers: { cookie: ecCk } });
      const ecOutro = await fetch(`${BASE}/portal/encaminhamento/${atr.id}`, { headers: { cookie: ecCk } });
      check('portal: encaminhamentos com "marcar a consulta" no interno a agendar e a resposta do externo; imprime o seu; o de outro paciente → 404',
            ecHome.includes('Encaminhamentos (12 meses)') && ecHome.includes(`/portal/marcar?proc=${ecHemProc.id}`) && ecHome.includes('resposta do especialista recebida')
            && ecPg.status === 200 && (await ecPg.text()).includes('Guia de encaminhamento') && ecOutro.status === 404, ecHome.slice(0, 200));
      const ecAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'referral'`)).map((e: any) => e.action);
      const ecRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT count(*)::int AS n FROM referrals`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (emissão, contrarreferência, cancelamento) e isolamento (RLS)', ['emissao', 'contrarreferencia', 'cancelamento'].every((x) => ecAud.includes(x)) && ecRls === 0, { ecAud, ecRls });
    })();

    await (async () => {
      section('98zu. Pedido de exames: exames do hospital (situação pela agenda, preparo) e de fora, conferência pública e portal');
      const pxHoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const pid = async (code: string) => (await q1(`SELECT id FROM procedures WHERE code = $1`, [code]))[0].id as string;
      const MAMO = await pid('40808041-MAMO'), US = await pid('40901122-US');
      const [pxMed] = await q1(`INSERT INTO professionals (tenant_id, name, kind, council) VALUES ($1, 'Dr. Pedido E2E', 'medico', 'CRM-SP 777201') RETURNING id`, [T1]);
      const [pxSemCrm] = await q1(`INSERT INTO professionals (tenant_id, name, kind) VALUES ($1, 'Dr. Pedido Sem CRM E2E', 'medico') RETURNING id`, [T1]);
      const pxA = await ptPac('Clara Exames Prado', '+5511988887821', 'PEX-E2E-A', '1970-01-20');
      const pxB = await ptPac('Bruno Exames Silva', null, 'PEX-E2E-B', '1980-02-02');
      const pxAg = async (pac: string, proc: string, status: string, dia: string, hora = '09:00', prof: string | null = pxMed.id, tipo = 'consulta') => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), $9::appointment_type, $10::appointment_subtype, $2, $3, $4, $5, $6, ($7::date + $8::time) AT TIME ZONE 'America/Sao_Paulo',
                 ($7::date + $8::time + interval '30 minutes') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
        [T1, status, pac, proc, prof, hnSala.id, dia, hora, tipo, tipo === 'exame' ? 'exame' : 'retorno']))[0] as { id: string; protocol: string };
      const oA = await pxAg(pxA, ONCP, 'realizado', pxHoje), oB = await pxAg(pxB, ONCP, 'realizado', pxHoje, '10:00');
      const oAgd = await pxAg(pxA, ONCP, 'agendado', addD(pxHoje, 2)), oVelho = await pxAg(pxA, ONCP, 'realizado', addD(pxHoje, -3));
      const oSemCrm = await pxAg(pxB, ONCP, 'realizado', pxHoje, '11:00', pxSemCrm.id);
      const pxP = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/exam-requests', b);
      const pxCod = async (b: any) => (await pxP(b)).body?.erro?.codigo;
      const b1 = { protocolo: oA.protocol, itens: [{ procedimento_id: MAMO }, { procedimento_id: US, observacao: 'com doppler' }, { exame: 'Ecocardiograma transtorácico' }],
                   indicacao_clinica: 'Estadiamento de carcinoma de mama; avaliar função cardíaca antes da antraciclina', cid: 'c50.9', urgente: true };
      check('permissões (farmácia e faturamento 403); atendimento não realizado; fora do prazo; sem CRM; consulta não é exame; exame repetido; validação → 400',
            (await pxP(b1, 'farmacia')).status === 403 && (await pxP(b1, 'faturamento')).status === 403
            && await pxCod({ ...b1, protocolo: oAgd.protocol }) === 'ATENDIMENTO_NAO_REALIZADO' && await pxCod({ ...b1, protocolo: oVelho.protocol }) === 'FORA_DO_PRAZO'
            && await pxCod({ ...b1, protocolo: oSemCrm.protocol }) === 'SEM_CONSELHO' && await pxCod({ ...b1, itens: [{ procedimento_id: ONCP }] }) === 'NAO_E_EXAME'
            && await pxCod({ ...b1, itens: [{ procedimento_id: MAMO }, { procedimento_id: MAMO }] }) === 'EXAME_REPETIDO'
            && (await pxP({ ...b1, itens: [{ procedimento_id: MAMO, exame: 'Mamografia' }] })).status === 400 && (await pxP({ ...b1, itens: [] })).status === 400
            && (await pxP({ ...b1, indicacao_clinica: 'curta' })).status === 400);
      const p1 = await pxP(b1);
      check('pedido emitido: código PEX, nomes do cadastro, preparo do exame do hospital, item de fora, urgente, CID normalizado', p1.status === 201
            && /^PEX-\d{4}-\d{6}$/.test(p1.body.codigo) && p1.body.situacao === 'pendente' && p1.body.urgente === true && p1.body.cid === 'C50.9'
            && p1.body.itens[0].exame === 'Mamografia digital bilateral' && !!p1.body.itens[0].preparo && p1.body.itens[1].observacao === 'com doppler'
            && p1.body.itens[2].situacao === 'fora' && p1.body.pendentes_no_hospital === 2 && p1.body.medico.conselho === 'CRM-SP 777201', p1.body);
      const p2 = await pxP({ protocolo: oA.protocol, itens: [{ exame: 'Cintilografia óssea' }], indicacao_clinica: 'Dor óssea em coluna lombar, investigar metástase' });
      check('só exames de fora → emitido', p2.status === 201 && p2.body.situacao === 'emitido' && p2.body.pendentes_no_hospital === 0, p2.body);

      // situação pela agenda
      const pxGet = async (id: string) => (await call('faturamento', 'GET', `/api/v1/exam-requests/${id}`)).body;
      const agMamo = await pxAg(pxA, MAMO, 'agendado', addD(pxHoje, 3), '08:00', null, 'exame');
      const s1 = await pxGet(p1.body.id);
      const agUs = await pxAg(pxA, US, 'agendado', addD(pxHoje, 4), '08:00', null, 'exame');
      const s2 = await pxGet(p1.body.id);
      await q1(`UPDATE appointments SET status = 'realizado' WHERE id = $1`, [agMamo.id]);
      await q1(`UPDATE appointments SET status = 'cancelado', cancel_reason = 'e2e' WHERE id = $1`, [agUs.id]);
      const s3 = await pxGet(p1.body.id);
      check('situação pela agenda: um exame marcado → ainda pendente; os dois → agendado; mamografia realizada e US cancelada → pendente com a US a marcar',
            s1.situacao === 'pendente' && s1.itens[0].situacao === 'agendado' && s1.itens[0].agendamento?.protocolo === agMamo.protocol && s1.itens[1].situacao === 'pendente'
            && s2.situacao === 'agendado' && s3.situacao === 'pendente' && s3.itens[0].situacao === 'realizado' && s3.itens[1].situacao === 'pendente' && s3.pendentes_no_hospital === 1,
            { s1: s1.situacao, s2: s2.situacao, s3: s3.situacao });
      const p3 = await pxP({ ...b1, itens: [{ procedimento_id: MAMO }], urgente: false });
      check('o mesmo agendamento não cumpre dois pedidos: a mamografia do pedido novo fica a marcar', p3.status === 201 && p3.body.itens[0].situacao === 'pendente'
            && (await pxGet(p1.body.id)).itens[0].situacao === 'realizado', p3.body.itens);

      // lista, cancelamento e gatilho
      const pxL = (await call('recepcao', 'GET', '/api/v1/exam-requests?busca=PEX-E2E-A')).body;
      check('lista: busca por prontuário com a contagem; filtro "só de fora"', pxL.pedidos.length === 3 && pxL.contagem.pendente === 2 && pxL.contagem.emitido === 1
            && (await call('faturamento', 'GET', '/api/v1/exam-requests?situacao=emitido&busca=pex-e2e-a')).body.pedidos.map((x: any) => x.id).join() === p2.body.id, pxL.contagem);
      const cn = (id: string, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/exam-requests/${id}/cancel`, { motivo: 'Pedido emitido em duplicidade' });
      const cn3 = await cn(p3.body.id);
      check('cancelar: faturamento 403; com exame realizado → 422; cancela; de novo → 409', (await cn(p3.body.id, 'faturamento')).status === 403
            && (await cn(p1.body.id)).body?.erro?.codigo === 'EXAME_REALIZADO' && cn3.body?.situacao === 'cancelado' && (await cn(p3.body.id)).body?.erro?.codigo === 'JA_CANCELADO');
      const trava = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
        try { await c.query(`UPDATE exam_requests SET items = items || '[{"exame":"PET-CT","procedimento_id":null,"observacao":null}]'::jsonb WHERE id = $1`, [p2.body.id]); return 'alterou'; }
        catch (e: any) { return e.message as string; } finally { await c.query('ROLLBACK'); } } finally { c.release(); } })();
      check('o banco recusa acrescentar exame ao pedido emitido', trava.includes('não pode ser alterado'), trava);

      // impressão e conferência pública
      const pr = await fetch(`${BASE}/api/v1/exam-requests/${p1.body.id}/print`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } }), prHtml = await pr.text();
      check('impressão: exames, preparo, urgente, indicação, CID e assinatura', pr.status === 200 && prHtml.includes('Solicitação de exames') && prHtml.includes('URGENTE')
            && prHtml.includes('Mamografia digital bilateral') && prHtml.includes('preparo:') && prHtml.includes('Ecocardiograma transtorácico') && prHtml.includes('Estadiamento')
            && prHtml.includes('CID-10 C50.9') && prHtml.includes('CRM-SP 777201') && prHtml.includes(p1.body.verificacao));
      const vf = await fetch(`${BASE}/verificar/${p1.body.verificacao}`), vfHtml = await vf.text();
      const vfC = await (await fetch(`${BASE}/verificar/${p3.body.verificacao.toLowerCase()}`)).text();
      check('/verificar: válido, exames listados, nome abreviado; sem indicação nem CID; cancelado aparece como cancelado', vf.status === 200
            && vfHtml.includes('Conferência de pedido de exames') && vfHtml.includes('Pedido válido') && vfHtml.includes('Ecocardiograma transtorácico') && vfHtml.includes('Clara E. P.')
            && !vfHtml.includes('Estadiamento') && !vfHtml.includes('C50') && !vfHtml.includes('Prado') && vfC.includes('Pedido cancelado'), vfHtml.slice(0, 300));

      // portal
      const p4 = await pxP({ protocolo: oB.protocol, itens: [{ exame: 'Densitometria óssea' }], indicacao_clinica: 'Uso prolongado de corticoide, avaliar osteoporose' });
      const pxLk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'PEX-E2E-A', enviar_link: false })).body.link as string;
      const pxOkL = await fetch(`${BASE}/portal/l/${pxLk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: 'nascimento=1970-01-20', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const pxCk = `lsportal=${(pxOkL.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      const pxHome = await (await fetch(`${BASE}/portal/`, { headers: { cookie: pxCk } })).text();
      const pxPg = await fetch(`${BASE}/portal/pedido-exames/${p1.body.id}`, { headers: { cookie: pxCk } });
      check('portal: pedidos com a situação de cada exame e o link para marcar o que falta; imprime o seu; cancelado e de outro paciente não aparecem',
            pxHome.includes('Pedidos de exame (12 meses)') && pxHome.includes(`/portal/marcar?proc=${US}`) && pxHome.includes('fazer em outro serviço')
            && pxHome.includes(p1.body.codigo) && !pxHome.includes(p3.body.codigo) && pxPg.status === 200 && (await pxPg.text()).includes('Solicitação de exames')
            && (await fetch(`${BASE}/portal/pedido-exames/${p4.body.id}`, { headers: { cookie: pxCk } })).status === 404, pxHome.slice(0, 200));
      const pxAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'exam_request'`)).map((e: any) => e.action);
      const pxRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT count(*)::int AS n FROM exam_requests`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (emissão, cancelamento) e isolamento (RLS)', ['emissao', 'cancelamento'].every((x) => pxAud.includes(x)) && pxRls === 0, { pxAud, pxRls });
    })();

    await (async () => {
      section('98zv. Relatório médico: finalidade, CID só com autorização, texto congelado, conferência pública e portal');
      const rmHoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const [rmMed] = await q1(`INSERT INTO professionals (tenant_id, name, kind, council) VALUES ($1, 'Dra. Relatório E2E', 'medico', 'CRM-SP 777301') RETURNING id`, [T1]);
      const [rmSemCrm] = await q1(`INSERT INTO professionals (tenant_id, name, kind) VALUES ($1, 'Dr. Relatório Sem CRM E2E', 'medico') RETURNING id`, [T1]);
      const rmA = await ptPac('Helena Relato Souza', '+5511988887831', 'REL-E2E-A', '1975-03-10');
      const rmB = await ptPac('Otávio Relato Lima', null, 'REL-E2E-B', '1988-04-04');
      const rmAg = async (pac: string, status: string, dia: string, hora = '09:00', prof: string | null = rmMed.id) => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, professional_id, room_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), 'consulta', 'retorno', $2, $3, $4, $5, $6, ($7::date + $8::time) AT TIME ZONE 'America/Sao_Paulo',
                 ($7::date + $8::time + interval '30 minutes') AT TIME ZONE 'America/Sao_Paulo', 'recepcao', 'e2e') RETURNING id, protocol`,
        [T1, status, pac, ONCP, prof, hnSala.id, dia, hora]))[0] as { id: string; protocol: string };
      const oA = await rmAg(rmA, 'realizado', addD(rmHoje, -10)), oB = await rmAg(rmB, 'realizado', rmHoje, '10:00');
      const oAgd = await rmAg(rmA, 'agendado', addD(rmHoje, 2)), oVelho = await rmAg(rmA, 'realizado', addD(rmHoje, -40));
      const oSemCrm = await rmAg(rmB, 'realizado', rmHoje, '11:00', rmSemCrm.id), oSemMed = await rmAg(rmB, 'realizado', rmHoje, '12:00', null);
      const rmP = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/medical-reports', b);
      const rmCod = async (b: any) => (await rmP(b)).body?.erro?.codigo;
      const b1 = { protocolo: oA.protocol, finalidade: 'pericia', destinatario: 'INSS', cid: 'c50.9', cid_autorizado: true,
                   quadro_clinico: 'Paciente em tratamento de carcinoma de mama esquerda, em quimioterapia adjuvante desde setembro',
                   tratamento: 'Quimioterapia com antraciclina, ciclos a cada 21 dias', conclusao: 'Incapacitada para o trabalho durante o tratamento, previsão de 6 meses' };
      check('permissões (farmácia e faturamento 403); não realizado; fora do prazo (30 dias); sem CRM; sem médico; CID sem autorização; outra finalidade sem destinatário; validação → 400',
            (await rmP(b1, 'farmacia')).status === 403 && (await rmP(b1, 'faturamento')).status === 403
            && await rmCod({ ...b1, protocolo: oAgd.protocol }) === 'ATENDIMENTO_NAO_REALIZADO' && await rmCod({ ...b1, protocolo: oVelho.protocol }) === 'FORA_DO_PRAZO'
            && await rmCod({ ...b1, protocolo: oSemCrm.protocol }) === 'SEM_CONSELHO' && await rmCod({ ...b1, protocolo: oSemMed.protocol }) === 'SEM_MEDICO'
            && await rmCod({ ...b1, cid_autorizado: false }) === 'CID_SEM_AUTORIZACAO' && await rmCod({ ...b1, finalidade: 'outro', destinatario: undefined }) === 'SEM_DESTINATARIO'
            && (await rmP({ ...b1, finalidade: 'banco' })).status === 400 && (await rmP({ ...b1, conclusao: 'curta' })).status === 400);
      const r1 = await rmP(b1);
      check('relatório emitido: código REL, finalidade, CID normalizado no texto, médico congelado, válido', r1.status === 201
            && /^REL-\d{4}-\d{6}$/.test(r1.body.codigo) && r1.body.situacao === 'valido' && r1.body.finalidade === 'pericia' && r1.body.cid === 'C50.9'
            && r1.body.texto.includes('para fins de perícia médica (INSS)') && r1.body.texto.includes('CID-10 C50.9') && r1.body.texto.includes('Tratamento:')
            && r1.body.medico.conselho === 'CRM-SP 777301', r1.body);
      check('um válido por atendimento e finalidade: o segundo para perícia → 409',
            await rmCod(b1) === 'JA_EMITIDO', null);
      const r2 = await rmP({ protocolo: oA.protocol, finalidade: 'outro', destinatario: 'Academia Corpo Ativo', quadro_clinico: 'Paciente em quimioterapia, com neutropenia recorrente entre os ciclos',
                            conclusao: 'Contraindicada atividade física intensa até o fim do tratamento' });
      check('outra finalidade com destinatário; sem CID nem tratamento', r2.status === 201 && r2.body.cid === null && r2.body.tratamento === null
            && r2.body.texto.startsWith('Declaro, para apresentação a Academia Corpo Ativo') && !r2.body.texto.includes('CID'), r2.body);

      // lista, cancelamento e gatilho
      const rmL = (await call('faturamento', 'GET', '/api/v1/medical-reports?busca=REL-E2E-A')).body;
      check('lista: busca por prontuário; filtro por finalidade', rmL.relatorios.length === 2
            && (await call('recepcao', 'GET', '/api/v1/medical-reports?finalidade=pericia&busca=rel-e2e-a')).body.relatorios.map((x: any) => x.id).join() === r1.body.id, rmL);
      const cn = (id: string, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/medical-reports/${id}/cancel`, { motivo: 'Destinatário informado errado' });
      const cn2 = await cn(r2.body.id);
      check('cancelar: faturamento 403; cancela; de novo → 409; filtro de cancelados; pode emitir outro para a mesma finalidade',
            (await cn(r2.body.id, 'faturamento')).status === 403 && cn2.body?.situacao === 'cancelado' && (await cn(r2.body.id)).body?.erro?.codigo === 'JA_CANCELADO'
            && (await call('recepcao', 'GET', '/api/v1/medical-reports?situacao=cancelado&busca=REL-E2E-A')).body.relatorios.length === 1
            && (await rmP({ protocolo: oA.protocol, finalidade: 'outro', destinatario: 'Academia Corpo Ativo', quadro_clinico: 'Paciente em quimioterapia adjuvante, neutropenia',
                           conclusao: 'Liberada para caminhada leve, sem esforço intenso' })).status === 201);
      const trava = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
        try { await c.query(`UPDATE medical_reports SET conclusion = 'Apta para o trabalho' WHERE id = $1`, [r1.body.id]); return 'alterou'; }
        catch (e: any) { return e.message as string; } finally { await c.query('ROLLBACK'); } } finally { c.release(); } })();
      check('o banco recusa alterar o relatório emitido', trava.includes('não pode ser alterado'), trava);

      // impressão e conferência pública
      const pr = await fetch(`${BASE}/api/v1/medical-reports/${r1.body.id}/print`, { headers: { authorization: `Bearer ${KEYS.faturamento}` } }), prHtml = await pr.text();
      check('impressão: título, texto, CID autorizado, assinatura e código', pr.status === 200 && prHtml.includes('Relatório médico') && prHtml.includes('quimioterapia adjuvante')
            && prHtml.includes('CID-10 C50.9') && prHtml.includes('CRM-SP 777301') && prHtml.includes(r1.body.verificacao));
      const vf = await fetch(`${BASE}/verificar/${r1.body.verificacao}`), vfHtml = await vf.text();
      const vfC = await (await fetch(`${BASE}/verificar/${r2.body.verificacao.toLowerCase()}`)).text();
      check('/verificar: válido, finalidade, destinatário, médico, nome abreviado; sem texto nem CID; cancelado aparece como cancelado', vf.status === 200
            && vfHtml.includes('Conferência de relatório médico') && vfHtml.includes('Relatório válido') && vfHtml.includes('Perícia médica (INSS)') && vfHtml.includes('INSS')
            && vfHtml.includes('Helena R. S.') && vfHtml.includes('CRM-SP 777301') && !vfHtml.includes('quimioterapia') && !vfHtml.includes('C50') && !vfHtml.includes('Souza')
            && vfC.includes('Relatório cancelado'), vfHtml.slice(0, 300));

      // portal
      const r4 = await rmP({ protocolo: oB.protocol, finalidade: 'escola', quadro_clinico: 'Paciente com crise asmática atendida no pronto atendimento',
                            conclusao: 'Dispensado da educação física por 15 dias' });
      const rmLk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'REL-E2E-A', enviar_link: false })).body.link as string;
      const rmOkL = await fetch(`${BASE}/portal/l/${rmLk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: 'nascimento=1975-03-10', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const rmCk = `lsportal=${(rmOkL.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      const rmHome = await (await fetch(`${BASE}/portal/`, { headers: { cookie: rmCk } })).text();
      const rmPg = await fetch(`${BASE}/portal/relatorio/${r1.body.id}`, { headers: { cookie: rmCk } });
      check('portal: relatórios válidos com a finalidade; imprime o seu; cancelado e de outro paciente não aparecem',
            r4.status === 201 && rmHome.includes('Relatórios médicos (12 meses)') && rmHome.includes(r1.body.codigo) && !rmHome.includes(r2.body.codigo)
            && rmPg.status === 200 && (await rmPg.text()).includes('Relatório médico') && (await fetch(`${BASE}/portal/relatorio/${r2.body.id}`, { headers: { cookie: rmCk } })).status === 404
            && (await fetch(`${BASE}/portal/relatorio/${r4.body.id}`, { headers: { cookie: rmCk } })).status === 404, rmHome.slice(0, 200));
      const rmAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'medical_report'`)).map((e: any) => e.action);
      const rmRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT count(*)::int AS n FROM medical_reports`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (emissão, cancelamento) e isolamento (RLS)', ['emissao', 'cancelamento'].every((x) => rmAud.includes(x)) && rmRls === 0, { rmAud, rmRls });
    })();

    await (async () => {
      section('98zw. Chegada por QR code: código da TV que muda a cada 5 min, senha pelo portal, prioridade pela recepção');
      const cqHoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }), ano = Number(cqHoje.slice(0, 4));
      const cqA = await ptPac('Rita Chegada Moura', '+5511988887841', 'CQ-E2E-A', '1985-05-05');
      const cq80 = await ptPac('Jorge Chegada Alves', null, 'CQ-E2E-80', `${ano - 84}-01-10`);
      const cqB = await ptPac('Saulo Chegada Reis', null, 'CQ-E2E-B', '1990-06-06');
      // agendamentos relativos a agora (o teste não depende da hora do dia): começou há 1 min, ou daqui a 3 h
      const cqAg = async (pac: string, desloc: string) => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, room_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), 'consulta', 'retorno', 'agendado', $2, $3, $4, now() + $5::interval, now() + $5::interval + interval '30 minutes', 'recepcao', 'e2e')
         RETURNING id, protocol`, [T1, pac, ONCRT, hnSala.id, desloc]))[0] as { id: string; protocol: string };
      const aA = await cqAg(cqA, '-1 minute'), aCedo = await cqAg(cqA, '3 hours'), a80 = await cqAg(cq80, '-1 minute'), aB = await cqAg(cqB, '-1 minute');

      // painel com a chegada ligada
      const pn = await call('admin', 'POST', '/api/v1/queue/panels', { nome: 'TV da chegada', chegada_pelo_portal: true });
      const tok = pn.body.link.split('/painel/')[1] as string;
      const tv = await (await fetch(`${BASE}/painel/${tok}`)).text();
      const codigo = tv.match(/class="cod">([A-Z0-9]{6})</)?.[1] ?? '';
      check('TV com a chegada: QR em SVG e o código de 6 letras, sem script',
            pn.status === 201 && pn.body.chegada_pelo_portal === true && /^[A-HJ-NP-Z2-9]{6}$/.test(codigo) && tv.includes('<svg') && tv.includes('Chegou?')
            && !tv.includes('<script'), tv.slice(0, 200));
      const hash = createHash('sha256').update(tok).digest('hex'), w = Math.floor(Date.now() / 300_000);
      const cod = (x: number) => { const h = createHmac('sha256', hash).update(`chegada:${x}`).digest(); return Array.from({ length: 6 }, (_, i) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[h[i] % 32]).join(''); };
      check('o código é o da janela de 5 min (ou da anterior, se a janela virou no meio do teste)', [cod(w), cod(w - 1)].includes(codigo), { codigo });

      // portal: entrar e confirmar a chegada
      const entrar = async (pront: string, nasc: string, extra = '') => {
        const lk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: pront, enviar_link: false })).body.link as string;
        const r = await fetch(`${BASE}/portal/l/${lk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: `nascimento=${nasc}`,
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...(extra ? { cookie: extra } : {}) } });
        return { r, ck: `lsportal=${(r.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}` };
      };
      const { ck } = await entrar('CQ-E2E-A', '1985-05-05');
      const home = await (await fetch(`${BASE}/portal/`, { headers: { cookie: ck } })).text();
      const csrf = home.match(/name="csrf" value="([^"]+)"/)?.[1] ?? '';
      check('portal: "Chegou ao hospital?" só com o agendamento que já pode (o de daqui a 3 h ainda não)', home.includes('Chegou ao hospital?')
            && home.includes(`value="${aA.id}"`) && !home.includes(`value="${aCedo.id}"`), home.slice(0, 200));
      const chegar = async (b: Record<string, string>, c = ck) => {
        const r = await fetch(`${BASE}/portal/chegada`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(b).toString(),
          headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: c } });
        return r.status === 303 ? (r.headers.get('location') ?? '').replace('/portal/?m=', '') : `HTTP ${r.status}`;
      };
      const r1 = await chegar({ csrf, agendamento_id: aA.id, codigo: 'ABCDEF' });
      const r2 = await chegar({ csrf, agendamento_id: aA.id, codigo: cod(w - 3) });
      const r3 = await chegar({ agendamento_id: aA.id, codigo });
      const r4 = await chegar({ csrf, agendamento_id: aCedo.id, codigo });
      const r5 = await chegar({ csrf, agendamento_id: aB.id, codigo });
      check('recusas: código errado; código de 15 min atrás (vencido); sem CSRF → 403; cedo demais (ou já é amanhã); agendamento de outro paciente',
            r1 === 'CODIGO_CHEGADA_INVALIDO' && r2 === 'CODIGO_CHEGADA_INVALIDO' && r3 === 'HTTP 403' && ['CEDO_DEMAIS', 'NAO_E_HOJE'].includes(r4)
            && r5 !== 'chegada' && r5.startsWith('erro'), { r1, r2, r3, r4, r5 });
      const ok = await chegar({ csrf, agendamento_id: aA.id, codigo: codigo.toLowerCase().slice(0, 3) + '-' + codigo.slice(3) });
      const [tq] = await q1(`SELECT code, checkin_channel, checked_in_by, priority FROM queue_tickets WHERE appointment_id = $1`, [aA.id]);
      const home2 = await (await fetch(`${BASE}/portal/?m=chegada`, { headers: { cookie: ck } })).text();
      check('chegada pelo portal (código em minúsculas e com hífen): senha N, canal portal, a senha aparece no portal e o formulário some',
            ok === 'chegada' && /^N\d{3,4}$/.test(tq?.code) && tq.checkin_channel === 'portal' && tq.checked_in_by.includes('portal do paciente')
            && home2.includes('Chegada confirmada') && home2.includes(tq.code) && !home2.includes(`value="${aA.id}"`), { ok, tq });
      check('de novo → já tem senha', await chegar({ csrf, agendamento_id: aA.id, codigo }) === 'JA_TEM_SENHA');

      // QR lido sem sessão: guarda o código, entra pelo link e volta para a chegada
      const semSessao = await fetch(`${BASE}/portal/chegada?c=${codigo}`, { redirect: 'manual' });
      const guardado = (semSessao.headers.get('set-cookie') ?? '').match(/lschegada=([A-Z0-9]{6})/)?.[1];
      const e80 = await entrar('CQ-E2E-80', `${ano - 84}-01-10`, `lschegada=${guardado}`);
      const pg80 = await (await fetch(`${BASE}${e80.r.headers.get('location')}`, { headers: { cookie: e80.ck } })).text();
      const csrf80 = pg80.match(/name="csrf" value="([^"]+)"/)?.[1] ?? '';
      check('QR sem sessão: 401 pedindo o link, código guardado; depois do link volta para /portal/chegada com o código já preenchido',
            semSessao.status === 401 && guardado === codigo && e80.r.headers.get('location') === `/portal/chegada?c=${codigo}`
            && pg80.includes('Confirmar chegada') && pg80.includes(`name="codigo" value="${codigo}"`), { st: semSessao.status, guardado, loc: e80.r.headers.get('location') });
      await chegar({ csrf: csrf80, agendamento_id: a80.id, codigo }, e80.ck);
      const [t80] = await q1(`SELECT id, code, priority_reason FROM queue_tickets WHERE appointment_id = $1`, [a80.id]);
      check('pelo portal, a prioridade vem só da idade: 84 anos → P (80+)', /^P\d{3,4}$/.test(t80?.code) && t80.priority_reason === 'idoso_80', t80);

      // recepção marca a prioridade que o paciente não declara no portal
      const [tA] = await q1(`SELECT id FROM queue_tickets WHERE appointment_id = $1`, [aA.id]);
      const pr = (id: string, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/queue/tickets/${id}/priority`, { prioridade: 'gestante' });
      const prA = await pr(tA.id);
      const fila = (await call('recepcao', 'GET', '/api/v1/queue')).body.senhas.find((x: any) => x.id === tA.id);
      check('prioridade pela recepção: farmácia 403; gestante (mantém o número); 80+ → 409; fila mostra "chegou pelo portal"', (await pr(tA.id, 'farmacia')).status === 403
            && prA.status === 200 && prA.body.motivo_prioridade === 'gestante' && prA.body.prioridade === 1 && prA.body.senha === tq.code
            && (await pr(t80.id)).body?.erro?.codigo === 'JA_PRIORITARIO' && fila?.chegada_por === 'portal', prA.body);

      // desligar a chegada na TV: o QR some e o código deixa de valer
      const off = await call('admin', 'POST', `/api/v1/queue/panels/${pn.body.id}/self-checkin`, { ativo: false });
      const tvOff = await (await fetch(`${BASE}/painel/${tok}`)).text();
      const { ck: ckB } = await entrar('CQ-E2E-B', '1990-06-06');
      const homeB = await (await fetch(`${BASE}/portal/`, { headers: { cookie: ckB } })).text();
      const csrfB = homeB.match(/name="csrf" value="([^"]+)"/)?.[1] ?? '';
      check('desligada: recepção 403; TV sem QR; portal sem o formulário; o código recusado', (await call('recepcao', 'POST', `/api/v1/queue/panels/${pn.body.id}/self-checkin`, { ativo: true })).status === 403
            && off.body?.chegada_pelo_portal === false && !tvOff.includes('<svg') && !homeB.includes('Chegou ao hospital?')
            && await chegar({ csrf: csrfB, agendamento_id: aB.id, codigo }, ckB) === 'CODIGO_CHEGADA_INVALIDO', off.body);
      const cqAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity IN ('queue_ticket','call_panel') AND (action IN ('prioridade','chegada_desligada') OR diff->>'canal' = 'portal')`)).map((e: any) => e.action);
      check('auditoria: chegada pelo portal, prioridade e chegada desligada', ['chegada', 'prioridade', 'chegada_desligada'].every((x) => cqAud.includes(x)), cqAud);
    })();

    await (async () => {
      section('98zx. Diário de sintomas: alarme pela regra (febre após a quimio), contato da equipe, portal');
      const QT = '70000000-0000-4000-8000-000000000030';
      const sdA = await ptPac('Lúcia Sintoma Prado', '+5511988887851', 'SD-E2E-A', '1960-07-07');
      const sdB = await ptPac('Mário Sintoma Rocha', null, 'SD-E2E-B', '1970-08-08');
      const sdC = await ptPac('Nina Sintoma Costa', null, 'SD-E2E-C', '1980-09-09');
      const [sdCad] = await q1(`SELECT id, room_id FROM chairs WHERE tenant_id = $1 ORDER BY id LIMIT 1`, [T1]);
      const sdAg = async (pac: string, status: string, desloc: string) => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, room_id, chair_id, start_at, end_at, source, created_by)
         VALUES ($1, next_protocol(), 'medicacao', 'infusao', $2, $3, $4, $5, $6, now() + $7::interval, now() + $7::interval + interval '2 hours', 'recepcao', 'e2e')
         RETURNING id, protocol`, [T1, status, pac, QT, sdCad.room_id, sdCad.id, desloc]))[0] as { id: string; protocol: string };
      const qA = await sdAg(sdA, 'realizado', '-5 days'); await sdAg(sdA, 'realizado', '-40 days');
      await sdAg(sdB, 'agendado', '61 days 3 hours');
      const zero = ['nausea', 'vomito', 'diarreia', 'constipacao', 'mucosite', 'dor', 'fadiga', 'falta_de_ar', 'sangramento', 'apetite'].map((sintoma) => ({ sintoma, grau: 0 }));
      const com = (g: Record<string, number>) => zero.map((i) => ({ ...i, grau: g[i.sintoma] ?? 0 }));
      const sdP = (b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', '/api/v1/symptom-reports', b);
      check('permissões e validação: faturamento 403; sintoma repetido, temperatura 50 → 400; prontuário inexistente → 404',
            (await sdP({ prontuario: 'SD-E2E-A', itens: zero }, 'faturamento')).status === 403
            && (await sdP({ prontuario: 'SD-E2E-A', itens: [{ sintoma: 'dor', grau: 1 }, { sintoma: 'dor', grau: 2 }] })).status === 400
            && (await sdP({ prontuario: 'SD-E2E-A', itens: zero, temperatura: 50 })).status === 400
            && (await sdP({ prontuario: 'SD-E2E-NAO', itens: zero })).status === 404);
      const febreA = await sdP({ prontuario: 'SD-E2E-A', itens: com({ nausea: 1 }), temperatura: 38.2 }, 'farmacia');
      const febreB = await sdP({ prontuario: 'SD-E2E-B', itens: zero, temperatura: 38.2 });
      const arA = await sdP({ prontuario: 'SD-E2E-A', itens: com({ falta_de_ar: 3 }) });
      const nauA = await sdP({ prontuario: 'SD-E2E-A', itens: com({ nausea: 3, diarreia: 2 }) });
      const levA = await sdP({ prontuario: 'SD-E2E-A', itens: com({ nausea: 1 }), temperatura: 36.8 });
      const prazoMin = (r: any) => Math.round((new Date(r.alerta.prazo).getTime() - new Date(r.relatado_em).getTime()) / 60_000);
      check('febre 5 dias após a quimio → URGENTE (neutropenia febril), prazo 1 h; a mesma febre sem quimio recente → moderado, 24 h',
            febreA.status === 201 && febreA.body.severidade === 'urgente' && febreA.body.quimio?.dias_depois === 5 && febreA.body.quimio?.protocolo === qA.protocol
            && febreA.body.motivos[0].includes('neutropenia febril') && prazoMin(febreA.body) === 60 && febreA.body.alerta.situacao === 'aberto'
            && febreB.body.severidade === 'moderado' && febreB.body.quimio === null && febreB.body.motivos[0] === 'Febre de 38,2 °C' && prazoMin(febreB.body) === 1440,
            { a: febreA.body, b: febreB.body.motivos });
      check('falta de ar grave → urgente; enjoo grave e diarreia moderada → moderado com os dois motivos; leve e sem febre → sem alarme, sem alerta',
            arA.body.severidade === 'urgente' && nauA.body.severidade === 'moderado' && nauA.body.motivos.length === 2
            && levA.body.severidade === 'sem_alarme' && levA.body.alerta === null && levA.body.motivos.length === 0, { ar: arA.body.motivos, nau: nauA.body.motivos });

      // fila da equipe e contato
      await q1(`INSERT INTO symptom_reports (tenant_id, patient_id, channel, items, severity, alarm_reasons, due_at, reported_by, reported_at)
                VALUES ($1, $2, 'equipe', $3, 'moderado', '{"Dor grave"}', now() - interval '1 hour', 'e2e', now() - interval '25 hours')`, [T1, sdB, JSON.stringify(com({ dor: 3 }))]);
      const fila = (await call('faturamento', 'GET', '/api/v1/symptom-reports?busca=SD-E2E-A')).body;
      const todosB = (await call('recepcao', 'GET', '/api/v1/symptom-reports?situacao=todos&busca=sd-e2e-b')).body;
      check('fila: alertas a tratar com os urgentes primeiro (o leve não entra); contagem com o fora do prazo', fila.relatos.length === 3
            && fila.relatos[0].severidade === 'urgente' && fila.relatos[2].severidade === 'moderado' && !fila.relatos.some((x: any) => x.id === levA.body.id)
            && fila.contagem.urgentes === 2 && fila.contagem.atrasados === 1 && todosB.relatos.some((x: any) => x.alerta?.situacao === 'atrasado'), fila.contagem);
      const ct = (id: string, k: Parameters<typeof call>[0] = 'farmacia') => call(k, 'POST', `/api/v1/symptom-reports/${id}/contact`, { desfecho: 'pronto_atendimento', nota: 'Orientada a ir ao PA agora; hemograma de urgência' });
      const c1 = await ct(febreA.body.id);
      check('contato: faturamento 403; registra a conduta; de novo → 409; relato sem alarme → 422', (await ct(febreA.body.id, 'faturamento')).status === 403
            && c1.status === 200 && c1.body.alerta.situacao === 'tratado' && c1.body.alerta.contato.desfecho === 'pronto_atendimento'
            && (await ct(febreA.body.id)).body?.erro?.codigo === 'JA_TRATADO' && (await ct(levA.body.id)).body?.erro?.codigo === 'SEM_ALERTA');
      const trava = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
        try { await c.query(`UPDATE symptom_reports SET temperature = 36.5 WHERE id = $1`, [arA.body.id]); return 'alterou'; }
        catch (e: any) { return e.message as string; } finally { await c.query('ROLLBACK'); } } finally { c.release(); } })();
      check('o banco recusa alterar o relato gravado', trava.includes('não pode ser alterado'), trava);

      // portal
      const entrar = async (pront: string, nasc: string) => {
        const lk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: pront, enviar_link: false })).body.link as string;
        const r = await fetch(`${BASE}/portal/l/${lk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: `nascimento=${nasc}`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
        return `lsportal=${(r.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      };
      const ckA = await entrar('SD-E2E-A', '1960-07-07');
      const homeA = await (await fetch(`${BASE}/portal/`, { headers: { cookie: ckA } })).text();
      const form = await fetch(`${BASE}/portal/sintomas`, { headers: { cookie: ckA } }), formHtml = await form.text();
      const csrf = formHtml.match(/name="csrf" value="([^"]+)"/)?.[1] ?? '';
      check('portal: "Como você está?" com os relatos e o contato registrado; formulário com os 10 sintomas e a temperatura', homeA.includes('Como você está?')
            && homeA.includes('/portal/sintomas') && homeA.includes('a equipe registrou o contato') && form.status === 200
            && (formHtml.match(/<select id="g_/g) ?? []).length === 10 && formHtml.includes('name="temperatura"') && formHtml.includes('192'), homeA.slice(0, 200));
      const enviar = async (b: Record<string, string>) => {
        const r = await fetch(`${BASE}/portal/sintomas`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(b).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: ckA } });
        return r.status === 303 ? (r.headers.get('location') ?? '').replace('/portal/?m=', '') : `HTTP ${r.status}`;
      };
      const e1 = await enviar({ csrf, temperatura: '38,5', g_nausea: '1' });
      const [pr] = await q1(`SELECT channel, reported_by, temperature, severity FROM symptom_reports WHERE patient_id = $1 AND channel = 'portal'`, [sdA]);
      const homeA2 = await (await fetch(`${BASE}/portal/?m=${e1}`, { headers: { cookie: ckA } })).text();
      check('portal: febre 38,5 após a quimio → aviso de urgência (pronto atendimento se piorar); gravado pelo portal; sem CSRF → 403; temperatura inválida → erro',
            e1 === 'sintomas_urgente' && pr?.channel === 'portal' && pr.reported_by.includes('portal do paciente') && Number(pr.temperature) === 38.5 && pr.severity === 'urgente'
            && homeA2.includes('sinal de alarme') && homeA2.includes('pronto atendimento') && await enviar({ temperatura: '37' }) === 'HTTP 403'
            && await enviar({ csrf, temperatura: '99' }) === 'VALIDACAO', { e1, pr });
      for (let i = 0; i < 5; i++) await enviar({ csrf, g_fadiga: '1' });
      check('portal: até 6 relatos em 24 h (os da equipe não contam); o 7º pede para ligar ou ir ao pronto atendimento', await enviar({ csrf, g_fadiga: '1' }) === 'LIMITE_DE_RELATOS');
      const ckC = await entrar('SD-E2E-C', '1980-09-09');
      check('portal: sem quimio, sem o diário (página 404, sem o atalho)', (await fetch(`${BASE}/portal/sintomas`, { headers: { cookie: ckC } })).status === 404
            && !(await (await fetch(`${BASE}/portal/`, { headers: { cookie: ckC } })).text()).includes('Como você está?'));
      const sdAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'symptom_report'`)).map((e: any) => e.action);
      const sdRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT count(*)::int AS n FROM symptom_reports`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (relato, contato) e isolamento (RLS)', ['relato', 'contato'].every((x) => sdAud.includes(x)) && sdRls === 0, { sdAud, sdRls });
    })();

    await (async () => {
      section('98zy. Busca ativa de faltosos: prioridade por grupo, tentativas, desfecho, remarcação e portal');
      const bfA = await ptPac('Olga Falta Braga', '+5511988887861', 'BF-E2E-A', '1955-03-03');
      const bfB = await ptPac('Paulo Falta Neves', null, 'BF-E2E-B', '1965-04-04');
      const [bfCad] = await q1(`SELECT id, room_id FROM chairs WHERE tenant_id = $1 ORDER BY id LIMIT 1`, [T1]);
      const bfAg = async (pac: string, proc: string, tipo: string, sub: string, status: string, desloc: string, criado = '0 hours') => (await q1(
        `INSERT INTO appointments (tenant_id, protocol, type, subtype, status, patient_id, procedure_id, room_id, chair_id, start_at, end_at, source, created_by, created_at)
         VALUES ($1, next_protocol(), $2, $3, $4, $5, $6, $7, $8, now() + $9::interval, now() + $9::interval + interval '1 hour', 'recepcao', 'e2e', now() + $10::interval)
         RETURNING id, protocol`, [T1, tipo, sub, status, pac, proc, bfCad.room_id, tipo === 'medicacao' ? bfCad.id : null, desloc, criado]))[0] as { id: string; protocol: string };
      const QT = '70000000-0000-4000-8000-000000000030', US = '70000000-0000-4000-8000-000000000013', RT = '70000000-0000-4000-8000-000000000017';
      const fQ = await bfAg(bfA, QT, 'medicacao', 'infusao', 'faltou', '-3 days', '-10 days');       // quimio: prazo vencido
      const fU = await bfAg(bfA, US, 'exame', 'exame', 'faltou', '-2 hours', '-5 days');             // outros: no prazo
      const fR = await bfAg(bfB, RT, 'exame', 'exame', 'faltou', '-4 days', '-9 days');              // radioterapia
      const fP = await bfAg(bfB, ONCP, 'consulta', 'primeira_consulta', 'faltou', '-6 days', '-20 days');
      await bfAg(bfB, ONCP, 'consulta', 'primeira_consulta', 'agendado', '5 days 2 hours', '-1 hours'); // remarcou a primeira consulta depois da falta
      await bfAg(bfB, US, 'exame', 'exame', 'faltou', '-80 days', '-90 days');                       // fora da janela de 60 dias
      const ok = await bfAg(bfA, US, 'exame', 'exame', 'realizado', '-7 days', '-8 days');
      const lst = (qs: string, k: Parameters<typeof call>[0] = 'faturamento') => call(k, 'GET', `/api/v1/no-shows?${qs}`);
      const ab = (await lst('situacao=abertos&busca=BF-E2E-A')).body, abB = (await lst('situacao=todos&busca=bf-e2e-b')).body;
      const de = (b: any, id: string) => b.faltas.find((x: any) => x.id === id);
      check('lista: grupos e prioridade (quimio, radio e primeira consulta altas); quimio de 3 dias fora do prazo vem primeiro; fora de 60 dias não entra',
            ab.faltas.length === 2 && ab.faltas[0].id === fQ.id && ab.faltas[0].grupo === 'quimioterapia' && ab.faltas[0].prioridade === 'alta' && ab.faltas[0].atrasado
            && de(ab, fU.id).grupo === 'outros' && de(ab, fU.id).prioridade === 'normal' && !de(ab, fU.id).atrasado
            && de(abB, fR.id).grupo === 'radioterapia' && de(abB, fP.id).grupo === 'primeira_consulta' && abB.faltas.length === 2, { ab: ab.faltas.map((x: any) => [x.grupo, x.atrasado]), n: abB.faltas.length });
      check('remarcação: agendamento novo do mesmo procedimento, marcado depois da falta → sai da fila como remarcado',
            de(abB, fP.id).situacao === 'remarcado' && de(abB, fP.id).remarcado?.situacao === 'agendado' && de(abB, fR.id).situacao === 'pendente'
            && (await lst('situacao=remarcado&busca=BF-E2E-B')).body.faltas.length === 1 && (await lst('grupo=radioterapia&busca=BF-E2E-B')).body.faltas.length === 1);
      const tt = (id: string, b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/no-shows/${id}/attempts`, b);
      const dd = (id: string, b: any, k: Parameters<typeof call>[0] = 'recepcao') => call(k, 'POST', `/api/v1/no-shows/${id}/outcome`, b);
      check('permissões e validação: faturamento 403 nas ações; canal inválido → 400; agendamento que não é falta → 422; remarcado → 409',
            (await tt(fQ.id, { canal: 'telefone', resultado: 'sem_resposta' }, 'faturamento')).status === 403
            && (await tt(fQ.id, { canal: 'sinal_de_fumaca', resultado: 'sem_resposta' })).status === 400
            && (await tt(ok.id, { canal: 'telefone', resultado: 'sem_resposta' })).body?.erro?.codigo === 'NAO_E_FALTA'
            && (await tt(fP.id, { canal: 'telefone', resultado: 'contato' })).body?.erro?.codigo === 'JA_REMARCADO');
      const t1 = await tt(fQ.id, { canal: 'telefone', resultado: 'sem_resposta' }, 'farmacia');
      const semCt = await dd(fQ.id, { desfecho: 'sem_contato', nota: 'Não atende' });
      await tt(fQ.id, { canal: 'whatsapp', resultado: 'recado', nota: 'Mensagem enviada' }); await tt(fQ.id, { canal: 'telefone', resultado: 'sem_resposta' });
      check('tentativas: a falta passa a "em contato"; "sem contato" só depois de 3 tentativas (422 antes)',
            t1.status === 201 && t1.body.situacao === 'em_contato' && !t1.body.atrasado && t1.body.tentativas.length === 1
            && semCt.body?.erro?.codigo === 'POUCAS_TENTATIVAS', semCt.body);
      const fim = await dd(fQ.id, { desfecho: 'sem_contato', nota: 'Três tentativas sem retorno; avisar a oncologista' });
      const tR = await tt(fR.id, { canal: 'telefone', resultado: 'contato', nota: 'Família informa internação' });
      const obito = await dd(fU.id, { desfecho: 'internado', nota: 'Internada em outro hospital' });
      check('desfecho: encerra a busca (depois → 409), mostra quem registrou e os agendamentos futuros a revisar',
            fim.status === 201 && fim.body.situacao === 'encerrado' && fim.body.desfecho.tipo === 'sem_contato' && fim.body.desfecho.por.includes('recepcao')
            && (await tt(fQ.id, { canal: 'telefone', resultado: 'contato' })).body?.erro?.codigo === 'JA_ENCERRADO'
            && (await dd(fQ.id, { desfecho: 'desistiu', nota: 'Outro registro' })).body?.erro?.codigo === 'JA_ENCERRADO'
            && tR.body.situacao === 'em_contato' && obito.body.situacao === 'encerrado' && typeof obito.body.agendamentos_futuros === 'number', fim.body);
      const cont = (await lst('situacao=todos&busca=BF-E2E-A')).body.contagem;
      check('contagem: abertas, encerradas e taxa de recuperação', cont.abertas === 0 && cont.encerradas === 2 && cont.taxa_recuperacao_pct === 0, cont);
      const trava = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [T1]);
        try { await c.query(`UPDATE no_show_actions SET notes = 'outra' WHERE appointment_id = $1`, [fQ.id]); return 'alterou'; }
        catch (e: any) { return e.message as string; } finally { await c.query('ROLLBACK'); } } finally { c.release(); } })();
      check('o banco recusa alterar o registro da busca ativa', trava.includes('não pode ser alterado') || trava.includes('permission denied'), trava);

      // portal: a falta recente aparece com o caminho para remarcar
      const fU2 = await bfAg(bfB, US, 'exame', 'exame', 'faltou', '-1 days', '-3 days');
      const lk = (await call('recepcao', 'POST', '/api/v1/portal/links', { prontuario: 'BF-E2E-B', enviar_link: false })).body.link as string;
      const lr = await fetch(`${BASE}/portal/l/${lk.split('/portal/l/')[1]}`, { method: 'POST', redirect: 'manual', body: 'nascimento=1965-04-04', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      const ck = `lsportal=${(lr.headers.get('set-cookie') ?? '').match(/lsportal=([A-Za-z0-9_-]{32})/)?.[1] ?? ''}`;
      const home = await (await fetch(`${BASE}/portal/`, { headers: { cookie: ck } })).text();
      check('portal: "Sentimos sua falta" com o link de remarcar o exame; a radioterapia (fora do portal) pede para falar com a recepção; a remarcada não aparece',
            home.includes('Sentimos sua falta') && home.includes(`/portal/marcar?proc=${US}`) && home.includes('Radioterapia IMRT') && home.includes('Para remarcar, fale com a recepção')
            && !home.includes('Primeira consulta - Oncologia Clínica</b> ·'), home.slice(home.indexOf('Sentimos'), home.indexOf('Sentimos') + 600));
      void fU2;
      const bfAud = (await q1(`SELECT DISTINCT action FROM audit_logs WHERE entity = 'no_show'`)).map((e: any) => e.action);
      const bfRls = await (async () => { const c = await pool.connect(); try { await c.query('BEGIN'); await c.query('SET LOCAL ROLE ligasystem_app');
        await c.query(`SELECT set_config('app.tenant_id', '10000000-0000-4000-8000-000000000002', true)`);
        const r = await c.query(`SELECT count(*)::int AS n FROM no_show_actions`); await c.query('ROLLBACK'); return r.rows[0].n; } finally { c.release(); } })();
      check('auditoria (tentativa, desfecho) e isolamento (RLS)', ['tentativa', 'desfecho'].every((x) => bfAud.includes(x)) && bfRls === 0, { bfAud, bfRls });
    })();
  }


  section('99. Desempenho: consultas por leitura');
  const acima = [...consultasGet].filter(([, n]) => n > TETO_CONSULTAS_GET).sort((a, b) => b[1] - a[1]);
  check(`${consultasGet.size} rotas GET exercitadas, nenhuma acima de ${TETO_CONSULTAS_GET} consultas`, acima.length === 0, Object.fromEntries(acima));

  console.log(`\n${failed ? '❌' : '✅'} ${passed} verificações OK, ${failed} falha(s)`);
  worker.kill(); receiver.close(); server.close(); await pool.end();
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
