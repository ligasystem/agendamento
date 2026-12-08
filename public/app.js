// LigaSystem — Web UI (Recepção · Farmácia · Faturamento · Admin). Vanilla JS, consome /api/v1.
import { initHub } from './hub.js';
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const badge = (v) => (v ? `<span class="badge b-${esc(v)}">${esc(String(v).replaceAll('_', ' '))}</span>` : '');
const hhmm = (iso) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: state.tz });
const today = () => new Date().toLocaleDateString('sv-SE');
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toLocaleDateString('sv-SE'); };
const state = { key: sessionStorage.getItem('ligasystemKey'), me: null, catalog: null, tz: 'America/Sao_Paulo' };

function toast(msg, err = false) {
  const el = document.createElement('div');
  el.textContent = msg; if (err) el.className = 'err';
  $('#toast').append(el); setTimeout(() => el.remove(), 5000);
}

async function api(method, path, body, extraHeaders = {}) {
  const r = await fetch('/api/v1' + path, {
    method, body: body ? JSON.stringify(body) : undefined,
    headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json', ...extraHeaders },
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(json?.erro?.mensagem ?? `HTTP ${r.status}`);
    e.code = json?.erro?.codigo; e.details = json?.erro?.detalhes; e.status = r.status;
    // Sessão expirou no meio do uso: volta para o login com o aviso
    if (r.status === 401 && state.me) { endSession('Sua sessão foi encerrada (expirou ou o acesso foi alterado). Entre de novo.'); }
    throw e;
  }
  return json;
}
const run = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(`${e.code ? e.code + ': ' : ''}${e.message}`, true); } };

/** Modal genérico: fields = [{name,label,type,options,required}] → objeto com valores ou null. */
function ask(title, html, fields = []) {
  $('#modalBody').innerHTML = `<h2>${esc(title)}</h2>${html ?? ''}` + fields.map((f) => `<label>${esc(f.label)}${
    f.options ? `<select name="${f.name}">${f.options.map((o) => `<option value="${esc(o[0])}">${esc(o[1])}</option>`).join('')}</select>`
              : `<input name="${f.name}" type="${f.type ?? 'text'}" ${f.required ? 'required' : ''} value="${esc(f.value ?? '')}">`}</label>`).join('');
  $('#modalOk').hidden = false;
  return new Promise((resolve) => {
    const dlg = $('#modal');
    dlg.onclose = () => {
      if (dlg.returnValue !== 'ok') return resolve(null);
      const out = {}; fields.forEach((f) => { out[f.name] = $('#modalBody').querySelector(`[name="${f.name}"]`).value.trim(); });
      resolve(out);
    };
    dlg.returnValue = '';
    dlg.showModal();
  });
}

// ------------------------------------------------------------------ login
// A credencial (token de sessão ou chave) fica só nesta aba do navegador (sessionStorage): fechou a aba, saiu.
let keyMode = false;
$('#loginMode').onclick = () => {
  keyMode = !keyMode;
  $('#loginUser').hidden = keyMode; $('#loginKey').hidden = !keyMode;
  $('#loginEmail').required = !keyMode; $('#loginPass').required = !keyMode; $('#apiKey').required = keyMode;
  $('#loginMode').textContent = keyMode ? 'Entrar com e-mail e senha' : 'Entrar com chave de API';
};

$('#loginForm').onsubmit = async (ev) => {
  ev.preventDefault();
  $('#loginError').textContent = '';
  $('#loginBtn').disabled = true;
  const wake = setTimeout(() => { $('#loginWake').hidden = false; }, 2500);   // Render Free hiberna
  try {
    if (keyMode) state.key = $('#apiKey').value.trim();
    else {
      const r = await fetch('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: $('#loginEmail').value.trim(), senha: $('#loginPass').value }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.erro?.mensagem ?? `Falha no login (HTTP ${r.status})`);
      state.key = j.token;
      $('#loginPass').value = '';
    }
    sessionStorage.setItem('ligasystemKey', state.key);
    await boot();
  } catch (e) {
    sessionStorage.removeItem('ligasystemKey'); state.key = null;
    $('#loginError').textContent = e.status === 401 ? 'Chave inválida, desativada ou de hospital inativo.' : e.message;
  } finally { clearTimeout(wake); $('#loginWake').hidden = true; $('#loginBtn').disabled = false; }
};

function endSession(msg) {
  sessionStorage.removeItem('ligasystemKey');
  state.key = null; state.me = null;
  $('#app').hidden = true; $('#pwScreen').hidden = true; $('#login').hidden = false;
  $('#loginError').textContent = msg ?? '';
}

$('#logout').onclick = async () => {
  if (state.me?.tipo_acesso === 'usuario') await api('POST', '/auth/logout').catch(() => {});
  sessionStorage.removeItem('ligasystemKey'); location.reload();
};

// ------------------------------------------------------------------ troca de senha
function showPasswordScreen(forced) {
  $('#login').hidden = true; $('#app').hidden = true; $('#pwScreen').hidden = false;
  $('#pwIntro').textContent = forced ? 'Por segurança, troque a senha provisória antes de continuar.' : 'Escolha uma nova senha.';
  $('#pwCancel').textContent = forced ? 'Sair' : 'Cancelar';
  $('#pwError').textContent = ''; $('#pwForm').reset(); $('#pwOld').focus();
  $('#pwCancel').onclick = () => (forced ? $('#logout').click() : ($('#pwScreen').hidden = true, $('#app').hidden = false));
}
$('#changePw').onclick = () => showPasswordScreen(false);
$('#pwForm').onsubmit = async (ev) => {
  ev.preventDefault();
  if ($('#pwNew').value !== $('#pwNew2').value) { $('#pwError').textContent = 'As duas senhas novas não são iguais'; return; }
  try {
    await api('POST', '/auth/password', { senha_atual: $('#pwOld').value, nova_senha: $('#pwNew').value });
    $('#pwForm').reset(); $('#pwScreen').hidden = true;
    toast('Senha alterada');
    await boot();
  } catch (e) { $('#pwError').textContent = e.message; }
};

async function boot() {
  state.me = await api('GET', '/me');
  if (state.me.papel === 'api_bot_whatsapp') throw new Error('Chave do agente de IA não acessa a interface web');
  if (state.me.troca_senha_obrigatoria) return showPasswordScreen(true);
  state.tz = state.me.fuso_horario;
  state.catalog = await api('GET', '/catalog');
  $('#login').hidden = true; $('#pwScreen').hidden = true; $('#app').hidden = false;
  $('#tenantName').textContent = state.me.tenant;
  $('#userName').textContent = state.me.tipo_acesso === 'usuario' ? state.me.nome : `chave: ${state.me.nome}`;
  $('#changePw').hidden = state.me.tipo_acesso !== 'usuario';
  $('#roleBadge').textContent = state.me.papel;
  document.querySelectorAll('[data-role]').forEach((el) => { el.hidden = state.me.papel !== el.dataset.role; });
  document.querySelectorAll('[data-front]').forEach((el) => { el.hidden = !isFront(); });
  $('#agDate').value = today(); $('#nvIni').value = addDays(today(), 1); $('#nvFim').value = addDays(today(), 14);
  $('#ccDate').value = today(); $('#ltDate').value = today();
  $('#kpiDe').value = addDays(today(), -30); $('#kpiAte').value = addDays(today(), 30);
  $('#repDe').value = addDays(today(), -30); $('#repAte').value = today();
  fillNewForm(); loadAgenda();
  if (!hubPronto) { initHub($('#hubRoot'), { navigate: irPara, getRole: () => state.me?.papel }); hubPronto = true; }
}

// ------------------------------------------------------------------ menu Liga System (tela inicial)
let hubPronto = false;
/** Leva a um submódulo integrado: { tab, agType?, finStatus?, bedKind?, stockCat? } (ver public/modules.js). */
function irPara(ir) {
  const botao = document.querySelector(`#tabs button[data-tab="${ir?.tab}"]`);
  if (!botao) return toast('Esta tela ainda não existe no sistema', true);
  if (botao.hidden) return toast('Seu perfil não tem acesso a esta tela. Fale com o administrador do hospital.', true);
  if (ir.tab === 'agenda') $('#agType').value = ir.agType ?? '';
  if (ir.tab === 'financeiro') $('#finStatus').value = ir.finStatus ?? '';
  if (ir.tab === 'leitos') $('#ltKind').value = ir.bedKind ?? '';
  if (ir.tab === 'estoque') $('#stockCat').value = ir.stockCat ?? '';
  botao.click();
  window.scrollTo({ top: 0 });
}
$('#brandHome').onclick = () => document.querySelector('#tabs button[data-tab="inicio"]').click();

// ------------------------------------------------------------------ abas
document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => {
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab').forEach((t) => { t.hidden = t.id !== `tab-${b.dataset.tab}`; });
  ({ agenda: loadAgenda, pacientes: () => $('#pacBusca').focus(), estoque: loadStock, financeiro: loadFin, fila: loadWait, auditoria: loadAudit,
     cirurgico: loadCC, leitos: loadBeds, indicadores: loadKpi, relatorios: renderReports, usuarios: loadUsers, webhooks: loadHooks })[b.dataset.tab]?.();
});

