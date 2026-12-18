// Captures d'écran du README : monte un projet de démonstration (données fictives) dans Edge headless contre le Supabase local.
// Usage : npm run screenshots        (variable EDGE_PATH pour indiquer un autre navigateur Chromium)
// Résultat : docs/screenshots/*.png. Ce script n'est pas exécuté par `npm test`.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startLocalSupabase } from './local-supabase.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.join(here, '..', 'web');
const outDir = path.join(here, '..', 'docs', 'screenshots');
fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EDGE = [process.env.EDGE_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));
if (!EDGE) { console.log('Aucun navigateur Chromium trouvé (définissez EDGE_PATH)'); process.exit(1); }

const srv = await startLocalSupabase();

/* Site statique : web/ tel quel, sauf config.js (Supabase local) et la CSP (autorise 127.0.0.1). */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const site = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://x').pathname.replace(/^\/+/, '') || 'index.html';
  if (name === 'config.js') {
    res.writeHead(200, { 'Content-Type': MIME['.js'] });
    return res.end(`export const CONFIG = { supabaseUrl: ${JSON.stringify(srv.url)}, supabaseKey: ${JSON.stringify(srv.key)}, giphyKey: '' };`);
  }
  const file = path.join(webDir, name);
  if (!file.startsWith(webDir + path.sep) || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
  let body = fs.readFileSync(file);
  if (name === 'index.html') body = Buffer.from(body.toString('utf8').replace('connect-src ', 'connect-src http://127.0.0.1:* '));
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  res.end(body);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}/`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-shots-'));
const edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,960', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('Navigateur injoignable')), 20000);
  let buf = '';
  edge.stderr.on('data', (d) => { buf += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); resolve(m[1]); } });
});

class Cdp {
  constructor(url) { this.id = 0; this.cb = new Map(); this.ws = new WebSocket(url); this.ready = new Promise((r) => this.ws.addEventListener('open', r)); this.ws.addEventListener('message', (m) => this.onMsg(JSON.parse(m.data))); }
  onMsg(m) { if (m.id && this.cb.has(m.id)) { const { res, rej } = this.cb.get(m.id); this.cb.delete(m.id); if (m.error) rej(new Error(m.error.message)); else res(m.result); } }
  send(method, params = {}, sessionId) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); return new Promise((res, rej) => this.cb.set(id, { res, rej })); }
}
const cdp = new Cdp(wsUrl);
await cdp.ready;

const W = 1280; const H = 960;
async function person(name) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext');
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => cdp.send(m, p, sessionId);
  await s('Page.enable'); await s('Runtime.enable');
  await s('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  const P = {
    name,
    async goto(url) { await s('Page.navigate', { url }); await sleep(300); },
    async ev(expr) {
      const r = await s('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`${name}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    },
    async until(expr, label, ms = 25000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { try { if (await P.ev(expr)) return; } catch (e) { /* page en cours de chargement */ } await sleep(100); }
      throw new Error(`${name}: délai dépassé : ${label}\n${(await P.ev('document.body.innerText').catch(() => '')).slice(0, 500)}`);
    },
    click: (sel) => P.ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('introuvable: ' + ${JSON.stringify(sel)}); e.click(); return true; })()`),
    clickText: (txt) => P.ev(`(() => { const e = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(txt)} && !x.disabled); if (!e) throw new Error('bouton introuvable: ' + ${JSON.stringify(txt)}); e.click(); return true; })()`),
    type: (sel, v) => P.ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('introuvable: ' + ${JSON.stringify(sel)}); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`),
    openCard: (title) => P.ev(`(() => { const c = [...document.querySelectorAll('.kcard')].find((e) => e.textContent.includes(${JSON.stringify(title)})); if (!c) throw new Error('carte introuvable'); c.click(); return true; })()`),
    async viewport(width, height, mobile) {
      await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await s('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
      await sleep(400);
    },
    async shot(label) {
      await sleep(400);
      const r = await s('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(outDir, `${label}.png`), Buffer.from(r.data, 'base64'));
      console.log(`capture : ${label}.png`);
    },
  };
  return P;
}

const modal = '.overlay:not([hidden]) .modal';
const iso = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/* Crée une tâche par l'interface ; `who` = indices des membres affectés (0 = propriétaire). */
async function addTask(P, t) {
  await P.clickText('+ Nouvelle tâche');
  await P.until(`document.querySelector('${modal} input[type=text]')`, 'formulaire de tâche');
  await P.ev(`(() => { const m = document.querySelector('${modal}');
    const fire = (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); };
    fire(m.querySelector('input[type=text]'), ${JSON.stringify(t.title)});
    fire(m.querySelector('textarea'), ${JSON.stringify(t.desc || '')});
    const sel = m.querySelectorAll('select'); fire(sel[0], ${JSON.stringify(t.category)}); fire(sel[1], ${JSON.stringify(t.status)});
    const dt = m.querySelectorAll('input[type=date]'); fire(dt[0], ${JSON.stringify(t.start || '')}); fire(dt[1], ${JSON.stringify(t.due || '')});
    const cb = m.querySelectorAll('.checks input[type=checkbox]'); for (const i of ${JSON.stringify(t.who || [])}) cb[i].click();
    return true; })()`);
  await P.clickText('Enregistrer');
  await P.until(`[...document.querySelectorAll('.kcard .title')].some((e) => e.textContent === ${JSON.stringify(t.title)})`, `tâche « ${t.title} » créée`);
}

