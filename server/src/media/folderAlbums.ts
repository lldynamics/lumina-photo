import { indexedSourceHash, snapshotPrimaryHash } from '../db/restoreIdentity.js';
import { createHash } from 'node:crypto';
import { previewPlans } from '../services/previewPlans.js';
import { retainedSnapshot } from './retainedSnapshot.js';
import { mobileMoveBinder } from '../db/mobileVersion.js';
import { privacyCaseFold, privacyExactPath, replaceFolderPrefix } from '../db/privacyCaseFold.js';
import { fileIdentity, fileMtimeMs, fileRevision, isAppleDoubleFile } from './hash.js';
import { folderMoveJournal } from './folderMoveRecovery.js';
import { trashMedia } from './trashIdentity.js';
import { retainedFileLookup, rootAvailable } from './libraryRoots.js';
import {
  isPathActiveInTransfer,
  moveDirectoryAndRecord,
  transferMediaFiles,
} from './fileTransfer.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { cloneMediaRow, recomputeOrganizedFlag, syncMediaFts, syncMediaFtsBatch } from '../db/queries.js';
import type {
  FolderAlbumNode,
  LibraryFolderTree,
  MoveToFolderResult,
} from '../types.js';
import {
  directLibraryFolderPath,
  folderAncestors,
  canonicalizeLibraryFolderPathById,
  folderPrivacyKey,
  getBlockingLockRule,
  getFolderPrivacyState,
  isCaseInsensitiveDirectory,
  listFolderPrivacyRules,
} from './folderPrivacy.js';
import { classifyFile, isIgnoredEntryName } from './formats.js';
import { computeQuickHash } from './hash.js';
import {
  assertRealPathInsideRoot,
  moveFilesToOsTrash,
  resolveSafeMediaPath,
  UnsafePathError,
} from './osTrash.js';
import { FolderOperationError, normalizeFolderPath } from './folderPath.js';
import type { ScanManager } from './scanner.js';

export { FolderOperationError, normalizeFolderPath };

const FOLDER_CACHE_TTL_MS = 30_000;
const DISK_WALK_CONCURRENCY = 8;
const DIR_SIZE_STAT_CONCURRENCY = 32;
let diskFoldersCacheGen = 0;
const diskFoldersCache = new Map<
  string,
  { folders: string[]; expiresAt: number }
>();
const diskFoldersInFlight = new Map<
  string,
  { gen: number; promise: Promise<string[]> }
>();

export function invalidateFolderTreeCache(rootPath?: string): void {
  diskFoldersCacheGen += 1;
  if (!rootPath) {
    diskFoldersCache.clear();
    diskFoldersInFlight.clear();
    return;
  }
  const resolved = path.resolve(rootPath);
  diskFoldersCache.delete(resolved);
  diskFoldersInFlight.delete(resolved);
}

export function sanitizeFolderSegment(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.startsWith('.') ||
    /[\\/\0]/.test(trimmed)
  ) {
    throw new FolderOperationError(
      '文件夹名称不合法，不能包含斜杠或以点开头',
      400,
    );
  }
  return trimmed;
}

export function resolveSafeFolderDir(
  libraryRoot: string,
  folderPath: string,
): string {
  const rootResolved = path.resolve(libraryRoot);
  const clean = normalizeFolderPath(folderPath);
  if (!clean) {
    try {
      assertRealPathInsideRoot(rootResolved, rootResolved, true);
    } catch (err) {
      if (err instanceof UnsafePathError) {
        throw new FolderOperationError(err.message, 403);
      }
      throw err;
    }
    return rootResolved;
  }
  const target = path.resolve(rootResolved, clean);
  const relative = path.relative(rootResolved, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new FolderOperationError('目标路径超出图库根目录范围', 403);
  }
  let component = rootResolved;
  for (const part of relative.split(path.sep)) {
    component = path.join(component, part);
    const info = fs.lstatSync(component, { throwIfNoEntry: false });
    if (!info) break;
    if (info.isSymbolicLink()) throw new FolderOperationError('文件夹路径包含符号链接', 403);
  }
  try {
    assertRealPathInsideRoot(rootResolved, target, false);
  } catch (err) {
    if (err instanceof UnsafePathError) {
      throw new FolderOperationError('拒绝访问超出图库根目录的符号链接路径', 403);
    }
    throw err;
  }
  return target;
}

