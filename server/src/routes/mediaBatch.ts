import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  buildScopedMediaFilter,
  getLibraryStats,
  getMediaItemsByIds,
  recomputeOrganizedFlag,
  reconcilePeopleIntegrity,
  syncMediaFtsBatch,
} from '../db/queries.js';
import { resolveTagEdits } from '../db/tagSpaces.js';
import { compareDuplicateCandidates } from '../duplicateOrder.js';
import { invalidateFolderTreeCache } from '../media/folderAlbums.js';
import { filterUnlockedMediaIds, getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { rootAvailable } from '../media/libraryRoots.js';
import type { ScanManager } from '../media/scanner.js';
import {
  changedTrashVersion,
  recheckTrashRestoreFile,
  trashMedia,
  verifyTrashRestoreFile,
} from '../media/trashIdentity.js';
import type { TrashRestoreIssue } from '../types.js';
import { albumHasUnauthorizedMedia } from './albums.js';
import { getAllowedLibraryIds, getPersonalTagOwner } from './auth.js';
import {
  type MediaBatch,
  assertEditSelection,
  normalizeTagPath,
  restoreIssueMessages,
  validSelection,
} from './mediaEdits.js';
import {
  filterIdsToAllowedLibraries,
  parsePositiveId,
  parsePositiveIdArray,
  resolveScopedMediaIds,
  sendRouteError,
} from './routeUtils.js';

interface BatchServices {
  db: DatabaseSync;
  ai?: AiManager;
  scanner: ScanManager;
  assertCurrentAccess(req: FastifyRequest, id: number, includeDeleted?: boolean): void;
  sessionStillCurrent?: (req: FastifyRequest) => boolean;
  readCurrentUnlocks: typeof getUnlockedFolderKeys;
}

interface BatchRequest extends BatchServices {
  req: FastifyRequest;
  reply: FastifyReply;
  input: MediaBatch;
  nowIso: string;
  allowed: number[] | null;
  unlocked: Set<string>;
}

// Build a reusable check. An earlier read cannot authorize a later write:
// trash/restore re-run this check inside their own transaction.
function prepareBatch({ req, reply, db, input, allowed, readCurrentUnlocks }: BatchRequest) {
  function reject(error: string) {
    reply.code(400).send({ error });
    return undefined;
  }
  // Distinct actions make older servers reject a checked write instead of ignoring preconditions.
  const compared = input.action === 'trashCompared';
  const checked = input.action === 'trashChecked' || input.action === 'restoreChecked' || compared;
  if (!compared && input.keeper !== undefined) return reject('请在对比复核中确认首选照片');
  const restoreChecked = input.action === 'restoreChecked';
  const undo = input.action === 'undoTrash';
  const duplicates = input.action === 'trashDuplicates';
  const body = {
    ...input,
    action: undo || restoreChecked ? 'restore' : checked || duplicates ? 'trash' : input.action,
  };
  if (
    (body.action === 'trash' || body.action === 'restore') &&
    (body.expectedEditPages !== undefined ||
      body.expectedSourceVersions !== undefined ||
      body.requireAll === true)
  ) {
    return reject('请用回收站的原件核验操作');
  }
  let verifySelection: (() => void) | undefined;
  let keepers: Set<number> | undefined;
  if (duplicates) {
    const { mediaIds, groups } = input;
    if (
      !Array.isArray(mediaIds) ||
      !Array.isArray(groups) ||
      !groups.length ||
      groups.length > 200 ||
      groups.some(
        (g) =>
          !g ||
          !Array.isArray(g.ids) ||
          g.ids.length < 2 ||
          !g.ids.every((id) => Number.isSafeInteger(id) && id > 0) ||
          typeof g.contentKey !== 'string' ||
          !/^[a-f0-9]{64}(:[a-f0-9]{64})?$/.test(g.contentKey),
      )
    ) {
      return reject('请重新核对重复项和建议保留项');
    }
    const all = groups.flatMap((g) => g.ids);
    const rest = groups.flatMap((g) => g.ids.slice(1));
    if (
      new Set(all).size !== all.length ||
      rest.length !== mediaIds.length ||
      rest.some((id, i) => id !== mediaIds[i])
    ) {
      return reject('清理范围与保留建议不一致');
    }
    keepers = new Set(groups.map((g) => g.ids[0]));
    verifySelection = () => {
      const rows = getMediaItemsByIds(db, all, { allowedLibraryIds: allowed ?? undefined }, true);
      let offset = 0;
      for (const group of groups) {
        const items = rows.slice(offset, offset + group.ids.length);
        if (
          items.length !== group.ids.length ||
          items.some(
            (it, i) =>
              it.id !== group.ids[i] ||
              it.contentKey !== group.contentKey ||
              compareDuplicateCandidates(it, items[0]) < 0,
          )
        ) {
          throw Object.assign(new Error('重复项或保留建议已变化，请刷新后重新确认'), {
            statusCode: 409,
          });
        }
        offset += items.length;
      }
    };
    verifySelection();
  } else if (undo) {
    const { mediaIds, operationId } = input;
    if (
      !Array.isArray(mediaIds) ||
      !mediaIds.length ||
      new Set(mediaIds).size !== mediaIds.length ||
      !mediaIds.every((id) => Number.isSafeInteger(id) && id > 0) ||
      typeof operationId !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(operationId) ||
      input.expected !== undefined
    ) {
      return reject('缺少本次移入回收站的记录');
    }
    const selected = JSON.stringify(mediaIds);
    const sameDeletion =
      db.prepare(`SELECT COUNT(*) AS n FROM trash_fingerprints t JOIN media m ON m.id=t.media_id
      WHERE t.media_id IN (SELECT value FROM json_each(?)) AND t.operation_id=? AND m.deleted_at IS NOT NULL`);
    verifySelection = () => {
      if (toNumber(sameDeletion.get(selected, operationId)?.n) !== mediaIds.length)
        changedTrashVersion();
    };
    verifySelection();
  } else if (checked) {
    const expected = input.expected;
    if (!validSelection(input.mediaIds, expected, restoreChecked)) {
      return reject('缺少完整的原件版本，请刷新后重新选择');
    }
    const keeper = input.keeper;
    if (compared) {
      if (
        !keeper ||
        !validSelection([keeper.id], [keeper], false) ||
        expected.length > 3 ||
        expected.some((item) => item.id === keeper.id)
      ) {
        return reject('首选照片缺失或与待删范围冲突，请重新对比');
      }
      keepers = new Set([keeper.id]);
    }
    // Recheck the retained photo in the same transaction and on disk.
    // The undo ticket only includes originals actually put in the trash.
    const reviewed = keeper ? [...expected, keeper] : expected;
    const ids = reviewed.map((item) => item.id);
    verifySelection = () => {
      const rows = getMediaItemsByIds(
        db,
        ids,
        {
          allowedLibraryIds: allowed ?? undefined,
          unlockedFolderKeys: [...readCurrentUnlocks(req)],
          includeUnlockedForSync: true,
          includeExcludedForVerify: true,
          trashedOnly: restoreChecked,
        },
        true,
      );
      if (rows.length !== ids.length) changedTrashVersion();
      for (const [i, row] of rows.entries()) {
        const saved = reviewed[i];
        if (
          (saved.expectedFavorite !== undefined && saved.expectedFavorite !== row.isFavorite) ||
          row.id !== saved.id ||
          row.libraryId !== saved.libraryId ||
          row.filename !== saved.filename ||
          row.mediaType !== saved.mediaType ||
          row.fileSize !== saved.fileSize ||
          row.mtimeMs !== saved.mtimeMs ||
          row.contentKey !== saved.contentKey ||
          (row.deletedAt ?? null) !== (saved.deletedAt ?? null) ||
          (saved.sourceVersion !== undefined && row.sourceVersion !== saved.sourceVersion)
        )
          changedTrashVersion();
      }
    };
    verifySelection();
  } else if (input.expected !== undefined) {
    return reject('版本条件仅用于已核验的回收站操作');
  }
  return { body, keepers, undo, verifySelection };
}

type PreparedBatch = NonNullable<ReturnType<typeof prepareBatch>>;

function batchTagPath({
  tagId,
  tagPath,
  expectedTagPath,
}: Pick<MediaBatch, 'tagId' | 'tagPath' | 'expectedTagPath'>) {
  // An old server must reject an ID-based edit instead of treating its
  // expected name as a command to edit a different, same-named tag.
  if (tagId !== undefined && (!Number.isSafeInteger(tagId) || tagId <= 0))
    throw Object.assign(new Error('无效的标签 ID'), { statusCode: 400 });
  if (tagId !== undefined ? tagPath !== undefined : expectedTagPath !== undefined)
    throw Object.assign(new Error('请按标签 ID 或名称选择一种操作方式'), { statusCode: 400 });
  if (tagId !== undefined && expectedTagPath === undefined) return undefined;
  const raw = tagId !== undefined ? expectedTagPath : tagPath;
  if (typeof raw !== 'string')
    throw Object.assign(new Error('标签名称必须为文本'), { statusCode: 400 });
  const path = normalizeTagPath(raw);
  if (!path) throw Object.assign(new Error('标签名称不能为空'), { statusCode: 400 });
  return tagId !== undefined ? raw : path;
}

async function inspectRestoreFiles(rows: Record<string, SQLOutputValue>[]) {
  const restoreIssues: TrashRestoreIssue[] = [];
  type VerifiedFile = Exclude<Awaited<ReturnType<typeof verifyTrashRestoreFile>>, string>;
  const verified: Array<{ row: (typeof rows)[number]; files: VerifiedFile[] }> = [];
  const skip = (row: (typeof rows)[number], reason: TrashRestoreIssue['reason']) => {
    restoreIssues.push({
      mediaId: toNumber(row.id),
      reason: reason === 'missing' && row.has_receipts ? 'system-trash' : reason,
    });
  };

  for (const row of rows) {
    const root = String(row.root_path);
    if (
      row.detached ||
      (row.had_motion != null && Boolean(row.had_motion) !== Boolean(row.live_photo_rel_path))
    ) {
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
  return { verified, restoreIssues, skip };
}

async function restoreBatch(context: BatchRequest, { body, undo, verifySelection }: PreparedBatch) {
  const {
    req,
    reply,
    db,
    input,
    allowed,
    unlocked,
    nowIso,
    assertCurrentAccess,
    sessionStillCurrent,
    readCurrentUnlocks,
    ai,
  } = context;
  const restoreScope = buildScopedMediaFilter(db, 'm', allowed, {
    kind: 'locked_only',
    unlockedKeys: unlocked,
  });
  const condition = restoreScope.andSql;
  const all = body.mediaIds === 'all_trashed';
  const requested = parsePositiveIdArray(body.mediaIds);
  if (!all && !requested.length) return reply.code(400).send({ error: '没有可还原的项目' });
  const selected = filterUnlockedMediaIds(
    db,
    filterIdsToAllowedLibraries(db, requested, allowed),
    unlocked,
  );
  if (!all && !selected.length)
    return reply
      .code(403)
      .send({ error: '所选项目不在您允许操作的图库范围内或位于已上锁的文件夹中' });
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
  const { verified, restoreIssues, skip } = await inspectRestoreFiles(rows);
  if (sessionStillCurrent && !sessionStillCurrent(req))
    return reply.code(403).send({ error: '访问权限已变化' });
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
        nowIso,
        row.id,
        row.library_id,
        row.rel_path,
        row.live_photo_rel_path,
        row.deleted_at,
        row.file_size,
        row.mtime_ms,
        ...restoreScope.params,
        row.root_path,
        row.root_identity,
      );
      if (changes) restoredIds.push(toNumber(row.id));
      else skip(row, 'changed');
    }
    // Undo is one atomic operation. Checked restores can report per-file
    // failures, but every reviewed ID must still be accounted for exactly once.
    if (
      verifySelection &&
      (undo
        ? restoredIds.length !== requested.length
        : restoredIds.length + restoreIssues.length !== input.expected?.length)
    )
      changedTrashVersion();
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
    return reply.code(409).send({
      error: `未能恢复 ${restoreIssues.length} 项（${reasons.join('；')}）`,
      restoreIssues,
    });
  }
  return {
    ok: true,
    affected: restoredIds.length,
    restoredIds,
    restoreIssues,
    stats: getLibraryStats(db, allowed, readCurrentUnlocks(req)),
  };
}

