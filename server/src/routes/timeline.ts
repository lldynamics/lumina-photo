import crypto from 'node:crypto';
import { parsePeriodKey } from '../dateEstimate.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildAllowedLibraryCondition,
  getBucketPage,
  getLocationsSummary,
  getMediaItemsByIds,
  getOnThisDayMemoriesWithFallback,
  getStorageBreakdown,
  getTimelineBuckets,
  getTimelineSelection,
  getTimelineSkeleton,
} from '../db/queries.js';
import {
  encodeTimelineSkeletonBinary,
  SKELETON_MAX_ITEMS,
} from '../timelineBinary.js';
import { toNumber } from '../db/connection.js';
import {
  findSimilarGroupsInLibrary, SIMILAR_CANDIDATE_LIMIT, SIMILAR_NEIGHBORS,
  verifyDuplicateGroupsInLibrary,
} from '../media/dedup.js';
import {
  cleanRetainedBackupsInLibraries,
  scanRetainedBackupsInLibraries,
} from '../media/folderAlbums.js';
import {
  buildPrivacySqlCondition,
  filterUnlockedMediaIds,
  getBlockingLockForFolder,
  getUnlockedFolderKeyList,
  getUnlockedFolderKeys,
} from '../media/folderPrivacy.js';
import type { ScanManager } from '../media/scanner.js';
import { getAllowedLibraryIds, getRequestAuth } from './auth.js';
import type { MediaFilterParams, MediaType } from '../types.js';

export interface TimelineQuery {
  matchNone?: string;
  limit?: string;
  offset?: string;
  cursor?: string;
  direction?: string;
  idsOnly?: string;
  type?: string;
  favorite?: string;
  inbox?: string;
  minRating?: string;
  albumId?: string;
  includeSubAlbums?: string;
  tagPath?: string;
  libraryId?: string;
  folderPath?: string;
  includeSubfolders?: string;
  search?: string;
  trashed?: string;
  screenshots?: string;
  minFileSizeBytes?: string;
  maxFileSizeBytes?: string;
  rawOnly?: string;
  hasLivePhotoOnly?: string;
  location?: string;
  minLat?: string;
  maxLat?: string;
  minLng?: string;
  maxLng?: string;
  dateFrom?: string;
  dateTo?: string;
  recentDays?: string;
  personId?: string;
}

