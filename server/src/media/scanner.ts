import { checkRegistration } from './scan/registration.js';
import { LivePhotoPairing } from './scan/livePhotos.js';
import { debugFallback } from '../services/logger.js';
import { recoverFolderMoves } from './folderMoveRecovery.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { watch } from 'chokidar';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { diskSpace, DISK_MESSAGE, isDiskFull, isSpaceError } from '../services/diskSpace.js';
import { reconcilePeopleIntegrity } from '../db/queries.js';
import type { ScanProgressEvent } from '../types.js';
import {
  FolderOperationError,
  invalidateFolderTreeCache,
} from './folderAlbums.js';
import {
  FolderPrivacyUnavailableError,
  isPathCoveredByRule,
  listFolderPrivacyRules,
} from './folderPrivacy.js';
import {
  type WatchScope,
  mapWithConcurrency,
  toPosixRel,
  watchScope,
  walkLibrary,
} from './libraryWalk.js';
import { isIgnoredEntryName } from './formats.js';
import { rootAttachment, rootAvailable, scanRootIdentity } from './libraryRoots.js';
import { appStorageExclusion, resolveSafeMediaPath } from './osTrash.js';
import { type DigestMismatch, computeQuickHash, fileRevision } from './hash.js';
import {
  computeThumbDHash,
  deleteCachedThumbs,
  generateSmallThumbAndHash,
  getSmallThumbPath,
} from './imagePipeline.js';
import { extractMediaMetadata } from './metadata.js';

import { findMissingMedia, loadScanCatalog } from './scan/catalog.js';
import { collectChanges } from './scan/changes.js';
import { prepareBatchCommit } from './scan/commit.js';
import { markOrPruneMissing, updateLivePairs } from './scan/finalize.js';
import { reconcileMoves } from './scan/relocations.js';
import type { ExistingMediaSummary, PendingUpsert, ScanSession } from './scan/types.js';

export const LEGACY_MOVE_RECOVERY_MESSAGE = '发现旧版暂存的原相册，请在图库目录中显示隐藏文件并核对';

