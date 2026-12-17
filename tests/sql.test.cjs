'use strict';
// Teste supabase/schema.sql sur un vrai moteur PostgreSQL (PGlite) avec une simulation minimale de Supabase Auth.
// Usage : node tests/sql.test.cjs
// Limite : PGlite n'a qu'une connexion ; les verrous de ligne (concurrence réelle) ne peuvent pas être mis en compétition ici.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const U = Array.from({ length: 12 }, () => crypto.randomUUID());
const uuid = () => crypto.randomUUID();

(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();

  await db.exec(`
    create role anon nologin; create role authenticated nologin;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable
      as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema public, auth to anon, authenticated;
    alter default privileges in schema public grant all on tables to anon, authenticated;
    alter default privileges in schema public grant all on functions to anon, authenticated;
  `);
  for (const u of U) await db.query('insert into auth.users (id) values ($1)', [u]);
  const schema = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'schema.sql'), 'utf8');
  await db.exec(schema);
  await db.exec(schema); // rejouable
  console.log('ok  schéma appliqué deux fois sans erreur');

  const TYPES = {
    sync: ['jsonb'], create_project: ['uuid', 'jsonb', 'boolean'], update_project: ['uuid', 'int', 'jsonb', 'boolean'],
    delete_project: ['uuid'], set_member_role: ['uuid', 'uuid', 'text'], remove_member: ['uuid', 'uuid'], leave_project: ['uuid'],
    create_invite: ['uuid', 'text', 'int'], list_invites: ['uuid'], revoke_invite: ['uuid'], redeem_invite: ['text'],
    create_task: ['uuid', 'uuid', 'jsonb'], update_task: ['uuid', 'int', 'jsonb', 'boolean'], delete_task: ['uuid', 'int', 'boolean'],
    post_message: ['uuid', 'text', 'text'], chat_poll: ['uuid', 'bigint'], add_comment: ['uuid', 'text', 'boolean'], list_comments: ['uuid'],
    edit_comment: ['bigint', 'text'], delete_comment: ['bigint'], unblock_task: ['uuid'],
  };

  /** Appelle une fonction d'API en tant qu'utilisateur « uid » (rôle authenticated, comme le navigateur). */
  async function call(uid, fn, ...args) {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid || ''}', false); set role authenticated;`);
    const cast = (a) => (a !== null && typeof a === 'object' ? JSON.stringify(a) : a);
    const sql = `select public.${fn}(${args.map((_, i) => `$${i + 1}::${TYPES[fn][i]}`).join(', ')}) as r`;
    try {
      const res = await db.query(sql, args.map(cast));
      return res.rows[0].r;
    } finally {
      await db.exec('reset role');
    }
  }
  const fails = async (promise, re) => {
    await assert.rejects(promise, (e) => { assert.match(String(e.message), re); return true; });
  };
  const raw = async (uid, sql) => {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid}', false); set role authenticated;`);
    try { return await db.query(sql); } finally { await db.exec('reset role'); }
  };
  const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');

  const [A, B, C, D] = U;
  const DEF = { name: 'Refonte', description: 'desc', objectives: ['Obj1', 'Obj2', '  '], priority: 'haute', start: '2026-12-01', end: '2026-12-31' };

  // --- Identité -------------------------------------------------------------------------------------------------
  const sa = await call(A, 'sync', {});
  assert.equal(sa.created, true);
  assert.ok(sa.me.pseudo && sa.me.icon);
  assert.equal((await call(A, 'sync', {})).created, false);
  await call(B, 'sync', {}); await call(C, 'sync', {}); await call(D, 'sync', {});
  const pseudos = (await db.query('select pseudo from public.profiles')).rows.map((r) => r.pseudo);
  assert.equal(new Set(pseudos).size, pseudos.length);
  await fails(call(null, 'sync', {}), /Non authentifié/);
  console.log('ok  pseudos animaliers uniques, profil créé à la première synchronisation, anonyme refusé :', sa.me.icon, sa.me.pseudo);

  // --- Pas d'accès direct aux tables -----------------------------------------------------------------------------
  for (const t of ['profiles', 'projects', 'members', 'tasks', 'invites', 'messages', 'task_comments']) {
    await fails(raw(A, `select * from public.${t}`), /permission denied/);
  }
  await fails(raw(A, `insert into public.tasks (id, project_id, data) values ('${uuid()}', '${uuid()}', '{}')`), /permission denied/);
  await fails(raw(A, 'select public._me()'), /permission denied/);
  await fails(raw(A, 'select public._project_json(gen_random_uuid())'), /permission denied/);
  console.log('ok  aucun accès direct aux tables ni aux fonctions internes (droits retirés)');

  // --- Projet ---------------------------------------------------------------------------------------------------
  const pid = uuid();
  const created = await call(A, 'create_project', pid, DEF, true);
  assert.equal(created.data.name, 'Refonte');
  assert.deepEqual(created.data.objectives, ['Obj1', 'Obj2']);
  assert.equal(created.tasks.length, 2);
  assert.equal(created.members.length, 1);
  assert.equal((await call(A, 'create_project', pid, DEF, true)).tasks.length, 2, 'idempotent');
  await fails(call(B, 'create_project', pid, DEF, false), /déjà utilisé/);
  await fails(call(A, 'create_project', uuid(), { ...DEF, name: '   ' }, false), /obligatoire/);
  await fails(call(A, 'create_project', uuid(), { ...DEF, priority: 'urgente' }, false), /Valeur invalide/);
  await fails(call(A, 'create_project', uuid(), { ...DEF, end: '2026-11-01' }, false), /fin précède/);
  await fails(call(A, 'create_project', uuid(), { ...DEF, start: '2026-02-30' }, false), /Date invalide/);
  await fails(call(A, 'create_project', uuid(), { ...DEF, name: 'x'.repeat(81) }, false), /trop long/);
  const solo = await call(A, 'create_project', uuid(), { name: 'Solo' }, false);
  assert.equal(solo.members.length, 1);
  console.log('ok  projet : création idempotente, validation (nom, priorité, dates, longueur), équipe de 1 acceptée');

  // --- Visibilité -----------------------------------------------------------------------------------------------
  assert.equal((await call(B, 'sync', {})).projects.length, 0);
  await fails(call(B, 'chat_poll', pid, 0), /Projet introuvable/);
  await fails(call(B, 'create_task', pid, uuid(), { title: 'X' }), /Projet introuvable/);
  await fails(call(B, 'update_project', pid, 1, { name: 'Hack' }, false), /Projet introuvable/);
  await fails(call(B, 'delete_project', pid), /Projet introuvable/);
  console.log('ok  un non-membre ne voit rien et ne peut rien modifier');

  // --- Invitations à usage unique -------------------------------------------------------------------------------
  const inv = await call(A, 'create_invite', pid, 'Développeur', 7);
  assert.match(inv.token, /^[0-9a-f]{64}$/);
  const stored = (await db.query('select token_hash from public.invites')).rows.map((r) => r.token_hash);
  assert.ok(!stored.includes(inv.token), 'jeton jamais stocké en clair');
  assert.ok(stored.includes(hash(inv.token)));
  await fails(call(B, 'create_invite', pid, '', 7), /Projet introuvable/);
  await fails(call(B, 'redeem_invite', 'a'.repeat(64)), /invalide, expirée ou déjà utilisée/);
  await fails(call(B, 'redeem_invite', 'pas-un-jeton'), /invalide, expirée ou déjà utilisée/);

  const joined = await call(B, 'redeem_invite', inv.token);
  assert.equal(joined.status, 'joined');
  assert.equal(joined.project.members.length, 2);
  assert.equal(joined.project.members.find((m) => m.user_id === B).role, 'Développeur');
  assert.equal((await call(B, 'sync', {})).projects.length, 1);
  await fails(call(C, 'redeem_invite', inv.token), /invalide, expirée ou déjà utilisée/);
  assert.equal((await call(B, 'redeem_invite', inv.token)).status, 'already', 'le même membre rejoue son lien sans effet');
  assert.equal((await db.query('select count(*)::int n from public.members where project_id = $1', [pid])).rows[0].n, 2);
  const used = (await db.query('select used_by, used_at from public.invites')).rows[0];
  assert.equal(used.used_by, B); assert.ok(used.used_at);
  console.log('ok  invitation : usage unique (2e personne refusée), jeton haché, rôle appliqué, rejeu par le même membre sans effet');

  // Expirée / révoquée / liste
  const inv2 = await call(A, 'create_invite', pid, '', 7);
  await db.query("update public.invites set expires_at = now() - interval '1 minute' where token_hash = $1", [hash(inv2.token)]);
  await fails(call(C, 'redeem_invite', inv2.token), /invalide, expirée ou déjà utilisée/);
  const inv3 = await call(A, 'create_invite', pid, '', 7);
  assert.equal((await call(A, 'list_invites', pid)).length, 1);
  await fails(call(B, 'list_invites', pid), /réservée au propriétaire/);
  await fails(call(B, 'revoke_invite', inv3.id), /réservée au propriétaire/);
  await call(A, 'revoke_invite', inv3.id);
  await fails(call(C, 'redeem_invite', inv3.token), /invalide, expirée ou déjà utilisée/);
  assert.equal((await call(A, 'list_invites', pid)).length, 0);
  console.log('ok  invitation expirée ou révoquée refusée ; seul le propriétaire crée, liste et révoque');

  // Équipe pleine : 10 maximum, invitations en attente comprises
  const big = uuid();
  await call(A, 'create_project', big, { name: 'Grand' }, false);
  const extra = Array.from({ length: 9 }, () => uuid());
  for (const e of extra) await db.query('insert into auth.users (id) values ($1)', [e]);
  const tokens = [];
  for (let i = 0; i < 9; i++) tokens.push((await call(A, 'create_invite', big, '', 7)).token);
  await fails(call(A, 'create_invite', big, '', 7), /équipe est complète/);
  for (let i = 0; i < 9; i++) assert.equal((await call(extra[i], 'redeem_invite', tokens[i])).status, 'joined');
  assert.equal((await call(A, 'sync', {})).projects.find((p) => p.id === big).members.length, 10);
  await fails(call(A, 'create_invite', big, '', 7), /équipe est complète/);
  console.log('ok  équipe plafonnée à 10 (invitations en attente comprises)');

  // Retrait / départ
  const t1 = uuid();
  await call(A, 'create_task', pid, t1, { title: 'Maquette', assignees: [A, B], category: 'conception' });
  await fails(call(B, 'remove_member', pid, A), /réservée au propriétaire/);
  await fails(call(A, 'remove_member', pid, A), /ne peut pas être retiré/);
  await call(A, 'set_member_role', pid, B, 'Designer');
  await call(A, 'remove_member', pid, B);
  assert.equal((await call(B, 'sync', {})).projects.length, 0);
  const afterRemove = (await call(A, 'sync', {})).projects.find((p) => p.id === pid);
  assert.deepEqual(afterRemove.tasks.find((t) => t.id === t1).data.assignees, [A], 'affectations du membre retiré supprimées');
  await fails(call(B, 'chat_poll', pid, 0), /Projet introuvable/);
  const inv4 = await call(A, 'create_invite', pid, '', 7);
  await call(C, 'redeem_invite', inv4.token);
  await call(C, 'leave_project', pid);
  await fails(call(A, 'leave_project', pid), /propriétaire ne peut pas quitter/);
  console.log('ok  retrait et départ : accès coupé, affectations nettoyées, propriétaire protégé');

  // --- Tâches : validation --------------------------------------------------------------------------------------
  const inv5 = await call(A, 'create_invite', pid, '', 7);
  await call(B, 'redeem_invite', inv5.token);
  await fails(call(A, 'create_task', pid, uuid(), { title: 'Y', assignees: [D] }), /non-membre/);
  await fails(call(A, 'create_task', pid, uuid(), { title: 'X', category: 'hack' }), /Valeur invalide/);
  await fails(call(A, 'create_task', pid, uuid(), { title: '' }), /obligatoire/);
  await fails(call(A, 'create_task', pid, uuid(), { title: 'X', start: '2026-12-10', due: '2026-12-01' }), /échéance précède/);
  await fails(call(A, 'update_task', t1, 1, { inconnu: 1 }, false), /Champ inconnu/);
  await fails(call(A, 'update_task', t1, 1, { title: 5 }, false), /Champ invalide/);
  assert.equal((await call(A, 'create_task', pid, t1, { title: 'Autre' })).task.data.title, 'Maquette', 'création idempotente');
  console.log('ok  tâche : catégorie, statut, dates, affectation à un non-membre, champs inconnus, idempotence');

  // --- Modifications simultanées --------------------------------------------------------------------------------
  const cur = (await call(A, 'sync', {})).projects.find((p) => p.id === pid).tasks.find((t) => t.id === t1);
  const base = cur.version;
  // 1. Champs différents : fusion sans conflit
  const r1 = await call(A, 'update_task', t1, base, { status: 'doing' }, false);
  assert.equal(r1.status, 'ok');
  const r2 = await call(B, 'update_task', t1, base, { title: 'Maquette v2' }, false);
  assert.equal(r2.status, 'ok', 'champs différents fusionnés');
  assert.equal(r2.task.data.status, 'doing'); assert.equal(r2.task.data.title, 'Maquette v2');
  assert.equal(r2.task.version, base + 2);
  // 2. Même champ modifié depuis la version de base : conflit, rien d'écrasé
  const r3 = await call(B, 'update_task', t1, base, { status: 'done' }, false);
  assert.equal(r3.status, 'conflict'); assert.deepEqual(r3.conflicts, ['status']);
  assert.equal(r3.task.data.status, 'doing');
  // 3. Même valeur que celle déjà enregistrée : pas de conflit
  assert.equal((await call(B, 'update_task', t1, base, { status: 'doing' }, false)).status, 'ok');
  // 4. Résolution volontaire (« garder ma version »)
  const r4 = await call(B, 'update_task', t1, base, { status: 'done' }, true);
  assert.equal(r4.status, 'ok'); assert.equal(r4.task.data.status, 'done');
  // 5. Modification depuis la version à jour : aucun conflit
  assert.equal((await call(A, 'update_task', t1, r4.task.version, { status: 'todo' }, false)).status, 'ok');
  // 6. Suppression d'une tâche modifiée entre-temps : conflit ; forcée : OK ; déjà supprimée : OK
  const t2 = uuid();
  const c2 = await call(A, 'create_task', pid, t2, { title: 'Éphémère' });
  await call(B, 'update_task', t2, c2.task.version, { desc: 'modifiée' }, false);
  assert.equal((await call(A, 'delete_task', t2, c2.task.version, false)).status, 'conflict');
  assert.equal((await call(A, 'delete_task', t2, c2.task.version, true)).status, 'ok');
  assert.equal((await call(B, 'delete_task', t2, 1, false)).status, 'ok');
  // 7. Définition du projet
  const pj = (await call(A, 'sync', {})).projects.find((p) => p.id === pid);
  assert.equal((await call(A, 'update_project', pid, pj.version, { priority: 'basse' }, false)).status, 'ok');
  assert.equal((await call(A, 'update_project', pid, pj.version, { priority: 'moyenne' }, false)).status, 'conflict');
  assert.equal((await call(A, 'update_project', pid, pj.version, { scope: 'Périmètre' }, false)).status, 'ok');
  await fails(call(B, 'update_project', pid, 1, { name: 'Pirate' }, false), /réservée au propriétaire/);
  await fails(call(B, 'delete_project', pid), /réservée au propriétaire/);
  console.log('ok  modifications simultanées : champs différents fusionnés, même champ = conflit sans écrasement, résolution forcée, suppression');

  // --- Synchronisation incrémentale -----------------------------------------------------------------------------
  const full = await call(A, 'sync', {});
  const known = Object.fromEntries(full.projects.map((p) => [p.id, p.rev]));
  assert.equal((await call(A, 'sync', known)).projects.length, 0, 'rien de neuf : aucun instantané renvoyé');
  await call(B, 'update_task', t1, 1, { desc: 'nouvelle description' }, true);
  const delta = await call(A, 'sync', known);
  assert.equal(delta.projects.length, 1); assert.equal(delta.projects[0].id, pid);
  assert.ok(Array.isArray(delta.visible) && delta.visible.includes(pid));
  console.log('ok  synchronisation incrémentale : seuls les projets modifiés sont renvoyés');

  // --- Discussion -----------------------------------------------------------------------------------------------
  const GIF = 'https://media1.giphy.com/media/abc123/giphy.gif';
  const m1 = await call(A, 'post_message', pid, 'Bonjour', null);
  await call(B, 'post_message', pid, null, GIF);
  const poll = await call(A, 'chat_poll', pid, 0);
  assert.equal(poll.length, 2); assert.equal(poll[0].body, 'Bonjour'); assert.equal(poll[1].gif, GIF);
  assert.equal((await call(A, 'chat_poll', pid, m1.id)).length, 2, 'recouvrement de sécurité (dédoublonné par le client)');
  await fails(call(B, 'post_message', pid, null, 'https://evil.example/x.gif'), /GIF non autorisé/);
  await fails(call(B, 'post_message', pid, null, 'http://media1.giphy.com/a.gif'), /GIF non autorisé/);
  await fails(call(B, 'post_message', pid, '', null), /obligatoire/);
  await fails(call(B, 'post_message', pid, 'x'.repeat(501), null), /trop long/);
  await fails(call(D, 'post_message', pid, 'intrus', null), /Projet introuvable/);
  for (let i = 0; i < 5; i++) await call(A, 'post_message', pid, 'spam' + i, null); // 1 + 5 = 6 messages : plafond atteint
  await fails(call(A, 'post_message', pid, 'trop', null), /Trop de messages/);
  console.log('ok  discussion : réservée aux membres, GIF Giphy HTTPS seulement, longueur, limite de débit');

  // --- Commentaires de tâche ------------------------------------------------------------------------------------
  await call(A, 'add_comment', t1, 'Premier commentaire', false);
  await call(B, 'add_comment', t1, '<b>texte brut</b> de B', false);
  const cl = await call(A, 'list_comments', t1);
  assert.equal(cl.length, 2); assert.equal(cl[0].body, 'Premier commentaire'); assert.equal(cl[1].body, '<b>texte brut</b> de B');
  assert.ok(cl[0].pseudo && cl[0].icon && cl[0].user_id === A, 'auteur identifié par pseudo et icône');
  await fails(call(D, 'add_comment', t1, 'intrus'), /Tâche introuvable/);
  await fails(call(D, 'list_comments', t1), /Tâche introuvable/);
  await fails(call(A, 'add_comment', uuid(), 'fantôme'), /Tâche introuvable/);
  await fails(call(A, 'add_comment', t1, '   '), /obligatoire/);
  await fails(call(A, 'add_comment', t1, 'x'.repeat(1001)), /trop long/);
  for (let i = 0; i < 3; i++) await call(A, 'add_comment', t1, 'rafale ' + i);       // 1 + 3 = 4 commentaires de A
  await fails(call(B, 'add_comment', t1, null), /obligatoire/);
  await db.query(`insert into public.task_comments (task_id, project_id, user_id, body, created_at)
                  select $1, $2, $3, 'ancien', now() - interval '1 hour' from generate_series(1, 100 - (select count(*)::int from public.task_comments where task_id = $1))`, [t1, pid, B]);
  await fails(call(A, 'add_comment', t1, 'de trop'), /Limite de commentaires/);
  await call(B, 'update_task', t1, 1, { title: 'Titre modifié' }, true);
  assert.equal((await call(A, 'list_comments', t1)).length, 100, 'modifier la tâche ne touche pas aux commentaires');
  const tEph = uuid();
  await call(A, 'create_task', pid, tEph, { title: 'Éphémère' });
  await call(A, 'add_comment', tEph, 'sera supprimé avec la tâche');
  await call(A, 'delete_task', tEph, 1, true);

  // --- Commentaires : modification / suppression par l'auteur, blocage et déblocage de la tâche -------------------
  const tB = uuid();
  await call(A, 'create_task', pid, tB, { title: 'À débloquer' });
  const blockedOf = async () => (await call(A, 'sync', {})).projects.find((x) => x.id === pid).tasks.find((x) => x.id === tB).blocked;
  assert.equal(await blockedOf(), null, 'une tâche neuve n\'est pas bloquée');
  const rb = await call(B, 'add_comment', tB, 'Attend la maquette', true);
  assert.equal((await blockedOf()).body, 'Attend la maquette', 'le motif du blocage est porté par la tâche');
  assert.equal((await blockedOf()).user_id, B);
  let lb = await call(A, 'list_comments', tB);
  assert.equal(lb[0].is_block, true); assert.equal(lb[0].active_block, true); assert.equal(lb[0].edited_at, null);
  await fails(call(A, 'edit_comment', rb.id, 'pris en main'), /Seul l.auteur peut modifier/);
  await fails(call(A, 'delete_comment', rb.id), /Seul l.auteur peut supprimer/);
  await fails(call(D, 'edit_comment', rb.id, 'intrus'), /Commentaire introuvable/);
  await fails(call(D, 'delete_comment', rb.id), /Commentaire introuvable/);
  await fails(call(D, 'unblock_task', tB), /Tâche introuvable/);
  await fails(call(B, 'edit_comment', rb.id, '  '), /obligatoire/);
  await fails(call(B, 'edit_comment', rb.id, 'x'.repeat(1001)), /trop long/);
  await fails(call(B, 'edit_comment', 999999, 'fantôme'), /Commentaire introuvable/);
  await call(B, 'edit_comment', rb.id, 'Attend la maquette v2');
  assert.equal((await blockedOf()).body, 'Attend la maquette v2', 'modifier le motif met la tâche à jour');
  lb = await call(A, 'list_comments', tB);
  assert.equal(lb[0].body, 'Attend la maquette v2'); assert.ok(lb[0].edited_at, 'modification signalée');
  await call(A, 'unblock_task', tB);                       // n'importe quel membre peut débloquer
  assert.equal(await blockedOf(), null);
  lb = await call(A, 'list_comments', tB);
  assert.equal(lb.length, 1, 'le commentaire de blocage reste dans l\'historique');
  assert.equal(lb[0].is_block, true); assert.equal(lb[0].active_block, false);
  await call(A, 'unblock_task', tB);                       // sans effet si déjà débloquée
  const cb2 = await call(B, 'add_comment', tB, 'Second blocage', true);
  const cb3 = await call(B, 'add_comment', tB, 'Troisième blocage', true);
  lb = await call(A, 'list_comments', tB);
  assert.deepEqual(lb.filter((c) => c.active_block).map((c) => c.id), [cb3.id], 'un seul blocage actif : le dernier');
  await call(B, 'delete_comment', cb3.id);                  // supprimer le commentaire de blocage débloque la tâche
  assert.equal(await blockedOf(), null);
  await fails(call(A, 'delete_comment', cb2.id), /Seul l.auteur peut supprimer/);
  const ca = await call(A, 'add_comment', tB, 'Commentaire de A', false);
  await fails(call(B, 'edit_comment', ca.id, 'détourné'), /Seul l.auteur peut modifier/);
  await fails(call(B, 'delete_comment', ca.id), /Seul l.auteur peut supprimer/);
  await call(A, 'delete_comment', ca.id);
  lb = await call(A, 'list_comments', tB);
  assert.deepEqual(lb.map((c) => c.id), [rb.id, cb2.id], 'seuls les commentaires supprimés disparaissent');
  console.log('ok  commentaires : modification et suppression réservées à l\'auteur, blocage de tâche avec motif, déblocage par tout membre');

  assert.equal((await db.query(`select count(*)::int n from public.task_comments where task_id = $1`, [tEph])).rows[0].n, 0, 'commentaires supprimés avec leur tâche');
  console.log('ok  commentaires de tâche : réservés aux membres, texte brut, vides et trop longs refusés, plafond par tâche');

  // --- Migration : l'ancien assistant (envoi à un modèle externe) est retiré d'une base existante -------------------
  const present = async () => (await db.query(`select
    to_regclass('public.ai_calls') is not null as t, exists (select 1 from pg_proc where proname = 'ai_context') as f`)).rows[0];
  await db.exec(`create table public.ai_calls (id int); create function public.ai_context(p uuid) returns jsonb language sql as $$ select '{}'::jsonb $$;`);
  assert.deepEqual(await present(), { t: true, f: true });
  await db.exec(schema);
  assert.deepEqual(await present(), { t: false, f: false }, 'rejouer le schéma supprime ai_calls et ai_context');
  console.log('ok  migration : anciens objets de l\'assistant externe supprimés au rejeu du schéma');

  // --- Suppression ----------------------------------------------------------------------------------------------
  await call(A, 'delete_project', pid);
  for (const t of ['tasks', 'messages', 'invites', 'task_comments']) {
    assert.equal((await db.query(`select count(*)::int n from public.${t} where project_id = $1`, [pid])).rows[0].n, 0, t);
  }
  console.log('ok  suppression en cascade (tâches, discussion, invitations)');

  await db.close();
  console.log('\nTOUS LES TESTS SQL OK');
})().catch((e) => { console.error('ÉCHEC :', e); process.exit(1); });
