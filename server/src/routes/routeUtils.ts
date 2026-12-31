import { debugFallback } from '../services/logger.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { diskSpace, DISK_MESSAGE, isDiskFull } from '../services/diskSpace.js';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ZipArchive } from 'archiver';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { toNumber } from '../db/connection.js';
import { getOnlineMediaFilePaths } from '../db/queries.js';
export { hasUnauthorizedLinkedMedia } from '../db/queries.js';
import { FolderOperationError } from '../media/folderPath.js';
import {
  filterUnlockedMediaIds,
  FOLDER_UNLOCK_COOKIE_NAME,
  FOLDER_UNLOCK_TTL_SEC,
  FolderPrivacyUnavailableError,
} from '../media/folderPrivacy.js';
import {
  ensureLargePreview,
  generateSmallThumbAndHash,
  getLargeThumbPath,
  getSmallThumbPath,
} from '../media/imagePipeline.js';
import {
  openCheckedReadFile,
  resolveSafeMediaPathAsync,
  UnsafePathError,
} from '../media/osTrash.js';
import { sendAccessGuardedStream, streamTranscodedVideo, streamVideoRange, type VideoTranscodeQuality } from '../media/videoPipeline.js';
import { appendZipBuffer, appendZipFile, ZipEntryNames } from '../media/zipEntries.js';
import { SECURITY_RESPONSE_HEADERS } from '../services/cryptoAuth.js';

export type OnlineMediaInfo = NonNullable<ReturnType<typeof getOnlineMediaFilePaths>>;

