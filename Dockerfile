# Production image: server, worker and dashboard (one image, the command picks the role).
# Used by deploy/compose.yaml; see deploy/README.md.

# ---- build stage --------------------------------------------------------------------------
FROM node:22-alpine AS build

# Build tools for native modules (better-sqlite3, sharp fallbacks).
RUN apk add --no-cache libc6-compat python3 make g++

WORKDIR /home/node/app
RUN chown node:node /home/node/app
USER node

# The GraphPilot plugin is not on npm yet: package.json points at the vendored tarball in
# vendor/, so it has to be in place before `npm ci`.
COPY --chown=node:node package.json package-lock.json .npmrc ./
COPY --chown=node:node vendor ./vendor
RUN npm ci

COPY --chown=node:node . .

# The dashboard build scans vendure-config.ts; conditional plugins depend on the tenant mode.
ARG TENANT_MODE=readonly
ENV TENANT_MODE=$TENANT_MODE

# NODE_ENV=production makes the dashboard derive its API URL from the serving host.
RUN NODE_ENV=production npm run build \
    && npm prune --omit=dev \
    && mkdir -p static/assets data-cache

# ---- runtime stage ------------------------------------------------------------------------
FROM node:22-alpine

# pg_dump / pg_restore for the Postgres seed snapshot. Must match the Postgres server's major
# version (compose passes the same PG_MAJOR to both).
ARG PG_MAJOR=17
RUN apk add --no-cache libc6-compat postgresql${PG_MAJOR}-client

WORKDIR /home/node/app

COPY --from=build --chown=node:node /home/node/app/package.json ./
COPY --from=build --chown=node:node /home/node/app/node_modules ./node_modules
COPY --from=build --chown=node:node /home/node/app/dist ./dist
COPY --from=build --chown=node:node /home/node/app/static ./static
COPY --from=build --chown=node:node /home/node/app/data-cache ./data-cache
COPY --from=build --chown=node:node /home/node/app/graphpilot ./graphpilot

USER node

ARG TENANT_MODE=readonly
ENV NODE_ENV=production \
    TENANT_MODE=$TENANT_MODE \
    PORT=3000

EXPOSE 3000

# Server by default. The worker runs `node dist/index-worker.js`, the seed and reset jobs
# `node dist/prepare-server.js [--if-empty|--fresh]` (see deploy/compose.yaml).
CMD ["node", "dist/index.js"]
