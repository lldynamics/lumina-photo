import { debugFallback } from '../services/logger.js';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { withTransaction } from '../db/connection.js';
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import { insertMediaRecord, recomputeOrganizedFlag, syncMediaFtsBatch } from '../db/queries.js';
import { resolveTagEdits } from '../db/tagSpaces.js';
import type { ImportDuplicateInfo, ImportResult, LocalImportPreview, MediaType } from '../types.js';
import { findDuplicateInLibrary, verifyMediaIdentity } from './dedup.js';
import { transferMediaFiles, type BoundTransferSources } from './fileTransfer.js';
import { diskSpace, DISK_MESSAGE, isDiskFull, isSpaceError } from '../services/diskSpace.js';
import { clearDeletedFoldersForActiveWrite, FolderOperationError, invalidateFolderTreeCache, normalizeFolderPath, resolveSafeFolderDir } from './folderAlbums.js';
import { directLibraryFolderPath, FolderPrivacyUnavailableError, getBlockingLockForFolder, isCaseInsensitiveDirectory } from './folderPrivacy.js';
import { classifyFile, isIgnoredEntryName, livePairCandidates, type ClassifiedFile } from './formats.js';
import { computeQuickHash, fileMtimeMs, fileRevision } from './hash.js';
import { captureImportEntry, ImportSource, type ImportPin } from './importSource.js';
import { canonicalTarget, canonicalTargetBestEffort } from './canonicalPath.js';
import { retainedFileLookup, rootAttachment, rootAvailable } from './libraryRoots.js';
import { extractMediaMetadata, isLikelyLivePhotoPair } from './metadata.js';
import { appStorageExclusion, isPathWithinAllowedRoots, trashCapturedImport } from './osTrash.js';
import type { ScanManager } from './scanner.js';

const DISCOVER_STAT_CONCURRENCY = 16;

interface UnitFileStat {
  size: number;
  mtimeMs: number;
  mtime: Date;
}

const toUnitStat = (st: fs.BigIntStats): UnitFileStat => ({ size: Number(st.size), mtimeMs: Number(st.mtimeMs), mtime: st.mtime });

export interface StagedMediaUnit {
  absPath: string;
  relPath: string;
  filename: string;
  classified: ClassifiedFile;
  stat: UnitFileStat;
  revision?: string;
  liveAbsPath: string | null;
  liveRelPath?: string | null;
  liveExt: string | null;
  liveSize: number | null;
  liveRevision?: string;
  identity?: fs.BigIntStats;
  liveIdentity?: fs.BigIntStats;
  bound?: BoundTransferSources;
}

export interface PrecomputedFileHash {
  hash: string;
  revision: string;
}

export interface ImportPostAssignOptions {
  assertAllowed?: () => void;
  tagScope?: () => { allowed: number[] | null; unlocked: ReadonlySet<string> };
  albumId?: number | null;
  tagPaths?: readonly string[];
}

export interface LocalImportProgressSnapshot {
  phase: 'discovering' | 'importing' | 'done';
  processed: number;
  total: number;
  importedCount: number;
  duplicateCount: number;
  errorCount: number;
  importedBytes: number;
  currentFile: string | null;
}

