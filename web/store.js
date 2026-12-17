// Magasin de données du client : synchronisation avec Supabase, sauvegarde fiable des modifications et gestion des conflits.
//
// Principes
//  * Toute modification est appliquée tout de suite à l'écran (vue « optimiste ») et placée dans une file de sauvegarde (outbox),
//    conservée dans localStorage : un rechargement ou une coupure réseau ne perd rien.
//  * La file est envoyée dans l'ordre. Un envoi qui échoue pour cause de réseau est retenté (délai croissant) ; un refus métier
//    est abandonné avec un message ; tous les appels serveur passent par un verrou (jamais deux en parallèle).
//  * Modifications simultanées : chaque envoi indique la version de départ ; le serveur fusionne les champs différents et signale
//    un conflit uniquement si le MÊME champ a été modifié entre-temps. Le conflit n'écrase rien : il est présenté à l'utilisateur,
//    qui garde sa valeur ou celle de l'autre personne.
//  * Les modifications successives d'un même élément sont regroupées pour limiter les envois.
//  * Synchronisation par interrogation périodique (pas de WebSocket) : seuls les projets modifiés sont renvoyés.

import { ApiError } from './api.js';

const OUTBOX_KEY = 'pb.outbox.v1';
export const TASK_KEYS = ['title', 'desc', 'category', 'status', 'assignees', 'start', 'due'];
export const PROJECT_KEYS = ['name', 'description', 'objectives', 'scope', 'outOfScope', 'criteria', 'priority', 'start', 'end'];