let code = 0;
try {
  const A = await person('A');
  const B = await person('B');

  /* --- 1. A crée le projet avec l'assistant --- */
  await A.goto(SITE);
  await A.until(`document.getElementById('save-status').textContent.includes('Enregistré') && document.querySelector('.pcard-new')`, 'accueil prêt');
  await A.click('#btn-new');
  await A.until(`document.querySelector('${modal} input[type=text]')`, 'assistant de création');
  await A.ev(`(() => { const m = document.querySelector('${modal}');
    const set = (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); };
    set(m.querySelector('input[type=text]'), 'Lancement de l’application mobile');
    const ta = m.querySelectorAll('textarea');
    set(ta[0], 'Application de suivi de commandes pour les clients de la boutique, publiée sur iOS et Android dans quatre semaines.');
    set(ta[1], 'Publier la version 1.0 sur les deux stores\\nValider le parcours d’inscription avec de vrais utilisateurs\\nAtteindre 99 % de sessions sans plantage');
    set(ta[2], 'Suivi de commande, notifications, mode hors ligne');
    set(ta[3], 'Paiement dans l’application, version tablette');
    set(ta[4], 'Note moyenne supérieure à 4,3 sur les stores un mois après la sortie');
    set(m.querySelector('select'), 'haute');
    const dt = m.querySelectorAll('input[type=date]'); set(dt[0], ${JSON.stringify(iso(-14))}); set(dt[1], ${JSON.stringify(iso(28))});
    return true; })()`);
  await A.shot('01-creation-projet');
  await A.click(`${modal} .modal-actions .btn-primary`);
  await A.until(`document.querySelector('${modal} h3')`, 'étape de validation');
  await A.ev(`(() => { const c = document.querySelector('${modal} input[type=checkbox]'); if (c && c.checked) c.click(); return true; })()`);   // pas de tâches générées : on les crée à la main
  await A.clickText('Créer le projet');
  await A.until(`document.querySelector('#btn-gen-invite') && !document.querySelector('#btn-gen-invite').disabled`, 'projet créé');

  /* --- 2. Invitation, B rejoint --- */
  await A.click('#btn-gen-invite');
  await A.until(`document.getElementById('invite-url')`, 'lien généré');
  const link = await A.ev(`document.getElementById('invite-url').value`);
  await B.goto(link);
  await B.until(`document.getElementById('btn-join') && !document.getElementById('btn-join').disabled`, 'page de jonction');
  await B.click('#btn-join');
  await B.until(`document.querySelector('.pv-head h1')`, 'B dans le projet');
  await A.until(`document.querySelectorAll('.member-row').length >= 2`, 'B visible dans l’équipe chez A', 30000);
  await A.click('#btn-gen-invite');
  await A.until(`document.getElementById('invite-url') && document.getElementById('invite-url').value !== ${JSON.stringify(link)}`, 'second lien');
  await A.shot('02-equipe-invitation');

  /* --- 3. Tâches --- */
  await A.clickText('Tâches');
  await A.until(`document.querySelector('.column')`, 'tableau');
  const tasks = [
    { title: 'Maquettes des écrans principaux', desc: 'Accueil, suivi de commande, profil.', category: 'conception', status: 'done', start: iso(-14), due: iso(-7), who: [0] },
    { title: 'Parcours d’inscription validé avec 5 utilisateurs', category: 'conception', status: 'done', start: iso(-10), due: iso(-4), who: [1] },
    { title: 'Écran de connexion et sécurité', desc: 'Connexion par e-mail, biométrie, verrouillage après inactivité.', category: 'developpement', status: 'doing', start: iso(-5), due: iso(3), who: [0] },
    { title: 'Synchronisation hors ligne', desc: 'Les commandes consultées restent lisibles sans réseau.', category: 'developpement', status: 'doing', start: iso(-3), due: iso(6), who: [1] },
    { title: 'Correctif des icônes iOS', category: 'developpement', status: 'doing', start: iso(-12), due: iso(-2), who: [0] },
    { title: 'Notifications push', category: 'developpement', status: 'todo', start: iso(2), due: iso(12), who: [1] },
    { title: 'Tableau de bord des statistiques', category: 'developpement', status: 'todo', start: iso(4), due: iso(14), who: [0] },
    { title: 'Rédiger la documentation utilisateur', category: 'developpement', status: 'todo' },
    { title: 'Plan de recette', category: 'tests', status: 'todo', start: iso(8), due: iso(16), who: [0] },
    { title: 'Tests sur trois modèles de téléphone', category: 'tests', status: 'todo', start: iso(14), due: iso(22), who: [1] },
  ];
  for (const t of tasks) await addTask(A, t);
  console.log('tâches créées');

  /* --- 4. Discussion --- */
  await A.click('.chat-head');
  await A.type('.chat-form input', 'Maquettes validées par le client, on peut attaquer l’intégration.');
  await A.clickText('Envoyer');
  await A.until(`document.querySelector('.chat-list')?.innerText.includes('Maquettes validées')`, 'message de A');
  await B.until(`document.querySelectorAll('.kcard').length >= ${tasks.length}`, 'B voit toutes les tâches', 30000);
  await B.click('.chat-head');
  await B.until(`document.querySelector('.chat-list')?.innerText.includes('Maquettes validées')`, 'message reçu par B', 30000);
  await B.type('.chat-form input', 'Parfait. Je m’occupe de la synchronisation hors ligne.');
  await B.clickText('Envoyer');
  await B.until(`document.querySelector('.chat-list')?.innerText.includes('synchronisation hors ligne')`, 'message de B');
  await A.until(`document.querySelector('.chat-list')?.innerText.includes('synchronisation hors ligne')`, 'réponse reçue par A', 30000);

  /* --- 5. Commentaire de A, blocage par B --- */
  await A.click('.chat-head');
  await A.openCard('Synchronisation hors ligne');
  await A.until(`document.querySelector('${modal} #btn-comment')`, 'commentaires chez A');
  await A.type(`${modal} textarea[aria-label="Nouveau commentaire"]`, 'Le schéma de l’API est dans le dossier partagé, à lire avant de commencer.');
  await A.click('#btn-comment');
  await A.until(`document.querySelector('${modal} .comment .chat-text')`, 'commentaire de A');
  await A.clickText('Annuler');
  await B.openCard('Synchronisation hors ligne');
  await B.until(`document.querySelector('${modal} .comment .chat-text')`, 'commentaire de A chez B', 30000);
  await B.type(`${modal} textarea[aria-label="Nouveau commentaire"]`, 'Bloquée : en attente de l’accès au serveur de préproduction.');
  await B.click('#comment-block');
  await B.click('#btn-comment');
  await B.until(`document.querySelector('${modal} .block-banner:not([hidden])')`, 'bandeau de blocage');
  await B.shot('05-commentaires-blocage');
  await B.clickText('Annuler');
  await A.until(`document.querySelector('.kcard.is-blocked')`, 'carte bloquée chez A', 30000);

  /* --- 6. Tableau, planning, assistant (vus par A) --- */
  await A.shot('03-tableau');
  await A.clickText('Planning');
  await A.until(`document.querySelector('.gantt')`, 'planning');
  await A.shot('04-planning');
  await A.clickText('Tâches');
  await A.until(`document.querySelector('#btn-ai')`, 'bouton Assistant');
  await A.click('#btn-ai');
  await A.until(`document.querySelector('${modal} .ai-task')`, 'suggestions');
  await A.shot('06-assistant');
  await A.clickText('Fermer');

  /* --- 7. Mobile --- */
  await A.viewport(375, 760, true);
  await A.until(`window.innerWidth === 375`, 'fenêtre mobile');
  await A.shot('08-mobile');
  await A.viewport(W, H, false);

  /* --- 8. Conflit : même champ modifié par A et B --- */
  const status = (P, v) => P.ev(`(() => { const s = document.querySelectorAll('${modal} select')[1]; s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await A.openCard('Notifications push');
  await A.until(`document.querySelector('${modal} select')`, 'tâche ouverte chez A');
  await B.openCard('Notifications push');
  await B.until(`document.querySelector('${modal} select')`, 'tâche ouverte chez B');
  await status(A, 'doing'); await status(B, 'done');
  await A.clickText('Enregistrer');
  await A.until(`document.getElementById('save-status').textContent.includes('Enregistré')`, 'A enregistré');
  await B.clickText('Enregistrer');
  await B.until(`!document.getElementById('conflict-banner').hidden`, 'conflit signalé');
  await B.clickText('Résoudre');
  await B.until(`document.querySelector('.conflict')`, 'comparaison affichée');
  await B.shot('07-conflit');

  console.log(`\nCaptures écrites dans ${outDir}`);
} catch (e) {
  console.error('ÉCHEC :', e);
  code = 1;
} finally {
  try { await cdp.send('Browser.close'); } catch (e) { /* déjà fermé */ }
  edge.kill();
  site.close();
  await srv.close();
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* verrou Windows : sans importance */ }
  process.exit(code);
}
