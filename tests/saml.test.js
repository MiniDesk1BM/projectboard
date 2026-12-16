'use strict';
// Test SAML de bout en bout avec un faux fournisseur d'identité (IdP) local.
// Vérifie le parcours nominal et le rejet des attaques courantes. Usage : node tests/saml.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SignedXml } = require('xml-crypto');
const WebSocket = require('ws');

const root = path.join(__dirname, '..');
const PORT = 3927;
const BASE = `http://127.0.0.1:${PORT}`;
const SP_ENTITY = 'projectboard-sp';
const IDP_ISSUER = 'https://idp.example/entity';
const ACS = `${BASE}/saml/acs`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-saml-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Certificat auto-signé généré via openssl (disponible avec Git for Windows) */
function makeCert(dir, name) {
  const opensslCandidates = ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'];
  const { spawnSync } = require('node:child_process');
  for (const bin of opensslCandidates) {
    const r = spawnSync(bin, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, `${name}.key`),
      '-out', path.join(dir, `${name}.crt`), '-days', '1', '-subj', `/CN=${name}`], { stdio: 'ignore' });
    if (r.status === 0) return { key: fs.readFileSync(path.join(dir, `${name}.key`), 'utf8'), crt: fs.readFileSync(path.join(dir, `${name}.crt`), 'utf8') };
  }
  throw new Error('openssl introuvable');
}
const idp = makeCert(dataDir, 'idp');
const evil = makeCert(dataDir, 'evil');
const b64 = (s) => Buffer.from(s).toString('base64');
const iso = (ms) => new Date(ms).toISOString();

function buildResponse({ requestId, nameId = 'alice@example.com', audience = SP_ENTITY, issuer = IDP_ISSUER, destination = ACS,
  signWith = idp, signAssertion = true, signResponse = true, notOnOrAfterMs = Date.now() + 120000, assertionId = '_a' + crypto.randomBytes(8).toString('hex') }) {
  const now = Date.now();
  const respId = '_r' + crypto.randomBytes(8).toString('hex');
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" Version="2.0" IssueInstant="${iso(now)}">`
    + `<saml:Issuer>${issuer}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified">${nameId}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${iso(notOnOrAfterMs)}" Recipient="${destination}" InResponseTo="${requestId}"/></saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${iso(now - 60000)}" NotOnOrAfter="${iso(notOnOrAfterMs)}"><saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${iso(now)}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
    + '</saml:Assertion>';
  const sign = (xml, ref, key, crt, location) => {
    const sig = new SignedXml({ privateKey: key, publicCert: crt, signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#' });
    sig.addReference({ xpath: `//*[@ID='${ref}']`, transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'], digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256' });
    sig.computeSignature(xml, { location: { reference: location, action: 'after' } });
    return sig.getSignedXml();
  };
  let signedAssertion = assertion;
  if (signAssertion) signedAssertion = sign(assertion, assertionId, signWith.key, signWith.crt, `//*[@ID='${assertionId}']/*[local-name()='Issuer']`);
  let response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${respId}" Version="2.0" IssueInstant="${iso(now)}" Destination="${destination}" InResponseTo="${requestId}">`
    + `<saml:Issuer>${issuer}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${signedAssertion}</samlp:Response>`;
  if (signResponse) response = sign(response, respId, signWith.key, signWith.crt, `/*[local-name()='Response']/*[local-name()='Issuer']`);
  return response;
}

const inflate = (b64req) => require('node:zlib').inflateRawSync(Buffer.from(b64req, 'base64')).toString('utf8');

/* Parcours « login » : GET /login -> redirection IdP (lit l'ID de requête) -> renvoie l'ID, le RelayState et le cookie de login */
async function startLogin() {
  const r = await fetch(`${BASE}/login`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location'));
  assert.equal(loc.origin + loc.pathname, 'https://idp.example/sso');
  const relay = loc.searchParams.get('RelayState');
  const xml = inflate(loc.searchParams.get('SAMLRequest'));
  const requestId = /ID="([^"]+)"/.exec(xml)[1];
  const setCookie = r.headers.getSetCookie().find((c) => c.startsWith('pb_login='));
  assert.ok(/HttpOnly/i.test(setCookie), 'cookie de login HttpOnly');
  return { relay, requestId, cookie: setCookie.split(';')[0] };
}

