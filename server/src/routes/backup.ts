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
import type { BackupProgress } from '../types.js';
import { isTruthyQueryFlag, sendCheckedFileStream } from './routeUtils.js';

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

  if (cfg.autoBackupIntervalHours > 0) {
    // Use the archive's completion time, not the phase of the startup clock.
    // Recheck at least hourly for removed archives and retry busy jobs in a minute.
    const schedule = (nextDueAt?: number) => {
      if (closed) return;
      const delay = nextDueAt === undefined ? 60_000 : Math.min(3600_000, Math.max(1, nextDueAt - Date.now()));
      autoTimer = setTimeout(triggerAutoBackup, delay);
      autoTimer.unref?.();
    };
    const triggerAutoBackup = () => {
      if (closed) return;
      if (currentJob) return schedule();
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
          if (!job.controller.signal.aborted) console.warn('[backup] scheduled auto-backup failed:', (err as Error).message);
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
    currentJob?.controller.abort(new Error('服务正在关闭'));
  });
  app.addHook('onClose', async () => {
    closed = true;
    currentJob?.controller.abort(new Error('服务正在关闭'));
    if (autoBackupPromise) await autoBackupPromise.catch(() => {});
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

  app.get('/api/backup/progress', async () => currentJob?.progress ?? { active: false, phase: 'preparing', done: 0, total: 0 });
  app.post('/api/backup/cancel', async () => {
    if (currentJob) {
      currentJob.controller.abort(new Error(currentJob.mode === 'restore' ? '已取消恢复' : '已取消备份'));
    }
    return { ok: true };
  });
  app.get('/api/backup/summary', summary);

  app.post('/api/backup/create', async (req, reply) => {
    if (currentJob) return reply.code(409).send({ error: '已有备份或恢复正在进行' });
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

  app.get<{ Params: { filename: string } }>('/api/backup/download/:filename', async (req, reply) => {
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

  app.delete<{ Params: { filename: string } }>('/api/backup/:filename', async (req, reply) => {
    if (currentJob?.mode === 'restore') return reply.code(409).send({ error: '合并期间无法删除备份' });
    const fullPath = resolveLocalBackupPath(req.params.filename, reply);
    if (!fullPath) return;
    await fsPromises.rm(fullPath, { force: true });
    return { ok: true, summary: await summary(req) };
  });

  app.post('/api/backup/restore', async (req, reply) => {
    if (currentJob) return reply.code(409).send({ error: '正在执行备份或恢复操作，请稍后重试' });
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
        } catch { /* ignore if statfs unsupported on volume */ }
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
      if (uploadedTmpZip) await fsPromises.rm(uploadedTmpZip, { force: true }).catch(() => {});
    }
  });
}
