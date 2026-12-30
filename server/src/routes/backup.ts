import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import type { ScanManager } from '../media/scanner.js';
import {
  MergeConflict,
  createBackupArchive,
  getBackupSummary,
  restoreFromBackupZipFile,
  runScheduledAutoBackup,
  SAFE_BACKUP_NAME_RE,
} from '../services/backupService.js';
import { diskSpace, isDiskFull, isSpaceError } from '../services/diskSpace.js';
import { SNAPSHOT_CREATE_SCHEMA, SNAPSHOT_REVIEW_SCHEMA } from '../services/apiContract.js';
import { backupHealth, recordRehearsal } from '../services/backupHealth.js';
import { startSnapshotSchedule } from '../services/snapshotSchedule.js';
import { recordAuditLog } from '../services/auditLog.js';
import {
  createDatabaseSnapshot,
  deleteDatabaseSnapshot,
  listDatabaseSnapshots,
  rehearseDatabaseRestore,
  verifyDatabaseSnapshots,
  snapshotInProgress,
} from '../services/dbSnapshotService.js';
import { createLogger, debugFallback } from '../services/logger.js';
import type { BackupProgress } from '../types.js';
import { getRequestAuth } from './auth.js';
import { extractClientIp } from '../services/cryptoAuth.js';
import { isTruthyQueryFlag, sendCheckedFileStream } from './routeUtils.js';

const log = createLogger('backup');

export { extractZipEntryToFile } from '../services/zipExtractor.js';
export { createBackupArchive, restoreFromBackupZipFile } from '../services/backupService.js';

