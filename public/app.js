// LigaSystem — Web UI (Recepção · Farmácia · Faturamento · Admin). Vanilla JS, consome /api/v1.
import { initHub } from './hub.js';
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BADGE_TXT = { lancada: 'lançada', lancado: 'lançado', em_esterilizacao: 'em esterilização', nao_realizado: 'não realizado', iniciado_no_prazo: 'tratamento no prazo',
  iniciado_fora_do_prazo: 'tratamento fora do prazo', em_risco: 'em risco', vencido: 'vencido', disponivel: 'disponível',
  concluida: 'concluída', emergencia: 'emergência', aguardando_triagem: 'aguardando triagem',
  aguardando_atendimento: 'aguardando médico', em_observacao: 'em observação', evadido: 'evadiu', em_analise: 'em análise', investigacao: 'em investigação' };
const badge = (v) => (v ? `<span class="badge b-${esc(v)}">${esc(BADGE_TXT[v] ?? String(v).replaceAll('_', ' '))}</span>` : '');
const hhmm = (iso) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: state.tz });
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: state.tz });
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
    f.type === 'checks' ? `<span class="checks" data-checks="${f.name}">${f.options.map((o) => `<label class="small"><input type="checkbox" value="${esc(o[0])}"${(f.value ?? []).includes(o[0]) ? ' checked' : ''}> ${esc(o[1])}</label>`).join(' ')}</span>`
    : f.options ? `<select name="${f.name}">${f.options.map((o) => `<option value="${esc(o[0])}"${f.value != null && String(o[0]) === String(f.value) ? ' selected' : ''}>${esc(o[1])}</option>`).join('')}</select>`
              : f.type === 'textarea' ? `<textarea name="${f.name}" rows="${f.rows ?? 5}" ${f.required ? 'required' : ''} placeholder="${esc(f.placeholder ?? '')}">${esc(f.value ?? '')}</textarea>`
              : `<input name="${f.name}" type="${f.type ?? 'text'}" ${f.step ? `step="${f.step}" min="0"` : ''} ${f.required ? 'required' : ''} value="${esc(f.value ?? '')}">`}</label>`).join('');
  $('#modalOk').hidden = false;
  return new Promise((resolve) => {
    const dlg = $('#modal');
    dlg.onclose = () => {
      if (dlg.returnValue !== 'ok') return resolve(null);
      const out = {}; fields.forEach((f) => { out[f.name] = f.type === 'checks' ? [...$('#modalBody').querySelectorAll(`[data-checks="${f.name}"] input:checked`)].map((c) => c.value)
                                                                        : $('#modalBody').querySelector(`[name="${f.name}"]`).value.trim(); });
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

// Login pelo provedor do hospital (Google, Microsoft, Keycloak…): o e-mail diz qual hospital, o provedor confere a pessoa.
$('#loginSso').onclick = async () => {
  $('#loginError').textContent = '';
  const email = $('#loginEmail').value.trim();
  if (!email) { $('#loginError').textContent = 'Digite o seu e-mail do hospital e clique de novo.'; $('#loginEmail').focus(); return; }
  const r = await fetch('/api/v1/auth/sso/discover', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { $('#loginError').textContent = j?.erro?.mensagem ?? 'E-mail inválido'; return; }
  if (!j.sso) { $('#loginError').textContent = 'O domínio deste e-mail não usa login pelo provedor. Entre com e-mail e senha.'; return; }
  location.assign(j.url);
};
{
  const h = new URLSearchParams(location.hash.slice(1));
  if (h.has('sso') || h.has('sso_erro')) {
    history.replaceState(null, '', location.pathname);      // o token não fica no histórico nem na barra de endereço
    if (h.get('sso')) { state.key = h.get('sso'); sessionStorage.setItem('ligasystemKey', state.key); }
    else $('#loginError').textContent = h.get('sso_erro');
  }
}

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
  if (state.me.papel === 'integracao_fhir') throw new Error('Chave de integração FHIR não acessa a interface web');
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
  document.querySelectorAll('[data-apac-sol]').forEach((el) => { el.hidden = !['recepcao', 'faturamento', 'admin'].includes(state.me.papel); });
  document.querySelectorAll('[data-apac-fat]').forEach((el) => { el.hidden = !isFat(); });
  document.querySelectorAll('[data-admin]').forEach((el) => { el.hidden = state.me.papel !== 'admin'; });
  document.querySelectorAll('[data-compras]').forEach((el) => { el.hidden = !['farmacia', 'admin'].includes(state.me.papel); });
  $('#agDate').value = today(); $('#nvIni').value = addDays(today(), 1); $('#nvFim').value = addDays(today(), 14);
  $('#ccDate').value = today(); $('#ltDate').value = today();
  $('#apComp').value = today().slice(0, 7);
  $('#ldDe').value = addDays(today(), -30); $('#ldAte').value = today();
  $('#glDe').value = addDays(today(), -90); $('#glAte').value = today();
  $('#blDe').value = today(); $('#blAte').value = addDays(today(), 90);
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
     apac: loadApac, bpa: loadBpa, glosas: loadDenials, glanalise: loadDenialAnalysis, margem: loadMargin, fatpainel: loadBillingPanel, retorno: loadReturns, convenios: loadInsurers, contas: loadPayables, honorarios: loadFees, comissoes: loadCommissions, orcamentos: loadQuotes, atestados: loadMedDocs, receitas: loadRx, encaminhamentos: loadReferrals, pedidosexame: loadExamRequests, relmedicos: loadMedReports, retornos: loadFollowUps, chamada: loadQueue, sintomas: loadSymptoms, faltosos: loadNoShows, preconsulta: loadPreVisits, cartoes: loadCards, dmed: loadDmed, nfse: loadNfse, escala: loadDuty, teleconsulta: loadTele, portal: loadPortal, assinaturas: loadSignatures, cobranca: loadCollections, lgpd: loadPrivacy, fluxo: loadCashFlow, contasaud: loadAccountAudits, seguranca: loadSafety, higienizacao: loadCleaning, cme: loadCme, patologia: loadPathology, sangue: loadBloodBank, pa: loadEmergency, quimio: loadChemo, enfermagem: loadNursing, laboratorio: loadLab, ccih: loadCcih, imunizacao: loadImmun, nutricao: loadNutrition, prontuario: loadRecord, sos: loadSos, custos: loadCosts, orcamento: loadBudget, patrimonio: loadAssets, banco: loadBank, visitas: loadVisits, sac: loadOmbudsman, tesouraria: loadCash, same: loadSame, rouparia: loadLinen, planejamento: loadPlans, bsc: loadBsc, licitacoes: loadProcurement, investimentos: loadInvestments, checkup: loadCheckup, homecare: loadHomeCare, hemodialise: loadDialysis, transplantes: loadTransplants, conforto: loadComfort, aih: loadAih, contabilidade: loadAccounting, compras: loadPurchases, laudos: loadReports, manutencao: loadMaint, bloqueios: loadBlocks, cirurgico: loadCC, radioterapia: loadRT, leitos: loadBeds, indicadores: loadKpi, relatorios: renderReports, usuarios: loadUsers, webhooks: loadHooks })[b.dataset.tab]?.();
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
      <td>${esc(a.procedimento)}${a.protocolo_terapeutico ? ` <b>${esc(a.protocolo_terapeutico)}</b>` : ''}${a.fracao ? ` <b>fração ${a.fracao}/${a.fracoes}</b>` : ''}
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
  if (front && active && new Date(a.start_at).toLocaleDateString('en-CA', { timeZone: state.tz }) === new Date().toLocaleDateString('en-CA', { timeZone: state.tz })) out.push(btn('arrive', 'Chegada (senha)'));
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
  if (act === 'arrive') return qcChegada((await api('GET', `/appointments/${id}`)).protocolo);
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

// ------------------------------------------------------------------ jornada multidisciplinar (ADR-060)
let jornadas = [];
const carregarJornadas = async () => {
  jornadas = (await api('GET', '/pathways')).jornadas.filter((j) => j.ativo);
  $('#jrnSel').innerHTML = jornadas.map((j) => `<option value="${esc(j.codigo)}">${esc(j.nome)}</option>`).join('') || '<option value="">Nenhuma jornada cadastrada</option>';
  $('#jrnSel').onchange();
};
$('#jrnBox').ontoggle = run(async () => {
  $('#jrnAdmin').hidden = state.me?.papel !== 'admin';
  if (!$('#jrnBox').open || jornadas.length) return;
  await carregarJornadas();
});
$('#jrnAdmin').onclick = run(() => gerenciarJornadas());

/** Admin: lista as jornadas (ativar/desativar) e cadastra uma nova com até 6 etapas em ordem. */
async function gerenciarJornadas() {
  const { jornadas: todas } = await api('GET', '/pathways');
  const fechado = ask('Jornadas multidisciplinares', `${table([
    ['Jornada', (j) => `${esc(j.nome)}<div class="sub">${esc(j.codigo)} · ${j.modo === 'conjunta' ? 'conjunta' : `sequencial, espera até ${j.intervalo_max_min} min`}</div>`],
    ['Etapas', (j) => j.etapas.map((e) => esc(e.procedimento.nome)).join(j.modo === 'conjunta' ? ' + ' : ' → ')],
    ['', (j) => `<button class="sm" type="button" data-jativo="${j.id}" data-v="${!j.ativo}">${j.ativo ? 'Desativar' : 'Reativar'}</button>`],
  ], todas)}<p><button type="button" id="jrnNova">Nova jornada</button></p>`);
  $('#modalOk').hidden = true;
  const trocar = (f) => run(async () => { $('#modal').close(); await fechado; await f(); });
  $('#modalBody').querySelectorAll('[data-jativo]').forEach((b) => b.onclick = trocar(async () => {
    await api('PATCH', `/pathways/${b.dataset.jativo}`, { ativo: b.dataset.v === 'true' });
    jornadas = []; await carregarJornadas(); toast('Jornada atualizada'); gerenciarJornadas();
  }));
  $('#jrnNova').onclick = trocar(async () => {
    const procs = state.catalog.procedimentos.filter((p) => ['consulta', 'exame'].includes(p.tipo));
    const opcoes = [['', '—'], ...procs.map((p) => [p.codigo, `${p.nome} (${p.duracao_minutos} min)`])];
    const r = await ask('Nova jornada', '<p class="muted">Etapas na ordem em que o paciente passa. Consulta conjunta só junta consultas.</p>', [
      { name: 'codigo', label: 'Código (ex.: MAMA-1A)', required: true }, { name: 'nome', label: 'Nome', required: true },
      { name: 'modo', label: 'Modo', options: [['sequencial', 'Sequencial: uma depois da outra, no mesmo dia'], ['conjunta', 'Conjunta: todas no mesmo horário']] },
      { name: 'intervalo', label: 'Espera máxima entre etapas (min, sequencial)', type: 'number', value: 30 },
      ...[1, 2, 3, 4, 5, 6].map((i) => ({ name: `e${i}`, label: `Etapa ${i}${i > 2 ? ' (opcional)' : ''}`, options: opcoes })),
    ]);
    if (r) {
      const etapas = [1, 2, 3, 4, 5, 6].map((i) => r[`e${i}`]).filter(Boolean);
      await api('POST', '/pathways', { codigo: r.codigo.toUpperCase(), nome: r.nome, modo: r.modo,
                                       intervalo_max_min: Number(r.intervalo || 30), etapas });
      jornadas = []; await carregarJornadas(); toast('Jornada cadastrada');
    }
    gerenciarJornadas();
  });
}
$('#jrnSel').onchange = () => {
  const j = jornadas.find((x) => x.codigo === $('#jrnSel').value);
  $('#jrnInfo').textContent = !j ? '' : `${j.modo === 'conjunta' ? 'Todas juntas' : `Em sequência, espera de até ${j.intervalo_max_min} min`}: ${
    j.etapas.map((e) => `${e.procedimento.nome} (${e.duracao_minutos} min)`).join(j.modo === 'conjunta' ? ' + ' : ' → ')}`;
};

$('#jrnBtn').onclick = run(async () => {
  const cod = $('#jrnSel').value;
  if (!cod) throw new Error('Escolha a jornada');
  if (!state.patient) throw new Error('Selecione o paciente');
  const qs = new URLSearchParams({ data_inicio: $('#nvIni').value, data_fim: $('#nvFim').value, paciente_id: state.patient.id, limite: '15' });
  const r = await api('GET', `/pathways/${encodeURIComponent(cod)}/availability?${qs}`);
  const opcoes = r.opcoes;
  $('#searchResult').innerHTML = `<h2>${esc(r.jornada.nome)}</h2>` + (opcoes.length ? opcoes.map((o, i) => `<div class="card slot-group">
      <b>${esc(o.inicio_local)}</b> <span class="sub">até ${hhmm(o.fim)}</span>
      <ol>${o.etapas.map((e) => `<li>${hhmm(e.inicio)}–${hhmm(e.fim)} · ${esc(e.procedimento)} · ${esc(e.profissional?.nome ?? '—')} · ${esc(e.local.sala)}</li>`).join('')}</ol>
      <button class="primary sm" data-jopt="${i}">Agendar esta jornada</button></div>`).join('')
    : `<p class="muted">${esc(r.sugestao)}</p>`);
  $('#searchResult').querySelectorAll('[data-jopt]').forEach((b) => b.onclick = run(async () => {
    const o = opcoes[Number(b.dataset.jopt)];
    const g = await api('POST', `/pathways/${encodeURIComponent(cod)}/appointments`, {
      slot_tokens: o.etapas.map((e) => e.slot_token), paciente: patientRef(), aceita_particular: $('#nvParticular').checked,
      convenio_id: $('#nvConv').value || undefined, plano_id: $('#nvPlano').value || undefined,
    }, { 'idempotency-key': crypto.randomUUID() });
    toast(`Jornada agendada: ${g.agendamentos.map((a) => a.protocolo).join(', ')}`);
    showGrupo(g);
  }));
});

function showGrupo(g) {
  const ativas = g.agendamentos.filter((a) => ['agendado', 'confirmado'].includes(a.status)).length;
  $('#searchResult').innerHTML = `<h2>${esc(g.jornada.nome)}</h2>${table([
    ['Protocolo', (a) => esc(a.protocolo)], ['Horário', (a) => esc(a.inicio_local)], ['Procedimento', (a) => esc(a.procedimento.nome)],
    ['Profissional', (a) => esc(a.profissional?.nome ?? '—')], ['Situação', (a) => badge(a.status)],
  ], g.agendamentos)}${ativas ? '<button id="jrnResched">Reagendar a jornada inteira</button> <button id="jrnCancel">Cancelar a jornada inteira</button>' : ''}`;
  if (ativas) $('#jrnResched').onclick = run(async () => {
    const qs = new URLSearchParams({ data_inicio: $('#nvIni').value, data_fim: $('#nvFim').value, limite: '15' });
    const r = await api('GET', `/pathways/${encodeURIComponent(g.jornada.codigo)}/availability?${qs}`);
    if (!r.opcoes.length) throw new Error(r.sugestao ?? 'Sem horários no período escolhido (ajuste De/Até)');
    const esc2 = await ask('Reagendar a jornada inteira', '<p class="muted">As etapas atuais ficam como reagendadas e as novas mantêm convênio, guia e autorização.</p>', [
      { name: 'opcao', label: 'Novo horário', options: r.opcoes.map((o, i) => [i, `${o.inicio_local} · ${o.etapas.map((e) => `${hhmm(e.inicio)} ${e.procedimento}`).join(' → ')}`]) },
      { name: 'motivo', label: 'Motivo', required: true },
    ]);
    if (!esc2?.motivo) return;
    const o = r.opcoes[Number(esc2.opcao)];
    showGrupo(await api('POST', `/appointment-groups/${g.id}/reschedule`, { slot_tokens: o.etapas.map((e) => e.slot_token), motivo: esc2.motivo }));
    toast('Jornada reagendada');
  });
  if (ativas) $('#jrnCancel').onclick = run(async () => {
    const r = await ask('Cancelar jornada', `<p class="muted">Cancela as ${ativas} etapa(s) ainda agendadas.</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!r?.motivo) return;
    showGrupo(await api('POST', `/appointment-groups/${g.id}/cancel`, { motivo: r.motivo }));
    toast('Jornada cancelada');
  });
}

// ------------------------------------------------------------------ pacientes
const isFront = () => ['recepcao', 'admin'].includes(state.me?.papel);
const isFat = () => ['faturamento', 'admin'].includes(state.me?.papel);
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
    <label>CNS: Cartão Nacional de Saúde (obrigatório para faturar pelo SUS) <input name="cns" inputmode="numeric" maxlength="18" value="${v('cns')}"></label>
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

const dataBr = (d) => (d ? new Date(String(d).slice(0, 10) + 'T12:00:00').toLocaleDateString('pt-BR') : '—');
const podeEstoque = () => ['farmacia', 'admin'].includes(state.me.papel);

const loadStock = run(async () => {
  const cat = $('#stockCat').value;
  const [{ itens: todos }, venc] = await Promise.all([api('GET', '/inventory'), api('GET', '/inventory/expiring?dias=30')]);
  const itens = todos.filter((i) => !cat || i.categoria === cat);
  $('#stockExpiring').innerHTML = venc.lotes.length ? `<div class="card"><h3>Lotes vencidos ou a vencer em 30 dias</h3>${table([
    ['Item', (l) => `${esc(l.nome)}<div class="sub">${esc(l.codigo)}</div>`], ['Lote', (l) => esc(l.lote ?? 'sem lote')],
    ['Validade', (l) => `${dataBr(l.validade)} ${l.vencido ? badge('vencido') : `<span class="sub">em ${l.dias_para_vencer} dia(s)</span>`}`],
    ['Saldo', (l) => `${num(l.quantidade)} ${esc(l.unidade)}`],
    ['', (l) => podeEstoque() ? `<button class="sm" data-discard="${l.id}" data-item="${l.item_id}">Descartar</button>` : ''],
  ], venc.lotes)}</div>` : '';
  $('#stockList').innerHTML = table([
    ['Item', (i) => `${esc(i.nome)}<div class="sub">${esc(i.codigo)} · próximo lote ${esc(i.lote ?? '—')}${i.validade ? ' · val. ' + dataBr(i.validade) : ''}${
      i.cota_diaria != null ? ` · cota ${num(i.cota_diaria)}/dia` : ''}</div>`],
    ['Categoria', (i) => esc(i.categoria)], ['Saldo', (i) => `${i.saldo} ${esc(i.unidade)}`], ['Reservado', (i) => i.reservado],
    ['Disponível', (i) => `<b>${i.disponivel}</b>`], ['Mínimo', (i) => i.minimo], ['Situação', (i) => badge(i.situacao)],
    ['', (i) => `<button class="sm" data-lots="${i.id}">Lotes</button>${podeEstoque() ? ` <button class="sm" data-entry="${i.id}">Entrada</button>` : ''}`],
  ], itens);
  document.querySelectorAll('[data-entry]').forEach((b) => b.onclick = run(async () => {
    const r = await ask('Entrada de estoque', '', [{ name: 'quantidade', label: 'Quantidade', type: 'number', required: true }, { name: 'lote', label: 'Lote' },
      { name: 'validade', label: 'Validade', type: 'date' }, { name: 'nota', label: 'Nota fiscal / observação' }]);
    if (!r?.quantidade) return;
    await api('POST', `/inventory/${b.dataset.entry}/entries`, { quantidade: Number(r.quantidade), lote: r.lote || undefined, validade: r.validade || undefined, nota: r.nota || undefined });
    toast('Entrada registrada'); loadStock();
  }));
  document.querySelectorAll('[data-lots]').forEach((b) => b.onclick = run(() => lotesDoItem(b.dataset.lots)));
  document.querySelectorAll('[data-discard]').forEach((b) => b.onclick = run(() => descartarLote(b.dataset.discard)));
});

async function descartarLote(loteId, itemId) {
  const r = await ask('Descartar lote', '<p class="muted">O saldo do lote sai do estoque e o descarte fica registrado com o motivo.</p>',
                      [{ name: 'motivo', label: 'Motivo (ex.: vencido, avariado)', required: true }]);
  if (!r?.motivo) return itemId ? lotesDoItem(itemId) : undefined;
  await api('POST', `/inventory/lots/${loteId}/discard`, { motivo: r.motivo });
  toast('Lote descartado'); loadStock();
  if (itemId) lotesDoItem(itemId);
}

async function lotesDoItem(itemId) {
  const it = await api('GET', `/inventory/${itemId}/lots`);
  const html = `<p class="muted">${esc(it.codigo)} · saldo ${num(it.saldo)} ${esc(it.unidade)} · cota diária ${it.cota_diaria != null ? `${num(it.cota_diaria)} ${esc(it.unidade)}` : 'sem limite'}
    ${podeEstoque() ? ' <button class="sm" type="button" id="lotCota">Alterar cota</button>' : ''}</p>
    <p class="sub">As baixas saem do lote que vence primeiro (FEFO). Lote que vence antes do dia do atendimento não conta para aquele dia.</p>` + table([
    ['Lote', (l) => esc(l.lote ?? 'sem lote')], ['Validade', (l) => `${dataBr(l.validade)} ${l.vencido && Number(l.quantidade) > 0 ? badge('vencido') : ''}`],
    ['Saldo', (l) => num(l.quantidade)], ['Recebido', (l) => dataBr(l.recebido_em)],
    ['', (l) => l.descartado_em ? `<span class="sub">descartado ${dataBr(l.descartado_em)}</span>`
              : podeEstoque() && Number(l.quantidade) > 0 ? `<button class="sm" type="button" data-lotdiscard="${l.id}">Descartar</button>` : ''],
  ], it.lotes);
  const fechado = ask(`Lotes · ${it.nome}`, html);
  $('#modalOk').hidden = true;
  const trocar = (f) => run(async () => { $('#modal').close(); await fechado; await f(); });
  $('#modalBody').querySelectorAll('[data-lotdiscard]').forEach((b) => b.onclick = trocar(() => descartarLote(b.dataset.lotdiscard, itemId)));
  if ($('#lotCota')) $('#lotCota').onclick = trocar(async () => {
    const r = await ask(`Cota diária · ${it.nome}`, '<p class="muted">Quanto pode ser reservado por dia de atendimento (ex.: doses que o cíclotron entrega). Deixe vazio para tirar o limite.</p>',
                        [{ name: 'cota', label: `Cota por dia (${it.unidade})`, type: 'number', value: it.cota_diaria ?? '' }]);
    if (r) { await api('PATCH', `/inventory/${itemId}`, { cota_diaria: r.cota ? Number(r.cota) : null }); toast('Cota atualizada'); loadStock(); }
    lotesDoItem(itemId);
  });
}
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
    if (!r) return;
    if (r.forma === 'cartao') { const c = await pedirCartao(); if (c === null) return; if (c) r.cartao = c; }
    const pg = await api('PATCH', `/financial/${b.dataset.pay}/payment`, r); toast(pg.cartao ? `Pagamento registrado · ${cartaoTxt(pg.cartao)}` : 'Pagamento registrado'); loadFin();
  }));
  document.querySelectorAll('[data-auth]').forEach((b) => b.onclick = async () => { await doAction('auth', b.dataset.auth); loadFin(); });
  if (['recepcao', 'faturamento', 'admin'].includes(state.me.papel)) loadTiss();
  $('#loteBox').hidden = !['faturamento', 'admin'].includes(state.me.papel);
  if (!$('#loteBox').hidden) loadLotes();
});

// ------------------------------------------------------------------ planilhas (CSV) das telas financeiras (ADR-071)
async function baixarArquivo(path, padrao) {
  const r = await fetch(`/api/v1${path}`, { headers: { authorization: `Bearer ${state.key}` } });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j?.erro?.mensagem ?? `HTTP ${r.status}`), { code: j?.erro?.codigo }); }
  const nome = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? padrao;
  const href = URL.createObjectURL(await r.blob());
  Object.assign(document.createElement('a'), { href, download: nome }).click();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
  return r;
}
async function baixarCsv(path) {
  const r = await baixarArquivo(path, 'ligasystem.csv');
  toast(`Planilha baixada: ${r.headers.get('x-total-linhas') ?? '?'} linha(s)`);
}
const filtrosDe = (pares) => { const qs = new URLSearchParams(); for (const [k, id] of pares) if ($(id).value) qs.set(k, $(id).value); return qs; };

// ------------------------------------------------------------------ TISS: guia SP/SADT e resposta da operadora
const TISS_STATUS = { gerada: 'gerada (enviar à operadora)', em_analise: 'em análise', autorizada: 'autorizada', autorizada_parcial: 'autorizada parcialmente',
  negada: 'negada', aguardando_justificativa: 'aguardando justificativa', aguardando_documentacao: 'aguardando documentação', cancelada: 'cancelada' };
async function baixarGuia(url, numero, nome = `guia-spsadt-${numero}.xml`) {
  const r = await fetch(url, { headers: { authorization: `Bearer ${state.key}` } });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j?.erro?.mensagem ?? `HTTP ${r.status}`), { code: j?.erro?.codigo }); }
  const href = URL.createObjectURL(await r.blob());
  Object.assign(document.createElement('a'), { href, download: nome }).click();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}
const loadTiss = run(async () => {
  const [{ atendimentos }, { guias }, cfg] = await Promise.all([api('GET', '/tiss/pendentes'), api('GET', '/tiss/guias'), api('GET', '/tiss/config')]);
  $('#tissCfg').textContent = `TISS ${cfg.versao} · CNES ${cfg.cnes ?? 'não cadastrado'}${cfg.uf ? ` · ${cfg.uf}` : ''}`;
  const dataH = (d) => new Date(d).toLocaleString('pt-BR', { timeZone: state.tz, dateStyle: 'short', timeStyle: 'short' });
  $('#tissPend').innerHTML = atendimentos.length ? table([
    ['Atendimento', (a) => `${esc(a.protocolo)}<div class="sub">${dataH(a.data)}</div>`],
    ['Paciente', (a) => esc(a.paciente)], ['Procedimento', (a) => `${esc(a.procedimento)}<div class="sub">${esc(a.profissional ?? 'sem profissional')}</div>`],
    ['Convênio', (a) => esc(a.convenio)],
    ['Guia', (a) => (a.guia ? `${esc(a.guia.numero)}<div class="sub">${esc(TISS_STATUS[a.guia.status] ?? a.guia.status)}</div>` : '<span class="muted">—</span>')],
    ['O que falta', (a) => a.pendencias.length ? a.pendencias.map((p) => `<div class="sub">⚠ ${esc(p.mensagem)}</div>`).join('') : '<span class="muted small">pronto para gerar</span>'],
    ['', (a) => (a.pendencias.some((p) => !p.campo.startsWith('solicitante')) ? ''
      : `<button class="sm" data-tiss-ger="${a.agendamento_id}">${a.guia ? 'Gerar de novo' : 'Gerar guia'}</button>`)],
  ], atendimentos) : '<p class="muted">Nenhum atendimento de convênio esperando autorização.</p>';
  $('#tissGuias').innerHTML = guias.length ? table([
    ['Guia', (g) => `<b>${esc(g.numero)}</b><div class="sub">${esc(g.convenio)} · ${dataH(g.gerada_em)}</div>`],
    ['Paciente', (g) => `${esc(g.paciente)}<div class="sub">${esc(g.protocolo)} · ${esc(g.procedimento)}</div>`],
    ['Situação', (g) => `${badge(g.status)}${g.senha ? `<div class="sub">senha ${esc(g.senha)}${g.validade_senha ? ` até ${esc(g.validade_senha)}` : ''}</div>` : ''}${
      g.negativas?.length ? `<div class="sub">glosa ${esc(g.negativas.join(', '))}</div>` : ''}${g.observacao ? `<div class="sub">${esc(g.observacao)}</div>` : ''}`],
    ['', (g) => `<button class="sm" data-tiss-xml="${g.id}" data-num="${esc(g.numero)}">Baixar XML</button>`],
  ], guias) : '<p class="muted">Nenhuma guia gerada ainda.</p>';
  document.querySelectorAll('[data-tiss-xml]').forEach((b) => b.onclick = run(() => baixarGuia(`/api/v1/tiss/guias/${b.dataset.tissXml}/xml`, b.dataset.num)));
  document.querySelectorAll('[data-tiss-ger]').forEach((b) => b.onclick = run(async () => {
    const a = atendimentos.find((x) => x.agendamento_id === b.dataset.tissGer);
    const precisaSol = a.pendencias.some((p) => p.campo.startsWith('solicitante'));
    const campos = [
      { name: 'carater', label: 'Caráter', options: [['eletiva', 'Eletiva'], ['urgencia', 'Urgência/emergência']] },
      { name: 'indicacao_clinica', label: 'Indicação clínica (opcional)', type: 'textarea', rows: 3 },
      ...(precisaSol ? [
        { name: 'nome', label: 'Médico solicitante', required: true },
        { name: 'conselho', label: 'Conselho', options: [['CRM', 'CRM'], ['COREN', 'COREN'], ['CRO', 'CRO'], ['CRN', 'CRN'], ['CRP', 'CRP'], ['CREFITO', 'CREFITO'], ['CRF', 'CRF']] },
        { name: 'numero', label: 'Número no conselho', required: true },
        { name: 'uf', label: 'UF do conselho', value: 'SP', required: true },
        { name: 'cbo', label: 'CBO (ex.: 225121 oncologista; 999999 não informado)', required: true }] : []),
    ];
    const r = await ask(`Guia TISS · ${a.paciente}`, `<p class="muted">${esc(a.procedimento)} · ${esc(a.convenio)}${precisaSol ? '<br>O atendimento não tem profissional do hospital com conselho e CBO: informe quem pediu.' : ''}</p>`, campos);
    if (!r) return;
    const g = await api('POST', '/tiss/guias', { agendamento_id: a.agendamento_id, carater: r.carater, indicacao_clinica: r.indicacao_clinica || undefined,
      ...(precisaSol ? { solicitante: { nome: r.nome, conselho: r.conselho, numero: r.numero.replace(/\D/g, ''), uf: r.uf, cbo: r.cbo } } : {}) });
    await baixarGuia(g.xml_url, g.numero);
    toast(`Guia ${g.numero} gerada: envie o XML pelo portal da operadora`); loadTiss();
  }));
});
$('#tissRefresh').onclick = loadTiss;
$('#tissResp').onclick = () => $('#tissFile').click();
$('#tissFile').onchange = run(async (ev) => {
  const f = ev.target.files[0]; ev.target.value = '';
  if (!f) return;
  // TISS vem em ISO-8859-1; se o arquivo declarar UTF-8, lê como UTF-8
  const bruto = new Uint8Array(await f.arrayBuffer());
  const cabeca = new TextDecoder('latin1').decode(bruto.slice(0, 200));
  const xml = new TextDecoder(/encoding=["']utf-8/i.test(cabeca) ? 'utf-8' : 'latin1').decode(bruto);
  const r = await api('POST', '/tiss/respostas', { xml });
  toast(`Guia ${r.guia.numero}: ${TISS_STATUS[r.guia.status] ?? r.guia.status}${r.avisos.length ? ` · ${r.avisos.join(' · ')}` : ''}`, r.avisos.length > 0);
  loadFin();
});

// ------------------------------------------------------------------ TISS: lote de faturamento (ENVIO_LOTE_GUIAS)
const TIPO_GUIA = { sp_sadt: 'SP/SADT', consulta: 'Consulta' };
const LOTE_STATUS = { gerado: 'gerado (enviar à operadora)', protocolado: 'protocolado', recusado: 'recusado', cancelado: 'cancelado' };
let loteContas = [], loteComps = [];
const loadLotes = run(async () => {
  const [{ contas, complementos }, { lotes }] = await Promise.all([api('GET', '/tiss/faturamento'), api('GET', '/tiss/lotes')]);
  loteContas = contas; loteComps = complementos;
  const convs = [...new Map([...contas, ...complementos].map((c) => [c.convenio_id, c.convenio])).entries()];
  const atual = $('#loteConv').value;
  $('#loteConv').innerHTML = convs.length ? convs.map(([id, n]) => `<option value="${id}"${id === atual ? ' selected' : ''}>${esc(n)}</option>`).join('') : '<option value="">sem contas prontas</option>';
  $('#loteGerar').disabled = !convs.length;
  const falta = (c) => c.pendencias.length
    ? c.pendencias.map((p) => `<div class="sub">${p.nivel === 'erro' ? '⛔' : '⚠'} ${esc(p.mensagem)}</div>`).join('') : '<span class="muted small">pronta</span>';
  $('#loteContas').innerHTML = contas.length ? table([
    ['Atendimento', (c) => `${esc(c.protocolo)}<div class="sub">${esc(c.data)}</div>`],
    ['Paciente', (c) => `${esc(c.paciente)}<div class="sub">${esc(c.procedimento)}</div>`],
    ['Convênio', (c) => `${esc(c.convenio)}<div class="sub">${TIPO_GUIA[c.tipo_guia]}</div>`],
    ['Valor', (c) => brl(c.valor)], ['Conferência', falta],
  ], contas) : '<p class="muted">Nenhuma conta faturada fora de lote.</p>';
  $('#loteComp').hidden = !complementos.length;
  $('#loteComps').innerHTML = complementos.length ? `<h4>Cobrança complementar de reajuste (${complementos.length} · ${brl(complementos.reduce((s, c) => s + c.valor, 0))})</h4>` + table([
    ['Atendimento', (c) => `${esc(c.protocolo)}<div class="sub">${esc(c.data)} · guia original ${esc(c.complemento.guia_original ?? c.guia ?? '—')}</div>`],
    ['Paciente', (c) => `${esc(c.paciente)}<div class="sub">${esc(c.procedimento)}</div>`],
    ['Convênio', (c) => `${esc(c.convenio)}<div class="sub">${TIPO_GUIA[c.tipo_guia]}${c.complemento.aditivo ? ` · aditivo ${esc(c.complemento.aditivo)}` : ''}</div>`],
    ['Complemento', (c) => `<b>${brl(c.valor)}</b><div class="sub">${brl(c.complemento.preco_antes)} → ${brl(c.complemento.preco_novo)}</div>`], ['Conferência', falta],
    ['', (c) => `<button class="sm" data-comp-can="${c.complemento.id}" data-prot="${esc(c.protocolo)}">Cancelar</button>`],
  ], complementos) : '';
  document.querySelectorAll('[data-comp-can]').forEach((b) => b.onclick = run(async () => {
    const r = await ask(`Cancelar o complemento de ${b.dataset.prot}`, '<p class="muted">O valor da conta volta ao de antes do reajuste.</p>',
      [{ name: 'motivo', label: 'Motivo', type: 'textarea', rows: 3, required: true }]);
    if (!r) return; await api('POST', `/faturamento/complementos/${b.dataset.compCan}/cancel`, { motivo: r.motivo }); toast('Complemento cancelado'); loadLotes();
  }));
  $('#loteLista').innerHTML = lotes.length ? table([
    ['Lote', (l) => `<b>${esc(l.numero)}</b>${l.complementar ? ' <span class="badge">complementar</span>' : ''}<div class="sub">${esc(l.convenio)} · ${TIPO_GUIA[l.tipo_guia]}</div>`],
    ['Guias', (l) => `${l.guias} · ${brl(l.total)}`],
    ['Situação', (l) => `${badge(l.status)}${l.protocolo ? `<div class="sub">protocolo ${esc(l.protocolo)} em ${esc(l.data_protocolo)}</div>` : ''}${
      l.motivo_recusa ? `<div class="sub">${esc(l.motivo_recusa)}</div>` : ''}${l.motivo_cancelamento ? `<div class="sub">${esc(l.motivo_cancelamento)}</div>` : ''}`],
    ['', (l) => `<button class="sm" data-lote-xml="${l.id}" data-num="${esc(l.numero)}">Baixar XML</button>${l.status === 'gerado'
      ? ` <button class="sm" data-lote-prot="${l.id}">Protocolo</button> <button class="sm" data-lote-rec="${l.id}">Recusado</button> <button class="sm" data-lote-can="${l.id}">Cancelar</button>` : ''}`],
  ], lotes) : '<p class="muted">Nenhum lote gerado ainda.</p>';
  const porId = (id) => lotes.find((l) => l.id === id);
  document.querySelectorAll('[data-lote-xml]').forEach((b) => b.onclick = run(() => baixarGuia(`/api/v1/tiss/lotes/${b.dataset.loteXml}/xml`, b.dataset.num, `lote-tiss-${b.dataset.num}.xml`)));
  document.querySelectorAll('[data-lote-prot]').forEach((b) => b.onclick = run(async () => {
    const r = await ask(`Protocolo do lote ${porId(b.dataset.loteProt).numero}`, '<p class="muted">Número que a operadora deu ao receber o lote.</p>',
      [{ name: 'numero', label: 'Número do protocolo', required: true }, { name: 'data', label: 'Data do envio', type: 'date', value: new Date().toLocaleDateString('sv-SE', { timeZone: state.tz }) }]);
    if (!r) return; await api('POST', `/tiss/lotes/${b.dataset.loteProt}/protocolo`, { numero: r.numero, data: r.data || undefined }); toast('Protocolo registrado'); loadLotes();
  }));
  document.querySelectorAll('[data-lote-rec]').forEach((b) => b.onclick = run(async () => {
    const r = await ask(`Recusa do lote ${porId(b.dataset.loteRec).numero}`, '<p class="muted">A operadora rejeitou o arquivo inteiro: as contas voltam para um novo lote.</p>',
      [{ name: 'codigo_glosa', label: 'Código da glosa (4 dígitos, opcional)' }, { name: 'motivo', label: 'Motivo', type: 'textarea', rows: 3, required: true }]);
    if (!r) return; await api('POST', `/tiss/lotes/${b.dataset.loteRec}/recusa`, { codigo_glosa: r.codigo_glosa || undefined, motivo: r.motivo }); toast('Recusa registrada'); loadLotes();
  }));
  document.querySelectorAll('[data-lote-can]').forEach((b) => b.onclick = run(async () => {
    const r = await ask(`Cancelar o lote ${porId(b.dataset.loteCan).numero}`, '<p class="muted">Só antes de enviar à operadora. As contas voltam para um novo lote.</p>',
      [{ name: 'motivo', label: 'Motivo', type: 'textarea', rows: 3, required: true }]);
    if (!r) return; await api('POST', `/tiss/lotes/${b.dataset.loteCan}/cancelar`, { motivo: r.motivo }); toast('Lote cancelado'); loadLotes();
  }));
});
$('#loteGerar').onclick = run(async () => {
  const convenio_id = $('#loteConv').value, tipo_guia = $('#loteTipo').value;
  const doLote = loteContas.filter((c) => c.convenio_id === convenio_id && c.tipo_guia === tipo_guia);
  if (!doLote.length) return toast(`Nenhuma conta de ${TIPO_GUIA[tipo_guia]} pronta neste convênio`, true);
  const l = await api('POST', '/tiss/lotes', { convenio_id, tipo_guia });
  await baixarGuia(l.xml_url, l.numero, `lote-tiss-${l.numero}.xml`);
  toast(`Lote ${l.numero}: ${l.guias} guia(s), ${brl(l.total)}${l.fora_do_lote.length ? ` · ${l.fora_do_lote.length} conta(s) com pendência ficaram fora` : ''}${l.restantes ? ` · ${l.restantes} para o próximo lote` : ''}${
    l.complementos_absorvidos ? ` · ${l.complementos_absorvidos} complemento(s) absorvido(s) pela guia nova` : ''}`,
        l.fora_do_lote.length > 0);
  loadLotes();
});
$('#loteComp').onclick = run(async () => {
  const convenio_id = $('#loteConv').value, tipo_guia = $('#loteTipo').value;
  if (!loteComps.some((c) => c.convenio_id === convenio_id && c.tipo_guia === tipo_guia)) return toast(`Nenhum complemento de ${TIPO_GUIA[tipo_guia]} pronto neste convênio`, true);
  const l = await api('POST', '/tiss/lotes', { convenio_id, tipo_guia, complementar: true });
  await baixarGuia(l.xml_url, l.numero, `lote-tiss-${l.numero}.xml`);
  toast(`Lote complementar ${l.numero}: ${l.guias} guia(s), ${brl(l.total)}${l.fora_do_lote.length ? ` · ${l.fora_do_lote.length} com pendência ficaram fora` : ''}`, l.fora_do_lote.length > 0);
  loadLotes();
});
$('#loteRecibo').onclick = () => $('#loteFile').click();
$('#loteFile').onchange = run(async (ev) => {
  const f = ev.target.files[0]; ev.target.value = '';
  if (!f) return;
  const bruto = new Uint8Array(await f.arrayBuffer());
  const xml = new TextDecoder(/encoding=["']utf-8/i.test(new TextDecoder('latin1').decode(bruto.slice(0, 200))) ? 'utf-8' : 'latin1').decode(bruto);
  let r;
  try { r = await api('POST', '/tiss/recibos', { xml }); }
  catch (e) {
    if (e.code !== 'TISS_INFORME_O_LOTE') throw e;
    // recusa do arquivo: o recibo não diz qual lote
    const { lotes } = await api('GET', '/tiss/lotes?status=gerado');
    if (!lotes.length) throw e;
    const esc1 = await ask('Qual lote a operadora recusou?', `<p class="muted">${esc(e.message)}</p>`,
      [{ name: 'lote_id', label: 'Lote', options: lotes.map((l) => [l.id, `${l.numero} · ${l.convenio} · ${TIPO_GUIA[l.tipo_guia]}`]) }]);
    if (!esc1) return;
    r = await api('POST', '/tiss/recibos', { xml, lote_id: esc1.lote_id });
  }
  toast(`Lote ${r.lote.numero}: ${LOTE_STATUS[r.lote.status]}${r.avisos.length ? ` · ${r.avisos.join(' · ')}` : ''}`, r.avisos.length > 0);
  loadLotes();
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

// ------------------------------------------------------------------ SUS APAC (oncologia)
const fmtCns = (c) => (c ? `${c.slice(0, 3)} ${c.slice(3, 7)} ${c.slice(7, 11)} ${c.slice(11)}` : '<span style="color:var(--warn)">sem CNS</span>');
const fmtSigtap = (c) => `${c.slice(0, 2)}.${c.slice(2, 4)}.${c.slice(4, 6)}.${c.slice(6, 9)}-${c.slice(9)}`;
const fmtComp = (c) => `${c.slice(5)}/${c.slice(0, 4)}`;
const FINALIDADE = { curativa: 'Curativa', paliativa: 'Paliativa', adjuvante: 'Adjuvante', neoadjuvante: 'Neoadjuvante', controle_tumoral: 'Controle tumoral' };
const SAIDA = [['termino_tratamento', 'Término do tratamento'], ['alta', 'Alta'], ['obito', 'Óbito'], ['transferencia', 'Transferência'],
               ['abandono', 'Abandono'], ['mudanca_procedimento', 'Mudança de procedimento']];
const loadApac = run(async () => {
  const { apacs } = await api('GET', `/apac?situacao=${$('#apSituacao').value}`);
  const fat = isFat();
  $('#apList').innerHTML = table([
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario ?? '')} · CNS ${fmtCns(x.paciente.cns)}</div>`],
    ['Procedimento', (x) => `${esc(x.procedimento.nome)}<div class="sub">${fmtSigtap(x.procedimento.sigtap)} · ${esc(x.modalidade)}</div>
                            <div class="sub">CID ${esc(x.cid)} · ${esc(FINALIDADE[x.finalidade] ?? x.finalidade)}${x.estadiamento ? ' · ' + esc(x.estadiamento) : ''}</div>`],
    ['APAC', (x) => x.numero ? `<b>${esc(x.numero)}</b><div class="sub">${x.validade.de.split('-').reverse().join('/')} a ${x.validade.ate.split('-').reverse().join('/')}</div>` : '<span class="muted">sem número</span>'],
    ['Produção por competência', (x) => x.competencias.map((c) => `<div class="sub">${fmtComp(c.competencia)} (${c.tipo}): <b>${c.sessoes}</b> sessão(ões)</div>`).join('') || '—'],
    ['Situação', (x) => `${badge(x.situacao)}${x.motivo ? `<div class="sub">${esc(x.motivo.replaceAll('_', ' '))}</div>` : ''}${x.alertas.map((a) => `<div class="sub" style="color:var(--warn)">⚠ ${esc(a)}</div>`).join('')}`],
    ['', (x) => `<div class="actions"><button class="sm" data-ap-ver="${x.id}">Sessões</button>${fat && x.situacao === 'solicitada'
      ? `<button class="sm" data-ap-aut="${x.id}">Autorizar</button><button class="sm" data-ap-neg="${x.id}">Negar</button>` : ''}${
      fat && x.situacao === 'autorizada' ? `<button class="sm" data-ap-enc="${x.id}">Encerrar</button>` : ''}</div>`],
  ], apacs);
  const acao = (sel, fn) => document.querySelectorAll(sel).forEach((b) => b.onclick = run(async () => { if (await fn(Object.values(b.dataset)[0])) loadApac(); }));
  acao('[data-ap-ver]', async (id) => {
    const x = await api('GET', `/apac/${id}`);
    $('#modalBody').innerHTML = `<h2>APAC ${esc(x.numero ?? '(sem número)')}</h2><p>${esc(x.paciente.nome)} · ${esc(x.procedimento.nome)}</p>
      ${table([['Protocolo', (s) => esc(s.protocolo)], ['Data', (s) => dataHoraBR(s.start_at)], ['Competência', (s) => fmtComp(s.competencia)]], x.sessoes)}`;
    $('#modalOk').hidden = true; $('#modal').onclose = null; $('#modal').showModal();
  });
  acao('[data-ap-aut]', async (id) => {
    const r = await ask('Autorização do gestor', '<p class="muted">Registre o número emitido pela Secretaria de Saúde. A validade vai do 1º dia da competência inicial ao último dia da última.</p>', [
      { name: 'numero', label: 'Número da APAC (13 dígitos)', required: true },
      { name: 'competencia_inicial', label: 'Competência inicial', type: 'month', required: true, value: today().slice(0, 7) },
      { name: 'meses', label: 'Validade', options: [['3', '3 competências'], ['2', '2 competências'], ['1', '1 competência']] }]);
    if (!r) return false;
    await api('PATCH', `/apac/${id}/authorize`, { numero: r.numero, competencia_inicial: r.competencia_inicial, meses: Number(r.meses) });
    toast('APAC autorizada'); return true;
  });
  acao('[data-ap-neg]', async (id) => {
    const r = await ask('Negativa do gestor', '', [{ name: 'motivo', label: 'Motivo informado pelo gestor', required: true }]);
    if (!r?.motivo) return false;
    await api('PATCH', `/apac/${id}/deny`, r); toast('Negativa registrada'); return true;
  });
  acao('[data-ap-enc]', async (id) => {
    const r = await ask('Encerrar APAC', '', [{ name: 'motivo', label: 'Motivo de saída', options: SAIDA }, { name: 'observacao', label: 'Observação' }]);
    if (!r) return false;
    await api('PATCH', `/apac/${id}/close`, { motivo: r.motivo, observacao: r.observacao || undefined }); toast('APAC encerrada'); return true;
  });
});
$('#apSituacao').onchange = loadApac; $('#apRefresh').onclick = loadApac;

$('#apNova').onclick = run(async () => {
  const medicos = state.catalog.profissionais.filter((p) => p.categoria === 'medico');
  const r = await ask('Solicitar APAC (oncologia)', '<p class="muted">Use o código SIGTAP do grupo 03.04 (tratamento em oncologia) e o CID da neoplasia.</p>', [
    { name: 'paciente', label: 'Paciente: CPF ou prontuário', required: true },
    { name: 'cns_paciente', label: 'CNS do paciente (se ainda não estiver no cadastro)' },
    { name: 'modalidade', label: 'Modalidade', options: [['quimioterapia', 'Quimioterapia'], ['radioterapia', 'Radioterapia']] },
    { name: 'procedimento_sigtap', label: 'Procedimento SIGTAP (ex.: 03.04.02.xxx-x)', required: true },
    { name: 'procedimento_nome', label: 'Nome do procedimento', required: true },
    { name: 'cid', label: 'CID-10 (ex.: C50.9)', required: true },
    { name: 'finalidade', label: 'Finalidade', options: Object.entries(FINALIDADE) },
    { name: 'estadiamento', label: 'Estadiamento (ex.: T2N1M0, IIB)' },
    { name: 'data_diagnostico', label: 'Data do diagnóstico', type: 'date' },
    { name: 'profissional_id', label: 'Médico solicitante', options: [['', '—'], ...medicos.map((p) => [p.id, p.nome])] },
  ]);
  if (!r) return;
  const doc = r.paciente.replace(/\D/g, '');
  const x = await api('POST', '/apac', {
    paciente: doc.length === 11 ? { cpf: doc } : { prontuario: r.paciente }, cns_paciente: r.cns_paciente || undefined,
    modalidade: r.modalidade, procedimento_sigtap: r.procedimento_sigtap, procedimento_nome: r.procedimento_nome, cid: r.cid,
    finalidade: r.finalidade, estadiamento: r.estadiamento || undefined, data_diagnostico: r.data_diagnostico || undefined,
    profissional_id: r.profissional_id || undefined,
  });
  toast(`APAC solicitada para ${x.paciente.nome}`); $('#apSituacao').value = 'abertas'; loadApac();
});

$('#apExport').onclick = run(async () => {
  const comp = $('#apComp').value;
  if (!comp) return toast('Escolha a competência', true);
  const r = await fetch(`/api/v1/apac/export?competencia=${comp}`, { headers: { authorization: `Bearer ${state.key}` } });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j?.erro?.mensagem ?? `HTTP ${r.status}`), { code: j?.erro?.codigo }); }
  const url = URL.createObjectURL(await r.blob());
  Object.assign(document.createElement('a'), { href: url, download: `ligasystem-apac-${comp}.csv` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  toast(`Competência ${fmtComp(comp)}: ${r.headers.get('x-total-linhas') ?? '?'} APAC(s)`);
});

// ------------------------------------------------------------------ SUS BPA
const fmtSig = (c) => (c ? `${c.slice(0, 2)}.${c.slice(2, 4)}.${c.slice(4, 6)}.${c.slice(6, 9)}-${c.slice(9)}` : '—');
const INSTR_SUS = [['', '— (não fatura pelo SUS)'], ['bpa_i', 'BPA-I (individualizado)'], ['bpa_c', 'BPA-C (consolidado)'], ['apac', 'APAC']];
let bpCache = null;
const loadBpa = run(async () => {
  if (!$('#bpComp').value) $('#bpComp').value = today().slice(0, 7);
  const r = bpCache = await api('GET', `/bpa?competencia=${$('#bpComp').value}`);
  const s = r.resumo;
  $('#bpResumo').innerHTML = `<div><b>${badge(r.situacao)}</b>${r.fechamento && r.situacao === 'fechada' ? `por ${esc(r.fechamento.por)}` : 'competência'}</div>
    <div><b>${s.bpa_c}</b>no BPA-C</div><div><b>${s.bpa_i}</b>no BPA-I</div><div><b>${s.na_apac}</b>na APAC</div>
    <div class="${s.sem_apac ? 'err' : ''}"><b>${s.sem_apac}</b>sem APAC</div><div class="${s.pendencias ? 'err' : ''}"><b>${s.pendencias}</b>pendência(s)</div>`;
  $('#bpFechar').hidden = r.situacao === 'fechada';
  $('#bpReabrir').hidden = r.situacao !== 'fechada' || state.me?.papel !== 'admin';
  const div = r.divergencias && (r.divergencias.novos.length || r.divergencias.removidos.length)
    ? `<p class="error">⚠ Mudou depois do fechamento: ${r.divergencias.novos.length ? `entraram ${r.divergencias.novos.map(esc).join(', ')}` : ''}${
        r.divergencias.removidos.length ? ` · saíram ${r.divergencias.removidos.map(esc).join(', ')}` : ''}. Reabra (admin) e feche de novo para reapresentar.</p>` : '';
  const acaoPend = (p) => p.procedimento_id ? `<button class="sm" data-bp-proc="${p.procedimento_id}">Corrigir procedimento</button>`
    : p.profissional_id ? `<button class="sm" data-bp-prof="${p.profissional_id}">Corrigir profissional</button>`
    : p.paciente_id && p.codigo === 'SEM_CNS_PACIENTE' ? `<button class="sm" data-bp-pac="${p.paciente_id}">Informar CNS</button>` : '';
  $('#bpAlertas').innerHTML = div + (r.pendencias.length ? `<h3 class="mn-h">Pendências (impedem o fechamento)</h3>` + table([
      ['Atendimento', (p) => `${esc(p.paciente)}<div class="sub">${esc(p.protocolo)}</div>`], ['Pendência', (p) => esc(p.mensagem)], ['', acaoPend]], r.pendencias) : '')
    + (r.avisos.length ? `<h3 class="mn-h">Sem APAC autorizada (não entram no BPA)</h3>` + table([
      ['Atendimento', (p) => `${esc(p.paciente)}<div class="sub">${esc(p.protocolo)}</div>`], ['Aviso', (p) => esc(p.mensagem)]], r.avisos) : '');
  $('#bpC').innerHTML = table([['SIGTAP', (c) => fmtSig(c.sigtap)], ['Procedimento', (c) => esc(c.procedimento)], ['CBO', (c) => esc(c.cbo)],
    ['Idade', (c) => c.idade], ['Quantidade', (c) => `<b>${c.quantidade}</b>`]], r.consolidado);
  $('#bpI').innerHTML = table([['Data', (i) => diaBR(i.data)], ['Paciente', (i) => `${esc(i.paciente)}<div class="sub">CNS ${esc(i.cns_paciente)} · ${i.idade} anos</div>`],
    ['Procedimento', (i) => `${esc(i.procedimento)}<div class="sub">${fmtSig(i.sigtap)}</div>`],
    ['Profissional', (i) => `${esc(i.profissional)}<div class="sub">CBO ${esc(i.cbo)} · CNS ${esc(i.cns_profissional)}</div>`]], r.individualizado);

  const acao = (attr, fn) => document.querySelectorAll(`#bpAlertas [${attr}]`).forEach((b) => b.onclick = run(async () => { if (await fn(b.getAttribute(attr))) loadBpa(); }));
  acao('data-bp-proc', editarProcSus);
  acao('data-bp-prof', editarProfSus);
  acao('data-bp-pac', async (id) => {
    const f = await ask('CNS do paciente', '<p class="muted">Cartão Nacional de Saúde, 15 dígitos.</p>', [{ name: 'cns', label: 'CNS', required: true }]);
    if (!f) return false;
    await api('PATCH', `/bpa/setup/patients/${id}`, { cns: f.cns }); toast('CNS gravado'); return true;
  });
});
async function editarProcSus(id) {
  const p = (await api('GET', '/bpa/setup')).procedimentos.find((x) => x.id === id);
  const pr = ask(`SUS: ${p.nome}`, `<p class="muted">${esc(p.codigo)}. Confira o código na tabela SIGTAP vigente.</p>`, [
    { name: 'instrumento', label: 'Instrumento de registro', options: INSTR_SUS },
    { name: 'sigtap', label: 'Código SIGTAP (10 dígitos)', value: p.sigtap ?? '' },
    { name: 'cbo_padrao', label: 'CBO padrão, quando não há profissional no atendimento (opcional)', value: p.cbo_padrao ?? '' }]);
  $('#modalBody [name=instrumento]').value = p.instrumento ?? '';   // o ask() abre com a 1ª opção
  const f = await pr;
  if (!f) return false;
  await api('PATCH', `/bpa/setup/procedures/${id}`, { instrumento: f.instrumento || null, sigtap: f.instrumento ? f.sigtap : null, cbo_padrao: f.cbo_padrao || null });
  toast('Procedimento atualizado'); return true;
}
async function editarProfSus(id) {
  const p = (await api('GET', '/bpa/setup')).profissionais.find((x) => x.id === id);
  const f = await ask(`SUS: ${p.nome}`, `<p class="muted">${esc(p.conselho ?? '')}</p>`, [
    { name: 'cbo', label: 'CBO (6 dígitos)', value: p.cbo ?? '' }, { name: 'cns', label: 'CNS do profissional (15 dígitos)', value: p.cns ?? '' }]);
  if (!f) return false;
  await api('PATCH', `/bpa/setup/professionals/${id}`, { cbo: f.cbo || null, cns: f.cns || null });
  toast('Profissional atualizado'); return true;
}
$('#bpComp').onchange = loadBpa; $('#bpRefresh').onclick = loadBpa;
const baixarBpa = (tipo) => run(async () => {
  const comp = $('#bpComp').value;
  const r = await fetch(`/api/v1/bpa/export?competencia=${comp}&tipo=${tipo}`, { headers: { authorization: `Bearer ${state.key}` } });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j?.erro?.mensagem ?? `HTTP ${r.status}`), { code: j?.erro?.codigo }); }
  const nome = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? `ligasystem-bpa-${comp}.csv`;
  const url = URL.createObjectURL(await r.blob());
  Object.assign(document.createElement('a'), { href: url, download: nome }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  toast(`${nome.includes('previa') ? 'Prévia' : 'Competência fechada'}: ${r.headers.get('x-total-linhas') ?? '?'} linha(s)`);
});
$('#bpExpC').onclick = baixarBpa('consolidado'); $('#bpExpI').onclick = baixarBpa('individualizado');
$('#bpFechar').onclick = run(async () => {
  const f = await ask('Fechar competência', `<p class="muted">Guarda o retrato de ${fmtComp($('#bpComp').value)} apresentado ao SUS. Depois, só o admin reabre.</p>`, []);
  if (!f) return;
  await api('POST', '/bpa/close', { competencia: $('#bpComp').value }); toast('Competência fechada'); loadBpa();
});
$('#bpReabrir').onclick = run(async () => {
  const f = await ask('Reabrir competência', '<p class="muted">A produção volta a ser a atual. Feche de novo para reapresentar.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
  if (!f?.motivo) return;
  await api('POST', '/bpa/reopen', { competencia: $('#bpComp').value, motivo: f.motivo }); toast('Competência reaberta'); loadBpa();
});
$('#bpCadastro').onclick = run(async () => {
  const c = await api('GET', '/bpa/setup');
  $('#modalBody').innerHTML = `<h2>Cadastro SUS</h2><p class="muted">SIGTAP e instrumento dos procedimentos; CBO e CNS dos profissionais.</p>
    <h3>Procedimentos</h3>${table([['Procedimento', (p) => `${esc(p.nome)}<div class="sub">${esc(p.codigo)}</div>`],
      ['SIGTAP', (p) => fmtSig(p.sigtap)], ['Instrumento', (p) => esc(p.instrumento_nome ?? '—')],
      ['', (p) => `<button class="sm" data-bp-proc="${p.id}">Editar</button>`]], c.procedimentos)}
    <h3>Profissionais</h3>${table([['Profissional', (p) => `${esc(p.nome)}<div class="sub">${esc(p.conselho ?? '')}</div>`],
      ['CBO', (p) => esc(p.cbo ?? '—')], ['CNS', (p) => esc(p.cns ?? '—')], ['', (p) => `<button class="sm" data-bp-prof="${p.id}">Editar</button>`]], c.profissionais)}`;
  $('#modalOk').hidden = true; $('#modal').onclose = null; $('#modal').showModal();
  const reabrir = () => setTimeout(() => { $('#bpCadastro').click(); loadBpa(); }, 0);
  $('#modalBody').querySelectorAll('[data-bp-proc]').forEach((b) => b.onclick = run(async () => { $('#modal').close(); if (await editarProcSus(b.dataset.bpProc)) reabrir(); }));
  $('#modalBody').querySelectorAll('[data-bp-prof]').forEach((b) => b.onclick = run(async () => { $('#modal').close(); if (await editarProfSus(b.dataset.bpProf)) reabrir(); }));
});

// ------------------------------------------------------------------ compras
let pcCache = { sug: null, pedidos: [] };
const fmtQtd = (q) => Number(q).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const loadPurchases = run(async () => {
  const [sug, lst] = await Promise.all([api('GET', '/purchase-orders/suggestion'), api('GET', `/purchase-orders?situacao=${$('#pcSituacao').value}`)]);
  pcCache = { sug, pedidos: lst.pedidos };
  const admin = state.me.papel === 'admin';
  $('#pcCriterio').textContent = `Critério: ${sug.criterio}.`;
  $('#pcSug').innerHTML = table([
    ['Item', (i) => `${esc(i.nome)}<div class="sub">${esc(i.codigo)} · ${esc(i.categoria)}</div>`],
    ['Disponível / mínimo', (i) => `<b>${fmtQtd(i.disponivel)}</b> / ${fmtQtd(i.minimo)} ${esc(i.unidade)}`],
    ['Já pedido', (i) => (i.a_receber ? `${fmtQtd(i.a_receber)} ${esc(i.unidade)}` : '—')],
    ['Sugerido', (i) => (i.sugerido ? `<b>${fmtQtd(i.sugerido)} ${esc(i.unidade)}</b>` : '<span class="muted">já coberto</span>')],
  ], sug.itens) + (sug.itens.some((i) => i.sugerido) ? '<div class="toolbar" style="margin-top:.5rem"><button id="pcPedirSug" class="primary">Pedir os sugeridos</button></div>' : '');
  if ($('#pcPedirSug')) $('#pcPedirSug').onclick = run(async () => {
    const itens = sug.itens.filter((i) => i.sugerido).map((i) => ({ item_id: i.item_id, quantidade: i.sugerido }));
    const f = await ask('Pedir os itens sugeridos', `<p>${itens.length} item(ns). O admin escolhe o fornecedor e os preços na aprovação.</p>`,
      [{ name: 'urgente', label: 'Urgente?', options: [['nao', 'Não'], ['sim', 'Sim']] }, { name: 'observacao', label: 'Observação (opcional)' }]);
    if (!f) return;
    const p = await api('POST', '/purchase-orders', { itens, urgente: f.urgente === 'sim', observacao: f.observacao || undefined });
    toast(`${p.codigo} solicitado`); loadPurchases();
  });
  $('#pcList').innerHTML = table([
    ['Pedido', (p) => `<b>${esc(p.codigo)}</b>${p.urgente ? ` ${badge('urgente')}` : ''}<div class="sub">${esc(p.solicitado_em)} · ${esc(p.solicitado_por)}</div>`],
    ['Fornecedor', (p) => (p.fornecedor ? esc(p.fornecedor.nome) : '<span class="muted">a definir</span>')],
    ['Itens', (p) => p.itens.map((i) => `<div class="sub">${esc(i.nome)}: ${fmtQtd(i.quantidade)} ${esc(i.unidade)}${i.recebido ? ` (recebido ${fmtQtd(i.recebido)})` : ''}${
      i.preco_unitario !== null ? ` × ${brl(i.preco_unitario)}` : ''}</div>`).join('')],
    ['Total', (p) => (p.total === null ? '—' : brl(p.total))],
    ['Situação', (p) => `${badge(p.situacao)}${p.atrasado ? ` ${badge('atrasado')}` : ''}${p.previsao_entrega ? `<div class="sub">previsão ${diaBR(p.previsao_entrega)}</div>` : ''}
      ${p.motivo_cancelamento ? `<div class="sub">${esc(p.motivo_cancelamento)}</div>` : ''}`],
    ['', (p) => `<div class="actions">${admin && p.situacao === 'solicitado' ? `<button class="sm" data-pc-apr="${p.id}">Aprovar</button>` : ''}${
      p.situacao === 'aprovado' ? `<button class="sm" data-pc-env="${p.id}">Enviado</button>` : ''}${
      ['enviado', 'recebido_parcial'].includes(p.situacao) ? `<button class="sm" data-pc-rec="${p.id}">Receber</button>` : ''}${
      (p.situacao === 'solicitado' || (admin && ['aprovado', 'enviado', 'recebido_parcial'].includes(p.situacao))) ? `<button class="sm" data-pc-can="${p.id}">Cancelar</button>` : ''}</div>`],
  ], lst.pedidos);

  const acao = (attr, fn) => document.querySelectorAll(`[${attr}]`).forEach((b) => b.onclick = run(async () => {
    if (await fn(pcCache.pedidos.find((x) => x.id === b.getAttribute(attr)))) loadPurchases(); }));
  acao('data-pc-apr', async (p) => {
    const { fornecedores } = await api('GET', '/suppliers');
    const ativos = fornecedores.filter((x) => x.ativo);
    if (!ativos.length) { toast('Cadastre um fornecedor antes de aprovar', true); return false; }
    const f = await ask(`Aprovar ${p.codigo}`, '<p class="muted">Fornecedor e preço unitário da cotação de cada item.</p>', [
      { name: 'fornecedor_id', label: 'Fornecedor', options: [...(p.fornecedor ? [[p.fornecedor.id, p.fornecedor.nome]] : []), ...ativos.filter((x) => x.id !== p.fornecedor?.id).map((x) => [x.id, x.nome])] },
      ...p.itens.map((i) => ({ name: `preco_${i.item_id}`, label: `${i.nome} (${fmtQtd(i.quantidade)} ${i.unidade}): preço unitário R$`, type: 'number', step: '0.0001', required: true,
                               value: i.preco_unitario ?? '' }))]);
    if (!f) return false;
    const r = await api('POST', `/purchase-orders/${p.id}/approve`, { fornecedor_id: f.fornecedor_id,
      precos: p.itens.map((i) => ({ item_id: i.item_id, preco_unitario: Number(f[`preco_${i.item_id}`].replace(',', '.')) })) });
    toast(`${r.codigo} aprovado: ${brl(r.total)}`); return true;
  });
  acao('data-pc-env', async (p) => {
    const f = await ask(`${p.codigo} enviado ao fornecedor`, '', [{ name: 'previsao_entrega', label: 'Previsão de entrega', type: 'date', value: addDays(today(), 3) }]);
    if (!f) return false;
    await api('POST', `/purchase-orders/${p.id}/send`, { previsao_entrega: f.previsao_entrega || undefined }); toast('Pedido enviado'); return true;
  });
  acao('data-pc-rec', async (p) => {
    const faltam = p.itens.filter((i) => i.recebido < i.quantidade);
    const f = await ask(`Receber ${p.codigo}`, '<p class="muted">Informe o que chegou; o resto continua pendente. A entrada no estoque é imediata.</p>', [
      { name: 'nota_fiscal', label: 'Nota fiscal', required: true },
      ...faltam.flatMap((i) => [
        { name: `q_${i.item_id}`, label: `${i.nome}: quantidade recebida (faltam ${fmtQtd(i.quantidade - i.recebido)} ${i.unidade})`, type: 'number', step: '0.001', value: String(i.quantidade - i.recebido) },
        { name: `l_${i.item_id}`, label: `${i.nome}: lote` }, { name: `v_${i.item_id}`, label: `${i.nome}: validade`, type: 'date' }])]);
    if (!f) return false;
    const itens = faltam.map((i) => ({ item_id: i.item_id, quantidade: Number(String(f[`q_${i.item_id}`]).replace(',', '.')),
      lote: f[`l_${i.item_id}`] || undefined, validade: f[`v_${i.item_id}`] || undefined })).filter((i) => i.quantidade > 0);
    if (!itens.length) { toast('Nenhuma quantidade informada', true); return false; }
    const r = await api('POST', `/purchase-orders/${p.id}/receive`, { nota_fiscal: f.nota_fiscal, itens });
    toast(r.situacao === 'recebido' ? `${r.codigo} recebido e lançado no estoque` : 'Recebimento parcial lançado no estoque'); return true;
  });
  acao('data-pc-can', async (p) => {
    const f = await ask(`Cancelar ${p.codigo}`, p.situacao === 'recebido_parcial' ? '<p class="muted">O que já chegou continua no estoque.</p>' : '', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f?.motivo) return false;
    await api('POST', `/purchase-orders/${p.id}/cancel`, f); toast('Pedido cancelado'); return true;
  });
});
$('#pcSituacao').onchange = loadPurchases; $('#pcRefresh').onclick = loadPurchases;

$('#pcNovo').onclick = run(async () => {
  const { itens } = await api('GET', '/inventory');
  const f = await ask('Novo pedido de compra', '<p class="muted">Um item por vez aqui; para vários, use "Pedir os sugeridos".</p>', [
    { name: 'item_id', label: 'Item', options: itens.map((i) => [i.id, `${i.nome} (${i.codigo}) · disponível ${fmtQtd(i.disponivel)} ${i.unidade}`]) },
    { name: 'quantidade', label: 'Quantidade', type: 'number', step: '0.001', required: true },
    { name: 'urgente', label: 'Urgente?', options: [['nao', 'Não'], ['sim', 'Sim']] }, { name: 'observacao', label: 'Observação (opcional)' }]);
  if (!f) return;
  const p = await api('POST', '/purchase-orders', { itens: [{ item_id: f.item_id, quantidade: Number(f.quantidade.replace(',', '.')) }],
    urgente: f.urgente === 'sim', observacao: f.observacao || undefined });
  toast(`${p.codigo} solicitado`); $('#pcSituacao').value = 'abertos'; loadPurchases();
});

$('#pcForn').onclick = run(async () => {
  const { fornecedores } = await api('GET', '/suppliers');
  const admin = state.me.papel === 'admin';
  $('#modalBody').innerHTML = `<h2>Fornecedores</h2>${table([
    ['Nome', (s) => `${esc(s.nome)}${s.ativo ? '' : ` ${badge('inativo')}`}`],
    ['CNPJ', (s) => (s.cnpj ? s.cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : '—')],
    ['Contato', (s) => esc([s.email, s.telefone].filter(Boolean).join(' · ') || '—')],
    ['Pedidos abertos', (s) => s.pedidos_abertos],
    ['', (s) => (admin ? `<button class="sm" data-forn-at="${s.id}" data-ativo="${s.ativo ? '0' : '1'}">${s.ativo ? 'Desativar' : 'Reativar'}</button>` : '')],
  ], fornecedores)}<div class="toolbar" style="margin-top:.6rem"><button id="fornNovo" class="primary">Cadastrar fornecedor</button></div>`;
  $('#modalOk').hidden = true; $('#modal').onclose = null; $('#modal').showModal();
  document.querySelectorAll('[data-forn-at]').forEach((b) => b.onclick = run(async () => {
    await api('PATCH', `/suppliers/${b.dataset.fornAt}`, { ativo: b.dataset.ativo === '1' }); $('#modal').close(); toast('Fornecedor atualizado'); }));
  $('#fornNovo').onclick = run(async () => {
    $('#modal').close();
    const f = await ask('Cadastrar fornecedor', '', [{ name: 'nome', label: 'Razão social / nome', required: true }, { name: 'cnpj', label: 'CNPJ' },
      { name: 'email', label: 'E-mail', type: 'email' }, { name: 'telefone', label: 'Telefone' }]);
    if (!f) return;
    await api('POST', '/suppliers', { nome: f.nome, cnpj: f.cnpj || undefined, email: f.email || undefined, telefone: f.telefone || undefined });
    toast('Fornecedor cadastrado');
  });
});

// ------------------------------------------------------------------ glosas e recursos
const brl = (v) => (v ?? 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const CATEGORIA_GLOSA = { administrativa: 'Administrativa', tecnica: 'Técnica', linear: 'Linear' };
let glCache = null;
const loadDenials = run(async () => {
  loadTissAppeals();
  const qs = new URLSearchParams({ situacao: $('#glSituacao').value, de: $('#glDe').value, ate: $('#glAte').value });
  if ($('#glConvenio').value) qs.set('convenio_id', $('#glConvenio').value);
  const r = glCache = await api('GET', `/denials?${qs}`);
  if ($('#glConvenio').options.length === 1) $('#glConvenio').insertAdjacentHTML('beforeend', r.convenios.map((c) => `<option value="${c.id}">${esc(c.nome)}</option>`).join(''));
  const s = r.resumo;
  $('#glResumo').innerHTML = `<div><b>${brl(s.glosado)}</b>glosado (${s.quantidade})</div><div><b>${brl(s.recuperado)}</b>recuperado</div>
    <div class="${s.perdido ? 'err' : ''}"><b>${brl(s.perdido)}</b>perdido</div><div><b>${brl(s.em_disputa)}</b>em disputa</div>
    <div><b>${s.taxa_recuperacao_recursos === null ? '—' : `${String(s.taxa_recuperacao_recursos).replace('.', ',')}%`}</b>recuperado nos recursos</div>
    <div class="${s.prazos_vencendo ? 'err' : ''}"><b>${s.prazos_vencendo}</b>prazo(s) vencendo</div>`;
  $('#glList').innerHTML = table([
    ['Atendimento', (g) => `${esc(g.atendimento.paciente)}<div class="sub">${esc(g.atendimento.protocolo)}${g.atendimento.guia ? ` · guia ${esc(g.atendimento.guia)}` : ''}</div>
                           <div class="sub">${esc(g.atendimento.procedimento)} · ${esc(g.atendimento.data)}</div>`],
    ['Glosa', (g) => `<b>${brl(g.valor)}</b> de ${brl(g.atendimento.valor_faturado)}<div class="sub">${esc(g.convenio.nome)} · ${CATEGORIA_GLOSA[g.categoria]}${g.codigo_tiss ? ` · cód. ${esc(g.codigo_tiss)}` : ''}</div>
                     <div class="sub">${esc(g.motivo)}</div>`],
    ['Prazo do recurso', (g) => `${diaBR(g.prazo_recurso)}<div class="sub">demonstrativo ${diaBR(g.data_demonstrativo)}</div>`],
    ['Situação', (g) => `${badge(g.situacao)}${g.valor_recuperado !== null ? `<div class="sub">recuperado ${brl(g.valor_recuperado)}</div>` : ''}
      ${g.recurso ? `<div class="sub">recurso ${esc(g.recurso.em)}${g.recurso.protocolo_operadora ? ` · ${esc(g.recurso.protocolo_operadora)}` : ''}</div>` : ''}
      ${g.alertas.map((a) => `<div class="sub" style="color:var(--err)">⚠ ${esc(a)}</div>`).join('')}`],
    ['', (g) => `<div class="actions"><button class="sm" data-gl-ver="${g.id}">Detalhes</button>${g.situacao === 'aberta'
      ? `<button class="sm" data-gl-rec="${g.id}">Recorrer</button><button class="sm" data-gl-ace="${g.id}">Aceitar</button>` : ''}${
      g.situacao === 'recorrida' ? `<button class="sm" data-gl-dec="${g.id}">Decisão</button>` : ''}</div>`],
  ], r.glosas);
  $('#glConv').innerHTML = table([['Convênio', (c) => esc(c.nome)], ['Glosas', (c) => c.quantidade], ['Glosado', (c) => brl(c.glosado)],
    ['Recuperado', (c) => brl(c.recuperado)], ['Perdido', (c) => brl(c.perdido)], ['Em disputa', (c) => brl(c.em_disputa)]], r.por_convenio);

  const acao = (attr, fn) => document.querySelectorAll(`[${attr}]`).forEach((b) => b.onclick = run(async () => { if (await fn(b.getAttribute(attr))) loadDenials(); }));
  acao('data-gl-ver', async (id) => {
    const g = await api('GET', `/denials/${id}`);
    $('#modalBody').innerHTML = `<h2>Glosa de ${brl(g.valor)} · ${esc(g.convenio.nome)}</h2>
      <p>${esc(g.atendimento.paciente)} · ${esc(g.atendimento.procedimento)} (${esc(g.atendimento.protocolo)})</p><p>${esc(g.motivo)}</p>
      <p class="muted small">Registrada por ${esc(g.registrada_por)} em ${esc(g.registrada_em)}</p>
      ${g.recurso ? `<h3>Recurso</h3><p style="white-space:pre-wrap">${esc(g.recurso.justificativa)}</p><p class="muted small">${esc(g.recurso.por)} · ${esc(g.recurso.em)}</p>` : ''}
      ${g.decisao ? `<h3>Desfecho: ${esc(g.situacao)}</h3><p>${g.decisao.observacao ? esc(g.decisao.observacao) : ''}</p><p class="muted small">${esc(g.decisao.por)} · ${esc(g.decisao.em)}</p>` : ''}`;
    $('#modalOk').hidden = true; $('#modal').onclose = null; $('#modal').showModal();
  });
  acao('data-gl-rec', async (id) => {
    const g = glCache.glosas.find((x) => x.id === id);
    const f = await ask('Recurso de glosa', `<p class="muted">${esc(g.convenio.nome)} · ${brl(g.valor)} · prazo até ${diaBR(g.prazo_recurso)}</p>`, [
      { name: 'justificativa', label: 'Justificativa enviada à operadora (cite contrato, relatório, autorização…)', required: true },
      { name: 'protocolo_operadora', label: 'Protocolo do recurso na operadora (opcional)' }]);
    if (!f) return false;
    await api('POST', `/denials/${id}/appeal`, { justificativa: f.justificativa, protocolo_operadora: f.protocolo_operadora || undefined }); toast('Recurso registrado'); return true;
  });
  acao('data-gl-ace', async (id) => {
    const f = await ask('Aceitar a glosa', '<p class="muted">O valor entra como perdido.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f?.motivo) return false;
    await api('POST', `/denials/${id}/accept`, f); toast('Glosa aceita'); return true;
  });
  acao('data-gl-dec', async (id) => {
    const g = glCache.glosas.find((x) => x.id === id);
    const f = await ask('Decisão da operadora', `<p class="muted">Glosa de ${brl(g.valor)}</p>`, [
      { name: 'resultado', label: 'Resultado', options: [['revertida', 'Revertida (pagará tudo)'], ['parcial', 'Parcial'], ['mantida', 'Mantida (não pagará)']] },
      { name: 'valor_recuperado', label: 'Valor recuperado (R$), se parcial', type: 'number', step: '0.01' },
      { name: 'observacao', label: 'Observação (opcional)' }]);
    if (!f) return false;
    await api('POST', `/denials/${id}/decision`, { resultado: f.resultado, observacao: f.observacao || undefined,
      valor_recuperado: f.resultado === 'parcial' ? Number(f.valor_recuperado.replace(',', '.')) : undefined });
    toast('Decisão registrada'); return true;
  });
});
// ------------------------------------------------------------------ painel do faturamento (ADR-067)
const ETAPA_FAT = { sem_lote: 'Faturada, sem lote', em_lote: 'Em lote (sem protocolo)', protocolado: 'Protocolada (aguarda retorno)',
  com_retorno: 'Com retorno (a receber ou em disputa)', quitada: 'Quitada' };
const loadBillingPanel = run(async () => {
  const qs = new URLSearchParams();
  for (const [k, id] of [['de', '#fpDe'], ['ate', '#fpAte'], ['convenio_id', '#fpConvenio']]) if ($(id).value) qs.set(k, $(id).value);
  const r = await api('GET', `/faturamento/painel?${qs}`);
  if (!$('#fpDe').value) { $('#fpDe').value = r.periodo.de; $('#fpAte').value = r.periodo.ate; }
  if ($('#fpConvenio').options.length === 1) $('#fpConvenio').insertAdjacentHTML('beforeend', r.por_convenio.map((c) => `<option value="${c.id}">${esc(c.nome)}</option>`).join(''));
  const t = r.total, pct = (v) => (v === null ? '—' : `${v.toLocaleString('pt-BR')}%`);
  $('#fpResumo').innerHTML = `<div><b>${brl(t.faturado)}</b>faturado (${t.contas})</div><div><b>${brl(t.pago)}</b>pago</div><div><b>${brl(t.a_receber)}</b>a receber</div>
    <div><b>${brl(t.glosado)}</b>glosado (${pct(t.taxa_glosa)})</div><div><b>${brl(t.recuperado)}</b>recuperado em recurso</div><div><b>${brl(t.em_disputa)}</b>em disputa</div>
    <div><b>${t.prazo_medio_recebimento ? `${t.prazo_medio_recebimento.dias} dias` : '—'}</b>prazo médio de recebimento</div>`;
  // funil: uma barra por etapa, comprimento = valor faturado na etapa (uma série, sem legenda; valor e contas escritos ao lado)
  const max = Math.max(...Object.values(t.etapas).map((e) => e.valor), 1);
  $('#fpFunil').innerHTML = `<div role="table" aria-label="Contas faturadas por etapa do ciclo">${Object.entries(ETAPA_FAT).map(([k, nome]) => {
    const e = t.etapas[k];
    return `<div class="fp-linha" role="row" title="${esc(nome)}: ${e.contas} conta(s), ${brl(e.valor)}"><span class="fp-rot" role="cell">${esc(nome)}</span>
      <span class="fp-trilho" role="cell"><span class="fp-barra" style="width:${e.valor ? Math.max(0.6, (e.valor / max) * 100) : 0}%"></span></span>
      <span class="fp-val" role="cell"><b>${brl(e.valor)}</b> · ${e.contas}</span></div>`;
  }).join('')}</div>`;
  const a = r.alertas, L = r.limites;
  const blocos = [
    [a.travados_autorizacao.contas, `⛔ ${a.travados_autorizacao.contas} atendimento(s) realizado(s) travado(s) na autorização (${brl(a.travados_autorizacao.valor)})`, a.travados_autorizacao.itens.map((x) => `${x.protocolo} · ${x.paciente} · ${x.convenio} · atendido em ${diaBR(x.data)}`)],
    [a.glosas_prazo.length, `⛔ ${a.glosas_prazo.length} glosa(s) com prazo de recurso em até ${L.prazo_recurso} dias ou vencido`, a.glosas_prazo.map((x) => `${x.protocolo} · ${x.convenio} · ${brl(x.valor)} · ${x.dias < 0 ? `venceu há ${-x.dias} dia(s)` : x.dias === 0 ? 'vence hoje' : `vence em ${x.dias} dia(s)`}`)],
    [a.sem_lote.contas, `⚠ ${a.sem_lote.contas} conta(s) faturada(s) há mais de ${L.sem_lote} dias sem lote (${brl(a.sem_lote.valor)})`, a.sem_lote.itens.map((x) => `${x.protocolo} · ${x.paciente} · ${x.convenio} · ${brl(x.valor)} · ${x.dias} dias`)],
    [a.lotes_sem_protocolo.length, `⚠ ${a.lotes_sem_protocolo.length} lote(s) gerado(s) há mais de ${L.lote_sem_protocolo} dias sem protocolo`, a.lotes_sem_protocolo.map((x) => `Lote ${x.numero} · ${x.convenio} · ${x.guias} guia(s) · ${brl(x.valor)} · ${x.dias} dias`)],
    [a.recursos_sem_protocolo.length, `⚠ ${a.recursos_sem_protocolo.length} recurso(s) de glosa gerado(s) há mais de ${L.recurso_sem_protocolo} dias sem protocolo`, a.recursos_sem_protocolo.map((x) => `Recurso ${x.numero} · ${x.convenio} · ${brl(x.valor)} · ${x.dias} dias`)],
    [a.sem_retorno.contas, `⚠ ${a.sem_retorno.contas} conta(s) protocolada(s) há mais de ${L.sem_retorno} dias sem demonstrativo (${brl(a.sem_retorno.valor)})`, a.sem_retorno.itens.map((x) => `${x.protocolo} · ${x.convenio} · lote ${x.lote} · ${x.dias} dias`)],
  ].filter(([n]) => n);
  $('#fpAlertas').innerHTML = blocos.length ? blocos.map(([, titulo, itens]) => `<details class="fp-alerta"><summary>${esc(titulo)}</summary><ul>${itens.map((i) => `<li class="small">${esc(i)}</li>`).join('')}</ul></details>`).join('')
    : '<p class="muted">Nada parado: tudo dentro dos prazos.</p>';
  $('#fpConv').innerHTML = table([
    ['Convênio', (c) => esc(c.nome)], ['Faturado', (c) => `${brl(c.faturado)}<div class="sub">${c.contas} conta(s)</div>`],
    ['Sem lote', (c) => brl(c.etapas.sem_lote.valor)], ['Em lote', (c) => brl(c.etapas.em_lote.valor)], ['Protocolado', (c) => brl(c.etapas.protocolado.valor)],
    ['Pago', (c) => brl(c.pago)], ['Glosado', (c) => `${brl(c.glosado)}<div class="sub">${pct(c.taxa_glosa)} do faturado</div>`],
    ['Recuperado', (c) => `${brl(c.recuperado)}<div class="sub">${pct(c.taxa_recuperacao)} das decididas</div>`],
    ['A receber', (c) => `<b>${brl(c.a_receber)}</b>`], ['Prazo médio', (c) => (c.prazo_medio_recebimento ? `${c.prazo_medio_recebimento.dias} dias` : '—')],
  ], r.por_convenio);
});
['#fpConvenio', '#fpDe', '#fpAte'].forEach((s) => $(s).onchange = loadBillingPanel); $('#fpRefresh').onclick = loadBillingPanel;
$('#fpCsv').onclick = run(() => baixarCsv(`/faturamento/painel.csv?${filtrosDe([['de', '#fpDe'], ['ate', '#fpAte'], ['convenio_id', '#fpConvenio']])}`));

// ------------------------------------------------------------------ análise de glosas (ADR-068)
const SUGESTAO_GL = { recorrer: '↩ Recorrer', nao_insistir: '✋ Não insistir', corrigir_na_origem: '🔧 Corrigir na origem' };
const loadDenialAnalysis = run(async () => {
  const qs = new URLSearchParams();
  for (const [k, id] of [['de', '#gaDe'], ['ate', '#gaAte'], ['convenio_id', '#gaConvenio']]) if ($(id).value) qs.set(k, $(id).value);
  const r = await api('GET', `/faturamento/glosas/analise?${qs}`);
  if (!$('#gaDe').value) { $('#gaDe').value = r.periodo.de; $('#gaAte').value = r.periodo.ate; }
  if ($('#gaConvenio').options.length === 1) $('#gaConvenio').insertAdjacentHTML('beforeend', r.convenios.map((c) => `<option value="${c.id}">${esc(c.nome)}</option>`).join(''));
  const t = r.total, pct = (v) => (v === null ? '—' : `${v.toLocaleString('pt-BR')}%`);
  $('#gaResumo').innerHTML = `<div><b>${brl(t.faturado)}</b>faturado (${t.contas_faturadas} contas)</div><div><b>${brl(t.glosado)}</b>glosado (${pct(t.taxa_glosa)}) em ${t.glosas} glosa(s)</div>
    <div><b>${brl(t.recuperado)}</b>recuperado (${pct(t.taxa_reversao)} das decididas)</div><div><b>${brl(t.perdido)}</b>perdido</div>
    <div><b>${brl(t.em_disputa)}</b>em disputa</div><div><b>${brl(t.aceitas_sem_recurso.valor)}</b>aceito sem recurso (${t.aceitas_sem_recurso.glosas})</div>`;
  // motivos: uma barra por motivo, comprimento = valor glosado (uma série; valor e participação escritos ao lado)
  const max = Math.max(...r.motivos.map((m) => m.glosado), 1);
  $('#gaMotivos').innerHTML = r.motivos.length ? `<div class="fp-funil" role="table" aria-label="Motivos de glosa por valor glosado">${r.motivos.map((m) => `
    <div class="ga-motivo" role="row">
      <div class="fp-linha"><span class="fp-rot" role="cell" title="${esc(m.motivos_digitados.map((x) => `${x.texto} (${x.glosas})`).join(' · '))}">${m.pareto ? '★ ' : ''}${m.codigo ? `<b>${esc(m.codigo)}</b> ` : ''}${esc(m.descricao)}</span>
        <span class="fp-trilho" role="cell"><span class="fp-barra" style="width:${Math.max(0.6, (m.glosado / max) * 100)}%"></span></span>
        <span class="fp-val" role="cell"><b>${brl(m.glosado)}</b> · ${pct(m.participacao)} · ${m.glosas} glosa(s)</span></div>
      <div class="sub">${esc(({ administrativa: 'Administrativa', tecnica: 'Técnica', linear: 'Linear' })[m.categoria] ?? '')} · ${m.recorridas} recorrida(s), ${m.decididas} decidida(s), reversão ${pct(m.taxa_reversao)} · perdido ${brl(m.perdido)} · em disputa ${brl(m.em_disputa)}
        · ${m.convenios.slice(0, 3).map((c) => `${esc(c.nome)} ${brl(c.glosado)}`).join(', ')}</div>
      ${m.sugestoes.map((x) => `<div class="ga-sug ga-${x.tipo}"><b>${SUGESTAO_GL[x.tipo] ?? x.tipo}:</b> ${esc(x.texto)}</div>`).join('')}
    </div>`).join('')}</div>` : '<p class="muted">Nenhuma glosa nas contas faturadas no período.</p>';
  const principal = (x) => (x.motivo_principal ? `${x.motivo_principal.codigo ? `<b>${esc(x.motivo_principal.codigo)}</b> ` : ''}${esc(x.motivo_principal.descricao)}` : '—');
  const cols = (rotulo, nome) => [[rotulo, nome], ['Faturado', (x) => `${brl(x.faturado)}<div class="sub">${x.contas_faturadas} conta(s)</div>`],
    ['Glosado', (x) => `${brl(x.glosado)}<div class="sub">${x.glosas} glosa(s) em ${x.contas} conta(s)</div>`], ['Taxa de glosa', (x) => `<b>${pct(x.taxa_glosa)}</b>`],
    ['Reversão', (x) => pct(x.taxa_reversao)], ['Perdido', (x) => brl(x.perdido)], ['Motivo principal', principal]];
  const comGlosa = (xs) => xs.filter((x) => x.glosas > 0);
  $('#gaConv').innerHTML = table(cols('Convênio', (x) => esc(x.nome)), r.por_convenio);
  $('#gaProc').innerHTML = comGlosa(r.por_procedimento).length ? table(cols('Procedimento', (x) => `${esc(x.nome)}<div class="sub">${esc(x.codigo)}</div>`), comGlosa(r.por_procedimento)) : '<p class="muted">Nenhum procedimento com glosa.</p>';
  $('#gaProf').innerHTML = comGlosa(r.por_profissional).length ? table(cols('Profissional', (x) => esc(x.nome)), comGlosa(r.por_profissional)) : '<p class="muted">Nenhum profissional com glosa.</p>';
  $('#gaMes').innerHTML = table(cols('Mês', (x) => esc(x.mes.split('-').reverse().join('/'))), r.por_mes);
});
// ------------------------------------------------------------------ margem por convênio (ADR-074)
const mgPct = (v) => (v === null ? '—' : `<span class="${v < 0 ? 'fx-neg' : ''}">${v.toLocaleString('pt-BR')}%</span>`);
const mgCols = (rotulo, nome) => [[rotulo, nome],
  ['Atend.', (x) => `${x.atendimentos}${x.atendimentos_sem_custo ? `<div class="sub ps-alerta" title="sem custo do procedimento ou sem centro de custo">${x.atendimentos_sem_custo} custo incompleto</div>` : ''}`],
  ['Receita líquida', (x) => `${brl(x.receita_liquida)}<div class="sub">prevista ${brl(x.receita_prevista)} · glosa perdida ${brl(x.glosa_perdida)}</div>`],
  ['Custo', (x) => `${brl(x.custo)}${x.custo_por_atendimento !== null ? `<div class="sub">${brl(x.custo_por_atendimento)} por atendimento</div>` : ''}`],
  ['Margem', (x) => `<b>${fxValor(x.margem)}</b> · ${mgPct(x.margem_pct)}${x.em_disputa ? `<div class="sub">se perder a disputa (${brl(x.em_disputa)}): ${fxValor(x.margem_se_perder_disputa)}</div>` : ''}`],
  ['Recebido', (x) => brl(x.recebido)]];
const loadMargin = run(async () => {
  // ao mudar só uma ponta, a outra acompanha (sem período invertido)
  if ($('#mgDe').value && $('#mgAte').value && $('#mgDe').value > $('#mgAte').value) $(document.activeElement === $('#mgAte') ? '#mgDe' : '#mgAte').value = document.activeElement === $('#mgAte') ? $('#mgAte').value : $('#mgDe').value;
  const qs = filtrosDe([['de', '#mgDe'], ['ate', '#mgAte'], ['convenio_id', '#mgConvenio']]);
  const r = await api('GET', `/faturamento/margem?${qs}`);
  $('#mgDe').value = r.periodo.de; $('#mgAte').value = r.periodo.ate;
  if ($('#mgConvenio').options.length === 1) {
    const cs = (await api('GET', '/insurers')).convenios ?? [];
    $('#mgConvenio').insertAdjacentHTML('beforeend', cs.filter((c) => c.tipo !== 'particular').map((c) => `<option value="${c.id}">${esc(c.nome)}</option>`).join('') + '<option value="particular">Particular</option>');
  }
  const t = r.total, p = r.pendencias;
  const avisos = [p.sem_centros && 'nenhum centro de custo cadastrado: o custo é só o material padrão',
    p.contas_sem_rateio && `${p.contas_sem_rateio} conta(s) a pagar sem rateio (${brl(p.valor_sem_rateio)}) fora do custo`,
    p.itens_sem_preco.length && `${p.itens_sem_preco.length} item(ns) sem preço de compra: ${p.itens_sem_preco.slice(0, 5).map(esc).join(', ')}`,
    p.atendimentos_sem_custo && `${p.atendimentos_sem_custo} atendimento(s) com custo incompleto (sem centro de custo para a sala)`].filter(Boolean);
  $('#mgAvisos').innerHTML = avisos.length ? `<div class="warn small"><b>O custo pode estar menor do que é:</b> ${avisos.join(' · ')}. Acerte em Custos.</div>` : '';
  $('#mgResumo').innerHTML = `<div><b>${brl(t.receita_liquida)}</b>receita líquida (${t.atendimentos} atendimentos)</div><div><b>${brl(t.glosa_perdida)}</b>glosa perdida</div>
    <div><b>${brl(t.custo)}</b>custo</div><div class="${t.margem < 0 ? 'err' : ''}"><b>${brl(t.margem)}</b>margem (${mgPct(t.margem_pct)})</div>
    <div class="${t.em_disputa ? 'warn' : ''}"><b>${brl(t.em_disputa)}</b>em disputa · margem no pior caso ${brl(t.margem_se_perder_disputa)}</div><div><b>${brl(t.recebido)}</b>recebido</div>`;
  mgState.base = r; if (!$('#mgSim').hidden) mgSimForm();
  $('#mgConv').innerHTML = r.por_convenio.length ? table(mgCols('Convênio', (c) => `<b>${esc(c.nome)}</b>${c.registro_ans ? `<div class="sub">ANS ${esc(c.registro_ans)}</div>` : ''}`), r.por_convenio)
    : '<p class="muted">Nenhum atendimento realizado nas competências.</p>';
  $('#mgPrejuizo').innerHTML = r.prejuizo.length ? table(mgCols('Convênio · procedimento', (x) => `${esc(x.convenio)}<div class="sub">${esc(x.nome)}${x.codigo ? ` · ${esc(x.codigo)}` : ''}</div>`), r.prejuizo)
    : '<p class="muted">Nenhum procedimento com margem negativa.</p>';
  $('#mgProc').innerHTML = table(mgCols('Procedimento', (x) => `${esc(x.nome)}<div class="sub">${x.codigo ? esc(x.codigo) + ' · ' : ''}${x.convenios.map(esc).join(', ')}</div>`), r.por_procedimento);
});
// simulador de reajuste (ADR-075): um cenário por convênio, reajuste próprio por procedimento opcional
const mgState = { base: null, proprios: new Map() };   // proprios: "conv|proc" → %
const mgNum = (v) => { const t = String(v ?? '').trim(); return t === '' ? undefined : Number(t.replace(',', '.')); };
function mgSimForm() {
  const r = mgState.base; if (!r) return;
  $('#mgSimForm').innerHTML = r.por_convenio.length ? table([['Convênio', (c) => `<b>${esc(c.nome)}</b>`],
    ['Margem hoje', (c) => `${fxValor(c.margem)} · ${mgPct(c.margem_pct)}`],
    ['Reajuste (%)', (c) => `<input type="text" inputmode="decimal" data-sim-r="${c.id}" style="width:5rem" placeholder="0">`],
    ['Glosa perdida (%)', (c) => `<input type="text" inputmode="decimal" data-sim-g="${c.id}" style="width:5rem" placeholder="${c.receita_prevista ? (Math.round((c.glosa_perdida / c.receita_prevista) * 1000) / 10).toLocaleString('pt-BR') : '0'} hoje">`]], r.por_convenio)
    : '<p class="muted">Nenhum atendimento para simular.</p>';
  $('#mgSimRes').innerHTML = '';
}
const mgSimRodar = run(async () => {
  const r = mgState.base; if (!r) return;
  const cenarios = r.por_convenio.map((c) => {
    const procs = [...mgState.proprios].filter(([k]) => k.startsWith(`${c.id}|`)).map(([k, v]) => ({ procedimento_id: k.split('|')[1], reajuste_pct: v }));
    const rp = mgNum($(`[data-sim-r="${c.id}"]`)?.value), gm = mgNum($(`[data-sim-g="${c.id}"]`)?.value);
    return (rp !== undefined || gm !== undefined || procs.length) ? { convenio_id: c.id, reajuste_pct: rp ?? 0, ...(gm !== undefined ? { glosa_meta_pct: gm } : {}), procedimentos: procs } : null;
  }).filter(Boolean);
  const s = await api('POST', '/faturamento/margem/simulacao', { de: r.periodo.de, ate: r.periodo.ate, margem_alvo_pct: mgNum($('#mgAlvo').value) ?? 0, cenarios });
  const abertos = new Set([...document.querySelectorAll('#mgSimRes details[open]')].map((d) => d.dataset.conv));   // continua aberto ao refazer
  const alvo = s.margem_alvo_pct, t = s.total;
  const reaj = (v, p) => (!p.simulado.custo ? '<span class="muted">sem custo cadastrado</span>' : v === null ? '<span class="muted">sem receita</span>'
    : v <= 0 ? `<span class="muted">já cobre (o preço pode cair até ${(-v).toLocaleString('pt-BR')}%)</span>` : `<b>${v.toLocaleString('pt-BR')}%</b>`);
  $('#mgSimRes').innerHTML = `<div class="ld-resumo"><div><b>${fxValor(t.atual.margem)} → ${fxValor(t.simulado.margem)}</b>margem total (${mgPct(t.atual.margem_pct)} → ${mgPct(t.simulado.margem_pct)})</div>
      <div class="${t.simulado.ganho < 0 ? 'err' : ''}"><b>${fxValor(t.simulado.ganho)}</b>ganho no período</div><div><b>${t.simulado.reajuste_medio_pct === null ? '—' : `${t.simulado.reajuste_medio_pct.toLocaleString('pt-BR')}%`}</b>reajuste médio ponderado</div>
      <div class="${s.ainda_com_prejuizo.length ? 'warn' : ''}"><b>${s.ainda_com_prejuizo.length}</b>procedimento(s) ainda com prejuízo</div></div>
    ${s.por_convenio.map((c) => `<details class="mg-conv" data-conv="${c.id}"${c.simulado.margem < 0 || abertos.has(c.id) ? ' open' : ''}><summary><b>${esc(c.nome)}</b> · margem ${fxValor(c.atual.margem)} → <b>${fxValor(c.simulado.margem)}</b> (${mgPct(c.simulado.margem_pct)}) · ganho ${fxValor(c.simulado.ganho)}${c.cenario ? ` · reajuste ${c.cenario.reajuste_pct.toLocaleString('pt-BR')}%${c.cenario.glosa_meta_pct !== null ? `, glosa ${c.cenario.glosa_meta_pct.toLocaleString('pt-BR')}%` : ''}${c.cenario.procedimentos_com_reajuste_proprio ? `, ${c.cenario.procedimentos_com_reajuste_proprio} com reajuste próprio` : ''}` : ''}</summary>
      ${table([['Procedimento', (p) => `${esc(p.nome)}<div class="sub">${p.codigo ? esc(p.codigo) + ' · ' : ''}${p.atendimentos} atend.</div>`],
        ['Reajuste próprio (%)', (p) => (p.id ? `<input type="text" inputmode="decimal" data-sim-p="${c.id}|${p.id}" value="${mgState.proprios.has(`${c.id}|${p.id}`) ? mgState.proprios.get(`${c.id}|${p.id}`) : ''}" placeholder="${p.simulado.reajuste_pct.toLocaleString('pt-BR')}" style="width:5rem">` : '—')],
        ['Margem', (p) => `${fxValor(p.atual.margem)} → <b>${fxValor(p.simulado.margem)}</b><div class="sub">${mgPct(p.simulado.margem_pct)} · glosa ${p.simulado.glosa_pct.toLocaleString('pt-BR')}%</div>`],
        ['Para empatar', (p) => reaj(p.simulado.reajuste_para_empatar_pct, p)],
        ...(alvo ? [[`Para ${alvo.toLocaleString('pt-BR')}% de margem`, (p) => reaj(p.simulado.reajuste_para_alvo_pct, p)]] : [])], c.procedimentos)}</details>`).join('')}
    <p class="muted small">${esc(s.aviso)} "Para empatar" e "para a margem alvo" são o reajuste sobre o preço de hoje, com a glosa do cenário.</p>`;
  $('#mgSimRes').querySelectorAll('details.mg-conv').forEach((d) => {
    const c = s.por_convenio.find((x) => x.id === d.dataset.conv);
    if (!c?.cenario || c.id === 'particular') return;
    d.querySelector('summary').insertAdjacentHTML('beforeend', ` <button class="sm" data-sim-ad="${c.id}">Registrar como aditivo…</button>`);
    d.querySelector('[data-sim-ad]').onclick = run(async (ev) => {
      ev.preventDefault();   // o botão fica no resumo: não abre nem fecha o convênio
      const proprios = c.procedimentos.filter((p) => p.id && mgState.proprios.has(`${c.id}|${p.id}`)).map((p) => `${p.codigo}; ${mgState.proprios.get(`${c.id}|${p.id}`)}%`);
      const out = await registrarAditivoUI({ id: c.id, nome: c.nome }, c.procedimentos.filter((p) => p.id).map((p) => ({ id: p.id, codigo: p.codigo })), {
        reajuste: c.cenario.reajuste_pct || '', itens: proprios.join('\n'), motivo: `Simulação ${r.periodo.de} a ${r.periodo.ate}`,
        nota: 'O aditivo reajusta o preço do convênio; a coparticipação não muda. A meta de glosa da simulação não entra no aditivo.' });
      if (out) { $('#mgSimRes').insertAdjacentHTML('afterbegin', `<div class="small">Aditivo ${esc(out.aditivo.numero)} registrado: ${out.contas.atualizadas} conta(s) atualizada(s)${out.contas.faturadas_preco_antigo.length ? `, ${out.contas.faturadas_preco_antigo.length} faturada(s) com preço antigo (complemento ${brl(out.contas.complemento)})` : ''}. Veja em Convênios › Cobertura.</div>`); }
    });
  });
  $('#mgSimRes').querySelectorAll('[data-sim-p]').forEach((i) => i.onchange = () => {
    const v = mgNum(i.value); if (v === undefined) mgState.proprios.delete(i.dataset.simP); else mgState.proprios.set(i.dataset.simP, v); mgSimRodar();
  });
});
$('#mgSimular').onclick = () => { $('#mgSim').hidden = false; mgState.proprios.clear(); mgSimForm(); $('#mgSim').scrollIntoView({ behavior: 'smooth' }); };
$('#mgSimFechar').onclick = () => { $('#mgSim').hidden = true; };
$('#mgSimRodar').onclick = mgSimRodar;
['#mgConvenio', '#mgDe', '#mgAte'].forEach((s) => $(s).onchange = loadMargin); $('#mgRefresh').onclick = loadMargin;
$('#mgCsv').onclick = run(async () => {
  const f = await ask('Baixar planilha da margem', '<p class="muted small">Mesmas competências e convênio da tela.</p>', [{ name: 'nivel', label: 'Uma linha por',
    options: [['convenio', 'Convênio'], ['procedimento', 'Procedimento'], ['convenio_procedimento', 'Convênio e procedimento']] }]);
  if (!f) return;
  const qs = filtrosDe([['de', '#mgDe'], ['ate', '#mgAte'], ['convenio_id', '#mgConvenio']]); qs.set('nivel', f.nivel);
  await baixarCsv(`/faturamento/margem.csv?${qs}`);
});
['#gaConvenio', '#gaDe', '#gaAte'].forEach((s) => $(s).onchange = loadDenialAnalysis); $('#gaRefresh').onclick = loadDenialAnalysis;
$('#gaCsv').onclick = run(async () => {
  const f = await ask('Baixar planilha da análise de glosas', '<p class="muted small">Mesmo período e convênio da tela.</p>', [{ name: 'dimensao', label: 'Agrupar por',
    options: [['motivo', 'Motivo (Tabela 38)'], ['convenio', 'Convênio'], ['procedimento', 'Procedimento'], ['profissional', 'Profissional'], ['mes', 'Mês de faturamento']] }]);
  if (!f) return;
  const qs = filtrosDe([['de', '#gaDe'], ['ate', '#gaAte'], ['convenio_id', '#gaConvenio']]); qs.set('dimensao', f.dimensao);
  await baixarCsv(`/faturamento/glosas/analise.csv?${qs}`);
});

// ------------------------------------------------------------------ recurso de glosa TISS (ADR-066)
const loadTissAppeals = run(async () => {
  const [{ glosas }, { recursos }] = await Promise.all([api('GET', '/tiss/recursos/glosas'), api('GET', '/tiss/recursos')]);
  const lotes = [...new Map(glosas.filter((g) => g.lote && !g.pendencias.length).map((g) => [g.lote.id, g])).values()];
  $('#glrGlosas').innerHTML = glosas.length ? table([
    ['Glosa', (g) => `<b>${brl(g.valor)}</b> · cód. ${esc(g.codigo_tiss ?? '—')}<div class="sub">${esc(g.motivo)}</div>`],
    ['Atendimento', (g) => `${esc(g.protocolo)}<div class="sub">${esc(g.paciente)} · ${esc(g.convenio.nome)}</div>`],
    ['Lote', (g) => (g.lote ? `${esc(g.lote.numero)}<div class="sub">protocolo ${esc(g.lote.protocolo)} · guia ${esc(g.lote.guia)}</div>` : '<span class="muted">—</span>')],
    ['Prazo', (g) => diaBR(g.prazo_recurso)],
    ['', (g) => (g.pendencias.length ? g.pendencias.map((p) => `<div class="sub">⛔ ${esc(p.mensagem)}</div>`).join('') : '<span class="muted small">pronta</span>')],
  ], glosas) + (lotes.length ? `<div class="toolbar">${lotes.map((g) => `<button class="sm" data-glr-lote="${g.lote.id}">Gerar recurso do lote ${esc(g.lote.numero)} (${esc(g.convenio.nome)})</button>`).join(' ')}</div>` : '')
    : '<p class="muted">Nenhuma glosa aberta fora de recurso.</p>';
  $('#glrLista').innerHTML = recursos.length ? table([
    ['Recurso', (r) => `<b>${esc(r.numero)}</b><div class="sub">${esc(r.convenio)} · lote ${esc(r.lote)}</div>`],
    ['Guias', (r) => `${r.guias} · ${brl(r.total)}`],
    ['Situação', (r) => `${badge(r.status)}${r.protocolo ? `<div class="sub">protocolo ${esc(r.protocolo)} em ${esc(r.data_protocolo)}</div>` : ''}${
      r.motivo_recusa ? `<div class="sub">${esc(r.motivo_recusa)}</div>` : ''}${r.motivo_cancelamento ? `<div class="sub">${esc(r.motivo_cancelamento)}</div>` : ''}`],
    ['', (r) => `<button class="sm" data-glr-xml="${r.id}" data-num="${esc(r.numero)}">Baixar XML</button>${r.status === 'gerado'
      ? ` <button class="sm" data-glr-prot="${r.id}">Protocolo</button> <button class="sm" data-glr-can="${r.id}">Cancelar</button>` : ''}`],
  ], recursos) : '';
  document.querySelectorAll('[data-glr-lote]').forEach((b) => b.onclick = run(async () => {
    const doLote = glosas.filter((g) => g.lote?.id === b.dataset.glrLote && !g.pendencias.length);
    const r = await ask(`Recurso de glosa · lote ${doLote[0].lote.numero}`, '<p class="muted">Justifique cada glosa (até 500 caracteres). Deixe em branco a que não vai recorrer.</p>',
      doLote.map((g) => ({ name: g.glosa_id, label: `${g.protocolo} · cód. ${g.codigo_tiss} · ${brl(g.valor)} — ${g.motivo}`.slice(0, 160), type: 'textarea', rows: 3 })));
    if (!r) return;
    const sel = doLote.filter((g) => r[g.glosa_id]).map((g) => ({ glosa_id: g.glosa_id, justificativa: r[g.glosa_id] }));
    if (!sel.length) return toast('Nenhuma glosa justificada', true);
    const x = await api('POST', '/tiss/recursos', { lote_id: b.dataset.glrLote, glosas: sel });
    await baixarGuia(x.xml_url, x.numero, `recurso-glosa-tiss-${x.numero}.xml`);
    toast(`Recurso ${x.numero}: ${sel.length} glosa(s), ${brl(x.total)}. Envie o XML pelo portal da operadora`); loadDenials();
  }));
  document.querySelectorAll('[data-glr-xml]').forEach((b) => b.onclick = run(() => baixarGuia(`/api/v1/tiss/recursos/${b.dataset.glrXml}/xml`, b.dataset.num, `recurso-glosa-tiss-${b.dataset.num}.xml`)));
  document.querySelectorAll('[data-glr-prot]').forEach((b) => b.onclick = run(async () => {
    const r = await ask('Protocolo do recurso', '<p class="muted">Número que a operadora deu ao receber o recurso.</p>',
      [{ name: 'numero', label: 'Número do protocolo', required: true }, { name: 'data', label: 'Data', type: 'date', value: new Date().toLocaleDateString('sv-SE', { timeZone: state.tz }) }]);
    if (!r) return; await api('POST', `/tiss/recursos/${b.dataset.glrProt}/protocolo`, { numero: r.numero, data: r.data || undefined }); toast('Protocolo registrado'); loadDenials();
  }));
  document.querySelectorAll('[data-glr-can]').forEach((b) => b.onclick = run(async () => {
    const r = await ask('Cancelar o recurso', '<p class="muted">Só antes de enviar. As glosas voltam a ficar abertas.</p>', [{ name: 'motivo', label: 'Motivo', type: 'textarea', rows: 3, required: true }]);
    if (!r) return; await api('POST', `/tiss/recursos/${b.dataset.glrCan}/cancelar`, { motivo: r.motivo }); toast('Recurso cancelado'); loadDenials();
  }));
});
$('#glrRecibo').onclick = () => $('#glrFile').click();
$('#glrFile').onchange = run(async (ev) => {
  const f = ev.target.files[0]; ev.target.value = '';
  if (!f) return;
  const bruto = new Uint8Array(await f.arrayBuffer());
  const xml = new TextDecoder(/encoding=["']utf-8/i.test(new TextDecoder('latin1').decode(bruto.slice(0, 200))) ? 'utf-8' : 'latin1').decode(bruto);
  let r;
  try { r = await api('POST', '/tiss/recursos-recibos', { xml }); }
  catch (e) {
    if (!['TISS_INFORME_O_RECURSO', 'TISS_RECURSO_AMBIGUO'].includes(e.code)) throw e;
    const { recursos } = await api('GET', '/tiss/recursos?status=gerado');
    if (!recursos.length) throw e;
    const q = await ask('Qual recurso?', `<p class="muted">${esc(e.message)}</p>`, [{ name: 'id', label: 'Recurso', options: recursos.map((x) => [x.id, `${x.numero} · ${x.convenio} · lote ${x.lote}`]) }]);
    if (!q) return;
    r = await api('POST', '/tiss/recursos-recibos', { xml, recurso_id: q.id });
  }
  toast(`Recurso ${r.recurso.numero}: ${r.recurso.status}${r.recurso.protocolo ? ` (protocolo ${r.recurso.protocolo})` : ''}${r.avisos.length ? ` · ${r.avisos.join(' · ')}` : ''}`, r.avisos.length > 0);
  loadDenials();
});
['#glSituacao', '#glConvenio', '#glDe', '#glAte'].forEach((s) => $(s).onchange = loadDenials); $('#glRefresh').onclick = loadDenials;

$('#glNova').onclick = run(async () => {
  const f = await ask('Registrar glosa', '<p class="muted">Do demonstrativo de pagamento da operadora. O atendimento precisa estar faturado.</p>', [
    { name: 'atendimento', label: 'Protocolo do atendimento (ONC-…) ou nº da guia', required: true },
    { name: 'valor', label: 'Valor glosado (R$)', type: 'number', step: '0.01', required: true },
    { name: 'categoria', label: 'Categoria', options: Object.entries(CATEGORIA_GLOSA) },
    { name: 'codigo_tiss', label: 'Código da glosa no demonstrativo (4 dígitos, opcional)' },
    { name: 'motivo', label: 'Motivo informado pela operadora', required: true },
    { name: 'data_demonstrativo', label: 'Data do demonstrativo', type: 'date', value: today() },
    { name: 'prazo_recurso', label: `Prazo do recurso (vazio = ${glCache?.prazo_recurso_dias ?? 30} dias após o demonstrativo)`, type: 'date' }]);
  if (!f) return;
  const g = await api('POST', '/denials', { atendimento: f.atendimento, valor: Number(f.valor.replace(',', '.')), categoria: f.categoria,
    codigo_tiss: f.codigo_tiss || undefined, motivo: f.motivo, data_demonstrativo: f.data_demonstrativo || undefined, prazo_recurso: f.prazo_recurso || undefined });
  toast(`Glosa registrada: recurso até ${diaBR(g.prazo_recurso)}`); $('#glSituacao').value = 'abertas'; loadDenials();
});

// ------------------------------------------------------------------ contas a pagar
const CATEGORIA_CONTA = { materiais: 'Materiais', medicamentos: 'Medicamentos', servicos: 'Serviços', utilidades: 'Água, luz, telefone',
                          impostos: 'Impostos e taxas', pessoal: 'Pessoal', outros: 'Outros' };
const FORMA_PAG = [['pix', 'Pix'], ['boleto', 'Boleto'], ['transferencia', 'Transferência'], ['cartao', 'Cartão'], ['dinheiro', 'Dinheiro']];
// valor digitado em reais: aceita 1234,56, 1.234,56 e 1234.56 (com vírgula, o ponto é separador de milhar)
const reaisCampo = (v) => { const t = String(v).trim().replace(/^R\$\s*/, ''); return Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t); };
let cpCache = null;
const loadPayables = run(async () => {
  const qs = new URLSearchParams({ situacao: $('#cpSituacao').value });
  if ($('#cpDe').value) qs.set('de', $('#cpDe').value);
  if ($('#cpAte').value) qs.set('ate', $('#cpAte').value);
  const r = cpCache = await api('GET', `/payables?${qs}`);
  const s = r.resumo;
  $('#cpResumo').innerHTML = `<div><b>${brl(s.em_aberto)}</b>em aberto</div>
    <div class="${s.titulos_vencidos ? 'err' : ''}"><b>${brl(s.vencido)}</b>vencido (${s.titulos_vencidos})</div>
    <div><b>${brl(s.vence_em_7_dias)}</b>vence em 7 dias</div><div><b>${brl(s.pago_no_mes)}</b>pago no mês</div>`;
  $('#cpPendentes').innerHTML = r.pedidos_sem_titulo.length ? `<h3 class="mn-h">Pedidos recebidos sem título</h3>` + table([
    ['Pedido', (p) => `<b>${esc(p.codigo)}</b>${p.situacao === 'cancelado' ? '<div class="sub">cancelado após receber parte</div>' : ''}`],
    ['Fornecedor', (p) => esc(p.fornecedor)], ['Recebido', (p) => brl(p.valor_recebido)],
    ['', (p) => `<button class="sm" data-cp-ped="${p.id}">Lançar título</button>`],
  ], r.pedidos_sem_titulo) : '';
  $('#cpList').innerHTML = `<h3 class="mn-h">Títulos</h3>` + table([
    ['Vencimento', (t) => `${diaBR(t.vencimento)}${t.vencido ? `<div class="sub" style="color:var(--err)">⚠ vencido há ${-t.dias_para_vencer} dia(s)</div>`
      : t.dias_para_vencer !== null && t.dias_para_vencer <= 7 ? `<div class="sub">${t.dias_para_vencer === 0 ? 'vence hoje' : `em ${t.dias_para_vencer} dia(s)`}</div>` : ''}`],
    ['Conta', (t) => `${esc(t.descricao)}${t.parcelas > 1 ? ` <span class="muted">(${t.parcela}/${t.parcelas})</span>` : ''}
      <div class="sub">${CATEGORIA_CONTA[t.categoria]}${t.fornecedor ? ` · ${esc(t.fornecedor.nome)}` : ''}${t.documento ? ` · ${esc(t.documento)}` : ''}</div>`],
    ['Valor', (t) => `<b>${brl(t.valor)}</b>${t.bruto ? `<div class="sub">bruto ${brl(t.bruto)} · retido ${t.retencoes.map((x) => `${RET_NOME[x.tributo]} ${brl(x.valor)}`).join(', ')}</div>` : ''}${
      t.guia_retencao ? `<div class="sub">guia de ${RET_NOME[t.guia_retencao.tributo]} ${mmaaBR(t.guia_retencao.competencia)}</div>` : ''}`],
    ['Situação', (t) => `${badge(t.situacao)}${t.pagamento ? `<div class="sub">${brl(t.pagamento.valor)} em ${diaBR(t.pagamento.data)} · ${esc(FORMA_PAG.find((f) => f[0] === t.pagamento.forma)?.[1] ?? t.pagamento.forma)}${t.pagamento.comprovante ? ` · ${esc(t.pagamento.comprovante)}` : ''}</div>` : ''}
      ${t.motivo_cancelamento ? `<div class="sub">${esc(t.motivo_cancelamento)}</div>` : ''}`],
    ['', (t) => t.situacao === 'aberto' ? `<div class="actions"><button class="sm" data-cp-pag="${t.id}">Pagar</button>${state.me?.papel === 'admin'
      ? `<button class="sm" data-cp-can="${t.id}">Cancelar</button>` : ''}</div>` : ''],
  ], r.titulos);

  loadWithholdings();
  const acao = (attr, fn) => document.querySelectorAll(`[${attr}]`).forEach((b) => b.onclick = run(async () => { if (await fn(b.getAttribute(attr))) loadPayables(); }));
  acao('data-cp-ped', async (id) => {
    const p = cpCache.pedidos_sem_titulo.find((x) => x.id === id);
    const f = await ask(`Título do ${p.codigo}`, `<p class="muted">${esc(p.fornecedor)} · ${brl(p.valor_recebido)} recebido (quantidade recebida × preço aprovado)</p>`, [
      { name: 'parcelas', label: 'Parcelas (mensais)', type: 'number', value: '1', required: true },
      { name: 'primeiro_vencimento', label: '1º vencimento', type: 'date', value: addDays(today(), 28), required: true },
      { name: 'documento', label: 'Nota fiscal / boleto (opcional)' }]);
    if (!f) return false;
    const r = await api('POST', `/payables/from-order/${id}`, { parcelas: Number(f.parcelas) || 1, primeiro_vencimento: f.primeiro_vencimento, documento: f.documento || undefined });
    toast(`${r.titulos.length} título(s) lançado(s)`); return true;
  });
  acao('data-cp-pag', async (id) => {
    const t = cpCache.titulos.find((x) => x.id === id);
    const f = await ask('Registrar pagamento', `<p class="muted">${esc(t.descricao)} · ${brl(t.valor)} · vence ${diaBR(t.vencimento)}</p>`, [
      { name: 'data_pagamento', label: 'Data do pagamento', type: 'date', value: today(), required: true },
      { name: 'valor_pago', label: 'Valor pago (R$), com juros ou desconto', type: 'number', step: '0.01', value: String(t.valor), required: true },
      { name: 'forma', label: 'Forma', options: FORMA_PAG },
      { name: 'comprovante', label: 'Comprovante / autenticação (opcional)' }]);
    if (!f) return false;
    await api('POST', `/payables/${id}/pay`, { data_pagamento: f.data_pagamento, valor_pago: reaisCampo(f.valor_pago), forma: f.forma, comprovante: f.comprovante || undefined });
    toast('Pagamento registrado'); return true;
  });
  acao('data-cp-can', async (id) => {
    const f = await ask('Cancelar título', '<p class="muted">O título sai do contas a pagar. Fica registrado na auditoria.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f?.motivo) return false;
    await api('POST', `/payables/${id}/cancel`, f); toast('Título cancelado'); return true;
  });
});
['#cpSituacao', '#cpDe', '#cpAte'].forEach((s) => $(s).onchange = loadPayables); $('#cpRefresh').onclick = loadPayables;

$('#cpNova').onclick = run(async () => {
  const f = await ask('Nova conta a pagar', '<p class="muted">Despesa avulsa (luz, serviço, imposto…). Parcelado: informe o valor total, as parcelas vencem todo mês.</p>', [
    { name: 'descricao', label: 'Descrição', required: true },
    { name: 'categoria', label: 'Categoria', options: Object.entries(CATEGORIA_CONTA).slice(2).concat(Object.entries(CATEGORIA_CONTA).slice(0, 2)) },
    { name: 'fornecedor_id', label: 'Fornecedor (opcional)', options: [['', '—'], ...(cpCache?.fornecedores ?? []).map((x) => [x.id, x.nome])] },
    { name: 'documento', label: 'Documento: NF, boleto, contrato (opcional)' },
    { name: 'valor', label: 'Valor total (R$)', type: 'number', step: '0.01', required: true },
    { name: 'vencimento', label: 'Vencimento (1ª parcela)', type: 'date', required: true },
    { name: 'parcelas', label: 'Parcelas', type: 'number', value: '1' },
    { name: 'emissao', label: 'Emissão da nota (opcional)', type: 'date' },
    { name: 'irrf', label: 'Retenção IRRF % (serviço PJ, ex.: 1,5)', type: 'number', step: '0.01' },
    { name: 'csrf', label: 'Retenção PIS/COFINS/CSLL % (ex.: 4,65)', type: 'number', step: '0.01' },
    { name: 'inss', label: 'Retenção INSS % (cessão de mão de obra, ex.: 11)', type: 'number', step: '0.01' },
    { name: 'iss', label: 'Retenção ISS % (conforme o município)', type: 'number', step: '0.01' }]);
  if (!f) return;
  const retencoes = Object.fromEntries(['irrf', 'csrf', 'inss', 'iss'].filter((k) => Number(f[k]) > 0).map((k) => [k, Number(f[k])]));
  const r = await api('POST', '/payables', { descricao: f.descricao, categoria: f.categoria, fornecedor_id: f.fornecedor_id || undefined, documento: f.documento || undefined,
    valor: reaisCampo(f.valor), vencimento: f.vencimento, parcelas: Number(f.parcelas) || 1, emissao: f.emissao || undefined,
    retencoes: Object.keys(retencoes).length ? retencoes : undefined });
  const t = r.titulos[0], disp = r.retencoes_dispensadas ?? [];
  toast(t.bruto ? `Título lançado pelo líquido ${brl(t.valor)} (bruto ${brl(t.bruto)}; retido ${brl(t.bruto - t.valor)})` : `${r.titulos.length} título(s) lançado(s)`);
  if (disp.length) toast(`Retenção dispensada (até R$ 10): ${disp.map((d) => `${RET_NOME[d.tributo]} ${brl(d.valor)}`).join(', ')}`);
  loadPayables();
});

// ------------------------------------------------------------------ retenções na fonte e guias (ADR-081)
const RET_NOME = { irrf: 'IRRF', csrf: 'PIS/COFINS/CSLL', inss: 'INSS', iss: 'ISS' };
let retCache = null;
const loadWithholdings = run(async () => {
  if (!$('#cpRetComp').value) { const d = new Date(`${today().slice(0, 7)}-15T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() - 1); $('#cpRetComp').value = d.toISOString().slice(0, 7); }
  const r = retCache = await api('GET', `/payables/withholdings?competencia=${$('#cpRetComp').value}`);
  $('#cpRetResumo').innerHTML = `<div><b>${brl(r.total_retido)}</b>retido na competência</div><div class="${r.total_pendente ? 'err' : ''}"><b>${brl(r.total_pendente)}</b>sem guia</div>
    <div><b>${brl(r.aguardando_pagamento.valor)}</b>IRRF/CSRF de notas a pagar (${r.aguardando_pagamento.notas})</div>`;
  $('#cpRetList').innerHTML = table([
    ['Tributo', (t) => `<b>${esc(t.nome)}</b><div class="sub">${esc(t.guia)}${t.codigo ? ` ${t.codigo}` : ''} · pelo mês ${t.fato === 'pagamento' ? 'do pagamento' : 'da emissão'}</div>`],
    ['Notas', (t) => t.notas], ['Retido', (t) => brl(t.retido)], ['Sem guia', (t) => (t.pendente ? `<b>${brl(t.pendente)}</b> (${t.notas_pendentes})` : '—')],
    ['Guias', (t) => t.guias.map((g) => `${esc(g.documento)} · ${brl(g.valor)} · vence ${diaBR(g.vencimento)} ${badge(g.situacao)}`).join('<br>') || '—'],
  ], r.tributos);
  $('#cpRetGerar').disabled = !r.total_pendente;
});
$('#cpRetComp').onchange = () => loadWithholdings();
$('#cpRetCsv').onclick = run(async () => baixarCsv(`/payables/withholdings.csv?competencia=${$('#cpRetComp').value}`));
$('#cpRetGerar').onclick = run(async () => {
  const comp = $('#cpRetComp').value, pend = retCache.tributos.filter((t) => t.pendente > 0);
  const f = await ask(`Guias de retenção ${mmaaBR(comp)}`, '<p class="muted">Um título de impostos por tributo, com as notas ainda sem guia. Vencimento sugerido: dia 20 (federais) e dia 10 (ISS) do mês seguinte, antecipado no fim de semana; confira feriados e o calendário do município.</p>',
    pend.map((t) => ({ name: t.tributo, label: `${t.nome}: ${brl(t.pendente)} · vencimento`, type: 'date', value: t.vencimento_padrao, required: true })));
  if (!f) return;
  const r = await api('POST', '/payables/withholdings/guides', { competencia: comp, tributos: pend.map((t) => t.tributo), vencimentos: f });
  toast(`${r.guias.length} guia(s) lançada(s) em contas a pagar · ${brl(r.total)}`); loadPayables();
});

// ------------------------------------------------------------------ retorno de convênio
let rcCache = null;
const loadReturns = run(async () => {
  const conv = $('#rcConvenio').value;
  const qs = new URLSearchParams({ situacao: $('#rcSituacao').value });
  if (conv) qs.set('convenio_id', conv);
  const [r, d] = await Promise.all([api('GET', `/receivables?${qs}`), api('GET', `/insurer-payments${conv ? `?convenio_id=${conv}` : ''}`)]);
  rcCache = r;
  if ($('#rcConvenio').options.length === 1) $('#rcConvenio').insertAdjacentHTML('beforeend', r.convenios.map((c) => `<option value="${c.id}">${esc(c.nome)}</option>`).join(''));
  const s = r.resumo, idade = s.por_idade;
  $('#rcResumo').innerHTML = `<div><b>${brl(s.a_receber)}</b>a receber (${s.atendimentos_em_aberto})</div><div><b>${brl(s.em_disputa)}</b>em disputa (glosas)</div>
    <div><b>${brl(s.recebido_no_mes)}</b>recebido no mês</div><div><b>${brl(idade.ate_30)}</b>até 30 dias</div><div><b>${brl(idade.de_31_a_60)}</b>31 a 60 dias</div>
    <div class="${idade.de_61_a_90 ? 'err' : ''}"><b>${brl(idade.de_61_a_90)}</b>61 a 90 dias</div><div class="${idade.acima_90 ? 'err' : ''}"><b>${brl(idade.acima_90)}</b>mais de 90 dias</div>`;
  $('#rcConv').innerHTML = table([['Convênio', (c) => esc(c.nome)], ['Faturado', (c) => brl(c.faturado)], ['Pago', (c) => brl(c.pago)],
    ['Glosa retida', (c) => brl(c.glosa_retida)], ['Em disputa', (c) => brl(c.em_disputa)], ['A receber', (c) => `<b>${brl(c.saldo)}</b> <span class="muted">(${c.atendimentos_em_aberto})</span>`]], r.por_convenio);
  $('#rcList').innerHTML = table([
    ['Atendimento', (a) => `${esc(a.paciente)}<div class="sub">${esc(a.protocolo)}${a.guia ? ` · guia ${esc(a.guia)}` : ''} · ${diaBR(a.data_atendimento)}</div><div class="sub">${esc(a.procedimento)}</div>`],
    ['Convênio', (a) => `${esc(a.convenio.nome)}<div class="sub">faturado ${diaBR(a.faturado_em)} · ${a.dias} dia(s)</div>`],
    ['Faturado', (a) => brl(a.faturado)], ['Pago', (a) => brl(a.pago)],
    ['Glosa', (a) => `${a.glosa_retida ? brl(a.glosa_retida) : '—'}${a.em_disputa ? `<div class="sub">${brl(a.em_disputa)} em disputa</div>` : ''}`],
    ['Saldo', (a) => a.saldo > 0 ? `<b${a.dias > 60 ? ' style="color:var(--err)"' : ''}>${brl(a.saldo)}</b>` : badge('quitado')],
  ], r.atendimentos);
  $('#rcDem').innerHTML = table([
    ['Demonstrativo', (x) => `<b>${esc(x.numero)}</b><div class="sub">${esc(x.convenio.nome)}</div>`],
    ['Datas', (x) => `${diaBR(x.data_demonstrativo)}<div class="sub">crédito ${diaBR(x.data_credito)}</div>`],
    ['Pago', (x) => `${brl(x.total_pago)}<div class="sub">${x.atendimentos} atendimento(s)</div>`], ['Glosado', (x) => x.total_glosado ? brl(x.total_glosado) : '—'],
    ['Situação', (x) => `${badge(x.situacao)}${x.estorno ? `<div class="sub">${esc(x.estorno.motivo)}</div>` : ''}`],
    ['', (x) => `<div class="actions"><button class="sm" data-rc-ver="${x.id}">Detalhes</button>${x.situacao === 'registrado' && state.me?.papel === 'admin'
      ? `<button class="sm" data-rc-est="${x.id}">Estornar</button>` : ''}</div>`],
  ], d.retornos);
  document.querySelectorAll('[data-rc-ver]').forEach((b) => b.onclick = run(async () => {
    const x = await api('GET', `/insurer-payments/${b.dataset.rcVer}`);
    $('#modalBody').innerHTML = `<h2>Demonstrativo ${esc(x.numero)} · ${esc(x.convenio.nome)}</h2>
      <p class="muted">${diaBR(x.data_demonstrativo)} · crédito ${diaBR(x.data_credito)} · ${brl(x.total_pago)} pago · registrado por ${esc(x.registrado_por)}</p>
      ${x.observacao ? `<p>${esc(x.observacao)}</p>` : ''}
      ${table([['Atendimento', (i) => `${esc(i.paciente)}<div class="sub">${esc(i.protocolo)} · ${esc(i.procedimento)}</div>`], ['Faturado', (i) => brl(i.faturado)],
               ['Pago', (i) => brl(i.pago)], ['Glosa', (i) => i.glosa ? `${brl(i.glosa.valor)} ${badge(i.glosa.situacao)}` : '—']], x.itens)}`;
    $('#modalOk').hidden = true; $('#modal').onclose = null; $('#modal').showModal();
  }));
  document.querySelectorAll('[data-rc-est]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Estornar demonstrativo', '<p class="muted">Os valores voltam a ficar a receber. Glosas geradas por ele continuam na aba Glosas.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f?.motivo) return;
    const r2 = await api('POST', `/insurer-payments/${b.dataset.rcEst}/reverse`, f);
    toast(r2.avisos?.[0] ?? 'Demonstrativo estornado'); loadReturns();
  }));
});
['#rcConvenio', '#rcSituacao'].forEach((s) => $(s).onchange = loadReturns); $('#rcRefresh').onclick = loadReturns;
// demonstrativo de análise de conta TISS (ADR-065): prévia por guia, depois confirma
$('#rcTiss').onclick = () => $('#rcTissFile').click();
$('#rcTissFile').onchange = run(async (ev) => {
  const f = ev.target.files[0]; ev.target.value = '';
  if (!f) return;
  const bruto = new Uint8Array(await f.arrayBuffer());
  const xml = new TextDecoder(/encoding=["']utf-8/i.test(new TextDecoder('latin1').decode(bruto.slice(0, 200))) ? 'utf-8' : 'latin1').decode(bruto);
  const pv = await api('POST', '/tiss/demonstrativos', { xml });
  const html = pv.demonstrativos.map((d) => `<p><b>${esc(d.convenio.nome)} · demonstrativo ${esc(d.numero)}</b> de ${esc(d.data_emissao)}${d.ja_registrado ? ' <span class="badge b-cancelado">já registrado</span>' : ''}<br>
    <span class="muted small">Liberado ${brl(d.valor_liberado)} · glosado ${brl(d.valor_glosado)} no demonstrativo; entram ${d.a_registrar.guias} guia(s): ${brl(d.a_registrar.pago)} pago e ${brl(d.a_registrar.glosado)} em glosa</span></p>
    ${table([
      ['Guia', (g) => `${esc(g.guia)}<div class="sub">${esc(g.situacao)}</div>`],
      ['Conta', (g) => (g.conta ? `${esc(g.conta.protocolo)}<div class="sub">${esc(g.conta.paciente)}</div>` : '<span class="muted">—</span>')],
      ['Liberado', (g) => brl(g.liberado)],
      ['Glosa', (g) => `${g.glosado ? brl(g.glosado) : '—'}${g.glosas.length ? `<div class="sub">${g.glosas.map((x) => esc(x.codigo)).join(', ')}</div>` : ''}`],
      ['', (g) => (g.acao === 'registrar' ? '✔' : `<span class="sub">${esc(g.motivo)}</span>`)],
    ], d.guias)}`).join('') + (pv.avisos.length ? `<p class="muted">⚠ ${pv.avisos.map(esc).join('<br>⚠ ')}</p>` : '');
  const novas = pv.demonstrativos.filter((d) => !d.ja_registrado && d.a_registrar.guias);
  const r = await ask('Demonstrativo TISS', html, novas.length && novas.some((d) => d.a_registrar.glosado)
    ? [{ name: 'categoria', label: 'Categoria das glosas', options: [['administrativa', 'Administrativa'], ['tecnica', 'Técnica'], ['linear', 'Linear']] }] : []);
  if (!r || !novas.length) return;
  const x = await api('POST', '/tiss/demonstrativos', { xml, previa: false, categoria: r.categoria || undefined });
  const feitos = x.demonstrativos.filter((d) => d.retorno);
  toast(`${feitos.length} demonstrativo(s) registrado(s): ${brl(feitos.reduce((s, d) => s + d.retorno.total_pago, 0))} pago, ${brl(feitos.reduce((s, d) => s + d.retorno.total_glosado, 0))} em glosa${x.avisos.length ? ` · ${x.avisos.join(' · ')}` : ''}`, x.avisos.length > 0);
  loadReturns();
});

$('#rcNovo').onclick = run(async () => {
  const convs = rcCache?.convenios ?? (await api('GET', '/receivables')).convenios;
  const f1 = await ask('Registrar demonstrativo', '<p class="muted">Do demonstrativo de pagamento da operadora.</p>', [
    { name: 'convenio_id', label: 'Convênio', options: convs.map((c) => [c.id, c.nome]) },
    { name: 'numero', label: 'Nº do demonstrativo / lote', required: true },
    { name: 'data_demonstrativo', label: 'Data do demonstrativo', type: 'date', value: today(), required: true },
    { name: 'data_credito', label: 'Data do crédito na conta', type: 'date', value: today() }]);
  if (!f1) return;
  const abertos = (await api('GET', `/receivables?convenio_id=${f1.convenio_id}`)).atendimentos;
  if (!abertos.length) return toast('Esse convênio não tem atendimento faturado a receber', true);
  const f2 = await ask(`Demonstrativo ${f1.numero}: valores pagos`,
    '<p class="muted">Deixe em branco o que não veio neste demonstrativo. O valor já vem com o saldo a receber.</p>', [
      ...abertos.map((a) => ({ name: `p_${a.id}`, label: `${a.protocolo} · ${a.paciente} · ${a.procedimento} (saldo ${brl(a.saldo)})`, type: 'number', step: '0.01', value: String(a.saldo) })),
      { name: 'glosar', label: 'O que veio a menos', options: [['sim', 'Registrar a diferença como glosa'], ['nao', 'Deixar a receber (pode vir em outro demonstrativo)']] },
      { name: 'categoria', label: 'Categoria da glosa', options: Object.entries(CATEGORIA_GLOSA) },
      { name: 'motivo', label: 'Motivo da glosa (do demonstrativo)' }]);
  if (!f2) return;
  const itens = abertos.filter((a) => f2[`p_${a.id}`] !== '').map((a) => {
    const pago = reaisCampo(f2[`p_${a.id}`]);
    const it = { atendimento: a.protocolo, valor_pago: pago };
    if (f2.glosar === 'sim' && pago < a.saldo) it.glosa = { categoria: f2.categoria, motivo: f2.motivo || 'Diferença do demonstrativo de pagamento' };
    return it;
  });
  if (!itens.length) return toast('Nenhum valor informado', true);
  const x = await api('POST', '/insurer-payments', { convenio_id: f1.convenio_id, numero: f1.numero, data_demonstrativo: f1.data_demonstrativo,
    data_credito: f1.data_credito || undefined, itens });
  toast(`Demonstrativo registrado: ${brl(x.total_pago)} pago${x.total_glosado ? `, ${brl(x.total_glosado)} em glosa` : ''}`); loadReturns();
});

// ------------------------------------------------------------------ cadastro de convênios
const TIPO_CONV = { particular: 'Particular', convenio: 'Convênio', sus: 'SUS' };
let cvAtual = null;   // { convenio, cobertura }
const loadInsurers = run(async () => {
  const { convenios } = await api('GET', '/insurers');
  $('#cvList').innerHTML = table([
    ['Convênio', (c) => `<b>${esc(c.nome)}</b><div class="sub">${TIPO_CONV[c.tipo]}${c.ans ? ` · ANS ${esc(c.ans)}` : ''}${c.codigo_prestador ? ` · prestador ${esc(c.codigo_prestador)}` : ''}${c.cnpj ? ` · CNPJ ${esc(c.cnpj)}` : ''}</div>`],
    ['Planos', (c) => c.planos.length ? c.planos.map((p) => esc(p.nome)).join(', ') : '<span class="muted">—</span>'],
    ['Cobertos', (c) => c.tipo === 'particular' ? '<span class="muted">preço particular</span>' : `${c.procedimentos_cobertos} procedimento(s)`],
    ['Pacientes', (c) => c.pacientes],
    ['Situação', (c) => badge(c.ativo ? 'ativo' : 'inativo')],
    ['', (c) => c.tipo === 'particular' ? '' : `<div class="actions"><button class="sm" data-cv-cob="${c.id}">Cobertura</button>
      <button class="sm" data-cv-ed="${c.id}">Editar</button><button class="sm" data-cv-pl="${c.id}">Novo plano</button>
      <button class="sm" data-cv-at="${c.id}" data-ativo="${c.ativo}">${c.ativo ? 'Desativar' : 'Reativar'}</button></div>`],
  ], convenios);
  const acao = (attr, fn) => document.querySelectorAll(`#cvList [${attr}]`).forEach((b) => b.onclick = run(async () => { if (await fn(b.getAttribute(attr), b)) loadInsurers(); }));
  const achar = (id) => convenios.find((c) => c.id === id);
  acao('data-cv-cob', async (id) => { await abrirCobertura(achar(id), null); return false; });
  acao('data-cv-ed', async (id) => {
    const c = achar(id);
    const f = await ask(`Editar ${c.nome}`, '', [{ name: 'nome', label: 'Nome', value: c.nome, required: true }, { name: 'ans', label: 'Registro ANS (6 dígitos, opcional)', value: c.ans ?? '' },
      { name: 'codigo_prestador', label: 'Código do hospital na operadora (TISS; vazio = CNPJ)', value: c.codigo_prestador ?? '' },
      { name: 'cnpj', label: 'CNPJ da operadora (tomador da NFS-e)', value: c.cnpj ?? '' }]);
    if (!f) return false;
    await api('PATCH', `/insurers/${id}`, { nome: f.nome, ans: f.ans || null, codigo_prestador: f.codigo_prestador || null, cnpj: f.cnpj || null }); toast('Convênio atualizado'); return true;
  });
  acao('data-cv-pl', async (id) => {
    const f = await ask(`Novo plano · ${achar(id).nome}`, '<p class="muted">O plano segue a regra geral do convênio até ganhar regra própria.</p>', [{ name: 'nome', label: 'Nome do plano', required: true }]);
    if (!f) return false;
    await api('POST', `/insurers/${id}/plans`, f); toast('Plano cadastrado'); return true;
  });
  acao('data-cv-at', async (id, b) => {
    const ativo = b.dataset.ativo === 'true';
    if (ativo && !(await ask(`Desativar ${achar(id).nome}?`, '<p class="muted">Novos agendamentos com esse convênio passam a ser recusados. O histórico continua.</p>', []))) return false;
    const r = await api('PATCH', `/insurers/${id}`, { ativo: !ativo });
    toast(r.avisos?.[0] ?? (ativo ? 'Convênio desativado' : 'Convênio reativado')); return true;
  });
  if (cvAtual) { const c = achar(cvAtual.convenio.id); if (c) cvAtual.convenio = c; }
});

$('#cvTiss').onclick = run(async () => {
  const c = await api('GET', '/tiss/config');
  const r = await ask('Dados TISS do hospital', `<p class="muted">Usados em todas as guias (TISS ${esc(c.versao)}). A UF vale para conselhos sem UF no cadastro, como CRN-3.</p>`, [
    { name: 'cnes', label: 'CNES (7 dígitos)', value: c.cnes ?? '' }, { name: 'uf', label: 'UF', value: c.uf ?? '' }]);
  if (!r) return;
  await api('PUT', '/tiss/config', { cnes: r.cnes || null, uf: r.uf || null }); toast('Dados TISS salvos');
});

async function abrirCobertura(conv, planoId) {
  const cob = await api('GET', `/insurers/${conv.id}/coverage${planoId ? `?plano_id=${planoId}` : ''}`);
  cvAtual = { convenio: conv, cobertura: cob };
  $('#cvCob').hidden = false;
  $('#cvCobTitulo').textContent = `Cobertura · ${conv.nome}`;
  $('#cvPlano').innerHTML = `<option value="">Regra geral (todos os planos)</option>` + conv.planos.map((p) => `<option value="${p.id}" ${p.id === planoId ? 'selected' : ''}>Plano ${esc(p.nome)}</option>`).join('');
  $('#cvDica').textContent = planoId ? 'Marque "Regra própria" para o plano ter valores diferentes da regra geral.' : 'Sem cobertura marcada = não coberto.';
  const v = (x) => (x === null || x === undefined ? '' : String(x));
  const linha = (p) => {
    const r = planoId ? p.do_plano ?? p.geral : p.geral;
    const propria = !!p.do_plano;
    const off = planoId && !propria ? 'disabled' : '';
    return `<tr data-proc="${p.id}" data-orig="${esc(JSON.stringify({ r: planoId ? p.do_plano : p.geral }))}">
      <td>${esc(p.nome)}<div class="sub">${esc(p.codigo)} · particular ${brl(p.preco_particular)}</div></td>
      ${planoId ? `<td><input type="checkbox" data-f="propria" ${propria ? 'checked' : ''}> <span class="sub">${propria ? 'própria' : p.geral ? 'segue a geral' : 'sem regra'}</span></td>` : ''}
      <td><input type="checkbox" data-f="coberto" ${r?.coberto ? 'checked' : ''} ${off}></td>
      <td><input type="checkbox" data-f="exige_autorizacao" ${r?.exige_autorizacao ? 'checked' : ''} ${off}></td>
      <td><input type="number" min="0" max="60" step="1" style="width:4.5rem" data-f="prazo_autorizacao_dias" value="${v(r?.prazo_autorizacao_dias || '')}" ${off}></td>
      <td><input type="number" min="0" step="0.01" style="width:7rem" data-f="valor" placeholder="particular" value="${v(r?.valor)}" ${off}
        ${p.efetiva?.aditivo_vigente || p.efetiva?.proximo_reajuste ? 'readonly title="Preço base antes dos aditivos: para mudar o preço, registre um aditivo com a data de início"' : ''}></td>
      <td><input type="number" min="0" step="0.01" style="width:6rem" data-f="coparticipacao" value="${v(r?.coparticipacao || '')}" ${off}></td>
      <td>${p.efetiva ? (p.efetiva.coberto ? `<b>${brl(p.efetiva.valor_previsto)}</b>${p.efetiva.exige_autorizacao ? '<div class="sub">com autorização</div>' : ''}${p.efetiva.aditivo_vigente ? `<div class="sub">aditivo ${esc(p.efetiva.aditivo_vigente.numero)} desde ${diaBR(p.efetiva.aditivo_vigente.vigencia)}</div>` : ''}${p.efetiva.proximo_reajuste ? `<div class="sub ps-alerta">${brl(p.efetiva.proximo_reajuste.valor)} a partir de ${diaBR(p.efetiva.proximo_reajuste.vigencia)} (${esc(p.efetiva.proximo_reajuste.numero)})</div>` : ''}` : badge('nao_coberto')) : '<span class="muted">não coberto</span>'}</td>
    </tr>`;
  };
  $('#cvTabela').innerHTML = `<table><thead><tr><th>Procedimento</th>${planoId ? '<th>Regra própria</th>' : ''}<th>Coberto</th><th>Autorização</th>
    <th>Prazo (dias)</th><th>Valor (R$)</th><th>Coparticipação</th><th>Vale hoje</th></tr></thead><tbody>${cob.procedimentos.map(linha).join('')}</tbody></table>`;
  $('#cvTabela').querySelectorAll('[data-f="propria"]').forEach((cb) => cb.onchange = () => {
    cb.closest('tr').querySelectorAll('[data-f]:not([data-f="propria"])').forEach((el) => { el.disabled = !cb.checked; });
  });
  await cvAditivos();
  $('#cvCob').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
// ------------------------------------------------------------------ aditivos de reajuste com vigência (ADR-076)
async function cvAditivos() {
  if (!cvAtual) return;
  const r = await api('GET', `/insurers/${cvAtual.convenio.id}/amendments`);
  $('#cvAditivos').innerHTML = r.aditivos.length ? table([
    ['Aditivo', (a) => `<b>${esc(a.numero)}</b>${a.motivo ? `<div class="sub">${esc(a.motivo)}</div>` : ''}`],
    ['Vigência', (a) => diaBR(a.vigencia)], ['Reajuste', (a) => (a.reajuste_pct === null ? 'por item' : `${a.reajuste_pct.toLocaleString('pt-BR')}% geral`)],
    ['Preços', (a) => (a.situacao === 'cancelado' ? '—' : a.itens)], ['Situação', (a) => `${esc(a.situacao)}${a.motivo_cancelamento ? `<div class="sub">${esc(a.motivo_cancelamento)}</div>` : ''}`],
    ['Registrado', (a) => `<span class="sub">${esc(a.registrado_por)}</span>`],
    ['', (a) => (a.situacao === 'agendado' ? `<button class="sm" data-ad-cancel="${a.id}" data-num="${esc(a.numero)}">Cancelar</button>` : '')],
  ], r.aditivos) : '<p class="muted small">Nenhum aditivo registrado.</p>';
  $('#cvAditivos').querySelectorAll('[data-ad-cancel]').forEach((b) => b.onclick = run(async () => {
    const f = await ask(`Cancelar o aditivo ${b.dataset.num}`, '<p class="muted small">Os preços dele saem da tabela e as contas ainda abertas voltam ao preço anterior.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    const out = await api('POST', `/insurers/${cvAtual.convenio.id}/amendments/${b.dataset.adCancel}/cancel`, f);
    toast(`Aditivo cancelado · ${out.contas.atualizadas} conta(s) voltaram ao preço anterior`);
    await abrirCobertura(cvAtual.convenio, $('#cvPlano').value || null);
  }));
}
/** Itens "código; 350,00" (preço novo) ou "código; 8%" (reajuste próprio), um por linha. */
function adItens(texto, procs) {
  return String(texto || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [cod, val] = l.split(';').map((x) => x.trim());
    const p = procs.find((x) => x.codigo === cod);
    if (!p) throw new Error(`Procedimento ${cod} não está na tabela do convênio`);
    if (!val) throw new Error(`Informe o preço ou o % de ${cod}`);
    return val.endsWith('%') ? { procedimento_id: p.id, reajuste_pct: reaisCampo(val.slice(0, -1)) } : { procedimento_id: p.id, preco: reaisCampo(val) };
  });
}
async function registrarAditivoUI(conv, procs, preset = {}) {
  const f = await ask(`Registrar aditivo · ${conv.nome}`, `<p class="muted small">Reajuste geral vale para todos os procedimentos cobertos; os itens valem no lugar dele. ${preset.nota ? esc(preset.nota) : ''}</p>`, [
    { name: 'numero', label: 'Número do aditivo', required: true, value: preset.numero ?? '' },
    { name: 'vigencia', label: 'Vigência (início)', type: 'date', required: true, value: preset.vigencia ?? today() },
    { name: 'reajuste_pct', label: 'Reajuste geral (%) — opcional', value: preset.reajuste ?? '' },
    { name: 'itens', label: 'Itens: "código; preço novo" ou "código; %", um por linha — opcional', type: 'textarea', rows: 4, value: preset.itens ?? '' },
    { name: 'motivo', label: 'Motivo / observação', value: preset.motivo ?? '' }]);
  if (!f) return null;
  const corpo = { numero: f.numero, vigencia: f.vigencia, itens: adItens(f.itens, procs), ...(f.motivo ? { motivo: f.motivo } : {}),
                  ...(String(f.reajuste_pct).trim() !== '' ? { reajuste_pct: reaisCampo(f.reajuste_pct) } : {}) };
  const out = await api('POST', `/insurers/${conv.id}/amendments`, corpo);
  const c = out.contas;
  toast(`Aditivo ${out.aditivo.numero} registrado: ${out.aditivo.precos.length} preço(s), ${c.atualizadas} conta(s) atualizada(s)`);
  return out;
}
function adResultado(out) {
  const c = out.contas;
  $('#cvAdRes').innerHTML = `<div class="${c.faturadas_preco_antigo.length || c.valor_diferente.length ? 'warn' : ''} small"><b>Aditivo ${esc(out.aditivo.numero)} (${out.aditivo.situacao}, vigência ${diaBR(out.aditivo.vigencia)}):</b>
      ${out.aditivo.precos.length} preço(s) · ${c.atualizadas} conta(s) aberta(s) atualizada(s) (${brl(c.valor_atualizado)})
      ${c.valor_diferente.length ? ` · ${c.valor_diferente.length} com valor fora da tabela, não alteradas` : ''}
      ${c.faturadas_preco_antigo.length ? ` · <b>${c.faturadas_preco_antigo.length} faturada(s) ou em lote com o preço antigo: complemento de ${brl(c.complemento)}</b>` : ''}</div>`
    + (c.faturadas_preco_antigo.length ? table([['Conta', (x) => `${esc(x.protocolo)}<div class="sub">${diaBR(x.data)} · ${x.em_lote ? 'em lote' : esc(x.situacao)}</div>`],
        ['Cobrado', (x) => brl(x.valor_conta)], ['Preço vigente', (x) => brl(x.preco_novo)], ['Diferença', (x) => `<b>${brl(x.diferenca)}</b>`]], c.faturadas_preco_antigo)
        + (c.faturadas_preco_antigo.some((x) => x.diferenca > 0) ? `<div class="toolbar"><button class="sm" id="cvComplementar">Gerar cobrança complementar (${c.faturadas_preco_antigo.filter((x) => x.diferenca > 0).length} conta(s))</button>
          <span class="muted small">A diferença entra no saldo a receber e sai numa guia própria, no lote complementar (Faturamento › TISS).</span></div>` : '') : '')
    + table([['Procedimento', (p) => `${esc(p.procedimento)}<div class="sub">${esc(p.codigo)}${p.plano ? ` · plano ${esc(p.plano)}` : ''}</div>`],
        ['Antes', (p) => brl(p.preco_antes)], ['Novo', (p) => `<b>${brl(p.preco_novo)}</b>`], ['Reajuste', (p) => (p.reajuste_pct === null ? '—' : `${p.reajuste_pct.toLocaleString('pt-BR')}%`)]], out.aditivo.precos);
  const bt = $('#cvComplementar');
  if (bt) bt.onclick = run(async () => {
    const contas = c.faturadas_preco_antigo.filter((x) => x.diferenca > 0).map((x) => x.conta_id);
    const r = await api('POST', '/faturamento/complementos', { contas, aditivo_id: out.aditivo.id });
    bt.disabled = true;
    bt.insertAdjacentHTML('afterend', `<div class="small">${r.registrados.length} complemento(s) de ${brl(r.total)} registrado(s)${r.atualizadas.length ? ` · ${r.atualizadas.length} conta(s) ainda fora de lote atualizada(s) direto` : ''}${
      r.ignoradas.length ? ` · ${r.ignoradas.length} ignorada(s): ${r.ignoradas.map((x) => `${esc(x.protocolo)} (${esc(x.motivo)})`).join('; ')}` : ''}</div>`);
    toast([r.registrados.length ? `${r.registrados.length} complemento(s) registrado(s): ${brl(r.total)}` : '', r.atualizadas.length ? `${r.atualizadas.length} conta(s) atualizada(s)` : '',
           !r.registrados.length && !r.atualizadas.length ? 'Nenhuma conta com complemento a registrar' : ''].filter(Boolean).join(' · '), !r.registrados.length && !r.atualizadas.length);
  });
}
$('#cvAditivo').onclick = run(async () => {
  if (!cvAtual) return;
  const out = await registrarAditivoUI(cvAtual.convenio, cvAtual.cobertura.procedimentos.map((p) => ({ id: p.id, codigo: p.codigo })));
  if (!out) return;
  await abrirCobertura(cvAtual.convenio, $('#cvPlano').value || null); adResultado(out);
});
$('#cvPlano').onchange = run(async () => { if (cvAtual) await abrirCobertura(cvAtual.convenio, $('#cvPlano').value || null); });
$('#cvSalvar').onclick = run(async () => {
  if (!cvAtual) return;
  const planoId = $('#cvPlano').value || null;
  const regras = [];
  for (const tr of $('#cvTabela').querySelectorAll('tbody tr')) {
    const orig = JSON.parse(tr.dataset.orig).r;
    const val = (f) => tr.querySelector(`[data-f="${f}"]`);
    if (planoId && !val('propria').checked) { if (orig) regras.push({ procedimento_id: tr.dataset.proc, seguir_geral: true }); continue; }
    const r = { procedimento_id: tr.dataset.proc, coberto: val('coberto').checked, exige_autorizacao: val('exige_autorizacao').checked,
      prazo_autorizacao_dias: Number(val('prazo_autorizacao_dias').value || 0), coparticipacao: reaisCampo(val('coparticipacao').value || 0),
      valor: val('valor').value === '' ? null : reaisCampo(val('valor').value) };
    const antes = orig ? { coberto: orig.coberto, exige_autorizacao: orig.exige_autorizacao, prazo_autorizacao_dias: orig.prazo_autorizacao_dias,
                           coparticipacao: orig.coparticipacao, valor: orig.valor } : null;
    const mudou = antes ? ['coberto', 'exige_autorizacao', 'prazo_autorizacao_dias', 'coparticipacao', 'valor'].some((k) => r[k] !== antes[k])
                        : (r.coberto || (planoId && val('propria').checked));
    if (mudou) regras.push(r);
  }
  if (!regras.length) return toast('Nada mudou');
  const out = await api('PUT', `/insurers/${cvAtual.convenio.id}/coverage`, { plano_id: planoId, regras });
  toast(`Cobertura salva: ${out.gravadas} regra(s)${out.removidas ? `, ${out.removidas} voltou(aram) à regra geral` : ''}`);
  await loadInsurers(); await abrirCobertura(cvAtual.convenio, planoId);
});
$('#cvRefresh').onclick = loadInsurers;
$('#cvNovo').onclick = run(async () => {
  const f = await ask('Novo convênio', '<p class="muted">Depois do cadastro, abra a Cobertura para dizer o que ele cobre e por quanto.</p>', [
    { name: 'nome', label: 'Nome', required: true },
    { name: 'tipo', label: 'Tipo', options: [['convenio', 'Convênio / operadora'], ['sus', 'SUS']] },
    { name: 'ans', label: 'Registro ANS (6 dígitos, opcional)' },
    { name: 'planos', label: 'Planos, separados por vírgula (opcional)' }]);
  if (!f) return;
  const c = await api('POST', '/insurers', { nome: f.nome, tipo: f.tipo, ans: f.ans || undefined,
    planos: f.planos ? f.planos.split(',').map((x) => x.trim()).filter(Boolean) : [] });
  toast(`${c.nome} cadastrado`); await loadInsurers(); await abrirCobertura(c, null);
});

// ------------------------------------------------------------------ gestão de laudos
const MODALIDADE = { pet_ct: 'PET-CT', tomografia: 'Tomografia', ressonancia: 'Ressonância', ultrassom: 'Ultrassom', mamografia: 'Mamografia',
                     biopsia: 'Biópsia', laboratorio: 'Laboratório', outros: 'Outros' };
const CANAL = [['retirada', 'Retirada na recepção'], ['whatsapp', 'WhatsApp'], ['email', 'E-mail'], ['portal', 'Portal do paciente'], ['correio', 'Correio']];
const diaBR = (d) => d.split('-').reverse().join('/');
const loadReports = run(async () => {
  const sit = $('#ldSituacao').value, aberta = ['abertos', 'atrasados', 'pendentes', 'em_laudo'].includes(sit);
  $('#ldPeriodo').hidden = aberta;
  const qs = new URLSearchParams({ situacao: sit });
  if ($('#ldModalidade').value) qs.set('modalidade', $('#ldModalidade').value);
  if (!aberta) { qs.set('de', $('#ldDe').value); qs.set('ate', $('#ldAte').value); }
  const r = await api('GET', `/reports?${qs}`);
  if ($('#ldModalidade').options.length === 1) {
    $('#ldModalidade').insertAdjacentHTML('beforeend', Object.entries(r.prazos_dias_uteis)
      .map(([k, d]) => `<option value="${esc(k)}">${esc(MODALIDADE[k] ?? k)} (${d} dia${d > 1 ? 's' : ''} úteis)</option>`).join(''));
  }
  $('#ldResumo').innerHTML = r.resumo ? `<div><b>${r.resumo.pendentes}</b>pendente(s)</div><div><b>${r.resumo.em_laudo}</b>em laudo</div>
    <div class="${r.resumo.atrasados ? 'err' : ''}"><b>${r.resumo.atrasados}</b>atrasado(s)</div>` : '';
  const front = isFront();
  $('#ldList').innerHTML = table([
    ['Exame', (l) => `${esc(l.exame.inicio_local)}<div class="sub">${esc(l.exame.procedimento)} · ${esc(l.exame.sala)}</div><div class="sub">${esc(l.protocolo)}</div>`],
    ['Paciente', (l) => `${esc(l.paciente.nome)}<div class="sub">${esc(l.paciente.prontuario ?? '')}${l.solicitante ? ` · solicitante ${esc(l.solicitante)}` : ''}</div>`],
    ['Prazo', (l) => `${diaBR(l.prazo)}${l.atrasado ? ` ${badge('atrasado')}` : ''}${l.dias_para_prazo !== null && !l.atrasado
      ? `<div class="sub">${l.dias_para_prazo === 0 ? 'vence hoje' : `em ${l.dias_para_prazo} dia(s)`}</div>` : ''}`],
    ['Situação', (l) => `${badge(l.situacao)}${l.laudador ? `<div class="sub">${esc(l.laudador.nome)}</div>` : ''}
      ${l.liberado_em ? `<div class="sub">liberado ${esc(l.liberado_em)}</div>` : ''}
      ${l.achado_critico ? `<div>${badge('achado_critico')}<div class="sub">comunicado a ${esc(l.achado_critico.comunicado_a)} · ${esc(l.achado_critico.em)}</div></div>` : ''}
      ${l.entrega ? `<div class="sub">${esc(CANAL.find((c) => c[0] === l.entrega.canal)?.[1] ?? l.entrega.canal)} · ${esc(l.entrega.em)}${l.entrega.retirado_por ? ` · ${esc(l.entrega.retirado_por)}` : ''}</div>` : ''}`],
    ['', (l) => front ? `<div class="actions">${l.situacao === 'pendente' ? `<button class="sm" data-ld-ini="${l.agendamento_id}">Iniciar</button>` : ''}${
      ['pendente', 'em_laudo'].includes(l.situacao) ? `<button class="sm" data-ld-lib="${l.agendamento_id}">Liberar</button>` : ''}${
      l.situacao === 'liberado' ? `<button class="sm" data-ld-ent="${l.agendamento_id}">Entregar</button>` : ''}</div>` : ''],
  ], r.laudos);

  const medicos = () => state.catalog.profissionais.filter((p) => p.categoria === 'medico');
  const acao = (attr, fn) => document.querySelectorAll(`[${attr}]`).forEach((b) => b.onclick = run(async () => { if (await fn(b.getAttribute(attr))) loadReports(); }));
  acao('data-ld-ini', async (id) => {
    const f = await ask('Iniciar laudo', '', [{ name: 'profissional_id', label: 'Médico laudador', options: [['', '—'], ...medicos().map((p) => [p.id, p.nome])] }]);
    if (!f) return false;
    await api('POST', `/reports/${id}/start`, { profissional_id: f.profissional_id || undefined }); toast('Laudo em andamento'); return true;
  });
  acao('data-ld-lib', async (id) => {
    const l = r.laudos.find((x) => x.agendamento_id === id);
    const f = await ask('Liberar laudo', `<p>${esc(l.paciente.nome)} · ${esc(l.exame.procedimento)}</p><p class="muted small">Sem achado crítico, é gerado o aviso de laudo pronto (evento <code>report.ready</code>, com a mensagem para o WhatsApp).</p>`, [
      { name: 'profissional_id', label: 'Médico laudador', options: [[l.laudador?.id ?? '', l.laudador?.nome ?? '—'], ...medicos().filter((p) => p.id !== l.laudador?.id).map((p) => [p.id, p.nome])] },
      { name: 'achado_critico', label: 'Achado crítico?', options: [['nao', 'Não'], ['sim', 'Sim: já comuniquei o médico responsável']] },
      { name: 'comunicado_a', label: 'Comunicado a (nome, função e meio), se crítico' },
      { name: 'observacao', label: 'Observação (opcional)' }]);
    if (!f) return false;
    const critico = f.achado_critico === 'sim';
    if (critico && f.comunicado_a.length < 3) { toast('Achado crítico: informe a quem foi comunicado', true); return false; }
    await api('POST', `/reports/${id}/release`, { profissional_id: f.profissional_id || undefined, achado_critico: critico,
      comunicado_a: critico ? f.comunicado_a : undefined, observacao: f.observacao || undefined });
    toast(critico ? 'Laudo liberado (achado crítico: paciente não avisado automaticamente)' : 'Laudo liberado; aviso de laudo pronto gerado'); return true;
  });
  acao('data-ld-ent', async (id) => {
    const f = await ask('Entregar laudo', '', [{ name: 'canal', label: 'Como foi entregue', options: CANAL },
      { name: 'retirado_por', label: 'Quem retirou (nome e documento), se retirada' }]);
    if (!f) return false;
    await api('POST', `/reports/${id}/deliver`, { canal: f.canal, retirado_por: f.retirado_por || undefined }); toast('Entrega registrada'); return true;
  });
});
['#ldSituacao', '#ldModalidade', '#ldDe', '#ldAte'].forEach((s) => $(s).onchange = loadReports); $('#ldRefresh').onclick = loadReports;

// ------------------------------------------------------------------ manutenção de equipamentos
const TIPO_OS = { corretiva: 'Corretiva', preventiva: 'Preventiva', calibracao: 'Calibração' };
const agoraLocal = (h = 0) => new Date(Date.now() + h * 36e5).toLocaleString('sv-SE', { timeZone: state.tz }).slice(0, 16).replace(' ', 'T');
const avisoParada = (af) => {
  if (!af?.length) return;
  toast(`${af.length} agendamento(s) já marcado(s) na parada: remarque (veja em Detalhes da OS)`, true);
};
let mnCache = null;
const loadMaint = run(async () => {
  mnCache = await api('GET', `/maintenance?situacao=${$('#mnSituacao').value}`);
  const { equipamentos, ordens, planos } = mnCache;
  const front = isFront(), admin = state.me.papel === 'admin';
  $('#mnEquip').innerHTML = equipamentos.map((e) => `<div class="mn-card ${e.situacao}"><b>${esc(e.nome)}</b>
    <div class="sub">${esc(e.sala)}</div>${badge(e.situacao)}
    ${e.parado ? `<div class="sub">${esc(e.parado.os)} · retorno previsto ${esc(e.parado.previsao_retorno)}</div>` : ''}
    ${e.proxima_parada ? `<div class="sub">${esc(e.proxima_parada.os)}: ${esc(e.proxima_parada.inicio)} a ${esc(e.proxima_parada.fim)}</div>` : ''}
    ${e.os_abertas && !e.parado && !e.proxima_parada ? `<div class="sub">${e.os_abertas} OS aberta(s) sem parada</div>` : ''}</div>`).join('');
  $('#mnOrdens').innerHTML = table([
    ['OS', (o) => `<b>${esc(o.codigo)}</b><div class="sub">${esc(o.aberta_em)}</div>`],
    ['Equipamento', (o) => `${esc(o.equipamento.nome)}<div class="sub">${esc(o.equipamento.sala)}</div>`],
    ['Serviço', (o) => `${esc(TIPO_OS[o.tipo])} ${badge(o.prioridade)}<div class="sub">${esc(o.descricao)}</div>${o.plano ? `<div class="sub">Plano: ${esc(o.plano.nome)}</div>` : ''}`],
    ['Parada', (o) => o.parada ? `${esc(o.parada.inicio)}<div class="sub">até ${esc(o.parada.fim)} (${o.parada.horas} h)</div>` : '<span class="muted">sem parada</span>'],
    ['Situação', (o) => `${badge(o.situacao)}${o.tecnico || o.empresa ? `<div class="sub">${esc([o.tecnico, o.empresa].filter(Boolean).join(' · '))}</div>` : ''}
                       ${o.solucao ? `<div class="sub">${esc(o.solucao)}${o.custo !== null ? ` · ${o.custo.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}` : ''}</div>` : ''}
                       ${o.motivo_cancelamento ? `<div class="sub">${esc(o.motivo_cancelamento)}</div>` : ''}`],
    ['', (o) => `<div class="actions"><button class="sm" data-os-ver="${o.id}">Detalhes</button>${front && ['aberta', 'em_andamento'].includes(o.situacao) ? `
      ${o.situacao === 'aberta' ? `<button class="sm" data-os-ini="${o.id}">Iniciar</button>` : ''}
      ${o.parada ? `<button class="sm" data-os-pro="${o.id}">Prorrogar</button>` : ''}
      <button class="sm" data-os-fim="${o.id}">Concluir</button><button class="sm" data-os-can="${o.id}">Cancelar</button>` : ''}</div>`],
  ], ordens);
  $('#mnPlanos').innerHTML = table([
    ['Equipamento', (p) => esc(p.equipamento.nome)],
    ['Plano', (p) => `${esc(p.nome)}<div class="sub">${esc(TIPO_OS[p.tipo])} · a cada ${p.intervalo_dias} dia(s)</div>`],
    ['Última', (p) => p.ultima_execucao ? p.ultima_execucao.split('-').reverse().join('/') : '—'],
    ['Próxima', (p) => p.proxima ? `${p.proxima.split('-').reverse().join('/')}<div class="sub">${p.dias_para_vencer < 0 ? `${-p.dias_para_vencer} dia(s) de atraso` : `em ${p.dias_para_vencer} dia(s)`}</div>` : '—'],
    ['Situação', (p) => `${badge(p.situacao)}${p.os_aberta ? `<div class="sub">${esc(p.os_aberta)} aberta</div>` : ''}`],
    ['', (p) => `<div class="actions">${front && p.ativo && !p.os_aberta ? `<button class="sm" data-pl-os="${p.id}">Abrir OS</button>` : ''}${
      admin ? `<button class="sm" data-pl-at="${p.id}" data-ativo="${p.ativo ? '0' : '1'}">${p.ativo ? 'Desativar' : 'Reativar'}</button>` : ''}</div>`],
  ], planos);

  const acao = (attr, fn) => document.querySelectorAll(`[${attr}]`).forEach((b) => b.onclick = run(async () => { if (await fn(b.getAttribute(attr), b)) loadMaint(); }));
  acao('data-os-ver', async (id) => {
    const o = await api('GET', `/maintenance/orders/${id}`);
    $('#modalBody').innerHTML = `<h2>${esc(o.codigo)} · ${esc(o.equipamento.nome)}</h2><p>${esc(TIPO_OS[o.tipo])}: ${esc(o.descricao)}</p>
      <p class="muted small">Aberta por ${esc(o.aberta_por)} em ${esc(o.aberta_em)}${o.iniciada_em ? ` · iniciada ${esc(o.iniciada_em)}` : ''}${o.concluida_em ? ` · concluída ${esc(o.concluida_em)}` : ''}</p>
      <h3>Agendamentos marcados na parada</h3>${o.agendamentos_afetados.length ? table([['Protocolo', (a) => esc(a.protocolo)], ['Data', (a) => dataHoraBR(a.start_at)],
        ['Paciente', (a) => esc(a.paciente)], ['Procedimento', (a) => esc(a.procedimento)]], o.agendamentos_afetados) : '<p class="muted">Nenhum.</p>'}`;
    $('#modalOk').hidden = true; $('#modal').onclose = null; $('#modal').showModal();
  });
  acao('data-os-ini', async (id) => {
    const r = await ask('Iniciar OS', '', [{ name: 'tecnico', label: 'Técnico responsável (opcional)' }]);
    if (!r) return false;
    await api('PATCH', `/maintenance/orders/${id}/start`, { tecnico: r.tecnico || undefined }); toast('OS em andamento'); return true;
  });
  acao('data-os-pro', async (id) => {
    const o = mnCache.ordens.find((x) => x.id === id);
    const r = await ask('Prorrogar a parada', `<p class="muted">Retorno previsto hoje: ${esc(o.parada.fim)}. O equipamento continua fora da agenda até a nova data.</p>`, [
      { name: 'previsao_fim', label: 'Nova previsão de retorno', type: 'datetime-local', required: true, value: agoraLocal(24) },
      { name: 'motivo', label: 'Motivo', required: true }]);
    if (!r) return false;
    const x = await api('PATCH', `/maintenance/orders/${id}/extend`, r); toast('Parada prorrogada'); avisoParada(x.agendamentos_afetados); return true;
  });
  acao('data-os-fim', async (id) => {
    const r = await ask('Concluir OS', '<p class="muted">O equipamento volta para a agenda agora. Se a OS é de um plano, a próxima preventiva é recalculada.</p>', [
      { name: 'solucao', label: 'Serviço executado / solução', required: true },
      { name: 'custo', label: 'Custo (R$, opcional)', type: 'number', step: '0.01' }, { name: 'tecnico', label: 'Técnico (opcional)' }]);
    if (!r) return false;
    await api('PATCH', `/maintenance/orders/${id}/finish`, { solucao: r.solucao, custo: r.custo ? Number(r.custo.replace(',', '.')) : undefined, tecnico: r.tecnico || undefined });
    toast('OS concluída'); return true;
  });
  acao('data-os-can', async (id) => {
    const r = await ask('Cancelar OS', '<p class="muted">A parada é desfeita e os horários voltam para a agenda.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!r?.motivo) return false;
    await api('PATCH', `/maintenance/orders/${id}/cancel`, r); toast('OS cancelada'); return true;
  });
  acao('data-pl-os', async (id) => { const p = mnCache.planos.find((x) => x.id === id); await abrirOs(p); return false; });
  acao('data-pl-at', async (id, b) => {
    await api('PATCH', `/maintenance/plans/${id}`, { ativo: b.dataset.ativo === '1' }); toast('Plano atualizado'); return true;
  });
});
$('#mnSituacao').onchange = loadMaint; $('#mnRefresh').onclick = loadMaint;

async function abrirOs(plano) {
  const equips = mnCache?.equipamentos ?? (await api('GET', '/maintenance')).equipamentos;
  const r = await ask(plano ? `Abrir OS: ${plano.nome}` : 'Abrir ordem de serviço', '<p class="muted">Com parada, o equipamento sai da agenda no período. Sem parada, a agenda não muda.</p>', [
    ...(plano ? [] : [{ name: 'equipamento_id', label: 'Equipamento', options: equips.map((e) => [e.id, `${e.nome} (${e.sala})`]) },
                      { name: 'tipo', label: 'Tipo', options: Object.entries(TIPO_OS) }]),
    { name: 'prioridade', label: 'Prioridade', options: [['media', 'Média'], ['alta', 'Alta'], ['critica', 'Crítica (equipamento parado)'], ['baixa', 'Baixa']] },
    { name: 'descricao', label: plano ? 'Descrição' : 'Defeito / serviço', required: true, value: plano ? plano.nome : '' },
    { name: 'parar', label: 'Tirar o equipamento da agenda?', options: plano ? [['nao', 'Não'], ['sim', 'Sim, no período abaixo']] : [['sim', 'Sim, no período abaixo'], ['nao', 'Não']] },
    { name: 'inicio', label: 'Início da parada', type: 'datetime-local', value: agoraLocal() },
    { name: 'previsao_fim', label: 'Previsão de retorno', type: 'datetime-local', value: agoraLocal(4) },
    { name: 'tecnico', label: 'Técnico (opcional)' }, { name: 'empresa', label: 'Empresa / fabricante (opcional)' }]);
  if (!r) return;
  const o = await api('POST', '/maintenance/orders', {
    equipamento_id: plano ? plano.equipamento.id : r.equipamento_id, tipo: plano ? plano.tipo : r.tipo, plano_id: plano?.id,
    prioridade: r.prioridade, descricao: r.descricao, tecnico: r.tecnico || undefined, empresa: r.empresa || undefined,
    parada: r.parar === 'sim' ? { inicio: r.inicio, previsao_fim: r.previsao_fim } : undefined,
  });
  toast(`${o.codigo} aberta`); avisoParada(o.agendamentos_afetados);
  $('#mnSituacao').value = 'abertas'; loadMaint();
}
$('#mnNova').onclick = run(() => abrirOs(null));

$('#mnPlano').onclick = run(async () => {
  const equips = mnCache?.equipamentos ?? (await api('GET', '/maintenance')).equipamentos;
  const r = await ask('Novo plano de preventiva', '', [
    { name: 'equipamento_id', label: 'Equipamento', options: equips.map((e) => [e.id, `${e.nome} (${e.sala})`]) },
    { name: 'nome', label: 'Nome (ex.: Preventiva trimestral do fabricante)', required: true },
    { name: 'tipo', label: 'Tipo', options: [['preventiva', 'Preventiva'], ['calibracao', 'Calibração / controle de qualidade']] },
    { name: 'intervalo_dias', label: 'Intervalo (dias)', type: 'number', step: '1', required: true, value: '90' },
    { name: 'ultima_execucao', label: 'Última execução (se souber)', type: 'date' }]);
  if (!r) return;
  await api('POST', '/maintenance/plans', { ...r, intervalo_dias: Number(r.intervalo_dias), ultima_execucao: r.ultima_execucao || undefined });
  toast('Plano criado'); loadMaint();
});

// ------------------------------------------------------------------ feriados e bloqueios de agenda
const dataHoraBR = (iso) => new Date(iso).toLocaleString('pt-BR', { timeZone: state.tz, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
let blRecursos = { salas: [], equipamentos: [], profissionais: [] };
/** Dias inteiros (00:00 → 00:00 no fuso do hospital) aparecem só como datas. */
function periodoBloqueio(b) {
  const meiaNoite = (iso) => hhmm(iso) === '00:00';
  if (!meiaNoite(b.inicio) || !meiaNoite(b.fim)) return `${dataHoraBR(b.inicio)}<div class="sub">até ${dataHoraBR(b.fim)}</div>`;
  const dia = (iso) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: state.tz, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
  const ultimo = new Date(new Date(b.fim).getTime() - 60_000).toISOString();
  return dia(b.inicio) === dia(ultimo) ? `${dia(b.inicio)}<div class="sub">dia inteiro</div>` : `${dia(b.inicio)}<div class="sub">até ${dia(ultimo)} (dias inteiros)</div>`;
}
const loadBlocks = run(async () => {
  const r = await api('GET', `/blocks?de=${$('#blDe').value}&ate=${$('#blAte').value}`);
  blRecursos = r.recursos;
  const front = isFront();
  const quem = (b) => b.hospital_inteiro ? '<b>Todo o hospital</b>' : [
    ...b.salas.map((n) => esc(n)), ...b.equipamentos.map((n) => `Equipamento: ${esc(n)}`), ...b.profissionais.map((n) => esc(n))].join('<br>');
  $('#blList').innerHTML = table([
    ['Período', periodoBloqueio],
    ['Motivo', (b) => esc(b.motivo)], ['Vale para', quem],
    ['Agendamentos marcados', (b) => b.agendamentos_afetados.length
      ? `<b style="color:var(--warn)">${b.agendamentos_afetados.length} a remarcar</b>${b.agendamentos_afetados.slice(0, 5).map((a) =>
          `<div class="sub">${dataHoraBR(a.start_at)} · ${esc(a.paciente)} · ${esc(a.procedimento)}</div>`).join('')}${b.agendamentos_afetados.length > 5 ? '<div class="sub">…</div>' : ''}`
      : '<span class="muted">nenhum</span>'],
    ['', (b, i) => front ? `<button class="sm" data-bl-rm="${b.ids.join(',')}">Remover</button>` : ''],
  ], r.bloqueios);
  document.querySelectorAll('[data-bl-rm]').forEach((b) => b.onclick = run(async () => {
    const x = await ask('Remover bloqueio', '<p class="muted">A agenda volta a aceitar marcações nesse período. O histórico fica na auditoria.</p>',
                        [{ name: 'motivo', label: 'Motivo da remoção', required: true }]);
    if (!x?.motivo) return;
    await api('POST', '/blocks/remove', { ids: b.dataset.blRm.split(','), motivo: x.motivo });
    toast('Bloqueio removido'); loadBlocks();
  }));
});
['#blDe', '#blAte'].forEach((s) => $(s).onchange = loadBlocks); $('#blRefresh').onclick = loadBlocks;

const avisoAfetados = (lista) => lista.length
  ? `Atenção: ${lista.length} agendamento(s) já marcado(s) nesse período precisam ser remarcados (veja na lista).` : '';

$('#blNovo').onclick = run(async () => {
  if (!blRecursos.salas.length) await loadBlocks();
  const opcoes = [['hospital', 'Todo o hospital (todas as salas)'],
    ...blRecursos.salas.map((x) => [`sala:${x.id}`, `Sala: ${x.nome}`]),
    ...blRecursos.equipamentos.map((x) => [`equipamento:${x.id}`, `Equipamento: ${x.nome}`]),
    ...blRecursos.profissionais.map((x) => [`profissional:${x.id}`, `Profissional: ${x.nome}`])];
  const r = await ask('Novo bloqueio de agenda', '<p class="muted">Sem horário = dias inteiros. Com horário, vale do início no primeiro dia até o fim no último.</p>', [
    { name: 'alvo', label: 'Bloquear', options: opcoes },
    { name: 'motivo', label: 'Motivo (manutenção, férias, congresso, feriado municipal…)', required: true },
    { name: 'data_inicio', label: 'De', type: 'date', required: true, value: today() },
    { name: 'data_fim', label: 'Até', type: 'date', required: true, value: today() },
    { name: 'hora_inicio', label: 'Hora inicial (opcional)', type: 'time' }, { name: 'hora_fim', label: 'Hora final (opcional)', type: 'time' },
  ]);
  if (!r) return;
  const [escopo, recurso_id] = r.alvo.split(':');
  const out = await api('POST', '/blocks', { escopo, recurso_id, motivo: r.motivo, data_inicio: r.data_inicio, data_fim: r.data_fim,
                                             hora_inicio: r.hora_inicio || undefined, hora_fim: r.hora_fim || undefined });
  toast(out.criados ? `Bloqueio criado. ${avisoAfetados(out.agendamentos_afetados)}` : 'Esse bloqueio já existia', !!out.agendamentos_afetados.length);
  loadBlocks();
});

$('#blFeriados').onclick = run(async () => {
  const ano = Number(today().slice(0, 4));
  const desenhar = async (a) => {
    const { feriados } = await api('GET', `/holidays?ano=${a}`);
    $('#modalBody').innerHTML = `<h2>Feriados nacionais</h2>
      <div class="toolbar"><button type="button" class="sm" id="ferAnt">◀ ${a - 1}</button><b>${a}</b><button type="button" class="sm" id="ferProx">${a + 1} ▶</button></div>
      <p class="muted small">Marque os dias em que o hospital não atende: o bloqueio vale para todas as salas, o dia inteiro.
        Feriados estaduais e municipais: use "Novo bloqueio".</p>
      ${feriados.map((f) => { const passou = f.data < today(); return `<label class="check${passou ? ' muted' : ''}"><input type="checkbox" name="fer" value="${f.data}" ${
          f.ja_bloqueado ? 'checked disabled' : passou ? 'disabled' : f.tipo === 'nacional' ? 'checked' : ''}>
        ${f.data.split('-').reverse().join('/')} (${esc(f.dia_semana)}) · ${esc(f.nome)}${f.tipo === 'facultativo' ? ' <span class="badge">ponto facultativo</span>' : ''}${
          f.ja_bloqueado ? ' <span class="badge b-ok">já bloqueado</span>' : passou ? ' <span class="badge">já passou</span>' : ''}</label>`; }).join('')}`;
    $('#modalOk').hidden = false;
    $('#ferAnt').onclick = () => desenhar(a - 1); $('#ferProx').onclick = () => desenhar(a + 1);
    $('#modal').dataset.ano = a;
  };
  await desenhar(ano);
  const dlg = $('#modal');
  dlg.returnValue = '';
  dlg.onclose = run(async () => {
    dlg.onclose = null;   // o modal é compartilhado: não deixa este tratamento para o próximo
    if (dlg.returnValue !== 'ok') return;
    const datas = [...$('#modalBody').querySelectorAll('input[name="fer"]:checked:not(:disabled)')].map((x) => x.value);
    if (!datas.length) return toast('Nenhum feriado novo marcado');
    const out = await api('POST', '/holidays/apply', { ano: Number(dlg.dataset.ano), datas });
    toast(`${out.feriados} feriado(s) bloqueado(s). ${avisoAfetados(out.agendamentos_afetados)}`, !!out.agendamentos_afetados.length);
    loadBlocks();
  });
  dlg.showModal();
});

// ------------------------------------------------------------------ radioterapia
const dataBR = (iso) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: state.tz, weekday: 'short', day: '2-digit', month: '2-digit' });
const loadRT = run(async () => {
  const { planos } = await api('GET', `/radiotherapy/courses?situacao=${$('#rtSituacao').value}`);
  const front = isFront();
  $('#rtList').innerHTML = table([
    ['Paciente', (c) => `${esc(c.paciente.nome)}<div class="sub">${esc(c.paciente.prontuario)}</div>`],
    ['Plano', (c) => `<b>${esc(c.cid)}</b> · ${esc(c.regiao)}<div class="sub">${esc(c.tecnica ?? '')} ${c.dose_total_gy} Gy em ${c.fracoes} × ${String(c.dose_por_fracao_gy).replace('.', ',')} Gy</div>
                      <div class="sub">${esc(c.profissional ?? '')}</div>`],
    ['Progresso', (c) => `<div class="bar"><i style="width:${Math.round((c.realizadas / c.fracoes) * 100)}%"></i></div>
                          <div class="sub">${c.realizadas}/${c.fracoes} realizadas · ${c.agendadas} agendadas${c.a_repor ? ` · <b style="color:var(--warn)">${c.a_repor} a repor</b>` : ''}</div>`],
    ['Próxima sessão', (c) => (c.proxima_sessao ? `${dataBR(c.proxima_sessao)} ${hhmm(c.proxima_sessao)}` : '—')],
    ['Situação', (c) => `${badge(c.situacao)}${c.motivo_suspensao ? `<div class="sub">${esc(c.motivo_suspensao)}</div>` : ''}`],
    ['', (c) => `<div class="actions"><button class="sm" data-rt-ver="${c.id}">Cronograma</button>${front && c.a_repor ? `<button class="sm" data-rt-repor="${c.id}">Repor frações</button>` : ''}${
      front && c.situacao === 'ativo' ? `<button class="sm" data-rt-susp="${c.id}">Suspender</button>` : ''}</div>`],
  ], planos);
  document.querySelectorAll('[data-rt-ver]').forEach((b) => b.onclick = run(async () => cronograma(await api('GET', `/radiotherapy/courses/${b.dataset.rtVer}`))));
  document.querySelectorAll('[data-rt-repor]').forEach((b) => b.onclick = run(async () => {
    const r = await api('POST', `/radiotherapy/courses/${b.dataset.rtRepor}/replace-missing`);
    toast(`${r.repostas} fração(ões) reposta(s) no fim do plano`); loadRT(); cronograma(r);
  }));
  document.querySelectorAll('[data-rt-susp]').forEach((b) => b.onclick = run(async () => {
    const r = await ask('Suspender plano de radioterapia', '<p class="muted">Cancela as frações futuras (estorna estoque e financeiro). Para retomar, crie um novo plano.</p>',
                        [{ name: 'motivo', label: 'Motivo (toxicidade, internação, decisão médica…)', required: true }]);
    if (!r?.motivo) return;
    const out = await api('PATCH', `/radiotherapy/courses/${b.dataset.rtSusp}/suspend`, r);
    toast(`Plano suspenso: ${out.fracoes_canceladas} fração(ões) cancelada(s)`); loadRT();
  }));
});
$('#rtSituacao').onchange = loadRT; $('#rtRefresh').onclick = loadRT;

/** Cronograma do plano (modal), com versão para imprimir e entregar ao paciente. */
function cronograma(c) {
  const linhas = c.sessoes.map((s) => `<tr><td>${s.fracao ?? '—'}</td><td>${dataBR(s.start_at)}</td><td>${hhmm(s.start_at)}</td><td>${badge(s.status)}</td></tr>`).join('');
  const cab = `<p><b>${esc(c.paciente.nome)}</b> · ${esc(c.paciente.prontuario)}<br>${esc(c.procedimento.nome)} · CID ${esc(c.cid)} · ${esc(c.regiao)}<br>
    ${c.dose_total_gy} Gy em ${c.fracoes} frações de ${String(c.dose_por_fracao_gy).replace('.', ',')} Gy · ${esc(c.local.sala)}${c.local.equipamento ? ' · ' + esc(c.local.equipamento) : ''}</p>`;
  const desl = (c.dias_deslocados ?? []).length ? `<div class="notice warn">Dias úteis sem sessão: ${c.dias_deslocados.map((d) => `${esc(d.data.split('-').reverse().join('/'))} (${esc(d.motivo)})`).join(', ')}</div>` : '';
  $('#modalBody').innerHTML = `<h2>Cronograma de radioterapia</h2>${cab}${desl}
    <table><thead><tr><th>Fração</th><th>Dia</th><th>Horário</th><th>Status</th></tr></thead><tbody>${linhas}</tbody></table>
    <button type="button" id="rtPrint">Imprimir para o paciente</button>`;
  $('#modalOk').hidden = true; $('#modal').onclose = null;
  $('#rtPrint').onclick = () => {
    const w = window.open('', '_blank');
    if (!w) return toast('Libere as janelas pop-up para imprimir', true);
    const ativas = c.sessoes.filter((s) => ['agendado', 'confirmado'].includes(s.status));
    w.document.write(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Cronograma de radioterapia</title>
      <style>body{font:14px system-ui,sans-serif;margin:2rem}table{border-collapse:collapse;width:100%}td,th{border:1px solid #bbb;padding:.35rem .6rem;text-align:left}</style></head>
      <body><h1>${esc(state.me.tenant)}</h1><h2>Cronograma de radioterapia</h2>${cab}
      <table><thead><tr><th>Fração</th><th>Dia</th><th>Horário</th></tr></thead><tbody>${ativas.map((s) => `<tr><td>${s.fracao}</td><td>${dataBR(s.start_at)}</td><td>${hhmm(s.start_at)}</td></tr>`).join('')}</tbody></table>
      <p>Chegue 15 minutos antes. Em caso de falta, avise o hospital: a sessão é reposta no fim do tratamento.</p></body></html>`);
    w.document.close(); w.print();
  };
  $('#modal').showModal();
}

$('#rtNovo').onclick = run(async () => {
  const procs = state.catalog.procedimentos.filter((p) => p.modalidade === 'radioterapia');
  if (!procs.length) return toast('Nenhum procedimento de radioterapia cadastrado', true);
  const medicos = state.catalog.profissionais.filter((p) => p.categoria === 'medico');
  const r = await ask('Novo plano de radioterapia', '<p class="muted">As frações são marcadas em dias úteis, no horário preferido ou no livre mais próximo.</p>', [
    { name: 'paciente', label: 'Paciente: CPF ou prontuário', required: true },
    { name: 'procedimento', label: 'Procedimento', options: procs.map((p) => [p.codigo, `${p.nome} (${p.codigo})`]) },
    { name: 'profissional_id', label: 'Radio-oncologista responsável', options: [['', '—'], ...medicos.map((p) => [p.id, p.nome])] },
    { name: 'cid', label: 'CID-10 (ex.: C50.9)', required: true },
    { name: 'regiao', label: 'Região / volume alvo', required: true },
    { name: 'tecnica', label: 'Técnica', options: [['IMRT', 'IMRT'], ['VMAT', 'VMAT'], ['3D', '3D conformacional'], ['SBRT', 'SBRT / radiocirurgia'], ['', 'Outra']] },
    { name: 'dose_total_gy', label: 'Dose total (Gy)', type: 'number', required: true },
    { name: 'fracoes', label: 'Número de frações', type: 'number', required: true },
    { name: 'data_inicio', label: 'Início', type: 'date', required: true, value: addDays(today(), 1) },
    { name: 'horario', label: 'Horário preferido', type: 'time', required: true, value: '08:00' },
    { name: 'guia', label: 'Nº da guia (se houver)' }, { name: 'senha', label: 'Senha de autorização (se houver)' },
    { name: 'aceita_particular', label: 'Sem cobertura do convênio', options: [['nao', 'Não agendar'], ['sim', 'Agendar como particular']] },
  ]);
  if (!r) return;
  const doc = r.paciente.replace(/\D/g, '');
  const body = {
    paciente: doc.length === 11 ? { cpf: doc } : { prontuario: r.paciente }, procedimento: r.procedimento,
    profissional_id: r.profissional_id || undefined, cid: r.cid, regiao: r.regiao, tecnica: r.tecnica || undefined,
    dose_total_gy: Number(String(r.dose_total_gy).replace(',', '.')), fracoes: Number(r.fracoes), data_inicio: r.data_inicio, horario: r.horario,
    guia: r.guia ? { numero: r.guia, senha: r.senha || undefined } : undefined, aceita_particular: r.aceita_particular === 'sim',
  };
  const c = await api('POST', '/radiotherapy/courses', body, { 'idempotency-key': crypto.randomUUID() });
  toast(`Plano criado: ${c.sessoes.length} fração(ões) agendada(s)`);
  $('#rtSituacao').value = 'ativo'; loadRT(); cronograma(c);
});

// ------------------------------------------------------------------ gestão de leitos
const TIPO_LEITO = { enfermaria: 'Enfermaria', apartamento: 'Apartamento', uti: 'UTI' };
const loadBeds = run(async () => {
  const kind = $('#ltKind').value;
  const leitos = (await api('GET', `/beds/map?data=${$('#ltDate').value}`)).leitos.filter((b) => !kind || b.tipo === kind);
  const conta = (s) => leitos.filter((b) => b.situacao === s).length;
  const resumo = { total: leitos.length, livres: conta('livre'), reservados: conta('reservado'), ocupados: conta('ocupado'), higienizacao: conta('higienizacao') };
  const front = isFront();
  $('#ltSummary').textContent = `${resumo.total} leito(s): ${resumo.livres} livre(s), ${resumo.reservados} reservado(s), ${resumo.ocupados} ocupado(s), ${resumo.higienizacao} em higienização`;
  const unidades = {};
  leitos.forEach((b) => (unidades[b.unidade ?? 'Sem unidade'] ??= []).push(b));
  $('#ltList').innerHTML = leitos.length ? Object.entries(unidades).map(([u, lista]) => `
    <h3 class="group-title">${esc(u)}</h3>
    <div class="beds">${lista.map((b) => `<div class="bed ${esc(b.situacao)}">
      <h4>${esc(b.leito)} ${badge(b.situacao)}</h4><div class="sub">${esc(TIPO_LEITO[b.tipo] ?? b.tipo)}</div>
      ${b.higienizacao ? `<div class="sub">Limpeza terminal ${esc(b.higienizacao.status.replace('_', ' '))} desde ${hhmm(b.higienizacao.desde)}${b.higienizacao.isolamento ? ' · isolamento' : ''}</div>` : ''}
      ${b.reservas.map((r) => `<div class="res"><b>${esc(r.paciente)}</b> <span class="sub">${esc(r.prontuario)}</span>
        <div class="sub">${esc(r.procedimento)} · ${esc(r.protocolo)}</div>
        <div class="sub">${dataHora(r.inicio)} → ${dataHora(r.fim)}</div>
        ${front ? `<div class="actions">${r.status === 'reservado' ? `<button class="sm" data-bed="${r.id}" data-st="ocupado">Internar</button>` : ''}
          <button class="sm" data-bed="${r.id}" data-st="liberado">${r.status === 'ocupado' ? 'Alta / liberar' : 'Liberar reserva'}</button></div>` : ''}
      </div>`).join('')}</div>`).join('')}</div>`).join('') : '<p class="muted">Nenhum leito cadastrado.</p>';
  document.querySelectorAll('#ltList [data-bed]').forEach((b) => b.onclick = run(async () => {
    let motivo, isolamento;
    if (b.dataset.st === 'liberado') {
      const alta = b.textContent.trim().startsWith('Alta');
      const r = await ask('Liberar leito', alta ? '<p class="muted">A alta abre a limpeza terminal: o leito só recebe outra internação depois dela.</p>'
                                                : '<p class="muted">O leito volta a ficar livre para novas reservas.</p>',
        [{ name: 'motivo', label: 'Motivo (alta, transferência, cancelamento…)', required: true },
         ...(alta ? [{ name: 'isolamento', label: 'Paciente em isolamento/precaução?', options: [['nao', 'Não'], ['sim', 'Sim (desinfecção na terminal)']] }] : [])]);
      if (!r?.motivo) return; motivo = r.motivo; isolamento = r.isolamento === 'sim' || undefined;
    }
    const x = await api('PATCH', `/bed-reservations/${b.dataset.bed}`, { status: b.dataset.st, motivo, isolamento });
    toast(b.dataset.st === 'ocupado' ? 'Paciente internado' : x.limpeza_terminal_id ? 'Alta registrada: limpeza terminal pedida' : 'Leito liberado'); loadBeds();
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
  loadKeys(); loadSso();
  const { usuarios } = await api('GET', '/users');
  state.users = usuarios;
  $('#userList').innerHTML = table([
    ['Nome', (u) => `<b>${esc(u.nome)}</b><div class="sub">${esc(u.email)}</div>`],
    ['Papel', (u) => esc(papelNome(u.papel))],
    ['Situação', (u) => `${badge(u.ativo ? 'ativo' : 'inativo')}${
      u.troca_senha_pendente ? '<div class="sub">aguardando primeiro acesso</div>' : ''}${u.sso_vinculado ? '<div class="sub">vinculado ao provedor (SSO)</div>' : ''}`],
    ['Último acesso', (u) => (u.ultimo_acesso ? new Date(u.ultimo_acesso).toLocaleString('pt-BR', { timeZone: state.tz }) : '<span class="muted">nunca</span>')],
    ['', (u) => u.email === state.me.email ? '<span class="muted small">você</span>' : `<div class="actions">
      <button class="sm" data-u-edit="${u.id}">Editar</button>
      <button class="sm" data-u-toggle="${u.id}">${u.ativo ? 'Desativar' : 'Reativar'}</button>
      <button class="sm" data-u-reset="${u.id}">Redefinir senha</button>${
      u.sso_vinculado ? `<button class="sm" data-u-sso="${u.id}">Desvincular SSO</button>` : ''}</div>`],
  ], usuarios);
  document.querySelectorAll('[data-u-sso]').forEach((b) => b.onclick = run(async () => {
    const u = find(b.dataset.uSso);
    if (!confirm(`Desvincular ${u.nome} da identidade do provedor? Use quando a conta dele foi recriada no Google/Microsoft. O próximo login pelo provedor faz o vínculo de novo.`)) return;
    await api('DELETE', `/users/${u.id}/sso`); toast('Vínculo desfeito'); loadUsers();
  }));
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

const loadSso = run(async () => {
  const s = await api('GET', '/sso');
  $('#ssoCard').innerHTML = `<div class="card">
    <p>${s.configurado ? `${badge(s.ativo ? 'ativo' : 'inativo')} <b>${esc(s.emissor)}</b> · domínios: ${esc(s.dominios.join(', '))}${
      s.exigir_sso ? ' · <b>senha bloqueada</b> para quem não é admin' : ' · a senha continua valendo'}`
      : '<span class="muted">Não configurado. A equipe entra com e-mail e senha.</span>'}</p>
    <p class="small muted">Cadastre o LigaSystem no Google Workspace, Microsoft Entra ID ou Keycloak do hospital como aplicativo web (OpenID Connect)
      com este endereço de retorno: <code>${esc(s.redirect_uri)}</code>. Quem entra precisa já ter usuário aqui com o mesmo e-mail:
      o SSO não cria contas nem muda papéis.</p>
    <div class="actions"><button class="sm" id="ssoEdit">${s.configurado ? 'Alterar' : 'Configurar'}</button></div></div>`;
  $('#ssoEdit').onclick = run(async () => {
    const r = await ask('Login pelo provedor do hospital', '<p class="small muted">Ex. de emissor: https://accounts.google.com · https://login.microsoftonline.com/&lt;tenant-id&gt;/v2.0</p>', [
      { name: 'emissor', label: 'Emissor (issuer)', value: s.emissor ?? '', required: true },
      { name: 'client_id', label: 'Client ID', value: s.client_id ?? '', required: true },
      { name: 'client_secret', label: s.segredo_definido ? 'Client secret (deixe em branco para manter)' : 'Client secret', type: 'password' },
      { name: 'dominios', label: 'Domínios de e-mail (separados por vírgula)', value: s.dominios.join(', '), required: true },
      { name: 'ativo', label: 'Situação', value: String(s.ativo), options: [['true', 'Ativo'], ['false', 'Desligado']] },
      { name: 'exigir_sso', label: 'Senha', value: String(s.exigir_sso), options: [['false', 'Senha continua valendo'], ['true', 'Bloquear senha (admins mantêm, para emergência)']] }]);
    if (!r) return;
    await api('PUT', '/sso', { emissor: r.emissor, client_id: r.client_id, ...(r.client_secret ? { client_secret: r.client_secret } : {}),
      dominios: r.dominios.split(/[,\s]+/).filter(Boolean), ativo: r.ativo === 'true', exigir_sso: r.exigir_sso === 'true' });
    toast('Login pelo provedor salvo'); loadSso();
  });
});

const CHAVE_PAPEIS = [['api_bot_whatsapp', 'Agente IA WhatsApp / LigaZap'], ['recepcao', 'Recepção (estação)'], ['farmacia', 'Farmácia (estação)'],
  ['faturamento', 'Faturamento (integração)'], ['integracao_fhir', 'Integração FHIR (leitura da agenda)'], ['admin', 'Administrador']];
const chavePapel = (p) => CHAVE_PAPEIS.find((x) => x[0] === p)?.[1] ?? p;
const dtHora = (v) => (v ? new Date(v).toLocaleString('pt-BR', { timeZone: state.tz }) : '');
function showNewKey(titulo, out) {
  $('#modalBody').innerHTML = `<h2>${esc(titulo)}</h2>
    <p><b>${esc(out.chave_api.nome)}</b> · ${esc(chavePapel(out.chave_api.papel))}${out.chave_api.expira_em ? ` · vence em ${esc(dtHora(out.chave_api.expira_em))}` : ''}</p>
    <div class="notice warn">Chave (aparece só agora): <code class="pw">${esc(out.chave)}</code>
      <button type="button" class="sm" id="copyKey">Copiar</button></div>
    ${out.antiga ? `<p class="small">A chave anterior (<code>${esc(out.antiga.prefixo)}</code>) continua valendo até <b>${esc(dtHora(out.antiga.vale_ate))}</b>. Atualize a chave no LigaZap ou na integração antes disso.</p>` : ''}
    <p class="muted small">Guarde num cofre de senhas. O sistema guarda só um resumo (hash) e não consegue mostrar a chave de novo.</p>`;
  $('#copyKey').onclick = () => navigator.clipboard?.writeText(out.chave).then(() => toast('Chave copiada'));
  $('#modalOk').hidden = true; $('#modal').onclose = null; $('#modal').showModal();
}

const loadKeys = run(async () => {
  const { chaves } = await api('GET', '/api-keys');
  $('#keyList').innerHTML = chaves.length ? table([
    ['Nome', (k) => `<b>${esc(k.nome)}</b><div class="sub"><code>${esc(k.prefixo)}</code> · ${esc(chavePapel(k.papel))}</div>`],
    ['Situação', (k) => `${badge(k.situacao === 'com_validade' ? 'ativa' : k.situacao)}${k.expira_em && k.situacao !== 'revogada' ? `<div class="sub">${k.situacao === 'vencida' ? 'venceu' : 'vale até'} ${esc(dtHora(k.expira_em))}</div>` : ''}`],
    ['Último uso', (k) => (k.ultimo_uso ? esc(dtHora(k.ultimo_uso)) : '<span class="muted">nunca</span>')],
    ['', (k) => k.em_uso_agora ? '<span class="muted small">esta sessão</span>' : ['revogada', 'vencida'].includes(k.situacao) ? '' : `<div class="actions">
      <button class="sm" data-k-rot="${esc(k.id)}">Trocar</button><button class="sm" data-k-rev="${esc(k.id)}">Revogar</button></div>`],
  ], chaves) : '<p class="muted">Nenhuma chave de API.</p>';
  const find = (id) => chaves.find((k) => k.id === id);
  document.querySelectorAll('[data-k-rot]').forEach((b) => b.onclick = run(async () => {
    const k = find(b.dataset.kRot);
    const r = await ask(`Trocar a chave ${k.nome}`, '<p class="muted small">Gera uma chave nova na hora. A atual continua valendo pelo prazo abaixo, para dar tempo de atualizar quem a usa.</p>', [
      { name: 'transicao_horas', label: 'A chave atual continua valendo por (horas, 0 a 168)', type: 'number', value: '24', required: true }]);
    if (!r) return;
    showNewKey('Chave trocada', await api('POST', `/api-keys/${k.id}/rotate`, { transicao_horas: Number(r.transicao_horas) }));
    loadKeys();
  }));
  document.querySelectorAll('[data-k-rev]').forEach((b) => b.onclick = run(async () => {
    const k = find(b.dataset.kRev);
    if (!confirm(`Revogar ${k.nome} (${k.prefixo})? Quem usa esta chave perde o acesso na hora.`)) return;
    await api('POST', `/api-keys/${k.id}/revoke`);
    toast('Chave revogada'); loadKeys();
  }));
});

$('#keyNew').onclick = run(async () => {
  const r = await ask('Nova chave de API', '<p class="muted small">Uma chave por integração ou estação: assim dá para trocar ou revogar uma sem afetar as outras.</p>', [
    { name: 'nome', label: 'Nome (onde vai ser usada)', required: true },
    { name: 'papel', label: 'Papel', options: CHAVE_PAPEIS },
    { name: 'validade_dias', label: 'Validade em dias (vazio = sem vencimento)', type: 'number' }]);
  if (!r) return;
  showNewKey('Chave criada', await api('POST', '/api-keys', { nome: r.nome, papel: r.papel, ...(r.validade_dias ? { validade_dias: Number(r.validade_dias) } : {}) }));
  loadKeys();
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

// ------------------------------------------------------------------ fluxo de caixa
const fxValor = (v) => `<span class="${v < 0 ? 'fx-neg' : ''}">${brl(v)}</span>`;
const loadCashFlow = run(async () => {
  const qs = new URLSearchParams();
  if ($('#fxDe').value) qs.set('de', $('#fxDe').value);
  if ($('#fxAte').value) qs.set('ate', $('#fxAte').value);
  const saldo = $('#fxSaldo').value.trim();
  if (saldo) { const v = reaisCampo(saldo); if (!Number.isFinite(v)) throw new Error('Saldo inicial inválido: use 1.234,56'); qs.set('saldo_inicial', String(v)); }
  const r = await api('GET', `/cash-flow?${qs}`);
  $('#fxDe').value = r.periodo.de; $('#fxAte').value = r.periodo.ate;
  const s = r.resumo, at = s.atrasado;
  const so = r.saldo_inicial_origem;
  const soTxt = so.origem === 'informado' ? 'informado' : so.origem === 'nenhum' ? 'sem conta bancária: informe o saldo'
    : `${so.contas.map((c) => `${esc(c.apelido)}${c.extrato_ate ? ` (extrato até ${diaBR(c.extrato_ate)})` : ''}`).join(', ')}${so.contas_abertas_depois.length ? ` · fora: ${so.contas_abertas_depois.map(esc).join(', ')} (aberta depois)` : ''}`;
  $('#fxResumo').innerHTML = `<div class="${so.origem === 'nenhum' ? 'warn' : ''}"><b>${brl(r.saldo_inicial)}</b>saldo inicial em ${diaBR(r.periodo.de)} · ${soTxt}</div>
    <div><b>${brl(s.realizado.entradas)}</b>entradas realizadas</div><div><b>${brl(s.realizado.saidas)}</b>saídas realizadas</div>
    <div><b>${brl(s.previsto.entradas)}</b>entradas previstas</div><div><b>${brl(s.previsto.saidas)}</b>saídas previstas</div>
    <div class="${s.saldo_final_previsto < 0 ? 'err' : ''}"><b>${brl(s.saldo_final_previsto)}</b>saldo previsto em ${diaBR(r.periodo.ate)}</div>
    <div class="${s.menor_saldo.valor < 0 ? 'err' : ''}"><b>${brl(s.menor_saldo.valor)}</b>menor saldo (${diaBR(s.menor_saldo.data)})</div>
    <div class="${at.a_pagar ? 'err' : ''}"><b>${brl(at.a_pagar)}</b>contas vencidas (${at.contas_vencidas})</div>
    <div class="${at.a_receber_convenio ? 'err' : ''}"><b>${brl(at.a_receber_convenio)}</b>convênio atrasado (${at.atendimentos_convenio})</div>
    <div><b>${brl(at.a_receber_particular)}</b>particular a cobrar (${at.atendimentos_particular})</div>`;
  fxGrafico(r);
  const origem = (rows) => table([['Origem', (o) => esc(o.origem)], ['Realizado', (o) => brl(o.realizado)], ['Previsto', (o) => brl(o.previsto)]], rows);
  $('#fxEntradas').innerHTML = origem(r.entradas_por_origem);
  $('#fxSaidas').innerHTML = origem(r.saidas_por_categoria);
  const mov = r.dias.filter((d) => d.entradas_realizadas || d.saidas_realizadas || d.entradas_previstas || d.saidas_previstas);
  $('#fxDias').innerHTML = table([
    ['Dia', (d) => `${diaBR(d.data)}${d.data === r.periodo.hoje ? ' <span class="muted">(hoje)</span>' : ''}`],
    ['Entradas', (d) => `${d.entradas_realizadas ? brl(d.entradas_realizadas) : ''}${d.entradas_previstas ? `<div class="sub">${brl(d.entradas_previstas)} previsto</div>` : ''}` || '—'],
    ['Saídas', (d) => `${d.saidas_realizadas ? brl(d.saidas_realizadas) : ''}${d.saidas_previstas ? `<div class="sub">${brl(d.saidas_previstas)} previsto</div>` : ''}` || '—'],
    ['Saldo do dia', (d) => fxValor(Math.round((d.entradas_realizadas + d.entradas_previstas - d.saidas_realizadas - d.saidas_previstas) * 100) / 100)],
    ['Saldo acumulado', (d) => `<b>${fxValor(d.saldo_acumulado)}</b>`],
  ], mov);
  $('#fxPrazos').innerHTML = table([['Convênio', (p) => esc(p.convenio)], ['Prazo (mediana)', (p) => `<b>${p.prazo_dias} dia(s)</b>`],
    ['Média', (p) => (p.media_dias == null ? '—' : `${p.media_dias} dia(s)`)], ['Base', (p) => `<span class="muted">${esc(p.base)}</span>`]], r.prazos_convenio);
});
// saldo acumulado: uma linha, cheia no realizado e tracejada no previsto, com a linha do zero e dica ao passar o mouse
function fxGrafico(r) {
  const el = $('#fxGrafico'), dias = r.dias;
  if (!dias.length) { el.innerHTML = ''; return; }
  const W = Math.max(480, el.clientWidth - 26), H = 220, ml = 96, mr = 12, mt = 12, mb = 26;
  const vals = dias.map((d) => d.saldo_acumulado).concat([0, r.saldo_inicial]);
  let lo = Math.min(...vals), hi = Math.max(...vals); if (hi === lo) hi = lo + 1;
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const x = (i) => ml + (dias.length === 1 ? 0 : (i * (W - ml - mr)) / (dias.length - 1));
  const y = (v) => mt + ((hi - v) * (H - mt - mb)) / (hi - lo);
  const iHoje = dias.findIndex((d) => d.data >= r.periodo.hoje);
  const pts = dias.map((d, i) => `${x(i).toFixed(1)},${y(d.saldo_acumulado).toFixed(1)}`);
  const corte = iHoje < 0 ? dias.length : Math.max(iHoje, 1);
  const real = pts.slice(0, corte).join(' '), prev = pts.slice(Math.max(corte - 1, 0)).join(' ');
  const ticks = [lo + pad, (lo + hi) / 2, hi - pad].map((v) => `<text x="${ml - 8}" y="${y(v) + 4}" text-anchor="end" font-size="12" fill="var(--muted)">${brl(v)}</text>`).join('');
  const passo = Math.max(1, Math.ceil(dias.length / 8));
  const xl = dias.map((d, i) => i % passo ? '' : `<text x="${x(i)}" y="${H - 6}" text-anchor="middle" font-size="12" fill="var(--muted)">${diaBR(d.data).slice(0, 5)}</text>`).join('');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Saldo acumulado dia a dia">
    <line x1="${ml}" x2="${W - mr}" y1="${y(0)}" y2="${y(0)}" stroke="var(--muted)" stroke-width="1"/>
    ${iHoje > 0 ? `<line x1="${x(iHoje)}" x2="${x(iHoje)}" y1="${mt}" y2="${H - mb}" stroke="var(--line)" stroke-width="1"/><text x="${x(iHoje) + 4}" y="${mt + 10}" font-size="12" fill="var(--muted)">hoje</text>` : ''}
    ${ticks}${xl}
    ${corte > 1 ? `<polyline points="${real}" fill="none" stroke="var(--brand)" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>` : ''}
    ${corte < dias.length || corte === 1 ? `<polyline points="${prev}" fill="none" stroke="var(--brand)" stroke-width="2" stroke-dasharray="6 4" vector-effect="non-scaling-stroke"/>` : ''}
    <line id="fxCruz" y1="${mt}" y2="${H - mb}" stroke="var(--ink)" stroke-width="1" visibility="hidden" vector-effect="non-scaling-stroke"/>
    <rect x="${ml}" y="0" width="${W - ml - mr}" height="${H}" fill="transparent" id="fxHit"/></svg>
    <div class="muted small">Linha cheia: realizado · tracejada: previsto</div><div class="fx-tip" hidden></div>`;
  const svg = el.querySelector('svg'), tip = el.querySelector('.fx-tip'), cruz = el.querySelector('#fxCruz');
  svg.querySelector('#fxHit').onmousemove = (ev) => {
    const b = svg.getBoundingClientRect(), vx = ev.clientX - b.left;
    const i = Math.max(0, Math.min(dias.length - 1, Math.round(((vx - ml) / (W - ml - mr)) * (dias.length - 1))));
    const d = dias[i];
    cruz.setAttribute('x1', x(i)); cruz.setAttribute('x2', x(i)); cruz.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.innerHTML = `<b>${diaBR(d.data)}</b> · saldo ${brl(d.saldo_acumulado)}<br>entradas ${brl(d.entradas_realizadas + d.entradas_previstas)} · saídas ${brl(d.saidas_realizadas + d.saidas_previstas)}${d.data >= r.periodo.hoje ? ' (previsto)' : ''}`;
    const px = x(i) + 12;
    tip.style.left = `${Math.min(px, b.width - tip.offsetWidth)}px`; tip.style.top = '8px';
  };
  svg.querySelector('#fxHit').onmouseleave = () => { tip.hidden = true; cruz.setAttribute('visibility', 'hidden'); };
}
$('#fxRefresh').onclick = () => loadCashFlow();

// ------------------------------------------------------------------ auditoria de contas
const loadAccountAudits = run(async () => {
  const qs = new URLSearchParams({ situacao: $('#acSituacao').value });
  for (const [k, el] of [['de', '#acDe'], ['ate', '#acAte'], ['convenio_id', '#acConvenio']]) if ($(el).value) qs.set(k, $(el).value);
  const r = await api('GET', `/account-audits?${qs}`);
  $('#acDe').value = r.periodo.de; $('#acAte').value = r.periodo.ate;
  if ($('#acConvenio').options.length === 1) $('#acConvenio').insertAdjacentHTML('beforeend', r.convenios.map((c) => `<option value="${c.id}">${esc(c.nome)}</option>`).join(''));
  const s = r.resumo, ef = r.efetividade;
  $('#acResumo').innerHTML = `<div><b>${s.contas}</b>contas (${brl(s.valor)})</div><div class="${s.nao_auditadas ? 'err' : ''}"><b>${s.nao_auditadas}</b>não auditadas</div>
    <div><b>${s.com_erro}</b>com erro</div><div><b>${s.com_pendencia}</b>com pendência</div><div><b>${s.a_revisar}</b>alteradas após auditoria</div>
    <div><b>${s.aprovadas}</b>aprovadas</div>
    <div><b>${ef.aprovadas.taxa_glosa}%</b>glosa nas aprovadas</div><div><b>${ef.nao_auditadas.taxa_glosa}%</b>glosa nas não auditadas</div>`;
  $('#acCodigos').innerHTML = r.achados_por_codigo.length ? `Mais frequentes nas contas não aprovadas: ${r.achados_por_codigo.slice(0, 6).map((a) => `${esc(a.codigo)} (${a.contas})`).join(' · ')}` : '';
  const achados = (c) => c.achados.length ? `<ul class="ac-achados">${c.achados.map((a) => `<li class="${a.nivel}">${esc(a.mensagem)}</li>`).join('')}</ul>` : '<span class="muted small">nenhum apontamento</span>';
  $('#acList').innerHTML = table([
    ['Atendimento', (c) => `${esc(c.paciente)}<div class="sub">${esc(c.protocolo)} · ${diaBR(c.data_atendimento)}</div><div class="sub">${esc(c.procedimento)}</div>`],
    ['Convênio', (c) => `${esc(c.convenio.nome)}${c.plano ? `<div class="sub">${esc(c.plano)}</div>` : ''}<div class="sub">${c.guia ? `guia ${esc(c.guia)}` : 'sem guia'}${c.senha ? ` · senha ${esc(c.senha)}` : ''}</div>`],
    ['Valor', (c) => `${brl(c.valor)}${c.glosado ? `<div class="sub">${brl(c.glosado)} glosado</div>` : ''}`],
    ['Verificações', achados],
    ['Situação', (c) => `${badge(c.situacao)}${c.auditoria?.pendencias?.length && c.situacao === 'com_pendencia'
        ? `<ul class="ac-achados">${c.auditoria.pendencias.map((p) => `<li>${esc(p.descricao)}</li>`).join('')}</ul>` : ''}${c.auditoria?.observacao ? `<div class="sub">${esc(c.auditoria.observacao)}</div>` : ''}${c.auditoria ? `<div class="sub">${esc(c.auditoria.por)}</div>` : ''}`],
    ['', (c) => `<div class="actions">${c.situacao === 'aprovada' ? '' : `<button class="sm" data-ac-ok="${c.id}">Aprovar</button>`}
      <button class="sm" data-ac-pend="${c.id}">Pendência</button><button class="sm" data-ac-guia="${c.id}">Guia/senha</button></div>`],
  ], r.contas);
  const acao = (attr, fn) => document.querySelectorAll(`#acList [${attr}]`).forEach((b) => b.onclick = run(async () => { if (await fn(b.getAttribute(attr), b)) loadAccountAudits(); }));
  const achar = (id) => r.contas.find((c) => c.id === id);
  acao('data-ac-ok', async (id) => {
    const c = achar(id);
    let observacao;
    if (c.erros) {
      const f = await ask('Aprovar com ressalva', `<p>A conta tem ${c.erros} erro(s). Corrija pela Guia/senha ou aprove explicando o motivo.</p>`,
        [{ name: 'observacao', label: 'Ressalva (mínimo 10 caracteres)', required: true }]);
      if (!f) return false; observacao = f.observacao;
    }
    await api('POST', `/account-audits/${id}`, { decisao: 'aprovada', observacao }); toast('Conta aprovada'); return true;
  });
  acao('data-ac-pend', async (id) => {
    const f = await ask('Registrar pendência', '<p class="muted small">Os erros automáticos entram como pendência junto com o que você apontar.</p>',
      [{ name: 'descricao', label: 'Pendência (ex.: anexar pedido médico)' }, { name: 'observacao', label: 'Observação' }]);
    if (!f) return false;
    await api('POST', `/account-audits/${id}`, { decisao: 'com_pendencia', pendencias: f.descricao ? [{ descricao: f.descricao }] : [], observacao: f.observacao || undefined });
    toast('Pendência registrada'); return true;
  });
  acao('data-ac-guia', async (id) => {
    const c = achar(id);
    const f = await ask(`Guia e autorização — ${c.protocolo}`, c.status_financeiro === 'faturado' ? '' : '<p class="muted small">Informar a senha fatura a conta.</p>', [
      { name: 'guia', label: 'Número da guia', value: c.guia ?? '' }, { name: 'senha', label: 'Senha de autorização', value: c.senha ?? '' },
      { name: 'validade', label: 'Validade da autorização', type: 'date', value: c.validade_autorizacao ?? '' },
      { name: 'motivo', label: 'Motivo da correção', required: true }]);
    if (!f) return false;
    const body = { motivo: f.motivo };
    if (f.guia && f.guia !== c.guia) body.guia = f.guia;
    if (f.senha && f.senha !== c.senha) body.senha = f.senha;
    if (f.validade && f.validade !== c.validade_autorizacao) body.validade = f.validade;
    if (Object.keys(body).length === 1) return toast('Nada mudou', true), false;
    await api('PATCH', `/account-audits/${id}/guide`, body); toast('Conta corrigida'); return true;
  });
});
$('#acRefresh').onclick = () => loadAccountAudits();
$('#acSituacao').onchange = () => loadAccountAudits();

// ------------------------------------------------------------------ segurança do paciente
const SP_CAT = { medicacao: 'Medicação', quimioterapia: 'Quimioterapia', extravasamento: 'Extravasamento', queda: 'Queda', lesao_pressao: 'Lesão por pressão',
  identificacao: 'Identificação do paciente', cirurgia: 'Cirurgia', infeccao: 'Infecção', transfusao: 'Transfusão', equipamento: 'Equipamento',
  dieta: 'Dieta', comunicacao: 'Comunicação', outro: 'Outro' };
const SP_TIPO = { quase_erro: 'Quase erro (não chegou ao paciente)', incidente_sem_dano: 'Incidente sem dano', evento_adverso: 'Evento adverso (com dano)' };
const SP_DANO = { leve: 'Leve', moderado: 'Moderado', grave: 'Grave', obito: 'Óbito' };
const SP_FATOR = { comunicacao: 'Comunicação', procedimento: 'Procedimento/protocolo', equipe: 'Equipe', paciente: 'Paciente', ambiente: 'Ambiente',
  equipamento: 'Equipamento', medicamento: 'Medicamento', organizacao: 'Organização' };
let spAberto = null;
const loadSafety = run(async () => {
  if ($('#spCategoria').options.length === 1) $('#spCategoria').insertAdjacentHTML('beforeend', Object.entries(SP_CAT).map(([k, v]) => `<option value="${k}">${v}</option>`).join(''));
  const qs = new URLSearchParams({ situacao: $('#spSituacao').value });
  if ($('#spCategoria').value) qs.set('categoria', $('#spCategoria').value);
  const r = await api('GET', `/safety-events?${qs}`);
  const s = r.resumo;
  $('#spResumo').innerHTML = `<div><b>${s.abertos}</b>abertos</div><div class="${s.aguardando_analise ? 'err' : ''}"><b>${s.aguardando_analise}</b>aguardando análise</div>
    <div class="${s.notivisa_atrasada ? 'err' : ''}"><b>${s.notivisa_atrasada}</b>Notivisa atrasada</div><div class="${s.notivisa_vence_3_dias ? 'err' : ''}"><b>${s.notivisa_vence_3_dias}</b>Notivisa vence em 3 dias</div>
    <div class="${s.acoes_atrasadas ? 'err' : ''}"><b>${s.acoes_atrasadas}</b>ações atrasadas</div><div><b>${s.no_ano}</b>notificações no ano (${s.quase_erros_no_ano} quase erros)</div>
    <div><b>${s.dias_sem_evento_grave ?? '—'}</b>dias sem evento grave</div>`;
  $('#spCat').innerHTML = r.por_categoria.length ? `No ano: ${r.por_categoria.map((c) => `${esc(SP_CAT[c.categoria] ?? c.categoria)} ${c.total}`).join(' · ')}` : '';
  $('#spList').innerHTML = table([
    ['Evento', (e) => `<b>${esc(e.codigo)}</b><div class="sub">${dataHoraBR(e.ocorrido_em)} · ${esc(e.local)}</div>`],
    ['Categoria', (e) => `${esc(SP_CAT[e.categoria] ?? e.categoria)}<div>${badge(e.tipo)} ${e.dano ? badge(e.dano) : ''}</div>`],
    ['Paciente', (e) => e.paciente ? `${esc(e.paciente.nome)}${e.atendimento ? `<div class="sub">${esc(e.atendimento)}</div>` : ''}` : '<span class="muted">—</span>'],
    ['Notivisa', (e) => e.notivisa ? `${badge(e.notivisa.situacao)}<div class="sub">${e.notivisa.protocolo ? esc(e.notivisa.protocolo) : `até ${diaBR(e.notivisa.prazo)}`}</div>` : '<span class="muted">não se aplica</span>'],
    ['Plano de ação', (e) => e.acoes ? `${e.acoes} ação(ões)${e.acoes_pendentes ? `<div class="sub">${e.acoes_pendentes} pendente(s)</div>` : ''}` : '<span class="muted">—</span>'],
    ['Situação', (e) => badge(e.situacao)],
    ['', (e) => `<button class="sm" data-sp-ver="${e.id}">Detalhes</button>`],
  ], r.eventos);
  document.querySelectorAll('#spList [data-sp-ver]').forEach((b) => b.onclick = () => abrirEvento(b.dataset.spVer));
  if (spAberto) abrirEvento(spAberto); else $('#spDet').hidden = true;
});
const abrirEvento = run(async (id) => {
  spAberto = id;
  const e = await api('GET', `/safety-events/${id}`);
  const admin = state.me.papel === 'admin', ativo = ['notificado', 'em_analise'].includes(e.situacao);
  const linha = (k, v) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : '');
  $('#spDet').hidden = false;
  $('#spDet').innerHTML = `<h3>${esc(e.codigo)} · ${esc(SP_CAT[e.categoria])} ${badge(e.situacao)}</h3>
    <dl>${linha('Ocorrido em', `${dataHoraBR(e.ocorrido_em)} · ${esc(e.local)}`)}${linha('Classificação', `${esc(SP_TIPO[e.tipo])}${e.dano ? ` · dano ${esc(SP_DANO[e.dano])}` : ''}`)}
      ${linha('Paciente', e.paciente ? `${esc(e.paciente.nome)}${e.atendimento ? ` · ${esc(e.atendimento)}` : ''}` : '')}
      ${linha('Descrição', esc(e.descricao))}${linha('Ação imediata', esc(e.acao_imediata ?? ''))}
      ${linha('Notificado', `${dataHoraBR(e.notificado_em)}${e.notificado_por ? ` por ${esc(e.notificado_por)}` : ''}`)}
      ${linha('Causa raiz', esc(e.analise.causa_raiz ?? ''))}${linha('Fatores', (e.analise.fatores ?? []).map((f) => SP_FATOR[f] ?? f).join(', '))}
      ${linha('Paciente comunicado', e.analise.paciente_informado == null ? '' : e.analise.paciente_informado ? 'Sim' : 'Não')}
      ${linha('Notivisa', e.notivisa ? (e.notivisa.protocolo ? `${esc(e.notivisa.protocolo)} (${dataHoraBR(e.notivisa.em)})` : `prazo ${diaBR(e.notivisa.prazo)} ${badge(e.notivisa.situacao)}`) : '')}
      ${linha('Encerramento', e.encerramento ? `${dataHoraBR(e.encerramento.em)} · ${esc(e.encerramento.por)}${e.encerramento.motivo ? ` · ${esc(e.encerramento.motivo)}` : ''}` : '')}</dl>
    <h4>Plano de ação</h4>
    ${table([['Ação', (a) => `${esc(a.descricao)}${a.resultado ? `<div class="sub">${esc(a.resultado)}</div>` : ''}`], ['Responsável', (a) => esc(a.responsavel)],
      ['Prazo', (a) => `${diaBR(a.prazo)}${a.atrasada ? ` ${badge('atrasada')}` : ''}`], ['Situação', (a) => badge(a.status)],
      ['', (a) => admin && a.status === 'pendente' ? `<button class="sm" data-sp-acao="${a.id}">Encerrar</button>` : '']], e.plano_de_acao)}
    ${admin && ativo ? `<div class="actions" style="margin-top:.6rem"><button class="sm" id="spAnalise">Análise</button><button class="sm" id="spAcao">Nova ação</button>
      ${e.tipo === 'evento_adverso' && !e.notivisa?.protocolo ? '<button class="sm" id="spNotivisa">Registrar Notivisa</button>' : ''}
      <button class="sm primary" id="spConcluir">Concluir</button><button class="sm" id="spDescartar">Descartar</button></div>` : ''}`;
  const recarregar = () => loadSafety();
  document.querySelectorAll('#spDet [data-sp-acao]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Encerrar ação', '', [{ name: 'status', label: 'Resultado', options: [['concluida', 'Concluída'], ['cancelada', 'Cancelada']] },
      { name: 'resultado', label: 'O que foi feito', required: true }]);
    if (!f) return;
    await api('POST', `/safety-actions/${b.dataset.spAcao}/finish`, f); toast('Ação encerrada'); recarregar();
  }));
  if (!admin || !ativo) return;
  $('#spAnalise').onclick = run(async () => {
    const fat = e.analise.fatores ?? [];
    const html = `<p class="muted small">Fatores contribuintes</p><div class="sp-fatores">${Object.entries(SP_FATOR).map(([k, v]) =>
      `<label><input type="checkbox" name="fator" value="${k}" ${fat.includes(k) ? 'checked' : ''}>${v}</label>`).join('')}</div>`;
    const p = ask(`Análise — ${e.codigo}`, html, [
      { name: 'causa_raiz', label: 'Causa raiz', value: e.analise.causa_raiz ?? '' },
      { name: 'informado', label: 'Paciente/família comunicado?', options: [['', '(não registrado)'], ['sim', 'Sim'], ['nao', 'Não']] },
      { name: 'tipo', label: 'Classificação', options: Object.entries(SP_TIPO) },
      { name: 'dano', label: 'Dano (só evento adverso)', options: [['', '—'], ...Object.entries(SP_DANO)] }]);
    $('#modalBody [name=tipo]').value = e.tipo; $('#modalBody [name=dano]').value = e.dano ?? '';
    $('#modalBody [name=informado]').value = e.analise.paciente_informado == null ? '' : e.analise.paciente_informado ? 'sim' : 'nao';
    const fatores = () => [...document.querySelectorAll('#modalBody [name=fator]:checked')].map((x) => x.value);
    let marcados = fat; document.querySelectorAll('#modalBody [name=fator]').forEach((x) => x.onchange = () => { marcados = fatores(); });
    const f = await p;
    if (!f) return;
    const body = { fatores: marcados };
    if (f.causa_raiz && f.causa_raiz !== e.analise.causa_raiz) body.causa_raiz = f.causa_raiz;
    if (f.informado) body.paciente_informado = f.informado === 'sim';
    if (f.tipo !== e.tipo || (f.dano || null) !== e.dano) { body.tipo = f.tipo; body.dano = f.tipo === 'evento_adverso' ? f.dano || undefined : undefined; }
    await api('POST', `/safety-events/${id}/analysis`, body); toast('Análise registrada'); recarregar();
  });
  $('#spAcao').onclick = run(async () => {
    const f = await ask('Nova ação do plano', '', [{ name: 'descricao', label: 'Ação', required: true }, { name: 'responsavel', label: 'Responsável', required: true },
      { name: 'prazo', label: 'Prazo', type: 'date', required: true, value: addDays(today(), 30) }]);
    if (!f) return;
    await api('POST', `/safety-events/${id}/actions`, f); toast('Ação incluída'); recarregar();
  });
  if ($('#spNotivisa')) $('#spNotivisa').onclick = run(async () => {
    const f = await ask('Notificação à ANVISA (Notivisa)', `<p class="muted small">Prazo: ${diaBR(e.notivisa.prazo)}</p>`, [{ name: 'protocolo', label: 'Protocolo do Notivisa', required: true }]);
    if (!f) return;
    await api('POST', `/safety-events/${id}/notivisa`, f); toast('Notivisa registrado'); recarregar();
  });
  $('#spConcluir').onclick = run(async () => { await api('POST', `/safety-events/${id}/close`, {}); toast('Evento concluído'); recarregar(); });
  $('#spDescartar').onclick = run(async () => {
    const f = await ask(`Descartar ${e.codigo}`, '<p class="muted small">Use só quando não é um incidente de segurança do paciente.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/safety-events/${id}/discard`, f); toast('Evento descartado'); recarregar();
  });
});
$('#spRefresh').onclick = () => loadSafety();
$('#spSituacao').onchange = () => { spAberto = null; loadSafety(); };
$('#spCategoria').onchange = () => loadSafety();
$('#spNovo').onclick = run(async () => {
  const agora = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const p = ask('Notificar evento', '<p class="muted small">Descreva o fato, sem julgamento. O paciente é opcional (atendimento ou CPF).</p>', [
    { name: 'ocorrido', label: 'Quando ocorreu', type: 'datetime-local', required: true, value: agora },
    { name: 'local', label: 'Local / setor', required: true },
    { name: 'categoria', label: 'Categoria', options: Object.entries(SP_CAT) },
    { name: 'tipo', label: 'O que aconteceu', options: Object.entries(SP_TIPO) },
    { name: 'dano', label: 'Dano ao paciente (só evento adverso)', options: [['', '—'], ...Object.entries(SP_DANO)] },
    { name: 'descricao', label: 'Descrição', required: true },
    { name: 'acao_imediata', label: 'Ação imediata tomada' },
    { name: 'atendimento', label: 'Protocolo do atendimento (opcional)' },
    { name: 'cpf', label: 'CPF do paciente (opcional)' }]);
  const f = await p;
  if (!f) return;
  const body = { ocorrido_em: new Date(f.ocorrido).toISOString(), local: f.local, categoria: f.categoria, tipo: f.tipo, descricao: f.descricao };
  if (f.tipo === 'evento_adverso') body.dano = f.dano || undefined;
  if (f.acao_imediata) body.acao_imediata = f.acao_imediata;
  if (f.atendimento) body.atendimento = f.atendimento;
  if (f.cpf) body.paciente_cpf = f.cpf.replace(/\D/g, '');
  const e = await api('POST', '/safety-events', body);
  toast(`Evento ${e.codigo} notificado. Obrigado por notificar.`); spAberto = e.id; loadSafety();
});

// ------------------------------------------------------------------ higienização
const HG_ITEM = { superficies: 'Superfícies e mobiliário', cama_colchao: 'Cama e colchão', banheiro: 'Banheiro', piso: 'Piso',
  enxoval: 'Troca de enxoval', residuos: 'Recolhimento de resíduos', desinfeccao_isolamento: 'Desinfecção de isolamento' };
const minutosTxt = (m) => (m == null ? '—' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`);
const loadCleaning = run(async () => {
  const r = await api('GET', `/cleaning?situacao=${$('#hgSituacao').value}`);
  hgCache = r;
  const s = r.resumo;
  $('#hgResumo').innerHTML = `<div><b>${s.pendentes}</b>pendentes</div><div><b>${s.em_andamento}</b>em andamento</div>
    <div class="${s.leitos_bloqueados ? 'err' : ''}"><b>${s.leitos_bloqueados}</b>leitos aguardando terminal</div><div><b>${minutosTxt(s.maior_espera_min)}</b>maior espera</div>
    <div><b>${s.concluidas_hoje}</b>concluídas hoje</div><div><b>${minutosTxt(s.terminal_liberacao_media_min)}</b>liberação média do leito (30 dias)</div>
    <div><b>${minutosTxt(s.terminal_execucao_media_min)}</b>execução média da terminal</div>`;
  const admin = state.me.papel === 'admin';
  $('#hgList').innerHTML = table([
    ['Local', (t) => `<b>${esc(t.local.nome)}</b><div class="sub">${t.local.tipo === 'leito' ? esc(t.local.unidade ?? 'Leito') : 'Sala'}</div>`],
    ['Tipo', (t) => `${badge(t.tipo)}${t.isolamento ? ` ${badge('isolamento')}` : ''}<div class="sub">${t.origem === 'alta' ? 'na alta' : t.origem === 'rotina' ? 'rotina do dia' : 'pedida'}</div>`],
    ['Pedido', (t) => `${dataHora(t.pedido.em)}<div class="sub">há ${minutosTxt(t.minutos_desde_pedido)}${t.proxima_reserva ? ` · próxima reserva ${dataHora(t.proxima_reserva)}` : ''}</div>`],
    ['Situação', (t) => `${badge(t.situacao)}${t.inicio ? `<div class="sub">início ${hhmm(t.inicio.em)} · ${esc(t.inicio.por)}</div>` : ''}${t.conclusao ? `<div class="sub">${t.situacao === 'cancelada' ? esc(t.motivo_cancelamento ?? '') : `${hhmm(t.conclusao.em)} · ${minutosTxt(t.minutos_execucao)} de execução`}</div>` : ''}`],
    ['', (t) => `<div class="actions">${t.situacao === 'pendente' ? `<button class="sm" data-hg-ini="${t.id}">Iniciar</button>` : ''}
      ${t.situacao === 'em_andamento' ? `<button class="sm primary" data-hg-fim="${t.id}">Concluir</button>` : ''}
      ${admin && ['pendente', 'em_andamento'].includes(t.situacao) ? `<button class="sm" data-hg-can="${t.id}">Cancelar</button>` : ''}</div>`],
  ], r.limpezas);
  const achar = (id) => r.limpezas.find((t) => t.id === id);
  document.querySelectorAll('#hgList [data-hg-ini]').forEach((b) => b.onclick = run(async () => {
    await api('POST', `/cleaning/${b.dataset.hgIni}/start`, {}); toast('Limpeza iniciada'); loadCleaning();
  }));
  document.querySelectorAll('#hgList [data-hg-fim]').forEach((b) => b.onclick = run(async () => {
    const t = achar(b.dataset.hgFim);
    const html = `<p class="muted small">Marque o que foi feito. ${t.tipo === 'terminal' && t.local.tipo === 'leito' ? 'Ao concluir, o leito fica livre para internação.' : ''}</p>
      <div class="hg-check">${t.checklist_itens.map((i) => `<label><input type="checkbox" name="item" value="${i}">${HG_ITEM[i] ?? i}</label>`).join('')}</div>`;
    const p = ask(`Concluir limpeza ${t.tipo} — ${t.local.nome}`, html, [{ name: 'observacao', label: 'Observação (produto, intercorrência)' }]);
    let marcados = [];
    document.querySelectorAll('#modalBody [name=item]').forEach((x) => x.onchange = () => {
      marcados = [...document.querySelectorAll('#modalBody [name=item]:checked')].map((y) => y.value); });
    const f = await p;
    if (!f) return;
    await api('POST', `/cleaning/${t.id}/finish`, { checklist: marcados, observacao: f.observacao || undefined });
    toast(t.tipo === 'terminal' && t.local.tipo === 'leito' ? `Leito ${t.local.nome} liberado` : 'Limpeza concluída'); loadCleaning();
  }));
  document.querySelectorAll('#hgList [data-hg-can]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Cancelar limpeza', '<p class="muted small">Cancelar uma terminal libera o leito sem limpeza registrada.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/cleaning/${b.dataset.hgCan}/cancel`, f); toast('Limpeza cancelada'); loadCleaning();
  }));
});
let hgCache = null;
$('#hgSituacao').onchange = () => loadCleaning();
$('#hgRefresh').onclick = () => loadCleaning();
$('#hgRotina').onclick = run(async () => {
  const x = await api('POST', '/cleaning/routine', {});
  toast(x.criadas ? `${x.criadas} limpeza(s) concorrente(s) criada(s)` : 'Todos os leitos ocupados já têm a concorrente de hoje'); loadCleaning();
});
$('#hgNova').onclick = run(async () => {
  const r = hgCache ?? await api('GET', '/cleaning');
  const locais = [...r.leitos.map((l) => [`leito:${l.id}`, `Leito ${l.nome}${l.unidade ? ` — ${l.unidade}` : ''}`]), ...r.salas.map((x) => [`sala:${x.id}`, `Sala ${x.nome}`])];
  const f = await ask('Pedir limpeza', '', [{ name: 'local', label: 'Local', options: locais },
    { name: 'tipo', label: 'Tipo', options: [['terminal', 'Terminal'], ['concorrente', 'Concorrente']] },
    { name: 'isolamento', label: 'Isolamento/precaução?', options: [['nao', 'Não'], ['sim', 'Sim']] }, { name: 'observacao', label: 'Observação' }]);
  if (!f) return;
  const [tipoLocal, id] = f.local.split(':');
  await api('POST', '/cleaning', { [tipoLocal === 'leito' ? 'leito_id' : 'sala_id']: id, tipo: f.tipo, isolamento: f.isolamento === 'sim', observacao: f.observacao || undefined });
  toast('Limpeza pedida'); loadCleaning();
});

// ------------------------------------------------------------------ Prescrição de quimioterapia
const QT_UN = { 'mg/m2': 'mg/m²', 'mg/kg': 'mg/kg', mg: 'mg', AUC: 'AUC', 'UI/m2': 'UI/m²' };
const num = (n, d = 1) => (n == null ? '—' : Number(n).toLocaleString('pt-BR', { maximumFractionDigits: d }));
const qtPode = () => ['farmacia', 'admin'].includes(state.me?.papel);
const qtAlertas = (a) => (a?.length ? `<ul class="qt-alertas">${a.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
const qtItens = (itens) => table([
  ['Droga', (i) => `<b>${esc(i.droga)}</b><div class="sub">${num(i.dose_ref, 3)} ${QT_UN[i.unidade]} · ${esc(i.via)} · ${esc(i.dias)}</div>`],
  ['Calculada', (i) => `${num(i.calculada)} ${i.unidade_final}`],
  ['Redução', (i) => (i.reducao_pct ? `${num(i.reducao_pct)}%` : '—')],
  ['Dose', (i) => `<span class="qt-dose">${num(i.final)} ${i.unidade_final}</span>${i.limitada ? '<div class="sub ps-alerta">limitada à dose máxima</div>' : ''}`],
  ['Cumulativa', (i) => (i.cumulativa_mg_m2 != null ? `${num(i.cumulativa_mg_m2)} mg/m²${i.limite_cumulativo_mg_m2 ? `<div class="sub">limite ${num(i.limite_cumulativo_mg_m2)}</div>` : ''}` : '—')],
  ['Infusão', (i) => esc(i.infusao ?? '')],
], itens);
let qtCache = null;
const loadChemo = run(async () => {
  const r = qtCache = await api('GET', `/chemo?dias=${$('#qtDias').value}`);
  const s = r.resumo;
  $('#qtResumo').innerHTML = `<div class="${s.aguardando_prescricao ? 'err' : ''}"><b>${s.aguardando_prescricao}</b>infusões sem prescrição (${r.horizonte_dias} d)</div>
    <div class="${s.aguardando_validacao ? 'err' : ''}"><b>${s.aguardando_validacao}</b>aguardando a farmácia</div><div><b>${s.com_alerta}</b>com alerta</div>
    <div><b>${s.validadas_30_dias}</b>validadas (30 d)</div><div><b>${s.devolvidas_30_dias}</b>devolvidas (30 d)</div>
    <div><b>${s.tempo_medio_validacao_min ?? '—'}${s.tempo_medio_validacao_min != null ? ' min' : ''}</b>tempo médio até validar</div>`;
  $('#qtSem').innerHTML = table([
    ['Infusão', (a) => `<b>${esc(a.atendimento)}</b><div class="sub">${dataHora(a.inicio)}${a.ciclo ? ` · ciclo ${a.ciclo}` : ''}</div>`],
    ['Paciente', (a) => esc(a.paciente)], ['Protocolo', (a) => esc(a.protocolo)],
    ['', (a) => `<button class="sm primary" data-qt-presc="${esc(a.atendimento)}">Prescrever</button>`],
  ], r.sem_prescricao);
  $('#qtLista').innerHTML = table([
    ['Prescrição', (q) => `<b>${esc(q.codigo)}</b><div class="sub">${dataHora(q.prescrita.em)} · ${esc(q.prescritor)}</div>`],
    ['Paciente', (q) => `${esc(q.paciente.nome)}<div class="sub">${esc(q.atendimento.protocolo)} · ${dataHora(q.atendimento.inicio)}</div>`],
    ['Protocolo', (q) => `${esc(q.protocolo.codigo)} · ciclo ${q.ciclo}<div class="sub">${num(q.peso)} kg · ${num(q.altura)} cm · SC ${num(q.sc, 2)} m²${q.clcr != null ? ` · ClCr ${num(q.clcr)}` : ''}</div>`],
    ['Alertas', (q) => (q.alertas.length ? `<span class="ps-alerta">${q.alertas.length} alerta(s)</span>` : '—')],
    ['Situação', (q) => badge(q.situacao)],
    ['', (q) => `<button class="sm ${q.situacao === 'prescrita' && qtPode() ? 'primary' : ''}" data-qt-det="${q.id}">${q.situacao === 'prescrita' && qtPode() ? 'Conferir' : 'Detalhes'}</button>`],
  ], r.prescricoes);
  document.querySelectorAll('#tab-quimio [data-qt-presc]').forEach((b) => b.onclick = run(() => qtPrescrever(b.dataset.qtPresc)));
  document.querySelectorAll('#tab-quimio [data-qt-det]').forEach((b) => b.onclick = run(() => qtDetalhe(b.dataset.qtDet)));
});
async function qtDetalhe(id) {
  const q = await api('GET', `/chemo/prescriptions/${id}`);
  $('#qtDet').hidden = false;
  $('#qtDet').innerHTML = `<h3>${esc(q.codigo)} · ${esc(q.paciente.nome)} ${badge(q.situacao)}</h3>
    <p class="muted small">${esc(q.protocolo.codigo)} (${esc(q.protocolo.nome)}) · ciclo ${q.ciclo} · infusão ${esc(q.atendimento.protocolo)} em ${dataHora(q.atendimento.inicio)} · prescritor ${esc(q.prescritor)}<br>
      ${num(q.peso)} kg · ${num(q.altura)} cm · ${q.sexo === 'F' ? 'feminino' : 'masculino'} · ${q.idade} anos · SC ${num(q.sc, 2)} m²${q.sc_limitada ? ` (real ${num(q.sc_real, 2)})` : ''}
      ${q.creatinina != null ? ` · creatinina ${num(q.creatinina, 2)} · ClCr ${num(q.clcr)} mL/min` : ''} · registrada por ${esc(q.prescrita.por)}</p>
    ${qtAlertas(q.alertas)}${q.ciencia_cumulativa ? `<p class="small"><b>Ciência do médico (cumulativa):</b> ${esc(q.ciencia_cumulativa)}</p>` : ''}
    ${qtItens(q.itens)}
    ${q.validacao ? `<p class="small">Validada por ${esc(q.validacao.por)} em ${dataHora(q.validacao.em)}</p>` : ''}
    ${q.devolucao ? `<p class="small ps-alerta">Devolvida por ${esc(q.devolucao.por)}: ${esc(q.devolucao.motivo)}</p>` : ''}
    ${q.suspensao ? `<p class="small ps-alerta">Suspensa por ${esc(q.suspensao.por)}: ${esc(q.suspensao.motivo)}</p>` : ''}
    <div class="actions">${q.situacao === 'prescrita' && qtPode() ? `<button class="primary" id="qtValidar">Validar (dupla checagem)</button><button id="qtDevolver">Devolver ao médico</button>` : ''}
      ${['prescrita', 'validada'].includes(q.situacao) ? '<button id="qtSuspender">Suspender</button>' : ''}</div>`;
  const fim = async (msg, err) => { toast(msg, err); await loadChemo(); qtDetalhe(id); };
  if ($('#qtValidar')) $('#qtValidar').onclick = run(async () => {
    const f = await ask(`Validar ${q.codigo}`, `<p class="small">Confira peso, altura, SC, função renal e cada dose. Ao validar, a infusão ${esc(q.atendimento.protocolo)} fica com a validação farmacêutica feita.</p>`, []);
    if (!f) return;
    await api('POST', `/chemo/prescriptions/${id}/validate`, {}); fim('Prescrição validada');
  });
  if ($('#qtDevolver')) $('#qtDevolver').onclick = run(async () => {
    const f = await ask(`Devolver ${q.codigo}`, '', [{ name: 'motivo', label: 'Motivo (o que o médico precisa corrigir)', required: true }]);
    if (!f) return;
    await api('POST', `/chemo/prescriptions/${id}/return`, f); fim('Prescrição devolvida', true);
  });
  if ($('#qtSuspender')) $('#qtSuspender').onclick = run(async () => {
    const f = await ask(`Suspender ${q.codigo}`, '<p class="muted small">A infusão volta a aguardar prescrição e validação.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/chemo/prescriptions/${id}/suspend`, f); fim('Prescrição suspensa', true);
  });
  $('#qtDet').scrollIntoView({ behavior: 'smooth' });
}
async function qtPrescrever(atendimento) {
  const medicos = (state.catalog?.profissionais ?? []).filter((p) => p.categoria === 'medico');
  const f = await ask('Nova prescrição de quimioterapia', '<p class="muted small">Dados do dia da infusão. Na próxima tela você confere as doses calculadas, aplica reduções e confirma.</p>', [
    { name: 'atendimento', label: 'Protocolo da infusão (ONC-…)', required: true, value: atendimento ?? '' },
    { name: 'profissional_id', label: 'Médico prescritor', options: medicos.map((m) => [m.id, m.nome]) },
    { name: 'peso', label: 'Peso (kg)', type: 'number', step: '0.1', required: true }, { name: 'altura', label: 'Altura (cm)', type: 'number', step: '0.1', required: true },
    { name: 'sexo', label: 'Sexo', options: [['F', 'Feminino'], ['M', 'Masculino']] }, { name: 'idade', label: 'Idade (vazio = pela data de nascimento)', type: 'number', step: '1' },
    { name: 'creatinina', label: 'Creatinina (mg/dL), obrigatória para AUC', type: 'number', step: '0.01' },
    { name: 'limitar_sc', label: 'Superfície corporal', options: [['nao', 'Real'], ['sim', 'Limitar a 2,0 m²']] },
    { name: 'ciclo', label: 'Ciclo (vazio = do agendamento)', type: 'number', step: '1' }]);
  if (!f) return;
  const n = (x) => (x === '' ? undefined : Number(String(x).replace(',', '.')));
  const base = { atendimento: f.atendimento, profissional_id: f.profissional_id, peso: n(f.peso), altura: n(f.altura), sexo: f.sexo, idade: n(f.idade),
                 creatinina: n(f.creatinina), limitar_sc: f.limitar_sc === 'sim', ciclo: n(f.ciclo) };
  let calc = await api('POST', '/chemo/calculate', base);
  const g = await ask(`${calc.protocolo.codigo} · ${calc.paciente.nome}`, `<p class="small">SC ${num(calc.sc, 2)} m²${calc.sc_limitada ? ` (real ${num(calc.sc_real, 2)})` : ''}${calc.clcr != null ? ` · ClCr ${num(calc.clcr)} mL/min` : ''} · ${calc.idade} anos</p>
    ${Object.keys(calc.laboratorio ?? {}).length ? `<p class="muted small">Laboratório (7 dias): ${Object.values(calc.laboratorio).map((l) => `${esc(l.nome)} ${Number(l.valor).toLocaleString('pt-BR')} ${esc(l.unidade)}${l.sinal !== 'normal' ? ' ⚠' : ''}`).join(' · ')}${calc.creatinina_do_laboratorio ? ' (creatinina usada no cálculo)' : ''}</p>` : ''}
    ${qtAlertas(calc.alertas)}${qtItens(calc.itens)}<p class="muted small">Para reduzir uma dose, informe a porcentagem abaixo.</p>`,
    [...calc.itens.map((i) => ({ name: `red_${i.protocolo_droga_id}`, label: `Redução de ${i.droga} (%)`, type: 'number', step: '1' })),
     ...(calc.passou_cumulativa ? [{ name: 'ciencia_cumulativa', label: 'Ciência do médico sobre a dose cumulativa (justificativa)', required: true }] : []),
     { name: 'observacao', label: 'Observação' }]);
  if (!g) return;
  const reducoes = Object.fromEntries(calc.itens.map((i) => [i.protocolo_droga_id, n(g[`red_${i.protocolo_droga_id}`])]).filter(([, v]) => v));
  const q = await api('POST', '/chemo/prescriptions', { ...base, reducoes, ciencia_cumulativa: g.ciencia_cumulativa || undefined, observacao: g.observacao || undefined });
  toast(`Prescrição ${q.codigo} registrada: aguardando a farmácia`); await loadChemo(); qtDetalhe(q.id);
}
async function qtProtocolos() {
  const { protocolos } = await api('GET', '/chemo/protocols');
  const pode = qtPode();
  $('#qtDet').hidden = false;
  $('#qtDet').innerHTML = `<h3>Protocolos e doses de referência</h3><p class="muted small">${pode ? 'A farmácia mantém as drogas, doses, tetos e limites cumulativos.' : 'Só a farmácia altera.'}</p>
    ${protocolos.map((p) => `<h4>${esc(p.codigo)} · ${esc(p.nome)} ${pode ? `<button class="sm" data-qt-add="${p.id}">Incluir droga</button>` : ''}</h4>${table([
      ['Droga', (d) => `<b>${esc(d.droga)}</b>${d.ativo ? '' : ' <span class="muted">(inativa)</span>'}`], ['Dose', (d) => `${num(d.dose, 3)} ${QT_UN[d.unidade]}`],
      ['Via e dias', (d) => `${esc(d.via)} · ${esc(d.dias)}`], ['Teto', (d) => (d.dose_maxima_mg ? `${num(d.dose_maxima_mg)} mg` : '—')],
      ['Cumulativa', (d) => (d.limite_cumulativo_mg_m2 ? `${num(d.limite_cumulativo_mg_m2)} mg/m²` : '—')], ['Infusão', (d) => esc(d.infusao ?? '')],
      ['', (d) => (pode ? `<button class="sm" data-qt-edit="${d.id}">Alterar</button>` : '')],
    ], p.drogas)}`).join('')}`;
  const drogas = protocolos.flatMap((p) => p.drogas);
  document.querySelectorAll('#qtDet [data-qt-add]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Incluir droga no protocolo', '', [{ name: 'droga', label: 'Droga', required: true }, { name: 'dose', label: 'Dose', type: 'number', step: '0.001', required: true },
      { name: 'unidade', label: 'Unidade', options: Object.entries(QT_UN) }, { name: 'via', label: 'Via', options: ['IV', 'VO', 'SC', 'IM', 'IT'].map((v) => [v, v]) },
      { name: 'dias', label: 'Dias do ciclo', value: 'D1' }, { name: 'infusao', label: 'Diluição e tempo' }, { name: 'posicao', label: 'Ordem', type: 'number', step: '1', value: '9' },
      { name: 'dose_maxima_mg', label: 'Dose máxima por aplicação (mg)', type: 'number', step: '0.1' }, { name: 'limite', label: 'Limite cumulativo (mg/m²)', type: 'number', step: '1' }]);
    if (!f) return;
    await api('POST', `/chemo/protocols/${b.dataset.qtAdd}/drugs`, { droga: f.droga, dose: Number(f.dose), unidade: f.unidade, via: f.via, dias: f.dias, infusao: f.infusao || undefined,
      posicao: Number(f.posicao || 1), dose_maxima_mg: f.dose_maxima_mg ? Number(f.dose_maxima_mg) : undefined, limite_cumulativo_mg_m2: f.limite ? Number(f.limite) : undefined });
    toast('Droga incluída'); qtProtocolos();
  }));
  document.querySelectorAll('#qtDet [data-qt-edit]').forEach((b) => b.onclick = run(async () => {
    const d = drogas.find((x) => x.id === b.dataset.qtEdit);
    const p = ask(`Alterar ${d.droga}`, '<p class="muted small">Vale para as próximas prescrições; as já registradas não mudam.</p>', [
      { name: 'dose', label: `Dose (${QT_UN[d.unidade]})`, type: 'number', step: '0.001', value: d.dose },
      { name: 'dose_maxima_mg', label: 'Dose máxima (mg, vazio = sem)', type: 'number', step: '0.1', value: d.dose_maxima_mg ?? '' },
      { name: 'limite', label: 'Limite cumulativo (mg/m², vazio = sem)', type: 'number', step: '1', value: d.limite_cumulativo_mg_m2 ?? '' },
      { name: 'ativo', label: 'Situação', options: [['sim', 'Ativa'], ['nao', 'Inativa']] }]);
    $('#modalBody [name=ativo]').value = d.ativo ? 'sim' : 'nao';
    const f = await p;
    if (!f) return;
    await api('PATCH', `/chemo/protocol-drugs/${d.id}`, { dose: Number(f.dose), dose_maxima_mg: f.dose_maxima_mg ? Number(f.dose_maxima_mg) : null,
      limite_cumulativo_mg_m2: f.limite ? Number(f.limite) : null, ativo: f.ativo === 'sim' });
    toast('Droga alterada'); qtProtocolos();
  }));
  $('#qtDet').scrollIntoView({ behavior: 'smooth' });
}
$('#qtRefresh').onclick = () => loadChemo();
$('#qtDias').onchange = () => loadChemo();
$('#qtNova').onclick = run(() => qtPrescrever());
$('#qtProtocolos').onclick = run(() => qtProtocolos());

// ------------------------------------------------------------------ Contabilidade
const CT_ORIGEM = { manual: 'manual', contas_pagar_provisao: 'provisão de conta a pagar', contas_pagar_pagamento: 'pagamento de conta a pagar', particular: 'receita particular',
  convenio: 'recebimento de convênio', depreciacao: 'depreciação', retencao_convenio: 'retenção na fonte (convênio)', estorno: 'estorno' };
const ctMoeda = (v) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const ctAdm = () => state.me.papel === 'admin';
const fimMes = (c) => { const [a, m] = c.split('-').map(Number); return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10).split('-').reverse().join('/'); };
const ctState = { contas: [] };
const ctAnaliticas = () => ctState.contas.filter((c) => c.tipo === 'analitica' && c.ativa).map((c) => [c.id, `${c.codigo} · ${c.nome}`]);
const loadAccounting = run(async () => {
  const comp = ($('#ctComp').value ||= today().slice(0, 7));
  const [p, pl] = await Promise.all([api('GET', '/accounting/dashboard'), api('GET', '/accounting/accounts')]);
  ctState.contas = pl.contas;
  $('#ctPlano').hidden = !(ctAdm() && p.plano_vazio);
  $('#ctCompletar').hidden = !(ctAdm() && !p.plano_vazio && p.integracao_sem_conta.length);
  for (const id of ['#ctNovo', '#ctIntegrar', '#ctFechar', '#ctCsv', '#ctPacote']) $(id).hidden = p.plano_vazio;
  $('#ctReabrir').hidden = !ctAdm() || p.plano_vazio; $('#ctNovaConta').hidden = !ctAdm() || p.plano_vazio;
  if (p.plano_vazio) {
    $('#ctResumo').innerHTML = '<div class="warn"><b>Plano vazio</b>carregue o plano de contas padrão (admin)</div>';
    $('#ctConteudo').innerHTML = '<p class="muted small">Sem plano de contas: o admin carrega o plano padrão hospitalar e confere as contas de integração com o operacional.</p>';
    return;
  }
  const pend = Object.entries(p.pendencias).filter(([, v]) => v.fatos || v.estornos);
  const per = p.periodos.find((x) => x.competencia === comp);
  $('#ctResumo').innerHTML = `<div class="${p.integracao_sem_conta.length ? 'err' : ''}"><b>${p.contas}</b>contas no plano${p.integracao_sem_conta.length ? ` · ${p.integracao_sem_conta.length} integração(ões) sem conta` : ''}</div>
    <div class="${pend.length ? 'warn' : ''}"><b>${pend.reduce((s, [, v]) => s + v.fatos + v.estornos, 0)}</b>fatos do operacional a integrar${pend.length ? ` (${pend.map(([k]) => fmtComp(k)).join(', ')})` : ''}</div>
    <div><b>${p.lancamentos_no_mes}</b>lançamentos em ${fmtComp(p.competencia)}</div>
    <div class="${p.resultado_do_mes < 0 ? 'err' : ''}"><b>${ctMoeda(p.resultado_do_mes)}</b>resultado do mês${p.receitas_do_mes ? ` · receitas ${ctMoeda(p.receitas_do_mes)}` : ''}</div>
    <div><b>${ctMoeda(p.disponibilidades)}</b>disponibilidades (caixa e bancos)</div>
    <div class="${p.balancete_fechado ? '' : 'err'}"><b>${p.balancete_fechado ? 'fechado' : 'NÃO fecha'}</b>balancete (débitos × créditos)</div>
    <div class="${per?.situacao === 'fechado' ? '' : 'warn'}"><b>${per?.situacao ?? 'aberto'}</b>competência ${fmtComp(comp)}</div>`;
  const vis = $('#ctVisao').value, alvo = $('#ctConteudo');
  $('#ctCsv').hidden = !CT_CSV[vis];
  if (vis === 'lancamentos') {
    const l = await api('GET', `/accounting/entries?competencia=${comp}${$('#ctOrigem').value ? `&origem=${$('#ctOrigem').value}` : ''}`);
    alvo.innerHTML = l.lancamentos.length ? table([
      ['Lançamento', (e) => `<b>${esc(e.codigo)}</b><div class="sub">${e.data.split('-').reverse().join('/')} · ${esc(CT_ORIGEM[e.origem])}</div>`],
      ['Histórico', (e) => `${esc(e.historico)}${e.motivo_estorno ? `<div class="sub">motivo: ${esc(e.motivo_estorno)}</div>` : ''}`],
      ['Partidas', (e) => e.partidas.map((x) => `<div class="ct-partida"><span>${x.debito ? 'D' : 'C'}</span> ${esc(x.conta.codigo)} ${esc(x.conta.nome)} <b>${ctMoeda(x.debito ?? x.credito)}</b></div>`).join('')],
      ['Valor', (e) => ctMoeda(e.valor)],
      ['Situação', (e) => (e.situacao === 'estornado' ? `<span class="badge b-cancelado">estornado</span><div class="sub">por ${esc(e.estornado_por ?? '')}</div>` : e.estorno_de ? `<span class="sub">estorno de ${esc(e.estorno_de)}</span>` : '<span class="badge b-realizado">lançado</span>')],
      ['', (e) => (e.situacao === 'lancado' && e.origem !== 'estorno' && per?.situacao !== 'fechado' ? `<button class="sm" data-ct-est="${e.id}" data-cod="${esc(e.codigo)}">Estornar</button>` : '')],
    ], l.lancamentos) : '<p class="muted small">Nenhum lançamento na competência.</p>';
    alvo.querySelectorAll('[data-ct-est]').forEach((b) => b.onclick = run(async () => {
      const f = await ask(`Estornar ${b.dataset.cod}`, '<p class="muted small">O estorno é um lançamento inverso com data de hoje; o original fica marcado como estornado.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
      if (!f) return; const r = await api('POST', `/accounting/entries/${b.dataset.ctEst}/reverse`, f); toast(`Estorno ${r.codigo} lançado`); loadAccounting();
    }));
  } else if (vis === 'balancete') {
    const r = await api('GET', `/accounting/reports/trial-balance?de=${comp}&ate=${comp}`);
    alvo.innerHTML = `<p class="small ${r.totais.fechado ? 'muted' : 'ps-alerta'}">Débitos ${ctMoeda(r.totais.debitos)} · créditos ${ctMoeda(r.totais.creditos)} · ${r.totais.fechado ? 'balancete fechado' : 'NÃO fecha'}</p>` + table([
      ['Conta', (c) => `<span class="ct-n${c.nivel}">${c.tipo === 'sintetica' ? '<b>' : ''}${esc(c.codigo)} ${esc(c.nome)}${c.tipo === 'sintetica' ? '</b>' : ''}</span>`],
      ['Saldo anterior', (c) => ctMoeda(c.saldo_anterior)], ['Débitos', (c) => ctMoeda(c.debitos)], ['Créditos', (c) => ctMoeda(c.creditos)],
      ['Saldo atual', (c) => `<b>${ctMoeda(c.saldo_atual)}</b>`],
      ['', (c) => (c.tipo === 'analitica' ? `<button class="sm" data-ct-rz="${c.id}">Razão</button>` : '')],
    ], r.contas);
    alvo.querySelectorAll('[data-ct-rz]').forEach((b) => b.onclick = () => { $('#ctVisao').value = 'razao'; ctState.razao = b.dataset.ctRz; loadAccounting(); });
  } else if (vis === 'razao') {
    const opts = ctState.contas.filter((c) => c.tipo === 'analitica');
    ctState.razao ||= opts[0]?.id;
    alvo.innerHTML = `<div class="toolbar"><select id="ctRzConta">${opts.map((c) => `<option value="${c.id}" ${c.id === ctState.razao ? 'selected' : ''}>${esc(c.codigo)} · ${esc(c.nome)}</option>`).join('')}</select></div><div id="ctRz"></div>`;
    $('#ctRzConta').onchange = (e) => { ctState.razao = e.target.value; loadAccounting(); };
    const r = await api('GET', `/accounting/reports/ledger?conta_id=${ctState.razao}&de=${comp}&ate=${comp}`);
    $('#ctRz').innerHTML = `<p class="small muted">Saldo anterior ${ctMoeda(r.saldo_anterior)} · saldo final <b>${ctMoeda(r.saldo_final)}</b> (natureza ${r.conta.natureza})</p>` + (r.movimentos.length ? table([
      ['Data', (m) => m.data.split('-').reverse().join('/')], ['Lançamento', (m) => esc(m.codigo)], ['Histórico', (m) => `${esc(m.historico)}<div class="sub">${esc(m.origem)}</div>`],
      ['Débito', (m) => (m.debito ? ctMoeda(m.debito) : '')], ['Crédito', (m) => (m.credito ? ctMoeda(m.credito) : '')], ['Saldo', (m) => `<b>${ctMoeda(m.saldo)}</b>`],
    ], r.movimentos) : '<p class="muted small">Sem movimento na competência.</p>');
  } else if (vis === 'dre') {
    const r = await api('GET', `/accounting/reports/income?de=${comp}&ate=${comp}`);
    const bloco = (g) => `<tr class="ct-g"><td>${esc(g.codigo)} ${esc(g.nome)}</td><td>${ctMoeda(g.valor)}</td></tr>` + g.contas.map((c) => `<tr><td class="ct-n4">${esc(c.codigo)} ${esc(c.nome)}</td><td>${ctMoeda(c.valor)}</td></tr>`).join('');
    alvo.innerHTML = `<table class="ct-dre"><tbody>${r.receitas.map(bloco).join('')}<tr class="ct-t"><td>Receita total</td><td>${ctMoeda(r.total_receitas)}</td></tr>
      <tr class="ct-t"><td>Resultado bruto (receitas − custos dos serviços)</td><td>${ctMoeda(r.resultado_bruto)}</td></tr>${r.despesas.map(bloco).join('')}
      <tr class="ct-t"><td>Custos e despesas</td><td>${ctMoeda(r.total_custos_despesas)}</td></tr>
      <tr class="ct-t ${r.resultado < 0 ? 'ps-alerta' : ''}"><td>Resultado do período${r.margem_pct != null ? ` (margem ${num(r.margem_pct)}%)` : ''}</td><td>${ctMoeda(r.resultado)}</td></tr></tbody></table>`;
  } else if (vis === 'balanco') {
    const r = await api('GET', `/accounting/reports/balance-sheet?competencia=${comp}`);
    const col = (t, g, extra = '') => `<div><h3 class="mn-h">${t} · ${ctMoeda(g.total)}</h3><table class="ct-dre"><tbody>${g.contas.map((c) => `<tr class="${c.nivel < 3 ? 'ct-g' : ''}"><td class="ct-n${c.nivel}">${esc(c.codigo)} ${esc(c.nome)}</td><td>${ctMoeda(c.saldo)}</td></tr>`).join('')}${extra}</tbody></table></div>`;
    alvo.innerHTML = `<p class="small ${r.fechado ? 'muted' : 'ps-alerta'}">Posição em ${r.ate.split('-').reverse().join('/')} · ativo ${ctMoeda(r.ativo.total)} · passivo + PL ${ctMoeda(r.passivo_mais_pl)} · ${r.fechado ? 'fechado' : 'NÃO fecha'}</p>
      <div class="ct-bp">${col('Ativo', r.ativo)}${col('Passivo', r.passivo)}${col('Patrimônio líquido', r.patrimonio_liquido, `<tr><td class="ct-n3">Resultado do exercício (receitas − despesas)</td><td>${ctMoeda(r.patrimonio_liquido.resultado_do_exercicio)}</td></tr>`)}</div>`;
  } else if (vis === 'plano') {
    alvo.innerHTML = `<h3 class="mn-h">Contas de integração com o operacional</h3>` + table([
      ['Fato', (i) => esc(i.nome)], ['Conta', (i) => (i.conta ? `${esc(i.conta.codigo)} · ${esc(i.conta.nome)}` : '<span class="ps-alerta">sem conta</span>')],
      ['', (i) => (ctAdm() ? `<button class="sm" data-ct-int="${i.chave}">Trocar</button>` : '')],
    ], pl.integracao) + '<h3 class="mn-h">Plano de contas</h3>' + table([
      ['Conta', (c) => `<span class="ct-n${c.nivel}">${c.tipo === 'sintetica' ? '<b>' : ''}${esc(c.codigo)} ${esc(c.nome)}${c.tipo === 'sintetica' ? '</b>' : ''}</span>`],
      ['Tipo', (c) => `${c.tipo}<div class="sub">${c.natureza}${c.redutora ? ' · redutora' : ''}</div>`], ['Integração', (c) => esc(c.integracao_nome ?? '')],
      ['Situação', (c) => (c.ativa ? 'ativa' : '<span class="muted">inativa</span>')],
      ['', (c) => (ctAdm() ? `<button class="sm" data-ct-ed="${c.id}" data-nome="${esc(c.nome)}">Renomear</button><button class="sm" data-ct-at="${c.id}" data-ativa="${c.ativa}">${c.ativa ? 'Inativar' : 'Reativar'}</button>` : '')],
    ], pl.contas);
    alvo.querySelectorAll('[data-ct-int]').forEach((b) => b.onclick = run(async () => {
      const f = await ask('Conta de integração', '', [{ name: 'conta_id', label: 'Conta analítica', options: ctAnaliticas() }]); if (!f) return;
      await api('PUT', '/accounting/integration', { chave: b.dataset.ctInt, conta_id: f.conta_id }); toast('Integração atualizada'); loadAccounting();
    }));
    alvo.querySelectorAll('[data-ct-ed]').forEach((b) => b.onclick = run(async () => {
      const f = await ask('Renomear conta', '', [{ name: 'nome', label: 'Nome', required: true, value: b.dataset.nome }]); if (!f) return;
      await api('PATCH', `/accounting/accounts/${b.dataset.ctEd}`, f); toast('Conta renomeada'); loadAccounting();
    }));
    alvo.querySelectorAll('[data-ct-at]').forEach((b) => b.onclick = run(async () => {
      await api('PATCH', `/accounting/accounts/${b.dataset.ctAt}`, { ativa: b.dataset.ativa !== 'true' }); toast(b.dataset.ativa === 'true' ? 'Conta inativada' : 'Conta reativada'); loadAccounting();
    }));
  } else if (vis === 'retencoes') {
    // ano até a competência escolhida: o informe de rendimentos e a compensação são anuais
    const r = await api('GET', `/accounting/reports/withholdings?de=${comp.slice(0, 4)}-01&ate=${comp}`);
    const t = r.total;
    alvo.innerHTML = `<p class="small muted">Impostos retidos na fonte pelos convênios nos repasses conciliados no banco, de ${fmtComp(r.periodo.de)} a ${fmtComp(r.periodo.ate)}.
        Confira com o informe de rendimentos de cada fonte pagadora e compense na apuração.</p>
      <div class="toolbar"><button class="sm" data-ct-csv="convenio">Baixar planilha por convênio</button><button class="sm" data-ct-csv="creditos">Baixar planilha dos créditos</button></div>
      <div class="ld-resumo"><div><b>${ctMoeda(t.total_retido)}</b>retido em ${t.creditos} crédito(s)</div><div><b>${ctMoeda(t.ir)}</b>IR</div>
        <div><b>${ctMoeda(t.pis_cofins_csll)}</b>PIS/COFINS/CSLL</div><div><b>${ctMoeda(t.iss)}</b>ISS</div><div><b>${ctMoeda(t.outras)}</b>outras</div>
        <div><b>${ctMoeda(t.bruto)}</b>bruto · líquido ${ctMoeda(t.liquido)}</div></div>` + (r.creditos.length ? `<h3 class="mn-h">Por competência e convênio</h3>` + table([
      ['Competência', (g) => `<b>${fmtComp(g.competencia)}</b>`], ['Convênio', (g) => `${esc(g.convenio.nome)}${g.convenio.registro_ans ? `<div class="sub">registro ANS ${esc(g.convenio.registro_ans)}</div>` : ''}`],
      ['Bruto', (g) => `${ctMoeda(g.bruto)}<div class="sub">${g.creditos} crédito(s)</div>`], ['IR', (g) => ctMoeda(g.ir)], ['PIS/COFINS/CSLL', (g) => ctMoeda(g.pis_cofins_csll)],
      ['ISS', (g) => ctMoeda(g.iss)], ['Outras', (g) => ctMoeda(g.outras)], ['Total retido', (g) => `<b>${ctMoeda(g.total_retido)}</b>`], ['Líquido', (g) => ctMoeda(g.liquido)],
    ], r.por_competencia_convenio) + `<h3 class="mn-h">Créditos</h3>` + table([
      ['Data', (c) => c.data.split('-').reverse().join('/')], ['Convênio', (c) => `${esc(c.convenio)}<div class="sub">demonstrativos ${esc(c.demonstrativos)} · ${esc(c.conta)}</div>`],
      ['Bruto', (c) => ctMoeda(c.bruto)], ['Retido', (c) => `<b>${ctMoeda(c.total_retido)}</b><div class="sub">${[['IR', c.ir], ['PCC', c.pis_cofins_csll], ['ISS', c.iss], ['outras', c.outras]].filter(([, v]) => v).map(([n, v]) => `${n} ${ctMoeda(v)}`).join(' · ')}</div>`],
      ['Líquido', (c) => ctMoeda(c.liquido)],
    ], r.creditos) : '<p class="muted small">Nenhum repasse conciliado com retenção no período. Na aba Banco, ao conciliar um crédito líquido de convênio, informe as retenções.</p>');
    alvo.querySelectorAll('[data-ct-csv]').forEach((b) => b.onclick = run(() => baixarCsv(`/accounting/reports/withholdings.csv?de=${r.periodo.de}&ate=${r.periodo.ate}&nivel=${b.dataset.ctCsv}`)));
  } else if (vis === 'banco') {
    const r = await api('GET', `/accounting/reports/bank-reconciliation?competencia=${comp}`);
    const d = r.diferenca;
    alvo.innerHTML = `<p class="small muted">Saldo do extrato de todas as contas bancárias contra a conta contábil ${esc(r.conta_contabil.codigo)} · ${esc(r.conta_contabil.nome)}.
        A lista mostra o que explica a diferença do mês (valor = extrato − contabilidade).</p>
      <div class="ld-resumo"><div><b>${ctMoeda(r.extrato.saldo_final)}</b>extrato em ${fimMes(comp)}</div><div><b>${ctMoeda(r.contabil.saldo_final)}</b>contabilidade em ${fimMes(comp)}</div>
        <div class="${r.conferido ? '' : 'err'}"><b>${r.conferido ? 'confere' : ctMoeda(d.final)}</b>diferença no fim do mês</div>
        <div class="${Math.abs(d.inicial) < 0.005 ? '' : 'warn'}"><b>${ctMoeda(d.inicial)}</b>diferença que vem de antes</div>
        <div class="${Math.abs(d.do_mes) < 0.005 ? '' : 'warn'}"><b>${ctMoeda(d.do_mes)}</b>diferença do mês (${r.itens.length} item(ns))</div></div>`
      + table([['', (x) => `<b>${esc(x.nome)}</b>`], ['Extrato', (x) => ctMoeda(x.e)], ['Contabilidade', (x) => ctMoeda(x.c)], ['Diferença', (x) => (x.d === null ? '' : `<b>${ctMoeda(x.d)}</b>`)]], [
          { nome: 'Saldo inicial', e: r.extrato.saldo_inicial, c: r.contabil.saldo_inicial, d: d.inicial },
          { nome: 'Entradas / débitos', e: r.extrato.entradas, c: r.contabil.debitos, d: null }, { nome: 'Saídas / créditos', e: r.extrato.saidas, c: r.contabil.creditos, d: null },
          { nome: 'Saldo final', e: r.extrato.saldo_final, c: r.contabil.saldo_final, d: d.final }])
      + (r.extrato.contas.length > 1 ? `<p class="small muted">${r.extrato.contas.map((c) => `${esc(c.apelido)}: ${ctMoeda(c.saldo_final)}${c.extrato_ate ? ` (extrato até ${c.extrato_ate.split('-').reverse().join('/')})` : ' (sem extrato)'}`).join(' · ')}</p>` : '')
      + (r.por_tipo.length ? `<h3 class="mn-h">O que explica a diferença do mês</h3><p class="small">${r.por_tipo.map((t) => `${esc(t.tipo_nome)}: ${t.quantidade} · <b>${ctMoeda(t.valor)}</b>`).join(' &nbsp;·&nbsp; ')}</p>` + table([
          ['Data', (i) => i.data.split('-').reverse().join('/')], ['Motivo', (i) => `<b>${esc(i.tipo_nome)}</b>${i.conta ? `<div class="sub">${esc(i.conta)}</div>` : ''}`],
          ['Descrição', (i) => esc(i.descricao)], ['Extrato', (i) => (i.extrato === null ? '—' : ctMoeda(i.extrato))], ['Contabilidade', (i) => (i.contabil === null ? '—' : ctMoeda(i.contabil))],
          ['Diferença', (i) => `<b>${ctMoeda(i.valor)}</b>`]], r.itens)
        : `<p class="muted small">${Math.abs(d.do_mes) < 0.005 ? 'O movimento do mês no extrato e na contabilidade é o mesmo.' : ''}</p>`);
  } else {
    const r = await api('GET', '/accounting/periods');
    alvo.innerHTML = r.periodos.length ? table([
      ['Competência', (x) => `<b>${fmtComp(x.competencia)}</b>`], ['Lançamentos', (x) => x.lancamentos],
      ['Situação', (x) => `<span class="badge b-${x.situacao === 'fechado' ? 'realizado' : x.situacao === 'reaberto' ? 'pendente' : 'agendado'}">${x.situacao}</span>
        ${x.fechado_em ? `<div class="sub">fechada ${dataHora(x.fechado_em)} · ${esc(x.fechado_por)}</div>` : ''}${x.motivo_reabertura ? `<div class="sub">reaberta ${dataHora(x.reaberto_em)}: ${esc(x.motivo_reabertura)}</div>` : ''}`],
    ], r.periodos) : '<p class="muted small">Nenhuma competência com lançamentos.</p>';
  }
});
$('#ctRefresh').onclick = loadAccounting;
// planilha da visão atual (ADR-072): o diário respeita o filtro de origem; o razão, a conta escolhida
const CT_CSV = {
  lancamentos: (c) => `/accounting/entries.csv?competencia=${c}${$('#ctOrigem').value ? `&origem=${$('#ctOrigem').value}` : ''}`,
  balancete: (c) => `/accounting/reports/trial-balance.csv?de=${c}&ate=${c}`,
  razao: (c) => (ctState.razao ? `/accounting/reports/ledger.csv?conta_id=${ctState.razao}&de=${c}&ate=${c}` : null),
  dre: (c) => `/accounting/reports/income.csv?de=${c}&ate=${c}`,
  balanco: (c) => `/accounting/reports/balance-sheet.csv?competencia=${c}`,
  banco: (c) => `/accounting/reports/bank-reconciliation.csv?competencia=${c}`,
};
$('#ctCsv').onclick = run(async () => {
  const url = CT_CSV[$('#ctVisao').value]?.($('#ctComp').value);
  if (!url) return toast('Escolha a conta do razão');
  await baixarCsv(url);
});
// pacote do contador (ADR-079): as planilhas da competência num ZIP, com o LEIAME das pendências
$('#ctPacote').onclick = run(async () => {
  const comp = $('#ctComp').value || today().slice(0, 7);
  const r = await baixarArquivo(`/accounting/package.zip?competencia=${comp}`, `ligasystem-contador-${comp}.zip`);
  const av = Number(r.headers.get('x-avisos') ?? 0);
  toast(`Pacote de ${fmtComp(comp)} baixado: ${r.headers.get('x-total-arquivos')} arquivo(s)${av ? ` · ${av} aviso(s) no LEIAME` : ''}`, av > 0);
});
$('#ctComp').onchange = loadAccounting; $('#ctVisao').onchange = () => { $('#ctOrigem').hidden = $('#ctVisao').value !== 'lancamentos'; loadAccounting(); }; $('#ctOrigem').onchange = loadAccounting;
$('#ctCompletar').onclick = run(async () => {
  const r = await api('POST', '/accounting/accounts/default/complete', {});
  toast(r.criadas.length || r.integracoes_ligadas.length ? `Plano completado: ${r.criadas.length} conta(s) criada(s), ${r.integracoes_ligadas.length} integração(ões) ligada(s)` : 'O plano já tem as contas do padrão');
  loadAccounting();
});
$('#ctPlano').onclick = run(async () => { const r = await api('POST', '/accounting/accounts/default', {}); toast(`Plano padrão carregado: ${r.contas.length} contas`); loadAccounting(); });
$('#ctNovaConta').onclick = run(async () => {
  const f = await ask('Nova conta', '<p class="muted small">O código segue o pai (ex.: 1.1.01.003 abaixo de 1.1.01). A natureza vem do pai; só a analítica recebe lançamentos.</p>', [
    { name: 'codigo', label: 'Código', required: true }, { name: 'nome', label: 'Nome', required: true }, { name: 'tipo', label: 'Tipo', options: [['analitica', 'Analítica'], ['sintetica', 'Sintética']] }]);
  if (!f) return; const r = await api('POST', '/accounting/accounts', f); toast(`Conta ${r.codigo} criada`); loadAccounting();
});
$('#ctNovo').onclick = run(async () => {
  const contas = ctAnaliticas(), campos = [{ name: 'data', label: 'Data', type: 'date', required: true, value: today() }, { name: 'historico', label: 'Histórico', required: true }];
  for (let i = 1; i <= 4; i++) campos.push({ name: `c${i}`, label: `Partida ${i}: conta${i > 2 ? ' (opcional)' : ''}`, options: [['', '—'], ...contas] },
    { name: `t${i}`, label: 'Débito ou crédito', options: [['D', 'Débito'], ['C', 'Crédito']], value: i === 1 ? 'D' : 'C' }, { name: `v${i}`, label: 'Valor (R$)', type: 'number', step: '0.01' });
  const f = await ask('Novo lançamento', '<p class="muted small">Partidas dobradas: a soma dos débitos é igual à dos créditos. Use contas analíticas.</p>', campos);
  if (!f) return;
  const partidas = [1, 2, 3, 4].filter((i) => f[`c${i}`] && f[`v${i}`]).map((i) => ({ conta_id: f[`c${i}`], [f[`t${i}`] === 'D' ? 'debito' : 'credito']: Number(String(f[`v${i}`]).replace(',', '.')) }));
  const r = await api('POST', '/accounting/entries', { data: f.data, historico: f.historico, partidas }); toast(`Lançamento ${r.codigo} gravado`); loadAccounting();
});
$('#ctIntegrar').onclick = run(async () => {
  const comp = $('#ctComp').value, p = await api('GET', `/accounting/integration/preview?competencia=${comp}`);
  if (!p.pendentes && !p.a_estornar) return toast(`Nada a integrar em ${fmtComp(comp)}`);
  const lin = Object.entries(p.por_origem).map(([o, v]) => `<li>${esc(CT_ORIGEM[o])}: ${v.quantidade} · ${ctMoeda(v.valor)}</li>`).join('') + (p.a_estornar ? `<li>${p.a_estornar} estorno(s): ${p.estornos.map((e) => esc(`${e.codigo} (${e.motivo})`)).join(', ')}</li>` : '');
  const f = await ask(`Integrar ${fmtComp(comp)}`, `<p class="muted small">Lançamentos automáticos a partir de contas a pagar, receitas particulares, recebimentos de convênio e depreciação:</p><ul>${lin}</ul>`, []);
  if (!f) return; const r = await api('POST', '/accounting/integration/run', { competencia: comp });
  toast(`${r.lancamentos} lançamento(s)${r.estornados.length ? ` e ${r.estornados.length} estorno(s)` : ''} gerados`); loadAccounting();
});
$('#ctFechar').onclick = run(async () => {
  const comp = $('#ctComp').value;
  if (!(await ask(`Fechar ${fmtComp(comp)}`, '<p class="muted small">Com a competência fechada, nenhum lançamento, estorno ou integração entra nela; só o admin reabre, com motivo.</p>', []))) return;
  const r = await api('POST', '/accounting/periods/close', { competencia: comp }); toast(`Competência ${fmtComp(r.competencia)} fechada`); loadAccounting();
});
$('#ctReabrir').onclick = run(async () => {
  const comp = $('#ctComp').value, f = await ask(`Reabrir ${fmtComp(comp)}`, '', [{ name: 'motivo', label: 'Motivo da reabertura', required: true }]); if (!f) return;
  await api('POST', '/accounting/periods/reopen', { competencia: comp, motivo: f.motivo }); toast('Competência reaberta'); loadAccounting();
});

// ------------------------------------------------------------------ SUS AIH
const AI_SAIDA = { 11: 'Alta curado', 12: 'Alta melhorado', 14: 'Alta a pedido', 15: 'Alta com previsão de retorno', 16: 'Alta por evasão', 18: 'Alta por outros motivos',
  31: 'Transferência para outro estabelecimento', 41: 'Óbito com DO pelo médico assistente', 42: 'Óbito com DO pelo IML', 43: 'Óbito com DO pelo SVO' };
const AI_SIT = { solicitada: 'laudo solicitado', autorizada: 'autorizada', negada: 'negada', internado: 'internado', alta: 'alta (aguarda lote)', apresentada: 'apresentada',
  aprovada: 'aprovada', rejeitada: 'rejeitada', cancelada: 'cancelada' };
const aiData = (d) => (d ? d.split('-').reverse().join('/') : '—');
const aiRec = () => ['admin', 'recepcao'].includes(state.me.papel);
const aiAvisos = (r, ok) => toast(r.avisos?.length ? [ok, ...r.avisos].join(' · ') : ok, !!r.avisos?.length);
const aiMoeda = (v) => Number(v ?? 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const loadAih = run(async () => {
  $('#aiNovo').hidden = !aiRec(); $('#aiLote').hidden = !isFat();
  const [p, l, lt] = await Promise.all([api('GET', '/aih/dashboard'), api('GET', `/aih?situacao=${$('#aiSituacao').value}`), api('GET', '/aih/batches')]);
  const d = p.doze_meses, al = p.altas_aguardando_lote;
  $('#aiResumo').innerHTML = `<div class="${p.urgencias_sem_autorizacao.length ? 'warn' : ''}"><b>${p.urgencias_sem_autorizacao.length}</b>urgências sem autorização</div>
    <div><b>${p.eletivas_sem_internacao.length}</b>eletivas autorizadas sem internação</div>
    <div class="${p.internados.some((i) => i.longa) ? 'err' : ''}"><b>${p.internados.length}</b>internados${p.internados.filter((i) => i.acima_da_media).length ? ` · ${p.internados.filter((i) => i.acima_da_media).length} acima da média` : ''}</div>
    <div class="${al.fora_do_prazo.length ? 'err' : al.vencem_nesta_competencia.length ? 'warn' : ''}"><b>${al.total}</b>altas aguardando lote${al.vencem_nesta_competencia.length ? ` · ${al.vencem_nesta_competencia.length} vencem nesta competência` : ''}${al.fora_do_prazo.length ? ` · ${al.fora_do_prazo.length} fora do prazo` : ''}</div>
    <div class="${p.rejeitadas_para_corrigir.length ? 'warn' : ''}"><b>${p.rejeitadas_para_corrigir.length}</b>rejeitadas para corrigir</div>
    <div><b>${aiMoeda(d.valor_aprovado)}</b>aprovado em 12 meses${d.rejeicao_pct != null ? ` · ${num(d.rejeicao_pct)}% de rejeição` : ''}</div>
    <div><b>${d.permanencia_media == null ? '—' : num(d.permanencia_media)} d</b>permanência média${d.permanencia_esperada != null ? ` (esperada ${num(d.permanencia_esperada)})` : ''}${d.mortalidade_pct != null ? ` · mortalidade ${num(d.mortalidade_pct)}%` : ''}</div>`;
  if (p.lote_sugerido && isFat()) $('#aiComp').value ||= p.lote_sugerido;
  $('#aiLista').innerHTML = table([
    ['Paciente', (x) => `<b>${esc(x.paciente.nome)}</b><div class="sub">${esc(x.codigo)} · CNS ${fmtCns(x.paciente.cns)}</div>`],
    ['Procedimento', (x) => `${esc(x.procedimento.nome)}<div class="sub">${esc(x.procedimento.codigo)} · CID ${esc(x.cid_principal)}${x.cid_secundario ? ` / ${esc(x.cid_secundario)}` : ''}</div>
      ${x.realizado?.mudanca ? `<div class="sub ps-alerta">realizado: ${esc(x.realizado.codigo)} ${esc(x.realizado.nome)}</div>` : ''}`],
    ['Caráter', (x) => (x.carater === 'urgencia' ? '<span class="ps-alerta">urgência</span>' : 'eletivo')],
    ['AIH', (x) => (x.aih ? `<b>${esc(x.aih)}</b><div class="sub">autorizada ${aiData(x.autorizada_em)}</div>` : '<span class="muted">—</span>')],
    ['Internação', (x) => (x.internacao ? `${aiData(x.internacao)}${x.alta ? ` a ${aiData(x.alta)}` : ''}<div class="sub ${x.longa_permanencia ? 'ps-alerta' : ''}">${x.permanencia} diária(s) · média ${x.media_permanencia}${x.uti_dias ? ` · UTI ${x.uti_dias}` : ''}</div>` : '—')],
    ['Situação', (x) => `<span class="badge b-${x.situacao === 'internado' ? 'em_atendimento' : x.situacao}">${esc(AI_SIT[x.situacao])}</span>${x.rejeicoes && x.situacao !== 'rejeitada' ? ` <span class="sub">(${x.rejeicoes} rejeição(ões) antes)</span>` : ''}${x.motivo_saida ? `<div class="sub">${esc(x.motivo_saida)} · ${esc(x.motivo_saida_nome)}</div>` : ''}
      ${x.competencia ? `<div class="sub">competência ${fmtComp(x.competencia)}${x.lote ? ` · lote ${fmtComp(x.lote)}` : ` · apresentar até ${fmtComp(x.apresentar_ate)}`}</div>` : ''}
      ${x.negativa ? `<div class="sub">${esc(x.negativa)}</div>` : ''}${x.motivo_rejeicao ? `<div class="sub ps-alerta">${esc(x.motivo_rejeicao)}</div>` : ''}${x.valor_aprovado ? `<div class="sub">${aiMoeda(x.valor_aprovado)}</div>` : ''}`],
    ['', (x) => (x.situacao === 'solicitada' && isFat() ? `<button class="sm primary" data-ai-aut="${x.id}">Autorizar</button><button class="sm" data-ai-neg="${x.id}">Negar</button>` : '')
      + (['solicitada', 'autorizada'].includes(x.situacao) && aiRec() ? `<button class="sm" data-ai-can="${x.id}">Cancelar</button>` : '')
      + (x.situacao === 'autorizada' && aiRec() ? `<button class="sm primary" data-ai-int="${x.id}">Internar</button>` : '')
      + (x.situacao === 'internado' && aiRec() ? `<button class="sm primary" data-ai-alta="${x.id}" data-sig="${x.procedimento.sigtap}" data-media="${x.media_permanencia}">Alta</button>` : '')
      + (x.situacao === 'apresentada' && isFat() ? `<button class="sm" data-ai-ret="${x.id}">Retorno do SIH</button>` : '')
      + (x.situacao === 'rejeitada' && isFat() ? `<button class="sm primary" data-ai-rep="${x.id}">Corrigir e reapresentar</button>` : '')],
  ], l.aihs);
  $('#aiLotes').innerHTML = lt.lotes.length ? table([
    ['Competência', (b) => `<b>${fmtComp(b.competencia)}</b><div class="sub">${dataHora(b.fechado_em)} · ${esc(b.fechado_por)}</div>`], ['AIHs', (b) => b.aihs],
    ['Retorno', (b) => `${b.aprovadas} aprovada(s) · ${b.rejeitadas} rejeitada(s)${b.aguardando_retorno ? ` · ${b.aguardando_retorno} aguardando` : ''}`], ['Valor aprovado', (b) => aiMoeda(b.valor_aprovado)],
    ['', (b) => (isFat() ? `<button class="sm" data-ai-csv="${b.id}" data-comp="${b.competencia}">CSV</button>` : '')],
  ], lt.lotes) : '<p class="muted small">Nenhum lote fechado.</p>';
  const root = $('#tab-aih');
  root.querySelectorAll('[data-ai-aut]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Autorizar AIH', '<p class="muted small">Registre o número emitido pelo gestor (órgão autorizador). Urgência vai direto para internado.</p>', [
      { name: 'numero', label: 'Número da AIH (13 dígitos)', required: true }, { name: 'data', label: 'Data da autorização', type: 'date', required: true, value: today() }]);
    if (!f) return; const r = await api('POST', `/aih/${b.dataset.aiAut}/authorize`, f); toast(`AIH ${r.aih} autorizada`); loadAih();
  }));
  root.querySelectorAll('[data-ai-neg]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Negar laudo', '', [{ name: 'motivo', label: 'Motivo informado pelo gestor', required: true }]); if (!f) return;
    aiAvisos(await api('POST', `/aih/${b.dataset.aiNeg}/deny`, f), 'Laudo negado'); loadAih();
  }));
  root.querySelectorAll('[data-ai-can]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Cancelar laudo', '', [{ name: 'motivo', label: 'Motivo', required: true }]); if (!f) return;
    await api('POST', `/aih/${b.dataset.aiCan}/cancel`, f); toast('Laudo cancelado'); loadAih();
  }));
  root.querySelectorAll('[data-ai-int]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Internação', '', [{ name: 'data', label: 'Data da internação', type: 'date', required: true, value: today() }]); if (!f) return;
    await api('POST', `/aih/${b.dataset.aiInt}/admit`, f); toast('Internação registrada'); loadAih();
  }));
  root.querySelectorAll('[data-ai-alta]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Alta', `<p class="muted small">Média de permanência do procedimento: ${b.dataset.media} dia(s). Acima do dobro, justifique. Procedimento diferente do solicitado exige a autorização de mudança.</p>`, [
      { name: 'data', label: 'Data da alta', type: 'date', required: true, value: today() }, { name: 'motivo_saida', label: 'Motivo de saída (SIH)', options: Object.entries(AI_SAIDA).map(([k, v]) => [k, `${k} · ${v}`]), value: '12' },
      { name: 'uti_dias', label: 'Diárias de UTI', type: 'number', value: '0' },
      { name: 'procedimento_realizado', label: `Procedimento realizado (vazio = o solicitado, ${fmtSigtap(b.dataset.sig)})` }, { name: 'procedimento_realizado_nome', label: 'Nome do procedimento realizado' },
      { name: 'autorizacao_mudanca', label: 'Autorização da mudança de procedimento' }, { name: 'justificativa_permanencia', label: 'Justificativa de longa permanência', type: 'textarea', rows: 2 }]);
    if (!f) return;
    const body = { data: f.data, motivo_saida: f.motivo_saida, uti_dias: Number(f.uti_dias || 0) };
    for (const k of ['procedimento_realizado', 'procedimento_realizado_nome', 'autorizacao_mudanca', 'justificativa_permanencia']) if (f[k]) body[k] = f[k];
    aiAvisos(await api('POST', `/aih/${b.dataset.aiAlta}/discharge`, body), 'Alta registrada'); loadAih();
  }));
  root.querySelectorAll('[data-ai-ret]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Retorno do SIH', '', [{ name: 'resultado', label: 'Resultado', options: [['aprovada', 'Aprovada'], ['rejeitada', 'Rejeitada']] },
      { name: 'valor', label: 'Valor aprovado (R$)', type: 'number', step: '0.01' }, { name: 'motivo', label: 'Motivo da rejeição' }]);
    if (!f) return;
    await api('POST', `/aih/${b.dataset.aiRet}/return`, { resultado: f.resultado, ...(f.valor ? { valor: Number(String(f.valor).replace(',', '.')) } : {}), ...(f.motivo ? { motivo: f.motivo } : {}) });
    toast('Retorno registrado'); loadAih();
  }));
  root.querySelectorAll('[data-ai-rep]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Corrigir e reapresentar', '<p class="muted small">Preencha só o que muda. A AIH volta para o próximo lote, dentro do prazo de 6 competências da alta.</p>', [
      { name: 'correcao', label: 'O que foi corrigido', required: true }, { name: 'cid_principal', label: 'CID principal' }, { name: 'cid_secundario', label: 'CID secundário' },
      { name: 'justificativa_permanencia', label: 'Justificativa de longa permanência', type: 'textarea', rows: 2 }]);
    if (!f) return;
    const body = {}; for (const k of ['correcao', 'cid_principal', 'cid_secundario', 'justificativa_permanencia']) if (f[k]) body[k] = f[k];
    await api('POST', `/aih/${b.dataset.aiRep}/resubmit`, body); toast('AIH corrigida: entra no próximo lote'); loadAih();
  }));
  root.querySelectorAll('[data-ai-csv]').forEach((b) => b.onclick = run(async () => {
    const r = await fetch(`/api/v1/aih/batches/${b.dataset.aiCsv}/export`, { headers: { authorization: `Bearer ${state.key}` } });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j?.erro?.mensagem ?? `HTTP ${r.status}`), { code: j?.erro?.codigo }); }
    const url = URL.createObjectURL(await r.blob());
    Object.assign(document.createElement('a'), { href: url, download: `ligasystem-aih-${b.dataset.comp}.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    toast(`Lote ${fmtComp(b.dataset.comp)}: ${r.headers.get('x-total-linhas') ?? '?'} AIH(s)`);
  }));
});
$('#aiNovo').onclick = run(async () => {
  const medicos = state.catalog.profissionais.filter((p) => p.categoria === 'medico');
  const f = await ask('Laudo para solicitação de AIH', '<p class="muted small">Procedimento SIGTAP hospitalar (grupos 03, 04 ou 05). Urgência: o paciente já está internado e o laudo sai em até 72 horas.</p>', [
    { name: 'paciente', label: 'Paciente: CPF ou prontuário', required: true }, { name: 'cns_paciente', label: 'CNS do paciente (se ainda não estiver no cadastro)' },
    { name: 'carater', label: 'Caráter', options: [['eletivo', 'Eletivo'], ['urgencia', 'Urgência']] }, { name: 'data_internacao', label: 'Data da internação (só urgência)', type: 'date' },
    { name: 'procedimento_sigtap', label: 'Procedimento SIGTAP (ex.: 04.07.03.002-6)', required: true }, { name: 'procedimento_nome', label: 'Nome do procedimento', required: true },
    { name: 'media_permanencia', label: 'Média de permanência (dias, SIGTAP)', type: 'number', required: true },
    { name: 'cid_principal', label: 'CID principal (ex.: K80.2)', required: true }, { name: 'cid_secundario', label: 'CID secundário' },
    { name: 'justificativa', label: 'Sinais, sintomas e condições que justificam a internação', type: 'textarea', rows: 3, required: true },
    { name: 'medico_id', label: 'Médico solicitante', options: medicos.map((p) => [p.id, p.nome]) }]);
  if (!f) return;
  const doc = f.paciente.replace(/\D/g, '');
  const x = await api('POST', '/aih', {
    paciente: doc.length === 11 ? { cpf: doc } : { prontuario: f.paciente }, ...(f.cns_paciente ? { cns_paciente: f.cns_paciente } : {}), carater: f.carater,
    ...(f.carater === 'urgencia' ? { data_internacao: f.data_internacao } : {}), procedimento_sigtap: f.procedimento_sigtap, procedimento_nome: f.procedimento_nome,
    media_permanencia: Number(f.media_permanencia), cid_principal: f.cid_principal, ...(f.cid_secundario ? { cid_secundario: f.cid_secundario } : {}),
    justificativa: f.justificativa, medico_id: f.medico_id });
  toast(`Laudo ${x.codigo} para ${x.paciente.nome}`); loadAih();
});
$('#aiLote').onclick = run(async () => {
  const comp = $('#aiComp').value;
  if (!comp) return toast('Escolha a competência', true);
  const r = await api('POST', '/aih/batches', { competencia: comp });
  toast(`Lote ${fmtComp(r.competencia)} fechado: ${r.aihs} AIH(s)${r.reapresentadas ? `, ${r.reapresentadas} reapresentada(s)` : ''}${r.fora_do_prazo.length ? ` · ${r.fora_do_prazo.length} fora do prazo ficaram de fora` : ''}`, r.fora_do_prazo.length > 0);
  loadAih();
});
$('#aiSituacao').onchange = loadAih; $('#aiRefresh').onclick = loadAih;

// ------------------------------------------------------------------ Conforto e Dietas
const CF_REF = { desjejum: 'Desjejum', colacao: 'Colação', almoco: 'Almoço', lanche: 'Lanche', jantar: 'Jantar', ceia: 'Ceia' };
const CF_CONS = { geral: 'Geral', branda: 'Branda', pastosa: 'Pastosa', liquida_pastosa: 'Líquida-pastosa', liquida: 'Líquida' };
const CF_REST = { sem_lactose: 'sem lactose', hipossodica: 'hipossódica', para_diabetico: 'para diabético', sem_gluten: 'sem glúten', hiperproteica: 'hiperproteica',
  laxativa: 'laxativa', obstipante: 'obstipante', baixa_carga_microbiana: 'baixa carga microbiana' };
const CF_ITEM = { cobertor: 'Cobertor', travesseiro: 'Travesseiro', kit_higiene: 'Kit de higiene', toalha: 'Toalha', roupa_de_cama: 'Roupa de cama', climatizacao: 'Climatização',
  controle_tv: 'Controle da TV', poltrona_acompanhante: 'Poltrona do acompanhante', outro: 'Outro' };
const CF_JEJUM = { exame: 'Exame', cirurgia: 'Cirurgia', procedimento: 'Procedimento', clinico: 'Clínico' };
const CF_MOT = { jejum: 'jejum', alta: 'alta', prescricao_alterada: 'prescrição alterada', sem_acompanhante: 'sem acompanhante' };
const CF_ACE = { total: 'aceitou tudo', parcial: 'aceitou parte', recusou: 'recusou' };
const CF_DIR = { idoso: '60 anos ou mais (Estatuto da Pessoa Idosa)', menor: 'menor de 18 (ECA)', autorizado: 'autorizado pelo admin' };
let cfMapa = null, cfAberto = null;
const cfData = (d) => d.split('-').reverse().join('/');
const cfRest = (r) => (r?.length ? r.map((x) => CF_REST[x] ?? x).join(', ') : '');
const cfAler = (a) => (a?.length ? `<span class="ps-alerta">alergia: ${esc(a.join(', '))}</span>` : '');
const cfDieta = (d) => (d == null ? '<span class="ps-alerta">sem prescrição</span>' : d === 'enteral' ? 'Enteral' : esc(CF_CONS[d] ?? d));
const loadComfort = run(async () => {
  const sel = $('#cfData');
  if (!sel.options.length) {
    sel.innerHTML = `<option value="${today()}">Hoje</option><option value="${addDays(today(), 1)}">Amanhã</option>`;
    const h = new Date().toLocaleTimeString('sv-SE', { timeZone: state.tz, hour: '2-digit', minute: '2-digit' });
    $('#cfRefeicao').value = h < '08:30' ? 'desjejum' : h < '10:30' ? 'colacao' : h < '13:30' ? 'almoco' : h < '16:30' ? 'lanche' : h < '19:30' ? 'jantar' : 'ceia';
  }
  const data = sel.value, ref = $('#cfRefeicao').value;
  const [p, m, c, ped] = await Promise.all([api('GET', '/comfort/dashboard'), api('GET', `/comfort/map?data=${data}&refeicao=${ref}`), api('GET', `/comfort/menus?de=${today()}`),
    api('GET', '/comfort/requests')]);
  const ac = p.aceitacao_7d;
  $('#cfResumo').innerHTML = `<div><b>${p.internados.total}</b>internados · ${p.internados.oral} oral · ${p.internados.enteral} enteral</div>
    <div class="${p.internados.sem_prescricao.length ? 'err' : ''}"><b>${p.internados.sem_prescricao.length}</b>sem prescrição dietética</div>
    <div class="${p.jejuns.some((j) => j.prolongado) ? 'err' : p.jejuns.length ? 'warn' : ''}"><b>${p.jejuns.length}</b>em jejum${p.jejuns.some((j) => j.prolongado) ? ` (${p.jejuns.filter((j) => j.prolongado).length} acima de 12 h)` : ''}</div>
    <div><b>${ac.total_pct == null ? '—' : num(ac.total_pct) + '%'}</b>aceitação total em 7 dias${ac.recusa_pct ? ` · ${num(ac.recusa_pct)}% de recusa` : ''}</div>
    <div class="${p.baixa_aceitacao.length ? 'warn' : ''}"><b>${p.baixa_aceitacao.length}</b>com baixa aceitação</div>
    <div class="${p.cardapio_faltando.length ? 'warn' : ''}"><b>${p.cardapio_faltando.length}</b>refeições sem cardápio (hoje e amanhã)</div>
    <div class="${p.conforto.atrasados ? 'err' : ''}"><b>${p.conforto.abertos.length}</b>pedidos de conforto${p.conforto.atrasados ? ` · ${p.conforto.atrasados} atrasados` : ''}${p.conforto.tempo_medio_min_7d != null ? ` · média ${p.conforto.tempo_medio_min_7d} min` : ''}</div>`;
  $('#cfRefeicoes').innerHTML = p.refeicoes.map((r) => `<span class="chip">${CF_REF[r.refeicao]} ${r.horario} · ${r.gerado ? `${r.entregues}/${r.previstas + r.entregues} entregues${r.suspensas ? ` · ${r.suspensas} suspensas` : ''}${r.acompanhantes ? ` · ${r.acompanhantes} acomp.` : ''}` : 'mapa não gerado'}</span>`).join(' ');
  const extra = cfMapa && cfMapa.data === data && cfMapa.refeicao === ref ? cfMapa : null;
  $('#cfMapaTit').textContent = `Mapa de dietas · ${CF_REF[ref]} (${m.horario}) · ${cfData(data)}`;
  $('#cfMapa').innerHTML = (m.bandejas.length ? `<p class="small">${Object.entries(m.por_consistencia).map(([k, v]) => `<b>${v}</b> ${esc(CF_CONS[k])}`).join(' · ')}
      · ${m.resumo.entregues} entregue(s), ${m.resumo.previstas} a entregar${m.resumo.suspensas ? `, ${m.resumo.suspensas} suspensa(s)` : ''}</p>` : '<p class="muted small">Mapa ainda não gerado para esta refeição.</p>')
    + (m.avisos.length ? `<p class="small ps-alerta">${m.avisos.map(esc).join('<br>')}</p>` : '')
    + (Object.keys(m.cardapio).length ? `<p class="small">${Object.entries(m.cardapio).map(([k, v]) => `<b>${esc(CF_CONS[k])}:</b> ${esc(v)}`).join(' · ')}</p>` : '')
    + (m.bandejas.length ? table([
      ['Leito', (t) => `<b>${esc(t.leito)}</b>`],
      ['Para', (t) => `${esc(t.paciente.nome)}${t.tipo === 'acompanhante' ? ' <span class="badge">acompanhante</span>' : ''}`],
      ['Dieta', (t) => (t.tipo === 'acompanhante' ? 'Geral' : `${esc(CF_CONS[t.consistencia])}${t.restricoes.length ? `<div class="sub">${esc(cfRest(t.restricoes))}</div>` : ''}${t.suplemento ? `<div class="sub">${esc(t.suplemento)}</div>` : ''}${t.alergias.length ? `<div class="sub">${cfAler(t.alergias)}</div>` : ''}`)],
      ['Situação', (t) => `${badge(t.situacao)}${t.motivo ? `<div class="sub">${esc(CF_MOT[t.motivo])}</div>` : ''}${t.entregue_em ? `<div class="sub">${hhmm(t.entregue_em)}</div>` : ''}`],
      ['Aceitação', (t) => (t.aceitacao ? `${esc(CF_ACE[t.aceitacao])}${t.aceitacao_obs ? `<div class="sub">${esc(t.aceitacao_obs)}</div>` : ''}` : '—')],
      ['', (t) => (t.situacao === 'prevista' && data === today() ? `<button class="sm primary" data-cf-ent="${t.id}">Entregar</button>` : '')
        + (t.situacao === 'entregue' && t.tipo === 'paciente' && !t.aceitacao ? `<button class="sm" data-cf-ace="${t.id}">Aceitação</button>` : '')],
    ], m.bandejas) : '')
    + (extra?.enterais?.length ? `<p class="small"><b>Enteral (sem bandeja):</b> ${extra.enterais.map((e) => `${esc(e.leito)} ${esc(e.nome)} · ${esc(e.formula)} ${e.volume_ml_dia} mL/dia`).join(' · ')}</p>` : '')
    + (extra?.acompanhante_sem_direito?.length ? `<p class="small muted">Acompanhante presente sem direito a refeição: ${extra.acompanhante_sem_direito.map((e) => `${esc(e.leito)} ${esc(e.nome)}`).join(', ')}</p>` : '');
  $('#cfInternados').innerHTML = table([
    ['Leito', (i) => `<b>${esc(i.leito)}</b>`], ['Paciente', (i) => `${esc(i.nome)}<div class="sub">${esc(i.prontuario)}</div>`],
    ['Dieta', (i) => `${cfDieta(i.dieta)}${i.restricoes.length ? `<div class="sub">${esc(cfRest(i.restricoes))}</div>` : ''}${i.alergias.length ? `<div class="sub">${cfAler(i.alergias)}</div>` : ''}`],
    ['', (i) => `${i.em_jejum ? '<span class="badge b-suspensa">em jejum</span> ' : ''}${p.baixa_aceitacao.some((b) => b.id === i.id) ? '<span class="badge b-vencido">baixa aceitação</span>' : ''}`],
    ['', (i) => `<button class="sm" data-cf-fic="${i.id}">Ficha</button><button class="sm" data-cf-jej="${i.id}" data-nome="${esc(i.nome)}">Jejum</button><button class="sm" data-cf-ped="${i.id}" data-nome="${esc(i.nome)}">Pedido</button>`],
  ], p.internados.lista);
  $('#cfJejuns').innerHTML = p.jejuns.length ? table([
    ['Paciente', (j) => `<b>${esc(j.paciente.nome)}</b><div class="sub">${esc(CF_JEJUM[j.motivo])}${j.observacao ? ` · ${esc(j.observacao)}` : ''}</div>`],
    ['Desde', (j) => `${dataHora(j.inicio)}<div class="sub ${j.prolongado ? 'ps-alerta' : ''}">${num(j.horas)} h${j.prolongado ? ' (prolongado)' : ''}</div>`],
    ['Até', (j) => (j.fim ? dataHora(j.fim) : 'até liberar')], ['', (j) => `<button class="sm primary" data-cf-lib="${j.id}">Liberar dieta</button>`],
  ], p.jejuns) : '<p class="muted small">Nenhum paciente em jejum agora.</p>';
  $('#cfPedidos').innerHTML = ped.pedidos.length ? table([
    ['Leito', (r) => `<b>${esc(r.leito)}</b>`], ['Paciente', (r) => esc(r.paciente.nome)], ['Pedido', (r) => `${esc(CF_ITEM[r.item])}${r.detalhe ? `<div class="sub">${esc(r.detalhe)}</div>` : ''}`],
    ['Há', (r) => `<span class="${r.atrasado ? 'ps-alerta' : ''}">${r.minutos} min${r.atrasado ? ' (atrasado)' : ''}</span>`],
    ['', (r) => `<button class="sm primary" data-cf-ok="${r.id}">Atendido</button><button class="sm" data-cf-can="${r.id}">Cancelar</button>`],
  ], ped.pedidos) : '<p class="muted small">Nenhum pedido aberto.</p>';
  const porDia = {};
  for (const x of c.itens) ((porDia[`${x.data}|${x.refeicao}`] ??= { data: x.data, refeicao: x.refeicao, itens: [] }).itens.push(x));
  $('#cfCardapio').innerHTML = Object.keys(porDia).length ? table([
    ['Dia', (g) => cfData(g.data)], ['Refeição', (g) => `${CF_REF[g.refeicao]}`],
    ['Preparações', (g) => g.itens.map((x) => `<b>${esc(CF_CONS[x.consistencia])}:</b> ${esc(x.preparacoes)}${x.kcal ? ` <span class="sub">(${x.kcal} kcal)</span>` : ''}`).join('<br>')],
  ], Object.values(porDia)) + (p.cardapio_faltando.length ? `<p class="small ps-alerta">Sem cardápio: ${p.cardapio_faltando.map((f) => `${cfData(f.data)} ${CF_REF[f.refeicao]} (${f.consistencias.map((k) => CF_CONS[k]).join(', ')})`).join(' · ')}</p>` : '')
    : '<p class="muted small">Nenhum cardápio publicado para os próximos 7 dias.</p>';
  const root = $('#tab-conforto');
  root.querySelectorAll('[data-cf-ent]').forEach((b) => b.onclick = run(async () => { await api('POST', `/comfort/trays/${b.dataset.cfEnt}/deliver`); toast('Bandeja entregue'); cfAtualizar(); }));
  root.querySelectorAll('[data-cf-ace]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Aceitação da refeição', '', [{ name: 'aceitacao', label: 'Aceitação', options: [['total', 'Aceitou tudo'], ['parcial', 'Aceitou parte'], ['recusou', 'Recusou']] },
      { name: 'observacao', label: 'Observação (obrigatória na recusa)' }]);
    if (!f) return;
    const r = await api('POST', `/comfort/trays/${b.dataset.cfAce}/acceptance`, { aceitacao: f.aceitacao, ...(f.observacao ? { observacao: f.observacao } : {}) });
    toast(r.avisos.length ? r.avisos.join(' · ') : 'Aceitação registrada', r.avisos.length > 0); cfAtualizar();
  }));
  root.querySelectorAll('[data-cf-fic]').forEach((b) => b.onclick = () => cfFicha(b.dataset.cfFic));
  root.querySelectorAll('[data-cf-jej]').forEach((b) => b.onclick = () => cfJejum(b.dataset.cfJej, b.dataset.nome));
  root.querySelectorAll('[data-cf-ped]').forEach((b) => b.onclick = () => cfPedido(b.dataset.cfPed, b.dataset.nome));
  root.querySelectorAll('[data-cf-lib]').forEach((b) => b.onclick = run(async () => { const r = await api('POST', `/comfort/fasts/${b.dataset.cfLib}/lift`); toast(`Dieta liberada${r.bandejas_liberadas ? ` · ${r.bandejas_liberadas} refeição(ões) de volta ao mapa` : ''}`); cfAtualizar(); }));
  root.querySelectorAll('[data-cf-ok]').forEach((b) => b.onclick = run(async () => { await api('POST', `/comfort/requests/${b.dataset.cfOk}/close`, { situacao: 'atendido' }); toast('Pedido atendido'); cfAtualizar(); }));
  root.querySelectorAll('[data-cf-can]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Cancelar pedido', '', [{ name: 'observacao', label: 'Motivo', required: true }]); if (!f) return;
    await api('POST', `/comfort/requests/${b.dataset.cfCan}/close`, { situacao: 'cancelado', observacao: f.observacao }); toast('Pedido cancelado'); cfAtualizar();
  }));
});
const cfAtualizar = () => { loadComfort(); if (cfAberto) cfFicha(cfAberto); };
const cfJejum = run(async (pid, nome) => {
  const agora = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const f = await ask(`Jejum · ${nome}`, '<p class="muted small">As refeições no período ficam suspensas no mapa. Sem término, o jejum vale até a dieta ser liberada.</p>', [
    { name: 'motivo', label: 'Motivo', options: Object.entries(CF_JEJUM) }, { name: 'inicio', label: 'Início', type: 'datetime-local', required: true, value: agora },
    { name: 'fim', label: 'Término (opcional)', type: 'datetime-local' }, { name: 'observacao', label: 'Observação (opcional)' }]);
  if (!f) return;
  const r = await api('POST', '/comfort/fasts', { paciente_id: pid, motivo: f.motivo, inicio: new Date(f.inicio).toISOString(),
    ...(f.fim ? { fim: new Date(f.fim).toISOString() } : {}), ...(f.observacao ? { observacao: f.observacao } : {}) });
  toast([`Jejum registrado${r.bandejas_suspensas ? ` · ${r.bandejas_suspensas} refeição(ões) suspensa(s)` : ''}`, ...r.avisos].join(' · '), r.avisos.length > 0); cfAtualizar();
});
const cfPedido = run(async (pid, nome) => {
  const f = await ask(`Pedido de conforto · ${nome}`, `<p class="muted small">Prazo de atendimento: 30 minutos.</p>`, [
    { name: 'item', label: 'Item', options: Object.entries(CF_ITEM) }, { name: 'detalhe', label: 'Detalhe (obrigatório em "Outro")' }]);
  if (!f) return;
  await api('POST', '/comfort/requests', { paciente_id: pid, item: f.item, ...(f.detalhe ? { detalhe: f.detalhe } : {}) }); toast('Pedido registrado'); cfAtualizar();
});
const cfFicha = run(async (pid) => {
  const x = await api('GET', `/comfort/patients/${pid}`);
  cfAberto = pid;
  const adm = state.me.papel === 'admin', a = x.acompanhante;
  const det = $('#cfDet');
  det.hidden = false;
  det.innerHTML = `<h3>${esc(x.paciente.nome)} · ${esc(x.leito)} <span class="sub">${esc(x.paciente.prontuario)}${x.paciente.idade != null ? ` · ${x.paciente.idade} anos` : ''}</span></h3>
    <p class="small"><b>Dieta:</b> ${!x.dieta ? '<span class="ps-alerta">sem prescrição dietética (Nutrição)</span>' : x.dieta.via === 'enteral' ? `enteral · ${esc(x.dieta.formula)} ${x.dieta.volume_ml_dia} mL/dia`
      : `oral ${esc(CF_CONS[x.dieta.consistencia])}${x.dieta.restricoes.length ? ` · ${esc(cfRest(x.dieta.restricoes))}` : ''}${x.dieta.suplemento ? ` · ${esc(x.dieta.suplemento)}` : ''}`}
      ${x.alergias_alimentares.length ? ` · ${cfAler(x.alergias_alimentares)}` : ''}</p>
    <p class="small"><b>Acompanhante:</b> ${a.presente ? esc(a.presente) : 'nenhum na portaria agora'} · refeição: ${a.direito ? esc(CF_DIR[a.direito]) : 'sem direito'}${a.autorizacao ? ` <span class="sub">(${esc(a.autorizacao.motivo)})</span>` : ''}</p>
    <div class="toolbar">${adm && !a.direito ? '<button class="sm" id="cfAut">Autorizar refeição do acompanhante</button>' : ''}${adm && a.autorizacao ? '<button class="sm" id="cfRev">Revogar autorização</button>' : ''}
      <button class="sm" id="cfFecharFicha">Fechar</button></div>
    <h4>Refeições</h4>${x.bandejas.length ? table([['Dia', (t) => `${cfData(t.data)} ${CF_REF[t.refeicao]}`], ['Para', (t) => (t.tipo === 'acompanhante' ? 'acompanhante' : 'paciente')],
      ['Dieta', (t) => esc(CF_CONS[t.consistencia])], ['Situação', (t) => `${badge(t.situacao)}${t.motivo ? ` <span class="sub">${esc(CF_MOT[t.motivo])}</span>` : ''}`],
      ['Aceitação', (t) => (t.aceitacao ? esc(CF_ACE[t.aceitacao]) : '—')]], x.bandejas) : '<p class="muted small">Sem refeições no mapa.</p>'}
    <h4>Jejuns</h4>${x.jejuns.length ? table([['Motivo', (j) => esc(CF_JEJUM[j.motivo])], ['Início', (j) => dataHora(j.inicio)], ['Fim', (j) => (j.liberado_em ? `liberado ${dataHora(j.liberado_em)}` : j.fim ? dataHora(j.fim) : 'até liberar')],
      ['', (j) => (j.ativo ? '<span class="badge b-suspensa">ativo</span>' : '')]], x.jejuns) : '<p class="muted small">Nenhum jejum nesta internação.</p>'}
    <h4>Pedidos de conforto</h4>${x.pedidos.length ? table([['Pedido', (r) => esc(CF_ITEM[r.item])], ['Quando', (r) => dataHora(r.solicitado_em)], ['Situação', (r) => badge(r.situacao)],
      ['Tempo', (r) => `${r.minutos} min`]], x.pedidos) : '<p class="muted small">Nenhum pedido.</p>'}`;
  $('#cfFecharFicha').onclick = () => { det.hidden = true; cfAberto = null; };
  if ($('#cfAut')) $('#cfAut').onclick = run(async () => {
    const f = await ask('Autorizar refeição do acompanhante', '<p class="muted small">Para pacientes sem direito legal (idoso ou menor). Vale nesta internação: desjejum, almoço e jantar.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return; await api('POST', '/comfort/companion-auth', { paciente_id: pid, motivo: f.motivo }); toast('Refeição do acompanhante autorizada: gere o mapa de novo'); cfAtualizar();
  });
  if ($('#cfRev')) $('#cfRev').onclick = run(async () => { await api('POST', `/comfort/companion-auth/${a.autorizacao.id}/revoke`); toast('Autorização revogada'); cfAtualizar(); });
});
$('#cfGerar').onclick = run(async () => {
  const data = $('#cfData').value, refeicao = $('#cfRefeicao').value;
  cfMapa = await api('POST', '/comfort/map', { data, refeicao });
  toast(`Mapa gerado: ${cfMapa.criadas} nova(s), ${cfMapa.atualizadas} atualizada(s)${cfMapa.canceladas ? `, ${cfMapa.canceladas} cancelada(s)` : ''}${cfMapa.sem_prescricao.length ? ` · ${cfMapa.sem_prescricao.length} internado(s) sem prescrição` : ''}`, cfMapa.sem_prescricao.length > 0);
  loadComfort();
});
$('#cfMenu').onclick = run(async () => {
  const f = await ask('Publicar cardápio', '<p class="muted small">Uma publicação por dia, refeição e consistência; publicar de novo substitui.</p>', [
    { name: 'data', label: 'Dia', type: 'date', required: true, value: $('#cfData').value }, { name: 'refeicao', label: 'Refeição', options: Object.entries(CF_REF), value: $('#cfRefeicao').value },
    { name: 'consistencia', label: 'Consistência', options: Object.entries(CF_CONS) }, { name: 'preparacoes', label: 'Preparações', type: 'textarea', rows: 3, required: true },
    { name: 'kcal', label: 'kcal (opcional)', type: 'number' }]);
  if (!f) return;
  const r = await api('PUT', '/comfort/menus', { data: f.data, refeicao: f.refeicao, consistencia: f.consistencia, preparacoes: f.preparacoes, ...(f.kcal ? { kcal: Number(f.kcal) } : {}) });
  toast(r.alterado ? 'Cardápio alterado' : 'Cardápio publicado'); loadComfort();
});
$('#cfData').onchange = () => loadComfort();
$('#cfRefeicao').onchange = () => loadComfort();
$('#cfRefresh').onclick = () => loadComfort();

// ------------------------------------------------------------------ Transplantes
const TP_ORG = { rim: 'Rim', figado: 'Fígado', coracao: 'Coração', pulmao: 'Pulmão', pancreas: 'Pâncreas', rim_pancreas: 'Rim-pâncreas' };
const TP_REC = { prova_cruzada_positiva: 'Prova cruzada positiva', orgao_inadequado: 'Órgão inadequado', paciente_sem_condicao: 'Paciente sem condição clínica', paciente_nao_localizado: 'Paciente não localizado',
  paciente_recusou: 'Paciente recusou', logistica: 'Logística', outros: 'Outros' };
const TP_PROVA = { pendente: 'pendente', negativo: 'negativa', positivo: 'positiva', nao_se_aplica: 'não se aplica' };
const TP_ENX = { funcionante: 'funcionante', perda: 'perda do enxerto', obito: 'óbito' };
const tpRec = () => ['admin', 'recepcao'].includes(state.me.papel);
const tpAdm = () => state.me.papel === 'admin';
const tpData = (d) => (d ? d.split('-').reverse().join('/') : '—');
const tpN = (v, c = 1) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { minimumFractionDigits: c, maximumFractionDigits: c }));
let tpAberto = null;
const tpAvisos = (r, ok) => toast(r.avisos?.length ? r.avisos.join(' · ') : ok, !!r.avisos?.length);
const tpSoro = (s) => (!s ? '—' : !s.coletado_em ? '<span class="ps-alerta">sem soro</span>' : `<span class="${s.valido ? '' : 'ps-alerta'}">${s.valido ? 'válido' : 'vencido'} até ${tpData(s.vence)}</span>`);
const loadTransplants = run(async () => {
  $('#tpNova').hidden = !tpRec(); $('#tpOferta').hidden = !tpRec();
  const org = $('#tpOrgao').value;
  const [p, c, o, t] = await Promise.all([api('GET', '/transplants/dashboard'), api('GET', `/transplants/candidates?situacao=${$('#tpSituacao').value}${org ? `&orgao=${org}` : ''}`),
    api('GET', '/transplants/offers?situacao=todas'), api('GET', '/transplants/procedures')]);
  const tx = p.transplantes_12_meses;
  $('#tpResumo').innerHTML = `<div><b>${p.lista.ativos}</b>ativos na lista${p.lista.semiativos ? ` (+${p.lista.semiativos} semiativos)` : ''}</div>
    ${Object.entries(p.lista.por_orgao).map(([k, v]) => `<div><b>${v.ativos}</b>${esc(TP_ORG[k])}${v.mediana_dias_em_lista != null ? ` · mediana ${v.mediana_dias_em_lista} dias` : ''}</div>`).join('')}
    <div class="${p.lista.soro_vencido.length ? 'err' : ''}"><b>${p.lista.soro_vencido.length}</b>sem soro válido na soroteca</div>
    <div class="${p.ofertas_abertas.length ? 'warn' : ''}"><b>${p.ofertas_abertas.length}</b>ofertas abertas</div>
    <div><b>${p.ofertas_90_dias.aceites} · ${p.ofertas_90_dias.recusas}</b>aceites · recusas (90 dias)</div>
    <div><b>${tx.total}</b>transplantes em 12 meses${tx.funcao_tardia_pct != null ? ` · ${num(tx.funcao_tardia_pct)}% com função tardia` : ''}</div>
    <div class="${p.seguimento.atrasados.length ? 'err' : ''}"><b>${p.seguimento.atrasados.length}</b>seguimentos atrasados</div>`;
  $('#tpOfertas').innerHTML = table([
    ['Oferta', (x) => `<b>${esc(x.codigo)}</b> ${esc(TP_ORG[x.orgao])}${x.quantidade > 1 ? ` (${x.quantidade})` : ''}<div class="sub">doador ${esc(x.doador.ref)} · ${esc(x.doador.abo)} · ${x.doador.idade} anos</div>`],
    ['Clampeamento', (x) => (x.horas_desde_clampeamento == null ? (x.clampeamento ? dataHora(x.clampeamento) : '—') : `<span class="${x.horas_desde_clampeamento > x.limite_isquemia_horas * 0.75 ? 'ps-alerta' : ''}">há ${tpN(x.horas_desde_clampeamento)} h</span><div class="sub">limite ${x.limite_isquemia_horas} h</div>`)],
    ['Avaliados', (x) => `${x.avaliacoes.length} · ${x.aceitos} aceito(s)`], ['Situação', (x) => badge(x.situacao)], ['', (x) => `<button class="sm" data-tp-of="${x.id}">Abrir</button>`],
  ], o.ofertas.slice(0, 20));
  $('#tpLista').innerHTML = table([
    ['Paciente', (x) => `<b>${esc(x.codigo)}</b> ${esc(x.paciente.nome)}<div class="sub">RGCT ${esc(x.rgct)}${x.prioridade ? ` · <span class="ps-alerta">prioridade</span>` : ''}</div>`],
    ['Órgão', (x) => esc(TP_ORG[x.orgao])], ['ABO / PRA', (x) => `${esc(x.abo)} · PRA ${x.pra}%`],
    ['Tempo', (x) => `${x.dias_em_lista} dias em lista${x.meses_em_dialise != null ? `<div class="sub">${x.meses_em_dialise} meses em diálise</div>` : ''}`],
    ['Soro', (x) => tpSoro(x.soro)], ['Situação', (x) => `${badge(x.situacao)}${x.motivo ? `<div class="sub">${esc(x.motivo)}</div>` : ''}`], ['', (x) => `<button class="sm" data-tp-c="${x.id}">Abrir</button>`],
  ], c.candidatos);
  $('#tpTransplantes').innerHTML = table([
    ['Paciente', (x) => `<b>${esc(x.paciente.nome)}</b><div class="sub">${esc(x.inscricao.codigo)} · ${esc(TP_ORG[x.inscricao.orgao])}</div>`],
    ['Doador', (x) => (x.doador.tipo === 'vivo' ? `vivo (${esc(x.doador.parentesco)})` : `falecido · ${esc(x.doador.oferta)}`)],
    ['Data', (x) => `${tpData(x.data)}<div class="sub">${x.dias_desde} dia(s)${x.isquemia_fria_horas != null ? ` · isquemia ${tpN(x.isquemia_fria_horas)} h` : ''}</div>`],
    ['Enxerto', (x) => `${badge(x.enxerto === 'funcionante' ? 'ativo' : x.enxerto)} ${esc(TP_ENX[x.enxerto])}${x.funcao_tardia ? '<div class="sub ps-alerta">função tardia</div>' : ''}`],
    ['Próximo seguimento', (x) => (x.proximo_seguimento ? `<span class="${x.seguimento_atrasado ? 'ps-alerta' : ''}">${tpData(x.proximo_seguimento)}${x.seguimento_atrasado ? ' (atrasado)' : ''}</span>` : '—')],
    ['', (x) => `<button class="sm" data-tp-t="${x.id}">Abrir</button>`],
  ], t.transplantes);
  const root = $('#tab-transplantes');
  root.querySelectorAll('[data-tp-of]').forEach((b) => b.onclick = () => tpOferta(b.dataset.tpOf));
  root.querySelectorAll('[data-tp-c]').forEach((b) => b.onclick = () => tpCandidato(b.dataset.tpC));
  root.querySelectorAll('[data-tp-t]').forEach((b) => b.onclick = () => tpTransplante(b.dataset.tpT));
});
const tpRegistrarTx = async (cand, avaliacaoId) => {
  const f = await ask(`Registrar transplante · ${cand}`, avaliacaoId ? '<p class="muted small">Doador falecido pela oferta aceita. Isquemia fria: do clampeamento à reperfusão.</p>' : '<p class="muted small">Doador vivo: informe o parentesco.</p>', [
    ...(avaliacaoId ? [] : [{ name: 'doador_vivo', label: 'Parentesco do doador vivo', required: true }]),
    { name: 'data', label: 'Data', type: 'date', required: true, value: today() }, { name: 'isquemia_fria_horas', label: 'Isquemia fria (horas)', type: 'number', step: '0.1' },
    { name: 'cirurgiao', label: 'Cirurgião', required: true }, { name: 'notas', label: 'Observações (opcional)' }]);
  return f && { ...(avaliacaoId ? { avaliacao_id: avaliacaoId } : { doador_vivo: f.doador_vivo }), data: f.data, cirurgiao: f.cirurgiao,
                ...(f.isquemia_fria_horas ? { isquemia_fria_horas: Number(String(f.isquemia_fria_horas).replace(',', '.')) } : {}), ...(f.notas ? { notas: f.notas } : {}) };
};
const tpOferta = run(async (id) => {
  const o = await api('GET', `/transplants/offers/${id}`);
  tpAberto = ['oferta', id];
  const aberta = o.situacao === 'aberta';
  $('#tpDet').hidden = false;
  $('#tpDet').innerHTML = `<h3>${esc(o.codigo)} · ${esc(TP_ORG[o.orgao])}${o.quantidade > 1 ? ` (${o.quantidade} órgãos)` : ''} ${badge(o.situacao)}</h3>
    <p class="small">Doador ${esc(o.doador.ref)} · ABO ${esc(o.doador.abo)} · ${o.doador.idade} anos${o.doador.causa ? ` · ${esc(o.doador.causa)}` : ''}${o.doador.hospital ? ` · ${esc(o.doador.hospital)}` : ''}</p>
    <p class="small">${o.clampeamento ? `Clampeamento ${dataHora(o.clampeamento)}${o.horas_desde_clampeamento != null ? ` (há ${tpN(o.horas_desde_clampeamento)} h, limite ${o.limite_isquemia_horas} h)` : ''}` : 'Clampeamento não informado'} · ${o.prova_cruzada ? 'exige prova cruzada' : 'sem prova cruzada'}${o.nota ? ` · ${esc(o.nota)}` : ''}</p>
    <div class="toolbar">${aberta && tpRec() ? '<button class="sm" id="tpEncerrar">Encerrar oferta</button>' : ''}<button class="sm" id="tpFechar">Fechar</button></div>
    <h4>Avaliados</h4>${table([['Paciente', (e) => `<b>${esc(e.candidato.paciente)}</b><div class="sub">${esc(e.candidato.codigo)} · ${esc(e.candidato.abo)} · PRA ${e.candidato.pra}%</div>`],
      ['Prova cruzada', (e) => `<span class="${e.prova_cruzada === 'positivo' ? 'ps-alerta' : ''}">${esc(TP_PROVA[e.prova_cruzada])}</span>`],
      ['Decisão', (e) => `${badge(e.decisao)}${e.motivo ? `<div class="sub">${esc(TP_REC[e.motivo])}</div>` : ''}${e.nota ? `<div class="sub">${esc(e.nota)}</div>` : ''}`],
      ['', (e) => (aberta && e.prova_cruzada === 'pendente' ? `<button class="sm" data-tp-xm="${e.id}">Prova cruzada</button>` : '')
        + (aberta && e.decisao === 'em_avaliacao' && tpAdm() ? `<button class="sm primary" data-tp-ac="${e.id}">Aceitar</button><button class="sm" data-tp-rc="${e.id}">Recusar</button>` : '')
        + (e.decisao === 'aceito' && !e.transplante_id && tpRec() ? `<button class="sm primary" data-tp-tx="${e.id}" data-cand="${e.candidato.id}" data-nome="${esc(e.candidato.paciente)}">Registrar transplante</button>` : '')
        + (e.transplante_id ? `<button class="sm" data-tp-t="${e.transplante_id}">Transplante</button>` : '')]], o.avaliacoes)}
    ${aberta ? `<h4>Compatíveis na lista (ABO ${esc(o.doador.abo)} → ${esc((({ O: 'O, A, B, AB', A: 'A, AB', B: 'B, AB', AB: 'AB' })[o.doador.abo]))})</h4><p class="muted small">Ordem de apoio (prioridade, ABO idêntico, PRA, tempo em diálise e em lista). A ordem oficial é a da central de transplantes.</p>
      ${table([['Paciente', (c) => `<b>${esc(c.paciente.nome)}</b><div class="sub">${esc(c.codigo)} · RGCT ${esc(c.rgct)}${c.prioridade ? ' · <span class="ps-alerta">prioridade</span>' : ''}</div>`],
        ['ABO / PRA', (c) => `${esc(c.abo)} · ${c.pra}%`], ['Tempo', (c) => `${c.meses_em_dialise != null ? `${c.meses_em_dialise} meses em diálise · ` : ''}${c.dias_em_lista} dias em lista`], ['Soro', (c) => tpSoro(c.soro)],
        ['', (c) => (tpRec() ? `<button class="sm" data-tp-av="${c.id}">Avaliar</button>` : '')]], o.compativeis)}` : ''}`;
  const det = $('#tpDet');
  $('#tpFechar').onclick = () => { det.hidden = true; tpAberto = null; };
  if ($('#tpEncerrar')) $('#tpEncerrar').onclick = run(async () => { const f = await ask('Encerrar oferta', '', [{ name: 'nota', label: 'Motivo', required: true }]); if (!f) return; await api('POST', `/transplants/offers/${o.id}/close`, f); toast('Oferta encerrada'); tpAtualizar(); });
  det.querySelectorAll('[data-tp-av]').forEach((b) => b.onclick = run(async () => { await api('POST', `/transplants/offers/${o.id}/evaluations`, { candidato_id: b.dataset.tpAv }); toast('Paciente em avaliação'); tpAtualizar(); }));
  det.querySelectorAll('[data-tp-xm]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Prova cruzada', '<p class="muted small">Positiva recusa a avaliação automaticamente.</p>', [{ name: 'resultado', label: 'Resultado', options: [['negativo', 'Negativa'], ['positivo', 'Positiva']] }]);
    if (!f) return; await api('POST', `/transplants/evaluations/${b.dataset.tpXm}/crossmatch`, f); toast('Prova cruzada registrada'); tpAtualizar();
  }));
  det.querySelectorAll('[data-tp-ac]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Aceitar o órgão', '', [{ name: 'nota', label: 'Observação (opcional)' }]); if (!f) return;
    await api('POST', `/transplants/evaluations/${b.dataset.tpAc}/decision`, { decisao: 'aceito', ...(f.nota ? { nota: f.nota } : {}) }); toast('Órgão aceito'); tpAtualizar();
  }));
  det.querySelectorAll('[data-tp-rc]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Recusar', '', [{ name: 'motivo', label: 'Motivo', options: Object.entries(TP_REC).filter(([k]) => k !== 'prova_cruzada_positiva') }, { name: 'nota', label: 'Observação (opcional)' }]); if (!f) return;
    await api('POST', `/transplants/evaluations/${b.dataset.tpRc}/decision`, { decisao: 'recusado', motivo: f.motivo, ...(f.nota ? { nota: f.nota } : {}) }); toast('Recusa registrada'); tpAtualizar();
  }));
  det.querySelectorAll('[data-tp-tx]').forEach((b) => b.onclick = run(async () => {
    const body = await tpRegistrarTx(b.dataset.nome, b.dataset.tpTx); if (!body) return;
    const r = await api('POST', '/transplants/procedures', { candidato_id: b.dataset.cand, ...body }); tpAvisos(r, 'Transplante registrado'); tpAtualizar();
  }));
  det.querySelectorAll('[data-tp-t]').forEach((b) => b.onclick = () => tpTransplante(b.dataset.tpT));
});
const tpCandidato = run(async (id) => {
  const c = await api('GET', `/transplants/candidates/${id}`);
  tpAberto = ['candidato', id];
  const aberta = ['ativo', 'semiativo'].includes(c.situacao);
  $('#tpDet').hidden = false;
  $('#tpDet').innerHTML = `<h3>${esc(c.codigo)} · ${esc(c.paciente.nome)} ${badge(c.situacao)}</h3>
    <p class="small">${esc(TP_ORG[c.orgao])} · ABO ${esc(c.abo)} · PRA ${c.pra}% · RGCT ${esc(c.rgct)} · inscrito em ${tpData(c.inscrito_em)} (${c.dias_em_lista} dias) · ${esc(c.medico)}</p>
    <p class="small">${c.dialise_desde ? `Em diálise desde ${tpData(c.dialise_desde)} (${c.meses_em_dialise} meses) · ` : ''}${c.hla ? `HLA ${esc(c.hla)} · ` : ''}Soro: ${tpSoro(c.soro)}${c.soro?.coletado_em ? ` (coleta ${tpData(c.soro.coletado_em)})` : ''}</p>
    ${c.prioridade ? `<p class="small ps-alerta"><b>Prioridade:</b> ${esc(c.prioridade)}</p>` : ''}${c.motivo ? `<p class="small"><b>${esc(c.situacao)}:</b> ${esc(c.motivo)}</p>` : ''}
    <div class="toolbar">${aberta ? '<button class="sm" id="tpDados">Atualizar PRA, HLA, soro</button>' : ''}${aberta && tpRec() ? `<button class="sm" id="tpSit">${c.situacao === 'ativo' ? 'Semiativo / remover' : 'Reativar / remover'}</button>` : ''}
      ${c.situacao === 'ativo' && tpRec() ? '<button class="sm" id="tpVivo">Transplante intervivos</button>' : ''}${c.transplante ? `<button class="sm" data-tp-t="${c.transplante.id}">Ver transplante</button>` : ''}<button class="sm" id="tpFechar">Fechar</button></div>
    <h4>Ofertas</h4>${table([['Oferta', (e) => `${esc(e.oferta)}<div class="sub">doador ${esc(e.doador_abo)} · ${e.doador_idade} anos</div>`], ['Prova cruzada', (e) => esc(TP_PROVA[e.prova_cruzada])],
      ['Decisão', (e) => `${badge(e.decisao)}${e.motivo ? `<div class="sub">${esc(TP_REC[e.motivo])}</div>` : ''}`], ['Quando', (e) => dataHora(e.em)]], c.ofertas)}`;
  const det = $('#tpDet');
  $('#tpFechar').onclick = () => { det.hidden = true; tpAberto = null; };
  det.querySelectorAll('[data-tp-t]').forEach((b) => b.onclick = () => tpTransplante(b.dataset.tpT));
  if ($('#tpDados')) $('#tpDados').onclick = run(async () => {
    const f = await ask('Atualizar dados', '<p class="muted small">Prioridade: deixe em branco para retirar.</p>', [{ name: 'pra', label: 'PRA (%)', type: 'number', step: '1', value: c.pra }, { name: 'hla', label: 'HLA', value: c.hla ?? '' },
      ...(c.soro ? [{ name: 'soro_coletado_em', label: 'Nova coleta de soro (soroteca)', type: 'date', value: c.soro.coletado_em ?? '' }] : []), { name: 'prioridade', label: 'Prioridade (motivo)', value: c.prioridade ?? '' }]);
    if (!f) return;
    const b = { pra: Number(f.pra), prioridade: f.prioridade, ...(f.hla ? { hla: f.hla } : {}), ...(f.soro_coletado_em && f.soro_coletado_em !== c.soro?.coletado_em ? { soro_coletado_em: f.soro_coletado_em } : {}) };
    await api('POST', `/transplants/candidates/${c.id}/data`, b); toast('Dados atualizados'); tpAtualizar();
  });
  if ($('#tpSit')) $('#tpSit').onclick = run(async () => {
    const ops = [['semiativo', 'Semiativo (suspenso temporariamente)'], ['ativo', 'Ativo'], ['removido', 'Removido da lista']].filter(([k]) => k !== c.situacao);
    const f = await ask('Situação na lista', '<p class="muted small">Semiativo e remoção exigem motivo. Informe a central.</p>', [{ name: 'situacao', label: 'Nova situação', options: ops }, { name: 'motivo', label: 'Motivo' }]);
    if (!f) return; await api('POST', `/transplants/candidates/${c.id}/status`, { situacao: f.situacao, ...(f.motivo ? { motivo: f.motivo } : {}) }); toast('Situação atualizada'); tpAtualizar();
  });
  if ($('#tpVivo')) $('#tpVivo').onclick = run(async () => {
    const body = await tpRegistrarTx(c.paciente.nome, null); if (!body) return;
    const r = await api('POST', '/transplants/procedures', { candidato_id: c.id, ...body }); tpAvisos(r, 'Transplante registrado'); tpAtualizar();
  });
});
const tpTransplante = run(async (id) => {
  const t = await api('GET', `/transplants/procedures/${id}`);
  tpAberto = ['transplante', id];
  $('#tpDet').hidden = false;
  $('#tpDet').innerHTML = `<h3>Transplante de ${esc(TP_ORG[t.inscricao.orgao]).toLowerCase()} · ${esc(t.paciente.nome)}</h3>
    <p class="small">${tpData(t.data)} (${t.dias_desde} dias) · ${t.doador.tipo === 'vivo' ? `doador vivo (${esc(t.doador.parentesco)})` : `doador falecido ${esc(t.doador.ref)} · ${esc(t.doador.abo)} · ${t.doador.idade} anos (${esc(t.doador.oferta)})`}
      · cirurgião ${esc(t.cirurgiao)}${t.isquemia_fria_horas != null ? ` · isquemia fria ${tpN(t.isquemia_fria_horas)} h` : ''}</p>
    <p class="small">Enxerto <b>${esc(TP_ENX[t.enxerto])}</b>${t.enxerto_em ? ` em ${tpData(t.enxerto_em)}` : ''}${t.funcao_tardia ? ' · <span class="ps-alerta">função tardia do enxerto</span>' : ''}${t.proximo_seguimento ? ` · próximo seguimento <span class="${t.seguimento_atrasado ? 'ps-alerta' : ''}">${tpData(t.proximo_seguimento)}</span>` : ''}</p>
    <div class="toolbar">${t.enxerto === 'funcionante' ? '<button class="sm primary" id="tpSeg">Registrar seguimento</button>' : ''}<button class="sm" id="tpFechar">Fechar</button></div>
    <h4>Seguimento</h4>${table([['Data', (f) => tpData(f.data)], ['Creatinina', (f) => tpN(f.creatinina, 2)], ['Tacrolimo', (f) => tpN(f.tacrolimo)],
      ['Rejeição', (f) => (f.rejeicao === 'nao' ? 'não' : `<span class="ps-alerta">${esc(f.rejeicao)}</span>`)], ['Diálise', (f) => (f.dialise ? 'sim' : 'não')],
      ['Evolução', (f) => `${esc(f.notas)}${f.infeccao ? `<div class="sub ps-alerta">Infecção: ${esc(f.infeccao)}</div>` : ''}<div class="sub">${esc(f.profissional)}</div>`], ['Enxerto', (f) => esc(TP_ENX[f.enxerto])]], t.seguimentos)}`;
  $('#tpFechar').onclick = () => { $('#tpDet').hidden = true; tpAberto = null; };
  if ($('#tpSeg')) $('#tpSeg').onclick = run(async () => {
    const f = await ask('Seguimento', '<p class="muted small">Diálise na primeira semana marca função tardia do enxerto. Perda ou óbito encerram o seguimento.</p>', [
      { name: 'data', label: 'Data', type: 'date', required: true, value: today() }, { name: 'creatinina', label: 'Creatinina (mg/dL)', type: 'number', step: 'any' },
      { name: 'tacrolimo', label: 'Nível de tacrolimo (ng/mL)', type: 'number', step: 'any' }, { name: 'rejeicao', label: 'Rejeição', options: [['nao', 'Não'], ['suspeita', 'Suspeita'], ['confirmada', 'Confirmada (biópsia)']] },
      { name: 'dialise', label: 'Precisou de diálise?', options: [['nao', 'Não'], ['sim', 'Sim']] }, { name: 'infeccao', label: 'Infecção (opcional)' },
      { name: 'enxerto', label: 'Enxerto', options: [['funcionante', 'Funcionante'], ['perda', 'Perda do enxerto'], ['obito', 'Óbito']] },
      { name: 'notas', label: 'Evolução', type: 'textarea', rows: 3, required: true }, { name: 'profissional', label: 'Profissional', required: true }]);
    if (!f) return;
    const nb = (v) => Number(String(v).replace(',', '.'));
    const r = await api('POST', `/transplants/procedures/${t.id}/followups`, { data: f.data, rejeicao: f.rejeicao, dialise: f.dialise === 'sim', enxerto: f.enxerto, notas: f.notas, profissional: f.profissional,
      ...(f.creatinina ? { creatinina: nb(f.creatinina) } : {}), ...(f.tacrolimo ? { tacrolimo: nb(f.tacrolimo) } : {}), ...(f.infeccao ? { infeccao: f.infeccao } : {}) });
    tpAvisos(r, 'Seguimento registrado'); tpAtualizar();
  });
});
const tpAtualizar = () => { loadTransplants(); if (tpAberto) ({ oferta: tpOferta, candidato: tpCandidato, transplante: tpTransplante })[tpAberto[0]](tpAberto[1]); };
$('#tpNova').onclick = run(async () => {
  const b = await ask('Nova inscrição na lista', '<p class="muted small">Busque o paciente pelo nome, prontuário, CPF ou telefone.</p>', [{ name: 'busca', label: 'Paciente', required: true }]);
  if (!b) return;
  const { pacientes } = await api('GET', `/patients?busca=${encodeURIComponent(b.busca)}`);
  if (!pacientes.length) return toast('Nenhum paciente encontrado', true);
  const f = await ask('Nova inscrição na lista', '<p class="muted small">Rim e rim-pâncreas exigem o início da diálise. Soro da soroteca vale 90 dias (prova cruzada de rim e pâncreas).</p>', [
    { name: 'paciente_id', label: 'Paciente', options: pacientes.map((x) => [x.id, `${x.nome}${x.prontuario ? ` · ${x.prontuario}` : ''}`]) }, { name: 'orgao', label: 'Órgão', options: Object.entries(TP_ORG) },
    { name: 'abo', label: 'Tipo sanguíneo', options: [['O', 'O'], ['A', 'A'], ['B', 'B'], ['AB', 'AB']] }, { name: 'pra', label: 'PRA (%)', type: 'number', step: '1', value: 0 },
    { name: 'hla', label: 'HLA (opcional)' }, { name: 'rgct', label: 'RGCT (central de transplantes)', required: true }, { name: 'inscrito_em', label: 'Inscrito em', type: 'date', required: true, value: today() },
    { name: 'dialise_desde', label: 'Em diálise desde (rim)', type: 'date' }, { name: 'soro_coletado_em', label: 'Coleta do soro (soroteca)', type: 'date' },
    { name: 'prioridade', label: 'Prioridade (motivo, opcional)' }, { name: 'medico', label: 'Médico responsável', required: true }]);
  if (!f) return;
  const body = { paciente_id: f.paciente_id, orgao: f.orgao, abo: f.abo, pra: Number(f.pra || 0), rgct: f.rgct, inscrito_em: f.inscrito_em, medico: f.medico };
  for (const k of ['hla', 'dialise_desde', 'soro_coletado_em', 'prioridade']) if (f[k]) body[k] = f[k];
  const c = await api('POST', '/transplants/candidates', body); toast(`${c.codigo} inscrito na lista`); loadTransplants(); tpCandidato(c.id);
});
$('#tpOferta').onclick = run(async () => {
  const f = await ask('Nova oferta da central', '<p class="muted small">Doador falecido. Só a oferta de rim pode ter 2 órgãos.</p>', [
    { name: 'doador_ref', label: 'Código do doador (central)', required: true }, { name: 'orgao', label: 'Órgão', options: Object.entries(TP_ORG) }, { name: 'quantidade', label: 'Quantidade', options: [['1', '1'], ['2', '2 (rins)']] },
    { name: 'doador_abo', label: 'ABO do doador', options: [['O', 'O'], ['A', 'A'], ['B', 'B'], ['AB', 'AB']] }, { name: 'doador_idade', label: 'Idade do doador', type: 'number', step: '1', required: true },
    { name: 'causa_obito', label: 'Causa do óbito (opcional)' }, { name: 'hospital_doador', label: 'Hospital do doador (opcional)' }, { name: 'clampeamento', label: 'Clampeamento (opcional)', type: 'datetime-local' }]);
  if (!f) return;
  const o = await api('POST', '/transplants/offers', { doador_ref: f.doador_ref, orgao: f.orgao, quantidade: Number(f.quantidade), doador_abo: f.doador_abo, doador_idade: Number(f.doador_idade),
    ...(f.causa_obito ? { causa_obito: f.causa_obito } : {}), ...(f.hospital_doador ? { hospital_doador: f.hospital_doador } : {}), ...(f.clampeamento ? { clampeamento: new Date(f.clampeamento).toISOString() } : {}) });
  toast(`Oferta ${o.codigo} registrada: ${o.compativeis.length} compatível(is) na lista`); loadTransplants(); tpOferta(o.id);
});
$('#tpRefresh').onclick = () => loadTransplants();
$('#tpSituacao').onchange = () => loadTransplants();
$('#tpOrgao').onchange = () => loadTransplants();

// ------------------------------------------------------------------ Hemodiálise
const HD_ACESSO = { fav: 'FAV', protese: 'Prótese', cateter_tunelizado: 'Cateter tunelizado', cateter_temporario: 'Cateter temporário' };
const HD_ESCALA = { seg_qua_sex: 'Seg · Qua · Sex', ter_qui_sab: 'Ter · Qui · Sáb' };
const HD_COMP = { hipotensao: 'Hipotensão', caibras: 'Cãibras', nauseas_vomitos: 'Náuseas/vômitos', cefaleia: 'Cefaleia', febre_calafrios: 'Febre/calafrios', dor_toracica: 'Dor torácica',
  arritmia: 'Arritmia', coagulacao_sistema: 'Coagulação do sistema', sangramento_acesso: 'Sangramento do acesso', disfuncao_acesso: 'Disfunção do acesso', hipertensao: 'Hipertensão' };
const HD_ESTADO = { disponivel: 'disponível', em_uso: 'em uso', aguardando_desinfeccao: 'aguardando desinfecção', manutencao: 'manutenção', inativa: 'inativa' };
const HD_ENC = { transferido: 'Transferido', transplantado: 'Transplantado', obito: 'Óbito', alta: 'Alta (recuperou a função renal)' };
const hdRec = () => ['admin', 'recepcao'].includes(state.me.papel);
const hdData = (d) => (d ? d.split('-').reverse().join('/') : '—');
const hdRes = (v) => (v === 'reagente' ? '<span class="ps-alerta">reagente</span>' : 'não reagente');
const hdN = (v, c = 1) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { minimumFractionDigits: c, maximumFractionDigits: c }));
const hdPeso = (v) => Number(String(v).replace(',', '.'));
const hdEstado = (e) => `<span class="badge">${esc(HD_ESTADO[e] ?? e)}</span>`;
let hdAberto = null;
const hdAvisos = (r, ok) => toast(r.avisos?.length ? r.avisos.join(' · ') : ok, !!r.avisos?.length);
const hdIniciar = async (prog, maquinas) => {
  const ok = maquinas.filter((m) => m.estado === 'disponivel' && (prog.hbsag === 'reagente' ? m.dedicada === 'hbv' : m.dedicada !== 'hbv'));
  if (!ok.length) return toast(`Nenhuma máquina ${prog.hbsag === 'reagente' ? 'HBV ' : ''}disponível e desinfetada`, true);
  const f = await ask(`Iniciar sessão · ${prog.paciente}`, `<p class="muted small">Peso seco ${hdN(prog.peso_seco)} kg. A meta de UF é o peso pré menos o peso seco.${prog.hbsag === 'reagente' ? ' <b>HBsAg reagente: só máquina HBV.</b>' : ''}</p>`, [
    { name: 'maquina_id', label: 'Máquina', options: ok.map((m) => [m.id, `${m.codigo} · ${m.modelo}${m.dedicada === 'hbv' ? ' · HBV' : ''}`]) },
    { name: 'peso_pre', label: 'Peso pré (kg)', type: 'number', step: '0.1', required: true }, { name: 'pa_pre', label: 'PA pré (ex.: 130x80)', required: true }]);
  if (!f) return;
  const r = await api('POST', '/dialysis/sessions', { programa_id: prog.id, maquina_id: f.maquina_id, peso_pre: hdPeso(f.peso_pre), pa_pre: f.pa_pre });
  hdAvisos(r, `Sessão iniciada · meta de UF ${r.sessao.meta_uf_ml} mL`); hdAtualizar();
};
const hdFinalizar = async (s) => {
  const f = await ask(`Finalizar sessão · ${s.programa.paciente}`, `<p class="muted small">Peso pré ${hdN(s.peso_pre)} kg · meta de UF ${s.meta_uf_ml} mL. Preencha a interrupção só se a sessão foi encerrada antes do previsto.</p>`, [
    { name: 'peso_pos', label: 'Peso pós (kg)', type: 'number', step: '0.1', required: true }, { name: 'pa_pos', label: 'PA pós (ex.: 120x80)', required: true },
    { name: 'duracao_min', label: 'Duração (min)', type: 'number', step: '1', required: true, value: 240 }, { name: 'intercorrencias', label: 'Intercorrências', type: 'checks', options: Object.entries(HD_COMP) },
    { name: 'observacoes', label: 'Observações (opcional)' }, { name: 'interrupcao', label: 'Motivo da interrupção (opcional)' }]);
  if (!f) return;
  const r = await api('POST', `/dialysis/sessions/${s.id}/finish`, { peso_pos: hdPeso(f.peso_pos), pa_pos: f.pa_pos, duracao_min: Number(f.duracao_min), intercorrencias: f.intercorrencias,
    ...(f.observacoes ? { observacoes: f.observacoes } : {}), ...(f.interrupcao ? { interrupcao: f.interrupcao } : {}) });
  hdAvisos(r, `Sessão ${r.sessao.situacao === 'concluida' ? 'concluída' : 'interrompida'} · UF ${r.sessao.uf_ml} mL`); hdAtualizar();
};
const hdDesinfetar = async (s) => {
  const f = await ask(`Desinfecção da máquina ${s.maquina.codigo}`, '<p class="muted small">Registre ao terminar a desinfecção: só então a máquina recebe outra sessão.</p>', [{ name: 'metodo', label: 'Método', options: [['termica', 'Térmica'], ['quimica', 'Química'], ['termoquimica', 'Termoquímica']] }]);
  if (!f) return; await api('POST', `/dialysis/sessions/${s.id}/disinfection`, f); toast(`Máquina ${s.maquina.codigo} liberada`); hdAtualizar();
};
const hdFalta = async (prog, data) => {
  const f = await ask(`Falta · ${prog.paciente}`, '', [{ name: 'data', label: 'Data', type: 'date', value: data, required: true }, { name: 'motivo', label: 'Motivo', required: true }]);
  if (!f) return; const r = await api('POST', '/dialysis/absences', { programa_id: prog.id, data: f.data, motivo: f.motivo }); toast(r.aviso ?? 'Falta registrada', !!r.aviso); hdAtualizar();
};
const hdBotoes = (s) => (!s ? '' : s.situacao === 'em_andamento' ? `<button class="sm primary" data-hd-fim="${s.id}">Finalizar</button>`
  : ['concluida', 'interrompida'].includes(s.situacao) && !s.desinfeccao ? `<button class="sm" data-hd-desinf="${s.id}">Desinfecção</button>` : '');
const loadDialysis = run(async () => {
  $('#hdNovo').hidden = !hdRec(); $('#hdMaquina').hidden = state.me.papel !== 'admin';
  if (!$('#hdDia').value) $('#hdDia').value = today();
  const [p, d, l] = await Promise.all([api('GET', '/dialysis/dashboard'), api('GET', `/dialysis/day?data=${$('#hdDia').value}`), api('GET', `/dialysis/patients?situacao=${$('#hdSituacao').value}`)]);
  const a = p.adequacao, m = p.maquinas.por_estado, u = p.ultimos_30_dias;
  $('#hdResumo').innerHTML = `<div><b>${p.ativos}</b>pacientes no programa${p.hbsag_reagente ? ` (${p.hbsag_reagente} HBsAg+)` : ''}</div>
    <div><b>${p.hoje.concluidas} de ${p.hoje.previstos}</b>sessões de hoje feitas${p.hoje.em_andamento ? ` · ${p.hoje.em_andamento} em andamento` : ''}</div>
    <div><b>${m.disponivel} · ${m.em_uso} · ${m.aguardando_desinfeccao}</b>máquinas disponíveis · em uso · a desinfetar</div>
    <div class="${a.ktv_ok_pct != null && a.ktv_ok_pct < 80 ? 'warn' : ''}"><b>${a.ktv_ok_pct == null ? '—' : `${num(a.ktv_ok_pct)}%`}</b>Kt/V ≥ 1,2 (${a.com_exame} com exame${a.sem_exame ? `, ${a.sem_exame} sem` : ''})</div>
    <div class="${p.sorologia_vencida.length ? 'err' : p.sorologia_vence_15_dias.length ? 'warn' : ''}"><b>${p.sorologia_vencida.length} · ${p.sorologia_vence_15_dias.length}</b>sorologias vencidas · vencendo em 15 dias</div>
    <div class="${p.cateter_mais_90_dias.length ? 'warn' : ''}"><b>${p.cateter_mais_90_dias.length}</b>com cateter há mais de 90 dias</div>
    <div><b>${u.intercorrencias_por_100_sessoes == null ? '—' : num(u.intercorrencias_por_100_sessoes)}</b>intercorrências por 100 sessões (30 dias)</div><div class="${u.faltas ? 'warn' : ''}"><b>${u.faltas}</b>faltas em 30 dias</div>`;
  $('#hdAlertas').innerHTML = p.com_alerta.length ? p.com_alerta.map((x) => `<div class="small">⚠ <a href="#" data-hd-abrir="${x.id}">${esc(x.codigo)} ${esc(x.paciente)}</a>: ${esc(x.alertas.join(' · '))}</div>`).join('') : '<p class="muted small">Sem alertas.</p>';
  $('#hdEscala').innerHTML = `<p class="small">${hdData(d.data)} · ${d.escala ? `escala ${esc(HD_ESCALA[d.escala])}` : 'sem escala (domingo)'}</p>` + d.turnos.map((t) => `<h4>${t.turno}º turno</h4>${table([
    ['Paciente', (x) => `<b>${esc(x.programa.paciente)}</b>${x.programa.hbsag === 'reagente' ? ' <span class="ps-alerta">HBsAg+</span>' : ''}<div class="sub">${esc(x.programa.codigo)} · peso seco ${hdN(x.programa.peso_seco)} kg${x.extra ? ' · extra' : ''}</div>`],
    ['Máquina', (x) => (x.sessao?.maquina ? esc(x.sessao.maquina.codigo) : '—')],
    ['Pré', (x) => (x.sessao?.peso_pre != null ? `${hdN(x.sessao.peso_pre)} kg · ${esc(x.sessao.pa_pre)}<div class="sub">meta UF ${x.sessao.meta_uf_ml} mL</div>` : '—')],
    ['Pós', (x) => (x.sessao?.peso_pos != null ? `${hdN(x.sessao.peso_pos)} kg · ${esc(x.sessao.pa_pos)}<div class="sub">UF ${x.sessao.uf_ml} mL · ${x.sessao.duracao_min} min${x.sessao.taxa_uf != null ? ` · ${hdN(x.sessao.taxa_uf)} mL/kg/h` : ''}</div>` : '—')],
    ['Situação', (x) => (x.sessao ? `${badge(x.sessao.situacao)}${x.sessao.intercorrencias?.length ? `<div class="sub ps-alerta">${x.sessao.intercorrencias.map((c) => esc(HD_COMP[c])).join(', ')}</div>` : ''}${x.sessao.falta ? `<div class="sub">${esc(x.sessao.falta)}</div>` : ''}${x.sessao.desinfeccao ? '<div class="sub">máquina desinfetada</div>' : ''}` : '<span class="sub">aguardando</span>')],
    ['', (x) => (x.sessao ? hdBotoes(x.sessao) : d.data === today() ? `<button class="sm primary" data-hd-ini="${x.programa.id}">Iniciar</button><button class="sm" data-hd-falta="${x.programa.id}">Falta</button>` : d.data < today() ? `<button class="sm" data-hd-falta="${x.programa.id}">Falta</button>` : '')],
  ], t.pacientes)}`).join('');
  const prog = (id) => d.turnos.flatMap((t) => t.pacientes).find((x) => x.programa.id === id);
  const ses = (id) => d.turnos.flatMap((t) => t.pacientes).map((x) => x.sessao).find((s) => s?.id === id);
  $('#hdEscala').querySelectorAll('[data-hd-ini]').forEach((b) => b.onclick = run(() => hdIniciar(prog(b.dataset.hdIni).programa, d.maquinas)));
  $('#hdEscala').querySelectorAll('[data-hd-falta]').forEach((b) => b.onclick = run(() => hdFalta(prog(b.dataset.hdFalta).programa, d.data)));
  $('#hdEscala').querySelectorAll('[data-hd-fim]').forEach((b) => b.onclick = run(() => hdFinalizar(ses(b.dataset.hdFim))));
  $('#hdEscala').querySelectorAll('[data-hd-desinf]').forEach((b) => b.onclick = run(() => hdDesinfetar(ses(b.dataset.hdDesinf))));
  $('#hdMaquinas').innerHTML = table([
    ['Máquina', (x) => `<b>${esc(x.codigo)}</b> ${esc(x.modelo)}<div class="sub">série ${esc(x.serie)}</div>`], ['Dedicação', (x) => (x.dedicada === 'hbv' ? '<span class="ps-alerta">HBV</span>' : 'Comum')],
    ['Estado', (x) => `${hdEstado(x.estado)}${x.nota && x.situacao !== 'ativa' ? `<div class="sub">${esc(x.nota)}</div>` : ''}`], ['Última desinfecção', (x) => (x.ultima_desinfeccao ? dataHora(x.ultima_desinfeccao) : '—')],
    ['Sessões (30 dias)', (x) => x.sessoes_30_dias], ['', (x) => (state.me.papel === 'admin' ? `<button class="sm" data-hd-mq="${x.id}">Situação</button>` : '')],
  ], d.maquinas);
  $('#hdMaquinas').querySelectorAll('[data-hd-mq]').forEach((b) => b.onclick = run(async () => {
    const x = d.maquinas.find((y) => y.id === b.dataset.hdMq);
    const f = await ask(`Máquina ${x.codigo}`, '', [{ name: 'situacao', label: 'Situação', options: [['ativa', 'Ativa'], ['manutencao', 'Manutenção'], ['inativa', 'Inativa']], value: x.situacao }, { name: 'nota', label: 'Motivo / observação', required: true }]);
    if (!f) return; await api('POST', `/dialysis/machines/${x.id}/status`, f); toast('Situação da máquina atualizada'); loadDialysis();
  }));
  $('#hdProgramas').innerHTML = table([
    ['Paciente', (x) => `<b>${esc(x.codigo)}</b> ${esc(x.paciente.nome)}<div class="sub">${esc(x.nefrologista)}</div>`],
    ['Escala', (x) => `${esc(HD_ESCALA[x.prescricao.escala])}<div class="sub">${x.prescricao.turno}º turno · ${x.prescricao.duracao_min} min</div>`],
    ['Acesso', (x) => `${esc(HD_ACESSO[x.acesso.tipo])}<div class="sub ${x.acesso.tipo.startsWith('cateter') && x.acesso.dias > 90 ? 'ps-alerta' : ''}">${x.acesso.dias} dia(s)</div>`],
    ['Sorologia', (x) => `${x.sorologia.hbsag === 'reagente' ? '<span class="ps-alerta">HBsAg+</span> ' : ''}${x.sorologia.anti_hcv === 'reagente' ? '<span class="ps-alerta">HCV+</span> ' : ''}<div class="sub ${x.sorologia.vencida ? 'ps-alerta' : ''}">vence ${hdData(x.sorologia.vence)}</div>`],
    ['Último exame', (x) => (x.exames[0] ? `Kt/V ${hdN(x.exames[0].ktv, 2)} · URR ${hdN(x.exames[0].urr)}%<div class="sub ${x.exames[0].fora_da_meta.length ? 'ps-alerta' : ''}">${esc(x.exames[0].mes.split('-').reverse().join('/'))}${x.exames[0].fora_da_meta.length ? ' · fora da meta' : ''}</div>` : '—')],
    ['Situação', (x) => badge(x.situacao)], ['', (x) => `<button class="sm" data-hd-abrir="${x.id}">Abrir</button>`],
  ], l.programas);
  document.querySelectorAll('#tab-hemodialise [data-hd-abrir]').forEach((b) => b.onclick = (e) => { e.preventDefault(); hdDetalhe(b.dataset.hdAbrir); });
});
const hdDetalhe = run(async (id) => {
  const p = await api('GET', `/dialysis/patients/${id}`);
  hdAberto = id;
  const ativo = p.situacao === 'ativo', pr = p.prescricao, so = p.sorologia, u = p.ultimos_30_dias;
  $('#hdDet').hidden = false;
  $('#hdDet').innerHTML = `<h3>${esc(p.codigo)} · ${esc(p.paciente.nome)} ${badge(p.situacao)}</h3>
    <p class="small">Nefrologista ${esc(p.nefrologista)} · no programa desde ${hdData(p.inicio)} · prontuário ${esc(p.paciente.prontuario ?? '—')}</p>
    <p class="small"><b>Prescrição:</b> peso seco ${hdN(pr.peso_seco)} kg · ${pr.sessoes_semana}x/semana (${esc(HD_ESCALA[pr.escala])}, ${pr.turno}º turno) · ${pr.duracao_min} min · Qb ${pr.fluxo_sangue} · Qd ${pr.fluxo_dialisato} mL/min · heparina ${pr.heparina_ui} UI</p>
    <p class="small"><b>Acesso:</b> ${esc(HD_ACESSO[p.acesso.tipo])} desde ${hdData(p.acesso.desde)} (${p.acesso.dias} dias) · <b>Sorologia</b> de ${hdData(so.data)}: HBsAg ${hdRes(so.hbsag)}, anti-HCV ${hdRes(so.anti_hcv)}, anti-HIV ${hdRes(so.anti_hiv)} · <span class="${so.vencida ? 'ps-alerta' : ''}">vence ${hdData(so.vence)}</span></p>
    ${p.alertas.map((a) => `<div class="small ps-alerta">⚠ ${esc(a)}</div>`).join('')}
    ${p.encerramento ? `<p class="small"><b>Encerrado:</b> ${esc(p.encerramento.nota)} — ${esc(p.encerramento.por)} em ${dataHora(p.encerramento.em)}</p>` : ''}
    <div class="ld-resumo"><div><b>${u.sessoes}</b>sessões em 30 dias</div><div class="${u.faltas ? 'warn' : ''}"><b>${u.faltas}</b>faltas</div><div><b>${u.interrompidas}</b>interrompidas</div>
      <div><b>${u.intercorrencias}</b>intercorrências</div><div><b>${u.ganho_interdialitico_medio == null ? '—' : `${hdN(u.ganho_interdialitico_medio)} kg`}</b>ganho interdialítico médio</div></div>
    <div class="toolbar">${ativo ? '<button class="sm" id="hdPresc">Ajustar prescrição</button><button class="sm" id="hdSoro">Nova sorologia</button><button class="sm" id="hdExame">Exames do mês</button>' : ''}
      ${ativo && hdRec() ? '<button class="sm" id="hdEncerrar">Encerrar programa</button>' : ''}<button class="sm" id="hdFechar">Fechar</button></div>
    <h4>Exames mensais</h4>${table([['Mês', (l) => esc(l.mes.split('-').reverse().join('/'))], ['Kt/V', (l) => `<span class="${l.ktv < 1.2 ? 'ps-alerta' : ''}">${hdN(l.ktv, 2)}</span>`],
      ['URR', (l) => `<span class="${l.urr < 65 ? 'ps-alerta' : ''}">${hdN(l.urr)}%</span>`], ['Ureia pré/pós', (l) => `${hdN(l.ureia_pre)} / ${hdN(l.ureia_pos)}`], ['Hb', (l) => hdN(l.hemoglobina)], ['Albumina', (l) => hdN(l.albumina)],
      ['Fósforo', (l) => hdN(l.fosforo)], ['Potássio', (l) => hdN(l.potassio)], ['Fora da meta', (l) => (l.fora_da_meta.length ? `<span class="ps-alerta small">${esc(l.fora_da_meta.join('; '))}</span>` : '—')]], p.exames)}
    <h4>Sessões (30 dias)</h4>${table([['Data', (s) => `${hdData(s.data)}<div class="sub">${s.turno}º turno</div>`], ['Máquina', (s) => (s.maquina ? esc(s.maquina.codigo) : '—')],
      ['Peso pré → pós', (s) => (s.peso_pre != null ? `${hdN(s.peso_pre)} → ${s.peso_pos != null ? hdN(s.peso_pos) : '…'} kg` : '—')], ['PA', (s) => (s.pa_pre ? `${esc(s.pa_pre)} → ${esc(s.pa_pos ?? '…')}` : '—')],
      ['UF', (s) => (s.uf_ml != null ? `${s.uf_ml} mL<div class="sub ${s.taxa_uf > 13 ? 'ps-alerta' : ''}">${hdN(s.taxa_uf)} mL/kg/h · ${s.duracao_min} min</div>` : s.meta_uf_ml != null ? `meta ${s.meta_uf_ml} mL` : '—')],
      ['Situação', (s) => `${badge(s.situacao)}${s.intercorrencias.length ? `<div class="sub ps-alerta">${s.intercorrencias.map((c) => esc(HD_COMP[c])).join(', ')}</div>` : ''}${s.interrupcao ? `<div class="sub">${esc(s.interrupcao)}</div>` : ''}${s.falta ? `<div class="sub">${esc(s.falta)}</div>` : ''}`],
      ['', (s) => hdBotoes(s)]], p.sessoes)}`;
  const acao = (sel, fn) => { if ($(sel)) $(sel).onclick = run(fn); };
  $('#hdFechar').onclick = () => { $('#hdDet').hidden = true; hdAberto = null; };
  $('#hdDet').querySelectorAll('[data-hd-fim]').forEach((b) => b.onclick = run(() => hdFinalizar(p.sessoes.find((s) => s.id === b.dataset.hdFim))));
  $('#hdDet').querySelectorAll('[data-hd-desinf]').forEach((b) => b.onclick = run(() => hdDesinfetar(p.sessoes.find((s) => s.id === b.dataset.hdDesinf))));
  acao('#hdPresc', async () => {
    const f = await ask('Ajustar prescrição', '<p class="muted small">Altere só o que mudou. Mudar o acesso pede a data do novo acesso.</p>', [
      { name: 'peso_seco', label: 'Peso seco (kg)', type: 'number', step: '0.1', value: pr.peso_seco }, { name: 'duracao_min', label: 'Duração (min)', type: 'number', step: '1', value: pr.duracao_min },
      { name: 'fluxo_sangue', label: 'Fluxo de sangue (mL/min)', type: 'number', step: '1', value: pr.fluxo_sangue }, { name: 'fluxo_dialisato', label: 'Fluxo de dialisato (mL/min)', type: 'number', step: '1', value: pr.fluxo_dialisato },
      { name: 'heparina_ui', label: 'Heparina (UI)', type: 'number', step: '1', value: pr.heparina_ui }, { name: 'escala', label: 'Escala', options: Object.entries(HD_ESCALA), value: pr.escala },
      { name: 'turno', label: 'Turno', options: [['1', '1º'], ['2', '2º'], ['3', '3º']], value: pr.turno }, { name: 'acesso', label: 'Acesso', options: Object.entries(HD_ACESSO), value: p.acesso.tipo },
      { name: 'acesso_desde', label: 'Acesso desde', type: 'date', value: p.acesso.desde }, { name: 'motivo', label: 'Motivo da mudança', required: true }]);
    if (!f) return;
    const b = { motivo: f.motivo };
    const nums = { peso_seco: hdPeso(f.peso_seco), duracao_min: Number(f.duracao_min), fluxo_sangue: Number(f.fluxo_sangue), fluxo_dialisato: Number(f.fluxo_dialisato), heparina_ui: Number(f.heparina_ui), turno: Number(f.turno) };
    for (const [k, v] of Object.entries(nums)) if (v !== pr[k]) b[k] = v;
    if (f.escala !== pr.escala) b.escala = f.escala;
    if (f.acesso !== p.acesso.tipo || f.acesso_desde !== p.acesso.desde) { b.acesso = f.acesso; b.acesso_desde = f.acesso_desde; }
    await api('POST', `/dialysis/patients/${p.id}/prescription`, b); toast('Prescrição ajustada'); hdAtualizar();
  });
  acao('#hdSoro', async () => {
    const r = [['nao_reagente', 'Não reagente'], ['reagente', 'Reagente']];
    const f = await ask('Nova sorologia', `<p class="muted small">Validade de 90 dias. Uma soroconversão avisa a CCIH${so.hbsag === 'reagente' ? '' : ' (HBsAg reagente passa a exigir máquina HBV)'}.</p>`, [
      { name: 'data_sorologia', label: 'Data da coleta', type: 'date', required: true, value: today() }, { name: 'hbsag', label: 'HBsAg', options: r, value: so.hbsag },
      { name: 'anti_hcv', label: 'Anti-HCV', options: r, value: so.anti_hcv }, { name: 'anti_hiv', label: 'Anti-HIV', options: r, value: so.anti_hiv }]);
    if (!f) return; const x = await api('POST', `/dialysis/patients/${p.id}/serology`, f); toast(x.aviso ?? 'Sorologia registrada', !!x.aviso); hdAtualizar();
  });
  acao('#hdExame', async () => {
    const cs = p.sessoes.filter((s) => s.situacao === 'concluida');
    if (!cs.length) return toast('Nenhuma sessão concluída nos últimos 30 dias para associar a coleta', true);
    const f = await ask('Exames do mês', '<p class="muted small">Ureia pré e pós da sessão da coleta: o Kt/V (Daugirdas) usa a duração, a UF e o peso pós dessa sessão.</p>', [
      { name: 'sessao_id', label: 'Sessão da coleta', options: cs.map((s) => [s.id, `${hdData(s.data)} · ${s.duracao_min} min · UF ${s.uf_ml} mL`]) },
      { name: 'ureia_pre', label: 'Ureia pré (mg/dL)', type: 'number', step: 'any', required: true }, { name: 'ureia_pos', label: 'Ureia pós (mg/dL)', type: 'number', step: 'any', required: true },
      { name: 'hemoglobina', label: 'Hemoglobina (g/dL)', type: 'number', step: 'any' }, { name: 'albumina', label: 'Albumina (g/dL)', type: 'number', step: 'any' },
      { name: 'fosforo', label: 'Fósforo (mg/dL)', type: 'number', step: 'any' }, { name: 'potassio', label: 'Potássio (mEq/L)', type: 'number', step: 'any' }]);
    if (!f) return;
    const b = { sessao_id: f.sessao_id };
    for (const k of ['ureia_pre', 'ureia_pos', 'hemoglobina', 'albumina', 'fosforo', 'potassio']) if (f[k]) b[k] = hdPeso(f[k]);
    const x = await api('POST', '/dialysis/labs', b);
    toast(`Kt/V ${hdN(x.exame.ktv, 2)} · URR ${hdN(x.exame.urr)}%${x.exame.fora_da_meta.length ? ` · ${x.exame.fora_da_meta.join('; ')}` : ''}`, !!x.exame.fora_da_meta.length); hdAtualizar();
  });
  acao('#hdEncerrar', async () => {
    const f = await ask('Encerrar programa', '', [{ name: 'situacao', label: 'Motivo', options: Object.entries(HD_ENC) }, { name: 'nota', label: 'Observação', required: true }]);
    if (!f) return; await api('POST', `/dialysis/patients/${p.id}/close`, f); toast('Programa encerrado'); hdAtualizar();
  });
});
const hdAtualizar = () => { loadDialysis(); if (hdAberto) hdDetalhe(hdAberto); };
$('#hdNovo').onclick = run(async () => {
  const b = await ask('Novo paciente na hemodiálise', '<p class="muted small">Busque o paciente pelo nome, prontuário, CPF ou telefone (cadastre antes em Pacientes, se for novo).</p>', [{ name: 'busca', label: 'Paciente', required: true }]);
  if (!b) return;
  const { pacientes } = await api('GET', `/patients?busca=${encodeURIComponent(b.busca)}`);
  if (!pacientes.length) return toast('Nenhum paciente encontrado', true);
  const r = [['nao_reagente', 'Não reagente'], ['reagente', 'Reagente']];
  const f = await ask('Novo paciente na hemodiálise', '<p class="muted small">Sorologia dos últimos 90 dias obrigatória. HBsAg reagente dialisa só em máquina dedicada HBV.</p>', [
    { name: 'paciente_id', label: 'Paciente', options: pacientes.map((x) => [x.id, `${x.nome}${x.prontuario ? ` · ${x.prontuario}` : ''}`]) }, { name: 'nefrologista', label: 'Nefrologista', required: true },
    { name: 'acesso', label: 'Acesso vascular', options: Object.entries(HD_ACESSO) }, { name: 'acesso_desde', label: 'Acesso desde', type: 'date', required: true },
    { name: 'peso_seco', label: 'Peso seco (kg)', type: 'number', step: '0.1', required: true }, { name: 'duracao_min', label: 'Duração (min)', type: 'number', step: '1', value: 240 },
    { name: 'fluxo_sangue', label: 'Fluxo de sangue (mL/min)', type: 'number', step: '1', value: 350 }, { name: 'fluxo_dialisato', label: 'Fluxo de dialisato (mL/min)', type: 'number', step: '1', value: 500 },
    { name: 'heparina_ui', label: 'Heparina (UI)', type: 'number', step: '1', value: 5000 }, { name: 'escala', label: 'Escala', options: Object.entries(HD_ESCALA) },
    { name: 'turno', label: 'Turno', options: [['1', '1º'], ['2', '2º'], ['3', '3º']] }, { name: 'data_sorologia', label: 'Data da sorologia', type: 'date', required: true },
    { name: 'hbsag', label: 'HBsAg', options: r }, { name: 'anti_hcv', label: 'Anti-HCV', options: r }, { name: 'anti_hiv', label: 'Anti-HIV', options: r }, { name: 'inicio', label: 'Início no programa', type: 'date', value: today() }]);
  if (!f) return;
  const p = await api('POST', '/dialysis/patients', { ...f, peso_seco: hdPeso(f.peso_seco), duracao_min: Number(f.duracao_min), fluxo_sangue: Number(f.fluxo_sangue), fluxo_dialisato: Number(f.fluxo_dialisato),
    heparina_ui: Number(f.heparina_ui), turno: Number(f.turno), sessoes_semana: 3, inicio: f.inicio || today() });
  toast(`${p.codigo} incluído no programa`); loadDialysis(); hdDetalhe(p.id);
});
$('#hdMaquina').onclick = run(async () => {
  const f = await ask('Nova máquina', '', [{ name: 'codigo', label: 'Código (ex.: M05)', required: true }, { name: 'modelo', label: 'Modelo', required: true }, { name: 'serie', label: 'Número de série', required: true },
    { name: 'dedicada', label: 'Dedicação', options: [['comum', 'Comum'], ['hbv', 'Exclusiva HBsAg reagente']] }]);
  if (!f) return; const m = await api('POST', '/dialysis/machines', f); toast(`Máquina ${m.codigo} cadastrada`); loadDialysis();
});
$('#hdRefresh').onclick = () => loadDialysis();
$('#hdSituacao').onchange = () => loadDialysis();
$('#hdDia').onchange = () => loadDialysis();

// ------------------------------------------------------------------ Home Care
const HC_CAT = { medico: 'Médico', enfermeiro: 'Enfermeiro', tecnico_enfermagem: 'Técnico de enfermagem', fisioterapia: 'Fisioterapia', fonoaudiologia: 'Fonoaudiologia', nutricao: 'Nutrição', psicologia: 'Psicologia' };
const HC_ORIG = { alta_hospitalar: 'Alta hospitalar', ambulatorio: 'Ambulatório', pronto_atendimento: 'Pronto-atendimento', externo: 'Encaminhamento externo' };
const HC_FALTA = { paciente_ausente: 'Paciente ausente', paciente_internado: 'Paciente internado', recusa: 'Recusa', equipe_indisponivel: 'Equipe indisponível', acesso: 'Sem acesso ao domicílio', outros: 'Outros' };
const HC_ALTA = { melhora: 'Melhora', obito: 'Óbito', internacao_prolongada: 'Internação prolongada', mudanca: 'Mudança de endereço', a_pedido: 'A pedido', outros: 'Outros' };
const HC_CX = { alta: 'Alta', media: 'Média', baixa: 'Baixa' };
const hcRec = () => ['admin', 'recepcao'].includes(state.me.papel);
const hcFar = () => ['admin', 'farmacia'].includes(state.me.papel);
const hcData = (d) => (d ? d.split('-').reverse().join('/') : '—');
const hcSegunda = (d) => { const x = new Date(`${d}T12:00:00Z`); return addDays(d, -((x.getUTCDay() + 6) % 7)); };
let hcAberto = null;
const hcPlanoCampos = (plano = []) => Object.entries(HC_CAT).map(([k, v]) => ({ name: `vs_${k}`, label: `${v} (visitas por semana)`, type: 'number', step: '1', value: plano.find((p) => p.categoria === k)?.visitas_semana ?? 0 }));
const hcPlanoLer = (f) => Object.keys(HC_CAT).map((k) => ({ categoria: k, visitas_semana: Number(f[`vs_${k}`] || 0) }));
const hcRegistrar = async (v, depois) => {
  const r = await ask(`Registrar visita · ${HC_CAT[v.categoria]}`, `<p class="muted small">${hcData(v.data)}</p>`, [{ name: 'resultado', label: 'Resultado', options: [['realizada', 'Realizada'], ['nao_realizada', 'Não realizada']] }]);
  if (!r) return;
  let body;
  if (r.resultado === 'realizada') {
    const f = await ask('Visita realizada', '<p class="muted small">Intercorrência: preencha só se houve (queda, dor não controlada, sangramento, piora respiratória...). Aparece no painel.</p>', [
      { name: 'profissional', label: 'Profissional', required: true }, { name: 'duracao_min', label: 'Duração (min)', type: 'number', step: '1', required: true, value: 60 },
      { name: 'evolucao', label: 'Evolução', type: 'textarea', rows: 5, required: true }, { name: 'intercorrencia', label: 'Intercorrência (opcional)', type: 'textarea', rows: 2 }]);
    if (!f) return;
    body = { resultado: 'realizada', profissional: f.profissional, duracao_min: Number(f.duracao_min), evolucao: f.evolucao, ...(f.intercorrencia ? { intercorrencia: f.intercorrencia } : {}) };
  } else {
    const f = await ask('Visita não realizada', '', [{ name: 'motivo', label: 'Motivo', options: Object.entries(HC_FALTA) }, { name: 'nota', label: 'Observação (opcional)' }]);
    if (!f) return;
    body = { resultado: 'nao_realizada', motivo: f.motivo, ...(f.nota ? { nota: f.nota } : {}) };
  }
  const p = await api('POST', `/homecare/visits/${v.id}/record`, body);
  toast(p.aviso ?? 'Visita registrada', !!p.aviso); depois();
};
const loadHomeCare = run(async () => {
  $('#hcNova').hidden = !hcRec(); $('#hcGerar').hidden = !hcRec(); $('#hcSemana').hidden = !hcRec();
  if (!$('#hcDia').value) $('#hcDia').value = today();
  if (!$('#hcSemana').options.length) {
    const s = hcSegunda(today());
    $('#hcSemana').innerHTML = [0, 7, 14, 21].map((n, i) => `<option value="${addDays(s, n)}">${['Esta semana', 'Próxima semana', 'Daqui a 2 semanas', 'Daqui a 3 semanas'][i]} (${hcData(addDays(s, n)).slice(0, 5)})</option>`).join('');
  }
  const [p, l, d] = await Promise.all([api('GET', '/homecare/dashboard'), api('GET', `/homecare/admissions?situacao=${$('#hcSituacao').value}`), api('GET', `/homecare/visits?data=${$('#hcDia').value}`)]);
  const s = p.semana;
  $('#hcResumo').innerHTML = `<div><b>${p.ativos}</b>em atendimento</div><div><b>${p.por_complexidade.alta} · ${p.por_complexidade.media} · ${p.por_complexidade.baixa}</b>alta · média · baixa complexidade</div>
    <div><b>${p.suspensos}</b>suspensos (internados)</div><div><b>${s.realizadas} de ${s.previstas}</b>visitas da semana realizadas</div>
    <div class="${p.visitas_atrasadas ? 'err' : ''}"><b>${p.visitas_atrasadas}</b>visitas atrasadas sem registro</div><div class="${s.admissoes_sem_agenda ? 'warn' : ''}"><b>${s.admissoes_sem_agenda}</b>ativos sem agenda nesta semana</div>
    <div class="${p.aderencia_baixa.length ? 'warn' : ''}"><b>${p.aderencia_baixa.length}</b>com aderência ao plano abaixo de 80%</div><div class="${p.intercorrencias_7_dias.length ? 'err' : ''}"><b>${p.intercorrencias_7_dias.length}</b>intercorrências em 7 dias</div>`;
  $('#hcAlertas').innerHTML = (p.intercorrencias_7_dias.length || p.aderencia_baixa.length)
    ? `${p.intercorrencias_7_dias.map((i) => `<div class="ps-alerta small">⚠ ${hcData(i.data)} · ${esc(i.admissao.codigo)} ${esc(i.admissao.paciente)} · ${esc(HC_CAT[i.categoria])}: ${esc(i.nota)}</div>`).join('')}
       ${p.aderencia_baixa.map((a) => `<div class="small">Aderência de ${num(a.aderencia_pct)}% em 28 dias: ${esc(a.codigo)} ${esc(a.paciente)}</div>`).join('')}` : '<p class="muted small">Sem intercorrências nem aderência baixa.</p>';
  $('#hcAgenda').innerHTML = table([
    ['Paciente', (v) => `<b>${esc(v.admissao.paciente)}</b><div class="sub">${esc(v.admissao.codigo)} · complexidade ${esc(HC_CX[v.admissao.complexidade])}</div>`],
    ['Endereço', (v) => `${esc(v.admissao.endereco)}${v.admissao.regiao ? `<div class="sub">${esc(v.admissao.regiao)}</div>` : ''}`],
    ['Cuidador', (v) => `${esc(v.admissao.cuidador)}<div class="sub">${esc(v.admissao.cuidador_telefone)}</div>`],
    ['Categoria', (v) => `${esc(HC_CAT[v.categoria])}${v.avulsa ? ' <span class="sub">(avulsa)</span>' : ''}`],
    ['Situação', (v) => `${badge(v.situacao)}${v.profissional ? `<div class="sub">${esc(v.profissional)}</div>` : ''}${v.motivo ? `<div class="sub">${esc(HC_FALTA[v.motivo])}</div>` : ''}${v.intercorrencia ? '<div class="sub ps-alerta">intercorrência</div>' : ''}`],
    ['', (v) => (v.situacao === 'agendada' ? `<button class="sm" data-hc-reg="${v.id}">Registrar</button>${hcRec() ? `<button class="sm" data-hc-canc="${v.id}">Cancelar</button>` : ''}` : `<button class="sm" data-hc-abrir="${v.admissao.id}">Abrir</button>`)],
  ], d.visitas);
  $('#hcAgenda').querySelectorAll('[data-hc-reg]').forEach((b) => b.onclick = run(async () => { const v = d.visitas.find((x) => x.id === b.dataset.hcReg); await hcRegistrar({ ...v, data: d.data }, hcAtualizar); }));
  $('#hcAgenda').querySelectorAll('[data-hc-canc]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Cancelar visita', '', [{ name: 'motivo', label: 'Motivo', required: true }]); if (!f) return;
    await api('POST', `/homecare/visits/${b.dataset.hcCanc}/cancel`, f); toast('Visita cancelada'); hcAtualizar();
  }));
  $('#hcAgenda').querySelectorAll('[data-hc-abrir]').forEach((b) => b.onclick = () => hcDetalhe(b.dataset.hcAbrir));
  $('#hcAdmissoes').innerHTML = table([
    ['Admissão', (a) => `<b>${esc(a.codigo)}</b> ${esc(a.paciente.nome)}<div class="sub">${esc(a.diagnostico)}</div>`],
    ['Complexidade', (a) => esc(HC_CX[a.complexidade])], ['Plano', (a) => a.plano.filter((x) => x.visitas_semana).map((x) => `${esc(HC_CAT[x.categoria])} ${x.visitas_semana}x`).join('<br>')],
    ['Aderência 28 dias', (a) => (a.aderencia_pct == null ? '—' : `<span class="${a.aderencia_pct < 80 ? 'ps-alerta' : ''}">${num(a.aderencia_pct)}%</span>`)],
    ['Próxima visita', (a) => `${hcData(a.proxima_visita)}${a.visitas_atrasadas ? `<div class="sub ps-alerta">${a.visitas_atrasadas} atrasada(s)</div>` : ''}`],
    ['Situação', (a) => `${badge(a.situacao)}<div class="sub">${a.dias_em_atendimento} dia(s)</div>`], ['', (a) => `<button class="sm" data-hc-abrir="${a.id}">Abrir</button>`],
  ], l.admissoes);
  $('#hcAdmissoes').querySelectorAll('[data-hc-abrir]').forEach((b) => b.onclick = () => hcDetalhe(b.dataset.hcAbrir));
});
const hcDetalhe = run(async (id) => {
  const a = await api('GET', `/homecare/admissions/${id}`);
  hcAberto = id;
  const ativo = a.situacao === 'ativo', aberta = a.situacao !== 'alta';
  $('#hcDet').hidden = false;
  $('#hcDet').innerHTML = `<h3>${esc(a.codigo)} · ${esc(a.paciente.nome)} ${badge(a.situacao)}</h3>
    <p class="small">${esc(a.diagnostico)} · complexidade ${esc(HC_CX[a.complexidade])} · ${esc(HC_ORIG[a.origem])} · médico responsável ${esc(a.medico)} · início ${hcData(a.inicio)} (${a.dias_em_atendimento} dia(s))</p>
    <p class="small">${esc(a.endereco)}${a.regiao ? ` · ${esc(a.regiao)}` : ''} · cuidador ${esc(a.cuidador)} ${esc(a.cuidador_telefone)}</p>
    ${a.suspensao ? `<p class="small ps-alerta"><b>Suspensa:</b> ${esc(a.suspensao.motivo)} (${dataHora(a.suspensao.em)})</p>` : ''}
    ${a.alta ? `<p class="small"><b>Alta (${esc(HC_ALTA[a.alta.motivo])}):</b> ${esc(a.alta.nota)} — ${esc(a.alta.por)} em ${dataHora(a.alta.em)}</p>` : ''}
    <div class="toolbar">${aberta && hcRec() ? '<button class="sm" id="hcPlano">Ajustar plano</button>' : ''}${ativo ? '<button class="sm" id="hcAvulsa">Visita avulsa</button>' : ''}
      ${aberta && hcFar() ? '<button class="sm" id="hcEnviar">Enviar insumo</button>' : ''}${hcFar() && a.insumos_no_domicilio.length ? '<button class="sm" id="hcDevolver">Devolver insumo</button>' : ''}
      ${ativo && hcRec() ? '<button class="sm" id="hcSuspender">Suspender (internação)</button>' : ''}${a.situacao === 'suspenso' && hcRec() ? '<button class="sm primary" id="hcReativar">Reativar</button>' : ''}
      ${aberta && hcRec() ? '<button class="sm" id="hcAlta">Dar alta</button>' : ''}<button class="sm" id="hcFechar">Fechar</button></div>
    <h4>Plano e aderência (${hcData(a.aderencia.desde)} a hoje, ${a.aderencia.dias} dia(s))</h4>
    ${table([['Categoria', (c) => esc(HC_CAT[c.categoria])], ['Visitas por semana', (c) => c.visitas_semana], ['Esperadas', (c) => c.esperadas], ['Realizadas', (c) => c.realizadas],
      ['Aderência', (c) => (c.pct == null ? (a.aderencia.dias < 7 ? '<span class="sub">a partir de 7 dias</span>' : '—') : `<span class="${c.pct < 80 ? 'ps-alerta' : ''}">${num(c.pct)}%</span>`)]], a.aderencia.categorias)}
    ${a.insumos_no_domicilio.length ? `<h4>Insumos no domicílio</h4>${table([['Item', (i) => `${esc(i.nome)}<div class="sub">${esc(i.codigo)}</div>`], ['Enviado', (i) => `${num(i.enviado)} ${esc(i.unidade)}`],
      ['Devolvido', (i) => `${num(i.devolvido)} ${esc(i.unidade)}`], ['No domicílio', (i) => `<b>${num(i.saldo)} ${esc(i.unidade)}</b>`]], a.insumos_no_domicilio)}` : ''}
    <h4>Visitas (últimos 60 dias e agendadas)</h4>
    ${table([['Data', (v) => `${hcData(v.data)}${v.atrasada ? '<div class="sub ps-alerta">atrasada</div>' : ''}`], ['Categoria', (v) => `${esc(HC_CAT[v.categoria])}${v.avulsa ? ' <span class="sub">(avulsa)</span>' : ''}`],
      ['Registro', (v) => (v.situacao === 'realizada' ? `${esc(v.profissional)} · ${v.duracao_min} min<div class="sub">${esc(v.evolucao)}</div>${v.intercorrencia ? `<div class="sub ps-alerta">⚠ ${esc(v.intercorrencia)}</div>` : ''}`
        : v.motivo ? `${esc(HC_FALTA[v.motivo])}${v.nota ? `<div class="sub">${esc(v.nota)}</div>` : ''}` : v.nota ? `<span class="sub">${esc(v.nota)}</span>` : '—')],
      ['Situação', (v) => badge(v.situacao)], ['', (v) => (v.situacao === 'agendada' ? `<button class="sm" data-hc-vreg="${v.id}">Registrar</button>` : '')]], a.visitas)}
    ${a.insumos.length ? `<h4>Movimentos de insumos</h4>${table([['Quando', (s) => dataHora(s.em)], ['Tipo', (s) => (s.tipo === 'envio' ? 'Envio' : 'Devolução')], ['Item', (s) => esc(s.item.nome)],
      ['Quantidade', (s) => `${num(s.quantidade)} ${esc(s.item.unidade)}`], ['Por', (s) => `${esc(s.por)}${s.nota ? `<div class="sub">${esc(s.nota)}</div>` : ''}`]], a.insumos)}` : ''}`;
  const acao = (sel, fn) => { if ($(sel)) $(sel).onclick = run(fn); };
  $('#hcFechar').onclick = () => { $('#hcDet').hidden = true; hcAberto = null; };
  $('#hcDet').querySelectorAll('[data-hc-vreg]').forEach((b) => b.onclick = run(() => hcRegistrar(a.visitas.find((v) => v.id === b.dataset.hcVreg), hcAtualizar)));
  acao('#hcPlano', async () => {
    const f = await ask('Ajustar plano', '<p class="muted small">Complexidade alta exige médico e enfermeiro. A mudança vale para as próximas agendas geradas.</p>', [
      { name: 'complexidade', label: 'Complexidade', options: Object.entries(HC_CX), value: a.complexidade }, ...hcPlanoCampos(a.plano)]);
    if (!f) return; await api('POST', `/homecare/admissions/${a.id}/plan`, { complexidade: f.complexidade, plano: hcPlanoLer(f) }); toast('Plano ajustado'); hcAtualizar();
  });
  acao('#hcAvulsa', async () => {
    const f = await ask('Visita avulsa (já realizada)', '', [{ name: 'categoria', label: 'Categoria', options: Object.entries(HC_CAT) }, { name: 'data', label: 'Data', type: 'date', required: true, value: today() },
      { name: 'profissional', label: 'Profissional', required: true }, { name: 'duracao_min', label: 'Duração (min)', type: 'number', step: '1', required: true, value: 45 },
      { name: 'evolucao', label: 'Evolução', type: 'textarea', rows: 5, required: true }, { name: 'intercorrencia', label: 'Intercorrência (opcional)', type: 'textarea', rows: 2 }]);
    if (!f) return;
    await api('POST', `/homecare/admissions/${a.id}/visits`, { categoria: f.categoria, data: f.data, profissional: f.profissional, duracao_min: Number(f.duracao_min), evolucao: f.evolucao, ...(f.intercorrencia ? { intercorrencia: f.intercorrencia } : {}) });
    toast('Visita registrada'); hcAtualizar();
  });
  const insumo = async (titulo, rota, itens) => {
    const f = await ask(titulo, '', [{ name: 'item_codigo', label: 'Item', options: itens }, { name: 'quantidade', label: 'Quantidade', type: 'number', step: 'any', required: true }, { name: 'nota', label: 'Observação (opcional)' }]);
    if (!f) return;
    const r = await api('POST', `/homecare/admissions/${a.id}/${rota}`, { item_codigo: f.item_codigo, quantidade: Number(String(f.quantidade).replace(',', '.')), ...(f.nota ? { nota: f.nota } : {}) });
    toast(r.aviso ?? 'Estoque atualizado', !!r.aviso); hcAtualizar();
  };
  acao('#hcEnviar', async () => { const { itens } = await api('GET', '/inventory'); await insumo('Enviar insumo ao domicílio', 'supplies', itens.filter((i) => i.disponivel > 0).map((i) => [i.codigo, `${i.nome} · disponível ${num(i.disponivel)} ${i.unidade}`])); });
  acao('#hcDevolver', () => insumo('Devolução do domicílio', 'supplies/return', a.insumos_no_domicilio.map((i) => [i.codigo, `${i.nome} · no domicílio ${num(i.saldo)} ${i.unidade}`])));
  acao('#hcSuspender', async () => {
    const f = await ask('Suspender atendimento', '<p class="muted small">Use quando o paciente for internado. As visitas agendadas a partir de hoje são canceladas.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]); if (!f) return;
    const r = await api('POST', `/homecare/admissions/${a.id}/suspend`, f); toast(`Suspensa: ${r.visitas_canceladas} visita(s) cancelada(s)`); hcAtualizar();
  });
  acao('#hcReativar', async () => { await api('POST', `/homecare/admissions/${a.id}/resume`, {}); toast('Atendimento reativado: gere a agenda da semana'); hcAtualizar(); });
  acao('#hcAlta', async () => {
    const f = await ask('Alta do home care', '<p class="muted small">As visitas agendadas a partir de hoje são canceladas.</p>', [{ name: 'motivo', label: 'Motivo', options: Object.entries(HC_ALTA) }, { name: 'nota', label: 'Resumo da alta', type: 'textarea', rows: 3, required: true }]);
    if (!f) return; const r = await api('POST', `/homecare/admissions/${a.id}/discharge`, f); toast(r.aviso ?? 'Alta registrada', !!r.aviso); hcAtualizar();
  });
});
const hcAtualizar = () => { loadHomeCare(); if (hcAberto) hcDetalhe(hcAberto); };
$('#hcNova').onclick = run(async () => {
  const b = await ask('Nova admissão no home care', '<p class="muted small">Busque o paciente pelo nome, prontuário, CPF ou telefone (cadastre antes em Pacientes, se for novo).</p>', [{ name: 'busca', label: 'Paciente', required: true }]);
  if (!b) return;
  const { pacientes } = await api('GET', `/patients?busca=${encodeURIComponent(b.busca)}`);
  if (!pacientes.length) return toast('Nenhum paciente encontrado', true);
  const sn = [['sim', 'Sim'], ['nao', 'Não']];
  const f = await ask('Nova admissão no home care', '<p class="muted small">Elegibilidade: as três condições são obrigatórias. Complexidade alta exige médico e enfermeiro no plano.</p>', [
    { name: 'paciente_id', label: 'Paciente', options: pacientes.map((x) => [x.id, `${x.nome}${x.prontuario ? ` · ${x.prontuario}` : ''}`]) },
    { name: 'origem', label: 'Origem', options: Object.entries(HC_ORIG) }, { name: 'complexidade', label: 'Complexidade', options: Object.entries(HC_CX), value: 'media' },
    { name: 'diagnostico', label: 'Diagnóstico / motivo', required: true }, { name: 'medico', label: 'Médico responsável', required: true },
    { name: 'endereco', label: 'Endereço completo', required: true }, { name: 'regiao', label: 'Região (para a rota da equipe)' },
    { name: 'cuidador', label: 'Cuidador', required: true }, { name: 'cuidador_telefone', label: 'Telefone do cuidador', required: true },
    { name: 'el_cuidador', label: 'Cuidador definido e treinado?', options: sn }, { name: 'el_domicilio', label: 'Domicílio com energia, água e acesso?', options: sn },
    { name: 'el_termo', label: 'Termo de consentimento assinado?', options: sn }, { name: 'inicio', label: 'Início', type: 'date', value: today() }, ...hcPlanoCampos()]);
  if (!f) return;
  const a = await api('POST', '/homecare/admissions', { paciente_id: f.paciente_id, origem: f.origem, complexidade: f.complexidade, diagnostico: f.diagnostico, medico: f.medico,
    endereco: f.endereco, ...(f.regiao ? { regiao: f.regiao } : {}), cuidador: f.cuidador, cuidador_telefone: f.cuidador_telefone, inicio: f.inicio || today(),
    elegibilidade: { cuidador: f.el_cuidador === 'sim', domicilio: f.el_domicilio === 'sim', termo: f.el_termo === 'sim' }, plano: hcPlanoLer(f) });
  toast(`Admissão ${a.codigo} aberta: gere a agenda da semana`); loadHomeCare(); hcDetalhe(a.id);
});
$('#hcGerar').onclick = run(async () => {
  const r = await api('POST', '/homecare/schedule', { semana: $('#hcSemana').value });
  toast(`${r.visitas_criadas} visita(s) criada(s) de ${hcData(r.semana)} a ${hcData(r.ate)}`); hcAtualizar();
});
$('#hcRefresh').onclick = () => loadHomeCare();
$('#hcSituacao').onchange = () => loadHomeCare();
$('#hcDia').onchange = () => loadHomeCare();

// ------------------------------------------------------------------ Check-up
const CK_ETAPA = { agendando: 'agendando', em_exames: 'em exames', aguardando_devolutiva: 'aguardando devolutiva', pronto_para_concluir: 'pronto para concluir', concluido: 'concluído', cancelado: 'cancelado',
  pendente: 'pendente', agendado: 'agendado', realizado: 'realizado', dispensado: 'dispensado' };
const ckAdm = () => state.me.papel === 'admin';
const ckRec = () => ['admin', 'recepcao'].includes(state.me.papel);
const ckData = (d) => (d ? d.split('-').reverse().join('/') : '—');
const ckEtapa = (e) => `<span class="badge">${esc(CK_ETAPA[e] ?? e)}</span>`;
let ckAberto = null, ckPacotes = [];
const loadCheckup = run(async () => {
  $('#ckNovoPacote').hidden = !ckAdm(); $('#ckNovo').hidden = !ckRec();
  const [p, k, l] = await Promise.all([api('GET', '/checkup/dashboard'), api('GET', '/checkup/packages'), api('GET', `/checkup/orders?situacao=${$('#ckSituacao').value}`)]);
  ckPacotes = k.pacotes;
  const et = (e) => p.por_etapa[e] ?? 0;
  $('#ckResumo').innerHTML = `<div><b>${p.abertos}</b>pedidos abertos</div><div><b>${et('agendando')}</b>agendando</div><div><b>${et('em_exames')}</b>em exames</div>
    <div><b>${et('aguardando_devolutiva')}</b>aguardando devolutiva</div><div class="${et('pronto_para_concluir') ? 'warn' : ''}"><b>${et('pronto_para_concluir')}</b>prontos para concluir</div>
    <div class="${p.vencidos.length ? 'err' : ''}"><b>${p.vencidos.length}</b>vencidos</div><div class="${p.vencem_em_7_dias.length ? 'warn' : ''}"><b>${p.vencem_em_7_dias.length}</b>vencem em 7 dias</div>
    <div><b>${p.mes.concluidos}</b>concluídos no mês${p.mes.dias_medios_ate_concluir != null ? ` (${num(p.mes.dias_medios_ate_concluir)} dias em média)` : ''}</div>`;
  $('#ckPacotesLista').innerHTML = table([
    ['Pacote', (x) => `<b>${esc(x.codigo)}</b> ${esc(x.nome)}${x.descricao ? `<div class="sub">${esc(x.descricao)}</div>` : ''}`],
    ['Itens', (x) => x.itens.map((i) => `${esc(i.procedimento.nome)}${i.devolutiva ? ' <span class="sub">(devolutiva)</span>' : ''}`).join('<br>')],
    ['Preço', (x) => `${brl(x.preco)}<div class="sub">avulso ${brl(x.preco_avulso)}${x.desconto_pct != null ? ` · desconto ${num(x.desconto_pct)}%` : ''}</div>`],
    ['Validade', (x) => `${x.validade_dias} dias`],
    ['Receita 12 meses', (x) => { const r = p.por_pacote.find((y) => y.codigo === x.codigo); return r ? `${brl(r.receita_12_meses)}<div class="sub">${r.abertos} aberto(s), ${r.concluidos} concluído(s)</div>` : '—'; }],
    ['Situação', (x) => badge(x.ativo ? 'ativo' : 'inativo')], ['', (x) => (ckAdm() ? `<button class="sm" data-ck-pk="${x.id}">Ajustar</button>` : '')],
  ], ckPacotes);
  document.querySelectorAll('#ckPacotesLista [data-ck-pk]').forEach((b) => b.onclick = run(async () => {
    const x = ckPacotes.find((y) => y.id === b.dataset.ckPk);
    const f = await ask(`Ajustar ${x.codigo}`, '<p class="muted small">O novo preço vale para pedidos abertos daqui em diante; os pedidos já abertos mantêm o preço e o rateio.</p>', [
      { name: 'preco', label: 'Preço (R$)', type: 'number', step: '0.01', value: x.preco }, { name: 'validade_dias', label: 'Validade (dias)', type: 'number', step: '1', value: x.validade_dias },
      { name: 'ativo', label: 'Situação', options: [['1', 'Ativo'], ['0', 'Inativo']], value: x.ativo ? '1' : '0' }]);
    if (!f) return;
    await api('POST', `/checkup/packages/${x.id}`, { preco: reaisCampo(f.preco), validade_dias: Number(f.validade_dias), ativo: f.ativo === '1' }); toast('Pacote ajustado'); loadCheckup();
  }));
  $('#ckPedidos').innerHTML = table([
    ['Pedido', (x) => `<b>${esc(x.codigo)}</b> ${esc(x.paciente.nome)}<div class="sub">${esc(x.pacote.nome)}${x.empresa ? ` · ${esc(x.empresa)}` : ''}</div>`],
    ['Preço', (x) => brl(x.preco)],
    ['Itens', (x) => `${x.resumo.realizados + x.resumo.dispensados} de ${x.resumo.itens} feitos<div class="sub">${x.resumo.pendentes} a agendar</div>`],
    ['Validade', (x) => `<span class="${x.vencido ? 'ps-alerta' : ''}">${ckData(x.validade)}</span>${x.dias_para_vencer != null ? `<div class="sub ${x.dias_para_vencer <= 7 ? 'ps-alerta' : ''}">${x.vencido ? 'vencido' : `${x.dias_para_vencer} dia(s)`}</div>` : ''}`],
    ['Etapa', (x) => ckEtapa(x.etapa)], ['', (x) => `<button class="sm" data-ck-abrir="${x.id}">Abrir</button>`],
  ], l.pedidos);
  document.querySelectorAll('#ckPedidos [data-ck-abrir]').forEach((b) => b.onclick = () => ckDetalhe(b.dataset.ckAbrir));
});
const ckDetalhe = run(async (id) => {
  const p = await api('GET', `/checkup/orders/${id}`);
  ckAberto = id;
  const aberto = p.situacao === 'aberto';
  $('#ckDet').hidden = false;
  $('#ckDet').innerHTML = `<h3>${esc(p.codigo)} · ${esc(p.paciente.nome)} ${ckEtapa(p.etapa)}</h3>
    <p class="small">${esc(p.pacote.codigo)} ${esc(p.pacote.nome)} · ${brl(p.preco)}${p.empresa ? ` · empresa ${esc(p.empresa)}` : ''} · prontuário ${esc(p.paciente.prontuario ?? '—')} · aberto por ${esc(p.por)}</p>
    <p class="small ${p.vencido ? 'ps-alerta' : ''}">Válido até ${ckData(p.validade)}${p.vencido ? ' (vencido: os itens não podem mais ser vinculados)' : ''}</p>
    ${p.encerramento ? `<p class="small"><b>${p.situacao === 'cancelado' ? 'Cancelamento' : 'Conclusão'}:</b> ${esc(p.encerramento.nota ?? '')} — ${esc(p.encerramento.por)} em ${dataHora(p.encerramento.em)}</p>` : ''}
    <div class="toolbar">${aberto && ckRec() ? '<button class="sm primary" id="ckConcluir">Concluir</button>' : ''}${aberto && ckAdm() ? '<button class="sm" id="ckCancelar">Cancelar pedido</button>' : ''}<button class="sm" id="ckFechar">Fechar</button></div>
    <p class="muted small">Agende cada item pela agenda normal (com o mesmo paciente) e vincule aqui. Na vinculação, o valor particular previsto do agendamento passa a ser a parte do item no preço do pacote. A devolutiva só depois de todos os exames.</p>
    ${table([['#', (i) => i.numero], ['Item', (i) => `${esc(i.procedimento.nome)}<div class="sub">${esc(i.procedimento.codigo)}${i.devolutiva ? ' · devolutiva' : ''}</div>`], ['Parte do preço', (i) => brl(i.parte)],
      ['Agendamento', (i) => (i.agendamento ? `${esc(i.agendamento.protocolo)} · ${dataHora(i.agendamento.inicio)}<div class="sub">${esc(i.agendamento.situacao)}${i.agendamento.financeiro ? ` · ${esc(i.agendamento.financeiro.situacao.replace(/_/g, " "))} ${brl(i.agendamento.financeiro.valor_previsto)}` : ''}</div>`
        : i.dispensa ? `<span class="sub">${esc(i.dispensa.motivo)} — ${esc(i.dispensa.por)}</span>` : '—')],
      ['Etapa', (i) => `${ckEtapa(i.etapa)}${i.ultimo_agendamento_inativo ? `<div class="sub ps-alerta">último agendamento ${esc(i.ultimo_agendamento_inativo)}</div>` : ''}`],
      ['', (i) => (aberto && i.etapa === 'pendente' ? `${ckRec() ? `<button class="sm" data-ck-vinc="${i.id}">Vincular</button>` : ''}${ckAdm() && !i.devolutiva ? `<button class="sm" data-ck-disp="${i.id}">Dispensar</button>` : ''}` : '')]], p.itens)}`;
  const acao = (sel, fn) => { if ($(sel)) $(sel).onclick = run(fn); };
  $('#ckFechar').onclick = () => { $('#ckDet').hidden = true; ckAberto = null; };
  acao('#ckConcluir', async () => { if (!(await ask('Concluir check-up', '<p class="muted small">Todos os itens precisam estar realizados ou dispensados.</p>'))) return; await api('POST', `/checkup/orders/${p.id}/complete`, {}); toast('Check-up concluído'); ckAtualizar(); });
  acao('#ckCancelar', async () => { const f = await ask('Cancelar pedido', '<p class="muted small">Os agendamentos já vinculados não são cancelados automaticamente.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]); if (!f) return; await api('POST', `/checkup/orders/${p.id}/cancel`, f); toast('Pedido cancelado'); ckAtualizar(); });
  $('#ckDet').querySelectorAll('[data-ck-vinc]').forEach((b) => b.onclick = run(async () => {
    const i = p.itens.find((x) => x.id === b.dataset.ckVinc);
    const cs = i.candidatos ?? [];
    if (!cs.length) return toast(`Nenhum agendamento ativo de ${i.procedimento.nome} para ${p.paciente.nome} até ${ckData(p.validade)}: agende pela agenda e volte aqui`, 'err');
    const f = await ask(`Vincular ${i.procedimento.nome}`, `<p class="muted small">Parte do pacote: ${brl(i.parte)}.</p>`, [{ name: 'agendamento_id', label: 'Agendamento', options: cs.map((c) => [c.id, `${c.protocolo} · ${dataHora(c.inicio)} · ${c.situacao}`]) }]);
    if (!f) return; await api('POST', `/checkup/items/${i.id}/link`, f); toast('Item vinculado'); ckAtualizar();
  }));
  $('#ckDet').querySelectorAll('[data-ck-disp]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Dispensar item', '<p class="muted small">Ex.: exame recente feito em outro serviço. O preço do pacote não muda.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]); if (!f) return;
    await api('POST', `/checkup/items/${b.dataset.ckDisp}/waive`, f); toast('Item dispensado'); ckAtualizar();
  }));
});
const ckAtualizar = () => { loadCheckup(); if (ckAberto) ckDetalhe(ckAberto); };
$('#ckNovo').onclick = run(async () => {
  const ativos = ckPacotes.filter((x) => x.ativo);
  if (!ativos.length) return toast('Nenhum pacote ativo', 'err');
  const b = await ask('Novo pedido de check-up', '<p class="muted small">Busque o paciente pelo nome, prontuário, CPF ou telefone (cadastre antes em Pacientes, se for novo).</p>', [{ name: 'busca', label: 'Paciente', required: true }]);
  if (!b) return;
  const { pacientes } = await api('GET', `/patients?busca=${encodeURIComponent(b.busca)}`);
  if (!pacientes.length) return toast('Nenhum paciente encontrado', 'err');
  const f = await ask('Novo pedido de check-up', '', [{ name: 'paciente_id', label: 'Paciente', options: pacientes.map((x) => [x.id, `${x.nome}${x.prontuario ? ` · ${x.prontuario}` : ''}${x.data_nascimento ? ` · ${ckData(x.data_nascimento)}` : ''}`]) },
    { name: 'pacote_id', label: 'Pacote', options: ativos.map((x) => [x.id, `${x.codigo} · ${x.nome} · ${brl(x.preco)}`]) }, { name: 'empresa', label: 'Empresa (check-up ocupacional, opcional)' }]);
  if (!f) return;
  const o = await api('POST', '/checkup/orders', { paciente_id: f.paciente_id, pacote_id: f.pacote_id, ...(f.empresa ? { empresa: f.empresa } : {}) });
  toast(`Pedido ${o.codigo} aberto`); loadCheckup(); ckDetalhe(o.id);
});
$('#ckNovoPacote').onclick = run(async () => {
  const f = await ask('Novo pacote de check-up', '<p class="muted small">Procedimentos pelo código (um por linha, exames e consultas). A devolutiva é a consulta que fecha o pacote, depois dos exames. O preço é rateado entre os itens na proporção do preço particular de cada um.</p>', [
    { name: 'codigo', label: 'Código', required: true }, { name: 'nome', label: 'Nome', required: true }, { name: 'descricao', label: 'Descrição' },
    { name: 'preco', label: 'Preço do pacote (R$)', type: 'number', step: '0.01', required: true }, { name: 'validade_dias', label: 'Validade (dias)', type: 'number', step: '1', value: 30 },
    { name: 'procedimentos', label: 'Procedimentos', type: 'textarea', rows: 6, required: true }, { name: 'devolutiva', label: 'Código da devolutiva (consulta)', required: true }]);
  if (!f) return;
  const k = await api('POST', '/checkup/packages', { codigo: f.codigo, nome: f.nome, ...(f.descricao ? { descricao: f.descricao } : {}), preco: reaisCampo(f.preco), validade_dias: Number(f.validade_dias || 30),
    procedimentos: f.procedimentos.split('\n').map((x) => x.trim()).filter(Boolean), devolutiva: f.devolutiva.trim() });
  toast(`Pacote ${k.codigo} criado`); loadCheckup();
});
$('#ckRefresh').onclick = () => loadCheckup();
$('#ckSituacao').onchange = () => loadCheckup();

// ------------------------------------------------------------------ Projetos de investimento
const IV_CAT = { equipamento: 'Equipamento', obra_reforma: 'Obra / reforma', tecnologia: 'Tecnologia', expansao: 'Expansão', outros: 'Outros' };
const ivAdm = () => state.me.papel === 'admin';
const ivProp = () => ['admin', 'faturamento'].includes(state.me.papel);
const ivNum = (v) => Number(String(v).trim().replace(/\./g, '').replace(',', '.'));
const ivN2 = (v) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 2 });
const ivPb = (v) => (v == null ? 'não se paga' : `${ivN2(v)} ano(s)`);
let ivAberto = null;
const ivFluxoTexto = (fs) => fs.map((f) => `${f.ano}; ${f.investimento}; ${f.entradas}; ${f.saidas}`).join('\n');
const ivFluxoLer = (txt) => txt.split('\n').map((l) => l.trim()).filter(Boolean).map((l, n) => {
  const [ano, investimento, entradas, saidas] = l.split(';').map((x) => (x ?? '').trim());
  if ([ano, investimento, entradas, saidas].some((x) => x === undefined || x === '')) throw new Error(`Linha ${n + 1}: use ano; investimento; entradas; saídas`);
  return { ano: Number(ano), investimento: ivNum(investimento), entradas: ivNum(entradas), saidas: ivNum(saidas) };
});
const IV_FLUXO_AJUDA = '<p class="muted small">Fluxo de caixa: uma linha por ano, a partir do ano 0, no formato <b>ano; investimento; entradas; saídas</b>. Entradas são receitas novas ou economias; saídas são os custos operacionais do projeto.</p>';
const loadInvestments = run(async () => {
  $('#ivNovo').hidden = !ivProp();
  const [p, l] = await Promise.all([api('GET', '/investments/dashboard'), api('GET', `/investments?situacao=${$('#ivSituacao').value}`)]);
  $('#ivResumo').innerHTML = `<div><b>${p.carteira.propostos}</b>propostos (${brl(p.propostos.investimento)})</div><div class="${p.propostos.vpl_negativo ? 'warn' : ''}"><b>${p.propostos.vpl_negativo}</b>com VPL negativo</div>
    <div><b>${p.carteira.aprovados}</b>em execução</div><div><b>${brl(p.em_execucao.realizado)}</b>realizado de ${brl(p.em_execucao.aprovado)}${p.em_execucao.executado_pct != null ? ` (${num(p.em_execucao.executado_pct)}%)` : ''}</div>
    <div class="${p.acima_de_90_pct.length ? 'err' : ''}"><b>${p.acima_de_90_pct.length}</b>acima de 90% do aprovado</div><div><b>${p.carteira.concluidos}</b>concluídos</div>`;
  $('#ivProjetos').innerHTML = table([
    ['Projeto', (x) => `<b>${esc(x.codigo)}</b> ${esc(x.titulo)}<div class="sub">${esc(IV_CAT[x.categoria])} · ${esc(x.responsavel)}</div>`],
    ['Investimento', (x) => brl(x.investimento)], ['VPL', (x) => `<span class="${x.vpl < 0 ? 'ps-alerta' : ''}">${brl(x.vpl)}</span><div class="sub">TMA ${num(x.tma_pct)}%</div>`],
    ['TIR', (x) => (x.tir_pct == null ? '—' : `${ivN2(x.tir_pct)}%`)], ['Payback', (x) => ivPb(x.payback_anos)],
    ['Execução', (x) => (x.aprovado == null ? '—' : `${brl(x.realizado)} de ${brl(x.aprovado)}<div class="sub ${x.executado_pct >= 90 ? 'ps-alerta' : ''}">${num(x.executado_pct)}%</div>`)],
    ['Situação', (x) => badge(x.situacao)], ['', (x) => `<button class="sm" data-iv-abrir="${x.id}">Abrir</button>`],
  ], l.projetos);
  document.querySelectorAll('#ivProjetos [data-iv-abrir]').forEach((b) => b.onclick = () => ivDetalhe(b.dataset.ivAbrir));
});
const ivDetalhe = run(async (id) => {
  const p = await api('GET', `/investments/${id}`);
  ivAberto = id;
  const a = p.analise, e = p.execucao, prop = p.situacao === 'proposto', aprov = p.situacao === 'aprovado';
  $('#ivDet').hidden = false;
  $('#ivDet').innerHTML = `<h3>${esc(p.codigo)} · ${esc(p.titulo)} ${badge(p.situacao)}</h3>
    <p class="small">${esc(IV_CAT[p.categoria])} · patrocinador ${esc(p.patrocinador)} · responsável ${esc(p.responsavel)}</p>
    <p class="small"><b>Justificativa:</b> ${esc(p.justificativa)}</p>
    <div class="ld-resumo"><div><b>${brl(a.investimento_total)}</b>investimento</div><div class="${a.viavel ? '' : 'err'}"><b>${brl(a.vpl)}</b>VPL à TMA de ${num(a.tma_pct)}%</div>
      <div><b>${a.tir_pct == null ? '—' : `${ivN2(a.tir_pct)}%`}</b>TIR</div><div><b>${ivPb(a.payback_anos)}</b>payback</div><div><b>${ivPb(a.payback_descontado_anos)}</b>payback descontado</div>
      <div><b>${a.indice_lucratividade == null ? '—' : ivN2(a.indice_lucratividade)}</b>índice de lucratividade</div></div>
    ${p.decisao ? `<p class="small"><b>Decisão:</b> ${esc(p.decisao.nota)} — ${esc(p.decisao.por)}</p>` : ''}
    ${e ? `<div class="ld-resumo"><div><b>${brl(e.aprovado)}</b>aprovado${e.aprovado_original !== e.aprovado ? ` (original ${brl(e.aprovado_original)})` : ''}</div><div><b>${brl(e.realizado)}</b>realizado (${num(e.executado_pct)}%)</div>
      <div><b>${brl(e.saldo)}</b>saldo</div>${p.situacao === 'concluido' ? `<div class="${e.variacao_sobre_original_pct > 0 ? 'err' : ''}"><b>${e.variacao_sobre_original_pct > 0 ? '+' : ''}${num(e.variacao_sobre_original_pct)}%</b>sobre o aprovado original</div>` : ''}</div>` : ''}
    ${p.encerramento ? `<p class="small"><b>${p.situacao === 'concluido' ? 'Pós-avaliação' : 'Cancelamento'}:</b> ${esc(p.encerramento.nota)} — ${esc(p.encerramento.por)}</p>` : ''}
    <div class="toolbar">${prop && ivProp() ? '<button class="sm" id="ivFluxo">Editar fluxo</button>' : ''}${prop && ivAdm() ? '<button class="sm primary" id="ivAprovar">Aprovar</button><button class="sm" id="ivRejeitar">Rejeitar</button>' : ''}
      ${aprov && ivProp() ? '<button class="sm primary" id="ivDesembolso">Desembolso</button>' : ''}${aprov && ivAdm() ? '<button class="sm" id="ivRevisar">Revisar valor aprovado</button><button class="sm" id="ivConcluir">Concluir</button>' : ''}
      ${(prop || aprov) && ivAdm() ? '<button class="sm" id="ivCancelar">Cancelar</button>' : ''}<button class="sm" id="ivFechar">Fechar</button></div>
    <h4>Fluxo de caixa</h4>${table([['Ano', (f) => f.ano], ['Investimento', (f) => brl(f.investimento)], ['Entradas', (f) => brl(f.entradas)], ['Saídas', (f) => brl(f.saidas)],
      ['Líquido', (f) => brl(f.liquido)], ['Acumulado', (f) => `<span class="${f.acumulado < 0 ? 'ps-alerta' : ''}">${brl(f.acumulado)}</span>`], ['Acumulado descontado', (f) => brl(f.acumulado_descontado)]], a.fluxo)}
    ${e ? `<h4>Desembolsos</h4>${table([['Data', (d) => d.data.split('-').reverse().join('/')], ['Descrição', (d) => `${esc(d.descricao)}${d.documento ? `<div class="sub">${esc(d.documento)}</div>` : ''}`],
      ['Contrato', (d) => (d.contrato ? esc(d.contrato.codigo) : '—')], ['Valor', (d) => brl(d.valor)], ['Situação', (d) => `${badge(d.situacao)}${d.estorno ? `<div class="sub">${esc(d.estorno.motivo)}</div>` : ''}`],
      ['', (d) => (aprov && ivAdm() && d.situacao === 'lancado' ? `<button class="sm" data-iv-es="${d.id}">Estornar</button>` : '')]], p.desembolsos)}` : ''}
    ${p.revisoes.length ? `<h4>Revisões do valor aprovado</h4>${table([['Quando', (r) => dataHora(r.em)], ['De', (r) => brl(r.de)], ['Para', (r) => brl(r.para)], ['Motivo', (r) => esc(r.motivo)], ['Por', (r) => esc(r.por)]], p.revisoes)}` : ''}`;
  const acao = (sel, fn) => { if ($(sel)) $(sel).onclick = run(fn); };
  $('#ivFechar').onclick = () => { $('#ivDet').hidden = true; ivAberto = null; };
  acao('#ivFluxo', async () => {
    const f = await ask('Editar fluxo de caixa', IV_FLUXO_AJUDA, [{ name: 'tma_pct', label: 'TMA (% ao ano)', type: 'number', step: 'any', value: a.tma_pct },
      { name: 'fluxos', label: 'Fluxo', type: 'textarea', rows: 8, required: true, value: ivFluxoTexto(a.fluxo) }]);
    if (!f) return; await api('POST', `/investments/${p.id}/cashflows`, { tma_pct: Number(f.tma_pct), fluxos: ivFluxoLer(f.fluxos) }); toast('Fluxo atualizado'); ivAtualizar();
  });
  acao('#ivAprovar', async () => {
    const f = await ask('Aprovar projeto', `<p class="muted small">${a.viavel ? '' : '<b>VPL negativo:</b> justifique (projeto regulatório ou estratégico). '}O valor aprovado padrão é o investimento (${brl(a.investimento_total)}).</p>`, [
      { name: 'nota', label: 'Decisão (ata, reunião)', required: true }, { name: 'valor_aprovado', label: 'Valor aprovado (R$)', type: 'number', step: '0.01', value: a.investimento_total },
      ...(a.viavel ? [] : [{ name: 'justificativa_vpl', label: 'Justificativa do VPL negativo', required: true }])]);
    if (!f) return;
    await api('POST', `/investments/${p.id}/approve`, { nota: f.nota, ...(f.valor_aprovado ? { valor_aprovado: reaisCampo(f.valor_aprovado) } : {}), ...(f.justificativa_vpl ? { justificativa_vpl: f.justificativa_vpl } : {}) });
    toast('Projeto aprovado'); ivAtualizar();
  });
  acao('#ivRejeitar', async () => { const f = await ask('Rejeitar projeto', '', [{ name: 'nota', label: 'Motivo da decisão', required: true }]); if (!f) return; await api('POST', `/investments/${p.id}/reject`, f); toast('Projeto rejeitado'); ivAtualizar(); });
  acao('#ivCancelar', async () => { const f = await ask('Cancelar projeto', '', [{ name: 'motivo', label: 'Motivo', required: true }]); if (!f) return; await api('POST', `/investments/${p.id}/cancel`, f); toast('Projeto cancelado'); ivAtualizar(); });
  acao('#ivConcluir', async () => { const f = await ask('Concluir projeto', '<p class="muted small">Pós-avaliação: o realizado é comparado com o aprovado original.</p>', [{ name: 'nota', label: 'Pós-avaliação (resultado, lições)', required: true }]); if (!f) return; await api('POST', `/investments/${p.id}/complete`, f); toast('Projeto concluído'); ivAtualizar(); });
  acao('#ivRevisar', async () => {
    const f = await ask('Revisar valor aprovado', `<p class="muted small">Realizado até agora: ${brl(e.realizado)}.</p>`, [{ name: 'novo_valor', label: 'Novo valor aprovado (R$)', type: 'number', step: '0.01', required: true, value: e.aprovado }, { name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return; await api('POST', `/investments/${p.id}/revise`, { novo_valor: reaisCampo(f.novo_valor), motivo: f.motivo }); toast('Valor aprovado revisado'); ivAtualizar();
  });
  acao('#ivDesembolso', async () => {
    const { contratos } = await api('GET', '/contracts?situacao=todos');
    const f = await ask('Desembolso', `<p class="muted small">Saldo aprovado: ${brl(e.saldo)}.</p>`, [{ name: 'data', label: 'Data', type: 'date', required: true, value: today() },
      { name: 'descricao', label: 'Descrição', required: true }, { name: 'valor', label: 'Valor (R$)', type: 'number', step: '0.01', required: true }, { name: 'documento', label: 'Documento (NF, recibo)' },
      { name: 'contrato_id', label: 'Contrato (opcional)', options: [['', '—'], ...contratos.map((c) => [c.id, `${c.codigo} · ${c.fornecedor}`])] }]);
    if (!f) return;
    await api('POST', `/investments/${p.id}/disbursements`, { data: f.data, descricao: f.descricao, valor: reaisCampo(f.valor), ...(f.documento ? { documento: f.documento } : {}), ...(f.contrato_id ? { contrato_id: f.contrato_id } : {}) });
    toast('Desembolso lançado'); ivAtualizar();
  });
  $('#ivDet').querySelectorAll('[data-iv-es]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Estornar desembolso', '', [{ name: 'motivo', label: 'Motivo', required: true }]); if (!f) return;
    await api('POST', `/investments/disbursements/${b.dataset.ivEs}/reverse`, f); toast('Desembolso estornado'); ivAtualizar();
  }));
});
const ivAtualizar = () => { loadInvestments(); if (ivAberto) ivDetalhe(ivAberto); };
$('#ivNovo').onclick = run(async () => {
  const f = await ask('Novo projeto de investimento', IV_FLUXO_AJUDA, [{ name: 'titulo', label: 'Título', required: true }, { name: 'justificativa', label: 'Justificativa', required: true },
    { name: 'categoria', label: 'Categoria', options: Object.entries(IV_CAT) }, { name: 'patrocinador', label: 'Patrocinador', required: true }, { name: 'responsavel', label: 'Responsável', required: true },
    { name: 'tma_pct', label: 'TMA (% ao ano)', type: 'number', step: 'any', value: 12 },
    { name: 'fluxos', label: 'Fluxo', type: 'textarea', rows: 8, required: true, value: '0; 100000; 0; 0\n1; 0; 50000; 20000\n2; 0; 50000; 20000\n3; 0; 50000; 20000' }]);
  if (!f) return;
  const p = await api('POST', '/investments', { ...f, tma_pct: Number(f.tma_pct || 0), fluxos: ivFluxoLer(f.fluxos) }); toast(`Projeto ${p.codigo} proposto`); loadInvestments(); ivDetalhe(p.id);
});
$('#ivRefresh').onclick = () => loadInvestments();
$('#ivSituacao').onchange = () => loadInvestments();

// ------------------------------------------------------------------ Licitações e contratos
const LC_MOD = { cotacao_previa: 'Cotação prévia', pregao_eletronico: 'Pregão eletrônico', concorrencia: 'Concorrência', dispensa: 'Dispensa', inexigibilidade: 'Inexigibilidade' };
const LC_CAT = { materiais: 'Materiais', medicamentos: 'Medicamentos', servicos: 'Serviços', utilidades: 'Utilidades', outros: 'Outros' };
const LC_AD = { prazo: 'Prazo', acrescimo: 'Acréscimo', supressao: 'Supressão' };
const lcData = (d) => (d ? d.split('-').reverse().join('/') : '—');
const lcAdm = () => state.me.papel === 'admin';
const lcCompras = () => ['admin', 'farmacia', 'faturamento'].includes(state.me.papel);
const lcNum = (v) => Number(String(v).replace(/\./g, '').replace(',', '.'));
let lcAberto = null;
const lcContratosTabela = (cs) => table([
  ['Contrato', (c) => `<b>${esc(c.codigo)}</b><div class="sub">${esc(c.fornecedor)}</div>`], ['Objeto', (c) => esc(c.objeto)],
  ['Vigência', (c) => `${lcData(c.inicio)} a ${lcData(c.fim)}${c.vencido ? '<div class="ps-alerta">vencido</div>' : c.dias_para_vencer != null && c.dias_para_vencer <= 90 ? `<div class="ps-alerta">vence em ${c.dias_para_vencer} dia(s)</div>` : ''}`],
  ['Valor', (c) => brl(c.valor)], ['Executado', (c) => `${brl(c.executado)}<div class="sub ${c.executado_pct >= 80 ? 'ps-alerta' : ''}">${num(c.executado_pct)}%</div>`],
  ['Saldo', (c) => brl(c.saldo)], ['Situação', (c) => badge(c.situacao)], ['', (c) => `<button class="sm" data-lc-ct="${c.id}">Abrir</button>`],
], cs);
const lcLigar = (raiz) => raiz.querySelectorAll('[data-lc-ct]').forEach((b) => b.onclick = () => lcContrato(b.dataset.lcCt));
const loadProcurement = run(async () => {
  const [p, l, c] = await Promise.all([api('GET', '/procurement/dashboard'), api('GET', `/procurement?situacao=${$('#lcSituacao').value}`),
    api('GET', `/contracts?situacao=${$('#lcCtSituacao').value}`)]);
  $('#lcResumo').innerHTML = `<div><b>${p.processos.abertos}</b>processos abertos</div><div class="${p.processos.aguardando_homologacao ? 'warn' : ''}"><b>${p.processos.aguardando_homologacao}</b>aguardando homologação</div>
    <div><b>${brl(p.economia.valor)}</b>economia em 12 meses${p.economia.pct != null ? ` (${num(p.economia.pct)}%)` : ''}</div>
    <div><b>${p.contratos.vigentes}</b>contratos vigentes</div><div><b>${brl(p.contratos.saldo)}</b>saldo de ${brl(p.contratos.valor_vigente)}</div>
    <div><b>${brl(p.contratos.executado_no_mes)}</b>executado no mês</div>
    <div class="${p.vencidos.length ? 'err' : ''}"><b>${p.vencidos.length}</b>vencidos</div><div class="${p.vencem_em_90_dias.length ? 'warn' : ''}"><b>${p.vencem_em_90_dias.length}</b>vencem em 90 dias</div>`;
  const atencao = [...p.vencidos, ...p.vencem_em_90_dias, ...p.saldo_baixo.filter((x) => !p.vencem_em_90_dias.some((y) => y.id === x.id))];
  $('#lcAtencao').innerHTML = atencao.length ? lcContratosTabela(atencao) : '<p class="muted small">Nenhum contrato vencido, a vencer em 90 dias ou com 80% executado.</p>';
  $('#lcProcessos').innerHTML = table([
    ['Processo', (x) => `<b>${esc(x.codigo)}</b><div class="sub">${esc(LC_MOD[x.modalidade])} · ${esc(LC_CAT[x.categoria])}</div>`], ['Objeto', (x) => esc(x.objeto)],
    ['Propostas até', (x) => `${lcData(x.propostas_ate)}${x.situacao === 'aberto' && !x.prazo_aberto ? '<div class="ps-alerta">prazo encerrado</div>' : ''}`],
    ['Propostas', (x) => x.propostas], ['Estimado', (x) => brl(x.estimado)], ['Homologado', (x) => (x.homologado == null ? '—' : brl(x.homologado))],
    ['Situação', (x) => badge(x.situacao)], ['', (x) => `<button class="sm" data-lc-pr="${x.id}">Abrir</button>`],
  ], l.processos);
  $('#lcContratos').innerHTML = lcContratosTabela(c.contratos);
  document.querySelectorAll('#lcProcessos [data-lc-pr]').forEach((b) => b.onclick = () => lcProcesso(b.dataset.lcPr));
  lcLigar($('#lcAtencao')); lcLigar($('#lcContratos'));
});
const lcProcesso = run(async (id) => {
  const p = await api('GET', `/procurement/${id}`);
  lcAberto = { tipo: 'processo', id };
  const aberto = p.situacao === 'aberto';
  $('#lcDet').hidden = false;
  $('#lcDet').innerHTML = `<h3>${esc(p.codigo)} · ${esc(p.objeto)} ${badge(p.situacao)}</h3>
    <p class="small">${esc(LC_MOD[p.modalidade])} · ${esc(LC_CAT[p.categoria])} · propostas até ${lcData(p.propostas_ate)} · estimado ${brl(p.resumo.estimado)}
      ${p.resumo.homologado != null ? ` · homologado ${brl(p.resumo.homologado)} · economia ${brl(p.resumo.economia)}${p.resumo.economia_pct != null ? ` (${num(p.resumo.economia_pct)}%)` : ''}` : ''}</p>
    ${p.justificativa ? `<p class="small"><b>Justificativa:</b> ${esc(p.justificativa)}</p>` : ''}
    ${p.justificativas.poucas_propostas ? `<p class="small"><b>Menos de 3 propostas:</b> ${esc(p.justificativas.poucas_propostas)}</p>` : ''}
    ${p.justificativas.preco ? `<p class="small"><b>Acima do estimado:</b> ${esc(p.justificativas.preco)}</p>` : ''}
    ${p.encerramento?.nota ? `<p class="small">Encerramento: ${esc(p.encerramento.nota)} — ${esc(p.encerramento.por)}</p>` : ''}
    <div class="toolbar">${aberto && p.prazo_aberto && lcCompras() ? '<button class="sm primary" id="lcProposta">Registrar proposta</button>' : ''}
      ${aberto && lcAdm() ? '<button class="sm primary" id="lcHomologar">Homologar</button><button class="sm" id="lcEncerrar">Encerrar sem vencedor</button>' : ''}<button class="sm" id="lcFechar">Fechar</button></div>
    <h4>Itens</h4>${table([
      ['Nº', (i) => i.numero], ['Item', (i) => `${esc(i.descricao)}<div class="sub">${num(i.quantidade)} ${esc(i.unidade)}</div>`],
      ['Estimado', (i) => `${brl(i.preco_estimado)}<div class="sub">total ${brl(i.total_estimado)}</div>`],
      ['Cotações', (i) => i.cotacoes.map((c) => `<div class="${c.valida ? '' : 'muted'}">${brl(c.preco_unitario)} · ${esc(c.fornecedor)}${c.valida ? '' : ' (fora)'}</div>`).join('') || '—'],
      ['Vencedor', (i) => (i.vencedor ? `<b>${esc(i.vencedor.fornecedor.nome)}</b><div class="sub">${brl(i.vencedor.preco_unitario)} · total ${brl(i.vencedor.total)}</div>` : p.situacao === 'homologado' ? '<span class="ps-alerta">sem vencedor</span>' : '—')],
    ], p.itens)}
    <h4>Propostas</h4>${table([
      ['Fornecedor', (b) => `${esc(b.fornecedor.nome)}<div class="sub">recebida ${dataHora(b.recebida_em)}</div>`], ['Validade', (b) => `${lcData(b.validade)}${b.vencida ? '<div class="ps-alerta">vencida</div>' : ''}`],
      ['Itens cotados', (b) => b.itens_cotados], ['Total', (b) => brl(b.total)], ['Situação', (b) => `${badge(b.situacao)}${b.motivo_desclassificacao ? `<div class="sub">${esc(b.motivo_desclassificacao)}</div>` : ''}`],
      ['', (b) => (aberto && lcAdm() && b.situacao === 'valida' ? `<button class="sm" data-lc-dq="${b.id}">Desclassificar</button>` : '')],
    ], p.propostas)}
    ${p.vencedores.length ? `<h4>Vencedores</h4>${table([['Fornecedor', (v) => esc(v.nome)], ['Valor', (v) => brl(v.valor)],
      ['Contrato', (v) => (v.contrato ? `<button class="sm" data-lc-ct="${v.contrato.id}">${esc(v.contrato.codigo)}</button>` : lcAdm() ? `<button class="sm primary" data-lc-gc="${v.id}">Gerar contrato</button>` : '—')]], p.vencedores)}` : ''}`;
  $('#lcFechar').onclick = () => { $('#lcDet').hidden = true; lcAberto = null; };
  lcLigar($('#lcDet'));
  if ($('#lcProposta')) $('#lcProposta').onclick = run(async () => {
    const { fornecedores } = await api('GET', '/suppliers');
    const ativos = fornecedores.filter((f) => f.ativo !== false);
    if (!ativos.length) { toast('Cadastre o fornecedor na aba Compras → Fornecedores', true); return; }
    const f = await ask('Registrar proposta', '<p class="muted small">Deixe em branco o item que o fornecedor não cotou.</p>', [
      { name: 'fornecedor_id', label: 'Fornecedor', options: ativos.map((x) => [x.id, x.nome]) }, { name: 'validade', label: 'Validade da proposta', type: 'date', required: true, value: addDays(today(), 30) },
      ...p.itens.map((i) => ({ name: `p_${i.id}`, label: `${i.numero}. ${i.descricao} (${num(i.quantidade)} ${i.unidade}) · preço unitário`, type: 'number', step: 'any' })),
      { name: 'observacao', label: 'Observação' }]);
    if (!f) return;
    const precos = p.itens.filter((i) => f[`p_${i.id}`] !== '').map((i) => ({ item_id: i.id, preco_unitario: Number(f[`p_${i.id}`]) }));
    await api('POST', `/procurement/${p.id}/bids`, { fornecedor_id: f.fornecedor_id, validade: f.validade, precos, ...(f.observacao ? { observacao: f.observacao } : {}) });
    toast('Proposta registrada'); lcAtualizar();
  });
  if (aberto && lcAdm()) {
    $('#lcHomologar').onclick = run(async () => {
      const f = await ask('Homologar', '<p class="muted small">Vence o menor preço de cada item entre as propostas válidas e na validade. Cotação prévia pede 3 propostas ou justificativa; total acima do estimado pede justificativa.</p>', [
        { name: 'justificativa_poucas_propostas', label: 'Justificativa (menos de 3 propostas)' }, { name: 'justificativa_preco', label: 'Justificativa (acima do estimado)' }]);
      if (!f) return; Object.keys(f).forEach((k) => { if (!f[k]) delete f[k]; });
      await api('POST', `/procurement/${p.id}/award`, f); toast('Processo homologado'); lcAtualizar();
    });
    $('#lcEncerrar').onclick = run(async () => {
      const f = await ask('Encerrar sem vencedor', '', [{ name: 'situacao', label: 'Situação', options: [['deserto', 'Deserto (sem proposta)'], ['fracassado', 'Fracassado (todas desclassificadas)'], ['cancelado', 'Cancelado']] },
        { name: 'motivo', label: 'Motivo', required: true }]);
      if (!f) return; await api('POST', `/procurement/${p.id}/close`, f); toast('Processo encerrado'); lcAtualizar();
    });
    $('#lcDet').querySelectorAll('[data-lc-dq]').forEach((b) => b.onclick = run(async () => {
      const f = await ask('Desclassificar proposta', '', [{ name: 'motivo', label: 'Motivo', required: true }]);
      if (!f) return; await api('POST', `/procurement/bids/${b.dataset.lcDq}/disqualify`, f); toast('Proposta desclassificada'); lcAtualizar();
    }));
  }
  $('#lcDet').querySelectorAll('[data-lc-gc]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Gerar contrato', '<p class="muted small">O valor é a soma dos itens que o fornecedor venceu. Vigência até 60 meses; gestor e fiscal devem ser pessoas diferentes.</p>', [
      { name: 'inicio', label: 'Início da vigência', type: 'date', required: true, value: today() }, { name: 'fim', label: 'Fim da vigência', type: 'date', required: true, value: addDays(today(), 365) },
      { name: 'gestor', label: 'Gestor do contrato', required: true }, { name: 'fiscal', label: 'Fiscal do contrato', required: true }]);
    if (!f) return; const c = await api('POST', `/procurement/${p.id}/contracts`, { fornecedor_id: b.dataset.lcGc, ...f }); toast(`Contrato ${c.codigo} gerado`); loadProcurement(); lcContrato(c.id);
  }));
});
const lcContrato = run(async (id) => {
  const c = await api('GET', `/contracts/${id}`);
  lcAberto = { tipo: 'contrato', id };
  const vig = c.situacao === 'vigente', v = c.valores;
  $('#lcDet').hidden = false;
  $('#lcDet').innerHTML = `<h3>${esc(c.codigo)} · ${esc(c.fornecedor.nome)} ${badge(c.situacao)}${c.vencido ? ' <span class="ps-alerta">vencido</span>' : ''}</h3>
    <p class="small">${esc(c.objeto)} · processo ${esc(c.processo.codigo)} (${esc(LC_MOD[c.processo.modalidade])}) · ${lcData(c.inicio)} a ${lcData(c.fim)}${c.dias_para_vencer != null && c.dias_para_vencer >= 0 ? ` (${c.dias_para_vencer} dia(s))` : ''} · gestor ${esc(c.gestor)} · fiscal ${esc(c.fiscal)}</p>
    <div class="ld-resumo"><div><b>${brl(v.inicial)}</b>valor inicial</div><div><b>${brl(v.atual)}</b>valor atual</div><div><b>${brl(v.executado)}</b>executado (${num(v.executado_pct)}%)</div>
      <div><b>${brl(v.saldo)}</b>saldo</div><div><b>${brl(v.acrescimo_disponivel)}</b>acréscimo ainda possível</div><div><b>${brl(v.supressao_disponivel)}</b>supressão ainda possível</div></div>
    ${c.encerramento ? `<p class="small">${c.situacao === 'rescindido' ? 'Rescisão' : 'Encerramento'}: ${esc(c.encerramento.nota)} — ${esc(c.encerramento.por)}</p>` : ''}
    <div class="toolbar">${vig && lcCompras() ? '<button class="sm primary" id="lcExec">Lançar execução (NF)</button>' : ''}${vig && lcAdm() ? '<button class="sm" id="lcAditivo">Aditivo</button><button class="sm" id="lcEncCt">Encerrar / rescindir</button>' : ''}<button class="sm" id="lcFechar">Fechar</button></div>
    <h4>Execuções</h4>${table([
      ['Data', (e) => lcData(e.data)], ['Nota fiscal', (e) => esc(e.nota_fiscal)], ['Descrição', (e) => esc(e.descricao)], ['Valor', (e) => brl(e.valor)],
      ['Título a pagar', (e) => `${badge(e.titulo.situacao)}<div class="sub">vence ${lcData(e.titulo.vencimento)}</div>`],
      ['Situação', (e) => `${badge(e.situacao)}${e.estorno ? `<div class="sub">${esc(e.estorno.motivo)}</div>` : ''}`],
      ['', (e) => (lcAdm() && e.situacao === 'lancada' && e.titulo.situacao === 'aberto' ? `<button class="sm" data-lc-es="${e.id}">Estornar</button>` : '')],
    ], c.execucoes)}
    <h4>Aditivos</h4>${table([['Nº', (a) => a.numero], ['Tipo', (a) => esc(LC_AD[a.tipo])],
      ['Alteração', (a) => (a.tipo === 'prazo' ? `${lcData(a.fim_anterior)} → ${lcData(a.novo_fim)}` : brl(a.valor))], ['Motivo', (a) => esc(a.motivo)], ['Assinado', (a) => lcData(a.assinado_em)]], c.aditivos)}`;
  $('#lcFechar').onclick = () => { $('#lcDet').hidden = true; lcAberto = null; };
  if ($('#lcExec')) $('#lcExec').onclick = run(async () => {
    const f = await ask('Lançar execução', `<p class="muted small">Saldo ${brl(v.saldo)}. O título vai para Contas a pagar.</p>`, [
      { name: 'data', label: 'Data da execução', type: 'date', required: true, value: today() }, { name: 'nota_fiscal', label: 'Nota fiscal', required: true },
      { name: 'descricao', label: 'O que foi entregue ou prestado', required: true }, { name: 'valor', label: 'Valor (R$)', type: 'number', step: '0.01', required: true },
      { name: 'vencimento', label: 'Vencimento do título', type: 'date', required: true, value: addDays(today(), 30) }]);
    if (!f) return; await api('POST', `/contracts/${c.id}/executions`, { ...f, valor: reaisCampo(f.valor) }); toast('Execução lançada e título gerado'); lcAtualizar();
  });
  if (vig && lcAdm()) {
    $('#lcAditivo').onclick = run(async () => {
      const f = await ask('Aditivo', '<p class="muted small">Prazo: informe o novo fim. Acréscimo e supressão: informe o valor (cada um até 25% do valor inicial no acumulado).</p>', [
        { name: 'tipo', label: 'Tipo', options: Object.entries(LC_AD) }, { name: 'novo_fim', label: 'Novo fim (prazo)', type: 'date' }, { name: 'valor', label: 'Valor (acréscimo/supressão, R$)', type: 'number', step: '0.01' },
        { name: 'motivo', label: 'Motivo', required: true }, { name: 'assinado_em', label: 'Assinado em', type: 'date', value: today() }]);
      if (!f) return;
      const b = { tipo: f.tipo, motivo: f.motivo, assinado_em: f.assinado_em || undefined, ...(f.tipo === 'prazo' ? { novo_fim: f.novo_fim } : { valor: reaisCampo(f.valor) }) };
      await api('POST', `/contracts/${c.id}/amendments`, b); toast('Aditivo registrado'); lcAtualizar();
    });
    $('#lcEncCt').onclick = run(async () => {
      const f = await ask('Encerrar contrato', '', [{ name: 'situacao', label: 'Situação', options: [['encerrado', 'Encerrado'], ['rescindido', 'Rescindido']] }, { name: 'motivo', label: 'Motivo', required: true }]);
      if (!f) return; await api('POST', `/contracts/${c.id}/close`, f); toast('Contrato encerrado'); lcAtualizar();
    });
    $('#lcDet').querySelectorAll('[data-lc-es]').forEach((b) => b.onclick = run(async () => {
      const f = await ask('Estornar execução', '<p class="muted small">O título em aberto no contas a pagar será cancelado.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
      if (!f) return; await api('POST', `/contracts/executions/${b.dataset.lcEs}/reverse`, f); toast('Execução estornada'); lcAtualizar();
    }));
  }
});
const lcAtualizar = () => { loadProcurement(); if (lcAberto?.tipo === 'processo') lcProcesso(lcAberto.id); else if (lcAberto) lcContrato(lcAberto.id); };
$('#lcNovo').onclick = run(async () => {
  const f = await ask('Novo processo de compra', '<p class="muted small">Itens: um por linha, no formato <b>descrição; unidade; quantidade; preço estimado</b> (ex.: Luva M caixa 100; cx; 1000; 20,00).</p>', [
    { name: 'objeto', label: 'Objeto', required: true }, { name: 'modalidade', label: 'Modalidade', options: Object.entries(LC_MOD) }, { name: 'categoria', label: 'Categoria', options: Object.entries(LC_CAT) },
    { name: 'justificativa', label: 'Justificativa (obrigatória em dispensa e inexigibilidade)' }, { name: 'propostas_ate', label: 'Propostas até', type: 'date', required: true, value: addDays(today(), 7) },
    { name: 'itens', label: 'Itens', type: 'textarea', required: true, rows: 6, placeholder: 'Luva M caixa 100; cx; 1000; 20,00' }]);
  if (!f) return;
  const itens = f.itens.split('\n').map((l) => l.trim()).filter(Boolean).map((l, n) => {
    const [descricao, unidade, q, pr] = l.split(';').map((x) => (x ?? '').trim());
    if (!descricao || !unidade || !q || pr === undefined || pr === '') throw new Error(`Linha ${n + 1}: use descrição; unidade; quantidade; preço estimado`);
    return { descricao, unidade, quantidade: lcNum(q), preco_estimado: lcNum(pr) };
  });
  const b = { objeto: f.objeto, modalidade: f.modalidade, categoria: f.categoria, propostas_ate: f.propostas_ate, itens, ...(f.justificativa ? { justificativa: f.justificativa } : {}) };
  const p = await api('POST', '/procurement', b); toast(`Processo ${p.codigo} aberto`); loadProcurement(); lcProcesso(p.id);
});
$('#lcRefresh').onclick = () => loadProcurement();
$('#lcSituacao').onchange = () => loadProcurement();
$('#lcCtSituacao').onchange = () => loadProcurement();

// ------------------------------------------------------------------ BSC (Balanced Scorecard)
const SC_PERSP = { financeira: 'Financeira', clientes: 'Clientes (pacientes)', processos: 'Processos internos', aprendizado: 'Aprendizado e crescimento' };
const SC_UN = { percentual: '%', numero: '', moeda: 'R$', dias: 'dias', horas: 'h', minutos: 'min' };
const SC_TEND = { melhorou: '▲ melhorou', piorou: '▼ piorou', estavel: '= estável' };
const scAdm = () => state.me.papel === 'admin';
const scNum = (v) => Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 4 });
const scVal = (v, u) => (v == null ? '—' : u === 'moeda' ? brl(v) : `${scNum(v)}${SC_UN[u] ? (u === 'percentual' ? '%' : ` ${SC_UN[u]}`) : ''}`);
const scPer = (p) => (p ? p.split('-').reverse().join('/') : '—');
let scMapa = null, scAberto = null;
const scMedir = async (i) => {
  const f = await ask(`Medição · ${i.codigo} ${i.nome}`, `<p class="muted small">Meta ${scVal(i.meta, i.unidade)} (${i.sentido === 'maior_melhor' ? 'maior é melhor' : 'menor é melhor'}, tolerância ${num(i.tolerancia_pct)}%) · ${i.periodicidade}${i.periodicidade === 'trimestral' ? ': informe o 1º mês do trimestre' : ''}. Fora da tolerância exige análise crítica.</p>`, [
    { name: 'periodo', label: 'Período', type: 'month', required: true, value: (i.alertas?.medicao_pendente ?? today().slice(0, 7)) },
    { name: 'valor', label: `Valor${SC_UN[i.unidade] ? ` (${SC_UN[i.unidade]})` : ''}`, type: 'number', step: 'any', required: true },
    { name: 'analise', label: 'Análise crítica (causa e o que será feito)' }]);
  if (!f) return;
  await api('POST', `/bsc/indicators/${i.id}/measurements`, { periodo: f.periodo, valor: Number(f.valor), ...(f.analise ? { analise: f.analise } : {}) });
  toast('Medição registrada'); scAtualizar();
};
const scIndTabela = (is) => table([
  ['Indicador', (i) => `<b>${esc(i.codigo)}</b> ${esc(i.nome)}<div class="sub">${esc(i.responsavel)} · ${esc(i.periodicidade)}</div>`],
  ['Meta', (i) => `${i.sentido === 'maior_melhor' ? '≥' : '≤'} ${scVal(i.meta, i.unidade)}<div class="sub">tolerância ${num(i.tolerancia_pct)}%</div>`],
  ['Último', (i) => (i.ultima ? `${scVal(i.ultima.valor, i.unidade)}<div class="sub">${scPer(i.ultima.periodo)}${i.ultima.atingimento_pct != null ? ` · ${num(i.ultima.atingimento_pct)}% da meta` : ''}</div>` : '<span class="muted">sem medição</span>')],
  ['Farol', (i) => `${badge(i.farol) || '—'}${i.tendencia ? `<div class="sub">${SC_TEND[i.tendencia]}</div>` : ''}`],
  ['Série', (i) => `<div class="sc-serie">${i.serie.map((m) => `<span class="${m.farol}" title="${scPer(m.periodo)}">${scNum(m.valor)}</span>`).join('')}</div>`
    + `${i.alertas.medicao_pendente ? `<div class="ps-alerta">medição de ${scPer(i.alertas.medicao_pendente)} pendente</div>` : ''}${i.alertas.vermelho_sem_plano ? '<div class="ps-alerta">vermelho sem plano de ação</div>' : ''}`],
  ['', (i) => `<button class="sm primary" data-sc-med="${i.id}">Medir</button> <button class="sm" data-sc-abrir="${i.id}">Abrir</button>`],
], is);
const loadBsc = run(async () => {
  const m = scMapa = await api('GET', '/bsc');
  const r = m.resumo;
  $('#scResumo').innerHTML = `<div><b>${r.objetivos}</b>objetivos</div><div><b>${r.indicadores}</b>indicadores</div>
    <div><b>${r.verde}</b>verdes</div><div class="${r.amarelo ? 'warn' : ''}"><b>${r.amarelo}</b>amarelos</div><div class="${r.vermelho ? 'err' : ''}"><b>${r.vermelho}</b>vermelhos</div>
    <div><b>${r.sem_medicao}</b>sem medição</div><div class="${r.medicao_pendente ? 'err' : ''}"><b>${r.medicao_pendente}</b>medições pendentes</div>
    <div class="${r.vermelho_sem_plano ? 'err' : ''}"><b>${r.vermelho_sem_plano}</b>vermelhos sem plano</div>`;
  $('#scAlertas').innerHTML = m.alertas.length ? table([
    ['Indicador', (a) => `<b>${esc(a.codigo)}</b> ${esc(a.nome)}<div class="sub">${esc(a.responsavel)}</div>`], ['Farol', (a) => badge(a.farol) || '—'],
    ['Alerta', (a) => [a.medicao_pendente && `medição de ${scPer(a.medicao_pendente)} pendente`, a.vermelho_seguido && 'vermelho em 2 períodos seguidos', a.vermelho_sem_plano && 'vermelho sem plano de ação']
      .filter(Boolean).map((t) => `<div class="ps-alerta">${t}</div>`).join('')],
    ['', (a) => `<button class="sm" data-sc-abrir="${a.id}">Abrir</button>`],
  ], m.alertas) : '<p class="muted small">Nenhum alerta.</p>';
  $('#scMapa').innerHTML = m.perspectivas.map((p) => `<h3 class="sc-persp">${esc(p.nome)}</h3>${p.objetivos.length ? p.objetivos.map((o) =>
    `<div class="sc-obj"><h4>${esc(o.codigo)} · ${esc(o.titulo)} ${badge(o.farol)} <span class="sub">${esc(o.responsavel)}</span></h4>
     ${o.indicadores.length ? scIndTabela(o.indicadores) : '<p class="muted small">Sem indicador.</p>'}</div>`).join('') : '<p class="muted small">Nenhum objetivo nesta perspectiva.</p>'}`).join('');
  const todos = m.perspectivas.flatMap((p) => p.objetivos.flatMap((o) => o.indicadores));
  document.querySelectorAll('#scMapa [data-sc-med]').forEach((b) => b.onclick = run(() => scMedir(todos.find((i) => i.id === b.dataset.scMed))));
  document.querySelectorAll('#tab-bsc [data-sc-abrir]').forEach((b) => b.onclick = () => scDetalhe(b.dataset.scAbrir));
});
const scDetalhe = run(async (id) => {
  const i = await api('GET', `/bsc/indicators/${id}`);
  scAberto = id;
  $('#scDet').hidden = false;
  $('#scDet').innerHTML = `<h3>${esc(i.codigo)} · ${esc(i.nome)} ${badge(i.farol)} ${i.ativo ? '' : badge('inativo')}</h3>
    <p class="small">${esc(SC_PERSP[i.objetivo.perspectiva])} · objetivo ${esc(i.objetivo.codigo)} ${esc(i.objetivo.titulo)} · responsável ${esc(i.responsavel)}</p>
    <p class="small"><b>Fórmula:</b> ${esc(i.formula)} · <b>Fonte:</b> ${esc(i.fonte)} · ${esc(i.periodicidade)} · linha de base ${scVal(i.linha_base, i.unidade)}
      · meta ${i.sentido === 'maior_melhor' ? '≥' : '≤'} ${scVal(i.meta, i.unidade)} (tolerância ${num(i.tolerancia_pct)}%)</p>
    ${i.motivo_inativacao ? `<p class="small">Inativado: ${esc(i.motivo_inativacao)}</p>` : ''}
    <p class="small"><b>Planos de ação:</b> ${i.planos_de_acao.length ? i.planos_de_acao.map((p) => `${esc(p.codigo)} ${esc(p.titulo)}`).join('; ') : 'nenhum ativo'}</p>
    <div class="toolbar">${i.ativo ? `<button class="sm primary" id="scMed">Medir</button>${scAdm() ? `<button class="sm" id="scMeta">Alterar meta</button>${i.farol === 'vermelho' && !i.planos_de_acao.length ? '<button class="sm" id="scPlano">Criar plano de ação</button>' : ''}<button class="sm" id="scInat">Inativar</button>` : ''}` : ''}<button class="sm" id="scFechar">Fechar</button></div>
    ${table([
      ['Período', (m) => scPer(m.periodo)], ['Valor', (m) => `<b>${scVal(m.valor, i.unidade)}</b>${m.correcao ? `<div class="sub">corrigido de ${scVal(m.correcao.valor_anterior, i.unidade)}: ${esc(m.correcao.motivo)}</div>` : ''}`],
      ['Meta da época', (m) => `${scVal(m.meta, i.unidade)}<div class="sub">tol. ${num(m.tolerancia_pct)}%</div>`], ['Farol', (m) => `${badge(m.farol)}${m.atingimento_pct != null ? `<div class="sub">${num(m.atingimento_pct)}%</div>` : ''}`],
      ['Análise crítica', (m) => esc(m.analise ?? '')], ['Registro', (m) => `${dataHora(m.registrado.em)}<div class="sub">${esc(m.registrado.por)}</div>`],
      ['', (m) => (scAdm() ? `<button class="sm" data-sc-cor="${m.id}">Corrigir</button>` : '')],
    ], i.serie)}`;
  $('#scFechar').onclick = () => { $('#scDet').hidden = true; scAberto = null; };
  if (i.ativo) $('#scMed').onclick = run(() => scMedir(i));
  if (i.ativo && scAdm()) {
    $('#scMeta').onclick = run(async () => {
      const f = await ask('Alterar meta', '<p class="muted small">Vale para as próximas medições; as anteriores mantêm a meta da época.</p>', [
        { name: 'meta', label: 'Nova meta', type: 'number', step: 'any', required: true, value: i.meta }, { name: 'tolerancia_pct', label: 'Tolerância (%)', type: 'number', step: 'any', value: i.tolerancia_pct },
        { name: 'motivo', label: 'Motivo', required: true }]);
      if (!f) return; await api('POST', `/bsc/indicators/${i.id}/target`, { meta: Number(f.meta), tolerancia_pct: Number(f.tolerancia_pct), motivo: f.motivo }); toast('Meta alterada'); scAtualizar();
    });
    $('#scInat').onclick = run(async () => {
      const f = await ask('Inativar indicador', '', [{ name: 'motivo', label: 'Motivo', required: true }]);
      if (!f) return; await api('POST', `/bsc/indicators/${i.id}/deactivate`, f); toast('Indicador inativado'); scAtualizar();
    });
    if ($('#scPlano')) $('#scPlano').onclick = run(async () => {
      const f = await ask(`Plano de ação · ${i.codigo}`, '<p class="muted small">O plano fica na aba Planos de ação com origem "Indicador".</p>', [
        { name: 'titulo', label: 'Título', required: true, value: `Recuperar ${i.nome}` }, { name: 'objetivo', label: 'Objetivo (meta mensurável)', required: true, value: `Voltar à meta de ${scVal(i.meta, i.unidade)}` },
        { name: 'responsavel', label: 'Responsável', required: true, value: i.responsavel }, { name: 'inicio', label: 'Início', type: 'date', required: true, value: today() },
        { name: 'fim', label: 'Fim', type: 'date', required: true, value: addDays(today(), 90) }]);
      if (!f) return; const p = await api('POST', '/plans', { ...f, origem: 'indicador', referencia: i.codigo }); toast(`Plano ${p.codigo} criado: inclua as ações na aba Planos de ação`); scAtualizar();
    });
    document.querySelectorAll('#scDet [data-sc-cor]').forEach((b) => b.onclick = run(async () => {
      const f = await ask('Corrigir medição', '<p class="muted small">O valor anterior fica guardado.</p>', [{ name: 'valor', label: 'Valor correto', type: 'number', step: 'any', required: true },
        { name: 'motivo', label: 'Motivo', required: true }, { name: 'analise', label: 'Análise crítica (se ficar fora da meta)' }]);
      if (!f) return; await api('POST', `/bsc/measurements/${b.dataset.scCor}/correct`, { valor: Number(f.valor), motivo: f.motivo, ...(f.analise ? { analise: f.analise } : {}) });
      toast('Medição corrigida'); scAtualizar();
    }));
  }
});
const scAtualizar = () => { loadBsc(); if (scAberto) scDetalhe(scAberto); };
$('#scNovoObj').onclick = run(async () => {
  const f = await ask('Novo objetivo estratégico', '', [{ name: 'codigo', label: 'Código (ex.: F1, C2)', required: true }, { name: 'perspectiva', label: 'Perspectiva', options: Object.entries(SC_PERSP) },
    { name: 'titulo', label: 'Objetivo', required: true }, { name: 'descricao', label: 'Descrição' }, { name: 'responsavel', label: 'Responsável', required: true }]);
  if (!f) return; if (!f.descricao) delete f.descricao;
  await api('POST', '/bsc/objectives', f); toast('Objetivo criado'); loadBsc();
});
$('#scNovoInd').onclick = run(async () => {
  const objs = (scMapa?.perspectivas ?? []).flatMap((p) => p.objetivos.map((o) => [o.id, `${o.codigo} · ${o.titulo}`]));
  if (!objs.length) { toast('Cadastre um objetivo antes', true); return; }
  const f = await ask('Novo indicador', '', [{ name: 'objetivo_id', label: 'Objetivo', options: objs }, { name: 'codigo', label: 'Código (ex.: F1.1)', required: true },
    { name: 'nome', label: 'Nome', required: true }, { name: 'formula', label: 'Fórmula', required: true }, { name: 'fonte', label: 'Fonte do dado', required: true },
    { name: 'unidade', label: 'Unidade', options: [['percentual', 'Percentual'], ['numero', 'Número'], ['moeda', 'Moeda (R$)'], ['dias', 'Dias'], ['horas', 'Horas'], ['minutos', 'Minutos']] },
    { name: 'sentido', label: 'Sentido', options: [['maior_melhor', 'Maior é melhor'], ['menor_melhor', 'Menor é melhor']] },
    { name: 'periodicidade', label: 'Periodicidade', options: [['mensal', 'Mensal'], ['trimestral', 'Trimestral']] },
    { name: 'linha_base', label: 'Linha de base', type: 'number', step: 'any' }, { name: 'meta', label: 'Meta', type: 'number', step: 'any', required: true },
    { name: 'tolerancia_pct', label: 'Tolerância (%)', type: 'number', step: 'any', value: 10 }, { name: 'responsavel', label: 'Responsável', required: true }]);
  if (!f) return;
  const b = { ...f, meta: Number(f.meta), tolerancia_pct: Number(f.tolerancia_pct || 0), ...(f.linha_base ? { linha_base: Number(f.linha_base) } : {}) };
  if (!f.linha_base) delete b.linha_base;
  const i = await api('POST', '/bsc/indicators', b); toast(`Indicador ${i.codigo} criado`); loadBsc();
});
$('#scRefresh').onclick = () => loadBsc();

// ------------------------------------------------------------------ Planejamento estratégico (planos 5W2H)
const PJ_ORIG = { planejamento: 'Planejamento estratégico', auditoria: 'Auditoria', acreditacao: 'Acreditação', ouvidoria: 'Ouvidoria', seguranca_paciente: 'Segurança do paciente', indicador: 'Indicador', outros: 'Outros' };
const PJ_EV = { criacao: 'Criação', andamento: 'Andamento', reprogramacao: 'Reprogramação', conclusao: 'Conclusão', cancelamento: 'Cancelamento' };
const pjData = (d) => (d ? d.split('-').reverse().join('/') : '—');
const pjAdm = () => state.me.papel === 'admin';
let pjAberto = null;
const pjBotoes = (a) => (['pendente', 'em_andamento'].includes(a.situacao)
  ? `<button class="sm" data-pj-and="${a.id}">Andamento</button> <button class="sm primary" data-pj-ok="${a.id}">Concluir</button>${pjAdm() ? ` <button class="sm" data-pj-rep="${a.id}">Reprogramar</button> <button class="sm" data-pj-can="${a.id}">Cancelar</button>` : ''}` : '');
const pjLigar = (raiz) => {
  const acao = (attr, fn) => raiz.querySelectorAll(`[${attr}]`).forEach((b) => b.onclick = run(() => fn(b.getAttribute(attr))));
  acao('data-pj-and', async (id) => {
    const f = await ask('Andamento da ação', '', [{ name: 'progresso', label: 'Progresso (0 a 99%)', type: 'number', required: true }, { name: 'nota', label: 'O que foi feito', required: true }]);
    if (!f) return; await api('POST', `/plans/actions/${id}/progress`, { progresso: Number(f.progresso), nota: f.nota }); toast('Andamento registrado'); pjAtualizar();
  });
  acao('data-pj-ok', async (id) => {
    const f = await ask('Concluir ação', '', [{ name: 'evidencia', label: 'Evidência (o que comprova a conclusão)', required: true }, { name: 'custo_real', label: 'Custo real (R$)', type: 'number', step: '0.01' }]);
    if (!f) return; await api('POST', `/plans/actions/${id}/done`, { evidencia: f.evidencia, ...(f.custo_real ? { custo_real: reaisCampo(f.custo_real) } : {}) }); toast('Ação concluída'); pjAtualizar();
  });
  acao('data-pj-rep', async (id) => {
    const f = await ask('Reprogramar prazo', '<p class="muted small">O prazo original fica guardado e a reprogramação é contada.</p>', [{ name: 'prazo', label: 'Novo prazo', type: 'date', required: true }, { name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return; await api('POST', `/plans/actions/${id}/reschedule`, f); toast('Prazo reprogramado'); pjAtualizar();
  });
  acao('data-pj-can', async (id) => {
    const f = await ask('Cancelar ação', '', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return; await api('POST', `/plans/actions/${id}/cancel`, f); toast('Ação cancelada'); pjAtualizar();
  });
};
const pjAcoesTabela = (acoes, comPlano) => table([
  ...(comPlano ? [['Plano', (a) => `${esc(a.plano.codigo)}<div class="sub">${esc(a.plano.titulo)}</div>`]] : [['Nº', (a) => `<b>${a.numero}</b>`]]),
  ['O quê / como', (a) => `${esc(a.o_que)}<div class="sub">${esc(a.como)}</div>`], ['Quem / onde', (a) => `${esc(a.quem)}<div class="sub">${esc(a.onde)}</div>`],
  ['Prazo', (a) => `${pjData(a.prazo)}${a.reprogramacoes ? `<div class="sub">original ${pjData(a.prazo_original)} · ${a.reprogramacoes} reprog.</div>` : ''}${a.atrasada ? `<div class="ps-alerta">${a.dias_atraso} dia(s) de atraso</div>` : ''}`],
  ['Progresso', (a) => `${badge(a.situacao)}<div class="sub">${a.progresso}%</div>`],
  ['Quanto', (a) => `${brl(a.quanto.previsto)}${a.quanto.realizado != null ? `<div class="sub">real ${brl(a.quanto.realizado)}</div>` : ''}`],
  ['', pjBotoes],
], acoes);
const loadPlans = run(async () => {
  const [p, l] = await Promise.all([api('GET', '/plans/dashboard'), api('GET', `/plans?situacao=${$('#pjSituacao').value}`)]);
  $('#pjResumo').innerHTML = `<div><b>${p.planos_ativos}</b>planos ativos</div><div><b>${p.acoes_abertas}</b>ações abertas</div>
    <div class="${p.atrasadas ? 'err' : ''}"><b>${p.atrasadas}</b>atrasadas</div><div><b>${p.vencem_em_7_dias}</b>vencem em 7 dias</div>
    <div><b>${p.no_prazo_original_pct ?? '—'}${p.no_prazo_original_pct != null ? '%' : ''}</b>concluídas no prazo original (12 meses)</div>
    <div><b>${brl(p.custo.realizado)}</b>realizado de ${brl(p.custo.previsto)} previsto</div>`;
  $('#pjProximas').innerHTML = pjAcoesTabela(p.proximas, true);
  pjLigar($('#pjProximas'));
  $('#pjResp').innerHTML = table([['Responsável', (r) => esc(r.quem)], ['Abertas', (r) => r.abertas], ['Atrasadas', (r) => (r.atrasadas ? `<span class="ps-alerta">${r.atrasadas}</span>` : 0)]], p.por_responsavel);
  $('#pjPlanos').innerHTML = table([
    ['Plano', (x) => `<b>${esc(x.codigo)}</b><div class="sub">${esc(x.titulo)}</div>`], ['Origem', (x) => `${esc(PJ_ORIG[x.origem])}${x.referencia ? `<div class="sub">${esc(x.referencia)}</div>` : ''}`],
    ['Responsável', (x) => esc(x.responsavel)], ['Período', (x) => `${pjData(x.inicio)} a ${pjData(x.fim)}`],
    ['Andamento', (x) => `${x.resumo.concluidas}/${x.resumo.acoes} ações (${x.resumo.concluido_pct}%)${x.resumo.atrasadas ? `<div class="ps-alerta">${x.resumo.atrasadas} atrasada(s)</div>` : ''}`],
    ['Situação', (x) => badge(x.situacao)], ['', (x) => `<button class="sm" data-pj-abrir="${x.id}">Abrir</button>`],
  ], l.planos);
  document.querySelectorAll('#pjPlanos [data-pj-abrir]').forEach((b) => b.onclick = () => pjDetalhe(b.dataset.pjAbrir));
});
const pjDetalhe = run(async (id) => {
  const p = await api('GET', `/plans/${id}`);
  pjAberto = id;
  const ativo = p.situacao === 'ativo';
  $('#pjDet').hidden = false;
  $('#pjDet').innerHTML = `<h3>${esc(p.codigo)} · ${esc(p.titulo)} ${badge(p.situacao)}</h3>
    <p class="small"><b>Objetivo:</b> ${esc(p.objetivo)}</p>
    <p class="small">${esc(PJ_ORIG[p.origem])}${p.referencia ? ` (${esc(p.referencia)})` : ''} · responsável ${esc(p.responsavel)} · ${pjData(p.inicio)} a ${pjData(p.fim)}
      · ${p.resumo.concluidas}/${p.resumo.acoes} ações · progresso médio ${p.resumo.progresso_medio}% · ${brl(p.resumo.custo_realizado)} de ${brl(p.resumo.custo_previsto)}</p>
    ${p.encerramento ? `<p class="small">${p.situacao === 'concluido' ? 'Balanço' : 'Motivo'}: ${esc(p.encerramento.nota)} — ${esc(p.encerramento.por)}</p>` : ''}
    <div class="toolbar">${ativo && pjAdm() ? '<button class="sm primary" id="pjNovaAcao">Nova ação 5W2H</button><button class="sm" id="pjConcluir">Concluir plano</button><button class="sm" id="pjCancelar">Cancelar plano</button>' : ''}<button class="sm" id="pjFechar">Fechar</button></div>
    ${pjAcoesTabela(p.acoes, false)}
    <h4>Histórico</h4>${table([['Quando', (h) => dataHora(h.em)], ['Ação', (h) => h.numero], ['Etapa', (h) => esc(PJ_EV[h.tipo])], ['Nota', (h) => `${esc(h.nota)}${h.progresso != null ? ` <span class="sub">(${h.progresso}%)</span>` : ''}`], ['Por', (h) => esc(h.por)]],
      p.acoes.flatMap((a) => a.historico.map((h) => ({ ...h, numero: a.numero }))).sort((x, y) => (x.em < y.em ? 1 : -1)).slice(0, 40))}`;
  pjLigar($('#pjDet'));
  $('#pjFechar').onclick = () => { $('#pjDet').hidden = true; pjAberto = null; };
  if (ativo && pjAdm()) {
    $('#pjNovaAcao').onclick = run(async () => {
      const f = await ask('Nova ação (5W2H)', `<p class="muted small">Prazo entre ${pjData(p.inicio)} e ${pjData(p.fim)}.</p>`, [
        { name: 'o_que', label: 'O quê (what)', required: true }, { name: 'por_que', label: 'Por quê (why)', required: true }, { name: 'onde', label: 'Onde (where)', required: true },
        { name: 'quem', label: 'Quem (who)', required: true }, { name: 'prazo', label: 'Quando (when)', type: 'date', required: true }, { name: 'como', label: 'Como (how)', required: true },
        { name: 'quanto', label: 'Quanto custa (how much, R$)', type: 'number', step: '0.01' }]);
      if (!f) return; await api('POST', `/plans/${p.id}/actions`, { ...f, quanto: reaisCampo(f.quanto || 0) }); toast('Ação incluída'); pjAtualizar();
    });
    $('#pjConcluir').onclick = run(async () => {
      const f = await ask('Concluir plano', '', [{ name: 'balanco', label: 'Balanço: o objetivo foi atingido?', required: true }]);
      if (!f) return; await api('POST', `/plans/${p.id}/complete`, f); toast('Plano concluído'); pjAtualizar();
    });
    $('#pjCancelar').onclick = run(async () => {
      const f = await ask('Cancelar plano', '<p class="muted small">As ações em aberto também serão canceladas.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
      if (!f) return; await api('POST', `/plans/${p.id}/cancel`, f); toast('Plano cancelado'); pjAtualizar();
    });
  }
});
const pjAtualizar = () => { loadPlans(); if (pjAberto) pjDetalhe(pjAberto); };
$('#pjNovo').onclick = run(async () => {
  const f = await ask('Novo plano de ação', '', [{ name: 'titulo', label: 'Título', required: true }, { name: 'objetivo', label: 'Objetivo (meta mensurável)', required: true },
    { name: 'origem', label: 'Origem', options: Object.entries(PJ_ORIG) }, { name: 'referencia', label: 'Referência (ex.: OUV-2026-000001, achado da auditoria)' },
    { name: 'responsavel', label: 'Responsável pelo plano', required: true }, { name: 'inicio', label: 'Início', type: 'date', required: true, value: today() },
    { name: 'fim', label: 'Fim', type: 'date', required: true }]);
  if (!f) return; if (!f.referencia) delete f.referencia;
  const p = await api('POST', '/plans', f); toast(`Plano ${p.codigo} criado`); loadPlans(); pjDetalhe(p.id);
});
$('#pjRefresh').onclick = () => loadPlans();
$('#pjSituacao').onchange = () => loadPlans();

// ------------------------------------------------------------------ Rouparia (enxoval, setores e lavanderia)
const RO_CAT = { cama: 'Cama', banho: 'Banho', vestuario: 'Vestuário', cirurgico: 'Cirúrgico', outros: 'Outros' };
const RO_BX = { dano: 'Dano', perda: 'Perda', evasao: 'Evasão', condenada: 'Condenada', extravio_lavanderia: 'Extravio na lavanderia', outros: 'Outros' };
let roCad = null;
const roQtds = (f, itens) => itens.map((i) => ({ item_id: i.id ?? i.item_id, quantidade: Number(f[`q_${i.id ?? i.item_id}`] || 0) })).filter((l) => l.quantidade > 0);
const loadLinen = run(async () => {
  const [p, cad] = await Promise.all([api('GET', '/linen'), api('GET', '/linen/setup')]);
  roCad = cad;
  $('#roResumo').innerHTML = `<div><b>${p.totais.enxoval}</b>peças no enxoval</div><div><b>${p.totais.suja}</b>roupa suja a enviar</div>
    <div><b>${p.totais.na_lavanderia}</b>na lavanderia</div><div class="${p.remessas_atrasadas ? 'err' : ''}"><b>${p.remessas_atrasadas}</b>remessas atrasadas</div>
    <div><b>${num(p.mes.kg_enviado)} / ${num(p.mes.kg_devolvido)}</b>kg enviado / devolvido no mês</div>
    <div class="${p.mes.pecas_baixadas ? 'err' : ''}"><b>${p.mes.pecas_baixadas}</b>baixas no mês${p.mes.indice_perda_pct != null ? ` (${p.mes.indice_perda_pct}%)` : ''}</div>`;
  $('#roItens').innerHTML = table([
    ['Peça', (i) => `${esc(i.nome)}<div class="sub">${esc(RO_CAT[i.categoria])}</div>`], ['Central', (i) => i.central], ['Setores', (i) => i.setores],
    ['Suja', (i) => i.suja], ['Lavanderia', (i) => i.lavanderia], ['Enxoval', (i) => `<b>${i.enxoval}</b>`], ['Cota total', (i) => i.cota_total || '—'],
    ['Giro', (i) => (i.giro == null ? '—' : `<span class="${i.giro < 3 ? 'ps-alerta' : ''}">${i.giro}×</span>`)],
  ], p.por_item);
  $('#roAbaixo').innerHTML = p.setores_abaixo_da_cota.length ? table([['Setor', (x) => esc(x.setor)], ['Peça', (x) => esc(x.item)], ['No setor', (x) => x.no_setor], ['Cota', (x) => x.cota]], p.setores_abaixo_da_cota)
    : '<p class="muted small">Todos os setores dentro da cota.</p>';
  $('#roRemessas').innerHTML = table([
    ['Remessa', (r) => `<b>${esc(r.codigo)}</b><div class="sub">${esc(r.lavanderia)}</div>`], ['Envio', (r) => `${dataHora(r.enviada.em)}<div class="sub">${num(r.enviada.kg)} kg</div>`],
    ['Peças', (r) => `${r.pecas.enviadas} enviadas · <b>${r.pecas.pendentes}</b> a voltar`], ['Devolvido', (r) => `${num(r.kg_devolvido)} kg`],
    ['Situação', (r) => `${badge(r.situacao)}${r.atrasada ? `<div class="ps-alerta">${r.dias} dias</div>` : ''}`],
    ['', (r) => `<button class="sm primary" data-ro-ret="${r.id}">Receber</button>${state.me.papel === 'admin' ? ` <button class="sm" data-ro-enc="${r.id}">Encerrar</button>` : ''}`],
  ], p.remessas_abertas);
  document.querySelectorAll('#roRemessas [data-ro-ret]').forEach((b) => b.onclick = () => roReceber(p.remessas_abertas.find((r) => r.id === b.dataset.roRet)));
  document.querySelectorAll('#roRemessas [data-ro-enc]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Encerrar remessa', '<p class="muted small">As peças que não voltaram serão baixadas como extravio na lavanderia.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return; await api('POST', `/linen/batches/${b.dataset.roEnc}/close`, f); toast('Remessa encerrada'); loadLinen();
  }));
  $('#roBaixas').innerHTML = p.mes.baixas.length ? table([['Motivo', (x) => esc(RO_BX[x.motivo] ?? x.motivo)], ['Peça', (x) => esc(x.peca)], ['Quantidade', (x) => x.quantidade]], p.mes.baixas) : '<p class="muted small">Nenhuma baixa no mês.</p>';
});
const roSetor = async (titulo) => {
  const setores = roCad.setores.filter((s) => s.ativo);
  if (!setores.length) { toast('Cadastre um setor (admin)', true); return null; }
  const f = await ask(titulo, '', [{ name: 'setor_id', label: 'Setor', options: setores.map((s) => [s.id, s.nome]) }]);
  return f?.setor_id ?? null;
};
const roItensAtivos = () => roCad.itens.filter((i) => i.ativo);
$('#roDistribuir').onclick = run(async () => {
  const setor = await roSetor('Distribuir para o setor'); if (!setor) return;
  const sg = await api('GET', `/linen/sectors/${setor}/suggestion`);
  const itens = roItensAtivos();
  const f = await ask(`Distribuir para ${sg.setor.nome}`, '<p class="muted small">Sugerido = cota − o que já está no setor, limitado ao que há na central.</p>',
    itens.map((i) => { const s = sg.itens.find((x) => x.item_id === i.id); return { name: `q_${i.id}`, label: `${i.nome}${s ? ` (cota ${s.cota}, no setor ${s.no_setor}, central ${s.central})` : ''}`, type: 'number', value: s?.sugerido ? String(s.sugerido) : '' }; }));
  if (!f) return; const l = roQtds(f, itens); if (!l.length) return;
  await api('POST', '/linen/distribution', { setor_id: setor, itens: l }); toast('Distribuição registrada'); loadLinen();
});
$('#roColetar').onclick = run(async () => {
  const setor = await roSetor('Coleta de roupa suja'); if (!setor) return;
  const itens = roItensAtivos();
  const f = await ask('Coleta de roupa suja', '', itens.map((i) => ({ name: `q_${i.id}`, label: i.nome, type: 'number' })));
  if (!f) return; const l = roQtds(f, itens); if (!l.length) return;
  await api('POST', '/linen/collection', { setor_id: setor, itens: l }); toast('Coleta registrada'); loadLinen();
});
$('#roEnviar').onclick = run(async () => {
  const f = await ask('Enviar à lavanderia', '<p class="muted small">Envia toda a roupa suja; informe o peso da pesagem na saída.</p>',
    [{ name: 'lavanderia', label: 'Lavanderia', required: true }, { name: 'kg', label: 'Peso (kg)', type: 'number', step: '0.01', required: true }]);
  if (!f) return;
  const r = await api('POST', '/linen/batches', { lavanderia: f.lavanderia, kg: reaisCampo(f.kg) }); toast(`Remessa ${r.codigo}: ${r.pecas.enviadas} peças`); loadLinen();
});
const roReceber = run(async (r) => {
  const pend = r.itens.filter((i) => i.pendentes > 0);
  const campos = [{ name: 'kg', label: 'Peso devolvido (kg)', type: 'number', step: '0.01' }];
  for (const i of pend) campos.push({ name: `l_${i.item_id}`, label: `${i.nome}: limpas (faltam ${i.pendentes})`, type: 'number', value: String(i.pendentes) },
    { name: `r_${i.item_id}`, label: `${i.nome}: relave (manchadas)`, type: 'number' }, { name: `c_${i.item_id}`, label: `${i.nome}: condenadas`, type: 'number' });
  const f = await ask(`Retorno da remessa ${r.codigo}`, '', campos);
  if (!f) return;
  const itens = pend.map((i) => ({ item_id: i.item_id, limpas: Number(f[`l_${i.item_id}`] || 0), relave: Number(f[`r_${i.item_id}`] || 0), condenadas: Number(f[`c_${i.item_id}`] || 0) }))
    .filter((x) => x.limpas + x.relave + x.condenadas > 0);
  if (!itens.length) return;
  const x = await api('POST', `/linen/batches/${r.id}/return`, { itens, ...(f.kg ? { kg: reaisCampo(f.kg) } : {}) });
  toast(x.situacao === 'concluida' ? 'Remessa concluída' : `Retorno parcial: faltam ${x.pecas.pendentes} peça(s)`); loadLinen();
});
$('#roBaixa').onclick = run(async () => {
  const setores = roCad.setores.filter((s) => s.ativo);
  const f = await ask('Baixa de peças', '', [{ name: 'item_id', label: 'Peça', options: roItensAtivos().map((i) => [i.id, i.nome]) }, { name: 'quantidade', label: 'Quantidade', type: 'number', required: true },
    { name: 'onde', label: 'De onde', options: [['central', 'Rouparia central'], ...setores.map((s) => [s.id, `Setor: ${s.nome}`])] },
    { name: 'motivo', label: 'Motivo', options: Object.entries(RO_BX).filter(([k]) => k !== 'extravio_lavanderia') }, { name: 'nota', label: 'Detalhe', required: true }]);
  if (!f) return;
  const b = { item_id: f.item_id, quantidade: Number(f.quantidade), motivo: f.motivo, nota: f.nota, local: f.onde === 'central' ? 'central' : 'setor' };
  if (f.onde !== 'central') b.setor_id = f.onde;
  await api('POST', '/linen/write-off', b); toast('Baixa registrada'); loadLinen();
});
$('#roNovaPeca').onclick = run(async () => {
  const f = await ask('Nova peça do enxoval', '', [{ name: 'nome', label: 'Nome', required: true }, { name: 'categoria', label: 'Categoria', options: Object.entries(RO_CAT) },
    { name: 'peso_kg', label: 'Peso unitário (kg)', type: 'number', step: '0.001', required: true }]);
  if (!f) return; await api('POST', '/linen/items', { ...f, peso_kg: reaisCampo(f.peso_kg) }); toast('Peça cadastrada'); loadLinen();
});
$('#roNovoSetor').onclick = run(async () => {
  const f = await ask('Novo setor', '', [{ name: 'nome', label: 'Nome', required: true }]);
  if (!f) return; await api('POST', '/linen/sectors', f); toast('Setor cadastrado'); loadLinen();
});
$('#roCota').onclick = run(async () => {
  const f = await ask('Cota do setor', '<p class="muted small">Quantidade de cada peça que o setor deve ter (par).</p>', [{ name: 'setor_id', label: 'Setor', options: roCad.setores.filter((s) => s.ativo).map((s) => [s.id, s.nome]) },
    { name: 'item_id', label: 'Peça', options: roItensAtivos().map((i) => [i.id, i.nome]) }, { name: 'cota', label: 'Cota', type: 'number', required: true }]);
  if (!f) return; await api('POST', '/linen/pars', { ...f, cota: Number(f.cota) }); toast('Cota definida'); loadLinen();
});
$('#roEntrada').onclick = run(async () => {
  const f = await ask('Entrada de peças novas', '', [{ name: 'item_id', label: 'Peça', options: roItensAtivos().map((i) => [i.id, i.nome]) },
    { name: 'quantidade', label: 'Quantidade', type: 'number', required: true }, { name: 'nota', label: 'Nota fiscal / fornecedor', required: true }]);
  if (!f) return; await api('POST', '/linen/stock-in', { ...f, quantidade: Number(f.quantidade) }); toast('Entrada registrada'); loadLinen();
});
$('#roRefresh').onclick = () => loadLinen();

// ------------------------------------------------------------------ SAME (arquivo de prontuários físicos)
const SM_FIN = { assistencial: 'Assistencial (1 dia útil)', faturamento: 'Faturamento (3)', auditoria: 'Auditoria (3)', juridico: 'Jurídico (5, admin)', pesquisa: 'Pesquisa (5, admin)', outros: 'Outros (2)' };
const SM_EV = { abertura: 'Abertura', solicitacao: 'Pedido', entrega: 'Entrega', devolucao: 'Devolução', cancelamento: 'Cancelamento', extravio: 'Extravio', localizado: 'Localizado', mudanca_local: 'Mudança de local' };
const smData = (d) => d.split('-').reverse().join('/');
let smPac = null;
const loadSame = run(async () => {
  if (!$('#smDia').value) $('#smDia').value = addDays(today(), 1);
  const [p, l] = await Promise.all([api('GET', '/same'), api('GET', `/same/loans?situacao=${$('#smSituacao').value}`)]);
  $('#smResumo').innerHTML = `<div><b>${p.volumes.arquivados}</b>volumes no arquivo</div><div><b>${p.volumes.emprestados}</b>emprestados</div>
    <div class="${p.atrasados ? 'err' : ''}"><b>${p.atrasados}</b>em atraso</div><div><b>${p.a_separar}</b>pedidos a separar</div>
    <div class="${p.volumes.extraviados ? 'err' : ''}"><b>${p.volumes.extraviados}</b>extraviados</div>
    <div><b>${p.devolucao_no_prazo_pct ?? '—'}${p.devolucao_no_prazo_pct != null ? '%' : ''}</b>devolvidos no prazo (30 dias)</div>`;
  $('#smPedidos').innerHTML = table([
    ['Pedido', (x) => `<b>${esc(x.codigo)}</b><div class="sub">${dataHora(x.solicitado.em)}</div>`],
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)} · vol. ${x.volume.numero}</div>`],
    ['Local no arquivo', (x) => esc(x.volume.local)],
    ['Setor', (x) => `${esc(x.setor)}<div class="sub">${esc(x.solicitante)} · ${esc(x.finalidade)}${x.atendimento ? ` · ${esc(x.atendimento)}` : ''}</div>`],
    ['Prazo', (x) => `${smData(x.prazo)}${x.atrasado ? `<div class="ps-alerta">${x.dias_atraso} dia(s) de atraso</div>` : ''}`],
    ['Situação', (x) => `${badge(x.situacao)}${x.entrega ? `<div class="sub">com ${esc(x.entrega.a)}</div>` : ''}`],
    ['', (x) => (x.situacao === 'solicitado' ? `<button class="sm primary" data-sm-ent="${x.id}">Entregar</button> <button class="sm" data-sm-can="${x.id}">Cancelar</button>`
      : x.situacao === 'entregue' ? `<button class="sm primary" data-sm-dev="${x.id}">Devolução</button>${state.me.papel === 'admin' ? ` <button class="sm" data-sm-ext="${x.id}">Extravio</button>` : ''}` : '')],
  ], l.pedidos);
  const acao = (sel, fn) => document.querySelectorAll(`#tab-same [${sel}]`).forEach((b) => b.onclick = run(() => fn(b.dataset[sel.replace('data-', '').replace(/-(\w)/g, (_, c) => c.toUpperCase())])));
  acao('data-sm-ent', async (id) => {
    const f = await ask('Entregar volume', '', [{ name: 'entregue_a', label: 'Entregue a (nome de quem recebeu)', required: true }]);
    if (!f) return; await api('POST', `/same/loans/${id}/deliver`, f); toast('Entrega registrada'); smAtualizar();
  });
  acao('data-sm-dev', async (id) => {
    const f = await ask('Devolução ao arquivo', '<p class="muted small">Deixe o local em branco para guardar no mesmo lugar.</p>', [{ name: 'local', label: 'Novo local (opcional)' }]);
    if (!f) return; await api('POST', `/same/loans/${id}/return`, f.local ? f : {}); toast('Volume devolvido ao arquivo'); smAtualizar();
  });
  acao('data-sm-can', async (id) => {
    const f = await ask('Cancelar pedido', '', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return; await api('POST', `/same/loans/${id}/cancel`, f); toast('Pedido cancelado'); smAtualizar();
  });
  acao('data-sm-ext', async (id) => {
    const f = await ask('Registrar extravio', '<p class="muted small">O volume fica como extraviado até ser localizado.</p>', [{ name: 'motivo', label: 'O que foi feito para localizar', required: true }]);
    if (!f) return; await api('POST', `/same/loans/${id}/lost`, f); toast('Extravio registrado'); smAtualizar();
  });
  $('#smExtraviados').innerHTML = p.extraviados.length ? `<h3 class="mn-h">Extraviados</h3>${table([
    ['Paciente', (x) => `${esc(x.paciente)}<div class="sub">${esc(x.prontuario)} · vol. ${x.numero}</div>`], ['Último pedido', (x) => esc(x.pedido ?? '—')],
    ['', (x) => `<button class="sm" data-sm-loc="${x.volume_id}">Localizado</button>`]], p.extraviados)}` : '';
  acao('data-sm-loc', async (id) => {
    const f = await ask('Volume localizado', '', [{ name: 'local', label: 'Local no arquivo', required: true }, { name: 'nota', label: 'Onde foi encontrado', required: true }]);
    if (!f) return; await api('POST', `/same/volumes/${id}/found`, f); toast('Volume de volta ao arquivo'); smAtualizar();
  });
  const sp = await api('GET', `/same/pull-list?data=${$('#smDia').value}`);
  $('#smSeparacao').innerHTML = `<p class="small">${sp.itens.length} paciente(s) agendado(s) com prontuário físico · <b>${sp.a_separar}</b> a separar</p>` + table([
    ['Horário', (i) => dataHora(i.inicio)], ['Paciente', (i) => `${esc(i.paciente)}<div class="sub">${esc(i.prontuario)} · ${esc(i.procedimento)}</div>`],
    ['Volume', (i) => `${i.volume.numero} · ${esc(i.volume.local)}${i.volume.situacao !== 'arquivado' ? ` <span class="ps-alerta">${esc(i.volume.situacao)}</span>` : ''}`],
    ['Pedido', (i) => (i.pedido ? `${esc(i.pedido.codigo)}<div class="sub">${esc(i.pedido.situacao)} · ${esc(i.pedido.setor)}</div>` : i.a_separar ? '<i>a separar</i>' : '—')],
  ], sp.itens);
  $('#smLote').disabled = !sp.a_separar;
});
const smBuscar = run(async () => {
  const pr = $('#smProntuario').value.trim();
  if (!pr) { smPac = null; $('#smPaciente').innerHTML = ''; return; }
  const q = await api('GET', `/same/patient?prontuario=${encodeURIComponent(pr)}`);
  smPac = q;
  $('#smPaciente').innerHTML = `<div class="card"><p><b>${esc(q.paciente.nome)}</b> · ${esc(q.paciente.prontuario)} · ${q.volumes.length} volume(s) físico(s)</p>
    <div class="toolbar"><button class="primary" id="smNovoVol">Abrir volume ${q.volumes.length + 1}</button></div>
    ${table([['Volume', (v) => `<b>${v.numero}</b>`], ['Local', (v) => esc(v.local)], ['Situação', (v) => badge(v.situacao)],
      ['Pedido aberto', (v) => (v.pedido_aberto ? `${esc(v.pedido_aberto.codigo)}<div class="sub">${esc(v.pedido_aberto.situacao)} · ${esc(v.pedido_aberto.setor)} · prazo ${smData(v.pedido_aberto.prazo)}</div>` : '—')],
      ['Histórico', (v) => v.historico.slice(0, 3).map((e) => `<div class="sub">${dataHora(e.em)} · ${esc(SM_EV[e.tipo])}${e.nota ? `: ${esc(e.nota)}` : ''}</div>`).join('')],
      ['', (v) => (v.situacao !== 'extraviado' && !v.pedido_aberto ? `<button class="sm primary" data-sm-ped="${v.id}">Pedir</button>` : '')
        + (v.situacao === 'arquivado' ? ` <button class="sm" data-sm-mov="${v.id}">Mudar local</button>` : '')]], q.volumes)}</div>`;
  $('#smNovoVol').onclick = run(async () => {
    const f = await ask(`Abrir volume ${q.volumes.length + 1} · ${q.paciente.nome}`, '', [{ name: 'local', label: 'Local no arquivo (arquivo, estante, prateleira)', required: true }, { name: 'observacao', label: 'Observação' }]);
    if (!f) return; const b = { prontuario: q.paciente.prontuario, local: f.local }; if (f.observacao) b.observacao = f.observacao;
    await api('POST', '/same/volumes', b); toast('Volume aberto'); smAtualizar();
  });
  document.querySelectorAll('#smPaciente [data-sm-ped]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Pedir volume do arquivo', '', [{ name: 'setor', label: 'Setor', required: true }, { name: 'solicitante', label: 'Solicitante', required: true },
      { name: 'finalidade', label: 'Finalidade (prazo em dias úteis)', options: Object.entries(SM_FIN) }, { name: 'atendimento', label: 'Protocolo do atendimento (opcional)' },
      { name: 'prazo', label: 'Prazo de devolução (opcional)', type: 'date' }]);
    if (!f) return; const body = { volume_id: b.dataset.smPed, setor: f.setor, solicitante: f.solicitante, finalidade: f.finalidade };
    for (const k of ['atendimento', 'prazo']) if (f[k]) body[k] = f[k];
    const r = await api('POST', '/same/loans', body); toast(`Pedido ${r.codigo} · devolver até ${smData(r.prazo)}`); smAtualizar();
  }));
  document.querySelectorAll('#smPaciente [data-sm-mov]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Mudar local', '', [{ name: 'local', label: 'Novo local', required: true }]);
    if (!f) return; await api('POST', `/same/volumes/${b.dataset.smMov}/location`, f); toast('Local atualizado'); smAtualizar();
  }));
});
const smAtualizar = () => { loadSame(); if (smPac) smBuscar(); };
$('#smBuscar').onclick = () => smBuscar();
$('#smProntuario').onkeydown = (e) => { if (e.key === 'Enter') smBuscar(); };
$('#smRefresh').onclick = () => loadSame();
$('#smSituacao').onchange = () => loadSame();
$('#smDia').onchange = () => loadSame();
$('#smLote').onclick = run(async () => {
  const f = await ask(`Pedir os volumes da agenda de ${smData($('#smDia').value)}`, '', [{ name: 'setor', label: 'Setor', required: true, value: 'Ambulatório' }, { name: 'solicitante', label: 'Solicitante', required: true }]);
  if (!f) return;
  const r = await api('POST', '/same/pull-list', { data: $('#smDia').value, ...f }); toast(`${r.criados.length} pedido(s) criados`); loadSame();
});

// ------------------------------------------------------------------ Tesouraria (caixa da recepção)
const CX_FORMA = { dinheiro: 'Dinheiro', pix: 'PIX', cartao: 'Cartão' };
const CX_MOV = { recebimento: 'Recebimento', sangria: 'Sangria', suprimento: 'Suprimento', estorno: 'Estorno' };
const CX_SIT = { aberto: 'aberto', fechado: 'fechado — a conferir', conferido: 'conferido' };
let cxTurno = null;
const loadCash = run(async () => {
  if (!$('#cxDia').value) $('#cxDia').value = today();
  const [cx, meu, pn] = await Promise.all([api('GET', '/cash/registers'), api('GET', '/cash/mine'), api('GET', `/cash?data=${$('#cxDia').value}`)]);
  cxTurno = meu.turno;
  $('#cxCaixa').innerHTML = cx.caixas.filter((c) => c.ativo).map((c) => `<option value="${c.id}" ${c.turno_aberto ? 'disabled' : ''}>${esc(c.nome)}${c.turno_aberto ? ` (em uso: ${esc(c.turno_aberto.operador)})` : ''}</option>`).join('')
    || '<option value="">Nenhum caixa cadastrado</option>';
  $('#cxAbrirBox').hidden = !!cxTurno;
  const t = cxTurno;
  if (t) {
    const ativos = t.movimentos;
    $('#cxMeu').innerHTML = `<div class="card"><p><b>Turno ${esc(t.codigo)}</b> · ${esc(t.caixa.nome)} · aberto às ${dataHora(t.abertura)} · troco inicial ${brl(t.troco_inicial)}</p>
      <div class="toolbar"><button class="primary" id="cxSangria">Sangria</button><button id="cxSuprimento">Suprimento</button><button id="cxFechar">Fechar turno</button></div>
      <p class="muted small">Fechamento cego: conte a gaveta e os comprovantes de PIX e cartão; o sistema só compara depois que você informar.</p>
      ${table([['Hora', (m) => dataHora(m.em)], ['Movimento', (m) => `${esc(CX_MOV[m.tipo])}${m.estornado ? ' <span class="ps-alerta">estornado</span>' : ''}`],
        ['Forma', (m) => esc(CX_FORMA[m.forma])], ['Valor', (m) => `${m.tipo === 'sangria' || m.tipo === 'estorno' ? '−' : ''}${brl(m.valor)}${m.troco ? `<div class="sub">entregue ${brl(m.entregue)} · troco ${brl(m.troco)}</div>` : ''}`],
        ['Atendimento / descrição', (m) => (m.atendimento ? `${esc(m.atendimento)}<div class="sub">${esc(m.paciente)}</div>` : '') + (m.descricao ? `<div class="sub">${esc(m.descricao)}</div>` : '')],
        ['', (m) => (m.tipo === 'recebimento' && !m.estornado ? `<button class="sm" data-cx-est="${m.id}">Estornar</button>` : '')]], ativos)}</div>`;
    $('#cxSangria').onclick = () => cxDinheiro('withdrawal');
    $('#cxSuprimento').onclick = () => cxDinheiro('deposit');
    $('#cxFechar').onclick = () => cxFechar();
    document.querySelectorAll('#cxMeu [data-cx-est]').forEach((b) => b.onclick = run(async () => {
      const f = await ask('Estornar recebimento', '<p class="muted small">O atendimento volta para "particular pendente".</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
      if (!f) return;
      await api('POST', `/cash/movements/${b.dataset.cxEst}/reverse`, f); toast('Recebimento estornado'); loadCash();
    }));
    const { pendentes } = await api('GET', '/cash/receivables');
    $('#cxReceber').innerHTML = `<h3 class="mn-h">A receber (particular)</h3>` + table([
      ['Atendimento', (p) => `${esc(p.atendimento)}<div class="sub">${dataHora(p.inicio)} · ${esc(p.situacao)}</div>`],
      ['Paciente', (p) => `${esc(p.paciente)}<div class="sub">${esc(p.prontuario)}</div>`], ['Procedimento', (p) => esc(p.procedimento)], ['Valor', (p) => brl(p.valor)],
      ['', (p) => `<button class="sm primary" data-cx-rec="${p.id}">Receber</button>`]], pendentes);
    document.querySelectorAll('#cxReceber [data-cx-rec]').forEach((b) => b.onclick = () => cxReceber(pendentes.find((p) => p.id === b.dataset.cxRec)));
  } else {
    $('#cxMeu').innerHTML = '<p class="muted">Você não tem turno de caixa aberto.</p>';
    $('#cxReceber').innerHTML = '';
  }
  const tt = pn.totais;
  $('#cxResumo').innerHTML = `<div><b>${brl(tt.total)}</b>recebido no dia</div><div><b>${brl(tt.dinheiro)}</b>dinheiro</div><div><b>${brl(tt.pix)}</b>PIX</div>
    <div><b>${brl(tt.cartao)}</b>cartão</div><div><b>${brl(tt.sangrias)}</b>sangrias</div><div class="${tt.diferenca ? 'err' : ''}"><b>${brl(tt.diferenca)}</b>diferença nos fechamentos</div>
    <div class="${tt.a_conferir ? 'err' : ''}"><b>${tt.a_conferir}</b>turnos a conferir</div>`;
  const conf = ['faturamento', 'admin'].includes(state.me.papel);
  $('#cxTurnos').innerHTML = table([
    ['Turno', (s) => `<b>${esc(s.codigo)}</b><div class="sub">${esc(s.caixa)}${s.de_outro_dia ? ' · outro dia' : ''}</div>`], ['Operador', (s) => esc(s.operador)],
    ['Abertura / fechamento', (s) => `${dataHora(s.abertura)}${s.fechamento ? `<div class="sub">${dataHora(s.fechamento)}</div>` : ''}`],
    ['Recebido', (s) => `${brl(s.recebido.dinheiro + s.recebido.pix + s.recebido.cartao)}<div class="sub">${s.recebimentos} receb.${s.estornos ? ` · ${s.estornos} estorno(s)` : ''}</div>`],
    ['Sangria', (s) => brl(s.sangrias)],
    ['Diferença', (s) => (s.diferenca == null ? '—' : `<span class="${s.diferenca ? 'ps-alerta' : ''}">${brl(s.diferenca)}</span>${s.justificativa ? `<div class="sub">${esc(s.justificativa)}</div>` : ''}`)],
    ['Situação', (s) => `${badge(s.situacao)}${s.conferido_por ? `<div class="sub">${esc(s.conferido_por)}</div>` : ''}`],
    ['', (s) => `<button class="sm" data-cx-ver="${s.id}">Ver</button>${conf && s.situacao === 'fechado' ? ` <button class="sm" data-cx-conf="${s.id}">Conferir</button>` : ''}`],
  ], pn.turnos);
  document.querySelectorAll('#cxTurnos [data-cx-ver]').forEach((b) => b.onclick = () => cxVer(b.dataset.cxVer));
  document.querySelectorAll('#cxTurnos [data-cx-conf]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Conferir turno', '<p class="muted small">Com diferença, registre a providência.</p>', [{ name: 'observacao', label: 'Observação' }]);
    if (!f) return;
    await api('POST', `/cash/sessions/${b.dataset.cxConf}/review`, f.observacao ? f : {}); toast('Turno conferido'); loadCash();
  }));
  $('#cxFora').innerHTML = pn.fora_do_caixa.length ? `<h3 class="mn-h">Pagamentos particulares fora do caixa</h3>${table([
    ['Atendimento', (f) => esc(f.atendimento)], ['Paciente', (f) => esc(f.paciente)], ['Valor', (f) => brl(f.valor)], ['Forma', (f) => esc(f.forma ?? '—')], ['Quando', (f) => dataHora(f.em)]], pn.fora_do_caixa)}` : '';
});
const cxReceber = run(async (p) => {
  const f = await ask(`Receber ${brl(p.valor)} · ${p.paciente}`, `<p class="muted small">${esc(p.atendimento)} · ${esc(p.procedimento)}</p>`, [
    { name: 'forma', label: 'Forma', options: Object.entries(CX_FORMA) }, { name: 'valor_entregue', label: 'Valor entregue em dinheiro (para calcular o troco)', type: 'number', step: '0.01' }]);
  if (!f) return;
  const b = { registro_id: p.id, forma: f.forma };
  if (f.forma === 'dinheiro' && f.valor_entregue) b.valor_entregue = reaisCampo(f.valor_entregue);
  if (f.forma === 'cartao') { const c = await pedirCartao(p.valor); if (c === null) return; if (c) b.cartao = c; }
  const r = await api('POST', `/cash/sessions/${cxTurno.id}/receive`, b);
  toast(r.recebimento.troco ? `Recebido · troco ${brl(r.recebimento.troco)}` : r.recebimento.cartao ? `Recebido · ${cartaoTxt(r.recebimento.cartao)}` : 'Recebido'); loadCash();
});
const cxDinheiro = run(async (tipo) => {
  const sg = tipo === 'withdrawal';
  const f = await ask(sg ? 'Sangria (retirada de dinheiro)' : 'Suprimento (entrada de troco)', '', [{ name: 'valor', label: 'Valor (R$)', type: 'number', step: '0.01', required: true },
    { name: sg ? 'destino' : 'origem', label: sg ? 'Destino (cofre, depósito...)' : 'Origem', required: true }]);
  if (!f) return;
  await api('POST', `/cash/sessions/${cxTurno.id}/${tipo}`, { ...f, valor: reaisCampo(f.valor) }); toast(sg ? 'Sangria registrada' : 'Suprimento registrado'); loadCash();
});
const cxFechar = run(async () => {
  const f = await ask(`Fechar turno ${cxTurno.codigo}`, '<p class="muted small">Informe o que contou. Se não bater com o sistema, será pedida a justificativa.</p>', [
    { name: 'dinheiro', label: 'Dinheiro na gaveta (R$)', type: 'number', step: '0.01', required: true }, { name: 'pix', label: 'PIX (R$)', type: 'number', step: '0.01', required: true },
    { name: 'cartao', label: 'Cartão (R$)', type: 'number', step: '0.01', required: true }, { name: 'justificativa', label: 'Justificativa da diferença (se houver)' }]);
  if (!f) return;
  const b = { dinheiro: reaisCampo(f.dinheiro), pix: reaisCampo(f.pix), cartao: reaisCampo(f.cartao) };
  if (f.justificativa) b.justificativa = f.justificativa;
  const t = await api('POST', `/cash/sessions/${cxTurno.id}/close`, b);
  const d = t.fechamento.diferenca;
  toast(d.dinheiro || d.pix || d.cartao ? `Turno fechado com diferença (dinheiro ${brl(d.dinheiro)}, PIX ${brl(d.pix)}, cartão ${brl(d.cartao)})` : 'Turno fechado sem diferença');
  loadCash();
});
const cxVer = run(async (id) => {
  const t = await api('GET', `/cash/sessions/${id}`);
  const fe = t.fechamento;
  await ask(`Turno ${t.codigo} · ${t.caixa.nome}`, `<p class="small">${esc(t.operador)} · troco inicial ${brl(t.troco_inicial)} · ${esc(CX_SIT[t.situacao])}</p>
    ${fe ? table([['Forma', (k) => CX_FORMA[k]], ['Esperado', (k) => brl(fe.esperado[k])], ['Contado', (k) => brl(fe.contado[k])], ['Diferença', (k) => brl(fe.diferenca[k])]], ['dinheiro', 'pix', 'cartao'])
      + (fe.justificativa ? `<p class="small">Justificativa: ${esc(fe.justificativa)}</p>` : '') : ''}
    ${t.conferencia ? `<p class="small">Conferido por ${esc(t.conferencia.por)}${t.conferencia.observacao ? `: ${esc(t.conferencia.observacao)}` : ''}</p>` : ''}
    ${table([['Hora', (m) => dataHora(m.em)], ['Movimento', (m) => esc(CX_MOV[m.tipo])], ['Forma', (m) => esc(CX_FORMA[m.forma])], ['Valor', (m) => brl(m.valor)],
      ['Detalhe', (m) => esc(m.atendimento ?? m.descricao ?? '')]], t.movimentos)}`);
  $('#modalOk').hidden = false;
});
$('#cxAbrir').onclick = run(async () => {
  if (!$('#cxCaixa').value) return toast('Cadastre um caixa (admin)', true);
  await api('POST', '/cash/sessions', { caixa_id: $('#cxCaixa').value, troco: reaisCampo($('#cxTroco').value || 0) }); toast('Turno aberto'); loadCash();
});
$('#cxNovo').onclick = run(async () => {
  const f = await ask('Novo caixa', '', [{ name: 'nome', label: 'Nome (ex.: Guichê 1)', required: true }]);
  if (!f) return;
  await api('POST', '/cash/registers', f); toast('Caixa cadastrado'); loadCash();
});
$('#cxRefresh').onclick = () => loadCash();
$('#cxDia').onchange = () => loadCash();

// ------------------------------------------------------------------ SAC / Ouvidoria e pesquisa de satisfação
const OV_TIPO = { reclamacao: 'Reclamação', elogio: 'Elogio', sugestao: 'Sugestão', solicitacao: 'Solicitação', denuncia: 'Denúncia', informacao: 'Informação' };
const OV_CANAL = { presencial: 'Presencial', telefone: 'Telefone', whatsapp: 'WhatsApp', email: 'E-mail', site: 'Site', caixa_sugestoes: 'Caixa de sugestões', pesquisa: 'Pesquisa de satisfação' };
const OV_AREA = { recepcao: 'Recepção', enfermagem: 'Enfermagem', medica: 'Equipe médica', farmacia: 'Farmácia', faturamento: 'Faturamento', higienizacao: 'Higienização',
  nutricao: 'Nutrição', estrutura: 'Estrutura / conforto', agendamento: 'Agendamento', outros: 'Outros' };
const OV_SIT = { aberta: 'Aberta', em_analise: 'Em análise', respondida: 'Respondida', encerrada: 'Encerrada' };
const OV_MEIO = { telefone: 'Telefone', whatsapp: 'WhatsApp', email: 'E-mail', presencial: 'Presencial', carta: 'Carta', sem_retorno: 'Sem retorno (anônimo)' };
const OV_EV = { registro: 'Registro', encaminhamento: 'Encaminhamento', parecer: 'Parecer da área', resposta: 'Resposta', encerramento: 'Encerramento', reabertura: 'Reabertura' };
const ovOpt = (m) => Object.entries(m);
const ovData = (d) => d.split('-').reverse().join('/');
const loadOmbudsman = run(async () => {
  const qs = new URLSearchParams({ situacao: $('#ovSituacao').value });
  if ($('#ovTipo').value) qs.set('tipo', $('#ovTipo').value);
  if ($('#ovVencidas').checked) qs.set('vencidas', '1');
  if ($('#ovBusca').value.trim()) qs.set('busca', $('#ovBusca').value.trim());
  const [l, p] = await Promise.all([api('GET', `/ombudsman?${qs}`), api('GET', '/ombudsman/dashboard')]);
  const r = p.respostas, n = p.nps;
  $('#ovResumo').innerHTML = `<div><b>${p.pendentes}</b>pendentes</div><div class="${p.vencidas ? 'err' : ''}"><b>${p.vencidas}</b>vencidas</div>
    <div><b>${p.aguardando_encerramento}</b>respondidas a encerrar</div><div><b>${r.no_prazo_pct ?? '—'}${r.no_prazo_pct != null ? '%' : ''}</b>respondidas no prazo (mês)</div>
    <div><b>${r.satisfacao_media ?? '—'}</b>avaliação média (1–5)</div><div class="${n.nps != null && n.nps < 0 ? 'err' : ''}"><b>${n.nps ?? '—'}</b>NPS do mês (${n.respostas} resp.)</div>`;
  $('#ovLista').innerHTML = table([
    ['Protocolo', (c) => `<b>${esc(c.protocolo)}</b><div class="sub">${dataHora(c.registrada_em)}</div>`],
    ['Tipo', (c) => `${esc(OV_TIPO[c.tipo])}${c.prioridade === 'alta' ? ' <span class="ps-alerta">alta</span>' : ''}<div class="sub">${esc(OV_CANAL[c.canal])}</div>`],
    ['Manifestante', (c) => (c.anonimo ? '<i>anônimo</i>' : `${esc(c.nome ?? '')}${c.paciente ? `<div class="sub">${esc(c.paciente.prontuario)}</div>` : ''}`)],
    ['Área', (c) => `${esc(OV_AREA[c.area])}${c.responsavel ? `<div class="sub">${esc(c.responsavel)}</div>` : ''}`],
    ['Descrição', (c) => esc(c.descricao.length > 90 ? `${c.descricao.slice(0, 90)}…` : c.descricao)],
    ['Situação', (c) => badge(c.situacao, OV_SIT[c.situacao])],
    ['Prazo', (c) => `${ovData(c.prazo)}${c.vencida ? '<div class="ps-alerta">vencida</div>' : c.dias_restantes != null ? `<div class="sub">${c.dias_restantes} dia(s)</div>` : ''}`],
    ['', (c) => `<button class="sm" data-ov-det="${c.id}">Abrir</button>`],
  ], l.manifestacoes);
  document.querySelectorAll('#tab-sac [data-ov-det]').forEach((b) => b.onclick = () => ovDetalhe(b.dataset.ovDet));
  $('#ovPorArea').innerHTML = table([['Área', (a) => esc(OV_AREA[a.area])], ['Manifestações', (a) => a.quantidade], ['Reclamações/denúncias', (a) => a.reclamacoes], ['Elogios', (a) => a.elogios]], p.por_area);
  $('#ovNps').innerHTML = `<p class="small">Promotores (9–10): ${n.promotores} · neutros (7–8): ${n.neutros} · detratores (0–6): ${n.detratores}${n.media != null ? ` · nota média ${n.media}` : ''}</p>`
    + (n.por_tipo.length ? table([['Tipo de atendimento', (t) => esc(t.tipo)], ['Respostas', (t) => t.respostas], ['NPS', (t) => t.nps]], n.por_tipo) : '')
    + (n.lista_detratores.length ? `<h4>Detratores</h4>${table([
      ['Nota', (d) => `<b>${d.nota}</b>`], ['Paciente', (d) => `${esc(d.paciente)}<div class="sub">${esc(d.atendimento)} · ${esc(d.procedimento)}</div>`],
      ['Comentário', (d) => esc(d.comentario ?? '—')],
      ['', (d) => (d.manifestacao ? esc(d.manifestacao) : `<button class="sm" data-ov-pesq="${d.id}">Abrir reclamação</button>`)],
    ], n.lista_detratores)}` : '');
  document.querySelectorAll('#tab-sac [data-ov-pesq]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Abrir reclamação a partir da pesquisa', '', [{ name: 'area', label: 'Área envolvida', options: ovOpt(OV_AREA) }]);
    if (!f) return;
    const c = await api('POST', `/ombudsman/surveys/${b.dataset.ovPesq}/case`, f); toast(`Manifestação ${c.protocolo} aberta`); loadOmbudsman(); ovDetalhe(c.id);
  }));
});
const ovDetalhe = run(async (id) => {
  const c = await api('GET', `/ombudsman/${id}`);
  const bt = [];
  if (['aberta', 'em_analise'].includes(c.situacao)) bt.push(['forward', c.situacao === 'aberta' ? 'Encaminhar à área' : 'Reencaminhar']);
  if (c.situacao === 'em_analise') bt.push(['opinion', 'Registrar parecer'], ['answer', 'Responder ao manifestante']);
  if (c.situacao === 'respondida') bt.push(['close', 'Encerrar']);
  if (c.situacao === 'encerrada') bt.push(['reopen', 'Reabrir']);
  $('#ovDet').hidden = false;
  $('#ovDet').innerHTML = `<h3>${esc(c.protocolo)} · ${esc(OV_TIPO[c.tipo])} ${badge(c.situacao, OV_SIT[c.situacao])}</h3>
    <p class="small">${esc(OV_CANAL[c.canal])} · ${esc(OV_AREA[c.area])} · prazo ${ovData(c.prazo)}${c.vencida ? ' <span class="ps-alerta">vencida</span>' : ''}${c.reaberturas ? ` · reaberta ${c.reaberturas}×` : ''}</p>
    <p class="small">${c.anonimo ? '<i>Manifestação anônima</i>' : `${esc(c.nome ?? '')}${c.contato ? ` · ${esc(c.contato)}` : ''}`}${c.paciente ? ` · paciente ${esc(c.paciente.nome)} (${esc(c.paciente.prontuario)})` : ''}${c.atendimento ? ` · atendimento ${esc(c.atendimento)}` : ''}</p>
    <p>${esc(c.descricao)}</p>
    ${c.resposta ? `<p class="small"><b>Resposta (${esc(OV_MEIO[c.resposta.meio])}${c.resposta.no_prazo ? ', no prazo' : ', fora do prazo'}):</b> ${esc(c.resposta.texto)}</p>` : ''}
    ${c.encerramento ? `<p class="small">Encerrada por ${esc(c.encerramento.por)}${c.encerramento.satisfacao ? ` · avaliação ${c.encerramento.satisfacao}/5` : ''}${c.encerramento.resolvida != null ? ` · ${c.encerramento.resolvida ? 'resolvida' : 'não resolvida'}` : ''}</p>` : ''}
    <div class="toolbar">${bt.map(([a, t]) => `<button class="sm" data-ov-acao="${a}">${t}</button>`).join('')}<button class="sm" id="ovFechar">Fechar</button></div>
    <h4>Histórico</h4>${table([['Quando', (e) => dataHora(e.em)], ['Etapa', (e) => esc(OV_EV[e.tipo])], ['Por', (e) => esc(e.por)], ['Nota', (e) => esc(e.nota ?? '')]], c.historico)}`;
  $('#ovFechar').onclick = () => { $('#ovDet').hidden = true; };
  document.querySelectorAll('#ovDet [data-ov-acao]').forEach((b) => b.onclick = run(async () => {
    const a = b.dataset.ovAcao;
    const campos = {
      forward: [{ name: 'area', label: 'Área', options: ovOpt(OV_AREA), value: c.area }, { name: 'responsavel', label: 'Responsável pela análise', required: true, value: c.responsavel ?? '' },
        { name: 'observacao', label: 'Observação' }],
      opinion: [{ name: 'texto', label: 'Parecer da área (apuração e providências)', required: true }],
      answer: [{ name: 'resposta', label: 'Resposta ao manifestante (mín. 20 caracteres)', required: true },
        { name: 'meio', label: 'Meio', options: c.anonimo ? [['sem_retorno', OV_MEIO.sem_retorno]] : ovOpt(OV_MEIO).filter(([k]) => k !== 'sem_retorno' || !c.contato) }],
      close: [{ name: 'satisfacao', label: 'Avaliação do manifestante', options: [['', 'Não avaliou'], ['5', '5 — muito satisfeito'], ['4', '4'], ['3', '3'], ['2', '2'], ['1', '1 — muito insatisfeito']] },
        { name: 'resolvida', label: 'Considerou resolvida?', options: [['', 'Não informou'], ['sim', 'Sim'], ['nao', 'Não']] }],
      reopen: [{ name: 'motivo', label: 'Motivo da reabertura', required: true }],
    }[a];
    const f = await ask(b.textContent, '', campos);
    if (!f) return;
    const body = { ...f };
    if (a === 'forward' && !body.observacao) delete body.observacao;
    if (a === 'close') { body.satisfacao = f.satisfacao ? Number(f.satisfacao) : undefined; body.resolvida = f.resolvida ? f.resolvida === 'sim' : undefined; }
    await api('POST', `/ombudsman/${c.id}/${a}`, body); toast('Registrado'); loadOmbudsman(); ovDetalhe(c.id);
  }));
  $('#ovDet').scrollIntoView({ behavior: 'smooth' });
});
$('#ovNova').onclick = run(async () => {
  const f = await ask('Nova manifestação', '<p class="muted small">Deixe o nome em branco para registrar como anônima (sem retorno).</p>', [
    { name: 'tipo', label: 'Tipo', options: ovOpt(OV_TIPO) }, { name: 'canal', label: 'Canal', options: ovOpt(OV_CANAL).filter(([k]) => k !== 'pesquisa') },
    { name: 'area', label: 'Área envolvida', options: ovOpt(OV_AREA) }, { name: 'descricao', label: 'Descrição', required: true },
    { name: 'nome', label: 'Nome do manifestante' }, { name: 'contato', label: 'Telefone ou e-mail para retorno' },
    { name: 'prontuario', label: 'Prontuário do paciente (opcional)' }, { name: 'atendimento', label: 'Protocolo do atendimento (opcional)' },
    { name: 'prioridade', label: 'Prioridade', options: [['normal', 'Normal (10 dias úteis)'], ['alta', 'Alta (5 dias úteis)']] }]);
  if (!f) return;
  const b = { tipo: f.tipo, canal: f.canal, area: f.area, descricao: f.descricao, prioridade: f.prioridade, anonimo: !f.nome };
  if (f.nome) for (const k of ['nome', 'contato', 'prontuario', 'atendimento']) if (f[k]) b[k] = f[k];
  const c = await api('POST', '/ombudsman', b); toast(`Manifestação ${c.protocolo} registrada · prazo ${ovData(c.prazo)}`); loadOmbudsman(); ovDetalhe(c.id);
});
$('#ovPesquisa').onclick = run(async () => {
  const f = await ask('Pesquisa de satisfação', '<p class="muted small">De 0 a 10, quanto recomendaria o hospital a um amigo ou familiar?</p>', [
    { name: 'atendimento', label: 'Protocolo do atendimento realizado', required: true }, { name: 'nota', label: 'Nota (0 a 10)', type: 'number', required: true },
    { name: 'comentario', label: 'Comentário' }, { name: 'canal', label: 'Canal', options: ovOpt(OV_CANAL).filter(([k]) => !['caixa_sugestoes', 'pesquisa'].includes(k)) }]);
  if (!f) return;
  const r = await api('POST', '/ombudsman/surveys', { atendimento: f.atendimento, nota: Number(f.nota), canal: f.canal, ...(f.comentario ? { comentario: f.comentario } : {}) });
  toast(`Pesquisa registrada (${r.classificacao})`); loadOmbudsman();
});
$('#ovRefresh').onclick = () => loadOmbudsman();
for (const s of ['#ovSituacao', '#ovTipo', '#ovVencidas']) $(s).onchange = () => loadOmbudsman();
$('#ovBusca').onkeydown = (e) => { if (e.key === 'Enter') loadOmbudsman(); };

// ------------------------------------------------------------------ Visitas (portaria)
const VS_TIPO = { visitante: 'Visitante', acompanhante: 'Acompanhante' };
const vsTempo = (m) => (m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`);
const vsHora = (d) => new Date(d).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
let vsPaciente = null;
const loadVisits = run(async () => {
  const r = await api('GET', '/visits');
  const t = r.totais;
  $('#vsResumo').innerHTML = `<div><b>${t.dentro}</b>pessoas dentro agora</div><div><b>${t.acompanhantes}</b>acompanhantes</div><div><b>${t.visitantes}</b>visitantes</div>
    <div><b>${t.entradas_hoje}</b>entradas hoje</div><div class="${t.com_alerta ? 'err' : ''}"><b>${t.com_alerta}</b>com alerta</div>`;
  $('#vsDentro').innerHTML = table([
    ['Crachá', (v) => `<b>${esc(v.cracha)}</b><div class="sub">${esc(VS_TIPO[v.tipo])}</div>`],
    ['Pessoa', (v) => `${esc(v.nome)}<div class="sub">${esc(v.parentesco)} · ${esc(v.doc_tipo.toUpperCase())} ${esc(v.doc_final)}</div>`],
    ['Paciente', (v) => `${esc(v.paciente.nome)}<div class="sub">${esc(v.paciente.prontuario)} · ${esc(v.local)}</div>`],
    ['Entrada', (v) => `${vsHora(v.entrada)}<div class="sub">${vsTempo(v.minutos)}</div>`],
    ['Alertas', (v) => [v.alertas.includes('permanencia') ? `<span class="ps-alerta">visita acima de ${r.limites.permanencia_visitante_min / 60} h</span>` : '',
      v.alertas.includes('restricao') ? '<span class="ps-alerta">restrição ativa: peça para sair</span>' : '', v.orientado_precaucao ? '<span class="muted">orientado sobre precaução</span>' : ''].filter(Boolean).join('<br>') || '—'],
    ['', (v) => `<button class="sm" data-vs-out="${v.id}">Saída</button>`],
  ], r.dentro);
  $('#vsSaidas').innerHTML = table([
    ['Crachá', (v) => esc(v.cracha)], ['Pessoa', (v) => `${esc(v.nome)} <span class="sub">${esc(VS_TIPO[v.tipo])}</span>`],
    ['Paciente', (v) => esc(v.paciente.nome)], ['Entrada', (v) => vsHora(v.entrada)], ['Saída', (v) => vsHora(v.saida)], ['Permanência', (v) => vsTempo(v.minutos)],
  ], r.saidas_hoje);
  $('#vsRestricoes').innerHTML = table([
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)}</div>`],
    ['Restrição', (x) => (x.tipo === 'suspensas' ? '<b>Visitas suspensas</b>' : `Impedido: ${esc(x.pessoa ?? '')} ${esc((x.doc_tipo ?? '').toUpperCase())} ${esc(x.doc_final ?? '')}`)],
    ['Motivo', (x) => `${esc(x.motivo)}<div class="sub">pedido de ${esc(x.solicitado_por)}</div>`],
    ['', (x) => `<button class="sm" data-vs-end="${x.id}">Encerrar</button>`],
  ], r.restricoes);
  document.querySelectorAll('#tab-visitas [data-vs-out]').forEach((b) => b.onclick = run(async () => {
    await api('POST', `/visits/${b.dataset.vsOut}/exit`, {}); toast('Saída registrada'); loadVisits();
  }));
  document.querySelectorAll('#tab-visitas [data-vs-end]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Encerrar restrição', '', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/visits/restrictions/${b.dataset.vsEnd}/end`, f); toast('Restrição encerrada'); vsBuscar(); loadVisits();
  }));
});
const vsBuscar = run(async () => {
  const pr = $('#vsProntuario').value.trim();
  if (!pr) { vsPaciente = null; $('#vsPaciente').innerHTML = ''; return; }
  const q = await api('GET', `/visits/patient?prontuario=${encodeURIComponent(pr)}`);
  vsPaciente = q;
  const susp = q.restricoes.some((x) => x.tipo === 'suspensas');
  $('#vsPaciente').innerHTML = `<div class="card"><p><b>${esc(q.paciente.nome)}</b> · ${esc(q.paciente.prontuario)}${q.paciente.idade != null ? ` · ${q.paciente.idade} anos` : ''}</p>
    <p class="small">${q.atendimento ? `Atendimento ${esc(q.atendimento.protocolo)} · ${esc(q.atendimento.local)} · ${badge(q.atendimento.situacao)}` : '<span class="ps-alerta">Sem atendimento hoje nem leito ocupado: não recebe visita.</span>'}</p>
    ${q.direito_acompanhante ? `<p class="small">Direito a acompanhante: ${esc(q.direito_acompanhante)}</p>` : ''}
    ${q.precaucoes.length ? `<p class="small ps-alerta">Precaução: ${q.precaucoes.map((p) => esc(p.nome)).join(', ')} — oriente EPI e higiene das mãos${q.precaucoes.some((p) => p.tipo === 'protetora') ? '; protetora: só o acompanhante' : ''}.</p>` : ''}
    ${susp ? '<p class="ps-alerta">Visitas suspensas.</p>' : ''}
    ${q.restricoes.filter((x) => x.tipo === 'pessoa').map((x) => `<p class="small ps-alerta">Impedido: ${esc(x.pessoa ?? '')} ${esc((x.doc_tipo ?? '').toUpperCase())} ${esc(x.doc_final)}</p>`).join('')}
    <p class="small">Dentro agora: ${q.dentro.acompanhantes} acompanhante(s), ${q.dentro.visitantes} visitante(s).</p>
    <div class="toolbar"><button class="primary" id="vsEntAcomp" ${q.pode_entrar.acompanhante ? '' : 'disabled'}>Entrada de acompanhante</button>
      <button class="primary" id="vsEntVis" ${q.pode_entrar.visitante ? '' : 'disabled'}>Entrada de visitante</button>
      <button id="vsSusp">${susp ? 'Visitas já suspensas' : 'Suspender visitas'}</button><button id="vsImpedir">Impedir pessoa</button></div></div>`;
  $('#vsEntAcomp').onclick = () => vsEntrada('acompanhante');
  $('#vsEntVis').onclick = () => vsEntrada('visitante');
  $('#vsSusp').disabled = susp;
  $('#vsSusp').onclick = () => vsRestringir('suspensas');
  $('#vsImpedir').onclick = () => vsRestringir('pessoa');
});
const VS_DOC = [['cpf', 'CPF'], ['rg', 'RG'], ['outro', 'Outro (certidão, passaporte)']];
const vsEntrada = run(async (tipo) => {
  const q = vsPaciente;
  const campos = [{ name: 'nome', label: 'Nome completo', required: true }, { name: 'doc_tipo', label: 'Documento', options: VS_DOC },
    { name: 'doc_numero', label: 'Número do documento', required: true }, { name: 'parentesco', label: 'Parentesco / relação', required: true },
    { name: 'nascimento', label: 'Nascimento (obrigatório se menor)', type: 'date' }, { name: 'telefone', label: 'Telefone' }];
  if (tipo === 'visitante') campos.push({ name: 'autorizacao_menor', label: 'Autorização (visitante menor de 12 anos)' });
  if (q.precaucoes.length) campos.push({ name: 'orientado', label: `Orientado sobre a precaução (${q.precaucoes.map((p) => p.nome).join(', ')})? Digite SIM`, required: true });
  const f = await ask(`${VS_TIPO[tipo]} de ${q.paciente.nome}`, `<p class="muted small">${esc(q.atendimento.local)}</p>`, campos);
  if (!f) return;
  const b = { prontuario: q.paciente.prontuario, tipo, nome: f.nome, doc_tipo: f.doc_tipo, doc_numero: f.doc_numero, parentesco: f.parentesco,
              orientado_precaucao: /^sim$/i.test(f.orientado ?? '') };
  for (const k of ['nascimento', 'telefone', 'autorizacao_menor']) if (f[k]) b[k] = f[k];
  const r = await api('POST', '/visits', b);
  toast(`Entrada registrada · crachá ${r.cracha}`); vsBuscar(); loadVisits();
});
const vsRestringir = run(async (tipo) => {
  const q = vsPaciente;
  const campos = tipo === 'pessoa' ? [{ name: 'nome_pessoa', label: 'Nome', required: true }, { name: 'doc_tipo', label: 'Documento', options: VS_DOC },
    { name: 'doc_numero', label: 'Número do documento', required: true }] : [];
  campos.push({ name: 'motivo', label: 'Motivo', required: true }, { name: 'solicitado_por', label: 'Pedido de (equipe, paciente, família)', required: true });
  const f = await ask(tipo === 'pessoa' ? `Impedir pessoa de visitar ${q.paciente.nome}` : `Suspender visitas de ${q.paciente.nome}`, '', campos);
  if (!f) return;
  await api('POST', '/visits/restrictions', { prontuario: q.paciente.prontuario, tipo, ...f }); toast('Restrição registrada'); vsBuscar(); loadVisits();
});
$('#vsBuscar').onclick = () => vsBuscar();
$('#vsProntuario').onkeydown = (e) => { if (e.key === 'Enter') vsBuscar(); };
$('#vsRefresh').onclick = () => loadVisits();
$('#vsSaidaCracha').onclick = run(async () => {
  const c = $('#vsCracha').value.trim(); if (!c) return;
  await api('POST', '/visits/exit', { cracha: c }); $('#vsCracha').value = ''; toast('Saída registrada'); loadVisits();
});
$('#vsCracha').onkeydown = (e) => { if (e.key === 'Enter') $('#vsSaidaCracha').click(); };

// ------------------------------------------------------------------ Controle bancário
const BC_AJ = { tarifa: 'Tarifa bancária', rendimento: 'Rendimento', transferencia: 'Transferência entre contas', imposto: 'Imposto (IOF etc.)', estorno: 'Estorno', outros: 'Outros' };
// ------------------------------------------------------------------ cartões: maquininhas e recebíveis (ADR-082)
const CR_MOD = { debito: 'Débito', credito: 'Crédito à vista', parcelado: 'Parcelado' };
const cartaoTxt = (c) => `${c.maquininha} ${CR_MOD[c.modalidade].toLowerCase()}${c.parcelas > 1 ? ` ${c.parcelas}x` : ''}: líquido ${brl(c.liquido)} (taxa ${brl(c.taxa)})`;
/** Dados da venda no cartão: undefined sem maquininha cadastrada; null se cancelou. */
async function pedirCartao(valor) {
  const { maquininhas } = await api('GET', '/card/acquirers');
  const ativas = maquininhas.filter((m) => m.ativa);
  if (!ativas.length) return undefined;
  const maxP = Math.max(...ativas.map((m) => m.parcelado.max_parcelas));
  const f = await ask('Venda no cartão', `<p class="muted small">${valor ? `${brl(valor)} · ` : ''}A taxa e o prazo da maquininha geram os recebíveis da agenda (aba Cartões).</p>${table([
    ['Maquininha', (m) => esc(m.nome)], ['Débito', (m) => `${String(m.debito.taxa).replace('.', ',')}% · D+${m.debito.dias}`], ['Crédito', (m) => `${String(m.credito.taxa).replace('.', ',')}% · D+${m.credito.dias}`],
    ['Parcelado', (m) => (m.parcelado.max_parcelas > 1 ? `${String(m.parcelado.taxa).replace('.', ',')}% · até ${m.parcelado.max_parcelas}x` : '—')]], ativas)}`, [
    { name: 'maquininha_id', label: 'Maquininha', options: ativas.map((m) => [m.id, m.nome]) },
    { name: 'modalidade', label: 'Modalidade', options: Object.entries(CR_MOD) },
    { name: 'parcelas', label: 'Parcelas (só no parcelado)', options: Array.from({ length: maxP }, (_, i) => [String(i + 1), `${i + 1}x`]), value: '1' },
    { name: 'autorizacao', label: 'NSU / autorização do comprovante (opcional)' }]);
  if (!f) return null;
  return { maquininha_id: f.maquininha_id, modalidade: f.modalidade, parcelas: f.modalidade === 'parcelado' ? Number(f.parcelas) : 1, autorizacao: f.autorizacao || undefined };
}
const CR_SIT = { previsto: 'previsto', atrasado: 'atrasado', recebido: 'recebido', cancelado: 'cancelado', antecipado: 'antecipado' };
const CR_ANT = { aberta: 'aguardando crédito', recebida: 'creditada', cancelada: 'cancelada' };
let crCache = null;
const loadCards = run(async () => {
  const qs = new URLSearchParams({ situacao: $('#crSituacao').value });
  if ($('#crMaq').value) qs.set('maquininha_id', $('#crMaq').value);
  const [mq, r, an] = await Promise.all([api('GET', '/card/acquirers'), api('GET', `/card/receivables?${qs}`), api('GET', '/card/advances')]);
  crCache = { mq, r, an };
  const sel = $('#crMaq').value;
  $('#crMaq').innerHTML = `<option value="">Todas as maquininhas</option>${mq.maquininhas.map((m) => `<option value="${m.id}"${m.id === sel ? ' selected' : ''}>${esc(m.nome)}</option>`).join('')}`;
  const s = r.resumo, admin = state.me?.papel === 'admin';
  $('#crNova').hidden = !admin;
  $('#crResumo').innerHTML = `<div><b>${brl(s.a_receber)}</b>a receber das adquirentes</div><div class="${s.qtd_atrasados ? 'err' : ''}"><b>${brl(s.atrasado)}</b>atrasado (${s.qtd_atrasados})</div>
    <div><b>${brl(s.proximos_7_dias)}</b>cai em 7 dias</div><div><b>${brl(s.recebido_no_mes)}</b>recebido no mês</div>
    <div><b>${brl(s.taxas_vendas_do_mes)}</b>taxas das vendas do mês (${s.vendas_do_mes ? `${(s.taxas_vendas_do_mes / s.vendas_do_mes * 100).toFixed(2).replace('.', ',')}%` : '—'})</div>
    <div><b>${brl(an.resumo.em_aberto)}</b>antecipação aguardando crédito (${an.resumo.qtd_em_aberto})</div><div><b>${brl(an.resumo.descontos_do_mes)}</b>descontos de antecipação no mês</div>`;
  $('#crAnt').innerHTML = an.antecipacoes.length ? table([
    ['Crédito', (a) => `${diaBR(a.credito_previsto)}${a.recebido_em ? `<div class="sub">creditada em ${diaBR(a.recebido_em)}</div>` : ''}`],
    ['Maquininha', (a) => `${esc(a.maquininha)}<div class="sub">pedida em ${diaBR(a.pedido)} · ${a.recebiveis} recebível(is)${a.observacao ? ` · ${esc(a.observacao)}` : ''}</div>`],
    ['Antecipado', (a) => brl(a.bruto)], ['Desconto', (a) => `${brl(a.desconto)}<div class="sub">${a.taxa_mes !== null ? `${String(a.taxa_mes).replace('.', ',')}% a.m.` : 'valor informado'}</div>`],
    ['Creditado', (a) => `<b>${brl(a.liquido)}</b>`],
    ['Situação', (a) => `${badge(CR_ANT[a.situacao])}${a.motivo_cancelamento ? `<div class="sub">${esc(a.motivo_cancelamento)}</div>` : ''}`],
    ['', (a) => (a.situacao === 'aberta' ? `<button class="sm" data-cr-ac="${a.id}">Cancelar</button>` : '')],
  ], an.antecipacoes) : '<p class="muted">Nenhuma antecipação.</p>';
  document.querySelectorAll('[data-cr-ac]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Cancelar antecipação', '<p class="muted small">Os recebíveis voltam a previstos nas datas originais.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    const x = await api('POST', `/card/advances/${b.dataset.crAc}/cancel`, f); toast(`Antecipação cancelada · ${x.recebiveis_liberados} recebível(is) liberado(s)`); loadCards();
  }));
  $('#crMaqs').innerHTML = mq.maquininhas.length ? table([
    ['Maquininha', (m) => `<b>${esc(m.nome)}</b>${m.ativa ? '' : ' <span class="muted">(inativa)</span>'}<div class="sub">${m.conta_bancaria ? `credita em ${esc(m.conta_bancaria.apelido)}` : 'qualquer conta'}</div>`],
    ['Débito', (m) => `${String(m.debito.taxa).replace('.', ',')}% · D+${m.debito.dias}`], ['Crédito à vista', (m) => `${String(m.credito.taxa).replace('.', ',')}% · D+${m.credito.dias}`],
    ['Parcelado', (m) => (m.parcelado.max_parcelas > 1 ? `${String(m.parcelado.taxa).replace('.', ',')}% · até ${m.parcelado.max_parcelas}x · ${m.parcelado.dias_por_parcela} dias por parcela` : 'não aceita')],
    ['', (m) => (admin ? `<div class="actions"><button class="sm" data-cr-ed="${m.id}">Editar</button><button class="sm" data-cr-at="${m.id}">${m.ativa ? 'Desativar' : 'Ativar'}</button></div>` : '')],
  ], mq.maquininhas) : '<p class="muted">Nenhuma maquininha: sem cadastro, a venda no cartão não gera recebível.</p>';
  $('#crList').innerHTML = r.recebiveis.length ? table([
    ['Previsto', (c) => `${diaBR(c.previsto)}${c.recebido_em ? `<div class="sub">recebido em ${diaBR(c.recebido_em)}</div>` : ''}`],
    ['Venda', (c) => `${esc(c.atendimento)} · ${esc(c.paciente)}<div class="sub">${diaBR(c.venda)} · ${esc(c.maquininha)} · ${CR_MOD[c.modalidade]}${c.parcelas > 1 ? ` ${c.parcela}/${c.parcelas}` : ''}${c.autorizacao ? ` · NSU ${esc(c.autorizacao)}` : ''}</div>`],
    ['Bruto', (c) => brl(c.bruto)], ['Taxa', (c) => `${brl(c.taxa)}<div class="sub">${String(c.aliquota).replace('.', ',')}%</div>`], ['Líquido', (c) => `<b>${brl(c.liquido)}</b>`],
    ['Situação', (c) => `${badge(CR_SIT[c.situacao])}${c.motivo_cancelamento ? `<div class="sub">${esc(c.motivo_cancelamento)}</div>` : ''}`],
  ], r.recebiveis) : '<p class="muted">Nenhum recebível nesse filtro.</p>';
  document.querySelectorAll('[data-cr-ed]').forEach((b) => b.onclick = run(async () => { if (await crForm(crCache.mq.maquininhas.find((m) => m.id === b.dataset.crEd))) loadCards(); }));
  document.querySelectorAll('[data-cr-at]').forEach((b) => b.onclick = run(async () => {
    const m = crCache.mq.maquininhas.find((x) => x.id === b.dataset.crAt);
    await api('PATCH', `/card/acquirers/${m.id}`, { ativa: !m.ativa }); toast(m.ativa ? 'Maquininha desativada' : 'Maquininha ativada'); loadCards();
  }));
  loadVendas();
});
async function crForm(m) {
  const { contas } = await api('GET', '/bank/accounts').catch(() => ({ contas: [] }));
  const f = await ask(m ? `Editar ${m.nome}` : 'Nova maquininha', '<p class="muted small">Taxa (%) e prazo (dias corridos) do contrato com a adquirente. Mudanças valem para as próximas vendas.</p>', [
    { name: 'nome', label: 'Nome (ex.: Stone recepção)', value: m?.nome ?? '', required: true },
    { name: 'conta', label: 'Conta onde cai o crédito', options: [['', 'Qualquer conta'], ...(contas ?? []).filter((c) => c.ativa).map((c) => [c.id, c.apelido])], value: m?.conta_bancaria?.id ?? '' },
    { name: 'dt', label: 'Débito: taxa %', type: 'number', step: '0.01', value: m?.debito.taxa ?? '1.2', required: true },
    { name: 'dd', label: 'Débito: dias para cair', type: 'number', value: m?.debito.dias ?? '1', required: true },
    { name: 'ct', label: 'Crédito à vista: taxa %', type: 'number', step: '0.01', value: m?.credito.taxa ?? '3', required: true },
    { name: 'cd', label: 'Crédito à vista: dias para cair', type: 'number', value: m?.credito.dias ?? '30', required: true },
    { name: 'pt', label: 'Parcelado: taxa %', type: 'number', step: '0.01', value: m?.parcelado.taxa ?? '4', required: true },
    { name: 'pd', label: 'Parcelado: dias por parcela', type: 'number', value: m?.parcelado.dias_por_parcela ?? '30', required: true },
    { name: 'pm', label: 'Parcelado: máximo de parcelas (1 = não aceita)', type: 'number', value: m?.parcelado.max_parcelas ?? '6', required: true }]);
  if (!f) return false;
  const n = (v) => Number(String(v).replace(',', '.'));
  const body = { nome: f.nome, conta_bancaria_id: f.conta || null, debito: { taxa: n(f.dt), dias: n(f.dd) }, credito: { taxa: n(f.ct), dias: n(f.cd) },
                 parcelado: { taxa: n(f.pt), dias_por_parcela: n(f.pd), max_parcelas: n(f.pm) } };
  await api(m ? 'PATCH' : 'POST', m ? `/card/acquirers/${m.id}` : '/card/acquirers', body);
  toast(m ? 'Maquininha atualizada' : 'Maquininha cadastrada'); return true;
}
$('#crRefresh').onclick = () => loadCards();

// ------------------------------------------------------------------ LGPD (ADR-086)
const LG_TIPO = { confirmacao: 'Confirmação de tratamento', acesso: 'Acesso aos dados', correcao: 'Correção', anonimizacao: 'Anonimização ou bloqueio',
  eliminacao: 'Eliminação', portabilidade: 'Portabilidade', compartilhamento: 'Com quem compartilhamos', revogacao: 'Revogação de consentimento',
  oposicao: 'Oposição a um tratamento', informacao: 'Outras informações' };
const LG_FIN = { whatsapp_nao_essencial: 'Mensagens não essenciais pelo WhatsApp (cobrança, avisos)', pesquisa_satisfacao: 'Pesquisa de satisfação',
  pesquisa_clinica: 'Pesquisa clínica', uso_imagem: 'Uso de imagem', campanhas: 'Campanhas e divulgação' };
const LG_CANAL = { presencial: 'Presencial', email: 'E-mail', telefone: 'Telefone', whatsapp: 'WhatsApp', carta: 'Carta', site: 'Site' };
const LG_VINC = { titular: 'Titular', responsavel_legal: 'Responsável legal', procurador: 'Procurador' };
const loadPrivacy = run(async () => {
  const r = await api('GET', `/privacy/requests?situacao=${$('#lgSit').value}`), s = r.resumo, admin = state.me?.papel === 'admin';
  $('#lgResumo').innerHTML = `<div><b>${s.abertos}</b>em aberto</div><div class="${s.atrasados ? 'err' : ''}"><b>${s.atrasados}</b>fora do prazo</div>
    <div><b>${s.vencem_em_3_dias}</b>vencem em 3 dias</div><div><b>${s.respondidos_no_ano}</b>respondidos no ano (${s.respondidos_fora_do_prazo} fora do prazo)</div>`;
  $('#lgList').innerHTML = r.pedidos.length ? table([
    ['Protocolo', (p) => `<b>${esc(p.protocolo)}</b><div class="sub">${LG_CANAL[p.canal]} · ${diaBR(p.recebido_em)}</div>`],
    ['Pedido', (p) => `${esc(p.tipo_nome)}<div class="sub">${esc(p.paciente.nome)} · ${esc(p.paciente.prontuario ?? '')}</div>`],
    ['Solicitante', (p) => `${esc(p.solicitante.nome)}<div class="sub">${LG_VINC[p.solicitante.vinculo]} · ${p.identidade_conferida ? 'identidade conferida' : '<span class="err">identidade a conferir</span>'}</div>`],
    ['Prazo', (p) => `${diaBR(p.prazo)}${p.dias_restantes !== null ? `<div class="sub">${p.dias_restantes >= 0 ? `${p.dias_restantes} dia(s)` : `${-p.dias_restantes} dia(s) de atraso`}</div>` : ''}`],
    ['Situação', (p) => badge(p.situacao)],
    ['', (p) => `<div class="actions"><button class="sm" data-lg-ver="${p.id}">Ver</button>${admin && ['aberto', 'atrasado'].includes(p.situacao) ? `<button class="sm" data-lg-resp="${p.id}">Responder</button>` : ''}</div>`],
  ], r.pedidos) : '<p class="muted">Nenhum pedido nesse filtro.</p>';
  document.querySelectorAll('[data-lg-ver]').forEach((b) => b.onclick = run(async () => {
    const p = await api('GET', `/privacy/requests/${b.dataset.lgVer}`);
    await ask(`${p.protocolo}: ${p.tipo_nome}`, `<p>${esc(p.paciente.nome)} (${esc(p.paciente.prontuario ?? '')}) · pedido por ${esc(p.solicitante.nome)}, ${LG_VINC[p.solicitante.vinculo].toLowerCase()}</p>
      ${p.detalhes ? `<p class="small">${esc(p.detalhes)}</p>` : ''}${p.analise ? `<p class="small"><b>Análise:</b> ${esc(p.analise.orientacao)}</p>` : ''}
      ${p.resposta ? `<p class="small"><b>Resposta (${esc(p.situacao)}):</b> ${esc(p.resposta)}${p.fundamento ? `<br><b>Fundamento:</b> ${esc(p.fundamento)}` : ''}<br><span class="muted">${esc(p.respondido_por)} · ${new Date(p.respondido_em).toLocaleString('pt-BR')}</span></p>` : ''}`, []);
  }));
  document.querySelectorAll('[data-lg-resp]').forEach((b) => b.onclick = run(async () => {
    const p = await api('GET', `/privacy/requests/${b.dataset.lgResp}`);
    const f = await ask(`Responder ${p.protocolo}`, `<p class="small">${esc(p.tipo_nome)} · ${esc(p.paciente.nome)}</p>${p.analise ? `<p class="small"><b>Análise:</b> ${esc(p.analise.orientacao)}</p>` : ''}
      <p class="muted small">Atender exige a identidade conferida; negar exige o fundamento legal. Para acesso ou portabilidade, gere o "Relatório do titular".</p>`, [
      { name: 'situacao', label: 'Resultado', options: [['atendido', 'Atendido'], ['negado', 'Negado']] },
      { name: 'resposta', label: 'Resposta ao titular', type: 'textarea', rows: 5, required: true },
      { name: 'fundamento', label: 'Fundamento legal (obrigatório se negado)' },
      { name: 'identidade', label: 'Identidade conferida?', options: [['', p.identidade_conferida ? 'Sim (já conferida)' : 'Não'], ['sim', 'Sim, conferi agora']] },
      { name: 'identidade_obs', label: 'Documento conferido (opcional)' }]);
    if (!f) return;
    await api('POST', `/privacy/requests/${p.id}/answer`, { situacao: f.situacao, resposta: f.resposta, fundamento: f.fundamento || undefined,
      identidade_conferida: f.identidade === 'sim' ? true : undefined, identidade_obs: f.identidade_obs || undefined });
    toast('Pedido respondido'); loadPrivacy();
  }));
});
$('#lgRefresh').onclick = () => loadPrivacy();
$('#lgSit').onchange = () => loadPrivacy();
$('#lgNovo').onclick = run(async () => {
  const f = await ask('Novo pedido do titular', '<p class="muted small">Prazo de resposta: 15 dias. Confira um documento com foto; para terceiros, a procuração ou a guarda.</p>', [
    { name: 'prontuario', label: 'Prontuário do paciente (titular dos dados)', required: true },
    { name: 'tipo', label: 'Pedido', options: Object.entries(LG_TIPO) }, { name: 'canal', label: 'Recebido por', options: Object.entries(LG_CANAL) },
    { name: 'nome', label: 'Nome de quem pediu', required: true }, { name: 'vinculo', label: 'Quem pediu é', options: Object.entries(LG_VINC) },
    { name: 'identidade', label: 'Identidade conferida?', options: [['nao', 'Não'], ['sim', 'Sim']] }, { name: 'identidade_obs', label: 'Documento conferido (opcional)' },
    { name: 'detalhes', label: 'O que foi pedido', type: 'textarea', rows: 4 }]);
  if (!f) return;
  const r = await api('POST', '/privacy/requests', { prontuario: f.prontuario, tipo: f.tipo, canal: f.canal, solicitante: { nome: f.nome, vinculo: f.vinculo },
    identidade_conferida: f.identidade === 'sim', identidade_obs: f.identidade_obs || undefined, detalhes: f.detalhes || undefined });
  toast(`Pedido ${r.protocolo} registrado · prazo ${diaBR(r.prazo)}`); loadPrivacy();
});
$('#lgCons').onclick = run(async () => {
  const q = await ask('Consentimentos do paciente', '', [{ name: 'prontuario', label: 'Prontuário', required: true }]);
  if (!q) return;
  const c = await api('GET', `/privacy/patients/${encodeURIComponent(q.prontuario)}/consents`);
  const f = await ask(`Consentimentos de ${c.paciente.nome}`, `${table([['Finalidade', ([k]) => esc(LG_FIN[k])],
      ['Situação', ([, v]) => (v ? `${badge(v.concedido ? 'concedido' : 'recusado')}<div class="sub">${new Date(v.em).toLocaleDateString('pt-BR')}</div>` : '<span class="muted">não registrado</span>')]], Object.entries(c.atual))}
    <p class="muted small">Registrar muda a situação da finalidade (vale o último registro). Recusar "WhatsApp não essencial" tira o paciente dos lembretes de cobrança.</p>`, [
    { name: 'finalidade', label: 'Finalidade', options: Object.entries(LG_FIN) }, { name: 'concedido', label: 'Situação', options: [['sim', 'Concede'], ['nao', 'Recusa ou revoga']] },
    { name: 'canal', label: 'Como foi informado', options: [...Object.entries(LG_CANAL), ['termo_assinado', 'Termo assinado']] }, { name: 'observacao', label: 'Observação (opcional)' }]);
  if (!f) return;
  await api('POST', `/privacy/patients/${encodeURIComponent(q.prontuario)}/consents`, { finalidade: f.finalidade, concedido: f.concedido === 'sim', canal: f.canal, observacao: f.observacao || undefined });
  toast('Consentimento registrado');
});
$('#lgRel').onclick = run(async () => {
  const q = await ask('Relatório do titular', '<p class="muted small">Todos os dados do paciente que o hospital guarda, com quem são compartilhados e quem acessou ou alterou (acesso e portabilidade). Gerar fica registrado na auditoria.</p>',
    [{ name: 'prontuario', label: 'Prontuário', required: true }]);
  if (!q) return;
  await baixarArquivo(`/privacy/patients/${encodeURIComponent(q.prontuario)}/report?download=1`, `dados-titular-${q.prontuario}.json`);
  toast('Relatório do titular baixado');
});

// ------------------------------------------------------------------ cobrança de particulares (ADR-085)
const CB_FAIXA = { ate_30: 'até 30 dias', '31_60': '31 a 60 dias', '61_90': '61 a 90 dias', acima_90: 'mais de 90 dias' };
const CB_CANAL = { telefone: 'Telefone', whatsapp: 'WhatsApp', email: 'E-mail', presencial: 'Presencial', carta: 'Carta' };
const CB_RES = { sem_resposta: 'Sem resposta', promessa: 'Promessa de pagamento', recusa: 'Recusa', contestacao: 'Contestação', pago_informado: 'Diz que já pagou', outros: 'Outros', lembrete: 'Lembrete automático' };
const loadCollections = run(async () => {
  const qs = new URLSearchParams({ faixa: $('#cbFaixa').value, situacao: $('#cbSit').value });
  if ($('#cbBusca').value.trim()) qs.set('busca', $('#cbBusca').value.trim());
  const c = await api('GET', `/collections?${qs}`), s = c.resumo;
  $('#cbResumo').innerHTML = `<div><b>${brl(s.total)}</b>em aberto (${s.pacientes} paciente(s))</div>${Object.entries(CB_FAIXA).map(([k, v]) => `<div class="${k === 'acima_90' && s.faixas[k] ? 'err' : ''}"><b>${brl(s.faixas[k])}</b>${v}</div>`).join('')}
    <div><b>${s.sem_contato}</b>sem contato</div><div><b>${s.promessas_em_dia}</b>promessa(s) em dia</div><div class="${s.promessas_quebradas ? 'err' : ''}"><b>${s.promessas_quebradas}</b>promessa(s) quebrada(s)</div><div><b>${s.contestacoes}</b>contestação(ões)</div>`;
  $('#cbList').innerHTML = c.devedores.length ? table([
    ['Paciente', (d) => `<b>${esc(d.paciente)}</b><div class="sub">prontuário ${esc(d.prontuario ?? '')}${d.tem_whatsapp ? '' : ' · sem WhatsApp'}</div>`],
    ['Em aberto', (d) => `<b>${brl(d.total)}</b><div class="sub">${d.atendimentos} atendimento(s)</div>`],
    ['Desde', (d) => `${diaBR(d.desde)}<div class="sub">${d.dias} dia(s) · ${CB_FAIXA[d.faixa]}</div>`],
    ['Último contato', (d) => (d.ultimo_contato ? `${CB_RES[d.ultimo_contato.resultado]}<div class="sub">${CB_CANAL[d.ultimo_contato.canal]} · ${new Date(d.ultimo_contato.em).toLocaleDateString('pt-BR')}</div>` : '<span class="muted">nenhum</span>')
      + (d.ultimo_lembrete ? `<div class="sub">lembrete em ${new Date(d.ultimo_lembrete).toLocaleDateString('pt-BR')}</div>` : '')],
    ['Promessa', (d) => (d.promessa ? `${badge(d.promessa.situacao === 'em_dia' ? 'em dia' : 'quebrada')}<div class="sub">${diaBR(d.promessa.data)}${d.promessa.valor ? ` · ${brl(d.promessa.valor)}` : ''}</div>` : (d.contestacao ? badge('contestação') : '—'))],
    ['', (d) => `<div class="actions"><button class="sm" data-cb-ver="${esc(d.prontuario)}">Abrir</button><button class="sm" data-cb-ct="${esc(d.prontuario)}">Registrar contato</button>${d.tem_whatsapp ? `<button class="sm" data-cb-lb="${esc(d.prontuario)}">Lembrete</button>` : ''}</div>`],
  ], c.devedores) : '<p class="muted">Ninguém em aberto nesse filtro.</p>';
  document.querySelectorAll('[data-cb-ver]').forEach((b) => b.onclick = () => cbAbrir(b.dataset.cbVer));
  document.querySelectorAll('[data-cb-ct]').forEach((b) => b.onclick = () => cbContato(b.dataset.cbCt));
  document.querySelectorAll('[data-cb-lb]').forEach((b) => b.onclick = run(async () => {
    const r = await api('POST', `/collections/patients/${encodeURIComponent(b.dataset.cbLb)}/reminder`); toast('Lembrete enviado ao LigaZap'); loadCollections(); return r;
  }));
});
const cbContato = run(async (prontuario) => {
  const f = await ask('Registrar contato de cobrança', '<p class="muted small">Promessa de pagamento exige a data; o valor é opcional (padrão: o saldo todo).</p>', [
    { name: 'canal', label: 'Canal', options: Object.entries(CB_CANAL) },
    { name: 'resultado', label: 'Resultado', options: Object.entries(CB_RES).filter(([k]) => k !== 'lembrete') },
    { name: 'promessa_data', label: 'Data prometida (só na promessa)', type: 'date' },
    { name: 'promessa_valor', label: 'Valor prometido (opcional)', type: 'number', step: '0.01' },
    { name: 'observacao', label: 'Observação', type: 'textarea', rows: 3 }]);
  if (!f) return;
  await api('POST', `/collections/patients/${encodeURIComponent(prontuario)}/contacts`, { canal: f.canal, resultado: f.resultado,
    promessa_data: f.resultado === 'promessa' ? f.promessa_data || undefined : undefined,
    promessa_valor: f.resultado === 'promessa' && f.promessa_valor ? Number(String(f.promessa_valor).replace(',', '.')) : undefined, observacao: f.observacao || undefined });
  toast('Contato registrado'); if (!$('#tab-cobranca').hidden) loadCollections();
});
const cbAbrir = run(async (prontuario) => {
  const d = await api('GET', `/collections/patients/${encodeURIComponent(prontuario)}`);
  const fat = ['faturamento', 'admin'].includes(state.me?.papel);
  const html = `<p>${d.situacao ? `Em aberto: <b>${brl(d.situacao.total)}</b> desde ${diaBR(d.situacao.desde)} (${d.situacao.dias} dia(s))` : 'Sem dívida em aberto.'}</p>
    ${d.contas.length ? table([['Atendimento', (c) => `${esc(c.atendimento)}<div class="sub">${diaBR(c.data)} · ${esc(c.procedimento)}</div>`],
      ['Valor', (c) => `${brl(c.valor)}${c.desconto ? `<div class="sub">desconto ${brl(c.desconto)}: ${esc(c.motivo_desconto)}</div>` : ''}`],
      ['', (c) => (fat ? `<button class="sm" data-cb-desc="${c.id}">Desconto</button>` : '')]], d.contas) : ''}
    <h3 class="mn-h">Contatos</h3>${d.contatos.length ? table([['Quando', (c) => `${new Date(c.em).toLocaleString('pt-BR')}<div class="sub">${esc(c.por)}</div>`],
      ['Contato', (c) => `${CB_RES[c.resultado]}<div class="sub">${CB_CANAL[c.canal]}${c.promessa_data ? ` · para ${diaBR(c.promessa_data)}${c.promessa_valor ? ` (${brl(c.promessa_valor)})` : ''}` : ''}</div>`],
      ['Saldo', (c) => brl(c.saldo)], ['Observação', (c) => esc(c.observacao ?? '')]], d.contatos) : '<p class="muted">Nenhum contato.</p>'}`;
  const p = ask(`Cobrança: ${d.paciente.nome}`, html, []);
  $('#modalBody').querySelectorAll('[data-cb-desc]').forEach((b) => b.onclick = run(async () => {
    $('#modal').close(); await p;
    const f = await ask('Desconto negociado', `<p class="muted small">Até 30% do valor do atendimento pelo faturamento; acima disso, só o administrador.</p>`, [
      { name: 'valor', label: 'Desconto (R$)', type: 'number', step: '0.01', required: true }, { name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    const r = await api('POST', `/financial/${b.dataset.cbDesc}/discount`, { valor: Number(String(f.valor).replace(',', '.')), motivo: f.motivo });
    toast(`Desconto aplicado: agora ${brl(r.valor)} (${String(r.percentual).replace('.', ',')}% de desconto)`); loadCollections();
  }));
  await p;
});
$('#cbRefresh').onclick = () => loadCollections();
$('#cbFaixa').onchange = () => loadCollections();
$('#cbSit').onchange = () => loadCollections();
$('#cbBusca').onkeydown = (e) => { if (e.key === 'Enter') loadCollections(); };
$('#cbRegua').onclick = run(async () => {
  const f = await ask('Régua de cobrança', '<p class="muted small">Lembrete pelo WhatsApp para quem deve há N dias ou mais, sem lembrete no intervalo, sem promessa em dia e sem contestação.</p>', [
    { name: 'dias_minimos', label: 'Dívida com pelo menos (dias)', type: 'number', value: '7', required: true },
    { name: 'intervalo_dias', label: 'Sem lembrete há (dias)', type: 'number', value: '7', required: true }]);
  if (!f) return;
  const b = { dias_minimos: Number(f.dias_minimos), intervalo_dias: Number(f.intervalo_dias) };
  const s = await api('POST', '/collections/reminders', { ...b, simular: true });
  if (!s.alvo) return toast('Ninguém na régua agora');
  const ok = await ask('Confirmar envio', `<p>Enviar lembrete a <b>${s.alvo}</b> paciente(s), somando ${brl(s.valor)} em aberto?</p>${table([['Paciente', (x) => esc(x.paciente)], ['Em aberto', (x) => brl(x.total)], ['Dias', (x) => x.dias]], s.pacientes.slice(0, 20))}`, []);
  if (!ok) return;
  const r = await api('POST', '/collections/reminders', b); toast(`${r.enviados} lembrete(s) enviado(s) ao LigaZap`); loadCollections();
});

// ------------------------------------------------------------------ NFS-e (ADR-087)
const NF_SIT = { pendente: 'DPS pendente', emitida: 'Emitida', cancelada: 'Cancelada' };
const loadNfse = run(async () => {
  if (!$('#nfMes').value) $('#nfMes').value = today().slice(0, 7);
  const [r, c] = await Promise.all([api('GET', `/nfse?mes=${$('#nfMes').value}${$('#nfSit').value ? `&status=${$('#nfSit').value}` : ''}`), api('GET', '/nfse/config')]);
  const s = r.resumo, admin = state.me?.papel === 'admin';
  $('#nfAviso').innerHTML = c.pendencias.length ? `<p class="err small">Configuração incompleta: ${c.pendencias.map(esc).join(', ')}.${admin ? ' Use "Configuração".' : ' Peça ao administrador.'}</p>` : '';
  $('#nfResumo').innerHTML = `<div><b>${s.pendentes}</b>DPS pendente(s) de emissão</div><div><b>${s.emitidas}</b>emitida(s) no mês · ${brl(s.valor)}</div>
    <div><b>${brl(s.iss_a_recolher)}</b>ISS a recolher${s.iss_retido ? ` · ${brl(s.iss_retido)} retido pelo tomador` : ''}</div>
    <div><b>${brl(s.retencoes_federais)}</b>IRRF e CSRF retidos</div><div class="${s.sem_nota_no_mes.particular + s.sem_nota_no_mes.convenio ? 'warn' : ''}"><b>${s.sem_nota_no_mes.particular + s.sem_nota_no_mes.convenio}</b>conta(s) do mês sem nota (${s.sem_nota_no_mes.particular} particular, ${s.sem_nota_no_mes.convenio} convênio)</div>
    <div><b>${s.canceladas}</b>cancelada(s) no mês</div>`;
  $('#nfList').innerHTML = r.notas.length ? table([
    ['DPS', (n) => `<b>${esc(n.dps)}</b><div class="sub">competência ${diaBR(n.competencia)}</div>`],
    ['Tomador', (n) => `${esc(n.tomador.nome)}<div class="sub">${n.tomador.tipo === 'pj' ? 'convênio' : 'particular'} · ${n.contas} conta(s)</div>`],
    ['Valor', (n) => `${brl(n.valor)}<div class="sub">ISS ${brl(n.iss)}${n.iss_retido ? ' retido' : ''}${n.irrf + n.csrf ? ` · IRRF+CSRF ${brl(n.irrf + n.csrf)}` : ''} · líquido ${brl(n.liquido)}</div>`],
    ['NFS-e', (n) => (n.nfse ? `nº <b>${esc(n.nfse.numero)}</b><div class="sub">${diaBR(n.nfse.emitida_em)}</div>` : '—')],
    ['Situação', (n) => `${badge(n.situacao)}${n.cancelamento ? `<div class="sub">${esc(n.cancelamento.motivo)}</div>` : ''}`],
    ['', (n) => `<div class="actions">${n.situacao === 'pendente' ? `<button class="sm primary" data-nf-em="${n.id}">Emitir</button>` : `<button class="sm" data-nf-ver="${n.id}">Ver</button>`}
      ${n.situacao === 'pendente' || (n.situacao === 'emitida' && admin) ? `<button class="sm" data-nf-cn="${n.id}">Cancelar</button>` : ''}</div>`],
  ], r.notas) : '<p class="muted">Nenhuma nota nesse filtro.</p>';
  document.querySelectorAll('[data-nf-ver]').forEach((b) => b.onclick = () => nfEmitir(b.dataset.nfVer));
  document.querySelectorAll('[data-nf-em]').forEach((b) => b.onclick = () => nfEmitir(b.dataset.nfEm));
  document.querySelectorAll('[data-nf-cn]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Cancelar nota', '<p class="muted small">As contas voltam a ficar sem nota. Se a NFS-e já foi emitida, cancele também no Emissor Nacional.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    const n = await api('POST', `/nfse/${b.dataset.nfCn}/cancel`, f);
    toast(n.avisos?.[0] ?? `DPS ${n.dps} cancelada`); loadNfse();
  }));
});
const nfCampo = (rotulo, valor) => `<tr><th style="text-align:left;padding-right:1em">${rotulo}</th><td><code>${esc(valor ?? '—')}</code></td></tr>`;
const nfEmitir = run(async (id) => {
  const n = await api('GET', `/nfse/${id}`), e = n.emissor, v = e.valores;
  const dados = `<table class="small">${nfCampo('Competência', diaBR(e.dps.competencia))}${nfCampo('DPS (série/número)', `${e.dps.serie}/${e.dps.numero}`)}
    ${nfCampo(`Tomador (${e.tomador.tipo})`, e.tomador.documento ?? 'não identificado')}${nfCampo('Nome do tomador', e.tomador.nome)}
    ${nfCampo('Município da prestação (IBGE)', e.servico.municipio_prestacao_ibge)}${nfCampo('Código de tributação nacional', e.servico.codigo_tributacao_nacional)}
    ${e.servico.nbs ? nfCampo('NBS', e.servico.nbs) : ''}${nfCampo('Descrição do serviço', e.servico.discriminacao)}
    ${nfCampo('Valor do serviço', v.servico.toFixed(2).replace('.', ','))}${nfCampo('Alíquota do ISS', `${v.aliquota_iss.toFixed(2).replace('.', ',')}%`)}
    ${nfCampo('ISS', `${v.iss.toFixed(2).replace('.', ',')}${v.iss_retido ? ' (retido pelo tomador)' : ''}`)}
    ${v.irrf ? nfCampo('IRRF retido', v.irrf.toFixed(2).replace('.', ',')) : ''}${v.csrf ? nfCampo('CSRF retida (PIS/COFINS/CSLL)', v.csrf.toFixed(2).replace('.', ',')) : ''}
    ${nfCampo('Valor líquido', v.liquido.toFixed(2).replace('.', ','))}</table>
    <p class="small">Contas: ${n.itens.map((i) => `${esc(i.protocolo)} (${diaBR(i.data)}, ${brl(i.valor)})`).join('; ')}</p>`;
  if (n.situacao !== 'pendente') {
    return ask(`NFS-e ${n.nfse ? `nº ${n.nfse.numero}` : `DPS ${n.dps}`} · ${NF_SIT[n.situacao]}`, `${n.nfse ? `<p class="small">Chave de acesso: <code>${esc(n.nfse.chave)}</code> · emitida em ${diaBR(n.nfse.emitida_em)}</p>` : ''}${dados}`, []);
  }
  const f = await ask(`Emitir a DPS ${n.dps} no Emissor Nacional`, `<p class="muted small">Prestador: CNPJ ${esc(e.prestador.cnpj)} · IM ${esc(e.prestador.inscricao_municipal ?? '—')} · ${esc(e.prestador.regime)}. Copie os campos abaixo no Emissor Nacional e, depois de emitir, registre o número e a chave de acesso da NFS-e.</p>${dados}`, [
    { name: 'numero', label: 'Número da NFS-e', required: true }, { name: 'chave', label: 'Chave de acesso (50 dígitos)', required: true },
    { name: 'emitida_em', label: 'Data de emissão', type: 'date', value: today(), required: true }]);
  if (!f) return;
  const r = await api('POST', `/nfse/${id}/issued`, f);
  toast(r.avisos?.length ? r.avisos.join(' · ') : `NFS-e ${r.nfse.numero} registrada`, !!r.avisos?.length); loadNfse();
});
$('#nfRefresh').onclick = () => loadNfse();
$('#nfMes').onchange = () => loadNfse();
$('#nfSit').onchange = () => loadNfse();
$('#nfLivro').onclick = run(async () => {
  const r = await baixarArquivo(`/nfse/book?mes=${$('#nfMes').value || today().slice(0, 7)}`, 'nfse.csv');
  toast(`Livro baixado: ${r.headers.get('x-total-notas')} nota(s)`);
});
$('#nfGerar').onclick = run(async () => {
  const mes = $('#nfMes').value || today().slice(0, 7);
  const fim = new Date(Date.UTC(Number(mes.slice(0, 4)), Number(mes.slice(5)), 0)).toISOString().slice(0, 10);   // último dia do mês
  const { convenios } = await api('GET', '/insurers');
  const f = await ask('Gerar DPS', '<p class="muted small">Particular: uma DPS por conta paga no período. Convênio: uma DPS por operadora, com as contas faturadas no período. Primeiro você vê a prévia.</p>', [
    { name: 'tipo', label: 'Contas', options: [['particular', 'Particulares pagas'], ['convenio', 'Convênios faturados']] },
    { name: 'convenio_id', label: 'Operadora (só convênio)', options: [['', 'Todas'], ...convenios.filter((c) => c.tipo === 'convenio').map((c) => [c.id, c.nome])] },
    { name: 'de', label: 'De', type: 'date', value: `${mes}-01`, required: true }, { name: 'ate', label: 'Até', type: 'date', value: fim > today() ? today() : fim, required: true }]);
  if (!f) return;
  const b = { tipo: f.tipo, de: f.de, ate: f.ate, convenio_id: f.tipo === 'convenio' && f.convenio_id ? f.convenio_id : undefined };
  const s = await api('POST', '/nfse', { ...b, simular: true });
  const ok = await ask('Prévia das DPS', `${s.configuracao_pendente.length ? `<p class="err small">Falta configurar: ${s.configuracao_pendente.map(esc).join(', ')}</p>` : ''}
    <p><b>${s.resumo.notas}</b> nota(s) · ${brl(s.resumo.valor)} · ISS ${brl(s.resumo.iss)}${s.resumo.retencoes ? ` · retenções ${brl(s.resumo.retencoes)}` : ''}</p>
    ${table([['Tomador', (n) => `${esc(n.tomador.nome)}<div class="sub">${esc(n.tomador.documento ?? 'sem documento')}</div>`], ['Valor', (n) => brl(n.valor)], ['Líquido', (n) => brl(n.liquido)],
             ['Avisos', (n) => n.avisos.map(esc).join('<br>') || '—']], s.notas.slice(0, 30))}
    ${s.pendencias.length ? `<p class="err small">${s.pendencias.map((p) => `${esc(p.convenio)}: ${esc(p.motivo)} (${p.contas} conta(s), ${brl(p.valor)})`).join('<br>')}</p>` : ''}`, []);
  if (!ok || !s.resumo.notas) return;
  const r = await api('POST', '/nfse', b);
  toast(`${r.notas.length} DPS gerada(s): ${r.notas.map((n) => n.dps).join(', ')}`); loadNfse();
});
$('#nfConfig').onclick = run(async () => {
  const c = await api('GET', '/nfse/config');
  const f = await ask('Configuração da NFS-e', `<p class="muted small">CNPJ ${esc(c.cnpj ?? 'não cadastrado')} · ${esc(c.razao_social ?? '')}. Código de tributação nacional 04.01.01 = medicina (LC 116, item 4.01); confira com o contador o código e a alíquota do município.</p>`, [
    { name: 'inscricao_municipal', label: 'Inscrição municipal', value: c.inscricao_municipal ?? '' },
    { name: 'municipio_ibge', label: 'Município (código IBGE, 7 dígitos)', value: c.municipio_ibge ?? '' },
    { name: 'regime', label: 'Regime tributário', options: [['simples_nacional', 'Simples Nacional'], ['mei', 'MEI'], ['lucro_presumido', 'Lucro presumido'], ['lucro_real', 'Lucro real']], value: c.regime },
    { name: 'aliquota_iss', label: 'Alíquota do ISS (%)', type: 'number', step: '0.01', value: c.aliquota_iss },
    { name: 'codigo_servico', label: 'Código de tributação nacional (6 dígitos)', value: c.codigo_servico },
    { name: 'nbs', label: 'NBS (9 dígitos, opcional)', value: c.nbs ?? '' }, { name: 'serie', label: 'Série da DPS', value: c.serie },
    { name: 'discriminacao', label: 'Descrição padrão do serviço', value: c.discriminacao },
    { name: 'iss_retido', label: 'Convênio retém o ISS?', options: [['nao', 'Não'], ['sim', 'Sim']], value: c.convenio.iss_retido ? 'sim' : 'nao' },
    { name: 'irrf', label: 'IRRF retido pelo convênio (%)', type: 'number', step: '0.01', value: c.convenio.irrf },
    { name: 'csrf', label: 'CSRF retida pelo convênio (%)', type: 'number', step: '0.01', value: c.convenio.csrf }]);
  if (!f) return;
  await api('PUT', '/nfse/config', { inscricao_municipal: f.inscricao_municipal || null, municipio_ibge: f.municipio_ibge || null, regime: f.regime,
    aliquota_iss: Number(f.aliquota_iss), codigo_servico: f.codigo_servico, nbs: f.nbs || null, serie: f.serie, discriminacao: f.discriminacao,
    convenio: { iss_retido: f.iss_retido === 'sim', irrf: Number(f.irrf), csrf: Number(f.csrf) } });
  toast('Configuração da NFS-e salva'); loadNfse();
});

// ------------------------------------------------------------------ Assinatura eletrônica (ADR-091)
const asPode = () => ['recepcao', 'admin'].includes(state.me?.papel);
const asQuando = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: state.tz }) : '—');
const AS_VINC = { titular: 'titular', responsavel_legal: 'responsável legal' };
async function asMostrarLink(d, titulo) {
  await ask(titulo, `<p class="small">${esc(d.codigo)} · ${esc(d.titulo)} · ${esc(d.paciente.nome)} · vale até ${asQuando(d.vence_em)}</p>
    <p class="small">${d.link_enviado ? '✅ Link enviado ao paciente pelo WhatsApp.' : 'O link <b>não</b> foi enviado pelo WhatsApp: copie e envie, ou abra num tablet na recepção para o paciente assinar.'}</p>
    <p><input id="asLinkPac" readonly value="${esc(d.link)}" style="width:100%"></p><p><button type="button" id="asCopiar" class="sm">Copiar link</button></p>
    ${(d.avisos ?? []).map((a) => `<p class="small warn">⚠ ${esc(a)}</p>`).join('')}`);
}
const loadSignatures = run(async () => {
  $('#asNovo').hidden = !asPode();
  const pr = $('#asBusca').value.trim();
  const r = await api('GET', `/signatures?situacao=${$('#asSit').value}${pr ? `&prontuario=${encodeURIComponent(pr)}` : ''}`);
  $('#asResumo').innerHTML = `<div><b>${r.documentos.length}</b>documento(s)</div><div class="${r.resumo.vencidos_ou_bloqueados ? 'warn' : ''}"><b>${r.resumo.vencidos_ou_bloqueados}</b>vencido(s) ou bloqueado(s)</div>`;
  $('#asList').innerHTML = r.documentos.length ? table([
    ['Documento', (d) => `<b>${esc(d.titulo)}</b><div class="sub">${esc(d.codigo)} · v${d.modelo.versao}</div>`],
    ['Paciente', (d) => `${esc(d.paciente.nome)}<div class="sub">${esc(d.paciente.prontuario)}${d.agendamento ? ` · ${esc(d.agendamento)}` : ''}</div>`],
    ['Solicitado', (d) => `${asQuando(d.criado_em)}<div class="sub">${esc(d.criado_por)}</div>`],
    ['Situação', (d) => `${badge(d.situacao)}${d.assinatura ? `<div class="sub">${esc(d.assinatura.nome)} (${AS_VINC[d.assinatura.vinculo]}) · ${asQuando(d.assinatura.em)} · ${d.assinatura.canal}</div>` : ''}
      ${d.recusa ? `<div class="sub">${esc(d.recusa.motivo)}</div>` : ''}${d.cancelamento ? `<div class="sub">${esc(d.cancelamento.motivo)}</div>` : ''}
      ${d.situacao === 'pendente' ? `<div class="sub">${d.lido_em ? 'aberto pelo paciente' : 'ainda não aberto'} · vence ${asQuando(d.vence_em)}</div>` : ''}`],
    ['', (d) => `<div class="actions"><button class="sm" data-as-ver="${d.id}">Ver</button><button class="sm" data-as-cp="${d.id}">Comprovante</button>
      ${asPode() && ['pendente', 'vencido', 'bloqueado'].includes(d.situacao) ? `<button class="sm" data-as-lk="${d.id}">Novo link</button><button class="sm" data-as-cn="${d.id}">Cancelar</button>` : ''}</div>`],
  ], r.documentos) : '<p class="muted">Nenhum documento.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#asList [${attr}]`).forEach((b) => b.onclick = run(async () => { await fn(b.getAttribute(attr)); }));
  acao('data-as-ver', async (id) => {
    const d = await api('GET', `/signatures/${id}`);
    await ask(`${d.codigo} · ${d.titulo}`, `<p class="small">${esc(d.paciente.nome)} · ${badge(d.situacao)}</p>
      <div class="small" style="white-space:pre-line;border:1px solid #dde;padding:10px;border-radius:8px;max-height:320px;overflow:auto">${esc(d.texto)}</div>
      <p class="small muted">SHA-256 do texto: <code>${esc(d.hash_texto)}</code></p>
      ${d.assinatura ? `<p class="small">Assinado por <b>${esc(d.assinatura.nome)}</b> (${AS_VINC[d.assinatura.vinculo]}) em ${asQuando(d.assinatura.em)}, pelo ${d.assinatura.canal === 'portal' ? 'portal' : 'link'} · IP ${esc(d.assinatura.ip ?? '—')}</p>
        <p class="small muted">Navegador: ${esc(d.assinatura.navegador ?? '—')}<br>SHA-256 da assinatura: <code>${esc(d.assinatura.hash)}</code></p>` : ''}`);
  });
  acao('data-as-cp', async (id) => { await baixarArquivo(`/signatures/${id}/receipt`, 'comprovante.html'); });
  acao('data-as-lk', async (id) => {
    if (!(await ask('Gerar novo link', '<p class="small">O link anterior deixa de funcionar; o prazo volta a 7 dias e as tentativas erradas são zeradas.</p>'))) return;
    const d = await api('POST', `/signatures/${id}/link`); $('#modal').close(); await asMostrarLink(d, 'Novo link de assinatura'); loadSignatures();
  });
  acao('data-as-cn', async (id) => {
    const d = r.documentos.find((x) => x.id === id);
    const f = await ask('Cancelar documento', `<p class="small">${esc(d.codigo)} · ${esc(d.titulo)} · ${esc(d.paciente.nome)}</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/signatures/${id}/cancel`, f); toast('Documento cancelado'); loadSignatures(); }
  });
});
$('#asRefresh').onclick = () => loadSignatures();
$('#asSit').onchange = () => loadSignatures();
$('#asBusca').onkeydown = (e) => { if (e.key === 'Enter') loadSignatures(); };
document.addEventListener('click', (ev) => {
  if (ev.target?.id !== 'asCopiar') return;
  navigator.clipboard?.writeText($('#asLinkPac').value).then(() => toast('Link copiado'));
});
$('#asNovo').onclick = run(async () => {
  const m = await api('GET', '/signature/templates');
  if (!m.modelos.length) return toast(state.me?.papel === 'admin' ? 'Cadastre um modelo primeiro (botão Modelos)' : 'Nenhum modelo cadastrado: peça ao admin', true);
  const f = await ask('Novo documento para assinar', '<p class="muted small">O texto é preenchido com os dados do paciente (e do agendamento, quando o modelo pede) e fica congelado.</p>', [
    { name: 'prontuario', label: 'Prontuário', value: $('#asBusca').value.trim(), required: true },
    { name: 'modelo_id', label: 'Modelo', options: m.modelos.map((x) => [x.id, `${x.titulo}${x.pede_agendamento ? ' (pede agendamento)' : ''}`]) },
    { name: 'protocolo', label: 'Protocolo do agendamento (se o modelo pede)' },
    { name: 'enviar_link', label: 'Enviar pelo WhatsApp', options: [['sim', 'Sim'], ['nao', 'Não: vou copiar ou abrir no tablet']] }]);
  if (!f) return;
  const d = await api('POST', '/signatures', { prontuario: f.prontuario, modelo_id: f.modelo_id, ...(f.protocolo ? { protocolo: f.protocolo.toUpperCase() } : {}), enviar_link: f.enviar_link === 'sim' });
  $('#modal').close(); await asMostrarLink(d, 'Documento criado'); $('#asBusca').value = d.paciente.prontuario; loadSignatures();
});
$('#asModelos').onclick = run(async () => {
  const m = await api('GET', '/signature/templates?todos=sim');
  await ask('Modelos de documento', `${m.modelos.length ? table([['Modelo', (x) => `${esc(x.titulo)}<div class="sub">${esc(m.categorias[x.categoria])} · v${x.versao}${x.ativo ? '' : ' · inativo'}</div>`],
    ['', (x) => `<div class="actions"><button type="button" class="sm" data-as-me="${x.id}">Editar</button><button type="button" class="sm" data-as-ma="${x.id}">${x.ativo ? 'Desativar' : 'Ativar'}</button></div>`]], m.modelos)
    : '<p class="muted">Nenhum modelo.</p>'}<p><button type="button" class="sm primary" id="asModNovo">Novo modelo</button></p>`);
});
document.addEventListener('click', (ev) => {
  const t = ev.target;
  if (!(t instanceof HTMLElement) || !$('#modal').open) return;
  if (t.id === 'asModNovo' || t.dataset.asMe || t.dataset.asMa) run(async () => {
    const m = await api('GET', '/signature/templates?todos=sim');
    if (t.dataset.asMa) {
      const x = m.modelos.find((y) => y.id === t.dataset.asMa);
      await api('PATCH', `/signature/templates/${x.id}`, { ativo: !x.ativo }); $('#modal').close(); toast(x.ativo ? 'Modelo desativado' : 'Modelo ativado'); return;
    }
    const campos = Object.entries(m.campos).map(([k, v]) => `<code>{{${esc(k)}}}</code> ${esc(v)}`).join(' · ');
    let x = t.dataset.asMe ? m.modelos.find((y) => y.id === t.dataset.asMe) : null, texto = x?.texto ?? '';
    // o modal da lista está aberto: espera o evento close dele antes de abrir o próximo
    await new Promise((ok) => { $('#modal').addEventListener('close', () => setTimeout(ok, 0), { once: true }); $('#modal').close(); });
    if (!x) {
      const b = await ask('Novo modelo', '', [{ name: 'base', label: 'Começar de', options: [['', 'Texto em branco'], ...Object.entries(m.padroes).map(([k, v]) => [k, v.titulo])] }]);
      if (!b) return;
      texto = b.base ? m.padroes[b.base].texto : '';
      x = b.base ? { titulo: m.padroes[b.base].titulo, categoria: b.base } : null;
    }
    const f = await ask(x?.id ? `Editar modelo (versão ${x.versao})` : 'Novo modelo', `<p class="muted small">Campos: ${campos}.${x?.id ? ' Mudar o texto cria a versão seguinte; os documentos já gerados não mudam.' : ''}</p>`, [
      { name: 'titulo', label: 'Título', value: x?.titulo ?? '', required: true },
      { name: 'categoria', label: 'Categoria', options: Object.entries(m.categorias), value: x?.categoria },
      { name: 'texto', label: 'Texto', type: 'textarea', rows: 12, value: texto, required: true }]);
    if (!f) return;
    if (x?.id) await api('PATCH', `/signature/templates/${x.id}`, f); else await api('POST', '/signature/templates', f);
    toast('Modelo salvo');
  })();
});

// ------------------------------------------------------------------ Portal do paciente (ADR-090)
const ptPode = () => ['recepcao', 'admin'].includes(state.me?.papel);
const ptQuando = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: state.tz }) : '—');
const loadPortal = run(async () => {
  $('#ptGerar').hidden = !ptPode();
  const pr = $('#ptBusca').value.trim();
  const r = await api('GET', `/portal/links${pr ? `?prontuario=${encodeURIComponent(pr)}` : ''}`);
  $('#ptList').innerHTML = r.links.length ? table([
    ['Paciente', (l) => `${esc(l.paciente.nome)}<div class="sub">${esc(l.paciente.prontuario)}</div>`],
    ['Gerado', (l) => `${ptQuando(l.criado_em)}<div class="sub">${esc(l.criado_por)}${l.enviado_em ? ' · enviado pelo WhatsApp' : ''}</div>`],
    ['Vence', (l) => ptQuando(l.vence_em)],
    ['Acessos', (l) => `${l.acessos}<div class="sub">${l.ultimo_acesso_em ? `último ${ptQuando(l.ultimo_acesso_em)}` : 'nunca acessou'}${l.tentativas_erradas ? ` · ${l.tentativas_erradas} erro(s) de data` : ''}</div>`],
    ['Situação', (l) => `${badge(l.situacao)}${l.revogado ? `<div class="sub">${esc(l.revogado.por)}</div>` : ''}`],
    ['', (l) => (ptPode() && l.situacao === 'ativo' ? `<button class="sm" data-pt-rv="${l.id}">Revogar</button>` : '')],
  ], r.links) : `<p class="muted">${pr ? 'Nenhum link para esse prontuário.' : 'Nenhum link gerado ainda.'}</p>`;
  document.querySelectorAll('#ptList [data-pt-rv]').forEach((b) => b.onclick = run(async () => {
    const l = r.links.find((x) => x.id === b.dataset.ptRv);
    const f = await ask('Revogar link do portal', `<p class="small">${esc(l.paciente.nome)} · ${esc(l.paciente.prontuario)}. O link e a sessão aberta deixam de funcionar na hora.</p>`,
      [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/portal/links/${l.id}/revoke`, f); toast('Link revogado'); loadPortal();
  }));
});
$('#ptRefresh').onclick = () => loadPortal();
$('#ptBusca').onkeydown = (e) => { if (e.key === 'Enter') loadPortal(); };
$('#ptGerar').onclick = run(async () => {
  const f = await ask('Gerar link do portal', '<p class="muted small">O link anterior do paciente, se houver, deixa de valer. O portal pede a data de nascimento do cadastro.</p>', [
    { name: 'prontuario', label: 'Prontuário', value: $('#ptBusca').value.trim(), required: true },
    { name: 'enviar_link', label: 'Enviar pelo WhatsApp', options: [['sim', 'Sim'], ['nao', 'Não: vou copiar e enviar']] }]);
  if (!f) return;
  const l = await api('POST', '/portal/links', { prontuario: f.prontuario, enviar_link: f.enviar_link === 'sim' });
  $('#modal').close();
  await ask('Link do portal', `<p class="small">${esc(l.paciente.nome)} · ${esc(l.paciente.prontuario)} · vale até ${ptQuando(l.vence_em)}</p>
    <p class="small">${l.link_enviado ? '✅ Link enviado ao paciente pelo WhatsApp.' : 'O link <b>não</b> foi enviado pelo WhatsApp: copie e envie por outro canal.'}</p>
    <p><input id="ptLinkPac" readonly value="${esc(l.link)}" style="width:100%"></p><p><button type="button" id="ptCopiar" class="sm">Copiar link</button></p>
    ${(l.avisos ?? []).map((a) => `<p class="small warn">⚠ ${esc(a)}</p>`).join('')}<p class="muted small">O link é pessoal: entregue só ao paciente ou ao responsável.</p>`);
  $('#ptBusca').value = l.paciente.prontuario; loadPortal();
});
document.addEventListener('click', (ev) => {
  if (ev.target?.id !== 'ptCopiar') return;
  navigator.clipboard?.writeText($('#ptLinkPac').value).then(() => toast('Link copiado'));
});

// ------------------------------------------------------------------ Teleconsulta (ADR-089)

const tlPodeRecepcao = () => ['recepcao', 'admin'].includes(state.me?.papel);
/** Mostra o link do paciente (só existe na criação ou no reenvio: o banco guarda o hash). */
async function tlMostrarLink(t, titulo) {
  const avisos = (t.avisos ?? []).map((a) => `<p class="small warn">⚠ ${esc(a)}</p>`).join('');
  await ask(titulo, `<p class="small">${esc(t.paciente.nome)} · ${esc(t.consulta.protocolo)} · ${hhmm(t.consulta.inicio)}</p>
    <p class="small">${t.link_enviado ? '✅ Link enviado ao paciente pelo WhatsApp.' : 'O link <b>não</b> foi enviado pelo WhatsApp: copie e envie por outro canal.'}</p>
    <p><input id="tlLinkPac" readonly value="${esc(t.link_paciente)}" style="width:100%"></p>
    <p><button type="button" id="tlCopiar" class="sm">Copiar link do paciente</button></p>${avisos}
    <p class="muted small">O link é pessoal; um novo envio invalida o anterior.</p>`);
}
const loadTele = run(async () => {
  if (!$('#tlDia').value) $('#tlDia').value = today();
  $('#tlNova').hidden = !tlPodeRecepcao();
  const r = await api('GET', `/telehealth?dia=${$('#tlDia').value}`), s = r.resumo;
  $('#tlResumo').innerHTML = `<div><b>${s.total}</b>teleconsulta(s)</div><div class="${s.com_aceite < s.total ? 'warn' : ''}"><b>${s.com_aceite}</b>com termo aceito</div><div><b>${s.realizadas}</b>realizada(s)</div>`;
  const rec = tlPodeRecepcao();
  $('#tlList').innerHTML = r.teleconsultas.length ? table([
    ['Horário', (t) => `<b>${hhmm(t.consulta.inicio)}</b><div class="sub">sala ${hhmm(t.sala.abre)}–${hhmm(t.sala.fecha)}</div>`],
    ['Paciente', (t) => `${esc(t.paciente.nome)}<div class="sub">${esc(t.paciente.prontuario ?? '')} · ${esc(t.consulta.protocolo)}</div>`],
    ['Profissional', (t) => esc(t.profissional ?? '—')],
    ['Termo', (t) => (t.consentimento ? `✅ ${esc(t.consentimento.nome)}<div class="sub">v${t.consentimento.versao} · ${hhmm(t.consentimento.em)}</div>` : '<span class="muted">pendente</span>')],
    ['Situação', (t) => `${badge(t.situacao)}${t.paciente_entrou_em ? `<div class="sub">paciente entrou ${hhmm(t.paciente_entrou_em)}</div>` : ''}
      ${t.encerramento ? `<div class="sub">${t.encerramento.realizada ? 'realizada' : 'não realizada'}${t.encerramento.observacao ? ` · ${esc(t.encerramento.observacao)}` : ''}</div>` : ''}${t.cancelamento ? `<div class="sub">${esc(t.cancelamento)}</div>` : ''}`],
    ['', (t) => `<div class="actions">${['agendada', 'em_andamento'].includes(t.situacao) ? `<button class="sm primary" data-tl-in="${t.id}">Entrar</button>` : ''}
      ${t.situacao === 'em_andamento' ? `<button class="sm" data-tl-fim="${t.id}">Encerrar</button>` : ''}
      ${rec && ['agendada', 'em_andamento'].includes(t.situacao) ? `<button class="sm" data-tl-lk="${t.id}">Novo link</button>` : ''}
      ${rec && t.situacao === 'agendada' ? `<button class="sm" data-tl-cn="${t.id}">Cancelar</button>` : ''}</div>`],
  ], r.teleconsultas) : '<p class="muted">Nenhuma teleconsulta no dia.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#tlList [${attr}]`).forEach((b) => b.onclick = run(async () => { await fn(b.getAttribute(attr)); loadTele(); }));
  const achar = (id) => r.teleconsultas.find((t) => t.id === id);
  acao('data-tl-in', async (id) => {
    const t = await api('POST', `/telehealth/${id}/start`);
    await ask('Sala de vídeo', `<p class="small">${esc(t.paciente.nome)} · ${hhmm(t.consulta.inicio)}</p>
      ${(t.avisos ?? []).map((a) => `<p class="small warn">⚠ ${esc(a)}</p>`).join('')}
      <p><a class="tl-sala" href="${esc(t.sala.link_medico)}" target="_blank" rel="noopener noreferrer">Abrir a sala de vídeo (nova aba)</a></p>
      <p class="muted small">Ao terminar, volte aqui e clique em Encerrar.</p>`);
  });
  acao('data-tl-fim', async (id) => {
    const t = achar(id);
    const f = await ask('Encerrar teleconsulta', `<p class="small">${esc(t.paciente.nome)} · ${esc(t.consulta.protocolo)}${t.consentimento ? '' : ' · <b class="err">sem aceite do termo</b>'}</p>`, [
      { name: 'realizada', label: 'A consulta foi realizada?', options: t.consentimento ? [['sim', 'Sim: dar baixa na consulta'], ['nao', 'Não (queda, ausência, problema técnico)']] : [['nao', 'Não (sem aceite do termo)']] },
      { name: 'observacao', label: 'Observação (opcional)' }]);
    if (!f) return;
    const e = await api('POST', `/telehealth/${id}/end`, { realizada: f.realizada === 'sim', ...(f.observacao ? { observacao: f.observacao } : {}) });
    toast(e.avisos?.join(' · ') || 'Teleconsulta encerrada');
  });
  acao('data-tl-lk', async (id) => {
    if (!(await ask('Gerar novo link', '<p class="small">O link anterior deixa de funcionar e o novo é enviado ao paciente pelo WhatsApp.</p>'))) return;
    const t = await api('POST', `/telehealth/${id}/link`); $('#modal').close(); await tlMostrarLink(t, 'Novo link do paciente');
  });
  acao('data-tl-cn', async (id) => {
    const t = achar(id);
    const f = await ask('Cancelar teleconsulta', `<p class="small">${esc(t.paciente.nome)} · ${esc(t.consulta.protocolo)}. A consulta continua agendada como presencial.</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { const c = await api('POST', `/telehealth/${id}/cancel`, f); toast(c.avisos?.join(' · ') || 'Teleconsulta cancelada'); }
  });
});
document.addEventListener('click', (ev) => {
  if (ev.target?.id !== 'tlCopiar') return;
  navigator.clipboard?.writeText($('#tlLinkPac').value).then(() => toast('Link copiado'));
});
$('#tlRefresh').onclick = () => loadTele();
$('#tlDia').onchange = () => loadTele();
$('#tlNova').onclick = run(async () => {
  const f = await ask('Nova teleconsulta', '<p class="muted small">Informe o protocolo de uma consulta agendada. A consulta continua na agenda (mesmo horário e profissional); muda só a forma de atendimento.</p>', [
    { name: 'protocolo', label: 'Protocolo da consulta', required: true },
    { name: 'enviar_link', label: 'Enviar o link pelo WhatsApp', options: [['sim', 'Sim'], ['nao', 'Não: vou copiar e enviar']] }]);
  if (!f) return;
  const t = await api('POST', '/telehealth', { protocolo: f.protocolo.toUpperCase(), enviar_link: f.enviar_link === 'sim' });
  $('#modal').close(); await tlMostrarLink(t, 'Teleconsulta criada');
  $('#tlDia').value = new Date(t.consulta.inicio).toLocaleDateString('sv-SE', { timeZone: state.tz }); loadTele();
});
$('#tlConfig').onclick = run(async () => {
  const c = await api('GET', '/telehealth/config');
  const f = await ask('Servidor de vídeo e termo', `<p class="muted small">Padrão: Jitsi público (meet.jit.si), gratuito; nele o primeiro participante entra como moderador após login Google/GitHub. O hospital pode usar um Jitsi próprio. Termo na versão ${c.versao}: alterar o texto cria a versão ${c.versao + 1} (aceites anteriores ficam na versão que o paciente leu).</p>`, [
    { name: 'url_base', label: 'Endereço do servidor (https)', value: c.url_base, required: true },
    { name: 'termo', label: 'Termo de consentimento', type: 'textarea', rows: 10, value: c.termo, required: true }]);
  if (!f) return;
  const n = await api('PUT', '/telehealth/config', f); toast(`Configuração salva (termo v${n.versao})`);
});

// ------------------------------------------------------------------ Escala de plantão (ADR-088)
const ES_DOW = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const esDia = (d) => `${ES_DOW[new Date(d + 'T12:00:00').getDay()]} ${diaBR(d).slice(0, 5)}`;
const esHora = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: state.tz });
let esCache = null;
const loadDuty = run(async () => {
  if (!$('#esMes').value) $('#esMes').value = today().slice(0, 7);
  const setor = $('#esSetor').value;
  const [cad, r, ag] = await Promise.all([api('GET', '/duty/setup'), api('GET', `/duty?mes=${$('#esMes').value}${setor ? `&setor_id=${setor}` : ''}`), api('GET', '/duty/now')]);
  esCache = { cad, r };
  $('#esSetor').innerHTML = '<option value="">Todos os setores</option>' + cad.setores.filter((x) => x.ativo).map((x) => `<option value="${x.id}">${esc(x.nome)}</option>`).join('');
  $('#esSetor').value = setor;
  const admin = state.me?.papel === 'admin', s = r.resumo;
  $('#esAgora').innerHTML = ag.setores.length ? `<div class="ld-resumo">${ag.setores.map((x) => `<div><b>${esc(x.setor)}</b>${x.profissionais.map((p) => `${esc(p.nome)} <span class="muted">(${esc(p.categoria)}, ${esc(p.turno)} até ${hhmm(p.ate)})</span>`).join('<br>')}</div>`).join('')}</div>`
    : '<p class="muted">Ninguém de plantão agora.</p>';
  if (ag.proximos.length) $('#esAgora').innerHTML += `<p class="muted small">Próximas 12 h: ${ag.proximos.map((p) => `${esc(p.profissional.nome)} (${esc(p.setor.nome)}, ${hhmm(p.inicio)})`).join(' · ')}</p>`;
  $('#esResumo').innerHTML = `<div><b>${s.plantoes}</b>plantões · ${s.horas} h</div><div class="${s.a_confirmar ? 'warn' : ''}"><b>${s.a_confirmar}</b>a confirmar</div>
    <div><b>${s.faltas}</b>falta(s)</div><div class="${s.descobertos ? 'err' : ''}"><b>${s.descobertos}</b>vaga(s) descoberta(s) no mês</div>`;
  $('#esFuros').innerHTML = r.descobertos.length ? table([['Dia', (f) => esDia(f.dia)], ['Setor · turno', (f) => `${esc(f.setor)} · ${esc(f.turno)}`],
    ['Categoria', (f) => esc(f.categoria)], ['Escalados', (f) => `${f.escalados} de ${f.minimo}`], ['Faltam', (f) => `<b class="err">${f.faltam}</b>`]], r.descobertos.slice(0, 14))
    + (r.descobertos.length > 14 ? `<p class="muted small">… e mais ${r.descobertos.length - 14} dia(s)/turno(s) descobertos no mês.</p>` : '')
    : `<p class="muted">${cad.cobertura.length ? 'Cobertura mínima atendida no mês.' : 'Nenhuma cobertura mínima cadastrada.'}</p>`;
  $('#esList').innerHTML = r.plantoes.length ? table([
    ['Dia', (p) => `<b>${esDia(p.dia)}</b><div class="sub">${hhmm(p.inicio)}–${hhmm(p.fim)} · ${p.horas} h</div>`],
    ['Setor · turno', (p) => `${esc(p.setor.nome)}<div class="sub">${esc(p.turno.nome)}</div>`],
    ['Profissional', (p) => `${esc(p.profissional.nome)}<div class="sub">${esc(p.profissional.categoria)}${p.valor !== undefined ? ` · ${brl(p.valor)}` : ''}</div>`],
    ['Situação', (p) => `${badge(p.situacao)}${p.fechado ? '<div class="sub">fechado</div>' : ''}${p.motivo ? `<div class="sub">${esc(p.motivo)}</div>` : ''}`],
    ['', (p) => (admin && !p.fechado ? `<div class="actions">${p.situacao === 'escalado' ? `<button class="sm" data-es-tr="${p.id}">Trocar</button><button class="sm" data-es-pm="${p.id}">Permutar</button>` : ''}
      ${['a_confirmar', 'realizado', 'falta'].includes(p.situacao) ? `${p.situacao !== 'realizado' ? `<button class="sm" data-es-ok="${p.id}">Realizado</button>` : ''}${p.situacao !== 'falta' ? `<button class="sm" data-es-ft="${p.id}">Falta</button>` : ''}` : ''}
      <button class="sm" data-es-cn="${p.id}">Cancelar</button></div>` : '')],
  ], r.plantoes) : '<p class="muted">Nenhum plantão no mês.</p>';
  $('#esProf').innerHTML = r.profissionais.length ? table([['Profissional', (p) => `${esc(p.nome)}<div class="sub">${esc(p.categoria)}</div>`],
    ['Plantões', (p) => p.plantoes], ['Horas', (p) => p.horas], ['Noites', (p) => p.noites], ['Fins de semana', (p) => p.fins_de_semana], ['Faltas', (p) => p.faltas],
    ...(r.profissionais[0].valor_realizado !== undefined ? [['Realizado', (p) => brl(p.valor_realizado)]] : [])], r.profissionais) : '';
  const acao = (attr, fn) => document.querySelectorAll(`#esList [${attr}]`).forEach((b) => b.onclick = run(async () => { await fn(b.getAttribute(attr)); loadDuty(); }));
  const achar = (id) => r.plantoes.find((p) => p.id === id);
  acao('data-es-ok', async (id) => { await api('POST', '/duty/shifts/confirm', { plantoes: [id], situacao: 'realizado' }); toast('Plantão confirmado'); });
  acao('data-es-ft', async (id) => {
    const f = await ask('Registrar falta', `<p class="small">${esc(achar(id).profissional.nome)} · ${esDia(achar(id).dia)}</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', '/duty/shifts/confirm', { plantoes: [id], situacao: 'falta', motivo: f.motivo }); toast('Falta registrada'); }
  });
  acao('data-es-cn', async (id) => {
    const f = await ask('Cancelar plantão', `<p class="small">${esc(achar(id).profissional.nome)} · ${esDia(achar(id).dia)} · ${esc(achar(id).turno.nome)}</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/duty/shifts/${id}/cancel`, f); toast('Plantão cancelado'); }
  });
  acao('data-es-tr', async (id) => {
    const p = achar(id);
    const outros = state.catalog.profissionais.filter((x) => x.categoria === p.profissional.categoria && x.id !== p.profissional.id);
    const f = await ask(`Trocar plantão de ${p.profissional.nome}`, `<p class="small">${esDia(p.dia)} · ${esc(p.setor.nome)} · ${esc(p.turno.nome)}</p>`, [
      { name: 'para_profissional_id', label: 'Quem assume', options: outros.map((x) => [x.id, x.nome]) },
      { name: 'solicitado_por', label: 'Quem pediu', value: p.profissional.nome, required: true }, { name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    const t = await api('POST', `/duty/shifts/${id}/swap`, f); toast(t.avisos?.length ? t.avisos.join(' · ') : `Plantão passado para ${t.profissional.nome}`, !!t.avisos?.length);
  });
  acao('data-es-pm', async (id) => {
    const p = achar(id);
    const pares = r.plantoes.filter((x) => x.situacao === 'escalado' && x.id !== id && x.profissional.id !== p.profissional.id && x.profissional.categoria === p.profissional.categoria);
    if (!pares.length) return toast('Nenhum plantão de outro profissional da mesma categoria neste mês', true);
    const f = await ask(`Permutar plantão de ${p.profissional.nome}`, `<p class="small">${esDia(p.dia)} · ${esc(p.setor.nome)} · ${esc(p.turno.nome)}</p>`, [
      { name: 'com_plantao_id', label: 'Trocar com', options: pares.map((x) => [x.id, `${x.profissional.nome} · ${esDia(x.dia)} · ${x.setor.nome} · ${x.turno.nome}`]) },
      { name: 'solicitado_por', label: 'Quem pediu', value: p.profissional.nome, required: true }, { name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    const t = await api('POST', `/duty/shifts/${id}/exchange`, f); toast(t.avisos?.length ? t.avisos.join(' · ') : 'Permuta registrada', !!t.avisos?.length);
  });
});
$('#esRefresh').onclick = () => loadDuty();
$('#esMes').onchange = () => loadDuty();
$('#esSetor').onchange = () => loadDuty();
$('#esEscalar').onclick = run(async () => {
  const cad = esCache?.cad ?? await api('GET', '/duty/setup');
  const setores = cad.setores.filter((x) => x.ativo), turnos = cad.turnos.filter((x) => x.ativo);
  if (!setores.length || !turnos.length) return toast('Cadastre setores e turnos antes ("Setores, turnos e cobertura")', true);
  const mes = $('#esMes').value || today().slice(0, 7);
  const f = await ask('Escalar', '<p class="muted small">Dias do mês separados por vírgula ou intervalo (ex.: 1, 3, 5-9). Primeiro você vê a prévia.</p>', [
    { name: 'profissional_id', label: 'Profissional', options: state.catalog.profissionais.map((x) => [x.id, `${x.nome} (${x.categoria})`]) },
    { name: 'setor_id', label: 'Setor', options: setores.map((x) => [x.id, x.nome]), value: $('#esSetor').value || setores[0].id },
    { name: 'turno_id', label: 'Turno', options: turnos.map((x) => [x.id, `${x.nome} (${x.inicio}, ${x.horas} h, ${brl(x.valor)})`]) },
    { name: 'dias', label: `Dias de ${mes.slice(5)}/${mes.slice(0, 4)}`, required: true }, { name: 'valor', label: 'Valor do plantão (vazio = o do turno)', type: 'number', step: '0.01' },
    { name: 'observacao', label: 'Observação (opcional)' }]);
  if (!f) return;
  const ultimo = new Date(Date.UTC(Number(mes.slice(0, 4)), Number(mes.slice(5)), 0)).getUTCDate();
  const dias = [...new Set(f.dias.split(',').flatMap((t) => { const [a, b] = t.trim().split('-').map(Number); return b ? Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i) : [a]; }))]
    .filter((d) => d >= 1 && d <= ultimo).map((d) => `${mes}-${String(d).padStart(2, '0')}`);
  if (!dias.length) return toast('Informe os dias do mês', true);
  const b = { profissional_id: f.profissional_id, setor_id: f.setor_id, turno_id: f.turno_id, dias, valor: f.valor ? Number(f.valor) : undefined, observacao: f.observacao || undefined };
  const s = await api('POST', '/duty/shifts', { ...b, simular: true });
  const ok = await ask('Prévia da escala', `<p>${esc(s.profissional.nome)} · ${esc(s.setor)} · ${esc(s.turno)}${s.valor !== undefined ? ` · ${brl(s.valor)}` : ''}</p>
    <p>Escala em <b>${s.escalados.length}</b> dia(s): ${s.escalados.map(esDia).join(', ') || '—'}</p>
    ${s.recusados.length ? `<p class="err small">${s.recusados.map((x) => `${esDia(x.dia)}: ${esc(x.motivo)}`).join('<br>')}</p>` : ''}
    ${s.avisos.length ? `<p class="small">${s.avisos.map(esc).join('<br>')}</p>` : ''}`, []);
  if (!ok || !s.escalados.length) return;
  const r = await api('POST', '/duty/shifts', b); toast(`${r.escalados.length} plantão(ões) escalado(s)`); loadDuty();
});
$('#esConfirmar').onclick = run(async () => {
  const pend = (esCache?.r?.plantoes ?? []).filter((p) => p.situacao === 'a_confirmar');
  if (!pend.length) return toast('Nenhum plantão a confirmar neste filtro');
  const ok = await ask('Confirmar como realizados', `<p>Marcar <b>${pend.length}</b> plantão(ões) que já começaram como realizados? Faltas se registram uma a uma.</p>`, []);
  if (!ok) return;
  await api('POST', '/duty/shifts/confirm', { plantoes: pend.map((p) => p.id), situacao: 'realizado' }); toast(`${pend.length} plantão(ões) confirmado(s)`); loadDuty();
});
$('#esCadastro').onclick = run(async () => {
  const cad = await api('GET', '/duty/setup');
  const f = await ask('Setores, turnos e cobertura', `<p class="small"><b>Setores:</b> ${cad.setores.map((x) => esc(x.nome) + (x.ativo ? '' : ' (inativo)')).join(', ') || '—'}</p>
    <p class="small"><b>Turnos:</b> ${cad.turnos.map((x) => `${esc(x.nome)} ${x.inicio}/${x.horas} h ${brl(x.valor)}`).join(' · ') || '—'}</p>
    <p class="small"><b>Cobertura mínima:</b> ${cad.cobertura.map((x) => `${esc(x.setor)} · ${esc(x.turno)} · ${esc(x.categoria)}: ${x.minimo}`).join(' · ') || '—'}</p>`, [
    { name: 'acao', label: 'O que fazer', options: [['setor', 'Novo setor'], ['turno', 'Novo turno'], ['valor', 'Mudar o valor de um turno'], ['cobertura', 'Cobertura mínima']] }]);
  if (!f) return;
  $('#modal').close();
  if (f.acao === 'setor') {
    const g = await ask('Novo setor', '', [{ name: 'nome', label: 'Nome (ex.: UTI adulto)', required: true }]);
    if (g) { await api('POST', '/duty/sectors', g); toast('Setor criado'); }
  } else if (f.acao === 'turno') {
    const g = await ask('Novo turno', '<p class="muted small">Ex.: Diurno 07:00 por 12 h; Noturno 19:00 por 12 h; 24 h a partir das 07:00.</p>', [
      { name: 'nome', label: 'Nome', required: true }, { name: 'inicio', label: 'Início', type: 'time', value: '07:00', required: true },
      { name: 'horas', label: 'Duração (h)', type: 'number', step: '0.25', value: '12', required: true }, { name: 'valor', label: 'Valor do plantão (R$)', type: 'number', step: '0.01', value: '0' }]);
    if (g) { await api('POST', '/duty/shift-types', { nome: g.nome, inicio: g.inicio, horas: Number(g.horas), valor: Number(g.valor || 0) }); toast('Turno criado'); }
  } else if (f.acao === 'valor') {
    if (!cad.turnos.length) return toast('Nenhum turno cadastrado', true);
    const g = await ask('Valor do turno', '<p class="muted small">Vale para os próximos plantões escalados; os já escalados mantêm o valor.</p>', [
      { name: 'id', label: 'Turno', options: cad.turnos.map((x) => [x.id, `${x.nome} (${brl(x.valor)})`]) }, { name: 'valor', label: 'Novo valor (R$)', type: 'number', step: '0.01', required: true }]);
    if (g) { await api('PATCH', `/duty/shift-types/${g.id}`, { valor: Number(g.valor) }); toast('Valor atualizado'); }
  } else {
    if (!cad.setores.length || !cad.turnos.length) return toast('Cadastre setores e turnos antes', true);
    const g = await ask('Cobertura mínima', '<p class="muted small">Quantos profissionais da categoria o setor precisa em cada plantão do turno. Zero tira a exigência.</p>', [
      { name: 'setor_id', label: 'Setor', options: cad.setores.map((x) => [x.id, x.nome]) }, { name: 'turno_id', label: 'Turno', options: cad.turnos.map((x) => [x.id, x.nome]) },
      { name: 'categoria', label: 'Categoria', options: cad.categorias.map((x) => [x, x]) }, { name: 'minimo', label: 'Mínimo', type: 'number', value: '1', required: true }]);
    if (g) { await api('PUT', '/duty/requirements', { ...g, minimo: Number(g.minimo) }); toast('Cobertura salva'); }
  }
  loadDuty();
});
$('#esFechar').onclick = run(async () => {
  const mesAnt = $('#esMes').value || today().slice(0, 7);
  const f = await ask('Fechamento dos plantões', '<p class="muted small">Soma os plantões realizados com valor de cada profissional no mês e lança o título em contas a pagar. Plantão ainda sem confirmação impede o fechamento.</p>', [
    { name: 'competencia', label: 'Mês', type: 'month', value: mesAnt, required: true }, { name: 'vencimento', label: 'Vencimento', type: 'date', value: addDays(today(), 10), required: true }]);
  if (!f) return;
  $('#modal').close();
  const [s, l] = await Promise.all([api('POST', '/duty/closings', { ...f, simular: true }), api('GET', `/duty/closings?competencia=${f.competencia}`)]);
  const admin = state.me?.papel === 'admin';
  const ok = await ask(`Plantões de ${f.competencia.slice(5)}/${f.competencia.slice(0, 4)}`, `
    ${s.profissionais.length ? `<p>A fechar: <b>${s.resumo.profissionais}</b> profissional(is), ${s.resumo.plantoes} plantão(ões), ${brl(s.resumo.total)}</p>
      ${table([['Profissional', (x) => esc(x.profissional)], ['Plantões', (x) => x.plantoes], ['Horas', (x) => x.horas], ['Total', (x) => brl(x.total)]], s.profissionais)}` : '<p class="muted">Nada a fechar.</p>'}
    ${l.fechamentos.length ? `<h4>Fechamentos</h4>${table([['Profissional', (x) => esc(x.profissional)], ['Total', (x) => brl(x.total)], ['Situação', (x) => `${badge(x.situacao)}<div class="sub">título ${esc(x.titulo_situacao ?? '—')}</div>`],
      ['', (x) => (admin && x.situacao === 'fechado' && x.titulo_situacao !== 'pago' ? `<button class="sm" data-es-fx="${x.id}">Cancelar</button>` : '')]], l.fechamentos)}` : ''}`, []);
  if (!ok || !s.profissionais.length) return;
  const r = await api('POST', '/duty/closings', f); toast(`${r.fechamentos.length} fechamento(s) lançado(s) em contas a pagar`); loadDuty();
});
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-es-fx]');
  if (!b) return;
  run(async () => {
    $('#modal').close();
    const f = await ask('Cancelar fechamento', '<p class="muted small">O título em aberto é cancelado e os plantões voltam para o próximo fechamento.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/duty/closings/${b.dataset.esFx}/cancel`, f); toast('Fechamento cancelado'); }
  })();
});

// ------------------------------------------------------------------ DMED (ADR-084)
const loadDmed = run(async () => {
  if (!$('#dmAno').value) $('#dmAno').value = String(Number(today().slice(0, 4)) - 1);
  const d = await api('GET', `/dmed?ano=${$('#dmAno').value}`), s = d.resumo;
  $('#dmResumo').innerHTML = `<div><b>${brl(s.total)}</b>declarado (${s.pagamentos} pagamento(s))</div><div><b>${s.responsaveis}</b>responsável(is) pelo pagamento</div>
    <div><b>${s.beneficiarios}</b>beneficiário(s) pago(s) por outra pessoa</div><div class="${s.pendencias ? 'err' : ''}"><b>${s.pendencias}</b>pendência(s) · ${brl(s.valor_pendente)}</div>
    <div><b>${esc(d.declarante.cnpj ?? 'sem CNPJ')}</b>declarante${d.declarante.cnes ? ` · CNES ${esc(d.declarante.cnes)}` : ''}</div>`;
  $('#dmPend').innerHTML = d.pendencias.length ? table([
    ['Paciente', (p) => `${esc(p.paciente)}<div class="sub">prontuário ${esc(p.prontuario)}</div>`], ['Pago no ano', (p) => brl(p.valor)], ['Falta', (p) => esc(p.motivo)],
    ['', (p) => `<button class="sm" data-dm-resp="${esc(p.prontuario)}">Responsável financeiro</button>`],
  ], d.pendencias) + '<p class="muted small">Complete o CPF ou a data de nascimento no cadastro do paciente, ou informe quem pagou (responsável financeiro).</p>'
    : '<p class="muted">Nenhuma pendência: o arquivo pode ser gerado.</p>';
  $('#dmList').innerHTML = d.responsaveis.length ? table([
    ['Responsável', (r) => `<b>${esc(r.nome)}</b><div class="sub">CPF ${esc(r.cpf)}</div>`],
    ['Próprio atendimento', (r) => (r.proprio ? brl(r.proprio) : '—')],
    ['Beneficiários', (r) => r.beneficiarios.map((b) => `${esc(b.nome)} · ${brl(b.valor)}<div class="sub">${b.cpf ? `CPF ${esc(b.cpf)}` : `nascido em ${diaBR(b.nascimento)}`} · prontuário ${esc(b.prontuario)}</div>`).join('') || '—'],
    ['Total', (r) => `<b>${brl(r.total)}</b>`],
  ], d.responsaveis) : '<p class="muted">Nenhum pagamento particular no ano.</p>';
  document.querySelectorAll('[data-dm-resp]').forEach((b) => b.onclick = () => dmResponsavel(b.dataset.dmResp));
});
const dmResponsavel = run(async (prontuario) => {
  if (!prontuario) {
    const f = await ask('Responsável financeiro', '<p class="muted small">Quem paga os atendimentos particulares do paciente (pais de menor, cônjuge…). Vai na DMED como responsável, com o paciente como beneficiário.</p>',
      [{ name: 'prontuario', label: 'Prontuário do paciente', required: true }]);
    if (!f) return; prontuario = f.prontuario;
  }
  const v = await api('GET', `/patients/by-record/${encodeURIComponent(prontuario)}/payer`);
  const f = await ask(`Responsável financeiro de ${v.paciente.nome}`, v.responsavel
    ? `<p class="muted small">Atual: ${esc(v.responsavel.nome)} · CPF ${esc(v.responsavel.cpf)}${v.responsavel.parentesco ? ` · ${esc(v.responsavel.parentesco)}` : ''}. Para tirar, deixe o nome como REMOVER.</p>`
    : '<p class="muted small">Sem responsável: quem paga é o próprio paciente.</p>', [
    { name: 'nome', label: 'Nome completo', value: v.responsavel?.nome ?? '', required: true },
    { name: 'cpf', label: 'CPF', required: !v.responsavel || undefined }, { name: 'parentesco', label: 'Parentesco (opcional)', value: v.responsavel?.parentesco ?? '' }]);
  if (!f) return;
  if (/^remover$/i.test(f.nome)) { await api('DELETE', `/patients/by-record/${encodeURIComponent(prontuario)}/payer`); toast('Responsável financeiro removido'); }
  else {
    if (!f.cpf) return toast('Informe o CPF do responsável', true);
    await api('PUT', `/patients/by-record/${encodeURIComponent(prontuario)}/payer`, { nome: f.nome, cpf: f.cpf, parentesco: f.parentesco || undefined });
    toast('Responsável financeiro salvo');
  }
  if (!$('#tab-dmed').hidden) loadDmed();
});
$('#dmRefresh').onclick = () => loadDmed();
$('#dmAno').onchange = () => loadDmed();
$('#dmResp').onclick = () => dmResponsavel();
$('#dmGerar').onclick = run(async () => {
  const ano = Number($('#dmAno').value);
  const f = await ask(`DMED ${ano}: gerar o arquivo`, '<p class="muted small">Os dados de quem preenche (RESPO) e o responsável pelo CNPJ perante a Receita não ficam guardados. O arquivo é importado no PGD Dmed, que valida e transmite.</p>', [
    { name: 'resp_cnpj', label: 'CPF do responsável pelo CNPJ perante a Receita', required: true },
    { name: 'cpf', label: 'Quem preenche: CPF', required: true }, { name: 'nome', label: 'Quem preenche: nome', required: true },
    { name: 'ddd', label: 'DDD', required: true }, { name: 'telefone', label: 'Telefone', required: true }, { name: 'email', label: 'E-mail (opcional)' },
    { name: 'tipo', label: 'Declaração', options: [['N', 'Original'], ['S', 'Retificadora']] }, { name: 'recibo', label: 'Recibo da última entregue (só retificadora)' }]);
  if (!f) return;
  const body = { ano, retificadora: f.tipo === 'S', recibo: f.recibo || undefined, responsavel_cnpj_cpf: f.resp_cnpj,
                 preenchimento: { cpf: f.cpf, nome: f.nome, ddd: f.ddd, telefone: f.telefone, email: f.email || undefined } };
  const r = await fetch('/api/v1/dmed/file', { method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${state.key}`, 'content-type': 'application/json' } });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j?.erro?.mensagem ?? `HTTP ${r.status}`), { code: j?.erro?.codigo }); }
  const nome = /filename="([^"]+)"/.exec(r.headers.get('content-disposition') ?? '')?.[1] ?? `DMED-${ano}.txt`;
  const href = URL.createObjectURL(await r.blob());
  Object.assign(document.createElement('a'), { href, download: nome }).click(); setTimeout(() => URL.revokeObjectURL(href), 10_000);
  toast(`Arquivo ${nome} baixado: ${r.headers.get('x-total-responsaveis')} responsável(is)`);
});
$('#crAntecipar').onclick = run(async () => {
  const { maquininhas } = crCache?.mq ?? await api('GET', '/card/acquirers');
  if (!maquininhas.length) return toast('Cadastre uma maquininha antes', 'err');
  const f = await ask('Antecipar recebíveis', '<p class="muted small">Entram os recebíveis previstos da maquininha com data depois do crédito e até a data limite. O desconto vem da proposta da adquirente: em reais ou pela taxa ao mês (pro rata dia).</p>', [
    { name: 'maquininha_id', label: 'Maquininha', options: maquininhas.map((m) => [m.id, m.nome]), value: $('#crMaq').value || maquininhas[0].id },
    { name: 'ate', label: 'Recebíveis previstos até', type: 'date', value: addDays(today(), 60), required: true },
    { name: 'data_credito', label: 'Data do crédito', type: 'date', value: today(), required: true },
    { name: 'modo', label: 'Desconto por', options: [['taxa_mes', 'Taxa ao mês (%)'], ['desconto', 'Valor em reais']] },
    { name: 'valor', label: 'Taxa % a.m. ou desconto R$', type: 'number', step: '0.01', required: true },
    { name: 'observacao', label: 'Observação (opcional)' }]);
  if (!f) return;
  const b = { maquininha_id: f.maquininha_id, ate: f.ate, data_credito: f.data_credito, [f.modo]: Number(String(f.valor).replace(',', '.')), observacao: f.observacao || undefined };
  const s = await api('POST', '/card/advances', { ...b, simular: true });
  const ok = await ask('Confirmar antecipação', `<p>${esc(s.maquininha)}: <b>${s.recebiveis}</b> recebível(is) previsto(s) de ${diaBR(s.de)} a ${diaBR(s.ate)}.</p>
    <p>Antecipado ${brl(s.bruto)} − desconto ${brl(s.desconto)} = <b>${brl(s.liquido)}</b> em ${diaBR(s.credito_previsto)}.</p>
    <p class="muted small">Custo de ${String(s.custo_efetivo).replace('.', ',')}% sobre o antecipado, prazo médio de ${s.prazo_medio_dias} dia(s).</p>`, []);
  if (!ok) return;
  const r = await api('POST', '/card/advances', b);
  toast(`Antecipação registrada: ${brl(r.liquido)} em ${diaBR(r.credito_previsto)}`); loadCards();
});
const VA_SIT = { conferida: 'conferida', taxa_divergente: 'taxa divergente', divergente: 'divergente', so_na_maquininha: 'só na maquininha', pendente: 'pendente' };
const VA_DIV = { valor: 'valor', modalidade: 'modalidade', parcelas: 'parcelas', taxa: 'taxa' };
const vaPeriodo = () => {
  if (!$('#vaDe').value) { $('#vaDe').value = addDays(today(), -30); $('#vaAte').value = today(); }
  return { maquininha_id: $('#vaMaq').value, de: $('#vaDe').value, ate: $('#vaAte').value };
};
const loadVendas = run(async () => {
  const { maquininhas } = crCache?.mq ?? await api('GET', '/card/acquirers');
  const sel = $('#vaMaq').value || maquininhas[0]?.id || '';
  $('#vaMaq').innerHTML = maquininhas.map((m) => `<option value="${m.id}"${m.id === sel ? ' selected' : ''}>${esc(m.nome)}</option>`).join('');
  if (!maquininhas.length) { $('#vaResumo').innerHTML = ''; $('#vaList').innerHTML = '<p class="muted">Cadastre uma maquininha para conferir as vendas.</p>'; $('#vaSo').innerHTML = $('#vaImps').innerHTML = ''; return; }
  const p = vaPeriodo();
  const [r, im] = await Promise.all([api('GET', `/card/sales/reconciliation?${new URLSearchParams(p)}`), api('GET', `/card/sales/imports?maquininha_id=${p.maquininha_id}`)]);
  const s = r.resumo;
  $('#vaResumo').innerHTML = `<div><b>${s.vendas_maquininha}</b>vendas no relatório (${brl(s.bruto_maquininha)})</div><div><b>${s.conferidas}</b>conferidas</div>
    <div class="${s.taxa_divergente ? 'err' : ''}"><b>${s.taxa_divergente}</b>taxa divergente</div><div class="${s.divergentes ? 'err' : ''}"><b>${s.divergentes}</b>divergentes</div>
    <div class="${s.so_na_maquininha ? 'err' : ''}"><b>${s.so_na_maquininha}</b>só na maquininha</div><div class="${s.so_no_sistema ? 'err' : ''}"><b>${s.so_no_sistema}</b>só no sistema</div>
    <div class="${s.taxa_a_mais > 0 ? 'err' : ''}"><b>${brl(s.taxa_a_mais)}</b>taxa cobrada a mais</div>`;
  const atencao = r.linhas.filter((l) => l.situacao !== 'conferida');
  $('#vaList').innerHTML = !r.dias_com_relatorio ? '<p class="muted">Nenhum relatório importado nesse período.</p>' : atencao.length ? table([
    ['Venda', (l) => `${diaBR(l.data)}<div class="sub">${l.nsu ? `NSU ${esc(l.nsu)}` : ''}${l.autorizacao ? ` · aut. ${esc(l.autorizacao)}` : ''}${l.bandeira ? ` · ${esc(l.bandeira)}` : ''}</div>`],
    ['Maquininha', (l) => `${brl(l.bruto)}<div class="sub">${l.modalidade ? CR_MOD[l.modalidade] : 'modalidade não informada'}${l.parcelas > 1 ? ` ${l.parcelas}x` : ''}</div>`],
    ['Taxa', (l) => (l.taxa_cobrada === null ? '—' : `${brl(l.taxa_cobrada)}${l.taxa_contratada !== null ? `<div class="sub">contratada ${brl(l.taxa_contratada)}</div>` : ''}`)],
    ['Sistema', (l) => (l.atendimento ? `${esc(l.atendimento)} · ${esc(l.paciente ?? '')}` : '<span class="muted">sem venda no sistema</span>')],
    ['Situação', (l) => `${badge(VA_SIT[l.situacao])}${l.divergencias.length ? `<div class="sub">${l.divergencias.map((d) => VA_DIV[d] ?? d).join(', ')}</div>` : ''}${l.resolvida ? `<div class="sub">resolvida: ${esc(l.resolvida.observacao)}</div>` : ''}`],
    ['', (l) => (l.resolvida ? '' : `<button class="sm" data-va-rs="${l.id}">Resolver</button>`)],
  ], atencao) : '<p class="muted">Todas as vendas do relatório conferem com o sistema.</p>';
  $('#vaSo').innerHTML = r.so_no_sistema.length ? table([
    ['Venda', (v) => diaBR(v.data)], ['Atendimento', (v) => `${esc(v.atendimento ?? '—')} · ${esc(v.paciente ?? '')}${v.autorizacao ? `<div class="sub">NSU ${esc(v.autorizacao)}</div>` : ''}`],
    ['Bruto', (v) => `${brl(v.bruto)}<div class="sub">${CR_MOD[v.modalidade]}${v.parcelas > 1 ? ` ${v.parcelas}x` : ''}</div>`],
  ], r.so_no_sistema) : '<p class="muted">Nenhuma.</p>';
  $('#vaImps').innerHTML = im.importacoes.length ? table([
    ['Arquivo', (i) => `${esc(i.arquivo)}<div class="sub">${diaBR(i.de)} a ${diaBR(i.ate)} · ${esc(i.por)}</div>`],
    ['Linhas', (i) => `${i.lidas} lida(s) · ${i.novas} nova(s)${i.ignoradas ? ` · ${i.ignoradas} fora` : ''}`],
    ['', (i) => `<button class="sm" data-va-un="${i.id}">Desfazer</button>`],
  ], im.importacoes) : '<p class="muted">Nenhum relatório importado.</p>';
  document.querySelectorAll('[data-va-rs]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Resolver divergência', '<p class="muted small">Ex.: taxa promocional, venda estornada na maquininha, ajuste feito no sistema. Fica na auditoria.</p>', [{ name: 'observacao', label: 'Observação', required: true }]);
    if (!f) return;
    await api('POST', `/card/sales/lines/${b.dataset.vaRs}/resolve`, f); toast('Linha resolvida'); loadVendas();
  }));
  document.querySelectorAll('[data-va-un]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Desfazer importação', '<p class="muted small">Apaga as linhas desse relatório (as de outros relatórios continuam).</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    const x = await api('POST', `/card/sales/imports/${b.dataset.vaUn}/undo`, f); toast(`Importação desfeita · ${x.linhas_apagadas} linha(s) apagada(s)`); loadVendas();
  }));
});
$('#vaImport').onclick = () => { if (!$('#vaMaq').value) return toast('Cadastre uma maquininha antes', 'err'); $('#vaArquivo').click(); };
$('#vaArquivo').onchange = run(async () => {
  const file = $('#vaArquivo').files[0]; $('#vaArquivo').value = '';
  if (!file) return;
  if (file.size > 240_000) { toast('Arquivo grande demais: importe um período menor', 'err'); return; }
  const r = await api('POST', '/card/sales/imports', { maquininha_id: $('#vaMaq').value, nome_arquivo: file.name.slice(0, 200), conteudo: await file.text() });
  const c = r.conferencia;
  toast(`${r.lidas} venda(s) lida(s), ${r.novas} nova(s) · ${c.conferidas} conferida(s), ${c.taxa_divergente + c.divergentes + c.so_na_maquininha} com divergência`);
  $('#vaDe').value = r.periodo.de; $('#vaAte').value = r.periodo.ate; loadVendas();
});
$('#vaConferir').onclick = run(async () => {
  if (!$('#vaMaq').value) return;
  await api('POST', '/card/sales/reconciliation', vaPeriodo()); toast('Conferência refeita'); loadVendas();
});
['#vaMaq', '#vaDe', '#vaAte'].forEach((s) => { $(s).onchange = () => loadVendas(); });
$('#crSituacao').onchange = () => loadCards();
$('#crMaq').onchange = () => loadCards();
$('#crNova').onclick = run(async () => { if (await crForm(null)) loadCards(); });

// ------------------------------------------------------------------ honorários médicos (ADR-080)
const HN_SIT = { a_pagar: 'a pagar', paga: 'paga', cancelada: 'cancelada', titulo_cancelado: 'título cancelado' };
let hnCache = null;
const loadFees = run(async () => {
  if (!$('#hnComp').value) $('#hnComp').value = today().slice(0, 7);
  const comp = $('#hnComp').value;
  const [pv, ap, rg] = await Promise.all([api('GET', `/honorarios/previa?competencia=${comp}`), api('GET', `/honorarios/apuracoes?competencia=${comp}`), api('GET', '/honorarios/regras')]);
  hnCache = { pv, ap, rg };
  const fechadas = ap.apuracoes.filter((a) => a.situacao !== 'cancelada');
  $('#hnResumo').innerHTML = `<div><b>${brl(pv.total)}</b>a apurar (${pv.profissionais.filter((p) => !p.apuracao_do_mes).length} profissional(is))</div>
    <div><b>${brl(fechadas.reduce((s, a) => s + a.total, 0))}</b>apurado no mês (${fechadas.length})</div>
    <div class="${pv.sem_regra_total ? 'err' : ''}"><b>${pv.sem_regra_total}</b>atendimento(s) sem regra</div><div><b>${rg.regras.length}</b>regra(s) ativa(s)</div>`;
  $('#hnPrevia').innerHTML = pv.profissionais.length ? table([
    ['Profissional', (p) => `<b>${esc(p.profissional)}</b>${p.apuracao_do_mes ? `<div class="sub">já apurado no mês: ${brl(p.apuracao_do_mes.total)} — o restante entra no próximo</div>` : ''}`],
    ['Atendimentos', (p) => p.atendimentos], ['Produção', (p) => brl(p.producao)], ['Recebido', (p) => brl(p.recebido)], ['Total', (p) => `<b>${brl(p.total)}</b>`],
    ['', (p) => `<button class="sm" data-hn-ver="${p.profissional_id}">Ver itens</button>`],
  ], pv.profissionais) : '<p class="muted">Nada a apurar na competência.</p>';
  $('#hnSemRegra').innerHTML = pv.sem_regra_total ? `<details><summary class="small">${pv.sem_regra_total} atendimento(s) do mês de profissionais com regra, mas sem regra que os cubra</summary>${table([
    ['Data', (c) => diaBR(c.data)], ['Profissional', (c) => esc(c.profissional)], ['Atendimento', (c) => esc(c.protocolo)], ['Procedimento', (c) => esc(c.procedimento)], ['Convênio', (c) => esc(c.convenio ?? 'Particular')],
  ], pv.sem_regra)}</details>` : '';
  $('#hnApuracoes').innerHTML = ap.apuracoes.length ? table([
    ['Profissional', (a) => `<b>${esc(a.profissional)}</b>${a.conselho ? `<div class="sub">${esc(a.conselho)}</div>` : ''}`],
    ['Atendimentos', (a) => a.atendimentos], ['Total', (a) => `<b>${brl(a.total)}</b>`], ['Vencimento', (a) => diaBR(a.vencimento)],
    ['Situação', (a) => `${badge(a.situacao)}${a.titulo.pago_em ? `<div class="sub">paga em ${diaBR(a.titulo.pago_em)}</div>` : ''}${a.motivo_cancelamento ? `<div class="sub">${esc(a.motivo_cancelamento)}</div>` : ''}`],
    ['', (a) => `<div class="actions"><button class="sm" data-hn-ext="${a.id}">Extrato</button><button class="sm" data-hn-csv="${a.id}">CSV</button>${
      state.me?.papel === 'admin' && a.situacao !== 'cancelada' && a.situacao !== 'paga' ? `<button class="sm" data-hn-can="${a.id}">Cancelar</button>` : ''}</div>`],
  ], ap.apuracoes) : '<p class="muted">Nenhuma apuração na competência.</p>';
  $('#hnRegras').innerHTML = rg.regras.length ? table([
    ['Profissional', (r) => esc(r.profissional)], ['Regra', (r) => esc(r.descricao)], ['Vigência', (r) => `desde ${diaBR(r.vigencia)}`],
    ['', (r) => `<button class="sm" data-hn-enc="${r.id}">Encerrar</button>`],
  ], rg.regras) : '<p class="muted">Nenhuma regra: cadastre a primeira em “Nova regra”.</p>';

  const acao = (attr, fn) => document.querySelectorAll(`[${attr}]`).forEach((b) => b.onclick = run(async () => { if (await fn(b.getAttribute(attr))) loadFees(); }));
  const itensHtml = (its) => table([['Data', (i) => diaBR(i.data)], ['Atendimento', (i) => `${esc(i.protocolo)}<div class="sub">${esc(i.paciente)}</div>`],
    ['Procedimento', (i) => `${esc(i.procedimento)}<div class="sub">${esc(i.convenio ?? 'Particular')}</div>`],
    ['Base', (i) => `${brl(i.base_valor)}<div class="sub">${i.base === 'producao' ? 'previsto' : 'recebido'}</div>`], ['Regra', (i) => esc(i.regra)], ['Honorário', (i) => `<b>${brl(i.valor)}</b>`]], its);
  acao('data-hn-ver', async (id) => {
    const p = hnCache.pv.profissionais.find((x) => x.profissional_id === id);
    await ask(`${p.profissional} · ${mmaaBR(comp)}`, `<p class="muted">${p.atendimentos} item(ns) · ${brl(p.total)}</p>${itensHtml(p.itens)}`); return false;
  });
  acao('data-hn-ext', async (id) => {
    const a = await api('GET', `/honorarios/apuracoes/${id}`);
    await ask(`Extrato · ${a.profissional} · ${mmaaBR(a.competencia)}`, `<p class="muted">${brl(a.total)} · vence ${diaBR(a.vencimento)} · ${esc(HN_SIT[a.situacao] ?? a.situacao)} · apurado por ${esc(a.apurada_por)}</p>${itensHtml(a.itens)}`); return false;
  });
  acao('data-hn-csv', async (id) => { await baixarCsv(`/honorarios/apuracoes/${id}/extrato.csv`); return false; });
  acao('data-hn-can', async (id) => {
    const a = hnCache.ap.apuracoes.find((x) => x.id === id);
    const f = await ask('Cancelar apuração', `<p class="muted">${esc(a.profissional)} · ${brl(a.total)}. O título em contas a pagar é cancelado e os atendimentos voltam para a próxima apuração.</p>`,
                        [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return false;
    await api('POST', `/honorarios/apuracoes/${id}/cancel`, { motivo: f.motivo }); toast('Apuração cancelada'); return true;
  });
  acao('data-hn-enc', async (id) => {
    const r = hnCache.rg.regras.find((x) => x.id === id);
    const f = await ask('Encerrar regra', `<p class="muted">${esc(r.profissional)} · ${esc(r.descricao)}. Apurações já feitas não mudam.</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return false;
    await api('POST', `/honorarios/regras/${id}/encerrar`, { motivo: f.motivo }); toast('Regra encerrada'); return true;
  });
});
const mmaaBR = (c) => `${c.slice(5)}/${c.slice(0, 4)}`;
$('#hnRefresh').onclick = () => loadFees();
$('#hnComp').onchange = () => loadFees();
$('#hnNovaRegra').onclick = run(async () => {
  const c = state.catalog, { convenios } = await api('GET', '/insurers');
  const f = await ask('Nova regra de honorário', '<p class="muted">Vale a regra mais específica (procedimento e convênio) e, entre iguais, a de vigência mais recente até a data do atendimento.</p>', [
    { name: 'profissional_id', label: 'Profissional', options: c.profissionais.map((p) => [p.id, p.nome]) },
    { name: 'procedimento_id', label: 'Procedimento', options: [['', '(todos)'], ...c.procedimentos.map((p) => [p.id, `${p.nome} (${p.codigo})`])] },
    { name: 'convenio_id', label: 'Convênio', options: [['', '(todos, inclusive particular)'], ...(convenios ?? []).map((i) => [i.id, i.nome])] },
    { name: 'regra', label: 'Regra', options: [['percentual:producao', '% do valor previsto (produção)'], ['percentual:recebido', '% do valor recebido'], ['fixo:producao', 'Valor fixo por atendimento']] },
    { name: 'valor', label: 'Percentual ou valor (R$)', type: 'number', step: '0.01', required: true },
    { name: 'vigencia', label: 'Vigência a partir de', type: 'date', value: `${today().slice(0, 7)}-01`, required: true },
    { name: 'observacao', label: 'Observação (opcional)' }]);
  if (!f) return;
  const [tipo, base] = f.regra.split(':');
  await api('POST', '/honorarios/regras', { profissional_id: f.profissional_id, procedimento_id: f.procedimento_id || undefined, convenio_id: f.convenio_id || undefined,
    tipo, base, valor: Number(f.valor), vigencia: f.vigencia, observacao: f.observacao || undefined });
  toast('Regra cadastrada'); loadFees();
});
$('#hnApurar').onclick = run(async () => {
  const comp = $('#hnComp').value || today().slice(0, 7);
  const [a, m] = comp.split('-').map(Number), venc = new Date(Date.UTC(a, m, 10)).toISOString().slice(0, 10);
  const f = await ask(`Apurar honorários de ${mmaaBR(comp)}`, '<p class="muted">Lança um título em contas a pagar por profissional com valor a receber. Quem já foi apurado no mês fica de fora.</p>',
                      [{ name: 'vencimento', label: 'Vencimento dos títulos', type: 'date', value: venc, required: true },
                       { name: 'irrf', label: 'Retenção IRRF % (médico PJ; vazio se PF ou sem retenção)', type: 'number', step: '0.01' },
                       { name: 'csrf', label: 'Retenção PIS/COFINS/CSLL %', type: 'number', step: '0.01' },
                       { name: 'iss', label: 'Retenção ISS %', type: 'number', step: '0.01' }]);
  if (!f) return;
  const retencoes = Object.fromEntries(['irrf', 'csrf', 'iss'].filter((k) => Number(f[k]) > 0).map((k) => [k, Number(f[k])]));
  const r = await api('POST', '/honorarios/apuracoes', { competencia: comp, vencimento: f.vencimento, retencoes: Object.keys(retencoes).length ? retencoes : undefined });
  toast(r.apuracoes.length ? `${r.apuracoes.length} apuração(ões) · ${brl(r.total)} lançado(s) em contas a pagar` : 'Nada a apurar'); loadFees();
});

// ------------------------------------------------------------------ atestado e declaração de comparecimento (ADR-096)
const MD_TIPO = { atestado: 'Atestado', comparecimento: 'Declaração' };
const mdPodeEmitir = () => ['recepcao', 'admin'].includes(state.me?.papel);
const loadMedDocs = run(async () => {
  const b = $('#mdBusca').value.trim(), t = $('#mdTipo').value;
  const r = await api('GET', `/medical-documents?${t ? `tipo=${t}&` : ''}${b ? `busca=${encodeURIComponent(b)}` : ''}`);
  $('#mdAtestado').hidden = $('#mdDecl').hidden = !mdPodeEmitir();
  $('#mdList').innerHTML = r.documentos.length ? table([
    ['Documento', (d) => `<b>${esc(d.codigo)}</b><div class="sub">${MD_TIPO[d.tipo]} · ${new Date(d.emitido_em).toLocaleDateString('pt-BR', { timeZone: state.tz })} · ${esc(d.emitido_por)}</div>`],
    ['Paciente', (d) => `${esc(d.paciente.nome)}<div class="sub">${esc(d.paciente.prontuario)} · ${esc(d.protocolo)}${d.acompanhante ? ` · acompanhante ${esc(d.acompanhante)}` : ''}</div>`],
    ['Conteúdo', (d) => d.tipo === 'atestado' ? `${d.dias} dia(s) a partir de ${diaBR(d.inicio)}${d.cid ? ` · CID ${esc(d.cid)}` : ''}<div class="sub">${esc(d.medico?.nome ?? '')} · ${esc(d.medico?.conselho ?? '')}</div>`
      : `${new Date(d.periodo.de).toLocaleTimeString('pt-BR', { timeZone: state.tz, hour: '2-digit', minute: '2-digit' })} às ${new Date(d.periodo.ate).toLocaleTimeString('pt-BR', { timeZone: state.tz, hour: '2-digit', minute: '2-digit' })}`],
    ['Situação', (d) => `${badge(d.situacao === 'valido' ? 'válido' : 'cancelado')}<div class="sub">verificação ${esc(d.verificacao)}</div>${d.cancelamento ? `<div class="sub">${esc(d.cancelamento.motivo)}</div>` : ''}`],
    ['', (d) => `<div class="actions"><button class="sm" data-md-pr="${d.id}">Imprimir</button>${d.situacao === 'valido' && mdPodeEmitir() ? `<button class="sm" data-md-cn="${d.id}">Cancelar</button>` : ''}</div>`],
  ], r.documentos) : '<p class="muted">Nenhum documento.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#mdList [${attr}]`).forEach((x) => x.onclick = run(async () => { await fn(x.getAttribute(attr)); }));
  acao('data-md-pr', (id) => mdImprimir(id));
  acao('data-md-cn', async (id) => {
    const d = r.documentos.find((x) => x.id === id);
    const f = await ask('Cancelar documento', `<p class="small">${esc(d.codigo)} · ${esc(d.paciente.nome)}. O registro fica, e a conferência pública passa a mostrar "cancelado".</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/medical-documents/${id}/cancel`, f); toast('Documento cancelado'); loadMedDocs(); }
  });
});
async function mdImprimir(id) {
  // a página impressa vem da API (com a chave); abre numa aba para imprimir pelo navegador
  const r = await fetch(`/api/v1/medical-documents/${id}/print`, { headers: { authorization: `Bearer ${state.key}` } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.erro?.mensagem ?? `HTTP ${r.status}`);
  const href = URL.createObjectURL(new Blob([await r.text()], { type: 'text/html' }));
  const w = window.open(href, '_blank');
  if (!w) Object.assign(document.createElement('a'), { href, download: 'documento.html' }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}
async function mdEmitido(d) {
  toast(`${MD_TIPO[d.tipo]} ${d.codigo} emitido`);
  $('#mdBusca').value = d.protocolo; await loadMedDocs(); await mdImprimir(d.id);
}
$('#mdRefresh').onclick = () => loadMedDocs();
$('#mdTipo').onchange = () => loadMedDocs();
$('#mdBusca').onkeydown = (e) => { if (e.key === 'Enter') loadMedDocs(); };
$('#mdAtestado').onclick = run(async () => {
  const f = await ask('Emitir atestado', '<p class="small">Do atendimento em andamento ou realizado, com o médico do atendimento (o CRM precisa estar no cadastro). Até 7 dias depois do atendimento; o afastamento começa no dia do atendimento ou no seguinte. O CID só vai com a autorização expressa do paciente.</p>', [
    { name: 'protocolo', label: 'Protocolo do atendimento', required: true, value: $('#mdBusca').value.trim() },
    { name: 'dias', label: 'Dias de afastamento', type: 'number', step: '1', value: 1, required: true },
    { name: 'inicio', label: 'A partir de (vazio = dia do atendimento)', type: 'date' },
    { name: 'cid', label: 'CID-10 (opcional)', placeholder: 'ex.: C50.9' },
    { name: 'cid_autorizado', label: 'O paciente autorizou o CID no atestado?', options: [['nao', 'Não'], ['sim', 'Sim, autorizou expressamente']] },
    { name: 'observacao', label: 'Observação (opcional)', type: 'textarea', rows: 2 }]);
  if (!f) return;
  const d = await api('POST', '/medical-documents', { tipo: 'atestado', protocolo: f.protocolo, dias: Number(f.dias), inicio: f.inicio || undefined,
    cid: f.cid || undefined, cid_autorizado: f.cid_autorizado === 'sim', observacao: f.observacao || undefined });
  await mdEmitido(d);
});
$('#mdDecl').onclick = run(async () => {
  const f = await ask('Declaração de comparecimento', '<p class="small">Sem horários, usa a chegada e o término marcados no atendimento (ou o horário agendado). Não cita o procedimento. Para o acompanhante, informe o nome: sai uma declaração para ele.</p>', [
    { name: 'protocolo', label: 'Protocolo do atendimento', required: true, value: $('#mdBusca').value.trim() },
    { name: 'entrada', label: 'Entrada (opcional)', type: 'time' }, { name: 'saida', label: 'Saída (opcional)', type: 'time' },
    { name: 'acompanhante', label: 'Nome do acompanhante (opcional)' }]);
  if (!f) return;
  const d = await api('POST', '/medical-documents', { tipo: 'comparecimento', protocolo: f.protocolo, entrada: f.entrada || undefined, saida: f.saida || undefined,
    acompanhante: f.acompanhante || undefined });
  await mdEmitido(d);
});

// ------------------------------------------------------------------ receituário ambulatorial (ADR-097)
const RX_TIPO = { simples: 'Simples', controle_especial: 'Controle especial', antimicrobiano: 'Antimicrobiano' };
const RX_VIAS = [['oral', 'oral'], ['sublingual', 'sublingual'], ['topica', 'tópica'], ['oftalmica', 'oftálmica'], ['otologica', 'otológica'], ['nasal', 'nasal'],
  ['inalatoria', 'inalatória'], ['retal', 'retal'], ['vaginal', 'vaginal'], ['subcutanea', 'subcutânea'], ['intramuscular', 'intramuscular'], ['endovenosa', 'endovenosa'], ['transdermica', 'transdérmica']];
let rxEmitente = null;
const loadRx = run(async () => {
  const b = $('#rxBusca').value.trim(), t = $('#rxTipo').value;
  const [r, c] = await Promise.all([api('GET', `/prescriptions?${t ? `tipo=${t}&` : ''}${b ? `busca=${encodeURIComponent(b)}` : ''}`), api('GET', '/prescriptions/config')]);
  rxEmitente = c.emitente;
  $('#rxNova').hidden = !mdPodeEmitir();
  $('#rxEmit').innerHTML = rxEmitente ? `Emitente: ${esc(rxEmitente.endereco)} · ${esc(rxEmitente.cidade_uf)}${rxEmitente.telefone ? ` · ${esc(rxEmitente.telefone)}` : ''}`
    : '⚠ Sem o endereço do hospital: a receita de controle especial não sai até o administrador preencher os dados do emitente.';
  $('#rxList').innerHTML = r.receitas.length ? table([
    ['Receita', (x) => `<b>${esc(x.codigo)}</b><div class="sub">${RX_TIPO[x.tipo]} · ${new Date(x.emitida_em).toLocaleDateString('pt-BR', { timeZone: state.tz })} · ${esc(x.emitida_por)}</div>`],
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)} · ${esc(x.protocolo)}</div>`],
    ['Itens', (x) => x.itens.map((i) => `<div>${esc(i.medicamento)} · ${esc(i.quantidade)}</div>`).join('') + `<div class="sub">${esc(x.medico.nome)} · ${esc(x.medico.conselho)}</div>`],
    ['Situação', (x) => `${badge({ valida: 'válida', vencida: 'vencida', cancelada: 'cancelada' }[x.situacao])}${x.validade ? `<div class="sub">até ${diaBR(x.validade)}</div>` : ''}<div class="sub">verificação ${esc(x.verificacao)}</div>${x.cancelamento ? `<div class="sub">${esc(x.cancelamento.motivo)}</div>` : ''}`],
    ['', (x) => `<div class="actions"><button class="sm" data-rx-pr="${x.id}">Imprimir</button>${x.situacao !== 'cancelada' && mdPodeEmitir() ? `<button class="sm" data-rx-cn="${x.id}">Cancelar</button>` : ''}</div>`],
  ], r.receitas) : '<p class="muted">Nenhuma receita.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#rxList [${attr}]`).forEach((x) => x.onclick = run(async () => { await fn(x.getAttribute(attr)); }));
  acao('data-rx-pr', (id) => rxImprimir(id));
  acao('data-rx-cn', async (id) => {
    const x = r.receitas.find((y) => y.id === id);
    const f = await ask('Cancelar receita', `<p class="small">${esc(x.codigo)} · ${esc(x.paciente.nome)}. A conferência pública passa a mostrar "cancelada".</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/prescriptions/${id}/cancel`, f); toast('Receita cancelada'); loadRx(); }
  });
});
async function rxImprimir(id) {
  const r = await fetch(`/api/v1/prescriptions/${id}/print`, { headers: { authorization: `Bearer ${state.key}` } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.erro?.mensagem ?? `HTTP ${r.status}`);
  const href = URL.createObjectURL(new Blob([await r.text()], { type: 'text/html' }));
  if (!window.open(href, '_blank')) Object.assign(document.createElement('a'), { href, download: 'receita.html' }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}
/** Itens digitados um por linha: medicamento; quantidade; posologia; via; dias */
function rxItens(txt) {
  return txt.split('\n').map((l) => l.trim()).filter(Boolean).map((l, k) => {
    const [medicamento, quantidade, posologia, via, dias] = l.split(';').map((x) => x.trim());
    if (!medicamento || !quantidade || !posologia) throw new Error(`Linha ${k + 1}: informe medicamento; quantidade; posologia`);
    const v = (via || 'oral').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    if (!RX_VIAS.some((o) => o[0] === v)) throw new Error(`Linha ${k + 1}: via "${via}" não reconhecida (${RX_VIAS.map((o) => o[1]).join(', ')})`);
    return { medicamento, quantidade, posologia, via: v, duracao_dias: dias ? Number(dias) : undefined };
  });
}
$('#rxRefresh').onclick = () => loadRx();
$('#rxTipo').onchange = () => loadRx();
$('#rxBusca').onkeydown = (e) => { if (e.key === 'Enter') loadRx(); };
$('#rxNova').onclick = run(async () => {
  const f = await ask('Nova receita', `<p class="small">Do atendimento em andamento ou realizado (no dia ou no seguinte), em nome do médico do atendimento. Um item por linha:
    <code>medicamento e concentração; quantidade; posologia; via; dias</code> (via e dias opcionais; dias obrigatório no controle especial, até 60, e no antimicrobiano).<br>
    Controle especial: só listas C1/C5. Morfina, metilfenidato, benzodiazepínicos e outros das listas A e B saem no talão da Vigilância Sanitária.</p>`, [
    { name: 'protocolo', label: 'Protocolo do atendimento', required: true, value: $('#rxBusca').value.trim() },
    { name: 'tipo', label: 'Tipo', options: [['simples', 'Simples (1 via)'], ['controle_especial', 'Controle especial, listas C1/C5 (2 vias, 30 dias)'], ['antimicrobiano', 'Antimicrobiano (2 vias, 10 dias)']] },
    { name: 'itens', label: 'Itens', type: 'textarea', rows: 5, required: true },
    { name: 'endereco_paciente', label: 'Endereço completo do paciente (controle especial)' },
    { name: 'listas', label: 'Controle especial: as substâncias são das listas C1/C5?', options: [['nao', 'Não se aplica'], ['sim', 'Sim, confirmo: listas C (não A nem B)']] }]);
  if (!f) return;
  const r = await api('POST', '/prescriptions', { tipo: f.tipo, protocolo: f.protocolo, itens: rxItens(f.itens),
    endereco_paciente: f.endereco_paciente || undefined, confirma_listas_c: f.tipo === 'controle_especial' ? f.listas === 'sim' : undefined });
  toast(`Receita ${r.codigo} emitida`); $('#rxBusca').value = r.codigo; await loadRx(); await rxImprimir(r.id);
});
$('#rxEmitente').onclick = run(async () => {
  const e = rxEmitente ?? {};
  const f = await ask('Dados do emitente no receituário', '<p class="small">Endereço e telefone do hospital impressos no cabeçalho das receitas (obrigatórios no controle especial).</p>', [
    { name: 'endereco', label: 'Endereço (rua, número, bairro)', required: true, value: e.endereco ?? '' },
    { name: 'cidade_uf', label: 'Cidade/UF (ex.: São Paulo/SP)', required: true, value: e.cidade_uf ?? '' },
    { name: 'telefone', label: 'Telefone (opcional)', value: e.telefone ?? '' }]);
  if (!f) return;
  await api('PUT', '/prescriptions/config', { endereco: f.endereco, cidade_uf: f.cidade_uf, telefone: f.telefone || undefined });
  toast('Dados do emitente salvos'); loadRx();
});

// ------------------------------------------------------------------ encaminhamento (ADR-101)
const EC_SIT = { pendente: 'a agendar', atrasado: 'atrasado', agendado: 'agendado', realizado: 'realizado', emitido: 'sem resposta', contrarreferido: 'contrarreferência', cancelado: 'cancelado' };
const EC_PRI = { eletivo: 'Eletivo', prioritario: 'Prioritário', urgente: 'Urgente' };
const loadReferrals = run(async () => {
  const qs = new URLSearchParams();
  for (const [k, el] of [['situacao', '#ecSituacao'], ['destino', '#ecDestino'], ['prioridade', '#ecPrioridade'], ['busca', '#ecBusca']]) if ($(el).value.trim()) qs.set(k, $(el).value.trim());
  const r = await api('GET', `/referrals?${qs}`), c = r.contagem;
  $('#ecNovo').hidden = !mdPodeEmitir();
  $('#ecResumo').innerHTML = `<div class="${c.atrasado ? 'err' : ''}"><b>${c.atrasado}</b><span>atrasados</span></div><div><b>${c.pendente}</b><span>a agendar</span></div><div><b>${c.agendado}</b><span>agendados</span></div><div><b>${c.emitido}</b><span>externos sem resposta</span></div>`;
  const dia = (d) => new Date(d).toLocaleDateString('pt-BR', { timeZone: state.tz });
  $('#ecList').innerHTML = r.encaminhamentos.length ? table([
    ['Encaminhamento', (x) => `<b>${esc(x.codigo)}</b><div class="sub">${dia(x.emitido_em)} · ${esc(x.medico.nome)}</div>`],
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)} · ${esc(x.origem.protocolo)}</div>`],
    ['Para', (x) => `${esc(x.especialidade.nome)}${x.servico ? `<div class="sub">${esc(x.servico)}</div>` : ''}<div class="sub">${x.destino === 'interno' ? 'interno' : 'externo'} · ${x.prioridade === 'eletivo' ? 'eletivo' : `<b>${EC_PRI[x.prioridade]}</b>`}</div>`],
    ['Situação', (x) => `${badge(EC_SIT[x.situacao])}${x.agendamento ? `<div class="sub">${esc(x.agendamento.protocolo)} · ${dia(x.agendamento.inicio)}</div>` : ''}${['pendente', 'atrasado'].includes(x.situacao) ? `<div class="sub">agendar até ${diaBR(x.agendar_ate)}</div>` : ''}${x.contrarreferencia ? `<div class="sub">de ${esc(x.contrarreferencia.de)}</div>` : ''}${x.cancelamento ? `<div class="sub">${esc(x.cancelamento.motivo)}</div>` : ''}`],
    ['', (x) => `<div class="actions"><button class="sm" data-ec-ver="${x.id}">Ver</button><button class="sm" data-ec-pr="${x.id}">Imprimir</button>${x.situacao === 'emitido' && mdPodeEmitir() ? `<button class="sm" data-ec-ct="${x.id}">Contrarreferência</button>` : ''}${!['cancelado', 'realizado'].includes(x.situacao) && mdPodeEmitir() ? `<button class="sm" data-ec-cn="${x.id}">Cancelar</button>` : ''}</div>`],
  ], r.encaminhamentos) : '<p class="muted">Nenhum encaminhamento.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#ecList [${attr}]`).forEach((x) => x.onclick = run(async () => { await fn(x.getAttribute(attr)); }));
  const achar = (id) => r.encaminhamentos.find((y) => y.id === id);
  acao('data-ec-pr', (id) => ecImprimir(id));
  acao('data-ec-ver', async (id) => {
    const x = achar(id), p = (t, v) => (v ? `<p class="small"><b>${t}:</b> ${esc(v).replace(/\n/g, '<br>')}</p>` : '');
    await ask(`${x.codigo} · ${x.paciente.nome}`, p('Para', `${x.especialidade.nome}${x.servico ? ` · ${x.servico}` : ''} (${x.destino})`) + p('Prioridade', EC_PRI[x.prioridade])
      + p('Motivo', x.motivo) + p('Resumo clínico', x.resumo_clinico) + p('CID-10', x.cid) + p('Médico', `${x.medico.nome} · ${x.medico.conselho}`)
      + p('Emitido por', `${x.emitido_por} em ${dia(x.emitido_em)}`) + p('Verificação', x.verificacao)
      + (x.contrarreferencia ? p(`Contrarreferência de ${x.contrarreferencia.de}`, x.contrarreferencia.texto) + `<p class="small muted">Registrada por ${esc(x.contrarreferencia.por)} em ${dia(x.contrarreferencia.em)}</p>` : ''), []);
  });
  acao('data-ec-ct', async (id) => {
    const x = achar(id);
    const f = await ask(`Contrarreferência · ${x.codigo}`, `<p class="small">${esc(x.paciente.nome)} · ${esc(x.especialidade.nome)}. Transcreva a resposta do especialista que o paciente trouxe. Registra-se uma vez.</p>`, [
      { name: 'de', label: 'Especialista e serviço (nome, conselho)', required: true },
      { name: 'texto', label: 'Avaliação, conduta e seguimento', type: 'textarea', rows: 5, required: true }]);
    if (f) { await api('POST', `/referrals/${id}/counter-referral`, f); toast('Contrarreferência registrada'); loadReferrals(); }
  });
  acao('data-ec-cn', async (id) => {
    const x = achar(id);
    const f = await ask('Cancelar encaminhamento', `<p class="small">${esc(x.codigo)} · ${esc(x.paciente.nome)}. A conferência pública passa a mostrar "cancelado".</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/referrals/${id}/cancel`, f); toast('Encaminhamento cancelado'); loadReferrals(); }
  });
});
async function ecImprimir(id) {
  const r = await fetch(`/api/v1/referrals/${id}/print`, { headers: { authorization: `Bearer ${state.key}` } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.erro?.mensagem ?? `HTTP ${r.status}`);
  const href = URL.createObjectURL(new Blob([await r.text()], { type: 'text/html' }));
  if (!window.open(href, '_blank')) Object.assign(document.createElement('a'), { href, download: 'encaminhamento.html' }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}
$('#ecNovo').onclick = run(async () => {
  const f = await ask('Novo encaminhamento', '<p class="small">Do atendimento em andamento ou realizado (no dia ou no seguinte), em nome do médico do atendimento. Interno: escolha a especialidade do hospital. Externo: escreva a especialidade e, se souber, o serviço.</p>', [
    { name: 'protocolo', label: 'Protocolo do atendimento', required: true },
    { name: 'destino', label: 'Destino', options: [['interno', 'Interno (especialidade do hospital)'], ['externo', 'Externo (outro serviço)']] },
    { name: 'especialidade_id', label: 'Especialidade do hospital (interno)', options: [['', '—'], ...state.catalog.especialidades.map((e) => [e.id, e.nome])] },
    { name: 'especialidade', label: 'Especialidade (externo)' },
    { name: 'servico', label: 'Serviço de destino (externo, opcional)' },
    { name: 'prioridade', label: 'Prioridade', options: Object.entries(EC_PRI) },
    { name: 'motivo', label: 'Motivo do encaminhamento', type: 'textarea', rows: 3, required: true },
    { name: 'resumo_clinico', label: 'Resumo clínico (opcional)', type: 'textarea', rows: 3 },
    { name: 'cid', label: 'CID-10 (opcional)' }]);
  if (!f) return;
  const b = { destino: f.destino, protocolo: f.protocolo.trim(), prioridade: f.prioridade, motivo: f.motivo,
    ...(f.destino === 'interno' ? { especialidade_id: f.especialidade_id } : { especialidade: f.especialidade, servico: f.servico || undefined }),
    resumo_clinico: f.resumo_clinico || undefined, cid: f.cid || undefined };
  const out = await api('POST', '/referrals', b);
  toast(`Encaminhamento ${out.codigo} emitido`); await ecImprimir(out.id); loadReferrals();
});
$('#ecRefresh').onclick = () => loadReferrals();
for (const el of ['#ecSituacao', '#ecDestino', '#ecPrioridade']) $(el).onchange = () => loadReferrals();

// ------------------------------------------------------------------ pedido de exames (ADR-102)
const PX_SIT = { pendente: 'exame a marcar', agendado: 'agendado', realizado: 'realizado', emitido: 'exames de fora', cancelado: 'cancelado' };
const PX_ITEM = { pendente: 'a marcar', agendado: 'agendado', realizado: 'realizado', fora: 'fora' };
const loadExamRequests = run(async () => {
  const qs = new URLSearchParams();
  if ($('#pxSituacao').value) qs.set('situacao', $('#pxSituacao').value);
  if ($('#pxBusca').value.trim()) qs.set('busca', $('#pxBusca').value.trim());
  const r = await api('GET', `/exam-requests?${qs}`), c = r.contagem;
  $('#pxNovo').hidden = !mdPodeEmitir();
  $('#pxResumo').innerHTML = `<div><b>${c.pendente}</b><span>com exame a marcar</span></div><div><b>${c.agendado}</b><span>agendados</span></div><div><b>${c.realizado}</b><span>realizados</span></div><div><b>${c.emitido}</b><span>só de fora</span></div>`;
  const dia = (d) => new Date(d).toLocaleDateString('pt-BR', { timeZone: state.tz });
  $('#pxList').innerHTML = r.pedidos.length ? table([
    ['Pedido', (x) => `<b>${esc(x.codigo)}</b>${x.urgente ? ' <b style="color:#b42318">urgente</b>' : ''}<div class="sub">${dia(x.emitido_em)} · ${esc(x.medico.nome)}</div>`],
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)} · ${esc(x.origem.protocolo)}</div>`],
    ['Exames', (x) => x.itens.map((i) => `<div>${esc(i.exame)} <span class="sub">· ${PX_ITEM[i.situacao]}${i.agendamento ? ` ${esc(i.agendamento.protocolo)} ${dia(i.agendamento.inicio)}` : ''}</span></div>`).join('')],
    ['Situação', (x) => `${badge(PX_SIT[x.situacao])}<div class="sub">verificação ${esc(x.verificacao)}</div>${x.cancelamento ? `<div class="sub">${esc(x.cancelamento.motivo)}</div>` : ''}`],
    ['', (x) => `<div class="actions"><button class="sm" data-px-pr="${x.id}">Imprimir</button>${x.situacao !== 'cancelado' && !x.itens.some((i) => i.situacao === 'realizado') && mdPodeEmitir() ? `<button class="sm" data-px-cn="${x.id}">Cancelar</button>` : ''}</div>`],
  ], r.pedidos) : '<p class="muted">Nenhum pedido de exames.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#pxList [${attr}]`).forEach((x) => x.onclick = run(async () => { await fn(x.getAttribute(attr)); }));
  acao('data-px-pr', (id) => pxImprimir(id));
  acao('data-px-cn', async (id) => {
    const x = r.pedidos.find((y) => y.id === id);
    const f = await ask('Cancelar pedido de exames', `<p class="small">${esc(x.codigo)} · ${esc(x.paciente.nome)}. A conferência pública passa a mostrar "cancelado".</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/exam-requests/${id}/cancel`, f); toast('Pedido cancelado'); loadExamRequests(); }
  });
});
async function pxImprimir(id) {
  const r = await fetch(`/api/v1/exam-requests/${id}/print`, { headers: { authorization: `Bearer ${state.key}` } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.erro?.mensagem ?? `HTTP ${r.status}`);
  const href = URL.createObjectURL(new Blob([await r.text()], { type: 'text/html' }));
  if (!window.open(href, '_blank')) Object.assign(document.createElement('a'), { href, download: 'pedido-exames.html' }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}
$('#pxNovo').onclick = run(async () => {
  const exames = state.catalog.procedimentos.filter((p) => p.tipo === 'exame');
  const f = await ask('Novo pedido de exames', '<p class="small">Do atendimento em andamento ou realizado (no dia ou no seguinte), em nome do médico do atendimento. Marque os exames do hospital e escreva os de fora, um por linha.</p>', [
    { name: 'protocolo', label: 'Protocolo do atendimento', required: true },
    { name: 'internos', label: 'Exames do hospital', type: 'checks', options: exames.map((p) => [p.id, p.nome]) },
    { name: 'externos', label: 'Exames de fora (um por linha)', type: 'textarea', rows: 3 },
    { name: 'indicacao_clinica', label: 'Indicação clínica', type: 'textarea', rows: 3, required: true },
    { name: 'cid', label: 'CID-10 (opcional)' },
    { name: 'urgente', label: 'Prioridade', options: [['nao', 'Rotina'], ['sim', 'Urgente']] }]);
  if (!f) return;
  const itens = [...f.internos.map((id) => ({ procedimento_id: id })), ...f.externos.split('\n').map((l) => l.trim()).filter(Boolean).map((exame) => ({ exame }))];
  if (!itens.length) throw new Error('Marque ou escreva pelo menos um exame');
  const out = await api('POST', '/exam-requests', { protocolo: f.protocolo.trim(), itens, indicacao_clinica: f.indicacao_clinica, cid: f.cid || undefined, urgente: f.urgente === 'sim' });
  toast(`Pedido ${out.codigo} emitido`); await pxImprimir(out.id); loadExamRequests();
});
$('#pxRefresh').onclick = () => loadExamRequests();
$('#pxSituacao').onchange = () => loadExamRequests();

// ------------------------------------------------------------------ relatório médico (ADR-103)
const RM_FIN = { pericia: 'Perícia médica (INSS)', escola: 'Escola', trabalho: 'Trabalho', outro: 'Outra' };
const loadMedReports = run(async () => {
  const qs = new URLSearchParams();
  for (const [k, el] of [['situacao', '#rmSituacao'], ['finalidade', '#rmFinalidade']]) if ($(el).value) qs.set(k, $(el).value);
  if ($('#rmBusca').value.trim()) qs.set('busca', $('#rmBusca').value.trim());
  const r = await api('GET', `/medical-reports?${qs}`);
  $('#rmNovo').hidden = !mdPodeEmitir();
  const dia = (d) => new Date(d).toLocaleDateString('pt-BR', { timeZone: state.tz });
  $('#rmList').innerHTML = r.relatorios.length ? table([
    ['Relatório', (x) => `<b>${esc(x.codigo)}</b><div class="sub">${dia(x.emitido_em)} · ${esc(x.medico.nome)}</div>`],
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)} · ${esc(x.origem.protocolo)}</div>`],
    ['Finalidade', (x) => `${esc(RM_FIN[x.finalidade])}${x.destinatario ? `<div class="sub">${esc(x.destinatario)}</div>` : ''}${x.cid ? '<div class="sub">com CID (autorizado)</div>' : ''}`],
    ['Situação', (x) => `${badge(x.situacao === 'valido' ? 'válido' : 'cancelado')}<div class="sub">verificação ${esc(x.verificacao)}</div>${x.cancelamento ? `<div class="sub">${esc(x.cancelamento.motivo)}</div>` : ''}`],
    ['', (x) => `<div class="actions"><button class="sm" data-rm-pr="${x.id}">Imprimir</button>${x.situacao === 'valido' && mdPodeEmitir() ? `<button class="sm" data-rm-cn="${x.id}">Cancelar</button>` : ''}</div>`],
  ], r.relatorios) : '<p class="muted">Nenhum relatório médico.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#rmList [${attr}]`).forEach((x) => x.onclick = run(async () => { await fn(x.getAttribute(attr)); }));
  acao('data-rm-pr', (id) => rmImprimir(id));
  acao('data-rm-cn', async (id) => {
    const x = r.relatorios.find((y) => y.id === id);
    const f = await ask('Cancelar relatório médico', `<p class="small">${esc(x.codigo)} · ${esc(x.paciente.nome)}. A conferência pública passa a mostrar "cancelado".</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/medical-reports/${id}/cancel`, f); toast('Relatório cancelado'); loadMedReports(); }
  });
});
async function rmImprimir(id) {
  const r = await fetch(`/api/v1/medical-reports/${id}/print`, { headers: { authorization: `Bearer ${state.key}` } });
  if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.erro?.mensagem ?? `HTTP ${r.status}`);
  const href = URL.createObjectURL(new Blob([await r.text()], { type: 'text/html' }));
  if (!window.open(href, '_blank')) Object.assign(document.createElement('a'), { href, download: 'relatorio-medico.html' }).click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}
$('#rmNovo').onclick = run(async () => {
  const f = await ask('Novo relatório médico', '<p class="small">Do atendimento em andamento ou realizado (até 30 dias depois), em nome do médico do atendimento, que assina à mão. O texto não muda depois de emitido.</p>', [
    { name: 'protocolo', label: 'Protocolo do atendimento', required: true },
    { name: 'finalidade', label: 'Finalidade', options: Object.entries(RM_FIN) },
    { name: 'destinatario', label: 'Destinatário (obrigatório em "Outra")' },
    { name: 'quadro_clinico', label: 'Quadro clínico', type: 'textarea', rows: 4, required: true },
    { name: 'tratamento', label: 'Tratamento (opcional)', type: 'textarea', rows: 2 },
    { name: 'conclusao', label: 'Conclusão (limitações, prognóstico, recomendações)', type: 'textarea', rows: 3, required: true },
    { name: 'cid', label: 'CID-10 (opcional)' },
    { name: 'cid_autorizado', label: 'O paciente autorizou o CID no relatório?', options: [['nao', 'Não'], ['sim', 'Sim, autorizou expressamente']] }]);
  if (!f) return;
  const out = await api('POST', '/medical-reports', { protocolo: f.protocolo.trim(), finalidade: f.finalidade, destinatario: f.destinatario.trim() || undefined,
    quadro_clinico: f.quadro_clinico, tratamento: f.tratamento.trim() || undefined, conclusao: f.conclusao, cid: f.cid || undefined, cid_autorizado: f.cid_autorizado === 'sim' });
  toast(`Relatório ${out.codigo} emitido`); await rmImprimir(out.id); loadMedReports();
});
$('#rmRefresh').onclick = () => loadMedReports();
for (const el of ['#rmSituacao', '#rmFinalidade']) $(el).onchange = () => loadMedReports();

// ------------------------------------------------------------------ questionário pré-consulta (ADR-100)
const PV_SIT = { pendente: 'não respondido', respondido: 'respondido', revisado: 'revisado' };
const PV_DOENCAS = { hipertensao: 'Pressão alta', diabetes: 'Diabetes', cardiopatia: 'Doença do coração', asma_dpoc: 'Asma, bronquite ou DPOC', renal: 'Doença nos rins',
  hepatica: 'Doença no fígado', avc: 'AVC', cancer: 'Câncer (atual ou anterior)', tireoide: 'Tireoide', hiv: 'HIV', depressao_ansiedade: 'Depressão ou ansiedade',
  coagulacao: 'Coagulação / anticoagulante' };
const PV_ROT = { alergias: { sim: 'sim', nao: 'não', nao_sei: 'não sabe' }, gestante: { sim: 'sim', nao: 'não', nao_se_aplica: 'não se aplica' },
  fuma: { nunca: 'nunca fumou', ex: 'ex-fumante', sim: 'fuma' }, alcool: { nao: 'não bebe', social: 'socialmente', frequente: 'com frequência' } };
const pvPodeRevisar = () => ['recepcao', 'farmacia', 'admin'].includes(state.me?.papel);
function pvRespostas(q) {
  const r = q.respostas; if (!r) return '<p class="muted">O paciente ainda não respondeu.</p>';
  const li = (t, v) => (v ? `<p class="small"><b>${t}:</b> ${v}</p>` : '');
  return li('Motivo', esc(r.queixa)) + li('Remédios em uso', r.medicamentos.length ? r.medicamentos.map(esc).join('; ') : 'nenhum')
    + li('Alergia', `${PV_ROT.alergias[r.alergias]}${r.alergias_itens.length ? ': ' + r.alergias_itens.map((a) => `${esc(a.substancia)}${a.reacao ? ` (${esc(a.reacao)})` : ''}`).join('; ') : ''}`)
    + li('Doenças', [...r.doencas.map((d) => PV_DOENCAS[d]), r.outras_doencas].filter(Boolean).map(esc).join('; ')) + li('Cirurgias', esc(r.cirurgias ?? ''))
    + li('Gestante', r.gestante ? PV_ROT.gestante[r.gestante] : '') + li('Cigarro', r.fuma ? PV_ROT.fuma[r.fuma] : '') + li('Álcool', r.alcool ? PV_ROT.alcool[r.alcool] : '')
    + li('Traz exames', r.traz_exames ? 'sim' : '') + li('Observações', esc(r.observacoes ?? ''))
    + `<p class="small muted">Respondido ${q.respondido.via === 'portal' ? 'pelo portal' : 'pela recepção'} (${esc(q.respondido.por)}) em ${new Date(q.respondido.em).toLocaleString('pt-BR', { timeZone: state.tz })}${q.respondido.edicoes ? ` · ${q.respondido.edicoes} correção(ões)` : ''}</p>`;
}
const loadPreVisits = run(async () => {
  if (!$('#pvData').value) $('#pvData').value = new Date().toLocaleDateString('en-CA', { timeZone: state.tz });
  const r = await api('GET', `/pre-visits?data=${$('#pvData').value}${$('#pvSituacao').value ? `&situacao=${$('#pvSituacao').value}` : ''}`);
  const c = r.contagem;
  $('#pvResumo').innerHTML = `<div><b>${c.alerta}</b><span>com alerta</span></div><div><b>${c.respondido}</b><span>a revisar</span></div><div><b>${c.pendente}</b><span>não respondidos</span></div><div><b>${c.revisado}</b><span>revisados</span></div>`;
  const hh = (d) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: state.tz, hour: '2-digit', minute: '2-digit' });
  $('#pvList').innerHTML = r.questionarios.length ? table([
    ['Horário', (x) => `<b>${hh(x.agendamento.inicio)}</b><div class="sub">${esc(x.agendamento.protocolo)}</div>`],
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)} · ${esc(x.agendamento.procedimento)}</div>`],
    ['Questionário', (x) => `${badge(PV_SIT[x.situacao])}${x.situacao !== 'revisado' ? x.conferencia.alertas.map((a) => `<div class="sub" style="color:#b42318">⚠ ${esc(a)}</div>`).join('') : ''}${x.revisao ? `<div class="sub">revisado por ${esc(x.revisao.por)}</div>` : ''}`],
    ['', (x) => `<div class="actions">${x.respostas ? `<button class="sm" data-pv-ver="${x.agendamento.id}">Ver</button>` : ''}${x.situacao === 'respondido' && pvPodeRevisar() ? `<button class="sm" data-pv-rev="${x.agendamento.id}">Revisar</button>` : ''}${x.situacao !== 'revisado' && mdPodeEmitir() && ['agendado', 'confirmado'].includes(x.agendamento.situacao) ? `<button class="sm" data-pv-resp="${x.agendamento.id}">${x.respostas ? 'Corrigir' : 'Responder com o paciente'}</button>` : ''}</div>`],
  ], r.questionarios) : '<p class="muted">Nenhum agendamento para os filtros.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#pvList [${attr}]`).forEach((x) => x.onclick = run(async () => { await fn(x.getAttribute(attr)); }));
  const achar = (id) => r.questionarios.find((y) => y.agendamento.id === id);
  acao('data-pv-ver', async (id) => { const q = achar(id); await ask(`Pré-consulta · ${q.paciente.nome}`, pvRespostas(q) + (q.revisao?.nota ? `<p class="small"><b>Nota da revisão:</b> ${esc(q.revisao.nota)}</p>` : ''), []); });
  acao('data-pv-rev', async (id) => {
    const q = achar(id), novas = q.conferencia.alergias_novas;
    const camposAl = novas.flatMap((a) => [
      { name: `cat_${a.indice}`, label: `${a.substancia}: categoria (deixe "não levar" se não for alergia)`, options: [['', 'Não levar ao prontuário'], ['medicamento', 'Medicamento'], ['alimento', 'Alimento'], ['latex', 'Látex'], ['contraste', 'Contraste'], ['outro', 'Outro']] },
      { name: `grav_${a.indice}`, label: `${a.substancia}: gravidade`, options: [['leve', 'Leve'], ['moderada', 'Moderada'], ['grave', 'Grave'], ['anafilaxia', 'Anafilaxia']] }]);
    const podeNegar = q.respostas.alergias === 'nao' && !q.conferencia.alergias_prontuario.length;
    const f = await ask(`Revisar pré-consulta · ${q.paciente.nome}`, pvRespostas(q)
      + (q.conferencia.alergias_prontuario.length ? `<p class="small"><b>Alergias no prontuário:</b> ${q.conferencia.alergias_prontuario.map((a) => `${esc(a.substancia)} (${esc(a.gravidade)})`).join('; ')}</p>` : '<p class="small"><b>Prontuário:</b> sem alergia registrada.</p>')
      + q.conferencia.alertas.map((a) => `<p class="small" style="color:#b42318">⚠ ${esc(a)}</p>`).join(''), [
      ...camposAl,
      ...(podeNegar ? [{ name: 'nega', label: 'Registrar no prontuário que o paciente nega alergias?', options: [['nao', 'Não'], ['sim', 'Sim, conferido com o paciente']] }] : []),
      { name: 'nota', label: 'Nota da revisão (opcional)' }]);
    if (!f) return;
    const alergias = novas.filter((a) => f[`cat_${a.indice}`]).map((a) => ({ indice: a.indice, categoria: f[`cat_${a.indice}`], gravidade: f[`grav_${a.indice}`] }));
    const out = await api('POST', `/pre-visits/${id}/review`, { alergias, nega_alergias: f.nega === 'sim', nota: f.nota || undefined });
    toast(`Revisado${out.alergias_registradas.length ? `: ${out.alergias_registradas.length} alergia(s) no prontuário` : ''}`); loadPreVisits();
  });
  acao('data-pv-resp', async (id) => {
    const q = achar(id), r0 = q.respostas;
    const f = await ask(`Pré-consulta com o paciente · ${q.paciente.nome}`, '<p class="small">Remédios e alergias: um por linha (alergia: substância - reação).</p>', [
      { name: 'queixa', label: 'Motivo da consulta', type: 'textarea', rows: 3, required: true, value: r0?.queixa ?? '' },
      { name: 'medicamentos', label: 'Remédios em uso', type: 'textarea', rows: 3, value: r0?.medicamentos.join('\n') ?? '' },
      { name: 'alergias', label: 'Tem alergia?', options: [['nao', 'Não'], ['sim', 'Sim'], ['nao_sei', 'Não sabe']], value: r0?.alergias ?? 'nao' },
      { name: 'alergias_itens', label: 'Alergias', type: 'textarea', rows: 2, value: r0?.alergias_itens.map((a) => (a.reacao ? `${a.substancia} - ${a.reacao}` : a.substancia)).join('\n') ?? '' },
      { name: 'doencas', label: 'Doenças', type: 'checks', options: Object.entries(PV_DOENCAS), value: r0?.doencas ?? [] },
      { name: 'cirurgias', label: 'Cirurgias', value: r0?.cirurgias ?? '' },
      { name: 'observacoes', label: 'Observações', value: r0?.observacoes ?? '' }]);
    if (!f) return;
    const linhas = (t) => t.split('\n').map((l) => l.trim()).filter(Boolean);
    await api('PUT', `/pre-visits/${id}`, {
      queixa: f.queixa, medicamentos: linhas(f.medicamentos), alergias: f.alergias, doencas: f.doencas,
      alergias_itens: f.alergias === 'sim' ? linhas(f.alergias_itens).map((l) => { const [s0, ...rs] = l.split(/\s+-\s+|:|;/); return { substancia: s0.trim(), reacao: rs.join(' ').trim() || undefined }; }) : [],
      cirurgias: f.cirurgias || undefined, observacoes: f.observacoes || undefined });
    toast('Questionário registrado'); loadPreVisits();
  });
});
$('#pvRefresh').onclick = () => loadPreVisits();
$('#pvData').onchange = () => loadPreVisits();
$('#pvSituacao').onchange = () => loadPreVisits();

// ------------------------------------------------------------------ painel de chamada (ADR-099)
const QC_SIT = { aguardando: 'aguardando', chamado: 'chamado', em_atendimento: 'em atendimento', concluido: 'concluído', ausente: 'ausente', cancelado: 'cancelado' };
const QC_PRIO = [['', 'Sem prioridade (a idade do cadastro já conta)'], ['gestante', 'Gestante'], ['lactante', 'Lactante'], ['crianca_colo', 'Pessoa com criança de colo'],
  ['deficiencia', 'Pessoa com deficiência (inclui TEA)'], ['obesidade', 'Pessoa obesa']];
const QC_MOTIVO = { idoso_80: '80+', idoso_60: '60+', gestante: 'gestante', lactante: 'lactante', crianca_colo: 'criança de colo', deficiencia: 'PcD', obesidade: 'obesidade' };
const qcPode = () => ['recepcao', 'farmacia', 'admin'].includes(state.me?.papel);
const loadQueue = run(async () => {
  const salas = state.catalog?.salas ?? [];
  const sel = $('#qcSala'), atual = sel.value;
  sel.innerHTML = '<option value="">Todas as salas</option>' + salas.map((x) => `<option value="${x.id}"${x.id === atual ? ' selected' : ''}>${esc(x.nome)}</option>`).join('');
  const r = await api('GET', `/queue${sel.value ? `?sala_id=${sel.value}` : ''}`);
  $('#qcChegada').hidden = !mdPodeEmitir(); $('#qcProximo').hidden = !qcPode();
  const m = r.resumo, min = (v) => (v == null ? '–' : `${v} min`);
  $('#qcResumo').innerHTML = `<div><b>${m.aguardando}</b><span>aguardando</span></div><div><b>${m.chamados}</b><span>chamados</span></div><div><b>${m.em_atendimento}</b><span>em atendimento</span></div><div><b>${m.ausentes}</b><span>ausentes</span></div><div><b>${min(m.espera_media_min)}</b><span>espera média</span></div><div><b>${min(m.espera_maxima_min)}</b><span>maior espera</span></div>`;
  const hh = (d) => new Date(d).toLocaleTimeString('pt-BR', { timeZone: state.tz, hour: '2-digit', minute: '2-digit' });
  $('#qcList').innerHTML = r.senhas.length ? table([
    ['Senha', (x) => `<b style="font-size:1.2em">${esc(x.senha)}</b>${x.motivo_prioridade ? `<div class="sub">prioridade: ${esc(QC_MOTIVO[x.motivo_prioridade])}</div>` : ''}${x.chegada_por === 'portal' ? '<div class="sub">chegou pelo portal</div>' : ''}`],
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)} · ${esc(x.agendamento.protocolo)} · ${hh(x.agendamento.inicio)}</div>`],
    ['Sala', (x) => `${esc(x.chamada?.sala ?? x.sala.nome)}<div class="sub">${esc(x.agendamento.procedimento)}</div>`],
    ['Situação', (x) => `${badge(QC_SIT[x.situacao])}<div class="sub">chegou ${hh(x.chegada_em)}${x.espera_min != null ? ` · espera ${x.espera_min} min` : ''}${x.chamada ? ` · chamado ${x.chamada.vezes}x` : ''}</div>`],
    ['', (x) => !qcPode() ? '' : `<div class="actions">${['aguardando', 'ausente'].includes(x.situacao) ? `<button class="sm" data-qc-ch="${x.id}">Chamar</button>` : ''}${x.situacao === 'chamado' ? `<button class="sm" data-qc-ch="${x.id}">Rechamar</button><button class="sm" data-qc-ini="${x.id}">Iniciar atendimento</button><button class="sm" data-qc-aus="${x.id}">Não apareceu</button>` : ''}${x.situacao === 'ausente' ? `<button class="sm" data-qc-vol="${x.id}">Voltar à fila</button>` : ''}${['aguardando', 'ausente'].includes(x.situacao) && x.motivo_prioridade !== 'idoso_80' && mdPodeEmitir() ? `<button class="sm" data-qc-pr="${x.id}">Prioridade</button>` : ''}${['aguardando', 'chamado', 'ausente'].includes(x.situacao) && mdPodeEmitir() ? `<button class="sm" data-qc-cn="${x.id}">Cancelar</button>` : ''}</div>`],
  ], r.senhas) : '<p class="muted">Nenhuma senha hoje.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#qcList [${attr}]`).forEach((x) => x.onclick = run(async () => { await fn(x.getAttribute(attr)); loadQueue(); }));
  acao('data-qc-ch', async (id) => { const q = await api('POST', `/queue/tickets/${id}/call`, sel.value ? { sala_id: sel.value } : {}); toast(`${q.senha} chamada para ${q.chamada.sala}`); });
  acao('data-qc-ini', (id) => api('POST', `/queue/tickets/${id}/start`, {}));
  acao('data-qc-aus', (id) => api('POST', `/queue/tickets/${id}/absent`, {}));
  acao('data-qc-vol', (id) => api('POST', `/queue/tickets/${id}/requeue`, {}));
  acao('data-qc-cn', async (id) => { const f = await ask('Cancelar senha', '', [{ name: 'motivo', label: 'Motivo', required: true }]); if (f) await api('POST', `/queue/tickets/${id}/cancel`, f); });
  acao('data-qc-pr', async (id) => {
    const f = await ask('Atendimento prioritário', '<p class="small">Lei 10.048/2000. A senha mantém o número e passa à frente de quem não é prioritário.</p>', [{ name: 'prioridade', label: 'Motivo', options: QC_PRIO.slice(1) }]);
    if (f) { const q = await api('POST', `/queue/tickets/${id}/priority`, f); toast(`${q.senha}: prioridade registrada`); }
  });
  if (state.me?.papel === 'admin') {
    const p = await api('GET', '/queue/panels');
    const nomeSala = (id) => salas.find((x) => x.id === id)?.nome ?? id;
    $('#qcPaineis').innerHTML = p.paineis.length ? table([
      ['Painel', (x) => `<b>${esc(x.nome)}</b><div class="sub">${x.salas.length ? x.salas.map((y) => esc(nomeSala(y))).join(', ') : 'todas as salas'} · ${x.mostrar_nome ? 'senha e nome' : 'só a senha'}${x.chegada_pelo_portal ? ' · QR da chegada' : ''}</div>`],
      ['Situação', (x) => x.revogado ? badge('revogado') : badge('ativo')],
      ['', (x) => x.revogado ? '' : `<div class="actions"><button class="sm" data-qc-qr="${x.id}" data-ativo="${x.chegada_pelo_portal ? '1' : ''}">${x.chegada_pelo_portal ? 'Tirar o QR da chegada' : 'Mostrar o QR da chegada'}</button><button class="sm" data-qc-rv="${x.id}">Revogar</button></div>`],
    ], p.paineis) : '<p class="muted">Nenhum painel.</p>';
    document.querySelectorAll('#qcPaineis [data-qc-qr]').forEach((x) => x.onclick = run(async () => {
      await api('POST', `/queue/panels/${x.dataset.qcQr}/self-checkin`, { ativo: !x.dataset.ativo });
      toast(x.dataset.ativo ? 'QR da chegada retirado da TV' : 'A TV passa a mostrar o QR da chegada'); loadQueue();
    }));
    document.querySelectorAll('#qcPaineis [data-qc-rv]').forEach((x) => x.onclick = run(async () => {
      if (!confirm('Revogar o painel? A TV que usa este link para de funcionar.')) return;
      await api('POST', `/queue/panels/${x.dataset.qcRv}/revoke`, {}); loadQueue();
    }));
  }
});
const qcChegada = run(async (protocolo = '') => {
  const f = await ask('Registrar chegada', '<p class="small">Gera a senha do dia para um agendamento de hoje. Idosos (60+ e 80+) entram na prioridade pela data de nascimento do cadastro.</p>', [
    { name: 'protocolo', label: 'Protocolo do agendamento', required: true, value: protocolo },
    { name: 'prioridade', label: 'Atendimento prioritário', options: QC_PRIO }]);
  if (!f) return;
  const q = await api('POST', '/queue/tickets', { protocolo: f.protocolo, prioridade: f.prioridade || undefined });
  toast(`Senha ${q.senha} · ${q.sala.nome}`);
  if (document.querySelector('[data-tab="chamada"].active')) loadQueue();
});
$('#qcRefresh').onclick = () => loadQueue();
$('#qcSala').onchange = () => loadQueue();
$('#qcChegada').onclick = () => qcChegada();
$('#qcProximo').onclick = run(async () => {
  if (!$('#qcSala').value) return toast('Escolha a sala para chamar o próximo');
  const q = await api('POST', '/queue/next', { sala_id: $('#qcSala').value });
  toast(`${q.senha} · ${q.paciente.nome} chamada para ${q.chamada.sala}`); loadQueue();
});
$('#qcNovoPainel').onclick = run(async () => {
  const salas = state.catalog?.salas ?? [];
  const f = await ask('Novo painel de TV', '<p class="small">O link abre na TV sem login e se atualiza sozinho. Copie agora: ele não aparece de novo.</p>', [
    { name: 'nome', label: 'Nome (ex.: TV da recepção, térreo)', required: true },
    { name: 'salas', label: 'Salas (nenhuma marcada = todas)', type: 'checks', options: salas.map((x) => [x.id, x.nome]) },
    { name: 'mostrar_nome', label: 'O que aparece na TV', options: [['nao', 'Só a senha e a sala'], ['sim', 'Senha, sala, primeiro nome e inicial do sobrenome']] },
    { name: 'chegada', label: 'Chegada pelo portal', options: [['nao', 'Não mostrar o QR'], ['sim', 'Mostrar o QR: o paciente lê com o celular e pega a senha']] }]);
  if (!f) return;
  const p = await api('POST', '/queue/panels', { nome: f.nome, salas: f.salas, mostrar_nome: f.mostrar_nome === 'sim', chegada_pelo_portal: f.chegada === 'sim' });
  await ask('Link do painel', `<p class="small">Abra este link no navegador da TV (tela cheia). Ele não aparece de novo.</p><p><code>${esc(p.link)}</code></p>`, []);
  loadQueue();
});

// ------------------------------------------------------------------ diário de sintomas (ADR-105)
const SD_SINT = { nausea: 'Enjoo (náusea)', vomito: 'Vômito', diarreia: 'Diarreia', constipacao: 'Intestino preso', mucosite: 'Feridas na boca', dor: 'Dor', fadiga: 'Cansaço', falta_de_ar: 'Falta de ar', sangramento: 'Sangramento', apetite: 'Falta de apetite' };
const SD_GRAU = [['0', 'Nenhum'], ['1', 'Leve'], ['2', 'Moderado'], ['3', 'Grave']];
const SD_DESF = [['orientado', 'Orientado por telefone'], ['consulta_antecipada', 'Consulta antecipada'], ['pronto_atendimento', 'Encaminhado ao pronto atendimento'], ['internacao', 'Internação'], ['sem_contato', 'Sem contato após tentativas']];
const sdPode = () => ['recepcao', 'farmacia', 'admin'].includes(state.me?.papel);
const loadSymptoms = run(async () => {
  const qs = new URLSearchParams({ situacao: $('#sdSituacao').value });
  if ($('#sdBusca').value.trim()) qs.set('busca', $('#sdBusca').value.trim());
  const r = await api('GET', `/symptom-reports?${qs}`), c = r.contagem;
  $('#sdNovo').hidden = !sdPode();
  $('#sdResumo').innerHTML = `<div><b>${c.urgentes}</b><span>urgentes a tratar</span></div><div><b>${c.abertos}</b><span>alertas a tratar</span></div><div><b>${c.atrasados}</b><span>fora do prazo</span></div><div><b>${c.relatos_24h}</b><span>relatos em 24 h</span></div>`;
  const quando = (d) => new Date(d).toLocaleString('pt-BR', { timeZone: state.tz, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  $('#sdList').innerHTML = r.relatos.length ? table([
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)}${x.paciente.telefone ? ` · ${esc(x.paciente.telefone)}` : ''}</div>`],
    ['Relato', (x) => `${quando(x.relatado_em)} · ${x.canal === 'portal' ? 'portal' : 'telefone'}<div class="sub">${esc([x.temperatura !== null ? `${String(x.temperatura).replace('.', ',')} °C` : '', ...x.itens.filter((i) => i.grau > 0).map((i) => `${i.nome} ${i.grau_nome}`)].filter(Boolean).join(' · ') || 'sem sintomas')}</div>${x.quimio ? `<div class="sub">${x.quimio.dias_depois} dia(s) após a quimio ${esc(x.quimio.protocolo)}</div>` : ''}${x.observacao ? `<div class="sub">"${esc(x.observacao)}"</div>` : ''}`],
    ['Alarme', (x) => x.severidade === 'sem_alarme' ? badge('sem alarme') : `<b style="color:${x.severidade === 'urgente' ? '#b42318' : '#b54708'}">${x.severidade === 'urgente' ? 'URGENTE' : 'moderado'}</b>${x.motivos.map((m) => `<div class="sub">${esc(m)}</div>`).join('')}`],
    ['Contato', (x) => !x.alerta ? '' : x.alerta.contato ? `${badge(SD_DESF.find((d) => d[0] === x.alerta.contato.desfecho)[1])}<div class="sub">${quando(x.alerta.contato.em)} · ${esc(x.alerta.contato.por)}</div><div class="sub">${esc(x.alerta.contato.nota)}</div>`
      : `${badge(x.alerta.situacao === 'atrasado' ? 'fora do prazo' : 'a ligar')}<div class="sub">até ${quando(x.alerta.prazo)}</div>`],
    ['', (x) => x.alerta && !x.alerta.contato && sdPode() ? `<button class="sm" data-sd-ct="${x.id}">Registrar contato</button>` : ''],
  ], r.relatos) : '<p class="muted">Nada aqui.</p>';
  document.querySelectorAll('#sdList [data-sd-ct]').forEach((b) => b.onclick = run(async () => {
    const x = r.relatos.find((y) => y.id === b.dataset.sdCt);
    const f = await ask(`Contato · ${x.paciente.nome}`, `<p class="small">${x.motivos.map(esc).join('<br>')}</p>`, [
      { name: 'desfecho', label: 'Conduta', options: SD_DESF }, { name: 'nota', label: 'O que foi feito e orientado', type: 'textarea', rows: 3, required: true }]);
    if (f) { await api('POST', `/symptom-reports/${x.id}/contact`, f); toast('Contato registrado'); loadSymptoms(); }
  }));
});
$('#sdNovo').onclick = run(async () => {
  const f = await ask('Relato de sintomas por telefone', '<p class="small">As mesmas regras de alarme do portal.</p>', [
    { name: 'prontuario', label: 'Prontuário', required: true },
    { name: 'temperatura', label: 'Temperatura (°C, opcional)' },
    ...Object.entries(SD_SINT).map(([k, v]) => ({ name: k, label: v, options: SD_GRAU })),
    { name: 'observacao', label: 'Observação (opcional)', type: 'textarea', rows: 2 }]);
  if (!f) return;
  const t = f.temperatura.trim().replace(',', '.');
  const out = await api('POST', '/symptom-reports', { prontuario: f.prontuario.trim(), temperatura: t ? Number(t) : undefined, observacao: f.observacao.trim() || undefined,
    itens: Object.keys(SD_SINT).map((k) => ({ sintoma: k, grau: Number(f[k]) })) });
  toast(out.severidade === 'urgente' ? 'Sinal de alarme URGENTE: ligar em até 1 hora' : out.severidade === 'moderado' ? 'Alarme moderado: ligar em até 24 horas' : 'Relato registrado');
  loadSymptoms();
});
$('#sdRefresh').onclick = () => loadSymptoms();
$('#sdSituacao').onchange = () => loadSymptoms();

// ------------------------------------------------------------------ busca ativa de faltosos (ADR-106)
const BF_GRUPO = { quimioterapia: 'Quimioterapia', radioterapia: 'Radioterapia', primeira_consulta: 'Primeira consulta', outros: 'Outros' };
const BF_CANAL = [['telefone', 'Telefone'], ['whatsapp', 'WhatsApp'], ['presencial', 'Presencial']];
const BF_RES = [['sem_resposta', 'Sem resposta'], ['recado', 'Deixou recado'], ['contato', 'Falou com o paciente ou familiar']];
const BF_DESF = [['desistiu', 'Desistiu do tratamento'], ['outro_servico', 'Trata em outro serviço'], ['internado', 'Internado'], ['obito', 'Óbito'], ['sem_contato', 'Sem contato depois das tentativas']];
const BF_SIT = { pendente: 'a contatar', em_contato: 'em contato', remarcado: 'remarcado', encerrado: 'encerrado' };
const bfPode = () => ['recepcao', 'farmacia', 'admin'].includes(state.me?.papel);
const loadNoShows = run(async () => {
  const qs = new URLSearchParams({ situacao: $('#bfSituacao').value });
  if ($('#bfGrupo').value) qs.set('grupo', $('#bfGrupo').value);
  if ($('#bfBusca').value.trim()) qs.set('busca', $('#bfBusca').value.trim());
  const r = await api('GET', `/no-shows?${qs}`), c = r.contagem;
  $('#bfResumo').innerHTML = `<div><b>${c.abertas}</b><span>faltas a contatar</span></div><div><b>${c.alta_prioridade}</b><span>prioridade alta</span></div><div><b>${c.atrasadas}</b><span>fora do prazo</span></div><div><b>${c.taxa_recuperacao_pct ?? '-'}${c.taxa_recuperacao_pct === null ? '' : '%'}</b><span>remarcadas (das que saíram da fila)</span></div>`;
  const dia = (d) => new Date(d).toLocaleString('pt-BR', { timeZone: state.tz, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const nome = (l, k) => (l.find((x) => x[0] === k) || [k, k])[1];
  $('#bfList').innerHTML = r.faltas.length ? table([
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario)}${x.paciente.telefone ? ` · ${esc(x.paciente.telefone)}` : ''}</div>`],
    ['Falta', (x) => `${dia(x.data)} · ${esc(x.procedimento.nome)}<div class="sub">${esc(x.protocolo)}${x.profissional ? ` · ${esc(x.profissional)}` : ''}</div>`],
    ['Grupo', (x) => `${x.prioridade === 'alta' ? '<b style="color:#b42318">' : '<span>'}${esc(BF_GRUPO[x.grupo])}${x.prioridade === 'alta' ? '</b>' : '</span>'}`],
    ['Situação', (x) => `${badge(x.atrasado ? 'fora do prazo' : BF_SIT[x.situacao])}${['pendente', 'em_contato'].includes(x.situacao) ? `<div class="sub">1º contato até ${dia(x.prazo_contato)}</div>` : ''}${x.remarcado ? `<div class="sub">${esc(x.remarcado.protocolo)} · ${dia(x.remarcado.inicio)}</div>` : ''}${x.desfecho ? `<div class="sub">${esc(nome(BF_DESF, x.desfecho.tipo))} · ${esc(x.desfecho.por)}</div><div class="sub">${esc(x.desfecho.nota)}</div>${x.agendamentos_futuros ? `<div class="sub" style="color:#b54708">${x.agendamentos_futuros} agendamento(s) futuro(s): revise a agenda</div>` : ''}` : ''}`],
    ['Tentativas', (x) => x.tentativas.map((t) => `<div class="sub">${dia(t.em)} · ${esc(nome(BF_CANAL, t.canal))}: ${esc(nome(BF_RES, t.resultado))}${t.nota ? ` · ${esc(t.nota)}` : ''}</div>`).join('') || '<span class="sub">nenhuma</span>'],
    ['', (x) => bfPode() && ['pendente', 'em_contato'].includes(x.situacao) ? `<button class="sm" data-bf-t="${x.id}">Tentativa</button> <button class="sm" data-bf-d="${x.id}">Encerrar</button>` : ''],
  ], r.faltas) : '<p class="muted">Nada aqui.</p>';
  const achar = (id) => r.faltas.find((y) => y.id === id);
  document.querySelectorAll('#bfList [data-bf-t]').forEach((b) => b.onclick = run(async () => {
    const x = achar(b.dataset.bfT);
    const f = await ask(`Tentativa de contato · ${x.paciente.nome}`, `<p class="small">Se o paciente quiser remarcar, marque pela agenda: a falta sai da fila sozinha.</p>`, [
      { name: 'canal', label: 'Canal', options: BF_CANAL }, { name: 'resultado', label: 'Resultado', options: BF_RES },
      { name: 'nota', label: 'Observação (opcional)', type: 'textarea', rows: 2 }]);
    if (f) { await api('POST', `/no-shows/${x.id}/attempts`, { canal: f.canal, resultado: f.resultado, nota: f.nota.trim() || undefined }); toast('Tentativa registrada'); loadNoShows(); }
  }));
  document.querySelectorAll('#bfList [data-bf-d]').forEach((b) => b.onclick = run(async () => {
    const x = achar(b.dataset.bfD);
    const f = await ask(`Encerrar busca ativa · ${x.paciente.nome}`, `<p class="small">${x.tentativas.length} tentativa(s) registrada(s). O desfecho não altera o cadastro do paciente nem a agenda.</p>`, [
      { name: 'desfecho', label: 'Desfecho', options: BF_DESF }, { name: 'nota', label: 'Detalhes', type: 'textarea', rows: 3, required: true }]);
    if (f) { await api('POST', `/no-shows/${x.id}/outcome`, f); toast('Busca ativa encerrada'); loadNoShows(); }
  }));
});
$('#bfRefresh').onclick = () => loadNoShows();
$('#bfSituacao').onchange = () => loadNoShows();
$('#bfGrupo').onchange = () => loadNoShows();

// ------------------------------------------------------------------ retorno programado (ADR-098)
const RP_SIT = { pendente: 'pendente', atrasado: 'atrasado', agendado: 'agendado', realizado: 'realizado', cancelado: 'cancelado' };
const loadFollowUps = run(async () => {
  const b = $('#rpBusca').value.trim(), sit = $('#rpSituacao').value;
  const r = await api('GET', `/follow-ups?${sit ? `situacao=${sit}&` : ''}${b ? `busca=${encodeURIComponent(b)}` : ''}`);
  const podeEditar = mdPodeEmitir();
  $('#rpNovo').hidden = !podeEditar;
  const c = r.contagem;
  $('#rpResumo').innerHTML = `<div><b>${c.atrasado}</b><span>atrasados</span></div><div><b>${c.proximos_7_dias}</b><span>vencem em 7 dias</span></div><div><b>${c.pendente}</b><span>pendentes</span></div><div><b>${c.agendado}</b><span>agendados</span></div>`;
  $('#rpList').innerHTML = r.retornos.length ? table([
    ['Paciente', (x) => `<b>${esc(x.paciente.nome)}</b><div class="sub">${esc(x.paciente.prontuario)}${x.paciente.tem_whatsapp ? '' : ' · sem WhatsApp'}</div>`],
    ['Retorno', (x) => `${esc(x.procedimento.nome)}<div class="sub">${x.profissional ? esc(x.profissional.nome) : 'qualquer profissional'} · origem ${esc(x.origem.protocolo)} (${diaBR(x.origem.data)})</div>${x.observacao ? `<div class="sub">${esc(x.observacao)}</div>` : ''}`],
    ['Data prevista', (x) => `${diaBR(x.data_prevista)}<div class="sub">tolerância ${x.tolerancia_dias} dia(s)${x.situacao === 'pendente' ? ` · ${x.dias_para_data > 0 ? `em ${x.dias_para_data} dia(s)` : x.dias_para_data === 0 ? 'hoje' : `há ${-x.dias_para_data} dia(s)`}` : ''}</div>`],
    ['Situação', (x) => `${badge(RP_SIT[x.situacao])}${x.agendamento ? `<div class="sub">${esc(x.agendamento.protocolo)} · ${new Date(x.agendamento.inicio).toLocaleString('pt-BR', { timeZone: state.tz, dateStyle: 'short', timeStyle: 'short' })}</div>` : ''}`
      + `${x.avisar ? (x.busca_ativa_em ? '<div class="sub">busca ativa enviada</div>' : x.avisado_em ? '<div class="sub">aviso enviado</div>' : '') : '<div class="sub">sem aviso automático</div>'}${x.cancelamento ? `<div class="sub">${esc(x.cancelamento.motivo)}</div>` : ''}`],
    ['', (x) => podeEditar && ['pendente', 'atrasado', 'agendado'].includes(x.situacao)
      ? `<div class="actions"><button class="sm" data-rp-ed="${x.id}">Reprogramar</button><button class="sm" data-rp-cn="${x.id}">Cancelar</button></div>` : ''],
  ], r.retornos) : '<p class="muted">Nenhum retorno.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#rpList [${attr}]`).forEach((x) => x.onclick = run(async () => { await fn(x.getAttribute(attr)); }));
  acao('data-rp-ed', async (id) => {
    const x = r.retornos.find((y) => y.id === id);
    const f = await ask('Reprogramar retorno', `<p class="small">${esc(x.paciente.nome)} · ${esc(x.procedimento.nome)}. Uma nova data ou tolerância faz os avisos pelo WhatsApp saírem de novo.</p>`, [
      { name: 'data', label: 'Data prevista', type: 'date', required: true, value: x.data_prevista },
      { name: 'tolerancia_dias', label: 'Tolerância (dias)', type: 'number', required: true, value: x.tolerancia_dias },
      { name: 'avisar', label: 'Aviso automático pelo WhatsApp', options: [['sim', 'Sim'], ['nao', 'Não']], value: x.avisar ? 'sim' : 'nao' },
      { name: 'observacao', label: 'Observação interna', value: x.observacao ?? '' }]);
    if (!f) return;
    await api('PATCH', `/follow-ups/${id}`, { data: f.data, tolerancia_dias: Number(f.tolerancia_dias), avisar: f.avisar === 'sim', observacao: f.observacao || null });
    toast('Retorno reprogramado'); loadFollowUps();
  });
  acao('data-rp-cn', async (id) => {
    const x = r.retornos.find((y) => y.id === id);
    const f = await ask('Cancelar retorno', `<p class="small">${esc(x.paciente.nome)} · ${esc(x.procedimento.nome)}, previsto para ${diaBR(x.data_prevista)}. Os avisos pelo WhatsApp param.</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/follow-ups/${id}/cancel`, f); toast('Retorno cancelado'); loadFollowUps(); }
  });
});
$('#rpRefresh').onclick = () => loadFollowUps();
$('#rpSituacao').onchange = () => loadFollowUps();
$('#rpBusca').onkeydown = (e) => { if (e.key === 'Enter') loadFollowUps(); };
$('#rpNovo').onclick = run(async () => {
  const f = await ask('Registrar retorno', `<p class="small">Do atendimento em andamento ou realizado (até 30 dias depois). Por padrão o retorno é o mesmo procedimento com o mesmo profissional.
    O paciente recebe um aviso pelo WhatsApp alguns dias antes da data e outro se passar da tolerância sem agendar.</p>`, [
    { name: 'protocolo', label: 'Protocolo do atendimento', required: true, value: $('#rpBusca').value.trim() },
    { name: 'dias', label: 'Retorno em (dias)', type: 'number', required: true, value: 30 },
    { name: 'tolerancia_dias', label: 'Tolerância (dias)', type: 'number', required: true, value: 7 },
    { name: 'profissional', label: 'Profissional', options: [['mesmo', 'O mesmo do atendimento'], ['qualquer', 'Qualquer profissional']] },
    { name: 'avisar', label: 'Aviso automático pelo WhatsApp', options: [['sim', 'Sim'], ['nao', 'Não']] },
    { name: 'observacao', label: 'Observação interna (opcional)' }]);
  if (!f) return;
  const r = await api('POST', '/follow-ups', { protocolo: f.protocolo, dias: Number(f.dias), tolerancia_dias: Number(f.tolerancia_dias),
    ...(f.profissional === 'qualquer' ? { profissional_id: null } : {}), avisar: f.avisar === 'sim', observacao: f.observacao || undefined });
  toast(`Retorno registrado para ${diaBR(r.data_prevista)}`); (r.avisos ?? []).forEach((a) => toast(a));
  $('#rpBusca').value = r.paciente.prontuario; $('#rpSituacao').value = ''; loadFollowUps();
});

// ------------------------------------------------------------------ orçamento particular (ADR-094)
const OP_SIT = { aberto: 'aberto', aceito: 'aceito', recusado: 'recusado', cancelado: 'cancelado', vencido: 'vencido', bloqueado: 'bloqueado' };
const OP_EXEC = { a_agendar: 'a agendar', parcial: 'agendado em parte', agendado: 'agendado' };
async function opMostrarLink(d, titulo) {
  await ask(titulo, `<p class="small">${esc(d.codigo)} · ${esc(d.paciente.nome)} · ${brl(d.total)} · válido até ${diaBR(d.validade)}</p>
    <p class="small">${d.link_enviado ? '✅ Link enviado ao paciente pelo WhatsApp.' : 'O link <b>não</b> foi enviado pelo WhatsApp: copie e envie, ou abra num tablet na recepção.'}</p>
    <p><input id="opLinkPac" readonly value="${esc(d.link)}" style="width:100%"></p><p><button type="button" id="opCopiar" class="sm">Copiar link</button></p>
    ${(d.avisos ?? []).map((a) => `<p class="small warn">⚠ ${esc(a)}</p>`).join('')}`);
}
const opFecha = () => new Promise((ok) => { if (!$('#modal').open) return ok(); $('#modal').addEventListener('close', () => setTimeout(ok, 0), { once: true }); $('#modal').close(); });
const loadQuotes = run(async () => {
  const pr = $('#opBusca').value.trim();
  const r = await api('GET', `/quotes?situacao=${$('#opSit').value}${pr ? `&prontuario=${encodeURIComponent(pr)}` : ''}`);
  const s = r.resumo;
  $('#opResumo').innerHTML = `<div><b>${s.abertos}</b>em aberto (${brl(s.valor_aberto)})</div><div><b>${s.aceitos_no_mes}</b>aceito(s) no mês (${brl(s.valor_aceito_no_mes)})</div>
    <div><b>${s.recusados_no_mes}</b>recusado(s) no mês</div><div><b>${s.conversao_do_mes === null ? '—' : `${String(s.conversao_do_mes).replace('.', ',')}%`}</b>conversão dos criados no mês</div>`;
  $('#opList').innerHTML = r.orcamentos.length ? table([
    ['Orçamento', (o) => `<b>${esc(o.codigo)}</b><div class="sub">${new Date(o.criado_em).toLocaleDateString('pt-BR', { timeZone: state.tz })} · ${esc(o.criado_por)}</div>`],
    ['Paciente', (o) => `${esc(o.paciente.nome)}<div class="sub">${esc(o.paciente.prontuario)}</div>`],
    ['Total', (o) => `<b>${brl(o.total)}</b>${o.desconto ? `<div class="sub">desconto ${brl(o.desconto)}</div>` : ''}`],
    ['Situação', (o) => `${badge(OP_SIT[o.situacao])}${o.execucao ? `<div class="sub">${OP_EXEC[o.execucao]}</div>` : ''}${o.situacao === 'aberto' ? `<div class="sub">${o.visto_em ? 'aberto pelo paciente' : 'ainda não aberto'} · válido até ${diaBR(o.validade)}</div>` : ''}
      ${o.recusa?.motivo ? `<div class="sub">${esc(o.recusa.motivo)}</div>` : ''}${o.cancelamento ? `<div class="sub">${esc(o.cancelamento.motivo)}</div>` : ''}`],
    ['', (o) => `<div class="actions"><button class="sm" data-op-ver="${o.id}">Ver</button>${['aberto', 'bloqueado'].includes(o.situacao) ? `<button class="sm" data-op-lk="${o.id}">Novo link</button>` : ''}${
      ['aberto', 'aceito', 'vencido', 'bloqueado'].includes(o.situacao) ? `<button class="sm" data-op-cn="${o.id}">Cancelar</button>` : ''}</div>`],
  ], r.orcamentos) : '<p class="muted">Nenhum orçamento.</p>';
  const acao = (attr, fn) => document.querySelectorAll(`#opList [${attr}]`).forEach((b) => b.onclick = run(async () => { await fn(b.getAttribute(attr)); }));
  acao('data-op-ver', (id) => opVer(id));
  acao('data-op-lk', async (id) => {
    if (!(await ask('Gerar novo link', '<p class="small">O link anterior deixa de funcionar e as tentativas erradas são zeradas. A validade do orçamento não muda.</p>'))) return;
    const d = await api('POST', `/quotes/${id}/link`); await opFecha(); await opMostrarLink(d, 'Novo link do orçamento'); loadQuotes();
  });
  acao('data-op-cn', async (id) => {
    const o = r.orcamentos.find((x) => x.id === id);
    const f = await ask('Cancelar orçamento', `<p class="small">${esc(o.codigo)} · ${esc(o.paciente.nome)} · ${brl(o.total)}</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (f) { await api('POST', `/quotes/${id}/cancel`, f); toast('Orçamento cancelado'); loadQuotes(); }
  });
});
async function opVer(id) {
  const o = await api('GET', `/quotes/${id}`);
  const aceito = o.situacao === 'aceito';
  await ask(`${o.codigo} · ${o.paciente.nome}`, `<p class="small">${badge(OP_SIT[o.situacao])} ${o.execucao ? `· ${OP_EXEC[o.execucao]}` : ''} · válido até ${diaBR(o.validade)} · preço vale para atendimentos até ${diaBR(o.executar_ate)}</p>
    ${table([['Item', (i) => `${esc(i.descricao)}${i.procedimento_id ? '' : '<div class="sub">item livre (rateado nos procedimentos)</div>'}`], ['Qtd.', (i) => i.quantidade],
      ['Valor', (i) => `${brl(i.valor)}<div class="sub">${brl(i.valor_unitario)} cada</div>`], ['Parte do total', (i) => (i.parte_do_total === null ? '—' : brl(i.parte_do_total))],
      ['Agendamentos', (i) => (i.procedimento_id ? `${i.agendamentos.map((a) => `<div>${esc(a.protocolo)} · ${diaBR(a.data)} · ${brl(a.parte)} ${aceito ? `<button type="button" class="sm" data-op-un="${a.id}">Desvincular</button>` : ''}</div>`).join('')}${
        aceito && i.a_agendar > 0 ? `<button type="button" class="sm" data-op-vi="${i.id}">Vincular agendamento (${i.a_agendar})</button>` : ''}` : '')]], o.itens)}
    <p class="small">Subtotal ${brl(o.subtotal)}${o.desconto ? ` · desconto ${brl(o.desconto)} (${esc(o.motivo_desconto)})` : ''} · <b>total ${brl(o.total)}</b>${o.condicoes ? ` · ${esc(o.condicoes)}` : ''}</p>
    ${o.aceite ? `<p class="small">Aceito por <b>${esc(o.aceite.nome)}</b> em ${new Date(o.aceite.em).toLocaleString('pt-BR', { timeZone: state.tz })} · IP ${esc(o.aceite.ip ?? '—')}</p><p class="small muted">Navegador: ${esc(o.aceite.navegador ?? '—')}<br>SHA-256 do aceite: <code>${esc(o.aceite.hash)}</code></p>` : ''}
    <p class="small muted">SHA-256 do orçamento: <code>${esc(o.hash)}</code></p>`);
}
document.addEventListener('click', (ev) => {
  const t = ev.target;
  if (t?.id === 'opCopiar') navigator.clipboard?.writeText($('#opLinkPac').value).then(() => toast('Link copiado'));
  if (t?.dataset?.opVi || t?.dataset?.opUn) run(async () => {
    const vi = t.dataset.opVi, un = t.dataset.opUn;
    await opFecha();
    const f = vi ? await ask('Vincular agendamento', '<p class="small">Agendamento do mesmo paciente e procedimento, particular e em aberto. A conta passa a ser a parte do orçamento.</p>', [{ name: 'protocolo', label: 'Protocolo do agendamento', required: true }])
                 : await ask('Desvincular agendamento', '<p class="small">A conta volta ao valor anterior.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return loadQuotes();
    const o = vi ? await api('POST', `/quotes/items/${vi}/link`, f) : await api('POST', `/quotes/links/${un}/unlink`, f);
    toast(vi ? 'Agendamento vinculado' : 'Agendamento desvinculado'); loadQuotes(); await opVer(o.id);
  })();
});
$('#opRefresh').onclick = () => loadQuotes();
$('#opSit').onchange = () => loadQuotes();
$('#opBusca').onkeydown = (e) => { if (e.key === 'Enter') loadQuotes(); };
$('#opNovo').onclick = run(async () => {
  const f = await ask('Novo orçamento', `<p class="small">Um item por linha: <code>código do procedimento; quantidade; valor unitário</code> (sem valor, usa o preço particular do cadastro) ou <code>descrição; quantidade; valor</code> para material, diária ou taxa.<br>Desconto acima de ${state.me?.papel === 'admin' ? '20% permitido (admin)' : '20% só pelo administrador'}.</p>`, [
    { name: 'prontuario', label: 'Prontuário do paciente', value: $('#opBusca').value.trim(), required: true },
    { name: 'itens', label: 'Itens', type: 'textarea', rows: 6, required: true, placeholder: 'ONC-CONS; 2; 500,00\nMaterial descartável; 1; 200,00' },
    { name: 'desconto', label: 'Desconto (R$ ou %; ex.: 150,00 ou 10%)' }, { name: 'motivo', label: 'Motivo do desconto' },
    { name: 'validade_dias', label: 'Validade (dias)', type: 'number', step: '1', value: 15, required: true },
    { name: 'condicoes', label: 'Condições de pagamento (opcional)' }, { name: 'observacao', label: 'Observação para o paciente (opcional)', type: 'textarea', rows: 2 },
    { name: 'enviar', label: 'Enviar o link pelo WhatsApp', options: [['sim', 'Sim'], ['nao', 'Não (copio o link)']] }]);
  if (!f) return;
  const num = (v) => Number(String(v).replace(/\./g, '').replace(',', '.'));
  const procs = state.catalog.procedimentos;
  const itens = f.itens.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [a, q, v] = l.split(';').map((x) => (x ?? '').trim());
    const p = procs.find((x) => x.codigo.toLowerCase() === a.toLowerCase());
    const quantidade = q ? Math.max(1, parseInt(q, 10) || 1) : 1, valor_unitario = v ? num(v) : undefined;
    return p ? { procedimento_id: p.id, quantidade, valor_unitario } : { descricao: a, quantidade, valor_unitario };
  });
  const d = f.desconto.trim();
  const desconto = d ? { ...(d.endsWith('%') ? { percentual: num(d.slice(0, -1)) } : { valor: num(d) }), motivo: f.motivo } : undefined;
  const o = await api('POST', '/quotes', { prontuario: f.prontuario, itens, desconto, validade_dias: Number(f.validade_dias), condicoes: f.condicoes || undefined,
                                           observacao: f.observacao || undefined, enviar_link: f.enviar === 'sim' });
  await opFecha(); await opMostrarLink(o, `Orçamento ${o.codigo} criado · ${brl(o.total)}`); loadQuotes();
});

// ------------------------------------------------------------------ comissões de equipe e parceiros (ADR-093)
const CO_SIT = { a_pagar: 'a pagar', paga: 'paga', cancelada: 'cancelada', titulo_cancelado: 'título cancelado', a_lancar_na_folha: 'a lançar na folha', lancada_na_folha: 'lançada na folha' };
const CO_TIPO = { funcionario: 'Funcionário', parceiro: 'Parceiro' };
let coCache = null;
const loadCommissions = run(async () => {
  if (!$('#coComp').value) $('#coComp').value = today().slice(0, 7);
  const comp = $('#coComp').value, fat = isFat(), admin = state.me?.papel === 'admin';
  const [a, m] = comp.split('-').map(Number), fim = new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);
  const [ag, at, pv, ap] = await Promise.all([api('GET', '/comissoes/comissionados'), api('GET', `/comissoes/atribuicoes?de=${comp}-01&ate=${fim}`),
    fat ? api('GET', `/comissoes/previa?competencia=${comp}`) : null, fat ? api('GET', `/comissoes/apuracoes?competencia=${comp}`) : null]);
  coCache = { ag, at, pv, ap };
  if (fat) {
    const fechadas = ap.apuracoes.filter((x) => x.situacao !== 'cancelada');
    $('#coResumo').innerHTML = `<div><b>${brl(pv.total)}</b>a apurar (${pv.comissionados.filter((p) => !p.apuracao_do_mes).length} comissionado(s))</div>
      <div><b>${brl(fechadas.reduce((s, x) => s + x.total, 0))}</b>apurado no mês (${fechadas.length})</div>
      <div class="${pv.sem_regra.length ? 'err' : ''}"><b>${pv.sem_regra.length}</b>venda(s) sem regra</div>
      <div class="${fechadas.some((x) => x.situacao === 'a_lancar_na_folha') ? 'err' : ''}"><b>${fechadas.filter((x) => x.situacao === 'a_lancar_na_folha').length}</b>a lançar na folha</div>`;
    $('#coPrevia').innerHTML = pv.comissionados.length ? table([
      ['Comissionado', (p) => `<b>${esc(p.comissionado)}</b><div class="sub">${CO_TIPO[p.tipo]} · ${p.destino === 'folha' ? 'folha' : 'contas a pagar'}${p.apuracao_do_mes ? ` · já apurado: ${brl(p.apuracao_do_mes.total)}, o restante entra no próximo` : ''}</div>`],
      ['Vendas', (p) => p.vendas], ['Recebido', (p) => brl(p.recebido)], ['Comissão', (p) => `<b>${brl(p.total)}</b>`],
      ['', (p) => `<button class="sm" data-co-ver="${p.comissionado_id}">Ver itens</button>`],
    ], pv.comissionados) : '<p class="muted">Nada a apurar na competência.</p>';
    $('#coSemRegra').innerHTML = pv.sem_regra.length ? `<details><summary class="small">${pv.sem_regra.length} venda(s) paga(s) atribuída(s) sem regra que as cubra</summary>${table([
      ['Data', (c) => diaBR(c.data)], ['Comissionado', (c) => esc(c.comissionado)], ['Atendimento', (c) => esc(c.protocolo)], ['Procedimento', (c) => esc(c.procedimento)]], pv.sem_regra)}</details>` : '';
    $('#coApuracoes').innerHTML = ap.apuracoes.length ? table([
      ['Comissionado', (x) => `<b>${esc(x.comissionado)}</b><div class="sub">${CO_TIPO[x.tipo]}</div>`], ['Vendas', (x) => x.vendas], ['Total', (x) => `<b>${brl(x.total)}</b>`],
      ['Destino', (x) => (x.destino === 'folha' ? 'Folha' : `Contas a pagar<div class="sub">vence ${diaBR(x.vencimento)}</div>`)],
      ['Situação', (x) => `${badge(CO_SIT[x.situacao])}${x.titulo?.pago_em ? `<div class="sub">paga em ${diaBR(x.titulo.pago_em)}</div>` : ''}${x.motivo_cancelamento ? `<div class="sub">${esc(x.motivo_cancelamento)}</div>` : ''}`],
      ['', (x) => `<div class="actions"><button class="sm" data-co-ext="${x.id}">Extrato</button>${x.situacao === 'a_lancar_na_folha' ? `<button class="sm" data-co-fol="${x.id}">Lançada na folha</button>` : ''}${
        admin && ['a_pagar', 'a_lancar_na_folha', 'titulo_cancelado'].includes(x.situacao) ? `<button class="sm" data-co-can="${x.id}">Cancelar</button>` : ''}</div>`],
    ], ap.apuracoes) : '<p class="muted">Nenhuma apuração na competência.</p>';
  }
  $('#coAtrib').innerHTML = at.atribuicoes.length ? table([
    ['Data', (t) => diaBR(t.data)], ['Atendimento', (t) => `${esc(t.protocolo)} · ${esc(t.paciente)}<div class="sub">${esc(t.procedimento)}</div>`],
    ['Valor', (t) => `${brl(t.valor)}<div class="sub">${t.conta_paga ? 'pago' : 'não pago'}</div>`],
    ['Comissionado', (t) => `${esc(t.comissionado)}<div class="sub">${t.origem === 'indicacao' ? 'indicação' : 'venda'} · por ${esc(t.por)}${t.observacao ? ` · ${esc(t.observacao)}` : ''}</div>`],
    ['', (t) => (t.apurada ? '<span class="muted small">apurada</span>' : `<button class="sm" data-co-rm="${t.id}">Remover</button>`)],
  ], at.atribuicoes) : '<p class="muted">Nenhum atendimento atribuído no mês.</p>';
  $('#coLista').innerHTML = ag.comissionados.length ? table([
    ['Comissionado', (c) => `<b>${esc(c.nome)}</b>${c.ativo ? '' : ' <span class="muted">(inativo)</span>'}<div class="sub">${CO_TIPO[c.tipo]}${c.codigo_indicacao ? ` · código ${esc(c.codigo_indicacao)}` : ''}${c.fornecedor ? ` · ${esc(c.fornecedor.nome)}` : ''}</div>`],
    ['Regras', (c) => c.regras.filter((r) => r.ativa).map((r) => `<div>${esc(r.descricao)} <span class="muted small">desde ${diaBR(r.vigencia)}</span>${admin ? ` <button class="sm" data-co-enc="${r.id}">Encerrar</button>` : ''}</div>`).join('') || '<span class="muted">sem regra</span>'],
    ['Atendimentos', (c) => c.contas_atribuidas],
    ['', (c) => (admin ? `<div class="actions"><button class="sm" data-co-ed="${c.id}">Editar</button><button class="sm" data-co-at="${c.id}">${c.ativo ? 'Desativar' : 'Ativar'}</button></div>` : '')],
  ], ag.comissionados) : `<p class="muted">Nenhum comissionado${admin ? ': cadastre em “Novo comissionado”' : ''}.</p>`;

  const acao = (attr, fn) => document.querySelectorAll(`#tab-comissoes [${attr}]`).forEach((b) => b.onclick = run(async () => { if (await fn(b.getAttribute(attr))) loadCommissions(); }));
  const itensHtml = (its) => table([['Data', (i) => diaBR(i.data)], ['Atendimento', (i) => `${esc(i.protocolo)}<div class="sub">${esc(i.paciente)}</div>`], ['Procedimento', (i) => esc(i.procedimento)],
    ['Recebido', (i) => `${brl(i.base_valor)}${i.estorno ? '<div class="sub">estorno</div>' : ''}`], ['Regra', (i) => esc(i.regra)], ['Comissão', (i) => `<b>${brl(i.valor)}</b>`]], its);
  acao('data-co-ver', async (id) => {
    const p = coCache.pv.comissionados.find((x) => x.comissionado_id === id);
    await ask(`${p.comissionado} · ${mmaaBR(comp)}`, `<p class="muted">${p.vendas} item(ns) · ${brl(p.total)}</p>${itensHtml(p.itens)}`); return false;
  });
  acao('data-co-ext', async (id) => {
    const x = await api('GET', `/comissoes/apuracoes/${id}`);
    await ask(`Extrato · ${x.comissionado} · ${mmaaBR(x.competencia)}`, `<p class="muted">${brl(x.total)} · ${x.destino === 'folha' ? 'folha' : `vence ${diaBR(x.vencimento)}`} · ${esc(CO_SIT[x.situacao])} · apurado por ${esc(x.apurada_por)}</p>${itensHtml(x.itens)}`); return false;
  });
  acao('data-co-fol', async (id) => {
    const x = coCache.ap.apuracoes.find((y) => y.id === id);
    if (!await ask('Lançada na folha', `<p>${esc(x.comissionado)} · ${brl(x.total)}: confirme que a comissão foi lançada na folha de pagamento. Depois disso a apuração não pode ser cancelada.</p>`, [])) return false;
    await api('POST', `/comissoes/apuracoes/${id}/folha`, {}); toast('Marcada como lançada na folha'); return true;
  });
  acao('data-co-can', async (id) => {
    const x = coCache.ap.apuracoes.find((y) => y.id === id);
    const f = await ask('Cancelar apuração', `<p class="muted">${esc(x.comissionado)} · ${brl(x.total)}. O título em aberto é cancelado e os atendimentos voltam para a próxima apuração.</p>`, [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return false;
    await api('POST', `/comissoes/apuracoes/${id}/cancel`, f); toast('Apuração cancelada'); return true;
  });
  acao('data-co-rm', async (id) => {
    const f = await ask('Remover atribuição', '<p class="muted small">O atendimento fica sem comissionado (pode ser atribuído a outro).</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return false;
    await api('POST', `/comissoes/atribuicoes/${id}/remover`, f); toast('Atribuição removida'); return true;
  });
  acao('data-co-enc', async (id) => {
    const f = await ask('Encerrar regra', '<p class="muted small">Apurações já feitas não mudam.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return false;
    await api('POST', `/comissoes/regras/${id}/encerrar`, f); toast('Regra encerrada'); return true;
  });
  acao('data-co-ed', async (id) => coForm(coCache.ag.comissionados.find((c) => c.id === id)));
  acao('data-co-at', async (id) => {
    const c = coCache.ag.comissionados.find((x) => x.id === id);
    await api('PATCH', `/comissoes/comissionados/${id}`, { ativo: !c.ativo }); toast(c.ativo ? 'Comissionado desativado' : 'Comissionado ativado'); return true;
  });
});
async function coForm(c) {
  const { fornecedores } = await api('GET', '/suppliers').catch(() => ({ fornecedores: [] }));
  const campos = [{ name: 'nome', label: 'Nome', value: c?.nome ?? '', required: true }];
  if (!c) campos.push({ name: 'tipo', label: 'Tipo', options: [['parceiro', 'Parceiro (empresa, corretora, agência; não médico)'], ['funcionario', 'Funcionário (recepção, comercial)']] });
  campos.push({ name: 'codigo_indicacao', label: 'Código de indicação (parceiro; letras e números)', value: c?.codigo_indicacao ?? '' });
  if (!c || c.tipo === 'parceiro') campos.push({ name: 'fornecedor_id', label: 'Fornecedor do título (parceiro PJ)', options: [['', '(nenhum)'], ...(fornecedores ?? []).filter((x) => x.ativo).map((x) => [x.id, x.nome])], value: c?.fornecedor?.id ?? '' });
  campos.push({ name: 'observacao', label: 'Observação (opcional)', value: c?.observacao ?? '' });
  const f = await ask(c ? `Editar ${c.nome}` : 'Novo comissionado', '<p class="muted small">Médico não é comissionado por encaminhar paciente (Código de Ética Médica).</p>', campos);
  if (!f) return false;
  if (c) await api('PATCH', `/comissoes/comissionados/${c.id}`, { nome: f.nome, codigo_indicacao: f.codigo_indicacao || null, observacao: f.observacao || null,
                                                                   ...(c.tipo === 'parceiro' ? { fornecedor_id: f.fornecedor_id || null } : {}) });
  else await api('POST', '/comissoes/comissionados', { nome: f.nome, tipo: f.tipo, codigo_indicacao: f.codigo_indicacao || undefined,
                                                         fornecedor_id: f.tipo === 'parceiro' && f.fornecedor_id ? f.fornecedor_id : undefined, observacao: f.observacao || undefined });
  toast(c ? 'Comissionado alterado' : 'Comissionado cadastrado'); return true;
}
$('#coRefresh').onclick = () => loadCommissions();
$('#coComp').onchange = () => loadCommissions();
$('#coNovo').onclick = run(async () => { if (await coForm(null)) loadCommissions(); });
$('#coNovaRegra').onclick = run(async () => {
  const { comissionados } = coCache?.ag ?? await api('GET', '/comissoes/comissionados');
  const ativos = comissionados.filter((c) => c.ativo);
  if (!ativos.length) return toast('Cadastre um comissionado antes', 'err');
  const f = await ask('Nova regra de comissão', '<p class="muted">Vale a regra do procedimento e, sem ela, a geral; entre iguais, a de vigência mais recente até a data do atendimento.</p>', [
    { name: 'comissionado_id', label: 'Comissionado', options: ativos.map((c) => [c.id, c.nome]) },
    { name: 'procedimento_id', label: 'Procedimento', options: [['', '(todos)'], ...state.catalog.procedimentos.map((p) => [p.id, `${p.nome} (${p.codigo})`])] },
    { name: 'tipo', label: 'Regra', options: [['percentual', '% do valor recebido (até 50%)'], ['fixo', 'Valor fixo por venda paga']] },
    { name: 'valor', label: 'Percentual ou valor (R$)', type: 'number', step: '0.01', required: true },
    { name: 'vigencia', label: 'Vigência a partir de', type: 'date', value: `${today().slice(0, 7)}-01`, required: true },
    { name: 'observacao', label: 'Observação (opcional)' }]);
  if (!f) return;
  await api('POST', '/comissoes/regras', { comissionado_id: f.comissionado_id, procedimento_id: f.procedimento_id || undefined, tipo: f.tipo,
    valor: Number(String(f.valor).replace(',', '.')), vigencia: f.vigencia, observacao: f.observacao || undefined });
  toast('Regra cadastrada'); loadCommissions();
});
$('#coAtribuir').onclick = run(async () => {
  const { comissionados } = coCache?.ag ?? await api('GET', '/comissoes/comissionados');
  const ativos = comissionados.filter((c) => c.ativo);
  if (!ativos.length) return toast('Nenhum comissionado ativo: peça ao admin para cadastrar', 'err');
  const f = await ask('Atribuir atendimento', '<p class="muted small">Só atendimento particular. Um atendimento tem um comissionado.</p>', [
    { name: 'protocolo', label: 'Protocolo do atendimento', required: true },
    { name: 'comissionado_id', label: 'Quem vendeu ou indicou', options: ativos.map((c) => [c.id, `${c.nome} (${CO_TIPO[c.tipo]})`]) },
    { name: 'observacao', label: 'Observação (opcional)' }]);
  if (!f) return;
  const r = await api('POST', '/comissoes/atribuicoes', { protocolo: f.protocolo, comissionado_id: f.comissionado_id, observacao: f.observacao || undefined });
  toast(`${r.protocolo} atribuído a ${r.comissionado}`); loadCommissions();
});
$('#coApurar').onclick = run(async () => {
  const comp = $('#coComp').value || today().slice(0, 7);
  const [a, m] = comp.split('-').map(Number), venc = new Date(Date.UTC(a, m, 10)).toISOString().slice(0, 10);
  const f = await ask(`Apurar comissões de ${mmaaBR(comp)}`, '<p class="muted">Parceiro: um título em contas a pagar. Funcionário: extrato para a folha. Quem já foi apurado no mês fica de fora.</p>', [
    { name: 'vencimento', label: 'Vencimento dos títulos dos parceiros', type: 'date', value: venc, required: true },
    { name: 'irrf', label: 'Retenção IRRF % (parceiro PJ; vazio se não houver)', type: 'number', step: '0.01' },
    { name: 'iss', label: 'Retenção ISS %', type: 'number', step: '0.01' }]);
  if (!f) return;
  const retencoes = Object.fromEntries(['irrf', 'iss'].filter((k) => Number(f[k]) > 0).map((k) => [k, Number(f[k])]));
  const r = await api('POST', '/comissoes/apuracoes', { competencia: comp, vencimento: f.vencimento, retencoes: Object.keys(retencoes).length ? retencoes : undefined });
  toast(r.apuracoes.length ? `${r.apuracoes.length} apuração(ões) · ${brl(r.total)}` : 'Nada a apurar'); loadCommissions();
});

const BC_TIPO = { conta_pagar: 'Conta paga', repasse_convenio: 'Repasse de convênio', particular: 'Particular', cartao: 'Cartão', antecipacao: 'Antecipação de cartão' };
const bcData = (d) => d.split('-').reverse().join('/');
const bcRet = (c) => {
  const r = c.retencoes;
  if (!r?.total) return '';
  const partes = [['IR', r.ir], ['PIS/COFINS/CSLL', r.pis_cofins_csll], ['ISS', r.iss], ['outras', r.outras]].filter(([, v]) => v).map(([n, v]) => `${n} ${brl(v)}`);
  return `<div class="sub">bruto ${brl(c.valor_bruto)} · retido ${partes.join(', ')}</div>`;
};
const bcValor = (v) => `<span class="${v < 0 ? 'ps-alerta' : ''}">${brl(v)}</span>`;
const loadBank = run(async () => {
  const admin = state.me?.papel === 'admin';
  if (!$('#bcDe').value) { $('#bcDe').value = `${today().slice(0, 8)}01`; $('#bcAte').value = today(); }
  $('#bcNovaConta').hidden = !admin;
  const r = await api('GET', '/bank/accounts');
  const ativas = r.contas.filter((c) => c.ativa);
  const sel = $('#bcConta').value;
  $('#bcConta').innerHTML = ativas.map((c) => `<option value="${c.id}">${esc(c.apelido)} · ${esc(c.banco_codigo)} ag. ${esc(c.agencia)} cc ${esc(c.numero)}</option>`).join('');
  if (ativas.some((c) => c.id === sel)) $('#bcConta').value = sel;
  const n = r.nao_encontrados;
  $('#bcResumo').innerHTML = `<div><b>${brl(r.totais.saldo)}</b>saldo nas contas ativas</div>
    <div class="${r.totais.pendentes ? 'err' : ''}"><b>${r.totais.pendentes}</b>lançamentos sem conciliação</div>
    <div class="${n.contas_pagas ? 'err' : ''}"><b>${n.contas_pagas}</b>contas pagas fora do extrato (${brl(n.valor_contas_pagas)})</div>
    <div class="${n.repasses ? 'err' : ''}"><b>${n.repasses}</b>repasses de convênio fora do extrato (${brl(n.valor_repasses)})</div>`;
  $('#bcContas').innerHTML = table([
    ['Conta', (c) => `<b>${esc(c.apelido)}</b><div class="sub">${esc(c.banco_codigo)} ${esc(c.banco_nome)} · ag. ${esc(c.agencia)} · cc ${esc(c.numero)}</div>`],
    ['Abertura', (c) => `${brl(c.saldo_abertura)}<div class="sub">${bcData(c.data_abertura)}</div>`], ['Saldo', (c) => `<b>${bcValor(c.saldo)}</b>`],
    ['Último lançamento', (c) => (c.ultimo_lancamento ? bcData(c.ultimo_lancamento) : '—')],
    ['Pendentes', (c) => (c.pendentes ? `<span class="ps-alerta">${c.pendentes}</span>` : '0')],
    ['', (c) => (!c.ativa ? badge('inativa') : admin ? `<button class="sm" data-bc-off="${c.id}">Desativar</button>` : '')],
  ], r.contas);
  document.querySelectorAll('#tab-banco [data-bc-off]').forEach((b) => b.onclick = run(async () => {
    if (!await ask('Desativar conta bancária', '<p>Só é possível sem lançamentos pendentes de conciliação.</p>', [])) return;
    await api('POST', `/bank/accounts/${b.dataset.bcOff}/deactivate`, {}); toast('Conta desativada'); loadBank();
  }));
  const conta = $('#bcConta').value;
  $('#bcSemConta').innerHTML = conta ? '' : `<p class="ps-alerta">Nenhuma conta bancária ativa.${admin ? ' Cadastre a conta com o saldo de abertura.' : ' O administrador cadastra as contas.'}</p>`;
  ['#bcImport', '#bcAuto', '#bcManual', '#bcCsv'].forEach((s) => { $(s).disabled = !conta; });
  if (!conta) { $('#bcExtrato').innerHTML = ''; $('#bcLinhas').innerHTML = ''; return; }
  const e = await api('GET', `/bank/accounts/${conta}/statement?de=${$('#bcDe').value}&ate=${$('#bcAte').value}&situacao=${$('#bcSit').value}`);
  $('#bcExtrato').innerHTML = `<div><b>${brl(e.saldo_inicial)}</b>saldo em ${bcData(e.periodo.de)}</div><div><b>${brl(e.entradas)}</b>entradas</div>
    <div><b>${brl(e.saidas)}</b>saídas</div><div><b>${bcValor(e.saldo_final)}</b>saldo em ${bcData(e.periodo.ate)}</div>
    <div class="${e.pendentes ? 'err' : ''}"><b>${e.pendentes}</b>pendentes (${brl(e.valor_pendente)})</div><div><b>${e.conciliados}</b>conciliados</div>`;
  $('#bcLinhas').innerHTML = table([
    ['Data', (l) => bcData(l.data)], ['Descrição', (l) => `${esc(l.descricao)}<div class="sub">${esc(l.origem)}</div>`],
    ['Valor', (l) => bcValor(l.valor)], ['Saldo', (l) => brl(l.saldo)],
    ['Conciliação', (l) => (l.conciliacao ? `${esc(l.conciliacao.referencia)}${bcRet(l.conciliacao)}<div class="sub">${esc(l.conciliacao.por)}</div>` : '<span class="ps-alerta">pendente</span>')],
    ['', (l) => (l.conciliacao ? `<button class="sm" data-bc-un="${l.id}">Desfazer</button>` : `<button class="sm primary" data-bc-m="${l.id}">Conciliar</button>`)],
  ], e.linhas);
  document.querySelectorAll('#tab-banco [data-bc-m]').forEach((b) => b.onclick = run(async () => {
    const s = await api('GET', `/bank/lines/${b.dataset.bcM}/suggestions`);
    const l = s.lancamento;
    const opcoes = [...s.candidatos.map((c, i) => [`c|${i}`, `${BC_TIPO[c.tipo]}: ${c.descricao} · ${bcData(c.data)}${c.dias ? ` (${c.dias} dia(s) de diferença)` : ''}${
        c.retencao ? ` · bruto ${brl(c.valor_bruto)}, retenção ${brl(c.retencao)}` : ''}`]),
      ...Object.entries(BC_AJ).map(([k, v]) => [`a|${k}`, `Ajuste: ${v}`])];
    const f = await ask('Conciliar lançamento', `<p><b>${esc(l.descricao)}</b> · ${bcData(l.data)} · ${brl(l.valor)}</p><p class="muted small">${
      s.candidatos.length ? `${s.candidatos.length} título(s) do sistema em até 5 dias: mesmo valor, demonstrativos do mesmo convênio somando o crédito ou repasse líquido de impostos.` : 'Nenhum título do sistema com o mesmo valor em até 5 dias: registre o pagamento ou classifique como ajuste.'}</p>`,
      [{ name: 'opcao', label: 'Conciliar com', options: opcoes }, { name: 'observacao', label: 'Observação (obrigatória em "Outros")' }]);
    if (!f) return;
    const [k, x] = f.opcao.split('|');
    let corpo;
    if (k === 'a') corpo = { tipo: 'ajuste', categoria: x, ...(f.observacao ? { observacao: f.observacao } : {}) };
    else {
      const c = s.candidatos[Number(x)];
      corpo = c.tipo === 'repasse_convenio' || c.tipo === 'cartao' ? { tipo: c.tipo, ids: c.ids } : { tipo: c.tipo, id: c.id };
      if (c.retencao) {   // repasse líquido: os valores de cada retenção vêm do informe da operadora; sugere IR 1,5% e PIS/COFINS/CSLL 4,65% do bruto
        const ir = Math.round(c.valor_bruto * 1.5) / 100, pcc = Math.round(c.valor_bruto * 4.65) / 100;
        const cabe = ir + pcc <= c.retencao + 0.004;
        const v = (n) => (Math.round(n * 100) / 100).toFixed(2);
        const rf = await ask('Retenções na fonte do repasse', `<p>${esc(c.descricao)}</p><p>Demonstrativos: <b>${brl(c.valor_bruto)}</b> · crédito: <b>${brl(l.valor)}</b> · a explicar: <b>${brl(c.retencao)}</b></p>
          <p class="muted small">Confira com o informe de pagamento da operadora. A soma das retenções precisa fechar ${brl(c.retencao)}.</p>`, [
          { name: 'ir', label: 'IR retido (R$)', type: 'number', step: '0.01', value: cabe ? v(ir) : '0.00' },
          { name: 'pis_cofins_csll', label: 'PIS/COFINS/CSLL retidos (R$)', type: 'number', step: '0.01', value: cabe ? v(pcc) : '0.00' },
          { name: 'iss', label: 'ISS retido (R$)', type: 'number', step: '0.01', value: '0.00' },
          { name: 'outras', label: 'Outras retenções (R$)', type: 'number', step: '0.01', value: v(cabe ? c.retencao - ir - pcc : c.retencao) }]);
        if (!rf) return;
        corpo.retencoes = Object.fromEntries(Object.entries(rf).map(([n, val]) => [n, Number(String(val || '0').replace(',', '.'))]));
      }
    }
    await api('POST', `/bank/lines/${l.id}/match`, corpo);
    toast('Lançamento conciliado'); loadBank();
  }));
  document.querySelectorAll('#tab-banco [data-bc-un]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Desfazer conciliação', '<p class="muted small">O motivo fica na auditoria.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/bank/lines/${b.dataset.bcUn}/unmatch`, f); toast('Conciliação desfeita'); loadBank();
  }));
});
['#bcConta', '#bcDe', '#bcAte', '#bcSit'].forEach((s) => { $(s).onchange = () => loadBank(); });
$('#bcRefresh').onclick = () => loadBank();
$('#bcCsv').onclick = run(() => baixarCsv(`/bank/accounts/${$('#bcConta').value}/statement.csv?${filtrosDe([['de', '#bcDe'], ['ate', '#bcAte'], ['situacao', '#bcSit']])}`));
$('#bcImport').onclick = () => $('#bcArquivo').click();
$('#bcArquivo').onchange = run(async () => {
  const file = $('#bcArquivo').files[0]; $('#bcArquivo').value = '';
  if (!file) return;
  if (file.size > 240_000) { toast('Arquivo grande demais: importe um período menor', 'err'); return; }
  const conteudo = await file.text();
  const formato = /\.ofx$/i.test(file.name) || /<OFX>/i.test(conteudo) ? 'ofx' : 'csv';
  const r = await api('POST', `/bank/accounts/${$('#bcConta').value}/import`, { formato, conteudo });
  toast(`${r.incluidos} lançamento(s) importado(s)${r.duplicados ? `, ${r.duplicados} já existiam` : ''}${r.ignorados_antes_da_abertura ? `, ${r.ignorados_antes_da_abertura} antes da abertura` : ''}`);
  loadBank();
});
$('#bcAuto').onclick = run(async () => {
  const r = await api('POST', `/bank/accounts/${$('#bcConta').value}/auto-match`, {});
  toast(`${r.conciliados} conciliado(s) automaticamente${r.ambiguos ? `; ${r.ambiguos} com mais de um título possível` : ''}`); loadBank();
});
$('#bcManual').onclick = run(async () => {
  const f = await ask('Lançamento manual', '<p class="muted small">Para o que não veio no arquivo do banco. Saída com valor negativo.</p>', [
    { name: 'data', label: 'Data', type: 'date', value: today(), required: true }, { name: 'valor', label: 'Valor (R$, negativo para saída)', type: 'number', required: true },
    { name: 'descricao', label: 'Descrição', required: true }]);
  if (!f) return;
  await api('POST', `/bank/accounts/${$('#bcConta').value}/lines`, { data: f.data, valor: Number(f.valor), descricao: f.descricao }); toast('Lançamento incluído'); loadBank();
});
$('#bcNovaConta').onclick = run(async () => {
  const f = await ask('Nova conta bancária', '<p class="muted small">O saldo de abertura é o saldo do extrato no fim do dia anterior à data informada; lançamentos anteriores são ignorados na importação.</p>', [
    { name: 'apelido', label: 'Apelido', required: true }, { name: 'banco_codigo', label: 'Código do banco (3 dígitos)', required: true },
    { name: 'banco_nome', label: 'Banco', required: true }, { name: 'agencia', label: 'Agência', required: true }, { name: 'numero', label: 'Conta', required: true },
    { name: 'saldo_abertura', label: 'Saldo de abertura (R$)', type: 'number', value: 0 }, { name: 'data_abertura', label: 'Data de abertura', type: 'date', value: today(), required: true }]);
  if (!f) return;
  await api('POST', '/bank/accounts', { ...f, saldo_abertura: Number(f.saldo_abertura || 0) }); toast('Conta cadastrada'); loadBank();
});

// ------------------------------------------------------------------ Patrimônio
const PT_EST = { bom: 'Bom', regular: 'Regular', ruim: 'Ruim', inservivel: 'Inservível' };
const PT_BAIXA = { venda: 'Venda', doacao: 'Doação', sucata: 'Sucata', perda: 'Perda', furto: 'Furto/roubo' };
let ptCentros = [], ptCats = [], ptInvAberto = null;
const ptSalaOpts = (vazio = '(sem sala)') => [['', vazio], ...(state.catalog.salas ?? []).map((s) => [s.id, s.nome])];
const loadAssets = run(async () => {
  const admin = state.me?.papel === 'admin';
  const qs = new URLSearchParams({ situacao: $('#pmSit').value }); if ($('#pmBusca').value.trim()) qs.set('busca', $('#pmBusca').value.trim());
  const [r, c, inv] = await Promise.all([api('GET', `/assets?${qs}`), api('GET', '/costs/centers'), api('GET', '/assets/inventories')]);
  ptCentros = c.centros.filter((x) => x.ativo); ptCats = r.categorias;
  const t = r.totais;
  $('#pmResumo').innerHTML = `<div><b>${t.quantidade}</b>bens ativos</div><div><b>${brl(t.valor_aquisicao)}</b>valor de aquisição</div>
    <div><b>${brl(t.depreciacao_acumulada)}</b>depreciação acumulada</div><div><b>${brl(t.valor_contabil)}</b>valor contábil</div>
    <div><b>${brl(t.depreciacao_do_mes)}</b>depreciação do mês (vai para o custo)</div>
    <div class="${t.sem_centro ? 'err' : ''}"><b>${t.sem_centro}</b>sem centro de custo</div><div><b>${t.totalmente_depreciados}</b>totalmente depreciados</div>`;
  $('#pmBens').innerHTML = table([
    ['Plaqueta', (x) => `<b>${esc(x.codigo)}</b><div class="sub">${esc(x.categoria_nome)}</div>`],
    ['Bem', (x) => `${esc(x.descricao)}<div class="sub">${[x.numero_serie && `série ${esc(x.numero_serie)}`, x.equipamento && `equipamento: ${esc(x.equipamento.nome)}`].filter(Boolean).join(' · ')}</div>`],
    ['Centro / sala', (x) => `${x.centro ? esc(x.centro.codigo) : '<span class="ps-alerta">sem centro</span>'}<div class="sub">${esc(x.sala?.nome ?? '—')}</div>`],
    ['Aquisição', (x) => `${brl(x.valor_aquisicao)}<div class="sub">${x.data_aquisicao.split('-').reverse().join('/')} · ${x.vida_util_meses} meses</div>`],
    ['Depreciação', (x) => `${brl(x.depreciacao_acumulada)}<div class="sub">${num(x.depreciado_pct, 1)}% · ${brl(x.depreciacao_mensal)}/mês</div>`],
    ['Valor contábil', (x) => `<b>${brl(x.valor_contabil)}</b>`],
    ['Situação', (x) => (x.situacao === 'baixado' ? `${badge('baixado')}<div class="sub">${esc(PT_BAIXA[x.baixa.motivo])} em ${x.baixa.data.split('-').reverse().join('/')}</div>` : x.totalmente_depreciado ? '<span class="muted">depreciado</span>' : 'ativo')],
    ['', (x) => `<button class="sm" data-pm-ver="${x.id}">Histórico</button>${x.situacao === 'ativo' ? ` <button class="sm" data-pm-tr="${x.id}">Transferir</button>${admin ? ` <button class="sm" data-pm-bx="${x.id}">Baixar</button>` : ''}` : ''}`],
  ], r.bens);
  document.querySelectorAll('#tab-patrimonio [data-pm-ver]').forEach((b) => b.onclick = run(async () => {
    const d = await api('GET', `/assets/${b.dataset.pmVer}`);
    await ask(`${d.codigo} · ${d.descricao}`, `${d.ultima_conferencia ? `<p class="small">Última conferência: ${esc(d.ultima_conferencia.inventario)} · ${esc(PT_EST[d.ultima_conferencia.estado])} · ${dataHora(d.ultima_conferencia.em)}</p>` : '<p class="small muted">Nunca conferido em inventário.</p>'}${
      table([['Quando', (m) => dataHora(m.em)], ['Movimento', (m) => esc(m.tipo)], ['De', (m) => esc([m.de_centro, m.de_sala].filter(Boolean).join(' · ') || '—')],
        ['Para', (m) => esc([m.para_centro, m.para_sala].filter(Boolean).join(' · ') || '—')], ['Motivo', (m) => esc(m.motivo ?? '')], ['Por', (m) => esc(m.por)]], d.historico)}`, []);
  }));
  document.querySelectorAll('#tab-patrimonio [data-pm-tr]').forEach((b) => b.onclick = run(async () => {
    const x = r.bens.find((y) => y.id === b.dataset.pmTr);
    const f = await ask(`Transferir ${x.codigo}`, `<p class="muted small">${esc(x.descricao)}: hoje em ${esc(x.centro?.codigo ?? 'sem centro')} · ${esc(x.sala?.nome ?? 'sem sala')}.</p>`, [
      { name: 'centro_id', label: 'Centro de custo', options: [['', '(sem centro)'], ...ptCentros.map((c) => [c.id, `${c.codigo} · ${c.nome}`])], value: x.centro?.id ?? '' },
      { name: 'sala_id', label: 'Sala', options: ptSalaOpts(), value: x.sala?.id ?? '' },
      { name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/assets/${x.id}/transfer`, { centro_id: f.centro_id || null, sala_id: f.sala_id || null, motivo: f.motivo }); toast('Bem transferido'); loadAssets();
  }));
  document.querySelectorAll('#tab-patrimonio [data-pm-bx]').forEach((b) => b.onclick = run(async () => {
    const x = r.bens.find((y) => y.id === b.dataset.pmBx);
    const f = await ask(`Baixar ${x.codigo}`, `<p class="muted small">${esc(x.descricao)} · valor contábil hoje ${brl(x.valor_contabil)}. No mês da baixa o bem não deprecia.</p>`, [
      { name: 'data', label: 'Data da baixa', type: 'date', value: today(), required: true },
      { name: 'motivo', label: 'Motivo', options: Object.entries(PT_BAIXA) },
      { name: 'valor', label: 'Valor recebido (venda)', type: 'number', step: '0.01' },
      { name: 'justificativa', label: 'Justificativa', required: true }]);
    if (!f) return;
    const d = await api('POST', `/assets/${x.id}/dispose`, { data: f.data, motivo: f.motivo, justificativa: f.justificativa, ...(f.valor !== '' ? { valor: Number(f.valor) } : {}) });
    toast(`Bem baixado · resultado ${brl(d.resultado_baixa)}`); loadAssets();
  }));
  // inventário
  const aberto = inv.inventarios.find((i) => i.situacao === 'aberto');
  ptInvAberto = aberto ? await api('GET', `/assets/inventories/${aberto.id}`) : null;
  $('#pmInv').hidden = !!aberto;
  renderInv();
  $('#pmInvs').innerHTML = table([
    ['Inventário', (i) => `<b>${esc(i.codigo)}</b><div class="sub">${esc(i.aberto_por)}</div>`], ['Aberto', (i) => dataHora(i.aberto_em)],
    ['Encerrado', (i) => (i.encerrado_em ? dataHora(i.encerrado_em) : badge('aberto'))],
    ['Conferidos', (i) => (i.total == null ? '—' : `${i.conferidos} de ${i.total}`)],
    ['Faltantes', (i) => (i.faltantes == null ? '—' : `<span class="${i.faltantes ? 'ps-alerta' : ''}">${i.faltantes}</span>`)],
    ['', (i) => (i.situacao === 'encerrado' ? `<button class="sm" data-pm-inv="${i.id}">Resumo</button>` : '')],
  ], inv.inventarios);
  document.querySelectorAll('#tab-patrimonio [data-pm-inv]').forEach((b) => b.onclick = run(async () => {
    const d = await api('GET', `/assets/inventories/${b.dataset.pmInv}`);
    await ask(`Inventário ${d.codigo}`, invResumoHtml(d), []);
  }));
});
const invResumoHtml = (d) => `<p class="small">${d.conferidos} de ${d.total} conferidos (${num(d.progresso_pct, 1)}%)</p>${
  d.faltantes.length ? `<p class="small ps-alerta">Faltantes: ${d.faltantes.map((x) => `${esc(x.codigo)} ${esc(x.descricao)}${x.sala ? ` (${esc(x.sala)})` : ''}`).join('; ')}</p>` : '<p class="small">Nenhum faltante.</p>'}${
  d.divergencias_sala.length ? `<p class="small">Em outra sala: ${d.divergencias_sala.map((x) => `${esc(x.codigo)} (cadastro ${esc(x.sala ?? '—')}, encontrado em ${esc(x.sala_encontrada ?? '—')})`).join('; ')}</p>` : ''}${
  d.em_mau_estado.length ? `<p class="small ps-alerta">Em mau estado: ${d.em_mau_estado.map((x) => `${esc(x.codigo)} ${esc(PT_EST[x.estado])}`).join('; ')}</p>` : ''}`;
function renderInv() {
  const d = ptInvAberto;
  $('#pmInvPainel').innerHTML = !d ? '<p class="muted small">Nenhum inventário aberto.</p>' : `<div class="card">
    <p><b>${esc(d.codigo)}</b> aberto por ${esc(d.aberto_por)} em ${dataHora(d.aberto_em)}</p>
    <div class="toolbar"><input id="pmPlaca" placeholder="Plaqueta (PAT-…)" style="width:12rem">
      <select id="pmEstado">${Object.entries(PT_EST).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
      <select id="pmSalaConf">${ptSalaOpts('(sala do cadastro)').map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}</select>
      <button id="pmConferir" class="primary">Conferir</button><button id="pmEncerrar">Encerrar inventário</button></div>
    ${invResumoHtml(d)}</div>`;
  if (!d) return;
  $('#pmPlaca').onkeydown = (e) => { if (e.key === 'Enter') $('#pmConferir').click(); };
  $('#pmConferir').onclick = run(async () => {
    const codigo = $('#pmPlaca').value.trim(); if (!codigo) return;
    const r = await api('POST', `/assets/inventories/${d.id}/counts`, { codigo, estado: $('#pmEstado').value, ...($('#pmSalaConf').value ? { sala_id: $('#pmSalaConf').value } : {}) });
    toast(`${r.codigo} conferido${r.sala_divergente ? ' · sala diferente do cadastro' : ''}`);
    ptInvAberto = r.inventario; renderInv(); $('#pmPlaca').focus();
  });
  $('#pmEncerrar').onclick = run(async () => {
    if (!await ask(`Encerrar ${d.codigo}`, `<p>${d.faltantes.length} bem(ns) ainda não conferido(s) ficam como faltantes.</p>`, [])) return;
    await api('POST', `/assets/inventories/${d.id}/close`, {}); toast('Inventário encerrado'); loadAssets();
  });
}
$('#pmSit').onchange = () => loadAssets();
$('#pmBusca').onkeydown = (e) => { if (e.key === 'Enter') loadAssets(); };
$('#pmRefresh').onclick = () => loadAssets();
$('#pmInv').onclick = run(async () => { await api('POST', '/assets/inventories', {}); toast('Inventário aberto'); loadAssets(); });
$('#pmNovo').onclick = run(async () => {
  const eq = (await api('GET', '/maintenance')).equipamentos ?? [];
  const f = await ask('Tombar bem', '<p class="muted small">Vida útil em branco usa a padrão da categoria (taxas da Receita Federal). A depreciação começa no mês seguinte à aquisição e entra no custo do centro.</p>', [
    { name: 'descricao', label: 'Descrição', required: true },
    { name: 'categoria', label: 'Categoria', options: ptCats.map((c) => [c.id, `${c.nome} (${c.vida_util_meses / 12} anos)`]) },
    { name: 'data_aquisicao', label: 'Data de aquisição', type: 'date', value: today(), required: true },
    { name: 'valor_aquisicao', label: 'Valor de aquisição (R$)', type: 'number', step: '0.01', required: true },
    { name: 'valor_residual', label: 'Valor residual (R$)', type: 'number', step: '0.01', value: 0 },
    { name: 'vida_util_meses', label: 'Vida útil (meses)', type: 'number', step: '1' },
    { name: 'centro_id', label: 'Centro de custo', options: [['', '(sem centro)'], ...ptCentros.map((c) => [c.id, `${c.codigo} · ${c.nome}`])] },
    { name: 'equipamento_id', label: 'Equipamento da agenda (opcional)', options: [['', '(nenhum)'], ...eq.map((e) => [e.id, `${e.nome} · ${e.sala}`])] },
    { name: 'sala_id', label: 'Sala (se não for equipamento)', options: ptSalaOpts() },
    { name: 'numero_serie', label: 'Número de série' }, { name: 'nota_fiscal', label: 'Nota fiscal' }]);
  if (!f) return;
  const b = { descricao: f.descricao, categoria: f.categoria, data_aquisicao: f.data_aquisicao, valor_aquisicao: Number(f.valor_aquisicao), valor_residual: Number(f.valor_residual || 0) };
  for (const k of ['centro_id', 'equipamento_id', 'sala_id', 'numero_serie', 'nota_fiscal']) if (f[k]) b[k] = f[k];
  if (f.vida_util_meses) b.vida_util_meses = Number(f.vida_util_meses);
  const r = await api('POST', '/assets', b); toast(`Bem tombado: ${r.codigo}`); loadAssets();
});

// ------------------------------------------------------------------ Orçamento (planejado x realizado)
const OC_MES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const OC_SIT = { ok: 'no orçado', atencao: 'atenção', acima: 'despesa acima', abaixo: 'receita abaixo' };
const ocPct = (x) => (x == null ? '—' : `${num(x, 1)}%`);
const loadBudget = run(async () => {
  if (!$('#ocAno').value) $('#ocAno').value = today().slice(0, 4);
  const ano = Number($('#ocAno').value);
  const admin = state.me?.papel === 'admin';
  const r = await api('GET', `/budgets?ano=${ano}`);
  const o = r.orcamento, t = r.totais, p = r.pendencias, rasc = o?.situacao === 'rascunho';
  $('#ocCriar').hidden = !!o;
  $('#ocAprovar').hidden = !admin || !rasc;
  $('#ocReabrir').hidden = !admin || o?.situacao !== 'aprovado';
  $('#ocInfo').innerHTML = !o ? `<p class="ps-alerta">Sem orçamento para ${ano}.${p.sem_centros ? ' Cadastre antes os centros de custo (aba Custos).' : ''}</p>`
    : `<p class="small">${badge(o.situacao)} ${o.base === 'realizado_anterior' ? `a partir do realizado de ${ano - 1} com reajuste de ${num(o.reajuste_pct, 1)}%` : 'base zero'} · criado por ${esc(o.criado_por)}${
      o.aprovado_em ? ` · aprovado por ${esc(o.aprovado_por)} em ${dataHora(o.aprovado_em)}` : ''}${rasc ? '' : ' · reabra para alterar'}</p>`;
  const meses = r.meses_realizados;
  $('#ocResumo').innerHTML = !o ? '' : `<div><b>${brl(t.despesa_ano)}</b>despesa orçada no ano</div><div><b>${brl(t.receita_ano)}</b>receita orçada no ano</div>
    <div class="${t.resultado_ano < 0 ? 'err' : ''}"><b>${brl(t.resultado_ano)}</b>resultado orçado</div>
    <div class="${t.execucao_despesa_pct > 100 ? 'err' : ''}"><b>${ocPct(t.execucao_despesa_pct)}</b>despesa realizada até ${meses ? OC_MES[meses - 1] : '—'} (${brl(t.despesa_real)} de ${brl(t.despesa_ate)})</div>
    <div class="${t.execucao_receita_pct != null && t.execucao_receita_pct < 90 ? 'err' : ''}"><b>${ocPct(t.execucao_receita_pct)}</b>receita realizada (${brl(t.receita_real)} de ${brl(t.receita_ate)})</div>`;
  $('#ocAviso').innerHTML = `${p.contas_sem_rateio ? `<p class="small ps-alerta">${p.contas_sem_rateio} conta(s) sem rateio no período (${brl(p.valor_sem_rateio)}) não entram no realizado: rateie na aba Custos.</p>` : ''}${
    p.itens_sem_preco.length ? `<p class="small muted">Itens baixados sem preço de compra: ${esc(p.itens_sem_preco.join(', '))}</p>` : ''}${
    !meses && o ? '<p class="small muted">Ano futuro: ainda sem realizado.</p>' : ''}`;
  $('#ocCentros').innerHTML = !o ? '' : table([
    ['Centro', (x) => `<b>${esc(x.codigo)}</b> ${esc(x.nome)}<div class="sub">${esc(x.tipo)}${x.ativo ? '' : ' · inativo'}</div>`],
    ['Despesa no ano', (x) => brl(x.despesa_ano)],
    ['Orçado até o mês', (x) => brl(x.despesa_ate)], ['Realizado', (x) => brl(x.despesa_real)],
    ['Variação', (x) => `<span class="${x.variacao_despesa > 0 ? 'ps-alerta' : ''}">${brl(x.variacao_despesa)}</span><div class="sub">${ocPct(x.execucao_despesa_pct)}</div>`],
    ['Receita (orçada / realizada)', (x) => (x.tipo === 'produtivo' ? `${brl(x.receita_ate)} / ${brl(x.receita_real)}<div class="sub">${ocPct(x.execucao_receita_pct)}</div>` : '—')],
    ['Situação', (x) => `<span class="${x.situacao === 'ok' ? 'muted' : 'ps-alerta'}">${OC_SIT[x.situacao]}</span>`],
    ['', (x) => (rasc && x.ativo ? `<button class="sm" data-oc-ed="${x.id}">Editar</button>` : '')],
  ], r.centros);
  $('#ocMeses').innerHTML = !o ? '' : table([
    ['Mês', (i) => OC_MES[i]], ['Despesa orçada', (i) => brl(t.despesa_mensal[i])],
    ['Despesa realizada', (i) => (i < meses ? `<span class="${t.despesa_real_mensal[i] > t.despesa_mensal[i] ? 'ps-alerta' : ''}">${brl(t.despesa_real_mensal[i])}</span>` : '—')],
    ['Receita orçada', (i) => brl(t.receita_mensal[i])], ['Receita realizada', (i) => (i < meses ? brl(t.receita_real_mensal[i]) : '—')],
  ], OC_MES.map((_, i) => i));
  document.querySelectorAll('#tab-orcamento [data-oc-ed]').forEach((b) => b.onclick = run(async () => {
    const c = r.centros.find((x) => x.id === b.dataset.ocEd);
    const prod = c.tipo === 'produtivo';
    const campos = [{ name: 'anual', label: 'Despesa anual (distribui igual nos 12 meses; deixe vazio para usar os meses)', type: 'number', step: '0.01' },
      ...OC_MES.map((m, i) => ({ name: `d${i}`, label: `Despesa ${m}`, type: 'number', step: '0.01', value: c.despesa_mensal[i] }))];
    if (prod) campos.push({ name: 'anual_r', label: 'Receita anual (distribui igual; vazio para usar os meses)', type: 'number', step: '0.01' },
      ...OC_MES.map((m, i) => ({ name: `r${i}`, label: `Receita ${m}`, type: 'number', step: '0.01', value: c.receita_mensal[i] })));
    const f = await ask(`Orçamento ${ano}: ${c.codigo} · ${c.nome}`, '<p class="muted small">Valores em reais por mês.</p>', campos);
    if (!f) return;
    const doze = (anual, k) => (anual !== '' && anual != null ? Array(12).fill(Math.round(Number(anual) / 12 * 100) / 100) : OC_MES.map((_, i) => Number(f[`${k}${i}`] || 0)));
    const corpo = { centro_id: c.id, despesa: doze(f.anual, 'd') };
    if (prod) corpo.receita = doze(f.anual_r, 'r');
    await api('PUT', `/budgets/${o.id}/lines`, corpo); toast('Orçamento do centro gravado'); loadBudget();
  }));
  $('#ocAprovar').onclick = run(async () => {
    if (!await ask(`Aprovar o orçamento de ${ano}`, `<p>Despesa ${brl(t.despesa_ano)} e receita ${brl(t.receita_ano)}. Depois de aprovado, só muda se for reaberto.</p>`, [])) return;
    await api('POST', `/budgets/${o.id}/approve`, {}); toast('Orçamento aprovado'); loadBudget();
  });
  $('#ocReabrir').onclick = run(async () => {
    const f = await ask(`Reabrir o orçamento de ${ano}`, '<p class="muted small">O motivo fica na auditoria.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/budgets/${o.id}/reopen`, f); toast('Orçamento reaberto'); loadBudget();
  });
});
$('#ocAno').onchange = () => loadBudget();
$('#ocRefresh').onclick = () => loadBudget();
$('#ocCriar').onclick = run(async () => {
  const ano = Number($('#ocAno').value);
  const f = await ask(`Novo orçamento ${ano}`, `<p class="muted small">A partir do realizado: despesa (rateada + materiais) e receita de cada centro em ${ano - 1}, mês a mês, com o reajuste.</p>`, [
    { name: 'base', label: 'Base', options: [['realizado_anterior', `Realizado de ${ano - 1}`], ['zero', 'Zero (preencher à mão)']] },
    { name: 'reajuste_pct', label: 'Reajuste (%)', type: 'number', step: '0.1', value: 0 }]);
  if (!f) return;
  await api('POST', '/budgets', { ano, base: f.base, reajuste_pct: Number(f.reajuste_pct || 0) }); toast('Orçamento criado em rascunho'); loadBudget();
});

// ------------------------------------------------------------------ Custos por absorção
const CS_TIPO = { produtivo: 'produtivo', auxiliar: 'auxiliar', administrativo: 'administrativo' };
const CS_SALA = { consultorio: 'Consultório', sala_exame: 'Sala de exame', sala_cirurgica: 'Sala cirúrgica', infusao: 'Infusão', rpa: 'Recuperação', laboratorio: 'Laboratório' };
const csPct = (x) => (x == null ? '—' : `${num(x, 1)}%`);
let csCentros = [];
const loadCosts = run(async () => {
  if (!$('#csComp').value) $('#csComp').value = today().slice(0, 7);
  const comp = $('#csComp').value;
  const admin = state.me?.papel === 'admin';
  const [c, r, ct] = await Promise.all([api('GET', '/costs/centers'), api('GET', `/costs/report?competencia=${comp}`), api('GET', `/costs/payables?competencia=${comp}`)]);
  csCentros = c.centros.filter((x) => x.ativo);
  $('#csPadrao').hidden = !admin || c.centros.length > 0;
  $('#csNovo').hidden = !admin;
  const t = r.totais, p = r.pendencias;
  $('#csResumo').innerHTML = `<div><b>${brl(t.custo_total)}</b>custo dos produtivos</div><div><b>${brl(t.despesas_diretas)}</b>despesas rateadas</div>
    <div><b>${brl(t.materiais)}</b>materiais (custo médio)</div><div><b>${brl(t.receita)}</b>receita prevista</div><div><b>${t.atendimentos}</b>atendimentos realizados</div>
    <div class="${p.contas_sem_rateio ? 'err' : ''}"><b>${p.contas_sem_rateio}</b>contas sem rateio (${brl(p.valor_sem_rateio)})</div>
    <div class="${p.itens_sem_preco.length ? 'err' : ''}"><b>${p.itens_sem_preco.length}</b>itens baixados sem preço de compra</div>
    <div class="${t.nao_absorvido ? 'err' : ''}"><b>${brl(t.nao_absorvido)}</b>apoio não absorvido</div>`;
  $('#csAviso').innerHTML = p.sem_centros ? '<p class="ps-alerta">Nenhum centro de custo cadastrado: o administrador carrega o catálogo padrão e revisa.</p>'
    : `${p.itens_sem_preco.length ? `<p class="small ps-alerta">Sem preço de compra (não entram no custo): ${esc(p.itens_sem_preco.join(', '))}</p>` : ''}${
      p.baixas_sem_centro ? `<p class="small muted">Baixas sem atendimento ou sem centro: ${brl(p.baixas_sem_centro)}</p>` : ''}${
      p.atendimentos_sem_centro ? `<p class="small muted">${p.atendimentos_sem_centro} atendimento(s) em sala sem centro de custo</p>` : ''}`;
  $('#csCentros').innerHTML = table([
    ['Centro', (x) => `<b>${esc(x.codigo)}</b> ${esc(x.nome)}<div class="sub">${esc(CS_TIPO[x.tipo])}</div>`],
    ['Diretas', (x) => brl(x.despesas_diretas)], ['Materiais', (x) => brl(x.materiais)],
    ['Absorção', (x) => (x.tipo === 'produtivo' ? `+ ${brl(x.rateio_recebido)}` : x.rateio_enviado ? `− ${brl(x.rateio_enviado)}` : '—')],
    ['Custo', (x) => `<b>${brl(x.custo_total)}</b>`], ['Atend.', (x) => x.atendimentos || '—'], ['Por atendimento', (x) => (x.custo_por_atendimento != null ? brl(x.custo_por_atendimento) : '—')],
    ['Receita', (x) => (x.receita != null ? brl(x.receita) : '—')],
    ['Resultado', (x) => (x.resultado != null ? `<span class="${x.resultado < 0 ? 'ps-alerta' : ''}">${brl(x.resultado)}</span><div class="sub">${csPct(x.margem_pct)}</div>` : '—')],
    ['', (x) => (admin ? `<button class="sm" data-cs-off="${x.id}">Desativar</button>` : '')],
  ], r.centros);
  $('#csProc').innerHTML = table([
    ['Procedimento', (x) => `<b>${esc(x.nome)}</b><div class="sub">${esc(x.codigo ?? '')} · ${esc(x.centro ?? 'sem centro')}</div>`], ['Realizados', (x) => x.realizados],
    ['Material padrão', (x) => `${brl(x.material_padrao)}${x.itens_sem_preco ? `<div class="sub ps-alerta">${x.itens_sem_preco} item(ns) sem preço</div>` : ''}`],
    ['Indireto', (x) => brl(x.custo_indireto)], ['Custo estimado', (x) => `<b>${brl(x.custo_estimado)}</b>`],
    ['Preço particular', (x) => (x.preco_particular != null ? brl(x.preco_particular) : '—')],
    ['Margem', (x) => `<span class="${x.margem_particular_pct != null && x.margem_particular_pct < 0 ? 'ps-alerta' : ''}">${csPct(x.margem_particular_pct)}</span>`],
  ], r.procedimentos);
  $('#csContas').innerHTML = table([
    ['Conta', (x) => `<b>${esc(x.descricao)}</b><div class="sub">${esc(x.fornecedor ?? '')} · ${esc(x.categoria)} · venc. ${x.vencimento.split('-').reverse().join('/')}</div>`],
    ['Valor', (x) => brl(x.valor)],
    ['Rateio', (x) => (x.rateio.length ? x.rateio.map((y) => `${esc(y.codigo)} ${num(y.percentual, 0)}%`).join(' · ') : '<span class="ps-alerta">sem rateio</span>')],
    ['', (x) => `<button class="sm${x.rateio.length ? '' : ' primary'}" data-cs-rat="${x.id}">Ratear</button>`],
  ], ct.contas);
  document.querySelectorAll('#tab-custos [data-cs-rat]').forEach((b) => b.onclick = run(async () => {
    const conta = ct.contas.find((x) => x.id === b.dataset.csRat);
    const atual = Object.fromEntries(conta.rateio.map((y) => [y.codigo, y.percentual]));
    const f = await ask(`Ratear: ${conta.descricao}`, `<p class="muted small">${brl(conta.valor)}. Percentual por centro; a soma precisa dar 100%.</p>`,
      csCentros.map((x) => ({ name: `c_${x.id}`, label: `${x.codigo} · ${x.nome}`, type: 'number', step: '0.01', value: atual[x.codigo] ?? '' })));
    if (!f) return;
    const rateio = csCentros.map((x) => ({ centro_id: x.id, percentual: Number(f[`c_${x.id}`] || 0) })).filter((x) => x.percentual > 0);
    await api('POST', `/costs/payables/${conta.id}/allocation`, { rateio }); toast('Rateio gravado'); loadCosts();
  }));
  document.querySelectorAll('#tab-custos [data-cs-off]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Desativar centro de custo', '<p>O centro deixa de receber rateio e libera seus tipos de sala.</p>', []);
    if (!f) return;
    await api('POST', `/costs/centers/${b.dataset.csOff}/deactivate`, {}); toast('Centro desativado'); loadCosts();
  }));
});
$('#csComp').onchange = () => loadCosts();
$('#csRefresh').onclick = () => loadCosts();
$('#csPadrao').onclick = run(async () => { const r = await api('POST', '/costs/centers/default', {}); toast(`${r.incluidos} centro(s) incluído(s): revise`); loadCosts(); });
$('#csNovo').onclick = run(async () => {
  const p = ask('Novo centro de custo', `<p class="muted small">Tipos de sala (só centro produtivo): os atendimentos nessas salas são deste centro.</p><div class="sp-fatores">${
    Object.entries(CS_SALA).map(([k, v]) => `<label><input type="checkbox" name="sala" value="${k}">${v}</label>`).join('')}</div>`, [
    { name: 'codigo', label: 'Código', required: true }, { name: 'nome', label: 'Nome', required: true }, { name: 'tipo', label: 'Tipo', options: Object.entries(CS_TIPO) }]);
  let salas = []; document.querySelectorAll('#modalBody [name=sala]').forEach((x) => x.onchange = () => { salas = [...document.querySelectorAll('#modalBody [name=sala]:checked')].map((y) => y.value); });
  const f = await p;
  if (!f) return;
  await api('POST', '/costs/centers', { ...f, salas: f.tipo === 'produtivo' ? salas : [] }); toast('Centro incluído'); loadCosts();
});

// ------------------------------------------------------------------ SOS / emergência interna
const SO_COR = { azul: 'Código azul · parada cardiorrespiratória', amarelo: 'Código amarelo · resposta rápida', vermelho: 'Código vermelho · incêndio',
  laranja: 'Código laranja · múltiplas vítimas', cinza: 'Código cinza · violência' };
const SO_GAT = { queda_saturacao: 'Queda de saturação', hipotensao: 'Hipotensão', taquicardia: 'Taquicardia', bradicardia: 'Bradicardia', taquipneia: 'Taquipneia',
  rebaixamento_consciencia: 'Rebaixamento de consciência', convulsao: 'Convulsão', sangramento: 'Sangramento', reacao_infusional: 'Reação infusional',
  preocupacao_equipe: 'Preocupação da equipe' };
const SO_EV = { rcp_inicio: 'Início da RCP', choque: 'Choque', adrenalina: 'Adrenalina', amiodarona: 'Amiodarona', via_aerea: 'Via aérea avançada',
  acesso_venoso: 'Acesso venoso/intraósseo', rosc: 'Retorno da circulação', rcp_fim: 'Fim da RCP', medicacao: 'Medicação', outro: 'Outro' };
const SO_DESF = { azul: [['rosc_sustentado', 'Retorno da circulação sustentado'], ['obito', 'Óbito'], ['falso_alarme', 'Falso alarme']],
  amarelo: [['estabilizado', 'Estabilizado no local'], ['transferido_uti', 'Transferido para UTI'], ['transferido_pa', 'Transferido para o pronto atendimento'],
    ['obito', 'Óbito'], ['falso_alarme', 'Falso alarme']],
  vermelho: [['controlado', 'Controlado'], ['evacuacao', 'Evacuação'], ['falso_alarme', 'Falso alarme']],
  laranja: [['controlado', 'Controlado'], ['evacuacao', 'Evacuação'], ['falso_alarme', 'Falso alarme']], cinza: [['controlado', 'Controlado'], ['falso_alarme', 'Falso alarme']] };
const SO_RITMO = [['fv_tvsp', 'FV / TV sem pulso (chocável)'], ['aesp', 'AESP'], ['assistolia', 'Assistolia'], ['nao_registrado', 'Não registrado']];
const soCor = (c) => `<span class="so-cor so-${esc(c)}">${esc(c)}</span>`;
const soMin = (x) => (x == null ? '—' : `${num(x, 1)} min`);
let soCache = null;
const soDetalhe = (c) => {
  $('#soDet').hidden = false;
  const clin = c.cor === 'azul' || c.cor === 'amarelo', aberto = c.situacao !== 'encerrado';
  const ind = c.indicadores;
  $('#soDet').innerHTML = `<h3>${soCor(c.cor)} ${esc(c.codigo)} · ${esc(c.local)} ${badge(c.situacao)}</h3>
    <p class="small">${esc(c.motivo)}${c.gatilhos.length ? ` · ${c.gatilhos.map((g) => esc(SO_GAT[g])).join(', ')}` : ''}${c.paciente ? ` · <b>${esc(c.paciente.nome)}</b> ${esc(c.paciente.prontuario ?? '')}` : ''}</p>
    <p class="small">Acionado ${dataHora(c.acionado.em)} por ${esc(c.acionado.por)}${c.chegada ? ` · time em ${soMin(ind.resposta_min)}, líder ${esc(c.chegada.lider)}` : ''}${
      c.cor === 'azul' ? ` · choque ${soMin(ind.choque_min)} · adrenalina ${soMin(ind.adrenalina_min)} · retorno ${soMin(ind.rosc_min)}` : ''}${c.desfecho ? ` · desfecho: <b>${esc(c.desfecho.replaceAll('_', ' '))}</b>` : ''}</p>
    ${c.alertas.length ? `<p class="small ps-alerta">${esc(c.alertas.join('; '))}</p>` : ''}
    ${table([['Min', (e) => num(e.minuto, 1)], ['Horário', (e) => dataHora(e.em)], ['Evento', (e) => `<b>${esc(SO_EV[e.tipo] ?? e.tipo)}</b>${e.detalhe ? ` · ${esc(e.detalhe)}` : ''}`],
      ['Registro', (e) => `<span class="sub">${esc(e.por)}</span>`]], c.eventos)}
    ${c.debriefing ? `<p class="small"><b>Debriefing:</b> ${esc(c.debriefing)}</p>` : ''}
    ${aberto ? `<div class="actions">${!c.chegada ? '<button class="primary" id="soChegou">Time chegou</button>' : ''}
      ${clin ? Object.entries(SO_EV).filter(([k]) => c.cor === 'azul' || !['rcp_inicio', 'choque', 'rosc', 'rcp_fim'].includes(k))
        .map(([k, v]) => `<button class="sm" data-so-ev="${k}">${esc(v)}</button>`).join('') : ''}
      <button id="soEncerrar">Encerrar</button></div>` : ''}`;
  if (!aberto) return;
  const medicos = (state.catalog?.profissionais ?? []).filter((p) => !clin || p.categoria === 'medico');
  if ($('#soChegou')) $('#soChegou').onclick = run(async () => {
    const f = await ask('Chegada do time', '', [{ name: 'lider_id', label: clin ? 'Médico líder' : 'Responsável', options: medicos.map((m) => [m.id, m.nome]) }]);
    if (!f) return;
    soDetalhe(await api('POST', `/sos/calls/${c.id}/arrival`, f)); loadSos(false);
  });
  document.querySelectorAll('#soDet [data-so-ev]').forEach((b) => b.onclick = run(async () => {
    const tipo = b.dataset.soEv;
    const f = await ask(SO_EV[tipo], '<p class="muted small">Deixe o horário em branco para agora. Lançamento posterior: informe o horário real.</p>', [
      { name: 'hora', label: 'Horário (opcional)', type: 'time' }, { name: 'detalhe', label: ['medicacao', 'outro'].includes(tipo) ? 'Descrição' : 'Detalhe (dose, carga)',
        required: ['medicacao', 'outro'].includes(tipo) }]);
    if (!f) return;
    let em;
    if (f.hora) { const d = new Date(); const [h, m] = f.hora.split(':'); d.setHours(Number(h), Number(m), 0, 0); em = d.toISOString(); }
    soDetalhe(await api('POST', `/sos/calls/${c.id}/events`, { tipo, em, detalhe: f.detalhe || undefined })); loadSos(false);
  }));
  $('#soEncerrar').onclick = run(async () => {
    const f = await ask(`Encerrar ${c.codigo}`, c.cor === 'azul' ? '<p class="muted small">No código azul, ritmo inicial e debriefing são obrigatórios (exceto falso alarme).</p>' : '', [
      { name: 'desfecho', label: 'Desfecho', options: SO_DESF[c.cor] }, ...(c.cor === 'azul' ? [{ name: 'ritmo_inicial', label: 'Ritmo inicial', options: SO_RITMO }] : []),
      { name: 'debriefing', label: 'Debriefing (o que funcionou, o que melhorar)' }]);
    if (!f) return;
    const r = await api('POST', `/sos/calls/${c.id}/close`, { desfecho: f.desfecho, ritmo_inicial: f.ritmo_inicial || undefined, debriefing: f.debriefing || undefined });
    toast(`${r.codigo} encerrado${r.alertas.length ? `: ${r.alertas.join('; ')}` : ''}`, r.alertas.length > 0); soDetalhe(r); loadSos(false);
  });
};
const loadSos = run(async (fechar = true) => {
  const r = soCache = await api('GET', '/sos');
  const s = r.resumo;
  if (fechar !== false) $('#soDet').hidden = true;
  $('#soResumo').innerHTML = `<div class="${s.abertos ? 'err' : ''}"><b>${s.abertos}</b>chamados abertos</div><div><b>${s.azul_30_dias}</b>código azul (30 d)</div>
    <div><b>${s.amarelo_30_dias}</b>código amarelo (30 d)</div><div><b>${s.nao_clinicos_30_dias}</b>não clínicos (30 d)</div>
    <div><b>${s.tempo_medio_resposta_min != null ? `${num(s.tempo_medio_resposta_min, 1)} min` : '—'}</b>chegada média do time</div>
    <div class="${s.fora_da_meta_30_dias ? 'err' : ''}"><b>${s.fora_da_meta_30_dias}</b>fora da meta (30 d)</div><div><b>${s.rosc_30_dias}</b>retorno da circulação</div>
    <div><b>${s.obitos_30_dias}</b>óbitos</div><div class="${s.carrinhos_sem_checagem_hoje.length ? 'err' : ''}"><b>${s.carrinhos_sem_checagem_hoje.length}</b>carrinhos sem checagem hoje</div>`;
  const cols = [
    ['Chamado', (c) => `${soCor(c.cor)} <b>${esc(c.codigo)}</b><div class="sub">${dataHora(c.acionado.em)}</div>`],
    ['Local', (c) => `${esc(c.local)}${c.paciente ? `<div class="sub">${esc(c.paciente.nome)} · ${esc(c.paciente.prontuario ?? '')}</div>` : ''}`],
    ['Motivo', (c) => `${esc(c.motivo)}${c.alertas.length ? `<div class="sub ps-alerta">${esc(c.alertas.join('; '))}</div>` : ''}`],
    ['Situação', (c) => `${badge(c.situacao)}${c.desfecho ? `<div class="sub">${esc(c.desfecho.replaceAll('_', ' '))}</div>` : ''}`],
    ['', (c) => `<button class="sm${c.situacao !== 'encerrado' ? ' primary' : ''}" data-so-abrir="${c.id}">Abrir</button>`],
  ];
  $('#soAbertos').innerHTML = table(cols, r.abertos);
  $('#soEncerrados').innerHTML = table(cols, r.encerrados);
  $('#soCarrinhos').innerHTML = table([
    ['Carrinho', (x) => `<b>${esc(x.carrinho)}</b><div class="sub">lacre ${esc(x.lacre)}</div>`],
    ['Última checagem', (x) => `${dataHora(x.em)}${x.checado_hoje ? '' : ' <span class="ps-alerta">não checado hoje</span>'}<div class="sub">${esc(x.por)}</div>`],
    ['Situação', (x) => (x.ok ? badge('ok') : `<span class="ps-alerta">pendência</span><div class="sub">${esc(x.pendencias)}</div>`)],
  ], r.carrinhos);
  document.querySelectorAll('#tab-sos [data-so-abrir]').forEach((b) => b.onclick = run(async () => soDetalhe(await api('GET', `/sos/calls/${b.dataset.soAbrir}`))));
});
$('#soRefresh').onclick = () => loadSos();
$('#soAcionar').onclick = run(async () => {
  const p = ask('Acionar código', `<p class="muted small">Critérios do código amarelo</p><div class="sp-fatores">${Object.entries(SO_GAT).map(([k, v]) =>
    `<label><input type="checkbox" name="gat" value="${k}">${v}</label>`).join('')}</div>`, [
    { name: 'codigo', label: 'Código', options: Object.entries(SO_COR) }, { name: 'local', label: 'Local (setor, sala, poltrona)', required: true },
    { name: 'paciente', label: 'Prontuário (PR-…) ou atendimento, se houver' }, { name: 'motivo', label: 'O que está acontecendo', required: true }]);
  let gat = []; document.querySelectorAll('#modalBody [name=gat]').forEach((x) => x.onchange = () => { gat = [...document.querySelectorAll('#modalBody [name=gat]:checked')].map((y) => y.value); });
  const f = await p;
  if (!f) return;
  const ref = f.paciente.trim().toUpperCase();
  const c = await api('POST', '/sos/calls', { codigo: f.codigo, local: f.local, motivo: f.motivo, gatilhos: f.codigo === 'amarelo' ? gat : [],
    ...(ref ? (ref.startsWith('PR-') ? { prontuario: ref } : { atendimento: ref }) : {}) });
  toast(`${c.codigo} acionado: ${SO_COR[c.cor]}`, true); await loadSos(false); soDetalhe(c);
});
$('#soCarrinho').onclick = run(async () => {
  const sn = [['sim', 'Sim'], ['nao', 'Não']];
  const f = await ask('Checagem do carrinho de emergência', '<p class="muted small">Lacre, itens conforme a lista, teste do desfibrilador e validades. Qualquer "não" exige a pendência.</p>', [
    { name: 'carrinho', label: 'Carrinho', value: soCache?.carrinhos?.[0]?.carrinho ?? '', required: true }, { name: 'lacre', label: 'Número do lacre', required: true },
    { name: 'itens', label: 'Itens completos?', options: sn }, { name: 'desfib', label: 'Desfibrilador testado e ok?', options: sn },
    { name: 'validades', label: 'Validades ok?', options: sn }, { name: 'pendencias', label: 'Pendências' }]);
  if (!f) return;
  const r = await api('POST', '/sos/cart-checks', { carrinho: f.carrinho, lacre: f.lacre, itens_ok: f.itens === 'sim', desfibrilador_ok: f.desfib === 'sim',
    validades_ok: f.validades === 'sim', pendencias: f.pendencias || undefined });
  toast(r.ok ? 'Carrinho conferido' : 'Checagem registrada com pendência', !r.ok); loadSos();
});

// ------------------------------------------------------------------ Prontuário eletrônico
const PP_GRAV = { leve: 'leve', moderada: 'moderada', grave: 'grave', anafilaxia: 'anafilaxia' };
const PP_CAT = { medicamento: 'Medicamento', alimento: 'Alimento', latex: 'Látex', contraste: 'Contraste', outro: 'Outro' };
const PP_TIPO = { consulta: 'Consulta', evolucao: 'Evolução', intercorrencia: 'Intercorrência', orientacao: 'Orientação' };
const PP_TL = { agendamento: 'Agenda', quimioterapia: 'Quimioterapia', laboratorio: 'Laboratório', vacina: 'Vacina', nutricao: 'Nutrição', dieta: 'Dieta',
  antimicrobiano: 'Antimicrobiano', iras: 'IRAS', pronto_atendimento: 'Pronto atendimento', patologia: 'Patologia', transfusao: 'Transfusão',
  reacao_infusional: 'Reação infusional', radioterapia: 'Radioterapia', evolucao: 'Evolução', alergia: 'Alergia' };
function ppAlerg(l) { return (l ?? []).map((x) => ` <span class="pp-alerg pp-${esc(x.gravidade)}">⚠ ${esc(x.substancia)}</span>`).join(''); }
const ppData = (d) => d.split('-').reverse().join('/');
let ppAtual = null;
const ppAbrir = async (pr) => {
  const [r, tl] = await Promise.all([api('GET', `/records?prontuario=${encodeURIComponent(pr)}`),
    api('GET', `/records/timeline?prontuario=${encodeURIComponent(pr)}${$('#ppTipo').value ? `&tipo=${$('#ppTipo').value}` : ''}`)]);
  ppAtual = r.paciente.prontuario;
  $('#ppAcoes').hidden = false;
  const al = r.alergias;
  const lab = Object.entries(r.laboratorio ?? {}).map(([k, v]) => `${esc(k)} ${num(v.valor, v.valor < 100 ? 1 : 0)}`).join(' · ');
  $('#ppCab').innerHTML = `<h3 class="mn-h">${esc(r.paciente.nome)} <span class="muted small">${esc(r.paciente.prontuario)} · ${r.paciente.idade ?? '—'} anos · ${esc(r.paciente.convenio)}</span></h3>
    <p>${al.situacao === 'com_alergias' ? ppAlerg(al.ativas) : al.situacao === 'nega' ? '<span class="badge b-ok">nega alergias</span>'
      : '<span class="pp-alerg pp-grave">alergias não verificadas</span>'}${ihPrec(r.precaucoes)}${r.em_quimioterapia ? ' <span class="ih-prec">em quimioterapia</span>' : ''}</p>
    <p class="small">${r.nutricao ? `Nutrição: ${num(r.nutricao.peso, 1)} kg, IMC ${num(r.nutricao.imc, 1)}, NRS 2002 = ${r.nutricao.nrs}${r.nutricao.caquexia ? ', caquexia' : r.nutricao.em_risco ? ', em risco' : ''}${
      r.nutricao.dieta ? ` · dieta ${esc(r.nutricao.dieta.codigo)} (${esc(r.nutricao.dieta.via)})` : ''}` : 'Sem avaliação nutricional'}${lab ? ` · Exames (7 d): ${lab}` : ''}</p>`;
  $('#ppAlergias').innerHTML = table([
    ['Substância', (a) => `<b>${esc(a.substancia)}</b><div class="sub">${esc(PP_CAT[a.categoria])}</div>`], ['Reação', (a) => esc(a.reacao)],
    ['Gravidade', (a) => `<span class="pp-alerg pp-${esc(a.gravidade)}">${esc(PP_GRAV[a.gravidade])}</span>`],
    ['Registro', (a) => `${dataHora(a.registrado.em)}<div class="sub">${esc(a.registrado.por)}</div>`],
    ['', (a) => (a.situacao === 'ativa' ? `<button class="sm" data-pp-ainat="${a.id}">Inativar</button>` : `<span class="sub">inativada: ${esc(a.inativacao.motivo)}</span>`)],
  ], [...al.ativas, ...al.inativadas]);
  $('#ppProblemas').innerHTML = table([
    ['CID-10', (p) => `<b>${esc(p.cid10)}</b>`], ['Problema', (p) => `${esc(p.descricao)}${p.inicio ? `<div class="sub">desde ${ppData(p.inicio)}</div>` : ''}`],
    ['Situação', (p) => `${badge(p.situacao)}${p.resolucao ? `<div class="sub">${ppData(p.resolucao.data)}: ${esc(p.resolucao.observacao)}</div>` : ''}`],
    ['', (p) => (p.situacao === 'ativo' ? `<button class="sm" data-pp-pres="${p.id}">Resolver</button>` : '')],
  ], r.problemas);
  $('#ppEvolucoes').innerHTML = r.evolucoes.length ? r.evolucoes.map((e) => `<div class="pp-ev"><div><b>${esc(PP_TIPO[e.tipo] ?? e.tipo)}</b> · ${esc(e.codigo)} · ${dataHora(e.assinado.em)}
      · ${esc(e.profissional)}${e.atendimento ? ` · ${esc(e.atendimento)}` : ''} <button class="sm" data-pp-ad="${e.id}">Adendo</button></div>
      ${e.subjetivo ? `<p><b>S</b> ${esc(e.subjetivo)}</p>` : ''}${e.objetivo ? `<p><b>O</b> ${esc(e.objetivo)}</p>` : ''}<p><b>A</b> ${esc(e.avaliacao)}</p><p><b>P</b> ${esc(e.plano)}</p>
      ${e.adendos.map((d) => `<p class="pp-adendo"><b>Adendo ${esc(d.codigo)}</b> · ${dataHora(d.assinado.em)} · ${esc(d.profissional)}: ${esc(d.texto)}</p>`).join('')}
      <div class="sub">assinado por ${esc(e.assinado.por)}</div></div>`).join('') : '<p class="muted">Nenhuma evolução.</p>';
  $('#ppLinha').innerHTML = table([
    ['Data', (x) => dataHora(x.em)], ['Tipo', (x) => esc(PP_TL[x.tipo] ?? x.tipo)],
    ['Registro', (x) => `${esc(x.titulo ?? '')}${x.ref ? ` <span class="sub">${esc(x.ref)}</span>` : ''}${x.detalhe ? `<div class="sub">${esc(x.detalhe)}</div>` : ''}`],
    ['Situação', (x) => (x.situacao ? badge(x.situacao) : '')],
  ], tl.eventos);
  const q = (sel, fn) => document.querySelectorAll(`#tab-prontuario ${sel}`).forEach((b) => b.onclick = run(() => fn(b)));
  q('[data-pp-ainat]', async (b) => {
    const f = await ask('Inativar alergia', '<p class="muted small">Ex.: registrada por engano, teste de provocação negativo.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/records/allergies/${b.dataset.ppAinat}/inactivate`, f); toast('Alergia inativada'); ppAbrir(ppAtual);
  });
  q('[data-pp-pres]', async (b) => {
    const f = await ask('Resolver problema', '', [{ name: 'data', label: 'Data', type: 'date', value: today() }, { name: 'observacao', label: 'Observação', required: true }]);
    if (!f) return;
    await api('POST', `/records/problems/${b.dataset.ppPres}/resolve`, { data: f.data || undefined, observacao: f.observacao }); toast('Problema resolvido'); ppAbrir(ppAtual);
  });
  q('[data-pp-ad]', async (b) => {
    const f = await ask('Adendo', '<p class="muted small">A evolução assinada não se altera: a correção fica como adendo.</p>', [
      { name: 'profissional_id', label: 'Profissional', options: (state.catalog?.profissionais ?? []).map((m) => [m.id, m.nome]) }, { name: 'texto', label: 'Texto', required: true }]);
    if (!f) return;
    await api('POST', `/records/notes/${b.dataset.ppAd}/addendum`, f); toast('Adendo assinado'); ppAbrir(ppAtual);
  });
};
const loadRecord = run(async () => { if (ppAtual) await ppAbrir(ppAtual); });
$('#ppBuscar').onclick = run(async () => { const pr = $('#ppProntuario').value.trim().toUpperCase(); if (pr) await ppAbrir(pr); });
$('#ppProntuario').onkeydown = (e) => { if (e.key === 'Enter') $('#ppBuscar').click(); };
$('#ppTipo').onchange = run(async () => { if (ppAtual) await ppAbrir(ppAtual); });
$('#ppAlergia').onclick = run(async () => {
  const f = await ask('Registrar alergia', '', [{ name: 'substancia', label: 'Substância', required: true }, { name: 'categoria', label: 'Categoria', options: Object.entries(PP_CAT) },
    { name: 'reacao', label: 'Reação', required: true }, { name: 'gravidade', label: 'Gravidade', options: Object.entries(PP_GRAV) }]);
  if (!f) return;
  await api('POST', '/records/allergies', { prontuario: ppAtual, ...f }); toast('Alergia registrada'); ppAbrir(ppAtual);
});
$('#ppNega').onclick = run(async () => {
  const f = await ask('Nega alergias', '<p>Registrar que o paciente nega alergias conhecidas?</p>', []);
  if (!f) return;
  await api('POST', '/records/no-known-allergies', { prontuario: ppAtual }); toast('Registrado: nega alergias'); ppAbrir(ppAtual);
});
$('#ppProblema').onclick = run(async () => {
  const f = await ask('Problema (CID-10)', '', [{ name: 'cid10', label: 'CID-10 (ex.: C50.9)', required: true }, { name: 'descricao', label: 'Descrição', required: true },
    { name: 'inicio', label: 'Início', type: 'date' }]);
  if (!f) return;
  await api('POST', '/records/problems', { prontuario: ppAtual, cid10: f.cid10, descricao: f.descricao, inicio: f.inicio || undefined }); toast('Problema registrado'); ppAbrir(ppAtual);
});
$('#ppEvoluir').onclick = run(async () => {
  const f = await ask('Evolução clínica (SOAP)', '<p class="muted small">Ao salvar, a evolução fica assinada e não se altera; correções entram como adendo.</p>', [
    { name: 'profissional_id', label: 'Profissional', options: (state.catalog?.profissionais ?? []).map((m) => [m.id, m.nome]) },
    { name: 'tipo', label: 'Tipo', options: Object.entries(PP_TIPO) }, { name: 'subjetivo', label: 'S · subjetivo (queixas)' }, { name: 'objetivo', label: 'O · objetivo (exame)' },
    { name: 'avaliacao', label: 'A · avaliação', required: true }, { name: 'plano', label: 'P · plano', required: true }]);
  if (!f) return;
  const e = await api('POST', '/records/notes', { prontuario: ppAtual, profissional_id: f.profissional_id, tipo: f.tipo, subjetivo: f.subjetivo || undefined,
    objetivo: f.objetivo || undefined, avaliacao: f.avaliacao, plano: f.plano });
  toast(`${e.codigo} assinada`); ppAbrir(ppAtual);
});

// ------------------------------------------------------------------ Nutrição
const NU_SINT = { anorexia: 'Anorexia', nausea: 'Náusea', vomito: 'Vômito', mucosite: 'Mucosite', diarreia: 'Diarreia', constipacao: 'Constipação',
  disgeusia: 'Disgeusia', xerostomia: 'Xerostomia', disfagia: 'Disfagia', saciedade_precoce: 'Saciedade precoce' };
const NU_REST = { sem_lactose: 'Sem lactose', hipossodica: 'Hipossódica', para_diabetico: 'Para diabético', sem_gluten: 'Sem glúten', hiperproteica: 'Hiperproteica',
  laxativa: 'Laxativa', obstipante: 'Obstipante', baixa_carga_microbiana: 'Baixa carga microbiana' };
const NU_CONS = { geral: 'Geral', branda: 'Branda', pastosa: 'Pastosa', liquida_pastosa: 'Líquido-pastosa', liquida: 'Líquida' };
const NU_ACESSO = { sonda_nasoenteral: 'Sonda nasoenteral', sonda_nasogastrica: 'Sonda nasogástrica', gastrostomia: 'Gastrostomia', jejunostomia: 'Jejunostomia' };
const NU_GRAV = [['0', '0 · ausente'], ['1', '1 · leve (câncer, doença crônica)'], ['2', '2 · moderada (cirurgia abdominal grande, neoplasia hematológica)'],
  ['3', '3 · grave (TMO, UTI)']];
const nuData = (d) => d.split('-').reverse().join('/');
const nuChecks = (nome, mapa) => `<div class="sp-fatores">${Object.entries(mapa).map(([k, v]) => `<label><input type="checkbox" name="${nome}" value="${k}">${v}</label>`).join('')}</div>`;
const nuMarcados = (nome) => [...document.querySelectorAll(`#modalBody [name=${nome}]:checked`)].map((x) => x.value);
const nuDieta = (d) => (d.via === 'enteral' ? `Enteral · ${esc(d.enteral.formula)} ${d.enteral.volume_ml_dia} mL/dia · ${esc(NU_ACESSO[d.enteral.acesso])}`
  : `Oral ${esc(NU_CONS[d.consistencia] ?? '')}${d.restricoes.length ? ` · ${d.restricoes.map((r) => esc(NU_REST[r])).join(', ')}` : ''}${
    d.suplemento ? ` · ${esc(d.suplemento.nome)} ${d.suplemento.ml} mL ${d.suplemento.vezes_dia}x/dia` : ''}`);
const nuHistorico = async (pr) => {
  const h = await api('GET', `/nutrition/patient?prontuario=${encodeURIComponent(pr)}`);
  $('#nuDet').hidden = false;
  $('#nuDet').innerHTML = `<h3 class="mn-h">${esc(h.paciente.nome)} <span class="muted small">${esc(h.paciente.prontuario ?? '')}</span></h3>
    <p class="small">Peso: ${h.peso.map((x) => `${new Date(x.em).toLocaleDateString('pt-BR')} <b>${num(x.peso, 1)} kg</b> (IMC ${num(x.imc, 1)})`).join(' → ') || '—'}</p>
    ${table([
      ['Avaliação', (a) => `<b>${esc(a.codigo)}</b><div class="sub">${dataHora(a.em)} · ${esc(a.nutricionista)}</div>`],
      ['Medidas', (a) => `${num(a.peso, 1)} kg · IMC ${num(a.imc, 1)}${a.perda_pct != null ? `<div class="sub">perda ${num(a.perda_pct, 1)}% em ${a.periodo_perda_meses} m</div>` : ''}`],
      ['NRS 2002', (a) => `<b>${a.nrs.total}</b> (${a.nrs.estado_nutricional}+${a.nrs.gravidade}+${a.nrs.idade})${a.em_risco ? ` ${badge('em_risco')}` : ''}${a.caquexia ? ' <span class="ps-alerta">caquexia</span>' : ''}`],
      ['Metas', (a) => `${a.metas.kcal} kcal (${num(a.metas.kcal_kg, 1)}/kg)<div class="sub">${a.metas.proteina_g} g proteína (${num(a.metas.proteina_g_kg, 1)}/kg)</div>`],
      ['Conduta', (a) => `${esc(a.conduta)}${a.sintomas.length ? `<div class="sub">${a.sintomas.map((x) => esc(NU_SINT[x])).join(', ')}</div>` : ''}`],
    ], h.avaliacoes)}
    <h3 class="mn-h">Prescrições dietéticas</h3>
    ${table([
      ['Prescrição', (d) => `<b>${esc(d.codigo)}</b><div class="sub">${dataHora(d.prescrito.em)} · ${esc(d.prescritor)}</div>`], ['Dieta', (d) => nuDieta(d)],
      ['Oferta', (d) => `${d.kcal_dia} kcal · ${d.proteina_g_dia} g<div class="sub">${d.cobertura.kcal_pct}% / ${d.cobertura.proteina_pct}% da meta</div>`],
      ['Situação', (d) => `${badge(d.situacao)}${d.encerramento ? `<div class="sub">${esc(d.encerramento.motivo)}</div>` : ''}`],
    ], h.prescricoes)}`;
};
const loadNutrition = run(async () => {
  const r = await api('GET', '/nutrition');
  const s = r.resumo;
  $('#nuResumo').innerHTML = `<div><b>${s.avaliacoes_hoje}</b>avaliações hoje</div><div class="${s.em_risco ? 'err' : ''}"><b>${s.em_risco}</b>em risco (NRS ≥ 3)</div>
    <div class="${s.caquexia ? 'err' : ''}"><b>${s.caquexia}</b>com caquexia</div><div class="${s.em_risco_sem_dieta ? 'err' : ''}"><b>${s.em_risco_sem_dieta}</b>em risco sem dieta</div>
    <div class="${s.reavaliacoes_vencidas ? 'err' : ''}"><b>${s.reavaliacoes_vencidas}</b>reavaliações vencidas</div><div><b>${s.dietas_ativas}</b>dietas ativas</div>
    <div><b>${s.com_suplemento}</b>com suplemento</div><div><b>${s.enterais}</b>enterais</div>`;
  $('#nuPacientes').innerHTML = table([
    ['Paciente', (a) => `${esc(a.paciente.nome)}<div class="sub">${esc(a.paciente.prontuario ?? '')}</div>`],
    ['Última avaliação', (a) => `${esc(a.codigo)} · ${new Date(a.em).toLocaleDateString('pt-BR')}<div class="sub">${num(a.peso, 1)} kg · IMC ${num(a.imc, 1)}</div>`],
    ['NRS 2002', (a) => `<b>${a.nrs.total}</b>${a.em_risco ? ` ${badge('em_risco')}` : ''}${a.caquexia ? ' <span class="ps-alerta">caquexia</span>' : ''}${
      a.alertas.length ? `<div class="sub ps-alerta">${esc(a.alertas.join('; '))}</div>` : ''}`],
    ['Reavaliar', (a) => `${nuData(a.reavaliar_em)}${a.reavaliacao_vencida ? ' <span class="ps-alerta">vencida</span>' : ''}`],
    ['Dieta', (a) => (a.dieta ? esc(a.dieta) : '<span class="muted">sem dieta ativa</span>')],
    ['', (a) => `<button class="sm" data-nu-hist="${esc(a.paciente.prontuario ?? '')}">Histórico</button>`],
  ], r.pacientes);
  $('#nuDietas').innerHTML = table([
    ['Prescrição', (d) => `<b>${esc(d.codigo)}</b><div class="sub">${esc(d.prescritor)} · desde ${nuData(d.inicio)}</div>`],
    ['Paciente', (d) => `${esc(d.paciente.nome)}<div class="sub">${esc(d.paciente.prontuario ?? '')}</div>`],
    ['Dieta', (d) => `${nuDieta(d)}${d.alertas.length ? `<div class="sub ps-alerta">${esc(d.alertas.join('; '))}</div>` : ''}`],
    ['Oferta', (d) => `${d.kcal_dia} kcal · ${d.proteina_g_dia} g`],
    ['', (d) => `<button class="sm" data-nu-susp="${d.id}">Suspender</button>`],
  ], r.dietas);
  const q = (sel, fn) => document.querySelectorAll(`#tab-nutricao ${sel}`).forEach((b) => b.onclick = run(() => fn(b)));
  q('[data-nu-hist]', (b) => nuHistorico(b.dataset.nuHist));
  q('[data-nu-susp]', async (b) => {
    const f = await ask('Suspender a dieta', '', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/nutrition/diets/${b.dataset.nuSusp}/suspend`, f); toast('Dieta suspensa'); loadNutrition();
  });
});
$('#nuRefresh').onclick = () => loadNutrition();
$('#nuHist').onclick = run(async () => {
  const f = await ask('Histórico nutricional', '', [{ name: 'prontuario', label: 'Prontuário (PR-…)', required: true }]);
  if (f) await nuHistorico(f.prontuario.trim().toUpperCase());
});
$('#nuAvaliar').onclick = run(async () => {
  const nutris = (state.catalog?.profissionais ?? []).filter((p) => p.categoria === 'nutricionista');
  const p = ask('Avaliação nutricional', `<p class="muted small">O sistema calcula IMC, perda de peso, NRS 2002 (≥ 3 = em risco) e caquexia (perda &gt; 5% em 6 meses, ou IMC &lt; 20 com perda &gt; 2%).
    Metas usuais: 25 a 30 kcal/kg e acima de 1 g/kg de proteína.</p><p class="muted small">Sintomas</p>${nuChecks('sint', NU_SINT)}`, [
    { name: 'prontuario', label: 'Prontuário (PR-…)', required: true }, { name: 'nutricionista_id', label: 'Nutricionista', options: nutris.map((m) => [m.id, m.nome]) },
    { name: 'peso', label: 'Peso atual (kg)', type: 'number', step: '0.1', required: true }, { name: 'altura', label: 'Altura (cm)', type: 'number', step: '0.1', required: true },
    { name: 'peso_habitual', label: 'Peso habitual (kg), se mudou', type: 'number', step: '0.1' }, { name: 'meses', label: 'Em quantos meses', type: 'number', step: '1' },
    { name: 'ingestao', label: 'Ingestão na última semana (% do habitual)', type: 'number', step: '1', value: '100', required: true },
    { name: 'comprometida', label: 'Condição geral comprometida?', options: [['nao', 'Não'], ['sim', 'Sim']] },
    { name: 'gravidade', label: 'Gravidade da doença (NRS 2002)', options: NU_GRAV }, { name: 'idade', label: 'Idade (se não houver data de nascimento)', type: 'number', step: '1' },
    { name: 'kcal', label: 'Meta de energia (kcal/dia)', type: 'number', step: '1', required: true },
    { name: 'prot', label: 'Meta de proteína (g/dia)', type: 'number', step: '1', required: true }, { name: 'conduta', label: 'Conduta', required: true }]);
  $('#modalBody [name=gravidade]').value = '1';
  $('#modalBody [name=peso]').oninput = () => { const kg = Number($('#modalBody [name=peso]').value);
    if (kg > 0) { $('#modalBody [name=kcal]').value = Math.round(kg * 30); $('#modalBody [name=prot]').value = Math.round(kg * 1.2); } };
  let sint = []; document.querySelectorAll('#modalBody [name=sint]').forEach((x) => x.onchange = () => { sint = nuMarcados('sint'); });
  const f = await p;
  if (!f) return;
  const a = await api('POST', '/nutrition/assessments', { prontuario: f.prontuario.trim().toUpperCase(), nutricionista_id: f.nutricionista_id, peso: Number(f.peso),
    altura: Number(f.altura), peso_habitual: f.peso_habitual ? Number(f.peso_habitual) : undefined, periodo_perda_meses: f.meses ? Number(f.meses) : undefined,
    ingestao_pct: Number(f.ingestao), condicao_geral_comprometida: f.comprometida === 'sim', sintomas: sint, gravidade: Number(f.gravidade),
    idade: f.idade ? Number(f.idade) : undefined, meta_kcal: Number(f.kcal), meta_proteina_g: Number(f.prot), conduta: f.conduta });
  toast(`${a.codigo}: NRS 2002 = ${a.nrs.total}${a.em_risco ? ' (em risco)' : ''}${a.caquexia ? ', caquexia' : ''}`, a.em_risco || a.caquexia);
  loadNutrition(); nuHistorico(a.paciente.prontuario);
});
$('#nuDieta').onclick = run(async () => {
  const pres = (state.catalog?.profissionais ?? []).filter((p) => ['nutricionista', 'medico'].includes(p.categoria))
    .sort((x, y) => (x.categoria === 'nutricionista' ? 0 : 1) - (y.categoria === 'nutricionista' ? 0 : 1));
  const p = ask('Prescrição dietética', `<p class="muted small">Parte da avaliação nutricional dos últimos 30 dias e substitui a dieta ativa do paciente.</p>
    <p class="muted small">Restrições (via oral)</p>${nuChecks('rest', NU_REST)}`, [
    { name: 'prontuario', label: 'Prontuário (PR-…)', required: true }, { name: 'prescritor_id', label: 'Prescritor', options: pres.map((m) => [m.id, m.nome]) },
    { name: 'via', label: 'Via', options: [['oral', 'Oral'], ['enteral', 'Enteral']] }, { name: 'consistencia', label: 'Consistência (oral)', options: Object.entries(NU_CONS) },
    { name: 'sup', label: 'Suplemento (nome, se houver)' }, { name: 'sup_ml', label: 'Suplemento: mL por vez', type: 'number', step: '1' },
    { name: 'sup_vezes', label: 'Suplemento: vezes ao dia', type: 'number', step: '1' },
    { name: 'formula', label: 'Fórmula (enteral)' }, { name: 'volume', label: 'Volume (mL/dia, enteral)', type: 'number', step: '1' },
    { name: 'acesso', label: 'Acesso (enteral)', options: Object.entries(NU_ACESSO) },
    { name: 'kcal', label: 'Energia (kcal/dia)', type: 'number', step: '1', required: true }, { name: 'prot', label: 'Proteína (g/dia)', type: 'number', step: '1', required: true },
    { name: 'observacao', label: 'Observação' }]);
  let rest = []; document.querySelectorAll('#modalBody [name=rest]').forEach((x) => x.onchange = () => { rest = nuMarcados('rest'); });
  const f = await p;
  if (!f) return;
  const oral = f.via === 'oral';
  const d = await api('POST', '/nutrition/diets', { prontuario: f.prontuario.trim().toUpperCase(), prescritor_id: f.prescritor_id, via: f.via,
    consistencia: oral ? f.consistencia : undefined, restricoes: oral ? rest : [],
    suplemento: f.sup ? { nome: f.sup, ml: Number(f.sup_ml), vezes_dia: Number(f.sup_vezes) } : undefined,
    enteral: oral ? undefined : { formula: f.formula, volume_ml_dia: Number(f.volume), acesso: f.acesso },
    kcal_dia: Number(f.kcal), proteina_g_dia: Number(f.prot), observacao: f.observacao || undefined });
  toast(`${d.codigo} prescrita${d.substituiu.length ? ` (substitui ${d.substituiu.join(', ')})` : ''}${d.alertas.length ? `: ${d.alertas.join('; ')}` : ''}`, d.alertas.length > 0);
  loadNutrition();
});

// ------------------------------------------------------------------ Imunização
const imData = (d) => (d ? d.split('-').reverse().join('/') : '—');
let imCache = null;
const imLotes = () => (imCache?.vacinas ?? []).flatMap((v) => v.lotes.filter((l) => !l.descartado && !l.vencido && l.doses_disponiveis > 0)
  .map((l) => [l.id, `${v.nome} · lote ${l.lote} (val. ${imData(l.validade)}, ${l.doses_disponiveis} doses)`]));
const imCarteira = async (pr) => {
  const c = await api('GET', `/immunization/card?prontuario=${encodeURIComponent(pr)}`);
  $('#imDet').hidden = false;
  $('#imDet').innerHTML = `<h3 class="mn-h">Carteira de ${esc(c.paciente.nome)} <span class="muted small">${esc(c.paciente.prontuario ?? '')}</span></h3>
    ${c.em_quimioterapia ? `<p class="small ps-alerta">Em quimioterapia (${esc(c.em_quimioterapia)}): vacinas de vírus vivo só com liberação médica.</p>` : ''}
    ${table([
      ['Vacina', (e) => `<b>${esc(e.vacina)}</b>${e.tipo === 'viva' ? ' <span class="ih-prec">vírus vivo</span>' : ''}`],
      ['Doses', (e) => (e.anual ? `${e.doses_aplicadas} (anual)` : `${e.doses_aplicadas}/${e.doses_esquema}`)],
      ['Situação', (e) => (e.completo ? badge('completo') : e.doses_aplicadas ? badge('incompleto') : '<span class="muted">não iniciada</span>')],
      ['Próxima a partir de', (e) => (e.contraindicada_agora && !e.completo ? '<span class="ps-alerta">contraindicada agora</span>' : imData(e.proxima_a_partir_de))],
    ], c.esquemas)}
    <h3 class="mn-h">Doses aplicadas</h3>
    ${table([
      ['Data', (d) => dataHora(d.em)], ['Vacina', (d) => `<b>${esc(d.vacina)}</b> · dose ${d.dose}`],
      ['Lote', (d) => `${esc(d.lote)}<div class="sub">${esc(d.fabricante)}</div>`], ['Local', (d) => esc(d.local)], ['Enfermeiro', (d) => esc(d.enfermeiro)],
      ['Liberação', (d) => (d.liberacao_viva ? `${esc(d.liberacao_viva.medico)}<div class="sub">${esc(d.liberacao_viva.justificativa)}</div>` : '')],
    ], c.doses)}`;
};
const loadImmun = run(async () => {
  const r = imCache = await api('GET', '/immunization');
  const s = r.resumo, admin = state.me?.papel === 'admin', farm = admin || state.me?.papel === 'farmacia';
  $('#imResumo').innerHTML = `<div><b>${s.aplicacoes_hoje}</b>aplicações hoje</div><div><b>${s.aplicacoes_30_dias}</b>aplicações (30 d)</div>
    <div class="${s.liberacoes_viva_30_dias ? 'err' : ''}"><b>${s.liberacoes_viva_30_dias}</b>vacina viva liberada (30 d)</div>
    <div class="${s.lotes_vencendo_30_dias ? 'err' : ''}"><b>${s.lotes_vencendo_30_dias}</b>lotes vencendo (30 d)</div>
    <div class="${s.lotes_vencidos_com_doses ? 'err' : ''}"><b>${s.lotes_vencidos_com_doses}</b>lotes vencidos com doses</div>
    <div><b>${s.vacinas_sem_estoque}</b>vacinas sem estoque</div><div class="${s.leituras_fora_7_dias ? 'err' : ''}"><b>${s.leituras_fora_7_dias}</b>leituras fora de 2–8 °C (7 d)</div>
    <div class="${s.equipamentos_sem_leitura_hoje.length ? 'err' : ''}"><b>${s.equipamentos_sem_leitura_hoje.length}</b>câmaras sem leitura hoje</div>`;
  $('#imPadrao').hidden = !admin || r.vacinas.length > 0;
  $('#imLote').hidden = !farm;
  $('#imVacinas').innerHTML = r.vacinas.length ? table([
    ['Vacina', (v) => `<b>${esc(v.nome)}</b>${v.tipo === 'viva' ? ' <span class="ih-prec">vírus vivo</span>' : ''}<div class="sub">${esc(v.via)} · ${v.anual ? 'anual' : `${v.doses} dose(s)`}${v.intervalo_dias ? ` · intervalo ${v.intervalo_dias} d` : ''}</div>`],
    ['Estoque', (v) => `<b>${v.estoque}</b> doses`],
    ['Lotes', (v) => v.lotes.map((l) => `<div class="sub">${esc(l.lote)} · val. ${imData(l.validade)} · ${l.doses_disponiveis}/${l.doses_recebidas}${l.vencido ? ' <span class="ps-alerta">vencido</span>' : ''}${farm ? ` <button class="sm" data-im-desc="${l.id}">Descartar</button>` : ''}</div>`).join('') || '<span class="muted">—</span>'],
  ], r.vacinas) : '<p class="muted">Nenhuma vacina cadastrada. O administrador carrega o catálogo padrão e revisa.</p>';
  $('#imAplic').innerHTML = table([
    ['Data', (a) => dataHora(a.em)], ['Paciente', (a) => `${esc(a.paciente)}<div class="sub">${esc(a.prontuario ?? '')}</div>`],
    ['Vacina', (a) => `<b>${esc(a.vacina)}</b> · dose ${a.dose}${a.liberacao_viva ? ' <span class="ps-alerta">liberação médica</span>' : ''}`], ['Lote', (a) => esc(a.lote)],
    ['', (a) => (a.prontuario ? `<button class="sm" data-im-cart="${esc(a.prontuario)}">Carteira</button>` : '')],
  ], r.aplicacoes);
  $('#imFrio').innerHTML = table([
    ['Leitura', (x) => `${dataHora(x.em)}<div class="sub">${esc(x.registrado_por)}</div>`], ['Equipamento', (x) => esc(x.equipamento)],
    ['Atual / mín / máx', (x) => `${num(x.atual, 1)} / ${num(x.minima, 1)} / ${num(x.maxima, 1)} °C`],
    ['', (x) => (x.fora_da_faixa ? `<span class="ps-alerta">fora de 2–8 °C</span><div class="sub">${esc(x.conduta)}</div>` : badge('ok'))],
  ], r.leituras);
  const q = (sel, fn) => document.querySelectorAll(`#tab-imunizacao ${sel}`).forEach((b) => b.onclick = run(() => fn(b)));
  q('[data-im-cart]', (b) => imCarteira(b.dataset.imCart));
  q('[data-im-desc]', async (b) => {
    const f = await ask('Descartar lote', '<p class="muted small">As doses restantes saem do estoque.</p>', [{ name: 'motivo', label: 'Motivo (ex.: excursão de temperatura, vencimento)', required: true }]);
    if (!f) return;
    await api('POST', `/immunization/lots/${b.dataset.imDesc}/discard`, f); toast('Lote descartado'); loadImmun();
  });
});
$('#imRefresh').onclick = () => loadImmun();
$('#imPadrao').onclick = run(async () => {
  const r = await api('POST', '/immunization/vaccines/default', {}); toast(`${r.incluidas} vacina(s) incluída(s): revise doses e intervalos`); loadImmun();
});
$('#imLote').onclick = run(async () => {
  const f = await ask('Receber lote', '', [{ name: 'vacina_id', label: 'Vacina', options: (imCache?.vacinas ?? []).filter((v) => v.ativa).map((v) => [v.id, v.nome]) },
    { name: 'lote', label: 'Lote', required: true }, { name: 'fabricante', label: 'Fabricante', required: true },
    { name: 'validade', label: 'Validade', type: 'date', required: true }, { name: 'doses', label: 'Doses', type: 'number', step: '1', required: true }]);
  if (!f) return;
  await api('POST', '/immunization/lots', { ...f, doses: Number(f.doses) }); toast('Lote recebido'); loadImmun();
});
$('#imAplicar').onclick = run(async () => {
  const enf = (state.catalog?.profissionais ?? []).filter((p) => p.categoria === 'enfermeiro');
  const medicos = (state.catalog?.profissionais ?? []).filter((p) => p.categoria === 'medico');
  const f = await ask('Aplicar vacina', '<p class="muted small">Vacina de vírus vivo em paciente em quimioterapia exige liberação médica com justificativa.</p>', [
    { name: 'prontuario', label: 'Prontuário (PR-…)', required: true }, { name: 'lote_id', label: 'Vacina e lote', options: imLotes() },
    { name: 'local', label: 'Local da aplicação', value: 'Deltoide esquerdo', required: true }, { name: 'profissional_id', label: 'Enfermeiro', options: enf.map((m) => [m.id, m.nome]) },
    { name: 'medico_id', label: 'Liberação de vacina viva: médico', options: [['', '—'], ...medicos.map((m) => [m.id, m.nome])] },
    { name: 'justificativa', label: 'Liberação de vacina viva: justificativa' }]);
  if (!f) return;
  const v = imCache.vacinas.find((x) => x.lotes.some((l) => l.id === f.lote_id));
  const c = await api('POST', '/immunization/applications', { prontuario: f.prontuario.trim().toUpperCase(), vacina_id: v?.id, lote_id: f.lote_id, local: f.local,
    profissional_id: f.profissional_id, liberacao_viva: f.medico_id ? { medico_id: f.medico_id, justificativa: f.justificativa } : undefined });
  toast(`${c.doses[0].vacina}: dose ${c.doses[0].dose} registrada`); loadImmun(); imCarteira(c.paciente.prontuario);
});
$('#imCarteira').onclick = run(async () => {
  const f = await ask('Carteira de vacinação', '', [{ name: 'prontuario', label: 'Prontuário (PR-…)', required: true }]);
  if (f) await imCarteira(f.prontuario.trim().toUpperCase());
});
$('#imTemp').onclick = run(async () => {
  const f = await ask('Leitura da câmara de vacinas', '<p class="muted small">Faixa 2 a 8 °C. Fora dela, a conduta é obrigatória.</p>', [
    { name: 'equipamento', label: 'Equipamento', value: 'Câmara de vacinas 1', required: true },
    { name: 'atual', label: 'Atual (°C)', type: 'number', step: '0.1', required: true }, { name: 'minima', label: 'Mínima (°C)', type: 'number', step: '0.1', required: true },
    { name: 'maxima', label: 'Máxima (°C)', type: 'number', step: '0.1', required: true }, { name: 'conduta', label: 'Conduta (se fora da faixa)' }]);
  if (!f) return;
  const r = await api('POST', '/immunization/cold-chain', { equipamento: f.equipamento, atual: Number(f.atual), minima: Number(f.minima), maxima: Number(f.maxima), conduta: f.conduta || undefined });
  toast(r.fora_da_faixa ? 'Leitura fora da faixa registrada com conduta' : 'Leitura registrada', r.fora_da_faixa); loadImmun();
});

// ------------------------------------------------------------------ CCIH
const IH_PREC = { contato: 'Precaução de contato', goticulas: 'Precaução por gotículas', aerossois: 'Precaução por aerossóis', protetora: 'Isolamento protetor' };
const ihPrec = (l) => (l ?? []).map((x) => ` <span class="ih-prec">${esc(IH_PREC[x.tipo] ?? x.tipo)}</span>`).join('');
const IH_SITIO = { neutropenia_febril: 'Neutropenia febril', corrente_sanguinea: 'Corrente sanguínea', pulmonar: 'Pulmonar', urinaria: 'Urinária',
  pele_partes_moles: 'Pele e partes moles', abdominal: 'Abdominal', sitio_cirurgico: 'Sítio cirúrgico', outro: 'Outro' };
const IH_IND = { empirica: 'empírica', terapeutica: 'terapêutica', profilatica: 'profilática' };
const IH_DISP = { nenhum: 'sem dispositivo', cateter_central: 'cateter venoso central', cateter_implantado: 'cateter totalmente implantado', picc: 'PICC',
  sonda_vesical: 'sonda vesical', ventilacao: 'ventilação mecânica' };
const IH_RES = { nenhuma: 'sem resistência', mrsa: 'MRSA', vre: 'VRE', esbl: 'ESBL', kpc: 'KPC', carbapenem_resistente: 'resistente a carbapenêmico', outra_mr: 'outra multirresistência' };
const ihData = (d) => d.split('-').reverse().join('/');
const ihPacRef = (f) => { const r = f.paciente.trim().toUpperCase(); return r.startsWith('PR-') ? { prontuario: r } : { atendimento: r }; };
let ihCache = null;
const loadCcih = run(async () => {
  const r = ihCache = await api('GET', '/ccih');
  const s = r.resumo, admin = state.me?.papel === 'admin';
  $('#ihResumo').innerHTML = `<div class="${s.atb_aguardando ? 'err' : ''}"><b>${s.atb_aguardando}</b>antimicrobianos aguardando</div><div><b>${s.atb_em_uso}</b>em uso</div>
    <div class="${s.revisao_3_dia_pendente ? 'err' : ''}"><b>${s.revisao_3_dia_pendente}</b>revisão do 3º dia pendente</div><div class="${s.passou_da_duracao ? 'err' : ''}"><b>${s.passou_da_duracao}</b>passaram da duração</div>
    <div><b>${s.iras_em_investigacao}</b>IRAS em investigação</div><div><b>${s.ics_cateter_30_dias}</b>infecção de cateter (30 d)</div>
    <div><b>${s.germes_mr_30_dias}</b>germes multirresistentes (30 d)</div><div><b>${s.precaucoes_ativas}</b>precauções ativas</div>`;
  $('#ihAtbLista').innerHTML = table([
    ['Pedido', (a) => `<b>${esc(a.codigo)}</b><div class="sub">${dataHora(a.solicitado.em)} · ${esc(a.prescritor)}</div>`],
    ['Paciente', (a) => `${esc(a.paciente.nome)}<div class="sub">${esc(a.paciente.prontuario ?? '')}</div>`],
    ['Antimicrobiano', (a) => `<b>${esc(a.droga)}</b> ${esc(a.dose)} ${esc(a.via)}<div class="sub">${IH_IND[a.indicacao]} · ${esc(IH_SITIO[a.sitio])} · ${a.dias_previstos} dias desde ${ihData(a.inicio)}${a.dia_atual ? ` · D${a.dia_atual}` : ''}</div>${a.alertas.length ? `<div class="sub ps-alerta">${esc(a.alertas.join('; '))}</div>` : ''}`],
    ['Situação', (a) => `${badge(a.situacao)}${a.revisao ? `<div class="sub">revisão: ${esc(a.revisao.conduta)}</div>` : ''}`],
    ['', (a) => `<div class="actions">${a.situacao === 'aguardando' && admin ? `<button class="sm primary" data-ih-dec="${a.id}">Decidir</button>` : ''}${
      a.situacao === 'aprovada' ? `<button class="sm${!a.revisao ? ' primary' : ''}" data-ih-rev="${a.id}">Revisar</button><button class="sm" data-ih-fim="${a.id}">Encerrar</button>` : ''}</div>`],
  ], r.antimicrobianos);
  $('#ihCasos').innerHTML = table([
    ['Caso', (c) => `<b>${esc(c.codigo)}</b><div class="sub">início ${ihData(c.inicio)}</div>`],
    ['Paciente', (c) => `${esc(c.paciente.nome)}<div class="sub">${esc(c.paciente.prontuario ?? '')}${c.atendimento ? ` · ${esc(c.atendimento)}` : ''}</div>`],
    ['Infecção', (c) => `<b>${esc(IH_SITIO[c.sitio])}</b> · ${esc(IH_DISP[c.dispositivo])}${c.microrganismo ? `<div class="sub">${esc(c.microrganismo)} · ${esc(IH_RES[c.resistencia])}</div>` : ''}`],
    ['Situação', (c) => `${badge(c.situacao)}${c.fechamento ? `<div class="sub">${esc(c.fechamento.criterio)}</div>` : ''}`],
    ['', (c) => (c.situacao === 'investigacao' && admin ? `<button class="sm" data-ih-fec="${c.id}">Confirmar ou descartar</button>` : '')],
  ], r.casos);
  $('#ihPrecLista').innerHTML = table([
    ['Paciente', (x) => `${esc(x.paciente.nome)}<div class="sub">${esc(x.paciente.prontuario ?? '')}</div>`],
    ['Precaução', (x) => `${ihPrec([x])}<div class="sub">${esc(x.motivo)}</div>`],
    ['Desde', (x) => `${dataHora(x.inicio.em)}<div class="sub">${esc(x.inicio.por)}</div>`],
    ['', (x) => (admin ? `<button class="sm" data-ih-pfim="${x.id}">Encerrar</button>` : '')],
  ], r.precaucoes);
  const q = (sel, fn) => document.querySelectorAll(`#tab-ccih ${sel}`).forEach((b) => b.onclick = run(() => fn(b)));
  q('[data-ih-dec]', async (b) => {
    const a = r.antimicrobianos.find((x) => x.id === b.dataset.ihDec);
    const f = await ask(`Decidir ${a.codigo}`, `<p class="small"><b>${esc(a.droga)}</b> ${esc(a.dose)} · ${IH_IND[a.indicacao]} · ${esc(IH_SITIO[a.sitio])} · ${a.dias_previstos} dias
      · cultura ${a.cultura_coletada ? 'coletada' : 'não coletada'}<br>${esc(a.justificativa)}</p>${a.alertas.length ? `<p class="small ps-alerta">${esc(a.alertas.join('; '))}</p>` : ''}`, [
      { name: 'decisao', label: 'Decisão', options: [['aprovada', 'Aprovar'], ['reprovada', 'Reprovar']] }, { name: 'observacao', label: 'Recomendação da CCIH' }]);
    if (!f) return;
    await api('POST', `/ccih/antimicrobials/${a.id}/decide`, { decisao: f.decisao, observacao: f.observacao || undefined });
    toast(f.decisao === 'aprovada' ? 'Antimicrobiano aprovado' : 'Antimicrobiano reprovado', f.decisao !== 'aprovada'); loadCcih();
  });
  q('[data-ih-rev]', async (b) => {
    const f = await ask('Revisão do antimicrobiano', '<p class="muted small">Com o resultado das culturas: manter, descalonar, trocar ou suspender.</p>', [
      { name: 'conduta', label: 'Conduta', options: [['manter', 'Manter'], ['descalonar', 'Descalonar'], ['trocar', 'Trocar'], ['suspender', 'Suspender']] },
      { name: 'observacao', label: 'Justificativa (culturas, evolução)', required: true }]);
    if (!f) return;
    await api('POST', `/ccih/antimicrobials/${b.dataset.ihRev}/review`, f); toast('Revisão registrada'); loadCcih();
  });
  q('[data-ih-fim]', async (b) => {
    const f = await ask('Encerrar o antimicrobiano', '', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/ccih/antimicrobials/${b.dataset.ihFim}/end`, f); toast('Antimicrobiano encerrado'); loadCcih();
  });
  q('[data-ih-fec]', async (b) => {
    const f = await ask('Fechar a investigação', '', [{ name: 'situacao', label: 'Resultado', options: [['confirmada', 'Confirmada como IRAS'], ['descartada', 'Descartada']] },
      { name: 'criterio', label: 'Critério diagnóstico ou motivo do descarte', required: true }]);
    if (!f) return;
    await api('POST', `/ccih/infections/${b.dataset.ihFec}/close`, f); toast(`IRAS ${f.situacao}`); loadCcih();
  });
  q('[data-ih-pfim]', async (b) => {
    const f = await ask('Encerrar a precaução', '', [{ name: 'motivo', label: 'Motivo (ex.: culturas de controle negativas)', required: true }]);
    if (!f) return;
    await api('POST', `/ccih/precautions/${b.dataset.ihPfim}/end`, f); toast('Precaução encerrada'); loadCcih();
  });
});
$('#ihRefresh').onclick = () => loadCcih();
$('#ihAtb').onclick = run(async () => {
  const medicos = (state.catalog?.profissionais ?? []).filter((p) => p.categoria === 'medico');
  const f = await ask('Pedido de antimicrobiano', '<p class="muted small">A CCIH aprova ou reprova. A revisão no 3º dia é obrigatória.</p>', [
    { name: 'paciente', label: 'Prontuário (PR-…) ou atendimento', required: true }, { name: 'prescritor_id', label: 'Médico', options: medicos.map((m) => [m.id, m.nome]) },
    { name: 'droga', label: 'Antimicrobiano', required: true }, { name: 'dose', label: 'Dose e intervalo (ex.: 1 g de 8/8 h)', required: true },
    { name: 'via', label: 'Via', options: [['IV', 'IV'], ['VO', 'VO'], ['IM', 'IM']] },
    { name: 'indicacao', label: 'Indicação', options: Object.entries(IH_IND) }, { name: 'sitio', label: 'Sítio', options: Object.entries(IH_SITIO) },
    { name: 'cultura', label: 'Cultura coletada antes?', options: [['sim', 'Sim'], ['nao', 'Não']] },
    { name: 'inicio', label: 'Início', type: 'date', value: today() }, { name: 'dias', label: 'Dias previstos', type: 'number', step: '1', value: '7', required: true },
    { name: 'justificativa', label: 'Justificativa clínica', required: true }]);
  if (!f) return;
  const a = await api('POST', '/ccih/antimicrobials', { ...ihPacRef(f), prescritor_id: f.prescritor_id, droga: f.droga, dose: f.dose, via: f.via, indicacao: f.indicacao,
    sitio: f.sitio, cultura_coletada: f.cultura === 'sim', inicio: f.inicio || undefined, dias_previstos: Number(f.dias), justificativa: f.justificativa });
  toast(`${a.codigo} enviado à CCIH${a.alertas.length ? `: ${a.alertas.join('; ')}` : ''}`, a.alertas.length > 0); loadCcih();
});
$('#ihIras').onclick = run(async () => {
  const f = await ask('Notificar infecção relacionada à assistência', '<p class="muted small">Germe multirresistente abre precaução de contato automaticamente.</p>', [
    { name: 'paciente', label: 'Prontuário (PR-…) ou atendimento', required: true },
    { name: 'sitio', label: 'Sítio', options: Object.entries(IH_SITIO).filter(([k]) => !['neutropenia_febril', 'abdominal'].includes(k)) },
    { name: 'dispositivo', label: 'Dispositivo', options: Object.entries(IH_DISP) }, { name: 'inicio', label: 'Início dos sinais', type: 'date', value: today(), required: true },
    { name: 'microrganismo', label: 'Microrganismo (se isolado)' }, { name: 'resistencia', label: 'Resistência', options: Object.entries(IH_RES) },
    { name: 'descricao', label: 'Descrição (sinais, culturas)', required: true }]);
  if (!f) return;
  const c = await api('POST', '/ccih/infections', { ...ihPacRef(f), sitio: f.sitio, dispositivo: f.dispositivo, inicio: f.inicio, microrganismo: f.microrganismo || undefined,
    resistencia: f.resistencia, descricao: f.descricao });
  toast(`${c.codigo} notificado${c.precaucao_contato?.aberta_agora ? ': precaução de contato iniciada' : ''}`); loadCcih();
});
$('#ihPrec').onclick = run(async () => {
  const f = await ask('Iniciar precaução', '', [{ name: 'paciente', label: 'Prontuário (PR-…) ou atendimento', required: true },
    { name: 'tipo', label: 'Tipo', options: Object.entries(IH_PREC) }, { name: 'motivo', label: 'Motivo', required: true }]);
  if (!f) return;
  await api('POST', '/ccih/precautions', { ...ihPacRef(f), tipo: f.tipo, motivo: f.motivo }); toast('Precaução iniciada'); loadCcih();
});

// ------------------------------------------------------------------ Laboratório
const LB_FLAG = { baixo: '↓ baixo', alto: '↑ alto', critico_baixo: '⚠ crítico baixo', critico_alto: '⚠ crítico alto' };
const lbFlag = (f) => (f && f !== 'normal' ? `<span class="lb-f lb-f-${esc(f)}">${LB_FLAG[f]}</span>` : '');
const lbVal = (r) => (r.valor == null ? '—' : Number(r.valor).toLocaleString('pt-BR', { minimumFractionDigits: r.casas, maximumFractionDigits: r.casas }));
const lbRef = (r) => (r.ref_min != null || r.ref_max != null ? `${r.ref_min != null ? num(r.ref_min, r.casas) : '…'} a ${r.ref_max != null ? num(r.ref_max, r.casas) : '…'} ${esc(r.unidade)}` : '');
let lbCache = null;
const loadLab = run(async () => {
  const r = lbCache = await api('GET', `/lab?situacao=${$('#lbSituacao').value}`);
  const s = r.resumo;
  $('#lbResumo').innerHTML = `<div><b>${s.solicitados}</b>a coletar</div><div><b>${s.coletados}</b>coletados</div><div><b>${s.em_analise}</b>em análise</div>
    <div class="${s.criticos_sem_comunicacao ? 'err' : ''}"><b>${s.criticos_sem_comunicacao}</b>críticos sem comunicação</div><div><b>${s.liberados_hoje}</b>liberados hoje</div>
    <div><b>${s.tempo_medio_coleta_liberacao_min ?? '—'}${s.tempo_medio_coleta_liberacao_min != null ? ' min' : ''}</b>coleta até liberação (30 d)</div>`;
  $('#lbLista').innerHTML = table([
    ['Pedido', (o) => `<b>${esc(o.codigo)}</b>${o.prioridade === 'urgente' ? ` ${badge('urgente')}` : ''}<div class="sub">${dataHora(o.solicitado.em)} · ${esc(o.solicitante)}</div>`],
    ['Paciente', (o) => `${esc(o.paciente.nome)}<div class="sub">${esc(o.paciente.prontuario ?? '')}${o.atendimento ? ` · ${esc(o.atendimento)}` : ''}</div>`],
    ['Exames', (o) => esc(o.exames.join(', '))],
    ['Resultados', (o) => `${o.resultados.filter((x) => x.valor != null).length}/${o.resultados.length}${o.alterados ? ` · ${o.alterados} alterado(s)` : ''}${o.criticos_pendentes ? `<div class="sub ps-alerta">${o.criticos_pendentes} crítico(s) sem comunicação</div>` : ''}`],
    ['Situação', (o) => badge(o.situacao)],
    ['', (o) => `<button class="sm primary" data-lb-det="${o.id}">Abrir</button>`],
  ], r.pedidos);
  document.querySelectorAll('#tab-laboratorio [data-lb-det]').forEach((b) => b.onclick = run(() => lbDetalhe(b.dataset.lbDet)));
});
async function lbDetalhe(id) {
  const o = await api('GET', `/lab/orders/${id}`);
  const aberto = ['coletado', 'em_analise'].includes(o.situacao);
  $('#lbDet').hidden = false;
  $('#lbDet').innerHTML = `<h3>${esc(o.codigo)} · ${esc(o.paciente.nome)} ${badge(o.situacao)}${o.prioridade === 'urgente' ? ` ${badge('urgente')}` : ''}</h3>
    <p class="muted small">${esc(o.exames.join(', '))} · solicitante ${esc(o.solicitante)} · pedido por ${esc(o.solicitado.por)} em ${dataHora(o.solicitado.em)}
      ${o.coleta ? `<br>Coleta ${dataHora(o.coleta.em)} (${esc(o.coleta.por)}), amostra ${esc(o.coleta.amostra)}` : ''}
      ${o.resultado ? ` · resultados por ${esc(o.resultado.por)}` : ''}${o.liberacao ? ` · liberado por ${esc(o.liberacao.por)} em ${dataHora(o.liberacao.em)}` : ''}
      ${o.cancelamento ? `<br><span class="ps-alerta">Cancelado: ${esc(o.cancelamento.motivo)}</span>` : ''}${o.observacao ? `<br>${esc(o.observacao)}` : ''}</p>
    <div class="actions">${o.situacao === 'solicitado' ? '<button class="primary" id="lbColetar">Registrar coleta</button>' : ''}
      ${aberto ? '<button class="primary" id="lbLancar">Lançar resultados</button>' : ''}
      ${o.situacao === 'em_analise' ? '<button id="lbLiberar">Liberar laudo</button>' : ''}
      ${['solicitado', 'coletado', 'em_analise'].includes(o.situacao) ? '<button id="lbCancelar">Cancelar</button>' : ''}</div>
    ${table([
      ['Exame', (r) => `<b>${esc(r.nome)}</b><div class="sub">${esc(r.exame)}</div>`],
      ['Resultado', (r) => `<span class="lb-val">${lbVal(r)}</span> ${r.valor != null ? esc(r.unidade) : ''} ${lbFlag(r.sinal)}`],
      ['Referência', (r) => lbRef(r)],
      ['Valor crítico', (r) => (r.comunicacao ? `comunicado a ${esc(r.comunicacao.a)}<div class="sub">${dataHora(r.comunicacao.em)} · leitura confirmada</div>`
        : r.sinal?.startsWith('critico') ? `<button class="sm primary" data-lb-com="${r.resultado_id}">Comunicar</button>` : '')],
    ], o.resultados)}`;
  const fim = async (msg, err) => { toast(msg, err); await loadLab(); lbDetalhe(id); };
  if ($('#lbColetar')) $('#lbColetar').onclick = run(async () => { await api('POST', `/lab/orders/${id}/collect`, {}); fim('Coleta registrada'); });
  if ($('#lbLancar')) $('#lbLancar').onclick = run(async () => {
    const f = await ask(`Resultados · ${o.codigo}`, '<p class="muted small">Deixe em branco o que ainda não saiu. Valor alterado depois de comunicado precisa ser comunicado de novo.</p>',
      o.resultados.map((r) => ({ name: r.codigo, label: `${r.nome} (${r.unidade})${lbRef(r) ? ` · ref. ${lbRef(r)}` : ''}`, type: 'number', step: 'any', value: r.valor ?? '' })));
    if (!f) return;
    const valores = Object.fromEntries(Object.entries(f).filter(([, v]) => v !== '').map(([k, v]) => [k, Number(String(v).replace(',', '.'))]));
    const x = await api('POST', `/lab/orders/${id}/results`, { valores });
    fim(x.criticos_pendentes ? `Resultados lançados: ${x.criticos_pendentes} valor(es) crítico(s) para comunicar agora` : 'Resultados lançados', x.criticos_pendentes > 0);
  });
  if ($('#lbLiberar')) $('#lbLiberar').onclick = run(async () => {
    if (!(await ask(`Liberar ${o.codigo}`, '<p class="small">Confira os resultados: quem lançou não pode liberar.</p>', []))) return;
    await api('POST', `/lab/orders/${id}/release`, {}); fim('Laudo liberado');
  });
  if ($('#lbCancelar')) $('#lbCancelar').onclick = run(async () => {
    const f = await ask(`Cancelar ${o.codigo}`, '', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/lab/orders/${id}/cancel`, f); fim('Pedido cancelado', true);
  });
  document.querySelectorAll('#lbDet [data-lb-com]').forEach((b) => b.onclick = run(async () => {
    const r = o.resultados.find((x) => x.resultado_id === b.dataset.lbCom);
    const f = await ask(`Comunicar valor crítico`, `<p class="small"><b>${esc(r.nome)}: ${lbVal(r)} ${esc(r.unidade)}</b> ${lbFlag(r.sinal)}</p>
      <p class="muted small">Ligue para o médico ou o enfermeiro responsável e peça que repita o valor (leitura de volta).</p>`, [
      { name: 'comunicado_a', label: 'Comunicado a (nome e função)', required: true },
      { name: 'leitura', label: 'Repetiu o valor corretamente?', options: [['sim', 'Sim, leitura confirmada'], ['nao', 'Não']] }]);
    if (!f) return;
    await api('POST', `/lab/results/${r.resultado_id}/communicate`, { comunicado_a: f.comunicado_a, leitura_confirmada: f.leitura === 'sim' });
    fim('Comunicação registrada');
  }));
  $('#lbDet').scrollIntoView({ behavior: 'smooth' });
}
async function lbCatalogo() {
  const { exames } = await api('GET', '/lab/analytes');
  const admin = state.me?.papel === 'admin';
  $('#lbDet').hidden = false;
  $('#lbDet').innerHTML = `<h3>Catálogo de exames</h3>
    <p class="muted small">${admin ? 'Faixas de referência e valores críticos. Revise conforme o método do laboratório.' : 'Só o administrador altera.'}</p>
    ${admin ? `<div class="actions"><button id="lbPadrao">Carregar catálogo padrão</button><button id="lbIncluir">Incluir analito</button></div>` : ''}
    ${exames.length ? exames.map((e) => `<h4>${esc(e.nome)} <span class="muted">(${esc(e.codigo)})</span></h4>${table([
      ['Analito', (a) => `<b>${esc(a.nome)}</b> <span class="muted">${esc(a.codigo)}</span>${a.ativo ? '' : ' <span class="muted">(inativo)</span>'}`],
      ['Referência', (a) => lbRef(a)],
      ['Crítico', (a) => [a.critico_min != null ? `< ${num(a.critico_min, a.casas)}` : '', a.critico_max != null ? `> ${num(a.critico_max, a.casas)}` : ''].filter(Boolean).join(' ou ') || '—'],
      ['', (a) => (admin ? `<button class="sm" data-lb-alt="${a.id}">Alterar</button>` : '')],
    ], e.analitos)}`).join('') : '<p>Nenhum exame cadastrado.</p>'}`;
  const todos = exames.flatMap((e) => e.analitos);
  if ($('#lbPadrao')) $('#lbPadrao').onclick = run(async () => {
    const r = await api('POST', '/lab/analytes/default', {}); toast(`${r.incluidos} analito(s) incluído(s)`); lbCatalogo();
  });
  if ($('#lbIncluir')) $('#lbIncluir').onclick = run(async () => {
    const f = await ask('Incluir analito', '', [{ name: 'exame', label: 'Código do exame (ex.: TIREOIDE)', required: true }, { name: 'exame_nome', label: 'Nome do exame', required: true },
      { name: 'codigo', label: 'Código do analito (ex.: TSH)', required: true }, { name: 'nome', label: 'Nome do analito', required: true },
      { name: 'unidade', label: 'Unidade', required: true }, { name: 'casas', label: 'Casas decimais', type: 'number', step: '1', value: '1' },
      { name: 'ref_min', label: 'Referência mínima', type: 'number', step: 'any' }, { name: 'ref_max', label: 'Referência máxima', type: 'number', step: 'any' },
      { name: 'critico_min', label: 'Crítico abaixo de', type: 'number', step: 'any' }, { name: 'critico_max', label: 'Crítico acima de', type: 'number', step: 'any' }]);
    if (!f) return;
    const nn = (x) => (x === '' ? undefined : Number(x));
    await api('POST', '/lab/analytes', { ...f, casas: Number(f.casas || 1), ref_min: nn(f.ref_min), ref_max: nn(f.ref_max), critico_min: nn(f.critico_min), critico_max: nn(f.critico_max) });
    toast('Analito incluído'); lbCatalogo();
  });
  document.querySelectorAll('#lbDet [data-lb-alt]').forEach((b) => b.onclick = run(async () => {
    const a = todos.find((x) => x.id === b.dataset.lbAlt);
    const p = ask(`Alterar ${a.nome}`, '<p class="muted small">Vale para os próximos resultados.</p>', [
      { name: 'ref_min', label: 'Referência mínima', type: 'number', step: 'any', value: a.ref_min ?? '' },
      { name: 'ref_max', label: 'Referência máxima', type: 'number', step: 'any', value: a.ref_max ?? '' },
      { name: 'critico_min', label: 'Crítico abaixo de', type: 'number', step: 'any', value: a.critico_min ?? '' },
      { name: 'critico_max', label: 'Crítico acima de', type: 'number', step: 'any', value: a.critico_max ?? '' },
      { name: 'ativo', label: 'Situação', options: [['sim', 'Ativo'], ['nao', 'Inativo']] }]);
    $('#modalBody [name=ativo]').value = a.ativo ? 'sim' : 'nao';
    const f = await p;
    if (!f) return;
    const nn = (x) => (x === '' ? null : Number(x));
    await api('PATCH', `/lab/analytes/${a.id}`, { ref_min: nn(f.ref_min), ref_max: nn(f.ref_max), critico_min: nn(f.critico_min), critico_max: nn(f.critico_max), ativo: f.ativo === 'sim' });
    toast('Analito alterado'); lbCatalogo();
  }));
  $('#lbDet').scrollIntoView({ behavior: 'smooth' });
}
$('#lbRefresh').onclick = () => loadLab();
$('#lbSituacao').onchange = () => loadLab();
$('#lbCatalogo').onclick = run(() => lbCatalogo());
$('#lbNovo').onclick = run(async () => {
  const { exames } = await api('GET', '/lab/analytes');
  if (!exames.length) return toast('Nenhum exame no catálogo: o administrador carrega em "Catálogo de exames"', true);
  const medicos = (state.catalog?.profissionais ?? []).filter((p) => p.categoria === 'medico');
  const f = await ask('Novo pedido de exames', `<p class="small"><b>Exames</b></p><div class="en-check">${exames.map((e) => `<label><input type="checkbox" data-lb-ex="${esc(e.codigo)}"> ${esc(e.nome)}</label>`).join('')}</div>`, [
    { name: 'paciente', label: 'Prontuário (PR-…) ou atendimento (protocolo)', required: true },
    { name: 'solicitante_id', label: 'Médico solicitante', options: medicos.map((m) => [m.id, m.nome]) },
    { name: 'prioridade', label: 'Prioridade', options: [['rotina', 'Rotina'], ['urgente', 'Urgente']] },
    { name: 'observacao', label: 'Observação' }]);
  if (!f) return;
  const sel = [...document.querySelectorAll('#modalBody [data-lb-ex]')].filter((x) => x.checked).map((x) => x.dataset.lbEx);
  if (!sel.length) return toast('Marque ao menos um exame', true);
  const ref = f.paciente.toUpperCase();
  const o = await api('POST', '/lab/orders', { ...(ref.startsWith('PR-') ? { prontuario: ref } : { atendimento: ref }), solicitante_id: f.solicitante_id,
    exames: sel, prioridade: f.prioridade, observacao: f.observacao || undefined });
  toast(`Pedido ${o.codigo} registrado`); $('#lbSituacao').value = 'abertos'; await loadLab(); lbDetalhe(o.id);
});

// ------------------------------------------------------------------ Enfermagem (central de infusão)
const EN_CHECK = [['paciente', 'Paciente certo (2 identificadores)'], ['droga', 'Droga certa'], ['dose', 'Dose do rótulo = prescrita'], ['via', 'Via certa'],
  ['tempo_infusao', 'Tempo de infusão'], ['validade', 'Validade e integridade da bolsa'], ['acesso_venoso', 'Acesso venoso pérvio (refluxo)']];
const EN_REACAO = [['reacao_infusional', 'Reação infusional'], ['hipersensibilidade', 'Hipersensibilidade'], ['extravasamento', 'Extravasamento'],
  ['nausea_vomito', 'Náusea e vômito'], ['hipotensao', 'Hipotensão'], ['outra', 'Outra']];
const EN_FASE = { pre: 'pré', durante: 'durante', pos: 'pós' };
const enProf = (cats) => (state.catalog?.profissionais ?? []).filter((p) => cats.includes(p.categoria)).map((p) => [p.id, p.nome]);
const enSinais = (v) => (v ? [v.temperatura != null ? `${num(v.temperatura)} °C` : '', v.pas ? `PA ${v.pas}/${v.pad ?? '—'}` : '', v.fc ? `FC ${v.fc}` : '',
  v.fr ? `FR ${v.fr}` : '', v.spo2 ? `SpO2 ${v.spo2}%` : '', v.dor != null ? `dor ${v.dor}` : '', v.peso ? `${num(v.peso)} kg` : ''].filter(Boolean).join(' · ') : '');
let enCache = null;
const loadNursing = run(async () => {
  if (!$('#enData').value) $('#enData').value = today();
  const r = enCache = await api('GET', `/nursing?data=${$('#enData').value}`);
  const s = r.resumo;
  $('#enResumo').innerHTML = `<div><b>${s.infusoes}</b>infusões no dia</div><div><b>${s.na_poltrona}</b>na poltrona</div><div><b>${s.em_infusao}</b>em infusão</div>
    <div class="${s.sem_sinais_pre ? 'err' : ''}"><b>${s.sem_sinais_pre}</b>sem sinais pré</div><div class="${s.sem_prescricao_validada ? 'err' : ''}"><b>${s.sem_prescricao_validada}</b>sem prescrição validada</div>
    <div><b>${s.reacoes_hoje}</b>reações no dia</div><div><b>${s.extravasamentos_30_dias}</b>extravasamentos (30 d)</div>`;
  $('#enLista').innerHTML = table([
    ['Horário', (i) => `<b>${hhmm(i.inicio)}</b><div class="sub">${i.poltrona ? `poltrona ${esc(i.poltrona)}` : ''}</div>`],
    ['Paciente', (i) => `${esc(i.paciente.nome)}${ppAlerg(i.paciente.alergias)}${ihPrec(i.paciente.precaucoes)}<div class="sub">${esc(i.atendimento)} · ${esc(i.protocolo ?? '')}${i.ciclo ? ` · ciclo ${i.ciclo}` : ''}</div>`],
    ['Drogas', (i) => (i.prescricao ? `<ul class="en-drogas">${i.prescricao.itens.map((d) => `<li>${badge(d.administracao?.situacao ?? 'pendente')} ${esc(d.droga)} ${num(d.dose)} ${d.unidade}</li>`).join('')}</ul>` : '<span class="muted">sem prescrição</span>')],
    ['Sinais', (i) => `${esc(enSinais(i.ultimos_sinais)) || '—'}${i.ultimos_sinais?.alertas?.length ? `<div class="sub ps-alerta">${esc(i.ultimos_sinais.alertas.join('; '))}</div>` : ''}`],
    ['Situação', (i) => `${badge(i.situacao)}${i.em_infusao ? `<div class="sub">infundindo ${esc(i.em_infusao)}</div>` : ''}${i.pendencias.length ? `<div class="sub ps-alerta">falta: ${esc(i.pendencias.join(', '))}</div>` : ''}${i.reacoes.length ? `<div class="sub ps-alerta">${i.reacoes.length} reação(ões)</div>` : ''}`],
    ['', (i) => `<button class="sm primary" data-en-det="${i.id}">Abrir</button>`],
  ], r.infusoes);
  document.querySelectorAll('#tab-enfermagem [data-en-det]').forEach((b) => b.onclick = () => enDetalhe(b.dataset.enDet));
  const aberto = $('#enDet').dataset.id;
  if (!$('#enDet').hidden && aberto && r.infusoes.some((i) => i.id === aberto)) enDetalhe(aberto, false);
});
function enDetalhe(id, rolar = true) {
  const i = enCache?.infusoes.find((x) => x.id === id);
  if (!i) return;
  const podeCheckin = ['recepcao', 'admin'].includes(state.me?.papel);
  const ativa = i.situacao === 'em_atendimento';
  $('#enDet').hidden = false; $('#enDet').dataset.id = id;
  $('#enDet').innerHTML = `<h3>${esc(i.paciente.nome)} · ${esc(i.atendimento)} ${badge(i.situacao)}</h3>${i.paciente.alergias?.length ? `<p>${ppAlerg(i.paciente.alergias)} <span class="small">${esc(i.paciente.alergias.map((x) => `${x.substancia}: ${x.reacao}`).join('; '))}</span></p>` : ''}${i.paciente.precaucoes?.length ? `<p>${ihPrec(i.paciente.precaucoes)} <span class="small">${esc(i.paciente.precaucoes.map((x) => x.motivo).join('; '))}</span></p>` : ''}
    <p class="muted small">${esc(i.protocolo ?? '')}${i.ciclo ? ` · ciclo ${i.ciclo}` : ''} · ${hhmm(i.inicio)}${i.poltrona ? ` · poltrona ${esc(i.poltrona)}` : ''}${i.paciente.prontuario ? ` · prontuário ${esc(i.paciente.prontuario)}` : ''}
      ${i.prescricao ? `<br>Prescrição ${esc(i.prescricao.codigo)} (${esc(i.prescricao.situacao)}) · ${esc(i.prescricao.prescritor)} · peso ${num(i.prescricao.peso)} kg · SC ${num(i.prescricao.sc, 2)} m²` : ''}</p>
    <div class="actions">
      ${['agendado', 'confirmado'].includes(i.situacao) && podeCheckin ? '<button class="primary" id="enCheckin">Check-in na poltrona</button>' : ''}
      ${['agendado', 'confirmado', 'em_atendimento', 'realizado'].includes(i.situacao) ? '<button id="enSinais">Sinais vitais</button>' : ''}
      ${['em_atendimento', 'realizado'].includes(i.situacao) ? '<button id="enReacao">Reação / extravasamento</button>' : ''}
      ${ativa && podeCheckin ? '<button id="enAlta">Alta da poltrona</button>' : ''}</div>
    <h4>Drogas</h4>
    ${i.prescricao ? table([
      ['Droga', (d) => `<b>${esc(d.droga)}</b><div class="sub">${esc(d.via)}${d.infusao ? ` · ${esc(d.infusao)}` : ''}</div>`],
      ['Dose', (d) => `<span class="qt-dose">${num(d.dose)} ${d.unidade}</span>`],
      ['Administração', (d) => (d.administracao ? `${badge(d.administracao.situacao)}<div class="sub">${hhmm(d.administracao.inicio)}${d.administracao.fim ? `–${hhmm(d.administracao.fim)}` : ''} · ${esc(d.administracao.enfermeiro)} / ${esc(d.administracao.conferente)}${d.administracao.lote ? ` · lote ${esc(d.administracao.lote)}` : ''}</div>${d.administracao.motivo_interrupcao ? `<div class="sub ps-alerta">${esc(d.administracao.motivo_interrupcao)}</div>` : ''}` : '—')],
      ['', (d) => {
        const a = d.administracao;
        if (a?.situacao === 'em_andamento') return `<button class="sm primary" data-en-fim="${a.id}">Concluir</button> <button class="sm" data-en-int="${a.id}">Interromper</button>`;
        if (ativa && i.prescricao.situacao === 'validada' && (!a || a.situacao === 'interrompida')) return `<button class="sm primary" data-en-ini="${d.id}">${a ? 'Recomeçar' : 'Iniciar'}</button>`;
        return '';
      }],
    ], i.prescricao.itens) : '<p class="muted">Sem prescrição ativa: prescreva na aba Prescrição de QT.</p>'}
    <h4>Sinais vitais</h4>
    ${table([['Hora', (v) => `${hhmm(v.em)} · ${EN_FASE[v.fase]}`], ['Sinais', (v) => esc(enSinais(v))],
      ['Alertas', (v) => (v.alertas.length ? `<span class="ps-alerta">${esc(v.alertas.join('; '))}</span>` : '—')], ['Enfermeiro', (v) => esc(v.enfermeiro)]], i.sinais)}
    <h4>Reações</h4>
    ${table([['Hora', (r) => hhmm(r.em)], ['Reação', (r) => `<b>${esc(EN_REACAO.find((x) => x[0] === r.tipo)?.[1] ?? r.tipo)}</b> grau ${r.grau}<div class="sub">${esc(r.descricao)}</div>`],
      ['Conduta', (r) => `${esc(r.conduta)}${r.infusao_interrompida ? '<div class="sub ps-alerta">infusão interrompida</div>' : ''}`],
      ['Notificação', (r) => (r.notificacao ? esc(r.notificacao.codigo) : '—')]], i.reacoes)}`;
  const fim = async (msg, err) => { toast(msg, err); await loadNursing(); };
  const enfs = enProf(['enfermeiro']);
  if ($('#enCheckin')) $('#enCheckin').onclick = run(async () => {
    await api('PATCH', `/appointments/${id}/status`, { status: 'em_atendimento' }); fim('Paciente na poltrona');
  });
  if ($('#enAlta')) $('#enAlta').onclick = run(async () => {
    if (!(await ask('Alta da poltrona', '<p class="small">Confirme que todas as drogas foram concluídas e os sinais pós-infusão registrados.</p>', []))) return;
    await api('PATCH', `/appointments/${id}/status`, { status: 'realizado' }); fim('Atendimento realizado');
  });
  if ($('#enSinais')) $('#enSinais').onclick = run(async () => {
    const fase = i.situacao === 'em_atendimento' ? (i.sinais_pre ? 'durante' : 'pre') : i.situacao === 'realizado' ? 'pos' : 'pre';
    const p = ask(`Sinais vitais · ${i.paciente.nome}`, '', [
      { name: 'fase', label: 'Momento', options: [['pre', 'Pré-infusão'], ['durante', 'Durante'], ['pos', 'Pós-infusão']] },
      { name: 'profissional_id', label: 'Enfermeiro(a)', options: enfs },
      { name: 'temperatura', label: 'Temperatura (°C)', type: 'number', step: '0.1' }, { name: 'pas', label: 'PA sistólica', type: 'number', step: '1' },
      { name: 'pad', label: 'PA diastólica', type: 'number', step: '1' }, { name: 'fc', label: 'FC (bpm)', type: 'number', step: '1' },
      { name: 'fr', label: 'FR (irpm)', type: 'number', step: '1' }, { name: 'spo2', label: 'SpO2 (%)', type: 'number', step: '1' },
      { name: 'dor', label: 'Dor (0 a 10)', type: 'number', step: '1' }, { name: 'peso', label: 'Peso (kg)', type: 'number', step: '0.1' },
      { name: 'observacao', label: 'Observação' }]);
    $('#modalBody [name=fase]').value = fase;
    const f = await p;
    if (!f) return;
    const nn = (x) => (x === '' ? undefined : Number(String(x).replace(',', '.')));
    const v = await api('POST', '/nursing/vital-signs', { atendimento: i.atendimento, fase: f.fase, profissional_id: f.profissional_id,
      ...Object.fromEntries(['temperatura', 'pas', 'pad', 'fc', 'fr', 'spo2', 'dor', 'peso'].map((k) => [k, nn(f[k])])), observacao: f.observacao || undefined });
    fim(v.alertas.length ? `Sinais registrados com alerta: ${v.alertas.join('; ')}` : 'Sinais registrados', v.alertas.length > 0);
  });
  if ($('#enReacao')) $('#enReacao').onclick = run(async () => {
    const f = await ask(`Reação · ${i.paciente.nome}`, '<p class="muted small">Grau 3 ou mais e extravasamento geram notificação na Segurança do paciente.</p>', [
      { name: 'tipo', label: 'Tipo', options: EN_REACAO }, { name: 'grau', label: 'Grau (CTCAE)', options: [1, 2, 3, 4, 5].map((g) => [g, `Grau ${g}`]) },
      { name: 'profissional_id', label: 'Enfermeiro(a)', options: enfs }, { name: 'descricao', label: 'O que aconteceu', required: true },
      { name: 'conduta', label: 'Conduta', required: true }, { name: 'interromper', label: 'Interromper a droga em infusão?', options: [['sim', 'Sim'], ['nao', 'Não']] }]);
    if (!f) return;
    const r = await api('POST', '/nursing/reactions', { atendimento: i.atendimento, tipo: f.tipo, grau: Number(f.grau), profissional_id: f.profissional_id,
      descricao: f.descricao, conduta: f.conduta, interromper: f.interromper === 'sim' });
    fim(r.notificacao ? `Reação registrada e notificada (${r.notificacao.codigo})` : 'Reação registrada', true);
  });
  document.querySelectorAll('#enDet [data-en-ini]').forEach((b) => b.onclick = run(async () => {
    const d = i.prescricao.itens.find((x) => x.id === b.dataset.enIni);
    const f = await ask(`Iniciar ${d.droga}`, `<p class="small">Prescrita: <span class="qt-dose">${num(d.dose)} ${d.unidade}</span> ${esc(d.via)}${d.infusao ? ` · ${esc(d.infusao)}` : ''}</p>
      <p class="small"><b>Checagem à beira do leito</b></p><div class="en-check">${EN_CHECK.map(([k, t]) => `<label><input type="checkbox" data-en-chk="${k}"> ${esc(t)}</label>`).join('')}</div>`, [
      { name: 'dose_mg', label: `Dose no rótulo da bolsa (${d.unidade})`, type: 'number', step: '0.01', required: true },
      { name: 'lote', label: 'Lote da manipulação' },
      { name: 'profissional_id', label: 'Quem administra', options: enfs },
      { name: 'conferente_id', label: 'Quem confere (segundo profissional)', options: enProf(['enfermeiro', 'farmaceutico', 'medico']) },
      { name: 'observacao', label: 'Observação' }]);
    if (!f) return;
    const checagem = Object.fromEntries(EN_CHECK.map(([k]) => [k, !!$(`#modalBody [data-en-chk="${k}"]`)?.checked]));
    await api('POST', '/nursing/administrations', { item_id: d.id, dose_mg: Number(String(f.dose_mg).replace(',', '.')), lote: f.lote || undefined,
      profissional_id: f.profissional_id, conferente_id: f.conferente_id, checagem, observacao: f.observacao || undefined });
    fim(`${d.droga} em infusão`);
  }));
  document.querySelectorAll('#enDet [data-en-fim]').forEach((b) => b.onclick = run(async () => {
    await api('POST', `/nursing/administrations/${b.dataset.enFim}/finish`, {}); fim('Droga concluída');
  }));
  document.querySelectorAll('#enDet [data-en-int]').forEach((b) => b.onclick = run(async () => {
    const f = await ask('Interromper a infusão', '', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/nursing/administrations/${b.dataset.enInt}/interrupt`, f); fim('Infusão interrompida', true);
  }));
  if (rolar) $('#enDet').scrollIntoView({ behavior: 'smooth' });
}
$('#enRefresh').onclick = () => loadNursing();
$('#enData').onchange = () => loadNursing();

// ------------------------------------------------------------------ Pronto-atendimento
const PS_CORES = [['vermelho', 'Vermelho (emergência, imediato)'], ['laranja', 'Laranja (muito urgente, 10 min)'], ['amarelo', 'Amarelo (urgente, 60 min)'],
  ['verde', 'Verde (pouco urgente, 120 min)'], ['azul', 'Azul (não urgente, 240 min)']];
const PS_DESF = { alta: 'Alta', internacao: 'Internação', transferencia: 'Transferência', obito: 'Óbito', evasao: 'Evasão' };
const psCor = (c) => `<span class="ps-cor ps-${c ?? 'sem'}">${c ?? 'sem triagem'}</span>`;
const psMin = (m) => (m == null ? '—' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`);
const psAlertas = (v) => [v.alertas.neutropenia_febril && 'neutropenia febril', v.alertas.sepse && 'sepse'].filter(Boolean)
  .map((a) => `<span class="ps-alerta">${a}</span>`).join(' · ');
const psAtb = (v) => !v.antibiotico?.exigido ? '' : v.antibiotico.em
  ? `<div class="sub">antibiótico em ${psMin(v.antibiotico.porta_antibiotico_min)}${v.antibiotico.no_prazo ? '' : ' <b style="color:var(--err)">(fora dos 60 min)</b>'}</div>`
  : `<div class="sub ps-alerta">antibiótico pendente${v.antibiotico.atrasado ? ' · ATRASADO' : ` · até ${hhmm(v.antibiotico.prazo)}`}</div>`;
let psTimer = null;
const loadEmergency = run(async () => {
  const r = await api('GET', '/emergency');
  const s = r.resumo;
  $('#psResumo').innerHTML = `<div><b>${s.aguardando_triagem}</b>aguardando triagem</div><div><b>${s.aguardando_medico}</b>aguardando médico</div>
    <div class="${s.acima_da_meta ? 'err' : ''}"><b>${s.acima_da_meta}</b>acima do tempo-alvo</div>
    <div class="${s.antibiotico_pendente ? 'err' : ''}"><b>${s.antibiotico_pendente}</b>antibiótico pendente${s.antibiotico_atrasado ? ` (${s.antibiotico_atrasado} atrasado)` : ''}</div>
    <div><b>${s.em_atendimento}</b>em atendimento</div><div><b>${s.em_observacao}</b>em observação</div>
    <div><b>${PS_CORES.map(([c]) => s.por_cor_no_dia[c]).join(' / ')}</b>hoje por cor (V/L/A/Vd/Az)</div>
    <div><b>${psMin(s.porta_triagem_media_min)}</b>porta-triagem (30 d)</div><div><b>${psMin(s.porta_medico_media_min)}</b>porta-médico (30 d)</div>
    <div><b>${s.na_meta_pct ?? '—'}${s.na_meta_pct != null ? '%' : ''}</b>atendidos no tempo-alvo</div>
    <div><b>${s.antibiotico_60_min_pct ?? '—'}${s.antibiotico_60_min_pct != null ? '%' : ''}</b>antibiótico em 60 min</div>
    <div><b>${s.evasoes_30_dias}</b>evasões (30 d)</div>`;
  const pac = (v) => `<b>${esc(v.paciente.nome)}</b><div class="sub">${esc(v.codigo)}${v.paciente.idade != null ? ` · ${v.paciente.idade} anos` : ''}${v.paciente.prontuario ? ` · ${esc(v.paciente.prontuario)}` : ''}</div>`;
  $('#psFila').innerHTML = table([
    ['Risco', (v) => psCor(v.cor)],
    ['Paciente', pac],
    ['Queixa', (v) => `${esc(v.queixa)}<div class="sub">${psAlertas(v)}</div>`],
    ['Espera', (v) => `<span class="${v.acima_da_meta ? 'ps-alerta' : ''}">${psMin(v.espera_min)}</span><div class="sub">chegou ${hhmm(v.chegada.em)}${v.meta_min != null ? ` · alvo ${psMin(v.meta_min)}` : ''}</div>${psAtb(v)}`],
    ['', (v) => `<div class="actions"><button class="sm ${v.situacao === 'aguardando_triagem' ? 'primary' : ''}" data-ps-tri="${v.id}">${v.triagem ? 'Retriagem' : 'Triagem'}</button>
      ${v.triagem ? `<button class="sm primary" data-ps-cha="${v.id}">Chamar</button>` : ''}${v.antibiotico?.exigido && !v.antibiotico.em ? `<button class="sm" data-ps-atb="${v.id}">Antibiótico</button>` : ''}
      <button class="sm" data-ps-eva="${v.id}">Evasão</button><button class="sm" data-ps-det="${v.id}">Detalhes</button></div>`],
  ], r.fila);
  $('#psAtend').innerHTML = table([
    ['Risco', (v) => psCor(v.cor)],
    ['Paciente', pac],
    ['Queixa', (v) => `${esc(v.queixa)}<div class="sub">${psAlertas(v)}</div>`],
    ['Atendimento', (v) => `${esc(v.atendimento.medico ?? v.atendimento.por)}<div class="sub">porta-médico ${psMin(v.porta_medico_min)}${v.acima_da_meta ? ' <b style="color:var(--err)">(acima do alvo)</b>' : ''} · ${badge(v.situacao)}</div>${psAtb(v)}`],
    ['', (v) => `<div class="actions">${v.antibiotico?.exigido && !v.antibiotico.em ? `<button class="sm primary" data-ps-atb="${v.id}">Antibiótico</button>` : ''}
      ${v.situacao === 'em_atendimento' ? `<button class="sm" data-ps-obs="${v.id}">Observação</button>` : `<button class="sm" data-ps-tri="${v.id}">Retriagem</button>`}
      <button class="sm primary" data-ps-fim="${v.id}">Desfecho</button><button class="sm" data-ps-det="${v.id}">Detalhes</button></div>`],
  ], r.em_atendimento);
  $('#psEnc').innerHTML = table([
    ['Risco', (v) => psCor(v.cor)], ['Paciente', pac],
    ['Desfecho', (v) => `${esc(PS_DESF[v.desfecho.tipo])}<div class="sub">${hhmm(v.desfecho.em)} · permanência ${psMin(v.permanencia_min)}</div>`],
    ['Tempos', (v) => `porta-médico ${psMin(v.porta_medico_min)}${psAtb(v)}`],
    ['', (v) => `<button class="sm" data-ps-det="${v.id}">Detalhes</button>`],
  ], r.encerrados_no_dia);
  const all = [...r.fila, ...r.em_atendimento, ...r.encerrados_no_dia];
  const on = (attr, fn) => document.querySelectorAll(`#tab-pa [${attr}]`).forEach((b) => b.onclick = run(() => fn(all.find((v) => v.id === b.getAttribute(attr)))));
  on('data-ps-tri', async (v) => {
    const t = v.triagem?.sinais ?? {};
    const p = ask(`Classificação de risco · ${v.paciente.nome}`, `<p class="muted small">${esc(v.queixa)}. A cor escolhida só pode ser elevada pelo sistema. A última quimioterapia vem da agenda; informe se foi em outro serviço.</p>`, [
      { name: 'cor', label: 'Cor (avaliação da enfermagem)', options: PS_CORES },
      { name: 'temperatura', label: 'Temperatura (°C)', type: 'number', step: '0.1', value: t.temperatura ?? '' },
      { name: 'fc', label: 'FC (bpm)', type: 'number', step: '1', value: t.fc ?? '' }, { name: 'fr', label: 'FR (irpm)', type: 'number', step: '1', value: t.fr ?? '' },
      { name: 'pas', label: 'PA sistólica', type: 'number', step: '1', value: t.pas ?? '' }, { name: 'pad', label: 'PA diastólica', type: 'number', step: '1', value: t.pad ?? '' },
      { name: 'spo2', label: 'SpO2 (%)', type: 'number', step: '1', value: t.spo2 ?? '' }, { name: 'dor', label: 'Dor (0 a 10)', type: 'number', step: '1', value: t.dor ?? '' },
      { name: 'consciencia', label: 'Nível de consciência', options: [['nao', 'Alerta'], ['sim', 'Alterado (confusão, sonolência)']] },
      { name: 'ultima_quimio', label: 'Última quimioterapia em outro serviço', type: 'date' }, { name: 'observacao', label: 'Observação' }]);
    if (v.cor) $('#modalBody [name=cor]').value = v.triagem.cor_enfermagem ?? v.cor;
    const f = await p;
    if (!f) return;
    const n = (x) => (x === '' ? undefined : Number(String(x).replace(',', '.')));
    const x = await api('POST', `/emergency/${v.id}/triage`, { cor: f.cor, temperatura: n(f.temperatura), fc: n(f.fc), fr: n(f.fr), pas: n(f.pas), pad: n(f.pad), spo2: n(f.spo2),
      dor: n(f.dor), alteracao_consciencia: f.consciencia === 'sim', ultima_quimio: f.ultima_quimio || undefined, observacao: f.observacao || undefined });
    toast(x.triagem.motivos_elevacao.length ? `Classificado ${x.cor.toUpperCase()}: ${x.triagem.motivos_elevacao.join(' ')}` : `Classificado ${x.cor}`, x.triagem.motivos_elevacao.length > 0);
    loadEmergency();
  });
  on('data-ps-cha', async (v) => {
    const medicos = (state.catalog?.profissionais ?? []).filter((p) => p.categoria === 'medico');
    const f = await ask(`Chamar ${v.paciente.nome}`, '', [{ name: 'profissional_id', label: 'Médico', options: [['', '—'], ...medicos.map((m) => [m.id, m.nome])] }]);
    if (!f) return;
    await api('POST', `/emergency/${v.id}/call`, { profissional_id: f.profissional_id || undefined }); toast(`${v.paciente.nome} em atendimento`); loadEmergency();
  });
  on('data-ps-atb', async (v) => {
    const f = await ask('Antibiótico administrado', `<p class="muted small">Registra agora a primeira dose de ${esc(v.paciente.nome)} (chegada às ${hhmm(v.chegada.em)}).</p>`, []);
    if (!f) return;
    const x = await api('POST', `/emergency/${v.id}/antibiotic`, {});
    toast(`Antibiótico em ${psMin(x.antibiotico.porta_antibiotico_min)} da chegada`, x.antibiotico.no_prazo === false); loadEmergency();
  });
  on('data-ps-obs', async (v) => { await api('POST', `/emergency/${v.id}/observation`, {}); toast('Paciente em observação'); loadEmergency(); });
  on('data-ps-eva', async (v) => {
    const f = await ask(`Evasão de ${v.paciente.nome}`, '<p class="muted small">O paciente saiu sem atendimento ou sem alta.</p>', [{ name: 'observacao', label: 'Observação' }]);
    if (!f) return;
    await api('POST', `/emergency/${v.id}/evasion`, { observacao: f.observacao || undefined }); toast('Evasão registrada'); loadEmergency();
  });
  on('data-ps-fim', async (v) => {
    const pend = v.antibiotico?.exigido && !v.antibiotico.em;
    const f = await ask(`Desfecho · ${v.paciente.nome}`, pend ? '<p class="ps-alerta small">Alerta de neutropenia febril/sepse sem antibiótico registrado: registre o antibiótico ou justifique.</p>' : '', [
      { name: 'desfecho', label: 'Desfecho', options: [['alta', 'Alta'], ['internacao', 'Internação (reserve o leito na aba Leitos)'], ['transferencia', 'Transferência'], ['obito', 'Óbito']] },
      { name: 'observacao', label: 'Observação' }, ...(pend ? [{ name: 'sem_antibiotico_motivo', label: 'Motivo de não ter feito antibiótico', required: true }] : [])]);
    if (!f) return;
    await api('POST', `/emergency/${v.id}/outcome`, { desfecho: f.desfecho, observacao: f.observacao || undefined, sem_antibiotico_motivo: f.sem_antibiotico_motivo || undefined });
    toast(`Desfecho: ${PS_DESF[f.desfecho]}`); loadEmergency();
  });
  on('data-ps-det', async (v) => {
    const x = await api('GET', `/emergency/${v.id}`);
    const t = x.triagem, sv = t?.sinais ?? {};
    const lin = (k, val) => (val ? `<tr><th>${k}</th><td>${val}</td></tr>` : '');
    $('#psDet').hidden = false;
    $('#psDet').innerHTML = `<h3>${esc(x.codigo)} · ${esc(x.paciente.nome)} ${psCor(x.cor)} ${badge(x.situacao)}</h3><table class="kv">
      ${lin('Chegada', `${dataHora(x.chegada.em)} · ${({ meios_proprios: 'meios próprios', ambulancia: 'ambulância', samu: 'SAMU', transferencia: 'transferência' })[x.chegada.modo]} · ${esc(x.chegada.por)}`)}${lin('Queixa', esc(x.queixa))}
      ${lin('Triagem', t ? `${dataHora(t.em)} por ${esc(t.por)} · porta-triagem ${psMin(t.porta_triagem_min)} · enfermagem: ${esc(t.cor_enfermagem)}` : '')}
      ${lin('Sinais vitais', t ? [sv.temperatura != null && `T ${String(sv.temperatura).replace('.', ',')} °C`, sv.fc && `FC ${sv.fc}`, sv.fr && `FR ${sv.fr}`,
        sv.pas && `PA ${sv.pas}x${sv.pad ?? '?'}`, sv.spo2 && `SpO2 ${sv.spo2}%`, sv.dor != null && `dor ${sv.dor}/10`, sv.alteracao_consciencia && 'consciência alterada'].filter(Boolean).join(' · ') : '')}
      ${lin('Última quimioterapia', t?.ultima_quimio ? diaBR(t.ultima_quimio) : '')}
      ${lin('Elevação da cor', t?.motivos_elevacao?.length ? t.motivos_elevacao.map(esc).join('<br>') : '')}
      ${lin('Antibiótico', x.antibiotico ? (x.antibiotico.em ? `${dataHora(x.antibiotico.em)} · ${psMin(x.antibiotico.porta_antibiotico_min)} da chegada` : x.antibiotico.sem_antibiotico_motivo ? `não feito: ${esc(x.antibiotico.sem_antibiotico_motivo)}` : 'pendente') : '')}
      ${lin('Atendimento', x.atendimento ? `${dataHora(x.atendimento.em)} · ${esc(x.atendimento.medico ?? x.atendimento.por)} · porta-médico ${psMin(x.porta_medico_min)} (alvo ${psMin(x.meta_min)})` : '')}
      ${lin('Desfecho', x.desfecho ? `${esc(PS_DESF[x.desfecho.tipo])} · ${dataHora(x.desfecho.em)} · ${esc(x.desfecho.por)}${x.desfecho.observacao ? ` · ${esc(x.desfecho.observacao)}` : ''}` : '')}
      ${lin('Permanência', psMin(x.permanencia_min))}</table>`;
    $('#psDet').scrollIntoView({ behavior: 'smooth' });
  });
  clearInterval(psTimer);
  if ($('#psAuto').checked) psTimer = setInterval(() => { if (!$('#tab-pa').hidden && !$('#modal').open) loadEmergency(); }, 30000);
});
$('#psRefresh').onclick = () => loadEmergency();
$('#psAuto').onchange = () => loadEmergency();
$('#psChegada').onclick = run(async () => {
  const f = await ask('Chegada ao pronto-atendimento', '<p class="muted small">Busque por CPF ou prontuário. Sem cadastro, informe o nome para o cadastro de urgência.</p>', [
    { name: 'cpf', label: 'CPF' }, { name: 'prontuario', label: 'ou prontuário' }, { name: 'nome', label: 'Nome (paciente sem cadastro)' },
    { name: 'data_nascimento', label: 'Data de nascimento', type: 'date' }, { name: 'queixa', label: 'Queixa principal', required: true },
    { name: 'chegada', label: 'Chegou por', options: [['meios_proprios', 'Meios próprios'], ['ambulancia', 'Ambulância'], ['samu', 'SAMU'], ['transferencia', 'Transferência']] }]);
  if (!f) return;
  const x = await api('POST', '/emergency', { paciente: { cpf: f.cpf.replace(/\D/g, '') || undefined, prontuario: f.prontuario || undefined, nome: f.nome || undefined,
    data_nascimento: f.data_nascimento || undefined }, queixa: f.queixa, chegada: f.chegada });
  toast(`${x.paciente.nome}: ${x.codigo}, aguardando triagem`); loadEmergency();
});

// ------------------------------------------------------------------ Agência transfusional
const BS_COMP = { hemacias: 'Concentrado de hemácias', plaquetas: 'Plaquetas', plasma: 'Plasma fresco congelado', crioprecipitado: 'Crioprecipitado' };
const BS_TIPOS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const BS_REACAO = { febril_nao_hemolitica: 'Febril não hemolítica', alergica: 'Alérgica', anafilatica: 'Anafilática', hemolitica_aguda: 'Hemolítica aguda',
  sobrecarga_volemica: 'Sobrecarga volêmica (TACO)', trali: 'TRALI', contaminacao_bacteriana: 'Contaminação bacteriana', hipotensiva: 'Hipotensiva', outra: 'Outra' };
let bsCache = null;
const bsPac = (s) => `${esc(s.paciente.nome)}<div class="sub">${s.paciente.prontuario ? `pront. ${esc(s.paciente.prontuario)}` : ''}${s.atendimento ? ` · ${esc(s.atendimento)}` : ''}</div>`;
const bsReq = (s) => [s.irradiada && 'irradiada', s.filtrada && 'filtrada'].filter(Boolean).join(' e ');
const loadBloodBank = run(async () => {
  const r = bsCache = await api('GET', '/blood-bank');
  const s = r.resumo;
  $('#bsResumo').innerHTML = `<div><b>${s.bolsas_disponiveis}</b>bolsas disponíveis</div><div class="${s.vencem_48h ? 'err' : ''}"><b>${s.vencem_48h}</b>vencem em 48 h</div>
    <div class="${s.vencidas_para_descarte ? 'err' : ''}"><b>${s.vencidas_para_descarte}</b>vencidas para descarte</div>
    <div><b>${s.solicitacoes_abertas}</b>solicitações abertas</div><div class="${s.aguardando_reserva ? 'err' : ''}"><b>${s.aguardando_reserva}</b>aguardando reserva</div>
    <div class="${s.emergencias_abertas ? 'err' : ''}"><b>${s.emergencias_abertas}</b>emergências abertas</div><div><b>${s.reservadas}</b>bolsas reservadas</div>
    <div><b>${s.em_andamento}</b>transfusões em andamento</div><div><b>${s.transfusoes_30_dias}</b>transfusões em 30 dias</div>
    <div class="${s.reacoes_30_dias ? 'err' : ''}"><b>${s.reacoes_30_dias}</b>reações em 30 dias</div><div><b>${s.descartes_30_dias}</b>descartes em 30 dias</div>`;
  $('#bsEstoque').innerHTML = `<table class="bs-estoque"><thead><tr><th>Componente</th>${BS_TIPOS.map((t) => `<th>${t}</th>`).join('')}</tr></thead><tbody>${
    Object.entries(BS_COMP).map(([c, n]) => `<tr><td>${esc(n)}</td>${BS_TIPOS.map((t) => `<td class="${r.estoque[c][t] ? '' : 'zero'}">${r.estoque[c][t]}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  $('#bsSols').innerHTML = r.solicitacoes.length ? table([
    ['Solicitação', (x) => `<b>${esc(x.codigo)}</b><div class="sub">${dataHora(x.solicitada.em)}</div>`],
    ['Paciente', bsPac],
    ['Pedido', (x) => `${x.quantidade}× ${esc(BS_COMP[x.componente])}<div class="sub">${x.tipagem ? `paciente ${esc(x.tipagem)}` : '<b>sem tipagem</b>'}${bsReq(x) ? ` · ${bsReq(x)}` : ''}${x.exame ? ` · ${esc(x.exame)}` : ''}</div>`],
    ['Urgência', (x) => badge(x.urgencia)],
    ['Bolsas', (x) => `${x.reservadas} reservada(s) · ${x.transfundidas} transfundida(s)${x.transfusoes.some((t) => t.reacao) ? '<div class="sub" style="color:var(--err)">reação transfusional</div>' : ''}`],
    ['Situação', (x) => badge(x.situacao)],
    ['', (x) => `<div class="actions">${x.situacao === 'aberta' && x.faltam_reservar ? `<button class="sm primary" data-bs-res="${x.id}">Reservar</button>` : ''}
      <button class="sm" data-bs-det="${x.id}">Transfusões</button>${x.situacao === 'aberta' ? `<button class="sm" data-bs-canc="${x.id}">Cancelar</button>` : ''}</div>`],
  ], r.solicitacoes) : '<p class="muted">Nenhuma solicitação nos últimos 30 dias.</p>';
  $('#bsBolsas').innerHTML = table([
    ['Bolsa', (b) => `<b>${esc(b.numero)}</b><div class="sub">${esc(b.hemocentro)}</div>`],
    ['Componente', (b) => `${esc(BS_COMP[b.componente])}<div class="sub">${b.volume_ml} mL${b.irradiada ? ' · irradiada' : ''}${b.filtrada ? ' · filtrada' : ''}</div>`],
    ['Tipo', (b) => `<b>${esc(b.tipo)}</b>`],
    ['Validade', (b) => dataHora(b.validade)],
    ['Situação', (b) => badge(b.situacao)],
    ['', (b) => (['disponivel', 'vencida'].includes(b.situacao) ? `<button class="sm" data-bs-desc="${b.id}">Descartar</button>` : '')],
  ], r.bolsas);
  const on = (attr, fn) => document.querySelectorAll(`#tab-sangue [${attr}]`).forEach((b) => b.onclick = run(() => fn(b.getAttribute(attr))));
  on('data-bs-res', (id) => bsReservar(r.solicitacoes.find((x) => x.id === id)));
  on('data-bs-det', (id) => bsDetalhe(id));
  on('data-bs-canc', async (id) => {
    const x = r.solicitacoes.find((y) => y.id === id);
    const f = await ask(`Cancelar ${x.codigo}`, '<p class="muted small">Bolsas reservadas voltam ao estoque.</p>', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/blood-bank/requests/${id}/cancel`, f); toast('Solicitação cancelada'); loadBloodBank();
  });
  on('data-bs-desc', async (id) => {
    const b = r.bolsas.find((y) => y.id === id);
    const f = await ask(`Descartar ${b.numero}`, '', [{ name: 'motivo', label: 'Motivo (vencimento, hemólise, grumos, violação etc.)', required: true, value: b.situacao === 'vencida' ? 'Validade vencida' : '' }]);
    if (!f) return;
    await api('POST', `/blood-bank/units/${id}/discard`, f); toast(`${b.numero} descartada`); loadBloodBank();
  });
});
async function bsReservar(x) {
  const r = bsCache;
  const aptas = r.bolsas.filter((b) => b.situacao === 'disponivel' && b.componente === x.componente);
  if (!aptas.length) return toast(`Sem ${BS_COMP[x.componente].toLowerCase()} disponível em estoque`, true);
  const html = `<p class="muted small">${esc(x.paciente.nome)} · ${x.tipagem ? `tipagem ${esc(x.tipagem)}` : '<b>sem tipagem (emergência)</b>'}${bsReq(x) ? ` · exige ${bsReq(x)}` : ''}. Faltam ${x.faltam_reservar} bolsa(s). A compatibilidade é conferida ao reservar.</p>
    <div class="hg-check">${aptas.map((b) => `<label><input type="checkbox" name="bolsa" value="${b.id}">${esc(b.numero)} · ${esc(b.tipo)}${b.irradiada ? ' · irr.' : ''}${b.filtrada ? ' · filt.' : ''} · vence ${diaBR(b.validade.slice(0, 10))}</label>`).join('')}</div>`;
  const campos = x.componente === 'hemacias'
    ? [{ name: 'prova_cruzada', label: 'Prova cruzada', options: [['compativel', 'Compatível'], ...(x.urgencia === 'emergencia' ? [['dispensada', 'Dispensada (emergência, com termo do médico)']] : [])] }] : [];
  const p = ask(`Reservar para ${x.codigo}`, html, campos);
  let marcadas = [];
  document.querySelectorAll('#modalBody [name=bolsa]').forEach((c) => c.onchange = () => { marcadas = [...document.querySelectorAll('#modalBody [name=bolsa]:checked')].map((y) => y.value); });
  const f = await p;
  if (!f) return;
  if (!marcadas.length) return toast('Selecione ao menos uma bolsa', true);
  const y = await api('POST', `/blood-bank/requests/${x.id}/reserve`, { bolsas: marcadas, prova_cruzada: f.prova_cruzada || undefined });
  toast(y.avisos.length ? `Reservada(s). Atenção: ${y.avisos.join(' ')}` : `${marcadas.length} bolsa(s) reservada(s)`, y.avisos.length > 0);
  await loadBloodBank(); bsDetalhe(x.id);
}
async function bsDetalhe(id) {
  const x = await api('GET', `/blood-bank/requests/${id}`);
  $('#bsDet').hidden = false;
  $('#bsDet').innerHTML = `<h3>${esc(x.codigo)} · ${esc(x.paciente.nome)} ${badge(x.situacao)}</h3>
    <p class="muted small">${x.quantidade}× ${esc(BS_COMP[x.componente])} · ${esc(x.urgencia)} · ${x.tipagem ? `tipagem ${esc(x.tipagem)}` : 'sem tipagem'}${bsReq(x) ? ` · exige ${bsReq(x)}` : ''}
      · ${esc(x.indicacao)}${x.solicitante ? ` · ${esc(x.solicitante)}` : ''} · pedido por ${esc(x.solicitada.por)}${x.cancelamento ? ` · cancelada: ${esc(x.cancelamento)}` : ''}</p>
    ${x.transfusoes.length ? table([
      ['Bolsa', (t) => `<b>${esc(t.bolsa)}</b> ${esc(t.tipo)}<div class="sub">prova cruzada ${({ compativel: 'compatível', nao_aplicavel: 'não se aplica', dispensada: 'dispensada' })[t.prova_cruzada]}${t.irradiada ? ' · irradiada' : ''}</div>`],
      ['Situação', (t) => badge(t.situacao)],
      ['Início', (t) => t.inicio ? `${dataHora(t.inicio.em)}<div class="sub">${esc(t.inicio.sinais_vitais)}</div>` : '—'],
      ['Fim', (t) => t.fim ? `${dataHora(t.fim.em)}<div class="sub">${esc(t.fim.sinais_vitais)}</div>` : t.devolucao ? `<span class="sub">devolvida: ${esc(t.devolucao)}</span>` : '—'],
      ['Reação', (t) => t.reacao ? `<b style="color:var(--err)">${esc(BS_REACAO[t.reacao.tipo])}</b> (${esc(t.reacao.gravidade)})<div class="sub">${esc(t.reacao.notificacao ?? '')}</div>` : '—'],
      ['', (t) => `<div class="actions">${t.situacao === 'reservada' ? `<button class="sm primary" data-bs-ini="${t.id}">Instalar</button><button class="sm" data-bs-dev="${t.id}">Devolver</button>` : ''}
        ${t.situacao === 'em_andamento' ? `<button class="sm primary" data-bs-fim="${t.id}">Finalizar</button>` : ''}</div>`],
    ], x.transfusoes) : '<p class="muted">Nenhuma bolsa reservada ainda.</p>'}`;
  const on = (attr, fn) => document.querySelectorAll(`#bsDet [${attr}]`).forEach((b) => b.onclick = run(() => fn(b.getAttribute(attr))));
  const fim = async (msg, err) => { toast(msg, err); await loadBloodBank(); bsDetalhe(id); };
  on('data-bs-ini', async (tid) => {
    const f = await ask('Instalar a bolsa', `<p class="muted small">Confira à beira do leito a identificação do paciente (${esc(x.paciente.nome)}) e digite o número lido na etiqueta da bolsa.</p>`,
      [{ name: 'bolsa', label: 'Número da bolsa (lido na etiqueta)', required: true }, { name: 'sinais_vitais', label: 'Sinais vitais antes (PA, FC, T)', required: true }]);
    if (!f) return;
    await api('POST', `/blood-bank/transfusions/${tid}/start`, f); fim('Transfusão instalada');
  });
  on('data-bs-dev', async (tid) => {
    const f = await ask('Devolver a bolsa à agência', '', [{ name: 'motivo', label: 'Motivo', required: true }]);
    if (!f) return;
    await api('POST', `/blood-bank/transfusions/${tid}/return`, f); fim('Bolsa devolvida ao estoque');
  });
  on('data-bs-fim', async (tid) => {
    const f = await ask('Finalizar a transfusão', '<p class="muted small">Com reação, a transfusão vira notificação na Segurança do paciente (hemovigilância).</p>', [
      { name: 'sinais_vitais', label: 'Sinais vitais ao final (PA, FC, T)', required: true },
      { name: 'reacao', label: 'Reação transfusional', options: [['nao', 'Não'], ['sim', 'Sim']] },
      { name: 'tipo_reacao', label: 'Tipo de reação', options: [['', '—'], ...Object.entries(BS_REACAO)] },
      { name: 'gravidade', label: 'Gravidade', options: [['', '—'], ['leve', 'Leve'], ['moderado', 'Moderada'], ['grave', 'Grave'], ['obito', 'Óbito']] },
      { name: 'interrompida', label: 'Transfusão', options: [['nao', 'Concluída (volume total)'], ['sim', 'Interrompida']] },
      { name: 'descricao', label: 'Descrição (reação ou motivo da interrupção)' }]);
    if (!f) return;
    const y = await api('POST', `/blood-bank/transfusions/${tid}/finish`, { sinais_vitais: f.sinais_vitais, reacao: f.reacao === 'sim', tipo_reacao: f.tipo_reacao || undefined,
      gravidade: f.gravidade || undefined, interrompida: f.interrompida === 'sim', descricao: f.descricao || undefined });
    fim(y.notificacao_seguranca ? `Reação registrada: notificação ${y.notificacao_seguranca}` : 'Transfusão finalizada', !!y.notificacao_seguranca);
  });
  $('#bsDet').scrollIntoView({ behavior: 'smooth' });
}
$('#bsRefresh').onclick = () => loadBloodBank();
$('#bsBolsa').onclick = run(async () => {
  const vence = new Date(Date.now() + 35 * 864e5 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const f = await ask('Receber bolsa do hemocentro', '', [
    { name: 'numero', label: 'Número da bolsa', required: true }, { name: 'componente', label: 'Componente', options: Object.entries(BS_COMP) },
    { name: 'tipo', label: 'ABO/Rh', options: BS_TIPOS.map((t) => [t, t]) }, { name: 'volume_ml', label: 'Volume (mL)', type: 'number', step: '1', required: true },
    { name: 'irradiada', label: 'Irradiada', options: [['nao', 'Não'], ['sim', 'Sim']] }, { name: 'filtrada', label: 'Filtrada (leucorreduzida)', options: [['nao', 'Não'], ['sim', 'Sim']] },
    { name: 'validade', label: 'Validade', type: 'datetime-local', required: true, value: vence }, { name: 'hemocentro', label: 'Hemocentro', required: true, value: 'Hemocentro Regional' }]);
  if (!f) return;
  const abo = f.tipo.slice(0, -1), rh = f.tipo.endsWith('+') ? 'pos' : 'neg';
  const b = await api('POST', '/blood-bank/units', { numero: f.numero, componente: f.componente, abo, rh, volume_ml: Number(f.volume_ml), irradiada: f.irradiada === 'sim',
    filtrada: f.filtrada === 'sim', validade: new Date(f.validade).toISOString(), hemocentro: f.hemocentro });
  toast(`Bolsa ${b.numero} (${b.tipo}) em estoque`); loadBloodBank();
});
$('#bsSolicitar').onclick = run(async () => {
  const medicos = (state.catalog?.profissionais ?? []).filter((p) => p.categoria === 'medico');
  const f = await ask('Solicitar transfusão', '<p class="muted small">A tipagem é obrigatória, exceto na emergência. Tipagem diferente de uma anterior do paciente é recusada: colha nova amostra.</p>', [
    { name: 'atendimento', label: 'Protocolo do atendimento' }, { name: 'paciente_cpf', label: 'ou CPF do paciente' },
    { name: 'profissional_id', label: 'Médico solicitante', options: [['', '—'], ...medicos.map((m) => [m.id, m.nome])] },
    { name: 'componente', label: 'Componente', options: Object.entries(BS_COMP) }, { name: 'quantidade', label: 'Quantidade de bolsas', type: 'number', step: '1', value: '1' },
    { name: 'urgencia', label: 'Urgência', options: [['rotina', 'Rotina'], ['urgente', 'Urgente'], ['emergencia', 'Emergência'], ['programada', 'Programada (reserva cirúrgica)']] },
    { name: 'tipo', label: 'Tipagem do paciente', options: [['', 'Sem tipagem (só emergência)'], ...BS_TIPOS.map((t) => [t, t])] },
    { name: 'indicacao', label: 'Indicação', required: true }, { name: 'exame', label: 'Exame que justifica (ex.: Hb 6,8 g/dL)' },
    { name: 'irradiada', label: 'Exige irradiada', options: [['nao', 'Não'], ['sim', 'Sim']] }, { name: 'filtrada', label: 'Exige filtrada', options: [['nao', 'Não'], ['sim', 'Sim']] }]);
  if (!f) return;
  const x = await api('POST', '/blood-bank/requests', { atendimento: f.atendimento || undefined, paciente_cpf: f.paciente_cpf.replace(/\D/g, '') || undefined,
    profissional_id: f.profissional_id || undefined, componente: f.componente, quantidade: Number(f.quantidade || 1), urgencia: f.urgencia,
    abo: f.tipo ? f.tipo.slice(0, -1) : undefined, rh: f.tipo ? (f.tipo.endsWith('+') ? 'pos' : 'neg') : undefined,
    indicacao: f.indicacao, exame: f.exame || undefined, irradiada: f.irradiada === 'sim', filtrada: f.filtrada === 'sim' });
  toast(`Solicitação ${x.codigo} aberta`); await loadBloodBank(); bsReservar(bsCache.solicitacoes.find((y) => y.id === x.id) ?? x);
});

// ------------------------------------------------------------------ Anatomia patológica
const AP_EXAME = { histopatologico: 'Histopatológico', imuno_histoquimica: 'Imuno-histoquímica', citologia: 'Citologia', congelacao: 'Congelação (intraoperatória)' };
const AP_MATERIAL = { biopsia: 'Biópsia', peca_cirurgica: 'Peça cirúrgica', puncao: 'Punção (PAAF/core)', outro: 'Outro' };
const AP_SIT = { coletado: 'coletado', enviado: 'no laboratório', laudado: 'laudado', comunicado: 'comunicado', cancelado: 'cancelado' };
const apSit = (v) => `<span class="badge b-${esc(v)}">${esc(AP_SIT[v] ?? v)}</span>`;
const apPrazo60 = (t) => {
  if (!t) return '<span class="muted">—</span>';
  const txt = t.inicio ? `início ${diaBR(t.inicio)} (${t.dias} dias${t.origem_inicio === 'informado' ? ', informado' : ''})`
    : t.situacao === 'vencido' ? `${t.dias} dias sem tratamento` : `restam ${t.restam} dias (até ${diaBR(t.prazo)})`;
  const ag = t.agendado ? `<div class="sub">agendado ${diaBR(t.agendado.dia)} · ${esc(t.agendado.atendimento)}${t.agendado.no_prazo ? '' : ' · <b style="color:var(--err)">depois do prazo</b>'}</div>`
    : !t.inicio ? '<div class="sub" style="color:var(--err)">sem tratamento agendado</div>' : '';
  return `${badge(t.situacao)}<div class="sub">${txt}</div>${ag}`;
};
let apCache = null;
const loadPathology = run(async () => {
  const q = new URLSearchParams({ situacao: $('#ptSituacao').value });
  if ($('#ptBusca').value.trim()) q.set('busca', $('#ptBusca').value.trim());
  const r = apCache = await api('GET', `/pathology?${q}`);
  const s = r.resumo;
  $('#ptResumo').innerHTML = `<div><b>${s.nao_enviados}</b>não enviados</div><div><b>${s.no_laboratorio}</b>no laboratório</div>
    <div class="${s.laudo_atrasado ? 'err' : ''}"><b>${s.laudo_atrasado}</b>laudos além de 30 dias</div>
    <div><b>${s.aguardando_comunicacao}</b>aguardando comunicação</div><div class="${s.malignos_nao_comunicados ? 'err' : ''}"><b>${s.malignos_nao_comunicados}</b>malignos não comunicados</div>
    <div><b>${s.tempo_medio_laudo_dias ?? '—'}</b>dias até o laudo (média 90 d)</div><div><b>${s.laudos_no_prazo_pct ?? '—'}${s.laudos_no_prazo_pct != null ? '%' : ''}</b>laudos em 30 dias (12 meses)</div>
    <div class="${s.tratamento_em_risco ? 'err' : ''}"><b>${s.tratamento_em_risco}</b>tratamento em risco (mais de 45 dias)</div>
    <div class="${s.tratamento_vencido ? 'err' : ''}"><b>${s.tratamento_vencido}</b>passaram de 60 dias</div>
    <div><b>${s.tratamento_no_prazo_pct ?? '—'}${s.tratamento_no_prazo_pct != null ? '%' : ''}</b>tratamento em 60 dias (12 meses)</div>
    <div class="${s.isquemia_acima_1h_30_dias ? 'err' : ''}"><b>${s.isquemia_acima_1h_30_dias}</b>isquemia fria acima de 1 h (30 d)</div>`;
  const pac = (e) => `${esc(e.paciente.nome)}<div class="sub">${e.paciente.prontuario ? `pront. ${esc(e.paciente.prontuario)}` : ''}${e.atendimento ? ` · ${esc(e.atendimento)}` : ''}</div>`;
  $('#pt60').innerHTML = r.prazo_60_dias.length ? table([
    ['Paciente', pac],
    ['Diagnóstico', (e) => `${esc(e.resultado.cid10 ?? '')} · laudo ${diaBR(e.resultado.data)}<div class="sub">${esc(e.codigo)} · ${esc(e.topografia)}</div>`],
    ['Prazo', (e) => apPrazo60(e.prazo_tratamento)],
    ['', (e) => `<div class="actions">${!e.prazo_tratamento.inicio ? `<button class="sm" data-pt-trat="${e.id}">Início em outro serviço</button>` : ''}<button class="sm" data-pt-det="${e.id}">Detalhes</button></div>`],
  ], r.prazo_60_dias) : '<p class="muted">Nenhum diagnóstico inicial de câncer nos últimos 90 dias.</p>';
  $('#ptLista').innerHTML = table([
    ['Exame', (e) => `<b>${esc(e.codigo)}</b><div class="sub">${esc(AP_EXAME[e.exame])} · ${esc(AP_MATERIAL[e.material])}${e.frascos > 1 ? ` · ${e.frascos} frascos` : ''}</div>`],
    ['Paciente', pac],
    ['Material', (e) => `${esc(e.topografia)}<div class="sub">coleta ${dataHora(e.coleta.em)}${e.isquemia_fria_min != null ? ` · formol em ${e.isquemia_fria_min} min` : ''}${e.isquemia_acima_1h ? ' <b style="color:var(--err)">(&gt; 1 h)</b>' : ''}</div>`],
    ['Laboratório', (e) => `${esc(e.laboratorio)}<div class="sub">${e.resultado ? `laudo ${diaBR(e.resultado.data)} · ${e.resultado.dias_ate_laudo} dias`
        : e.prazo_laudo ? `prazo ${diaBR(e.prazo_laudo)}${e.laudo_atrasado ? ' · <b style="color:var(--err)">atrasado</b>' : ''}` : 'sem suspeita de câncer'}</div>`],
    ['Resultado', (e) => e.resultado ? `${e.resultado.maligno ? '<span class="badge b-maligno">maligno</span>' : '<span class="badge b-comunicado">benigno</span>'} ${esc(e.resultado.cid10 ?? '')}
        <div class="sub">${esc(e.resultado.diagnostico.slice(0, 80))}${e.resultado.diagnostico.length > 80 ? '…' : ''}</div>` : '<span class="muted">—</span>'],
    ['Situação', (e) => apSit(e.situacao)],
    ['', (e) => `<div class="actions">${e.situacao === 'coletado' ? `<button class="sm" data-pt-env="${e.id}">Enviar ao laboratório</button>` : ''}
      ${['coletado', 'enviado'].includes(e.situacao) ? `<button class="sm primary" data-pt-res="${e.id}">Registrar laudo</button><button class="sm" data-pt-canc="${e.id}">Cancelar</button>` : ''}
      ${e.situacao === 'laudado' ? `<button class="sm primary" data-pt-com="${e.id}">Comunicar ao médico</button>` : ''}<button class="sm" data-pt-det="${e.id}">Detalhes</button></div>`],
  ], r.exames);
  const on = (attr, fn) => document.querySelectorAll(`#tab-patologia [${attr}]`).forEach((b) => b.onclick = run(() => fn(b.getAttribute(attr))));
  const acha = (id) => r.exames.find((x) => x.id === id) ?? r.prazo_60_dias.find((x) => x.id === id);
  on('data-pt-env', async (id) => {
    const e = acha(id);
    const f = await ask(`Enviar ${e.codigo}`, '', [{ name: 'laboratorio', label: 'Laboratório', required: true, value: e.laboratorio }]);
    if (!f) return;
    await api('POST', `/pathology/${id}/send`, f); toast(`${e.codigo} enviado ao laboratório`); loadPathology();
  });
  on('data-pt-res', async (id) => {
    const e = acha(id);
    const p = ask(`Laudo de ${e.codigo}`, `<p class="muted small">${esc(e.paciente.nome)} · ${esc(AP_MATERIAL[e.material])} de ${esc(e.topografia)}. O laudo maligno de biópsia ou punção é o diagnóstico inicial e abre o prazo de 60 dias até o tratamento.</p>`, [
      { name: 'data_laudo', label: 'Data do laudo', type: 'date', required: true, value: today() },
      { name: 'numero_laudo', label: 'Número do laudo no laboratório' },
      { name: 'diagnostico', label: 'Diagnóstico (conclusão do laudo)', required: true },
      { name: 'maligno', label: 'Malignidade', options: [['nao', 'Benigno / sem neoplasia maligna'], ['sim', 'Maligno']] },
      { name: 'cid10', label: 'CID-10 (obrigatório se maligno, ex.: C50.4)' },
      { name: 'morfologia', label: 'Morfologia CID-O (ex.: 8500/3)' },
      { name: 'inicial', label: 'Diagnóstico inicial de câncer (conta os 60 dias)', options: [['auto', e.material === 'peca_cirurgica' ? 'Automático (peça: não)' : 'Automático (sim, se maligno)'], ['sim', 'Sim'], ['nao', 'Não']] }]);
    const f = await p;
    if (!f) return;
    const x = await api('POST', `/pathology/${id}/result`, { data_laudo: f.data_laudo, numero_laudo: f.numero_laudo || undefined, diagnostico: f.diagnostico,
      maligno: f.maligno === 'sim', cid10: f.cid10 || undefined, morfologia: f.morfologia || undefined,
      diagnostico_inicial: f.inicial === 'auto' ? undefined : f.inicial === 'sim' });
    toast(x.resultado.maligno ? `${x.codigo}: laudo maligno registrado. Comunique o médico.` : `${x.codigo}: laudo registrado`, x.resultado.maligno); loadPathology();
  });
  on('data-pt-com', async (id) => {
    const e = acha(id);
    const f = await ask(`Comunicar ${e.codigo}`, `<p class="muted small">${e.resultado.maligno ? '<b>Laudo maligno.</b> ' : ''}${esc(e.resultado.diagnostico)}</p>`,
      [{ name: 'comunicado_a', label: 'Comunicado a (médico e meio)', required: true }, { name: 'observacao', label: 'Observação' }]);
    if (!f) return;
    await api('POST', `/pathology/${id}/communicate`, { comunicado_a: f.comunicado_a, observacao: f.observacao || undefined }); toast('Comunicação registrada'); loadPathology();
  });
  on('data-pt-trat', async (id) => {
    const e = acha(id);
    const f = await ask('Início do tratamento em outro serviço', `<p class="muted small">${esc(e.paciente.nome)} · laudo de ${diaBR(e.resultado.data)}. Tratamentos feitos aqui (quimioterapia, cirurgia, radioterapia) são reconhecidos sozinhos.</p>`,
      [{ name: 'iniciado_em', label: 'Data do início', type: 'date', required: true, value: today() }, { name: 'observacao', label: 'Onde e qual tratamento', required: true }]);
    if (!f) return;
    await api('POST', `/pathology/${id}/treatment`, f); toast('Início do tratamento registrado'); loadPathology();
  });
  on('data-pt-canc', async (id) => {
    const e = acha(id);
    const f = await ask(`Cancelar ${e.codigo}`, '', [{ name: 'motivo', label: 'Motivo (amostra perdida, sem identificação etc.)', required: true }]);
    if (!f) return;
    await api('POST', `/pathology/${id}/cancel`, f); toast(`${e.codigo} cancelado`); loadPathology();
  });
  on('data-pt-det', async (id) => {
    const e = await api('GET', `/pathology/${id}`);
    const lin = (k, v) => (v ? `<tr><th>${k}</th><td>${v}</td></tr>` : '');
    $('#ptDet').hidden = false;
    $('#ptDet').innerHTML = `<h3>${esc(e.codigo)} · ${esc(e.paciente.nome)} ${apSit(e.situacao)}</h3><table class="kv">
      ${lin('Exame', `${esc(AP_EXAME[e.exame])} · ${esc(AP_MATERIAL[e.material])} · ${esc(e.topografia)}${e.lateralidade && e.lateralidade !== 'nao_se_aplica' ? ` (${esc(e.lateralidade)})` : ''}`)}
      ${lin('Solicitante', esc(e.solicitante ?? ''))}
      ${lin('Coleta', `${dataHora(e.coleta.em)} · ${esc(e.coleta.por)}${e.atendimento ? ` · ${esc(e.atendimento)}` : ''}`)}
      ${lin('Fixação', e.fixacao_em ? `${dataHora(e.fixacao_em)} · isquemia fria ${e.isquemia_fria_min} min${e.isquemia_acima_1h ? ' (acima de 1 h)' : ''}` : '')}
      ${lin('Laboratório', `${esc(e.laboratorio)}${e.envio ? ` · enviado ${dataHora(e.envio.em)} por ${esc(e.envio.por)}` : ''}`)}
      ${lin('Prazo do laudo', e.prazo_laudo ? `${diaBR(e.prazo_laudo)}${e.resultado ? (e.resultado.no_prazo ? ' · cumprido' : ' · <b style="color:var(--err)">não cumprido</b>') : ''}` : '')}
      ${lin('Laudo', e.resultado ? `${diaBR(e.resultado.data)}${e.resultado.numero ? ` · nº ${esc(e.resultado.numero)}` : ''} · ${e.resultado.dias_ate_laudo} dias após a coleta` : '')}
      ${lin('Diagnóstico', e.resultado ? `${e.resultado.maligno ? '<b>Maligno.</b> ' : ''}${esc(e.resultado.diagnostico)}${e.resultado.cid10 ? ` · CID ${esc(e.resultado.cid10)}` : ''}${e.resultado.morfologia ? ` · CID-O ${esc(e.resultado.morfologia)}` : ''}` : '')}
      ${lin('Comunicação', e.comunicacao ? `${esc(e.comunicacao.a)} · ${dataHora(e.comunicacao.em)} por ${esc(e.comunicacao.por)}` : '')}
      ${lin('Prazo de 60 dias', e.prazo_tratamento ? apPrazo60(e.prazo_tratamento) + (e.prazo_tratamento.observacao ? `<div class="sub">${esc(e.prazo_tratamento.observacao)}</div>` : '') : '')}
      ${lin('Cancelamento', esc(e.cancelamento ?? ''))}${lin('Observação', esc(e.observacao ?? ''))}</table>`;
    $('#ptDet').scrollIntoView({ behavior: 'smooth' });
  });
});
$('#ptRefresh').onclick = () => loadPathology();
$('#ptSituacao').onchange = () => loadPathology();
$('#ptBusca').onkeydown = (ev) => { if (ev.key === 'Enter') loadPathology(); };
$('#ptNova').onclick = run(async () => {
  const agora = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const medicos = (state.catalog?.profissionais ?? []).filter((p) => p.categoria === 'medico');
  const f = await ask('Nova coleta', '<p class="muted small">Informe o protocolo do atendimento em que o material foi colhido ou o CPF do paciente. O código AP gerado vai na etiqueta do frasco.</p>', [
    { name: 'atendimento', label: 'Protocolo do atendimento (ex.: ONC-2026-000123)' }, { name: 'paciente_cpf', label: 'ou CPF do paciente (só números)' },
    { name: 'profissional_id', label: 'Médico solicitante', options: [['', '—'], ...medicos.map((m) => [m.id, m.nome])] },
    { name: 'exame', label: 'Exame', options: Object.entries(AP_EXAME) }, { name: 'material', label: 'Material', options: Object.entries(AP_MATERIAL) },
    { name: 'topografia', label: 'Topografia (ex.: mama esquerda, QSE)', required: true },
    { name: 'lateralidade', label: 'Lateralidade', options: [['nao_se_aplica', 'Não se aplica'], ['direita', 'Direita'], ['esquerda', 'Esquerda'], ['bilateral', 'Bilateral']] },
    { name: 'frascos', label: 'Frascos', type: 'number', step: '1', value: '1' },
    { name: 'suspeita', label: 'Suspeita de câncer (prazo de 30 dias)', options: [['sim', 'Sim'], ['nao', 'Não']] },
    { name: 'coletado_em', label: 'Coletado em', type: 'datetime-local', required: true, value: agora },
    { name: 'fixacao_em', label: 'Entrada no formol (para a isquemia fria)', type: 'datetime-local' },
    { name: 'laboratorio', label: 'Laboratório', required: true }]);
  if (!f) return;
  const x = await api('POST', '/pathology', {
    atendimento: f.atendimento || undefined, paciente_cpf: f.paciente_cpf.replace(/\D/g, '') || undefined, profissional_id: f.profissional_id || undefined,
    exame: f.exame, material: f.material, topografia: f.topografia, lateralidade: f.lateralidade, frascos: Number(f.frascos || 1),
    suspeita_cancer: f.suspeita === 'sim', coletado_em: new Date(f.coletado_em).toISOString(),
    fixacao_em: f.fixacao_em ? new Date(f.fixacao_em).toISOString() : undefined, laboratorio: f.laboratorio });
  toast(`Coleta registrada: etiqueta ${x.codigo}`); loadPathology();
});

// ------------------------------------------------------------------ CME
const CM_METODO = { vapor: 'Vapor (autoclave)', peroxido: 'Peróxido de hidrogênio', oxido_etileno: 'Óxido de etileno' };
let cmCache = null;
const loadCme = run(async () => {
  const r = cmCache = await api('GET', '/cme');
  const s = r.resumo;
  $('#cmResumo').innerHTML = `<div><b>${s.disponiveis}</b>kits disponíveis</div><div><b>${s.sujos}</b>sujos</div><div><b>${s.em_esterilizacao}</b>em esterilização</div>
    <div><b>${s.em_uso}</b>em uso</div><div class="${s.vencidos ? 'err' : ''}"><b>${s.vencidos}</b>vencidos</div><div><b>${s.vencem_em_3_dias}</b>vencem em 3 dias</div>
    <div><b>${s.cargas_em_processamento}</b>cargas em processamento</div><div class="${s.biologico_pendente ? 'err' : ''}"><b>${s.biologico_pendente}</b>biológico pendente</div>
    <div class="${s.falhas_30_dias ? 'err' : ''}"><b>${s.falhas_30_dias}</b>falhas em 30 dias (de ${s.cargas_30_dias})</div>`;
  $('#cmKits').innerHTML = table([
    ['Kit', (k) => `<b>${esc(k.codigo)}</b><div class="sub">${esc(k.nome)}</div>`],
    ['Situação', (k) => badge(k.situacao)],
    ['Esterilização', (k) => k.esterilizacao && ['esterilizado', 'vencido'].includes(k.situacao)
        ? `${esc(k.esterilizacao.carga)}<div class="sub">validade ${diaBR(k.esterilizacao.validade)}${k.esterilizacao.biologico === 'pendente' ? ' · biológico pendente' : ''}</div>` : '<span class="muted">—</span>'],
    ['Em uso', (k) => k.uso ? `${esc(k.uso.paciente)}<div class="sub">${esc(k.uso.atendimento)} · ${dataHora(k.uso.em)}</div>` : '<span class="muted">—</span>'],
    ['', (k) => `<div class="actions">${k.situacao === 'esterilizado' ? `<button class="sm" data-cm-usar="${k.id}">Usar no paciente</button>` : ''}
      ${k.situacao === 'em_uso' ? `<button class="sm" data-cm-dev="${k.id}">Devolver à CME</button>` : ''}<button class="sm" data-cm-kit="${k.id}">Histórico</button></div>`],
  ], r.kits);
  $('#cmCargas').innerHTML = table([
    ['Carga', (c) => `<b>${esc(c.codigo)}</b><div class="sub">${dataHora(c.inicio.em)} · ${esc(c.esterilizador)}</div>`],
    ['Método', (c) => `${esc(CM_METODO[c.metodo])}<div class="sub">validade ${c.validade_dias} dias · ${c.itens} kit(s)</div>`],
    ['Indicadores', (c) => c.situacao === 'em_processamento' ? '<span class="muted">aguardando fim do ciclo</span>'
        : `químico ${c.indicador_quimico_ok ? 'conforme' : '<b style="color:var(--err)">não conforme</b>'}<div class="sub">biológico ${esc(c.indicador_biologico.replace('_', ' '))}</div>`],
    ['Situação', (c) => badge(c.situacao)],
    ['', (c) => `<div class="actions">${c.situacao === 'em_processamento' ? `<button class="sm primary" data-cm-res="${c.id}">Fim do ciclo</button>` : ''}
      ${c.situacao === 'liberada' && c.indicador_biologico === 'pendente' ? `<button class="sm" data-cm-bio="${c.id}">Biológico</button>` : ''}
      <button class="sm" data-cm-carga="${c.id}">Detalhes</button></div>`],
  ], r.cargas);
  const on = (attr, fn) => document.querySelectorAll(`#tab-cme [${attr}]`).forEach((b) => b.onclick = run(() => fn(b.getAttribute(attr))));
  on('data-cm-usar', async (id) => {
    const k = r.kits.find((x) => x.id === id);
    const f = await ask(`Usar ${k.codigo}`, `<p class="muted small">Esterilizado na carga ${esc(k.esterilizacao.carga)}, válido até ${diaBR(k.esterilizacao.validade)}.</p>`,
      [{ name: 'atendimento', label: 'Protocolo do atendimento (ex.: ONC-2026-000123)', required: true }]);
    if (!f) return;
    await api('POST', `/cme/kits/${id}/use`, f); toast(`${k.codigo} registrado no atendimento`); loadCme();
  });
  on('data-cm-dev', async (id) => { await api('POST', `/cme/kits/${id}/return`, {}); toast('Kit devolvido para reprocessamento'); loadCme(); });
  on('data-cm-kit', async (id) => {
    const k = await api('GET', `/cme/kits/${id}`);
    $('#cmDet').hidden = false;
    $('#cmDet').innerHTML = `<h3>${esc(k.codigo)} · ${esc(k.nome)} ${badge(k.situacao)}</h3>${table([
      ['Carga', (h) => `${esc(h.carga)}<div class="sub">${dataHora(h.esterilizado_em)} · ${esc(CM_METODO[h.metodo])}</div>`],
      ['Resultado', (h) => `${badge(h.situacao_carga)}<div class="sub">biológico ${esc(h.biologico.replace('_', ' '))}${h.validade ? ` · validade ${diaBR(h.validade)}` : ''}</div>`],
      ['Paciente', (h) => h.paciente ? `${esc(h.paciente)}<div class="sub">${esc(h.atendimento)} · ${dataHora(h.usado_em)}</div>` : '<span class="muted">não usado</span>'],
    ], k.historico)}`;
    $('#cmDet').scrollIntoView({ behavior: 'smooth' });
  });
  on('data-cm-carga', async (id) => {
    const c = await api('GET', `/cme/loads/${id}`);
    $('#cmDet').hidden = false;
    $('#cmDet').innerHTML = `<h3>${esc(c.codigo)} · ${esc(c.esterilizador)} ${badge(c.situacao)}</h3>
      <p class="muted small">${esc(CM_METODO[c.metodo])} · aberta por ${esc(c.inicio.por)} em ${dataHora(c.inicio.em)}${c.observacao ? ` · ${esc(c.observacao)}` : ''}</p>${table([
      ['Kit', (i) => `<b>${esc(i.codigo)}</b><div class="sub">${esc(i.nome)}</div>`], ['Validade', (i) => (i.validade ? diaBR(i.validade) : '—')],
      ['Pacientes', (i) => i.usos.length ? i.usos.map((u) => `${esc(u.paciente)} <span class="sub">${esc(u.atendimento)}</span>`).join('<br>') : '<span class="muted">nenhum</span>'],
    ], c.itens)}`;
    $('#cmDet').scrollIntoView({ behavior: 'smooth' });
  });
  on('data-cm-res', async (id) => {
    const p = ask('Fim do ciclo', '<p class="muted small">Indicador químico não conforme reprova a carga e os kits voltam a sujo.</p>', [
      { name: 'quimico', label: 'Indicador químico', options: [['sim', 'Conforme (viragem completa)'], ['nao', 'Não conforme']] },
      { name: 'biologico', label: 'Indicador biológico', options: [['pendente', 'Pendente (incubando)'], ['negativo', 'Negativo'], ['positivo', 'Positivo'], ['nao_realizado', 'Não realizado nesta carga']] },
      { name: 'observacao', label: 'Observação' }]);
    const f = await p;
    if (!f) return;
    const x = await api('POST', `/cme/loads/${id}/result`, { indicador_quimico_ok: f.quimico === 'sim', indicador_biologico: f.biologico, observacao: f.observacao || undefined });
    toast(x.situacao === 'liberada' ? `Carga ${x.codigo} liberada` : `Carga ${x.codigo} reprovada: kits voltam a sujo`, x.situacao !== 'liberada'); loadCme();
  });
  on('data-cm-bio', async (id) => {
    const f = await ask('Indicador biológico', '<p class="muted small">Positivo recolhe a carga: os kits guardados voltam a sujo e cada paciente em que um kit foi usado vira notificação na Segurança do paciente.</p>',
      [{ name: 'resultado', label: 'Resultado', options: [['negativo', 'Negativo'], ['positivo', 'Positivo']] }, { name: 'observacao', label: 'Observação' }]);
    if (!f) return;
    const x = await api('POST', `/cme/loads/${id}/biological`, { resultado: f.resultado, observacao: f.observacao || undefined });
    toast(x.situacao === 'recolhida' ? `Carga recolhida: ${x.kits_recolhidos.length} kit(s) recolhido(s), ${x.notificacoes_seguranca.length} notificação(ões) de segurança` : 'Biológico negativo registrado',
          x.situacao === 'recolhida'); loadCme();
  });
});
$('#cmRefresh').onclick = () => loadCme();
$('#cmNovoKit').onclick = run(async () => {
  const f = await ask('Novo kit', '', [{ name: 'codigo', label: 'Código da etiqueta (ex.: CX-MAMA-03)', required: true }, { name: 'nome', label: 'Nome', required: true },
    { name: 'tipo', label: 'Tipo', options: [['caixa', 'Caixa'], ['pacote', 'Pacote'], ['avulso', 'Avulso']] }]);
  if (!f) return;
  await api('POST', '/cme/kits', f); toast('Kit cadastrado'); loadCme();
});
$('#cmNovaCarga').onclick = run(async () => {
  const r = cmCache ?? await api('GET', '/cme');
  const aptos = r.kits.filter((k) => ['sujo', 'vencido'].includes(k.situacao));
  if (!aptos.length) return toast('Nenhum kit sujo ou vencido para esterilizar', true);
  const html = `<p class="muted small">Kits para a carga</p><div class="hg-check">${aptos.map((k) =>
    `<label><input type="checkbox" name="kit" value="${k.id}" checked>${esc(k.codigo)}${k.situacao === 'vencido' ? ' (vencido)' : ''}</label>`).join('')}</div>`;
  const p = ask('Nova carga', html, [{ name: 'esterilizador', label: 'Esterilizador', required: true, value: 'Autoclave 1' },
    { name: 'metodo', label: 'Método', options: Object.entries(CM_METODO) }, { name: 'validade', label: 'Validade em dias (vazio = padrão do método)', type: 'number', step: '1' }]);
  let marcados = aptos.map((k) => k.id);
  document.querySelectorAll('#modalBody [name=kit]').forEach((x) => x.onchange = () => {
    marcados = [...document.querySelectorAll('#modalBody [name=kit]:checked')].map((y) => y.value); });
  const f = await p;
  if (!f) return;
  if (!marcados.length) return toast('Selecione ao menos um kit', true);
  const c = await api('POST', '/cme/loads', { esterilizador: f.esterilizador, metodo: f.metodo, validade_dias: f.validade ? Number(f.validade) : undefined, kits: marcados });
  toast(`Carga ${c.codigo} aberta com ${c.itens.length} kit(s)`); loadCme();
});
