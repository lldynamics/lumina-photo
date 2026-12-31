import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber } from '../db/connection.js';
import { getLibraryStats, getMediaItemsByIds } from '../db/queries.js';
import {
  buildFolderAlbumTrees,
  createFolderAlbum,
  deleteFolderAlbum,
  previewFolderDeletion,
  moveFolderAlbum,
  moveOrCopyMediaToFolder,
  renameFolderAlbum,
  setFolderAlbumCover,
} from '../media/folderAlbums.js';
import { FolderOperationError } from '../media/folderPath.js';
import type { AiManager } from '../ai/aiManager.js';
import type { ScanManager } from '../media/scanner.js';
import {
  buildUnlockCookieValue,
  canonicalizeLibraryFolderPathById,
  parseUnlockedFolderKeys,
  FOLDER_UNLOCK_COOKIE_NAME,
  getBlockingLockForFolder,
  getUnlockedFolderKeys,
  getUnlockSubjectKey,
  isFolderTreeLockedForMutation,
  isLibraryCaseInsensitive,
  isMediaIdLockedForRequest,
  remapUnlockedKeysOnRelocate,
  revokeFolderUnlocks,
  setRequestUnlockedFolders,
} from '../media/folderPrivacy.js';
import { getAllowedLibraryIds, getPersonalTagOwner, getRequestAuth, isGlobalAdmin, isLibraryAllowed, isSecureRequest } from './auth.js';
import { filterIdsToAllowedLibraries, requirePositiveId, resolveScopedMediaIds, writeFolderUnlockCookie } from './routeUtils.js';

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
  aiManager?: AiManager,
): void {
  const getScopedTrees = (req: FastifyRequest) => buildFolderAlbumTrees(db, () => {
    if (sessionStillCurrent && !sessionStillCurrent(req)) throw new FolderOperationError('访问权限已变化，请重新登录', 401);
    return readCurrentUnlocks(req);
  }, getAllowedLibraryIds(req), isGlobalAdmin(req));

  const assertFolderAccess = (req: FastifyRequest, libraryId: number, folderPath: string, wholeTree = false) => {
    const unlocked = readCurrentUnlocks(req);
    const locked = wholeTree ? isFolderTreeLockedForMutation(db, libraryId, folderPath, unlocked) : getBlockingLockForFolder(db, libraryId, folderPath, unlocked);
    if (locked || (importTargetStillCurrent && !importTargetStillCurrent(req, libraryId, folderPath))) {
      throw new FolderOperationError('目标文件夹已上锁或访问权限已变化', 403);
    }
  };

  function resolveAuthorizedFolder(
    req: FastifyRequest,
    reply: FastifyReply,
    rawLibId: unknown,
    rawFolder: unknown,
    opts: { libError: string; lockError: string; wholeTree?: boolean },
  ): { libraryId: number; folderPath: string; unlocked: Set<string> } | null {
    if (rawFolder !== undefined && rawFolder !== null && typeof rawFolder !== 'string') {
      reply.code(400).send({ error: '无效的文件夹路径' });
      return null;
    }
    const libraryId = Number(rawLibId);
    if (!Number.isSafeInteger(libraryId) || libraryId <= 0) {
      reply.code(400).send({ error: '无效的图库 ID' });
      return null;
    }
    if (!isLibraryAllowed(req, libraryId)) {
      reply.code(403).send({ error: opts.libError });
      return null;
    }
    const unlocked = getUnlockedFolderKeys(req);
    const folderPath = typeof rawFolder === 'string' && rawFolder ? canonicalizeLibraryFolderPathById(db, libraryId, rawFolder) : '';
    const locked = opts.wholeTree
      ? isFolderTreeLockedForMutation(db, libraryId, folderPath, unlocked)
      : getBlockingLockForFolder(db, libraryId, folderPath, unlocked);
    if (locked) {
      reply.code(403).send({ error: opts.lockError, folderLocked: true });
      return null;
    }
    return { libraryId, folderPath, unlocked };
  }

  function syncRelocatedUnlockCookie(
    reply: FastifyReply,
    req: FastifyRequest,
    sourceLibraryId: number,
    sourcePath: string,
    targetLibraryId: number,
    targetPath: string,
  ): void {
    if (sessionStillCurrent && !sessionStillCurrent(req)) throw new FolderOperationError('访问权限已变化，请重新登录', 401);
    const ci = isLibraryCaseInsensitive(db, sourceLibraryId);
    const relocate = (grants: ReadonlySet<string>) =>
      remapUnlockedKeysOnRelocate(grants, sourceLibraryId, sourcePath, targetLibraryId, targetPath, ci);
    const { keys, changed } = relocate(getUnlockedFolderKeys(req));
    if (!changed) return;
    if (!adminSecret) {
      setRequestUnlockedFolders(req, keys);
      return;
    }
    const subjectKey = getUnlockSubjectKey(getRequestAuth(req)?.currentUser?.id, req);
    // Compare the original signed fingerprints against the post-move rows.
    // An unrelated password rotation must not become a newly signed grant.
    const valid = parseUnlockedFolderKeys(req, db, adminSecret, subjectKey, {
      mapKey: key => [...relocate(new Set([key])).keys][0],
    });
    const current = new Set([...keys].filter(key => valid.has(key)));
    setRequestUnlockedFolders(req, current);
    revokeFolderUnlocks(db, subjectKey);
    const cookie = buildUnlockCookieValue(current, db, adminSecret, subjectKey);
    req.cookies[FOLDER_UNLOCK_COOKIE_NAME] = cookie ?? undefined;
    writeFolderUnlockCookie(reply, isSecureRequest(req, cfg), cookie);
  }

  app.get('/api/folder-albums/tree', { config: { minRole: 'viewer' } }, async (req) => ({ libraries: await getScopedTrees(req) }));

  app.post<{ Body: { libraryId: number; parentPath?: string; name: string } }>(
    '/api/folder-albums/create',
    { config: { minRole: 'member' } }, async (req, reply) => {
      const libraryId = requirePositiveId(req.body?.libraryId, reply, '无效的图库 ID');
      if (!libraryId) return;
      if (!isLibraryAllowed(req, libraryId)) return reply.code(403).send({ error: '无权操作该图库目录' });
      if ((req.body?.parentPath !== undefined && req.body.parentPath !== null && typeof req.body.parentPath !== 'string') ||
          typeof req.body?.name !== 'string') {
        return reply.code(400).send({ error: '文件夹名称和路径必须为文本' });
      }
      const parentClean = req.body.parentPath ? canonicalizeLibraryFolderPathById(db, libraryId, req.body.parentPath) : '';
      const res = await createFolderAlbum(db, scanner, libraryId, parentClean, req.body.name, (folderPath) => {
        assertFolderAccess(req, libraryId, parentClean);
        assertFolderAccess(req, libraryId, folderPath);
      });
      return reply.code(201).send({ ...res, libraries: await getScopedTrees(req) });
    },
  );

  app.post<{ Body: { libraryId: number; folderPath: string; newName: string } }>(
    '/api/folder-albums/rename',
    { config: { minRole: 'member' } }, async (req, reply) => {
      const auth = resolveAuthorizedFolder(req, reply, req.body?.libraryId, req.body?.folderPath, {
        libError: '无权操作该图库目录',
        lockError: '该文件夹（或其子目录）已上锁，请先解锁后再重命名',
        wholeTree: true,
      });
      if (!auth) return;
      if (typeof req.body?.newName !== 'string') return reply.code(400).send({ error: '新文件夹名称必须为文本' });
      const res = await renameFolderAlbum(db, scanner, auth.libraryId, auth.folderPath, req.body.newName, (source, target) => {
        assertFolderAccess(req, auth.libraryId, source, true);
        assertFolderAccess(req, auth.libraryId, target, true);
      });
      syncRelocatedUnlockCookie(reply, req, auth.libraryId, auth.folderPath, auth.libraryId, res.folderPath);
      return { ...res, libraries: await getScopedTrees(req) };
    },
  );

  app.post<{ Body: { libraryId: number; folderPath: string; targetLibraryId?: number; targetParentPath?: string } }>(
    '/api/folder-albums/move-folder',
    { config: { minRole: 'member' } }, async (req, reply) => {
      const targetLibRaw = req.body?.targetLibraryId ?? req.body?.libraryId;
      const libraryId = requirePositiveId(req.body?.libraryId, reply, '无效的源图库 ID');
      if (!libraryId) return;
      const targetLibraryId = requirePositiveId(targetLibRaw, reply, '无效的目标图库 ID');
      if (!targetLibraryId) return;
      if (!isLibraryAllowed(req, libraryId) || !isLibraryAllowed(req, targetLibraryId)) {
        return reply.code(403).send({ error: '无权操作该图库目录' });
      }
      if ((req.body?.folderPath !== undefined && typeof req.body.folderPath !== 'string') ||
          (req.body?.targetParentPath !== undefined && req.body.targetParentPath !== null && typeof req.body.targetParentPath !== 'string')) {
        return reply.code(400).send({ error: '无效的文件夹路径' });
      }
      const unlocked = getUnlockedFolderKeys(req);
      const sourceFolderPath = req.body?.folderPath ? canonicalizeLibraryFolderPathById(db, libraryId, req.body.folderPath) : '';
      const targetParentPath = req.body?.targetParentPath ? canonicalizeLibraryFolderPathById(db, targetLibraryId, req.body.targetParentPath) : '';
      if (isFolderTreeLockedForMutation(db, libraryId, sourceFolderPath, unlocked) || getBlockingLockForFolder(db, targetLibraryId, targetParentPath, unlocked)) {
        return reply.code(403).send({ error: '源目录或目标目录已上锁，请先解锁后再移动', folderLocked: true });
      }
      let movedFolderMediaIds: number[] = [];
      const res = await moveFolderAlbum(
        db, scanner, libraryId, sourceFolderPath, targetLibraryId, targetParentPath,
        (source, target) => {
          assertFolderAccess(req, libraryId, source, true);
          assertFolderAccess(req, targetLibraryId, target, true);
        },
        (ids) => { movedFolderMediaIds = ids; },
      );
      if (res && res.libraryId !== libraryId && movedFolderMediaIds.length > 0) {
        aiManager?.updateMediaLibraryIds(movedFolderMediaIds, res.libraryId);
      }
      syncRelocatedUnlockCookie(reply, req, libraryId, sourceFolderPath, res.libraryId, res.folderPath);
      return { ...res, libraries: await getScopedTrees(req) };
    },
  );

  app.post<{ Body: { libraryId: number; folderPath: string; coverMediaId: number | null } }>(
    '/api/folder-albums/cover',
    { config: { minRole: 'member' } }, async (req, reply) => {
      const auth = resolveAuthorizedFolder(req, reply, req.body?.libraryId, req.body?.folderPath, {
        libError: '无权操作该图库目录',
        lockError: '该文件夹已上锁，请先解锁后再设置封面',
      });
      if (!auth) return;
      let coverMediaId: number | null = null;
      if (req.body?.coverMediaId !== null && req.body?.coverMediaId !== undefined) {
        const cid = requirePositiveId(req.body.coverMediaId, reply, '无效的封面照片 ID');
        if (!cid) return;
        coverMediaId = cid;
      }
      if (
        coverMediaId !== null &&
        (!filterIdsToAllowedLibraries(db, [coverMediaId], getAllowedLibraryIds(req), { activeOnly: true }).length ||
          isMediaIdLockedForRequest(db, coverMediaId, auth.unlocked))
      ) {
        return reply.code(403).send({ error: '无权使用该照片作为封面' });
      }
      setFolderAlbumCover(db, auth.libraryId, auth.folderPath, coverMediaId, getAllowedLibraryIds(req));
      return { ok: true, libraries: await getScopedTrees(req) };
    },
  );

  type DeleteBody = { libraryId: number; folderPath: string; mode?: 'empty_only' | 'trash_contents'; planId?: string };
  const deletionTarget = (req: FastifyRequest<{ Body: DeleteBody }>, reply: FastifyReply) => {
    const auth = resolveAuthorizedFolder(req, reply, req.body?.libraryId, req.body?.folderPath, {
      libError: '无权操作该图库目录',
      lockError: '该文件夹（或其子目录）已上锁，请先解锁后再删除',
      wholeTree: true,
    });
    if (!auth) return;
    const subject = getUnlockSubjectKey(getRequestAuth(req)?.currentUser?.id, req);
    const assertAccess = () => {
      if (sessionStillCurrent && !sessionStillCurrent(req)) throw new FolderOperationError('访问权限已变化，请重新登录', 401);
      assertFolderAccess(req, auth.libraryId, auth.folderPath, true);
    };
    return { ...auth, subject, assertAccess };
  };
  app.post<{ Body: DeleteBody }>('/api/folder-albums/delete/preview', { config: { minRole: 'member' } }, async (req, reply) => {
    const target = deletionTarget(req, reply);
    if (!target) return;
    const { libraryId, folderPath, subject, assertAccess } = target;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    try {
      return await previewFolderDeletion(db, scanner, libraryId, folderPath, subject, assertAccess, controller.signal);
    } finally {
      reply.raw.off('close', cancel);
    }
  });

  // A checked request must 404 on older servers, never silently fall back to
  // an unconditional subtree delete. Legacy clients may still remove empty folders.
  for (const checked of [false, true]) {
    const url = checked ? '/api/folder-albums/delete/checked' : '/api/folder-albums/delete';
    app.post<{ Body: DeleteBody }>(url, { config: { minRole: 'member' } }, async (req, reply) => {
      const target = deletionTarget(req, reply);
      if (!target) return;
      const { mode = 'empty_only', planId } = req.body;
      if (mode !== 'empty_only' && mode !== 'trash_contents') return reply.code(400).send({ error: '无效的删除方式' });
      if (checked ? typeof planId !== 'string' || !planId : planId !== undefined || mode !== 'empty_only') {
        return reply.code(409).send({ error: '请更新客户端或刷新网页，核对文件夹内容后再删除' });
      }
      const res = await deleteFolderAlbum(db, scanner, target.libraryId, target.folderPath, mode, {
        confirmation: planId ? { planId, subject: target.subject } : undefined,
        isDisconnected: () => req.raw.aborted || reply.raw.destroyed,
        protectRetained: getRequestAuth(req)?.currentUser?.role !== 'admin' || getAllowedLibraryIds(req) !== null,
        assertAccess: target.assertAccess,
        onTrashedIds: (ids) => aiManager?.removeMediaVectors(ids),
      });
      return { ...res, libraries: await getScopedTrees(req), stats: getLibraryStats(db, getAllowedLibraryIds(req), readCurrentUnlocks(req)) };
    });
  }

  app.post<{ Body: { mediaIds: number[]; targetLibraryId: number; targetFolderPath?: string; mode?: 'move' | 'copy'; expected?: Record<string, string>; markOrganized?: boolean } }>(
    '/api/media/move-to-folder',
    { config: { minRole: 'member' } }, async (req, reply) => {
      const auth = resolveAuthorizedFolder(req, reply, req.body?.targetLibraryId, req.body?.targetFolderPath, {
        libError: '无权移动到目标图库目录',
        lockError: '目标文件夹已上锁，请先解锁后再移动或复制文件进去',
      });
      if (!auth) return;
      const allowed = getAllowedLibraryIds(req);
      const mediaIds = resolveScopedMediaIds(db, req.body?.mediaIds, allowed, auth.unlocked, reply, {
        lockedError: '所选照片位于已上锁的文件夹中，请先解锁',
        forbiddenError: '无权操作所选照片',
      });
      if (!mediaIds) return;

      // A paged selection is a snapshot. Reject the entire request before
      // creating directories if any original, name or permission has changed.
      const expected = req.body.expected;
      const matchesSnapshot = (ids: number[]) => {
        if (expected === undefined) return true;
        const rows = getMediaItemsByIds(db, ids, {
          allowedLibraryIds: allowed ?? undefined, unlockedFolderKeys: [...readCurrentUnlocks(req)], includeExcludedForVerify: true,
        }, true);
        return rows.length === ids.length && rows.every(row => {
          const key = row.sourceVersion || row.contentKey;
          return key && !row.isMissing && !row.deletedAt && expected[row.id] === key + '#' + row.filename;
        });
      };
      if (expected !== undefined && (!expected || typeof expected !== 'object' || Array.isArray(expected) ||
          !mediaIds.length || req.body.mediaIds.length !== mediaIds.length ||
          Object.keys(expected).length !== mediaIds.length || !matchesSnapshot(mediaIds))) {
        return reply.code(409).send({ error: '选择范围或原件已变化，请刷新后重新选择' });
      }
      const mode = req.body?.mode === 'copy' ? 'copy' : 'move';
      const markOrganized = mode === 'move' && req.body.markOrganized === true;
      const result = await moveOrCopyMediaToFolder(
        db, cfg, scanner, mediaIds, auth.libraryId, auth.folderPath, mode,
        (folder) => assertFolderAccess(req, auth.libraryId, folder),
        (id) => {
          if (mediaAccessStillCurrent && !mediaAccessStillCurrent(req, id)) throw new FolderOperationError('来源照片访问权限已变化', 403);
          if (!matchesSnapshot([id])) throw new FolderOperationError('来源照片已变化，请重新选择', 409);
        },
        markOrganized,
        getPersonalTagOwner(req),
      );
      if (mode === 'move' && result.movedCount > 0 && aiManager) {
        const movedRows = db
          .prepare('SELECT id FROM media WHERE library_id = ? AND id IN (SELECT value FROM json_each(?))')
          .all(auth.libraryId, JSON.stringify(mediaIds)) as Array<{ id: number | bigint }>;
        if (movedRows.length > 0) aiManager.updateMediaLibraryIds(movedRows.map((r) => toNumber(r.id)), auth.libraryId);
      }
      return { ...result, ...(markOrganized && { organizedCount: result.movedCount }),
        libraries: await getScopedTrees(req), stats: getLibraryStats(db, allowed, readCurrentUnlocks(req)) };
    },
  );
}
