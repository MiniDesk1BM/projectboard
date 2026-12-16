# AGENTS.md

This file provides guidance to agents when working with code in this repository.

## Commandes
- `npm run dev` : serveur local sans authentification (`--dev-auth`, 127.0.0.1 uniquement, port 3000).
- `npm test` : 3 suites enchaînées (`integration`, `saml`, `code`). Une seule : `node tests/saml.test.js`. Pas de linter ni de build.
- Chaque suite lance son propre serveur sur un port fixe (3917 / 3927 / 3928) avec un `DATA_DIR` temporaire : ne pas les exécuter en parallèle, et libérer ces ports avant.
- `tests/saml.test.js` a besoin d'`openssl` (celui de Git for Windows est cherché en secours) et de `xml-crypto`, qui vient de `@node-saml/node-saml` : ne pas l'ajouter aux dépendances.

## Architecture
- Aucun framework ni bundler : `server.js` (HTTP + WebSocket + SAML), `app.js` (client, IIFE unique), `index.html`, `styles.css`. Seules dépendances : `ws` et `@node-saml/node-saml`, en versions exactes.
- Tout le temps réel passe par un seul WebSocket `/ws` ; les messages client sont dans l'objet `HANDLERS` de `server.js`. Les erreurs de validation se lèvent avec `fail('message')` (classe `Reject`) : le client les reçoit en `{type:'error'}`. Toute autre exception est journalisée, jamais renvoyée au client.
- Trois modes d'authentification exclusifs, choisis par option de ligne de commande : `--dev-auth` (anonyme, local), `--access-code` (code partagé via `ACCESS_CODE`, ≥ 16 caractères, 127.0.0.1 uniquement, derrière un tunnel), sinon SAML (variables `PUBLIC_URL`, `SAML_*` obligatoires, sinon arrêt au démarrage).
- La base est un unique fichier JSON (`data/db.json`), réécrit en différé. Jetons et sessions n'y sont stockés que hachés. En SAML, l'identité est le hash de `issuer|nameID`, jamais le nameID en clair.
- Présence, chat, curseurs et cache anti-rejeu SAML sont en mémoire : une seule instance possible.

## Conventions non évidentes
- Client : construire le DOM avec `h(tag, props, ...kids)` dans `app.js`, jamais `innerHTML` (la CSP interdit aussi les scripts et styles en ligne).
- Toute entrée client passe par les validateurs `str()`, `id()` et `PAGE_RE` de `server.js` ; les identifiants sont 16 caractères hexadécimaux.
- Le serveur refuse `0.0.0.0` : `HOST` vaut `127.0.0.1`, `auto` (première IPv4 non-loopback) ou une adresse précise.
- L'origine HTTP et WebSocket est vérifiée (`originAllowed`) ; un nouvel appel `POST` sensible doit la contrôler aussi.
- Équipe d'un projet : 1 à 10 membres, le créateur y est toujours inclus.
- Messages, commentaires et journaux sont en français. Le journal est du JSON structuré (`log()`), sans jeton ni donnée d'identité.
- Dans les tests, `wait()` renvoie le premier message déjà reçu qui correspond : utiliser `last(client, type)` ou un filtre précis quand plusieurs messages du même type existent.
- Sous Windows PowerShell, `Set-Content`/`Get-Content` réécrivent l'encodage (BOM, accents) : modifier les fichiers avec les outils d'édition, pas par script.
