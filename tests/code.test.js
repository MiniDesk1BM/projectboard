'use strict';
// Test du mode « code d'accès partagé » (--access-code). Usage : node tests/code.test.js
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const root = path.join(__dirname, '..');
const PORT = 3928;
const BASE = `http://127.0.0.1:${PORT}`;
const CODE = 'code-de-test-0123456789';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-code-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const srv = spawn(process.execPath, ['server.js', '--access-code'], {
  cwd: root, stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, ACCESS_CODE: CODE },
});

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch (e) { /* pas prêt */ }
    await sleep(200);
  }
  throw new Error('serveur non démarré');
}

const login = (code, origin = BASE, ip) => fetch(`${BASE}/login`, {
  method: 'POST', redirect: 'manual',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(origin ? { Origin: origin } : {}), ...(ip ? { 'CF-Connecting-IP': ip } : {}) },
  body: new URLSearchParams({ code }),
});
const sessionCookie = (r) => (r.headers.getSetCookie().find((c) => c.startsWith('__Host-pb_session=')) || '').split(';')[0];

function ws(cookie, origin = BASE) {
  const w = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) } });
  const inbox = [];
  w.on('message', (d) => inbox.push(JSON.parse(d)));
  return { w, inbox, open: () => new Promise((res, rej) => { w.on('open', res); w.on('error', rej); }), done: new Promise((res) => { w.on('close', res); w.on('error', () => res('error')); }) };
}

(async () => {
  await waitReady();

  // Sans session : redirection vers /login, pas de ressources, pas de WebSocket
  let r = await fetch(`${BASE}/`, { redirect: 'manual' });
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/login');
  assert.equal((await fetch(`${BASE}/app.js`)).status, 401);
  const anon = ws(null); await anon.open();
  assert.equal(await anon.done, 4001);
  r = await fetch(`${BASE}/login`);
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes('type="password"'));
  console.log('ok  sans session : /login affiche le formulaire, ressources et WebSocket refusées');

  // Mauvais code, absence d'origine, origine étrangère
  assert.equal((await login('mauvais')).status, 403);
  assert.equal((await login(CODE, null)).status, 403, 'origine absente');
  assert.equal((await login(CODE, 'https://evil.example')).status, 403, 'origine étrangère');
  assert.equal((await login('')).status, 403);
  console.log('ok  refusé : mauvais code, origine absente ou étrangère');

  // Bon code
  r = await login(CODE);
  assert.equal(r.status, 302);
  const set = r.headers.getSetCookie().find((c) => c.startsWith('__Host-pb_session='));
  assert.ok(/HttpOnly/i.test(set) && /Secure/i.test(set) && /SameSite=Lax/i.test(set) && /Path=\//.test(set) && !/Domain=/i.test(set));
  const sess = sessionCookie(r);
  assert.equal((await fetch(`${BASE}/app.js`, { headers: { Cookie: sess } })).status, 200);
  const a = ws(sess); await a.open();
  a.w.send(JSON.stringify({ type: 'hello', page: 'home' }));
  await sleep(400);
  const welcome = a.inbox.find((m) => m.type === 'welcome');
  assert.ok(welcome && welcome.me.pseudo && welcome.me.icon && welcome.auth === 'code');
  console.log('ok  bon code : session HttpOnly/Secure, identité attribuée :', welcome.me.icon, welcome.me.pseudo);

  // Deux connexions = deux identités ; cookie forgé et WebSocket d'origine étrangère refusés
  const r2 = await login(CODE);
  const b = ws(sessionCookie(r2)); await b.open();
  b.w.send(JSON.stringify({ type: 'hello', page: 'home' }));
  await sleep(400);
  assert.notEqual(b.inbox.find((m) => m.type === 'welcome').me.id, welcome.me.id);
  const forged = ws('__Host-pb_session=' + 'a'.repeat(64)); await forged.open();
  assert.equal(await forged.done, 4001);
  const foreign = ws(sess, 'https://evil.example');
  assert.equal(await foreign.done, 'error');
  console.log('ok  identités distinctes ; cookie forgé et origine étrangère refusés');

  // Déconnexion
  assert.equal((await fetch(`${BASE}/logout`, { method: 'POST', headers: { Origin: 'https://evil.example', Cookie: sess } })).status, 403);
  assert.equal((await fetch(`${BASE}/logout`, { method: 'POST', headers: { Origin: BASE, Cookie: sess } })).status, 204);
  assert.equal((await fetch(`${BASE}/app.js`, { headers: { Cookie: sess } })).status, 401);
  console.log('ok  déconnexion : refusée depuis une origine étrangère, sinon session détruite');

  // Base : ni code d'accès ni jeton de session en clair
  await sleep(600);
  const raw = fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8');
  assert.ok(!raw.includes(CODE) && !raw.includes(sess.split('=')[1]));
  console.log('ok  base de données : ni code ni jeton de session en clair');

  // Limite d'essais : 5 échecs par IP, puis blocage même avec le bon code (IP via CF-Connecting-IP non crue sans TRUST_CLOUDFLARE)
  let blocked = 0;
  for (let i = 0; i < 8; i++) if ((await login('faux' + i, BASE, '203.0.113.' + i)).status === 429) blocked++;
  assert.ok(blocked >= 1, 'blocage après trop d’essais');
  assert.equal((await login(CODE)).status, 429, 'bon code refusé pendant le blocage');
  console.log('ok  limite d’essais : blocage après 5 échecs (en-tête CF-Connecting-IP ignoré sans confiance explicite)');
})().then(() => { srv.kill(); console.log('\nTOUS LES TESTS CODE D’ACCÈS OK'); process.exit(0); })
  .catch((e) => { srv.kill(); console.error('ÉCHEC :', e); process.exit(1); });
