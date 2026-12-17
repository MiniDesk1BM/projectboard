# AGENTS.md

This file provides guidance to agents when working with code in this repository.

## Commandes
- `npm test` : `npm run check` (`node --check`), puis `tests/sql.test.cjs`, `tests/ai.test.mjs`, `tests/store.test.mjs`, `tests/ui.test.mjs`. Pas de linter ni de build.
- `tests/ui.test.mjs` pilote Edge/Chrome headless via CDP (chemin cherché automatiquement, sinon variable `EDGE_PATH` ; sans navigateur, le test est ignoré). Captures dans `.bob/tmp/ui/` (ignoré par Git).
- Aucun serveur à lancer : le site est statique (`web/`). Les tests démarrent un Supabase local sur un port libre en `127.0.0.1`.
- `package.json` est en `"type": "module"` : le test SQL est donc en `.cjs`.

## Architecture
- Site 100 % statique (`web/`, modules ES, aucun bundler ni dépendance d'exécution) publié sur GitHub Pages ; backend = Supabase (Postgres + connexions anonymes).
- Le navigateur n'accède **jamais** aux tables : RLS activé sans politique, droits retirés. Tout passe par des fonctions SQL `SECURITY DEFINER` (`search_path = ''`) de `supabase/schema.sql`, accordées au seul rôle `authenticated`. Toute nouvelle fonction doit être ajoutée à la liste de `grant execute` en bas du fichier, et à `TYPES` dans `tests/local-supabase.mjs`.
- `web/api.js` : GoTrue anonyme + `/rpc`. `ApiError.kind` ∈ `network | auth | config | rejected` ; seul `rejected` (SQLSTATE `P0001`) est un refus métier lisible.
- `web/store.js` : vue optimiste + file d'envoi (`outbox`, persistée dans localStorage), regroupement des modifications, relance avec délai croissant, synchronisation par interrogation (`sync` incrémental via `rev`). `web/app.js` n'affiche que : toute écriture passe par le magasin.
- Modifications simultanées : chaque tâche/définition porte `version` et `fv` (version par champ). Le client envoie les seuls champs modifiés avec leur version de base ; le serveur fusionne les champs différents et renvoie `conflict` si le même champ a changé. Le conflit n'écrase rien : l'utilisateur choisit (`resolveConflict`).
- Invitations : jeton de 64 hexadécimaux, seul son SHA-256 est stocké ; verrou de ligne du projet = usage unique. Le jeton voyage dans le fragment d'URL (`#/join/<jeton>`), jamais envoyé au serveur par la navigation.
- `web/config.js` ne contient que des valeurs publiques (URL, clé publishable). Le workflow Pages le régénère depuis les variables du dépôt (`SUPABASE_URL`, `SUPABASE_KEY`, `GIPHY_KEY`). Ne jamais y mettre une clé `secret` / `service_role` (l'interface la refuse).
- Assistant IA : `web/` n'appelle que `/functions/v1/ai-assist` (via `api.fn`, jamais relancé, hors file d'envoi). La fonction `supabase/functions/ai-assist/` (`handler.mjs` testable sous Node, `index.ts` = entrée Deno) lit le contexte par la fonction SQL `ai_context` **avec le jeton de l'appelant** (appartenance au projet + plafonds + contexte minimal sans pseudo ni identifiant), puis appelle le modèle avec `AI_API_URL` (HTTPS), `AI_API_KEY`, `AI_MODEL`, secrets de la fonction : **jamais dans le dépôt, ni dans `web/config.js`, ni dans les variables Pages**. La sortie du modèle est filtrée par `parseReply` (liste blanche) et n'est affichée que comme texte. Les tests réutilisent le vrai handler avec un faux modèle (`srv.model.reply` / `srv.model.seen`).


## Conventions non évidentes
- Construire le DOM avec `h(tag, props, ...kids)` dans `app.js`, jamais `innerHTML`. La CSP (balise `<meta>` de `index.html`) interdit scripts et styles en ligne ; tout nouveau domaine appelé doit être ajouté à `connect-src` / `img-src`.
- Les identifiants de projet et de tâche sont générés par le client (`crypto.randomUUID`) pour rendre les créations idempotentes en cas de relance.
- Équipe d'un projet : 1 à 10 membres, invitations en attente comprises ; le propriétaire ne peut ni être retiré ni quitter (il supprime le projet).
- Messages, commentaires et journaux sont en français.
- Tests : PGlite n'a qu'une connexion, donc la vraie concurrence (verrous) n'y est pas testable ; ne pas écrire de test qui prétende le contraire. Le magasin tourne dans les tests avec minuteries neutralisées : on pilote `syncNow()` / `flush()` à la main, et les pannes sont injectées par nom de fonction (`faults.failName`).
- `srv.expireTokens()` / `revokeRefreshTokens()` touchent tous les navigateurs du serveur local : les placer en fin de scénario.
- Sous Windows PowerShell, `Set-Content`/`Get-Content` réécrivent l'encodage (BOM, accents) : modifier les fichiers avec les outils d'édition, pas par script.
