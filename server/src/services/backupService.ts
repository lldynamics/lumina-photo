import { parsePeriodKey, validateHistoricalDate } from '../dateEstimate.js';
import type { ScanManager } from '../media/scanner.js';
import {
  computeQuickHash,
  fileIdentity,
  fileMtimeMs,
  fileRevision,
} from '../media/hash.js';
import { classifyFile } from '../media/formats.js';
import { insertNewMediaRow } from '../media/importer.js';
import { extractMediaMetadata } from '../media/metadata.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { resolveSafeMediaPath } from '../media/osTrash.js';
import {
  matchBackupLibraries,
  matchBackupMedia,
  snapshotFingerprints,
} from '../db/restoreIdentity.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ZipArchive } from 'archiver';
import { backup, DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  getOnlineMediaFilePaths,
  updateIndexedLiveSplit,
  recomputeOrganizedFlag,
  reconcilePeopleIntegrity,
  sanitizeMediaFilterParams,
  syncMediaFtsBatch,
} from '../db/queries.js';
import {
  computeDirectorySize,
  invalidateFolderTreeCache,
  normalizeFolderPath,
} from '../media/folderAlbums.js';
import {
  canonicalizeLibraryFolderPathById,
  isLibraryCaseInsensitive,
} from '../media/folderPrivacy.js';
import type {
  BackupArchiveItem,
  BackupProgress,
  BackupRestoreResult,
  BackupSummaryResponse,
} from '../types.js';
import { extractZipEntryToFile } from './zipExtractor.js';

export const SAFE_BACKUP_NAME_RE = /^[a-zA-Z0-9._-]+\.zip$/;

async function listBackupArchives(cfg: AppConfig): Promise<BackupArchiveItem[]> {
  await fsPromises.mkdir(cfg.backupsDir, { recursive: true });
  const entries = await fsPromises.readdir(cfg.backupsDir, {
    withFileTypes: true,
  });
  const items: BackupArchiveItem[] = [];
  for (const ent of entries) {
    if (!ent.isFile() || !SAFE_BACKUP_NAME_RE.test(ent.name)) continue;
    const st = await fsPromises
      .stat(path.join(cfg.backupsDir, ent.name))
      .catch(() => null);
    if (!st) continue;
    items.push({
      filename: ent.name,
      sizeBytes: st.size,
      createdAt: st.mtime.toISOString(),
      downloadUrl: `/api/backup/download/${encodeURIComponent(ent.name)}`,
    });
  }
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return items;
}

