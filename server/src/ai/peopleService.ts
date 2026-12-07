import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  buildScopedMediaFilter,
  hasUnauthorizedLinkedMedia,
  syncMediaFts,
  syncMediaFtsBatch,
} from '../db/queries.js';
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
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, {
    kind: 'global',
    unlockedKeys,
  });
  const libSql = scope.andSql;
  const scopeParams = scope.params;
  const mainParams = onlyPersonId !== undefined ? [onlyPersonId, ...scopeParams] : scopeParams;

  const rows = db
    .prepare(
      `
      SELECT
        p.id,
        p.name,
        p.cover_face_id,
        p.is_hidden,
        COUNT(mf.id) AS face_count,
        COUNT(DISTINCT mf.media_id) AS media_count,
        MAX(m.taken_at) AS latest_taken_at,
        MAX(CASE WHEN mf.id = p.cover_face_id THEN 1 ELSE 0 END) AS cover_visible
      FROM people p
      JOIN media_faces mf ON mf.person_id = p.id
      JOIN media m ON m.id = mf.media_id AND m.deleted_at IS NULL
      WHERE 1 = 1 ${hiddenClause} ${personClause} ${libSql}
      GROUP BY p.id
      ORDER BY
        CASE WHEN p.name IS NOT NULL AND TRIM(p.name) != '' THEN 0 ELSE 1 END ASC,
        media_count DESC,
        p.id ASC
      `,
    )
    .all(...mainParams) as Array<Record<string, unknown>>;

  if (rows.length === 0) return [];

  const personIds = rows.map((r) => toNumber(r.id));
  const sampleRows = db
    .prepare(
      `
      WITH ranked AS (
        SELECT
          mf.person_id,
          mf.id,
          ROW_NUMBER() OVER (PARTITION BY mf.person_id ORDER BY mf.confidence DESC, mf.id ASC) AS rn
        FROM media_faces mf
        JOIN media m ON m.id = mf.media_id
        WHERE mf.person_id IN (SELECT value FROM json_each(?))
          AND m.deleted_at IS NULL ${libSql}
      )
      SELECT person_id, id
      FROM ranked
      WHERE rn <= 4
      ORDER BY person_id ASC, rn ASC
      `,
    )
    .all(JSON.stringify(personIds), ...scopeParams) as Array<{
    person_id: number | bigint;
    id: number | bigint;
  }>;

  const samplesByPerson = new Map<number, number[]>();
  for (const s of sampleRows) {
    const pid = toNumber(s.person_id);
    let list = samplesByPerson.get(pid);
    if (!list) {
      list = [];
      samplesByPerson.set(pid, list);
    }
    list.push(toNumber(s.id));
  }

  return rows.map((r) => {
    const id = toNumber(r.id);
    const name = r.name === null ? null : String(r.name).trim() || null;
    const sampleIds = samplesByPerson.get(id) ?? [];
    const rawCover =
      r.cover_face_id === null ? null : toNumber(r.cover_face_id);
    const isCoverVisible =
      rawCover !== null && toNumber(r.cover_visible) === 1;
    const coverFaceId = isCoverVisible
      ? rawCover
      : (sampleIds[0] ?? null);

    return {
      id,
      name,
      displayName: name ?? `未命名人物 #${id}`,
      coverFaceId,
      faceCount: toNumber(r.face_count),
      mediaCount: toNumber(r.media_count),
      isHidden: toNumber(r.is_hidden) === 1,
      sampleFaceIds: sampleIds,
      latestTakenAt:
        r.latest_taken_at === null ? null : String(r.latest_taken_at),
    };
  });
}

