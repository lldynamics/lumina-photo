import { rootAttachment, rootAvailable, retainedFileLookup } from './libraryRoots.js';
import { captureImportEntry, ImportSource, type ImportPin } from './importSource.js';
import { transferMediaFiles, type BoundTransferSources } from './fileTransfer.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import { syncMediaFts } from '../db/queries.js';
import type {
  ImportDuplicateInfo,
  ImportResult,
  LocalImportPreview,
  MediaType,
} from '../types.js';
import { findDuplicateInLibrary } from './dedup.js';
import {
  clearDeletedFoldersForActiveWrite,
  FolderOperationError,
  invalidateFolderTreeCache,
  normalizeFolderPath,
  resolveSafeFolderDir,
} from './folderAlbums.js';
import {
  FolderPrivacyUnavailableError,
  canonicalizeLibraryFolderPath,
  getBlockingLockForFolder,
  isCaseInsensitiveDirectory,
} from './folderPrivacy.js';
import { livePairCandidates, classifyFile, isIgnoredEntryName, type ClassifiedFile } from './formats.js';
import { computeQuickHash, fileIdentity, fileRevision } from './hash.js';
import { extractMediaMetadata, isLikelyLivePhotoPair } from './metadata.js';
import { isPathWithinAllowedRoots, trashCapturedImport } from './osTrash.js';
import type { ScanManager } from './scanner.js';

const DISCOVER_STAT_CONCURRENCY = 16;

interface UnitFileStat {
  size: number;
  mtimeMs: number;
  mtime: Date;
}

function toUnitStat(st: fs.BigIntStats): UnitFileStat {
  return { size: Number(st.size), mtimeMs: Number(st.mtimeMs), mtime: st.mtime };
}

interface StagedMediaUnit {
  absPath: string;
  relPath: string;
  filename: string;
  classified: ClassifiedFile;
  stat: UnitFileStat;
  liveAbsPath: string | null;
  liveExt: string | null;
  liveSize: number | null;
  identity?: fs.BigIntStats;
  liveIdentity?: fs.BigIntStats;
  bound?: BoundTransferSources;
}

async function bindUnit(source: ImportSource, unit: StagedMediaUnit) {
  const parent = path.posix.dirname(unit.relPath);
  const directory = await source.openDirectory(parent === '.' ? '' : parent);
  const names = [unit.filename, ...(unit.liveAbsPath ? [path.basename(unit.liveAbsPath)] : [])];
  const entries = names.map(name => path.join(directory.path, name));
  const pins: ImportPin[] = [];
  const releaseFiles = async () => { for (const pin of pins.splice(0)) await pin.close(); };
  const close = async () => { try { await releaseFiles(); } finally { await directory.close(); } };
  try {
    pins.push(await source.pin(entries[0], unit.identity!));
    if (unit.liveIdentity) pins.push(await source.pin(entries[1], unit.liveIdentity));
    const bound = { entries, stats: pins.map(pin => pin.identity), releaseFiles, source, check: directory.check };
    return { unit: { ...unit, stat: toUnitStat(pins[0].identity), liveSize: pins[1] ? Number(pins[1].identity.size) : null, absPath: pins[0].path, liveAbsPath: pins[1]?.path ?? null, bound }, close };
  } catch (error) { await close(); throw error; }
}

