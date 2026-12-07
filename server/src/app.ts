import { recoverFolderMoves } from './media/folderMoveRecovery.js';
import fs from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { FolderOperationError } from './media/folderAlbums.js';
import { UnsafePathError } from './media/osTrash.js';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import type { DatabaseSync } from 'node:sqlite';
import { createConfig, type AppConfig } from './config.js';
import { AiManager, AiPermissionError } from './ai/aiManager.js';
import { AutoIngestManager } from './media/autoIngest.js';
import type { ScanManager } from './media/scanner.js';
import {
  getOrCreateHmacSecret,
  SECURITY_RESPONSE_HEADERS,
} from './services/cryptoAuth.js';
import type { LanDiscoveryService } from './services/lanDiscovery.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerAlbumRoutes } from './routes/albums.js';
import {
  configureAdminCredential,
  initializeOwnerCredential,
  enforceSessionProof,
  evaluateAdminAuth,
  getRequestAuth,
  requestProtocol,
  registerAuthRoutes,
  setRequestAuth,
} from './routes/auth.js';
import { registerBackupRoutes } from './routes/backup.js';
import { registerExportRoutes } from './routes/export.js';
import { registerFolderAlbumRoutes } from './routes/folderAlbums.js';
import { registerFolderPrivacyRoutes } from './routes/folderPrivacy.js';
import { registerImportRoutes } from './routes/import.js';
import { registerIngestRoutes } from './routes/ingest.js';
import {
  FolderPrivacyUnavailableError,
  getBlockingLockRule,
  getUnlockSubjectKey,
  listFolderPrivacyRules,
  parseUnlockedFolderKeys,
  setRequestUnlockedFolders,
  type FolderPrivacyRule,
} from './media/folderPrivacy.js';
import type { AuthStatusResponse } from './types.js';
import { toNumber } from './db/connection.js';
import { registerLibraryRoutes } from './routes/libraries.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerShareRoutes } from './routes/shares.js';
import { registerSmartAlbumRoutes } from './routes/smartAlbums.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerTagRoutes } from './routes/tags.js';
import { registerTimelineRoutes } from './routes/timeline.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
const COMPRESS_MIN_BYTES = 1024;

function isCompressibleResponse(url: string, contentTypeHeader: unknown): boolean {
  const ct = String(contentTypeHeader ?? '').split(';')[0].trim().toLowerCase();
  if (!ct) return false;
  if (ct === 'text/event-stream') return false;
  if (
    ct === 'application/json' ||
    ct.startsWith('text/') ||
    ct === 'application/javascript' ||
    ct === 'image/svg+xml' ||
    ct === 'application/manifest+json'
  ) {
    return true;
  }
  if (ct === 'application/octet-stream' && url.startsWith('/api/timeline/skeleton')) {
    return true;
  }
  return false;
}

function chooseCompressionEncoding(acceptEncodingHeader: unknown): 'br' | 'gzip' | null {
  if (typeof acceptEncodingHeader !== 'string' || !acceptEncodingHeader) return null;
  const lowered = acceptEncodingHeader.toLowerCase();
  const allows = (enc: string): boolean => {
    const match = lowered.match(new RegExp(`(?:^|,\\s*)${enc}(?:\\s*;\\s*q=([0-9.]+))?\\s*(?:,|$)`));
    if (!match) return false;
    if (match[1] !== undefined && Number(match[1]) === 0) return false;
    return true;
  };
  if (allows('br')) return 'br';
  if (allows('gzip')) return 'gzip';
  return null;
}

function isAllowedOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  forwardedHostHeader: string | string[] | undefined,
  trustForwardedHost: boolean,
  protocol: string,
  allowedOrigins: string[],
): boolean {
  if (!originHeader) return true;
  if (allowedOrigins.includes(originHeader)) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== protocol + ':') return false;
    const parsedHost = parsed.host.toLowerCase();
    if (hostHeader && parsedHost === hostHeader.trim().toLowerCase()) {
      return true;
    }
    if (trustForwardedHost) {
      const rawFwd = Array.isArray(forwardedHostHeader)
        ? forwardedHostHeader.join(',')
        : forwardedHostHeader;
      if (rawFwd) {
        const fwdHosts = rawFwd
          .split(',')
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean);
        if (
          fwdHosts.length > 0 &&
          fwdHosts.every((h) => h === fwdHosts[0]) &&
          parsedHost === fwdHosts[0]
        ) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

export async function buildApp(
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  lan: LanDiscoveryService,
  ai?: AiManager,
  autoIngest?: AutoIngestManager,
): Promise<FastifyInstance> {
  // Validate again at the server boundary so programmatic callers cannot silently
  // fall back to plaintext by passing a partial or modified TLS configuration.
  createConfig(cfg);
  await scanner.initializeStoragePolicy();
  const https = cfg.tlsCertPath && cfg.tlsKeyPath
    ? { cert: fs.readFileSync(cfg.tlsCertPath), key: fs.readFileSync(cfg.tlsKeyPath), minVersion: 'TLSv1.2' as const }
    : undefined;
  const certificate = https ? new X509Certificate(https.cert) : null;
  if (certificate) {
    const now = Date.now();
    if (Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) {
      throw new Error('HTTPS 证书尚未生效或已过期');
    }
    if (cfg.publicOrigin) {
      const host = new URL(cfg.publicOrigin).hostname.replace(/^\[|\]$/g, '');
      const matches = isIP(host) ? certificate.checkIP(host) : certificate.checkHost(host, { subject: 'never' });
      if (!matches) throw new Error('LUMINA_PUBLIC_ORIGIN 的主机名与 HTTPS 证书不匹配');
    }
  }
  cfg = await configureAdminCredential(cfg, db);
  for (const libraryId of await recoverFolderMoves(db)) await scanner.queueLibraryScan(libraryId);
  const aiManager = ai ?? new AiManager(db, cfg);
  const autoIngestManager =
    autoIngest ?? new AutoIngestManager(db, cfg, scanner, { ai: aiManager });
  const isSilentTest =
    cfg.port === 0 || process.env.NODE_ENV === 'test';

  // Use HTTP/2 with HTTP/1.1 ALPN fallback when TLS is configured; plain HTTP stays HTTP/1.1.
  const baseServerOptions = {
    logger: isSilentTest ? false : { level: 'warn' },
    bodyLimit: 10 * 1024 * 1024,
    trustProxy: cfg.trustProxy,
  };
  const app = (
    https
      ? Fastify({
          ...baseServerOptions,
          http2: true,
          https: { ...https, allowHTTP1: true },
        })
      : Fastify(baseServerOptions)
  ) as unknown as FastifyInstance;
  app.addHook('onSend', async (req, reply, payload) => {
    const route = req.routeOptions.url ?? req.url.split('?')[0];
    if (route.startsWith('/api/') && (
      !reply.hasHeader('Cache-Control') || String(reply.getHeader('content-type')).includes('application/json')
    )) {
      reply.header('Cache-Control', 'private, no-store');
    }
    for (const [header, value] of Object.entries(SECURITY_RESPONSE_HEADERS)) {
      reply.header(header, value);
    }

    if (
      req.method === 'HEAD' ||
      reply.statusCode < 200 ||
      reply.statusCode === 204 ||
      reply.statusCode === 206 ||
      reply.statusCode === 304 ||
      reply.getHeader('content-encoding') ||
      reply.getHeader('content-range')
    ) {
      return payload;
    }

    const contentType = reply.getHeader('content-type');
    if (!isCompressibleResponse(req.url, contentType)) {
      return payload;
    }

    const existingVary = String(reply.getHeader('vary') ?? '');
    if (!existingVary) {
      reply.header('Vary', 'Accept-Encoding');
    } else if (!existingVary.toLowerCase().includes('accept-encoding')) {
      reply.header('Vary', `${existingVary}, Accept-Encoding`);
    }

    const encoding = chooseCompressionEncoding(req.headers['accept-encoding']);
    if (!encoding) return payload;

    let raw: Buffer | null = null;
    if (Buffer.isBuffer(payload)) {
      raw = payload;
    } else if (typeof payload === 'string') {
      raw = Buffer.from(payload, 'utf8');
    }
    if (!raw || raw.byteLength < COMPRESS_MIN_BYTES) {
      return payload;
    }

    try {
      const compressed =
        encoding === 'br'
          ? await brotliCompressAsync(raw, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : await gzipAsync(raw, { level: 6 });
      if (compressed.byteLength >= raw.byteLength) {
        return payload;
      }
      reply.header('Content-Encoding', encoding);
      reply.removeHeader('content-length');
      const existingEtag = reply.getHeader('etag');
      if (typeof existingEtag === 'string' && existingEtag.startsWith('"')) {
        reply.header('ETag', `W/${existingEtag}`);
      }
      return compressed;
    } catch {
      return payload;
    }
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof AiPermissionError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    if (error instanceof FolderPrivacyUnavailableError) {
      return reply.code(503).send({ error: error.message });
    }
    if (error instanceof UnsafePathError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    if (error instanceof FolderOperationError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    return reply.send(error);
  });
  lan.setTlsCertificate(certificate);

  await app.register(fastifyCors, {
    origin: (origin, cb) => {
      // Never reflect arbitrary external origins; allow non-CORS (same-origin) or explicit dev origins only
      if (!origin || cfg.corsOrigins.includes(origin)) {
        cb(null, true);
        return;
      }
      cb(null, false);
    },
    credentials: true,
  });

  await app.register(fastifyCookie);

  await app.register(fastifyMultipart, {
    limits: {
      fileSize: 4 * 1024 * 1024 * 1024,
      files: 500,
      fields: 50,
    },
  });

  const adminSecret = getOrCreateHmacSecret(cfg, '.admin_secret');
  initializeOwnerCredential(cfg);

  const dbRevisionStmt = db.prepare(
    'SELECT total_changes() AS writes, data_version AS revision FROM pragma_data_version',
  );
  const getDbRevision = (): string => {
    const row = dbRevisionStmt.get() as { writes: number | bigint; revision: number | bigint };
    return `${row.writes}/${row.revision}`;
  };
  interface CachedAccessSnapshot {
    rev: string;
    auth: AuthStatusResponse;
    sameAsInitial: boolean;
    unlocked: Set<string>;
    rules: FolderPrivacyRule[] | null;
    hasLocks: boolean;
  }
  const accessSnapshotCache = new WeakMap<FastifyRequest, CachedAccessSnapshot>();

  app.addHook('onRequest', async (req, reply) => {
    const urlPath = req.routeOptions.url ?? req.url.split('?')[0];
    if (!urlPath.startsWith('/api/')) return;
    enforceSessionProof(req, adminSecret);

    // Browser navigations and subresources can omit Origin entirely.
    if (req.headers['sec-fetch-site'] === 'cross-site' && !req.headers.origin &&
        !urlPath.startsWith('/api/public/shares/') &&
        !urlPath.startsWith('/api/system/pwa-icon/')) {
      return reply.code(403).send({ error: '跨站请求已被安全策略拦截' });
    }

    // 1. Block cross-site / DNS-rebinding browser requests carrying an untrusted Origin header
    const trustForwardedHost = cfg.trustProxy;
    const originProto = requestProtocol(req, cfg);
    if (!originProto) return reply.code(400).send({ error: '代理转发的协议不一致' });
    const hostHeader =
      req.headers.host ??
      (typeof req.headers[':authority'] === 'string'
        ? req.headers[':authority']
        : undefined);
    if (
      req.headers.origin &&
      !isAllowedOrigin(
        req.headers.origin,
        hostHeader,
        req.headers['x-forwarded-host'],
        trustForwardedHost,
        originProto,
        cfg.corsOrigins,
      )
    ) {
      return reply
        .code(403)
        .send({ error: '跨站请求已被安全策略拦截 (Untrusted Origin)' });
    }

    // 2. Public share endpoints, PWA icons, and auth handshake endpoints handle their own access control
    if (
      urlPath.startsWith('/api/public/shares/') ||
      urlPath.startsWith('/api/system/pwa-icon/') ||
      urlPath === '/api/auth/status' ||
      urlPath === '/api/auth/login' ||
      urlPath === '/api/auth/logout'
    ) {
      return;
    }

    // 3. Enforce admin authentication when configured
    const rev = getDbRevision();
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
    setRequestAuth(req, auth);
    if (!auth.authenticated) {
      return reply.code(401).send({
        error: '需要输入管理员访问口令才能访问主相册',
        authRequired: true,
      });
    }
    const unlocked = parseUnlockedFolderKeys(
      req,
      db,
      adminSecret,
      getUnlockSubjectKey(auth.currentUser?.id, req),
    );
    setRequestUnlockedFolders(req, unlocked);
    if (getDbRevision() === rev) {
      accessSnapshotCache.set(req, {
        rev,
        auth,
        sameAsInitial: true,
        unlocked,
        rules: null,
        hasLocks: false,
      });
    }

    // 4. Enforce family role permissions (viewer = read-only + ZIP export, member = no host filesystem or admin operations)
    const role = auth.currentUser?.role ?? 'admin';
    const method = req.method.toUpperCase();
    if (role === 'viewer') {
      if (
        urlPath === '/api/system/browse-dirs' ||
        urlPath.startsWith('/api/users') ||
        urlPath.startsWith('/api/backup') ||
        urlPath.startsWith('/api/ingest') ||
        urlPath === '/api/shares' ||
        urlPath === '/api/folder-privacy/rule' ||
        urlPath === '/api/folder-privacy/rules' ||
        (method !== 'GET' &&
          method !== 'HEAD' &&
          urlPath !== '/api/export/prepare' &&
          urlPath !== '/api/folder-privacy/unlock' &&
          urlPath !== '/api/folder-privacy/lock')
      ) {
        return reply.code(403).send({
          error: '当前为只读成员账号，仅支持浏览与下载导出',
        });
      }
    } else if (role === 'member' || auth.currentUser?.allowedLibraryIds != null) {
      if (
        urlPath === '/api/media/purge' ||
        urlPath === '/api/timeline/storage/clean-retained' ||
        urlPath.startsWith('/api/users') ||
        urlPath.startsWith('/api/backup') ||
        urlPath.startsWith('/api/ingest') ||
        urlPath === '/api/auth/passcode' ||
        urlPath === '/api/system/browse-dirs' ||
        urlPath.startsWith('/api/import/local/') ||
        urlPath === '/api/export/local' ||
        urlPath === '/api/ai/settings' ||
        urlPath.startsWith('/api/ai/models/') ||
        urlPath === '/api/folder-privacy/rule' ||
        urlPath === '/api/folder-privacy/rules' ||
        urlPath === '/api/people/recluster' ||
        (method === 'POST' && urlPath === '/api/libraries') ||
        (method === 'DELETE' && urlPath.startsWith('/api/libraries/'))
      ) {
        return reply.code(403).send({
          error: '需要管理员权限才能执行此操作',
        });
      }
    }
  });

  const onScannerRemoved = (ids: number[]) => {
    aiManager.removeMediaVectors(ids);
  };
  scanner.on('mediaRemoved', onScannerRemoved);

  registerAuthRoutes(app, cfg, db, adminSecret);
  registerBackupRoutes(app, cfg, db, aiManager, scanner);
  const getCurrentAccessSnapshot = (req: FastifyRequest, loadRules = true): CachedAccessSnapshot & { rules: FolderPrivacyRule[] } => {
    const rev = getDbRevision();
    const cached = accessSnapshotCache.get(req);
    if (cached && cached.rev === rev) {
      if (loadRules && cached.rules === null) {
        const rules = cached.sameAsInitial ? listFolderPrivacyRules(db) : [];
        cached.rules = rules;
        cached.hasLocks = rules.some((r) => r.isLocked);
      }
      return cached as CachedAccessSnapshot & { rules: FolderPrivacyRule[] };
    }
    const initial = getRequestAuth(req);
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
    const sameAsInitial = auth.authenticated && JSON.stringify(auth) === JSON.stringify(initial);
    const rules = loadRules && sameAsInitial ? listFolderPrivacyRules(db) : [];
    const unlocked = sameAsInitial
      ? parseUnlockedFolderKeys(req, db, adminSecret, getUnlockSubjectKey(auth.currentUser?.id, req))
      : new Set<string>();
    const snap: CachedAccessSnapshot = {
      rev,
      auth,
      sameAsInitial,
      unlocked,
      rules: loadRules ? rules : null,
      hasLocks: rules.some((r) => r.isLocked),
    };
    accessSnapshotCache.set(req, snap);
    return snap as CachedAccessSnapshot & { rules: FolderPrivacyRule[] };
  };
  const sessionStillCurrent = (req: FastifyRequest) => getCurrentAccessSnapshot(req, false).sameAsInitial;
  const readCurrentUnlocks = (req: FastifyRequest) => getCurrentAccessSnapshot(req, false).unlocked;
  const selectSingleMediaScopeStmt = db.prepare(
    'SELECT library_id, folder_path FROM media WHERE id = ? AND (? OR deleted_at IS NULL)',
  );
  const mediaAccessStillCurrent = (req: FastifyRequest, id: number, includeDeleted = false) => {
    const snap = getCurrentAccessSnapshot(req);
    if (!snap.sameAsInitial) return false;
    const row = selectSingleMediaScopeStmt.get(id, Number(includeDeleted)) as
      | { library_id: number | bigint; folder_path: string }
      | undefined;
    if (!row) return false;
    const libId = toNumber(row.library_id);
    const allowed = snap.auth.currentUser?.allowedLibraryIds;
    if (Array.isArray(allowed) && !allowed.includes(libId)) return false;
    if (!snap.hasLocks) return true;
    return !getBlockingLockRule(snap.rules, libId, String(row.folder_path ?? ''), snap.unlocked);
  };
  const filterStillAccessibleMediaIds = (
    req: FastifyRequest,
    ids: number[],
    includeDeleted = false,
  ): Set<number> => {
    const out = new Set<number>();
    if (ids.length === 0) return out;
    const snap = getCurrentAccessSnapshot(req);
    if (!snap.sameAsInitial) return out;
    const allowed = snap.auth.currentUser?.allowedLibraryIds;
    const CHUNK = 400;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      const ph = slice.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT id, library_id, folder_path FROM media WHERE id IN (${ph}) AND (? OR deleted_at IS NULL)`,
        )
        .all(...slice, Number(includeDeleted)) as Array<{
        id: number | bigint;
        library_id: number | bigint;
        folder_path: string;
      }>;
      for (const row of rows) {
        const libId = toNumber(row.library_id);
        if (Array.isArray(allowed) && !allowed.includes(libId)) continue;
        if (
          snap.hasLocks &&
          getBlockingLockRule(snap.rules, libId, String(row.folder_path ?? ''), snap.unlocked)
        ) {
          continue;
        }
        out.add(toNumber(row.id));
      }
    }
    return out;
  };
  const importTargetStillCurrent = (req: FastifyRequest, libraryId: number, folderPath: string) => {
    const snap = getCurrentAccessSnapshot(req);
    if (!snap.sameAsInitial) return false;
    if (snap.auth.currentUser?.role === 'viewer') return false;
    const allowed = snap.auth.currentUser?.allowedLibraryIds;
    if (Array.isArray(allowed) && !allowed.includes(libraryId)) return false;
    return !getBlockingLockRule(snap.rules, libraryId, folderPath, snap.unlocked);
  };
  registerSystemRoutes(app, cfg, db, scanner, lan, sessionStillCurrent, autoIngestManager);
  registerLibraryRoutes(app, cfg, db, scanner, aiManager, sessionStillCurrent, autoIngestManager);
  registerIngestRoutes(app, autoIngestManager);
  registerFolderAlbumRoutes(app, cfg, db, scanner, adminSecret, importTargetStillCurrent, mediaAccessStillCurrent, readCurrentUnlocks, sessionStillCurrent, aiManager);
  registerFolderPrivacyRoutes(app, cfg, db, adminSecret, sessionStillCurrent);
  registerImportRoutes(app, cfg, db, scanner, sessionStillCurrent, importTargetStillCurrent, mediaAccessStillCurrent, readCurrentUnlocks);
  registerExportRoutes(app, cfg, db, sessionStillCurrent, mediaAccessStillCurrent, readCurrentUnlocks);
  registerTimelineRoutes(app, db, scanner, sessionStillCurrent, importTargetStillCurrent);
  registerMediaRoutes(app, cfg, db, scanner, aiManager, mediaAccessStillCurrent, filterStillAccessibleMediaIds);
  registerAlbumRoutes(app, db);
  registerSmartAlbumRoutes(app, db);
  registerTagRoutes(app, db);
  await app.register(async (shares) => {
    shares.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
      if (err instanceof UnsafePathError) return reply.code(403).send({ error: '分享文件不可访问' });
      if (req.url.startsWith('/api/public/shares/') && (err.statusCode ?? 500) >= 500) {
        req.log.error({ err }, 'Shared media processing failed');
        return reply.code(err.statusCode ?? 500).send({ error: '分享内容暂时无法生成，请稍后重试' });
      }
      return reply.send(err);
    });
    registerShareRoutes(shares, cfg, db, lan, sessionStillCurrent);
  });
  registerAiRoutes(app, aiManager, sessionStillCurrent, mediaAccessStillCurrent, filterStillAccessibleMediaIds);

  app.addHook('onClose', async () => {
    scanner.off('mediaRemoved', onScannerRemoved);
    await autoIngestManager.stopAll();
    await aiManager.stopAll();
  });

  await app.register(fastifyStatic, { serve: false, root: cfg.webDistDir, dotfiles: 'ignore', index: false });

  // A build can replace dist while the server is running. Look up its assets on request.
  const assetsDir = path.join(cfg.webDistDir, 'assets');
  app.get<{ Params: { '*': string } }>('/assets/*', (req, reply) => reply.sendFile(req.params['*'], assetsDir));
  for (const file of ['icon.svg', 'manifest.webmanifest', 'sw.js']) {
    app.get(`/${file}`, (_req, reply) => reply.sendFile(file));
  }

  for (const page of ['/', '/index.html', '/s/:token', '/s/:token/']) {
    app.get(page, (_req, reply) => {
      reply.header('Cache-Control', page.startsWith('/s/') ? 'private, no-store' : 'no-cache');
      if (fs.existsSync(path.join(cfg.webDistDir, 'index.html'))) {
        return reply.sendFile('index.html', { cacheControl: false });
      }
      return reply.type('text/html; charset=utf-8').send(
        '<h1>自己用的一个相册 服务端运行中</h1><p>前端尚未构建，请运行 npm run build。</p>',
      );
    });
  }

  app.setNotFoundHandler((req, reply) => {
    const pathname = req.url.split('?')[0];
    return reply.code(404).send({ error: pathname === '/api' || pathname.startsWith('/api/')
      ? 'API 接口不存在'
      : '页面或资源不存在' });
  });

  return app;
}