export function assertPersonMutable(
  db: DatabaseSync,
  personId: number,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): void {
  const existing = db
    .prepare('SELECT id FROM people WHERE id = ?')
    .get(personId);
  if (!existing) {
    throw new AiPermissionError('人物不存在', 404);
  }
  const allowedJson = JSON.stringify(allowedLibraryIds ?? []);
  const visibleRow = !Array.isArray(allowedLibraryIds) || db
    .prepare(
      `
      SELECT 1
      FROM media_faces mf
      JOIN media m ON m.id = mf.media_id
      WHERE mf.person_id = ?
        AND m.deleted_at IS NULL
        AND m.library_id IN (SELECT value FROM json_each(?))
      LIMIT 1
      `,
    )
    .get(personId, allowedJson);
  if (!visibleRow) {
    throw new AiPermissionError('人物不存在', 404);
  }

  if (
    hasUnauthorizedLinkedMedia(
      db,
      'media_faces',
      'person_id',
      [personId],
      allowedLibraryIds ?? null,
      unlockedKeys,
    )
  ) {
    throw new AiPermissionError(
      '该人物关联了无权访问图库的照片，仅管理员可修改或合并',
      403,
    );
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
    const cleanName =
      patch.name === null ? null : String(patch.name).trim() || null;
    sets.push('name = ?');
    params.push(cleanName);
    nameChanged = true;
  }

  if (patch.coverFaceId !== undefined) {
    const validFace = db
      .prepare(
        `
        SELECT mf.id, m.library_id
        FROM media_faces mf
        JOIN media m ON m.id = mf.media_id
        WHERE mf.id = ? AND mf.person_id = ? AND m.deleted_at IS NULL
        `,
      )
      .get(patch.coverFaceId, personId) as
      | { id: number | bigint; library_id: number | bigint }
      | undefined;
    if (
      validFace &&
      (!Array.isArray(allowedLibraryIds) ||
        allowedLibraryIds.includes(toNumber(validFace.library_id)))
    ) {
      sets.push('cover_face_id = ?');
      params.push(patch.coverFaceId);
    }
  }

  if (typeof patch.isHidden === 'boolean') {
    sets.push('is_hidden = ?');
    params.push(patch.isHidden ? 1 : 0);
  }

  if (sets.length > 0) {
    sets.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(personId);
    db.prepare(`UPDATE people SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  if (nameChanged) {
    const mediaRows = db
      .prepare('SELECT DISTINCT media_id FROM media_faces WHERE person_id = ?')
      .all(personId) as Array<{ media_id: number | bigint }>;
    syncMediaFtsBatch(
      db,
      mediaRows.map((m) => toNumber(m.media_id)),
    );
  }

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

  const sources = Array.from(
    new Set(sourcePersonIds.filter((id) => id > 0 && id !== targetPersonId)),
  );
  if (sources.length === 0) return true;
  for (const sid of sources) {
    assertPersonMutable(db, sid, allowedLibraryIds, unlockedKeys);
  }

  const affectedMedia = new Set<number>();
  withTransaction(db, () => {
    const allIdsJson = JSON.stringify([targetPersonId, ...sources]);
    const srcJson = JSON.stringify(sources);
    const mediaRows = db
      .prepare(
        'SELECT DISTINCT media_id FROM media_faces WHERE person_id IN (SELECT value FROM json_each(?))',
      )
      .all(allIdsJson) as Array<{ media_id: number | bigint }>;
    for (const r of mediaRows) affectedMedia.add(toNumber(r.media_id));

    db
      .prepare(
        'UPDATE media_faces SET person_id = ? WHERE person_id IN (SELECT value FROM json_each(?))',
      )
      .run(targetPersonId, srcJson);
    db
      .prepare('DELETE FROM people WHERE id IN (SELECT value FROM json_each(?))')
      .run(srcJson);

    const nowIso = new Date().toISOString();
    db.prepare('UPDATE people SET updated_at = ? WHERE id = ?').run(nowIso, targetPersonId);
  });

  if (affectedMedia.size > 0) {
    syncMediaFtsBatch(db, Array.from(affectedMedia));
  }
  return true;
}

export function reassignFace(
  db: DatabaseSync,
  faceId: number,
  targetPersonId?: number | null,
  newPersonName?: string,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string>,
): { personId: number; mediaId: number } | null {
  const face = db
    .prepare(
      `
      SELECT mf.id, mf.media_id, mf.person_id, m.library_id
      FROM media_faces mf
      JOIN media m ON m.id = mf.media_id
      WHERE mf.id = ? AND m.deleted_at IS NULL
      `,
    )
    .get(faceId) as
    | {
        id: number | bigint;
        media_id: number | bigint;
        person_id: number | bigint | null;
        library_id: number | bigint;
      }
    | undefined;
  if (!face) return null;

  if (
    Array.isArray(allowedLibraryIds) &&
    !allowedLibraryIds.includes(toNumber(face.library_id))
  ) {
    throw new AiPermissionError('未找到人脸记录', 404);
  }

  const mediaId = toNumber(face.media_id);
  if (isMediaIdLockedForRequest(db, mediaId, unlockedKeys)) {
    throw new AiPermissionError('该照片位于已加密文件夹中，请先解锁', 403);
  }

  if (targetPersonId && targetPersonId > 0) {
    assertPersonMutable(db, targetPersonId, allowedLibraryIds, unlockedKeys);
  }
  const oldPersonId = face.person_id === null ? null : toNumber(face.person_id);
  if (oldPersonId && oldPersonId !== targetPersonId) {
    assertPersonMutable(db, oldPersonId, allowedLibraryIds, unlockedKeys);
  }
  let finalPersonId = 0;

  withTransaction(db, () => {
    const nowIso = new Date().toISOString();
    if (targetPersonId && targetPersonId > 0) {
      finalPersonId = targetPersonId;
    } else {
      const cleanName = newPersonName ? newPersonName.trim() || null : null;
      const ins = db
        .prepare(
          `
          INSERT INTO people (name, cover_face_id, is_hidden, created_at, updated_at)
          VALUES (?, ?, 0, ?, ?)
          `,
        )
        .run(cleanName, faceId, nowIso, nowIso);
      finalPersonId = toNumber(ins.lastInsertRowid);
    }

    db.prepare('UPDATE media_faces SET person_id = ? WHERE id = ?').run(finalPersonId, faceId);

    if (oldPersonId && oldPersonId !== finalPersonId) {
      const remainingAny = db
        .prepare('SELECT 1 FROM media_faces WHERE person_id = ? LIMIT 1')
        .get(oldPersonId);
      if (!remainingAny) {
        db.prepare('DELETE FROM people WHERE id = ?').run(oldPersonId);
      } else {
        const activeCover = db
          .prepare(
            `
            SELECT mf.id
            FROM media_faces mf
            JOIN media m ON m.id = mf.media_id
            WHERE mf.person_id = ? AND m.deleted_at IS NULL
            ORDER BY mf.confidence DESC, mf.id ASC
            LIMIT 1
            `,
          )
          .get(oldPersonId) as { id: number | bigint } | undefined;
        db
          .prepare(
            'UPDATE people SET cover_face_id = ?, updated_at = ? WHERE id = ? AND cover_face_id = ?',
          )
          .run(activeCover ? toNumber(activeCover.id) : null, nowIso, oldPersonId, faceId);
      }
    }
  });

  syncMediaFts(db, mediaId);
  return { personId: finalPersonId, mediaId };
}

export function getFaceMediaId(db: DatabaseSync, faceId: number): number | null {
  const row = db.prepare('SELECT media_id FROM media_faces WHERE id = ?').get(faceId);
  return row ? toNumber(row.media_id) : null;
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
  const row = db
    .prepare(
      `
      SELECT mf.id, mf.media_id, mf.box_x, mf.box_y, mf.box_w, mf.box_h,
             m.library_id, l.root_path, l.root_identity, m.rel_path, m.ext
      FROM media_faces mf
      JOIN media m ON m.id = mf.media_id
      JOIN libraries l ON l.id = m.library_id
      WHERE mf.id = ? AND m.deleted_at IS NULL
      `,
    )
    .get(faceId) as Record<string, unknown> | undefined;

  if (!row) return null;
  if (
    Array.isArray(allowedLibraryIds) &&
    !allowedLibraryIds.includes(toNumber(row.library_id))
  ) {
    return null;
  }
  const mediaId = toNumber(row.media_id);
  if (isMediaIdLockedForRequest(db, mediaId, unlockedKeys)) {
    return null;
  }

  const outPath = path.join(facesCacheDir, `${faceId}.webp`);
  if (await fs.promises.access(outPath).then(() => true, () => false)) {
    return outPath;
  }

  const existing = inFlight.get(faceId);
  if (existing) return existing;

  const task = (async () => {
    const source = await resolveSource(
      {
        id: mediaId,
        rootPath: String(row.root_path),
        rootIdentity: row.root_identity == null ? null : String(row.root_identity),
        relPath: String(row.rel_path),
        ext: String(row.ext),
      },
      false,
      true,
    );
    if (!source || source.offline) return null;

    try {
      await generateFaceThumb(
        source.filePath,
        {
          boxX: Number(row.box_x),
          boxY: Number(row.box_y),
          boxW: Number(row.box_w),
          boxH: Number(row.box_h),
        },
        outPath,
      );
    } finally {
      await source.cleanup().catch(() => {});
    }
    return outPath;
  })().finally(() => {
    if (inFlight.get(faceId) === task) {
      inFlight.delete(faceId);
    }
  });

  inFlight.set(faceId, task);
  return task;
}
