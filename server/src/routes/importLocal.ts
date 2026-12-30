import crypto from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { canonicalTargetBestEffort } from '../media/canonicalPath.js';
import { assertNotOverlappingIngestWatchers, pathsOverlap } from '../media/autoIngest.js';
import { executeSafeSourceCleanup, inspectSafeSourceCleanup } from '../media/sourceCleanup.js';
import { FolderOperationError } from '../media/folderPath.js';
import { getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import {
  executeLocalImport,
  previewLocalImport,
  type ImportPostAssignOptions,
} from '../media/importer.js';
import { recordImportResult } from '../transferHistory.js';
import type {
  ImportResult,
  IngestDuplicateAction,
  LocalImportProgress,
  SourceCleanupRequest,
} from '../types.js';
import { requireGlobalAdmin } from './auth.js';
import { sendRouteError } from './routeUtils.js';

import type { ImportContext } from './importContext.js';

export function registerLocalImportRoutes(app: FastifyInstance, context: ImportContext): void {
  const {
    cfg, db, scanner, sessionStillCurrent, importTargetStillCurrent, mediaAccessStillCurrent,
    readCurrentUnlocks, ownerKey, maybeTriggerAutoAi, resolvePostAssign, assertCurrentDuplicates,
    resultWithStats, resolveAndAuthorizeTarget, sendTargetAuthError,
  } = context;

  app.post<{ Body: { sourcePath: string } }>('/api/import/local/preview', { config: { minRole: 'admin' } }, async (req, reply) => {
    try {
      const sourcePath = typeof req.body?.sourcePath === 'string' ? req.body.sourcePath.trim() : '';
      if (!sourcePath) return reply.code(400).send({ error: '请提供待导入目录路径' });
      const preview = await previewLocalImport(db, sourcePath, cfg.allowedRoots, getUnlockedFolderKeys(req), id => mediaAccessStillCurrent(req, id));
      if (!sessionStillCurrent(req)) return reply.code(403).send({ error: '导入权限已变化' });
      assertCurrentDuplicates(req, preview.duplicates);
      return preview;
    } catch (err) {
      return sendRouteError(reply, err);
    }
  });

  app.post<{
    Body: {
      sourcePath: string;
      targetLibraryId: number;
      targetFolderPath?: string;
      structureMode?: 'flat' | 'preserve' | 'by_month';
      transferMode?: 'copy' | 'move';
      skipDuplicates?: boolean;
      duplicateAction?: IngestDuplicateAction;
      albumId?: number | null;
      tagPaths?: string[];
      autoIndexAi?: boolean;
    };
  }>('/api/import/local/execute', { config: { minRole: 'admin' } }, async (req, reply) => {
    const body = req.body;
    if (typeof body?.sourcePath !== 'string' || !body.sourcePath.trim()) return reply.code(400).send({ error: '请提供待导入目录路径' });

    let targetLibraryId: number;
    let canonicalFolder: string;
    let postAssign: ImportPostAssignOptions | undefined;
    try {
      const target = resolveAndAuthorizeTarget(req, Number(body.targetLibraryId), body.targetFolderPath ?? '', {
        missingLibMsg: '请选择目标图库目录',
        forbiddenLibMsg: '无权导入到该图库目录',
      });
      targetLibraryId = target.libraryId;
      canonicalFolder = target.folderPath;
      postAssign = resolvePostAssign(req, body.albumId, body.tagPaths);
    } catch (err) {
      return sendTargetAuthError(reply, err);
    }

    try {
      const transferMode = body.transferMode === 'move' ? 'move' : 'copy';
      const duplicateAction: IngestDuplicateAction =
        transferMode === 'move' && body.duplicateAction === 'trash' ? 'trash' : 'keep';
      const result = await executeLocalImport(db, cfg, scanner, {
        sourcePath: body.sourcePath,
        targetLibraryId,
        targetFolderPath: canonicalFolder,
        structureMode: body.structureMode ?? 'flat',
        transferMode,
        skipDuplicates: body.skipDuplicates !== false,
        duplicateAction,
        unlockedFolderKeys: getUnlockedFolderKeys(req),
        postAssign,
        duplicateStillVisible: id => mediaAccessStillCurrent(req, id),
        assertTargetAllowed: (folder) => {
          if (!importTargetStillCurrent(req, targetLibraryId, folder)) throw new FolderOperationError('导入权限已变化', 403);
        },
      });
      if (!importTargetStillCurrent(req, targetLibraryId, canonicalFolder)) return reply.code(403).send({ error: '导入权限已变化' });
      maybeTriggerAutoAi(req, body.autoIndexAi === true, result.importedCount);
      recordImportResult(db, req, result, 'local');
      return resultWithStats(req, result);
    } catch (err) {
      return sendRouteError(reply, err);
    }
  });

  interface LocalImportJobRecord {
    owner: string;
    sourceRoot: string;
    targetLibraryId: number;
    targetFolderPath: string;
    controller: AbortController;
    finishedAt: number | null;
    progress: LocalImportProgress;
    rawResult: ImportResult | null;
    duplicateIds: Set<number>;
  }
  const localImportJobs = new Map<string, LocalImportJobRecord>();
  const pendingImports = new Set<Promise<void>>();
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
    for (const job of localImportJobs.values()) {
      if (!job.finishedAt) job.controller.abort();
    }
    await Promise.allSettled(pendingImports);
  });
  const activeLocalCleanups = new Set<string>();
  const LOCAL_JOB_TTL_MS = 10 * 60_000;
  const pruneLocalJobs = () => {
    const now = Date.now();
    for (const [id, rec] of localImportJobs.entries()) {
      if (rec.finishedAt && now - rec.finishedAt > LOCAL_JOB_TTL_MS) localImportJobs.delete(id);
    }
    if (localImportJobs.size > 20) {
      for (const [id, rec] of localImportJobs.entries()) {
        if (rec.finishedAt) {
          localImportJobs.delete(id);
          if (localImportJobs.size <= 20) break;
        }
      }
    }
  };
  const hasActiveLocalConflict = (candidatePath: string) => {
    for (const rec of localImportJobs.values()) {
      if (rec.progress.status === 'running' && pathsOverlap(rec.sourceRoot, candidatePath)) return true;
    }
    for (const active of activeLocalCleanups) {
      if (pathsOverlap(active, candidatePath)) return true;
    }
    return false;
  };

  app.post<{
    Body: {
      sourcePath: string;
      targetLibraryId: number;
      targetFolderPath?: string;
      structureMode?: 'flat' | 'preserve' | 'by_month';
      transferMode?: 'copy' | 'move';
      skipDuplicates?: boolean;
      duplicateAction?: IngestDuplicateAction;
      albumId?: number | null;
      tagPaths?: string[];
      autoIndexAi?: boolean;
    };
  }>('/api/import/local/start', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (closing) return reply.code(503).send({ error: '服务正在关闭' });
    pruneLocalJobs();
    const runningCount = Array.from(localImportJobs.values()).filter((j) => j.progress.status === 'running').length;
    if (runningCount >= 2) return reply.code(429).send({ error: '已有本地导入任务正在运行，请稍候完成后再试' });

    const body = req.body;
    if (typeof body?.sourcePath !== 'string' || !body.sourcePath.trim()) return reply.code(400).send({ error: '请提供待导入目录路径' });
    const sourceRoot = canonicalTargetBestEffort(path.resolve(body.sourcePath.trim()));
    if (hasActiveLocalConflict(sourceRoot)) {
      return reply.code(409).send({ error: '该源目录正在执行导入或安全清理，请稍候再试' });
    }

    let targetLibraryId: number;
    let canonicalFolder: string;
    let postAssign: ImportPostAssignOptions | undefined;
    try {
      const target = resolveAndAuthorizeTarget(req, Number(body.targetLibraryId), body.targetFolderPath ?? '', {
        missingLibMsg: '请选择目标图库目录',
        forbiddenLibMsg: '无权导入到该图库目录',
      });
      targetLibraryId = target.libraryId;
      canonicalFolder = target.folderPath;
      postAssign = resolvePostAssign(req, body.albumId, body.tagPaths);
    } catch (err) {
      return sendTargetAuthError(reply, err);
    }
    if (!importTargetStillCurrent(req, targetLibraryId, canonicalFolder)) {
      return reply.code(403).send({ error: '导入权限已变化' });
    }

    const jobId = crypto.randomBytes(12).toString('hex');
    const unlockedSnapshot = new Set(getUnlockedFolderKeys(req));
    const controller = new AbortController();
    const wantAutoAi = body.autoIndexAi === true;
    const transferMode = body.transferMode === 'move' ? 'move' : 'copy';
    const duplicateAction: IngestDuplicateAction =
      transferMode === 'move' && body.duplicateAction === 'trash' ? 'trash' : 'keep';
    const job: LocalImportJobRecord = {
      owner: ownerKey(req),
      sourceRoot,
      targetLibraryId,
      targetFolderPath: canonicalFolder,
      controller,
      finishedAt: null,
      rawResult: null,
      duplicateIds: new Set(),
      progress: {
        jobId,
        status: 'running',
        phase: 'discovering',
        processed: 0,
        total: 0,
        importedCount: 0,
        duplicateCount: 0,
        errorCount: 0,
        importedBytes: 0,
        currentFile: null,
        result: null,
        error: null,
      },
    };
    localImportJobs.set(jobId, job);

    const pending = executeLocalImport(db, cfg, scanner, {
      sourcePath: body.sourcePath,
      targetLibraryId,
      targetFolderPath: canonicalFolder,
      structureMode: body.structureMode ?? 'flat',
      transferMode,
      skipDuplicates: body.skipDuplicates !== false,
      duplicateAction,
      unlockedFolderKeys: unlockedSnapshot,
      postAssign,
      signal: controller.signal,
      duplicateStillVisible: id => mediaAccessStillCurrent(req, id),
      assertTargetAllowed: (folder) => {
        if (!importTargetStillCurrent(req, targetLibraryId, folder)) throw new FolderOperationError('导入权限已变化', 403);
      },
      onUnitImported: (_, id, duplicate) => { if (duplicate) job.duplicateIds.add(id); },
      onProgress: (snap) => {
        job.progress = { ...job.progress, ...snap };
      },
    })
      .then((res) => {
        job.rawResult = res;
        const wasCancelled = controller.signal.aborted;
        job.progress = {
          ...job.progress,
          status: wasCancelled ? 'cancelled' : 'completed',
          phase: 'done',
          processed: wasCancelled ? job.progress.processed : res.totalScanned,
          total: res.totalScanned,
          importedCount: res.importedCount,
          duplicateCount: res.duplicateCount,
          errorCount: res.errorCount,
          importedBytes: res.importedBytes,
          currentFile: null,
        };
        if (!closing) maybeTriggerAutoAi(req, wantAutoAi, res.importedCount);
        recordImportResult(db, req, res, 'local', wasCancelled ? 'cancelled' : undefined);
      })
      .catch((err) => {
        job.progress = {
          ...job.progress,
          status: controller.signal.aborted ? 'cancelled' : 'failed',
          phase: 'done',
          currentFile: null,
          error: controller.signal.aborted ? null : (err as Error).message || '本地导入失败',
        };
        recordImportResult(db, req, job.progress, 'local', controller.signal.aborted ? 'cancelled' : 'failed');
      })
      .finally(() => {
        job.finishedAt = Date.now();
        pendingImports.delete(pending);
      });
    pendingImports.add(pending);

    return reply.code(202).send(job.progress);
  });

  app.get<{ Params: { jobId: string } }>('/api/import/local/jobs/:jobId', { config: { minRole: 'admin' } }, async (req, reply) => {
    pruneLocalJobs();
    const { jobId } = req.params;
    if (!/^[a-f0-9]{24}$/.test(jobId)) return reply.code(400).send({ error: '无效的导入任务编号' });
    const job = localImportJobs.get(jobId);
    if (!job || job.owner !== ownerKey(req)) return reply.code(404).send({ error: '导入任务不存在或已过期' });
    if (!sessionStillCurrent(req) || !importTargetStillCurrent(req, job.targetLibraryId, job.targetFolderPath)) {
      return reply.code(403).send({ error: '导入权限已变化' });
    }
    if ([...job.duplicateIds].some(id => !mediaAccessStillCurrent(req, id))) return reply.code(403).send({ error: '导入权限已变化' });
    if ((job.progress.status === 'completed' || job.progress.status === 'cancelled') && job.rawResult) {
      return {
        ...job.progress,
        result: resultWithStats(req, job.rawResult),
      } satisfies LocalImportProgress;
    }
    return job.progress;
  });

  app.post<{ Params: { jobId: string } }>('/api/import/local/jobs/:jobId/cancel', { config: { minRole: 'admin' } }, async (req, reply) => {
    pruneLocalJobs();
    const { jobId } = req.params;
    if (!/^[a-f0-9]{24}$/.test(jobId)) return reply.code(400).send({ error: '无效的导入任务编号' });
    const job = localImportJobs.get(jobId);
    if (!job || job.owner !== ownerKey(req)) return reply.code(404).send({ error: '导入任务不存在或已过期' });
    if (!sessionStillCurrent(req)) return reply.code(403).send({ error: '导入权限已变化' });
    if (job.progress.status === 'running') {
      job.controller.abort();
    }
    if (!importTargetStillCurrent(req, job.targetLibraryId, job.targetFolderPath) || [...job.duplicateIds].some(id => !mediaAccessStillCurrent(req, id))) {
      return reply.code(403).send({ error: '导入权限已变化' });
    }
    return { ok: true, job: job.progress };
  });

  app.post<{ Body: { sourcePath?: string } }>('/api/import/local/cleanup/preview', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能核验源目录清理')) return;
    try {
      const sourcePath = typeof req.body?.sourcePath === 'string' ? req.body.sourcePath.trim() : '';
      if (!sourcePath) return reply.code(400).send({ error: '请提供待核验的来源目录路径' });
      const resolved = canonicalTargetBestEffort(path.resolve(sourcePath));
      try {
        assertNotOverlappingIngestWatchers(db, resolved);
      } catch {
        return reply.code(409).send({ error: '该目录已配置为自动收件箱，请在「手机备份与入库」中执行安全清理' });
      }
      if (hasActiveLocalConflict(resolved)) {
        return reply.code(409).send({ error: '该源目录正在执行导入或安全清理，请稍候再试' });
      }
      const unlocked = getUnlockedFolderKeys(req);
      const checkAllowed = () => {
        if (!sessionStillCurrent(req) || [...unlocked].some((key) => !readCurrentUnlocks(req).has(key))) {
          throw new FolderOperationError('访问权限已变化', 403);
        }
      };
      reply.header('Cache-Control', 'private, no-store');
      return await inspectSafeSourceCleanup(db, cfg, {
        sourcePath,
        minFileAgeMs: 0,
        unlockedFolderKeys: unlocked,
        checkAllowed,
      });
    } catch (err) {
      return sendRouteError(reply, err);
    }
  });

  app.post<{ Body: SourceCleanupRequest & { sourcePath?: string } }>('/api/import/local/cleanup', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '需要管理员权限才能执行源目录安全清理')) return;
    let lockedPath: string | null = null;
    try {
      const sourcePath = typeof req.body?.sourcePath === 'string' ? req.body.sourcePath.trim() : '';
      if (!sourcePath) return reply.code(400).send({ error: '请提供待清理的来源目录路径' });
      if (req.body?.confirm !== true) {
        return reply.code(400).send({ error: '安全清理需要传入 confirm: true 二次确认' });
      }
      const resolved = canonicalTargetBestEffort(path.resolve(sourcePath));
      try {
        assertNotOverlappingIngestWatchers(db, resolved);
      } catch {
        return reply.code(409).send({ error: '该目录已配置为自动收件箱，请在「手机备份与入库」中执行安全清理' });
      }
      if (hasActiveLocalConflict(resolved)) {
        return reply.code(409).send({ error: '该源目录正在执行导入或安全清理，请稍候再试' });
      }
      lockedPath = resolved;
      activeLocalCleanups.add(resolved);
      const unlocked = getUnlockedFolderKeys(req);
      const checkAllowed = () => {
        if (!sessionStillCurrent(req) || [...unlocked].some((key) => !readCurrentUnlocks(req).has(key))) {
          throw new FolderOperationError('访问权限已变化', 403);
        }
      };
      reply.header('Cache-Control', 'private, no-store');
      const { trashedFingerprints: _ignored, ...result } = await executeSafeSourceCleanup(db, cfg, {
        sourcePath,
        minFileAgeMs: 0,
        planId: req.body?.planId,
        cleanDuplicates: req.body?.cleanDuplicates !== false,
        cleanRetained: req.body?.cleanRetained !== false,
        pruneEmptyDirs: req.body?.pruneEmptyDirs !== false,
        unlockedFolderKeys: unlocked,
        checkAllowed,
      });
      checkAllowed();
      return result;
    } catch (err) {
      return sendRouteError(reply, err);
    } finally {
      if (lockedPath) activeLocalCleanups.delete(lockedPath);
    }
  });
}
