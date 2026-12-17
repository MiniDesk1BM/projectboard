// Interface de ProjectBoard. Toutes les données passent par le magasin (store.js) : l'interface affiche, le magasin sauvegarde.
import { CONFIG } from './config.js';
import { createApi } from './api.js';
import { createStore } from './store.js';
import { analyze } from './assistant.js';

const MAX_MEMBERS = 10;
const COLORS = ['#0c66e4', '#1f845a', '#c9372c', '#7c5cd8', '#e2740b', '#00828b', '#a54800', '#ae4787', '#5e6c84', '#4c6b1f'];
const PRIORITIES = { haute: 'Haute', moyenne: 'Moyenne', basse: 'Basse' };
const CATEGORIES = { conception: 'Conception', developpement: 'Développement', tests: 'Tests' };
const STATUSES = { todo: 'À faire', doing: 'En cours', done: 'Fait' };
const FIELD_LABELS = {
  title: 'Titre', desc: 'Description', category: 'Catégorie', status: 'Statut', assignees: 'Affectation', start: 'Début', due: 'Échéance',
  name: 'Nom', description: 'Description', objectives: 'Objectifs', scope: 'Périmètre', outOfScope: 'Hors périmètre',
  criteria: 'Critères de réussite', priority: 'Priorité', end: 'Fin prévue',
};
const GIF_RE = /^https:\/\/(?:media\d*|i)\.giphy\.com\/[\w\-/.]+$/;
const URL_RE = /^(https:\/\/[a-z0-9-]+\.supabase\.co|http:\/\/(127\.0\.0\.1|localhost):\d+)\/?$/i;
const JOIN_RE = /^#\/join\/([0-9a-f]{64})$/i;
const SOUND_KEY = 'pb.chatSound';   // '0' = son des notifications coupé
const DURATIONS = [[1, '1 jour'], [3, '3 jours'], [7, '7 jours'], [14, '14 jours'], [30, '30 jours']];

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
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Construction DOM sans innerHTML : le texte utilisateur n'est jamais interprété comme du HTML.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (['value', 'checked', 'disabled', 'hidden', 'readOnly'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

/* ---------- Démarrage : configuration ---------- */
const $ = (id) => document.getElementById(id);
const app = $('app');
const overlay = $('overlay');
const topTitle = $('topbar-title');
const presenceEl = $('presence');
const saveEl = $('save-status');
const conflictBanner = $('conflict-banner');
const errorBanner = $('error-banner');
const toastEl = $('toast');
const chatRoot = $('chat');

function configProblem() {
  const url = String(CONFIG.supabaseUrl || '').trim();
  const key = String(CONFIG.supabaseKey || '').trim();
  if (!url || !key) return 'Le site n’est pas encore configuré : renseignez supabaseUrl et supabaseKey dans web/config.js (voir le README).';
  if (!URL_RE.test(url)) return 'supabaseUrl invalide : attendu « https://<projet>.supabase.co ».';
  if (key.startsWith('sb_secret_')) return 'Clé refusée : une clé « secret » ne doit jamais être publiée. Utilisez la clé « publishable ».';
  try {
    const part = key.split('.')[1];
    if (part && JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))).role === 'service_role') {
      return 'Clé refusée : la clé « service_role » ne doit jamais être publiée. Utilisez la clé « anon » / « publishable ».';
    }
  } catch (e) { /* clé opaque (format publishable) : rien à contrôler */ }
  return '';
}

const problem = configProblem();
if (problem) {
  app.replaceChildren(h('div', { class: 'panel' }, h('h2', {}, 'Configuration requise'), h('p', {}, problem)));
  $('btn-new').hidden = true;
  throw new Error('configuration');
}

const storage = (() => {
  try { const s = window.localStorage; s.setItem('pb.t', '1'); s.removeItem('pb.t'); return s; } catch (e) { return null; }
})();
const api = createApi({ url: CONFIG.supabaseUrl.trim(), key: CONFIG.supabaseKey.trim(), storage });
const store = createStore({ api, storage });

/* ---------- État de l'interface ---------- */
const S = {
  v: store.view(), view: 'home', projectId: null, tab: 'board', filter: 'all', mine: false, query: '',
  joinToken: null, joinError: '', joining: false, welcomed: false,
};
const project = () => S.v.projects.find((p) => p.id === S.projectId);
const userOf = (id) => S.v.users[id] || { id, pseudo: 'Inconnu', icon: '❔' };
const isOwner = (p) => Boolean(S.v.me && p.ownerId === S.v.me.id);

let toastTimer = null;
function toast(text) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 5000);
}
function fail(e) { toast(e && e.message ? e.message : 'Opération impossible'); }

/* ---------- Modale ---------- */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
let beforeModal = null;   // { el, key } : l'élément qui avait le focus à l'ouverture. Le tableau est reconstruit à chaque synchronisation : on le retrouve par sélecteur.
const focusKey = (el) => (el && el.dataset && el.dataset.task ? `[data-task="${el.dataset.task}"]` : el && el.id ? `#${el.id}` : null);
function openModal(content) {
  if (overlay.hidden) beforeModal = { el: document.activeElement, key: focusKey(document.activeElement) };
  const dialog = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', tabindex: -1 }, content);
  const heading = dialog.querySelector('h2');
  if (heading) { heading.id = 'modal-title'; dialog.setAttribute('aria-labelledby', 'modal-title'); }
  overlay.replaceChildren(dialog);
  overlay.hidden = false;
  // Écran tactile : ne pas faire surgir le clavier à l'ouverture, le focus va à la fenêtre elle-même.
  const first = window.matchMedia('(pointer: coarse)').matches ? null : overlay.querySelector('input, textarea, select');
  (first || dialog).focus({ preventScroll: true });
}
function closeModal() {
  overlay.hidden = true;
  overlay.replaceChildren();
  if (beforeModal) {
    const back = beforeModal.el && beforeModal.el.isConnected ? beforeModal.el : (beforeModal.key && document.querySelector(beforeModal.key));
    if (back) back.focus({ preventScroll: true });
  }
  beforeModal = null;
}
overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeModal(); });
document.addEventListener('keydown', (e) => {
  if (overlay.hidden) return;
  if (e.key === 'Escape') { closeModal(); return; }
  if (e.key !== 'Tab') return;
  // Le focus reste dans la fenêtre ouverte (Tab et Maj+Tab bouclent).
  const items = [...overlay.querySelectorAll(FOCUSABLE)].filter((x) => !x.hidden && x.offsetParent !== null);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0];
  const last = items[items.length - 1];
  const a = document.activeElement;
  if (e.shiftKey && (a === first || !overlay.contains(a) || a.classList.contains('modal'))) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (a === last || !overlay.contains(a))) { e.preventDefault(); first.focus(); }
});

