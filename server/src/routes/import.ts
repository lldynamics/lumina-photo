import { debugFallback } from '../services/logger.js';
import {
  preserveUploadTime,
  sanitizeUploadFilename,
  sanitizeUploadRelativeDir,
  uploadPath,
} from './uploadStaging.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { checkClientDuplicates } from '../media/dedup.js';
import { resolveSafeFolderDir } from '../media/folderAlbums.js';
import { FolderOperationError } from '../media/folderPath.js';
import { getUnlockedFolderKeys, isCaseInsensitiveDirectory } from '../media/folderPrivacy.js';
import { classifyFile } from '../media/formats.js';
import { fileRevision } from '../media/hash.js';
import { retainedFileLookup } from '../media/libraryRoots.js';
import {
  importStagedUploads,
  PartialUploadSpaceError,
  resolveImportTargetLibrary,
  type PrecomputedFileHash,
} from '../media/importer.js';
import type { ScanManager } from '../media/scanner.js';
import { DISK_RESERVE } from '../services/diskSpace.js';
import { recordImportResult } from '../transferHistory.js';
import { INVALID_UPLOAD_DIRECTORY, parseUploadDirectory } from '../uploadDirectory.js';
import type { ClientDuplicateCheckRequest } from '../types.js';
import { getAllowedLibraryIds } from './auth.js';

import { createImportContext } from './importContext.js';
import { registerChunkedUploadRoutes } from './importChunks.js';
import { registerLocalImportRoutes } from './importLocal.js';

