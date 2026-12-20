import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { toNumber } from '../db/connection.js';
import { getLibraryStats } from '../db/queries.js';
import { canonicalTargetBestEffort } from '../media/canonicalPath.js';
import { assertNotOverlappingIngestWatchers, pathsOverlap } from '../media/autoIngest.js';
import { executeSafeSourceCleanup, inspectSafeSourceCleanup } from '../media/sourceCleanup.js';
import { checkClientDuplicates } from '../media/dedup.js';
import { resolveSafeFolderDir } from '../media/folderAlbums.js';
import { FolderOperationError } from '../media/folderPath.js';
import { canonicalizeLibraryFolderPathById, getBlockingLockForFolder, getUnlockedFolderKeys, isCaseInsensitiveDirectory } from '../media/folderPrivacy.js';
import { classifyFile } from '../media/formats.js';
import { fileRevision } from '../media/hash.js';
import { retainedFileLookup } from '../media/libraryRoots.js';
import {
  executeLocalImport,
  importStagedUploads,
  PartialUploadSpaceError,
  previewLocalImport,
  resolveImportTargetLibrary,
  type ImportPostAssignOptions,
  type PrecomputedFileHash,
} from '../media/importer.js';
import type { ScanManager } from '../media/scanner.js';
import { DISK_RESERVE } from '../services/diskSpace.js';
import { recordImportResult } from '../transferHistory.js';
import { INVALID_UPLOAD_DIRECTORY, parseUploadDirectory, uploadSourceDirectory } from '../uploadDirectory.js';
import type {
  ClientDuplicateCheckRequest,
  ImportDuplicateInfo,
  ImportResult,
  IngestDuplicateAction,
  LocalImportProgress,
  SourceCleanupRequest,
} from '../types.js';
import { albumHasUnauthorizedMedia } from './albums.js';
import { getAllowedLibraryIds, getRequestAuth, isGlobalAdmin, isLibraryAllowed, requireGlobalAdmin } from './auth.js';
import { normalizeTagPath } from './media.js';
import { parsePositiveId, sendRouteError } from './routeUtils.js';

function sanitizeUploadFilename(raw: string): string {
  if (/[\x00-\x1f\x7f]/.test(raw)) return '';
  const base = path.basename(raw.replace(/\\/g, '/')).trim();
  if (!base || base.startsWith('.') || (process.platform === 'win32' && /:|\.$/.test(base))) return '';
  return base;
}

function uploadPath(dir: string, name: string): string {
  const target = path.join(dir, name);
  if (!name || sanitizeUploadFilename(name) !== name || path.dirname(target) !== path.normalize(dir)) {
    throw new FolderOperationError('上传文件名无效', 400);
  }
  return target;
}

function sanitizeUploadRelativeDir(raw: unknown): string {
  const dir = parseUploadDirectory(raw);
  if (dir === null) throw new FolderOperationError(INVALID_UPLOAD_DIRECTORY, 400);
  return dir;
}

