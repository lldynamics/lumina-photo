import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber } from '../db/connection.js';
import { getLibraryStats } from '../db/queries.js';
import {
  buildFolderAlbumTrees,
  createFolderAlbum,
  deleteFolderAlbum,
  FolderOperationError,
  moveFolderAlbum,
  moveOrCopyMediaToFolder,
  renameFolderAlbum,
  setFolderAlbumCover,
} from '../media/folderAlbums.js';
import type { ScanManager } from '../media/scanner.js';
import {
  FolderPrivacyUnavailableError,
  buildUnlockCookieValue,
  canonicalizeLibraryFolderPathById,
  filterUnlockedMediaIds,
  FOLDER_UNLOCK_COOKIE_NAME,
  folderUnlockCookieIsCurrent,
  revokeFolderUnlocks,
  FOLDER_UNLOCK_TTL_SEC,
  getBlockingLockForFolder,
  getUnlockedFolderKeys,
  getUnlockSubjectKey,
  isFolderTreeLockedForMutation,
  isLibraryCaseInsensitive,
  isMediaIdLockedForRequest,
  remapUnlockedKeysOnRelocate,
  setRequestUnlockedFolders,
} from '../media/folderPrivacy.js';
import {
  getAllowedLibraryIds,
  getRequestAuth,
  isLibraryAllowed,
  isSecureRequest,
} from './auth.js';

function handleError(
  err: unknown,
  reply: { code: (c: number) => { send: (b: unknown) => unknown } },
) {
  if (err instanceof FolderOperationError || err instanceof FolderPrivacyUnavailableError) {
    return reply.code(err.statusCode).send({ error: err.message });
  }
  const msg = err instanceof Error ? err.message : '操作失败';
  return reply.code(500).send({ error: msg });
}

async function getScopedTrees(db: DatabaseSync, req: FastifyRequest) {
  const allowed = getAllowedLibraryIds(req);
  return buildFolderAlbumTrees(db, getUnlockedFolderKeys(req), allowed);
}

function syncRelocatedUnlockCookie(
  reply: FastifyReply,
  req: FastifyRequest,
  cfg: AppConfig,
  db: DatabaseSync,
  adminSecret: string | undefined,
  sourceLibraryId: number,
  sourcePath: string,
  targetLibraryId: number,
  targetPath: string,
): void {
  const current = getUnlockedFolderKeys(req);
  const { keys, changed } = remapUnlockedKeysOnRelocate(
    current,
    sourceLibraryId,
    sourcePath,
    targetLibraryId,
    targetPath,
    isLibraryCaseInsensitive(db, sourceLibraryId),
  );
  if (!changed) return;
  if (!adminSecret) { setRequestUnlockedFolders(req, keys); return; }
  const subjectKey = getUnlockSubjectKey(getRequestAuth(req)?.currentUser?.id, req);
  if (!folderUnlockCookieIsCurrent(req, db, adminSecret, subjectKey)) keys.clear();
  setRequestUnlockedFolders(req, keys);
  revokeFolderUnlocks(db, subjectKey);
  const cookieVal = buildUnlockCookieValue(keys, db, adminSecret, subjectKey);
  const secure = isSecureRequest(req, cfg);
  if (!cookieVal) {
    reply.clearCookie(FOLDER_UNLOCK_COOKIE_NAME, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure,
    });
  } else {
    reply.setCookie(FOLDER_UNLOCK_COOKIE_NAME, cookieVal, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure,
      maxAge: FOLDER_UNLOCK_TTL_SEC,
    });
  }
}

