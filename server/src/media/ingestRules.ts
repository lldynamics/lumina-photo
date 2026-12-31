import { IngestRunHistory } from './ingestRunHistory.js';
import { canonicalTargetBestEffort } from './canonicalPath.js';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber } from '../db/connection.js';
import type {
  IngestDuplicateAction,
  IngestRunLogItem,
  IngestStructureMode,
  IngestWatcher,
  IngestWatcherCreateRequest,
  IngestWatcherProgress,
  IngestWatcherUpdateRequest,
} from '../types.js';
import { FolderOperationError } from './folderAlbums.js';
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import {
  canonicalizeLibraryFolderPathById,
  getBlockingLockForFolder,
  isCaseInsensitiveDirectory,
} from './folderPrivacy.js';
import { readReceiverSetup } from './receiverSetup.js';
import { TRANSFER_QUEUE, TRANSFER_REQUEST_NAME_RE } from './transferIngest.js';
import { assertNotOverlappingRegisteredLibraries, assertOutsideAppStorage } from './importer.js';
import { rootAvailable, rootIdentity } from './libraryRoots.js';
import { isPathWithinAllowedRoots } from './osTrash.js';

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

// Rule validation and persistence are synchronous. Watch handles, timers and
// cancellation are owned by the manager after the database write completes.
export class IngestRules {
  constructor(
    private readonly db: DatabaseSync,
    private readonly cfg: AppConfig,
    private readonly runs: IngestRunHistory,
    private readonly runningWatchers: ReadonlySet<number>,
    private readonly runProgress: ReadonlyMap<number, IngestWatcherProgress>,
  ) {}

  mapWatcherRow(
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
      keptDuplicateCount: preloadedKeptDuplicates ?? this.runs.getKeptDuplicateCount(id),
      pendingTransferCount: isSourceOnline ? countPendingTransferFilesSync(sourcePath) : 0,
      progress: this.runProgress.get(id) ?? null,
      lastRunAt: row.last_run_at == null ? null : String(row.last_run_at),
      lastStatus: row.last_status == null ? null : String(row.last_status),
      lastError: row.last_error == null ? null : String(row.last_error),
      totalImported: toNumber(row.total_imported),
      totalDuplicates: toNumber(row.total_duplicates),
      recentRuns: preloadedRuns ?? this.runs.getRecentRuns(id, 10),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getWatcherRow(id: number): Record<string, unknown> | undefined {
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
    const runsByWatcher = this.runs.getRecentRunsByWatchers(10);
    const keptByWatcher = this.runs.getKeptDuplicateCounts();
    return rows.map((r) => {
      const wid = toNumber(r.id);
      return this.mapWatcherRow(r, runsByWatcher.get(wid) ?? [], keptByWatcher.get(wid) ?? 0);
    });
  }

  getWatcher(id: number): IngestWatcher | null {
    const row = this.getWatcherRow(id);
    return row ? this.mapWatcherRow(row) : null;
  }

  async receiverSetup(id: number) {
    const row = this.getWatcherRow(id);
    if (!row) throw new FolderOperationError('自动收件箱不存在', 404);
    const source = String(row.source_path);
    assertOutsideAppStorage(source, this.cfg);
    const watcher = this.mapWatcherRow(row);
    const available = watcher.enabled && watcher.isTargetOnline && row.source_identity &&
      isPathWithinAllowedRoots(source, this.cfg.allowedRoots) && rootAvailable(source, String(row.source_identity));
    return readReceiverSetup(watcher, Boolean(available));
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

  create(input: IngestWatcherCreateRequest) {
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

    assertOutsideAppStorage(canonicalSource, this.cfg);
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
    return { id, enabled, sourcePath: canonicalSource, pollIntervalSec };
  }

  update(id: number, patch: IngestWatcherUpdateRequest) {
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
    if (this.runningWatchers.has(id) && (targetLibraryId !== toNumber(existing.target_library_id) ||
        canonicalFolder !== existing.target_folder_path || nextStructure !== existing.structure_mode ||
        nextDupAction !== existing.duplicate_action)) {
      throw new FolderOperationError('正在入库或清理，请完成后再修改目标与导入规则', 409);
    }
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

    return { enabled: nextEnabled, sourcePath: String(existing.source_path), pollIntervalSec: nextPollIntervalSec };
  }
}
