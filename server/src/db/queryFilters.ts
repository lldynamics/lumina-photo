import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { parsePeriodKey } from '../dateEstimate.js';
import {
  buildPrivacySqlCondition,
  getBlockingLockRule,
  listFolderPrivacyRules,
} from '../media/folderPrivacy.js';
import { RAW_EXTS } from '../media/formats.js';
import type { MediaFilterParams, MediaItem, MediaType } from '../types.js';
import { toNumber } from './connection.js';
import {
  searchColumns,
  shortSearchReady,
  shortSearchToken,
} from './mediaFts.js';
import { isFtsTrigramEnabled } from './schema.js';

const searchLikePredicates = searchColumns
  .map((column) => `f.${column} LIKE ? ESCAPE '\\'`)
  .join(' OR ');

export function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function buildAllowedLibraryCondition(
  columnExpr: string,
  allowedLibraryIds?: number[] | null,
): { clause: string; params: number[] } {
  if (!Array.isArray(allowedLibraryIds)) {
    return { clause: '', params: [] };
  }
  if (allowedLibraryIds.length === 0) {
    return { clause: '1 = 0', params: [] };
  }
  const ph = allowedLibraryIds.map(() => '?').join(',');
  return { clause: `${columnExpr} IN (${ph})`, params: [...allowedLibraryIds] };
}

export function buildScopedMediaFilter(
  db: DatabaseSync,
  tableAlias: string,
  allowedLibraryIds?: number[] | null,
  privacyMode: Parameters<typeof buildPrivacySqlCondition>[2] = { kind: 'global' },
): {
  clauses: string[];
  andSql: string;
  whereSql: string;
  params: Array<string | number>;
  hasPrivacy: boolean;
  hasScope: boolean;
} {
  const libCol = tableAlias ? `${tableAlias}.library_id` : 'library_id';
  const libCond = buildAllowedLibraryCondition(libCol, allowedLibraryIds);
  const privCond = buildPrivacySqlCondition(db, tableAlias, privacyMode);
  const clauses = [libCond.clause, privCond.clause].filter(Boolean);
  return {
    clauses,
    andSql: clauses.map((c) => `AND ${c}`).join(' '),
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params: [...libCond.params, ...privCond.params],
    hasPrivacy: Boolean(privCond.clause),
    hasScope: Array.isArray(allowedLibraryIds) || Boolean(privCond.clause),
  };
}

