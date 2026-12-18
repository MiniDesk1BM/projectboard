# ProjectBoard

Dashboard collaboratif de gestion de projets, façon Trello : définition du projet, tâches **À faire / En cours / Fait** classées **Conception / Développement / Tests**, planning (Gantt), progression calculée automatiquement (avec compteur de tâches en retard), recherche et filtre « Mes tâches », export JSON, commentaires sur chaque tâche (texte brut, 1000 caractères, 100 par tâche ; modifiables et supprimables par leur auteur ; un commentaire peut signaler le **blocage** de la tâche et son motif, jusqu'au déblocage par n'importe quel membre), discussion avec GIF. Pour des projets de **1 à 10 collaborateurs**.

Site statique hébergé sur **GitHub Pages**, données dans **Supabase** (offre gratuite). Aucun serveur à gérer.

## Aperçu

Les captures montrent un projet fictif, « Lancement de l'application mobile », mené par deux personnes.

![Tableau des tâches : trois colonnes, progression par catégorie, tâche bloquée et tâche en retard signalées](docs/screenshots/03-tableau.png)

**Tableau.** Les tâches passent de « À faire » à « En cours » puis « Fait ». La progression se calcule toute seule, globalement et par catégorie. Les tâches en retard et les tâches bloquées se repèrent d'un coup d'œil.

![Planning de type Gantt avec les tâches par catégorie, la date du jour en rouge et les tâches non planifiées](docs/screenshots/04-planning.png)

**Planning.** Un diagramme de Gantt se construit à partir des dates de début et d'échéance. La ligne rouge marque le jour, et les tâches sans date sont listées à part.

