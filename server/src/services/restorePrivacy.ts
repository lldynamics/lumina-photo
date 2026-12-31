import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { tagLibraryScopes } from '../db/backupTagScope.mjs';
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import { folderAncestors, isPathCoveredByRule, listFolderPrivacyRules } from '../media/folderPrivacy.js';

type Row = Record<string, unknown>;

// Filter matches before any metadata plan, including people, OCR, edits and
// paired motion splits. A content match alone never authorizes a wider audience.
export function filterPrivateMedia(
  db: DatabaseSync, source: DatabaseSync, tables: string[], backupMedia: Row[],
  mediaMap: Map<number, number>, libraryMap: Map<number, number>, legacy: boolean,
) {
  const sameCatalog = !legacy && source.prepare("SELECT value FROM app_settings WHERE key='tag_catalog_uid'").get()?.value
    === db.prepare("SELECT value FROM app_settings WHERE key='tag_catalog_uid'").get()?.value;
  const live = db.prepare('SELECT library_id,folder_path,live_photo_rel_path FROM media WHERE id=? AND deleted_at IS NULL');
  const scopes = tagLibraryScopes(db);
  const archived = new Map<number, Row>();
  if (!legacy) {
    for (const row of source.prepare('SELECT * FROM backup_tag_libraries').iterate()) archived.set(Number(row.library_id), row);
  }

  // Check every covering lock and exclusion, including child locks below
  // another lock. The old filesystem's case sensitivity is not available.
  const current = new Map(listFolderPrivacyRules(db).map(rule => [JSON.stringify([rule.libraryId, rule.folderPath]), rule]));
  const archivedRules = new Map<string, Row[]>();
  const privacy = legacy ? 'folder_privacy' : 'backup_tag_privacy';
  if (tables.includes(privacy)) {
    for (const row of source.prepare('SELECT * FROM ' + privacy).iterate()) {
      if (legacy) row.locked = Number(Boolean(row.lock_passcode_hash));
      if (!row.locked && row.is_excluded !== 1) continue;
      const key = JSON.stringify([row.library_id, privacyCaseFold(String(row.folder_path))]);
      const prior = archivedRules.get(key) ?? [];
      prior.push(row);
      archivedRules.set(key, prior);
    }
  }

  function coverage(library: number, origin: string) {
    const covering: Row[] = [];
    if (archivedRules.size) {
      for (const ancestor of folderAncestors(privacyCaseFold(origin))) {
        const rules = archivedRules.get(JSON.stringify([library, ancestor]));
        if (rules) covering.push(...rules);
      }
    }
    const old = archived.get(library);
    if (!covering.length && (legacy || old?.restricted === 0)) return null;
    return (targetLibrary: number, folder: string) => {
      const scope = scopes.get(targetLibrary);
      const matches = legacy ? libraryMap.get(library) === targetLibrary
        : sameCatalog && scope && old?.stable_id && old.stable_id === scope.stableId
          && old.audience === scope.audience && old.restricted === Number(scope.restricted);
      return Boolean(matches) && covering.every(rule => {
        const target = current.get(JSON.stringify([targetLibrary, rule.folder_path]));
        return target && isPathCoveredByRule(targetLibrary, folder, target)
          && (!rule.locked || target.isLocked) && (rule.is_excluded !== 1 || target.isExcluded);
      });
    };
  }

  const skipped = new Set<number>();
  const withheld = new Set<number>();
  const protectedMedia = new Set<number>();
  const excludedTargets = new Set<number>();
  function check(row: Row) {
    const id = Number(row.id);
    const dirname = path.posix.dirname(String(row.rel_path));
    const origin = String(row.folder_path ?? (dirname === '.' ? '' : dirname));
    const permitted = coverage(Number(row.library_id), origin);
    if (!permitted) return;
    const liveId = mediaMap.get(id);
    if (!liveId) {
      withheld.add(id);
      return;
    }
    const dest = live.get(Math.abs(liveId));
    // A pending split's motion can live in another folder than the still.
    const parent = liveId < 0 ? path.posix.dirname(String(dest?.live_photo_rel_path)) : String(dest?.folder_path);
    const folder = parent === '.' ? '' : parent;
    if (!dest || !permitted(Number(dest.library_id), folder)) excludedTargets.add(Math.abs(liveId));
    else if (origin === folder) protectedMedia.add(id);
  }
  for (const row of backupMedia) check(row);
  // Old album names and descriptions can have a deleted photo as their
  // only privacy witness. Do not count it again as a failed match.
  const folder = source.prepare('PRAGMA table_info(media)').all().some(c => c.name === 'folder_path') ? 'folder_path,' : '';
  for (const row of source.prepare(`SELECT id, library_id, ${folder} rel_path FROM media WHERE deleted_at IS NOT NULL`).iterate()) check(row);
  // A split changes both records. Withhold the pair together.
  for (const [id, target] of mediaMap) {
    if (!excludedTargets.has(Math.abs(target))) continue;
    mediaMap.delete(id);
    skipped.add(id);
    withheld.add(id);
  }
  function allowFolder(library: number, folder: string) {
    const dest = libraryMap.get(library);
    return !!dest && (coverage(library, folder)?.(dest, folder) ?? true);
  }
  return { skipped, withheld, protectedMedia, allowFolder };
}
