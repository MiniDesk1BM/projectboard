'use strict';
/*
 * ProjectBoard – serveur HTTP + WebSocket (temps réel).
 * - Sert uniquement les 3 fichiers statiques du client.
 * - Identité : jeton aléatoire émis par le serveur (stocké haché), pseudo animalier généré à la 1ère connexion.
 * - Autorisations : seuls les membres d'un projet le voient et le modifient ; seul le propriétaire gère définition/équipe.
 * - Secrets : GIPHY_API_KEY uniquement via variable d'environnement.
 */
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

/* ---------- Configuration ---------- */
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3000;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

if (HOST === '0.0.0.0' || HOST === '::') {
  console.error('HOST doit être 127.0.0.1 ou une adresse interne précise (jamais 0.0.0.0).');
  process.exit(1);
}

const LIMITS = {
  maxConnections: 200, maxUsers: 500, maxProjects: 500, maxTasks: 500, maxChat: 200,
  newUsersPerIpPerHour: 20, wsPayload: 16 * 1024,
};
const CATEGORIES = ['conception', 'developpement', 'tests'];
const STATUSES = ['todo', 'doing', 'done'];
const PRIORITIES = ['haute', 'moyenne', 'basse'];
const ID_RE = /^[a-f0-9]{16}$/;
const PAGE_RE = /^(?:home|p:[a-f0-9]{16}:(?:board|planning|definition))$/;
const CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/* ---------- Journalisation structurée (jamais de jeton ni de contenu sensible) ---------- */
function log(level, msg, extra = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));
}

/* ---------- Persistance ---------- */
let db = { users: {}, projects: {}, chat: [] };
const tokenIndex = new Map(); // sha256(token) -> userId

function loadDb() {
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      db = { users: raw.users || {}, projects: raw.projects || {}, chat: Array.isArray(raw.chat) ? raw.chat : [] };
    }
  } catch (e) {
    if (e.code !== 'ENOENT') log('error', 'Lecture de la base impossible', { code: e.code });
  }
  for (const u of Object.values(db.users)) tokenIndex.set(u.tokenHash, u.id);
}

let saveTimer = null;
function persistNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
    fs.renameSync(tmp, DB_FILE);
  } catch (e) {
    log('error', 'Écriture de la base impossible', { code: e.code });
  }
}
function persist() {
  if (!saveTimer) saveTimer = setTimeout(persistNow, 300);
}

/* ---------- Identité ---------- */
const ANIMALS = [
  ['Lion', '🦁'], ['Renard', '🦊'], ['Panda', '🐼'], ['Loutre', '🦦'], ['Hibou', '🦉'], ['Dauphin', '🐬'],
  ['Koala', '🐨'], ['Tigre', '🐯'], ['Ours', '🐻'], ['Lapin', '🐰'], ['Grenouille', '🐸'], ['Pingouin', '🐧'],
  ['Girafe', '🦒'], ['Zebre', '🦓'], ['Elephant', '🐘'], ['Singe', '🐵'], ['Loup', '🐺'], ['Cerf', '🦌'],
  ['Hamster', '🐹'], ['Poulpe', '🐙'], ['Baleine', '🐳'], ['Requin', '🦈'], ['Papillon', '🦋'], ['Escargot', '🐌'],
  ['Crocodile', '🐊'], ['Tortue', '🐢'], ['Flamant', '🦩'], ['Paon', '🦚'], ['Perroquet', '🦜'], ['Herisson', '🦔'],
  ['Castor', '🦫'], ['Kangourou', '🦘'], ['Rhino', '🦏'], ['Hippo', '🦛'], ['Chameau', '🐫'], ['Cochon', '🐷'],
  ['Mouton', '🐑'], ['Cheval', '🐴'], ['Chat', '🐱'], ['Chien', '🐶'],
].map(([n, e]) => ({ n, e }));

const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const pseudoTaken = (p) => Object.values(db.users).some((u) => u.pseudo === p);

