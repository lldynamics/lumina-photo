import { EXPORT_SELECTION_LIMIT } from '../exportSelection.js';
import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber } from '../db/connection.js';
import { buildScopedMediaFilter, buildWhereClause, sanitizeMediaFilterParams } from '../db/queries.js';
import { transferMediaFiles } from '../media/fileTransfer.js';
import { FolderOperationError, resolveSafeFolderDir } from '../media/folderAlbums.js';
import { normalizeFolderPath } from '../media/folderPath.js';
import { buildPrivacySqlCondition, getUnlockedFolderKeyList, getUnlockedFolderKeys } from '../media/folderPrivacy.js';
import { renderJpegExportBuffer } from '../media/imagePipeline.js';
import { assertNotOverlappingRegisteredLibraries } from '../media/importer.js';
import { rootAttachment, rootAvailable } from '../media/libraryRoots.js';
import { appStorageExclusion, isPathWithinAllowedRoots, resolveSafeMediaPath } from '../media/osTrash.js';
import { appendZipBuffer, appendZipFile } from '../media/zipEntries.js';
import type { ExportQuality, ExportRequest, LocalExportResult, MediaFilterParams, MediaType } from '../types.js';
import { getAllowedLibraryIds, getRequestAuth } from './auth.js';
import { parsePositiveIdArray, safeZipFilename, streamMediaZipArchive } from './routeUtils.js';

interface ExportMediaRow {
  id: number;
  rootPath: string;
  rootIdentity: string | null;
  relPath: string;
  folderPath: string;
  filename: string;
  ext: string;
  mediaType: MediaType;
  livePhotoRelPath: string | null;
  fileSize: number;
  liveSize: number | null;
}

const EXPORT_MEDIA_SELECT = `
  SELECT m.id, l.root_path, l.root_identity, m.rel_path, m.folder_path, m.filename, m.ext, m.media_type, m.live_photo_rel_path, m.file_size, m.live_photo_size
  FROM media m
  JOIN libraries l ON l.id = m.library_id
`;

function validateExportRequest(body: ExportRequest | undefined, reply: FastifyReply): body is ExportRequest {
  if (!body || !['selection', 'folder', 'filter'].includes(body.scope)) {
    reply.code(400).send({ error: '无效的导出范围' });
    return false;
  }
  if ((body.mediaIds && (!Array.isArray(body.mediaIds) || body.mediaIds.length > EXPORT_SELECTION_LIMIT)) || Buffer.byteLength(JSON.stringify(body)) > 2_000_000) {
    reply.code(413).send({ error: '导出请求过大，请缩小选择范围' });
    return false;
  }
  return true;
}

