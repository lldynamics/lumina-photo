import { periodKey, validateHistoricalDate } from '../dateEstimate.js';
import { createHash } from 'node:crypto';
import { previewPlans } from '../services/previewPlans.js';
import { changedTrashVersion, recheckTrashRestoreFile, trashMedia, verifyTrashRestoreFile } from '../media/trashIdentity.js';
import { retainedFileLookup, rootAvailable } from '../media/libraryRoots.js';
import fs from 'node:fs';
import fsPromises, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { indexedSourceHash } from '../db/restoreIdentity.js';
import { editPageVersion } from '../db/timelineQueries.js';
import { compareDuplicateCandidates } from '../duplicateOrder.js';
import type { DuplicateReview } from '../types.js';
import {
  buildScopedMediaFilter,
  cloneMediaRow,
  getLibraryStats,
  getMediaDetail,
  getMediaItemsByIds,
  getMediaFilePaths,
  getOnlineMediaFilePaths,
  recomputeOrganizedFlag,
  reconcilePeopleIntegrity,
  resolveEditOriginal,
  splitIndexedLivePhoto,
  syncMediaFts,
  syncMediaFtsBatch,
} from '../db/queries.js';
import { albumHasUnauthorizedMedia } from './albums.js';
import { getAllowedLibraryIds } from './auth.js';
import {
  filterIdsToAllowedLibraries,
  isTruthyQueryFlag,
  type OnlineMediaInfo,
  parseCsvPositiveIds,
  parsePositiveId,
  parsePositiveIdArray,
  requirePositiveId,
  resolveOnlineMediaFile,
  resolveScopedMediaIds,
  sendCheckedFileStream,
  sendRouteError,
  serveLivePhotoBundle,
  serveMediaThumbnail,
  serveVideoOrLiveStream,
} from './routeUtils.js';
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
import { computeQuickHash, fileIdentity, fileMtimeMs, fileRevision } from '../media/hash.js';
import { deleteCachedThumbs, getSmallThumbPath } from '../media/imagePipeline.js';
import {
  normalizeCropRect,
  renderTransformedPhotoCopyBuffer,
  revertPhotoToOriginal,
  rotatePhotoFile,
  transformPhotoFile,
} from '../media/photoEditor.js';
import { formatBucketsFromDate } from '../media/metadata.js';
import { moveFilesToOsTrash, resolveSafeMediaPath, UnsafePathError } from '../media/osTrash.js';
import type { ScanManager } from '../media/scanner.js';
import { ensureVideoHoverPreview, getVideoHoverPreviewPath, parseVideoTranscodeQuality, streamVideoRange } from '../media/videoPipeline.js';
import { diskSpace, DISK_MESSAGE } from '../services/diskSpace.js';
import { encodeThumbBatchBinary } from '../timelineBinary.js';
import type {
  BatchActionRequest,
  BatchDateRequest,
  HistoricalDatePatch,
  MediaItem,
  MediaMetadataPatch,
  PhotoTransformRequest,
  PurgeRequest,
  ThumbBatchEntryMeta,
  TrashRestoreIssue,
} from '../types.js';

type SelectionVersion = {
  id: number; libraryId: number; filename: string; mediaType: string; fileSize: number; mtimeMs: number;
  contentKey: string; sourceVersion?: string; deletedAt?: string | null;
};
type MediaBatch = Omit<BatchActionRequest, 'action'> & {
  action: BatchActionRequest['action'] | 'trashChecked' | 'restoreChecked' | 'undoTrash' | 'trashDuplicates';
  groups?: DuplicateReview[];
  operationId?: string;
  expected?: SelectionVersion[];
};

function validSelection(ids: number[] | 'all_trashed', versions: SelectionVersion[] | undefined, restore: boolean): versions is SelectionVersion[] {
  if (!Array.isArray(ids) || !ids.length || ids.length > 128 || !Array.isArray(versions) ||
      versions.length !== ids.length || new Set(ids).size !== ids.length) return false;
  return versions.every((row, i) => row && row.id === ids[i] && Number.isSafeInteger(row.id) && row.id > 0 &&
    Number.isSafeInteger(row.libraryId) && row.libraryId > 0 && Number.isSafeInteger(row.fileSize) && row.fileSize > 0 &&
    Number.isFinite(row.mtimeMs) && typeof row.filename === 'string' && typeof row.mediaType === 'string' &&
    typeof row.contentKey === 'string' && /^[a-f0-9]{64}(:[a-f0-9]{64})?$/.test(row.contentKey) &&
    (row.sourceVersion === undefined || (typeof row.sourceVersion === 'string' && /^[a-f0-9]{64}$/.test(row.sourceVersion))) &&
    (restore ? typeof row.deletedAt === 'string' && !!row.deletedAt : row.deletedAt == null));
}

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

function rememberEditedOriginal(
  db: DatabaseSync,
  id: number,
  libraryId: number,
  root: string,
  relPath: string,
  edit: { originalBackup: string; inputHash: string; outputHash: string },
) {
  const backup = path.posix.join(path.posix.dirname(relPath), edit.originalBackup.split(path.sep).join('/'));
  const master = db.prepare(
    `INSERT INTO edit_originals (media_id, backup_library_id, backup_rel_path, original_sha256, edited_sha256) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(media_id) DO UPDATE SET
       backup_library_id = CASE WHEN edited_sha256 = ? THEN backup_library_id ELSE excluded.backup_library_id END,
       backup_rel_path = CASE WHEN edited_sha256 = ? THEN backup_rel_path ELSE excluded.backup_rel_path END,
       original_sha256 = CASE WHEN edited_sha256 = ? THEN original_sha256 ELSE excluded.original_sha256 END,
       edited_sha256 = excluded.edited_sha256 RETURNING backup_rel_path, backup_library_id`,
  ).get(id, libraryId, backup, edit.inputHash, edit.outputHash, edit.inputHash, edit.inputHash, edit.inputHash);
  // Only a successful subsequent edit can prove that its own snapshot is intermediate.
  if (master && (master.backup_rel_path !== backup || master.backup_library_id !== libraryId)) {
    const dir = path.posix.dirname(backup);
    const stat = fs.lstatSync(path.join(root, dir), { bigint: true, throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      db.prepare('INSERT OR REPLACE INTO superseded_edits VALUES (?, ?, ?)').run(libraryId, dir, fileRevision(stat));
    }
  } else {
    db.prepare('DELETE FROM edit_geometry WHERE media_id=?').run(id);
    db.prepare("INSERT INTO edit_geometry(media_id,transforms) VALUES (?, '[]')").run(id);
  }
}

function manualDateBuckets(date: Date) {
  const year = date.getFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999) {
    throw Object.assign(new Error('拍摄时间必须在 0001 至 9999 年之间'), { statusCode: 400 });
  }
  return formatBucketsFromDate(date);
}

function editSelectionChanged() {
  return Object.assign(new Error('原件、整理信息或选择范围已变化，请刷新后重新核对'), { statusCode: 409 });
}

function* editPages(db: DatabaseSync, ids: number[], allowed: number[] | null, unlocked: ReadonlySet<string>) {
  const filter = { allowedLibraryIds: allowed ?? undefined, unlockedFolderKeys: [...unlocked],
    includeUnlockedForSync: true as const, includeExcludedForVerify: true as const };
  for (let start = 0; start < ids.length; start += 256) {
    const page = ids.slice(start, start + 256);
    const rows = getMediaItemsByIds(db, page, filter, true);
    if (rows.length !== page.length || rows.some(row => row.isMissing || row.deletedAt)) throw editSelectionChanged();
    yield { rows, index: start / 256 };
  }
}

// Called inside the write transaction. Check every page in the original
// selection order before touching even the first photo.
function assertEditSelection(db: DatabaseSync, ids: number[], scoped: number[],
  body: Pick<BatchActionRequest, 'requireAll' | 'expectedEditPages' | 'expectedSourceVersions'> & { action?: string },
  allowed: number[] | null, unlocked: ReadonlySet<string>) {
  const { expectedEditPages: pages, expectedSourceVersions: sources } = body;
  if (body.requireAll !== true && pages === undefined && sources === undefined) return;
  if (body.requireAll !== true || ids.some(id => !Number.isSafeInteger(id) || id <= 0) ||
      (pages !== undefined && (!Array.isArray(pages) || pages.length !== Math.ceil(ids.length / 256) ||
        pages.some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)))) ||
      (sources !== undefined && (!sources || typeof sources !== 'object' || Array.isArray(sources) ||
        (body.action !== 'favorite' && body.action !== 'unfavorite') || Object.keys(sources).length !== ids.length))) {
    throw Object.assign(new Error('请核对全部所选项目的版本'), { statusCode: 400 });
  }
  if (ids.length !== scoped.length) throw editSelectionChanged();
  if (!pages && !sources) {
    const count = db.prepare(`SELECT count(*) n FROM media WHERE deleted_at IS NULL AND missing_since IS NULL
      AND id IN (SELECT value FROM json_each(?))`).get(JSON.stringify(ids));
    if (count?.n !== ids.length) throw editSelectionChanged();
    return;
  }
  for (const { rows, index } of editPages(db, ids, allowed, unlocked)) {
    if ((sources && rows.some(row => !row.sourceVersion || row.sourceVersion !== sources[row.id])) ||
        (pages && editPageVersion(rows) !== pages[index])) throw editSelectionChanged();
  }
}