async function discoverUnitsInDirectory(
  rootDir: string, source?: ImportSource,
): Promise<{ units: StagedMediaUnit[]; unsupportedCount: number; unsupportedFiles: string[]; errors: string[] }> {
  const rootResolved = path.resolve(rootDir);
  const byDir = new Map<
    string,
    Array<{
      absPath: string;
      relPath: string;
      filename: string;
      stemLower: string;
      classified: ClassifiedFile;
      stat: UnitFileStat;
      identity?: fs.BigIntStats;
    }>
  >();
  let unsupportedCount = 0;
  const unsupportedFiles: string[] = [];
  const errors: string[] = [];

  const walk = async (absDir: string, relDir: string) => {
    const entries = await fsPromises
      .readdir(absDir, { withFileTypes: true })
      .catch((err: NodeJS.ErrnoException) => {
        errors.push(`${relDir || '.'}/ — 无法读取目录 (${err.code ?? err.message})`);
        return [];
      });
    const fileCandidates: Array<{
      name: string;
      relPath: string;
      absFile: string;
      classified: ClassifiedFile;
    }> = [];
    for (const d of entries) {
      const relPath = relDir ? `${relDir}/${d.name}` : d.name;
      const skip = () => {
        unsupportedCount++;
        if (unsupportedFiles.length < 100) unsupportedFiles.push(relPath + (d.isDirectory() ? '/' : ''));
      };
      if (d.isSymbolicLink()) { skip(); continue; }
      if (isIgnoredEntryName(d.name)) {
        if (d.name.startsWith('.') && !d.name.startsWith('._') && !d.name.startsWith('.lumina-') &&
            !['.ds_store', '.trash', '.trashes'].includes(d.name.toLowerCase())) skip();
        continue;
      }
      if (d.isDirectory()) {
        const nextRel = relDir ? `${relDir}/${d.name}` : d.name;
        try {
          if (source) {
            source.rememberDirectory(nextRel, await fsPromises.lstat(path.join(absDir, d.name), { bigint: true }));
            await source.withDirectory(nextRel, pinned => walk(pinned, nextRel));
          } else await walk(path.join(absDir, d.name), nextRel);
        } catch (error) { errors.push(`${nextRel} — ${(error as Error).message}`); }
      } else if (d.isFile()) {
        const classified = classifyFile(d.name);
        if (!classified) {
          skip();
          continue;
        }
        fileCandidates.push({
          name: d.name,
          relPath,
          absFile: path.join(absDir, d.name),
          classified,
        });
      }
    }

    for (let head = 0; head < fileCandidates.length; head += DISCOVER_STAT_CONCURRENCY) {
      const batch = fileCandidates.slice(head, head + DISCOVER_STAT_CONCURRENCY);
      const settled = await Promise.all(
        batch.map(async (fc) => {
          try {
            const bigStat = await fsPromises.lstat(fc.absFile, { bigint: true });
            return { fc, bigStat, err: null as NodeJS.ErrnoException | null };
          } catch (err) {
            return { fc, bigStat: null, err: err as NodeJS.ErrnoException };
          }
        }),
      );
      for (const { fc, bigStat, err } of settled) {
        if (err || !bigStat) {
          if (source) {
            errors.push(`${fc.relPath} — 来源身份不安全或已变化`);
          } else if (err) {
            errors.push(`${fc.relPath} — 无法读取文件 (${err.code ?? err.message})`);
          }
          continue;
        }
        if (source && (!bigStat.isFile() || bigStat.nlink !== 1n)) {
          errors.push(`${fc.relPath} — 来源身份不安全或已变化`);
          continue;
        }
        if (!bigStat.isFile()) continue;

        const ext = path.extname(fc.name);
        const stemLower = fc.name
          .slice(0, fc.name.length - ext.length)
          .toLowerCase();
        const list = byDir.get(relDir) ?? [];
        list.push({
          absPath: path.join(rootResolved, fc.relPath),
          identity: source ? bigStat : undefined,
          relPath: fc.relPath,
          filename: fc.name,
          stemLower,
          classified: fc.classified,
          stat: toUnitStat(bigStat),
        });
        byDir.set(relDir, list);
      }
    }
  };

  if (source) await source.withDirectory('', dir => walk(dir, ''));
  else await walk(rootResolved, '');

  const units: StagedMediaUnit[] = [];
  for (const filesInDir of byDir.values()) {
    const byStem = new Map<string, typeof filesInDir>();
    for (const f of filesInDir) {
      const list = byStem.get(f.stemLower) ?? [];
      list.push(f);
      byStem.set(f.stemLower, list);
    }

    const consumed = new Set<string>();
    for (const group of byStem.values()) {
      if (group.length < 2) continue;
      const pair = livePairCandidates(group);
      if (!pair) continue;
      const { photo, mov } = pair;

      const pairUnit: StagedMediaUnit = {
        identity: photo.identity, liveIdentity: mov.identity,
        absPath: photo.absPath,
        relPath: photo.relPath,
        filename: photo.filename,
        classified: photo.classified,
        stat: photo.stat,
        liveAbsPath: mov.absPath,
        liveExt: path.extname(mov.filename),
        liveSize: mov.stat.size,
      };
      const bound = source ? await bindUnit(source, pairUnit) : null;
      let paired: boolean;
      try { paired = await isLikelyLivePhotoPair(bound?.unit.absPath ?? photo.absPath, bound?.unit.liveAbsPath ?? mov.absPath); }
      finally { await bound?.close(); }
      if (paired) {
        consumed.add(mov.relPath);
        consumed.add(photo.relPath);
        units.push(pairUnit);
      }
    }

    for (const f of filesInDir) {
      if (consumed.has(f.relPath)) continue;
      units.push({
        absPath: f.absPath, identity: f.identity,
        relPath: f.relPath,
        filename: f.filename,
        classified: f.classified,
        stat: f.stat,
        liveAbsPath: null,
        liveExt: null,
        liveSize: null,
      });
    }
  }

  units.sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-CN'));
  return { units, unsupportedCount, unsupportedFiles, errors };
}