// ------------------------------------------------------------------ agenda do dia
const TYPE_LABEL = { consulta: 'Consultas', exame: 'Exames (imagem e laboratório)', cirurgia: 'Mapa cirúrgico', medicacao: 'Central de infusão' };
const loadAgenda = run(async () => {
  const qs = new URLSearchParams({ data: $('#agDate').value, tipo: $('#agType').value, status: $('#agStatus').value });
  const { agendamentos } = await api('GET', `/appointments?${qs}`);
  const role = state.me.papel;
  const groups = {};
  agendamentos.forEach((a) => (groups[a.tipo] ??= []).push(a));
  $('#agSummary').textContent = `${agendamentos.length} agendamento(s)`;
  $('#agList').innerHTML = Object.keys(groups).length ? Object.entries(groups).map(([t, list]) => `
    <h3 class="group-title">${TYPE_LABEL[t]}</h3>
    <table><thead><tr><th>Horário</th><th>Paciente</th><th>Procedimento</th><th>Recurso</th><th>Status</th><th>Financeiro</th><th></th></tr></thead><tbody>
    ${list.map((a) => `<tr>
      <td><b>${hhmm(a.start_at)}</b>–${hhmm(a.end_at)}<div class="sub">${esc(a.protocolo)}</div></td>
      <td>${esc(a.paciente)}<div class="sub">${esc(a.prontuario)} ${a.origem === 'whatsapp_ia' ? badge('whatsapp_ia') : ''}</div></td>
      <td>${esc(a.procedimento)}${a.protocolo_terapeutico ? ` <b>${esc(a.protocolo_terapeutico)}</b>` : ''}
          <div class="sub">${esc(a.subtipo)}${a.encaixe_motivo ? ` — ${esc(a.encaixe_motivo)}` : ''}</div>
          ${(a.alertas_estoque ?? []).map((x) => `<div class="sub" style="color:var(--warn)">⚠ ${esc(x)}</div>`).join('')}</td>
      <td>${esc(a.profissional ?? '')}<div class="sub">${esc(a.sala)}${a.poltrona ? ` · ${esc(a.poltrona)}` : ''}${a.equipamento ? ` · ${esc(a.equipamento)}` : ''}</div></td>
      <td>${badge(a.status)}${a.validacao_farmaceutica !== 'nao_aplicavel' ? `<div class="sub">farmácia: ${badge(a.validacao_farmaceutica)}</div>` : ''}</td>
      <td>${badge(a.status_financeiro)}<div class="sub">${esc(a.convenio)}</div></td>
      <td><div class="actions">${actionsFor(a, role)}</div></td></tr>`).join('')}
    </tbody></table>`).join('') : '<p class="muted">Nenhum agendamento para os filtros.</p>';
  document.querySelectorAll('#agList [data-act]').forEach((b) => b.onclick = () => doAction(b.dataset.act, b.dataset.id));
});
['#agDate', '#agType', '#agStatus'].forEach((s) => $(s).onchange = loadAgenda);
$('#agRefresh').onclick = loadAgenda;

function actionsFor(a, role) {
  const btn = (act, label) => `<button class="sm" data-act="${act}" data-id="${a.id}">${label}</button>`;
  const out = [btn('ver', 'Detalhes')];
  const active = ['agendado', 'confirmado'].includes(a.status);
  const front = ['recepcao', 'admin'].includes(role);
  if (front && a.status === 'agendado') out.push(btn('confirm', 'Confirmar'));
  if (front && active) out.push(btn('checkin', 'Check-in'), btn('noshow', 'Falta'), btn('cancel', 'Cancelar'));
  if (front && a.status === 'em_atendimento') out.push(btn('done', 'Realizado'));
  if (['farmacia', 'admin'].includes(role) && a.validacao_farmaceutica === 'pendente') out.push(btn('pharma', 'Validar prescrição'));
  if (['faturamento', 'recepcao', 'admin'].includes(role) && a.status_financeiro === 'pendente_autorizacao') out.push(btn('auth', 'Autorizar guia'));
  return out.join('');
}

