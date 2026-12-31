import crypto from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { AppConfig } from '../config.js';
import { toNumber, withTransaction } from '../db/connection.js';
import { personalTagOwner } from '../db/queryFilters.js';
import {
  trustedProxyPeer,
  extractClientIp,
  getOrCreateHmacSecret,
  hashSecretAsync,
  isLoopbackAddress,
  safeCompareHex,
  signTokenHmac,
} from '../services/cryptoAuth.js';
import type { AuthStatusResponse, FamilyUser, UserRole } from '../types.js';

export const ADMIN_COOKIE_NAME = 'lumina_admin_session';
export const USER_COOKIE_NAME = 'lumina_user_session';
const SESSION_TTL_SEC = 30 * 24 * 3600;
const SESSION_TTL_MS = SESSION_TTL_SEC * 1000;
// Use the same scrypt work for a missing account to reduce username timing leaks.
export const DUMMY_PASSCODE_HASH = `${'0'.repeat(32)}:${'0'.repeat(64)}`;

export function adminSummary(db: DatabaseSync): SessionUser {
  const username = getSetting(db, 'admin_username');
  return { id: null, username: username ?? 'admin', displayName: username ?? '管理员', role: 'admin', allowedLibraryIds: null };
}

// Keep the internal null owner for cookies, folder locks and shares. Mobile clients
// identify a named owner by the same reserved ID used by the mobile library.
export function clientStatus(status: AuthStatusResponse): AuthStatusResponse {
  if (status.currentUser?.id !== null || !status.usernameRequired) return status;
  return { ...status, currentUser: { ...status.currentUser, id: 0 } };
}

type SessionUser = NonNullable<AuthStatusResponse['currentUser']>;

export function toSessionUser(user: FamilyUser): SessionUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    allowedLibraryIds: user.allowedLibraryIds,
  };
}

const requestAuthMap = new WeakMap<FastifyRequest, AuthStatusResponse>();
export const ownerCredentials = new WeakMap<AppConfig, string>();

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

export function localOwnerFingerprint(cfg: AppConfig, db: DatabaseSync, secret: string): string | null {
  const owner = ownerCredentials.get(cfg);
  if (!owner) return null;
  const epoch = getSetting(db, 'local_owner_session_epoch') ?? '';
  return signTokenHmac('local-owner:' + owner + ':' + epoch, secret);
}

export function setSessionCookie(reply: FastifyReply, name: string, token: string, options: ReturnType<typeof cookieOptions>, secret: string): void {
  reply.header('Cache-Control', 'private, no-store');
  reply.header('x-lumina-session-proof', signTokenHmac('browser-origin:' + token, secret));
  reply.setCookie(name, token, options);
}

// Browser cookies are host-wide. Only the gallery origin receives the independent
// proof in the login response. Native media requests use a MAC for one GET URL.
export const unprovedCookies = new WeakMap<FastifyRequest, Set<string>>();
const queryProofKeys = new WeakMap<FastifyRequest, string>();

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
        if (safeCompareHex(proof, signTokenHmac('GET ' + target, key))) {
          // Retain the validated per-cookie signing key for this single request so
          // browser-native HLS playlists can mint per-segment GET signatures.
          if (!queryProofKeys.has(req)) queryProofKeys.set(req, key);
          continue;
        }
      }
    }
    unprovedCookies.get(req)?.add(name);
    delete req.cookies[name];
  }
}

export function signQueryReadUrl(
  req: FastifyRequest,
  pathname: string,
  queryParams: URLSearchParams,
): string | null {
  const key = queryProofKeys.get(req);
  if (!key) return null;
  const target = `${pathname}?${queryParams.toString()}`;
  return signTokenHmac('GET ' + target, key);
}

export const sha256Hex = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const hashPasscodePrefix = (hash: string) => sha256Hex(hash).slice(0, 16);
const isMissingTableError = (err: unknown) => (err instanceof Error ? err.message : String(err)).includes('no such table');

function isTokenRevoked(db: DatabaseSync, token: string): boolean {
  try {
    const stmts = getAuthStmts(db);
    stmts.isRevoked ??= db.prepare('SELECT expires_at FROM revoked_sessions WHERE token_hash = ?');
    const row = stmts.isRevoked.get(sha256Hex(token)) as { expires_at: number | bigint } | undefined;
    return row ? toNumber(row.expires_at) > Date.now() : false;
  } catch (cause) {
    // Treat an unavailable revocation list as an error, not an expired session.
    throw Object.assign(new Error('暂时无法验证登录状态，请稍后重试', { cause }), { statusCode: 503 });
  }
}

export function revokeSessionToken(db: DatabaseSync, token: string | undefined, expiresAtMs: number | undefined): void {
  if (!token || expiresAtMs === undefined || expiresAtMs <= Date.now()) return;
  const hash = sha256Hex(token);
  db.prepare(
    `INSERT INTO revoked_sessions (token_hash, expires_at) VALUES (?, ?)
     ON CONFLICT(token_hash) DO UPDATE SET expires_at = excluded.expires_at`,
  ).run(hash, expiresAtMs);
  db.prepare('DELETE FROM revoked_sessions WHERE expires_at <= ?').run(Date.now());
  db.prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(hash);
}

