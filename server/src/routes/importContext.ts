import { debugFallback } from '../services/logger.js';
import fsPromises from 'node:fs/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { toNumber } from '../db/connection.js';
import { getLibraryStats } from '../db/queries.js';
import { FolderOperationError } from '../media/folderPath.js';
import {
  canonicalizeLibraryFolderPathById,
  getBlockingLockForFolder,
  getUnlockedFolderKeys,
} from '../media/folderPrivacy.js';
import { type ImportPostAssignOptions } from '../media/importer.js';
import type { ScanManager } from '../media/scanner.js';
import type { ImportDuplicateInfo, ImportResult } from '../types.js';
import { albumHasUnauthorizedMedia } from './albums.js';
import { getAllowedLibraryIds, getRequestAuth, isGlobalAdmin, isLibraryAllowed } from './auth.js';
import { normalizeTagPath } from './mediaEdits.js';
import { parsePositiveId, sendRouteError } from './routeUtils.js';

const sendTargetAuthError = (reply: FastifyReply, err: unknown, fallback?: string) => {
  if (err instanceof FolderOperationError && err.statusCode === 403 && err.message.includes('已上锁')) {
    return reply.code(403).send({ error: err.message, folderLocked: true });
  }
  return sendRouteError(reply, err, fallback);
};

export function createImportContext(
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  sessionStillCurrent: (req: FastifyRequest) => boolean,
  importTargetStillCurrent: (req: FastifyRequest, libraryId: number, folderPath: string) => boolean,
  mediaAccessStillCurrent: (req: FastifyRequest, id: number) => boolean,
  readCurrentUnlocks: (req: FastifyRequest) => Set<string>,
  ai?: AiManager,
) {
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
              } catch { /* fall through */ debugFallback('import.parseTags'); }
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
    const auth = getRequestAuth(req);
    return {
      albumId, tagPaths,
      tagScope: auth?.authenticated && auth.currentUser
        ? () => ({ allowed: getAllowedLibraryIds(req), unlocked: readCurrentUnlocks(req) })
        : undefined,
      assertAllowed: () => {
        if (!sessionStillCurrent(req) || (albumId && albumHasUnauthorizedMedia(db, [albumId], getAllowedLibraryIds(req), readCurrentUnlocks(req)))) {
          throw new FolderOperationError('导入权限已变化', 403);
        }
      },
    };
  };
  const freeSpace = async () => {
    const stats = await fsPromises.statfs(cfg.tmpDir);
    return stats.bavail * stats.bsize;
  };
  // A multipart upload and a chunk assembly can use the same staging volume.
  // All handlers on this server must reserve space against the same counters.
  const pending = { multipartBytes: 0, chunkBytes: 0, assemblyBytes: 0 };
  const hasFreeSpace = (available: number, reserveBytes: number) =>
    available >= GIB + pending.assemblyBytes + pending.chunkBytes + pending.multipartBytes + reserveBytes;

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
      throw new FolderOperationError(opts?.lockedMsg ?? '目标文件夹已上锁，请先解锁后再导入照片', 403);
    }
    return { libraryId: resolvedLibId, folderPath };
  };

  return {
    cfg, db, scanner, sessionStillCurrent, importTargetStillCurrent, mediaAccessStillCurrent,
    readCurrentUnlocks, GIB, ownerKey, maybeTriggerAutoAi, resolvePostAssign, freeSpace,
    pending, hasFreeSpace, visibleDuplicates, assertCurrentDuplicates, resultWithStats,
    resolveAndAuthorizeTarget, sendTargetAuthError,
  };
}

export type ImportContext = ReturnType<typeof createImportContext>;