function makePseudo() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const count = 2 + crypto.randomInt(2); // 2 ou 3 animaux
    const picks = [];
    while (picks.length < count) {
      const a = ANIMALS[crypto.randomInt(ANIMALS.length)];
      if (!picks.includes(a)) picks.push(a);
    }
    // Mélange : début des premiers noms + dernier nom entier (ex. « LioRenard »)
    const pseudo = picks
      .map((a, i) => (i === picks.length - 1 ? a.n : a.n.slice(0, Math.max(3, Math.ceil(a.n.length / 2)))))
      .join('');
    if (!pseudoTaken(pseudo)) return { pseudo, icon: picks[0].e };
  }
  const a = ANIMALS[crypto.randomInt(ANIMALS.length)];
  return { pseudo: a.n + crypto.randomInt(1000, 9999), icon: a.e };
}

/* ---------- Validation (liste blanche, côté serveur) ---------- */
class Reject extends Error {}
const fail = (m) => { throw new Reject(m); };

function str(v, max, { required = false } = {}) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') fail('Champ invalide');
  const s = v.replace(CTRL_RE, '').trim();
  if (s.length > max) fail('Texte trop long');
  if (required && !s) fail('Champ obligatoire manquant');
  return s;
}
function oneOf(v, list, def) {
  if (v === undefined || v === null || v === '') return def;
  if (!list.includes(v)) fail('Valeur invalide');
  return v;
}
function date(v) {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) fail('Date invalide');
  const d = new Date(v + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) fail('Date invalide');
  return v;
}
function id(v) {
  if (typeof v !== 'string' || !ID_RE.test(v)) fail('Identifiant invalide');
  return v;
}
const newId = () => crypto.randomBytes(8).toString('hex');
const getUser = (uid) => (Object.hasOwn(db.users, uid) ? db.users[uid] : null);
const getProject = (pid) => (Object.hasOwn(db.projects, pid) ? db.projects[pid] : null);
const isMember = (p, uid) => p.members.some((m) => m.userId === uid);

function parseDef(d) {
  if (!d || typeof d !== 'object') fail('Définition invalide');
  const objectives = Array.isArray(d.objectives) ? d.objectives : [];
  if (objectives.length > 20) fail('Trop d’objectifs');
  const out = {
    name: str(d.name, 80, { required: true }),
    description: str(d.description, 1000),
    objectives: objectives.map((o) => str(o, 200)).filter(Boolean),
    scope: str(d.scope, 1000),
    outOfScope: str(d.outOfScope, 1000),
    criteria: str(d.criteria, 1000),
    priority: oneOf(d.priority, PRIORITIES, 'moyenne'),
    start: date(d.start),
    end: date(d.end),
  };
  if (out.start && out.end && out.end < out.start) fail('La date de fin précède la date de début');
  return out;
}

function parseMembers(arr, ownerId) {
  if (!Array.isArray(arr) || arr.length > 20) fail('Équipe invalide');
  const seen = new Set();
  const out = [];
  for (const m of arr) {
    if (!m || typeof m !== 'object') fail('Équipe invalide');
    const uid = id(m.userId);
    if (!getUser(uid)) fail('Collaborateur inconnu');
    if (seen.has(uid)) fail('Collaborateur en double');
    seen.add(uid);
    out.push({ userId: uid, role: str(m.role, 60) });
  }
  if (!seen.has(ownerId)) out.unshift({ userId: ownerId, role: '' });
  if (out.length < 2 || out.length > 10) fail('L’équipe doit compter de 2 à 10 collaborateurs');
  return out;
}

function parseTask(t, project) {
  if (!t || typeof t !== 'object') fail('Tâche invalide');
  const assignees = Array.isArray(t.assignees) ? t.assignees : [];
  if (assignees.length > 10) fail('Trop de personnes affectées');
  const set = new Set();
  for (const a of assignees) {
    const uid = id(a);
    if (!isMember(project, uid)) fail('Affectation à un non-membre');
    set.add(uid);
  }
  const out = {
    title: str(t.title, 120, { required: true }),
    desc: str(t.desc, 2000),
    category: oneOf(t.category, CATEGORIES, 'conception'),
    status: oneOf(t.status, STATUSES, 'todo'),
    assignees: [...set],
    start: date(t.start),
    due: date(t.due),
  };
  if (out.start && out.due && out.due < out.start) fail('L’échéance précède le début');
  return out;
}