/* ---------- Composants partagés ---------- */
/* Icône d'utilisateur. « labelled » = false quand le pseudo est écrit juste à côté (sinon il serait lu deux fois). */
function userIcon(u, labelled = true) {
  const el = h('span', labelled ? { class: 'uicon', title: u.pseudo, role: 'img', 'aria-label': u.pseudo } : { class: 'uicon', title: u.pseudo, 'aria-hidden': 'true' }, u.icon);
  el.style.background = colorOf(u.id);
  return el;
}
const userIcons = (ids) => h('span', { class: 'avatars' }, ids.map((id) => userIcon(userOf(id))));
let fieldSeq = 0;
/* Champ de formulaire : l'étiquette est reliée au contrôle (for/id) et l'aide lui est associée (aria-describedby). */
function field(label, control, hint) {
  if (!control.id) control.id = 'f' + (++fieldSeq);
  const help = hint ? h('div', { class: 'hint', id: control.id + '-help' }, hint) : null;
  if (help) control.setAttribute('aria-describedby', help.id);
  return h('div', {}, h('label', { for: control.id }, label), control, help);
}
const onActivate = (fn) => (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } };
const refocus = (sel) => { const el = app.querySelector(sel); if (el) el.focus({ preventScroll: true }); };

const isOverdue = (t) => Boolean(t.due && t.due < todayStr() && t.status !== 'done');
function stats(p) {
  const count = (list) => {
    const done = list.filter((t) => t.status === 'done').length;
    const doing = list.filter((t) => t.status === 'doing').length;
    return { total: list.length, done, doing, todo: list.length - done - doing, late: list.filter(isOverdue).length, pct: list.length ? Math.round((done / list.length) * 100) : 0 };
  };
  const byCat = {};
  for (const c of Object.keys(CATEGORIES)) byCat[c] = count(p.tasks.filter((t) => t.category === c));
  return { all: count(p.tasks), byCat };
}
function bar(pct, cls = '', label = 'Progression') {
  const inner = h('span');
  inner.style.width = pct + '%';
  return h('div', { class: 'progress ' + cls, role: 'progressbar', 'aria-label': label, 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuetext': pct + ' %' }, inner);
}
function progressBlock(p) {
  const st = stats(p);
  return h('div', { class: 'prog-block' },
    h('div', { class: 'prog-main' },
      h('div', { class: 'prog-pct' }, `${st.all.pct}%`),
      h('div', { class: 'prog-detail' },
        h('div', {}, h('strong', {}, 'Progression du projet'),
          ` – ${st.all.done}/${st.all.total} tâche(s) faite(s), ${st.all.doing} en cours, ${st.all.todo} à faire`,
          st.all.late ? h('span', { class: 'overdue' }, `, ${st.all.late} en retard`) : null),
        bar(st.all.pct, '', 'Progression du projet'))),
    h('div', { class: 'prog-cats' }, Object.entries(CATEGORIES).map(([k, label]) => h('div', { class: 'prog-cat' },
      h('div', { class: 'meta' }, h('span', {}, h('span', { class: 'dot cat-' + k }), label), h('span', {}, `${st.byCat[k].done}/${st.byCat[k].total} · ${st.byCat[k].pct}%`)),
      bar(st.byCat[k].pct, 'cat-' + k, `Progression ${label}`)))));
}

/* ---------- Barre du haut : présence, état d'enregistrement, bandeaux ---------- */
function renderPresence() {
  const p = S.view === 'project' ? project() : null;
  let ids = [...new Set(S.v.online)];
  if (p) ids = ids.filter((id) => p.members.some((m) => m.userId === id));
  else if (S.v.me && !ids.includes(S.v.me.id)) ids.unshift(S.v.me.id);
  presenceEl.replaceChildren(...ids.map((id) => {
    const u = userOf(id);
    return h('span', { class: 'pchip' + (S.v.me && id === S.v.me.id ? ' me' : ''), title: u.pseudo }, userIcon(u, false), h('span', { class: 'pname' }, u.pseudo));
  }));
}
function renderStatus() {
  const v = S.v;
  let text = '✓ Enregistré';
  let cls = 'saved';
  if (!v.ready && v.status !== 'error') { text = 'Connexion…'; cls = 'saving'; }
  else if (v.status === 'error') { text = 'Erreur de configuration'; cls = 'error'; }
  else if (v.status === 'offline') { text = `Hors ligne${v.pending ? ` – ${v.pending} modification(s) en attente` : ''}`; cls = 'offline'; }
  else if (v.status === 'saving') { text = 'Enregistrement…'; cls = 'saving'; }
  saveEl.textContent = text;
  saveEl.className = 'save-status ' + cls;
}
function renderBanners() {
  const v = S.v;
  errorBanner.hidden = !v.error;
  errorBanner.textContent = v.error || '';
  conflictBanner.hidden = v.conflicts.length === 0;
  if (v.conflicts.length) {
    conflictBanner.replaceChildren(
      `${v.conflicts.length} modification(s) en conflit avec celles d’un collaborateur : rien n’a été écrasé, à vous de choisir.`,
      h('button', { class: 'btn btn-sm', type: 'button', onclick: openConflicts }, 'Résoudre'));
  }
}

/* ---------- Conflits ---------- */
function fmtVal(key, val) {
  if (key === 'assignees') return (val || []).map((id) => userOf(id).pseudo).join(', ') || 'Personne';
  if (key === 'status') return STATUSES[val] || String(val);
  if (key === 'category') return CATEGORIES[val] || String(val);
  if (key === 'priority') return PRIORITIES[val] || String(val);
  if (key === 'objectives') return (val || []).join(' ; ') || '—';
  if (['start', 'due', 'end'].includes(key)) return fmtDate(val);
  return val === '' || val === undefined || val === null ? '—' : String(val);
}
function openConflicts() {
  const list = S.v.conflicts;
  if (!list.length) { closeModal(); return; }
  const items = list.map((c) => {
    const done = (choice) => { store.resolveConflict(c.id, choice); openConflicts(); };
    if (c.kind === 'task_delete') {
      return h('div', { class: 'conflict' },
        h('h4', {}, `Tâche « ${c.label} »`),
        h('div', {}, 'Vous l’avez supprimée, mais un collaborateur l’a modifiée entre-temps.'),
        h('div', { class: 'acts' },
          h('button', { class: 'btn btn-sm', type: 'button', onclick: () => done('theirs') }, 'Garder la tâche'),
          h('button', { class: 'btn btn-danger btn-sm', type: 'button', onclick: () => done('mine') }, 'Supprimer quand même')));
    }
    return h('div', { class: 'conflict' },
      h('h4', {}, `${c.kind === 'project' ? 'Projet' : 'Tâche'} « ${c.label} »`),
      c.keys.map((k) => h('div', { class: 'cmp' },
        h('div', {}, h('small', {}, `${FIELD_LABELS[k] || k} – votre valeur`), fmtVal(k, c.mine[k])),
        h('div', {}, h('small', {}, `${FIELD_LABELS[k] || k} – valeur de l’autre personne`), fmtVal(k, c.theirs[k])))),
      h('div', { class: 'acts' },
        h('button', { class: 'btn btn-sm', type: 'button', onclick: () => done('theirs') }, 'Garder celle de l’autre'),
        h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => done('mine') }, 'Garder la mienne')));
  });
  openModal([h('h2', {}, 'Modifications simultanées'),
    h('div', { class: 'hint' }, 'Deux personnes ont modifié le même champ au même moment. Les autres champs ont été fusionnés automatiquement.'),
    items, h('div', { class: 'modal-actions' }, h('button', { class: 'btn', type: 'button', onclick: closeModal }, 'Plus tard'))]);
}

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
  const read = () => ({
    name: name.value.trim(), description: description.value.trim(),
    objectives: objectives.value.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 20),
    scope: scope.value.trim(), outOfScope: outOfScope.value.trim(), criteria: criteria.value.trim(),
    priority: priority.value, start: start.value, end: end.value,
  });
  return {
    el, read,
    validate() {
      const v = read();
      let msg = '';
      if (!v.name) msg = 'Le nom du projet est obligatoire.';
      else if (v.start && v.end && v.end < v.start) msg = 'La date de fin doit être postérieure à la date de début.';
      error.textContent = msg;
      return !msg;
    },
  };
}
const diff = (now, before) => Object.fromEntries(Object.entries(now).filter(([k, v]) => !same(v, before[k])));