export function hasUnauthorizedLinkedMedia(
  db: DatabaseSync,
  joinTable: 'album_media' | 'media_tags' | 'media_faces',
  joinColumn: 'album_id' | 'tag_id' | 'person_id',
  ids: number[],
  allowed: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): boolean {
  if (!ids.length) return false;
  const privacy = buildPrivacySqlCondition(db, 'm', { kind: 'locked_only', unlockedKeys });
  const violations: string[] = [];
  const params: Array<string | number> = [JSON.stringify(ids)];
  if (allowed !== null) {
    violations.push('m.library_id NOT IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(allowed));
  }
  if (privacy.clause) {
    violations.push(`NOT (${privacy.clause})`);
    params.push(...privacy.params);
  }
  if (!violations.length) return false;
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM ${joinTable} jt JOIN media m ON m.id = jt.media_id
         WHERE jt.${joinColumn} IN (SELECT value FROM json_each(?)) AND (${violations.join(' OR ')}) LIMIT 1`,
      )
      .get(...params),
  );
}

export function getDescendantAlbumIds(
  db: DatabaseSync,
  rootAlbumId: number,
): number[] {
  const rows = db
    .prepare(
      `
      WITH RECURSIVE tree(id) AS (
        SELECT id FROM albums WHERE id = ?
        UNION
        SELECT a.id FROM albums a JOIN tree t ON a.parent_id = t.id
      )
      SELECT id FROM tree
      `,
    )
    .all(rootAlbumId) as Array<{ id: number | bigint }>;
  return rows.map((r) => toNumber(r.id));
}

export interface WhereSpec {
  sql: string;
  params: SQLInputValue[];
}

export function buildWhereClause(
  db: DatabaseSync,
  filter: MediaFilterParams = {},
  extraClauses: string[] = [],
  extraParams: SQLInputValue[] = [],
): WhereSpec {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];

  if (filter.matchNone) clauses.push('0');
  if (filter.trashedOnly) {
    clauses.push('m.deleted_at IS NOT NULL');
  } else {
    clauses.push('m.deleted_at IS NULL');
  }

  if (filter.mediaType) {
    clauses.push('m.media_type = ?');
    params.push(filter.mediaType);
  }

  if (filter.favoriteOnly) {
    clauses.push('m.is_favorite = 1');
  }

  if (filter.inboxOnly) {
    clauses.push('m.is_organized = 0');
  }

  if (filter.screenshotsOnly) {
    clauses.push('m.is_screenshot = 1');
  }

  if (filter.minRating && filter.minRating > 0) {
    clauses.push('m.rating >= ?');
    params.push(filter.minRating);
  }

  if (filter.minFileSizeBytes && filter.minFileSizeBytes > 0) {
    clauses.push('m.file_size >= ?');
    params.push(filter.minFileSizeBytes);
  }

  if (filter.maxFileSizeBytes && filter.maxFileSizeBytes > 0) {
    clauses.push('m.file_size <= ?');
    params.push(filter.maxFileSizeBytes);
  }

  if (filter.rawOnly) {
    const rawList = Array.from(RAW_EXTS);
    clauses.push(`m.ext IN (${rawList.map(() => '?').join(',')})`);
    params.push(...rawList);
  }

  if (filter.hasLivePhotoOnly) {
    clauses.push(
      "m.live_photo_rel_path IS NOT NULL AND m.live_photo_rel_path != ''",
    );
  }

  if (filter.location && filter.location.trim()) {
    clauses.push('m.location_name = ?');
    params.push(filter.location.trim());
  }

  if (
    filter.minLat !== undefined &&
    filter.maxLat !== undefined &&
    filter.minLng !== undefined &&
    filter.maxLng !== undefined
  ) {
    const latLow = Math.max(-90, Math.min(filter.minLat, filter.maxLat));
    const latHigh = Math.min(90, Math.max(filter.minLat, filter.maxLat));
    clauses.push('m.gps_lat IS NOT NULL AND m.gps_lng IS NOT NULL');
    clauses.push('m.gps_lat >= ? AND m.gps_lat <= ?');
    params.push(latLow, latHigh);
    if (filter.minLng <= filter.maxLng) {
      clauses.push('m.gps_lng >= ? AND m.gps_lng <= ?');
      params.push(filter.minLng, filter.maxLng);
    } else {
      clauses.push('(m.gps_lng >= ? OR m.gps_lng <= ?)');
      params.push(filter.minLng, filter.maxLng);
    }
  }

  // For estimated dates, a year range matches when it overlaps the requested interval.
  // Seasons have no universal calendar bounds. Without a year they cannot satisfy a dated search.
  const addDateBound = (lower: boolean, raw: string | number) => {
    const calendarDay = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw);
    const date = new Date(raw);
    if (!Number.isFinite(date.getTime())) return;
    const year = calendarDay ? String(raw).slice(0, 4) : String(date.getFullYear()).padStart(4, '0');
    const op = lower ? '>=' : '<=';
    const exact = calendarDay ? 'm.day_bucket' : 'm.taken_at_ts';
    clauses.push(`((m.estimated_period IS NULL AND ${exact} ${op} ?) OR
      (substr(m.estimated_period,1,4) > '0000' AND substr(m.estimated_period,${lower ? 6 : 1},4) ${op} ?))`);
    params.push(calendarDay ? raw : date.getTime(), year);
  };
  if (filter.recentDays && filter.recentDays > 0) {
    addDateBound(true, Date.now() - filter.recentDays * 86400_000);
    clauses.push("(m.estimated_period IS NULL OR substr(m.estimated_period,1,4) <= ?)");
    params.push(String(new Date().getFullYear()).padStart(4, '0'));
  }
  if (filter.dateFrom?.trim()) addDateBound(true, filter.dateFrom.trim());
  if (filter.dateTo?.trim()) addDateBound(false, filter.dateTo.trim());

  if (filter.libraryId !== undefined) {
    clauses.push('m.library_id = ?');
    params.push(filter.libraryId);
  }

  if (filter.allowedLibraryIds !== undefined) {
    if (filter.allowedLibraryIds.length === 0) {
      clauses.push('1 = 0');
    } else {
      const ph = filter.allowedLibraryIds.map(() => '?').join(',');
      clauses.push(`m.library_id IN (${ph})`);
      params.push(...filter.allowedLibraryIds);
    }
  }

  if (filter.namedLocationOnly) clauses.push("m.location_name IS NOT NULL AND m.location_name != ''");
  if (filter.folderPath !== undefined) {
    const cleanFolder = filter.folderPath.replace(/^\/+|\/+$/g, '');
    if (filter.includeSubfolders) {
      if (cleanFolder.length > 0) {
        clauses.push('(m.folder_path = ? OR (m.folder_path >= ? AND m.folder_path < ?))');
        params.push(cleanFolder, `${cleanFolder}/`, `${cleanFolder}0`);
      }
    } else {
      clauses.push('m.folder_path = ?');
      params.push(cleanFolder);
    }
  }

  const useDrivingSubquery = extraClauses.length === 0;
  if (filter.albumId !== undefined) {
    const includeSub = filter.includeSubAlbums !== false;
    const ids = includeSub
      ? getDescendantAlbumIds(db, filter.albumId)
      : [filter.albumId];
    if (ids.length === 0) {
      clauses.push('1 = 0');
    } else if (ids.length === 1) {
      clauses.push(
        useDrivingSubquery
          ? 'm.id IN (SELECT media_id FROM album_media WHERE album_id = ?)'
          : 'EXISTS (SELECT 1 FROM album_media am WHERE am.media_id = m.id AND am.album_id = ?)',
      );
      params.push(ids[0]);
    } else {
      const placeholders = ids.map(() => '?').join(',');
      clauses.push(
        useDrivingSubquery
          ? `m.id IN (SELECT media_id FROM album_media WHERE album_id IN (${placeholders}))`
          : `EXISTS (SELECT 1 FROM album_media am WHERE am.media_id = m.id AND am.album_id IN (${placeholders}))`,
      );
      params.push(...ids);
    }
  }

  if (filter.tagPath) {
    const cleanTag = filter.tagPath.trim();
    if (cleanTag.length > 0) {
      const tagRows = db
        .prepare("SELECT id FROM tags WHERE path = ? OR path LIKE ? ESCAPE '\\'")
        .all(cleanTag, `${escapeLike(cleanTag)}/%`) as Array<{ id: number | bigint }>;
      const tagIds = tagRows.map((r) => toNumber(r.id));
      if (tagIds.length === 0) {
        clauses.push('1 = 0');
      } else if (tagIds.length === 1) {
        clauses.push(
          useDrivingSubquery
            ? 'm.id IN (SELECT media_id FROM media_tags WHERE tag_id = ?)'
            : 'EXISTS (SELECT 1 FROM media_tags mt WHERE mt.media_id = m.id AND mt.tag_id = ?)',
        );
        params.push(tagIds[0]);
      } else {
        const ph = tagIds.map(() => '?').join(',');
        clauses.push(
          useDrivingSubquery
            ? `m.id IN (SELECT media_id FROM media_tags WHERE tag_id IN (${ph}))`
            : `EXISTS (SELECT 1 FROM media_tags mt WHERE mt.media_id = m.id AND mt.tag_id IN (${ph}))`,
        );
        params.push(...tagIds);
      }
    }
  }

  if (filter.personId !== undefined && filter.personId > 0) {
    clauses.push(
      useDrivingSubquery
        ? 'm.id IN (SELECT media_id FROM media_faces WHERE person_id = ?)'
        : 'EXISTS (SELECT 1 FROM media_faces mf WHERE mf.media_id = m.id AND mf.person_id = ?)',
    );
    params.push(filter.personId);
  }

  if (filter.search) {
    const rawTerms = filter.search
      .trim()
      .slice(0, 200)
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const terms = Array.from(new Set(rawTerms)).slice(0, 10);
    const useTrigram = isFtsTrigramEnabled();
    let useShortIndex: boolean | undefined;
    const trigramPhrases: string[] = [];
    const indexedShortTokens: string[] = [];
    const indexedShortLikes: string[] = [];
    const unindexedLikes: string[] = [];

    for (const term of terms) {
      const codePointLen = Array.from(term).length;
      if (useTrigram && codePointLen >= 3) {
        // FTS5 trigram phrase match uses the inverted trigram index for any >=3 codepoint substring
        trigramPhrases.push(`"${term.replace(/"/g, '""')}"`);
      } else {
        const token = shortSearchToken(term);
        if (token && useShortIndex === undefined) useShortIndex = shortSearchReady(db);
        const like = `%${escapeLike(term)}%`;
        if (token && useShortIndex) {
          indexedShortTokens.push(token);
          indexedShortLikes.push(like);
        } else {
          unindexedLikes.push(like);
        }
      }
    }

    if (trigramPhrases.length > 0) {
      clauses.push('m.id IN (SELECT rowid FROM media_fts WHERE media_fts MATCH ?)');
      params.push(trigramPhrases.join(' '));
    }
    if (indexedShortTokens.length > 0) {
      const shortLikeChecks = indexedShortLikes.map(() => `(${searchLikePredicates})`).join(' AND ');
      clauses.push(
        `m.id IN (SELECT f.rowid FROM media_fts_short CROSS JOIN media_fts f ON f.rowid = media_fts_short.rowid WHERE media_fts_short MATCH ? AND ${shortLikeChecks})`,
      );
      params.push(indexedShortTokens.join(' '));
      for (const like of indexedShortLikes) {
        params.push(...searchColumns.map(() => like));
      }
    }
    if (unindexedLikes.length > 0) {
      const unindexedChecks = unindexedLikes.map(() => `(${searchLikePredicates})`).join(' AND ');
      clauses.push(`m.id IN (SELECT f.rowid FROM media_fts f WHERE ${unindexedChecks})`);
      for (const like of unindexedLikes) {
        params.push(...searchColumns.map(() => like));
      }
    }
  }

  // Apply folder privacy (locked folders & excluded folders)
  const scopedCollectionView =
    filter.albumId !== undefined ||
    filter.tagPath !== undefined ||
    filter.personId !== undefined;
  const privacyCond = filter.trashedOnly
    ? buildPrivacySqlCondition(db, 'm', {
        kind: 'locked_only',
        unlockedKeys: filter.unlockedFolderKeys,
      })
    : filter.libraryId !== undefined && filter.folderPath !== undefined
      ? buildPrivacySqlCondition(db, 'm', {
          kind: 'folder',
          targetLibraryId: filter.libraryId,
          targetFolderPath: filter.folderPath.replace(/^\/+|\/+$/g, ''),
          unlockedKeys: filter.unlockedFolderKeys,
        })
      : buildPrivacySqlCondition(db, 'm', {
          kind: 'global',
          ...(scopedCollectionView ? { unlockedKeys: filter.unlockedFolderKeys } : {}),
        });

  if (privacyCond.clause) {
    clauses.push(privacyCond.clause);
    params.push(...privacyCond.params);
  }

  for (let i = 0; i < extraClauses.length; i++) {
    clauses.push(extraClauses[i]);
  }
  for (let i = 0; i < extraParams.length; i++) {
    params.push(extraParams[i]);
  }

  return {
    sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

export function mapMediaRow(row: Record<string, unknown>): MediaItem {
  return {
    id: toNumber(row.id),
    libraryId: toNumber(row.library_id),
    filename: String(row.filename),
    mediaType: row.media_type as MediaType,
    width: toNumber(row.width, 400),
    height: toNumber(row.height, 300),
    durationMs: row.duration_ms === null ? null : toNumber(row.duration_ms),
    takenAt: String(row.taken_at),
    takenAtTs: toNumber(row.taken_at_ts),
    monthBucket: String(row.estimated_period ?? row.month_bucket),
    estimatedDate: parsePeriodKey(row.estimated_period),
    dayBucket: String(row.day_bucket),
    thumbhash: row.thumbhash === null ? null : String(row.thumbhash),
    thumbReady: toNumber(row.thumb_ready) === 1,
    ...(row.missing_since ? { isMissing: true } : {}),
    hasLivePhoto:
      row.live_photo_rel_path !== null &&
      String(row.live_photo_rel_path).length > 0,
    isFavorite: toNumber(row.is_favorite) === 1,
    rating: toNumber(row.rating),
    isOrganized: toNumber(row.is_organized) === 1,
    isScreenshot: toNumber(row.is_screenshot) === 1,
    fileSize: toNumber(row.file_size),
    mtimeMs: row.mtime_ms === undefined ? undefined : toNumber(row.mtime_ms),
    locationName:
      row.location_name === null || row.location_name === undefined
        ? null
        : String(row.location_name),
    deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
  };
}

export const MEDIA_ITEM_SELECT = `
  m.id,
  m.library_id,
  m.filename,
  m.media_type,
  m.width,
  m.height,
  m.duration_ms,
  m.taken_at,
  m.taken_at_ts,
  m.month_bucket,
  m.estimated_period,
  m.day_bucket,
  m.thumbhash,
  m.thumb_ready,
  m.missing_since,
  m.live_photo_rel_path,
  m.is_favorite,
  m.rating,
  m.is_organized,
  m.is_screenshot,
  m.file_size,
  m.mtime_ms,
  m.location_name,
  m.deleted_at
`;

export function sanitizeMediaFilterParams(raw: unknown): MediaFilterParams {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: MediaFilterParams = {};
  if (obj.mediaType === 'photo' || obj.mediaType === 'video') {
    out.mediaType = obj.mediaType;
  }
  if (obj.matchNone === true) out.matchNone = true;
  if (obj.favoriteOnly === true) out.favoriteOnly = true;
  if (obj.inboxOnly === true) out.inboxOnly = true;
  if (obj.screenshotsOnly === true) out.screenshotsOnly = true;
  if (obj.rawOnly === true) out.rawOnly = true;
  if (obj.hasLivePhotoOnly === true) out.hasLivePhotoOnly = true;
  if (typeof obj.minRating === 'number' && Number.isFinite(obj.minRating) && obj.minRating >= 1 && obj.minRating <= 5) {
    out.minRating = Math.round(obj.minRating);
  }
  if (typeof obj.minFileSizeBytes === 'number' && Number.isFinite(obj.minFileSizeBytes) && obj.minFileSizeBytes > 0) {
    out.minFileSizeBytes = Math.round(obj.minFileSizeBytes);
  }
  if (typeof obj.maxFileSizeBytes === 'number' && Number.isFinite(obj.maxFileSizeBytes) && obj.maxFileSizeBytes > 0) {
    out.maxFileSizeBytes = Math.round(obj.maxFileSizeBytes);
  }
  if (typeof obj.recentDays === 'number' && Number.isFinite(obj.recentDays) && obj.recentDays > 0) {
    out.recentDays = Math.min(365_000, Math.max(1, Math.round(obj.recentDays)));
  }
  if (typeof obj.tagPath === 'string' && obj.tagPath.trim()) {
    out.tagPath = obj.tagPath.trim();
  }
  if (typeof obj.location === 'string' && obj.location.trim()) {
    out.location = obj.location.trim();
  }
  if (typeof obj.search === 'string' && obj.search.trim()) {
    out.search = obj.search.trim();
  }
  if (typeof obj.dateFrom === 'string' && obj.dateFrom.trim()) {
    out.dateFrom = obj.dateFrom.trim();
  }
  if (typeof obj.dateTo === 'string' && obj.dateTo.trim()) {
    out.dateTo = obj.dateTo.trim();
  }
  if (typeof obj.personId === 'number' && Number.isInteger(obj.personId) && obj.personId > 0) {
    out.personId = obj.personId;
  }
  if (typeof obj.libraryId === 'number' && Number.isInteger(obj.libraryId) && obj.libraryId > 0) {
    out.libraryId = obj.libraryId;
  }
  if (typeof obj.albumId === 'number' && Number.isInteger(obj.albumId) && obj.albumId > 0) {
    out.albumId = obj.albumId;
  }
  if (typeof obj.includeSubAlbums === 'boolean') {
    out.includeSubAlbums = obj.includeSubAlbums;
  }
  if (typeof obj.folderPath === 'string') {
    const cleanFp = obj.folderPath
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .trim();
    if (
      obj.folderPath === '' || (cleanFp &&
      !cleanFp.split('/').some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.')))
    ) {
      out.folderPath = cleanFp;
    } else {
      out.matchNone = true;
    }
  }
  if (typeof obj.includeSubfolders === 'boolean') {
    out.includeSubfolders = obj.includeSubfolders;
  }
  return out;
}

export function isSmartAlbumFilterVisible(
  filter: MediaFilterParams,
  allowedLibraryIds: number[] | null | undefined,
  unlockedKeys: ReadonlySet<string> | undefined,
  privacyRules: ReturnType<typeof listFolderPrivacyRules>,
): boolean {
  if (Array.isArray(allowedLibraryIds) && (filter.libraryId === undefined || !allowedLibraryIds.includes(filter.libraryId))) {
    return false;
  }
  const folder = filter.folderPath;
  return folder === undefined || !privacyRules.some(rule =>
    rule.isLocked && (filter.libraryId === undefined || filter.libraryId === rule.libraryId) &&
    getBlockingLockRule(privacyRules, rule.libraryId, folder, unlockedKeys));
}