export function insertNewMediaRow(
  db: DatabaseSync,
  libraryId: number,
  folderPath: string,
  relPath: string,
  filename: string,
  classified: ClassifiedFile,
  destStat: Pick<fs.Stats, 'size' | 'mtimeMs'>,
  quickHash: string,
  fullHash: string,
  meta: Awaited<ReturnType<typeof extractMediaMetadata>>,
  liveRelPath: string | null,
  liveSize: number | null,
  bigStat?: fs.BigIntStats | null,
): number {
  const nowIso = new Date().toISOString();
  const indexedFileKey = bigStat ? `${bigStat.dev}:${bigStat.ino}` : null;
  const indexedFileRevision = bigStat ? fileRevision(bigStat) : null;
  const res = db
    .prepare(
      `
      INSERT INTO media (
        library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
        file_size, mtime_ms, quick_hash, full_hash, indexed_file_key, indexed_file_revision,
        taken_at, taken_at_ts, month_bucket, day_bucket,
        time_source, width, height, orientation, duration_ms, thumb_ready,
        live_photo_rel_path, live_photo_size, camera_make, camera_model, lens_model,
        focal_length, aperture, shutter_speed, iso, video_codec, audio_codec,
        gps_lat, gps_lng, location_name, is_screenshot, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, 0,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      `,
    )
    .run(
      libraryId,
      relPath,
      folderPath,
      filename,
      classified.ext,
      classified.mediaType,
      classified.mimeType,
      destStat.size,
      Math.round(destStat.mtimeMs),
      quickHash,
      fullHash,
      indexedFileKey,
      indexedFileRevision,
      meta.takenAt,
      meta.takenAtTs,
      meta.monthBucket,
      meta.dayBucket,
      meta.timeSource,
      meta.width,
      meta.height,
      meta.orientation,
      meta.durationMs,
      liveRelPath,
      liveSize,
      meta.cameraMake,
      meta.cameraModel,
      meta.lensModel,
      meta.focalLength,
      meta.aperture,
      meta.shutterSpeed,
      meta.iso,
      meta.videoCodec,
      meta.audioCodec,
      meta.gpsLat,
      meta.gpsLng,
      meta.locationName,
      classified.isScreenshot ? 1 : 0,
      nowIso,
      nowIso,
    );
  const id = toNumber(res.lastInsertRowid);
  syncMediaFts(db, id);
  return id;
}

// Concurrent local and browser imports must observe the preceding insert before deciding to skip.
const importQueues = new WeakMap<DatabaseSync, Map<string, Promise<void>>>();
async function acquireImport(db: DatabaseSync, quickHash: string) {
  const queues = importQueues.get(db) ?? new Map<string, Promise<void>>();
  importQueues.set(db, queues);
  const previous = queues.get(quickHash);
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  queues.set(quickHash, current);
  await previous;
  return () => {
    release();
    if (queues.get(quickHash) === current) queues.delete(quickHash);
  };
}

