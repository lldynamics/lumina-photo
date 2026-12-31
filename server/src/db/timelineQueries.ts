import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import {
  clampAspectRatio,
  SKELETON_MAX_ITEMS,
  TIMELINE_ASPECT_SCALE,
  TIMELINE_DEFAULT_ASPECT_RATIO,
  TIMELINE_MAX_ASPECT_RATIO,
  TIMELINE_MIN_ASPECT_RATIO,
} from '../timelineBinary.js';
import type {
  MediaFilterParams,
  MediaItem,
  MemoriesResponse,
  MemoryYearGroup,
  TimelineBucket,
  TimelineBucketsResponse,
  TimelineGroupBy,
  TimelineSkeletonData,
} from '../types.js';
import { catalogSummaryCache } from './catalogRevisions.js';
import { timed } from '../services/performanceMonitor.js';
import { timelineMatches, type TimelineMatchData } from './timelineMatches.js';
import { toNumber } from './connection.js';
import { buildScopedMediaFilter, buildWhereClause, mapMediaRow, MEDIA_ITEM_SELECT, type WhereSpec } from './queryFilters.js';

const timelineBucketSql = (groupBy: TimelineGroupBy) => `COALESCE(m.estimated_period, m.${groupBy === 'day' ? 'day_bucket' : 'month_bucket'})`;
// Match idx_media_wall_capture for days and idx_media_period_cover for months.
const bucketTimeSql = (day: boolean) => day ? 'COALESCE(m.taken_at_ts,0)' : 'm.taken_at_ts';

// SQLite retains the bound match BLOB until the statement is finalized.
// Older Node releases without StatementSync.close still use normal GC.
function timelineStatement(db: DatabaseSync, sql: string) {
  const stmt = db.prepare(sql) as StatementSync & { close?: () => void };
  return { stmt, [Symbol.dispose]() { stmt.close?.(); } };
}

function readTimelineBuckets(db: DatabaseSync, where: WhereSpec, groupBy: TimelineGroupBy): TimelineBucketsResponse {
  // Keep the same month sections as the full skeleton, including older day keys.
  const byDay = groupBy === 'day';
  const month = timelineBucketSql('month');
  using query = timelineStatement(db,
    `SELECT ${timelineBucketSql(groupBy)} AS bucket, COUNT(*) AS count,
            COUNT(*) FILTER (WHERE m.media_type = 'photo') AS photo_count,
            MAX(m.taken_at_ts) AS latest_ts, MIN(m.taken_at_ts) AS earliest_ts,
            SUM(CASE WHEN m.width > 0 AND m.height > 0
              THEN MIN(${TIMELINE_MAX_ASPECT_RATIO}, MAX(${TIMELINE_MIN_ASPECT_RATIO}, CAST(m.width AS REAL) / m.height))
              ELSE ${TIMELINE_DEFAULT_ASPECT_RATIO} END) AS sum_ar
     FROM media m ${where.sql}
     GROUP BY ${byDay ? `${month}, ` : ''}bucket
     ORDER BY ${byDay ? `${month} DESC, ` : ''}bucket DESC`,
  );
  const rows = timed('summarySql', () => query.stmt.all(...where.params)) as Array<Record<string, unknown>>;

  let totalCount = 0;
  const buckets: TimelineBucket[] = [];
  for (const row of rows) {
    // media_type is NOT NULL and constrained to photo or video by the schema.
    const count = toNumber(row.count);
    const photoCount = toNumber(row.photo_count);
    const bucket = {
      bucket: String(row.bucket),
      count,
      photoCount,
      videoCount: count - photoCount,
      latestTakenAtTs: toNumber(row.latest_ts),
      earliestTakenAtTs: toNumber(row.earliest_ts),
      sumAspectRatio: Number(row.sum_ar ?? 0),
    };
    totalCount += bucket.count;
    const previous = buckets.at(-1);
    if (previous?.bucket === bucket.bucket) {
      previous.count += bucket.count;
      previous.photoCount += bucket.photoCount;
      previous.videoCount += bucket.videoCount;
      previous.latestTakenAtTs = Math.max(previous.latestTakenAtTs, bucket.latestTakenAtTs);
      previous.earliestTakenAtTs = Math.min(previous.earliestTakenAtTs, bucket.earliestTakenAtTs);
      previous.sumAspectRatio = (previous.sumAspectRatio ?? 0) + bucket.sumAspectRatio;
    } else {
      buckets.push(bucket);
    }
  }
  return { totalCount, buckets };
}

