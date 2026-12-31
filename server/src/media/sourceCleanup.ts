import { debugFallback } from '../services/logger.js';
import { createHash, randomUUID } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber } from '../db/connection.js';
import { diskSpace, DISK_MESSAGE, isDiskFull, isSpaceError } from '../services/diskSpace.js';
import type {
  SourceCleanupCandidateItem,
  SourceCleanupPreview,
  SourceCleanupResult,
} from '../types.js';
import { findDuplicateInLibrary, verifyMediaIdentity } from './dedup.js';
import { FolderOperationError } from './folderAlbums.js';
import { FolderPrivacyUnavailableError } from './folderPrivacy.js';
import { classifyFile, isIgnoredEntryName } from './formats.js';
import { computeQuickHash, fileIdentity } from './hash.js';
import { captureImportEntry, ImportSource, sameImportObject } from './importSource.js';
import {
  assertNotOverlappingRegisteredLibraries,
  assertOutsideAppStorage,
  bindUnit,
  discoverUnitsInDirectory,
  validateLocalImportSource,
} from './importer.js';
import { rootAttachment, rootIdentity } from './libraryRoots.js';
import { isPathWithinAllowedRoots, trashCapturedImport } from './osTrash.js';
import { TRANSFER_QUEUE, TRANSFER_REQUEST_NAME_RE } from './transferIngest.js';

export const ACTIVE_TRANSFER_PATTERNS = [
  /\.(part|tmp|temp|crdownload|download|uploading|photosync|filepart|!ut|partial)$/i,
  /^\.syncthing\./i,
  /^\.lumina-export-/i,
  /\.sb-[0-9a-f]+-[a-z0-9]+$/i,
];

const STALE_TEMP_FILE_MS = 24 * 3600_000;
const PREVIEW_SAMPLE_LIMIT = 100;

export function isActiveTransferEntry(name: string): boolean {
  return ACTIVE_TRANSFER_PATTERNS.some((re) => re.test(name));
}

export interface TransferActivityInspection {
  tempDeferredReason: string | null;
  youngRelPaths: Set<string>;
  readyMediaCount: number;
  newestYoungName: string | null;
}

export async function inspectTransferActivity(
  source: ImportSource,
  minFileAgeMs: number,
  ignoreStaleTemp = false,
  observedMedia?: Set<string>,
): Promise<TransferActivityInspection> {
  const now = Date.now();
  const youngRelPaths = new Set<string>();
  const mediaByDir = new Map<string, Array<{ rel: string; name: string; stemLower: string; young: boolean }>>();
  let newestYoungName: string | null = null;
  let newestYoungMtime = -1;

  const walk = async (dir: string, rel: string): Promise<string | null> => {
    const entries = await fsPromises.readdir(dir, { withFileTypes: true }).catch(() => {
      throw new FolderOperationError('无法检查来源目录的传输状态，请检查磁盘和读取权限后重试', 409);
    });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (isActiveTransferEntry(entry.name)) {
        if (ignoreStaleTemp) {
          const st = await fsPromises.lstat(full);
          if (now - st.mtimeMs >= STALE_TEMP_FILE_MS) {
            continue;
          }
        }
        return `检测到传输中的临时文件 (${entry.name})，已延后操作`;
      }
      if (isIgnoredEntryName(entry.name)) continue;
      const child = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        source.rememberDirectory(child, await fsPromises.lstat(full, { bigint: true }));
        const hit = await source.withDirectory(child, pinned => walk(pinned, child));
        if (hit) return hit;
      } else if (entry.isFile() && (observedMedia || minFileAgeMs > 0) && classifyFile(entry.name)) {
        observedMedia?.add(child);
        if (minFileAgeMs <= 0) continue;
        const st = await fsPromises.lstat(full);
        const young = now - st.mtimeMs < minFileAgeMs;
        if (young && st.mtimeMs >= newestYoungMtime) {
          newestYoungMtime = st.mtimeMs;
          newestYoungName = entry.name;
        }
        const ext = path.extname(entry.name);
        const stemLower = entry.name.slice(0, entry.name.length - ext.length).toLowerCase();
        const list = mediaByDir.get(rel) ?? [];
        list.push({ rel: child, name: entry.name, stemLower, young });
        mediaByDir.set(rel, list);
      }
    }
    return null;
  };
  const tempDeferredReason = await source.withDirectory('', async pinned => {
    const deferred = await walk(pinned, '');
    if (deferred || !observedMedia) return deferred;
    // Publishing may have started after listing this root but before walking
    // a child. Finish the snapshot only after its publication marker is gone.
    for (const name of await fsPromises.readdir(pinned)) {
      if (!name.startsWith('.lumina-export-')) continue;
      const stat = await fsPromises.lstat(path.join(pinned,name)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (stat && !(ignoreStaleTemp && now - stat.mtimeMs >= STALE_TEMP_FILE_MS)) {
        return `检测到传输中的临时文件 (${name})，已延后操作`;
      }
    }
    return null;
  });
  if (tempDeferredReason) {
    return { tempDeferredReason, youngRelPaths, readyMediaCount: 0, newestYoungName: null };
  }

  let readyMediaCount = 0;
  for (const files of mediaByDir.values()) {
    const youngStems = new Set<string>();
    for (const f of files) {
      if (f.young) youngStems.add(f.stemLower);
    }
    for (const f of files) {
      if (f.young || youngStems.has(f.stemLower)) youngRelPaths.add(f.rel);
      else readyMediaCount++;
    }
  }
  return { tempDeferredReason: null, youngRelPaths, readyMediaCount, newestYoungName };
}

