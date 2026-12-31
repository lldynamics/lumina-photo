import { debugFallback } from '../services/logger.js';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { bumpSearchRevision } from './catalogRevisions.js';
import { isDatabaseBusy, toNumber, withTransactionWhenReady } from './connection.js';

export const searchColumns = [
  'filename', 'folder_path', 'camera_model', 'lens_model', 'location_name', 'notes', 'tags_text',
] as const;

// Shared by schema rebuilds and incremental updates. The caller may append a WHERE clause.
export const insertMediaFtsSql = `
INSERT INTO media_fts (
  rowid, media_id, filename, folder_path, camera_model, lens_model, location_name, notes, tags_text
)
SELECT
  m.id, m.id,
  COALESCE(m.filename, ''),
  COALESCE(m.folder_path, ''),
  COALESCE(m.camera_model, ''),
  COALESCE(m.lens_model, ''),
  COALESCE(m.location_name, ''),
  COALESCE(m.notes, ''),
  TRIM(
    COALESCE(
      (
        SELECT GROUP_CONCAT(t.path, ' ')
        FROM media_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.media_id = m.id AND t.space = 'shared'
      ),
      ''
    ) || ' ' ||
    COALESCE(
      REPLACE(
        (
          SELECT GROUP_CONCAT(DISTINCT p.name)
          FROM media_faces mf
          JOIN people p ON p.id = mf.person_id
          WHERE mf.media_id = m.id AND p.name IS NOT NULL AND TRIM(p.name) != ''
        ),
        ',',
        ' '
      ),
      ''
    ) || ' ' ||
    COALESCE(
      (SELECT ocr_text FROM media_ai_state ai WHERE ai.media_id = m.id),
      ''
    )
  )
FROM media m
`;

// Fixed ideograph + Kana/Hangul ranges keep the persisted index consistent across Node/Unicode upgrades.
const cjkSingle = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2ffff}\u{30000}-\u{3ffff}\u3040-\u30ff\uac00-\ud7af]$/u;
const wordChar = /^[\p{L}\p{N}]$/u;
const SHORT_SEARCH_VERSION = '2';
const shortFields = searchColumns.join(', ');
const batchSize = 512;

function foldAsciiCodePoint(ch: string): number {
  const cp = ch.codePointAt(0)!;
  return cp >= 65 && cp <= 90 ? cp + 32 : cp;
}

export function shortSearchToken(term: string): string | null {
  // ASCII hex encoding makes the FTS tokens independent of Unicode case-folding and token boundaries.
  const chars = [...term];
  if (chars.length === 1 && cjkSingle.test(chars[0])) {
    return foldAsciiCodePoint(chars[0]).toString(16);
  }
  if (chars.length === 2 && chars.every(char => wordChar.test(char))) {
    return `${foldAsciiCodePoint(chars[0]).toString(16)}x${foldAsciiCodePoint(chars[1]).toString(16)}`;
  }
  return null;
}

function shortDocument(row: Record<string, unknown>): string {
  const terms = new Set<string>();
  for (const column of searchColumns) {
    let previous = '';
    for (const char of String(row[column] ?? '')) {
      if (!wordChar.test(char)) {
        previous = '';
        continue;
      }
      const token = foldAsciiCodePoint(char).toString(16);
      if (cjkSingle.test(char)) {
        terms.add(token);
      }
      if (previous) terms.add(previous + 'x' + token);
      previous = token;
    }
  }
  return [...terms].join(' ');
}

