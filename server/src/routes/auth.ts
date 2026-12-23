import crypto from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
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
  trustedProxyPeer,
  extractClientIp,
  rateLimitAddress,
  getOrCreateHmacSecret,
  hashSecretAsync,
  isLoopbackAddress,
  safeCompareHex,
  signTokenHmac,
  SlidingWindowRateLimiter,
  verifySecretAsync,
} from '../services/cryptoAuth.js';
import type { AuthStatusResponse, FamilyUser, UserRole } from '../types.js';

const ADMIN_COOKIE_NAME = 'lumina_admin_session';
const USER_COOKIE_NAME = 'lumina_user_session';
const SESSION_TTL_SEC = 30 * 24 * 3600;
const SESSION_TTL_MS = SESSION_TTL_SEC * 1000;
// Use the same scrypt work for a missing account to reduce username timing leaks.
const DUMMY_PASSCODE_HASH = `${'0'.repeat(32)}:${'0'.repeat(64)}`;

export function adminSummary(db: DatabaseSync): SessionUser {
  const username = getSetting(db, 'admin_username');
  return { id: null, username: username ?? 'admin', displayName: username ?? '管理员', role: 'admin', allowedLibraryIds: null };
}

// Keep the internal null owner for cookies, folder locks and shares. Mobile clients
// identify a named owner by the same reserved ID used by the mobile library.
function clientStatus(status: AuthStatusResponse): AuthStatusResponse {
  if (status.currentUser?.id !== null || !status.usernameRequired) return status;
  return { ...status, currentUser: { ...status.currentUser, id: 0 } };
}

type SessionUser = NonNullable<AuthStatusResponse['currentUser']>;

function toSessionUser(user: FamilyUser): SessionUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    allowedLibraryIds: user.allowedLibraryIds,
  };
}

const requestAuthMap = new WeakMap<FastifyRequest, AuthStatusResponse>();
const ownerCredentials = new WeakMap<AppConfig, string>();

interface AuthPreparedStatements {
  getSetting?: StatementSync;
  activeUsersCount?: StatementSync;
  userById?: StatementSync;
  isRevoked?: StatementSync;
}

const authStmtCache = new WeakMap<DatabaseSync, AuthPreparedStatements>();

function getAuthStmts(db: DatabaseSync): AuthPreparedStatements {
  let entry = authStmtCache.get(db);
  if (!entry) {
    entry = {};
    authStmtCache.set(db, entry);
  }
  return entry;
}

export function initializeOwnerCredential(cfg: AppConfig): void {
  trayCodes.delete(cfg);
  ownerCredentials.set(cfg, getOrCreateHmacSecret(cfg, '.owner-access', true));
}

function localOwnerFingerprint(cfg: AppConfig, db: DatabaseSync, secret: string): string | null {
  const owner = ownerCredentials.get(cfg);
  if (!owner) return null;
  const epoch = getSetting(db, 'local_owner_session_epoch') ?? '';
  return signTokenHmac('local-owner:' + owner + ':' + epoch, secret);
}

function setSessionCookie(reply: FastifyReply, name: string, token: string, options: ReturnType<typeof cookieOptions>, secret: string): void {
  reply.header('Cache-Control', 'private, no-store');
  reply.header('x-lumina-session-proof', signTokenHmac('browser-origin:' + token, secret));
  reply.setCookie(name, token, options);
}

// Browser cookies are host-wide. Only the gallery origin receives the independent
// proof in the login response. Native media requests use a MAC for one GET URL.
const unprovedCookies = new WeakMap<FastifyRequest, Set<string>>();

