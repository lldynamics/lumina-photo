import {
  ADMIN_COOKIE_NAME,
  USER_COOKIE_NAME,
  DUMMY_PASSCODE_HASH,
  adminSummary,
  clientStatus,
  toSessionUser,
  ownerCredentials,
  localOwnerFingerprint,
  setSessionCookie,
  unprovedCookies,
  sha256Hex,
  revokeSessionToken,
  recordActiveSession,
  currentSessionToken,
  isSecureRequest,
  cookieOptions,
  getRequestAuth,
  isGlobalAdmin,
  getSetting,
  setSetting,
  SETUP_PENDING,
  usernamePattern,
  setupPending,
  consumeTrayLoginCode,
  allowSetup,
  computePasscodeFingerprint,
  validLibrarySelection,
  parseAllowedLibraryIds,
  mapUserRow,
  isActiveGlobalAdminRow,
  signSignedToken,
  verifySignedToken,
  signAdminSessionToken,
  verifyAdminSessionToken,
  signUserSessionToken,
  verifyUserSessionToken,
  evaluateAdminAuth,
  validatePasscodeLength,
} from './authSession.js';
export {
  adminSummary,
  initializeOwnerCredential,
  enforceSessionProof,
  signQueryReadUrl,
  requestProtocol,
  isSecureRequest,
  setRequestAuth,
  getRequestAuth,
  getPersonalTagOwner,
  getAllowedLibraryIds,
  isLibraryAllowed,
  isGlobalAdmin,
  requireGlobalAdmin,
  trayLoginAvailable,
  issueTrayLoginCode,
  configureAdminCredential,
  parseAllowedLibraryIds,
  evaluateAdminAuth,
} from './authSession.js';
import { debugFallback } from '../services/logger.js';
import crypto from 'node:crypto';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import {
  FOLDER_UNLOCK_COOKIE_NAME,
  folderUnlockCookieIsCurrent,
  getUnlockSubjectKey,
  revokeFolderUnlocks,
  revokeUserFolderUnlocks,
} from '../media/folderPrivacy.js';
import { parsePositiveId, writeFolderUnlockCookie } from './routeUtils.js';
import {
  extractClientIp,
  rateLimitAddress,
  signTokenHmac,
  hashSecretAsync,
  safeCompareHex,
  SlidingWindowRateLimiter,
  verifySecretAsync,
} from '../services/cryptoAuth.js';
import { SESSION_REVOKE_PARAMS_SCHEMA } from '../services/apiContract.js';
import { recordAuditLog } from '../services/auditLog.js';
import { isDiskFull } from '../services/diskSpace.js';
import type { ActiveSessionInfo, UserRole } from '../types.js';

