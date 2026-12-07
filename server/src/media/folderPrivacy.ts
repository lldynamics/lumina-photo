import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyRequest } from 'fastify';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import { privacyCaseFold } from '../db/privacyCaseFold.js';
import { safeCompareHex, signTokenHmac } from '../services/cryptoAuth.js';
import { normalizeFolderPath } from './folderPath.js';

export const FOLDER_UNLOCK_COOKIE_NAME = 'lumina_folder_unlocks';
export const FOLDER_UNLOCK_TTL_SEC = 4 * 3600;
const FOLDER_UNLOCK_TTL_MS = FOLDER_UNLOCK_TTL_SEC * 1000;

export interface FolderPrivacyRule {
  libraryId: number;
  folderPath: string;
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
  if (caseSensitivityCache.has(key)) {
    caseSensitivityCache.delete(key);
  } else if (caseSensitivityCache.size >= CASE_CACHE_MAX_ENTRIES) {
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
    const upper = ch.toUpperCase();
    const lower = ch.toLowerCase();
    if (upper !== lower) {
      const toggled = ch === upper ? lower : upper;
      return str.slice(0, i) + toggled + str.slice(i + 1);
    }
  }
  return null;
}

export function isCaseInsensitiveDirectory(dirPath: string): boolean {
  const defaultValue = process.platform === 'darwin' || process.platform === 'win32';
  if (!dirPath) return defaultValue;
  const resolved = path.resolve(dirPath);
  const now = Date.now();
  const cached = caseSensitivityCache.get(resolved);
  if (cached !== undefined && cached.expiresAt > now) {
    return cached.value;
  }

  try {
    if (!fs.existsSync(resolved)) {
      setCaseSensitivityCache(resolved, defaultValue, CASE_PROBE_FALLBACK_TTL_MS);
      return defaultValue;
    }
    const rootStat = fs.lstatSync(resolved);
    // 1. Prefer probing an existing child entry inside the volume itself via opendirSync (avoids reading full dir)
    let dirHandle: fs.Dir | null = null;
    try {
      dirHandle = fs.opendirSync(resolved);
      let entry: fs.Dirent | null;
      while ((entry = dirHandle.readSync()) !== null) {
        const swapped = swapFirstAsciiCase(entry.name);
        if (!swapped) continue;
        const origStat = fs.lstatSync(path.join(resolved, entry.name), { throwIfNoEntry: false });
        const altStat = fs.lstatSync(path.join(resolved, swapped), { throwIfNoEntry: false });
        if (origStat) {
          const insensitive = Boolean(
            altStat && origStat.dev === altStat.dev && origStat.ino === altStat.ino,
          );
          setCaseSensitivityCache(resolved, insensitive, CASE_PROBE_TTL_MS);
          return insensitive;
        }
      }
    } finally {
      try {
        dirHandle?.closeSync();
      } catch {
        // ignore
      }
    }
    // 2. Fallback: walk up ancestors on the same filesystem device
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      const parentStat = fs.lstatSync(parent, { throwIfNoEntry: false });
      if (!parentStat || parentStat.dev !== rootStat.dev) break;
      const base = path.basename(cur);
      const swapped = swapFirstAsciiCase(base);
      if (swapped) {
        const curStat = fs.lstatSync(cur, { throwIfNoEntry: false });
        const altStat = fs.lstatSync(path.join(parent, swapped), { throwIfNoEntry: false });
        if (curStat) {
          const insensitive = Boolean(
            altStat && curStat.dev === altStat.dev && curStat.ino === altStat.ino,
          );
          setCaseSensitivityCache(resolved, insensitive, CASE_PROBE_TTL_MS);
          return insensitive;
        }
      }
      cur = parent;
    }
  } catch {
    // ignore probe errors
  }
  setCaseSensitivityCache(resolved, defaultValue, CASE_PROBE_FALLBACK_TTL_MS);
  return defaultValue;
}

function libraryRootForPrivacy(db: DatabaseSync, libraryId: number): string {
  try {
    const row = db.prepare('SELECT root_path FROM libraries WHERE id = ?').get(libraryId);
    return String(row?.root_path ?? '');
  } catch (cause) {
    throw new FolderPrivacyUnavailableError(cause);
  }
}

export function isLibraryCaseInsensitive(db: DatabaseSync, libraryId: number): boolean {
  return isCaseInsensitiveDirectory(libraryRootForPrivacy(db, libraryId));
}

