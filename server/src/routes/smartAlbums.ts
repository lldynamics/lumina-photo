import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import { getDescendantAlbumIds, getSmartAlbumsWithCounts, isSmartAlbumFilterVisible, sanitizeMediaFilterParams } from '../db/queries.js';
import { getUnlockedFolderKeys, listFolderPrivacyRules } from '../media/folderPrivacy.js';
import { albumHasUnauthorizedMedia } from './albums.js';
import { getAllowedLibraryIds } from './auth.js';
import { requirePositiveId } from './routeUtils.js';

function hasInvalidFolderPath(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const fp = (raw as Record<string, unknown>).folderPath;
  if (typeof fp !== 'string' || fp === '') return false;
  const clean = fp.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '').trim();
  return !clean || clean.split('/').some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'));
}

export function registerSmartAlbumRoutes(app: FastifyInstance, db: DatabaseSync): void {
  const filterVisible = (req: FastifyRequest, filter: ReturnType<typeof sanitizeMediaFilterParams>) =>
    isSmartAlbumFilterVisible(filter, getAllowedLibraryIds(req), getUnlockedFolderKeys(req), listFolderPrivacyRules(db));

  const parseStoredFilter = (raw: string) => {
    try {
      return sanitizeMediaFilterParams(JSON.parse(raw));
    } catch {
      return {};
    }
  };

  function validateAndSanitizeFilter(
    req: FastifyRequest,
    reply: FastifyReply,
    rawFilter: unknown,
    opts: { allowAutoScope: boolean; scopeErr: string },
  ) {
    if (hasInvalidFolderPath(rawFilter)) {
      reply.code(400).send({ error: '无效的文件夹路径' });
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
    if (filter.albumId !== undefined) {
      const albumScope = filter.includeSubAlbums === false ? [filter.albumId] : getDescendantAlbumIds(db, filter.albumId);
      if (albumHasUnauthorizedMedia(db, albumScope, allowed, unlocked)) {
        reply.code(403).send({ error: '无权引用包含未授权图库或已加密文件夹媒体的相册' });
        return null;
      }
    }
    if (!isSmartAlbumFilterVisible(filter, allowed, unlocked, listFolderPrivacyRules(db))) {
      reply.code(403).send({ error: '无权引用未解锁的文件夹' });
      return null;
    }
    return filter;
  }

  app.get('/api/smart-albums', async (req) => ({
    smartAlbums: getSmartAlbumsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
  }));

  app.post<{ Body: { name?: string; icon?: string; filter?: unknown } }>('/api/smart-albums', async (req, reply) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name || name.length > 80) return reply.code(400).send({ error: '智能相册名称不能为空且不能超过 80 个字符' });
    const filter = validateAndSanitizeFilter(req, reply, req.body?.filter, {
      allowAutoScope: true,
      scopeErr: '受限成员创建智能相册必须指定已授权图库范围',
    });
    if (!filter) return;

    const nowIso = new Date().toISOString();
    const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS mx FROM smart_albums').get() as { mx: number | bigint };
    const res = db
      .prepare('INSERT INTO smart_albums (name, icon, filter_json, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, String(req.body?.icon ?? 'sparkles').trim() || 'sparkles', JSON.stringify(filter), toNumber(maxRow.mx) + 1, nowIso, nowIso);

    return { id: toNumber(res.lastInsertRowid), smartAlbums: getSmartAlbumsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)) };
  });

  app.patch<{ Params: { id: string }; Body: { name?: string; icon?: string; filter?: unknown } }>(
    '/api/smart-albums/:id',
    async (req, reply) => {
      const id = requirePositiveId(req.params.id, reply, '无效的智能相册 ID');
      if (!id) return;
      const existing = db.prepare('SELECT id, filter_json FROM smart_albums WHERE id = ?').get(id) as { id: number | bigint; filter_json: string } | undefined;
      if (!existing) return reply.code(404).send({ error: '智能相册不存在' });
      if (!filterVisible(req, parseStoredFilter(existing.filter_json))) return reply.code(403).send({ error: '无权修改该智能相册' });

      const body = req.body ?? {};
      const sets: string[] = [];
      const params: Array<string | number> = [];

      if (body.name !== undefined) {
        const name = String(body.name).trim();
        if (!name || name.length > 80) return reply.code(400).send({ error: '智能相册名称不能为空且不能超过 80 个字符' });
        sets.push('name = ?');
        params.push(name);
      }
      if (body.icon !== undefined) {
        sets.push('icon = ?');
        params.push(String(body.icon).trim() || 'sparkles');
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

  app.delete<{ Params: { id: string } }>('/api/smart-albums/:id', async (req, reply) => {
    const id = requirePositiveId(req.params.id, reply, '无效的智能相册 ID');
    if (!id) return;
    const existing = db.prepare('SELECT filter_json FROM smart_albums WHERE id = ?').get(id) as { filter_json: string } | undefined;
    if (!existing) return reply.code(404).send({ error: '智能相册不存在' });
    if (!filterVisible(req, parseStoredFilter(existing.filter_json))) return reply.code(403).send({ error: '无权删除该智能相册' });
    db.prepare('DELETE FROM smart_albums WHERE id = ?').run(id);
    return { ok: true, smartAlbums: getSmartAlbumsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)) };
  });
}
