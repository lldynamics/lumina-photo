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
  const current = db.prepare(`SELECT m.rel_path, l.root_path, l.root_identity, e.original_sha256, e.edited_sha256
    FROM media m JOIN libraries l ON l.id=m.library_id LEFT JOIN edit_originals e ON e.media_id=m.id
    WHERE m.id=? AND m.deleted_at IS NULL`);
  const source = db.prepare('SELECT root_path,root_identity FROM libraries WHERE id=?');
  const plans: [number, number, string, string, string][] = [];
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
        if (dst.original_sha256 === original && dst.edited_sha256 === edited) unchanged++;
        continue;
      }
      plans.push([id, library, rel, original, edited]);
    } catch { /* Offline, moved or unreadable originals remain unbound. */ }
  }
  return { plans, skipped: rows.length - unchanged - plans.length };
}
