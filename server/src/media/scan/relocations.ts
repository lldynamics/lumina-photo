import fsPromises from 'node:fs/promises';
import { toNumber, withTransaction } from '../../db/connection.js';
import { mobileMoveBinder } from '../../db/mobileVersion.js';
import { syncMediaFtsBatch } from '../../db/queries.js';
import { clearDeletedFoldersForActiveWrite } from '../folderAlbums.js';
import { isPathCoveredByRule, listFolderPrivacyRules } from '../folderPrivacy.js';
import {
  COMPLETE_QUICK_HASH_MAX_BYTES,
  computeQuickHash,
  fileIdentity,
  fileMtimeMs,
  fileRevision,
} from '../hash.js';
import { mapWithConcurrency } from '../libraryWalk.js';
import { resolveSafeMediaPath, UnsafePathError } from '../osTrash.js';
import type { MissingMedia } from './catalog.js';
import type {
  ExistingMediaSummary,
  PairedDiscoveredFile,
  PendingUpsert,
  ScanSession,
} from './types.js';

type Moves = Map<number, { file: PairedDiscoveredFile; occupant: number | null; hash: string }>;

async function matchMoves(
  scan: ScanSession,
  pendingUpserts: PendingUpsert[],
  { missingBySignature }: MissingMedia,
) {
  const { cfg } = scan;
  const incoming = await mapWithConcurrency(
    pendingUpserts,
    Math.min(8, cfg.scanConcurrency * 2),
    async (item) => ({
      ...item,
      precomputedQuickHash: await computeQuickHash(
        item.file.absPath,
        Number(item.file.stat.size),
      ).catch(() => null),
    }),
  );
  const incomingCounts = new Map<string, number>();
  for (const { precomputedQuickHash: hash } of incoming) {
    if (hash) incomingCounts.set(hash, (incomingCounts.get(hash) ?? 0) + 1);
  }
  const incomingFileKeys = new Map<string, number>();
  for (const { file } of incoming) {
    const key = `${file.stat.dev}:${file.stat.ino}`;
    incomingFileKeys.set(key, (incomingFileKeys.get(key) ?? 0) + 1);
  }
  const moveCandidates: Array<{
    previous: ExistingMediaSummary;
    file: PairedDiscoveredFile;
    existingId: number | null;
  }> = [];
  for (const { existingId, file, precomputedQuickHash: quick } of incoming) {
    if (!quick) continue;
    const candidates = missingBySignature.get(`${Number(file.stat.size)}:${quick}`);
    if (!candidates?.length) continue;
    const key = `${file.stat.dev}:${file.stat.ino}`;
    const byInode =
      file.stat.ino && incomingFileKeys.get(key) === 1
        ? candidates.filter((candidate) => candidate.fileKey === key)
        : [];
    const previous =
      byInode.length === 1
        ? byInode[0]
        : candidates.length === 1 && incomingCounts.get(quick) === 1
          ? candidates[0]
          : null;
    if (!previous) continue;
    if (
      previous.id === existingId ||
      previous.livePhotoSize !== file.livePhotoSize ||
      (previous.livePhotoRelPath && previous.motionHash !== file.motionHash)
    )
      continue;
    const sameFile =
      file.stat.ino !== 0n && previous.fileKey === `${file.stat.dev}:${file.stat.ino}`;
    // When a path was reused, require stronger evidence than two sampled blocks.
    if (!sameFile && !previous.fullHash && Number(file.stat.size) > COMPLETE_QUICK_HASH_MAX_BYTES)
      continue;
    moveCandidates.push({ previous, file, existingId });
  }
  const verifiedMoves = await mapWithConcurrency(
    moveCandidates,
    Math.min(6, cfg.scanConcurrency),
    async ({ previous, file, existingId }) => {
      if (scan.stopped()) return null;
      const identity = await fileIdentity(file.absPath).catch(() => null);
      if (
        !identity ||
        (previous.fullHash && previous.fullHash !== identity.hash) ||
        fileRevision(identity.stat) !== fileRevision(file.stat)
      )
        return null;
      return { id: previous.id, file, occupant: existingId, hash: identity.hash };
    },
  );
  const moves: Moves = new Map();
  for (const vm of verifiedMoves) {
    if (vm) moves.set(vm.id, { file: vm.file, occupant: vm.occupant, hash: vm.hash });
  }
  return { incoming, moves };
}

