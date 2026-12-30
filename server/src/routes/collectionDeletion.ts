import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyReply } from 'fastify';
import { toNumber } from '../db/connection.js';

type CollectionKind = 'album' | 'tag';
export type DeleteCollectionRequest = { Params: { id: string }; Querystring: { expectedVersion?: string } };

// The caller resolves and authorizes the entire subtree inside the same transaction.
// Include individual associations: two different subtrees may have identical counts.
export function collectionDeletionPreview(db: DatabaseSync, kind: CollectionKind, id: number, ids: number[]) {
  const album = kind === 'album';
  const input = JSON.stringify(ids);
  const digest = createHash('sha256').update(JSON.stringify([kind, id]));
  const nodes = db.prepare(album
    ? 'SELECT id, name AS title, parent_id, description, cover_media_id, updated_at FROM albums WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id'
    : 'SELECT id, path AS title, color FROM tags WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id');
  let title = '';
  for (const row of nodes.iterate(input)) {
    if (toNumber(row.id) === id) title = String(row.title);
    digest.update(JSON.stringify(row));
  }

  const links = db.prepare(album
    ? 'SELECT album_id, media_id, added_at FROM album_media WHERE album_id IN (SELECT value FROM json_each(?)) ORDER BY album_id, media_id'
    : 'SELECT tag_id, media_id FROM media_tags WHERE tag_id IN (SELECT value FROM json_each(?)) ORDER BY tag_id, media_id');
  const mediaIds = new Set<number>();
  for (const row of links.iterate(input)) {
    mediaIds.add(toNumber(row.media_id));
    digest.update(JSON.stringify(row));
  }

  let shareCount = 0;
  if (album) {
    const shares = db.prepare('SELECT id, album_id, created_at FROM shares WHERE album_id IN (SELECT value FROM json_each(?)) ORDER BY id');
    for (const row of shares.iterate(input)) {
      shareCount++;
      digest.update(JSON.stringify(row));
    }
  }
  const preview = { id, title, childCount: ids.length - 1, mediaCount: mediaIds.size, shareCount, version: digest.digest('hex') };
  return { preview, mediaIds };
}

export function deletionMediaIds(db: DatabaseSync, kind: CollectionKind, id: number, ids: number[],
  expectedVersion: string | undefined, reply: FastifyReply) {
  // Legacy clients send no version. An empty or malformed version must never take this path.
  if (expectedVersion === undefined) {
    const sql = kind === 'album'
      ? 'SELECT DISTINCT media_id FROM album_media WHERE album_id IN (SELECT value FROM json_each(?))'
      : 'SELECT DISTINCT media_id FROM media_tags WHERE tag_id IN (SELECT value FROM json_each(?))';
    return db.prepare(sql).all(JSON.stringify(ids)).map(r => toNumber(r.media_id));
  }
  const { preview, mediaIds } = collectionDeletionPreview(db, kind, id, ids);
  if (expectedVersion !== preview.version) {
    reply.code(409).send({ error: '删除范围已变化，请刷新后重新确认' });
    return null;
  }
  return [...mediaIds];
}