/* ---------- GIF : seuls les liens Giphy en HTTPS sont acceptés ---------- */
function sanitizeGif(v) {
  if (typeof v !== 'string' || v.length > 400) return null;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || !/^(?:media\d*|i)\.giphy\.com$/.test(u.hostname)) return null;
    if (!/^\/[\w\-/.]+$/.test(u.pathname)) return null;
    return u.origin + u.pathname;
  } catch (e) {
    return null;
  }
}

async function searchGifs(q) {
  const key = process.env.GIPHY_API_KEY;
  if (!key) return null;
  const u = new URL(q ? 'https://api.giphy.com/v1/gifs/search' : 'https://api.giphy.com/v1/gifs/trending');
  u.searchParams.set('api_key', key); // exigé par l'API Giphy ; appel sortant en TLS, jamais journalisé
  if (q) u.searchParams.set('q', q);
  u.searchParams.set('limit', '12');
  u.searchParams.set('rating', 'g');
  const res = await fetch(u, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!res.ok) throw new Error('giphy_status_' + res.status);
  const json = await res.json();
  return (Array.isArray(json.data) ? json.data : [])
    .map((g) => sanitizeGif(g && g.images && g.images.fixed_height && g.images.fixed_height.url))
    .filter(Boolean)
    .slice(0, 12);
}

/* ---------- Connexions ---------- */
const conns = new Set();
let nextCid = 1;
const ipNewUsers = new Map(); // ip -> [timestamps]

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const publicUser = (u) => ({ id: u.id, pseudo: u.pseudo, icon: u.icon });
const usersList = () => Object.values(db.users).map(publicUser);
const onlineList = () => [...conns].filter((c) => c.user).map((c) => ({ cid: c.cid, id: c.user.id, page: c.page }));
const visibleProjects = (uid) => Object.values(db.projects)
  .filter((p) => isMember(p, uid))
  .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

function broadcast(obj) { for (const c of conns) if (c.user) send(c, obj); }
function broadcastPresence() { broadcast({ type: 'presence', online: onlineList() }); }
function broadcastProjects() {
  for (const c of conns) if (c.user) send(c, { type: 'projects', projects: visibleProjects(c.user.id) });
}

function rateOk(ws) { // jeton : 40 msg/s, rafale 80
  const now = Date.now();
  ws.tokens = Math.min(80, ws.tokens + ((now - ws.lastTick) * 40) / 1000);
  ws.lastTick = now;
  if (ws.tokens < 1) return false;
  ws.tokens -= 1;
  return true;
}
function windowOk(ws, key, max, ms) {
  const now = Date.now();
  const arr = (ws.win[key] = (ws.win[key] || []).filter((t) => now - t < ms));
  if (arr.length >= max) return false;
  arr.push(now);
  return true;
}

function onHello(ws, msg, ip) {
  if (ws.user) return;
  let user = null;
  let token = null;
  if (typeof msg.token === 'string' && msg.token.length <= 128) {
    const uid = tokenIndex.get(hashToken(msg.token));
    if (uid) user = getUser(uid);
  }
  if (!user) {
    const now = Date.now();
    const recent = (ipNewUsers.get(ip) || []).filter((t) => now - t < 3600e3);
    if (Object.keys(db.users).length >= LIMITS.maxUsers || recent.length >= LIMITS.newUsersPerIpPerHour) {
      send(ws, { type: 'error', message: 'Création d’utilisateur indisponible' });
      return ws.close(1008);
    }
    recent.push(now);
    ipNewUsers.set(ip, recent);
    token = crypto.randomBytes(32).toString('hex');
    const { pseudo, icon } = makePseudo();
    user = { id: newId(), pseudo, icon, tokenHash: hashToken(token), createdAt: new Date().toISOString() };
    db.users[user.id] = user;
    tokenIndex.set(user.tokenHash, user.id);
    persist();
    log('info', 'Nouvel utilisateur', { userId: user.id });
  }
  ws.user = user;
  ws.page = typeof msg.page === 'string' && PAGE_RE.test(msg.page) ? msg.page : 'home';
  send(ws, {
    type: 'welcome', me: publicUser(user), cid: ws.cid, created: Boolean(token), token,
    users: usersList(), online: onlineList(), projects: visibleProjects(user.id),
    chat: db.chat, giphy: Boolean(process.env.GIPHY_API_KEY),
  });
  if (token) broadcast({ type: 'users', users: usersList() });
  broadcastPresence();
}

