# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS builder
WORKDIR /build

COPY package.json ./
COPY scripts/build.mjs scripts/check-runtime.mjs ./scripts/
COPY server/package.json server/package-lock.json server/tsconfig.json ./server/
COPY web/package.json web/package-lock.json web/tsconfig.json web/vite.config.ts web/index.html ./web/

RUN npm --prefix server ci && npm --prefix web ci

COPY server/src ./server/src
COPY web/src ./web/src
COPY web/public ./web/public

RUN node scripts/build.mjs


FROM node:24-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3840 \
    LUMINA_DATA_DIR=/app/data \
    LUMINA_ALLOWED_ROOTS=/photos \
    LUMINA_NO_TRAY=1 \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      coreutils \
      ffmpeg \
      libheif-examples \
      libraw-bin \
      perl \
      python3 \
      va-driver-all \
    && rm -rf /var/lib/apt/lists/*

COPY package.json ./
COPY server/package.json server/package-lock.json ./server/

RUN npm --prefix server ci --omit=dev && npm cache clean --force

COPY --from=builder /build/server/dist ./server/dist
COPY --from=builder /build/web/dist ./web/dist

COPY scripts/container-health.mjs ./scripts/
RUN mkdir -p /app/data /photos \
    && chown -R node:node /app /photos \
    && chmod 0700 /app/data

USER node
EXPOSE 3840

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "scripts/container-health.mjs"]

CMD ["node", "server/dist/index.js"]
