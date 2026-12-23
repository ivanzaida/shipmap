# syntax=docker/dockerfile:1.7
#
# Shipmap server images, built from the repository root:
#
#   docker build --target server -t shipmap-server .   # API, worker, migrations
#   docker build --target web    -t shipmap-web .      # dashboard + reverse proxy (Caddy)
#
# Release tags publish both (.github/workflows/images.yml) and
# deploy/docker-compose.yml runs or builds them. Nothing here builds, signs or
# changes desktop artifacts (ADR 0007): these are the Shipmap services only.

ARG NODE_IMAGE=node:24-bookworm-slim
ARG CADDY_IMAGE=caddy:2.10-alpine

# ---- build: install everything, compile packages, API, worker and dashboard
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/domain/package.json packages/domain/
COPY packages/database/package.json packages/database/
RUN npm ci --no-audit --no-fund
COPY apps apps
COPY packages packages
RUN npm run build

# ---- server runtime: production dependencies of the API and worker only
FROM ${NODE_IMAGE} AS server
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY packages/contracts/package.json packages/contracts/
COPY packages/domain/package.json packages/domain/
COPY packages/database/package.json packages/database/
RUN npm ci --omit=dev --no-audit --no-fund \
      -w @shipmap/api -w @shipmap/worker \
      -w @shipmap/database -w @shipmap/domain -w @shipmap/contracts \
  && npm cache clean --force
COPY --from=build /src/packages/contracts/dist packages/contracts/dist
COPY --from=build /src/packages/domain/dist packages/domain/dist
COPY --from=build /src/packages/database/dist packages/database/dist
COPY --from=build /src/apps/api/dist apps/api/dist
COPY --from=build /src/apps/worker/dist apps/worker/dist
COPY LICENSE ./
USER node
EXPOSE 3000
# The API by default; the worker and migrations override the command.
CMD ["node", "apps/api/dist/main.js"]

# ---- web: the built dashboard served by Caddy, which also proxies /v1
FROM ${CADDY_IMAGE} AS web
# The dashboard and Caddy; the base image names only its own license.
LABEL org.opencontainers.image.licenses="AGPL-3.0-only AND Apache-2.0"
COPY --from=build /src/apps/web/dist /srv
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY LICENSE /usr/share/licenses/shipmap/LICENSE