function resolveExportMediaList(
  db: DatabaseSync,
  req: ExportRequest,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
): ExportMediaRow[] {
  const queryExportRows = (whereSql: string, params: Array<string | number>) =>
    db.prepare(`${EXPORT_MEDIA_SELECT} ${whereSql} ORDER BY m.taken_at_ts DESC, m.id DESC`).all(...params) as Array<Record<string, unknown>>;

  let rows: Array<Record<string, unknown>> = [];
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'locked_only', unlockedKeys });

  if (req.scope === 'selection') {
    const ids = parsePositiveIdArray(req.mediaIds);
    if (ids.length === 0) return [];
    rows = queryExportRows(`WHERE m.deleted_at IS NULL AND m.id IN (SELECT value FROM json_each(?)) ${scope.andSql}`, [
      JSON.stringify(ids),
      ...scope.params,
    ]);
  } else if (req.scope === 'folder') {
    const libraryId = Number(req.libraryId);
    if (!Number.isInteger(libraryId) || libraryId <= 0) return [];
    if (Array.isArray(allowedLibraryIds) && !allowedLibraryIds.includes(libraryId)) return [];
    const cleanFolder = normalizeFolderPath(req.folderPath ?? '');
    const includeSub = req.includeSubfolders !== false;
    const folderPriv = buildPrivacySqlCondition(db, 'm', { kind: 'folder', targetLibraryId: libraryId, targetFolderPath: cleanFolder, unlockedKeys });
    const privSql = folderPriv.clause ? `AND ${folderPriv.clause}` : '';
    if (!cleanFolder && includeSub) {
      rows = queryExportRows(`WHERE m.deleted_at IS NULL AND m.library_id = ? ${privSql}`, [libraryId, ...folderPriv.params]);
    } else if (includeSub) {
      rows = queryExportRows(`WHERE m.deleted_at IS NULL AND m.library_id = ? AND (m.folder_path = ? OR instr(m.folder_path, ?) = 1) ${privSql}`, [
        libraryId,
        cleanFolder,
        `${cleanFolder}/`,
        ...folderPriv.params,
      ]);
    } else {
      rows = queryExportRows(`WHERE m.deleted_at IS NULL AND m.library_id = ? AND m.folder_path = ? ${privSql}`, [libraryId, cleanFolder, ...folderPriv.params]);
    }
  } else {
    const rawFilter = req.filter && typeof req.filter === 'object' ? req.filter : undefined;
    const finiteCoords =
      typeof rawFilter?.minLat === 'number' && Number.isFinite(rawFilter.minLat) &&
      typeof rawFilter?.maxLat === 'number' && Number.isFinite(rawFilter.maxLat) &&
      typeof rawFilter?.minLng === 'number' && Number.isFinite(rawFilter.minLng) &&
      typeof rawFilter?.maxLng === 'number' && Number.isFinite(rawFilter.maxLng)
        ? { minLat: rawFilter.minLat, maxLat: rawFilter.maxLat, minLng: rawFilter.minLng, maxLng: rawFilter.maxLng }
        : undefined;
    const filter: MediaFilterParams = {
      ...sanitizeMediaFilterParams(rawFilter),
      ...(rawFilter?.trashedOnly === true ? { trashedOnly: true } : {}),
      ...finiteCoords,
      unlockedFolderKeys: Array.isArray(unlockedKeys) ? unlockedKeys : unlockedKeys ? Array.from(unlockedKeys) : [],
      ...(Array.isArray(allowedLibraryIds) ? { allowedLibraryIds } : {}),
    };
    const where = buildWhereClause(db, filter);
    rows = queryExportRows(where.sql, where.params as Array<string | number>);
  }

  if (req.expectedCount !== undefined && req.expectedCount !== rows.length) {
    throw Object.assign(new Error(`导出范围已变化（实际 ${rows.length} 项），请刷新后重新选择`), { statusCode: 409 });
  }
  return rows.map((r) => ({
    id: toNumber(r.id),
    rootPath: String(r.root_path),
    rootIdentity: r.root_identity == null ? null : String(r.root_identity),
    relPath: String(r.rel_path),
    folderPath: String(r.folder_path),
    filename: String(r.filename),
    ext: String(r.ext),
    mediaType: r.media_type as MediaType,
    fileSize: toNumber(r.file_size),
    liveSize: r.live_photo_size == null ? null : toNumber(r.live_photo_size),
    livePhotoRelPath: r.live_photo_rel_path === null ? null : String(r.live_photo_rel_path),
  }));
}

function computeRelativeExportDir(item: ExportMediaRow, req: ExportRequest): string {
  if (!req.preserveFolders) return '';
  if (req.scope === 'folder' && req.folderPath) {
    const base = normalizeFolderPath(req.folderPath);
    if (item.folderPath === base) return '';
    if (item.folderPath.startsWith(`${base}/`)) return item.folderPath.slice(base.length + 1);
  }
  return item.folderPath;
}

function unavailableSelections(req: ExportRequest, available: number) {
  if (req.scope !== 'selection') return 0;
  return Math.max(0, new Set(parsePositiveIdArray(req.mediaIds)).size - available);
}

function selectionWarnings(req: ExportRequest, available: number) {
  const missing = unavailableSelections(req, available);
  return missing ? [`选中的照片或视频有 ${missing} 项已不可用`] : [];
}

function exportSnapshot(items: ExportMediaRow[], includeMotion?: boolean) {
  const hash = crypto.createHash('sha256');
  for (const item of [...items].sort((a, b) => a.id - b.id)) {
    hash.update(JSON.stringify([item.id, item.rootPath, item.relPath, item.fileSize, includeMotion && item.livePhotoRelPath, includeMotion && item.liveSize]));
  }
  return hash.digest('hex');
}

