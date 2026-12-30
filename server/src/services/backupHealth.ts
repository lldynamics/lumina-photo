import { stat, statfs } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { AppConfig } from '../config.js';
import { aggregateHealth } from '../db/backupHealth.mjs';
import type { BackupHealth } from '../types.js';
import { latestAutoBackupMtimeMs } from './backupService.js';
import { DISK_RESERVE } from './diskSpace.js';
import { snapshotInProgress } from './dbSnapshotService.js';

type Stats = Pick<BackupHealth, 'originals' | 'receipts'>;
const pending = new WeakMap<DatabaseSync, Promise<Stats>>();
const key = 'snapshot_rehearsal_v1';

function catalogStats(db: DatabaseSync): Promise<Stats> {
  const active = pending.get(db);
  if (active) return active;
  const cutoff = Date.now() - 90 * 86400_000;
  const healthDatabase = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (!healthDatabase) return Promise.resolve(aggregateHealth(db, cutoff));
  const result = new Promise<Stats>((resolve, reject) => {
    const worker = new Worker(new URL('../db/backupHealth.mjs', import.meta.url), { workerData: { healthDatabase, cutoff } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('未获取到备份统计')));
  }).finally(() => pending.delete(db));
  pending.set(db, result);
  return result;
}

async function volume(dir: string) {
  try {
    const [info, fs] = await Promise.all([stat(dir), statfs(dir)]);
    return { dev: info.dev, free: fs.bsize > 0 ? fs.bavail * fs.bsize : null };
  } catch { return null; }
}

export function recordRehearsal(db: DatabaseSync, revision: string, ok: boolean) {
  const at = new Date().toISOString();
  db.prepare(
    'INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',
  ).run(key, JSON.stringify({ at, revision, ok }), at);
}

function lastRehearsal(db: DatabaseSync): BackupHealth['rehearsal'] {
  const value = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key)?.value;
  if (typeof value !== 'string') return null;
  try {
    const { at, revision, ok } = JSON.parse(value);
    if (typeof at === 'string' && Number.isFinite(Date.parse(at)) && typeof ok === 'boolean' &&
        typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)) return { at, revision, ok };
  } catch { return null; }
  return null;
}

export async function backupHealth(cfg: AppConfig, db: DatabaseSync, schedule: BackupHealth['schedule']): Promise<BackupHealth> {
  const [stats, data, backup, last] = await Promise.all([
    catalogStats(db), volume(cfg.dataDir), volume(cfg.backupsDir), latestAutoBackupMtimeMs(cfg.backupsDir),
  ]);
  const dataFree = data?.free ?? null;
  const backupFree = backup?.free ?? null;
  return {
    ...stats, schedule, running: snapshotInProgress(cfg),
    storage: { dataFree, backupFree, sameVolume: data && backup ? data.dev === backup.dev : null,
      low: [dataFree, backupFree].some(n => n !== null && n < 2 * DISK_RESERVE) },
    metadata: { intervalHours: cfg.autoBackupIntervalHours, lastAutomaticAt: last === null ? null : new Date(last).toISOString() },
    rehearsal: lastRehearsal(db),
  };
}