export function canonicalizeLibraryFolderPath(
  libraryRoot: string,
  folderPathRaw: string,
): string {
  const clean = folderPathRaw ? normalizeFolderPath(folderPathRaw) : '';
  if (!clean) return '';
  try {
    if (!fs.existsSync(libraryRoot)) return clean;
    const realRoot = fs.realpathSync.native(libraryRoot);
    const parts = clean.split('/');
    const resolvedParts: string[] = [];
    let curReal = realRoot;
    let stillExisting = true;

    for (const seg of parts) {
      if (stillExisting) {
        const candidate = path.join(curReal, seg);
        if (fs.existsSync(candidate)) {
          const realCandidate = fs.realpathSync.native(candidate);
          const rel = path.relative(realRoot, realCandidate);
          if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
            // A symlink may jump several levels within the library. Preserve
            // the full canonical path, not just the target's basename.
            resolvedParts.splice(0, resolvedParts.length, ...rel.split(path.sep).filter(Boolean));
            curReal = realCandidate;
            continue;
          }
        }
        stillExisting = false;
      }
      resolvedParts.push(seg);
    }
    return resolvedParts.join('/');
  } catch {
    return clean;
  }
}

export function canonicalizeLibraryFolderPathById(
  db: DatabaseSync,
  libraryId: number,
  folderPathRaw: string,
): string {
  const clean = folderPathRaw ? normalizeFolderPath(folderPathRaw) : '';
  if (!clean) return '';
  const root = libraryRootForPrivacy(db, libraryId);
  return root ? canonicalizeLibraryFolderPath(root, clean) : clean;
}

interface UnlockCookieItem {
  l: number;
  p: string;
  f: string;
}

interface UnlockCookiePayload {
  exp: number;
  u?: string;
  nonce?: string;
  generation?: number;
  items: UnlockCookieItem[];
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
  db.prepare('DELETE FROM folder_unlock_generations WHERE updated_at < ?').run(now - FOLDER_UNLOCK_TTL_MS);
  db.prepare(`INSERT INTO folder_unlock_generations (subject, generation, updated_at) VALUES (?, 1, ?)
    ON CONFLICT(subject) DO UPDATE SET generation = generation + 1, updated_at = excluded.updated_at`).run(subjectKey, now);
}

function unlockGeneration(db: DatabaseSync, subjectKey: string): number {
  const row = db.prepare('SELECT generation FROM folder_unlock_generations WHERE subject = ?').get(subjectKey);
  return row ? toNumber(row.generation) : 0;
}

// Check the session generation even when a rule was just renamed or changed,
// so an older concurrent request cannot reissue grants after a re-lock.
export function folderUnlockCookieIsCurrent(req: FastifyRequest, db: DatabaseSync, secret: string, subjectKey: string): boolean {
  const raw = req.cookies?.[FOLDER_UNLOCK_COOKIE_NAME];
  if (!raw) return true;
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return false;
  const encoded = raw.slice(0, dot);
  if (!safeCompareHex(raw.slice(dot + 1), signTokenHmac(`folder-unlock:${encoded}`, secret))) return false;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as UnlockCookiePayload;
    return typeof payload.exp === 'number' && payload.exp > Date.now() &&
      (payload.u ?? 'admin') === subjectKey && (payload.generation ?? 0) === unlockGeneration(db, subjectKey);
  } catch { return false; }
}

export function folderPrivacyKey(libraryId: number, folderPath: string): string {
  const clean = folderPath ? normalizeFolderPath(folderPath) : '';
  return `${libraryId}::${clean}`;
}

export function isPathCoveredByRule(
  libraryId: number,
  targetFolderPath: string,
  rule: { libraryId: number; folderPath: string; caseInsensitive?: boolean },
): boolean {
  if (libraryId !== rule.libraryId) return false;
  if (rule.folderPath === '') return true;
  if (rule.caseInsensitive) {
    const t = privacyCaseFold(targetFolderPath);
    const r = privacyCaseFold(rule.folderPath);
    return t === r || t.startsWith(`${r}/`);
  }
  if (targetFolderPath === rule.folderPath) return true;
  return targetFolderPath.startsWith(`${rule.folderPath}/`);
}

export function computeLockFingerprint(lockPasscodeHash: string): string {
  return crypto
    .createHash('sha256')
    .update(`folder-lock:${lockPasscodeHash}`)
    .digest('hex')
    .slice(0, 16);
}