const sendTargetAuthError = (reply: FastifyReply, err: unknown, fallback?: string) => {
  if (err instanceof FolderOperationError && err.statusCode === 403 && err.message.includes('加密')) {
    return reply.code(403).send({ error: err.message, folderLocked: true });
  }
  return sendRouteError(reply, err, fallback);
};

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
  const GIB = 1024 ** 3;
  const ownerKey = (req: FastifyRequest) => String(getRequestAuth(req)?.currentUser?.id ?? 'local-admin');
  const maybeTriggerAutoAi = (req: FastifyRequest, enabled: boolean, importedCount: number) => {
    if (!enabled || importedCount <= 0 || !ai || !isGlobalAdmin(req)) return;
    void ai.queueAutoIndexForNewMedia().catch((err) => {
      console.warn('[import] Background AI auto-index trigger failed:', err);
    });
  };
  const parseTagPathsInput = (raw: unknown): string[] => {
    const rawList: string[] = Array.isArray(raw)
      ? raw.map((v) => String(v ?? ''))
      : typeof raw === 'string' && raw.trim()
        ? (() => {
            const trimmed = raw.trim();
            if (trimmed.startsWith('[')) {
              try {
                const parsed = JSON.parse(trimmed);
                if (Array.isArray(parsed)) return parsed.map((v) => String(v ?? ''));
              } catch { /* fall through */ }
            }
            return trimmed.split(/[,\n，]+/);
          })()
        : [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of rawList) {
      const normalized = normalizeTagPath(item);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= 20) break;
    }
    return out;
  };
  const resolvePostAssign = (
    req: FastifyRequest,
    rawAlbumId: unknown,
    rawTagPaths: unknown,
  ): ImportPostAssignOptions | undefined => {
    let albumId: number | null = null;
    if (rawAlbumId !== undefined && rawAlbumId !== null && String(rawAlbumId).trim() !== '') {
      const parsedId = parsePositiveId(Number(rawAlbumId));
      if (!parsedId) throw new FolderOperationError('无效的目标精选集 ID', 400);
      if (!db.prepare('SELECT id FROM albums WHERE id = ?').get(parsedId)) {
        throw new FolderOperationError('目标精选集不存在', 404);
      }
      if (albumHasUnauthorizedMedia(db, [parsedId], getAllowedLibraryIds(req), readCurrentUnlocks(req))) {
        throw new FolderOperationError('无权向该精选集添加照片', 403);
      }
      albumId = parsedId;
    }
    const tagPaths = parseTagPathsInput(rawTagPaths);
    if (!albumId && tagPaths.length === 0) return undefined;
    return {
      albumId, tagPaths,
      assertAllowed: () => {
        if (!sessionStillCurrent(req) || (albumId && albumHasUnauthorizedMedia(db, [albumId], getAllowedLibraryIds(req), readCurrentUnlocks(req)))) {
          throw new FolderOperationError('导入权限已变化', 403);
        }
      },
    };
  };
  const freeSpace = () => {
    const stats = fs.statfsSync(cfg.tmpDir);
    return stats.bavail * stats.bsize;
  };
  let activeMultipart = 0;
  let activeChunkRequests = 0;
  let pendingChunkBytes = 0;
  let pendingAssemblyBytes = 0;
  const hasFreeSpace = (reserveBytes: number) => freeSpace() >= GIB + pendingAssemblyBytes + pendingChunkBytes + reserveBytes;

  const currentDuplicate = db.prepare('SELECT m.rel_path, l.name FROM media m JOIN libraries l ON l.id = m.library_id WHERE m.id = ?');
  const visibleDuplicates = (req: FastifyRequest, duplicates: ImportDuplicateInfo[]) =>
    duplicates.filter((item) => {
      if (item.existingMediaId === 0) return true;
      if (!mediaAccessStillCurrent(req, item.existingMediaId)) return false;
      const row = currentDuplicate.get(item.existingMediaId);
      return row?.rel_path === item.existingPath && row.name === item.existingLibrary;
    });
  const assertCurrentDuplicates = (req: FastifyRequest, duplicates: ImportDuplicateInfo[]) => {
    if (!sessionStillCurrent(req) || visibleDuplicates(req, duplicates).length !== duplicates.length) {
      // Do not disclose counts or mark an unavailable duplicate as safely
      // imported. The client must keep its local copy until it can verify it.
      throw new FolderOperationError('导入权限或文件已变化，请保留原件并重新核对', 403);
    }
  };
  const resultWithStats = (req: FastifyRequest, result: ImportResult) => {
    assertCurrentDuplicates(req, result.duplicates);
    return { ...result, stats: getLibraryStats(db, getAllowedLibraryIds(req), readCurrentUnlocks(req)) };
  };

  const resolveAndAuthorizeTarget = (
    req: FastifyRequest,
    rawLibraryId: number | null,
    targetFolderPath: unknown,
    opts?: { checkExists?: boolean; missingLibMsg?: string; forbiddenLibMsg?: string; lockedMsg?: string },
  ): { libraryId: number; folderPath: string } => {
    if (targetFolderPath !== undefined && targetFolderPath !== null && typeof targetFolderPath !== 'string') {
      throw new FolderOperationError('无效的目标文件夹路径', 400);
    }
    const allowed = getAllowedLibraryIds(req);
    let resolvedLibId = parsePositiveId(rawLibraryId);
    if (!resolvedLibId) {
      if (opts?.missingLibMsg) throw new FolderOperationError(opts.missingLibMsg, 400);
      const firstLib = (db.prepare('SELECT id FROM libraries ORDER BY id ASC').all() as Array<{ id: number | bigint }>)
        .find((l) => (allowed ? allowed.includes(toNumber(l.id)) : true));
      if (!firstLib) throw new FolderOperationError('尚未添加允许上传的图库目录', 400);
      resolvedLibId = toNumber(firstLib.id);
    } else {
      if (!isLibraryAllowed(req, resolvedLibId)) {
        throw new FolderOperationError(opts?.forbiddenLibMsg ?? '无权上传照片到该图库目录', 403);
      }
      if (opts?.checkExists && !db.prepare('SELECT id FROM libraries WHERE id = ?').get(resolvedLibId)) {
        throw new FolderOperationError('目标图库不存在', 404);
      }
    }
    const folderPath = targetFolderPath ? canonicalizeLibraryFolderPathById(db, resolvedLibId, targetFolderPath) : '';
    if (getBlockingLockForFolder(db, resolvedLibId, folderPath, getUnlockedFolderKeys(req))) {
      throw new FolderOperationError(opts?.lockedMsg ?? '目标文件夹已加密，请先解锁后再导入照片', 403);
    }
    return { libraryId: resolvedLibId, folderPath };
  };

  async function preserveUploadTime(file: string, ms: number) {
    const date = new Date(ms);
    if (ms > 0 && Number.isFinite(date.getTime())) await fsPromises.utimes(file, date, date);
  }

  app.post<{ Body: ClientDuplicateCheckRequest }>('/api/import/check-duplicates', async (req, reply) => {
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
  } }>('/api/import/capacity', async (req, reply) => {
    try {
      const { libraryId, folderPath } = resolveAndAuthorizeTarget(
        req, req.body?.libraryId, req.body?.targetFolderPath ?? '', { missingLibMsg: '请选择目标图库' },
      );
      const { libRow } = resolveImportTargetLibrary(db, libraryId, folderPath, getUnlockedFolderKeys(req));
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

  app.post('/api/import/upload', async (req, reply) => {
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
          if (!cleanName) {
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
              : uploadPath(path.join(stagingDir, `dup_${i}`), cleanName);
          }
          await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
          const fileHasher = crypto.createHash('sha256');
          const budget = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              stagedBytes += chunk.length;
              if (stagedBytes > 8 * GIB) return callback(new FolderOperationError('本次上传总大小超过 8 GiB', 413));
              if (stagedBytes >= nextSpaceCheck) {
                try {
                  if (!hasFreeSpace(32 * 1024 ** 2)) return callback(new FolderOperationError('可用空间不足，请先释放磁盘空间', 507));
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
      activeMultipart--;
      if (stagingCreated) await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  app.post<{ Body: { sourcePath: string } }>('/api/import/local/preview', async (req, reply) => {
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
  }>('/api/import/local/execute', async (req, reply) => {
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
  }>('/api/import/local/start', async (req, reply) => {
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

  app.get<{ Params: { jobId: string } }>('/api/import/local/jobs/:jobId', async (req, reply) => {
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

  app.post<{ Params: { jobId: string } }>('/api/import/local/jobs/:jobId/cancel', async (req, reply) => {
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

  app.post<{ Body: { sourcePath?: string } }>('/api/import/local/cleanup/preview', async (req, reply) => {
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

  app.post<{ Body: SourceCleanupRequest & { sourcePath?: string } }>('/api/import/local/cleanup', async (req, reply) => {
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

  interface ChunkUploadMeta {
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

  const digest = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');
  const completing = new Map<string, { owner: string; size: number }>();
  const deleting = new Set<string>();
  const writers = new Map<string, number>();
  const pendingSessions = new Map<string, { owner: string; size: number }>();
  const verifiedChunkRevisions = new Map<string, Map<number, string>>();
  const CHUNK_SESSION_TTL_MS = 48 * 3600_000;

  let reserveQueue: Promise<unknown> = Promise.resolve();
  async function reserveSession(id: string, owner: string, size: number): Promise<() => void> {
    const task = reserveQueue.catch(() => {}).then(async () => {
      if (pendingSessions.has(id) || completing.has(id) || deleting.has(id)) {
        throw new FolderOperationError(
          completing.has(id) ? '文件正在合并，请稍后重试' : deleting.has(id) ? '上传会话正在清理，请稍后重试' : '上传会话正在创建，请稍后重试',
          409,
        );
      }
      const root = path.join(cfg.tmpDir, 'chunks');
      const entries = await fsPromises.readdir(root, { withFileTypes: true }).catch(() => []);
      const now = Date.now();
      let total = 0, own = 0, ownCount = 0, count = 0, resumed = false;
      for (const ent of entries) {
        if (!ent.isDirectory() || pendingSessions.has(ent.name) || completing.has(ent.name) || deleting.has(ent.name)) continue;
        const sessionDir = path.join(root, ent.name);
        let meta: ChunkUploadMeta;
        try {
          meta = JSON.parse(await fsPromises.readFile(path.join(sessionDir, 'meta.json'), 'utf8'));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            const dirStat = await fsPromises.stat(sessionDir).catch(() => null);
            if (dirStat && now - dirStat.mtimeMs > 60_000) {
              await fsPromises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
            }
            continue;
          }
          throw new FolderOperationError('存在无法核验的上传会话，请稍后重试', 503);
        }
        if (!Number.isSafeInteger(meta.fileSize) || meta.fileSize <= 0) throw new FolderOperationError('上传会话信息异常', 503);
        total += meta.fileSize;
        count++;
        if (meta.owner === owner) {
          own += meta.fileSize;
          ownCount++;
        }
        if (ent.name === id) {
          if (meta.owner !== owner || meta.fileSize !== size) throw new FolderOperationError('上传会话冲突', 409);
          resumed = true;
        }
      }
      for (const pending of pendingSessions.values()) {
        total += pending.size;
        count++;
        if (pending.owner === owner) {
          own += pending.size;
          ownCount++;
        }
      }
      for (const active of completing.values()) {
        total += active.size;
        count++;
        if (active.owner === owner) {
          own += active.size;
          ownCount++;
        }
      }
      const added = resumed ? 0 : size;
      if ((!resumed && (count >= 128 || ownCount >= 32)) || total + added > 64 * GIB || own + added > 16 * GIB) {
        throw new FolderOperationError('未完成上传占用的额度已满，请先完成或等待过期', 429);
      }
      if (freeSpace() < total + added + pendingAssemblyBytes + GIB) throw new FolderOperationError('可用空间不足以安全继续上传', 507);
      pendingSessions.set(id, { owner, size });
      return () => pendingSessions.delete(id);
    });
    reserveQueue = task.catch(() => {});
    return task;
  }

  let lastChunkSweepTs = 0;
  async function pruneStaleChunkUploads(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - lastChunkSweepTs < 30 * 60_000) return;
    lastChunkSweepTs = now;
    const chunksRoot = path.join(cfg.tmpDir, 'chunks');
    for (const ent of await fsPromises.readdir(chunksRoot, { withFileTypes: true }).catch(() => [])) {
      if (!ent.isDirectory() || pendingSessions.has(ent.name) || completing.has(ent.name) || writers.has(ent.name) || deleting.has(ent.name)) continue;
      const sessionDir = path.join(chunksRoot, ent.name);
      const dirStat =
        (await fsPromises.stat(path.join(sessionDir, 'meta.json')).catch(() => null)) ??
        (await fsPromises.stat(sessionDir).catch(() => null));
      if (dirStat && now - dirStat.mtimeMs > CHUNK_SESSION_TTL_MS) {
        verifiedChunkRevisions.delete(ent.name);
        await fsPromises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  setTimeout(() => { void pruneStaleChunkUploads(true); }, 5000).unref();

  function legacySessionId(
    req: FastifyRequest,
    meta: Pick<ChunkUploadMeta, 'filename' | 'fileSize' | 'mtimeMs' | 'libraryId' | 'targetFolderPath' | 'organizeByMonth' | 'skipDuplicates'>,
  ) {
    const username = getRequestAuth(req)?.currentUser?.username ?? 'admin';
    return digest([username, meta.filename, meta.fileSize, meta.mtimeMs, meta.libraryId, meta.targetFolderPath, Number(meta.organizeByMonth), Number(meta.skipDuplicates)].join('|')).slice(0, 24);
  }
  async function readSession(req: FastifyRequest, id: string): Promise<ChunkUploadMeta> {
    if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) throw new FolderOperationError('无效的上传会话', 400);
    const file = path.join(cfg.tmpDir, 'chunks', id, 'meta.json');
    const raw = await fsPromises.readFile(file, 'utf8').catch(() => null);
    if (!raw) throw new FolderOperationError('上传会话不存在或已过期', 404);
    const meta: ChunkUploadMeta = JSON.parse(raw);
    let owned = meta.owner === ownerKey(req);
    if (meta.owner === undefined && meta.uploadId === id && legacySessionId(req, meta) === id) {
      const user = getRequestAuth(req)?.currentUser;
      const created = user?.id ? db.prepare('SELECT created_at FROM users WHERE id=?').get(user.id)?.created_at : null;
      owned = user?.id == null || Boolean(created && Date.parse(String(created)) <= (await fsPromises.stat(file)).mtimeMs);
    }
    if (!owned || !isLibraryAllowed(req, meta.libraryId)) throw new FolderOperationError('无权使用该上传会话', 403);
    return meta;
  }

  async function assemble(meta: ChunkUploadMeta, stagingDir: string): Promise<{ absPath: string; hash: string; revision: string | null }> {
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

  app.post<{
    Body: {
      filename?: string; fileSize?: number; mtimeMs?: number; libraryId?: number; targetFolderPath?: string;
      organizeByMonth?: boolean; structureMode?: 'flat' | 'preserve' | 'by_month'; relativeDir?: string;
      skipDuplicates?: boolean; sourceKey?: string; chunkSize?: number; chunkHashes?: string[];
    };
  }>('/api/import/chunked/init', async (req, reply) => {
    void pruneStaleChunkUploads(false);
    const body = req.body ?? {};
    const cleanName = sanitizeUploadFilename(typeof body.filename === 'string' ? body.filename : '');
    if (!classifyFile(cleanName)) return reply.code(400).send({ error: `不支持的文件格式: ${cleanName}` });

    const fileSize = Math.floor(Number(body.fileSize));
    if (!Number.isFinite(fileSize) || fileSize <= 0 || fileSize > 16 * GIB) {
      return reply.code(400).send({ error: '无效或超出上限的文件大小' });
    }
    const rawChunkSize = Number(body.chunkSize || 4 * 1024 * 1024);
    if (!Number.isSafeInteger(rawChunkSize) || rawChunkSize <= 0) return reply.code(400).send({ error: '无效的分片大小' });
    const chunkSize = Math.max(1024, Math.min(12 * 1024 * 1024, Math.floor(rawChunkSize)));
    const totalChunks = Math.max(1, Math.ceil(fileSize / chunkSize));
    if (totalChunks > 4096) return reply.code(400).send({ error: `分片数量 (${totalChunks}) 超出最大限制 (4096)，请增大单分片大小` });

    const chunkHashes = body.chunkHashes;
    if (chunkHashes !== undefined && (!Array.isArray(chunkHashes) || chunkHashes.length !== totalChunks || !chunkHashes.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)))) {
      return reply.code(400).send({ error: '分片内容校验清单无效' });
    }

    let libraryId: number;
    let targetFolderPath: string;
    try {
      ({ libraryId, folderPath: targetFolderPath } = resolveAndAuthorizeTarget(req, body.libraryId ?? null, String(body.targetFolderPath ?? '').trim(), {
        checkExists: true,
        lockedMsg: '目标文件夹已加密，请先解锁后再上传导入',
      }));
    } catch (err) {
      return sendTargetAuthError(reply, err);
    }

    const mtimeMs = Number(body.mtimeMs || 0);
    const organizeByMonth = body.organizeByMonth === true;
    const structureMode =
      body.structureMode === 'flat' || body.structureMode === 'preserve' || body.structureMode === 'by_month'
        ? body.structureMode
        : undefined;
    const relativeDir = structureMode === 'preserve' ? sanitizeUploadRelativeDir(body.relativeDir) : '';
    if (structureMode === 'preserve' && !relativeDir && typeof body.sourceKey === 'string' &&
        uploadSourceDirectory(body.sourceKey) !== '') {
      return reply.code(400).send({ error: INVALID_UPLOAD_DIRECTORY });
    }
    const skipDuplicates = body.skipDuplicates !== false;
    const owner = ownerKey(req);
    const sessionKey: unknown[] = [owner, cleanName, fileSize, mtimeMs, libraryId, targetFolderPath, organizeByMonth, skipDuplicates, chunkSize, String(body.sourceKey ?? '')];
    if (structureMode === 'preserve') sessionKey.push('preserve', relativeDir);
    else if (structureMode) sessionKey.push(structureMode);
    const uploadId = chunkHashes ? digest(JSON.stringify([...sessionKey, chunkHashes])).slice(0, 24) : crypto.randomBytes(12).toString('hex');
    if (completing.has(uploadId)) return reply.code(409).send({ error: '文件正在合并，请稍后重试' });
    if (deleting.has(uploadId)) return reply.code(409).send({ error: '上传会话正在清理，请稍后重试' });

    const chunkDir = path.join(cfg.tmpDir, 'chunks', uploadId);
    const meta: ChunkUploadMeta = {
      version: 2, chunkHashes, owner, sourceKey: String(body.sourceKey ?? cleanName), uploadId,
      filename: cleanName, fileSize, mtimeMs, libraryId, targetFolderPath, organizeByMonth,
      ...(structureMode ? { structureMode } : {}),
      ...(relativeDir ? { relativeDir } : {}),
      skipDuplicates, chunkSize, totalChunks,
    };
    const releaseReservation = await reserveSession(uploadId, owner, fileSize);
    const hadMeta = fs.existsSync(path.join(chunkDir, 'meta.json'));
    const uploadedChunks: number[] = [];
    try {
      if (!importTargetStillCurrent(req, libraryId, targetFolderPath)) {
        throw new FolderOperationError('导入权限已变化', 403);
      }
      await fsPromises.mkdir(chunkDir, { recursive: true });
      const tempMeta = path.join(chunkDir, `${crypto.randomUUID()}.json`);
      await fsPromises.writeFile(tempMeta, JSON.stringify(meta));
      await fsPromises.rename(tempMeta, path.join(chunkDir, 'meta.json'));

      if (chunkHashes) {
        const candidates = [uploadId, digest(JSON.stringify(sessionKey)).slice(0, 24)];
        if (!body.sourceKey || body.sourceKey === cleanName) candidates.push(legacySessionId(req, meta));
        const found = new Set<number>();
        const cachedRevs = verifiedChunkRevisions.get(uploadId);

        for (const candidate of candidates) {
          const prior = candidate === uploadId ? meta : await readSession(req, candidate).catch(() => null);
          if (!prior || prior.chunkSize !== chunkSize || prior.totalChunks !== totalChunks) continue;
          const dir = path.join(cfg.tmpDir, 'chunks', candidate);
          const rawEntries = await fsPromises.readdir(dir).catch(() => []);
          const workItems: Array<{ i: number; entry: string }> = [];
          for (const entry of rawEntries) {
            const match = /^chunk_(\d+)\.part$/.exec(entry);
            if (!match) continue;
            const i = Number(match[1]);
            if (i >= totalChunks || found.has(i)) continue;
            workItems.push({ i, entry });
          }
          let nextItem = 0;
          const verifyWorker = async () => {
            while (nextItem < workItems.length) {
              const { i, entry } = workItems[nextItem++];
              if (found.has(i)) continue;
              const partFile = path.join(dir, entry);
              const expectedLen = Math.min(chunkSize, fileSize - i * chunkSize);
              if (candidate === uploadId && cachedRevs?.has(i)) {
                const st = await fsPromises.lstat(partFile, { bigint: true }).catch(() => null);
                if (
                  st?.isFile() &&
                  st.nlink === 1n &&
                  Number(st.size) === expectedLen &&
                  st.mtimeNs % 1_000_000n !== 0n &&
                  fileRevision(st) === cachedRevs.get(i)
                ) {
                  found.add(i);
                  continue;
                }
                cachedRevs.delete(i);
              }
              const part = await fsPromises.readFile(partFile).catch(() => null);
              if (!part || part.length !== expectedLen || digest(part) !== chunkHashes[i]) continue;
              if (candidate !== uploadId) {
                if (freeSpace() < part.length + GIB) continue;
                const tmp = path.join(chunkDir, `${crypto.randomUUID()}.tmp`);
                try {
                  await fsPromises.writeFile(tmp, part);
                  await fsPromises.rename(tmp, path.join(chunkDir, entry));
                } finally {
                  await fsPromises.rm(tmp, { force: true });
                }
              }
              found.add(i);
            }
          };
          await Promise.all(Array.from({ length: Math.min(4, workItems.length) }, verifyWorker));
        }
        uploadedChunks.push(...Array.from(found).sort((a, b) => a - b));
      }

      if (!importTargetStillCurrent(req, libraryId, targetFolderPath)) {
        if (!hadMeta && !completing.has(uploadId) && !writers.has(uploadId)) {
          await fsPromises.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
        }
        return reply.code(403).send({ error: '导入权限已变化' });
      }
    } catch (err) {
      if (!hadMeta) await fsPromises.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      releaseReservation();
    }

    return { uploadId, chunkSize, totalChunks, uploadedChunks };
  });

  app.delete<{ Params: { uploadId: string } }>('/api/import/chunked/:uploadId', async (req, reply) => {
    const { uploadId } = req.params;
    try {
      const meta = await readSession(req, uploadId);
      if (!importTargetStillCurrent(req, meta.libraryId, meta.targetFolderPath)) {
        return reply.code(403).send({ error: '导入权限已变化' });
      }
      if (pendingSessions.has(uploadId) || completing.has(uploadId) || writers.has(uploadId) || deleting.has(uploadId)) {
        return reply.code(409).send({ error: '该上传会话正在传输或合并，请稍后重试' });
      }
      deleting.add(uploadId);
      try {
        verifiedChunkRevisions.delete(uploadId);
        await fsPromises.rm(path.join(cfg.tmpDir, 'chunks', uploadId), { recursive: true, force: true }).catch(() => {});
      } finally {
        deleting.delete(uploadId);
      }
      return { ok: true, uploadId };
    } catch (err) {
      return sendTargetAuthError(reply, err);
    }
  });

  const chunkAdmission = new WeakMap<FastifyRequest, ChunkUploadMeta>();
  void app.register(async (chunks) => {
    chunks.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 12 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    chunks.put<{ Params: { uploadId: string; chunkIndex: string } }>(
      '/api/import/chunked/:uploadId/:chunkIndex',
      {
        bodyLimit: 12 * 1024 * 1024,
        onRequest: async (req, reply) => {
          if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/octet-stream') {
            return reply.code(415).send({ error: '分片必须使用 application/octet-stream' });
          }
          const { uploadId } = req.params;
          if (typeof uploadId !== 'string' || !/^[a-f0-9]{24}$/.test(uploadId)) {
            return reply.code(400).send({ error: '无效的上传会话' });
          }
          if (pendingSessions.has(uploadId) || completing.has(uploadId) || deleting.has(uploadId)) {
            return reply.code(409).send({ error: '该上传会话正在初始化、合并或清理，请稍后重试' });
          }
          if (activeChunkRequests >= 8) return reply.code(429).send({ error: '上传请求过多，请稍后重试' });
          activeChunkRequests++;
          writers.set(uploadId, (writers.get(uploadId) ?? 0) + 1);
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            reply.raw.off('finish', release);
            reply.raw.off('close', release);
            activeChunkRequests--;
            const remaining = (writers.get(uploadId) ?? 1) - 1;
            if (remaining > 0) writers.set(uploadId, remaining);
            else writers.delete(uploadId);
          };
          reply.raw.once('finish', release);
          reply.raw.once('close', release);
          const meta = await readSession(req, uploadId);
          if (!importTargetStillCurrent(req, meta.libraryId, meta.targetFolderPath)) {
            return reply.code(403).send({ error: '导入权限已变化' });
          }
          chunkAdmission.set(req, meta);
        },
      },
      async (req, reply) => {
        const { uploadId, chunkIndex: rawIdx } = req.params;
        const meta = chunkAdmission.get(req)!;
        if (!importTargetStillCurrent(req, meta.libraryId, meta.targetFolderPath)) return reply.code(403).send({ error: '导入权限已变化' });
        if (pendingSessions.has(uploadId) || completing.has(uploadId) || deleting.has(uploadId)) {
          return reply.code(409).send({ error: '文件正在合并或清理' });
        }
        const chunkIndex = Number(rawIdx);
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
          return reply.code(400).send({ error: '无效的分片序号' });
        }

        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from((req.body as Uint8Array) ?? []);
        if (buf.byteLength !== Math.min(meta.chunkSize, meta.fileSize - chunkIndex * meta.chunkSize)) {
          return reply.code(400).send({ error: '分片大小不符' });
        }
        if (meta.version !== 2) return reply.code(409).send({ error: '请重新选择原文件以验证旧上传会话' });
        if (meta.chunkHashes && digest(buf) !== meta.chunkHashes[chunkIndex]) return reply.code(409).send({ error: '分片内容与所选原文件不一致' });

        if (!hasFreeSpace(buf.byteLength)) return reply.code(507).send({ error: '可用空间不足，请先释放磁盘空间' });
        const partPath = path.join(cfg.tmpDir, 'chunks', uploadId, `chunk_${chunkIndex}.part`);
        const tmpPath = `${partPath}.${crypto.randomUUID().slice(0, 6)}.tmp`;
        pendingChunkBytes += buf.byteLength;
        try {
          await fsPromises.writeFile(tmpPath, buf);
          await fsPromises.rename(tmpPath, partPath);
          if (meta.chunkHashes) {
            const st = await fsPromises.lstat(partPath, { bigint: true }).catch(() => null);
            if (st?.isFile() && st.nlink === 1n && st.mtimeNs % 1_000_000n !== 0n) {
              let revMap = verifiedChunkRevisions.get(uploadId);
              if (!revMap) {
                revMap = new Map();
                verifiedChunkRevisions.set(uploadId, revMap);
              }
              revMap.set(chunkIndex, fileRevision(st));
            }
          }
        } finally {
          pendingChunkBytes -= buf.byteLength;
          await fsPromises.rm(tmpPath, { force: true });
        }
        return { ok: true, chunkIndex, receivedBytes: buf.byteLength };
      },
    );
  });

  app.post<{ Params: { uploadId: string }; Body: { companionId?: string; operationId?: string; albumId?: number | null; tagPaths?: string[]; autoIndexAi?: boolean; holdNameConflicts?: boolean } }>(
    '/api/import/chunked/:uploadId/complete',
    async (req, reply) => {
      const { uploadId } = req.params;
      const nonce = req.body?.operationId;
      if (nonce != null && !/^[a-f0-9]{32}$/.test(nonce)) return reply.code(400).send({ error: '上传操作编号无效' });
      const allowed = getAllowedLibraryIds(req);
      const operation = nonce ? digest(JSON.stringify([ownerKey(req), allowed, uploadId, req.body?.companionId ?? null, nonce])) : null;
      const cutoff = Date.now() - 24 * 3600_000;
      type CompletedReceipt = { target: { libraryId: number; folderPath: string }; result: ImportResult };
      const readReceipt = <T>(unit: string): T | null => {
        const row = db.prepare('SELECT result FROM import_receipts WHERE operation=? AND unit=? AND created_at>=?').get(operation, unit, cutoff);
        return row ? JSON.parse(String(row.result)) : null;
      };
      const saveReceipt = (unit: string, value: unknown) => {
        db.prepare('INSERT OR REPLACE INTO import_receipts VALUES (?,?,?,?)').run(operation, unit, JSON.stringify(value), Date.now());
      };

      if (operation) {
        db.prepare('DELETE FROM import_receipts WHERE created_at < ?').run(cutoff);
        const completed = readReceipt<CompletedReceipt | ImportResult>('');
        if (completed) {
          if ('target' in completed) {
            if (!importTargetStillCurrent(req, completed.target.libraryId, completed.target.folderPath)) {
              return reply.code(403).send({ error: '导入权限已变化' });
            }
            return resultWithStats(req, completed.result);
          }
          if (!sessionStillCurrent(req)) return reply.code(403).send({ error: '导入权限已变化' });
          return resultWithStats(req, { ...completed, duplicates: [], unsupportedFiles: [], errors: [] });
        }
      }

      const meta = await readSession(req, uploadId);
      const unlocked = getUnlockedFolderKeys(req);
      const canonicalTargetFolder = meta.targetFolderPath ? canonicalizeLibraryFolderPathById(db, meta.libraryId, meta.targetFolderPath) : '';
      if (getBlockingLockForFolder(db, meta.libraryId, canonicalTargetFolder, unlocked)) {
        return reply.code(403).send({ error: '目标文件夹已加密，请先解锁后再完成合并导入', folderLocked: true });
      }
      const sessions = [meta];
      if (req.body?.companionId) {
        const companion = await readSession(req, req.body.companionId);
        if (
          path.posix.dirname(meta.sourceKey ?? meta.filename) !== path.posix.dirname(companion.sourceKey ?? companion.filename) ||
          companion.libraryId !== meta.libraryId ||
          companion.targetFolderPath !== meta.targetFolderPath ||
          companion.organizeByMonth !== meta.organizeByMonth ||
          companion.structureMode !== meta.structureMode ||
          companion.relativeDir !== meta.relativeDir ||
          companion.skipDuplicates !== meta.skipDuplicates ||
          classifyFile(meta.filename)?.mediaType !== 'photo' ||
          classifyFile(companion.filename)?.ext !== 'mov' ||
          path.parse(meta.filename).name.toLowerCase() !== path.parse(companion.filename).name.toLowerCase()
        ) {
          return reply.code(400).send({ error: '照片与实况视频的文件名或导入设置不匹配' });
        }
        sessions.push(companion);
      }
      if (sessions.some((p) => p.version !== 2)) return reply.code(409).send({ error: '请重新选择原文件以验证旧上传会话' });
      if (sessions.some((p) => pendingSessions.has(p.uploadId) || completing.has(p.uploadId) || writers.has(p.uploadId) || deleting.has(p.uploadId))) {
        return reply.code(409).send({ error: '该文件正在传输或合并' });
      }

      const assemblyBytes = sessions.reduce((total, p) => total + p.fileSize, 0);
      if (!hasFreeSpace(assemblyBytes)) return reply.code(507).send({ error: '可用空间不足以合并上传文件' });

      let postAssign: ImportPostAssignOptions | undefined;
      try {
        postAssign = resolvePostAssign(req, req.body?.albumId, req.body?.tagPaths);
      } catch (err) {
        return sendTargetAuthError(reply, err);
      }

      pendingAssemblyBytes += assemblyBytes;
      const reqOwner = ownerKey(req);
      for (const p of sessions) completing.set(p.uploadId, { owner: p.owner ?? reqOwner, size: p.fileSize });
      const stagingDir = path.join(cfg.tmpDir, `import-chunked-${crypto.randomUUID()}`);
      try {
        await fsPromises.mkdir(stagingDir);
        const precomputedHashes = new Map<string, PrecomputedFileHash>();
        for (const p of sessions) {
          const assembled = await assemble(p, stagingDir);
          if (assembled.revision) {
            precomputedHashes.set(assembled.absPath, { hash: assembled.hash, revision: assembled.revision });
          }
        }
        const result = await importStagedUploads(db, cfg, scanner, {
          stagingDir,
          precomputedHashes,
          postAssign,
          allowedLibraryIds: getAllowedLibraryIds(req),
          unlockedFolderKeys: unlocked,
          libraryId: meta.libraryId,
          receipts: operation ? { read: (unit) => readReceipt(unit), save: saveReceipt } : undefined,
          targetFolderPath: meta.targetFolderPath,
          organizeByMonth: meta.organizeByMonth,
          structureMode: meta.structureMode,
          holdNameConflicts: req.body?.holdNameConflicts === true,
          skipDuplicates: meta.skipDuplicates,
          duplicateStillVisible: id => mediaAccessStillCurrent(req, id),
          assertTargetAllowed: (folder) => {
            if (!importTargetStillCurrent(req, meta.libraryId, folder)) throw new FolderOperationError('导入权限已变化', 403);
          },
        });
        if (!result.errorCount) {
          if (operation) saveReceipt('', { target: { libraryId: meta.libraryId, folderPath: canonicalTargetFolder }, result } satisfies CompletedReceipt);
          for (const p of sessions) {
            verifiedChunkRevisions.delete(p.uploadId);
            await fsPromises.rm(path.join(cfg.tmpDir, 'chunks', p.uploadId), { recursive: true, force: true });
          }
        }
        if (!importTargetStillCurrent(req, meta.libraryId, canonicalTargetFolder)) return reply.code(403).send({ error: '导入权限已变化' });
        maybeTriggerAutoAi(req, req.body?.autoIndexAi === true, result.importedCount);
        recordImportResult(db, req, result, 'web');
        return resultWithStats(req, result);
      } catch (err) {
        return sendTargetAuthError(reply, err, '分片合并导入失败');
      } finally {
        for (const p of sessions) completing.delete(p.uploadId);
        pendingAssemblyBytes -= assemblyBytes;
        await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
}
