import { debugFallback } from '../services/logger.js';
import {
  type ChunkUploadMeta,
  assemble,
  digest,
  sanitizeUploadFilename,
  sanitizeUploadRelativeDir,
} from './uploadStaging.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { FolderOperationError } from '../media/folderPath.js';
import {
  canonicalizeLibraryFolderPathById,
  getBlockingLockForFolder,
  getUnlockedFolderKeys,
} from '../media/folderPrivacy.js';
import { classifyFile } from '../media/formats.js';
import { fileRevision } from '../media/hash.js';
import {
  importStagedUploads,
  type ImportPostAssignOptions,
  type PrecomputedFileHash,
} from '../media/importer.js';
import { recordImportResult } from '../transferHistory.js';
import { INVALID_UPLOAD_DIRECTORY, uploadSourceDirectory } from '../uploadDirectory.js';
import type { ImportResult } from '../types.js';
import { getAllowedLibraryIds, getRequestAuth, isLibraryAllowed } from './auth.js';

import type { ImportContext } from './importContext.js';

export function registerChunkedUploadRoutes(app: FastifyInstance, context: ImportContext): void {
  const {
    cfg, db, scanner, sessionStillCurrent, importTargetStillCurrent, mediaAccessStillCurrent,
    GIB, ownerKey, maybeTriggerAutoAi, resolvePostAssign, freeSpace, pending, hasFreeSpace,
    resultWithStats, resolveAndAuthorizeTarget, sendTargetAuthError,
  } = context;

  let activeChunkRequests = 0;
  const completing = new Map<string, { owner: string; size: number }>();
  const deleting = new Set<string>();
  const writers = new Map<string, number>();
  const pendingSessions = new Map<string, { owner: string; size: number }>();
  const verifiedChunkRevisions = new Map<string, Map<number, string>>();
  const CHUNK_SESSION_TTL_MS = 48 * 3600_000;

  let reserveQueue: Promise<unknown> = Promise.resolve();
  async function reserveSession(id: string, owner: string, size: number): Promise<() => void> {
    const task = reserveQueue.catch(() => debugFallback('import.waitForReservation')).then(async () => {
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
          if (err instanceof SyntaxError) {
            if (ent.name === id) throw new FolderOperationError('该上传会话损坏，请重新选择文件', 409);
            continue; // Keep the broken directory isolated until normal stale cleanup.
          }
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            const dirStat = await fsPromises.stat(sessionDir).catch(() => null);
            if (dirStat && now - dirStat.mtimeMs > 60_000) {
              await fsPromises.rm(sessionDir, { recursive: true, force: true }).catch(() => debugFallback('import.removeSession'));
            }
            continue;
          }
          throw new FolderOperationError('存在无法核验的上传会话，请稍后重试', 503);
        }
        if (!Number.isSafeInteger(meta?.fileSize) || meta.fileSize <= 0) {
          if (ent.name === id) throw new FolderOperationError('该上传会话损坏，请重新选择文件', 409);
          continue;
        }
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
      if (!hasFreeSpace(await freeSpace(), total + added)) throw new FolderOperationError('可用空间不足以安全继续上传', 507);
      pendingSessions.set(id, { owner, size });
      return () => pendingSessions.delete(id);
    });
    reserveQueue = task.catch(() => debugFallback('import.finishReservation'));
    return task;
  }

  let lastChunkSweepTs = 0;
  async function pruneStaleChunkUploads(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - lastChunkSweepTs < 5 * 60_000) return;
    lastChunkSweepTs = now;
    const chunksRoot = path.join(cfg.tmpDir, 'chunks');
    for (const ent of await fsPromises.readdir(chunksRoot, { withFileTypes: true }).catch(() => [])) {
      if (!ent.isDirectory() || pendingSessions.has(ent.name) || completing.has(ent.name) || writers.has(ent.name) || deleting.has(ent.name)) continue;
      const sessionDir = path.join(chunksRoot, ent.name);
      const dirStat =
        (await fsPromises.stat(path.join(sessionDir, 'meta.json')).catch(() => null)) ??
        (await fsPromises.stat(sessionDir).catch(() => null));
      if (!dirStat || now - dirStat.mtimeMs < 15 * 60_000) continue;
      const empty = (await fsPromises.readdir(sessionDir).catch(() => ['unknown'])).every(name => name === 'meta.json');
      if (pendingSessions.has(ent.name) || completing.has(ent.name) || writers.has(ent.name) || deleting.has(ent.name)) continue;
      if (empty || now - dirStat.mtimeMs > CHUNK_SESSION_TTL_MS) {
        verifiedChunkRevisions.delete(ent.name);
        await fsPromises.rm(sessionDir, { recursive: true, force: true }).catch(() => debugFallback('import.pruneSession'));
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
    let meta: ChunkUploadMeta;
    try { meta = JSON.parse(raw); }
    catch { throw new FolderOperationError('上传会话已损坏', 409); }
    if (!Number.isSafeInteger(meta?.fileSize) || meta.fileSize <= 0) throw new FolderOperationError('上传会话已损坏', 409);
    let owned = meta.owner === ownerKey(req);
    if (meta.owner === undefined && meta.uploadId === id && legacySessionId(req, meta) === id) {
      const user = getRequestAuth(req)?.currentUser;
      const created = user?.id ? db.prepare('SELECT created_at FROM users WHERE id=?').get(user.id)?.created_at : null;
      owned = user?.id == null || Boolean(created && Date.parse(String(created)) <= (await fsPromises.stat(file)).mtimeMs);
    }
    if (!owned || !isLibraryAllowed(req, meta.libraryId)) throw new FolderOperationError('无权使用该上传会话', 403);
    return meta;
  }

  app.post<{
    Body: {
      filename?: string; fileSize?: number; mtimeMs?: number; libraryId?: number; targetFolderPath?: string;
      organizeByMonth?: boolean; structureMode?: 'flat' | 'preserve' | 'by_month'; relativeDir?: string;
      skipDuplicates?: boolean; sourceKey?: string; chunkSize?: number; chunkHashes?: string[];
    };
  }>('/api/import/chunked/init', { config: { minRole: 'member' } }, async (req, reply) => {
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
        lockedMsg: '目标文件夹已上锁，请先解锁后再上传导入',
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
                if (!hasFreeSpace(await freeSpace(), part.length)) continue;
                pending.chunkBytes += part.length;
                const tmp = path.join(chunkDir, `${crypto.randomUUID()}.tmp`);
                try {
                  await fsPromises.writeFile(tmp, part);
                  await fsPromises.rename(tmp, path.join(chunkDir, entry));
                } finally {
                  pending.chunkBytes -= part.length;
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
          await fsPromises.rm(chunkDir, { recursive: true, force: true }).catch(() => debugFallback('import.removeChunks'));
        }
        return reply.code(403).send({ error: '导入权限已变化' });
      }
    } catch (err) {
      if (!hadMeta) await fsPromises.rm(chunkDir, { recursive: true, force: true }).catch(() => debugFallback('import.removeChunks'));
      throw err;
    } finally {
      releaseReservation();
    }

    return { uploadId, chunkSize, totalChunks, uploadedChunks };
  });

  app.delete<{ Params: { uploadId: string } }>('/api/import/chunked/:uploadId', { config: { minRole: 'member' } }, async (req, reply) => {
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
        await fsPromises.rm(path.join(cfg.tmpDir, 'chunks', uploadId), { recursive: true, force: true }).catch(() => debugFallback('import.cancelUpload'));
      } finally {
        deleting.delete(uploadId);
      }
      return { ok: true, uploadId };
    } catch (err) {
      return sendTargetAuthError(reply, err);
    }
  });

  const chunkAdmission = new WeakMap<FastifyRequest, { meta: ChunkUploadMeta; writing: boolean; release: () => void }>();
  void app.register(async (chunks) => {
    chunks.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 12 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    chunks.put<{ Params: { uploadId: string; chunkIndex: string } }>(
      '/api/import/chunked/:uploadId/:chunkIndex',
      {
        config: { minRole: 'member' },
        bodyLimit: 12 * 1024 * 1024,
        onRequest: async (req, reply) => {
          const disconnected = () => req.raw.aborted || reply.raw.destroyed || reply.raw.closed || reply.raw.writableEnded;
          // Global hooks may already have awaited a disk check. A close event
          // that happened then will never be delivered to a new listener.
          if (disconnected()) return reply.hijack();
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
          // Protect the metadata read too. Deletion, reinitialization and
          // completion must not race admission while readSession is awaiting I/O.
          activeChunkRequests++;
          writers.set(uploadId, (writers.get(uploadId) ?? 0) + 1);
          let released = false;
          const release = () => {
            if (released || chunkAdmission.get(req)?.writing) return;
            released = true;
            chunkAdmission.delete(req);
            req.raw.off('aborted', release);
            reply.raw.off('finish', release);
            reply.raw.off('close', release);
            activeChunkRequests--;
            const remaining = (writers.get(uploadId) ?? 1) - 1;
            if (remaining > 0) writers.set(uploadId, remaining);
            else writers.delete(uploadId);
          };
          req.raw.once('aborted', release);
          reply.raw.once('finish', release);
          reply.raw.once('close', release);
          try {
            const meta = await readSession(req, uploadId);
            if (released || disconnected()) {
              release();
              return reply.hijack();
            }
            if (!importTargetStillCurrent(req, meta.libraryId, meta.targetFolderPath)) {
              release();
              return reply.code(403).send({ error: '导入权限已变化' });
            }
            chunkAdmission.set(req, { meta, writing: false, release });
          } catch (error) {
            release();
            throw error;
          }
        },
      },
      async (req, reply) => {
        const { uploadId, chunkIndex: rawIdx } = req.params;
        const available = await freeSpace();
        const admission = chunkAdmission.get(req);
        if (!admission) return reply.hijack();
        const { meta } = admission;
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

        if (!hasFreeSpace(available, buf.byteLength)) return reply.code(507).send({ error: '可用空间不足，请先释放磁盘空间' });
        const partPath = path.join(cfg.tmpDir, 'chunks', uploadId, `chunk_${chunkIndex}.part`);
        const tmpPath = `${partPath}.${crypto.randomUUID().slice(0, 6)}.tmp`;
        // A disconnect cannot cancel a writeFile already submitted to the OS.
        // Keep its writer lease until the last rename or cleanup has settled.
        admission.writing = true;
        pending.chunkBytes += buf.byteLength;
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
          try {
            await fsPromises.rm(tmpPath, { force: true });
          } finally {
            pending.chunkBytes -= buf.byteLength;
            admission.writing = false;
            admission.release();
          }
        }
        return { ok: true, chunkIndex, receivedBytes: buf.byteLength };
      },
    );
  });

  app.post<{ Params: { uploadId: string }; Body: { companionId?: string; operationId?: string; albumId?: number | null; tagPaths?: string[]; autoIndexAi?: boolean; holdNameConflicts?: boolean } }>(
    '/api/import/chunked/:uploadId/complete',
    { config: { minRole: 'member' } }, async (req, reply) => {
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
        return reply.code(403).send({ error: '目标文件夹已上锁，请先解锁后再完成合并导入', folderLocked: true });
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
      const available = await freeSpace();
      if (sessions.some((p) => pendingSessions.has(p.uploadId) || completing.has(p.uploadId) || writers.has(p.uploadId) || deleting.has(p.uploadId))) {
        return reply.code(409).send({ error: '该文件正在传输或合并' });
      }

      const assemblyBytes = sessions.reduce((total, p) => total + p.fileSize, 0);
      if (!hasFreeSpace(available, assemblyBytes)) return reply.code(507).send({ error: '可用空间不足以合并上传文件' });

      let postAssign: ImportPostAssignOptions | undefined;
      try {
        postAssign = resolvePostAssign(req, req.body?.albumId, req.body?.tagPaths);
      } catch (err) {
        return sendTargetAuthError(reply, err);
      }

      pending.assemblyBytes += assemblyBytes;
      const reqOwner = ownerKey(req);
      for (const p of sessions) completing.set(p.uploadId, { owner: p.owner ?? reqOwner, size: p.fileSize });
      const stagingDir = path.join(cfg.tmpDir, `import-chunked-${crypto.randomUUID()}`);
      try {
        await fsPromises.mkdir(stagingDir);
        const precomputedHashes = new Map<string, PrecomputedFileHash>();
        for (const p of sessions) {
          const assembled = await assemble(cfg, verifiedChunkRevisions, p, stagingDir);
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
        pending.assemblyBytes -= assemblyBytes;
        await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => debugFallback('import.removeStage'));
      }
    },
  );
}
