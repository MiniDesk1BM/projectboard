'use strict';
// Test d'intégration : lance le serveur sur un port de test avec une base temporaire et le sollicite via WebSocket.
// Usage : node tests/integration.test.js
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.join(__dirname, '..');
const WebSocket = require('ws');
const PORT = 3917;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-test-'));

const srv = spawn(process.execPath, ['server.js', '--dev-auth'], { cwd: root, env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir }, stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitReady() {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/healthz`)).ok) return; } catch (e) { /* pas encore prêt */ }
    await sleep(200);
  }
  throw new Error('serveur non démarré');
}

function client(origin = `http://127.0.0.1:${PORT}`) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Origin: origin } });
  const inbox = [];
  const waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    inbox.push(m);
    for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
  });
  return {
    ws, inbox,
    open: () => new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); }),
    send: (o) => ws.send(JSON.stringify(o)),
    wait: (pred, ms = 3000) => new Promise((res, rej) => {
      const hit = inbox.find(pred);
      if (hit) return res(hit);
      waiters.push({ pred, res });
      setTimeout(() => rej(new Error('timeout')), ms);
    }),
  };
}
const last = (c, type) => [...c.inbox].reverse().find((m) => m.type === type);

(async () => {
  await waitReady();
  const bad = client('http://evil.example');
  await assert.rejects(bad.open());
  console.log('ok  origine non autorisée refusée');

  const a = client(); await a.open(); a.send({ type: 'hello', page: 'home' });
  const wa = await a.wait((m) => m.type === 'welcome');
  assert.ok(wa.created && wa.token && wa.me.pseudo && wa.me.icon);
  console.log('ok  pseudo généré :', wa.me.icon, wa.me.pseudo);
  const b = client(); await b.open(); b.send({ type: 'hello', page: 'home' });
  const wb = await b.wait((m) => m.type === 'welcome');
  const c = client(); await c.open(); c.send({ type: 'hello', page: 'home' });
  const wc = await c.wait((m) => m.type === 'welcome');
  assert.notEqual(wa.me.pseudo, wb.me.pseudo);
  console.log('ok  pseudos B/C :', wb.me.pseudo, '/', wc.me.pseudo);

  const a2 = client(); await a2.open(); a2.send({ type: 'hello', token: wa.token, page: 'home' });
  const wa2 = await a2.wait((m) => m.type === 'welcome');
  assert.equal(wa2.me.id, wa.me.id); assert.equal(wa2.created, false);
  a2.ws.close();
  console.log('ok  reconnexion par jeton = même identité');

  a.send({ type: 'project_create', def: { name: 'Solo', objectives: ['Obj1'], priority: 'basse' }, members: [{ userId: wa.me.id }], seed: false });
  await a.wait((m) => m.type === 'project_created');
  a.send({ type: 'project_create', def: { name: 'P1', objectives: ['Obj1', 'Obj2'], priority: 'haute' }, members: [{ userId: wa.me.id, role: 'Chef' }, { userId: wb.me.id, role: 'Dev' }], seed: true });
  await sleep(300);
  const created = last(a, 'project_created');
  const pb = await b.wait((m) => m.type === 'projects' && m.projects.length === 1);
  assert.equal(pb.projects[0].tasks.length, 2);
  assert.equal(c.inbox.filter((m) => m.type === 'projects' && m.projects.length).length, 0);
  const pid = created.id;
  console.log('ok  projet solo accepté ; projet à 2 membres visible des membres seulement');

  a.send({ type: 'task_create', projectId: pid, task: { title: 'Maquette', category: 'conception', status: 'todo', assignees: [wb.me.id], start: '2026-12-01', due: '2026-12-10' } });
  a.send({ type: 'task_create', projectId: pid, task: { title: 'X', category: 'hack' } });
  await a.wait((m) => m.type === 'error' && /invalide/i.test(m.message));
  a.send({ type: 'task_create', projectId: pid, task: { title: 'Y', assignees: [wc.me.id] } });
  await a.wait((m) => m.type === 'error' && /non-membre/.test(m.message));
  await sleep(200);
  let p = last(b, 'projects').projects.find((x) => x.id === pid);
  assert.equal(p.tasks.length, 3);
  const t = p.tasks.find((x) => x.title === 'Maquette');
  b.send({ type: 'task_update', projectId: pid, taskId: t.id, patch: { status: 'done' } });
  await sleep(200);
  p = last(a, 'projects').projects.find((x) => x.id === pid);
  assert.equal(p.tasks.find((x) => x.id === t.id).status, 'done');
  console.log('ok  tâches : création, affectation, statut, validations');

  c.send({ type: 'task_delete', projectId: pid, taskId: t.id });
  await c.wait((m) => m.type === 'error');
  b.send({ type: 'project_delete', id: pid });
  await b.wait((m) => m.type === 'error');
  a.send({ type: '__proto__', x: 1 }); a.send({ type: 'constructor' });
  console.log('ok  droits (non-membre / non-propriétaire) et types forgés');

  a.send({ type: 'page', page: `p:${pid}:board` });
  b.send({ type: 'page', page: `p:${pid}:board` });
  c.send({ type: 'page', page: 'home' });
  await sleep(200);
  a.send({ type: 'cursor', x: 0.5, y: 0.25 });
  const cur = await b.wait((m) => m.type === 'cursor');
  assert.equal(cur.x, 0.5);
  await sleep(200);
  assert.equal(c.inbox.some((m) => m.type === 'cursor'), false);
  a.send({ type: 'cursor', x: 5, y: 'a' });
  console.log('ok  curseurs partagés uniquement sur la même page');

  a.send({ type: 'chat', text: '<img src=x onerror=alert(1)>' });
  const chatMsg = await c.wait((m) => m.type === 'chat');
  assert.equal(chatMsg.msg.text, '<img src=x onerror=alert(1)>');
  a.send({ type: 'chat', gif: 'https://media2.giphy.com/media/abc123/giphy.gif' });
  await b.wait((m) => m.type === 'chat' && m.msg.gif);
  a.send({ type: 'chat', gif: 'https://evil.example/x.gif' });
  await a.wait((m) => m.type === 'error' && /GIF/.test(m.message));
  a.send({ type: 'chat', gif: 'http://media.giphy.com/x.gif' });
  await sleep(200);
  assert.equal(b.inbox.filter((m) => m.type === 'chat' && m.msg.gif).length, 1);
  console.log('ok  chat : texte, GIF Giphy accepté, autres GIF refusés');

  a.send({ type: 'gif_search', q: 'chat' });
  const gr = await a.wait((m) => m.type === 'gif_results');
  assert.ok(gr.error && /GIPHY_API_KEY/.test(gr.error));
  console.log('ok  recherche GIF sans clé : message explicite');

  b.ws.close();
  await a.wait((m) => m.type === 'presence' && !m.online.some((o) => o.id === wb.me.id));
  console.log('ok  présence mise à jour à la déconnexion');

  const idx = await fetch(`http://127.0.0.1:${PORT}/index.html`);
  assert.equal(idx.status, 200);
  assert.ok(idx.headers.get('content-security-policy').includes("default-src 'none'"));
  for (const u of ['/server.js', '/data/db.json', '/../package.json', '/%2e%2e/package.json']) {
    assert.equal((await fetch(`http://127.0.0.1:${PORT}${u}`)).status, 404, u);
  }
  console.log('ok  statique : CSP présente, fichiers sensibles inaccessibles');
  console.log('\nTOUS LES TESTS OK');
})().catch((e) => { console.error('ECHEC :', e); process.exitCode = 1; }).finally(() => {
  srv.kill();
  setTimeout(() => { fs.rmSync(dataDir, { recursive: true, force: true }); process.exit(); }, 300);
});
