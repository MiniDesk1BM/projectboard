// Test d'interface : Edge headless (protocole CDP) contre le Supabase local. Deux « personnes » = deux contextes de navigateur isolés.
// Usage : node tests/ui.test.mjs        (variable EDGE_PATH pour indiquer un autre navigateur Chromium)
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startLocalSupabase } from './local-supabase.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.join(here, '..', 'web');
const shotDir = path.join(here, '..', '.bob', 'tmp', 'ui');
fs.mkdirSync(shotDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EDGE = [process.env.EDGE_PATH, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find((p) => p && fs.existsSync(p));
if (!EDGE) { console.log('SKIP : aucun navigateur Chromium trouvé (définissez EDGE_PATH)'); process.exit(0); }

const srv = await startLocalSupabase();

/* Site statique de test : web/ tel quel, sauf config.js (pointé vers le Supabase local) et la CSP (autorise 127.0.0.1). */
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

/* Navigateur */
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ui-'));
const edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1280,900', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('Navigateur injoignable')), 20000);
  let buf = '';
  edge.stderr.on('data', (d) => { buf += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); resolve(m[1]); } });
});

class Cdp {
  constructor(url) { this.id = 0; this.cb = new Map(); this.ev = []; this.ws = new WebSocket(url); this.ready = new Promise((r) => this.ws.addEventListener('open', r)); this.ws.addEventListener('message', (m) => this.onMsg(JSON.parse(m.data))); }
  onMsg(m) { if (m.id && this.cb.has(m.id)) { const { res, rej } = this.cb.get(m.id); this.cb.delete(m.id); if (m.error) rej(new Error(m.error.message)); else res(m.result); } else if (m.method) for (const f of this.ev) f(m); }
  send(method, params = {}, sessionId) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); return new Promise((res, rej) => this.cb.set(id, { res, rej })); }
}
const cdp = new Cdp(wsUrl);
await cdp.ready;

