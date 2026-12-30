import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import { invalidSavedFilter, parseStoredMediaFilter } from '../db/queryFilters.js';
import { getSmartAlbumsWithCounts, isSmartAlbumFilterVisible, sanitizeMediaFilterParams } from '../db/queries.js';
import { getUnlockedFolderKeys, listFolderPrivacyRules } from '../media/folderPrivacy.js';
import { getAllowedLibraryIds, getRequestAuth, isGlobalAdmin } from './auth.js';
import { requirePositiveId } from './routeUtils.js';

export function registerSmartAlbumRoutes(app: FastifyInstance, db: DatabaseSync): void {
  const filterVisible = (req: FastifyRequest, json: string) => {
    const filter = parseStoredMediaFilter(json);
    // Corrupt rules cannot safely be assigned to a scope. Allow the owner
    // to repair/remove one by ID without exposing it through the list.
    if (!filter) return isGlobalAdmin(req) && getRequestAuth(req)?.currentUser?.id === null;
    return isSmartAlbumFilterVisible(db, filter, getAllowedLibraryIds(req), getUnlockedFolderKeys(req), listFolderPrivacyRules(db));
  };

  function validateAndSanitizeFilter(
    req: FastifyRequest,
    reply: FastifyReply,
    rawFilter: unknown,
    opts: { allowAutoScope: boolean; scopeErr: string },
  ) {
    if (invalidSavedFilter(rawFilter)) {
      reply.code(400).send({ error: '无效的文件夹路径或搜索条件' });
      return null;
    }
    const allowed = getAllowedLibraryIds(req);
    const unlocked = getUnlockedFolderKeys(req);
    const filter = sanitizeMediaFilterParams(rawFilter);
    if (allowed !== null) {
      if (opts.allowAutoScope && filter.libraryId === undefined && allowed.length === 1) filter.libraryId = allowed[0];
      if (filter.libraryId === undefined || !allowed.includes(filter.libraryId)) {
        reply.code(403).send({ error: opts.scopeErr });
        return null;
      }
    }
    if (!isSmartAlbumFilterVisible(db, filter, allowed, unlocked, listFolderPrivacyRules(db))) {
      reply.code(403).send({ error: '无权引用该相册或未解锁的文件夹' });
      return null;
    }
    return filter;
  }

  app.get('/api/smart-albums', { config: { minRole: 'viewer' } }, async (req) => ({
    smartAlbums: getSmartAlbumsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
  }));

  app.post<{ Body: { name?: string; icon?: string; filter?: unknown } }>('/api/smart-albums', { config: { minRole: 'member' } }, async (req, reply) => {
    if (typeof req.body?.name !== 'string') return reply.code(400).send({ error: '智能相册名称不能为空且不能超过 80 个字符' });
    const name = req.body.name.trim();
    if (!name || name.length > 80) return reply.code(400).send({ error: '智能相册名称不能为空且不能超过 80 个字符' });
    if (req.body?.icon !== undefined && typeof req.body.icon !== 'string') {
      return reply.code(400).send({ error: '无效的智能相册图标' });
    }
    const icon = (req.body?.icon ?? 'sparkles').trim() || 'sparkles';
    const filter = validateAndSanitizeFilter(req, reply, req.body?.filter, {
      allowAutoScope: true,
      scopeErr: '受限成员创建智能相册必须指定已授权图库范围',
    });
    if (!filter) return;

    const nowIso = new Date().toISOString();
    const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS mx FROM smart_albums').get() as { mx: number | bigint };
    const res = db
      .prepare('INSERT INTO smart_albums (name, icon, filter_json, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, icon, JSON.stringify(filter), toNumber(maxRow.mx) + 1, nowIso, nowIso);

    return { id: toNumber(res.lastInsertRowid), smartAlbums: getSmartAlbumsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)) };
  });

  app.patch<{ Params: { id: string }; Body: { name?: string; icon?: string; filter?: unknown } }>(
    '/api/smart-albums/:id',
    { config: { minRole: 'member' } }, async (req, reply) => {
      const id = requirePositiveId(req.params.id, reply, '无效的智能相册 ID');
      if (!id) return;
      const existing = db.prepare('SELECT id, filter_json FROM smart_albums WHERE id = ?').get(id) as { id: number | bigint; filter_json: string } | undefined;
      if (!existing) return reply.code(404).send({ error: '智能相册不存在' });
      if (!filterVisible(req, existing.filter_json)) return reply.code(403).send({ error: '无权修改该智能相册' });

      const body = req.body ?? {};
      const sets: string[] = [];
      const params: Array<string | number> = [];

      if (body.name !== undefined) {
        if (typeof body.name !== 'string') return reply.code(400).send({ error: '智能相册名称不能为空且不能超过 80 个字符' });
        const name = body.name.trim();
        if (!name || name.length > 80) return reply.code(400).send({ error: '智能相册名称不能为空且不能超过 80 个字符' });
        sets.push('name = ?');
        params.push(name);
      }
      if (body.icon !== undefined) {
        if (typeof body.icon !== 'string') return reply.code(400).send({ error: '无效的智能相册图标' });
        sets.push('icon = ?');
        params.push(body.icon.trim() || 'sparkles');
      }
      if (body.filter !== undefined) {
        const sanitized = validateAndSanitizeFilter(req, reply, body.filter, {
          allowAutoScope: false,
          scopeErr: '无权将智能相册范围设为未授权图库或全局',
        });
        if (!sanitized) return;
        sets.push('filter_json = ?');
        params.push(JSON.stringify(sanitized));
      }

      if (sets.length > 0) {
        sets.push('updated_at = ?');
        params.push(new Date().toISOString(), id);
        db.prepare(`UPDATE smart_albums SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      }

      return { smartAlbums: getSmartAlbumsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)) };
    },
  );

  app.delete<{ Params: { id: string } }>('/api/smart-albums/:id', { config: { minRole: 'member' } }, async (req, reply) => {
    const id = requirePositiveId(req.params.id, reply, '无效的智能相册 ID');
    if (!id) return;
    const existing = db.prepare('SELECT filter_json FROM smart_albums WHERE id = ?').get(id) as { filter_json: string } | undefined;
    if (!existing) return reply.code(404).send({ error: '智能相册不存在' });
    if (!filterVisible(req, existing.filter_json)) return reply.code(403).send({ error: '无权删除该智能相册' });
    db.prepare('DELETE FROM smart_albums WHERE id = ?').run(id);
    return { ok: true, smartAlbums: getSmartAlbumsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)) };
  });
}
