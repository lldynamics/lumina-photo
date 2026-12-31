import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { parsePeriodKey } from '../dateEstimate.js';
import { buildAllPhotosVisibilitySql, buildPrivacySqlCondition, getBlockingLockRule, listFolderPrivacyRules } from '../media/folderPrivacy.js';
import { normalizeFolderPath } from '../media/folderPath.js';
import { RAW_EXTS } from '../media/formats.js';
import type { AuthStatusResponse, MediaFilterParams, MediaItem, MediaType } from '../types.js';
import { toNumber } from './connection.js';
import { searchColumns, shortSearchReady, shortSearchToken } from './mediaFts.js';
import { isFtsTrigramEnabled } from './schema.js';

const searchLikePredicates = searchColumns.map((column) => `f.${column} LIKE ? ESCAPE '\\'`).join(' OR ');

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function buildAllowedLibraryCondition(columnExpr: string, allowedLibraryIds?: number[] | null): { clause: string; params: number[] } {
  if (!Array.isArray(allowedLibraryIds)) return { clause: '', params: [] };
  if (allowedLibraryIds.length === 0) return { clause: '1 = 0', params: [] };
  return { clause: `${columnExpr} IN (${allowedLibraryIds.map(() => '?').join(',')})`, params: [...allowedLibraryIds] };
}

