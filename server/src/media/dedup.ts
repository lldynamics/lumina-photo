import fs from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import { buildScopedMediaFilter, mapMediaRow, MEDIA_ITEM_SELECT } from '../db/queries.js';
import type {
  ClientDuplicateCheckItem,
  ClientDuplicateMatch,
  DuplicateGroup,
  DuplicateMediaItem,
  SimilarGroup,
} from '../types.js';
import { type DigestMismatch, COMPLETE_QUICK_HASH_MAX_BYTES, computeQuickHash, fileIdentity, fileMtimeMs, fileRevision } from './hash.js';
import { rootAvailable } from './libraryRoots.js';
import { resolveSafeMediaPath } from './osTrash.js';

export const computeFullHash = async (filePath: string) => (await fileIdentity(filePath)).hash;

export interface DuplicateMatchInfo {
  id: number;
  libraryName: string;
  folderPath: string;
  relPath: string;
  filename: string;
}

export interface DedupCheckResult {
  isDuplicate: boolean;
  quickHash: string;
  fullHash: string;
  contentKey: string;
  match: DuplicateMatchInfo | null;
}

export async function findDuplicateInLibrary(
  db: DatabaseSync,
  filePath: string,
  fileSize: number,
  precomputedQuickHash?: string,
  liveFile: string | null = null,
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
  opts?: {
    skipFullHashIfNoCandidates?: boolean;
    precomputedFullHash?: string;
    precomputedLiveFullHash?: string;
  },
): Promise<DedupCheckResult> {
  const quickHash = precomputedQuickHash ?? (await computeQuickHash(filePath, fileSize));
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'locked_only', unlockedKeys });
  const candidates = db
    .prepare(
      `SELECT m.id, l.name AS library_name, l.root_path, l.root_identity, m.rel_path, m.folder_path, m.filename, m.full_hash, m.indexed_file_revision, m.live_photo_rel_path, m.live_photo_size, lf.motion_hash, lf.mtime_ms AS motion_mtime, lf.file_revision AS motion_revision
       FROM media m JOIN libraries l ON l.id = m.library_id
       LEFT JOIN live_fingerprints lf ON lf.media_id = m.id
       WHERE m.deleted_at IS NULL AND m.file_size = ? AND m.quick_hash = ?
         AND (m.live_photo_rel_path IS NOT NULL) = ? ${scope.andSql}`,
    )
    .all(fileSize, quickHash, liveFile ? 1 : 0, ...scope.params);
  if (candidates.length === 0 && opts?.skipFullHashIfNoCandidates) {
    const preFull = opts.precomputedFullHash ?? '';
    const preLive = liveFile ? opts.precomputedLiveFullHash ?? '' : '';
    const contentKey = preFull ? (liveFile ? (preLive ? `${preFull}:${preLive}` : '') : preFull) : '';
    return { isDuplicate: false, quickHash, fullHash: preFull, contentKey, match: null };
  }
  const fullHash = opts?.precomputedFullHash ?? (await computeFullHash(filePath));
  const liveFullHash = liveFile ? (opts?.precomputedLiveFullHash ?? (await computeFullHash(liveFile))) : null;
  const contentKey = liveFullHash ? `${fullHash}:${liveFullHash}` : fullHash;
  for (const row of candidates) {
    if (row.full_hash && String(row.full_hash).toLowerCase() !== fullHash) continue;
    if (liveFullHash && row.motion_hash && String(row.motion_hash).toLowerCase() !== liveFullHash) continue;
    const identity = await storedIdentity(row, { allowRevisionFastPath: true });
    if (identity?.key === contentKey) {
      return {
        isDuplicate: true,
        quickHash,
        fullHash,
        contentKey,
        match: {
          id: toNumber(row.id),
          libraryName: String(row.library_name),
          folderPath: String(row.folder_path),
          relPath: String(row.rel_path),
          filename: String(row.filename),
        },
      };
    }
  }
  return { isDuplicate: false, quickHash, fullHash, contentKey, match: null };
}

