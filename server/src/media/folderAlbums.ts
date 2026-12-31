export { renameFolderAlbum, moveFolderAlbum, moveOrCopyMediaToFolder } from './folderMoves.js';
import {
  collectDiskFolders,
  DISK_WALK_CONCURRENCY,
  DIR_SIZE_STAT_CONCURRENCY,
  invalidateFolderTreeCache,
  sanitizeFolderSegment,
  resolveSafeFolderDir,
  getLibraryRow,
  clearDeletedFoldersForActiveWrite,
  pathSql,
  subtreeSql,
} from './folderState.js';
export {
  invalidateFolderTreeCache,
  sanitizeFolderSegment,
  resolveSafeFolderDir,
  clearDeletedFoldersForActiveWrite,
} from './folderState.js';
import { debugFallback } from '../services/logger.js';

import { createHash } from 'node:crypto';
import { previewPlans } from '../services/previewPlans.js';
import { retainedSnapshot } from './retainedSnapshot.js';

import { fileRevision, isAppleDoubleFile } from './hash.js';
import { verifyMediaIdentity } from './dedup.js';

import { trashMedia } from './trashIdentity.js';
import { rootAvailable } from './libraryRoots.js';
import { isPathActiveInTransfer } from './fileTransfer.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { toNumber } from '../db/connection.js';

import type { FolderAlbumNode, LibraryFolderTree } from '../types.js';
import {
  directLibraryFolderPath,
  folderAncestors,
  canonicalizeLibraryFolderPathById,
  folderPrivacyKey,
  getBlockingLockRule,
  getFolderPrivacyState,
  listFolderPrivacyRules,
} from './folderPrivacy.js';

import { moveFilesToOsTrash } from './osTrash.js';
import { FolderOperationError, normalizeFolderPath } from './folderPath.js';
import type { ScanManager } from './scanner.js';

export { FolderOperationError, normalizeFolderPath };