export function enforceSessionProof(req: FastifyRequest, secret: string): void {
  unprovedCookies.set(req, new Set());
  for (const name of [USER_COOKIE_NAME, ADMIN_COOKIE_NAME]) {
    const cookie = req.cookies[name];
    if (!cookie) continue;
    const key = signTokenHmac('browser-origin:' + cookie, secret);
    const header = req.headers['x-lumina-session-proof'] ?? req.headers.authorization?.match(/^Lumina ([a-f0-9]{64})$/)?.[1];
    if (typeof header === 'string' && safeCompareHex(header, key)) continue;
    if (req.method === 'GET' || req.method === 'HEAD') {
      const url = new URL(req.url, 'http://localhost');
      const proof = url.searchParams.get('lumina_sig');
      if (proof && req.url.split('?', 1)[0] === url.pathname) {
        url.searchParams.delete('lumina_sig');
        const target = url.pathname + '?' + url.searchParams.toString();
        if (safeCompareHex(proof, signTokenHmac('GET ' + target, key))) continue;
      }
    }
    unprovedCookies.get(req)?.add(name);
    delete req.cookies[name];
  }
}

const sha256Hex = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const hashPasscodePrefix = (hash: string) => sha256Hex(hash).slice(0, 16);
const isMissingTableError = (err: unknown) => (err instanceof Error ? err.message : String(err)).includes('no such table');

function isTokenRevoked(db: DatabaseSync, token: string): boolean {
  try {
    const stmts = getAuthStmts(db);
    stmts.isRevoked ??= db.prepare('SELECT expires_at FROM revoked_sessions WHERE token_hash = ?');
    const row = stmts.isRevoked.get(sha256Hex(token)) as { expires_at: number | bigint } | undefined;
    return row ? toNumber(row.expires_at) > Date.now() : false;
  } catch (err) {
    if (isMissingTableError(err)) return false;
    return true; // Fail closed on operational SQLite errors
  }
}

function revokeSessionToken(db: DatabaseSync, token: string | undefined, expiresAtMs: number | undefined): void {
  if (!token || expiresAtMs === undefined || expiresAtMs <= Date.now()) return;
  try {
    db.prepare(
      `INSERT INTO revoked_sessions (token_hash, expires_at) VALUES (?, ?)
       ON CONFLICT(token_hash) DO UPDATE SET expires_at = excluded.expires_at`,
    ).run(sha256Hex(token), expiresAtMs);
    db.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').run(Date.now());
  } catch {
    // ignore if table not initialized in synthetic tests
  }
}

export function requestProtocol(req: FastifyRequest, cfg: AppConfig): 'http' | 'https' | null {
  const raw = req.headers['x-forwarded-proto'];
  if (raw && trustedProxyPeer(cfg, req.raw.socket.remoteAddress)) {
    const values = (Array.isArray(raw) ? raw.join(',') : raw).split(',').map((v) => v.trim().toLowerCase());
    if (values.length === 0 || values.some((v) => v !== values[0]) || (values[0] !== 'http' && values[0] !== 'https')) {
      return null;
    }
    return values[0] as 'http' | 'https';
  }
  return 'encrypted' in req.raw.socket && req.raw.socket.encrypted ? 'https' : 'http';
}

export function isSecureRequest(req: FastifyRequest, cfg: AppConfig): boolean {
  return ('encrypted' in req.raw.socket && Boolean(req.raw.socket.encrypted)) || requestProtocol(req, cfg) === 'https';
}

function cookieOptions(req: FastifyRequest, cfg: AppConfig) {
  return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: isSecureRequest(req, cfg), maxAge: SESSION_TTL_SEC };
}

export function setRequestAuth(req: FastifyRequest, auth: AuthStatusResponse): void {
  requestAuthMap.set(req, auth);
}

export function getRequestAuth(req: FastifyRequest): AuthStatusResponse | null {
  return requestAuthMap.get(req) ?? null;
}

export function getAllowedLibraryIds(req: FastifyRequest): number[] | null {
  const allowed = getRequestAuth(req)?.currentUser?.allowedLibraryIds;
  return Array.isArray(allowed) ? allowed : null;
}

export function isLibraryAllowed(req: FastifyRequest, libraryId: number): boolean {
  const allowed = getAllowedLibraryIds(req);
  return allowed === null ? true : allowed.includes(libraryId);
}

export function isGlobalAdmin(req: FastifyRequest): boolean {
  const auth = getRequestAuth(req);
  return Boolean(auth?.authenticated) && auth?.currentUser?.role === 'admin' && getAllowedLibraryIds(req) === null;
}

