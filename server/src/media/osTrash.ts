import { debugFallback } from '../services/logger.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import trash from 'trash';
import { canonicalTarget, canonicalTargetAsync, canonicalTargetBestEffort } from './canonicalPath.js';
import type { AppConfig } from '../config.js';
import { isCaseInsensitiveDirectory } from './folderPrivacy.js';
import { customTrashPath, moveToCustomTrash } from './customTrash.js';
import { atomicFileOps } from './atomicFile.js';
import { privacyCaseFold } from '../db/privacyCaseFold.js';

export class UnsafePathError extends Error {
  statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = 'UnsafePathError';
  }
}

function isInside(root: string, target: string, exact: boolean): boolean {
  if (target === root) return exact;
  if (target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return true;
  // path.relative folds case unconditionally on Windows. Only accept a spelling
  // alias if the filesystem actually resolves that ancestor to the root.
  if (!isCaseInsensitiveDirectory(root)) return false;
  const depth = (value: string) => value.slice(path.parse(value).root.length).split(path.sep).filter(Boolean).length;
  const up = depth(target) - depth(root);
  if (up < 0 || (!exact && up === 0)) return false;
  let ancestor = target;
  for (let i = 0; i < up; i++) ancestor = path.dirname(ancestor);
  try {
    const expected = fs.lstatSync(root, { bigint: true });
    const actual = fs.lstatSync(ancestor, { bigint: true });
    return expected.ino !== 0n && expected.dev === actual.dev && expected.ino === actual.ino;
  } catch { return false; }
}

export function assertRealPathInsideRoot(rootPath: string, targetPath: string, allowExactRoot = false): void {
  try {
    if (isInside(canonicalTarget(rootPath), canonicalTarget(targetPath), allowExactRoot)) return;
  } catch { /* An unverifiable path cannot authorize a read or write. */ debugFallback('osTrash.verifyRoot'); }
  throw new UnsafePathError(`Unable to verify path inside library root: ${targetPath}`);
}

async function isInsideAsync(root: string, target: string, exact: boolean): Promise<boolean> {
  if (target === root) return exact;
  if (target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return true;
  if (!isCaseInsensitiveDirectory(root)) return false;
  const depth = (value: string) => value.slice(path.parse(value).root.length).split(path.sep).filter(Boolean).length;
  const up = depth(target) - depth(root);
  if (up < 0 || (!exact && up === 0)) return false;
  let ancestor = target;
  for (let i = 0; i < up; i++) ancestor = path.dirname(ancestor);
  try {
    const [expected, actual] = await Promise.all([
      fsPromises.lstat(root, { bigint: true }),
      fsPromises.lstat(ancestor, { bigint: true }),
    ]);
    return expected.ino !== 0n && expected.dev === actual.dev && expected.ino === actual.ino;
  } catch {
    return false;
  }
}

async function assertRealPathInsideRootAsync(rootPath: string, targetPath: string, allowExactRoot = false): Promise<void> {
  try {
    const [realRoot, realTarget] = await Promise.all([
      canonicalTargetAsync(rootPath),
      canonicalTargetAsync(targetPath),
    ]);
    if (await isInsideAsync(realRoot, realTarget, allowExactRoot)) return;
  } catch { /* An unverifiable path cannot authorize a read or write. */ debugFallback('osTrash.verifyRoot'); }
  throw new UnsafePathError(`Unable to verify path inside library root: ${targetPath}`);
}

/** A predicate for the reserved subtrees of a historical library, or null when disjoint. */
export function appStorageExclusion(rootPath: string, cfg: AppConfig, includeTrash = true): ((relativePath: string) => boolean) | null {
  const root = canonicalTargetBestEffort(rootPath);
  const caseInsensitive = isCaseInsensitiveDirectory(root);
  const fold = (p: string) => caseInsensitive ? privacyCaseFold(p) : p;
  const prefixes = new Set<string>();
  for (const reserved of [cfg.dataDir, cfg.thumbsSmDir, cfg.thumbsLgDir, cfg.facesCacheDir,
    cfg.videoPreviewsDir, cfg.aiModelsDir, cfg.backupsDir, cfg.tmpDir, cfg.dbPath, includeTrash ? customTrashPath() : undefined]) {
    if (!reserved) continue;
    const internal = canonicalTargetBestEffort(reserved);
    const rel = path.relative(fold(root), fold(internal));
    if (!rel) return () => true;
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
      prefixes.add(rel.split(path.sep).join('/'));
      continue;
    }
    const reverse = path.relative(fold(internal), fold(root));
    if (!path.isAbsolute(reverse) && reverse !== '..' && !reverse.startsWith('..' + path.sep)) return () => true;
  }
  if (prefixes.size === 0) return null;
  return rel => {
    const candidate = fold(path.posix.normalize(rel));
    for (const prefix of prefixes) {
      if (candidate === prefix || candidate.startsWith(prefix + '/')) return true;
    }
    return false;
  };
}

export function isPathWithinAllowedRoots(candidatePath: string, allowedRoots: string[], browseHome = false): boolean {
  try {
    const target = canonicalTarget(candidatePath);
    const trash = customTrashPath();
    if (trash && isInside(canonicalTarget(trash), target, true)) return false;
    if (!allowedRoots.length) {
      // An unconfigured desktop can browse Home, but may not register or
      // import the whole profile (including hidden credentials and app data).
      const home = canonicalTarget(os.homedir());
      if (home === path.parse(home).root || !isInside(home, target, browseHome)) return false;
      const parts = path.relative(home, target).split(path.sep);
      if (parts.some(part => part.startsWith('.'))) return false;
      if (process.platform === 'darwin' && parts[0]?.toLowerCase() === 'library') return false;
      if (process.platform === 'win32' && parts[0]?.toLowerCase() === 'appdata') return false;
      return true;
    }
    return allowedRoots.some(root => {
      try { return isInside(canonicalTarget(root), target, true); }
      catch { return false; }
    });
  } catch { return false; }
}

export function resolveSafeMediaPath(
  libraryRoot: string,
  relPath: string,
): string {
  const rootResolved = path.resolve(libraryRoot);
  const targetResolved = path.resolve(rootResolved, relPath);
  if (!isInside(rootResolved, targetResolved, false)) {
    throw new UnsafePathError(
      `Refusing path outside library root: ${relPath}`,
    );
  }
  // The scanner indexes regular files, not symlink entries. Reject a later
  // replacement of an indexed file or directory with an in-library symlink:
  // containment alone would still permit pointing at a locked photo.
  let current = rootResolved;
  for (const part of path.relative(rootResolved, targetResolved).split(path.sep)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new UnsafePathError('拒绝访问图库中的符号链接媒体路径');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
  }
  assertRealPathInsideRoot(rootResolved, targetResolved, false);
  return targetResolved;
}

export async function resolveSafeMediaPathAsync(
  libraryRoot: string,
  relPath: string,
): Promise<string> {
  const rootResolved = path.resolve(libraryRoot);
  const targetResolved = path.resolve(rootResolved, relPath);
  if (!(await isInsideAsync(rootResolved, targetResolved, false))) {
    throw new UnsafePathError(
      `Refusing path outside library root: ${relPath}`,
    );
  }
  let current = rootResolved;
  for (const part of path.relative(rootResolved, targetResolved).split(path.sep)) {
    current = path.join(current, part);
    try {
      if ((await fsPromises.lstat(current)).isSymbolicLink()) {
        throw new UnsafePathError('拒绝访问图库中的符号链接媒体路径');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
  }
  await assertRealPathInsideRootAsync(rootResolved, targetResolved, false);
  return targetResolved;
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

export async function openCheckedReadFile(file: string, libraryRoot?: string) {
  const verifyPath = () => libraryRoot === undefined
    ? Promise.resolve(file)
    : resolveSafeMediaPathAsync(libraryRoot, path.relative(libraryRoot, file));
  const before = await fsPromises.lstat(await verifyPath(), { bigint: true });
  if (!before.isFile()) throw new UnsafePathError('文件不是可读取的常规文件');
  const handle = await fsPromises.open(file,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const [stat, current] = await Promise.all([
      handle.stat({ bigint: true }),
      verifyPath().then((p) => fsPromises.lstat(p, { bigint: true })),
    ]);
    const sameFile = (other: typeof stat) =>
      other.isFile() && other.dev === stat.dev && other.ino === stat.ino &&
      (libraryRoot === undefined || other.ctimeNs === stat.ctimeNs);
    if (!sameFile(before) || !sameFile(current) || !stat.isFile()) {
      throw new UnsafePathError('文件在打开期间已变化，请重试');
    }
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function formatXdgDeletionDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function resolveVerifiedRealStagedPath(pinnedFile: string, realStagedPath?: string): Promise<string | null> {
  if (!realStagedPath || realStagedPath === pinnedFile) return null;
  try {
    const [pinnedStat, realStat] = await Promise.all([
      fsPromises.lstat(pinnedFile, { bigint: true }),
      fsPromises.lstat(realStagedPath, { bigint: true }),
    ]);
    if (
      realStat.isFile() &&
      realStat.nlink === 1n &&
      realStat.dev === pinnedStat.dev &&
      realStat.ino === pinnedStat.ino
    ) {
      return realStagedPath;
    }
  } catch { /* fall back to pinned path */ debugFallback('osTrash.verifyStagedPath'); }
  return null;
}

/** The caller has already captured and verified this entry in a pinned, private staging directory. */
export async function trashCapturedImport(file: string, originalPath?: string, realStagedPath?: string): Promise<void> {
  const customDir = customTrashPath();
  if (customDir) {
    await moveToCustomTrash(file, customDir, originalPath);
    return;
  }
  // On Linux, write XDG .trashinfo with the real original inbox path while moving via the pinned
  // /proc/<pid>/fd path so "Restore from Trash" works without exposing a TOCTOU window.
  if (process.platform === 'linux' && originalPath && path.isAbsolute(originalPath)) {
    try {
      const [fileStat, homeStat] = await Promise.all([
        fsPromises.lstat(file, { bigint: true }),
        fsPromises.lstat(os.homedir(), { bigint: true }),
      ]);
      if (fileStat.dev === homeStat.dev) {
        const trashRoot = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash');
        const filesDir = path.join(trashRoot, 'files');
        const infoDir = path.join(trashRoot, 'info');
        await fsPromises.mkdir(filesDir, { mode: 0o700, recursive: true });
        await fsPromises.mkdir(infoDir, { mode: 0o700, recursive: true });
        const id = crypto.randomUUID();
        const infoPath = path.join(infoDir, `${id}.trashinfo`);
        const destPath = path.join(filesDir, id);
        const infoBody = `[Trash Info]\nPath=${encodeURI(originalPath)}\nDeletionDate=${formatXdgDeletionDate(new Date())}\n`;
        await fsPromises.writeFile(infoPath, infoBody, { flag: 'wx', mode: 0o600 });
        try {
          await atomicFileOps.renameNoReplace(file, destPath);
          return;
        } catch (err) {
          await fsPromises.rm(infoPath, { force: true }).catch(() => debugFallback('osTrash.removeTrashInfo'));
          if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
        }
      }
    } catch { /* fall through to trash library with verified non-ephemeral path */ debugFallback('osTrash.moveToSystemTrash'); }
  }
  const verifiedReal = await resolveVerifiedRealStagedPath(file, realStagedPath);
  await trash([verifiedReal ?? file], { glob: false });
}

export async function moveFilesToOsTrash(
  absPaths: string[],
  allowedRoots: string[],
  verify?: (file: string) => Promise<void>,
  recycle: (files: string[]) => Promise<void> = files => trash(files, { glob: false }),
): Promise<{ trashed: string[]; errors: string[]; retained?: string[] }> {
  const resolvedRoots = allowedRoots.map((r) => path.resolve(r));
  const validExisting: string[] = [];
  const errors: string[] = [];

  for (const resolved of new Set(absPaths.map(file => path.resolve(file)))) {
    const matchingRoot = resolvedRoots.find((root) =>
      isInside(root, resolved, false),
    );
    if (!matchingRoot) {
      errors.push(`路径越界，拒绝移动: ${resolved}`);
      continue;
    }
    if (!fs.existsSync(resolved)) {
      continue;
    }
    try {
      assertRealPathInsideRoot(matchingRoot, resolved, false);
    } catch {
      errors.push(`符号链接路径越界，拒绝移动: ${resolved}`);
      continue;
    }
    validExisting.push(resolved);
  }

  if (validExisting.length === 0) {
    return { trashed: [], errors };
  }

  const resolvedTrashDir = customTrashPath();
  if (resolvedTrashDir) {
    const trashed: string[] = [];
    const retained: string[] = [];
    for (const filePath of validExisting) {
      try {
        const result = await moveToCustomTrash(filePath, resolvedTrashDir, filePath, verify && (() => verify(filePath)));
        if (result.retained) retained.push(filePath);
        trashed.push(filePath);
      } catch (err) {
        if (err instanceof UnsafePathError) throw err;
        errors.push(
          `移入废纸篓失败 (${path.basename(filePath)}): ${(err as Error).message}`,
        );
      }
    }
    return retained.length ? { trashed, errors, retained } : { trashed, errors };
  }

  const trashed: string[] = [];
  const batchSize = 32;
  for (let i = 0; i < validExisting.length; i += batchSize) {
    const batch = [];
    for (const file of validExisting.slice(i, i + batchSize)) {
      try {
        const parent = await fsPromises.stat(path.dirname(file), { bigint: true });
        const before = await fsPromises.lstat(file, { bigint: true });
        await verify?.(file);
        batch.push({ file, before, parent });
      } catch (err) {
        if (err instanceof UnsafePathError) throw err;
        errors.push(`${path.basename(file)} — ${(err as Error).message}`);
      }
    }
    if (batch.length === 0) continue;
    const paths = batch.map(item => item.file);
    try {
      await recycle(paths);
      trashed.push(...paths);
    } catch {
      // OS trash may finish a prefix before reporting failure. Reconcile
      // those paths, and never retry against a replacement or detached disk.
      for (const { file, before, parent } of batch) {
        try {
          const dir = await fsPromises.stat(path.dirname(file), { bigint: true });
          if (dir.ino !== parent.ino || dir.dev !== parent.dev) throw new Error('目录已变化，已停止清理');
          const current = await fsPromises.lstat(file, { bigint: true }).catch(err => {
            if (err.code === 'ENOENT') return null;
            throw err;
          });
          if (current) {
            if (current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs) {
              throw new Error('文件已变化，已保留新文件');
            }
            await verify?.(file);
            await recycle([file]);
          }
          trashed.push(file);
        } catch (err) {
          if (err instanceof UnsafePathError) throw err;
          errors.push(`${path.basename(file)} — ${(err as Error).message}`);
        }
      }
    }
  }
  return { trashed, errors };
}
