import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import { getLibraries, reconcilePeopleIntegrity, syncMediaFtsBatch } from '../db/queries.js';
import { assertNotOverlappingIngestWatchers, type AutoIngestManager } from '../media/autoIngest.js';
import { invalidateFolderTreeCache } from '../media/folderAlbums.js';
import { getUnlockedFolderKeys, isCaseInsensitiveDirectory } from '../media/folderPrivacy.js';
import { deleteCachedThumbs } from '../media/imagePipeline.js';
import { rootIdentity } from '../media/libraryRoots.js';
import { appStorageExclusion, isPathWithinAllowedRoots } from '../media/osTrash.js';
import type { ScanManager } from '../media/scanner.js';
import { getAllowedLibraryIds, isGlobalAdmin, isLibraryAllowed } from './auth.js';
import { isTruthyQueryFlag, requirePositiveId } from './routeUtils.js';

export function registerLibraryRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  ai?: AiManager,
  sessionStillCurrent?: (req: FastifyRequest) => boolean,
  autoIngest?: AutoIngestManager,
): void {
  const manualScans = new Map<number, { forcePrune: boolean; verifyIndex: boolean }>();
  function queueManualScan(req: FastifyRequest, libraryId: number, forcePrune = false, verifyIndex = false) {
    const existing = manualScans.get(libraryId);
    if (existing) return (existing.forcePrune || !forcePrune) && (existing.verifyIndex || !verifyIndex);
    manualScans.set(libraryId, { forcePrune, verifyIndex });
    void scanner
      .queueLibraryScan(libraryId, {
        forcePrune, verifyIndex,
        beforeScan: () => (!sessionStillCurrent || sessionStillCurrent(req)) && isLibraryAllowed(req, libraryId),
      })
      .catch((error) => {
        req.log.error({ err: error }, 'Manual library scan failed');
      })
      .finally(() => manualScans.delete(libraryId));
    return true;
  }

  app.get('/api/libraries', { config: { minRole: 'viewer' } }, async (req) => {
    const allowed = getAllowedLibraryIds(req);
    return {
      libraries: getLibraries(db, getUnlockedFolderKeys(req))
        .filter((l) => !allowed || allowed.includes(l.id))
        .map((l) => isGlobalAdmin(req) ? l : { ...l, rootPath: '' }),
    };
  });

  app.post<{ Body: { name?: string; rootPath: string } }>('/api/libraries', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (typeof req.body?.rootPath !== 'string' || (req.body.name != null && typeof req.body.name !== 'string')) {
      return reply.code(400).send({ error: '图库路径和名称必须为文本' });
    }
    const rawPath = req.body.rootPath.trim();
    if (!rawPath) return reply.code(400).send({ error: '请提供有效的照片目录路径' });

    const rootPath = path.resolve(rawPath);
    if (!isPathWithinAllowedRoots(rootPath, cfg.allowedRoots)) {
      return reply.code(403).send({ error: '请选择允许访问的目录。外接磁盘或网络挂载点需先在 LUMINA_ALLOWED_ROOTS 中配置，回收目录不能登记为图库。' });
    }
    try {
      if (!fs.statSync(rootPath).isDirectory()) return reply.code(400).send({ error: '该路径不是文件夹' });
      fs.accessSync(rootPath, fs.constants.R_OK);
    } catch {
      return reply.code(400).send({ error: '文件夹不存在或无法读取' });
    }

    const canonicalRoot = fs.realpathSync.native(rootPath);
    if (!isPathWithinAllowedRoots(canonicalRoot, cfg.allowedRoots)) {
      return reply.code(403).send({ error: '该目录的实际位置不在允许访问的根目录内' });
    }
    // Docker places the private trash under /photos. The scanner excludes
    // that subtree, and it can never itself be registered as a library.
    if (appStorageExclusion(canonicalRoot, cfg, false)) {
      return reply.code(409).send({ error: '图库目录不能与应用数据或缓存目录重叠' });
    }

    const roots = db.prepare('SELECT root_path FROM libraries').all();
    const contains = (parent: string, child: string, ci: boolean) => {
      const p = ci ? privacyCaseFold(parent) : parent;
      const c = ci ? privacyCaseFold(child) : child;
      const rel = path.relative(p, c);
      return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
    };
    const rootCi = isCaseInsensitiveDirectory(canonicalRoot);
    if (
      roots.some((row) => {
        const stored = String(row.root_path);
        const other = fs.existsSync(stored) ? fs.realpathSync.native(stored) : path.resolve(stored);
        const ci = rootCi || isCaseInsensitiveDirectory(other);
        return contains(other, canonicalRoot, ci) || contains(canonicalRoot, other, ci);
      })
    ) {
      return reply.code(409).send({ error: '该目录已登记，或与已有图库目录重叠' });
    }
    assertNotOverlappingIngestWatchers(db, canonicalRoot);

    const name = req.body.name?.trim() || path.basename(rootPath) || '我的相册';
    const res = db
      .prepare('INSERT INTO libraries (name, root_path, is_readonly, created_at, root_identity) VALUES (?, ?, 0, ?, ?)')
      .run(name, canonicalRoot, new Date().toISOString(), rootIdentity(canonicalRoot));

    const libId = toNumber(res.lastInsertRowid);
    invalidateFolderTreeCache(canonicalRoot);
    scanner.watchLibrary(libId, canonicalRoot);
    scanner.queueLibraryScan(libId).catch((err) => {
      console.error('[libraries] Initial scan failed:', err);
    });

    const created = getLibraries(db).find((l) => l.id === libId);
    return reply.code(201).send({ library: created ? { ...created, isOnline: true } : null });
  });

  app.delete<{ Params: { id: string } }>('/api/libraries/:id', { config: { minRole: 'admin' } }, async (req, reply) => {
    const id = requirePositiveId(req.params.id, reply, '无效的图库 ID');
    if (!id) return;
    const existing = db.prepare('SELECT id, root_path FROM libraries WHERE id = ?').get(id) as { id: number | bigint; root_path: string } | undefined;
    if (!existing) return reply.code(404).send({ error: '图库不存在' });

    const releaseIngest = await autoIngest?.stopWatchersForLibrary(id);
    let removed = false;
    try {
      await scanner.unwatchLibrary(id);
      if (sessionStillCurrent && !sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化' });
      if (!db.prepare('SELECT 1 FROM libraries WHERE id=? AND root_path=?').get(id, existing.root_path)) {
        return reply.code(409).send({ error: '图库已变化，请刷新后重试' });
      }
      const faceIdsByMedia = new Map<number, number[]>();
      // An already running ingest may commit while its watcher is draining.
      // Collect all dependent rows in the same write transaction as deletion.
      const mediaIds = withTransaction(db, () => {
        const ids = db.prepare('SELECT id FROM media WHERE library_id = ?').all(id).map(row => toNumber(row.id));
        const faces = db.prepare('SELECT mf.id, mf.media_id FROM media_faces mf JOIN media m ON m.id=mf.media_id WHERE m.library_id=?').all(id);
        for (const face of faces) {
          const mid = toNumber(face.media_id);
          const arr = faceIdsByMedia.get(mid) ?? [];
          arr.push(toNumber(face.id));
          faceIdsByMedia.set(mid, arr);
        }
        db.prepare('DELETE FROM libraries WHERE id = ?').run(id);
        syncMediaFtsBatch(db, ids);
        reconcilePeopleIntegrity(db);
        return ids;
      });
      removed = true;
      invalidateFolderTreeCache(existing.root_path);
      ai?.removeMediaVectors(mediaIds);
      // Bound file descriptor pressure on large libraries.
      for (let i = 0; i < mediaIds.length; i += 32) {
        await Promise.allSettled(mediaIds.slice(i, i + 32).map(mid => deleteCachedThumbs(cfg, mid, faceIdsByMedia.get(mid) ?? [])));
      }
      return { ok: true, removedCount: mediaIds.length };
    } finally {
      releaseIngest?.();
      if (!removed) {
        const current = db.prepare('SELECT root_path FROM libraries WHERE id=?').get(id);
        if (current) scanner.watchLibrary(id, String(current.root_path));
      }
      await autoIngest?.syncWatchers();
    }
  });

  app.post<{ Params: { id: string }; Querystring: { forcePrune?: string; verifyIndex?: string } }>('/api/libraries/:id/scan', { config: { minRole: 'member' } }, async (req, reply) => {
    const id = requirePositiveId(req.params.id, reply, '无效的图库 ID');
    if (!id) return;
    if (!isLibraryAllowed(req, id)) return reply.code(403).send({ error: '无权扫描该图库目录' });
    if (!db.prepare('SELECT id FROM libraries WHERE id = ?').get(id)) return reply.code(404).send({ error: '图库不存在' });
    const forcePrune = isTruthyQueryFlag(req.query.forcePrune);
    if (forcePrune && !isGlobalAdmin(req)) return reply.code(403).send({ error: '清理缺失索引需要管理员权限' });
    const verifyIndex = isTruthyQueryFlag(req.query.verifyIndex);
    if (verifyIndex && !isGlobalAdmin(req)) return reply.code(403).send({ error: '核验索引需要管理员权限' });
    if (!queueManualScan(req, id, forcePrune, verifyIndex)) return reply.code(409).send({ error: '该图库正在扫描，请在完成后重试' });
    return { ok: true };
  });

  app.post('/api/libraries/scan-all', { config: { minRole: 'member' } }, async (req) => {
    for (const row of db.prepare('SELECT id FROM libraries ORDER BY id').all()) {
      const id = toNumber(row.id);
      if (isLibraryAllowed(req, id)) queueManualScan(req, id);
    }
    return { ok: true };
  });
}