// Keep selection checks, all edits, search indexing and organization flags in
// the same transaction. Filesystem work belongs outside this section.
function applyBatchEdits(
  context: BatchRequest,
  { body }: PreparedBatch,
  requestedIds: number[],
  mediaIds: number[],
  trashedIds?: number[],
) {
  const { req, db, nowIso, allowed, unlocked, readCurrentUnlocks } = context;
  const mediaIdsJson = JSON.stringify(mediaIds);
  withTransaction(db, () => {
    if (body.action !== 'trash')
      assertEditSelection(db, requestedIds, mediaIds, body, allowed, readCurrentUnlocks(req));
    const bulkUpdateMedia = (setClause: string, ...args: Array<string | number>) => {
      db.prepare(
        `UPDATE media SET ${setClause}, updated_at = ? WHERE id IN (SELECT value FROM json_each(?))`,
      ).run(...args, nowIso, mediaIdsJson);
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
          throw Object.assign(new Error('无权修改包含其他未授权图库媒体的相册'), {
            statusCode: 403,
          });
        }
        const stmt = db.prepare(
          'INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?, ?, ?)',
        );
        for (const mid of mediaIds) stmt.run(albumId, mid, nowIso);
        db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(nowIso, albumId);
        break;
      }
      case 'removeFromAlbum': {
        const albumId = parsePositiveId(body.albumId);
        if (!albumId) throw Object.assign(new Error('无效的目标相册 ID'), { statusCode: 400 });
        if (
          body.requireAll === true &&
          db
            .prepare(
              'SELECT count(*) n FROM album_media WHERE album_id=? AND media_id IN (SELECT value FROM json_each(?))',
            )
            .get(albumId, mediaIdsJson)?.n !== mediaIds.length
        ) {
          throw Object.assign(new Error('相册内容已变化，未移出照片'), { statusCode: 409 });
        }
        if (albumHasUnauthorizedMedia(db, [albumId], allowed, unlocked)) {
          throw Object.assign(new Error('无权修改包含其他未授权图库媒体的相册'), {
            statusCode: 403,
          });
        }
        const stmt = db.prepare('DELETE FROM album_media WHERE album_id = ? AND media_id = ?');
        for (const mid of mediaIds) stmt.run(albumId, mid);
        break;
      }
      case 'addTag':
      case 'removeTag': {
        const remove = body.action === 'removeTag';
        const edits = resolveTagEdits(db, {
          path: batchTagPath(body),
          tagId: body.tagId,
          mediaIds,
          remove,
          allowed,
          unlocked: readCurrentUnlocks(req),
          owner: getPersonalTagOwner(req),
        });
        const stmt = db.prepare(
          remove
            ? 'DELETE FROM media_tags WHERE tag_id = ? AND media_id = ?'
            : 'INSERT OR IGNORE INTO media_tags (tag_id, media_id) VALUES (?, ?)',
        );
        const publicChanges = new Set<number>();
        for (const edit of edits) {
          for (const id of edit.mediaIds) {
            if (stmt.run(edit.tagId, id).changes && !edit.personal) publicChanges.add(id);
          }
        }
        // Personal labels never change shared search or organization state.
        if (publicChanges.size) {
          const changed = [...publicChanges];
          syncMediaFtsBatch(db, changed);
          recomputeOrganizedFlag(db, changed);
        }
        return;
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

    recomputeOrganizedFlag(db, trashedIds ?? mediaIds);
  });
}

