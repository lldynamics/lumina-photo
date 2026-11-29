import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { initSchema } from './schema.js';

// Increment when a desktop release changes the schema used by previous builds.
const bundledSchemaVersion = 1;

export async function initializeDesktopDatabase(db: DatabaseSync, backupsDir: string) {
  const current = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (current > bundledSchemaVersion) {
    throw new Error('此图库数据库来自更新版本，请安装相应版本，或使用升级前的本机快照。');
  }

  const hasExistingLibrary = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'libraries'",
  ).get();
  if (current < bundledSchemaVersion && hasExistingLibrary) {
    // A local upgrade snapshot includes accounts and the other records stripped from portable ZIPs.
    let directory: string | undefined;
    try {
      directory = fs.mkdtempSync(path.join(backupsDir, 'before-desktop-upgrade-'));
      const snapshotPath = path.join(directory, 'lumina.db');
      await backup(db, snapshotPath);
      fs.chmodSync(snapshotPath, 0o600);
      const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
      try {
        if (snapshot.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') {
          throw new Error('数据库一致性校验失败');
        }
      } finally {
        snapshot.close();
      }
      console.log(`已保存升级前的本机数据库快照: ${snapshotPath}`);
    } catch (error) {
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
      throw new Error('无法保存升级前的完整数据库快照，已停止升级。', { cause: error });
    }
  }

  initSchema(db);
  if (current < bundledSchemaVersion) db.exec(`PRAGMA user_version = ${bundledSchemaVersion}`);
}