export async function buildFolderAlbumTrees(
  db: DatabaseSync,
  unlocks?: ReadonlySet<string> | (() => ReadonlySet<string>),
  allowedLibraryIds: number[] | null = null,
  exposeRootPaths = false,
): Promise<LibraryFolderTree[]> {
  const selectLibraries = db.prepare('SELECT id, name, root_path FROM libraries ORDER BY created_at ASC, id ASC');
  const allowed = allowedLibraryIds === null ? null : new Set(allowedLibraryIds);
  const rootsToWalk: string[] = [];
  for (const library of selectLibraries.all()) {
    if (allowed && !allowed.has(toNumber(library.id))) continue;
    rootsToWalk.push(String(library.root_path));
  }
  const uniqueRoots = [...new Set(rootsToWalk)];
  const walkedLists = await Promise.all(
    uniqueRoots.map((root) => collectDiskFolders(root)),
  );
  const diskFoldersByRoot = new Map<string, string[]>(
    uniqueRoots.map((root, idx) => [root, walkedLists[idx]]),
  );

  // Resolve current policy after yielding to the disk walker, then assemble the catalog view synchronously.
  const unlockedKeys = typeof unlocks === 'function' ? unlocks() : unlocks;
  const privacyRules = listFolderPrivacyRules(db, 'all');
  const privacyByKey = new Map(
    privacyRules.map((r) => [folderPrivacyKey(r.libraryId, r.folderPath), r]),
  );
  const libs = selectLibraries.all() as Array<{
    id: number | bigint;
    name: string;
    root_path: string;
  }>;

  const statsStmt = db.prepare(`
    SELECT folder_path, COUNT(*) AS active_cnt, 0 AS trashed_cnt, MAX(id) AS cover_id
    FROM media
    WHERE deleted_at IS NULL AND library_id = ?
    GROUP BY folder_path
    UNION ALL
    SELECT folder_path, 0, COUNT(*), NULL
    FROM media
    WHERE deleted_at IS NOT NULL AND library_id = ?
    GROUP BY folder_path
  `);

  const customCoversStmt = db.prepare(`
    SELECT fc.folder_path, fc.cover_media_id, m.folder_path AS cover_folder_path
    FROM folder_covers fc
    JOIN media m ON m.id = fc.cover_media_id
    WHERE fc.library_id = ? AND m.library_id = fc.library_id AND m.deleted_at IS NULL
  `);
  const deletedFoldersStmt = db.prepare(`
    SELECT folder_path FROM deleted_folders WHERE library_id = ?
  `);
  const clearDeletedFolderStmt = db.prepare(`
    DELETE FROM deleted_folders WHERE library_id = ? AND folder_path = ?
  `);

  const trees: LibraryFolderTree[] = [];

  for (const lib of libs) {
    const libraryId = toNumber(lib.id);
    if (allowed && !allowed.has(libraryId)) continue;
    const rootPath = lib.root_path;
    const rows = statsStmt.all(libraryId, libraryId) as Array<{
      folder_path: string;
      active_cnt: number | bigint;
      trashed_cnt: number | bigint;
      cover_id: number | bigint | null;
    }>;

    const customCoverRows = customCoversStmt.all(libraryId) as Array<{
      folder_path: string;
      cover_media_id: number | bigint;
      cover_folder_path: string;
    }>;
    const customCoverMap = new Map<string, number>();
    for (const cr of customCoverRows) {
      if (!getBlockingLockRule(privacyRules, libraryId, cr.cover_folder_path, unlockedKeys)) {
        customCoverMap.set(cr.folder_path, toNumber(cr.cover_media_id));
      }
    }

    let deletedFolderSet = new Set<string>();
    try {
      const delRows = deletedFoldersStmt.all(libraryId) as Array<{
        folder_path: string;
      }>;
      deletedFolderSet = new Set(delRows.map((r) => String(r.folder_path)));
    } catch {
      deletedFolderSet = new Set();
    }

    const directCountMap = new Map<string, number>();
    const directTrashedMap = new Map<string, number>();
    const directCoverMap = new Map<string, number>();
    for (const r of rows) {
      const fp = String(r.folder_path);
      const actCnt = toNumber(r.active_cnt);
      const trCnt = toNumber(r.trashed_cnt);
      if (actCnt > 0) {
        directCountMap.set(fp, actCnt);
        // Pre-prune soft-deleted folder flags for this folder and all its ancestors
        // BEFORE post-order tree traversal so sibling empty subfolders aren't falsely hidden!
        if (fp && deletedFolderSet.size > 0) {
          const segs = fp.split('/');
          for (let i = 1; i <= segs.length; i++) {
            const anc = segs.slice(0, i).join('/');
            if (deletedFolderSet.has(anc)) {
              deletedFolderSet.delete(anc);
              try {
                clearDeletedFolderStmt.run(libraryId, anc);
              } catch {
                // ignore if read-only snapshot
                debugFallback('folderAlbums.readFolderState');
              }
            }
          }
        }
      }
      if (trCnt > 0) {
        directTrashedMap.set(fp, trCnt);
      }
      if (r.cover_id !== null) {
        directCoverMap.set(fp, toNumber(r.cover_id));
      }
    }

    const allFolderSet = new Set(diskFoldersByRoot.get(rootPath));
    for (const fp of directCountMap.keys()) {
      if (!fp) continue;
      const parts = fp.split('/');
      for (let i = 1; i <= parts.length; i++) {
        allFolderSet.add(parts.slice(0, i).join('/'));
      }
    }

    interface InternalNode extends FolderAlbumNode {
      trashedSubtotal: number;
    }

    const nodeMap = new Map<string, InternalNode>();
    const compareNames = new Intl.Collator('zh-CN').compare;
    const sortedPaths = Array.from(allFolderSet, (folderPath) => ({ folderPath, parts: folderPath.split('/') })).sort(
      (a, b) =>
        a.parts.length - b.parts.length || compareNames(a.folderPath, b.folderPath),
    );

    const roots: InternalNode[] = [];
    for (const { folderPath: fp, parts } of sortedPaths) {
      const name = parts[parts.length - 1];
      const directCount = directCountMap.get(fp) ?? 0;
      const directTrashed = directTrashedMap.get(fp) ?? 0;
      const customCover = customCoverMap.get(fp);
      const ownRule = privacyByKey.get(folderPrivacyKey(libraryId, fp));
      const { effectiveLocked, effectiveExcluded, effectiveAllPhotosOnly, blockingLock } = getFolderPrivacyState(
        privacyRules,
        libraryId,
        fp,
        unlockedKeys,
      );
      const isUnlocked = effectiveLocked && blockingLock === null;
      const node: InternalNode = {
        libraryId,
        name,
        folderPath: fp,
        directCount: effectiveLocked && !isUnlocked ? 0 : directCount,
        totalCount: effectiveLocked && !isUnlocked ? 0 : directCount,
        trashedSubtotal: directTrashed,
        coverMediaId:
          effectiveLocked && !isUnlocked
            ? null
            : (customCover ?? directCoverMap.get(fp) ?? null),
        children: [],
        isExcluded: ownRule?.isExcluded ?? false,
        exclusionScope: ownRule?.exclusionScope,
        effectiveAllPhotosOnly,
        effectiveExcluded,
        isLocked: ownRule?.isLocked ?? false,
        effectiveLocked,
        isUnlocked,
        lockedByPath: blockingLock ? blockingLock.folderPath : null,
      };
      nodeMap.set(fp, node);

      if (parts.length === 1) {
        roots.push(node);
      } else {
        const parentPath = parts.slice(0, -1).join('/');
        const parent = nodeMap.get(parentPath);
        if (parent) {
          parent.children.push(node);
        } else {
          roots.push(node);
        }
      }
    }

    const aggregateAndFilter = (
      node: InternalNode,
    ): { active: number; trashed: number; keep: boolean } => {
      const isSealedLock = Boolean(node.effectiveLocked && !node.isUnlocked);
      const keptChildren: FolderAlbumNode[] = [];
      let sumActive = isSealedLock ? 0 : node.directCount;
      let sumTrashed = node.trashedSubtotal;

      for (const rawChild of node.children as InternalNode[]) {
        const res = aggregateAndFilter(rawChild);
        if (!isSealedLock) {
          const childHiddenFromParent = Boolean(
            rawChild.effectiveLocked && !rawChild.isUnlocked,
          );
          if (!childHiddenFromParent) {
            sumActive += res.active;
          }
          sumTrashed += res.trashed;
          if (res.keep) {
            keptChildren.push(rawChild);
            if (
              !childHiddenFromParent &&
              !rawChild.effectiveExcluded &&
              node.coverMediaId === null &&
              rawChild.coverMediaId !== null
            ) {
              node.coverMediaId = rawChild.coverMediaId;
            }
          }
        }
      }

      keptChildren.sort((a, b) => compareNames(a.name, b.name));
      node.children = isSealedLock ? [] : keptChildren;
      node.totalCount = isSealedLock ? 0 : sumActive;
      node.trashedSubtotal = sumTrashed;

      if (sumActive > 0 && deletedFolderSet.has(node.folderPath)) {
        try {
          clearDeletedFolderStmt.run(libraryId, node.folderPath);
        } catch {
          // ignore if read-only snapshot
          debugFallback('folderAlbums.readFolderCounts');
        }
        deletedFolderSet.delete(node.folderPath);
      }

      // Hide folders whose ONLY contents are soft-deleted items in Recycle Bin (e.g. deleted via trash_contents)
      // or folders explicitly marked deleted while awaiting Recycle Bin purge.
      // Always keep explicitly locked folders visible unless explicitly deleted while unlocked.
      const onlyTrashedRemnants =
        !isSealedLock &&
        !node.isLocked &&
        sumActive === 0 &&
        keptChildren.length === 0 &&
        ((!node.isExcluded && sumTrashed > 0) ||
          folderWasDeleted(node.folderPath));
      const cleanNode = node as Partial<InternalNode>;
      delete cleanNode.trashedSubtotal;
      return {
        active: isSealedLock ? 0 : sumActive,
        trashed: sumTrashed,
        keep: !onlyTrashedRemnants,
      };
    };

    const folderWasDeleted = (folderPath: string): boolean => {
      if (!deletedFolderSet.size) return false;
      for (const ancestor of folderAncestors(folderPath)) {
        if (ancestor && deletedFolderSet.has(ancestor)) return true;
      }
      return false;
    };

    const libOwnRule = privacyByKey.get(folderPrivacyKey(libraryId, ''));
    const libBlockingLock = getBlockingLockRule(
      privacyRules,
      libraryId,
      '',
      unlockedKeys,
    );
    const libLocked = Boolean(libOwnRule?.isLocked);
    const libUnlocked = libLocked && libBlockingLock === null;
    const libSealed = libLocked && !libUnlocked;

    const directRootCount = libSealed ? 0 : (directCountMap.get('') ?? 0);
    let totalLibCount = directRootCount;
    const keptRoots: FolderAlbumNode[] = [];
    if (!libSealed) {
      for (const r of roots) {
        const res = aggregateAndFilter(r);
        totalLibCount += res.active;
        if (res.keep) {
          keptRoots.push(r);
        }
      }
      keptRoots.sort((a, b) => compareNames(a.name, b.name));
    }

    trees.push({
      libraryId,
      libraryName: lib.name,
      rootPath: exposeRootPaths ? rootPath : '',
      totalCount: totalLibCount,
      directCount: directRootCount,
      children: keptRoots,
      isExcluded: libOwnRule?.isExcluded ?? false,
      exclusionScope: libOwnRule?.exclusionScope,
      isLocked: libLocked,
      isUnlocked: libUnlocked,
    });
  }

  return trees;
}

