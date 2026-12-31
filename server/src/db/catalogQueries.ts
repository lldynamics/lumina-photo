import { debugFallback } from '../services/logger.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { buildPrivacySqlCondition, getBlockingLockForFolder, listFolderPrivacyRules } from '../media/folderPrivacy.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { resolveSafeMediaPath } from '../media/osTrash.js';
import type { AlbumNode, Library, MediaDetail, MediaType, SmartAlbum, TagItem, TagSpace } from '../types.js';
import { catalogRevision, catalogSummaryCache } from './catalogRevisions.js';
import { toNumber, withTransaction } from './connection.js';
import {
  buildScopedMediaFilter, buildWhereClause, isSmartAlbumFilterVisible, mapMediaRow, parseStoredMediaFilter,
  personalTagSpace, visibleTagRows,
} from './queryFilters.js';

const smartAlbumsCacheMap = new WeakMap<DatabaseSync, Map<string, { revKey: string; items: SmartAlbum[] }>>();
const readAlbumTreeCache = catalogSummaryCache<AlbumNode[]>(['albums', 'media', 'privacy'], 16);
const readTagsCache = catalogSummaryCache<TagItem[]>(['tags', 'media', 'privacy'], 16);
const optStr = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const optNum = (v: unknown): number | null => (v === null || v === undefined ? null : toNumber(v));

function tagRef(row: Record<string, unknown>, explicit: boolean) {
  const space: TagSpace = row.space === 'shared' || row.space === 'protected' ? row.space : 'personal';
  return {
    id: toNumber(row.id), path: String(row.path), color: optStr(row.color),
    ...(explicit || space !== 'shared' ? { space } : {}),
  };
}

function cloneAlbumNodes(nodes: AlbumNode[]): AlbumNode[] {
  return nodes.map((n) => ({ ...n, children: cloneAlbumNodes(n.children) }));
}