export async function bindUnit(source: ImportSource, unit: StagedMediaUnit) {
  const parent = path.posix.dirname(unit.relPath);
  const directory = await source.openDirectory(parent === '.' ? '' : parent);
  const entries = [unit.filename, ...(unit.liveAbsPath ? [path.basename(unit.liveAbsPath)] : [])].map((name) => path.join(directory.path, name));
  const pins: ImportPin[] = [];
  const releaseFiles = async () => { for (const pin of pins.splice(0)) await pin.close(); };
  const close = async () => { try { await releaseFiles(); } finally { await directory.close(); } };
  try {
    pins.push(await source.pin(entries[0], unit.identity!));
    if (unit.liveIdentity) pins.push(await source.pin(entries[1], unit.liveIdentity));
    const bound = { entries, stats: pins.map((pin) => pin.identity), releaseFiles, source, check: directory.check };
    return {
      unit: { ...unit, stat: toUnitStat(pins[0].identity), liveSize: pins[1] ? Number(pins[1].identity.size) : null, absPath: pins[0].path, liveAbsPath: pins[1]?.path ?? null, bound },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function discoverUnitsInDirectory(
  rootDir: string,
  source?: ImportSource,
  deferUnpaired?: (candidate: StagedMediaUnit) => Promise<boolean>,
  pairingGroup?: (rel: string) => string | null | undefined,
) {
  const rootResolved = path.resolve(rootDir);
  const byDir = new Map<
    string,
    Array<{ absPath: string; relPath: string; filename: string; stemLower: string; classified: ClassifiedFile; stat: UnitFileStat; revision: string; identity?: fs.BigIntStats }>
  >();
  let unsupportedCount = 0;
  const unsupportedFiles: string[] = [];
  const errors: string[] = [];

  const walk = async (absDir: string, relDir: string) => {
    const entries = await fsPromises.readdir(absDir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      errors.push(`${relDir || '.'}/ — 无法读取目录 (${err.code ?? err.message})`);
      return [];
    });
    const fileCandidates: Array<{ name: string; relPath: string; absFile: string; classified: ClassifiedFile }> = [];
    for (const d of entries) {
      const relPath = relDir ? `${relDir}/${d.name}` : d.name;
      const skip = () => {
        unsupportedCount++;
        if (unsupportedFiles.length < 100) unsupportedFiles.push(relPath + (d.isDirectory() ? '/' : ''));
      };
      if (d.isSymbolicLink()) { skip(); continue; }
      if (isIgnoredEntryName(d.name)) {
        if (d.name.startsWith('.') && !d.name.startsWith('._') && !d.name.startsWith('.lumina-') && !['.ds_store', '.trash', '.trashes'].includes(d.name.toLowerCase())) {
          skip();
        }
        continue;
      }
      if (d.isDirectory()) {
        try {
          if (source) {
            source.rememberDirectory(relPath, await fsPromises.lstat(path.join(absDir, d.name), { bigint: true }));
            await source.withDirectory(relPath, (pinned) => walk(pinned, relPath));
          } else {
            await walk(path.join(absDir, d.name), relPath);
          }
        } catch (error) {
          errors.push(`${relPath} — ${(error as Error).message}`);
        }
      } else if (d.isFile()) {
        const classified = classifyFile(d.name);
        if (!classified) { skip(); continue; }
        fileCandidates.push({ name: d.name, relPath, absFile: path.join(absDir, d.name), classified });
      }
    }

    for (let head = 0; head < fileCandidates.length; head += DISCOVER_STAT_CONCURRENCY) {
      const batch = fileCandidates.slice(head, head + DISCOVER_STAT_CONCURRENCY);
      const settled = await Promise.all(
        batch.map(async (fc) => {
          try {
            return { fc, bigStat: await fsPromises.lstat(fc.absFile, { bigint: true }), err: null as NodeJS.ErrnoException | null };
          } catch (err) {
            return { fc, bigStat: null, err: err as NodeJS.ErrnoException };
          }
        }),
      );
      for (const { fc, bigStat, err } of settled) {
        if (err || !bigStat || (source && (!bigStat.isFile() || bigStat.nlink !== 1n))) {
          if (source) errors.push(`${fc.relPath} — 来源身份不安全或已变化`);
          else if (err) errors.push(`${fc.relPath} — 无法读取文件 (${err.code ?? err.message})`);
          continue;
        }
        if (!bigStat.isFile()) continue;
        const ext = path.extname(fc.name);
        const list = byDir.get(relDir) ?? [];
        list.push({
          absPath: path.join(rootResolved, fc.relPath),
          identity: source ? bigStat : undefined,
          revision: fileRevision(bigStat),
          relPath: fc.relPath,
          filename: fc.name,
          stemLower: fc.name.slice(0, fc.name.length - ext.length).toLowerCase(),
          classified: fc.classified,
          stat: toUnitStat(bigStat),
        });
        byDir.set(relDir, list);
      }
    }
  };

  if (source) await source.withDirectory('', (dir) => walk(dir, ''));
  else await walk(rootResolved, '');

  const units: StagedMediaUnit[] = [];
  for (const filesInDir of byDir.values()) {
    const byStem = new Map<string, typeof filesInDir>();
    for (const f of filesInDir) {
      // A manifest can explicitly pair a still/movie or declare a standalone
      // resource (null). Only ordinary files fall back to a shared stem.
      const declared = pairingGroup?.(f.relPath);
      if (declared === null) continue;
      const key = declared === undefined ? 'stem:' + f.stemLower : 'manifest:' + declared;
      const list = byStem.get(key) ?? [];
      list.push(f);
      byStem.set(key, list);
    }
    const consumed = new Set<string>();
    for (const [key, group] of byStem) {
      const pair = group.length >= 2 ? livePairCandidates(group, undefined, key.startsWith('manifest:')) : null;
      if (!pair) continue;
      const { photo, mov } = pair;
      const pairUnit: StagedMediaUnit = {
        identity: photo.identity,
        liveIdentity: mov.identity,
        revision: photo.revision,
        liveRevision: mov.revision,
        absPath: photo.absPath,
        relPath: photo.relPath,
        filename: photo.filename,
        classified: photo.classified,
        stat: photo.stat,
        liveAbsPath: mov.absPath,
        liveRelPath: mov.relPath,
        liveExt: path.extname(mov.filename),
        liveSize: mov.stat.size,
      };
      let paired = false;
      try {
        const bound = source ? await bindUnit(source, pairUnit) : null;
        try {
          paired = await isLikelyLivePhotoPair(bound?.unit.absPath ?? photo.absPath, bound?.unit.liveAbsPath ?? mov.absPath) === true;
          // A partially delivered MOV may lack the metadata needed to pair
          // it. Do not turn an undecidable pair into two standalone imports.
          if (!paired && bound && await deferUnpaired?.(bound.unit)) {
            consumed.add(mov.relPath);
            consumed.add(photo.relPath);
          }
        } finally {
          await bound?.close();
        }
      } catch (err) {
        errors.push(`${photo.relPath} — ${(err as Error).message}`);
        consumed.add(photo.relPath);
        consumed.add(mov.relPath);
        continue;
      }
      if (paired) {
        consumed.add(mov.relPath);
        consumed.add(photo.relPath);
        units.push(pairUnit);
      }
    }
    for (const f of filesInDir) {
      if (!consumed.has(f.relPath)) {
        units.push({ absPath: f.absPath, identity: f.identity, revision: f.revision, relPath: f.relPath, filename: f.filename, classified: f.classified, stat: f.stat, liveAbsPath: null, liveRelPath: null, liveExt: null, liveSize: null });
      }
    }
  }
  return { units: units.sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-CN')), unsupportedCount, unsupportedFiles, errors };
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
  return insertMediaRecord(
    db,
    {
      ...meta,
      libraryId,
      relPath,
      folderPath,
      filename,
      ext: classified.ext,
      mediaType: classified.mediaType,
      mimeType: classified.mimeType,
      fileSize: destStat.size,
      mtimeMs: Math.round(destStat.mtimeMs),
      quickHash,
      fullHash,
      indexedFileKey: bigStat ? `${bigStat.dev}:${bigStat.ino}` : null,
      indexedFileRevision: bigStat ? fileRevision(bigStat) : null,
      livePhotoRelPath: liveRelPath,
      livePhotoSize: liveSize,
      isScreenshot: classified.isScreenshot ? 1 : 0,
    },
    { syncFts: true },
  );
}

// Concurrent local and browser imports must observe the preceding insert before deciding to skip.
const importQueues = new WeakMap<DatabaseSync, Map<string, Promise<void>>>();
async function acquireImport(db: DatabaseSync, quickHash: string) {
  const queues = importQueues.get(db) ?? new Map<string, Promise<void>>();
  importQueues.set(db, queues);
  const previous = queues.get(quickHash);
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  queues.set(quickHash, current);
  await previous;
  return () => {
    release();
    if (queues.get(quickHash) === current) queues.delete(quickHash);
  };
}

function containsDirectory(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export function assertNotOverlappingRegisteredLibraries(db: DatabaseSync, candidatePath: string, actionLabel = '外部目录'): void {
  const candReal = canonicalTarget(candidatePath);
  const libs = db.prepare('SELECT id, name, root_path FROM libraries').all() as Array<{ id: number | bigint; name: string; root_path: string }>;
  for (const lib of libs) {
    const libReal = canonicalTargetBestEffort(String(lib.root_path));
    const fold = isCaseInsensitiveDirectory(libReal) || isCaseInsensitiveDirectory(candReal);
    const lhs = fold ? privacyCaseFold(candReal) : candReal;
    const rhs = fold ? privacyCaseFold(libReal) : libReal;
    if (containsDirectory(lhs, rhs) || containsDirectory(rhs, lhs)) {
      throw new FolderOperationError(
        `${actionLabel}与已登记图库「${lib.name}」存在重叠或包含关系，请改用图库内移动/复制或选择图库外的独立目录`,
        403,
      );
    }
  }
}

export function resolveImportTargetLibrary(db: DatabaseSync, cfg: AppConfig, libraryId: number, targetFolderPath: string, unlockedKeys?: ReadonlySet<string>) {
  const libRow = db.prepare('SELECT id, name, root_path, root_identity FROM libraries WHERE id = ?').get(libraryId) as
    | { id: number | bigint; name: string; root_path: string; root_identity: string | null }
    | undefined;
  if (!libRow) throw new FolderOperationError('目标图库目录不存在', 404);
  if (!rootAvailable(libRow.root_path, libRow.root_identity)) throw new FolderOperationError('图库原磁盘未连接', 409);
  const baseTargetFolder = targetFolderPath ? directLibraryFolderPath(libRow.root_path, targetFolderPath) : '';
  const reserved = appStorageExclusion(libRow.root_path, cfg);
  const assertWritable = (folder: string) => {
    if (reserved?.(folder)) throw new FolderOperationError('不能导入到应用数据或回收目录', 403);
  };
  assertWritable(baseTargetFolder);
  if (getBlockingLockForFolder(db, libraryId, baseTargetFolder, unlockedKeys)) {
    throw new FolderOperationError('目标文件夹已上锁，请先解锁后再导入照片', 403);
  }
  return { libRow, baseTargetFolder, assertWritable };
}

export function assertOutsideAppStorage(directory: string, cfg: AppConfig) {
  if (appStorageExclusion(directory, cfg)) {
    throw new FolderOperationError('来源目录与应用数据或保留目录重叠，请选择独立的目录', 403);
  }
}

export async function validateLocalImportSource(db: DatabaseSync, sourcePathRaw: string, allowedRoots: string[], missingMsg: string) {
  const sourcePath = path.resolve(sourcePathRaw.trim());
  if (!isPathWithinAllowedRoots(sourcePath, allowedRoots)) {
    throw new FolderOperationError('该来源目录不在允许访问的根目录白名单内', 403);
  }
  const st = await fsPromises.stat(sourcePath).catch(() => null);
  if (!st || !st.isDirectory()) throw new FolderOperationError(missingMsg, 400);
  assertNotOverlappingRegisteredLibraries(db, sourcePath, '本地导入来源目录');
  return sourcePath;
}

function resolveArchiveDestFolder(
  db: DatabaseSync,
  assertWritable: (folder: string) => void,
  libraryId: number,
  rootPath: string,
  baseTargetFolder: string,
  structureMode: 'flat' | 'preserve' | 'by_month',
  unitRelPath: string,
  monthBucket: string,
  unlockedKeys?: ReadonlySet<string>,
): string {
  let destFolder = baseTargetFolder;
  let sub = '';
  if (structureMode === 'preserve') {
    const srcSubdir = path.posix.dirname(unitRelPath);
    if (srcSubdir && srcSubdir !== '.') sub = normalizeFolderPath(srcSubdir);
  } else if (structureMode === 'by_month') {
    sub = `${monthBucket.slice(0, 4)}/${monthBucket}`;
  }
  if (sub) {
    destFolder = directLibraryFolderPath(rootPath, destFolder ? `${destFolder}/${sub}` : sub);
  }
  assertWritable(destFolder);
  if (getBlockingLockForFolder(db, libraryId, destFolder, unlockedKeys)) {
    throw new Error(`目标归档子目录「${destFolder}」已上锁，请先解锁`);
  }
  return destFolder;
}

function applyPostImportAssignInTx(
  db: DatabaseSync,
  mediaId: number,
  libraryId: number,
  postAssign?: ImportPostAssignOptions,
): void {
  if (!postAssign) return;
  postAssign.assertAllowed?.();
  const nowIso = new Date().toISOString();
  let touchedOrg = false;
  let touchedTags = false;

  if (postAssign.albumId && Number.isInteger(postAssign.albumId) && postAssign.albumId > 0) {
    const exists = db.prepare('SELECT id FROM albums WHERE id = ?').get(postAssign.albumId);
    if (exists) {
      db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?, ?, ?)').run(
        postAssign.albumId,
        mediaId,
        nowIso,
      );
      db.prepare('UPDATE albums SET updated_at = ? WHERE id = ?').run(nowIso, postAssign.albumId);
      touchedOrg = true;
    }
  }

  if (postAssign.tagPaths && postAssign.tagPaths.length > 0) {
    // Background imports have no user session. Limit them to the destination
    // library and never infer a personal tag from an uploaded name.
    const { allowed, unlocked } = postAssign.tagScope?.() ?? { allowed: [libraryId], unlocked: new Set<string>() };
    const linkTag = db.prepare('INSERT OR IGNORE INTO media_tags (tag_id, media_id) VALUES (?, ?)');
    for (const tagPath of postAssign.tagPaths) {
      if (!tagPath) continue;
      const edits = resolveTagEdits(db, {
        path: tagPath, mediaIds: [mediaId], remove: false, allowed, unlocked,
      });
      for (const edit of edits) {
        if (edit.personal) throw new FolderOperationError('导入时不能分配个人标签', 403);
        for (const id of edit.mediaIds) {
          if (linkTag.run(edit.tagId, id).changes) {
            touchedOrg = true;
            touchedTags = true;
          }
        }
      }
    }
  }

  if (touchedOrg) recomputeOrganizedFlag(db, [mediaId]);
  if (touchedTags) syncMediaFtsBatch(db, [mediaId]);
}

async function storeImportedUnit(
  db: DatabaseSync,
  unit: StagedMediaUnit,
  libraryId: number,
  root: string,
  folder: string,
  mode: 'move' | 'copy',
  quickHash: string,
  contentKey: string,
  verifyVolumes: () => void,
  meta: Awaited<ReturnType<typeof extractMediaMetadata>>,
  didRecord?: (bytes: number, mediaId: number, contentKey: string) => void,
  transferOpts?: { ephemeralSource?: boolean; precomputedHashes?: ReadonlyArray<PrecomputedFileHash | undefined>; holdNameConflicts?: boolean },
  postAssign?: ImportPostAssignOptions,
) {
  verifyVolumes();
  const dir = resolveSafeFolderDir(root, folder);
  await fsPromises.mkdir(dir, { recursive: true });
  verifyVolumes();
  const retained = retainedFileLookup(db, new Set());
  return transferMediaFiles(
    unit.bound?.entries[0] ?? unit.absPath,
    unit.bound?.entries[1] ?? unit.liveAbsPath,
    dir,
    unit.filename,
    mode,
    async (name, liveName, verifiedHashes) => {
      verifyVolumes();
      const destPath = path.join(dir, name);
      const stat = await fsPromises.stat(destPath);
      if (contentKey) {
        if (verifiedHashes.join(':') !== contentKey) throw new Error('来源文件在导入期间发生变化');
      } else if ((await computeQuickHash(destPath, stat.size)) !== quickHash) {
        throw new Error('来源文件在导入期间发生变化');
      }
      const bigStat = await fsPromises.lstat(destPath, { bigint: true }).catch(() => null);
      const liveStat = liveName ? await fsPromises.stat(path.join(dir, liveName), { bigint: true }).catch(() => null) : null;
      verifyVolumes();
      unit.bound?.check();
      const bytes = stat.size + (unit.liveSize ?? 0);
      withTransaction(db, () => {
        const newId = insertNewMediaRow(
          db, libraryId, folder, path.posix.join(folder, name), name, unit.classified, stat, quickHash, verifiedHashes[0],
          meta, liveName ? path.posix.join(folder, liveName) : null, unit.liveSize, bigStat,
        );
        if (liveStat && verifiedHashes[1]) {
          db.prepare('INSERT OR REPLACE INTO live_fingerprints (media_id, motion_hash, mtime_ms, file_revision) VALUES (?, ?, ?, ?)').run(
            newId, verifiedHashes[1], fileMtimeMs(liveStat), fileRevision(liveStat),
          );
        }
        applyPostImportAssignInTx(db, newId, libraryId, postAssign);
        clearDeletedFoldersForActiveWrite(db, libraryId, folder);
        didRecord?.(bytes, newId, verifiedHashes.join(':'));
      });
      return bytes;
    },
    (destination) => {
      if (!retained(destination)) return false;
      if (transferOpts?.holdNameConflicts) throw Object.assign(new Error('目标文件已存在'), { code: 'EEXIST' });
      return true;
    },
    transferOpts?.holdNameConflicts ?? false,
    verifyVolumes,
    verifyVolumes,
    unit.bound,
    transferOpts,
  );
}

export class PartialUploadSpaceError extends Error {
  readonly statusCode = 507;
  constructor(message: string, readonly partialResult: ImportResult) {
    super(message);
  }
}

export async function importStagedUploads(
  db: DatabaseSync,
  cfg: AppConfig,
  scanner: ScanManager,
  opts: {
    stagingDir: string;
    multipartFiles?: readonly { path: string; filename: string }[];
    holdNameConflicts?: boolean;
    receipts?: {
      read: (unit: string) => { bytes: number; duplicate?: ImportDuplicateInfo } | null;
      save: (unit: string, value: { bytes: number; duplicate?: ImportDuplicateInfo }) => void;
    };
    precomputedHashes?: ReadonlyMap<string, PrecomputedFileHash>;
    allowedLibraryIds?: number[] | null;
    unlockedFolderKeys?: ReadonlySet<string>;
    duplicateStillVisible?: (id: number) => boolean;
    libraryId: number;
    targetFolderPath: string;
    organizeByMonth: boolean;
    structureMode?: 'flat' | 'preserve' | 'by_month';
    skipDuplicates: boolean;
    postAssign?: ImportPostAssignOptions;
    assertTargetAllowed?: (folder: string) => void;
  },
): Promise<ImportResult> {
  const { libRow, baseTargetFolder, assertWritable } = resolveImportTargetLibrary(db, cfg, opts.libraryId, opts.targetFolderPath, opts.unlockedFolderKeys);
  const { units, unsupportedCount, unsupportedFiles, errors } = await discoverUnitsInDirectory(opts.stagingDir);
  // Link each result to the server-chosen staging path. Filenames alone are not unique.
  const indexByPath = new Map(opts.multipartFiles?.map((item, index) => [item.path, index]));
  const fileResults: ImportResult['fileResults'] = opts.multipartFiles?.map((item, index) => (
    { index, status: classifyFile(item.filename) ? 'failed' : 'unsupported' }
  ));
  const markUnit = (unit: StagedMediaUnit, status: 'imported' | 'duplicate' | 'failed', error?: string) => {
    if (!fileResults) return;
    for (const file of [unit.absPath, unit.liveAbsPath]) {
      const index = file ? indexByPath.get(file) : undefined;
      if (index !== undefined) fileResults[index] = { index, status, ...(error && { error }) };
    }
  };
  const structureMode: 'flat' | 'preserve' | 'by_month' =
    opts.structureMode === 'flat' || opts.structureMode === 'preserve' || opts.structureMode === 'by_month'
      ? opts.structureMode
      : opts.organizeByMonth
        ? 'by_month'
        : 'flat';
  const duplicates: ImportDuplicateInfo[] = [];
  let importedCount = 0;
  let importedBytes = 0;
  const result = (): ImportResult => ({
    ...(fileResults && { fileResults }), totalScanned: units.length, importedCount,
    duplicateCount: duplicates.length, skippedUnsupported: unsupportedCount, unsupportedFiles,
    errorCount: errors.length, importedBytes, duplicates, errors,
  });

  await scanner.withWatchSuppressed([opts.libraryId], async () => {
    let nextIdx = 0;
    let fatalError: unknown = null;
    const concurrency = Math.min(3, Math.max(1, units.length));

    const worker = async () => {
      while (!fatalError) {
        const idx = nextIdx++;
        if (idx >= units.length) break;
        const unit = units[idx];
        if (await diskSpace(cfg).check() === 'blocked') {
          fatalError = new FolderOperationError(DISK_MESSAGE, 507);
          break;
        }
        let release: (() => void) | undefined;
        try {
          opts.assertTargetAllowed?.(baseTargetFolder);
          const saved = opts.receipts?.read(unit.relPath);
          if (saved && (!saved.duplicate || opts.duplicateStillVisible?.(saved.duplicate.existingMediaId) !== false)) {
            if (saved.duplicate) duplicates.push(saved.duplicate);
            else { importedBytes += saved.bytes; importedCount++; }
            markUnit(unit, saved.duplicate ? 'duplicate' : 'imported');
            continue;
          }
          const primaryPre = opts.precomputedHashes?.get(unit.absPath);
          const trustedPrimary = primaryPre && unit.revision && primaryPre.revision === unit.revision ? primaryPre : undefined;
          const livePre = unit.liveAbsPath ? opts.precomputedHashes?.get(unit.liveAbsPath) : undefined;
          const trustedLive = livePre && unit.liveRevision && livePre.revision === unit.liveRevision ? livePre : undefined;

          const quickHash = await computeQuickHash(unit.absPath, unit.stat.size);
          release = await acquireImport(db, quickHash);
          if (fatalError) break;
          const { contentKey, match: duplicateMatch } = await findDuplicateInLibrary(
            db, unit.absPath, unit.stat.size, quickHash, unit.liveAbsPath, opts.allowedLibraryIds, opts.unlockedFolderKeys,
            {
              skipFullHashIfNoCandidates: true,
              precomputedFullHash: trustedPrimary?.hash,
              precomputedLiveFullHash: trustedLive?.hash,
            },
          );
          if (duplicateMatch && opts.skipDuplicates && opts.duplicateStillVisible?.(duplicateMatch.id) !== false) {
            const info: ImportDuplicateInfo = {
              filename: unit.filename, fileSize: unit.stat.size + (unit.liveSize ?? 0), existingMediaId: duplicateMatch.id,
              existingLibrary: duplicateMatch.libraryName, existingPath: duplicateMatch.relPath,
            };
            duplicates.push(info);
            markUnit(unit, 'duplicate');
            opts.receipts?.save(unit.relPath, { bytes: 0, duplicate: info });
            continue;
          }

          const meta = await extractMediaMetadata(unit.absPath, unit.classified.ext, unit.classified.mediaType, unit.stat, unit.filename);
          const destFolder = resolveArchiveDestFolder(
            db, assertWritable, opts.libraryId, libRow.root_path, baseTargetFolder, structureMode, unit.relPath, meta.monthBucket, opts.unlockedFolderKeys,
          );
          const index = indexByPath.get(unit.absPath);
          const originalName = index === undefined ? undefined : opts.multipartFiles?.[index]?.filename;
          const bytes = await storeImportedUnit(
            db, originalName ? { ...unit, filename: originalName } : unit,
            opts.libraryId, libRow.root_path, destFolder, 'copy', quickHash, contentKey,
            () => {
              opts.assertTargetAllowed?.(destFolder);
              if (!rootAvailable(libRow.root_path, libRow.root_identity)) throw new Error('目标图库已断开');
            },
            meta,
            (bytes) => opts.receipts?.save(unit.relPath, { bytes }),
            {
              ephemeralSource: true,
              holdNameConflicts: opts.holdNameConflicts,
              precomputedHashes: unit.liveAbsPath ? [trustedPrimary, trustedLive] : [trustedPrimary],
            },
            opts.postAssign,
          );
          // Read the shared counter after the await, once this worker has committed.
          importedBytes += bytes;
          importedCount++;
          markUnit(unit, 'imported');
        } catch (err) {
          if (err instanceof FolderPrivacyUnavailableError || (err instanceof FolderOperationError && err.statusCode === 403) || isSpaceError(err)) {
            fatalError ??= err;
            break;
          }
          const detail = opts.holdNameConflicts && (err as NodeJS.ErrnoException).code === 'EEXIST'
            ? '目标已有同名文件，原文件未覆盖。可选择自动改名后重试。'
            : (err as Error).message;
          errors.push(`${unit.relPath} — ${detail}`);
          markUnit(unit, 'failed', detail);
        } finally {
          release?.();
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, worker));
    // Other workers can commit before the target volume fills. Keep HTTP 507
    // so the queue stops, but return their receipts even with dedup disabled.
    if (fileResults && isSpaceError(fatalError) && (importedCount || duplicates.length)) {
      const full = isDiskFull(fatalError);
      if (full) diskSpace(cfg).reportFull();
      const message = full ? DISK_MESSAGE : (fatalError as Error).message;
      for (const unit of units) {
        const index = indexByPath.get(unit.absPath);
        if (index === undefined || fileResults[index].status !== 'failed' || fileResults[index].error) continue;
        markUnit(unit, 'failed', message);
        errors.push(`${unit.relPath} — ${message}`);
      }
      throw new PartialUploadSpaceError(message, result());
    }
    if (fatalError) throw fatalError;
  }).finally(() => {
    // Earlier units may have committed before space ran out.
    invalidateFolderTreeCache(libRow.root_path);
    if (importedCount > 0) scanner.processPendingThumbnails().catch(() => debugFallback('importer.scheduleThumbnails'));
  });
  for (const item of fileResults ?? []) {
    if (item.status === 'failed' && !item.error) item.error = '未能读取或识别此文件';
  }
  return result();
}

export async function previewLocalImport(
  db: DatabaseSync,
  sourcePathRaw: string,
  cfg: AppConfig,
  unlockedFolderKeys?: ReadonlySet<string>,
  duplicateStillVisible?: (id: number) => boolean,
): Promise<LocalImportPreview> {
  const { allowedRoots } = cfg;
  const sourcePath = await validateLocalImportSource(db, sourcePathRaw, allowedRoots, '待导入目录不存在或不可读取');
  await using source = new ImportSource(sourcePath);
  if (!isPathWithinAllowedRoots(source.root, allowedRoots)) throw new FolderOperationError('来源目录已变化', 403);
  assertOutsideAppStorage(source.root, cfg);
  assertNotOverlappingRegisteredLibraries(db, source.root, '本地导入来源目录');
  const { units, unsupportedCount, unsupportedFiles, errors } = await discoverUnitsInDirectory(sourcePath, source);

  const sizeCounts = new Map<string, number>();
  for (const d of units) {
    const sig = `${d.stat.size}:${d.liveAbsPath ? 1 : 0}`;
    sizeCounts.set(sig, (sizeCounts.get(sig) ?? 0) + 1);
  }

  type PreviewUnitResult = { ok: true; unit: StagedMediaUnit; dedup: Awaited<ReturnType<typeof findDuplicateInLibrary>> } | { ok: false; error: string };
  const results = new Array<PreviewUnitResult>(units.length);
  let nextUnitIdx = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, units.length) }, async () => {
      while (nextUnitIdx < units.length) {
        const idx = nextUnitIdx++;
        const rawUnit = units[idx];
        let pinned: Awaited<ReturnType<typeof bindUnit>> | null = null;
        try {
          pinned = await bindUnit(source, rawUnit);
          const unit = pinned.unit;
          const uniqueInBatch = (sizeCounts.get(`${unit.stat.size}:${unit.liveAbsPath ? 1 : 0}`) ?? 0) <= 1;
          results[idx] = {
            ok: true,
            unit,
            dedup: await findDuplicateInLibrary(db, unit.absPath, unit.stat.size, undefined, unit.liveAbsPath, undefined, unlockedFolderKeys, { skipFullHashIfNoCandidates: uniqueInBatch, previewOnly: true }),
          };
        } catch (err) {
          if (err instanceof FolderPrivacyUnavailableError) throw err;
          results[idx] = { ok: false, error: `${rawUnit.relPath} — ${(err as Error).message}` };
        } finally {
          await pinned?.close();
        }
      }
    }),
  );

  const seenInSource = new Map<string, { relPath: string; filename: string }>();
  const duplicates: ImportDuplicateInfo[] = [];
  const sampleNewFiles: Array<{ relPath: string; filename: string; fileSize: number; mediaType: MediaType }> = [];
  let newFilesCount = 0;
  let newFilesBytes = 0;
  let duplicateBytes = 0;

  for (const entry of results) {
    if (!entry.ok) { errors.push(entry.error); continue; }
    const { unit, dedup } = entry;
    let match = dedup.match;
    if (match && duplicateStillVisible && !duplicateStillVisible(match.id)) match = null;
    if (!match && dedup.contentKey) {
      const localMatch = seenInSource.get(dedup.contentKey);
      if (localMatch) {
        match = { id: 0, libraryName: '本次导入源目录内重复', folderPath: '', relPath: localMatch.relPath, filename: localMatch.filename };
      } else {
        seenInSource.set(dedup.contentKey, { relPath: unit.relPath, filename: unit.filename });
      }
    }
    if (match) {
      duplicateBytes += unit.stat.size + (unit.liveSize ?? 0);
      duplicates.push({ filename: unit.filename, sourcePath: unit.relPath, fileSize: unit.stat.size, existingMediaId: match.id, existingLibrary: match.libraryName, existingPath: match.relPath });
    } else {
      newFilesCount++;
      newFilesBytes += unit.stat.size + (unit.liveSize ?? 0);
      if (sampleNewFiles.length < 30) {
        sampleNewFiles.push({ relPath: unit.relPath, filename: unit.filename, fileSize: unit.stat.size, mediaType: unit.classified.mediaType });
      }
    }
  }
  return { sourcePath, totalFiles: units.length, newFilesCount, newFilesBytes, duplicateCount: duplicates.length, duplicateBytes, unsupportedCount, unsupportedFiles, errors, duplicates, sampleNewFiles };
}

