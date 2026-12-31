import { debugFallback } from '../services/logger.js';
import { isActiveVideoCacheFile } from '../media/videoPipeline.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { runtimeDir, type AppConfig } from '../config.js';
import { getLibraryStats } from '../db/queries.js';
import { cachedDirectorySize, invalidateDirectorySize } from '../services/directoryUsage.js';
import { getUnlockedFolderKeys, listFolderPrivacyRules } from '../media/folderPrivacy.js';
import { isPathWithinAllowedRoots } from '../media/osTrash.js';
import { LEGACY_MOVE_RECOVERY_MESSAGE, type ScanManager } from '../media/scanner.js';
import type { AutoIngestEvent, AutoIngestManager } from '../media/autoIngest.js';
import { probeMediaTools } from '../media/videoPipeline.js';
import type { LanDiscoveryService } from '../services/lanDiscovery.js';
import { diskSpace } from '../services/diskSpace.js';
import { createUpdateChecker, UpdateCheckError } from '../services/softwareUpdates.js';
import { AUDIT_LOG_QUERY_SCHEMA, buildOpenApiDocument } from '../services/apiContract.js';
import { listAuditLogs } from '../services/auditLog.js';
import type { ClearCacheResult, ClearCacheTarget, DirBrowseEntry, DirBrowseResponse, ScanProgressEvent, SystemDiagnostics } from '../types.js';
import { getAllowedLibraryIds, getRequestAuth, isGlobalAdmin, requireGlobalAdmin } from './auth.js';
import { openSseStream } from './routeUtils.js';

function isRunningInContainer(): boolean {
  if (process.platform !== 'linux') return false;
  if (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) return true;
  try {
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
    return /(docker|containerd|kubepods|lxc)/i.test(cgroup);
  } catch {
    return false;
  }
}

const ACTIVE_TMP_GRACE_MS = 5 * 60_000;

async function purgeCacheDirectoryFiles(rootDir: string): Promise<{ freedBytes: number; removedFiles: number }> {
  let freedBytes = 0;
  let removedFiles = 0;
  const now = Date.now();

  const walk = async (dir: string, isRoot: boolean): Promise<void> => {
    const entries = await fsPromises.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      const st = await fsPromises.lstat(fullPath).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(fullPath, false);
        continue;
      }
      if (!st.isFile()) continue;
      if (isActiveVideoCacheFile(fullPath)) continue;
      if (
        (ent.name.endsWith('.tmp') || ent.name.endsWith('.tmp.mp4') || ent.name.endsWith('.tmp.ts')) &&
        now - st.mtimeMs < ACTIVE_TMP_GRACE_MS
      ) continue;
      try {
        await fsPromises.unlink(fullPath);
        freedBytes += st.size;
        removedFiles++;
      } catch { /* ignore concurrent unlink */ debugFallback('system.unlinkCacheEntry'); }
    }
    if (!isRoot) {
      await fsPromises.rmdir(dir).catch(() => debugFallback('system.pruneCacheDirectory'));
    }
  };

  await walk(rootDir, true);
  return { freedBytes, removedFiles };
}

function readBuildRevision() {
  try {
    const candidate = path.resolve(runtimeDir, 'build-info.json');
    const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
    return {
      commit: typeof parsed.commit === 'string' && parsed.commit.trim() ? parsed.commit.trim() : null,
      committedAt: typeof parsed.committedAt === 'string' && Number.isFinite(Date.parse(parsed.committedAt)) ? parsed.committedAt : null,
    };
  } catch {
    return { commit: null, committedAt: null };
  }
}