async function collectDiskFolders(rootPath: string): Promise<string[]> {
  const rootResolved = path.resolve(rootPath);
  const cached = diskFoldersCache.get(rootResolved);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.folders;
  }

  const startGen = diskFoldersCacheGen;
  const existing = diskFoldersInFlight.get(rootResolved);
  if (existing && existing.gen === startGen) {
    return existing.promise;
  }

  const walkPromise = (async (): Promise<string[]> => {
    const folders: string[] = [];
    if (!fs.existsSync(rootResolved)) return folders;

    const queue: Array<{ absDir: string; relDir: string; depth: number }> = [
      { absDir: rootResolved, relDir: '', depth: 0 },
    ];
    let head = 0;
    let activeWorkers = 0;

    await new Promise<void>((resolve) => {
      const pump = () => {
        while (activeWorkers < DISK_WALK_CONCURRENCY && head < queue.length) {
          const item = queue[head++];
          if (item.depth > 24) continue;
          activeWorkers++;
          void fsPromises
            .readdir(item.absDir, { withFileTypes: true })
            .catch(() => [])
            .then((dirents) => {
              for (const d of dirents) {
                if (d.isSymbolicLink() || !d.isDirectory()) continue;
                if (d.name.startsWith('.') || isIgnoredEntryName(d.name)) continue;
                const nextRel = item.relDir ? `${item.relDir}/${d.name}` : d.name;
                folders.push(nextRel);
                if (item.depth + 1 <= 24) {
                  queue.push({
                    absDir: path.join(item.absDir, d.name),
                    relDir: nextRel,
                    depth: item.depth + 1,
                  });
                }
              }
            })
            .finally(() => {
              activeWorkers--;
              pump();
            });
        }
        if (head >= queue.length && activeWorkers === 0) {
          resolve();
        }
      };
      pump();
    });

    folders.sort();
    if (diskFoldersCacheGen === startGen) {
      diskFoldersCache.set(rootResolved, {
        folders,
        expiresAt: Date.now() + FOLDER_CACHE_TTL_MS,
      });
    }
    return folders;
  })();

  const flight = { gen: startGen, promise: walkPromise };
  diskFoldersInFlight.set(rootResolved, flight);
  try {
    return await walkPromise;
  } finally {
    if (diskFoldersInFlight.get(rootResolved) === flight) {
      diskFoldersInFlight.delete(rootResolved);
    }
  }
}

