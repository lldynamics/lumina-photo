import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from './connection.js';
import { buildScopedMediaFilter, personalTagSpace, visibleTagPredicate } from './queryFilters.js';

interface TagEditRequest {
  path?: string;
  tagId?: number;
  mediaIds: number[];
  remove: boolean;
  allowed: number[] | null;
  unlocked: ReadonlySet<string>;
  owner?: number;
}

interface TagEdit {
  tagId: number;
  mediaIds: number[];
  personal: boolean;
}

function reject(message: string, statusCode: number): never {
  throw Object.assign(new Error(message), { statusCode });
}

// Call inside the transaction that authorizes the selected media and writes
// the links. A path supplied by a legacy client is never an account selector.
export function resolveTagEdits(db: DatabaseSync, request: TagEditRequest): TagEdit[] {
  const { path, tagId, mediaIds, remove, allowed, unlocked, owner } = request;
  if (!mediaIds.length) return [];
  const ids = JSON.stringify(mediaIds);
  const access = buildScopedMediaFilter(db, 'm', allowed, { kind: 'locked_only', unlockedKeys: unlocked });
  const selected = db.prepare(`SELECT COUNT(*) AS n FROM media m WHERE m.id IN (SELECT value FROM json_each(?))
    ${access.andSql}`).get(ids, ...access.params);
  if (toNumber(selected?.n) !== mediaIds.length) reject('照片访问权限已变化，请重新选择', 403);

  // A temporary unlock authorizes a user to view a tag. It does not make
  // the tag a candidate for automatic reuse in an unprotected destination.
  const stable = visibleTagPredicate(buildScopedMediaFilter(db, 'm', allowed));
  if (tagId !== undefined) {
    const visible = visibleTagPredicate(buildScopedMediaFilter(db, 'm', allowed, { kind: 'global', unlockedKeys: unlocked }));
    // Details can show a globally excluded tag on a directly accessible
    // photo. That authorizes unlinking it, never propagating it to a batch.
    const tag = db.prepare(`SELECT t.space, t.path, ${stable.sql} AS stable FROM tags t
      WHERE t.id=? AND t.space IN ('shared','protected',?) AND (${visible.sql} OR
        (? AND EXISTS (SELECT 1 FROM media_tags WHERE tag_id=t.id AND media_id IN (SELECT value FROM json_each(?)))))`)
      .get(...stable.params, tagId, personalTagSpace(owner), ...visible.params, Number(remove), ids);
    if (!tag) reject('标签不存在', 404);
    if (path !== undefined && tag.path !== path) reject('标签已变化，请刷新后重试', 409);
    if (!remove && (tag.space === 'protected' || !tag.stable)) {
      // A protected label can be reused inside the original folder only.
      const outside = db.prepare(`SELECT 1 FROM media target WHERE target.id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM media_tags mt JOIN media m ON m.id=mt.media_id
          WHERE mt.tag_id=? AND m.library_id=target.library_id AND m.folder_path=target.folder_path) LIMIT 1`).get(ids, tagId);
      if (outside) reject('受保护标签只能在原文件夹中使用', 403);
    }
    return [{ tagId, mediaIds, personal: String(tag.space).startsWith('personal:') }];
  }

  if (!path) reject('标签名称不能为空', 400);
  const rows = db.prepare(`SELECT t.id, mt.media_id FROM tags t JOIN media_tags mt ON mt.tag_id=t.id
    WHERE t.path=? AND t.space IN ('shared','protected') AND mt.media_id IN (SELECT value FROM json_each(?))`).all(path, ids);
  const alreadyLinked = new Set<number>();
  const links = new Map<number, number[]>();
  for (const row of rows) {
    const id = toNumber(row.id);
    const mediaId = toNumber(row.media_id);
    if (remove && alreadyLinked.has(mediaId)) reject('有多个同名标签，请指定要移除的标签', 409);
    alreadyLinked.add(mediaId);
    if (remove) {
      const linkedIds = links.get(id) ?? [];
      linkedIds.push(mediaId);
      links.set(id, linkedIds);
    }
  }
  if (remove) return [...links].map(([tagId, mediaIds]) => ({ tagId, mediaIds, personal: false }));
  if (alreadyLinked.size === mediaIds.length) return [];

  // Never let a temporary unlock turn a protected destination into a public
  // one. Resolve each folder independently, even within a mixed batch.
  const regular = buildScopedMediaFilter(db, 'm', null);
  const targets = db.prepare(`SELECT m.id, m.library_id, m.folder_path, (1 ${regular.andSql}) AS public
    FROM media m WHERE m.id IN (SELECT value FROM json_each(?))`).all(...regular.params, ids);
  const groups = new Map<string, { library: number; folder: string; ids: number[] }>();
  for (const row of targets) {
    if (alreadyLinked.has(toNumber(row.id))) continue;
    const library = toNumber(row.library_id);
    const folder = String(row.folder_path);
    const key = row.public ? '' : JSON.stringify([library, folder]);
    const group = groups.get(key) ?? { library, folder, ids: [] };
    group.ids.push(toNumber(row.id));
    groups.set(key, group);
  }

  const insert = db.prepare('INSERT INTO tags(path,space,created_at) VALUES(?,?,?)');
  const edits: TagEdit[] = [];
  for (const [key, group] of groups) {
    const matches = key
      ? db.prepare(`SELECT t.id FROM tags t WHERE t.space='protected' AND t.path=? AND EXISTS (
          SELECT 1 FROM media_tags mt JOIN media m ON m.id=mt.media_id
          WHERE mt.tag_id=t.id AND m.library_id=? AND m.folder_path=? AND m.deleted_at IS NULL) LIMIT 2`)
        .all(path, group.library, group.folder)
      : db.prepare(`SELECT t.id FROM tags t WHERE t.space='shared' AND t.path=? AND ${stable.sql} LIMIT 2`)
        .all(path, ...stable.params);
    if (matches.length > 1) reject('有多个同名标签，请指定要添加的标签', 409);
    const id = matches[0]?.id ?? insert.run(path, key ? 'protected' : 'shared', new Date().toISOString()).lastInsertRowid;
    edits.push({ tagId: toNumber(id), mediaIds: group.ids, personal: false });
  }
  return edits;
}