export function requireGlobalAdmin(req: FastifyRequest, reply: FastifyReply, errorMsg: string): boolean {
  if (isGlobalAdmin(req)) return true;
  reply.code(403).send({ error: errorMsg });
  return false;
}

function getSetting(db: DatabaseSync, key: string): string | null {
  const stmts = getAuthStmts(db);
  stmts.getSetting ??= db.prepare('SELECT value FROM app_settings WHERE key = ?');
  const row = stmts.getSetting.get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

function setSetting(db: DatabaseSync, key: string, value: string | null): void {
  if (value === null) {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
    return;
  }
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, new Date().toISOString());
}

const SETUP_PENDING = 'admin_setup_pending';
const usernamePattern = /^[a-zA-Z0-9._-]{2,32}$/;

function setupPending(db: DatabaseSync): boolean {
  if (getSetting(db, SETUP_PENDING) !== '1' || getSetting(db, 'admin_username') ||
      getSetting(db, 'admin_passcode_hash') || getSetting(db, 'local_owner_session_epoch')) return false;
  // AUTOINCREMENT records past use even if all members or libraries were later removed.
  return !db.prepare("SELECT 1 FROM sqlite_sequence WHERE name IN ('users', 'libraries') AND seq > 0").get();
}

const setupNetworks = new BlockList();
setupNetworks.addSubnet('10.0.0.0', 8);
setupNetworks.addSubnet('172.16.0.0', 12);
setupNetworks.addSubnet('192.168.0.0', 16);
setupNetworks.addSubnet('100.64.0.0', 10);
setupNetworks.addSubnet('fc00::', 7, 'ipv6');

// Only the desktop supervisor can request a code, through the private IPC channel.
// Keep the permanent local-owner credential out of the clipboard and IPC.
const trayCodes = new WeakMap<AppConfig, { digest: string; until: number; epoch: string | null }>();

export function trayLoginAvailable(cfg: AppConfig, db: DatabaseSync): boolean {
  return ownerCredentials.has(cfg) && !cfg.adminPasscodeEnv && !getSetting(db, 'admin_passcode_hash') && !setupPending(db);
}

export function issueTrayLoginCode(cfg: AppConfig, db: DatabaseSync, now = Date.now()): string | null {
  trayCodes.delete(cfg);
  if (!trayLoginAvailable(cfg, db)) return null;
  const code = 'lumina-' + crypto.randomBytes(24).toString('hex');
  trayCodes.set(cfg, { digest: sha256Hex(code), until: now + 60_000, epoch: getSetting(db, 'local_owner_session_epoch') });
  return code;
}

function consumeTrayLoginCode(cfg: AppConfig, db: DatabaseSync, input: string): boolean {
  const challenge = trayCodes.get(cfg);
  if (!challenge || !safeCompareHex(challenge.digest, sha256Hex(input))) return false;
  trayCodes.delete(cfg);
  return challenge.until > Date.now() && challenge.epoch === getSetting(db, 'local_owner_session_epoch')
    && trayLoginAvailable(cfg, db);
}