![Fenêtre d'une tâche bloquée avec le fil de commentaires et le bandeau de blocage](docs/screenshots/05-commentaires-blocage.png)

**Commentaires et blocages.** Chaque tâche a son fil de commentaires. Un commentaire peut signaler un blocage et son motif : la carte devient « Bloquée » chez tout le monde jusqu'au déblocage.

| Création guidée | Invitation par lien | Modifications simultanées |
|---|---|---|
| ![Assistant de création de projet](docs/screenshots/01-creation-projet.png) | ![Onglet Équipe avec un lien d'invitation à usage unique](docs/screenshots/02-equipe-invitation.png) | ![Choix entre deux valeurs en conflit](docs/screenshots/07-conflit.png) |

| Assistant local | Mobile (375 px) |
|---|---|
| ![Conseils et tâches proposées, calculés dans le navigateur](docs/screenshots/06-assistant.png) | ![Tableau sur un écran de téléphone](docs/screenshots/08-mobile.png) |

Ces images sont produites par `npm run screenshots` (voir [Développement](#développement)).

## Cas d'usage

ProjectBoard convient aux petites équipes qui veulent suivre un projet sans créer de comptes ni gérer de serveur.

- **Lancer un produit à deux ou trois personnes.** Le propriétaire définit les objectifs, le périmètre et les critères de réussite, puis découpe le travail en tâches. Le planning montre ce qui est en retard, et la progression par catégorie (Conception, Développement, Tests) indique où en est l'équipe.
- **Mener un projet associatif ou bénévole.** Il n'y a ni compte ni mot de passe : chaque personne reçoit un lien d'invitation à usage unique, l'ouvre et participe. Le lien meurt dès qu'il est utilisé, et le propriétaire peut le révoquer avant.
- **Travailler en classe ou en groupe de projet.** Chaque membre prend ses tâches, filtre « Mes tâches » et signale un blocage avec son motif. L'enseignant ou le responsable voit tout de suite quelles tâches sont bloquées et pourquoi. Le bouton « Exporter » donne une sauvegarde JSON du projet à rendre.
- **Organiser un événement ou un déménagement.** Les listes de choses à faire se répartissent entre les membres, avec des échéances. La discussion intégrée et les commentaires évitent les échanges dispersés dans plusieurs messageries.
- **Suivre un chantier en déplacement.** L'interface est utilisable sur téléphone et au clavier. Hors connexion, les modifications sont gardées dans le navigateur et envoyées au retour du réseau, sans doublon.
- **Préparer un projet avec un point de départ.** L'assistant analyse le projet dans le navigateur et propose des tâches à partir des objectifs et des catégories encore vides. Aucune donnée du projet ne quitte l'appareil.

**Quand ne pas l'utiliser.** Au-delà de 10 collaborateurs, il faut un autre outil. Il n'y a pas de récupération de compte : l'identité est liée à l'appareil, donc exportez régulièrement. La mise à jour des écrans se fait toutes les 4 secondes, pas en temps réel (voir [Limites à connaître](#limites-à-connaître)).

## Fonctionnement

- **Équipe par liens d'invitation à usage unique.** Le propriétaire génère un lien (rôle et durée de validité au choix), l'envoie à une personne ; dès qu'elle l'utilise, le lien est mort. Les liens en attente sont listés et révocables. L'équipe est plafonnée à 10 (invitations en attente comprises).
- **Aucun compte à créer.** Chaque appareil reçoit une identité anonyme et un pseudo animalier aléatoire avec son icône (ex. 🐯 TigHipPaon).
- **Sauvegarde fiable.** Chaque modification apparaît immédiatement, puis est enregistrée en arrière-plan. L'indicateur en haut affiche « Enregistré », « Enregistrement… » ou « Hors ligne ». Hors connexion, les modifications sont gardées dans le navigateur (même après rechargement) et envoyées au retour du réseau, sans doublon.
- **Modifications simultanées.** Si deux personnes modifient des champs différents d'une même tâche, tout est fusionné automatiquement. Si elles modifient le **même** champ, rien n'est écrasé : chacun voit les deux valeurs et choisit « garder la mienne » ou « garder celle de l'autre ».
- **Utilisable sur mobile et au clavier.** Mise en page testée à 375 px (pas de défilement horizontal, cibles tactiles de 44 px, fenêtres plein écran avec boutons toujours visibles, zones sûres des écrans à encoche), navigation complète au clavier (lien d'évitement, focus piégé dans les fenêtres et rendu à la fermeture), champs étiquetés, état des tâches et du planning annoncés aux lecteurs d'écran, animations réduites si le système le demande.
- **Mise à jour des écrans** par interrogation toutes les 4 s (pas de temps réel instantané).

## Mise en route

1. **Supabase** : créez un projet gratuit sur <https://supabase.com>.
2. *Authentication → Sign In / Providers* : activez **Allow anonymous sign-ins**. (Recommandé : *Authentication → Attack Protection*, activez un captcha pour limiter les créations d'identités anonymes en masse.)
3. *SQL Editor* : collez le contenu de [`supabase/schema.sql`](supabase/schema.sql) et exécutez-le (relançable sans risque).
4. *Project Settings → API* : notez l'**URL** du projet et la clé **publishable** (ou « anon »). **N'utilisez jamais la clé `secret` / `service_role`** : l'interface la refuse.
5. Dans votre dépôt GitHub : *Settings → Secrets and variables → Actions → onglet Variables* : créez `SUPABASE_URL` et `SUPABASE_KEY` (valeurs publiques, ce ne sont pas des secrets). Optionnel : `GIPHY_KEY` pour la recherche de GIF (sinon, collez un lien Giphy).
6. *Settings → Pages → Source : GitHub Actions*. Le workflow [`pages.yml`](.github/workflows/pages.yml) teste puis publie à chaque push sur `main`.

Alternative sans variables : renseignez directement [`web/config.js`](web/config.js) (valeurs publiques uniquement).

Pour essayer en local : servez le dossier `web/` avec un serveur statique sur `127.0.0.1` (la balise CSP de `web/index.html` n'autorise que `*.supabase.co`).

### Assistant du projet

Le bouton **Assistant** de l'onglet Tâches donne des conseils sur la progression (retards, tâches « en cours » trop nombreuses, échéances ou responsables manquants, phase de tests oubliée, date de fin dépassée…) et propose des tâches à partir des objectifs du projet et des catégories encore vides ; l'utilisateur coche celles à créer.

**Rien n'est envoyé nulle part** : ce sont des règles simples calculées dans le navigateur ([`web/assistant.js`](web/assistant.js)), sans modèle d'IA, sans clé, sans appel réseau, sans configuration. Les suggestions sont donc génériques : l'assistant ne « comprend » pas le sujet du projet. Un test vérifie que le module ne contient aucun accès réseau et que l'interface n'émet aucune requête pendant l'analyse.

Si une ancienne version du schéma a créé la table `ai_calls` et la fonction `ai_context` (envoi du contenu des projets à un modèle externe), rejouer [`supabase/schema.sql`](supabase/schema.sql) les supprime. Si la fonction Edge `ai-assist` a été déployée, supprimez-la aussi, ainsi que ses secrets : `supabase functions delete ai-assist` et `supabase secrets unset AI_API_KEY AI_API_URL AI_MODEL ALLOWED_ORIGIN`.

## Sécurité

- Le navigateur n'a **aucun accès direct aux tables** (RLS activé sans politique, droits retirés). Tout passe par des fonctions SQL `SECURITY DEFINER` qui vérifient l'appartenance au projet, valident chaque champ et plafonnent les tailles.
- Invitations : jeton de 64 caractères hexadécimaux (~244 bits) ; **seule son empreinte SHA-256 est stockée** ; il voyage dans le fragment d'URL (`#/join/…`), qui n'est pas envoyé aux serveurs ; usage unique garanti par verrou de ligne.
- Interface : DOM construit sans `innerHTML`, Content-Security-Policy stricte (`script-src 'self'`), GIF limités à Giphy en HTTPS, en-tête `Referrer-Policy` via `<meta>`.
- La clé publishable est publique par conception ; la protection repose sur les fonctions SQL ci-dessus, pas sur le secret de cette clé.

## Limites à connaître

- **Identité liée à l'appareil/navigateur** : vider les données du site, changer de navigateur ou d'appareil donne une nouvelle identité (le propriétaire doit réinviter). Un propriétaire qui perd son identité perd la gestion de ses projets (il n'y a pas de récupération de compte ; le bouton « Exporter » de l'onglet Tâches télécharge une sauvegarde JSON du projet, à faire régulièrement).
- Pas de curseurs partagés ni de présence instantanée : la présence repose sur un « vu pour la dernière fois » rafraîchi toutes les 4 s.
- Un onglet en arrière-plan se synchronise toutes les 30 s.
- Offre gratuite Supabase : un projet inactif 7 jours est mis en pause (réactivable depuis le tableau de bord).
- Les tests simulent Supabase (même schéma SQL, exécuté dans PGlite) : ils ne couvrent ni le vrai service d'authentification ni la vraie concurrence de verrous Postgres.

## Développement

```
npm ci
npm test
```

`npm run screenshots` régénère les images de [`docs/screenshots/`](docs/screenshots/) : il monte un projet fictif dans Edge ou Chrome headless contre le Supabase local, sans service externe ni donnée réelle. À relancer quand l'interface change.

`npm test` enchaîne : vérification de syntaxe, tests du schéma SQL sur un vrai Postgres (PGlite), tests de l'assistant local (règles, aucun accès réseau), tests du client contre un Supabase local (conflits, hors-ligne, pannes, usage unique) et test d'interface dans Edge/Chrome headless (deux navigateurs isolés). Voir [`AGENTS.md`](AGENTS.md) pour l'architecture détaillée.

## Licence

MIT, voir [`LICENSE`](LICENSE).
