// Opt-in disk-intensive regression. Run from server with node --import tsx benchmarks/backup-limit.mts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createConfig } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { initSchema } from '../src/db/schema.js';
import { createBackupArchive } from '../src/services/backupService.js';
import { requireFreeSpace } from '../src/services/diskSpace.js';
import { extractZipEntryToFile } from '../src/services/zipExtractor.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lumina-backup-limit-'));
try {
  await requireFreeSpace(root, 12 * 2 ** 30);
  const cfg = createConfig({ dataDir: root, allowedRoots: [root] });
  const db = openDatabase(cfg.dbPath);
  try {
    initSchema(db);
    // Use an extra table to exercise real SQLite snapshots without importing any media.
    db.exec('CREATE TABLE fixture(id INTEGER PRIMARY KEY, payload BLOB NOT NULL)');
    const insert = db.prepare('INSERT INTO fixture(payload) VALUES (zeroblob(?))');
    const chunk = 20 * 2 ** 20;
    for (let i = 0; i < 101; i++) insert.run(chunk);
    const archive = await createBackupArchive(cfg, db);
    const restored = path.join(root, 'restored.db');
    assert.ok(await extractZipEntryToFile(path.join(cfg.backupsDir, archive.filename), 'lumina-v5.db', restored));
    const bytes = (await fs.stat(restored)).size;
    assert.ok(bytes >= 101 * chunk && bytes <= 2 ** 31);
    const copy = new DatabaseSync(restored, { readOnly: true });
    try {
      assert.equal(copy.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.equal(copy.prepare('SELECT count(*) AS n FROM fixture WHERE length(payload)=?').get(chunk)?.n, 101);
    } finally {
      copy.close();
    }
    console.log('SQLite integrity and 101 payloads verified', { bytes, zipBytes: archive.sizeBytes });
    insert.run(2 * chunk);
    await assert.rejects(createBackupArchive(cfg, db), /超过可恢复的 2 GiB 上限/);
    assert.deepEqual(await fs.readdir(cfg.backupsDir), [archive.filename]);
    console.log('Oversize snapshot rejected without publishing a second archive');
  } finally {
    db.close();
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