export async function getBackupSummary(
  cfg: AppConfig,
  db: DatabaseSync,
): Promise<BackupSummaryResponse> {
  const dbStat = await fsPromises.stat(cfg.dbPath).catch(() => null);
  const walStat = await fsPromises.stat(`${cfg.dbPath}-wal`).catch(() => null);
  const dbBytes = (dbStat?.size ?? 0) + (walStat?.size ?? 0);

  const [thumbsSm, thumbsLg, faces, videoPreviews, aiModels, backups] =
    await Promise.all([
      computeDirectorySize(cfg.thumbsSmDir),
      computeDirectorySize(cfg.thumbsLgDir),
      computeDirectorySize(cfg.facesCacheDir),
      computeDirectorySize(cfg.videoPreviewsDir),
      computeDirectorySize(cfg.aiModelsDir),
      listBackupArchives(cfg),
    ]);

  const countsRow = db
    .prepare(
      `
      SELECT
        (SELECT COUNT(*) FROM media WHERE deleted_at IS NULL) AS total_media,
        (SELECT COUNT(*) FROM media WHERE deleted_at IS NULL AND is_favorite = 1) AS favorites,
        (SELECT COUNT(*) FROM media WHERE deleted_at IS NULL AND rating > 0) AS rated,
        (SELECT COUNT(*) FROM albums) AS albums,
        (SELECT COUNT(*) FROM smart_albums) AS smart_albums,
        (SELECT COUNT(*) FROM tags) AS tags,
        (
          SELECT COUNT(DISTINCT p.id)
          FROM people p
          JOIN media_faces mf ON mf.person_id = p.id
          JOIN media m ON m.id = mf.media_id
          WHERE m.deleted_at IS NULL
        ) AS people,
        (SELECT COUNT(*) FROM media_ai_state WHERE ocr_text IS NOT NULL AND TRIM(ocr_text) != '') AS ocr_text_cnt,
        (SELECT COUNT(*) FROM users) AS users
      `,
    )
    .get() as Record<string, number | bigint>;

  return {
    dbBytes,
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
      users: toNumber(countsRow.users),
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
  const main = db
    .prepare('PRAGMA database_list')
    .all()
    .find((row) => row.name === 'main');
  const source = String(main?.file ?? '');
  // An in-memory connection cannot be reopened by a worker.
  if (!source) {
    await backup(db, snapshot, {
      rate: 128,
      progress: () => signal?.throwIfAborted(),
    });
  }
  signal?.throwIfAborted();
  const worker = new Worker(new URL('../db/backupWorker.mjs', import.meta.url), {
    workerData: { source, snapshot, metadata, version },
  });
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      void worker.terminate();
    };
    signal?.addEventListener('abort', abort, { once: true });
    let failure: Error | undefined;
    worker.once('error', (error) => {
      failure = error;
    });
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
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: BackupProgress) => void;
  } = {},
): Promise<BackupArchiveItem> {
  const progress = (phase: BackupProgress['phase'], done = 0, total = 0) =>
    options.onProgress?.({ active: true, phase, done, total });
  options.signal?.throwIfAborted();
  progress('preparing');
  await fsPromises.mkdir(cfg.backupsDir, { recursive: true });
  await fsPromises.mkdir(cfg.tmpDir, { recursive: true });

  const stamp = new Date()
    .toISOString()
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .slice(0, 19);
  const uniq = crypto.randomUUID().slice(0, 6);
  const zipFilename = `${prefix}-${stamp}-${uniq}.zip`;
  const zipOutPath = path.join(cfg.backupsDir, zipFilename);
  const scratch = await fsPromises.mkdtemp(path.join(cfg.tmpDir, 'backup-'));
  const tmpSnapDb = path.join(scratch, 'lumina.db');
  const metadata = path.join(scratch, 'metadata-export.json');

  try {
    await prepareBackupSnapshot(
      db,
      tmpSnapDb,
      metadata,
      cfg.version,
      options.signal,
    );
    const snapConn = new DatabaseSync(tmpSnapDb);
    let identityCoverage;
    try {
      identityCoverage = await snapshotFingerprints(snapConn, {
        signal: options.signal,
        onProgress: (done, total) => progress('fingerprinting', done, total),
      });
    } finally {
      snapConn.close();
    }

    const manifest = {
      app: 'Lumina Photo',
      identityCoverage,
      version: cfg.version,
      createdAt: new Date().toISOString(),
      files: ['lumina.db', 'metadata-export.json'],
    };

    const zipTmpPath = path.join(
      cfg.backupsDir,
      `.${zipFilename}.${crypto.randomUUID()}.tmp`,
    );
    options.signal?.throwIfAborted();
    progress('packing');
    try {
      await new Promise<void>((resolve, reject) => {
        const output = fs.createWriteStream(zipTmpPath, {
          flags: 'wx',
          mode: 0o600,
        });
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
        archive.file(tmpSnapDb, { name: 'lumina.db' });
        archive.append(JSON.stringify(manifest, null, 2), {
          name: 'manifest.json',
        });
        archive.file(metadata, { name: 'metadata-export.json' });
        if (options.signal?.aborted) onAbort();
        else void archive.finalize().catch(fail);
      });
      options.signal?.throwIfAborted();
      await fsPromises.rename(zipTmpPath, zipOutPath);
    } catch (err) {
      await fsPromises.rm(zipTmpPath, { force: true }).catch(() => {});
      throw err;
    }

    const st = await fsPromises.stat(zipOutPath);
    return {
      filename: zipFilename,
      identityCoverage,
      sizeBytes: st.size,
      createdAt: st.mtime.toISOString(),
      downloadUrl: `/api/backup/download/${encodeURIComponent(zipFilename)}`,
    };
  } finally {
    await fsPromises.rm(scratch, { recursive: true, force: true });
  }
}

