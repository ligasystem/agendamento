// Liga System — menu radial da tela inicial. Vanilla JS, sem dependências.
// Dados em modules.js; a navegação para as abas fica com quem chama (app.js → initHub).
import { MODULOS } from './modules.js';

const ICONES = {
  coracao: 'M12 20s-7-4.4-9.2-8.8A5 5 0 0 1 12 6.3a5 5 0 0 1 9.2 4.9C19 15.6 12 20 12 20z M7 12h2.5l1.5-2.5 2 5 1.5-2.5H17',
  microscopio: 'M9 3h6 M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3 M7.6 15h8.8',
  cama: 'M3 6v14 M3 15h18v5 M21 15v-2a3 3 0 0 0-3-3h-7v5 M7 12.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z',
  escudo: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z M9 12l2 2 4-4',
  caixa: 'M3 7.5l9-4.5 9 4.5v9l-9 4.5-9-4.5z M3 7.5l9 4.5 9-4.5 M12 12v9',
  recibo: 'M6 3h12v18l-3-2-3 2-3-2-3 2z M9 8h6 M9 12h6 M9 16h4',
  moedas: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M15 9.5c-.5-1-1.6-1.5-3-1.5-1.7 0-3 .8-3 2s1.3 1.7 3 2 3 .8 3 2-1.3 2-3 2c-1.4 0-2.5-.5-3-1.5 M12 6.5V8 M12 16v1.5',
  balanca: 'M12 3v18 M7 21h10 M5 7h14 M5 7l-3 6a3 3 0 0 0 6 0z M19 7l-3 6a3 3 0 0 0 6 0z',
  grafico: 'M4 4v16h16 M8 16v-4 M12 16V8 M16 16v-6 M20 16v-9',
  agenda: 'M4 6h16v14H4z M4 10h16 M8 3v4 M16 3v4 M8 14h3 M13 14h3 M8 17h3',
  cruz: 'M12 6v12 M6 12h12',
};
const icone = (k, cls = '') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONES[k] ?? ICONES.cruz}"/></svg>`;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Busca sem acento e sem caixa: "farmacia" acha "Farmácia". */
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;

const TOTAL_SUBS = MODULOS.reduce((n, m) => n + m.subs.length, 0);
const TOTAL_INTEGRADOS = MODULOS.reduce((n, m) => n + m.subs.filter((s) => s.status === 'integrado').length, 0);

/**
 * Desenha o hub em `root`.
 *  navigate(ir): leva à aba/filtro do submódulo integrado.
 *  getRole(): papel de quem está logado (submódulos com role diferente aparecem como restritos).
 */
