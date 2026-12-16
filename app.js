(() => {
  'use strict';

  const MIN_MEMBERS = 2;
  const MAX_MEMBERS = 10;
  const TOKEN_KEY = 'projectboard.token';
  const COLORS = ['#0c66e4', '#1f845a', '#c9372c', '#7c5cd8', '#e2740b', '#00828b', '#a54800', '#ae4787', '#5e6c84', '#4c6b1f'];
  const PRIORITIES = { haute: 'Haute', moyenne: 'Moyenne', basse: 'Basse' };
  const CATEGORIES = { conception: 'Conception', developpement: 'Développement', tests: 'Tests' };
  const STATUSES = { todo: 'À faire', doing: 'En cours', done: 'Fait' };
  const GIF_RE = /^https:\/\/(?:media\d*|i)\.giphy\.com\/[\w\-/.]+$/;

  /* ---------- Utilitaires ---------- */
  const todayStr = () => new Date().toLocaleDateString('sv-SE');
  const fmtDate = (d) => (d ? new Date(d + 'T00:00:00').toLocaleDateString('fr-FR') : '—');
  const dayNum = (s) => Math.round(Date.parse(s + 'T00:00:00Z') / 864e5);
  const dayStr = (n) => new Date(n * 864e5).toISOString().slice(0, 10);
  const colorOf = (id) => {
    let x = 0;
    for (const ch of String(id)) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
    return COLORS[x % COLORS.length];
  };

  // Construction DOM sans innerHTML : le texte utilisateur n'est jamais interprété comme du HTML.
  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (['value', 'checked', 'disabled', 'hidden'].includes(k)) el[k] = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  /* ---------- État ---------- */
  const S = {
    me: null, users: {}, online: [], projects: [], chat: [],
    giphy: false, connected: false,
    view: 'home', projectId: null, tab: 'board', filter: 'all',
  };
  const app = document.getElementById('app');
  const overlay = document.getElementById('overlay');
  const topTitle = document.getElementById('topbar-title');
  const presenceEl = document.getElementById('presence');
  const banner = document.getElementById('conn-banner');
  const toastEl = document.getElementById('toast');
  const logoutBtn = document.getElementById('btn-logout');
  const project = () => S.projects.find((p) => p.id === S.projectId);
  const userOf = (id) => S.users[id] || { id, pseudo: 'Inconnu', icon: '❔' };

  /* ---------- Réseau ---------- */
  let ws = null;
  let retry = 0;

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.addEventListener('open', () => {
      retry = 0;
      let token = null;
      try { token = localStorage.getItem(TOKEN_KEY); } catch (e) { token = null; }
      send({ type: 'hello', token, page: currentPage() });
    });
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m && typeof m.type === 'string') onServer(m);
    });
    ws.addEventListener('close', (ev) => {
      S.connected = false;
      if (ev.code === 4001) { window.location.assign('/login'); return; } // session absente ou expirée
      banner.hidden = false;
      clearCursors();
      retry += 1;
      setTimeout(connect, Math.min(10000, 500 * 2 ** retry));
    });
  }

  function onServer(m) {
    switch (m.type) {
      case 'welcome':
        if (m.token) {
          try { localStorage.setItem(TOKEN_KEY, m.token); } catch (e) { /* stockage indisponible */ }
        }
        S.me = m.me;
        S.users = Object.fromEntries(m.users.map((u) => [u.id, u]));
        S.online = m.online;
        S.projects = m.projects;
        S.chat = m.chat;
        S.giphy = m.giphy;
        logoutBtn.hidden = m.auth !== 'saml';
        S.connected = true;
        banner.hidden = true;
        if (m.created) toast(`Bienvenue ! Votre pseudo : ${m.me.icon} ${m.me.pseudo}`);
        renderAll();
        chat.renderMessages();
        break;
      case 'users':
        S.users = Object.fromEntries(m.users.map((u) => [u.id, u]));
        renderPresence();
        chat.renderMessages();
        break;
      case 'presence':
        S.online = m.online;
        renderPresence();
        pruneCursors();
        break;
      case 'projects':
        S.projects = m.projects;
        if (S.view === 'project' && !project()) go('home');
        else if (!(S.view === 'project' && S.tab === 'definition')) render();
        break;
      case 'project_created':
        closeModal();
        go('project', m.id);
        break;
      case 'cursor':
        moveCursor(m);
        break;
      case 'chat':
        S.chat.push(m.msg);
        if (S.chat.length > 200) S.chat.shift();
        chat.onMessage(m.msg);
        break;
      case 'gif_results':
        chat.onGifResults(m);
        break;
      case 'error':
        toast(m.message || 'Erreur');
        break;
      default:
        break;
    }
  }

  let toastTimer = null;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 5000);
  }

  /* ---------- Navigation ---------- */
  function currentPage() {
    return S.view === 'project' && S.projectId ? `p:${S.projectId}:${S.tab}` : 'home';
  }
  let lastPage = null;
  function syncPage() {
    const page = currentPage();
    if (page === lastPage) return;
    lastPage = page;
    clearCursors();
    send({ type: 'page', page });
  }
  function go(view, projectId = null, tab = 'board') {
    Object.assign(S, { view, projectId, tab });
    render();
  }

  /* ---------- Modale ---------- */
  function openModal(content) {
    overlay.replaceChildren(h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' }, content));
    overlay.hidden = false;
    const first = overlay.querySelector('input, textarea, select');
    if (first) first.focus();
  }
  function closeModal() {
    overlay.hidden = true;
    overlay.replaceChildren();
  }
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !overlay.hidden) closeModal(); });

  /* ---------- Composants partagés ---------- */
  function userIcon(u) {
    const el = h('span', { class: 'uicon', title: u.pseudo }, u.icon);
    el.style.background = colorOf(u.id);
    return el;
  }
  function userIcons(ids) {
    return h('span', { class: 'avatars' }, ids.map((id) => userIcon(userOf(id))));
  }
  function field(label, control, hint) {
    return h('div', {}, h('label', {}, label), control, hint ? h('div', { class: 'hint' }, hint) : null);
  }
  function stats(p) {
    const count = (list) => {
      const done = list.filter((t) => t.status === 'done').length;
      const doing = list.filter((t) => t.status === 'doing').length;
      return { total: list.length, done, doing, todo: list.length - done - doing, pct: list.length ? Math.round((done / list.length) * 100) : 0 };
    };
    const byCat = {};
    for (const c of Object.keys(CATEGORIES)) byCat[c] = count(p.tasks.filter((t) => t.category === c));
    return { all: count(p.tasks), byCat };
  }
  function bar(pct, cls = '') {
    const inner = h('span');
    inner.style.width = pct + '%';
    return h('div', { class: 'progress ' + cls, role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 }, inner);
  }
  function progressBlock(p) {
    const st = stats(p);
    return h('div', { class: 'prog-block' },
      h('div', { class: 'prog-main' },
        h('div', { class: 'prog-pct' }, `${st.all.pct}%`),
        h('div', { class: 'prog-detail' },
          h('div', {}, h('strong', {}, 'Progression du projet'),
            ` – ${st.all.done}/${st.all.total} tâche(s) faite(s), ${st.all.doing} en cours, ${st.all.todo} à faire`),
          bar(st.all.pct))),
      h('div', { class: 'prog-cats' }, Object.entries(CATEGORIES).map(([k, label]) => h('div', { class: 'prog-cat' },
        h('div', { class: 'meta' }, h('span', {}, h('span', { class: 'dot cat-' + k }), label), h('span', {}, `${st.byCat[k].done}/${st.byCat[k].total} · ${st.byCat[k].pct}%`)),
        bar(st.byCat[k].pct, 'cat-' + k)))));
  }

  /* ---------- Présence ---------- */
  function renderPresence() {
    const ids = [...new Set(S.online.map((o) => o.id))];
    presenceEl.replaceChildren(...ids.map((id) => {
      const u = userOf(id);
      const chip = h('span', { class: 'pchip' + (S.me && id === S.me.id ? ' me' : ''), title: u.pseudo }, userIcon(u), h('span', { class: 'pname' }, u.pseudo));
      return chip;
    }));
  }

  /* ---------- Curseurs partagés ---------- */
  const cursorsRoot = document.getElementById('cursors');
  const cursors = new Map(); // cid -> { el, timer }

  function clearCursors() {
    for (const c of cursors.values()) { clearTimeout(c.timer); c.el.remove(); }
    cursors.clear();
  }
  function pruneCursors() {
    const here = currentPage();
    for (const [cid, c] of cursors) {
      const o = S.online.find((x) => x.cid === cid);
      if (!o || o.page !== here) { clearTimeout(c.timer); c.el.remove(); cursors.delete(cid); }
    }
  }
  function moveCursor(m) {
    const o = S.online.find((x) => x.cid === m.cid);
    if (!o || o.page !== currentPage()) return;
    let c = cursors.get(m.cid);
    if (!c) {
      const u = userOf(m.id);
      const el = h('div', { class: 'rcursor' },
        h('span', { class: 'rc-arrow' }),
        h('span', { class: 'rc-label' }, `${u.icon} ${u.pseudo}`));
      el.style.setProperty('--c', colorOf(m.id));
      cursorsRoot.append(el);
      c = { el, timer: null };
      cursors.set(m.cid, c);
    }
    c.el.style.left = `${m.x * window.innerWidth}px`;
    c.el.style.top = `${m.y * window.innerHeight}px`;
    c.el.hidden = false;
    clearTimeout(c.timer);
    c.timer = setTimeout(() => { c.el.hidden = true; }, 8000);
  }
  let lastMove = 0;
  document.addEventListener('mousemove', (e) => {
    const now = performance.now();
    if (now - lastMove < 60 || !S.me) return;
    const here = currentPage();
    if (!S.online.some((o) => o.cid !== undefined && o.id !== S.me.id && o.page === here)) return;
    lastMove = now;
    send({ type: 'cursor', x: Math.min(1, Math.max(0, e.clientX / window.innerWidth)), y: Math.min(1, Math.max(0, e.clientY / window.innerHeight)) });
  });

  /* ---------- Chat (visible sur tous les écrans) ---------- */
  const chat = (() => {
    const root = document.getElementById('chat');
    let open = false;
    let unread = 0;
    let pickerOpen = false;
    let gifs = [];
    let gifMsg = '';

    const title = h('span', {}, 'Discussion');
    const badge = h('span', { class: 'badge', hidden: true });
    const toggle = h('button', { class: 'chat-head', type: 'button', 'aria-expanded': 'false', onclick: () => setOpen(!open) }, title, badge);
    const list = h('div', { class: 'chat-list', 'aria-live': 'polite' });
    const picker = h('div', { class: 'gif-picker', hidden: true });
    const input = h('input', { type: 'text', maxlength: 500, placeholder: 'Écrire un message…', 'aria-label': 'Message' });
    const gifBtn = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => { pickerOpen = !pickerOpen; drawPicker(); } }, 'GIF');
    const sendBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: submit }, 'Envoyer');
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    const form = h('div', { class: 'chat-form' }, input, gifBtn, sendBtn);
    const body = h('div', { class: 'chat-body', hidden: true }, list, picker, form);
    root.append(toggle, body);

    function setOpen(v) {
      open = v;
      body.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      if (open) { unread = 0; updateBadge(); list.scrollTop = list.scrollHeight; input.focus(); }
    }
    function updateBadge() {
      badge.hidden = unread === 0;
      badge.textContent = String(unread);
    }
    function submit() {
      const text = input.value.trim();
      if (!text) return;
      send({ type: 'chat', text });
      input.value = '';
    }
    function msgEl(m) {
      const u = userOf(m.userId);
      const time = new Date(m.ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      let content;
      if (m.gif && GIF_RE.test(m.gif)) {
        content = h('img', { class: 'chat-gif', src: m.gif, alt: 'GIF', loading: 'lazy', referrerpolicy: 'no-referrer' });
      } else {
        content = h('div', { class: 'chat-text' }, m.text || '');
      }
      return h('div', { class: 'chat-msg' + (S.me && m.userId === S.me.id ? ' mine' : '') },
        h('div', { class: 'chat-meta' }, userIcon(u), h('strong', {}, u.pseudo), h('span', {}, time)),
        content);
    }
    function renderMessages() {
      list.replaceChildren(...S.chat.map(msgEl));
      list.scrollTop = list.scrollHeight;
    }
    function onMessage(m) {
      const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
      list.append(msgEl(m));
      while (list.children.length > 200) list.firstChild.remove();
      if (stick || (S.me && m.userId === S.me.id)) list.scrollTop = list.scrollHeight;
      if (!open && !(S.me && m.userId === S.me.id)) { unread += 1; updateBadge(); }
    }

    /* Sélecteur de GIF : recherche Giphy (via le serveur) ou collage d'un lien Giphy */
    function drawPicker() {
      picker.hidden = !pickerOpen;
      if (!pickerOpen) return;
      const q = h('input', { type: 'text', maxlength: 400, placeholder: 'Rechercher un GIF ou coller un lien Giphy', 'aria-label': 'Recherche de GIF' });
      const go1 = () => {
        const v = q.value.trim();
        if (/^https:\/\//.test(v)) {
          if (!GIF_RE.test(v)) { gifMsg = 'Seuls les liens GIF Giphy (https) sont acceptés.'; return drawPicker(); }
          send({ type: 'chat', gif: v });
          pickerOpen = false;
          return drawPicker();
        }
        gifMsg = 'Recherche…';
        send({ type: 'gif_search', q: v });
        drawPicker();
      };
      q.addEventListener('keydown', (e) => { if (e.key === 'Enter') go1(); });
      const results = h('div', { class: 'gif-grid' }, gifs.filter((g) => GIF_RE.test(g)).map((g) => h('button', {
        class: 'gif-item', type: 'button', 'aria-label': 'Envoyer ce GIF',
        onclick: () => { send({ type: 'chat', gif: g }); pickerOpen = false; drawPicker(); },
      }, h('img', { src: g, alt: 'GIF', loading: 'lazy', referrerpolicy: 'no-referrer' }))));
      picker.replaceChildren(
        h('div', { class: 'gif-bar' }, q, h('button', { class: 'btn btn-sm', type: 'button', onclick: go1 }, 'OK')),
        gifMsg ? h('div', { class: 'hint' }, gifMsg) : null,
        results);
      q.focus();
    }
    function onGifResults(m) {
      gifs = m.gifs || [];
      gifMsg = m.error || (gifs.length ? '' : 'Aucun résultat.');
      if (pickerOpen) drawPicker();
    }
    return { renderMessages, onMessage, onGifResults };
  })();

  /* ---------- Formulaires ---------- */
  function defForm(d, readOnly) {
    const name = h('input', { type: 'text', maxlength: 80, value: d.name || '', placeholder: 'Ex. Refonte du site web', disabled: readOnly });
    const description = h('textarea', { maxlength: 1000, value: d.description || '', placeholder: 'Contexte et raison d’être du projet', disabled: readOnly });
    const objectives = h('textarea', { maxlength: 2000, value: (d.objectives || []).join('\n'), placeholder: 'Un objectif par ligne', disabled: readOnly });
    const scope = h('textarea', { maxlength: 1000, value: d.scope || '', placeholder: 'Ce qui est inclus', disabled: readOnly });
    const outOfScope = h('textarea', { maxlength: 1000, value: d.outOfScope || '', placeholder: 'Ce qui est exclu', disabled: readOnly });
    const criteria = h('textarea', { maxlength: 1000, value: d.criteria || '', placeholder: 'Comment saura-t-on que le projet est réussi ?', disabled: readOnly });
    const priority = h('select', { disabled: readOnly }, Object.entries(PRIORITIES).map(([k, v]) => h('option', { value: k }, v)));
    priority.value = d.priority || 'moyenne';
    const start = h('input', { type: 'date', value: d.start || '', disabled: readOnly });
    const end = h('input', { type: 'date', value: d.end || '', disabled: readOnly });
    const error = h('div', { class: 'error', role: 'alert' });
    const el = h('div', {},
      field('Nom du projet *', name),
      field('Description', description),
      field('Objectifs', objectives, 'Un objectif par ligne (20 maximum).'),
      h('div', { class: 'two' }, field('Périmètre', scope), field('Hors périmètre', outOfScope)),
      field('Critères de réussite', criteria),
      h('div', { class: 'two' }, field('Priorité', priority), h('div')),
      h('div', { class: 'two' }, field('Date de début', start), field('Date de fin prévue', end)),
      error);
    return {
      el,
      read: () => ({
        name: name.value.trim(), description: description.value.trim(),
        objectives: objectives.value.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 20),
        scope: scope.value.trim(), outOfScope: outOfScope.value.trim(), criteria: criteria.value.trim(),
        priority: priority.value, start: start.value, end: end.value,
      }),
      validate() {
        const v = this.read();
        let msg = '';
        if (!v.name) msg = 'Le nom du projet est obligatoire.';
        else if (v.start && v.end && v.end < v.start) msg = 'La date de fin doit être postérieure à la date de début.';
        error.textContent = msg;
        return !msg;
      },
    };
  }

  /* Équipe : on choisit parmi les utilisateurs connus (de 2 à 10, vous inclus) */
  function teamForm(selected, readOnly) {
    const sel = new Map(selected.map((m) => [m.userId, m.role || '']));
    if (!readOnly && S.me && !sel.has(S.me.id)) sel.set(S.me.id, '');
    const error = h('div', { class: 'error', role: 'alert' });
    const counter = h('div', { class: 'hint' });
    const all = Object.values(S.users).sort((a, b) => (a.id === S.me.id ? -1 : b.id === S.me.id ? 1 : a.pseudo.localeCompare(b.pseudo)));
    const isOnline = (id) => S.online.some((o) => o.id === id);
    const rows = all.map((u) => {
      const forced = u.id === S.me.id && !readOnly;
      const cb = h('input', {
        type: 'checkbox', checked: sel.has(u.id), disabled: readOnly || forced, 'aria-label': `Inclure ${u.pseudo}`,
        onchange: (e) => {
          if (e.target.checked) sel.set(u.id, role.value); else sel.delete(u.id);
          role.disabled = readOnly || !e.target.checked;
          update();
        },
      });
      const role = h('input', {
        type: 'text', maxlength: 60, placeholder: 'Rôle (ex. Développeur)', value: sel.get(u.id) || '',
        disabled: readOnly || !sel.has(u.id), 'aria-label': `Rôle de ${u.pseudo}`,
        oninput: () => { if (sel.has(u.id)) sel.set(u.id, role.value); },
      });
      return h('div', { class: 'member-row' }, cb, userIcon(u),
        h('span', { class: 'mname' }, u.pseudo, u.id === S.me.id ? ' (vous)' : '', isOnline(u.id) ? h('span', { class: 'online-dot', title: 'En ligne' }) : null),
        role);
    });
    function update() {
      counter.textContent = `${sel.size} collaborateur(s) sélectionné(s) – entre ${MIN_MEMBERS} et ${MAX_MEMBERS} requis.`;
    }
    update();
    return {
      el: h('div', {}, h('div', { class: 'hint' }, 'Les collaborateurs apparaissent ici après leur première connexion à l’application.'), rows, counter, error),
      read: () => [...sel.entries()].map(([userId, role]) => ({ userId, role: role.trim() })),
      validate() {
        let msg = '';
        if (sel.size < MIN_MEMBERS || sel.size > MAX_MEMBERS) msg = `L’équipe doit compter de ${MIN_MEMBERS} à ${MAX_MEMBERS} collaborateurs.`;
        error.textContent = msg;
        return !msg;
      },
    };
  }

  /* ---------- Assistant de création ---------- */
  function openWizard() {
    const draft = { def: {}, members: [], seed: true };
    let step = 0;
    const titles = ['1. Définition', '2. Équipe', '3. Validation'];

    function summary() {
      const d = draft.def;
      const seedBox = h('input', { type: 'checkbox', checked: draft.seed, onchange: (e) => { draft.seed = e.target.checked; } });
      return h('div', {},
        h('h3', {}, 'Projet'),
        h('div', {}, h('strong', {}, d.name), ' – priorité ', PRIORITIES[d.priority]),
        h('div', { class: 'hint' }, `${fmtDate(d.start)} → ${fmtDate(d.end)}`),
        d.description ? h('p', {}, d.description) : null,
        h('h3', {}, 'Objectifs'),
        d.objectives.length ? h('ul', { class: 'plain' }, d.objectives.map((o) => h('li', {}, o))) : h('div', { class: 'empty' }, 'Aucun objectif défini.'),
        h('h3', {}, `Équipe (${draft.members.length})`),
        h('ul', { class: 'plain' }, draft.members.map((m) => h('li', {}, `${userOf(m.userId).icon} ${userOf(m.userId).pseudo}`, m.role ? ` – ${m.role}` : ''))),
        h('h3', {}, 'Tâches'),
        h('div', { class: 'checks' }, h('label', {}, seedBox, 'Créer une tâche « À faire » (Conception) pour chaque objectif')));
    }

    function show() {
      const stepper = h('div', { class: 'steps' }, titles.map((t, i) => h('div', { class: 'step' + (i === step ? ' active' : '') + (i < step ? ' done' : '') }, t)));
      let form = null;
      let body;
      if (step === 0) { form = defForm(draft.def, false); body = form.el; }
      else if (step === 1) { form = teamForm(draft.members, false); body = form.el; }
      else body = summary();

      openModal([
        h('h2', {}, 'Nouveau projet'),
        stepper, body,
        h('div', { class: 'modal-actions' },
          step > 0 ? h('button', {
            class: 'btn spacer', type: 'button',
            onclick: () => { if (form) draft[step === 0 ? 'def' : 'members'] = form.read(); step -= 1; show(); },
          }, 'Précédent') : null,
          h('button', { class: 'btn btn-ghost', type: 'button', onclick: closeModal }, 'Annuler'),
          h('button', {
            class: 'btn btn-primary', type: 'button',
            onclick: () => {
              if (step === 0) { if (!form.validate()) return; draft.def = form.read(); }
              else if (step === 1) { if (!form.validate()) return; draft.members = form.read(); }
              else { send({ type: 'project_create', def: draft.def, members: draft.members, seed: draft.seed }); return; }
              step += 1; show();
            },
          }, step === 2 ? 'Créer le projet' : 'Suivant')),
      ]);
    }
    show();
  }

  /* ---------- Accueil ---------- */
  function renderHome() {
    topTitle.textContent = '';
    const cards = S.projects.map((p) => {
      const st = stats(p);
      return h('div', {
        class: 'pcard prio-' + p.priority, tabindex: 0, role: 'button',
        onclick: () => go('project', p.id),
        onkeydown: (e) => { if (e.key === 'Enter') go('project', p.id); },
      },
        h('h3', {}, p.name),
        h('p', {}, p.description || 'Aucune description.'),
        bar(st.all.pct),
        h('div', { class: 'meta' }, h('span', {}, `${st.all.pct}% · ${st.all.done}/${st.all.total} tâches · ${fmtDate(p.end)}`), userIcons(p.members.map((m) => m.userId))));
    });
    cards.push(h('div', { class: 'pcard pcard-new', tabindex: 0, role: 'button', onclick: openWizard, onkeydown: (e) => { if (e.key === 'Enter') openWizard(); } }, '+ Créer un projet'));
    app.replaceChildren(h('div', { class: 'home' },
      h('h1', {}, 'Mes projets'),
      h('div', { class: 'sub' }, S.projects.length ? `${S.projects.length} projet(s) – visibles par tous leurs collaborateurs` : 'Aucun projet pour le moment. Créez le premier.'),
      h('div', { class: 'grid' }, cards)));
  }

  /* ---------- Vue projet ---------- */
  function renderProject() {
    const p = project();
    if (!p) return go('home');
    topTitle.textContent = p.name;
    const tab = (id, label) => h('button', {
      class: 'tab' + (S.tab === id ? ' active' : ''), type: 'button',
      onclick: () => { S.tab = id; render(); },
    }, label);
    let content;
    if (S.tab === 'board') content = renderBoard(p);
    else if (S.tab === 'planning') content = renderPlanning(p);
    else content = renderDefinition(p);
    app.replaceChildren(
      h('div', { class: 'pv-head' },
        h('h1', {}, p.name),
        userIcons(p.members.map((m) => m.userId)),
        h('div', { class: 'tabs' }, tab('board', 'Tâches'), tab('planning', 'Planning'), tab('definition', 'Définition & équipe'))),
      content);
  }

  /* Tâches */
  let drag = null;

  function renderBoard(p) {
    const filters = h('div', { class: 'filters' },
      [['all', 'Toutes les catégories'], ...Object.entries(CATEGORIES)].map(([k, label]) => h('button', {
        class: 'fchip' + (S.filter === k ? ' active' : ''), type: 'button',
        onclick: () => { S.filter = k; render(); },
      }, label)),
      h('button', { class: 'btn btn-primary btn-sm fright', type: 'button', onclick: () => openTask(p, null, 'todo') }, '+ Nouvelle tâche'));

    const catOrder = Object.keys(CATEGORIES);
    const columns = Object.entries(STATUSES).map(([status, label]) => {
      const tasks = p.tasks
        .filter((t) => t.status === status && (S.filter === 'all' || t.category === S.filter))
        .sort((a, b) => catOrder.indexOf(a.category) - catOrder.indexOf(b.category) || a.createdAt.localeCompare(b.createdAt));
      const list = h('div', { class: 'cards' }, tasks.map((t) => taskCard(p, t)));
      const column = h('div', { class: 'column st-' + status },
        h('div', { class: 'col-head' }, h('span', {}, label, h('span', { class: 'count' }, tasks.length))),
        list,
        h('button', { class: 'add-card-btn', type: 'button', onclick: () => openTask(p, null, status) }, '+ Ajouter une tâche'));
      column.addEventListener('dragover', (e) => { if (drag) { e.preventDefault(); column.classList.add('drag-over'); } });
      column.addEventListener('dragleave', (e) => { if (!column.contains(e.relatedTarget)) column.classList.remove('drag-over'); });
      column.addEventListener('drop', (e) => {
        e.preventDefault();
        column.classList.remove('drag-over');
        if (!drag) return;
        const t = p.tasks.find((x) => x.id === drag.taskId);
        const taskId = drag.taskId;
        drag = null;
        if (t && t.status !== status) send({ type: 'task_update', projectId: p.id, taskId, patch: { status } });
      });
      return column;
    });
    return h('div', {}, progressBlock(p), filters, h('div', { class: 'board' }, columns));
  }

  function taskCard(p, t) {
    const overdue = t.due && t.due < todayStr() && t.status !== 'done';
    const el = h('div', {
      class: 'kcard cat-bd-' + t.category, draggable: 'true', tabindex: 0,
      onclick: () => openTask(p, t),
      onkeydown: (e) => { if (e.key === 'Enter') openTask(p, t); },
      ondragstart: (e) => {
        drag = { taskId: t.id };
        e.dataTransfer.setData('text/plain', t.id);
        e.dataTransfer.effectAllowed = 'move';
        setTimeout(() => el.classList.add('dragging'), 0);
      },
      ondragend: () => { drag = null; el.classList.remove('dragging'); },
    },
      h('span', { class: 'chip cat-' + t.category }, CATEGORIES[t.category]),
      h('div', { class: 'title' }, t.title),
      h('div', { class: 'foot' },
        t.due ? h('span', { class: overdue ? 'overdue' : '' }, `Échéance ${fmtDate(t.due)}`) : null,
        t.assignees.length ? userIcons(t.assignees) : h('span', { class: 'empty' }, 'Non affectée')));
    return el;
  }

  function openTask(p, t, presetStatus) {
    const isNew = !t;
    const title = h('input', { type: 'text', maxlength: 120, value: t ? t.title : '' });
    const desc = h('textarea', { maxlength: 2000, value: t ? t.desc : '' });
    const category = h('select', {}, Object.entries(CATEGORIES).map(([k, v]) => h('option', { value: k }, v)));
    category.value = t ? t.category : (S.filter !== 'all' ? S.filter : 'conception');
    const status = h('select', {}, Object.entries(STATUSES).map(([k, v]) => h('option', { value: k }, v)));
    status.value = t ? t.status : (presetStatus || 'todo');
    const start = h('input', { type: 'date', value: t ? t.start : '' });
    const due = h('input', { type: 'date', value: t ? t.due : '' });
    const picked = new Set(t ? t.assignees : []);
    const people = h('div', { class: 'checks' }, p.members.map((m) => {
      const u = userOf(m.userId);
      return h('label', {},
        h('input', { type: 'checkbox', checked: picked.has(m.userId), onchange: (e) => (e.target.checked ? picked.add(m.userId) : picked.delete(m.userId)) }),
        userIcon(u), u.pseudo, m.role ? ` (${m.role})` : '');
    }));
    const error = h('div', { class: 'error', role: 'alert' });

    openModal([
      h('h2', {}, isNew ? 'Nouvelle tâche' : 'Tâche'),
      field('Titre *', title),
      field('Description', desc),
      h('div', { class: 'two' }, field('Catégorie', category), field('Statut', status)),
      h('div', { class: 'two' }, field('Début', start), field('Échéance', due)),
      h('label', {}, 'Affectée à'),
      people,
      error,
      h('div', { class: 'modal-actions' },
        !isNew ? h('button', {
          class: 'btn btn-danger spacer', type: 'button',
          onclick: () => {
            if (window.confirm('Supprimer cette tâche ?')) { send({ type: 'task_delete', projectId: p.id, taskId: t.id }); closeModal(); }
          },
        }, 'Supprimer') : null,
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: closeModal }, 'Annuler'),
        h('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: () => {
            if (!title.value.trim()) { error.textContent = 'Le titre est obligatoire.'; return; }
            if (start.value && due.value && due.value < start.value) { error.textContent = 'L’échéance doit suivre la date de début.'; return; }
            const data = {
              title: title.value.trim(), desc: desc.value.trim(), category: category.value, status: status.value,
              start: start.value, due: due.value, assignees: [...picked],
            };
            send(isNew ? { type: 'task_create', projectId: p.id, task: data } : { type: 'task_update', projectId: p.id, taskId: t.id, patch: data });
            closeModal();
          },
        }, 'Enregistrer')),
    ]);
  }

  /* Planning (diagramme de Gantt) */
  function renderPlanning(p) {
    const DW = 30;
    const MAX_DAYS = 180;
    const dated = p.tasks.filter((t) => t.start || t.due);
    const undated = p.tasks.filter((t) => !t.start && !t.due);
    const today = todayStr();

    const points = [today];
    if (p.start) points.push(p.start);
    if (p.end) points.push(p.end);
    for (const t of dated) { if (t.start) points.push(t.start); if (t.due) points.push(t.due); }
    const nums = points.map(dayNum);
    const first = Math.min(...nums) - 1;
    const last = Math.min(Math.max(...nums) + 1, first + MAX_DAYS - 1);
    const span = last - first + 1;

    const header = h('div', { class: 'g-row g-head' }, h('div', { class: 'g-label' }, 'Tâche'));
    const headTrack = h('div', { class: 'g-track' });
    headTrack.style.width = `${span * DW}px`;
    for (let n = first; n <= last; n++) {
      const d = new Date(n * 864e5);
      const day = d.getUTCDate();
      const cell = h('div', { class: 'g-day' + (dayStr(n) === today ? ' today' : '') + ([0, 6].includes(d.getUTCDay()) ? ' we' : '') },
        day === 1 || n === first ? h('span', { class: 'g-month' }, d.toLocaleDateString('fr-FR', { month: 'short', timeZone: 'UTC' })) : null,
        String(day));
      cell.style.left = `${(n - first) * DW}px`;
      headTrack.append(cell);
    }
    header.append(headTrack);

    const rows = [];
    for (const cat of Object.keys(CATEGORIES)) {
      const items = dated.filter((t) => t.category === cat).sort((a, b) => (a.start || a.due).localeCompare(b.start || b.due));
      if (!items.length) continue;
      rows.push(h('div', { class: 'g-cat cat-' + cat }, CATEGORIES[cat]));
      for (const t of items) {
        const s = dayNum(t.start || t.due);
        const e = dayNum(t.due || t.start);
        const left = Math.max(0, s - first);
        const right = Math.min(span - 1, e - first);
        const track = h('div', { class: 'g-track' });
        track.style.width = `${span * DW}px`;
        track.style.backgroundSize = `${DW}px 100%`;
        if (right >= left) {
          const barEl = h('button', {
            class: 'g-bar cat-' + t.category + ' st-' + t.status, type: 'button',
            title: `${t.title} (${STATUSES[t.status]}) ${fmtDate(t.start)} → ${fmtDate(t.due)}`,
            onclick: () => openTask(p, t),
          }, STATUSES[t.status]);
          barEl.style.left = `${left * DW + 1}px`;
          barEl.style.width = `${(right - left + 1) * DW - 2}px`;
          track.append(barEl);
        }
        const tn = dayNum(today) - first;
        if (tn >= 0 && tn < span) {
          const line = h('div', { class: 'g-today' });
          line.style.left = `${tn * DW + DW / 2}px`;
          track.append(line);
        }
        rows.push(h('div', { class: 'g-row' }, h('div', { class: 'g-label', title: t.title }, t.title), track));
      }
    }

    const gantt = h('div', { class: 'gantt' }, header, rows.length ? rows : h('div', { class: 'empty pad' }, 'Aucune tâche planifiée. Renseignez un début et/ou une échéance dans une tâche.'));
    const minW = 220 + span * DW;
    gantt.style.minWidth = `${minW}px`;

    return h('div', {},
      progressBlock(p),
      h('div', { class: 'panel wide' },
        h('div', { class: 'meta' }, h('h2', {}, 'Planning'),
          h('span', {}, p.start || p.end ? `Projet : ${fmtDate(p.start)} → ${fmtDate(p.end)}` : '')),
        h('div', { class: 'gantt-wrap' }, gantt),
        undated.length ? h('div', {},
          h('h3', {}, `Non planifiées (${undated.length})`),
          h('div', { class: 'undated' }, undated.map((t) => h('button', { class: 'chip cat-' + t.category + ' linkchip', type: 'button', onclick: () => openTask(p, t) }, t.title)))) : null));
  }

  /* Définition & équipe */
  function renderDefinition(p) {
    const isOwner = S.me && p.ownerId === S.me.id;
    const def = defForm(p, !isOwner);
    const team = teamForm(p.members, !isOwner);
    const children = [
      h('h2', {}, 'Définition du projet'),
      isOwner ? null : h('div', { class: 'hint' }, `Lecture seule – seul le propriétaire (${userOf(p.ownerId).icon} ${userOf(p.ownerId).pseudo}) peut modifier la définition et l’équipe.`),
      def.el, h('h3', {}, 'Équipe'), team.el,
    ];
    if (isOwner) {
      children.push(h('div', { class: 'modal-actions' },
        h('button', {
          class: 'btn btn-danger spacer', type: 'button',
          onclick: () => { if (window.confirm(`Supprimer définitivement le projet « ${p.name} » ?`)) send({ type: 'project_delete', id: p.id }); },
        }, 'Supprimer le projet'),
        h('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: () => {
            if (!def.validate() || !team.validate()) return;
            send({ type: 'project_update', id: p.id, def: def.read(), members: team.read() });
            toast('Modifications envoyées.');
          },
        }, 'Enregistrer')));
    }
    return h('div', { class: 'panel' }, children);
  }

  /* ---------- Rendu principal ---------- */
  function render() {
    if (!S.me) return;
    if (S.view === 'project') renderProject(); else renderHome();
    syncPage();
  }
  function renderAll() {
    renderPresence();
    render();
  }

  logoutBtn.addEventListener('click', () => {
    fetch('/logout', { method: 'POST', credentials: 'same-origin' })
      .finally(() => { window.location.assign('/logged-out'); });
  });
  document.getElementById('btn-home').addEventListener('click', () => go('home'));
  document.getElementById('btn-new').addEventListener('click', () => { if (S.me) openWizard(); });
  connect();
})();