export async function countPendingTransferRequests(source: ImportSource): Promise<number> {
  const queue = await source.withDirectory('', dir =>
    fsPromises.lstat(path.join(dir, TRANSFER_QUEUE), { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw new FolderOperationError('无法读取上传回执目录，请检查磁盘后重试', 409);
    }));
  if (!queue) return 0;
  if (!queue.isDirectory()) throw new FolderOperationError('上传回执目录异常，已暂停清理', 409);
  source.rememberDirectory(TRANSFER_QUEUE, queue);
  return await source.withDirectory(TRANSFER_QUEUE, async dir => {
    const entries = await fsPromises.readdir(dir, { withFileTypes: true }).catch(() => {
      throw new FolderOperationError('无法检查上传回执，已暂停清理', 409);
    });
    let count = 0;
    for (const ent of entries) {
      if (ent.isFile() && TRANSFER_REQUEST_NAME_RE.test(ent.name)) count++;
    }
    return count;
  });
}

type Stat = import('node:fs').BigIntStats;
interface CleanupPlan {
  root: string;
  attachment: string;
  scope: string;
  expires: number;
  files: Set<string>;
  directories: Set<string>;
}

// Never reconstruct consent from a subsequent scan or from the truncated UI sample.
const plans = new WeakMap<DatabaseSync, Map<string, CleanupPlan>>();
function fileKey(rel: string, digest: string, stats: Stat[]) {
  const revisions = stats.map(s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/'));
  return createHash('sha256').update(JSON.stringify([rel, digest, revisions])).digest('hex');
}
function directoryKey(rel: string, st: Stat) {
  return JSON.stringify([rel, String(st.dev), String(st.ino), String(st.birthtimeNs)]);
}

// Moving the source into a retention directory changes its path and ctime.
// Match the original file object and write version, then verify its bytes.
export function handoffFileKey(st: Stat) {
  return [st.dev, st.ino, st.size, st.mtimeNs].join('/');
}

function publish(db: DatabaseSync, plan: CleanupPlan) {
  const cache = plans.get(db) ?? new Map<string, CleanupPlan>();
  plans.set(db, cache);
  for (const [id, entry] of cache) if (entry.expires <= Date.now()) cache.delete(id);
  while (cache.size >= 8) cache.delete(cache.keys().next().value!);
  const id = randomUUID();
  plan.expires = Date.now() + 15 * 60_000;
  cache.set(id, plan);
  return id;
}

export interface IngestCleanupDirStats {
  cleanedRetainedCount: number;
  cleanedRetainedBytes: number;
  unverifiedRetainedCount: number;
  unverifiedRetainedBytes: number;
  removedEmptyDirCount: number;
  errors: string[];
}

async function findVerifiedLibraryCopyId(
  db: DatabaseSync,
  source: ImportSource,
  file: string,
  st: import('node:fs').BigIntStats,
  hash: string,
  copiesByHash: ReturnType<DatabaseSync['prepare']>,
  copiesByQuick: ReturnType<DatabaseSync['prepare']>,
  signal?: AbortSignal,
): Promise<number | null> {
  for (const candidate of copiesByHash.all(hash, hash)) {
    const id = toNumber(candidate.id);
    if ((await verifyMediaIdentity(db, id, signal))?.split(':').includes(hash)) return id;
  }
  if (st.size > 0n) {
    const pin = await source.pin(file, st);
    let quickHash: string;
    try {
      quickHash = await computeQuickHash(pin.path, Number(st.size));
    } finally {
      await pin.close();
    }
    for (const candidate of copiesByQuick.all(Number(st.size), quickHash)) {
      const id = toNumber(candidate.id);
      if ((await verifyMediaIdentity(db, id, signal))?.split(':').includes(hash)) return id;
    }
  }
  return null;
}

export async function cleanIngestDirectories(
  db: DatabaseSync,
  source: ImportSource,
  prune: boolean,
  opts?: {
    cleanRetained?: boolean;
    handoffFiles?: ReadonlyMap<string, string>;
    signal?: AbortSignal;
    plan?: CleanupPlan;
    check?: () => void;
  },
): Promise<IngestCleanupDirStats> {
  const cleanRetained = opts?.cleanRetained !== false;
  const signal = opts?.signal;
  const stats: IngestCleanupDirStats = {
    cleanedRetainedCount: 0,
    cleanedRetainedBytes: 0,
    unverifiedRetainedCount: 0,
    unverifiedRetainedBytes: 0,
    removedEmptyDirCount: 0,
    errors: [],
  };
  const copiesByHash = db.prepare(`
    SELECT id FROM media WHERE full_hash = ? AND deleted_at IS NULL AND missing_since IS NULL
    UNION ALL
    SELECT m.id FROM live_fingerprints lf JOIN media m ON m.id = lf.media_id
    WHERE lf.motion_hash = ? AND m.deleted_at IS NULL AND m.missing_since IS NULL`);
  const copiesByQuick = db.prepare(`
    SELECT id FROM media
    WHERE full_hash IS NULL AND file_size = ? AND quick_hash = ? AND deleted_at IS NULL AND missing_since IS NULL`);

  async function cleanRetainedDir(pinned: string, rel: string, depth: number): Promise<void> {
    if (depth > 10) return;
    for (const original of await fsPromises.readdir(pinned, { withFileTypes: true })) {
      signal?.throwIfAborted();
      opts?.check?.();
      if (original.isSymbolicLink()) continue;
      const file = path.join(pinned, original.name);
      if (original.isDirectory() && original.name.startsWith('.lumina-retained-original-')) {
        const nestedRel = rel ? rel + '/' + original.name : original.name;
        try {
          const expected = await fsPromises.lstat(file, { bigint: true });
          if (opts?.plan && !opts.plan.directories.has(directoryKey(nestedRel, expected))) continue;
          source.rememberDirectory(nestedRel, expected);
          await source.withDirectory(nestedRel, nestedPinned => cleanRetainedDir(nestedPinned, nestedRel, depth + 1));
          const cur = await fsPromises.lstat(file, { bigint: true }).catch(() => null);
          if (cur?.isDirectory() && sameImportObject(cur, expected)) {
            await fsPromises.rmdir(file).catch(() => debugFallback('sourceCleanup.removeDirectory'));
          }
        } catch (err) {
          if (isDiskFull(err) || signal?.aborted) throw err;
          stats.errors.push((err as Error).message || `无法清理留底目录 ${nestedRel}`);
        }
        continue;
      }
      if (!original.isFile()) continue;
      try {
        const st = await fsPromises.lstat(file, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n) continue;
        const expectedHash = opts?.handoffFiles?.get(handoffFileKey(st));
        if (opts?.handoffFiles && (!expectedHash || !st.ino)) continue;
        const pin = await source.pin(file, st);
        let hash: string;
        try { hash = (await fileIdentity(pin.path, false, signal)).hash; } finally { await pin.close(); }
        if (expectedHash && hash !== expectedHash) continue;
        // A hash in the catalog does not establish that another copy is
        // online or still intact. Keep the original on any uncertainty.
        const verifiedId = await findVerifiedLibraryCopyId(
          db, source, file, st, hash, copiesByHash, copiesByQuick, signal,
        );
        if (verifiedId !== null) {
          if (opts?.plan && !opts.plan.files.has(fileKey(rel + '/' + original.name, hash, [st]))) {
            stats.errors.push('转移留底已变化，请重新预览');
            continue;
          }
          await captureImportEntry(source, file, st, hash, async captured => {
            if (!(await verifyMediaIdentity(db, verifiedId, signal))?.split(':').includes(hash)) {
              throw new Error('图库副本已变化，保留收件箱原件');
            }
            opts?.check?.();
            await fsPromises.unlink(captured);
          });
          stats.cleanedRetainedCount++;
          stats.cleanedRetainedBytes += Number(st.size);
        } else {
          stats.unverifiedRetainedCount++;
          stats.unverifiedRetainedBytes += Number(st.size);
        }
      } catch (err) {
        if (isDiskFull(err) || signal?.aborted) throw err;
        stats.errors.push((err as Error).message || `无法清理留底文件 ${original.name}`);
      }
    }
  }

  async function walk(dir: string, relative: string, depth: number): Promise<void> {
    if (depth > 10) return;
    for (const entry of await fsPromises.readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      opts?.check?.();
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const retained = entry.name.startsWith('.lumina-retained-original-');
      if (!retained && entry.name.startsWith('.')) continue;
      if (retained && !cleanRetained) continue;
      const name = path.join(dir, entry.name);
      const child = relative ? relative + '/' + entry.name : entry.name;
      if (retained) {
        try {
          const expected = await fsPromises.lstat(name, { bigint: true });
          if (opts?.plan && !opts.plan.directories.has(directoryKey(child, expected))) continue;
          source.rememberDirectory(child, expected);
          await source.withDirectory(child, pinned => cleanRetainedDir(pinned, child, depth + 1));
          const cur = await fsPromises.lstat(name, { bigint: true }).catch(() => null);
          if (cur?.isDirectory() && sameImportObject(cur, expected)) {
            await fsPromises.rmdir(name).catch(() => debugFallback('sourceCleanup.removeDirectory'));
          }
        } catch (err) {
          if (isDiskFull(err) || signal?.aborted) throw err;
          stats.errors.push((err as Error).message || `无法清理留底目录 ${child}`);
        }
      } else {
        const expected = await fsPromises.lstat(name, { bigint: true });
        source.rememberDirectory(child, expected);
        await source.withDirectory(child, pinned => walk(pinned, child, depth + 1));
        if (prune && (!opts?.plan || opts.plan.directories.has(directoryKey(child, expected)))) {
          opts?.check?.();
          const cur = await fsPromises.lstat(name, { bigint: true }).catch(() => null);
          if (cur?.isDirectory() && sameImportObject(cur, expected)) {
            try {
              await fsPromises.rmdir(name);
              stats.removedEmptyDirCount++;
            } catch {
              // Ignore non-empty or concurrently modified directories.
              debugFallback('sourceCleanup.pruneDirectory');
            }
          }
        }
      }
    }
  }
  await source.withDirectory('', dir => walk(dir, '', 0));
  return stats;
}

export async function inspectRetainedAndEmptyDirs(
  db: DatabaseSync,
  source: ImportSource,
  signal?: AbortSignal,
  plan?: CleanupPlan,
): Promise<{
  verifiedRetainedCount: number;
  verifiedRetainedBytes: number;
  unverifiedRetainedCount: number;
  unverifiedRetainedBytes: number;
  emptyDirCount: number;
  errors: string[];
}> {
  const stats = {
    verifiedRetainedCount: 0,
    verifiedRetainedBytes: 0,
    unverifiedRetainedCount: 0,
    unverifiedRetainedBytes: 0,
    emptyDirCount: 0,
    errors: [] as string[],
  };
  const copiesByHash = db.prepare(`
    SELECT id FROM media WHERE full_hash = ? AND deleted_at IS NULL AND missing_since IS NULL
    UNION ALL
    SELECT m.id FROM live_fingerprints lf JOIN media m ON m.id = lf.media_id
    WHERE lf.motion_hash = ? AND m.deleted_at IS NULL AND m.missing_since IS NULL`);
  const copiesByQuick = db.prepare(`
    SELECT id FROM media
    WHERE full_hash IS NULL AND file_size = ? AND quick_hash = ? AND deleted_at IS NULL AND missing_since IS NULL`);

  async function inspectRetainedDir(pinned: string, rel: string, depth: number): Promise<void> {
    if (depth > 10) return;
    for (const original of await fsPromises.readdir(pinned, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (original.isSymbolicLink()) continue;
      const file = path.join(pinned, original.name);
      if (original.isDirectory() && original.name.startsWith('.lumina-retained-original-')) {
        const nestedRel = rel ? rel + '/' + original.name : original.name;
        try {
          const expected = await fsPromises.lstat(file, { bigint: true });
          plan?.directories.add(directoryKey(nestedRel, expected));
          source.rememberDirectory(nestedRel, expected);
          await source.withDirectory(nestedRel, nestedPinned => inspectRetainedDir(nestedPinned, nestedRel, depth + 1));
        } catch (err) {
          if (signal?.aborted) throw err;
          stats.errors.push((err as Error).message || `无法检查留底目录 ${nestedRel}`);
        }
        continue;
      }
      if (!original.isFile()) continue;
      try {
        const st = await fsPromises.lstat(file, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n) continue;
        const pin = await source.pin(file, st);
        let hash: string;
        try { hash = (await fileIdentity(pin.path, false, signal)).hash; } finally { await pin.close(); }
        const verifiedId = await findVerifiedLibraryCopyId(
          db, source, file, st, hash, copiesByHash, copiesByQuick, signal,
        );
        if (verifiedId !== null) {
          plan?.files.add(fileKey(rel + '/' + original.name, hash, [st]));
          stats.verifiedRetainedCount++;
          stats.verifiedRetainedBytes += Number(st.size);
        } else {
          stats.unverifiedRetainedCount++;
          stats.unverifiedRetainedBytes += Number(st.size);
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        stats.errors.push((err as Error).message || `无法检查留底文件 ${original.name}`);
      }
    }
  }

  async function walk(dir: string, relative: string, depth: number): Promise<boolean> {
    if (depth > 10) return false;
    let hasBlockingEntry = false;
    for (const entry of await fsPromises.readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (entry.isSymbolicLink()) {
        hasBlockingEntry = true;
        continue;
      }
      const name = path.join(dir, entry.name);
      const child = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory() && entry.name.startsWith('.lumina-retained-original-')) {
        hasBlockingEntry = true;
        try {
          const expected = await fsPromises.lstat(name, { bigint: true });
          plan?.directories.add(directoryKey(child, expected));
          source.rememberDirectory(child, expected);
          await source.withDirectory(child, pinned => inspectRetainedDir(pinned, child, depth + 1));
        } catch (err) {
          if (signal?.aborted) throw err;
          stats.errors.push((err as Error).message || `无法检查留底目录 ${child}`);
        }
        continue;
      }
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        const expected = await fsPromises.lstat(name, { bigint: true });
        source.rememberDirectory(child, expected);
        const childEmpty = await source.withDirectory(child, pinned => walk(pinned, child, depth + 1));
        if (childEmpty) {
          plan?.directories.add(directoryKey(child, expected));
          stats.emptyDirCount++;
        }
        else hasBlockingEntry = true;
        continue;
      }
      hasBlockingEntry = true;
    }
    return relative !== '' && !hasBlockingEntry;
  }

  await source.withDirectory('', dir => walk(dir, '', 0));
  return stats;
}

async function openValidatedSource(
  db: DatabaseSync,
  cfg: AppConfig,
  opts: {
    sourcePath: string;
    source?: ImportSource;
    expectedSourceIdentity?: string | null;
  },
): Promise<{ source: ImportSource; owned: boolean }> {
  const sourcePath = await validateLocalImportSource(db, opts.sourcePath, cfg.allowedRoots, '待清理目录不存在或不可读取');
  const source = opts.source ?? new ImportSource(sourcePath);
  try {
    if (!isPathWithinAllowedRoots(source.root, cfg.allowedRoots)) {
      throw new FolderOperationError('来源目录已变化', 403);
    }
    assertOutsideAppStorage(source.root, cfg);
    assertNotOverlappingRegisteredLibraries(db, source.root, '待清理来源目录');
    if (opts.expectedSourceIdentity !== undefined) {
      const identity = await source.withDirectory('', pinned => Promise.resolve(rootIdentity(pinned)));
      if (
        source.root !== path.resolve(opts.sourcePath) ||
        !identity ||
        (opts.expectedSourceIdentity && opts.expectedSourceIdentity !== identity)
      ) {
        throw new FolderOperationError('收件箱来源已变化，请重新选择目录', 409);
      }
    }
    return { source, owned: !opts.source };
  } catch (err) {
    if (!opts.source) await source.close().catch(() => debugFallback('sourceCleanup.closeSource'));
    throw err;
  }
}

export async function inspectSafeSourceCleanup(
  db: DatabaseSync,
  cfg: AppConfig,
  opts: {
    sourcePath: string;
    source?: ImportSource;
    expectedSourceIdentity?: string | null;
    scope?: string;
    minFileAgeMs?: number;
    unlockedFolderKeys?: ReadonlySet<string>;
    signal?: AbortSignal;
    checkAllowed?: () => void;
  },
): Promise<SourceCleanupPreview> {
  opts.checkAllowed?.();
  const { source, owned } = await openValidatedSource(db, cfg, opts);
  try {
    const attachment = rootAttachment(source.root);
    if (!attachment) throw new FolderOperationError('无法识别来源磁盘', 409);
    const plan: CleanupPlan = {
      root: source.root, attachment, scope: opts.scope ?? 'local', expires: 0,
      files: new Set(), directories: new Set(),
    };
    const activity = await inspectTransferActivity(source, opts.minFileAgeMs ?? 2000, false);
    const pendingTransferRequests = await countPendingTransferRequests(source);
    const blockedByActiveTransfer = Boolean(activity.tempDeferredReason) || pendingTransferRequests > 0;
    const activeTransferReason =
      activity.tempDeferredReason ??
      (pendingTransferRequests > 0
        ? `检测到 ${pendingTransferRequests} 项待处理的手机上传助手回执，请先完成入库再清理`
        : null);

    const discovered = await discoverUnitsInDirectory(source.root, source);
    const errors = [...discovered.errors];
    const readyUnits = activity.youngRelPaths.size > 0
      ? discovered.units.filter((u) => !activity.youngRelPaths.has(u.relPath) && !(u.liveRelPath && activity.youngRelPaths.has(u.liveRelPath)))
      : discovered.units;

    const hasOnlineIndexedRow = db.prepare(
      'SELECT 1 FROM media WHERE id = ? AND deleted_at IS NULL AND missing_since IS NULL AND indexed_file_revision IS NOT NULL',
    );
    const verifiedDuplicates: SourceCleanupCandidateItem[] = [];
    let verifiedDuplicateCount = 0;
    let verifiedDuplicateBytes = 0;
    let unbackedMediaCount = 0;
    let unbackedMediaBytes = 0;

    for (const rawUnit of readyUnits) {
      opts.signal?.throwIfAborted();
      opts.checkAllowed?.();
      let pinned: Awaited<ReturnType<typeof bindUnit>> | undefined;
      try {
        pinned = await bindUnit(source, rawUnit);
        const unit = pinned.unit;
        const unitBytes = unit.stat.size + (unit.liveSize ?? 0);
        const dedup = await findDuplicateInLibrary(
          db, unit.absPath, unit.stat.size, undefined, unit.liveAbsPath,
          undefined, opts.unlockedFolderKeys, { skipFullHashIfNoCandidates: true, previewOnly: true },
        );
        if (dedup.match && dedup.match.id > 0 && hasOnlineIndexedRow.get(dedup.match.id)) {
          plan.files.add(fileKey(unit.relPath, dedup.contentKey, unit.bound.stats));
          verifiedDuplicateCount++;
          verifiedDuplicateBytes += unitBytes;
          if (verifiedDuplicates.length < PREVIEW_SAMPLE_LIMIT) {
            verifiedDuplicates.push({
              relPath: unit.relPath,
              filename: unit.filename,
              fileSize: unitBytes,
              isLivePhoto: Boolean(unit.liveAbsPath),
              existingMediaId: dedup.match.id,
              existingLibrary: dedup.match.libraryName,
              existingPath: dedup.match.relPath,
            });
          }
        } else {
          unbackedMediaCount++;
          unbackedMediaBytes += unitBytes;
        }
      } catch (err) {
        if (err instanceof FolderPrivacyUnavailableError || opts.signal?.aborted) throw err;
        errors.push(`${rawUnit.relPath} — ${(err as Error).message}`);
      } finally {
        await pinned?.close();
      }
    }

    const dirStats = await inspectRetainedAndEmptyDirs(db, source, opts.signal, plan);
    errors.push(...dirStats.errors);
    opts.checkAllowed?.();

    return {
      planId: blockedByActiveTransfer ? undefined : publish(db, plan),
      sourcePath: source.root,
      blockedByActiveTransfer,
      activeTransferReason,
      pendingTransferRequests,
      youngFileCount: activity.youngRelPaths.size,
      verifiedDuplicateCount,
      verifiedDuplicateBytes,
      verifiedDuplicates,
      unbackedMediaCount,
      unbackedMediaBytes,
      verifiedRetainedCount: dirStats.verifiedRetainedCount,
      verifiedRetainedBytes: dirStats.verifiedRetainedBytes,
      unverifiedRetainedCount: dirStats.unverifiedRetainedCount,
      unverifiedRetainedBytes: dirStats.unverifiedRetainedBytes,
      emptyDirCount: dirStats.emptyDirCount,
      otherFileCount: discovered.unsupportedCount,
      errors,
    };
  } finally {
    if (owned) await source.close().catch(() => debugFallback('sourceCleanup.closeSource'));
  }
}

export async function executeSafeSourceCleanup(
  db: DatabaseSync,
  cfg: AppConfig,
  opts: {
    sourcePath: string;
    source?: ImportSource;
    expectedSourceIdentity?: string | null;
    scope?: string;
    minFileAgeMs?: number;
    planId?: string;
    cleanDuplicates: boolean;
    cleanRetained: boolean;
    pruneEmptyDirs: boolean;
    unlockedFolderKeys?: ReadonlySet<string>;
    signal?: AbortSignal;
    checkAllowed?: () => void;
  },
): Promise<SourceCleanupResult & { trashedFingerprints: string[] }> {
  if (!opts.cleanDuplicates && !opts.cleanRetained && !opts.pruneEmptyDirs) {
    throw new FolderOperationError('请至少选择一项清理内容', 400);
  }
  if (await diskSpace(cfg).check() === 'blocked') {
    throw new FolderOperationError(DISK_MESSAGE, 507);
  }
  opts.checkAllowed?.();
  const { source, owned } = await openValidatedSource(db, cfg, opts);
  try {
    const cache = plans.get(db);
    const plan = opts.planId && cache?.get(opts.planId);
    if (!plan || plan.expires <= Date.now() || plan.root !== source.root ||
        plan.scope !== (opts.scope ?? 'local') || plan.attachment !== rootAttachment(source.root)) {
      throw new FolderOperationError('清理预览已失效或来源已更换，请重新预览', 409);
    }
    cache!.delete(opts.planId!);
    const sourceMount = plan.attachment;
    const verifySourceMount = () => {
      opts.checkAllowed?.();
      if (!sourceMount || rootAttachment(source.root) !== sourceMount) {
        throw new Error('来源磁盘已断开或已更换');
      }
    };

    const activity = await inspectTransferActivity(source, opts.minFileAgeMs ?? 2000, false);
    if (activity.tempDeferredReason) {
      throw new FolderOperationError(activity.tempDeferredReason, 409);
    }
    const pendingTransferRequests = await countPendingTransferRequests(source);
    if (pendingTransferRequests > 0) {
      throw new FolderOperationError(
        `检测到 ${pendingTransferRequests} 项待处理的手机上传助手回执，请先完成入库再清理`,
        409,
      );
    }

    let trashedDuplicateCount = 0;
    let trashedDuplicateBytes = 0;
    let skippedDuplicateCount = 0;
    let cleanedRetainedCount = 0;
    let cleanedRetainedBytes = 0;
    let unverifiedRetainedCount = 0;
    let removedEmptyDirCount = 0;
    const errors: string[] = [];
    const trashedFingerprints: string[] = [];

    if (opts.cleanDuplicates) {
      const discovered = await discoverUnitsInDirectory(source.root, source);
      if (discovered.errors.length) throw new FolderOperationError('来源目录读取不完整，已停止清理，请重新预览', 409);
      const readyUnits = activity.youngRelPaths.size > 0
        ? discovered.units.filter((u) => !activity.youngRelPaths.has(u.relPath) && !(u.liveRelPath && activity.youngRelPaths.has(u.liveRelPath)))
        : discovered.units;

      for (const rawUnit of readyUnits) {
        if (opts.signal?.aborted) break;
        if (await diskSpace(cfg).check() === 'blocked') {
          throw new FolderOperationError(DISK_MESSAGE, 507);
        }
        verifySourceMount();
        let pinned: Awaited<ReturnType<typeof bindUnit>> | undefined;
        try {
          pinned = await bindUnit(source, rawUnit);
          const unit = pinned.unit;
          const quickHash = await computeQuickHash(unit.absPath, unit.stat.size);
          const dedup = await findDuplicateInLibrary(
            db, unit.absPath, unit.stat.size, quickHash, unit.liveAbsPath,
            undefined, opts.unlockedFolderKeys, { skipFullHashIfNoCandidates: true },
          );
          if (!dedup.match || dedup.match.id <= 0) continue;

          const existingMediaId = dedup.match.id;
          const expectedKey = dedup.contentKey;
          if (!plan.files.has(fileKey(unit.relPath, expectedKey, unit.bound.stats))) {
            skippedDuplicateCount++;
            errors.push(rawUnit.relPath + ' — 未在本次预览中或已更改，已保留，请重新预览');
            continue;
          }
          const preVerified = await verifyMediaIdentity(db, existingMediaId, opts.signal);
          verifySourceMount();
          if (preVerified !== expectedKey) {
            skippedDuplicateCount++;
            errors.push(`${rawUnit.relPath} — 图库副本校验未通过，已保留原文件`);
            continue;
          }

          const bound = unit.bound;
          const hashes = expectedKey.split(':');
          await bound.releaseFiles();
          for (const [i, entry] of bound.entries.entries()) {
            verifySourceMount();
            bound.check();
            await captureImportEntry(source, entry, bound.stats[i], hashes[i], async (captured, _stage, realCaptured) => {
              const key = await verifyMediaIdentity(db, existingMediaId, opts.signal);
              verifySourceMount();
              bound.check();
              if (key !== expectedKey) {
                throw new Error('已匹配图库副本已变化或不可用，已保留原文件');
              }
              const originalPath = i === 0 ? rawUnit.absPath : (rawUnit.liveAbsPath ?? rawUnit.absPath);
              await trashCapturedImport(captured, originalPath, realCaptured);
            });
          }
          trashedDuplicateCount++;
          trashedDuplicateBytes += rawUnit.stat.size + (rawUnit.liveSize ?? 0);
          trashedFingerprints.push(
            createHash('sha256').update(JSON.stringify([rawUnit.relPath, expectedKey])).digest('hex'),
          );
        } catch (err) {
          if (isDiskFull(err)) diskSpace(cfg).reportFull();
          if (
            isSpaceError(err) ||
            err instanceof FolderPrivacyUnavailableError ||
            (err as { statusCode?: number } | null)?.statusCode === 403 ||
            opts.signal?.aborted
          ) {
            throw err;
          }
          skippedDuplicateCount++;
          errors.push(`${rawUnit.relPath} — ${(err as Error).message}`);
        } finally {
          await pinned?.close();
        }
      }
    }

    if ((opts.cleanRetained || opts.pruneEmptyDirs) && !opts.signal?.aborted) {
      const dirStats = await cleanIngestDirectories(db, source, opts.pruneEmptyDirs, {
        plan, check: verifySourceMount,
        cleanRetained: opts.cleanRetained,
        signal: opts.signal,
      });
      cleanedRetainedCount = dirStats.cleanedRetainedCount;
      cleanedRetainedBytes = dirStats.cleanedRetainedBytes;
      unverifiedRetainedCount = dirStats.unverifiedRetainedCount;
      removedEmptyDirCount = dirStats.removedEmptyDirCount;
      errors.push(...dirStats.errors);
    }

    return {
      trashedDuplicateCount,
      trashedDuplicateBytes,
      skippedDuplicateCount,
      cleanedRetainedCount,
      cleanedRetainedBytes,
      unverifiedRetainedCount,
      removedEmptyDirCount,
      errorCount: errors.length,
      errors,
      trashedFingerprints,
    };
  } finally {
    if (owned) await source.close().catch(() => debugFallback('sourceCleanup.closeSource'));
  }
}