export function initHub(root, { navigate, getRole }) {
  let selecionado = null;     // macro aberto no painel lateral
  let focoAnterior = null;    // para devolver o foco ao fechar o painel

  root.innerHTML = `
    <div class="hub">
      <div class="hub-head">
        <div>
          <h1 class="hub-title">Liga System</h1>
          <p class="hub-subtitle">Gestão hospitalar integrada · ${MODULOS.length} macro-módulos · ${TOTAL_SUBS} submódulos · ${TOTAL_INTEGRADOS} já em uso</p>
        </div>
        <div class="hub-search" role="search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M20 20l-4-4"/></svg>
          <input id="hubBusca" type="search" placeholder="Buscar módulo ou função…"
                 autocomplete="off" aria-label="Buscar módulo ou submódulo" aria-controls="hubResultados" aria-expanded="false">
          <ul id="hubResultados" class="hub-results" role="listbox" hidden></ul>
        </div>
      </div>
      <div class="hub-legend" aria-hidden="true">
        <span><i class="dot dot-ok"></i> Integrado: abre a tela do sistema</span>
        <span><i class="dot dot-soon"></i> Em breve: módulo de gestão previsto</span>
      </div>
      <div class="hub-stage" id="hubStage">
        <svg class="hub-links" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <circle class="hub-ring" cx="50" cy="50" r="38"/>
          ${MODULOS.map((m, i) => { const p = pos(i); return `<line data-link="${m.id}" x1="50" y1="50" x2="${p.x}" y2="${p.y}" style="--h:${m.cor}"/>`; }).join('')}
        </svg>
        <div class="hub-center" id="hubCenter" aria-live="polite"></div>
        <ul class="hub-orbit" aria-label="Macro-módulos">
          ${MODULOS.map((m, i) => { const p = pos(i); const ok = m.subs.filter((s) => s.status === 'integrado').length; return `
          <li style="--x:${p.x}%;--y:${p.y}%;--h:${m.cor};--i:${i}">
            <button class="hub-node" data-mod="${m.id}" aria-haspopup="dialog"
                    aria-label="${esc(m.nome)}: ${plural(m.subs.length, 'submódulo', 'submódulos')}, ${ok} integrados">
              <span class="hub-node-icon">${icone(m.icone)}</span>
              <span class="hub-node-name">${esc(m.nome)}</span>
              <span class="hub-node-count">${m.subs.length}${ok ? ` · <b>${ok} em uso</b>` : ''}</span>
            </button>
          </li>`; }).join('')}
        </ul>
      </div>
      <aside class="hub-drawer" id="hubDrawer" role="dialog" aria-modal="false" aria-labelledby="hubDrawerTitle" hidden>
        <div class="hub-drawer-inner" id="hubDrawerBody"></div>
      </aside>
      <div class="hub-backdrop" id="hubBackdrop" hidden></div>
    </div>`;

  const $ = (s) => root.querySelector(s);
  const nodes = [...root.querySelectorAll('.hub-node')];
  const porId = Object.fromEntries(MODULOS.map((m) => [m.id, m]));

  // ---------------------------------------------------------------- centro (feedback contextual)
  function centro(m) {
    const el = $('#hubCenter');
    if (!m) {
      el.classList.remove('is-mod');
      el.style.removeProperty('--h');
      el.innerHTML = `
        <span class="hub-center-logo">${icone('cruz')}</span>
        <strong class="hub-center-name">Liga System</strong>
        <span class="hub-center-desc">Passe o mouse ou toque em um módulo</span>`;
      return;
    }
    const ok = m.subs.filter((s) => s.status === 'integrado').length;
    el.classList.add('is-mod');
    el.style.setProperty('--h', m.cor);
    el.innerHTML = `
      <span class="hub-center-logo">${icone(m.icone)}</span>
      <strong class="hub-center-name">${esc(m.nome)}</strong>
      <span class="hub-center-desc">${esc(m.descricao)}</span>
      <span class="hub-center-meta">${plural(m.subs.length, 'submódulo', 'submódulos')} · ${ok} integrado${ok === 1 ? '' : 's'}</span>
      ${selecionado ? '<button type="button" class="hub-center-back" data-voltar>Visão geral</button>' : ''}`;
  }

  function destacar(id) {
    root.querySelectorAll('[data-link]').forEach((l) => l.classList.toggle('is-active', l.dataset.link === id));
    nodes.forEach((n) => n.classList.toggle('is-active', n.dataset.mod === id));
    centro(id ? porId[id] : selecionado ? porId[selecionado] : null);
  }

  // ---------------------------------------------------------------- nós: hover, foco, clique, setas
  nodes.forEach((n, i) => {
    n.addEventListener('mouseenter', () => destacar(n.dataset.mod));
    n.addEventListener('focus', () => destacar(n.dataset.mod));
    n.addEventListener('mouseleave', () => destacar(selecionado));
    n.addEventListener('blur', () => destacar(selecionado));
    n.addEventListener('click', () => abrir(n.dataset.mod));
    n.addEventListener('keydown', (ev) => {
      const passo = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[ev.key];
      if (!passo) return;
      ev.preventDefault();
      nodes[(i + passo + nodes.length) % nodes.length].focus();
    });
  });
  $('#hubCenter').addEventListener('click', (ev) => { if (ev.target.closest('[data-voltar]')) fechar(); });

  // ---------------------------------------------------------------- painel lateral com os submódulos
  function abrir(id, filtroInicial = '', destaque = null) {
    const m = porId[id];
    if (!m) return;
    focoAnterior = root.querySelector(`.hub-node[data-mod="${id}"]`) ?? document.activeElement;
    selecionado = id;
    const ok = m.subs.filter((s) => s.status === 'integrado').length;
    const drawer = $('#hubDrawer');
    drawer.style.setProperty('--h', m.cor);
    $('#hubDrawerBody').innerHTML = `
      <header class="hub-drawer-head">
        <span class="hub-drawer-icon">${icone(m.icone)}</span>
        <div>
          <h2 id="hubDrawerTitle">${esc(m.nome)}</h2>
          <p>${esc(m.descricao)}</p>
          <p class="hub-drawer-meta">${plural(m.subs.length, 'submódulo', 'submódulos')} · ${ok} integrado${ok === 1 ? '' : 's'} · ${m.subs.length - ok} em breve</p>
        </div>
        <button type="button" class="hub-close" data-fechar aria-label="Fechar">×</button>
      </header>
      <label class="hub-filter"><span class="sr-only">Filtrar submódulos</span>
        <input type="search" id="hubFiltro" placeholder="Filtrar em ${esc(m.nome)}…" value="${esc(filtroInicial)}" autocomplete="off">
      </label>
      <div class="hub-chips" role="group" aria-label="Mostrar">
        <button type="button" class="chip is-on" data-st="">Todos</button>
        <button type="button" class="chip" data-st="integrado">Integrados</button>
        <button type="button" class="chip" data-st="em_breve">Em breve</button>
      </div>
      <ul class="hub-subs" id="hubSubs">
        ${m.subs.map((s, k) => {
          const restrito = s.role && s.role !== getRole();
          const st = s.status === 'integrado' ? (restrito ? 'restrito' : 'integrado') : 'em_breve';
          const rotulo = { integrado: 'Integrado', restrito: `Só ${s.role}`, em_breve: 'Em breve' }[st];
          return `<li data-sub="${k}" data-st="${s.status}" data-busca="${esc(norm(`${s.nome} ${s.desc}`))}">
            <button type="button" class="hub-sub st-${st}" data-k="${k}" aria-describedby="hubSubD${k}" ${st === 'em_breve' ? 'aria-expanded="false"' : ''}>
              <span class="hub-sub-name">${esc(s.nome)}</span>
              <span class="hub-sub-badge">${rotulo}</span>
              <span class="hub-sub-desc" id="hubSubD${k}">${esc(s.desc)}</span>
              <span class="hub-sub-more">${st === 'integrado' ? 'Abrir →'
                : st === 'restrito' ? 'Peça acesso ao administrador do hospital.'
                : 'Módulo de gestão previsto no roteiro do Liga System. Ainda sem tela no sistema.'}</span>
            </button></li>`;
        }).join('')}
      </ul>
      <p class="hub-empty" id="hubVazio" hidden>Nenhum submódulo com esse filtro.</p>
      <footer class="hub-drawer-foot"><button type="button" class="link" data-fechar>← Voltar à visão geral</button></footer>`;
    drawer.hidden = false;
    $('#hubBackdrop').hidden = false;
    requestAnimationFrame(() => drawer.classList.add('is-open'));
    root.querySelector('.hub').classList.add('has-drawer');
    destacar(id);
    filtrar();
    if (destaque != null) {
      const alvo = $(`#hubSubs [data-k="${destaque}"]`);
      alvo?.classList.add('is-flash');
      alvo?.focus();
      alvo?.scrollIntoView({ block: 'nearest' });
    } else $('#hubFiltro').focus();
  }

  function fechar() {
    if (!selecionado) return;
    selecionado = null;
    const drawer = $('#hubDrawer');
    drawer.classList.remove('is-open');
    $('#hubBackdrop').hidden = true;
    root.querySelector('.hub').classList.remove('has-drawer');
    setTimeout(() => { if (!selecionado) drawer.hidden = true; }, 220);
    destacar(null);
    focoAnterior?.focus?.();
  }

  let filtroStatus = '';
  function filtrar() {
    const q = norm($('#hubFiltro')?.value);
    let vis = 0;
    root.querySelectorAll('#hubSubs li').forEach((li) => {
      const ok = (!q || li.dataset.busca.includes(q)) && (!filtroStatus || li.dataset.st === filtroStatus);
      li.hidden = !ok; if (ok) vis += 1;
    });
    $('#hubVazio').hidden = vis > 0;
  }

  $('#hubDrawer').addEventListener('input', (ev) => { if (ev.target.id === 'hubFiltro') filtrar(); });
  $('#hubDrawer').addEventListener('click', (ev) => {
    if (ev.target.closest('[data-fechar]')) return fechar();
    const chip = ev.target.closest('.chip');
    if (chip) {
      filtroStatus = chip.dataset.st;
      root.querySelectorAll('.hub-chips .chip').forEach((c) => c.classList.toggle('is-on', c === chip));
      return filtrar();
    }
    const b = ev.target.closest('.hub-sub');
    if (!b) return;
    const s = porId[selecionado].subs[Number(b.dataset.k)];
    if (b.classList.contains('st-integrado')) { fechar(); navigate(s.ir); return; }
    if (b.hasAttribute('aria-expanded')) b.setAttribute('aria-expanded', String(b.getAttribute('aria-expanded') !== 'true'));
    else b.classList.toggle('is-open');
  });
  $('#hubBackdrop').addEventListener('click', fechar);
  root.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && selecionado) { ev.stopPropagation(); fechar(); } });

  // ---------------------------------------------------------------- busca global
  const busca = $('#hubBusca');
  const lista = $('#hubResultados');
  let resultados = [];
  let ativo = -1;

  function buscar() {
    const q = norm(busca.value);
    resultados = [];
    if (q) {
      MODULOS.forEach((m) => {
        if (norm(`${m.nome} ${m.descricao}`).includes(q)) resultados.push({ m, k: null });
        m.subs.forEach((s, k) => { if (norm(`${s.nome} ${s.desc}`).includes(q)) resultados.push({ m, k }); });
      });
    }
    const achados = new Set(resultados.map((r) => r.m.id));
    root.querySelector('.hub').classList.toggle('is-searching', Boolean(q));
    nodes.forEach((n) => {
      n.classList.toggle('is-match', Boolean(q) && achados.has(n.dataset.mod));
      n.classList.toggle('is-dim', Boolean(q) && !achados.has(n.dataset.mod));
    });
    root.querySelectorAll('[data-link]').forEach((l) => l.classList.toggle('is-match', Boolean(q) && achados.has(l.dataset.link)));
    ativo = resultados.length ? 0 : -1;
    desenharResultados(q);
  }

  function desenharResultados(q) {
    if (!q) { lista.hidden = true; busca.setAttribute('aria-expanded', 'false'); return; }
    lista.innerHTML = resultados.length ? resultados.slice(0, 14).map((r, i) => {
      const s = r.k == null ? null : r.m.subs[r.k];
      return `<li role="option" id="hubRes${i}" class="${i === ativo ? 'is-active' : ''}" data-i="${i}" style="--h:${r.m.cor}" aria-selected="${i === ativo}">
        ${icone(r.m.icone)}<span><b>${esc(s ? s.nome : r.m.nome)}</b><small>${s ? `${esc(r.m.nome)} · ${s.status === 'integrado' ? 'Integrado' : 'Em breve'}` : 'Macro-módulo'}</small></span></li>`;
    }).join('') + (resultados.length > 14 ? `<li class="hub-results-more">+${resultados.length - 14} resultados: refine a busca</li>` : '')
      : '<li class="hub-results-none">Nada encontrado. Tente outra palavra.</li>';
    lista.hidden = false;
    busca.setAttribute('aria-expanded', 'true');
    busca.setAttribute('aria-activedescendant', ativo >= 0 ? `hubRes${ativo}` : '');
  }

  function escolher(i) {
    const r = resultados[i];
    if (!r) return;
    lista.hidden = true;
    busca.setAttribute('aria-expanded', 'false');
    abrir(r.m.id, '', r.k);
  }

  busca.addEventListener('input', buscar);
  busca.addEventListener('focus', () => { if (busca.value) buscar(); });
  busca.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      if (!resultados.length) return;
      ev.preventDefault();
      ativo = (ativo + (ev.key === 'ArrowDown' ? 1 : -1) + Math.min(resultados.length, 14)) % Math.min(resultados.length, 14);
      desenharResultados(norm(busca.value));
    } else if (ev.key === 'Enter') { ev.preventDefault(); escolher(ativo); }
    else if (ev.key === 'Escape') { busca.value = ''; buscar(); }
  });
  lista.addEventListener('mousedown', (ev) => {   // mousedown: antes do blur fechar a lista
    const li = ev.target.closest('[data-i]');
    if (li) { ev.preventDefault(); escolher(Number(li.dataset.i)); }
  });
  busca.addEventListener('blur', () => setTimeout(() => { lista.hidden = true; busca.setAttribute('aria-expanded', 'false'); }, 120));

  centro(null);
  return { fechar };
}

/** Posição do nó i na órbita, em % do palco (o primeiro fica no topo, sentido horário). */
function pos(i) {
  const a = (-90 + (360 / MODULOS.length) * i) * (Math.PI / 180);
  const r = 38;
  return { x: +(50 + r * Math.cos(a)).toFixed(2), y: +(50 + r * Math.sin(a)).toFixed(2) };
}