export function buildScopedMediaFilter(
  db: DatabaseSync,
  tableAlias: string,
  allowedLibraryIds?: number[] | null,
  privacyMode: Parameters<typeof buildPrivacySqlCondition>[2] = { kind: 'global' },
) {
  const libCond = buildAllowedLibraryCondition(tableAlias ? `${tableAlias}.library_id` : 'library_id', allowedLibraryIds);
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

export function personalTagOwner(auth: AuthStatusResponse | null): number | undefined {
  if (!auth?.authenticated || !auth.currentUser) return undefined;
  const id = auth.currentUser.id;
  return id === null ? 0 : Number.isSafeInteger(id) && id >= 0 ? id : undefined;
}

export function personalTagSpace(owner?: number): string | null {
  return owner !== undefined && Number.isSafeInteger(owner) && owner >= 0 ? `personal:${owner}` : null;
}

// Never accept a viewer identity from JSON, query parameters or a stored
// rule. Object spreads retain this symbol; a serialized filter loses access.
const tagViewer = Symbol('tagViewer');
type ScopedTagFilter = MediaFilterParams & { [tagViewer]?: string | null };
export function bindTagViewer(filter: ScopedTagFilter, owner?: number) {
  if (filter.tagId === undefined) return undefined;
  const space = personalTagSpace(owner);
  filter[tagViewer] = space;
  return space;
}

// Bound the index scan even when SQLite does not optimize the OR. The
// inner test excludes siblings such as "Trip!" between "Trip" and "Trip/".
const tagBranch = 't.path>=? AND t.path<? AND (t.path=? OR t.path>=?)';
const tagBounds = (path: string) => [path, path + '0', path, path + '/'];

// Empty legacy tags remain available. Protected tags require a visible photo.
export function visibleTagPredicate(scope: ReturnType<typeof buildScopedMediaFilter>) {
  const links = 'FROM media_tags mt JOIN media m ON m.id=mt.media_id WHERE mt.tag_id=t.id';
  return {
    sql: `(EXISTS (SELECT 1 ${links} AND m.deleted_at IS NULL ${scope.andSql})
      OR (t.space<>'protected' AND NOT EXISTS (SELECT 1 ${links} AND NOT (1 ${scope.andSql}))))`,
    params: [...scope.params, ...scope.params],
  };
}

export function visibleTagRows(
  db: DatabaseSync, scope: ReturnType<typeof buildScopedMediaFilter>, personal: string | null,
  branch?: { space: string; path: string },
) {
  if (branch) {
    // A filtered page needs membership, not a full count for each label.
    const visible = visibleTagPredicate(scope);
    return db.prepare(`SELECT t.id, t.path FROM tags t
      WHERE t.space IN ('shared','protected',?) AND t.space=? AND ${tagBranch}
        AND ${visible.sql}`)
      .all(personal, branch.space, ...tagBounds(branch.path), ...visible.params);
  }
  return db.prepare(`SELECT t.id, t.path, t.space, t.color, t.created_at,
      COUNT(CASE WHEN m.deleted_at IS NULL ${scope.andSql} THEN m.id END) AS item_count
    FROM tags t LEFT JOIN media_tags mt ON mt.tag_id=t.id LEFT JOIN media m ON m.id=mt.media_id
    WHERE t.space IN ('shared','protected',?)
    GROUP BY t.id HAVING item_count > 0 OR
      (t.space <> 'protected' AND COUNT(m.id)=COUNT(CASE WHEN 1 ${scope.andSql} THEN m.id END))
    ORDER BY t.path, t.id`).all(...scope.params, personal, ...scope.params);
}

function tagFilterIds(db: DatabaseSync, filter: ScopedTagFilter): number[] {
  const path = filter.tagPath?.trim();
  if (filter.tagId === undefined) {
    if (!path) return [];
    return db.prepare(`SELECT t.id FROM tags t WHERE t.space IN ('shared','protected') AND ${tagBranch}`)
      .all(...tagBounds(path)).map(row => toNumber(row.id));
  }
  if (!Number.isSafeInteger(filter.tagId) || filter.tagId <= 0) return [];
  const personal = filter[tagViewer] ?? null;
  const root = db.prepare("SELECT path, space FROM tags WHERE id=? AND space IN ('shared','protected',?)")
    .get(filter.tagId, personal);
  if (!root || (path !== undefined && root.path !== path)) return [];
  const scope = buildScopedMediaFilter(db, 'm', filter.allowedLibraryIds, { kind: 'global', unlockedKeys: filter.unlockedFolderKeys });
  const branch = visibleTagRows(db, scope, personal, { space: String(root.space), path: String(root.path) });
  if (!branch.some(row => toNumber(row.id) === filter.tagId)) return [];
  // As in tag management, do not assign descendants to an arbitrary
  // parent when two visible roots have the same name in the same space.
  if (branch.some(row => row.path === root.path && toNumber(row.id) !== filter.tagId)) return [filter.tagId];
  return branch.map(row => toNumber(row.id));
}

export function hasUnauthorizedLinkedMedia(
  db: DatabaseSync,
  joinTable: 'album_media' | 'media_tags' | 'media_faces' | 'edit_face_origins',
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

export function getDescendantAlbumIds(db: DatabaseSync, rootAlbumId: number): number[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM albums WHERE id = ?
         UNION
         SELECT a.id FROM albums a JOIN tree t ON a.parent_id = t.id
       ) SELECT id FROM tree`,
    )
    .all(rootAlbumId) as Array<{ id: number | bigint }>;
  return rows.map((r) => toNumber(r.id));
}

// Mutating a child can reveal the names of its ancestors. Include both
// directions without broadening the actual selection or deletion subtree.
export function albumScopeDenied(db: DatabaseSync, ids: number[], allowed: number[] | null, unlockedKeys?: ReadonlySet<string>) {
  if (!ids.length) return false;
  const scope = buildScopedMediaFilter(db, 'm', allowed, { kind: 'global', unlockedKeys });
  if (!scope.hasScope) return false;
  const roots = `WITH RECURSIVE targets(id) AS (SELECT value FROM json_each(?)),
    parents(id) AS (SELECT id FROM targets UNION SELECT a.parent_id FROM albums a JOIN parents p ON a.id=p.id WHERE a.parent_id IS NOT NULL)`;
  const input = JSON.stringify(ids);
  const related = db.prepare(`${roots},
    children(id) AS (SELECT id FROM targets UNION SELECT a.id FROM albums a JOIN children c ON a.parent_id=c.id)
    SELECT id FROM parents UNION SELECT id FROM children
  `).all(input).map(row => toNumber(row.id));
  if (hasUnauthorizedLinkedMedia(db, 'album_media', 'album_id', related, allowed, unlockedKeys)) return true;

  // Mirror getAlbumTree pruning. Even an empty sibling is hidden when its
  // parent has only hidden media. A public sibling of a visible parent is OK.
  return Boolean(db.prepare(`${roots},
    branches(root, id) AS (
      SELECT id, id FROM parents UNION SELECT b.root, a.id FROM albums a JOIN branches b ON a.parent_id=b.id
    )
    SELECT 1 FROM branches b JOIN album_media am ON am.album_id=b.id JOIN media m ON m.id=am.media_id
    GROUP BY b.root HAVING COUNT(*) > COUNT(CASE WHEN 1 ${scope.andSql} THEN 1 END)
      AND COUNT(CASE WHEN m.deleted_at IS NULL ${scope.andSql} THEN 1 END) = 0 LIMIT 1
  `).get(input, ...scope.params, ...scope.params));
}

export const indexedSearchSource = {
  media_fts: 'FROM media_fts WHERE media_fts MATCH ?',
  media_fts_short: 'FROM media_fts_short WHERE media_fts_short MATCH ?',
};

export interface WhereSpec {
  // Only a single indexed MATCH can be replaced independently of the other predicates.
  match?: { table: keyof typeof indexedSearchSource; param: number };
  sql: string;
  params: SQLInputValue[];
}

function addJoinFilter(
  clauses: string[],
  params: SQLInputValue[],
  useDrivingSubquery: boolean,
  table: string,
  alias: string,
  col: string,
  ids: number[],
) {
  if (ids.length === 0) {
    clauses.push('1 = 0');
    return;
  }
  const op = ids.length === 1 ? '= ?' : 'IN (SELECT value FROM json_each(?))';
  clauses.push(
    useDrivingSubquery
      ? `m.id IN (SELECT media_id FROM ${table} WHERE ${col} ${op})`
      : `EXISTS (SELECT 1 FROM ${table} ${alias} WHERE ${alias}.media_id = m.id AND ${alias}.${col} ${op})`,
  );
  params.push(ids.length === 1 ? ids[0] : JSON.stringify(ids));
}

export function buildWhereClause(
  db: DatabaseSync,
  filter: MediaFilterParams = {},
  extraClauses: string[] = [],
  extraParams: SQLInputValue[] = [],
): WhereSpec {
  const clauses: string[] = [filter.trashedOnly ? 'm.deleted_at IS NOT NULL' : 'm.deleted_at IS NULL'];
  const params: SQLInputValue[] = [];

  if (filter.matchNone) clauses.push('0');
  if (filter.mediaType) { clauses.push('m.media_type = ?'); params.push(filter.mediaType); }
  if (filter.favoriteOnly) clauses.push('m.is_favorite = 1');
  if (filter.inboxOnly) clauses.push('m.is_organized = 0');
  if (filter.groupPhotosOnly) {
    clauses.push("m.media_type='photo' AND EXISTS (SELECT 1 FROM media_faces f LEFT JOIN people p ON p.id=f.person_id " +
      "WHERE f.media_id=m.id AND COALESCE(p.is_hidden,0)=0 LIMIT 1 OFFSET 1)");
  }
  if (filter.outsideAlbumsOnly) clauses.push('NOT EXISTS (SELECT 1 FROM album_media am WHERE am.media_id=m.id)');
  if (filter.city?.trim()) {
    const city = filter.city.trim().replaceAll(' ', '').replace(/市$/, '');
    const place = "('·' || replace(m.location_name, ' ', '') || '·')";
    clauses.push(`(instr(${place},?) > 0 OR instr(${place},?) > 0)`);
    params.push(`·${city}·`, `·${city}市·`);
  }
  if (filter.screenshotsOnly) clauses.push('m.is_screenshot = 1');
  if (filter.minRating && filter.minRating > 0) { clauses.push('m.rating > 0 AND m.rating >= ?'); params.push(filter.minRating); }
  if (filter.minFileSizeBytes && filter.minFileSizeBytes > 0) { clauses.push('(m.file_size + COALESCE(m.live_photo_size, 0)) >= ?'); params.push(filter.minFileSizeBytes); }
  if (filter.maxFileSizeBytes && filter.maxFileSizeBytes > 0) { clauses.push('(m.file_size + COALESCE(m.live_photo_size, 0)) <= ?'); params.push(filter.maxFileSizeBytes); }
  if (filter.rawOnly) {
    const rawList = Array.from(RAW_EXTS);
    clauses.push(`m.ext IN (${rawList.map(() => '?').join(',')})`);
    params.push(...rawList);
  }
  if (filter.hasLivePhotoOnly) clauses.push("m.live_photo_rel_path IS NOT NULL AND m.live_photo_rel_path != ''");
  if (filter.overviewBucket) {
    const bucket = filter.overviewBucket;
    if (parsePeriodKey(bucket)) {
      clauses.push('m.estimated_period = ?');
      params.push(bucket);
    } else if (/^\d{4}-\d{2}(-\d{2})?$/.test(bucket)) {
      clauses.push('m.estimated_period IS NULL AND ' + (bucket.length === 7 ? 'm.month_bucket' : 'm.day_bucket') + ' = ?');
      params.push(bucket);
    } else clauses.push('0');
  }
  if (filter.location?.trim()) { clauses.push('m.location_name = ?'); params.push(filter.location.trim()); }

  if (filter.minLat !== undefined && filter.maxLat !== undefined && filter.minLng !== undefined && filter.maxLng !== undefined) {
    clauses.push('m.gps_lat IS NOT NULL AND m.gps_lng IS NOT NULL', 'm.gps_lat >= ? AND m.gps_lat <= ?');
    params.push(Math.max(-90, Math.min(filter.minLat, filter.maxLat)), Math.min(90, Math.max(filter.minLat, filter.maxLat)));
    clauses.push(filter.minLng <= filter.maxLng ? 'm.gps_lng >= ? AND m.gps_lng <= ?' : '(m.gps_lng >= ? OR m.gps_lng <= ?)');
    params.push(filter.minLng, filter.maxLng);
  }

  const addDateBound = (lower: boolean, raw: string | number) => {
    const calendarDay = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw);
    const date = new Date(raw);
    if (!Number.isFinite(date.getTime())) return;
    const year = calendarDay ? String(raw).slice(0, 4) : String(date.getFullYear()).padStart(4, '0');
    const op = lower ? '>=' : '<=';
    const exact = calendarDay ? 'm.day_bucket' : 'm.taken_at_ts';
    clauses.push(
      `((m.estimated_period IS NULL AND ${exact} ${op} ?) OR (substr(m.estimated_period,1,4) > '0000' AND substr(m.estimated_period,${lower ? 6 : 1},4) ${op} ?))`,
    );
    params.push(calendarDay ? raw : date.getTime(), year);
  };
  if (filter.recentDays && filter.recentDays > 0) {
    addDateBound(true, Date.now() - filter.recentDays * 86400_000);
    clauses.push('(m.estimated_period IS NULL OR substr(m.estimated_period,1,4) <= ?)');
    params.push(String(new Date().getFullYear()).padStart(4, '0'));
  }
  if (filter.dateFrom?.trim()) addDateBound(true, filter.dateFrom.trim());
  if (filter.dateTo?.trim()) addDateBound(false, filter.dateTo.trim());

  if (filter.libraryId !== undefined) { clauses.push('m.library_id = ?'); params.push(filter.libraryId); }
  if (filter.allowedLibraryIds !== undefined) {
    const libCond = buildAllowedLibraryCondition('m.library_id', filter.allowedLibraryIds);
    if (libCond.clause) { clauses.push(libCond.clause); params.push(...libCond.params); }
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
    const ids = filter.includeSubAlbums !== false ? getDescendantAlbumIds(db, filter.albumId) : [filter.albumId];
    addJoinFilter(clauses, params, useDrivingSubquery, 'album_media', 'am', 'album_id', ids);
  }
  if (filter.tagId !== undefined || filter.tagPath?.trim()) {
    addJoinFilter(clauses, params, useDrivingSubquery, 'media_tags', 'mt', 'tag_id', tagFilterIds(db, filter));
  }
  if (filter.personId !== undefined && filter.personId > 0) {
    addJoinFilter(clauses, params, useDrivingSubquery, 'media_faces', 'mf', 'person_id', [filter.personId]);
  }

  let match: WhereSpec['match'];
  if (filter.search?.includes('\0')) {
    // FTS5 parses NUL-terminated strings even for bound parameters.
    clauses.push('0');
  } else if (filter.search) {
    const terms = Array.from(new Set(filter.search.trim().slice(0, 200).split(/\s+/).filter(Boolean))).slice(0, 10);
    const useTrigram = isFtsTrigramEnabled();
    let useShortIndex: boolean | undefined;
    const trigramPhrases: string[] = [];
    const indexedShortTokens: string[] = [];
    const unindexedLikes: string[] = [];

    for (const term of terms) {
      if (useTrigram && Array.from(term).length >= 3) {
        trigramPhrases.push(`"${term.replace(/"/g, '""')}"`);
      } else {
        const token = shortSearchToken(term);
        if (token && useShortIndex === undefined) useShortIndex = shortSearchReady(db);
        const like = `%${escapeLike(term)}%`;
        if (token && useShortIndex) {
          indexedShortTokens.push(token);
        } else {
          unindexedLikes.push(like);
        }
      }
    }

    const addMatch = (table: keyof typeof indexedSearchSource, tokens: string[]) => {
      if (!tokens.length) return;
      if (!unindexedLikes.length && !(trigramPhrases.length && indexedShortTokens.length)) {
        match = { table, param: params.length };
      }
      clauses.push(`m.id IN (SELECT rowid ${indexedSearchSource[table]})`);
      params.push(tokens.join(' '));
    };
    addMatch('media_fts', trigramPhrases);
    // Short tokens encode exact code points without crossing field boundaries.
    addMatch('media_fts_short', indexedShortTokens);
    if (unindexedLikes.length > 0) {
      clauses.push(`m.id IN (SELECT f.rowid FROM media_fts f WHERE ${unindexedLikes.map(() => `(${searchLikePredicates})`).join(' AND ')})`);
      for (const like of unindexedLikes) params.push(...searchColumns.map(() => like));
    }
  }

  const scopedCollectionView = filter.albumId !== undefined || filter.tagId !== undefined || filter.tagPath !== undefined || filter.personId !== undefined;
  const privacyCond = filter.trashedOnly || filter.includeExcludedForVerify
    ? buildPrivacySqlCondition(db, 'm', { kind: 'locked_only', unlockedKeys: filter.unlockedFolderKeys })
    : filter.libraryId !== undefined && filter.folderPath !== undefined
      ? buildPrivacySqlCondition(db, 'm', {
          kind: 'folder',
          targetLibraryId: filter.libraryId,
          targetFolderPath: filter.folderPath.replace(/^\/+|\/+$/g, ''),
          unlockedKeys: filter.unlockedFolderKeys,
        })
      : buildPrivacySqlCondition(db, 'm', {
          kind: 'global',
          ...(scopedCollectionView || filter.includeUnlockedForSync ? { unlockedKeys: filter.unlockedFolderKeys } : {}),
        });
  if (privacyCond.clause) {
    clauses.push(privacyCond.clause);
    params.push(...privacyCond.params);
  }

  // This page preference only narrows the normal global visibility rules.
  if (filter.allPhotosView && !filter.search?.trim() && !scopedCollectionView &&
      !filter.trashedOnly && !filter.favoriteOnly && !filter.inboxOnly && filter.folderPath === undefined) {
    const visible = buildAllPhotosVisibilitySql(db, 'm');
    if (visible.clause) {
      clauses.push(visible.clause);
      params.push(...visible.params);
    }
  }

  clauses.push(...extraClauses);
  params.push(...extraParams);
  // SQLite can short-circuit an empty scope. Don't build a large candidate
  // range in advance when no row can pass the other predicates.
  if (match && (clauses.includes('0') || clauses.includes('1 = 0'))) match = undefined;
  return { sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params, match };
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
    hasLivePhoto: row.live_photo_rel_path !== null && String(row.live_photo_rel_path).length > 0,
    isFavorite: toNumber(row.is_favorite) === 1,
    rating: toNumber(row.rating),
    isOrganized: toNumber(row.is_organized) === 1,
    isScreenshot: toNumber(row.is_screenshot) === 1,
    ...(row.media_type === 'photo' && row.is_hdr != null ? { isHDR: toNumber(row.is_hdr) === 1 } : {}),
    fileSize: toNumber(row.file_size),
    mtimeMs: row.mtime_ms === undefined ? undefined : toNumber(row.mtime_ms),
    locationName: row.location_name === null || row.location_name === undefined ? null : String(row.location_name),
    deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
  };
}