export function registerBackupRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  ai?: AiManager,
  scanner?: ScanManager,
  sessionStillCurrent?: (req: FastifyRequest) => boolean,
): void {
  const assertAllowed = (req: FastifyRequest) => {
    if (sessionStillCurrent && !sessionStillCurrent(req)) throw Object.assign(new Error('访问权限已变化'), { statusCode: 403 });
  };
  const summary = async (req: FastifyRequest) => {
    const result = await getBackupSummary(cfg, db);
    assertAllowed(req);
    return result;
  };
  let currentJob: { mode: 'backup' | 'restore'; controller: AbortController; progress: BackupProgress } | null = null;

  let closed = false;
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let autoBackupPromise: Promise<unknown> | null = null;
  const snapshotSchedule = startSnapshotSchedule(cfg, db, () => Boolean(currentJob));
  const snapshotBusy = () => snapshotSchedule.running() || snapshotInProgress(cfg);
  const nextDelay = (due: number) => Math.min(3600_000, Math.max(1, due - Date.now()));

  if (cfg.autoBackupIntervalHours > 0) {
    // Use the archive's completion time, not the phase of the startup clock.
    // Recheck at least hourly for removed archives and retry busy jobs in a minute.
    const schedule = (nextDueAt?: number) => {
      if (closed) return;
      const delay = nextDueAt === undefined ? 60_000 : nextDelay(nextDueAt);
      autoTimer = setTimeout(triggerAutoBackup, delay);
      autoTimer.unref?.();
    };
    const triggerAutoBackup = () => {
      if (closed) return;
      if (currentJob || snapshotBusy()) return schedule();
      let nextDueAt: number | undefined;
      const job = {
        mode: 'backup' as const,
        controller: new AbortController(),
        progress: { active: true, mode: 'backup', phase: 'preparing', done: 0, total: 0 } as BackupProgress,
      };
      currentJob = job;
      const run = runScheduledAutoBackup(cfg, db, {
        signal: job.controller.signal,
        onProgress: (progress) => { job.progress = { ...progress, mode: 'backup' }; },
      })
        .then(result => { nextDueAt = result.nextDueAt; })
        .catch((err) => {
          if (!job.controller.signal.aborted) log.warn('scheduled auto-backup failed', { err });
        })
        .finally(() => {
          if (currentJob === job) currentJob = null;
          if (autoBackupPromise === run) autoBackupPromise = null;
          schedule(nextDueAt);
        });
      autoBackupPromise = run;
    };

    schedule();
  }

  app.addHook('preClose', async () => {
    closed = true;
    clearTimeout(autoTimer);
    snapshotSchedule.stop();
    currentJob?.controller.abort(new Error('服务正在关闭'));
  });
  app.addHook('onClose', async () => {
    closed = true;
    snapshotSchedule.stop();
    currentJob?.controller.abort(new Error('服务正在关闭'));
    if (autoBackupPromise) await autoBackupPromise.catch(() => debugFallback('backup.finishAutoBackup'));
    await snapshotSchedule.drain();
  });

  const resolveLocalBackupPath = (name: string, reply: FastifyReply, requireExists = false): string | null => {
    if (typeof name !== 'string' || !SAFE_BACKUP_NAME_RE.test(name)) {
      reply.code(400).send({ error: '无效的备份文件名' });
      return null;
    }
    const fullPath = path.join(cfg.backupsDir, name);
    if (requireExists && !fs.lstatSync(fullPath, { throwIfNoEntry: false })?.isFile()) {
      reply.code(404).send({ error: '备份文件不存在' });
      return null;
    }
    return fullPath;
  };

  app.get('/api/backup/snapshots', { config: { minRole: 'admin' } }, async (req, reply) => {
    assertAllowed(req);
    reply.header('Cache-Control', 'private, no-store');
    const [items, health] = await Promise.all([listDatabaseSnapshots(cfg), backupHealth(cfg, db, snapshotSchedule.status())]);
    assertAllowed(req);
    return { items, health };
  });

  app.post<{ Body?: { label?: string } }>(
    '/api/backup/snapshots',
    { config: { minRole: 'admin' }, schema: SNAPSHOT_CREATE_SCHEMA },
    async (req, reply) => {
      assertAllowed(req);
      if (currentJob || snapshotBusy()) return reply.code(409).send({ error: '已有备份或恢复正在进行' });
      const created = await createDatabaseSnapshot(cfg, db, { label: req.body?.label });
      snapshotSchedule.created();
      assertAllowed(req);
      const actor = getRequestAuth(req)?.currentUser;
      recordAuditLog(db, {
        actorUserId: actor?.id ?? null,
        actorUsername: actor?.username ?? 'admin',
        actorRole: actor?.role ?? 'admin',
        action: 'backup.snapshot_create',
        target: created.name,
        ip: extractClientIp(req, cfg),
        detail: { sizeBytes: created.sizeBytes, schemaVersion: created.schemaVersion },
      });
      return reply.code(201).send(created);
    },
  );

  app.post('/api/backup/snapshots/verify', { config: { minRole: 'admin' } }, async (req, reply) => {
    assertAllowed(req);
    if (currentJob || snapshotBusy()) return reply.code(409).send({ error: '已有备份或恢复正在进行' });
    const items = await verifyDatabaseSnapshots(cfg);
    assertAllowed(req);
    return { items };
  });

  type SnapshotReview = { Params: { name: string }; Body: { revision: string } };
  app.post<SnapshotReview>(
    '/api/backup/snapshots/:name/rehearse',
    { config: { minRole: 'admin' }, schema: SNAPSHOT_REVIEW_SCHEMA },
    async (req, reply) => {
      assertAllowed(req);
      if (currentJob || snapshotBusy()) return reply.code(409).send({ error: '已有备份或恢复正在进行' });
      const { revision } = req.body;
      let result;
      try {
        result = await rehearseDatabaseRestore(cfg, req.params.name, revision);
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode === 409) throw err;
        recordRehearsal(db, revision, false);
        if (isSpaceError(err)) return reply.code(507).send({ error: '备份卷空间不足，无法演练' });
        log.warn('database rehearsal failed', { err });
        return reply.code(422).send({ error: '隔离恢复演练失败，请重新核验快照和备份卷' });
      }
      recordRehearsal(db, revision, true);
      assertAllowed(req);
      return result;
    },
  );

  app.delete<SnapshotReview>(
    '/api/backup/snapshots/:name',
    { config: { minRole: 'admin' }, schema: SNAPSHOT_REVIEW_SCHEMA },
    async (req, reply) => {
      assertAllowed(req);
      if (currentJob || snapshotBusy()) return reply.code(409).send({ error: '已有备份或恢复正在进行' });
      const removed = await deleteDatabaseSnapshot(cfg, req.params.name, req.body.revision, () => assertAllowed(req));
      if (!removed) return reply.code(404).send({ error: '数据库快照不存在' });
      const actor = getRequestAuth(req)?.currentUser;
      recordAuditLog(db, {
        actorUserId: actor?.id ?? null,
        actorUsername: actor?.username ?? 'admin',
        actorRole: actor?.role ?? 'admin',
        action: 'backup.snapshot_delete',
        target: req.params.name,
        ip: extractClientIp(req, cfg),
      });
      return { ok: true };
    },
  );

  app.get('/api/backup/progress', { config: { minRole: 'admin' } }, async () => currentJob?.progress ?? { active: false, phase: 'preparing', done: 0, total: 0 });
  app.post('/api/backup/cancel', { config: { minRole: 'admin' } }, async () => {
    if (currentJob) {
      currentJob.controller.abort(new Error(currentJob.mode === 'restore' ? '已取消恢复' : '已取消备份'));
    }
    return { ok: true };
  });
  app.get('/api/backup/summary', { config: { minRole: 'admin' } }, summary);

  app.post('/api/backup/create', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (currentJob || snapshotBusy()) return reply.code(409).send({ error: '已有备份或恢复正在进行' });
    const job = {
      mode: 'backup' as const,
      controller: new AbortController(),
      progress: { active: true, mode: 'backup', phase: 'preparing', done: 0, total: 0 } as BackupProgress,
    };
    currentJob = job;
    try {
      const backup = await createBackupArchive(cfg, db, 'lumina-backup', {
        signal: job.controller.signal,
        onProgress: (progress) => { job.progress = { ...progress, mode: 'backup' }; },
      });
      return { backup, summary: await summary(req) };
    } catch (error) {
      if (job.controller.signal.aborted) return reply.code(409).send({ error: '已取消备份' });
      throw error;
    } finally {
      if (currentJob === job) currentJob = null;
    }
  });

  app.get<{ Params: { filename: string } }>('/api/backup/download/:filename', { config: { minRole: 'admin' } }, async (req, reply) => {
    const fullPath = resolveLocalBackupPath(req.params.filename, reply, true);
    if (!fullPath) return;
    return sendCheckedFileStream(reply, fullPath, {
      contentType: 'application/zip',
      cacheControl: 'private, no-store',
      libraryRoot: cfg.backupsDir,
      downloadFilename: req.params.filename,
      checkAccess: () => assertAllowed(req),
    });
  });

  app.delete<{ Params: { filename: string } }>('/api/backup/:filename', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (currentJob?.mode === 'restore') return reply.code(409).send({ error: '合并期间无法删除备份' });
    const fullPath = resolveLocalBackupPath(req.params.filename, reply);
    if (!fullPath) return;
    await fsPromises.rm(fullPath, { force: true });
    return { ok: true, summary: await summary(req) };
  });

  app.post('/api/backup/restore', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (currentJob || snapshotBusy()) return reply.code(409).send({ error: '正在执行备份或恢复操作，请稍后重试' });
    const job = {
      mode: 'restore' as const,
      controller: new AbortController(),
      progress: { active: true, mode: 'restore', phase: 'restoring', done: 0, total: 0 } as BackupProgress,
    };
    currentJob = job;
    let uploadedTmpZip: string | null = null;
    try {
      let targetZipPath: string | null = null;
      let confirmed = false;
      let preview = false;
      let splitPeople = false;
      let planId: string | undefined;

      if (req.isMultipart()) {
        await fsPromises.mkdir(cfg.tmpDir, { recursive: true });
        try {
          const fsStat = await fsPromises.statfs(cfg.tmpDir);
          const availBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
          if (Number.isFinite(availBytes) && availBytes < 128 * 1024 * 1024) {
            return reply.code(507).send({ error: '临时目录可用磁盘空间不足，无法上传备份文件' });
          }
        } catch { /* ignore if statfs unsupported on volume */ debugFallback('backup.queryFreeSpace'); }
        let fileCount = 0;
        for await (const part of req.parts()) {
          if (part.type === 'field') {
            if (part.fieldname === 'planId') planId = String(part.value);
            if (part.fieldname === 'preview') preview = isTruthyQueryFlag(String(part.value));
            if (part.fieldname === 'splitPeople') splitPeople = isTruthyQueryFlag(String(part.value));
            if (part.fieldname === 'confirm') confirmed = isTruthyQueryFlag(String(part.value ?? '').trim());
          } else {
            fileCount++;
            if (fileCount > 1) {
              part.file.resume();
              return reply.code(400).send({ error: '单次恢复仅支持上传一个 .zip 备份文件' });
            }
            uploadedTmpZip = path.join(cfg.tmpDir, `upload-backup-${crypto.randomUUID()}.zip`);
            assertAllowed(req);
            await pipeline(part.file, fs.createWriteStream(uploadedTmpZip, { flags: 'wx', mode: 0o600 }), { signal: job.controller.signal });
            if (part.file.truncated) return reply.code(413).send({ error: '上传的备份压缩包体积超限或传输中断，请重试' });
            targetZipPath = uploadedTmpZip;
          }
        }
      } else {
        const body = (req.body ?? {}) as { filename?: string; confirm?: boolean; preview?: boolean; splitPeople?: boolean; planId?: string };
        if (typeof body.planId === 'string') planId = body.planId;
        confirmed = body.confirm === true;
        preview = body.preview === true;
        splitPeople = body.splitPeople === true;
        if (body.filename) {
          targetZipPath = resolveLocalBackupPath(body.filename, reply, true);
          if (!targetZipPath) return;
        }
      }

      if (!preview && !confirmed) return reply.code(400).send({ error: '恢复元数据需要传入 confirm: true 二次确认' });
      if (!preview && !planId) return reply.code(409).send({error:'请先预览备份，再确认合并'});
      const zipStat = targetZipPath ? await fsPromises.lstat(targetZipPath).catch(() => null) : null;
      if (!targetZipPath || !zipStat?.isFile() || zipStat.size === 0) {
        return reply.code(400).send({ error: '请提供有效的 .zip 备份文件或选择本地备份' });
      }
      assertAllowed(req);
      const result = await restoreFromBackupZipFile(cfg, db, targetZipPath, ai, scanner, {
        assertAllowed: () => assertAllowed(req),
        preview,
        planId,
        splitPeople,
        signal: job.controller.signal,
        onProgress: (progress) => { job.progress = { ...progress, mode: 'restore' }; },
      });
      assertAllowed(req);
      return result;
    } catch (err) {
      if (isDiskFull(err)) diskSpace(cfg).reportFull();
      if (sessionStillCurrent && !sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化' });
      if (job.controller.signal.aborted) return reply.code(409).send({ error: '已取消恢复' });
      const errStatus = (err as { statusCode?: unknown } | null)?.statusCode;
      const code = isSpaceError(err)
        ? 507
        : err instanceof MergeConflict || errStatus === 409
          ? 409
          : typeof errStatus === 'number' && errStatus >= 400 && errStatus < 600
            ? errStatus
            : 400;
      const msg =
        code >= 500 && code !== 507 && code !== 503
          ? '恢复备份失败，请查看服务器日志'
          : (err as Error).message || '恢复备份失败';
      return reply.code(code).send({ error: msg });
    } finally {
      if (currentJob === job) currentJob = null;
      if (uploadedTmpZip) await fsPromises.rm(uploadedTmpZip, { force: true }).catch(() => debugFallback('backup.removeTemporaryZip'));
    }
  });
}
