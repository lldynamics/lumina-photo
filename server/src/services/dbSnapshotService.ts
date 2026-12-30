import { debugFallback } from './logger.js';
import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { backup, type DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { AppConfig } from '../config.js';
import {
  imageIdentity,
  readSnapshotManifest,
  syncSnapshotPath,
  writeManifest,
} from '../db/snapshotFormat.mjs';
import { toNumber } from '../db/connection.js';
import { diskSpace, DISK_MESSAGE, DISK_RESERVE, requireFreeSpace } from './diskSpace.js';
import type { DbSnapshotItem } from '../types.js';

export const SAFE_SNAPSHOT_NAME_RE = /^snapshot-[A-Za-z0-9._-]{1,80}$/;

const activeSnapshots = new Set<string>();

export function snapshotInProgress(cfg: AppConfig) {
  return activeSnapshots.has(path.resolve(cfg.dbPath));
}

type Verification = Pick<DbSnapshotItem, 'schemaVersion' | 'counts' | 'sizeBytes' | 'sha256'> & { fingerprint?: string };

function snapshotWorker(workerData: { source?: string; directory?: string; destination?: string }) {
  return new Promise<Verification>((resolve, reject) => {
    const worker = new Worker(new URL('../db/snapshotWorker.mjs', import.meta.url), {
      workerData,
    });
    let verification: Verification | undefined;
    let failure: Error | undefined;
    worker.once('message', (result: Verification) => { verification = result; });
    worker.once('error', (error) => { failure = error; });
    worker.once('exit', code => {
      if (failure || code !== 0 || !verification) reject(failure ?? new Error('数据库快照未完成'));
      else resolve(verification);
    });
  });
}

export function getSnapshotsDir(cfg: AppConfig): string {
  return path.join(cfg.backupsDir, 'db-snapshots');
}

function sanitizeLabel(label?: string): string {
  if (!label) return '';
  const cleaned = label.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return cleaned ? `-${cleaned}` : '';
}

async function exclusive<T>(cfg: AppConfig, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(cfg.dbPath);
  if (activeSnapshots.has(key)) throw Object.assign(new Error('正在处理完整快照，请稍后重试'), { statusCode: 409 });
  activeSnapshots.add(key);
  try { return await task(); } finally { activeSnapshots.delete(key); }
}

export function createDatabaseSnapshot(
  cfg: AppConfig,
  db: DatabaseSync,
  opts: { label?: string; automatic?: boolean } = {},
): Promise<DbSnapshotItem> {
  return exclusive(cfg, () => writeSnapshot(cfg, db, opts));
}

async function writeSnapshot(cfg: AppConfig, db: DatabaseSync, opts: { label?: string; automatic?: boolean }): Promise<DbSnapshotItem> {
  if ((await diskSpace(cfg).check(true)) === 'blocked') {
    throw Object.assign(new Error(DISK_MESSAGE), { statusCode: 507 });
  }
  const main = db.prepare('PRAGMA database_list').all().find((r) => r.name === 'main') as { file?: string } | undefined;
  const pageCount = toNumber((db.prepare('PRAGMA page_count').get() as { page_count?: number | bigint } | undefined)?.page_count);
  const pageSize = toNumber((db.prepare('PRAGMA page_size').get() as { page_size?: number | bigint } | undefined)?.page_size);
  const estimatedBytes = Math.max(pageCount * pageSize, 1024 * 1024);

  const rootDir = getSnapshotsDir(cfg);
  await fsPromises.mkdir(rootDir, { recursive: true, mode: 0o700 });
  const statfs = await fsPromises.statfs(rootDir, { bigint: true }).catch(() => null);
  if (statfs && statfs.bavail * statfs.bsize < BigInt(estimatedBytes) + BigInt(DISK_RESERVE)) {
    throw Object.assign(new Error('备份卷可用空间不足，无法创建完整数据库快照'), { statusCode: 507 });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tag = opts.automatic ? '-auto' : sanitizeLabel(opts.label);
  const name = `snapshot-${stamp}-${crypto.randomBytes(6).toString('hex')}${tag}`;
  const targetDir = path.join(rootDir, name);
  const stageDir = path.join(rootDir, `.${name}.${crypto.randomUUID()}.tmp`);
  await fsPromises.mkdir(stageDir, { recursive: true, mode: 0o700 });

  const dbFile = path.join(stageDir, 'lumina.db');
  try {
    // An in-memory connection cannot be reopened in another thread.
    if (!main?.file) await backup(db, dbFile, { rate: 128 });
    const { fingerprint, ...result } = await snapshotWorker({ source: main?.file, destination: dbFile });
    if (!fingerprint) throw new Error('无法确认快照身份');
    await writeManifest(stageDir, {
      name, ...result, appVersion: cfg.version, automatic: Boolean(opts.automatic),
      sourcePath: main?.file ? path.basename(main.file) : ':memory:',
    });
    const { version } = await readSnapshotManifest(stageDir);
    const expected = revisionFor(version, fingerprint);
    await fsPromises.rename(stageDir, targetDir);
    await syncSnapshotPath(rootDir, true);
    const item = await readItem(cfg, name);
    if (item.revision !== expected || item.sha256 !== result.sha256) throw new Error('发布快照后文件发生变化');
    return markChecked(cfg, item, true);
  } catch (err) {
    await fsPromises.rm(stageDir, { recursive: true, force: true }).catch(() => debugFallback('dbSnapshotService.removeStage'));
    throw err;
  }
}

// Creation-time manifest flags are historical. A result is reusable only for
// the exact files checked by this process, including nanosecond change times.
type Check = Pick<DbSnapshotItem, 'revision' | 'checkedAt' | 'verified' | 'status' | 'schemaVersion'>;

function revisionFor(version: string, fingerprint: string) {
  return crypto.createHash('sha256').update(version).update(fingerprint).digest('hex');
}
const checks = new WeakMap<AppConfig, Map<string, Check>>();

function markChecked(cfg: AppConfig, item: DbSnapshotItem, verified: boolean): DbSnapshotItem {
  const cache = checks.get(cfg) ?? new Map<string, Check>();
  const result: Check = { revision: item.revision, schemaVersion: item.schemaVersion, checkedAt: new Date().toISOString(), verified, status: verified ? 'verified' : 'invalid' };
  cache.set(item.name, result);
  checks.set(cfg, cache);
  return { ...item, ...result };
}

function snapshotDirectory(cfg: AppConfig, name: string) {
  if (!SAFE_SNAPSHOT_NAME_RE.test(name)) throw Object.assign(new Error('无效的快照名称'), { statusCode: 400 });
  return path.join(getSnapshotsDir(cfg), name);
}

async function readItem(cfg: AppConfig, name: string): Promise<DbSnapshotItem> {
  const directory = snapshotDirectory(cfg, name);
  const item: DbSnapshotItem = {
    name, createdAt: '', sizeBytes: 0, sha256: '', schemaVersion: 0, appVersion: '', automatic: false,
    verified: false, status: 'invalid', sourcePath: '', counts: {},
  };
  try {
    const { image, manifest, version } = await readSnapshotManifest(directory);
    if (manifest.format === 1) {
      // The original CLI recorded counts and a digest, but no date, schema
      // version, automatic flag or file name. Never infer rotation eligibility.
      item.legacyCLI = true;
      item.sha256 = manifest.sha256;
      item.counts = manifest.counts;
      item.sizeBytes = (await fsPromises.lstat(image)).size;
    } else {
      if (manifest.name !== name) return item;
      const { createdAt, sizeBytes, sha256, schemaVersion, appVersion, automatic, sourcePath, counts } = manifest;
      Object.assign(item, { createdAt, sizeBytes, sha256, schemaVersion, appVersion, automatic, sourcePath, counts });
    }
    item.revision = revisionFor(version, await imageIdentity(image, item.sizeBytes));
    item.status = 'unchecked';
    const cached = checks.get(cfg)?.get(name);
    if (cached?.revision === item.revision) Object.assign(item, cached);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') item.status = 'missing';
    checks.get(cfg)?.delete(name);
  }
  return item;
}

export async function listDatabaseSnapshots(cfg: AppConfig): Promise<DbSnapshotItem[]> {
  const entries = await fsPromises.readdir(getSnapshotsDir(cfg), { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const items: DbSnapshotItem[] = [];
  for (const ent of entries) {
    if (ent.isDirectory() && SAFE_SNAPSHOT_NAME_RE.test(ent.name)) items.push(await readItem(cfg, ent.name));
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
}

async function checkItem(cfg: AppConfig, item: DbSnapshotItem, destination?: string) {
  if (!item.revision) return item;
  let result: Verification;
  try {
    result = await snapshotWorker({ directory: snapshotDirectory(cfg, item.name), destination });
  } catch (err) {
    if (destination) throw err; // A failed copy (e.g. ENOSPC) does not prove source damage.
    return markChecked(cfg, item, false);
  }
  const fresh = await readItem(cfg, item.name);
  return fresh.revision === item.revision ? markChecked(cfg, { ...fresh, schemaVersion: result.schemaVersion }, true) : fresh;
}

export function verifyDatabaseSnapshots(cfg: AppConfig, automaticOnly = false) {
  return exclusive(cfg, async () => {
    const items = await listDatabaseSnapshots(cfg);
    for (const item of items) {
      if (!automaticOnly || item.automatic) await checkItem(cfg, item);
    }
    return listDatabaseSnapshots(cfg);
  });
}

function changed() {
  return Object.assign(new Error('快照内容已变更，请刷新并重新确认'), { statusCode: 409 });
}

async function removeReviewed(cfg: AppConfig, name: string, revision: string, assertAllowed?: () => void) {
  const targetDir = snapshotDirectory(cfg, name);
  const st = await fsPromises.lstat(targetDir).catch(() => null);
  if (!st?.isDirectory()) return false;
  const files = (await fsPromises.readdir(targetDir)).sort();
  const current = await readItem(cfg, name);
  const pair = current.legacyCLI ? ['snapshot.sqlite', 'snapshot.json'] : ['lumina.db', 'manifest.json'];
  if (files.length !== 2 || !pair.every(file => files.includes(file)) || !revision || current.revision !== revision) throw changed();
  assertAllowed?.();
  for (const file of pair) await fsPromises.unlink(path.join(targetDir, file));
  await fsPromises.rmdir(targetDir);
  checks.get(cfg)?.delete(name);
  return true;
}

export function deleteDatabaseSnapshot(cfg: AppConfig, name: string, revision: string, assertAllowed?: () => void) {
  return exclusive(cfg, () => removeReviewed(cfg, name, revision, assertAllowed));
}

export function pruneAutoDatabaseSnapshots(cfg: AppConfig, keep: number): Promise<number> {
  return exclusive(cfg, async () => {
    if (!Number.isSafeInteger(keep) || keep < 1) return 0;
    const verified: DbSnapshotItem[] = [];
    const candidates = (await listDatabaseSnapshots(cfg)).filter(item =>
      item.automatic && item.name.endsWith('-auto') && item.revision,
    );
    if (candidates.length <= keep) return 0;
    for (const item of candidates) {
      const checked = await checkItem(cfg, item);
      if (checked.verified) verified.push(checked);
    }
    let removed = 0;
    for (const old of verified.slice(keep)) {
      // Never count missing, damaged or changed replacements towards retention.
      for (const replacement of verified.slice(0, keep)) {
        if ((await readItem(cfg, replacement.name)).revision !== replacement.revision) return removed;
      }
      if (old.revision && await removeReviewed(cfg, old.name, old.revision)) removed++;
    }
    return removed;
  });
}

export function rehearseDatabaseRestore(cfg: AppConfig, name: string, revision: string) {
  return exclusive(cfg, async () => {
    const item = await readItem(cfg, name);
    if (!item.revision || item.revision !== revision) throw changed();
    const root = getSnapshotsDir(cfg);
    await requireFreeSpace(root, item.sizeBytes);
    const temp = await fsPromises.mkdtemp(path.join(root, '.restore-check-'));
    try {
      const result = await checkItem(cfg, item, path.join(temp, 'data'));
      if (!result.verified || result.revision !== revision) throw changed();
      return result;
    } finally {
      await fsPromises.rm(temp, { recursive: true, force: true });
    }
  });
}