export function listFolderPrivacyRules(db: DatabaseSync): FolderPrivacyRule[] {
  try {
    const rows = db
      .prepare(
        `
        SELECT fp.library_id, fp.folder_path, fp.is_excluded, fp.lock_passcode_hash,
               fp.lock_updated_at, fp.updated_at, l.root_path
        FROM folder_privacy fp
        LEFT JOIN libraries l ON l.id = fp.library_id
        WHERE fp.is_excluded = 1 OR fp.lock_passcode_hash IS NOT NULL
        ORDER BY fp.library_id ASC, LENGTH(fp.folder_path) ASC, fp.folder_path ASC
        `,
      )
      .all() as Array<Record<string, unknown>>;

    const caseByLibrary = new Map<number, boolean>();
    return rows.map((r) => {
      const hash = r.lock_passcode_hash ? String(r.lock_passcode_hash) : null;
      const libraryId = toNumber(r.library_id);
      let caseInsensitive = caseByLibrary.get(libraryId);
      if (caseInsensitive === undefined) {
        caseInsensitive = isCaseInsensitiveDirectory(String(r.root_path ?? ''));
        caseByLibrary.set(libraryId, caseInsensitive);
      }
      return {
        libraryId,
        folderPath: String(r.folder_path ?? ''),
        isExcluded: toNumber(r.is_excluded) === 1,
        lockPasscodeHash: hash,
        isLocked: hash !== null && hash.length > 0,
        lockUpdatedAt: r.lock_updated_at ? String(r.lock_updated_at) : null,
        updatedAt: String(r.updated_at ?? ''),
        caseInsensitive,
      };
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
    const rows = db.prepare(`SELECT library_id, folder_path, is_excluded, lock_passcode_hash, lock_updated_at, updated_at
      FROM folder_privacy WHERE library_id = ? AND ${caseInsensitive
        ? 'lumina_privacy_fold(folder_path) = lumina_privacy_fold(?)'
        : 'folder_path = ?'}`).all(libraryId, folderPath) as Array<Record<string, unknown>>;
    // Never delete or weaken one of several ambiguous folded rules.
    if (rows.length > 1) throw new Error('文件夹隐私规则存在大小写冲突');
    const r = rows[0];
    if (!r) return null;
    const hash = r.lock_passcode_hash ? String(r.lock_passcode_hash) : null;
    return {
      libraryId: toNumber(r.library_id),
      folderPath: String(r.folder_path ?? ''),
      isExcluded: toNumber(r.is_excluded) === 1,
      lockPasscodeHash: hash,
      isLocked: hash !== null && hash.length > 0,
      lockUpdatedAt: r.lock_updated_at ? String(r.lock_updated_at) : null,
      updatedAt: String(r.updated_at ?? ''),
      caseInsensitive,
    };
  } catch (cause) {
    throw new FolderPrivacyUnavailableError(cause);
  }
}

export function parseUnlockedFolderKeys(
  req: FastifyRequest,
  db: DatabaseSync,
  secret: string,
  subjectKey = 'admin',
): Set<string> {
  const raw = req.cookies?.[FOLDER_UNLOCK_COOKIE_NAME];
  if (!raw || typeof raw !== 'string') return new Set();
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return new Set();
  const encoded = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = signTokenHmac(`folder-unlock:${encoded}`, secret);
  if (!safeCompareHex(sig, expected)) return new Set();

  let payload: UnlockCookiePayload;
  try {
    const json = Buffer.from(encoded, 'base64url').toString('utf8');
    payload = JSON.parse(json) as UnlockCookiePayload;
  } catch {
    return new Set();
  }
  if (
    !payload ||
    typeof payload.exp !== 'number' ||
    payload.exp <= Date.now() ||
    !Array.isArray(payload.items) ||
    (payload.u ?? 'admin') !== subjectKey ||
    (payload.generation ?? 0) !== unlockGeneration(db, subjectKey)
  ) {
    return new Set();
  }

  const rules = listFolderPrivacyRules(db);
  const fingerprintByKey = new Map<string, string>();
  for (const r of rules) {
    if (r.isLocked && r.lockPasscodeHash) {
      fingerprintByKey.set(
        folderPrivacyKey(r.libraryId, r.folderPath),
        computeLockFingerprint(r.lockPasscodeHash),
      );
    }
  }

  const unlocked = new Set<string>();
  for (const it of payload.items) {
    if (
      !it ||
      typeof it.l !== 'number' ||
      typeof it.p !== 'string' ||
      typeof it.f !== 'string'
    ) {
      continue;
    }
    let key: string;
    try {
      key = folderPrivacyKey(it.l, it.p);
    } catch {
      continue;
    }
    const currentFp = fingerprintByKey.get(key);
    if (currentFp && safeCompareHex(it.f, currentFp)) {
      unlocked.add(key);
    }
  }
  return unlocked;
}

export function buildUnlockCookieValue(
  unlockedKeys: Iterable<string>,
  db: DatabaseSync,
  secret: string,
  subjectKey = 'admin',
): string | null {
  const rules = listFolderPrivacyRules(db);
  const byKey = new Map<string, FolderPrivacyRule>();
  for (const r of rules) {
    if (r.isLocked && r.lockPasscodeHash) {
      byKey.set(folderPrivacyKey(r.libraryId, r.folderPath), r);
    }
  }

  const items: UnlockCookieItem[] = [];
  const seen = new Set<string>();
  for (const key of unlockedKeys) {
    if (seen.has(key)) continue;
    const rule = byKey.get(key);
    if (!rule || !rule.lockPasscodeHash) continue;
    seen.add(key);
    items.push({
      l: rule.libraryId,
      p: rule.folderPath,
      f: computeLockFingerprint(rule.lockPasscodeHash),
    });
  }

  if (items.length === 0) return null;
  const payload: UnlockCookiePayload = {
    exp: Date.now() + FOLDER_UNLOCK_TTL_MS,
    u: subjectKey,
    nonce: crypto.randomBytes(16).toString('hex'),
    generation: unlockGeneration(db, subjectKey),
    items,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const sig = signTokenHmac(`folder-unlock:${encoded}`, secret);
  return `${encoded}.${sig}`;
}

export function parseFolderPrivacyKey(
  key: string,
): { libraryId: number; folderPath: string } | null {
  const sep = key.indexOf('::');
  if (sep <= 0) return null;
  const libraryId = Number(key.slice(0, sep));
  if (!Number.isInteger(libraryId) || libraryId <= 0) return null;
  return { libraryId, folderPath: key.slice(sep + 2) };
}

export function isUnlockedKeyUnderFolder(
  key: string,
  libraryId: number,
  folderPathRaw: string,
  caseInsensitive = false,
): boolean {
  const parsed = parseFolderPrivacyKey(key);
  if (!parsed || parsed.libraryId !== libraryId) return false;
  const targetClean = folderPathRaw ? normalizeFolderPath(folderPathRaw) : '';
  return isPathCoveredByRule(parsed.libraryId, parsed.folderPath, {
    libraryId,
    folderPath: targetClean,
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
  if (!sourceClean || unlockedKeys.size === 0) {
    return { keys: new Set(unlockedKeys), changed: false };
  }
  const sourceSegs = sourceClean.split('/');
  const sourceFolded = caseInsensitive ? privacyCaseFold(sourceClean) : sourceClean;
  const next = new Set<string>();
  let changed = false;
  for (const key of unlockedKeys) {
    const parsed = parseFolderPrivacyKey(key);
    if (!parsed || parsed.libraryId !== sourceLibraryId) {
      next.add(key);
      continue;
    }
    const keyPath = parsed.folderPath;
    const keyFolded = caseInsensitive ? privacyCaseFold(keyPath) : keyPath;
    if (keyFolded === sourceFolded) {
      next.add(folderPrivacyKey(targetLibraryId, targetClean));
      changed = true;
    } else if (keyFolded.startsWith(`${sourceFolded}/`)) {
      const keySegs = keyPath.split('/');
      const suffix = keySegs.slice(sourceSegs.length).join('/');
      const mappedPath = targetClean && suffix ? `${targetClean}/${suffix}` : targetClean || suffix;
      next.add(folderPrivacyKey(targetLibraryId, mappedPath));
      changed = true;
    } else {
      next.add(key);
    }
  }
  return { keys: next, changed };
}

export function setRequestUnlockedFolders(
  req: FastifyRequest,
  unlocked: Set<string>,
): void {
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
    const key = rule.caseInsensitive ? privacyCaseFold(rule.folderPath) : rule.folderPath;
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
  let blocking: RankedRule | null = null;
  if (index) {
    const unlocked = unlockedKeys instanceof Set ? unlockedKeys : new Set(unlockedKeys);
    for (const [fold, paths] of index.entries()) {
      if (!paths.size) continue;
      for (const ancestor of folderAncestors(fold ? privacyCaseFold(clean) : clean)) {
        for (const match of paths.get(ancestor) ?? []) {
          const { rule, rank } = match;
          effectiveLocked ||= rule.isLocked;
          effectiveExcluded ||= rule.isExcluded || rule.isLocked;
          // Preserve the list's rule order across case-folded aliases and nested locks.
          if (rule.isLocked && (!blocking || rank < blocking.rank) &&
              !unlocked.has(folderPrivacyKey(libraryId, rule.folderPath))) {
            blocking = match;
          }
        }
      }
    }
  }
  return { effectiveLocked, effectiveExcluded, blockingLock: blocking?.rule ?? null };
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
  const rules = listFolderPrivacyRules(db);
  return getBlockingLockRule(rules, libraryId, folderPathRaw, unlockedKeys);
}

export function isFolderTreeLockedForMutation(
  db: DatabaseSync,
  libraryId: number,
  folderPathRaw: string,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
): FolderPrivacyRule | null {
  const clean = folderPathRaw ? normalizeFolderPath(folderPathRaw) : '';
  const rules = listFolderPrivacyRules(db);
  const unlockedSet =
    unlockedKeys instanceof Set
      ? unlockedKeys
      : new Set(unlockedKeys ?? []);
  // Check both ancestors covering this folder AND any locked descendant inside this folder
  for (const r of rules) {
    if (!r.isLocked) continue;
    const isUnlocked = unlockedSet.has(
      folderPrivacyKey(r.libraryId, r.folderPath),
    );
    if (isUnlocked) continue;
    if (
      isPathCoveredByRule(libraryId, clean, r) ||
      isPathCoveredByRule(r.libraryId, r.folderPath, {
        libraryId,
        folderPath: clean,
        caseInsensitive: r.caseInsensitive,
      })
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
  const rules = listFolderPrivacyRules(db);
  if (!rules.some((r) => r.isLocked)) return false;
  const row = db
    .prepare('SELECT library_id, folder_path FROM media WHERE id = ?')
    .get(mediaId) as { library_id: number | bigint; folder_path: string } | undefined;
  if (!row) return false;
  return (
    getBlockingLockRule(
      rules,
      toNumber(row.library_id),
      String(row.folder_path ?? ''),
      unlockedKeys,
    ) !== null
  );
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
  const CHUNK = 400;
  for (let i = 0; i < mediaIds.length; i += CHUNK) {
    const slice = mediaIds.slice(i, i + CHUNK);
    const ph = slice.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT id, library_id, folder_path FROM media WHERE id IN (${ph})`)
      .all(...slice) as Array<{
      id: number | bigint;
      library_id: number | bigint;
      folder_path: string;
    }>;
    for (const r of rows) {
      if (
        !getBlockingLockRule(
          rules,
          toNumber(r.library_id),
          String(r.folder_path ?? ''),
          unlockedKeys,
        )
      ) {
        allowed.push(toNumber(r.id));
      }
    }
  }
  return allowed;
}

export type PrivacySqlMode =
  | { kind: 'global'; unlockedKeys?: ReadonlySet<string> | readonly string[] }
  | {
      kind: 'folder';
      targetLibraryId: number;
      targetFolderPath: string;
      unlockedKeys?: ReadonlySet<string> | readonly string[];
    }
  | {
      kind: 'locked_only';
      unlockedKeys?: ReadonlySet<string> | readonly string[];
    }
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
  // Fallback for synthetic DBs lacking catalog_folders.
  if (suppressed.length > 32) {
    const folderColumn = `${prefix}folder_path`;
    const paths: string[] = [];
    if (suppressed.some((rule) => !rule.caseInsensitive)) paths.push(`SELECT 0, ${folderColumn}`);
    if (suppressed.some((rule) => rule.caseInsensitive)) paths.push(`SELECT 1, lumina_privacy_fold(${folderColumn})`);
    return {
      clause: `NOT EXISTS (
        WITH RECURSIVE privacy_rules AS MATERIALIZED (
          SELECT value ->> 0 AS lib, value ->> 1 AS folded, value ->> 2 AS folder
          FROM json_each(?)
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
      params: [JSON.stringify(suppressed.map((rule) => [
        rule.libraryId,
        Number(Boolean(rule.caseInsensitive)),
        rule.caseInsensitive ? privacyCaseFold(rule.folderPath) : rule.folderPath,
      ]))],
    };
  }
  const parts: string[] = [];
  const params: Array<string | number> = [];

  for (const r of suppressed) {
    if (r.folderPath === '') {
      parts.push(`(${prefix}library_id != ?)`);
      params.push(r.libraryId);
    } else if (r.caseInsensitive) {
      parts.push(
        `NOT (${prefix}library_id = ? AND (lumina_privacy_fold(${prefix}folder_path) = lumina_privacy_fold(?) OR instr(lumina_privacy_fold(${prefix}folder_path), lumina_privacy_fold(?)) = 1))`,
      );
      params.push(r.libraryId, r.folderPath, `${r.folderPath}/`);
    } else {
      parts.push(
        `NOT (${prefix}library_id = ? AND (${prefix}folder_path = ? OR instr(${prefix}folder_path, ?) = 1))`,
      );
      params.push(r.libraryId, r.folderPath, `${r.folderPath}/`);
    }
  }

  return {
    clause: parts.join(' AND '),
    params,
  };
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
    return sealed || ((rule.isExcluded || rule.isLocked) &&
      !isPathCoveredByRule(mode.targetLibraryId, mode.targetFolderPath, rule));
  });

  if (suppressed.length === 0) return { clause: '', params: [] };

  const prefix = tableAlias ? `${tableAlias}.` : '';
  const blockedLibraries = new Set<number>();
  const exactRulesByLib = new Map<number, Set<string>>();
  const foldedRulesByLib = new Map<number, Set<string>>();

  for (const r of suppressed) {
    if (r.folderPath === '') {
      blockedLibraries.add(r.libraryId);
    }
  }
  for (const r of suppressed) {
    if (r.folderPath === '' || blockedLibraries.has(r.libraryId)) continue;
    if (r.caseInsensitive) {
      let set = foldedRulesByLib.get(r.libraryId);
      if (!set) {
        set = new Set<string>();
        foldedRulesByLib.set(r.libraryId, set);
      }
      set.add(privacyCaseFold(r.folderPath));
    } else {
      let set = exactRulesByLib.get(r.libraryId);
      if (!set) {
        set = new Set<string>();
        exactRulesByLib.set(r.libraryId, set);
      }
      set.add(r.folderPath);
    }
  }

  const affectedLibIds = Array.from(new Set([...exactRulesByLib.keys(), ...foldedRulesByLib.keys()]));
  const blockedFoldersByLib = new Map<number, string[]>();

  if (affectedLibIds.length > 0) {
    let folderRows: Array<{ library_id: number | bigint; folder_path: string }> | null = null;
    try {
      folderRows = db
        .prepare(
          'SELECT library_id, folder_path FROM catalog_folders WHERE library_id IN (SELECT value FROM json_each(?))',
        )
        .all(JSON.stringify(affectedLibIds)) as Array<{ library_id: number | bigint; folder_path: string }>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('no such table')) throw new FolderPrivacyUnavailableError(err);
      folderRows = null;
    }

    if (folderRows === null) {
      return buildLegacyPrivacySqlCondition(prefix, suppressed);
    }

    for (const row of folderRows) {
      const libId = toNumber(row.library_id);
      const fp = String(row.folder_path ?? '');
      if (!fp) continue;
      const exactSet = exactRulesByLib.get(libId);
      const foldedSet = foldedRulesByLib.get(libId);
      const matched =
        (exactSet !== undefined && matchesFolderRulePrefix(exactSet, fp)) ||
        (foldedSet !== undefined && matchesFolderRulePrefix(foldedSet, privacyCaseFold(fp)));
      if (matched) {
        let list = blockedFoldersByLib.get(libId);
        if (!list) {
          list = [];
          blockedFoldersByLib.set(libId, list);
        }
        list.push(fp);
      }
    }
  }

  const parts: string[] = [];
  const params: Array<string | number> = [];

  if (blockedLibraries.size === 1) {
    const [onlyLib] = blockedLibraries;
    parts.push(`(${prefix}library_id != ?)`);
    params.push(onlyLib);
  } else if (blockedLibraries.size > 1 && blockedLibraries.size <= 32) {
    const libs = Array.from(blockedLibraries);
    parts.push(`(${prefix}library_id NOT IN (${libs.map(() => '?').join(',')}))`);
    params.push(...libs);
  } else if (blockedLibraries.size > 32) {
    parts.push(`(${prefix}library_id NOT IN (SELECT value FROM json_each(?)))`);
    params.push(JSON.stringify(Array.from(blockedLibraries)));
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

  return {
    clause: parts.join(' AND '),
    params,
  };
}