// Cache only the small monthly summary, never media or an unscoped membership list.
// Resolve permissions again on every call, before the MATCH optimizer introduces BLOB parameters.
const monthlySummaries = catalogSummaryCache<TimelineBucketsResponse>(
  ['media', 'privacy', 'libraries', 'albums', 'tags', 'people', 'search'], 8, result => result.buckets.length <= 2400,
);
export const clearMonthlySummaries = monthlySummaries.clear;

export function getTimelineBuckets(db: DatabaseSync, filter: MediaFilterParams = {}): TimelineBucketsResponse {
  const scoped = buildWhereClause(db, filter);
  const read = () => readTimelineBuckets(db, timelineMatches(db, scoped)?.where ?? scoped, 'month');
  if (db.isTransaction !== false || filter.recentDays) return read();
  const summary = monthlySummaries(db, JSON.stringify([scoped.sql, scoped.params]), read);
  return { totalCount: summary.totalCount, buckets: summary.buckets.map(bucket => ({ ...bucket })) };
}

export function getTimelineSkeleton(
  db: DatabaseSync,
  filter: MediaFilterParams = {},
  maxItems = SKELETON_MAX_ITEMS,
  groupBy: TimelineGroupBy = 'month',
): TimelineSkeletonData {
  return readTimelineSkeleton(db, buildWhereClause(db, filter), maxItems, groupBy);
}

// For a broad size range SQLite otherwise walks the file-size index and sorts
// the entire result. Keep the timeline order for a small exclusion set.
// Beyond 64 rows, check that at most a quarter of live rows are excluded
// per bound. All probes are bounded index reads in the same snapshot.
// Trashed items use the normal filter.
const MAX_SIZE_EXCLUSIONS = 4096;
const storageBytes = '(file_size + COALESCE(live_photo_size, 0))';
export function applyTimelineSizeBounds(
  db: DatabaseSync, where: WhereSpec, size: Pick<MediaFilterParams, 'minFileSizeBytes' | 'maxFileSizeBytes'>,
): void {
  for (const [bound, include, exclude] of [
    [size.minFileSizeBytes, '>=', '<'], [size.maxFileSizeBytes, '<=', '>'],
  ] as const) {
    if (!bound || bound <= 0) continue;
    const outside = `SELECT id FROM media WHERE deleted_at IS NULL AND ${storageBytes} ${exclude} ?`;
    const count = toNumber(db.prepare(`SELECT COUNT(*) AS n FROM (${outside} LIMIT ${MAX_SIZE_EXCLUSIONS + 1})`).get(bound)!.n);
    if (count === 0) continue;
    // Thresholds between the same two sizes select exactly the same rows.
    // Bind the nearest included size, not a rounded or sampled boundary.
    const edge = db.prepare(`SELECT ${storageBytes} AS bytes FROM media
      WHERE deleted_at IS NULL AND ${storageBytes} ${include} ?
      ORDER BY ${storageBytes} ${include === '>=' ? 'ASC' : 'DESC'} LIMIT 1`);
    edge.setReadBigInts(true);
    const first = edge.get(bound);
    if (!first) {
      where.sql += ' AND 0';
      where.match = undefined;
      return;
    }
    const broad = count <= 64 || (count <= MAX_SIZE_EXCLUSIONS &&
      !!db.prepare('SELECT 1 FROM media WHERE deleted_at IS NULL LIMIT 1 OFFSET ?').get(4 * count - 1));
    where.sql += broad ? ` AND m.id NOT IN (${outside})` : ` AND (m.file_size + COALESCE(m.live_photo_size, 0)) ${include} ?`;
    where.params.push(first.bytes);
  }
}