/* ---------- Assistant de création ---------- */
function openWizard() {
  const draft = { def: {}, seed: true };
  let step = 0;
  const titles = ['1. Définition', '2. Validation'];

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
      h('h3', {}, 'Équipe'),
      h('div', { class: 'hint' }, `Vous serez le propriétaire. Vous inviterez ensuite de 1 à ${MAX_MEMBERS} collaborateurs (vous compris) avec des liens à usage unique, depuis l’onglet « Équipe ».`),
      h('h3', {}, 'Tâches'),
      h('div', { class: 'checks' }, h('label', {}, seedBox, 'Créer une tâche « À faire » (Conception) pour chaque objectif')));
  }

  function show() {
    const stepper = h('div', { class: 'steps' }, titles.map((t, i) => h('div', { class: 'step' + (i === step ? ' active' : '') + (i < step ? ' done' : '') }, t)));
    const form = step === 0 ? defForm(draft.def, false) : null;
    openModal([
      h('h2', {}, 'Nouveau projet'),
      stepper, form ? form.el : summary(),
      h('div', { class: 'modal-actions' },
        step > 0 ? h('button', { class: 'btn spacer', type: 'button', onclick: () => { step -= 1; show(); } }, 'Précédent') : null,
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: closeModal }, 'Annuler'),
        h('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: () => {
            if (step === 0) { if (!form.validate()) return; draft.def = form.read(); step = 1; show(); return; }
            try {
              const pid = store.createProject(draft.def, draft.seed);
              closeModal();
              go('project', pid, 'team');
              toast('Projet créé. Invitez vos collaborateurs avec un lien à usage unique.');
            } catch (e) { fail(e); }
          },
        }, step === 1 ? 'Créer le projet' : 'Suivant')),
    ]);
  }
  show();
}

/* ---------- Accueil ---------- */
function renderHome() {
  topTitle.textContent = '';
  const projects = S.v.projects;
  const cards = projects.map((p) => {
    const st = stats(p);
    return h('div', {
      class: 'pcard prio-' + p.priority, tabindex: 0, role: 'button', 'aria-label': `Ouvrir le projet ${p.name}`,
      onclick: () => go('project', p.id),
      onkeydown: onActivate(() => go('project', p.id)),
    },
      h('h3', {}, p.name),
      h('p', {}, p.description || 'Aucune description.'),
      bar(st.all.pct),
      h('div', { class: 'meta' },
        h('span', {}, `${st.all.pct}% · ${st.all.done}/${st.all.total} tâches · ${fmtDate(p.end)}`, st.all.late ? h('span', { class: 'overdue' }, ` · ${st.all.late} en retard`) : null),
        userIcons(p.members.map((m) => m.userId))));
  });
  cards.push(h('div', { class: 'pcard pcard-new', tabindex: 0, role: 'button', onclick: openWizard, onkeydown: onActivate(openWizard) }, '+ Créer un projet'));
  app.replaceChildren(h('div', { class: 'home' },
    h('h1', {}, 'Mes projets'),
    h('div', { class: 'sub' }, S.v.me
      ? (projects.length ? `${projects.length} projet(s) – visibles par tous leurs collaborateurs` : 'Aucun projet pour le moment. Créez le premier, ou ouvrez le lien d’invitation reçu.')
      : 'Connexion en cours…'),
    h('div', { class: 'grid' }, cards)));
}

/* ---------- Page « rejoindre un projet » (lien d'invitation) ---------- */
function renderJoin() {
  topTitle.textContent = 'Invitation';
  const leave = () => { history.replaceState(null, '', location.pathname + location.search); S.joinToken = null; S.joinError = ''; go('home'); };
  app.replaceChildren(h('div', { class: 'panel join' },
    h('h2', {}, 'Vous êtes invité à rejoindre un projet'),
    h('p', {}, 'Ce lien est personnel et ne fonctionne qu’une seule fois. En le validant, vous rejoignez l’équipe avec le pseudo ',
      S.v.me ? h('strong', {}, `${S.v.me.icon} ${S.v.me.pseudo}`) : '…', '.'),
    S.joinError ? h('div', { class: 'error', role: 'alert' }, S.joinError) : null,
    h('div', { class: 'modal-actions' },
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: leave }, 'Annuler'),
      h('button', {
        class: 'btn btn-primary', type: 'button', id: 'btn-join', disabled: S.joining || Boolean(S.joinError),
        onclick: async () => {
          S.joining = true; S.joinError = ''; render();
          try {
            const r = await store.redeemInvite(S.joinToken);
            history.replaceState(null, '', location.pathname + location.search);
            S.joinToken = null; S.joining = false;
            go('project', r.project.id);
            toast(r.status === 'already' ? 'Vous faisiez déjà partie de ce projet.' : 'Bienvenue dans l’équipe !');
          } catch (e) {
            S.joining = false; S.joinError = e && e.message ? e.message : 'Invitation impossible';
            render();
          }
        },
      }, S.joining ? 'Connexion…' : 'Rejoindre le projet'))));
}

/* ---------- Vue projet ---------- */
function renderProject() {
  const p = project();
  if (!p) { go('home'); return; }
  topTitle.textContent = p.name;
  const tab = (id, label) => h('button', {
    class: 'tab' + (S.tab === id ? ' active' : ''), type: 'button', 'aria-current': S.tab === id ? 'page' : null,
    onclick: () => { S.tab = id; render(true); refocus(`.tab[data-tab="${id}"]`); }, 'data-tab': id,
  }, label);
  let content;
  if (S.tab === 'board') content = renderBoard(p);
  else if (S.tab === 'planning') content = renderPlanning(p);
  else if (S.tab === 'definition') content = renderDefinition(p);
  else content = renderTeam(p);
  app.replaceChildren(
    h('div', { class: 'pv-head' },
      h('h1', {}, p.name), userIcons(p.members.map((m) => m.userId)),
      h('nav', { class: 'tabs', 'aria-label': 'Sections du projet' }, tab('board', 'Tâches'), tab('planning', 'Planning'), tab('definition', 'Définition'), tab('team', 'Équipe'))),
    content);
}