interface ScanOptions {
  forcePrune?: boolean;
  verifyIndex?: boolean;
  beforeScan?: () => boolean | Promise<boolean>;
  changedPaths?: string[];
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
  private readonly livePhotos: LivePhotoPairing;
  private mountTimer?: NodeJS.Timeout;
  private periodicScanTimer?: NodeJS.Timeout;
  private watchBatches = new Map<number, { markOverlap(): void; resume(): void; cancel(): void }>();
  private suppressedUntil = new Map<number, number>();
  private activeSuppressions = new Map<number, number>();
  private scanQueue: Promise<void> = Promise.resolve();
  private storageReady?: Promise<void>;
  private thumbnailJob?: Promise<void>;
  private timelineRead?: Promise<void>;
  private finalCheckWindow?: Promise<void>;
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
    this.livePhotos = new LivePhotoPairing(db, cfg, () => this.stopping);
    this.unsubscribeSpace = diskSpace(cfg).subscribe(level => {
      if (level !== 'ok' && level !== 'warning') return;
      // Re-discover current files instead of resuming a stale walk or replaying
      // a user's beforeScan action or force-prune request.
      for (const id of this.deferredScans) void this.queueLibraryScan(id).catch(() => debugFallback('scanner.resumeScan'));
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
    this.storageReady = this.protectLegacyStorage(excluded).catch(error => {
      this.storageReady = undefined;
      throw error;
    });
    return this.storageReady;
  }

  assertFolderOutsideAppStorage(folder: string): void {
    if (appStorageExclusion(folder, this.cfg)) {
      throw new FolderOperationError('不能移动、删除或覆盖应用数据目录', 403);
    }
  }

  private async protectLegacyStorage(excluded: Map<number, (rel: string) => boolean>): Promise<void> {
    const db = this.db;
    // Look up the current root in the transaction, including for registrations
    // made after startup. Cache path resolution, never the library ID binding.
    const rules = new Map<string, ReturnType<typeof appStorageExclusion>>();
    db.function('lumina_reserved_media_path', (root, rel, motion) => {
      if (typeof root !== 'string') return 1;
      if (!rules.has(root)) {
        if (rules.size >= 1024) rules.clear();
        rules.set(root, appStorageExclusion(root, this.cfg));
      }
      const omit = rules.get(root);
      return Number(Boolean(omit && ((typeof rel === 'string' && omit(rel)) || (typeof motion === 'string' && omit(motion)))));
    });
    const removed = new Map<number, number[]>();
    const faceIds = db.prepare('SELECT id FROM media_faces WHERE media_id=?');
    const deleteFts = db.prepare('DELETE FROM media_fts WHERE rowid=?');
    const deleteRow = db.prepare('DELETE FROM media WHERE id=?');
    withTransaction(db, () => {
      // Cover direct catalog writers as well as the scanner. TEMP triggers apply only
      // to this running configuration and are never exported in a user's backup.
      for (const [name, operation] of [['insert', 'INSERT'], ['update', 'UPDATE OF library_id,rel_path,live_photo_rel_path']]) {
        db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS lumina_reserved_${name} BEFORE ${operation} ON main.media
          WHEN lumina_reserved_media_path((SELECT root_path FROM libraries WHERE id=NEW.library_id), NEW.rel_path, NEW.live_photo_rel_path)
          BEGIN SELECT RAISE(ABORT,'应用数据目录不能作为照片来源'); END`);
      }
      for (const library of excluded.keys()) {
        const rows = db.prepare(`SELECT id FROM media WHERE library_id=?
          AND lumina_reserved_media_path((SELECT root_path FROM libraries WHERE id=?),rel_path,NULL)`).all(library, library);
        for (const row of rows) {
          const id = toNumber(row.id);
          removed.set(id, faceIds.all(id).map(f => toNumber(f.id)));
          deleteFts.run(id);
          deleteRow.run(id);
        }
        db.prepare(`UPDATE media SET live_photo_rel_path=NULL, live_photo_size=NULL
          WHERE library_id=? AND lumina_reserved_media_path((SELECT root_path FROM libraries WHERE id=?),live_photo_rel_path,NULL)`).run(library, library);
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
    // Notifications from overlapping writers can be coalesced into only
    // the last path. Remember the gap even if no notification arrived.
    const batch = this.watchBatches.get(libraryId);
    if (cur > 1) batch?.markOverlap();
    else if (cur === 1) batch?.resume();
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

  // Measure from dispatch, not from each batch's commit. Give a busy
  // worker a quarter second in total. Keep the settled window until the
  // original job finishes so a stalled reader cannot rearm the timeout.
  prioritizeTimelineRead(read: Promise<unknown>): Promise<void> {
    if (this.timelineRead) return this.timelineRead;
    this.timelineRead = this.waitBriefly(read, 250);
    const clear = () => { this.timelineRead = undefined; };
    void read.then(clear, clear);
    return this.timelineRead;
  }

  // Once a batch is doing its last file checks, its synchronous commit
  // normally follows within a millisecond. Avoid dispatching a new reader on
  // the outgoing revision. Slow storage must not hold up interactive requests.
  get pendingTimelineCommit(): Promise<void> | undefined {
    return this.finalCheckWindow;
  }

  private async waitBriefly(task: Promise<unknown>, limitMs: number): Promise<void> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        task.catch(() => undefined),
        new Promise<void>(done => { timeout = setTimeout(done, limitMs); }),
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
      void this.queueLibraryScan(toNumber(item.library_id), { changedPaths: [file] }).catch(() => debugFallback('scanner.rescanChangedFile'));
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
        void this.queueAllLibrariesScan().catch(() => debugFallback('scanner.startupScan'));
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
    }).catch(() => debugFallback('scanner.attachWatcher')).finally(() => {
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
        } }).catch(() => debugFallback('scanner.flushChanges'));
      };
      const batch = {
        markOverlap: () => { fullScan = true; paths.clear(); },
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
          void Promise.resolve().then(() => watcher.close()).catch(() => debugFallback('scanner.stopWatcher'));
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
        void Promise.resolve().then(() => watcher.close()).catch(() => debugFallback('scanner.stopWatcher'));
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
      await Promise.resolve().then(() => watcher.close()).catch(() => debugFallback('scanner.stopWatcher'));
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
      Array.from(this.watchers.values(), w => Promise.resolve().then(() => w.close()).catch(() => debugFallback('scanner.stopWatcher'))),
    );
    this.watchers.clear();
    await this.scanQueue;
    await this.thumbnailJob;
  }

  private watchScope(libraryId: number, rootPath: string, paths: string[]) {
    return watchScope(this.db, this.cfg, libraryId, rootPath, paths);
  }

  private walkLibrary(rootPath: string, scope?: WatchScope) {
    return walkLibrary(this.db, this.cfg, () => this.stopping, rootPath, scope);
  }

  canAbsorbMovie(id: number): boolean {
    return this.livePhotos.canAbsorbMovie(id);
  }

  private async extractAndCommit(
    scan: ScanSession,
    needFullExtract: PendingUpsert[],
    existingRowsById: Map<number, ExistingMediaSummary>,
    privacyRulesSnapshot: ReturnType<typeof listFolderPrivacyRules>,
  ) {
    const { libraryId, stillMounted } = scan;
    const commit = prepareBatchCommit(scan, existingRowsById);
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

      // Give an existing snapshot time to finish. Never wait in a transaction
      // or keep a read and a write waiting on one another.
      if (this.timelineRead) await this.timelineRead;
      if (this.stopping) return;
      const verification = mapWithConcurrency(extracted, 16, async (entry) => {
        const f = entry.item.file;
        const current = await fsPromises.lstat(f.absPath, { bigint: true }).catch(() => null);
        const revision = fileRevision(f.stat);
        return current?.isFile() && fileRevision(current) === revision ? { ...entry, revision } : null;
      });
      // Share one deadline across all new requests. A stalled NAS cannot
      // keep starting fresh timeouts for each arriving search.
      const window = this.waitBriefly(verification, 8);
      this.finalCheckWindow = window;
      void window.then(() => {
        if (this.finalCheckWindow === window) this.finalCheckWindow = undefined;
      });
      const verifiedExtracted = (await verification).filter((e): e is NonNullable<typeof e> => e !== null);
      // Do not yield between the final check and the SQLite commit.
      if (this.stopping) return;
      const result = commit(verifiedExtracted);
      if (!result) return;
      const { updatedExistingIds, staleFaceIdsByMedia } = result;
      if (updatedExistingIds.length > 0) {
        await Promise.all(
          updatedExistingIds.map((id) =>
            deleteCachedThumbs(this.cfg, id, staleFaceIdsByMedia.get(id) ?? []),
          ),
        );
        this.emit('mediaRemoved', updatedExistingIds);
      }
    }
    return true;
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

    const identity = await scanRootIdentity(rootPath);
    if (!identity || this.stopping) return;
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
    const registration = await checkRegistration(this.db, libraryId, rootPath, identity, lib.name, change => {
      this.state = { ...this.state, ...change };
      this.emitProgress(true);
    });
    if (!registration || this.stopping || !stillMounted()) return;
    const { reconnect, privacyRulesSnapshot, identityChanged } = registration;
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
    const catalog = loadScanCatalog(this.db, libraryId, scopedFiles);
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
    const manager = this;
    const scan: ScanSession = {
      db: this.db, cfg: this.cfg, libraryId, rootPath, stillMounted,
      get progress() { return manager.state; },
      stopped: () => this.stopping,
      mediaRemoved: ids => { this.emit('mediaRemoved', ids); },
    };
    const changes = await collectChanges(scan, catalog, byDir, failedDirs, {
      reconnect, verifyIndex: opts?.verifyIndex, forcePrune: opts?.forcePrune,
      pair: (files, pending) => this.livePhotos.pairLivePhotos(files, catalog.existingMap, pending),
      onFile: folderPath => { this.currentFileContext = { libraryId, folderPath }; },
      onDirectory: () => this.emitProgress(false),
    });
    if (!changes || this.stopping || !stillMounted()) return;
    const { seenRelPaths, deferredRelPaths, pendingUpserts, changedMotions, pendingPairs } = changes;
    if (identityChanged && (seenRelPaths.size || catalog.existingMap.size === 0)) {
      this.db.prepare('UPDATE libraries SET root_identity = ? WHERE id = ?').run(identity, libraryId);
    }

    const missing = findMissingMedia(scan, catalog, failedDirs, seenRelPaths, pendingUpserts, deferredRelPaths);
    const toExtract = await reconcileMoves(scan, pendingUpserts, missing, message => {
      this.state = { ...this.state, status: 'idle', currentFile: null, message };
      this.emitProgress(true);
    });
    if (!toExtract || this.stopping) return;
    if (!await this.extractAndCommit(scan, toExtract, missing.existingRowsById, privacyRulesSnapshot)) return;
    if (!await updateLivePairs(scan, changedMotions, pendingPairs, (id, owner) => this.livePhotos.canAbsorbMovie(id, owner))) return;

    const canPrune = !!opts?.forcePrune && !reconnect && !failedDirs.length && !legacyMoves.length;
    if (!await markOrPruneMissing(scan, missing.missingById, seenRelPaths, canPrune,
      () => this.activeSuppressions.has(libraryId))) return;
    if (this.stopping || !stillMounted()) return;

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
          await this.thumbnailJob.catch(() => debugFallback('scanner.drainThumbnails'));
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
            AND m.id NOT IN (SELECT value FROM json_each(?))
          ORDER BY m.taken_at_ts DESC, m.id DESC
          LIMIT ?
        `);

        const retryLater: number[] = [];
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
          if (retryLater.length >= 512) break;
          const pending = selectPending.all(JSON.stringify([...skippedOfflineLibraryIds]), JSON.stringify(retryLater), BATCH_SIZE) as Array<{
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

          const privacyRules = listFolderPrivacyRules(this.db);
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
              const isPriv = this.isContextPrivate(rowLibId, rowFolder, privacyRules);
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
                const failure = err as NodeJS.ErrnoException & { killed?: boolean };
                if (failure.killed || ['EIO','ESTALE','EBUSY','ETIMEDOUT','EAGAIN','EMFILE','ENFILE','ENOENT'].includes(failure.code ?? '') ||
                    /timed? out|timeout|超时|input file is missing/i.test(failure.message)) {
                  retryLater.push(mediaId);
                } else if (rootAvailable(row.root_path, row.root_identity)) {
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