export function parseTimelineFilter(q: TimelineQuery): MediaFilterParams {
  const filter: MediaFilterParams = {};
  if (q.matchNone === '1') filter.matchNone = true;
  if (q.type === 'photo' || q.type === 'video') {
    filter.mediaType = q.type as MediaType;
  }
  if (q.favorite === '1' || q.favorite === 'true') filter.favoriteOnly = true;
  if (q.inbox === '1' || q.inbox === 'true') filter.inboxOnly = true;
  if (q.trashed === '1' || q.trashed === 'true') filter.trashedOnly = true;
  if (q.screenshots === '1' || q.screenshots === 'true') {
    filter.screenshotsOnly = true;
  }
  if (q.rawOnly === '1' || q.rawOnly === 'true') {
    filter.rawOnly = true;
  }
  if (q.hasLivePhotoOnly === '1' || q.hasLivePhotoOnly === 'true') {
    filter.hasLivePhotoOnly = true;
  }
  if (q.minRating) {
    const r = Number(q.minRating);
    if (Number.isFinite(r) && r > 0) filter.minRating = r;
  }
  if (q.minFileSizeBytes) {
    const b = Number(q.minFileSizeBytes);
    if (Number.isFinite(b) && b > 0) filter.minFileSizeBytes = b;
  }
  if (q.maxFileSizeBytes) {
    const b = Number(q.maxFileSizeBytes);
    if (Number.isFinite(b) && b > 0) filter.maxFileSizeBytes = b;
  }
  if (q.recentDays) {
    const d = Number(q.recentDays);
    if (Number.isFinite(d) && d > 0) filter.recentDays = d;
  }
  if (q.albumId) {
    const a = Number(q.albumId);
    if (Number.isInteger(a) && a > 0) filter.albumId = a;
  }
  if (q.includeSubAlbums === '0' || q.includeSubAlbums === 'false') {
    filter.includeSubAlbums = false;
  }
  if (q.tagPath && q.tagPath.trim().length > 0) {
    filter.tagPath = q.tagPath.trim();
  }
  if (q.location && q.location.trim().length > 0) {
    filter.location = q.location.trim();
  }
  if (
    q.minLat !== undefined &&
    q.maxLat !== undefined &&
    q.minLng !== undefined &&
    q.maxLng !== undefined
  ) {
    const minLat = Number(q.minLat);
    const maxLat = Number(q.maxLat);
    const minLng = Number(q.minLng);
    const maxLng = Number(q.maxLng);
    if (
      Number.isFinite(minLat) &&
      Number.isFinite(maxLat) &&
      Number.isFinite(minLng) &&
      Number.isFinite(maxLng) &&
      minLat >= -90 &&
      minLat <= 90 &&
      maxLat >= -90 &&
      maxLat <= 90 &&
      minLng >= -180 &&
      minLng <= 180 &&
      maxLng >= -180 &&
      maxLng <= 180
    ) {
      filter.minLat = minLat;
      filter.maxLat = maxLat;
      filter.minLng = minLng;
      filter.maxLng = maxLng;
    }
  }
  if (q.dateFrom && q.dateFrom.trim().length > 0) {
    filter.dateFrom = q.dateFrom.trim();
  }
  if (q.dateTo && q.dateTo.trim().length > 0) {
    filter.dateTo = q.dateTo.trim();
  }
  if (q.libraryId) {
    const l = Number(q.libraryId);
    if (Number.isInteger(l) && l > 0) filter.libraryId = l;
  }
  if (q.folderPath !== undefined) {
    filter.folderPath = q.folderPath.replace(/^\/+|\/+$/g, '');
  }
  if (q.includeSubfolders === '1' || q.includeSubfolders === 'true') {
    filter.includeSubfolders = true;
  }
  if (q.search && q.search.trim().length > 0) {
    filter.search = q.search.trim();
  }
  if (q.personId) {
    const pid = Number(q.personId);
    if (Number.isInteger(pid) && pid > 0) filter.personId = pid;
  }
  return filter;
}

