import { rootIdentity } from '../media/libraryRoots.js';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import { getLibraries, reconcilePeopleIntegrity } from '../db/queries.js';
import { invalidateFolderTreeCache } from '../media/folderAlbums.js';
import { deleteCachedThumbs } from '../media/imagePipeline.js';
import { appStorageExclusion, isPathWithinAllowedRoots } from '../media/osTrash.js';
import { getUnlockedFolderKeys, isCaseInsensitiveDirectory } from '../media/folderPrivacy.js';
import {
  assertNotOverlappingIngestWatchers,
  type AutoIngestManager,
} from '../media/autoIngest.js';
import { FolderOperationError } from '../media/folderAlbums.js';
import type { ScanManager } from '../media/scanner.js';
import { getRequestAuth, getAllowedLibraryIds, isLibraryAllowed } from './auth.js';

export function registerLibraryRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  ai?: AiManager,
  sessionStillCurrent?: (req: FastifyRequest) => boolean,
  autoIngest?: AutoIngestManager,
): void {
  const manualScans = new Map<number, boolean>();
  function queueManualScan(req: FastifyRequest, libraryId: number, forcePrune = false) {
    const existing = manualScans.get(libraryId);
    if (existing !== undefined) return existing || !forcePrune;
    manualScans.set(libraryId, forcePrune);
    void scanner.queueLibraryScan(libraryId, {
      forcePrune,
      beforeScan: () => (!sessionStillCurrent || sessionStillCurrent(req)) && isLibraryAllowed(req, libraryId),
    }).catch((error) => {
      req.log.error({ err: error }, 'Manual library scan failed');
    }).finally(() => manualScans.delete(libraryId));
    return true;
  }
  app.get('/api/libraries', async (req) => {
    const allowed = getAllowedLibraryIds(req);
    const list = getLibraries(db, getUnlockedFolderKeys(req)).filter((l) =>
      allowed ? allowed.includes(l.id) : true,
    );
    return {
      libraries: list,
    };
  });

  app.post<{ Body: { name?: string; rootPath: string } }>(
    '/api/libraries',
    async (req, reply) => {
      const rawPath = req.body?.rootPath?.trim();
      if (!rawPath) {
        return reply.code(400).send({ error: '请提供有效的照片目录路径' });
      }

      const rootPath = path.resolve(rawPath);
      if (!isPathWithinAllowedRoots(rootPath, cfg.allowedRoots)) {
        return reply
          .code(403)
          .send({ error: '该目录不在允许访问的根目录白名单内' });
      }

      try {
        const st = fs.statSync(rootPath);
        if (!st.isDirectory()) {
          return reply.code(400).send({ error: '该路径不是文件夹' });
        }
        fs.accessSync(rootPath, fs.constants.R_OK);
      } catch {
        return reply.code(400).send({ error: '文件夹不存在或无法读取' });
      }

      const canonicalRoot = fs.realpathSync.native(rootPath);
      if (!isPathWithinAllowedRoots(canonicalRoot, cfg.allowedRoots)) {
        return reply.code(403).send({ error: '该目录的实际位置不在允许访问的根目录内' });
      }
      if (appStorageExclusion(canonicalRoot, cfg)) {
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
      if (roots.some(row => {
        const stored = String(row.root_path);
        const other = fs.existsSync(stored) ? fs.realpathSync.native(stored) : path.resolve(stored);
        const ci = rootCi || isCaseInsensitiveDirectory(other);
        return contains(other, canonicalRoot, ci) || contains(canonicalRoot, other, ci);
      })) {
        return reply.code(409).send({ error: '该目录已登记，或与已有图库目录重叠' });
      }
      try {
        assertNotOverlappingIngestWatchers(db, canonicalRoot);
      } catch (err) {
        if (err instanceof FolderOperationError) {
          return reply.code(err.statusCode).send({ error: err.message });
        }
        throw err;
      }

      const name =
        req.body.name?.trim() || path.basename(rootPath) || '我的相册';
      const nowIso = new Date().toISOString();
      const res = db
        .prepare(
          `
          INSERT INTO libraries (name, root_path, is_readonly, created_at, root_identity)
          VALUES (?, ?, 1, ?, ?)
          `,
        )
        .run(name, canonicalRoot, nowIso, rootIdentity(canonicalRoot));

      const libId = toNumber(res.lastInsertRowid);
      invalidateFolderTreeCache(canonicalRoot);
      scanner.watchLibrary(libId, canonicalRoot);
      scanner.queueLibraryScan(libId).catch((err) => {
        console.error('[libraries] Initial scan failed:', err);
      });

      const created = getLibraries(db).find((l) => l.id === libId);
      return reply
        .code(201)
        .send({ library: created ? { ...created, isOnline: true } : null });
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/libraries/:id',
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: '无效的图库 ID' });
      }

      const existing = db
        .prepare('SELECT id, root_path FROM libraries WHERE id = ?')
        .get(id) as { id: number | bigint; root_path: string } | undefined;
      if (!existing) {
        return reply.code(404).send({ error: '图库不存在' });
      }

      await scanner.unwatchLibrary(id);
      invalidateFolderTreeCache(existing.root_path);

      const mediaRows = db
        .prepare('SELECT id FROM media WHERE library_id = ?')
        .all(id) as Array<{ id: number | bigint }>;
      const mediaIds = mediaRows.map((r) => toNumber(r.id));
      const faceRows = db
        .prepare(
          'SELECT mf.id, mf.media_id FROM media_faces mf JOIN media m ON m.id = mf.media_id WHERE m.library_id = ?',
        )
        .all(id) as Array<{ id: number | bigint; media_id: number | bigint }>;
      const faceIdsByMedia = new Map<number, number[]>();
      for (const fr of faceRows) {
        const mid = toNumber(fr.media_id);
        const arr = faceIdsByMedia.get(mid) ?? [];
        arr.push(toNumber(fr.id));
        faceIdsByMedia.set(mid, arr);
      }

      await autoIngest?.stopWatchersForLibrary(id);

      withTransaction(db, () => {
        if (mediaIds.length > 0) {
          const CHUNK = 400;
          for (let i = 0; i < mediaIds.length; i += CHUNK) {
            const slice = mediaIds.slice(i, i + CHUNK);
            const ph = slice.map(() => '?').join(',');
            db.prepare(`DELETE FROM media_fts WHERE rowid IN (${ph})`).run(
              ...slice,
            );
          }
        }
        db.prepare('DELETE FROM libraries WHERE id = ?').run(id);
        reconcilePeopleIntegrity(db);
      });

      await autoIngest?.syncWatchers();
      ai?.removeMediaVectors(mediaIds);
      Promise.all(
        mediaIds.map((mid) =>
          deleteCachedThumbs(cfg, mid, faceIdsByMedia.get(mid) ?? []),
        ),
      ).catch(() => {});

      return { ok: true, removedCount: mediaIds.length };
    },
  );

  app.post<{
    Params: { id: string };
    Querystring: { forcePrune?: string };
  }>('/api/libraries/:id/scan', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: '无效的图库 ID' });
    }
    if (!isLibraryAllowed(req, id)) {
      return reply.code(403).send({ error: '无权扫描该图库目录' });
    }
    const existing = db
      .prepare('SELECT id FROM libraries WHERE id = ?')
      .get(id);
    if (!existing) {
      return reply.code(404).send({ error: '图库不存在' });
    }
    const forcePrune =
      req.query.forcePrune === '1' || req.query.forcePrune === 'true';
    if (forcePrune && (getRequestAuth(req)?.currentUser?.role !== 'admin' || getAllowedLibraryIds(req) !== null)) {
      return reply.code(403).send({ error: '清理缺失索引需要管理员权限' });
    }
    if (!queueManualScan(req, id, forcePrune)) {
      return reply.code(409).send({ error: '该图库正在扫描，请在完成后重试清理' });
    }
    return { ok: true };
  });

  app.post('/api/libraries/scan-all', async (req) => {
    for (const row of db.prepare('SELECT id FROM libraries ORDER BY id').all()) {
      const id = toNumber(row.id);
      if (isLibraryAllowed(req, id)) queueManualScan(req, id);
    }
    return { ok: true };
  });
}