export function getSmartAlbumsWithCounts(
  db: DatabaseSync,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): SmartAlbum[] {
  const scopeKey =
    (Array.isArray(allowedLibraryIds) ? `scoped:${JSON.stringify([...allowedLibraryIds].sort((a, b) => a - b))}` : 'global') +
    `:${JSON.stringify([...(unlockedKeys ?? [])].sort())}`;
  let revKey = '';
  try {
    revKey = `${catalogRevision(db, ['smartAlbums', 'media', 'albums', 'tags', 'people', 'privacy', 'search'])}:${Math.floor(Date.now() / 600_000)}`;
  } catch {
    revKey = '';
  }

  let dbCache = smartAlbumsCacheMap.get(db);
  if (!dbCache) {
    dbCache = new Map();
    smartAlbumsCacheMap.set(db, dbCache);
  }
  if (revKey && !db.isTransaction) {
    const hit = dbCache.get(scopeKey);
    if (hit && hit.revKey === revKey) {
      listFolderPrivacyRules(db);
      return hit.items.map((it) => ({ ...it, filter: { ...it.filter } }));
    }
  }

  const rows = db.prepare('SELECT * FROM smart_albums ORDER BY sort_order ASC, id ASC').all() as Array<Record<string, unknown>>;
  const privacyRules = listFolderPrivacyRules(db);
  const computed = rows.flatMap((r) => {
    const filter = parseStoredMediaFilter(String(r.filter_json));
    if (!filter || !isSmartAlbumFilterVisible(db, filter, allowedLibraryIds, unlockedKeys, privacyRules)) return [];
    const where = buildWhereClause(db, {
      ...filter,
      ...(Array.isArray(allowedLibraryIds) ? { allowedLibraryIds } : {}),
      unlockedFolderKeys: [...(unlockedKeys ?? [])],
    });
    const cntRow = db.prepare(`SELECT COUNT(*) AS cnt FROM media m ${where.sql}`).get(...where.params) as { cnt: number | bigint };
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

  if (revKey && !db.isTransaction) {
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
  const entry = db
    .prepare('SELECT e.*, l.root_path, l.root_identity FROM edit_originals e LEFT JOIN libraries l ON l.id = e.backup_library_id WHERE e.media_id = ?')
    .get(mediaId);
  if (!entry) return null;
  const saved = String(entry.backup_rel_path);
  const near = path.join(path.dirname(rel), ...saved.split('/').slice(-3));
  const parts = saved.split('/');
  const sourceFolder = parts.length >= 3 && parts[parts.length - 3] === '.lumina-originals' ? parts.slice(0, -3).join('/') : null;
  const candidates = [{ location: root, name: near, stored: false }];
  if (entry.root_path && rootAvailable(String(entry.root_path), entry.root_identity)) {
    candidates.push({ location: String(entry.root_path), name: saved, stored: true });
  }
  for (const { location, name, stored } of candidates) {
    try {
      const backupFile = resolveSafeMediaPath(location, name);
      if (existsSync(backupFile)) {
        return {
          backupFile,
          originalHash: String(entry.original_sha256),
          editedHash: String(entry.edited_sha256),
          sourceLibraryId: stored ? toNumber(entry.backup_library_id) : null,
          sourceFolderPath: stored ? sourceFolder : null,
        };
      }
    } catch { /* Detached or moved library. */ debugFallback('catalogQueries.resolveEditOriginal'); }
  }
  return null;
}

export function getMediaDetail(
  db: DatabaseSync,
  id: number,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
  personalOwner?: number,
): MediaDetail | null {
  const row = db.prepare('SELECT m.*, l.root_path, l.root_identity FROM media m LEFT JOIN libraries l ON l.id = m.library_id WHERE m.id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row || (Array.isArray(allowedLibraryIds) && !allowedLibraryIds.includes(toNumber(row.library_id)))) return null;

  const albums = db
    .prepare('SELECT a.id, a.name FROM albums a JOIN album_media am ON am.album_id = a.id WHERE am.media_id = ? ORDER BY a.name ASC')
    .all(id) as Array<Record<string, unknown>>;
  const tags = db
    .prepare(`SELECT t.id, t.path, t.color, t.space FROM tags t JOIN media_tags mt ON mt.tag_id=t.id
      WHERE mt.media_id=? AND t.space IN ('shared','protected',?) ORDER BY t.path, t.id`)
    .all(id, personalTagSpace(personalOwner));
  const aiRow = db.prepare('SELECT ocr_text FROM media_ai_state WHERE media_id = ?').get(id) as { ocr_text: string | null } | undefined;
  const embedRow = db.prepare('SELECT 1 AS ok FROM media_embeddings WHERE media_id = ? LIMIT 1').get(id);
  const faceRows = db
    .prepare(
      `SELECT mf.id, mf.media_id, mf.person_id, p.name AS person_name, mf.box_x, mf.box_y, mf.box_w, mf.box_h, mf.confidence
       FROM media_faces mf LEFT JOIN people p ON p.id = mf.person_id WHERE mf.media_id = ? ORDER BY mf.confidence DESC, mf.id ASC`,
    )
    .all(id) as Array<Record<string, unknown>>;

  return {
    ...mapMediaRow(row),
    relPath: String(row.rel_path),
    folderPath: String(row.folder_path),
    ext: String(row.ext),
    mimeType: String(row.mime_type),
    timeSource: String(row.time_source),
    estimateBasis: optStr(row.estimate_basis),
    scanDate: optStr(row.scan_date),
    orientation: toNumber(row.orientation, 1),
    phash: optStr(row.phash),
    livePhotoRelPath: optStr(row.live_photo_rel_path),
    livePhotoSize: optNum(row.live_photo_size),
    cameraMake: optStr(row.camera_make),
    cameraModel: optStr(row.camera_model),
    lensModel: optStr(row.lens_model),
    focalLength: optStr(row.focal_length),
    aperture: optStr(row.aperture),
    shutterSpeed: optStr(row.shutter_speed),
    iso: optNum(row.iso),
    videoCodec: optStr(row.video_codec),
    audioCodec: optStr(row.audio_codec),
    gpsLat: row.gps_lat === null ? null : Number(row.gps_lat),
    gpsLng: row.gps_lng === null ? null : Number(row.gps_lng),
    locationName: optStr(row.location_name),
    notes: optStr(row.notes),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    albums: albums.map((a) => ({ id: toNumber(a.id), name: String(a.name) })),
    tags: tags.map(tag => tagRef(tag, personalOwner !== undefined)),
    ocrText: aiRow?.ocr_text ?? null,
    hasEmbedding: Boolean(embedRow),
    hasOriginalBackup: (() => {
      if (!rootAvailable(String(row.root_path), row.root_identity) || row.media_type !== 'photo' || row.deleted_at !== null) {
        return false;
      }
      const original = resolveEditOriginal(db, id, String(row.root_path), String(row.rel_path));
      if (!original) return false;
      if (original.sourceLibraryId !== null) {
        if (Array.isArray(allowedLibraryIds) && !allowedLibraryIds.includes(original.sourceLibraryId)) return false;
        if (original.sourceFolderPath === null) return false;
        if (getBlockingLockForFolder(db, original.sourceLibraryId, original.sourceFolderPath, unlockedKeys ?? new Set())) {
          return false;
        }
      }
      return true;
    })(),
    faces: faceRows.map((f) => ({
      id: toNumber(f.id),
      mediaId: toNumber(f.media_id),
      personId: optNum(f.person_id),
      personName: optStr(f.person_name),
      boxX: Number(f.box_x),
      boxY: Number(f.box_y),
      boxW: Number(f.box_w),
      boxH: Number(f.box_h),
      confidence: Number(f.confidence),
    })),
  };
}

const readLibraryRows = catalogSummaryCache<Record<string, unknown>[]>(['media', 'privacy', 'libraries']);

export function getLibraries(db: DatabaseSync, unlockedKeys?: ReadonlySet<string>): Library[] {
  const privacy = buildPrivacySqlCondition(db, 'm', { kind: 'locked_only', unlockedKeys });
  const visible = privacy.clause ? `AND ${privacy.clause}` : '';
  // Only cache database rows. Filesystem reachability can change without a database write.
  const rows = readLibraryRows(db, JSON.stringify(privacy), () =>
    db
      .prepare(
        `SELECT l.*, COUNT(m.missing_since) AS missing_count, COUNT(m.id) AS item_count,
                COUNT(e.media_id) AS original_count,
                COALESCE(SUM(m.file_size + COALESCE(m.live_photo_size, 0)), 0) AS total_bytes
         FROM libraries l LEFT JOIN media m ON m.library_id = l.id AND m.deleted_at IS NULL ${visible}
         LEFT JOIN edit_originals e ON e.media_id=m.id
         GROUP BY l.id ORDER BY l.created_at ASC`,
      )
      .all(...privacy.params) as Array<Record<string, unknown>>
  );

  return rows.map((r) => ({
    id: toNumber(r.id),
    name: String(r.name),
    rootPath: String(r.root_path),
    missingCount: toNumber(r.missing_count),
    originalCount: toNumber(r.original_count),
    isOnline: rootAvailable(String(r.root_path), r.root_identity),
    // Older iOS builds require this wire key. The legacy database flag was
    // always 1 and never enforced a write policy, even on writable volumes.
    isReadonly: false,
    lastScanAt: optStr(r.last_scan_at),
    createdAt: String(r.created_at),
    itemCount: toNumber(r.item_count),
    totalBytes: toNumber(r.total_bytes),
  }));
}

export function getAlbumTree(db: DatabaseSync, allowedLibraryIds?: number[] | null, unlockedKeys?: ReadonlySet<string>): AlbumNode[] {
  const mScope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'global', unlockedKeys });
  const cmScope = buildScopedMediaFilter(db, 'cm', allowedLibraryIds, { kind: 'global', unlockedKeys });
  const scopeKey = JSON.stringify([mScope.andSql, mScope.params, cmScope.andSql, cmScope.params, mScope.hasScope]);
  const cached = readAlbumTreeCache(db, scopeKey, () => {
    const rows = db
      .prepare(
        `SELECT a.*, COUNT(m.id) - COUNT(CASE WHEN 1 ${mScope.andSql} THEN m.id END) AS hidden_count,
                COUNT(CASE WHEN m.deleted_at IS NULL ${mScope.andSql} THEN m.id END) AS item_count,
                COALESCE(
                  CASE WHEN a.cover_media_id IS NOT NULL
                       AND EXISTS (SELECT 1 FROM media cm WHERE cm.id = a.cover_media_id AND cm.deleted_at IS NULL ${cmScope.andSql})
                       THEN a.cover_media_id ELSE NULL END,
                  MAX(CASE WHEN m.deleted_at IS NULL ${mScope.andSql} THEN m.id END)
                ) AS resolved_cover_id
         FROM albums a LEFT JOIN album_media am ON am.album_id = a.id LEFT JOIN media m ON m.id = am.media_id
         GROUP BY a.id ORDER BY a.sort_order ASC, a.name ASC, a.id ASC`,
      )
      .all(...mScope.params, ...mScope.params, ...cmScope.params, ...mScope.params) as Array<Record<string, unknown>>;

    const nodeMap = new Map<number, AlbumNode>();
    const totals = new Map<number, number>();
    const roots: AlbumNode[] = [];
    for (const r of rows) {
      const id = toNumber(r.id);
      nodeMap.set(id, {
        id,
        name: String(r.name),
        description: optStr(r.description),
        parentId: optNum(r.parent_id),
        coverMediaId: optNum(r.resolved_cover_id),
        sortOrder: toNumber(r.sort_order),
        itemCount: toNumber(r.item_count),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
        children: [],
      });
      totals.set(id, toNumber(r.hidden_count));
    }

    let hasHierarchy = false;
    for (const node of nodeMap.values()) {
      if (node.parentId !== null && nodeMap.has(node.parentId)) {
        nodeMap.get(node.parentId)!.children.push(node);
        hasHierarchy = true;
      } else {
        roots.push(node);
      }
    }

    if (hasHierarchy) {
      const distinctCounts = new Map<number, number>();
      const countRows = db
        .prepare(
          `WITH RECURSIVE subtree(root_id, id) AS (
             SELECT id, id FROM albums
             UNION
             SELECT s.root_id, a.id FROM subtree s JOIN albums a ON a.parent_id = s.id
           )
           SELECT s.root_id AS id, COUNT(DISTINCT am.media_id) AS item_count
           FROM subtree s
           CROSS JOIN album_media am ON am.album_id = s.id
           CROSS JOIN media m ON m.id = am.media_id
           WHERE m.deleted_at IS NULL ${mScope.andSql}
           GROUP BY s.root_id`,
        )
        .all(...mScope.params) as Array<{ id: number | bigint; item_count: number | bigint }>;
      for (const r of countRows) distinctCounts.set(toNumber(r.id), toNumber(r.item_count));

      const aggregateCounts = (n: AlbumNode): void => {
        for (const c of n.children) {
          aggregateCounts(c);
          n.coverMediaId ??= c.coverMediaId;
        }
        n.itemCount = distinctCounts.get(n.id) ?? 0;
      };
      for (const r of roots) aggregateCounts(r);
    }

    if (mScope.hasScope) {
      const prune = (nodes: AlbumNode[]): number => {
        let total = 0;
        for (let i = nodes.length - 1; i >= 0; i--) {
          const all = (totals.get(nodes[i].id) ?? 0) + prune(nodes[i].children);
          total += all;
          if (all > 0 && nodes[i].itemCount === 0) nodes.splice(i, 1);
        }
        return total;
      };
      prune(roots);
    }
    return roots;
  });
  return cloneAlbumNodes(cached);
}

export function getTagsWithCounts(
  db: DatabaseSync, allowedLibraryIds?: number[] | null, unlockedKeys?: ReadonlySet<string>, personalOwner?: number,
): TagItem[] {
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'global', unlockedKeys });
  const personal = personalTagSpace(personalOwner);
  const scopeKey = JSON.stringify([scope.andSql, scope.params, scope.hasScope, personal]);
  const cached = readTagsCache(db, scopeKey, () => {
    return visibleTagRows(db, scope, personal).map((row) => ({
      ...tagRef(row, personal !== null), itemCount: toNumber(row.item_count), createdAt: String(row.created_at),
    }));
  });
  return cached.map((item) => ({ ...item }));
}

