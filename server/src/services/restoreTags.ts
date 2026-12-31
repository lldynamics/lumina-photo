import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { tagLibraryScopes } from '../db/backupTagScope.mjs';
import { buildScopedMediaFilter, visibleTagPredicate } from '../db/queryFilters.js';

type Tag = {
  uid: string;
  space: string;
  path: string;
  color: string | null;
  createdAt: string;
  oldMedia: number[];
  existingId?: number;
};
type Plan = { tags: Tag[]; skippedTags: number; skippedTagLinks: number };

function validUid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

function catalogUid(db: DatabaseSync) {
  return db.prepare("SELECT value FROM app_settings WHERE key='tag_catalog_uid'").get()?.value;
}

export function validateTagArchive(source: DatabaseSync, tables: string[], current: boolean) {
  const version = Number(source.prepare('PRAGMA user_version').get()?.user_version);
  if (current ? version !== 5 : version < 0 || version > 4) throw new Error('备份数据库版本与归档格式不兼容');
  const columns = (name: string) => source.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name);
  const required: Record<string, string[]> = {
    tags: ['id', 'path', 'color', 'created_at'],
    media_tags: ['tag_id', 'media_id'],
  };
  if (current) {
    required.tags.push('space', 'uid');
    required.media = ['library_id', 'folder_path'];
    required.app_settings = ['key', 'value'];
    required.tag_accounts = ['user_id', 'uid'];
    required.backup_tag_accounts = ['user_id', 'uid'];
    required.backup_tag_libraries = ['library_id', 'stable_id', 'audience', 'restricted'];
    required.backup_tag_privacy = ['library_id', 'folder_path', 'is_excluded', 'locked'];
  } else if (columns('tags').some(name => name === 'space' || name === 'uid')
    || tables.some(name => name === 'tag_accounts' || name.startsWith('backup_tag_'))
    || (tables.includes('app_settings') && catalogUid(source) !== undefined)) {
    throw new Error('旧版备份包含不兼容的标签身份信息，已停止合并');
  }
  for (const [table, fields] of Object.entries(required)) {
    const found = columns(table);
    if (!tables.includes(table) || fields.some(field => !found.includes(field))) throw new Error('备份数据库缺少必要的标签字段或身份表');
  }
  if (current && !validUid(catalogUid(source))) throw new Error('备份数据库缺少有效的标签库标识');
}

function tagOwners(db: DatabaseSync, source: DatabaseSync, tables: string[], sameCatalog: boolean) {
  const spaces = new Set(['shared']);
  if (!sameCatalog) return spaces;
  spaces.add('personal:0');
  spaces.add('protected');
  if (tables.includes('backup_tag_accounts')) {
    const current = db.prepare('SELECT uid FROM tag_accounts WHERE user_id=?');
    for (const row of source.prepare('SELECT user_id,uid FROM backup_tag_accounts').iterate()) {
      if (Number.isSafeInteger(row.user_id) && Number(row.user_id) > 0 && validUid(row.uid)
        && current.get(row.user_id)?.uid === row.uid) spaces.add('personal:' + row.user_id);
    }
  }
  return spaces;
}

