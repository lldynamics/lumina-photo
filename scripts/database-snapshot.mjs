// Local disaster recovery only. Never serve a database image through the ZIP download API.
import { chmod, mkdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';

// The source checkout and the NAS runtime image share the exact same module.
const source = new URL('../server/src/db/snapshotFormat.mjs', import.meta.url);
const { copyDatabase, inspectDatabase, verifyOrRestore, writeManifest } = await import(
  existsSync(source) ? source.href : '../server/dist/server/src/db/snapshotFormat.mjs'
);

const [action, input, output, extra] = process.argv.slice(2);
if (!input || extra || !['create', 'verify', 'restore'].includes(action) || (action === 'verify' ? output : !output)) {
  throw new Error('用法：create 数据目录 新备份目录 | verify 备份目录 | restore 备份目录 新数据目录');
}
const dir = resolve(input);
if (action === 'create') {
  const target = resolve(output);
  await mkdir(target, { mode: 0o700 }); // Refuse existing directories, even if empty.
  const dest = join(target, 'lumina.db');
  copyDatabase(join(dir, 'lumina.db'), dest);
  await chmod(dest, 0o600);
  const info = await inspectDatabase(dest);
  await writeManifest(target, {
    name: basename(target), sourcePath: 'lumina.db', automatic: false, appVersion: 'cli', ...info,
  });
  console.log('已创建完整数据库备份，原片须单独备份', info.counts);
} else {
  const info = await verifyOrRestore(dir, output ? resolve(output) : undefined);
  if (action === 'restore') console.log('已恢复到新目录，启动前请核对原片和收件箱挂载路径');
  console.log('数据库核验通过', info.counts);
}
