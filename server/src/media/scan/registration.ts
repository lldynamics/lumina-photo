import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../../db/connection.js';
import type { ScanProgressEvent } from '../../types.js';
import { invalidateFolderTreeCache } from '../folderState.js';
import { isPathCoveredByRule, listFolderPrivacyRules } from '../folderPrivacy.js';
import { resolveSafeMediaPath } from '../osTrash.js';
import { computeQuickHash } from '../hash.js';

export async function checkRegistration(
  db: DatabaseSync,
  libraryId: number,
  rootPath: string,
  identity: string,
  name: string,
  blocked: (change: Partial<ScanProgressEvent>) => void,
) {
  const known = db
    .prepare('SELECT root_path, root_identity FROM libraries WHERE id = ?')
    .get(libraryId);
  if (known?.root_path !== rootPath) return;
  const catalogued = Boolean(
    db
      .prepare('SELECT 1 FROM media WHERE library_id = ? AND missing_since IS NULL LIMIT 1')
      .get(libraryId),
  );
  const reconnect = Boolean(known?.root_identity ? known.root_identity !== identity : catalogued);
  if (reconnect) {
    const previousVolume = String(known?.root_identity).split(':')[0];
    if (/^(uuid|serial|fsid)-/.test(previousVolume) && previousVolume !== identity.split(':')[0]) {
      blocked({ status: 'idle', message: '挂载的磁盘与登记的图库不同，已保留原有索引' });
      return;
    }
    // A reconnect may assign a new device number. Sample across active rows first,
    // falling back to non-missing trashed rows when an entire library is in the Recycle Bin.
    const sampleFrom = (filterSql: string): Array<Record<string, unknown>> => {
      const total = toNumber(
        (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM media WHERE library_id = ? AND ${filterSql}`)
            .get(libraryId) as { cnt: number | bigint }
        ).cnt,
      );
      if (total === 0) return [];
      if (total <= 32) {
        return db
          .prepare(
            `SELECT rel_path, file_size, quick_hash FROM media WHERE library_id = ? AND ${filterSql} ORDER BY id LIMIT 32`,
          )
          .all(libraryId) as Array<Record<string, unknown>>;
      }
      const atOffset = db.prepare(
        `SELECT rel_path, file_size, quick_hash FROM media WHERE library_id = ? AND ${filterSql} ORDER BY id LIMIT 1 OFFSET ?`,
      );
      const rows: Array<Record<string, unknown>> = [];
      for (let i = 0; i < 32; i++) {
        const offset = Math.floor((i * (total - 1)) / 31);
        const row = atOffset.get(libraryId, offset) as Record<string, unknown> | undefined;
        if (row) rows.push(row);
      }
      return rows;
    };
    let samples = sampleFrom(
      'quick_hash IS NOT NULL AND deleted_at IS NULL AND missing_since IS NULL',
    );
    if (samples.length === 0) {
      samples = sampleFrom(
        'quick_hash IS NOT NULL AND deleted_at IS NOT NULL AND missing_since IS NULL',
      );
    }
    let matches = 0,
      conflicts = 0;
    const signatures = new Set<string>();
    for (const row of samples) {
      let file: string;
      try {
        file = resolveSafeMediaPath(rootPath, String(row.rel_path));
      } catch {
        conflicts++;
        continue;
      }
      const stat = await fsPromises.lstat(file).catch(() => null);
      if (!stat) continue;
      if (
        !stat.isFile() ||
        stat.size !== row.file_size ||
        (await computeQuickHash(file, stat.size).catch(() => null)) !== row.quick_hash
      ) {
        conflicts++;
        continue;
      }
      signatures.add(String(row.quick_hash));
      matches++;
    }
    const sameInode = String(known?.root_identity).split(':')[1] === identity.split(':')[1];
    // A single shared file cannot vouch for a replacement disk. Tolerate
    // edits only when several distinct signatures and the root still agree.
    const strongMatch = sameInode && signatures.size >= 2 && matches * 3 >= samples.length * 2;
    if (
      (conflicts > 0 && !strongMatch) ||
      (catalogued && (matches === 0 || (!sameInode && matches < Math.ceil(samples.length / 2))))
    ) {
      blocked({
        status: 'idle',
        message: '当前挂载目录与登记时不同，已保留原有索引，请重新连接原图库',
      });
      return;
    }
  }

  invalidateFolderTreeCache(rootPath);

  const privacyRulesSnapshot = listFolderPrivacyRules(db);
  const missingProtectedRules = privacyRulesSnapshot.filter((rule) => {
    if (rule.libraryId !== libraryId || (!rule.isLocked && !rule.isExcluded) || !rule.folderPath)
      return false;
    try {
      return !fs.lstatSync(path.join(rootPath, rule.folderPath)).isDirectory();
    } catch {
      return true;
    }
  });
  if (missingProtectedRules.length) {
    const folders = db
      .prepare('SELECT DISTINCT folder_path FROM media WHERE library_id = ?')
      .all(libraryId);
    if (
      folders.some((row) =>
        missingProtectedRules.some((rule) =>
          isPathCoveredByRule(libraryId, String(row.folder_path ?? ''), rule),
        ),
      )
    ) {
      blocked({
        status: 'idle',
        libraryId,
        libraryName: name,
        currentFile: null,
        message: '受保护文件夹不在原位置，已暂停索引以保留隐私规则；请先核对并恢复文件夹位置',
      });
      return;
    }
  }
  return { reconnect, privacyRulesSnapshot, identityChanged: known.root_identity !== identity };
}
