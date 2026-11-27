# ── mediasoup worker ─────────────────────────────────────────────────────────
# The C++ worker is the slow part of `npm ci` (prebuilt download from GitHub,
# or a 10–40 min source compile when that fails). It lives in its own stage
# keyed ONLY on the mediasoup version, so dependency/lockfile changes no longer
# rebuild it. Keep MEDIASOUP_VERSION equal to the version in package-lock.json
# (the builder stage fails fast if they differ).
FROM node:22-bookworm-slim AS mediasoup-worker
ARG MEDIASOUP_VERSION=3.24.1
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip python3-venv make g++ linux-libc-dev ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /w
RUN npm init -y >/dev/null \
    && npm install --no-save --no-audit --no-fund "mediasoup@${MEDIASOUP_VERSION}" \
    && mkdir -p /opt/mediasoup \
    && cp node_modules/mediasoup/worker/out/Release/mediasoup-worker /opt/mediasoup/mediasoup-worker \
    && rm -rf /w

# ── Build ─────────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS builder
ARG MEDIASOUP_VERSION=3.24.1
WORKDIR /app

# Native deps (bcrypt) may need a toolchain when no prebuild matches.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip python3-venv make g++ linux-libc-dev ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# mediasoup's postinstall skips its download/compile when this is set.
COPY --from=mediasoup-worker /opt/mediasoup /opt/mediasoup
ENV MEDIASOUP_WORKER_BIN=/opt/mediasoup/mediasoup-worker

COPY package.json package-lock.json ./
RUN npm ci \
    && node -e "const v=JSON.parse(require('fs').readFileSync('node_modules/mediasoup/package.json','utf8')).version; if (v!==process.env.MEDIASOUP_VERSION) { console.error('mediasoup '+v+' in package-lock.json but Dockerfile MEDIASOUP_VERSION='+process.env.MEDIASOUP_VERSION+' - update the Dockerfile ARG'); process.exit(1); } console.log('mediasoup '+v+' matches prebuilt worker');"

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY tests ./tests

RUN npm run build && npm prune --omit=dev

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM node:22-bookworm-slim AS production
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -r appgroup && useradd -r -g appgroup appuser \
    && mkdir -p /app/storage /app/recordings \
    && chown -R appuser:appgroup /app

COPY --from=mediasoup-worker /opt/mediasoup /opt/mediasoup
ENV MEDIASOUP_WORKER_BIN=/opt/mediasoup/mediasoup-worker

COPY --from=builder --chown=appuser:appgroup /app/node_modules ./node_modules
COPY --from=builder --chown=appuser:appgroup /app/dist ./dist
COPY --chown=appuser:appgroup package.json ./

USER appuser

ENV NODE_ENV=production
ENV PORT=4001
ENV STORAGE_DIR=/app/storage

EXPOSE 4001
EXPOSE 40000-49999/udp

HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4001)+'/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js"]
