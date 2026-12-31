import { debugFallback } from '../services/logger.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import { filesystemCaseFold, privacyCaseFold, privacyExactPath } from '../db/privacyCaseFold.js';
import { safeCompareHex, signTokenHmac } from '../services/cryptoAuth.js';
import { FolderOperationError, normalizeFolderPath } from './folderPath.js';
import type { FolderExclusionScope } from '../types.js';

export const FOLDER_UNLOCK_COOKIE_NAME = 'lumina_folder_unlocks';
export const FOLDER_UNLOCK_TTL_SEC = 4 * 3600;
const FOLDER_UNLOCK_TTL_MS = FOLDER_UNLOCK_TTL_SEC * 1000;

// folder_privacy.is_excluded keeps its original 0/1 meanings for existing databases and backups.
export const exclusionCodes = { none: 0, global: 1, allPhotos: 2 } as const;

export interface FolderPrivacyRule {
  libraryId: number;
  folderPath: string;
  exclusionScope: FolderExclusionScope;
  isExcluded: boolean;
  lockPasscodeHash: string | null;
  isLocked: boolean;
  lockUpdatedAt: string | null;
  updatedAt: string;
  caseInsensitive?: boolean;
}

const caseSensitivityCache = new Map<string, { value: boolean; expiresAt: number }>();
const CASE_PROBE_TTL_MS = 60_000;
const CASE_PROBE_FALLBACK_TTL_MS = 5_000;
const CASE_CACHE_MAX_ENTRIES = 2048;

function setCaseSensitivityCache(key: string, value: boolean, ttlMs: number): void {
  if (caseSensitivityCache.has(key)) caseSensitivityCache.delete(key);
  else if (caseSensitivityCache.size >= CASE_CACHE_MAX_ENTRIES) {
    const oldest = caseSensitivityCache.keys().next().value;
    if (oldest !== undefined) caseSensitivityCache.delete(oldest);
  }
  caseSensitivityCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

export class FolderPrivacyUnavailableError extends Error {
  readonly statusCode = 503;
  constructor(cause: unknown) {
    super('暂时无法读取文件夹隐私规则，请稍后重试', { cause });
  }
}

function swapFirstAsciiCase(str: string): string | null {
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (!/[A-Za-z]/.test(ch)) continue;
    const [upper, lower] = [ch.toUpperCase(), ch.toLowerCase()];
    if (upper !== lower) return str.slice(0, i) + (ch === upper ? lower : upper) + str.slice(i + 1);
  }
  return null;
}

function probeCaseInsensitivePair(parentDir: string, baseName: string): boolean | null {
  const swapped = swapFirstAsciiCase(baseName);
  if (!swapped) return null;
  const orig = fs.lstatSync(path.join(parentDir, baseName), { throwIfNoEntry: false });
  if (!orig) return null;
  const alt = fs.lstatSync(path.join(parentDir, swapped), { throwIfNoEntry: false });
  return Boolean(alt && orig.dev === alt.dev && orig.ino === alt.ino);
}

export function isCaseInsensitiveDirectory(dirPath: string): boolean {
  const defaultValue = process.platform === 'darwin' || process.platform === 'win32';
  if (!dirPath) return defaultValue;
  const resolved = path.resolve(dirPath);
  const now = Date.now();
  const cached = caseSensitivityCache.get(resolved);
  if (cached !== undefined && cached.expiresAt > now) return cached.value;

  let fallback = defaultValue;
  try {
    if (!fs.existsSync(resolved)) {
      setCaseSensitivityCache(resolved, defaultValue, CASE_PROBE_FALLBACK_TTL_MS);
      return defaultValue;
    }
    const rootStat = fs.lstatSync(resolved);
    if (process.platform === 'linux') {
      // FAT/exFAT, SMB/CIFS and NTFS often expose case-insensitive names.
      // A missing probe is not evidence that case variants are distinct.
      const type = Number(fs.statfsSync(resolved).type) >>> 0;
      fallback = [0x4d44, 0x2011bab0, 0x517b, 0xff534d42, 0xfe534d42, 0x7366746e, 0x5346544e].includes(type);
    }
    // Year-only and non-Latin roots are common. Bound both depth and the
    // amount of synchronous I/O, and never sample an unrelated child mount.
    const queue = [{ dir: resolved, depth: 0 }];
    for (let i = 0; i < queue.length; i++) {
      const { dir, depth } = queue[i];
      const current = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!current?.isDirectory() || current.dev !== rootStat.dev) continue;
      const handle = fs.opendirSync(dir);
      try {
        for (let n = 0; n < 128; n++) {
          const entry = handle.readSync();
          if (!entry) break;
          const res = probeCaseInsensitivePair(dir, entry.name);
          if (res !== null) {
            setCaseSensitivityCache(resolved, res, CASE_PROBE_TTL_MS);
            return res;
          }
          if (entry.isDirectory() && depth < 3 && queue.length < 12) {
            queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
          }
        }
      } finally {
        try { handle.closeSync(); } catch { debugFallback('folderPrivacy.closeCaseProbe'); }
      }
    }

    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      const parentStat = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (!parentStat || parentStat.dev !== rootStat.dev) break;
      const res = probeCaseInsensitivePair(parent, path.basename(cur));
      if (res !== null) {
        setCaseSensitivityCache(resolved, res, CASE_PROBE_TTL_MS);
        return res;
      }
      cur = parent;
    }
  } catch { /* ignore probe errors */ debugFallback('folderPrivacy.detectCaseSensitivity'); }
  setCaseSensitivityCache(resolved, fallback, CASE_PROBE_FALLBACK_TTL_MS);
  return fallback;
}

