import { filterPrivateMedia } from './restorePrivacy.js';
import { applyTagRestore, planTagRestore, validateTagArchive } from './restoreTags.js';
import { debugFallback } from './logger.js';
import { planPeople, restorePeopleAndFaces } from './restorePeople.js';
import { catalogRevision } from '../db/catalogRevisions.js';
import { previewPlans } from './previewPlans.js';
import { diskSpace, requireFreeSpace } from './diskSpace.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ZipArchive } from 'archiver';
import { backup, DatabaseSync, type StatementSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { parsePeriodKey, validateHistoricalDate } from '../dateEstimate.js';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  getOnlineMediaFilePaths,
  recomputeOrganizedFlag,
  reconcilePeopleIntegrity,
  sanitizeMediaFilterParams,
  syncMediaFtsBatch,
  updateIndexedLiveSplit,
} from '../db/queries.js';
import { matchBackupLibraries, matchBackupMedia, snapshotFingerprints } from '../db/restoreIdentity.js';
import { aggregateBackupCounts } from '../db/backupHealth.mjs';
import { cachedDirectorySize } from './directoryUsage.js';
import { invalidateFolderTreeCache, normalizeFolderPath } from '../media/folderAlbums.js';
import { canonicalizeLibraryFolderPathById, isLibraryCaseInsensitive } from '../media/folderPrivacy.js';
import { classifyFile } from '../media/formats.js';
import { computeQuickHash, fileIdentity, fileMtimeMs, fileRevision } from '../media/hash.js';
import { insertNewMediaRow } from '../media/importer.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { extractMediaMetadata } from '../media/metadata.js';
import { resolveSafeMediaPath } from '../media/osTrash.js';
import type { ScanManager } from '../media/scanner.js';
import type { BackupArchiveItem, BackupProgress, BackupRestoreResult, BackupSummaryResponse } from '../types.js';
import { planOriginalRestore, restoreEditGeometry } from './restoreOriginals.js';
import { extractUniqueZipEntry, extractZipEntryToFile, restorableSize } from './zipExtractor.js';

// A v4 importer merges every label by path. It must never find a database
// under the legacy basename in an archive with private labels.
const BACKUP_DB = 'lumina-v5.db';
const LEGACY_BACKUP_DB = 'lumina.db';

export const SAFE_BACKUP_NAME_RE = /^[a-zA-Z0-9._-]+\.zip$/;
export const AUTO_BACKUP_PREFIX = 'lumina-auto-backup';
const AUTO_BACKUP_NAME_RE = /^lumina-auto-backup-[a-zA-Z0-9._-]+\.zip$/;
type RowRecord = Record<string, unknown>;

export async function latestAutoBackupMtimeMs(backupsDir: string): Promise<number | null> {
  const entries = await fsPromises.readdir(backupsDir, { withFileTypes: true }).catch(() => []);
  let newest: number | null = null;
  for (const ent of entries) {
    if (!ent.isFile() || !AUTO_BACKUP_NAME_RE.test(ent.name)) continue;
    const st = await fsPromises.stat(path.join(backupsDir, ent.name)).catch(() => null);
    if (st && (newest === null || st.mtimeMs > newest)) newest = st.mtimeMs;
  }
  return newest;
}

export async function pruneAutoBackupArchives(backupsDir: string, keep: number): Promise<string[]> {
  const maxKeep = Math.max(1, Math.trunc(keep));
  const entries = await fsPromises.readdir(backupsDir, { withFileTypes: true }).catch(() => []);
  const autos: Array<{ name: string; mtimeMs: number }> = [];
  for (const ent of entries) {
    if (!ent.isFile() || !AUTO_BACKUP_NAME_RE.test(ent.name)) continue;
    const st = await fsPromises.stat(path.join(backupsDir, ent.name)).catch(() => null);
    if (st) autos.push({ name: ent.name, mtimeMs: st.mtimeMs });
  }
  if (autos.length <= maxKeep) return [];
  autos.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  const removed: string[] = [];
  for (const item of autos.slice(maxKeep)) {
    try {
      await fsPromises.rm(path.join(backupsDir, item.name), { force: true });
      removed.push(item.name);
    } catch { /* ignore individual unlink errors */ debugFallback('backupService.pruneArchive'); }
  }
  return removed;
}

export async function runScheduledAutoBackup(
  cfg: AppConfig,
  db: DatabaseSync,
  opts: { signal?: AbortSignal; force?: boolean; onProgress?: (progress: BackupProgress) => void } = {},
): Promise<{ created: BackupArchiveItem | null; pruned: string[]; nextDueAt?: number }> {
  if (await diskSpace(cfg).check() === 'blocked') {
    return { created: null, pruned: [] };
  }
  if (!opts.force && cfg.autoBackupIntervalHours > 0) {
    const newest = await latestAutoBackupMtimeMs(cfg.backupsDir);
    const intervalMs = cfg.autoBackupIntervalHours * 3600_000;
    if (newest !== null && Date.now() - newest < intervalMs) {
      const pruned = await pruneAutoBackupArchives(cfg.backupsDir, cfg.autoBackupKeep);
      return { created: null, pruned, nextDueAt: Math.ceil(newest + intervalMs) };
    }
  }
  const created = await createBackupArchive(cfg, db, AUTO_BACKUP_PREFIX, {
    signal: opts.signal,
    onProgress: opts.onProgress,
  });
  const pruned = await pruneAutoBackupArchives(cfg.backupsDir, cfg.autoBackupKeep);
  return { created, pruned, nextDueAt: Date.parse(created.createdAt) + cfg.autoBackupIntervalHours * 3600_000 };
}

async function listBackupArchives(cfg: AppConfig): Promise<BackupArchiveItem[]> {
  await fsPromises.mkdir(cfg.backupsDir, { recursive: true });
  const entries = await fsPromises.readdir(cfg.backupsDir, { withFileTypes: true });
  const items: BackupArchiveItem[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || !SAFE_BACKUP_NAME_RE.test(ent.name)) continue;
    const st = await fsPromises.stat(path.join(cfg.backupsDir, ent.name)).catch(() => null);
    if (!st) continue;
    items.push({
      filename: ent.name,
      sizeBytes: st.size,
      createdAt: st.mtime.toISOString(),
      downloadUrl: `/api/backup/download/${encodeURIComponent(ent.name)}`,
    });
  }
  return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

type BackupCounts = Record<string, number | bigint>;
const summaries = new WeakMap<DatabaseSync, { revision: string; until: number; counts: Promise<BackupCounts> }>();