/* Tâches */
let drag = null;

/* Assistant : conseils sur la progression + tâches proposées (l'utilisateur coche celles qu'il veut créer).
   Calcul 100 % local (assistant.js) : aucune donnée du projet n'est envoyée où que ce soit. */
function openAssistant(p) {
  const r = analyze(p, todayStr());
  const picks = [];
  const kids = [];
  if (r.advice.length) kids.push(h('h3', {}, 'Conseils'), h('ul', { class: 'ai-advice' }, r.advice.map((a) => h('li', {}, a))));
  else kids.push(h('p', { class: 'hint' }, 'Rien à signaler : le projet semble bien suivi.'));
  const actions = h('div', { class: 'modal-actions' }, h('button', { class: 'btn btn-ghost', type: 'button', onclick: closeModal }, 'Fermer'));
  if (r.tasks.length) {
    kids.push(h('h3', {}, 'Tâches proposées'), h('div', { class: 'ai-tasks' }, r.tasks.map((t) => {
      const box = h('input', { type: 'checkbox', checked: true, 'aria-label': t.title });
      picks.push([box, t]);
      return h('label', { class: 'ai-task' }, box,
        h('span', {}, h('span', { class: 'chip cat-' + t.category }, CATEGORIES[t.category]), ' ', h('strong', {}, t.title),
          t.desc ? h('span', { class: 'hint' }, t.desc) : null));
    })));
    actions.append(h('button', {
      class: 'btn btn-primary', type: 'button', id: 'btn-ai-create',
      onclick: () => {
        const chosen = picks.filter(([box]) => box.checked).map(([, t]) => t);
        for (const t of chosen) store.createTask(p.id, { title: t.title, desc: t.desc, category: t.category, status: 'todo', start: '', due: '', assignees: [] });
        closeModal();
        toast(chosen.length ? `${chosen.length} tâche(s) créée(s).` : 'Aucune tâche créée.');
      },
    }, 'Créer les tâches cochées'));
  }
  openModal([
    h('h2', {}, 'Assistant du projet'),
    h('p', { class: 'hint' }, 'Analyse faite dans votre navigateur : aucune donnée du projet n\'est envoyée. Ce sont des règles simples, pas une IA : relisez les suggestions avant de créer des tâches.'),
    h('div', { class: 'ai-body' }, kids), actions,
  ]);
}

/* Export JSON : sauvegarde lisible du projet (définition, équipe, tâches). */
function exportProject(p) {
  const name = (id) => userOf(id).pseudo;
  const data = {
    exportedAt: new Date().toISOString(),
    project: { name: p.name, description: p.description, objectives: p.objectives, scope: p.scope, outOfScope: p.outOfScope, criteria: p.criteria, priority: p.priority, start: p.start, end: p.end },
    members: p.members.map((m) => ({ pseudo: m.pseudo, role: m.userId === p.ownerId ? 'propriétaire' : m.role })),
    tasks: p.tasks.map((t) => ({ title: t.title, desc: t.desc, category: t.category, status: t.status, assignees: t.assignees.map(name), start: t.start, due: t.due })),
  };
  const slug = p.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'projet';
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = h('a', { href: url, download: `${slug}-${todayStr()}.json` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('Projet exporté.');
}

function renderBoard(p) {
  const catOrder = Object.keys(CATEGORIES);
  const board = h('div', { class: 'board' });

  const drawColumns = () => {
    const q = S.query.trim().toLowerCase();
    const me = S.v.me && S.v.me.id;
    const columns = Object.entries(STATUSES).map(([status, label]) => {
      const tasks = p.tasks
        .filter((t) => t.status === status && (S.filter === 'all' || t.category === S.filter)
          && (!S.mine || t.assignees.includes(me))
          && (!q || `${t.title} ${t.desc}`.toLowerCase().includes(q)))
        .sort((a, b) => catOrder.indexOf(a.category) - catOrder.indexOf(b.category) || a.createdAt.localeCompare(b.createdAt));
      const column = h('section', { class: 'column st-' + status, 'aria-label': `${label} : ${tasks.length} tâche(s)` },
        h('h2', { class: 'col-head' }, h('span', {}, label, h('span', { class: 'count' }, tasks.length))),
        h('div', { class: 'cards' }, tasks.map((t) => taskCard(p, t))),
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
        if (t && t.status !== status) store.updateTask(p.id, taskId, { status });
      });
      return column;
    });
    board.replaceChildren(...columns);
  };

  const search = h('input', {
    type: 'search', class: 'fsearch', maxlength: 60, placeholder: 'Rechercher une tâche', 'aria-label': 'Rechercher une tâche', value: S.query,
    oninput: () => { S.query = search.value; drawColumns(); },
  });
  const filters = h('div', { class: 'filters', role: 'group', 'aria-label': 'Filtres des tâches' },
    [['all', 'Toutes les catégories'], ...Object.entries(CATEGORIES)].map(([k, label]) => h('button', {
      class: 'fchip' + (S.filter === k ? ' active' : ''), type: 'button', 'aria-pressed': String(S.filter === k), 'data-filter': k,
      onclick: () => { S.filter = k; render(true); refocus(`.fchip[data-filter="${k}"]`); },
    }, label)),
    h('button', {
      class: 'fchip' + (S.mine ? ' active' : ''), type: 'button', 'aria-pressed': String(S.mine), id: 'f-mine',
      onclick: () => { S.mine = !S.mine; render(true); refocus('#f-mine'); },
    }, 'Mes tâches'),
    search,
    h('button', { class: 'btn btn-ghost btn-sm fright', type: 'button', id: 'btn-ai', onclick: () => openAssistant(p) }, 'Assistant'),
    h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => exportProject(p) }, 'Exporter'),
    h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => openTask(p, null, 'todo') }, '+ Nouvelle tâche'));
  drawColumns();
  return h('div', {}, progressBlock(p), filters, board);
}

function taskCard(p, t) {
  const overdue = isOverdue(t);
  const names = t.assignees.map((id) => userOf(id).pseudo);
  const el = h('div', {
    class: 'kcard cat-bd-' + t.category + (t.pending ? ' pending' : '') + (t.blocked ? ' is-blocked' : ''), draggable: 'true', tabindex: 0, 'data-task': t.id,
    role: 'button',
    'aria-label': [t.title, CATEGORIES[t.category], t.blocked ? 'bloquée' : null, overdue ? 'en retard' : null,
      t.due ? `échéance ${fmtDate(t.due)}` : null, names.length ? `affectée à ${names.join(', ')}` : 'non affectée'].filter(Boolean).join(', '),
    onclick: () => openTask(p, t),
    onkeydown: onActivate(() => openTask(p, t)),
    ondragstart: (e) => {
      drag = { taskId: t.id };
      e.dataTransfer.setData('text/plain', t.id);
      e.dataTransfer.effectAllowed = 'move';
      setTimeout(() => el.classList.add('dragging'), 0);
    },
    ondragend: () => { drag = null; el.classList.remove('dragging'); render(true); },
  },
    h('span', { class: 'chip cat-' + t.category }, CATEGORIES[t.category]),
    t.blocked ? h('span', { class: 'chip chip-blocked', title: t.blocked.body }, 'Bloquée') : null,
    h('div', { class: 'title' }, t.title),
    h('div', { class: 'foot' },
      t.due ? h('span', { class: overdue ? 'overdue' : '' }, `Échéance ${fmtDate(t.due)}`) : null,
      t.assignees.length ? userIcons(t.assignees) : h('span', { class: 'empty' }, 'Non affectée')));
  return el;
}

