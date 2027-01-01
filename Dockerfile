# syntax=docker/dockerfile:1

FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS builder
WORKDIR /build

COPY package.json ./
COPY scripts/build.mjs scripts/check-runtime.mjs scripts/run-child.mjs ./scripts/
COPY server/package.json server/package-lock.json server/tsconfig.json ./server/
COPY web/package.json web/package-lock.json web/tsconfig.json web/vite.config.ts web/index.html ./web/

RUN FFMPEG_BIN=/bin/true npm --prefix server ci && npm --prefix web ci

COPY index.ts ./
COPY shared ./shared
COPY mobile/nas/transferSigning.mjs ./mobile/nas/
COPY server/src ./server/src
COPY web/src ./web/src
COPY web/public ./web/public

RUN node scripts/build.mjs


FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3840 \
    LUMINA_DATA_DIR=/app/data \
    HOME=/app/data \
    LUMINA_ALLOWED_ROOTS=/photos \
    LUMINA_NO_TRAY=1 \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFMPEG_BIN=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      coreutils \
      ffmpeg \
      libheif-examples \
      libraw-bin \
      perl \
      python3 \
      tini \
      va-driver-all \
    && rm -rf /var/lib/apt/lists/*

COPY package.json ./
COPY server/package.json server/package-lock.json ./server/

# ffmpeg-static honors FFMPEG_BIN. Keep optional native bindings for sharp.
RUN npm --prefix server ci --omit=dev \
    && node -e "require('./server/node_modules/sharp')" \
    && npm cache clean --force

COPY scripts/container-health.mjs scripts/database-snapshot.mjs ./scripts/

COPY --from=builder /build/server/dist ./server/dist
COPY --from=builder /build/web/dist ./web/dist

RUN mkdir -p /app/data /photos \
    && chown node:node /app/data /photos \
    && chmod 0700 /app/data

USER node
EXPOSE 3840

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "scripts/container-health.mjs"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/dist/index.js"]