function backupCounts(db: DatabaseSync): Promise<BackupCounts> {
  if (db.isTransaction) return Promise.resolve(aggregateBackupCounts(db) as BackupCounts);
  const revision = catalogRevision(db, ['media','albums','tags','people','smartAlbums','backupMerge']);
  const cached = summaries.get(db);
  if (cached && cached.revision === revision && cached.until > Date.now()) return cached.counts;
  if (cached?.until === Infinity) {
    // Keep a single reader per catalog during scans. Once it settles, waiters
    // recheck the latest revision and share the same follow-up query.
    const refresh = () => backupCounts(db);
    return cached.counts.then(refresh, refresh);
  }
  const healthDatabase = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (!healthDatabase) return Promise.resolve(aggregateBackupCounts(db) as BackupCounts);
  const counts = new Promise<BackupCounts>((resolve, reject) => {
    const worker = new Worker(new URL('../db/backupHealth.mjs', import.meta.url), {
      workerData: { healthDatabase, summary: true },
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('未获取到备份统计')));
  });
  const entry = { revision, until: Infinity, counts };
  summaries.set(db, entry);
  counts.then(() => { entry.until = Date.now() + 30_000; }, () => {
    if (summaries.get(db) === entry) summaries.delete(db);
  });
  return counts;
}

export async function getBackupSummary(cfg: AppConfig, db: DatabaseSync): Promise<BackupSummaryResponse> {
  const [dbStat, walStat, thumbsSm, thumbsLg, faces, videoPreviews, aiModels, backups, countsRow] = await Promise.all([
    fsPromises.stat(cfg.dbPath).catch(() => null),
    fsPromises.stat(`${cfg.dbPath}-wal`).catch(() => null),
    cachedDirectorySize(db, cfg.thumbsSmDir),
    cachedDirectorySize(db, cfg.thumbsLgDir),
    cachedDirectorySize(db, cfg.facesCacheDir),
    cachedDirectorySize(db, cfg.videoPreviewsDir),
    cachedDirectorySize(db, cfg.aiModelsDir),
    listBackupArchives(cfg),
    backupCounts(db),
  ]);

  return {
    dbBytes: (dbStat?.size ?? 0) + (walStat?.size ?? 0),
    cacheBytes: {
      thumbsSm,
      thumbsLg,
      faces,
      videoPreviews,
      aiModels,
      total: thumbsSm + thumbsLg + faces + videoPreviews + aiModels,
    },
    counts: {
      totalMedia: toNumber(countsRow.total_media),
      favorites: toNumber(countsRow.favorites),
      rated: toNumber(countsRow.rated),
      albums: toNumber(countsRow.albums),
      smartAlbums: toNumber(countsRow.smart_albums),
      tags: toNumber(countsRow.tags),
      people: toNumber(countsRow.people),
      ocrWithText: toNumber(countsRow.ocr_text_cnt),
      users: toNumber(db.prepare('SELECT COUNT(*) AS n FROM users').get()?.n),
    },
    backups,
  };
}

async function prepareBackupSnapshot(
  db: DatabaseSync,
  snapshot: string,
  metadata: string,
  version: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const main = db.prepare('PRAGMA database_list').all().find((row) => row.name === 'main');
  const source = String(main?.file ?? '');
  // An in-memory connection cannot be reopened by a worker.
  if (!source) {
    await backup(db, snapshot, { rate: 128, progress: () => signal?.throwIfAborted() });
  }
  signal?.throwIfAborted();
  const worker = new Worker(new URL('../db/backupWorker.mjs', import.meta.url), {
    workerData: { source, snapshot, metadata, version },
  });
  await new Promise<void>((resolve, reject) => {
    const abort = () => { void worker.terminate(); };
    signal?.addEventListener('abort', abort, { once: true });
    let failure: Error | undefined;
    worker.once('error', (error) => { failure = error; });
    worker.once('exit', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(new Error('已取消备份'));
      else if (failure || code !== 0) reject(failure ?? new Error('备份快照未完成'));
      else resolve();
    });
  });
}

export async function createBackupArchive(
  cfg: AppConfig,
  db: DatabaseSync,
  prefix = 'lumina-backup',
  options: { signal?: AbortSignal; onProgress?: (progress: BackupProgress) => void } = {},
): Promise<BackupArchiveItem> {
  const progress = (phase: BackupProgress['phase'], done = 0, total = 0) =>
    options.onProgress?.({ active: true, phase, done, total });
  options.signal?.throwIfAborted();
  progress('preparing');
  await fsPromises.mkdir(cfg.backupsDir, { recursive: true });
  await fsPromises.mkdir(cfg.tmpDir, { recursive: true });
  const pages = toNumber(db.prepare('PRAGMA page_count').get()?.page_count);
  const pageSize = toNumber(db.prepare('PRAGMA page_size').get()?.page_size);
  await requireFreeSpace(cfg.tmpDir, pages * pageSize);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
  const zipFilename = `${prefix}-${stamp}-${crypto.randomUUID().slice(0, 6)}.zip`;
  const zipOutPath = path.join(cfg.backupsDir, zipFilename);
  const scratch = await fsPromises.mkdtemp(path.join(cfg.tmpDir, 'backup-'));
  const tmpSnapDb = path.join(scratch, BACKUP_DB);
  const metadata = path.join(scratch, 'metadata-export.json');

  try {
    await prepareBackupSnapshot(db, tmpSnapDb, metadata, cfg.version, options.signal);
    const snapConn = new DatabaseSync(tmpSnapDb);
    let identityCoverage;
    let indexedCount: number;
    try {
      indexedCount = toNumber(snapConn.prepare('SELECT COUNT(*) AS n FROM media WHERE deleted_at IS NULL').get()?.n);
      identityCoverage = await snapshotFingerprints(snapConn, {
        signal: options.signal,
        onProgress: (done, total) => progress('fingerprinting', done, total),
      });
    } finally {
      snapConn.close();
    }

    for (const file of [tmpSnapDb, metadata]) {
      if (!restorableSize((await fsPromises.stat(file)).size)) {
        throw new Error('备份条目超过可恢复的 2 GiB 上限，未生成归档');
      }
    }
    const manifest = {
      app: 'Lumina Photo',
      identityCoverage,
      indexedCount,
      version: cfg.version,
      createdAt: new Date().toISOString(),
      files: [BACKUP_DB, 'metadata-export.json'],
    };

    const zipTmpPath = path.join(cfg.backupsDir, `.${zipFilename}.${crypto.randomUUID()}.tmp`);
    options.signal?.throwIfAborted();
    progress('packing');
    await requireFreeSpace(cfg.backupsDir, (await fsPromises.stat(tmpSnapDb)).size + (await fsPromises.stat(metadata)).size);
    try {
      await new Promise<void>((resolve, reject) => {
        const output = fs.createWriteStream(zipTmpPath, { flags: 'wx', mode: 0o600 });
        const archive = new ZipArchive({ zlib: { level: 6 } });
        let failure: unknown;
        const fail = (error: unknown) => {
          failure ??= error;
          archive.abort();
          output.destroy();
        };
        const onAbort = () => fail(new Error('已取消备份'));
        options.signal?.addEventListener('abort', onAbort, { once: true });
        output.on('close', () => {
          options.signal?.removeEventListener('abort', onAbort);
          if (failure) reject(failure);
          else if (options.signal?.aborted) reject(new Error('已取消备份'));
          else resolve();
        });
        output.on('error', fail);
        archive.on('error', fail);

        archive.pipe(output);
        archive.file(tmpSnapDb, { name: BACKUP_DB });
        archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
        archive.file(metadata, { name: 'metadata-export.json' });
        if (options.signal?.aborted) onAbort();
        else void archive.finalize().catch(fail);
      });
      options.signal?.throwIfAborted();
      if (!await extractZipEntryToFile(zipTmpPath, BACKUP_DB, null, options.signal)) {
        throw new Error('备份自检缺少数据库，未生成归档');
      }
      options.signal?.throwIfAborted();
      await fsPromises.rename(zipTmpPath, zipOutPath);
    } catch (err) {
      await fsPromises.rm(zipTmpPath, { force: true }).catch(() => debugFallback('backupService.removeTemporaryZip'));
      throw err;
    }

    const st = await fsPromises.stat(zipOutPath);
    return {
      filename: zipFilename,
      identityCoverage,
      indexedCount,
      sizeBytes: st.size,
      createdAt: st.mtime.toISOString(),
      downloadUrl: `/api/backup/download/${encodeURIComponent(zipFilename)}`,
    };
  } finally {
    await fsPromises.rm(scratch, { recursive: true, force: true });
  }
}