export function readTimelineSkeleton(
  db: DatabaseSync, where: WhereSpec, maxItems: number, groupBy: TimelineGroupBy,
  scratch?: { ids?: Uint32Array; ratios?: Uint16Array; matches?: TimelineMatchData },
): TimelineSkeletonData {
  const limit = Math.max(0, Math.min(SKELETON_MAX_ITEMS, Math.trunc(maxItems))) || 0;
  const candidates = timelineMatches(db, where);
  if (scratch) scratch.matches = candidates?.data;
  if (candidates) where = candidates.where;
  const summarize = (): TimelineSkeletonData => {
    const summary = readTimelineBuckets(db, where, groupBy);
    return { header: { version: 1, mode: summary.totalCount ? 'fallback' : 'full', groupBy, ...summary }, ids: new Uint32Array(0), ratios: new Uint16Array(0) };
  };
  if (limit === 0) return summarize();

  // A candidate count is an upper bound only. Always count visible rows
  // before switching modes, including deleted, library and folder predicates.
  if (candidates) {
    if (candidates.data.count > limit) {
      const summary = summarize();
      if (summary.header.totalCount > limit) return summary;
    }
  } else {
    const catalogFits = db.prepare('SELECT (SELECT MIN(id) FROM media) > 0 AND (SELECT MAX(id) FROM media) <= ? AS fits').get(limit)?.fits === 1;
    if (!catalogFits && db.prepare(`SELECT 1 FROM media m ${where.sql} LIMIT 1 OFFSET ?`).get(...where.params, limit)) return summarize();
  }

  using query = timelineStatement(db,
    `SELECT ${timelineBucketSql('month')} AS bucket, ${groupBy === 'day' ? `${timelineBucketSql('day')} AS day_group,` : ''}
            CASE WHEN m.id BETWEEN 1 AND 4294967295 THEN m.id END AS id, m.media_type, m.taken_at_ts, m.width, m.height
     FROM media m ${where.sql} ORDER BY bucket DESC, m.taken_at_ts DESC, m.id DESC`,
  );

  const { stmt } = query;
  const buckets: TimelineBucket[] = [];
  let current: TimelineBucket | null = null;
  let totalCount = 0;
  let ids = scratch?.ids ?? new Uint32Array(Math.min(limit, 2048));
  let ratios = scratch?.ratios ?? new Uint16Array(ids.length);

  const appendItem = (bucketKey: string, id: number, isVideo: boolean, takenAtTs: number, ar: number) => {
    if (!current || current.bucket !== bucketKey) {
      current = { bucket: bucketKey, count: 0, photoCount: 0, videoCount: 0, latestTakenAtTs: takenAtTs, earliestTakenAtTs: takenAtTs, sumAspectRatio: 0 };
      buckets.push(current);
    }
    current.count += 1;
    if (isVideo) current.videoCount += 1;
    else current.photoCount += 1;
    current.latestTakenAtTs = Math.max(current.latestTakenAtTs, takenAtTs);
    current.earliestTakenAtTs = Math.min(current.earliestTakenAtTs, takenAtTs);
    current.sumAspectRatio = (current.sumAspectRatio ?? 0) + ar;

    if (totalCount === ids.length) {
      const capacity = Math.min(limit, ids.length * 2);
      const nextIds = new Uint32Array(capacity);
      const nextRatios = new Uint16Array(capacity);
      nextIds.set(ids);
      nextRatios.set(ratios);
      ids = nextIds;
      ratios = nextRatios;
    }
    ids[totalCount] = id;
    ratios[totalCount] = Math.round(ar * TIMELINE_ASPECT_SCALE);
    totalCount += 1;
  };

  // Node 24 can skip creating a property map for every media item.
  // Older runtimes keep the original named-column iteration.
  if (groupBy === 'month' && typeof stmt.setReturnArrays === 'function') {
    stmt.setReturnArrays(true);
    const rows = stmt.iterate(...where.params) as unknown as Iterable<[string, number | null, string, number, number, number]>;
    for (const [key, id, kind, time, width, height] of rows) {
      if (typeof id !== 'number' || totalCount === limit) return summarize();
      appendItem(key, id, kind === 'video', time, clampAspectRatio(width, height));
    }
  } else if (groupBy === 'month') {
    for (const row of stmt.iterate(...where.params)) {
      if (typeof row.id !== 'number' || totalCount === limit) return summarize();
      appendItem(String(row.bucket), row.id, row.media_type === 'video', toNumber(row.taken_at_ts), clampAspectRatio(toNumber(row.width, 0), toNumber(row.height, 0)));
    }
  } else {
    // Day grouping preserves idx_media_period_cover scan while keeping every day_bucket within a month contiguous across timezones.
    interface PendingDayRow { dayKey: string; id: number; isVideo: boolean; takenAtTs: number; ar: number }
    let activeMonth: string | null = null;
    let monthBuf: PendingDayRow[] = [];
    let monthHasInversion = false;
    let lastDayKey = '';
    const flushMonthBuf = () => {
      if (monthBuf.length === 0) return;
      if (monthHasInversion) {
        monthBuf.sort((a, b) => (a.dayKey !== b.dayKey ? b.dayKey.localeCompare(a.dayKey) : b.takenAtTs !== a.takenAtTs ? b.takenAtTs - a.takenAtTs : b.id - a.id));
      }
      for (const item of monthBuf) appendItem(item.dayKey, item.id, item.isVideo, item.takenAtTs, item.ar);
      monthBuf = [];
      monthHasInversion = false;
      lastDayKey = '';
    };

    const appendDay = (monthKey: string, dayKey: string, id: number, isVideo: boolean, takenAtTs: number, ar: number) => {
      if (activeMonth !== null && monthKey !== activeMonth) flushMonthBuf();
      activeMonth = monthKey;
      if (lastDayKey !== '' && dayKey > lastDayKey) monthHasInversion = true;
      lastDayKey = dayKey;
      monthBuf.push({ dayKey, id, isVideo, takenAtTs, ar });
    };
    if (typeof stmt.setReturnArrays === 'function') {
      stmt.setReturnArrays(true);
      const rows = stmt.iterate(...where.params) as unknown as Iterable<[string, string, number | null, string, number, number, number]>;
      for (const [month, day, id, kind, time, width, height] of rows) {
        if (typeof id !== 'number' || totalCount + monthBuf.length === limit) return summarize();
        appendDay(month, day, id, kind === 'video', time, clampAspectRatio(width, height));
      }
    } else {
      for (const row of stmt.iterate(...where.params)) {
        if (typeof row.id !== 'number' || totalCount + monthBuf.length === limit) return summarize();
        appendDay(String(row.bucket), String(row.day_group), row.id, row.media_type === 'video', toNumber(row.taken_at_ts),
          clampAspectRatio(toNumber(row.width), toNumber(row.height)));
      }
    }
    flushMonthBuf();
  }

  if (scratch) { scratch.ids = ids; scratch.ratios = ratios; }
  return { header: { version: 1, mode: 'full', groupBy, totalCount, buckets }, ids: ids.subarray(0, totalCount), ratios: ratios.subarray(0, totalCount) };
}

