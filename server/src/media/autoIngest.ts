import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { canonicalTargetBestEffort } from './canonicalPath.js';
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
  IngestRunLogItem,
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
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import {
  canonicalizeLibraryFolderPathById,
  getBlockingLockForFolder,
  isCaseInsensitiveDirectory,
} from './folderPrivacy.js';
import { ImportSource } from './importSource.js';
import { completeInboxSnapshot, copiedSources } from './inboxDelivery.js';
import {
  cleanIngestDirectories,
  executeSafeSourceCleanup,
  handoffFileKey,
  inspectSafeSourceCleanup,
  inspectTransferActivity,
  isActiveTransferEntry,
} from './sourceCleanup.js';
import {
  completeTransferRequests,
  pendingTransfers,
  phoneDelivery,
  TRANSFER_QUEUE,
  TRANSFER_REQUEST_NAME_RE,
  watchIgnored,
  type IngestedUnit,
} from './transferIngest.js';
import { recordTransfer } from '../transferHistory.js';
import {
  assertNotOverlappingRegisteredLibraries,
  executeLocalImport,
} from './importer.js';
import { rootAttachment, rootAvailable, rootIdentity } from './libraryRoots.js';
import { isPathWithinAllowedRoots } from './osTrash.js';
import type { ScanManager } from './scanner.js';

export { cleanIngestDirectories, isActiveTransferEntry };

const MAX_AUTO_DEFER_RETRIES = 60;

export function normalizePollIntervalSec(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(3600, Math.max(30, Math.trunc(n)));
}

export function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const aReal = canonicalTargetBestEffort(aRaw);
  const bReal = canonicalTargetBestEffort(bRaw);
  const ci = isCaseInsensitiveDirectory(aReal) || isCaseInsensitiveDirectory(bReal);
  const a = ci ? privacyCaseFold(aReal) : aReal;
  const b = ci ? privacyCaseFold(bReal) : bReal;
  const relAB = path.relative(a, b);
  if (
    relAB === '' ||
    (!path.isAbsolute(relAB) && relAB !== '..' && !relAB.startsWith('..' + path.sep))
  ) {
    return true;
  }
  const relBA = path.relative(b, a);
  return (
    relBA === '' ||
    (!path.isAbsolute(relBA) && relBA !== '..' && !relBA.startsWith('..' + path.sep))
  );
}

export function assertNotOverlappingIngestWatchers(
  db: DatabaseSync,
  candidatePath: string,
  excludeWatcherId?: number,
): void {
  const rows = db
    .prepare('SELECT id, name, source_path FROM ingest_watchers')
    .all() as Array<{ id: number | bigint; name: string; source_path: string }>;
  for (const row of rows) {
    if (excludeWatcherId !== undefined && toNumber(row.id) === excludeWatcherId) {
      continue;
    }
    if (pathsOverlap(candidatePath, String(row.source_path))) {
      throw new FolderOperationError(
        `该目录与自动收件箱「${row.name}」存在重叠或包含关系，请选择独立的目录`,
        409,
      );
    }
  }
}