interface LiveSplitPlan {
  oldId: number;
  info: NonNullable<ReturnType<typeof getOnlineMediaFilePaths>>;
  motion: string;
  photoRevision: string;
  movieRevision: string;
  quickHash: string;
  fullHash: string;
  size: number;
  mtimeMs: number;
  motionRelPath: string;
  classified: NonNullable<ReturnType<typeof classifyFile>>;
  meta: Awaited<ReturnType<typeof extractMediaMetadata>>;
}

function readOptionalTable(backupDb: DatabaseSync, tables: string[], table: string, sql: string): RowRecord[] {
  return tables.includes(table) ? (backupDb.prepare(sql).all() as RowRecord[]) : [];
}

function buildLegacyNameCounts(rows: RowRecord[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = JSON.stringify([row.parent_id ?? null, row.name]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function resolveTargetByStableOrUniqueName(
  stableId: string | null,
  legacyKey: string,
  nameCounts: Map<string, number>,
  findByStableId: StatementSync,
  findByName: () => RowRecord[],
): { conflict: true } | { conflict: false; existing?: RowRecord } {
  if (stableId) {
    return { conflict: false, existing: (findByStableId.all(stableId) as RowRecord[])[0] };
  }
  const matches = findByName();
  if (matches.length > 1 || nameCounts.get(legacyKey) !== 1) {
    return { conflict: true };
  }
  return { conflict: false, existing: matches[0] };
}

async function prepareLiveSplitPlans(
  db: DatabaseSync,
  backupMedia: RowRecord[],
  splitLibraryMap: Map<number, number>,
) {
  const splitPlans = new Map<number, LiveSplitPlan>();
  const plannedMotions = new Map<number, RowRecord>();
  const findByPath = db.prepare('SELECT id FROM media WHERE library_id=? AND rel_path=?');

  for (const row of backupMedia) {
    const hash = row.full_hash || row.primary_hash;
    if (!row.live_split || !hash) continue;
    const libraryId = splitLibraryMap.get(toNumber(row.library_id));
    if (!libraryId) continue;
    const record = findByPath.get(libraryId, String(row.rel_path));
    const info = record && getOnlineMediaFilePaths(db, toNumber(record.id));
    if (!info?.livePhotoRelPath || info.deletedAt || splitPlans.has(info.id) || findByPath.get(libraryId, info.livePhotoRelPath)) {
      continue;
    }
    const motionRelPath = info.livePhotoRelPath;
    const classified = classifyFile(path.posix.basename(motionRelPath));
    if (classified?.mediaType !== 'video') continue;
    const primary = resolveSafeMediaPath(info.rootPath, info.relPath);
    const motion = resolveSafeMediaPath(info.rootPath, motionRelPath);
    const still = await fileIdentity(primary).catch(() => null);
    if (!still || still.hash !== hash) continue;
    const movie = await fileIdentity(motion).catch(() => null);
    if (!movie) continue;

    const size = Number(movie.stat.size);
    const mtimeMs = fileMtimeMs(movie.stat);
    const [quickHash, meta] = await Promise.all([
      computeQuickHash(motion, size),
      extractMediaMetadata(motion, classified.ext, 'video', movie.stat),
    ]);
    splitPlans.set(info.id, {
      oldId: toNumber(row.id),
      info,
      motion,
      photoRevision: fileRevision(still.stat),
      movieRevision: fileRevision(movie.stat),
      quickHash,
      fullHash: movie.hash,
      size,
      mtimeMs,
      motionRelPath,
      classified,
      meta,
    });
    plannedMotions.set(info.id, {
      id: -info.id,
      library_id: libraryId,
      rel_path: motionRelPath,
      file_size: size,
      mtime_ms: Math.round(mtimeMs),
      quick_hash: quickHash,
      full_hash: movie.hash,
      live_photo_rel_path: null,
      root_path: info.rootPath,
      root_identity: info.rootIdentity,
    });
  }
  return { splitPlans, plannedMotions };
}

function applyLiveSplitPlans(
  db: DatabaseSync,
  splitPlans: Map<number, LiveSplitPlan>,
  oldToLiveMediaId: Map<number, number>,
  touchedMediaIds: Set<number>,
): void {
  const findByPath = db.prepare('SELECT id FROM media WHERE library_id=? AND rel_path=?');
  const insertedMotions = new Map<number, number>();
  for (const plan of splitPlans.values()) {
    const { info, motion, photoRevision, movieRevision, motionRelPath } = plan;
    const photoStat = fs.lstatSync(resolveSafeMediaPath(info.rootPath, info.relPath), { bigint: true, throwIfNoEntry: false });
    const movieStat = fs.lstatSync(resolveSafeMediaPath(info.rootPath, motionRelPath), { bigint: true, throwIfNoEntry: false });
    if (
      oldToLiveMediaId.get(plan.oldId) !== info.id ||
      !rootAvailable(info.rootPath, info.rootIdentity) ||
      !photoStat ||
      !movieStat ||
      fileRevision(photoStat) !== photoRevision ||
      fileRevision(movieStat) !== movieRevision ||
      findByPath.get(info.libraryId, motionRelPath) ||
      !updateIndexedLiveSplit(db, info)
    ) {
      throw new Error('实况照片在恢复期间发生变化，请重新合并备份');
    }
    const parent = path.posix.dirname(motionRelPath);
    const newId = insertNewMediaRow(
      db,
      info.libraryId,
      parent === '.' ? '' : parent,
      motionRelPath,
      path.basename(motion),
      plan.classified,
      { size: plan.size, mtimeMs: plan.mtimeMs },
      plan.quickHash,
      plan.fullHash,
      plan.meta,
      null,
      null,
      movieStat,
    );
    insertedMotions.set(-info.id, newId);
    touchedMediaIds.add(newId);
  }
  for (const [oldId, liveId] of oldToLiveMediaId) {
    const insertedId = insertedMotions.get(liveId);
    if (insertedId !== undefined) oldToLiveMediaId.set(oldId, insertedId);
  }
}

function restoreMediaMetadata(
  db: DatabaseSync,
  backupMedia: RowRecord[],
  oldToLiveMediaId: Map<number, number>,
  hasHistoricalDates: boolean,
  nowIso: string,
  touchedMediaIds: Set<number>,
): number {
  const updMedia = db.prepare(`
    UPDATE media
    SET is_favorite = ?, rating = ?, notes = ?, location_name = ?, manual_location = ?, live_split = MAX(live_split, ?), legacy_date_check = ?,
        taken_at = ?, taken_at_ts = ?, month_bucket = ?, day_bucket = ?,
        time_source = ?, manual_organized = ?, is_organized = ?, updated_at = ?
    WHERE id = ?
  `);
  const restoreDates = db.prepare('UPDATE media SET estimated_period=?,estimate_basis=?,scan_date=? WHERE id=?');

  let restoredMediaMeta = 0;
  for (const bm of backupMedia) {
    const liveId = oldToLiveMediaId.get(toNumber(bm.id));
    if (!liveId) continue;
    updMedia.run(
      toNumber(bm.is_favorite) ? 1 : 0,
      Math.max(0, Math.min(5, Math.trunc(toNumber(bm.rating)))),
      bm.notes === null ? null : String(bm.notes),
      bm.location_name === null ? null : String(bm.location_name),
      toNumber(bm.manual_location) ? 1 : 0,
      toNumber(bm.live_split) ? 1 : 0,
      toNumber(bm.legacy_date_check) ? 1 : 0,
      String(bm.taken_at),
      toNumber(bm.taken_at_ts),
      String(bm.month_bucket),
      String(bm.day_bucket),
      String(bm.time_source ?? 'mtime'),
      toNumber(bm.manual_organized) ? 1 : 0,
      toNumber(bm.is_organized) ? 1 : 0,
      nowIso,
      liveId,
    );
    if (hasHistoricalDates) {
      const period = parsePeriodKey(bm.estimated_period);
      const basis = bm.estimate_basis == null ? null : String(bm.estimate_basis);
      const scanDate = bm.scan_date == null ? null : String(bm.scan_date);
      if ((bm.estimated_period == null || period) && !validateHistoricalDate({ estimatedDate: period && { ...period, basis }, scanDate })) {
        restoreDates.run(period ? String(bm.estimated_period) : null, period ? basis : null, scanDate, liveId);
      }
    }
    restoredMediaMeta++;
    touchedMediaIds.add(liveId);
  }
  return restoredMediaMeta;
}

function restoreAlbumsAndLinks(
  db: DatabaseSync,
  backupAlbums: RowRecord[],
  backupAlbumMedia: RowRecord[],
  withheldMedia: Set<number>,
  oldToLiveMediaId: Map<number, number>,
  nowIso: string,
  touchedMediaIds: Set<number>,
) {
  const oldToLiveAlbumId = new Map<number, number>();
  // Never publish a private album's name and description as a new empty
  // album after withholding its media. Ancestor titles have the same scope.
  const withheld = new Set<number>();
  const parents = new Map(backupAlbums.map(a => [toNumber(a.id), toNumber(a.parent_id)]));
  function withholdTree(id: number) {
    while (id && !withheld.has(id)) {
      withheld.add(id);
      id = parents.get(id) ?? 0;
    }
  }
  for (const link of backupAlbumMedia) if (withheldMedia.has(toNumber(link.media_id))) withholdTree(toNumber(link.album_id));
  for (const album of backupAlbums) if (withheldMedia.has(toNumber(album.cover_media_id))) withholdTree(toNumber(album.id));
  const remainingAlbums = backupAlbums.filter(a => !withheld.has(toNumber(a.id)));
  // Old archives have no object IDs across databases. Only fall back to a unique name in both scopes.
  const albumNames = buildLegacyNameCounts(backupAlbums);
  const albumById = db.prepare('SELECT id, cover_media_id FROM albums WHERE stable_id=?');
  const albumByName = db.prepare('SELECT id, cover_media_id FROM albums WHERE parent_id IS ? AND name=? LIMIT 2');
  const insAlbum = db.prepare(
    `INSERT INTO albums (name, description, parent_id, cover_media_id, sort_order, created_at, updated_at, stable_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updAlbum = db.prepare('UPDATE albums SET description = ?, cover_media_id = ?, sort_order = ?, updated_at = ? WHERE id = ?');

  let restoredAlbums = 0;
  let albumConflicts = withheld.size;
  while (remainingAlbums.length > 0) {
    const nextPass: RowRecord[] = [];
    let progressed = false;
    for (const a of remainingAlbums) {
      const oldId = toNumber(a.id);
      const oldParentId = a.parent_id === null ? null : toNumber(a.parent_id);
      if (oldParentId !== null && !oldToLiveAlbumId.has(oldParentId)) {
        nextPass.push(a);
        continue;
      }
      const liveParentId = oldParentId === null ? null : oldToLiveAlbumId.get(oldParentId)!;
      const name = String(a.name);
      const mappedCover = a.cover_media_id === null ? null : (oldToLiveMediaId.get(toNumber(a.cover_media_id)) ?? null);
      const stableId = typeof a.stable_id === 'string' && a.stable_id ? a.stable_id : null;
      const target = resolveTargetByStableOrUniqueName(
        stableId,
        JSON.stringify([oldParentId, name]),
        albumNames,
        albumById,
        () => albumByName.all(liveParentId, name) as RowRecord[],
      );
      if (target.conflict) {
        albumConflicts++;
        continue;
      }
      const desc = a.description === null ? null : String(a.description);
      const sortOrder = toNumber(a.sort_order);
      if (target.existing) {
        const lid = toNumber(target.existing.id);
        updAlbum.run(desc, a.cover_media_id != null && mappedCover === null ? (target.existing.cover_media_id == null ? null : toNumber(target.existing.cover_media_id)) : mappedCover, sortOrder, nowIso, lid);
        oldToLiveAlbumId.set(oldId, lid);
      } else {
        const ins = insAlbum.run(name, desc, liveParentId, mappedCover, sortOrder, String(a.created_at || nowIso), nowIso, stableId);
        oldToLiveAlbumId.set(oldId, toNumber(ins.lastInsertRowid));
      }
      restoredAlbums++;
      progressed = true;
    }
    remainingAlbums.splice(0, remainingAlbums.length, ...nextPass);
    if (!progressed) {
      albumConflicts += nextPass.length;
      break;
    }
  }

  const insAm = db.prepare('INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?, ?, ?)');
  for (const am of backupAlbumMedia) {
    const liveAlbId = oldToLiveAlbumId.get(toNumber(am.album_id));
    const liveMediaId = oldToLiveMediaId.get(toNumber(am.media_id));
    if (liveAlbId && liveMediaId) {
      insAm.run(liveAlbId, liveMediaId, String(am.added_at || nowIso));
      touchedMediaIds.add(liveMediaId);
    }
  }
  return { oldToLiveAlbumId, restoredAlbums, albumConflicts };
}

function restoreFolderCoversAndExclusions(
  db: DatabaseSync,
  backupFolderCovers: RowRecord[],
  backupExcludedFolders: RowRecord[],
  libraryMap: Map<number, number>,
  oldToLiveMediaId: Map<number, number>,
  nowIso: string,
): void {
  const insFc = db.prepare(`
    INSERT INTO folder_covers (library_id, folder_path, cover_media_id, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(library_id, folder_path) DO UPDATE SET cover_media_id = excluded.cover_media_id, updated_at = excluded.updated_at
  `);
  for (const fc of backupFolderCovers) {
    const libId = libraryMap.get(toNumber(fc.library_id));
    const mappedCover = fc.cover_media_id === null ? null : (oldToLiveMediaId.get(toNumber(fc.cover_media_id)) ?? null);
    if (!libId || !mappedCover) continue;
    try {
      insFc.run(libId, fc.folder_path ? normalizeFolderPath(String(fc.folder_path)) : '', mappedCover, nowIso);
    } catch {
      continue;
    }
  }

  // Restore folder exclusion preferences without touching active lock passcodes or creating case collisions
  if (backupExcludedFolders.length === 0) return;
  const findFoldedFp = db.prepare(`
    SELECT folder_path FROM folder_privacy
    WHERE library_id = ? AND lumina_privacy_fold(folder_path) = lumina_privacy_fold(?)
    ORDER BY (lock_passcode_hash IS NOT NULL) DESC, folder_path ASC
    LIMIT 1
  `);
  // A view-only preference in a backup must never weaken a live global exclusion.
  const insFp = db.prepare(`
    INSERT INTO folder_privacy (library_id, folder_path, is_excluded, lock_passcode_hash, lock_updated_at, updated_at)
    VALUES (?, ?, ?, NULL, NULL, ?)
    ON CONFLICT(library_id, folder_path) DO UPDATE SET is_excluded = excluded.is_excluded, updated_at = excluded.updated_at
    WHERE folder_privacy.is_excluded != 1
  `);
  for (const fp of backupExcludedFolders) {
    const libId = libraryMap.get(toNumber(fp.library_id));
    if (!libId) continue;
    let cleanFp = '';
    try {
      cleanFp = fp.folder_path ? canonicalizeLibraryFolderPathById(db, libId, String(fp.folder_path)) : '';
    } catch {
      continue;
    }
    if (isLibraryCaseInsensitive(db, libId)) {
      const existingFolded = findFoldedFp.get(libId, cleanFp) as { folder_path: string } | undefined;
      if (existingFolded) cleanFp = existingFolded.folder_path;
    }
    insFp.run(libId, cleanFp, toNumber(fp.is_excluded), nowIso);
  }
}

function restoreSmartAlbums(
  db: DatabaseSync,
  backupSmartAlbums: RowRecord[],
  tagPlan: ReturnType<typeof planTagRestore>,
  allowFolder: ReturnType<typeof filterPrivateMedia>['allowFolder'],
  libraryMap: Map<number, number>,
  oldToLiveAlbumId: Map<number, number>,
  oldPersonToLivePerson: Map<number, number>,
  nowIso: string,
): { restoredSmartAlbums: number; conflicts: number } {
  // Smart-album filters are shared path rules. Never rebind an archived
  // numeric ID to another user's tag, or fall back to an unrelated path.
  const sharedPaths = new Set<string>();
  for (const { space, path } of tagPlan.tags) {
    if (space !== 'shared' && space !== 'protected') continue;
    sharedPaths.add(path);
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) sharedPaths.add(path.slice(0, i));
  }
  const smartNames = buildLegacyNameCounts(backupSmartAlbums);
  const selSaByName = db.prepare('SELECT id FROM smart_albums WHERE name = ? LIMIT 2');
  const smartById = db.prepare('SELECT id FROM smart_albums WHERE stable_id=?');
  const updSa = db.prepare('UPDATE smart_albums SET icon = ?, filter_json = ?, sort_order = ?, updated_at = ? WHERE id = ?');
  const insSa = db.prepare(
    'INSERT INTO smart_albums (name, icon, filter_json, sort_order, created_at, updated_at, stable_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  let restoredSmartAlbums = 0;
  let conflicts = 0;
  for (const sa of backupSmartAlbums) {
    let rawFilter: RowRecord;
    try {
      const parsed = JSON.parse(String(sa.filter_json));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      rawFilter = parsed as RowRecord;
    } catch {
      continue;
    }
    if ((rawFilter.libraryId != null && !allowFolder(toNumber(rawFilter.libraryId), String(rawFilter.folderPath ?? '')))
      || rawFilter.tagId != null || (rawFilter.tagPath && !sharedPaths.has(String(rawFilter.tagPath).trim()))) {
      conflicts++;
      continue;
    }
    const idMaps: Array<['libraryId' | 'albumId' | 'personId', Map<number, number>]> = [
      ['libraryId', libraryMap],
      ['albumId', oldToLiveAlbumId],
      ['personId', oldPersonToLivePerson],
    ];
    let unmapped = false;
    for (const [field, map] of idMaps) {
      if (rawFilter[field] == null) continue;
      const mapped = map.get(toNumber(rawFilter[field]));
      if (!mapped) {
        unmapped = true;
        break;
      }
      rawFilter[field] = mapped;
    }
    if (unmapped) continue;

    const filterJson = JSON.stringify(sanitizeMediaFilterParams(rawFilter));
    const name = String(sa.name);
    const stableId = typeof sa.stable_id === 'string' && sa.stable_id ? sa.stable_id : null;
    const target = resolveTargetByStableOrUniqueName(
      stableId,
      JSON.stringify([null, name]),
      smartNames,
      smartById,
      () => selSaByName.all(name) as RowRecord[],
    );
    if (target.conflict) {
      conflicts++;
      continue;
    }
    const icon = String(sa.icon || 'sparkles');
    const sortOrder = toNumber(sa.sort_order);
    if (target.existing) {
      updSa.run(icon, filterJson, sortOrder, nowIso, toNumber(target.existing.id));
    } else {
      insSa.run(name, icon, filterJson, sortOrder, String(sa.created_at || nowIso), nowIso, stableId);
    }
    restoredSmartAlbums++;
  }
  return { restoredSmartAlbums, conflicts };
}

export class MergeConflict extends Error {}
const mergePlans = previewPlans();

function mergeRevision(db: DatabaseSync) {
  return JSON.stringify([
    catalogRevision(db, ['media','libraries','albums','tags','people','privacy','smartAlbums','backupMerge']),
    db.prepare("SELECT value FROM app_settings WHERE key='tag_catalog_uid'").get()?.value,
    db.prepare('SELECT id,is_active,allowed_library_ids FROM users ORDER BY id').all(),
  ]);
}

function mergeFingerprint(db: DatabaseSync, archive: string, matches: Map<number, number>, decisions: unknown[]) {
  const digest = crypto.createHash('sha256');
  const add = (value: unknown) => digest.update(JSON.stringify(value,(_k,v) => typeof v === 'bigint' ? String(v) : v));
  add([archive,mergeRevision(db),decisions]);
  add([...matches]);
  // Some edits (e.g. notes and OCR) do not affect the timeline revision.
  // Stream their values in a deterministic order instead of holding a second
  // copy of every metadata record while the user considers the preview.
  const targets = db.prepare(`SELECT m.id,m.library_id,m.rel_path,m.indexed_file_revision,m.source_epoch,
    m.live_photo_rel_path,lf.file_revision,m.notes,m.is_favorite,m.rating,m.location_name,m.manual_location,
    m.taken_at,m.taken_at_ts,m.time_source,m.estimated_period,m.estimate_basis,m.scan_date,m.legacy_date_check,
    m.live_split,m.manual_organized,m.is_organized,a.ocr_done,a.ocr_text
    FROM media m LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
    LEFT JOIN media_ai_state a ON a.media_id=m.id
    WHERE m.id IN (SELECT value FROM json_each(?)) ORDER BY m.id`);
  for (const row of targets.iterate(JSON.stringify([...matches.values()]))) add(row);
  for (const row of db.prepare('SELECT * FROM folder_covers ORDER BY library_id,folder_path').iterate()) add(row);
  return digest.digest('hex');
}

export async function restoreFromBackupZipFile(
  cfg: AppConfig,
  db: DatabaseSync,
  zipPath: string,
  ai?: AiManager,
  scanner?: ScanManager,
  options: {
    preview?: boolean;
    planId?: string;
    splitPeople?: boolean;
    assertAllowed?: () => void;
    signal?: AbortSignal;
    onProgress?: (progress: BackupProgress) => void;
  } = {},
): Promise<BackupRestoreResult> {
  const tmpDbPath = path.join(cfg.tmpDir, `restore-${crypto.randomUUID()}.db`);
  await fsPromises.mkdir(cfg.tmpDir, { recursive: true });

  let backupDb: DatabaseSync | null = null;
  let safetyBackup: BackupArchiveItem | null = null;
  let committed = false;
  try {
    options.signal?.throwIfAborted();
    options.onProgress?.({ active: true, mode: 'restore', phase: 'restoring', done: 0, total: 0 });
    const archive = await fileIdentity(zipPath,false,options.signal);
    const extracted = await extractUniqueZipEntry(zipPath, [BACKUP_DB, LEGACY_BACKUP_DB], tmpDbPath, options.signal);
    const dbSt = extracted ? await fsPromises.stat(tmpDbPath).catch(() => null) : null;
    if (!extracted || !dbSt || dbSt.size < 100) {
      throw new Error('备份包中未找到兼容的数据库文件，请核对备份版本');
    }

    backupDb = new DatabaseSync(tmpDbPath, { readOnly: true });
    backupDb.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;');
    const checkRow = backupDb.prepare('PRAGMA integrity_check').get() as RowRecord;
    const checkVal = String(Object.values(checkRow)[0] ?? '');
    if (checkVal.toLowerCase() !== 'ok') {
      throw new Error(`备份数据库完整性校验失败: ${checkVal}`);
    }

    const tables = (backupDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    for (const reqTable of ['libraries', 'media', 'albums', 'album_media', 'tags', 'media_tags', 'smart_albums']) {
      if (!tables.includes(reqTable)) throw new Error(`备份数据库缺少必要数据表: ${reqTable}`);
    }
    validateTagArchive(backupDb, tables, extracted === BACKUP_DB);

    options.signal?.throwIfAborted();
    options.assertAllowed?.();
    const sourceDb = backupDb;
    const runMerge = async (): Promise<BackupRestoreResult> => {
    options.signal?.throwIfAborted();
    options.assertAllowed?.();
    // Audit and session writes on the application connection do not change
    // merge decisions. Catalog triggers also cover notes, OCR and geometry.
    const before = mergeRevision(db);
    safetyBackup = options.preview
      ? null
      : await createBackupArchive(cfg, db, 'pre-restore', {
          signal: options.signal,
          onProgress: (p) => options.onProgress?.({ ...p, mode: 'restore' }),
        });

    const hasFingerprints = tables.includes('backup_fingerprints');
    const hasIndexedMotion = hasFingerprints && tables.includes('live_fingerprints');
    const mediaColumns = new Set(sourceDb.prepare('PRAGMA table_info(media)').all().map((c) => c.name));
    const hasHistoricalDates = ['estimated_period', 'estimate_basis', 'scan_date'].every((n) => mediaColumns.has(n));
    const backupMedia = sourceDb
      .prepare(
        `
        SELECT id, library_id, rel_path, ${mediaColumns.has('folder_path') ? 'folder_path' : 'NULL AS folder_path'},
               filename, file_size, media.mtime_ms, full_hash, quick_hash, live_photo_size, live_photo_rel_path,
               is_favorite, rating, notes, location_name, taken_at, taken_at_ts, month_bucket, day_bucket, time_source, is_organized,
               ${mediaColumns.has('manual_organized') ? 'manual_organized' : '0 AS manual_organized'},
               ${mediaColumns.has('legacy_date_check') ? 'legacy_date_check' : "time_source IN ('mtime','filename') AS legacy_date_check"},
               ${mediaColumns.has('live_split') ? 'live_split' : '0 AS live_split'},
               ${mediaColumns.has('manual_location') ? 'manual_location' : 'location_name IS NOT NULL AS manual_location'}
               ${hasHistoricalDates ? ', estimated_period, estimate_basis, scan_date' : ''}
               ${hasFingerprints ? ', f.media_id AS fingerprint_id, f.primary_hash, f.motion_hash' : ''}
               ${hasIndexedMotion ? ', lf.motion_hash AS indexed_motion_hash' : ''}
        FROM media ${hasFingerprints ? 'LEFT JOIN backup_fingerprints f ON f.media_id=media.id' : ''}
        ${hasIndexedMotion ? 'LEFT JOIN live_fingerprints lf ON lf.media_id=media.id' : ''}
        WHERE deleted_at IS NULL
        `,
      )
      .all() as RowRecord[];

    const backupAlbums = sourceDb.prepare('SELECT * FROM albums ORDER BY sort_order ASC, id ASC').all() as RowRecord[];
    const backupAlbumMedia = sourceDb.prepare('SELECT * FROM album_media').all() as RowRecord[];
    const backupSmartAlbums = sourceDb.prepare('SELECT * FROM smart_albums ORDER BY sort_order ASC, id ASC').all() as RowRecord[];
    const backupFolderCovers = readOptionalTable(sourceDb, tables, 'folder_covers', 'SELECT * FROM folder_covers');
    const backupExcludedFolders = readOptionalTable(
      sourceDb,
      tables,
      'folder_privacy',
      'SELECT library_id, folder_path, is_excluded FROM folder_privacy WHERE is_excluded IN (1, 2)',
    );
    const backupAiStates = readOptionalTable(
      sourceDb,
      tables,
      'media_ai_state',
      "SELECT media_id, ocr_done, ocr_text FROM media_ai_state WHERE ocr_done = 1 OR (ocr_text IS NOT NULL AND TRIM(ocr_text) != '')",
    );
    const backupPeople = readOptionalTable(sourceDb, tables, 'people', 'SELECT * FROM people');
    // Two ordered passes share a cursor order, never a retained array of embeddings.
    const hasFaces = tables.includes('media_faces');
    const backupFaces = () => hasFaces
      ? sourceDb.prepare('SELECT * FROM media_faces ORDER BY id').iterate() : [];
    const assignedFaces = hasFaces
      ? Number(sourceDb.prepare('SELECT count(*) AS n FROM media_faces WHERE person_id IS NOT NULL').get()?.n) : 0;
    const backupLibraries = sourceDb.prepare('SELECT * FROM libraries').all();

    const { splitPlans, plannedMotions } = await prepareLiveSplitPlans(db, backupMedia, matchBackupLibraries(db, backupLibraries));
    const { mediaMap: oldToLiveMediaId, libraryMap, missing, ambiguous } = await matchBackupMedia(
      db,
      backupLibraries,
      backupMedia,
      plannedMotions,
      {
        signal: options.signal,
        onProgress: (done, total) => options.onProgress?.({ active: true, mode: 'restore', phase: 'matching', done, total }),
      },
    );
    options.signal?.throwIfAborted();

    const privacy = filterPrivateMedia(db, sourceDb, tables, backupMedia, oldToLiveMediaId, libraryMap, extracted === LEGACY_BACKUP_DB);

    // A split creates a new motion ID. If the primary match is ambiguous,
    // neither side may be applied to the still-paired item or a virtual ID.
    const rejectedSplits = new Set<number>();
    for (const [id, plan] of splitPlans) {
      if (oldToLiveMediaId.get(plan.oldId) === id) continue;
      rejectedSplits.add(id);
      splitPlans.delete(id);
    }
    let skippedSplitParts = 0;
    for (const [old, live] of oldToLiveMediaId) {
      if (!rejectedSplits.has(Math.abs(live))) continue;
      oldToLiveMediaId.delete(old);
      skippedSplitParts++;
    }
    const originals = await planOriginalRestore(db,
      readOptionalTable(sourceDb, tables, 'edit_originals', 'SELECT * FROM edit_originals'), oldToLiveMediaId, libraryMap);
    const peoplePlan = planPeople(db, backupFaces(), oldToLiveMediaId);
    if (fileRevision(await fsPromises.lstat(zipPath,{bigint:true})) !== fileRevision(archive.stat)) {
      throw new MergeConflict('备份文件已变化，请重新预览');
    }
    const tagPlan = planTagRestore(db, sourceDb, tables, oldToLiveMediaId, privacy.protectedMedia);
    const fingerprint = mergeFingerprint(db,archive.hash,oldToLiveMediaId,[
      tagPlan, [...privacy.skipped],
      [...libraryMap],missing,ambiguous,skippedSplitParts,[...splitPlans.keys()],originals,
      [...peoplePlan.conflicts],[...peoplePlan.conflictingPeople],
      [...peoplePlan.matches].map(([,live]) => [live.oldId,live.id,live.person_id]),
    ]);
    if (mergeRevision(db) !== before) {
      throw new MergeConflict('核对期间图库发生变化，已保留最新修改，请重新预览');
    }
    if (!options.preview && !mergePlans.consume(db,options.planId,fingerprint)) {
      throw new MergeConflict(`预览已过期，或备份、图库、整理记录已变化。当前匹配 ${oldToLiveMediaId.size} 条，未找到 ${missing} 条，未写入任何记录。请重新预览。`);
    }
    let restoredMediaMeta = 0;
    let restoredAlbums = 0;
    let albumConflicts = 0;
    let restoredSmartAlbums = 0;
    let restoredPeople = 0;
    let restoredFaces = 0;
    const touchedMediaIds = new Set<number>();

    options.signal?.throwIfAborted();
    options.assertAllowed?.();
    if (!options.preview) withTransaction(db, () => {
      options.assertAllowed?.();
      if (mergeRevision(db) !== before) {
        throw new MergeConflict('合并期间图库发生变化，已停止合并并保留最新修改。请等待扫描和编辑结束后重试。');
      }
      const bind = db.prepare('INSERT INTO edit_originals VALUES (?, ?, ?, ?, ?)');
      for (const plan of originals.plans) bind.run(...plan);
      applyLiveSplitPlans(db, splitPlans, oldToLiveMediaId, touchedMediaIds);
      const nowIso = new Date().toISOString();
      restoredMediaMeta = restoreMediaMetadata(db, backupMedia, oldToLiveMediaId, hasHistoricalDates, nowIso, touchedMediaIds);
      applyTagRestore(db, tagPlan, oldToLiveMediaId, touchedMediaIds);
      const albRes = restoreAlbumsAndLinks(db, backupAlbums, backupAlbumMedia, privacy.withheld, oldToLiveMediaId, nowIso, touchedMediaIds);
      restoredAlbums = albRes.restoredAlbums;
      albumConflicts = albRes.albumConflicts;

      restoreFolderCoversAndExclusions(db, backupFolderCovers, backupExcludedFolders, libraryMap, oldToLiveMediaId, nowIso);

      const upsertOcr = db.prepare(`
        INSERT INTO media_ai_state (media_id, clip_done, face_done, ocr_done, ocr_text, updated_at)
        VALUES (?, 0, 0, ?, ?, ?)
        ON CONFLICT(media_id) DO UPDATE SET
          ocr_done = MAX(media_ai_state.ocr_done, excluded.ocr_done),
          ocr_text = COALESCE(excluded.ocr_text, media_ai_state.ocr_text),
          updated_at = excluded.updated_at
      `);
      for (const aiRow of backupAiStates) {
        const liveMediaId = oldToLiveMediaId.get(toNumber(aiRow.media_id));
        if (!liveMediaId) continue;
        const ocrText = aiRow.ocr_text === null ? null : String(aiRow.ocr_text).trim() || null;
        upsertOcr.run(liveMediaId, toNumber(aiRow.ocr_done) === 1 ? 1 : 0, ocrText, nowIso);
        if (ocrText) touchedMediaIds.add(liveMediaId);
      }

      const faceOrigins = originals.geometryTargets.length ? restoreEditGeometry(db, originals.geometryTargets, oldToLiveMediaId,
        readOptionalTable(sourceDb, tables, 'edit_geometry', 'SELECT * FROM edit_geometry'),
        readOptionalTable(sourceDb, tables, 'edit_face_origins', 'SELECT * FROM edit_face_origins')) : [];
      const peopleRes = restorePeopleAndFaces(db, backupPeople, backupFaces(), oldToLiveMediaId, nowIso, touchedMediaIds,
        peoplePlan, options.splitPeople, faceOrigins);
      restoredPeople = peopleRes.restoredPeople;
      restoredFaces = peopleRes.restoredFaces;

      const smartRes = restoreSmartAlbums(
        db,
        backupSmartAlbums,
        tagPlan,
        privacy.allowFolder,
        libraryMap,
        albRes.oldToLiveAlbumId,
        peopleRes.oldPersonToLivePerson,
        nowIso,
      );
      restoredSmartAlbums = smartRes.restoredSmartAlbums;
      albumConflicts += smartRes.conflicts;

      const touchedArr = Array.from(touchedMediaIds);
      recomputeOrganizedFlag(db, touchedArr);
      syncMediaFtsBatch(db, touchedArr);
      reconcilePeopleIntegrity(db);
    });
    committed = true;

    if (!options.preview) {
      invalidateFolderTreeCache();
      if (splitPlans.size) void scanner?.processPendingThumbnails().catch(() => debugFallback('backupService.scheduleThumbnails'));
    }

    return {
      ok: true,
      planId: options.preview ? mergePlans.issue(db,fingerprint) : undefined,
      restoredMediaMeta: options.preview ? oldToLiveMediaId.size : restoredMediaMeta,
      restoredOriginals: originals.plans.length,
      skippedOriginals: originals.skipped,
      personConflicts: peoplePlan.conflicts.size,
      matchedFaces: peoplePlan.matches.size,
      preservedFaces: options.splitPeople ? 0 : Array.from(peoplePlan.matches.values())
        .filter(face => peoplePlan.conflictingPeople.has(face.oldPerson)).length,
      missingMedia: missing,
      skippedPrivateMedia: privacy.skipped.size,
      legacyPrivacy: extracted === LEGACY_BACKUP_DB,
      ambiguousMedia: ambiguous + skippedSplitParts,
      restoredAlbums,
      albumConflicts,
      restoredTags: tagPlan.tags.length,
      skippedTags: tagPlan.skippedTags,
      skippedTagLinks: tagPlan.skippedTagLinks,
      restoredSmartAlbums,
      restoredPeople,
      restoredFaces,
      skippedFaces: options.preview ? 0 : assignedFaces - restoredFaces,
      safetyBackupFilename: safetyBackup?.filename ?? '',
    };
    };
    // Both requests must see a stable catalog. Background thumbnail or AI
    // commits during preview would otherwise invalidate a freshly built plan.
    const merge = () => scanner ? scanner.withThumbnailsPaused(runMerge, options.signal) : runMerge();
    return ai ? await ai.withTasksPaused(merge, options.signal) : await merge();
  } finally {
    try { backupDb?.close(); } catch { debugFallback('backupService.closeDatabase'); }
    await Promise.all(['', '-wal', '-shm'].map((ext) => fsPromises.rm(`${tmpDbPath}${ext}`, { force: true }).catch(() => debugFallback('backupService.removeStage'))));
    const orphanSafety = safetyBackup as BackupArchiveItem | null;
    if (!committed && orphanSafety) {
      await fsPromises.rm(path.join(cfg.backupsDir, orphanSafety.filename), { force: true }).catch(() => debugFallback('backupService.removeSafetyCopy'));
    }
  }
}
