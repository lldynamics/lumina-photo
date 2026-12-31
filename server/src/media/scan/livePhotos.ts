import type { DatabaseSync } from 'node:sqlite';
import type { AppConfig } from '../../config.js';
import { type DiscoveredFile, mapWithConcurrency } from '../libraryWalk.js';
import { livePairCandidates } from '../formats.js';
import { fileIdentity, fileKeyIno, fileMtimeMs, fileRevision } from '../hash.js';
import { isLikelyLivePhotoPair } from '../metadata.js';
import type { ExistingMediaSummary, PairedDiscoveredFile, PendingLivePair } from './types.js';

export class LivePhotoPairing {
  private readonly nonLivePairCache = new Set<string>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly cfg: AppConfig,
    private readonly stopping: () => boolean,
  ) {}

  private standaloneMovie?: ReturnType<DatabaseSync['prepare']>;

  // The inbox and the scanner must both keep an independently curated movie.
  canAbsorbMovie(id: number, owner?: number): boolean {
    this.standaloneMovie ??= this.db
      .prepare(`SELECT 1 FROM media m WHERE m.id=? AND m.media_type='video'
      AND m.deleted_at IS NULL AND m.notes IS NULL AND NOT m.is_favorite AND NOT m.rating AND NOT m.is_organized
      AND NOT m.manual_location AND m.time_source!='manual' AND m.estimated_period IS NULL AND m.scan_date IS NULL
      AND NOT EXISTS (SELECT 1 FROM family_items WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM mobile_state WHERE item=m.id)
      AND NOT EXISTS (SELECT 1 FROM transfer_ingest_bindings WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM album_media WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM media_tags WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM albums WHERE cover_media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM folder_covers WHERE cover_media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM share_media WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM media_faces WHERE media_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM media_ai_state WHERE media_id=m.id AND ocr_text IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM media p WHERE p.library_id=m.library_id
        AND p.live_photo_rel_path=m.rel_path AND p.id IS NOT ?)`);
    return Boolean(this.standaloneMovie.get(id, owner ?? null));
  }

  async pairLivePhotos(
    filesInDir: DiscoveredFile[],
    existingMap: Map<string, ExistingMediaSummary>,
    pendingPairs: PendingLivePair[],
  ): Promise<PairedDiscoveredFile[]> {
    const byStem = new Map<string, DiscoveredFile[]>();
    for (const f of filesInDir) {
      const list = byStem.get(f.stemLower) ?? [];
      list.push(f);
      byStem.set(f.stemLower, list);
    }

    const candidates: Array<{
      photo: DiscoveredFile;
      mov: DiscoveredFile;
      independentMovie: ExistingMediaSummary | undefined;
      known: string | null;
      negCacheKey: string;
    }> = [];

    for (const group of byStem.values()) {
      if (group.length < 2) continue;
      const pair = livePairCandidates(
        group,
        (photo) => existingMap.get(photo.relPath)?.livePhotoRelPath,
      );
      if (!pair) continue;
      const { photo, mov } = pair;
      const prev = existingMap.get(photo.relPath);
      if (prev?.liveSplit) continue;
      const independentMovie = existingMap.get(mov.relPath);
      if (independentMovie && !this.canAbsorbMovie(independentMovie.id, prev?.id)) continue;
      const photoKeyMatches =
        prev?.fileKey === `${photo.stat.dev}:${photo.stat.ino}` ||
        (fileKeyIno(prev?.fileKey) === String(photo.stat.ino) &&
          prev?.fileSize === Number(photo.stat.size));
      const known =
        prev?.livePhotoRelPath === mov.relPath &&
        prev.livePhotoSize === Number(mov.stat.size) &&
        prev.mtimeMs === Math.round(fileMtimeMs(photo.stat)) &&
        photoKeyMatches &&
        prev.motionRevision === fileRevision(mov.stat) &&
        prev.motionMtime === fileMtimeMs(mov.stat)
          ? prev.motionHash
          : null;
      const negCacheKey = `${photo.absPath}\0${fileRevision(photo.stat)}\0${fileRevision(mov.stat)}`;
      if (!known && this.nonLivePairCache.has(negCacheKey)) continue;
      candidates.push({ photo, mov, independentMovie, known, negCacheKey });
    }

    const probed = await mapWithConcurrency(
      candidates,
      Math.min(4, this.cfg.scanConcurrency),
      async (c) => {
        if (this.stopping()) return null;
        if (!c.known) {
          const isPair = await isLikelyLivePhotoPair(c.photo.absPath, c.mov.absPath);
          if (
            isPair === null &&
            existingMap.get(c.photo.relPath)?.livePhotoRelPath !== c.mov.relPath
          )
            return null;
          if (isPair === false) {
            this.nonLivePairCache.add(c.negCacheKey);
            if (this.nonLivePairCache.size > 20_000) {
              const oldest = this.nonLivePairCache.values().next().value;
              if (oldest !== undefined) this.nonLivePairCache.delete(oldest);
            }
            return null;
          }
        }
        let motionHash = c.known;
        if (!motionHash) {
          const identity = await fileIdentity(c.mov.absPath).catch(() => null);
          if (!identity || fileRevision(identity.stat) !== fileRevision(c.mov.stat)) return null;
          motionHash = identity.hash;
        }
        return { ...c, motionHash };
      },
    );

    const result: PairedDiscoveredFile[] = [];
    const consumedVideos = new Set<string>();
    for (const matched of probed) {
      if (!matched) continue;
      if (matched.independentMovie) {
        pendingPairs.push({
          photo: matched.photo,
          movie: matched.mov,
          movieId: matched.independentMovie.id,
          motionHash: matched.motionHash,
        });
        // A returning still can still own this track. Keep its fingerprint
        // until finalization and recheck the independent movie in the same
        // transaction as the merge, including edits made during this scan.
        if (existingMap.get(matched.photo.relPath)?.livePhotoRelPath !== matched.mov.relPath)
          continue;
      } else {
        consumedVideos.add(matched.mov.relPath);
      }
      result.push({
        ...matched.photo,
        livePhotoRelPath: matched.mov.relPath,
        livePhotoSize: Number(matched.mov.stat.size),
        motionHash: matched.motionHash,
        motionMtime: fileMtimeMs(matched.mov.stat),
        motionRevision: fileRevision(matched.mov.stat),
      });
    }

    const pairedRelPaths = new Set(result.map((r) => r.relPath));
    for (const f of filesInDir) {
      if (pairedRelPaths.has(f.relPath) || consumedVideos.has(f.relPath)) {
        continue;
      }
      result.push({
        ...f,
        livePhotoRelPath: null,
        livePhotoSize: null,
      });
    }

    return result;
  }
}