// Preview and apply must use exactly the same tag identities and authorized
// links. Include this plan in the preview fingerprint, even for account edits
// which do not change the media catalog revision.
export function planTagRestore(db: DatabaseSync, source: DatabaseSync, tables: string[], media: Map<number, number>, protectedMedia: ReadonlySet<number>): Plan {
  const columns = source.prepare('PRAGMA table_info(tags)').all().map(row => row.name);
  const legacy = !columns.includes('uid') && !columns.includes('space')
    && Number(source.prepare('PRAGMA user_version').get()?.user_version) < 5;
  const catalog = tables.includes('app_settings') ? catalogUid(source) : null;
  const sameCatalog = validUid(catalog) && catalog === catalogUid(db);
  const allowed = tagOwners(db, source, tables, sameCatalog);
  // A formerly public tag can have been renamed while its only remaining
  // photo was locked. Restoring a link to a public photo would expose that
  // new name. Match the same-folder rule used by ordinary tag edits.
  const publicLibraries = [...tagLibraryScopes(db)].filter(([, scope]) => !scope.restricted).map(([id]) => id);
  const visible = visibleTagPredicate(buildScopedMediaFilter(db, 'm', publicLibraries));
  const byUid = db.prepare(`SELECT t.id,t.path,t.space,${visible.sql} AS visible,
    EXISTS (SELECT 1 FROM media_tags WHERE tag_id=t.id) AS linked FROM tags t WHERE uid=?`);
  const sameFolder = db.prepare(`SELECT 1 FROM media_tags mt JOIN media m ON mt.media_id=m.id
    JOIN media dest ON dest.id=? WHERE mt.tag_id=? AND m.library_id=dest.library_id
    AND m.folder_path=dest.folder_path LIMIT 1`);
  const confined = new Set<number>();
  const migrated = db.prepare('SELECT path FROM tags WHERE id=? AND created_at=?');
  const byPath = db.prepare('SELECT id,uid,space,created_at FROM tags WHERE path=? LIMIT 2');
  const tags = new Map<number, Tag>();
  const rows = source.prepare('SELECT * FROM tags ORDER BY id').all();
  const identities = new Set<unknown>();
  const ambiguous = new Set<unknown>();
  for (const row of rows) {
    for (const key of [row.id, legacy ? row.path : row.uid]) {
      if (identities.has(key)) ambiguous.add(key);
      identities.add(key);
    }
  }
  for (const row of rows) {
    const { id, path, created_at: createdAt } = row;
    const space = legacy ? 'shared' : row.space;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || typeof path !== 'string' || !path.trim()
      || typeof createdAt !== 'string' || typeof space !== 'string' || !allowed.has(space)
      || ambiguous.has(id) || ambiguous.has(legacy ? path : row.uid)) continue;
    // A migrated tag has a random uid. Require its original ID and creation
    // timestamp too. Give newly imported legacy tags a repeatable identity.
    let uid = legacy ? createHash('sha256').update(JSON.stringify(['v4', id, createdAt, path])).digest('hex').slice(0, 32) : row.uid;
    if (!validUid(uid)) continue;
    let current = byUid.get(...visible.params, uid);
    if (legacy && !current) {
      const original = migrated.get(id, createdAt);
      if (original && original.path !== path) continue;
      const candidates = byPath.all(path);
      if (candidates.length) {
        const [match] = candidates;
        if (candidates.length !== 1 || match.id !== id || !createdAt || match.created_at !== createdAt || !validUid(match.uid)) continue;
        uid = match.uid;
        current = byUid.get(...visible.params, match.uid);
      }
    }
    if (current && current.space !== space) continue;
    if (current?.linked && (!current.visible || space === 'protected')) confined.add(id);
    tags.set(id, { uid, space, path: current ? String(current.path) : path, createdAt,
      existingId: current ? Number(current.id) : undefined, color: row.color == null ? null : String(row.color), oldMedia: [] });
  }
  const skipped = new Set<number>();
  let skippedTagLinks = 0;
  for (const row of source.prepare('SELECT tag_id,media_id FROM media_tags ORDER BY tag_id,media_id').iterate()) {
    const tag = tags.get(Number(row.tag_id));
    const oldId = Number(row.media_id);
    const liveId = media.get(oldId);
    if (tag && liveId && (tag.space !== 'protected' || protectedMedia.has(oldId))
      && (!confined.has(Number(row.tag_id)) || sameFolder.get(liveId, tag.existingId!))) tag.oldMedia.push(oldId);
    else {
      skippedTagLinks++;
      skipped.add(Number(row.tag_id));
    }
  }
  // A label whose every association was withheld must not become an
  // unassociated, globally visible tag in the destination.
  for (const [id, tag] of tags) {
    if (!tag.oldMedia.length && (tag.space === 'protected' || skipped.has(id))) tags.delete(id);
  }
  return { tags: [...tags.values()], skippedTags: rows.length - tags.size, skippedTagLinks };
}

export function applyTagRestore(db: DatabaseSync, plan: Plan, media: Map<number, number>, touched: Set<number>) {
  const insert = db.prepare('INSERT INTO tags (uid,space,path,color,created_at) VALUES (?,?,?,?,?)');
  const link = db.prepare('INSERT OR IGNORE INTO media_tags (tag_id,media_id) VALUES (?,?)');
  for (const tag of plan.tags) {
    const id = tag.existingId ?? insert.run(tag.uid, tag.space, tag.path, tag.color, tag.createdAt).lastInsertRowid;
    for (const oldId of tag.oldMedia) {
      const liveId = media.get(oldId);
      if (!liveId || liveId <= 0) throw new Error('标签对应的照片已发生变化，请重新预览');
      link.run(id, liveId);
      touched.add(liveId);
    }
  }
}