/* Commentaires d'une tâche : liste + saisie. Appels directs (réseau requis) ; tout est affiché comme du texte.
   Un commentaire peut signaler un blocage (visible sur la tâche jusqu'au déblocage). Modifier / supprimer : auteur seulement. */
function commentsSection(t) {
  const list = h('div', { class: 'comments' });
  const banner = h('div', { class: 'block-banner', hidden: true, role: 'status' });
  const box = h('textarea', { maxlength: 1000, rows: 2, placeholder: 'Écrire un commentaire…', 'aria-label': 'Nouveau commentaire' });
  const blockBox = h('input', { type: 'checkbox', id: 'comment-block' });
  const send = h('button', { class: 'btn btn-primary btn-sm', type: 'button', id: 'btn-comment' }, 'Commenter');
  const act = async (fn) => { try { await fn(); await load(); } catch (e) { fail(e); } };
  const unblock = () => act(() => store.unblockTask(t.id));
  const whenOf = (iso) => new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

  const row = (c) => {
    const u = { id: c.user_id, pseudo: c.pseudo || 'Inconnu', icon: c.icon || '❔' };
    const mine = Boolean(S.v.me && c.user_id === S.v.me.id);
    const text = h('div', { class: 'chat-text' }, c.body);
    const tools = h('div', { class: 'comment-tools' });
    const edit = () => {
      const ta = h('textarea', { maxlength: 1000, rows: 2, value: c.body, class: 'c-input', 'aria-label': 'Modifier le commentaire' });
      const ok = h('button', { class: 'btn btn-primary btn-sm c-save', type: 'button' }, 'Enregistrer');
      ok.addEventListener('click', () => {
        const body = ta.value.trim();
        if (body) act(() => store.editComment(c.id, body));
      });
      text.replaceChildren(ta, h('div', { class: 'comment-tools' }, ok,
        h('button', { class: 'btn btn-ghost btn-sm c-cancel', type: 'button', onclick: () => text.replaceChildren(c.body) }, 'Annuler')));
    };
    if (mine) {
      tools.append(
        h('button', { class: 'btn btn-ghost btn-sm c-edit', type: 'button', onclick: edit }, 'Modifier'),
        h('button', {
          class: 'btn btn-ghost btn-sm c-del', type: 'button',
          onclick: () => { if (window.confirm(c.active_block ? 'Supprimer ce commentaire ? La tâche sera débloquée.' : 'Supprimer ce commentaire ?')) act(() => store.deleteComment(c.id)); },
        }, 'Supprimer'));
    }
    return h('div', { class: 'comment' + (c.active_block ? ' is-block' : '') },
      h('div', { class: 'chat-meta' }, userIcon(u), h('strong', {}, u.pseudo), h('span', {}, whenOf(c.created_at) + (c.edited_at ? ' · modifié' : '')),
        c.is_block ? h('span', { class: 'chip chip-blocked' }, c.active_block ? 'Blocage en cours' : 'Blocage levé') : null),
      text, tools.childNodes.length ? tools : null);
  };

  const draw = (rows) => {
    const active = rows.find((c) => c.active_block);
    banner.hidden = !active;
    banner.replaceChildren(...(active ? [
      h('strong', {}, 'Tâche bloquée'), h('div', { class: 'block-why' }, active.body),
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', id: 'btn-unblock', onclick: unblock }, 'Débloquer'),
    ] : []));
    list.replaceChildren(...(rows.length ? rows.map(row) : [h('div', { class: 'hint' }, 'Aucun commentaire.')]));
    list.scrollTop = list.scrollHeight;
  };
  const load = () => store.listComments(t.id).then(draw, (e) => {
    list.replaceChildren(h('div', { class: 'hint' }, e && e.kind === 'rejected' ? e.message : 'Commentaires indisponibles (réseau).'));
  });
  send.addEventListener('click', async () => {
    const body = box.value.trim();
    if (!body) return;
    send.disabled = true;
    try { await store.addComment(t.id, body, blockBox.checked); box.value = ''; blockBox.checked = false; await load(); } catch (e) { fail(e); }
    send.disabled = false;
  });
  if (t.pending) list.append(h('div', { class: 'hint' }, 'Tâche en cours d’enregistrement : les commentaires seront disponibles dans un instant.'));
  else { list.append(h('div', { class: 'hint' }, 'Chargement…')); load(); }
  return h('div', { class: 'comments-box' }, h('label', {}, 'Commentaires'), banner, list, box,
    h('div', { class: 'modal-actions comment-actions' },
      h('label', { class: 'block-check spacer' }, blockBox, 'Signaler un blocage (ce commentaire en donne la raison)'), send));
}