export function setFolderAlbumCover(
  db: DatabaseSync,
  libraryId: number,
  folderPathRaw: string,
  coverMediaId: number | null,
  allowedLibraryIds?: number[] | null,
): void {
  getLibraryRow(db, libraryId);
  const folderPath = normalizeFolderPath(folderPathRaw);
  if (coverMediaId === null) {
    db.prepare(
      'DELETE FROM folder_covers WHERE library_id = ? AND folder_path = ?',
    ).run(libraryId, folderPath);
    return;
  }
  const mediaRow = db
    .prepare('SELECT id, library_id FROM media WHERE id = ? AND deleted_at IS NULL')
    .get(coverMediaId) as { id: number | bigint; library_id: number | bigint } | undefined;
  if (!mediaRow) {
    throw new FolderOperationError('指定的封面照片不存在', 404);
  }
  if (
    Array.isArray(allowedLibraryIds) &&
    !allowedLibraryIds.includes(toNumber(mediaRow.library_id))
  ) {
    throw new FolderOperationError('无权使用该照片作为目录封面', 403);
  }
  if (toNumber(mediaRow.library_id) !== libraryId) {
    throw new FolderOperationError('封面照片必须属于当前图库目录', 400);
  }
  db.prepare(
    `
    INSERT INTO folder_covers (library_id, folder_path, cover_media_id, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(library_id, folder_path)
    DO UPDATE SET cover_media_id = excluded.cover_media_id, updated_at = excluded.updated_at
    `,
  ).run(libraryId, folderPath, coverMediaId, new Date().toISOString());
}

export async function createFolderAlbum(
  db: DatabaseSync,
  scanner: ScanManager,
  libraryId: number,
  parentPathRaw: string,
  nameRaw: string,
  assertDestination: (folderPath: string) => void,
): Promise<{ libraryId: number; folderPath: string; absPath: string }> {
  const lib = getLibraryRow(db, libraryId);
  const rawClean = nameRaw
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\/+|\/+$/g, '');
  if (!rawClean) {
    throw new FolderOperationError('文件夹名称不能为空', 400);
  }
  const segments = rawClean.split('/').map((seg) => sanitizeFolderSegment(seg));
  const relSubPath = segments.join('/');
  const parentPath = parentPathRaw
    ? directLibraryFolderPath(lib.rootPath, parentPathRaw)
    : '';
  const folderPath = directLibraryFolderPath(
    lib.rootPath,
    parentPath ? `${parentPath}/${relSubPath}` : relSubPath,
  );
  const absPath = resolveSafeFolderDir(lib.rootPath, folderPath);
  scanner.assertFolderOutsideAppStorage(absPath);

  assertDestination(folderPath);
  if (fs.existsSync(absPath)) {
    const pendingDeleted = db
      .prepare(
        'SELECT 1 FROM deleted_folders WHERE library_id = ? AND (folder_path = ? OR instr(?, folder_path || \'/\') = 1) LIMIT 1',
      )
      .get(libraryId, folderPath, folderPath);
    if (pendingDeleted) {
      throw new FolderOperationError(
        `相册文件夹「${folderPath}」有已删照片仍在回收站中，请先在回收站恢复或清空后再创建同名文件夹`,
        409,
      );
    }
    throw new FolderOperationError(`相册文件夹「${folderPath}」已存在`, 409);
  }

  // Creating a brand-new subfolder inside a previously soft-deleted parent clears the ancestor deletion marker
  await scanner.withWatchSuppressed([libraryId], async () => {
    assertDestination(folderPath);
    await fsPromises.mkdir(absPath, { recursive: true });
  });
  clearDeletedFoldersForActiveWrite(db, libraryId, folderPath);
  invalidateFolderTreeCache(lib.rootPath);
  return { libraryId, folderPath, absPath };
}

