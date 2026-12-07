import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';
import {
  buildScopedMediaFilter,
  mapMediaRow,
  MEDIA_ITEM_SELECT,
} from '../db/queries.js';
import type {
  DuplicateGroup,
  DuplicateMediaItem,
  SimilarGroup,
} from '../types.js';
import { rootAvailable } from './libraryRoots.js';
import { COMPLETE_QUICK_HASH_MAX_BYTES, computeQuickHash, fileIdentity } from './hash.js';
import { resolveSafeMediaPath } from './osTrash.js';

export async function computeFullHash(filePath: string): Promise<string> {
  return (await fileIdentity(filePath)).hash;
}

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
  opts?: { skipFullHashIfNoCandidates?: boolean },
): Promise<DedupCheckResult> {
  const quickHash = precomputedQuickHash ?? await computeQuickHash(filePath, fileSize);
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds, {
    kind: 'locked_only',
    unlockedKeys,
  });
  const candidates = db.prepare(`
    SELECT m.id, l.name AS library_name, l.root_path, l.root_identity, m.rel_path, m.folder_path, m.filename,
           m.full_hash, m.live_photo_rel_path
    FROM media m JOIN libraries l ON l.id = m.library_id
    WHERE m.deleted_at IS NULL AND m.file_size = ? AND m.quick_hash = ?
      AND (m.live_photo_rel_path IS NOT NULL) = ? ${scope.andSql}
  `).all(fileSize, quickHash, liveFile ? 1 : 0, ...scope.params);
  if (candidates.length === 0 && opts?.skipFullHashIfNoCandidates) {
    return {
      isDuplicate: false,
      quickHash,
      fullHash: '',
      contentKey: '',
      match: null,
    };
  }
  const fullHash = await computeFullHash(filePath);
  const contentKey = liveFile ? fullHash + ':' + await computeFullHash(liveFile) : fullHash;
  for (const row of candidates) {
    const identity = await storedIdentity(row);
    if (identity?.key === contentKey) {
      return { isDuplicate: true, quickHash, fullHash, contentKey, match: {
        id: toNumber(row.id), libraryName: String(row.library_name), folderPath: String(row.folder_path),
        relPath: String(row.rel_path), filename: String(row.filename),
      } };
    }
  }
  return { isDuplicate: false, quickHash, fullHash, contentKey, match: null };
}

async function storedIdentity(row: Record<string, unknown>) {
  try {
    const root = String(row.root_path);
    if (!rootAvailable(root, row.root_identity)) return null;
    const primary = resolveSafeMediaPath(root, String(row.rel_path));
    const { hash, stat } = await fileIdentity(primary);
    // Duplicate discovery reads the current filesystem. It cannot assign those bytes to
    // a different indexed revision or change the catalog's existing identity.
    if (row.full_hash && row.full_hash !== hash) return null;
    const live = row.live_photo_rel_path ? resolveSafeMediaPath(root, String(row.live_photo_rel_path)) : null;
    const motion = live ? await fileIdentity(live) : null;
    const key = motion ? `${hash}:${motion.hash}` : hash;
    const physical = motion ? `${stat.dev}:${stat.ino}/${motion.stat.dev}:${motion.stat.ino}` : `${stat.dev}:${stat.ino}`;
    return { key, physical };
  } catch {
    return null;
  }
}

