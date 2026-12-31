import { debugFallback } from '../services/logger.js';
import path from 'node:path';
import type { Stats } from 'node:fs';
import { ExifDateTime } from 'exiftool-vendored';
import sharp from 'sharp';
import type { MediaType } from '../types.js';
import { exiftool, safeExifToolPath } from './exifTool.js';
import { RAW_EXTS } from './formats.js';
import { reverseGeocodeOffline } from './geocoder.js';
import { probeVideo } from './videoPipeline.js';

export { exiftool } from './exifTool.js';

export interface ExtractedMetadata {
  takenAt: string;
  takenAtTs: number;
  monthBucket: string;
  dayBucket: string;
  timeSource: string;
  width: number;
  height: number;
  orientation: number;
  durationMs: number | null;
  isHDR?: boolean;
  cameraMake: string | null;
  cameraModel: string | null;
  lensModel: string | null;
  focalLength: string | null;
  aperture: string | null;
  shutterSpeed: string | null;
  iso: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  gpsLat: number | null;
  gpsLng: number | null;
  locationName: string | null;
  contentIdentifier: string | null;
}

interface ParsedWallDate {
  date: Date;
  monthBucket?: string;
  dayBucket?: string;
}

export function formatBucketsFromDate(
  date: Date,
  wallOverride?: { monthBucket?: string; dayBucket?: string },
): { takenAt: string; takenAtTs: number; monthBucket: string; dayBucket: string } {
  // A bare file timestamp has no capture zone. Keep its fallback date
  // stable across scans on hosts with different time zones.
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return {
    takenAt: date.toISOString(),
    takenAtTs: date.getTime(),
    monthBucket: wallOverride?.monthBucket ?? `${y}-${m}`,
    dayBucket: wallOverride?.dayBucket ?? `${y}-${m}-${d}`,
  };
}

function withWallBuckets(date: Date, year?: unknown, month?: unknown, day?: unknown): ParsedWallDate {
  if (
    typeof year === 'number' &&
    Number.isInteger(year) &&
    year >= 1 &&
    typeof month === 'number' &&
    Number.isInteger(month) &&
    month >= 1 &&
    month <= 12 &&
    typeof day === 'number' &&
    Number.isInteger(day) &&
    day >= 1 &&
    day <= 31
  ) {
    const monthBucket = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
    return { date, monthBucket, dayBucket: `${monthBucket}-${String(day).padStart(2, '0')}` };
  }
  return { date };
}

function parseExifDate(val: unknown): ParsedWallDate | null {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : { date: val };
  if (val instanceof ExifDateTime || (typeof val === 'object' && val !== null && 'toDate' in val)) {
    try {
      const obj = val as { toDate: () => Date; year?: number; month?: number; day?: number };
      const d = obj.toDate();
      if (d instanceof Date && !Number.isNaN(d.getTime()) && d.getFullYear() >= 1) {
        return withWallBuckets(d, obj.year, obj.month, obj.day);
      }
    } catch { debugFallback('metadata.parseExifDate'); }
    return null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    const wallMatch = trimmed.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})/);
    const d = new Date(trimmed.replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3'));
    if (!Number.isNaN(d.getTime()) && d.getFullYear() >= 1) {
      return wallMatch ? withWallBuckets(d, Number(wallMatch[1]), Number(wallMatch[2]), Number(wallMatch[3])) : { date: d };
    }
  }
  return null;
}

export function parseDateFromFilename(filename: string): Date | null {
  const base = path.basename(filename, path.extname(filename));
  const full = base.match(/(?:^|[^\d])(19\d{2}|20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})[-_ T](\d{2})[:_.]?(\d{2})[:_.]?(\d{2})(?:[^\d]|$)/);
  if (full) {
    const [, yy, mm, dd, hh, mi, ss] = full;
    const d = new Date(Number(yy), Number(mm) - 1, Number(dd), Number(hh), Number(mi), Number(ss));
    if (!Number.isNaN(d.getTime()) && d.getMonth() === Number(mm) - 1 && d.getDate() === Number(dd)) return d;
  }
  const dayOnly = base.match(/(?:^|[^\d])(19\d{2}|20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?:[^\d]|$)/);
  if (dayOnly) {
    const [, yy, mm, dd] = dayOnly;
    const mNum = Number(mm);
    const dNum = Number(dd);
    if (mNum >= 1 && mNum <= 12 && dNum >= 1 && dNum <= 31) {
      const d = new Date(Number(yy), mNum - 1, dNum, 12, 0, 0);
      if (!Number.isNaN(d.getTime()) && d.getMonth() === mNum - 1 && d.getDate() === dNum) return d;
    }
  }
  return null;
}