const LUMINA_INTERNAL_HIDDEN_DIR_PREFIXES = [
  '.lumina-retained-original-',
  '.lumina-retained-folder-',
  '.lumina-transfer-recovery-',
];

function isLuminaInternalHiddenDir(name: string): boolean {
  if (name === '.lumina-originals') return true;
  return LUMINA_INTERNAL_HIDDEN_DIR_PREFIXES.some((p) => name.startsWith(p));
}

function originalDirectoryKey(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

function createOriginalDirectoryGuard(db: DatabaseSync): (directory: string) => boolean {
  const readRevision = db.prepare(
    'SELECT total_changes() AS writes, data_version AS revision FROM pragma_data_version',
  );
  const readOriginals = db.prepare(`
    SELECT e.backup_rel_path, backup.root_path AS backup_root, m.rel_path, current.root_path AS current_root
    FROM edit_originals e
    JOIN media m ON m.id = e.media_id
    JOIN libraries current ON current.id = m.library_id
    LEFT JOIN libraries backup ON backup.id = e.backup_library_id
  `);
  let revision = '';
  const protectedDirs = new Set<string>();

  function protectAncestors(root: string, relFile: string): void {
    const absoluteRoot = path.resolve(root);
    const relative = path.relative(absoluteRoot, path.resolve(absoluteRoot, relFile));
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
    let dir = originalDirectoryKey(path.dirname(path.join(absoluteRoot, relative)));
    // A legacy nested library may be reached through an ancestor in another library.
    while (dir !== path.dirname(dir)) {
      if (protectedDirs.has(dir)) break;
      protectedDirs.add(dir);
      dir = path.dirname(dir);
    }
  }

  return (directory) => {
    const current = readRevision.get()!;
    const currentRevision = `${current.writes}/${current.revision}`;
    if (revision !== currentRevision) {
      protectedDirs.clear();
      for (const row of readOriginals.iterate()) {
        const backup = String(row.backup_rel_path);
        // Resolve both the registered source and the same adjacent path used by original restoration.
        if (typeof row.backup_root === 'string') protectAncestors(row.backup_root, backup);
        const near = path.join(path.dirname(String(row.rel_path)), ...backup.split('/').slice(-3));
        protectAncestors(String(row.current_root), near);
      }
      revision = currentRevision;
    }
    return protectedDirs.has(originalDirectoryKey(directory));
  };
}

async function hasAnyRealFiles(db: DatabaseSync, root: string, dirPath: string, protectRetained = false): Promise<boolean> {
  const entries = await fsPromises
    .readdir(dirPath, { withFileTypes: true });
  const names = new Set(entries.map(entry => entry.name));
  for (const e of entries) {
    const full = path.join(dirPath, e.name);
    if (e.isFile() && ['.ds_store', 'thumbs.db', 'desktop.ini'].includes(e.name.toLowerCase())) continue;
    if (e.isFile() && e.name.startsWith('._') && names.has(e.name.slice(2))) {
      // macOS stores resource forks and extended attributes in AppleDouble files on exFAT.
      if (await isAppleDoubleFile(full)) continue;
    }
    if (e.isDirectory()) {
      if (isLuminaInternalHiddenDir(e.name)) {
        // An unregistered master must also survive deleting an otherwise empty folder.
        if (protectRetained || e.name.startsWith('.lumina-transfer-recovery-') ||
            (isCleanableRetainedDir(e.name) && !await retainedSnapshot(db, root, full)) ||
            (e.name === '.lumina-originals' && (await fsPromises.readdir(full)).length)) return true;
        continue;
      }
      if (await hasAnyRealFiles(db, root, full, protectRetained)) return true;
    } else {
      return true;
    }
  }
  return false;
}

function retireFolderShares(db: DatabaseSync, libraryId: number, folder: string, root: string) {
  const fold = pathSql(root);
  db.prepare(`DELETE FROM shares WHERE share_type='folder' AND library_id=?
    AND (${fold}(folder_path)=${fold}(?) OR instr(${fold}(folder_path), ${fold}(?))=1)`)
    .run(libraryId, folder, folder + '/');
}

const folderDeletePlans = previewPlans();
const changedFolder = () => new FolderOperationError('文件夹或原件已变化，或确认已过期，请刷新后重新核对', 409);

// Bind the actual subtree, not the folder-tree count. Never return filesystem
// revisions or media identifiers to the client, including hidden descendants.
function folderDeleteSnapshot(db: DatabaseSync, scanner: ScanManager, libraryId: number, folderPathRaw: string, subject: string) {
  const lib = getLibraryRow(db, libraryId);
  const folderPath = canonicalizeLibraryFolderPathById(db, libraryId, folderPathRaw);
  if (!folderPath) throw new FolderOperationError('不能删除图库根目录', 400);
  const absDir = resolveSafeFolderDir(lib.rootPath, folderPath);
  scanner.assertFolderOutsideAppStorage(absDir);
  const directory = fs.lstatSync(absDir, { bigint: true, throwIfNoEntry: false });
  if (!directory?.isDirectory()) throw changedFolder();
  const directoryRevision = fileRevision(directory);
  const digest = createHash('sha256').update(JSON.stringify([
    subject, libraryId, lib.rootPath, lib.rootIdentity, folderPath, directoryRevision,
  ]));
  const ids: number[] = [];
  const unhashed: Array<{id: number; folder: string; rel: string}> = [];
  const condition = subtreeSql(pathSql(lib.rootPath), 'm.folder_path');
  const rows = db.prepare(`SELECT m.id, m.folder_path, m.rel_path, m.filename, m.indexed_file_revision, m.source_epoch,
      m.full_hash, m.file_size, m.mtime_ms, m.missing_since, m.live_photo_rel_path, m.live_photo_size,
      lf.motion_hash, lf.file_revision
    FROM media m LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
    WHERE m.deleted_at IS NULL AND m.library_id=? AND ${condition} ORDER BY m.id`)
    .iterate(libraryId, folderPath, folderPath);
  for (const row of rows) {
    if (row.missing_since || !row.indexed_file_revision ||
        (row.live_photo_rel_path && (!row.motion_hash || !row.file_revision))) {
      throw new FolderOperationError('部分原件缺失或版本不完整，请先重新扫描图库', 409);
    }
    const id = toNumber(row.id);
    ids.push(id);
    if (!row.full_hash) unhashed.push({ id, folder: String(row.folder_path), rel: String(row.rel_path) });
    digest.update(JSON.stringify(row));
  }
  return { ids, unhashed, directoryRevision, fingerprint: digest.digest('hex') };
}

export async function previewFolderDeletion(
  db: DatabaseSync, scanner: ScanManager, libraryId: number, folderPath: string,
  subject: string, assertAccess: () => void, signal: AbortSignal,
) {
  const snapshot = () => folderDeleteSnapshot(db, scanner, libraryId, folderPath, subject);
  assertAccess();
  const initial = snapshot();
  // Newly scanned originals may only have a quick hash. Fill in missing
  // digests before issuing a plan so the checked trash path can re-read them.
  const stillInScope = db.prepare('SELECT 1 FROM media WHERE id=? AND library_id=? AND folder_path=? AND rel_path=?');
  for (const { id, folder, rel } of initial.unhashed) {
    signal.throwIfAborted();
    assertAccess();
    if (!stillInScope.get(id, libraryId, folder, rel) ||
        !await verifyMediaIdentity(db, id, signal, scanner.recheckDigestMismatch)) throw changedFolder();
  }
  signal.throwIfAborted();
  assertAccess();
  const current = initial.unhashed.length ? snapshot() : initial;
  if (current.unhashed.length) throw changedFolder();
  return { planId: folderDeletePlans.issue(db, current.fingerprint), count: current.ids.length };
}

export async function deleteFolderAlbum(
  db: DatabaseSync,
  scanner: ScanManager,
  libraryId: number,
  folderPathRaw: string,
  mode: 'empty_only' | 'trash_contents',
  options: {
    protectRetained?: boolean; assertAccess?: () => void; onTrashedIds?: (ids: number[]) => void;
    isDisconnected?: () => boolean;
    confirmation?: { planId: string; subject: string };
  } = {},
): Promise<{ trashedMediaCount: number; removedDir: boolean }> {
  const lib = getLibraryRow(db, libraryId);
  const folderPath = canonicalizeLibraryFolderPathById(db, libraryId, folderPathRaw);
  if (!folderPath) {
    throw new FolderOperationError('不能删除图库根目录', 400);
  }

  // Hashing large folders can outlive a request. Stop before committing, but
  // always finish catalog cleanup for a directory already moved to OS trash.
  const assertBeforeWrite = () => {
    if (options.isDisconnected?.()) throw new FolderOperationError('连接已中断，已停止删除', 409);
    options.assertAccess?.();
  };
  assertBeforeWrite();
  const absDir = resolveSafeFolderDir(lib.rootPath, folderPath);
  scanner.assertFolderOutsideAppStorage(absDir);
  const condition = subtreeSql(pathSql(lib.rootPath));
  const confirmation = options.confirmation;
  const snapshot = (subject: string) => folderDeleteSnapshot(db, scanner, libraryId, folderPath, subject);
  const reviewed = confirmation ? snapshot(confirmation.subject) : undefined;
  if (reviewed && (!folderDeletePlans.consume(db, confirmation?.planId, reviewed.fingerprint) ||
      (reviewed.ids.length > 0) !== (mode === 'trash_contents'))) throw changedFolder();
  if (!reviewed && mode === 'trash_contents') {
    throw new FolderOperationError('请更新客户端或刷新网页，核对文件夹内容后再删除', 409);
  }
  if (!reviewed && db.prepare(`SELECT 1 FROM media WHERE deleted_at IS NULL AND library_id = ?
    AND ${condition} LIMIT 1`).get(libraryId, folderPath, folderPath)) {
    throw new FolderOperationError(
      '该相册文件夹下还有文件，请先移走或刷新网页核对内容',
      409,
    );
  }

  const nowIso = new Date().toISOString();
  const activeIds = reviewed?.ids ?? [];
  const verifySelection = confirmation && reviewed ? () => {
    assertBeforeWrite();
    if (snapshot(confirmation.subject).fingerprint !== reviewed.fingerprint) throw changedFolder();
  } : undefined;
  // Commit the folder marker with the media. Even if a later OS trash
  // operation fails, the catalog remains restorable with its privacy rules.
  const markFolder = (count: number) => {
    if (count !== activeIds.length) throw new FolderOperationError('相册内容已变化，请刷新后重试', 409);
    if (mode !== 'trash_contents') return;
    options.assertAccess?.();
    db.prepare(
      `
      INSERT INTO deleted_folders (library_id, folder_path, deleted_at)
      VALUES (?, ?, ?)
      ON CONFLICT(library_id, folder_path) DO UPDATE SET deleted_at = excluded.deleted_at
      `,
    ).run(libraryId, folderPath, nowIso);
    db.prepare(
      `DELETE FROM folder_covers WHERE library_id = ? AND ${condition}`,
    ).run(libraryId, folderPath, folderPath);
  };
  const trashed = await trashMedia(db, activeIds, nowIso, assertBeforeWrite,
    verifySelection, scanner.recheckDigestMismatch, undefined, markFolder);
  const trashedMediaCount = trashed.mediaIds.length;
  invalidateFolderTreeCache(lib.rootPath);
  if (trashedMediaCount > 0) options.onTrashedIds?.(trashed.mediaIds);
  const containsEditOriginal = createOriginalDirectoryGuard(db);
  let removedDir = false;
  let stillHasFiles = false;
  await scanner.withWatchSuppressed([libraryId], async () => {
    if (fs.existsSync(absDir)) {
      stillHasFiles = containsEditOriginal(absDir) || await hasAnyRealFiles(db, lib.rootPath, absDir, options.protectRetained);
      options.assertAccess?.();
      if (!stillHasFiles) {
        const res = await moveFilesToOsTrash([absDir], [lib.rootPath], async () => {
          if (!rootAvailable(lib.rootPath, lib.rootIdentity) || await hasAnyRealFiles(db, lib.rootPath, absDir, options.protectRetained) ||
            containsEditOriginal(absDir) || isPathActiveInTransfer(absDir) ||
            (reviewed && fileRevision(fs.lstatSync(absDir, { bigint: true })) !== reviewed.directoryRevision)) {
            throw new Error('目录内容或所在磁盘已改变，已停止清理');
          }
          assertBeforeWrite();
        });
        if (res.errors.length) throw new FolderOperationError(res.errors.join('\n'), 500);
        removedDir = !fs.existsSync(absDir);
      }
    } else {
      removedDir = true;
    }
  });

  options.assertAccess?.();
  if (removedDir) {
    retireFolderShares(db, libraryId, folderPath, lib.rootPath);
    db.prepare(
      `DELETE FROM folder_privacy WHERE library_id = ? AND ${condition}`,
    ).run(libraryId, folderPath, folderPath);
    db.prepare(
      `DELETE FROM folder_covers WHERE library_id = ? AND ${condition}`,
    ).run(libraryId, folderPath, folderPath);
    db.prepare(
      `DELETE FROM deleted_folders WHERE library_id = ? AND ${condition}`,
    ).run(libraryId, folderPath, folderPath);
  }
  invalidateFolderTreeCache(lib.rootPath);

  return { trashedMediaCount, removedDir };
}

export async function cleanupEmptyDeletedFoldersAfterPurge(
  db: DatabaseSync,
  scanner: ScanManager,
  libraryIds: number[],
): Promise<void> {
  if (libraryIds.length === 0) return;
  const uniqueLibs = Array.from(new Set(libraryIds));
  const ph = uniqueLibs.map(() => '?').join(',');
  let pendingRows: Array<{ library_id: number | bigint; folder_path: string }> = [];
  try {
    pendingRows = db
      .prepare(
        `
        SELECT library_id, folder_path
        FROM deleted_folders
        WHERE library_id IN (${ph})
        ORDER BY LENGTH(folder_path) DESC, folder_path DESC
        `,
      )
      .all(...uniqueLibs) as Array<{ library_id: number | bigint; folder_path: string }>;
  } catch {
    return;
  }
  if (pendingRows.length === 0) return;

  const mediaCounts = (condition: string) => db.prepare(`
    SELECT
      COUNT(CASE WHEN deleted_at IS NULL THEN 1 END) AS active_cnt,
      COUNT(CASE WHEN deleted_at IS NOT NULL THEN 1 END) AS trashed_cnt
    FROM media
    WHERE library_id = ? AND ${condition}
  `);
  const containsEditOriginal = createOriginalDirectoryGuard(db);

  for (const r of pendingRows) {
    const libraryId = toNumber(r.library_id);
    const folderPath = String(r.folder_path);
    let lib: ReturnType<typeof getLibraryRow>;
    try { lib = getLibraryRow(db, libraryId); } catch { continue; }
    const condition = subtreeSql(pathSql(lib.rootPath));
    const counts = mediaCounts(condition).get(libraryId, folderPath, folderPath) as {
      active_cnt: number | bigint;
      trashed_cnt: number | bigint;
    };
    if (toNumber(counts.active_cnt) > 0) {
      db.prepare('DELETE FROM deleted_folders WHERE library_id = ? AND folder_path = ?').run(
        libraryId,
        folderPath,
      );
      continue;
    }
    if (toNumber(counts.trashed_cnt) > 0) {
      continue;
    }
    const absDir = resolveSafeFolderDir(lib.rootPath, folderPath);
    scanner.assertFolderOutsideAppStorage(absDir);
    let gone = !fs.existsSync(absDir);
    if (!gone) {
      await scanner.withWatchSuppressed([libraryId], async () => {
        if (fs.existsSync(absDir) && !containsEditOriginal(absDir) && !(await hasAnyRealFiles(db, lib.rootPath, absDir))) {
          await moveFilesToOsTrash([absDir], [lib.rootPath], async () => {
            if (!rootAvailable(lib.rootPath, lib.rootIdentity) || await hasAnyRealFiles(db, lib.rootPath, absDir) ||
              containsEditOriginal(absDir) || isPathActiveInTransfer(absDir)) {
              throw new Error('目录内容已变化');
            }
          }).catch(() => debugFallback('folderAlbums.cleanUpFolder'));
        }
        gone = !fs.existsSync(absDir);
      });
    }
    if (gone) {
      retireFolderShares(db, libraryId, folderPath, lib.rootPath);
      db.prepare(
        `DELETE FROM deleted_folders WHERE library_id = ? AND ${condition}`,
      ).run(libraryId, folderPath, folderPath);
      db.prepare(
        `DELETE FROM folder_privacy WHERE library_id = ? AND ${condition}`,
      ).run(libraryId, folderPath, folderPath);
      db.prepare(
        `DELETE FROM folder_covers WHERE library_id = ? AND ${condition}`,
      ).run(libraryId, folderPath, folderPath);
      invalidateFolderTreeCache(lib.rootPath);
    }
  }
}

export async function computeDirectorySize(dirPath: string): Promise<number> {
  let total = 0;
  const dirQueue: string[] = [dirPath];
  const fileQueue: string[] = [];

  for (let head = 0; head < dirQueue.length; ) {
    const batch = dirQueue.slice(head, head + DISK_WALK_CONCURRENCY);
    head += batch.length;
    const listings = await Promise.all(
      batch.map(async (dir) => ({
        dir,
        entries: await fsPromises
          .readdir(dir, { withFileTypes: true })
          .catch(() => []),
      })),
    );
    for (const { dir, entries } of listings) {
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) dirQueue.push(full);
        else if (e.isFile()) fileQueue.push(full);
      }
    }
  }

  for (let head = 0; head < fileQueue.length; head += DIR_SIZE_STAT_CONCURRENCY) {
    const batch = fileQueue.slice(head, head + DIR_SIZE_STAT_CONCURRENCY);
    const stats = await Promise.all(
      batch.map((f) => fsPromises.stat(f).catch(() => null)),
    );
    for (const st of stats) {
      if (st?.isFile()) total += st.size;
    }
  }
  return total;
}

