import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AiManager } from '../ai/aiManager.js';
import type { AppConfig } from '../config.js';
import { getMediaDetail, getMediaFilePaths, getOnlineMediaFilePaths } from '../db/queries.js';
import { getAllowedLibraryIds, getPersonalTagOwner } from './auth.js';
import { requirePositiveId } from './routeUtils.js';
import { getUnlockedFolderKeys, getMediaPrivacyForRequest } from '../media/folderPrivacy.js';
import { UnsafePathError } from '../media/osTrash.js';
import type { ScanManager } from '../media/scanner.js';

export function createMediaContext(
  cfg: AppConfig,
  db: DatabaseSync,
  scanner: ScanManager,
  ai?: AiManager,
  mediaAccessStillCurrent?: (req: FastifyRequest, id: number, includeDeleted?: boolean) => boolean,
  filterStillAccessibleMediaIds?: (req: FastifyRequest, ids: number[], includeDeleted?: boolean) => Set<number>,
  sessionStillCurrent?: (req: FastifyRequest) => boolean,
  readCurrentUnlocks = getUnlockedFolderKeys,
) {
  const assertCurrentAccess = (req: FastifyRequest, id: number, includeDeleted = false) => {
    if (mediaAccessStillCurrent && !mediaAccessStillCurrent(req, id, includeDeleted)) {
      throw new UnsafePathError('访问权限已变化');
    }
  };

  const readDetail = (req: FastifyRequest, id: number, allowed: number[] | null) => {
    const includePersonal = (req.query as { spaces?: unknown }).spaces === '1';
    return getMediaDetail(db, id, allowed, readCurrentUnlocks(req), includePersonal ? getPersonalTagOwner(req) : undefined);
  };

  const resolveMediaRequest = (req: FastifyRequest, reply: FastifyReply) => {
    const id = requirePositiveId((req.params as { id?: string }).id, reply, '无效的媒体 ID');
    if (!id) return null;
    const allowed = getAllowedLibraryIds(req);
    const check = getMediaFilePaths(db, id, allowed);
    const unlocked = getUnlockedFolderKeys(req);
    const privacy = check && getMediaPrivacyForRequest(db, id, unlocked);
    if (!check || privacy?.blockingLock) {
      reply.code(404).send({ error: '未找到媒体记录' });
      return null;
    }
    const canPersist = !privacy?.effectiveExcluded && !unlocked.size && !readCurrentUnlocks(req).size;
    return { id, allowed, check, canPersist };
  };

  const resolveOnlineInfo = (req: FastifyRequest, reply: FastifyReply, liveMissingMsg?: string) => {
    const access = resolveMediaRequest(req, reply);
    if (!access) return null;
    const info = getOnlineMediaFilePaths(db, access.id, access.allowed);
    if (!info || (liveMissingMsg && !info.livePhotoRelPath)) {
      reply.code(404).send({ error: info ? liveMissingMsg : '未找到媒体记录' });
      return null;
    }
    return { ...access, info };
  };

  return {
    cfg, db, scanner, ai, mediaAccessStillCurrent, filterStillAccessibleMediaIds,
    sessionStillCurrent, readCurrentUnlocks, readDetail, assertCurrentAccess, resolveMediaRequest, resolveOnlineInfo,
  };
}

export type MediaContext = ReturnType<typeof createMediaContext>;