export async function executeLocalImport(
  db: DatabaseSync,
  cfg: AppConfig,
  scanner: ScanManager,
  opts: {
    sourcePath: string;
    expectedSourceRoot?: string;
    source?: ImportSource;
    targetLibraryId: number;
    targetFolderPath: string;
    structureMode: 'flat' | 'preserve' | 'by_month';
    transferMode: 'copy' | 'move';
    skipDuplicates: boolean;
    duplicateAction?: 'keep' | 'trash';
    unlockedFolderKeys?: ReadonlySet<string>;
    duplicateStillVisible?: (id: number) => boolean;
    assertTargetAllowed?: (folder: string) => void;
    excludeRelPaths?: ReadonlySet<string>;
    postAssign?: ImportPostAssignOptions;
    signal?: AbortSignal;
    onProgress?: (progress: LocalImportProgressSnapshot) => void;
    prepareUnit?: (unit: StagedMediaUnit) => Promise<'move' | 'copy' | 'skip'>;
    deferUnpaired?: (candidate: StagedMediaUnit) => Promise<boolean>;
    pairingGroup?: (rel: string) => string | null | undefined;
    completeCopiedPair?: (unit: StagedMediaUnit, root: string, folder: string, check: () => void) => Promise<boolean>;
    onUnitCommitting?: (unit: StagedMediaUnit, mediaId: number, duplicate: boolean, bytes: number, contentKey: string) => void;
    onUnitImported?: (relPath: string, mediaId: number, duplicate: boolean, bytes: number, contentKey?: string) => void;
    duplicateScopeFor?: (relPath: string) => number[] | undefined;
  },
): Promise<ImportResult> {
  opts.onProgress?.({
    phase: 'discovering',
    processed: 0,
    total: 0,
    importedCount: 0,
    duplicateCount: 0,
    errorCount: 0,
    importedBytes: 0,
    currentFile: null,
  });
  const sourcePath = await validateLocalImportSource(db, opts.sourcePath, cfg.allowedRoots, '待导入目录不存在');
  const { libRow, baseTargetFolder, assertWritable } = resolveImportTargetLibrary(db, cfg, opts.targetLibraryId, opts.targetFolderPath, opts.unlockedFolderKeys);
  opts.assertTargetAllowed?.(baseTargetFolder);
  const baseDestDir = resolveSafeFolderDir(libRow.root_path, baseTargetFolder);
  if (containsDirectory(baseDestDir, sourcePath) || containsDirectory(sourcePath, baseDestDir)) {
    throw new FolderOperationError('源目录与目标相册目录存在包含/重叠关系，请改用「图库目录」直接扫描或选择其他目标相册', 400);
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
  if ((opts.expectedSourceRoot && opts.expectedSourceRoot !== source.root) || !isPathWithinAllowedRoots(source.root, cfg.allowedRoots)) {
    throw new FolderOperationError('来源目录已变化', 403);
  }
  assertOutsideAppStorage(source.root, cfg);
  assertNotOverlappingRegisteredLibraries(db, source.root, '本地导入来源目录');
  opts.signal?.throwIfAborted();
  const discoveredAll = await discoverUnitsInDirectory(sourcePath, source, opts.deferUnpaired, opts.pairingGroup);
  const { unsupportedCount, unsupportedFiles, errors } = discoveredAll;
  const units = opts.excludeRelPaths?.size
    ? discoveredAll.units.filter((u) => !opts.excludeRelPaths!.has(u.relPath) && !(u.liveRelPath && opts.excludeRelPaths!.has(u.liveRelPath)))
    : discoveredAll.units;
  if (opts.transferMode === 'move' && errors.length) {
    throw new FolderOperationError('来源目录读取不完整，已保留来源文件。' + errors.join('、'), 409);
  }

  const duplicates: ImportDuplicateInfo[] = [];
  const duplicateTrashUnits: Array<{ unit: StagedMediaUnit; hashes: string[]; existingMediaId: number }> = [];
  let importedCount = 0;
  let importedBytes = 0;
  let trashedDuplicateCount = 0;
  let skippedUnits = 0;
  let processed = 0;
  const emitProgress = (currentFile: string | null, phase: 'importing' | 'done' = 'importing') => {
    opts.onProgress?.({
      phase,
      processed,
      total: units.length,
      importedCount,
      duplicateCount: duplicates.length,
      errorCount: errors.length,
      importedBytes,
      currentFile,
    });
  };
  emitProgress(units[0]?.relPath ?? null, 'importing');

  await scanner.withWatchSuppressed([opts.targetLibraryId], async () => {
    for (const discovered of units) {
      if (opts.signal?.aborted) break;
      if (await diskSpace(cfg).check() === 'blocked') throw new FolderOperationError(DISK_MESSAGE, 507);
      if (opts.signal?.aborted) break;
      emitProgress(discovered.relPath, 'importing');
      let pinned: Awaited<ReturnType<typeof bindUnit>> | undefined;
      let release: (() => void) | undefined;
      try {
        pinned = await bindUnit(source, discovered);
        const unit = pinned.unit;
        const mode = await opts.prepareUnit?.(unit) ?? opts.transferMode;
        if (mode === 'skip') { skippedUnits++; continue; }
        const quickHash = await computeQuickHash(unit.absPath, unit.stat.size);
        release = await acquireImport(db, quickHash);
        const { contentKey, match: duplicateMatch } = await findDuplicateInLibrary(
          db, unit.absPath, unit.stat.size, quickHash, unit.liveAbsPath,
          opts.duplicateScopeFor?.(unit.relPath), opts.unlockedFolderKeys, { skipFullHashIfNoCandidates: true },
        );
        verifyVolumes();
        if (duplicateMatch && opts.skipDuplicates && opts.duplicateStillVisible?.(duplicateMatch.id) !== false) {
          if (opts.onUnitCommitting) {
            withTransaction(db, () => opts.onUnitCommitting!(
              unit, duplicateMatch.id, true, unit.stat.size + (unit.liveSize ?? 0), contentKey,
            ));
          }
          duplicates.push({
            filename: unit.filename, sourcePath: unit.relPath, fileSize: unit.stat.size,
            existingMediaId: duplicateMatch.id, existingLibrary: duplicateMatch.libraryName, existingPath: duplicateMatch.relPath,
          });
          opts.onUnitImported?.(unit.relPath, duplicateMatch.id, true, unit.stat.size + (unit.liveSize ?? 0), contentKey);
          if (opts.duplicateAction === 'trash' && mode === 'move' && duplicateMatch.id > 0) {
            duplicateTrashUnits.push({ unit: discovered, hashes: contentKey.split(':'), existingMediaId: duplicateMatch.id });
          }
          continue;
        }

        const meta = await extractMediaMetadata(unit.absPath, unit.classified.ext, unit.classified.mediaType, unit.stat, unit.filename);
        const destFolder = resolveArchiveDestFolder(
          db, assertWritable, opts.targetLibraryId, libRow.root_path, baseTargetFolder, opts.structureMode, unit.relPath, meta.monthBucket, opts.unlockedFolderKeys,
        );
        if (mode === 'copy' && unit.liveAbsPath && await opts.completeCopiedPair?.(
          unit, libRow.root_path, destFolder, verifyVolumes,
        )) {
          skippedUnits++;
          continue;
        }
        let mediaId = 0;
        let verifiedKey = '';
        const bytes = await storeImportedUnit(
          db, unit, opts.targetLibraryId, libRow.root_path, destFolder, mode, quickHash, contentKey,
          () => { verifyVolumes(); opts.assertTargetAllowed?.(destFolder); },
          meta,
          (count, id, key) => {
            opts.onUnitCommitting?.(unit, id, false, count, key);
            mediaId = id;
            verifiedKey = key;
          },
          undefined,
          opts.postAssign,
        );
        importedBytes += bytes;
        importedCount++;
        opts.onUnitImported?.(unit.relPath, mediaId, false, bytes, verifiedKey);
      } catch (err) {
        if (err instanceof FolderPrivacyUnavailableError || (err instanceof FolderOperationError && err.statusCode === 403)) throw err;
        if (isSpaceError(err)) throw err;
        errors.push(`${discovered.relPath} — ${(err as Error).message}`);
      } finally {
        release?.();
        await pinned?.close();
        processed++;
        emitProgress(discovered.relPath, 'importing');
      }
    }

    if (duplicateTrashUnits.length > 0 && !opts.signal?.aborted) {
      for (const du of duplicateTrashUnits) {
        if (opts.signal?.aborted) break;
        if (await diskSpace(cfg).check() === 'blocked') throw new FolderOperationError(DISK_MESSAGE, 507);
        let pinned: Awaited<ReturnType<typeof bindUnit>> | undefined;
        try {
          pinned = await bindUnit(source, du.unit);
          const bound = pinned.unit.bound;
          await bound.releaseFiles();
          for (const [i, entry] of bound.entries.entries()) {
            verifyVolumes();
            bound.check();
            await captureImportEntry(source, entry, bound.stats[i], du.hashes[i], async (captured, _stage, realCaptured) => {
              const key = await verifyMediaIdentity(db, du.existingMediaId, opts.signal);
              verifyVolumes();
              bound.check();
              if (key !== du.hashes.join(':') || opts.duplicateStillVisible?.(du.existingMediaId) === false) {
                throw new Error('已匹配重复项已变化或不可用，已保留收件箱原文件');
              }
              const originalPath = i === 0 ? du.unit.absPath : (du.unit.liveAbsPath ?? du.unit.absPath);
              await trashCapturedImport(captured, originalPath, realCaptured);
            });
          }
          trashedDuplicateCount++;
        } catch (error) {
          if (isSpaceError(error)) throw error;
          errors.push(`${du.unit.relPath} — ${(error as Error).message}`);
        } finally {
          await pinned?.close();
        }
      }
    }
  }).finally(() => {
    // Earlier units may have committed before space ran out.
    invalidateFolderTreeCache(libRow.root_path);
    if (importedCount > 0) scanner.processPendingThumbnails().catch(() => debugFallback('importer.scheduleThumbnails'));
  });
  emitProgress(null, 'done');
  return { totalScanned: units.length - skippedUnits, importedCount, duplicateCount: duplicates.length, trashedDuplicateCount, skippedUnsupported: unsupportedCount, unsupportedFiles, errorCount: errors.length, importedBytes, duplicates, errors };
}