export function initShortSearchIndex(db: DatabaseSync): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS media_fts_short
      USING fts5(tokens, tokenize = 'ascii', detail = 'none', columnsize = 0);
    CREATE TABLE IF NOT EXISTS media_fts_short_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      cursor INTEGER,
      ready INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO media_fts_short_state (id) VALUES (1);
    CREATE TRIGGER IF NOT EXISTS lumina_remove_short_search AFTER DELETE ON media BEGIN
      DELETE FROM media_fts_short WHERE rowid = OLD.id;
    END;
  `);
  try {
    const verRow = db
      .prepare("SELECT value FROM app_settings WHERE key = 'short_search_version'")
      .get() as { value: string } | undefined;
    if (verRow?.value !== SHORT_SEARCH_VERSION) {
      resetShortSearchIndex(db);
      db.prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('short_search_version', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(SHORT_SEARCH_VERSION, new Date().toISOString());
    }
  } catch {
    // ignore if app_settings does not exist in minimal synthetic tests
    debugFallback('mediaFts.loadShortSearchVersion');
  }
}

export function resetShortSearchIndex(db: DatabaseSync): void {
  db.exec('DELETE FROM media_fts_short; UPDATE media_fts_short_state SET cursor = NULL, ready = 0 WHERE id = 1');
}

function shortSearchState(db: DatabaseSync) {
  const read = db.prepare('SELECT cursor, ready FROM media_fts_short_state WHERE id = 1');
  read.setReadBigInts(true);
  return read.get() as { cursor: bigint | null; ready: bigint };
}

export function shortSearchReady(db: DatabaseSync): boolean {
  return toNumber(shortSearchState(db).ready) === 1;
}

function writeShortRows(db: DatabaseSync, rows: Record<string, unknown>[]): void {
  const insert = db.prepare('INSERT INTO media_fts_short (rowid, tokens) VALUES (?, ?)');
  for (const row of rows) {
    const terms = shortDocument(row);
    if (terms) insert.run(row.rowid as number | bigint, terms);
  }
}

function syncShortRows(db: DatabaseSync, ids: readonly number[]): void {
  const { ready, cursor } = shortSearchState(db);
  // Unvisited rows are indexed by the backfill with the latest authoritative text.
  const indexed = ready === 1n ? ids : ids.filter(id => cursor !== null && BigInt(id) <= cursor);
  if (indexed.length === 0) return;
  const ph = indexed.map(() => '?').join(',');
  db.prepare(`DELETE FROM media_fts_short WHERE rowid IN (${ph})`).run(...indexed);
  const rows = db.prepare(`SELECT rowid, ${shortFields} FROM media_fts WHERE rowid IN (${ph})`).all(...indexed);
  writeShortRows(db, rows);
}

export async function backfillShortSearchIndex(db: DatabaseSync, signal?: AbortSignal, waitForSpace?: () => Promise<boolean>): Promise<void> {
  let retryMs = 250;
  while (!signal?.aborted) {
    await setImmediate();
    if (signal?.aborted) return;
    try {
      if (shortSearchReady(db)) return;
      if (waitForSpace && !await waitForSpace()) return;
      if (await backfillShortBatch(db, signal)) return;
      retryMs = 250;
    } catch (error) {
      if (signal?.aborted) return;
      if (!isDatabaseBusy(error)) throw error;
      // A batch and its checkpoint commit together. Retry from that checkpoint
      // even if the scanner held a write lock longer than the normal timeout.
      await delay(retryMs, undefined, { signal }).catch(err => { if (!signal?.aborted) throw err; });
      retryMs = Math.min(30_000, retryMs * 2);
    }
  }
}

function backfillShortBatch(db: DatabaseSync, signal?: AbortSignal) {
  return withTransactionWhenReady(db, () => {
    if (signal?.aborted) return true;
    const { cursor } = shortSearchState(db);
    const read = db.prepare(`SELECT rowid, ${shortFields} FROM media_fts
      ${cursor === null ? '' : 'WHERE rowid > ?'} ORDER BY rowid LIMIT ?`);
    read.setReadBigInts(true);
    const rows = cursor === null ? read.all(batchSize) : read.all(cursor, batchSize);
    writeShortRows(db, rows);
    const complete = rows.length < batchSize;
    const last = rows.at(-1)?.rowid as bigint | undefined;
    db.prepare('UPDATE media_fts_short_state SET cursor = ?, ready = ? WHERE id = 1')
      .run(last ?? cursor, Number(complete));
    return complete;
  }, { signal });
}

export function syncMediaFtsBatch(db: DatabaseSync, mediaIds: number[]): void {
  const unique = [...new Set(mediaIds.filter(id => Number.isSafeInteger(id) && id > 0))];
  if (unique.length === 0) return;
  // A savepoint also works when the caller already owns the media write transaction.
  db.exec('SAVEPOINT lumina_sync_search');
  try {
    const chunk = 400;
    for (let i = 0; i < unique.length; i += chunk) {
      const ids = unique.slice(i, i + chunk);
      const ph = ids.map(() => '?').join(',');
      db.prepare(`DELETE FROM media_fts WHERE rowid IN (${ph})`).run(...ids);
      db.prepare(`${insertMediaFtsSql} WHERE m.id IN (${ph})`).run(...ids);
      syncShortRows(db, ids);
    }
    bumpSearchRevision(db);
    db.exec('RELEASE lumina_sync_search');
  } catch (error) {
    try {
      db.exec('ROLLBACK TO lumina_sync_search; RELEASE lumina_sync_search');
    } catch {
      // preserve original error
      debugFallback('mediaFts.rollbackSync');
    }
    throw error;
  }
}

export function syncMediaFts(db: DatabaseSync, mediaId: number): void {
  syncMediaFtsBatch(db, [mediaId]);
}
