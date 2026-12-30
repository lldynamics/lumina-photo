import type fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { classifyFile, isIgnoredEntryName, type ClassifiedFile } from './formats.js';
import { appStorageExclusion } from './osTrash.js';
import { computeQuickHash } from './hash.js';

export interface DiscoveredFile {
  absPath: string;
  relPath: string;
  folderPath: string;
  filename: string;
  stemLower: string;
  classified: ClassifiedFile;
  stat: fs.BigIntStats;
}

export interface WatchScope {
  folder: string;
  stems: Set<string>;
}

export function mediaStem(filename: string): string {
  return path.parse(filename).name.toLowerCase();
}

export function toPosixRel(rel: string): string {
  return rel.split(path.sep).join('/');
}

export async function isConfirmedAbsentAsync(
  rootPath: string, realRoot: string, relPath: string, seen?: ReadonlySet<string>,
): Promise<boolean> {
  const file = path.join(rootPath, relPath);
  try {
    const st = await fsPromises.lstat(file);
    if (!st.isFile()) return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
  // A case-insensitive lookup can still open an old spelling. Require the
  // actual name from this disk walk before treating its old row as absent.
  const canonical = await fsPromises.realpath(file).catch(() => null);
  if (!canonical) return false;
  const actual = toPosixRel(path.relative(realRoot, canonical));
  return actual !== relPath && (!seen || seen.has(actual));
}

export function isSubdirIgnored(name: string): boolean {
  if (!name) return true;
  if (name.startsWith('.')) return true;
  return isIgnoredEntryName(name);
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await worker(items[idx], idx);
      }
    }),
  );
  return results;
}

export async function watchScope(db: DatabaseSync, cfg: AppConfig, libraryId: number, rootPath: string, paths: string[]): Promise<WatchScope | undefined> {
  const reserved = appStorageExclusion(rootPath, cfg);
  const realRoot = await fsPromises.realpath(rootPath);
  const elsewhere = db.prepare(`SELECT 1 FROM media WHERE library_id=? AND indexed_file_key=?
    AND rel_path<>? AND deleted_at IS NULL LIMIT 1`);
  const sameContent = db.prepare(`SELECT rel_path FROM media WHERE deleted_at IS NULL AND quick_hash IS NOT NULL
    AND quick_hash=? AND file_size=? AND +library_id=? AND rel_path<>? LIMIT 33`);
  const existing = db.prepare('SELECT indexed_file_key FROM media WHERE library_id=? AND rel_path=?');
  let scope: WatchScope | undefined;
  for (const file of paths) {
    const rel = toPosixRel(path.relative(rootPath, file));
    if (reserved?.(rel)) continue;
    const parts = rel.split('/');
    if (!rel || parts.some(isSubdirIgnored) || path.isAbsolute(rel)) return;
    const realFile = await fsPromises.realpath(file).catch(() => null);
    // Missing entries, directories, symlinks and moves need a complete reconciliation.
    if (!realFile || toPosixRel(path.relative(realRoot, realFile)) !== rel) return;
    const stat = await fsPromises.lstat(file, { bigint: true }).catch(() => null);
    if (!stat?.isFile()) return;
    const name = parts.pop()!;
    const folder = parts.join('/');
    if (scope && scope.folder !== folder) return;
    scope ??= { folder, stems: new Set() };
    if (!classifyFile(name)) continue;
    scope.stems.add(mediaStem(name));
    const fileKey = `${stat.dev}:${stat.ino}`;
    if (existing.get(libraryId, rel)?.indexed_file_key === fileKey) continue;
    if (stat.ino && elsewhere.get(libraryId, fileKey, rel)) return;
    // A cross-volume move can change the inode and deliver the destination event first.
    const quick = await computeQuickHash(file, Number(stat.size)).catch(() => null);
    if (!quick) return;
    const matches = sameContent.all(quick, stat.size, libraryId, rel);
    if (matches.length > 32) return;
    for (const row of matches) {
      if (await isConfirmedAbsentAsync(rootPath, realRoot, String(row.rel_path))) return;
    }
  }
  return scope;
}

export async function walkLibrary(db: DatabaseSync, cfg: AppConfig, stopping: () => boolean, rootPath: string, scope?: WatchScope): Promise<{
  byDir: Map<string, DiscoveredFile[]>;
  failedDirs: string[];
  legacyMoves: string[];
  rootFailed: boolean;
}> {
  const byDir = new Map<string, DiscoveredFile[]>();
  const failedDirs: string[] = [];
  const legacyMoves: string[] = [];
  const journaled = db.prepare('SELECT 1 FROM folder_move_journal WHERE staging=?');
  const rootResolved = path.resolve(rootPath);
  const reserved = appStorageExclusion(rootPath, cfg);
  let rootFailed = false;

  // Share the same four directory slots across the whole tree. Recursive
  // per-directory pools otherwise multiply the number of outstanding stats.
  const dirs = [{ abs: scope ? path.join(rootResolved, scope.folder) : rootResolved, rel: scope?.folder ?? '' }];
  const walk = async (absDir: string, relDir: string) => {
    if (stopping() || reserved?.(relDir)) return;
    let dirents: fs.Dirent[];
    try {
      dirents = await fsPromises.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      console.warn(`[scanner] Cannot read directory "${absDir}":`, (err as Error).message);
      if (relDir === '') {
        rootFailed = true;
      } else {
        failedDirs.push(relDir);
      }
      return;
    }

    const fileDirents: Array<{ name: string; classified: ClassifiedFile }> = [];
    for (const d of dirents) {
      if (stopping()) return;
      if (d.isSymbolicLink() || reserved?.(relDir ? relDir + '/' + d.name : d.name)) continue;
      if (d.isDirectory()) {
        if (scope) continue;
        const nextAbs = path.join(absDir, d.name);
        const nextRel = relDir ? `${relDir}/${d.name}` : d.name;
        if (isSubdirIgnored(d.name)) {
          if (/^\.lumina-move-[a-z0-9]{6}$/i.test(d.name) &&
              !journaled.get(await fsPromises.realpath(nextAbs).catch(() => nextAbs)) &&
              (await fsPromises.lstat(path.join(nextAbs,'original')).catch(() => null))?.isDirectory()) {
            legacyMoves.push(nextRel + '/original');
          }
          continue;
        }
        dirs.push({ abs: nextAbs, rel: nextRel });
      } else if (d.isFile()) {
        if (scope && !scope.stems.has(mediaStem(d.name))) continue;
        const classified = classifyFile(d.name);
        if (!classified) continue;
        fileDirents.push({ name: d.name, classified });
      }
    }
    if (stopping()) return;
    if (fileDirents.length > 0) {
      const list = byDir.get(relDir) ?? [];
      await mapWithConcurrency(fileDirents, 16, async ({ name, classified }) => {
        if (stopping()) return;
        const absFile = path.join(absDir, name);
        const stat = await fsPromises.lstat(absFile, { bigint: true }).catch(() => null);
        if (!stat || !stat.isFile()) return;
        const relFile = toPosixRel(path.relative(rootResolved, absFile));
        const ext = path.extname(name);
        const stemLower = name
          .slice(0, name.length - ext.length)
          .toLowerCase();
        list.push({
          absPath: absFile,
          relPath: relFile,
          folderPath: relDir,
          filename: name,
          stemLower,
          classified,
          stat,
        });
      });
      if (list.length > 0) byDir.set(relDir, list);
    }
  };

  while (dirs.length && !stopping()) {
    await Promise.all(dirs.splice(-4).map(dir => walk(dir.abs, dir.rel)));
  }
  return { byDir, failedDirs, rootFailed, legacyMoves };
}