function allowSetup(req: FastifyRequest, cfg: AppConfig, local: boolean): boolean {
  if (local) return true;
  if (!isSecureRequest(req, cfg)) return false;
  const inNetwork = (address: string) => isIP(address) !== 0 && (isLoopbackAddress(address) || setupNetworks.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4'));
  const peer = req.raw.socket.remoteAddress ?? '';
  if (!cfg.trustProxy) return inNetwork(peer);
  if (!trustedProxyPeer(cfg, peer)) return false;
  // A proxy's own address cannot establish that the browser is on the LAN.
  if (!isLoopbackAddress(peer) && !inNetwork(peer)) return false;
  const sources = ['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip'].filter(key => req.headers[key] !== undefined);
  if (!sources.length || (cfg.proxyIpHeader && !sources.includes(cfg.proxyIpHeader))) return false;
  try { extractClientIp(req, cfg); } catch { return false; }
  return sources.every(key => {
    const value = req.headers[key];
    return typeof value === 'string' && (key === 'x-forwarded-for' || !value.includes(',')) &&
      value.split(',').every(ip => inNetwork(ip.trim()));
  });
}

export async function configureAdminCredential(cfg: AppConfig, db: DatabaseSync): Promise<AppConfig> {
  const mode = 'admin_passcode_mode';
  if (cfg.storeAdminPasscode) {
    if (!cfg.adminPasscodeEnv || cfg.adminPasscodeEnv.length < 4) {
      throw new Error('转为数据库口令时，请通过 LUMINA_ADMIN_PASSCODE 提供至少 4 位的新口令');
    }
    const hash = await hashSecretAsync(cfg.adminPasscodeEnv);
    withTransaction(db, () => {
      setSetting(db, 'admin_passcode_hash', hash);
      setSetting(db, SETUP_PENDING, null);
      setSetting(db, 'admin_require_on_loopback', '1');
      setSetting(db, mode, null);
    });
    return { ...cfg, adminPasscodeEnv: null, storeAdminPasscode: false };
  }
  if (cfg.adminPasscodeEnv) {
    setSetting(db, SETUP_PENDING, null);
    if (getSetting(db, mode) !== 'environment') setSetting(db, mode, 'environment');
  } else if (getSetting(db, mode) === 'environment') {
    throw new Error('此图库由环境变量管理管理员口令，缺少 LUMINA_ADMIN_PASSCODE，服务未启动');
  }
  return cfg;
}

function computePasscodeFingerprint(cfg: AppConfig, storedHash: string | null, adminSecret: string): string | null {
  if (cfg.adminPasscodeEnv) return signTokenHmac(`admin-credential:env:${cfg.adminPasscodeEnv}`, adminSecret);
  return storedHash ? sha256Hex(`db:${storedHash}`) : null;
}

function validLibrarySelection(value: unknown): boolean {
  return value == null || (Array.isArray(value) && value.every(id => Number.isSafeInteger(id) && id > 0));
}

export function parseAllowedLibraryIds(raw: unknown): number[] | null {
  if (raw === null || raw === undefined || raw === '') return null;
  let arr: unknown = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  return arr.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0);
}

