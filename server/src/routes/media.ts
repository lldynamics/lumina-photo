import { periodKey, validateHistoricalDate } from '../dateEstimate.js';
import { recheckTrashRestoreFile, trashMedia, verifyTrashRestoreFile } from '../media/trashIdentity.js';
import { retainedFileLookup, rootAvailable } from '../media/libraryRoots.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  buildAllowedLibraryCondition,
  getLibraryStats,
  getMediaDetail,
  resolveEditOriginal,
  getMediaFilePaths,
  getOnlineMediaFilePaths,
  splitIndexedLivePhoto,
  recomputeOrganizedFlag,
  reconcilePeopleIntegrity,
  syncMediaFts,
  syncMediaFtsBatch,
} from '../db/queries.js';
import { albumHasUnauthorizedMedia } from './albums.js';
import { getAllowedLibraryIds } from './auth.js';
import { computeFullHash } from '../media/dedup.js';
import { refreshEditedPhotoIndex } from '../media/editedPhotoIndex.js';
import { acquireActiveStagingPath, transferMediaFiles } from '../media/fileTransfer.js';
import {
  cleanupEmptyDeletedFoldersAfterPurge,
  clearDeletedFoldersForActiveWrite,
  invalidateFolderTreeCache,
} from '../media/folderAlbums.js';
import {
  buildPrivacySqlCondition,
  filterUnlockedMediaIds,
  getBlockingLockForFolder,
  getUnlockedFolderKeys,
  isMediaIdLockedForRequest,
} from '../media/folderPrivacy.js';
import { computeQuickHash, fileIdentity } from '../media/hash.js';
import {
  deleteCachedThumbs,
  ensureLargePreview,
  generateSmallThumbAndHash,
  getLargeThumbPath,
  getSmallThumbPath,
  normalizeCropRect,
  renderTransformedPhotoCopyBuffer,
  revertPhotoToOriginal,
  rotatePhotoFile,
  transformPhotoFile,
} from '../media/imagePipeline.js';
import { formatBucketsFromDate } from '../media/metadata.js';
import {
  moveFilesToOsTrash,
  openCheckedReadFile,
  resolveSafeMediaPath,
  UnsafePathError,
} from '../media/osTrash.js';
import type { ScanManager } from '../media/scanner.js';
import {
  ensureVideoHoverPreview,
  getVideoHoverPreviewPath,
  streamTranscodedVideo,
  streamVideoRange,
} from '../media/videoPipeline.js';
import { appendZipFile, ZipEntryNames } from '../media/zipEntries.js';
import {
  encodeThumbBatchBinary,
} from '../timelineBinary.js';
import type {
  BatchActionRequest,
  BatchDateRequest,
  HistoricalDatePatch,
  MediaMetadataPatch,
  PhotoTransformRequest,
  PurgeRequest,
  ThumbBatchEntryMeta,
  TrashRestoreIssue,
} from '../types.js';

function historicalDateUpdate(body: HistoricalDatePatch, useExactDate: boolean) {
  const sets: string[] = [];
  const params: Array<string | null> = [];
  if (body.estimatedDate !== undefined || useExactDate) {
    sets.push('estimated_period=?', 'estimate_basis=?');
    params.push(body.estimatedDate ? periodKey(body.estimatedDate) : null, body.estimatedDate?.basis?.trim() || null);
  }
  if (body.scanDate !== undefined) {
    sets.push('scan_date=?');
    params.push(body.scanDate);
  }
  return { sets, params };
}

const restoreIssueMessages: Record<TrashRestoreIssue['reason'], string> = {
  offline: '图库原磁盘离线',
  missing: '原文件缺失',
  'system-trash': '请先从系统废纸篓将原文件放回原处',
  changed: '原位置的文件或整理记录已变化',
  unreadable: '原文件无法读取',
};