type TimelineItem = MediaItem & { contentKey?: string; sourceVersion?: string };

// A page-sized precondition keeps large selections compact. Hash the same
// ordered rows from the authorized read and the final pre-write check. A
// thumbnail generated in the meantime does not change the original.
export function editPageVersion(rows: TimelineItem[]): string {
  return createHash('sha256').update(JSON.stringify(rows.map(item => [
    item.id, item.libraryId, item.sourceVersion ?? item.contentKey, item.filename, item.mediaType,
    item.hasLivePhoto, item.fileSize, item.mtimeMs, item.takenAtTs, item.estimatedDate, item.locationName,
    item.isFavorite, item.rating, item.isOrganized, item.deletedAt, item.isMissing,
  ]))).digest('hex');
}
export function mediaSourceVersion(library: number, id: number, revision: unknown, motion: unknown): string {
  return createHash('sha256').update(JSON.stringify([library, id, revision, motion])).digest('hex');
}

export function validMediaVersions(ids: number[], versions: Record<string, string>, limit: number) {
  if (!Array.isArray(ids) || !ids.length || ids.length > limit ||
      !versions || typeof versions !== 'object' || Array.isArray(versions)) return false;
  const unique = new Set(ids);
  return unique.size === ids.length && ids.every(id => Number.isSafeInteger(id) && id > 0) &&
    Object.entries(versions).every(([id,version]) => unique.has(Number(id)) && String(Number(id)) === id &&
      typeof version === 'string' && /^[a-f0-9]{64}$/.test(version));
}

