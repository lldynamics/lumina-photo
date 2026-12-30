import type { DatabaseSync } from 'node:sqlite';
import { RAW_EXTS } from '../media/formats.js';
import { buildAllPhotosVisibilitySql } from '../media/folderPrivacy.js';
import type {
  GpsPointCluster,
  LibraryStats,
  LocationCluster,
  LocationsSummaryResponse,
  MediaFilterParams,
  MediaType,
  StorageBreakdownResponse,
} from '../types.js';
import { catalogRevision, catalogSummaryCache } from './catalogRevisions.js';
import { toNumber } from './connection.js';
import { buildAllowedLibraryCondition, buildScopedMediaFilter, buildWhereClause, mapMediaRow, MEDIA_ITEM_SELECT } from './queryFilters.js';

type StorageSummarySnapshot = Omit<StorageBreakdownResponse, 'largestItems'>;
const storageSummaryCache = new WeakMap<DatabaseSync, { rev: string; byScope: Map<string, StorageSummarySnapshot> }>();
const locationsSummaryCache = new WeakMap<DatabaseSync, { rev: string; byScope: Map<string, LocationsSummaryResponse> }>();
const readViewportClustersCache = catalogSummaryCache<{ points: GpsPointCluster[]; totalInView: number; cellDeg: number }>(
  ['media', 'privacy'],
  32,
);