function sanitizeScanState(
  state: ScanProgressEvent,
  allowed: number[] | null,
  currentFileLibId: number | null,
  hasLockedFolders: boolean,
  canInspectRecoveryPaths: boolean,
): ScanProgressEvent {
  const hideCounts = (value: ScanProgressEvent): ScanProgressEvent => ({
    ...value,
    ...(!canInspectRecoveryPaths && value.message?.startsWith(LEGACY_MOVE_RECOVERY_MESSAGE) ? { message: LEGACY_MOVE_RECOVERY_MESSAGE } : {}),
    ...(hasLockedFolders ? { currentFile: null, message: undefined, scannedFiles: 0, newFiles: 0, updatedFiles: 0, removedFiles: 0, relocatedFiles: 0 } : {}),
    ...(allowed !== null || hasLockedFolders ? { thumbnailsDone: 0, thumbnailsTotal: 0 } : {}),
  });
  if (allowed === null) return hideCounts(state);
  const watchWarnings = state.watchWarnings?.filter((w) => allowed.includes(w.libraryId));
  const safeCurrentFile = state.currentFile && currentFileLibId !== null && allowed.includes(currentFileLibId) ? state.currentFile : null;
  // Idle and cross-library progress has no attributable library. Its last
  // message and counters may describe a different user's scan.
  if (state.libraryId === null || !allowed.includes(state.libraryId)) {
    return hideCounts({
      status: 'idle', libraryId: null, libraryName: null,
      scannedFiles: 0, newFiles: 0, updatedFiles: 0, removedFiles: 0, relocatedFiles: 0,
      thumbnailsDone: 0, thumbnailsTotal: 0, currentFile: null, watchWarnings,
    });
  }
  return hideCounts({ ...state, currentFile: safeCurrentFile, watchWarnings });
}

