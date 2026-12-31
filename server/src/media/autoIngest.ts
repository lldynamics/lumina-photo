import { IngestRules, normalizePollIntervalSec } from './ingestRules.js';
export {
  assertNotOverlappingIngestWatchers,
  normalizePollIntervalSec,
  pathsOverlap,
} from './ingestRules.js';
import { IngestRunHistory } from './ingestRunHistory.js';
import { debugFallback } from '../services/logger.js';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { watch } from 'chokidar';
import type { AppConfig } from '../config.js';
import { diskSpace, isDiskFull } from '../services/diskSpace.js';
import type { AiManager } from '../ai/aiManager.js';
import { toNumber, withTransaction } from '../db/connection.js';
import type {
  IngestDuplicateAction,
  IngestRunResult,
  IngestStructureMode,
  IngestWatcher,
  IngestWatcherCreateRequest,
  IngestWatcherProgress,
  IngestWatcherUpdateRequest,
  SourceCleanupPreview,
  SourceCleanupResult,
} from '../types.js';
import { FolderOperationError } from './folderAlbums.js';
import { getBlockingLockForFolder } from './folderPrivacy.js';
import { ImportSource } from './importSource.js';
import { completeInboxSnapshot, copiedSources } from './inboxDelivery.js';
import {
  cleanIngestDirectories,
  executeSafeSourceCleanup,
  handoffFileKey,
  inspectSafeSourceCleanup,
  inspectTransferActivity,
} from './sourceCleanup.js';
import {
  answerTransferProof,
  completeTransferRequests,
  pendingTransfers,
  phoneDelivery,
  TRANSFER_QUEUE,
  TRANSFER_REQUEST_NAME_RE,
  TRANSFER_PROOF_NAME_RE,
  watchIgnored,
  type IngestedUnit,
} from './transferIngest.js';
import { recordTransfer } from '../transferHistory.js';
import {
  assertNotOverlappingRegisteredLibraries,
  assertOutsideAppStorage,
  executeLocalImport,
} from './importer.js';
import { rootAttachment, rootAvailable, rootIdentity } from './libraryRoots.js';
import { appStorageExclusion, isPathWithinAllowedRoots } from './osTrash.js';
import type { ScanManager } from './scanner.js';

export { cleanIngestDirectories, isActiveTransferEntry } from './sourceCleanup.js';

const MAX_AUTO_DEFER_RETRIES = 60;

export interface AutoIngestEvent {
  watcherId: number;
  targetLibraryId: number;
  importedCount: number;
  duplicateCount: number;
  trashedDuplicateCount: number;
}

export interface AutoIngestOptions {
  ai?: AiManager;
  settleDelayMs?: number;
  minFileAgeMs?: number;
  awaitWriteStabilityMs?: number;
}

export class AutoIngestManager extends EventEmitter {
  private db: DatabaseSync;
  private readonly runs: IngestRunHistory;
  private readonly rules: IngestRules;
  private cfg: AppConfig;
  private scanner: ScanManager;
  private ai?: AiManager;
  private settleDelayMs: number;
  private minFileAgeMs: number;
  private awaitWriteStabilityMs: number;
  private watchers = new Map<number, { close(): void | Promise<void> }>();
  private pollTimers = new Map<number, NodeJS.Timeout>();
  private queueTimers = new Map<number, NodeJS.Timeout>();
  private debounceTimers = new Map<number, NodeJS.Timeout>();
  private readonly runningWatchers = new Set<number>();
  private runningPromises = new Map<number, Promise<unknown>>();
  private proofTasks = new Set<Promise<void>>();
  private runControllers = new Map<number, AbortController>();
  private readonly runProgress = new Map<number, IngestWatcherProgress>();
  private deferAttempts = new Map<number, number>();
  private rerunNeeded = new Set<number>();
  private mountRecoveryTimer?: NodeJS.Timeout;
  private closed = false;
  private stopTask?: Promise<void>;
  private draining = new Map<number, Promise<void>>();
  private drainingLibraries = new Set<number>();
  private attachments = new Map<number, string>();
  private closing = new Set<Promise<void>>();

  constructor(
    db: DatabaseSync,
    cfg: AppConfig,
    scanner: ScanManager,
    opts: AutoIngestOptions = {},
  ) {
    super();
    this.db = db;
    this.runs = new IngestRunHistory(db);
    this.rules = new IngestRules(db, cfg, this.runs, this.runningWatchers, this.runProgress);
    this.cfg = cfg;
    this.scanner = scanner;
    this.ai = opts.ai;
    this.settleDelayMs = opts.settleDelayMs ?? 4500;
    this.minFileAgeMs = opts.minFileAgeMs ?? 2000;
    this.awaitWriteStabilityMs = opts.awaitWriteStabilityMs ?? 2500;
  }

  private setRunProgress(id: number, patch: Partial<IngestWatcherProgress>): void {
    const existing = this.runProgress.get(id);
    if (!existing) return;
    this.runProgress.set(id, { ...existing, ...patch });
  }

  listWatchers(): IngestWatcher[] {
    return this.rules.listWatchers();
  }

  getWatcher(id: number): IngestWatcher | null {
    return this.rules.getWatcher(id);
  }

  receiverSetup(id: number) {
    return this.rules.receiverSetup(id);
  }

  createWatcher(input: IngestWatcherCreateRequest): IngestWatcher {
    if (this.closed || this.drainingLibraries.has(Number(input.targetLibraryId))) {
      throw new FolderOperationError('目标图库正在停止', 409);
    }
    const { id, enabled, sourcePath, pollIntervalSec } = this.rules.create(input);
    if (enabled && !this.closed) this.watchEntry(id, sourcePath, pollIntervalSec);
    return this.getWatcher(id)!;
  }

