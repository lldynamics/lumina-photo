import { debugFallback } from '../services/logger.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { liveMotionMime } from '../media/formats.js';
import { mapWithConcurrency } from '../media/libraryWalk.js';
import fsPromises, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { toNumber } from '../db/connection.js';
import { getOnlineMediaFilePaths } from '../db/queries.js';
import { getAllowedLibraryIds, signQueryReadUrl } from './auth.js';
import {
  isTruthyQueryFlag,
  parseCsvPositiveIds,
  resolveOnlineMediaFile,
  sendCheckedFileStream,
  serveLivePhotoBundle,
  serveMediaThumbnail,
  serveVideoOrLiveStream,
  touchIfStale,
} from './routeUtils.js';
import { getFolderPrivacyState, getUnlockedFolderKeys, listFolderPrivacyRules } from '../media/folderPrivacy.js';
import { getSmallThumbPath } from '../media/imagePipeline.js';
import {
  ensureVideoHoverPreview,
  getVideoHoverPreviewPath,
  HLS_SEGMENT_FILENAME_RE,
  parseVideoTranscodeQuality,
  serveHlsMasterPlaylist,
  serveHlsPlaylist,
  serveHlsSegment,
  streamVideoRange,
} from '../media/videoPipeline.js';
import { diskSpace, DISK_MESSAGE } from '../services/diskSpace.js';
import { encodeThumbBatchBinary } from '../timelineBinary.js';
import type { ThumbBatchEntryMeta } from '../types.js';

import type { MediaContext } from './mediaAccess.js';