// All path and occupant checks must finish before parking any members of
// a swap. Never yield between the owner comparison and the transaction.
async function applyMoves(
  scan: ScanSession,
  moves: Moves,
  deferredDestinations: Set<string>,
  missing: MissingMedia,
) {
  const { db, libraryId, rootPath } = scan;
  const { missingById, existingRowsById } = missing;
  // Verify moved files asynchronously outside SQLite's BEGIN IMMEDIATE transaction so NAS stat latency never blocks DB writes.
  const moveEntries = [...moves.entries()];
  const moveStats = await mapWithConcurrency(moveEntries, 16, async ([id, entry]) => {
    const st = await fsPromises.lstat(entry.file.absPath, { bigint: true }).catch(() => null);
    if (entry.file.livePhotoRelPath) {
      let movie: string;
      try {
        movie = resolveSafeMediaPath(rootPath, entry.file.livePhotoRelPath);
      } catch (error) {
        if (error instanceof UnsafePathError) return null;
        throw error;
      }
      const live = await fsPromises.lstat(movie, { bigint: true }).catch(() => null);
      if (!live?.isFile() || fileRevision(live) !== entry.file.motionRevision) return null;
    }
    return st?.isFile() && fileRevision(st) === fileRevision(entry.file.stat) ? id : null;
  });
  const intactIds = new Set(moveStats.filter((id): id is number => id !== null));
  // Curation writes also advance updated_at. Compare the file identity
  // instead, so an edit to notes, stars or favorites survives a rename.
  const sourceUnchanged = db.prepare(`SELECT 1 FROM media m
    LEFT JOIN live_fingerprints lf ON lf.media_id=m.id
    WHERE m.id=? AND m.library_id=? AND m.rel_path=? AND m.deleted_at IS NULL
      AND m.indexed_file_key IS ? AND m.indexed_file_revision IS ?
      AND m.file_size=? AND m.mtime_ms=? AND m.quick_hash IS ?
      AND (m.full_hash IS ? OR m.full_hash=?) AND m.live_split=?
      AND m.live_photo_rel_path IS ? AND m.live_photo_size IS ?
      AND lf.motion_hash IS ? AND lf.file_revision IS ?`);
  const owner = db.prepare('SELECT id FROM media WHERE library_id=? AND rel_path=?');
  const displaced = new Set<number>();
  for (const [id, move] of moveEntries) {
    const previous = existingRowsById.get(id)!;
    const current = owner.get(libraryId, move.file.relPath);
    if (
      !intactIds.has(id) ||
      !sourceUnchanged.get(
        id,
        libraryId,
        previous.relPath,
        previous.fileKey,
        previous.fileRevision,
        previous.fileSize,
        previous.mtimeMs,
        previous.quickHash,
        previous.fullHash,
        move.hash,
        Number(previous.liveSplit),
        previous.livePhotoRelPath,
        previous.livePhotoSize,
        previous.motionHash,
        previous.motionRevision,
      ) ||
      (current ? toNumber(current.id) : null) !== move.occupant
    )
      moves.delete(id);
  }
  // A verified incoming file must never inherit the previous path owner's curation.
  // Only park an unchanged owner with no destination. A failed move in a swap or
  // a concurrent reindex must defer the whole chain instead.
  const moving = new Set(moveEntries.map(([id]) => id));
  for (const { occupant } of moves.values()) {
    if (occupant === null || moving.has(occupant)) continue;
    const old = existingRowsById.get(occupant)!;
    if (
      sourceUnchanged.get(
        occupant,
        libraryId,
        old.relPath,
        old.fileKey,
        old.fileRevision,
        old.fileSize,
        old.mtimeMs,
        old.quickHash,
        old.fullHash,
        old.fullHash,
        Number(old.liveSplit),
        old.livePhotoRelPath,
        old.livePhotoSize,
        old.motionHash,
        old.motionRevision,
      )
    )
      displaced.add(occupant);
  }
  let pruned;
  do {
    pruned = false;
    for (const [id, move] of moves) {
      if (move.occupant !== null && !moves.has(move.occupant) && !displaced.has(move.occupant)) {
        moves.delete(id);
        pruned = true;
      }
    }
  } while (pruned);
  for (const [id, move] of moveEntries) {
    if (moves.has(id)) continue;
    // An identity changed after discovery. Do not insert a second row
    // or mark the source missing while waiting for the next disk walk.
    deferredDestinations.add(move.file.relPath);
    deferredDestinations.add(existingRowsById.get(id)!.relPath);
    missingById.delete(id);
  }
  if (!moves.size || scan.stopped() || !scan.stillMounted()) return;
  const bindMobile = mobileMoveBinder(db);
  const relocateStmt = db.prepare(`
    UPDATE media
    SET missing_since = NULL, rel_path = ?, folder_path = ?, filename = ?, ext = ?, media_type = ?, mime_type = ?, mtime_ms = ?,
        live_photo_rel_path = ?, live_photo_size = ?, is_screenshot = ?, updated_at = ?, full_hash = ?, indexed_file_key = ?, indexed_file_revision = ?
    WHERE id = ?
  `);
  const nowIso = new Date().toISOString();
  withTransaction(db, () => {
    const setMotion = db.prepare(
      'INSERT OR REPLACE INTO live_fingerprints(media_id,motion_hash,mtime_ms,file_revision) VALUES(?,?,?,?)',
    );
    const stage = db.prepare(
      'UPDATE media SET rel_path=? WHERE id=? AND library_id=? AND rel_path=? AND deleted_at IS NULL',
    );
    const park =
      db.prepare(`UPDATE media SET rel_path=?, missing_since=COALESCE(missing_since,?), updated_at=?,
      live_photo_rel_path=CASE WHEN live_photo_rel_path IS NOT NULL THEN ? END
      WHERE id=? AND library_id=? AND rel_path=? AND deleted_at IS NULL`);
    for (const id of displaced) {
      const old = existingRowsById.get(id)!;
      const key = `.lumina-detached/missing-${id}`;
      if (
        park.run(key, nowIso, nowIso, key + '-motion', id, libraryId, old.relPath).changes !== 1
      ) {
        throw new Error('扫描期间文件发生变化，请重新扫描');
      }
    }
    for (const [id] of moves) {
      const previous = existingRowsById.get(id)!;
      if (stage.run(`.lumina-detached/scan-${id}`, id, libraryId, previous.relPath).changes !== 1) {
        throw new Error('扫描期间文件发生变化，请重新扫描');
      }
    }
    for (const [id, { file: f, hash }] of moves) {
      const previous = existingRowsById.get(id)!;
      const restoreMobile =
        previous.fullHash || previous.fileSize <= COMPLETE_QUICK_HASH_MAX_BYTES
          ? bindMobile(id, hash, f.motionHash)
          : undefined;
      relocateStmt.run(
        f.relPath,
        f.folderPath,
        f.filename,
        f.classified.ext,
        f.classified.mediaType,
        f.classified.mimeType,
        Math.round(fileMtimeMs(f.stat)),
        f.livePhotoRelPath,
        f.livePhotoSize,
        f.classified.isScreenshot ? 1 : 0,
        nowIso,
        hash,
        `${f.stat.dev}:${f.stat.ino}`,
        fileRevision(f.stat),
        id,
      );
      missingById.delete(id);
      if (!f.livePhotoRelPath) db.prepare('DELETE FROM live_fingerprints WHERE media_id=?').run(id);
      else if (f.motionHash && f.motionRevision)
        setMotion.run(id, f.motionHash, f.motionMtime!, f.motionRevision);
      restoreMobile?.();
      if (f.folderPath) clearDeletedFoldersForActiveWrite(db, libraryId, f.folderPath);
    }
    syncMediaFtsBatch(db, [...moves.keys(), ...displaced]);
  });
  scan.progress.relocatedFiles = (scan.progress.relocatedFiles ?? 0) + moves.size;
}