function openTask(p, t, presetStatus) {
  const isNew = !t;
  const title = h('input', { type: 'text', maxlength: 120, value: t ? t.title : '', 'aria-label': 'Titre' });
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
  const read = () => ({
    title: title.value.trim(), desc: desc.value.trim(), category: category.value, status: status.value,
    start: start.value, due: due.value, assignees: p.members.map((m) => m.userId).filter((id) => picked.has(id)),
  });
  const initial = read();   // ce que l'utilisateur avait sous les yeux : seules ses vraies modifications seront envoyées
  const baseVersion = t ? t.version : 1;

  openModal([
    h('h2', {}, isNew ? 'Nouvelle tâche' : 'Tâche'),
    field('Titre *', title),
    field('Description', desc),
    h('div', { class: 'two' }, field('Catégorie', category), field('Statut', status)),
    h('div', { class: 'two' }, field('Début', start), field('Échéance', due)),
    h('label', { id: 'assign-label' }, 'Affectée à'),
    h('div', { role: 'group', 'aria-labelledby': 'assign-label' }, people),
    t ? commentsSection(t) : null,
    error,
    h('div', { class: 'modal-actions' },
      !isNew ? h('button', {
        class: 'btn btn-danger spacer', type: 'button',
        onclick: () => { if (window.confirm('Supprimer cette tâche ?')) { store.deleteTask(p.id, t.id); closeModal(); } },
      }, 'Supprimer') : null,
      h('button', { class: 'btn btn-ghost', type: 'button', onclick: closeModal }, 'Annuler'),
      h('button', {
        class: 'btn btn-primary', type: 'button',
        onclick: () => {
          const data = read();
          if (!data.title) { error.textContent = 'Le titre est obligatoire.'; return; }
          if (data.start && data.due && data.due < data.start) { error.textContent = 'L’échéance doit suivre la date de début.'; return; }
          if (isNew) store.createTask(p.id, data);
          else store.updateTask(p.id, t.id, diff(data, initial), baseVersion);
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
          'aria-label': `${t.title}, ${CATEGORIES[t.category]}, ${STATUSES[t.status]}, du ${fmtDate(t.start || t.due)} au ${fmtDate(t.due || t.start)}`,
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
  gantt.style.setProperty('--gspan', `${span * DW}px`);   // largeur des jours ; celle des libellés dépend de l'écran (CSS)

  return h('div', {},
    progressBlock(p),
    h('div', { class: 'panel wide' },
      h('div', { class: 'meta' }, h('h2', {}, 'Planning'), h('span', {}, p.start || p.end ? `Projet : ${fmtDate(p.start)} → ${fmtDate(p.end)}` : '')),
      h('div', { class: 'gantt-wrap', tabindex: 0, role: 'region', 'aria-label': 'Planning : faire défiler horizontalement pour voir toutes les dates' }, gantt),
      undated.length ? h('div', {},
        h('h3', {}, `Non planifiées (${undated.length})`),
        h('div', { class: 'undated' }, undated.map((t) => h('button', { class: 'chip cat-' + t.category + ' linkchip', type: 'button', onclick: () => openTask(p, t) }, t.title)))) : null));
}

/* Définition du projet */
let defCtx = null;   // { pid, base, hint } : version affichée par le formulaire en cours de saisie

function renderDefinition(p) {
  const owner = isOwner(p);
  const form = defForm(p, !owner);
  const initial = form.read();
  const hint = h('div', { class: 'hint', hidden: true, role: 'status' }, 'Un collaborateur a modifié la définition pendant votre saisie. Si vous modifiez le même champ, vous devrez choisir quelle valeur garder.');
  defCtx = { pid: p.id, base: p.version, hint };
  const children = [
    h('h2', {}, 'Définition du projet'),
    owner ? null : h('div', { class: 'hint' }, `Lecture seule – seul le propriétaire (${userOf(p.ownerId).icon} ${userOf(p.ownerId).pseudo}) peut modifier la définition.`),
    hint, form.el,
  ];
  if (owner) {
    children.push(h('div', { class: 'modal-actions' },
      h('button', {
        class: 'btn btn-danger spacer', type: 'button',
        onclick: () => {
          if (window.confirm(`Supprimer définitivement le projet « ${p.name} » ?`)) { store.deleteProject(p.id); go('home'); }
        },
      }, 'Supprimer le projet'),
      h('button', {
        class: 'btn btn-primary', type: 'button',
        onclick: () => {
          if (!form.validate()) return;
          const patch = diff(form.read(), initial);
          if (!Object.keys(patch).length) { toast('Aucune modification.'); return; }
          store.updateProject(p.id, patch, defCtx.base);
          toast('Modifications enregistrées.');
          render(true);
        },
      }, 'Enregistrer')));
  }
  return h('div', { class: 'panel' }, children);
}

/* Équipe et liens d'invitation */
const invitesState = new Map();   // pid -> { list, loading, error }
const inviteForm = { role: '', days: 7 };
let lastInvite = null;            // { pid, url, role, expires } : le lien n'est affiché qu'une fois (le serveur ne garde que son empreinte)

function loadInvites(pid) {
  const st = { list: null, loading: true, error: '' };
  invitesState.set(pid, st);
  store.listInvites(pid).then((l) => { st.list = l; }, (e) => { st.error = e.message || 'Chargement impossible'; })
    .finally(() => { st.loading = false; if (S.view === 'project' && S.projectId === pid && S.tab === 'team') render(true); });
}
const joinUrl = (token) => `${location.origin}${location.pathname}#/join/${token}`;

async function copyText(text, input) {
  try { await navigator.clipboard.writeText(text); toast('Lien copié.'); return; } catch (e) { /* presse-papiers refusé : repli ci-dessous */ }
  input.focus(); input.select();
  toast('Sélectionné : copiez-le avec Ctrl+C.');
}

function renderTeam(p) {
  const owner = isOwner(p);
  let st = invitesState.get(p.id);
  if (owner && !p.pending && !st) { loadInvites(p.id); st = invitesState.get(p.id); }
  const pendingCount = st && st.list ? st.list.length : 0;
  const full = p.members.length + pendingCount >= MAX_MEMBERS;

  const rows = p.members.map((m) => {
    const u = userOf(m.userId);
    const online = S.v.online.includes(m.userId);
    const me = S.v.me && m.userId === S.v.me.id;
    const role = h('input', {
      type: 'text', maxlength: 60, value: m.role || '', placeholder: 'Rôle (ex. Développeur)', disabled: !owner, 'aria-label': `Rôle de ${u.pseudo}`,
      onchange: () => store.setMemberRole(p.id, m.userId, role.value.trim()).catch(fail),
    });
    return h('div', { class: 'member-row' }, userIcon(u, false),
      h('span', { class: 'mname' }, u.pseudo, me ? ' (vous)' : '', m.userId === p.ownerId ? ' – propriétaire' : '', online ? h('span', { class: 'online-dot', title: 'En ligne' }) : null),
      role,
      owner && m.userId !== p.ownerId ? h('button', {
        class: 'btn btn-danger btn-sm', type: 'button',
        onclick: async () => {
          if (!window.confirm(`Retirer ${u.pseudo} du projet ?`)) return;
          try { await store.removeMember(p.id, m.userId); invitesState.delete(p.id); } catch (e) { fail(e); }
        },
      }, 'Retirer') : null);
  });

  const children = [
    h('h2', {}, 'Équipe'),
    h('div', { class: 'hint' }, `${p.members.length} collaborateur(s) – de 1 à ${MAX_MEMBERS} par projet, propriétaire compris.`),
    rows,
  ];

  if (owner) {
    const roleIn = h('input', {
      type: 'text', maxlength: 60, value: inviteForm.role, placeholder: 'Rôle proposé (facultatif)', 'aria-label': 'Rôle proposé',
      oninput: (e) => { inviteForm.role = e.target.value; },
    });
    const days = h('select', {
      'aria-label': 'Durée de validité', onchange: (e) => { inviteForm.days = Number(e.target.value); },
    }, DURATIONS.map(([d, label]) => h('option', { value: d }, label)));
    days.value = String(inviteForm.days);
    const gen = h('button', {
      class: 'btn btn-primary', type: 'button', id: 'btn-gen-invite', disabled: p.pending || full,
      onclick: async () => {
        gen.disabled = true;
        try {
          const r = await store.createInvite(p.id, inviteForm.role.trim(), inviteForm.days);
          lastInvite = { pid: p.id, url: joinUrl(r.token), role: r.role, expires: r.expires_at };
          invitesState.delete(p.id);
        } catch (e) { fail(e); }
        render(true);
      },
    }, 'Générer un lien d’invitation');

    children.push(
      h('h3', {}, 'Inviter un collaborateur'),
      h('div', { class: 'hint' }, 'Chaque lien ne fonctionne qu’une seule fois : dès qu’une personne l’utilise, il devient inutilisable. Envoyez un lien différent à chaque personne.'),
      h('div', { class: 'invite-opts' }, h('div', {}, h('label', {}, 'Rôle'), roleIn), h('div', {}, h('label', {}, 'Valable'), days), h('div', {}, gen)),
      p.pending ? h('div', { class: 'hint' }, 'Enregistrement du projet en cours… les invitations seront disponibles dans un instant.') : null,
      full && !p.pending ? h('div', { class: 'hint' }, `L’équipe est complète (${MAX_MEMBERS} maximum, invitations en attente comprises).`) : null);

    if (lastInvite && lastInvite.pid === p.id) {
      const input = h('input', { type: 'text', readOnly: true, value: lastInvite.url, 'aria-label': 'Lien d’invitation', id: 'invite-url' });
      children.push(h('div', { class: 'invite-box' },
        h('strong', {}, 'Lien prêt – à envoyer à une seule personne'),
        h('div', { class: 'invite-link' }, input,
          h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => copyText(lastInvite.url, input) }, 'Copier')),
        h('div', { class: 'hint' }, `Expire le ${new Date(lastInvite.expires).toLocaleDateString('fr-FR')}. Ce lien ne sera plus affiché une fois cet écran quitté : s’il est perdu, révoquez l’invitation et générez-en un autre.`),
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => { lastInvite = null; render(true); } }, 'Masquer')));
    }

    children.push(h('h3', {}, 'Invitations en attente'));
    if (!st || st.loading) children.push(h('div', { class: 'hint' }, p.pending ? '—' : 'Chargement…'));
    else if (st.error) children.push(h('div', { class: 'error' }, st.error));
    else if (!st.list.length) children.push(h('div', { class: 'empty' }, 'Aucune invitation en attente.'));
    else {
      children.push(st.list.map((i) => h('div', { class: 'invite-row' },
        h('span', { class: 'grow' }, `Lien à usage unique${i.role ? ` – rôle « ${i.role} »` : ''} – expire le ${new Date(i.expires_at).toLocaleDateString('fr-FR')}`),
        h('button', {
          class: 'btn btn-sm', type: 'button',
          onclick: async () => { try { await store.revokeInvite(i.id); } catch (e) { fail(e); } invitesState.delete(p.id); render(true); },
        }, 'Révoquer'))));
    }
  } else {
    children.push(h('div', { class: 'modal-actions' }, h('button', {
      class: 'btn btn-danger', type: 'button',
      onclick: async () => {
        if (!window.confirm(`Quitter le projet « ${p.name} » ?`)) return;
        try { await store.leaveProject(p.id); go('home'); } catch (e) { fail(e); }
      },
    }, 'Quitter le projet')));
  }
  return h('div', { class: 'panel' }, children);
}

/* ---------- Discussion (par projet, visible dans la vue projet) ---------- */
const chat = (() => {
  let pid = null;
  let timer = null;
  let open = false;
  let unread = 0;
  let seen = 0;
  let primed = false;   // vrai après la première interrogation : les messages déjà présents ne comptent pas comme nouveaux
  let muted = Boolean(storage) && storage.getItem(SOUND_KEY) === '0';
  let audio = null;
  let pickerOpen = false;
  let gifs = [];
  let gifMsg = '';

  const badge = h('span', { class: 'badge', hidden: true });
  const toggle = h('button', { class: 'chat-head', type: 'button', 'aria-expanded': 'false', onclick: () => setOpen(!open) }, h('span', {}, 'Discussion'), badge);
  const list = h('div', { class: 'chat-list', 'aria-live': 'polite' });
  const picker = h('div', { class: 'gif-picker', hidden: true });
  const input = h('input', { type: 'text', maxlength: 500, placeholder: 'Écrire un message…', 'aria-label': 'Message' });
  const gifBtn = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => { pickerOpen = !pickerOpen; drawPicker(); } }, 'GIF');
  const sendBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: submit }, 'Envoyer');
  const soundBtn = h('button', { class: 'btn btn-sm', type: 'button', onclick: () => {
    muted = !muted;
    if (storage) storage.setItem(SOUND_KEY, muted ? '0' : '1');
    drawSound();
    if (!muted) { unlockAudio(); ding(); }
  } });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  const body = h('div', { class: 'chat-body', hidden: true }, list, picker, h('div', { class: 'chat-form' }, soundBtn, input, gifBtn, sendBtn));
  chatRoot.append(toggle, body);

  function drawSound() {
    soundBtn.textContent = muted ? '🔕' : '🔔';
    soundBtn.setAttribute('aria-pressed', String(!muted));
    soundBtn.title = muted ? 'Son des notifications coupé' : 'Son des notifications activé';
    soundBtn.setAttribute('aria-label', soundBtn.title);
  }
  drawSound();
  /* Les navigateurs n'autorisent le son qu'après un geste de l'utilisateur : le contexte audio est créé au premier clic ou à la première touche. */
  function unlockAudio() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!audio && Ctx) audio = new Ctx();
      if (audio && audio.state === 'suspended') audio.resume();
    } catch (e) { audio = null; }
  }
  document.addEventListener('pointerdown', unlockAudio, { once: true });
  document.addEventListener('keydown', unlockAudio, { once: true });
  /** Deux notes brèves et douces (≈ 0,3 s, volume bas). Sans effet si le son est coupé ou pas encore autorisé. */
  function ding() {
    if (muted || !audio || audio.state !== 'running') return;
    const t0 = audio.currentTime;
    [[880, 0], [1175, 0.12]].forEach(([freq, delay]) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + delay);
      gain.gain.exponentialRampToValueAtTime(0.06, t0 + delay + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + 0.18);
      osc.connect(gain).connect(audio.destination);
      osc.start(t0 + delay);
      osc.stop(t0 + delay + 0.2);
    });
  }

  function setOpen(v) {
    open = v;
    body.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) { unread = 0; updateBadge(); list.scrollTop = list.scrollHeight; input.focus(); }
  }
  function updateBadge() { badge.hidden = unread === 0; badge.textContent = String(unread); }

  async function post(payload) {
    try { await store.postMessage(pid, payload); } catch (e) { fail(e); }
  }
  function submit() {
    const text = input.value.trim();
    if (!text || !pid) return;
    input.value = '';
    post({ body: text });
  }
  function msgEl(m) {
    const u = { id: m.user_id, pseudo: m.pseudo || 'Inconnu', icon: m.icon || '❔' };
    const time = new Date(m.created_at).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    const content = m.gif && GIF_RE.test(m.gif)
      ? h('img', { class: 'chat-gif', src: m.gif, alt: 'GIF', loading: 'lazy', referrerpolicy: 'no-referrer' })
      : h('div', { class: 'chat-text' }, m.body || '');
    return h('div', { class: 'chat-msg' + (S.v.me && m.user_id === S.v.me.id ? ' mine' : '') },
      h('div', { class: 'chat-meta' }, userIcon(u), h('strong', {}, u.pseudo), h('span', {}, time)), content);
  }
  function draw() {
    const msgs = pid ? store.chatMessages(pid) : [];
    const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    list.replaceChildren(...msgs.map(msgEl));
    if (stick || open) list.scrollTop = list.scrollHeight;
    const fresh = msgs.filter((m) => m.id > seen && !(S.v.me && m.user_id === S.v.me.id));
    if (primed && fresh.length) {
      if (!open) { unread += fresh.length; updateBadge(); }
      ding();
    }
    if (msgs.length) seen = Math.max(seen, msgs[msgs.length - 1].id);
  }
  async function poll() {
    if (!pid || document.hidden) return;
    try { await store.pollChat(pid); primed = true; } catch (e) { /* réseau coupé ou projet quitté : on réessaiera */ }
  }

  async function search(q) {
    if (!CONFIG.giphyKey) { gifMsg = 'Recherche indisponible : collez un lien Giphy (https).'; return; }
    gifMsg = 'Recherche…'; drawPicker();
    try {
      const u = new URL('https://api.giphy.com/v1/gifs/search');
      u.search = new URLSearchParams({ api_key: CONFIG.giphyKey, q, limit: '12', rating: 'g', lang: 'fr' }).toString();
      const res = await fetch(u, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000) });
      const j = await res.json();
      gifs = (j.data || []).map((g) => g && g.images && g.images.fixed_height && g.images.fixed_height.url).filter(Boolean)
        .map((s) => { const x = new URL(s); return x.origin + x.pathname; }).filter((s) => GIF_RE.test(s));
      gifMsg = gifs.length ? '' : 'Aucun résultat.';
    } catch (e) { gifs = []; gifMsg = 'Recherche impossible pour le moment.'; }
  }
  function drawPicker() {
    picker.hidden = !pickerOpen;
    if (!pickerOpen) return;
    const q = h('input', { type: 'text', maxlength: 400, placeholder: CONFIG.giphyKey ? 'Rechercher un GIF ou coller un lien Giphy' : 'Coller un lien Giphy (https)', 'aria-label': 'Recherche de GIF' });
    const go1 = async () => {
      const v = q.value.trim();
      if (!v) return;
      if (/^https:\/\//.test(v)) {
        if (!GIF_RE.test(v.split('?')[0])) { gifMsg = 'Seuls les liens GIF Giphy (https) sont acceptés.'; drawPicker(); return; }
        pickerOpen = false; drawPicker(); post({ gif: v.split('?')[0] }); return;
      }
      await search(v); drawPicker();
    };
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') go1(); });
    picker.replaceChildren(
      h('div', { class: 'gif-bar' }, q, h('button', { class: 'btn btn-sm', type: 'button', onclick: go1 }, 'OK')),
      gifMsg ? h('div', { class: 'hint' }, gifMsg) : null,
      h('div', { class: 'gif-grid' }, gifs.map((g) => h('button', {
        class: 'gif-item', type: 'button', 'aria-label': 'Envoyer ce GIF', onclick: () => { pickerOpen = false; drawPicker(); post({ gif: g }); },
      }, h('img', { src: g, alt: 'GIF', loading: 'lazy', referrerpolicy: 'no-referrer' })))));
    q.focus();
  }

  return {
    /** Appelé à chaque rendu : active la discussion du projet affiché, la coupe ailleurs. */
    attach(projectId) {
      if (projectId === pid) return;
      clearInterval(timer);
      pid = projectId; seen = 0; primed = false; unread = 0; updateBadge(); pickerOpen = false; drawPicker();
      chatRoot.hidden = !pid;
      list.replaceChildren();
      if (pid) { poll(); timer = setInterval(poll, 5000); }
    },
    draw,
  };
})();

