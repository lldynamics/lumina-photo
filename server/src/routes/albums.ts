import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber, withTransaction } from '../db/connection.js';
import { getAlbumTree, getDescendantAlbumIds, recomputeOrganizedFlag } from '../db/queries.js';
import { getUnlockedFolderKeys, isMediaIdLockedForRequest } from '../media/folderPrivacy.js';
import { getAllowedLibraryIds } from './auth.js';
import { albumScopeDenied } from '../db/queryFilters.js';
import { requirePositiveId, resolveScopedMediaIds } from './routeUtils.js';
import { collectionDeletionPreview, deletionMediaIds, type DeleteCollectionRequest } from './collectionDeletion.js';
import { assertEditSelection } from './mediaEdits.js';

function wouldCreateCycle(db: DatabaseSync, albumId: number, targetParentId: number | null): boolean {
  if (targetParentId === null) return false;
  return targetParentId === albumId || getDescendantAlbumIds(db, albumId).includes(targetParentId);
}

export const albumHasUnauthorizedMedia = albumScopeDenied;

export function registerAlbumRoutes(app: FastifyInstance, db: DatabaseSync): void {
  function addAlbumItems(albumId: number, mediaIds: number[], nowIso: string) {
    const stmt = db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?, ?, ?)');
    for (const mid of mediaIds) stmt.run(albumId, mid, nowIso);
  }

  function mutateAlbumMedia(req: FastifyRequest<{ Params: { id: string }; Body: { mediaIds: number[] } }>, reply: FastifyReply, mode: 'add' | 'remove') {
    const albumId = requirePositiveId(req.params.id, reply, '无效的相册 ID');
    if (!albumId) return;
    if (mode === 'add' && !db.prepare('SELECT id FROM albums WHERE id = ?').get(albumId)) {
      return reply.code(404).send({ error: '相册不存在' });
    }
    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    if (albumHasUnauthorizedMedia(db, [albumId], allowed, unlocked)) {
      return reply.code(403).send({ error: '该相册包含无权访问图库的照片，仅管理员可修改' });
    }
    const mediaIds = resolveScopedMediaIds(db, req.body?.mediaIds, allowed, unlocked, reply, {
      emptyError: '请提供有效的照片列表',
      lockedError: '所选照片位于已上锁的文件夹中，请先解锁',
      forbiddenError: '无权操作所选照片',
    });
    if (!mediaIds) return;

    const nowIso = new Date().toISOString();
    withTransaction(db, () => {
      if (mode === 'add') {
        addAlbumItems(albumId, mediaIds, nowIso);
        db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(nowIso, albumId);
      } else {
        const stmt = db.prepare('DELETE FROM album_media WHERE album_id = ? AND media_id = ?');
        for (const mid of mediaIds) stmt.run(albumId, mid);
      }
      recomputeOrganizedFlag(db, mediaIds);
    });
    return { ok: true, albums: getAlbumTree(db, allowed, unlocked) };
  }

  app.get('/api/albums', { config: { minRole: 'viewer' } }, async (req) => ({
    albums: getAlbumTree(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
  }));

  app.post<{ Body: { name: string; description?: string; parentId?: number | null; mediaIds?: number[];
    requireAll?: boolean; expectedEditPages?: string[] } }>('/api/albums', { config: { minRole: 'member' } }, async (req, reply) => {
    if (typeof req.body?.name !== 'string' || (req.body.description != null && typeof req.body.description !== 'string')) {
      return reply.code(400).send({ error: '相册名称和说明必须为文本' });
    }
    const name = req.body.name.trim();
    if (!name) return reply.code(400).send({ error: '相册名称不能为空' });

    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    let parentId: number | null = null;
    if (req.body.parentId !== undefined && req.body.parentId !== null) {
      const pid = requirePositiveId(req.body.parentId, reply, '无效的父级相册 ID');
      if (!pid) return;
      parentId = pid;
    }
    if (parentId !== null) {
      if (!db.prepare('SELECT id FROM albums WHERE id = ?').get(parentId)) return reply.code(404).send({ error: '父级相册不存在' });
      if (albumHasUnauthorizedMedia(db, [parentId], allowed, unlocked)) {
        return reply.code(403).send({ error: '无权修改该父相册层级' });
      }
    }

    const nowIso = new Date().toISOString();
    const requested = req.body.mediaIds;
    if (requested === undefined && (req.body.requireAll || req.body.expectedEditPages !== undefined)) {
      return reply.code(400).send({ error: '请选择有效的照片' });
    }
    const id = withTransaction(db, () => {
      let items: number[] = [];
      if (requested !== undefined) {
        if (!Array.isArray(requested) || !requested.length || requested.some(i => !Number.isSafeInteger(i) || i < 1)
            || new Set(requested).size !== requested.length) {
          reply.code(400).send({ error: '请选择有效的照片' });
          return null;
        }
        const scoped = resolveScopedMediaIds(db, requested, allowed, unlocked, reply, {
          lockedError: '所选照片位于已上锁的文件夹中，请先解锁',
          forbiddenError: '无权操作所选照片',
        });
        if (!scoped) return null;
        const active = db.prepare('SELECT COUNT(*) AS n FROM media WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))')
          .get(JSON.stringify(scoped)) as { n: number };
        if (scoped.length !== requested.length || toNumber(active.n) !== requested.length) {
          reply.code(409).send({ error: '所选照片或访问权限已变化，未创建精选集，请刷新后重试' });
          return null;
        }
        assertEditSelection(db, requested, scoped, req.body, allowed, unlocked);
        items = scoped;
      }
      const res = db.prepare('INSERT INTO albums (name, description, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(name, req.body.description?.trim() || null, parentId, nowIso, nowIso);
      const albumId = toNumber(res.lastInsertRowid);
      if (items.length) {
        addAlbumItems(albumId, items, nowIso);
        recomputeOrganizedFlag(db, items);
      }
      return albumId;
    });
    if (id === null) return;
    return reply.code(201).send({ id, addedCount: requested?.length, albums: getAlbumTree(db, allowed, unlocked) });
  });

  app.patch<{
    Params: { id: string };
    Body: { name?: string; description?: string | null; parentId?: number | null; coverMediaId?: number | null };
  }>('/api/albums/:id', { config: { minRole: 'member' } }, async (req, reply) => {
    const id = requirePositiveId(req.params.id, reply, '无效的相册 ID');
    if (!id) return;
    const existing = db.prepare('SELECT id, parent_id FROM albums WHERE id = ?').get(id);
    if (!existing) return reply.code(404).send({ error: '相册不存在' });

    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    if (albumHasUnauthorizedMedia(db, [id], allowed, unlocked)) {
      return reply.code(403).send({ error: '该相册包含无权访问图库的照片，仅管理员可修改' });
    }

    const body = req.body ?? {};
    const sets: string[] = [];
    const params: Array<string | number | null> = [];

    if ((body.name !== undefined && typeof body.name !== 'string') ||
        (body.description != null && typeof body.description !== 'string')) {
      return reply.code(400).send({ error: '相册名称和说明必须为文本' });
    }
    if (body.name !== undefined) {
      const name = body.name.trim();
      if (!name) return reply.code(400).send({ error: '相册名称不能为空' });
      sets.push('name = ?');
      params.push(name);
    }
    if (body.description !== undefined) {
      sets.push('description = ?');
      params.push(body.description ? body.description.trim() : null);
    }
    if (body.parentId !== undefined) {
      let pid: number | null = null;
      if (body.parentId !== null) {
        const parsedPid = requirePositiveId(body.parentId, reply, '无效的目标父相册 ID');
        if (!parsedPid) return;
        pid = parsedPid;
      }
      const oldParent = existing.parent_id === null ? null : toNumber(existing.parent_id);
      if (oldParent !== null && oldParent !== pid && albumHasUnauthorizedMedia(db, [oldParent], allowed, unlocked)) {
        return reply.code(403).send({ error: '无权修改原父相册层级' });
      }
      if (pid !== null) {
        if (!db.prepare('SELECT id FROM albums WHERE id = ?').get(pid)) return reply.code(404).send({ error: '目标父相册不存在' });
        if (wouldCreateCycle(db, id, pid)) return reply.code(400).send({ error: '不能将相册移动到自己或子相册下' });
        if (albumHasUnauthorizedMedia(db, [pid], allowed, unlocked)) {
          return reply.code(403).send({ error: '无权修改目标父相册层级' });
        }
      }
      sets.push('parent_id = ?');
      params.push(pid);
    }
    if (body.coverMediaId !== undefined) {
      if (body.coverMediaId === null) {
        sets.push('cover_media_id = ?');
        params.push(null);
      } else {
        const cid = requirePositiveId(body.coverMediaId, reply, '无效的封面照片 ID');
        if (!cid) return;
        const mediaRow = db.prepare('SELECT id, library_id FROM media WHERE id = ? AND deleted_at IS NULL').get(cid) as { id: number | bigint; library_id: number | bigint } | undefined;
        if (
          !mediaRow ||
          (allowed !== null && !allowed.includes(toNumber(mediaRow.library_id))) ||
          isMediaIdLockedForRequest(db, cid, unlocked)
        ) {
          return reply.code(403).send({ error: '无权使用该照片作为相册封面' });
        }
        sets.push('cover_media_id = ?');
        params.push(cid);
      }
    }

    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(new Date().toISOString(), id);
      db.prepare(`UPDATE albums SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }
    return { albums: getAlbumTree(db, allowed, unlocked) };
  });

  function loadAlbumForDeletion(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    const id = requirePositiveId(req.params.id, reply, '无效的相册 ID');
    if (!id) return null;
    const albumIds = getDescendantAlbumIds(db, id);
    if (!albumIds.length) {
      reply.code(404).send({ error: '相册不存在' });
      return null;
    }
    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    if (albumHasUnauthorizedMedia(db, [id], allowed, unlocked)) {
      reply.code(403).send({ error: '该相册包含无权访问图库的照片，仅管理员可删除' });
      return null;
    }
    return { id, allowed, unlocked, albumIds };
  }

  app.get<{ Params: { id: string } }>('/api/albums/:id/delete-preview', { config: { minRole: 'member' } }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return withTransaction(db, () => {
      const target = loadAlbumForDeletion(req, reply);
      if (!target) return;
      return collectionDeletionPreview(db, 'album', target.id, target.albumIds).preview;
    });
  });

  app.delete<DeleteCollectionRequest>('/api/albums/:id', { config: { minRole: 'member' } }, async (req, reply) => {
    const scope = withTransaction(db, () => {
      const target = loadAlbumForDeletion(req, reply);
      if (!target) return null;
      const { id, albumIds } = target;
      const mediaIds = deletionMediaIds(db, 'album', id, albumIds, req.query.expectedVersion, reply);
      if (!mediaIds) return null;
      db.prepare('DELETE FROM albums WHERE id = ?').run(id);
      recomputeOrganizedFlag(db, mediaIds);
      return target;
    });
    if (!scope) return;
    return { ok: true, albums: getAlbumTree(db, scope.allowed, scope.unlocked) };
  });

  app.post<{ Params: { id: string }; Body: { mediaIds: number[] } }>('/api/albums/:id/media', { config: { minRole: 'member' } }, (req, reply) => mutateAlbumMedia(req, reply, 'add'));
  app.delete<{ Params: { id: string }; Body: { mediaIds: number[] } }>('/api/albums/:id/media', { config: { minRole: 'member' } }, (req, reply) => mutateAlbumMedia(req, reply, 'remove'));
}