function getCoverMtimeMap(db: DatabaseSync, coverIds: Array<number | null>): Map<number, number> {
  const uniqueIds = Array.from(new Set(coverIds.filter((id): id is number => id !== null && id > 0)));
  const map = new Map<number, number>();
  if (uniqueIds.length === 0) return map;
  const rows = db
    .prepare('SELECT id, mtime_ms FROM media WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(uniqueIds)) as Array<{ id: number | bigint; mtime_ms: number | bigint }>;
  for (const r of rows) map.set(toNumber(r.id), toNumber(r.mtime_ms));
  return map;
}

export function getLocationsSummary(db: DatabaseSync, allowedLibraryIds?: number[] | null): LocationsSummaryResponse {
  const rev = catalogRevision(db, ['media', 'privacy']);
  const scopeKey = Array.isArray(allowedLibraryIds) ? [...allowedLibraryIds].sort((a, b) => a - b).join(',') : 'all';
  let dbCache = locationsSummaryCache.get(db);
  if (!dbCache || dbCache.rev !== rev) {
    dbCache = { rev, byScope: new Map() };
    locationsSummaryCache.set(db, dbCache);
  }
  const cached = !db.isTransaction && dbCache.byScope.get(scopeKey);
  if (cached) return cached;

  const scope = buildScopedMediaFilter(db, '', allowedLibraryIds);
  const cityRows = db
    .prepare(
      `SELECT location_name, COUNT(*) AS cnt, AVG(gps_lat) AS avg_lat, AVG(gps_lng) AS avg_lng,
              MAX(taken_at) AS latest_taken_at, MAX(id) AS cover_id
       FROM media WHERE deleted_at IS NULL AND location_name IS NOT NULL AND location_name != '' ${scope.andSql}
       GROUP BY location_name ORDER BY cnt DESC, location_name ASC`,
    )
    .all(...scope.params) as Array<Record<string, unknown>>;

  const pointRows = db
    .prepare(
      `SELECT ROUND(gps_lat, 1) AS lat_bin, ROUND(gps_lng, 1) AS lng_bin, AVG(gps_lat) AS avg_lat,
              AVG(gps_lng) AS avg_lng, COUNT(*) AS cnt, MAX(location_name) AS loc_name, MAX(id) AS cover_id,
              MIN(gps_lat) AS min_lat, MAX(gps_lat) AS max_lat, MIN(gps_lng) AS min_lng, MAX(gps_lng) AS max_lng
       FROM media WHERE deleted_at IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL ${scope.andSql}
       GROUP BY ROUND(gps_lat, 1), ROUND(gps_lng, 1) ORDER BY cnt DESC LIMIT 500`,
    )
    .all(...scope.params) as Array<Record<string, unknown>>;

  const optId = (v: unknown) => (v === null ? null : toNumber(v));
  const mtimeMap = getCoverMtimeMap(db, [...cityRows.map((r) => optId(r.cover_id)), ...pointRows.map((r) => optId(r.cover_id))]);

  const cities: LocationCluster[] = cityRows.map((r) => {
    const coverId = optId(r.cover_id);
    return {
      locationName: String(r.location_name),
      count: toNumber(r.cnt),
      avgLat: r.avg_lat === null ? null : Number(r.avg_lat),
      avgLng: r.avg_lng === null ? null : Number(r.avg_lng),
      coverMediaId: coverId,
      coverMtimeMs: coverId !== null ? mtimeMap.get(coverId) : undefined,
      latestTakenAt: String(r.latest_taken_at ?? ''),
    };
  });

  const points: GpsPointCluster[] = pointRows.map((r) => {
    const coverId = optId(r.cover_id);
    return {
      key: `${r.lat_bin},${r.lng_bin}`,
      bounds: clusterBounds(r),
      lat: Number(r.avg_lat ?? r.lat_bin),
      lng: Number(r.avg_lng ?? r.lng_bin),
      count: toNumber(r.cnt),
      locationName: r.loc_name === null ? null : String(r.loc_name),
      coverMediaId: coverId,
      coverMtimeMs: coverId !== null ? mtimeMap.get(coverId) : undefined,
    };
  });

  const totalWithGps =
    points.length < 500
      ? points.reduce((sum, p) => sum + p.count, 0)
      : toNumber(
          (
            db
              .prepare(`SELECT COUNT(*) AS with_gps FROM media WHERE deleted_at IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL ${scope.andSql}`)
              .get(...scope.params) as { with_gps: number | bigint }
          ).with_gps,
        );

  const result: LocationsSummaryResponse = {
    totalWithGps,
    totalWithLocation: cities.reduce((sum, c) => sum + c.count, 0),
    totalCities: cities.length,
    cities,
    points,
  };
  if (dbCache.byScope.size >= 32) {
    const oldest = dbCache.byScope.keys().next().value;
    if (oldest !== undefined) dbCache.byScope.delete(oldest);
  }
  if (!db.isTransaction) dbCache.byScope.set(scopeKey, result);
  return result;
}

// The occupied rectangle is clipped to the actual viewport and cannot include
// adjacent bins, even when the centroid is very close to the grid boundary.
function clusterBounds(row: Record<string, unknown>): GpsPointCluster['bounds'] {
  return {
    minLat: Number(row.min_lat), maxLat: Number(row.max_lat),
    minLng: Number(row.min_lng), maxLng: Number(row.max_lng),
  };
}

/** Zoom- and viewport-adaptive GPS cluster query so panning anywhere never drops regions outside the global top-500. */
export function getViewportLocationClusters(
  db: DatabaseSync,
  opts: { minLat: number; maxLat: number; minLng: number; maxLng: number; zoom: number; allowedLibraryIds?: number[] | null },
): { points: GpsPointCluster[]; totalInView: number; cellDeg: number } {
  const minLat = Math.max(-90, Math.min(90, Math.min(opts.minLat, opts.maxLat)));
  const maxLat = Math.max(-90, Math.min(90, Math.max(opts.minLat, opts.maxLat)));
  const minLng = Math.max(-180, Math.min(180, opts.minLng));
  const maxLng = Math.max(-180, Math.min(180, opts.maxLng));
  const z = Math.max(1, Math.min(18, Number.isFinite(opts.zoom) ? opts.zoom : 4));
  // Dynamic bin size in degrees: ~20 deg at Z2, ~1 deg at Z6, ~0.08 deg at Z10, ~0.005 deg at Z14
  const cellDeg = Number(Math.max(0.002, Math.min(20, 40 / Math.pow(2, z))).toFixed(4));
  const scope = buildScopedMediaFilter(db, '', opts.allowedLibraryIds);
  const lngCond = minLng <= maxLng ? 'gps_lng >= ? AND gps_lng <= ?' : '(gps_lng >= ? OR gps_lng <= ?)';
  const boundsParams = [minLat, maxLat, minLng, maxLng];
  const scopeKey = JSON.stringify([minLat, maxLat, minLng, maxLng, cellDeg, scope.andSql, scope.params]);

  const cached = readViewportClustersCache(db, scopeKey, () => {
    const rows = db
      .prepare(
        `SELECT CAST(FLOOR(gps_lat / ?) AS INTEGER) AS lat_idx,
                CAST(FLOOR(gps_lng / ?) AS INTEGER) AS lng_idx,
                AVG(gps_lat) AS avg_lat, AVG(gps_lng) AS avg_lng,
                MIN(gps_lat) AS min_lat, MAX(gps_lat) AS max_lat,
                COALESCE(MIN(gps_lng) FILTER (WHERE gps_lng >= ?), MIN(gps_lng)) AS min_lng,
                COALESCE(MAX(gps_lng) FILTER (WHERE gps_lng <= ?), MAX(gps_lng)) AS max_lng,
                COUNT(*) AS cnt, MAX(location_name) AS loc_name, MAX(id) AS cover_id
         FROM media
         WHERE deleted_at IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL
           AND gps_lat >= ? AND gps_lat <= ? AND ${lngCond} ${scope.andSql}
         GROUP BY lat_idx, lng_idx
         ORDER BY cnt DESC
         LIMIT 250`,
      )
      .all(cellDeg, cellDeg, minLng, maxLng, ...boundsParams, ...scope.params) as Array<Record<string, unknown>>;

    const optId = (v: unknown) => (v === null ? null : toNumber(v));
    const mtimeMap = getCoverMtimeMap(db, rows.map((r) => optId(r.cover_id)));
    const points: GpsPointCluster[] = rows.map((r) => {
      const coverId = optId(r.cover_id);
      return {
        key: `${cellDeg}:${r.lat_idx},${r.lng_idx}`,
        bounds: clusterBounds(r),
        lat: Number(r.avg_lat),
        lng: Number(r.avg_lng),
        count: toNumber(r.cnt),
        locationName: r.loc_name === null ? null : String(r.loc_name),
        coverMediaId: coverId,
        coverMtimeMs: coverId !== null ? mtimeMap.get(coverId) : undefined,
      };
    });
    const totalInView =
      points.length < 250
        ? points.reduce((sum, p) => sum + p.count, 0)
        : toNumber(
            (
              db
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM media
                   WHERE deleted_at IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL
                     AND gps_lat >= ? AND gps_lat <= ? AND ${lngCond} ${scope.andSql}`,
                )
                .get(...boundsParams, ...scope.params) as { cnt: number | bigint }
            ).cnt,
          );
    return { points, totalInView, cellDeg };
  });
  return {
    points: cached.points.map((p) => ({ ...p, bounds: { ...p.bounds } })),
    totalInView: cached.totalInView,
    cellDeg: cached.cellDeg,
  };
}

export function getStorageBreakdown(
  db: DatabaseSync,
  opts: {
    mediaType?: MediaType;
    minBytes?: number;
    screenshotsOnly?: boolean;
    rawOnly?: boolean;
    limit?: number;
    allowedLibraryIds?: number[] | null;
    unlockedKeys?: ReadonlySet<string>;
  } = {},
): StorageBreakdownResponse {
  const libTableCond = buildAllowedLibraryCondition('l.id', opts.allowedLibraryIds);
  const libs = db
    .prepare(`SELECT l.id, l.name FROM libraries l ${libTableCond.clause ? `WHERE ${libTableCond.clause}` : ''}`)
    .all(...libTableCond.params) as Array<{ id: number | bigint; name: string }>;
  if (libs.length === 0) {
    return {
      totalBytes: 0, totalCount: 0, photoBytes: 0, photoCount: 0, videoBytes: 0, videoCount: 0,
      screenshotBytes: 0, screenshotCount: 0, rawBytes: 0, rawCount: 0, livePhotoBytes: 0,
      trashBytes: 0, trashCount: 0, byLibrary: [], largestItems: [],
    };
  }

  const rev = catalogRevision(db, ['media', 'privacy']);
  const unlockedKey = opts.unlockedKeys?.size ? JSON.stringify([...opts.unlockedKeys].sort()) : '';
  const libScopeKey = `${JSON.stringify(libs.map(l => [toNumber(l.id), l.name]))}::${unlockedKey}`;
  let dbCache = storageSummaryCache.get(db);
  if (!dbCache || dbCache.rev !== rev) {
    dbCache = { rev, byScope: new Map() };
    storageSummaryCache.set(db, dbCache);
  }
  let cachedSummary = db.isTransaction ? undefined : dbCache.byScope.get(libScopeKey);

  if (!cachedSummary) {
    const rawExts = Array.from(RAW_EXTS);
    const rawPh = rawExts.map(() => '?').join(',');
    const sumScope = buildScopedMediaFilter(db, '', opts.allowedLibraryIds);
    const summaryAggSql = `
      COUNT(CASE WHEN deleted_at IS NULL THEN 1 END) AS total_count,
      COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN file_size + COALESCE(live_photo_size, 0) ELSE 0 END), 0) AS total_bytes,
      COUNT(CASE WHEN deleted_at IS NULL AND media_type = 'photo' THEN 1 END) AS photo_count,
      COALESCE(SUM(CASE WHEN deleted_at IS NULL AND media_type = 'photo' THEN file_size ELSE 0 END), 0) AS photo_bytes,
      COUNT(CASE WHEN deleted_at IS NULL AND media_type = 'video' THEN 1 END) AS video_count,
      COALESCE(SUM(CASE WHEN deleted_at IS NULL AND media_type = 'video' THEN file_size ELSE 0 END), 0) AS video_bytes,
      COUNT(CASE WHEN deleted_at IS NULL AND is_screenshot = 1 THEN 1 END) AS screenshot_count,
      COALESCE(SUM(CASE WHEN deleted_at IS NULL AND is_screenshot = 1 THEN file_size ELSE 0 END), 0) AS screenshot_bytes,
      COUNT(CASE WHEN deleted_at IS NULL AND ext IN (${rawPh}) THEN 1 END) AS raw_count,
      COALESCE(SUM(CASE WHEN deleted_at IS NULL AND ext IN (${rawPh}) THEN file_size ELSE 0 END), 0) AS raw_bytes,
      COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN COALESCE(live_photo_size, 0) ELSE 0 END), 0) AS live_bytes,
      COUNT(CASE WHEN deleted_at IS NOT NULL THEN 1 END) AS trash_count,
      COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN file_size + COALESCE(live_photo_size, 0) ELSE 0 END), 0) AS trash_bytes
    `;

    let summary: Record<string, unknown>;
    let byLibrary: StorageBreakdownResponse['byLibrary'];
    if (libs.length === 1) {
      summary = db.prepare(`SELECT ${summaryAggSql} FROM media ${sumScope.whereSql}`).get(...rawExts, ...rawExts, ...sumScope.params) as Record<string, unknown>;
      byLibrary = [{ libraryId: toNumber(libs[0].id), name: String(libs[0].name), totalBytes: toNumber(summary.total_bytes), itemCount: toNumber(summary.total_count) }];
    } else if (libs.length <= 16) {
      const libAggSql = libs
        .map(
          (_, i) =>
            `COUNT(CASE WHEN deleted_at IS NULL AND library_id = ? THEN 1 END) AS lib_cnt_${i},` +
            `COALESCE(SUM(CASE WHEN deleted_at IS NULL AND library_id = ? THEN file_size + COALESCE(live_photo_size, 0) ELSE 0 END), 0) AS lib_bytes_${i}`,
        )
        .join(',\n');
      const libParams = libs.flatMap((l) => [toNumber(l.id), toNumber(l.id)]);
      summary = db
        .prepare(`SELECT ${summaryAggSql}, ${libAggSql} FROM media ${sumScope.whereSql}`)
        .get(...rawExts, ...rawExts, ...libParams, ...sumScope.params) as Record<string, unknown>;
      byLibrary = libs
        .map((l, i) => ({ libraryId: toNumber(l.id), name: String(l.name), totalBytes: toNumber(summary[`lib_bytes_${i}`]), itemCount: toNumber(summary[`lib_cnt_${i}`]) }))
        .sort((a, b) => b.totalBytes - a.totalBytes || a.libraryId - b.libraryId);
    } else {
      const groupedRows = db
        .prepare(`SELECT library_id, ${summaryAggSql} FROM media ${sumScope.whereSql} GROUP BY library_id`)
        .all(...rawExts, ...rawExts, ...sumScope.params) as Array<Record<string, unknown>>;
      const keys = [
        'total_count', 'total_bytes', 'photo_count', 'photo_bytes', 'video_count', 'video_bytes',
        'screenshot_count', 'screenshot_bytes', 'raw_count', 'raw_bytes', 'live_bytes', 'trash_count', 'trash_bytes',
      ] as const;
      const totals: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
      const libTotals = new Map<number, { itemCount: number; totalBytes: number }>();
      for (const row of groupedRows) {
        for (const k of keys) totals[k] += toNumber(row[k]);
        libTotals.set(toNumber(row.library_id), { itemCount: toNumber(row.total_count), totalBytes: toNumber(row.total_bytes) });
      }
      summary = totals;
      byLibrary = libs
        .map((l) => {
          const libId = toNumber(l.id);
          const agg = libTotals.get(libId);
          return { libraryId: libId, name: String(l.name), totalBytes: agg?.totalBytes ?? 0, itemCount: agg?.itemCount ?? 0 };
        })
        .sort((a, b) => b.totalBytes - a.totalBytes || a.libraryId - b.libraryId);
    }

    const trashScope = buildScopedMediaFilter(db, '', opts.allowedLibraryIds, { kind: 'locked_only', unlockedKeys: opts.unlockedKeys });
    const trashRow = db
      .prepare(
        `SELECT COUNT(*) AS trash_count, COALESCE(SUM(file_size + COALESCE(live_photo_size, 0)), 0) AS trash_bytes
         FROM media WHERE deleted_at IS NOT NULL ${trashScope.andSql}`,
      )
      .get(...trashScope.params) as { trash_count: number | bigint; trash_bytes: number | bigint };

    cachedSummary = {
      totalBytes: toNumber(summary.total_bytes),
      totalCount: toNumber(summary.total_count),
      photoBytes: toNumber(summary.photo_bytes),
      photoCount: toNumber(summary.photo_count),
      videoBytes: toNumber(summary.video_bytes),
      videoCount: toNumber(summary.video_count),
      screenshotBytes: toNumber(summary.screenshot_bytes),
      screenshotCount: toNumber(summary.screenshot_count),
      rawBytes: toNumber(summary.raw_bytes),
      rawCount: toNumber(summary.raw_count),
      livePhotoBytes: toNumber(summary.live_bytes),
      trashBytes: toNumber(trashRow.trash_bytes),
      trashCount: toNumber(trashRow.trash_count),
      byLibrary,
    };
    if (dbCache.byScope.size >= 32) {
      const oldest = dbCache.byScope.keys().next().value;
      if (oldest !== undefined) dbCache.byScope.delete(oldest);
    }
    if (!db.isTransaction) dbCache.byScope.set(libScopeKey, cachedSummary);
  }

  const filter: MediaFilterParams = {
    ...(opts.mediaType ? { mediaType: opts.mediaType } : {}),
    ...(opts.minBytes && opts.minBytes > 0 ? { minFileSizeBytes: opts.minBytes } : {}),
    ...(opts.screenshotsOnly ? { screenshotsOnly: true } : {}),
    ...(opts.rawOnly ? { rawOnly: true } : {}),
    ...(Array.isArray(opts.allowedLibraryIds) ? { allowedLibraryIds: opts.allowedLibraryIds } : {}),
  };
  const where = buildWhereClause(db, filter);
  const largeRows = db
    .prepare(
      `SELECT ${MEDIA_ITEM_SELECT}, m.rel_path, m.folder_path, m.ext, m.live_photo_size, l.name AS library_name
       FROM media m JOIN libraries l ON l.id = m.library_id ${where.sql}
       ORDER BY (m.file_size + COALESCE(m.live_photo_size, 0)) DESC, m.id DESC LIMIT ?`,
    )
    .all(...where.params, Number.isFinite(opts.limit) ? Math.min(300, Math.max(10, Math.trunc(opts.limit!))) : 100) as Array<Record<string, unknown>>;

  return {
    ...cachedSummary,
    largestItems: largeRows.map((r) => ({
      ...mapMediaRow(r),
      relPath: String(r.rel_path),
      folderPath: String(r.folder_path),
      libraryName: String(r.library_name),
      ext: String(r.ext),
      livePhotoSize: r.live_photo_size === null ? null : toNumber(r.live_photo_size),
    })),
  };
}

const readStats = catalogSummaryCache<LibraryStats>(['media', 'privacy']);

export function getLibraryStats(
  db: DatabaseSync,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
): LibraryStats {
  const activeScope = buildScopedMediaFilter(db, '', allowedLibraryIds, { kind: 'global' });
  const trashScope = buildScopedMediaFilter(db, '', allowedLibraryIds, { kind: 'locked_only', unlockedKeys });
  const visible = buildAllPhotosVisibilitySql(db, '');
  const scopeKey = JSON.stringify([activeScope.andSql, activeScope.params, trashScope.andSql, trashScope.params, visible]);
  const activeWhere = Array.isArray(allowedLibraryIds) ? 'deleted_at IS NULL' : '+deleted_at IS NULL';
  const result = readStats(db, scopeKey, () => {
    const activeRow = db
      .prepare(
        `SELECT COUNT(*) AS total_media, COUNT(CASE WHEN media_type = 'photo' THEN 1 END) AS photo_count,
                ${visible.clause ? `COUNT(*) FILTER (WHERE ${visible.clause}) AS all_photos_count,` : ''}
                COUNT(CASE WHEN media_type = 'video' THEN 1 END) AS video_count, COUNT(CASE WHEN is_favorite = 1 THEN 1 END) AS favorite_count,
                COUNT(CASE WHEN is_organized = 0 THEN 1 END) AS inbox_count,
                COALESCE(SUM(file_size + COALESCE(live_photo_size, 0)), 0) AS total_bytes
         FROM media WHERE ${activeWhere} ${activeScope.andSql}`,
      )
      .get(...visible.params, ...activeScope.params) as Record<string, unknown>;
    const trashRow = db
      .prepare(
        `SELECT COUNT(*) AS trash_count, COALESCE(SUM(file_size + COALESCE(live_photo_size, 0)), 0) AS trash_bytes
         FROM media WHERE deleted_at IS NOT NULL ${trashScope.andSql}`,
      )
      .get(...trashScope.params) as Record<string, unknown>;

    return {
      totalMedia: toNumber(activeRow.total_media),
      allPhotosCount: toNumber(activeRow.all_photos_count ?? activeRow.total_media),
      photoCount: toNumber(activeRow.photo_count),
      videoCount: toNumber(activeRow.video_count),
      favoriteCount: toNumber(activeRow.favorite_count),
      inboxCount: toNumber(activeRow.inbox_count),
      trashCount: toNumber(trashRow.trash_count),
      trashBytes: toNumber(trashRow.trash_bytes),
      totalBytes: toNumber(activeRow.total_bytes),
    };
  });
  return { ...result };
}