async function storedIdentity(
  row: Record<string, unknown>,
  opts?: { allowRevisionFastPath?: boolean; signal?: AbortSignal; onMismatch?: DigestMismatch },
) {
  try {
    opts?.signal?.throwIfAborted();
    const root = String(row.root_path);
    if (!rootAvailable(root, row.root_identity)) return null;
    const primaryPath = resolveSafeMediaPath(root, String(row.rel_path));
    let hash: string;
    let stat: import('node:fs').BigIntStats;
    let freshlyHashed = false;
    const recordedHash = typeof row.full_hash === 'string' && row.full_hash ? row.full_hash.toLowerCase() : null;
    const recordedRevision = typeof row.indexed_file_revision === 'string' && row.indexed_file_revision ? row.indexed_file_revision : null;
    if (opts?.allowRevisionFastPath && recordedHash && recordedRevision) {
      const st = await fs.lstat(primaryPath, { bigint: true });
      const ageMs = Date.now() - Number(st.mtimeMs);
      if (
        st.isFile() &&
        st.nlink === 1n &&
        st.mtimeNs % 1_000_000n !== 0n &&
        ageMs > 2000 &&
        fileRevision(st) === recordedRevision
      ) {
        hash = recordedHash;
        stat = st;
      } else {
        const verified = await fileIdentity(primaryPath, false, opts?.signal);
        if (recordedHash !== verified.hash) return null;
        hash = verified.hash;
        stat = verified.stat;
      }
    } else {
      const verified = await fileIdentity(primaryPath, false, opts?.signal);
      if (recordedHash && recordedHash !== verified.hash) {
        opts?.onMismatch?.(toNumber(row.id), 'primary', recordedHash, verified.stat);
        return null;
      }
      hash = verified.hash;
      stat = verified.stat;
      freshlyHashed = !recordedHash;
    }

    let motionHash: string | null = null;
    let motionStat: import('node:fs').BigIntStats | null = null;
    if (row.live_photo_rel_path) {
      const motionPath = resolveSafeMediaPath(root, String(row.live_photo_rel_path));
      const recordedMotionHash = typeof row.motion_hash === 'string' && row.motion_hash ? row.motion_hash.toLowerCase() : null;
      const recordedMotionMtime = typeof row.motion_mtime === 'number' ? row.motion_mtime : null;
      const recordedMotionSize = row.live_photo_size == null ? null : toNumber(row.live_photo_size);
      if (opts?.allowRevisionFastPath && recordedMotionHash && recordedMotionMtime !== null && recordedMotionSize !== null) {
        const mst = await fs.lstat(motionPath, { bigint: true });
        const mAgeMs = Date.now() - Number(mst.mtimeMs);
        if (
          mst.isFile() &&
          mst.nlink === 1n &&
          mst.mtimeNs % 1_000_000n !== 0n &&
          mAgeMs > 2000 &&
          fileRevision(mst) === row.motion_revision &&
          Number(mst.size) === recordedMotionSize &&
          Math.abs(fileMtimeMs(mst) - recordedMotionMtime) < 0.001
        ) {
          motionHash = recordedMotionHash;
          motionStat = mst;
        }
      }
      if (!motionHash || !motionStat) {
        const verifiedMotion = await fileIdentity(motionPath, false, opts?.signal);
        if (recordedMotionHash && recordedMotionHash !== verifiedMotion.hash) {
          opts?.onMismatch?.(toNumber(row.id), 'motion', recordedMotionHash, verifiedMotion.stat);
          return null;
        }
        motionHash = verifiedMotion.hash;
        motionStat = verifiedMotion.stat;
      }
    }
    return {
      key: motionHash ? `${hash}:${motionHash}` : hash,
      physical: motionStat ? `${stat.dev}:${stat.ino}/${motionStat.dev}:${motionStat.ino}` : `${stat.dev}:${stat.ino}`,
      backfillHash: freshlyHashed ? hash : null,
      backfillRevision: freshlyHashed ? fileRevision(stat) : null,
    };
  } catch (err) {
    if (opts?.signal?.aborted) throw err;
    return null;
  }
}