function isDirReadable(dirPath: string): boolean {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false;
    fs.accessSync(dirPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function getQuickRoots(allowedRoots: string[]): DirBrowseEntry[] {
  if (allowedRoots.length > 0) {
    return allowedRoots.filter(isDirReadable).map((p) => ({ name: path.basename(p) || p, path: p, isReadable: true }));
  }
  const home = os.homedir();
  const candidates: Array<{ name: string; path: string }> = [
    { name: '主目录 (Home)', path: home },
    { name: '图片 (Pictures)', path: path.join(home, 'Pictures') },
    { name: '桌面 (Desktop)', path: path.join(home, 'Desktop') },
    { name: '下载 (Downloads)', path: path.join(home, 'Downloads') },
  ];
  return candidates
    .filter(c => isPathWithinAllowedRoots(c.path, allowedRoots, true) && isDirReadable(c.path))
    .map(c => ({ ...c, isReadable: true }));
}

const FALLBACK_ICON_SVG = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs>
    <linearGradient id="bg" x1="8%" y1="4%" x2="92%" y2="96%">
      <stop offset="0%" stop-color="#0a1628" /><stop offset="48%" stop-color="#0f3149" /><stop offset="100%" stop-color="#135d66" />
    </linearGradient>
    <radialGradient id="glow" cx="84%" cy="82%" r="64%">
      <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.56" /><stop offset="100%" stop-color="#135d66" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="sky" x1="16%" y1="0%" x2="86%" y2="100%">
      <stop offset="0%" stop-color="#0c2d48" /><stop offset="40%" stop-color="#155e75" /><stop offset="72%" stop-color="#e07a38" /><stop offset="100%" stop-color="#fde68a" />
    </linearGradient>
    <linearGradient id="spark" x1="18%" y1="12%" x2="86%" y2="88%">
      <stop offset="0%" stop-color="#fef08a" /><stop offset="100%" stop-color="#d97706" />
    </linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)" />
  <rect width="512" height="512" fill="url(#glow)" />
  <g transform="translate(256 256) scale(0.84) translate(-256 -256)">
    <g transform="rotate(3.5 256 256)">
      <rect x="112" y="106" width="288" height="296" rx="46" fill="#ffffff" />
      <rect x="134" y="128" width="244" height="222" rx="28" fill="url(#sky)" />
      <circle cx="300" cy="206" r="30" fill="#fef08a" />
      <path d="M 134 316 L 208 242 L 266 292 L 324 252 L 378 308 L 378 350 L 134 350 Z" fill="#0c2033" />
    </g>
    <path d="M 384 328 C 387 356, 396 365, 424 368 C 396 371, 387 380, 384 408 C 381 380, 372 371, 344 368 C 372 365, 381 356, 384 328 Z" fill="url(#spark)" stroke="#ffffff" stroke-width="4" stroke-linejoin="round" />
  </g>
</svg>`);

export function registerSystemRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  lan: LanDiscoveryService,
  sessionStillCurrent: (req: FastifyRequest) => boolean,
  autoIngest?: AutoIngestManager,
): void {
  const iconCache = new Map<string, Buffer>();
  const eventStreams = new Map<ServerResponse, number | null>();
  app.addHook('preClose', async () => {
    for (const stream of eventStreams.keys()) stream.end();
  });

  const loadIconSvg = (maskable: boolean): Buffer => {
    const names = maskable ? ['icon-maskable.svg', 'icon.svg'] : ['icon.svg'];
    for (const name of names) {
      for (const candidate of [path.join(cfg.webDistDir, name), path.resolve(cfg.webDistDir, '../public', name)]) {
        try {
          if (fs.existsSync(candidate)) return fs.readFileSync(candidate);
        } catch { /* fall through */ debugFallback('system.readIcon'); }
      }
    }
    return FALLBACK_ICON_SVG;
  };

  app.get<{ Params: { size: string }; Querystring: { maskable?: string } }>('/api/system/pwa-icon/:size', { config: { minRole: 'public' } }, async (req, reply) => {
    const raw = Number(req.params.size.replace(/\.png$/i, ''));
    const size = raw === 180 || raw === 192 || raw === 512 ? raw : 192;
    // iOS apple-touch-icon (180px) always clips corners and fills transparency with black,
    // so it always uses the full-bleed maskable artwork.
    const maskable = size === 180 || req.query.maskable === '1';
    const cacheKey = `${size}:${maskable ? 'm' : 'a'}`;
    let buf = iconCache.get(cacheKey);
    if (!buf) {
      buf = await sharp(loadIconSvg(maskable), { density: 300 }).resize(size, size).png().toBuffer();
      iconCache.set(cacheKey, buf);
    }
    return reply.code(200).header('Content-Type', 'image/png').header('Content-Length', buf.length).header('Cache-Control', 'public, max-age=31536000, immutable').send(buf);
  });

  app.get('/api/health', { config: { minRole: 'public' } }, async (_req, reply) => {
    return reply.code(200).header('Cache-Control', 'no-store').send({ status: 'ok' });
  });

  app.get('/api/system/info', { config: { minRole: 'viewer' } }, async (req) => {
    const diskLevel = await diskSpace(cfg).check();
    const allowed = getAllowedLibraryIds(req);
    const globalAdmin = isGlobalAdmin(req);
    const privacy = listFolderPrivacyRules(db);
    return {
      diskLevel,
      version: cfg.version,
      platform: process.platform,
      arch: process.arch,
      hostname: globalAdmin ? os.hostname() : '',
      dataDir: globalAdmin ? cfg.dataDir : '',
      stats: getLibraryStats(db, allowed, getUnlockedFolderKeys(req)),
      scan: sanitizeScanState(scanner.getState(), allowed, scanner.getCurrentFileLibraryId(), privacy.some((r) => r.isLocked || (!globalAdmin && r.isExcluded)), globalAdmin && privacy.length === 0),
    };
  });

  app.get('/api/system/network', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可访问主机网络信息')) return;
    return lan.getNetworkInfo(cfg.port, cfg.host, {
      tlsEnabled: Boolean(cfg.tlsCertPath),
      publicOrigin: cfg.publicOrigin,
      inContainer: isRunningInContainer(),
    });
  });

  const revision = readBuildRevision();
  const updates = createUpdateChecker({
    ...revision, version: cfg.version, platform: process.platform, arch: process.arch,
    installation: isRunningInContainer() ? 'container'
      : process.platform === 'darwin' && process.env.LUMINA_BUNDLED_RUNTIME === '1' ? 'macos' : 'source',
  });
  app.get('/api/system/updates', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可查看软件更新')) return;
    return updates.status();
  });
  app.post('/api/system/updates/check', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可检查软件更新')) return;
    try {
      return await updates.check();
    } catch (error) {
      const message = error instanceof UpdateCheckError ? error.message : '相册服务无法连接 GitHub，请检查网络后重试。';
      return reply.code(502).send({ error: message });
    }
  });

  app.get<{ Querystring: { refresh?: string } }>('/api/system/diagnostics', { config: { minRole: 'admin' } }, async (req, reply): Promise<SystemDiagnostics | void> => {
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可查看运行诊断信息')) return;
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const [mediaTools, thumbsSm, thumbsLg, videoPreviews] = await Promise.all([
      probeMediaTools(refresh),
      cachedDirectorySize(db, cfg.thumbsSmDir, refresh),
      cachedDirectorySize(db, cfg.thumbsLgDir, refresh),
      cachedDirectorySize(db, cfg.videoPreviewsDir, refresh),
    ]);
    const customTrash = process.env.LUMINA_TRASH_DIR?.trim() || null;
    return {
      version: cfg.version,
      commit: revision.commit,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      inContainer: isRunningInContainer(),
      uptimeSec: Math.floor(process.uptime()),
      memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      scanConcurrency: cfg.scanConcurrency,
      scanIntervalMin: cfg.scanIntervalMin,
      aiThrottleMs: cfg.aiThrottleMs,
      aiQuietHours: cfg.aiQuietHours?.raw ?? null,
      autoBackupIntervalHours: cfg.autoBackupIntervalHours,
      autoBackupKeep: cfg.autoBackupKeep,
      trashMode: customTrash ? 'custom-dir' : 'os-trash',
      trashDir: customTrash ? path.resolve(customTrash) : null,
      cacheBytes: { thumbsSm, thumbsLg, videoPreviews },
      mediaTools,
    };
  });

  app.post<{ Body: { targets?: ClearCacheTarget[] } }>('/api/system/clear-cache', { config: { minRole: 'admin' } }, async (req, reply): Promise<ClearCacheResult | void> => {
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可清理运行缓存')) return;
    const rawTargets = Array.isArray(req.body?.targets) ? req.body.targets : ['thumbsLg', 'videoPreviews'];
    const targets = Array.from(
      new Set(rawTargets.filter((t): t is ClearCacheTarget => t === 'thumbsLg' || t === 'videoPreviews')),
    );
    if (targets.length === 0) {
      return reply.code(400).send({ error: '请至少选择一项可重建缓存（thumbsLg 或 videoPreviews）' });
    }
    let freedBytes = 0;
    let removedFiles = 0;
    for (const target of targets) {
      const dir = target === 'thumbsLg' ? cfg.thumbsLgDir : cfg.videoPreviewsDir;
      const res = await purgeCacheDirectoryFiles(dir).finally(() => invalidateDirectorySize(db, dir));
      freedBytes += res.freedBytes;
      removedFiles += res.removedFiles;
    }
    await diskSpace(cfg).check(true);
    return { freedBytes, removedFiles, targets };
  });

  app.get('/api/system/openapi.json', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可查看 OpenAPI 接口契约')) return;
    reply.header('Cache-Control', 'private, no-store');
    return buildOpenApiDocument(app, cfg.version);
  });

  app.get<{ Querystring: { limit?: number; beforeId?: number; action?: string } }>(
    '/api/system/audit-logs',
    { config: { minRole: 'admin' }, schema: AUDIT_LOG_QUERY_SCHEMA },
    async (req, reply) => {
      if (!requireGlobalAdmin(req, reply, '仅全局管理员可查看安全审计日志')) return;
      reply.header('Cache-Control', 'private, no-store');
      return listAuditLogs(db, {
        limit: req.query.limit ? Number(req.query.limit) : undefined,
        beforeId: req.query.beforeId ? Number(req.query.beforeId) : undefined,
        action: req.query.action,
      });
    },
  );

  app.get<{ Querystring: { path?: string } }>('/api/system/browse-dirs', { config: { minRole: 'admin' } }, async (req, reply): Promise<DirBrowseResponse> => {
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可浏览宿主机目录')) return undefined as unknown as DirBrowseResponse;
    const quickRoots = getQuickRoots(cfg.allowedRoots);
    if (req.query.path !== undefined && typeof req.query.path !== 'string') {
      return reply.code(400).send({ error: '无效的目录路径' }) as unknown as DirBrowseResponse;
    }
    const rawPath = req.query.path?.trim();
    if (!rawPath) {
      const first = quickRoots[0]?.path;
      return first ? await listDirResponse(first, quickRoots, cfg.allowedRoots) : { currentPath: null, parentPath: null, quickRoots: [], entries: [] };
    }

    const resolved = path.resolve(rawPath);
    if (!isPathWithinAllowedRoots(resolved, cfg.allowedRoots, true)) {
      return reply.code(403).send({ error: '该目录不在允许访问的根目录白名单内' }) as unknown as DirBrowseResponse;
    }
    if (!isDirReadable(resolved)) {
      return reply.code(400).send({ error: '目录不存在或没有读取权限' }) as unknown as DirBrowseResponse;
    }
    return await listDirResponse(resolved, quickRoots, cfg.allowedRoots);
  });

  app.get('/api/system/events', { config: { minRole: 'viewer' } }, (req, reply) => {
    const allowed = getAllowedLibraryIds(req);
    const globalAdmin = isGlobalAdmin(req);
    const initial = scanner.getState();

    let sendEvent = (_event: string, _data: unknown) => {};
    const onProgress = (ev: ScanProgressEvent) => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      try {
        const privacy = listFolderPrivacyRules(db);
        sendEvent('progress', sanitizeScanState(ev, allowed, scanner.getCurrentFileLibraryId(), privacy.some((r) => r.isLocked || (!globalAdmin && r.isExcluded)), globalAdmin && privacy.length === 0));
      } catch {
        reply.raw.destroy();
      }
    };
    const onIngested = (ev: AutoIngestEvent) => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      if (allowed !== null && !allowed.includes(ev.targetLibraryId)) return;
      let hasLocked = false;
      try {
        hasLocked = listFolderPrivacyRules(db).some((rule) => rule.isLocked);
      } catch {
        return;
      }
      sendEvent('ingest', { watcherId: globalAdmin ? ev.watcherId : 0, importedCount: hasLocked ? 0 : ev.importedCount });
    };

    let unsubscribe: (() => void) | undefined;
    const sse = openSseStream(req, reply, {
      streams: eventStreams,
      owner: getRequestAuth(req)?.currentUser?.id ?? null,
      limitError: '扫描状态连接数已达上限',
      sessionStillCurrent,
      heartbeatMs: 20_000,
      heartbeatPayload: ': ping\n\n',
      onClose: () => {
        unsubscribe?.();
        scanner.off('progress', onProgress);
        autoIngest?.off('ingested', onIngested);
      },
    });
    if (!sse) return;
    ({ sendEvent } = sse);

    scanner.on('progress', onProgress);
    autoIngest?.on('ingested', onIngested);
    onProgress(initial);
    unsubscribe = diskSpace(cfg).subscribe(level => sendEvent('disk', level));
  });
}

async function listDirResponse(dirPath: string, quickRoots: DirBrowseEntry[], allowedRoots: string[]): Promise<DirBrowseResponse> {
  const dirents = await fsPromises.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  const entries: DirBrowseEntry[] = [];
  for (const d of dirents) {
    if ((!d.isDirectory() && !d.isSymbolicLink()) || d.name.startsWith('.')) continue;
    const full = path.join(dirPath, d.name);
    if (!isPathWithinAllowedRoots(full, allowedRoots)) continue;
    let readable = false;
    try {
      if (!(await fsPromises.stat(full)).isDirectory()) continue;
      await fsPromises.access(full, fs.constants.R_OK);
      readable = true;
    } catch {
      readable = false;
    }
    entries.push({ name: d.name, path: full, isReadable: readable });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const parent = path.dirname(dirPath);
  const canNavigateParent = parent !== dirPath && isPathWithinAllowedRoots(parent, allowedRoots, true);
  return { currentPath: dirPath, parentPath: canNavigateParent ? parent : null, quickRoots, entries };
}
