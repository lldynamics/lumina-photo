import { registerMediaBatch } from './mediaBatch.js';
export { normalizeTagPath } from './mediaEdits.js';
import { editDateFormatter, historicalDateUpdate, manualDateBuckets } from './mediaEdits.js';
import { validateHistoricalDate } from '../dateEstimate.js';
import { createHash } from 'node:crypto';
import { previewPlans } from '../services/previewPlans.js';
import { retainedFileLookup, rootAvailable } from '../media/libraryRoots.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  getMediaDetail,
  getMediaItemsByIds,
  getOnlineMediaFilePaths,
  recomputeOrganizedFlag,
  reconcilePeopleIntegrity,
  splitIndexedLivePhoto,
  syncMediaFts,
} from '../db/queries.js';
import { parsePositiveIdArray, resolveOnlineMediaFile, sendRouteError } from './routeUtils.js';
import { readPhotoHDR } from '../media/metadata.js';
import {
  cleanupEmptyDeletedFoldersAfterPurge,
  invalidateFolderTreeCache,
} from '../media/folderAlbums.js';
import {
  buildPrivacySqlCondition,
  filterUnlockedMediaIds,
  getUnlockedFolderKeys,
  isMediaIdLockedForRequest,
} from '../media/folderPrivacy.js';
import { fileIdentity, fileRevision } from '../media/hash.js';
import { deleteCachedThumbs } from '../media/imagePipeline.js';
import { moveFilesToOsTrash, resolveSafeMediaPath, UnsafePathError } from '../media/osTrash.js';
import type { ScanManager } from '../media/scanner.js';
import type { MediaMetadataPatch, PurgeRequest } from '../types.js';

import { createMediaContext } from './mediaAccess.js';
import { registerMediaDelivery } from './mediaDelivery.js';
import { registerMediaEditing } from './mediaEditing.js';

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
  const context = createMediaContext(
    cfg, db, scanner, ai, mediaAccessStillCurrent, filterStillAccessibleMediaIds,
    sessionStillCurrent, readCurrentUnlocks,
  );
  const { assertCurrentAccess, resolveMediaRequest } = context;

  app.get<{ Params: { id: string } }>('/api/media/:id', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const access = resolveMediaRequest(req, reply);
    if (!access) return;
    const detail = getMediaDetail(db, access.id, access.allowed, getUnlockedFolderKeys(req));
    if (!detail) return reply.code(404).send({ error: '未找到该照片或视频' });
    return { ...detail, checkedPhotoEdits: true };
  });

  // Older catalogs have no HDR bit. Fill it for a single viewed photo, never
  // by re-reading every original on upgrade, a timeline query or a thumbnail hit.
  app.get<{ Params: { id: string } }>('/api/media/:id/hdr', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const access = resolveMediaRequest(req, reply);
    if (!access) return;
    const { id, allowed, check } = access;
    const current = () => getMediaItemsByIds(db, [id], {
      allowedLibraryIds: allowed ?? undefined, unlockedFolderKeys: [...readCurrentUnlocks(req)],
      includeUnlockedForSync: true, includeExcludedForVerify: true,
    }, false, true)[0];
    const photo = current();
    if (!photo || photo.isMissing || photo.mediaType !== 'photo') return reply.code(404).send({ error: '照片不可用' });
    reply.header('Cache-Control', 'private, no-store');
    if (photo.isHDR != null) return photo;
    if (!rootAvailable(check.rootPath, check.rootIdentity)) return reply.code(404).send({ error: '图库离线' });
    const file = await resolveOnlineMediaFile(reply, check.rootPath, check.relPath, '原文件不存在');
    if (!file) return;
    const revision = async () => {
      const stat = await fsPromises.lstat(file, { bigint: true }).catch(() => null);
      return stat?.isFile() ? fileRevision(stat) : null;
    };
    const previous = await revision();
    const indexed = db.prepare('SELECT indexed_file_revision FROM media WHERE id=?').get(id);
    if (!previous || previous !== indexed?.indexed_file_revision) {
      return reply.code(409).send({ error: '原件已变化，请刷新图库' });
    }
    assertCurrentAccess(req, id);
    const isHDR = await readPhotoHDR(file).catch(() => undefined);
    const unchanged = await revision() === previous;
    assertCurrentAccess(req, id);
    const latest = current();
    if (!unchanged || !latest || latest.isMissing || latest.sourceVersion !== photo.sourceVersion) {
      return reply.code(409).send({ error: '原件已变化，请刷新图库' });
    }
    if (isHDR != null) {
      db.prepare('UPDATE media SET is_hdr=? WHERE id=? AND indexed_file_revision=? AND is_hdr IS NULL')
        .run(Number(isHDR), id, previous);
    }
    return { ...latest, isHDR };
  });

  app.post<{ Params: { id: string } }>('/api/media/:id/split-live', { config: { minRole: 'member' } }, async (req, reply) => {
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

  registerMediaDelivery(app, context);

  app.patch<{ Params: { id: string }; Body: MediaMetadataPatch }>('/api/media/:id', { config: { minRole: 'member' } }, async (req, reply) => {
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
      const b = manualDateBuckets(d, editDateFormatter(body.timeZone));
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

  const activity = registerMediaBatch(app, {
    db, scanner, ai, sessionStillCurrent, readCurrentUnlocks, assertCurrentAccess,
  });
  const { purgingIds } = activity;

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
        reply.code(403).send({ error: '所选文件位于已上锁的文件夹中或无效，请先解锁' });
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

  app.post<{ Body: Pick<PurgeRequest, 'mediaIds'> }>('/api/media/purge/preview', { config: { minRole: 'admin' } }, async (req, reply) => {
    const plan = purgeSelection(req, reply, req.body?.mediaIds);
    if (!plan) return;
    return { planId: purgePlans.issue(db, plan.fingerprint), count: plan.rows.length, bytes: plan.bytes };
  });

  app.post<{ Body: PurgeRequest }>('/api/media/purge', { config: { minRole: 'admin' } }, async (req, reply) => {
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
    if (rows.length === 0) return { purgedCount: 0, freedBytes: 0, retainedBytes: 0, errors: [] };

    const involvedLibIds = Array.from(new Set(rows.map((r) => toNumber(r.library_id))));
    const allowedRoots = Array.from(new Set(rows.map((r) => String(r.root_path))));
    if (purgingIds.size || activity.restoresInProgress) return reply.code(409).send({ error: '正在还原或清理文件，请稍后重试' });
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
      let retainedBytes = 0;
      const retained = new Set(result.retained);
      for (const f of files.values()) {
        if (retained.has(f.path)) retainedBytes += f.size;
        else if (trashed.has(f.path)) freedBytes += f.size;
      }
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
      return { purgedCount: purgedIds.length, freedBytes, retainedBytes, errors };
    } catch (err) {
      return sendRouteError(reply, err);
    } finally {
      purgingIds.clear();
    }
  });

  registerMediaEditing(app, context);
}
