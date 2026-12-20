import { recoverFolderMoves } from './folderMoveRecovery.js';
import { detachTrashedRecord, matchesTrashHash } from './trashIdentity.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { watch } from 'chokidar';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { mobileMoveBinder } from '../db/mobileVersion.js';
import { diskSpace, DISK_MESSAGE, isDiskFull, isSpaceError } from '../services/diskSpace.js';
import { insertMediaRecord, reconcilePeopleIntegrity, syncMediaFtsBatch } from '../db/queries.js';
import type { ScanProgressEvent } from '../types.js';
import {
  clearDeletedFoldersForActiveWrite,
  FolderOperationError,
  invalidateFolderTreeCache,
} from './folderAlbums.js';
import { FolderPrivacyUnavailableError, isPathCoveredByRule, listFolderPrivacyRules } from './folderPrivacy.js';
import { livePairCandidates, classifyFile, isIgnoredEntryName, type ClassifiedFile } from './formats.js';
import { rootAttachment, rootAvailable, rootIdentity } from './libraryRoots.js';
import { appStorageExclusion, resolveSafeMediaPath } from './osTrash.js';
import {
  type DigestMismatch,
  COMPLETE_QUICK_HASH_MAX_BYTES,
  computeQuickHash,
  fileIdentity,
  fileKeyIno,
  fileMtimeMs,
  fileRevision,
  fileRevisionIgnoringDev,
} from './hash.js';
import {
  computeThumbDHash,
  deleteCachedThumbs,
  generateSmallThumbAndHash,
  getSmallThumbPath,
} from './imagePipeline.js';
import { extractMediaMetadata, isLikelyLivePhotoPair, readPhotoDateForMigration } from './metadata.js';

export const LEGACY_MOVE_RECOVERY_MESSAGE = '发现旧版暂存的原相册，请在图库目录中显示隐藏文件并核对';

interface DiscoveredFile {
  absPath: string;
  relPath: string;
  folderPath: string;
  filename: string;
  stemLower: string;
  classified: ClassifiedFile;
  stat: fs.BigIntStats;
}

interface PairedDiscoveredFile extends DiscoveredFile {
  motionHash?: string;
  motionMtime?: number;
  motionRevision?: string;
  livePhotoRelPath: string | null;
  livePhotoSize: number | null;
}

type PendingLivePair = {
  photo: DiscoveredFile;
  movie: DiscoveredFile;
  movieId: number;
  motionHash: string;
};

interface ExistingMediaSummary {
  fileKey: string | null;
  fileRevision: string | null;
  createdAt: string;
  liveSplit: boolean;
  legacyDateCheck: boolean;
  motionHash: string | null;
  motionMtime: number | null;
  motionRevision: string | null;
  id: number;
  relPath: string;
  folderPath: string;
  filename: string;
  fileSize: number;
  mtimeMs: number;
  quickHash: string | null;
  fullHash: string | null;
  livePhotoRelPath: string | null;
  livePhotoSize: number | null;
  deletedAt: string | null;
  missingSince: string | null;
  updatedAt: string;
}

interface ScanOptions {
  forcePrune?: boolean;
  verifyIndex?: boolean;
  beforeScan?: () => boolean | Promise<boolean>;
  changedPaths?: string[];
}

interface WatchScope {
  folder: string;
  stems: Set<string>;
}

function mediaStem(filename: string): string {
  return path.parse(filename).name.toLowerCase();
}

function toPosixRel(rel: string): string {
  return rel.split(path.sep).join('/');
}