export function recordActiveSession(
  db: DatabaseSync,
  req: FastifyRequest,
  cfg: AppConfig,
  token: string,
  user: SessionUser,
  expiresAtMs = Date.now() + SESSION_TTL_MS,
): void {
  // Session storage is part of credential rotation. A failed write must
  // abort the transaction before a replacement cookie reaches the client.
  const now = Date.now();
  const ua = String(req.headers['user-agent'] ?? '').slice(0, 240);
  const ip = String(extractClientIp(req, cfg) ?? '').slice(0, 64);
  db.prepare(
    `INSERT INTO user_sessions (token_hash, user_id, username, display_name, role, user_agent, ip, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(token_hash) DO UPDATE SET last_seen_at = excluded.last_seen_at, expires_at = excluded.expires_at`,
  ).run(sha256Hex(token), user.id, user.username, user.displayName, user.role, ua, ip, now, now, expiresAtMs);
  db.prepare('DELETE FROM user_sessions WHERE expires_at <= ?').run(now);
}

export function currentSessionToken(req: FastifyRequest): string | null {
  return req.cookies?.[USER_COOKIE_NAME] || req.cookies?.[ADMIN_COOKIE_NAME] || null;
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

export function cookieOptions(req: FastifyRequest, cfg: AppConfig) {
  return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: isSecureRequest(req, cfg), maxAge: SESSION_TTL_SEC };
}

export function setRequestAuth(req: FastifyRequest, auth: AuthStatusResponse): void {
  requestAuthMap.set(req, auth);
}

export function getRequestAuth(req: FastifyRequest): AuthStatusResponse | null {
  return requestAuthMap.get(req) ?? null;
}

export function getPersonalTagOwner(req: FastifyRequest): number | undefined {
  return personalTagOwner(getRequestAuth(req));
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

export function getSetting(db: DatabaseSync, key: string): string | null {
  const stmts = getAuthStmts(db);
  stmts.getSetting ??= db.prepare('SELECT value FROM app_settings WHERE key = ?');
  const row = stmts.getSetting.get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setSetting(db: DatabaseSync, key: string, value: string | null): void {
  if (value === null) {
    db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
    return;
  }
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, new Date().toISOString());
}

export const SETUP_PENDING = 'admin_setup_pending';
export const usernamePattern = /^[a-zA-Z0-9._-]{2,32}$/;

export function setupPending(db: DatabaseSync): boolean {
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

export function consumeTrayLoginCode(cfg: AppConfig, db: DatabaseSync, input: string): boolean {
  const challenge = trayCodes.get(cfg);
  if (!challenge || !safeCompareHex(challenge.digest, sha256Hex(input))) return false;
  trayCodes.delete(cfg);
  return challenge.until > Date.now() && challenge.epoch === getSetting(db, 'local_owner_session_epoch')
    && trayLoginAvailable(cfg, db);
}

export function allowSetup(req: FastifyRequest, cfg: AppConfig, local: boolean): boolean {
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
    // The tray, scanner, disk guards and app use this same object as a WeakMap key.
    cfg.adminPasscodeEnv = null;
    cfg.storeAdminPasscode = false;
    return cfg;
  }
  if (cfg.adminPasscodeEnv) {
    setSetting(db, SETUP_PENDING, null);
    if (getSetting(db, mode) !== 'environment') setSetting(db, mode, 'environment');
  } else if (getSetting(db, mode) === 'environment') {
    throw new Error('此图库由环境变量管理管理员口令，缺少 LUMINA_ADMIN_PASSCODE，服务未启动');
  }
  return cfg;
}

export function computePasscodeFingerprint(cfg: AppConfig, storedHash: string | null, adminSecret: string): string | null {
  if (cfg.adminPasscodeEnv) return signTokenHmac(`admin-credential:env:${cfg.adminPasscodeEnv}`, adminSecret);
  return storedHash ? sha256Hex(`db:${storedHash}`) : null;
}

export function validLibrarySelection(value: unknown): boolean {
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

export function mapUserRow(row: Record<string, unknown>): FamilyUser {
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

export function isActiveGlobalAdminRow(row: Record<string, unknown>): boolean {
  return (
    toNumber(row.is_active) === 1 &&
    String(row.role) === 'admin' &&
    parseAllowedLibraryIds(row.allowed_library_ids) === null
  );
}

export function signSignedToken(prefix: string, payloadObj: Record<string, unknown>, adminSecret: string) {
  const exp = Date.now() + SESSION_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({ ...payloadObj, exp, jti: crypto.randomBytes(8).toString('hex') }),
    'utf8',
  ).toString('base64url');
  return { token: `${payload}.${signTokenHmac(`${prefix}:${payload}`, adminSecret)}`, exp };
}

export function verifySignedToken<T extends { exp?: number }>(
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

export const signAdminSessionToken = (fp: string, adminSecret: string) =>
  signSignedToken('admin-v2', { r: 'admin', fp }, adminSecret);

export function verifyAdminSessionToken(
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

export const signUserSessionToken = (userId: number, passcodeHash: string, sessionEpoch: number, adminSecret: string) =>
  signSignedToken('user', { uid: userId, h: hashPasscodePrefix(passcodeHash), e: sessionEpoch }, adminSecret).token;

export function verifyUserSessionToken(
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

export function validatePasscodeLength(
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
