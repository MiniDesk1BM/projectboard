# ProjectBoard

Tableau de bord collaboratif de gestion de projets, dans l'esprit de Trello. Il tourne sur un seul serveur Node.js, sans framework ni base de données externe.

## Fonctionnalités

- **Création de projet guidée** : définition du projet (nom, objectifs, priorité), puis constitution de l'équipe (1 à 10 collaborateurs, avec un rôle chacun).
- **Tableau de tâches** : colonnes À faire / En cours / Fait, avec des catégories Conception, Développement et Tests, et l'affectation aux membres.
- **Planning** : diagramme de Gantt construit à partir des dates des tâches.
- **Progression** : calculée en continu à partir de l'état des tâches.
- **Temps réel** : curseurs partagés sur la même page, liste des utilisateurs connectés (icône et pseudo), chat présent sur tous les écrans, avec recherche de GIF (Giphy).
- **Pseudos animaliers** : à la première connexion, chacun reçoit un pseudo aléatoire de 2 à 3 noms d'animaux mélangés et une icône.
- **Confidentialité** : un projet n'est visible que de ses membres.

## Démarrage rapide (local)

Prérequis : Node.js 20 ou plus récent.

```bash
npm ci
npm run dev
```

Ouvrez http://127.0.0.1:3000. Ce mode **n'a aucune authentification** : il est réservé à l'essai sur sa propre machine, et le serveur refuse de s'y lier ailleurs que sur `127.0.0.1`. Pour tester à plusieurs, ouvrez plusieurs onglets ou navigateurs.

## Modes d'authentification

Le mode se choisit au lancement (`node server.js [option]`).

| Mode | Usage | Remarque |
|---|---|---|
| `--dev-auth` | Essai local | Aucune authentification. 127.0.0.1 uniquement. |
| `--access-code` | Essai en petit groupe derrière un tunnel HTTPS | Un code d'accès partagé (`ACCESS_CODE`, 16 caractères minimum). L'identité de chacun n'est pas vérifiée. 127.0.0.1 uniquement. |
| *(par défaut)* SAML 2.0 | Mise en ligne | Voir ci-dessous. Une identité par utilisateur du fournisseur d'identité. |

### Variables d'environnement (mode SAML)

| Variable | Rôle |
|---|---|
| `PUBLIC_URL` | URL publique de l'application (HTTPS obligatoire) |
| `SAML_ENTRY_POINT` | URL de connexion du fournisseur d'identité (HTTPS) |
| `SAML_SP_ENTITY_ID` | Identifiant du service (côté application) |
| `SAML_IDP_ISSUER` | Identifiant (entityID) du fournisseur d'identité |
| `SAML_IDP_CERT` | Certificat de signature de l'IdP, au format PEM, retours à la ligne échappés (`\n`) |
| `SAML_WANT_RESPONSE_SIGNED` | `false` pour ne pas exiger la signature de la réponse (l'assertion reste obligatoirement signée) |

Variables communes : `PORT` (3000 par défaut), `HOST` (`127.0.0.1`, `auto` ou une adresse précise ; `0.0.0.0` est refusé), `DATA_DIR`, `ALLOWED_ORIGINS`, `GIPHY_API_KEY` (active les GIF), `TLS_CERT` et `TLS_KEY` (TLS 1.2 minimum).

Côté fournisseur d'identité, déclarez l'URL ACS `<PUBLIC_URL>/saml/acs` et l'entity ID `SAML_SP_ENTITY_ID`. Les métadonnées du service sont servies sur `/saml/metadata`.

Ne mettez jamais ces valeurs dans Git : utilisez les variables d'environnement ou un gestionnaire de secrets.

## Déploiement

- [`DEPLOY.md`](DEPLOY.md) décrit un déploiement sur IBM Cloud Code Engine (compte payant) et un essai temporaire par tunnel Cloudflare.
- [`Dockerfile`](Dockerfile) : image Red Hat `ubi9/nodejs-24-minimal`, utilisateur non-root, liaison sur l'adresse interne du conteneur.

**Une seule instance** doit tourner : la présence, le chat et la protection contre le rejeu SAML sont conservés en mémoire. Les données persistantes sont un fichier JSON dans `DATA_DIR`.

## Sécurité

- Cookies de session `HttpOnly`, `SameSite`, préfixe `__Host-` en HTTPS ; jetons et sessions stockés hachés.
- Réponses SAML : signature de l'assertion exigée, contrôle du destinataire, de l'émetteur, de la validité et du rejeu, protection contre le « login CSRF ».
- Contrôle de l'origine sur les requêtes sensibles et sur la WebSocket ; limitation de débit par connexion ; validation de toutes les entrées côté serveur ; CSP stricte sans script ni style en ligne.
- Journaux JSON structurés, sans jeton ni donnée d'identité.

## Tests

```bash
npm test                          # les trois suites
node tests/saml.test.js           # une seule suite
```

- `integration.test.js` : parcours fonctionnel complet (projets, tâches, présence, curseurs, chat).
- `saml.test.js` : faux fournisseur d'identité signé, parcours nominal et rejet des attaques courantes. Nécessite `openssl`.
- `code.test.js` : mode code d'accès, dont le blocage après trop d'essais.

Chaque suite démarre son propre serveur sur un port fixe (3917, 3927, 3928) : ne les lancez pas en parallèle.

## Licence

MIT.
