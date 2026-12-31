import crypto from 'node:crypto';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { chooseCompressionEncoding } from '../app.js';
import { clearMonthlySummaries, editPageVersion, validMediaVersions, visibleMediaVersions } from '../db/timelineQueries.js';
import { compareDuplicateCandidates } from '../duplicateOrder.js';
import { wallWindow } from '../db/wallWindow.js';
import { parsePeriodKey } from '../dateEstimate.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { SkeletonReader } from '../db/skeletonReader.js';
import { clearTimelineMatches } from '../db/timelineMatches.js';
import { catalogRevision, selectionRevision, type CatalogDomain } from '../db/catalogRevisions.js';
import { bindTagViewer } from '../db/queryFilters.js';
import {
  buildScopedMediaFilter,
  getBucketPage,
  getLocationsSummary,
  MEDIA_ITEM_SELECT,
  mapMediaRow,
  getMediaItemsByIds,
  getOnThisDayMemoriesWithFallback,
  getStorageBreakdown,
  getTimelineBuckets,
  getTimelineSelection,
  getTimelineSkeleton,
  getViewportLocationClusters,
} from '../db/queries.js';
import { encodeTimelineSkeletonBinary, SKELETON_MAX_ITEMS } from '../timelineBinary.js';
import { toNumber } from '../db/connection.js';
import {
  findSimilarGroupsInLibraryAsync,
  SIMILAR_CANDIDATE_LIMIT,
  SIMILAR_NEIGHBORS,
  verifyDuplicateGroupsInLibrary,
  verifyMediaIdentity,
} from '../media/dedup.js';
import { cleanRetainedBackupsInLibraries, scanRetainedBackupsInLibraries } from '../media/folderAlbums.js';
import { getBlockingLockForFolder, getFolderPrivacyState, getUnlockedFolderKeyList, getUnlockedFolderKeys, listFolderPrivacyRules } from '../media/folderPrivacy.js';
import type { ScanManager } from '../media/scanner.js';
import type { DuplicateGroup, DuplicateMediaItem, SimilarGroup, MediaFilterParams, MediaType } from '../types.js';
import { getAllowedLibraryIds, getPersonalTagOwner, getRequestAuth, isGlobalAdmin, requireGlobalAdmin } from './auth.js';
import { editSelectionFilter } from './mediaEdits.js';
import { isTruthyQueryFlag, parseCsvPositiveIds } from './routeUtils.js';

// Enrich only the IDs already scoped by the timeline, in one lookup per
// page. Avoid per-item queries and any tag data on the regular web feed.
export function withSearchTags<T extends { id: number }>(db: DatabaseSync, items: T[]) {
  if (!items.length) return [];
  const tags = new Map<number, string[]>();
  for (const row of db.prepare(
    'SELECT mt.media_id, t.path FROM media_tags mt JOIN tags t ON t.id=mt.tag_id ' +
    "WHERE t.space='shared' AND mt.media_id IN (SELECT value FROM json_each(?)) ORDER BY mt.media_id,t.path",
  ).iterate(JSON.stringify(items.map(i => i.id)))) {
    const id = Number(row.media_id);
    if (!tags.has(id)) tags.set(id, []);
    tags.get(id)!.push(String(row.path));
  }
  return items.map(item => ({ ...item, searchTags: tags.get(item.id) ?? [] }));
}

export interface TimelineQuery {
  searchTags?: string;
  allPhotosView?: string;
  namedLocationOnly?: string;
  matchNone?: string; limit?: string; offset?: string; cursor?: string; direction?: string; idsOnly?: string;
  type?: string; favorite?: string; inbox?: string; minRating?: string; albumId?: string; includeSubAlbums?: string;
  tagId?: string; requireTagId?: string; tagPath?: string; libraryId?: string; folderPath?: string; includeSubfolders?: string; search?: string;
  trashed?: string; screenshots?: string; minFileSizeBytes?: string; maxFileSizeBytes?: string; rawOnly?: string;
  groupPhotosOnly?: string; outsideAlbumsOnly?: string; city?: string;
  hasLivePhotoOnly?: string; location?: string; minLat?: string; maxLat?: string; minLng?: string; maxLng?: string;
  overviewBucket?: string; dateFrom?: string; dateTo?: string; recentDays?: string; personId?: string;
}