function countPendingTransferFilesSync(sourcePath: string): number {
  try {
    const entries = fs.readdirSync(path.join(sourcePath, TRANSFER_QUEUE), { withFileTypes: true });
    let count = 0;
    for (const ent of entries) {
      if (ent.isFile() && TRANSFER_REQUEST_NAME_RE.test(ent.name)) count++;
    }
    return count;
  } catch {
    return 0;
  }
}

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
  private cfg: AppConfig;
  private scanner: ScanManager;
  private ai?: AiManager;
  private settleDelayMs: number;
  private minFileAgeMs: number;
  private awaitWriteStabilityMs: number;
  private watchers = new Map<number, { close(): void | Promise<void> }>();
  private pollTimers = new Map<number, NodeJS.Timeout>();
  private debounceTimers = new Map<number, NodeJS.Timeout>();
  private runningWatchers = new Set<number>();
  private runningPromises = new Map<number, Promise<unknown>>();
  private runControllers = new Map<number, AbortController>();
  private runProgress = new Map<number, IngestWatcherProgress>();
  private deferAttempts = new Map<number, number>();
  private rerunNeeded = new Set<number>();
  private mountRecoveryTimer?: NodeJS.Timeout;
  private closed = false;
  private stopTask?: Promise<void>;
  private draining = new Map<number, Promise<void>>();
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
    this.cfg = cfg;
    this.scanner = scanner;
    this.ai = opts.ai;
    this.settleDelayMs = opts.settleDelayMs ?? 4500;
    this.minFileAgeMs = opts.minFileAgeMs ?? 2000;
    this.awaitWriteStabilityMs = opts.awaitWriteStabilityMs ?? 2500;
  }

  private getRecentRuns(watcherId: number, limit = 10): IngestRunLogItem[] {
    const rows = this.db
      .prepare(
        `
        SELECT id, watcher_id, ran_at, status, imported_count, duplicate_count,
               trashed_duplicate_count, error_count, imported_bytes, error_message
        FROM ingest_runs
        WHERE watcher_id = ?
        ORDER BY id DESC
        LIMIT ?
        `,
      )
      .all(watcherId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: toNumber(r.id),
      watcherId: toNumber(r.watcher_id),
      ranAt: String(r.ran_at),
      status: String(r.status),
      importedCount: toNumber(r.imported_count),
      duplicateCount: toNumber(r.duplicate_count),
      trashedDuplicateCount: toNumber(r.trashed_duplicate_count),
      errorCount: toNumber(r.error_count),
      importedBytes: toNumber(r.imported_bytes),
      errorMessage: r.error_message == null ? null : String(r.error_message),
    }));
  }

  private recordRunLog(
    watcherId: number,
    entry: {
      ranAt: string;
      status: string;
      importedCount: number;
      duplicateCount: number;
      trashedDuplicateCount: number;
      errorCount: number;
      importedBytes: number;
      errorMessage: string | null;
    },
  ): void {
    this.db
      .prepare(
        `
        INSERT INTO ingest_runs (
          watcher_id, ran_at, status, imported_count, duplicate_count,
          trashed_duplicate_count, error_count, imported_bytes, error_message
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        watcherId,
        entry.ranAt,
        entry.status,
        entry.importedCount,
        entry.duplicateCount,
        entry.trashedDuplicateCount,
        entry.errorCount,
        entry.importedBytes,
        entry.errorMessage,
      );
    this.db
      .prepare(
        `
        DELETE FROM ingest_runs
        WHERE watcher_id = ?
          AND id NOT IN (
            SELECT id FROM ingest_runs WHERE watcher_id = ? ORDER BY id DESC LIMIT 30
          )
        `,
      )
      .run(watcherId, watcherId);
  }

  private getRecentRunsByWatchers(limitPerWatcher = 10): Map<number, IngestRunLogItem[]> {
    const rows = this.db
      .prepare(
        `
        SELECT id, watcher_id, ran_at, status, imported_count, duplicate_count,
               trashed_duplicate_count, error_count, imported_bytes, error_message
        FROM (
          SELECT id, watcher_id, ran_at, status, imported_count, duplicate_count,
                 trashed_duplicate_count, error_count, imported_bytes, error_message,
                 ROW_NUMBER() OVER (PARTITION BY watcher_id ORDER BY id DESC) AS rn
          FROM ingest_runs
        )
        WHERE rn <= ?
        ORDER BY watcher_id ASC, id DESC
        `,
      )
      .all(limitPerWatcher) as Array<Record<string, unknown>>;
    const byWatcher = new Map<number, IngestRunLogItem[]>();
    for (const r of rows) {
      const wid = toNumber(r.watcher_id);
      const list = byWatcher.get(wid) ?? [];
      list.push({
        id: toNumber(r.id),
        watcherId: wid,
        ranAt: String(r.ran_at),
        status: String(r.status),
        importedCount: toNumber(r.imported_count),
        duplicateCount: toNumber(r.duplicate_count),
        trashedDuplicateCount: toNumber(r.trashed_duplicate_count),
        errorCount: toNumber(r.error_count),
        importedBytes: toNumber(r.imported_bytes),
        errorMessage: r.error_message == null ? null : String(r.error_message),
      });
      byWatcher.set(wid, list);
    }
    return byWatcher;
  }

  private getKeptDuplicateCounts(): Map<number, number> {
    const rows = this.db
      .prepare('SELECT watcher_id, COUNT(*) AS cnt FROM ingest_kept_duplicates GROUP BY watcher_id')
      .all() as Array<{ watcher_id: number | bigint; cnt: number | bigint }>;
    const map = new Map<number, number>();
    for (const r of rows) map.set(toNumber(r.watcher_id), toNumber(r.cnt));
    return map;
  }

  private getKeptDuplicateCount(watcherId: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM ingest_kept_duplicates WHERE watcher_id = ?')
      .get(watcherId) as { cnt?: number | bigint } | undefined;
    return toNumber(row?.cnt);
  }

  private setRunProgress(id: number, patch: Partial<IngestWatcherProgress>): void {
    const existing = this.runProgress.get(id);
    if (!existing) return;
    this.runProgress.set(id, { ...existing, ...patch });
  }

  private mapWatcherRow(
    row: Record<string, unknown>,
    preloadedRuns?: IngestRunLogItem[],
    preloadedKeptDuplicates?: number,
  ): IngestWatcher {
    const id = toNumber(row.id);
    const sourcePath = String(row.source_path);
    const targetRoot = String(row.target_root_path ?? '');
    const targetIdentity =
      row.target_root_identity == null ? null : String(row.target_root_identity);
    let isSourceOnline = false;
    try {
      isSourceOnline = fs.statSync(sourcePath).isDirectory();
    } catch {
      isSourceOnline = false;
    }
    const isTargetOnline = Boolean(
      targetRoot && rootAvailable(targetRoot, targetIdentity),
    );
    return {
      id,
      name: String(row.name),
      sourcePath,
      targetLibraryId: toNumber(row.target_library_id),
      targetLibraryName: String(row.target_library_name ?? ''),
      targetFolderPath: String(row.target_folder_path ?? ''),
      structureMode: String(row.structure_mode) as IngestStructureMode,
      duplicateAction: String(row.duplicate_action) as IngestDuplicateAction,
      autoIndexAi: row.auto_index_ai === undefined ? true : toNumber(row.auto_index_ai) === 1,
      pollIntervalSec: row.poll_interval_sec === undefined ? 0 : toNumber(row.poll_interval_sec),
      enabled: toNumber(row.enabled) === 1,
      isSourceOnline,
      isTargetOnline,
      isRunning: this.runningWatchers.has(id),
      keptDuplicateCount: preloadedKeptDuplicates ?? this.getKeptDuplicateCount(id),
      pendingTransferCount: isSourceOnline ? countPendingTransferFilesSync(sourcePath) : 0,
      progress: this.runProgress.get(id) ?? null,
      lastRunAt: row.last_run_at == null ? null : String(row.last_run_at),
      lastStatus: row.last_status == null ? null : String(row.last_status),
      lastError: row.last_error == null ? null : String(row.last_error),
      totalImported: toNumber(row.total_imported),
      totalDuplicates: toNumber(row.total_duplicates),
      recentRuns: preloadedRuns ?? this.getRecentRuns(id, 10),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private getWatcherRow(id: number): Record<string, unknown> | undefined {
    return this.db
      .prepare(
        `
        SELECT w.*, l.name AS target_library_name, l.root_path AS target_root_path, l.root_identity AS target_root_identity
        FROM ingest_watchers w
        JOIN libraries l ON l.id = w.target_library_id
        WHERE w.id = ?
        `,
      )
      .get(id) as Record<string, unknown> | undefined;
  }

  listWatchers(): IngestWatcher[] {
    const rows = this.db
      .prepare(
        `
        SELECT w.*, l.name AS target_library_name, l.root_path AS target_root_path, l.root_identity AS target_root_identity
        FROM ingest_watchers w
        JOIN libraries l ON l.id = w.target_library_id
        ORDER BY w.id ASC
        `,
      )
      .all() as Array<Record<string, unknown>>;
    const runsByWatcher = this.getRecentRunsByWatchers(10);
    const keptByWatcher = this.getKeptDuplicateCounts();
    return rows.map((r) => {
      const wid = toNumber(r.id);
      return this.mapWatcherRow(r, runsByWatcher.get(wid) ?? [], keptByWatcher.get(wid) ?? 0);
    });
  }

  getWatcher(id: number): IngestWatcher | null {
    const row = this.getWatcherRow(id);
    return row ? this.mapWatcherRow(row) : null;
  }

  private validateTarget(
    targetLibraryId: number,
    rawTargetFolderPath: string,
  ): { targetLibraryId: number; canonicalFolder: string } {
    if (!Number.isInteger(targetLibraryId) || targetLibraryId <= 0) {
      throw new FolderOperationError('请选择目标图库目录', 400);
    }
    const lib = this.db
      .prepare('SELECT id, root_path, root_identity FROM libraries WHERE id = ?')
      .get(targetLibraryId) as
      | { id: number | bigint; root_path: string; root_identity: string | null }
      | undefined;
    if (!lib) {
      throw new FolderOperationError('目标图库不存在', 404);
    }
    const canonicalFolder = rawTargetFolderPath.trim()
      ? canonicalizeLibraryFolderPathById(
          this.db,
          targetLibraryId,
          rawTargetFolderPath.trim(),
        )
      : '';
    if (getBlockingLockForFolder(this.db, targetLibraryId, canonicalFolder)) {
      throw new FolderOperationError(
        '目标文件夹已上锁，自动收件箱不支持投递到上锁目录',
        403,
      );
    }
    return { targetLibraryId, canonicalFolder };
  }

  createWatcher(input: IngestWatcherCreateRequest): IngestWatcher {
    const rawSource = String(input.sourcePath ?? '').trim();
    if (!rawSource) {
      throw new FolderOperationError('请提供自动收件箱目录路径', 400);
    }
    const resolved = path.resolve(rawSource);
    if (!isPathWithinAllowedRoots(resolved, this.cfg.allowedRoots)) {
      throw new FolderOperationError(
        '该收件箱目录不在允许访问的根目录白名单内',
        403,
      );
    }
    let canonicalSource: string;
    try {
      const st = fs.statSync(resolved);
      if (!st.isDirectory()) {
        throw new FolderOperationError('该路径不是文件夹', 400);
      }
      fs.accessSync(resolved, fs.constants.R_OK | fs.constants.W_OK);
      canonicalSource = fs.realpathSync.native(resolved);
    } catch (err) {
      if (err instanceof FolderOperationError) throw err;
      throw new FolderOperationError('收件箱目录不存在或缺少读写权限', 400);
    }
    if (!isPathWithinAllowedRoots(canonicalSource, this.cfg.allowedRoots)) {
      throw new FolderOperationError(
        '收件箱目录的实际位置不在允许访问的根目录内',
        403,
      );
    }

    assertNotOverlappingRegisteredLibraries(
      this.db,
      canonicalSource,
      '自动收件箱目录',
    );
    assertNotOverlappingIngestWatchers(this.db, canonicalSource);

    const { targetLibraryId, canonicalFolder } = this.validateTarget(
      Number(input.targetLibraryId),
      String(input.targetFolderPath ?? ''),
    );

    const structureMode: IngestStructureMode =
      input.structureMode === 'flat' ||
      input.structureMode === 'preserve' ||
      input.structureMode === 'by_month'
        ? input.structureMode
        : 'by_month';
    const duplicateAction: IngestDuplicateAction =
      input.duplicateAction === 'trash' ? 'trash' : 'keep';
    const autoIndexAi = input.autoIndexAi !== false;
    const pollIntervalSec = normalizePollIntervalSec(input.pollIntervalSec);
    const enabled = input.enabled !== false;
    const name =
      String(input.name ?? '').trim() ||
      path.basename(canonicalSource) ||
      '手机照片收件箱';
    const nowIso = new Date().toISOString();

    const res = this.db
      .prepare(
        `
        INSERT INTO ingest_watchers (
          name, source_path, source_identity, target_library_id, target_folder_path,
          structure_mode, duplicate_action, auto_index_ai, poll_interval_sec, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        name,
        canonicalSource,
        rootIdentity(canonicalSource),
        targetLibraryId,
        canonicalFolder,
        structureMode,
        duplicateAction,
        autoIndexAi ? 1 : 0,
        pollIntervalSec,
        enabled ? 1 : 0,
        nowIso,
        nowIso,
      );

    const id = toNumber(res.lastInsertRowid);
    if (enabled && !this.closed) {
      this.watchEntry(id, canonicalSource, pollIntervalSec);
    }
    return this.getWatcher(id)!;
  }

  updateWatcher(id: number, patch: IngestWatcherUpdateRequest): IngestWatcher {
    const existing = this.getWatcherRow(id);
    if (!existing) {
      throw new FolderOperationError('自动收件箱规则不存在', 404);
    }
    const nextLibId =
      patch.targetLibraryId !== undefined
        ? Number(patch.targetLibraryId)
        : toNumber(existing.target_library_id);
    const nextRawFolder =
      patch.targetFolderPath !== undefined
        ? String(patch.targetFolderPath)
        : String(existing.target_folder_path ?? '');
    const { targetLibraryId, canonicalFolder } = this.validateTarget(
      nextLibId,
      nextRawFolder,
    );

    const nextName =
      patch.name !== undefined
        ? String(patch.name).trim() || String(existing.name)
        : String(existing.name);
    const nextStructure: IngestStructureMode =
      patch.structureMode === 'flat' ||
      patch.structureMode === 'preserve' ||
      patch.structureMode === 'by_month'
        ? patch.structureMode
        : (String(existing.structure_mode) as IngestStructureMode);
    const nextDupAction: IngestDuplicateAction =
      patch.duplicateAction === 'trash' || patch.duplicateAction === 'keep'
        ? patch.duplicateAction
        : (String(existing.duplicate_action) as IngestDuplicateAction);
    const nextAutoIndexAi =
      patch.autoIndexAi !== undefined
        ? Boolean(patch.autoIndexAi)
        : existing.auto_index_ai === undefined
          ? true
          : toNumber(existing.auto_index_ai) === 1;
    const nextPollIntervalSec =
      patch.pollIntervalSec !== undefined
        ? normalizePollIntervalSec(patch.pollIntervalSec)
        : existing.poll_interval_sec === undefined
          ? 0
          : toNumber(existing.poll_interval_sec);
    const nextEnabled =
      patch.enabled !== undefined
        ? Boolean(patch.enabled)
        : toNumber(existing.enabled) === 1;
    const nowIso = new Date().toISOString();

    this.db
      .prepare(
        `
        UPDATE ingest_watchers
        SET name = ?, target_library_id = ?, target_folder_path = ?,
            structure_mode = ?, duplicate_action = ?, auto_index_ai = ?, poll_interval_sec = ?, enabled = ?, updated_at = ?
        WHERE id = ?
        `,
      )
      .run(
        nextName,
        targetLibraryId,
        canonicalFolder,
        nextStructure,
        nextDupAction,
        nextAutoIndexAi ? 1 : 0,
        nextPollIntervalSec,
        nextEnabled ? 1 : 0,
        nowIso,
        id,
      );

    if (nextEnabled && !this.closed) {
      this.watchEntry(id, String(existing.source_path), nextPollIntervalSec);
    } else {
      void this.unwatchEntry(id);
    }

    return this.getWatcher(id)!;
  }

  private drainWatcher(id: number): Promise<void> {
    const pending = this.draining.get(id);
    if (pending) return pending;
    this.rerunNeeded.delete(id);
    this.deferAttempts.delete(id);
    const close = this.unwatchEntry(id);
    const task = Promise.allSettled([close, this.runningPromises.get(id)]).then(() => {
      this.draining.delete(id);
    });
    this.draining.set(id, task);
    return task;
  }

  async deleteWatcher(id: number): Promise<boolean> {
    if (!this.getWatcherRow(id)) return false;
    await this.drainWatcher(id);
    return this.db.prepare('DELETE FROM ingest_watchers WHERE id = ?').run(id).changes > 0;
  }

  async stopWatchersForLibrary(libraryId: number): Promise<void> {
    const rows = this.db.prepare('SELECT id FROM ingest_watchers WHERE target_library_id = ?').all(libraryId);
    await Promise.all(rows.map(row => this.drainWatcher(toNumber(row.id))));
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
          this.scheduleWatcherRun(id, this.settleDelayMs);
        }
      }
    } catch {
      // ignore during shutdown/db close
    }
  }

  async syncWatchers(): Promise<void> {
    const activeIds = new Set<number>();
    const rows = this.db
      .prepare('SELECT id, source_path, enabled, poll_interval_sec FROM ingest_watchers')
      .all() as Array<{ id: number | bigint; source_path: string; enabled: number | bigint; poll_interval_sec?: number | bigint }>;
    for (const row of rows) {
      const id = toNumber(row.id);
      if (toNumber(row.enabled) === 1 && !this.closed) {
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
    if (!attachment) return;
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
      const trigger = () => {
        if (this.closed || this.db.isOpen === false || this.watchers.get(id) !== watcher) return;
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
      watcher.on('add', trigger);
      watcher.on('change', trigger);
      watcher.once('ready', () => {
        if (this.closed || this.db.isOpen === false || this.watchers.get(id) !== watcher) return;
        // Never sweep pre-existing files on a newly configured watch-only inbox.
        if (this.getWatcherRow(id)?.retry_pending || countPendingTransferFilesSync(sourcePath)) trigger();
      });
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
    const timer = this.debounceTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(id);
    }
    const existing = this.watchers.get(id);
    if (existing) {
      this.watchers.delete(id);
      this.attachments.delete(id);
      const done = Promise.resolve().then(() => existing.close()).catch(() => {});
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
    if (this.closed || this.draining.has(id) || !this.getWatcherRow(id)?.enabled) return;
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
    if (!this.getWatcherRow(id)) {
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
    const row = this.getWatcherRow(id);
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
    const row = this.getWatcherRow(id);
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
          this.recordRunLog(id, {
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
        const updated = this.getWatcher(id) ?? this.mapWatcherRow(row);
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
    const row = this.getWatcherRow(id);
    if (!row) {
      throw new FolderOperationError('自动收件箱规则不存在', 404);
    }
    if (this.runningWatchers.has(id)) {
      if (opts.isAutoTrigger) {
        this.rerunNeeded.add(id);
        return {
          watcher: this.mapWatcherRow(row),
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
        assertNotOverlappingRegisteredLibraries(this.db, source.root, '自动收件箱目录');
        if (!row.source_identity) {
          this.db.prepare('UPDATE ingest_watchers SET source_identity = ? WHERE id = ? AND source_identity IS NULL').run(identity, id);
        }
        const activity = await inspectTransferActivity(
          source,
          opts.ignoreMinAge ? 0 : this.minFileAgeMs,
          Boolean(opts.ignoreMinAge) || (this.deferAttempts.get(id) ?? 0) >= 2,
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
          const updated = this.getWatcher(id) ?? this.mapWatcherRow(row);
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

        const incoming = await pendingTransfers(source, activity.youngRelPaths);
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
          this.recordRunLog(id, {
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
        const updated = this.getWatcher(id) ?? this.mapWatcherRow(row);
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
          this.recordRunLog(id, {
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
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.rerunNeeded.clear();
    this.deferAttempts.clear();
    const closers: Array<Promise<void>> = [];
    for (const w of this.watchers.values()) {
      closers.push(Promise.resolve().then(() => w.close()).catch(() => {}));
    }
    this.watchers.clear();
    this.attachments.clear();
    await Promise.all([...closers, ...this.closing, ...this.draining.values()]);
    if (this.runningPromises.size > 0) {
      await Promise.allSettled(Array.from(this.runningPromises.values()));
    }
  }
}
