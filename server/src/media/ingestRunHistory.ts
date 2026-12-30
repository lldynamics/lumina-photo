import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import type { IngestRunLogItem } from '../types.js';

export class IngestRunHistory {
  constructor(private readonly db: DatabaseSync) {}

  getRecentRuns(watcherId: number, limit = 10): IngestRunLogItem[] {
    const rows = this.db
      .prepare(
        `
        SELECT id, watcher_id, ran_at, status, imported_count, duplicate_count,
               trashed_duplicate_count, error_count, imported_bytes, error_message
        FROM ingest_runs
        WHERE watcher_id = ?
        ORDER BY id DESC
        LIMIT ?
        `,
      )
      .all(watcherId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: toNumber(r.id),
      watcherId: toNumber(r.watcher_id),
      ranAt: String(r.ran_at),
      status: String(r.status),
      importedCount: toNumber(r.imported_count),
      duplicateCount: toNumber(r.duplicate_count),
      trashedDuplicateCount: toNumber(r.trashed_duplicate_count),
      errorCount: toNumber(r.error_count),
      importedBytes: toNumber(r.imported_bytes),
      errorMessage: r.error_message == null ? null : String(r.error_message),
    }));
  }

  recordRunLog(
    watcherId: number,
    entry: {
      ranAt: string;
      status: string;
      importedCount: number;
      duplicateCount: number;
      trashedDuplicateCount: number;
      errorCount: number;
      importedBytes: number;
      errorMessage: string | null;
    },
  ): void {
    this.db
      .prepare(
        `
        INSERT INTO ingest_runs (
          watcher_id, ran_at, status, imported_count, duplicate_count,
          trashed_duplicate_count, error_count, imported_bytes, error_message
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        watcherId,
        entry.ranAt,
        entry.status,
        entry.importedCount,
        entry.duplicateCount,
        entry.trashedDuplicateCount,
        entry.errorCount,
        entry.importedBytes,
        entry.errorMessage,
      );
    this.db
      .prepare(
        `
        DELETE FROM ingest_runs
        WHERE watcher_id = ?
          AND id NOT IN (
            SELECT id FROM ingest_runs WHERE watcher_id = ? ORDER BY id DESC LIMIT 30
          )
        `,
      )
      .run(watcherId, watcherId);
  }

  getRecentRunsByWatchers(limitPerWatcher = 10): Map<number, IngestRunLogItem[]> {
    const rows = this.db
      .prepare(
        `
        SELECT id, watcher_id, ran_at, status, imported_count, duplicate_count,
               trashed_duplicate_count, error_count, imported_bytes, error_message
        FROM (
          SELECT id, watcher_id, ran_at, status, imported_count, duplicate_count,
                 trashed_duplicate_count, error_count, imported_bytes, error_message,
                 ROW_NUMBER() OVER (PARTITION BY watcher_id ORDER BY id DESC) AS rn
          FROM ingest_runs
        )
        WHERE rn <= ?
        ORDER BY watcher_id ASC, id DESC
        `,
      )
      .all(limitPerWatcher) as Array<Record<string, unknown>>;
    const byWatcher = new Map<number, IngestRunLogItem[]>();
    for (const r of rows) {
      const wid = toNumber(r.watcher_id);
      const list = byWatcher.get(wid) ?? [];
      list.push({
        id: toNumber(r.id),
        watcherId: wid,
        ranAt: String(r.ran_at),
        status: String(r.status),
        importedCount: toNumber(r.imported_count),
        duplicateCount: toNumber(r.duplicate_count),
        trashedDuplicateCount: toNumber(r.trashed_duplicate_count),
        errorCount: toNumber(r.error_count),
        importedBytes: toNumber(r.imported_bytes),
        errorMessage: r.error_message == null ? null : String(r.error_message),
      });
      byWatcher.set(wid, list);
    }
    return byWatcher;
  }

  getKeptDuplicateCounts(): Map<number, number> {
    const rows = this.db
      .prepare('SELECT watcher_id, COUNT(*) AS cnt FROM ingest_kept_duplicates GROUP BY watcher_id')
      .all() as Array<{ watcher_id: number | bigint; cnt: number | bigint }>;
    const map = new Map<number, number>();
    for (const r of rows) map.set(toNumber(r.watcher_id), toNumber(r.cnt));
    return map;
  }

  getKeptDuplicateCount(watcherId: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM ingest_kept_duplicates WHERE watcher_id = ?')
      .get(watcherId) as { cnt?: number | bigint } | undefined;
    return toNumber(row?.cnt);
  }
}