export interface RetainedBackupDirInfo {
  fingerprint: string;
  libraryId: number;
  folderPath: string;
  rootPath: string;
  rootIdentity: string | null;
  absPath: string;
  bytes: number;
  stat: fs.BigIntStats;
}

const retainedPlans = previewPlans();
function retainedFingerprint(dirs: RetainedBackupDirInfo[]) {
  const items = dirs.map(d => JSON.stringify([d.libraryId,d.rootIdentity,d.absPath,d.fingerprint])).sort();
  return createHash('sha256').update(JSON.stringify(items)).digest('hex');
}

const CLEANABLE_RETAINED_DIR_PREFIXES = [
  '.lumina-retained-original-',
  '.lumina-retained-folder-',
];

function isCleanableRetainedDir(name: string): boolean {
  return CLEANABLE_RETAINED_DIR_PREFIXES.some((p) => name.startsWith(p));
}

function knownRetainedDirectory(db: DatabaseSync, library: number, root: string, dir: string, stat: fs.BigIntStats) {
  if (path.basename(path.dirname(dir)) !== '.lumina-originals') return true;
  const rel = path.relative(root, dir).split(path.sep).join('/');
  return !!db.prepare('SELECT 1 FROM superseded_edits WHERE library_id=? AND rel_dir=? AND revision=?')
    .get(library, rel, fileRevision(stat));
}