  updateWatcher(id: number, patch: IngestWatcherUpdateRequest): IngestWatcher {
    if (this.closed || this.draining.has(id) || this.drainingLibraries.has(Number(patch.targetLibraryId))) {
      throw new FolderOperationError('自动收件箱或目标图库正在停止', 409);
    }
    const { enabled, sourcePath, pollIntervalSec } = this.rules.update(id, patch);
    if (enabled && !this.closed) this.watchEntry(id, sourcePath, pollIntervalSec);
    else void this.unwatchEntry(id);
    return this.getWatcher(id)!;
  }

  private drainWatcher(id: number): Promise<void> {
    this.rerunNeeded.delete(id);
    this.deferAttempts.delete(id);
    this.runControllers.get(id)?.abort();
    const close = this.unwatchEntry(id);
    const task = Promise.allSettled([close, this.runningPromises.get(id), ...this.proofTasks]).then(() => {});
    this.draining.set(id, task);
    return task;
  }

  async deleteWatcher(id: number): Promise<boolean> {
    if (!this.rules.getWatcherRow(id)) return false;
    if (this.draining.has(id)) throw new FolderOperationError('自动收件箱正在停止', 409);
    try {
      await this.drainWatcher(id);
      return this.db.prepare('DELETE FROM ingest_watchers WHERE id = ?').run(id).changes > 0;
    } finally { this.draining.delete(id); }
  }

  // Keep all watcher IDs reserved through the library transaction, including
  // watchers which finish draining before their siblings.
  async stopWatchersForLibrary(libraryId: number): Promise<() => void> {
    const rows = this.db.prepare('SELECT id FROM ingest_watchers WHERE target_library_id = ?').all(libraryId);
    const ids = rows.map(row => toNumber(row.id));
    if (this.drainingLibraries.has(libraryId) || ids.some(id => this.draining.has(id))) {
      throw new FolderOperationError('图库或自动收件箱正在停止', 409);
    }
    this.drainingLibraries.add(libraryId);
    const release = () => {
      this.drainingLibraries.delete(libraryId);
      for (const id of ids) this.draining.delete(id);
    };
    try {
      await Promise.all(ids.map(id => this.drainWatcher(id)));
      return release;
    } catch (error) { release(); throw error; }
  }

  startWatchers(): void {
    if (this.closed) return;
    const rows = this.db
      .prepare('SELECT id, source_path, poll_interval_sec FROM ingest_watchers WHERE enabled = 1')
      .all() as Array<{ id: number | bigint; source_path: string; poll_interval_sec?: number | bigint }>;
    for (const row of rows) {
      this.watchEntry(toNumber(row.id), String(row.source_path), toNumber(row.poll_interval_sec ?? 0));
    }
    if (!this.mountRecoveryTimer) {
      this.mountRecoveryTimer = setInterval(() => {
        if (this.closed) return;
        this.recoverMountedWatchers();
      }, 15_000);
      this.mountRecoveryTimer.unref();
    }
  }

  private recoverMountedWatchers(): void {
    try {
      const rows = this.db
        .prepare('SELECT id, source_path, poll_interval_sec FROM ingest_watchers WHERE enabled = 1')
        .all() as Array<{ id: number | bigint; source_path: string; poll_interval_sec?: number | bigint }>;
      for (const row of rows) {
        const id = toNumber(row.id);
        const sourcePath = String(row.source_path);
        if (this.closed || this.draining.has(id)) continue;
        const current = rootAttachment(sourcePath);
        if (!current) {
          if (this.watchers.has(id)) void this.unwatchEntry(id);
          continue;
        }
        if (!this.watchers.has(id) || this.attachments.get(id) !== current) {
          this.watchEntry(id, sourcePath, toNumber(row.poll_interval_sec ?? 0));
          if (this.watchers.has(id)) this.scheduleWatcherRun(id, this.settleDelayMs);
        }
      }
    } catch {
      // ignore during shutdown/db close
      debugFallback('autoIngest.recoverWatchers');
    }
  }

  async syncWatchers(): Promise<void> {
    const activeIds = new Set<number>();
    const rows = this.db
      .prepare('SELECT id, source_path, enabled, poll_interval_sec FROM ingest_watchers')
      .all() as Array<{ id: number | bigint; source_path: string; enabled: number | bigint; poll_interval_sec?: number | bigint }>;
    for (const row of rows) {
      const id = toNumber(row.id);
      if (toNumber(row.enabled) === 1 && !this.closed && !this.draining.has(id)) {
        activeIds.add(id);
        const pollSec = toNumber(row.poll_interval_sec ?? 0);
        if (!this.watchers.has(id)) {
          this.watchEntry(id, String(row.source_path), pollSec);
        } else {
          this.configurePollTimer(id, String(row.source_path), pollSec);
        }
      }
    }
    for (const id of Array.from(this.watchers.keys())) {
      if (!activeIds.has(id)) {
        await this.unwatchEntry(id);
      }
    }
  }

  private configurePollTimer(id: number, sourcePath: string, pollIntervalSec: number): void {
    const existing = this.pollTimers.get(id);
    if (existing) {
      clearInterval(existing);
      this.pollTimers.delete(id);
    }
    const sec = normalizePollIntervalSec(pollIntervalSec);
    if (sec <= 0 || this.closed) return;
    const timer = setInterval(() => {
      if (this.closed || this.runningWatchers.has(id)) return;
      if (!fs.existsSync(sourcePath)) return;
      this.scheduleWatcherRun(id, 0);
    }, sec * 1000);
    timer.unref();
    this.pollTimers.set(id, timer);
  }