// Call only after resolving the ID within the requesting account or watcher's scope.
// Reuse the duplicate checker's file validation and backfill only an unchanged scan revision.
export async function verifyMediaIdentity(db: DatabaseSync, id: number, signal?: AbortSignal, onMismatch?: DigestMismatch) {
  const select = db.prepare(`SELECT m.id, m.library_id, m.rel_path, m.indexed_file_revision, m.full_hash,
      m.live_photo_rel_path, m.live_photo_size, lf.motion_hash, l.root_path, l.root_identity
    FROM media m JOIN libraries l ON l.id=m.library_id
    LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
    WHERE m.id=? AND m.deleted_at IS NULL AND m.missing_since IS NULL`);
  const row = select.get(id);
  if (!row?.indexed_file_revision) return null;
  const identity = await storedIdentity(row, { signal, onMismatch });
  if (!identity || signal?.aborted || (identity.backfillRevision && row.indexed_file_revision !== identity.backfillRevision)) return null;
  const current = select.get(id);
  if (!current || Object.keys(row).some(k => row[k] !== current[k])) return null;
  if (identity.backfillHash) {
    try {
      db.prepare('UPDATE media SET full_hash=? WHERE id=? AND indexed_file_revision=? AND full_hash IS NULL')
        .run(identity.backfillHash, id, row.indexed_file_revision);
    } catch { /* A read-only catalog can still return the verified result. */ }
  }
  return identity.key;
}

const QUICK_HASH_RE = /^\d+:[0-9a-f]{32}$/;
const FULL_HASH_RE = /^[0-9a-f]{64}$/;

