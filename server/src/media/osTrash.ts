import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import trash from 'trash';
import { canonicalTarget, canonicalTargetBestEffort } from './canonicalPath.js';
import type { AppConfig } from '../config.js';
import { isCaseInsensitiveDirectory } from './folderPrivacy.js';
import { moveDirectoryAndRecord, transferMediaFiles } from './fileTransfer.js';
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
  } catch { /* An unverifiable path cannot authorize a read or write. */ }
  throw new UnsafePathError(`Unable to verify path inside library root: ${targetPath}`);
}

/** A predicate for the reserved subtrees of a historical library, or null when disjoint. */
export function appStorageExclusion(rootPath: string, cfg: AppConfig): ((relativePath: string) => boolean) | null {
  const root = canonicalTargetBestEffort(rootPath);
  const caseInsensitive = isCaseInsensitiveDirectory(root);
  const fold = (p: string) => caseInsensitive ? privacyCaseFold(p) : p;
  const prefixes = new Set<string>();
  for (const reserved of [cfg.dataDir, cfg.thumbsSmDir, cfg.thumbsLgDir, cfg.facesCacheDir,
    cfg.videoPreviewsDir, cfg.aiModelsDir, cfg.backupsDir, cfg.tmpDir, cfg.dbPath]) {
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

export function isPathWithinAllowedRoots(candidatePath: string, allowedRoots: string[]): boolean {
  if (!allowedRoots.length) return true;
  try {
    const target = canonicalTarget(candidatePath);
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

export async function openCheckedReadFile(file: string, libraryRoot?: string) {
  const verifyPath = () => libraryRoot === undefined ? file :
    resolveSafeMediaPath(libraryRoot, path.relative(libraryRoot, file));
  const before = fs.lstatSync(verifyPath(), { bigint: true });
  if (!before.isFile()) throw new UnsafePathError('文件不是可读取的常规文件');
  const handle = await fsPromises.open(file,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    const current = fs.lstatSync(verifyPath(), { bigint: true });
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

async function moveFileToDir(srcPath: string, destDir: string): Promise<void> {
  await fsPromises.mkdir(destDir, { recursive: true });
  const source = await fsPromises.lstat(srcPath);
  const parsed = path.parse(srcPath);
  for (let suffix = 0; ; suffix++) {
    const dest = path.join(destDir, suffix ? `${parsed.name} (${suffix})${parsed.ext}` : parsed.base);
    try {
      if (source.isFile()) {
        try { await atomicFileOps.renameNoReplace(srcPath, dest); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
          await transferMediaFiles(srcPath, null, destDir, path.basename(srcPath), 'move', async () => {});
        }
      } else if (source.isDirectory()) {
        await moveDirectoryAndRecord(srcPath, dest, () => {});
      } else if (source.isSymbolicLink()) {
        await fsPromises.symlink(await fsPromises.readlink(srcPath), dest);
        await fsPromises.unlink(srcPath);
      } else {
        throw new Error('不支持此文件类型');
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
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
  } catch { /* fall back to pinned path */ }
  return null;
}

/** The caller has already captured and verified this entry in a pinned, private staging directory. */
export async function trashCapturedImport(file: string, originalPath?: string, realStagedPath?: string): Promise<void> {
  const testDir = process.env.LUMINA_TRASH_DIR;
  if (testDir) {
    await moveFileToDir(file, path.resolve(testDir));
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
          await fsPromises.rm(infoPath, { force: true }).catch(() => {});
          if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
        }
      }
    } catch { /* fall through to trash library with verified non-ephemeral path */ }
  }
  const verifiedReal = await resolveVerifiedRealStagedPath(file, realStagedPath);
  await trash([verifiedReal ?? file], { glob: false });
}

export async function moveFilesToOsTrash(
  absPaths: string[],
  allowedRoots: string[],
  verify?: (file: string) => Promise<void>,
  recycle: (files: string[]) => Promise<void> = files => trash(files, { glob: false }),
): Promise<{ trashed: string[]; errors: string[] }> {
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

  const testTrashDir = process.env.LUMINA_TRASH_DIR;
  if (testTrashDir) {
    const resolvedTrashDir = path.resolve(testTrashDir);
    const trashed: string[] = [];
    for (const filePath of validExisting) {
      try {
        await verify?.(filePath);
        await moveFileToDir(filePath, resolvedTrashDir);
        trashed.push(filePath);
      } catch (err) {
        if (err instanceof UnsafePathError) throw err;
        errors.push(
          `移入废纸篓失败 (${path.basename(filePath)}): ${(err as Error).message}`,
        );
      }
    }
    return { trashed, errors };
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