function libraryRootForPrivacy(db: DatabaseSync, libraryId: number): string {
  try {
    return String(db.prepare('SELECT root_path FROM libraries WHERE id = ?').get(libraryId)?.root_path ?? '');
  } catch (cause) {
    throw new FolderPrivacyUnavailableError(cause);
  }
}

export function isLibraryCaseInsensitive(db: DatabaseSync, libraryId: number): boolean {
  return isCaseInsensitiveDirectory(libraryRootForPrivacy(db, libraryId));
}

// Rule lookup must identify the protected directory even when a library points
// to it by an alias. A mutation must reject the alias before it loses that detail.
export function canonicalizeLibraryFolderPath(libraryRoot: string, folderPathRaw: string): string {
  return resolveLibraryFolder(libraryRoot, folderPathRaw, true);
}

export function directLibraryFolderPath(libraryRoot: string, folderPathRaw: string): string {
  return resolveLibraryFolder(libraryRoot, folderPathRaw, false);
}

function resolveLibraryFolder(libraryRoot: string, folderPathRaw: string, allowAlias: boolean): string {
  const clean = folderPathRaw ? normalizeFolderPath(folderPathRaw) : '';
  if (!clean) return '';
  try {
    if (!fs.existsSync(libraryRoot)) return clean;
    const realRoot = fs.realpathSync.native(libraryRoot);
    const resolvedParts: string[] = [];
    let curReal = realRoot;
    let stillExisting = true;
    for (const seg of clean.split('/')) {
      if (stillExisting) {
        const candidate = path.join(curReal, seg);
        const entry = fs.lstatSync(candidate, { throwIfNoEntry: false });
        if (!allowAlias && entry?.isSymbolicLink()) throw new FolderOperationError('文件夹路径包含符号链接', 403);
        if (entry) {
          const realCandidate = fs.realpathSync.native(candidate);
          const rel = path.relative(realRoot, realCandidate);
          if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
            throw new FolderOperationError('目标路径超出图库子目录范围', 403);
          }
          resolvedParts.splice(0, resolvedParts.length, ...rel.split(path.sep).filter(Boolean));
          curReal = realCandidate;
          continue;
        }
        stillExisting = false;
      }
      resolvedParts.push(seg);
    }
    return resolvedParts.join('/');
  } catch (err) {
    if (err instanceof FolderOperationError) throw err;
    throw new FolderPrivacyUnavailableError(err);
  }
}

export function canonicalizeLibraryFolderPathById(db: DatabaseSync, libraryId: number, folderPathRaw: string): string {
  const clean = folderPathRaw ? normalizeFolderPath(folderPathRaw) : '';
  if (!clean) return '';
  const root = libraryRootForPrivacy(db, libraryId);
  return root ? directLibraryFolderPath(root, clean) : clean;
}

interface UnlockCookiePayload {
  exp: number;
  u?: string;
  nonce?: string;
  generation?: number | string;
  items: Array<{ l: number; p: string; f: string }>;
}

const requestUnlockedFoldersMap = new WeakMap<FastifyRequest, Set<string>>();

export function getUnlockSubjectKey(userId: number | null | undefined, req?: FastifyRequest): string {
  const subject = userId == null ? 'admin' : `u:${userId}`;
  if (!req) return subject;
  const token = userId == null ? req.cookies?.lumina_admin_session : req.cookies?.lumina_user_session;
  return `${subject}:${token ? crypto.createHash('sha256').update(token).digest('hex') : 'local'}`;
}

export function revokeFolderUnlocks(db: DatabaseSync, subjectKey: string): void {
  const now = Date.now();
  db.prepare('DELETE FROM folder_unlock_generations WHERE updated_at < ?').run(now - 30 * 24 * 3600_000);
  db.prepare(
    `INSERT INTO folder_unlock_generations (subject, generation, updated_at, epoch) VALUES (?, 1, ?, ?)
     ON CONFLICT(subject) DO UPDATE SET epoch = excluded.epoch, updated_at = excluded.updated_at`,
  ).run(subjectKey, now, crypto.randomBytes(16).toString('hex'));
}

