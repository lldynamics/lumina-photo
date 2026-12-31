import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { toNumber } from './connection.js';
import { syncMediaFts } from './mediaFts.js';
import { personalTagSpace } from './queryFilters.js';

interface MediaInsertRecord {
  libraryId: number;
  relPath: string;
  folderPath: string;
  filename: string;
  ext: string;
  mediaType: 'photo' | 'video';
  mimeType: string;
  fileSize: number;
  mtimeMs: number;
  takenAt: string;
  takenAtTs: number;
  monthBucket: string;
  dayBucket: string;
  quickHash?: string | null;
  fullHash?: string | null;
  indexedFileKey?: string | null;
  indexedFileRevision?: string | null;
  phash?: string | null;
  timeSource?: string;
  width?: number;
  height?: number;
  orientation?: number;
  durationMs?: number | null;
  livePhotoRelPath?: string | null;
  livePhotoSize?: number | null;
  cameraMake?: string | null;
  cameraModel?: string | null;
  lensModel?: string | null;
  focalLength?: string | null;
  aperture?: string | null;
  shutterSpeed?: string | null;
  iso?: number | null;
  videoCodec?: string | null;
  audioCodec?: string | null;
  gpsLat?: number | null;
  gpsLng?: number | null;
  locationName?: string | null;
  isScreenshot?: number | boolean;
  isHDR?: boolean;
  isFavorite?: number | boolean;
  rating?: number;
  notes?: string | null;
  isOrganized?: number | boolean;
  manualOrganized?: number | boolean;
  manualLocation?: number | boolean;
  liveSplit?: number | boolean;
  estimatedPeriod?: string | null;
  estimateBasis?: string | null;
  scanDate?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

const insertMediaStmtCache = new WeakMap<DatabaseSync, StatementSync>();
const copyTagsStmtCache = new WeakMap<DatabaseSync, StatementSync>();

const flag = (v: number | boolean | undefined): number => (v ? 1 : 0);
const optStr = (v: unknown): string | null => (v == null ? null : String(v));
const optNum = (v: unknown): number | null => (v == null ? null : toNumber(v));

function getInsertMediaStmt(db: DatabaseSync): StatementSync {
  let stmt = insertMediaStmtCache.get(db);
  if (!stmt) {
    stmt = db.prepare(`
      INSERT INTO media (
        library_id, rel_path, folder_path, filename, ext, media_type, mime_type,
        file_size, mtime_ms, quick_hash, full_hash, indexed_file_key, indexed_file_revision,
        phash, taken_at, taken_at_ts, month_bucket, day_bucket, time_source,
        width, height, orientation, duration_ms, thumb_ready,
        live_photo_rel_path, live_photo_size, camera_make, camera_model, lens_model,
        focal_length, aperture, shutter_speed, iso, video_codec, audio_codec,
        gps_lat, gps_lng, location_name, is_screenshot, is_hdr, is_favorite, rating, notes,
        is_organized, manual_organized, manual_location, live_split, estimated_period, estimate_basis, scan_date,
        created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, 0,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?
      )
    `);
    insertMediaStmtCache.set(db, stmt);
  }
  return stmt;
}

export function insertMediaRecord(
  db: DatabaseSync,
  rec: MediaInsertRecord,
  opts?: { syncFts?: boolean },
): number {
  const nowIso = rec.createdAt ?? rec.updatedAt ?? new Date().toISOString();
  const res = getInsertMediaStmt(db).run(
    rec.libraryId,
    rec.relPath,
    rec.folderPath,
    rec.filename,
    rec.ext,
    rec.mediaType,
    rec.mimeType,
    rec.fileSize,
    rec.mtimeMs,
    rec.quickHash ?? null,
    rec.fullHash ?? null,
    rec.indexedFileKey ?? null,
    rec.indexedFileRevision ?? null,
    rec.phash ?? null,
    rec.takenAt,
    rec.takenAtTs,
    rec.monthBucket,
    rec.dayBucket,
    rec.timeSource ?? 'mtime',
    rec.width ?? 0,
    rec.height ?? 0,
    rec.orientation ?? 1,
    rec.durationMs ?? null,
    rec.livePhotoRelPath ?? null,
    rec.livePhotoSize ?? null,
    rec.cameraMake ?? null,
    rec.cameraModel ?? null,
    rec.lensModel ?? null,
    rec.focalLength ?? null,
    rec.aperture ?? null,
    rec.shutterSpeed ?? null,
    rec.iso ?? null,
    rec.videoCodec ?? null,
    rec.audioCodec ?? null,
    rec.gpsLat ?? null,
    rec.gpsLng ?? null,
    rec.locationName ?? null,
    flag(rec.isScreenshot),
    rec.isHDR == null ? null : flag(rec.isHDR),
    flag(rec.isFavorite),
    rec.rating ?? 0,
    rec.notes ?? null,
    flag(rec.isOrganized),
    flag(rec.manualOrganized),
    flag(rec.manualLocation),
    flag(rec.liveSplit),
    rec.estimatedPeriod ?? null,
    rec.estimateBasis ?? null,
    rec.scanDate ?? null,
    rec.createdAt ?? nowIso,
    rec.updatedAt ?? nowIso,
  );
  const id = toNumber(res.lastInsertRowid);
  if (opts?.syncFts) syncMediaFts(db, id);
  return id;
}

export function cloneMediaRow(
  db: DatabaseSync,
  row: Record<string, unknown>,
  overrides: Partial<MediaInsertRecord> &
    Pick<MediaInsertRecord, 'libraryId' | 'relPath' | 'folderPath' | 'filename' | 'fileSize' | 'mtimeMs'>,
  opts?: { copyTagsFromId?: number; personalOwner?: number; syncFts?: boolean },
): number {
  const newId = insertMediaRecord(
    db,
    {
      ext: String(row.ext),
      mediaType: row.media_type as 'photo' | 'video',
      mimeType: String(row.mime_type),
      quickHash: optStr(row.quick_hash),
      fullHash: optStr(row.full_hash),
      indexedFileKey: optStr(row.indexed_file_key),
      indexedFileRevision: optStr(row.indexed_file_revision),
      phash: optStr(row.phash),
      takenAt: String(row.taken_at),
      takenAtTs: toNumber(row.taken_at_ts),
      monthBucket: String(row.month_bucket),
      dayBucket: String(row.day_bucket),
      timeSource: String(row.time_source ?? 'mtime'),
      width: toNumber(row.width),
      height: toNumber(row.height),
      orientation: toNumber(row.orientation, 1),
      durationMs: optNum(row.duration_ms),
      livePhotoRelPath: optStr(row.live_photo_rel_path),
      livePhotoSize: optNum(row.live_photo_size),
      cameraMake: optStr(row.camera_make),
      cameraModel: optStr(row.camera_model),
      lensModel: optStr(row.lens_model),
      focalLength: optStr(row.focal_length),
      aperture: optStr(row.aperture),
      shutterSpeed: optStr(row.shutter_speed),
      iso: optNum(row.iso),
      videoCodec: optStr(row.video_codec),
      audioCodec: optStr(row.audio_codec),
      gpsLat: optNum(row.gps_lat),
      gpsLng: optNum(row.gps_lng),
      locationName: optStr(row.location_name),
      isScreenshot: toNumber(row.is_screenshot),
      isHDR: row.is_hdr == null ? undefined : toNumber(row.is_hdr) === 1,
      isFavorite: toNumber(row.is_favorite),
      rating: toNumber(row.rating),
      notes: optStr(row.notes),
      isOrganized: toNumber(row.is_organized),
      manualOrganized: toNumber(row.manual_organized),
      manualLocation: toNumber(row.manual_location),
      liveSplit: toNumber(row.live_split),
      estimatedPeriod: optStr(row.estimated_period),
      estimateBasis: optStr(row.estimate_basis),
      scanDate: optStr(row.scan_date),
      ...overrides,
    },
  );

  if (opts?.copyTagsFromId !== undefined) {
    let tagStmt = copyTagsStmtCache.get(db);
    if (!tagStmt) {
      // Copies get only the acting account's private labels. Protected
      // labels stay inside the original folder. The source is never changed.
      tagStmt = db.prepare(
        `INSERT OR IGNORE INTO media_tags (tag_id, media_id)
         SELECT mt.tag_id, ? FROM media_tags mt JOIN tags t ON t.id=mt.tag_id
         JOIN media source ON source.id=mt.media_id
         WHERE mt.media_id=? AND (t.space='shared' OR t.space=? OR
           (t.space='protected' AND source.library_id=? AND source.folder_path=?))`,
      );
      copyTagsStmtCache.set(db, tagStmt);
    }
    tagStmt.run(newId, opts.copyTagsFromId, personalTagSpace(opts.personalOwner), overrides.libraryId, overrides.folderPath);
  }

  if (opts?.syncFts) syncMediaFts(db, newId);
  return newId;
}