export function registerImportRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  sessionStillCurrent: (req: FastifyRequest) => boolean,
  importTargetStillCurrent: (req: FastifyRequest, libraryId: number, folderPath: string) => boolean,
  mediaAccessStillCurrent: (req: FastifyRequest, id: number) => boolean,
  readCurrentUnlocks: (req: FastifyRequest) => Set<string>,
  ai?: AiManager,
): void {
  const context = createImportContext(
    cfg, db, scanner, sessionStillCurrent, importTargetStillCurrent, mediaAccessStillCurrent,
    readCurrentUnlocks, ai,
  );
  const {
    GIB, pending, freeSpace, hasFreeSpace, resolveAndAuthorizeTarget, resolvePostAssign,
    visibleDuplicates, assertCurrentDuplicates, sendTargetAuthError, resultWithStats, maybeTriggerAutoAi,
  } = context;
  let activeMultipart = 0;

  app.post<{ Body: ClientDuplicateCheckRequest }>('/api/import/check-duplicates', { config: { minRole: 'member' } }, async (req, reply) => {
    try {
      const body = req.body ?? { items: [] };
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length > 500) return reply.code(400).send({ error: '单次预检查重最多支持 500 个文件' });
      const { libraryId, folderPath } = resolveAndAuthorizeTarget(
        req,
        body.libraryId == null ? null : Number(body.libraryId),
        typeof body.targetFolderPath === 'string' ? body.targetFolderPath : '',
      );
      if (!importTargetStillCurrent(req, libraryId, folderPath)) {
        return reply.code(403).send({ error: '导入权限已变化' });
      }
      const allowed = getAllowedLibraryIds(req);
      const unlocked = getUnlockedFolderKeys(req);
      const checked = await checkClientDuplicates(db, items, allowed, unlocked, (id) => mediaAccessStillCurrent(req, id));
      if (!importTargetStillCurrent(req, libraryId, folderPath)) {
        return reply.code(403).send({ error: '导入权限已变化' });
      }
      if ([...unlocked].some(key => !readCurrentUnlocks(req).has(key))) throw new FolderOperationError('导入权限已变化', 403);
      const visibleSet = new Set(visibleDuplicates(req, checked.duplicates));
      const duplicates = checked.duplicates.filter((d) => visibleSet.has(d));
      return { duplicates, needFullHashKeys: checked.needFullHashKeys };
    } catch (err) {
      return sendTargetAuthError(reply, err);
    }
  });

  app.post<{ Body: {
    libraryId: number; targetFolderPath: string;
    files?: { filename: string; relativeDir?: string }[];
  } }>('/api/import/capacity', { config: { minRole: 'member' } }, async (req, reply) => {
    try {
      const { libraryId, folderPath } = resolveAndAuthorizeTarget(
        req, req.body?.libraryId, req.body?.targetFolderPath ?? '', { missingLibMsg: '请选择目标图库' },
      );
      const { libRow, assertWritable } = resolveImportTargetLibrary(db, cfg, libraryId, folderPath, getUnlockedFolderKeys(req));
      const files = req.body.files ?? [];
      if (!Array.isArray(files) || files.length > 100) return reply.code(400).send({ error: '每次最多核对 100 个文件名' });
      const base = resolveSafeFolderDir(libRow.root_path, folderPath);
      const directories = new Map([['', { folder: folderPath, dir: base }]]);
      const destinations = files.map(item => {
        if (typeof item?.filename !== 'string' || !classifyFile(item.filename)) {
          throw new FolderOperationError('请选择支持的媒体文件', 400);
        }
        const sub = sanitizeUploadRelativeDir(item.relativeDir);
        let dest = directories.get(sub);
        if (!dest) {
          const { folderPath: folder } = resolveAndAuthorizeTarget(req, libraryId, path.posix.join(folderPath, sub));
          assertWritable(folder);
          dest = { folder, dir: resolveSafeFolderDir(libRow.root_path, folder) };
          directories.set(sub, dest);
        }
        return uploadPath(dest.dir, sanitizeUploadFilename(item.filename));
      });
      const retained = destinations.length ? retainedFileLookup(db, new Set()) : null;
      const occupied = await Promise.all(destinations.map(async file => {
        if (retained?.(file)) return true;
        try { await fsPromises.lstat(file); return true; }
        catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw new FolderOperationError('无法核对目标目录中的同名文件', 409);
        }
      }));
      const available = await fsPromises.statfs(base).catch(() => fsPromises.statfs(libRow.root_path).catch(() => null));
      for (const { folder } of directories.values()) {
        if (!importTargetStillCurrent(req, libraryId, folder)) return reply.code(403).send({ error: '导入权限已变化' });
      }
      return {
        freeBytes: available && available.bsize > 0 ? available.bavail * available.bsize : null,
        reserveBytes: DISK_RESERVE,
        caseInsensitive: isCaseInsensitiveDirectory(libRow.root_path),
        conflicts: occupied.flatMap((taken, index) => taken ? [index] : []),
      };
    } catch (err) {
      return sendTargetAuthError(reply, err);
    }
  });

  app.post('/api/import/upload', { config: { minRole: 'member' } }, async (req, reply) => {
    if (activeMultipart >= 4) return reply.code(429).send({ error: '上传请求过多，请稍后重试' });
    activeMultipart++;
    const stagingDir = path.join(cfg.tmpDir, `import-${crypto.randomUUID()}`);
    let stagingCreated = false;
    let libraryId: number | null = null;
    let targetFolderPath = '';
    let organizeByMonth = false;
    let structureMode: 'flat' | 'preserve' | 'by_month' | undefined;
    let skipDuplicates = true;
    let autoIndexAi = false;
    let rawAlbumId: string | undefined;
    let rawTagPaths: string | undefined;
    let fileCount = 0;
    const multipartFiles: { path: string; filename: string }[] = [];
    let holdNameConflicts = false;
    let sourceMtime = 0;
    let sourceRelativeDir = '';
    let fileMetaList: Array<{ mtimeMs?: number; relativeDir?: string }> | null = null;
    let preCheckedBeforeFiles = false;
    let stagedBytes = 0;
    let nextSpaceCheck = 0;
    let multipartWindow = 0;
    const precomputedHashes = new Map<string, PrecomputedFileHash>();

    try {
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          const val = String(part.value ?? '').trim();
          if (part.fieldname === 'mtimeMs') sourceMtime = Number(val);
          else if (part.fieldname === 'relativeDir') sourceRelativeDir = sanitizeUploadRelativeDir(part.value);
          else if (part.fieldname === 'fileMeta') {
            try {
              const parsed = JSON.parse(val);
              if (!Array.isArray(parsed) || parsed.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
                throw new Error();
              }
              fileMetaList = parsed;
            } catch { throw new FolderOperationError('上传文件的目录信息不完整，请重新选择', 400); }
          } else if (part.fieldname === 'libraryId' && val) {
            libraryId = Number(val);
            preCheckedBeforeFiles = false;
          } else if (part.fieldname === 'targetFolderPath') {
            targetFolderPath = val;
            preCheckedBeforeFiles = false;
          } else if (part.fieldname === 'structureMode') {
            if (val === 'flat' || val === 'preserve' || val === 'by_month') structureMode = val;
          } else if (part.fieldname === 'organizeByMonth') {
            organizeByMonth = val === '1' || val === 'true';
          } else if (part.fieldname === 'skipDuplicates') {
            skipDuplicates = val !== '0' && val !== 'false';
          } else if (part.fieldname === 'holdNameConflicts') {
            holdNameConflicts = val === '1';
          } else if (part.fieldname === 'autoIndexAi') {
            autoIndexAi = val === '1' || val === 'true';
          } else if (part.fieldname === 'albumId' && val) {
            rawAlbumId = val;
          } else if (part.fieldname === 'tagPaths' && val) {
            rawTagPaths = val;
          }
        } else {
          if (!preCheckedBeforeFiles) {
            try {
              const authTarget = resolveAndAuthorizeTarget(req, libraryId, targetFolderPath);
              libraryId = authTarget.libraryId;
              targetFolderPath = authTarget.folderPath;
              if (!importTargetStillCurrent(req, libraryId, targetFolderPath)) throw new FolderOperationError('导入权限已变化', 403);
              preCheckedBeforeFiles = true;
            } catch (authErr) {
              part.file.resume();
              throw authErr;
            }
          }
          if (!stagingCreated) {
            await fsPromises.mkdir(stagingDir, { recursive: true });
            stagingCreated = true;
          }
          const metaEntry = fileMetaList?.[fileCount];
          const effectiveMtime = Number(metaEntry?.mtimeMs ?? sourceMtime ?? 0);
          const effectiveMode: 'flat' | 'preserve' | 'by_month' = structureMode ?? (organizeByMonth ? 'by_month' : 'flat');
          const effectiveRelDir = effectiveMode === 'preserve'
            ? parseUploadDirectory(metaEntry?.relativeDir === undefined ? sourceRelativeDir : metaEntry.relativeDir) : '';
          if (effectiveRelDir === null || (fileMetaList && !metaEntry)) {
            part.file.resume();
            throw new FolderOperationError(INVALID_UPLOAD_DIRECTORY, 400);
          }
          const cleanName = sanitizeUploadFilename(part.filename ?? '');
          if (!cleanName || !classifyFile(cleanName)) {
            part.file.resume();
            throw new FolderOperationError('上传文件名无效', 400);
          }
          const baseDir = effectiveMode === 'preserve' && effectiveRelDir
            ? path.join(stagingDir, ...effectiveRelDir.split('/'))
            : stagingDir;
          await fsPromises.mkdir(baseDir, { recursive: true });
          let targetPath = uploadPath(baseDir, cleanName);
          const parsedName = path.parse(cleanName);
          // A multipart request has at most 500 files. Bound both collision
          // strategies and yield between probes even on slow network volumes.
          for (let i = 1; ; i++) {
            try { await fsPromises.lstat(targetPath); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
              throw error;
            }
            if (i > 500) {
              part.file.resume();
              throw new FolderOperationError('同名上传文件过多', 409);
            }
            targetPath = effectiveMode === 'preserve'
              ? uploadPath(baseDir, `${parsedName.name} (${i})${parsedName.ext}`)
              : uploadPath(path.join(stagingDir, 'dup_' + crypto.randomUUID()), cleanName);
          }
          await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
          const fileHasher = crypto.createHash('sha256');
          const budget = new Transform({
            async transform(chunk: Buffer, _encoding, callback) {
              stagedBytes += chunk.length;
              if (stagedBytes > 8 * GIB) return callback(new FolderOperationError('本次上传总大小超过 8 GiB', 413));
              if (stagedBytes >= nextSpaceCheck) {
                try {
                  // Reserve one write window per active request. Check and claim
                  // synchronously after statfs so concurrent streams see each other.
                  const window = Math.max(32 * 1024 ** 2, chunk.length);
                  const available = await freeSpace();
                  if (!hasFreeSpace(available, window - multipartWindow)) return callback(new FolderOperationError('可用空间不足，请先释放磁盘空间', 507));
                  pending.multipartBytes += window - multipartWindow;
                  multipartWindow = window;
                } catch (error) {
                  return callback(error as Error);
                }
                nextSpaceCheck = stagedBytes + 4 * 1024 ** 2;
              }
              fileHasher.update(chunk);
              callback(null, chunk);
            },
          });
          await pipeline(part.file, budget, fs.createWriteStream(targetPath, { flags: 'wx' }));
          if (part.file.truncated) return reply.code(413).send({ error: '上传文件不完整，请重新选择文件' });
          await preserveUploadTime(targetPath, effectiveMtime);
          const stagedStat = await fsPromises.lstat(targetPath, { bigint: true }).catch(() => null);
          if (stagedStat?.isFile()) {
            precomputedHashes.set(path.resolve(targetPath), {
              hash: fileHasher.digest('hex'),
              revision: fileRevision(stagedStat),
            });
          }
          sourceMtime = 0;
          sourceRelativeDir = '';
          multipartFiles.push({ path: path.resolve(targetPath), filename: cleanName });
          fileCount++;
        }
      }

      if (fileCount === 0) return reply.code(400).send({ error: '请选择至少一个照片或视频文件' });
      if (fileMetaList && fileCount !== fileMetaList.length) {
        return reply.code(400).send({ error: '上传文件与目录信息数量不一致，请重新选择' });
      }

      const allowed = getAllowedLibraryIds(req);
      const unlocked = getUnlockedFolderKeys(req);
      ({ libraryId, folderPath: targetFolderPath } = resolveAndAuthorizeTarget(req, libraryId, targetFolderPath));
      if (!importTargetStillCurrent(req, libraryId, targetFolderPath)) return reply.code(403).send({ error: '导入权限已变化' });
      const postAssign = resolvePostAssign(req, rawAlbumId, rawTagPaths);

      const result = await importStagedUploads(db, cfg, scanner, {
        stagingDir, allowedLibraryIds: allowed, unlockedFolderKeys: unlocked,
        libraryId, targetFolderPath, organizeByMonth, structureMode, skipDuplicates,
        precomputedHashes, postAssign, multipartFiles, holdNameConflicts,
        duplicateStillVisible: id => mediaAccessStillCurrent(req, id),
        assertTargetAllowed: (folder) => {
          if (!importTargetStillCurrent(req, libraryId!, folder)) throw new FolderOperationError('导入权限已变化', 403);
        },
      });

      if (!importTargetStillCurrent(req, libraryId, targetFolderPath)) return reply.code(403).send({ error: '导入权限已变化' });
      maybeTriggerAutoAi(req, autoIndexAi, result.importedCount);
      recordImportResult(db, req, result, 'web');
      return resultWithStats(req, result);
    } catch (err) {
      if (err instanceof PartialUploadSpaceError && libraryId && importTargetStillCurrent(req, libraryId, targetFolderPath)) {
        const partial = err.partialResult;
        assertCurrentDuplicates(req, partial.duplicates);
        recordImportResult(db, req, partial, 'web');
        return reply.code(err.statusCode).send({
          error: err.message, partialResult: partial,
        });
      }
      return sendTargetAuthError(reply, err, '导入失败');
    } finally {
      pending.multipartBytes -= multipartWindow;
      activeMultipart--;
      if (stagingCreated) await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => debugFallback('import.removeStage'));
    }
  });

  registerLocalImportRoutes(app, context);
  registerChunkedUploadRoutes(app, context);
}
