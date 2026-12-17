// Edge Function « ai-assist » : le navigateur n'a jamais la clé du modèle.
//   1. exige le jeton de l'utilisateur (Authorization) ;
//   2. appelle la fonction SQL ai_context AVEC ce jeton : appartenance au projet + plafonds d'usage vérifiés par la base ;
//   3. interroge le modèle (API compatible « chat completions », HTTPS obligatoire) avec ce seul contexte ;
//   4. valide la réponse (liste blanche) avant de la renvoyer. Les erreurs détaillées restent dans les journaux serveur.
// Variables (secrets de la fonction, jamais dans le dépôt) : AI_API_URL, AI_API_KEY, AI_MODEL, ALLOWED_ORIGIN (optionnel).
// SUPABASE_URL et SUPABASE_ANON_KEY sont fournies par Supabase.
import { buildMessages, parseReply } from './logic.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const log = (level, msg, extra = {}) => console[level === 'error' ? 'error' : 'log'](JSON.stringify({ level, fn: 'ai-assist', msg, ...extra }));

export function createHandler({ env, fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 25000 }) {
  const cors = {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info',
    'Access-Control-Max-Age': '600',
  };
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors } });

  return async function handle(req) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return json(405, { error: 'Méthode non autorisée' });

    const auth = req.headers.get('authorization') || '';
    if (!/^Bearer \S+$/.test(auth)) return json(401, { error: 'Non authentifié' });
    let body;
    try { body = await req.json(); } catch (e) { return json(400, { error: 'Requête invalide' }); }
    const project = body && body.project;
    if (typeof project !== 'string' || !UUID_RE.test(project)) return json(400, { error: 'Requête invalide' });

    const apiUrl = env.AI_API_URL;
    if (!apiUrl || !env.AI_API_KEY || !env.AI_MODEL || !/^https:\/\//i.test(apiUrl)) {
      log('error', 'assistant non configuré (AI_API_URL en HTTPS, AI_API_KEY, AI_MODEL)');
      return json(503, { error: 'Assistant non configuré' });
    }

    // 1. Contexte + contrôle d'accès + plafonds, décidés par la base avec l'identité de l'appelant.
    let ctx;
    try {
      const r = await fetchImpl(`${env.SUPABASE_URL}/rest/v1/rpc/ai_context`, {
        method: 'POST',
        headers: { apikey: env.SUPABASE_ANON_KEY || req.headers.get('apikey') || '', Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_project: project }),
        signal: AbortSignal.timeout(10000),
      });
      const j = await r.json().catch(() => null);
      if (r.status === 401) return json(401, { error: 'Session refusée' });
      if (!r.ok) {
        if (j && j.code === 'P0001' && typeof j.message === 'string') return json(400, { error: j.message });
        log('error', 'ai_context refusé', { status: r.status, code: j && j.code });
        return json(502, { error: 'Assistant indisponible' });
      }
      ctx = j;
    } catch (e) {
      log('error', 'ai_context injoignable', { name: e && e.name });
      return json(502, { error: 'Assistant indisponible' });
    }

    // 2. Modèle.
    let content;
    try {
      const r = await fetchImpl(apiUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.AI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: env.AI_MODEL, messages: buildMessages(ctx), temperature: 0.4, max_tokens: 1200 }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!r.ok) {
        log('error', 'modèle : réponse en erreur', { status: r.status });
        return json(502, { error: 'Assistant indisponible' });
      }
      const j = await r.json();
      content = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    } catch (e) {
      log('error', 'modèle injoignable', { name: e && e.name });
      return json(502, { error: 'Assistant indisponible' });
    }

    // 3. Validation de la sortie.
    try {
      return json(200, parseReply(content, (ctx.tasks || []).map((t) => t.title || '')));
    } catch (e) {
      log('error', 'réponse du modèle inexploitable', { reason: e.message });
      return json(502, { error: 'Réponse de l’assistant inexploitable, réessayez' });
    }
  };
}
