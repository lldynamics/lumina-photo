import type { DatabaseSync } from 'node:sqlite';
import { RAW_EXTS } from '../media/formats.js';
import type {
  GpsPointCluster,
  LibraryStats,
  LocationCluster,
  LocationsSummaryResponse,
  MediaFilterParams,
  MediaType,
  StorageBreakdownResponse,
  StorageMediaItem,
} from '../types.js';
import { toNumber } from './connection.js';
import {
  buildAllowedLibraryCondition,
  buildScopedMediaFilter,
  buildWhereClause,
  mapMediaRow,
  MEDIA_ITEM_SELECT,
} from './queryFilters.js';

function getCoverMtimeMap(
  db: DatabaseSync,
  coverIds: Array<number | null>,
): Map<number, number> {
  const uniqueIds = Array.from(
    new Set(coverIds.filter((id): id is number => id !== null && id > 0)),
  );
  const map = new Map<number, number>();
  if (uniqueIds.length === 0) return map;
  const rows = db
    .prepare('SELECT id, mtime_ms FROM media WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(uniqueIds)) as Array<{ id: number | bigint; mtime_ms: number | bigint }>;
  for (const r of rows) {
    map.set(toNumber(r.id), toNumber(r.mtime_ms));
  }
  return map;
}

export function getLocationsSummary(
  db: DatabaseSync,
  allowedLibraryIds?: number[] | null,
): LocationsSummaryResponse {
  const scope = buildScopedMediaFilter(db, '', allowedLibraryIds);
  const scopeSql = scope.andSql;
  const scopeParams = scope.params;

  const cityRows = db
    .prepare(
      `
      SELECT
        location_name,
        COUNT(*) AS cnt,
        AVG(gps_lat) AS avg_lat,
        AVG(gps_lng) AS avg_lng,
        MAX(taken_at) AS latest_taken_at,
        MAX(id) AS cover_id
      FROM media
      WHERE deleted_at IS NULL AND location_name IS NOT NULL AND location_name != '' ${scopeSql}
      GROUP BY location_name
      ORDER BY cnt DESC, location_name ASC
      `,
    )
    .all(...scopeParams) as Array<Record<string, unknown>>;

  const pointRows = db
    .prepare(
      `
      SELECT
        ROUND(gps_lat, 1) AS lat_bin,
        ROUND(gps_lng, 1) AS lng_bin,
        AVG(gps_lat) AS avg_lat,
        AVG(gps_lng) AS avg_lng,
        COUNT(*) AS cnt,
        MAX(location_name) AS loc_name,
        MAX(id) AS cover_id
      FROM media
      WHERE deleted_at IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL ${scopeSql}
      GROUP BY ROUND(gps_lat, 1), ROUND(gps_lng, 1)
      ORDER BY cnt DESC
      LIMIT 500
      `,
    )
    .all(...scopeParams) as Array<Record<string, unknown>>;

  const coverIds = [
    ...cityRows.map((r) => (r.cover_id === null ? null : toNumber(r.cover_id))),
    ...pointRows.map((r) => (r.cover_id === null ? null : toNumber(r.cover_id))),
  ];
  const mtimeMap = getCoverMtimeMap(db, coverIds);

  const cities: LocationCluster[] = cityRows.map((r) => {
    const coverId = r.cover_id === null ? null : toNumber(r.cover_id);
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
    const lat = Number(r.avg_lat ?? r.lat_bin);
    const lng = Number(r.avg_lng ?? r.lng_bin);
    const coverId = r.cover_id === null ? null : toNumber(r.cover_id);
    return {
      key: `${r.lat_bin},${r.lng_bin}`,
      lat,
      lng,
      count: toNumber(r.cnt),
      locationName: r.loc_name === null ? null : String(r.loc_name),
      coverMediaId: coverId,
      coverMtimeMs: coverId !== null ? mtimeMap.get(coverId) : undefined,
    };
  });

  const totalWithLocation = cities.reduce((sum, c) => sum + c.count, 0);
  let totalWithGps: number;
  if (points.length < 500) {
    totalWithGps = points.reduce((sum, p) => sum + p.count, 0);
  } else {
    const gpsCountRow = db
      .prepare(
        `
        SELECT COUNT(*) AS with_gps
        FROM media
        WHERE deleted_at IS NULL AND gps_lat IS NOT NULL AND gps_lng IS NOT NULL ${scopeSql}
        `,
      )
      .get(...scopeParams) as { with_gps: number | bigint };
    totalWithGps = toNumber(gpsCountRow.with_gps);
  }

  return {
    totalWithGps,
    totalWithLocation,
    totalCities: cities.length,
    cities,
    points,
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
  } = {},
): StorageBreakdownResponse {
  const libTableCond = buildAllowedLibraryCondition(
    'l.id',
    opts.allowedLibraryIds,
  );
  const libTableWhere = libTableCond.clause
    ? `WHERE ${libTableCond.clause}`
    : '';
  const libs = db
    .prepare(`SELECT l.id, l.name FROM libraries l ${libTableWhere}`)
    .all(...libTableCond.params) as Array<{ id: number | bigint; name: string }>;

  if (libs.length === 0) {
    return {
      totalBytes: 0,
      totalCount: 0,
      photoBytes: 0,
      photoCount: 0,
      videoBytes: 0,
      videoCount: 0,
      screenshotBytes: 0,
      screenshotCount: 0,
      rawBytes: 0,
      rawCount: 0,
      livePhotoBytes: 0,
      trashBytes: 0,
      trashCount: 0,
      byLibrary: [],
      largestItems: [],
    };
  }

  const rawExts = Array.from(RAW_EXTS);
  const rawPh = rawExts.map(() => '?').join(',');
  const sumScope = buildScopedMediaFilter(db, '', opts.allowedLibraryIds);
  const libWhere = sumScope.whereSql;
  const sumParams = sumScope.params;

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
    summary = db
      .prepare(`SELECT ${summaryAggSql} FROM media ${libWhere}`)
      .get(...rawExts, ...rawExts, ...sumParams) as Record<string, unknown>;
    byLibrary = [
      {
        libraryId: toNumber(libs[0].id),
        name: String(libs[0].name),
        totalBytes: toNumber(summary.total_bytes),
        itemCount: toNumber(summary.total_count),
      },
    ];
  } else if (libs.length <= 16) {
    const libAggSql = libs
      .map(
        (_, i) =>
          `COUNT(CASE WHEN deleted_at IS NULL AND library_id = ? THEN 1 END) AS lib_cnt_${i},` +
          `COALESCE(SUM(CASE WHEN deleted_at IS NULL AND library_id = ? THEN file_size + COALESCE(live_photo_size, 0) ELSE 0 END), 0) AS lib_bytes_${i}`,
      )
      .join(',\n');
    const libParams = libs.flatMap((l) => {
      const id = toNumber(l.id);
      return [id, id];
    });
    summary = db
      .prepare(`SELECT ${summaryAggSql}, ${libAggSql} FROM media ${libWhere}`)
      .get(...rawExts, ...rawExts, ...libParams, ...sumParams) as Record<string, unknown>;
    byLibrary = libs
      .map((l, i) => ({
        libraryId: toNumber(l.id),
        name: String(l.name),
        totalBytes: toNumber(summary[`lib_bytes_${i}`]),
        itemCount: toNumber(summary[`lib_cnt_${i}`]),
      }))
      .sort((a, b) => b.totalBytes - a.totalBytes || a.libraryId - b.libraryId);
  } else {
    const groupedRows = db
      .prepare(`SELECT library_id, ${summaryAggSql} FROM media ${libWhere} GROUP BY library_id`)
      .all(...rawExts, ...rawExts, ...sumParams) as Array<Record<string, unknown>>;
    const summaryKeys = [
      'total_count',
      'total_bytes',
      'photo_count',
      'photo_bytes',
      'video_count',
      'video_bytes',
      'screenshot_count',
      'screenshot_bytes',
      'raw_count',
      'raw_bytes',
      'live_bytes',
      'trash_count',
      'trash_bytes',
    ] as const;
    const totals: Record<string, number> = Object.fromEntries(summaryKeys.map((k) => [k, 0]));
    const libTotals = new Map<number, { itemCount: number; totalBytes: number }>();
    for (const row of groupedRows) {
      for (const key of summaryKeys) {
        totals[key] += toNumber(row[key]);
      }
      libTotals.set(toNumber(row.library_id), {
        itemCount: toNumber(row.total_count),
        totalBytes: toNumber(row.total_bytes),
      });
    }
    summary = totals;
    byLibrary = libs
      .map((l) => {
        const libId = toNumber(l.id);
        const agg = libTotals.get(libId);
        return {
          libraryId: libId,
          name: String(l.name),
          totalBytes: agg?.totalBytes ?? 0,
          itemCount: agg?.itemCount ?? 0,
        };
      })
      .sort((a, b) => b.totalBytes - a.totalBytes || a.libraryId - b.libraryId);
  }

  const filter: MediaFilterParams = {};
  if (opts.mediaType) filter.mediaType = opts.mediaType;
  if (opts.minBytes && opts.minBytes > 0) filter.minFileSizeBytes = opts.minBytes;
  if (opts.screenshotsOnly) filter.screenshotsOnly = true;
  if (opts.rawOnly) filter.rawOnly = true;
  if (Array.isArray(opts.allowedLibraryIds)) {
    filter.allowedLibraryIds = opts.allowedLibraryIds;
  }

  const where = buildWhereClause(db, filter);
  const limit = Math.min(300, Math.max(10, opts.limit ?? 100));

  const largeRows = db
    .prepare(
      `
      SELECT ${MEDIA_ITEM_SELECT}, m.rel_path, m.folder_path, m.ext, m.live_photo_size, l.name AS library_name
      FROM media m
      JOIN libraries l ON l.id = m.library_id
      ${where.sql}
      ORDER BY (m.file_size + COALESCE(m.live_photo_size, 0)) DESC, m.id DESC
      LIMIT ?
      `,
    )
    .all(...where.params, limit) as Array<Record<string, unknown>>;

  const largestItems: StorageMediaItem[] = largeRows.map((r) => ({
    ...mapMediaRow(r),
    relPath: String(r.rel_path),
    folderPath: String(r.folder_path),
    libraryName: String(r.library_name),
    ext: String(r.ext),
    livePhotoSize:
      r.live_photo_size === null ? null : toNumber(r.live_photo_size),
  }));

  return {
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
    trashBytes: toNumber(summary.trash_bytes),
    trashCount: toNumber(summary.trash_count),
    byLibrary,
    largestItems,
  };
}

