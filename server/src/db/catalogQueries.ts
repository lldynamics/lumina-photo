import { existsSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildPrivacySqlCondition,
  listFolderPrivacyRules,
} from '../media/folderPrivacy.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { resolveSafeMediaPath } from '../media/osTrash.js';
import type {
  AlbumNode,
  Library,
  MediaDetail,
  MediaFaceItem,
  MediaFilterParams,
  MediaType,
  SmartAlbum,
  TagItem,
} from '../types.js';
import { catalogRevision } from './catalogRevisions.js';
import { toNumber, withTransaction } from './connection.js';
import {
  buildScopedMediaFilter,
  buildWhereClause,
  isSmartAlbumFilterVisible,
  mapMediaRow,
  sanitizeMediaFilterParams,
} from './queryFilters.js';

const smartAlbumsCacheMap = new WeakMap<
  DatabaseSync,
  Map<string, { revKey: string; items: SmartAlbum[] }>
>();

export function getSmartAlbumsWithCounts(
  db: DatabaseSync,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): SmartAlbum[] {
  const scopeKey = (Array.isArray(allowedLibraryIds)
    ? `scoped:${JSON.stringify([...allowedLibraryIds].sort((a, b) => a - b))}`
    : 'global') + `:${JSON.stringify([...(unlockedKeys ?? [])].sort())}`;
  let revKey = '';
  try {
    const timeBucket = Math.floor(Date.now() / 600_000);
    revKey = `${catalogRevision(db, ['smartAlbums', 'media', 'albums', 'tags', 'people', 'privacy', 'search'])}:${timeBucket}`;
  } catch {
    revKey = '';
  }

  let dbCache = smartAlbumsCacheMap.get(db);
  if (!dbCache) {
    dbCache = new Map();
    smartAlbumsCacheMap.set(db, dbCache);
  }
  if (revKey) {
    const hit = dbCache.get(scopeKey);
    if (hit && hit.revKey === revKey) {
      listFolderPrivacyRules(db);
      return hit.items.map((it) => ({ ...it, filter: { ...it.filter } }));
    }
  }

  const rows = db
    .prepare('SELECT * FROM smart_albums ORDER BY sort_order ASC, id ASC')
    .all() as Array<Record<string, unknown>>;

  const privacyRules = listFolderPrivacyRules(db);
  const computed = rows.flatMap((r) => {
    let filter: MediaFilterParams = {};
    try {
      filter = sanitizeMediaFilterParams(JSON.parse(String(r.filter_json)));
    } catch {
      filter = {};
    }
    if (!isSmartAlbumFilterVisible(filter, allowedLibraryIds, unlockedKeys, privacyRules)) return [];
    const scopedFilter: MediaFilterParams = { ...filter,
      ...(Array.isArray(allowedLibraryIds) ? { allowedLibraryIds } : {}),
      unlockedFolderKeys: [...(unlockedKeys ?? [])] };
    const where = buildWhereClause(db, scopedFilter);
    const cntRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM media m ${where.sql}`)
      .get(...where.params) as { cnt: number | bigint };

    return {
      id: toNumber(r.id),
      name: String(r.name),
      icon: String(r.icon || 'sparkles'),
      filter,
      itemCount: toNumber(cntRow.cnt),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  });

  if (revKey) {
    if (!dbCache.has(scopeKey) && dbCache.size >= 64) {
      const oldest = dbCache.keys().next().value;
      if (oldest !== undefined) dbCache.delete(oldest);
    }
    dbCache.delete(scopeKey);
    dbCache.set(scopeKey, { revKey, items: computed });
  }
  return computed;
}

export function resolveEditOriginal(db: DatabaseSync, mediaId: number, root: string, rel: string) {
  const entry = db.prepare(`SELECT e.*, l.root_path, l.root_identity FROM edit_originals e
    LEFT JOIN libraries l ON l.id = e.backup_library_id WHERE e.media_id = ?`).get(mediaId);
  if (!entry) return null;
  const saved = String(entry.backup_rel_path);
  // Whole-folder moves carry the private revision directory alongside the photo.
  const near = path.join(path.dirname(rel), ...saved.split('/').slice(-3));
  const parts = saved.split('/');
  const sourceFolder = parts.length >= 3 && parts[parts.length - 3] === '.lumina-originals'
    ? parts.slice(0, -3).join('/') : null;
  const candidates = [{ location: root, name: near, stored: false }];
  if (entry.root_path && rootAvailable(String(entry.root_path), entry.root_identity)) {
    candidates.push({ location: String(entry.root_path), name: saved, stored: true });
  }
  for (const { location, name, stored } of candidates) {
    try {
      const backupFile = resolveSafeMediaPath(location, name);
      if (existsSync(backupFile)) return { backupFile, originalHash: String(entry.original_sha256), editedHash: String(entry.edited_sha256),
        sourceLibraryId: stored ? toNumber(entry.backup_library_id) : null,
        sourceFolderPath: stored ? sourceFolder : null };
    } catch { /* Detached or moved library. */ }
  }
  return null;
}

export function getMediaDetail(
  db: DatabaseSync,
  id: number,
  allowedLibraryIds?: number[] | null,
): MediaDetail | null {
  const row = db
    .prepare(
      `
      SELECT m.*, l.root_path, l.root_identity
      FROM media m
      LEFT JOIN libraries l ON l.id = m.library_id
      WHERE m.id = ?
      `,
    )
    .get(id) as Record<string, unknown> | undefined;

  if (!row) return null;
  if (
    Array.isArray(allowedLibraryIds) &&
    !allowedLibraryIds.includes(toNumber(row.library_id))
  ) {
    return null;
  }

  const albums = db
    .prepare(
      `
      SELECT a.id, a.name
      FROM albums a
      JOIN album_media am ON am.album_id = a.id
      WHERE am.media_id = ?
      ORDER BY a.name ASC
      `,
    )
    .all(id) as Array<Record<string, unknown>>;

  const tags = db
    .prepare(
      `
      SELECT t.id, t.path, t.color
      FROM tags t
      JOIN media_tags mt ON mt.tag_id = t.id
      WHERE mt.media_id = ?
      ORDER BY t.path ASC
      `,
    )
    .all(id) as Array<Record<string, unknown>>;

  const aiRow = db
    .prepare('SELECT ocr_text FROM media_ai_state WHERE media_id = ?')
    .get(id) as { ocr_text: string | null } | undefined;

  const embedRow = db
    .prepare('SELECT 1 AS ok FROM media_embeddings WHERE media_id = ? LIMIT 1')
    .get(id) as { ok: number } | undefined;

  const faceRows = db
    .prepare(
      `
      SELECT mf.id, mf.media_id, mf.person_id, p.name AS person_name,
             mf.box_x, mf.box_y, mf.box_w, mf.box_h, mf.confidence
      FROM media_faces mf
      LEFT JOIN people p ON p.id = mf.person_id
      WHERE mf.media_id = ?
      ORDER BY mf.confidence DESC, mf.id ASC
      `,
    )
    .all(id) as Array<Record<string, unknown>>;

  const faces: MediaFaceItem[] = faceRows.map((f) => ({
    id: toNumber(f.id),
    mediaId: toNumber(f.media_id),
    personId: f.person_id === null ? null : toNumber(f.person_id),
    personName: f.person_name === null ? null : String(f.person_name),
    boxX: Number(f.box_x),
    boxY: Number(f.box_y),
    boxW: Number(f.box_w),
    boxH: Number(f.box_h),
    confidence: Number(f.confidence),
  }));

  const hasOriginalBackup = rootAvailable(String(row.root_path), row.root_identity) && row.media_type === 'photo' && row.deleted_at === null &&
    Boolean(resolveEditOriginal(db, id, String(row.root_path), String(row.rel_path)));

  return {
    ...mapMediaRow(row),
    relPath: String(row.rel_path),
    folderPath: String(row.folder_path),
    ext: String(row.ext),
    mimeType: String(row.mime_type),
    timeSource: String(row.time_source),
    estimateBasis: row.estimate_basis == null ? null : String(row.estimate_basis),
    scanDate: row.scan_date == null ? null : String(row.scan_date),
    orientation: toNumber(row.orientation, 1),
    phash: row.phash === null ? null : String(row.phash),
    livePhotoRelPath:
      row.live_photo_rel_path === null ? null : String(row.live_photo_rel_path),
    livePhotoSize:
      row.live_photo_size === null ? null : toNumber(row.live_photo_size),
    cameraMake: row.camera_make === null ? null : String(row.camera_make),
    cameraModel: row.camera_model === null ? null : String(row.camera_model),
    lensModel: row.lens_model === null ? null : String(row.lens_model),
    focalLength: row.focal_length === null ? null : String(row.focal_length),
    aperture: row.aperture === null ? null : String(row.aperture),
    shutterSpeed: row.shutter_speed === null ? null : String(row.shutter_speed),
    iso: row.iso === null ? null : toNumber(row.iso),
    videoCodec: row.video_codec === null ? null : String(row.video_codec),
    audioCodec: row.audio_codec === null ? null : String(row.audio_codec),
    gpsLat: row.gps_lat === null ? null : Number(row.gps_lat),
    gpsLng: row.gps_lng === null ? null : Number(row.gps_lng),
    locationName: row.location_name === null ? null : String(row.location_name),
    notes: row.notes === null ? null : String(row.notes),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    albums: albums.map((a) => ({ id: toNumber(a.id), name: String(a.name) })),
    tags: tags.map((t) => ({
      id: toNumber(t.id),
      path: String(t.path),
      color: t.color === null ? null : String(t.color),
    })),
    ocrText: aiRow?.ocr_text ?? null,
    hasEmbedding: Boolean(embedRow),
    hasOriginalBackup,
    faces,
  };
}

export function getLibraries(db: DatabaseSync, unlockedKeys?: ReadonlySet<string>): Library[] {
  const privacy = buildPrivacySqlCondition(db, 'm', { kind: 'locked_only', unlockedKeys });
  const visible = privacy.clause ? `AND ${privacy.clause}` : '';
  const rows = db
    .prepare(
      `
      SELECT
        l.*,
        COUNT(m.missing_since) AS missing_count,
        COUNT(m.id) AS item_count,
        COALESCE(SUM(m.file_size + COALESCE(m.live_photo_size, 0)), 0) AS total_bytes
      FROM libraries l
      LEFT JOIN media m ON m.library_id = l.id AND m.deleted_at IS NULL ${visible}
      GROUP BY l.id
      ORDER BY l.created_at ASC
      `,
    )
    .all(...privacy.params) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: toNumber(r.id),
    name: String(r.name),
    rootPath: String(r.root_path),
    missingCount: toNumber(r.missing_count),
    isOnline: rootAvailable(String(r.root_path), r.root_identity),
    isReadonly: toNumber(r.is_readonly) === 1,
    lastScanAt: r.last_scan_at === null ? null : String(r.last_scan_at),
    createdAt: String(r.created_at),
    itemCount: toNumber(r.item_count),
    totalBytes: toNumber(r.total_bytes),
  }));
}

export function getAlbumTree(
  db: DatabaseSync,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): AlbumNode[] {
  const mScope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'global', unlockedKeys });
  const cmScope = buildScopedMediaFilter(db, 'cm', allowedLibraryIds, { kind: 'global', unlockedKeys });
  const mAllowExpr = mScope.andSql;
  const cmAllowExpr = cmScope.andSql;
  const mAllowParams = mScope.params;
  const cmAllowParams = cmScope.params;

  const rows = db
    .prepare(
      `
      SELECT
        a.*,
        COUNT(m.id) AS total_count,
        COUNT(CASE WHEN m.deleted_at IS NULL ${mAllowExpr} THEN m.id END) AS item_count,
        COALESCE(
          CASE
            WHEN a.cover_media_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM media cm WHERE cm.id = a.cover_media_id AND cm.deleted_at IS NULL ${cmAllowExpr})
            THEN a.cover_media_id
            ELSE NULL
          END,
          MAX(CASE WHEN m.deleted_at IS NULL ${mAllowExpr} THEN m.id END)
        ) AS resolved_cover_id
      FROM albums a
      LEFT JOIN album_media am ON am.album_id = a.id
      LEFT JOIN media m ON m.id = am.media_id
      GROUP BY a.id
      ORDER BY a.sort_order ASC, a.name ASC, a.id ASC
      `,
    )
    .all(
      ...mAllowParams,
      ...cmAllowParams,
      ...mAllowParams,
    ) as Array<Record<string, unknown>>;

  const nodeMap = new Map<number, AlbumNode>();
  const totals = new Map<number, number>();
  const roots: AlbumNode[] = [];

  for (const r of rows) {
    const id = toNumber(r.id);
    const node: AlbumNode = {
      id,
      name: String(r.name),
      description: r.description === null ? null : String(r.description),
      parentId: r.parent_id === null ? null : toNumber(r.parent_id),
      coverMediaId:
        r.resolved_cover_id === null ? null : toNumber(r.resolved_cover_id),
      sortOrder: toNumber(r.sort_order),
      itemCount: toNumber(r.item_count),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      children: [],
    };
    nodeMap.set(id, node);
    totals.set(id, toNumber(r.total_count));
  }

  for (const node of nodeMap.values()) {
    if (node.parentId !== null && nodeMap.has(node.parentId)) {
      nodeMap.get(node.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const aggregateCounts = (n: AlbumNode): number => {
    let total = n.itemCount;
    for (const c of n.children) {
      total += aggregateCounts(c);
      if (n.coverMediaId === null && c.coverMediaId !== null) {
        n.coverMediaId = c.coverMediaId;
      }
    }
    n.itemCount = total;
    return total;
  };
  for (const r of roots) aggregateCounts(r);

  // Empty albums remain usable. Hide an album subtree whose only associated
  // media is outside the caller's visible scope, including deleted media.
  const prune = (nodes: AlbumNode[]): number => {
    let total = 0;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      const all = (totals.get(node.id) ?? 0) + prune(node.children);
      total += all;
      if (all > 0 && node.itemCount === 0) nodes.splice(i, 1);
    }
    return total;
  };
  if (mScope.hasScope) prune(roots);

  return roots;
}

export function getTagsWithCounts(
  db: DatabaseSync,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): TagItem[] {
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'global', unlockedKeys });

  const rows = db
    .prepare(
      `
      SELECT
        t.*,
        COUNT(m.id) AS total_count,
        COUNT(CASE WHEN m.deleted_at IS NULL ${scope.andSql} THEN m.id END) AS item_count
      FROM tags t
      LEFT JOIN media_tags mt ON mt.tag_id = t.id
      LEFT JOIN media m ON m.id = mt.media_id
      GROUP BY t.id
      ORDER BY t.path ASC
      `,
    )
    .all(...scope.params) as Array<Record<string, unknown>>;

  return rows.filter(r => !scope.hasScope || toNumber(r.total_count) === 0 || toNumber(r.item_count) > 0).map((r) => ({
    id: toNumber(r.id),
    path: String(r.path),
    color: r.color === null ? null : String(r.color),
    itemCount: toNumber(r.item_count),
    createdAt: String(r.created_at),
  }));
}

export function recomputeOrganizedFlag(
  db: DatabaseSync,
  mediaIds: number[],
): void {
  if (mediaIds.length === 0) return;
  db.prepare(
    `
    UPDATE media
    SET is_organized = CASE
      WHEN manual_organized = 1
        OR is_favorite = 1
        OR rating > 0
        OR EXISTS (SELECT 1 FROM album_media am WHERE am.media_id = media.id)
        OR EXISTS (SELECT 1 FROM media_tags mt WHERE mt.media_id = media.id)
      THEN 1
      ELSE 0
    END
    WHERE id IN (SELECT value FROM json_each(?))
    `,
  ).run(JSON.stringify(mediaIds));
}

export function repairPeopleCovers(
  db: DatabaseSync,
  opts?: { nowIso?: string; personIds?: Iterable<number> },
): void {
  const idList = opts?.personIds ? Array.from(opts.personIds) : null;
  if (idList && idList.length === 0) return;
  const params: Array<string> = [];
  const updatedAtSql = opts?.nowIso ? ', updated_at = ?' : '';
  if (opts?.nowIso) params.push(opts.nowIso);
  const personFilterSql = idList ? 'AND id IN (SELECT value FROM json_each(?))' : '';
  if (idList) params.push(JSON.stringify(idList));

  db.prepare(
    `
    UPDATE people
    SET cover_face_id = (
      SELECT mf.id
      FROM media_faces mf
      JOIN media m ON m.id = mf.media_id
      WHERE mf.person_id = people.id AND m.deleted_at IS NULL
      ORDER BY mf.confidence DESC, mf.id ASC
      LIMIT 1
    )${updatedAtSql}
    WHERE (
      cover_face_id IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM media_faces mf
        JOIN media m ON m.id = mf.media_id
        WHERE mf.id = people.cover_face_id
          AND mf.person_id = people.id
          AND m.deleted_at IS NULL
      )
    ) ${personFilterSql}
    `,
  ).run(...params);
}

export function reconcilePeopleIntegrity(db: DatabaseSync): void {
  repairPeopleCovers(db);
  db.exec(`
    DELETE FROM people
    WHERE NOT EXISTS (
      SELECT 1 FROM media_faces mf WHERE mf.person_id = people.id
    );
  `);
}

/** Reading or editing file bytes also requires the registered volume to be mounted. */
type IndexedLivePair = {
  id: number; libraryId: number; relPath: string; livePhotoRelPath: string | null;
};

// The caller owns the transaction when this is part of a larger catalog change.
export function updateIndexedLiveSplit(db: DatabaseSync, pair: IndexedLivePair): boolean {
  const update = db.prepare(`UPDATE media SET live_split=1, live_photo_rel_path=NULL, live_photo_size=NULL, updated_at=?
    WHERE id=? AND library_id=? AND rel_path=? AND live_photo_rel_path=? AND deleted_at IS NULL`)
    .run(new Date().toISOString(), pair.id, pair.libraryId, pair.relPath, pair.livePhotoRelPath);
  if (!update.changes) return false;
  db.prepare('DELETE FROM live_fingerprints WHERE media_id=?').run(pair.id);
  return true;
}

export function splitIndexedLivePhoto(db: DatabaseSync, pair: IndexedLivePair): boolean {
  return withTransaction(db, () => updateIndexedLiveSplit(db, pair));
}

export function getOnlineMediaFilePaths(db: DatabaseSync, id: number, allowed?: number[] | null) {
  const info = getMediaFilePaths(db, id, allowed);
  return info && rootAvailable(info.rootPath, info.rootIdentity) ? info : null;
}

export function getMediaFilePaths(
  db: DatabaseSync,
  mediaId: number,
  allowedLibraryIds?: number[] | null,
): {
  id: number;
  libraryId: number;
  rootPath: string;
  rootIdentity: string | null;
  relPath: string;
  livePhotoRelPath: string | null;
  filename: string;
  ext: string;
  mediaType: MediaType;
  mimeType: string;
  durationMs: number | null;
  fileSize: number;
  mtimeMs: number;
  thumbReady: boolean;
  livePhotoSize: number | null;
  deletedAt: string | null;
} | null {
  const row = db
    .prepare(
      `
      SELECT
        m.id, m.library_id, l.root_path, l.root_identity, m.rel_path, m.live_photo_rel_path,
        m.filename, m.ext, m.media_type, m.mime_type, m.duration_ms,
        m.file_size, m.mtime_ms, m.thumb_ready, m.live_photo_size, m.deleted_at
      FROM media m
      JOIN libraries l ON l.id = m.library_id
      WHERE m.id = ? AND NOT EXISTS (SELECT 1 FROM trash_fingerprints t WHERE t.media_id=m.id AND t.detached=1)
      `,
    )
    .get(mediaId) as Record<string, unknown> | undefined;

  if (!row) return null;
  const libraryId = toNumber(row.library_id);
  if (
    Array.isArray(allowedLibraryIds) &&
    !allowedLibraryIds.includes(libraryId)
  ) {
    return null;
  }
  return {
    id: toNumber(row.id),
    libraryId,
    rootPath: String(row.root_path),
    rootIdentity: row.root_identity == null ? null : String(row.root_identity),
    relPath: String(row.rel_path),
    livePhotoRelPath:
      row.live_photo_rel_path === null ? null : String(row.live_photo_rel_path),
    filename: String(row.filename),
    ext: String(row.ext),
    mediaType: row.media_type as MediaType,
    mimeType: String(row.mime_type),
    durationMs: row.duration_ms === null ? null : toNumber(row.duration_ms),
    fileSize: toNumber(row.file_size),
    mtimeMs: toNumber(row.mtime_ms),
    thumbReady: toNumber(row.thumb_ready) === 1,
    livePhotoSize:
      row.live_photo_size === null ? null : toNumber(row.live_photo_size),
    deletedAt: row.deleted_at === null ? null : String(row.deleted_at),
  };
}