const unchangedSource = `AND NOT EXISTS (
  SELECT 1 FROM catalog_source_changes c WHERE c.media_id=m.id AND c.revision>?
)`;

// Check a frozen selection against global visibility, without treating a
// temporary personal folder unlock as portable. A local draft can also ask
// about unvisited IDs that don't have a version yet. Never bind a decision
// or a cloud snapshot to an unindexed original.
export function visibleMediaVersions(db: DatabaseSync, ids: number[], allowed: number[] | null,
  expected: Record<string, string>, allowUnbound = false, since?: number) {
  const scope = buildScopedMediaFilter(db, 'm', allowed);
  const rows = db.prepare(`SELECT m.id, m.library_id, m.indexed_file_revision || coalesce(m.source_epoch, '') AS revision,
      CASE WHEN m.live_photo_rel_path IS NOT NULL AND m.live_photo_rel_path != '' THEN NULLIF(lf.file_revision, '') ELSE '' END AS motion
    FROM media m LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
    WHERE m.id IN (SELECT value FROM json_each(?)) AND m.deleted_at IS NULL AND m.missing_since IS NULL
      AND (m.source_epoch IS NULL OR m.indexed_file_revision IS NOT NULL) ${scope.andSql}
      ${since === undefined ? '' : unchangedSource}
  `).iterate(JSON.stringify(ids), ...scope.params, ...(since === undefined ? [] : [since]));
  const versions: Record<string,string> = {};
  for (const row of rows) {
    const id = Number(row.id);
    if (allowUnbound && !expected[id]) { versions[id] = ''; continue; }
    if (!row.revision || row.motion === null) continue;
    const version = mediaSourceVersion(Number(row.library_id), id, row.revision, row.motion || null);
    if (!expected[id] || expected[id] === version) versions[id] = version;
  }
  return versions;
}

const contentDigest = /^[a-f0-9]{64}$/i;

