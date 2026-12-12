# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Build stage: better-sqlite3 is a native module. The Debian-slim base (glibc)
# gets a prebuilt binary in most cases; the toolchain is here for when it has
# to compile instead, and is left behind in this stage.
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS deps

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ---------------------------------------------------------------------------
# Runtime stage: application + runtime dependencies only.
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=3000 \
    DB_FILE=/app/data/dashboard.db

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY server.js ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
# Config baked in so the image runs on its own. docker-compose mounts both
# read-only, so editing them is a restart rather than a rebuild - and the
# container can never write back to the live service list.
COPY services.json alert-rules.json ./

# SQLite lives here. Mount a volume over it to keep history across restarts.
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
EXPOSE 3000

# The dashboard's own liveness endpoint (no session required).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
