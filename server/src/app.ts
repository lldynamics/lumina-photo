import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import Fastify, {
  type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest,
  type RawServerBase, type RequestGenericInterface,
} from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import type { DatabaseSync } from 'node:sqlite';
import { AiManager, AiPermissionError } from './ai/aiManager.js';
import { createConfig, type AppConfig } from './config.js';
import { isDatabaseBusy, toNumber, withTransactionWhenReady } from './db/connection.js';
import { AutoIngestManager } from './media/autoIngest.js';
import { FolderOperationError } from './media/folderAlbums.js';
import { recoverFolderMoves } from './media/folderMoveRecovery.js';
import {
  FolderPrivacyUnavailableError,
  getBlockingLockRule,
  getUnlockSubjectKey,
  listFolderPrivacyRules,
  parseUnlockedFolderKeys,
  setRequestUnlockedFolders,
  type FolderPrivacyRule,
} from './media/folderPrivacy.js';
import { UnsafePathError } from './media/osTrash.js';
import type { ScanManager } from './media/scanner.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerMobileLibrary } from './routes/mobileLibrary.js';
import { registerFamilyAlbums } from './routes/familyAlbums.js';
import { registerSearchConditions } from './routes/searchConditions.js';
import { registerAlbumRoutes } from './routes/albums.js';
import {
  configureAdminCredential,
  enforceSessionProof,
  evaluateAdminAuth,
  getRequestAuth,
  initializeOwnerCredential,
  registerAuthRoutes,
  requestProtocol,
  setRequestAuth,
} from './routes/auth.js';
import { registerBackupRoutes } from './routes/backup.js';
import { registerExportRoutes } from './routes/export.js';
import { registerFolderAlbumRoutes } from './routes/folderAlbums.js';
import { registerFolderPrivacyRoutes } from './routes/folderPrivacy.js';
import { registerImportRoutes } from './routes/import.js';
import { registerTransferHistory } from './transferHistory.js';
import { registerIngestRoutes } from './routes/ingest.js';
import { registerLibraryRoutes } from './routes/libraries.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerShareRoutes } from './routes/shares.js';
import { registerSmartAlbumRoutes } from './routes/smartAlbums.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerTagRoutes } from './routes/tags.js';
import { registerTimelineRoutes } from './routes/timeline.js';
import { getOrCreateHmacSecret, trustedProxyPeer, SECURITY_RESPONSE_HEADERS } from './services/cryptoAuth.js';
import type { LanDiscoveryService } from './services/lanDiscovery.js';
import { startPerformanceMonitor } from './services/performanceMonitor.js';
import { allowsRole } from './services/routePolicy.js';
import { attachRouteRecorder } from './services/apiContract.js';
import { diskSpace, DISK_MESSAGE, isDiskFull, isSpaceError } from './services/diskSpace.js';
import type { AuthStatusResponse } from './types.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);
const COMPRESS_MIN_BYTES = 1024;

const LOW_SPACE_EXCEPTIONS = new Set([
  // Read-only POSTs use a body for selections. Keep authorization and grant rechecks.
  'POST /api/import/check-duplicates', 'POST /api/media/purge/preview', 'POST /api/media/batch-date/preview',
  'POST /api/backup/cancel', 'DELETE /api/backup/:filename', 'DELETE /api/backup/snapshots/:name', 'POST /api/ai/stop',
  'DELETE /api/ai/models/clip/cache', 'POST /api/timeline/storage/clean-retained',
  'POST /api/system/clear-cache', 'DELETE /api/import/chunked/:uploadId',
  'POST /api/import/local/jobs/:jobId/cancel',
  'POST /api/ingest/watchers/:id/cancel',
  'POST /api/folder-privacy/lock', 'POST /api/folder-privacy/unlock', 'POST /api/export/prepare',
  'DELETE /api/auth/sessions/:tokenHash', 'POST /api/auth/sessions/revoke-others',
]);

function requiresWriteCapacity(method: string, route: string) {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method) && !LOW_SPACE_EXCEPTIONS.has(`${method} ${route}`);
}