function resolveExistingPrefixRealPath(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const trailing: string[] = [];
  let cur = abs;
  while (true) {
    if (fs.existsSync(cur)) {
      try {
        const real = fs.realpathSync.native(cur);
        return trailing.length > 0 ? path.join(real, ...trailing) : real;
      } catch {
        return abs;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    trailing.unshift(path.basename(cur));
    cur = parent;
  }
}

export function assertNotOverlappingRegisteredLibraries(
  db: DatabaseSync,
  candidatePath: string,
  actionLabel = '外部目录',
): void {
  const candReal = resolveExistingPrefixRealPath(candidatePath);
  const libs = db
    .prepare('SELECT id, name, root_path FROM libraries')
    .all() as Array<{ id: number | bigint; name: string; root_path: string }>;

  for (const lib of libs) {
    const libReal = resolveExistingPrefixRealPath(String(lib.root_path));
    const fold = isCaseInsensitiveDirectory(libReal) || isCaseInsensitiveDirectory(candReal);
    const lhs = fold ? privacyCaseFold(candReal) : candReal;
    const rhs = fold ? privacyCaseFold(libReal) : libReal;
    if (
      lhs === rhs ||
      lhs.startsWith(rhs + path.sep) ||
      rhs.startsWith(lhs + path.sep)
    ) {
      throw new FolderOperationError(
        `${actionLabel}与已登记图库「${lib.name}」存在重叠或包含关系，请改用图库内移动/复制或选择图库外的独立目录`,
        403,
      );
    }
  }
}

async function storeImportedUnit(
  db: DatabaseSync, unit: StagedMediaUnit, libraryId: number, root: string, folder: string,
  mode: 'move' | 'copy', quickHash: string, contentKey: string, verifyVolumes: () => void, meta: Awaited<ReturnType<typeof extractMediaMetadata>>,
  didRecord?: (bytes: number) => void,
) {
  verifyVolumes();
  const dir = resolveSafeFolderDir(root, folder);
  await fsPromises.mkdir(dir, { recursive: true });
  verifyVolumes();
  return transferMediaFiles(unit.bound?.entries[0] ?? unit.absPath, unit.bound?.entries[1] ?? unit.liveAbsPath, dir, unit.filename, mode, async (name, liveName, verifiedHashes) => {
    verifyVolumes();
    const destPath = path.join(dir, name);
    const stat = await fsPromises.stat(destPath);
    if (contentKey) {
      if (verifiedHashes.join(':') !== contentKey) throw new Error('来源文件在导入期间发生变化');
    } else if ((await computeQuickHash(destPath, stat.size)) !== quickHash) {
      throw new Error('来源文件在导入期间发生变化');
    }
    const bigStat = await fsPromises.lstat(destPath, { bigint: true }).catch(() => null);
    const liveStat = liveName ? await fsPromises.stat(path.join(dir, liveName)).catch(() => null) : null;
    verifyVolumes();
    unit.bound?.check();
    const bytes = stat.size + (unit.liveSize ?? 0);
    withTransaction(db, () => {
      const newId = insertNewMediaRow(db, libraryId, folder, path.posix.join(folder, name), name, unit.classified, stat,
        quickHash, verifiedHashes[0], meta, liveName ? path.posix.join(folder, liveName) : null, unit.liveSize, bigStat);
      if (liveStat && verifiedHashes[1]) {
        db.prepare(
          'INSERT OR REPLACE INTO live_fingerprints (media_id, motion_hash, mtime_ms) VALUES (?, ?, ?)',
        ).run(newId, verifiedHashes[1], Math.round(liveStat.mtimeMs));
      }
      clearDeletedFoldersForActiveWrite(db, libraryId, folder);
      didRecord?.(bytes);
    });
    return bytes;
  }, retainedFileLookup(db, new Set()), false, verifyVolumes, verifyVolumes, unit.bound);
}

export async function importStagedUploads(
  db: DatabaseSync,
  cfg: AppConfig,
  scanner: ScanManager,
  opts: {
    stagingDir: string;
    receipts?: {
      read: (unit: string) => { bytes: number; duplicate?: ImportDuplicateInfo } | null;
      save: (unit: string, value: { bytes: number; duplicate?: ImportDuplicateInfo }) => void;
    };
    allowedLibraryIds?: number[] | null;
    unlockedFolderKeys?: ReadonlySet<string>;
    libraryId: number;
    targetFolderPath: string;
    organizeByMonth: boolean;
    skipDuplicates: boolean;
    assertTargetAllowed?: (folder: string) => void;
  },
): Promise<ImportResult> {
  const libRow = db
    .prepare('SELECT id, name, root_path, root_identity FROM libraries WHERE id = ?')
    .get(opts.libraryId) as
    | { id: number | bigint; name: string; root_path: string; root_identity: string | null }
    | undefined;
  if (!libRow) {
    throw new FolderOperationError('目标图库目录不存在', 404);
  }

  if (!rootAvailable(libRow.root_path, libRow.root_identity)) throw new FolderOperationError('图库原磁盘未连接', 409);
  const baseTargetFolder = opts.targetFolderPath
    ? canonicalizeLibraryFolderPath(libRow.root_path, opts.targetFolderPath)
    : '';
  if (
    getBlockingLockForFolder(
      db,
      opts.libraryId,
      baseTargetFolder,
      opts.unlockedFolderKeys,
    )
  ) {
    throw new FolderOperationError('目标文件夹已加密，请先解锁后再导入照片', 403);
  }
  const { units, unsupportedCount, unsupportedFiles, errors } = await discoverUnitsInDirectory(
    opts.stagingDir,
  );

  const duplicates: ImportDuplicateInfo[] = [];
  let importedCount = 0;
  let importedBytes = 0;

  await scanner.withWatchSuppressed([opts.libraryId], async () => {
    for (const unit of units) {
      let release: (() => void) | undefined;
      try {
        opts.assertTargetAllowed?.(baseTargetFolder);
        const saved = opts.receipts?.read(unit.relPath);
        if (saved) {
          if (saved.duplicate) duplicates.push(saved.duplicate);
          else { importedBytes += saved.bytes; importedCount++; }
          continue;
        }
        const quickHash = await computeQuickHash(unit.absPath, unit.stat.size);
        release = await acquireImport(db, quickHash);
        const dedup = await findDuplicateInLibrary(
          db,
          unit.absPath,
          unit.stat.size,
          quickHash,
          unit.liveAbsPath,
          opts.allowedLibraryIds,
          opts.unlockedFolderKeys,
          { skipFullHashIfNoCandidates: true },
        );

        const { contentKey, match: duplicateMatch } = dedup;
        if (duplicateMatch && opts.skipDuplicates) {
          duplicates.push({
            filename: unit.filename,
            fileSize: unit.stat.size,
            existingMediaId: duplicateMatch.id,
            existingLibrary: duplicateMatch.libraryName,
            existingPath: duplicateMatch.relPath,
          });
          opts.receipts?.save(unit.relPath, { bytes: 0, duplicate: duplicates[duplicates.length - 1] });
          continue;
        }

        const meta = await extractMediaMetadata(
          unit.absPath,
          unit.classified.ext,
          unit.classified.mediaType,
          unit.stat,
        );

        let destFolder = baseTargetFolder;
        if (opts.organizeByMonth) {
          const year = meta.monthBucket.slice(0, 4);
          const sub = `${year}/${meta.monthBucket}`;
          destFolder = canonicalizeLibraryFolderPath(
            libRow.root_path,
            destFolder ? `${destFolder}/${sub}` : sub,
          );
        }
        if (
          getBlockingLockForFolder(
            db,
            opts.libraryId,
            destFolder,
            opts.unlockedFolderKeys,
          )
        ) {
          throw new Error(`目标归档子目录「${destFolder}」已加密，请先解锁`);
        }

        importedBytes += await storeImportedUnit(db, unit, opts.libraryId, libRow.root_path,
          destFolder, 'copy', quickHash, contentKey, () => {
            opts.assertTargetAllowed?.(destFolder);
            if (!rootAvailable(libRow.root_path, libRow.root_identity)) throw new Error('目标图库已断开');
          }, meta, bytes => opts.receipts?.save(unit.relPath, { bytes }));
        importedCount++;
      } catch (err) {
        if (err instanceof FolderPrivacyUnavailableError || (err instanceof FolderOperationError && err.statusCode === 403)) throw err;
        errors.push(`${unit.relPath} — ${(err as Error).message}`);
      } finally { release?.(); }
    }
  });

  invalidateFolderTreeCache(libRow.root_path);
  if (importedCount > 0) {
    scanner.processPendingThumbnails().catch(() => {});
  }

  void cfg;

  return {
    totalScanned: units.length,
    importedCount,
    duplicateCount: duplicates.length,
    skippedUnsupported: unsupportedCount,
    unsupportedFiles,
    errorCount: errors.length,
    importedBytes,
    duplicates,
    errors,
  };
}

export async function previewLocalImport(
  db: DatabaseSync,
  sourcePathRaw: string,
  allowedRoots: string[] = [],
  unlockedFolderKeys?: ReadonlySet<string>,
): Promise<LocalImportPreview> {
  const sourcePath = path.resolve(sourcePathRaw.trim());
  if (!isPathWithinAllowedRoots(sourcePath, allowedRoots)) {
    throw new FolderOperationError('该来源目录不在允许访问的根目录白名单内', 403);
  }
  const st = await fsPromises.stat(sourcePath).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw new FolderOperationError('待导入目录不存在或不可读取', 400);
  }
  assertNotOverlappingRegisteredLibraries(db, sourcePath, '本地导入来源目录');

  await using source = new ImportSource(sourcePath);
  if (!isPathWithinAllowedRoots(source.root, allowedRoots)) throw new FolderOperationError('来源目录已变化', 403);
  assertNotOverlappingRegisteredLibraries(db, source.root, '本地导入来源目录');
  const { units, unsupportedCount, unsupportedFiles, errors } = await discoverUnitsInDirectory(sourcePath, source);

  const seenInSource = new Map<
    string,
    { relPath: string; filename: string }
  >();
  const duplicates: ImportDuplicateInfo[] = [];
  const sampleNewFiles: Array<{
    relPath: string;
    filename: string;
    fileSize: number;
    mediaType: MediaType;
  }> = [];

  let newFilesCount = 0;
  let newFilesBytes = 0;
  let duplicateBytes = 0;

  const sizeCounts = new Map<string, number>();
  for (const discovered of units) {
    const sig = `${discovered.stat.size}:${discovered.liveAbsPath ? 1 : 0}`;
    sizeCounts.set(sig, (sizeCounts.get(sig) ?? 0) + 1);
  }

  type PreviewUnitResult =
    | { ok: true; unit: StagedMediaUnit; dedup: Awaited<ReturnType<typeof findDuplicateInLibrary>> }
    | { ok: false; error: string };
  const results = new Array<PreviewUnitResult>(units.length);
  let nextUnitIdx = 0;
  const workerCount = Math.min(4, units.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextUnitIdx < units.length) {
        const idx = nextUnitIdx++;
        const discovered = units[idx];
        const pinned = await bindUnit(source, discovered);
        try {
          const unit = pinned.unit;
          const sig = `${unit.stat.size}:${unit.liveAbsPath ? 1 : 0}`;
          const uniqueInBatch = (sizeCounts.get(sig) ?? 0) <= 1;
          try {
            const dedup = await findDuplicateInLibrary(
              db,
              unit.absPath,
              unit.stat.size,
              undefined,
              unit.liveAbsPath,
              undefined,
              unlockedFolderKeys,
              { skipFullHashIfNoCandidates: uniqueInBatch },
            );
            results[idx] = { ok: true, unit, dedup };
          } catch (err) {
            if (err instanceof FolderPrivacyUnavailableError) throw err;
            results[idx] = { ok: false, error: `${unit.relPath} — ${(err as Error).message}` };
          }
        } finally {
          await pinned.close();
        }
      }
    }),
  );

  for (const entry of results) {
    if (!entry.ok) {
      errors.push(entry.error);
      continue;
    }
    const { unit, dedup } = entry;
    let match = dedup.match;

    if (!match && dedup.contentKey) {
      const localMatch = seenInSource.get(dedup.contentKey);
      if (localMatch) {
        match = {
          id: 0,
          libraryName: '本次导入源目录内重复',
          folderPath: '',
          relPath: localMatch.relPath,
          filename: localMatch.filename,
        };
      } else {
        seenInSource.set(dedup.contentKey, {
          relPath: unit.relPath,
          filename: unit.filename,
        });
      }
    }

    if (match) {
      duplicateBytes += unit.stat.size + (unit.liveSize ?? 0);
      duplicates.push({
        filename: unit.filename,
        sourcePath: unit.relPath,
        fileSize: unit.stat.size,
        existingMediaId: match.id,
        existingLibrary: match.libraryName,
        existingPath: match.relPath,
      });
    } else {
      newFilesCount++;
      newFilesBytes += unit.stat.size + (unit.liveSize ?? 0);
      if (sampleNewFiles.length < 30) {
        sampleNewFiles.push({
          relPath: unit.relPath,
          filename: unit.filename,
          fileSize: unit.stat.size,
          mediaType: unit.classified.mediaType,
        });
      }
    }
  }

  return {
    sourcePath,
    totalFiles: units.length,
    newFilesCount,
    newFilesBytes,
    duplicateCount: duplicates.length,
    duplicateBytes,
    unsupportedCount,
    unsupportedFiles,
    errors,
    duplicates,
    sampleNewFiles,
  };
}