export function parseTimelineFilter(q: TimelineQuery): MediaFilterParams {
  if (Object.values(q).some((value) => typeof value !== 'string' && value !== undefined)) {
    throw Object.assign(new Error('时间线参数需要提供单个值'), { statusCode: 400 });
  }
  const filter: MediaFilterParams = {};
  if (q.tagId !== undefined) {
    if (!/^[1-9]\d*$/.test(q.tagId) || !Number.isSafeInteger(Number(q.tagId)) ||
        (q.tagPath !== undefined && !q.tagPath.trim())) {
      throw Object.assign(new Error('标签筛选条件无效'), { statusCode: 400 });
    }
    filter.tagId = Number(q.tagId);
  }
  // Older services understand matchNone but not tagId. Lift that guard
  // only for the explicit pair after validating the selector above.
  if (q.requireTagId !== undefined) {
    if (q.requireTagId !== '1' || q.matchNone !== '1' || filter.tagId === undefined) {
      throw Object.assign(new Error('标签筛选条件不完整'), { statusCode: 400 });
    }
  } else if (q.matchNone === '1') filter.matchNone = true;
  if (isTruthyQueryFlag(q.allPhotosView)) filter.allPhotosView = true;
  if (q.type === 'photo' || q.type === 'video') filter.mediaType = q.type;
  if (q.includeSubAlbums === '0' || q.includeSubAlbums === 'false') filter.includeSubAlbums = false;
  if (q.folderPath !== undefined) filter.folderPath = q.folderPath.replace(/^\/+|\/+$/g, '');
  for (const [query, field] of [
    ['favorite', 'favoriteOnly'], ['inbox', 'inboxOnly'], ['trashed', 'trashedOnly'],
    ['screenshots', 'screenshotsOnly'], ['rawOnly', 'rawOnly'],
    ['namedLocationOnly', 'namedLocationOnly'],
    ['groupPhotosOnly', 'groupPhotosOnly'], ['outsideAlbumsOnly', 'outsideAlbumsOnly'],
    ['hasLivePhotoOnly', 'hasLivePhotoOnly'], ['includeSubfolders', 'includeSubfolders'],
  ] as const) {
    if (isTruthyQueryFlag(q[query])) filter[field] = true;
  }
  for (const field of ['minRating', 'minFileSizeBytes', 'maxFileSizeBytes', 'recentDays'] as const) {
    const value = Number(q[field]);
    if (Number.isFinite(value) && value > 0) filter[field] = value;
  }
  for (const field of ['albumId', 'libraryId', 'personId'] as const) {
    const value = Number(q[field]);
    if (Number.isInteger(value) && value > 0) filter[field] = value;
  }
  for (const field of ['tagPath', 'location', 'city', 'overviewBucket', 'dateFrom', 'dateTo', 'search'] as const) {
    const value = q[field]?.trim();
    if (value) filter[field] = value;
  }
  if (q.minLat !== undefined && q.maxLat !== undefined && q.minLng !== undefined && q.maxLng !== undefined) {
    const [minLat, maxLat, minLng, maxLng] = [Number(q.minLat), Number(q.maxLat), Number(q.minLng), Number(q.maxLng)];
    if (
      [minLat, maxLat, minLng, maxLng].every(Number.isFinite) &&
      minLat >= -90 && maxLat <= 90 && minLat <= 90 && maxLat >= -90 &&
      minLng >= -180 && maxLng <= 180 && minLng <= 180 && maxLng >= -180
    ) {
      filter.minLat = minLat;
      filter.maxLat = maxLat;
      filter.minLng = minLng;
      filter.maxLng = maxLng;
    }
  }
  return filter;
}

const sendLockedFolderReply = (reply: FastifyReply, lock: { libraryId: number; folderPath: string }) =>
  reply.code(403).send({
    error: '该文件夹已上锁，请先输入密码解锁',
    folderLocked: true,
    lockedBy: { libraryId: lock.libraryId, folderPath: lock.folderPath },
  });