export function getLibraryStats(
  db: DatabaseSync,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
): LibraryStats {
  const activeScope = buildScopedMediaFilter(db, '', allowedLibraryIds, { kind: 'global' });
  const trashScope = buildScopedMediaFilter(db, '', allowedLibraryIds, {
    kind: 'locked_only',
    unlockedKeys,
  });

  const activeWhere = `WHERE deleted_at IS NULL ${activeScope.andSql}`;
  const activeRow = db
    .prepare(
      `
      SELECT
        COUNT(*) AS total_media,
        COUNT(CASE WHEN media_type = 'photo' THEN 1 END) AS photo_count,
        COUNT(CASE WHEN media_type = 'video' THEN 1 END) AS video_count,
        COUNT(CASE WHEN is_favorite = 1 THEN 1 END) AS favorite_count,
        COUNT(CASE WHEN is_organized = 0 THEN 1 END) AS inbox_count,
        COALESCE(SUM(file_size + COALESCE(live_photo_size, 0)), 0) AS total_bytes
      FROM media
      ${activeWhere}
      `,
    )
    .get(...activeScope.params) as Record<string, unknown>;

  const trashWhere = `WHERE deleted_at IS NOT NULL ${trashScope.andSql}`;
  const trashRow = db
    .prepare(
      `
      SELECT
        COUNT(*) AS trash_count,
        COALESCE(SUM(file_size + COALESCE(live_photo_size, 0)), 0) AS trash_bytes
      FROM media
      ${trashWhere}
      `,
    )
    .get(...trashScope.params) as Record<string, unknown>;

  return {
    totalMedia: toNumber(activeRow.total_media),
    photoCount: toNumber(activeRow.photo_count),
    videoCount: toNumber(activeRow.video_count),
    favoriteCount: toNumber(activeRow.favorite_count),
    inboxCount: toNumber(activeRow.inbox_count),
    trashCount: toNumber(trashRow.trash_count),
    trashBytes: toNumber(trashRow.trash_bytes),
    totalBytes: toNumber(activeRow.total_bytes),
  };
}