export function recomputeOrganizedFlag(db: DatabaseSync, mediaIds: number[]): void {
  if (mediaIds.length === 0) return;
  db.prepare(
    `UPDATE media SET is_organized = CASE
       WHEN manual_organized = 1 OR is_favorite = 1 OR rating > 0
         OR EXISTS (SELECT 1 FROM album_media am WHERE am.media_id = media.id)
         OR EXISTS (SELECT 1 FROM media_tags mt JOIN tags t ON t.id=mt.tag_id
                    WHERE mt.media_id = media.id AND t.space IN ('shared','protected'))
       THEN 1 ELSE 0 END
     WHERE id IN (SELECT value FROM json_each(?))`,
  ).run(JSON.stringify(mediaIds));
}

export function repairPeopleCovers(db: DatabaseSync, opts?: { nowIso?: string; personIds?: Iterable<number> }): void {
  const idList = opts?.personIds ? Array.from(opts.personIds) : null;
  if (idList && idList.length === 0) return;
  const params: Array<string> = [];
  if (opts?.nowIso) params.push(opts.nowIso);
  if (idList) params.push(JSON.stringify(idList));

  db.prepare(
    `UPDATE people
     SET cover_face_id = (
       SELECT mf.id FROM media_faces mf JOIN media m ON m.id = mf.media_id
       WHERE mf.person_id = people.id AND m.deleted_at IS NULL ORDER BY mf.confidence DESC, mf.id ASC LIMIT 1
     )${opts?.nowIso ? ', updated_at = ?' : ''}
     WHERE (cover_face_id IS NULL OR NOT EXISTS (
       SELECT 1 FROM media_faces mf JOIN media m ON m.id = mf.media_id
       WHERE mf.id = people.cover_face_id AND mf.person_id = people.id AND m.deleted_at IS NULL
     )) ${idList ? 'AND id IN (SELECT value FROM json_each(?))' : ''}`,
  ).run(...params);
}