export async function reconcileMoves(
  scan: ScanSession,
  pendingUpserts: PendingUpsert[],
  missing: MissingMedia,
  pause: (message: string) => void,
) {
  if (!missing.missingBySignature.size) return pendingUpserts;
  const { db, libraryId } = scan;
  const { existingRowsById } = missing;
  const { incoming, moves } = await matchMoves(scan, pendingUpserts, missing);
  if (scan.stopped()) return;
  const deferredDestinations = new Set<string>();
  if (moves.size) {
    if (!scan.stillMounted()) return;
    const currentRules = listFolderPrivacyRules(db);
    const wouldLosePrivacy = [...moves].some(([id, move]) => {
      const previous = existingRowsById.get(id)!;
      return currentRules.some(
        (rule) =>
          (rule.isLocked || rule.isExcluded) &&
          isPathCoveredByRule(libraryId, previous.folderPath, rule) &&
          !isPathCoveredByRule(libraryId, move.file.folderPath, rule),
      );
    });
    if (wouldLosePrivacy) {
      pause('检测到受保护照片被移至隐私规则之外，已暂停索引；请先核对并恢复原位置');
      return;
    }
    await applyMoves(scan, moves, deferredDestinations, missing);
    if (scan.stopped() || !scan.stillMounted()) return;
  }
  const needFullExtract: PendingUpsert[] = [];
  const destinations = new Set([...moves.values()].map((move) => move.file.relPath));
  for (const item of incoming) {
    if (!destinations.has(item.file.relPath) && !deferredDestinations.has(item.file.relPath)) {
      needFullExtract.push({
        ...item,
        existingId: item.existingId !== null && moves.has(item.existingId) ? null : item.existingId,
      });
    }
  }
  return needFullExtract;
}
