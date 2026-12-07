import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber } from '../db/connection.js';
import { getLibraryStats } from '../db/queries.js';
import { FolderOperationError } from '../media/folderPath.js';
import { canonicalizeLibraryFolderPathById, getBlockingLockForFolder, getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { classifyFile } from '../media/formats.js';
import { executeLocalImport, importStagedUploads, previewLocalImport } from '../media/importer.js';
import type { ScanManager } from '../media/scanner.js';
import type { ImportDuplicateInfo, ImportResult } from '../types.js';
import { getAllowedLibraryIds, getRequestAuth, isLibraryAllowed } from './auth.js';
import { parsePositiveId, sendRouteError } from './routeUtils.js';

function sanitizeUploadFilename(raw: string): string {
  const base = path.basename(raw.replace(/\\/g, '/')).trim();
  return !base || base === '.' || base === '..' ? `upload_${crypto.randomUUID().slice(0, 8)}` : base.replace(/[\0]/g, '');
}

const sendTargetAuthError = (reply: FastifyReply, err: unknown) => {
  if (err instanceof FolderOperationError && err.statusCode === 403 && err.message.includes('加密')) {
    return reply.code(403).send({ error: err.message, folderLocked: true });
  }
  return sendRouteError(reply, err);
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
): void {
  const GIB = 1024 ** 3;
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
  const resultWithStats = (req: FastifyRequest, result: ImportResult) => ({
    ...result,
    duplicates: visibleDuplicates(req, result.duplicates),
    stats: getLibraryStats(db, getAllowedLibraryIds(req), readCurrentUnlocks(req)),
  });

  const resolveAndAuthorizeTarget = (
    req: FastifyRequest,
    rawLibraryId: number | null,
    targetFolderPath: string,
    opts?: { checkExists?: boolean; missingLibMsg?: string; forbiddenLibMsg?: string; lockedMsg?: string },
  ): { libraryId: number; folderPath: string } => {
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

  app.post('/api/import/upload', async (req, reply) => {
    if (activeMultipart >= 4) return reply.code(429).send({ error: '上传请求过多，请稍后重试' });
    activeMultipart++;
    const stagingDir = path.join(cfg.tmpDir, `import-${crypto.randomUUID()}`);
    let stagingCreated = false;
    let libraryId: number | null = null;
    let targetFolderPath = '';
    let organizeByMonth = false;
    let skipDuplicates = true;
    let fileCount = 0;
    let sourceMtime = 0;
    let preCheckedBeforeFiles = false;
    let stagedBytes = 0;
    let nextSpaceCheck = 0;

    try {
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          const val = String(part.value ?? '').trim();
          if (part.fieldname === 'mtimeMs') sourceMtime = Number(val);
          if (part.fieldname === 'libraryId' && val) {
            libraryId = Number(val);
            preCheckedBeforeFiles = false;
          } else if (part.fieldname === 'targetFolderPath') {
            targetFolderPath = val;
            preCheckedBeforeFiles = false;
          } else if (part.fieldname === 'organizeByMonth') {
            organizeByMonth = val === '1' || val === 'true';
          } else if (part.fieldname === 'skipDuplicates') {
            skipDuplicates = val !== '0' && val !== 'false';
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
          const cleanName = sanitizeUploadFilename(part.filename || 'file');
          let targetPath = path.join(stagingDir, cleanName);
          if (fs.existsSync(targetPath)) {
            let bucketIdx = 1;
            while (true) {
              const bucketDir = path.join(stagingDir, `dup_${bucketIdx}`);
              const candidate = path.join(bucketDir, cleanName);
              if (!fs.existsSync(candidate)) {
                await fsPromises.mkdir(bucketDir, { recursive: true });
                targetPath = candidate;
                break;
              }
              bucketIdx++;
            }
          }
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
              callback(null, chunk);
            },
          });
          await pipeline(part.file, budget, fs.createWriteStream(targetPath, { flags: 'wx' }));
          if (part.file.truncated) return reply.code(413).send({ error: '上传文件不完整，请重新选择文件' });
          await preserveUploadTime(targetPath, sourceMtime);
          sourceMtime = 0;
          fileCount++;
        }
      }

      if (fileCount === 0) return reply.code(400).send({ error: '请选择至少一个照片或视频文件' });

      const allowed = getAllowedLibraryIds(req);
      const unlocked = getUnlockedFolderKeys(req);
      ({ libraryId, folderPath: targetFolderPath } = resolveAndAuthorizeTarget(req, libraryId, targetFolderPath));
      if (!importTargetStillCurrent(req, libraryId, targetFolderPath)) return reply.code(403).send({ error: '导入权限已变化' });

      const result = await importStagedUploads(db, cfg, scanner, {
        stagingDir, allowedLibraryIds: allowed, unlockedFolderKeys: unlocked,
        libraryId, targetFolderPath, organizeByMonth, skipDuplicates,
        assertTargetAllowed: (folder) => {
          if (!importTargetStillCurrent(req, libraryId!, folder)) throw new FolderOperationError('导入权限已变化', 403);
        },
      });

      if (!importTargetStillCurrent(req, libraryId, targetFolderPath)) return reply.code(403).send({ error: '导入权限已变化' });
      return resultWithStats(req, result);
    } catch (err) {
      return sendRouteError(reply, err, '导入失败');
    } finally {
      activeMultipart--;
      if (stagingCreated) await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  app.post<{ Body: { sourcePath: string } }>('/api/import/local/preview', async (req, reply) => {
    try {
      const sourcePath = req.body?.sourcePath?.trim();
      if (!sourcePath) return reply.code(400).send({ error: '请提供待导入目录路径' });
      const preview = await previewLocalImport(db, sourcePath, cfg.allowedRoots, getUnlockedFolderKeys(req));
      if (!sessionStillCurrent(req)) return reply.code(403).send({ error: '导入权限已变化' });
      return { ...preview, duplicates: visibleDuplicates(req, preview.duplicates) };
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
    };
  }>('/api/import/local/execute', async (req, reply) => {
    const body = req.body;
    if (!body?.sourcePath?.trim()) return reply.code(400).send({ error: '请提供待导入目录路径' });

    let targetLibraryId: number;
    let canonicalFolder: string;
    try {
      const target = resolveAndAuthorizeTarget(req, Number(body.targetLibraryId), body.targetFolderPath ?? '', {
        missingLibMsg: '请选择目标图库目录',
        forbiddenLibMsg: '无权导入到该图库目录',
      });
      targetLibraryId = target.libraryId;
      canonicalFolder = target.folderPath;
    } catch (err) {
      return sendTargetAuthError(reply, err);
    }

    try {
      const result = await executeLocalImport(db, cfg, scanner, {
        sourcePath: body.sourcePath,
        targetLibraryId,
        targetFolderPath: canonicalFolder,
        structureMode: body.structureMode ?? 'flat',
        transferMode: body.transferMode === 'move' ? 'move' : 'copy',
        skipDuplicates: body.skipDuplicates !== false,
        unlockedFolderKeys: getUnlockedFolderKeys(req),
        assertTargetAllowed: (folder) => {
          if (!importTargetStillCurrent(req, targetLibraryId, folder)) throw new FolderOperationError('导入权限已变化', 403);
        },
      });
      if (!importTargetStillCurrent(req, targetLibraryId, canonicalFolder)) return reply.code(403).send({ error: '导入权限已变化' });
      return resultWithStats(req, result);
    } catch (err) {
      return sendRouteError(reply, err);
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
    skipDuplicates: boolean;
    chunkSize: number;
    totalChunks: number;
  }

  const digest = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');
  const completing = new Set<string>();
  const writers = new Map<string, number>();
  const pendingSessions = new Map<string, { owner: string; size: number }>();
  const CHUNK_SESSION_TTL_MS = 48 * 3600_000;

  function reserveSession(id: string, owner: string, size: number): () => void {
    if (pendingSessions.has(id)) throw new FolderOperationError('上传会话正在创建，请稍后重试', 409);
    const root = path.join(cfg.tmpDir, 'chunks');
    const entries = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : [];
    const now = Date.now();
    let total = 0, own = 0, ownCount = 0, count = 0, resumed = false;
    for (const ent of entries) {
      if (!ent.isDirectory() || pendingSessions.has(ent.name) || completing.has(ent.name)) continue;
      const sessionDir = path.join(root, ent.name);
      let meta: ChunkUploadMeta;
      try {
        meta = JSON.parse(fs.readFileSync(path.join(sessionDir, 'meta.json'), 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          const dirStat = fs.statSync(sessionDir, { throwIfNoEntry: false });
          if (dirStat && now - dirStat.mtimeMs > 60_000) {
            try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch { /* ignore */ }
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
    const added = resumed ? 0 : size;
    if ((!resumed && (count >= 128 || ownCount >= 32)) || total + added > 64 * GIB || own + added > 16 * GIB) {
      throw new FolderOperationError('未完成上传占用的额度已满，请先完成或等待过期', 429);
    }
    if (freeSpace() < total + added + GIB) throw new FolderOperationError('可用空间不足以安全继续上传', 507);
    pendingSessions.set(id, { owner, size: added });
    return () => pendingSessions.delete(id);
  }

  let lastChunkSweepTs = 0;
  async function pruneStaleChunkUploads(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - lastChunkSweepTs < 30 * 60_000) return;
    lastChunkSweepTs = now;
    const chunksRoot = path.join(cfg.tmpDir, 'chunks');
    for (const ent of await fsPromises.readdir(chunksRoot, { withFileTypes: true }).catch(() => [])) {
      if (!ent.isDirectory() || completing.has(ent.name) || writers.has(ent.name)) continue;
      const sessionDir = path.join(chunksRoot, ent.name);
      const dirStat =
        (await fsPromises.stat(path.join(sessionDir, 'meta.json')).catch(() => null)) ??
        (await fsPromises.stat(sessionDir).catch(() => null));
      if (dirStat && now - dirStat.mtimeMs > CHUNK_SESSION_TTL_MS) {
        await fsPromises.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  setTimeout(() => { void pruneStaleChunkUploads(true); }, 5000).unref();

  const ownerKey = (req: FastifyRequest) => String(getRequestAuth(req)?.currentUser?.id ?? 'local-admin');
  function legacySessionId(
    req: FastifyRequest,
    meta: Pick<ChunkUploadMeta, 'filename' | 'fileSize' | 'mtimeMs' | 'libraryId' | 'targetFolderPath' | 'organizeByMonth' | 'skipDuplicates'>,
  ) {
    const username = getRequestAuth(req)?.currentUser?.username ?? 'admin';
    return digest([username, meta.filename, meta.fileSize, meta.mtimeMs, meta.libraryId, meta.targetFolderPath, Number(meta.organizeByMonth), Number(meta.skipDuplicates)].join('|')).slice(0, 24);
  }
  async function readSession(req: FastifyRequest, id: string): Promise<ChunkUploadMeta> {
    if (!/^[a-f0-9]{24}$/.test(id)) throw new FolderOperationError('无效的上传会话', 400);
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

  async function assemble(meta: ChunkUploadMeta, stagingDir: string) {
    const dest = await fsPromises.open(path.join(stagingDir, meta.filename), 'wx');
    try {
      for (let i = 0; i < meta.totalChunks; i++) {
        const part = path.join(cfg.tmpDir, 'chunks', meta.uploadId, `chunk_${i}.part`);
        const buf = await fsPromises.readFile(part).catch(() => null);
        if (buf?.length !== Math.min(meta.chunkSize, meta.fileSize - i * meta.chunkSize)) {
          throw new FolderOperationError(`分片 #${i} 不完整，请继续上传`, 400);
        }
        if (meta.chunkHashes && digest(buf) !== meta.chunkHashes[i]) {
          throw new FolderOperationError(`分片 #${i} 校验失败，请重新选择原文件续传`, 409);
        }
        await dest.writeFile(buf);
      }
    } finally {
      await dest.close();
    }
    await preserveUploadTime(path.join(stagingDir, meta.filename), meta.mtimeMs);
  }

  app.post<{
    Body: {
      filename?: string; fileSize?: number; mtimeMs?: number; libraryId?: number; targetFolderPath?: string;
      organizeByMonth?: boolean; skipDuplicates?: boolean; sourceKey?: string; chunkSize?: number; chunkHashes?: string[];
    };
  }>('/api/import/chunked/init', async (req, reply) => {
    void pruneStaleChunkUploads(false);
    const body = req.body ?? {};
    const cleanName = sanitizeUploadFilename(String(body.filename ?? ''));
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
    const skipDuplicates = body.skipDuplicates !== false;
    const owner = ownerKey(req);
    const sessionKey = [owner, cleanName, fileSize, mtimeMs, libraryId, targetFolderPath, organizeByMonth, skipDuplicates, chunkSize, String(body.sourceKey ?? '')];
    const uploadId = chunkHashes ? digest(JSON.stringify([...sessionKey, chunkHashes])).slice(0, 24) : crypto.randomBytes(12).toString('hex');
    if (completing.has(uploadId)) return reply.code(409).send({ error: '文件正在合并，请稍后重试' });

    const chunkDir = path.join(cfg.tmpDir, 'chunks', uploadId);
    const meta: ChunkUploadMeta = {
      version: 2, chunkHashes, owner, sourceKey: String(body.sourceKey ?? cleanName), uploadId,
      filename: cleanName, fileSize, mtimeMs, libraryId, targetFolderPath, organizeByMonth, skipDuplicates, chunkSize, totalChunks,
    };
    const releaseReservation = reserveSession(uploadId, owner, fileSize);
    const hadMeta = fs.existsSync(path.join(chunkDir, 'meta.json'));
    try {
      await fsPromises.mkdir(chunkDir, { recursive: true });
      const tempMeta = path.join(chunkDir, `${crypto.randomUUID()}.json`);
      await fsPromises.writeFile(tempMeta, JSON.stringify(meta));
      await fsPromises.rename(tempMeta, path.join(chunkDir, 'meta.json'));
    } catch (err) {
      if (!hadMeta) await fsPromises.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    } finally {
      releaseReservation();
    }

    const uploadedChunks: number[] = [];
    if (chunkHashes) {
      const candidates = [uploadId, digest(JSON.stringify(sessionKey)).slice(0, 24)];
      if (!body.sourceKey || body.sourceKey === cleanName) candidates.push(legacySessionId(req, meta));
      const found = new Set<number>();
      for (const candidate of candidates) {
        const prior = candidate === uploadId ? meta : await readSession(req, candidate).catch(() => null);
        if (!prior || prior.chunkSize !== chunkSize || prior.totalChunks !== totalChunks) continue;
        const dir = path.join(cfg.tmpDir, 'chunks', candidate);
        for (const entry of await fsPromises.readdir(dir).catch(() => [])) {
          const match = /^chunk_(\d+)\.part$/.exec(entry);
          if (!match) continue;
          const i = Number(match[1]);
          if (i >= totalChunks || found.has(i)) continue;
          const part = await fsPromises.readFile(path.join(dir, entry)).catch(() => null);
          if (!part || part.length !== Math.min(chunkSize, fileSize - i * chunkSize) || digest(part) !== chunkHashes[i]) continue;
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
      }
      uploadedChunks.push(...Array.from(found).sort((a, b) => a - b));
    }

    return { uploadId, chunkSize, totalChunks, uploadedChunks };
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
          if (activeChunkRequests >= 8) return reply.code(429).send({ error: '上传请求过多，请稍后重试' });
          activeChunkRequests++;
          const release = () => {
            reply.raw.off('finish', release);
            reply.raw.off('close', release);
            activeChunkRequests--;
          };
          reply.raw.once('finish', release);
          reply.raw.once('close', release);
          const meta = await readSession(req, req.params.uploadId);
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
        if (completing.has(uploadId)) return reply.code(409).send({ error: '文件正在合并' });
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
        writers.set(uploadId, (writers.get(uploadId) ?? 0) + 1);
        try {
          await fsPromises.writeFile(tmpPath, buf);
          await fsPromises.rename(tmpPath, partPath);
        } finally {
          pendingChunkBytes -= buf.byteLength;
          const remaining = writers.get(uploadId)! - 1;
          if (remaining) writers.set(uploadId, remaining);
          else writers.delete(uploadId);
          await fsPromises.rm(tmpPath, { force: true });
        }
        return { ok: true, chunkIndex, receivedBytes: buf.byteLength };
      },
    );
  });

  app.post<{ Params: { uploadId: string }; Body: { companionId?: string; operationId?: string } }>(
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
      if (sessions.some((p) => completing.has(p.uploadId) || writers.has(p.uploadId))) return reply.code(409).send({ error: '该文件正在合并' });

      const assemblyBytes = sessions.reduce((total, p) => total + p.fileSize, 0);
      if (!hasFreeSpace(assemblyBytes)) return reply.code(507).send({ error: '可用空间不足以合并上传文件' });

      pendingAssemblyBytes += assemblyBytes;
      for (const p of sessions) completing.add(p.uploadId);
      const stagingDir = path.join(cfg.tmpDir, `import-chunked-${crypto.randomUUID()}`);
      try {
        await fsPromises.mkdir(stagingDir);
        for (const p of sessions) await assemble(p, stagingDir);
        const result = await importStagedUploads(db, cfg, scanner, {
          stagingDir,
          allowedLibraryIds: getAllowedLibraryIds(req),
          unlockedFolderKeys: unlocked,
          libraryId: meta.libraryId,
          receipts: operation ? { read: (unit) => readReceipt(unit), save: saveReceipt } : undefined,
          targetFolderPath: meta.targetFolderPath,
          organizeByMonth: meta.organizeByMonth,
          skipDuplicates: meta.skipDuplicates,
          assertTargetAllowed: (folder) => {
            if (!importTargetStillCurrent(req, meta.libraryId, folder)) throw new FolderOperationError('导入权限已变化', 403);
          },
        });
        if (!result.errorCount) {
          if (operation) saveReceipt('', { target: { libraryId: meta.libraryId, folderPath: canonicalTargetFolder }, result } satisfies CompletedReceipt);
          for (const p of sessions) await fsPromises.rm(path.join(cfg.tmpDir, 'chunks', p.uploadId), { recursive: true, force: true });
        }
        if (!importTargetStillCurrent(req, meta.libraryId, canonicalTargetFolder)) return reply.code(403).send({ error: '导入权限已变化' });
        return resultWithStats(req, result);
      } catch (err) {
        return sendRouteError(reply, err, '分片合并导入失败');
      } finally {
        for (const p of sessions) completing.delete(p.uploadId);
        pendingAssemblyBytes -= assemblyBytes;
        await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );
}