export function reconcilePeopleIntegrity(db: DatabaseSync): void {
  repairPeopleCovers(db);
  db.exec(`DELETE FROM people WHERE NOT EXISTS (SELECT 1 FROM media_faces mf WHERE mf.person_id = people.id)
    AND NOT EXISTS (SELECT 1 FROM edit_face_origins e WHERE e.person_id = people.id)`);
}

type IndexedLivePair = { id: number; libraryId: number; relPath: string; livePhotoRelPath: string | null };

export function updateIndexedLiveSplit(db: DatabaseSync, pair: IndexedLivePair): boolean {
  const update = db
    .prepare(
      `UPDATE media SET live_split=1, live_photo_rel_path=NULL, live_photo_size=NULL, updated_at=?
       WHERE id=? AND library_id=? AND rel_path=? AND live_photo_rel_path=? AND deleted_at IS NULL`,
    )
    .run(new Date().toISOString(), pair.id, pair.libraryId, pair.relPath, pair.livePhotoRelPath);
  if (!update.changes) return false;
  db.prepare('DELETE FROM live_fingerprints WHERE media_id=?').run(pair.id);
  return true;
}

export const splitIndexedLivePhoto = (db: DatabaseSync, pair: IndexedLivePair): boolean =>
  withTransaction(db, () => updateIndexedLiveSplit(db, pair));

