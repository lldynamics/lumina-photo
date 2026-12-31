import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { buildScopedMediaFilter, getTagsWithCounts, recomputeOrganizedFlag, syncMediaFtsBatch } from '../db/queries.js';
import { getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { getAllowedLibraryIds, getRequestAuth } from './auth.js';
import { extractClientIp, rateLimitAddress, SlidingWindowRateLimiter } from '../services/cryptoAuth.js';
import { normalizeTagPath } from './media.js';
import { requirePositiveId, sendRouteError } from './routeUtils.js';
import { collectionDeletionPreview, deletionMediaIds, type DeleteCollectionRequest } from './collectionDeletion.js';

export function registerTagRoutes(app: FastifyInstance, db: DatabaseSync, cfg: Pick<AppConfig, 'trustProxy' | 'proxyIpHeader' | 'trustedProxyIps'> = { trustProxy: false }): void {
  const pathConflict = '无法使用该标签路径，请更换名称';
  const pathLimit = new SlidingWindowRateLimiter(30, 5 * 60_000);
  const pathIpLimit = new SlidingWindowRateLimiter(90, 5 * 60_000);
  function reservePath(req: FastifyRequest, reply: FastifyReply) {
    const ip = pathIpLimit.reserve(rateLimitAddress(extractClientIp(req, cfg)));
    const actor = ip && pathLimit.reserve(String(getRequestAuth(req)?.currentUser?.id ?? 'owner'));
    if (!ip || !actor) {
      reply.code(429).send({ error: '标签操作过于频繁，请稍后重试' });
      return null;
    }
    return () => { actor(); ip(); };
  }

  // A subtree rename or deletion affects every attached photo, even if the
  // caller can see a subset. Match the global privacy scope of getTagsWithCounts.
  function tagScopeDenied(ids: number[], allowed: number[] | null, unlocked: ReadonlySet<string>) {
    const scope = buildScopedMediaFilter(db, 'm', allowed, { kind: 'global', unlockedKeys: unlocked });
    if (!scope.hasScope) return false;
    return Boolean(db.prepare(`SELECT 1 FROM media_tags mt JOIN media m ON m.id = mt.media_id
      WHERE mt.tag_id IN (SELECT value FROM json_each(?)) AND NOT (1 ${scope.andSql}) LIMIT 1`)
      .get(JSON.stringify(ids), ...scope.params));
  }

  function loadAuthorizedTag(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    const id = requirePositiveId(req.params.id, reply, '无效的标签 ID');
    if (!id) return null;
    const existing = db.prepare('SELECT id, path FROM tags WHERE id = ?').get(id) as { id: number | bigint; path: string } | undefined;
    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    const tagIds = existing ? db.prepare('SELECT id FROM tags WHERE id = ? OR instr(path, ?) = 1')
      .all(id, `${existing.path}/`).map(r => toNumber(r.id)) : [];
    const denied = tagScopeDenied(tagIds, allowed, unlocked);
    if (!existing || (denied && !getTagsWithCounts(db, allowed, unlocked).some(tag => tag.id === id))) {
      reply.code(404).send({ error: '标签不存在' });
      return null;
    }
    if (denied) {
      reply.code(403).send({ error: '无法操作该标签，请确认当前访问权限' });
      return null;
    }
    return { id, existing, allowed, unlocked, tagIds };
  }

  app.get('/api/tags', { config: { minRole: 'viewer' } }, async (req) => ({
    tags: getTagsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
  }));

  app.post<{ Body: { path: string; color?: string | null } }>('/api/tags', { config: { minRole: 'member' } }, async (req, reply) => {
    if (typeof req.body?.path !== 'string' || (req.body.color != null && typeof req.body.color !== 'string')) {
      return reply.code(400).send({ error: '标签路径和颜色必须为文本' });
    }
    const tagPath = normalizeTagPath(req.body.path);
    if (!tagPath) return reply.code(400).send({ error: '标签路径不能为空' });
    const release = reservePath(req, reply);
    if (!release) return;
    if (db.prepare('SELECT id FROM tags WHERE path = ?').get(tagPath)) {
      return reply.code(409).send({ error: pathConflict });
    }
    const res = db.prepare('INSERT INTO tags (path, color, created_at) VALUES (?, ?, ?)').run(tagPath, req.body.color?.trim() || null, new Date().toISOString());
    release();
    return reply.code(201).send({
      id: toNumber(res.lastInsertRowid),
      tags: getTagsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
    });
  });

  app.patch<{ Params: { id: string }; Body: { path?: string; color?: string | null } }>('/api/tags/:id', { config: { minRole: 'member' } }, async (req, reply) => {
    const target = loadAuthorizedTag(req, reply);
    if (!target) return;
    const { id, existing, allowed, unlocked } = target;
    const body = req.body ?? {};
    if ((body.path !== undefined && typeof body.path !== 'string') || (body.color != null && typeof body.color !== 'string')) {
      return reply.code(400).send({ error: '标签路径和颜色必须为文本' });
    }
    const release = body.path === undefined ? undefined : reservePath(req, reply);
    if (release === null) return;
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
            const descendants = db.prepare(`SELECT id, path FROM tags WHERE instr(path, ?) = 1`).all(`${oldPath}/`) as Array<{ id: number | bigint; path: string }>;
            const movingIds = new Set<number>([id, ...descendants.map((d) => toNumber(d.id))]);
            const conflictRow = db.prepare('SELECT id FROM tags WHERE path = ?').get(newPath) as { id: number | bigint } | undefined;
            if (conflictRow && !movingIds.has(toNumber(conflictRow.id))) {
              throw Object.assign(new Error(pathConflict), { statusCode: 409 });
            }
            const planned: Array<{ id: number; oldPath: string; targetPath: string }> = [
              { id, oldPath, targetPath: newPath },
              ...descendants.map((d) => ({
                id: toNumber(d.id),
                oldPath: d.path,
                targetPath: `${newPath}${d.path.slice(oldPath.length)}`,
              })),
            ];
            for (const entry of planned.slice(1)) {
              const hit = db.prepare('SELECT id FROM tags WHERE path = ?').get(entry.targetPath) as { id: number | bigint } | undefined;
              if (hit && !movingIds.has(toNumber(hit.id))) {
                throw Object.assign(new Error(pathConflict), { statusCode: 409 });
              }
            }
            // Order updates so shifting an overlapping ancestor/descendant chain (e.g. a/b -> a, a/b/b -> a/b)
            // never collides mid-transaction on the UNIQUE(path) index.
            planned.sort((a, b) => (newPath.length < oldPath.length ? a.oldPath.length - b.oldPath.length : b.oldPath.length - a.oldPath.length));
            const upd = db.prepare('UPDATE tags SET path = ? WHERE id = ?');
            const changedTagIds: number[] = [];
            for (const entry of planned) {
              changedTagIds.push(entry.id);
              upd.run(entry.targetPath, entry.id);
            }
            const mediaRows = db.prepare(`SELECT DISTINCT media_id FROM media_tags WHERE tag_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(changedTagIds)) as Array<{ media_id: number | bigint }>;
            syncMediaFtsBatch(db, mediaRows.map((r) => toNumber(r.media_id)));
          }
        }
      });
    } catch (err) {
      return sendRouteError(reply, err);
    }
    release?.();
    return { tags: getTagsWithCounts(db, allowed, unlocked) };
  });

  app.get<{ Params: { id: string } }>('/api/tags/:id/delete-preview', { config: { minRole: 'member' } }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return withTransaction(db, () => {
      const target = loadAuthorizedTag(req, reply);
      if (!target) return;
      return collectionDeletionPreview(db, 'tag', target.id, target.tagIds).preview;
    });
  });

  app.delete<DeleteCollectionRequest>('/api/tags/:id', { config: { minRole: 'member' } }, async (req, reply) => {
    const scope = withTransaction(db, () => {
      const target = loadAuthorizedTag(req, reply);
      if (!target) return null;
      const { id, tagIds } = target;
      const mediaIds = deletionMediaIds(db, 'tag', id, tagIds, req.query.expectedVersion, reply);
      if (!mediaIds) return null;
      db.prepare(`DELETE FROM tags WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(tagIds));
      recomputeOrganizedFlag(db, mediaIds);
      syncMediaFtsBatch(db, mediaIds);
      return target;
    });
    if (!scope) return;
    return { ok: true, tags: getTagsWithCounts(db, scope.allowed, scope.unlocked) };
  });
}
