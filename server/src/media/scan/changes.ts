import { debugFallback } from '../../services/logger.js';
import fsPromises from 'node:fs/promises';
import { withTransaction } from '../../db/connection.js';
import { mobileMoveBinder } from '../../db/mobileVersion.js';
import { type DiscoveredFile, mapWithConcurrency } from '../libraryWalk.js';
import {
  COMPLETE_QUICK_HASH_MAX_BYTES,
  computeQuickHash,
  fileIdentity,
  fileMtimeMs,
  fileRevision,
  fileRevisionIgnoringDev,
} from '../hash.js';
import { extractMediaMetadata, readPhotoDateForMigration } from '../metadata.js';
import { resolveSafeMediaPath } from '../osTrash.js';
import { detachTrashedRecord, matchesTrashHash } from '../trashIdentity.js';
import type { ScanCatalog } from './catalog.js';
import type { PairingResult } from './livePhotos.js';
import type { PairedDiscoveredFile, PendingLivePair, PendingUpsert, ScanSession } from './types.js';

function metadataQueue(scan: ScanSession) {
  const { db, libraryId, stillMounted } = scan;
  const updateExistingMetaStmt = db.prepare(
    `UPDATE media SET indexed_file_key=?, indexed_file_revision=?, mtime_ms=?, live_photo_rel_path=?, live_photo_size=?,
      full_hash=COALESCE(full_hash,?), updated_at=? WHERE id=? AND library_id=? AND rel_path=? AND updated_at=? AND deleted_at IS NULL`,
  );
  const bindMobile = mobileMoveBinder(db);
  const refreshMotion = db.prepare(
    'UPDATE live_fingerprints SET file_revision=?, mtime_ms=? WHERE media_id=? AND motion_hash=?',
  );
  const deleteLiveFpStmt = db.prepare('DELETE FROM live_fingerprints WHERE media_id=?');
  const pendingMetaUpdates: Array<{
    fileKey: string;
    revision: string;
    mtimeMs: number;
    livePhotoRelPath: string | null;
    livePhotoSize: number | null;
    id: number;
    relPath: string;
    prevUpdatedAt: string;
    clearLiveFp: boolean;
    mobileHash: string | null;
    motionHash?: string;
    motionRevision?: string;
    motionMtime?: number;
  }> = [];
  const flushMetaUpdates = () => {
    if (pendingMetaUpdates.length === 0 || scan.stopped() || !stillMounted()) return;
    const nowIso = new Date().toISOString();
    withTransaction(db, () => {
      for (const u of pendingMetaUpdates) {
        const restoreMobile = bindMobile(u.id, u.mobileHash, u.motionHash);
        const res = updateExistingMetaStmt.run(
          u.fileKey,
          u.revision,
          u.mtimeMs,
          u.livePhotoRelPath,
          u.livePhotoSize,
          u.mobileHash,
          nowIso,
          u.id,
          libraryId,
          u.relPath,
          u.prevUpdatedAt,
        );
        if (!res.changes) continue;
        if (u.clearLiveFp) deleteLiveFpStmt.run(u.id);
        if (restoreMobile && u.motionHash && u.motionRevision && u.motionMtime !== undefined) {
          refreshMotion.run(u.motionRevision, u.motionMtime, u.id, u.motionHash);
        }
        restoreMobile?.();
      }
    });
    scan.progress.updatedFiles += pendingMetaUpdates.length;
    pendingMetaUpdates.length = 0;
  };
  return { pendingMetaUpdates, flushMetaUpdates };
}

