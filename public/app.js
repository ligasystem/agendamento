// LigaSystem — Web UI (Recepção · Farmácia · Faturamento · Admin). Vanilla JS, consome /api/v1.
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
$('#loginForm').onsubmit = async (ev) => {
  ev.preventDefault();
  state.key = $('#apiKey').value.trim();
  $('#loginError').textContent = '';
  $('#loginBtn').disabled = true;
  const wake = setTimeout(() => { $('#loginWake').hidden = false; }, 2500);   // Render Free hiberna
  try { await boot(); sessionStorage.setItem('ligasystemKey', state.key); }
  catch (e) { $('#loginError').textContent = e.status === 401 ? 'Chave inválida, desativada ou de hospital inativo.' : e.message; }
  finally { clearTimeout(wake); $('#loginWake').hidden = true; $('#loginBtn').disabled = false; }
};
$('#logout').onclick = () => { sessionStorage.removeItem('ligasystemKey'); location.reload(); };

async function boot() {
  state.me = await api('GET', '/me');
  if (state.me.papel === 'api_bot_whatsapp') throw new Error('Chave do agente de IA não acessa a interface web');
  state.tz = state.me.fuso_horario;
  state.catalog = await api('GET', '/catalog');
  $('#login').hidden = true; $('#app').hidden = false;
  $('#tenantName').textContent = state.me.tenant;
  $('#roleBadge').textContent = state.me.papel;
  document.querySelectorAll('[data-role]').forEach((el) => { el.hidden = state.me.papel !== el.dataset.role; });
  document.querySelectorAll('[data-front]').forEach((el) => { el.hidden = !isFront(); });
  $('#agDate').value = today(); $('#nvIni').value = addDays(today(), 1); $('#nvFim').value = addDays(today(), 14);
  fillNewForm(); loadAgenda();
}

// ------------------------------------------------------------------ abas
document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => {
  document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab').forEach((t) => { t.hidden = t.id !== `tab-${b.dataset.tab}`; });
  ({ agenda: loadAgenda, pacientes: () => $('#pacBusca').focus(), estoque: loadStock, financeiro: loadFin, fila: loadWait, auditoria: loadAudit, webhooks: loadHooks })[b.dataset.tab]?.();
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
  $('#nvConv').innerHTML += c.convenios.map((i) => `<option value="${i.id}">${esc(i.nome)}</option>`).join('');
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
  const { itens } = await api('GET', '/inventory');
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

const loadHooks = run(async () => {
  const { eventos } = await api('GET', '/webhooks/outbox');
  $('#hookList').innerHTML = table([
    ['#', (e) => e.id], ['Evento', (e) => esc(e.event_type)], ['Status', (e) => badge(e.status)], ['Tentativas', (e) => e.attempts],
    ['Destino', (e) => `<span class="sub">${esc(e.url)}</span>`], ['Erro', (e) => `<span class="sub">${esc(e.last_error ?? '')}</span>`],
    ['Criado', (e) => new Date(e.created_at).toLocaleString('pt-BR', { timeZone: state.tz })],
  ], eventos);
});

if (state.key) boot().catch(() => { sessionStorage.removeItem('ligasystemKey'); });
