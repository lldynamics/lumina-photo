import { parsePeriodKey, validateHistoricalDate } from '../dateEstimate.js';
import type { ScanManager } from '../media/scanner.js';
import { computeQuickHash, fileIdentity, fileMtimeMs, fileRevision } from '../media/hash.js';
import { classifyFile } from '../media/formats.js';
import { insertNewMediaRow } from '../media/importer.js';
import { extractMediaMetadata } from '../media/metadata.js';
import { rootAvailable } from '../media/libraryRoots.js';
import { resolveSafeMediaPath } from '../media/osTrash.js';
import { matchBackupMedia, snapshotFingerprints } from '../db/restoreIdentity.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { ZipArchive } from 'archiver';
import type { FastifyInstance } from 'fastify';
import { backup, DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { openDatabase, toNumber, withTransaction } from '../db/connection.js';
import {
  getOnlineMediaFilePaths, updateIndexedLiveSplit,
  recomputeOrganizedFlag,
  reconcilePeopleIntegrity,
  sanitizeMediaFilterParams,
  syncMediaFtsBatch,
} from '../db/queries.js';
import {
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

const SAFE_BACKUP_NAME_RE = /^[a-zA-Z0-9._-]+\.zip$/;
const MAX_ZIP_CD_BYTES = 64 * 1024 * 1024; // 64 MiB central directory cap
const MAX_RESTORE_ENTRY_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB decompressed DB cap

function createZipValidationTransform(maxBytes: number, expectedSize: number, expectedCrc: number): Transform {
  let written = 0;
  let crc = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.length;
      if (written > maxBytes || written > expectedSize) {
        callback(
          new Error('ZIP 条目解压体积超过声明大小或安全上限'),
        );
        return;
      }
      crc = zlib.crc32(chunk, crc);
      callback(null, chunk);
    },
    flush(callback) {
      if (written !== expectedSize || (crc >>> 0) !== expectedCrc) {
        callback(new Error('ZIP 条目大小或 CRC 校验失败'));
      } else callback();
    },
  });
}