const HANDLERS = {
  page(ws, m) {
    if (typeof m.page !== 'string' || !PAGE_RE.test(m.page)) fail('Page invalide');
    ws.page = m.page;
    broadcastPresence();
  },

  cursor(ws, m) {
    const ok = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
    if (!ok(m.x) || !ok(m.y)) return;
    for (const c of conns) {
      if (c !== ws && c.user && c.page === ws.page) send(c, { type: 'cursor', cid: ws.cid, id: ws.user.id, x: m.x, y: m.y });
    }
  },

  chat(ws, m) {
    if (!windowOk(ws, 'chat', 6, 10000)) fail('Trop de messages, patientez');
    const msg = { id: newId(), userId: ws.user.id, ts: Date.now() };
    if (m.gif !== undefined) {
      const gif = sanitizeGif(m.gif);
      if (!gif) fail('GIF non autorisé (liens Giphy HTTPS uniquement)');
      msg.gif = gif;
    } else {
      msg.text = str(m.text, 500, { required: true });
    }
    db.chat.push(msg);
    if (db.chat.length > LIMITS.maxChat) db.chat.splice(0, db.chat.length - LIMITS.maxChat);
    persist();
    broadcast({ type: 'chat', msg });
  },

  async gif_search(ws, m) {
    if (!windowOk(ws, 'gif', 10, 60000)) fail('Trop de recherches, patientez');
    const q = str(m.q, 50);
    try {
      const gifs = await searchGifs(q);
      send(ws, gifs === null
        ? { type: 'gif_results', error: 'Recherche GIF non configurée (GIPHY_API_KEY). Collez un lien Giphy.' }
        : { type: 'gif_results', gifs });
    } catch (e) {
      log('warn', 'Recherche GIF en échec', { reason: e.name });
      send(ws, { type: 'gif_results', error: 'Recherche GIF indisponible' });
    }
  },

  project_create(ws, m) {
    if (Object.keys(db.projects).length >= LIMITS.maxProjects) fail('Limite de projets atteinte');
    const def = parseDef(m.def);
    const members = parseMembers(m.members, ws.user.id);
    const now = new Date().toISOString();
    const project = { id: newId(), ownerId: ws.user.id, ...def, members, tasks: [], createdAt: now };
    if (m.seed === true) {
      project.tasks = def.objectives.slice(0, 20).map((o) => ({
        id: newId(), title: o.slice(0, 120), desc: '', category: 'conception', status: 'todo',
        assignees: [], start: '', due: '', createdAt: now, updatedAt: now,
      }));
    }
    db.projects[project.id] = project;
    persist();
    broadcastProjects();
    send(ws, { type: 'project_created', id: project.id });
  },

  project_update(ws, m) {
    const p = getProject(id(m.id));
    if (!p || !isMember(p, ws.user.id)) fail('Projet introuvable');
    if (p.ownerId !== ws.user.id) fail('Action réservée au propriétaire');
    Object.assign(p, parseDef(m.def));
    p.members = parseMembers(m.members, p.ownerId);
    for (const t of p.tasks) t.assignees = t.assignees.filter((a) => isMember(p, a));
    persist();
    broadcastProjects();
  },

  project_delete(ws, m) {
    const p = getProject(id(m.id));
    if (!p || p.ownerId !== ws.user.id) fail('Action non autorisée');
    delete db.projects[p.id];
    persist();
    broadcastProjects();
  },

  task_create(ws, m) {
    const p = getProject(id(m.projectId));
    if (!p || !isMember(p, ws.user.id)) fail('Projet introuvable');
    if (p.tasks.length >= LIMITS.maxTasks) fail('Limite de tâches atteinte');
    const now = new Date().toISOString();
    p.tasks.push({ id: newId(), ...parseTask(m.task, p), createdAt: now, updatedAt: now });
    persist();
    broadcastProjects();
  },

  task_update(ws, m) {
    const p = getProject(id(m.projectId));
    if (!p || !isMember(p, ws.user.id)) fail('Projet introuvable');
    const t = p.tasks.find((x) => x.id === id(m.taskId));
    if (!t) fail('Tâche introuvable');
    if (!m.patch || typeof m.patch !== 'object') fail('Modification invalide');
    const merged = { ...t };
    for (const k of ['title', 'desc', 'category', 'status', 'assignees', 'start', 'due']) {
      if (Object.hasOwn(m.patch, k)) merged[k] = m.patch[k];
    }
    Object.assign(t, parseTask(merged, p), { updatedAt: new Date().toISOString() });
    persist();
    broadcastProjects();
  },

  task_delete(ws, m) {
    const p = getProject(id(m.projectId));
    if (!p || !isMember(p, ws.user.id)) fail('Projet introuvable');
    p.tasks = p.tasks.filter((t) => t.id !== id(m.taskId));
    persist();
    broadcastProjects();
  },
};

