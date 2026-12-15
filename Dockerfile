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

RUN mkdir -p /app/data /photos \
    && chown -R node:node /app /photos \
    && chmod 0700 /app/data

USER node
EXPOSE 3840

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const port=process.env.PORT||3840;const tls=Boolean(process.env.LUMINA_TLS_CERT);const mod=require(tls?'node:https':'node:http');const req=mod.request({host:'127.0.0.1',port,path:'/api/health',rejectUnauthorized:false,timeout:4000},res=>{process.exit(res.statusCode===200?0:1)});req.on('error',()=>process.exit(1));req.end();"

CMD ["node", "server/dist/index.js"]
