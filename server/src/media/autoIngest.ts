import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { watch } from 'chokidar';
import type { AppConfig } from '../config.js';
import { diskSpace, isDiskFull } from '../services/diskSpace.js';
import type { AiManager } from '../ai/aiManager.js';
import { toNumber } from '../db/connection.js';
import type {
  IngestDuplicateAction,
  IngestRunLogItem,
  IngestRunResult,
  IngestStructureMode,
  IngestWatcher,
  IngestWatcherCreateRequest,
  IngestWatcherUpdateRequest,
} from '../types.js';
import { FolderOperationError } from './folderAlbums.js';
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import {
  canonicalizeLibraryFolderPathById,
  getBlockingLockForFolder,
  isCaseInsensitiveDirectory,
} from './folderPrivacy.js';
import { classifyFile } from './formats.js';
import { captureImportEntry, ImportSource } from './importSource.js';
import { fileIdentity } from './hash.js';
import { completeTransferRequests, pendingTransfers, TRANSFER_QUEUE, watchIgnored, type IngestedUnit } from './transferIngest.js';
import { recordTransfer } from '../transferHistory.js';
import {
  assertNotOverlappingRegisteredLibraries,
  executeLocalImport,
} from './importer.js';
import { rootAvailable, rootIdentity } from './libraryRoots.js';
import { isPathWithinAllowedRoots } from './osTrash.js';
import type { ScanManager } from './scanner.js';

const ACTIVE_TRANSFER_PATTERNS = [
  /\.(part|tmp|temp|crdownload|download|uploading|photosync|filepart|!ut|partial)$/i,
  /^\.syncthing\./i,
  /^\.lumina-export-/i,
  /\.sb-[0-9a-f]+-[a-z0-9]+$/i,
];

export function isActiveTransferEntry(name: string): boolean {
  return ACTIVE_TRANSFER_PATTERNS.some((re) => re.test(name));
}

const STALE_TEMP_FILE_MS = 24 * 3600_000;
const MAX_AUTO_DEFER_RETRIES = 60;

export function normalizePollIntervalSec(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(3600, Math.max(30, Math.trunc(n)));
}