async function onMessage(ws, raw, ip) {
  if (!rateOk(ws)) return;
  let msg;
  try {
    msg = JSON.parse(raw.toString('utf8'));
  } catch (e) {
    return;
  }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
  try {
    if (msg.type === 'hello') return onHello(ws, msg, ip);
    if (!ws.user) return;
    if (!Object.hasOwn(HANDLERS, msg.type)) return;
    await HANDLERS[msg.type](ws, msg);
  } catch (e) {
    if (e instanceof Reject) return send(ws, { type: 'error', message: e.message });
    log('error', 'Erreur de traitement', { type: msg.type, name: e.name });
    send(ws, { type: 'error', message: 'Erreur interne' });
  }
}

/* ---------- HTTP statique ---------- */
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: https://*.giphy.com; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function handler(req, res) {
  const pathname = (req.url || '/').split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD' });
    return res.end();
  }
  const entry = Object.hasOwn(FILES, pathname) ? FILES[pathname] : null;
  if (!entry) {
    res.writeHead(404, SECURITY_HEADERS);
    return res.end('Not found');
  }
  fs.readFile(path.join(__dirname, entry[0]), (err, data) => {
    if (err) {
      log('error', 'Lecture statique impossible', { file: entry[0], code: err.code });
      res.writeHead(500, SECURITY_HEADERS);
      return res.end('Erreur');
    }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': entry[1] });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

/* ---------- Démarrage ---------- */
loadDb();
const tlsOptions = process.env.TLS_CERT && process.env.TLS_KEY
  ? { cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY), minVersion: 'TLSv1.2' }
  : null;
const server = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);
server.requestTimeout = 10000;

const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.wsPayload });

server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '').split('?')[0];
  const origin = req.headers.origin;
  let originOk = false;
  try {
    originOk = Boolean(origin) && (new URL(origin).host === req.headers.host || ALLOWED_ORIGINS.includes(origin));
  } catch (e) {
    originOk = false;
  }
  if (pathname !== '/ws' || !originOk || conns.size >= LIMITS.maxConnections) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.cid = String(nextCid++);
    ws.user = null;
    ws.page = 'home';
    ws.tokens = 80;
    ws.lastTick = Date.now();
    ws.win = {};
    ws.alive = true;
    conns.add(ws);
    const ip = req.socket.remoteAddress || 'unknown';
    const helloTimer = setTimeout(() => { if (!ws.user) ws.close(1008); }, 5000);
    ws.on('pong', () => { ws.alive = true; });
    ws.on('message', (raw) => { onMessage(ws, raw, ip); });
    ws.on('error', () => {});
    ws.on('close', () => {
      clearTimeout(helloTimer);
      conns.delete(ws);
      if (ws.user) broadcastPresence();
    });
  });
});

const heartbeat = setInterval(() => {
  for (const ws of conns) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 30000);

function shutdown() {
  clearInterval(heartbeat);
  persistNow();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  log('info', 'Serveur démarré', { url: `${tlsOptions ? 'https' : 'http'}://${HOST}:${PORT}`, gif: Boolean(process.env.GIPHY_API_KEY) });
});

module.exports = { server, shutdown }; // utilisé par les tests
