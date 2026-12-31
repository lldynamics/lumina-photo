import { debugFallback } from '../services/logger.js';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber, withTransaction } from '../db/connection.js';
import { buildScopedMediaFilter, hasUnauthorizedLinkedMedia, syncMediaFts, syncMediaFtsBatch } from '../db/queries.js';
import { isMediaIdLockedForRequest } from '../media/folderPrivacy.js';
import type { PersonSummary } from '../types.js';
import { generateFaceThumb } from './faceEngine.js';

export class AiPermissionError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'AiPermissionError';
    this.statusCode = statusCode;
  }
}

export type AnalysisImageSource =
  | { filePath: string; cleanup: () => Promise<void>; offline?: false }
  | { offline: true }
  | null;

export type ResolveAnalysisImageSourceFn = (
  row: {
    id: number;
    rootPath: string;
    rootIdentity: string | null;
    relPath: string;
    ext: string;
    mediaType?: 'photo' | 'video';
    durationMs?: number | null;
  },
  preferThumb: boolean,
  allowSmFallbackWhenOffline?: boolean,
) => Promise<AnalysisImageSource>;

export function getPeople(
  db: DatabaseSync,
  includeHidden = false,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
  onlyPersonId?: number,
): PersonSummary[] {
  const hiddenClause = includeHidden ? '' : 'AND p.is_hidden = 0';
  const personClause = onlyPersonId !== undefined ? 'AND p.id = ?' : '';
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'global', unlockedKeys });
  const mainParams = onlyPersonId !== undefined ? [onlyPersonId, ...scope.params] : scope.params;

  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.cover_face_id, p.is_hidden,
              COUNT(mf.id) AS face_count, COUNT(DISTINCT mf.media_id) AS media_count,
              MAX(m.taken_at) AS latest_taken_at,
              MAX(CASE WHEN mf.id = p.cover_face_id THEN 1 ELSE 0 END) AS cover_visible
       FROM people p
       CROSS JOIN media_faces mf ON mf.person_id = p.id
       CROSS JOIN media m ON m.id = mf.media_id AND m.deleted_at IS NULL
       WHERE 1 = 1 ${hiddenClause} ${personClause} ${scope.andSql}
       GROUP BY p.id
       ORDER BY CASE WHEN p.name IS NOT NULL AND TRIM(p.name) != '' THEN 0 ELSE 1 END ASC, media_count DESC, p.id ASC`,
    )
    .all(...mainParams) as Array<Record<string, unknown>>;

  if (rows.length === 0) return [];

  const personIds = rows.map((r) => toNumber(r.id));
  const sampleRows = db
    .prepare(
      `WITH ranked AS (
         SELECT mf.person_id, mf.id, ROW_NUMBER() OVER (PARTITION BY mf.person_id ORDER BY mf.confidence DESC, mf.id ASC) AS rn
         FROM media_faces mf CROSS JOIN media m ON m.id = mf.media_id
         WHERE mf.person_id IN (SELECT value FROM json_each(?)) AND m.deleted_at IS NULL ${scope.andSql}
       )
       SELECT person_id, id FROM ranked WHERE rn <= 4 ORDER BY person_id ASC, rn ASC`,
    )
    .all(JSON.stringify(personIds), ...scope.params) as Array<{ person_id: number | bigint; id: number | bigint }>;

  const samplesByPerson = new Map<number, number[]>();
  for (const s of sampleRows) {
    const pid = toNumber(s.person_id);
    const list = samplesByPerson.get(pid) ?? [];
    list.push(toNumber(s.id));
    samplesByPerson.set(pid, list);
  }

  return rows.map((r) => {
    const id = toNumber(r.id);
    const name = r.name === null ? null : String(r.name).trim() || null;
    const sampleFaceIds = samplesByPerson.get(id) ?? [];
    const rawCover = r.cover_face_id === null ? null : toNumber(r.cover_face_id);
    return {
      id,
      name,
      displayName: name ?? `未命名人物 #${id}`,
      coverFaceId: rawCover !== null && toNumber(r.cover_visible) === 1 ? rawCover : (sampleFaceIds[0] ?? null),
      faceCount: toNumber(r.face_count),
      mediaCount: toNumber(r.media_count),
      isHidden: toNumber(r.is_hidden) === 1,
      sampleFaceIds,
      latestTakenAt: r.latest_taken_at === null ? null : String(r.latest_taken_at),
    };
  });
}