async function isConfirmedAbsentAsync(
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

function isSubdirIgnored(name: string): boolean {
  if (!name) return true;
  if (name.startsWith('.')) return true;
  return isIgnoredEntryName(name);
}

async function mapWithConcurrency<T, R>(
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

export class ScanManager extends EventEmitter {
  private db: DatabaseSync;
  private cfg: AppConfig;
  private watchers = new Map<number, { close(): void | Promise<void> }>();
  private watchedRoots = new Map<number, { path: string; attachment: string | null }>();
  private watchWarnings = new Map<number, string>();
  private watchRetryAt = new Map<number, number>();
  private watchRetryCount = new Map<number, number>();
  private inFlightScanAndWatch = new Set<number>();
  private pendingFullScans = new Map<number, Promise<void>>();
  private activeScans = 0;
  private thumbPauseCount = 0;
  private thumbResumeNeeded = false;
  private nonLivePairCache = new Set<string>();
  private mountTimer?: NodeJS.Timeout;
  private periodicScanTimer?: NodeJS.Timeout;
  private watchBatches = new Map<number, { resume(): void; cancel(): void }>();
  private suppressedUntil = new Map<number, number>();
  private activeSuppressions = new Map<number, number>();
  private scanQueue: Promise<void> = Promise.resolve();
  private storageReady?: Promise<void>;
  private thumbnailJob?: Promise<void>;
  private timelineRead?: Promise<unknown>;
  private thumbRequested = false;
  private lastEmitTs = 0;
  private phashBackfillCursor = 0;
  private currentFileContext: { libraryId: number; folderPath: string } | null = null;
  private activePrivateWorkerCount = 0;

  private state: ScanProgressEvent = {
    status: 'idle',
    libraryId: null,
    libraryName: null,
    scannedFiles: 0,
    newFiles: 0,
    updatedFiles: 0,
    removedFiles: 0,
    relocatedFiles: 0,
    thumbnailsDone: 0,
    thumbnailsTotal: 0,
    currentFile: null,
  };
  private stopping = false;
  private readonly deferredScans = new Set<number>();
  private deferredThumbs = false;
  private readonly unsubscribeSpace: () => void;

  constructor(db: DatabaseSync, cfg: AppConfig) {
    super();
    this.db = db;
    this.cfg = cfg;
    this.unsubscribeSpace = diskSpace(cfg).subscribe(level => {
      if (level !== 'ok' && level !== 'warning') return;
      // Re-discover current files instead of resuming a stale walk or replaying
      // a user's beforeScan action or force-prune request.
      for (const id of this.deferredScans) void this.queueLibraryScan(id).catch(() => {});
      this.deferredScans.clear();
      if (this.deferredThumbs) {
        this.deferredThumbs = false;
        void this.processPendingThumbnails().catch(err => console.error('[thumbs] Resume failed:', err));
      }
    });
  }

  initializeStoragePolicy(): Promise<void> {
    if (this.storageReady) return this.storageReady;
    const { db, cfg } = this;
    const excluded = new Map<number, (rel: string) => boolean>();
    for (const lib of db.prepare('SELECT id, root_path FROM libraries').all()) {
      const omit = appStorageExclusion(String(lib.root_path), cfg);
      if (omit) excluded.set(toNumber(lib.id), omit);
    }
    this.storageReady = excluded.size ? this.protectLegacyStorage(excluded).catch(error => {
      this.storageReady = undefined;
      throw error;
    }) : Promise.resolve();
    return this.storageReady;
  }

  assertFolderOutsideAppStorage(folder: string): void {
    if (appStorageExclusion(folder, this.cfg)) {
      throw new FolderOperationError('不能移动、删除或覆盖应用数据目录', 403);
    }
  }

  private async protectLegacyStorage(excluded: Map<number, (rel: string) => boolean>): Promise<void> {
    const db = this.db;
    db.function('lumina_reserved_media_path', (id, rel) =>
      Number(typeof rel === 'string' && Boolean(excluded.get(toNumber(id))?.(rel))));
    const removed = new Map<number, number[]>();
    const faceIds = db.prepare('SELECT id FROM media_faces WHERE media_id=?');
    const deleteFts = db.prepare('DELETE FROM media_fts WHERE rowid=?');
    const deleteRow = db.prepare('DELETE FROM media WHERE id=?');
    withTransaction(db, () => {
      // Cover direct catalog writers as well as the scanner. TEMP triggers apply only
      // to this running configuration and are never exported in a user's backup.
      for (const [name, operation] of [['insert', 'INSERT'], ['update', 'UPDATE OF library_id,rel_path,live_photo_rel_path']]) {
        db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS lumina_reserved_${name} BEFORE ${operation} ON main.media
          WHEN lumina_reserved_media_path(NEW.library_id, NEW.rel_path)
            OR lumina_reserved_media_path(NEW.library_id, NEW.live_photo_rel_path)
          BEGIN SELECT RAISE(ABORT,'应用数据目录不能作为照片来源'); END`);
      }
      for (const library of excluded.keys()) {
        const rows = db.prepare(`SELECT id FROM media WHERE library_id=?
          AND lumina_reserved_media_path(library_id,rel_path)`).all(library);
        for (const row of rows) {
          const id = toNumber(row.id);
          removed.set(id, faceIds.all(id).map(f => toNumber(f.id)));
          deleteFts.run(id);
          deleteRow.run(id);
        }
        db.prepare(`UPDATE media SET live_photo_rel_path=NULL, live_photo_size=NULL
          WHERE library_id=? AND lumina_reserved_media_path(library_id,live_photo_rel_path)`).run(library);
      }
      if (removed.size) reconcilePeopleIntegrity(db);
    });
    await mapWithConcurrency([...removed], 4, ([id, faces]) => deleteCachedThumbs(this.cfg, id, faces));
  }

  private isContextPrivate(
    libraryId: number,
    folderPath: string,
    rules = listFolderPrivacyRules(this.db),
  ): boolean {
    return rules.some(
      (r) =>
        (r.isLocked || r.isExcluded) &&
        isPathCoveredByRule(libraryId, folderPath, r),
    );
  }

  getState(): ScanProgressEvent {
    const watchWarnings = Array.from(
      this.watchWarnings,
      ([libraryId, message]) => ({ libraryId, message }),
    );
    let currentFile = this.state.currentFile;
    if (currentFile) {
      if (this.activePrivateWorkerCount > 0) {
        currentFile = null;
      } else if (this.currentFileContext) {
        const ctx = this.currentFileContext;
        if (this.isContextPrivate(ctx.libraryId, ctx.folderPath)) {
          currentFile = null;
        }
      }
    }
    return { ...this.state, currentFile, watchWarnings };
  }

  getCurrentFileLibraryId(): number | null {
    return this.currentFileContext?.libraryId ?? this.state.libraryId;
  }

  suppressWatch(libraryId: number, durationMs = 3000): void {
    const until = Date.now() + durationMs;
    const prev = this.suppressedUntil.get(libraryId) ?? 0;
    if (until > prev) {
      this.suppressedUntil.set(libraryId, until);
    }
  }

  beginWatchSuppression(libraryId: number): void {
    const cur = this.activeSuppressions.get(libraryId) ?? 0;
    this.activeSuppressions.set(libraryId, cur + 1);
  }

  endWatchSuppression(libraryId: number, cooldownMs = 2500): void {
    const cur = this.activeSuppressions.get(libraryId) ?? 0;
    if (cur <= 1) {
      this.activeSuppressions.delete(libraryId);
    } else {
      this.activeSuppressions.set(libraryId, cur - 1);
    }
    this.suppressWatch(libraryId, cooldownMs);
    if (cur <= 1) this.watchBatches.get(libraryId)?.resume();
  }

  async withWatchSuppressed<T>(
    libraryIds: number[],
    fn: () => Promise<T>,
    cooldownMs = 2500,
  ): Promise<T> {
    const unique = Array.from(new Set(libraryIds));
    for (const id of unique) this.beginWatchSuppression(id);
    try {
      return await fn();
    } finally {
      for (const id of unique) this.endWatchSuppression(id, cooldownMs);
    }
  }

  private isWatchSuppressed(libraryId: number): boolean {
    if ((this.activeSuppressions.get(libraryId) ?? 0) > 0) return true;
    const until = this.suppressedUntil.get(libraryId) ?? 0;
    return Date.now() < until;
  }

  private emitProgress(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastEmitTs < 250) return;
    this.lastEmitTs = now;
    try {
      this.emit('progress', this.getState());
    } catch (error) {
      if (!(error instanceof FolderPrivacyUnavailableError)) throw error;
    }
  }

  prioritizeTimelineRead(read: Promise<unknown>): void {
    if (this.timelineRead) return;
    this.timelineRead = read;
    const clear = () => { this.timelineRead = undefined; };
    void read.then(clear, clear);
  }

  private async yieldToTimelineRead(read: Promise<unknown>): Promise<void> {
    // Give one in-flight snapshot time to finish before invalidating it. Never
    // hold a transaction while waiting or let queued searches starve the scan.
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        read.catch(() => undefined),
        new Promise<void>(done => { timeout = setTimeout(done, 200); }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  // On coarse file clocks an in-place replacement can keep even the inode and ctime.
  // Invalidate only a proven mismatch that still has the exact recorded stamp and digest.
  // Keep the hashes for scan reconciliation, but prevent reuse of their catalog keys.
  readonly recheckDigestMismatch: DigestMismatch = (id, role, expected, observed) => {
    const revision = fileRevision(observed);
    const item = withTransaction(this.db, () => {
      const row = this.db.prepare(`SELECT m.library_id, l.root_path, m.rel_path
        FROM media m JOIN libraries l ON l.id=m.library_id
        LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
        WHERE m.id=? AND m.deleted_at IS NULL AND m.missing_since IS NULL
          AND m.indexed_file_revision IS NOT NULL AND ${role === 'primary'
            ? 'm.full_hash=? AND m.indexed_file_revision=?'
            : 'm.live_photo_rel_path IS NOT NULL AND lf.motion_hash=? AND lf.file_revision=?'}`)
        .get(id, expected, revision);
      if (!row) return;
      // Persist a distinct mobile version even if the new scan produces the same stat tuple.
      this.db.prepare(`UPDATE media SET indexed_file_key=NULL, indexed_file_revision=NULL,
        source_epoch=':' || lower(hex(randomblob(16))), updated_at=? WHERE id=?`).run(new Date().toISOString(), id);
      if (role === 'motion') this.db.prepare('UPDATE live_fingerprints SET file_revision=NULL WHERE media_id=?').run(id);
      return row;
    });
    if (item) {
      const file = resolveSafeMediaPath(String(item.root_path), String(item.rel_path));
      void this.queueLibraryScan(toNumber(item.library_id), { changedPaths: [file] }).catch(() => {});
    }
  };

  queueLibraryScan(
    libraryId: number,
    opts?: ScanOptions,
  ): Promise<void> {
    const isPlainFullScan =
      !opts?.changedPaths && !opts?.beforeScan && !opts?.forcePrune && !opts?.verifyIndex;
    if (isPlainFullScan) {
      const existing = this.pendingFullScans.get(libraryId);
      if (existing) return existing;
    }
    let task!: Promise<void>;
    task = this.scanQueue.then(async () => {
      if (isPlainFullScan && this.pendingFullScans.get(libraryId) === task) {
        this.pendingFullScans.delete(libraryId);
      }
      if (await diskSpace(this.cfg).check() === 'blocked') {
        this.deferredScans.add(libraryId);
        return;
      }
      if (opts?.beforeScan && !await opts.beforeScan()) return;
      this.activeScans++;
      try {
        return await this.runLibraryScan(libraryId, opts);
      } finally {
        this.activeScans = Math.max(0, this.activeScans - 1);
        if (this.activeScans === 0 && !this.thumbnailJob && this.state.status === 'scanning') {
          this.state = { ...this.state, status: 'idle', libraryId: null, libraryName: null, currentFile: null };
          this.currentFileContext = null;
          this.emitProgress(true);
        }
      }
    });
    if (isPlainFullScan) {
      this.pendingFullScans.set(libraryId, task);
    }
    this.scanQueue = task.catch((err) => {
      if (isPlainFullScan && this.pendingFullScans.get(libraryId) === task) {
        this.pendingFullScans.delete(libraryId);
      }
      if (isDiskFull(err)) {
        diskSpace(this.cfg).reportFull();
        this.deferredScans.add(libraryId);
      }
      this.state = {
        ...this.state,
        status: this.thumbnailJob ? 'thumbnails' : 'idle',
        currentFile: null,
        message: '扫描未完成，请稍后重试',
      };
      this.currentFileContext = null;
      this.emitProgress(true);
      console.error(`[scanner] Library ${libraryId} scan failed:`, err);
    });
    return task;
  }

  queueAllLibrariesScan(): Promise<void> {
    const libs = this.db
      .prepare('SELECT id FROM libraries ORDER BY id ASC')
      .all() as Array<{ id: number | bigint }>;
    let last: Promise<void> = Promise.resolve();
    for (const l of libs) {
      last = this.queueLibraryScan(toNumber(l.id));
    }
    return last;
  }

  startWatchers(): void {
    const libs = this.db
      .prepare('SELECT id, root_path, root_identity FROM libraries')
      .all();
    for (const l of libs) {
      const id = toNumber(l.id);
      this.watchLibrary(id, String(l.root_path), true);
    }
    if (this.cfg.scanIntervalMin > 0 && !this.periodicScanTimer) {
      const intervalMs = this.cfg.scanIntervalMin * 60_000;
      this.periodicScanTimer = setInterval(() => {
        if (
          this.stopping ||
          this.activeScans > 0 ||
          Boolean(this.thumbnailJob) ||
          this.state.status !== 'idle' ||
          diskSpace(this.cfg).blocked
        ) {
          return;
        }
        void this.queueAllLibrariesScan().catch(() => {});
      }, intervalMs).unref();
    }
  }

  watchLibrary(libraryId: number, rootPath: string, catchUp = false): void {
    if (this.watchedRoots.has(libraryId)) return;
    const root = { path: rootPath, attachment: rootAttachment(rootPath) };
    this.watchedRoots.set(libraryId, root);
    if (!this.mountTimer) {
      this.mountTimer = setInterval(() => {
        for (const [id, watched] of this.watchedRoots) {
          const current = rootAttachment(watched.path);
          if (current === watched.attachment) {
            if (
              current &&
              !this.watchers.has(id) &&
              !this.inFlightScanAndWatch.has(id) &&
              (this.watchRetryAt.get(id) ?? 0) <= Date.now()
            ) {
              const attempt = (this.watchRetryCount.get(id) ?? 0) + 1;
              this.watchRetryCount.set(id, attempt);
              const delayMs = Math.min(30 * 60_000, 30_000 * (2 ** Math.min(attempt - 1, 6)));
              this.watchRetryAt.set(id, Date.now() + delayMs);
              this.scanAndWatch(id, watched);
            }
            continue;
          }
          watched.attachment = current;
          this.watchRetryAt.delete(id);
          this.watchRetryCount.delete(id);
          invalidateFolderTreeCache(watched.path);
          void this.closeWatcher(id);
          if (current) this.scanAndWatch(id, watched);
        }
      }, 3000).unref();
    }
    if (!root.attachment) return;
    const library = this.db.prepare('SELECT root_identity FROM libraries WHERE id = ?').get(libraryId);
    if (rootAvailable(rootPath, library?.root_identity)) this.openWatcher(libraryId, rootPath, catchUp);
    else this.scanAndWatch(libraryId, root);
  }

  private scanAndWatch(id: number, root: { path: string; attachment: string | null }): void {
    if (this.inFlightScanAndWatch.has(id)) return;
    this.inFlightScanAndWatch.add(id);
    const attachment = root.attachment;
    void this.queueLibraryScan(id).then(() => {
      if (this.watchedRoots.get(id) !== root || root.attachment !== attachment) return;
      const library = this.db.prepare('SELECT root_identity FROM libraries WHERE id = ?').get(id);
      if (rootAvailable(root.path, library?.root_identity)) this.openWatcher(id, root.path);
    }).catch(() => {}).finally(() => {
      this.inFlightScanAndWatch.delete(id);
    });
  }

  private openWatcher(libraryId: number, rootPath: string, catchUp = false): void {
    if (this.watchers.has(libraryId)) return;
    const ready = (watcher: { close(): void | Promise<void> }) => {
      if (this.watchers.get(libraryId) !== watcher) return;
      if (this.watchWarnings.delete(libraryId)) this.emitProgress(true);
      this.watchRetryAt.delete(libraryId);
      this.watchRetryCount.delete(libraryId);
      // Reconcile after subscribing so changes made while stopped or during
      // the initial directory walk cannot fall between the scan and listener.
      if (catchUp) {
        catchUp = false;
        this.watchBatches.get(libraryId)?.resume();
      }
    };
    const failed = (err: unknown) => {
      this.watchBatches.get(libraryId)?.cancel();
      this.watchBatches.delete(libraryId);
      console.warn(`[watcher] Library ${libraryId} warning:`, err);
      this.watchWarnings.set(libraryId, '自动监听异常，正在定期重试；也可手动扫描');
      const attempt = (this.watchRetryCount.get(libraryId) ?? 0) + 1;
      this.watchRetryCount.set(libraryId, attempt);
      const delayMs = Math.min(30 * 60_000, 30_000 * (2 ** Math.min(attempt - 1, 6)));
      this.watchRetryAt.set(libraryId, Date.now() + delayMs);
      this.emitProgress(true);
    };
    try {
      const paths = new Set<string>();
      let fullScan = catchUp;
      let timer: NodeJS.Timeout | undefined;
      const debounceMs = process.platform === 'darwin' ? 2700 : 1500;
      const reserved = appStorageExclusion(rootPath, this.cfg);
      const current = () => !this.stopping && this.watchBatches.get(libraryId) === batch;
      const arm = (delay: number) => {
        clearTimeout(timer);
        timer = undefined;
        if (this.activeSuppressions.has(libraryId)) return;
        const cooldown = (this.suppressedUntil.get(libraryId) ?? 0) - Date.now();
        timer = setTimeout(flush, Math.max(delay, cooldown));
      };
      const flush = () => {
        timer = undefined;
        if (!current() || (!fullScan && !paths.size)) return;
        if (this.isWatchSuppressed(libraryId)) return arm(0);
        invalidateFolderTreeCache(rootPath);
        const changedPaths = fullScan ? undefined : Array.from(paths);
        fullScan = false;
        paths.clear();
        void this.queueLibraryScan(libraryId, { changedPaths, beforeScan: () => {
          if (!current()) return false;
          if (!this.isWatchSuppressed(libraryId)) return true;
          // The writer started while we were waiting for a different scan.
          // Reconcile the whole library once the outermost writer finishes.
          fullScan = true;
          arm(0);
          return false;
        } }).catch(() => {});
      };
      const batch = {
        resume: () => { if (!timer && (fullScan || paths.size)) arm(0); },
        cancel: () => clearTimeout(timer),
      };
      this.watchBatches.set(libraryId, batch);
      const scheduleRescan = (file?: string) => {
        if (!current()) return;
        if (file && reserved?.(toPosixRel(path.relative(rootPath, path.resolve(rootPath, file))))) return;
        if (!file || paths.size >= 256) fullScan = true;
        else if (!fullScan) paths.add(path.resolve(rootPath, file));
        arm(debounceMs);
      };

      const onDirChange = () => {
        invalidateFolderTreeCache(rootPath);
        scheduleRescan();
      };

      if (process.platform === 'darwin') {
        // One recursive FSEvents subscription leaves individual originals free to eject.
        const watcher = fs.watch(rootPath, { recursive: true }, (_event, relative) => {
          if (relative?.split(path.sep).some(isIgnoredEntryName)) return;
          scheduleRescan(relative ?? undefined);
        });
        this.watchers.set(libraryId, watcher);
        watcher.on('error', err => {
          if (this.watchers.get(libraryId) !== watcher) return;
          this.watchers.delete(libraryId);
          void Promise.resolve().then(() => watcher.close()).catch(() => {});
          failed(err);
        });
        ready(watcher);
        return;
      }
      const watcher = watch(rootPath, {
        ignoreInitial: true,
        ignored: file => file !== rootPath && (isIgnoredEntryName(path.basename(file)) ||
          Boolean(reserved?.(toPosixRel(path.relative(rootPath, file))))),
        awaitWriteFinish: { stabilityThreshold: 1200, pollInterval: 250 },
      });
      watcher.on('add', scheduleRescan);
      watcher.on('change', scheduleRescan);
      watcher.on('unlink', onDirChange);
      watcher.on('addDir', onDirChange);
      watcher.on('unlinkDir', onDirChange);
      this.watchers.set(libraryId, watcher);
      watcher.on('ready', () => ready(watcher));
      watcher.on('error', err => {
        if (this.watchers.get(libraryId) !== watcher) return;
        this.watchers.delete(libraryId);
        void Promise.resolve().then(() => watcher.close()).catch(() => {});
        failed(err);
      });
    } catch (err) {
      failed(err);
    }
  }

  async unwatchLibrary(libraryId: number): Promise<void> {
    this.watchedRoots.delete(libraryId);
    this.watchRetryAt.delete(libraryId);
    this.watchRetryCount.delete(libraryId);
    this.inFlightScanAndWatch.delete(libraryId);
    if (this.watchWarnings.delete(libraryId)) this.emitProgress(true);
    if (this.watchedRoots.size === 0) {
      clearInterval(this.mountTimer);
      this.mountTimer = undefined;
    }
    await this.closeWatcher(libraryId);
  }

  private async closeWatcher(libraryId: number): Promise<void> {
    this.watchBatches.get(libraryId)?.cancel();
    this.watchBatches.delete(libraryId);
    const watcher = this.watchers.get(libraryId);
    if (watcher) {
      this.watchers.delete(libraryId);
      await Promise.resolve().then(() => watcher.close()).catch(() => {});
    }
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    this.unsubscribeSpace();
    this.deferredScans.clear();
    clearInterval(this.mountTimer);
    this.mountTimer = undefined;
    clearInterval(this.periodicScanTimer);
    this.periodicScanTimer = undefined;
    this.watchedRoots.clear();
    this.watchWarnings.clear();
    this.watchRetryAt.clear();
    this.watchRetryCount.clear();
    this.inFlightScanAndWatch.clear();
    this.pendingFullScans.clear();
    for (const batch of this.watchBatches.values()) batch.cancel();
    this.watchBatches.clear();
    await Promise.all(
      Array.from(this.watchers.values(), w => Promise.resolve().then(() => w.close()).catch(() => {})),
    );
    this.watchers.clear();
    await this.scanQueue;
    await this.thumbnailJob;
  }

  private async watchScope(libraryId: number, rootPath: string, paths: string[]): Promise<WatchScope | undefined> {
    const reserved = appStorageExclusion(rootPath, this.cfg);
    const realRoot = await fsPromises.realpath(rootPath);
    const elsewhere = this.db.prepare(`SELECT 1 FROM media WHERE library_id=? AND indexed_file_key=?
      AND rel_path<>? AND deleted_at IS NULL LIMIT 1`);
    const sameContent = this.db.prepare(`SELECT rel_path FROM media WHERE quick_hash=? AND file_size=?
      AND library_id=? AND rel_path<>? AND deleted_at IS NULL LIMIT 33`);
    const existing = this.db.prepare('SELECT indexed_file_key FROM media WHERE library_id=? AND rel_path=?');
    let scope: WatchScope | undefined;
    for (const file of paths) {
      const rel = toPosixRel(path.relative(rootPath, file));
      if (reserved?.(rel)) continue;
      const parts = rel.split('/');
      if (!rel || parts.some(isSubdirIgnored) || path.isAbsolute(rel)) return;
      const realFile = await fsPromises.realpath(file).catch(() => null);
      // Missing entries, directories, symlinks and moves need a complete reconciliation.
      if (!realFile || toPosixRel(path.relative(realRoot, realFile)) !== rel) return;
      const stat = await fsPromises.lstat(file).catch(() => null);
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
      const quick = await computeQuickHash(file, stat.size).catch(() => null);
      if (!quick) return;
      const matches = sameContent.all(quick, stat.size, libraryId, rel);
      if (matches.length > 32) return;
      for (const row of matches) {
        if (await isConfirmedAbsentAsync(rootPath, realRoot, String(row.rel_path))) return;
      }
    }
    return scope;
  }

  private async walkLibrary(rootPath: string, scope?: WatchScope): Promise<{
    byDir: Map<string, DiscoveredFile[]>;
    failedDirs: string[];
    legacyMoves: string[];
    rootFailed: boolean;
  }> {
    const byDir = new Map<string, DiscoveredFile[]>();
    const failedDirs: string[] = [];
    const legacyMoves: string[] = [];
    const journaled = this.db.prepare('SELECT 1 FROM folder_move_journal WHERE staging=?');
    const rootResolved = path.resolve(rootPath);
    const reserved = appStorageExclusion(rootPath, this.cfg);
    let rootFailed = false;

    // Share the same four directory slots across the whole tree. Recursive
    // per-directory pools otherwise multiply the number of outstanding stats.
    const dirs = [{ abs: scope ? path.join(rootResolved, scope.folder) : rootResolved, rel: scope?.folder ?? '' }];
    const walk = async (absDir: string, relDir: string) => {
      if (this.stopping || reserved?.(relDir)) return;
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
        if (this.stopping) return;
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
      if (this.stopping) return;
      if (fileDirents.length > 0) {
        const list = byDir.get(relDir) ?? [];
        await mapWithConcurrency(fileDirents, 16, async ({ name, classified }) => {
          if (this.stopping) return;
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

    while (dirs.length && !this.stopping) {
      await Promise.all(dirs.splice(-4).map(dir => walk(dir.abs, dir.rel)));
    }
    return { byDir, failedDirs, rootFailed, legacyMoves };
  }

  private standaloneMovie?: ReturnType<DatabaseSync['prepare']>;

  // The inbox and the scanner must both keep an independently curated movie.
  canAbsorbMovie(id: number): boolean {
    this.standaloneMovie ??= this.db.prepare(`SELECT 1 FROM media m WHERE m.id=? AND m.media_type='video'
      AND m.deleted_at IS NULL AND m.notes IS NULL AND NOT m.is_favorite AND NOT m.rating AND NOT m.is_organized
      AND NOT m.manual_location AND m.time_source!='manual' AND m.estimated_period IS NULL AND m.scan_date IS NULL
      AND NOT EXISTS (SELECT 1 FROM family_items WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM mobile_state WHERE item=m.id)
      AND NOT EXISTS (SELECT 1 FROM transfer_ingest_bindings WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM album_media WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM media_tags WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM albums WHERE cover_media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM folder_covers WHERE cover_media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM share_media WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM media_faces WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM media_ai_state WHERE media_id=m.id AND ocr_text IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM media p WHERE p.library_id=m.library_id AND p.live_photo_rel_path=m.rel_path)`);
    return Boolean(this.standaloneMovie.get(id));
  }

  private async pairLivePhotos(
    filesInDir: DiscoveredFile[],
    existingMap: Map<string, ExistingMediaSummary>,
    pendingPairs: PendingLivePair[],
  ): Promise<PairedDiscoveredFile[]> {
    const byStem = new Map<string, DiscoveredFile[]>();
    for (const f of filesInDir) {
      const list = byStem.get(f.stemLower) ?? [];
      list.push(f);
      byStem.set(f.stemLower, list);
    }

    const candidates: Array<{
      photo: DiscoveredFile;
      mov: DiscoveredFile;
      independentMovie: ExistingMediaSummary | undefined;
      known: string | null;
      negCacheKey: string;
    }> = [];

    for (const group of byStem.values()) {
      if (group.length < 2) continue;
      const pair = livePairCandidates(group, photo => existingMap.get(photo.relPath)?.livePhotoRelPath);
      if (!pair) continue;
      const { photo, mov } = pair;
      const prev = existingMap.get(photo.relPath);
      if (prev?.liveSplit) continue;
      const independentMovie = prev?.livePhotoRelPath !== mov.relPath ? existingMap.get(mov.relPath) : undefined;
      if (independentMovie && !this.canAbsorbMovie(independentMovie.id)) continue;
      const photoKeyMatches =
        prev?.fileKey === `${photo.stat.dev}:${photo.stat.ino}` ||
        (fileKeyIno(prev?.fileKey) === String(photo.stat.ino) && prev?.fileSize === Number(photo.stat.size));
      const known = prev?.livePhotoRelPath === mov.relPath && prev.livePhotoSize === Number(mov.stat.size) &&
        prev.mtimeMs === Math.round(fileMtimeMs(photo.stat)) && photoKeyMatches &&
        prev.motionRevision === fileRevision(mov.stat) && prev.motionMtime === fileMtimeMs(mov.stat) ? prev.motionHash : null;
      const negCacheKey = `${photo.absPath}\0${fileRevision(photo.stat)}\0${fileRevision(mov.stat)}`;
      if (!known && this.nonLivePairCache.has(negCacheKey)) continue;
      candidates.push({ photo, mov, independentMovie, known, negCacheKey });
    }

    const probed = await mapWithConcurrency(candidates, Math.min(4, this.cfg.scanConcurrency), async (c) => {
      if (this.stopping) return null;
      if (!c.known) {
        const isPair = await isLikelyLivePhotoPair(c.photo.absPath, c.mov.absPath);
        if (!isPair) {
          this.nonLivePairCache.add(c.negCacheKey);
          if (this.nonLivePairCache.size > 20_000) {
            const oldest = this.nonLivePairCache.values().next().value;
            if (oldest !== undefined) this.nonLivePairCache.delete(oldest);
          }
          return null;
        }
      }
      let motionHash = c.known;
      if (!motionHash) {
        const identity = await fileIdentity(c.mov.absPath).catch(() => null);
        if (!identity || fileRevision(identity.stat) !== fileRevision(c.mov.stat)) return null;
        motionHash = identity.hash;
      }
      return { ...c, motionHash };
    });

    const result: PairedDiscoveredFile[] = [];
    const consumedVideos = new Set<string>();
    for (const matched of probed) {
      if (!matched) continue;
      if (matched.independentMovie) {
        pendingPairs.push({ photo: matched.photo, movie: matched.mov, movieId: matched.independentMovie.id, motionHash: matched.motionHash });
        continue;
      }
      consumedVideos.add(matched.mov.relPath);
      result.push({
        ...matched.photo,
        livePhotoRelPath: matched.mov.relPath,
        livePhotoSize: Number(matched.mov.stat.size),
        motionHash: matched.motionHash,
        motionMtime: fileMtimeMs(matched.mov.stat),
        motionRevision: fileRevision(matched.mov.stat),
      });
    }

    const pairedRelPaths = new Set(result.map((r) => r.relPath));
    for (const f of filesInDir) {
      if (pairedRelPaths.has(f.relPath) || consumedVideos.has(f.relPath)) {
        continue;
      }
      result.push({
        ...f,
        livePhotoRelPath: null,
        livePhotoSize: null,
      });
    }

    return result;
  }

  private async runLibraryScan(
    libraryId: number,
    opts?: ScanOptions,
  ): Promise<void> {
    await this.initializeStoragePolicy();
    await recoverFolderMoves(this.db, libraryId);
    const lib = this.db
      .prepare('SELECT id, name, root_path FROM libraries WHERE id = ?')
      .get(libraryId) as
      | { id: number | bigint; name: string; root_path: string }
      | undefined;
    if (!lib) return;

    const rootPath = lib.root_path;
    if (!fs.existsSync(rootPath)) {
      console.warn(`[scanner] Root path missing/unmounted, skipping: ${rootPath}`);
      return;
    }

    const identity = rootIdentity(rootPath);
    if (!identity) return;
    const stillMounted = () => {
      if (diskSpace(this.cfg).blocked) {
        this.deferredScans.add(libraryId);
        this.state = { ...this.state, status: 'idle', currentFile: null, message: DISK_MESSAGE };
        this.emitProgress(true);
        return false;
      }
      if (rootAvailable(rootPath, identity)) return true;
      this.state = { ...this.state, status: 'idle', currentFile: null, message: '扫描期间磁盘已断开，已停止更新索引' };
      this.emitProgress(true);
      return false;
    };
    const known = this.db.prepare('SELECT root_identity FROM libraries WHERE id = ?').get(libraryId);
    const catalogued = Boolean(
      this.db.prepare('SELECT 1 FROM media WHERE library_id = ? AND missing_since IS NULL LIMIT 1').get(libraryId),
    );
    const reconnect = Boolean(known?.root_identity ? known.root_identity !== identity : catalogued);
    if (reconnect) {
      const previousVolume = String(known?.root_identity).split(':')[0];
      if (/^(uuid|serial|fsid)-/.test(previousVolume) && previousVolume !== identity.split(':')[0]) {
        this.state = { ...this.state, status: 'idle', message: '挂载的磁盘与登记的图库不同，已保留原有索引' };
        this.emitProgress(true);
        return;
      }
      // A reconnect may assign a new device number. Sample across active rows first,
      // falling back to non-missing trashed rows when an entire library is in the Recycle Bin.
      const sampleFrom = (filterSql: string): Array<Record<string, unknown>> => {
        const total = toNumber(
          (this.db.prepare(`SELECT COUNT(*) AS cnt FROM media WHERE library_id = ? AND ${filterSql}`).get(libraryId) as { cnt: number | bigint }).cnt,
        );
        if (total === 0) return [];
        if (total <= 32) {
          return this.db
            .prepare(`SELECT rel_path, file_size, quick_hash FROM media WHERE library_id = ? AND ${filterSql} ORDER BY id LIMIT 32`)
            .all(libraryId) as Array<Record<string, unknown>>;
        }
        const atOffset = this.db.prepare(
          `SELECT rel_path, file_size, quick_hash FROM media WHERE library_id = ? AND ${filterSql} ORDER BY id LIMIT 1 OFFSET ?`,
        );
        const rows: Array<Record<string, unknown>> = [];
        for (let i = 0; i < 32; i++) {
          const offset = Math.floor((i * (total - 1)) / 31);
          const row = atOffset.get(libraryId, offset) as Record<string, unknown> | undefined;
          if (row) rows.push(row);
        }
        return rows;
      };
      let samples = sampleFrom('quick_hash IS NOT NULL AND deleted_at IS NULL AND missing_since IS NULL');
      if (samples.length === 0) {
        samples = sampleFrom('quick_hash IS NOT NULL AND deleted_at IS NOT NULL AND missing_since IS NULL');
      }
      let matches = 0, conflicts = 0;
      const signatures = new Set<string>();
      for (const row of samples) {
        let file: string;
        try {
          file = resolveSafeMediaPath(rootPath, String(row.rel_path));
        } catch {
          conflicts++;
          continue;
        }
        const stat = await fsPromises.lstat(file).catch(() => null);
        if (!stat) continue;
        if (!stat.isFile() || stat.size !== row.file_size ||
            await computeQuickHash(file, stat.size).catch(() => null) !== row.quick_hash) {
          conflicts++;
          continue;
        }
        signatures.add(String(row.quick_hash));
        matches++;
      }
      const sameInode = String(known?.root_identity).split(':')[1] === identity.split(':')[1];
      // A single shared file cannot vouch for a replacement disk. Tolerate
      // edits only when several distinct signatures and the root still agree.
      const strongMatch = sameInode && signatures.size >= 2 && matches * 3 >= samples.length * 2;
      if ((conflicts > 0 && !strongMatch) ||
          (catalogued && (matches === 0 || (!sameInode && matches < Math.ceil(samples.length / 2))))) {
        this.state = { ...this.state, status: 'idle', message: '当前挂载目录与登记时不同，已保留原有索引，请重新连接原图库' };
        this.emitProgress(true);
        return;
      }
    }

    invalidateFolderTreeCache(rootPath);

    const privacyRulesSnapshot = listFolderPrivacyRules(this.db);
    const missingProtectedRules = privacyRulesSnapshot.filter(rule => {
      if (rule.libraryId !== libraryId || (!rule.isLocked && !rule.isExcluded) || !rule.folderPath) return false;
      try { return !fs.lstatSync(path.join(rootPath, rule.folderPath)).isDirectory(); }
      catch { return true; }
    });
    if (missingProtectedRules.length) {
      const folders = this.db.prepare('SELECT DISTINCT folder_path FROM media WHERE library_id = ?').all(libraryId);
      if (folders.some(row => missingProtectedRules.some(rule => isPathCoveredByRule(libraryId, String(row.folder_path ?? ''), rule)))) {
        this.state = { ...this.state, status: 'idle', libraryId, libraryName: lib.name, currentFile: null,
          message: '受保护文件夹不在原位置，已暂停索引以保留隐私规则；请先核对并恢复文件夹位置' };
        this.emitProgress(true);
        return;
      }
    }
    const scope = !reconnect && !opts?.forcePrune && opts?.changedPaths?.length
      ? await this.watchScope(libraryId, rootPath, opts.changedPaths) : undefined;
    if (scope && !scope.stems.size) return;
    this.state = {
      status: 'scanning',
      libraryId,
      libraryName: lib.name,
      scannedFiles: 0,
      newFiles: 0,
      updatedFiles: 0,
      removedFiles: 0,
      relocatedFiles: 0,
      thumbnailsDone: 0,
      thumbnailsTotal: 0,
      currentFile: null,
    };
    this.emitProgress(true);

    // Only an observed addition/change can take the scoped path. The disk walk includes
    // all siblings with the same stem so Live Photo pairing can reuse its catalog history.
    const scopedWalk = scope ? await this.walkLibrary(rootPath, scope) : undefined;
    const scopedFiles = scope && scopedWalk ? (scopedWalk.byDir.get(scope.folder) ?? []).map(file => file.relPath) : undefined;
    const existingRows = this.db
      .prepare(
        `
        SELECT id, rel_path, folder_path, filename, file_size, media.mtime_ms, indexed_file_key, indexed_file_revision, created_at, live_split, legacy_date_check,
               quick_hash, full_hash, live_photo_rel_path, live_photo_size, deleted_at, missing_since, updated_at,
               lf.motion_hash, lf.mtime_ms AS motion_mtime, lf.file_revision AS motion_revision,
               CASE WHEN full_hash IS NULL AND file_size > ${COMPLETE_QUICK_HASH_MAX_BYTES}
                 THEN EXISTS(SELECT 1 FROM media_faces WHERE media_id=media.id) END AS needs_face_hash
        FROM media LEFT JOIN live_fingerprints lf ON lf.media_id=media.id
        WHERE library_id = ? ${scopedFiles ? 'AND rel_path IN (SELECT value FROM json_each(?))' : ''}
        `,
      )
      .iterate(...(scopedFiles ? [libraryId, JSON.stringify(scopedFiles)] : [libraryId])) as Iterable<{
      id: number | bigint;
      rel_path: string;
      folder_path: string;
      filename: string;
      file_size: number | bigint;
      mtime_ms: number | bigint;
      quick_hash: string | null;
      full_hash: string | null;
      needs_face_hash: number | null;
      live_photo_rel_path: string | null;
      live_photo_size: number | bigint | null;
      deleted_at: string | null;
      missing_since: string | null;
      updated_at: string;
      motion_hash: string | null;
      motion_mtime: number | null;
      motion_revision: string | null;
      indexed_file_key: string | null;
      indexed_file_revision: string | null;
      created_at: string;
      live_split: number;
      legacy_date_check: number;
    }>;

    const existingMap = new Map<string, ExistingMediaSummary>();
    const previouslyMissing: ExistingMediaSummary[] = [];
    const needsFaceHash = new Set<number>();

    for (const r of existingRows) {
      const row: ExistingMediaSummary = {
        id: toNumber(r.id),
        relPath: r.rel_path,
        folderPath: r.folder_path,
        filename: r.filename,
        fileSize: toNumber(r.file_size),
        mtimeMs: toNumber(r.mtime_ms),
        quickHash: r.quick_hash,
        fullHash: r.full_hash,
        fileKey: r.indexed_file_key,
        fileRevision: r.indexed_file_revision,
        createdAt: r.created_at,
        liveSplit: Boolean(r.live_split),
        legacyDateCheck: Boolean(r.legacy_date_check),
        motionHash: r.motion_hash,
        motionMtime: r.motion_mtime,
        motionRevision: r.motion_revision,
        livePhotoRelPath: r.live_photo_rel_path,
        livePhotoSize:
          r.live_photo_size === null ? null : toNumber(r.live_photo_size),
        deletedAt: r.deleted_at,
        missingSince: r.missing_since,
        updatedAt: r.updated_at,
      };
      if (r.needs_face_hash) needsFaceHash.add(row.id);
      if (row.missingSince !== null) previouslyMissing.push(row);
      existingMap.set(row.relPath, row);
    }

    const { byDir, failedDirs, rootFailed, legacyMoves } = scopedWalk ?? await this.walkLibrary(rootPath);
    if (this.stopping || !stillMounted()) return;
    if (rootFailed) {
      console.warn(
        `[scanner] Root directory read failed (offline/permission), aborting scan safely: ${rootPath}`,
      );
      this.state = {
        ...this.state,
        status: 'idle',
        currentFile: null,
        message: '图库目录无法读取（磁盘可能未挂载或无权限），已跳过更新以保护数据',
      };
      this.emitProgress(true);
      return;
    }

    const isInsideFailedDir = (folderPath: string): boolean => {
      if (failedDirs.length === 0) return false;
      return failedDirs.some(
        (fd) => folderPath === fd || folderPath.startsWith(`${fd}/`),
      );
    };

    // Older copies can have the destination's current revision but the source's
    // stale hash and dimensions. Repair these without invalidating named faces.
    const repairIndex = opts?.verifyIndex ? this.db.prepare(`
      UPDATE media SET quick_hash=?, full_hash=NULL, width=COALESCE(?,width),
        height=COALESCE(?,height), orientation=COALESCE(?,orientation), updated_at=?
      WHERE id=? AND library_id=? AND rel_path=? AND indexed_file_revision=?
        AND updated_at=? AND deleted_at IS NULL`) : null;
    const legacyDates: Array<{ id: number; file: DiscoveredFile }> = [];
    const seenRelPaths = new Set<string>();
    const changedMotions: PairedDiscoveredFile[] = [];
    const pendingUpserts: Array<{
      existingId: number | null;
      file: PairedDiscoveredFile;
    }> = [];

    const trashProof = this.db.prepare('SELECT primary_hash,motion_hash,primary_stamp,motion_stamp FROM trash_fingerprints WHERE media_id=?');
    const pendingPairs: PendingLivePair[] = [];
    const updateExistingMetaStmt = this.db.prepare(
      `UPDATE media SET indexed_file_key=?, indexed_file_revision=?, mtime_ms=?, live_photo_rel_path=?, live_photo_size=?,
        full_hash=COALESCE(full_hash,?), updated_at=? WHERE id=? AND library_id=? AND rel_path=? AND updated_at=? AND deleted_at IS NULL`,
    );
    const hasMobile = this.db.prepare('SELECT 1 FROM mobile_state WHERE item=? LIMIT 1');
    const rememberFaceHash = this.db.prepare(`UPDATE media SET full_hash=? WHERE id=? AND full_hash IS NULL
      AND indexed_file_revision=? AND deleted_at IS NULL`);
    const bindMobile = mobileMoveBinder(this.db);
    const refreshMotion = this.db.prepare('UPDATE live_fingerprints SET file_revision=?, mtime_ms=? WHERE media_id=? AND motion_hash=?');
    const deleteLiveFpStmt = this.db.prepare('DELETE FROM live_fingerprints WHERE media_id=?');
    const pendingMetaUpdates: Array<{
      fileKey: string;
      revision: string;
      mtimeMs: number;
      livePhotoRelPath: string | null;
      livePhotoSize: number | null;
      id: number;
      relPath: string;
      prevUpdatedAt: string;
      clearLiveFp: boolean;
      mobileHash: string | null;
      motionHash?: string;
      motionRevision?: string;
      motionMtime?: number;
    }> = [];
    const flushMetaUpdates = () => {
      if (pendingMetaUpdates.length === 0 || !stillMounted()) return;
      const nowIso = new Date().toISOString();
      withTransaction(this.db, () => {
        for (const u of pendingMetaUpdates) {
          const restoreMobile = bindMobile(u.id,u.mobileHash,u.motionHash);
          const res = updateExistingMetaStmt.run(
            u.fileKey,
            u.revision,
            u.mtimeMs,
            u.livePhotoRelPath,
            u.livePhotoSize,
            u.mobileHash,
            nowIso,
            u.id,
            libraryId,
            u.relPath,
            u.prevUpdatedAt,
          );
          if (!res.changes) continue;
          if (u.clearLiveFp) deleteLiveFpStmt.run(u.id);
          if (restoreMobile && u.motionHash && u.motionRevision && u.motionMtime !== undefined) {
            refreshMotion.run(u.motionRevision,u.motionMtime,u.id,u.motionHash);
          }
          restoreMobile?.();
        }
      });
      this.state.updatedFiles += pendingMetaUpdates.length;
      pendingMetaUpdates.length = 0;
    };
    for (const filesInDir of byDir.values()) {
      const paired = await this.pairLivePhotos(filesInDir, existingMap, pendingPairs);
      const independentMovies = new Set(paired.filter(file => file.classified.mediaType === 'video').map(file => file.relPath));
      for (const f of paired) {
        seenRelPaths.add(f.relPath);
        this.state.scannedFiles++;
        this.state.currentFile = f.filename;
        this.currentFileContext = { libraryId, folderPath: f.folderPath };

        const mtimeMs = Math.round(fileMtimeMs(f.stat));
        const prev = existingMap.get(f.relPath);
        if (prev?.deletedAt) {
          const saved = trashProof.get(prev.id);
          // A pending deletion belongs to the bytes selected by the user, never to a pathname.
          // Leave unverifiable and missing companions frozen for a later retry.
          let replaced = false;
          try {
            const expected = saved?.primary_hash ?? prev.fullHash;
            replaced = expected ? !await matchesTrashHash(this.db, prev.id, 'primary', f.absPath, String(expected), saved?.primary_stamp, opts?.forcePrune)
              : prev.fileSize !== Number(f.stat.size) || Boolean(prev.quickHash && await computeQuickHash(f.absPath, Number(f.stat.size)) !== prev.quickHash);
            if (!replaced && f.livePhotoRelPath) {
              const motion = saved?.motion_hash ?? prev.motionHash;
              replaced = !prev.livePhotoRelPath || Boolean(motion &&
                !await matchesTrashHash(this.db, prev.id, 'motion', resolveSafeMediaPath(rootPath, f.livePhotoRelPath),
                  String(motion), saved?.motion_stamp, opts?.forcePrune));
            }
          } catch { continue; }
          if (replaced && stillMounted() && detachTrashedRecord(this.db, prev.id, f.relPath)) {
            pendingUpserts.push({ existingId: null, file: f });
            if (f.motionHash) changedMotions.push(f);
          }
          continue;
        }
        if (f.motionHash && (f.motionHash !== prev?.motionHash || f.motionMtime !== prev?.motionMtime ||
            f.motionRevision !== prev?.motionRevision)) changedMotions.push(f);
        if (prev) {
          if (prev.fileSize === Number(f.stat.size)) {
            const fileKey = `${f.stat.dev}:${f.stat.ino}`;
            const revision = fileRevision(f.stat);
            const originalIndexTime = Date.parse(prev.createdAt);
            let samePrimary = prev.fileRevision !== null
              ? prev.fileRevision === revision
              : prev.mtimeMs === mtimeMs && prev.fileKey === fileKey &&
                Number(f.stat.ctimeMs) <= originalIndexTime;
            const devOnlyChanged =
              !samePrimary &&
              prev.fileRevision !== null &&
              fileRevisionIgnoringDev(prev.fileRevision) === fileRevisionIgnoringDev(revision);
            const refreshMobile = prev.fileRevision !== null &&
              (prev.fileRevision !== revision || (!!f.motionRevision && f.motionRevision !== prev.motionRevision)) &&
              Boolean(hasMobile.get(prev.id));
            let mobileHash: string | null = null;
            if (devOnlyChanged && !(prev.fullHash && refreshMobile)) {
              samePrimary = prev.quickHash
                ? (await computeQuickHash(f.absPath, prev.fileSize).catch(() => null)) === prev.quickHash
                : true;
            } else if (!samePrimary && prev.fullHash) {
              const identity = await fileIdentity(f.absPath).catch(() => null);
              samePrimary = identity !== null && fileRevision(identity.stat) === revision &&
                identity.hash === prev.fullHash;
            } else if (
              !samePrimary &&
              prev.quickHash &&
              (Number(f.stat.size) <= COMPLETE_QUICK_HASH_MAX_BYTES || (reconnect && prev.mtimeMs === mtimeMs))
            ) {
              samePrimary = await computeQuickHash(f.absPath, Number(f.stat.size)).catch(() => null) === prev.quickHash;
            }
            // An unchanged indexed file or a verified remount may acquire a
            // new device number. A sampled hash by itself is insufficient to
            // carry an adjustment onto a different large file.
            if (samePrimary && refreshMobile && (prev.livePhotoRelPath === null
              ? !f.livePhotoRelPath : !!f.motionHash && prev.motionHash === f.motionHash)) {
              if (prev.fullHash) mobileHash = prev.fullHash;
              else if (prev.fileRevision === revision || (prev.quickHash && (devOnlyChanged || prev.fileSize <= COMPLETE_QUICK_HASH_MAX_BYTES))) {
                const verified = await fileIdentity(f.absPath).catch(() => null);
                if (verified && fileRevision(verified.stat) === revision) mobileHash = verified.hash;
              }
            }
            if (samePrimary && prev.fileRevision !== revision) {
              const current = await fsPromises.lstat(f.absPath, { bigint: true }).catch(() => null);
              if (!current?.isFile() || fileRevision(current) !== revision) continue;
            }
            if (samePrimary) {
              // Upgrade old face annotations once, while the indexed bytes are still verifiable.
              if (prev.fileRevision === revision && needsFaceHash.has(prev.id)) {
                const verified = await fileIdentity(f.absPath).catch(() => null);
                if (verified && fileRevision(verified.stat) === revision && stillMounted()) {
                  rememberFaceHash.run(verified.hash, prev.id, revision);
                }
              }
              if (repairIndex && prev.fileRevision === revision) {
                const actual = await computeQuickHash(f.absPath, prev.fileSize).catch(() => null);
                if (actual && actual !== prev.quickHash) {
                  const meta = await extractMediaMetadata(f.absPath, f.classified.ext, f.classified.mediaType, f.stat).catch(() => null);
                  const current = await fsPromises.lstat(f.absPath, { bigint: true }).catch(() => null);
                  if (!meta || !current?.isFile() || fileRevision(current) !== revision || !stillMounted()) continue;
                  const now = new Date().toISOString();
                  if (repairIndex.run(actual, meta.width, meta.height, meta.orientation, now,
                      prev.id, libraryId, f.relPath, revision, prev.updatedAt).changes) {
                    prev.updatedAt = now;
                    this.state.updatedFiles++;
                  }
                }
              }
              // Keep the relationship during a partial scan. Only confirmed cleanup can drop an absent motion file.
              if (!prev.liveSplit && prev.livePhotoRelPath && !f.livePhotoRelPath && !independentMovies.has(prev.livePhotoRelPath) && (!opts?.forcePrune || reconnect || failedDirs.length)) {
                f.livePhotoRelPath = prev.livePhotoRelPath;
                f.livePhotoSize = prev.livePhotoSize;
              }
              if (prev.legacyDateCheck) legacyDates.push({ id: prev.id, file: f });
              if (mobileHash || prev.fileRevision !== revision || prev.fileKey !== fileKey || prev.livePhotoRelPath !== f.livePhotoRelPath || prev.livePhotoSize !== f.livePhotoSize || prev.mtimeMs !== mtimeMs) {
                pendingMetaUpdates.push({
                  mobileHash,
                  motionHash:f.motionHash,
                  motionRevision:f.motionRevision,
                  motionMtime:f.motionMtime,
                  fileKey,
                  revision,
                  mtimeMs,
                  livePhotoRelPath: f.livePhotoRelPath,
                  livePhotoSize: f.livePhotoSize,
                  id: prev.id,
                  relPath: f.relPath,
                  prevUpdatedAt: prev.updatedAt,
                  clearLiveFp: !f.livePhotoRelPath,
                });
                if (pendingMetaUpdates.length >= 200) {
                  flushMetaUpdates();
                }
              }
              continue;
            }
          }
        }

        pendingUpserts.push({
          existingId: prev ? prev.id : null,
          file: f,
        });
      }
      this.emitProgress(false);
    }

    flushMetaUpdates();
    if (!stillMounted()) return;
    if (legacyDates.length) {
      const fixDate = this.db.prepare(`UPDATE media SET taken_at=?, taken_at_ts=?, month_bucket=?, day_bucket=?,
        time_source='exif', legacy_date_check=0, updated_at=? WHERE id=? AND rel_path=? AND deleted_at IS NULL
        AND time_source IN ('mtime','filename') AND legacy_date_check=1`);
      const checked = this.db.prepare('UPDATE media SET legacy_date_check=0 WHERE id=? AND rel_path=?');
      await mapWithConcurrency(legacyDates, Math.min(4, this.cfg.scanConcurrency), async ({ id, file }) => {
        try {
          const date = await readPhotoDateForMigration(file.absPath);
          const current = await fsPromises.lstat(file.absPath, { bigint: true });
          if (!current.isFile() || fileRevision(current) !== fileRevision(file.stat) || !stillMounted()) return;
          if (date) {
            if (fixDate.run(date.takenAt, date.takenAtTs, date.monthBucket, date.dayBucket,
              new Date().toISOString(), id, file.relPath).changes) this.state.updatedFiles++;
          } else checked.run(id, file.relPath);
        } catch {
          // Keep the migration pending until the file and its metadata can be read.
        }
      });
    }
    if (known?.root_identity !== identity && (seenRelPaths.size || existingMap.size === 0)) {
      this.db.prepare('UPDATE libraries SET root_identity = ? WHERE id = ?').run(identity, libraryId);
    }
    const changedIds = new Set(pendingUpserts.map(item => item.existingId));
    if (previouslyMissing.length > 0) {
      const clear = this.db.prepare(`UPDATE media SET missing_since = NULL
        WHERE id = ? AND library_id = ? AND rel_path = ? AND missing_since = ?`);
      withTransaction(this.db, () => {
        for (const row of previouslyMissing) {
          if (!changedIds.has(row.id) && seenRelPaths.has(row.relPath)) clear.run(row.id, libraryId, row.relPath, row.missingSince);
        }
      });
    }

    // Identify missing rows on disk (excluding unreadable subdirectories)
    const missingById = new Map<number, ExistingMediaSummary>();
    const missingBySignature = new Map<string, ExistingMediaSummary[]>();

    const existingRowsById = new Map([...existingMap.values()].map(row => [row.id, row]));
    if (fs.existsSync(rootPath)) {
      for (const [relPath, row] of existingMap.entries()) {
        const present = seenRelPaths.has(relPath);
        if ((present && !changedIds.has(row.id)) || isInsideFailedDir(row.folderPath)) continue;
        if (!present) missingById.set(row.id, row);
        if (row.quickHash && !row.deletedAt) {
          const sig = `${row.fileSize}:${row.quickHash}`;
          const list = missingBySignature.get(sig) ?? [];
          list.push(row);
          missingBySignature.set(sig, list);
        }
      }
    }

    // Rebind files moved/renamed externally in Finder/Explorer so ratings, favorites, tags, albums & cached thumbnails survive!
    const needFullExtract: Array<{
      existingId: number | null;
      file: PairedDiscoveredFile;
      precomputedQuickHash?: string | null;
    }> = [];

    const relocateStmt = this.db.prepare(`
      UPDATE media
      SET missing_since = NULL, rel_path = ?, folder_path = ?, filename = ?, ext = ?, media_type = ?, mime_type = ?, mtime_ms = ?,
          live_photo_rel_path = ?, live_photo_size = ?, is_screenshot = ?, updated_at = ?, full_hash = ?, indexed_file_key = ?, indexed_file_revision = ?
      WHERE id = ?
    `);

    if (missingBySignature.size > 0) {
      const incoming = await mapWithConcurrency(pendingUpserts, Math.min(8, this.cfg.scanConcurrency * 2),
        async item => ({ ...item, precomputedQuickHash: await computeQuickHash(item.file.absPath, Number(item.file.stat.size)).catch(() => null) }));
      const incomingCounts = new Map<string, number>();
      for (const { precomputedQuickHash: hash } of incoming) {
        if (hash) incomingCounts.set(hash, (incomingCounts.get(hash) ?? 0) + 1);
      }
      const incomingFileKeys = new Map<string, number>();
      for (const { file } of incoming) {
        const key = `${file.stat.dev}:${file.stat.ino}`;
        incomingFileKeys.set(key, (incomingFileKeys.get(key) ?? 0) + 1);
      }
      const moveCandidates: Array<{ previous: ExistingMediaSummary; file: PairedDiscoveredFile; existingId: number | null }> = [];
      for (const { existingId, file, precomputedQuickHash: quick } of incoming) {
        if (!quick) continue;
        const candidates = missingBySignature.get(`${Number(file.stat.size)}:${quick}`);
        if (!candidates?.length) continue;
        const key = `${file.stat.dev}:${file.stat.ino}`;
        const byInode = file.stat.ino && incomingFileKeys.get(key) === 1
          ? candidates.filter(candidate => candidate.fileKey === key) : [];
        const previous = byInode.length === 1 ? byInode[0]
          : candidates.length === 1 && incomingCounts.get(quick) === 1 ? candidates[0] : null;
        if (!previous) continue;
        if (previous.id === existingId || previous.livePhotoSize !== file.livePhotoSize ||
            (previous.livePhotoRelPath && previous.motionHash !== file.motionHash)) continue;
        const sameFile = file.stat.ino !== 0n && previous.fileKey === `${file.stat.dev}:${file.stat.ino}`;
        // When a path was reused, require stronger evidence than two sampled blocks.
        if (!sameFile && !previous.fullHash && Number(file.stat.size) > COMPLETE_QUICK_HASH_MAX_BYTES) continue;
        moveCandidates.push({ previous, file, existingId });
      }
      const verifiedMoves = await mapWithConcurrency(
        moveCandidates,
        Math.min(6, this.cfg.scanConcurrency),
        async ({ previous, file, existingId }) => {
          if (this.stopping) return null;
          const identity = await fileIdentity(file.absPath).catch(() => null);
          if (!identity || (previous.fullHash && previous.fullHash !== identity.hash) ||
              fileRevision(identity.stat) !== fileRevision(file.stat)) return null;
          return { id: previous.id, file, occupant: existingId, hash: identity.hash };
        },
      );
      if (this.stopping) return;
      const moves = new Map<number, { file: PairedDiscoveredFile; occupant: number | null; hash: string }>();
      const deferredDestinations = new Set<string>();
      for (const vm of verifiedMoves) {
        if (vm) moves.set(vm.id, { file: vm.file, occupant: vm.occupant, hash: vm.hash });
      }
      if (moves.size) {
        if (!stillMounted()) return;
        const currentRules = listFolderPrivacyRules(this.db);
        const wouldLosePrivacy = [...moves].some(([id, move]) => {
          const previous = existingRowsById.get(id)!;
          return currentRules.some(rule => (rule.isLocked || rule.isExcluded) &&
            isPathCoveredByRule(libraryId, previous.folderPath, rule) &&
            !isPathCoveredByRule(libraryId, move.file.folderPath, rule));
        });
        if (wouldLosePrivacy) {
          this.state = { ...this.state, status: 'idle', currentFile: null,
            message: '检测到受保护照片被移至隐私规则之外，已暂停索引；请先核对并恢复原位置' };
          this.emitProgress(true);
          return;
        }
        // Verify moved files asynchronously outside SQLite's BEGIN IMMEDIATE transaction so NAS stat latency never blocks DB writes.
        const moveEntries = [...moves.entries()];
        const moveStats = await mapWithConcurrency(moveEntries, 16, async ([id, entry]) => {
          const st = await fsPromises.lstat(entry.file.absPath, { bigint: true }).catch(() => null);
          if (entry.file.livePhotoRelPath) {
            const movie = resolveSafeMediaPath(rootPath,entry.file.livePhotoRelPath);
            const live = await fsPromises.lstat(movie,{bigint:true}).catch(() => null);
            if (!live?.isFile() || fileRevision(live) !== entry.file.motionRevision) return null;
          }
          return st?.isFile() && fileRevision(st) === fileRevision(entry.file.stat) ? id : null;
        });
        const intactIds = new Set(moveStats.filter((id): id is number => id !== null));
        // Curation writes also advance updated_at. Compare the file identity
        // instead, so an edit to notes, stars or favorites survives a rename.
        const sourceUnchanged = this.db.prepare(`SELECT 1 FROM media m
          LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
          WHERE m.id=? AND m.library_id=? AND m.rel_path=? AND m.deleted_at IS NULL
            AND m.indexed_file_key IS ? AND m.indexed_file_revision IS ?
            AND m.file_size=? AND m.mtime_ms=? AND m.quick_hash IS ?
            AND (m.full_hash IS ? OR m.full_hash=?) AND m.live_split=?
            AND m.live_photo_rel_path IS ? AND m.live_photo_size IS ?
            AND lf.motion_hash IS ? AND lf.file_revision IS ?`);
        const owner = this.db.prepare('SELECT id FROM media WHERE library_id=? AND rel_path=?');
        const displaced = new Set<number>();
        for (const [id, move] of moveEntries) {
          const previous = existingRowsById.get(id)!;
          const current = owner.get(libraryId, move.file.relPath);
          if (!intactIds.has(id) || !sourceUnchanged.get(id, libraryId, previous.relPath,
            previous.fileKey,previous.fileRevision,previous.fileSize,previous.mtimeMs,previous.quickHash,
            previous.fullHash,move.hash,Number(previous.liveSplit),previous.livePhotoRelPath,previous.livePhotoSize,
            previous.motionHash,previous.motionRevision)
            || (current ? toNumber(current.id) : null) !== move.occupant) moves.delete(id);
        }
        // A verified incoming file must never inherit the previous path owner's curation.
        // Only park an unchanged owner with no destination. A failed move in a swap or
        // a concurrent reindex must defer the whole chain instead.
        const moving = new Set(moveEntries.map(([id]) => id));
        for (const { occupant } of moves.values()) {
          if (occupant === null || moving.has(occupant)) continue;
          const old = existingRowsById.get(occupant)!;
          if (sourceUnchanged.get(occupant, libraryId, old.relPath, old.fileKey, old.fileRevision,
            old.fileSize, old.mtimeMs, old.quickHash, old.fullHash, old.fullHash, Number(old.liveSplit),
            old.livePhotoRelPath, old.livePhotoSize, old.motionHash, old.motionRevision)) displaced.add(occupant);
        }
        let pruned;
        do {
          pruned = false;
          for (const [id, move] of moves) {
            if (move.occupant !== null && !moves.has(move.occupant) && !displaced.has(move.occupant)) {
              moves.delete(id);
              pruned = true;
            }
          }
        } while (pruned);
        for (const [id, move] of moveEntries) {
          if (moves.has(id)) continue;
          // An identity changed after discovery. Do not insert a second row
          // or mark the source missing while waiting for the next disk walk.
          deferredDestinations.add(move.file.relPath);
          deferredDestinations.add(existingRowsById.get(id)!.relPath);
          missingById.delete(id);
        }
        if (moves.size) {
          const nowIso = new Date().toISOString();
          withTransaction(this.db, () => {
            const setMotion = this.db.prepare('INSERT OR REPLACE INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision) VALUES(?,?,?,?)');
            const stage = this.db.prepare('UPDATE media SET rel_path=? WHERE id=? AND library_id=? AND rel_path=? AND deleted_at IS NULL');
            const park = this.db.prepare(`UPDATE media SET rel_path=?, missing_since=COALESCE(missing_since,?), updated_at=?,
              live_photo_rel_path=CASE WHEN live_photo_rel_path IS NOT NULL THEN ? END
              WHERE id=? AND library_id=? AND rel_path=? AND deleted_at IS NULL`);
            for (const id of displaced) {
              const old = existingRowsById.get(id)!;
              const key = `.lumina-detached/missing-${id}`;
              if (park.run(key, nowIso, nowIso, key + '-motion', id, libraryId, old.relPath).changes !== 1) {
                throw new Error('扫描期间文件发生变化，请重新扫描');
              }
            }
            for (const [id] of moves) {
              const previous = existingRowsById.get(id)!;
              if (stage.run(`.lumina-detached/scan-${id}`, id, libraryId, previous.relPath).changes !== 1) {
                throw new Error('扫描期间文件发生变化，请重新扫描');
              }
            }
            for (const [id, { file: f, hash }] of moves) {
              const previous = existingRowsById.get(id)!;
              const restoreMobile = previous.fullHash || previous.fileSize <= COMPLETE_QUICK_HASH_MAX_BYTES
                ? bindMobile(id,hash,f.motionHash) : undefined;
              relocateStmt.run(f.relPath, f.folderPath, f.filename, f.classified.ext, f.classified.mediaType,
                f.classified.mimeType, Math.round(fileMtimeMs(f.stat)),
                f.livePhotoRelPath, f.livePhotoSize, f.classified.isScreenshot ? 1 : 0, nowIso,
                hash, `${f.stat.dev}:${f.stat.ino}`, fileRevision(f.stat), id);
              missingById.delete(id);
              if (!f.livePhotoRelPath) this.db.prepare('DELETE FROM live_fingerprints WHERE media_id=?').run(id);
              else if (f.motionHash && f.motionRevision) setMotion.run(id,f.motionHash,f.motionMtime!,f.motionRevision);
              restoreMobile?.();
              if (f.folderPath) clearDeletedFoldersForActiveWrite(this.db, libraryId, f.folderPath);
            }
            syncMediaFtsBatch(this.db, [...moves.keys(), ...displaced]);
          });
          this.state.relocatedFiles = (this.state.relocatedFiles ?? 0) + moves.size;
        }
      }
      const destinations = new Set([...moves.values()].map(move => move.file.relPath));
      for (const item of incoming) {
        if (!destinations.has(item.file.relPath) && !deferredDestinations.has(item.file.relPath)) {
          needFullExtract.push({ ...item, existingId: item.existingId !== null && moves.has(item.existingId) ? null : item.existingId });
        }
      }
    } else {
      for (const item of pendingUpserts) needFullExtract.push(item);
    }

    // Preserve user-corrected manual dates (`time_source = 'manual'`) on mtime updates!
    const updateStmt = this.db.prepare(`
      UPDATE media SET
        folder_path = ?, filename = ?, ext = ?, media_type = ?, mime_type = ?,
        file_size = ?, mtime_ms = ?, quick_hash = ?, full_hash = NULL, missing_since = NULL,
        taken_at = CASE WHEN time_source = 'manual' THEN taken_at ELSE ? END,
        taken_at_ts = CASE WHEN time_source = 'manual' THEN taken_at_ts ELSE ? END,
        month_bucket = CASE WHEN time_source = 'manual' THEN month_bucket ELSE ? END,
        day_bucket = CASE WHEN time_source = 'manual' THEN day_bucket ELSE ? END,
        time_source = CASE WHEN time_source = 'manual' THEN 'manual' ELSE ? END,
        width = ?, height = ?,
        orientation = ?, duration_ms = ?, thumb_ready = 0, thumbhash = NULL, phash = NULL,
        live_photo_rel_path = ?, live_photo_size = ?, camera_make = ?, camera_model = ?,
        lens_model = ?, focal_length = ?, aperture = ?, shutter_speed = ?, iso = ?,
        video_codec = ?, audio_codec = ?, gps_lat = ?, gps_lng = ?,
        location_name = CASE WHEN manual_location THEN location_name ELSE COALESCE(?, location_name) END,
        is_screenshot = ?, updated_at = ?, indexed_file_key = ?, indexed_file_revision = ?, legacy_date_check = 0
      WHERE id = ? AND library_id = ? AND rel_path = ? AND updated_at = ? AND deleted_at IS NULL
    `);
    const pathTaken = this.db.prepare('SELECT 1 FROM media WHERE library_id = ? AND rel_path = ?');

    const BATCH_SIZE = 50;
    const workerPoolSize = Math.min(8, Math.max(2, this.cfg.scanConcurrency * 2));

    for (let i = 0; i < needFullExtract.length; i += BATCH_SIZE) {
      if (!stillMounted()) return;
      const slice = needFullExtract.slice(i, i + BATCH_SIZE);
      const extracted = await mapWithConcurrency(
        slice,
        workerPoolSize,
        async (item) => {
          const { file } = item;
          const isPriv = this.isContextPrivate(
            libraryId,
            file.folderPath,
            privacyRulesSnapshot,
          );
          if (isPriv) {
            this.activePrivateWorkerCount++;
          } else {
            this.currentFileContext = { libraryId, folderPath: file.folderPath };
            this.state.currentFile = file.filename;
          }
          this.emitProgress(false);
          try {
            const [quickHash, meta] = await Promise.all([
              item.precomputedQuickHash !== undefined
                ? Promise.resolve(item.precomputedQuickHash)
                : computeQuickHash(file.absPath, Number(file.stat.size)).catch(() => null),
              extractMediaMetadata(
                file.absPath,
                file.classified.ext,
                file.classified.mediaType,
                file.stat,
              ),
            ]);
            return { item, quickHash, meta };
          } finally {
            if (isPriv) {
              this.activePrivateWorkerCount = Math.max(
                0,
                this.activePrivateWorkerCount - 1,
              );
            }
          }
        },
      );

      if (this.timelineRead) await this.yieldToTimelineRead(this.timelineRead);
      if (this.stopping) return;
      // Stat files asynchronously outside the SQLite write transaction so slow NAS/SMB mounts never lock the DB.
      const verifiedExtracted = (
        await mapWithConcurrency(extracted, 16, async (entry) => {
          const f = entry.item.file;
          const current = await fsPromises.lstat(f.absPath, { bigint: true }).catch(() => null);
          const revision = fileRevision(f.stat);
          return current?.isFile() && fileRevision(current) === revision ? { ...entry, revision } : null;
        })
      ).filter((e): e is NonNullable<typeof e> => e !== null);

      const nowIso = new Date().toISOString();
      const updatedExistingIds: number[] = [];
      const insertedIds: number[] = [];
      const staleFaceIdsByMedia = new Map<number, number[]>();

      if (!stillMounted()) return;
      withTransaction(this.db, () => {
        const selFaceIdsStmt = this.db.prepare(
          'SELECT id FROM media_faces WHERE media_id = ?',
        );
        const delFacesStmt = this.db.prepare(
          'DELETE FROM media_faces WHERE media_id = ?',
        );
        const delEmbedStmt = this.db.prepare(
          'DELETE FROM media_embeddings WHERE media_id = ?',
        );
        const resetAiStmt = this.db.prepare(
          `
          UPDATE media_ai_state
          SET clip_done = 0, face_done = 0, ocr_done = 0, ocr_text = NULL, updated_at = ?
          WHERE media_id = ?
          `,
        );

        for (const { item, quickHash, meta, revision } of verifiedExtracted) {
          const f = item.file;
          const mtimeMs = Math.round(fileMtimeMs(f.stat));
          if (item.existingId === null) {
            // BEGIN IMMEDIATE serializes this check with the insert. A newer
            // import wins its path without rolling back unrelated siblings.
            if (pathTaken.get(libraryId, f.relPath)) continue;
            insertedIds.push(
              insertMediaRecord(this.db, {
                ...meta,
                libraryId,
                relPath: f.relPath,
                folderPath: f.folderPath,
                filename: f.filename,
                ext: f.classified.ext,
                mediaType: f.classified.mediaType,
                mimeType: f.classified.mimeType,
                fileSize: Number(f.stat.size),
                mtimeMs,
                quickHash,
                livePhotoRelPath: f.livePhotoRelPath,
                livePhotoSize: f.livePhotoSize,
                isScreenshot: f.classified.isScreenshot ? 1 : 0,
                indexedFileKey: `${f.stat.dev}:${f.stat.ino}`,
                indexedFileRevision: revision,
                createdAt: nowIso,
                updatedAt: nowIso,
              }),
            );
            if (f.folderPath) {
              clearDeletedFoldersForActiveWrite(this.db, libraryId, f.folderPath);
            }
            this.state.newFiles++;
          } else {
            const previous = existingRowsById.get(item.existingId);
            if (!previous) continue;
            const changed = updateStmt.run(
              f.folderPath,
              f.filename,
              f.classified.ext,
              f.classified.mediaType,
              f.classified.mimeType,
              Number(f.stat.size),
              mtimeMs,
              quickHash,
              meta.takenAt,
              meta.takenAtTs,
              meta.monthBucket,
              meta.dayBucket,
              meta.timeSource,
              meta.width,
              meta.height,
              meta.orientation,
              meta.durationMs,
              f.livePhotoRelPath,
              f.livePhotoSize,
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
              f.classified.isScreenshot ? 1 : 0,
              nowIso,
              `${f.stat.dev}:${f.stat.ino}`,
              revision,
              item.existingId, libraryId, f.relPath, previous.updatedAt,
            );
            if (!changed.changes) continue;
            const fids = selFaceIdsStmt.all(item.existingId).map(r => toNumber(r.id));
            if (fids.length) staleFaceIdsByMedia.set(item.existingId, fids);
            delFacesStmt.run(item.existingId);
            delEmbedStmt.run(item.existingId);
            resetAiStmt.run(nowIso, item.existingId);
            if (!f.livePhotoRelPath) {
              this.db.prepare('DELETE FROM live_fingerprints WHERE media_id = ?').run(item.existingId);
            }
            if (f.folderPath) {
              clearDeletedFoldersForActiveWrite(this.db, libraryId, f.folderPath);
            }
            updatedExistingIds.push(item.existingId);
            this.state.updatedFiles++;
          }
        }
        syncMediaFtsBatch(this.db, [...insertedIds, ...updatedExistingIds]);
        if (updatedExistingIds.length > 0) {
          reconcilePeopleIntegrity(this.db);
        }
      });

      if (updatedExistingIds.length > 0) {
        await Promise.all(
          updatedExistingIds.map((id) =>
            deleteCachedThumbs(this.cfg, id, staleFaceIdsByMedia.get(id) ?? []),
          ),
        );
        this.emit('mediaRemoved', updatedExistingIds);
      }
    }

    if (!stillMounted()) return;
    if (changedMotions.length) {
      const remember = this.db.prepare(`INSERT OR REPLACE INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision)
        SELECT id,?,?,? FROM media WHERE library_id=? AND rel_path=? AND live_photo_rel_path=?
          AND deleted_at IS NULL AND indexed_file_revision=?`);
      withTransaction(this.db, () => {
        for (const f of changedMotions) remember.run(f.motionHash!, f.motionMtime!, f.motionRevision!,
          libraryId, f.relPath, f.livePhotoRelPath, fileRevision(f.stat));
      });
    }
    if (pendingPairs.length) {
      const intact = async (file: DiscoveredFile) => {
        const current = await fsPromises.lstat(file.absPath, { bigint: true }).catch(() => null);
        return current?.isFile() && fileRevision(current) === fileRevision(file.stat);
      };
      const checkedPairs = await mapWithConcurrency(pendingPairs, 8, async pair =>
        await intact(pair.photo) && await intact(pair.movie) ? pair : null);
      if (this.stopping || !stillMounted()) return;
      const absorbed: number[] = [];
      const find = this.db.prepare(`SELECT id FROM media WHERE library_id=? AND rel_path=?
        AND indexed_file_revision=? AND deleted_at IS NULL`);
      const link = this.db.prepare(`UPDATE media SET live_photo_rel_path=?, live_photo_size=?, updated_at=?
        WHERE id=? AND media_type='photo' AND live_photo_rel_path IS NULL AND live_split=0`);
      const remember = this.db.prepare(`INSERT OR REPLACE INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision) VALUES(?,?,?,?)`);
      const remove = this.db.prepare('DELETE FROM media WHERE id=?');
      const removeFts = this.db.prepare('DELETE FROM media_fts WHERE rowid=?');
      withTransaction(this.db, () => {
        for (const pair of checkedPairs) {
          if (!pair || !this.canAbsorbMovie(pair.movieId)) continue;
          const { photo, movie, movieId, motionHash } = pair;
          const primary = find.get(libraryId, photo.relPath, fileRevision(photo.stat));
          const companion = find.get(libraryId, movie.relPath, fileRevision(movie.stat));
          if (!primary || toNumber(companion?.id) !== movieId) continue;
          const linked = link.run(movie.relPath, Number(movie.stat.size), new Date().toISOString(), primary.id);
          if (!linked.changes) continue;
          remember.run(primary.id, motionHash, fileMtimeMs(movie.stat), fileRevision(movie.stat));
          remove.run(movieId);
          removeFts.run(movieId);
          absorbed.push(movieId);
          this.state.updatedFiles++;
        }
      });
      if (absorbed.length) {
        await Promise.all(absorbed.map(id => deleteCachedThumbs(this.cfg, id)));
        this.emit('mediaRemoved', absorbed);
      }
    }
    const canPrune = opts?.forcePrune && !reconnect && !failedDirs.length && !legacyMoves.length;
    const prunedFaceIdsByMedia = new Map<number, number[]>();
    let missingCount = 0;
    // Folder transfers may temporarily hide the source while its catalog path is still current.
    if (missingById.size > 0 && !this.activeSuppressions.has(libraryId)) {
      // Check missing files asynchronously in parallel outside SQLite's write lock, then commit in bounded chunks.
      const missingRows = Array.from(missingById.values());
      const realRoot = await fsPromises.realpath(rootPath).catch(() => null);
      if (!realRoot) return;
      const confirmedMissing = (
        await mapWithConcurrency(missingRows, 16, async (row) =>
          (await isConfirmedAbsentAsync(rootPath, realRoot, row.relPath, seenRelPaths)) ? row : null,
        )
      ).filter((r): r is ExistingMediaSummary => r !== null);

      const unchanged = this.db.prepare(`SELECT 1 FROM media
        WHERE id = ? AND library_id = ? AND rel_path = ? AND file_size = ? AND mtime_ms = ?
          AND updated_at = ? AND deleted_at IS ? AND missing_since IS ?`);
      const mark = this.db.prepare('UPDATE media SET missing_since = ? WHERE id = ? AND missing_since IS NULL');
      const selFaceIdsStmt = this.db.prepare('SELECT id FROM media_faces WHERE media_id = ?');
      const delStmt = this.db.prepare('DELETE FROM media WHERE id = ?');
      const delFtsStmt = this.db.prepare('DELETE FROM media_fts WHERE rowid = ?');
      const now = new Date().toISOString();
      const MISSING_TX_CHUNK = 200;
      for (let off = 0; off < confirmedMissing.length; off += MISSING_TX_CHUNK) {
        if (!stillMounted()) break;
        const chunk = confirmedMissing.slice(off, off + MISSING_TX_CHUNK);
        withTransaction(this.db, () => {
          let chunkPruned = 0;
          for (const row of chunk) {
            // The disk walk yielded to file and curation operations. Check the exact
            // catalog revision inside the same transaction as the mark or deletion.
            if (!unchanged.get(row.id, libraryId, row.relPath, row.fileSize, row.mtimeMs,
              row.updatedAt, row.deletedAt, row.missingSince)) continue;

            if (!canPrune || row.missingSince === null) {
              if (row.missingSince === null) mark.run(now, row.id);
              missingCount++;
              continue;
            }

            const faceIds = selFaceIdsStmt.all(row.id).map((face) => toNumber(face.id));
            if (!delStmt.run(row.id).changes) continue;
            delFtsStmt.run(row.id);
            prunedFaceIdsByMedia.set(row.id, faceIds);
            chunkPruned++;
          }
          if (chunkPruned > 0) reconcilePeopleIntegrity(this.db);
        });
      }
    }
    if (missingCount > 0) {
      this.state.message = `有 ${missingCount} 个原文件暂不可用，已保留整理记录`;
    }
    if (prunedFaceIdsByMedia.size > 0) {
      this.state.removedFiles += prunedFaceIdsByMedia.size;
      await Promise.all(
        Array.from(prunedFaceIdsByMedia, ([id, faceIds]) => deleteCachedThumbs(this.cfg, id, faceIds)),
      );
      this.emit('mediaRemoved', Array.from(prunedFaceIdsByMedia.keys()));
    }

    if (legacyMoves.length) {
      this.state.message = LEGACY_MOVE_RECOVERY_MESSAGE + ' ' + legacyMoves.join('、');
    }

    this.db
      .prepare('UPDATE libraries SET last_scan_at = ? WHERE id = ?')
      .run(new Date().toISOString(), libraryId);

    this.emitProgress(true);
    // Run thumbnail generation outside scanQueue so large libraries never block watcher/library scans or split-live.
    void this.processPendingThumbnails().catch((err) => {
      if (!isDiskFull(err)) console.error('[thumbs] Background thumbnail job failed:', err);
    });
  }

  private hasPendingThumbnails(): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM media INDEXED BY idx_media_pending_thumbs
         WHERE thumb_ready = 0 AND deleted_at IS NULL AND missing_since IS NULL LIMIT 1`,
      )
      .get();
    return Boolean(row);
  }

  async withThumbnailsPaused<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    this.thumbPauseCount++;
    try {
      if (this.thumbnailJob) {
        this.thumbResumeNeeded = true;
        if (signal) {
          await new Promise<void>((resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason ?? Object.assign(new Error('操作已取消'), { name: 'AbortError' }));
              return;
            }
            const onAbort = () => reject(signal.reason ?? Object.assign(new Error('操作已取消'), { name: 'AbortError' }));
            signal.addEventListener('abort', onAbort, { once: true });
            this.thumbnailJob!.then(
              () => { signal.removeEventListener('abort', onAbort); resolve(); },
              () => { signal.removeEventListener('abort', onAbort); resolve(); },
            );
          });
        } else {
          await this.thumbnailJob.catch(() => {});
        }
      }
      signal?.throwIfAborted();
      return await fn();
    } finally {
      this.thumbPauseCount = Math.max(0, this.thumbPauseCount - 1);
      if (this.thumbPauseCount === 0 && this.thumbResumeNeeded && !this.stopping) {
        this.thumbResumeNeeded = false;
        void this.processPendingThumbnails().catch((err) => {
          if (!isDiskFull(err)) console.error('[thumbs] Resume after pause failed:', err);
        });
      }
    }
  }

  processPendingThumbnails(): Promise<void> {
    if (this.thumbPauseCount > 0) {
      this.thumbResumeNeeded = true;
      return Promise.resolve();
    }
    if (this.thumbnailJob) {
      this.thumbRequested = true;
      return this.thumbnailJob;
    }
    if (!this.stopping && !diskSpace(this.cfg).blocked && this.hasPendingThumbnails()) {
      this.state = {
        ...this.state,
        status: 'thumbnails',
        libraryId: null,
        libraryName: null,
        currentFile: null,
      };
      this.currentFileContext = null;
    }
    this.thumbnailJob = this.generatePendingThumbnails().finally(() => { this.thumbnailJob = undefined; });
    return this.thumbnailJob;
  }

  private async generatePendingThumbnails(): Promise<void> {
    const BATCH_SIZE = 200;
    const space = diskSpace(this.cfg);
    try {
      do {
        if (this.thumbPauseCount > 0) {
          this.thumbResumeNeeded = true;
          return;
        }
        if (await space.check() === 'blocked') {
          this.deferredThumbs = true;
          return;
        }
        this.thumbRequested = false;
        // SQLite may prefer a deleted_at index and walk the entire gallery
        // to find the last few pending thumbnails (including the final empty page).
        const countRow = this.db
          .prepare(
            `
            SELECT COUNT(*) AS cnt
            FROM media m INDEXED BY idx_media_pending_thumbs
            WHERE m.thumb_ready = 0 AND m.deleted_at IS NULL AND m.missing_since IS NULL
            `,
          )
          .get() as { cnt: number | bigint };
        const initialTotal = toNumber(countRow.cnt);

        if (initialTotal === 0) {
          await this.backfillMissingPhashes();
          continue;
        }

        this.state = {
          ...this.state,
          status: 'thumbnails',
          libraryId: null,
          libraryName: null,
          thumbnailsDone: 0,
          thumbnailsTotal: initialTotal,
          currentFile: null,
        };
        this.currentFileContext = null;
        this.emitProgress(true);

        const sameSource = `id = ? AND library_id = ? AND rel_path = ? AND mtime_ms = ? AND file_size = ?
          AND indexed_file_revision IS ? AND deleted_at IS NULL AND missing_since IS NULL AND thumb_ready = 0
          AND EXISTS (SELECT 1 FROM libraries l WHERE l.id = media.library_id AND l.root_path = ? AND l.root_identity IS ?)`;
        const updateReadyStmt = this.db.prepare(`
          UPDATE media
          SET thumbhash = ?, phash = COALESCE(?, phash), thumb_ready = 1,
              width = CASE WHEN width <= 0 THEN ? ELSE width END,
              height = CASE WHEN height <= 0 THEN ? ELSE height END
          WHERE ${sameSource}
        `);
        const markAttemptedStmt = this.db.prepare(
          `UPDATE media SET thumb_ready = 1 WHERE ${sameSource}`,
        );
        const selectPending = this.db.prepare(`
          SELECT m.id, m.library_id, m.folder_path, l.root_path, l.root_identity, m.rel_path, m.filename,
                 m.ext, m.media_type, m.duration_ms, m.mtime_ms, m.file_size, m.indexed_file_revision, m.source_epoch
          FROM media m INDEXED BY idx_media_pending_thumbs JOIN libraries l ON l.id = m.library_id
          WHERE m.thumb_ready = 0 AND m.deleted_at IS NULL AND m.missing_since IS NULL
            AND m.library_id NOT IN (SELECT value FROM json_each(?))
          ORDER BY m.taken_at_ts DESC, m.id DESC
          LIMIT ?
        `);

        const skippedOfflineLibraryIds = new Set<number>();
        const THUMB_DB_FLUSH_SIZE = 16;
        type PendingThumbWrite =
          | {
              kind: 'ready';
              thumbhash: string;
              phash: string | null;
              width: number;
              height: number;
              params: readonly [number, number, string, number | bigint, number | bigint, string | null, string, string | null];
            }
          | {
              kind: 'attempted';
              params: readonly [number, number, string, number | bigint, number | bigint, string | null, string, string | null];
            };
        const pendingWrites: PendingThumbWrite[] = [];
        const flushWrites = () => {
          if (space.blocked || this.thumbPauseCount > 0) return;
          const batch = pendingWrites.splice(0);
          if (batch.length === 0) return;
          withTransaction(this.db, () => {
            for (const entry of batch) {
              if (entry.kind === 'ready') {
                updateReadyStmt.run(
                  entry.thumbhash,
                  entry.phash,
                  entry.width,
                  entry.height,
                  ...entry.params,
                );
              } else {
                markAttemptedStmt.run(...entry.params);
              }
            }
          });
        };

        while (!this.stopping && !space.blocked && this.thumbPauseCount === 0) {
          const pending = selectPending.all(JSON.stringify([...skippedOfflineLibraryIds]), BATCH_SIZE) as Array<{
            id: number | bigint;
            library_id: number | bigint;
            folder_path: string;
            root_path: string;
            root_identity: string | null;
            rel_path: string;
            filename: string;
            ext: string;
            media_type: 'photo' | 'video';
            duration_ms: number | bigint | null;
            mtime_ms: number | bigint;
            file_size: number | bigint;
            indexed_file_revision: string | null;
            source_epoch: string | null;
          }>;

          if (pending.length === 0) break;

          const libOnlineInBatch = new Map<number, boolean>();
          let cursor = 0;
          const workerCount = Math.min(this.cfg.scanConcurrency, pending.length);
          const workers = Array.from({ length: workerCount }, async () => {
            while (cursor < pending.length && !this.stopping && !space.blocked && this.thumbPauseCount === 0) {
              const idx = cursor++;
              const row = pending[idx];
              const mediaId = toNumber(row.id);
              const rowLibId = toNumber(row.library_id);
              let online = libOnlineInBatch.get(rowLibId);
              if (online === undefined) {
                online = rootAvailable(row.root_path, row.root_identity);
                libOnlineInBatch.set(rowLibId, online);
              }
              if (!online || skippedOfflineLibraryIds.has(rowLibId)) {
                skippedOfflineLibraryIds.add(rowLibId);
                this.state.thumbnailsTotal = Math.max(
                  this.state.thumbnailsDone,
                  this.state.thumbnailsTotal - 1,
                );
                this.emitProgress(false);
                continue;
              }
              const revisionParams = [
                mediaId,
                rowLibId,
                row.rel_path,
                row.mtime_ms,
                row.file_size,
                row.indexed_file_revision,
                row.root_path,
                row.root_identity,
              ] as const;
              const rowFolder = String(row.folder_path ?? '');
              const isPriv = this.isContextPrivate(rowLibId, rowFolder);
              if (isPriv) {
                this.activePrivateWorkerCount++;
              } else {
                this.currentFileContext = {
                  libraryId: rowLibId,
                  folderPath: rowFolder,
                };
                this.state.currentFile = row.filename;
              }
              try {
                const absPath = resolveSafeMediaPath(row.root_path, row.rel_path);
                const res = await generateSmallThumbAndHash(
                  this.cfg,
                  mediaId,
                  absPath,
                  row.ext,
                  row.media_type,
                  row.duration_ms === null ? null : toNumber(row.duration_ms),
                  // A file already known to change in place can be rewritten while
                  // libvips is reading it. Use the existing checked, staged input.
                  row.source_epoch && row.media_type === 'photo' ? {
                    libraryRoot: row.root_path,
                    checkAccess: () => {
                      if (!rootAvailable(row.root_path, row.root_identity)) throw new Error('原件所在图库已断开');
                    },
                  } : undefined,
                );
                pendingWrites.push({
                  kind: 'ready',
                  thumbhash: res.thumbhash,
                  phash: res.phash,
                  width: res.width,
                  height: res.height,
                  params: revisionParams,
                });
              } catch (err) {
                if (isSpaceError(err)) {
                  space.reportFull();
                  return;
                }
                console.warn(
                  `[thumbs] Failed thumbnail for media ${mediaId} (${row.rel_path}):`,
                  (err as Error).message,
                );
                if (rootAvailable(row.root_path, row.root_identity)) {
                  pendingWrites.push({ kind: 'attempted', params: revisionParams });
                } else {
                  skippedOfflineLibraryIds.add(rowLibId);
                }
              } finally {
                if (isPriv) {
                  this.activePrivateWorkerCount = Math.max(
                    0,
                    this.activePrivateWorkerCount - 1,
                  );
                }
                if (pendingWrites.length >= THUMB_DB_FLUSH_SIZE) {
                  flushWrites();
                }
              }
              this.state.thumbnailsDone++;
              this.emitProgress(false);
            }
          });

          try {
            await Promise.all(workers);
          } finally {
            flushWrites();
          }
        }

        if (!this.stopping && !space.blocked && this.thumbPauseCount === 0) {
          await this.backfillMissingPhashes();
        }
      } while (this.thumbRequested && !this.stopping && this.thumbPauseCount === 0);
    } catch (err) {
      if (!isDiskFull(err)) throw err;
      space.reportFull();
    } finally {
      if (space.blocked) this.deferredThumbs = true;
      if (this.activeScans === 0) {
        this.state = {
          ...this.state,
          status: 'idle',
          libraryId: null,
          libraryName: null,
          currentFile: null,
        };
        this.currentFileContext = null;
      }
      this.emitProgress(true);
    }
  }

  private async backfillMissingPhashes(): Promise<void> {
    const PAGE_SIZE = 500;
    const MAX_PER_PASS = 2000;
    let processed = 0;

    const selectStmt = this.db.prepare(
      `
      SELECT id, mtime_ms, file_size, indexed_file_revision
      FROM media
      WHERE deleted_at IS NULL
        AND thumb_ready = 1
        AND media_type = 'photo'
        AND phash IS NULL
        AND id > ?
      ORDER BY id ASC
      LIMIT ?
      `,
    );
    const update = this.db.prepare(`UPDATE media SET phash = ? WHERE id = ? AND mtime_ms = ? AND file_size = ?
      AND indexed_file_revision IS ? AND thumb_ready = 1 AND phash IS NULL AND deleted_at IS NULL`);

    while (processed < MAX_PER_PASS && !this.stopping && this.thumbPauseCount === 0 && !diskSpace(this.cfg).blocked) {
      let missing = selectStmt.all(this.phashBackfillCursor, PAGE_SIZE);

      if (missing.length === 0) {
        if (this.phashBackfillCursor > 0) {
          this.phashBackfillCursor = 0;
          missing = selectStmt.all(0, PAGE_SIZE);
        }
        if (missing.length === 0) break;
      }

      const lastId = toNumber(missing[missing.length - 1].id);
      this.phashBackfillCursor = lastId;
      processed += missing.length;

      const computed = await mapWithConcurrency(missing, 4, async (row) => {
        const thumbnail = getSmallThumbPath(this.cfg, toNumber(row.id));
        const phash = !this.stopping && fs.existsSync(thumbnail) ? await computeThumbDHash(thumbnail) : null;
        return { row, phash };
      });
      if (this.stopping) break;
      if (computed.some(item => item.phash)) {
        withTransaction(this.db, () => {
          for (const { row, phash } of computed) {
            if (phash) update.run(phash, row.id, row.mtime_ms, row.file_size, row.indexed_file_revision);
          }
        });
      }

      if (missing.length < PAGE_SIZE) break;
    }
  }
}