export async function scanRetainedBackupsInLibraries(
  db: DatabaseSync,
  allowedLibraryIds?: number[] | null,
  minAgeMs = 60_000,
  unlockedKeys?: ReadonlySet<string>,
  publishPlan = true,
): Promise<{
  retainedPlanId?: string;
  retainedBytes: number;
  retainedDirCount: number;
  unverifiedOriginals: string[];
  dirs: RetainedBackupDirInfo[];
}> {
  if (allowedLibraryIds !== null && allowedLibraryIds !== undefined) {
    return { retainedBytes: 0, retainedDirCount: 0, dirs: [], unverifiedOriginals: [] };
  }
  const privacyRules = listFolderPrivacyRules(db);
  const libs = db
    .prepare('SELECT id, root_path, root_identity FROM libraries')
    .all() as Array<{
    id: number | bigint;
    root_path: string;
    root_identity: string | null;
  }>;
  const dirs: RetainedBackupDirInfo[] = [];
  const unverifiedOriginals: string[] = [];
  let retainedBytes = 0;
  const cutoff = Date.now() - minAgeMs;
  const containsEditOriginal = createOriginalDirectoryGuard(db);

  const addCandidate = async (
    libraryId: number,
    rootPath: string,
    rootIdentity: string | null,
    folderPath: string,
    absPath: string,
  ) => {
    if (isPathActiveInTransfer(absPath) || containsEditOriginal(absPath)) return;
    const stat = await fsPromises.lstat(absPath, { bigint: true }).catch(() => null);
    if (!stat?.isDirectory() || (minAgeMs > 0 && Number(stat.mtimeMs) > cutoff)) return;
    if (!knownRetainedDirectory(db, libraryId, rootPath, absPath, stat)) {
      unverifiedOriginals.push(absPath);
      return;
    }
    const snapshot = await retainedSnapshot(db,rootPath,absPath).catch(() => null);
    if (!snapshot) {
      unverifiedOriginals.push(absPath);
      return;
    }
    const {bytes,fingerprint} = snapshot;
    if (bytes > 0) {
      dirs.push({ libraryId, folderPath, rootPath, rootIdentity, absPath, bytes, stat, fingerprint });
      retainedBytes += bytes;
    }
  };

  const walk = async (
    libraryId: number,
    rootPath: string,
    rootIdentity: string | null,
    curDir: string,
    relFolderPath: string,
    depth: number,
  ) => {
    if (depth > 16) return;
    if (
      getBlockingLockRule(privacyRules, libraryId, relFolderPath, unlockedKeys)
    ) {
      return;
    }
    const entries = await fsPromises
      .readdir(curDir, { withFileTypes: true })
      .catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue;
      const full = path.join(curDir, e.name);
      if (isCleanableRetainedDir(e.name)) {
        await addCandidate(libraryId, rootPath, rootIdentity, relFolderPath, full);
        continue;
      }
      if (e.name === '.lumina-originals') {
        // Edits create unique revision directories. Leave directly stored legacy originals alone.
        const revisions = await fsPromises.readdir(full, { withFileTypes: true }).catch(() => []);
        for (const revision of revisions) {
          if (revision.isDirectory() &&
            (revision.name.startsWith('rotation-') || revision.name.startsWith('revert-'))) {
            await addCandidate(libraryId, rootPath, rootIdentity, relFolderPath, path.join(full, revision.name));
          }
        }
        continue;
      }
      if (e.name.startsWith('.')) continue;
      const nextRel = relFolderPath ? `${relFolderPath}/${e.name}` : e.name;
      await walk(libraryId, rootPath, rootIdentity, full, nextRel, depth + 1);
    }
  };

  for (const lib of libs) {
    const libraryId = toNumber(lib.id);
    const rootPath = String(lib.root_path);
    if (!rootAvailable(rootPath, lib.root_identity)) continue;
    await walk(libraryId, rootPath, lib.root_identity, rootPath, '', 0);
  }

  return {
    retainedPlanId: publishPlan ? retainedPlans.issue(db,retainedFingerprint(dirs)) : undefined,
    retainedBytes,
    retainedDirCount: dirs.length,
    unverifiedOriginals,
    dirs,
  };
}