export function assertPersonMutable(
  db: DatabaseSync,
  personId: number,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): void {
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'global', unlockedKeys });
  const visible = scope.hasScope
    ? db.prepare(`SELECT 1 FROM media_faces mf JOIN media m ON m.id = mf.media_id
        WHERE mf.person_id = ? AND m.deleted_at IS NULL ${scope.andSql} LIMIT 1`).get(personId, ...scope.params)
    : db.prepare('SELECT id FROM people WHERE id = ?').get(personId);
  if (!visible) throw new AiPermissionError('人物不存在', 404);
  if (hasUnauthorizedLinkedMedia(db, 'media_faces', 'person_id', [personId], allowedLibraryIds ?? null, unlockedKeys) ||
      hasUnauthorizedLinkedMedia(db, 'edit_face_origins', 'person_id', [personId], allowedLibraryIds ?? null, unlockedKeys)) {
    throw new AiPermissionError('无法修改该人物，请确认当前访问权限', 403);
  }
}

export function updatePerson(
  db: DatabaseSync,
  personId: number,
  patch: { name?: string | null; coverFaceId?: number; isHidden?: boolean },
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): PersonSummary | null {
  assertPersonMutable(db, personId, allowedLibraryIds, unlockedKeys);

  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  let nameChanged = false;

  if (patch.name !== undefined) {
    if (patch.name !== null && (typeof patch.name !== 'string' || patch.name.trim().length > 80)) {
      throw new AiPermissionError('人物姓名不能超过 80 个字符', 400);
    }
    sets.push('name = ?');
    params.push(patch.name === null ? null : String(patch.name).trim() || null);
    nameChanged = true;
  }
  if (patch.coverFaceId !== undefined) {
    if (!Number.isSafeInteger(patch.coverFaceId) || patch.coverFaceId <= 0) {
      throw new AiPermissionError('无效的人脸编号', 400);
    }
    const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'global', unlockedKeys });
    const validFace = db.prepare(
      `SELECT mf.id FROM media_faces mf JOIN media m ON m.id = mf.media_id
       WHERE mf.id = ? AND mf.person_id = ? AND m.deleted_at IS NULL ${scope.andSql}`,
    ).get(patch.coverFaceId, personId, ...scope.params);
    if (!validFace) throw new AiPermissionError('人脸已变化或不可用，请刷新后重试', 409);
    sets.push('cover_face_id = ?');
    params.push(patch.coverFaceId);
  }
  if (typeof patch.isHidden === 'boolean') {
    sets.push('is_hidden = ?');
    params.push(patch.isHidden ? 1 : 0);
  }

  withTransaction(db, () => {
    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(new Date().toISOString(), personId);
      db.prepare(`UPDATE people SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }

    if (nameChanged) {
      const mediaRows = db.prepare('SELECT DISTINCT media_id FROM media_faces WHERE person_id = ?').all(personId) as Array<{
        media_id: number | bigint;
      }>;
      syncMediaFtsBatch(db, mediaRows.map((m) => toNumber(m.media_id)));
    }
  });

  return getPeople(db, true, allowedLibraryIds, unlockedKeys, personId)[0] ?? null;
}

export function mergePeople(
  db: DatabaseSync,
  sourcePersonIds: number[],
  targetPersonId: number,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): boolean {
  assertPersonMutable(db, targetPersonId, allowedLibraryIds, unlockedKeys);
  const sources = Array.from(new Set(sourcePersonIds.filter((id) => id > 0 && id !== targetPersonId)));
  if (sources.length === 0) return true;
  for (const sid of sources) assertPersonMutable(db, sid, allowedLibraryIds, unlockedKeys);

  const affectedMedia = new Set<number>();
  withTransaction(db, () => {
    const srcJson = JSON.stringify(sources);
    const mediaRows = db
      .prepare('SELECT DISTINCT media_id FROM media_faces WHERE person_id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify([targetPersonId, ...sources])) as Array<{ media_id: number | bigint }>;
    for (const r of mediaRows) affectedMedia.add(toNumber(r.media_id));

    db.prepare('UPDATE media_faces SET person_id = ? WHERE person_id IN (SELECT value FROM json_each(?))').run(targetPersonId, srcJson);
    db.prepare('UPDATE edit_face_origins SET person_id = ? WHERE person_id IN (SELECT value FROM json_each(?))').run(targetPersonId, srcJson);
    db.prepare('DELETE FROM people WHERE id IN (SELECT value FROM json_each(?))').run(srcJson);
    db.prepare('UPDATE people SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), targetPersonId);
    if (affectedMedia.size > 0) syncMediaFtsBatch(db, Array.from(affectedMedia));
  });
  return true;
}

export function listPersonFaces(db: DatabaseSync, person: number, after: number,
  allowed: number[] | null, unlocked: ReadonlySet<string>) {
  const scope = buildScopedMediaFilter(db,'m',allowed,{kind:'global',unlockedKeys:unlocked});
  const rows = db.prepare(`SELECT f.id,f.media_id AS mediaId FROM media_faces f JOIN media m ON m.id=f.media_id
    WHERE f.person_id=? AND f.id>? AND m.deleted_at IS NULL ${scope.andSql} ORDER BY f.id LIMIT 121`)
    .all(person,after,...scope.params);
  return { faces: rows.slice(0,120), more: rows.length>120 };
}

// A set of mistaken assignments is one correction. Never commit a partial split
// when a face moved, a folder was locked or a media item was removed meanwhile.
export function movePersonFaces(db: DatabaseSync, from: number, ids: number[], to: number | null,
  name: string, allowed: number[] | null, unlocked: ReadonlySet<string>) {
  return withTransaction(db, () => {
    assertPersonMutable(db,from,allowed,unlocked);
    if (to !== null) assertPersonMutable(db,to,allowed,unlocked);
    const chosen = JSON.stringify(ids);
    const scope = buildScopedMediaFilter(db,'m',allowed,{kind:'global',unlockedKeys:unlocked});
    const rows = db.prepare(`SELECT f.media_id FROM media_faces f JOIN media m ON m.id=f.media_id
      WHERE f.person_id=? AND m.deleted_at IS NULL AND f.id IN (SELECT value FROM json_each(?)) ${scope.andSql}`).all(from,chosen,...scope.params);
    if (!ids.length || from === to || rows.length !== ids.length)
      throw new AiPermissionError('人物记录已变化，请刷新后重试',409);
    const now = new Date().toISOString();
    const personId = to ?? Number(db.prepare(`INSERT INTO people(name,cover_face_id,created_at,updated_at)
      VALUES(?,?,?,?)`).run(name || null,ids[0],now,now).lastInsertRowid);
    db.prepare('UPDATE media_faces SET person_id=? WHERE id IN (SELECT value FROM json_each(?))').run(personId,chosen);
    if (!db.prepare('SELECT 1 FROM media_faces WHERE person_id=? LIMIT 1').get(from)) {
      db.prepare('DELETE FROM people WHERE id=? AND NOT EXISTS (SELECT 1 FROM edit_face_origins WHERE person_id=people.id)').run(from);
    } else {
      db.prepare(`UPDATE people SET updated_at=?,cover_face_id=(
        SELECT f.id FROM media_faces f JOIN media m ON m.id=f.media_id
        WHERE f.person_id=? AND m.deleted_at IS NULL ORDER BY f.confidence DESC,f.id LIMIT 1)
        WHERE id=? AND cover_face_id IN (SELECT value FROM json_each(?))`).run(now,from,from,chosen);
    }
    db.prepare('UPDATE people SET updated_at=?,cover_face_id=COALESCE(cover_face_id,?) WHERE id=?').run(now,ids[0],personId);
    syncMediaFtsBatch(db,rows.map(row=>Number(row.media_id)));
    return { personId, moved: rows.length };
  });
}

export function reassignFace(
  db: DatabaseSync,
  faceId: number,
  targetPersonId?: number | null,
  newPersonName?: string,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): { personId: number; mediaId: number } | null {
  if (targetPersonId != null && (!Number.isSafeInteger(targetPersonId) || targetPersonId <= 0)) {
    throw new AiPermissionError('无效的人物编号', 400);
  }
  if (newPersonName !== undefined && (typeof newPersonName !== 'string' || newPersonName.trim().length > 80)) {
    throw new AiPermissionError('人物姓名不能超过 80 个字符', 400);
  }
  const face = db
    .prepare(
      `SELECT mf.id, mf.media_id, mf.person_id, m.library_id FROM media_faces mf JOIN media m ON m.id = mf.media_id
       WHERE mf.id = ? AND m.deleted_at IS NULL`,
    )
    .get(faceId) as { id: number | bigint; media_id: number | bigint; person_id: number | bigint | null; library_id: number | bigint } | undefined;
  if (!face) return null;
  if (Array.isArray(allowedLibraryIds) && !allowedLibraryIds.includes(toNumber(face.library_id))) {
    throw new AiPermissionError('未找到人脸记录', 404);
  }

  const mediaId = toNumber(face.media_id);
  if (isMediaIdLockedForRequest(db, mediaId, unlockedKeys)) {
    throw new AiPermissionError('未找到人脸记录', 404);
  }
  if (targetPersonId && targetPersonId > 0) assertPersonMutable(db, targetPersonId, allowedLibraryIds, unlockedKeys);
  const oldPersonId = face.person_id === null ? null : toNumber(face.person_id);
  if (oldPersonId && oldPersonId !== targetPersonId) assertPersonMutable(db, oldPersonId, allowedLibraryIds, unlockedKeys);

  let finalPersonId = 0;
  withTransaction(db, () => {
    const nowIso = new Date().toISOString();
    if (targetPersonId && targetPersonId > 0) {
      finalPersonId = targetPersonId;
    } else {
      const cleanName = newPersonName ? newPersonName.trim() || null : null;
      finalPersonId = toNumber(
        db
          .prepare('INSERT INTO people (name, cover_face_id, is_hidden, created_at, updated_at) VALUES (?, ?, 0, ?, ?)')
          .run(cleanName, faceId, nowIso, nowIso).lastInsertRowid,
      );
    }

    db.prepare('UPDATE media_faces SET person_id = ? WHERE id = ?').run(finalPersonId, faceId);

    if (oldPersonId && oldPersonId !== finalPersonId) {
      if (!db.prepare('SELECT 1 FROM media_faces WHERE person_id = ? LIMIT 1').get(oldPersonId)) {
        db.prepare('DELETE FROM people WHERE id = ? AND NOT EXISTS (SELECT 1 FROM edit_face_origins WHERE person_id=people.id)').run(oldPersonId);
      } else {
        const activeCover = db
          .prepare(
            `SELECT mf.id FROM media_faces mf JOIN media m ON m.id = mf.media_id
             WHERE mf.person_id = ? AND m.deleted_at IS NULL ORDER BY mf.confidence DESC, mf.id ASC LIMIT 1`,
          )
          .get(oldPersonId) as { id: number | bigint } | undefined;
        db.prepare('UPDATE people SET cover_face_id = ?, updated_at = ? WHERE id = ? AND cover_face_id = ?').run(
          activeCover ? toNumber(activeCover.id) : null,
          nowIso,
          oldPersonId,
          faceId,
        );
      }
    }
    syncMediaFts(db, mediaId);
  });
  return { personId: finalPersonId, mediaId };
}

export function getFaceMediaId(db: DatabaseSync, faceId: number): number | null {
  const row = db.prepare('SELECT media_id FROM media_faces WHERE id = ?').get(faceId);
  return row ? toNumber(row.media_id) : null;
}

let activeFaceThumbs = 0;
const waitingFaceThumbs: Array<() => void> = [];

async function withFaceThumbSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeFaceThumbs < 4) activeFaceThumbs++;
  else {
    if (waitingFaceThumbs.length >= 240) throw new AiPermissionError('人脸预览繁忙，请稍后重试', 429);
    await new Promise<void>(resolve => waitingFaceThumbs.push(resolve));
  }
  try { return await work(); }
  finally {
    const next = waitingFaceThumbs.shift();
    if (next) next();
    else activeFaceThumbs--;
  }
}

export async function ensureFaceThumb(
  db: DatabaseSync,
  facesCacheDir: string,
  inFlight: Map<number, Promise<string | null>>,
  resolveSource: ResolveAnalysisImageSourceFn,
  faceId: number,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): Promise<string | null> {
  const readFace = db
    .prepare(
      `SELECT mf.id, mf.media_id, mf.box_x, mf.box_y, mf.box_w, mf.box_h,
              mf.created_at, m.indexed_file_revision, m.source_epoch, m.file_size, m.mtime_ms,
              m.library_id, l.root_path, l.root_identity, m.rel_path, m.ext, m.media_type, m.duration_ms
       FROM media_faces mf JOIN media m ON m.id = mf.media_id JOIN libraries l ON l.id = m.library_id
       WHERE mf.id = ? AND m.deleted_at IS NULL`,
    );
  const row = readFace.get(faceId);
  if (!row) return null;
  if (Array.isArray(allowedLibraryIds) && !allowedLibraryIds.includes(toNumber(row.library_id))) return null;
  const mediaId = toNumber(row.media_id);
  if (isMediaIdLockedForRequest(db, mediaId, unlockedKeys)) return null;
  const current = () => {
    const latest = readFace.get(faceId);
    return !!latest && Object.keys(row).every(key => latest[key] === row[key]) &&
      !isMediaIdLockedForRequest(db, mediaId, unlockedKeys);
  };

  const outPath = path.join(facesCacheDir, `${faceId}.webp`);
  if (await fs.promises.access(outPath).then(() => true, () => false)) return current() ? outPath : null;
  const existing = inFlight.get(faceId);
  if (existing) return await existing && current() ? outPath : null;

  const task = withFaceThumbSlot(async () => {
    if (!current()) return null;
    const source = await resolveSource(
      {
        id: mediaId,
        rootPath: String(row.root_path),
        rootIdentity: row.root_identity == null ? null : String(row.root_identity),
        relPath: String(row.rel_path),
        ext: String(row.ext),
        mediaType: row.media_type === 'video' ? 'video' : 'photo',
        durationMs: row.duration_ms == null ? null : toNumber(row.duration_ms),
      },
      false,
      true,
    );
    if (!source || source.offline) return null;
    try {
      await generateFaceThumb(
        source.filePath,
        { boxX: Number(row.box_x), boxY: Number(row.box_y), boxW: Number(row.box_w), boxH: Number(row.box_h) },
        outPath,
        current,
      );
    } finally {
      await source.cleanup().catch(() => debugFallback('peopleService.cleanUpSource'));
    }
    return current() ? outPath : null;
  }).finally(() => {
    if (inFlight.get(faceId) === task) inFlight.delete(faceId);
  });

  inFlight.set(faceId, task);
  return task;
}
