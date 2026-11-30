# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --include=dev

# PWAs use the origin on which they are hosted. Android APKs are built separately.
ENV VITE_SERVER_URL=""
COPY css ./css
COPY admin/css ./admin/css
COPY js ./js
COPY mobile-shared ./mobile-shared
COPY leitor-qrcode ./leitor-qrcode
COPY membro-app ./membro-app
RUN npm run build

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && npm cache clean --force \
    && mkdir -p /app/qrcodes \
    && chown node:node /app/qrcodes

COPY --chown=node:node app.js server.js ./
COPY --chown=node:node *.html ./
COPY --chown=node:node admin/*.html ./admin/
COPY --chown=node:node admin/js ./admin/js
COPY --chown=node:node config ./config
COPY --chown=node:node controllers ./controllers
COPY --chown=node:node database/connection.js ./database/connection.js
COPY --chown=node:node database/migrations ./database/migrations
COPY --chown=node:node emails ./emails
COPY --chown=node:node images ./images
COPY --chown=node:node js ./js
COPY --chown=node:node middlewares ./middlewares
COPY --chown=node:node models ./models
COPY --chown=node:node routes ./routes
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node services ./services
COPY --chown=node:node utils ./utils
COPY --from=build --chown=node:node /app/css ./css
COPY --from=build --chown=node:node /app/admin/css ./admin/css
COPY --from=build --chown=node:node /app/leitor-qrcode/dist ./leitor-qrcode/dist
COPY --from=build --chown=node:node /app/membro-app/dist ./membro-app/dist

USER node
EXPOSE 3000

# Restore the existing database before starting; npm prestart runs only migrations.
CMD ["npm", "start"]