export async function executeLocalImport(
  db: DatabaseSync,
  cfg: AppConfig,
  scanner: ScanManager,
  opts: {
    sourcePath: string;
    source?: ImportSource;
    targetLibraryId: number;
    targetFolderPath: string;
    structureMode: 'flat' | 'preserve' | 'by_month';
    transferMode: 'copy' | 'move';
    skipDuplicates: boolean;
    duplicateAction?: 'keep' | 'trash';
    unlockedFolderKeys?: ReadonlySet<string>;
    assertTargetAllowed?: (folder: string) => void;
  },
): Promise<ImportResult> {
  const sourcePath = path.resolve(opts.sourcePath.trim());
  if (!isPathWithinAllowedRoots(sourcePath, cfg.allowedRoots)) {
    throw new FolderOperationError('该来源目录不在允许访问的根目录白名单内', 403);
  }
  const st = await fsPromises.stat(sourcePath).catch(() => null);
  if (!st || !st.isDirectory()) {
    throw new FolderOperationError('待导入目录不存在', 400);
  }
  assertNotOverlappingRegisteredLibraries(db, sourcePath, '本地导入来源目录');

  const libRow = db
    .prepare('SELECT id, name, root_path, root_identity FROM libraries WHERE id = ?')
    .get(opts.targetLibraryId) as
    | { id: number | bigint; name: string; root_path: string; root_identity: string | null }
    | undefined;
  if (!libRow) {
    throw new FolderOperationError('目标图库目录不存在', 404);
  }

  if (!rootAvailable(libRow.root_path, libRow.root_identity)) throw new FolderOperationError('图库原磁盘未连接', 409);
  const baseTargetFolder = opts.targetFolderPath
    ? canonicalizeLibraryFolderPath(libRow.root_path, opts.targetFolderPath)
    : '';
  if (
    getBlockingLockForFolder(
      db,
      opts.targetLibraryId,
      baseTargetFolder,
      opts.unlockedFolderKeys,
    )
  ) {
    throw new FolderOperationError('目标文件夹已加密，请先解锁后再导入照片', 403);
  }
  opts.assertTargetAllowed?.(baseTargetFolder);
  const baseDestDir = resolveSafeFolderDir(libRow.root_path, baseTargetFolder);

  if (
    baseDestDir === sourcePath ||
    baseDestDir.startsWith(sourcePath + path.sep) ||
    sourcePath.startsWith(baseDestDir + path.sep)
  ) {
    throw new FolderOperationError(
      '源目录与目标相册目录存在包含/重叠关系，请改用「图库目录」直接扫描或选择其他目标相册',
      400,
    );
  }

  const sourceMount = rootAttachment(sourcePath);
  const verifyVolumes = () => {
    opts.assertTargetAllowed?.(baseTargetFolder);
    if (!sourceMount || rootAttachment(sourcePath) !== sourceMount || !rootAvailable(libRow.root_path, libRow.root_identity)) {
      throw new Error('导入磁盘已断开或已更换');
    }
  };
  await using ownedSource = opts.source ? undefined : new ImportSource(sourcePath);
  const source = opts.source ?? ownedSource!;
  if (!isPathWithinAllowedRoots(source.root, cfg.allowedRoots)) throw new FolderOperationError('来源目录已变化', 403);
  assertNotOverlappingRegisteredLibraries(db, source.root, '本地导入来源目录');
  const { units, unsupportedCount, unsupportedFiles, errors } = await discoverUnitsInDirectory(sourcePath, source);

  if (opts.transferMode === 'move' && errors.length) {
    throw new FolderOperationError('来源目录读取不完整，已保留来源文件。' + errors.join('、'), 409);
  }

  const duplicates: ImportDuplicateInfo[] = [];
  const duplicateTrashUnits: Array<{
    unit: StagedMediaUnit;
    hashes: string[];
    existingMediaId: number;
  }> = [];
  let importedCount = 0;
  let importedBytes = 0;
  let trashedDuplicateCount = 0;

  await scanner.withWatchSuppressed([opts.targetLibraryId], async () => {
    for (const discovered of units) {
      let pinned: Awaited<ReturnType<typeof bindUnit>> | undefined;
      let release: (() => void) | undefined;
      try {
        pinned = await bindUnit(source, discovered);
        const unit = pinned.unit;
        const quickHash = await computeQuickHash(unit.absPath, unit.stat.size);
        release = await acquireImport(db, quickHash);
        const dedup = await findDuplicateInLibrary(
          db,
          unit.absPath,
          unit.stat.size,
          quickHash,
          unit.liveAbsPath,
          undefined,
          opts.unlockedFolderKeys,
          { skipFullHashIfNoCandidates: true },
        );

        const { contentKey, match: duplicateMatch } = dedup;
        verifyVolumes();
        if (duplicateMatch && opts.skipDuplicates) {
          duplicates.push({
            filename: unit.filename,
            sourcePath: unit.relPath,
            fileSize: unit.stat.size,
            existingMediaId: duplicateMatch.id,
            existingLibrary: duplicateMatch.libraryName,
            existingPath: duplicateMatch.relPath,
          });
          if (
            opts.duplicateAction === 'trash' &&
            opts.transferMode === 'move' &&
            duplicateMatch.id > 0
          ) {
            duplicateTrashUnits.push({ unit: discovered, hashes: contentKey.split(':'), existingMediaId: duplicateMatch.id });
          }
          continue;
        }

        const meta = await extractMediaMetadata(
          unit.absPath,
          unit.classified.ext,
          unit.classified.mediaType,
          unit.stat,
          unit.filename,
        );

        let destFolder = baseTargetFolder;
        if (opts.structureMode === 'preserve') {
          const srcSubdir = path.posix.dirname(unit.relPath);
          if (srcSubdir && srcSubdir !== '.') {
            const cleanSub = normalizeFolderPath(srcSubdir);
            destFolder = canonicalizeLibraryFolderPath(
              libRow.root_path,
              destFolder ? `${destFolder}/${cleanSub}` : cleanSub,
            );
          }
        } else if (opts.structureMode === 'by_month') {
          const year = meta.monthBucket.slice(0, 4);
          const sub = `${year}/${meta.monthBucket}`;
          destFolder = canonicalizeLibraryFolderPath(
            libRow.root_path,
            destFolder ? `${destFolder}/${sub}` : sub,
          );
        }
        if (
          getBlockingLockForFolder(
            db,
            opts.targetLibraryId,
            destFolder,
            opts.unlockedFolderKeys,
          )
        ) {
          throw new Error(`目标归档子目录「${destFolder}」已加密，请先解锁`);
        }

        importedBytes += await storeImportedUnit(db, unit, opts.targetLibraryId, libRow.root_path,
          destFolder, opts.transferMode, quickHash, contentKey, () => {
            verifyVolumes();
            opts.assertTargetAllowed?.(destFolder);
          }, meta);
        importedCount++;
      } catch (err) {
        if (err instanceof FolderPrivacyUnavailableError ||
            (err instanceof FolderOperationError && err.statusCode === 403)) throw err;
        errors.push(`${discovered.relPath} — ${(err as Error).message}`);
      } finally { release?.(); await pinned?.close(); }
    }

    if (duplicateTrashUnits.length > 0) {
      const checkExistingDupStmt = db.prepare(
        `SELECT l.root_path, l.root_identity
         FROM media m JOIN libraries l ON l.id = m.library_id
         WHERE m.id = ? AND m.deleted_at IS NULL`,
      );
      for (const du of duplicateTrashUnits) {
        let pinned: Awaited<ReturnType<typeof bindUnit>> | undefined;
        try {
          pinned = await bindUnit(source, du.unit);
          const bound = pinned.unit.bound;
          await bound.releaseFiles();
          for (const [i, entry] of bound.entries.entries()) {
            verifyVolumes();
            bound.check();
            const dupLib = checkExistingDupStmt.get(du.existingMediaId) as
              | { root_path: string; root_identity: string | null } | undefined;
            if (!dupLib || !rootAvailable(dupLib.root_path, dupLib.root_identity)) {
              throw new Error('已匹配重复项所在图库当前不可用，已保留收件箱原文件');
            }
            await captureImportEntry(source, entry, bound.stats[i], du.hashes[i], trashCapturedImport);
          }
          trashedDuplicateCount++;
        } catch (error) { errors.push(`${du.unit.relPath} — ${(error as Error).message}`); }
        finally { await pinned?.close(); }
      }
    }
  });

  invalidateFolderTreeCache(libRow.root_path);
  if (importedCount > 0) {
    scanner.processPendingThumbnails().catch(() => {});
  }

  return {
    totalScanned: units.length,
    importedCount,
    duplicateCount: duplicates.length,
    trashedDuplicateCount,
    skippedUnsupported: unsupportedCount,
    unsupportedFiles,
    errorCount: errors.length,
    importedBytes,
    duplicates,
    errors,
  };
}