async function migrateDates(
  scan: ScanSession,
  legacyDates: Array<{ id: number; file: DiscoveredFile }>,
) {
  const { db, cfg, stillMounted } = scan;
  if (legacyDates.length) {
    const fixDate =
      db.prepare(`UPDATE media SET taken_at=?, taken_at_ts=?, month_bucket=?, day_bucket=?,
      time_source='exif', legacy_date_check=0, updated_at=? WHERE id=? AND rel_path=? AND deleted_at IS NULL
      AND time_source IN ('mtime','filename') AND legacy_date_check=1`);
    const checked = db.prepare('UPDATE media SET legacy_date_check=0 WHERE id=? AND rel_path=?');
    await mapWithConcurrency(
      legacyDates,
      Math.min(4, cfg.scanConcurrency),
      async ({ id, file }) => {
        if (scan.stopped()) return;
        try {
          const date = await readPhotoDateForMigration(file.absPath);
          const current = await fsPromises.lstat(file.absPath, { bigint: true });
          if (
            scan.stopped() ||
            !current.isFile() ||
            fileRevision(current) !== fileRevision(file.stat) ||
            !stillMounted()
          )
            return;
          if (date) {
            if (
              fixDate.run(
                date.takenAt,
                date.takenAtTs,
                date.monthBucket,
                date.dayBucket,
                new Date().toISOString(),
                id,
                file.relPath,
              ).changes
            )
              scan.progress.updatedFiles++;
          } else checked.run(id, file.relPath);
        } catch {
          // Keep the migration pending until the file and its metadata can be read.
          debugFallback('changes.migrateDate');
        }
      },
    );
  }
}

interface DiscoveryOptions {
  reconnect: boolean;
  forcePrune?: boolean;
  verifyIndex?: boolean;
  pair(files: DiscoveredFile[], pending: PendingLivePair[]): Promise<PairingResult>;
  onFile(folderPath: string): void;
  onDirectory(): void;
}