export function getMediaItemsByIds(db: DatabaseSync, ids: number[], filter: MediaFilterParams = {}, includeContentKey = false, includeVersion = includeContentKey, since?: number): TimelineItem[] {
  const uniqueIds = Array.from(new Set(ids.filter((id) => Number.isInteger(id) && id > 0)));
  if (uniqueIds.length === 0) return [];
  const where = buildWhereClause(db, filter, ['m.id IN (SELECT value FROM json_each(?))'], [JSON.stringify(uniqueIds)]);
  // Select only indexed digests within the same scoped query. A still alone
  // cannot identify a Live Photo. Never read originals on a timeline request.
  const extra = (includeVersion ? `, m.indexed_file_revision || coalesce(m.source_epoch,'') AS indexed_file_revision, m.source_epoch,
    (SELECT file_revision FROM live_fingerprints WHERE media_id=m.id) AS motion_revision` : '') +
    (includeContentKey ? filter.trashedOnly
      ? `, COALESCE((SELECT primary_hash FROM trash_fingerprints WHERE media_id=m.id),m.full_hash) AS full_hash,
        COALESCE((SELECT motion_hash FROM trash_fingerprints WHERE media_id=m.id),
                 (SELECT motion_hash FROM live_fingerprints WHERE media_id=m.id)) AS motion_hash`
      : ', m.full_hash, (SELECT motion_hash FROM live_fingerprints WHERE media_id=m.id) AS motion_hash'
      : '');
  const condition = since === undefined ? '' : unchangedSource;
  const rows = db.prepare(`SELECT ${MEDIA_ITEM_SELECT}${extra} FROM media m ${where.sql} ${condition}`)
    .all(...where.params, ...(since === undefined ? [] : [since])) as Array<Record<string, unknown>>;
  const byId = new Map<number, TimelineItem>();
  for (const row of rows) {
    const item: TimelineItem = mapMediaRow(row);
    // A verified collision is awaiting a fresh scan. Never serve the old digest.
    if (row.source_epoch && !row.indexed_file_revision) {
      byId.set(item.id, { ...item, isMissing: true });
      continue;
    }
    // A scan revision is available before lazy hashing. Never expose device/inode information,
    // or claim a stable revision for a pair if the companion has no recorded revision.
    if (includeVersion && !item.isMissing && row.indexed_file_revision && (!item.hasLivePhoto || row.motion_revision)) {
      item.sourceVersion = mediaSourceVersion(item.libraryId, item.id, row.indexed_file_revision,
        item.hasLivePhoto ? row.motion_revision : null);
    }
    if (includeContentKey && !item.isMissing && typeof row.full_hash === 'string' && contentDigest.test(row.full_hash) &&
        (!item.hasLivePhoto || (typeof row.motion_hash === 'string' && contentDigest.test(row.motion_hash)))) {
      const contentKey = item.hasLivePhoto ? `${row.full_hash}:${row.motion_hash}` : row.full_hash;
      item.contentKey = contentKey.toLowerCase();
    }
    byId.set(item.id, item);
  }
  return uniqueIds.map((id) => byId.get(id)).filter((x): x is TimelineItem => Boolean(x));
}

const DAY_BUCKET_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export function getTimelineSelection(
  db: DatabaseSync,
  filter: MediaFilterParams,
  range?: [string, string],
  groupBy: 'month' | 'day' = 'month',
): { buckets: Array<{ bucket: string; ids: number[] }> } {
  const useDay = groupBy === 'day' || Boolean(range && (DAY_BUCKET_KEY_RE.test(range[0]) || DAY_BUCKET_KEY_RE.test(range[1])));
  const period = timelineBucketSql(useDay ? 'day' : 'month');
  const where = buildWhereClause(db, filter, range ? [`${period} BETWEEN ? AND ?`] : [], range);
  const rows = db.prepare(`SELECT ${period} AS bucket, m.id FROM media m ${where.sql} ORDER BY bucket DESC, ${bucketTimeSql(useDay)} DESC, m.id DESC`).iterate(...where.params);
  const buckets: Array<{ bucket: string; ids: number[] }> = [];
  let current: (typeof buckets)[number] | undefined;
  for (const row of rows) {
    const bucket = String(row.bucket);
    if (current?.bucket !== bucket) {
      current = { bucket, ids: [] };
      buckets.push(current);
    }
    current.ids.push(toNumber(row.id));
  }
  return { buckets };
}

