// Client minimal pour Supabase : connexion anonyme (GoTrue) et appels de fonctions (PostgREST /rpc).
// Sans dépendance : le site reste statique et n'exécute que du code de ce dépôt.
//
// Erreurs (ApiError.kind) :
//   network  : réseau indisponible, délai dépassé, 429/5xx -> on réessaiera
//   auth     : jeton refusé même après renouvellement      -> on réessaiera
//   config   : Supabase mal configuré (URL, connexions anonymes désactivées, schéma absent) -> inutile de réessayer
//   rejected : refus métier (message lisible, levé par une fonction SQL)  -> l'opération est abandonnée

export class ApiError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
  }
}

const SESSION_KEY = 'pb.session.v1';

export function createApi({ url, key, storage = null, fetchImpl, timeoutMs = 15000, now = Date.now }) {
  const doFetch = fetchImpl || ((...a) => globalThis.fetch(...a));
  const base = String(url || '').replace(/\/+$/, '');
  let session = readSession();
  let authPromise = null;

  function readSession() {
    try {
      const s = JSON.parse((storage && storage.getItem(SESSION_KEY)) || 'null');
      return s && typeof s.access_token === 'string' && typeof s.refresh_token === 'string' ? s : null;
    } catch (e) {
      return null;
    }
  }
  function saveSession(s) {
    session = s;
    try {
      if (storage) { if (s) storage.setItem(SESSION_KEY, JSON.stringify(s)); else storage.removeItem(SESSION_KEY); }
    } catch (e) { /* stockage indisponible : la session reste valable pour cet onglet */ }
  }

  async function http(path, body, token) {
    let res;
    try {
      res = await doFetch(base + path, {
        method: 'POST',
        headers: { apikey: key, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        credentials: 'omit',
        cache: 'no-store',
      });
    } catch (e) {
      throw new ApiError('network', 'Réseau indisponible');
    }
    let json = null;
    try { json = await res.json(); } catch (e) { json = null; }
    return { res, json };
  }

  const toSession = (j) => ({
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    expires_at: now() + Math.max(60, Number(j.expires_in) || 3600) * 1000,
    user_id: j.user && j.user.id,
  });

  async function signUp() {
    const { res, json } = await http('/auth/v1/signup', { data: {} });
    if (res.ok && json && json.access_token) { saveSession(toSession(json)); return session; }
    if (res.status >= 500 || res.status === 429) throw new ApiError('network', 'Service indisponible');
    throw new ApiError('config', 'Connexion impossible : activez « Allow anonymous sign-ins » dans Supabase (Authentication > Sign In / Providers).');
  }

  async function refresh() {
    const { res, json } = await http('/auth/v1/token?grant_type=refresh_token', { refresh_token: session.refresh_token });
    if (res.ok && json && json.access_token) { saveSession(toSession(json)); return session; }
    if (res.status >= 500 || res.status === 429) throw new ApiError('network', 'Service indisponible');
    saveSession(null);   // jeton de renouvellement refusé : l'identité de cet appareil est perdue
    return signUp();
  }

  function ensureSession(force = false) {
    if (!force && session && session.expires_at - 60000 > now()) return Promise.resolve(session);
    if (!authPromise) {
      authPromise = (session ? refresh() : signUp()).finally(() => { authPromise = null; });
    }
    return authPromise;
  }

  async function rpc(name, args = {}, retried = false) {
    const s = await ensureSession(retried);
    const { res, json } = await http(`/rest/v1/rpc/${name}`, args, s.access_token);
    if (res.ok) return json;
    if (res.status === 401 && !retried) return rpc(name, args, true);
    if (res.status === 401) throw new ApiError('auth', 'Session refusée');
    if (res.status >= 500 || res.status === 429 || res.status === 408) throw new ApiError('network', 'Service indisponible');
    if (json && json.code === 'P0001' && typeof json.message === 'string') throw new ApiError('rejected', json.message);
    if (res.status === 404 || (json && /^PGRST20[0-9]$/.test(json.code || ''))) {
      throw new ApiError('config', 'Base non initialisée : exécutez supabase/schema.sql dans Supabase.');
    }
    throw new ApiError('rejected', 'Opération refusée');
  }

  // Edge Function (ex. assistant IA) : même jeton que les appels /rpc. Pas de relance automatique (l'appel est lent et facturé).
  async function fn(name, args = {}, retried = false) {
    const s = await ensureSession(retried);
    const { res, json } = await http(`/functions/v1/${name}`, args, s.access_token);
    if (res.ok && json) return json;
    if (res.status === 401 && !retried) return fn(name, args, true);
    if (res.status === 404) throw new ApiError('config', 'Assistant non déployé : voir le README (Edge Function ai-assist).');
    throw new ApiError('rejected', json && typeof json.error === 'string' ? json.error : 'Assistant indisponible');
  }

  return { rpc, fn, ensureSession, userId: () => (session ? session.user_id : null), hasSession: () => Boolean(session) };
}
