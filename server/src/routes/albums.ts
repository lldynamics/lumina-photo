import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber, withTransaction } from '../db/connection.js';
import { getAlbumTree, getDescendantAlbumIds, recomputeOrganizedFlag } from '../db/queries.js';
import { getUnlockedFolderKeys, isMediaIdLockedForRequest } from '../media/folderPrivacy.js';
import { getAllowedLibraryIds } from './auth.js';
import { hasUnauthorizedLinkedMedia, requirePositiveId, resolveScopedMediaIds } from './routeUtils.js';

function wouldCreateCycle(db: DatabaseSync, albumId: number, targetParentId: number | null): boolean {
  if (targetParentId === null) return false;
  return targetParentId === albumId || getDescendantAlbumIds(db, albumId).includes(targetParentId);
}

export function albumHasUnauthorizedMedia(
  db: DatabaseSync,
  albumIds: number[],
  allowed: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): boolean {
  return hasUnauthorizedLinkedMedia(db, 'album_media', 'album_id', albumIds, allowed, unlockedKeys);
}

export function registerAlbumRoutes(app: FastifyInstance, db: DatabaseSync): void {
  function mutateAlbumMedia(req: FastifyRequest<{ Params: { id: string }; Body: { mediaIds: number[] } }>, reply: FastifyReply, mode: 'add' | 'remove') {
    const albumId = Number(req.params.id);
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
      lockedError: '所选照片位于已加密文件夹中，请先解锁',
      forbiddenError: '无权操作所选照片',
    });
    if (!mediaIds) return;

    const nowIso = new Date().toISOString();
    withTransaction(db, () => {
      if (mode === 'add') {
        const stmt = db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?, ?, ?)');
        for (const mid of mediaIds) stmt.run(albumId, mid, nowIso);
        db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(nowIso, albumId);
      } else {
        const stmt = db.prepare('DELETE FROM album_media WHERE album_id = ? AND media_id = ?');
        for (const mid of mediaIds) stmt.run(albumId, mid);
      }
      recomputeOrganizedFlag(db, mediaIds);
    });
    return { ok: true, albums: getAlbumTree(db, allowed, unlocked) };
  }

  app.get('/api/albums', async (req) => ({
    albums: getAlbumTree(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
  }));

  app.post<{ Body: { name: string; description?: string; parentId?: number | null } }>('/api/albums', async (req, reply) => {
    const name = req.body?.name?.trim();
    if (!name) return reply.code(400).send({ error: '相册名称不能为空' });

    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    const parentId = req.body.parentId !== undefined && req.body.parentId !== null ? Number(req.body.parentId) : null;
    if (parentId !== null) {
      if (!db.prepare('SELECT id FROM albums WHERE id = ?').get(parentId)) return reply.code(404).send({ error: '父级相册不存在' });
      if (albumHasUnauthorizedMedia(db, getDescendantAlbumIds(db, parentId), allowed, unlocked)) {
        return reply.code(403).send({ error: '无权修改该父相册层级' });
      }
    }

    const nowIso = new Date().toISOString();
    const res = db
      .prepare('INSERT INTO albums (name, description, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, req.body.description?.trim() || null, parentId, nowIso, nowIso);

    return reply.code(201).send({ id: toNumber(res.lastInsertRowid), albums: getAlbumTree(db, allowed, unlocked) });
  });

  app.patch<{
    Params: { id: string };
    Body: { name?: string; description?: string | null; parentId?: number | null; coverMediaId?: number | null };
  }>('/api/albums/:id', async (req, reply) => {
    const id = requirePositiveId(req.params.id, reply, '无效的相册 ID');
    if (!id) return;
    const existing = db.prepare('SELECT id, parent_id FROM albums WHERE id = ?').get(id);
    if (!existing) return reply.code(404).send({ error: '相册不存在' });

    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    if (albumHasUnauthorizedMedia(db, getDescendantAlbumIds(db, id), allowed, unlocked)) {
      return reply.code(403).send({ error: '该相册包含无权访问图库的照片，仅管理员可修改' });
    }

    const body = req.body ?? {};
    const sets: string[] = [];
    const params: Array<string | number | null> = [];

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
      const pid = body.parentId === null ? null : Number(body.parentId);
      const oldParent = existing.parent_id === null ? null : toNumber(existing.parent_id);
      if (oldParent !== null && oldParent !== pid && albumHasUnauthorizedMedia(db, getDescendantAlbumIds(db, oldParent), allowed, unlocked)) {
        return reply.code(403).send({ error: '无权修改原父相册层级' });
      }
      if (pid !== null) {
        if (!db.prepare('SELECT id FROM albums WHERE id = ?').get(pid)) return reply.code(404).send({ error: '目标父相册不存在' });
        if (wouldCreateCycle(db, id, pid)) return reply.code(400).send({ error: '不能将相册移动到自己或子相册下' });
        if (albumHasUnauthorizedMedia(db, getDescendantAlbumIds(db, pid), allowed, unlocked)) {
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
        if (!mediaRow) return reply.code(404).send({ error: '指定的封面照片不存在' });
        if (allowed !== null && !allowed.includes(toNumber(mediaRow.library_id))) {
          return reply.code(403).send({ error: '无权使用该照片作为相册封面' });
        }
        if (isMediaIdLockedForRequest(db, cid, unlocked)) {
          return reply.code(403).send({ error: '该照片位于已加密文件夹中，请先解锁', folderLocked: true });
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

  app.delete<{ Params: { id: string } }>('/api/albums/:id', async (req, reply) => {
    const id = requirePositiveId(req.params.id, reply, '无效的相册 ID');
    if (!id) return;
    if (!db.prepare('SELECT id FROM albums WHERE id = ?').get(id)) return reply.code(404).send({ error: '相册不存在' });

    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    const albumIds = getDescendantAlbumIds(db, id);
    if (albumHasUnauthorizedMedia(db, albumIds, allowed, unlocked)) {
      return reply.code(403).send({ error: '该相册包含无权访问图库的照片，仅管理员可删除' });
    }

    withTransaction(db, () => {
      const ph = albumIds.map(() => '?').join(',');
      const affectedRows = db.prepare(`SELECT DISTINCT media_id FROM album_media WHERE album_id IN (${ph})`).all(...albumIds) as Array<{ media_id: number | bigint }>;
      db.prepare('DELETE FROM albums WHERE id = ?').run(id);
      recomputeOrganizedFlag(db, affectedRows.map((r) => toNumber(r.media_id)));
    });
    return { ok: true, albums: getAlbumTree(db, allowed, unlocked) };
  });

  app.post<{ Params: { id: string }; Body: { mediaIds: number[] } }>('/api/albums/:id/media', (req, reply) => mutateAlbumMedia(req, reply, 'add'));
  app.delete<{ Params: { id: string }; Body: { mediaIds: number[] } }>('/api/albums/:id/media', (req, reply) => mutateAlbumMedia(req, reply, 'remove'));
}