// Compare each asset with the original catalog snapshot. Queue writes only
// when we can still prove which bytes a curated or deleted record belongs to.
export async function collectChanges(
  scan: ScanSession,
  { existingMap, needsFaceHash }: ScanCatalog,
  byDir: Map<string, DiscoveredFile[]>,
  failedDirs: string[],
  opts: DiscoveryOptions,
) {
  const { db, rootPath, libraryId, stillMounted } = scan;
  const { reconnect } = opts;
  const { pendingMetaUpdates, flushMetaUpdates } = metadataQueue(scan);
  // Older copies can have the destination's current revision but the source's
  // stale hash and dimensions. Repair these without invalidating named faces.
  const repairIndex = opts.verifyIndex
    ? db.prepare(`
    UPDATE media SET quick_hash=?, full_hash=NULL, width=COALESCE(?,width),
      height=COALESCE(?,height), orientation=COALESCE(?,orientation), is_hdr=?, updated_at=?
    WHERE id=? AND library_id=? AND rel_path=? AND indexed_file_revision=?
      AND updated_at=? AND deleted_at IS NULL`)
    : null;
  const legacyDates: Array<{ id: number; file: DiscoveredFile }> = [];
  const seenRelPaths = new Set<string>();
  const deferredRelPaths = new Set<string>();
  const changedMotions: PairedDiscoveredFile[] = [];
  const pendingUpserts: PendingUpsert[] = [];
  const trashProof = db.prepare(
    'SELECT primary_hash,motion_hash,primary_stamp,motion_stamp FROM trash_fingerprints WHERE media_id=?',
  );
  const pendingPairs: PendingLivePair[] = [];
  const hasMobile = db.prepare('SELECT 1 FROM mobile_state WHERE item=? LIMIT 1');
  const rememberFaceHash = db.prepare(`UPDATE media SET full_hash=? WHERE id=? AND full_hash IS NULL
    AND indexed_file_revision=? AND deleted_at IS NULL`);
  for (const filesInDir of byDir.values()) {
    if (scan.stopped()) return;
    const { paired, deferred } = await opts.pair(filesInDir, pendingPairs);
    // A cancelled probe leaves unexamined movies in the unpaired list.
    // Do not interpret that partial result as a request to split a Live Photo.
    if (scan.stopped()) return;
    for (const relPath of deferred) {
      seenRelPaths.add(relPath);
      deferredRelPaths.add(relPath);
    }
    const independentMovies = new Set(
      paired.filter((file) => file.classified.mediaType === 'video').map((file) => file.relPath),
    );
    for (const f of paired) {
      if (scan.stopped()) return;
      seenRelPaths.add(f.relPath);
      scan.progress.scannedFiles++;
      scan.progress.currentFile = f.filename;
      opts.onFile(f.folderPath);

      const mtimeMs = Math.round(fileMtimeMs(f.stat));
      const prev = existingMap.get(f.relPath);
      if (prev?.deletedAt) {
        const saved = trashProof.get(prev.id);
        // A pending deletion belongs to the bytes selected by the user, never to a pathname.
        // Leave unverifiable and missing companions frozen for a later retry.
        let replaced = false;
        try {
          const expected = saved?.primary_hash ?? prev.fullHash;
          replaced = expected
            ? !(await matchesTrashHash(
                db,
                prev.id,
                'primary',
                f.absPath,
                String(expected),
                saved?.primary_stamp,
                opts.forcePrune,
              ))
            : prev.fileSize !== Number(f.stat.size) ||
              Boolean(
                prev.quickHash &&
                (await computeQuickHash(f.absPath, Number(f.stat.size))) !== prev.quickHash,
              );
          if (!replaced && f.livePhotoRelPath) {
            const motion = saved?.motion_hash ?? prev.motionHash;
            replaced =
              !prev.livePhotoRelPath ||
              Boolean(
                motion &&
                !(await matchesTrashHash(
                  db,
                  prev.id,
                  'motion',
                  resolveSafeMediaPath(rootPath, f.livePhotoRelPath),
                  String(motion),
                  saved?.motion_stamp,
                  opts.forcePrune,
                )),
              );
          }
        } catch {
          continue;
        }
        if (
          replaced &&
          !scan.stopped() &&
          stillMounted() &&
          detachTrashedRecord(db, prev.id, f.relPath)
        ) {
          pendingUpserts.push({ existingId: null, file: f });
          if (f.motionHash) changedMotions.push(f);
        }
        continue;
      }
      if (
        f.motionHash &&
        (f.motionHash !== prev?.motionHash ||
          f.motionMtime !== prev?.motionMtime ||
          f.motionRevision !== prev?.motionRevision)
      )
        changedMotions.push(f);
      if (prev) {
        if (prev.fileSize === Number(f.stat.size)) {
          const fileKey = `${f.stat.dev}:${f.stat.ino}`;
          const revision = fileRevision(f.stat);
          const originalIndexTime = Date.parse(prev.createdAt);
          let samePrimary =
            prev.fileRevision !== null
              ? prev.fileRevision === revision
              : prev.mtimeMs === mtimeMs &&
                prev.fileKey === fileKey &&
                Number(f.stat.ctimeMs) <= originalIndexTime;
          const devOnlyChanged =
            !samePrimary &&
            prev.fileRevision !== null &&
            fileRevisionIgnoringDev(prev.fileRevision) === fileRevisionIgnoringDev(revision);
          const refreshMobile =
            prev.fileRevision !== null &&
            (prev.fileRevision !== revision ||
              (!!f.motionRevision && f.motionRevision !== prev.motionRevision)) &&
            Boolean(hasMobile.get(prev.id));
          let mobileHash: string | null = null;
          if (devOnlyChanged && !(prev.fullHash && refreshMobile)) {
            samePrimary = prev.quickHash
              ? (await computeQuickHash(f.absPath, prev.fileSize).catch(() => null)) ===
                prev.quickHash
              : true;
          } else if (!samePrimary && prev.fullHash) {
            const identity = await fileIdentity(f.absPath).catch(() => null);
            samePrimary =
              identity !== null &&
              fileRevision(identity.stat) === revision &&
              identity.hash === prev.fullHash;
          } else if (
            !samePrimary &&
            prev.quickHash &&
            (Number(f.stat.size) <= COMPLETE_QUICK_HASH_MAX_BYTES ||
              (reconnect && prev.mtimeMs === mtimeMs))
          ) {
            samePrimary =
              (await computeQuickHash(f.absPath, Number(f.stat.size)).catch(() => null)) ===
              prev.quickHash;
          }
          // An unchanged indexed file or a verified remount may acquire a
          // new device number. A sampled hash by itself is insufficient to
          // carry an adjustment onto a different large file.
          if (
            samePrimary &&
            refreshMobile &&
            (prev.livePhotoRelPath === null
              ? !f.livePhotoRelPath
              : !!f.motionHash && prev.motionHash === f.motionHash)
          ) {
            if (prev.fullHash) mobileHash = prev.fullHash;
            else if (
              prev.fileRevision === revision ||
              (prev.quickHash && (devOnlyChanged || prev.fileSize <= COMPLETE_QUICK_HASH_MAX_BYTES))
            ) {
              const verified = await fileIdentity(f.absPath).catch(() => null);
              if (verified && fileRevision(verified.stat) === revision) mobileHash = verified.hash;
            }
          }
          if (samePrimary && prev.fileRevision !== revision) {
            const current = await fsPromises.lstat(f.absPath, { bigint: true }).catch(() => null);
            if (!current?.isFile() || fileRevision(current) !== revision) continue;
          }
          if (samePrimary) {
            // Upgrade old face annotations once, while the indexed bytes are still verifiable.
            if (prev.fileRevision === revision && needsFaceHash.has(prev.id)) {
              const verified = await fileIdentity(f.absPath).catch(() => null);
              if (
                verified &&
                fileRevision(verified.stat) === revision &&
                !scan.stopped() &&
                stillMounted()
              ) {
                rememberFaceHash.run(verified.hash, prev.id, revision);
              }
            }
            if (repairIndex && prev.fileRevision === revision) {
              const actual = await computeQuickHash(f.absPath, prev.fileSize).catch(() => null);
              if (actual && actual !== prev.quickHash) {
                const meta = await extractMediaMetadata(
                  f.absPath,
                  f.classified.ext,
                  f.classified.mediaType,
                  f.stat,
                ).catch(() => null);
                const current = await fsPromises
                  .lstat(f.absPath, { bigint: true })
                  .catch(() => null);
                if (
                  scan.stopped() ||
                  !meta ||
                  !current?.isFile() ||
                  fileRevision(current) !== revision ||
                  !stillMounted()
                )
                  continue;
                const now = new Date().toISOString();
                if (
                  repairIndex.run(
                    actual,
                    meta.width,
                    meta.height,
                    meta.orientation,
                    meta.isHDR == null ? null : Number(meta.isHDR),
                    now,
                    prev.id,
                    libraryId,
                    f.relPath,
                    revision,
                    prev.updatedAt,
                  ).changes
                ) {
                  prev.updatedAt = now;
                  scan.progress.updatedFiles++;
                }
              }
            }
            // Keep the relationship during a partial scan. Only confirmed cleanup can drop an absent motion file.
            if (
              !prev.liveSplit &&
              prev.livePhotoRelPath &&
              !f.livePhotoRelPath &&
              !independentMovies.has(prev.livePhotoRelPath) &&
              (!opts.forcePrune || reconnect || failedDirs.length)
            ) {
              f.livePhotoRelPath = prev.livePhotoRelPath;
              f.livePhotoSize = prev.livePhotoSize;
            }
            if (prev.legacyDateCheck) legacyDates.push({ id: prev.id, file: f });
            if (
              mobileHash ||
              prev.fileRevision !== revision ||
              prev.fileKey !== fileKey ||
              prev.livePhotoRelPath !== f.livePhotoRelPath ||
              prev.livePhotoSize !== f.livePhotoSize ||
              prev.mtimeMs !== mtimeMs
            ) {
              pendingMetaUpdates.push({
                mobileHash,
                motionHash: f.motionHash,
                motionRevision: f.motionRevision,
                motionMtime: f.motionMtime,
                fileKey,
                revision,
                mtimeMs,
                livePhotoRelPath: f.livePhotoRelPath,
                livePhotoSize: f.livePhotoSize,
                id: prev.id,
                relPath: f.relPath,
                prevUpdatedAt: prev.updatedAt,
                clearLiveFp: !f.livePhotoRelPath,
              });
              if (pendingMetaUpdates.length >= 200) {
                flushMetaUpdates();
              }
            }
            continue;
          }
        }
      }

      pendingUpserts.push({
        existingId: prev ? prev.id : null,
        file: f,
      });
    }
    opts.onDirectory();
  }

  flushMetaUpdates();
  if (scan.stopped() || !stillMounted()) return;
  if (legacyDates.length) await migrateDates(scan, legacyDates);
  return { seenRelPaths, deferredRelPaths, pendingUpserts, changedMotions, pendingPairs };
}