export async function checkClientDuplicates(
  db: DatabaseSync,
  items: readonly ClientDuplicateCheckItem[],
  allowedLibraryIds?: number[] | null,
  unlockedKeys?: ReadonlySet<string> | readonly string[],
  isMediaAllowed?: (mediaId: number) => boolean,
): Promise<{ duplicates: ClientDuplicateMatch[]; needFullHashKeys: string[] }> {
  if (items.length === 0) return { duplicates: [], needFullHashKeys: [] };
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, { kind: 'locked_only', unlockedKeys });
  const selectSingleCandidates = db.prepare(
    `SELECT m.id, l.name AS library_name, l.root_path, l.root_identity, m.rel_path, m.folder_path, m.filename, m.full_hash, m.indexed_file_revision, m.live_photo_rel_path
     FROM media m JOIN libraries l ON l.id = m.library_id
     WHERE m.deleted_at IS NULL AND m.file_size = ? AND m.quick_hash = ?
       AND m.live_photo_rel_path IS NULL ${scope.andSql}`,
  );
  const selectLiveCandidates = db.prepare(
    `SELECT m.id, l.name AS library_name, l.root_path, l.root_identity, m.rel_path, m.folder_path, m.filename, m.full_hash, m.indexed_file_revision, m.live_photo_rel_path, m.live_photo_size, lf.motion_hash, lf.mtime_ms AS motion_mtime, lf.file_revision AS motion_revision
     FROM media m JOIN libraries l ON l.id = m.library_id
     LEFT JOIN live_fingerprints lf ON lf.media_id = m.id
     WHERE m.deleted_at IS NULL AND m.file_size = ? AND m.quick_hash = ?
       AND m.live_photo_rel_path IS NOT NULL AND m.live_photo_size = ? ${scope.andSql}`,
  );

  const identityCache = new Map<number, Promise<Awaited<ReturnType<typeof storedIdentity>>>>();
  const resolveIdentity = (row: Record<string, unknown>) => {
    const id = toNumber(row.id);
    let pending = identityCache.get(id);
    if (!pending) {
      pending = storedIdentity(row, { allowRevisionFastPath: true });
      identityCache.set(id, pending);
    }
    return pending;
  };

  interface CheckOutcome {
    duplicate?: ClientDuplicateMatch;
    needFullKey?: string;
  }
  const outcomes = new Array<CheckOutcome | undefined>(items.length);
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      const item = items[idx];
      if (
        !item ||
        typeof item.key !== 'string' ||
        !item.key ||
        typeof item.filename !== 'string' ||
        !Number.isSafeInteger(item.fileSize) ||
        item.fileSize <= 0 ||
        typeof item.quickHash !== 'string' ||
        !QUICK_HASH_RE.test(item.quickHash)
      ) {
        continue;
      }
      if (!item.quickHash.startsWith(`${item.fileSize}:`)) continue;

      const isLive = item.liveFileSize !== undefined || item.liveQuickHash !== undefined || item.liveFullHash !== undefined;
      let liveFileSize: number | null = null;
      let liveQuickHash: string | null = null;
      if (isLive) {
        if (
          !Number.isSafeInteger(item.liveFileSize) ||
          (item.liveFileSize ?? 0) <= 0 ||
          typeof item.liveQuickHash !== 'string' ||
          !QUICK_HASH_RE.test(item.liveQuickHash) ||
          !item.liveQuickHash.startsWith(`${item.liveFileSize}:`)
        ) {
          continue;
        }
        liveFileSize = item.liveFileSize!;
        liveQuickHash = item.liveQuickHash;
      }

      const fullHash = typeof item.fullHash === 'string' && FULL_HASH_RE.test(item.fullHash.toLowerCase())
        ? item.fullHash.toLowerCase()
        : null;
      const liveFullHash = typeof item.liveFullHash === 'string' && FULL_HASH_RE.test(item.liveFullHash.toLowerCase())
        ? item.liveFullHash.toLowerCase()
        : null;

      const candidates = (isLive
        ? selectLiveCandidates.all(item.fileSize, item.quickHash, liveFileSize!, ...scope.params)
        : selectSingleCandidates.all(item.fileSize, item.quickHash, ...scope.params)) as Array<Record<string, unknown>>;
      if (candidates.length === 0) continue;

      if (!fullHash || (isLive && !liveFullHash)) {
        // Stage 1 probe: only ask client for full SHA-256 if at least one authorized, online candidate exists.
        let hasOnlineCandidate = false;
        for (const row of candidates) {
          const id = toNumber(row.id);
          if (isMediaAllowed && !isMediaAllowed(id)) continue;
          const root = String(row.root_path);
          if (!rootAvailable(root, row.root_identity)) continue;
          if (isLive && liveQuickHash && row.live_photo_rel_path) {
            try {
              const liveAbs = resolveSafeMediaPath(root, String(row.live_photo_rel_path));
              const qh = await computeQuickHash(liveAbs, liveFileSize!);
              if (qh !== liveQuickHash) continue;
            } catch {
              continue;
            }
          }
          hasOnlineCandidate = true;
          break;
        }
        if (hasOnlineCandidate) outcomes[idx] = { needFullKey: item.key };
        continue;
      }

      const expectedKey = isLive ? `${fullHash}:${liveFullHash}` : fullHash;
      for (const row of candidates) {
        const id = toNumber(row.id);
        if (isMediaAllowed && !isMediaAllowed(id)) continue;
        if (row.full_hash && String(row.full_hash).toLowerCase() !== fullHash) continue;
        if (isLive && row.motion_hash && String(row.motion_hash).toLowerCase() !== liveFullHash) continue;
        const identity = await resolveIdentity(row);
        if (identity?.key === expectedKey && (!isMediaAllowed || isMediaAllowed(id))) {
          outcomes[idx] = {
            duplicate: {
              key: item.key,
              filename: item.filename,
              fileSize: item.fileSize + (liveFileSize ?? 0),
              existingMediaId: id,
              existingLibrary: String(row.library_name),
              existingPath: String(row.rel_path),
            },
          };
          break;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));

  const duplicates: ClientDuplicateMatch[] = [];
  const needFullHashKeys: string[] = [];
  for (const outcome of outcomes) {
    if (outcome?.duplicate) duplicates.push(outcome.duplicate);
    else if (outcome?.needFullKey) needFullHashKeys.push(outcome.needFullKey);
  }
  return { duplicates, needFullHashKeys };
}

