FROM registry.redhat.io/ubi9/nodejs-24-minimal:latest

WORKDIR /opt/app-root/src

# Dépendances de production uniquement (versions figées par package-lock.json)
COPY --chown=1001:0 package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --chown=1001:0 server.js app.js index.html styles.css ./

# Utilisateur non-root
USER 1001

# HOST=auto : l'application se lie à l'IP interne du conteneur (jamais 0.0.0.0)
ENV NODE_ENV=production \
    HOST=auto \
    PORT=8080 \
    DATA_DIR=/opt/app-root/src/data

EXPOSE 8080

CMD ["node", "server.js"]