const doAction = run(async (act, id) => {
  if (act === 'ver') return showAppointment(await api('GET', `/appointments/${id}`));
  if (act === 'confirm') await api('PATCH', `/appointments/${id}/confirm`, {});
  if (act === 'checkin') await api('PATCH', `/appointments/${id}/status`, { status: 'em_atendimento' });
  if (act === 'done') await api('PATCH', `/appointments/${id}/status`, { status: 'realizado' });
  if (act === 'noshow') await api('PATCH', `/appointments/${id}/status`, { status: 'faltou', motivo: 'Não compareceu' });
  if (act === 'cancel') {
    const r = await ask('Cancelar agendamento', '<p class="muted">Libera o horário, estorna o estoque e avisa a fila de espera.</p>',
                        [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!r?.motivo) return;
    const out = await api('PATCH', `/appointments/${id}/cancel`, r, { 'idempotency-key': crypto.randomUUID() });
    toast(`Cancelado. Itens estornados: ${out.estoque_estornado_itens}; fila notificada: ${out.fila_espera_notificados}`);
  }
  if (act === 'pharma') {
    const r = await ask('Validação farmacêutica', '', [
      { name: 'status', label: 'Parecer', options: [['validado', 'Validado'], ['reprovado', 'Reprovado']] },
      { name: 'motivo', label: 'Observação / motivo' }]);
    if (!r) return;
    await api('PATCH', `/appointments/${id}/pharma-validation`, { status: r.status, motivo: r.motivo || undefined });
  }
  if (act === 'auth') {
    const r = await ask('Autorização da operadora', '', [
      { name: 'status', label: 'Resultado', options: [['autorizado', 'Autorizado'], ['negado', 'Negado']] },
      { name: 'numero_guia', label: 'Nº da guia (TISS)' }, { name: 'senha', label: 'Senha de autorização' },
      { name: 'motivo', label: 'Observação' }]);
    if (!r) return;
    await api('PATCH', `/appointments/${id}/authorization`, Object.fromEntries(Object.entries(r).filter(([, v]) => v)));
  }
  toast('Operação registrada'); loadAgenda();
});

function showAppointment(a) {
  const f = a.financeiro ?? {};
  $('#modalBody').innerHTML = `<h2>${esc(a.procedimento.nome)}</h2>
    <p>${badge(a.status)} ${badge(f.status)} <span class="muted">${esc(a.protocolo)}</span></p>
    <p><b>${esc(a.paciente.nome)}</b> · ${esc(a.paciente.prontuario)} · CPF ${esc(a.paciente.cpf)}<br>
       ${esc(a.dia_semana)}, ${esc(a.inicio_local)} · ${esc(a.local.sala)}${a.local.poltrona ? ' · ' + esc(a.local.poltrona) : ''}
       ${a.profissional ? `<br>${esc(a.profissional.nome)}` : ''}</p>
    ${a.protocolo_terapeutico ? `<p>Protocolo: <b>${esc(a.protocolo_terapeutico.codigo)}</b> — ${esc(a.protocolo_terapeutico.nome)} (ciclo ${esc(a.protocolo_terapeutico.ciclo ?? '-')})</p>` : ''}
    <p><b>Financeiro:</b> ${esc(f.convenio)}${f.plano ? ' · ' + esc(f.plano) : ''} · guia ${esc(f.guia ?? '—')} · previsto R$ ${esc(f.valor_previsto)}</p>
    ${(f.avisos ?? []).map((x) => `<div class="notice warn">${esc(x)}</div>`).join('')}
    <p><b>Estoque:</b></p><ul>${a.estoque.reservas.map((r) => `<li>${esc(r.item)} × ${esc(r.quantidade)} ${badge(r.status)}</li>`).join('') || '<li class="muted">sem itens</li>'}</ul>
    ${a.cirurgia ? `<p><b>Mapa cirúrgico:</b> ${badge(a.cirurgia.status_mapa)} sala ${esc(a.cirurgia.tempo_sala_min)} min · RPA até ${hhmm(a.cirurgia.rpa_fim)} ·
       OPME ${a.cirurgia.opme ? 'sim' : 'não'}<br>Equipe: ${(a.cirurgia.equipe ?? []).map((m) => `${esc(m.nome)} (${esc(m.papel)})`).join(', ')}<br>
       Leito pós-op: ${a.cirurgia.leito_pos_operatorio ? `${esc(a.cirurgia.leito_pos_operatorio.leito)} (${esc(a.cirurgia.leito_pos_operatorio.tipo)})` : '—'}</p>` : ''}
    <p><b>Mensagem enviada ao paciente (WhatsApp):</b></p><pre class="wa">${esc(a.mensagem_whatsapp)}</pre>`;
  $('#modalOk').hidden = true;
  $('#modal').onclose = null; $('#modal').showModal();
}

// ------------------------------------------------------------------ novo agendamento
function fillNewForm() {
  const c = state.catalog;
  const fillProcs = () => {
    const t = $('#nvTipo').value;
    $('#nvProc').innerHTML = c.procedimentos.filter((p) => p.tipo === t)
      .map((p) => `<option value="${p.id}">${esc(p.nome)}</option>`).join('');
    $('#nvProtoWrap').hidden = t !== 'medicacao';
    fillProtos();
  };
  const fillProtos = () => {
    const proc = c.procedimentos.find((p) => p.id === $('#nvProc').value);
    $('#nvProto').innerHTML = c.protocolos_terapeuticos.filter((x) => x.procedimento === proc?.codigo)
      .map((x) => `<option value="${x.codigo}">${esc(x.codigo)} — ${esc(x.nome)} (${x.duracao_minutos} min)</option>`).join('');
  };
  $('#nvTipo').onchange = () => { fillProcs(); fillEncSalas(); };
  $('#nvProc').onchange = () => { fillProtos(); fillEncSalas(); };
  fillProcs(); fillEncSalas();
  $('#nvConv').innerHTML = '<option value="">(do cadastro)</option>' + c.convenios.map((i) => `<option value="${i.id}">${esc(i.nome)}</option>`).join('');
  $('#nvConv').onchange = () => {
    const ins = c.convenios.find((i) => i.id === $('#nvConv').value);
    $('#nvPlano').innerHTML = '<option value="">—</option>' + (ins?.planos ?? []).map((p) => `<option value="${p.id}">${esc(p.nome)}</option>`).join('');
  };
  $('#encProf').innerHTML = '<option value="">(nenhum)</option>' +
    c.profissionais.map((p) => `<option value="${p.id}">${esc(p.nome)}</option>`).join('');
}

/** Encaixe: só as salas do tipo que o procedimento escolhido exige. */
function fillEncSalas() {
  const proc = state.catalog.procedimentos.find((p) => p.id === $('#nvProc').value);
  $('#encSala').innerHTML = (state.catalog.salas ?? []).filter((s) => !proc || s.tipo === proc.tipo_sala)
    .map((s) => `<option value="${s.id}">${esc(s.nome)}</option>`).join('');
}

/** "2026-12-10T08:00" no fuso do hospital → instante ISO (UTC), sem depender do fuso do computador. */
function localToIso(local, tz) {
  const [d, t] = local.split('T');
  const [Y, M, D] = d.split('-').map(Number); const [h, m] = t.split(':').map(Number);
  const guess = Date.UTC(Y, M - 1, D, h, m);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  return new Date(guess - (shown - guess)).toISOString();
}

function patientRef() {
  if (!state.patient) throw new Error('Selecione o paciente (busque por nome, CPF ou telefone)');
  return { id: state.patient.id };
}

$('#searchForm').onsubmit = run(async (ev) => {
  ev.preventDefault();
  const f = new FormData($('#searchForm'));
  const qs = new URLSearchParams();
  for (const [k, v] of f.entries()) if (v && !(k === 'protocolo' && f.get('tipo') !== 'medicacao')) qs.set(k, v);
  if (state.patient) qs.set('paciente_id', state.patient.id);
  qs.set('limite', '40');
  const data = await api('GET', `/availability?${qs}`);
  $('#searchResult').innerHTML = data.resultados.map((r, i) => {
    const cov = r.cobertura;
    return `<h2>${esc(r.procedimento.nome)}${r.protocolo ? ` — ${esc(r.protocolo.codigo)}` : ''}</h2>
      <p class="muted">Ocupação do recurso: ${r.duracao_minutos} min ${data.paciente_identificado ? '· paciente identificado' : '· paciente não identificado (sem checagem de conflito/carteirinha)'}</p>
      ${r.bloqueios.map((b) => `<div class="notice err"><b>${esc(b.codigo)}</b> — ${esc(b.mensagem)}</div>`).join('')}
      <div class="notice ${cov.tipo_pagamento === 'particular' ? 'info' : 'ok'}">
        <b>${cov.tipo_pagamento === 'particular' ? 'Particular' : esc(cov.convenio?.nome) + (cov.plano ? ' · ' + esc(cov.plano.nome) : '')}</b>
        · ${cov.coberto ? 'coberto' : 'NÃO coberto'} · status inicial: ${badge(cov.status_financeiro_inicial)} · previsto R$ ${esc(cov.valor_previsto)}</div>
      ${cov.avisos.map((x) => `<div class="notice warn">${esc(x)}</div>`).join('')}
      <div class="notice ${r.estoque.status === 'alerta' ? 'warn' : r.estoque.status === 'insuficiente' ? 'err' : 'ok'}">Estoque: ${badge(r.estoque.status)} ${r.estoque.alertas.map(esc).join(' · ')}</div>
      ${r.validacao_farmaceutica !== 'nao_aplicavel' ? '<div class="notice info">Exige validação farmacêutica antes da infusão</div>' : ''}
      ${r.preparo ? `<details><summary>Preparo: ${esc(r.preparo.titulo)}</summary><pre class="wa">${esc(r.preparo.texto_whatsapp)}</pre></details>` : ''}
      ${r.sugestao ? `<div class="notice warn">${esc(r.sugestao)}</div>` : ''}
      <div class="slots">${r.slots.map((s, j) => `<button class="slot" data-r="${i}" data-s="${j}">
        <b>${esc(s.inicio_local)}</b><small>${esc(s.dia_semana)}</small><br>
        <small>${esc(s.profissional?.nome ?? s.local.equipamento ?? s.local.sala)}${s.local.poltrona ? ' · ' + esc(s.local.poltrona) : ''}</small>
        ${s.leito_pos_operatorio_reservavel ? '<br><small>leito pós-op ✓</small>' : ''}</button>`).join('')}</div>`;
  }).join('<hr>');
  document.querySelectorAll('.slot').forEach((b) => b.onclick = () => book(data.resultados[b.dataset.r], data.resultados[b.dataset.r].slots[b.dataset.s]));
});

const book = run(async (res, slot) => {
  patientRef();   // falha cedo, antes de abrir o formulário, se não houver paciente
  const fields = [];
  if (res.procedimento.tipo === 'consulta')
    fields.push({ name: 'subtipo', label: 'Tipo de consulta', options: [['', '(padrão do procedimento)'], ['primeira_consulta', 'Primeira consulta'], ['retorno', 'Retorno'], ['parecer', 'Parecer']] });
  if (res.procedimento.tipo === 'medicacao') fields.push({ name: 'ciclo', label: 'Ciclo', type: 'number', value: '1' });
  if (res.cobertura.exige_autorizacao) fields.push({ name: 'guia', label: 'Nº da guia (opcional)' }, { name: 'senha', label: 'Senha de autorização (se já liberada)' });
  fields.push({ name: 'observacoes', label: 'Observações' });
  const r = await ask(`Agendar ${res.procedimento.nome}`, `<p><b>${esc(slot.inicio_local)}</b> · ${esc(slot.local.sala)}${slot.profissional ? ' · ' + esc(slot.profissional.nome) : ''}</p>`, fields);
  if (!r) return;
  const f = new FormData($('#searchForm'));
  const body = { slot_token: slot.slot_token, paciente: patientRef(), aceita_particular: $('#nvParticular').checked,
                 convenio_id: f.get('convenio_id') || undefined, plano_id: f.get('plano_id') || undefined,
                 subtipo: r.subtipo || undefined, ciclo: r.ciclo ? Number(r.ciclo) : undefined, observacoes: r.observacoes || undefined,
                 guia: r.guia ? { numero: r.guia, senha: r.senha || undefined } : undefined };
  const out = await api('POST', '/appointments', body, { 'idempotency-key': crypto.randomUUID() });
  toast(`Agendado: ${out.protocolo}`); showAppointment(out);
});

$('#encBtn').onclick = run(async () => {
  const proc = $('#nvProc').value;
  const inicio = $('#encInicio').value;
  if (!inicio) throw new Error('Informe o início do encaixe');
  const out = await api('POST', '/appointments', {
    procedimento_id: proc, inicio: localToIso(inicio, state.tz), sala_id: $('#encSala').value,
    profissional_id: $('#encProf').value || undefined,
    protocolo: $('#nvTipo').value === 'medicacao' ? ($('#nvProto').value || undefined) : undefined,
    subtipo: 'encaixe', encaixe_motivo: $('#encMotivo').value, paciente: patientRef(), aceita_particular: $('#nvParticular').checked,
  }, { 'idempotency-key': crypto.randomUUID() });
  toast(`Encaixe registrado: ${out.protocolo}`); showAppointment(out);
});

// ------------------------------------------------------------------ pacientes
const isFront = () => ['recepcao', 'admin'].includes(state.me?.papel);
const fmtDate = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
const fmtCpf = (c) => (c ? c.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4') : '');
const fmtPhone = (t) => (t ? t.replace(/^\+55(\d{2})(\d{4,5})(\d{4})$/, '($1) $2-$3') : '');

/** Formulário de cadastro/edição. Fica aberto até salvar com sucesso ou fechar. Devolve o paciente salvo ou null. */
function patientForm(p = null) {
  const c = state.catalog;
  const v = (k) => esc(p?.[k] ?? '');
  $('#modalBody').innerHTML = `<h2>${p ? 'Editar paciente' : 'Novo paciente'}</h2>
    <label>Nome completo <input name="nome" required value="${v('nome')}"></label>
    <div class="row">
      <label>CPF <input name="cpf" required inputmode="numeric" placeholder="somente números" value="${v('cpf')}"></label>
      <label>Nascimento <input name="data_nascimento" type="date" required value="${v('data_nascimento')}"></label>
    </div>
    <div class="row">
      <label>WhatsApp (com DDD) <input name="telefone" required inputmode="tel" placeholder="11999990000" value="${esc(fmtPhone(p?.telefone))}"></label>
      <label>E-mail <input name="email" type="email" value="${v('email')}"></label>
    </div>
    <label>Prontuário <input name="prontuario" placeholder="${p ? '' : 'em branco = gerado automaticamente'}" value="${v('prontuario')}"></label>
    <div class="row">
      <label>Convênio <select name="convenio_id"><option value="">Particular / sem convênio</option>${
        c.convenios.filter((i) => i.tipo !== 'particular').map((i) => `<option value="${i.id}" ${p?.convenio_id === i.id ? 'selected' : ''}>${esc(i.nome)}</option>`).join('')}</select></label>
      <label>Plano <select name="plano_id"></select></label>
    </div>
    <div class="row">
      <label>Carteirinha <input name="carteirinha" value="${v('carteirinha')}"></label>
      <label>Validade <input name="carteirinha_validade" type="date" value="${v('carteirinha_validade')}"></label>
    </div>
    <p class="error" id="pfErr"></p>`;
  const body = $('#modalBody');
  const conv = body.querySelector('[name=convenio_id]');
  const fillPlans = (sel) => {
    const ins = c.convenios.find((i) => i.id === conv.value);
    body.querySelector('[name=plano_id]').innerHTML = '<option value="">—</option>' +
      (ins?.planos ?? []).map((pl) => `<option value="${pl.id}" ${sel === pl.id ? 'selected' : ''}>${esc(pl.nome)}</option>`).join('');
  };
  conv.onchange = () => fillPlans(null); fillPlans(p?.plano_id);
  $('#modalOk').hidden = false;

  return new Promise((resolve) => {
    const dlg = $('#modal');
    let saved = null;
    $('#modalOk').onclick = async (ev) => {
      ev.preventDefault();
      const data = Object.fromEntries([...body.querySelectorAll('[name]')].map((el) => [el.name, el.value.trim()]));
      try {
        saved = p ? await api('PATCH', `/patients/${p.id}`, data) : await api('POST', '/patients', data);
        dlg.close('ok');
      } catch (e) {
        $('#pfErr').textContent = e.details?.length ? e.details.map((d) => `${d.campo}: ${d.mensagem}`).join(' · ') : e.message;
      }
    };
    dlg.onclose = () => { $('#modalOk').onclick = null; resolve(saved); };
    dlg.returnValue = '';
    dlg.showModal();
  });
}

const patientCard = (p) => `<b>${esc(p.nome)}</b> · ${esc(p.prontuario)}<div class="sub">CPF ${esc(fmtCpf(p.cpf))} · ${
  esc(fmtDate(p.data_nascimento))} · ${esc(fmtPhone(p.telefone))}</div><div class="sub">${p.convenio ? esc(p.convenio) +
  (p.plano ? ' · ' + esc(p.plano) : '') + (p.carteirinha_validade ? ` · carteirinha até ${esc(fmtDate(p.carteirinha_validade))}` : '') : 'Particular'}</div>`;

const loadPatients = run(async (term) => {
  if (!term || term.length < 2) return;
  const { pacientes } = await api('GET', `/patients?busca=${encodeURIComponent(term)}`);
  state.pacList = pacientes;
  $('#pacList').innerHTML = table([
    ['Paciente', (p) => patientCard(p)],
    ['', (p) => `<div class="actions"><button class="sm primary" data-pac-book="${p.id}">Agendar</button>${
      isFront() ? `<button class="sm" data-pac-edit="${p.id}">Editar</button>` : ''}</div>`],
  ], pacientes) + (pacientes.length ? '' : `<p class="muted">Ninguém encontrado. ${isFront() ? 'Use "Novo paciente".' : ''}</p>`);
  document.querySelectorAll('[data-pac-book]').forEach((b) => b.onclick = () => {
    selectPatient(state.pacList.find((p) => p.id === b.dataset.pacBook));
    document.querySelector('#tabs [data-tab="novo"]').click();
  });
  document.querySelectorAll('[data-pac-edit]').forEach((b) => b.onclick = run(async () => {
    const saved = await patientForm(state.pacList.find((p) => p.id === b.dataset.pacEdit));
    if (saved) { toast('Cadastro atualizado'); if (state.patient?.id === saved.id) selectPatient(saved); loadPatients($('#pacBusca').value.trim()); }
  }));
});
$('#pacSearch').onsubmit = (ev) => { ev.preventDefault(); loadPatients($('#pacBusca').value.trim()); };
$('#pacNovo').onclick = run(async () => {
  const saved = await patientForm();
  if (!saved) return;
  toast(`Paciente cadastrado: ${saved.prontuario}`);
  $('#pacBusca').value = saved.cpf; loadPatients(saved.cpf);
});

/** Paciente escolhido para o agendamento: a busca de horários já checa conflito e carteirinha dele. */
function selectPatient(p) {
  state.patient = p;
  $('#nvPacRes').innerHTML = '';
  $('#nvPacBusca').value = '';
  $('#nvPacSel').hidden = !p;
  if (!p) return;
  $('#nvPacSel').innerHTML = `${patientCard(p)}<button type="button" class="link" id="nvPacTroca">Trocar paciente</button>`;
  $('#nvPacTroca').onclick = () => { selectPatient(null); $('#nvPacBusca').focus(); };
}

$('#nvPacBusca').onkeydown = run(async (ev) => {
  if (ev.key !== 'Enter') return;
  ev.preventDefault();
  const term = $('#nvPacBusca').value.trim();
  if (term.length < 2) return;
  const { pacientes } = await api('GET', `/patients?busca=${encodeURIComponent(term)}`);
  $('#nvPacRes').innerHTML = pacientes.map((p, i) => `<button type="button" class="pick" data-i="${i}">${patientCard(p)}</button>`).join('') +
    (isFront() ? `<button type="button" class="link" id="nvPacNovo">+ Cadastrar novo paciente</button>` : '') +
    (pacientes.length ? '' : '<p class="muted">Ninguém encontrado.</p>');
  $('#nvPacRes').querySelectorAll('.pick').forEach((b) => b.onclick = () => selectPatient(pacientes[b.dataset.i]));
  if ($('#nvPacNovo')) $('#nvPacNovo').onclick = run(async () => { const s = await patientForm(); if (s) selectPatient(s); });
});

// ------------------------------------------------------------------ estoque / financeiro / fila / auditoria / webhooks
const table = (cols, rows) => `<table><thead><tr>${cols.map((c) => `<th>${c[0]}</th>`).join('')}</tr></thead><tbody>${
  rows.map((r) => `<tr>${cols.map((c) => `<td>${c[1](r)}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${cols.length}" class="muted">Nada aqui.</td></tr>`}</tbody></table>`;

const loadStock = run(async () => {
  const cat = $('#stockCat').value;
  const itens = (await api('GET', '/inventory')).itens.filter((i) => !cat || i.categoria === cat);
  $('#stockList').innerHTML = table([
    ['Item', (i) => `${esc(i.nome)}<div class="sub">${esc(i.codigo)} · lote ${esc(i.lote ?? '—')}${i.validade ? ' · val. ' + esc(i.validade) : ''}</div>`],
    ['Categoria', (i) => esc(i.categoria)], ['Saldo', (i) => `${i.saldo} ${esc(i.unidade)}`], ['Reservado', (i) => i.reservado],
    ['Disponível', (i) => `<b>${i.disponivel}</b>`], ['Mínimo', (i) => i.minimo], ['Situação', (i) => badge(i.situacao)],
    ['', (i) => ['farmacia', 'admin'].includes(state.me.papel) ? `<button class="sm" data-entry="${i.id}">Entrada</button>` : ''],
  ], itens);
  document.querySelectorAll('[data-entry]').forEach((b) => b.onclick = run(async () => {
    const r = await ask('Entrada de estoque', '', [{ name: 'quantidade', label: 'Quantidade', type: 'number', required: true }, { name: 'lote', label: 'Lote' }, { name: 'nota', label: 'Nota fiscal / observação' }]);
    if (!r?.quantidade) return;
    await api('POST', `/inventory/${b.dataset.entry}/entries`, { quantidade: Number(r.quantidade), lote: r.lote || undefined, nota: r.nota || undefined });
    toast('Entrada registrada'); loadStock();
  }));
});
$('#stockCat').onchange = loadStock; $('#stockRefresh').onclick = loadStock;

const loadFin = run(async () => {
  const { registros } = await api('GET', `/financial?status=${$('#finStatus').value}`);
  $('#finList').innerHTML = table([
    ['Agendamento', (f) => `${esc(f.protocolo)}<div class="sub">${new Date(f.start_at).toLocaleString('pt-BR', { timeZone: state.tz })}</div>`],
    ['Paciente', (f) => esc(f.paciente)], ['Procedimento', (f) => esc(f.procedimento)],
    ['Convênio', (f) => `${esc(f.convenio)}<div class="sub">${esc(f.plano ?? '')}</div>`],
    ['Guia / senha', (f) => `${esc(f.guia ?? '—')}<div class="sub">${esc(f.senha ?? '')}</div>`],
    ['Valor', (f) => `R$ ${esc(f.valor_previsto)}${f.coparticipacao ? `<div class="sub">copart. R$ ${esc(f.coparticipacao)}</div>` : ''}`],
    ['Status', (f) => `${badge(f.status)}<div class="sub">agenda: ${esc(f.status_agendamento)}</div>${(f.avisos ?? []).map((a) => `<div class="sub">⚠ ${esc(a)}</div>`).join('')}`],
    ['', (f) => f.status === 'particular_pendente' ? `<button class="sm" data-pay="${f.id}">Registrar pagamento</button>`
      : f.status === 'pendente_autorizacao' ? `<button class="sm" data-auth="${f.agendamento_id}">Autorizar</button>` : ''],
  ], registros);
  document.querySelectorAll('[data-pay]').forEach((b) => b.onclick = run(async () => {
    const r = await ask('Pagamento particular', '', [{ name: 'forma', label: 'Forma', options: [['pix', 'PIX'], ['cartao', 'Cartão'], ['dinheiro', 'Dinheiro'], ['boleto', 'Boleto']] }]);
    if (!r) return; await api('PATCH', `/financial/${b.dataset.pay}/payment`, r); toast('Pagamento registrado'); loadFin();
  }));
  document.querySelectorAll('[data-auth]').forEach((b) => b.onclick = async () => { await doAction('auth', b.dataset.auth); loadFin(); });
});
$('#finStatus').onchange = loadFin; $('#finRefresh').onclick = loadFin;

const loadWait = run(async () => {
  const { fila } = await api('GET', '/waitlist');
  $('#waitList').innerHTML = table([
    ['Prioridade', (w) => badge(w.prioridade)], ['Paciente', (w) => `${esc(w.paciente)}<div class="sub">${esc(w.telefone)}</div>`],
    ['Solicitação', (w) => `${esc(w.tipo)} — ${esc(w.procedimento ?? w.especialidade ?? '')}<div class="sub">período: ${esc(w.periodo)}</div>`],
    ['Origem', (w) => badge(w.origem)], ['Desde', (w) => new Date(w.created_at).toLocaleString('pt-BR', { timeZone: state.tz })],
    ['Status', (w) => `${badge(w.status)}${w.notified_at ? `<div class="sub">avisado ${new Date(w.notified_at).toLocaleString('pt-BR', { timeZone: state.tz })}</div>` : ''}`],
  ], fila);
});

const loadAudit = run(async () => {
  const { eventos } = await api('GET', '/audit?limite=200');
  $('#auditList').innerHTML = table([
    ['Quando', (e) => new Date(e.created_at).toLocaleString('pt-BR', { timeZone: state.tz })],
    ['Entidade', (e) => `${esc(e.entidade)}<div class="sub">${esc(e.entidade_id)}</div>`], ['Ação', (e) => esc(e.acao)],
    ['Status', (e) => `${badge(e.status_anterior)} → ${badge(e.status_novo)}`], ['Origem', (e) => badge(e.origem)],
    ['Ator', (e) => esc(e.ator)], ['Motivo', (e) => esc(e.motivo ?? '')],
  ], eventos);
});

// ------------------------------------------------------------------ centro cirúrgico
const PAPEL_EQUIPE = { cirurgiao: 'Cirurgião', auxiliar: 'Auxiliar', anestesista: 'Anestesista', instrumentador: 'Instrumentador', enfermeiro: 'Enfermagem' };
const dataHora = (iso) => new Date(iso).toLocaleString('pt-BR', { timeZone: state.tz, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

const loadCC = run(async () => {
  const { salas, total } = await api('GET', `/surgeries/map?data=${$('#ccDate').value}`);
  const front = isFront();
  $('#ccSummary').textContent = `${total} cirurgia(s) em ${salas.length} sala(s)`;
  $('#ccList').innerHTML = salas.length ? salas.map(({ sala, cirurgias }) => `
    <h3 class="group-title">${esc(sala)}</h3>
    ${table([
      ['Horário', (c) => `<b>${hhmm(c.start_at)}</b>–${hhmm(c.end_at)}<div class="sub">${esc(c.protocolo)} · sala ${c.minutos_sala} min</div>`],
      ['Paciente', (c) => `${esc(c.paciente)}<div class="sub">${esc(c.prontuario)}</div>`],
      ['Procedimento', (c) => `${esc(c.procedimento)}<div class="sub">${esc(c.codigo)}${c.lateralidade ? ' · ' + esc(c.lateralidade.replaceAll('_', ' ')) : ''}${c.anestesia ? ' · anestesia ' + esc(c.anestesia) : ''}${c.opme ? ' · <b>OPME</b>' : ''}</div>`],
      ['Equipe', (c) => c.equipe.map((m) => `${esc(m.nome)} <span class="sub">${esc(PAPEL_EQUIPE[m.papel] ?? m.papel)}</span>`).join('<br>') || '—'],
      ['RPA / leito', (c) => `${c.rpa_inicio ? `RPA ${hhmm(c.rpa_inicio)}${c.rpa_fim ? '–' + hhmm(c.rpa_fim) : ''}` : '—'}${c.leito ? `<div class="sub">${esc(c.leito.leito)} (${esc(c.leito.tipo)}) ${badge(c.leito.status)}</div>` : ''}`],
      ['Status', (c) => `${badge(c.status_mapa)}<div class="sub">agenda: ${esc(c.status)}</div><div class="sub">${badge(c.status_financeiro)}</div>`],
      ['', (c) => `<div class="actions">${actionsFor({ id: c.agendamento_id, status: c.status, validacao_farmaceutica: 'nao_aplicavel', status_financeiro: c.status_financeiro }, state.me.papel)}${
        front && c.status_mapa === 'em_sala' ? `<button class="sm" data-rpa="${c.id}">Enviar à RPA</button>` : ''}</div>`],
    ], cirurgias)}`).join('') : '<p class="muted">Nenhuma cirurgia neste dia.</p>';
  document.querySelectorAll('#ccList [data-act]').forEach((b) => b.onclick = async () => { await doAction(b.dataset.act, b.dataset.id); loadCC(); });
  document.querySelectorAll('#ccList [data-rpa]').forEach((b) => b.onclick = run(async () => {
    await api('PATCH', `/surgeries/${b.dataset.rpa}/rpa`); toast('Paciente na recuperação pós-anestésica'); loadCC();
  }));
});
$('#ccDate').onchange = loadCC; $('#ccRefresh').onclick = loadCC;

// ------------------------------------------------------------------ gestão de leitos
const TIPO_LEITO = { enfermaria: 'Enfermaria', apartamento: 'Apartamento', uti: 'UTI' };
const loadBeds = run(async () => {
  const kind = $('#ltKind').value;
  const leitos = (await api('GET', `/beds/map?data=${$('#ltDate').value}`)).leitos.filter((b) => !kind || b.tipo === kind);
  const conta = (s) => leitos.filter((b) => b.situacao === s).length;
  const resumo = { total: leitos.length, livres: conta('livre'), reservados: conta('reservado'), ocupados: conta('ocupado') };
  const front = isFront();
  $('#ltSummary').textContent = `${resumo.total} leito(s): ${resumo.livres} livre(s), ${resumo.reservados} reservado(s), ${resumo.ocupados} ocupado(s)`;
  const unidades = {};
  leitos.forEach((b) => (unidades[b.unidade ?? 'Sem unidade'] ??= []).push(b));
  $('#ltList').innerHTML = leitos.length ? Object.entries(unidades).map(([u, lista]) => `
    <h3 class="group-title">${esc(u)}</h3>
    <div class="beds">${lista.map((b) => `<div class="bed ${esc(b.situacao)}">
      <h4>${esc(b.leito)} ${badge(b.situacao)}</h4><div class="sub">${esc(TIPO_LEITO[b.tipo] ?? b.tipo)}</div>
      ${b.reservas.map((r) => `<div class="res"><b>${esc(r.paciente)}</b> <span class="sub">${esc(r.prontuario)}</span>
        <div class="sub">${esc(r.procedimento)} · ${esc(r.protocolo)}</div>
        <div class="sub">${dataHora(r.inicio)} → ${dataHora(r.fim)}</div>
        ${front ? `<div class="actions">${r.status === 'reservado' ? `<button class="sm" data-bed="${r.id}" data-st="ocupado">Internar</button>` : ''}
          <button class="sm" data-bed="${r.id}" data-st="liberado">${r.status === 'ocupado' ? 'Alta / liberar' : 'Liberar reserva'}</button></div>` : ''}
      </div>`).join('')}</div>`).join('')}</div>`).join('') : '<p class="muted">Nenhum leito cadastrado.</p>';
  document.querySelectorAll('#ltList [data-bed]').forEach((b) => b.onclick = run(async () => {
    let motivo;
    if (b.dataset.st === 'liberado') {
      const r = await ask('Liberar leito', '<p class="muted">O leito volta a ficar livre para novas reservas.</p>', [{ name: 'motivo', label: 'Motivo (alta, transferência, cancelamento…)', required: true }]);
      if (!r?.motivo) return; motivo = r.motivo;
    }
    await api('PATCH', `/bed-reservations/${b.dataset.bed}`, { status: b.dataset.st, motivo });
    toast(b.dataset.st === 'ocupado' ? 'Paciente internado' : 'Leito liberado'); loadBeds();
  }));
});
$('#ltDate').onchange = loadBeds; $('#ltKind').onchange = loadBeds; $('#ltRefresh').onclick = loadBeds;

// ------------------------------------------------------------------ indicadores hospitalares
const fmtPct = (v) => (v === null || v === undefined ? '—' : `${String(v).replace('.', ',')}%`);
const ORIGEM = { whatsapp_ia: 'WhatsApp (IA)', recepcao: 'Recepção', sistema: 'Sistema' };
const loadKpi = run(async () => {
  const k = await api('GET', `/indicators?de=${$('#kpiDe').value}&ate=${$('#kpiAte').value}`);
  const a = k.agendamentos, t = k.taxas;
  const card = (valor, rotulo, cls = '') => `<div class="kpi ${cls}"><b>${valor}</b><span>${rotulo}</span></div>`;
  const barra = (v) => `<div class="bar ${v > 85 ? 'high' : ''}"><i style="width:${Math.min(v ?? 0, 100)}%"></i></div>`;
  $('#kpiBody').innerHTML = `
    <div class="kpis">
      ${card(a.total, 'agendamentos no período')}
      ${card(a.realizados, 'realizados')}
      ${card(fmtPct(t.absenteismo_pct), 'absenteísmo (faltas ÷ atendimentos fechados)', t.absenteismo_pct > 15 ? 'err' : t.absenteismo_pct > 8 ? 'warn' : '')}
      ${card(fmtPct(t.cancelamento_pct), 'cancelamentos', t.cancelamento_pct > 15 ? 'warn' : '')}
      ${card(fmtPct(t.reagendamento_pct), 'reagendamentos')}
      ${card(fmtPct(t.confirmacao_pct), 'confirmados (entre os não cancelados)')}
      ${card(a.antecedencia_media_dias === null ? '—' : String(a.antecedencia_media_dias).replace('.', ',') + ' d', 'antecedência média (lead time)')}
      ${card(fmtPct(k.leitos.ocupacao_pct), `ocupação de leitos (${k.leitos.ativos} ativos)`)}
    </div>
    <div class="grid2">
      <div class="card"><h3 class="group-title" style="margin-top:0">Ocupação da grade</h3>${table([
        ['Agenda', (o) => esc(TYPE_LABEL[o.tipo] ?? o.tipo)], ['Agendamentos', (o) => o.agendamentos],
        ['Horas ocupadas / grade', (o) => `${Math.round(o.minutos_ocupados / 60)} h / ${Math.round(o.minutos_grade / 60)} h`],
        ['Ocupação', (o) => `${barra(o.ocupacao_pct)}<div class="sub">${fmtPct(o.ocupacao_pct)}</div>`]], k.ocupacao)}
        <p class="muted small">Na central de infusão a grade conta uma vez por poltrona ou leito ativo. Encaixes podem passar de 100%.</p></div>
      <div class="card"><h3 class="group-title" style="margin-top:0">Canal de origem</h3>${table([
        ['Canal', (o) => esc(ORIGEM[o.origem] ?? o.origem)], ['Agendamentos', (o) => o.total],
        ['Participação', (o) => `${barra(o.participacao_pct)}<div class="sub">${fmtPct(o.participacao_pct)}</div>`],
        ['Faltas', (o) => o.faltas]], k.origem)}
        <p class="muted small">${a.em_aberto} agendamento(s) ainda em aberto · ${a.encaixes} encaixe(s) · ${a.cancelados} cancelado(s) · ${a.faltas} falta(s).</p></div>
    </div>`;
});
['#kpiDe', '#kpiAte'].forEach((s) => $(s).onchange = loadKpi); $('#kpiRefresh').onclick = loadKpi;

// ------------------------------------------------------------------ relatórios (CSV)
const RELATORIOS = [
  ['agenda', 'Agenda completa', 'Todos os agendamentos do período, com paciente, recurso, convênio e status.'],
  ['faltas', 'Faltas (absenteísmo)', 'Pacientes que não compareceram, para busca ativa e remarcação.'],
  ['financeiro', 'Financeiro', 'Guias, senhas, valores previstos e coparticipação por atendimento.'],
  ['estoque', 'Movimentações de estoque', 'Entradas, reservas, baixas e estornos, com responsável e agendamento.'],
  ['producao', 'Produção por profissional', 'Atendimentos realizados por profissional e procedimento (inclui a equipe cirúrgica), base para os repasses.'],
];
function renderReports() {
  $('#repList').innerHTML = RELATORIOS.map(([id, nome, desc]) => `<div class="card"><h3>${esc(nome)}</h3>
    <p class="muted small">${esc(desc)}</p><button class="primary sm" data-rep="${id}">Baixar CSV</button></div>`).join('');
  document.querySelectorAll('[data-rep]').forEach((b) => b.onclick = run(async () => {
    const qs = new URLSearchParams({ de: $('#repDe').value, ate: $('#repAte').value });
    const r = await fetch(`/api/v1/reports/${b.dataset.rep}?${qs}`, { headers: { authorization: `Bearer ${state.key}` } });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j?.erro?.mensagem ?? `HTTP ${r.status}`), { code: j?.erro?.codigo }); }
    const nome = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? `${b.dataset.rep}.csv`;
    const url = URL.createObjectURL(await r.blob());
    Object.assign(document.createElement('a'), { href: url, download: nome }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    toast(`${nome}: ${r.headers.get('x-total-linhas') ?? '?'} linha(s)`);
  }));
}

// ------------------------------------------------------------------ usuários (admin)
const PAPEIS = [['recepcao', 'Recepção'], ['farmacia', 'Farmácia'], ['faturamento', 'Faturamento'], ['admin', 'Administrador']];
const papelNome = (p) => PAPEIS.find((x) => x[0] === p)?.[1] ?? p;

/** Mostra a senha provisória uma única vez, com botão de copiar. */
function showTempPassword(u, senha, title) {
  $('#modalBody').innerHTML = `<h2>${esc(title)}</h2>
    <p><b>${esc(u.nome)}</b> · ${esc(u.email)} · ${esc(papelNome(u.papel))}</p>
    <div class="notice warn">Senha provisória (aparece só agora): <code id="tmpPw" class="pw">${esc(senha)}</code>
      <button type="button" class="sm" id="copyPw">Copiar</button></div>
    <p class="muted small">Entregue pessoalmente ou por um canal seguro. No primeiro acesso o sistema pede uma senha nova.</p>`;
  $('#copyPw').onclick = () => navigator.clipboard?.writeText(senha).then(() => toast('Senha copiada'));
  $('#modalOk').hidden = true; $('#modal').onclose = null; $('#modal').showModal();
}

const loadUsers = run(async () => {
  const { usuarios } = await api('GET', '/users');
  state.users = usuarios;
  $('#userList').innerHTML = table([
    ['Nome', (u) => `<b>${esc(u.nome)}</b><div class="sub">${esc(u.email)}</div>`],
    ['Papel', (u) => esc(papelNome(u.papel))],
    ['Situação', (u) => `${badge(u.ativo ? 'ativo' : 'inativo')}${
      u.troca_senha_pendente ? '<div class="sub">aguardando primeiro acesso</div>' : ''}`],
    ['Último acesso', (u) => (u.ultimo_acesso ? new Date(u.ultimo_acesso).toLocaleString('pt-BR', { timeZone: state.tz }) : '<span class="muted">nunca</span>')],
    ['', (u) => u.email === state.me.email ? '<span class="muted small">você</span>' : `<div class="actions">
      <button class="sm" data-u-edit="${u.id}">Editar</button>
      <button class="sm" data-u-toggle="${u.id}">${u.ativo ? 'Desativar' : 'Reativar'}</button>
      <button class="sm" data-u-reset="${u.id}">Redefinir senha</button></div>`],
  ], usuarios);
  const find = (id) => state.users.find((u) => u.id === id);
  document.querySelectorAll('[data-u-edit]').forEach((b) => b.onclick = run(async () => {
    const u = find(b.dataset.uEdit);
    const r = await ask('Editar usuário', `<p class="muted">${esc(u.email)}</p>`, [
      { name: 'nome', label: 'Nome', value: u.nome, required: true },
      { name: 'papel', label: 'Papel', options: [[u.papel, papelNome(u.papel)], ...PAPEIS.filter((p) => p[0] !== u.papel)] }]);
    if (!r) return;
    await api('PATCH', `/users/${u.id}`, { nome: r.nome, papel: r.papel });
    toast(r.papel !== u.papel ? 'Papel alterado: vale a partir do próximo login dele' : 'Usuário atualizado'); loadUsers();
  }));
  document.querySelectorAll('[data-u-toggle]').forEach((b) => b.onclick = run(async () => {
    const u = find(b.dataset.uToggle);
    if (u.ativo && !confirm(`Desativar ${u.nome}? A pessoa perde o acesso na hora.`)) return;
    await api('PATCH', `/users/${u.id}`, { ativo: !u.ativo });
    toast(u.ativo ? 'Usuário desativado' : 'Usuário reativado'); loadUsers();
  }));
  document.querySelectorAll('[data-u-reset]').forEach((b) => b.onclick = run(async () => {
    const u = find(b.dataset.uReset);
    if (!confirm(`Gerar uma senha provisória nova para ${u.nome}? As sessões abertas dele serão encerradas.`)) return;
    const out = await api('POST', `/users/${u.id}/reset-password`);
    showTempPassword(out.usuario, out.senha_provisoria, 'Senha redefinida'); loadUsers();
  }));
});

$('#userNew').onclick = run(async () => {
  const r = await ask('Novo usuário', '<p class="muted small">O sistema gera uma senha provisória; no primeiro acesso a pessoa escolhe a dela.</p>', [
    { name: 'nome', label: 'Nome completo', required: true },
    { name: 'email', label: 'E-mail (é o login)', type: 'email', required: true },
    { name: 'papel', label: 'Papel', options: PAPEIS }]);
  if (!r) return;
  const out = await api('POST', '/users', r);
  showTempPassword(out.usuario, out.senha_provisoria, 'Usuário criado'); loadUsers();
});

const loadHooks = run(async () => {
  const { eventos } = await api('GET', '/webhooks/outbox');
  $('#hookList').innerHTML = table([
    ['#', (e) => e.id], ['Evento', (e) => esc(e.event_type)], ['Status', (e) => badge(e.status)], ['Tentativas', (e) => e.attempts],
    ['Destino', (e) => `<span class="sub">${esc(e.url)}</span>`], ['Erro', (e) => `<span class="sub">${esc(e.last_error ?? '')}</span>`],
    ['Criado', (e) => new Date(e.created_at).toLocaleString('pt-BR', { timeZone: state.tz })],
  ], eventos);
});

if (state.key) boot().catch(() => { sessionStorage.removeItem('ligasystemKey'); });
