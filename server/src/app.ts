import { recoverFolderMoves } from './media/folderMoveRecovery.js';
import fs from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import path from 'node:path';
import { UnsafePathError } from './media/osTrash.js';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import type { DatabaseSync } from 'node:sqlite';
import { createConfig, type AppConfig } from './config.js';
import { AiManager } from './ai/aiManager.js';
import type { ScanManager } from './media/scanner.js';
import {
  getOrCreateHmacSecret,
} from './services/cryptoAuth.js';
import type { LanDiscoveryService } from './services/lanDiscovery.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerAlbumRoutes } from './routes/albums.js';
import {
  configureAdminCredential,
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
import {
  FolderPrivacyUnavailableError,
  getUnlockSubjectKey,
  getBlockingLockForFolder,
  isMediaIdLockedForRequest,
  parseUnlockedFolderKeys,
  setRequestUnlockedFolders,
} from './media/folderPrivacy.js';
import { registerLibraryRoutes } from './routes/libraries.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerShareRoutes } from './routes/shares.js';
import { registerSmartAlbumRoutes } from './routes/smartAlbums.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerTagRoutes } from './routes/tags.js';
import { registerTimelineRoutes } from './routes/timeline.js';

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
    if (hostHeader && parsed.host === hostHeader) {
      return true;
    }
    if (trustForwardedHost) {
      const rawFwd = Array.isArray(forwardedHostHeader)
        ? forwardedHostHeader.join(',')
        : forwardedHostHeader;
      if (rawFwd) {
        const fwdHosts = rawFwd
          .split(',')
          .map((h) => h.trim())
          .filter(Boolean);
        if (fwdHosts.some((h) => parsed.host === h)) {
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
): Promise<FastifyInstance> {
  // Validate again at the server boundary so programmatic callers cannot silently
  // fall back to plaintext by passing a partial or modified TLS configuration.
  createConfig(cfg);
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
  const isSilentTest =
    cfg.port === 0 || process.env.NODE_ENV === 'test';

  // HTTP and HTTPS both use Node's HTTP/1 request and response interfaces.
  const serverOptions = {
    logger: isSilentTest ? false : { level: 'warn' },
    bodyLimit: 10 * 1024 * 1024,
    trustProxy: cfg.trustProxy,
    ...(https ? { https } : {}),
  };
  const app = Fastify(serverOptions);
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Content-Security-Policy', "frame-ancestors 'none'");
    return payload;
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof FolderPrivacyUnavailableError) {
      return reply.code(503).send({ error: error.message });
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

  app.addHook('onRequest', async (req, reply) => {
    const urlPath = req.routeOptions.url ?? req.url.split('?')[0];
    if (!urlPath.startsWith('/api/')) return;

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
    if (
      req.headers.origin &&
      !isAllowedOrigin(
        req.headers.origin,
        req.headers.host,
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
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
    setRequestAuth(req, auth);
    if (!auth.authenticated) {
      return reply.code(401).send({
        error: '需要输入管理员访问口令才能访问主相册',
        authRequired: true,
      });
    }
    setRequestUnlockedFolders(
      req,
      parseUnlockedFolderKeys(
        req,
        db,
        adminSecret,
        getUnlockSubjectKey(auth.currentUser?.id, req),
      ),
    );

    // 4. Enforce family role permissions (viewer = read-only + ZIP export, member = no host filesystem or admin operations)
    const role = auth.currentUser?.role ?? 'admin';
    const method = req.method.toUpperCase();
    if (role === 'viewer') {
      if (
        urlPath === '/api/system/browse-dirs' ||
        urlPath.startsWith('/api/users') ||
        urlPath.startsWith('/api/backup') ||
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
  const sessionStillCurrent = (req: FastifyRequest) => {
    const initial = getRequestAuth(req);
    const current = evaluateAdminAuth(req, cfg, db, adminSecret);
    return current.authenticated && JSON.stringify(current) === JSON.stringify(initial);
  };
  const readCurrentUnlocks = (req: FastifyRequest) =>
    parseUnlockedFolderKeys(req, db, adminSecret, getUnlockSubjectKey(getRequestAuth(req)?.currentUser?.id, req));
  const mediaAccessStillCurrent = (req: FastifyRequest, id: number, includeDeleted = false) => {
    if (!sessionStillCurrent(req)) return false;
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
    const row = db.prepare('SELECT library_id FROM media WHERE id = ? AND (? OR deleted_at IS NULL)').get(id, Number(includeDeleted));
    if (!row) return false;
    const allowed = auth.currentUser?.allowedLibraryIds;
    if (Array.isArray(allowed) && !allowed.includes(Number(row.library_id))) return false;
    const unlocked = parseUnlockedFolderKeys(req, db, adminSecret, getUnlockSubjectKey(auth.currentUser?.id, req));
    return !isMediaIdLockedForRequest(db, id, unlocked);
  };
  const importTargetStillCurrent = (req: FastifyRequest, libraryId: number, folderPath: string) => {
    if (!sessionStillCurrent(req)) return false;
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
    if (auth.currentUser?.role === 'viewer') return false;
    const allowed = auth.currentUser?.allowedLibraryIds;
    if (Array.isArray(allowed) && !allowed.includes(libraryId)) return false;
    const unlocked = parseUnlockedFolderKeys(req, db, adminSecret, getUnlockSubjectKey(auth.currentUser?.id, req));
    return !getBlockingLockForFolder(db, libraryId, folderPath, unlocked);
  };
  registerSystemRoutes(app, cfg, db, scanner, lan, sessionStillCurrent);
  registerLibraryRoutes(app, cfg, db, scanner, aiManager, sessionStillCurrent);
  registerFolderAlbumRoutes(app, cfg, db, scanner, adminSecret, importTargetStillCurrent, mediaAccessStillCurrent, readCurrentUnlocks);
  registerFolderPrivacyRoutes(app, cfg, db, adminSecret, sessionStillCurrent);
  registerImportRoutes(app, cfg, db, scanner, sessionStillCurrent, importTargetStillCurrent, mediaAccessStillCurrent, readCurrentUnlocks);
  registerExportRoutes(app, cfg, db, sessionStillCurrent, mediaAccessStillCurrent, readCurrentUnlocks);
  registerTimelineRoutes(app, db, scanner, sessionStillCurrent, importTargetStillCurrent);
  registerMediaRoutes(app, cfg, db, scanner, aiManager, mediaAccessStillCurrent);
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
  registerAiRoutes(app, aiManager, sessionStillCurrent, mediaAccessStillCurrent);

  app.addHook('onClose', async () => {
    scanner.off('mediaRemoved', onScannerRemoved);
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
      reply.header('Cache-Control', 'no-cache');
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