// Hashing and clustering yield to other requests. Rehydrate visible rows so
// a moved, deleted or newly private item cannot expose its previous metadata.
export function currentMediaGroups<T extends DuplicateGroup | SimilarGroup>(
  db: DatabaseSync, groups: T[], allowed: number[] | null,
): T[] {
  if (!groups.length) return [];
  const ids = groups.flatMap(group => group.items.map(item => item.id));
  const scope = buildScopedMediaFilter(db, 'm', allowed);
  const rows = db.prepare(`SELECT ${MEDIA_ITEM_SELECT}, m.rel_path, m.folder_path, m.phash, l.name AS library_name
      FROM media m JOIN libraries l ON l.id=m.library_id
      WHERE m.deleted_at IS NULL AND m.id IN (SELECT value FROM json_each(?)) ${scope.andSql}`)
    .all(JSON.stringify(ids), ...scope.params);
  const byId = new Map(rows.map(row => [toNumber(row.id), row]));
  return groups.flatMap(group => {
    const items: DuplicateMediaItem[] = [];
    for (const item of group.items) {
      const row = byId.get(item.id);
      if (!row || item.libraryId !== toNumber(row.library_id) || item.relPath !== row.rel_path ||
          item.folderPath !== row.folder_path || item.mtimeMs !== toNumber(row.mtime_ms) || item.fileSize !== toNumber(row.file_size)) continue;
      items.push({ ...mapMediaRow(row), relPath: item.relPath, folderPath: item.folderPath, libraryName: String(row.library_name) });
    }
    if (items.length < 2) return [];
    if ('groupId' in group) {
      const anchor = Number(group.groupId.split('-', 1)[0]);
      // The group's identifier and distance also encode facts about its members.
      if (items.length !== group.items.length || !items.some(i => i.id === anchor) ||
          String(byId.get(anchor)?.phash).toLowerCase() !== group.anchorPhash.toLowerCase()) return [];
    } else items.sort(compareDuplicateCandidates);
    return [{ ...group, items, count: items.length }];
  });
}

