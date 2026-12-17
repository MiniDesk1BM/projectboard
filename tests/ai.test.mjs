// Teste l'Edge Function « ai-assist » (supabase/functions/ai-assist) : validation des entrées, contrôle d'accès délégué à la base,
// appel du modèle, validation de sa sortie, erreurs sans fuite d'information.
// Le réseau est simulé par un fetch factice : aucun appel réel, aucune clé.
// Usage : node tests/ai.test.mjs
import assert from 'node:assert/strict';
import { createHandler } from '../supabase/functions/ai-assist/handler.mjs';
import { parseReply, buildMessages } from '../supabase/functions/ai-assist/logic.mjs';

const PID = '11111111-2222-3333-4444-555555555555';
const CTX = {
  today: '2026-12-17',
  project: { name: 'Refonte', description: 'Refaire le site', objectives: ['Maquettes'], priority: 'haute' },
  tasks: [{ title: 'Maquettes', desc: '', category: 'conception', status: 'todo', start: '', due: '2020-01-01' }],
};
const ENV = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon', AI_API_URL: 'https://models.example/v1/chat/completions', AI_API_KEY: 'sk-secret-123', AI_MODEL: 'm' };
const MODEL_OK = { advice: ['Une tâche est en retard.'], tasks: [{ title: 'Intégration', desc: 'Intégrer les maquettes', category: 'developpement' }, { title: 'maquettes', category: 'conception' }] };