async function verifyExportFile(root: string, rel: string, expectedSize: number | null) {
  const file = resolveSafeMediaPath(root, rel);
  const stat = await fsPromises.stat(file);
  if (!stat.isFile() || (expectedSize !== null && stat.size !== expectedSize)) {
    throw new Error('文件大小或类型已改变');
  }
  await fsPromises.access(file, fsPromises.constants.R_OK);
  return file;
}

async function renderItemForExport(
  cfg: AppConfig,
  item: ExportMediaRow,
  absPath: string,
  quality: ExportQuality,
  checkAccess: () => void,
): Promise<{ buffer: Buffer | null; exportFilename: string }> {
  if (quality === 'original' || item.mediaType === 'video') {
    return { buffer: null, exportFilename: item.filename };
  }
  const buffer = await renderJpegExportBuffer(cfg, absPath, item.ext, quality === 'high' ? 2048 : 1440, quality === 'high' ? 86 : 80, item.rootPath, checkAccess);
  return { buffer, exportFilename: `${path.parse(item.filename).name}.jpg` };
}

export function registerExportRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  sessionStillCurrent: (req: FastifyRequest) => boolean,
  mediaAccessStillCurrent: (req: FastifyRequest, id: number, includeDeleted?: boolean) => boolean,
  readCurrentUnlocks: (req: FastifyRequest) => ReadonlySet<string>,
): void {
  class ExportAccessChanged extends Error {}
  const activeDownloads = new Set<string>();
  let activeLocalExports = 0;
  const jobs = new Map<string, { req: ExportRequest; snapshot: string; owner: number | null; allowedLibraryIds: number[] | null; expiresAt: number }>();
  let preparing = 0;
  const preparingOwners = new Set<number | null>();

  const pruneExpiredJobs = () => {
    const now = Date.now();
    for (const [k, v] of jobs.entries()) if (v.expiresAt <= now) jobs.delete(k);
  };

  app.post<{ Body: ExportRequest }>('/api/export/prepare', async (req, reply) => {
    pruneExpiredJobs();
    if (!validateExportRequest(req.body, reply)) return;
    const body = req.body;
    const owner = getRequestAuth(req)?.currentUser?.id ?? null;
    if (preparing >= 4 || preparingOwners.has(owner) || jobs.size >= 32 || [...jobs.values()].filter((j) => j.owner === owner).length >= 5) {
      return reply.code(429).send({ error: '导出任务过多，请稍后重试' });
    }
    preparing++;
    preparingOwners.add(owner);
    try {
      const allowed = getAllowedLibraryIds(req);
      const items = resolveExportMediaList(db, body, allowed, getUnlockedFolderKeyList(req));
      if (items.length === 0) return reply.code(400).send({ error: '没有可导出的照片或视频' });

      const warnings = selectionWarnings(body, items.length);
      const rootOnlineCache = new Map<string, boolean>();
      const isRootOnline = (rootPath: string, rootIdentity: string | null) => {
        const key = `${rootPath}\0${rootIdentity ?? ''}`;
        let ok = rootOnlineCache.get(key);
        if (ok === undefined) {
          ok = rootAvailable(rootPath, rootIdentity);
          rootOnlineCache.set(key, ok);
        }
        return ok;
      };
      const verifiedDirs = new Set<string>();
      const verifyExportFast = async (root: string, rel: string, expectedSize: number | null) => {
        const dirRel = path.posix.dirname(rel);
        const dirKey = `${root}\0${dirRel}`;
        let file: string;
        if (verifiedDirs.has(dirKey)) {
          file = path.resolve(root, rel);
          const lstat = await fsPromises.lstat(file);
          if (lstat.isSymbolicLink()) file = resolveSafeMediaPath(root, rel);
        } else {
          file = resolveSafeMediaPath(root, rel);
          verifiedDirs.add(dirKey);
        }
        const stat = await fsPromises.stat(file);
        if (!stat.isFile() || (expectedSize !== null && stat.size !== expectedSize)) {
          throw new Error('文件大小或类型已改变');
        }
        await fsPromises.access(file, fsPromises.constants.R_OK);
        return file;
      };

      const itemWarnings: Array<string[]> = new Array(items.length);
      let cursor = 0;
      const workerCount = Math.min(12, items.length);
      let aborted = false;
      const onDisconnect = () => { aborted = true; };
      req.raw.once('close', onDisconnect);
      try {
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (!aborted && cursor < items.length) {
              const idx = cursor++;
              if (idx > 0 && idx % 64 === 0) await new Promise<void>((r) => setImmediate(r));
              if (aborted || req.raw.aborted || reply.raw.destroyed) {
                aborted = true;
                return;
              }
              const item = items[idx];
              const localWarns: string[] = [];
              if (!isRootOnline(item.rootPath, item.rootIdentity)) {
                localWarns.push(`${item.relPath} — 图库原磁盘未连接`);
              } else {
                try {
                  await verifyExportFast(item.rootPath, item.relPath, item.fileSize);
                } catch {
                  localWarns.push(`${item.relPath} — 原片缺失、不可读或大小已变化`);
                }
                if (body.includeLiveVideo && item.livePhotoRelPath) {
                  try {
                    await verifyExportFast(item.rootPath, item.livePhotoRelPath, item.liveSize);
                  } catch {
                    localWarns.push(`${item.livePhotoRelPath} — 实况视频缺失、不可读或大小已变化`);
                  }
                }
              }
              itemWarnings[idx] = localWarns;
            }
          }),
        );
      } finally {
        req.raw.off('close', onDisconnect);
      }
      if (aborted || req.raw.aborted || reply.raw.destroyed) {
        return reply.code(499).send({ error: '导出准备已取消' });
      }
      for (const list of itemWarnings) {
        if (list?.length) warnings.push(...list);
      }
      const snapshot = exportSnapshot(items, body.includeLiveVideo);
      if (
        !sessionStillCurrent(req) ||
        snapshot !== exportSnapshot(resolveExportMediaList(db, body, allowed, Array.from(readCurrentUnlocks(req))), body.includeLiveVideo)
      ) {
        return reply.code(403).send({ error: '访问权限已变化，请重新操作' });
      }
      const jobId = crypto.randomBytes(12).toString('base64url');
      jobs.set(jobId, { req: body, snapshot, owner, allowedLibraryIds: allowed, expiresAt: Date.now() + 10 * 60_000 });
      return { jobId, downloadUrl: `/api/export/download/${jobId}`, count: items.length, warnings };
    } finally {
      preparing--;
      preparingOwners.delete(owner);
    }
  });

  app.get<{ Params: { jobId: string } }>('/api/export/download/:jobId', async (req, reply) => {
    pruneExpiredJobs();
    const job = jobs.get(req.params.jobId);
    if (!job || job.owner !== (getRequestAuth(req)?.currentUser?.id ?? null)) {
      return reply.code(404).send({ error: '导出任务不存在或已过期' });
    }

    const allowed = getAllowedLibraryIds(req);
    const scope =
      allowed === null ? job.allowedLibraryIds : allowed.filter((id) => job.allowedLibraryIds === null || job.allowedLibraryIds.includes(id));
    const items = resolveExportMediaList(db, job.req, scope, getUnlockedFolderKeys(req));
    if (!items.length) return reply.code(404).send({ error: '导出项目已失效' });
    if (job.snapshot !== exportSnapshot(items, job.req.includeLiveVideo)) {
      return reply.code(409).send({ error: '导出项目已改变，请重新生成 ZIP' });
    }
    if (activeDownloads.size >= 4 || activeDownloads.has(req.params.jobId)) {
      return reply.code(429).send({ error: '导出下载正在进行，请稍后重试' });
    }

    activeDownloads.add(req.params.jobId);
    const expected = items.length + unavailableSelections(job.req, items.length) + items.filter((item) => job.req.includeLiveVideo && item.livePhotoRelPath).length;
    const includeDeleted = Boolean(job.req.scope === 'filter' && job.req.filter?.trashedOnly);

    await streamMediaZipArchive(reply, {
      zipFilename: safeZipFilename(job.req.zipName?.trim() || '自己用的一个相册导出', 'export'),
      items,
      initialWarnings: selectionWarnings(job.req, items.length),
      onFinally: () => { activeDownloads.delete(req.params.jobId); },
      isRevokedError: (err) => err instanceof ExportAccessChanged,
      formatItemError: (item, err) => `${item.relPath}: ${(err as Error).message || '读取或转码失败'}`,
      formatWarningsFile: (warnings, written) => `预计 ${expected} 个文件，已写入 ${written} 个。以下项目未完整导出：\n${warnings.join('\n')}\n`,
      processItem: async (item, { archive, raw, names, signal, warnings, addWritten }) => {
        const check = () => {
          if (!mediaAccessStillCurrent(req, item.id, includeDeleted)) throw new ExportAccessChanged('访问权限已变化');
        };
        check();
        if (!rootAvailable(item.rootPath, item.rootIdentity)) throw new Error('图库原磁盘未连接');
        const absPath = await verifyExportFile(item.rootPath, item.relPath, item.fileSize);
        const relDir = computeRelativeExportDir(item, job.req);
        const rendered = await renderItemForExport(cfg, item, absPath, job.req.quality ?? 'original', check);
        if (signal.aborted || raw.destroyed) return;
        check();
        const motionExt = job.req.includeLiveVideo && item.livePhotoRelPath ? path.extname(item.livePhotoRelPath) : undefined;
        const entry = names.reserve(relDir, rendered.exportFilename, motionExt);

        if (rendered.buffer) {
          const srcStat = await fsPromises.stat(absPath).catch(() => null);
          await appendZipBuffer(archive, raw, rendered.buffer, entry.primary, srcStat ? srcStat.mtime : undefined);
        } else {
          await appendZipFile(archive, raw, absPath, entry.primary, item.fileSize, check, item.rootPath);
        }
        addWritten();

        if (job.req.includeLiveVideo && item.livePhotoRelPath) {
          const liveAbs = resolveSafeMediaPath(item.rootPath, item.livePhotoRelPath);
          try {
            check();
            await appendZipFile(archive, raw, liveAbs, entry.motion!, item.liveSize, check, item.rootPath);
            addWritten();
          } catch (err) {
            if (err instanceof ExportAccessChanged) throw err;
            warnings.push(`${item.livePhotoRelPath} — 实况视频缺失或不可读`);
          }
        }
      },
    });
  });

  app.post<{ Body: ExportRequest }>('/api/export/local', async (req, reply): Promise<LocalExportResult> => {
    if (!validateExportRequest(req.body, reply)) return undefined as unknown as LocalExportResult;
    const body = req.body;
    const rawDest = body.destPath?.trim();
    if (!rawDest) return reply.code(400).send({ error: '请指定本地导出目标文件夹路径' }) as unknown as LocalExportResult;
    if (activeLocalExports >= 2) return reply.code(429).send({ error: '已有本地导出任务正在运行，请稍后重试' }) as unknown as LocalExportResult;

    activeLocalExports++;
    try {
      const destRoot = path.resolve(rawDest);
      if (!isPathWithinAllowedRoots(destRoot, cfg.allowedRoots)) {
        return reply.code(403).send({ error: '该导出目标目录不在允许访问的根目录白名单内' }) as unknown as LocalExportResult;
      }
      if (appStorageExclusion(destRoot, cfg)) {
        return reply.code(409).send({ error: '本地导出目标目录不能与应用数据或缓存目录重叠' }) as unknown as LocalExportResult;
      }
      assertNotOverlappingRegisteredLibraries(db, destRoot, '本地导出目标目录');

      const items = resolveExportMediaList(db, body, getAllowedLibraryIds(req), getUnlockedFolderKeys(req));
      if (items.length === 0) return reply.code(400).send({ error: '没有可导出的照片或视频' }) as unknown as LocalExportResult;

      await fsPromises.mkdir(destRoot, { recursive: true });
      const destMount = rootAttachment(destRoot);
      const verifyDestination = () => {
        if (!destMount || rootAttachment(destRoot) !== destMount) throw new Error('导出目标磁盘已断开或已更换');
      };
      let exportedCount = 0;
      let skippedExistingCount = 0;
      let totalBytes = 0;
      const errors = selectionWarnings(body, items.length);
      const includeDeleted = Boolean(body.scope === 'filter' && body.filter?.trashedOnly);
      // Track filenames written within this batch so same-batch collisions auto-disambiguate instead of being skipped by skipExisting.
      const batchWrittenByDir = new Map<string, Set<string>>();
      const reserveBatchFilename = (dir: string, filename: string, motionExt: string | null): { filename: string; collidedInBatch: boolean } => {
        let used = batchWrittenByDir.get(dir);
        if (!used) {
          used = new Set<string>();
          batchWrittenByDir.set(dir, used);
        }
        const parsed = path.parse(filename);
        for (let i = 0; ; i++) {
          const stem = i === 0 ? parsed.name : `${parsed.name} (${i})`;
          const primaryName = `${stem}${parsed.ext}`;
          const motionName = motionExt ? `${stem}${motionExt}` : null;
          if (used.has(primaryName.toLowerCase()) || (motionName && used.has(motionName.toLowerCase()))) continue;
          used.add(primaryName.toLowerCase());
          if (motionName) used.add(motionName.toLowerCase());
          return { filename: primaryName, collidedInBatch: i > 0 };
        }
      };

      let aborted = false;
      const onDisconnect = () => { aborted = true; };
      req.raw.once('close', onDisconnect);
      try {
      for (const item of items) {
        if (aborted || req.raw.aborted || reply.raw.destroyed) {
          errors.push('导出已取消');
          break;
        }
        const checkAccess = () => {
          if (!mediaAccessStillCurrent(req, item.id, includeDeleted)) throw new ExportAccessChanged('访问权限已变化，已停止导出');
        };
        try {
          checkAccess();
          verifyDestination();
          if (!rootAvailable(item.rootPath, item.rootIdentity)) throw new Error('图库原磁盘未连接');
          const absPath = await verifyExportFile(item.rootPath, item.relPath, item.fileSize);
          const srcStat = await fsPromises.stat(absPath);
          const outDir = resolveSafeFolderDir(destRoot, computeRelativeExportDir(item, body));
          await fsPromises.mkdir(outDir, { recursive: true });
          const rendered = await renderItemForExport(cfg, item, absPath, body.quality ?? 'original', checkAccess);

          let live: string | null = null;
          if (body.includeLiveVideo && item.livePhotoRelPath) {
            try {
              live = await verifyExportFile(item.rootPath, item.livePhotoRelPath, item.liveSize);
            } catch {
              errors.push(`${item.livePhotoRelPath}: 实况视频缺失、不可读或大小已变化`);
            }
          }

          const motionExt = live ? path.extname(live) : null;
          const reserved = reserveBatchFilename(outDir, rendered.exportFilename, motionExt);

          let temporary: string | undefined;
          try {
            let source = absPath;
            if (rendered.buffer) {
              temporary = await fsPromises.mkdtemp(path.join(cfg.tmpDir, 'export-'));
              source = path.join(temporary, 'image.jpg');
              await fsPromises.writeFile(source, rendered.buffer);
              await fsPromises.utimes(source, srcStat.atime, srcStat.mtime).catch(() => {});
            }
            const size = (await fsPromises.stat(source)).size + (live ? (await fsPromises.stat(live)).size : 0);
            await transferMediaFiles(
              source, live, outDir, reserved.filename, 'copy',
              async () => { verifyDestination(); checkAccess(); },
              undefined, body.skipExisting && !reserved.collidedInBatch, checkAccess,
            );
            totalBytes += size;
          } catch (error) {
            if (body.skipExisting && (error as NodeJS.ErrnoException).code === 'EEXIST') {
              skippedExistingCount++;
              continue;
            }
            throw error;
          } finally {
            if (temporary) await fsPromises.rm(temporary, { recursive: true, force: true });
          }
          exportedCount++;
        } catch (err) {
          if (err instanceof ExportAccessChanged) {
            errors.push(err.message);
            break;
          }
          errors.push(`${item.filename}: ${(err as Error).message}`);
        }
      }
      } finally {
        req.raw.off('close', onDisconnect);
      }

      return { exportedCount, skippedExistingCount, totalBytes, destPath: destRoot, errors };
    } finally {
      activeLocalExports--;
    }
  });
}
