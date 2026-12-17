// Teste web/api.js + web/store.js contre un Supabase local (vrai schéma SQL dans PGlite).
// Usage : node tests/store.test.mjs
import assert from 'node:assert/strict';
import { startLocalSupabase } from './local-supabase.mjs';
import { createApi, ApiError } from '../web/api.js';
import { createStore } from '../web/store.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const memStorage = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m }; };

const srv = await startLocalSupabase();

/** Un « navigateur » : son stockage, son api, son magasin. Les minuteries sont neutralisées : on pilote la synchronisation à la main. */
function browser(storage = memStorage()) {
  const api = createApi({ url: srv.url, key: srv.key, storage, timeoutMs: 3000 });
  const store = createStore({ api, storage, setTimer: () => 0, clearTimer: () => {}, pollMs: 1e9 });
  return { api, store, storage };
}
async function boot(b) { b.store.start(); await b.store.syncNow(); await b.store.flush(); return b; }
const proj = (b, pid) => b.store.view().projects.find((p) => p.id === pid);
const task = (b, pid, tid) => proj(b, pid).tasks.find((t) => t.id === tid);
const DEF = { name: 'Refonte', objectives: ['Obj1', 'Obj2'], priority: 'haute', start: '2026-12-01', end: '2026-12-31' };