export function revokeUserFolderUnlocks(db: DatabaseSync, userId: number): void {
  const now = Date.now();
  db.prepare('DELETE FROM folder_unlock_generations WHERE updated_at < ?').run(now - 30 * 24 * 3600_000);
  const rows = db
    .prepare('SELECT subject FROM folder_unlock_generations WHERE subject LIKE ?')
    .all(`u:${userId}:%`) as Array<{ subject: string }>;
  const upd = db.prepare('UPDATE folder_unlock_generations SET epoch = ?, updated_at = ? WHERE subject = ?');
  for (const row of rows) {
    upd.run(crypto.randomBytes(16).toString('hex'), now, row.subject);
  }
}

function unlockGeneration(db: DatabaseSync, subjectKey: string): number | string {
  const row = db.prepare('SELECT generation, epoch FROM folder_unlock_generations WHERE subject = ?').get(subjectKey);
  // Accept existing sessions until their next revocation during upgrade.
  return typeof row?.epoch === 'string' ? row.epoch : toNumber(row?.generation);
}

function verifyUnlockCookie(
  raw: unknown,
  db: DatabaseSync,
  secret: string,
  subjectKey: string,
): 'absent' | 'invalid' | UnlockCookiePayload {
  if (!raw || typeof raw !== 'string') return 'absent';
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return 'invalid';
  const encoded = raw.slice(0, dot);
  if (!safeCompareHex(raw.slice(dot + 1), signTokenHmac(`folder-unlock:${encoded}`, secret))) return 'invalid';
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as UnlockCookiePayload;
    if (
      !payload ||
      typeof payload.exp !== 'number' ||
      payload.exp <= Date.now() ||
      (payload.u ?? 'admin') !== subjectKey ||
      (payload.generation ?? 0) !== unlockGeneration(db, subjectKey)
    ) {
      return 'invalid';
    }
    return payload;
  } catch {
    return 'invalid';
  }
}

// Check the session generation even when a rule was just renamed or changed,
// so an older concurrent request cannot reissue grants after a re-lock.
export function folderUnlockCookieIsCurrent(
  req: FastifyRequest,
  db: DatabaseSync,
  secret: string,
  subjectKey: string,
): boolean {
  return verifyUnlockCookie(req.cookies?.[FOLDER_UNLOCK_COOKIE_NAME], db, secret, subjectKey) !== 'invalid';
}

export function folderPrivacyKey(libraryId: number, folderPath: string): string {
  return `${libraryId}::${folderPath ? normalizeFolderPath(folderPath) : ''}`;
}

export function isPathCoveredByRule(
  libraryId: number,
  targetFolderPath: string,
  rule: { libraryId: number; folderPath: string; caseInsensitive?: boolean },
): boolean {
  if (libraryId !== rule.libraryId) return false;
  if (rule.folderPath === '') return true;
  const target = rule.caseInsensitive ? privacyCaseFold(targetFolderPath) : privacyExactPath(targetFolderPath);
  const rulePath = rule.caseInsensitive ? privacyCaseFold(rule.folderPath) : privacyExactPath(rule.folderPath);
  return target === rulePath || target.startsWith(`${rulePath}/`);
}

export function computeLockFingerprint(lockPasscodeHash: string): string {
  return crypto.createHash('sha256').update(`folder-lock:${lockPasscodeHash}`).digest('hex').slice(0, 16);
}

function mapPrivacyRuleRow(r: Record<string, unknown>, caseInsensitive: boolean): FolderPrivacyRule {
  const hash = r.lock_passcode_hash ? String(r.lock_passcode_hash) : null;
  const code = toNumber(r.is_excluded);
  return {
    libraryId: toNumber(r.library_id),
    folderPath: String(r.folder_path ?? ''),
    exclusionScope: code === exclusionCodes.global ? 'global' : code === exclusionCodes.allPhotos ? 'allPhotos' : 'none',
    isExcluded: code === exclusionCodes.global,
    lockPasscodeHash: hash,
    isLocked: hash !== null && hash.length > 0,
    lockUpdatedAt: r.lock_updated_at ? String(r.lock_updated_at) : null,
    updatedAt: String(r.updated_at ?? ''),
    caseInsensitive,
  };
}