export function registerTimelineRoutes(
  app: FastifyInstance,
  db: DatabaseSync,
  scanner?: ScanManager,
  sessionStillCurrent?: (req: FastifyRequest, unlockedAtDispatch?: string[]) => boolean,
  folderAccessStillCurrent?: (req: FastifyRequest, libraryId: number, folderPath: string) => boolean,
): void {
  const dupGate = { running: false, completedAt: 0 };
  const simGate = { running: false, completedAt: 0 };
  const adminDupGate = { running: false, completedAt: 0 };
  const adminSimGate = { running: false, completedAt: 0 };
  const skeletonEpoch = crypto.randomUUID();
  const skeletonCache = new Map<string, { raw: Buffer; br?: Buffer; gzip?: Buffer }>();
  const brotliAsync = promisify(zlib.brotliCompress);
  const gzipAsync = promisify(zlib.gzip);
  const reader = new SkeletonReader(db);
  let cacheIdle: NodeJS.Timeout | undefined;
  function releaseCaches() {
    cacheIdle = undefined;
    skeletonCache.clear();
    clearTimelineMatches(db);
    clearMonthlySummaries(db);
  }
  function touchCaches() {
    if (cacheIdle) cacheIdle.refresh();
    else cacheIdle = setTimeout(releaseCaches, 60_000).unref();
  }
  app.addHook('onClose', async () => {
    clearTimeout(cacheIdle);
    releaseCaches();
    await reader.close();
  });
  const MAX_SKELETON_CACHE = 4;

  function scopedFilter(req: FastifyRequest<{ Querystring: TimelineQuery }>) {
    touchCaches();
    const filter = parseTimelineFilter(req.query);
    const tagViewer = bindTagViewer(filter, getPersonalTagOwner(req));
    const allowed = getAllowedLibraryIds(req);
    if (allowed !== null) filter.allowedLibraryIds = allowed;
    filter.unlockedFolderKeys = getUnlockedFolderKeyList(req);
    const lock =
      filter.libraryId !== undefined && filter.folderPath !== undefined && (allowed === null || allowed.includes(filter.libraryId))
        ? getBlockingLockForFolder(db, filter.libraryId, filter.folderPath, getUnlockedFolderKeys(req))
        : null;
    return { filter, lock, tagViewer };
  }

  async function withScanGate<T>(
    gate: { running: boolean; completedAt: number },
    cooldownMs: number,
    busyMsg: string,
    req: FastifyRequest,
    reply: FastifyReply,
    fn: () => Promise<T> | T,
  ) {
    if (gate.running || (!isGlobalAdmin(req) && Date.now() - gate.completedAt < cooldownMs)) {
      return reply.code(429).send({ error: busyMsg });
    }
    gate.running = true;
    try {
      return await fn();
    } finally {
      gate.running = false;
      gate.completedAt = Date.now();
    }
  }

  app.get<{ Querystring: TimelineQuery & { order?: string; first?: string; last?: string; anchor?: string; revision?: string } }>(
    '/api/timeline/wall', { config: { minRole: 'viewer' } }, async (req, reply) => {
      const { filter, lock, tagViewer } = scopedFilter(req);
      if (lock) return sendLockedFolderReply(reply, lock);
      reply.header('Cache-Control', 'private, no-store');
      filter.allPhotosView = true;
      const { order = 'capture', first, last, anchor, revision } = req.query;
      const limit = Number(req.query.limit ?? 256), offset = Number(req.query.offset ?? 0);
      const valid = (key: string) => typeof key === 'string' && (/^\d{4}-\d{2}-\d{2}$/.test(key) || !!parsePeriodKey(key));
      if ((order !== 'capture' && order !== 'added' && order !== 'modified') ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 256 || !Number.isSafeInteger(offset) || offset < 0 ||
          (anchor !== undefined && (!Number.isSafeInteger(Number(anchor)) || Number(anchor) < 1)) ||
          ((first !== undefined || last !== undefined) && (!first || !last || !valid(first) || !valid(last) || first < last))) {
        return reply.code(400).send({ error: '时间线参数无效' });
      }
      const tag = crypto.createHash('sha256').update(JSON.stringify([skeletonEpoch, filter, tagViewer, order,
        filter.recentDays ? Math.floor(Date.now() / 60_000) : null,
        catalogRevision(db, ['media', 'privacy', 'albums', 'tags', 'people', 'search'])])).digest('hex');
      if (revision && revision !== tag) return reply.code(409).send({ error: '照片已变化，请刷新时间线' });
      const window = wallWindow(db, filter, order, first && last ? { first, last, limit, offset } : undefined, Number(anchor));
      if (window.items && req.query.searchTags === '1') return { revision: tag, items: withSearchTags(db, window.items) };
      return { revision: tag, ...window };
    },
  );

  app.get<{ Querystring: TimelineQuery & { firstBucket?: string; lastBucket?: string; groupBy?: string; picking?: string } }>(
    '/api/timeline/selection',
    { config: { minRole: 'viewer' } }, async (req, reply) => {
      const { filter, lock } = scopedFilter(req);
      if (lock) return reply.code(403).send({ error: '该文件夹已上锁，请先输入密码解锁', folderLocked: true });
      const { firstBucket, lastBucket, groupBy } = req.query;
      const resolvedGroupBy = groupBy === 'day' ? 'day' : 'month';
      const valid = (value?: string): value is string =>
        typeof value === 'string' && (/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/.test(value) || Boolean(parsePeriodKey(value)));
      if (firstBucket === undefined && lastBucket === undefined) {
        if (req.query.picking === '1') {
          reply.header('Cache-Control', 'private, no-store');
          // Read the watermark first so a concurrent replacement can only
          // exclude an item, never bind the new original to the old scope.
          return { selectionRevision: selectionRevision(db), ...getTimelineSelection(db, filter, undefined, resolvedGroupBy) };
        }
        return getTimelineSelection(db, filter, undefined, resolvedGroupBy);
      }
      if (!valid(firstBucket) || !valid(lastBucket)) return reply.code(400).send({ error: '无效的时间线选择范围' });
      const range: [string, string] = [firstBucket, lastBucket];
      range.sort();
      return getTimelineSelection(db, filter, range, resolvedGroupBy);
    },
  );

  app.get<{ Querystring: TimelineQuery }>('/api/timeline/buckets', { config: { minRole: 'viewer' } }, async (req) => {
    const { filter, lock } = scopedFilter(req);
    if (lock) {
      return { totalCount: 0, buckets: [], locked: true, lockedBy: { libraryId: lock.libraryId, folderPath: lock.folderPath } };
    }
    return getTimelineBuckets(db, filter);
  });

  app.get<{ Querystring: TimelineQuery & { maxItems?: string; groupBy?: string } }>('/api/timeline/skeleton', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const pending = scanner?.pendingTimelineCommit;
    if (pending) {
      await pending;
      if (sessionStillCurrent && !sessionStillCurrent(req, getUnlockedFolderKeyList(req))) {
        return reply.code(401).send({ error: '访问权限已变化，请重新登录', authRequired: true });
      }
    }
    const { filter, lock, tagViewer } = scopedFilter(req);
    reply.header('Cache-Control', 'private, no-store');
    const rawGroupBy = req.query.groupBy ?? 'month';
    if (rawGroupBy !== 'month' && rawGroupBy !== 'day') return reply.code(400).send({ error: '时间线分组粒度参数无效' });
    if (lock) {
      const bytes = encodeTimelineSkeletonBinary(
        { version: 1, mode: 'full', groupBy: rawGroupBy, totalCount: 0, buckets: [], locked: true, lockedBy: { libraryId: lock.libraryId, folderPath: lock.folderPath } },
        new Uint32Array(0),
        new Uint16Array(0),
      );
      return reply.code(200).type('application/octet-stream').send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    }

    let maxItems = SKELETON_MAX_ITEMS;
    if (req.query.maxItems !== undefined) {
      const parsed = Number(req.query.maxItems);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > SKELETON_MAX_ITEMS) {
        return reply.code(400).send({ error: '时间线骨架上限参数无效' });
      }
      maxItems = parsed;
    }

    const dependencies: CatalogDomain[] = ['media', 'privacy'];
    if (filter.albumId !== undefined || filter.outsideAlbumsOnly) dependencies.push('albums');
    if (filter.tagPath || filter.tagId !== undefined) dependencies.push('tags');
    if (filter.personId !== undefined || filter.groupPhotosOnly) dependencies.push('people');
    if (filter.search) dependencies.push('search');
    const currentTag = () => {
      const source = JSON.stringify({
        epoch: skeletonEpoch,
        revision: catalogRevision(db, dependencies),
        recentCutoff: filter.recentDays ? Math.floor(Date.now() / 60_000) : undefined,
        g: rawGroupBy,
        m: maxItems,
        f: filter,
        tagViewer,
      });
      return `"skel-${crypto.createHash('sha1').update(source).digest('hex').slice(0, 20)}"`;
    };
    const rawInm = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : '';
    const normalizedInm = rawInm.startsWith('W/') ? rawInm.slice(2) : rawInm;
    const expired = () => sessionStillCurrent && !sessionStillCurrent(req, filter.unlockedFolderKeys);
    const deny = () => reply.code(401).send({ error: '访问权限已变化，请重新登录', authRequired: true });
    // Either the reader or compression can outlive a change of scope. Retry
    // once off-thread, then serve a synchronous snapshot under continuous writes.
    for (let attempt = 0; ; attempt++) {
      if (attempt && scopedFilter(req).lock) return reply.code(403).send({ error: '该文件夹已上锁，请先输入密码解锁', folderLocked: true });
      const etag = currentTag();
      const canPersist = filter.tagId === undefined && !filter.unlockedFolderKeys?.length &&
        !(filter.libraryId !== undefined && filter.folderPath !== undefined &&
          getFolderPrivacyState(listFolderPrivacyRules(db), filter.libraryId, filter.folderPath).effectiveExcluded) &&
        !(filter.trashedOnly && listFolderPrivacyRules(db).length);
      if (canPersist && normalizedInm === etag) {
        if (expired()) return deny();
        return reply.code(304).header('Cache-Control', 'private, no-cache').header('ETag', etag).send();
      }
      let entry = canPersist ? skeletonCache.get(etag) : undefined;
      const job = !entry && attempt < 2 && reader.read(etag, filter, maxItems, rawGroupBy);
      if (job) {
        scanner?.prioritizeTimelineRead(job);
        const result = await job;
        if (expired()) return deny();
        if (currentTag() !== etag) continue;
        if (result) entry = { raw: result };
      }
      if (!entry) {
        const skeleton = getTimelineSkeleton(db, filter, maxItems, rawGroupBy);
        const bytes = encodeTimelineSkeletonBinary(skeleton.header, skeleton.ids, skeleton.ratios);
        entry = { raw: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
      }

      const payloadBuf = entry.raw;
      const encoding = payloadBuf.byteLength >= 1024 ? chooseCompressionEncoding(req.headers['accept-encoding']) : null;
      let encoded = encoding ? entry[encoding] : undefined;
      const compress = encoding && !encoded && attempt < 2;
      if (compress) {
        try {
          const compressed =
            encoding === 'br'
              ? await brotliAsync(payloadBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
              : await gzipAsync(payloadBuf, { level: 6 });
          if (compressed.byteLength < payloadBuf.byteLength) {
            encoded = compressed;
            entry[encoding] = compressed;
          }
        } catch {
          encoded = undefined;
        }
      }
      if (expired()) return deny();
      if (compress && currentTag() !== etag) continue;

      if (canPersist) {
        skeletonCache.delete(etag);
        if (skeletonCache.size >= MAX_SKELETON_CACHE) {
          const oldest = skeletonCache.keys().next().value;
          if (oldest) skeletonCache.delete(oldest);
        }
        skeletonCache.set(etag, entry);
        touchCaches();
        reply.header('Cache-Control', 'private, no-cache').header('ETag', encoded ? `W/${etag}` : etag);
      }
      if (encoding) {
        // Prevent the global onSend hook from retrying compression after
        // our final scope check when the raw response is required.
        reply.header('Vary', 'Accept-Encoding').header('Content-Encoding', encoded ? encoding : 'identity');
      }
      return reply.code(200).type('application/octet-stream').send(encoded ?? payloadBuf);
    }
  });

  let identityReads = 0;
  // Stateless local-draft check. Only accept IDs and source revisions,
  // never an account's decisions, progress, preferred item or search string.
  app.post<{ Body: { ids: number[]; versions: Record<string, string>; selectionRevision?: number } }>(
    '/api/timeline/check-items', { config: { minRole: 'member' }, bodyLimit: 512 * 1024 }, async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const { ids, versions, selectionRevision: since } = req.body ?? {};
      if (!validMediaVersions(ids, versions, 4096) || (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) ||
          Object.keys(req.body).some(k => !['ids','versions','selectionRevision'].includes(k))) {
        return reply.code(400).send({ error: '请核对媒体编号和原件版本，每次最多核对 4096 项' });
      }
      const active = visibleMediaVersions(db, ids, getAllowedLibraryIds(req), versions, true, since);
      return { removed: ids.filter(id => active[id] === undefined) };
    },
  );

  app.get<{ Querystring: TimelineQuery & { ids?: string; contentKey?: string; editCheck?: string; selectionRevision?: string } }>('/api/timeline/items', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const { filter, lock } = scopedFilter(req);
    reply.header('Cache-Control', 'private, no-store');
    if (lock) return sendLockedFolderReply(reply, lock);

    const parsedIds = parseCsvPositiveIds(req.query.ids, 256, reply, {
      empty: '缺少媒体 ID 列表',
      tooMany: '单次最多查询 256 条媒体记录',
      invalid: '媒体 ID 列表包含无效项',
    });
    if (!parsedIds) return;

    const verify = req.query.contentKey === 'verify';
    if (verify && parsedIds.length !== 1) return reply.code(400).send({ error: '每次仅可核验一项原件' });
    // Only the inexpensive index lookup may return a cached key. An explicit
    // verification must read both originals and omit the key on any mismatch.
    const stamp = req.query.selectionRevision;
    if (stamp !== undefined && (typeof stamp !== 'string' || !/^\d+$/.test(stamp) || !Number.isSafeInteger(Number(stamp)))) {
      return reply.code(400).send({ error: '请核对挑片范围' });
    }
    const includeKey = req.query.contentKey === '1';
    const editCheck = req.query.editCheck === '1' && includeKey;
    // Only a direct edit preflight may see an excluded photo. Keep viewers,
    // filtered lookups and selection checks within their normal timeline scope.
    const auth = editCheck ? getRequestAuth(req) : null;
    const directEdit = auth?.authenticated && (auth.currentUser?.role === 'admin' || auth.currentUser?.role === 'member') &&
      Object.keys(req.query).every(key => ['ids', 'contentKey', 'editCheck'].includes(key));
    const itemFilter = directEdit ? editSelectionFilter(getAllowedLibraryIds(req), getUnlockedFolderKeys(req)) : filter;
    let items = getMediaItemsByIds(db, parsedIds, itemFilter, includeKey, includeKey, stamp === undefined ? undefined : Number(stamp));
    if (verify && items.length && !items[0].isMissing && !items[0].deletedAt) {
      if (identityReads >= 2) return reply.code(429).send({ error: '原件核验繁忙，请稍后重试' });
      const ctrl = new AbortController();
      const cancel = () => ctrl.abort();
      reply.raw.once('close', cancel);
      identityReads++;
      try {
        const key = await verifyMediaIdentity(db, items[0].id, ctrl.signal, scanner?.recheckDigestMismatch);
        items = getMediaItemsByIds(db, parsedIds, filter, false, true);
        if (key && items.length) items[0].contentKey = key;
      } catch (error) {
        if (ctrl.signal.aborted) return reply.code(499).send({ error: '请求已取消' });
        throw error;
      } finally {
        identityReads--;
        reply.raw.off('close', cancel);
      }
    }
    if (sessionStillCurrent && !sessionStillCurrent(req, filter.unlockedFolderKeys)) return reply.code(401).send({ error: '访问权限已变化，请重新登录', authRequired: true });
    if (editCheck) {
      if (items.length !== parsedIds.length || items.some(row => row.isMissing || row.deletedAt)) {
        return reply.code(409).send({ error: '项目或访问范围已变化，请刷新后重新核对' });
      }
      return { items, editVersion: editPageVersion(items) };
    }
    return { items: req.query.searchTags === '1' ? withSearchTags(db, items) : items };
  });

  app.get<{ Params: { bucket: string }; Querystring: TimelineQuery }>('/api/timeline/bucket/:bucket', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const { filter, lock } = scopedFilter(req);
    if (lock) return sendLockedFolderReply(reply, lock);

    const limit = Number(req.query.limit ?? 128);
    const offset = Number(req.query.offset ?? 0);
    const rawCursor = req.query.cursor;
    let parts: [number, number] | undefined;
    if (rawCursor !== undefined) {
      if (!/^-?\d+:\d+$/.test(rawCursor)) return reply.code(400).send({ error: '时间线分页参数无效' });
      const parsed = rawCursor.split(':').map(Number);
      if (parsed.length !== 2 || !parsed.every(Number.isSafeInteger) || parsed[1] <= 0 || offset !== 0) {
        return reply.code(400).send({ error: '时间线分页参数无效' });
      }
      parts = parsed as [number, number];
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
      return reply.code(400).send({ error: '时间线分页参数无效' });
    }
    return getBucketPage(db, req.params.bucket, filter, {
      limit: Math.min(limit, 512),
      offset,
      cursor: parts,
      previous: req.query.direction === 'prev',
      idsOnly: req.query.idsOnly === '1',
    });
  });

  app.get<{ Querystring: { limit?: string } }>('/api/timeline/duplicates', { config: { minRole: 'viewer' } }, (req, reply) =>
    withScanGate(isGlobalAdmin(req) ? adminDupGate : dupGate, 5000, '重复照片检查正在运行或刚刚完成，请稍后重试', req, reply, async () => {
      const limit = Math.min(200, Math.max(1, Math.trunc(Number(req.query.limit) || 50)));
      const ctrl = new AbortController();
      const onClose = () => ctrl.abort(new Error('请求已取消'));
      reply.raw.once('close', onClose);
      try {
        const groups = await verifyDuplicateGroupsInLibrary(db, limit, getAllowedLibraryIds(req), ctrl.signal);
        if (ctrl.signal.aborted) return reply.code(499).send({ error: '请求已取消' });
        if (sessionStillCurrent && !sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化' });
        return { groups: currentMediaGroups(db, groups, getAllowedLibraryIds(req)) };
      } catch (err) {
        if (ctrl.signal.aborted) return reply.code(499).send({ error: '请求已取消' });
        throw err;
      } finally {
        reply.raw.off('close', onClose);
      }
    }),
  );

  app.get<{ Querystring: { maxDistance?: string; limit?: string } }>('/api/timeline/similar', { config: { minRole: 'viewer' } }, (req, reply) =>
    withScanGate(isGlobalAdmin(req) ? adminSimGate : simGate, 3000, '相似照片分析正在运行或刚刚完成，请稍后重试', req, reply, async () => {
      const maxDistance = Math.min(13, Math.max(1, Number(req.query.maxDistance) || 8));
      const limit = Math.min(200, Math.max(1, Math.trunc(Number(req.query.limit) || 50)));
      const allowed = getAllowedLibraryIds(req);
      const ctrl = new AbortController();
      const onClose = () => ctrl.abort(new Error('请求已取消'));
      reply.raw.once('close', onClose);
      try {
        const groups = await findSimilarGroupsInLibraryAsync(db, maxDistance, limit, allowed, ctrl.signal);
        if (ctrl.signal.aborted) return reply.code(499).send({ error: '请求已取消' });
        if (sessionStillCurrent && !sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化' });
        const scope = buildScopedMediaFilter(db, '', allowed);
        const counts = db
          .prepare(
            `SELECT COUNT(*) AS total,
                    COUNT(CASE WHEN LENGTH(phash)=16 AND phash NOT GLOB '*[^0-9A-Fa-f]*' THEN 1 END) AS eligible
             FROM media WHERE deleted_at IS NULL AND media_type='photo' ${scope.andSql}`,
          )
          .get(...scope.params)!;
        const eligible = toNumber(counts.eligible);
        return {
          groups: currentMediaGroups(db, groups, allowed),
          missingPhashCount: toNumber(counts.total) - eligible,
          coverage: { eligible, candidates: Math.min(eligible, SIMILAR_CANDIDATE_LIMIT), candidateLimit: SIMILAR_CANDIDATE_LIMIT, neighbors: SIMILAR_NEIGHBORS, groupLimit: limit },
        };
      } catch (err) {
        if (ctrl.signal.aborted) return reply.code(499).send({ error: '请求已取消' });
        throw err;
      } finally {
        reply.raw.off('close', onClose);
      }
    }),
  );

  app.get<{ Querystring: Pick<TimelineQuery, 'allPhotosView'> }>('/api/timeline/memories', { config: { minRole: 'viewer' } }, async (req) =>
    getOnThisDayMemoriesWithFallback(db, new Date(), getAllowedLibraryIds(req), isTruthyQueryFlag(req.query.allPhotosView)));
  app.get('/api/timeline/locations', { config: { minRole: 'viewer' } }, async (req) => getLocationsSummary(db, getAllowedLibraryIds(req)));
  app.get<{ Querystring: { minLat?: string; maxLat?: string; minLng?: string; maxLng?: string; zoom?: string } }>(
    '/api/timeline/locations/clusters',
    { config: { minRole: 'viewer' } }, async (req, reply) => {
      const minLat = Number(req.query.minLat);
      const maxLat = Number(req.query.maxLat);
      const minLng = Number(req.query.minLng);
      const maxLng = Number(req.query.maxLng);
      const zoom = req.query.zoom !== undefined ? Number(req.query.zoom) : 4;
      if (![minLat, maxLat, minLng, maxLng].every(Number.isFinite)) {
        return reply.code(400).send({ error: '缺少有效的地图视口坐标范围' });
      }
      return getViewportLocationClusters(db, {
        minLat,
        maxLat,
        minLng,
        maxLng,
        zoom: Number.isFinite(zoom) ? zoom : 4,
        allowedLibraryIds: getAllowedLibraryIds(req),
      });
    },
  );

  app.get<{ Querystring: { type?: string; minMb?: string; screenshots?: string; rawOnly?: string; limit?: string; skipRetained?: string } }>(
    '/api/timeline/storage',
    { config: { minRole: 'viewer' } }, async (req, reply) => {
      const q = req.query;
      const minMb = q.minMb ? Number(q.minMb) : 0;
      const limit = q.limit ? Number(q.limit) : 100;
      if (!Number.isSafeInteger(limit) || limit < 1) return reply.code(400).send({ error: '条数必须为正整数' });
      const allowed = getAllowedLibraryIds(req);
      const unlocked = getUnlockedFolderKeys(req);
      const base = getStorageBreakdown(db, {
        mediaType: q.type === 'photo' || q.type === 'video' ? (q.type as MediaType) : undefined,
        minBytes: Number.isFinite(minMb) && minMb > 0 ? minMb * 1024 * 1024 : undefined,
        screenshotsOnly: isTruthyQueryFlag(q.screenshots),
        rawOnly: isTruthyQueryFlag(q.rawOnly),
        limit,
        allowedLibraryIds: allowed,
        unlockedKeys: unlocked,
      });
      if (!isGlobalAdmin(req) || isTruthyQueryFlag(q.skipRetained)) return base;
      const revision = catalogRevision(db, ['media', 'privacy']);
      const retained = await scanRetainedBackupsInLibraries(db, null, 0, unlocked);
      if (sessionStillCurrent && !sessionStillCurrent(req, [...unlocked])) return reply.code(403).send({ error: '访问权限已变化' });
      if (revision !== catalogRevision(db, ['media', 'privacy'])) return reply.code(409).send({ error: '图库内容已变化，请刷新后重试' });
      return { ...base, retainedPlanId: retained.retainedPlanId, retainedBytes: retained.retainedBytes, retainedDirCount: retained.retainedDirCount, unverifiedOriginals: retained.unverifiedOriginals };
    },
  );

  app.post<{Body?: {planId?:string}}>('/api/timeline/storage/clean-retained', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅全局管理员可清理移动与旋转留底文件')) return;
    if (!scanner) return reply.code(503).send({ error: '扫描服务未就绪' });
    const planId = req.body?.planId;
    if (!planId || typeof planId !== 'string') return reply.code(409).send({error:'请先重新核验留底清单'});
    return await cleanRetainedBackupsInLibraries(db, scanner, planId, 0, getUnlockedFolderKeys(req), (id, folder) => {
      if (folderAccessStillCurrent && !folderAccessStillCurrent(req, id, folder)) throw new Error('管理员权限或文件夹权限已变化');
    });
  });
}