export async function cleanRetainedBackupsInLibraries(
  db: DatabaseSync,
  scanner: ScanManager,
  planId: string,
  minAgeMs = 60_000,
  unlockedKeys?: ReadonlySet<string>,
  assertAccess?: (libraryId: number, folderPath: string) => void,
): Promise<{ cleanedCount: number; freedBytes: number; errors: string[] }> {
  const scanned = await scanRetainedBackupsInLibraries(
    db,
    null,
    minAgeMs,
    unlockedKeys,
    false,
  );
  if (!retainedPlans.consume(db,planId,retainedFingerprint(scanned.dirs))) {
    throw new FolderOperationError('留底清单已过期、内容已变化或图库副本不可用，请重新核验',409);
  }
  if (scanned.dirs.length === 0) {
    return { cleanedCount: 0, freedBytes: 0, errors: [] };
  }
  const libIds = Array.from(new Set(scanned.dirs.map((d) => d.libraryId)));
  const allowedRoots = Array.from(new Set(scanned.dirs.map((d) => d.rootPath)));
  const dirByPath = new Map(scanned.dirs.map((d) => [d.absPath, d]));
  const containsEditOriginal = createOriginalDirectoryGuard(db);

  const res = await scanner.withWatchSuppressed(libIds, () =>
    moveFilesToOsTrash(
      scanned.dirs.map((d) => d.absPath),
      allowedRoots,
      async (file) => {
        const info = dirByPath.get(file);
        if (!info || (await retainedSnapshot(db,info.rootPath,file))?.fingerprint !== info.fingerprint) {
          throw new Error('留底文件已变化或缺少在线副本，已保留，请重新核验');
        }
        const current = await fsPromises.lstat(file, { bigint: true });
        if (
          !info ||
          !rootAvailable(info.rootPath, info.rootIdentity) ||
          isPathActiveInTransfer(file) ||
          containsEditOriginal(file) ||
          !knownRetainedDirectory(db, info.libraryId, info.rootPath, file, current) ||
          !current.isDirectory() ||
          current.dev !== info.stat.dev ||
          current.ino !== info.stat.ino ||
          current.mtimeNs !== info.stat.mtimeNs ||
          current.ctimeNs !== info.stat.ctimeNs
        ) {
          throw new Error('目录正在使用中或所在磁盘状态已变化');
        }
        assertAccess?.(info.libraryId, info.folderPath);
      },
    ),
  );

  const trashedSet = new Set(res.trashed);
  let freedBytes = 0;
  for (const d of scanned.dirs) {
    if (!trashedSet.has(d.absPath)) continue;
    freedBytes += d.bytes;
    if (path.basename(path.dirname(d.absPath)) === '.lumina-originals') {
      db.prepare('DELETE FROM superseded_edits WHERE library_id=? AND rel_dir=? AND revision=?')
        .run(d.libraryId, path.relative(d.rootPath, d.absPath).split(path.sep).join('/'), fileRevision(d.stat));
    }
  }
  invalidateFolderTreeCache();
  return {
    cleanedCount: res.trashed.length,
    freedBytes,
    errors: res.errors,
  };
}