function pathsOverlap(aRaw: string, bRaw: string): boolean {
  const aReal = fs.existsSync(aRaw) ? fs.realpathSync.native(aRaw) : path.resolve(aRaw);
  const bReal = fs.existsSync(bRaw) ? fs.realpathSync.native(bRaw) : path.resolve(bRaw);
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

interface TransferActivityInspection {
  tempDeferredReason: string | null;
  youngRelPaths: Set<string>;
  readyMediaCount: number;
  newestYoungName: string | null;
}

async function inspectTransferActivity(
  source: ImportSource,
  minFileAgeMs: number,
  ignoreStaleTemp = false,
): Promise<TransferActivityInspection> {
  const now = Date.now();
  const youngRelPaths = new Set<string>();
  const mediaByDir = new Map<string, Array<{ rel: string; name: string; stemLower: string; young: boolean }>>();
  let newestYoungName: string | null = null;
  let newestYoungMtime = -1;

  const walk = async (dir: string, rel: string, depth: number): Promise<string | null> => {
    if (depth > 10) return null;
    const entries = await fsPromises
      .readdir(dir, { withFileTypes: true })
      .catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (isActiveTransferEntry(entry.name)) {
        if (ignoreStaleTemp) {
          const st = await fsPromises.lstat(full).catch(() => null);
          if (st && now - st.mtimeMs >= STALE_TEMP_FILE_MS) {
            continue;
          }
        }
        return `检测到传输中的临时文件 (${entry.name})，已延后入库`;
      }
      if (entry.name.startsWith('.')) continue;
      const child = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        source.rememberDirectory(child, await fsPromises.lstat(full, { bigint: true }));
        const hit = await source.withDirectory(child, pinned => walk(pinned, child, depth + 1));
        if (hit) return hit;
      } else if (entry.isFile() && minFileAgeMs > 0 && classifyFile(entry.name)) {
        const st = await fsPromises.lstat(full).catch(() => null);
        const young = Boolean(st && now - st.mtimeMs < minFileAgeMs);
        if (young && st && st.mtimeMs >= newestYoungMtime) {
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
  const tempDeferredReason = await source.withDirectory('', pinned => walk(pinned, '', 0));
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

async function cleanIngestDirectories(db: DatabaseSync, source: ImportSource, prune: boolean) {
  const hasHash = db.prepare(`
    SELECT 1 FROM media WHERE full_hash = ? AND deleted_at IS NULL
    UNION ALL
    SELECT 1 FROM live_fingerprints lf JOIN media m ON m.id = lf.media_id
    WHERE lf.motion_hash = ? AND m.deleted_at IS NULL LIMIT 1`);
  async function walk(dir: string, relative: string, depth: number): Promise<void> {
    if (depth > 10) return;
    for (const entry of await fsPromises.readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const retained = entry.name.startsWith('.lumina-retained-original-');
      if (!retained && entry.name.startsWith('.')) continue;
      const name = path.join(dir, entry.name);
      const child = relative ? relative + '/' + entry.name : entry.name;
      const expected = await fsPromises.lstat(name, { bigint: true });
      source.rememberDirectory(child, expected);
      await source.withDirectory(child, async pinned => {
        if (!retained) return walk(pinned, child, depth + 1);
        for (const original of await fsPromises.readdir(pinned, { withFileTypes: true })) {
          if (!original.isFile()) continue;
          const file = path.join(pinned, original.name);
          const st = await fsPromises.lstat(file, { bigint: true });
          const pin = await source.pin(file, st);
          let hash: string;
          try { hash = (await fileIdentity(pin.path)).hash; } finally { await pin.close(); }
          if (hasHash.get(hash, hash)) {
            await captureImportEntry(source, file, st, hash, captured => fsPromises.unlink(captured));
          }
        }
      });
      if (retained || prune) await fsPromises.rmdir(name).catch(() => {});
    }
  }
  await source.withDirectory('', dir => walk(dir, '', 0));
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
  private deferAttempts = new Map<number, number>();
  private rerunNeeded = new Set<number>();
  private mountRecoveryTimer?: NodeJS.Timeout;
  private closed = false;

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

  private mapWatcherRow(
    row: Record<string, unknown>,
    preloadedRuns?: IngestRunLogItem[],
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
    return rows.map((r) => this.mapWatcherRow(r, runsByWatcher.get(toNumber(r.id)) ?? []));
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
        '目标文件夹已加密，自动收件箱不支持投递到加密目录',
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

  async deleteWatcher(id: number): Promise<boolean> {
    const existing = this.getWatcherRow(id);
    if (!existing) return false;
    await this.unwatchEntry(id);
    this.rerunNeeded.delete(id);
    this.deferAttempts.delete(id);
    const inFlight = this.runningPromises.get(id);
    if (inFlight) {
      await inFlight.catch(() => {});
    }
    this.db.prepare('DELETE FROM ingest_watchers WHERE id = ?').run(id);
    return true;
  }

  async stopWatchersForLibrary(libraryId: number): Promise<void> {
    const rows = this.db
      .prepare('SELECT id FROM ingest_watchers WHERE target_library_id = ?')
      .all(libraryId) as Array<{ id: number | bigint }>;
    for (const row of rows) {
      const id = toNumber(row.id);
      await this.unwatchEntry(id);
      this.rerunNeeded.delete(id);
      this.deferAttempts.delete(id);
      const inFlight = this.runningPromises.get(id);
      if (inFlight) {
        await inFlight.catch(() => {});
      }
    }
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
        if (!this.watchers.has(id) && fs.existsSync(sourcePath)) {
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
    void this.unwatchEntry(id);
    if (!fs.existsSync(sourcePath)) return;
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
        if (this.closed) return;
        this.deferAttempts.delete(id);
        this.scheduleWatcherRun(id);
      };
      watcher.on('add', trigger);
      watcher.on('change', trigger);
      watcher.once('ready', () => {
        // Resume a pending phone handoff even if the receiver committed while
        // Lumina was stopped. Leave ordinary watch-only inbox behavior intact.
        if (fs.existsSync(path.join(sourcePath, TRANSFER_QUEUE))) trigger();
      });
      watcher.on('error', (err) => {
        console.warn(`[auto-ingest] Watcher ${id} error:`, err);
      });
      this.watchers.set(id, watcher);
      this.configurePollTimer(id, sourcePath, pollIntervalSec);
    } catch (err) {
      console.warn(`[auto-ingest] Unable to watch ${sourcePath}:`, err);
    }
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
      try {
        await existing.close();
      } catch {
        // ignore close errors
      }
    }
  }

  private scheduleWatcherRun(id: number, delayMs = this.settleDelayMs): void {
    if (this.closed) return;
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
    if (this.closed || !this.getWatcherRow(id)?.enabled) return;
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

  async runWatcherNow(
    id: number,
    opts: { isAutoTrigger?: boolean; ignoreMinAge?: boolean } = {},
  ): Promise<IngestRunResult> {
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

    this.runningWatchers.add(id);
    this.rerunNeeded.delete(id);

    const runPromise = (async (): Promise<IngestRunResult> => {
      const nowIso = new Date().toISOString();
      let source: ImportSource | undefined;
      try {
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
          return {
            watcher: this.getWatcher(id) ?? this.mapWatcherRow(row),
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
        } else {
          this.deferAttempts.delete(id);
        }

        if (getBlockingLockForFolder(this.db, targetLibraryId, targetFolderPath)) {
          throw new FolderOperationError(
            '目标文件夹已加密，自动收件箱无法写入加密目录',
            403,
          );
        }

        const incoming = await pendingTransfers(source, activity.youngRelPaths);
        const units = new Map<string, IngestedUnit>();
        const result = await executeLocalImport(this.db, this.cfg, this.scanner, {
          onUnitImported: (rel, mediaId, duplicate, bytes, contentKey) => {
            const key = rel.normalize('NFC');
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

        const phone = await completeTransferRequests(
          this.db, source, id, targetLibraryId, units, incoming,
        );
        const otherImported = result.importedCount - phone.imported;
        const otherDuplicates = result.duplicateCount - phone.duplicates;
        if (otherImported || otherDuplicates || result.errorCount) {
          recordTransfer(this.db, {
            source: 'inbox', watcherId: id, deviceName: String(row.name),
            status: result.errorCount ? (otherImported || otherDuplicates ? 'partial' : 'failed') : 'success',
            importedCount: otherImported, duplicateCount: otherDuplicates,
            errorCount: result.errorCount, bytes: result.importedBytes - phone.bytes,
          });
        }
        if (phone.failed) {
          result.errors.push(`上传助手有 ${phone.failed} 项未能匹配原件或更新相册，请核对后重试`);
          result.errorCount += phone.failed;
        }
        const trashedDuplicateCount = result.trashedDuplicateCount ?? 0;
        if (result.importedCount > 0 || result.totalScanned > 0) {
          await cleanIngestDirectories(this.db, source, result.importedCount > 0 || trashedDuplicateCount > 0);
        }

        const summaryParts: string[] = [];
        if (result.totalScanned === 0 && result.errorCount === 0) {
          summaryParts.push('收件箱为空');
        } else {
          summaryParts.push(`新增 ${result.importedCount} 项`);
          if (result.duplicateCount > 0) {
            summaryParts.push(
              trashedDuplicateCount > 0
                ? `重复 ${result.duplicateCount} 项（已移废纸篓 ${trashedDuplicateCount} 项）`
                : `跳过重复 ${result.duplicateCount} 项`,
            );
          }
          if (result.errorCount > 0) {
            summaryParts.push(`异常 ${result.errorCount} 项`);
          }
        }
        const statusText = summaryParts.join(' · ');
        const lastError =
          result.errors.length > 0 ? result.errors.slice(0, 3).join('；') : null;

        const doneIso = new Date().toISOString();
        this.db
          .prepare(
            `
            UPDATE ingest_watchers
            SET last_run_at = ?, last_status = ?, last_error = ?,
                total_imported = total_imported + ?,
                total_duplicates = total_duplicates + ?,
                updated_at = ?
            WHERE id = ?
            `,
          )
          .run(
            doneIso,
            statusText,
            lastError,
            result.importedCount,
            result.duplicateCount,
            doneIso,
            id,
          );

        if (
          result.importedCount > 0 ||
          result.duplicateCount > 0 ||
          result.errorCount > 0
        ) {
          this.recordRunLog(id, {
            ranAt: doneIso,
            status: statusText,
            importedCount: result.importedCount,
            duplicateCount: result.duplicateCount,
            trashedDuplicateCount,
            errorCount: result.errorCount,
            importedBytes: result.importedBytes,
            errorMessage: lastError,
          });
        }

        if (result.importedCount > 0 && autoIndexAi && this.ai) {
          void this.ai.queueAutoIndexForNewMedia().catch((aiErr) => {
            console.warn('[auto-ingest] Background AI indexing trigger failed:', aiErr);
          });
        }

        if (result.importedCount > 0 || trashedDuplicateCount > 0 || phone.linked) {
          this.emit('ingested', {
            watcherId: id,
            targetLibraryId,
            importedCount: result.importedCount,
            duplicateCount: result.duplicateCount,
            trashedDuplicateCount,
          } satisfies AutoIngestEvent);
        }

        const updated = this.getWatcher(id) ?? this.mapWatcherRow(row);
        return {
          watcher: updated,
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
        recordTransfer(this.db, {
          source: 'inbox', watcherId: id, deviceName: String(row.name),
          status: 'failed', importedCount: 0, duplicateCount: 0, errorCount: 1,
        });
        if (isDiskFull(err)) diskSpace(this.cfg).reportFull();
        if (diskSpace(this.cfg).blocked) throw err;
        const msg = (err as Error).message || '自动入库失败';
        const errIso = new Date().toISOString();
        try {
          this.db
            .prepare(
              `UPDATE ingest_watchers SET last_run_at = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
            )
            .run(errIso, '执行失败', msg, errIso, id);
          this.recordRunLog(id, {
            ranAt: errIso,
            status: '执行失败',
            importedCount: 0,
            duplicateCount: 0,
            trashedDuplicateCount: 0,
            errorCount: 1,
            importedBytes: 0,
            errorMessage: msg,
          });
        } catch {
          // watcher may have been deleted concurrently
        }
        throw err;
      } finally {
        await source?.close();
        this.runningWatchers.delete(id);
        this.runningPromises.delete(id);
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
    })();

    this.runningPromises.set(id, runPromise);
    return runPromise;
  }

  async stopAll(): Promise<void> {
    this.closed = true;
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
      closers.push(Promise.resolve(w.close()).catch(() => {}));
    }
    this.watchers.clear();
    await Promise.all(closers);
    if (this.runningPromises.size > 0) {
      await Promise.allSettled(Array.from(this.runningPromises.values()));
    }
  }
}
