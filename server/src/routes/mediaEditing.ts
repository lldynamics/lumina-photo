import { debugFallback } from '../services/logger.js';
import { historicalDateUpdate,
  rememberEditedOriginal, editDateFormatter, manualDateBuckets, editSelectionChanged, editPages, assertEditSelection } from './mediaEdits.js';
import { validateHistoricalDate } from '../dateEstimate.js';
import { retainedFileLookup } from '../media/libraryRoots.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { toNumber, withTransaction } from '../db/connection.js';
import { indexedSourceHash } from '../db/restoreIdentity.js';
import { editPageVersion } from '../db/timelineQueries.js';
import {
  cloneMediaRow,
  getMediaItemsByIds,
  recomputeOrganizedFlag,
  resolveEditOriginal,
  syncMediaFts,
  syncMediaFtsBatch,
} from '../db/queries.js';
import { getAllowedLibraryIds, getPersonalTagOwner } from './auth.js';
import { type OnlineMediaInfo, resolveScopedMediaIds, sendRouteError } from './routeUtils.js';
import { computeFullHash } from '../media/dedup.js';
import { refreshEditedPhotoIndex } from '../media/editedPhotoIndex.js';
import { acquireActiveStagingPath, transferMediaFiles } from '../media/fileTransfer.js';
import { clearDeletedFoldersForActiveWrite, invalidateFolderTreeCache } from '../media/folderAlbums.js';
import { getBlockingLockForFolder, getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { computeQuickHash, fileMtimeMs, fileRevision } from '../media/hash.js';
import {
  normalizeCropRect,
  renderTransformedPhotoCopyBuffer,
  revertPhotoToOriginal,
  rotatePhotoFile,
  transformPhotoFile,
} from '../media/photoEditor.js';
import { resolveSafeMediaPath, UnsafePathError } from '../media/osTrash.js';
import type { BatchDateRequest, MediaItem, PhotoTransformRequest } from '../types.js';

import type { MediaContext } from './mediaAccess.js';

export function registerMediaEditing(app: FastifyInstance, context: MediaContext): void {
  const { cfg, db, scanner, ai, readCurrentUnlocks, assertCurrentAccess, resolveOnlineInfo } = context;

  // One compact response even for a large selection. The example is the first
  // item in the same chronological order used for per-photo increments below.
  app.post<{ Body: Pick<BatchDateRequest, 'mediaIds'> }>('/api/media/batch-date/preview', { config: { minRole: 'member' } }, async (req, reply) => {
    const ids = req.body?.mediaIds;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0) ||
        new Set(ids).size !== ids.length) return reply.code(400).send({ error: '请检查所选项目' });
    const allowed = getAllowedLibraryIds(req);
    const unlocked = readCurrentUnlocks(req);
    const scoped = resolveScopedMediaIds(db, ids, allowed, unlocked, reply, {
      emptyForbiddenIfArrayNonEmpty: true,
      forbiddenError: '所选项目不在允许操作的图库范围内或位于已上锁的文件夹中',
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

  app.post<{ Body: BatchDateRequest }>('/api/media/batch-date', { config: { minRole: 'member' } }, async (req, reply) => {
    const body = req.body;
    if (!body || !Array.isArray(body.mediaIds) || body.mediaIds.length === 0) {
      return reply.code(400).send({ error: '请至少选择一张照片或视频' });
    }
    const mediaIds = resolveScopedMediaIds(db, body.mediaIds, getAllowedLibraryIds(req), getUnlockedFolderKeys(req), reply, {
      emptyForbiddenIfArrayNonEmpty: true,
      forbiddenError: '所选项目不在允许操作的图库范围内或位于已上锁的文件夹中',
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
        const formatter = editDateFormatter(body.timeZone);
        const rows = db
          .prepare('SELECT id, taken_at_ts FROM media WHERE id IN (SELECT value FROM json_each(?)) ORDER BY taken_at_ts ASC, id ASC')
          .all(mediaIdsJson) as Array<{ id: number | bigint; taken_at_ts: number | bigint }>;
        const upd = db.prepare(
          `UPDATE media SET taken_at = ?, taken_at_ts = ?, month_bucket = ?, day_bucket = ?, time_source = 'manual', updated_at = ? WHERE id = ?`,
        );
        const deltaMs = mode === 'offset' ? Math.round(Number(body.offsetMinutes) * 60_000) : 0;
        const baseTs = baseSetDate?.getTime() ?? 0;
        rows.forEach((r, idx) => {
          const instant = new Date(mode === 'offset' ? toNumber(r.taken_at_ts) + deltaMs : baseTs + idx * incSec * 1000);
          const b = manualDateBuckets(instant, formatter);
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

  const editSource = (req: FastifyRequest, id: number) => getMediaItemsByIds(db, [id], {
    allowedLibraryIds: getAllowedLibraryIds(req) ?? undefined, unlockedFolderKeys: [...readCurrentUnlocks(req)],
    includeExcludedForVerify: true,
  }, true)[0];
  const checkEditVersion = (req: FastifyRequest, id: number) => {
    const expected = (req.body as { expectedSourceVersion?: string } | undefined)?.expectedSourceVersion;
    if (expected !== undefined && (!expected || editSource(req, id)?.sourceVersion !== expected)) {
      throw Object.assign(new Error('原件已变化，请重新选择'), { statusCode: 409 });
    }
  };
  const editedDetail = (req: FastifyRequest, id: number, allowed: number[] | null) => {
    const source = editSource(req, id);
    return {
      ...context.readDetail(req, id, allowed)!,
      sourceVersion: source?.sourceVersion, contentKey: source?.contentKey,
    };
  };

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
        checkEditVersion(req, id);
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

  app.post<{ Params: { id: string }; Body: { angle?: number } }>('/api/media/:id/rotate', { config: { minRole: 'member' } }, async (req, reply) => {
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
      return { media: context.readDetail(req, id, allowed)!, originalBackup: rot.originalBackup, rotatedAngle: angle };
    });
  });

  app.post<{ Params: { id: string }; Body: PhotoTransformRequest }>('/api/media/:id/transform', { config: { minRole: 'member' } }, async (req, reply) => {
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
        return { ok: true, saveMode: 'replace' as const, originalBackup: edited.originalBackup, media: editedDetail(req, id, allowed) };
      });
    }

    const destDir = path.dirname(absPath);
    const releaseStaging = acquireActiveStagingPath(destDir);
    inFlightMediaTransforms.add(id);
    try {
      const rowFull = db.prepare('SELECT * FROM media WHERE id = ?').get(id) as Record<string, unknown>;
      const folderPath = String(rowFull.folder_path ?? '');
      const checkCopy = () => {
        assertCurrentAccess(req, id);
        checkEditVersion(req, id);
        const current = db.prepare(`SELECT 1 FROM media m JOIN libraries l ON m.library_id=l.id
          WHERE m.id=? AND m.library_id=? AND m.rel_path=? AND m.deleted_at IS NULL AND l.root_path=?
            AND m.indexed_file_revision IS ? AND m.source_epoch IS ?`)
          .get(id, info.libraryId, info.relPath, info.rootPath, rowFull.indexed_file_revision as string | null, rowFull.source_epoch as string | null);
        if (!current) throw editSelectionChanged();
        if (getBlockingLockForFolder(db, info.libraryId, folderPath, readCurrentUnlocks(req))) {
          throw Object.assign(new Error('所在文件夹已上锁，请先解锁后再另存副本'), { statusCode: 403 });
        }
      };
      checkCopy();

      const rendered = await renderTransformedPhotoCopyBuffer(cfg, absPath, info.ext, transformOpts, {
        libraryRoot: info.rootPath,
        expectedHash: await indexedEditHash(info),
        checkAccess: checkCopy,
      });
      const tmpStageDir = await fsPromises.mkdtemp(path.join(cfg.tmpDir, 'transform-copy-'));
      const desiredName = `${path.parse(info.filename).name}_edited.${rendered.outExt}`;
      const tmpSourceFile = path.join(tmpStageDir, desiredName);
      try {
        await fsPromises.writeFile(tmpSourceFile, rendered.buffer);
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

              checkCopy();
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
                  { copyTagsFromId: id, personalOwner: getPersonalTagOwner(req) },
                );
                clearDeletedFoldersForActiveWrite(db, info.libraryId, folderPath);
                recomputeOrganizedFlag(db, [createdId]);
                syncMediaFts(db, createdId);
              });
              return createdId;
            },
            reserved,
            false,
            checkCopy,
          ),
        );

        invalidateFolderTreeCache(info.rootPath);
        assertCurrentAccess(req, id);
        assertCurrentAccess(req, copyResult);
        return { ok: true, saveMode: 'copy' as const, createdMediaId: copyResult, media: editedDetail(req, copyResult, allowed) };
      } finally {
        await fsPromises.rm(tmpStageDir, { recursive: true, force: true }).catch(() => debugFallback('media.removeStage'));
      }
    } catch (err) {
      return sendRouteError(reply, err);
    } finally {
      releaseStaging();
      inFlightMediaTransforms.delete(id);
    }
  });

  app.post<{ Params: { id: string } }>('/api/media/:id/revert-original', { config: { minRole: 'member' } }, async (req, reply) => {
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
      return { ok: true, media: editedDetail(req, id, allowed) };
    });
  });
}
