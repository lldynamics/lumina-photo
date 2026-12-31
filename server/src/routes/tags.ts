import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { buildScopedMediaFilter, getTagsWithCounts, recomputeOrganizedFlag, syncMediaFtsBatch } from '../db/queries.js';
import { getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { getAllowedLibraryIds, getPersonalTagOwner, getRequestAuth } from './auth.js';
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

  function catalog(req: FastifyRequest, spaces: boolean) {
    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    const owner = spaces ? getPersonalTagOwner(req) : undefined;
    const tags = getTagsWithCounts(db, allowed, unlocked, owner).map(tag => ({ ...tag, space: tag.space ?? 'shared' }));
    return { tags, owner, allowed, unlocked };
  }

  function listing(req: FastifyRequest, spaces: boolean) {
    const { tags } = catalog(req, spaces);
    return spaces ? { tags, tagSpacesSupported: true } : { tags: tags.map(({ id, path, color, itemCount, createdAt }) =>
      ({ id, path, color, itemCount, createdAt })) };
  }

  // Paths describe a hierarchy only within the caller's visible space. A
  // hidden descendant must neither join a cascade nor change its outcome.
  function loadAuthorizedTag(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, spaces: boolean) {
    const id = requirePositiveId(req.params.id, reply, '无效的标签 ID');
    if (!id) return null;
    const { tags, allowed, unlocked } = catalog(req, spaces);
    const root = tags.find(tag => tag.id === id);
    if (!root) {
      reply.code(404).send({ error: '标签不存在' });
      return null;
    }
    const peers = tags.filter(tag => tag.space === root.space);
    const prefix = root.path + '/';
    const branch = peers.filter(tag => tag.id === id || tag.path.startsWith(prefix));
    // After an unlock, two formerly isolated names can both be visible.
    // Do not assign their descendants to an arbitrary root.
    if (branch.length > 1 && peers.some(tag => tag.id !== id && tag.path === root.path)) {
      reply.code(409).send({ error: '同名标签的子级归属不明确，请先单独整理子级' });
      return null;
    }
    const tagIds = branch.map(tag => tag.id);
    if (tagScopeDenied(tagIds, allowed, unlocked)) {
      reply.code(403).send({ error: '无法操作该标签，请确认当前访问权限' });
      return null;
    }
    return { id, root, peers, branch, tagIds };
  }

  app.get<{ Querystring: { spaces?: string } }>('/api/tags', { config: { minRole: 'viewer' } }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return listing(req, req.query.spaces === '1');
  });

  // An old service would ignore an unknown JSON field and publish a personal
  // label. Use distinct mutation paths so that protocol downgrade fails closed.
  for (const spaces of [false, true]) {
    const base = spaces ? '/api/tags/spaces' : '/api/tags';
    const options = { config: { minRole: 'member' as const } };
    type TagBody = { path?: string; color?: string | null; space?: string };
    app.post<{ Body: TagBody }>(base, options, async (req, reply) => {
      const body = req.body;
      if (typeof body?.path !== 'string' || (body.color != null && typeof body.color !== 'string')) {
        return reply.code(400).send({ error: '标签路径和颜色必须为文本' });
      }
      const tagPath = normalizeTagPath(body.path);
      if (!tagPath) return reply.code(400).send({ error: '标签路径不能为空' });
      const space = body.space === undefined ? 'shared' : body.space;
      if (space !== 'shared' && !(spaces && space === 'personal')) {
        return reply.code(400).send({ error: '无效的标签空间' });
      }
      const release = reservePath(req, reply);
      if (!release) return;
      const created = withTransaction(db, () => {
        const { tags, owner } = catalog(req, spaces);
        if (space === 'personal' && owner === undefined) return null;
        if (tags.some(tag => tag.space === space && tag.path === tagPath)) return false;
        const res = db.prepare('INSERT INTO tags (path, color, space, created_at) VALUES (?, ?, ?, ?)')
          .run(tagPath, body.color?.trim() || null, space === 'shared' ? space : 'personal:' + owner, new Date().toISOString());
        return toNumber(res.lastInsertRowid);
      });
      if (created === null) return reply.code(403).send({ error: '请先登录' });
      if (created === false) return reply.code(409).send({ error: pathConflict });
      release();
      return reply.code(201).send({ id: created, ...listing(req, spaces) });
    });

    app.patch<{ Params: { id: string }; Body: TagBody }>(base + '/:id', options, async (req, reply) => {
      const body = req.body ?? {};
      if (body.space !== undefined || (body.path !== undefined && typeof body.path !== 'string') ||
          (body.color != null && typeof body.color !== 'string')) {
        return reply.code(400).send({ error: '仅可修改标签路径和颜色，且须为文本' });
      }
      const release = body.path === undefined ? undefined : reservePath(req, reply);
      if (release === null) return;
      try {
        const updated = withTransaction(db, () => {
          const target = loadAuthorizedTag(req, reply, spaces);
          if (!target) return false;
          const { id, root, peers, branch, tagIds } = target;
          if (body.color !== undefined) {
            db.prepare('UPDATE tags SET color = ? WHERE id = ?').run(body.color?.trim() || null, id);
          }
          if (body.path !== undefined) {
            const newPath = normalizeTagPath(body.path);
            if (!newPath) throw Object.assign(new Error('标签路径不能为空'), { statusCode: 400 });
            if (newPath !== root.path) {
              const moving = new Set(tagIds);
              const occupied = new Set(peers.filter(tag => !moving.has(tag.id)).map(tag => tag.path));
              const update = db.prepare('UPDATE tags SET path = ? WHERE id = ?');
              for (const tag of branch) {
                const path = newPath + tag.path.slice(root.path.length);
                if (occupied.has(path)) throw Object.assign(new Error(pathConflict), { statusCode: 409 });
                update.run(path, tag.id);
              }
              if (root.space === 'shared') {
                const rows = db.prepare('SELECT DISTINCT media_id FROM media_tags WHERE tag_id IN (SELECT value FROM json_each(?))')
                  .all(JSON.stringify(tagIds));
                syncMediaFtsBatch(db, rows.map(row => toNumber(row.media_id)));
              }
            }
          }
          return true;
        });
        if (!updated) {
          release?.();
          return;
        }
      } catch (err) {
        return sendRouteError(reply, err);
      }
      release?.();
      return listing(req, spaces);
    });

    app.get<{ Params: { id: string } }>(base + '/:id/delete-preview', options, async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return withTransaction(db, () => {
        const target = loadAuthorizedTag(req, reply, spaces);
        if (!target) return;
        return collectionDeletionPreview(db, 'tag', target.id, target.tagIds).preview;
      });
    });

    app.delete<DeleteCollectionRequest>(base + '/:id', options, async (req, reply) => {
      const deleted = withTransaction(db, () => {
        const target = loadAuthorizedTag(req, reply, spaces);
        if (!target) return false;
        const { id, tagIds, root } = target;
        const mediaIds = deletionMediaIds(db, 'tag', id, tagIds, req.query.expectedVersion, reply);
        if (!mediaIds) return false;
        db.prepare('DELETE FROM tags WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(tagIds));
        if (root.space !== 'personal') recomputeOrganizedFlag(db, mediaIds);
        if (root.space === 'shared') syncMediaFtsBatch(db, mediaIds);
        return true;
      });
      if (!deleted) return;
      return { ok: true, ...listing(req, spaces) };
    });
  }
}