export function getOnlineMediaFilePaths(db: DatabaseSync, id: number, allowed?: number[] | null) {
  const info = getMediaFilePaths(db, id, allowed);
  return info && rootAvailable(info.rootPath, info.rootIdentity) ? info : null;
}

export function getMediaFilePaths(db: DatabaseSync, mediaId: number, allowedLibraryIds?: number[] | null) {
  const row = db
    .prepare(
      `SELECT m.id, m.library_id, l.root_path, l.root_identity, m.rel_path, m.live_photo_rel_path,
              m.filename, m.ext, m.media_type, m.mime_type, m.duration_ms, m.file_size, m.mtime_ms, m.thumb_ready, m.live_photo_size, m.deleted_at
       FROM media m JOIN libraries l ON l.id = m.library_id
       WHERE m.id = ? AND NOT EXISTS (SELECT 1 FROM trash_fingerprints t WHERE t.media_id=m.id AND t.detached=1)`,
    )
    .get(mediaId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const libraryId = toNumber(row.library_id);
  if (Array.isArray(allowedLibraryIds) && !allowedLibraryIds.includes(libraryId)) return null;
  return {
    id: toNumber(row.id),
    libraryId,
    rootPath: String(row.root_path),
    rootIdentity: optStr(row.root_identity),
    relPath: String(row.rel_path),
    livePhotoRelPath: optStr(row.live_photo_rel_path),
    filename: String(row.filename),
    ext: String(row.ext),
    mediaType: row.media_type as MediaType,
    mimeType: String(row.mime_type),
    durationMs: optNum(row.duration_ms),
    fileSize: toNumber(row.file_size),
    mtimeMs: toNumber(row.mtime_ms),
    thumbReady: toNumber(row.thumb_ready) === 1,
    livePhotoSize: optNum(row.live_photo_size),
    deletedAt: optStr(row.deleted_at),
  };
}