  private watchEntry(id: number, sourcePath: string, pollIntervalSec = 0): void {
    if (this.closed || this.draining.has(id)) return;
    void this.unwatchEntry(id);
    const attachment = rootAttachment(sourcePath);
    if (!attachment || appStorageExclusion(sourcePath, this.cfg)) return;
    this.configurePollTimer(id, sourcePath, pollIntervalSec);
    try {
      const watcher = watch(sourcePath, {
        ignoreInitial: true,
        ignored: file => watchIgnored(sourcePath, file),
        depth: 8,
        awaitWriteFinish: {
          stabilityThreshold: this.awaitWriteStabilityMs,
          pollInterval: Math.min(500, Math.max(50, Math.floor(this.awaitWriteStabilityMs / 5))),
        },
      });
      const queueDir = path.join(sourcePath, TRANSFER_QUEUE);
      const proofJobs = new Set<string>();
      const handledProofs = new Set<string>();
      const seenRequests = new Set<string>();
      const handleProof = (name: string) => {
        if (this.closed || this.db.isOpen === false || this.watchers.get(id) !== watcher) return;
        if (proofJobs.has(name) || handledProofs.has(name) || proofJobs.size >= 4) return;
        const row = this.rules.getWatcherRow(id);
        if (!row || !row.enabled || !row.source_identity || !isPathWithinAllowedRoots(sourcePath, this.cfg.allowedRoots)) return;
        const target = toNumber(row.target_library_id);
        const folder = String(row.target_folder_path ?? '');
        const stillAllowed = () => {
          if (this.closed || this.db.isOpen === false || this.watchers.get(id) !== watcher) return false;
          const current = this.rules.getWatcherRow(id);
          return Boolean(current?.enabled && current.source_path === row.source_path &&
            current.source_identity === row.source_identity && current.target_library_id === row.target_library_id &&
            current.target_folder_path === row.target_folder_path && rootAvailable(sourcePath, row.source_identity));
        };
        proofJobs.add(name);
        const job = (async () => {
          let source: ImportSource | undefined;
          try {
            if (!stillAllowed()) return;
            source = new ImportSource(sourcePath);
            if (source.root !== sourcePath) return;
            const handled = await answerTransferProof(this.db, source, id, target, folder, name, stillAllowed);
            if (handled) handledProofs.add(name);
          } catch { /* An unavailable or malformed proof never authorizes cleanup. */ debugFallback('autoIngest.verifyProof'); }
          finally { await source?.close().catch(() => debugFallback('autoIngest.closeProof')); proofJobs.delete(name); }
        })();
        this.proofTasks.add(job);
        void job.finally(() => { this.proofTasks.delete(job); });
      };
      const trigger = (file?: string) => {
        if (this.closed || this.db.isOpen === false || this.watchers.get(id) !== watcher) return;
        const relative = file ? path.relative(sourcePath, file) : '';
        const name = path.basename(relative);
        if (path.dirname(relative) === TRANSFER_QUEUE && TRANSFER_PROOF_NAME_RE.test(name)) {
          handleProof(name);
          return;
        }
        if (path.dirname(relative) === TRANSFER_QUEUE && TRANSFER_REQUEST_NAME_RE.test(name)) {
          seenRequests.add(name);
        }
        // Remember an arrival before the debounce timer. On a network share
        // a write finished during shutdown may never send another event.
        if (!this.debounceTimers.has(id) && !this.runningWatchers.has(id)) {
          try { this.markRetryPending(id); }
          catch (err) {
            if (isDiskFull(err)) diskSpace(this.cfg).reportFull();
            else console.warn('[auto-ingest] Cannot persist pending scan:', err);
          }
        }
        this.deferAttempts.delete(id);
        this.scheduleWatcherRun(id);
      };
      // Lightweight fallback for .lumina-transfer/ control files only (never
      // sweeps ordinary user media): covers SMB/NFS mounts and dropped FSEvents,
      // and avoids waiting awaitWriteFinish on atomically renamed proof files.
      let queuePolling = false;
      const pollTransferQueue = () => {
        if (queuePolling || this.closed || this.db.isOpen === false || this.watchers.get(id) !== watcher) return;
        queuePolling = true;
        void fs.promises.readdir(queueDir).then(
          (entries) => {
            if (this.closed || this.db.isOpen === false || this.watchers.get(id) !== watcher) return;
            const present = new Set(entries);
            for (const name of handledProofs) { if (!present.has(name)) handledProofs.delete(name); }
            for (const name of seenRequests) { if (!present.has(name)) seenRequests.delete(name); }
            let hasNewRequest = false;
            for (const name of entries) {
              if (TRANSFER_PROOF_NAME_RE.test(name)) {
                handleProof(name);
              } else if (TRANSFER_REQUEST_NAME_RE.test(name) && !seenRequests.has(name)) {
                seenRequests.add(name);
                hasNewRequest = true;
              }
            }
            if (hasNewRequest) {
              if (this.runningWatchers.has(id)) {
                this.rerunNeeded.add(id);
              } else if (!this.debounceTimers.has(id)) {
                trigger();
              }
            }
          },
          () => {
            handledProofs.clear();
            seenRequests.clear();
          },
        ).finally(() => { queuePolling = false; });
      };
      watcher.on('add', trigger);
      watcher.on('change', trigger);
      watcher.once('ready', () => {
        if (this.closed || this.db.isOpen === false || this.watchers.get(id) !== watcher) return;
        pollTransferQueue();
        // Never sweep pre-existing files on a newly configured watch-only inbox.
        if (this.rules.getWatcherRow(id)?.retry_pending && !this.debounceTimers.has(id) && !this.runningWatchers.has(id)) {
          trigger();
        }
      });
      const queuePollMs = Math.min(500, Math.max(100, this.awaitWriteStabilityMs));
      const queueTimer = setInterval(pollTransferQueue, queuePollMs);
      queueTimer.unref();
      this.queueTimers.set(id, queueTimer);
      const retire = () => {
        if (this.closed || this.watchers.get(id) !== watcher) return;
        void this.unwatchEntry(id);
        this.configurePollTimer(id, sourcePath, pollIntervalSec);
      };
      watcher.on('unlinkDir', dir => { if (path.resolve(dir) === sourcePath) retire(); });
      watcher.on('error', (err) => {
        if (this.watchers.get(id) !== watcher) return;
        console.warn(`[auto-ingest] Watcher ${id} error:`, err);
        retire();
      });
      this.watchers.set(id, watcher);
      this.attachments.set(id, attachment);
    } catch (err) {
      console.warn(`[auto-ingest] Unable to watch ${sourcePath}:`, err);
    }
  }