export async function verifyDuplicateGroupsInLibrary(
  db: DatabaseSync,
  limit = 50,
  allowedLibraryIds?: number[] | null,
): Promise<DuplicateGroup[]> {
  const scope = buildScopedMediaFilter(db, '', allowedLibraryIds);
  const mScope = buildScopedMediaFilter(db, 'm', allowedLibraryIds);

  const candidateGroups = db
    .prepare(
      `
      SELECT quick_hash, file_size, COUNT(*) AS cnt
      FROM media
      WHERE deleted_at IS NULL AND quick_hash IS NOT NULL AND file_size > 0 ${scope.andSql}
      GROUP BY quick_hash, file_size
      HAVING cnt > 1
      ORDER BY (file_size * (cnt - 1)) DESC, quick_hash, file_size
      `,
    )
    .all(...scope.params);

  const selectItems = db.prepare(
    `
    SELECT ${MEDIA_ITEM_SELECT}, m.rel_path, m.folder_path, m.full_hash, m.live_photo_rel_path, l.root_path, l.root_identity, l.name AS library_name
    FROM media m
    JOIN libraries l ON l.id = m.library_id
    WHERE m.deleted_at IS NULL AND m.quick_hash = ? AND m.file_size = ? ${mScope.andSql}
    ORDER BY m.is_favorite DESC, m.rating DESC, m.taken_at_ts ASC, m.id ASC
    `,
  );
  const verifiedGroups: DuplicateGroup[] = [];

  const score = (group: DuplicateGroup) => group.fileSize * (group.count - 1);
  for (const g of candidateGroups) {
    const upperBound = toNumber(g.file_size) * (toNumber(g.cnt) - 1);
    if (verifiedGroups.length >= limit && upperBound <= score(verifiedGroups[limit - 1])) break;
    const quickHash = String(g.quick_hash);
    const fileSize = toNumber(g.file_size);
    const rows = selectItems.all(
      quickHash,
      fileSize,
      ...mScope.params,
    ) as Array<Record<string, unknown>>;

    const identities = new Array<Awaited<ReturnType<typeof storedIdentity>>>(rows.length);
    let nextRowIdx = 0;
    const workerCount = Math.min(4, rows.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextRowIdx < rows.length) {
          const idx = nextRowIdx++;
          identities[idx] = await storedIdentity(rows[idx]);
        }
      }),
    );

    const byFullHash = new Map<string, DuplicateMediaItem[]>();
    const physicalFiles = new Set<string>();
    for (let idx = 0; idx < rows.length; idx++) {
      const identity = identities[idx];
      if (!identity || physicalFiles.has(identity.physical)) continue;
      physicalFiles.add(identity.physical);
      const row = rows[idx];
      const fullHash = identity.key;

      const item: DuplicateMediaItem = {
        ...mapMediaRow(row),
        relPath: String(row.rel_path),
        folderPath: String(row.folder_path),
        libraryName: String(row.library_name),
      };
      const list = byFullHash.get(fullHash) ?? [];
      list.push(item);
      byFullHash.set(fullHash, list);
    }

    let added = false;
    for (const [fullHash, items] of byFullHash.entries()) {
      if (items.length > 1) {
        verifiedGroups.push({
          quickHash,
          fullHash,
          fileSize,
          count: items.length,
          items,
        });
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
  // Count set bits in pairs, then nibbles, then sum all four byte counts.
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  value = (value + (value >>> 4)) & 0x0f0f0f0f;
  return Math.imul(value, 0x01010101) >>> 24;
}

function extractHashChunk(high: number, low: number, bitStart: number, width: number): number {
  const mask = (1 << width) - 1;
  if (bitStart + width <= 32) {
    return (low >>> bitStart) & mask;
  }
  if (bitStart >= 32) {
    return (high >>> (bitStart - 32)) & mask;
  }
  const lowBits = 32 - bitStart;
  const highBits = width - lowBits;
  return ((low >>> bitStart) | ((high & ((1 << highBits) - 1)) << lowBits)) & mask;
}

/**
 * Groups visually similar / burst photos using 64-bit dHash perceptual fingerprints
 * with exact Multi-Index Hashing (MIH) and two-phase metadata hydration,
 * excluding byte-identical files (already covered by exact duplicates).
 */
export const SIMILAR_CANDIDATE_LIMIT = 50_000;
export const SIMILAR_NEIGHBORS = 249;
const HEX16_RE = /^[0-9a-fA-F]{16}$/;

export function findSimilarGroupsInLibrary(
  db: DatabaseSync,
  maxDistance = 8,
  limit = 50,
  allowedLibraryIds?: number[] | null,
): SimilarGroup[] {
  const scope = buildScopedMediaFilter(db, 'm', allowedLibraryIds);

  // Phase 1: fetch lightweight fingerprint columns only (defer live_fingerprints lookup to matched clusters)
  const rows = db
    .prepare(
      `
      SELECT m.id, m.phash, m.file_size, m.quick_hash, m.full_hash, m.live_photo_rel_path
      FROM media m
      WHERE m.deleted_at IS NULL
        AND m.media_type = 'photo'
        AND m.phash IS NOT NULL
        AND LENGTH(m.phash) = 16
        ${scope.andSql}
      ORDER BY m.taken_at_ts DESC, m.id DESC
      LIMIT ${SIMILAR_CANDIDATE_LIMIT}
      `,
    )
    .all(...scope.params) as Array<Record<string, unknown>>;

  const rawCount = rows.length;
  if (rawCount < 2) return [];

  const ids = new Array<number>(rawCount);
  const highs = new Uint32Array(rawCount);
  const lows = new Uint32Array(rawCount);
  const phashHexes = new Array<string>(rawCount);
  const primaryKeys = new Array<string | null>(rawCount);
  const isLive = new Uint8Array(rawCount);

  let n = 0;
  for (let i = 0; i < rawCount; i++) {
    const r = rows[i];
    const hex = String(r.phash);
    if (!HEX16_RE.test(hex)) continue;

    const size = toNumber(r.file_size);
    const primaryKey =
      r.quick_hash && size <= COMPLETE_QUICK_HASH_MAX_BYTES
        ? `quick:${size}:${r.quick_hash}`
        : r.full_hash
          ? `full:${size}:${r.full_hash}`
          : null;

    ids[n] = toNumber(r.id);
    highs[n] = Number.parseInt(hex.slice(0, 8), 16) >>> 0;
    lows[n] = Number.parseInt(hex.slice(8), 16) >>> 0;
    phashHexes[n] = hex;
    primaryKeys[n] = primaryKey;
    isLive[n] = r.live_photo_rel_path ? 1 : 0;
    n++;
  }

  if (n < 2) return [];

  let selectMotionHashStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  const liveExactCache = new Map<number, string | null>();
  const resolveExactKey = (idx: number): string | null => {
    const primary = primaryKeys[idx];
    if (!primary) return null;
    if (!isLive[idx]) return primary;
    const mediaId = ids[idx];
    if (liveExactCache.has(mediaId)) return liveExactCache.get(mediaId) ?? null;
    if (!selectMotionHashStmt) {
      selectMotionHashStmt = db.prepare('SELECT motion_hash FROM live_fingerprints WHERE media_id = ?');
    }
    const row = selectMotionHashStmt.get(mediaId) as { motion_hash?: unknown } | undefined;
    const exact = row?.motion_hash ? `${primary}:motion:${String(row.motion_hash)}` : null;
    liveExactCache.set(mediaId, exact);
    return exact;
  };

  interface RawCluster {
    anchorIdx: number;
    memberIndices: number[];
    worstDist: number;
  }

  const rawClusters: RawCluster[] = [];
  const visited = new Uint8Array(n);

  const acceptCluster = (anchorIdx: number, cluster: number[], worstDist: number) => {
    if (cluster.length <= 1) return;
    const anchorExact = resolveExactKey(anchorIdx);
    if (anchorExact && cluster.every((k) => resolveExactKey(k) === anchorExact)) {
      if (worstDist === 0) {
        for (const k of cluster) visited[k] = 1;
      }
      return;
    }
    for (const k of cluster) visited[k] = 1;
    rawClusters.push({ anchorIdx, memberIndices: cluster, worstDist });
  };

  if (n > 256 && maxDistance >= 0 && maxDistance <= 11) {
    // Exact Pigeonhole Multi-Index Hashing:
    // d <= 3 -> 4x16b (r=0); d <= 9 -> 4x13b+12b (r=1); d <= 11 -> 4x11b+2x10b (r=1)
    const widths =
      maxDistance <= 3
        ? [16, 16, 16, 16]
        : maxDistance <= 9
          ? [13, 13, 13, 13, 12]
          : [11, 11, 11, 11, 10, 10];
    const radius = maxDistance <= 3 ? 0 : 1;

    const chunks: Array<{ start: number; width: number; table: Array<number[] | undefined> }> = [];
    let bitPos = 0;
    for (const width of widths) {
      chunks.push({
        start: bitPos,
        width,
        table: new Array<number[] | undefined>(1 << width),
      });
      bitPos += width;
    }

    for (let i = 0; i < n; i++) {
      const hi = highs[i];
      const lo = lows[i];
      for (const ch of chunks) {
        const key = extractHashChunk(hi, lo, ch.start, ch.width);
        let bucket = ch.table[key];
        if (!bucket) {
          bucket = [i];
          ch.table[key] = bucket;
        } else {
          bucket.push(i);
        }
      }
    }

    const seenStamp = new Int32Array(n);
    let stamp = 0;

    for (let i = 0; i < n && rawClusters.length < limit; i++) {
      if (visited[i]) continue;
      stamp++;
      const hi = highs[i];
      const lo = lows[i];
      const cluster: number[] = [i];
      let worstDist = 0;

      const checkBucket = (bucket: number[] | undefined) => {
        if (!bucket) return;
        for (let bIdx = 0; bIdx < bucket.length; bIdx++) {
          const j = bucket[bIdx];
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
        if (radius === 1) {
          for (let bit = 0; bit < ch.width; bit++) {
            checkBucket(ch.table[key ^ (1 << bit)]);
          }
        }
      }

      acceptCluster(i, cluster, worstDist);
    }
  } else {
    for (let i = 0; i < n && rawClusters.length < limit; i++) {
      if (visited[i]) continue;
      const hi = highs[i];
      const lo = lows[i];
      const cluster: number[] = [i];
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

  if (rawClusters.length === 0) return [];

  // Phase 2: hydrate only winning cluster items in a single query
  const winIds = new Set<number>();
  for (const c of rawClusters) {
    for (const idx of c.memberIndices) winIds.add(ids[idx]);
  }
  const itemRows = db
    .prepare(
      `
      SELECT ${MEDIA_ITEM_SELECT}, m.rel_path, m.folder_path, l.name AS library_name
      FROM media m
      JOIN libraries l ON l.id = m.library_id
      WHERE m.id IN (SELECT value FROM json_each(?))
      `,
    )
    .all(JSON.stringify(Array.from(winIds))) as Array<Record<string, unknown>>;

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
    const items: DuplicateMediaItem[] = [];
    for (const idx of c.memberIndices) {
      const item = itemById.get(ids[idx]);
      if (item) items.push(item);
    }
    if (items.length < 2) continue;

    // Sort best candidate to keep first: favorite -> higher rating -> larger resolution -> larger fileSize
    items.sort((a, b) => {
      if (a.isFavorite !== b.isFavorite) {
        return a.isFavorite ? -1 : 1;
      }
      if (b.rating !== a.rating) return b.rating - a.rating;
      const areaDiff = b.width * b.height - a.width * a.height;
      if (areaDiff !== 0) return areaDiff;
      return b.fileSize - a.fileSize;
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