export async function restoreFromBackupZipFile(
  cfg: AppConfig,
  db: DatabaseSync,
  zipPath: string,
  ai?: AiManager,
  scanner?: ScanManager,
): Promise<BackupRestoreResult> {
  const tmpDbPath = path.join(
    cfg.tmpDir,
    `restore-${crypto.randomUUID()}.db`,
  );
  await fsPromises.mkdir(cfg.tmpDir, { recursive: true });

  let backupDb: DatabaseSync | null = null;
  try {
    const extracted = await extractZipEntryToFile(
      zipPath,
      'lumina.db',
      tmpDbPath,
    );
    const dbSt = extracted
      ? await fsPromises.stat(tmpDbPath).catch(() => null)
      : null;
    if (!extracted || !dbSt || dbSt.size < 100) {
      throw new Error('备份包中未找到有效的 lumina.db 数据库文件');
    }

    backupDb = new DatabaseSync(tmpDbPath, { readOnly: true });
    backupDb.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;');
    const checkRow = backupDb
      .prepare('PRAGMA integrity_check')
      .get() as Record<string, unknown>;
    const checkVal = String(Object.values(checkRow)[0] ?? '');
    if (checkVal.toLowerCase() !== 'ok') {
      throw new Error(`备份数据库完整性校验失败: ${checkVal}`);
    }

    const tables = (
      backupDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const reqTable of [
      'libraries',
      'media',
      'albums',
      'album_media',
      'tags',
      'media_tags',
      'smart_albums',
    ]) {
      if (!tables.includes(reqTable)) {
        throw new Error(`备份数据库缺少必要数据表: ${reqTable}`);
      }
    }

    // Stop background AI tasks before mutating catalog/people/faces during restore
    if (ai) {
      await ai.stopAll();
    }

    // Create automatic safety snapshot of current state before restoring
    const safetyBackup = await createBackupArchive(cfg, db, 'pre-restore');

    const hasFingerprints = tables.includes('backup_fingerprints');
    const hasIndexedMotion =
      hasFingerprints && tables.includes('live_fingerprints');
    const mediaColumns = new Set(
      backupDb
        .prepare('PRAGMA table_info(media)')
        .all()
        .map((column) => column.name),
    );
    const hasManualLocation = mediaColumns.has('manual_location');
    const hasManualOrganized = mediaColumns.has('manual_organized');
    const hasHistoricalDates = [
      'estimated_period',
      'estimate_basis',
      'scan_date',
    ].every((name) => mediaColumns.has(name));
    const backupMedia = backupDb
      .prepare(
        `
        SELECT id, library_id, rel_path, filename, file_size, media.mtime_ms, full_hash, quick_hash, live_photo_size, live_photo_rel_path, is_favorite, rating, notes, location_name,
               taken_at, taken_at_ts, month_bucket, day_bucket, time_source, is_organized,
               ${hasManualOrganized ? 'manual_organized' : '0 AS manual_organized'},
               ${mediaColumns.has('legacy_date_check') ? 'legacy_date_check' : "time_source IN ('mtime','filename') AS legacy_date_check"},
               ${mediaColumns.has('live_split') ? 'live_split' : '0 AS live_split'}, ${hasManualLocation ? 'manual_location' : 'location_name IS NOT NULL AS manual_location'}
               ${hasHistoricalDates ? ', estimated_period, estimate_basis, scan_date' : ''}
               ${hasFingerprints ? ', f.media_id AS fingerprint_id, f.primary_hash, f.motion_hash' : ''}
               ${hasIndexedMotion ? ', lf.motion_hash AS indexed_motion_hash' : ''}
        FROM media ${hasFingerprints ? 'LEFT JOIN backup_fingerprints f ON f.media_id=media.id' : ''}
        ${hasIndexedMotion ? 'LEFT JOIN live_fingerprints lf ON lf.media_id=media.id' : ''}
        WHERE deleted_at IS NULL
        `,
      )
      .all() as Array<Record<string, unknown>>;

    const backupAlbums = backupDb
      .prepare('SELECT * FROM albums ORDER BY sort_order ASC, id ASC')
      .all() as Array<Record<string, unknown>>;
    const backupAlbumMedia = backupDb
      .prepare('SELECT * FROM album_media')
      .all() as Array<Record<string, unknown>>;
    const backupTags = backupDb
      .prepare('SELECT * FROM tags ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>;
    const backupMediaTags = backupDb
      .prepare('SELECT * FROM media_tags')
      .all() as Array<Record<string, unknown>>;
    const backupSmartAlbums = backupDb
      .prepare('SELECT * FROM smart_albums ORDER BY sort_order ASC, id ASC')
      .all() as Array<Record<string, unknown>>;
    const backupFolderCovers = tables.includes('folder_covers')
      ? (backupDb
          .prepare('SELECT * FROM folder_covers')
          .all() as Array<Record<string, unknown>>)
      : [];
    const backupExcludedFolders = tables.includes('folder_privacy')
      ? (backupDb
          .prepare(
            'SELECT library_id, folder_path FROM folder_privacy WHERE is_excluded = 1',
          )
          .all() as Array<Record<string, unknown>>)
      : [];
    const backupAiStates = tables.includes('media_ai_state')
      ? (backupDb
          .prepare(
            "SELECT media_id, ocr_done, ocr_text FROM media_ai_state WHERE ocr_done = 1 OR (ocr_text IS NOT NULL AND TRIM(ocr_text) != '')",
          )
          .all() as Array<Record<string, unknown>>)
      : [];
    const backupPeople = tables.includes('people')
      ? (backupDb
          .prepare('SELECT * FROM people')
          .all() as Array<Record<string, unknown>>)
      : [];
    const backupFaces = tables.includes('media_faces')
      ? (backupDb
          .prepare('SELECT * FROM media_faces')
          .all() as Array<Record<string, unknown>>)
      : [];

    const backupLibraries = backupDb.prepare('SELECT * FROM libraries').all();
    // Prepare split records and their metadata before starting the catalog transaction.
    const splitLibraryMap = matchBackupLibraries(db, backupLibraries);
    const splitPlans = new Map<
      number,
      {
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
    >();
    const plannedMotions = new Map<number, Record<string, unknown>>();
    const findByPath = db.prepare(
      'SELECT id FROM media WHERE library_id=? AND rel_path=?',
    );
    for (const row of backupMedia) {
      const hash = row.full_hash || row.primary_hash;
      if (!row.live_split || !hash) continue;
      const libraryId = splitLibraryMap.get(toNumber(row.library_id));
      if (!libraryId) continue;
      const record = findByPath.get(libraryId, String(row.rel_path));
      const info = record && getOnlineMediaFilePaths(db, toNumber(record.id));
      if (
        !info?.livePhotoRelPath ||
        info.deletedAt ||
        splitPlans.has(info.id) ||
        findByPath.get(libraryId, info.livePhotoRelPath)
      ) {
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
    const {
      mediaMap: oldToLiveMediaId,
      libraryMap,
      missing,
      ambiguous,
    } = await matchBackupMedia(db, backupLibraries, backupMedia, plannedMotions);
    let restoredMediaMeta = 0;
    let restoredAlbums = 0;
    let albumConflicts = 0;
    let restoredTags = 0;
    let restoredSmartAlbums = 0;
    let restoredPeople = 0;
    let restoredFaces = 0;
    const touchedMediaIds = new Set<number>();

    withTransaction(db, () => {
      const insertedMotions = new Map<number, number>();
      for (const plan of splitPlans.values()) {
        const { info, motion, photoRevision, movieRevision, motionRelPath } =
          plan;
        if (
          oldToLiveMediaId.get(plan.oldId) !== info.id ||
          !rootAvailable(info.rootPath, info.rootIdentity) ||
          fileRevision(
            fs.lstatSync(resolveSafeMediaPath(info.rootPath, info.relPath), {
              bigint: true,
            }),
          ) !== photoRevision ||
          fileRevision(
            fs.lstatSync(resolveSafeMediaPath(info.rootPath, motionRelPath), {
              bigint: true,
            }),
          ) !== movieRevision ||
          findByPath.get(info.libraryId, motionRelPath) ||
          !updateIndexedLiveSplit(db, info)
        ) {
          throw new Error('实况照片在恢复期间发生变化，请重新合并备份');
        }
        const filename = path.basename(motion);
        const parent = path.posix.dirname(motionRelPath);
        const newId = insertNewMediaRow(
          db,
          info.libraryId,
          parent === '.' ? '' : parent,
          motionRelPath,
          filename,
          plan.classified,
          { size: plan.size, mtimeMs: plan.mtimeMs },
          plan.quickHash,
          plan.fullHash,
          plan.meta,
          null,
          null,
        );
        insertedMotions.set(-info.id, newId);
        touchedMediaIds.add(newId);
      }
      for (const [oldId, liveId] of oldToLiveMediaId) {
        const insertedId = insertedMotions.get(liveId);
        if (insertedId !== undefined) oldToLiveMediaId.set(oldId, insertedId);
      }
      const nowIso = new Date().toISOString();
      const updMedia = db.prepare(`
        UPDATE media
        SET is_favorite = ?, rating = ?, notes = ?, location_name = ?, manual_location = ?, live_split = MAX(live_split, ?), legacy_date_check = ?,
            taken_at = ?, taken_at_ts = ?, month_bucket = ?, day_bucket = ?,
            time_source = ?, manual_organized = ?, is_organized = ?, updated_at = ?
        WHERE id = ?
      `);

      const restoreDates = db.prepare(
        'UPDATE media SET estimated_period=?,estimate_basis=?,scan_date=? WHERE id=?',
      );

      for (const bm of backupMedia) {
        const oldId = toNumber(bm.id);
        const liveId = oldToLiveMediaId.get(oldId);
        if (!liveId) continue;
        const safeFavorite = toNumber(bm.is_favorite) ? 1 : 0;
        const rawRating = Math.trunc(toNumber(bm.rating));
        const safeRating = Math.max(0, Math.min(5, rawRating));
        updMedia.run(
          safeFavorite,
          safeRating,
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
          const basis =
            bm.estimate_basis == null ? null : String(bm.estimate_basis);
          const scanDate = bm.scan_date == null ? null : String(bm.scan_date);
          if (
            (bm.estimated_period == null || period) &&
            !validateHistoricalDate({
              estimatedDate: period && { ...period, basis },
              scanDate,
            })
          ) {
            restoreDates.run(
              period ? String(bm.estimated_period) : null,
              period ? basis : null,
              scanDate,
              liveId,
            );
          }
        }
        restoredMediaMeta++;
        touchedMediaIds.add(liveId);
      }

      // Restore tags & media_tags
      const oldToLiveTagId = new Map<number, number>();
      const selTag = db.prepare('SELECT id FROM tags WHERE path = ?');
      const insTag = db.prepare(
        'INSERT INTO tags (path, color, created_at) VALUES (?, ?, ?)',
      );
      for (const t of backupTags) {
        const oldTagId = toNumber(t.id);
        const tagPath = String(t.path);
        const ex = selTag.get(tagPath) as { id: number | bigint } | undefined;
        if (ex) {
          oldToLiveTagId.set(oldTagId, toNumber(ex.id));
        } else {
          const ins = insTag.run(
            tagPath,
            t.color === null ? null : String(t.color),
            String(t.created_at || nowIso),
          );
          oldToLiveTagId.set(oldTagId, toNumber(ins.lastInsertRowid));
        }
        restoredTags++;
      }

      const insMt = db.prepare(
        'INSERT OR IGNORE INTO media_tags (tag_id, media_id) VALUES (?, ?)',
      );
      for (const mt of backupMediaTags) {
        const liveTagId = oldToLiveTagId.get(toNumber(mt.tag_id));
        const liveMediaId = oldToLiveMediaId.get(toNumber(mt.media_id));
        if (liveTagId && liveMediaId) {
          insMt.run(liveTagId, liveMediaId);
          touchedMediaIds.add(liveMediaId);
        }
      }

      // Restore albums topologically (parents first)
      const oldToLiveAlbumId = new Map<number, number>();
      const remainingAlbums = [...backupAlbums];
      // Old archives have no object IDs across databases. Only fall back to a unique name in both scopes.
      const legacyNames = (rows: Array<Record<string, unknown>>) => {
        const counts = new Map<string, number>();
        for (const row of rows) {
          const key = JSON.stringify([row.parent_id ?? null, row.name]);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return counts;
      };
      const albumNames = legacyNames(backupAlbums);
      const smartNames = legacyNames(backupSmartAlbums);
      const albumById = db.prepare(
        'SELECT id, cover_media_id FROM albums WHERE stable_id=?',
      );
      const albumByName = db.prepare(
        'SELECT id, cover_media_id FROM albums WHERE parent_id IS ? AND name=? LIMIT 2',
      );
      const insAlbum = db.prepare(
        `
        INSERT INTO albums (name, description, parent_id, cover_media_id, sort_order, created_at, updated_at, stable_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
      );
      const updAlbum = db.prepare(
        'UPDATE albums SET description = ?, cover_media_id = ?, sort_order = ?, updated_at = ? WHERE id = ?',
      );

      while (remainingAlbums.length > 0) {
        const nextPass: Array<Record<string, unknown>> = [];
        let progressed = false;

        for (const a of remainingAlbums) {
          const oldId = toNumber(a.id);
          const oldParentId =
            a.parent_id === null ? null : toNumber(a.parent_id);
          if (oldParentId !== null && !oldToLiveAlbumId.has(oldParentId)) {
            nextPass.push(a);
            continue;
          }
          const liveParentId =
            oldParentId === null ? null : oldToLiveAlbumId.get(oldParentId)!;
          const name = String(a.name);
          const mappedCover =
            a.cover_media_id === null
              ? null
              : (oldToLiveMediaId.get(toNumber(a.cover_media_id)) ?? null);

          const stableId =
            typeof a.stable_id === 'string' && a.stable_id ? a.stable_id : null;
          const matches = stableId
            ? albumById.all(stableId)
            : albumByName.all(liveParentId, name);
          if (
            !stableId &&
            (matches.length > 1 ||
              albumNames.get(JSON.stringify([oldParentId, name])) !== 1)
          ) {
            albumConflicts++;
            continue;
          }
          const ex = matches[0];

          if (ex) {
            const lid = toNumber(ex.id);
            updAlbum.run(
              a.description === null ? null : String(a.description),
              a.cover_media_id != null && mappedCover === null
                ? (ex.cover_media_id ?? null)
                : mappedCover,
              toNumber(a.sort_order),
              nowIso,
              lid,
            );
            oldToLiveAlbumId.set(oldId, lid);
          } else {
            const ins = insAlbum.run(
              name,
              a.description === null ? null : String(a.description),
              liveParentId,
              mappedCover,
              toNumber(a.sort_order),
              String(a.created_at || nowIso),
              nowIso,
              stableId,
            );
            oldToLiveAlbumId.set(oldId, toNumber(ins.lastInsertRowid));
          }
          restoredAlbums++;
          progressed = true;
        }

        remainingAlbums.length = 0;
        for (const album of nextPass) remainingAlbums.push(album);
        if (!progressed) {
          albumConflicts += nextPass.length;
          break;
        }
      }

      const insAm = db.prepare(
        'INSERT OR IGNORE INTO album_media (album_id, media_id, added_at) VALUES (?, ?, ?)',
      );
      for (const am of backupAlbumMedia) {
        const liveAlbId = oldToLiveAlbumId.get(toNumber(am.album_id));
        const liveMediaId = oldToLiveMediaId.get(toNumber(am.media_id));
        if (liveAlbId && liveMediaId) {
          insAm.run(liveAlbId, liveMediaId, String(am.added_at || nowIso));
          touchedMediaIds.add(liveMediaId);
        }
      }

      // Restore folder covers where library exists
      const insFc = db.prepare(
        `
        INSERT INTO folder_covers (library_id, folder_path, cover_media_id, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(library_id, folder_path) DO UPDATE SET
          cover_media_id = excluded.cover_media_id,
          updated_at = excluded.updated_at
        `,
      );
      for (const fc of backupFolderCovers) {
        const libId = libraryMap.get(toNumber(fc.library_id));
        const mappedCover =
          fc.cover_media_id === null
            ? null
            : (oldToLiveMediaId.get(toNumber(fc.cover_media_id)) ?? null);
        if (libId && mappedCover) {
          let cleanFp = '';
          try {
            cleanFp = fc.folder_path
              ? normalizeFolderPath(String(fc.folder_path))
              : '';
          } catch {
            continue;
          }
          insFc.run(libId, cleanFp, mappedCover, nowIso);
        }
      }

      // Restore folder exclusion preferences without touching active lock passcodes or creating case collisions
      if (backupExcludedFolders.length > 0) {
        const findFoldedFp = db.prepare(
          `
          SELECT folder_path FROM folder_privacy
          WHERE library_id = ? AND lumina_privacy_fold(folder_path) = lumina_privacy_fold(?)
          ORDER BY (lock_passcode_hash IS NOT NULL) DESC, folder_path ASC
          LIMIT 1
          `,
        );
        const updFpExcluded = db.prepare(
          `
          UPDATE folder_privacy
          SET is_excluded = 1, updated_at = ?
          WHERE library_id = ? AND folder_path = ?
          `,
        );
        const insFp = db.prepare(
          `
          INSERT INTO folder_privacy (library_id, folder_path, is_excluded, lock_passcode_hash, lock_updated_at, updated_at)
          VALUES (?, ?, 1, NULL, NULL, ?)
          ON CONFLICT(library_id, folder_path) DO UPDATE SET
            is_excluded = 1,
            updated_at = excluded.updated_at
          `,
        );
        for (const fp of backupExcludedFolders) {
          const libId = libraryMap.get(toNumber(fp.library_id));
          if (libId) {
            let cleanFp = '';
            try {
              cleanFp = fp.folder_path
                ? canonicalizeLibraryFolderPathById(
                    db,
                    libId,
                    String(fp.folder_path),
                  )
                : '';
            } catch {
              continue;
            }
            if (isLibraryCaseInsensitive(db, libId)) {
              const existingFolded = findFoldedFp.get(libId, cleanFp) as
                | { folder_path: string }
                | undefined;
              if (existingFolded) {
                updFpExcluded.run(nowIso, libId, existingFolded.folder_path);
                continue;
              }
            }
            insFp.run(libId, cleanFp, nowIso);
          }
        }
      }

      // Restore OCR text into media_ai_state and queue FTS sync
      const upsertOcrStmt = db.prepare(
        `
        INSERT INTO media_ai_state (media_id, clip_done, face_done, ocr_done, ocr_text, updated_at)
        VALUES (?, 0, 0, ?, ?, ?)
        ON CONFLICT(media_id) DO UPDATE SET
          ocr_done = MAX(media_ai_state.ocr_done, excluded.ocr_done),
          ocr_text = COALESCE(excluded.ocr_text, media_ai_state.ocr_text),
          updated_at = excluded.updated_at
        `,
      );
      for (const aiRow of backupAiStates) {
        const liveMediaId = oldToLiveMediaId.get(toNumber(aiRow.media_id));
        if (!liveMediaId) continue;
        const ocrText =
          aiRow.ocr_text === null
            ? null
            : String(aiRow.ocr_text).trim() || null;
        const ocrDone = toNumber(aiRow.ocr_done) === 1 ? 1 : 0;
        upsertOcrStmt.run(liveMediaId, ocrDone, ocrText, nowIso);
        if (ocrText) {
          touchedMediaIds.add(liveMediaId);
        }
      }

      const oldPersonToLivePerson = new Map<number, number>();
      // Restore people names & visibility by matching media + face bounding boxes (never blind numeric IDs!)
      if (backupPeople.length > 0 && backupFaces.length > 0) {
        const backupPersonById = new Map<
          number,
          { name: string | null; isHidden: number }
        >();
        for (const p of backupPeople) {
          backupPersonById.set(toNumber(p.id), {
            name: p.name === null ? null : String(p.name).trim() || null,
            isHidden: toNumber(p.is_hidden),
          });
        }

        const selLiveFaces = db.prepare(
          'SELECT id, person_id, box_x, box_y, box_w, box_h FROM media_faces WHERE media_id = ?',
        );
        const insPerson = db.prepare(
          'INSERT INTO people (name, cover_face_id, is_hidden, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)',
        );
        const updPerson = db.prepare(
          'UPDATE people SET name = COALESCE(?, name), is_hidden = ?, updated_at = ? WHERE id = ?',
        );
        const updFacePerson = db.prepare(
          'UPDATE media_faces SET person_id = ? WHERE id = ?',
        );
        const insFace = db.prepare(
          `
          INSERT INTO media_faces (media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        );
        const updPersonCover = db.prepare(
          'UPDATE people SET cover_face_id = COALESCE(cover_face_id, ?) WHERE id = ?',
        );
        const isFiniteEmbedding = (raw: unknown): raw is Uint8Array => {
          if (
            !(raw instanceof Uint8Array) ||
            raw.byteLength < 4 ||
            raw.byteLength % 4 !== 0
          ) {
            return false;
          }
          const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
          for (let off = 0; off < raw.byteLength; off += 4) {
            if (!Number.isFinite(view.getFloat32(off, true))) return false;
          }
          return true;
        };
        const updatedLivePeople = new Set<number>();
        const restoredFaceMedia = new Set<number>();
        const incompleteFaceMedia = new Set<number>();
        const matchedFaceIds = new Set<number>();
        for (const bf of backupFaces) {
          const oldMediaId = toNumber(bf.media_id);
          const liveMediaId = oldToLiveMediaId.get(oldMediaId);
          if (!liveMediaId) continue;

          const oldPid =
            bf.person_id === null ? null : toNumber(bf.person_id);
          const bpMeta = oldPid ? backupPersonById.get(oldPid) : undefined;
          if (!oldPid) continue;
          if (!bpMeta) {
            incompleteFaceMedia.add(liveMediaId);
            continue;
          }

          const bCx = Number(bf.box_x) + Number(bf.box_w) / 2;
          const bCy = Number(bf.box_y) + Number(bf.box_h) / 2;

          const liveFaces = selLiveFaces.all(liveMediaId) as Array<{
            id: number | bigint;
            person_id: number | bigint | null;
            box_x: number;
            box_y: number;
            box_w: number;
            box_h: number;
          }>;

          let matchedLiveFace: (typeof liveFaces)[number] | null = null;
          let bestDist = 0.12;
          for (const lf of liveFaces) {
            if (matchedFaceIds.has(toNumber(lf.id))) continue;
            const lCx = Number(lf.box_x) + Number(lf.box_w) / 2;
            const lCy = Number(lf.box_y) + Number(lf.box_h) / 2;
            const dist = Math.hypot(bCx - lCx, bCy - lCy);
            if (dist <= bestDist) {
              bestDist = dist;
              matchedLiveFace = lf;
            }
          }

          let targetLivePid = oldPersonToLivePerson.get(oldPid) ?? null;

          if (matchedLiveFace) {
            matchedFaceIds.add(toNumber(matchedLiveFace.id));
            if (!targetLivePid && matchedLiveFace.person_id !== null) {
              targetLivePid = toNumber(matchedLiveFace.person_id);
              oldPersonToLivePerson.set(oldPid, targetLivePid);
            }
            if (!targetLivePid) {
              const ins = insPerson.run(
                bpMeta.name,
                bpMeta.isHidden,
                nowIso,
                nowIso,
              );
              targetLivePid = toNumber(ins.lastInsertRowid);
              oldPersonToLivePerson.set(oldPid, targetLivePid);
            }
            updFacePerson.run(targetLivePid, toNumber(matchedLiveFace.id));
          } else if (
            bf.embedding instanceof Uint8Array &&
            bf.embedding.byteLength > 0 &&
            bf.embedding.byteLength % 4 === 0 &&
            bf.embedding.byteLength <= 8192
          ) {
            const bx = Number(bf.box_x);
            const by = Number(bf.box_y);
            const bw = Number(bf.box_w);
            const bh = Number(bf.box_h);
            if (
              !Number.isFinite(bx) ||
              !Number.isFinite(by) ||
              !Number.isFinite(bw) ||
              !Number.isFinite(bh) ||
              bw <= 0 ||
              bh <= 0 ||
              bx < -0.5 ||
              by < -0.5 ||
              bx > 1.5 ||
              by > 1.5
            ) {
              incompleteFaceMedia.add(liveMediaId);
              continue;
            }
            if (!isFiniteEmbedding(bf.embedding)) {
              incompleteFaceMedia.add(liveMediaId);
              continue;
            }
            // No existing face matched this backed-up position.
            if (!targetLivePid) {
              const ins = insPerson.run(
                bpMeta.name,
                bpMeta.isHidden,
                nowIso,
                nowIso,
              );
              targetLivePid = toNumber(ins.lastInsertRowid);
              oldPersonToLivePerson.set(oldPid, targetLivePid);
            }
            const faceIns = insFace.run(
              liveMediaId,
              targetLivePid,
              Math.max(0, Math.min(1, bx)),
              Math.max(0, Math.min(1, by)),
              Math.max(0.01, Math.min(1, bw)),
              Math.max(0.01, Math.min(1, bh)),
              Number.isFinite(Number(bf.confidence))
                ? Number(bf.confidence)
                : 0.9,
              bf.embedding,
              nowIso,
            );
            matchedFaceIds.add(toNumber(faceIns.lastInsertRowid));
            updPersonCover.run(
              toNumber(faceIns.lastInsertRowid),
              targetLivePid,
            );
          } else {
            incompleteFaceMedia.add(liveMediaId);
            continue;
          }
          restoredFaces++;
          restoredFaceMedia.add(liveMediaId);

          if (targetLivePid && !updatedLivePeople.has(targetLivePid)) {
            updPerson.run(bpMeta.name, bpMeta.isHidden, nowIso, targetLivePid);
            updatedLivePeople.add(targetLivePid);
            restoredPeople++;
          }
          if (bpMeta.name) {
            touchedMediaIds.add(liveMediaId);
          }
        }
        const markFacesDone = db.prepare(`
          INSERT INTO media_ai_state (media_id, face_done, updated_at) VALUES (?, 1, ?)
          ON CONFLICT(media_id) DO UPDATE SET face_done=1, updated_at=excluded.updated_at
        `);
        for (const mediaId of restoredFaceMedia) {
          if (!incompleteFaceMedia.has(mediaId))
            markFacesDone.run(mediaId, nowIso);
        }
      }

      // Restore smart albums
      const selSaByName = db.prepare(
        'SELECT id FROM smart_albums WHERE name = ? LIMIT 2',
      );
      const smartById = db.prepare(
        'SELECT id FROM smart_albums WHERE stable_id=?',
      );
      const updSa = db.prepare(
        'UPDATE smart_albums SET icon = ?, filter_json = ?, sort_order = ?, updated_at = ? WHERE id = ?',
      );
      const insSa = db.prepare(
        `
        INSERT INTO smart_albums (name, icon, filter_json, sort_order, created_at, updated_at, stable_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
      );
      for (const sa of backupSmartAlbums) {
        let rawFilter: Record<string, unknown>;
        try {
          const parsed = JSON.parse(String(sa.filter_json));
          if (
            !parsed ||
            typeof parsed !== 'object' ||
            Array.isArray(parsed)
          ) {
            continue;
          }
          rawFilter = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        if (rawFilter.libraryId != null) {
          const mapped = libraryMap.get(toNumber(rawFilter.libraryId));
          if (!mapped) continue;
          rawFilter.libraryId = mapped;
        }
        if (rawFilter.albumId != null) {
          const mapped = oldToLiveAlbumId.get(toNumber(rawFilter.albumId));
          if (!mapped) continue;
          rawFilter.albumId = mapped;
        }
        if (rawFilter.personId != null) {
          const mapped = oldPersonToLivePerson.get(toNumber(rawFilter.personId));
          if (!mapped) continue;
          rawFilter.personId = mapped;
        }
        const filter = sanitizeMediaFilterParams(rawFilter);
        const filterJson = JSON.stringify(filter);
        const name = String(sa.name);
        const stableId =
          typeof sa.stable_id === 'string' && sa.stable_id
            ? sa.stable_id
            : null;
        const matches = stableId
          ? smartById.all(stableId)
          : selSaByName.all(name);
        if (
          !stableId &&
          (matches.length > 1 ||
            smartNames.get(JSON.stringify([null, name])) !== 1)
        ) {
          albumConflicts++;
          continue;
        }
        const existingSa = matches[0];
        if (existingSa) {
          updSa.run(
            String(sa.icon || 'sparkles'),
            filterJson,
            toNumber(sa.sort_order),
            nowIso,
            toNumber(existingSa.id),
          );
        } else {
          insSa.run(
            name,
            String(sa.icon || 'sparkles'),
            filterJson,
            toNumber(sa.sort_order),
            String(sa.created_at || nowIso),
            nowIso,
            stableId,
          );
        }
        restoredSmartAlbums++;
      }

      const touchedArr = Array.from(touchedMediaIds);
      recomputeOrganizedFlag(db, touchedArr);
      syncMediaFtsBatch(db, touchedArr);
      reconcilePeopleIntegrity(db);
    });

    invalidateFolderTreeCache();
    ai?.reloadVectorsFromDb();
    if (splitPlans.size) void scanner?.processPendingThumbnails().catch(() => {});

    return {
      ok: true,
      restoredMediaMeta,
      missingMedia: missing,
      ambiguousMedia: ambiguous,
      restoredAlbums,
      albumConflicts,
      restoredTags,
      restoredSmartAlbums,
      restoredPeople,
      restoredFaces,
      skippedFaces:
        backupFaces.filter((face) => face.person_id !== null).length -
        restoredFaces,
      safetyBackupFilename: safetyBackup.filename,
    };
  } finally {
    try {
      backupDb?.close();
    } catch {
      // ignore
    }
    await fsPromises.rm(tmpDbPath, { force: true }).catch(() => {});
    await fsPromises.rm(`${tmpDbPath}-wal`, { force: true }).catch(() => {});
    await fsPromises.rm(`${tmpDbPath}-shm`, { force: true }).catch(() => {});
  }
}