async function mutateBatch(context: BatchRequest, batch: PreparedBatch) {
  const {
    req,
    reply,
    db,
    nowIso,
    allowed,
    unlocked,
    assertCurrentAccess,
    sessionStillCurrent,
    readCurrentUnlocks,
    scanner,
    ai,
  } = context;
  const { body, keepers, verifySelection } = batch;
  if (!Array.isArray(body.mediaIds) || body.mediaIds.length === 0) {
    return reply.code(400).send({ error: '请至少选择一张照片或视频' });
  }
  const mediaIds = resolveScopedMediaIds(db, body.mediaIds, allowed, unlocked, reply, {
    emptyForbiddenIfArrayNonEmpty: true,
    forbiddenError: '所选项目不在您允许操作的图库范围内或位于已上锁的文件夹中',
  });
  if (!mediaIds) return;

  let affected = mediaIds.length;
  const requestedIds = body.mediaIds;
  let trashUndo: Awaited<ReturnType<typeof trashMedia>> | undefined;
  try {
    if (body.action === 'trash') {
      if (verifySelection && mediaIds.length !== requestedIds.length) changedTrashVersion();
      trashUndo = await trashMedia(
        db,
        mediaIds,
        nowIso,
        (id) => assertCurrentAccess(req, id),
        verifySelection,
        scanner.recheckDigestMismatch,
        keepers,
      );
      affected = trashUndo.mediaIds.length;
    }
    applyBatchEdits(context, batch, requestedIds, mediaIds, trashUndo?.mediaIds);
  } catch (err) {
    return sendRouteError(reply, err);
  }

  if (body.action === 'trash') {
    invalidateFolderTreeCache();
    ai?.removeMediaVectors(trashUndo?.mediaIds ?? []);
  }

  if (sessionStillCurrent && !sessionStillCurrent(req))
    return reply.code(403).send({ error: '访问权限已变化' });
  return {
    ok: true,
    affected,
    trashUndo: affected ? trashUndo : undefined,
    stats: getLibraryStats(db, allowed, readCurrentUnlocks(req)),
  };
}