export function registerFolderAlbumRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  adminSecret?: string,
  importTargetStillCurrent?: (req: FastifyRequest, libraryId: number, folderPath: string) => boolean,
  mediaAccessStillCurrent?: (req: FastifyRequest, id: number) => boolean,
  readCurrentUnlocks = getUnlockedFolderKeys,
  sessionStillCurrent?: (req: FastifyRequest) => boolean,
): void {
  const assertFolderAccess = (req: FastifyRequest, libraryId: number, folderPath: string, wholeTree = false) => {
    const unlocked = readCurrentUnlocks(req);
    const locked = wholeTree
      ? isFolderTreeLockedForMutation(db, libraryId, folderPath, unlocked)
      : getBlockingLockForFolder(db, libraryId, folderPath, unlocked);
    if (locked || (importTargetStillCurrent && !importTargetStillCurrent(req, libraryId, folderPath))) {
      throw new FolderOperationError('目标文件夹已加密或访问权限已变化', 403);
    }
  };
  app.get('/api/folder-albums/tree', async (req) => {
    const libraries = await buildFolderAlbumTrees(db, () => {
      if (sessionStillCurrent && !sessionStillCurrent(req)) {
        throw new FolderOperationError('访问权限已变化，请重新登录', 401);
      }
      return readCurrentUnlocks(req);
    }, getAllowedLibraryIds(req));
    return { libraries };
  });

  app.post<{
    Body: { libraryId: number; parentPath?: string; name: string };
  }>('/api/folder-albums/create', async (req, reply) => {
    try {
      const libraryId = Number(req.body?.libraryId);
      if (!isLibraryAllowed(req, libraryId)) {
        return reply.code(403).send({ error: '无权操作该图库目录' });
      }
      const parentClean = req.body?.parentPath
        ? canonicalizeLibraryFolderPathById(db, libraryId, req.body.parentPath)
        : '';
      const res = await createFolderAlbum(
        db,
        scanner,
        libraryId,
        parentClean,
        req.body?.name ?? '',
        (folderPath) => {
          assertFolderAccess(req, libraryId, parentClean);
          assertFolderAccess(req, libraryId, folderPath);
        },
      );
      const libraries = await getScopedTrees(db, req);
      return reply.code(201).send({ ...res, libraries });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post<{
    Body: { libraryId: number; folderPath: string; newName: string };
  }>('/api/folder-albums/rename', async (req, reply) => {
    try {
      const libraryId = Number(req.body?.libraryId);
      if (!isLibraryAllowed(req, libraryId)) {
        return reply.code(403).send({ error: '无权操作该图库目录' });
      }
      const unlocked = getUnlockedFolderKeys(req);
      const sourceFolderPath = req.body?.folderPath
        ? canonicalizeLibraryFolderPathById(db, libraryId, req.body.folderPath)
        : '';
      if (
        isFolderTreeLockedForMutation(
          db,
          libraryId,
          sourceFolderPath,
          unlocked,
        )
      ) {
        return reply.code(403).send({
          error: '该文件夹（或其子目录）已加密，请先解锁后再重命名',
          folderLocked: true,
        });
      }
      const res = await renameFolderAlbum(
        db,
        scanner,
        libraryId,
        sourceFolderPath,
        req.body?.newName ?? '',
        (source, target) => {
          assertFolderAccess(req, libraryId, source, true);
          assertFolderAccess(req, libraryId, target, true);
        },
      );
      syncRelocatedUnlockCookie(
        reply,
        req,
        cfg,
        db,
        adminSecret,
        libraryId,
        sourceFolderPath,
        libraryId,
        res.folderPath,
      );
      const libraries = await getScopedTrees(db, req);
      return { ...res, libraries };
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post<{
    Body: {
      libraryId: number;
      folderPath: string;
      targetLibraryId?: number;
      targetParentPath?: string;
    };
  }>('/api/folder-albums/move-folder', async (req, reply) => {
    try {
      const libraryId = Number(req.body?.libraryId);
      const targetLibraryId = Number(req.body?.targetLibraryId ?? libraryId);
      if (
        !isLibraryAllowed(req, libraryId) ||
        !isLibraryAllowed(req, targetLibraryId)
      ) {
        return reply.code(403).send({ error: '无权操作该图库目录' });
      }
      const unlocked = getUnlockedFolderKeys(req);
      const sourceFolderPath = req.body?.folderPath
        ? canonicalizeLibraryFolderPathById(db, libraryId, req.body.folderPath)
        : '';
      const targetParentPath = req.body?.targetParentPath
        ? canonicalizeLibraryFolderPathById(
            db,
            targetLibraryId,
            req.body.targetParentPath,
          )
        : '';
      if (
        isFolderTreeLockedForMutation(
          db,
          libraryId,
          sourceFolderPath,
          unlocked,
        ) ||
        getBlockingLockForFolder(
          db,
          targetLibraryId,
          targetParentPath,
          unlocked,
        )
      ) {
        return reply.code(403).send({
          error: '源目录或目标目录已加密，请先解锁后再移动',
          folderLocked: true,
        });
      }
      const res = await moveFolderAlbum(
        db,
        scanner,
        libraryId,
        sourceFolderPath,
        targetLibraryId,
        targetParentPath,
        (source, target) => {
          assertFolderAccess(req, libraryId, source, true);
          assertFolderAccess(req, targetLibraryId, target, true);
        },
      );
      syncRelocatedUnlockCookie(
        reply,
        req,
        cfg,
        db,
        adminSecret,
        libraryId,
        sourceFolderPath,
        res.libraryId,
        res.folderPath,
      );
      const libraries = await getScopedTrees(db, req);
      return { ...res, libraries };
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post<{
    Body: {
      libraryId: number;
      folderPath: string;
      coverMediaId: number | null;
    };
  }>('/api/folder-albums/cover', async (req, reply) => {
    try {
      const libraryId = Number(req.body?.libraryId);
      if (!isLibraryAllowed(req, libraryId)) {
        return reply.code(403).send({ error: '无权操作该图库目录' });
      }
      const unlocked = getUnlockedFolderKeys(req);
      const folderPath = req.body?.folderPath
        ? canonicalizeLibraryFolderPathById(db, libraryId, req.body.folderPath)
        : '';
      if (
        getBlockingLockForFolder(
          db,
          libraryId,
          folderPath,
          unlocked,
        )
      ) {
        return reply.code(403).send({
          error: '该文件夹已加密，请先解锁后再设置封面',
          folderLocked: true,
        });
      }
      const coverMediaId =
        req.body?.coverMediaId === null || req.body?.coverMediaId === undefined
          ? null
          : Number(req.body.coverMediaId);
      if (
        coverMediaId !== null &&
        isMediaIdLockedForRequest(db, coverMediaId, unlocked)
      ) {
        return reply.code(403).send({
          error: '不能使用未解锁加密文件夹中的照片作为封面',
          folderLocked: true,
        });
      }
      setFolderAlbumCover(
        db,
        libraryId,
        folderPath,
        coverMediaId,
        getAllowedLibraryIds(req),
      );
      const libraries = await getScopedTrees(db, req);
      return { ok: true, libraries };
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post<{
    Body: {
      libraryId: number;
      folderPath: string;
      mode?: 'empty_only' | 'trash_contents';
    };
  }>('/api/folder-albums/delete', async (req, reply) => {
    try {
      const libraryId = Number(req.body?.libraryId);
      if (!isLibraryAllowed(req, libraryId)) {
        return reply.code(403).send({ error: '无权操作该图库目录' });
      }
      const unlocked = getUnlockedFolderKeys(req);
      const folderPath = req.body?.folderPath
        ? canonicalizeLibraryFolderPathById(db, libraryId, req.body.folderPath)
        : '';
      if (
        isFolderTreeLockedForMutation(
          db,
          libraryId,
          folderPath,
          unlocked,
        )
      ) {
        return reply.code(403).send({
          error: '该文件夹（或其子目录）已加密，请先解锁后再删除',
          folderLocked: true,
        });
      }
      const mode =
        req.body?.mode === 'trash_contents' ? 'trash_contents' : 'empty_only';
      const res = await deleteFolderAlbum(
        db,
        scanner,
        libraryId,
        folderPath,
        mode,
        {
          protectRetained: getRequestAuth(req)?.currentUser?.role !== 'admin' || getAllowedLibraryIds(req) !== null,
          assertAccess: () => assertFolderAccess(req, libraryId, folderPath, true),
        },
      );
      const libraries = await getScopedTrees(db, req);
      return {
        ...res,
        libraries,
        stats: getLibraryStats(db, getAllowedLibraryIds(req), unlocked),
      };
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post<{
    Body: {
      mediaIds: number[];
      targetLibraryId: number;
      targetFolderPath?: string;
      mode?: 'move' | 'copy';
    };
  }>('/api/media/move-to-folder', async (req, reply) => {
    try {
      const targetLibraryId = Number(req.body?.targetLibraryId);
      if (!isLibraryAllowed(req, targetLibraryId)) {
        return reply.code(403).send({ error: '无权移动到目标图库目录' });
      }
      const unlocked = getUnlockedFolderKeys(req);
      const targetFolderPath = req.body?.targetFolderPath
        ? canonicalizeLibraryFolderPathById(
            db,
            targetLibraryId,
            req.body.targetFolderPath,
          )
        : '';
      if (
        getBlockingLockForFolder(
          db,
          targetLibraryId,
          targetFolderPath,
          unlocked,
        )
      ) {
        return reply.code(403).send({
          error: '目标文件夹已加密，请先解锁后再移动或复制文件进去',
          folderLocked: true,
        });
      }
      const rawIds = Array.isArray(req.body?.mediaIds)
        ? req.body.mediaIds
            .map(Number)
            .filter((x) => Number.isInteger(x) && x > 0)
        : [];
      const allowed = getAllowedLibraryIds(req);
      let mediaIds = filterUnlockedMediaIds(db, rawIds, unlocked);
      if (rawIds.length > 0 && mediaIds.length === 0) {
        return reply.code(403).send({
          error: '所选照片位于已加密文件夹中，请先解锁',
          folderLocked: true,
        });
      }
      if (allowed !== null && mediaIds.length > 0) {
        if (allowed.length === 0) {
          return reply.code(403).send({ error: '无权操作所选照片' });
        }
        const rows = db
          .prepare(
            `SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?)) AND library_id IN (SELECT value FROM json_each(?))`,
          )
          .all(JSON.stringify(mediaIds), JSON.stringify(allowed)) as Array<{ id: number | bigint }>;
        mediaIds = rows.map((r) => toNumber(r.id));
        if (mediaIds.length === 0) {
          return reply.code(403).send({ error: '无权操作所选照片' });
        }
      }

      const mode = req.body?.mode === 'copy' ? 'copy' : 'move';
      const result = await moveOrCopyMediaToFolder(
        db,
        cfg,
        scanner,
        mediaIds,
        targetLibraryId,
        targetFolderPath,
        mode,
        folder => assertFolderAccess(req, targetLibraryId, folder),
        id => {
          if (mediaAccessStillCurrent && !mediaAccessStillCurrent(req, id)) {
            throw new FolderOperationError('来源照片访问权限已变化', 403);
          }
        },
      );
      const libraries = await getScopedTrees(db, req);
      return {
        ...result,
        libraries,
        stats: getLibraryStats(db, allowed, unlocked),
      };
    } catch (err) {
      return handleError(err, reply);
    }
  });
}
