import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply } from 'fastify';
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
import { isSpaceError } from '../services/diskSpace.js';
import type { BackupProgress } from '../types.js';
import { isTruthyQueryFlag } from './routeUtils.js';

export { extractZipEntryToFile } from '../services/zipExtractor.js';
export { createBackupArchive, restoreFromBackupZipFile } from '../services/backupService.js';

export function registerBackupRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  ai?: AiManager,
  scanner?: ScanManager,
): void {
  let currentJob: { mode: 'backup' | 'restore'; controller: AbortController; progress: BackupProgress } | null = null;

  let closed = false;
  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicTimer: ReturnType<typeof setInterval> | null = null;

  if (cfg.autoBackupIntervalHours > 0) {
    const triggerAutoBackup = () => {
      if (closed || currentJob) return;
      const job = {
        mode: 'backup' as const,
        controller: new AbortController(),
        progress: { active: true, mode: 'backup', phase: 'preparing', done: 0, total: 0 } as BackupProgress,
      };
      currentJob = job;
      void runScheduledAutoBackup(cfg, db, {
        signal: job.controller.signal,
        onProgress: (progress) => { job.progress = { ...progress, mode: 'backup' }; },
      })
        .catch((err) => {
          if (!job.controller.signal.aborted) console.warn('[backup] scheduled auto-backup failed:', (err as Error).message);
        })
        .finally(() => {
          if (currentJob === job) currentJob = null;
        });
    };

    initialTimer = setTimeout(triggerAutoBackup, 60_000);
    initialTimer.unref?.();
    const checkPeriodMs = Math.min(60 * 60_000, cfg.autoBackupIntervalHours * 3600_000);
    periodicTimer = setInterval(triggerAutoBackup, checkPeriodMs);
    periodicTimer.unref?.();
  }

  app.addHook('onClose', async () => {
    closed = true;
    if (initialTimer) clearTimeout(initialTimer);
    if (periodicTimer) clearInterval(periodicTimer);
    currentJob?.controller.abort(new Error('服务正在关闭'));
  });

  const resolveLocalBackupPath = (name: string, reply: FastifyReply, requireExists = false): string | null => {
    if (!SAFE_BACKUP_NAME_RE.test(name)) {
      reply.code(400).send({ error: '无效的备份文件名' });
      return null;
    }
    const fullPath = path.join(cfg.backupsDir, name);
    if (requireExists && !fs.existsSync(fullPath)) {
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
  app.get('/api/backup/summary', async () => getBackupSummary(cfg, db));

  app.post('/api/backup/create', async (_req, reply) => {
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
      return { backup, summary: await getBackupSummary(cfg, db) };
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
    const st = await fsPromises.stat(fullPath);
    return reply
      .code(200)
      .header('Content-Type', 'application/zip')
      .header('Cache-Control', 'private, no-store')
      .header('Content-Length', st.size)
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(req.params.filename)}`)
      .send(fs.createReadStream(fullPath));
  });

  app.delete<{ Params: { filename: string } }>('/api/backup/:filename', async (req, reply) => {
    if (currentJob?.mode === 'restore') return reply.code(409).send({ error: '合并期间无法删除备份' });
    const fullPath = resolveLocalBackupPath(req.params.filename, reply);
    if (!fullPath) return;
    await fsPromises.rm(fullPath, { force: true });
    return { ok: true, summary: await getBackupSummary(cfg, db) };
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
            await pipeline(part.file, fs.createWriteStream(uploadedTmpZip));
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
      return await restoreFromBackupZipFile(cfg, db, targetZipPath, ai, scanner, {
        preview,
        planId,
        splitPeople,
        signal: job.controller.signal,
        onProgress: (progress) => { job.progress = { ...progress, mode: 'restore' }; },
      });
    } catch (err) {
      if (job.controller.signal.aborted) return reply.code(409).send({ error: '已取消恢复' });
      const code = isSpaceError(err) ? 507 : err instanceof MergeConflict ? 409 : 400;
      return reply.code(code).send({ error: (err as Error).message || '恢复备份失败' });
    } finally {
      if (currentJob === job) currentJob = null;
      if (uploadedTmpZip) await fsPromises.rm(uploadedTmpZip, { force: true }).catch(() => {});
    }
  });
}