export function parsePositiveId(raw: unknown): number | null {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function requirePositiveId(raw: unknown, reply: FastifyReply, errorMsg: string): number | null {
  const id = parsePositiveId(raw);
  if (!id) {
    reply.code(400).send({ error: errorMsg });
    return null;
  }
  return id;
}

export function parsePositiveIdArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const x of raw) {
    const n = parsePositiveId(x);
    if (n !== null && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

export function parseCsvPositiveIds(
  raw: unknown,
  maxCount: number,
  reply: FastifyReply,
  msgs: { empty: string; tooMany: string; invalid: string },
): number[] | null {
  if (raw === undefined) {
    reply.code(400).send({ error: msgs.empty });
    return null;
  }
  if (typeof raw !== 'string') {
    reply.code(400).send({ error: msgs.invalid });
    return null;
  }
  const rawIds = raw.trim();
  if (!rawIds) {
    reply.code(400).send({ error: msgs.empty });
    return null;
  }
  const parts = rawIds.split(',');
  if (parts.length > maxCount) {
    reply.code(400).send({ error: msgs.tooMany });
    return null;
  }
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const part of parts) {
    const trimmed = part.trim();
    if (!/^\d+$/.test(trimmed)) {
      reply.code(400).send({ error: msgs.invalid });
      return null;
    }
    const id = Number(trimmed);
    if (!Number.isSafeInteger(id) || id <= 0) {
      reply.code(400).send({ error: msgs.invalid });
      return null;
    }
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function isTruthyQueryFlag(val: unknown): boolean {
  return val === '1' || val === 'true';
}

export function safeZipFilename(raw: string | null | undefined, fallback: string): string {
  return `${(raw ?? '').replace(/[^\w\u4e00-\u9fa5-]+/g, '_') || fallback}.zip`;
}

export async function isRegularFileAsync(filePath: string): Promise<boolean> {
  try {
    return (await fsPromises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export function sendRouteError(
  reply: FastifyReply,
  err: unknown,
  fallbackMessage = '操作失败',
): FastifyReply {
  if (isDiskFull(err)) throw err; // The application error handler also pauses background writes.
  if (err instanceof FolderOperationError || err instanceof FolderPrivacyUnavailableError) {
    return reply.code(err.statusCode).send({ error: err.message });
  }
  const statusCode = (err as { statusCode?: number } | null)?.statusCode ?? 500;
  if (statusCode >= 500) {
    reply.log.error({ err }, 'Route failed');
    return reply.code(statusCode).send({ error: statusCode === 507 ? DISK_MESSAGE : fallbackMessage });
  }
  const message = err instanceof Error && err.message ? err.message : fallbackMessage;
  return reply.code(statusCode).send({ error: message });
}

export function filterIdsToAllowedLibraries(
  db: DatabaseSync,
  mediaIds: number[],
  allowedLibraryIds: number[] | null,
  opts?: { activeOnly?: boolean },
): number[] {
  if (mediaIds.length === 0) return [];
  if (Array.isArray(allowedLibraryIds) && allowedLibraryIds.length === 0) return [];
  const activeCond = opts?.activeOnly ? ' AND deleted_at IS NULL' : '';
  const rows = Array.isArray(allowedLibraryIds)
    ? (db
        .prepare(
          `SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND library_id IN (SELECT value FROM json_each(?))${activeCond}`,
        )
        .all(JSON.stringify(mediaIds), JSON.stringify(allowedLibraryIds)) as Array<{ id: number | bigint }>)
    : (db
        .prepare(`SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?))${activeCond}`)
        .all(JSON.stringify(mediaIds)) as Array<{ id: number | bigint }>);
  return rows.map((r) => toNumber(r.id));
}

export function resolveScopedMediaIds(
  db: DatabaseSync,
  rawInput: unknown,
  allowed: number[] | null,
  unlocked: ReadonlySet<string>,
  reply: FastifyReply,
  opts: {
    emptyError?: string;
    emptyForbiddenIfArrayNonEmpty?: boolean;
    lockedError?: string;
    forbiddenError: string;
  },
): number[] | null {
  const rawIds = parsePositiveIdArray(rawInput);
  if (rawIds.length === 0) {
    if (opts.emptyError) {
      reply.code(400).send({ error: opts.emptyError });
      return null;
    }
    if (opts.emptyForbiddenIfArrayNonEmpty && Array.isArray(rawInput) && rawInput.length > 0) {
      reply.code(403).send({ error: opts.forbiddenError });
      return null;
    }
    return [];
  }
  const scoped = filterIdsToAllowedLibraries(db, rawIds, allowed);
  const mediaIds = filterUnlockedMediaIds(db, scoped, unlocked);
  if (scoped.length && mediaIds.length === 0 && opts.lockedError) {
    reply.code(403).send({ error: opts.lockedError, folderLocked: true });
    return null;
  }
  if (mediaIds.length === 0) {
    reply.code(403).send({ error: opts.forbiddenError });
    return null;
  }
  return mediaIds;
}

export function writeFolderUnlockCookie(
  reply: FastifyReply,
  secure: boolean,
  cookieVal: string | null,
): void {
  const base = { path: '/', httpOnly: true, sameSite: 'lax' as const, secure };
  if (!cookieVal) {
    reply.clearCookie(FOLDER_UNLOCK_COOKIE_NAME, base);
    return;
  }
  reply.setCookie(FOLDER_UNLOCK_COOKIE_NAME, cookieVal, { ...base, maxAge: FOLDER_UNLOCK_TTL_SEC });
}

export function touchIfStale(filePath: string, mtimeMs: number, thresholdMs = 10 * 60_000): void {
  if (Date.now() - mtimeMs <= thresholdMs) return;
  const now = new Date();
  fsPromises.utimes(filePath, now, now).catch(() => debugFallback('routeUtils.touchCache'));
}

export async function resolveOnlineMediaFile(
  reply: FastifyReply,
  rootPath: string,
  relPath: string,
  missingMessage: string,
): Promise<string | null> {
  let absPath: string;
  try {
    absPath = await resolveSafeMediaPathAsync(rootPath, relPath);
  } catch (err) {
    if (err instanceof UnsafePathError) {
      reply.code(403).send({ error: err.message });
      return null;
    }
    throw err;
  }
  if (!(await isRegularFileAsync(absPath))) {
    reply.code(404).send({ error: missingMessage });
    return null;
  }
  return absPath;
}

export async function sendCheckedFileStream(
  reply: FastifyReply,
  filePath: string,
  opts: {
    contentType: string;
    libraryRoot?: string;
    cacheControl?: string;
    downloadFilename?: string;
    checkAccess: () => void;
  },
) {
  const { handle, stat } = await openCheckedReadFile(filePath, opts.libraryRoot);
  try {
    opts.checkAccess();
  } catch (err) {
    await handle.close();
    throw err;
  }
  reply
    .code(200)
    .header('Content-Type', opts.contentType)
    .header('Content-Length', Number(stat.size));
  if (opts.cacheControl) reply.header('Cache-Control', opts.cacheControl);
  if (opts.downloadFilename) {
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(opts.downloadFilename)}`);
  }
  return sendAccessGuardedStream(reply, handle.createReadStream(), opts.checkAccess);
}

export async function serveMediaThumbnail(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: {
    cfg: AppConfig;
    id: number;
    size: 'sm' | 'lg';
    cacheControl: string;
    enableEtag: boolean;
    mtimeMs?: number;
    needsSmRegen?: boolean;
    requireOnlineOriginal?: boolean;
    dbForSmUpdate?: DatabaseSync;
    resolveSource: () => ReturnType<typeof getOnlineMediaFilePaths>;
    checkAccess: () => void;
  },
) {
  const resolveVerifiedSource = async () => {
    const info = opts.resolveSource();
    if (!info) {
      reply.code(404).send({ error: opts.requireOnlineOriginal ? '媒体不存在' : '未找到媒体记录' });
      return null;
    }
    const absPath = await resolveOnlineMediaFile(reply, info.rootPath, info.relPath, '原文件不存在');
    return absPath ? { info, absPath } : null;
  };

  let verified: { info: OnlineMediaInfo; absPath: string } | null = null;
  if (opts.requireOnlineOriginal) {
    verified = await resolveVerifiedSource();
    if (!verified) return;
  }

  let thumbPath: string;
  let stat: fs.Stats | null = null;

  if (opts.size === 'lg') {
    thumbPath = getLargeThumbPath(opts.cfg, opts.id);
    stat = await fsPromises.stat(thumbPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0) {
      if (await diskSpace(opts.cfg).check() === 'blocked') return reply.code(507).send({ error: DISK_MESSAGE });
      verified ??= await resolveVerifiedSource();
      if (!verified) return;
      thumbPath = await ensureLargePreview(
        opts.cfg, opts.id, verified.absPath, verified.info.ext, verified.info.mediaType, verified.info.durationMs,
        { libraryRoot: verified.info.rootPath, checkAccess: opts.checkAccess },
      );
      stat = await fsPromises.stat(thumbPath);
    }
  } else {
    thumbPath = getSmallThumbPath(opts.cfg, opts.id);
    stat = opts.needsSmRegen ? null : await fsPromises.stat(thumbPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0) {
      if (await diskSpace(opts.cfg).check() === 'blocked') return reply.code(507).send({ error: DISK_MESSAGE });
      verified ??= await resolveVerifiedSource();
      if (!verified) return;
      const revision = opts.dbForSmUpdate?.prepare('SELECT indexed_file_revision, source_epoch FROM media WHERE id=?').get(opts.id);
      const res = await generateSmallThumbAndHash(
        opts.cfg, opts.id, verified.absPath, verified.info.ext, verified.info.mediaType, verified.info.durationMs,
        { libraryRoot: verified.info.rootPath, checkAccess: opts.checkAccess },
      );
      opts.dbForSmUpdate
        ?.prepare(
          `UPDATE media SET thumbhash = ?, phash = COALESCE(?, phash), thumb_ready = 1,
             width = CASE WHEN width <= 0 THEN ? ELSE width END,
             height = CASE WHEN height <= 0 THEN ? ELSE height END
           WHERE id = ? AND indexed_file_revision IS ? AND source_epoch IS ? AND rel_path = ? AND library_id = ?`,
        )
        .run(res.thumbhash, res.phash, res.width, res.height, opts.id, revision?.indexed_file_revision ?? null,
          revision?.source_epoch ?? null, verified.info.relPath, verified.info.libraryId);
      stat = await fsPromises.stat(thumbPath);
    }
  }

  opts.checkAccess();

  if (opts.enableEtag) {
    const etag =
      opts.size === 'lg'
        ? `"lg-${opts.id}-${Math.round(opts.mtimeMs ?? 0)}-${stat.size}"`
        : `"sm-${opts.id}-${Math.round(stat.mtimeMs)}-${stat.size}"`;
    if (opts.size === 'lg') touchIfStale(thumbPath, stat.mtimeMs);
    if (req.headers['if-none-match'] === etag) {
      return reply.code(304).header('ETag', etag).header('Cache-Control', opts.cacheControl).send();
    }
    reply.header('ETag', etag);
  }

  return reply
    .code(200)
    .header('Content-Type', 'image/webp')
    .header('Content-Length', stat.size)
    .header('Cache-Control', opts.cacheControl)
    .send(fs.createReadStream(thumbPath));
}

export async function serveVideoOrLiveStream(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: {
    cfg: AppConfig;
    filePath: string;
    mimeType: string;
    cacheControl: string;
    libraryRoot?: string;
    transcode?: boolean;
    shareId?: number;
    quality?: VideoTranscodeQuality;
    startSec?: number;
    stripMetadata?: boolean;
    downloadFilename?: string;
    checkAccess: () => void;
  },
) {
  if (opts.transcode) {
    return await streamTranscodedVideo(req, reply, opts.filePath, opts.startSec, {
      libraryRoot: opts.libraryRoot,
      tmpDir: opts.cfg.tmpDir,
      shareId: opts.shareId,
      quality: opts.quality,
      stripMetadata: opts.stripMetadata,
      checkAccess: opts.checkAccess,
    });
  }
  if (opts.downloadFilename) {
    return await sendCheckedFileStream(reply, opts.filePath, {
      contentType: opts.mimeType,
      libraryRoot: opts.libraryRoot,
      cacheControl: opts.cacheControl,
      downloadFilename: opts.downloadFilename,
      checkAccess: opts.checkAccess,
    });
  }
  return streamVideoRange(req, reply, opts.filePath, opts.mimeType, opts.cacheControl, opts.libraryRoot, opts.checkAccess);
}

export function openHijackedZipStream(
  reply: FastifyReply,
  zipFilename: string,
  opts?: { onClose?: () => void },
) {
  reply.hijack();
  reply.raw.writeHead(200, {
    ...SECURITY_RESPONSE_HEADERS,
    'Content-Type': 'application/zip',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipFilename)}`,
  });

  const archive = new ZipArchive({ store: true });
  const controller = new AbortController();
  const onDisconnect = () => {
    if (!reply.raw.writableEnded && !reply.raw.writableFinished) {
      controller.abort();
      try {
        archive.abort();
      } catch {
        debugFallback('routeUtils.stopOnDisconnect');
      }
      opts?.onClose?.();
    }
  };
  archive.on('error', (err) => reply.raw.destroy(err));
  archive.pipe(reply.raw);
  reply.raw.on('close', onDisconnect);

  return {
    archive,
    signal: controller.signal,
    cleanup: () => reply.raw.off('close', onDisconnect),
    abortAndDestroy: () => {
      try {
        archive.abort();
      } catch {
        debugFallback('routeUtils.abortStream');
      }
      reply.raw.destroy();
    },
  };
}

export async function streamLivePhotoBundleZip(
  reply: FastifyReply,
  opts: {
    id: number;
    info: OnlineMediaInfo;
    photoAbs: string;
    photoSize: number;
    liveAbs: string;
    liveSize: number;
    photoSource?: Buffer;
    photoExt?: string;
    liveSourcePath?: string;
    liveConverted?: boolean;
    checkAccess: () => void;
  },
): Promise<void> {
  const parsedPhoto = path.parse(opts.info.filename);
  const photoName = opts.photoExt ? `${parsedPhoto.name}${opts.photoExt}` : opts.info.filename;
  const liveExt = opts.liveConverted ? '.mp4' : path.extname(opts.info.livePhotoRelPath!) || '.MOV';
  const entry = new ZipEntryNames().reserve('', photoName, liveExt);
  const safeStem = parsedPhoto.name.replace(/[^\w\u4e00-\u9fa5.-]+/g, '_') || `IMG_${opts.id}`;
  const { archive, cleanup, abortAndDestroy } = openHijackedZipStream(reply, `${safeStem}_LivePhoto.zip`);
  try {
    opts.checkAccess();
    if (opts.photoSource) {
      await appendZipBuffer(archive, reply.raw, opts.photoSource, entry.primary);
    } else {
      await appendZipFile(archive, reply.raw, opts.photoAbs, entry.primary, opts.photoSize, opts.checkAccess, opts.info.rootPath);
    }
    await appendZipFile(
      archive, reply.raw, opts.liveSourcePath ?? opts.liveAbs, entry.motion!,
      opts.liveConverted ? null : opts.liveSize, opts.checkAccess,
      opts.liveConverted ? undefined : opts.info.rootPath,
    );
    await archive.finalize();
  } catch {
    abortAndDestroy();
  } finally {
    cleanup();
  }
}

export async function serveLivePhotoBundle(
  reply: FastifyReply,
  opts: {
    id: number;
    info: OnlineMediaInfo;
    checkAccess: () => void;
    prepareFiles?: (ctx: {
      photoAbs: string;
      liveAbs: string;
    }) => Promise<{
      photoSource?: Buffer;
      photoExt?: string;
      liveSourcePath?: string;
      liveConverted?: boolean;
    }>;
  },
) {
  let photoAbs: string;
  let liveAbs: string;
  try {
    [photoAbs, liveAbs] = await Promise.all([
      resolveSafeMediaPathAsync(opts.info.rootPath, opts.info.relPath),
      resolveSafeMediaPathAsync(opts.info.rootPath, opts.info.livePhotoRelPath!),
    ]);
  } catch (err) {
    if (err instanceof UnsafePathError) return reply.code(403).send({ error: err.message });
    throw err;
  }

  const [photoStat, liveStat] = await Promise.all([
    fsPromises.stat(photoAbs).catch(() => null),
    fsPromises.stat(liveAbs).catch(() => null),
  ]);
  if (!photoStat?.isFile() || !liveStat?.isFile()) {
    return reply.code(404).send({ error: '实况照片原图或动态视频文件不存在' });
  }

  const extra = opts.prepareFiles ? await opts.prepareFiles({ photoAbs, liveAbs }) : undefined;
  return await streamLivePhotoBundleZip(reply, {
    id: opts.id,
    info: opts.info,
    photoAbs,
    photoSize: photoStat.size,
    liveAbs,
    liveSize: liveStat.size,
    ...extra,
    checkAccess: opts.checkAccess,
  });
}

export async function streamMediaZipArchive<T>(
  reply: FastifyReply,
  opts: {
    zipFilename: string;
    items: T[];
    initialWarnings?: string[];
    onClose?: () => void;
    onFinally?: () => void;
    isRevokedError: (err: unknown) => boolean;
    formatItemError: (item: T, err: unknown) => string;
    formatWarningsFile: (warnings: string[], written: number) => string;
    processItem: (
      item: T,
      ctx: {
        archive: ZipArchive;
        raw: ServerResponse;
        names: ZipEntryNames;
        signal: AbortSignal;
        warnings: string[];
        addWritten: () => void;
      },
    ) => Promise<void>;
  },
): Promise<void> {
  const { archive, signal, cleanup, abortAndDestroy } = openHijackedZipStream(reply, opts.zipFilename, {
    onClose: opts.onClose,
  });
  const names = new ZipEntryNames();
  const warnings = [...(opts.initialWarnings ?? [])];
  let written = 0;
  try {
    for (const item of opts.items) {
      if (signal.aborted || reply.raw.destroyed) break;
      try {
        await opts.processItem(item, {
          archive,
          raw: reply.raw,
          names,
          signal,
          warnings,
          addWritten: () => {
            written++;
          },
        });
      } catch (err) {
        if (signal.aborted || opts.isRevokedError(err)) {
          abortAndDestroy();
          return;
        }
        warnings.push(opts.formatItemError(item, err));
      }
    }

    if (!signal.aborted && !reply.raw.destroyed) {
      if (warnings.length > 0) {
        archive.append(opts.formatWarningsFile(warnings, written), { name: '_export_warnings.txt' });
      }
      await archive.finalize();
    }
  } catch {
    abortAndDestroy();
    return;
  } finally {
    cleanup();
    opts.onFinally?.();
  }
}

export function openSseStream(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: {
    streams: Map<ServerResponse, number | null>;
    owner: number | null;
    limitError: string;
    sessionStillCurrent: (req: FastifyRequest) => boolean;
    heartbeatMs: number;
    heartbeatPayload: string;
    extraHeaders?: Record<string, string>;
    onClose: () => void;
  },
): {
  sendRaw: (record: string) => void;
  sendEvent: (event: string, data: unknown) => void;
} | null {
  if (
    opts.streams.size >= 32 ||
    [...opts.streams.values()].filter((id) => id === opts.owner).length >= 4
  ) {
    reply.code(429).send({ error: opts.limitError });
    return null;
  }

  reply.hijack();
  const res = reply.raw;
  const disconnected = () => req.raw.aborted || res.destroyed || res.closed || res.writableEnded;
  if (disconnected()) return null;
  res.writeHead(200, {
    ...SECURITY_RESPONSE_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Accel-Buffering': 'no',
    ...(req.raw.httpVersionMajor < 2 ? { Connection: 'keep-alive' } : {}),
    ...opts.extraHeaders,
  });
  if (disconnected()) return null;
  opts.streams.set(res, opts.owner);
  const cleanup = () => {
    if (!opts.streams.delete(res)) return;
    clearInterval(heartbeat);
    res.off('close', cleanup);
    res.off('finish', cleanup);
    // subscribe() may synchronously send the first event before returning
    // its disposer. Let the route finish assigning it before unsubscribing.
    queueMicrotask(opts.onClose);
  };

  const sendRaw = (record: string) => {
    if (disconnected()) return cleanup();
    try {
      if (!opts.sessionStillCurrent(req)) {
        res.end('event: access-changed\ndata: {}\n\n');
        cleanup();
      } else if (!res.write(record)) {
        cleanup();
        res.destroy();
      }
    } catch {
      cleanup();
      res.destroy();
    }
  };

  const sendEvent = (event: string, data: unknown) => {
    sendRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const heartbeat = setInterval(() => {
    sendRaw(opts.heartbeatPayload);
  }, opts.heartbeatMs);
  heartbeat.unref();

  res.once('close', cleanup);
  res.once('finish', cleanup);

  return { sendRaw, sendEvent };
}
