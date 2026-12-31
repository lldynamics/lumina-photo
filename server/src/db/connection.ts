import { debugFallback } from '../services/logger.js';
import { timed } from '../services/performanceMonitor.js';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { isMainThread } from 'node:worker_threads';
import { isCaseInsensitiveDirectory, isPathCoveredByRule } from '../media/folderPrivacy.js';
import { filesystemCaseFold, privacyCaseFold, privacyExactPath, replaceFolderPrefix } from './privacyCaseFold.js';

let sqliteSupportVerified = false;

export function assertSqliteFts5(): void {
  if (sqliteSupportVerified) return;
  const probe = new DatabaseSync(':memory:');
  try {
    probe.exec('CREATE VIRTUAL TABLE runtime_fts_check USING fts5(content)');
    sqliteSupportVerified = true;
  } catch (error) {
    throw new Error('当前 Node.js 缺少 SQLite FTS5。请使用 Node.js 22.16+（22.x）或 24+。', { cause: error });
  } finally {
    probe.close();
  }
}

export function openDatabase(dbPath: string): DatabaseSync {
  assertSqliteFts5();
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  return connect(dbPath, false);
}

export function openCatalogReader(dbPath: string): DatabaseSync {
  return connect(dbPath, true);
}

const pathFunctions = new WeakSet<DatabaseSync>();
export function registerPathFunctions(db: DatabaseSync): void {
  if (pathFunctions.has(db)) return;
  db.function('lumina_replace_folder_prefix', { deterministic: true }, (value, target, source) =>
    typeof value === 'string' && typeof target === 'string' && typeof source === 'string'
      ? replaceFolderPrefix(value, target, source) : null,
  );
  db.function('lumina_privacy_fold', { deterministic: true }, (value) =>
    typeof value === 'string' ? privacyCaseFold(value) : null,
  );
  db.function('lumina_path_fold', { deterministic: true }, (value) =>
    typeof value === 'string' ? filesystemCaseFold(value) : null,
  );
  db.function('lumina_privacy_exact', { deterministic: true }, (value) =>
    typeof value === 'string' ? privacyExactPath(value) : null,
  );
  // The SQL caller has already matched library IDs. Use the same volume
  // rules as foreground privacy checks, including canonical spellings.
  db.function('lumina_tag_folder_match', (root, folder, rule) => {
    if (typeof root !== 'string' || typeof folder !== 'string' || typeof rule !== 'string') return 1;
    return Number(isPathCoveredByRule(0, folder, {
      libraryId: 0, folderPath: rule, caseInsensitive: isCaseInsensitiveDirectory(root),
    }));
  });
  pathFunctions.add(db);
}

function connect(dbPath: string, readOnly: boolean): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly });
  registerPathFunctions(db);
  // Keep the main connection's file mapping comparable to its page cache.
  // Schema checks can otherwise fault hundreds of MiB into RSS on startup.
  // The background reader only streams results and needs no mapping.
  try {
    // Opening the WAL can itself contend with another reader recovering it.
    db.exec(`
      PRAGMA busy_timeout = 5000;
      ${readOnly ? 'PRAGMA query_only = ON;' : 'PRAGMA journal_mode = WAL;'}
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = ${readOnly ? -2048 : -32000};
      PRAGMA mmap_size = ${readOnly ? 0 : 32 * 1024 * 1024};
    `);
    // Keep WAL recovery tolerant of startup contention. Once connected the
    // HTTP loop must never spend five seconds in a synchronous SQLite wait.
    if (isMainThread) db.exec('PRAGMA busy_timeout = 250');
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  return timed('transaction', () => runTransaction(db, fn));
}

export function isDatabaseBusy(error: unknown): boolean {
  const { errcode, code } = (error ?? {}) as { errcode?: number; code?: string };
  // Extended SQLite result codes retain the primary error in the low byte.
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' ||
    (typeof errcode === 'number' && ((errcode & 255) === 5 || (errcode & 255) === 6));
}

/** Retry only BEGIN IMMEDIATE. A callback, including one that throws BUSY,
 * is entered at most once. Never yield while owning the write transaction
 * or changing the shared connection's timeout. */
export async function withTransactionWhenReady<T>(
  db: DatabaseSync, fn: () => T, options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const end = performance.now() + (options.timeoutMs ?? 2000);
  const timeout = toNumber(db.prepare('PRAGMA busy_timeout').get()?.timeout);
  let backoff = 10;
  for (;;) {
    options.signal?.throwIfAborted();
    let entered = false;
    try {
      db.exec('PRAGMA busy_timeout = 0');
      try {
        return withTransaction(db, () => {
          entered = true;
          const result = fn();
          if (typeof (result as { then?: unknown } | null)?.then === 'function') {
            throw new TypeError('数据库事务回调必须同步执行');
          }
          return result;
        });
      } finally {
        db.exec(`PRAGMA busy_timeout = ${timeout}`);
      }
    } catch (error) {
      const remaining = end - performance.now();
      if (entered || !isDatabaseBusy(error) || remaining <= 0) throw error;
      await delay(Math.min(backoff, remaining), undefined, { signal: options.signal });
      backoff = Math.min(backoff * 2, 100);
    }
  }
}

function runTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
      debugFallback('connection.rollback');
    }
    throw err;
  }
}

export function toNumber(v: unknown, fallback = 0): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v.length > 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}
