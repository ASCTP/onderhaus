FROM node:22-bookworm-slim AS build
# better-sqlite3 ships prebuilt binaries for common platforms and compiles from source when
# none matches, so the toolchain stays available in the build stage only.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY dashboard/package.json dashboard/package.json
COPY patches patches
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsup.config.ts ./
COPY src src
COPY scripts scripts
COPY dashboard dashboard
RUN pnpm build && pnpm dashboard:build

# The API and the indexer share this image. The indexer runs from scripts/ through tsx, so
# dev dependencies stay installed.
FROM node:22-bookworm-slim AS service
RUN corepack enable
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATABASE_PATH=/data/onderhaus.db
COPY --from=build /app /app
# The ledger lives on a volume owned by the unprivileged user, so a named volume inherits
# that ownership on first use.
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
CMD ["node", "dist/index.js"]

# Static dashboard plus a reverse proxy for the public API. Only the public read surface,
# the open relay and the health probes are proxied. /metrics and the authenticated routes
# stay on the internal network.
FROM caddy:2 AS web
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dashboard/dist /srv
