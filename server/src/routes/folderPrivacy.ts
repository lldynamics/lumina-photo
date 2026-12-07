import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { buildFolderAlbumTrees, invalidateFolderTreeCache } from '../media/folderAlbums.js';
import { FolderOperationError } from '../media/folderPath.js';
import {
  buildUnlockCookieValue,
  canonicalizeLibraryFolderPath,
  canonicalizeLibraryFolderPathById,
  folderPrivacyKey,
  folderUnlockCookieIsCurrent,
  getBlockingLockRule,
  getFolderPrivacyRule,
  getUnlockedFolderKeys,
  getUnlockSubjectKey,
  isCaseInsensitiveDirectory,
  isLibraryCaseInsensitive,
  isUnlockedKeyUnderFolder,
  listFolderPrivacyRules,
  revokeFolderUnlocks,
  setRequestUnlockedFolders,
} from '../media/folderPrivacy.js';
import {
  extractClientIp,
  hashSecretAsync,
  MAX_SECRET_LENGTH,
  SlidingWindowRateLimiter,
  verifySecretAsync,
} from '../services/cryptoAuth.js';
import type { FolderPrivacyRuleItem } from '../types.js';
import { getAllowedLibraryIds, getRequestAuth, isLibraryAllowed, isSecureRequest, requireGlobalAdmin } from './auth.js';
import { requirePositiveId, sendRouteError, writeFolderUnlockCookie } from './routeUtils.js';

const unlockLimiter = new SlidingWindowRateLimiter(10, 5 * 60_000);
const unlockIpLimiter = new SlidingWindowRateLimiter(30, 5 * 60_000);

function resolveFolderOr400(reply: FastifyReply, fn: () => string): string | null {
  try {
    return fn();
  } catch (err) {
    if (err instanceof FolderOperationError) {
      sendRouteError(reply, err);
      return null;
    }
    reply.code(400).send({ error: '文件夹路径不合法' });
    return null;
  }
}

function buildRuleItems(
  db: DatabaseSync,
  unlockedKeys: ReadonlySet<string>,
  allowedLibraryIds: number[] | null,
): FolderPrivacyRuleItem[] {
  const libRows = db.prepare('SELECT id, name FROM libraries').all() as Array<{ id: number | bigint; name: string }>;
  const libNameMap = new Map<number, string>(libRows.map((r) => [toNumber(r.id), r.name]));

  return listFolderPrivacyRules(db)
    .filter((r) => allowedLibraryIds === null || allowedLibraryIds.includes(r.libraryId))
    .map((r) => ({
      libraryId: r.libraryId,
      libraryName: libNameMap.get(r.libraryId) ?? `图库 #${r.libraryId}`,
      folderPath: r.folderPath,
      isExcluded: r.isExcluded,
      isLocked: r.isLocked,
      isUnlocked: r.isLocked ? unlockedKeys.has(folderPrivacyKey(r.libraryId, r.folderPath)) : false,
      lockUpdatedAt: r.lockUpdatedAt,
      updatedAt: r.updatedAt,
    }));
}

