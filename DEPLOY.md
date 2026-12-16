# Déploiement sur IBM Cloud Code Engine (SAML)

## Prérequis
- `ibmcloud login` (compte, région, groupe de ressources) puis `ibmcloud plugin install code-engine`.
- Un fournisseur d'identité SAML 2.0 (IdP) : URL d'entrée SSO, émetteur (entityID), certificat de signature.
- Un registre d'images (IBM Container Registry) et un secret d'accès : `ibmcloud ce secret create --format registry --name icr-secret ...`.
- Le build tire `registry.redhat.io/ubi9/nodejs-24-minimal` : créer aussi un secret de registre pour `registry.redhat.io` et le fournir au build.

## 1. Projet et secrets
```
ibmcloud ce project create --name projectboard
ibmcloud ce secret create --name saml-config --from-literal PUBLIC_URL=https://<url-publique> \
  --from-literal SAML_ENTRY_POINT=<url-sso-idp> --from-literal SAML_SP_ENTITY_ID=projectboard \
  --from-literal SAML_IDP_ISSUER=<entityID-idp> --from-literal SAML_IDP_CERT="<certificat PEM avec \n échappés>" \
  --from-literal GIPHY_API_KEY=<optionnel>
```
Ne jamais mettre ces valeurs dans Git.

## 2. Build depuis GitHub (dépôt privé : secret SSH)
```
ibmcloud ce secret create --name git-ssh --format ssh --key-path <cle_deploy_privee> --known-hosts-path <known_hosts>
ibmcloud ce build create --name projectboard-build --source git@github.com:MiniDesk1BM/projectboard.git \
  --git-repo-secret git-ssh --strategy dockerfile --image <registre>/<ns>/projectboard --registry-secret icr-secret --size medium
ibmcloud ce buildrun submit --build projectboard-build --name run1 --wait
```

## 3. Stockage persistant (COS)
```
ibmcloud ce secret create --name cos-hmac --format hmac --access-key-id <id> --secret-access-key <secret>
ibmcloud ce persistentdatastore create --name pb-data --cos-bucket-name <bucket> --cos-access-secret cos-hmac
```
Limites COS/s3fs : pas de renommage atomique, cohérence éventuelle. Le serveur retombe en écriture directe si le renommage échoue.

## 4. Application
```
ibmcloud ce app create --name projectboard --image <registre>/<ns>/projectboard --registry-secret icr-secret \
  --port 8080 --min-scale 1 --max-scale 1 --request-timeout 600 \
  --env-from-secret saml-config --mount-data-store /opt/app-root/src/data=pb-data \
  --probe-ready type=http,path=/healthz,port=8080 --probe-live type=http,path=/healthz,port=8080
```
- **Une seule instance** (`--max-scale 1`) : présence, chat et cache anti-rejeu SAML sont en mémoire.
- Les WebSocket sont coupées après 10 min max ; le client se reconnecte seul (la session reste valide 8 h).
- Récupérer l'URL avec `ibmcloud ce app get --name projectboard`, la mettre dans `PUBLIC_URL`, puis `ibmcloud ce app update`.

## 5. Côté IdP
- URL ACS : `<PUBLIC_URL>/saml/acs`
- Entity ID SP : valeur de `SAML_SP_ENTITY_ID`
- Métadonnées SP : `<PUBLIC_URL>/saml/metadata`
- Exiger la signature des assertions.

## Essai local sans SSO
`npm run dev` (127.0.0.1 uniquement, authentification anonyme). Ne jamais utiliser `--dev-auth` en ligne.

## Essai en petit groupe sans domaine ni compte payant (tunnel Cloudflare temporaire)
`powershell -ExecutionPolicy Bypass -File .\start-tunnel.ps1`
- Lance `node server.js --access-code` sur 127.0.0.1 et un tunnel `trycloudflare.com` (HTTPS fourni par Cloudflare).
- Un code d'accès aléatoire est affiché dans le terminal : à transmettre aux collaborateurs par un canal privé. Il change à chaque lancement.
- Le lien change à chaque lancement et ne fonctionne que si le PC est allumé et le script en cours.
- Le code est partagé : l'identité de chacun n'est pas vérifiée. Pour de vraies identités, utiliser SAML (voir ci-dessus).
- 5 essais ratés par IP et par 15 minutes, puis blocage.