export const MEDIA_ITEM_SELECT =
  'm.id, m.library_id, m.filename, m.media_type, m.width, m.height, m.duration_ms, m.taken_at, m.taken_at_ts, m.month_bucket, m.estimated_period, m.day_bucket, m.thumbhash, m.thumb_ready, m.missing_since, m.live_photo_rel_path, m.is_favorite, m.rating, m.is_organized, m.is_screenshot, m.is_hdr, m.file_size, m.mtime_ms, m.location_name, m.deleted_at';

const TRUE_FLAG_KEYS = ['matchNone', 'groupPhotosOnly', 'outsideAlbumsOnly', 'favoriteOnly', 'inboxOnly', 'screenshotsOnly', 'rawOnly', 'hasLivePhotoOnly', 'namedLocationOnly'] as const;
const BOOL_KEYS = ['includeSubAlbums', 'includeSubfolders'] as const;
const TRIM_STR_KEYS = ['tagPath', 'location', 'city', 'search', 'overviewBucket', 'dateFrom', 'dateTo'] as const;
const POS_INT_KEYS = ['personId', 'libraryId', 'albumId'] as const;

export function invalidSavedFilter(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  // An account-bound ID cannot be persisted in a shared smart album.
  const { folderPath, search, tagId, requireTagId } = raw as Record<string, unknown>;
  if (tagId !== undefined || requireTagId !== undefined) return true;
  if (typeof search === 'string' && search.includes('\0')) return true;
  if (folderPath === undefined || folderPath === '') return false;
  if (typeof folderPath !== 'string' || /[\x00-\x1f\x7f]/.test(folderPath)) return true;
  try {
    return !normalizeFolderPath(folderPath.replace(/\\/g, '/').trim());
  } catch {
    return true;
  }
}

