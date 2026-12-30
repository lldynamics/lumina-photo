import { debugFallback } from './logger.js';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import { fileIdentity } from '../media/hash.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { resolveSafeMediaPath } from '../media/osTrash.js';

type RecordRow = Record<string, unknown>;

// Numeric IDs in a snapshot are local to that database. Rebind only if the
// media match was unique and BOTH files still contain the recorded bytes.
export async function planOriginalRestore(
  db: DatabaseSync, rows: RecordRow[], media: Map<number, number>, libraries: Map<number, number>,
) {
  const current = db.prepare(`SELECT m.rel_path, l.root_path, l.root_identity, e.original_sha256, e.edited_sha256,
      EXISTS(SELECT 1 FROM edit_geometry WHERE media_id=m.id) AS has_geometry
    FROM media m JOIN libraries l ON l.id=m.library_id LEFT JOIN edit_originals e ON e.media_id=m.id
    WHERE m.id=? AND m.deleted_at IS NULL`);
  const source = db.prepare('SELECT root_path,root_identity FROM libraries WHERE id=?');
  const plans: [number, number, string, string, string][] = [];
  const geometryTargets: number[] = [];
  let unchanged = 0;
  for (const row of rows) {
    const id = media.get(toNumber(row.media_id));
    const library = libraries.get(toNumber(row.backup_library_id));
    const rel = String(row.backup_rel_path);
    const original = String(row.original_sha256);
    const edited = String(row.edited_sha256);
    if (!id || !library || !/^[a-f0-9]{64}$/.test(original) || !/^[a-f0-9]{64}$/.test(edited)) continue;
    const parts = rel.split('/');
    if (parts.at(-3) !== '.lumina-originals' || !/^rotation-[\w-]+$/.test(parts.at(-2)!) ||
        parts.some(p => !p || p === '.' || p === '..' || /[\\:]/.test(p)) || path.isAbsolute(rel)) continue;
    const dst = current.get(id);
    const src = source.get(library);
    if (!dst || !src || !rootAvailable(String(src.root_path), src.root_identity) ||
        !rootAvailable(String(dst.root_path), dst.root_identity)) continue;
    try {
      const master = resolveSafeMediaPath(String(src.root_path), rel);
      const image = resolveSafeMediaPath(String(dst.root_path), String(dst.rel_path));
      if ((await fileIdentity(image)).hash !== edited || (await fileIdentity(master)).hash !== original) continue;
      if (dst.original_sha256 != null) {
        if (dst.original_sha256 === original && dst.edited_sha256 === edited) {
          unchanged++;
          if (!dst.has_geometry) geometryTargets.push(id);
        }
        continue;
      }
      plans.push([id, library, rel, original, edited]);
      geometryTargets.push(id);
    } catch { /* Offline, moved or unreadable originals remain unbound. */ debugFallback('restoreOriginals.resolveOriginal'); }
  }
  return { plans, geometryTargets, skipped: rows.length - unchanged - plans.length };
}

function validHistory(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const history = JSON.parse(raw);
    return Array.isArray(history) && history.every(step => {
      if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
      if (![undefined, 0, 90, 180, 270].includes(step.rotate)) return false;
      if (![step.flipH, step.flipV].every(v => v === undefined || typeof v === 'boolean')) return false;
      if (step.crop == null) return true;
      const { x, y, width, height } = step.crop;
      return [x, y, width, height].every(Number.isFinite) && x >= 0 && y >= 0 &&
        width > 0 && height > 0 && x + width <= 1.000001 && y + height <= 1.000001;
    });
  } catch { return false; }
}

// Only a verified pair of master and edited files defines the coordinate system.
// Never replace a local edit history with one from a different catalog.
export function restoreEditGeometry(
  db: DatabaseSync, targets: number[], media: Map<number, number>,
  geometry: RecordRow[], origins: RecordRow[],
) {
  const eligible = new Set(targets);
  const rebound = new Map<number, number>();
  const insert = db.prepare('INSERT INTO edit_geometry(media_id,transforms) VALUES(?,?)');
  for (const row of geometry) {
    const oldId = toNumber(row.media_id);
    const id = media.get(oldId);
    if (!id || !eligible.has(id) || !validHistory(row.transforms)) continue;
    insert.run(id, row.transforms);
    eligible.delete(id);
    rebound.set(oldId, id);
  }
  return origins.filter(row => rebound.has(toNumber(row.media_id)));
}