export function registerTimelineRoutes(
  app: FastifyInstance,
  db: DatabaseSync,
  scanner?: ScanManager,
  sessionStillCurrent?: (req: FastifyRequest) => boolean,
  folderAccessStillCurrent?: (req: FastifyRequest, libraryId: number, folderPath: string) => boolean,
): void {
  let duplicateScanRunning = false;
  let duplicateScanCompletedAt = 0;
  let similarScanRunning = false;
  let similarScanCompletedAt = 0;
  const dbRevisionStmt = db.prepare(
    'SELECT total_changes() AS writes, data_version AS revision FROM pragma_data_version',
  );
  const skeletonCache = new Map<string, Buffer>();
  const MAX_SKELETON_CACHE = 4;
  function scopedFilter(req: FastifyRequest<{ Querystring: TimelineQuery }>) {
    const filter = parseTimelineFilter(req.query);
    const allowed = getAllowedLibraryIds(req);
    if (allowed !== null) filter.allowedLibraryIds = allowed;
    filter.unlockedFolderKeys = getUnlockedFolderKeyList(req);
    const lock = filter.libraryId !== undefined && filter.folderPath !== undefined &&
      (allowed === null || allowed.includes(filter.libraryId))
      ? getBlockingLockForFolder(db, filter.libraryId, filter.folderPath, getUnlockedFolderKeys(req))
      : null;
    return { filter, lock };
  }

  app.get<{ Querystring: TimelineQuery & { firstBucket?: string; lastBucket?: string; groupBy?: string } }>(
    '/api/timeline/selection', async (req, reply) => {
      const { filter, lock } = scopedFilter(req);
      if (lock) return reply.code(403).send({ error: '该文件夹已加密，请先输入密码解锁', folderLocked: true });
      const { firstBucket, lastBucket, groupBy } = req.query;
      const resolvedGroupBy = groupBy === 'day' ? 'day' : 'month';
      const valid = (value?: string): value is string => typeof value === 'string' &&
        (/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/.test(value) || Boolean(parsePeriodKey(value)));
      if (firstBucket === undefined && lastBucket === undefined) {
        return getTimelineSelection(db, filter, undefined, resolvedGroupBy);
      }
      if (!valid(firstBucket) || !valid(lastBucket)) return reply.code(400).send({ error: '无效的时间线选择范围' });
      const range: [string, string] = [firstBucket, lastBucket];
      range.sort();
      return getTimelineSelection(db, filter, range, resolvedGroupBy);
    },
  );

  app.get<{ Querystring: TimelineQuery }>(
    '/api/timeline/buckets',
    async (req) => {
      const { filter, lock } = scopedFilter(req);
      if (lock) {
        return {
          totalCount: 0,
          buckets: [],
          locked: true,
          lockedBy: {
            libraryId: lock.libraryId,
            folderPath: lock.folderPath,
          },
        };
      }

      return getTimelineBuckets(db, filter);
    },
  );

  app.get<{ Querystring: TimelineQuery & { maxItems?: string; groupBy?: string } }>(
    '/api/timeline/skeleton',
    async (req, reply) => {
      const { filter, lock } = scopedFilter(req);
      reply.header('Cache-Control', 'private, no-cache');
      const rawGroupBy = req.query.groupBy ?? 'month';
      if (rawGroupBy !== 'month' && rawGroupBy !== 'day') {
        return reply.code(400).send({ error: '时间线分组粒度参数无效' });
      }
      if (lock) {
        const bytes = encodeTimelineSkeletonBinary(
          {
            version: 1,
            mode: 'full',
            groupBy: rawGroupBy,
            totalCount: 0,
            buckets: [],
            locked: true,
            lockedBy: {
              libraryId: lock.libraryId,
              folderPath: lock.folderPath,
            },
          },
          new Uint32Array(0),
          new Uint16Array(0),
        );
        return reply
          .code(200)
          .type('application/octet-stream')
          .send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      }

      let maxItems = SKELETON_MAX_ITEMS;
      if (req.query.maxItems !== undefined) {
        const parsed = Number(req.query.maxItems);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > SKELETON_MAX_ITEMS) {
          return reply.code(400).send({ error: '时间线骨架上限参数无效' });
        }
        maxItems = parsed;
      }

      const dbRev = dbRevisionStmt.get() as { writes: number | bigint; revision: number | bigint };
      const cacheKeySource = JSON.stringify({
        w: String(dbRev.writes),
        r: String(dbRev.revision),
        g: rawGroupBy,
        m: maxItems,
        f: filter,
      });
      const etag = `"skel-${crypto.createHash('sha1').update(cacheKeySource).digest('hex').slice(0, 20)}"`;
      const rawInm = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : '';
      const normalizedInm = rawInm.startsWith('W/') ? rawInm.slice(2) : rawInm;
      if (normalizedInm === etag) {
        return reply.code(304).header('ETag', etag).send();
      }

      let payloadBuf = skeletonCache.get(etag);
      if (!payloadBuf) {
        const skeleton = getTimelineSkeleton(db, filter, maxItems, rawGroupBy);
        if (sessionStillCurrent && !sessionStillCurrent(req)) {
          return reply.code(401).send({ error: '访问权限已变化，请重新登录', authRequired: true });
        }
        const bytes = encodeTimelineSkeletonBinary(
          skeleton.header,
          skeleton.ids,
          skeleton.ratios,
        );
        payloadBuf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (skeletonCache.size >= MAX_SKELETON_CACHE) {
          const oldest = skeletonCache.keys().next().value;
          if (oldest) skeletonCache.delete(oldest);
        }
        skeletonCache.set(etag, payloadBuf);
      } else {
        // Refresh LRU order
        skeletonCache.delete(etag);
        skeletonCache.set(etag, payloadBuf);
        if (sessionStillCurrent && !sessionStillCurrent(req)) {
          return reply.code(401).send({ error: '访问权限已变化，请重新登录', authRequired: true });
        }
      }

      return reply
        .code(200)
        .header('ETag', etag)
        .type('application/octet-stream')
        .send(payloadBuf);
    },
  );

  app.get<{ Querystring: TimelineQuery & { ids?: string } }>(
    '/api/timeline/items',
    async (req, reply) => {
      const { filter, lock } = scopedFilter(req);
      reply.header('Cache-Control', 'private, no-cache');
      if (lock) {
        return reply.code(403).send({
          error: '该文件夹已加密，请先输入密码解锁',
          folderLocked: true,
          lockedBy: {
            libraryId: lock.libraryId,
            folderPath: lock.folderPath,
          },
        });
      }

      const rawIds = req.query.ids?.trim() ?? '';
      if (!rawIds) {
        return reply.code(400).send({ error: '缺少媒体 ID 列表' });
      }
      const parts = rawIds.split(',');
      if (parts.length > 256) {
        return reply.code(400).send({ error: '单次最多查询 256 条媒体记录' });
      }
      const parsedIds: number[] = [];
      const seen = new Set<number>();
      for (const part of parts) {
        const trimmed = part.trim();
        if (!/^\d+$/.test(trimmed)) {
          return reply.code(400).send({ error: '媒体 ID 列表包含无效项' });
        }
        const id = Number(trimmed);
        if (!Number.isSafeInteger(id) || id <= 0) {
          return reply.code(400).send({ error: '媒体 ID 列表包含无效项' });
        }
        if (!seen.has(id)) {
          seen.add(id);
          parsedIds.push(id);
        }
      }

      const items = getMediaItemsByIds(db, parsedIds, filter);
      if (sessionStillCurrent && !sessionStillCurrent(req)) {
        return reply.code(401).send({ error: '访问权限已变化，请重新登录', authRequired: true });
      }
      return { items };
    },
  );

  app.get<{ Params: { bucket: string }; Querystring: TimelineQuery }>(
    '/api/timeline/bucket/:bucket',
    async (req, reply) => {
      const { filter, lock } = scopedFilter(req);
      if (lock) {
        return reply.code(403).send({
          error: '该文件夹已加密，请先输入密码解锁',
          folderLocked: true,
          lockedBy: {
            libraryId: lock.libraryId,
            folderPath: lock.folderPath,
          },
        });
      }

      const limit = Number(req.query.limit ?? 128);
      const offset = Number(req.query.offset ?? 0);
      const parts = req.query.cursor?.split(':').map(Number);
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0 ||
          (parts && (parts.length !== 2 || !parts.every(Number.isSafeInteger) || parts[1] <= 0 || offset !== 0))) {
        return reply.code(400).send({ error: '时间线分页参数无效' });
      }
      return getBucketPage(db, req.params.bucket, filter, {
        limit: Math.min(limit, 512), offset, cursor: parts as [number, number] | undefined,
        previous: req.query.direction === 'prev', idsOnly: req.query.idsOnly === '1',
      });
    },
  );

  app.get<{ Querystring: { limit?: string } }>(
    '/api/timeline/duplicates',
    async (req, reply) => {
      const auth = getRequestAuth(req);
      const limited = auth?.currentUser?.role !== 'admin' || getAllowedLibraryIds(req) !== null;
      if (duplicateScanRunning || (limited && Date.now() - duplicateScanCompletedAt < 5000)) {
        return reply.code(429).send({ error: '重复照片检查正在运行或刚刚完成，请稍后重试' });
      }
      duplicateScanRunning = true;
      try {
      const limit = Math.min(200, Math.max(1, Math.trunc(Number(req.query.limit) || 50)));
      const groups = await verifyDuplicateGroupsInLibrary(
        db,
        limit,
        getAllowedLibraryIds(req),
      );
      if (sessionStillCurrent && !sessionStillCurrent(req)) {
        return reply.code(403).send({ error: '访问权限已变化' });
      }
      const visible = filterUnlockedMediaIds(db, groups.flatMap(group => group.items.map(item => item.id)), new Set());
      const visibleIds = new Set(visible);
      return { groups: groups.flatMap(group => {
        const items = group.items.filter(item => visibleIds.has(item.id));
        return items.length > 1 ? [{ ...group, items, count: items.length }] : [];
      }) };
      } finally {
        duplicateScanRunning = false;
        duplicateScanCompletedAt = Date.now();
      }
    },
  );

  app.get<{ Querystring: { maxDistance?: string; limit?: string } }>(
    '/api/timeline/similar',
    async (req, reply) => {
      const auth = getRequestAuth(req);
      const limited = auth?.currentUser?.role !== 'admin' || getAllowedLibraryIds(req) !== null;
      if (similarScanRunning || (limited && Date.now() - similarScanCompletedAt < 3000)) {
        return reply.code(429).send({ error: '相似照片分析正在运行或刚刚完成，请稍后重试' });
      }
      similarScanRunning = true;
      try {
        const maxDistance = Math.min(
          16,
          Math.max(1, Number(req.query.maxDistance) || 8),
        );
        const limit = Math.min(200, Math.max(1, Math.trunc(Number(req.query.limit) || 50)));
        const allowed = getAllowedLibraryIds(req);
        const groups = findSimilarGroupsInLibrary(
          db,
          maxDistance,
          limit,
          allowed,
        );
        if (sessionStillCurrent && !sessionStillCurrent(req)) {
          return reply.code(403).send({ error: '访问权限已变化' });
        }
        const libCond = buildAllowedLibraryCondition('library_id', allowed);
        const privCond = buildPrivacySqlCondition(db, '', { kind: 'global' });
        const libSql = [
          libCond.clause ? `AND ${libCond.clause}` : '',
          privCond.clause ? `AND ${privCond.clause}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        const counts = db.prepare(`SELECT COUNT(*) AS total,
          COUNT(CASE WHEN LENGTH(phash)=16 AND phash NOT GLOB '*[^0-9A-Fa-f]*' THEN 1 END) AS eligible
          FROM media WHERE deleted_at IS NULL AND media_type='photo' ${libSql}`)
          .get(...libCond.params, ...privCond.params)!;
        const eligible = toNumber(counts.eligible);
        return { groups, missingPhashCount: toNumber(counts.total) - eligible,
          coverage: { eligible, candidates: Math.min(eligible, SIMILAR_CANDIDATE_LIMIT),
            candidateLimit: SIMILAR_CANDIDATE_LIMIT, neighbors: SIMILAR_NEIGHBORS, groupLimit: limit } };
      } finally {
        similarScanRunning = false;
        similarScanCompletedAt = Date.now();
      }
    },
  );

  app.get('/api/timeline/memories', async (req) => {
    return getOnThisDayMemoriesWithFallback(
      db,
      new Date(),
      getAllowedLibraryIds(req),
    );
  });

  app.get('/api/timeline/locations', async (req) => {
    return getLocationsSummary(db, getAllowedLibraryIds(req));
  });

  app.get<{
    Querystring: {
      type?: string;
      minMb?: string;
      screenshots?: string;
      rawOnly?: string;
      limit?: string;
    };
  }>('/api/timeline/storage', async (req) => {
    const q = req.query;
    const minMb = q.minMb ? Number(q.minMb) : 0;
    const limit = q.limit ? Number(q.limit) : 100;
    const allowed = getAllowedLibraryIds(req);
    const role = getRequestAuth(req)?.currentUser?.role ?? 'admin';
    const base = getStorageBreakdown(db, {
      mediaType:
        q.type === 'photo' || q.type === 'video' ? (q.type as MediaType) : undefined,
      minBytes: Number.isFinite(minMb) && minMb > 0 ? minMb * 1024 * 1024 : undefined,
      screenshotsOnly: q.screenshots === '1' || q.screenshots === 'true',
      rawOnly: q.rawOnly === '1' || q.rawOnly === 'true',
      limit: Number.isFinite(limit) && limit > 0 ? limit : 100,
      allowedLibraryIds: allowed,
    });
    if (role === 'admin' && allowed === null) {
      const retained = await scanRetainedBackupsInLibraries(
        db,
        null,
        0,
        getUnlockedFolderKeys(req),
      );
      return {
        ...base,
        retainedBytes: retained.retainedBytes,
        retainedDirCount: retained.retainedDirCount,
      };
    }
    return base;
  });

  app.post('/api/timeline/storage/clean-retained', async (req, reply) => {
    const role = getRequestAuth(req)?.currentUser?.role ?? 'admin';
    const allowed = getAllowedLibraryIds(req);
    if (role !== 'admin' || allowed !== null) {
      return reply.code(403).send({ error: '仅全局管理员可清理移动与旋转留底文件' });
    }
    if (!scanner) {
      return reply.code(503).send({ error: '扫描服务未就绪' });
    }
    return await cleanRetainedBackupsInLibraries(
      db,
      scanner,
      0,
      getUnlockedFolderKeys(req),
      (id, folder) => {
        if (folderAccessStillCurrent && !folderAccessStillCurrent(req, id, folder)) {
          throw new Error('管理员权限或文件夹权限已变化');
        }
      },
    );
  });
}
