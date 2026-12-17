// Serveur Supabase local pour les tests : même interface HTTP que le vrai (GoTrue + PostgREST /rpc),
// avec le VRAI schéma SQL exécuté dans PGlite. Écoute uniquement sur 127.0.0.1.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createHandler } from '../supabase/functions/ai-assist/handler.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const TYPES = {
  sync: [['p_known', 'jsonb']], create_project: [['p_id', 'uuid'], ['p_data', 'jsonb'], ['p_seed', 'boolean']],
  update_project: [['p_id', 'uuid'], ['p_base', 'int'], ['p_patch', 'jsonb'], ['p_force', 'boolean']], delete_project: [['p_id', 'uuid']],
  set_member_role: [['p_project', 'uuid'], ['p_user', 'uuid'], ['p_role', 'text']], remove_member: [['p_project', 'uuid'], ['p_user', 'uuid']],
  leave_project: [['p_project', 'uuid']], create_invite: [['p_project', 'uuid'], ['p_role', 'text'], ['p_days', 'int']],
  list_invites: [['p_project', 'uuid']], revoke_invite: [['p_invite', 'uuid']], redeem_invite: [['p_token', 'text']],
  create_task: [['p_project', 'uuid'], ['p_id', 'uuid'], ['p_data', 'jsonb']],
  update_task: [['p_task', 'uuid'], ['p_base', 'int'], ['p_patch', 'jsonb'], ['p_force', 'boolean']],
  delete_task: [['p_task', 'uuid'], ['p_base', 'int'], ['p_force', 'boolean']],
  post_message: [['p_project', 'uuid'], ['p_body', 'text'], ['p_gif', 'text']], chat_poll: [['p_project', 'uuid'], ['p_after', 'bigint']],
  ai_context: [['p_project', 'uuid']],
};

export async function startLocalSupabase({ port = 0 } = {}) {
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
  await db.exec(fs.readFileSync(path.join(here, '..', 'supabase', 'schema.sql'), 'utf8'));

  const KEY = 'test-publishable-key';
  const tokens = new Map();     // access_token -> { uid, exp }
  const refreshes = new Map();  // refresh_token -> uid
  const stats = { rpc: 0, signups: 0, refreshes: 0, byName: {} };
  const faults = { failNext: 0, status: 503, delayMs: 0, offline: false, failName: null, failNameTimes: 0, anonymousDisabled: false };
  let lock = Promise.resolve();
  let assistant;   // Edge Function « ai-assist » (créée une fois le port connu)

  const issue = (uid, ttl = 3600) => {
    const access = crypto.randomBytes(24).toString('hex');
    const refresh = crypto.randomBytes(24).toString('hex');
    tokens.set(access, { uid, exp: Date.now() + ttl * 1000 });
    refreshes.set(refresh, uid);
    return { access_token: access, refresh_token: refresh, expires_in: ttl, token_type: 'bearer', user: { id: uid } };
  };

  async function runRpc(uid, name, args) {
    const spec = TYPES[name];
    if (!spec) return { status: 404, body: { code: 'PGRST202', message: 'Could not find the function' } };
    const params = spec.filter(([k]) => Object.hasOwn(args, k));
    const sql = `select public.${name}(${params.map(([k], i) => `${k} => $${i + 1}::${spec.find(([n]) => n === k)[1]}`).join(', ')}) as r`;
    const values = params.map(([k]) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]));
    const run = lock.then(async () => {
      await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid}', false); set role authenticated;`);
      try {
        const res = await db.query(sql, values);
        return { status: 200, body: res.rows[0].r };
      } catch (e) {
        const code = e.code || '';
        return { status: code === 'P0001' ? 400 : 403, body: { code, message: String(e.message) } };
      } finally {
        await db.exec('reset role');
      }
    });
    lock = run.catch(() => {});
    return run;
  }

  // Le vrai Supabase répond aux requêtes « preflight » CORS : le local fait de même (les tests d'interface tournent dans un navigateur).
  const cors = {
    'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info', 'Access-Control-Max-Age': '600',
  };
  const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(body)); };
      try {
        if (faults.delayMs) await new Promise((r) => setTimeout(r, faults.delayMs));
        if (faults.offline) return req.socket.destroy();
        const url = new URL(req.url, 'http://x');
        let body = {};
        try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch (e) { return send(400, { message: 'bad json' }); }
        if (req.headers.apikey !== KEY) return send(401, { message: 'Invalid API key' });

        if (url.pathname === '/auth/v1/signup') {
          if (faults.anonymousDisabled) return send(422, { code: 'anonymous_provider_disabled', msg: 'Anonymous sign-ins are disabled' });
          stats.signups += 1;
          const uid = crypto.randomUUID();
          await db.query('insert into auth.users (id) values ($1)', [uid]);
          return send(200, issue(uid));
        }
        if (url.pathname === '/auth/v1/token') {
          stats.refreshes += 1;
          const uid = refreshes.get(body.refresh_token);
          if (!uid) return send(400, { code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
          return send(200, issue(uid));
        }
        if (url.pathname === '/functions/v1/ai-assist') {
          // Le VRAI code de l'Edge Function, avec un faux modèle : le contexte est lu par la vraie fonction SQL, avec le jeton de l'appelant.
          const r = await assistant(new Request(url, { method: 'POST', headers: req.headers, body: JSON.stringify(body) }));
          return send(r.status, await r.json());
        }
        const m = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(url.pathname);
        if (m) {
          const auth = /^Bearer (.+)$/.exec(req.headers.authorization || '');
          const t = auth && tokens.get(auth[1]);
          if (!t || t.exp < Date.now()) return send(401, { code: 'PGRST301', message: 'JWT expired' });
          if (faults.failName === m[1] && faults.failNameTimes > 0) { faults.failNameTimes -= 1; return send(faults.status, { message: 'injected' }); }
          if (faults.failNext > 0) { faults.failNext -= 1; return send(faults.status, { message: 'injected' }); }
          stats.rpc += 1;
          stats.byName[m[1]] = (stats.byName[m[1]] || 0) + 1;
          const r = await runRpc(t.uid, m[1], body);
          return send(r.status, r.body);
        }
        return send(404, { message: 'not found' });
      } catch (e) {
        send(500, { message: 'local server error' });
      }
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  const model = { reply: null, seen: [] };   // réponse du faux modèle (null = réponse par défaut) ; requêtes reçues
  assistant = createHandler({
    env: { SUPABASE_URL: origin, SUPABASE_ANON_KEY: KEY, AI_API_URL: 'https://model.test/v1/chat/completions', AI_API_KEY: 'test-model-key', AI_MODEL: 'test' },
    fetchImpl: (u, init) => {
      if (String(u) === 'https://model.test/v1/chat/completions') {
        model.seen.push(JSON.parse(init.body));
        const content = model.reply || JSON.stringify({
          advice: ['Planifiez des échéances pour les tâches sans date.'],
          tasks: [{ title: 'Rédiger la recette', desc: 'Liste des cas à vérifier', category: 'tests' }, { title: 'Maquettes', category: 'conception' }],
        });
        return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }));
      }
      return globalThis.fetch(u, init);
    },
  });
  return {
    url: origin, key: KEY, db, stats, faults, model,
    expireTokens: () => { for (const t of tokens.values()) t.exp = 0; },
    revokeRefreshTokens: () => refreshes.clear(),
    async close() { server.closeAllConnections(); await new Promise((r) => server.close(r)); await db.close(); },
  };
}
