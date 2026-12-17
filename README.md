# ProjectBoard

Dashboard collaboratif de gestion de projets, façon Trello : définition du projet, tâches **À faire / En cours / Fait** classées **Conception / Développement / Tests**, planning (Gantt), progression calculée automatiquement (avec compteur de tâches en retard), recherche et filtre « Mes tâches », export JSON, commentaires sur chaque tâche (texte brut, 1000 caractères, 100 par tâche ; modifiables et supprimables par leur auteur ; un commentaire peut signaler le **blocage** de la tâche et son motif, jusqu'au déblocage par n'importe quel membre), discussion avec GIF. Pour des projets de **1 à 10 collaborateurs**.

Site statique hébergé sur **GitHub Pages**, données dans **Supabase** (offre gratuite). Aucun serveur à gérer.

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

`npm test` enchaîne : vérification de syntaxe, tests du schéma SQL sur un vrai Postgres (PGlite), tests de l'assistant local (règles, aucun accès réseau), tests du client contre un Supabase local (conflits, hors-ligne, pannes, usage unique) et test d'interface dans Edge/Chrome headless (deux navigateurs isolés). Voir [`AGENTS.md`](AGENTS.md) pour l'architecture détaillée.

## Licence

MIT, voir [`LICENSE`](LICENSE).