async function isRegularFileAsync(filePath: string): Promise<boolean> {
  try {
    const st = await fsPromises.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

function parseMediaId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function filterIdsToAllowedLibraries(
  db: DatabaseSync,
  mediaIds: number[],
  allowedLibraryIds: number[] | null,
): number[] {
  if (!Array.isArray(allowedLibraryIds) || mediaIds.length === 0) {
    return mediaIds;
  }
  if (allowedLibraryIds.length === 0) return [];
  const out: number[] = [];
  const libPh = allowedLibraryIds.map(() => '?').join(',');
  const CHUNK = 400;
  for (let i = 0; i < mediaIds.length; i += CHUNK) {
    const slice = mediaIds.slice(i, i + CHUNK);
    const ph = slice.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id FROM media WHERE id IN (${ph}) AND library_id IN (${libPh})`,
      )
      .all(...slice, ...allowedLibraryIds) as Array<{ id: number | bigint }>;
    for (const r of rows) out.push(toNumber(r.id));
  }
  return out;
}

function rememberEditedOriginal(db: DatabaseSync, id: number, libraryId: number, relPath: string,
  edit: { originalBackup: string; inputHash: string; outputHash: string }) {
  const backup = path.posix.join(path.posix.dirname(relPath), edit.originalBackup.split(path.sep).join('/'));
  db.prepare(`INSERT INTO edit_originals (media_id, backup_library_id, backup_rel_path, original_sha256, edited_sha256) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(media_id) DO UPDATE SET
      backup_library_id = CASE WHEN edited_sha256 = ? THEN backup_library_id ELSE excluded.backup_library_id END,
      backup_rel_path = CASE WHEN edited_sha256 = ? THEN backup_rel_path ELSE excluded.backup_rel_path END,
      original_sha256 = CASE WHEN edited_sha256 = ? THEN original_sha256 ELSE excluded.original_sha256 END,
      edited_sha256 = excluded.edited_sha256`).run(id, libraryId, backup, edit.inputHash,
        edit.outputHash, edit.inputHash, edit.inputHash, edit.inputHash);
}

export function registerMediaRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  ai?: AiManager,
  mediaAccessStillCurrent?: (req: FastifyRequest, id: number, includeDeleted?: boolean) => boolean,
  filterStillAccessibleMediaIds?: (req: FastifyRequest, ids: number[], includeDeleted?: boolean) => Set<number>,
): void {
  const assertCurrentAccess = (req: FastifyRequest, id: number, includeDeleted = false) => {
    if (mediaAccessStillCurrent && !mediaAccessStillCurrent(req, id, includeDeleted)) {
      throw new UnsafePathError('访问权限已变化');
    }
  };

  const assertScopedAndUnlocked = (
    req: FastifyRequest,
    reply: FastifyReply,
    id: number,
  ) => {
    const allowed = getAllowedLibraryIds(req);
    const check = getMediaFilePaths(db, id, allowed);
    if (!check) {
      reply.code(404).send({ error: '未找到媒体记录' });
      return null;
    }
    if (isMediaIdLockedForRequest(db, id, getUnlockedFolderKeys(req))) {
      reply
        .code(403)
        .send({ error: '该文件位于已加密文件夹中，请先解锁', folderLocked: true });
      return null;
    }
    return { allowed, check };
  };

  app.get<{ Params: { id: string } }>('/api/media/:id', async (req, reply) => {
    const id = parseMediaId(req.params.id);
    if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
    const access = assertScopedAndUnlocked(req, reply, id);
    if (!access) return;
    const detail = getMediaDetail(db, id, access.allowed);
    if (!detail) return reply.code(404).send({ error: '未找到该照片或视频' });
    return detail;
  });

  app.post<{ Params: { id: string } }>('/api/media/:id/split-live', async (req, reply) => {
    const id = parseMediaId(req.params.id);
    if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
    const access = assertScopedAndUnlocked(req, reply, id);
    if (!access) return;
    const { libraryId, livePhotoRelPath, relPath } = access.check;
    if (!livePhotoRelPath) return reply.code(409).send({ error: '该照片没有配对视频' });
    let split = false;
    await scanner.queueLibraryScan(libraryId, { beforeScan: () => {
      if (mediaAccessStillCurrent && !mediaAccessStillCurrent(req, id)) return false;
      const current = getOnlineMediaFilePaths(db, id, access.allowed);
      if (!current || current.deletedAt || current.relPath !== relPath || current.livePhotoRelPath !== livePhotoRelPath ||
          isMediaIdLockedForRequest(db, id, getUnlockedFolderKeys(req)) ||
          !fs.existsSync(resolveSafeMediaPath(current.rootPath, livePhotoRelPath))) return false;
      split = splitIndexedLivePhoto(db, current);
      return split;
    } });
    if (!split) return reply.code(409).send({ error: '配对文件已变化或无法访问，请重新连接图库并刷新' });
    const indexed = Boolean(db.prepare('SELECT 1 FROM media WHERE library_id=? AND rel_path=? AND deleted_at IS NULL').get(libraryId, livePhotoRelPath));
    return { media: getMediaDetail(db, id, access.allowed), videoIndexed: indexed };
  });

  app.get<{ Querystring: { ids?: string } }>(
    '/api/media/thumbs/sm-batch',
    async (req, reply) => {
      reply.header('Cache-Control', 'private, no-cache');
      const rawIds = req.query.ids?.trim() ?? '';
      if (!rawIds) {
        return reply.code(400).send({ error: '缺少缩略图 ID 列表' });
      }
      const parts = rawIds.split(',');
      if (parts.length > 48) {
        return reply.code(400).send({ error: '单次最多批量获取 48 张缩略图' });
      }
      const requestedIds: number[] = [];
      const seen = new Set<number>();
      for (const part of parts) {
        const trimmed = part.trim();
        if (!/^\d+$/.test(trimmed)) {
          return reply.code(400).send({ error: '缩略图 ID 列表包含无效项' });
        }
        const id = Number(trimmed);
        if (!Number.isSafeInteger(id) || id <= 0) {
          return reply.code(400).send({ error: '缩略图 ID 列表包含无效项' });
        }
        if (!seen.has(id)) {
          seen.add(id);
          requestedIds.push(id);
        }
      }

      const allowed = getAllowedLibraryIds(req);
      const unlocked = getUnlockedFolderKeys(req);
      const ph = requestedIds.map(() => '?').join(',');
      const rows = db
        .prepare(
          `
          SELECT
            m.id, m.library_id, l.root_path, l.root_identity,
            m.mtime_ms, m.thumb_ready, m.deleted_at
          FROM media m
          JOIN libraries l ON l.id = m.library_id
          WHERE m.id IN (${ph})
            AND NOT EXISTS (SELECT 1 FROM trash_fingerprints t WHERE t.media_id = m.id AND t.detached = 1)
          `,
        )
        .all(...requestedIds) as Array<Record<string, unknown>>;

      interface BatchRowInfo {
        id: number;
        libraryId: number;
        rootPath: string;
        rootIdentity: string | null;
        mtimeMs: number;
        thumbReady: boolean;
        deletedAt: string | null;
      }

      const rowById = new Map<number, BatchRowInfo>();
      const candidateIds: number[] = [];
      for (const r of rows) {
        const id = toNumber(r.id);
        const libraryId = toNumber(r.library_id);
        const info: BatchRowInfo = {
          id,
          libraryId,
          rootPath: String(r.root_path),
          rootIdentity: r.root_identity == null ? null : String(r.root_identity),
          mtimeMs: toNumber(r.mtime_ms),
          thumbReady: toNumber(r.thumb_ready) === 1,
          deletedAt: r.deleted_at === null ? null : String(r.deleted_at),
        };
        rowById.set(id, info);
        if (
          info.deletedAt === null &&
          (!Array.isArray(allowed) || allowed.includes(libraryId))
        ) {
          candidateIds.push(id);
        }
      }

      const unlockedSet = new Set(filterUnlockedMediaIds(db, candidateIds, unlocked));

      const MAX_BATCH_THUMB_BYTES = 2 * 1024 * 1024;
      const libOnlineCache = new Map<number, boolean>();
      const isLibOnline = (libraryId: number, rootPath: string, rootId: string | null) => {
        let online = libOnlineCache.get(libraryId);
        if (online === undefined) {
          online = rootAvailable(rootPath, rootId);
          libOnlineCache.set(libraryId, online);
        }
        return online;
      };
      const readResults = await Promise.all(
        requestedIds.map(async (id): Promise<{
          id: number;
          mtimeMs: number;
          status: ThumbBatchEntryMeta['status'];
          buf: Uint8Array | null;
        }> => {
          const info = rowById.get(id);
          if (
            !info ||
            info.deletedAt !== null ||
            (Array.isArray(allowed) && !allowed.includes(info.libraryId)) ||
            !unlockedSet.has(id)
          ) {
            // Collapse nonexistent, unauthorized-library, and locked entries so IDs cannot be enumerated
            return { id, mtimeMs: 0, status: 'denied', buf: null };
          }
          if (!info.thumbReady && isLibOnline(info.libraryId, info.rootPath, info.rootIdentity)) {
            return { id, mtimeMs: info.mtimeMs, status: 'pending', buf: null };
          }
          const smPath = getSmallThumbPath(cfg, id);
          try {
            const st = await fsPromises.stat(smPath);
            if (!st.isFile() || st.size <= 0 || st.size > MAX_BATCH_THUMB_BYTES) {
              return { id, mtimeMs: info.mtimeMs, status: 'pending', buf: null };
            }
            const buf = await fsPromises.readFile(smPath);
            return { id, mtimeMs: info.mtimeMs, status: 'ok', buf };
          } catch {
            return { id, mtimeMs: info.mtimeMs, status: 'pending', buf: null };
          }
        }),
      );

      // Post-read batched access re-verification covering both 'ok' and 'pending' entries
      const idsToVerify = readResults
        .filter((r) => r.status === 'ok' || r.status === 'pending')
        .map((r) => r.id);
      const stillAllowed = filterStillAccessibleMediaIds
        ? filterStillAccessibleMediaIds(req, idsToVerify)
        : mediaAccessStillCurrent
          ? new Set(idsToVerify.filter((id) => mediaAccessStillCurrent(req, id)))
          : null;

      const entries: ThumbBatchEntryMeta[] = [];
      const payloads: Uint8Array[] = [];
      for (const res of readResults) {
        if (res.status === 'ok' && res.buf) {
          if (stillAllowed && !stillAllowed.has(res.id)) {
            entries.push({ id: res.id, mtimeMs: 0, byteLength: 0, status: 'denied' });
          } else {
            entries.push({
              id: res.id,
              mtimeMs: res.mtimeMs,
              byteLength: res.buf.byteLength,
              status: 'ok',
            });
            payloads.push(res.buf);
          }
        } else if (res.status === 'pending') {
          if (stillAllowed && !stillAllowed.has(res.id)) {
            entries.push({ id: res.id, mtimeMs: 0, byteLength: 0, status: 'denied' });
          } else {
            entries.push({
              id: res.id,
              mtimeMs: res.mtimeMs,
              byteLength: 0,
              status: 'pending',
            });
          }
        } else {
          entries.push({
            id: res.id,
            mtimeMs: 0,
            byteLength: 0,
            status: res.status,
          });
        }
      }

      const encoded = encodeThumbBatchBinary(entries, payloads);
      return reply
        .code(200)
        .type('application/octet-stream')
        .send(Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength));
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/media/:id/thumb/sm',
    async (req, reply) => {
      const id = parseMediaId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
      const access = assertScopedAndUnlocked(req, reply, id);
      if (!access) return;
      const { allowed } = access;

      const smPath = getSmallThumbPath(cfg, id);
      if (!(await isRegularFileAsync(smPath)) ||
          (!access.check.thumbReady && rootAvailable(access.check.rootPath, access.check.rootIdentity))) {
        const info = getOnlineMediaFilePaths(db, id, allowed);
        if (!info) return reply.code(404).send({ error: '未找到媒体记录' });

        let absPath: string;
        try {
          absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
        } catch (err) {
          if (err instanceof UnsafePathError) {
            return reply.code(403).send({ error: err.message });
          }
          throw err;
        }
        if (!(await isRegularFileAsync(absPath))) {
          return reply.code(404).send({ error: '原文件不存在' });
        }

        const res = await generateSmallThumbAndHash(
          cfg,
          id,
          absPath,
          info.ext,
          info.mediaType,
          info.durationMs,
          { libraryRoot: info.rootPath, checkAccess: () => assertCurrentAccess(req, id) },
        );
        db.prepare(
          `
          UPDATE media
          SET thumbhash = ?, phash = COALESCE(?, phash), thumb_ready = 1,
              width = CASE WHEN width <= 0 THEN ? ELSE width END,
              height = CASE WHEN height <= 0 THEN ? ELSE height END
          WHERE id = ?
          `,
        ).run(res.thumbhash, res.phash, res.width, res.height, id);
      }

      const stat = await fsPromises.stat(smPath);
      assertCurrentAccess(req, id);
      const etag = `"sm-${id}-${Math.round(stat.mtimeMs)}-${stat.size}"`;
      if (req.headers['if-none-match'] === etag) {
        return reply.code(304).header('ETag', etag).header('Cache-Control', 'private, no-cache').send();
      }

      reply
        .code(200)
        .header('Content-Type', 'image/webp')
        .header('Content-Length', stat.size)
        .header('ETag', etag)
        .header('Cache-Control', 'private, no-cache');
      return reply.send(fs.createReadStream(smPath));
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/media/:id/thumb/lg',
    async (req, reply) => {
      const id = parseMediaId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
      const access = assertScopedAndUnlocked(req, reply, id);
      if (!access) return;

      const cachedLgPath = getLargeThumbPath(cfg, id);
      let lgPath = cachedLgPath;
      let stat = await fsPromises.stat(cachedLgPath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size <= 0) {
        const info = getOnlineMediaFilePaths(db, id, access.allowed);
        if (!info) return reply.code(404).send({ error: '未找到媒体记录' });

        let absPath: string;
        try {
          absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
        } catch (err) {
          if (err instanceof UnsafePathError) {
            return reply.code(403).send({ error: err.message });
          }
          throw err;
        }
        if (!(await isRegularFileAsync(absPath))) {
          return reply.code(404).send({ error: '原文件不存在' });
        }

        lgPath = await ensureLargePreview(
          cfg,
          id,
          absPath,
          info.ext,
          info.mediaType,
          info.durationMs,
          { libraryRoot: info.rootPath, checkAccess: () => assertCurrentAccess(req, id) },
        );
        stat = await fsPromises.stat(lgPath);
      }

      assertCurrentAccess(req, id);
      // Use catalog mtimeMs + cache byte size so LRU utimes touches do not bust HTTP 304 ETag
      const etag = `"lg-${id}-${Math.round(access.check.mtimeMs)}-${stat.size}"`;
      if (req.headers['if-none-match'] === etag) {
        const now = new Date();
        fsPromises.utimes(lgPath, now, now).catch(() => {});
        return reply.code(304).header('ETag', etag).header('Cache-Control', 'private, no-cache').send();
      }
      const now = new Date();
      fsPromises.utimes(lgPath, now, now).catch(() => {});

      reply
        .code(200)
        .header('Content-Type', 'image/webp')
        .header('Content-Length', stat.size)
        .header('ETag', etag)
        .header('Cache-Control', 'private, no-cache');
      return reply.send(fs.createReadStream(lgPath));
    },
  );

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>(
    '/api/media/:id/original',
    async (req, reply) => {
      const id = parseMediaId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
      const access = assertScopedAndUnlocked(req, reply, id);
      if (!access) return;

      const info = getOnlineMediaFilePaths(db, id, access.allowed);
      if (!info) return reply.code(404).send({ error: '未找到媒体记录' });

      let absPath: string;
      try {
        absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
      } catch (err) {
        if (err instanceof UnsafePathError) {
          return reply.code(403).send({ error: err.message });
        }
        throw err;
      }
      if (!(await isRegularFileAsync(absPath))) {
        return reply.code(404).send({ error: '原文件不存在' });
      }

      const { handle, stat } = await openCheckedReadFile(absPath, info.rootPath);
      try { assertCurrentAccess(req, id); }
      catch (err) { await handle.close(); throw err; }
      reply
        .code(200)
        .header('Content-Type', info.mimeType)
        .header('Content-Length', Number(stat.size))
        .header('Cache-Control', 'private, no-cache');

      if (req.query.download === '1' || req.query.download === 'true') {
        reply.header(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(info.filename)}`,
        );
      }

      return reply.send(handle.createReadStream());
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { transcode?: string; start?: string };
  }>('/api/media/:id/video', async (req, reply) => {
    const id = parseMediaId(req.params.id);
    if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
    const access = assertScopedAndUnlocked(req, reply, id);
    if (!access) return;

    const info = getOnlineMediaFilePaths(db, id, access.allowed);
    if (!info) return reply.code(404).send({ error: '未找到媒体记录' });

    let absPath: string;
    try {
      absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
    } catch (err) {
      if (err instanceof UnsafePathError) {
        return reply.code(403).send({ error: err.message });
      }
      throw err;
    }
    if (!(await isRegularFileAsync(absPath))) {
      return reply.code(404).send({ error: '视频文件不存在' });
    }

    if (req.query.transcode === '1' || req.query.transcode === 'true') {
      const startSec = req.query.start ? Number(req.query.start) : undefined;
      return await streamTranscodedVideo(req, reply, absPath, startSec, { libraryRoot: info.rootPath, tmpDir: cfg.tmpDir,
        checkAccess: () => assertCurrentAccess(req, id) });
    }
    return streamVideoRange(req, reply, absPath, info.mimeType, 'private, no-cache', info.rootPath, () => assertCurrentAccess(req, id));
  });

  app.get<{ Params: { id: string } }>(
    '/api/media/:id/video-preview',
    async (req, reply) => {
      const id = parseMediaId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
      const access = assertScopedAndUnlocked(req, reply, id);
      if (!access) return;

      if (access.check.mediaType !== 'video') {
        return reply.code(400).send({ error: '仅视频支持动态悬停预览' });
      }

      let previewPath = getVideoHoverPreviewPath(cfg, id);
      const cachedStat = await fsPromises.stat(previewPath).catch(() => null);
      if (!cachedStat || !cachedStat.isFile() || cachedStat.size <= 0) {
        const info = getOnlineMediaFilePaths(db, id, access.allowed);
        if (!info) return reply.code(404).send({ error: '未找到媒体记录' });

        let absPath: string;
        try {
          absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
        } catch (err) {
          if (err instanceof UnsafePathError) {
            return reply.code(403).send({ error: err.message });
          }
          throw err;
        }
        if (!(await isRegularFileAsync(absPath))) {
          return reply.code(404).send({ error: '视频文件不存在' });
        }

        previewPath = await ensureVideoHoverPreview(
          cfg,
          id,
          absPath,
          info.durationMs,
          { libraryRoot: info.rootPath, checkAccess: () => assertCurrentAccess(req, id) },
        );
      } else {
        const now = new Date();
        fsPromises.utimes(previewPath, now, now).catch(() => {});
      }
      return streamVideoRange(
        req,
        reply,
        previewPath,
        'video/mp4',
        'private, no-cache',
        undefined,
        () => assertCurrentAccess(req, id),
      );
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { download?: string; transcode?: string };
  }>(
    '/api/media/:id/live-video',
    async (req, reply) => {
      const id = parseMediaId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
      const access = assertScopedAndUnlocked(req, reply, id);
      if (!access) return;

      const info = getOnlineMediaFilePaths(db, id, access.allowed);
      if (!info || !info.livePhotoRelPath) {
        return reply.code(404).send({ error: '该照片没有关联实况视频' });
      }

      let absPath: string;
      try {
        absPath = resolveSafeMediaPath(info.rootPath, info.livePhotoRelPath);
      } catch (err) {
        if (err instanceof UnsafePathError) {
          return reply.code(403).send({ error: err.message });
        }
        throw err;
      }
      if (!(await isRegularFileAsync(absPath))) {
        return reply.code(404).send({ error: '实况视频文件不存在' });
      }

      if (req.query.transcode === '1' || req.query.transcode === 'true') {
        return await streamTranscodedVideo(req, reply, absPath, undefined, { libraryRoot: info.rootPath, tmpDir: cfg.tmpDir,
          checkAccess: () => assertCurrentAccess(req, id) });
      }

      if (req.query.download === '1' || req.query.download === 'true') {
        const { handle, stat } = await openCheckedReadFile(absPath, info.rootPath);
        try { assertCurrentAccess(req, id); }
        catch (err) { await handle.close(); throw err; }
        const dlName = path.basename(info.livePhotoRelPath);
        reply
          .code(200)
          .header('Content-Type', 'video/quicktime')
          .header('Content-Length', Number(stat.size))
          .header('Cache-Control', 'private, no-cache')
          .header(
            'Content-Disposition',
            `attachment; filename*=UTF-8''${encodeURIComponent(dlName)}`,
          );
        return reply.send(handle.createReadStream());
      }

      return streamVideoRange(req, reply, absPath, 'video/quicktime', 'private, no-cache', info.rootPath, () => assertCurrentAccess(req, id));
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/media/:id/live-bundle',
    async (req, reply) => {
      const id = parseMediaId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
      const access = assertScopedAndUnlocked(req, reply, id);
      if (!access) return;

      const info = getOnlineMediaFilePaths(db, id, access.allowed);
      if (!info || !info.livePhotoRelPath) {
        return reply.code(404).send({ error: '该照片不是实况照片或缺少关联视频' });
      }

      let photoAbs: string;
      let liveAbs: string;
      try {
        photoAbs = resolveSafeMediaPath(info.rootPath, info.relPath);
        liveAbs = resolveSafeMediaPath(info.rootPath, info.livePhotoRelPath);
      } catch (err) {
        if (err instanceof UnsafePathError) {
          return reply.code(403).send({ error: err.message });
        }
        throw err;
      }

      const [photoStat, liveStat] = await Promise.all([
        fsPromises.stat(photoAbs).catch(() => null),
        fsPromises.stat(liveAbs).catch(() => null),
      ]);
      if (!photoStat?.isFile() || !liveStat?.isFile()) {
        return reply.code(404).send({ error: '实况照片原图或动态视频文件不存在' });
      }

      const parsedPhoto = path.parse(info.filename);
      const liveExt = path.extname(info.livePhotoRelPath) || '.MOV';
      const entry = new ZipEntryNames().reserve('', info.filename, liveExt);
      const safeStem = parsedPhoto.name.replace(/[^\w\u4e00-\u9fa5.-]+/g, '_') || `IMG_${id}`;
      const zipName = `${safeStem}_LivePhoto.zip`;

      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'application/zip',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
      });

      const archive = new ZipArchive({ store: true });
      archive.on('error', (err) => reply.raw.destroy(err));
      archive.pipe(reply.raw);
      reply.raw.once('close', () => {
        if (!reply.raw.writableEnded) {
          try {
            archive.abort();
          } catch {
            // ignore
          }
        }
      });

      try {
        const check = () => {
          if (mediaAccessStillCurrent && !mediaAccessStillCurrent(req, id)) throw new Error('访问权限已变化');
        };
        await appendZipFile(
          archive,
          reply.raw,
          photoAbs,
          entry.primary,
          photoStat.size,
          check,
          info.rootPath,
        );
        await appendZipFile(
          archive,
          reply.raw,
          liveAbs,
          entry.motion!,
          liveStat.size,
          check,
          info.rootPath,
        );
        await archive.finalize();
      } catch {
        archive.abort();
        reply.raw.destroy();
      }
    },
  );

  app.patch<{
    Params: { id: string };
    Body: MediaMetadataPatch;
  }>('/api/media/:id', async (req, reply) => {
    const id = parseMediaId(req.params.id);
    if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
    const access = assertScopedAndUnlocked(req, reply, id);
    if (!access) return;
    const body = req.body ?? {};
    const dateError = validateHistoricalDate(body);
    if (dateError || (body.takenAt !== undefined && body.estimatedDate)) {
      return reply.code(400).send({ error: dateError || '请选择精确日期或大致日期' });
    }
    const historical = historicalDateUpdate(body, body.takenAt !== undefined);
    const sets = historical.sets;
    const params: Array<string | number | null> = [...historical.params];

    if (typeof body.isFavorite === 'boolean') {
      sets.push('is_favorite = ?');
      params.push(body.isFavorite ? 1 : 0);
    }

    if (typeof body.isOrganized === 'boolean') {
      sets.push('manual_organized = ?');
      params.push(body.isOrganized ? 1 : 0);
    }

    if (body.rating !== undefined) {
      const rating = Math.round(Number(body.rating));
      if (!Number.isFinite(rating) || rating < 0 || rating > 5) {
        return reply.code(400).send({ error: '评分必须在 0 到 5 之间' });
      }
      sets.push('rating = ?');
      params.push(rating);
    }

    const notes = body.notes == null ? null : String(body.notes).trim() || null;
    if (body.notes !== undefined) {
      sets.push('notes = ?');
      params.push(notes);
    }

    if (body.takenAt !== undefined) {
      const d = new Date(body.takenAt);
      if (Number.isNaN(d.getTime())) {
        return reply.code(400).send({ error: '无效的拍摄时间格式' });
      }
      const b = formatBucketsFromDate(d);
      sets.push(
        'taken_at = ?, taken_at_ts = ?, month_bucket = ?, day_bucket = ?, time_source = ?',
      );
      params.push(b.takenAt, b.takenAtTs, b.monthBucket, b.dayBucket, 'manual');
    }

    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(new Date().toISOString());
      params.push(id);

      withTransaction(db, () => {
        const notesChanged = body.notes !== undefined &&
          Boolean(db.prepare('SELECT 1 FROM media WHERE id=? AND notes IS NOT ?').get(id, notes));
        db.prepare(`UPDATE media SET ${sets.join(', ')} WHERE id = ?`).run(
          ...params,
        );
        if (
          body.isFavorite !== undefined ||
          body.isOrganized !== undefined ||
          body.rating !== undefined
        ) {
          recomputeOrganizedFlag(db, [id]);
        }
        if (notesChanged) syncMediaFts(db, id);
      });
    }

    return getMediaDetail(db, id);
  });

  const purgingIds = new Set<number>();
  let restoresInProgress = 0;

  app.post<{ Body: BatchActionRequest }>(
    '/api/media/batch',
    async (req, reply) => {
      const body = req.body;
      if (!body) {
        return reply.code(400).send({ error: '请求参数不能为空' });
      }

      const nowIso = new Date().toISOString();
      const allowed = getAllowedLibraryIds(req);
      const unlocked = getUnlockedFolderKeys(req);

      if (body.action === 'restore' && purgingIds.size &&
          (body.mediaIds === 'all_trashed' || (Array.isArray(body.mediaIds) && body.mediaIds.some(id => purgingIds.has(Number(id)))))) {
        return reply.code(409).send({ error: '所选文件正在移入系统废纸篓' });
      }

      if (body.action === 'restore' && (body.mediaIds === 'all_trashed' || Array.isArray(body.mediaIds))) {
        const scope = buildAllowedLibraryCondition('m.library_id', allowed);
        const lockScope = buildPrivacySqlCondition(db, 'm', {
          kind: 'locked_only',
          unlockedKeys: unlocked,
        });
        const condition =
          (scope.clause ? ' AND ' + scope.clause : '') +
          (lockScope.clause ? ' AND ' + lockScope.clause : '');
        const all = body.mediaIds === 'all_trashed';
        const requested = Array.isArray(body.mediaIds) ? body.mediaIds.map(Number).filter(id => Number.isInteger(id) && id > 0) : [];
        if (!all && !requested.length) return reply.code(400).send({error:'没有可还原的项目'});
        const selected = filterUnlockedMediaIds(
          db,
          filterIdsToAllowedLibraries(db, requested, allowed),
          unlocked,
        );
        if (!all && !selected.length) return reply.code(403).send({error:'所选项目不在您允许操作的图库范围内或位于已加密文件夹中'});
        const filter = all ? '' : ' AND m.id IN (SELECT value FROM json_each(?))';
        const rows = db.prepare(`
          SELECT m.id, m.library_id, m.rel_path, m.live_photo_rel_path, m.deleted_at, m.file_size,
            m.mtime_ms, m.quick_hash, m.live_photo_size, l.root_path, l.root_identity,
            COALESCE(t.primary_hash, m.full_hash) AS primary_hash,
            COALESCE(t.motion_hash, lf.motion_hash) AS motion_hash, t.detached, t.had_motion,
            EXISTS (SELECT 1 FROM purge_receipts p WHERE p.media_id=m.id) AS has_receipts
          FROM media m JOIN libraries l ON l.id=m.library_id
          LEFT JOIN trash_fingerprints t ON t.media_id=m.id
          LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
          WHERE m.deleted_at IS NOT NULL ${condition} ${filter}
        `).all(...scope.params, ...lockScope.params, ...(all ? [] : [JSON.stringify(selected)]));
        restoresInProgress++;
        try {
          const restoreIssues: TrashRestoreIssue[] = [];
          type VerifiedFile = Exclude<Awaited<ReturnType<typeof verifyTrashRestoreFile>>, string>;
          const verified: Array<{ row: typeof rows[number]; files: VerifiedFile[] }> = [];
          const skip = (row: typeof rows[number], reason: TrashRestoreIssue['reason']) => {
            restoreIssues.push({
              mediaId: toNumber(row.id),
              reason: reason === 'missing' && row.has_receipts ? 'system-trash' : reason,
            });
          };

          for (const row of rows) {
            const root = String(row.root_path);
            if (row.detached || (row.had_motion != null && Boolean(row.had_motion) !== Boolean(row.live_photo_rel_path))) {
              skip(row, 'changed');
              continue;
            }
            if (!rootAvailable(root, row.root_identity)) {
              skip(row, 'offline');
              continue;
            }
            const photo = await verifyTrashRestoreFile(root, String(row.rel_path), {
              hash: row.primary_hash == null ? null : String(row.primary_hash),
              size: toNumber(row.file_size),
              quickHash: row.quick_hash == null ? null : String(row.quick_hash),
              mtimeMs: toNumber(row.mtime_ms),
            });
            if (typeof photo === 'string') {
              skip(row, photo);
              continue;
            }
            const files = [photo];
            if (row.live_photo_rel_path) {
              const motion = await verifyTrashRestoreFile(root, String(row.live_photo_rel_path), {
                hash: row.motion_hash == null ? null : String(row.motion_hash),
                size: row.live_photo_size == null ? null : toNumber(row.live_photo_size),
              });
              if (typeof motion === 'string') {
                skip(row, motion);
                continue;
              }
              files.push(motion);
            }
            verified.push({ row, files });
          }
          const restoredIds: number[] = [];
          withTransaction(db, () => {
            const restore = db.prepare(`
              UPDATE media AS m SET deleted_at=NULL, missing_since=NULL, updated_at=?
              WHERE m.id=? AND m.library_id=? AND m.rel_path=? AND m.live_photo_rel_path IS ?
                AND m.deleted_at=? AND m.file_size=? AND m.mtime_ms=? ${condition}
                AND EXISTS (SELECT 1 FROM libraries l WHERE l.id=m.library_id AND l.root_path=? AND l.root_identity IS ?)
                AND NOT EXISTS (SELECT 1 FROM trash_fingerprints t WHERE t.media_id=m.id AND t.detached=1)
            `);
            for (const { row, files } of verified) {
              assertCurrentAccess(req, toNumber(row.id), true);
              const root = String(row.root_path);
              if (!rootAvailable(root, row.root_identity)) {
                skip(row, 'offline');
                continue;
              }
              const failure = files.map(file => recheckTrashRestoreFile(root, file)).find(Boolean);
              if (failure) {
                skip(row, failure);
                continue;
              }
              const { changes } = restore.run(nowIso, row.id, row.library_id, row.rel_path, row.live_photo_rel_path,
                row.deleted_at, row.file_size, row.mtime_ms, ...scope.params, ...lockScope.params, row.root_path, row.root_identity);
              if (changes) restoredIds.push(toNumber(row.id));
              else skip(row, 'changed');
            }
            if (restoredIds.length) {
              recomputeOrganizedFlag(db, restoredIds);
              reconcilePeopleIntegrity(db);
            }
          });
          if (restoredIds.length) {
            invalidateFolderTreeCache();
            ai?.reloadVectorsFromDb();
          } else if (restoreIssues.length) {
            const reasons = [...new Set(restoreIssues.map(issue => restoreIssueMessages[issue.reason]))];
            return reply.code(409).send({ error: `未能恢复 ${restoreIssues.length} 项（${reasons.join('；')}）`, restoreIssues });
          }
          return { ok: true, affected: restoredIds.length, restoredIds, restoreIssues, stats: getLibraryStats(db, allowed, unlocked) };
        } finally {
          restoresInProgress--;
        }
      }

      if (!Array.isArray(body.mediaIds) || body.mediaIds.length === 0) {
        return reply.code(400).send({ error: '请至少选择一张照片或视频' });
      }

      const rawIds = Array.from(
        new Set(
          body.mediaIds
            .map((x) => Number(x))
            .filter((x) => Number.isInteger(x) && x > 0),
        ),
      );
      const mediaIds = filterUnlockedMediaIds(
        db,
        filterIdsToAllowedLibraries(db, rawIds, allowed),
        unlocked,
      );
      if (mediaIds.length === 0) {
        return reply.code(403).send({ error: '所选项目不在您允许操作的图库范围内或位于已加密文件夹中' });
      }

      let affected = mediaIds.length;
      try {
        if (body.action === 'trash') {
          affected = await trashMedia(db, mediaIds, nowIso, id => assertCurrentAccess(req, id));
        }
        withTransaction(db, () => {
          const CHUNK = 400;
          switch (body.action) {
            case 'favorite': {
              for (let i = 0; i < mediaIds.length; i += CHUNK) {
                const slice = mediaIds.slice(i, i + CHUNK);
                const ph = slice.map(() => '?').join(',');
                db.prepare(
                  `UPDATE media SET is_favorite = 1, updated_at = ? WHERE id IN (${ph})`,
                ).run(nowIso, ...slice);
              }
              break;
            }
            case 'unfavorite': {
              for (let i = 0; i < mediaIds.length; i += CHUNK) {
                const slice = mediaIds.slice(i, i + CHUNK);
                const ph = slice.map(() => '?').join(',');
                db.prepare(
                  `UPDATE media SET is_favorite = 0, updated_at = ? WHERE id IN (${ph})`,
                ).run(nowIso, ...slice);
              }
              break;
            }
            case 'rate': {
              const rating = Math.round(Number(body.rating ?? 0));
              if (!Number.isFinite(rating) || rating < 0 || rating > 5) {
                throw Object.assign(new Error('评分必须在 0 到 5 之间'), {
                  statusCode: 400,
                });
              }
              for (let i = 0; i < mediaIds.length; i += CHUNK) {
                const slice = mediaIds.slice(i, i + CHUNK);
                const ph = slice.map(() => '?').join(',');
                db.prepare(
                  `UPDATE media SET rating = ?, updated_at = ? WHERE id IN (${ph})`,
                ).run(rating, nowIso, ...slice);
              }
              break;
            }
            case 'addToAlbum': {
              const albumId = Number(body.albumId);
              const album = db
                .prepare('SELECT id FROM albums WHERE id = ?')
                .get(albumId);
              if (!album) {
                throw Object.assign(new Error('目标相册不存在'), {
                  statusCode: 404,
                });
              }
              if (albumHasUnauthorizedMedia(db, [albumId], allowed, getUnlockedFolderKeys(req))) {
                throw Object.assign(
                  new Error('无权修改包含其他未授权图库媒体的相册'),
                  { statusCode: 403 },
                );
              }
              const stmt = db.prepare(
                'INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?, ?, ?)',
              );
              for (const mid of mediaIds) {
                stmt.run(albumId, mid, nowIso);
              }
              db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(
                nowIso,
                albumId,
              );
              break;
            }
            case 'removeFromAlbum': {
              const albumId = Number(body.albumId);
              if (albumHasUnauthorizedMedia(db, [albumId], allowed, getUnlockedFolderKeys(req))) {
                throw Object.assign(
                  new Error('无权修改包含其他未授权图库媒体的相册'),
                  { statusCode: 403 },
                );
              }
              const stmt = db.prepare(
                'DELETE FROM album_media WHERE album_id = ? AND media_id = ?',
              );
              for (const mid of mediaIds) {
                stmt.run(albumId, mid);
              }
              break;
            }
            case 'addTag': {
              const tagPath = normalizeTagPath(body.tagPath ?? '');
              if (!tagPath) {
                throw Object.assign(new Error('标签名称不能为空'), {
                  statusCode: 400,
                });
              }
              let tagRow = db
                .prepare('SELECT id FROM tags WHERE path = ?')
                .get(tagPath) as { id: number | bigint } | undefined;
              if (!tagRow) {
                const ins = db
                  .prepare('INSERT INTO tags (path, created_at) VALUES (?, ?)')
                  .run(tagPath, nowIso);
                tagRow = { id: ins.lastInsertRowid };
              }
              const tagId = toNumber(tagRow.id);
              const stmt = db.prepare(
                'INSERT OR IGNORE INTO media_tags (tag_id, media_id) VALUES (?, ?)',
              );
              const changed: number[] = [];
              for (const mid of mediaIds) {
                if (stmt.run(tagId, mid).changes) changed.push(mid);
              }
              syncMediaFtsBatch(db, changed);
              break;
            }
            case 'removeTag': {
              const tagPath = normalizeTagPath(body.tagPath ?? '');
              const tagRow = db
                .prepare('SELECT id FROM tags WHERE path = ?')
                .get(tagPath) as { id: number | bigint } | undefined;
              if (tagRow) {
                const tagId = toNumber(tagRow.id);
                const stmt = db.prepare(
                  'DELETE FROM media_tags WHERE tag_id = ? AND media_id = ?',
                );
                const changed: number[] = [];
                for (const mid of mediaIds) {
                  if (stmt.run(tagId, mid).changes) changed.push(mid);
                }
                syncMediaFtsBatch(db, changed);
              }
              break;
            }
            case 'markOrganized': {
              for (let i = 0; i < mediaIds.length; i += CHUNK) {
                const slice = mediaIds.slice(i, i + CHUNK);
                const ph = slice.map(() => '?').join(',');
                db.prepare(
                  `UPDATE media SET manual_organized = 1, updated_at = ? WHERE id IN (${ph})`,
                ).run(nowIso, ...slice);
              }
              break;
            }
            case 'unmarkOrganized': {
              for (let i = 0; i < mediaIds.length; i += CHUNK) {
                const slice = mediaIds.slice(i, i + CHUNK);
                const ph = slice.map(() => '?').join(',');
                db.prepare(
                  `UPDATE media SET manual_organized = 0, updated_at = ? WHERE id IN (${ph})`,
                ).run(nowIso, ...slice);
              }
              break;
            }
            case 'trash': break;
            default:
              throw Object.assign(new Error('不支持的批量操作'), {
                statusCode: 400,
              });
          }

          recomputeOrganizedFlag(db, mediaIds);
        });
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode ?? 500;
        return reply.code(statusCode).send({ error: (err as Error).message });
      }

      if (body.action === 'trash') {
        invalidateFolderTreeCache();
        ai?.removeMediaVectors(mediaIds);
      }

      return {
        ok: true,
        affected,
        stats: getLibraryStats(db, allowed, unlocked),
      };
    },
  );

  app.post<{ Body: PurgeRequest }>('/api/media/purge', async (req, reply) => {
    const body = req.body;
    if (!body || body.confirm !== true) {
      return reply
        .code(400)
        .send({ error: '必须经过二次确认才能彻底移入系统废纸篓' });
    }

    const unlocked = getUnlockedFolderKeys(req);
    const lockScope = buildPrivacySqlCondition(db, 'm', {
      kind: 'locked_only',
      unlockedKeys: unlocked,
    });
    const lockSql = lockScope.clause ? `AND ${lockScope.clause}` : '';

    let rows: Array<Record<string, unknown>> = [];
    if (body.mediaIds === 'all_trashed') {
      rows = db
        .prepare(
          `
          SELECT m.id, m.library_id, l.root_path, l.root_identity, m.rel_path, m.live_photo_rel_path,
                 m.file_size, m.live_photo_size, m.deleted_at
          FROM media m
          JOIN libraries l ON l.id = m.library_id
          WHERE m.deleted_at IS NOT NULL ${lockSql}
          `,
        )
        .all(...lockScope.params) as Array<Record<string, unknown>>;
    } else if (Array.isArray(body.mediaIds) && body.mediaIds.length > 0) {
      const ids = filterUnlockedMediaIds(
        db,
        Array.from(
          new Set(
            body.mediaIds
              .map((x) => Number(x))
              .filter((x) => Number.isInteger(x) && x > 0),
          ),
        ),
        unlocked,
      );
      if (ids.length === 0) {
        return reply.code(403).send({ error: '所选文件位于已加密文件夹中或无效，请先解锁' });
      }
      rows = db
        .prepare(
          `
          SELECT m.id, m.library_id, l.root_path, l.root_identity, m.rel_path, m.live_photo_rel_path,
                 m.file_size, m.live_photo_size, m.deleted_at
          FROM media m
          JOIN libraries l ON l.id = m.library_id
          WHERE m.id IN (SELECT value FROM json_each(?))
          `,
        )
        .all(JSON.stringify(ids)) as Array<Record<string, unknown>>;

      const nonTrashed = rows.filter((r) => r.deleted_at === null);
      if (nonTrashed.length > 0) {
        return reply.code(400).send({
          error: '只能彻底清理已在软件回收站中的项目，请先移入回收站',
        });
      }
    } else {
      return reply.code(400).send({ error: '请指定要彻底清理的项目' });
    }

    if (rows.length === 0) {
      return { purgedCount: 0, freedBytes: 0, errors: [] };
    }

    const involvedLibIds = Array.from(
      new Set(rows.map((r) => toNumber(r.library_id))),
    );
    const allowedRoots = Array.from(
      new Set(rows.map((r) => String(r.root_path))),
    );
    if (purgingIds.size || restoresInProgress) return reply.code(409).send({ error: '正在还原或清理文件，请稍后重试' });
    for (const row of rows) purgingIds.add(toNumber(row.id));
    try {
      const errors: string[] = [];
      type Part = { key: string; path: string; size: number; hash: string; root: string; volume: unknown };
      const pending = new Map<number, Part[]>();
      const received = db.prepare('SELECT 1 FROM purge_receipts WHERE media_id = ? AND rel_path = ?');
      const proof = db.prepare('SELECT * FROM trash_fingerprints WHERE media_id=?');
      for (const row of rows) {
        const id = toNumber(row.id);
        try {
          const snapshot = proof.get(id);
          if (snapshot?.detached) { pending.set(id, []); continue; }
          if (!snapshot || !snapshot.primary_hash || (snapshot.had_motion && !snapshot.motion_hash)) {
            throw new Error('缺少删除时的原件校验记录，请先还原、核对原件后再移入回收站');
          }
          if (Boolean(row.live_photo_rel_path) !== Boolean(snapshot.had_motion)) throw new Error('实况配对发生变化，已保留文件');
          const root = String(row.root_path);
          if (!rootAvailable(root, row.root_identity)) throw new Error('图库原磁盘未连接');
          const parts: Part[] = [];
          for (const [rel, expected] of [[row.rel_path, snapshot.primary_hash], [row.live_photo_rel_path, snapshot.motion_hash]]) {
            if (!rel) continue;
            const abs = resolveSafeMediaPath(root, String(rel));
            if (!fs.existsSync(abs)) {
              // Root volume is verified online above; if the file (e.g. an orphaned .mov companion)
              // was already removed externally, treat it as already absent rather than trapping the row in Trash.
              void received;
              continue;
            }
            const canonical = await fsPromises.realpath(abs);
            const { stat, hash } = await fileIdentity(abs);
            if (hash !== expected) {
              db.prepare('UPDATE trash_fingerprints SET primary_stamp=NULL,motion_stamp=NULL WHERE media_id=?').run(id);
              throw new Error('原位置文件内容已改变，已保留文件，请重新扫描图库');
            }
            parts.push({ key: canonical, path: abs, size: Number(stat.size), hash, root, volume: row.root_identity });
          }
          pending.set(id, parts);
        } catch (err) {
          errors.push(`${row.rel_path}: ${(err as Error).message}`);
        }
      }
      // Failed pairs remain keepers even if the user originally selected both aliases.
      const hasKeeper = retainedFileLookup(db, new Set(pending.keys()));
      const files = new Map<string, Part>();
      for (const parts of pending.values()) {
        for (const part of parts) if (!files.has(part.key) && !hasKeeper(part.key)) files.set(part.key, part);
      }
      const result = await scanner.withWatchSuppressed(involvedLibIds, () =>
        moveFilesToOsTrash(Array.from(files.values(), f => f.path), allowedRoots, async file => {
          const part = files.get(await fsPromises.realpath(file));
          if (!part || !rootAvailable(part.root, part.volume) || (await fileIdentity(file)).hash !== part.hash) {
            throw new Error('文件身份已改变，已停止清理');
          }
        }));
      errors.push(...result.errors);
      const trashed = new Set(result.trashed);
      const purgedIds: number[] = [];
      const receipt = db.prepare('INSERT OR IGNORE INTO purge_receipts (media_id, rel_path) VALUES (?, ?)');
      let freedBytes = 0;
      for (const f of files.values()) if (trashed.has(f.path)) freedBytes += f.size;
      for (const [id, parts] of pending) {
        let complete = true;
        for (const part of parts) {
          const file = files.get(part.key);
          if (!file) continue;
          if (trashed.has(file.path)) receipt.run(id, part.path);
          else complete = false;
        }
        if (complete) purgedIds.push(id);
      }

      if (purgedIds.length > 0) {
        const faceIdsByMedia = new Map<number, number[]>();
        withTransaction(db, () => {
          const selFaces = db.prepare(
            'SELECT id FROM media_faces WHERE media_id = ?',
          );
          const delMedia = db.prepare('DELETE FROM media WHERE id = ?');
          const delFts = db.prepare('DELETE FROM media_fts WHERE rowid = ?');
          for (const id of purgedIds) {
            const fids = (selFaces.all(id) as Array<{ id: number | bigint }>).map(
              (r) => toNumber(r.id),
            );
            if (fids.length > 0) faceIdsByMedia.set(id, fids);
            delFts.run(id);
            delMedia.run(id);
          }
          reconcilePeopleIntegrity(db);
        });
        ai?.removeMediaVectors(purgedIds);
        await Promise.all(
          purgedIds.map((id) =>
            deleteCachedThumbs(cfg, id, faceIdsByMedia.get(id) ?? []),
          ),
        );
      }

      await cleanupEmptyDeletedFoldersAfterPurge(db, scanner, involvedLibIds);
      invalidateFolderTreeCache();

      return {
        purgedCount: purgedIds.length,
        freedBytes,
        errors,
      };
    } finally { purgingIds.clear(); }
  });

  app.post<{ Body: BatchDateRequest }>(
    '/api/media/batch-date',
    async (req, reply) => {
      const body = req.body;
      if (!body || !Array.isArray(body.mediaIds) || body.mediaIds.length === 0) {
        return reply.code(400).send({ error: '请至少选择一张照片或视频' });
      }

      const rawIds = Array.from(
        new Set(
          body.mediaIds
            .map((x) => Number(x))
            .filter((x) => Number.isInteger(x) && x > 0),
        ),
      );
      const mediaIds = filterUnlockedMediaIds(
        db,
        filterIdsToAllowedLibraries(db, rawIds, getAllowedLibraryIds(req)),
        getUnlockedFolderKeys(req),
      );
      if (mediaIds.length === 0) {
        return reply.code(403).send({ error: '所选项目不在允许操作的图库范围内或位于已加密文件夹中' });
      }

      const mode = body.mode;
      if (mode !== 'offset' && mode !== 'set' && mode !== 'keep') {
        return reply.code(400).send({ error: '无效的修改模式' });
      }

      const dateError = validateHistoricalDate(body);
      if (dateError || (body.estimatedDate !== undefined && mode !== 'keep')) {
        return reply.code(400).send({ error: dateError || '设置大致日期时请保留原记录时间' });
      }
      if (mode === 'offset') {
        const offsetMin = Number(body.offsetMinutes);
        if (
          !Number.isFinite(offsetMin) ||
          Math.abs(offsetMin) > 52560000
        ) {
          return reply.code(400).send({ error: '无效的时间偏移量' });
        }
      }

      let baseSetDate: Date | null = null;
      if (mode === 'set') {
        if (!body.takenAt) {
          return reply.code(400).send({ error: '请选择目标拍摄时间' });
        }
        const d = new Date(body.takenAt);
        if (Number.isNaN(d.getTime())) {
          return reply.code(400).send({ error: '无效的拍摄时间格式' });
        }
        baseSetDate = d;
      }

      const incSec = Math.max(0, Math.min(86400, Number(body.incrementSeconds) || 0));
      const nowIso = new Date().toISOString();

      withTransaction(db, () => {
        const CHUNK = 400;
        const rows: Array<{ id: number; takenAtTs: number; locationName: string | null }> = [];
        for (let i = 0; i < mediaIds.length; i += CHUNK) {
          const slice = mediaIds.slice(i, i + CHUNK);
          const ph = slice.map(() => '?').join(',');
          const fetched = db
            .prepare(
              `SELECT id, taken_at_ts, location_name FROM media WHERE id IN (${ph}) ORDER BY taken_at_ts ASC, id ASC`,
            )
            .all(...slice) as Array<{ id: number | bigint; taken_at_ts: number | bigint; location_name: string | null }>;
          for (const r of fetched) {
            rows.push({
              id: toNumber(r.id),
              takenAtTs: toNumber(r.taken_at_ts),
              locationName: r.location_name,
            });
          }
        }
        rows.sort((a, b) => a.takenAtTs - b.takenAtTs || a.id - b.id);

        if (mode === 'offset') {
          const deltaMs = Math.round(Number(body.offsetMinutes) * 60_000);
          const upd = db.prepare(`
            UPDATE media
            SET taken_at = ?, taken_at_ts = ?, month_bucket = ?, day_bucket = ?, time_source = 'manual', updated_at = ?
            WHERE id = ?
          `);
          for (const r of rows) {
            const b = formatBucketsFromDate(new Date(r.takenAtTs + deltaMs));
            upd.run(b.takenAt, b.takenAtTs, b.monthBucket, b.dayBucket, nowIso, r.id);
          }
        } else if (mode === 'set' && baseSetDate) {
          const upd = db.prepare(`
            UPDATE media
            SET taken_at = ?, taken_at_ts = ?, month_bucket = ?, day_bucket = ?, time_source = 'manual', updated_at = ?
            WHERE id = ?
          `);
          const baseTs = baseSetDate.getTime();
          rows.forEach((r, idx) => {
            const b = formatBucketsFromDate(
              new Date(baseTs + idx * incSec * 1000),
            );
            upd.run(b.takenAt, b.takenAtTs, b.monthBucket, b.dayBucket, nowIso, r.id);
          });
        }

        const historical = historicalDateUpdate(body, mode === 'set');
        if (historical.sets.length) {
          db.prepare(`UPDATE media SET ${historical.sets.join(', ')}, updated_at=?
            WHERE id IN (SELECT value FROM json_each(?))`).run(...historical.params, nowIso, JSON.stringify(mediaIds));
        }
        if (body.locationName !== undefined) {
          const loc =
            body.locationName === null
              ? null
              : String(body.locationName).trim() || null;
          const updLoc = db.prepare(
            'UPDATE media SET location_name = ?, manual_location = 1, updated_at = ? WHERE id = ?',
          );
          const changed: number[] = [];
          for (const r of rows) {
            updLoc.run(loc, nowIso, r.id);
            if (r.locationName !== loc) changed.push(r.id);
          }
          syncMediaFtsBatch(db, changed);
        }
      });

      return { ok: true, affected: mediaIds.length };
    },
  );

  const inFlightMediaTransforms = new Set<number>();

  app.post<{ Params: { id: string }; Body: { angle?: number } }>(
    '/api/media/:id/rotate',
    async (req, reply) => {
      const id = parseMediaId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
      const access = assertScopedAndUnlocked(req, reply, id);
      if (!access) return;

      const rawAngle = req.body?.angle ?? 90;
      const angle = Number(rawAngle);
      if (angle !== 90 && angle !== 180 && angle !== 270) {
        return reply.code(400).send({ error: '旋转角度必须为 90、180 或 270' });
      }

      const { allowed } = access;
      const info = getOnlineMediaFilePaths(db, id, allowed);
      if (!info) return reply.code(404).send({ error: '未找到媒体记录' });
      if (info.deletedAt !== null) {
        return reply.code(409).send({ error: '请先将照片从回收站还原后再执行旋转' });
      }
      if (info.mediaType !== 'photo') {
        return reply.code(400).send({ error: '仅支持旋转照片文件' });
      }

      if (info.livePhotoRelPath) {
        return reply.code(409).send({ error: '实况照片需保留静态与视频的配对方向，暂不支持原地旋转（可在裁剪面板选择「另存为新照片」）' });
      }

      if (inFlightMediaTransforms.has(id)) {
        return reply.code(409).send({ error: '该照片正在处理中，请稍候' });
      }

      let absPath: string;
      try {
        absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
      } catch (err) {
        if (err instanceof UnsafePathError) {
          return reply.code(403).send({ error: err.message });
        }
        throw err;
      }
      if (!fs.existsSync(absPath)) {
        return reply.code(404).send({ error: '原文件不存在' });
      }

      const releaseEditPath = acquireActiveStagingPath(path.dirname(absPath));
      inFlightMediaTransforms.add(id);
      try {
        const result = await scanner.withWatchSuppressed(
          [info.libraryId],
          async () => {
            assertCurrentAccess(req, id);
            const rot = await rotatePhotoFile(
              absPath,
              info.ext,
              angle as 90 | 180 | 270,
            );
            rememberEditedOriginal(db, id, info.libraryId, info.relPath, rot);
            await refreshEditedPhotoIndex(db, cfg, {
              media: info,
              absPath,
              edit: { ...rot, orientation: 1, fullHash: rot.outputHash },
            }, ai);

            return { media: getMediaDetail(db, id, allowed)!, originalBackup: rot.originalBackup };
          },
        );

        return { ...result, rotatedAngle: angle };
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode ?? 500;
        return reply.code(statusCode).send({ error: (err as Error).message });
      } finally {
        inFlightMediaTransforms.delete(id);
        releaseEditPath();
      }
    },
  );

  app.post<{ Params: { id: string }; Body: PhotoTransformRequest }>(
    '/api/media/:id/transform',
    async (req, reply) => {
      const id = parseMediaId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
      const access = assertScopedAndUnlocked(req, reply, id);
      if (!access) return;

      const body = req.body ?? {};
      const rawAngle = body.rotate ?? 0;
      const rotate = Number(rawAngle);
      if (rotate !== 0 && rotate !== 90 && rotate !== 180 && rotate !== 270) {
        return reply.code(400).send({ error: '旋转角度必须为 0、90、180 或 270' });
      }
      const flipH = body.flipH === true;
      const flipV = body.flipV === true;
      let crop: ReturnType<typeof normalizeCropRect>;
      try {
        crop = normalizeCropRect(body.crop);
      } catch (err) {
        const sc = (err as { statusCode?: number }).statusCode ?? 400;
        return reply.code(sc).send({ error: (err as Error).message });
      }
      if (rotate === 0 && !flipH && !flipV && !crop) {
        return reply.code(400).send({ error: '请先选择裁剪区域、旋转或翻转调整' });
      }

      const { allowed } = access;
      const info = getOnlineMediaFilePaths(db, id, allowed);
      if (!info) return reply.code(404).send({ error: '未找到媒体记录' });
      if (info.deletedAt !== null) {
        return reply.code(409).send({ error: '请先从回收站还原该照片后再编辑' });
      }
      if (info.mediaType !== 'photo') {
        return reply.code(400).send({ error: '仅支持对照片执行裁剪与翻转' });
      }

      const saveMode: 'replace' | 'copy' =
        body.saveMode === 'copy' ? 'copy' : 'replace';
      if (saveMode === 'replace' && info.livePhotoRelPath) {
        return reply.code(409).send({
          error: '实况照片原地改写会破坏动态视频配对，请选择「另存为新照片」保存裁剪结果',
        });
      }

      if (inFlightMediaTransforms.has(id)) {
        return reply.code(409).send({ error: '该照片正在处理中，请稍候' });
      }

      let absPath: string;
      try {
        absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
      } catch (err) {
        if (err instanceof UnsafePathError) {
          return reply.code(403).send({ error: err.message });
        }
        throw err;
      }
      if (!fs.existsSync(absPath)) {
        return reply.code(404).send({ error: '原文件不存在' });
      }

      const transformOpts = {
        rotate: rotate as 0 | 90 | 180 | 270,
        flipH,
        flipV,
        crop,
      };

      const releaseEditPath = saveMode === 'replace' ? acquireActiveStagingPath(path.dirname(absPath)) : null;
      inFlightMediaTransforms.add(id);
      try {
        if (saveMode === 'copy') {
          const rowFull = db
            .prepare('SELECT * FROM media WHERE id = ?')
            .get(id) as Record<string, unknown>;
          const folderPath = String(rowFull.folder_path ?? '');
          if (
            getBlockingLockForFolder(
              db,
              info.libraryId,
              folderPath,
              getUnlockedFolderKeys(req),
            )
          ) {
            return reply.code(403).send({
              error: '所在文件夹已加密锁定，请先解锁后再另存副本',
              folderLocked: true,
            });
          }

          const rendered = await renderTransformedPhotoCopyBuffer(
            cfg,
            absPath,
            info.ext,
            transformOpts,
            { libraryRoot: info.rootPath, checkAccess: () => assertCurrentAccess(req, id) },
          );
          const tmpStageDir = await fsPromises.mkdtemp(
            path.join(cfg.tmpDir, 'transform-copy-'),
          );
          const parsedOrig = path.parse(info.filename);
          const desiredName = `${parsedOrig.name}_edited.${rendered.outExt}`;
          const tmpSourceFile = path.join(tmpStageDir, desiredName);
          try {
            await fsPromises.writeFile(tmpSourceFile, rendered.buffer);
            const destDir = path.dirname(absPath);
            const reserved = retainedFileLookup(db, new Set());
            const copyResult = await scanner.withWatchSuppressed(
              [info.libraryId],
              async () => {
                return await transferMediaFiles(
                  tmpSourceFile,
                  null,
                  destDir,
                  desiredName,
                  'copy',
                  async (finalFilename, _liveName, verifiedHashes) => {
                    const destAbs = path.join(destDir, finalFilename);
                    const destStat = await fsPromises.stat(destAbs);
                    const nextRelPath = folderPath
                      ? `${folderPath}/${finalFilename}`
                      : finalFilename;
                    const [quickHash, fullHash] = await Promise.all([
                      computeQuickHash(destAbs, destStat.size),
                      Promise.resolve(
                        verifiedHashes[0] || computeFullHash(destAbs),
                      ),
                    ]);
                    const resolvedFullHash = await fullHash;
                    const nowIso = new Date().toISOString();

                    assertCurrentAccess(req, id);
                    let createdId = 0;
                    withTransaction(db, () => {
                      const ins = db
                        .prepare(
                          `
                          INSERT INTO media (
                            library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
                            file_size, mtime_ms, quick_hash, full_hash, taken_at, taken_at_ts, month_bucket, day_bucket,
                            time_source, width, height, orientation, duration_ms, thumb_ready,
                            live_photo_rel_path, live_photo_size, camera_make, camera_model, lens_model,
                            focal_length, aperture, shutter_speed, iso, video_codec, audio_codec,
                            gps_lat, gps_lng, location_name, is_screenshot, is_favorite, rating, notes, is_organized,
                            created_at, updated_at
                          ) VALUES (
                            ?, ?, ?, ?, ?, 'photo', ?,
                            ?, ?, ?, ?, ?, ?, ?, ?,
                            ?, ?, ?, 1, NULL, 0,
                            NULL, NULL, ?, ?, ?,
                            ?, ?, ?, ?, NULL, NULL,
                            ?, ?, ?, ?, ?, ?, ?, ?,
                            ?, ?
                          )
                          `,
                        )
                        .run(
                          info.libraryId,
                          nextRelPath,
                          folderPath,
                          finalFilename,
                          rendered.outExt,
                          rendered.mimeType,
                          destStat.size,
                          Math.round(destStat.mtimeMs),
                          quickHash,
                          resolvedFullHash,
                          String(rowFull.taken_at),
                          toNumber(rowFull.taken_at_ts),
                          String(rowFull.month_bucket),
                          String(rowFull.day_bucket),
                          String(rowFull.time_source),
                          rendered.width,
                          rendered.height,
                          rowFull.camera_make === null ? null : String(rowFull.camera_make),
                          rowFull.camera_model === null ? null : String(rowFull.camera_model),
                          rowFull.lens_model === null ? null : String(rowFull.lens_model),
                          rowFull.focal_length === null ? null : String(rowFull.focal_length),
                          rowFull.aperture === null ? null : String(rowFull.aperture),
                          rowFull.shutter_speed === null ? null : String(rowFull.shutter_speed),
                          rowFull.iso === null ? null : toNumber(rowFull.iso),
                          rowFull.gps_lat === null ? null : Number(rowFull.gps_lat),
                          rowFull.gps_lng === null ? null : Number(rowFull.gps_lng),
                          rowFull.location_name === null ? null : String(rowFull.location_name),
                          toNumber(rowFull.is_screenshot),
                          toNumber(rowFull.is_favorite),
                          toNumber(rowFull.rating),
                          rowFull.notes === null ? null : String(rowFull.notes),
                          toNumber(rowFull.is_organized),
                          nowIso,
                          nowIso,
                        );
                      createdId = toNumber(ins.lastInsertRowid);
                      db.prepare(`UPDATE media SET manual_location=?, estimated_period=?, estimate_basis=?, scan_date=? WHERE id=?`)
                        .run(toNumber(rowFull.manual_location), rowFull.estimated_period as string | null, rowFull.estimate_basis as string | null, rowFull.scan_date as string | null, createdId);
                      const tagRows = db
                        .prepare('SELECT tag_id FROM media_tags WHERE media_id = ?')
                        .all(id) as Array<{ tag_id: number | bigint }>;
                      const insTag = db.prepare(
                        'INSERT OR IGNORE INTO media_tags (tag_id, media_id) VALUES (?, ?)',
                      );
                      for (const tr of tagRows) {
                        insTag.run(toNumber(tr.tag_id), createdId);
                      }
                      clearDeletedFoldersForActiveWrite(db, info.libraryId, folderPath);
                      recomputeOrganizedFlag(db, [createdId]);
                      syncMediaFts(db, createdId);
                    });

                    return createdId;
                  },
                  reserved,
                );
              },
            );

            invalidateFolderTreeCache(info.rootPath);
            return {
              ok: true,
              saveMode: 'copy' as const,
              createdMediaId: copyResult,
              media: getMediaDetail(db, copyResult, allowed)!,
            };
          } finally {
            await fsPromises
              .rm(tmpStageDir, { recursive: true, force: true })
              .catch(() => {});
          }
        }

        // saveMode === 'replace'
        const result = await scanner.withWatchSuppressed(
          [info.libraryId],
          async () => {
            assertCurrentAccess(req, id);
            const edited = await transformPhotoFile(
              absPath,
              info.ext,
              transformOpts,
            );
            rememberEditedOriginal(db, id, info.libraryId, info.relPath, edited);
            await refreshEditedPhotoIndex(db, cfg, {
              media: info,
              absPath,
              edit: { ...edited, orientation: 1, fullHash: edited.outputHash },
              faceTransform: transformOpts,
            }, ai);

            return {
              ok: true,
              saveMode: 'replace' as const,
              originalBackup: edited.originalBackup,
              media: getMediaDetail(db, id, allowed)!,
            };
          },
        );

        return result;
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode ?? 500;
        return reply.code(statusCode).send({ error: (err as Error).message });
      } finally {
        inFlightMediaTransforms.delete(id);
        releaseEditPath?.();
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/media/:id/revert-original',
    async (req, reply) => {
      const id = parseMediaId(req.params.id);
      if (!id) return reply.code(400).send({ error: '无效的媒体 ID' });
      const access = assertScopedAndUnlocked(req, reply, id);
      if (!access) return;

      const { allowed } = access;
      const info = getOnlineMediaFilePaths(db, id, allowed);
      if (!info) return reply.code(404).send({ error: '未找到媒体记录' });
      if (info.deletedAt !== null) {
        return reply.code(409).send({ error: '请先从回收站还原该照片后再恢复原图' });
      }
      if (info.mediaType !== 'photo') {
        return reply.code(400).send({ error: '仅支持对照片恢复原图备份' });
      }

      if (inFlightMediaTransforms.has(id)) {
        return reply.code(409).send({ error: '该照片正在处理中，请稍候' });
      }

      let absPath: string;
      try {
        absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
      } catch (err) {
        if (err instanceof UnsafePathError) {
          return reply.code(403).send({ error: err.message });
        }
        throw err;
      }
      if (!fs.existsSync(absPath)) {
        return reply.code(404).send({ error: '当前照片文件不存在' });
      }

      const original = resolveEditOriginal(db, id, info.rootPath, info.relPath);
      if (!original) return reply.code(404).send({ error: '没有可验证归属的原片备份' });
      if (original.sourceLibraryId !== null && (
        (allowed !== null && !allowed.includes(original.sourceLibraryId)) ||
        original.sourceFolderPath === null ||
        getBlockingLockForFolder(db, original.sourceLibraryId, original.sourceFolderPath, getUnlockedFolderKeys(req))
      )) {
        return reply.code(403).send({ error: '原片备份位于无权访问或未解锁的文件夹' });
      }
      const releaseEditPath = acquireActiveStagingPath(path.dirname(absPath));
      const releaseBackup = acquireActiveStagingPath(original.backupFile);
      inFlightMediaTransforms.add(id);
      try {
        const reverted = await scanner.withWatchSuppressed(
          [info.libraryId],
          async () => {
            assertCurrentAccess(req, id);
            const rev = await revertPhotoToOriginal(absPath, info.ext, original);
            db.prepare('DELETE FROM edit_originals WHERE media_id = ?').run(id);
            await refreshEditedPhotoIndex(db, cfg, {
              media: info,
              absPath,
              edit: { ...rev, fullHash: original.originalHash },
            }, ai);

            return getMediaDetail(db, id, allowed)!;
          },
        );

        return { ok: true, media: reverted };
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode ?? 500;
        return reply.code(statusCode).send({ error: (err as Error).message });
      } finally {
        inFlightMediaTransforms.delete(id);
        releaseBackup();
        releaseEditPath();
      }
    },
  );
}

export function normalizeTagPath(raw: string): string {
  return raw
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/');
}