export function listFolderPrivacyRules(db: DatabaseSync, scope: 'privacy' | 'allPhotosOnly' | 'all' = 'privacy'): FolderPrivacyRule[] {
  try {
    // Keep display preferences out of permission checks, scanner and AI queries.
    const condition = scope === 'allPhotosOnly' ? 'fp.is_excluded = 2'
      : scope === 'all' ? 'fp.is_excluded IN (1, 2) OR fp.lock_passcode_hash IS NOT NULL'
      : 'fp.is_excluded = 1 OR fp.lock_passcode_hash IS NOT NULL';
    const rows = db
      .prepare(
        `SELECT fp.library_id, fp.folder_path, fp.is_excluded, fp.lock_passcode_hash,
                fp.lock_updated_at, fp.updated_at, l.root_path
         FROM folder_privacy fp LEFT JOIN libraries l ON l.id = fp.library_id
         WHERE ${condition}
         ORDER BY fp.library_id ASC, LENGTH(fp.folder_path) ASC, fp.folder_path ASC`,
      )
      .all() as Array<Record<string, unknown>>;

    const caseByLibrary = new Map<number, boolean>();
    return rows.map((r) => {
      const libraryId = toNumber(r.library_id);
      let ci = caseByLibrary.get(libraryId);
      if (ci === undefined) {
        ci = isCaseInsensitiveDirectory(String(r.root_path ?? ''));
        caseByLibrary.set(libraryId, ci);
      }
      return mapPrivacyRuleRow(r, ci);
    });
  } catch (cause) {
    throw new FolderPrivacyUnavailableError(cause);
  }
}

export function getFolderPrivacyRule(
  db: DatabaseSync,
  libraryId: number,
  folderPathRaw: string,
): FolderPrivacyRule | null {
  const root = libraryRootForPrivacy(db, libraryId);
  const folderPath = root ? canonicalizeLibraryFolderPath(root, folderPathRaw) : normalizeFolderPath(folderPathRaw || '');
  const caseInsensitive = isCaseInsensitiveDirectory(root);
  try {
    const rows = db
      .prepare(
        `SELECT library_id, folder_path, is_excluded, lock_passcode_hash, lock_updated_at, updated_at
         FROM folder_privacy WHERE library_id = ? AND ${
           caseInsensitive ? 'lumina_privacy_fold(folder_path) = lumina_privacy_fold(?)' : 'lumina_privacy_exact(folder_path) = lumina_privacy_exact(?)'
         }`,
      )
      .all(libraryId, folderPath) as Array<Record<string, unknown>>;
    if (rows.length > 1) throw new Error('文件夹隐私规则存在大小写冲突');
    return rows[0] ? mapPrivacyRuleRow(rows[0], caseInsensitive) : null;
  } catch (cause) {
    throw new FolderPrivacyUnavailableError(cause);
  }
}

export function parseUnlockedFolderKeys(
  req: FastifyRequest,
  db: DatabaseSync,
  secret: string,
  subjectKey = 'admin',
  options?: { mapKey?: (key: string) => string; onExpiry?: (exp: number) => void },
): Set<string> {
  const payload = verifyUnlockCookie(req.cookies?.[FOLDER_UNLOCK_COOKIE_NAME], db, secret, subjectKey);
  if (typeof payload !== 'object' || !Array.isArray(payload.items)) return new Set();

  options?.onExpiry?.(payload.exp);
  const fingerprintByKey = new Map<string, string>();
  for (const r of listFolderPrivacyRules(db)) {
    if (r.isLocked && r.lockPasscodeHash) {
      fingerprintByKey.set(folderPrivacyKey(r.libraryId, r.folderPath), computeLockFingerprint(r.lockPasscodeHash));
    }
  }

  const unlocked = new Set<string>();
  for (const it of payload.items) {
    if (!it || typeof it.l !== 'number' || typeof it.p !== 'string' || typeof it.f !== 'string') continue;
    let key: string;
    try {
      key = folderPrivacyKey(it.l, it.p);
    } catch {
      continue;
    }
    key = options?.mapKey?.(key) ?? key;
    const currentFp = fingerprintByKey.get(key);
    if (currentFp && safeCompareHex(it.f, currentFp)) unlocked.add(key);
  }
  return unlocked;
}