export async function buildFolderAlbumTrees(
  db: DatabaseSync,
  unlocks?: ReadonlySet<string> | (() => ReadonlySet<string>),
  allowedLibraryIds: number[] | null = null,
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
      rootPath,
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

function getLibraryRow(
  db: DatabaseSync,
  libraryId: number,
): { id: number; name: string; rootPath: string; rootIdentity: string | null } {
  const row = db
    .prepare('SELECT id, name, root_path, root_identity FROM libraries WHERE id = ?')
    .get(libraryId) as
    | { id: number | bigint; name: string; root_path: string; root_identity: string | null }
    | undefined;
  if (!row) {
    throw new FolderOperationError('图库目录不存在', 404);
  }
  if (!rootAvailable(row.root_path, row.root_identity)) throw new FolderOperationError('图库原磁盘未连接', 409);
  return {
    id: toNumber(row.id),
    name: row.name,
    rootPath: row.root_path,
    rootIdentity: row.root_identity,
  };
}

export function clearDeletedFoldersForActiveWrite(
  db: DatabaseSync,
  libraryId: number,
  folderPathRaw: string,
): void {
  const folderPath = folderPathRaw ? normalizeFolderPath(folderPathRaw) : '';
  if (!folderPath) return;
  try {
    const segs = folderPath.split('/');
    const delStmt = db.prepare(
      'DELETE FROM deleted_folders WHERE library_id = ? AND folder_path = ?',
    );
    for (let i = 1; i <= segs.length; i++) {
      delStmt.run(libraryId, segs.slice(0, i).join('/'));
    }
  } catch {
    // ignore if table not present in synthetic DBs
  }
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

export async function renameFolderAlbum(
  db: DatabaseSync,
  scanner: ScanManager,
  libraryId: number,
  folderPathRaw: string,
  newNameRaw: string,
  checkAccess?: (source: string, target: string) => void,
): Promise<{ folderPath: string }> {
  const lib = getLibraryRow(db, libraryId);
  const source = directLibraryFolderPath(lib.rootPath, folderPathRaw);
  if (!source) throw new FolderOperationError('不能重命名图库根目录', 400);
  const dir = path.posix.dirname(source);
  const cleanName = sanitizeFolderSegment(newNameRaw);
  const target = dir === '.' ? cleanName : `${dir}/${cleanName}`;
  await relocateFolder(db, scanner, libraryId, source, libraryId, target, checkAccess);
  return { folderPath: target };
}

export async function moveFolderAlbum(
  db: DatabaseSync, scanner: ScanManager, libraryId: number, folderPathRaw: string,
  targetLibraryId: number, targetParentPathRaw: string,
  checkAccess?: (source: string, target: string) => void,
  onMovedIds?: (ids: number[]) => void,
): Promise<{ libraryId: number; folderPath: string }> {
  const srcLib = getLibraryRow(db, libraryId);
  const dstLib = getLibraryRow(db, targetLibraryId);
  const source = directLibraryFolderPath(srcLib.rootPath, folderPathRaw);
  if (!source) throw new FolderOperationError('不能移动图库根目录', 400);
  const parent = targetParentPathRaw
    ? directLibraryFolderPath(dstLib.rootPath, targetParentPathRaw)
    : '';
  const target = parent
    ? `${parent}/${path.posix.basename(source)}`
    : path.posix.basename(source);
  await relocateFolder(db, scanner, libraryId, source, targetLibraryId, target, checkAccess, onMovedIds);
  return { libraryId: targetLibraryId, folderPath: target };
}

const pathSql = (root: string) => isCaseInsensitiveDirectory(root) ? 'lumina_privacy_fold' : 'lumina_privacy_exact';
function subtreeSql(fold: string, column = 'folder_path') {
  return `(${fold}(${column}) = ${fold}(?) OR instr(${fold}(${column}), ${fold}(?) || '/') = 1)`;
}

async function relocateFolder(
  db: DatabaseSync, scanner: ScanManager, sourceId: number, sourceRaw: string, targetId: number, target: string,
  checkAccess?: (source: string, target: string) => void,
  onMovedIds?: (ids: number[]) => void,
) {
  const from = getLibraryRow(db, sourceId), to = getLibraryRow(db, targetId);
  const source = directLibraryFolderPath(from.rootPath, sourceRaw);
  const assertAccess = () => checkAccess?.(source, target);
  assertAccess();
  if (sourceId === targetId && source === target) return;
  const src = resolveSafeFolderDir(from.rootPath, source), dest = resolveSafeFolderDir(to.rootPath, target);
  scanner.assertFolderOutsideAppStorage(src);
  scanner.assertFolderOutsideAppStorage(dest);
  const srcStat = fs.lstatSync(src, { throwIfNoEntry: false });
  if (!srcStat?.isDirectory()) throw new FolderOperationError('源相册文件夹不存在', 404);
  const destStat = fs.lstatSync(dest, { throwIfNoEntry: false });
  const isCaseOnlyRename = Boolean(
    sourceId === targetId &&
      source !== target &&
      privacyCaseFold(source) === privacyCaseFold(target) &&
      destStat &&
      destStat.dev === srcStat.dev &&
      destStat.ino === srcStat.ino,
  );
  const within = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (!isCaseOnlyRename && within(src, dest)) throw new FolderOperationError('不能将相册移动到自身或子相册下', 400);
  for (const lib of db.prepare('SELECT id, root_path FROM libraries').all()) {
    const root = String(lib.root_path);
    const canonical = fs.existsSync(root) ? fs.realpathSync.native(root) : path.resolve(root);
    for (const [id, dir] of [[sourceId, src], [targetId, dest]] as const) {
      if (Number(lib.id) !== id && (within(canonical, dir) || within(dir, canonical)))
        throw new FolderOperationError('目录与另一个已登记图库重叠，已保留原位置', 409);
    }
  }
  // Include offline media, custom covers, privacy rules, folder shares and pending deleted folders.
  const checkCond = subtreeSql(pathSql(to.rootPath));
  const reserved = db.prepare(`SELECT 1 FROM media WHERE library_id=? AND ${checkCond}
    UNION ALL SELECT 1 FROM folder_covers WHERE library_id=? AND ${checkCond}
    UNION ALL SELECT 1 FROM folder_privacy WHERE library_id=? AND ${checkCond}
    UNION ALL SELECT 1 FROM shares WHERE share_type='folder' AND library_id=? AND ${checkCond}
    UNION ALL SELECT 1 FROM deleted_folders WHERE library_id=? AND ${checkCond} LIMIT 1`);
  const checkTarget = () => {
    if (isCaseOnlyRename) return;
    if (reserved.get(targetId,target,target,targetId,target,target,targetId,target,target,targetId,target,target,targetId,target,target))
      throw new FolderOperationError('目标文件夹仍有图库记录，请选择其他名称', 409);
  };
  checkTarget();
  const fold = pathSql(from.rootPath);
  const normalize = fold === 'lumina_privacy_fold' ? privacyCaseFold : privacyExactPath;
  const srcMatchCond = subtreeSql(fold);
  const copied = new Map<string, { key: string; revision: string; mtime: number; hash?: string }>();
  const originalDirs = new Set<string>();
  const journal = folderMoveJournal(db, src, dest, sourceId, targetId, (rel, st, hash) => {
    // Reuse the verified target inventory instead of rereading a large tree
    // synchronously in the catalog transaction.
    copied.set(normalize(rel), { key: `${st.dev}:${st.ino}`, revision: fileRevision(st), mtime: Math.round(fileMtimeMs(st)), hash });
  });
  const copiedHashes: Array<{ id: number; relPath: string; quickHash: string; mtime: number; hash: string }> = [];
  const captureSourceHashes = async () => {
    const originals = db.prepare(`SELECT m.*,l.root_path,l.root_identity FROM media m JOIN libraries l ON l.id=m.library_id
      WHERE library_id=? AND ${srcMatchCond} AND deleted_at IS NULL AND full_hash IS NULL
      AND quick_hash IS NOT NULL`).all(sourceId, source, source);
    const dirs = db.prepare(`SELECT rel_dir,revision FROM superseded_edits WHERE library_id=? AND ${subtreeSql(fold,'rel_dir')}`)
      .all(sourceId,source,source);
    for (const dir of dirs) {
      const entry = await fsPromises.lstat(resolveSafeMediaPath(from.rootPath, String(dir.rel_dir)), { bigint: true }).catch(() => null);
      if (entry?.isDirectory() && fileRevision(entry) === dir.revision) originalDirs.add(String(dir.rel_dir));
    }
    for (const row of originals) {
      const hash = await snapshotPrimaryHash(row);
      if (hash) copiedHashes.push({ id: toNumber(row.id), relPath: String(row.rel_path),
        quickHash: String(row.quick_hash), mtime: toNumber(row.mtime_ms), hash });
    }
  };
  await scanner.withWatchSuppressed([sourceId, targetId], () => moveDirectoryAndRecord(src, dest, (copiedFrom) => {
    withTransaction(db, () => {
      assertAccess();
      checkTarget();
      if (copiedHashes.length) {
        const remember = db.prepare(`UPDATE media SET full_hash=? WHERE id=? AND library_id=? AND rel_path=?
          AND mtime_ms=? AND quick_hash=? AND full_hash IS NULL`);
        for (const row of copiedHashes) remember.run(row.hash, row.id, sourceId, row.relPath, row.mtime, row.quickHash);
      }
      const ids = db.prepare(`SELECT id FROM media WHERE library_id=? AND ${srcMatchCond}`)
        .all(sourceId, source, source).map(row => toNumber(row.id));
      const now = new Date().toISOString();
      const prefix = source + '/';
      if (copiedFrom) {
        const media = db.prepare(`SELECT m.id,m.rel_path,m.full_hash,m.live_photo_rel_path,lf.motion_hash
          FROM media m LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
          WHERE m.library_id=? AND ${srcMatchCond}`).all(sourceId,source,source);
        const refresh = db.prepare('UPDATE media SET indexed_file_key=?,indexed_file_revision=?,mtime_ms=COALESCE(?,mtime_ms) WHERE id=?');
        const refreshLive = db.prepare('UPDATE live_fingerprints SET mtime_ms=COALESCE(?,mtime_ms),file_revision=? WHERE media_id=?');
        const bindMobile = mobileMoveBinder(db);
        for (const row of media) {
          const destination = copied.get(normalize(replaceFolderPrefix(String(row.rel_path), '', source)));
          const verified = destination?.hash && destination.hash === row.full_hash ? destination : undefined;
          const liveDest = row.live_photo_rel_path ? copied.get(normalize(replaceFolderPrefix(String(row.live_photo_rel_path), '', source))) : undefined;
          const liveVerified = liveDest?.hash && liveDest.hash === row.motion_hash ? liveDest : undefined;
          const restoreMobile = bindMobile(toNumber(row.id),verified?.hash,liveVerified?.hash);
          refresh.run(verified?.key ?? null, verified?.revision ?? null, verified?.mtime ?? null, row.id);
          if (row.live_photo_rel_path && row.motion_hash) {
            refreshLive.run(liveVerified?.mtime ?? null, liveVerified?.revision ?? null, row.id);
          }
          restoreMobile?.();
        }
        const updateDir = db.prepare('UPDATE superseded_edits SET revision=? WHERE library_id=? AND rel_dir=?');
        for (const dir of originalDirs) {
          const destination = copied.get(normalize(replaceFolderPrefix(dir, '', source)));
          if (destination && !destination.hash) updateDir.run(destination.revision, sourceId, dir);
        }
      }
      const livePrefixExpr = `instr(${fold}(live_photo_rel_path), ${fold}(?))=1`;
      db.prepare(`UPDATE media SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?),
        rel_path=lumina_replace_folder_prefix(rel_path,?,?),
        live_photo_rel_path=CASE WHEN ${livePrefixExpr} THEN lumina_replace_folder_prefix(live_photo_rel_path,?,?)
          ELSE live_photo_rel_path END, updated_at=? WHERE library_id=? AND ${srcMatchCond}`)
        .run(targetId,target,source,target,source,prefix,target,source,now,sourceId,source,source);
      const originalPrefix = `instr(${fold}(backup_rel_path), ${fold}(?))=1`;
      db.prepare(`UPDATE superseded_edits SET library_id=?,rel_dir=lumina_replace_folder_prefix(rel_dir,?,?)
        WHERE library_id=? AND ${subtreeSql(fold,'rel_dir')}`).run(targetId,target,source,sourceId,source,source);
      db.prepare(`UPDATE edit_originals SET backup_library_id=?, backup_rel_path=lumina_replace_folder_prefix(backup_rel_path,?,?)
        WHERE backup_library_id=? AND ${originalPrefix}`).run(targetId, target, source, sourceId, prefix);
      db.prepare(`UPDATE folder_covers SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?), updated_at=?
        WHERE library_id=? AND ${srcMatchCond}`).run(targetId,target,source,now,sourceId,source,source);
      db.prepare(`UPDATE folder_privacy SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?), updated_at=?
        WHERE library_id=? AND ${srcMatchCond}`).run(targetId,target,source,now,sourceId,source,source);
      if (copiedFrom) {
        // Cross-volume moves create new inodes. Only transfer a grant when its
        // saved identity matches the original parked by the move journal.
        const shares = db.prepare(`SELECT id, folder_path, folder_identity FROM shares
          WHERE share_type='folder' AND library_id=? AND ${srcMatchCond}`).all(sourceId, source, source);
        const update = db.prepare('UPDATE shares SET folder_identity=? WHERE id=?');
        for (const share of shares) {
          const nested = replaceFolderPrefix(String(share.folder_path), '', source);
          const oldIdentity = sharedFolderIdentity(copiedFrom, nested);
          const newIdentity = oldIdentity && oldIdentity === share.folder_identity
            ? sharedFolderIdentity(dest, nested) : null;
          update.run(newIdentity, share.id);
        }
      }
      db.prepare(`UPDATE shares SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?)
        WHERE share_type='folder' AND library_id=? AND ${srcMatchCond}`).run(targetId,target,source,sourceId,source,source);
      db.prepare(`UPDATE deleted_folders SET library_id=?, folder_path=lumina_replace_folder_prefix(folder_path,?,?)
        WHERE library_id=? AND ${srcMatchCond}`).run(targetId,target,source,sourceId,source,source);
      const ingestTargetCond = subtreeSql(fold,'target_folder_path');
      db.prepare(`UPDATE ingest_watchers SET target_library_id=?, target_folder_path=lumina_replace_folder_prefix(target_folder_path,?,?), updated_at=?
        WHERE target_library_id=? AND ${ingestTargetCond}`).run(targetId,target,source,now,sourceId,source,source);
      if (!isCaseOnlyRename) {
        clearDeletedFoldersForActiveWrite(db, targetId, target);
      }
      syncMediaFtsBatch(db, ids);
      journal.commit();
      onMovedIds?.(ids);
    });
  }, journal, captureSourceHashes, assertAccess)).catch(error => {
    if (error.code === 'EEXIST') throw new FolderOperationError('目标文件夹已存在', 409);
    throw error;
  });
  invalidateFolderTreeCache(from.rootPath);
  invalidateFolderTreeCache(to.rootPath);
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
            (e.name.startsWith('.lumina-retained-original-') && !await retainedSnapshot(db, root, full)) ||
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

export function sharedFolderIdentity(root: string, folder: string): string | null {
  try {
    const target = folder ? resolveSafeMediaPath(root, folder) : root;
    const stat = fs.lstatSync(target, { bigint: true });
    return stat.isDirectory() && stat.ino !== 0n ? `v1:${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : null;
  } catch {
    return null;
  }
}

function retireFolderShares(db: DatabaseSync, libraryId: number, folder: string, root: string) {
  const fold = pathSql(root);
  db.prepare(`DELETE FROM shares WHERE share_type='folder' AND library_id=?
    AND (${fold}(folder_path)=${fold}(?) OR instr(${fold}(folder_path), ${fold}(?))=1)`)
    .run(libraryId, folder, folder + '/');
}

export async function deleteFolderAlbum(
  db: DatabaseSync,
  scanner: ScanManager,
  libraryId: number,
  folderPathRaw: string,
  mode: 'empty_only' | 'trash_contents',
  options: { protectRetained?: boolean; assertAccess?: () => void; onTrashedIds?: (ids: number[]) => void } = {},
): Promise<{ trashedMediaCount: number; removedDir: boolean }> {
  const lib = getLibraryRow(db, libraryId);
  const folderPath = canonicalizeLibraryFolderPathById(db, libraryId, folderPathRaw);
  if (!folderPath) {
    throw new FolderOperationError('不能删除图库根目录', 400);
  }

  options.assertAccess?.();
  const absDir = resolveSafeFolderDir(lib.rootPath, folderPath);
  scanner.assertFolderOutsideAppStorage(absDir);
  const condition = subtreeSql(pathSql(lib.rootPath));
  const active = db.prepare(`SELECT id FROM media WHERE deleted_at IS NULL AND library_id = ?
    AND ${condition}`).all(libraryId, folderPath, folderPath);
  const activeCount = active.length;

  if (activeCount > 0 && mode === 'empty_only') {
    throw new FolderOperationError(
      `该相册文件夹下还有 ${activeCount} 个文件，请先移走或选择连同内容移入回收站`,
      409,
    );
  }

  const nowIso = new Date().toISOString();
  const activeIds = active.map(row => toNumber(row.id));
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
  const trashed = await trashMedia(db, activeIds, nowIso, options.assertAccess,
    undefined, undefined, undefined, markFolder);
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
            containsEditOriginal(absDir) || isPathActiveInTransfer(absDir)) {
            throw new Error('目录内容或所在磁盘已改变，已停止清理');
          }
          options.assertAccess?.();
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
          }).catch(() => {});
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

export async function moveOrCopyMediaToFolder(
  db: DatabaseSync,
  cfg: AppConfig,
  scanner: ScanManager,
  mediaIds: number[],
  targetLibraryId: number,
  targetFolderPathRaw: string,
  mode: 'move' | 'copy',
  assertDestination?: (folderPath: string) => void,
  assertSource?: (id: number) => void,
  markOrganized = false,
): Promise<MoveToFolderResult> {
  const uniqueIds = Array.from(
    new Set(mediaIds.filter((id) => Number.isInteger(id) && id > 0)),
  );
  if (uniqueIds.length === 0) {
    throw new FolderOperationError('请至少选择一张照片或视频', 400);
  }

  const dstLib = getLibraryRow(db, targetLibraryId);
  const targetFolderPath = targetFolderPathRaw
    ? directLibraryFolderPath(dstLib.rootPath, targetFolderPathRaw)
    : '';
  const destDir = resolveSafeFolderDir(dstLib.rootPath, targetFolderPath);
  assertDestination?.(targetFolderPath);
  await fsPromises.mkdir(destDir, { recursive: true });

  const rows = db
    .prepare(
      `
      SELECT m.*, l.root_path, l.root_identity
      FROM media m
      JOIN libraries l ON l.id = m.library_id
      WHERE m.id IN (SELECT value FROM json_each(?)) AND m.deleted_at IS NULL
      `,
    )
    .all(JSON.stringify(uniqueIds));

  const involvedLibs = new Set<number>([targetLibraryId]);
  const involvedRoots = new Set<string>([dstLib.rootPath]);
  for (const r of rows) {
    involvedLibs.add(toNumber(r.library_id));
    involvedRoots.add(String(r.root_path));
  }

  const destinationReserved = retainedFileLookup(db, new Set());
  const currentId = new Set<number>();
  const referencedElsewhere = retainedFileLookup(db, currentId);
  let movedCount = 0;
  let copiedCount = 0;
  let skippedCount = 0;
  const errors: string[] = [];

  const updateMovedStmt = db.prepare(`
    UPDATE media
    SET library_id = ?, folder_path = ?, rel_path = ?, filename = ?,
        mtime_ms = ?, full_hash = ?, indexed_file_key = ?, indexed_file_revision = ?, live_photo_rel_path = ?, missing_since = NULL, updated_at = ?
    WHERE id = ? AND library_id = ? AND rel_path = ? AND deleted_at IS NULL
  `);

  await scanner.withWatchSuppressed(Array.from(involvedLibs), async () => {
    for (const row of rows) {
      const id = toNumber(row.id);
      const srcLibId = toNumber(row.library_id);
      const srcFolder = String(row.folder_path);
      const srcFilename = String(row.filename);
      const srcRoot = String(row.root_path);
      const srcRel = String(row.rel_path);
      const liveRel =
        row.live_photo_rel_path === null
          ? null
          : String(row.live_photo_rel_path);

      if (
        mode === 'move' &&
        srcLibId === targetLibraryId &&
        srcFolder === targetFolderPath
      ) {
        skippedCount++;
        continue;
      }

      try {
        const checkAccess = () => {
          assertDestination?.(targetFolderPath);
          assertSource?.(id);
          if (!db.prepare(`SELECT 1 FROM media WHERE id=? AND library_id=? AND rel_path=? AND deleted_at IS NULL
            AND indexed_file_revision IS ? AND live_photo_rel_path IS ?`)
            .get(id, srcLibId, srcRel, row.indexed_file_revision ?? null, liveRel)) throw new FolderOperationError('来源已变化，请刷新后重试', 409);
        };
        checkAccess();
        if (!rootAvailable(dstLib.rootPath, dstLib.rootIdentity)) throw new Error('目标图库原磁盘未连接');
        if (!rootAvailable(srcRoot, row.root_identity)) throw new Error('来源图库原磁盘未连接');
        const srcAbs = resolveSafeMediaPath(srcRoot, srcRel);
        if (!fs.existsSync(srcAbs)) {
          errors.push(`原文件不存在: ${srcFilename}`);
          continue;
        }

        const liveSrcAbs = liveRel
          ? resolveSafeMediaPath(srcRoot, liveRel)
          : null;
        currentId.clear();
        currentId.add(id);
        if (mode === 'move' && [srcAbs, liveSrcAbs].some(file => file && referencedElsewhere(fs.realpathSync(file)))) {
          throw new Error('原文件仍由其他索引引用，可复制到目标文件夹');
        }
        const indexedHash = await indexedSourceHash(row);
        if (!indexedHash) throw new Error('原片内容已变化，请重新扫描');
        // Check a stale revision before staging a copy, then verify the actual transferred bytes too.
        if (row.full_hash && fileRevision(await fsPromises.stat(srcAbs, { bigint: true })) !== row.indexed_file_revision &&
            (await fileIdentity(srcAbs)).hash !== indexedHash) throw new Error('原片内容已变化，请重新扫描');
        const motion = liveSrcAbs ? db.prepare('SELECT motion_hash,file_revision FROM live_fingerprints WHERE media_id=?').get(id) : undefined;
        const motionHash = motion?.motion_hash;
        if (liveSrcAbs && (!motionHash || (fileRevision(await fsPromises.stat(liveSrcAbs, { bigint: true })) !== motion?.file_revision &&
            (await fileIdentity(liveSrcAbs)).hash !== motionHash))) throw new Error('实况视频内容已变化，请重新扫描');
        await transferMediaFiles(srcAbs, liveSrcAbs, destDir, srcFilename, mode, async (primaryFilename, liveFilename, verifiedHashes) => {
          if (!rootAvailable(dstLib.rootPath, dstLib.rootIdentity) || !rootAvailable(srcRoot, row.root_identity)) {
            throw new Error('图库磁盘已更换');
          }
          if (indexedHash !== verifiedHashes[0]) throw new Error('原片内容已变化，请重新扫描');
          if (motionHash && verifiedHashes[1] !== motionHash) throw new Error('实况视频内容已变化，请重新扫描');
          const destAbs = path.join(destDir, primaryFilename);
          const nextRelPath = targetFolderPath
            ? `${targetFolderPath}/${primaryFilename}`
            : primaryFilename;

          const liveDestAbs = liveFilename
            ? path.join(destDir, liveFilename)
            : null;
          const nextLiveRelPath = liveFilename
            ? targetFolderPath
              ? `${targetFolderPath}/${liveFilename}`
              : liveFilename
            : null;

          if (mode === 'move') {
            const destStat = await fsPromises.stat(destAbs, { bigint: true });
            const destRevision = fileRevision(destStat);
            const destMtimeMs = Math.round(fileMtimeMs(destStat));
            const liveStat =
              liveDestAbs && fs.existsSync(liveDestAbs)
                ? await fsPromises.stat(liveDestAbs, { bigint: true })
                : null;
            const nowIso = new Date().toISOString();
            withTransaction(db, () => {
              checkAccess();
              const restoreMobile = mobileMoveBinder(db)(id,indexedHash,verifiedHashes[1]);
              const update = updateMovedStmt.run(
                targetLibraryId,
                targetFolderPath,
                nextRelPath,
                primaryFilename,
                destMtimeMs,
                indexedHash,
                `${destStat.dev}:${destStat.ino}`,
                destRevision,
                nextLiveRelPath,
                nowIso,
                id, srcLibId, srcRel,
              );
              if (update.changes !== 1) throw new Error('来源已变化，请刷新后重试');
              if (liveStat && verifiedHashes[1]) {
                db.prepare(
                  'INSERT OR REPLACE INTO live_fingerprints (media_id, motion_hash, mtime_ms, file_revision) VALUES (?, ?, ?, ?)',
                ).run(id, verifiedHashes[1], fileMtimeMs(liveStat), fileRevision(liveStat));
              }
              if (markOrganized) {
                db.prepare('UPDATE media SET manual_organized = 1 WHERE id = ?').run(id);
                recomputeOrganizedFlag(db, [id]);
              }
              restoreMobile?.();
              clearDeletedFoldersForActiveWrite(db, targetLibraryId, targetFolderPath);
              syncMediaFts(db, id);
            });
          } else {
            const destStat = await fsPromises.stat(destAbs, { bigint: true });
            const destFileSize = Number(destStat.size);
            const destMtimeMs = Math.round(fileMtimeMs(destStat));
            const destFileKey = `${destStat.dev}:${destStat.ino}`;
            const destRevision = fileRevision(destStat);
            const liveStat =
              liveDestAbs && fs.existsSync(liveDestAbs)
                ? await fsPromises.stat(liveDestAbs, { bigint: true })
                : null;
            const liveSize = liveStat ? Number(liveStat.size) : null;
            const quickHash = await computeQuickHash(destAbs, destFileSize);
            const fullHash = verifiedHashes[0];
            const classified = classifyFile(primaryFilename);
            const nowIso = new Date().toISOString();

            withTransaction(db, () => {
              checkAccess();
              const newId = cloneMediaRow(
                db,
                row,
                {
                  libraryId: targetLibraryId,
                  relPath: nextRelPath,
                  folderPath: targetFolderPath,
                  filename: primaryFilename,
                  mimeType: classified?.mimeType ?? String(row.mime_type),
                  fileSize: destFileSize,
                  mtimeMs: destMtimeMs,
                  quickHash,
                  fullHash,
                  indexedFileKey: destFileKey,
                  indexedFileRevision: destRevision,
                  livePhotoRelPath: nextLiveRelPath,
                  livePhotoSize: liveSize,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
                { copyTagsFromId: id },
              );
              if (liveStat && verifiedHashes[1]) {
                db.prepare(
                  'INSERT OR REPLACE INTO live_fingerprints (media_id, motion_hash, mtime_ms, file_revision) VALUES (?, ?, ?, ?)',
                ).run(newId, verifiedHashes[1], fileMtimeMs(liveStat), fileRevision(liveStat));
              }
              clearDeletedFoldersForActiveWrite(db, targetLibraryId, targetFolderPath);
              recomputeOrganizedFlag(db, [newId]);
              syncMediaFts(db, newId);
            });
          }
        }, destinationReserved, false, checkAccess);
        if (mode === 'move') movedCount++;
        else copiedCount++;
      } catch (err) {
        errors.push(`${srcFilename}: ${(err as Error).message}`);
      }
    }
  });

  for (const r of involvedRoots) {
    invalidateFolderTreeCache(r);
  }

  if (copiedCount > 0) {
    scanner.processPendingThumbnails().catch(() => {});
  }

  void cfg;
  return { movedCount, copiedCount, skippedCount, errors };
}