function isCompressibleResponse(url: string, contentTypeHeader: unknown): boolean {
  const ct = String(contentTypeHeader ?? '').split(';')[0].trim().toLowerCase();
  if (!ct || ct === 'text/event-stream') return false;
  if (ct === 'application/json' || ct.startsWith('text/') || ct === 'application/javascript' || ct === 'image/svg+xml' || ct === 'application/manifest+json') {
    return true;
  }
  return ct === 'application/octet-stream' && url.startsWith('/api/timeline/skeleton');
}

export function chooseCompressionEncoding(acceptEncodingHeader: unknown): 'br' | 'gzip' | null {
  if (typeof acceptEncodingHeader !== 'string' || !acceptEncodingHeader) return null;
  const lowered = acceptEncodingHeader.toLowerCase();
  const allows = (enc: string) => {
    const match = lowered.match(new RegExp(`(?:^|,\\s*)${enc}(?:\\s*;\\s*q=([0-9.]+))?\\s*(?:,|$)`));
    return Boolean(match && (match[1] === undefined || Number(match[1]) !== 0));
  };
  return allows('br') ? 'br' : allows('gzip') ? 'gzip' : null;
}

function isAllowedOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  forwardedHostHeader: string | string[] | undefined,
  trustForwardedHost: boolean,
  protocol: string,
  allowedOrigins: string[],
): boolean {
  if (!originHeader || allowedOrigins.includes(originHeader)) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== `${protocol}:`) return false;
    const parsedHost = parsed.host.toLowerCase();
    if (hostHeader && parsedHost === hostHeader.trim().toLowerCase()) return true;
    if (trustForwardedHost) {
      const rawFwd = Array.isArray(forwardedHostHeader) ? forwardedHostHeader.join(',') : forwardedHostHeader;
      const fwdHosts = rawFwd?.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean) ?? [];
      if (fwdHosts.length > 0 && fwdHosts.every((h) => h === fwdHosts[0]) && parsedHost === fwdHosts[0]) return true;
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
  // Validate again at server boundary so programmatic callers cannot silently bypass TLS config.
  createConfig(cfg);
  await scanner.initializeStoragePolicy();
  const https = cfg.tlsCertPath && cfg.tlsKeyPath
    ? { cert: fs.readFileSync(cfg.tlsCertPath), key: fs.readFileSync(cfg.tlsKeyPath), minVersion: 'TLSv1.2' as const }
    : undefined;
  const certificate = https ? new X509Certificate(https.cert) : null;
  if (certificate) {
    const now = Date.now();
    if (Date.parse(certificate.validFrom) > now || Date.parse(certificate.validTo) <= now) throw new Error('HTTPS 证书尚未生效或已过期');
    if (cfg.publicOrigin) {
      const host = new URL(cfg.publicOrigin).hostname.replace(/^\[|\]$/g, '');
      const matches = isIP(host) ? certificate.checkIP(host) : certificate.checkHost(host, { subject: 'never' });
      if (!matches) throw new Error('LUMINA_PUBLIC_ORIGIN 的主机名与 HTTPS 证书不匹配');
    }
  }

  await configureAdminCredential(cfg, db);
  const space = diskSpace(cfg);
  await space.check(true);
  for (const libraryId of await recoverFolderMoves(db)) await scanner.queueLibraryScan(libraryId);
  const aiManager = ai ?? new AiManager(db, cfg);
  const autoIngestManager = autoIngest ?? new AutoIngestManager(db, cfg, scanner, { ai: aiManager });
  const isSilentTest = cfg.port === 0 || process.env.NODE_ENV === 'test';

  const invalidShare = '分享链接无效，请联系分享者重新发送完整链接。';
  const frameworkErrors = (
    err: FastifyError, req: Pick<FastifyRequest, 'url' | 'method'>,
    reply: FastifyReply<RequestGenericInterface, RawServerBase>,
  ) => {
    if (req.url.startsWith('/s/') && (req.method === 'GET' || req.method === 'HEAD') &&
        (err.code === 'FST_ERR_BAD_URL' || err.code === 'FST_ERR_MAX_PARAM_LENGTH')) {
      return reply.code(err.statusCode ?? 400).header('Cache-Control', 'private, no-store')
        .type('text/plain; charset=utf-8').send(invalidShare);
    }
    return reply.send(err);
  };
  const baseServerOptions = {
    logger: isSilentTest ? false : { level: 'warn' }, bodyLimit: 10 * 1024 * 1024,
    trustProxy: cfg.trustProxy && ((ip: string, hop: number) => hop === 0 && trustedProxyPeer(cfg, ip)), frameworkErrors,
  };
  const app = (
    https ? Fastify({ ...baseServerOptions, http2: true, https: { ...https, allowHTTP1: true } }) : Fastify(baseServerOptions)
  ) as unknown as FastifyInstance;
  attachRouteRecorder(app);

  app.addHook('onSend', async (req, reply, payload) => {
    const route = req.routeOptions.url ?? req.url.split('?')[0];
    if (route.startsWith('/api/') && (!reply.hasHeader('Cache-Control') || String(reply.getHeader('content-type')).includes('application/json'))) {
      reply.header('Cache-Control', 'private, no-store');
    }
    if (requestProtocol(req, cfg) === 'https') reply.header('Strict-Transport-Security', 'max-age=31536000');
    for (const [header, value] of Object.entries(SECURITY_RESPONSE_HEADERS)) reply.header(header, value);

    if (
      req.method === 'HEAD' ||
      reply.statusCode < 200 ||
      reply.statusCode === 204 ||
      reply.statusCode === 206 ||
      reply.statusCode === 304 ||
      reply.getHeader('content-encoding') ||
      reply.getHeader('content-range') ||
      !isCompressibleResponse(req.url, reply.getHeader('content-type'))
    ) {
      return payload;
    }

    const existingVary = String(reply.getHeader('vary') ?? '');
    if (!existingVary) reply.header('Vary', 'Accept-Encoding');
    else if (!existingVary.toLowerCase().includes('accept-encoding')) reply.header('Vary', `${existingVary}, Accept-Encoding`);

    const encoding = chooseCompressionEncoding(req.headers['accept-encoding']);
    if (!encoding) return payload;
    if (payload instanceof Readable) {
      const contentLength = Number(reply.getHeader('content-length'));
      if (Number.isFinite(contentLength) && contentLength < COMPRESS_MIN_BYTES) return payload;
      const compressor =
        encoding === 'br'
          ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
          : zlib.createGzip({ level: 6 });
      reply.header('Content-Encoding', encoding);
      reply.removeHeader('content-length');
      const existingEtag = reply.getHeader('etag');
      if (typeof existingEtag === 'string' && existingEtag.startsWith('"')) reply.header('ETag', `W/${existingEtag}`);
      const stop = () => {
        if (!payload.destroyed && !payload.readableEnded) payload.destroy();
        if (!compressor.destroyed) compressor.destroy();
      };
      payload.once('error', (err) => compressor.destroy(err));
      compressor.once('error', stop);
      compressor.once('close', () => {
        reply.raw.off('close', stop);
        stop();
      });
      reply.raw.once('close', stop);
      if (reply.raw.destroyed || reply.raw.closed) {
        stop();
        return compressor;
      }
      return payload.pipe(compressor);
    }
    const raw = Buffer.isBuffer(payload) ? payload : typeof payload === 'string' ? Buffer.from(payload, 'utf8') : null;
    if (!raw || raw.byteLength < COMPRESS_MIN_BYTES) return payload;

    try {
      const compressed =
        encoding === 'br'
          ? await brotliCompressAsync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
          : await gzipAsync(raw, { level: 6 });
      if (compressed.byteLength >= raw.byteLength) return payload;
      reply.header('Content-Encoding', encoding);
      reply.removeHeader('content-length');
      const existingEtag = reply.getHeader('etag');
      if (typeof existingEtag === 'string' && existingEtag.startsWith('"')) reply.header('ETag', `W/${existingEtag}`);
      return compressed;
    } catch {
      return payload;
    }
  });

  app.setErrorHandler((error, _req, reply) => {
    if (isDatabaseBusy(error)) {
      return reply.header('Retry-After', '1').code(503).send({ error: '图库正在写入，请稍后重试' });
    }
    if (isDiskFull(error)) {
      space.reportFull();
      return reply.code(507).send({ error: DISK_MESSAGE });
    }
    if (isSpaceError(error) && error instanceof Error) return reply.code(507).send({ error: error.message });
    if (
      error instanceof AiPermissionError ||
      error instanceof FolderPrivacyUnavailableError ||
      error instanceof UnsafePathError ||
      error instanceof FolderOperationError
    ) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    const statusCode = (error as { statusCode?: unknown } | null)?.statusCode;
    if (error instanceof Error && typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: error.message });
    }
    _req.log.error({ err: error }, 'Request failed');
    const code = typeof statusCode === 'number' && statusCode >= 500 && statusCode < 600 ? statusCode : 500;
    return reply.code(code).send({ error: code === 507 ? DISK_MESSAGE : '服务暂时不可用，请稍后重试' });
  });
  lan.setTlsCertificate(certificate);

  await app.register(fastifyCors, {
    origin: (origin, cb) => cb(null, !origin || cfg.corsOrigins.includes(origin)),
    credentials: true,
    exposedHeaders: ['x-lumina-session-proof', 'x-lumina-persist-allowed'],
  });
  await app.register(fastifyCookie);
  await app.register(fastifyMultipart, { limits: { fileSize: 4 * 1024 * 1024 * 1024, files: 500, fields: 1024 } });

  const adminSecret = getOrCreateHmacSecret(cfg, '.admin_secret');
  initializeOwnerCredential(cfg);
  const dbRevisionStmt = db.prepare('SELECT total_changes() AS writes, data_version AS revision FROM pragma_data_version');
  const getDbRevision = () => {
    const row = dbRevisionStmt.get() as { writes: number | bigint; revision: number | bigint };
    return `${row.writes}/${row.revision}`;
  };

  interface CachedAccessSnapshot {
    rev: string;
    expiresAt: number;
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

    if (
      req.headers['sec-fetch-site'] === 'cross-site' &&
      !req.headers.origin &&
      !urlPath.startsWith('/api/public/shares/') &&
      !urlPath.startsWith('/api/system/pwa-icon/')
    ) {
      return reply.code(403).send({ error: '跨站请求已被安全策略拦截' });
    }

    const originProto = requestProtocol(req, cfg);
    if (!originProto) return reply.code(400).send({ error: '代理转发的协议不一致' });
    const hostHeader = req.headers.host ?? (typeof req.headers[':authority'] === 'string' ? req.headers[':authority'] : undefined);
    if (req.headers.origin && !isAllowedOrigin(req.headers.origin, hostHeader, req.headers['x-forwarded-host'], trustedProxyPeer(cfg, req.raw.socket.remoteAddress), originProto, cfg.corsOrigins)) {
      return reply.code(403).send({ error: '跨站请求已被安全策略拦截 (Untrusted Origin)' });
    }

    const minimum = req.routeOptions.config?.minRole;
    if (minimum === 'public') return;

    const write = requiresWriteCapacity(req.method, urlPath);
    const blocked = write && await space.check(true) === 'blocked';
    const rev = getDbRevision();
    let expiresAt = Infinity;
    const onExpiry = (exp: number) => { expiresAt = Math.min(expiresAt, exp); };
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret, onExpiry);
    setRequestAuth(req, auth);
    if (!auth.authenticated) {
      return reply.code(401).send({ error: '需要输入管理员访问口令才能访问主相册', authRequired: true });
    }
    if (!req.routeOptions.url) return reply.code(404).send({ error: 'API 接口不存在' });
    if (!allowsRole(minimum, auth)) {
      const error = auth.currentUser?.role === 'viewer'
        ? '当前为只读成员账号，仅支持浏览与下载导出' : '需要管理员权限才能执行此操作';
      return reply.code(403).send({ error });
    }
    const unlocked = parseUnlockedFolderKeys(req, db, adminSecret, getUnlockSubjectKey(auth.currentUser?.id, req), { onExpiry });
    setRequestUnlockedFolders(req, unlocked);
    if (getDbRevision() === rev) {
      accessSnapshotCache.set(req, { rev, expiresAt, auth, sameAsInitial: true, unlocked, rules: null, hasLocks: false });
    }

    if (blocked) return reply.code(507).send({ error: DISK_MESSAGE });
  });

  const onScannerRemoved = (ids: number[]) => aiManager.removeMediaVectors(ids);
  scanner.on('mediaRemoved', onScannerRemoved);

  const getCurrentAccessSnapshot = (req: FastifyRequest, loadRules = true): CachedAccessSnapshot & { rules: FolderPrivacyRule[] } => {
    const rev = getDbRevision();
    const cached = accessSnapshotCache.get(req);
    if (cached && cached.rev === rev && Date.now() < cached.expiresAt) {
      if (loadRules && cached.rules === null) {
        const rules = cached.sameAsInitial ? listFolderPrivacyRules(db) : [];
        cached.rules = rules;
        cached.hasLocks = rules.some((r) => r.isLocked);
      }
      return cached as CachedAccessSnapshot & { rules: FolderPrivacyRule[] };
    }
    let expiresAt = Infinity;
    const onExpiry = (exp: number) => { expiresAt = Math.min(expiresAt, exp); };
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret, onExpiry);
    const sameAsInitial = auth.authenticated && JSON.stringify(auth) === JSON.stringify(getRequestAuth(req));
    const rules = loadRules && sameAsInitial ? listFolderPrivacyRules(db) : [];
    const unlocked = sameAsInitial ? parseUnlockedFolderKeys(req, db, adminSecret, getUnlockSubjectKey(auth.currentUser?.id, req), { onExpiry }) : new Set<string>();
    const snap: CachedAccessSnapshot = { rev, expiresAt, auth, sameAsInitial, unlocked, rules: loadRules ? rules : null, hasLocks: rules.some((r) => r.isLocked) };
    accessSnapshotCache.set(req, snap);
    return snap as CachedAccessSnapshot & { rules: FolderPrivacyRule[] };
  };

  const sessionStillCurrent = (req: FastifyRequest) => getCurrentAccessSnapshot(req, false).sameAsInitial;
  // Wait for existing writers before dispatch, while no handler has touched
  // files or read a selection. A later race is a 503, never a replay.
  app.addHook('preHandler', async (req, reply) => {
    const role = req.routeOptions.config?.minRole;
    if (!role || role === 'public') return;
    if (requiresWriteCapacity(req.method, req.routeOptions.url ?? '')) {
      await withTransactionWhenReady(db, () => undefined);
      if (req.raw.aborted || reply.raw.destroyed) return reply;
    }
    // Even read-only requests can outlive a grant during validation. Reuse
    // the initial snapshot only if both its revision and expiry still match.
    const current = getCurrentAccessSnapshot(req, false);
    if (!current.sameAsInitial || !allowsRole(role, current.auth)) {
      return reply.code(403).send({ error: '访问权限已变化，请重新登录' });
    }
    setRequestUnlockedFolders(req, current.unlocked);
  });
  registerAuthRoutes(app, cfg, db, adminSecret);
  const readCurrentUnlocks = (req: FastifyRequest) => getCurrentAccessSnapshot(req, false).unlocked;
  const selectSingleMediaScopeStmt = db.prepare('SELECT library_id, folder_path FROM media WHERE id = ? AND (? OR deleted_at IS NULL)');
  const rowAccessible = (snap: CachedAccessSnapshot & { rules: FolderPrivacyRule[] }, libId: number, folderPath: string) => {
    const allowed = snap.auth.currentUser?.allowedLibraryIds;
    return (!Array.isArray(allowed) || allowed.includes(libId)) && (!snap.hasLocks || !getBlockingLockRule(snap.rules, libId, folderPath, snap.unlocked));
  };

  const mediaAccessStillCurrent = (req: FastifyRequest, id: number, includeDeleted = false) => {
    const snap = getCurrentAccessSnapshot(req);
    if (!snap.sameAsInitial) return false;
    const row = selectSingleMediaScopeStmt.get(id, Number(includeDeleted)) as { library_id: number | bigint; folder_path: string } | undefined;
    return Boolean(row && rowAccessible(snap, toNumber(row.library_id), String(row.folder_path ?? '')));
  };

  const filterStillAccessibleMediaIds = (req: FastifyRequest, ids: number[], includeDeleted = false): Set<number> => {
    const out = new Set<number>();
    if (ids.length === 0) return out;
    const snap = getCurrentAccessSnapshot(req);
    if (!snap.sameAsInitial) return out;
    for (let i = 0; i < ids.length; i += 400) {
      const slice = ids.slice(i, i + 400);
      const rows = db
        .prepare(`SELECT id, library_id, folder_path FROM media WHERE id IN (${slice.map(() => '?').join(',')}) AND (? OR deleted_at IS NULL)`)
        .all(...slice, Number(includeDeleted)) as Array<{ id: number | bigint; library_id: number | bigint; folder_path: string }>;
      for (const row of rows) {
        if (rowAccessible(snap, toNumber(row.library_id), String(row.folder_path ?? ''))) out.add(toNumber(row.id));
      }
    }
    return out;
  };

  const importTargetStillCurrent = (req: FastifyRequest, libraryId: number, folderPath: string) => {
    const snap = getCurrentAccessSnapshot(req);
    return snap.sameAsInitial && snap.auth.currentUser?.role !== 'viewer' && rowAccessible(snap, libraryId, folderPath);
  };

  registerBackupRoutes(app, cfg, db, aiManager, scanner, sessionStillCurrent);
  registerSystemRoutes(app, cfg, db, scanner, lan, sessionStillCurrent, autoIngestManager);
  registerLibraryRoutes(app, cfg, db, scanner, aiManager, sessionStillCurrent, autoIngestManager);
  registerIngestRoutes(app, autoIngestManager, sessionStillCurrent);
  registerTransferHistory(app, db);
  registerFolderAlbumRoutes(app, cfg, db, scanner, adminSecret, importTargetStillCurrent, mediaAccessStillCurrent, readCurrentUnlocks, sessionStillCurrent, aiManager);
  registerFolderPrivacyRoutes(app, cfg, db, adminSecret, sessionStillCurrent);
  registerImportRoutes(app, cfg, db, scanner, sessionStillCurrent, importTargetStillCurrent, mediaAccessStillCurrent, readCurrentUnlocks, aiManager);
  registerExportRoutes(app, cfg, db, sessionStillCurrent, mediaAccessStillCurrent, readCurrentUnlocks);
  const searchAccessCurrent = (req: FastifyRequest, unlockedAtDispatch?: string[]) => {
    if (!unlockedAtDispatch) return sessionStillCurrent(req);
    // A queued read can outlive a session or folder unlock even without any writes.
    accessSnapshotCache.delete(req);
    const current = getCurrentAccessSnapshot(req, false);
    return current.sameAsInitial && unlockedAtDispatch.every(key => current.unlocked.has(key));
  };
  registerTimelineRoutes(app, db, scanner, searchAccessCurrent, importTargetStillCurrent);
  registerMediaRoutes(app, cfg, db, scanner, aiManager, mediaAccessStillCurrent, filterStillAccessibleMediaIds, sessionStillCurrent, readCurrentUnlocks);
  registerAlbumRoutes(app, db);
  registerFamilyAlbums(app, db, cfg);
  registerSearchConditions(app, db, searchAccessCurrent);
  registerMobileLibrary(app, db, cfg.dataDir);
  registerSmartAlbumRoutes(app, db);
  registerTagRoutes(app, db, cfg);

  await app.register(async (shares) => {
    shares.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
      if (isDatabaseBusy(err)) {
        return reply.header('Retry-After', '1').code(503).send({ error: '图库正在写入，请稍后重试' });
      }
      if (isDiskFull(err)) {
        space.reportFull();
        return reply.code(507).send({ error: req.url.startsWith('/api/public/shares/') ? '分享内容暂时无法生成，请稍后重试' : DISK_MESSAGE });
      }
      if (isSpaceError(err) && err instanceof Error) {
        return reply.code(507).send({ error: req.url.startsWith('/api/public/shares/') ? '分享内容暂时无法生成，请稍后重试' : err.message });
      }
      if (err instanceof UnsafePathError) return reply.code(403).send({ error: '分享文件不可访问' });
      if (err instanceof FolderPrivacyUnavailableError || err instanceof FolderOperationError) {
        return reply.code(err.statusCode).send({ error: req.url.startsWith('/api/public/shares/') && err.statusCode >= 500 ? '分享内容暂时无法生成，请稍后重试' : err.message });
      }
      if (req.url.startsWith('/api/public/shares/') && (err.statusCode ?? 500) >= 500) {
        req.log.error({ err }, 'Shared media processing failed');
        return reply.code(err.statusCode ?? 500).send({ error: '分享内容暂时无法生成，请稍后重试' });
      }
      if (err instanceof Error && typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      req.log.error({ err }, 'Share request failed');
      return reply.code(500).send({ error: '分享服务暂时不可用，请稍后重试' });
    });
    registerShareRoutes(shares, cfg, db, lan, sessionStillCurrent);
  });
  registerAiRoutes(app, aiManager, sessionStillCurrent, mediaAccessStillCurrent, filterStillAccessibleMediaIds, readCurrentUnlocks);

  const stopMonitoring = space.monitor();
  const stopProfiling = startPerformanceMonitor(cfg.dbPath);
  app.addHook('onClose', async () => {
    stopProfiling();
    stopMonitoring();
    scanner.off('mediaRemoved', onScannerRemoved);
    await autoIngestManager.stopAll();
    await aiManager.stopAll();
  });

  await app.register(fastifyStatic, { serve: false, root: cfg.webDistDir, dotfiles: 'ignore', index: false });
  const assetsDir = path.join(cfg.webDistDir, 'assets');
  app.get<{ Params: { '*': string } }>('/assets/*', (req, reply) =>
    reply.sendFile(req.params['*'], assetsDir, { maxAge: '1y', immutable: true }),
  );
  for (const file of ['icon.svg', 'favicon.svg', 'icon-maskable.svg', 'manifest.webmanifest', 'sw.js', 'theme-init.js']) {
    app.get(`/${file}`, (_req, reply) => reply.sendFile(file));
  }
  for (const page of ['/s', '/s/']) {
    app.get(page, (_req, reply) => reply.code(400).header('Cache-Control', 'private, no-store')
      .type('text/plain; charset=utf-8').send(invalidShare));
  }
  for (const page of ['/', '/index.html', '/s/:token', '/s/:token/']) {
    app.get(page, (_req, reply) => {
      reply.header('Cache-Control', page.startsWith('/s/') ? 'private, no-store' : 'no-cache');
      return fs.existsSync(path.join(cfg.webDistDir, 'index.html'))
        ? reply.sendFile('index.html', { cacheControl: false })
        : reply.type('text/html; charset=utf-8').send('<h1>Lumina 相册 服务端运行中</h1><p>前端尚未构建，请运行 npm run build。</p>');
    });
  }

  app.setNotFoundHandler((req, reply) => {
    const pathname = req.url.split('?')[0];
    return reply.code(404).send({ error: pathname === '/api' || pathname.startsWith('/api/') ? 'API 接口不存在' : '页面或资源不存在' });
  });

  return app;
}