export function parseStoredMediaFilter(json: string): MediaFilterParams | null {
  try {
    const raw: unknown = JSON.parse(json);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || invalidSavedFilter(raw)) return null;
    return sanitizeMediaFilterParams(raw);
  } catch { return null; }
}

export function sanitizeMediaFilterParams(raw: unknown): MediaFilterParams {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  if (invalidSavedFilter(raw)) return { matchNone: true };
  const obj = raw as Record<string, unknown>;
  const out: MediaFilterParams = {};
  if (obj.mediaType === 'photo' || obj.mediaType === 'video') out.mediaType = obj.mediaType;
  for (const k of TRUE_FLAG_KEYS) if (obj[k] === true) out[k] = true;
  for (const k of BOOL_KEYS) if (typeof obj[k] === 'boolean') out[k] = obj[k];
  for (const k of TRIM_STR_KEYS) if (typeof obj[k] === 'string' && obj[k].trim()) out[k] = obj[k].trim();
  for (const k of POS_INT_KEYS) if (typeof obj[k] === 'number' && Number.isInteger(obj[k]) && obj[k] > 0) out[k] = obj[k];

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
  if (typeof obj.folderPath === 'string') {
    out.folderPath = normalizeFolderPath(obj.folderPath.replace(/\\/g, '/').trim());
  }
  return out;
}