// Reading 25 named SQLite properties per item dominates short pages. Only use
// array mode for the exact MEDIA_ITEM_SELECT projection, in its column order.
function readMediaItems(stmt: StatementSync, params: SQLInputValue[]): MediaItem[] {
  if (typeof stmt.setReturnArrays !== 'function') return timed('pageSql', () => stmt.all(...params)).map(mapMediaRow);
  stmt.setReturnArrays(true);
  const rows = timed('pageSql', () => stmt.all(...params)) as unknown as unknown[][];
  return rows.map(([
    id, library_id, filename, media_type, width, height, duration_ms, taken_at, taken_at_ts,
    month_bucket, estimated_period, day_bucket, thumbhash, thumb_ready, missing_since, live_photo_rel_path,
    is_favorite, rating, is_organized, is_screenshot, is_hdr, file_size, mtime_ms, location_name, deleted_at,
  ]) => mapMediaRow({
    id, library_id, filename, media_type, width, height, duration_ms, taken_at, taken_at_ts,
    month_bucket, estimated_period, day_bucket, thumbhash, thumb_ready, missing_since, live_photo_rel_path,
    is_favorite, rating, is_organized, is_screenshot, is_hdr, file_size, mtime_ms, location_name, deleted_at,
  }));
}

// A sequential offset request can seek from the previous page's last row.
// Keep just one boundary per revision-bound match set, never the page itself.
const pageBoundaries = new WeakMap<TimelineMatchData, {
  key: string;
  offset: number;
  cursor: [number, number];
}>();

export function getBucketPage(
  db: DatabaseSync,
  bucket: string,
  filter: MediaFilterParams,
  options: { limit: number; offset: number; cursor?: [number, number]; previous: boolean; idsOnly: boolean },
) {
  const day = DAY_BUCKET_KEY_RE.test(bucket);
  const period = timelineBucketSql(day ? 'day' : 'month');
  const time = bucketTimeSql(day);
  const clauses = [`${period} = ?`];
  const params: SQLInputValue[] = [bucket];
  const scoped = buildWhereClause(db, filter, clauses, params);
  const match = timelineMatches(db, scoped);
  const where = match?.where ?? scoped;
  // Only media/search changes invalidate the match set. Membership in other
  // tables can change independently. Rebuild scope and privacy on every call.
  const seek = !options.cursor && filter.albumId === undefined && !filter.tagPath && filter.tagId === undefined && filter.personId === undefined &&
    !filter.outsideAlbumsOnly && !filter.groupPhotosOnly
    ? match?.data : undefined;
  const key = seek ? JSON.stringify([scoped.sql, scoped.params, options.previous]) : '';
  const boundary = seek && pageBoundaries.get(seek);
  const adjacent = boundary && boundary.key === key && boundary.offset === options.offset;
  const cursor = adjacent ? boundary.cursor : options.cursor;
  if (cursor) {
    where.sql += ` AND (${time}, m.id) ${options.previous ? '>' : '<'} (?, ?)`;
    where.params.push(...cursor);
  }
  const order = options.previous ? 'ASC' : 'DESC';
  using query = timelineStatement(db,
    `SELECT ${options.idsOnly ? 'm.id, m.taken_at_ts AS takenAtTs' : MEDIA_ITEM_SELECT} FROM media m ${where.sql} ORDER BY ${time} ${order}, m.id ${order} LIMIT ? OFFSET ?`,
  );
  const bindings = [...where.params, options.limit + 1, adjacent ? 0 : options.offset];
  const items = options.idsOnly ? undefined : readMediaItems(query.stmt, bindings);
  const rows = items ?? timed('pageSql', () => query.stmt.all(...bindings));
  const hasMore = rows.length > options.limit;
  if (hasMore) rows.pop();
  const last = rows.at(-1);
  const nextCursor = hasMore && last ? `${last.takenAtTs}:${last.id}` : null;
  if (seek && key.length <= 4096 && hasMore && last) {
    pageBoundaries.set(seek, {
      key, offset: options.offset + rows.length, cursor: [toNumber(last.takenAtTs), toNumber(last.id)],
    });
  }
  if (options.previous) rows.reverse();
  return items
    ? { bucket, items, nextCursor }
    : { bucket, ids: rows.map((row) => toNumber(row.id)), nextCursor };
}

