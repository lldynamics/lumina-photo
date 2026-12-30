import fsPromises from 'node:fs/promises';
import { isIgnoredEntryName } from './formats.js';
import { debugFallback } from '../services/logger.js';
import { rootAvailable } from './libraryRoots.js';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import { isCaseInsensitiveDirectory } from './folderPrivacy.js';
import { assertRealPathInsideRoot, UnsafePathError } from './osTrash.js';
import { FolderOperationError, normalizeFolderPath } from './folderPath.js';

const FOLDER_CACHE_TTL_MS = 30_000;
export const DISK_WALK_CONCURRENCY = 8;
export const DIR_SIZE_STAT_CONCURRENCY = 32;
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

export function getLibraryRow(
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

const deletedFolderStmts = new WeakMap<DatabaseSync, { hasAny: StatementSync; del: StatementSync }>();

export function clearDeletedFoldersForActiveWrite(
  db: DatabaseSync,
  libraryId: number,
  folderPathRaw: string,
): void {
  const folderPath = folderPathRaw ? normalizeFolderPath(folderPathRaw) : '';
  if (!folderPath) return;
  try {
    let stmts = deletedFolderStmts.get(db);
    if (!stmts) {
      stmts = {
        hasAny: db.prepare('SELECT 1 FROM deleted_folders WHERE library_id = ? LIMIT 1'),
        del: db.prepare('DELETE FROM deleted_folders WHERE library_id = ? AND folder_path = ?'),
      };
      deletedFolderStmts.set(db, stmts);
    }
    if (!stmts.hasAny.get(libraryId)) return;
    const segs = folderPath.split('/');
    for (let i = 1; i <= segs.length; i++) {
      stmts.del.run(libraryId, segs.slice(0, i).join('/'));
    }
  } catch {
    // ignore if table not present in synthetic DBs
    debugFallback('folderAlbums.clearDeletionMarker');
  }
}

export const pathSql = (root: string) => isCaseInsensitiveDirectory(root) ? 'lumina_privacy_fold' : 'lumina_privacy_exact';
export function subtreeSql(fold: string, column = 'folder_path') {
  return `(${fold}(${column}) = ${fold}(?) OR instr(${fold}(${column}), ${fold}(?) || '/') = 1)`;
}

export async function collectDiskFolders(rootPath: string): Promise<string[]> {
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