export async function verifyDuplicateGroupsInLibrary(
  db: DatabaseSync,
  limit = 50,
  allowedLibraryIds?: number[] | null,
  signal?: AbortSignal,
): Promise<DuplicateGroup[]> {
  signal?.throwIfAborted();
  const scope = buildScopedMediaFilter(db, '', allowedLibraryIds);
  const mScope = buildScopedMediaFilter(db, 'm', allowedLibraryIds);
  const candidateGroups = db
    .prepare(
      `SELECT quick_hash, file_size, COUNT(*) AS cnt FROM media
       WHERE deleted_at IS NULL AND quick_hash IS NOT NULL AND file_size > 0 ${scope.andSql}
       GROUP BY quick_hash, file_size HAVING cnt > 1
       ORDER BY (file_size * (cnt - 1)) DESC, quick_hash, file_size`,
    )
    .all(...scope.params);
  const selectItems = db.prepare(
    `SELECT ${MEDIA_ITEM_SELECT}, m.rel_path, m.folder_path, m.full_hash, m.indexed_file_revision,
            m.live_photo_rel_path, m.live_photo_size, lf.motion_hash, lf.mtime_ms AS motion_mtime, lf.file_revision AS motion_revision,
            l.root_path, l.root_identity, l.name AS library_name
     FROM media m
     JOIN libraries l ON l.id = m.library_id
     LEFT JOIN live_fingerprints lf ON lf.media_id = m.id
     WHERE m.deleted_at IS NULL AND m.quick_hash = ? AND m.file_size = ? ${mScope.andSql}
     ORDER BY m.is_favorite DESC, m.rating DESC, m.taken_at_ts ASC, m.id ASC`,
  );
  const backfillHashStmt = db.prepare(
    `UPDATE media SET full_hash = ? WHERE id = ? AND indexed_file_revision = ? AND full_hash IS NULL AND deleted_at IS NULL`,
  );

  const verifiedGroups: DuplicateGroup[] = [];
  const score = (group: DuplicateGroup) => group.fileSize * (group.count - 1);
  for (const g of candidateGroups) {
    signal?.throwIfAborted();
    if (verifiedGroups.length >= limit && toNumber(g.file_size) * (toNumber(g.cnt) - 1) <= score(verifiedGroups[limit - 1])) break;
    const quickHash = String(g.quick_hash);
    const fileSize = toNumber(g.file_size);
    const rows = selectItems.all(quickHash, fileSize, ...mScope.params) as Array<Record<string, unknown>>;
    const identities = new Array<Awaited<ReturnType<typeof storedIdentity>>>(rows.length);
    let nextRowIdx = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, rows.length) }, async () => {
        while (nextRowIdx < rows.length) {
          signal?.throwIfAborted();
          const idx = nextRowIdx++;
          identities[idx] = await storedIdentity(rows[idx], { allowRevisionFastPath: true, signal });
        }
      }),
    );

    const byFullHash = new Map<string, DuplicateMediaItem[]>();
    const physicalFiles = new Set<string>();
    for (let idx = 0; idx < rows.length; idx++) {
      const identity = identities[idx];
      if (!identity) continue;
      const row = rows[idx];
      if (identity.backfillHash && identity.backfillRevision && row.indexed_file_revision === identity.backfillRevision) {
        try {
          backfillHashStmt.run(identity.backfillHash, toNumber(row.id), identity.backfillRevision);
        } catch { /* ignore best-effort backfill contention */ }
      }
      if (physicalFiles.has(identity.physical)) continue;
      physicalFiles.add(identity.physical);
      const list = byFullHash.get(identity.key) ?? [];
      list.push({ ...mapMediaRow(row), relPath: String(row.rel_path), folderPath: String(row.folder_path), libraryName: String(row.library_name) });
      byFullHash.set(identity.key, list);
    }

    let added = false;
    for (const [fullHash, items] of byFullHash.entries()) {
      if (items.length > 1) {
        verifiedGroups.push({ quickHash, fullHash, fileSize, count: items.length, items });
        added = true;
      }
    }
    if (added) {
      verifiedGroups.sort((a, b) => score(b) - score(a));
      if (verifiedGroups.length > limit) verifiedGroups.length = limit;
    }
  }
  return verifiedGroups;
}

