import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { privacyCaseFold } from './privacyCaseFold.js';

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
  const db = new DatabaseSync(dbPath);
  db.function('lumina_privacy_fold', { deterministic: true }, (value) =>
    typeof value === 'string' ? privacyCaseFold(value) : null,
  );
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -32000;
    PRAGMA mmap_size = 268435456;
  `);
  return db;
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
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