const pick = (o, keys) => Object.fromEntries([...keys].filter((k) => Object.hasOwn(o, k)).map((k) => [k, o[k]]));
const omit = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.has(k)));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function createStore({
  api, storage = null, now = Date.now,
  newId = () => globalThis.crypto.randomUUID(),
  setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (h) => clearTimeout(h),
  pollMs = 4000, backgroundPollMs = 30000,
}) {
  const S = {
    me: null, created: false, projects: new Map(), known: {}, online: [],
    outbox: [], conflicts: [], chats: new Map(),
    inflight: null, offline: false, halted: '', ownerChecked: false,
    active: true,
  };
  const listeners = new Set();
  let started = false;
  let chain = Promise.resolve();
  let pollTimer = null;
  let retryTimer = null;
  let retryCount = 0;
  let syncPromise = null;
  let draining = false;

  /* ---------- Événements ---------- */
  const emit = (e = { type: 'change' }) => { for (const fn of listeners) { try { fn(e); } catch (err) { /* un écouteur ne doit pas casser le magasin */ } } };
  const notice = (text) => emit({ type: 'notice', text });

  /* ---------- Persistance de la file ---------- */
  function saveOutbox() {
    try {
      if (!storage) return;
      if (S.outbox.length) storage.setItem(OUTBOX_KEY, JSON.stringify({ owner: S.me ? S.me.id : api.userId(), ops: S.outbox }));
      else storage.removeItem(OUTBOX_KEY);
    } catch (e) { /* stockage plein ou indisponible : la file reste en mémoire */ }
  }
  function loadOutbox() {
    try {
      const raw = storage && storage.getItem(OUTBOX_KEY);
      if (!raw) return;
      const j = JSON.parse(raw);
      if (j && Array.isArray(j.ops)) {
        S.outbox = j.ops.filter((o) => o && typeof o.t === 'string' && typeof o.oid === 'string');
        S.outboxOwner = j.owner || null;
      }
    } catch (e) { S.outbox = []; }
  }

  /* ---------- Exclusion mutuelle des appels serveur ---------- */
  function exclusive(fn) {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  }

  /* ---------- Instantanés serveur ---------- */
  function putProject(p) {
    S.projects.set(p.id, p);
    S.known[p.id] = p.rev;
  }
  function upsertTask(pid, task) {
    const p = S.projects.get(pid);
    if (!p) return;
    const i = p.tasks.findIndex((t) => t.id === task.id);
    if (i >= 0) p.tasks[i] = task; else p.tasks.push(task);
  }
  function removeTask(pid, tid) {
    const p = S.projects.get(pid);
    if (p) p.tasks = p.tasks.filter((t) => t.id !== tid);
  }
  const serverTask = (pid, tid) => {
    const p = S.projects.get(pid);
    return p ? p.tasks.find((t) => t.id === tid) || null : null;
  };

  /* ---------- Vue optimiste (instantané + file) ---------- */
  function view() {
    const projects = new Map();
    for (const [pid, p] of S.projects) {
      projects.set(pid, {
        id: pid, ownerId: p.owner_id, data: { ...p.data }, version: p.version, createdAt: p.created_at, pending: false,
        members: p.members.map((m) => ({ userId: m.user_id, role: m.role, pseudo: m.pseudo, icon: m.icon })),
        tasks: new Map(p.tasks.map((t) => [t.id, { id: t.id, version: t.version, data: { ...t.data }, createdAt: t.created_at, pending: false, blocked: t.blocked || null }])),
      });
    }
    for (const op of S.outbox) {
      if (op.t === 'cp') {
        if (!projects.has(op.pid) && S.me) {
          projects.set(op.pid, {
            id: op.pid, ownerId: S.me.id, data: { ...op.data }, version: 1, createdAt: new Date(op.at).toISOString(), pending: true,
            members: [{ userId: S.me.id, role: '', pseudo: S.me.pseudo, icon: S.me.icon }], tasks: new Map(),
          });
        }
        continue;
      }
      const p = projects.get(op.pid);
      if (!p) continue;
      p.pending = true;
      if (op.t === 'dp') projects.delete(op.pid);
      else if (op.t === 'up') p.data = { ...p.data, ...op.patch };
      else if (op.t === 'ct') p.tasks.set(op.tid, { id: op.tid, version: 1, data: { ...op.data }, createdAt: new Date(op.at).toISOString(), pending: true });
      else if (op.t === 'ut') { const t = p.tasks.get(op.tid); if (t) { t.data = { ...t.data, ...op.patch }; t.pending = true; } }
      else if (op.t === 'dt') p.tasks.delete(op.tid);
    }
    const users = {};
    if (S.me) users[S.me.id] = { id: S.me.id, pseudo: S.me.pseudo, icon: S.me.icon };
    const list = [...projects.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((p) => {
        for (const m of p.members) users[m.userId] = { id: m.userId, pseudo: m.pseudo, icon: m.icon };
        const tasks = [...p.tasks.values()]
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
          .map((t) => ({ id: t.id, version: t.version, pending: t.pending, createdAt: t.createdAt, blocked: t.blocked || null, ...t.data }));
        return { id: p.id, ownerId: p.ownerId, version: p.version, pending: p.pending, createdAt: p.createdAt, ...p.data, members: p.members, tasks };
      });
    for (const c of S.chats.values()) for (const m of c.msgs) if (m.user_id && !users[m.user_id]) users[m.user_id] = { id: m.user_id, pseudo: m.pseudo || 'Inconnu', icon: m.icon || '❔' };
    return {
      me: S.me, created: S.created, ready: Boolean(S.me), users, projects: list, online: S.online,
      conflicts: S.conflicts, pending: S.outbox.length + (S.inflight ? 1 : 0), status: status(), error: S.halted,
    };
  }
  function status() {
    if (S.halted) return 'error';
    if (S.offline) return 'offline';
    if (S.outbox.length) return 'saving';
    return 'saved';
  }

  /* ---------- Ajout dans la file (avec regroupement) ---------- */
  function push(op) {
    op.oid = newId();
    op.at = now();
    S.outbox.push(op);
    afterQueueChange();
  }
  function afterQueueChange() {
    saveOutbox();
    emit();
    schedulePump();
  }
  const queued = (fn) => S.outbox.filter((o) => o !== S.inflight && fn(o));
  const drop = (ops) => { S.outbox = S.outbox.filter((o) => !ops.includes(o)); };

  /* ---------- Actions de l'utilisateur ---------- */
  function createProject(data, seed = false) {
    if (!S.me) throw new ApiError('rejected', 'Connexion en cours, réessayez dans un instant');
    const pid = newId();
    push({ t: 'cp', pid, data: pick(data, PROJECT_KEYS) });
    if (seed) {
      for (const o of (data.objectives || []).slice(0, 20)) {
        push({ t: 'ct', pid, tid: newId(), data: { title: o.slice(0, 120), desc: '', category: 'conception', status: 'todo', assignees: [], start: '', due: '' } });
      }
    }
    return pid;
  }

  // « baseVersion » : version que l'utilisateur avait sous les yeux en ouvrant son formulaire. Si le serveur a avancé depuis,
  // un champ modifié entre-temps par quelqu'un d'autre est signalé en conflit au lieu d'être écrasé en silence.
  const baseOf = (current, baseVersion) => Math.max(1, Math.min(Number.isInteger(baseVersion) ? baseVersion : current, current));

  function updateProject(pid, patch, baseVersion) {
    patch = pick(patch, PROJECT_KEYS);
    const p = S.projects.get(pid);
    if (!p || !Object.keys(patch).length) return;
    // on ne garde que les champs réellement modifiés par rapport à la vue actuelle
    const cur = view().projects.find((x) => x.id === pid);
    if (cur) for (const k of Object.keys(patch)) if (same(cur[k], patch[k])) delete patch[k];
    if (!Object.keys(patch).length) return;
    const base = baseOf(p.version, baseVersion);
    const same_ = queued((o) => o.t === 'up' && o.pid === pid && o.base === base)[0];
    if (same_) { same_.patch = { ...same_.patch, ...patch }; afterQueueChange(); return; }
    push({ t: 'up', pid, base, patch });
  }

  function deleteProject(pid) {
    const pendingOps = queued((o) => o.pid === pid);
    const local = pendingOps.find((o) => o.t === 'cp');
    drop(pendingOps);
    if (local && !S.projects.has(pid)) { afterQueueChange(); return; }   // jamais envoyé : rien à supprimer côté serveur
    push({ t: 'dp', pid });
  }

  function createTask(pid, data) {
    const tid = newId();
    push({ t: 'ct', pid, tid, data: pick(data, TASK_KEYS) });
    return tid;
  }

  function updateTask(pid, tid, patch, baseVersion) {
    patch = pick(patch, TASK_KEYS);
    const cur = view().projects.find((p) => p.id === pid);
    const t = cur && cur.tasks.find((x) => x.id === tid);
    if (!t) return;
    for (const k of Object.keys(patch)) if (same(t[k], patch[k])) delete patch[k];
    if (!Object.keys(patch).length) return;
    const create = queued((o) => o.t === 'ct' && o.tid === tid)[0];
    if (create) { create.data = { ...create.data, ...patch }; afterQueueChange(); return; }   // pas encore envoyée : on complète la création
    const st = serverTask(pid, tid);
    const base = baseOf(st ? st.version : 1, baseVersion);
    const same_ = queued((o) => o.t === 'ut' && o.tid === tid && o.base === base)[0];
    if (same_) { same_.patch = { ...same_.patch, ...patch }; afterQueueChange(); return; }
    push({ t: 'ut', pid, tid, base, patch });
  }

  function deleteTask(pid, tid) {
    const mine = queued((o) => o.tid === tid);
    const create = mine.find((o) => o.t === 'ct');
    drop(mine);
    if (create) { afterQueueChange(); return; }
    const st = serverTask(pid, tid);
    push({ t: 'dt', pid, tid, base: st ? st.version : 1 });
  }

  /** choice : 'mine' (garder ma valeur) ou 'theirs' (garder la valeur de l'autre personne) */
  function resolveConflict(cid, choice) {
    const c = S.conflicts.find((x) => x.id === cid);
    if (!c) return;
    S.conflicts = S.conflicts.filter((x) => x !== c);
    if (choice === 'mine') {
      if (c.kind === 'task') {
        const st = serverTask(c.pid, c.tid);
        if (st) push({ t: 'ut', pid: c.pid, tid: c.tid, base: st.version, patch: c.mine });
      } else if (c.kind === 'project') {
        const p = S.projects.get(c.pid);
        if (p) push({ t: 'up', pid: c.pid, base: p.version, patch: c.mine });
      } else if (c.kind === 'task_delete') {
        const st = serverTask(c.pid, c.tid);
        if (st) push({ t: 'dt', pid: c.pid, tid: c.tid, base: st.version });
      }
    }
    emit();
  }

  /* ---------- Envoi de la file ---------- */
  function schedulePump() {
    if (!started || S.halted) return;
    exclusive(drain).catch(() => {});
  }

  function addConflict(c) {
    S.conflicts = S.conflicts.filter((x) => !(x.kind === c.kind && x.pid === c.pid && x.tid === c.tid && x.keys.some((k) => c.keys.includes(k))));
    S.conflicts.push({ id: newId(), ...c });
  }

  // Les champs en conflit sont retirés de l'envoi et présentés à l'utilisateur ; les autres sont renvoyés tout de suite.
  function splitConflict(op, kind, keys, theirsData, version, label) {
    const set = new Set(keys);
    const rest = omit(op.patch, set);
    if (keys.length || kind === 'task_delete') {
      addConflict({ kind, pid: op.pid, tid: op.tid || null, keys: keys.length ? keys : ['_delete'], mine: pick(op.patch || {}, set), theirs: pick(theirsData || {}, set), label });
    }
    if (Object.keys(rest).length) { op.patch = rest; op.base = version; return 'retry'; }
    return 'drop';
  }

  // Après un envoi réussi, les envois suivants qui ne portent que sur les mêmes champs partent de la nouvelle version
  // (sinon ils entreraient en conflit avec notre propre modification).
  function rebase(done, version) {
    const keys = new Set(Object.keys(done.patch || {}));
    const same_ = (y) => y !== done && y.t === done.t && (done.t === 'up' ? y.pid === done.pid : y.tid === done.tid);
    for (const y of [...S.outbox]) {
      if (!same_(y)) continue;
      const inK = pick(y.patch, keys);
      if (!Object.keys(inK).length) continue;
      const outK = omit(y.patch, keys);
      if (!Object.keys(outK).length) { y.base = Math.max(y.base, version); continue; }
      y.patch = outK;
      S.outbox.splice(S.outbox.indexOf(y) + 1, 0, { ...y, oid: newId(), patch: inK, base: Math.max(y.base, version) });
    }
  }

  async function execute(op) {
    switch (op.t) {
      case 'cp': {
        const p = await api.rpc('create_project', { p_id: op.pid, p_data: op.data, p_seed: false });
        putProject(p);
        return 'ok';
      }
      case 'up': {
        const r = await api.rpc('update_project', { p_id: op.pid, p_base: op.base, p_patch: op.patch, p_force: false });
        putProject(r.project);
        if (r.status === 'conflict') return splitConflict(op, 'project', r.conflicts, r.project.data, r.project.version, 'Définition du projet');
        rebase(op, r.project.version);
        return 'ok';
      }
      case 'dp': {
        await api.rpc('delete_project', { p_id: op.pid });
        S.projects.delete(op.pid);
        delete S.known[op.pid];
        drop(S.outbox.filter((o) => o !== op && o.pid === op.pid));
        S.conflicts = S.conflicts.filter((c) => c.pid !== op.pid);
        return 'ok';
      }
      case 'ct': {
        const r = await api.rpc('create_task', { p_project: op.pid, p_id: op.tid, p_data: op.data });
        upsertTask(op.pid, r.task);
        return 'ok';
      }
      case 'ut': {
        const r = await api.rpc('update_task', { p_task: op.tid, p_base: op.base, p_patch: op.patch, p_force: false });
        upsertTask(op.pid, r.task);
        if (r.status === 'conflict') return splitConflict(op, 'task', r.conflicts, r.task.data, r.task.version, r.task.data.title);
        rebase(op, r.task.version);
        return 'ok';
      }
      case 'dt': {
        const r = await api.rpc('delete_task', { p_task: op.tid, p_base: op.base, p_force: false });
        if (r.status === 'conflict') {
          upsertTask(op.pid, r.task);
          addConflict({ kind: 'task_delete', pid: op.pid, tid: op.tid, keys: ['_delete'], mine: {}, theirs: r.task.data, label: r.task.data.title });
          return 'drop';
        }
        removeTask(op.pid, op.tid);
        return 'ok';
      }
      default:
        return 'drop';
    }
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (S.outbox.length && !S.halted) {
        const op = S.outbox[0];
        S.inflight = op;
        let verdict;
        try {
          verdict = await execute(op);
          S.offline = false;
          retryCount = 0;
        } catch (e) {
          S.inflight = null;
          if (e instanceof ApiError && e.kind === 'rejected') {
            S.outbox = S.outbox.filter((o) => o !== op);      // refus métier : on abandonne cette modification
            notice(`Modification refusée : ${e.message}`);
            saveOutbox();
            syncNow();                                         // l'écran retrouve l'état réel
            continue;
          }
          if (e instanceof ApiError && e.kind === 'config') { S.halted = e.message; emit(); return; }
          S.offline = true;                                    // réseau ou session : on réessaiera
          emit();
          scheduleRetry();
          return;
        }
        S.inflight = null;
        if (verdict === 'retry') { saveOutbox(); emit(); continue; }
        S.outbox = S.outbox.filter((o) => o !== op);
        saveOutbox();
        emit();
      }
    } finally {
      S.inflight = null;
      draining = false;
    }
    if (!S.outbox.length) syncNow();
  }

  function scheduleRetry() {
    clearTimer(retryTimer);
    retryCount += 1;
    retryTimer = setTimer(() => { schedulePump(); }, Math.min(30000, 1000 * 2 ** Math.min(retryCount, 5)));
  }

  /* ---------- Synchronisation ---------- */
  function syncNow() {
    if (!started || S.halted) return Promise.resolve();
    if (!syncPromise) {
      syncPromise = exclusive(async () => {
        try {
          if (S.outbox.length && !S.offline) await drain();   // les envois d'abord : un instantané plus ancien ne doit pas les écraser
          const r = await api.rpc('sync', { p_known: S.known });
          S.me = r.me;
          S.created = Boolean(r.created) || S.created;
          const visible = new Set(r.visible);
          for (const pid of [...S.projects.keys()]) if (!visible.has(pid)) { S.projects.delete(pid); delete S.known[pid]; }
          for (const p of r.projects) putProject(p);
          const t = Date.parse(r.now);
          S.online = Object.entries(r.presence || {}).filter(([, seen]) => t - Date.parse(seen) < 60000).map(([id]) => id);
          if (!S.ownerChecked) {
            S.ownerChecked = true;
            if (S.outboxOwner && S.outboxOwner !== S.me.id) { S.outbox = []; saveOutbox(); }   // file d'une autre identité : ignorée
          }
          if (S.offline) { S.offline = false; retryCount = 0; }
          emit();
          if (S.outbox.length) schedulePump();
        } catch (e) {
          if (e instanceof ApiError && e.kind === 'config') { S.halted = e.message; emit(); return; }
          S.offline = true;
          emit();
        }
      }).finally(() => { syncPromise = null; });
    }
    return syncPromise;
  }

  function scheduleNextPoll() {
    clearTimer(pollTimer);
    if (!started) return;
    pollTimer = setTimer(async () => { await syncNow(); scheduleNextPoll(); }, S.active ? pollMs : backgroundPollMs);
  }

  /* ---------- Appels directs (nécessitent le réseau) ---------- */
  async function direct(name, args, { resync = true } = {}) {
    const r = await exclusive(() => api.rpc(name, args));
    if (resync) syncNow();
    return r;
  }

  async function redeemInvite(token) {
    const r = await exclusive(() => api.rpc('redeem_invite', { p_token: token }));
    putProject(r.project);
    emit();
    syncNow();
    return r;
  }

  /* ---------- Discussion (par projet) ---------- */
  async function pollChat(pid) {
    let c = S.chats.get(pid);
    if (!c) { c = { msgs: [], after: 0 }; S.chats.set(pid, c); }
    const rows = await exclusive(() => api.rpc('chat_poll', { p_project: pid, p_after: c.after }));
    let changed = false;
    const have = new Set(c.msgs.map((m) => m.id));
    for (const m of rows) {
      if (have.has(m.id)) continue;
      c.msgs.push(m); changed = true;
      if (m.id > c.after) c.after = m.id;
    }
    if (changed) { c.msgs.sort((a, b) => a.id - b.id); if (c.msgs.length > 200) c.msgs.splice(0, c.msgs.length - 200); emit({ type: 'chat', pid }); }
    return changed;
  }
  async function postMessage(pid, { body = null, gif = null }) {
    await exclusive(() => api.rpc('post_message', { p_project: pid, p_body: body, p_gif: gif }));
    return pollChat(pid);
  }

  /* ---------- Commentaires de tâche (appels directs, jamais en file d'envoi). Un blocage change l'état de la tâche : resynchronisation. ---------- */
  const listComments = (tid) => exclusive(() => api.rpc('list_comments', { p_task: tid }));
  const addComment = async (tid, body, block = false) => {
    const r = await exclusive(() => api.rpc('add_comment', { p_task: tid, p_body: body, p_block: Boolean(block) }));
    if (block) syncNow();
    return r;
  };
  const editComment = (cid, body) => direct('edit_comment', { p_comment: cid, p_body: body });
  const deleteComment = (cid) => direct('delete_comment', { p_comment: cid });
  const unblockTask = (tid) => direct('unblock_task', { p_task: tid });

  /* ---------- Cycle de vie ---------- */
  function start() {
    if (started) return;
    started = true;
    loadOutbox();
    emit();
    syncNow().then(() => { if (S.outbox.length) schedulePump(); scheduleNextPoll(); });
  }
  function stop() {
    started = false;
    clearTimer(pollTimer); clearTimer(retryTimer);
  }
  function setActive(v) {
    S.active = Boolean(v);
    if (S.active && started) { syncNow(); scheduleNextPoll(); }
  }
  /** Attend que la file soit vidée (ou bloquée) : utile avant de quitter la page et dans les tests. */
  async function flush() {
    for (let i = 0; i < 50; i++) {
      await exclusive(drain);
      if (!S.outbox.length || S.offline || S.halted) break;
    }
    await chain.catch(() => {});
  }

  return {
    start, stop, setActive, flush, syncNow, view, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    chatMessages: (pid) => (S.chats.has(pid) ? S.chats.get(pid).msgs.slice() : []),
    createProject, updateProject, deleteProject, createTask, updateTask, deleteTask, resolveConflict,
    redeemInvite, pollChat, postMessage, listComments, addComment, editComment, deleteComment, unblockTask,
    createInvite: (pid, role, days) => direct('create_invite', { p_project: pid, p_role: role || '', p_days: days || 7 }, { resync: false }),
    listInvites: (pid) => direct('list_invites', { p_project: pid }, { resync: false }),
    revokeInvite: (iid) => direct('revoke_invite', { p_invite: iid }, { resync: false }),
    setMemberRole: (pid, uid, role) => direct('set_member_role', { p_project: pid, p_user: uid, p_role: role }),
    removeMember: (pid, uid) => direct('remove_member', { p_project: pid, p_user: uid }),
    leaveProject: (pid) => direct('leave_project', { p_project: pid }),
    _state: S, // réservé aux tests
  };
}