async function computeDirSize(dirPath: string): Promise<number> {
  try {
    const entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
    let total = 0;
    for (const ent of entries) {
      const full = path.join(dirPath, ent.name);
      if (ent.isDirectory()) {
        total += await computeDirSize(full);
      } else if (ent.isFile()) {
        const st = await fsPromises.stat(full).catch(() => null);
        if (st) total += st.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Pure-Node ZIP central directory parser + Deflate/Store extractor for a single entry.
 */
/**
 * Streaming-friendly ZIP entry extractor: reads only EOCD + Central Directory from disk,
 * supports Data Descriptor / ZIP64 extra fields, and streams Deflate/Store payload directly to destPath.
 */
export async function extractZipEntryToFile(
  zipPath: string,
  targetName: string,
  destPath: string,
): Promise<boolean> {
  const fh = await fsPromises.open(zipPath, 'r');
  try {
    const st = await fh.stat();
    const fileSize = st.size;
    if (fileSize < 22) return false;

    const tailLen = Math.min(fileSize, 65557);
    const tailBuf = Buffer.alloc(tailLen);
    if ((await fh.read(tailBuf, 0, tailLen, fileSize - tailLen)).bytesRead !== tailLen) {
      throw new Error('ZIP 文件尾部读取不完整');
    }

    let eocdInTail = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50 &&
          i + 22 + tailBuf.readUInt16LE(i + 20) === tailLen) {
        eocdInTail = i;
        break;
      }
    }
    if (eocdInTail < 0) {
      throw new Error('无效的 ZIP 压缩包格式');
    }

    const totalEntries = tailBuf.readUInt16LE(eocdInTail + 10);
    const cdSize = tailBuf.readUInt32LE(eocdInTail + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdInTail + 16);
    const eocdOffset = fileSize - tailLen + eocdInTail;
    if (tailBuf.readUInt16LE(eocdInTail + 4) !== 0 || tailBuf.readUInt16LE(eocdInTail + 6) !== 0 ||
        tailBuf.readUInt16LE(eocdInTail + 8) !== totalEntries || cdOffset + cdSize > eocdOffset) {
      throw new Error('ZIP 中央目录偏移超出文件范围');
    }
    if (cdSize > MAX_ZIP_CD_BYTES) {
      throw new Error('ZIP 中央目录过大，已拒绝解析');
    }

    const cdBuf = Buffer.alloc(cdSize);
    if ((await fh.read(cdBuf, 0, cdSize, cdOffset)).bytesRead !== cdSize) {
      throw new Error('ZIP 中央目录读取不完整');
    }

    let ptr = 0;
    let foundMethod = -1;
    let foundCompSize = 0;
    let foundUncompSize = 0;
    let foundCrc = 0;
    let foundFlags = 0;
    let foundName = '';
    let foundLocalOffset = 0;
    let matched = false;

    for (let idx = 0; idx < totalEntries; idx++) {
      if (ptr + 46 > cdBuf.length) throw new Error('ZIP 中央目录条目截断');
      if (cdBuf.readUInt32LE(ptr) !== 0x02014b50) {
        throw new Error('ZIP 中央目录损坏');
      }
      const compMethod = cdBuf.readUInt16LE(ptr + 10);
      const flags = cdBuf.readUInt16LE(ptr + 8);
      const crc = cdBuf.readUInt32LE(ptr + 16);
      let compSize = cdBuf.readUInt32LE(ptr + 20);
      let uncompSize = cdBuf.readUInt32LE(ptr + 24);
      const fnLen = cdBuf.readUInt16LE(ptr + 28);
      const extraLen = cdBuf.readUInt16LE(ptr + 30);
      const commentLen = cdBuf.readUInt16LE(ptr + 32);
      let localHeaderOffset = cdBuf.readUInt32LE(ptr + 42);
      if (ptr + 46 + fnLen + extraLen + commentLen > cdBuf.length) {
        throw new Error('ZIP 中央目录条目截断');
      }

      const entryName = cdBuf
        .toString('utf8', ptr + 46, ptr + 46 + fnLen)
        .replace(/\\/g, '/');

      // Parse ZIP64 extended information extra field (0x0001) when 32-bit fields overflow
      if (
        (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) &&
        extraLen >= 4
      ) {
        let ep = ptr + 46 + fnLen;
        const epEnd = ep + extraLen;
        while (ep + 4 <= epEnd) {
          const headerId = cdBuf.readUInt16LE(ep);
          const dataSize = cdBuf.readUInt16LE(ep + 2);
          if (ep + 4 + dataSize > epEnd) throw new Error('ZIP 扩展字段截断');
          if (headerId === 0x0001) {
            let zp = ep + 4;
            if (uncompSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
              uncompSize = Number(cdBuf.readBigUInt64LE(zp));
              zp += 8;
            }
            if (compSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
              compSize = Number(cdBuf.readBigUInt64LE(zp));
              zp += 8;
            }
            if (
              localHeaderOffset === 0xffffffff &&
              zp + 8 <= ep + 4 + dataSize
            ) {
              localHeaderOffset = Number(cdBuf.readBigUInt64LE(zp));
            }
            break;
          }
          ep += 4 + dataSize;
        }
      }

      ptr += 46 + fnLen + extraLen + commentLen;

      if (
        entryName === targetName ||
        path.posix.basename(entryName) === targetName
      ) {
        if (matched) throw new Error('ZIP 中存在多个同名数据库条目');
        if ((flags & 1) !== 0) throw new Error('不支持加密的 ZIP 条目');
        if (!Number.isSafeInteger(compSize) || !Number.isSafeInteger(uncompSize) ||
            !Number.isSafeInteger(localHeaderOffset) || uncompSize > MAX_RESTORE_ENTRY_BYTES) {
          throw new Error('ZIP 条目大小或偏移无效');
        }
        foundMethod = compMethod;
        foundCompSize = compSize;
        foundUncompSize = uncompSize;
        foundCrc = crc;
        foundFlags = flags;
        foundName = entryName;
        foundLocalOffset = localHeaderOffset;
        matched = true;
      }
    }

    if (!matched) return false;

    const lfhBuf = Buffer.alloc(30);
    if ((await fh.read(lfhBuf, 0, 30, foundLocalOffset)).bytesRead !== 30) {
      throw new Error('ZIP 本地文件头截断');
    }
    if (lfhBuf.readUInt32LE(0) !== 0x04034b50) {
      throw new Error('ZIP 本地文件头损坏');
    }
    const lfFnLen = lfhBuf.readUInt16LE(26);
    const lfExtraLen = lfhBuf.readUInt16LE(28);
    if (lfhBuf.readUInt16LE(6) !== foundFlags || lfhBuf.readUInt16LE(8) !== foundMethod) {
      throw new Error('ZIP 本地文件头与中央目录不一致');
    }
    const dataStart = foundLocalOffset + 30 + lfFnLen + lfExtraLen;
    const dataEnd = dataStart + foundCompSize;
    if (!Number.isSafeInteger(dataEnd) || dataStart > cdOffset || dataEnd > cdOffset) {
      throw new Error('ZIP 条目数据截断');
    }
    const localName = Buffer.alloc(lfFnLen);
    if ((await fh.read(localName, 0, lfFnLen, foundLocalOffset + 30)).bytesRead !== lfFnLen ||
        localName.toString('utf8').replace(/\\/g, '/') !== foundName) {
      throw new Error('ZIP 条目名称不一致');
    }

    if (foundMethod !== 0 && foundMethod !== 8) throw new Error(`不支持的 ZIP 压缩方式 (${foundMethod})`);
    if (foundMethod === 0 && foundCompSize !== foundUncompSize) throw new Error('ZIP 条目大小不一致');

    if (foundCompSize === 0) {
      if (foundUncompSize !== 0 || foundCrc !== 0) throw new Error('ZIP 空条目校验失败');
      await fsPromises.writeFile(destPath, Buffer.alloc(0));
      return true;
    }

    const srcStream = fs.createReadStream(zipPath, {
      fd: fh.fd,
      autoClose: false,
      start: dataStart,
      end: dataEnd - 1,
    });
    const outStream = fs.createWriteStream(destPath);
    try {
      const validator = createZipValidationTransform(MAX_RESTORE_ENTRY_BYTES, foundUncompSize, foundCrc);
      if (foundMethod === 0) await pipeline(srcStream, validator, outStream);
      else await pipeline(srcStream, zlib.createInflateRaw(), validator, outStream);
      return true;
    } catch (error) {
      await fsPromises.rm(destPath, { force: true }).catch(() => {});
      throw error;
    }
  } finally {
    await fh.close();
  }
}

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

async function getBackupSummary(
  cfg: AppConfig,
  db: DatabaseSync,
): Promise<BackupSummaryResponse> {
  const dbStat = await fsPromises.stat(cfg.dbPath).catch(() => null);
  const walStat = await fsPromises.stat(`${cfg.dbPath}-wal`).catch(() => null);
  const dbBytes = (dbStat?.size ?? 0) + (walStat?.size ?? 0);

  const [thumbsSm, thumbsLg, faces, videoPreviews, aiModels, backups] =
    await Promise.all([
      computeDirSize(cfg.thumbsSmDir),
      computeDirSize(cfg.thumbsLgDir),
      computeDirSize(cfg.facesCacheDir),
      computeDirSize(cfg.videoPreviewsDir),
      computeDirSize(cfg.aiModelsDir),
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

async function prepareBackupSnapshot(db: DatabaseSync, snapshot: string, metadata: string, version: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const main = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main');
  const source = String(main?.file ?? '');
  // An in-memory connection cannot be reopened by a worker.
  if (!source) await backup(db, snapshot, { rate: 128, progress: () => signal?.throwIfAborted() });
  signal?.throwIfAborted();
  const worker = new Worker(new URL('../db/backupWorker.mjs', import.meta.url), {
    workerData: { source, snapshot, metadata, version },
  });
  await new Promise<void>((resolve, reject) => {
    const abort = () => { void worker.terminate(); };
    signal?.addEventListener('abort', abort, { once: true });
    let failure: Error | undefined;
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => {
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
    await prepareBackupSnapshot(db, tmpSnapDb, metadata, cfg.version, options.signal);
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
    for (const reqTable of ['libraries', 'media', 'albums', 'album_media', 'tags', 'media_tags', 'smart_albums']) {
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
    const hasIndexedMotion = hasFingerprints && tables.includes('live_fingerprints');
    const mediaColumns = new Set(backupDb.prepare('PRAGMA table_info(media)').all().map(column => column.name));
    const hasManualLocation = mediaColumns.has('manual_location');
    const hasManualOrganized = mediaColumns.has('manual_organized');
    const hasHistoricalDates = ['estimated_period','estimate_basis','scan_date'].every(name => mediaColumns.has(name));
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
          .prepare('SELECT library_id, folder_path FROM folder_privacy WHERE is_excluded = 1')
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
    const { libraryMap: splitLibraryMap } = await matchBackupMedia(db, backupLibraries, []);
    const splitPlans = new Map<number, {
      oldId: number; info: NonNullable<ReturnType<typeof getOnlineMediaFilePaths>>;
      motion: string; photoRevision: string; movieRevision: string;
      quickHash: string; fullHash: string; size: number; mtimeMs: number;
      motionRelPath: string; classified: NonNullable<ReturnType<typeof classifyFile>>;
      meta: Awaited<ReturnType<typeof extractMediaMetadata>>;
    }>();
    const plannedMotions = new Map<number, Record<string, unknown>>();
    const findByPath = db.prepare('SELECT id FROM media WHERE library_id=? AND rel_path=?');
    for (const row of backupMedia) {
      const hash = row.full_hash || row.primary_hash;
      if (!row.live_split || !hash) continue;
      const libraryId = splitLibraryMap.get(toNumber(row.library_id));
      if (!libraryId) continue;
      const record = findByPath.get(libraryId, String(row.rel_path));
      const info = record && getOnlineMediaFilePaths(db, toNumber(record.id));
      if (!info?.livePhotoRelPath || info.deletedAt || splitPlans.has(info.id) ||
          findByPath.get(libraryId, info.livePhotoRelPath)) continue;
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
      splitPlans.set(info.id, { oldId: toNumber(row.id), info, motion,
        photoRevision: fileRevision(still.stat), movieRevision: fileRevision(movie.stat),
        quickHash, fullHash: movie.hash, size, mtimeMs, motionRelPath, classified, meta });
      plannedMotions.set(info.id, { id: -info.id, library_id: libraryId, rel_path: motionRelPath,
        file_size: size, mtime_ms: Math.round(mtimeMs), quick_hash: quickHash, full_hash: movie.hash,
        live_photo_rel_path: null, root_path: info.rootPath, root_identity: info.rootIdentity });
    }
    const { mediaMap: oldToLiveMediaId, libraryMap, missing, ambiguous } =
      await matchBackupMedia(db, backupLibraries, backupMedia, plannedMotions);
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
        const { info, motion, photoRevision, movieRevision, motionRelPath } = plan;
        if (oldToLiveMediaId.get(plan.oldId) !== info.id ||
            !rootAvailable(info.rootPath, info.rootIdentity) ||
            fileRevision(fs.lstatSync(resolveSafeMediaPath(info.rootPath, info.relPath), { bigint: true })) !== photoRevision ||
            fileRevision(fs.lstatSync(resolveSafeMediaPath(info.rootPath, motionRelPath), { bigint: true })) !== movieRevision ||
            findByPath.get(info.libraryId, motionRelPath) || !updateIndexedLiveSplit(db, info)) {
          throw new Error('实况照片在恢复期间发生变化，请重新合并备份');
        }
        const filename = path.basename(motion);
        const parent = path.posix.dirname(motionRelPath);
        const newId = insertNewMediaRow(db, info.libraryId, parent === '.' ? '' : parent, motionRelPath,
          filename, plan.classified, { size: plan.size, mtimeMs: plan.mtimeMs },
          plan.quickHash, plan.fullHash, plan.meta, null, null);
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

      const restoreDates = db.prepare('UPDATE media SET estimated_period=?,estimate_basis=?,scan_date=? WHERE id=?');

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
          const basis = bm.estimate_basis == null ? null : String(bm.estimate_basis);
          const scanDate = bm.scan_date == null ? null : String(bm.scan_date);
          if ((bm.estimated_period == null || period) &&
              !validateHistoricalDate({ estimatedDate: period && { ...period, basis }, scanDate })) {
            restoreDates.run(period ? String(bm.estimated_period) : null, period ? basis : null, scanDate, liveId);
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
      const albumById = db.prepare('SELECT id, cover_media_id FROM albums WHERE stable_id=?');
      const albumByName = db.prepare('SELECT id, cover_media_id FROM albums WHERE parent_id IS ? AND name=? LIMIT 2');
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

          const stableId = typeof a.stable_id === 'string' && a.stable_id ? a.stable_id : null;
          const matches = stableId ? albumById.all(stableId) : albumByName.all(liveParentId, name);
          if (!stableId && (matches.length > 1 || albumNames.get(JSON.stringify([oldParentId, name])) !== 1)) {
            albumConflicts++;
            continue;
          }
          const ex = matches[0];

          if (ex) {
            const lid = toNumber(ex.id);
            updAlbum.run(
              a.description === null ? null : String(a.description),
              a.cover_media_id != null && mappedCover === null ? ex.cover_media_id ?? null : mappedCover,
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
              nowIso, stableId,
            );
            oldToLiveAlbumId.set(oldId, toNumber(ins.lastInsertRowid));
          }
          restoredAlbums++;
          progressed = true;
        }

        remainingAlbums.length = 0;
        for (const album of nextPass) remainingAlbums.push(album);
        if (!progressed) { albumConflicts += nextPass.length; break; }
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
            cleanFp = fc.folder_path ? normalizeFolderPath(String(fc.folder_path)) : '';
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
                ? canonicalizeLibraryFolderPathById(db, libId, String(fp.folder_path))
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
          aiRow.ocr_text === null ? null : String(aiRow.ocr_text).trim() || null;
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
          if (!(raw instanceof Uint8Array) || raw.byteLength < 4 || raw.byteLength % 4 !== 0) {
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
              Number.isFinite(Number(bf.confidence)) ? Number(bf.confidence) : 0.9,
              bf.embedding,
              nowIso,
            );
            matchedFaceIds.add(toNumber(faceIns.lastInsertRowid));
            updPersonCover.run(toNumber(faceIns.lastInsertRowid), targetLivePid);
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
          if (!incompleteFaceMedia.has(mediaId)) markFacesDone.run(mediaId, nowIso);
        }
      }

      // Restore smart albums
      const selSaByName = db.prepare(
        'SELECT id FROM smart_albums WHERE name = ? LIMIT 2',
      );
      const smartById = db.prepare('SELECT id FROM smart_albums WHERE stable_id=?');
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
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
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
        const stableId = typeof sa.stable_id === 'string' && sa.stable_id ? sa.stable_id : null;
        const matches = stableId ? smartById.all(stableId) : selSaByName.all(name);
        if (!stableId && (matches.length > 1 || smartNames.get(JSON.stringify([null, name])) !== 1)) {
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
            nowIso, stableId,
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
      skippedFaces: backupFaces.filter(face => face.person_id !== null).length - restoredFaces,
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

export function registerBackupRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  ai?: AiManager,
  scanner?: ScanManager,
): void {
  let currentBackup: { controller: AbortController; progress: BackupProgress } | null = null;
  let restoreInProgress = false;
  app.get('/api/backup/progress', async () => currentBackup?.progress ?? { active: false, phase: 'preparing', done: 0, total: 0 });
  app.post('/api/backup/cancel', async () => {
    currentBackup?.controller.abort(new Error('已取消备份'));
    return { ok: true };
  });
  app.get('/api/backup/summary', async () => {
    return await getBackupSummary(cfg, db);
  });

  app.post('/api/backup/create', async (_req, reply) => {
    if (currentBackup || restoreInProgress) return reply.code(409).send({ error: '已有备份或恢复正在进行' });
    const job = { controller: new AbortController(), progress: { active: true, phase: 'preparing', done: 0, total: 0 } as BackupProgress };
    currentBackup = job;
    try {
      const backup = await createBackupArchive(cfg, db, 'lumina-backup', {
        signal: job.controller.signal,
        onProgress: progress => { job.progress = progress; },
      });
      const summary = await getBackupSummary(cfg, db);
      return { backup, summary };
    } catch (error) {
      if (job.controller.signal.aborted) return reply.code(409).send({ error: '已取消备份' });
      throw error;
    } finally { if (currentBackup === job) currentBackup = null; }
  });

  app.get<{ Params: { filename: string } }>(
    '/api/backup/download/:filename',
    async (req, reply) => {
      const name = req.params.filename;
      if (!SAFE_BACKUP_NAME_RE.test(name)) {
        return reply.code(400).send({ error: '无效的备份文件名' });
      }
      const fullPath = path.join(cfg.backupsDir, name);
      if (!fs.existsSync(fullPath)) {
        return reply.code(404).send({ error: '备份文件不存在' });
      }
      const st = await fsPromises.stat(fullPath);
      reply
        .code(200)
        .header('Content-Type', 'application/zip')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Length', st.size)
        .header(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        );
      return reply.send(fs.createReadStream(fullPath));
    },
  );

  app.delete<{ Params: { filename: string } }>(
    '/api/backup/:filename',
    async (req, reply) => {
      const name = req.params.filename;
      if (!SAFE_BACKUP_NAME_RE.test(name)) {
        return reply.code(400).send({ error: '无效的备份文件名' });
      }
      const fullPath = path.join(cfg.backupsDir, name);
      await fsPromises.rm(fullPath, { force: true });
      const summary = await getBackupSummary(cfg, db);
      return { ok: true, summary };
    },
  );

  app.post('/api/backup/restore', async (req, reply) => {
    if (currentBackup || restoreInProgress) {
      return reply.code(409).send({ error: '正在执行备份或恢复操作，请稍后重试' });
    }
    restoreInProgress = true;
    let uploadedTmpZip: string | null = null;
    try {
      let targetZipPath: string | null = null;
      let confirmed = false;

      if (req.isMultipart()) {
        await fsPromises.mkdir(cfg.tmpDir, { recursive: true });
        try {
          const fsStat = await fsPromises.statfs(cfg.tmpDir);
          const availBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
          if (Number.isFinite(availBytes) && availBytes < 128 * 1024 * 1024) {
            return reply.code(507).send({ error: '临时目录可用磁盘空间不足，无法上传备份文件' });
          }
        } catch {
          // ignore if statfs unsupported on volume
        }
        const parts = req.parts();
        let fileCount = 0;
        for await (const part of parts) {
          if (part.type === 'field') {
            if (part.fieldname === 'confirm') {
              const v = String(part.value ?? '').trim();
              confirmed = v === '1' || v === 'true';
            }
          } else {
            fileCount++;
            if (fileCount > 1) {
              part.file.resume();
              return reply.code(400).send({ error: '单次恢复仅支持上传一个 .zip 备份文件' });
            }
            uploadedTmpZip = path.join(
              cfg.tmpDir,
              `upload-backup-${crypto.randomUUID()}.zip`,
            );
            await pipeline(part.file, fs.createWriteStream(uploadedTmpZip));
            if (part.file.truncated) {
              return reply.code(413).send({
                error: '上传的备份压缩包体积超限或传输中断，请重试',
              });
            }
            targetZipPath = uploadedTmpZip;
          }
        }
      } else {
        const body = (req.body ?? {}) as {
          filename?: string;
          confirm?: boolean;
        };
        confirmed = body.confirm === true;
        if (body.filename) {
          if (!SAFE_BACKUP_NAME_RE.test(body.filename)) {
            return reply.code(400).send({ error: '无效的备份文件名' });
          }
          const fullPath = path.join(cfg.backupsDir, body.filename);
          if (!fs.existsSync(fullPath)) {
            return reply.code(404).send({ error: '备份文件不存在' });
          }
          targetZipPath = fullPath;
        }
      }

      if (!confirmed) {
        return reply
          .code(400)
          .send({ error: '恢复元数据需要传入 confirm: true 二次确认' });
      }
      const zipStat = targetZipPath
        ? await fsPromises.stat(targetZipPath).catch(() => null)
        : null;
      if (!targetZipPath || !zipStat || zipStat.size === 0) {
        return reply
          .code(400)
          .send({ error: '请提供有效的 .zip 备份文件或选择本地备份' });
      }

      return await restoreFromBackupZipFile(cfg, db, targetZipPath, ai, scanner);
    } catch (err) {
      return reply
        .code(400)
        .send({ error: (err as Error).message || '恢复备份失败' });
    } finally {
      restoreInProgress = false;
      if (uploadedTmpZip) {
        await fsPromises.rm(uploadedTmpZip, { force: true }).catch(() => {});
      }
    }
  });
}