/* ---------- Navigation et rendu ---------- */
function go(view, projectId = null, tab = 'board') {
  Object.assign(S, { view, projectId, tab });
  render(true);
  app.focus({ preventScroll: true });   // changement de page : le lecteur d'écran repart du contenu, le clavier n'est pas perdu
  window.scrollTo(0, 0);
}

let lastSig = '';
let deferred = false;
function render(force = false) {
  const v = S.v;
  renderStatus(); renderBanners(); renderPresence();
  if (S.joinToken && S.view !== 'project') S.view = 'join';
  if (S.view === 'project' && !project()) { if (v.ready) { S.view = 'home'; S.projectId = null; } }
  const sig = JSON.stringify([S.view, S.projectId, S.tab, S.filter, S.mine, v.me, v.projects, v.online, S.joinError, S.joining, invitesState.size, lastInvite && lastInvite.url]);
  if (!force && sig === lastSig) return;
  const a = document.activeElement;
  const typing = a && app.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName);
  if (!force && (drag || typing)) { deferred = true; return; }   // ne pas casser une saisie ou un glisser-déposer en cours
  if (S.view === 'project' && S.tab === 'definition' && !force && defCtx && project() && project().id === defCtx.pid) {
    defCtx.hint.hidden = project().version === defCtx.base;     // le formulaire en cours de saisie n'est pas remplacé
    lastSig = sig;
    chat.attach(S.projectId); chat.draw();
    return;
  }
  lastSig = sig; deferred = false;
  if (S.view === 'join') renderJoin();
  else if (S.view === 'project') renderProject();
  else renderHome();
  chat.attach(S.view === 'project' ? S.projectId : null);
  chat.draw();
}
app.addEventListener('focusout', () => { setTimeout(() => { if (deferred) render(); }, 500); });