export function buildUnlockCookieValue(
  unlockedKeys: Iterable<string>,
  db: DatabaseSync,
  secret: string,
  subjectKey = 'admin',
): string | null {
  const byKey = new Map<string, FolderPrivacyRule>();
  for (const r of listFolderPrivacyRules(db)) {
    if (r.isLocked && r.lockPasscodeHash) byKey.set(folderPrivacyKey(r.libraryId, r.folderPath), r);
  }

  const items: UnlockCookiePayload['items'] = [];
  const seen = new Set<string>();
  for (const key of unlockedKeys) {
    if (seen.has(key)) continue;
    const rule = byKey.get(key);
    if (!rule?.lockPasscodeHash) continue;
    seen.add(key);
    items.push({ l: rule.libraryId, p: rule.folderPath, f: computeLockFingerprint(rule.lockPasscodeHash) });
  }
  if (items.length === 0) return null;

  db.prepare('UPDATE folder_unlock_generations SET updated_at = ? WHERE subject = ?').run(Date.now(), subjectKey);
  const payload: UnlockCookiePayload = {
    exp: Date.now() + FOLDER_UNLOCK_TTL_MS,
    u: subjectKey,
    nonce: crypto.randomBytes(16).toString('hex'),
    generation: unlockGeneration(db, subjectKey),
    items,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${encoded}.${signTokenHmac(`folder-unlock:${encoded}`, secret)}`;
}

export function parseFolderPrivacyKey(key: string): { libraryId: number; folderPath: string } | null {
  const sep = key.indexOf('::');
  if (sep <= 0) return null;
  const libraryId = Number(key.slice(0, sep));
  return Number.isInteger(libraryId) && libraryId > 0 ? { libraryId, folderPath: key.slice(sep + 2) } : null;
}

export function isUnlockedKeyAffectedByLock(
  key: string,
  libraryId: number,
  folderPathRaw: string,
  caseInsensitive = false,
): boolean {
  const parsed = parseFolderPrivacyKey(key);
  if (!parsed || parsed.libraryId !== libraryId) return false;
  return isPathCoveredByRule(parsed.libraryId, parsed.folderPath, {
    libraryId,
    folderPath: folderPathRaw ? normalizeFolderPath(folderPathRaw) : '',
    caseInsensitive,
  }) || isPathCoveredByRule(libraryId, folderPathRaw, {
    libraryId,
    folderPath: parsed.folderPath,
    caseInsensitive,
  });
}

export function remapUnlockedKeysOnRelocate(
  unlockedKeys: ReadonlySet<string>,
  sourceLibraryId: number,
  sourceFolderPathRaw: string,
  targetLibraryId: number,
  targetFolderPathRaw: string,
  caseInsensitive = false,
): { keys: Set<string>; changed: boolean } {
  const sourceClean = sourceFolderPathRaw ? normalizeFolderPath(sourceFolderPathRaw) : '';
  const targetClean = targetFolderPathRaw ? normalizeFolderPath(targetFolderPathRaw) : '';
  if (!sourceClean || unlockedKeys.size === 0) return { keys: new Set(unlockedKeys), changed: false };
  const sourceSegs = sourceClean.split('/');
  const sourceFolded = caseInsensitive ? filesystemCaseFold(sourceClean) : privacyExactPath(sourceClean);
  const next = new Set<string>();
  let changed = false;

  for (const key of unlockedKeys) {
    const parsed = parseFolderPrivacyKey(key);
    if (!parsed || parsed.libraryId !== sourceLibraryId) {
      next.add(key);
      continue;
    }
    const keyFolded = caseInsensitive ? filesystemCaseFold(parsed.folderPath) : privacyExactPath(parsed.folderPath);
    if (keyFolded === sourceFolded) {
      next.add(folderPrivacyKey(targetLibraryId, targetClean));
      changed = true;
    } else if (keyFolded.startsWith(`${sourceFolded}/`)) {
      const suffix = parsed.folderPath.split('/').slice(sourceSegs.length).join('/');
      next.add(folderPrivacyKey(targetLibraryId, targetClean && suffix ? `${targetClean}/${suffix}` : targetClean || suffix));
      changed = true;
    } else {
      next.add(key);
    }
  }
  return { keys: next, changed };
}

export function setRequestUnlockedFolders(req: FastifyRequest, unlocked: Set<string>): void {
  requestUnlockedFoldersMap.set(req, unlocked);
}

export function getUnlockedFolderKeys(req: FastifyRequest): Set<string> {
  return requestUnlockedFoldersMap.get(req) ?? new Set();
}

export function getUnlockedFolderKeyList(req: FastifyRequest): string[] {
  return Array.from(getUnlockedFolderKeys(req));
}

type RankedRule = { rule: FolderPrivacyRule; rank: number };
type RulesByPath = Map<string, RankedRule[]>;
const ruleIndexes = new WeakMap<readonly FolderPrivacyRule[], Map<number, [RulesByPath, RulesByPath]>>();

function getRuleIndex(rules: readonly FolderPrivacyRule[]) {
  const cached = ruleIndexes.get(rules);
  if (cached) return cached;
  const index = new Map<number, [RulesByPath, RulesByPath]>();
  for (const [rank, rule] of rules.entries()) {
    let library = index.get(rule.libraryId);
    if (!library) {
      library = [new Map(), new Map()];
      index.set(rule.libraryId, library);
    }
    const paths = library[Number(Boolean(rule.caseInsensitive))];
    const key = rule.caseInsensitive ? privacyCaseFold(rule.folderPath) : privacyExactPath(rule.folderPath);
    const entries = paths.get(key);
    if (entries) entries.push({ rule, rank });
    else paths.set(key, [{ rule, rank }]);
  }
  ruleIndexes.set(rules, index);
  return index;
}

export function* folderAncestors(folderPath: string): Iterable<string> {
  yield folderPath;
  for (let end = folderPath.lastIndexOf('/'); end > 0; end = folderPath.lastIndexOf('/', end - 1)) {
    yield folderPath.slice(0, end);
  }
  if (folderPath) yield '';
}

export function getFolderPrivacyState(
  rules: readonly FolderPrivacyRule[],
  libraryId: number,
  folderPath: string,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
) {
  const clean = folderPath ? normalizeFolderPath(folderPath) : '';
  const index = getRuleIndex(rules).get(libraryId);
  let effectiveLocked = false;
  let effectiveExcluded = false;
  let allPhotosOnly = false;
  let blocking: RankedRule | null = null;
  if (index) {
    const unlocked = unlockedKeys instanceof Set ? unlockedKeys : new Set(unlockedKeys);
    for (const [fold, paths] of index.entries()) {
      if (!paths.size) continue;
      for (const ancestor of folderAncestors(fold ? privacyCaseFold(clean) : privacyExactPath(clean))) {
        for (const match of paths.get(ancestor) ?? []) {
          effectiveLocked ||= match.rule.isLocked;
          effectiveExcluded ||= match.rule.isExcluded || match.rule.isLocked;
          allPhotosOnly ||= match.rule.exclusionScope === 'allPhotos';
          if (
            match.rule.isLocked &&
            (!blocking || match.rank < blocking.rank) &&
            !unlocked.has(folderPrivacyKey(libraryId, match.rule.folderPath))
          ) {
            blocking = match;
          }
        }
      }
    }
  }
  return { effectiveLocked, effectiveExcluded, effectiveAllPhotosOnly: allPhotosOnly && !effectiveExcluded, blockingLock: blocking?.rule ?? null };
}

export function getBlockingLockRule(
  rules: readonly FolderPrivacyRule[],
  libraryId: number,
  folderPath: string,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
): FolderPrivacyRule | null {
  return getFolderPrivacyState(rules, libraryId, folderPath, unlockedKeys).blockingLock;
}

export function getBlockingLockForFolder(
  db: DatabaseSync,
  libraryId: number,
  folderPathRaw: string,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
): FolderPrivacyRule | null {
  return getBlockingLockRule(listFolderPrivacyRules(db), libraryId, folderPathRaw, unlockedKeys);
}

export function isFolderTreeLockedForMutation(
  db: DatabaseSync,
  libraryId: number,
  folderPathRaw: string,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
): FolderPrivacyRule | null {
  const clean = folderPathRaw ? normalizeFolderPath(folderPathRaw) : '';
  const unlockedSet = unlockedKeys instanceof Set ? unlockedKeys : new Set(unlockedKeys ?? []);
  for (const r of listFolderPrivacyRules(db)) {
    if (!r.isLocked || unlockedSet.has(folderPrivacyKey(r.libraryId, r.folderPath))) continue;
    if (
      isPathCoveredByRule(libraryId, clean, r) ||
      isPathCoveredByRule(r.libraryId, r.folderPath, { libraryId, folderPath: clean, caseInsensitive: r.caseInsensitive })
    ) {
      return r;
    }
  }
  return null;
}

export function isMediaIdLockedForRequest(
  db: DatabaseSync,
  mediaId: number,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
): boolean {
  return Boolean(getMediaPrivacyForRequest(db, mediaId, unlockedKeys)?.blockingLock);
}

export function getMediaPrivacyForRequest(
  db: DatabaseSync,
  mediaId: number,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
) {
  const rules = listFolderPrivacyRules(db);
  if (!rules.length) return;
  const row = db.prepare('SELECT library_id, folder_path FROM media WHERE id = ?').get(mediaId) as
    | { library_id: number | bigint; folder_path: string }
    | undefined;
  return row && getFolderPrivacyState(rules, toNumber(row.library_id), String(row.folder_path ?? ''), unlockedKeys);
}

export function filterUnlockedMediaIds(
  db: DatabaseSync,
  mediaIds: number[],
  unlockedKeys?: ReadonlySet<string> | readonly string[],
): number[] {
  if (mediaIds.length === 0) return [];
  const rules = listFolderPrivacyRules(db);
  if (!rules.some((r) => r.isLocked)) return mediaIds;

  const allowed: number[] = [];
  for (let i = 0; i < mediaIds.length; i += 400) {
    const slice = mediaIds.slice(i, i + 400);
    const rows = db
      .prepare(`SELECT id, library_id, folder_path FROM media WHERE id IN (${slice.map(() => '?').join(',')})`)
      .all(...slice) as Array<{ id: number | bigint; library_id: number | bigint; folder_path: string }>;
    for (const r of rows) {
      if (!getBlockingLockRule(rules, toNumber(r.library_id), String(r.folder_path ?? ''), unlockedKeys)) {
        allowed.push(toNumber(r.id));
      }
    }
  }
  return allowed;
}

export type PrivacySqlMode =
  | { kind: 'global'; unlockedKeys?: ReadonlySet<string> | readonly string[] }
  | { kind: 'folder'; targetLibraryId: number; targetFolderPath: string; unlockedKeys?: ReadonlySet<string> | readonly string[] }
  | { kind: 'locked_only'; unlockedKeys?: ReadonlySet<string> | readonly string[] }
  | { kind: 'all_locked' };

function matchesFolderRulePrefix(ruleSet: ReadonlySet<string>, candidatePath: string): boolean {
  if (!candidatePath) return false;
  if (ruleSet.has(candidatePath)) return true;
  let pos = 0;
  while ((pos = candidatePath.indexOf('/', pos)) !== -1) {
    if (ruleSet.has(candidatePath.slice(0, pos))) return true;
    pos++;
  }
  return false;
}

function buildLegacyPrivacySqlCondition(
  prefix: string,
  suppressed: FolderPrivacyRule[],
): { clause: string; params: Array<string | number> } {
  if (suppressed.length > 32) {
    const folderCol = `${prefix}folder_path`;
    const paths = [
      ...(suppressed.some((r) => !r.caseInsensitive) ? [`SELECT 0, lumina_privacy_exact(${folderCol})`] : []),
      ...(suppressed.some((r) => r.caseInsensitive) ? [`SELECT 1, lumina_privacy_fold(${folderCol})`] : []),
    ];
    return {
      clause: `NOT EXISTS (
        WITH RECURSIVE privacy_rules AS MATERIALIZED (
          SELECT value ->> 0 AS lib, value ->> 1 AS folded, value ->> 2 AS folder FROM json_each(?)
        ), target_paths(folded, path) AS (
          ${paths.join(' UNION ALL ')}
        ), ancestors(folded, folder, path, remaining, consumed) AS (
          SELECT folded, '', path, path || '/', 0 FROM target_paths
          UNION ALL
          SELECT folded, substr(path, 1, consumed + instr(remaining, '/') - 1), path,
                 substr(remaining, instr(remaining, '/') + 1), consumed + instr(remaining, '/')
          FROM ancestors WHERE remaining <> ''
        )
        SELECT 1 FROM ancestors a CROSS JOIN privacy_rules r
        WHERE r.lib = ${prefix}library_id AND r.folded = a.folded AND r.folder = a.folder
      )`,
      params: [
        JSON.stringify(suppressed.map((r) => [r.libraryId, Number(Boolean(r.caseInsensitive)), r.caseInsensitive ? privacyCaseFold(r.folderPath) : privacyExactPath(r.folderPath)])),
      ],
    };
  }

  const parts: string[] = [];
  const params: Array<string | number> = [];
  for (const r of suppressed) {
    if (r.folderPath === '') {
      parts.push(`(${prefix}library_id != ?)`);
      params.push(r.libraryId);
    } else {
      const colExpr = r.caseInsensitive ? `lumina_privacy_fold(${prefix}folder_path)` : `lumina_privacy_exact(${prefix}folder_path)`;
      const rhsExpr = r.caseInsensitive ? 'lumina_privacy_fold(?)' : 'lumina_privacy_exact(?)';
      parts.push(`NOT (${prefix}library_id = ? AND (${colExpr} = ${rhsExpr} OR instr(${colExpr}, ${rhsExpr}) = 1))`);
      params.push(r.libraryId, r.folderPath, `${r.folderPath}/`);
    }
  }
  return { clause: parts.join(' AND '), params };
}

function buildNotInListExpr<T extends string | number>(colExpr: string, items: T[], params: Array<string | number>): string {
  if (items.length === 1) {
    params.push(items[0]);
    return `${colExpr} != ?`;
  }
  if (items.length <= 32) {
    params.push(...items);
    return `${colExpr} NOT IN (${items.map(() => '?').join(',')})`;
  }
  params.push(JSON.stringify(items));
  return `${colExpr} NOT IN (SELECT value FROM json_each(?))`;
}

export function buildPrivacySqlCondition(
  db: DatabaseSync,
  tableAlias: string,
  mode: PrivacySqlMode,
): { clause: string; params: Array<string | number> } {
  const rules = listFolderPrivacyRules(db);
  if (rules.length === 0) return { clause: '', params: [] };

  const unlockedSet =
    'unlockedKeys' in mode && mode.unlockedKeys
      ? mode.unlockedKeys instanceof Set
        ? mode.unlockedKeys
        : new Set(mode.unlockedKeys)
      : new Set<string>();

  const suppressed = rules.filter((rule) => {
    if (mode.kind === 'all_locked') return rule.isLocked;
    const sealed = rule.isLocked && !unlockedSet.has(folderPrivacyKey(rule.libraryId, rule.folderPath));
    if (mode.kind === 'locked_only') return sealed;
    if (mode.kind === 'global') return sealed || rule.isExcluded;
    return sealed || ((rule.isExcluded || rule.isLocked) && !isPathCoveredByRule(mode.targetLibraryId, mode.targetFolderPath, rule));
  });
  return buildFolderSuppressionSql(db, tableAlias, suppressed);
}

/** Additional display filter applied after access checks and global exclusions. */
export function buildAllPhotosVisibilitySql(db: DatabaseSync, tableAlias: string) {
  return buildFolderSuppressionSql(db, tableAlias, listFolderPrivacyRules(db, 'allPhotosOnly'));
}

function buildFolderSuppressionSql(
  db: DatabaseSync, tableAlias: string, suppressed: FolderPrivacyRule[],
): { clause: string; params: Array<string | number> } {
  if (suppressed.length === 0) return { clause: '', params: [] };

  const prefix = tableAlias ? `${tableAlias}.` : '';
  const blockedLibraries = new Set<number>(suppressed.filter((r) => r.folderPath === '').map((r) => r.libraryId));
  const exactRulesByLib = new Map<number, Set<string>>();
  const foldedRulesByLib = new Map<number, Set<string>>();

  for (const r of suppressed) {
    if (r.folderPath === '' || blockedLibraries.has(r.libraryId)) continue;
    const targetMap = r.caseInsensitive ? foldedRulesByLib : exactRulesByLib;
    const set = targetMap.get(r.libraryId) ?? new Set<string>();
    set.add(r.caseInsensitive ? privacyCaseFold(r.folderPath) : privacyExactPath(r.folderPath));
    targetMap.set(r.libraryId, set);
  }

  const affectedLibIds = Array.from(new Set([...exactRulesByLib.keys(), ...foldedRulesByLib.keys()]));
  const blockedFoldersByLib = new Map<number, string[]>();

  if (affectedLibIds.length > 0) {
    let folderRows: Array<{ library_id: number | bigint; folder_path: string }> | null = null;
    try {
      folderRows = db
        .prepare('SELECT library_id, folder_path FROM catalog_folders WHERE library_id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(affectedLibIds)) as Array<{ library_id: number | bigint; folder_path: string }>;
    } catch (err) {
      if (!String(err instanceof Error ? err.message : err).includes('no such table')) {
        throw new FolderPrivacyUnavailableError(err);
      }
      return buildLegacyPrivacySqlCondition(prefix, suppressed);
    }

    for (const row of folderRows) {
      const libId = toNumber(row.library_id);
      const fp = String(row.folder_path ?? '');
      if (!fp) continue;
      const exactSet = exactRulesByLib.get(libId);
      const foldedSet = foldedRulesByLib.get(libId);
      if (
        (exactSet !== undefined && matchesFolderRulePrefix(exactSet, privacyExactPath(fp))) ||
        (foldedSet !== undefined && matchesFolderRulePrefix(foldedSet, privacyCaseFold(fp)))
      ) {
        const list = blockedFoldersByLib.get(libId) ?? [];
        list.push(fp);
        blockedFoldersByLib.set(libId, list);
      }
    }
  }

  const parts: string[] = [];
  const params: Array<string | number> = [];
  if (blockedLibraries.size > 0) {
    parts.push(`(${buildNotInListExpr(`${prefix}library_id`, Array.from(blockedLibraries), params)})`);
  }
  for (const [libId, folders] of blockedFoldersByLib.entries()) {
    if (folders.length === 1) {
      parts.push(`NOT (${prefix}library_id = ? AND ${prefix}folder_path = ?)`);
      params.push(libId, folders[0]);
    } else if (folders.length <= 32) {
      parts.push(`NOT (${prefix}library_id = ? AND ${prefix}folder_path IN (${folders.map(() => '?').join(',')}))`);
      params.push(libId, ...folders);
    } else {
      parts.push(`NOT (${prefix}library_id = ? AND ${prefix}folder_path IN (SELECT value FROM json_each(?)))`);
      params.push(libId, JSON.stringify(folders));
    }
  }

  return { clause: parts.join(' AND '), params };
}