export function registerAuthRoutes(
  app: FastifyInstance,
  cfg: AppConfig,
  db: DatabaseSync,
  adminSecret: string,
): void {
  const accountLimiter = new SlidingWindowRateLimiter(40, 5 * 60_000);
  const loginLimiter = new SlidingWindowRateLimiter(8, 5 * 60_000);
  const loginIpLimiter = new SlidingWindowRateLimiter(24, 5 * 60_000);
  const passcodeChangeLimiter = new SlidingWindowRateLimiter(8, 5 * 60_000);
  const trustedGalleryOrigins = [...new Set([
    ...(cfg.publicOrigin ? [cfg.publicOrigin] : []), ...(cfg.trustedGalleryOrigins ?? []),
  ])];

  const revokePriorSessionsAndUnlocks = (
    req: FastifyRequest,
    reply: FastifyReply,
    secure: boolean,
    clearCookieNames: Array<typeof ADMIN_COOKIE_NAME | typeof USER_COOKIE_NAME>,
    opts?: {
      fingerprint?: string | null; subjectOverride?: number | null; revokeUnlock?: boolean;
      replacement?: { token: string; user: ReturnType<typeof adminSummary>; exp?: number };
    },
  ) => {
    const prevAdminToken = req.cookies?.[ADMIN_COOKIE_NAME];
    const prevUserToken = req.cookies?.[USER_COOKIE_NAME];
    const fp =
      opts?.fingerprint !== undefined
        ? opts.fingerprint
        : (computePasscodeFingerprint(cfg, getSetting(db, 'admin_passcode_hash'), adminSecret) ??
          localOwnerFingerprint(cfg, db, adminSecret));
    const prevAdminSession = verifyAdminSessionToken(prevAdminToken, fp, db, adminSecret);
    const prevUserSession = verifyUserSessionToken(prevUserToken, db, adminSecret);
    let unlockSubject: string | undefined;
    if (req.cookies?.[FOLDER_UNLOCK_COOKIE_NAME] && opts?.revokeUnlock !== false) {
      const unlockOwner =
        opts?.subjectOverride !== undefined
          ? opts.subjectOverride
          : prevUserSession?.user
            ? prevUserSession.user.id
            : prevAdminSession.valid
              ? null
              : undefined;
      if (unlockOwner !== undefined) {
        const subject = getUnlockSubjectKey(unlockOwner, req);
        if (folderUnlockCookieIsCurrent(req, db, adminSecret, subject)) {
          unlockSubject = subject;
        }
      }
    }
    // Keep the client credentials intact until all revocations are durable.
    if (unlockSubject || prevAdminSession.valid || prevUserSession || opts?.replacement) {
      try {
        withTransaction(db, () => {
          if (unlockSubject) revokeFolderUnlocks(db, unlockSubject);
          revokeSessionToken(db, prevAdminToken, prevAdminSession.exp);
          revokeSessionToken(db, prevUserToken, prevUserSession?.exp);
          const next = opts?.replacement;
          if (next) recordActiveSession(db, req, cfg, next.token, next.user, next.exp);
        });
      } catch (cause) {
        if (isDiskFull(cause)) throw cause;
        throw Object.assign(new Error('暂时无法撤销登录，请稍后重试', { cause }), { statusCode: 503 });
      }
    }
    for (const name of clearCookieNames) {
      if (req.cookies?.[name] || unprovedCookies.get(req)?.has(name) || clearCookieNames.length === 2) reply.clearCookie(name, { path: '/', secure });
    }
    if (req.cookies?.[FOLDER_UNLOCK_COOKIE_NAME] || clearCookieNames.length === 2) {
      if (clearCookieNames.length === 2) reply.clearCookie(FOLDER_UNLOCK_COOKIE_NAME, { path: '/', secure });
      else writeFolderUnlockCookie(reply, secure, null);
    }
  };

  app.get('/api/auth/status', { config: { minRole: 'public' } }, async req => {
    const status = clientStatus(evaluateAdminAuth(req, cfg, db, adminSecret));
    const setupRequired = !cfg.adminPasscodeEnv && setupPending(db);
    return { ...status, setupRequired, setupAllowed: setupRequired && allowSetup(req, cfg, status.isLoopback),
      ...(status.authenticated ? { trustedGalleryOrigins } : {}) };
  });

  app.post<{ Body: { username?: string; passcode?: string } }>(
    '/api/auth/setup', { config: { minRole: 'public' }, bodyLimit: 8 * 1024 }, async (req, reply) => {
      const status = evaluateAdminAuth(req, cfg, db, adminSecret);
      if (!allowSetup(req, cfg, status.isLoopback)) {
        return reply.code(403).send({ error: '请在相册主机本机或通过内网 HTTPS 创建管理员账号' });
      }
      const conflict = () => reply.code(409).send({ error: '管理员已设置，请刷新页面登录' });
      if (cfg.adminPasscodeEnv || !setupPending(db)) return conflict();
      const release = loginIpLimiter.reserve('setup:' + rateLimitAddress(extractClientIp(req, cfg)));
      if (!release) return reply.code(429).send({ error: '尝试次数过多，请 5 分钟后再试' });
      const { username, passcode } = req.body ?? {};
      if (typeof username !== 'string' || !usernamePattern.test(username)) {
        return reply.code(400).send({ error: '账号需为 2 至 32 位英文字母、数字、点、下划线或短横线' });
      }
      if (typeof passcode !== 'string' || passcode.length < 8 || passcode.length > 256 || passcode !== passcode.trim()) {
        return reply.code(400).send({ error: '密码需为 8 至 256 个字符，首尾不能有空格' });
      }
      const hash = await hashSecretAsync(passcode);
      const issued = signAdminSessionToken(computePasscodeFingerprint(cfg, hash, adminSecret)!, adminSecret);
      const saved = withTransaction(db, () => {
        if (!setupPending(db)) return false;
        setSetting(db, 'admin_username', username);
        setSetting(db, SETUP_PENDING, null);
        setSetting(db, 'admin_passcode_hash', hash);
        setSetting(db, 'admin_require_on_loopback', '1');
        setSetting(db, 'local_owner_session_epoch', crypto.randomUUID());
        recordActiveSession(db, req, cfg, issued.token, adminSummary(db), issued.exp);
        return true;
      });
      if (!saved) return conflict();
      release();
      const opts = cookieOptions(req, cfg);
      revokePriorSessionsAndUnlocks(req, reply, opts.secure, [USER_COOKIE_NAME]);
      setSessionCookie(reply, ADMIN_COOKIE_NAME, issued.token, opts, adminSecret);
      const ownerUser = adminSummary(db);
      recordAuditLog(db, {
        actorUserId: null,
        actorUsername: ownerUser.username,
        actorRole: 'admin',
        action: 'auth.setup',
        ip: extractClientIp(req, cfg),
      });
      return { ok: true, status: clientStatus({ ...evaluateAdminAuth(req, cfg, db, adminSecret), authenticated: true, currentUser: ownerUser }) };
    },
  );

  app.post<{ Body: { username?: string; passcode?: string } }>(
    '/api/auth/login',
    { config: { minRole: 'public' }, bodyLimit: 8 * 1024 },
    async (req, reply) => {
      if ((req.body?.username != null && typeof req.body.username !== 'string') ||
          (req.body?.passcode != null && typeof req.body.passcode !== 'string')) {
        return reply.code(400).send({ error: '用户名和口令必须为文本' });
      }
      const rawUsername = req.body?.username?.trim() ?? '';
      const adminName = getSetting(db, 'admin_username');
      const requireName = adminName !== null && Boolean(cfg.adminPasscodeEnv || getSetting(db, 'admin_passcode_hash'));
      const clientIp = rateLimitAddress(extractClientIp(req, cfg));
      const releaseIpAttempt = loginIpLimiter.reserve(`login-ip:${clientIp}`);
      if (!releaseIpAttempt) return reply.code(429).send({ error: '口令尝试次数过多，请 5 分钟后再试' });
      if (rawUsername.length > 64) {
        return reply.code(401).send({ error: '用户名或访问口令不正确' });
      }

      const memberLogin = (!rawUsername && requireName) || (!!rawUsername && rawUsername.toLowerCase() !== (adminName ?? 'admin').toLowerCase());
      // Reserve both budgets before looking up a name. The legacy unnamed login
      // and its explicit owner name must share the same budget.
      const normalized = (memberLogin ? rawUsername : adminName ?? 'admin').toLowerCase();
      const accountKey = signTokenHmac('login:' + normalized, adminSecret);
      const releaseLoginAttempt = loginLimiter.reserve(`login:${accountKey}:${clientIp}`);
      if (!releaseLoginAttempt) {
        return reply.code(429).send({ error: '口令尝试次数过多，请 5 分钟后再试' });
      }

      const releaseAccountAttempt = accountLimiter.reserve(accountKey, true);
      if (!releaseAccountAttempt) {
        return reply.code(429).send({ error: '口令尝试次数过多，请 5 分钟后再试' });
      }
      const input = req.body?.passcode?.trim() ?? '';
      if (input.length > 256) return reply.code(401).send({ error: '访问口令不正确' });
      const cOpts = cookieOptions(req, cfg);

      if (memberLogin) {
        const userRow = db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) AND is_active = 1').get(rawUsername);
        const validUser = await verifySecretAsync(input, userRow ? String(userRow.passcode_hash) : DUMMY_PASSCODE_HASH);
        const currentUser = userRow && db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(toNumber(userRow.id));
        if (!validUser || !currentUser || currentUser.passcode_hash !== userRow?.passcode_hash) {
          recordAuditLog(db, {
            actorUserId: userRow ? toNumber(userRow.id) : null,
            actorUsername: rawUsername || 'unknown',
            actorRole: 'member',
            action: 'auth.login_failed',
            ip: extractClientIp(req, cfg),
          });
          return reply.code(401).send({ error: '用户名或访问口令不正确' });
        }

        releaseAccountAttempt();
        releaseLoginAttempt();
        releaseIpAttempt();
        const mapped = mapUserRow(currentUser);
        const token = signUserSessionToken(mapped.id, String(currentUser.passcode_hash), toNumber(currentUser.session_epoch), adminSecret);
        const sessionUser = toSessionUser(mapped);
        revokePriorSessionsAndUnlocks(req, reply, cOpts.secure, [ADMIN_COOKIE_NAME], { replacement: { token, user: sessionUser } });
        setSessionCookie(reply, USER_COOKIE_NAME, token, cOpts, adminSecret);
        recordAuditLog(db, {
          actorUserId: sessionUser.id,
          actorUsername: sessionUser.username,
          actorRole: sessionUser.role,
          action: 'auth.login',
          ip: extractClientIp(req, cfg),
        });
        return { ok: true, status: { ...evaluateAdminAuth(req, cfg, db, adminSecret), authenticated: true, currentUser: sessionUser } };
      }

      // Named attempts should do the same password work even if the owner
      // credential lives outside SQLite or the owner has disabled remote login.
      if (rawUsername && (cfg.adminPasscodeEnv || !getSetting(db, 'admin_passcode_hash'))) {
        await verifySecretAsync(input, DUMMY_PASSCODE_HASH);
      }
      const storedHash = getSetting(db, 'admin_passcode_hash');
      const fingerprint = computePasscodeFingerprint(cfg, storedHash, adminSecret);
      const owner = ownerCredentials.get(cfg);
      const ownerLogin = !fingerprint && owner && evaluateAdminAuth(req, cfg, db, adminSecret).isLoopback;
      const sessionFingerprint = fingerprint ?? (ownerLogin ? localOwnerFingerprint(cfg, db, adminSecret) : null);
      if (!sessionFingerprint) {
        if (rawUsername) return reply.code(401).send({ error: '用户名或访问口令不正确' });
        return reply.code(400).send({ error: '请在相册主机上设置管理员口令，或使用成员账号登录' });
      }

      let valid = false;
      if (ownerLogin && owner) valid = safeCompareHex(owner, input) || consumeTrayLoginCode(cfg, db, input);
      else if (cfg.adminPasscodeEnv) valid = safeCompareHex(sha256Hex(input), sha256Hex(cfg.adminPasscodeEnv));
      else if (storedHash) valid = await verifySecretAsync(input, storedHash);

      if (!valid || fingerprint !== computePasscodeFingerprint(cfg, getSetting(db, 'admin_passcode_hash'), adminSecret)) {
        recordAuditLog(db, {
          actorUserId: null,
          actorUsername: adminName ?? 'admin',
          actorRole: 'admin',
          action: 'auth.login_failed',
          ip: extractClientIp(req, cfg),
        });
        return reply.code(401).send({ error: rawUsername ? '用户名或访问口令不正确' : '管理员访问口令不正确' });
      }

      releaseAccountAttempt();
      releaseLoginAttempt();
      releaseIpAttempt();
      const issued = signAdminSessionToken(sessionFingerprint, adminSecret);
      const ownerUser = adminSummary(db);
      revokePriorSessionsAndUnlocks(req, reply, cOpts.secure, [USER_COOKIE_NAME], {
        fingerprint: sessionFingerprint, replacement: { ...issued, user: ownerUser },
      });
      setSessionCookie(reply, ADMIN_COOKIE_NAME, issued.token, cOpts, adminSecret);
      recordAuditLog(db, {
        actorUserId: null,
        actorUsername: ownerUser.username,
        actorRole: 'admin',
        action: 'auth.login',
        ip: extractClientIp(req, cfg),
      });
      return { ok: true, status: clientStatus({ ...evaluateAdminAuth(req, cfg, db, adminSecret), authenticated: true, currentUser: ownerUser }) };
    },
  );

  // Only a current, proof-bound login can rotate once, in its last day.
  // Re-evaluate synchronously with rotation so logout and permission changes win.
  app.post('/api/auth/renew', { config: { minRole: 'viewer' }, bodyLimit: 1024 }, async (req, reply) => {
    const status = evaluateAdminAuth(req, cfg, db, adminSecret);
    const user = req.cookies[USER_COOKIE_NAME];
    const admin = req.cookies[ADMIN_COOKIE_NAME];
    if (!status.authenticated || !status.currentUser || !!user === !!admin) {
      return reply.code(401).send({ error: '请重新验证身份' });
    }
    const prefix = user ? 'user' : 'admin-v2';
    const previous = verifySignedToken<{ exp: number; renewed?: boolean; fp?: string; uid?: number; h?: string; e?: number }>(
      user || admin, prefix, db, adminSecret,
    );
    if (!previous) return reply.code(401).send({ error: '请重新验证身份' });
    if (previous.renewed || previous.exp - Date.now() > 86_400_000) {
      return reply.code(409).send({ error: '当前登录不满足自动续期条件' });
    }
    const claims = user ? { uid: previous.uid, h: previous.h, e: previous.e } : { r: 'admin', fp: previous.fp };
    const next = signSignedToken(prefix, { ...claims, renewed: true }, adminSecret);
    const options = cookieOptions(req, cfg);
    revokePriorSessionsAndUnlocks(req, reply, options.secure, [], { replacement: { ...next, user: status.currentUser } });
    setSessionCookie(reply, user ? USER_COOKIE_NAME : ADMIN_COOKIE_NAME, next.token, options, adminSecret);
    reply.header('Cache-Control', 'no-store');
    return { ok: true, status: clientStatus(status) };
  });

  app.get('/api/auth/sessions', { config: { minRole: 'viewer' } }, async (req, reply) => {
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
    if (!auth.authenticated || !auth.currentUser) return reply.code(401).send({ error: '请先登录' });
    reply.header('Cache-Control', 'private, no-store');
    const now = Date.now();
    db.prepare('DELETE FROM user_sessions WHERE expires_at <= ?').run(now);
    const curToken = currentSessionToken(req);
    const curHash = curToken ? sha256Hex(curToken) : null;
    if (curHash) {
      db.prepare('UPDATE user_sessions SET last_seen_at = ? WHERE token_hash = ?').run(now, curHash);
    }
    const uid = auth.currentUser.id;
    const rows = (
      uid === null
        ? db.prepare('SELECT * FROM user_sessions WHERE user_id IS NULL AND expires_at > ? ORDER BY last_seen_at DESC').all(now)
        : db.prepare('SELECT * FROM user_sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen_at DESC').all(uid, now)
    ) as Array<Record<string, unknown>>;
    const sessions: ActiveSessionInfo[] = rows.map((r) => {
      const hash = String(r.token_hash);
      return {
        tokenHash: hash,
        userId: r.user_id == null ? null : toNumber(r.user_id),
        username: String(r.username),
        displayName: String(r.display_name),
        role: String(r.role) as UserRole,
        userAgent: String(r.user_agent ?? ''),
        ip: String(r.ip ?? ''),
        createdAt: toNumber(r.created_at),
        lastSeenAt: toNumber(r.last_seen_at),
        expiresAt: toNumber(r.expires_at),
        isCurrent: curHash !== null && hash === curHash,
      };
    });
    return { sessions };
  });

  app.delete<{ Params: { tokenHash: string } }>(
    '/api/auth/sessions/:tokenHash',
    { config: { minRole: 'viewer' }, schema: SESSION_REVOKE_PARAMS_SCHEMA },
    async (req, reply) => {
      const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
      if (!auth.authenticated || !auth.currentUser) return reply.code(401).send({ error: '请先登录' });
      const targetHash = req.params.tokenHash;
      const uid = auth.currentUser.id;
      const row = db.prepare('SELECT user_id, expires_at FROM user_sessions WHERE token_hash = ?').get(targetHash) as
        | { user_id: number | bigint | null; expires_at: number | bigint }
        | undefined;
      if (!row) return reply.code(404).send({ error: '会话不存在或已失效' });
      const rowUid = row.user_id == null ? null : toNumber(row.user_id);
      if (rowUid !== uid && !isGlobalAdmin(req)) {
        return reply.code(403).send({ error: '无权撤销其他账号的登录会话' });
      }
      withTransaction(db, () => {
        db.prepare(
          `INSERT INTO revoked_sessions (token_hash, expires_at) VALUES (?, ?)
           ON CONFLICT(token_hash) DO UPDATE SET expires_at = excluded.expires_at`,
        ).run(targetHash, toNumber(row.expires_at));
        db.prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(targetHash);
      });
      recordAuditLog(db, {
        actorUserId: uid,
        actorUsername: auth.currentUser.username,
        actorRole: auth.currentUser.role,
        action: 'auth.session_revoke',
        target: targetHash.slice(0, 12),
        ip: extractClientIp(req, cfg),
      });
      return { ok: true };
    },
  );

  app.post('/api/auth/sessions/revoke-others', { config: { minRole: 'viewer' }, bodyLimit: 1024 }, async (req, reply) => {
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
    if (!auth.authenticated || !auth.currentUser) return reply.code(401).send({ error: '请先登录' });
    const curToken = currentSessionToken(req);
    const curHash = curToken ? sha256Hex(curToken) : '';
    const uid = auth.currentUser.id;
    const now = Date.now();
    const others = (
      uid === null
        ? db.prepare('SELECT token_hash, expires_at FROM user_sessions WHERE user_id IS NULL AND token_hash != ? AND expires_at > ?').all(curHash, now)
        : db.prepare('SELECT token_hash, expires_at FROM user_sessions WHERE user_id = ? AND token_hash != ? AND expires_at > ?').all(uid, curHash, now)
    ) as Array<{ token_hash: string; expires_at: number | bigint }>;
    if (others.length > 0) {
      withTransaction(db, () => {
        const ins = db.prepare(
          `INSERT INTO revoked_sessions (token_hash, expires_at) VALUES (?, ?)
           ON CONFLICT(token_hash) DO UPDATE SET expires_at = excluded.expires_at`,
        );
        const del = db.prepare('DELETE FROM user_sessions WHERE token_hash = ?');
        for (const item of others) {
          ins.run(item.token_hash, toNumber(item.expires_at));
          del.run(item.token_hash);
        }
      });
    }
    recordAuditLog(db, {
      actorUserId: uid,
      actorUsername: auth.currentUser.username,
      actorRole: auth.currentUser.role,
      action: 'auth.session_revoke_others',
      ip: extractClientIp(req, cfg),
      detail: { revokedCount: others.length },
    });
    return { ok: true, revokedCount: others.length };
  });

  app.post('/api/auth/logout', { config: { minRole: 'public' }, bodyLimit: 1024 }, async (req, reply) => {
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
    revokePriorSessionsAndUnlocks(req, reply, isSecureRequest(req, cfg), [ADMIN_COOKIE_NAME, USER_COOKIE_NAME], {
      subjectOverride: auth.currentUser?.id ?? null,
      revokeUnlock: auth.authenticated,
    });
    if (auth.authenticated && auth.currentUser) {
      recordAuditLog(db, {
        actorUserId: auth.currentUser.id,
        actorUsername: auth.currentUser.username,
        actorRole: auth.currentUser.role,
        action: 'auth.logout',
        ip: extractClientIp(req, cfg),
      });
    }
    const base = evaluateAdminAuth(req, cfg, db, adminSecret);
    return {
      ok: true,
      status: {
        ...base,
        authenticated: base.authRequired ? false : base.authenticated,
        currentUser: base.authRequired ? null : base.currentUser,
      },
    };
  });

  app.post<{ Body: { newPasscode?: string | null; requireOnLoopback?: boolean; currentPasscode?: string } }>(
    '/api/auth/passcode',
    { config: { minRole: 'admin' }, bodyLimit: 8 * 1024 },
    async (req, reply) => {
      if (cfg.adminPasscodeEnv) {
        return reply.code(400).send({ error: '当前口令由环境变量 LUMINA_ADMIN_PASSCODE 托管，请修改环境变量后重启' });
      }
      const curStatus = evaluateAdminAuth(req, cfg, db, adminSecret);
      if (!curStatus.authenticated || curStatus.currentUser?.role !== 'admin' || curStatus.currentUser.allowedLibraryIds !== null) {
        return reply.code(401).send({ error: '无权修改管理员口令' });
      }

      const body = req.body ?? {};
      if ((body.newPasscode != null && typeof body.newPasscode !== 'string') ||
          (body.currentPasscode != null && typeof body.currentPasscode !== 'string') ||
          (body.requireOnLoopback !== undefined && typeof body.requireOnLoopback !== 'boolean')) {
        return reply.code(400).send({ error: '口令设置参数无效' });
      }
      const storedHash = getSetting(db, 'admin_passcode_hash');
      if (storedHash) {
        const providedCurrent = body.currentPasscode?.trim() ?? '';
        if (!providedCurrent) return reply.code(401).send({ error: '修改或关闭管理员口令需先输入当前口令验证' });
        if (providedCurrent.length > 256) return reply.code(401).send({ error: '当前口令验证失败' });
        const releaseAttempt = passcodeChangeLimiter.reserve(`admin-passcode:${rateLimitAddress(extractClientIp(req, cfg))}`);
        if (!releaseAttempt) return reply.code(429).send({ error: '口令尝试次数过多，请 5 分钟后再试' });
        if (!(await verifySecretAsync(providedCurrent, storedHash))) {
          return reply.code(401).send({ error: '当前口令验证失败' });
        }
        releaseAttempt();
      }

      let newHash: string | null | undefined;
      if (body.newPasscode !== undefined) {
        const cleaned = body.newPasscode === null ? '' : body.newPasscode.trim();
        if (!validatePasscodeLength(cleaned, reply, { tooShort: '管理员口令长度至少为 8 位字符', tooLong: '管理员口令长度不能超过 256 位字符' }, true)) {
          return;
        }
        newHash = cleaned ? await hashSecretAsync(cleaned) : null;
      }

      const freshStatus = evaluateAdminAuth(req, cfg, db, adminSecret);
      if (
        getSetting(db, 'admin_passcode_hash') !== storedHash ||
        !freshStatus.authenticated ||
        freshStatus.currentUser?.role !== 'admin' ||
        freshStatus.currentUser.allowedLibraryIds !== null ||
        freshStatus.currentUser.id !== curStatus.currentUser?.id
      ) {
        return reply.code(409).send({ error: '管理员权限或口令已变化，请重试' });
      }

      const oldFingerprint = computePasscodeFingerprint(cfg, storedHash, adminSecret) ??
        localOwnerFingerprint(cfg, db, adminSecret);
      const nextFingerprint = curStatus.currentUser.id === null && (newHash || (body.requireOnLoopback && newHash === undefined))
        ? computePasscodeFingerprint(cfg, newHash ?? storedHash, adminSecret) : null;
      const replacement = nextFingerprint ? signAdminSessionToken(nextFingerprint, adminSecret) : null;

      // Rotate the policy, credential and session together. Even when the
      // fingerprint is unchanged, a replaced cookie must no longer be usable.
      withTransaction(db, () => {
        if (body.requireOnLoopback !== undefined) {
          setSetting(db, 'admin_require_on_loopback', body.requireOnLoopback ? '1' : '0');
        }
        if (newHash !== undefined || replacement) {
          const token = req.cookies?.[ADMIN_COOKIE_NAME];
          revokeSessionToken(db, token, verifyAdminSessionToken(token, oldFingerprint, db, adminSecret).exp);
        }
        if (newHash !== undefined) {
          setSetting(db, SETUP_PENDING, null);
          setSetting(db, 'local_owner_session_epoch', crypto.randomUUID());
          if (newHash === null) setSetting(db, 'admin_require_on_loopback', '0');
          setSetting(db, 'admin_passcode_hash', newHash);
          db.prepare('DELETE FROM user_sessions WHERE user_id IS NULL').run();
        }
        if (replacement) recordActiveSession(db, req, cfg, replacement.token, adminSummary(db), replacement.exp);
      });
      recordAuditLog(db, {
        actorUserId: curStatus.currentUser.id,
        actorUsername: curStatus.currentUser.username,
        actorRole: curStatus.currentUser.role,
        action: 'auth.passcode',
        ip: extractClientIp(req, cfg),
        detail: { changed: newHash !== undefined, cleared: newHash === null, requireOnLoopback: body.requireOnLoopback },
      });

      const cOpts = cookieOptions(req, cfg);
      const clearedAdminCookie = newHash === null;
      if (clearedAdminCookie) {
        reply.clearCookie(ADMIN_COOKIE_NAME, { path: '/', secure: cOpts.secure });
      } else if (replacement) {
        setSessionCookie(reply, ADMIN_COOKIE_NAME, replacement.token, cOpts, adminSecret);
      }

      const updatedStatus = evaluateAdminAuth(req, cfg, db, adminSecret);
      if (replacement) {
        return { ok: true, status: clientStatus({ ...updatedStatus, authenticated: true, currentUser: curStatus.currentUser ?? adminSummary(db) }) };
      }
      if (clearedAdminCookie && !updatedStatus.isLoopback && !updatedStatus.currentUser) {
        return { ok: true, status: { ...updatedStatus, authenticated: false, currentUser: null } };
      }
      return { ok: true, status: clientStatus(updatedStatus) };
    },
  );

  // Family member account management (admin only)
  const requireAdmin = (req: FastifyRequest, reply: FastifyReply) => {
    const auth = getRequestAuth(req);
    if (!auth?.authenticated || auth.currentUser?.role !== 'admin' || auth.currentUser.allowedLibraryIds !== null) {
      reply.code(403).send({ error: '需要管理员权限' });
      return null;
    }
    return auth;
  };
  const canManageUsersNow = (req: FastifyRequest) => {
    const initial = getRequestAuth(req)?.currentUser;
    const current = evaluateAdminAuth(req, cfg, db, adminSecret);
    return (
      initial?.role === 'admin' &&
      initial.allowedLibraryIds === null &&
      current.authenticated &&
      current.currentUser?.role === 'admin' &&
      current.currentUser.id === initial.id &&
      current.currentUser.allowedLibraryIds === null
    );
  };
  const wouldLockOutAdminConsole = (excludeUserId: number): boolean => {
    if (computePasscodeFingerprint(cfg, getSetting(db, 'admin_passcode_hash'), adminSecret) !== null) return false;
    const otherAdmins = db
      .prepare("SELECT COUNT(*) AS cnt FROM users WHERE id != ? AND is_active = 1 AND role = 'admin' AND allowed_library_ids IS NULL")
      .get(excludeUserId) as { cnt: number | bigint };
    const otherUsers = db
      .prepare('SELECT COUNT(*) AS cnt FROM users WHERE id != ? AND is_active = 1')
      .get(excludeUserId) as { cnt: number | bigint };
    return toNumber(otherAdmins.cnt) === 0 && toNumber(otherUsers.cnt) > 0;
  };

  const ownedAlbumIds = (owner: number) => db.prepare('SELECT id FROM family_albums WHERE owner=? ORDER BY id')
    .all(owner).map(row => Number(row.id));
  app.get('/api/users', { config: { minRole: 'admin' } }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const rows = db.prepare('SELECT * FROM users ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>;
    return { users: rows.map(row => ({ ...mapUserRow(row), ownedAlbumIds: ownedAlbumIds(Number(row.id)) })) };
  });

  app.post<{
    Body: { username?: string; displayName?: string; role?: UserRole; passcode?: string; allowedLibraryIds?: number[] | null };
  }>('/api/users', { config: { minRole: 'admin' }, bodyLimit: 8 * 1024 }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;

    if (typeof req.body?.username !== 'string' || typeof req.body.passcode !== 'string' ||
        (req.body.displayName != null && typeof req.body.displayName !== 'string') ||
        !validLibrarySelection(req.body.allowedLibraryIds)) {
      return reply.code(400).send({ error: '成员账号参数无效' });
    }
    const username = req.body.username.trim();
    const displayName = req.body.displayName?.trim() || username;
    const role = req.body.role ?? 'viewer';
    const passcode = req.body.passcode.trim();

    if (!usernamePattern.test(username) || username.toLowerCase() === 'admin') {
      return reply.code(400).send({ error: '用户名需为 2-32 位字母、数字或 ._ -，且不能为 admin' });
    }
    if (role !== 'admin' && role !== 'member' && role !== 'viewer') {
      return reply.code(400).send({ error: '无效的成员角色' });
    }
    if (!validatePasscodeLength(passcode, reply, { tooShort: '成员登录口令至少需要 8 位字符', tooLong: '成员登录口令长度不能超过 256 位字符' })) {
      return;
    }
    const nameTaken = () => username.toLowerCase() === getSetting(db, 'admin_username')?.toLowerCase() ||
      db.prepare('SELECT 1 FROM users WHERE LOWER(username) = LOWER(?)').get(username);
    if (nameTaken()) {
      return reply.code(409).send({ error: '该用户名已存在' });
    }

    const allowedIds = parseAllowedLibraryIds(req.body?.allowedLibraryIds);
    const allowedJson =
      req.body?.allowedLibraryIds === null || req.body?.allowedLibraryIds === undefined ? null : JSON.stringify(allowedIds ?? []);

    const passcodeHash = await hashSecretAsync(passcode);
    if (!canManageUsersNow(req)) return reply.code(403).send({ error: '管理员权限已变化' });
    if (nameTaken()) {
      return reply.code(409).send({ error: '该用户名已存在' });
    }
    const nowIso = new Date().toISOString();
    const res = db
      .prepare(
        `INSERT INTO users (username, display_name, role, passcode_hash, allowed_library_ids, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(username, displayName, role, passcodeHash, allowedJson, nowIso, nowIso);

    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(toNumber(res.lastInsertRowid)) as Record<string, unknown>;
    const created = mapUserRow(row);
    const actor = getRequestAuth(req)?.currentUser;
    recordAuditLog(db, {
      actorUserId: actor?.id ?? null,
      actorUsername: actor?.username ?? 'admin',
      actorRole: actor?.role ?? 'admin',
      action: 'user.create',
      target: created.username,
      ip: extractClientIp(req, cfg),
      detail: { userId: created.id, role: created.role },
    });
    return reply.code(201).send({ user: created });
  });

  app.patch<{
    Params: { id: string };
    Body: { displayName?: string; role?: UserRole; passcode?: string; allowedLibraryIds?: number[] | null; isActive?: boolean };
  }>('/api/users/:id', { config: { minRole: 'admin' }, bodyLimit: 8 * 1024 }, async (req, reply) => {
    const auth = requireAdmin(req, reply);
    if (!auth) return;
    const id = parsePositiveId(req.params.id);
    if (!id) return reply.code(400).send({ error: '无效的成员 ID' });

    const body = req.body ?? {};
    if ((body.passcode !== undefined && typeof body.passcode !== 'string') ||
        (body.displayName !== undefined && typeof body.displayName !== 'string') ||
        (body.isActive !== undefined && typeof body.isActive !== 'boolean') ||
        !validLibrarySelection(body.allowedLibraryIds)) {
      return reply.code(400).send({ error: '成员账号参数无效' });
    }
    const cleaned = body.passcode?.trim() ?? '';
    if (!validatePasscodeLength(cleaned, reply, { tooShort: '成员口令至少为 8 位字符', tooLong: '成员口令长度不能超过 256 位字符' }, true)) {
      return;
    }
    const newHash = cleaned ? await hashSecretAsync(cleaned) : null;
    if (!canManageUsersNow(req)) return reply.code(403).send({ error: '管理员权限已变化' });

    const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!existing) return reply.code(404).send({ error: '成员账号不存在' });

    if (auth.currentUser?.id === id) {
      if (body.isActive === false) return reply.code(400).send({ error: '不能停用当前正在登录的管理员账号' });
      if (body.role !== undefined && body.role !== 'admin') return reply.code(400).send({ error: '不能将当前登录的管理员账号降级为非管理员' });
      if (body.allowedLibraryIds !== undefined && parseAllowedLibraryIds(body.allowedLibraryIds) !== null) {
        return reply.code(400).send({ error: '不能限制当前登录的管理员账号的图库范围' });
      }
    }

    const nextActive = typeof body.isActive === 'boolean' ? body.isActive : toNumber(existing.is_active) === 1;
    const nextRole = body.role !== undefined ? body.role : (String(existing.role) as UserRole);
    const nextAllowed =
      body.allowedLibraryIds !== undefined ? parseAllowedLibraryIds(body.allowedLibraryIds) : parseAllowedLibraryIds(existing.allowed_library_ids);
    if (isActiveGlobalAdminRow(existing) && (!nextActive || nextRole !== 'admin' || nextAllowed !== null) && wouldLockOutAdminConsole(id)) {
      return reply.code(400).send({ error: '请先设置全局管理员口令或保留至少一个全局管理员账号，以免锁死管理后台' });
    }

    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (body.displayName !== undefined) {
      const clean = body.displayName.trim();
      if (!clean) return reply.code(400).send({ error: '显示名称不能为空' });
      sets.push('display_name = ?');
      params.push(clean);
    }
    if (body.role !== undefined) {
      if (body.role !== 'admin' && body.role !== 'member' && body.role !== 'viewer') {
        return reply.code(400).send({ error: '无效的角色' });
      }
      sets.push('role = ?');
      params.push(body.role);
    }
    if (newHash) {
      sets.push('passcode_hash = ?');
      params.push(newHash);
    }
    if (body.allowedLibraryIds !== undefined) {
      sets.push('allowed_library_ids = ?');
      params.push(body.allowedLibraryIds === null ? null : JSON.stringify(parseAllowedLibraryIds(body.allowedLibraryIds) ?? []));
    }
    if (typeof body.isActive === 'boolean') {
      sets.push('is_active = ?');
      params.push(body.isActive ? 1 : 0);
    }
    const librarySet = (ids: number[] | null) => ids === null ? null : [...new Set(ids)].sort((a, b) => a - b).join(',');
    const changedAccess = nextRole !== existing.role ||
      librarySet(nextAllowed) !== librarySet(parseAllowedLibraryIds(existing.allowed_library_ids));
    const shouldRevokeUserSessions = changedAccess || body.isActive === false || Boolean(newHash);
    if (shouldRevokeUserSessions) {
      sets.push('session_epoch = COALESCE(session_epoch, 0) + 1');
    }

    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(new Date().toISOString(), id);
      withTransaction(db, () => {
        db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        if (shouldRevokeUserSessions) revokeUserFolderUnlocks(db, id);
      });
    }

    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown>;
    const updated = mapUserRow(row);
    if (shouldRevokeUserSessions) {
      try { db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(id); } catch { debugFallback('auth.expireSessions'); }
    }
    recordAuditLog(db, {
      actorUserId: auth.currentUser?.id ?? null,
      actorUsername: auth.currentUser?.username ?? 'admin',
      actorRole: auth.currentUser?.role ?? 'admin',
      action: 'user.update',
      target: updated.username,
      ip: extractClientIp(req, cfg),
      detail: { userId: updated.id, role: updated.role, isActive: updated.isActive, revokedSessions: shouldRevokeUserSessions },
    });
    return { user: updated };
  });

  app.delete<{ Params: { id: string }; Querystring: { transferAlbums?: string } }>('/api/users/:id', { config: { minRole: 'admin' } }, async (req, reply) => {
    const auth = requireAdmin(req, reply);
    if (!auth) return;
    const id = parsePositiveId(req.params.id);
    if (!id) return reply.code(400).send({ error: '无效的成员 ID' });
    if (auth.currentUser?.id === id) return reply.code(400).send({ error: '不能删除当前正在登录的管理员账号' });
    const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (existing && isActiveGlobalAdminRow(existing) && wouldLockOutAdminConsole(id)) {
      return reply.code(400).send({ error: '请先设置全局管理员口令或保留至少一个全局管理员账号，以免锁死管理后台' });
    }
    const albums = ownedAlbumIds(id);
    if ((req.query.transferAlbums ?? '') !== albums.join(',')) {
      return reply.code(409).send({ error: '请刷新成员列表，确认接管家庭相册后再删除，或选择停用成员' });
    }
    withTransaction(db, () => {
      if (albums.length) {
        const owner = auth.currentUser?.id ?? 0;
        // An owner must not also be listed as a guest. Promote before removing the guest role.
        db.prepare('UPDATE family_albums SET owner=? WHERE owner=?').run(owner, id);
        const owned = 'SELECT value FROM json_each(?)';
        if (owner === 0) db.prepare('DELETE FROM family_admin_roles WHERE album IN (' + owned + ')').run(JSON.stringify(albums));
        else db.prepare('DELETE FROM family_roles WHERE user_id=? AND album IN (' + owned + ')').run(owner, JSON.stringify(albums));
      }
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      try { db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(id); } catch { debugFallback('auth.removeSessions'); }
    });
    recordAuditLog(db, {
      actorUserId: auth.currentUser?.id ?? null,
      actorUsername: auth.currentUser?.username ?? 'admin',
      actorRole: auth.currentUser?.role ?? 'admin',
      action: 'user.delete',
      target: existing ? String(existing.username) : String(id),
      ip: extractClientIp(req, cfg),
      detail: { userId: id },
    });
    return { ok: true };
  });
}