export function registerMediaBatch(app: FastifyInstance, services: BatchServices) {
  // Shared with purge routes and confined to this Fastify instance.
  const activity = { purgingIds: new Set<number>(), restoresInProgress: 0 };
  const { purgingIds } = activity;
  app.post<{ Body: MediaBatch }>(
    '/api/media/batch',
    { config: { minRole: 'member' } },
    async (req, reply) => {
      const input = req.body;
      if (!input) return reply.code(400).send({ error: '请求参数不能为空' });

      const nowIso = new Date().toISOString();
      const allowed = getAllowedLibraryIds(req);
      const unlocked = getUnlockedFolderKeys(req);
      const context = { ...services, req, reply, input, nowIso, allowed, unlocked };
      const batch = prepareBatch(context);
      if (!batch) return reply;
      const { body } = batch;
      if (
        body.action === 'restore' &&
        purgingIds.size &&
        (body.mediaIds === 'all_trashed' ||
          (Array.isArray(body.mediaIds) && body.mediaIds.some((id) => purgingIds.has(Number(id)))))
      ) {
        return reply.code(409).send({ error: '所选文件正在移入系统废纸篓' });
      }

      if (
        body.action === 'restore' &&
        (body.mediaIds === 'all_trashed' || Array.isArray(body.mediaIds))
      ) {
        activity.restoresInProgress++;
        try {
          return await restoreBatch(context, batch);
        } finally {
          activity.restoresInProgress--;
        }
      }
      return mutateBatch(context, batch);
    },
  );
  return activity;
}
