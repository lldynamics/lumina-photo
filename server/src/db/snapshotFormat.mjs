// One on-disk contract for the worker, the server and the standalone recovery CLI.
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const oldCLI = ['media', 'users', 'family_albums', 'family_items', 'family_events', 'family_projects',
  'family_votes', 'mobile_state', 'transfer_history', 'ingest_watchers'];
const oldWeb = ['libraries', 'media', 'albums', 'users', 'family_albums', 'shares'];
const tables = [...new Set([...oldWeb, ...oldCLI])];

function validate(condition, message) {
  if (!condition) throw new Error('备份校验失败，' + message);
}

const nonNegative = value => Number.isSafeInteger(value) && value >= 0;
const stat = file => lstat(file, { bigint: true }).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const identity = info => [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':');

// A successful SQLite check does not imply that a just-written image and its
// directory entries are durable. Flush both before allowing an older copy to go.
export async function syncSnapshotPath(file, directory = false) {
  if (directory && process.platform === 'win32') return;
  const handle = await open(file, directory ? 'r' : 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function readSnapshotManifest(directory) {
  validate((await stat(directory))?.isDirectory(), '快照目录不存在或为链接');
  const current = join(directory, 'manifest.json');
  const legacy = join(directory, 'snapshot.json');
  const [web, cli] = await Promise.all([stat(current), stat(legacy)]);
  if (!web && !cli) throw Object.assign(new Error('备份校验失败，缺少清单'), { code: 'ENOENT' });
  validate(!web || !cli, '清单重复');
  const info = web ?? cli;
  validate(info.isFile() && info.size > 0 && info.size <= 65536, '清单文件无效');
  const raw = await readFile(web ? current : legacy, 'utf8');
  const manifest = JSON.parse(raw);
  const format = manifest?.format;
  validate(web ? format === undefined || format === 2 : format === 1, '不支持的备份格式');
  validate(typeof manifest?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(manifest.sha256), 'SHA-256 无效');
  const required = web ? (format === 2 ? tables : oldWeb) : oldCLI;
  const counts = manifest.counts;
  validate(counts && typeof counts === 'object' && !Array.isArray(counts) &&
    required.every(key => nonNegative(counts[key])) &&
    Object.keys(counts).every(key => tables.includes(key) && nonNegative(counts[key])), '清单记录数无效');
  if (web) {
    validate(typeof manifest.name === 'string' && manifest.name.length > 0 && manifest.name.length <= 255 &&
      typeof manifest.createdAt === 'string' && Number.isFinite(Date.parse(manifest.createdAt)) &&
      new Date(manifest.createdAt).toISOString() === manifest.createdAt &&
      nonNegative(manifest.sizeBytes) && manifest.sizeBytes > 0 && nonNegative(manifest.schemaVersion) &&
      typeof manifest.automatic === 'boolean' && typeof manifest.appVersion === 'string' &&
      typeof manifest.sourcePath === 'string', '清单字段无效');
  }
  return {
    manifest,
    image: join(directory, web ? 'lumina.db' : 'snapshot.sqlite'),
    version: createHash('sha256').update(identity(info)).update(raw).digest('hex'),
  };
}

export async function imageIdentity(file, expectedSize) {
  const info = await lstat(file, { bigint: true });
  validate(info.isFile() && info.size > 0 && (expectedSize === undefined || Number(info.size) === expectedSize), '数据库文件或大小异常');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    validate(!await stat(file + suffix), '快照目录存在额外的 SQLite 日志，请保留并检查原目录');
  }
  return identity(info);
}

export function copyDatabase(source, destination) {
  const live = new DatabaseSync(source, { readOnly: true });
  try {
    live.exec('PRAGMA busy_timeout=5000');
    live.prepare('VACUUM INTO ?').run(destination);
  } finally { live.close(); }
}

export async function inspectDatabase(file, expected = undefined) {
  const before = await imageIdentity(file, expected?.sizeBytes);
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    sizeBytes += chunk.length;
  }
  const sha256 = hash.digest('hex');
  validate(!expected || sha256 === expected.sha256, '数据库内容已改变');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;');
    const integrity = db.prepare('PRAGMA integrity_check').all();
    validate(integrity.length === 1 && integrity[0].integrity_check === 'ok', '数据库快照完整性校验失败');
    let violations = 0;
    for (const _row of db.prepare('PRAGMA foreign_key_check').iterate()) violations++;
    if (violations) throw new Error('数据库快照外键校验发现 ' + violations + ' 条异常');
    const schemaVersion = Number(db.prepare('PRAGMA user_version').get().user_version);
    validate(expected?.schemaVersion === undefined || expected.schemaVersion === schemaVersion, '数据库架构版本不一致');
    const counts = {};
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
    for (const table of tables) {
      const present = Boolean(exists.get(table));
      validate(expected?.format !== 1 || !oldCLI.includes(table) || present, '旧版快照缺少必需的数据表');
      counts[table] = present ? Number(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n) : 0;
    }
    validate(!expected || Object.keys(expected.counts).every(key => counts[key] === expected.counts[key]), '恢复记录数不一致');
    validate(before === await imageIdentity(file, sizeBytes), '核验期间文件已变化');
    return { schemaVersion, counts, sha256, sizeBytes };
  } finally { db.close(); }
}

export async function writeManifest(directory, fields) {
  await syncSnapshotPath(join(directory, 'lumina.db'));
  const manifest = { ...fields, format: 2, createdAt: new Date().toISOString(), verified: true };
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
  await syncSnapshotPath(directory, true);
  await syncSnapshotPath(dirname(directory), true);
  return manifest;
}

// Always restore into a new private directory. Publish only a separately verified copy.
export async function verifyOrRestore(directory, target = undefined) {
  const { image, manifest } = await readSnapshotManifest(directory);
  const info = await inspectDatabase(image, manifest);
  if (target) {
    await mkdir(target, { mode: 0o700 });
    const tmp = join(target, 'restore.pending');
    await copyFile(image, tmp, constants.COPYFILE_EXCL);
    await chmod(tmp, 0o600);
    await inspectDatabase(tmp, manifest);
    await syncSnapshotPath(tmp);
    await rename(tmp, join(target, 'lumina.db'));
    await syncSnapshotPath(target, true);
    await syncSnapshotPath(dirname(target), true);
  }
  return info;
}
