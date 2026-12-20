// Local disaster recovery only. Never serve a database image through the ZIP download API.
import { createHash } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [action, input, output, extra] = process.argv.slice(2);
if (!input || extra || !['create', 'verify', 'restore'].includes(action) || (action === 'verify' ? output : !output)) {
  throw new Error('用法：create 数据目录 新备份目录 | verify 备份目录 | restore 备份目录 新数据目录');
}
const tables = ['media', 'users', 'family_albums', 'family_items', 'family_events', 'family_projects',
  'family_votes', 'mobile_state', 'transfer_history', 'ingest_watchers'];

async function inspect(file, expected) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const sha256 = hash.digest('hex');
  if (expected && sha256 !== expected.sha256) throw new Error('备份校验失败，数据库内容已改变');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const checks = db.prepare('PRAGMA integrity_check').all();
    if (checks.length !== 1 || checks[0].integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('数据库完整性或关联检查失败');
    }
    const counts = Object.fromEntries(tables.map(table =>
      [table, db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n]));
    if (expected && tables.some(key => expected.counts?.[key] !== counts[key])) throw new Error('恢复记录数不一致');
    return { format: 1, sha256, counts };
  } finally { db.close(); }
}

const dir = resolve(input);
const image = join(dir, 'snapshot.sqlite');
const manifest = 'snapshot.json';
if (action === 'create') {
  const target = resolve(output);
  const source = new DatabaseSync(join(dir, 'lumina.db'), { readOnly: true });
  try {
    await mkdir(target, { mode: 0o700 }); // Refuse existing directories, even if empty.
    const dest = join(target, 'snapshot.sqlite');
    source.exec('PRAGMA busy_timeout=5000');
    source.prepare('VACUUM INTO ?').run(dest);
    await chmod(dest, 0o600);
    const info = await inspect(dest);
    await writeFile(join(target, manifest), JSON.stringify(info, null, 2), { flag: 'wx', mode: 0o600 });
    console.log('已创建完整数据库备份，原片须单独备份', info.counts);
  } finally { source.close(); }
} else {
  const expected = JSON.parse(await readFile(join(dir, manifest), 'utf8'));
  if (expected?.format !== 1) throw new Error('不支持的备份格式');
  const info = await inspect(image, expected);
  if (action === 'restore') {
    const target = resolve(output);
    await mkdir(target, { mode: 0o700 });
    const tmp = join(target, 'restore.pending');
    await copyFile(image, tmp, constants.COPYFILE_EXCL);
    await chmod(tmp, 0o600);
    await inspect(tmp, expected);
    await rename(tmp, join(target, 'lumina.db'));
    console.log('已恢复到新目录，启动前请核对原片和收件箱挂载路径');
  }
  console.log('数据库核验通过', info.counts);
}
