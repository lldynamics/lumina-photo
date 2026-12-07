import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import type { ScanManager } from '../media/scanner.js';
import {
  createBackupArchive,
  getBackupSummary,
  restoreFromBackupZipFile,
  SAFE_BACKUP_NAME_RE,
} from '../services/backupService.js';
import type { BackupProgress } from '../types.js';

export { extractZipEntryToFile } from '../services/zipExtractor.js';
export {
  createBackupArchive,
  restoreFromBackupZipFile,
} from '../services/backupService.js';

export function registerBackupRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  ai?: AiManager,
  scanner?: ScanManager,
): void {
  let currentBackup: { controller: AbortController; progress: BackupProgress } | null = null;
  let restoreInProgress = false;
  app.get('/api/backup/progress', async () => currentBackup?.progress ?? { active: false, phase: 'preparing', done: 0, total: 0 });
  app.post('/api/backup/cancel', async () => {
    currentBackup?.controller.abort(new Error('已取消备份'));
    return { ok: true };
  });
  app.get('/api/backup/summary', async () => {
    return await getBackupSummary(cfg, db);
  });

  app.post('/api/backup/create', async (_req, reply) => {
    if (currentBackup || restoreInProgress) return reply.code(409).send({ error: '已有备份或恢复正在进行' });
    const job = { controller: new AbortController(), progress: { active: true, phase: 'preparing', done: 0, total: 0 } as BackupProgress };
    currentBackup = job;
    try {
      const backup = await createBackupArchive(cfg, db, 'lumina-backup', {
        signal: job.controller.signal,
        onProgress: progress => { job.progress = progress; },
      });
      const summary = await getBackupSummary(cfg, db);
      return { backup, summary };
    } catch (error) {
      if (job.controller.signal.aborted) return reply.code(409).send({ error: '已取消备份' });
      throw error;
    } finally { if (currentBackup === job) currentBackup = null; }
  });

  app.get<{ Params: { filename: string } }>(
    '/api/backup/download/:filename',
    async (req, reply) => {
      const name = req.params.filename;
      if (!SAFE_BACKUP_NAME_RE.test(name)) {
        return reply.code(400).send({ error: '无效的备份文件名' });
      }
      const fullPath = path.join(cfg.backupsDir, name);
      if (!fs.existsSync(fullPath)) {
        return reply.code(404).send({ error: '备份文件不存在' });
      }
      const st = await fsPromises.stat(fullPath);
      reply
        .code(200)
        .header('Content-Type', 'application/zip')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Length', st.size)
        .header(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        );
      return reply.send(fs.createReadStream(fullPath));
    },
  );

  app.delete<{ Params: { filename: string } }>(
    '/api/backup/:filename',
    async (req, reply) => {
      const name = req.params.filename;
      if (!SAFE_BACKUP_NAME_RE.test(name)) {
        return reply.code(400).send({ error: '无效的备份文件名' });
      }
      const fullPath = path.join(cfg.backupsDir, name);
      await fsPromises.rm(fullPath, { force: true });
      const summary = await getBackupSummary(cfg, db);
      return { ok: true, summary };
    },
  );

  app.post('/api/backup/restore', async (req, reply) => {
    if (currentBackup || restoreInProgress) {
      return reply.code(409).send({ error: '正在执行备份或恢复操作，请稍后重试' });
    }
    restoreInProgress = true;
    let uploadedTmpZip: string | null = null;
    try {
      let targetZipPath: string | null = null;
      let confirmed = false;

      if (req.isMultipart()) {
        await fsPromises.mkdir(cfg.tmpDir, { recursive: true });
        try {
          const fsStat = await fsPromises.statfs(cfg.tmpDir);
          const availBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
          if (Number.isFinite(availBytes) && availBytes < 128 * 1024 * 1024) {
            return reply.code(507).send({ error: '临时目录可用磁盘空间不足，无法上传备份文件' });
          }
        } catch {
          // ignore if statfs unsupported on volume
        }
        const parts = req.parts();
        let fileCount = 0;
        for await (const part of parts) {
          if (part.type === 'field') {
            if (part.fieldname === 'confirm') {
              const v = String(part.value ?? '').trim();
              confirmed = v === '1' || v === 'true';
            }
          } else {
            fileCount++;
            if (fileCount > 1) {
              part.file.resume();
              return reply.code(400).send({ error: '单次恢复仅支持上传一个 .zip 备份文件' });
            }
            uploadedTmpZip = path.join(
              cfg.tmpDir,
              `upload-backup-${crypto.randomUUID()}.zip`,
            );
            await pipeline(part.file, fs.createWriteStream(uploadedTmpZip));
            if (part.file.truncated) {
              return reply.code(413).send({
                error: '上传的备份压缩包体积超限或传输中断，请重试',
              });
            }
            targetZipPath = uploadedTmpZip;
          }
        }
      } else {
        const body = (req.body ?? {}) as {
          filename?: string;
          confirm?: boolean;
        };
        confirmed = body.confirm === true;
        if (body.filename) {
          if (!SAFE_BACKUP_NAME_RE.test(body.filename)) {
            return reply.code(400).send({ error: '无效的备份文件名' });
          }
          const fullPath = path.join(cfg.backupsDir, body.filename);
          if (!fs.existsSync(fullPath)) {
            return reply.code(404).send({ error: '备份文件不存在' });
          }
          targetZipPath = fullPath;
        }
      }

      if (!confirmed) {
        return reply
          .code(400)
          .send({ error: '恢复元数据需要传入 confirm: true 二次确认' });
      }
      const zipStat = targetZipPath
        ? await fsPromises.stat(targetZipPath).catch(() => null)
        : null;
      if (!targetZipPath || !zipStat || zipStat.size === 0) {
        return reply
          .code(400)
          .send({ error: '请提供有效的 .zip 备份文件或选择本地备份' });
      }

      return await restoreFromBackupZipFile(cfg, db, targetZipPath, ai, scanner);
    } catch (err) {
      return reply
        .code(400)
        .send({ error: (err as Error).message || '恢复备份失败' });
    } finally {
      restoreInProgress = false;
      if (uploadedTmpZip) {
        await fsPromises.rm(uploadedTmpZip, { force: true }).catch(() => {});
      }
    }
  });
}