  private markRetryPending(id: number) {
    this.db.prepare('UPDATE ingest_watchers SET retry_pending=1 WHERE id=? AND retry_pending=0 AND enabled=1').run(id);
  }

  private async unwatchEntry(id: number): Promise<void> {
    const poll = this.pollTimers.get(id);
    if (poll) {
      clearInterval(poll);
      this.pollTimers.delete(id);
    }
    const queuePoll = this.queueTimers.get(id);
    if (queuePoll) {
      clearInterval(queuePoll);
      this.queueTimers.delete(id);
    }
    const timer = this.debounceTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(id);
    }
    const existing = this.watchers.get(id);
    if (existing) {
      this.watchers.delete(id);
      this.attachments.delete(id);
      const done = Promise.resolve().then(() => existing.close()).catch(() => debugFallback('autoIngest.stopWatcher'));
      this.closing.add(done);
      try { await done; } finally { this.closing.delete(done); }
    }
  }

  private scheduleWatcherRun(id: number, delayMs = this.settleDelayMs): void {
    if (this.closed || this.draining.has(id)) return;
    if (this.runningWatchers.has(id)) {
      this.rerunNeeded.add(id);
      return;
    }
    const existing = this.debounceTimers.get(id);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(id);
      void this.runWhenReady(id).catch((err) => {
        console.error(`[auto-ingest] Auto run failed for watcher ${id}:`, err);
      });
    }, delayMs);
    timer.unref();
    this.debounceTimers.set(id, timer);
  }

  private async runWhenReady(id: number) {
    const blocked = await diskSpace(this.cfg).check() === 'blocked';
    if (this.closed || this.draining.has(id) || !this.rules.getWatcherRow(id)?.enabled) return;
    if (blocked) return this.scheduleWatcherRun(id, 10_000);
    try {
      await this.runWatcherNow(id, { isAutoTrigger: true });
    } catch (err) {
      if (diskSpace(this.cfg).blocked) return this.scheduleWatcherRun(id, 10_000);
      // The library may be on a different volume from the database.
      if ((err as { statusCode?: number })?.statusCode === 507) return this.scheduleWatcherRun(id, 60_000);
      throw err;
    }
  }

  cancelWatcherRun(id: number): { ok: boolean; cancelled: boolean } {
    if (!this.rules.getWatcherRow(id)) {
      throw new FolderOperationError('自动收件箱规则不存在', 404);
    }
    const controller = this.runControllers.get(id);
    if (!controller) return { ok: true, cancelled: false };
    controller.abort();
    return { ok: true, cancelled: true };
  }

  async previewWatcherCleanup(
    id: number,
    checkAllowed?: () => void,
  ): Promise<SourceCleanupPreview> {
    if (this.closed || this.draining.has(id)) throw new FolderOperationError('自动收件箱正在停止', 409);
    const row = this.rules.getWatcherRow(id);
    if (!row) throw new FolderOperationError('自动收件箱规则不存在', 404);
    if (this.runningWatchers.has(id)) {
      throw new FolderOperationError('该自动收件箱正在执行入库或清理，请稍候', 409);
    }
    return await inspectSafeSourceCleanup(this.db, this.cfg, {
      scope: String(id),
      sourcePath: String(row.source_path),
      expectedSourceIdentity: row.source_identity == null ? null : String(row.source_identity),
      minFileAgeMs: this.minFileAgeMs,
      checkAllowed,
    });
  }

  private schedulePendingRun(id: number) {
    if (this.rerunNeeded.has(id) && !this.closed) {
      this.rerunNeeded.delete(id);
      const stillEnabled = this.db
        .prepare('SELECT enabled FROM ingest_watchers WHERE id = ?')
        .get(id) as { enabled: number | bigint } | undefined;
      if (stillEnabled && toNumber(stillEnabled.enabled) === 1) {
        const attempts = this.deferAttempts.get(id) ?? 0;
        const backoffDelay =
          attempts > 0
            ? Math.min(60_000, this.settleDelayMs * Math.pow(2, Math.min(attempts - 1, 4)))
            : this.settleDelayMs;
        this.scheduleWatcherRun(id, backoffDelay);
      }
    }
  }

  async cleanupWatcherSource(
    id: number,
    opts: { planId?: string; cleanDuplicates: boolean; cleanRetained: boolean; pruneEmptyDirs: boolean },
    checkAllowed?: () => void,
  ): Promise<SourceCleanupResult & { watcher: IngestWatcher }> {
    if (this.closed || this.draining.has(id)) throw new FolderOperationError('自动收件箱正在停止', 409);
    const row = this.rules.getWatcherRow(id);
    if (!row) throw new FolderOperationError('自动收件箱规则不存在', 404);
    if (this.runningWatchers.has(id)) {
      throw new FolderOperationError('该自动收件箱正在执行入库或清理，请稍候', 409);
    }

    const sourcePath = String(row.source_path);
    const controller = new AbortController();
    const startedAt = new Date().toISOString();
    this.runningWatchers.add(id);
    this.runControllers.set(id, controller);
    this.runProgress.set(id, {
      phase: 'cleaning',
      processed: 0,
      total: 0,
      importedCount: 0,
      duplicateCount: 0,
      errorCount: 0,
      importedBytes: 0,
      currentFile: null,
      startedAt,
    });

    const task = (async (): Promise<SourceCleanupResult & { watcher: IngestWatcher }> => {
      try {
        const res = await executeSafeSourceCleanup(this.db, this.cfg, {
          scope: String(id), planId: opts.planId,
          sourcePath,
          expectedSourceIdentity: row.source_identity == null ? null : String(row.source_identity),
          minFileAgeMs: this.minFileAgeMs,
          cleanDuplicates: opts.cleanDuplicates,
          cleanRetained: opts.cleanRetained,
          pruneEmptyDirs: opts.pruneEmptyDirs,
          signal: controller.signal,
          checkAllowed,
        });

        if (res.trashedFingerprints.length > 0) {
          withTransaction(this.db, () => {
            this.db
              .prepare(
                `DELETE FROM ingest_kept_duplicates
                 WHERE watcher_id = ? AND fingerprint IN (SELECT value FROM json_each(?))`,
              )
              .run(id, JSON.stringify(res.trashedFingerprints));
          });
        }

        const parts: string[] = [];
        if (res.trashedDuplicateCount > 0) parts.push(`移入废纸篓 ${res.trashedDuplicateCount} 项重复`);
        if (res.cleanedRetainedCount > 0) parts.push(`清理留底 ${res.cleanedRetainedCount} 项`);
        if (res.removedEmptyDirCount > 0) parts.push(`移除 ${res.removedEmptyDirCount} 个空目录`);
        if (res.errorCount > 0) parts.push(`异常 ${res.errorCount} 项`);

        if (parts.length > 0) {
          const doneIso = new Date().toISOString();
          const statusText = `安全清理：${parts.join(' · ')}`;
          const lastError = res.errors.length > 0 ? res.errors.slice(0, 3).join('；') : null;
          this.db
            .prepare(
              `UPDATE ingest_watchers SET last_run_at = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
            )
            .run(doneIso, statusText, lastError, doneIso, id);
          this.runs.recordRunLog(id, {
            ranAt: doneIso,
            status: statusText,
            importedCount: 0,
            duplicateCount: 0,
            trashedDuplicateCount: res.trashedDuplicateCount,
            errorCount: res.errorCount,
            importedBytes: 0,
            errorMessage: lastError,
          });
        }

        const { trashedFingerprints: _ignored, ...publicResult } = res;
        this.runProgress.delete(id);
        const updated = this.getWatcher(id) ?? this.rules.mapWatcherRow(row);
        return {
          ...publicResult,
          watcher: { ...updated, isRunning: false, progress: null },
        };
      } finally {
        this.runControllers.delete(id);
        this.runProgress.delete(id);
        this.runningWatchers.delete(id);
        this.runningPromises.delete(id);
        this.schedulePendingRun(id);
      }
    })();

    this.runningPromises.set(id, task);
    return task;
  }

  async runWatcherNow(
    id: number,
    opts: { isAutoTrigger?: boolean; ignoreMinAge?: boolean } = {},
  ): Promise<IngestRunResult> {
    if (this.closed || this.draining.has(id)) throw new FolderOperationError('自动收件箱正在停止', 409);
    const row = this.rules.getWatcherRow(id);
    if (!row) {
      throw new FolderOperationError('自动收件箱规则不存在', 404);
    }
    if (this.runningWatchers.has(id)) {
      if (opts.isAutoTrigger) {
        this.rerunNeeded.add(id);
        return {
          watcher: this.rules.mapWatcherRow(row),
          deferred: true,
          deferredReason: '正在执行入库，完成后将自动复检',
          totalScanned: 0,
          importedCount: 0,
          duplicateCount: 0,
          trashedDuplicateCount: 0,
          skippedUnsupported: 0,
          errorCount: 0,
          importedBytes: 0,
          errors: [],
        };
      }
      throw new FolderOperationError('该自动收件箱正在执行入库，请稍候', 409);
    }

    const sourcePath = String(row.source_path);
    const targetLibraryId = toNumber(row.target_library_id);
    const targetFolderPath = String(row.target_folder_path ?? '');
    const structureMode = String(row.structure_mode) as IngestStructureMode;
    const duplicateAction = String(row.duplicate_action) as IngestDuplicateAction;
    const autoIndexAi =
      row.auto_index_ai === undefined ? true : toNumber(row.auto_index_ai) === 1;

    const controller = new AbortController();
    const nowIso = new Date().toISOString();
    this.runningWatchers.add(id);
    this.runControllers.set(id, controller);
    this.runProgress.set(id, {
      phase: 'inspecting',
      processed: 0,
      total: 0,
      importedCount: 0,
      duplicateCount: 0,
      errorCount: 0,
      importedBytes: 0,
      currentFile: null,
      startedAt: nowIso,
    });
    this.rerunNeeded.delete(id);

    const runPromise = (async (): Promise<IngestRunResult> => {
      let source: ImportSource | undefined;
      let completed = 0, completedBytes = 0, ordinary = 0, ordinaryBytes = 0;
      try {
        if (opts.isAutoTrigger && !row.retry_pending) this.markRetryPending(id);
        source = new ImportSource(sourcePath);
        const identity = await source.withDirectory('', pinned => Promise.resolve(rootIdentity(pinned)));
        if (sourcePath !== source.root || !identity || (row.source_identity && row.source_identity !== identity) ||
            !isPathWithinAllowedRoots(source.root, this.cfg.allowedRoots)) {
          throw new FolderOperationError('收件箱来源已变化，请重新选择目录', 409);
        }
        assertOutsideAppStorage(source.root, this.cfg);
        assertNotOverlappingRegisteredLibraries(this.db, source.root, '自动收件箱目录');
        if (!row.source_identity) {
          this.db.prepare('UPDATE ingest_watchers SET source_identity = ? WHERE id = ? AND source_identity IS NULL').run(identity, id);
        }
        const observedMedia = new Set<string>();
        const activity = await inspectTransferActivity(
          source,
          opts.ignoreMinAge ? 0 : this.minFileAgeMs,
          Boolean(opts.ignoreMinAge) || (this.deferAttempts.get(id) ?? 0) >= 2,
          observedMedia,
        );
        const deferredReason = activity.tempDeferredReason ??
          (activity.youngRelPaths.size > 0 && activity.readyMediaCount === 0
            ? `文件仍在写入 (${activity.newestYoungName ?? '媒体文件'})，等待写完后入库`
            : null);
        if (deferredReason) {
          const prevStatus = row.last_status == null ? null : String(row.last_status);
          if (prevStatus !== deferredReason) {
            this.db
              .prepare(
                `UPDATE ingest_watchers SET last_run_at = ?, last_status = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
              )
              .run(nowIso, deferredReason, nowIso, id);
          }
          if (opts.isAutoTrigger && !this.closed) {
            const attempts = (this.deferAttempts.get(id) ?? 0) + 1;
            this.deferAttempts.set(id, attempts);
            if (attempts <= MAX_AUTO_DEFER_RETRIES) {
              this.rerunNeeded.add(id);
            }
          }
          this.runProgress.delete(id);
          const updated = this.getWatcher(id) ?? this.rules.mapWatcherRow(row);
          return {
            watcher: { ...updated, isRunning: false, progress: null },
            deferred: true,
            deferredReason,
            totalScanned: 0,
            importedCount: 0,
            duplicateCount: 0,
            trashedDuplicateCount: 0,
            skippedUnsupported: 0,
            errorCount: 0,
            importedBytes: 0,
            errors: [],
          };
        }

        if (activity.youngRelPaths.size > 0 && !this.closed) {
          this.rerunNeeded.add(id);
        }

        if (getBlockingLockForFolder(this.db, targetLibraryId, targetFolderPath)) {
          throw new FolderOperationError(
            '目标文件夹已上锁，自动收件箱无法写入上锁目录',
            403,
          );
        }

        const incoming = await pendingTransfers(source, activity.youngRelPaths, id, targetLibraryId, targetFolderPath);
        const delivery = phoneDelivery(this.db,id,targetLibraryId,incoming);
        const copied = copiedSources(this.db, id, targetLibraryId, this.scanner);
        const countImport = this.db.prepare('UPDATE ingest_watchers SET total_imported=total_imported+1 WHERE id=?');
        let waiting = 0;
        const units = new Map<string, IngestedUnit>();
        const handoffFiles = opts.isAutoTrigger ? new Map<string, string>() : undefined;
        const retainedKeys = new Set<string>();
        const result = await executeLocalImport(this.db, this.cfg, this.scanner, {
          signal: controller.signal,
          completeCopiedPair: copied.completePair,
          pairingGroup: delivery.pairingGroup,
          deferUnpaired: async candidate => {
            // Each phone request is already held and counted by its manifest.
            if (incoming.paths.has(candidate.relPath.normalize('NFC')) ||
                (candidate.liveRelPath && incoming.paths.has(candidate.liveRelPath.normalize('NFC')))) return false;
            if (await completeInboxSnapshot(candidate)) return false;
            waiting++;
            return true;
          },
          prepareUnit: async unit => {
            const fromPhone = incoming.paths.has(unit.relPath.normalize('NFC')) ||
              (unit.liveRelPath && incoming.paths.has(unit.liveRelPath.normalize('NFC')));
            if (fromPhone) return await delivery.ready(unit,controller.signal) ? 'move' : 'skip';
            // A newer delivery may have arrived after pendingTransfers read
            // its queue. Never import it under the ordinary inbox rules.
            if (!observedMedia.has(unit.relPath) || (unit.liveRelPath && !observedMedia.has(unit.liveRelPath))) {
              waiting++;
              return 'skip';
            }
            if (opts.isAutoTrigger && copied.has(unit)) return 'skip';
            if (await completeInboxSnapshot(unit)) return opts.isAutoTrigger ? 'copy' : 'move';
            waiting++;
            return 'skip';
          },
          onUnitCommitting: (unit,mediaId,duplicate,bytes,contentKey) => {
            if (incoming.paths.has(unit.relPath.normalize('NFC'))) {
              delivery.commit(unit,mediaId,duplicate,bytes,contentKey);
              if (handoffFiles && !duplicate) {
                const hashes = contentKey.split(':');
                unit.bound?.stats.forEach((st, i) => handoffFiles.set(handoffFileKey(st), hashes[i]));
              }
            } else if (opts.isAutoTrigger && !duplicate) copied.remember(unit, mediaId);
            // Commit the watcher total with this media row. A full database
            // volume or a process exit may prevent all end-of-run writes.
            if (!duplicate) countImport.run(id);
          },
          onProgress: (snap) => {
            this.setRunProgress(id, {
              phase: snap.phase === 'discovering' ? 'discovering' : 'importing',
              processed: snap.processed,
              total: snap.total,
              importedCount: snap.importedCount,
              duplicateCount: snap.duplicateCount,
              errorCount: snap.errorCount,
              importedBytes: snap.importedBytes,
              currentFile: snap.currentFile,
            });
          },
          onUnitImported: (rel, mediaId, duplicate, bytes, contentKey) => {
            const key = rel.normalize('NFC');
            if (!duplicate) {
              completed++;
              completedBytes += bytes;
              if (!incoming.paths.has(key)) { ordinary++; ordinaryBytes += bytes; }
            }
            if (duplicate && (duplicateAction === 'keep' || (opts.isAutoTrigger && !incoming.paths.has(key)))) {
              retainedKeys.add(createHash('sha256').update(JSON.stringify([rel,contentKey])).digest('hex'));
            }
            if (incoming.paths.has(key)) units.set(key, { mediaId, duplicate, bytes, contentKey });
          },
          // A phone receipt names a particular library, so a matching file
          // elsewhere cannot satisfy it or receive its album assignments.
          duplicateScopeFor: rel => incoming.paths.has(rel.normalize('NFC')) ? [targetLibraryId] : undefined,
          sourcePath,
          source,
          targetLibraryId,
          targetFolderPath,
          structureMode,
          transferMode: 'move',
          skipDuplicates: true,
          duplicateAction,
          excludeRelPaths: activity.youngRelPaths.size > 0 ? activity.youngRelPaths : undefined,
        });

        const paired = await copied.reconcilePairs();
        const wasCancelled = controller.signal.aborted;
        waiting += delivery.deferIncomplete(units);
        if (waiting && opts.isAutoTrigger && !wasCancelled && !this.closed) {
          const attempts = (this.deferAttempts.get(id) ?? 0) + 1;
          this.deferAttempts.set(id,attempts);
          if (attempts <= MAX_AUTO_DEFER_RETRIES) this.rerunNeeded.add(id);
        } else this.deferAttempts.delete(id);
        const pendingReason = waiting ? `有 ${waiting} 项尚未写完、无法解码或与手机清单不符，已保留并等待复检`
          : activity.youngRelPaths.size ? '文件仍在写入，等待写完后入库' : null;
        this.setRunProgress(id, { phase: 'handoff', currentFile: null });
        const incomingForAck = wasCancelled
          ? {
              paths: incoming.paths,
              pending: new Map(
                Array.from(incoming.pending.entries()).filter(([, item]) =>
                  item.req.exportedPaths.some((rel) => units.has(rel.normalize('NFC'))),
                ),
              ),
            }
          : incoming;
        const phone = await completeTransferRequests(
          this.db, source, id, targetLibraryId, units, incomingForAck,
        );
        // Even a partially delivered phone set already owns its committed
        // media. A later retry completes its one receipt, never an inbox event.
        const phoneUnits = [...units.values()];
        const otherImported = result.importedCount - phoneUnits.filter(unit => !unit.duplicate).length;
        // A kept duplicate remains in the inbox across polls and restarts.
        // Count each arrival once, without storing source paths. Only retire
        // fingerprints after a complete scan (including an empty inbox).
        const newDuplicates = withTransaction(this.db, () => {
          const keys = JSON.stringify([...retainedKeys]);
          if (!wasCancelled && !result.errorCount && !activity.youngRelPaths.size && !waiting) {
            if (opts.isAutoTrigger) copied.pruneMissing();
            this.db.prepare(`DELETE FROM ingest_kept_duplicates WHERE watcher_id=?
              AND fingerprint NOT IN (SELECT value FROM json_each(?))`).run(id, keys);
          }
          const added = toNumber(this.db.prepare(`INSERT OR IGNORE INTO ingest_kept_duplicates(watcher_id,fingerprint)
            SELECT ?,value FROM json_each(?)`).run(id,keys).changes);
          return result.duplicateCount - retainedKeys.size + added;
        });
        const otherDuplicates = Math.max(0, newDuplicates - phoneUnits.filter(unit => unit.duplicate).length);
        if (otherImported || otherDuplicates || result.errorCount) {
          recordTransfer(this.db, {
            source: 'inbox', watcherId: id, deviceName: String(row.name),
            status: result.errorCount ? (otherImported || otherDuplicates ? 'partial' : 'failed') : 'success',
            importedCount: otherImported, duplicateCount: otherDuplicates,
            errorCount: result.errorCount, bytes: result.importedBytes - phoneUnits.reduce((n, unit) => unit.duplicate ? n : n + unit.bytes, 0),
          });
        }
        if (phone.failed) {
          result.errors.push(`上传助手有 ${phone.failed} 项未能匹配原件或更新相册，请核对后重试`);
          result.errorCount += phone.failed;
        }
        const trashedDuplicateCount = result.trashedDuplicateCount ?? 0;
        let cleanedRetainedCount = 0;
        let removedEmptyDirCount = 0;
        if (!wasCancelled) {
          this.setRunProgress(id, { phase: 'cleaning', currentFile: null });
          try {
            const cleanupStats = await cleanIngestDirectories(
              this.db,
              source,
              result.importedCount > 0 || trashedDuplicateCount > 0,
              {
                signal: controller.signal,
                handoffFiles,
                cleanRetained: !handoffFiles || (handoffFiles.size > 0 && phone.linked > 0 && !phone.failed),
              },
            );
            cleanedRetainedCount = cleanupStats.cleanedRetainedCount;
            removedEmptyDirCount = cleanupStats.removedEmptyDirCount;
            for (const cleanupErr of cleanupStats.errors) {
              result.errorCount++;
              result.errors.push(`入库后清理未完成，原件已保留，请检查收件箱。 ${cleanupErr}`);
            }
          } catch (error) {
            if (isDiskFull(error)) diskSpace(this.cfg).reportFull();
            result.errorCount++;
            result.errors.push(`入库后清理未完成，原件已保留，请检查收件箱。 ${(error as Error).message}`);
          }
        }

        const summaryParts: string[] = [];
        if (paired) summaryParts.push(`补齐实况照片 ${paired} 组`);
        if (wasCancelled) {
          summaryParts.push('已停止');
          if (result.importedCount > 0) summaryParts.push(`新增 ${result.importedCount} 项`);
          if (result.duplicateCount > 0) {
            summaryParts.push(
              trashedDuplicateCount > 0
                ? `重复 ${result.duplicateCount} 项（已移废纸篓 ${trashedDuplicateCount} 项）`
                : `跳过重复 ${result.duplicateCount} 项`,
            );
          }
          if (result.errorCount > 0) summaryParts.push(`异常 ${result.errorCount} 项`);
        } else if (result.totalScanned === 0 && result.errorCount === 0) {
          if (phone.linked > 0) summaryParts.push(`已同步 ${phone.linked} 项手机相册与收藏`);
          if (cleanedRetainedCount > 0) summaryParts.push(`清理留底 ${cleanedRetainedCount} 项`);
          if (removedEmptyDirCount > 0) summaryParts.push(`移除 ${removedEmptyDirCount} 个空目录`);
          if (!pendingReason && summaryParts.length === 0) summaryParts.push('没有待入库的新文件');
        } else {
          summaryParts.push(`新增 ${result.importedCount} 项`);
          if (result.duplicateCount > 0) {
            summaryParts.push(
              trashedDuplicateCount > 0
                ? `重复 ${result.duplicateCount} 项（已移废纸篓 ${trashedDuplicateCount} 项）`
                : `跳过重复 ${result.duplicateCount} 项`,
            );
          }
          if (cleanedRetainedCount > 0) {
            summaryParts.push(`清理留底 ${cleanedRetainedCount} 项`);
          }
          if (result.errorCount > 0) {
            summaryParts.push(`异常 ${result.errorCount} 项`);
          }
        }
        if (pendingReason && !wasCancelled) summaryParts.push(pendingReason);
        if (opts.isAutoTrigger && ordinary) summaryParts.push(`已保留 ${ordinary} 项收件箱原件`);
        const statusText = summaryParts.join(' · ');
        const lastError =
          result.errors.length > 0 ? result.errors.slice(0, 3).join('；') : null;

        const doneIso = new Date().toISOString();
        this.db
          .prepare(
            `
            UPDATE ingest_watchers
            SET last_run_at = ?, last_status = ?, last_error = ?,
                total_duplicates = total_duplicates + ?,
                retry_pending = ?,
                updated_at = ?
            WHERE id = ?
            `,
          )
          .run(
            doneIso,
            statusText,
            lastError,
            newDuplicates,
            Number(!wasCancelled && (this.rerunNeeded.has(id) || !!(opts.isAutoTrigger && pendingReason))),
            doneIso,
            id,
          );

        if (
          result.importedCount > 0 ||
          newDuplicates > 0 ||
          result.errorCount > 0 ||
          phone.linked > 0 ||
          paired > 0 ||
          cleanedRetainedCount > 0 ||
          removedEmptyDirCount > 0 ||
          wasCancelled
        ) {
          this.runs.recordRunLog(id, {
            ranAt: doneIso,
            status: statusText,
            importedCount: result.importedCount,
            duplicateCount: newDuplicates,
            trashedDuplicateCount,
            errorCount: result.errorCount,
            importedBytes: result.importedBytes,
            errorMessage: lastError,
          });
        }

        if ((result.importedCount > 0 || paired > 0) && autoIndexAi && this.ai) {
          void this.ai.queueAutoIndexForNewMedia().catch((aiErr) => {
            console.warn('[auto-ingest] Background AI indexing trigger failed:', aiErr);
          });
        }

        if (result.importedCount > 0 || trashedDuplicateCount > 0 || phone.linked || paired) {
          this.emit('ingested', {
            watcherId: id,
            targetLibraryId,
            importedCount: result.importedCount,
            duplicateCount: result.duplicateCount,
            trashedDuplicateCount,
          } satisfies AutoIngestEvent);
        }

        this.runProgress.delete(id);
        const updated = this.getWatcher(id) ?? this.rules.mapWatcherRow(row);
        return {
          watcher: { ...updated, isRunning: false, progress: null },
          cancelled: wasCancelled,
          deferred: !!pendingReason && !wasCancelled && !result.totalScanned && !result.errorCount && !phone.linked,
          deferredReason: pendingReason ?? undefined,
          cleanedRetainedCount,
          removedEmptyDirCount,
          totalScanned: result.totalScanned,
          importedCount: result.importedCount,
          duplicateCount: result.duplicateCount,
          trashedDuplicateCount,
          skippedUnsupported: result.skippedUnsupported,
          errorCount: result.errorCount,
          importedBytes: result.importedBytes,
          errors: result.errors,
        };
      } catch (err) {
        // Trip the guard before even a best-effort history write.
        if (isDiskFull(err)) diskSpace(this.cfg).reportFull();
        recordTransfer(this.db, {
          source: 'inbox', watcherId: id, deviceName: String(row.name),
          status: completed ? 'partial' : 'failed', importedCount: ordinary, bytes: ordinaryBytes, duplicateCount: 0, errorCount: 1,
        });
        if (diskSpace(this.cfg).blocked) throw err;
        const msg = (err as Error).message || '自动入库失败';
        const errIso = new Date().toISOString();
        try {
          const partialStatus = completed ? `已入库 ${completed} 项，后续入库中断` : '执行失败';
          this.db
            .prepare(
              `UPDATE ingest_watchers SET last_run_at = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
            )
            .run(errIso, partialStatus, msg, errIso, id);
          this.runs.recordRunLog(id, {
            ranAt: errIso,
            status: partialStatus,
            importedCount: completed,
            duplicateCount: 0,
            trashedDuplicateCount: 0,
            errorCount: 1,
            importedBytes: completedBytes,
            errorMessage: msg,
          });
        } catch {
          // watcher may have been deleted concurrently
          debugFallback('autoIngest.updateWatcher');
        }
        throw err;
      } finally {
        await source?.close().catch(error => console.warn('[auto-ingest] Source close failed:', error));
        this.runControllers.delete(id);
        this.runProgress.delete(id);
        this.runningWatchers.delete(id);
        this.runningPromises.delete(id);
        this.schedulePendingRun(id);
      }
    })();

    this.runningPromises.set(id, runPromise);
    return runPromise;
  }

  stopAll(): Promise<void> {
    this.closed = true;
    return this.stopTask ??= this.drainAll();
  }

  private async drainAll(): Promise<void> {
    if (this.mountRecoveryTimer) {
      clearInterval(this.mountRecoveryTimer);
      this.mountRecoveryTimer = undefined;
    }
    for (const timer of this.pollTimers.values()) {
      clearInterval(timer);
    }
    this.pollTimers.clear();
    for (const timer of this.queueTimers.values()) {
      clearInterval(timer);
    }
    this.queueTimers.clear();
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.rerunNeeded.clear();
    this.deferAttempts.clear();
    const closers: Array<Promise<void>> = [];
    for (const w of this.watchers.values()) {
      closers.push(Promise.resolve().then(() => w.close()).catch(() => debugFallback('autoIngest.drainWatcher')));
    }
    this.watchers.clear();
    this.attachments.clear();
    await Promise.all([...closers, ...this.closing, ...this.draining.values()]);
    if (this.runningPromises.size > 0 || this.proofTasks.size > 0) {
      await Promise.allSettled([...this.runningPromises.values(), ...this.proofTasks]);
    }
  }
}