const problems = [];   // erreurs JS / violations CSP / erreurs réseau inattendues
async function person(name) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext');
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => cdp.send(m, p, sessionId);
  await s('Page.enable'); await s('Runtime.enable'); await s('Log.enable');
  await s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  cdp.ev.push((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') problems.push(`${name}: exception ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`);
    if (m.method === 'Log.entryAdded' && ['error', 'warning'].includes(m.params.entry.level) && !/status of (4\d\d|5\d\d)|ERR_EMPTY_RESPONSE/.test(m.params.entry.text)) problems.push(`${name}: ${m.params.entry.text} ${m.params.entry.url || ''}`);
  });
  const P = {
    name,
    async goto(url) { await s('Page.navigate', { url }); await sleep(300); },
    async ev(expr) {
      const r = await s('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`${name}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    },
    async until(expr, label, ms = 12000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { try { if (await P.ev(expr)) return; } catch (e) { /* page en cours de chargement */ } await sleep(80); }
      await P.shot(`echec-${name}`);
      throw new Error(`${name}: délai dépassé : ${label}\n${(await P.ev('document.body.innerText').catch(() => '')).slice(0, 600)}`);
    },
    click: (sel) => P.ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('introuvable: ' + ${JSON.stringify(sel)}); e.click(); return true; })()`),
    clickText: (txt, scope = 'button') => P.ev(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(scope)})].find((x) => x.textContent.trim() === ${JSON.stringify(txt)} && !x.disabled); if (!e) throw new Error('bouton introuvable: ' + ${JSON.stringify(txt)}); e.click(); return true; })()`),
    type: (sel, v) => P.ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('introuvable: ' + ${JSON.stringify(sel)}); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`),
    text: () => P.ev('document.body.innerText'),
    /** Vraie frappe (geste utilisateur) : { Tab: 9, Escape: 27 }. */
    async press(key, shift = false) {
      const code = { Tab: 9, Escape: 27 }[key];
      const p = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: shift ? 8 : 0 };
      await s('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...p });
      await s('Input.dispatchKeyEvent', { type: 'keyUp', ...p });
    },
    async viewport(width, height, mobile) {
      await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
      await s('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });   // écran tactile : (pointer: coarse)
    },
    async shot(label) {
      const r = await s('Page.captureScreenshot', { format: 'png' });
      const f = path.join(shotDir, `${label}.png`);
      fs.writeFileSync(f, Buffer.from(r.data, 'base64'));
      return f;
    },
  };
  return P;
}
const modal = '.overlay:not([hidden]) .modal';

let code = 0;
try {
  const A = await person('A');
  const B = await person('B');
  const C = await person('C');

  /* --- A : crée un projet --- */
  await A.goto(SITE);
  await A.until(`document.getElementById('save-status').textContent.includes('Enregistré') && document.querySelector('.pcard-new')`, 'accueil prêt');
  assert.match(await A.text(), /Aucun projet pour le moment/);
  await A.click('#btn-new');
  await A.until(`document.querySelector('${modal} input[type=text]')`, 'assistant ouvert');
  await A.click(`${modal} .modal-actions .btn-primary`);                              // nom vide : refusé
  assert.match(await A.text(), /nom du projet est obligatoire/);
  await A.ev(`(() => { const m = document.querySelector('${modal}'); const set = (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); };
    set(m.querySelector('input[type=text]'), 'Refonte du site'); const ta = m.querySelectorAll('textarea'); set(ta[0], 'Description <b>non interprétée</b>'); set(ta[1], 'Maquettes\\nIntégration'); return true; })()`);
  await A.shot('1-assistant');
  await A.click(`${modal} .modal-actions .btn-primary`);
  await A.until(`document.querySelector('${modal} h3')`, 'étape de validation');
  await A.clickText('Créer le projet');
  await A.until(`document.querySelector('#btn-gen-invite')`, 'onglet Équipe affiché');
  await A.until(`!document.querySelector('#btn-gen-invite').disabled`, 'projet enregistré');
  console.log('ok  A : projet créé, onglet Équipe affiché');

  /* --- A : génère un lien --- */
  await A.click('#btn-gen-invite');
  await A.until(`document.getElementById('invite-url')`, 'lien généré');
  const link = await A.ev(`document.getElementById('invite-url').value`);
  assert.match(link, /#\/join\/[0-9a-f]{64}$/);
  await A.shot('2-lien-invitation');
  console.log('ok  A : lien d\'invitation généré (jeton de 64 caractères dans le fragment d\'URL)');

  /* --- B : ouvre le lien --- */
  await B.goto(link);
  await B.until(`document.getElementById('btn-join') && !document.getElementById('btn-join').disabled`, 'page de jonction');
  assert.match(await B.text(), /ne fonctionne qu’une seule fois/);
  await B.shot('3-page-jonction');
  await B.click('#btn-join');
  await B.until(`document.querySelector('.pv-head h1')?.textContent === 'Refonte du site'`, 'B dans le projet');
  assert.ok(!(await B.ev('location.hash')), 'le jeton est retiré de l\'URL après usage');
  console.log('ok  B : rejoint le projet avec le lien, jeton retiré de l\'URL');

  /* --- C : le même lien ne marche plus --- */
  await C.goto(link);
  await C.until(`document.getElementById('btn-join') && !document.getElementById('btn-join').disabled`, 'page de jonction C');
  await C.click('#btn-join');
  await C.until(`document.querySelector('.join .error')`, 'refus affiché');
  assert.match(await C.ev(`document.querySelector('.join .error').textContent`), /invalide, expirée ou déjà utilisée/);
  await C.shot('4-lien-deja-utilise');
  console.log('ok  C : le même lien est refusé (usage unique)');

  /* --- Échappement du texte utilisateur --- */
  await B.clickText('Définition');
  await B.until(`document.querySelector('.panel textarea')`, 'définition visible');
  const desc = await B.ev(`document.querySelector('.panel textarea').value`);
  assert.equal(desc, 'Description <b>non interprétée</b>');
  assert.equal(await B.ev(`document.querySelectorAll('.panel b').length`), 0);
  assert.equal(await B.ev(`document.querySelector('.panel input[type=text]').disabled`), true, 'lecture seule pour un non-propriétaire');
  console.log('ok  texte non interprété comme HTML ; définition en lecture seule pour B');

  /* --- B crée une tâche, A la voit (sans recharger) --- */
  await B.clickText('Tâches');
  await B.until(`document.querySelector('.column')`, 'tableau');
  await B.clickText('+ Nouvelle tâche');
  await B.until(`document.querySelector('${modal} input[type=text]')`, 'formulaire tâche');
  await B.type(`${modal} input[type=text]`, 'Tâche de B');
  await B.clickText('Enregistrer');
  await B.until(`[...document.querySelectorAll('.kcard .title')].some((e) => e.textContent === 'Tâche de B')`, 'tâche visible chez B');
  await A.clickText('Tâches');
  await A.until(`[...document.querySelectorAll('.kcard .title')].some((e) => e.textContent === 'Tâche de B')`, 'tâche de B visible chez A', 20000);
  await A.shot('5-tableau-A');
  console.log('ok  tâche créée par B visible chez A à la synchronisation suivante');

  /* --- Modification simultanée du même champ : conflit proposé --- */
  const openTaskOf = (P) => P.ev(`(() => { [...document.querySelectorAll('.kcard')].find((e) => e.textContent.includes('Tâche de B')).click(); return true; })()`);
  await openTaskOf(A); await A.until(`document.querySelector('${modal} select')`, 'tâche ouverte chez A');
  await openTaskOf(B); await B.until(`document.querySelector('${modal} select')`, 'tâche ouverte chez B');
  const setStatus = (P, v) => P.ev(`(() => { const s = document.querySelectorAll('${modal} select')[1]; s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await setStatus(A, 'done'); await setStatus(B, 'doing');
  await A.clickText('Enregistrer');
  await A.until(`document.getElementById('save-status').textContent.includes('Enregistré')`, 'A enregistré');
  await B.clickText('Enregistrer');
  await B.until(`!document.getElementById('conflict-banner').hidden`, 'conflit signalé chez B');
  await B.clickText('Résoudre');
  await B.until(`document.querySelector('.conflict')`, 'comparaison affichée');
  const cmp = await B.ev(`document.querySelector('.conflict').innerText`);
  assert.match(cmp, /Fait/); assert.match(cmp, /En cours/);
  await B.shot('6-conflit');
  await B.clickText('Garder celle de l’autre');
  await B.until(`document.getElementById('conflict-banner').hidden`, 'conflit résolu');
  await B.until(`document.querySelector('.column.st-done .kcard')`, 'la tâche est « Fait » chez B');
  console.log('ok  même champ modifié des deux côtés : conflit présenté, résolu par « garder celle de l\'autre »');

  /* --- Hors ligne : modification gardée puis envoyée --- */
  srv.faults.offline = true;
  await A.until(`(() => { const c = document.querySelector('.column.st-done .kcard'); return Boolean(c); })()`, 'carte chez A');
  await A.ev(`(() => { [...document.querySelectorAll('.kcard')].find((e) => e.textContent.includes('Tâche de B')).click(); return true; })()`);
  await A.until(`document.querySelector('${modal} input[type=text]')`, 'tâche ouverte');
  await A.type(`${modal} input[type=text]`, 'Renommée hors ligne');
  await A.clickText('Enregistrer');
  await A.until(`document.getElementById('save-status').textContent.includes('Hors ligne')`, 'état hors ligne', 20000);
  assert.match(await A.text(), /Renommée hors ligne/);
  await A.shot('7-hors-ligne');
  srv.faults.offline = false;
  await A.until(`document.getElementById('save-status').textContent.includes('Enregistré')`, 'retour en ligne', 45000);
  await B.until(`[...document.querySelectorAll('.kcard .title')].some((e) => e.textContent === 'Renommée hors ligne')`, 'B reçoit la modification', 20000);
  console.log('ok  hors-ligne : « Hors ligne » affiché, modification conservée puis enregistrée au retour du réseau');

  /* --- Discussion par projet --- */
  await A.click('.chat-head');
  await A.type('.chat-form input', 'Bonjour depuis A');
  await A.clickText('Envoyer');
  await A.until(`document.querySelector('.chat-list')?.innerText.includes('Bonjour depuis A')`, 'message chez A');
  await B.until(`(() => { const b = document.querySelector('.chat-head .badge'); return b && !b.hidden && b.textContent === '1'; })()`, 'pastille « 1 » chez B', 20000);
  assert.equal(await A.ev(`document.querySelector('.chat-head .badge').hidden`), true, "l'auteur ne doit pas avoir de pastille");
  await B.click('.chat-head');
  await B.until(`document.querySelector('.chat-list')?.innerText.includes('Bonjour depuis A')`, 'message chez B', 20000);
  await B.until(`document.querySelector('.chat-head .badge').hidden`, 'pastille effacée à l’ouverture');
  console.log('ok  discussion du projet : message reçu par B, pastille affichée puis effacée à l’ouverture');

  /* --- Planning --- */
  await A.clickText('Planning');
  await A.until(`document.querySelector('.gantt')`, 'planning');
  await A.shot('8-planning');

  /* --- Assistant : calcul local, conseils, tâches proposées à cocher, AUCUNE requête réseau --- */
  await A.clickText('Tâches');
  await A.until(`document.querySelector('#btn-ai')`, 'bouton Assistant');
  const net = () => A.ev(`performance.getEntriesByType('resource').length`);
  const rpcBefore = srv.stats.rpc;
  const netBefore = await net();
  await A.click('#btn-ai');
  await A.until(`document.querySelector('${modal} .ai-task')`, 'suggestions affichées');
  const aiText = await A.ev(`document.querySelector('${modal}').innerText`);
  assert.match(aiText, /aucune donnée du projet n'est envoyée/);
  assert.match(aiText, /Conseils/);
  assert.match(aiText, /Tâches proposées/);
  assert.doesNotMatch(aiText, /Maquettes|Intégration/, 'les objectifs déjà couverts par une tâche ne sont pas reproposés');
  assert.equal(await net(), netBefore, 'aucune requête réseau pendant l\'analyse');
  assert.equal(srv.stats.rpc, rpcBefore, 'aucun appel serveur pendant l\'analyse');
  await A.shot('10-assistant');
  const proposed = await A.ev(`[...document.querySelectorAll('${modal} .ai-task strong')].map((e) => e.textContent)`);
  assert.ok(proposed.length >= 1);
  await A.click('#btn-ai-create');
  await A.until(`[...document.querySelectorAll('.kcard .title')].some((e) => e.textContent === ${JSON.stringify(proposed[0])})`, 'tâche proposée créée');
  assert.equal(await A.ev(`document.querySelector('${modal}') === null`), true, 'fenêtre fermée');
  console.log('ok  assistant : conseils et tâches proposées calculés localement (aucune requête réseau), création des tâches cochées');

  /* --- Commentaires de tâche : A commente (texte brut), B le lit et répond --- */
  await A.click(`.kcard[data-task]`);
  await A.until(`document.querySelector('${modal} #btn-comment')`, 'section commentaires chez A');
  await A.until(`document.querySelector('${modal} .comments .hint')?.textContent === 'Aucun commentaire.'`, 'liste vide au départ');
  await A.type(`${modal} textarea[aria-label="Nouveau commentaire"]`, 'Voir <b>le brief</b> avant de commencer');
  await A.click('#btn-comment');
  await A.until(`document.querySelector('${modal} .comment .chat-text')`, 'commentaire affiché chez A');
  assert.equal(await A.ev(`document.querySelector('${modal} .comment .chat-text').textContent`), 'Voir <b>le brief</b> avant de commencer');
  assert.equal(await A.ev(`document.querySelectorAll('${modal} .comments b').length`), 0, 'le HTML d\'un commentaire n\'est jamais interprété');
  assert.equal(await A.ev(`document.querySelector('${modal} textarea[aria-label="Nouveau commentaire"]').value`), '', 'zone de saisie vidée');
  await A.shot('11-commentaires');
  const cardTitle = await A.ev(`document.querySelector('${modal} input[type=text]').value`);
  await A.clickText('Annuler');
  await B.ev(`(() => { [...document.querySelectorAll('.kcard')].find((e) => e.querySelector('.title').textContent === ${JSON.stringify(cardTitle)}).click(); return true; })()`);
  await B.until(`document.querySelector('${modal} .comment .chat-text')`, 'commentaire de A visible chez B', 20000);
  assert.match(await B.ev(`document.querySelector('${modal} .comment').innerText`), /Voir <b>le brief<\/b> avant de commencer/);
  await B.type(`${modal} textarea[aria-label="Nouveau commentaire"]`, 'Reçu');
  await B.click('#btn-comment');
  await B.until(`document.querySelectorAll('${modal} .comment').length === 2`, 'réponse de B affichée');
  console.log('ok  commentaires de tâche : ajout, texte brut (HTML non interprété), lisibles et remplissables par l\'autre membre');

  /* --- Modification et suppression (auteur seulement), blocage et déblocage --- */
  assert.equal(await B.ev(`document.querySelectorAll('${modal} .c-edit').length`), 1, 'B ne peut modifier que son propre commentaire');
  assert.equal(await B.ev(`document.querySelectorAll('${modal} .c-del').length`), 1, 'B ne peut supprimer que son propre commentaire');
  await B.click(`${modal} .c-edit`);
  await B.type(`${modal} .c-input`, 'Reçu, merci');
  await B.click(`${modal} .c-save`);
  await B.until(`[...document.querySelectorAll('${modal} .comment')].some((e) => e.querySelector('.chat-text').textContent === 'Reçu, merci' && e.textContent.includes('modifié'))`, 'commentaire modifié, avec la mention « modifié »');
  await B.type(`${modal} textarea[aria-label="Nouveau commentaire"]`, 'Bloquée : en attente du <i>client</i>');
  await B.click('#comment-block');
  await B.click('#btn-comment');
  await B.until(`document.querySelector('${modal} .block-banner:not([hidden])')`, 'bandeau de blocage affiché chez B');
  assert.match(await B.ev(`document.querySelector('${modal} .block-banner').innerText`), /en attente du <i>client<\/i>/);
  assert.equal(await B.ev(`document.querySelectorAll('${modal} .block-banner i').length`), 0, 'motif affiché en texte brut');
  await B.shot('12-blocage');
  await B.clickText('Annuler');
  await A.until(`document.querySelector('.kcard.is-blocked .chip-blocked')`, 'carte « Bloquée » chez A à la synchronisation suivante', 20000);
  assert.equal(await A.ev(`document.querySelectorAll('.kcard.is-blocked').length`), 1);
  await A.click('.kcard.is-blocked');
  await A.until(`document.querySelector('${modal} .block-banner:not([hidden])')`, 'bandeau de blocage chez A');
  assert.equal(await A.ev(`document.querySelectorAll('${modal} .c-edit').length`), 1, 'A ne peut modifier que son propre commentaire');
  await A.click(`${modal} #btn-unblock`);
  await A.until(`document.querySelector('${modal} .block-banner').hidden === true`, 'tâche débloquée');
  await A.clickText('Annuler');
  await A.until(`document.querySelectorAll('.kcard.is-blocked').length === 0`, 'carte débloquée chez A');
  await B.ev(`window.confirm = () => true`);
  await B.ev(`(() => { [...document.querySelectorAll('.kcard')].find((e) => e.querySelector('.title').textContent === ${JSON.stringify(cardTitle)}).click(); return true; })()`);
  await B.until(`document.querySelectorAll('${modal} .comment').length === 3`, 'trois commentaires chez B');
  await B.until(`document.querySelectorAll('${modal} .block-banner:not([hidden])').length === 0`, 'plus de blocage chez B');
  assert.equal(await B.ev(`document.querySelectorAll('${modal} .comment .chip-blocked').length`), 1, 'le commentaire de blocage reste dans l\'historique, marqué « levé »');
  await B.click(`${modal} .c-del`);
  await B.until(`document.querySelectorAll('${modal} .comment').length === 2`, 'un commentaire supprimé');
  await B.clickText('Annuler');
  console.log('ok  commentaires : modification et suppression par l\'auteur, blocage avec motif visible chez l\'autre membre, déblocage');



  /* --- Recherche, « Mes tâches », retard, export --- */
  await A.clickText('Tâches');
  await A.until(`document.querySelector('.fsearch')`, 'tableau chez A');
  const cards = () => A.ev(`document.querySelectorAll('.kcard').length`);
  const before = await cards();
  await A.type('.fsearch', 'zzz-introuvable');
  assert.equal(await cards(), 0, 'la recherche masque les tâches sans correspondance');
  await A.type('.fsearch', 'HORS LIGNE');
  assert.equal(await cards(), 1, 'la recherche ignore la casse et trouve le titre');
  await A.type('.fsearch', '');
  assert.equal(await cards(), before);
  await A.clickText('+ Nouvelle tâche');
  await A.until(`document.querySelector('${modal} input[type=text]')`, 'formulaire tâche chez A');
  await A.type(`${modal} input[type=text]`, 'Tâche en retard');
  await A.ev(`(() => { document.querySelectorAll('${modal} input[type=date]')[1].value = '2020-01-01'; document.querySelector('${modal} .checks input[type=checkbox]').click(); return true; })()`);
  await A.clickText('Enregistrer');
  await A.until(`[...document.querySelectorAll('.kcard .title')].some((e) => e.textContent === 'Tâche en retard')`, 'tâche en retard créée');
  assert.match(await A.ev(`document.querySelector('.prog-detail .overdue')?.textContent || ''`), /1 en retard/);
  await A.click('#f-mine');
  await A.until(`document.querySelector('#f-mine').getAttribute('aria-pressed') === 'true'`, 'filtre « Mes tâches » actif');
  const mine = await A.ev(`[...document.querySelectorAll('.kcard .title')].map((e) => e.textContent)`);
  assert.ok(mine.every((t) => t === 'Tâche en retard') && mine.length >= 1, `« Mes tâches » ne garde que les tâches affectées à soi : ${mine}`);
  await A.click('#f-mine');
  await A.until(`document.querySelectorAll('.kcard').length > 1`, 'filtre désactivé');
  await A.shot('9-filtres');
  await A.ev(`(() => { window.__blob = null; const o = URL.createObjectURL.bind(URL); URL.createObjectURL = (b) => { window.__blob = b; return o(b); };
    HTMLAnchorElement.prototype.click = function () { window.__download = this.download; }; return true; })()`);
  await A.clickText('Exporter');
  const exported = JSON.parse(await A.ev(`window.__blob.text()`));
  assert.equal(exported.project.name, 'Refonte du site');
  assert.ok(exported.tasks.some((t) => t.title === 'Tâche en retard' && t.due === '2020-01-01' && t.assignees.length === 1));
  assert.ok(exported.members.length === 2);
  assert.match(await A.ev(`window.__download`), /^refonte-du-site-\d{4}-\d{2}-\d{2}\.json$/);
  console.log('ok  recherche, filtre « Mes tâches », compteur de retard, export JSON du projet');

  /* --- Mobile (375 px) : pas de défilement horizontal, cibles tactiles de 44 px, fenêtre plein écran, focus piégé, champs étiquetés --- */
  await A.viewport(375, 740, true);
  await A.until(`window.innerWidth === 375`, 'fenêtre mobile');
  const overflow = () => A.ev(`document.documentElement.scrollWidth - window.innerWidth`);
  assert.ok(await overflow() <= 0, `aucun défilement horizontal de la page sur le tableau (débord : ${await overflow()} px)`);
  assert.equal(await A.ev(`getComputedStyle(document.querySelector('.board')).gridTemplateColumns.split(' ').length`), 1, 'colonnes empilées');
  const small = await A.ev(`[...document.querySelectorAll('button:not([hidden]), .kcard, input, select')].filter((e) => e.offsetParent !== null && e.getBoundingClientRect().height < 43).map((e) => e.className || e.tagName)`);
  assert.deepEqual(small, [], `cibles tactiles de moins de 44 px : ${small}`);
  assert.equal(await A.ev(`document.querySelectorAll('.kcard[aria-label][role=button]').length === document.querySelectorAll('.kcard').length`), true, 'chaque carte a un nom accessible');
  assert.equal(await A.ev(`document.querySelectorAll('.column h2').length`), 3, 'colonnes titrées');
  assert.equal(await A.ev(`document.querySelectorAll('.tab[aria-current=page]').length`), 1, 'onglet courant annoncé');
  assert.equal(await A.ev(`document.querySelector('.pname') ? getComputedStyle(document.querySelector('.pname')).width : '1px'`), '1px', 'pseudos de présence masqués visuellement mais conservés');
  await A.shot('13-mobile-tableau');
  await A.ev(`(() => { const e = document.querySelector('.kcard'); e.focus(); e.click(); return true; })()`);   // comme un utilisateur : la carte a le focus quand on l'active
  await A.until(`document.querySelector('${modal}')`, 'fenêtre de tâche mobile');
  assert.equal(await A.ev(`Math.round(document.querySelector('${modal}').getBoundingClientRect().width)`), 375, 'fenêtre plein écran');
  assert.equal(await A.ev(`document.querySelector('${modal}').getAttribute('aria-labelledby')`), 'modal-title', 'fenêtre nommée par son titre');
  assert.equal(await A.ev(`document.activeElement === document.querySelector('${modal}')`), true, 'le focus est dans la fenêtre, sans ouvrir le clavier');
  assert.equal(await A.ev(`[...document.querySelectorAll('${modal} input[type=text], ${modal} textarea:not([aria-label]), ${modal} select, ${modal} input[type=date]')].every((e) => e.labels && e.labels.length === 1)`), true, 'chaque champ a une étiquette liée');
  assert.equal(await A.ev(`(() => { const b = document.querySelector('${modal} > .modal-actions'); const r = b.getBoundingClientRect(); return r.bottom <= window.innerHeight + 1; })()`), true, 'boutons d’action visibles sans défiler');
  assert.ok(await overflow() <= 0, 'aucun débord horizontal avec la fenêtre ouverte');
  await A.shot('14-mobile-tache');
  // Tab boucle dans la fenêtre : depuis le dernier élément on revient au premier, Maj+Tab fait l'inverse.
  await A.ev(`(() => { const items = [...document.querySelectorAll('${modal} a[href], ${modal} button:not([disabled]), ${modal} input:not([disabled]), ${modal} select:not([disabled]), ${modal} textarea:not([disabled])')].filter((x) => x.offsetParent !== null); window.__first = items[0]; window.__last = items[items.length - 1]; window.__last.focus(); return true; })()`);
  await A.press('Tab');
  assert.equal(await A.ev(`document.activeElement === window.__first`), true, 'Tab depuis le dernier élément revient au premier');
  await A.press('Tab', true);
  assert.equal(await A.ev(`document.activeElement === window.__last`), true, 'Maj+Tab depuis le premier élément va au dernier');
  await A.press('Escape');
  await A.until(`document.querySelector('.overlay').hidden`, 'Échap ferme la fenêtre');
  assert.equal(await A.ev(`document.activeElement && document.activeElement.classList.contains('kcard')`), true, 'le focus revient sur la carte qui a ouvert la fenêtre');
  await A.clickText('Planning');
  await A.until(`document.querySelector('.gantt')`, 'planning mobile');
  assert.ok(await overflow() <= 0, 'le planning défile dans son cadre, pas dans la page');
  assert.equal(await A.ev(`document.querySelector('.gantt-wrap').getAttribute('tabindex')`), '0', 'planning atteignable au clavier');
  assert.equal(await A.ev(`[...document.querySelectorAll('.g-bar')].every((b) => b.getAttribute('aria-label'))`), true, 'barres du planning nommées');
  await A.shot('15-mobile-planning');
  await A.clickText('Équipe');
  await A.until(`document.querySelector('.member-row')`, 'équipe mobile');
  assert.ok(await overflow() <= 0, 'équipe sans débord horizontal');
  await A.shot('16-mobile-equipe');
  if ((await A.ev(`document.querySelector('.chat-head').getAttribute('aria-expanded')`)) !== 'true') await A.click('.chat-head');   // déjà ouverte par un scénario précédent
  await A.until(`document.querySelector('.chat-body:not([hidden])')`, 'discussion ouverte');
  assert.ok(await overflow() <= 0, 'discussion sans débord horizontal');
  assert.equal(await A.ev(`document.querySelector('.chat-head').getAttribute('aria-expanded')`), 'true');
  await A.shot('17-mobile-discussion');
  await A.click('.chat-head');
  await A.viewport(1280, 900, false);
  await A.clickText('Tâches');
  console.log('ok  mobile 375 px : pas de débord, cibles de 44 px, fenêtre plein écran, focus piégé et restitué, champs étiquetés, planning accessible');


  /* --- Retrait du membre --- */
  await A.clickText('Équipe');
  await A.until(`[...document.querySelectorAll('.member-row .btn-danger')].length === 1`, 'bouton Retirer');
  await A.ev(`window.confirm = () => true`);
  await A.clickText('Retirer');
  await B.until(`document.querySelector('.home')`, 'B renvoyé à l\'accueil', 20000);
  console.log('ok  retrait de B : il perd l\'accès et revient à l\'accueil');

  assert.deepEqual(problems, [], `Erreurs navigateur :\n${problems.join('\n')}`);
  console.log('ok  aucune erreur JavaScript ni violation de Content-Security-Policy');
  console.log(`\nTOUS LES TESTS D'INTERFACE OK (captures : ${shotDir})`);
} catch (e) {
  console.error('ÉCHEC :', e);
  if (problems.length) console.error('Erreurs navigateur :\n' + problems.join('\n'));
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