store.subscribe((e) => {
  if (e.type === 'notice') { toast(e.text); return; }
  S.v = store.view();
  if (e.type === 'chat') { chat.draw(); return; }
  if (S.v.created && !S.welcomed && S.v.me) { S.welcomed = true; toast(`Bienvenue ! Votre pseudo : ${S.v.me.icon} ${S.v.me.pseudo}`); }
  render();
});

function readHash() {
  const m = JOIN_RE.exec(location.hash);
  if (m) { S.joinToken = m[1].toLowerCase(); S.joinError = ''; S.view = 'join'; }
}
window.addEventListener('hashchange', () => { readHash(); render(true); });
document.addEventListener('visibilitychange', () => store.setActive(!document.hidden));
window.addEventListener('beforeunload', (e) => { if (S.v.pending > 0) { e.preventDefault(); e.returnValue = ''; } });
$('btn-home').addEventListener('click', () => go('home'));
// « #app » n'est pas utilisé comme ancre : le fragment d'URL sert aux liens d'invitation.
$('skip-link').addEventListener('click', (e) => { e.preventDefault(); app.focus(); });
$('btn-new').addEventListener('click', () => { if (S.v.me) openWizard(); else toast('Connexion en cours, réessayez dans un instant.'); });

readHash();
render(true);
store.start();