export function registerMediaDelivery(app: FastifyInstance, context: MediaContext): void {
  const {
    cfg, db, mediaAccessStillCurrent, filterStillAccessibleMediaIds,
    readCurrentUnlocks, assertCurrentAccess, resolveMediaRequest, resolveOnlineInfo,
  } = context;

  const selectBatchThumbsStmt = db.prepare(`
    SELECT m.id, m.library_id, m.folder_path, l.root_path, l.root_identity, m.mtime_ms, m.thumb_ready, m.deleted_at
    FROM media m JOIN libraries l ON l.id = m.library_id
    WHERE m.id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM trash_fingerprints t WHERE t.media_id = m.id AND t.detached = 1)
  `);

  app.get<{ Querystring: { ids?: string } }>('/api/media/thumbs/sm-batch', { config: { minRole: 'viewer' } }, async (req, reply) => {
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
    const rules = listFolderPrivacyRules(db);
    let containsPrivate = false;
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
      if (info.deletedAt !== null || (Array.isArray(allowed) && !allowed.includes(libraryId))) continue;
      const privacy = getFolderPrivacyState(rules, libraryId, String(r.folder_path ?? ''), unlocked);
      if (privacy.blockingLock) continue;
      containsPrivate ||= privacy.effectiveExcluded;
      rowById.set(id, info);
    }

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

    const readResults = await mapWithConcurrency(
      requestedIds,
      12,
      async (id): Promise<{ id: number; mtimeMs: number; status: ThumbBatchEntryMeta['status']; buf: Uint8Array | null }> => {
        const info = rowById.get(id);
        if (!info) {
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
          const buf = Buffer.allocUnsafe(st.size);
          let offset = 0;
          while (offset < st.size) {
            const { bytesRead } = await fh.read(buf, offset, st.size - offset, offset);
            if (bytesRead <= 0) break;
            offset += bytesRead;
          }
          if (offset !== st.size) {
            return { id, mtimeMs: info.mtimeMs, status: 'pending', buf: null };
          }
          return { id, mtimeMs: info.mtimeMs, status: 'ok', buf };
        } catch {
          return { id, mtimeMs: info.mtimeMs, status: 'pending', buf: null };
        } finally {
          await fh?.close().catch(() => debugFallback('media.closeMedia'));
        }
      },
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

    const canPersist = !containsPrivate && !unlocked.size && !readCurrentUnlocks(req).size;
    reply.header('X-Lumina-Persist-Allowed', canPersist ? '1' : '0');
    if (!canPersist) reply.header('Cache-Control', 'private, no-store');
    const encoded = encodeThumbBatchBinary(entries, payloads);
    return reply.code(200).type('application/octet-stream').send(Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength));
  });

  for (const size of ['sm', 'lg'] as const) {
    app.get<{ Params: { id: string } }>(`/api/media/:id/thumb/${size}`, { config: { minRole: 'viewer' } }, async (req, reply) => {
      const access = resolveMediaRequest(req, reply);
      if (!access) return;
      const { id, allowed, check } = access;
      const allowDeleted = check.deletedAt !== null;
      return await serveMediaThumbnail(req, reply, {
        cfg,
        id,
        size,
        cacheControl: access.canPersist ? 'private, no-cache' : 'private, no-store',
        enableEtag: access.canPersist,
        ...(size === 'sm'
          ? { needsSmRegen: !check.thumbReady && rootAvailable(check.rootPath, check.rootIdentity), dbForSmUpdate: db }
          : { mtimeMs: check.mtimeMs }),
        resolveSource: () => getOnlineMediaFilePaths(db, id, allowed),
        checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
      });
    });
  }

  app.get<{ Params: { id: string }; Querystring: { download?: string } }>('/api/media/:id/original', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const resolved = resolveOnlineInfo(req, reply);
    if (!resolved) return;
    const { id, info } = resolved;
    const allowDeleted = info.deletedAt !== null;
    const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '原文件不存在');
    if (!absPath) return;
    return await sendCheckedFileStream(reply, absPath, {
      contentType: info.mimeType,
      libraryRoot: info.rootPath,
      cacheControl: resolved.canPersist ? 'private, no-cache' : 'private, no-store',
      downloadFilename: isTruthyQueryFlag(req.query.download) ? info.filename : undefined,
      checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
    });
  });

  app.get<{ Params: { id: string }; Querystring: { transcode?: string; start?: string; quality?: string } }>('/api/media/:id/video', { config: { minRole: 'viewer' } }, async (req, reply) => {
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
      cacheControl: resolved.canPersist ? 'private, no-cache' : 'private, no-store',
      libraryRoot: info.rootPath,
      transcode: isTruthyQueryFlag(req.query.transcode),
      quality: parseVideoTranscodeQuality(req.query.quality),
      startSec: req.query.start ? Number(req.query.start) : undefined,
      checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
    });
  });

  app.get<{ Params: { id: string }; Querystring: { access?: string } }>('/api/media/:id/hls/master.m3u8', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const resolved = resolveOnlineInfo(req, reply);
    if (!resolved) return;
    const { id, info } = resolved;
    if (info.mediaType !== 'video') return reply.code(400).send({ error: '仅视频支持 HLS 播放' });
    const allowDeleted = info.deletedAt !== null;
    const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '视频文件不存在');
    if (!absPath) return;
    return await serveHlsMasterPlaylist(req, reply, {
      filePath: absPath,
      durationMs: info.durationMs,
      libraryRoot: info.rootPath,
      checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
      formatVariantUri: (q) => {
        const params = new URLSearchParams({ quality: q });
        if (req.query.access) params.set('access', String(req.query.access));
        const sig = signQueryReadUrl(req, `/api/media/${id}/hls/index.m3u8`, params);
        if (sig) params.set('lumina_sig', sig);
        return `index.m3u8?${params.toString()}`;
      },
    });
  });

  app.get<{ Params: { id: string }; Querystring: { quality?: string; access?: string } }>('/api/media/:id/hls/index.m3u8', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const resolved = resolveOnlineInfo(req, reply);
    if (!resolved) return;
    const { id, info } = resolved;
    if (info.mediaType !== 'video') return reply.code(400).send({ error: '仅视频支持 HLS 播放' });
    const allowDeleted = info.deletedAt !== null;
    const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '视频文件不存在');
    if (!absPath) return;
    return await serveHlsPlaylist(req, reply, {
      cfg,
      filePath: absPath,
      durationMs: info.durationMs,
      quality: parseVideoTranscodeQuality(req.query.quality),
      libraryRoot: info.rootPath,
      checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
      formatSegmentUri: (segName, q) => {
        const params = new URLSearchParams({ quality: q });
        if (req.query.access) params.set('access', String(req.query.access));
        const sig = signQueryReadUrl(req, `/api/media/${id}/hls/${segName}`, params);
        if (sig) params.set('lumina_sig', sig);
        return `${segName}?${params.toString()}`;
      },
    });
  });

  app.get<{ Params: { id: string; segment: string }; Querystring: { quality?: string } }>(
    '/api/media/:id/hls/:segment',
    { config: { minRole: 'viewer' } }, async (req, reply) => {
      const match = HLS_SEGMENT_FILENAME_RE.exec(req.params.segment);
      if (!match) return reply.code(400).send({ error: '无效的 HLS 分片名称' });
      const segmentIndex = Number(match[1]);
      const resolved = resolveOnlineInfo(req, reply);
      if (!resolved) return;
      const { id, info } = resolved;
      if (info.mediaType !== 'video') return reply.code(400).send({ error: '仅视频支持 HLS 播放' });
      const allowDeleted = info.deletedAt !== null;
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '视频文件不存在');
      if (!absPath) return;
      return await serveHlsSegment(req, reply, {
        cfg,
        filePath: absPath,
        durationMs: info.durationMs,
        segmentIndex,
        quality: parseVideoTranscodeQuality(req.query.quality),
        libraryRoot: info.rootPath,
        checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
      });
    },
  );

  app.get<{ Params: { id: string } }>('/api/media/:id/video-preview', { config: { minRole: 'viewer' } }, async (req, reply) => {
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
      touchIfStale(previewPath, cachedStat.mtimeMs);
    }
    return streamVideoRange(req, reply, previewPath, 'video/mp4', access.canPersist ? 'private, no-cache' : 'private, no-store',
      undefined, () => assertCurrentAccess(req, id, allowDeleted));
  });

  app.get<{ Params: { id: string }; Querystring: { download?: string; transcode?: string } }>(
    '/api/media/:id/live-video',
    { config: { minRole: 'viewer' } }, async (req, reply) => {
      const resolved = resolveOnlineInfo(req, reply, '该照片没有关联实况视频');
      if (!resolved) return;
      const { id, info } = resolved;
      const allowDeleted = info.deletedAt !== null;
      const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.livePhotoRelPath!, '实况视频文件不存在');
      if (!absPath) return;
      return await serveVideoOrLiveStream(req, reply, {
        cfg,
        filePath: absPath,
        mimeType: liveMotionMime(absPath),
        cacheControl: resolved.canPersist ? 'private, no-cache' : 'private, no-store',
        libraryRoot: info.rootPath,
        transcode: isTruthyQueryFlag(req.query.transcode),
        downloadFilename: isTruthyQueryFlag(req.query.download) ? path.basename(info.livePhotoRelPath!) : undefined,
        checkAccess: () => assertCurrentAccess(req, id, allowDeleted),
      });
    },
  );

  app.get<{ Params: { id: string } }>('/api/media/:id/live-bundle', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const resolved = resolveOnlineInfo(req, reply, '该照片不是实况照片或缺少关联视频');
    if (!resolved) return;
    const allowDeleted = resolved.info.deletedAt !== null;
    return await serveLivePhotoBundle(reply, {
      id: resolved.id,
      info: resolved.info,
      checkAccess: () => assertCurrentAccess(req, resolved.id, allowDeleted),
    });
  });
}