try {
  // --- Connexion anonyme, identité conservée --------------------------------------------------------------------
  const A = await boot(browser());
  const me = A.store.view().me;
  assert.ok(me && me.pseudo && me.icon);
  const A2 = await boot(browser(A.storage));         // même navigateur (même stockage) : même identité
  assert.equal(A2.store.view().me.id, me.id);
  assert.equal(srv.stats.signups, 1);
  console.log('ok  connexion anonyme, identité conservée au rechargement :', me.icon, me.pseudo);

  // --- Création instantanée (vue optimiste) puis sauvegarde ------------------------------------------------------
  const pid = A.store.createProject(DEF, true);
  assert.equal(proj(A, pid).pending, true);
  assert.equal(proj(A, pid).name, 'Refonte', 'visible tout de suite, avant l\'envoi');
  await A.store.flush();
  assert.equal(proj(A, pid).pending, false);
  assert.equal(proj(A, pid).tasks.length, 2);
  assert.equal(A.store.view().status, 'saved');
  console.log('ok  projet créé instantanément à l\'écran puis sauvegardé (2 tâches issues des objectifs)');

  // --- Invitation à usage unique --------------------------------------------------------------------------------
  const inv = await A.store.createInvite(pid, 'Dev', 7);
  const B = await boot(browser());
  const C = await boot(browser());
  assert.equal(B.store.view().projects.length, 0);
  const joined = await B.store.redeemInvite(inv.token);
  assert.equal(joined.status, 'joined');
  await B.store.syncNow();
  assert.equal(B.store.view().projects.length, 1);
  await assert.rejects(C.store.redeemInvite(inv.token), (e) => e.kind === 'rejected' && /déjà utilisée/.test(e.message));
  await A.store.syncNow();
  assert.equal(proj(A, pid).members.length, 2);
  assert.equal(proj(A, pid).members.find((m) => m.userId === B.store.view().me.id).role, 'Dev');
  console.log('ok  invitation à usage unique : B rejoint, C refusé, A voit B dans l\'équipe avec son rôle');

  // --- Modifications simultanées : champs différents -> fusion -----------------------------------------------------
  const tid = A.store.createTask(pid, { title: 'Maquette', category: 'conception', status: 'todo', assignees: [] });
  await A.store.flush(); await B.store.syncNow();
  A.store.updateTask(pid, tid, { status: 'doing' });
  B.store.updateTask(pid, tid, { title: 'Maquette v2', assignees: [B.store.view().me.id] });
  await Promise.all([A.store.flush(), B.store.flush()]);
  await A.store.syncNow(); await B.store.syncNow();
  for (const x of [A, B]) {
    const t = task(x, pid, tid);
    assert.equal(t.status, 'doing'); assert.equal(t.title, 'Maquette v2'); assert.deepEqual(t.assignees, [B.store.view().me.id]);
    assert.equal(x.store.view().conflicts.length, 0);
  }
  console.log('ok  modifications simultanées sur des champs différents : fusionnées sans conflit, identiques des deux côtés');

  // --- Même champ : conflit, rien d'écrasé, puis résolution ------------------------------------------------------
  A.store.updateTask(pid, tid, { status: 'done' });
  await A.store.flush();                               // A termine d'abord
  B.store.updateTask(pid, tid, { status: 'todo', desc: 'Notes de B' });   // B part de l'ancienne version
  await B.store.flush();
  let cf = B.store.view().conflicts;
  assert.equal(cf.length, 1);
  assert.deepEqual(cf[0].keys, ['status']);
  assert.equal(cf[0].mine.status, 'todo'); assert.equal(cf[0].theirs.status, 'done');
  await B.store.syncNow();
  assert.equal(task(B, pid, tid).status, 'done', 'valeur de A conservée en attendant la décision');
  assert.equal(task(B, pid, tid).desc, 'Notes de B', 'la partie sans conflit est enregistrée');
  B.store.resolveConflict(cf[0].id, 'mine');
  await B.store.flush(); await A.store.syncNow();
  assert.equal(task(A, pid, tid).status, 'todo');
  assert.equal(B.store.view().conflicts.length, 0);
  // « garder la valeur de l'autre » : rien n'est renvoyé
  A.store.updateTask(pid, tid, { status: 'doing' }); await A.store.flush();
  B.store.updateTask(pid, tid, { status: 'done' }); await B.store.flush();
  cf = B.store.view().conflicts; assert.equal(cf.length, 1);
  const writes = () => (srv.stats.byName.update_task || 0) + (srv.stats.byName.create_task || 0) + (srv.stats.byName.delete_task || 0);
  const writesBefore = writes();
  B.store.resolveConflict(cf[0].id, 'theirs'); await B.store.flush();
  assert.equal(writes(), writesBefore, 'aucune écriture envoyée');
  await B.store.syncNow(); assert.equal(task(B, pid, tid).status, 'doing');
  console.log('ok  même champ : conflit signalé, rien d\'écrasé, « garder la mienne » et « garder celle de l\'autre » fonctionnent');

  // --- Suppression d'une tâche modifiée par un autre ------------------------------------------------------------
  const t3 = A.store.createTask(pid, { title: 'À supprimer' }); await A.store.flush(); await B.store.syncNow();
  B.store.updateTask(pid, t3, { desc: 'Important' }); await B.store.flush();
  A.store.deleteTask(pid, t3); await A.store.flush();
  cf = A.store.view().conflicts; assert.equal(cf.length, 1); assert.equal(cf[0].kind, 'task_delete');
  assert.ok(task(A, pid, t3), 'la tâche n\'est pas supprimée tant que l\'utilisateur n\'a pas décidé');
  A.store.resolveConflict(cf[0].id, 'mine'); await A.store.flush();
  await A.store.syncNow(); assert.equal(proj(A, pid).tasks.find((t) => t.id === t3), undefined);
  console.log('ok  suppression d\'une tâche modifiée entre-temps : demande confirmation, puis supprime');

  // --- Hors-ligne : la file survit, rien n'est perdu ------------------------------------------------------------
  srv.faults.offline = true;
  A.store.updateTask(pid, tid, { title: 'Hors ligne 1' });
  A.store.updateTask(pid, tid, { title: 'Hors ligne 2', status: 'done' });   // regroupées
  const t4 = A.store.createTask(pid, { title: 'Créée hors ligne' });
  await A.store.flush();
  assert.equal(A.store.view().status, 'offline');
  assert.equal(task(A, pid, tid).title, 'Hors ligne 2', 'visible malgré la coupure');
  assert.ok(A.storage.getItem('pb.outbox.v1'), 'file conservée dans le stockage');
  // « rechargement » de la page pendant la coupure
  const A3 = browser(A.storage); A3.store.start();
  assert.equal(A3.store._state.outbox.length, 2, 'modifications regroupées (1 mise à jour + 1 création)');
  srv.faults.offline = false;
  await A3.store.syncNow(); await A3.store.flush();
  assert.equal(A3.store.view().status, 'saved');
  assert.equal(task(A3, pid, tid).title, 'Hors ligne 2');
  assert.ok(task(A3, pid, t4));
  await B.store.syncNow(); assert.equal(task(B, pid, tid).title, 'Hors ligne 2'); assert.ok(task(B, pid, t4));
  assert.equal(A3.storage.getItem('pb.outbox.v1'), null);
  console.log('ok  hors-ligne : modifications gardées, regroupées, survivent au rechargement, envoyées au retour du réseau');

  // --- Pannes serveur transitoires : réessai sans perte ni doublon ---------------------------------------------
  srv.faults.failName = 'create_task'; srv.faults.failNameTimes = 1; srv.faults.status = 503;
  A3.store.createTask(pid, { title: 'Après panne' });
  for (let i = 0; i < 100 && A3.store.view().status !== 'offline'; i++) await sleep(20);   // l'envoi automatique échoue en 503
  assert.equal(A3.store.view().status, 'offline');
  assert.equal(A3.store._state.outbox.length, 1, 'modification conservée');
  await A3.store.flush();
  assert.equal(A3.store.view().status, 'saved');
  assert.equal(proj(A3, pid).tasks.filter((t) => t.title === 'Après panne').length, 1, 'création idempotente : pas de doublon');
  console.log('ok  panne 503 : réessai automatique, aucune perte, aucun doublon');

  // Réponse perdue : le serveur a enregistré mais le client n'a pas eu la réponse -> relance sans doublon
  const before = proj(A3, pid).tasks.length;
  const realFetch = globalThis.fetch;
  let dropped = false;
  const flaky = createApi({
    url: srv.url, key: srv.key, storage: A3.storage,
    fetchImpl: async (u, o) => { const r = await realFetch(u, o); if (!dropped && String(u).includes('/rpc/create_task')) { dropped = true; throw new TypeError('reset'); } return r; },
  });
  const F = createStore({ api: flaky, storage: A3.storage, setTimer: () => 0, clearTimer: () => {}, pollMs: 1e9 });
  F.start(); await F.syncNow();
  F.createTask(pid, { title: 'Réponse perdue' });
  for (let i = 0; i < 100 && F.view().status !== 'offline'; i++) await sleep(20);
  assert.equal(F.view().status, 'offline');
  assert.equal(F._state.outbox.length, 1, 'modification conservée malgré la réponse perdue');
  await F.flush(); assert.equal(F.view().status, 'saved');
  await A3.store.syncNow();
  assert.equal(proj(A3, pid).tasks.length, before + 1);
  console.log('ok  réponse perdue : la relance ne crée pas de doublon');

  // --- Refus métier : abandonné avec message --------------------------------------------------------------------
  const notices = []; A3.store.subscribe((e) => { if (e.type === 'notice') notices.push(e.text); });
  A3.store.updateTask(pid, tid, { start: '2026-12-20', due: '2026-12-10' });
  await A3.store.flush(); await sleep(50);
  assert.ok(notices.some((n) => /échéance précède/.test(n)), notices.join('|'));
  assert.equal(A3.store._state.outbox.length, 0);
  await A3.store.syncNow(); assert.equal(task(A3, pid, tid).due, '', 'la valeur refusée disparaît de l\'écran');
  console.log('ok  modification refusée par le serveur : message affiché, écran remis à l\'état réel');

  // --- Retrait d'un membre : accès coupé ------------------------------------------------------------------------
  const bid = B.store.view().me.id;
  await A.store.syncNow();
  await A.store.removeMember(pid, bid);
  await B.store.syncNow();
  assert.equal(B.store.view().projects.length, 0, 'le projet disparaît chez le membre retiré');
  console.log('ok  retrait d\'un membre : le projet disparaît chez lui à la synchronisation suivante');

  // --- Discussion -----------------------------------------------------------------------------------------------
  const inv2 = await A.store.createInvite(pid, '', 7);
  await B.store.redeemInvite(inv2.token); await B.store.syncNow();
  await A.store.postMessage(pid, { body: 'Bonjour B' });
  await B.store.postMessage(pid, { gif: 'https://media1.giphy.com/media/xyz/giphy.gif' });
  await A.store.pollChat(pid);
  const msgs = A.store._state.chats.get(pid).msgs;
  assert.equal(msgs.length, 2); assert.equal(msgs[0].body, 'Bonjour B'); assert.ok(msgs[1].gif);
  await A.store.pollChat(pid); assert.equal(A.store._state.chats.get(pid).msgs.length, 2, 'pas de doublon');
  await assert.rejects(B.store.postMessage(pid, { gif: 'https://evil.example/a.gif' }), (e) => e.kind === 'rejected');
  console.log('ok  discussion par projet : envoi, réception sans doublon, GIF non Giphy refusé');

  // --- Commentaires de tâche ------------------------------------------------------------------------------------
  await A.store.addComment(tid, 'Je prends celle-ci');
  await B.store.addComment(tid, 'Merci A');
  const cm = await B.store.listComments(tid);
  assert.deepEqual(cm.map((c) => c.body), ['Je prends celle-ci', 'Merci A']);
  assert.ok(cm.every((c) => c.pseudo && c.icon), 'auteur identifié');
  await assert.rejects(B.store.addComment(tid, '  '), (e) => e.kind === 'rejected');
  await assert.rejects(C.store.listComments(tid), (e) => e.kind === 'rejected', 'un non-membre ne lit rien');
  console.log('ok  commentaires de tâche : envoi, lecture par un autre membre, vide refusé, non-membre refusé');

  // --- Commentaires : modification, suppression, blocage ---------------------------------------------------------
  const mine = (await B.store.listComments(tid)).find((x) => x.body === 'Merci A');
  await assert.rejects(A.store.editComment(mine.id, 'détourné'), (e) => e.kind === 'rejected', 'on ne modifie pas le commentaire d\'un autre');
  await assert.rejects(A.store.deleteComment(mine.id), (e) => e.kind === 'rejected', 'on ne supprime pas le commentaire d\'un autre');
  await B.store.editComment(mine.id, 'Merci A !');
  assert.equal((await A.store.listComments(tid)).find((x) => x.id === mine.id).body, 'Merci A !');
  await A.store.addComment(tid, 'Bloqué : attente du client', true);
  await A.store.syncNow(); await B.store.syncNow();
  assert.equal(task(A, pid, tid).blocked.body, 'Bloqué : attente du client', 'le blocage est visible chez son auteur');
  assert.equal(task(B, pid, tid).blocked.body, 'Bloqué : attente du client', 'et chez les autres membres');
  await B.store.unblockTask(tid);
  await A.store.syncNow(); await B.store.syncNow();
  assert.equal(task(A, pid, tid).blocked, null); assert.equal(task(B, pid, tid).blocked, null);
  await B.store.deleteComment(mine.id);
  assert.equal((await A.store.listComments(tid)).some((x) => x.id === mine.id), false);
  console.log('ok  commentaires : modification et suppression par l\'auteur seulement, blocage visible chez tous, déblocage');



  // --- Session expirée ou refusée (en dernier : révoque les jetons de tout le serveur) -----------------------------
  srv.expireTokens();
  A.store.updateTask(pid, tid, { desc: 'après expiration' });
  await A.store.flush();
  assert.equal(A.store.view().status, 'saved');
  assert.ok(srv.stats.refreshes >= 1);
  srv.revokeRefreshTokens(); srv.expireTokens();
  const signupsBefore = srv.stats.signups;
  A.store.updateTask(pid, tid, { desc: 'nouvelle identité' });
  await A.store.flush();
  assert.ok(srv.stats.signups > signupsBefore, 'nouvelle identité si le jeton de renouvellement est refusé');
  console.log('ok  jeton expiré renouvelé en silence ; jeton de renouvellement perdu : nouvelle connexion anonyme');

  // --- Configuration invalide -----------------------------------------------------------------------------------
  srv.faults.anonymousDisabled = true;
  const X = browser(); X.store.start(); await X.store.syncNow();
  assert.match(X.store.view().error, /anonymous sign-ins/);
  assert.equal(X.store.view().status, 'error');
  srv.faults.anonymousDisabled = false;
  const wrong = createApi({ url: srv.url, key: 'mauvaise-clé' });
  await assert.rejects(wrong.rpc('sync', {}), (e) => e instanceof ApiError && e.kind === 'config');
  console.log('ok  configuration invalide (connexions anonymes désactivées, mauvaise clé) : erreur explicite, pas de boucle');

  console.log('\nTOUS LES TESTS DU CLIENT OK');
} catch (e) {
  console.error('ÉCHEC :', e);
  process.exitCode = 1;
} finally {
  await srv.close();
}
