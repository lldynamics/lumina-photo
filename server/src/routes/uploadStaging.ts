import path from 'node:path';
import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import type { AppConfig } from '../config.js';
import { FolderOperationError } from '../media/folderPath.js';
import { fileRevision } from '../media/hash.js';
import { INVALID_UPLOAD_DIRECTORY, parseUploadDirectory } from '../uploadDirectory.js';

export function sanitizeUploadFilename(raw: string): string {
  if (/[\x00-\x1f\x7f]/.test(raw)) return '';
  const base = path.basename(raw.replace(/\\/g, '/')).trim();
  if (!base || base.startsWith('.') || (process.platform === 'win32' && /:|\.$/.test(base))) return '';
  return base;
}

export function uploadPath(dir: string, name: string): string {
  const target = path.join(dir, name);
  if (!name || sanitizeUploadFilename(name) !== name || path.dirname(target) !== path.normalize(dir)) {
    throw new FolderOperationError('上传文件名无效', 400);
  }
  return target;
}

export function sanitizeUploadRelativeDir(raw: unknown): string {
  const dir = parseUploadDirectory(raw);
  if (dir === null) throw new FolderOperationError(INVALID_UPLOAD_DIRECTORY, 400);
  return dir;
}

export async function preserveUploadTime(file: string, ms: number) {
  const date = new Date(ms);
  if (ms > 0 && Number.isFinite(date.getTime())) await fsPromises.utimes(file, date, date);
}

export interface ChunkUploadMeta {
  uploadId: string;
  version?: 2;
  chunkHashes?: string[];
  owner?: string;
  sourceKey?: string;
  filename: string;
  fileSize: number;
  mtimeMs: number;
  libraryId: number;
  targetFolderPath: string;
  organizeByMonth: boolean;
  structureMode?: 'flat' | 'preserve' | 'by_month';
  relativeDir?: string;
  skipDuplicates: boolean;
  chunkSize: number;
  totalChunks: number;
}

export const digest = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');

export async function assemble(cfg: AppConfig, verifiedChunkRevisions: Map<string, Map<number, string>>, meta: ChunkUploadMeta, stagingDir: string): Promise<{ absPath: string; hash: string; revision: string | null }> {
  if (meta.relativeDir && sanitizeUploadRelativeDir(meta.relativeDir) !== meta.relativeDir) {
    throw new FolderOperationError('上传目录无效', 400);
  }
  const subDir = meta.structureMode === 'preserve' && meta.relativeDir
    ? path.join(stagingDir, ...meta.relativeDir.split('/'))
    : stagingDir;
  await fsPromises.mkdir(subDir, { recursive: true });
  const destPath = uploadPath(subDir, meta.filename);
  const dest = await fsPromises.open(destPath, 'wx');
  const fullHasher = crypto.createHash('sha256');
  try {
    for (let i = 0; i < meta.totalChunks; i++) {
      const part = path.join(cfg.tmpDir, 'chunks', meta.uploadId, `chunk_${i}.part`);
      const buf = await fsPromises.readFile(part).catch(() => null);
      if (buf?.length !== Math.min(meta.chunkSize, meta.fileSize - i * meta.chunkSize)) {
        verifiedChunkRevisions.get(meta.uploadId)?.delete(i);
        throw new FolderOperationError(`分片 #${i} 不完整，请继续上传`, 400);
      }
      if (meta.chunkHashes && digest(buf) !== meta.chunkHashes[i]) {
        verifiedChunkRevisions.get(meta.uploadId)?.delete(i);
        throw new FolderOperationError(`分片 #${i} 校验失败，请重新选择原文件续传`, 409);
      }
      fullHasher.update(buf);
      await dest.writeFile(buf);
    }
  } finally {
    await dest.close();
  }
  await preserveUploadTime(destPath, meta.mtimeMs);
  const st = await fsPromises.lstat(destPath, { bigint: true }).catch(() => null);
  return {
    absPath: path.resolve(destPath),
    hash: fullHasher.digest('hex'),
    revision: st?.isFile() ? fileRevision(st) : null,
  };
}