function mapUserRow(row: Record<string, unknown>): FamilyUser {
  return {
    id: toNumber(row.id),
    username: String(row.username),
    displayName: String(row.display_name),
    role: String(row.role) as UserRole,
    allowedLibraryIds: parseAllowedLibraryIds(row.allowed_library_ids),
    isActive: toNumber(row.is_active) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function isActiveGlobalAdminRow(row: Record<string, unknown>): boolean {
  return (
    toNumber(row.is_active) === 1 &&
    String(row.role) === 'admin' &&
    parseAllowedLibraryIds(row.allowed_library_ids) === null
  );
}

function signSignedToken(prefix: string, payloadObj: Record<string, unknown>, adminSecret: string) {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({ ...payloadObj, exp, jti: crypto.randomBytes(8).toString('hex') }),
    'utf8',
  ).toString('base64url');
  return { token: `${payload}.${signTokenHmac(`${prefix}:${payload}`, adminSecret)}`, exp };
}

function verifySignedToken<T extends { exp?: number }>(
  cookieVal: string | undefined,
  prefix: string,
  db: DatabaseSync,
  adminSecret: string,
): T | null {
  if (!cookieVal || isTokenRevoked(db, cookieVal)) return null;
  const dotIdx = cookieVal.indexOf('.');
  if (dotIdx <= 0) return null;
  const payload = cookieVal.slice(0, dotIdx);
  const sig = cookieVal.slice(dotIdx + 1);
  if (!safeCompareHex(sig, signTokenHmac(`${prefix}:${payload}`, adminSecret))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as T;
    return typeof parsed.exp === 'number' && parsed.exp > Date.now() ? parsed : null;
  } catch {
    return null;
  }
}

const signAdminSessionToken = (fp: string, adminSecret: string) =>
  signSignedToken('admin-v2', { r: 'admin', fp }, adminSecret);

function verifyAdminSessionToken(
  cookieVal: string | undefined,
  fingerprint: string | null,
  db: DatabaseSync,
  adminSecret: string,
): { valid: boolean; exp?: number } {
  if (!fingerprint) return { valid: false };
  const parsed = verifySignedToken<{ r?: string; fp?: string; exp?: number }>(cookieVal, 'admin-v2', db, adminSecret);
  if (!parsed || parsed.r !== 'admin' || !parsed.fp || !safeCompareHex(parsed.fp, fingerprint)) {
    return { valid: false };
  }
  return { valid: true, exp: parsed.exp };
}

const signUserSessionToken = (userId: number, passcodeHash: string, sessionEpoch: number, adminSecret: string) =>
  signSignedToken('user', { uid: userId, h: hashPasscodePrefix(passcodeHash), e: sessionEpoch }, adminSecret).token;

function verifyUserSessionToken(
  cookieVal: string | undefined,
  db: DatabaseSync,
  adminSecret: string,
): { user: FamilyUser; exp: number } | null {
  const parsed = verifySignedToken<{ uid?: number; h?: string; e?: number; exp?: number }>(cookieVal, 'user', db, adminSecret);
  if (!parsed?.uid || !parsed.h || typeof parsed.exp !== 'number') return null;

  const stmts = getAuthStmts(db);
  stmts.userById ??= db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1');
  const row = stmts.userById.get(parsed.uid) as Record<string, unknown> | undefined;
  if (!row || !safeCompareHex(parsed.h, hashPasscodePrefix(String(row.passcode_hash)))) return null;
  if ((parsed.e ?? 0) !== toNumber(row.session_epoch)) return null;
  return { user: mapUserRow(row), exp: parsed.exp };
}

export function evaluateAdminAuth(
  req: FastifyRequest,
  cfg: AppConfig,
  db: DatabaseSync,
  adminSecret: string,
  onExpiry?: (exp: number) => void,
): AuthStatusResponse {
  const storedHash = getSetting(db, 'admin_passcode_hash');
  const envManaged = Boolean(cfg.adminPasscodeEnv);
  const requireOnLoopback = envManaged || getSetting(db, 'admin_require_on_loopback') === '1';
  const fingerprint = computePasscodeFingerprint(cfg, storedHash, adminSecret);
  const hasPasscode = fingerprint !== null;
  const directHost = req.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const proxied = Object.keys(req.headers).some(
    (k) => k === 'forwarded' || k.startsWith('x-forwarded-') || k.startsWith('cf-') || k === 'x-real-ip',
  );
  const isLoopback = isLoopbackAddress(req.raw.socket.remoteAddress) && isLoopbackAddress(directHost) && !proxied;

  let hasUsers = false;
  try {
    const stmts = getAuthStmts(db);
    stmts.activeUsersCount ??= db.prepare('SELECT COUNT(*) AS cnt FROM users WHERE is_active = 1');
    hasUsers = toNumber((stmts.activeUsersCount.get() as { cnt: number | bigint }).cnt) > 0;
  } catch (err) {
    if (!isMissingTableError(err)) {
      throw Object.assign(new Error('暂时无法验证账号权限状态，请稍后重试', { cause: err }), { statusCode: 503 });
    }
  }

  const usernameRequired = hasPasscode && Boolean(getSetting(db, 'admin_username'));
  const baseFlags = { hasPasscode, hasUsers, isLoopback, requireOnLoopback, envManaged, usernameRequired };

  const matchedUser = verifyUserSessionToken(req.cookies?.[USER_COOKIE_NAME], db, adminSecret);
  if (matchedUser) {
    onExpiry?.(matchedUser.exp);
    return { ...baseFlags, authRequired: hasPasscode || hasUsers, authenticated: true, currentUser: toSessionUser(matchedUser.user) };
  }

  const owner = ownerCredentials.get(cfg);
  const ownerHeader = req.headers['x-lumina-local-owner'];
  if (isLoopback && !requireOnLoopback && owner && typeof ownerHeader === 'string' && safeCompareHex(owner, ownerHeader)) {
    return { ...baseFlags, authRequired: true, authenticated: true, currentUser: adminSummary(db) };
  }

  const adminSession = verifyAdminSessionToken(
    req.cookies?.[ADMIN_COOKIE_NAME],
    fingerprint ?? (isLoopback ? localOwnerFingerprint(cfg, db, adminSecret) : null),
    db,
    adminSecret,
  );
  if (adminSession.exp !== undefined) onExpiry?.(adminSession.exp);

  return {
    ...baseFlags,
    authRequired: true,
    authenticated: adminSession.valid,
    currentUser: adminSession.valid ? adminSummary(db) : null,
  };
}

function validatePasscodeLength(
  passcode: string,
  reply: FastifyReply,
  msgs: { tooShort: string; tooLong: string },
  allowEmpty = false,
): boolean {
  if ((!allowEmpty || passcode.length > 0) && passcode.length < 8) {
    reply.code(400).send({ error: msgs.tooShort });
    return false;
  }
  if (passcode.length > 256) {
    reply.code(400).send({ error: msgs.tooLong });
    return false;
  }
  return true;
}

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

  const revokePriorSessionsAndUnlocks = (
    req: FastifyRequest,
    reply: FastifyReply,
    secure: boolean,
    clearCookieNames: Array<typeof ADMIN_COOKIE_NAME | typeof USER_COOKIE_NAME>,
    opts?: { fingerprint?: string | null; subjectOverride?: number | null; revokeUnlock?: boolean },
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
          revokeFolderUnlocks(db, subject);
        }
      }
    }
    revokeSessionToken(db, prevAdminToken, prevAdminSession.exp);
    revokeSessionToken(db, prevUserToken, prevUserSession?.exp);
    for (const name of clearCookieNames) {
      if (req.cookies?.[name] || unprovedCookies.get(req)?.has(name) || clearCookieNames.length === 2) reply.clearCookie(name, { path: '/', secure });
    }
    if (req.cookies?.[FOLDER_UNLOCK_COOKIE_NAME] || clearCookieNames.length === 2) {
      if (clearCookieNames.length === 2) reply.clearCookie(FOLDER_UNLOCK_COOKIE_NAME, { path: '/', secure });
      else writeFolderUnlockCookie(reply, secure, null);
    }
  };

  app.get('/api/auth/status', async req => {
    const status = clientStatus(evaluateAdminAuth(req, cfg, db, adminSecret));
    const setupRequired = !cfg.adminPasscodeEnv && setupPending(db);
    return { ...status, setupRequired, setupAllowed: setupRequired && allowSetup(req, cfg, status.isLoopback) };
  });

  app.post<{ Body: { username?: string; passcode?: string } }>(
    '/api/auth/setup', { bodyLimit: 8 * 1024 }, async (req, reply) => {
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
      const saved = withTransaction(db, () => {
        if (!setupPending(db)) return false;
        setSetting(db, 'admin_username', username);
        setSetting(db, SETUP_PENDING, null);
        setSetting(db, 'admin_passcode_hash', hash);
        setSetting(db, 'admin_require_on_loopback', '1');
        setSetting(db, 'local_owner_session_epoch', crypto.randomUUID());
        return true;
      });
      if (!saved) return conflict();
      release();
      const opts = cookieOptions(req, cfg);
      const fp = computePasscodeFingerprint(cfg, hash, adminSecret)!;
      revokePriorSessionsAndUnlocks(req, reply, opts.secure, [USER_COOKIE_NAME]);
      setSessionCookie(reply, ADMIN_COOKIE_NAME, signAdminSessionToken(fp, adminSecret).token, opts, adminSecret);
      return { ok: true, status: clientStatus({ ...evaluateAdminAuth(req, cfg, db, adminSecret), authenticated: true, currentUser: adminSummary(db) }) };
    },
  );

  app.post<{ Body: { username?: string; passcode?: string } }>(
    '/api/auth/login',
    { bodyLimit: 8 * 1024 },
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
        releaseIpAttempt();
        return reply.code(401).send({ error: '用户名或访问口令不正确' });
      }

      const memberLogin = (!rawUsername && requireName) || (!!rawUsername && rawUsername.toLowerCase() !== (adminName ?? 'admin').toLowerCase());
      const userRow = memberLogin ? db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) AND is_active = 1')
        .get(rawUsername) : undefined;
      // Unknown names share the address budget and never consume real account slots.
      const accountKey = !memberLogin ? 'admin' : userRow ? 'user-' + String(userRow.id) : 'unknown';
      const releaseLoginAttempt = loginLimiter.reserve(`login:${accountKey}:${clientIp}`);
      if (!releaseLoginAttempt) {
        releaseIpAttempt();
        return reply.code(429).send({ error: '口令尝试次数过多，请 5 分钟后再试' });
      }

      const releaseAccountAttempt = accountKey === 'unknown' ? () => {} : accountLimiter.reserve(accountKey, true);
      if (!releaseAccountAttempt) {
        releaseLoginAttempt();
        releaseIpAttempt();
        return reply.code(429).send({ error: '口令尝试次数过多，请 5 分钟后再试' });
      }
      const input = req.body?.passcode?.trim() ?? '';
      if (input.length > 256) return reply.code(401).send({ error: '访问口令不正确' });
      const cOpts = cookieOptions(req, cfg);

      if (memberLogin) {
        const validUser = await verifySecretAsync(input, userRow ? String(userRow.passcode_hash) : DUMMY_PASSCODE_HASH);
        const currentUser = userRow && db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(toNumber(userRow.id));
        if (!validUser || !currentUser || currentUser.passcode_hash !== userRow?.passcode_hash) {
          return reply.code(401).send({ error: '用户名或访问口令不正确' });
        }

        releaseAccountAttempt();
        releaseLoginAttempt();
        releaseIpAttempt();
        const mapped = mapUserRow(currentUser);
        const token = signUserSessionToken(mapped.id, String(currentUser.passcode_hash), toNumber(currentUser.session_epoch), adminSecret);
        revokePriorSessionsAndUnlocks(req, reply, cOpts.secure, [ADMIN_COOKIE_NAME]);
        setSessionCookie(reply, USER_COOKIE_NAME, token, cOpts, adminSecret);
        return { ok: true, status: { ...evaluateAdminAuth(req, cfg, db, adminSecret), authenticated: true, currentUser: toSessionUser(mapped) } };
      }

      const storedHash = getSetting(db, 'admin_passcode_hash');
      const fingerprint = computePasscodeFingerprint(cfg, storedHash, adminSecret);
      const owner = ownerCredentials.get(cfg);
      const ownerLogin = !fingerprint && owner && evaluateAdminAuth(req, cfg, db, adminSecret).isLoopback;
      const sessionFingerprint = fingerprint ?? (ownerLogin ? localOwnerFingerprint(cfg, db, adminSecret) : null);
      if (!sessionFingerprint) {
        return reply.code(400).send({ error: '请在相册主机上设置管理员口令，或使用成员账号登录' });
      }

      let valid = false;
      if (ownerLogin && owner) valid = safeCompareHex(owner, input) || consumeTrayLoginCode(cfg, db, input);
      else if (cfg.adminPasscodeEnv) valid = safeCompareHex(sha256Hex(input), sha256Hex(cfg.adminPasscodeEnv));
      else if (storedHash) valid = await verifySecretAsync(input, storedHash);

      if (!valid || fingerprint !== computePasscodeFingerprint(cfg, getSetting(db, 'admin_passcode_hash'), adminSecret)) {
        return reply.code(401).send({ error: requireName ? '用户名或访问口令不正确' : '管理员访问口令不正确' });
      }

      releaseAccountAttempt();
      releaseLoginAttempt();
      releaseIpAttempt();
      const { token: adminToken } = signAdminSessionToken(sessionFingerprint, adminSecret);
      revokePriorSessionsAndUnlocks(req, reply, cOpts.secure, [USER_COOKIE_NAME], { fingerprint: sessionFingerprint });
      setSessionCookie(reply, ADMIN_COOKIE_NAME, adminToken, cOpts, adminSecret);
      return { ok: true, status: clientStatus({ ...evaluateAdminAuth(req, cfg, db, adminSecret), authenticated: true, currentUser: adminSummary(db) }) };
    },
  );

  // Only a current, proof-bound login can rotate once, in its last day.
  // Re-evaluate synchronously with rotation so logout and permission changes win.
  app.post('/api/auth/renew', { bodyLimit: 1024 }, async (req, reply) => {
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
    revokePriorSessionsAndUnlocks(req, reply, options.secure, []);
    setSessionCookie(reply, user ? USER_COOKIE_NAME : ADMIN_COOKIE_NAME, next.token, options, adminSecret);
    reply.header('Cache-Control', 'no-store');
    return { ok: true, status: clientStatus(status) };
  });

  app.post('/api/auth/logout', { bodyLimit: 1024 }, async (req, reply) => {
    const auth = evaluateAdminAuth(req, cfg, db, adminSecret);
    revokePriorSessionsAndUnlocks(req, reply, isSecureRequest(req, cfg), [ADMIN_COOKIE_NAME, USER_COOKIE_NAME], {
      subjectOverride: auth.currentUser?.id ?? null,
      revokeUnlock: auth.authenticated,
    });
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
    { bodyLimit: 8 * 1024 },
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

      if (body.requireOnLoopback !== undefined) {
        setSetting(db, 'admin_require_on_loopback', body.requireOnLoopback ? '1' : '0');
      }

      const cOpts = cookieOptions(req, cfg);
      let issuedAdminCookie = false;
      let clearedAdminCookie = false;

      if (newHash !== undefined) {
        setSetting(db, SETUP_PENDING, null);
        setSetting(db, 'local_owner_session_epoch', crypto.randomUUID());
        if (newHash === null) {
          const token = req.cookies?.[ADMIN_COOKIE_NAME];
          const fp = computePasscodeFingerprint(cfg, storedHash, adminSecret);
          revokeSessionToken(db, token, verifyAdminSessionToken(token, fp, db, adminSecret).exp);
          setSetting(db, 'admin_passcode_hash', null);
          setSetting(db, 'admin_require_on_loopback', '0');
          reply.clearCookie(ADMIN_COOKIE_NAME, { path: '/', secure: cOpts.secure });
          clearedAdminCookie = true;
        } else {
          setSetting(db, 'admin_passcode_hash', newHash);
          if (curStatus.currentUser?.id === null) {
            const fp = computePasscodeFingerprint(cfg, newHash, adminSecret)!;
            setSessionCookie(reply, ADMIN_COOKIE_NAME, signAdminSessionToken(fp, adminSecret).token, cOpts, adminSecret);
            issuedAdminCookie = true;
          }
        }
      } else if (body.requireOnLoopback === true && storedHash && curStatus.currentUser?.id === null) {
        const fp = computePasscodeFingerprint(cfg, storedHash, adminSecret);
        if (fp) {
          setSessionCookie(reply, ADMIN_COOKIE_NAME, signAdminSessionToken(fp, adminSecret).token, cOpts, adminSecret);
          issuedAdminCookie = true;
        }
      }

      const updatedStatus = evaluateAdminAuth(req, cfg, db, adminSecret);
      if (issuedAdminCookie) {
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
  app.get('/api/users', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const rows = db.prepare('SELECT * FROM users ORDER BY created_at ASC, id ASC').all() as Array<Record<string, unknown>>;
    return { users: rows.map(row => ({ ...mapUserRow(row), ownedAlbumIds: ownedAlbumIds(Number(row.id)) })) };
  });

  app.post<{
    Body: { username?: string; displayName?: string; role?: UserRole; passcode?: string; allowedLibraryIds?: number[] | null };
  }>('/api/users', { bodyLimit: 8 * 1024 }, async (req, reply) => {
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
    return reply.code(201).send({ user: mapUserRow(row) });
  });

  app.patch<{
    Params: { id: string };
    Body: { displayName?: string; role?: UserRole; passcode?: string; allowedLibraryIds?: number[] | null; isActive?: boolean };
  }>('/api/users/:id', { bodyLimit: 8 * 1024 }, async (req, reply) => {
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
    return { user: mapUserRow(row) };
  });

  app.delete<{ Params: { id: string }; Querystring: { transferAlbums?: string } }>('/api/users/:id', async (req, reply) => {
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
    });
    return { ok: true };
  });
}