export function isSmartAlbumFilterVisible(
  db: DatabaseSync,
  filter: MediaFilterParams,
  allowedLibraryIds: number[] | null | undefined,
  unlockedKeys: ReadonlySet<string> | undefined,
  privacyRules: ReturnType<typeof listFolderPrivacyRules>,
): boolean {
  if (Array.isArray(allowedLibraryIds) && (filter.libraryId === undefined || !allowedLibraryIds.includes(filter.libraryId))) {
    return false;
  }
  if (invalidSavedFilter(filter)) return false;
  if (filter.albumId !== undefined && albumScopeDenied(db, [filter.albumId], allowedLibraryIds ?? null, unlockedKeys)) return false;
  if (filter.tagPath || filter.personId !== undefined) {
    const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'global', unlockedKeys });
    if (filter.tagPath) {
      const path = filter.tagPath;
      const shared = !scope.hasScope && db.prepare(`SELECT 1 FROM tags t WHERE t.space='shared'
        AND ${tagBranch} LIMIT 1`).get(...tagBounds(path));
      if (!shared && !db.prepare(`SELECT 1 FROM tags t JOIN media_tags mt ON mt.tag_id=t.id
        JOIN media m ON m.id=mt.media_id WHERE t.space IN ('shared','protected') AND ${tagBranch}
        AND m.deleted_at IS NULL ${scope.andSql} LIMIT 1`).get(...tagBounds(path), ...scope.params)) return false;
    }
    if (scope.hasScope) {
      // Check each reference independently: the saved combination may
      // legitimately match nothing, even when both names are visible.
      if (filter.personId !== undefined && !db.prepare(`SELECT 1 FROM media_faces f JOIN media m ON m.id=f.media_id
        WHERE f.person_id=? AND m.deleted_at IS NULL ${scope.andSql} LIMIT 1`).get(filter.personId, ...scope.params)) return false;
    }
  }
  const folder = filter.folderPath;
  return (
    folder === undefined ||
    !privacyRules.some(
      (rule) =>
        rule.isLocked &&
        (filter.libraryId === undefined || filter.libraryId === rule.libraryId) &&
        getBlockingLockRule(privacyRules, rule.libraryId, folder, unlockedKeys),
    )
  );
}