function countBits32(value: number): number {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return Math.imul((value + (value >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

function extractHashChunk(high: number, low: number, bitStart: number, width: number): number {
  const mask = (1 << width) - 1;
  if (bitStart + width <= 32) return (low >>> bitStart) & mask;
  if (bitStart >= 32) return (high >>> (bitStart - 32)) & mask;
  const lowBits = 32 - bitStart;
  return ((low >>> bitStart) | ((high & ((1 << (width - lowBits)) - 1)) << lowBits)) & mask;
}

export const SIMILAR_CANDIDATE_LIMIT = 50_000;
export const SIMILAR_NEIGHBORS = 249;
const HEX16_RE = /^[0-9a-fA-F]{16}$/;

function mihConfigForDistance(maxDistance: number): { widths: number[]; radius: 0 | 1 } | null {
  if (maxDistance < 0 || maxDistance > 13) return null;
  if (maxDistance <= 3) return { widths: [16, 16, 16, 16], radius: 0 };
  if (maxDistance <= 9) return { widths: [13, 13, 13, 13, 12], radius: 1 };
  if (maxDistance <= 11) return { widths: [11, 11, 11, 11, 10, 10], radius: 1 };
  // 7 disjoint chunks with radius 1: pigeonhole guarantees exact recall up to 7 * 2 - 1 = 13 bits.
  return { widths: [10, 9, 9, 9, 9, 9, 9], radius: 1 };
}

function prepareSimilarCandidates(db: DatabaseSync, allowedLibraryIds?: number[] | null) {
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds);
  const rows = db
    .prepare(
      `SELECT m.id, m.phash, m.file_size, m.quick_hash, m.full_hash, m.live_photo_rel_path FROM media m
       WHERE m.deleted_at IS NULL AND m.media_type = 'photo' AND m.phash IS NOT NULL AND LENGTH(m.phash) = 16 ${scope.andSql}
       ORDER BY m.taken_at_ts DESC, m.id DESC LIMIT ${SIMILAR_CANDIDATE_LIMIT}`,
    )
    .all(...scope.params) as Array<Record<string, unknown>>;

  const rawCount = rows.length;
  const ids = new Array<number>(rawCount);
  const highs = new Uint32Array(rawCount);
  const lows = new Uint32Array(rawCount);
  const phashHexes = new Array<string>(rawCount);
  const primaryKeys = new Array<string | null>(rawCount);
  const isLive = new Uint8Array(rawCount);

  let n = 0;
  for (const r of rows) {
    const hex = String(r.phash);
    if (!HEX16_RE.test(hex)) continue;
    const size = toNumber(r.file_size);
    ids[n] = toNumber(r.id);
    highs[n] = Number.parseInt(hex.slice(0, 8), 16) >>> 0;
    lows[n] = Number.parseInt(hex.slice(8), 16) >>> 0;
    phashHexes[n] = hex;
    primaryKeys[n] =
      r.quick_hash && size <= COMPLETE_QUICK_HASH_MAX_BYTES
        ? `quick:${size}:${r.quick_hash}`
        : r.full_hash
          ? `full:${size}:${r.full_hash}`
          : null;
    isLive[n] = r.live_photo_rel_path ? 1 : 0;
    n++;
  }

  let selectMotionHashStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  const liveExactCache = new Map<number, string | null>();
  const resolveExactKey = (idx: number): string | null => {
    const primary = primaryKeys[idx];
    if (!primary || !isLive[idx]) return primary;
    const mediaId = ids[idx];
    if (liveExactCache.has(mediaId)) return liveExactCache.get(mediaId) ?? null;
    selectMotionHashStmt ??= db.prepare('SELECT motion_hash FROM live_fingerprints WHERE media_id = ?');
    const row = selectMotionHashStmt.get(mediaId) as { motion_hash?: unknown } | undefined;
    const exact = row?.motion_hash ? `${primary}:motion:${String(row.motion_hash)}` : null;
    liveExactCache.set(mediaId, exact);
    return exact;
  };

  return { n, ids, highs, lows, phashHexes, resolveExactKey };
}

function hydrateSimilarClusters(
  db: DatabaseSync,
  rawClusters: Array<{ anchorIdx: number; memberIndices: number[]; worstDist: number }>,
  ids: number[],
  phashHexes: string[],
): SimilarGroup[] {
  if (rawClusters.length === 0) return [];
  const winIds = Array.from(new Set(rawClusters.flatMap((c) => c.memberIndices.map((idx) => ids[idx]))));
  const itemRows = db
    .prepare(
      `SELECT ${MEDIA_ITEM_SELECT}, m.rel_path, m.folder_path, l.name AS library_name
       FROM media m JOIN libraries l ON l.id = m.library_id WHERE m.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(winIds)) as Array<Record<string, unknown>>;

  const itemById = new Map<number, DuplicateMediaItem>();
  for (const r of itemRows) {
    const item: DuplicateMediaItem = {
      ...mapMediaRow(r),
      relPath: String(r.rel_path),
      folderPath: String(r.folder_path),
      libraryName: String(r.library_name),
    };
    itemById.set(item.id, item);
  }

  const groups: SimilarGroup[] = [];
  for (const c of rawClusters) {
    const items = c.memberIndices.map((idx) => itemById.get(ids[idx])).filter((x): x is DuplicateMediaItem => Boolean(x));
    if (items.length < 2) continue;
    items.sort((a, b) => {
      if (a.isFavorite !== b.isFavorite) return a.isFavorite ? -1 : 1;
      if (b.rating !== a.rating) return b.rating - a.rating;
      return b.width * b.height - a.width * a.height || b.fileSize - a.fileSize;
    });
    groups.push({
      groupId: `${ids[c.anchorIdx]}-${phashHexes[c.anchorIdx]}`,
      anchorPhash: phashHexes[c.anchorIdx],
      maxDistance: c.worstDist,
      count: items.length,
      items,
    });
  }
  return groups;
}

/** Groups visually similar / burst photos using 64-bit dHash with exact Multi-Index Hashing (MIH up to distance 13). */
export function findSimilarGroupsInLibrary(
  db: DatabaseSync,
  maxDistance = 8,
  limit = 50,
  allowedLibraryIds?: number[] | null,
): SimilarGroup[] {
  const { n, ids, highs, lows, phashHexes, resolveExactKey } = prepareSimilarCandidates(db, allowedLibraryIds);
  if (n < 2) return [];

  const rawClusters: Array<{ anchorIdx: number; memberIndices: number[]; worstDist: number }> = [];
  const visited = new Uint8Array(n);
  const acceptCluster = (anchorIdx: number, cluster: number[], worstDist: number) => {
    if (cluster.length <= 1) return;
    const anchorExact = resolveExactKey(anchorIdx);
    if (anchorExact && cluster.every((k) => resolveExactKey(k) === anchorExact)) {
      if (worstDist === 0) for (const k of cluster) visited[k] = 1;
      return;
    }
    for (const k of cluster) visited[k] = 1;
    rawClusters.push({ anchorIdx, memberIndices: cluster, worstDist });
  };

  const mih = n > 256 ? mihConfigForDistance(maxDistance) : null;
  if (mih) {
    let bitPos = 0;
    const chunks = mih.widths.map((width) => {
      const ch = { start: bitPos, width, table: new Array<number[] | undefined>(1 << width) };
      bitPos += width;
      return ch;
    });

    for (let i = 0; i < n; i++) {
      for (const ch of chunks) {
        const key = extractHashChunk(highs[i], lows[i], ch.start, ch.width);
        (ch.table[key] ??= []).push(i);
      }
    }

    const seenStamp = new Int32Array(n);
    let stamp = 0;
    for (let i = 0; i < n && rawClusters.length < limit; i++) {
      if (visited[i]) continue;
      stamp++;
      const [hi, lo] = [highs[i], lows[i]];
      const cluster = [i];
      let worstDist = 0;
      const checkBucket = (bucket: number[] | undefined) => {
        if (!bucket) return;
        for (const j of bucket) {
          if (j <= i || visited[j] || seenStamp[j] === stamp) continue;
          seenStamp[j] = stamp;
          const dist = countBits32((hi ^ highs[j]) >>> 0) + countBits32((lo ^ lows[j]) >>> 0);
          if (dist <= maxDistance) {
            cluster.push(j);
            if (dist > worstDist) worstDist = dist;
          }
        }
      };
      for (const ch of chunks) {
        const key = extractHashChunk(hi, lo, ch.start, ch.width);
        checkBucket(ch.table[key]);
        if (mih.radius === 1) for (let bit = 0; bit < ch.width; bit++) checkBucket(ch.table[key ^ (1 << bit)]);
      }
      acceptCluster(i, cluster, worstDist);
    }
  } else {
    for (let i = 0; i < n && rawClusters.length < limit; i++) {
      if (visited[i]) continue;
      const [hi, lo] = [highs[i], lows[i]];
      const cluster = [i];
      let worstDist = 0;
      for (let j = i + 1; j < n; j++) {
        if (visited[j]) continue;
        const dist = countBits32((hi ^ highs[j]) >>> 0) + countBits32((lo ^ lows[j]) >>> 0);
        if (dist <= maxDistance) {
          cluster.push(j);
          if (dist > worstDist) worstDist = dist;
        }
      }
      acceptCluster(i, cluster, worstDist);
    }
  }

  return hydrateSimilarClusters(db, rawClusters, ids, phashHexes);
}

/** Cooperative async variant of findSimilarGroupsInLibrary that yields to the event loop and honors AbortSignal. */
export async function findSimilarGroupsInLibraryAsync(
  db: DatabaseSync,
  maxDistance = 8,
  limit = 50,
  allowedLibraryIds?: number[] | null,
  signal?: AbortSignal,
): Promise<SimilarGroup[]> {
  signal?.throwIfAborted();
  const { n, ids, highs, lows, phashHexes, resolveExactKey } = prepareSimilarCandidates(db, allowedLibraryIds);
  if (n < 2) return [];

  const rawClusters: Array<{ anchorIdx: number; memberIndices: number[]; worstDist: number }> = [];
  const visited = new Uint8Array(n);
  const acceptCluster = (anchorIdx: number, cluster: number[], worstDist: number) => {
    if (cluster.length <= 1) return;
    const anchorExact = resolveExactKey(anchorIdx);
    if (anchorExact && cluster.every((k) => resolveExactKey(k) === anchorExact)) {
      if (worstDist === 0) for (const k of cluster) visited[k] = 1;
      return;
    }
    for (const k of cluster) visited[k] = 1;
    rawClusters.push({ anchorIdx, memberIndices: cluster, worstDist });
  };

  let sliceStart = performance.now();
  const maybeYield = async () => {
    signal?.throwIfAborted();
    if (performance.now() - sliceStart >= 12) {
      await new Promise<void>((r) => setImmediate(r));
      signal?.throwIfAborted();
      sliceStart = performance.now();
    }
  };

  const mih = n > 256 ? mihConfigForDistance(maxDistance) : null;
  if (mih) {
    let bitPos = 0;
    const chunks = mih.widths.map((width) => {
      const ch = { start: bitPos, width, table: new Array<number[] | undefined>(1 << width) };
      bitPos += width;
      return ch;
    });

    for (let i = 0; i < n; i++) {
      for (const ch of chunks) {
        const key = extractHashChunk(highs[i], lows[i], ch.start, ch.width);
        (ch.table[key] ??= []).push(i);
      }
      if ((i & 1023) === 1023) await maybeYield();
    }

    const seenStamp = new Int32Array(n);
    let stamp = 0;
    for (let i = 0; i < n && rawClusters.length < limit; i++) {
      if (visited[i]) continue;
      stamp++;
      const [hi, lo] = [highs[i], lows[i]];
      const cluster = [i];
      let worstDist = 0;
      const checkBucket = (bucket: number[] | undefined) => {
        if (!bucket) return;
        for (const j of bucket) {
          if (j <= i || visited[j] || seenStamp[j] === stamp) continue;
          seenStamp[j] = stamp;
          const dist = countBits32((hi ^ highs[j]) >>> 0) + countBits32((lo ^ lows[j]) >>> 0);
          if (dist <= maxDistance) {
            cluster.push(j);
            if (dist > worstDist) worstDist = dist;
          }
        }
      };
      for (const ch of chunks) {
        const key = extractHashChunk(hi, lo, ch.start, ch.width);
        checkBucket(ch.table[key]);
        if (mih.radius === 1) for (let bit = 0; bit < ch.width; bit++) checkBucket(ch.table[key ^ (1 << bit)]);
      }
      acceptCluster(i, cluster, worstDist);
      if ((i & 63) === 63) await maybeYield();
    }
  } else {
    for (let i = 0; i < n && rawClusters.length < limit; i++) {
      if (visited[i]) continue;
      const [hi, lo] = [highs[i], lows[i]];
      const cluster = [i];
      let worstDist = 0;
      for (let j = i + 1; j < n; j++) {
        if (visited[j]) continue;
        const dist = countBits32((hi ^ highs[j]) >>> 0) + countBits32((lo ^ lows[j]) >>> 0);
        if (dist <= maxDistance) {
          cluster.push(j);
          if (dist > worstDist) worstDist = dist;
        }
      }
      acceptCluster(i, cluster, worstDist);
      if ((i & 31) === 31) await maybeYield();
    }
  }

  return hydrateSimilarClusters(db, rawClusters, ids, phashHexes);
}