function formatShutterSpeed(val: unknown): string | null {
  if (typeof val === 'string') return val.endsWith('s') ? val : `${val}s`;
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val >= 1 ? `${Number(val.toFixed(2))}s` : `1/${Math.round(1 / val)}s`;
  return null;
}

function formatAperture(val: unknown): string | null {
  if (val == null) return null;
  const num = Number(val);
  if (Number.isFinite(num) && num > 0) return `f/${Number(num.toFixed(1))}`;
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function formatFocalLength(val: unknown): string | null {
  if (val == null) return null;
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return `${Math.round(val)}mm`;
  return typeof val === 'string' && val.trim() ? val.trim().replace(/\s+/g, '') : null;
}

function numOrNull(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function strOrNull(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const s = val.trim();
  return s.length > 0 ? s : null;
}

export async function isLikelyLivePhotoPair(photoPath: string, moviePath: string): Promise<boolean | null> {
  const movie = await probeVideo(moviePath).catch(() => null);
  if (!movie) return null;
  if (movie.contentIdentifier) {
    const tags = await exiftool.read(safeExifToolPath(photoPath)).catch(() => null);
    const stillId = strOrNull(tags?.ContentIdentifier) ?? strOrNull(tags && 'MediaGroupUUID' in tags ? tags.MediaGroupUUID : null);
    return stillId ? stillId.toLowerCase() === movie.contentIdentifier.toLowerCase() : true;
  }
  return movie.durationMs === null ? null : movie.durationMs <= 6500;
}

const photoCaptureDate = (tags: { DateTimeOriginal?: unknown; CreationDate?: unknown; CreateDate?: unknown; MediaCreateDate?: unknown }) =>
  parseExifDate(tags.DateTimeOriginal) ?? parseExifDate(tags.CreationDate) ?? parseExifDate(tags.CreateDate) ?? parseExifDate(tags.MediaCreateDate);

// Positive metadata only. A HEIC extension, wide gamut, a high bit depth or
// an HDR capture mode alone does not identify the dynamic range of the file.
export function photoIsHDR(tags: Record<string, unknown>): boolean {
  const aux = [tags.AuxiliaryImageType].flat();
  if (aux.some(type => typeof type === 'string' && /(?:^|[:/])(?:hdrgainmap|iso:ts:21496:-1:aux:gainmap)$/i.test(type))) return true;
  // ISO 21496-1 JPEGs produced by ImageIO expose a URN and a second image,
  // not the Adobe gain-map fields. An ordinary multi-picture JPEG is still SDR.
  if (tags.UniformResourceName === 'urn:iso:std:iso:ts:21496:-1' && Number(tags.NumberOfImages) > 1) return true;
  if (tags.GainMapImage || (tags.GainMapMax != null && Number(tags.HDRCapacityMax) > 0)) return true;
  const transfer = String(tags.TransferCharacteristics ?? '').trim();
  return /^(?:16|18|PQ|HLG|SMPTE ST 2084(?:, ITU BT\.2100 PQ)?|BT\.2100 HLG(?:, ARIB STD-B67)?)$/i.test(transfer);
}

export async function readPhotoHDR(filePath: string): Promise<boolean> {
  return photoIsHDR(await exiftool.read(safeExifToolPath(filePath)) as unknown as Record<string, unknown>);
}

export async function readPhotoDateForMigration(filePath: string) {
  const date = photoCaptureDate(await exiftool.read(safeExifToolPath(filePath)));
  return date ? formatBucketsFromDate(date.date, date) : null;
}

export async function extractMediaMetadata(
  filePath: string,
  ext: string,
  mediaType: MediaType,
  stat: Pick<Stats, 'mtime'>,
  filename = path.basename(filePath),
): Promise<ExtractedMetadata> {
  const [probe, tags] =
    mediaType === 'video'
      ? await Promise.all([
          probeVideo(filePath).catch(() => null),
          exiftool.read(safeExifToolPath(filePath)).then((t) => t as unknown as Record<string, unknown>).catch(() => ({} as Record<string, unknown>)),
        ])
      : [
          null,
          await exiftool.read(safeExifToolPath(filePath)).then((t) => t as unknown as Record<string, unknown>).catch(() => ({} as Record<string, unknown>)),
        ];

  const exifParsed = photoCaptureDate(tags) ?? (probe?.creationTime ? { date: probe.creationTime } : null);
  const filenameDate = !exifParsed ? parseDateFromFilename(filename) : null;
  const chosenDate = exifParsed?.date ?? filenameDate ?? stat.mtime;
  const wallDate = exifParsed ?? (filenameDate
    ? withWallBuckets(filenameDate, filenameDate.getFullYear(), filenameDate.getMonth() + 1, filenameDate.getDate())
    : undefined);
  const timeSource = exifParsed ? 'exif' : filenameDate ? 'filename' : 'mtime';
  const gpsLat = probe?.gpsLat ?? numOrNull(tags.GPSLatitude);
  const gpsLng = probe?.gpsLng ?? numOrNull(tags.GPSLongitude);
  const contentIdentifier = probe?.contentIdentifier ?? strOrNull(tags.ContentIdentifier) ?? strOrNull(tags.MediaGroupUUID) ?? null;

  let width = 0;
  let height = 0;
  let orientation = 1;
  if (mediaType === 'video') {
    width = probe?.width || numOrNull(tags.ImageWidth) || 0;
    height = probe?.height || numOrNull(tags.ImageHeight) || 0;
  } else {
    width = numOrNull(tags.ExifImageWidth) ?? numOrNull(tags.ImageWidth) ?? 0;
    height = numOrNull(tags.ExifImageHeight) ?? numOrNull(tags.ImageHeight) ?? 0;
    orientation = numOrNull(tags.Orientation) ?? 1;
    if (!RAW_EXTS.has(ext) && (!width || !height)) {
      try {
        const meta = await sharp(filePath, { failOn: 'none' }).metadata();
        width = meta.width ?? width;
        height = meta.height ?? height;
        orientation = meta.orientation ?? orientation;
      } catch { debugFallback('metadata.readImageSize'); }
    }
    if (orientation >= 5 && orientation <= 8 && width > 0 && height > 0) [width, height] = [height, width];
  }

  return {
    ...formatBucketsFromDate(chosenDate, wallDate),
    timeSource,
    width: width || 0,
    height: height || 0,
    orientation,
    durationMs: probe?.durationMs ?? null,
    isHDR: mediaType === 'photo' && Object.keys(tags).length ? photoIsHDR(tags) : undefined,
    cameraMake: strOrNull(tags.Make),
    cameraModel: strOrNull(tags.Model),
    lensModel: mediaType === 'video' ? strOrNull(tags.LensModel) : (strOrNull(tags.LensModel) ?? strOrNull(tags.LensID)),
    focalLength: mediaType === 'video' ? null : formatFocalLength(tags.FocalLength),
    aperture: mediaType === 'video' ? null : formatAperture(tags.FNumber ?? tags.ApertureValue),
    shutterSpeed: mediaType === 'video' ? null : formatShutterSpeed(tags.ExposureTime ?? tags.ShutterSpeedValue),
    iso: mediaType === 'video' ? null : numOrNull(tags.ISO),
    videoCodec: probe?.videoCodec ?? null,
    audioCodec: probe?.audioCodec ?? null,
    gpsLat,
    gpsLng,
    locationName: reverseGeocodeOffline(gpsLat, gpsLng),
    contentIdentifier,
  };
}
