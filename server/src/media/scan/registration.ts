import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { catalogRevision } from '../../db/catalogRevisions.js';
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
    const sampleFrom = async (trashed: number) => {
      const scope = `FROM media
        WHERE library_id=? AND (deleted_at IS NOT NULL)=?
        AND quick_hash IS NOT NULL AND missing_since IS NULL`;
      const query = `SELECT id,rel_path,file_size,quick_hash ${scope}`;
      const revision = () => catalogRevision(db, ['libraries', 'media', 'backupMerge']);
      const before = revision();
      const first = db.prepare(query + ' ORDER BY id LIMIT 32').all(libraryId, trashed);
      if (first.length < 32) return first;
      const last = db.prepare(query + ' ORDER BY id DESC LIMIT 1').get(libraryId, trashed)!;
      if (last.id === first[31].id) return first;
      const lo = toNumber(first[0].id);
      const hi = toNumber(last.id);
      // Huge gaps between imports can concentrate most ID-based probes on
      // just one row. Count actual positions in bounded index pages instead.
      const pageSize = 4096;
      const page = db.prepare(`SELECT COUNT(*) AS n, MAX(id) AS last FROM (
        SELECT id ${scope} AND id BETWEEN ? AND ? ORDER BY id LIMIT ${pageSize})`);
      const pages: { start: number; dense: boolean }[] = [];
      let total = 0;
      for (let start = lo; start <= hi;) {
        const block = page.get(libraryId, trashed, start, hi)!;
        const count = toNumber(block.n);
        const end = toNumber(block.last);
        if (!count || (count < pageSize && end !== hi)) return null;
        pages.push({ start, dense: end - start + 1 === count });
        total += count;
        start = end + 1;
        if (start <= hi) await setImmediate();
      }
      if (total < 32) return null;
      const seek = db.prepare(query + ' AND id >= ? ORDER BY id LIMIT 1');
      const sparse = db.prepare(`SELECT MAX(id) AS id FROM (
        SELECT id ${scope} AND id >= ? ORDER BY id LIMIT ?)`);
      const rows = [first[0]];
      let previousRank = 0;
      for (let i = 1; i < 31; i++) {
        const rank = Math.floor(((total - 1) * i) / 31);
        const index = Math.floor(rank / pageSize);
        const { start, dense } = pages[index];
        const offset = rank % pageSize;
        let id = start + offset;
        if (!dense) {
          // Continue from the previous sample within a page, never walk
          // the same sparse index prefix again for each subsequent rank.
          const samePage = Math.floor(previousRank / pageSize) === index;
          if (!samePage) await setImmediate();
          const from = samePage ? toNumber(rows[i - 1].id) + 1 : start;
          const take = samePage ? rank - previousRank : offset + 1;
          id = toNumber(sparse.get(libraryId, trashed, from, take)?.id);
        }
        const row = seek.get(libraryId, trashed, id);
        if (!row || row.id !== id) return null;
        rows.push(row);
        previousRank = rank;
      }
      return revision() === before ? [...rows, last] : null;
    };
    let samples = await sampleFrom(0);
    if (samples?.length === 0) samples = await sampleFrom(1);
    if (!samples) {
      blocked({ status: 'idle', message: '核对期间图库发生变化，已保留原有索引，请重新扫描' });
      return;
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
      return !fs.lstatSync(resolveSafeMediaPath(rootPath, rule.folderPath)).isDirectory();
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