async function postAcs({ samlResponse, relay, cookie }) {
  const body = new URLSearchParams({ SAMLResponse: b64(samlResponse), RelayState: relay });
  return fetch(ACS, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) }, body });
}
const sessionCookie = (r) => (r.headers.getSetCookie().find((c) => c.startsWith('pb_session=')) || '').split(';')[0];

function wsClient(cookie, origin = BASE) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) } });
  const inbox = [];
  ws.on('message', (d) => inbox.push(JSON.parse(d)));
  return {
    ws, inbox,
    done: new Promise((res) => { ws.on('close', (code) => res(code)); ws.on('error', () => res('error')); }),
    open: () => new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); }),
  };
}

const srv = spawn(process.execPath, ['server.js'], {
  cwd: root, stdio: 'ignore',
  env: {
    ...process.env, PORT: String(PORT), DATA_DIR: dataDir, PUBLIC_URL: BASE,
    SAML_ENTRY_POINT: 'https://idp.example/sso', SAML_SP_ENTITY_ID: SP_ENTITY, SAML_IDP_ISSUER: IDP_ISSUER,
    SAML_IDP_CERT: idp.crt.replace(/\n/g, '\\n'),
  },
});

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${BASE}/healthz`)).ok) return; } catch (e) { /* pas prêt */ }
    await sleep(200);
  }
  throw new Error('serveur non démarré');
}

(async () => {
  await waitReady();

  // 1. Sans session : redirection vers /login, pas de ressources applicatives, pas de WebSocket
  let r = await fetch(`${BASE}/`, { redirect: 'manual' });
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/login');
  assert.equal((await fetch(`${BASE}/app.js`)).status, 401);
  const anon = wsClient(null); await anon.open();
  assert.equal(await anon.done, 4001);
  console.log('ok  sans session : redirection /login, app.js 401, WebSocket refusée (4001)');

  // 2. Parcours nominal
  let l = await startLogin();
  r = await postAcs({ samlResponse: buildResponse({ requestId: l.requestId }), relay: l.relay, cookie: l.cookie });
  assert.equal(r.status, 302, 'connexion nominale');
  const sess = sessionCookie(r);
  assert.ok(sess);
  assert.ok(/HttpOnly/i.test(r.headers.getSetCookie().find((c) => c.startsWith('pb_session='))));
  assert.equal((await fetch(`${BASE}/app.js`, { headers: { Cookie: sess } })).status, 200);
  const a = wsClient(sess); await a.open();
  a.ws.send(JSON.stringify({ type: 'hello', page: 'home' }));
  await sleep(400);
  const welcome = a.inbox.find((m) => m.type === 'welcome');
  assert.ok(welcome && welcome.me.pseudo && welcome.me.icon && welcome.auth === 'saml');
  console.log('ok  connexion SAML nominale :', welcome.me.icon, welcome.me.pseudo);
  // 3. Le même sujet retrouve la même identité
  l = await startLogin();
  r = await postAcs({ samlResponse: buildResponse({ requestId: l.requestId }), relay: l.relay, cookie: l.cookie });
  const b = wsClient(sessionCookie(r)); await b.open();
  b.ws.send(JSON.stringify({ type: 'hello', page: 'home' }));
  await sleep(400);
  assert.equal(b.inbox.find((m) => m.type === 'welcome').me.id, welcome.me.id);
  console.log('ok  même utilisateur SSO = même identité');

  // 4. Attaques : toutes doivent être refusées (403) sans créer de session
  const attacks = {
    'signature d’un autre certificat (IdP usurpé)': (id) => buildResponse({ requestId: id, signWith: evil }),
    'assertion non signée': (id) => buildResponse({ requestId: id, signAssertion: false, signResponse: false }),
    'mauvais destinataire (audience)': (id) => buildResponse({ requestId: id, audience: 'autre-sp' }),
    'mauvais émetteur (issuer)': (id) => buildResponse({ requestId: id, issuer: 'https://evil.example/entity' }),
    'assertion expirée': (id) => buildResponse({ requestId: id, notOnOrAfterMs: Date.now() - 3600e3 }),
    'InResponseTo inconnu (réponse non sollicitée)': () => buildResponse({ requestId: '_unknown' + crypto.randomBytes(4).toString('hex') }),
  };
  for (const [name, make] of Object.entries(attacks)) {
    const lg = await startLogin();
    const resp = await postAcs({ samlResponse: make(lg.requestId), relay: lg.relay, cookie: lg.cookie });
    assert.equal(resp.status, 403, name);
    assert.equal(sessionCookie(resp), '', name + ' : aucune session');
    console.log('ok  refusé :', name);
  }

  // 5. Altération du contenu après signature
  l = await startLogin();
  const good = buildResponse({ requestId: l.requestId });
  const tampered = good.replace('alice@example.com', 'admin@example.com');
  assert.notEqual(good, tampered);
  r = await postAcs({ samlResponse: tampered, relay: l.relay, cookie: l.cookie });
  assert.equal(r.status, 403); assert.equal(sessionCookie(r), '');
  console.log('ok  refusé : contenu modifié après signature');

  // 6. Rejeu de la même réponse
  l = await startLogin();
  const once = buildResponse({ requestId: l.requestId });
  r = await postAcs({ samlResponse: once, relay: l.relay, cookie: l.cookie });
  assert.equal(r.status, 302);
  const l2 = await startLogin();
  r = await postAcs({ samlResponse: once, relay: l2.relay, cookie: l2.cookie });
  assert.equal(r.status, 403);
  r = await postAcs({ samlResponse: once, relay: l.relay, cookie: l.cookie });
  assert.equal(r.status, 403);
  console.log('ok  refusé : rejeu d’une réponse déjà utilisée');

  // 7. Login CSRF : réponse sans cookie de login, ou avec un RelayState différent
  l = await startLogin();
  r = await postAcs({ samlResponse: buildResponse({ requestId: l.requestId }), relay: l.relay, cookie: null });
  assert.equal(r.status, 403);
  l = await startLogin();
  r = await postAcs({ samlResponse: buildResponse({ requestId: l.requestId }), relay: 'autre-relais', cookie: l.cookie });
  assert.equal(r.status, 403);
  console.log('ok  refusé : « login CSRF » (cookie absent ou RelayState différent)');

  // 8. Cookie de session forgé / aléatoire
  const forged = 'pb_session=' + crypto.randomBytes(32).toString('hex');
  assert.equal((await fetch(`${BASE}/app.js`, { headers: { Cookie: forged } })).status, 401);
  const f = wsClient(forged); await f.open();
  assert.equal(await f.done, 4001);
  console.log('ok  refusé : cookie de session forgé');

  // 9. Origine non autorisée avec une session valide (détournement de WebSocket)
  const x = wsClient(sess, 'http://evil.example');
  await assert.rejects(x.open());
  console.log('ok  refusé : WebSocket depuis une origine étrangère, même avec session valide');

  // 10. Un client non authentifié ne peut pas usurper un token de « dev »
  const dev = wsClient(null); await dev.open();
  dev.ws.send(JSON.stringify({ type: 'hello', token: 'x'.repeat(64) }));
  assert.equal(await dev.done, 4001);

  // 11. Déconnexion : /logout exige l'origine, supprime la session et ferme les WebSocket
  r = await fetch(`${BASE}/logout`, { method: 'POST', headers: { Cookie: sess, Origin: 'http://evil.example' } });
  assert.equal(r.status, 403);
  assert.equal((await fetch(`${BASE}/app.js`, { headers: { Cookie: sess } })).status, 200);
  r = await fetch(`${BASE}/logout`, { method: 'POST', headers: { Cookie: sess, Origin: BASE } });
  assert.equal(r.status, 204);
  assert.equal(await a.done, 4001);
  assert.equal((await fetch(`${BASE}/app.js`, { headers: { Cookie: sess } })).status, 401);
  console.log('ok  déconnexion : refusée depuis une origine étrangère, sinon session détruite et WebSocket fermée');

  // 12. Base de données : aucun identifiant SSO en clair, aucune session en clair
  await sleep(500);
  const raw = fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8');
  assert.ok(!raw.includes('alice@example.com'), 'identifiant SSO absent de la base');
  assert.ok(!raw.includes(sess.split('=')[1]), 'jeton de session absent de la base');
  console.log('ok  base de données : ni identifiant SSO ni jeton de session en clair');

  // 13. Métadonnées SP et sondes
  r = await fetch(`${BASE}/saml/metadata`);
  assert.equal(r.status, 200);
  assert.ok((await r.text()).includes(ACS));
  assert.equal((await fetch(`${BASE}/healthz`)).status, 200);
  console.log('ok  métadonnées SP et /healthz');

  console.log('\nTOUS LES TESTS SAML OK');
})().catch((e) => { console.error('ECHEC :', e); process.exitCode = 1; }).finally(() => {
  srv.kill();
  setTimeout(() => { fs.rmSync(dataDir, { recursive: true, force: true }); process.exit(); }, 400);
});