export function registerMediaRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  ai?: AiManager,
  mediaAccessStillCurrent?: (req: FastifyRequest, id: number, includeDeleted?: boolean) => boolean,
  filterStillAccessibleMediaIds?: (req: FastifyRequest, ids: number[], includeDeleted?: boolean) => Set<number>,
  sessionStillCurrent?: (req: FastifyRequest) => boolean,
  readCurrentUnlocks = getUnlockedFolderKeys,
): void {
  const assertCurrentAccess = (req: FastifyRequest, id: number, includeDeleted = false) => {
    if (mediaAccessStillCurrent && !mediaAccessStillCurrent(req, id, includeDeleted)) {
      throw new UnsafePathError('访问权限已变化');
    }
  };

  const resolveMediaRequest = (req: FastifyRequest, reply: FastifyReply) => {
    const id = requirePositiveId((req.params as { id?: string }).id, reply, '无效的媒体 ID');
    if (!id) return null;
    const allowed = getAllowedLibraryIds(req);
    const check = getMediaFilePaths(db, id, allowed);
    if (!check) {
      reply.code(404).send({ error: '未找到媒体记录' });
      return null;
    }
    if (isMediaIdLockedForRequest(db, id, getUnlockedFolderKeys(req))) {
      reply.code(403).send({ error: '该文件位于已加密文件夹中，请先解锁', folderLocked: true });
      return null;
    }
    return { id, allowed, check };
  };

  const resolveOnlineInfo = (req: FastifyRequest, reply: FastifyReply, liveMissingMsg?: string) => {
    const access = resolveMediaRequest(req, reply);
    if (!access) return null;
    const info = getOnlineMediaFilePaths(db, access.id, access.allowed);
    if (!info || (liveMissingMsg && !info.livePhotoRelPath)) {
      reply.code(404).send({ error: info ? liveMissingMsg : '未找到媒体记录' });
      return null;
    }
    return { ...access, info };
  };

  app.get<{ Params: { id: string } }>('/api/media/:id', async (req, reply) => {
    const access = resolveMediaRequest(req, reply);
    if (!access) return;
    const detail = getMediaDetail(db, access.id, access.allowed, getUnlockedFolderKeys(req));
    if (!detail) return reply.code(404).send({ error: '未找到该照片或视频' });
    return detail;
  });

  app.post<{ Params: { id: string } }>('/api/media/:id/split-live', async (req, reply) => {
    const access = resolveMediaRequest(req, reply);
    if (!access) return;
    const { id, allowed, check: { libraryId, livePhotoRelPath, relPath } } = access;
    if (!livePhotoRelPath) return reply.code(409).send({ error: '该照片没有配对视频' });
    let split = false;
    await scanner.queueLibraryScan(libraryId, {
      beforeScan: () => {
        if (mediaAccessStillCurrent && !mediaAccessStillCurrent(req, id)) return false;
        const current = getOnlineMediaFilePaths(db, id, allowed);
        if (
          !current || current.deletedAt || current.relPath !== relPath || current.livePhotoRelPath !== livePhotoRelPath ||
          isMediaIdLockedForRequest(db, id, getUnlockedFolderKeys(req)) ||
          !fs.existsSync(resolveSafeMediaPath(current.rootPath, livePhotoRelPath))
        ) {
          return false;
        }
        split = splitIndexedLivePhoto(db, current);
        return split;
      },
    });
    if (!split) return reply.code(409).send({ error: '配对文件已变化或无法访问，请重新连接图库并刷新' });
    assertCurrentAccess(req, id);
    const indexed = Boolean(db.prepare('SELECT 1 FROM media WHERE library_id=? AND rel_path=? AND deleted_at IS NULL').get(libraryId, livePhotoRelPath));
    return { media: getMediaDetail(db, id, allowed, readCurrentUnlocks(req)), videoIndexed: indexed };
  });

  const selectBatchThumbsStmt = db.prepare(`
    SELECT m.id, m.library_id, l.root_path, l.root_identity, m.mtime_ms, m.thumb_ready, m.deleted_at
    FROM media m JOIN libraries l ON l.id = m.library_id
    WHERE m.id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM trash_fingerprints t WHERE t.media_id = m.id AND t.detached = 1)
  `);

  app.get<{ Querystring: { ids?: string } }>('/api/media/thumbs/sm-batch', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-cache');
    const requestedIds = parseCsvPositiveIds(req.query.ids, 48, reply, {
      empty: '缺少缩略图 ID 列表',
      tooMany: '单次最多批量获取 48 张缩略图',
      invalid: '缩略图 ID 列表包含无效项',
    });
    if (!requestedIds) return;

    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    const rows = selectBatchThumbsStmt.all(JSON.stringify(requestedIds)) as Array<Record<string, unknown>>;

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
      if (info.deletedAt === null && (!Array.isArray(allowed) || allowed.includes(libraryId))) candidateIds.push(id);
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
      requestedIds.map(async (id): Promise<{ id: number; mtimeMs: number; status: ThumbBatchEntryMeta['status']; buf: Uint8Array | null }> => {
        const info = rowById.get(id);
        if (!info || info.deletedAt !== null || (Array.isArray(allowed) && !allowed.includes(info.libraryId)) || !unlockedSet.has(id)) {
          return { id, mtimeMs: 0, status: 'denied', buf: null };
        }
        if (!info.thumbReady && isLibOnline(info.libraryId, info.rootPath, info.rootIdentity)) {
          return { id, mtimeMs: info.mtimeMs, status: 'pending', buf: null };
        }
        let fh: FileHandle | null = null;
        try {
          fh = await fsPromises.open(getSmallThumbPath(cfg, id), 'r');
          const st = await fh.stat();
          if (!st.isFile() || st.size <= 0 || st.size > MAX_BATCH_THUMB_BYTES) {
            return { id, mtimeMs: info.mtimeMs, status: 'pending', buf: null };
          }
          return { id, mtimeMs: info.mtimeMs, status: 'ok', buf: await fh.readFile() };
        } catch {
          return { id, mtimeMs: info.mtimeMs, status: 'pending', buf: null };
        } finally {
          await fh?.close().catch(() => {});
        }
      }),
    );

    const idsToVerify = readResults.filter((r) => r.status === 'ok' || r.status === 'pending').map((r) => r.id);
    const stillAllowed = filterStillAccessibleMediaIds
      ? filterStillAccessibleMediaIds(req, idsToVerify)
      : mediaAccessStillCurrent
        ? new Set(idsToVerify.filter((id) => mediaAccessStillCurrent(req, id)))
        : null;

    const entries: ThumbBatchEntryMeta[] = [];
    const payloads: Uint8Array[] = [];
    for (const res of readResults) {
      const denied = (res.status === 'ok' || res.status === 'pending') && stillAllowed && !stillAllowed.has(res.id);
      if (res.status === 'ok' && res.buf && !denied) {
        entries.push({ id: res.id, mtimeMs: res.mtimeMs, byteLength: res.buf.byteLength, status: 'ok' });
        payloads.push(res.buf);
      } else if (res.status === 'pending' && !denied) {
        entries.push({ id: res.id, mtimeMs: res.mtimeMs, byteLength: 0, status: 'pending' });
      } else {
        entries.push({ id: res.id, mtimeMs: 0, byteLength: 0, status: denied ? 'denied' : res.status });
      }
    }

    const canPersist = !unlocked.size && !readCurrentUnlocks(req).size;
    reply.header('X-Lumina-Persist-Allowed', canPersist ? '1' : '0');
    if (!canPersist) reply.header('Cache-Control', 'private, no-store');
    const encoded = encodeThumbBatchBinary(entries, payloads);
    return reply.code(200).type('application/octet-stream').send(Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength));
  });

  for (const size of ['sm', 'lg'] as const) {
    app.get<{ Params: { id: string } }>(`/api/media/:id/thumb/${size}`, async (req, reply) => {
      const access = resolveMediaRequest(req, reply);
      if (!access) return;
      const { id, allowed, check } = access;
      const allowDeleted = check.deletedAt !== null;
      return await serveMediaThumbnail(req, reply, {
        cfg,
        id,
        size,
        cacheControl: 'private, no-cache',
        enableEtag: true,
        ...(size === 'sm'
          ? { needsSmRegen: !check.thumbReady && rootAvailable(check.rootPath, check.rootIdentity), dbForSmUpdate: db }
          : { mtimeMs: check.mtimeMs }),
        resolveSource: () => getOnlineMediaFilePaths(db, id, allowed),
        checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
      });
    });
  }

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>('/api/media/:id/original', async (req, reply) => {
    const resolved = resolveOnlineInfo(req, reply);
    if (!resolved) return;
    const { id, info } = resolved;
    const allowDeleted = info.deletedAt !== null;
    const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '原文件不存在');
    if (!absPath) return;
    return await sendCheckedFileStream(reply, absPath, {
      contentType: info.mimeType,
      libraryRoot: info.rootPath,
      cacheControl: 'private, no-cache',
      downloadFilename: isTruthyQueryFlag(req.query.download) ? info.filename : undefined,
      checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
    });
  });

  app.get<{ Params: { id: string }; Querystring: { transcode?: string; start?: string; quality?: string } }>('/api/media/:id/video', async (req, reply) => {
    const resolved = resolveOnlineInfo(req, reply);
    if (!resolved) return;
    const { id, info } = resolved;
    const allowDeleted = info.deletedAt !== null;
    const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '视频文件不存在');
    if (!absPath) return;
    return await serveVideoOrLiveStream(req, reply, {
      cfg,
      filePath: absPath,
      mimeType: info.mimeType,
      cacheControl: 'private, no-cache',
      libraryRoot: info.rootPath,
      transcode: isTruthyQueryFlag(req.query.transcode),
      quality: parseVideoTranscodeQuality(req.query.quality),
      startSec: req.query.start ? Number(req.query.start) : undefined,
      checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
    });
  });

  app.get<{ Params: { id: string } }>('/api/media/:id/video-preview', async (req, reply) => {
    const access = resolveMediaRequest(req, reply);
    if (!access) return;
    const { id, allowed, check } = access;
    const allowDeleted = check.deletedAt !== null;
    if (check.mediaType !== 'video') return reply.code(400).send({ error: '仅视频支持动态悬停预览' });

    let previewPath = getVideoHoverPreviewPath(cfg, id);
    const cachedStat = await fsPromises.stat(previewPath).catch(() => null);
    if (!cachedStat || !cachedStat.isFile() || cachedStat.size <= 0) {
      if (await diskSpace(cfg).check() === 'blocked') return reply.code(507).send({ error: DISK_MESSAGE });
      const info = getOnlineMediaFilePaths(db, id, allowed);
      if (!info) return reply.code(404).send({ error: '未找到媒体记录' });
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '视频文件不存在');
      if (!absPath) return;
      previewPath = await ensureVideoHoverPreview(cfg, id, absPath, info.durationMs, {
        libraryRoot: info.rootPath,
        checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
      });
    } else {
      const now = new Date();
      fsPromises.utimes(previewPath, now, now).catch(() => {});
    }
    return streamVideoRange(req, reply, previewPath, 'video/mp4', 'private, no-cache', undefined, () => assertCurrentAccess(req, id, allowDeleted));
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string; transcode?: string } }>(
    '/api/media/:id/live-video',
    async (req, reply) => {
      const resolved = resolveOnlineInfo(req, reply, '该照片没有关联实况视频');
      if (!resolved) return;
      const { id, info } = resolved;
      const allowDeleted = info.deletedAt !== null;
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.livePhotoRelPath!, '实况视频文件不存在');
      if (!absPath) return;
      return await serveVideoOrLiveStream(req, reply, {
        cfg,
        filePath: absPath,
        mimeType: 'video/quicktime',
        cacheControl: 'private, no-cache',
        libraryRoot: info.rootPath,
        transcode: isTruthyQueryFlag(req.query.transcode),
        downloadFilename: isTruthyQueryFlag(req.query.download) ? path.basename(info.livePhotoRelPath!) : undefined,
        checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
      });
    },
  );

  app.get<{ Params: { id: string } }>('/api/media/:id/live-bundle', async (req, reply) => {
    const resolved = resolveOnlineInfo(req, reply, '该照片不是实况照片或缺少关联视频');
    if (!resolved) return;
    const allowDeleted = resolved.info.deletedAt !== null;
    return await serveLivePhotoBundle(reply, {
      id: resolved.id,
      info: resolved.info,
      checkAccess: () => assertCurrentAccess(req, resolved.id, allowDeleted),
    });
  });

  app.patch<{ Params: { id: string }; Body: MediaMetadataPatch }>('/api/media/:id', async (req, reply) => {
    const access = resolveMediaRequest(req, reply);
    if (!access) return;
    const { id } = access;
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
      if (typeof body.takenAt !== 'string' || !body.takenAt.trim()) {
        return reply.code(400).send({ error: '无效的拍摄时间格式' });
      }
      const d = new Date(body.takenAt);
      if (Number.isNaN(d.getTime())) return reply.code(400).send({ error: '无效的拍摄时间格式' });
      const b = manualDateBuckets(d);
      sets.push('taken_at = ?, taken_at_ts = ?, month_bucket = ?, day_bucket = ?, time_source = ?');
      params.push(b.takenAt, b.takenAtTs, b.monthBucket, b.dayBucket, 'manual');
    }

    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(new Date().toISOString(), id);
      withTransaction(db, () => {
        if (body.expectedSourceVersion !== undefined) {
          const [current] = getMediaItemsByIds(db, [id], {
            allowedLibraryIds: access.allowed ?? undefined, unlockedFolderKeys: [...readCurrentUnlocks(req)],
            includeUnlockedForSync: true, includeExcludedForVerify: true,
          }, true);
          if (!current?.sourceVersion || current.sourceVersion !== body.expectedSourceVersion) {
            throw Object.assign(new Error('原件已变化，请重新选择'), { statusCode: 409 });
          }
        }
        const notesChanged = body.notes !== undefined && Boolean(db.prepare('SELECT 1 FROM media WHERE id=? AND notes IS NOT ?').get(id, notes));
        db.prepare(`UPDATE media SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        if (body.isFavorite !== undefined || body.isOrganized !== undefined || body.rating !== undefined) {
          recomputeOrganizedFlag(db, [id]);
        }
        if (notesChanged) syncMediaFts(db, id);
      });
    }

    return getMediaDetail(db, id, access.allowed, getUnlockedFolderKeys(req));
  });

  const purgingIds = new Set<number>();
  let restoresInProgress = 0;

  app.post<{ Body: MediaBatch }>('/api/media/batch', async (req, reply) => {
    const input = req.body;
    if (!input) return reply.code(400).send({ error: '请求参数不能为空' });

    const nowIso = new Date().toISOString();
    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    // Distinct actions make older servers reject a checked write instead of ignoring preconditions.
    const checked = input.action === 'trashChecked' || input.action === 'restoreChecked';
    const restoreChecked = input.action === 'restoreChecked';
    const undo = input.action === 'undoTrash';
    const duplicates = input.action === 'trashDuplicates';
    const body = { ...input, action: undo || restoreChecked ? 'restore' : checked || duplicates ? 'trash' : input.action };
    if ((body.action === 'trash' || body.action === 'restore') &&
        (body.expectedEditPages !== undefined || body.expectedSourceVersions !== undefined || body.requireAll === true)) {
      return reply.code(400).send({ error: '请用回收站的原件核验操作' });
    }
    let verifySelection: (() => void) | undefined;
    let keepers: Set<number> | undefined;
    if (duplicates) {
      const { mediaIds, groups } = input;
      if (!Array.isArray(mediaIds) || !Array.isArray(groups) || !groups.length || groups.length > 200 ||
          groups.some(g => !g || !Array.isArray(g.ids) || g.ids.length < 2 ||
            !g.ids.every(id => Number.isSafeInteger(id) && id > 0) || typeof g.contentKey !== 'string' ||
            !/^[a-f0-9]{64}(:[a-f0-9]{64})?$/.test(g.contentKey))) {
        return reply.code(400).send({ error: '请重新核对重复项和建议保留项' });
      }
      const all = groups.flatMap(g => g.ids);
      const rest = groups.flatMap(g => g.ids.slice(1));
      if (new Set(all).size !== all.length || rest.length !== mediaIds.length || rest.some((id,i) => id !== mediaIds[i])) {
        return reply.code(400).send({ error: '清理范围与保留建议不一致' });
      }
      keepers = new Set(groups.map(g => g.ids[0]));
      verifySelection = () => {
        const rows = getMediaItemsByIds(db, all, { allowedLibraryIds: allowed ?? undefined }, true);
        let offset = 0;
        for (const group of groups) {
          const items = rows.slice(offset, offset + group.ids.length);
          if (items.length !== group.ids.length || items.some((it, i) =>
            it.id !== group.ids[i] || it.contentKey !== group.contentKey || compareDuplicateCandidates(it, items[0]) < 0)) {
            throw Object.assign(new Error('重复项或保留建议已变化，请刷新后重新确认'), { statusCode: 409 });
          }
          offset += items.length;
        }
      };
      verifySelection();
    } else if (undo) {
      const {mediaIds,operationId} = input;
      if (!Array.isArray(mediaIds) || !mediaIds.length || new Set(mediaIds).size !== mediaIds.length ||
          !mediaIds.every(id=>Number.isSafeInteger(id) && id>0) || typeof operationId !== 'string' ||
          !/^[0-9a-f-]{36}$/.test(operationId) || input.expected !== undefined) {
        return reply.code(400).send({error:'缺少本次移入回收站的记录'});
      }
      const selected = JSON.stringify(mediaIds);
      const sameDeletion = db.prepare(`SELECT COUNT(*) AS n FROM trash_fingerprints t JOIN media m ON m.id=t.media_id
        WHERE t.media_id IN (SELECT value FROM json_each(?)) AND t.operation_id=? AND m.deleted_at IS NOT NULL`);
      verifySelection = () => {
        if (toNumber(sameDeletion.get(selected,operationId)?.n) !== mediaIds.length) changedTrashVersion();
      };
      verifySelection();
    } else if (checked) {
      const expected = input.expected;
      if (!validSelection(input.mediaIds, expected, restoreChecked)) {
        return reply.code(400).send({ error: '缺少完整的原件版本，请刷新后重新选择' });
      }
      const ids = expected.map(item => item.id);
      verifySelection = () => {
        const rows = getMediaItemsByIds(db, ids, {
          allowedLibraryIds: allowed ?? undefined, unlockedFolderKeys: [...readCurrentUnlocks(req)],
          includeUnlockedForSync: true, includeExcludedForVerify: true, trashedOnly: restoreChecked,
        }, true);
        if (rows.length !== ids.length) changedTrashVersion();
        for (const [i, row] of rows.entries()) {
          const saved = expected[i];
          if (row.id !== saved.id || row.libraryId !== saved.libraryId || row.filename !== saved.filename ||
              row.mediaType !== saved.mediaType || row.fileSize !== saved.fileSize || row.mtimeMs !== saved.mtimeMs ||
              row.contentKey !== saved.contentKey || (row.deletedAt ?? null) !== (saved.deletedAt ?? null) ||
              (saved.sourceVersion !== undefined && row.sourceVersion !== saved.sourceVersion)) changedTrashVersion();
        }
      };
      verifySelection();
    } else if (input.expected !== undefined) {
      return reply.code(400).send({ error: '版本条件仅用于已核验的回收站操作' });
    }

    if (
      body.action === 'restore' &&
      purgingIds.size &&
      (body.mediaIds === 'all_trashed' || (Array.isArray(body.mediaIds) && body.mediaIds.some((id) => purgingIds.has(Number(id)))))
    ) {
      return reply.code(409).send({ error: '所选文件正在移入系统废纸篓' });
    }

    if (body.action === 'restore' && (body.mediaIds === 'all_trashed' || Array.isArray(body.mediaIds))) {
      const restoreScope = buildScopedMediaFilter(db, 'm', allowed, { kind: 'locked_only', unlockedKeys: unlocked });
      const condition = restoreScope.andSql;
      const all = body.mediaIds === 'all_trashed';
      const requested = parsePositiveIdArray(body.mediaIds);
      if (!all && !requested.length) return reply.code(400).send({ error: '没有可还原的项目' });
      const selected = filterUnlockedMediaIds(db, filterIdsToAllowedLibraries(db, requested, allowed), unlocked);
      if (!all && !selected.length) return reply.code(403).send({ error: '所选项目不在您允许操作的图库范围内或位于已加密文件夹中' });
      const filter = all ? '' : ' AND m.id IN (SELECT value FROM json_each(?))';
      const rows = db
        .prepare(
          `SELECT m.id, m.library_id, m.rel_path, m.live_photo_rel_path, m.deleted_at, m.file_size,
             m.mtime_ms, m.quick_hash, m.live_photo_size, l.root_path, l.root_identity,
             COALESCE(t.primary_hash, m.full_hash) AS primary_hash,
             COALESCE(t.motion_hash, lf.motion_hash) AS motion_hash, t.detached, t.had_motion,
             EXISTS (SELECT 1 FROM purge_receipts p WHERE p.media_id=m.id) AS has_receipts
           FROM media m JOIN libraries l ON l.id=m.library_id
           LEFT JOIN trash_fingerprints t ON t.media_id=m.id
           LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
           WHERE m.deleted_at IS NOT NULL ${condition} ${filter}`,
        )
        .all(...restoreScope.params, ...(all ? [] : [JSON.stringify(selected)]));
      restoresInProgress++;
      try {
        const restoreIssues: TrashRestoreIssue[] = [];
        type VerifiedFile = Exclude<Awaited<ReturnType<typeof verifyTrashRestoreFile>>, string>;
        const verified: Array<{ row: typeof rows[number]; files: VerifiedFile[] }> = [];
        const skip = (row: typeof rows[number], reason: TrashRestoreIssue['reason']) => {
          restoreIssues.push({ mediaId: toNumber(row.id), reason: reason === 'missing' && row.has_receipts ? 'system-trash' : reason });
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
        if (sessionStillCurrent && !sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化' });
        for (const issue of restoreIssues) assertCurrentAccess(req, issue.mediaId, true);
        const restoredIds: number[] = [];
        withTransaction(db, () => {
          verifySelection?.();
          const restore = db.prepare(
            `UPDATE media AS m SET deleted_at=NULL, missing_since=NULL, updated_at=?
             WHERE m.id=? AND m.library_id=? AND m.rel_path=? AND m.live_photo_rel_path IS ?
               AND m.deleted_at=? AND m.file_size=? AND m.mtime_ms=? ${condition}
               AND EXISTS (SELECT 1 FROM libraries l WHERE l.id=m.library_id AND l.root_path=? AND l.root_identity IS ?)
               AND NOT EXISTS (SELECT 1 FROM trash_fingerprints t WHERE t.media_id=m.id AND t.detached=1)`,
          );
          for (const { row, files } of verified) {
            assertCurrentAccess(req, toNumber(row.id), true);
            const root = String(row.root_path);
            if (!rootAvailable(root, row.root_identity)) {
              skip(row, 'offline');
              continue;
            }
            const failure = files.map((file) => recheckTrashRestoreFile(root, file)).find(Boolean);
            if (failure) {
              skip(row, failure);
              continue;
            }
            const { changes } = restore.run(
              nowIso, row.id, row.library_id, row.rel_path, row.live_photo_rel_path,
              row.deleted_at, row.file_size, row.mtime_ms, ...restoreScope.params, row.root_path, row.root_identity,
            );
            if (changes) restoredIds.push(toNumber(row.id));
            else skip(row, 'changed');
          }
          if (verifySelection && restoredIds.length !== (undo ? requested.length : input.expected?.length)) changedTrashVersion();
          if (restoredIds.length) {
            recomputeOrganizedFlag(db, restoredIds);
            reconcilePeopleIntegrity(db);
          }
        });
        if (restoredIds.length) {
          invalidateFolderTreeCache();
          ai?.reloadMediaVectors(restoredIds);
        } else if (restoreIssues.length) {
          const reasons = [...new Set(restoreIssues.map((issue) => restoreIssueMessages[issue.reason]))];
          return reply.code(409).send({ error: `未能恢复 ${restoreIssues.length} 项（${reasons.join('；')}）`, restoreIssues });
        }
        return { ok: true, affected: restoredIds.length, restoredIds, restoreIssues, stats: getLibraryStats(db, allowed, readCurrentUnlocks(req)) };
      } finally {
        restoresInProgress--;
      }
    }

    if (!Array.isArray(body.mediaIds) || body.mediaIds.length === 0) {
      return reply.code(400).send({ error: '请至少选择一张照片或视频' });
    }
    const mediaIds = resolveScopedMediaIds(db, body.mediaIds, allowed, unlocked, reply, {
      emptyForbiddenIfArrayNonEmpty: true,
      forbiddenError: '所选项目不在您允许操作的图库范围内或位于已加密文件夹中',
    });
    if (!mediaIds) return;

    let affected = mediaIds.length;
    const requestedIds = body.mediaIds;
    let trashUndo: Awaited<ReturnType<typeof trashMedia>> | undefined;
    const mediaIdsJson = JSON.stringify(mediaIds);
    try {
      if (body.action === 'trash') {
        if (verifySelection && mediaIds.length !== requestedIds.length) changedTrashVersion();
        trashUndo = await trashMedia(db, mediaIds, nowIso, (id) => assertCurrentAccess(req, id), verifySelection, scanner.recheckDigestMismatch, keepers);
        affected = trashUndo.mediaIds.length;
      }
      withTransaction(db, () => {
        if (body.action !== 'trash') assertEditSelection(db, requestedIds, mediaIds, body, allowed, readCurrentUnlocks(req));
        const bulkUpdateMedia = (setClause: string, ...args: Array<string | number>) => {
          db.prepare(`UPDATE media SET ${setClause}, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))`).run(...args, nowIso, mediaIdsJson);
        };
        const syncTagMutation = (tagId: number, mode: 'add' | 'remove') => {
          const stmt = db.prepare(
            mode === 'add' ? 'INSERT OR IGNORE INTO media_tags (tag_id, media_id) VALUES (?, ?)' : 'DELETE FROM media_tags WHERE tag_id = ? AND media_id = ?',
          );
          const changed: number[] = [];
          for (const mid of mediaIds) if (stmt.run(tagId, mid).changes) changed.push(mid);
          syncMediaFtsBatch(db, changed);
        };

        switch (body.action) {
          case 'favorite':
            bulkUpdateMedia('is_favorite = 1');
            break;
          case 'unfavorite':
            bulkUpdateMedia('is_favorite = 0');
            break;
          case 'rate': {
            const rating = Math.round(Number(body.rating ?? 0));
            if (!Number.isFinite(rating) || rating < 0 || rating > 5) {
              throw Object.assign(new Error('评分必须在 0 到 5 之间'), { statusCode: 400 });
            }
            bulkUpdateMedia('rating = ?', rating);
            break;
          }
          case 'addToAlbum': {
            const albumId = parsePositiveId(body.albumId);
            if (!albumId) throw Object.assign(new Error('无效的目标相册 ID'), { statusCode: 400 });
            if (!db.prepare('SELECT id FROM albums WHERE id = ?').get(albumId)) {
              throw Object.assign(new Error('目标相册不存在'), { statusCode: 404 });
            }
            if (albumHasUnauthorizedMedia(db, [albumId], allowed, unlocked)) {
              throw Object.assign(new Error('无权修改包含其他未授权图库媒体的相册'), { statusCode: 403 });
            }
            const stmt = db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?, ?, ?)');
            for (const mid of mediaIds) stmt.run(albumId, mid, nowIso);
            db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(nowIso, albumId);
            break;
          }
          case 'removeFromAlbum': {
            const albumId = parsePositiveId(body.albumId);
            if (!albumId) throw Object.assign(new Error('无效的目标相册 ID'), { statusCode: 400 });
            if (body.requireAll === true && db.prepare(
              'SELECT count(*) n FROM album_media WHERE album_id=? AND media_id IN (SELECT value FROM json_each(?))',
            ).get(albumId, mediaIdsJson)?.n !== mediaIds.length) {
              throw Object.assign(new Error('相册内容已变化，未移出照片'), { statusCode: 409 });
            }
            if (albumHasUnauthorizedMedia(db, [albumId], allowed, unlocked)) {
              throw Object.assign(new Error('无权修改包含其他未授权图库媒体的相册'), { statusCode: 403 });
            }
            const stmt = db.prepare('DELETE FROM album_media WHERE album_id = ? AND media_id = ?');
            for (const mid of mediaIds) stmt.run(albumId, mid);
            break;
          }
          case 'addTag': {
            if (typeof body.tagPath !== 'string') throw Object.assign(new Error('标签名称必须为文本'), { statusCode: 400 });
            const tagPath = normalizeTagPath(body.tagPath);
            if (!tagPath) throw Object.assign(new Error('标签名称不能为空'), { statusCode: 400 });
            let tagRow = db.prepare('SELECT id FROM tags WHERE path = ?').get(tagPath) as { id: number | bigint } | undefined;
            if (!tagRow) {
              const ins = db.prepare('INSERT INTO tags (path, created_at) VALUES (?, ?)').run(tagPath, nowIso);
              tagRow = { id: ins.lastInsertRowid };
            }
            syncTagMutation(toNumber(tagRow.id), 'add');
            break;
          }
          case 'removeTag': {
            if (typeof body.tagPath !== 'string') throw Object.assign(new Error('标签名称必须为文本'), { statusCode: 400 });
            const tagPath = normalizeTagPath(body.tagPath);
            const tagRow = db.prepare('SELECT id FROM tags WHERE path = ?').get(tagPath) as { id: number | bigint } | undefined;
            if (tagRow) syncTagMutation(toNumber(tagRow.id), 'remove');
            break;
          }
          case 'markOrganized':
            bulkUpdateMedia('manual_organized = 1');
            break;
          case 'unmarkOrganized':
            bulkUpdateMedia('manual_organized = 0');
            break;
          case 'trash':
            break;
          default:
            throw Object.assign(new Error('不支持的批量操作'), { statusCode: 400 });
        }

        recomputeOrganizedFlag(db, trashUndo?.mediaIds ?? mediaIds);
      });
    } catch (err) {
      return sendRouteError(reply, err);
    }

    if (body.action === 'trash') {
      invalidateFolderTreeCache();
      ai?.removeMediaVectors(trashUndo?.mediaIds ?? []);
    }

    if (sessionStillCurrent && !sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化' });
    return { ok: true, affected, trashUndo: affected ? trashUndo : undefined, stats: getLibraryStats(db, allowed, readCurrentUnlocks(req)) };
  });

  const purgePlans = previewPlans();
  const purgeSelection = (req: FastifyRequest, reply: FastifyReply, target: PurgeRequest['mediaIds']) => {
    const unlocked = getUnlockedFolderKeys(req);
    const select = `SELECT m.id, m.library_id, l.root_path, l.root_identity, m.rel_path, m.live_photo_rel_path,
      m.file_size, m.live_photo_size, m.deleted_at, t.operation_id, t.detached, t.primary_hash, t.motion_hash
      FROM media m JOIN libraries l ON l.id = m.library_id LEFT JOIN trash_fingerprints t ON t.media_id=m.id`;
    let rows: Record<string, unknown>[];
    if (target === 'all_trashed') {
      const scope = buildPrivacySqlCondition(db, 'm', { kind: 'locked_only', unlockedKeys: unlocked });
      rows = db.prepare(`${select} WHERE m.deleted_at IS NOT NULL ${scope.clause ? 'AND ' + scope.clause : ''} ORDER BY m.id`)
        .all(...scope.params);
    } else if (Array.isArray(target) && target.length) {
      const ids = filterUnlockedMediaIds(db, parsePositiveIdArray(target), unlocked);
      if (!ids.length) {
        reply.code(403).send({ error: '所选文件位于已加密文件夹中或无效，请先解锁' });
        return;
      }
      rows = db.prepare(`${select} WHERE m.id IN (SELECT value FROM json_each(?)) ORDER BY m.id`).all(JSON.stringify(ids));
      if (rows.length !== target.length) {
        reply.code(409).send({ error: '选择已变化，请重新选择要清理的照片' });
        return;
      }
      if (rows.some(r => r.deleted_at === null)) {
        reply.code(400).send({ error: '只能彻底清理已在软件回收站中的项目，请先移入回收站' });
        return;
      }
    } else {
      reply.code(400).send({ error: '请指定要彻底清理的项目' });
      return;
    }
    // Hash in ID order so even a restore + new deletion of the same ID invalidates the preview.
    const digest = createHash('sha256').update(target === 'all_trashed' ? 'all' : 'selection');
    let bytes = 0;
    for (const row of rows) {
      digest.update(JSON.stringify(row));
      bytes += toNumber(row.file_size) + toNumber(row.live_photo_size ?? 0);
    }
    return { rows, bytes, fingerprint: digest.digest('hex') };
  };

  app.post<{ Body: Pick<PurgeRequest, 'mediaIds'> }>('/api/media/purge/preview', async (req, reply) => {
    const plan = purgeSelection(req, reply, req.body?.mediaIds);
    if (!plan) return;
    return { planId: purgePlans.issue(db, plan.fingerprint), count: plan.rows.length, bytes: plan.bytes };
  });

  app.post<{ Body: PurgeRequest }>('/api/media/purge', async (req, reply) => {
    const body = req.body;
    if (!body || body.confirm !== true) {
      return reply.code(400).send({ error: '必须经过二次确认才能彻底移入系统废纸篓' });
    }
    const plan = purgeSelection(req, reply, body.mediaIds);
    if (!plan) return;
    // Older clients can only submit explicit IDs. Never expand a stale "all" request.
    if ((body.mediaIds === 'all_trashed' || body.planId !== undefined) &&
        !purgePlans.consume(db, body.planId, plan.fingerprint)) {
      return reply.code(409).send({ error: '回收站内容已变化或预览已过期，请重新核对后再确认' });
    }
    const { rows } = plan;
    if (rows.length === 0) return { purgedCount: 0, freedBytes: 0, errors: [] };

    const involvedLibIds = Array.from(new Set(rows.map((r) => toNumber(r.library_id))));
    const allowedRoots = Array.from(new Set(rows.map((r) => String(r.root_path))));
    if (purgingIds.size || restoresInProgress) return reply.code(409).send({ error: '正在还原或清理文件，请稍后重试' });
    for (const row of rows) purgingIds.add(toNumber(row.id));
    try {
      const errors: string[] = [];
      type Part = { key: string; path: string; size: number; hash: string; revision: string; root: string; volume: unknown; mediaIds: number[] };
      const pending = new Map<number, Part[]>();
      const proof = db.prepare('SELECT * FROM trash_fingerprints WHERE media_id=?');
      for (const row of rows) {
        const id = toNumber(row.id);
        assertCurrentAccess(req, id, true);
        try {
          const snapshot = proof.get(id);
          if (snapshot?.detached) {
            pending.set(id, []);
            continue;
          }
          if (snapshot && Boolean(row.live_photo_rel_path) !== Boolean(snapshot.had_motion)) {
            throw new Error('实况配对发生变化，已保留文件');
          }
          const root = String(row.root_path);
          if (!rootAvailable(root, row.root_identity)) throw new Error('图库原磁盘未连接');
          const primaryAbs = resolveSafeMediaPath(root, String(row.rel_path));
          const motionAbs = row.live_photo_rel_path ? resolveSafeMediaPath(root, String(row.live_photo_rel_path)) : null;
          const primaryExists = fs.existsSync(primaryAbs);
          const motionExists = motionAbs ? fs.existsSync(motionAbs) : false;
          // If neither the primary file nor its Live Photo companion exists on this online volume,
          // purging only cleans the orphaned catalog row and never deletes any file on disk.
          if (!primaryExists && !motionExists) {
            pending.set(id, []);
            continue;
          }
          if (!snapshot || !snapshot.primary_hash || (snapshot.had_motion && !snapshot.motion_hash)) {
            throw new Error('缺少删除时的原件校验记录，请先还原、核对原件后再移入回收站');
          }
          const parts: Part[] = [];
          for (const [abs, exists, expected] of [
            [primaryAbs, primaryExists, snapshot.primary_hash] as const,
            ...(motionAbs ? [[motionAbs, motionExists, snapshot.motion_hash] as const] : []),
          ]) {
            if (!exists) continue;
            const canonical = await fsPromises.realpath(abs);
            const { stat, hash } = await fileIdentity(abs);
            if (hash !== expected) {
              db.prepare('UPDATE trash_fingerprints SET primary_stamp=NULL,motion_stamp=NULL WHERE media_id=?').run(id);
              throw new Error('原位置文件内容已改变，已保留文件，请重新扫描图库');
            }
            parts.push({ key: canonical, path: abs, size: Number(stat.size), hash, revision: fileRevision(stat), root, volume: row.root_identity, mediaIds: [id] });
          }
          pending.set(id, parts);
        } catch (err) {
          if (err instanceof UnsafePathError) throw err;
          errors.push(`${row.rel_path}: ${(err as Error).message}`);
        }
      }
      const hasKeeper = retainedFileLookup(db, new Set(pending.keys()));
      const files = new Map<string, Part>();
      for (const parts of pending.values()) {
        for (const part of parts) {
          if (hasKeeper(part.key)) continue;
          const existing = files.get(part.key);
          if (existing) existing.mediaIds.push(...part.mediaIds);
          else files.set(part.key, part);
        }
      }
      const result = await scanner.withWatchSuppressed(involvedLibIds, () =>
        moveFilesToOsTrash(Array.from(files.values(), (f) => f.path), allowedRoots, async (file) => {
          const part = files.get(await fsPromises.realpath(file));
          if (!part) throw new Error('文件身份已改变，已停止清理');
          for (const mid of part.mediaIds) assertCurrentAccess(req, mid, true);
          if (!rootAvailable(part.root, part.volume)) throw new Error('文件身份已改变，已停止清理');
          const st = await fsPromises.lstat(file, { bigint: true });
          const unchangedByRevision =
            st.isFile() && st.nlink === 1n && st.mtimeNs % 1_000_000n !== 0n && fileRevision(st) === part.revision;
          if (!unchangedByRevision && (await fileIdentity(file)).hash !== part.hash) {
            throw new Error('文件身份已改变，已停止清理');
          }
        }),
      );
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
        const deletedIds: number[] = [];
        withTransaction(db, () => {
          const selFaces = db.prepare('SELECT id FROM media_faces WHERE media_id = ?');
          const delMedia = db.prepare('DELETE FROM media WHERE id = ?');
          const delFts = db.prepare('DELETE FROM media_fts WHERE rowid = ?');
          for (const id of purgedIds) {
            assertCurrentAccess(req, id, true);
            const fids = (selFaces.all(id) as Array<{ id: number | bigint }>).map((r) => toNumber(r.id));
            if (fids.length > 0) faceIdsByMedia.set(id, fids);
            delFts.run(id);
            delMedia.run(id);
            deletedIds.push(id);
          }
          reconcilePeopleIntegrity(db);
        });
        ai?.removeMediaVectors(deletedIds);
        await Promise.all(deletedIds.map((id) => deleteCachedThumbs(cfg, id, faceIdsByMedia.get(id) ?? [])));
      }

      await cleanupEmptyDeletedFoldersAfterPurge(db, scanner, involvedLibIds);
      invalidateFolderTreeCache();

      if (sessionStillCurrent && !sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化' });
      return { purgedCount: purgedIds.length, freedBytes, errors };
    } catch (err) {
      return sendRouteError(reply, err);
    } finally {
      purgingIds.clear();
    }
  });

  // One compact response even for a large selection. The example is the first
  // item in the same chronological order used for per-photo increments below.
  app.post<{ Body: Pick<BatchDateRequest, 'mediaIds'> }>('/api/media/batch-date/preview', async (req, reply) => {
    const ids = req.body?.mediaIds;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0) ||
        new Set(ids).size !== ids.length) return reply.code(400).send({ error: '请检查所选项目' });
    const allowed = getAllowedLibraryIds(req);
    const unlocked = readCurrentUnlocks(req);
    const scoped = resolveScopedMediaIds(db, ids, allowed, unlocked, reply, {
      emptyForbiddenIfArrayNonEmpty: true,
      forbiddenError: '所选项目不在允许操作的图库范围内或位于已加密文件夹中',
    });
    if (!scoped) return;
    if (scoped.length !== ids.length) throw editSelectionChanged();
    const expectedEditPages: string[] = [];
    let sampleItem: MediaItem | undefined;
    for (const { rows } of editPages(db, ids, allowed, unlocked)) {
      expectedEditPages.push(editPageVersion(rows));
      for (const item of rows) {
        if (!sampleItem || item.takenAtTs < sampleItem.takenAtTs ||
            (item.takenAtTs === sampleItem.takenAtTs && item.id < sampleItem.id)) sampleItem = item;
      }
    }
    return { expectedEditPages, sampleItem };
  });

  app.post<{ Body: BatchDateRequest }>('/api/media/batch-date', async (req, reply) => {
    const body = req.body;
    if (!body || !Array.isArray(body.mediaIds) || body.mediaIds.length === 0) {
      return reply.code(400).send({ error: '请至少选择一张照片或视频' });
    }
    const mediaIds = resolveScopedMediaIds(db, body.mediaIds, getAllowedLibraryIds(req), getUnlockedFolderKeys(req), reply, {
      emptyForbiddenIfArrayNonEmpty: true,
      forbiddenError: '所选项目不在允许操作的图库范围内或位于已加密文件夹中',
    });
    if (!mediaIds) return;

    if (body.locationName != null && (typeof body.locationName !== 'string' || body.locationName.length > 256)) {
      return reply.code(400).send({ error: '请检查地点名称' });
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
      if (!Number.isFinite(offsetMin) || Math.abs(offsetMin) > 52560000) {
        return reply.code(400).send({ error: '无效的时间偏移量' });
      }
    }

    let baseSetDate: Date | null = null;
    if (mode === 'set') {
      if (typeof body.takenAt !== 'string' || !body.takenAt.trim()) return reply.code(400).send({ error: '请选择目标拍摄时间' });
      const d = new Date(body.takenAt);
      if (Number.isNaN(d.getTime())) return reply.code(400).send({ error: '无效的拍摄时间格式' });
      baseSetDate = d;
    }

    const incSec = Math.max(0, Math.min(86400, Number(body.incrementSeconds) || 0));
    const nowIso = new Date().toISOString();
    const mediaIdsJson = JSON.stringify(mediaIds);

    withTransaction(db, () => {
      assertEditSelection(db, body.mediaIds, mediaIds, body, getAllowedLibraryIds(req), readCurrentUnlocks(req));
      if (mode === 'offset' || (mode === 'set' && baseSetDate)) {
        const rows = db
          .prepare('SELECT id, taken_at_ts FROM media WHERE id IN (SELECT value FROM json_each(?)) ORDER BY taken_at_ts ASC, id ASC')
          .all(mediaIdsJson) as Array<{ id: number | bigint; taken_at_ts: number | bigint }>;
        const upd = db.prepare(
          `UPDATE media SET taken_at = ?, taken_at_ts = ?, month_bucket = ?, day_bucket = ?, time_source = 'manual', updated_at = ? WHERE id = ?`,
        );
        const deltaMs = mode === 'offset' ? Math.round(Number(body.offsetMinutes) * 60_000) : 0;
        const baseTs = baseSetDate?.getTime() ?? 0;
        rows.forEach((r, idx) => {
          const b = manualDateBuckets(new Date(mode === 'offset' ? toNumber(r.taken_at_ts) + deltaMs : baseTs + idx * incSec * 1000));
          upd.run(b.takenAt, b.takenAtTs, b.monthBucket, b.dayBucket, nowIso, toNumber(r.id));
        });
      }

      const historical = historicalDateUpdate(body, mode === 'set');
      if (historical.sets.length) {
        db.prepare(`UPDATE media SET ${historical.sets.join(', ')}, updated_at=? WHERE id IN (SELECT value FROM json_each(?))`).run(
          ...historical.params,
          nowIso,
          mediaIdsJson,
        );
      }
      if (body.locationName !== undefined) {
        const loc = body.locationName === null ? null : String(body.locationName).trim() || null;
        const changed = (
          db
            .prepare('SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND location_name IS NOT ?')
            .all(mediaIdsJson, loc) as Array<{ id: number | bigint }>
        ).map((r) => toNumber(r.id));
        db.prepare('UPDATE media SET location_name = ?, manual_location = 1, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))').run(
          loc,
          nowIso,
          mediaIdsJson,
        );
        syncMediaFtsBatch(db, changed);
      }
    });

    return { ok: true, affected: mediaIds.length };
  });

  const inFlightMediaTransforms = new Set<number>();

  const loadEditablePhoto = (
    req: FastifyRequest,
    reply: FastifyReply,
    opts: { deletedMsg: string; nonPhotoMsg: string; missingMsg: string; disallowLiveMsg?: string },
  ) => {
    const resolved = resolveOnlineInfo(req, reply);
    if (!resolved) return null;
    const { id, allowed, info } = resolved;
    if (info.deletedAt !== null) {
      reply.code(409).send({ error: opts.deletedMsg });
      return null;
    }
    if (info.mediaType !== 'photo') {
      reply.code(400).send({ error: opts.nonPhotoMsg });
      return null;
    }
    if (opts.disallowLiveMsg && info.livePhotoRelPath) {
      reply.code(409).send({ error: opts.disallowLiveMsg });
      return null;
    }
    if (inFlightMediaTransforms.has(id)) {
      reply.code(409).send({ error: '该照片正在处理中，请稍候' });
      return null;
    }

    let absPath: string;
    try {
      absPath = resolveSafeMediaPath(info.rootPath, info.relPath);
    } catch (err) {
      if (err instanceof UnsafePathError) {
        reply.code(403).send({ error: err.message });
        return null;
      }
      throw err;
    }
    if (!fs.existsSync(absPath)) {
      reply.code(404).send({ error: opts.missingMsg });
      return null;
    }
    return { id, allowed, info, absPath };
  };

  const indexedEditHash = async (info: OnlineMediaInfo) => {
    const row = db.prepare(`SELECT m.*,l.root_path,l.root_identity FROM media m JOIN libraries l ON l.id=m.library_id
      WHERE m.id=? AND m.library_id=? AND m.rel_path=? AND m.deleted_at IS NULL`).get(info.id, info.libraryId, info.relPath);
    const hash = row && row.root_path === info.rootPath && await indexedSourceHash(row);
    if (!hash) throw Object.assign(new Error('原片内容已变化，请重新扫描'), { statusCode: 409 });
    return hash;
  };

  const runInPlacePhotoEdit = async <T>(
    req: FastifyRequest,
    reply: FastifyReply,
    id: number,
    info: OnlineMediaInfo,
    stagingTargets: string[],
    fn: () => Promise<T>,
  ) => {
    const releases = stagingTargets.map((target) => acquireActiveStagingPath(target));
    inFlightMediaTransforms.add(id);
    try {
      const result = await scanner.withWatchSuppressed([info.libraryId], async () => {
        assertCurrentAccess(req, id);
        return await fn();
      });
      assertCurrentAccess(req, id);
      return result;
    } catch (err) {
      return sendRouteError(reply, err);
    } finally {
      inFlightMediaTransforms.delete(id);
      for (let i = releases.length - 1; i >= 0; i--) releases[i]();
    }
  };

  app.post<{ Params: { id: string }; Body: { angle?: number } }>('/api/media/:id/rotate', async (req, reply) => {
    const target = loadEditablePhoto(req, reply, {
      deletedMsg: '请先将照片从回收站还原后再执行旋转',
      nonPhotoMsg: '仅支持旋转照片文件',
      missingMsg: '原文件不存在',
      disallowLiveMsg: '实况照片需保留静态与视频的配对方向，暂不支持原地旋转（可在裁剪面板选择「另存为新照片」）',
    });
    if (!target) return;
    const angle = Number(req.body?.angle ?? 90);
    if (angle !== 90 && angle !== 180 && angle !== 270) {
      return reply.code(400).send({ error: '旋转角度必须为 90、180 或 270' });
    }
    const { id, allowed, info, absPath } = target;
    return await runInPlacePhotoEdit(req, reply, id, info, [path.dirname(absPath)], async () => {
      const rot = await rotatePhotoFile(absPath, info.ext, angle as 90 | 180 | 270, await indexedEditHash(info));
      rememberEditedOriginal(db, id, info.libraryId, info.rootPath, info.relPath, rot);
      await refreshEditedPhotoIndex(db, cfg, { media: info, absPath, edit: { ...rot, orientation: 1, fullHash: rot.outputHash }, faceTransform: { rotate: angle } }, ai);
      return { media: getMediaDetail(db, id, allowed, readCurrentUnlocks(req))!, originalBackup: rot.originalBackup, rotatedAngle: angle };
    });
  });

  app.post<{ Params: { id: string }; Body: PhotoTransformRequest }>('/api/media/:id/transform', async (req, reply) => {
    const body = req.body ?? {};
    const rotate = Number(body.rotate ?? 0);
    if (rotate !== 0 && rotate !== 90 && rotate !== 180 && rotate !== 270) {
      return reply.code(400).send({ error: '旋转角度必须为 0、90、180 或 270' });
    }
    const flipH = body.flipH === true;
    const flipV = body.flipV === true;
    const crop = normalizeCropRect(body.crop);
    if (rotate === 0 && !flipH && !flipV && !crop) {
      return reply.code(400).send({ error: '请先选择裁剪区域、旋转或翻转调整' });
    }

    const saveMode: 'replace' | 'copy' = body.saveMode === 'copy' ? 'copy' : 'replace';
    const target = loadEditablePhoto(req, reply, {
      deletedMsg: '请先从回收站还原该照片后再编辑',
      nonPhotoMsg: '仅支持对照片执行裁剪与翻转',
      missingMsg: '原文件不存在',
      disallowLiveMsg: saveMode === 'replace' ? '实况照片原地改写会破坏动态视频配对，请选择「另存为新照片」保存裁剪结果' : undefined,
    });
    if (!target) return;
    const { id, allowed, info, absPath } = target;
    const transformOpts = { rotate: rotate as 0 | 90 | 180 | 270, flipH, flipV, crop };

    if (saveMode === 'replace') {
      return await runInPlacePhotoEdit(req, reply, id, info, [path.dirname(absPath)], async () => {
        const edited = await transformPhotoFile(absPath, info.ext, transformOpts, await indexedEditHash(info));
        rememberEditedOriginal(db, id, info.libraryId, info.rootPath, info.relPath, edited);
        await refreshEditedPhotoIndex(
          db, cfg,
          { media: info, absPath, edit: { ...edited, orientation: 1, fullHash: edited.outputHash }, faceTransform: transformOpts },
          ai,
        );
        return { ok: true, saveMode: 'replace' as const, originalBackup: edited.originalBackup, media: getMediaDetail(db, id, allowed, readCurrentUnlocks(req))! };
      });
    }

    inFlightMediaTransforms.add(id);
    try {
      const rowFull = db.prepare('SELECT * FROM media WHERE id = ?').get(id) as Record<string, unknown>;
      const folderPath = String(rowFull.folder_path ?? '');
      if (getBlockingLockForFolder(db, info.libraryId, folderPath, getUnlockedFolderKeys(req))) {
        return reply.code(403).send({ error: '所在文件夹已加密锁定，请先解锁后再另存副本', folderLocked: true });
      }

      const rendered = await renderTransformedPhotoCopyBuffer(cfg, absPath, info.ext, transformOpts, {
        libraryRoot: info.rootPath,
        expectedHash: await indexedEditHash(info),
        checkAccess: () => assertCurrentAccess(req, id),
      });
      const tmpStageDir = await fsPromises.mkdtemp(path.join(cfg.tmpDir, 'transform-copy-'));
      const desiredName = `${path.parse(info.filename).name}_edited.${rendered.outExt}`;
      const tmpSourceFile = path.join(tmpStageDir, desiredName);
      try {
        await fsPromises.writeFile(tmpSourceFile, rendered.buffer);
        const destDir = path.dirname(absPath);
        const reserved = retainedFileLookup(db, new Set());
        const copyResult = await scanner.withWatchSuppressed([info.libraryId], async () =>
          transferMediaFiles(
            tmpSourceFile, null, destDir, desiredName, 'copy',
            async (finalFilename, _liveName, verifiedHashes) => {
              const destAbs = path.join(destDir, finalFilename);
              const destStat = await fsPromises.stat(destAbs, { bigint: true });
              const destFileSize = Number(destStat.size);
              const destMtimeMs = Math.round(fileMtimeMs(destStat));
              const destFileKey = `${destStat.dev}:${destStat.ino}`;
              const destRevision = fileRevision(destStat);
              const nextRelPath = folderPath ? `${folderPath}/${finalFilename}` : finalFilename;
              const [quickHash, resolvedFullHash] = await Promise.all([
                computeQuickHash(destAbs, destFileSize),
                verifiedHashes[0] ? Promise.resolve(verifiedHashes[0]) : computeFullHash(destAbs),
              ]);
              const nowIso = new Date().toISOString();

              assertCurrentAccess(req, id);
              let createdId = 0;
              withTransaction(db, () => {
                createdId = cloneMediaRow(
                  db,
                  rowFull,
                  {
                    libraryId: info.libraryId,
                    relPath: nextRelPath,
                    folderPath,
                    filename: finalFilename,
                    ext: rendered.outExt,
                    mediaType: 'photo',
                    mimeType: rendered.mimeType,
                    fileSize: destFileSize,
                    mtimeMs: destMtimeMs,
                    quickHash,
                    fullHash: resolvedFullHash,
                    indexedFileKey: destFileKey,
                    indexedFileRevision: destRevision,
                    phash: null,
                    width: rendered.width,
                    height: rendered.height,
                    orientation: 1,
                    durationMs: null,
                    livePhotoRelPath: null,
                    livePhotoSize: null,
                    videoCodec: null,
                    audioCodec: null,
                    liveSplit: 0,
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                  { copyTagsFromId: id },
                );
                clearDeletedFoldersForActiveWrite(db, info.libraryId, folderPath);
                recomputeOrganizedFlag(db, [createdId]);
                syncMediaFts(db, createdId);
              });
              return createdId;
            },
            reserved,
          ),
        );

        invalidateFolderTreeCache(info.rootPath);
        assertCurrentAccess(req, id);
        assertCurrentAccess(req, copyResult);
        return { ok: true, saveMode: 'copy' as const, createdMediaId: copyResult, media: getMediaDetail(db, copyResult, allowed, readCurrentUnlocks(req))! };
      } finally {
        await fsPromises.rm(tmpStageDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch (err) {
      return sendRouteError(reply, err);
    } finally {
      inFlightMediaTransforms.delete(id);
    }
  });

  app.post<{ Params: { id: string } }>('/api/media/:id/revert-original', async (req, reply) => {
    const target = loadEditablePhoto(req, reply, {
      deletedMsg: '请先从回收站还原该照片后再恢复原图',
      nonPhotoMsg: '仅支持对照片恢复原图备份',
      missingMsg: '当前照片文件不存在',
    });
    if (!target) return;
    const { id, allowed, info, absPath } = target;

    const original = resolveEditOriginal(db, id, info.rootPath, info.relPath);
    if (!original) return reply.code(404).send({ error: '没有可验证归属的原片备份' });
    if (
      original.sourceLibraryId !== null &&
      ((allowed !== null && !allowed.includes(original.sourceLibraryId)) ||
        original.sourceFolderPath === null ||
        getBlockingLockForFolder(db, original.sourceLibraryId, original.sourceFolderPath, getUnlockedFolderKeys(req)))
    ) {
      return reply.code(403).send({ error: '原片备份位于无权访问或未解锁的文件夹' });
    }
    return await runInPlacePhotoEdit(req, reply, id, info, [path.dirname(absPath), original.backupFile], async () => {
      if (
        original.sourceLibraryId !== null &&
        ((allowed !== null && !allowed.includes(original.sourceLibraryId)) ||
          original.sourceFolderPath === null ||
          getBlockingLockForFolder(db, original.sourceLibraryId, original.sourceFolderPath, readCurrentUnlocks(req)))
      ) {
        throw Object.assign(new Error('原片备份位于无权访问或未解锁的文件夹'), { statusCode: 403 });
      }
      const prevEditRow = db.prepare('SELECT backup_library_id, backup_rel_path FROM edit_originals WHERE media_id = ?').get(id) as
        | { backup_library_id: number | bigint; backup_rel_path: string }
        | undefined;
      const rev = await revertPhotoToOriginal(absPath, info.ext, original);
      const markSuperseded = (libId: number, libRoot: string, relDir: string) => {
        const cleanDir = relDir.split(path.sep).join('/').replace(/^\/+|\/+$/g, '');
        if (!cleanDir) return;
        const st = fs.lstatSync(path.join(libRoot, cleanDir), { bigint: true, throwIfNoEntry: false });
        if (st?.isDirectory()) {
          db.prepare('INSERT OR REPLACE INTO superseded_edits VALUES (?, ?, ?)').run(libId, cleanDir, fileRevision(st));
        }
      };
      if (prevEditRow) {
        const bLibId = toNumber(prevEditRow.backup_library_id);
        const bLibRow = db.prepare('SELECT root_path FROM libraries WHERE id = ?').get(bLibId) as { root_path: string } | undefined;
        if (bLibRow) markSuperseded(bLibId, bLibRow.root_path, path.posix.dirname(String(prevEditRow.backup_rel_path)));
      }
      if (rev.displacedRelDir) {
        const parentRel = path.posix.dirname(info.relPath);
        const displacedFromRoot = parentRel === '.' ? rev.displacedRelDir : path.posix.join(parentRel, rev.displacedRelDir);
        markSuperseded(info.libraryId, info.rootPath, displacedFromRoot);
      }
      await refreshEditedPhotoIndex(db, cfg, { media: info, absPath, edit: { ...rev, fullHash: original.originalHash } }, ai);
      return { ok: true, media: getMediaDetail(db, id, allowed, readCurrentUnlocks(req))! };
    });
  });
}

export function normalizeTagPath(raw: string): string {
  return raw.trim().replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}
