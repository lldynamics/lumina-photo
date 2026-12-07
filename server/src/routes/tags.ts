import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber, withTransaction } from '../db/connection.js';
import { escapeLike, getTagsWithCounts, recomputeOrganizedFlag, syncMediaFtsBatch } from '../db/queries.js';
import { getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { getAllowedLibraryIds } from './auth.js';
import { normalizeTagPath } from './media.js';
import { hasUnauthorizedLinkedMedia, requirePositiveId, sendRouteError } from './routeUtils.js';

export function registerTagRoutes(app: FastifyInstance, db: DatabaseSync): void {
  function loadAuthorizedTag(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, verb: string) {
    const id = requirePositiveId(req.params.id, reply, '无效的标签 ID');
    if (!id) return null;
    const existing = db.prepare('SELECT id, path FROM tags WHERE id = ?').get(id) as { id: number | bigint; path: string } | undefined;
    if (!existing) {
      reply.code(404).send({ error: '标签不存在' });
      return null;
    }
    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    const tagIds = (db.prepare(`SELECT id FROM tags WHERE id = ? OR path LIKE ? ESCAPE '\\'`).all(id, `${escapeLike(existing.path)}/%`) as Array<{ id: number | bigint }>).map((r) => toNumber(r.id));
    if (hasUnauthorizedLinkedMedia(db, 'media_tags', 'tag_id', tagIds, allowed, unlocked)) {
      reply.code(403).send({ error: `该标签关联了无权访问图库的照片，仅管理员可${verb}` });
      return null;
    }
    return { id, existing, allowed, unlocked, tagIds };
  }

  app.get('/api/tags', async (req) => ({
    tags: getTagsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
  }));

  app.post<{ Body: { path: string; color?: string | null } }>('/api/tags', async (req, reply) => {
    const tagPath = normalizeTagPath(req.body?.path ?? '');
    if (!tagPath) return reply.code(400).send({ error: '标签路径不能为空' });
    if (db.prepare('SELECT id FROM tags WHERE path = ?').get(tagPath)) {
      return reply.code(409).send({ error: '该标签已存在' });
    }
    const res = db.prepare('INSERT INTO tags (path, color, created_at) VALUES (?, ?, ?)').run(tagPath, req.body.color?.trim() || null, new Date().toISOString());
    return reply.code(201).send({
      id: toNumber(res.lastInsertRowid),
      tags: getTagsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
    });
  });

  app.patch<{ Params: { id: string }; Body: { path?: string; color?: string | null } }>('/api/tags/:id', async (req, reply) => {
    const target = loadAuthorizedTag(req, reply, '修改');
    if (!target) return;
    const { id, existing, allowed, unlocked } = target;
    const body = req.body ?? {};
    try {
      withTransaction(db, () => {
        if (body.color !== undefined) {
          db.prepare('UPDATE tags SET color = ? WHERE id = ?').run(body.color?.trim() || null, id);
        }
        if (body.path !== undefined) {
          const newPath = normalizeTagPath(body.path);
          if (!newPath) throw Object.assign(new Error('标签路径不能为空'), { statusCode: 400 });
          const oldPath = existing.path;
          if (newPath !== oldPath) {
            if (db.prepare('SELECT id FROM tags WHERE path = ? AND id != ?').get(newPath, id)) {
              throw Object.assign(new Error(`目标标签「${newPath}」已存在`), { statusCode: 409 });
            }
            const descendants = db.prepare(`SELECT id, path FROM tags WHERE path LIKE ? ESCAPE '\\'`).all(`${escapeLike(oldPath)}/%`) as Array<{ id: number | bigint; path: string }>;
            for (const d of descendants) {
              const targetDesc = `${newPath}${d.path.slice(oldPath.length)}`;
              if (db.prepare('SELECT id FROM tags WHERE path = ? AND id != ?').get(targetDesc, toNumber(d.id))) {
                throw Object.assign(new Error(`子标签路径冲突：「${targetDesc}」已存在`), { statusCode: 409 });
              }
            }
            db.prepare('UPDATE tags SET path = ? WHERE id = ?').run(newPath, id);
            const upd = db.prepare('UPDATE tags SET path = ? WHERE id = ?');
            const changedTagIds = [id];
            for (const d of descendants) {
              const did = toNumber(d.id);
              changedTagIds.push(did);
              upd.run(`${newPath}${d.path.slice(oldPath.length)}`, did);
            }
            const ph = changedTagIds.map(() => '?').join(',');
            const mediaRows = db.prepare(`SELECT DISTINCT media_id FROM media_tags WHERE tag_id IN (${ph})`).all(...changedTagIds) as Array<{ media_id: number | bigint }>;
            syncMediaFtsBatch(db, mediaRows.map((r) => toNumber(r.media_id)));
          }
        }
      });
    } catch (err) {
      return sendRouteError(reply, err);
    }
    return { tags: getTagsWithCounts(db, allowed, unlocked) };
  });

  app.delete<{ Params: { id: string } }>('/api/tags/:id', async (req, reply) => {
    const target = loadAuthorizedTag(req, reply, '删除');
    if (!target) return;
    const { allowed, unlocked, tagIds } = target;
    withTransaction(db, () => {
      const ph = tagIds.map(() => '?').join(',');
      const mediaIds = (db.prepare(`SELECT DISTINCT media_id FROM media_tags WHERE tag_id IN (${ph})`).all(...tagIds) as Array<{ media_id: number | bigint }>).map((r) => toNumber(r.media_id));
      db.prepare(`DELETE FROM tags WHERE id IN (${ph})`).run(...tagIds);
      recomputeOrganizedFlag(db, mediaIds);
      syncMediaFtsBatch(db, mediaIds);
    });
    return { ok: true, tags: getTagsWithCounts(db, allowed, unlocked) };
  });
}