/** fetch factice : « ctx » = réponse de ai_context, « model » = réponse du modèle ; chaque appel est consigné. */
function world({ ctxStatus = 200, ctxBody = CTX, modelStatus = 200, modelContent = JSON.stringify(MODEL_OK), modelThrows = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('/rest/v1/rpc/ai_context')) {
      return new Response(JSON.stringify(ctxBody), { status: ctxStatus, headers: { 'Content-Type': 'application/json' } });
    }
    if (modelThrows) throw new Error('boom sk-secret-123');
    return new Response(JSON.stringify({ choices: [{ message: { content: modelContent } }] }), { status: modelStatus, headers: { 'Content-Type': 'application/json' } });
  };
  return { calls, handle: createHandler({ env: ENV, fetchImpl }) };
}
const post = (body, headers = { Authorization: 'Bearer user-token' }) =>
  new Request('http://fn/', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

const origError = console.error; const origLog = console.log;
const logged = [];
console.error = (...a) => logged.push(a.join(' '));

try {
  // --- Validation de la sortie du modèle -------------------------------------------------------------------------
  const r0 = parseReply('Voici :\n```json\n' + JSON.stringify({
    advice: ['  Conseil ', '', 42, 'x'.repeat(500)],
    tasks: [{ title: 'A', category: 'inconnue' }, { title: 'a' }, { title: 'T'.repeat(300), desc: 'd'.repeat(900), category: 'tests' }, { title: 5 }, null,
      { title: 'Maquettes', category: 'conception' }],
  }) + '\n```', ['maquettes']);
  assert.equal(r0.advice.length, 2); assert.equal(r0.advice[0], 'Conseil'); assert.equal(r0.advice[1].length, 300);
  assert.equal(r0.tasks.length, 2, 'doublons, titres invalides et tâche déjà existante écartés');
  assert.equal(r0.tasks[0].category, 'conception', 'catégorie inconnue ramenée à une valeur permise');
  assert.equal(r0.tasks[1].title.length, 120); assert.equal(r0.tasks[1].desc.length, 300);
  assert.equal(parseReply(JSON.stringify({ tasks: Array.from({ length: 20 }, (_, i) => ({ title: 'T' + i })) })).tasks.length, 8, 'au plus 8 tâches');
  for (const bad of ['', 'pas de json', '{cassé', '[1,2]', '{}', JSON.stringify({ advice: [], tasks: [] })]) assert.throws(() => parseReply(bad), undefined, bad);
  const raw = parseReply(JSON.stringify({ advice: ['<img src=x onerror=alert(1)>'], tasks: [] }));
  assert.equal(raw.advice[0], '<img src=x onerror=alert(1)>', 'texte conservé tel quel : c\'est l\'interface qui ne l\'interprète jamais comme du HTML');
  const msgs = buildMessages(CTX);
  assert.equal(msgs[0].role, 'system'); assert.match(msgs[0].content, /DONNÉES/); assert.match(msgs[1].content, /Refonte/);
  origLog('ok  sortie du modèle : liste blanche, tailles plafonnées, doublons écartés, JSON invalide refusé');

  // --- Entrées et authentification -------------------------------------------------------------------------------
  let w = world();
  assert.equal((await w.handle(new Request('http://fn/', { method: 'OPTIONS' }))).status, 204);
  assert.equal((await w.handle(new Request('http://fn/', { method: 'GET' }))).status, 405);
  assert.equal((await w.handle(post({ project: PID }, {}))).status, 401, 'sans jeton');
  assert.equal((await w.handle(post({ project: PID }, { Authorization: 'Basic abc' }))).status, 401);
  assert.equal((await w.handle(post('{pas du json'))).status, 400);
  assert.equal((await w.handle(post({ project: "x'; drop table" }))).status, 400);
  assert.equal((await w.handle(post({}))).status, 400);
  assert.equal(w.calls.length, 0, 'aucun appel sortant tant que la requête est invalide');
  origLog('ok  entrées : méthode, jeton, JSON et identifiant de projet validés avant tout appel');

  // --- Chemin nominal --------------------------------------------------------------------------------------------
  w = world();
  const ok = await w.handle(post({ project: PID }));
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.deepEqual(j.tasks.map((t) => t.title), ['Intégration'], 'la tâche déjà présente (casse différente) est écartée');
  assert.equal(j.advice.length, 1);
  const [c1, c2] = w.calls;
  assert.match(c1.url, /\/rest\/v1\/rpc\/ai_context$/);
  assert.equal(c1.init.headers.Authorization, 'Bearer user-token', 'la base voit l\'identité de l\'appelant');
  assert.deepEqual(JSON.parse(c1.init.body), { p_project: PID });
  assert.equal(c2.url, ENV.AI_API_URL);
  assert.equal(c2.init.headers.Authorization, 'Bearer sk-secret-123');
  const sent = JSON.parse(c2.init.body);
  assert.equal(sent.model, 'm'); assert.match(sent.messages[1].content, /Refonte/);
  assert.ok(!JSON.stringify(j).includes('sk-secret-123') && !JSON.stringify([...ok.headers]).includes('sk-secret-123'), 'la clé du modèle ne sort jamais');
  origLog('ok  nominal : contexte lu avec le jeton de l\'utilisateur, modèle appelé avec la clé serveur, réponse filtrée');

  // --- Refus de la base : non-membre, plafonds -------------------------------------------------------------------
  w = world({ ctxStatus: 400, ctxBody: { code: 'P0001', message: 'Projet introuvable' } });
  let r = await w.handle(post({ project: PID }));
  assert.equal(r.status, 400); assert.equal((await r.json()).error, 'Projet introuvable');
  assert.equal(w.calls.length, 1, 'le modèle n\'est jamais appelé si la base refuse');
  w = world({ ctxStatus: 401, ctxBody: { code: 'PGRST301', message: 'JWT expired' } });
  assert.equal((await w.handle(post({ project: PID }))).status, 401);
  w = world({ ctxStatus: 500, ctxBody: { code: '42883', message: 'function public.ai_context(uuid) does not exist, secret detail' } });
  r = await w.handle(post({ project: PID }));
  assert.equal(r.status, 502); assert.ok(!JSON.stringify(await r.json()).includes('secret detail'), 'pas de détail technique côté client');
  origLog('ok  refus de la base (non-membre, plafond, session) relayés sans appeler le modèle ; erreurs techniques masquées');

  // --- Pannes du modèle, configuration, sorties inexploitables ---------------------------------------------------
  for (const [label, opts, status] of [
    ['modèle en erreur', { modelStatus: 500 }, 502], ['modèle injoignable', { modelThrows: true }, 502],
    ['sortie sans JSON', { modelContent: 'désolé' }, 502], ['sortie vide', { modelContent: '{"advice":[],"tasks":[]}' }, 502],
  ]) {
    w = world(opts); logged.length = 0;
    r = await w.handle(post({ project: PID }));
    const body = JSON.stringify(await r.json());
    assert.equal(r.status, status, label);
    assert.ok(!body.includes('sk-secret-123') && !body.includes('boom'), `${label} : aucune fuite vers le client`);
    assert.ok(logged.length >= 1 && !logged.join('\n').includes('sk-secret-123'), `${label} : journalisé sans la clé`);
  }
  for (const env of [{ ...ENV, AI_API_KEY: '' }, { ...ENV, AI_API_URL: 'http://insecure.example/v1' }, { ...ENV, AI_MODEL: undefined }]) {
    const calls = [];
    const h = createHandler({ env, fetchImpl: async (u) => { calls.push(u); return new Response('{}'); } });
    assert.equal((await h(post({ project: PID }))).status, 503);
    assert.equal(calls.length, 0, 'non configuré (ou HTTP en clair) : aucun appel');
  }
  origLog('ok  pannes du modèle, sortie inexploitable, configuration absente ou en HTTP : erreurs génériques, aucune fuite de clé');

  origLog('\nTOUS LES TESTS DE L\'ASSISTANT OK');
} catch (e) {
  console.error = origError;
  console.error('ÉCHEC :', e);
  process.exit(1);
}