type MemoryIds = Omit<MemoryYearGroup, 'items' | 'dayBucket'> & { ids: number[] };

function getMemoryYears(db: DatabaseSync, refDate: Date, patterns: string[], scope: WhereSpec): MemoryIds[] {
  // Anchor each nearby day to the anniversary it belongs to. For Jan 1,
  // Dec 31 2024 belongs with Jan 2 2025, not with Jan 2 2024.
  const year = refDate.getFullYear();
  const shift = refDate.getMonth() === 0 ? " + (substr(m.day_bucket, 6, 2) = '12')"
    : refDate.getMonth() === 11 ? " - (substr(m.day_bucket, 6, 2) = '01')" : '';
  const rows = db.prepare(`
    WITH nearby AS (
      SELECT m.id, m.taken_at_ts, CAST(substr(m.day_bucket, 1, 4) AS INTEGER)${shift} AS year
      FROM media m ${scope.sql} AND m.estimated_period IS NULL
        AND substr(m.day_bucket, 6, 5) IN (${patterns.map(() => '?').join(',')})
    ), ranked AS (
      SELECT id, year, count(*) OVER (PARTITION BY year) AS total,
        row_number() OVER (PARTITION BY year ORDER BY taken_at_ts DESC, id DESC) AS position
      FROM nearby WHERE year > 0 AND year < ?
    )
    SELECT id, year, total FROM ranked WHERE position <= 18 ORDER BY year DESC, position`)
    .all(...scope.params, ...patterns, year);
  const years = new Map<number, MemoryIds>();
  for (const row of rows) {
    const previous = Number(row.year);
    let group = years.get(previous);
    if (!group) {
      group = { year: previous, yearsAgo: year - previous, count: toNumber(row.total), ids: [] };
      years.set(previous, group);
    }
    group.ids.push(toNumber(row.id));
  }
  return [...years.values()];
}

const monthDayPattern = (date: Date) => `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const readMemoriesCache = catalogSummaryCache<{ memories: MemoryIds[]; isNearbyFallback: boolean }>(['media', 'privacy'], 16);

export function getOnThisDayMemoriesWithFallback(
  db: DatabaseSync, refDate = new Date(), allowedLibraryIds?: number[] | null, allPhotosView = false,
): MemoriesResponse {
  const filter = { allowedLibraryIds: allowedLibraryIds ?? undefined, allPhotosView };
  const scope = buildWhereClause(db, filter);
  const dayKey = `${refDate.getFullYear()}-${monthDayPattern(refDate)}`;
  const scopeKey = JSON.stringify([dayKey, scope.sql, scope.params]);
  const cached = readMemoriesCache(db, scopeKey, () => {
    const exact = getMemoryYears(db, refDate, [monthDayPattern(refDate)], scope);
    if (exact.length) return { memories: exact, isNearbyFallback: false };
    const patterns = [-3, -2, -1, 1, 2, 3].map((offset) => monthDayPattern(new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate() + offset)));
    const memories = getMemoryYears(db, refDate, patterns, scope);
    return { memories, isNearbyFallback: memories.length > 0 };
  });
  // Thumbnail completion deliberately leaves the catalog revision unchanged.
  const visible = getMediaItemsByIds(db, cached.memories.flatMap(group => group.ids), filter);
  const byId = new Map(visible.map(item => [item.id, item]));
  return {
    memories: cached.memories.flatMap(({ ids, ...group }) => {
      const items = ids.map(id => byId.get(id)).filter(item => item !== undefined);
      return items.length ? [{ ...group, dayBucket: items[0].dayBucket, items }] : [];
    }),
    isNearbyFallback: cached.isNearbyFallback,
  };
}