export function registerFolderPrivacyRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  adminSecret: string,
  sessionStillCurrent?: (req: FastifyRequest) => boolean,
): void {
  const getScopedTrees = (req: FastifyRequest, unlockedKeys: ReadonlySet<string>) =>
    buildFolderAlbumTrees(db, unlockedKeys, getAllowedLibraryIds(req));

  function setUnlockCookie(
    reply: FastifyReply,
    req: FastifyRequest,
    unlocked: Set<string>,
    newlyVerifiedKey?: string,
    revokePrevious = true,
  ): void {
    const subject = getUnlockSubjectKey(getRequestAuth(req)?.currentUser?.id, req);
    if (!folderUnlockCookieIsCurrent(req, db, adminSecret, subject)) {
      unlocked.clear();
      if (newlyVerifiedKey) unlocked.add(newlyVerifiedKey);
    }
    if (revokePrevious) revokeFolderUnlocks(db, subject);
    const cookieVal = buildUnlockCookieValue(unlocked, db, adminSecret, subject);
    setRequestUnlockedFolders(req, unlocked);
    writeFolderUnlockCookie(reply, isSecureRequest(req, cfg), cookieVal);
  }

  app.get('/api/folder-privacy/rules', async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅管理员可管理隐私与排除文件夹规则')) return;
    const rules = buildRuleItems(db, getUnlockedFolderKeys(req), null);
    return { rules, unlockedCount: rules.filter((r) => r.isUnlocked).length };
  });

  app.put<{
    Body: {
      libraryId: number;
      folderPath?: string;
      isExcluded?: boolean;
      lockAction?: 'set' | 'change' | 'remove';
      currentPasscode?: string;
      newPasscode?: string;
      forceAdminReset?: boolean;
    };
  }>('/api/folder-privacy/rule', { bodyLimit: 8 * 1024 }, async (req, reply) => {
    if (!requireGlobalAdmin(req, reply, '仅管理员可设置文件夹加密或排除显示')) return;
    const libraryId = requirePositiveId(req.body?.libraryId, reply, '无效的图库 ID');
    if (!libraryId) return;
    const libRow = db.prepare('SELECT id, root_path FROM libraries WHERE id = ?').get(libraryId) as { id: number | bigint; root_path: string } | undefined;
    if (!libRow) return reply.code(404).send({ error: '图库不存在' });

    const folderPath = resolveFolderOr400(reply, () =>
      req.body?.folderPath ? canonicalizeLibraryFolderPath(libRow.root_path, req.body.folderPath) : '',
    );
    if (folderPath === null) return;

    const existing = getFolderPrivacyRule(db, libraryId, folderPath);
    const resolvedRulePath = existing ? existing.folderPath : folderPath;
    const nextExcluded = typeof req.body?.isExcluded === 'boolean' ? req.body.isExcluded : (existing?.isExcluded ?? false);
    let nextLockHash = existing?.lockPasscodeHash ?? null;
    let nextLockUpdatedAt = existing?.lockUpdatedAt ?? null;
    const nowIso = new Date().toISOString();

    const lockAction = req.body?.lockAction;
    const unlocked = new Set(getUnlockedFolderKeys(req));
    const key = folderPrivacyKey(libraryId, resolvedRulePath);

    const validateAndHashNewPasscode = async (tooShortMsg: string) => {
      const pw = String(req.body?.newPasscode ?? '').trim();
      if (pw.length < 4) {
        reply.code(400).send({ error: tooShortMsg });
        return null;
      }
      if (pw.length > 128) {
        reply.code(400).send({ error: '密码长度不能超过 128 位' });
        return null;
      }
      return await hashSecretAsync(pw);
    };
    const verifyCurrentPasscodeIfRequired = async (invalidMsg: string): Promise<boolean> => {
      if (!existing?.isLocked || !existing.lockPasscodeHash || req.body?.forceAdminReset) return true;
      const ok = await verifySecretAsync(String(req.body?.currentPasscode ?? ''), existing.lockPasscodeHash);
      if (!ok) reply.code(401).send({ error: invalidMsg });
      return ok;
    };

    if (lockAction === 'set') {
      if (existing?.isLocked && !req.body?.forceAdminReset) {
        return reply.code(409).send({ error: '该文件夹已设置加密，请使用修改密码或取消加密' });
      }
      const hashed = await validateAndHashNewPasscode('文件夹加密密码至少需要 4 位字符');
      if (!hashed) return;
      nextLockHash = hashed;
      nextLockUpdatedAt = nowIso;
      unlocked.delete(key);
    } else if (lockAction === 'change') {
      if (!existing?.isLocked || !existing.lockPasscodeHash) return reply.code(400).send({ error: '该文件夹尚未启用加密' });
      if (!(await verifyCurrentPasscodeIfRequired('原文件夹密码不正确'))) return;
      const hashed = await validateAndHashNewPasscode('新密码至少需要 4 位字符');
      if (!hashed) return;
      nextLockHash = hashed;
      nextLockUpdatedAt = nowIso;
      unlocked.delete(key);
    } else if (lockAction === 'remove') {
      if (!(await verifyCurrentPasscodeIfRequired('原文件夹密码不正确，无法解除加密'))) return;
      nextLockHash = null;
      nextLockUpdatedAt = null;
      unlocked.delete(key);
    }

    if (sessionStillCurrent && !sessionStillCurrent(req)) return reply.code(403).send({ error: '管理员权限已变化，请重新登录' });
    const current = getFolderPrivacyRule(db, libraryId, folderPath);
    if (
      (current?.lockPasscodeHash ?? null) !== (existing?.lockPasscodeHash ?? null) ||
      (current?.isExcluded ?? false) !== (existing?.isExcluded ?? false) ||
      (current?.updatedAt ?? null) !== (existing?.updatedAt ?? null)
    ) {
      return reply.code(409).send({ error: '文件夹隐私规则已更改，请重试' });
    }

    const caseInsensitive = isCaseInsensitiveDirectory(libRow.root_path);
    withTransaction(db, () => {
      if (!nextExcluded && !nextLockHash) {
        if (!caseInsensitive || existing) {
          db.prepare('DELETE FROM folder_privacy WHERE library_id = ? AND folder_path = ?').run(libraryId, existing ? existing.folderPath : folderPath);
        }
      } else {
        if (caseInsensitive && existing && existing.folderPath !== folderPath) {
          db.prepare('DELETE FROM folder_privacy WHERE library_id = ? AND folder_path = ?').run(libraryId, existing.folderPath);
        }
        db.prepare(
          `INSERT INTO folder_privacy (library_id, folder_path, is_excluded, lock_passcode_hash, lock_updated_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(library_id, folder_path) DO UPDATE SET
             is_excluded = excluded.is_excluded,
             lock_passcode_hash = excluded.lock_passcode_hash,
             lock_updated_at = excluded.lock_updated_at,
             updated_at = excluded.updated_at`,
        ).run(libraryId, folderPath, nextExcluded ? 1 : 0, nextLockHash, nextLockUpdatedAt, nowIso);
      }
    });

    invalidateFolderTreeCache(libRow.root_path);
    if (lockAction !== undefined || (existing && existing.folderPath !== folderPath)) {
      setUnlockCookie(reply, req, unlocked, undefined, true);
    }

    const rules = buildRuleItems(db, unlocked, null);
    return {
      ok: true,
      rules,
      unlockedCount: rules.filter((r) => r.isUnlocked).length,
      libraries: await getScopedTrees(req, unlocked),
    };
  });

  app.post<{ Body: { libraryId: number; folderPath?: string; passcode: string } }>(
    '/api/folder-privacy/unlock',
    { bodyLimit: 8 * 1024 },
    async (req, reply) => {
      const libraryId = requirePositiveId(req.body?.libraryId, reply, '无效的图库 ID');
      if (!libraryId) return;
      if (!isLibraryAllowed(req, libraryId)) return reply.code(403).send({ error: '无权访问该图库' });

      const folderPath = resolveFolderOr400(reply, () =>
        req.body?.folderPath ? canonicalizeLibraryFolderPathById(db, libraryId, req.body.folderPath) : '',
      );
      if (folderPath === null) return;

      const allRules = listFolderPrivacyRules(db);
      const unlocked = new Set(getUnlockedFolderKeys(req));
      const blocking = getBlockingLockRule(allRules, libraryId, folderPath, unlocked);
      if (!blocking || !blocking.lockPasscodeHash) {
        return { ok: true, unlocked: true, libraries: await getScopedTrees(req, unlocked) };
      }

      const clientIp = extractClientIp(req, cfg);
      const releaseIpAttempt = unlockIpLimiter.reserve(clientIp);
      if (!releaseIpAttempt) return reply.code(429).send({ error: '密码错误次数过多，请 5 分钟后再试' });
      const releaseAttempt = unlockLimiter.reserve(`${clientIp}::${folderPrivacyKey(blocking.libraryId, blocking.folderPath)}`);
      if (!releaseAttempt) {
        releaseIpAttempt();
        return reply.code(429).send({ error: '密码错误次数过多，请 5 分钟后再试' });
      }

      const passcode = String(req.body?.passcode ?? '');
      if (passcode.length > MAX_SECRET_LENGTH || !(await verifySecretAsync(passcode, blocking.lockPasscodeHash))) {
        return reply.code(401).send({ error: '文件夹密码不正确' });
      }
      if (sessionStillCurrent && !sessionStillCurrent(req)) return reply.code(403).send({ error: '访问权限已变化，请重新登录' });

      const currentRule = getFolderPrivacyRule(db, blocking.libraryId, blocking.folderPath);
      if (!currentRule || currentRule.lockPasscodeHash !== blocking.lockPasscodeHash || currentRule.lockUpdatedAt !== blocking.lockUpdatedAt) {
        return reply.code(409).send({ error: '文件夹密码已更改，请重试' });
      }
      releaseAttempt();
      releaseIpAttempt();

      const verifiedKey = folderPrivacyKey(blocking.libraryId, blocking.folderPath);
      unlocked.add(verifiedKey);
      setUnlockCookie(reply, req, unlocked, verifiedKey, false);

      const libraries = await getScopedTrees(req, unlocked);
      const stillBlocked = getBlockingLockRule(allRules, libraryId, folderPath, unlocked);
      return {
        ok: true,
        unlocked: !stillBlocked,
        nextLockedBy: stillBlocked ? { libraryId: stillBlocked.libraryId, folderPath: stillBlocked.folderPath } : null,
        libraries,
      };
    },
  );

  app.post<{ Body?: { libraryId?: number; folderPath?: string; all?: boolean } }>(
    '/api/folder-privacy/lock',
    async (req, reply) => {
      const unlocked = new Set(getUnlockedFolderKeys(req));
      if (req.body?.all || req.body?.libraryId === undefined) {
        unlocked.clear();
      } else {
        const libraryId = Number(req.body.libraryId);
        const folderPath = resolveFolderOr400(reply, () =>
          req.body?.folderPath ? canonicalizeLibraryFolderPathById(db, libraryId, req.body.folderPath) : '',
        );
        if (folderPath === null) return;
        const ci = isLibraryCaseInsensitive(db, libraryId);
        for (const k of Array.from(unlocked)) {
          if (isUnlockedKeyUnderFolder(k, libraryId, folderPath, ci)) unlocked.delete(k);
        }
      }

      setUnlockCookie(reply, req, unlocked);
      return { ok: true, libraries: await getScopedTrees(req, unlocked) };
    },
  );
}
