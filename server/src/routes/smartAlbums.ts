import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import {
  getDescendantAlbumIds,
  getSmartAlbumsWithCounts,
  isSmartAlbumFilterVisible,
  sanitizeMediaFilterParams,
} from '../db/queries.js';
import { albumHasUnauthorizedMedia } from './albums.js';
import { getAllowedLibraryIds } from './auth.js';
import { getUnlockedFolderKeys, listFolderPrivacyRules } from '../media/folderPrivacy.js';

export function registerSmartAlbumRoutes(
  app: FastifyInstance,
  db: DatabaseSync,
): void {
  const filterVisible = (req: FastifyRequest, filter: ReturnType<typeof sanitizeMediaFilterParams>) =>
    isSmartAlbumFilterVisible(filter, getAllowedLibraryIds(req), getUnlockedFolderKeys(req), listFolderPrivacyRules(db));
  const parseStoredFilter = (raw: string) => {
    try { return sanitizeMediaFilterParams(JSON.parse(raw)); }
    catch { return {}; }
  };
  const hasInvalidFolderPath = (raw: unknown): boolean => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const fp = (raw as Record<string, unknown>).folderPath;
    if (typeof fp !== 'string' || fp === '') return false;
    const clean = fp.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '').trim();
    return !clean || clean.split('/').some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'));
  };

  app.get('/api/smart-albums', async (req) => {
    return {
      smartAlbums: getSmartAlbumsWithCounts(db, getAllowedLibraryIds(req), getUnlockedFolderKeys(req)),
    };
  });

  app.post<{ Body: { name?: string; icon?: string; filter?: unknown } }>(
    '/api/smart-albums',
    async (req, reply) => {
      const name = String(req.body?.name ?? '').trim();
      if (!name || name.length > 80) {
        return reply
          .code(400)
          .send({ error: '智能相册名称不能为空且不能超过 80 个字符' });
      }
      const allowed = getAllowedLibraryIds(req);
      const icon = String(req.body?.icon ?? 'sparkles').trim() || 'sparkles';
      if (hasInvalidFolderPath(req.body?.filter)) {
        return reply.code(400).send({ error: '无效的文件夹路径' });
      }
      const filter = sanitizeMediaFilterParams(req.body?.filter);
      if (allowed !== null) {
        if (filter.libraryId === undefined && allowed.length === 1) {
          filter.libraryId = allowed[0];
        }
        if (
          filter.libraryId === undefined ||
          !allowed.includes(filter.libraryId)
        ) {
          return reply
            .code(403)
            .send({ error: '受限成员创建智能相册必须指定已授权图库范围' });
        }
      }
      if (filter.albumId !== undefined) {
        const albumScope = filter.includeSubAlbums === false
          ? [filter.albumId]
          : getDescendantAlbumIds(db, filter.albumId);
        if (albumHasUnauthorizedMedia(db, albumScope, allowed, getUnlockedFolderKeys(req))) {
          return reply.code(403).send({ error: '无权引用包含未授权图库或已加密文件夹媒体的相册' });
        }
      }
      if (!filterVisible(req, filter)) {
      return reply.code(403).send({ error: '无权引用未解锁的文件夹' });
    }
    const nowIso = new Date().toISOString();

      const maxRow = db
        .prepare('SELECT COALESCE(MAX(sort_order), 0) AS mx FROM smart_albums')
        .get() as { mx: number | bigint };
      const sortOrder = toNumber(maxRow.mx) + 1;

      const res = db
        .prepare(
          `
          INSERT INTO smart_albums (name, icon, filter_json, sort_order, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          `,
        )
        .run(name, icon, JSON.stringify(filter), sortOrder, nowIso, nowIso);

      return {
        id: toNumber(res.lastInsertRowid),
        smartAlbums: getSmartAlbumsWithCounts(db, allowed, getUnlockedFolderKeys(req)),
      };
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { name?: string; icon?: string; filter?: unknown };
  }>('/api/smart-albums/:id', async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: '无效的智能相册 ID' });
    }
    const existing = db
      .prepare('SELECT id, filter_json FROM smart_albums WHERE id = ?')
      .get(id) as { id: number | bigint; filter_json: string } | undefined;
    if (!existing) {
      return reply.code(404).send({ error: '智能相册不存在' });
    }

    const allowed = getAllowedLibraryIds(req);
    if (!filterVisible(req, parseStoredFilter(existing.filter_json))) {
      return reply.code(403).send({ error: '无权修改该智能相册' });
    }

    const body = req.body ?? {};
    const sets: string[] = [];
    const params: Array<string | number> = [];

    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name || name.length > 80) {
        return reply
          .code(400)
          .send({ error: '智能相册名称不能为空且不能超过 80 个字符' });
      }
      sets.push('name = ?');
      params.push(name);
    }
    if (body.icon !== undefined) {
      sets.push('icon = ?');
      params.push(String(body.icon).trim() || 'sparkles');
    }
    if (body.filter !== undefined) {
      if (hasInvalidFolderPath(body.filter)) {
        return reply.code(400).send({ error: '无效的文件夹路径' });
      }
      const sanitized = sanitizeMediaFilterParams(body.filter);
      if (
        allowed !== null &&
        (sanitized.libraryId === undefined ||
          !allowed.includes(sanitized.libraryId))
      ) {
        return reply
          .code(403)
          .send({ error: '无权将智能相册范围设为未授权图库或全局' });
      }
      if (sanitized.albumId !== undefined) {
        const albumScope = sanitized.includeSubAlbums === false
          ? [sanitized.albumId]
          : getDescendantAlbumIds(db, sanitized.albumId);
        if (albumHasUnauthorizedMedia(db, albumScope, allowed, getUnlockedFolderKeys(req))) {
          return reply.code(403).send({ error: '无权引用包含未授权图库或已加密文件夹媒体的相册' });
        }
      }
      if (!filterVisible(req, sanitized)) {
        return reply.code(403).send({ error: '无权引用未解锁的文件夹' });
      }
      sets.push('filter_json = ?');
      params.push(JSON.stringify(sanitized));
    }

    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(new Date().toISOString());
      params.push(id);
      db.prepare(`UPDATE smart_albums SET ${sets.join(', ')} WHERE id = ?`).run(
        ...params,
      );
    }

    return { smartAlbums: getSmartAlbumsWithCounts(db, allowed, getUnlockedFolderKeys(req)) };
  });

  app.delete<{ Params: { id: string } }>(
    '/api/smart-albums/:id',
    async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: '无效的智能相册 ID' });
      }
      const allowed = getAllowedLibraryIds(req);
      const existing = db.prepare('SELECT filter_json FROM smart_albums WHERE id = ?')
        .get(id) as { filter_json: string } | undefined;
      if (!existing) return reply.code(404).send({ error: '智能相册不存在' });
      if (!filterVisible(req, parseStoredFilter(existing.filter_json))) {
        return reply.code(403).send({ error: '无权删除该智能相册' });
      }
      db.prepare('DELETE FROM smart_albums WHERE id = ?').run(id);
      return { ok: true, smartAlbums: getSmartAlbumsWithCounts(db, allowed, getUnlockedFolderKeys(req)) };
    },
  );
}
