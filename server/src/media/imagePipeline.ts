import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { createWriteStream, type BigIntStats } from 'node:fs';
import { pipeline as pump } from 'node:stream/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp, { type Sharp } from 'sharp';
import { copyWindowsFileWithMetadata, preserveFileMetadata } from './fileMetadata.js';
import { assertAtomicExchangeSupported, atomicFileOps } from './atomicFile.js';
import { acquireActiveStagingPath } from './fileTransfer.js';
import { fileRevision, syncDirectory } from './hash.js';
import { rgbaToThumbHash } from 'thumbhash';
import type { AppConfig } from '../config.js';
import type { MediaType, PhotoCropRect } from '../types.js';
import { HEIC_EXTS, RAW_EXTS } from './formats.js';
import { exiftool } from './metadata.js';
import { safeExifToolPath } from './exifTool.js';
import { extractVideoPoster, FFMPEG_BIN } from './videoPipeline.js';
import { openCheckedReadFile } from './osTrash.js';

const execFileAsync = promisify(execFile);
const MAX_EDIT_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_EDIT_PIXELS = 80_000_000;
let activeFullResolutionJobs = 0;

function reserveFullResolutionJob() {
  if (activeFullResolutionJobs >= 2) {
    throw Object.assign(new Error('高分辨率照片正在处理，请稍后重试'), { statusCode: 429 });
  }
  activeFullResolutionJobs++;
  return () => { activeFullResolutionJobs--; };
}

function checkEditInputSize(size: number) {
  if (size > MAX_EDIT_INPUT_BYTES) {
    throw Object.assign(new Error('图片文件超过 128 MiB 的编辑上限'), { statusCode: 413 });
  }
}

function checkEditDimensions(meta: { width?: number; height?: number }) {
  if ((meta.width ?? 0) * (meta.height ?? 0) > MAX_EDIT_PIXELS) {
    throw Object.assign(new Error('图片超过 8000 万像素的处理上限'), { statusCode: 413 });
  }
}

async function readEditInput(file: string) {
  const { handle, stat } = await openCheckedReadFile(file);
  try {
    const size = Number(stat.size);
    checkEditInputSize(size);
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
      if (bytesRead === 0) throw new Error('图片在读取期间已变化');
      offset += bytesRead;
    }
    const current = await handle.stat({ bigint: true });
    if (current.size !== stat.size || current.ctimeNs !== stat.ctimeNs) throw new Error('图片在读取期间已变化');
    return { stat, buffer };
  } finally {
    await handle.close();
  }
}

// libvips' operation cache can retain memory-mapped originals after thumbnailing,
// keeping an otherwise idle removable volume busy. Finished thumbnails live on disk.
sharp.cache(false);

export interface SmallThumbResult {
  thumbPath: string;
  thumbhash: string;
  phash: string | null;
  width: number;
  height: number;
}

const smallInFlight = new Map<number, Promise<SmallThumbResult>>();
const largeInFlight = new Map<number, Promise<string>>();

let cachedSharpHeicSupport: boolean | null = null;
let lastEvictAt = 0;

function isSharpHeicUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /heif|heic|no decode|not supported|unsupported|compression format|decoder|plugin/i.test(
    msg,
  );
}

export function getSmallThumbPath(cfg: AppConfig, mediaId: number): string {
  const shard = String(mediaId % 100);
  return path.join(cfg.thumbsSmDir, shard, `${mediaId}.webp`);
}

export function getLargeThumbPath(cfg: AppConfig, mediaId: number): string {
  const shard = String(mediaId % 100);
  return path.join(cfg.thumbsLgDir, shard, `${mediaId}.webp`);
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

async function makeTempFile(cfg: AppConfig, ext: string): Promise<string> {
  await fs.mkdir(cfg.tmpDir, { recursive: true });
  return path.join(cfg.tmpDir, `${crypto.randomUUID()}.${ext}`);
}

async function convertHeicFallback(
  cfg: AppConfig,
  inputPath: string,
  maxDim: number,
): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  const tmpJpg = await makeTempFile(cfg, 'jpg');
  try {
    if (process.platform === 'darwin') {
      await execFileAsync(
        '/usr/bin/sips',
        ['-s', 'format', 'jpeg', '-Z', String(maxDim), inputPath, '--out', tmpJpg],
        { timeout: 25000 },
      );
      return {
        filePath: tmpJpg,
        cleanup: async () => {
          await fs.unlink(tmpJpg).catch(() => {});
        },
      };
    }

    try {
      await execFileAsync('heif-convert', ['-q', '90', inputPath, tmpJpg], {
        timeout: 25000,
      });
    } catch {
      await execFileAsync(
        FFMPEG_BIN,
        ['-y', '-i', inputPath, '-frames:v', '1', '-q:v', '2', tmpJpg],
        { timeout: 25000 },
      );
    }
    return {
      filePath: tmpJpg,
      cleanup: async () => {
        await fs.unlink(tmpJpg).catch(() => {});
      },
    };
  } catch (err) {
    await fs.unlink(tmpJpg).catch(() => {});
    throw err;
  }
}

type PreviewAccess = { libraryRoot: string; checkAccess: () => void; fullResolution?: boolean };

async function stageCheckedPhoto(cfg: AppConfig, file: string, ext: string, access: PreviewAccess) {
  access.checkAccess();
  const { handle, stat } = await openCheckedReadFile(file, access.libraryRoot);
  let staging: string | undefined;
  const cleanup = async () => {
    if (staging) await fs.rm(staging, { recursive: true, force: true });
  };
  try {
    const size = Number(stat.size);
    if (access.fullResolution) checkEditInputSize(size);
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('照片尺寸无效');
    const space = await fs.statfs(cfg.tmpDir, { bigint: true });
    if (space.bavail * space.bsize < stat.size) throw new Error('可用空间不足，无法准备照片输入');
    staging = await fs.mkdtemp(path.join(cfg.tmpDir, 'share-photo-'));
    const saved = path.join(staging, /^[a-z0-9]{1,8}$/i.test(ext) ? 'source.' + ext : 'source');
    await pump(handle.createReadStream({ start: 0, end: size - 1, autoClose: false }),
      createWriteStream(saved, { flags: 'wx', mode: 0o600 }));
    if (fileRevision(await handle.stat({ bigint: true })) !== fileRevision(stat)) {
      throw new Error('照片在准备期间已变化');
    }
    access.checkAccess();
    return { saved, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  } finally {
    await handle.close();
  }
}

export async function decodeToSharpSource(
  cfg: AppConfig,
  inputPath: string,
  ext: string,
  mediaType: MediaType,
  durationMs: number | null,
  maxDim: number,
  forceHeicFallback = false,
  access?: PreviewAccess,
): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  if (mediaType === 'video') {
    const tmpPoster = await makeTempFile(cfg, 'jpg');
    try {
      await extractVideoPoster(inputPath, tmpPoster, durationMs,
        access && { ...access, tmpDir: cfg.tmpDir });
    } catch (error) {
      await fs.unlink(tmpPoster).catch(() => {});
      throw error;
    }
    return {
      filePath: tmpPoster,
      cleanup: async () => {
        await fs.unlink(tmpPoster).catch(() => {});
      },
    };
  }

  if (access) {
    const staged = await stageCheckedPhoto(cfg, inputPath, ext, access);
    try {
      const decoded = await decodeToSharpSource(cfg, staged.saved, ext, mediaType, durationMs, maxDim, forceHeicFallback);
      return { filePath: decoded.filePath, cleanup: async () => {
        try { await decoded.cleanup(); }
        finally { await staged.cleanup(); }
      } };
    } catch (error) {
      await staged.cleanup();
      throw error;
    }
  }

  if (HEIC_EXTS.has(ext)) {
    if (!forceHeicFallback && cachedSharpHeicSupport !== false) {
      return { filePath: inputPath, cleanup: async () => {} };
    }
    return convertHeicFallback(cfg, inputPath, maxDim);
  }

  if (RAW_EXTS.has(ext)) {
    const tmpJpg = await makeTempFile(cfg, 'jpg');
    try {
      await exiftool.extractPreview(safeExifToolPath(inputPath), safeExifToolPath(tmpJpg));
      if (await fileExistsNonEmpty(tmpJpg)) {
        return {
          filePath: tmpJpg,
          cleanup: async () => {
            await fs.unlink(tmpJpg).catch(() => {});
          },
        };
      }
    } catch {
      // try JpgFromRaw
    }

    try {
      await exiftool.extractJpgFromRaw(safeExifToolPath(inputPath), safeExifToolPath(tmpJpg));
      if (await fileExistsNonEmpty(tmpJpg)) {
        return {
          filePath: tmpJpg,
          cleanup: async () => {
            await fs.unlink(tmpJpg).catch(() => {});
          },
        };
      }
    } catch {
      // try sips on macOS
    }

    if (process.platform === 'darwin') {
      try {
        await execFileAsync(
          '/usr/bin/sips',
          ['-s', 'format', 'jpeg', '-Z', String(maxDim), inputPath, '--out', tmpJpg],
          { timeout: 30000 },
        );
        return {
          filePath: tmpJpg,
          cleanup: async () => {
            await fs.unlink(tmpJpg).catch(() => {});
          },
        };
      } catch (err) {
        await fs.unlink(tmpJpg).catch(() => {});
        throw err;
      }
    }

    await fs.unlink(tmpJpg).catch(() => {});
    throw new Error(`Unable to extract preview from RAW file: ${inputPath}`);
  }

  return { filePath: inputPath, cleanup: async () => {} };
}

/**
 * Computes a 64-bit difference hash (dHash) as a 16-char lowercase hex string
 * from an already-decoded small thumbnail buffer (zero disk I/O).
 */
async function computeDHashFromThumbBuffer(webpBuf: Buffer): Promise<string | null> {
  try {
    const gray = await sharp(webpBuf)
      .greyscale()
      .resize(9, 8, { fit: 'fill' })
      .raw()
      .toBuffer();
    if (gray.length < 72) return null;
    let bits = 0n;
    for (let row = 0; row < 8; row++) {
      const rowOffset = row * 9;
      for (let col = 0; col < 8; col++) {
        bits <<= 1n;
        if (gray[rowOffset + col] > gray[rowOffset + col + 1]) {
          bits |= 1n;
        }
      }
    }
    return bits.toString(16).padStart(16, '0');
  } catch {
    return null;
  }
}

const MAX_CONCURRENT_PREVIEWS = 6;
let activePreviewJobs = 0;
const previewWaiters: Array<() => void> = [];

async function acquirePreviewSlot(): Promise<() => void> {
  if (activePreviewJobs >= MAX_CONCURRENT_PREVIEWS) {
    await new Promise<void>((resolve) => previewWaiters.push(resolve));
  }
  activePreviewJobs++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activePreviewJobs = Math.max(0, activePreviewJobs - 1);
    const next = previewWaiters.shift();
    if (next) next();
  };
}

export async function generateSmallThumbAndHash(
  cfg: AppConfig,
  mediaId: number,
  inputPath: string,
  ext: string,
  mediaType: MediaType,
  durationMs: number | null,
  access?: PreviewAccess,
): Promise<SmallThumbResult> {
  access?.checkAccess();
  const existingPromise = smallInFlight.get(mediaId);
  if (existingPromise) {
    const res = await existingPromise;
    access?.checkAccess();
    return res;
  }

  const task = (async () => {
    const releaseSlot = await acquirePreviewSlot();
    try {
      const outPath = getSmallThumbPath(cfg, mediaId);
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      const sharedAccess = access
        ? { libraryRoot: access.libraryRoot, checkAccess: () => {} }
        : undefined;

      const runWithSource = async (forceHeicFallback: boolean) => {
        const source = await decodeToSharpSource(
          cfg,
          inputPath,
          ext,
          mediaType,
          durationMs,
          400,
          forceHeicFallback,
          sharedAccess,
        );

        let tmpOut: string | null = null;
        try {
          // Lightweight header inspection (does not decode pixel stream)
          const srcMeta = await sharp(source.filePath, {
            failOn: 'none',
            limitInputPixels: MAX_EDIT_PIXELS,
          })
            .metadata()
            .catch(() => null);

          // Single pixel decode of original file -> 400px WebP in memory
          const { data: webpBuf, info: outInfo } = await sharp(source.filePath, {
            failOn: HEIC_EXTS.has(ext) && !forceHeicFallback ? 'error' : 'none',
            limitInputPixels: MAX_EDIT_PIXELS,
          })
            .rotate()
            .resize({
              width: 400,
              height: 400,
              fit: 'inside',
              withoutEnlargement: true,
            })
            .webp({ quality: 78 })
            .toBuffer({ resolveWithObject: true });

          if (HEIC_EXTS.has(ext) && !forceHeicFallback) {
            cachedSharpHeicSupport = true;
          }

          tmpOut = `${outPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
          await fs.writeFile(tmpOut, webpBuf);
          await fs.rename(tmpOut, outPath);
          tmpOut = null;

          // Compute ThumbHash + 64-bit dHash from the tiny 400px WebP buffer (no re-decoding of multi-MP original!)
          const [{ data: rgbaBuf, info: rgbaInfo }, phash] = await Promise.all([
            sharp(webpBuf)
              .resize({
                width: 100,
                height: 100,
                fit: 'inside',
                withoutEnlargement: true,
              })
              .ensureAlpha()
              .raw()
              .toBuffer({ resolveWithObject: true }),
            mediaType === 'photo'
              ? computeDHashFromThumbBuffer(webpBuf)
              : Promise.resolve(null),
          ]);

          const hashBytes = rgbaToThumbHash(
            rgbaInfo.width,
            rgbaInfo.height,
            rgbaBuf,
          );
          const thumbhash = Buffer.from(hashBytes).toString('base64');

          let width = srcMeta?.width ?? outInfo.width;
          let height = srcMeta?.height ?? outInfo.height;
          const orient = srcMeta?.orientation ?? 1;
          if (orient >= 5 && orient <= 8) {
            [width, height] = [height, width];
          }

          return {
            thumbPath: outPath,
            thumbhash,
            phash,
            width: width || outInfo.width,
            height: height || outInfo.height,
          };
        } catch (err) {
          if (tmpOut) await fs.unlink(tmpOut).catch(() => {});
          throw err;
        } finally {
          await source.cleanup();
        }
      };

      if (HEIC_EXTS.has(ext) && cachedSharpHeicSupport === null) {
        try {
          return await runWithSource(false);
        } catch (primaryErr) {
          const res = await runWithSource(true);
          if (isSharpHeicUnsupportedError(primaryErr)) {
            cachedSharpHeicSupport = false;
          }
          return res;
        }
      }

      return await runWithSource(false);
    } finally {
      releaseSlot();
    }
  })().finally(() => {
    smallInFlight.delete(mediaId);
  });

  smallInFlight.set(mediaId, task);
  const result = await task;
  access?.checkAccess();
  return result;
}

export async function ensureLargePreview(
  cfg: AppConfig,
  mediaId: number,
  inputPath: string,
  ext: string,
  mediaType: MediaType,
  durationMs: number | null,
  access?: PreviewAccess,
): Promise<string> {
  access?.checkAccess();
  const outPath = getLargeThumbPath(cfg, mediaId);
  if (await fileExistsNonEmpty(outPath)) {
    const now = new Date();
    fs.utimes(outPath, now, now).catch(() => {});
    return outPath;
  }

  const existingPromise = largeInFlight.get(mediaId);
  if (existingPromise) {
    const res = await existingPromise;
    access?.checkAccess();
    return res;
  }

  const task = (async () => {
    const releaseSlot = await acquirePreviewSlot();
    try {
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      const sharedAccess = access
        ? { libraryRoot: access.libraryRoot, checkAccess: () => {} }
        : undefined;

      const runLarge = async (forceHeicFallback: boolean) => {
        const source = await decodeToSharpSource(
          cfg,
          inputPath,
          ext,
          mediaType,
          durationMs,
          1800,
          forceHeicFallback,
          sharedAccess,
        );
        let tmpOut: string | null = null;
        try {
          tmpOut = `${outPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
          await sharp(source.filePath, {
            failOn: HEIC_EXTS.has(ext) && !forceHeicFallback ? 'error' : 'none',
            limitInputPixels: MAX_EDIT_PIXELS,
          })
            .rotate()
            .resize({
              width: 1800,
              height: 1800,
              fit: 'inside',
              withoutEnlargement: true,
            })
            .webp({ quality: 84 })
            .toFile(tmpOut);

          if (HEIC_EXTS.has(ext) && !forceHeicFallback) {
            cachedSharpHeicSupport = true;
          }

          await fs.rename(tmpOut, outPath);
          tmpOut = null;

          if (Date.now() - lastEvictAt > 60_000) {
            lastEvictAt = Date.now();
            pruneLargeThumbCache(cfg).catch(() => {});
          }
          return outPath;
        } catch (err) {
          if (tmpOut) await fs.unlink(tmpOut).catch(() => {});
          throw err;
        } finally {
          await source.cleanup();
        }
      };

      if (HEIC_EXTS.has(ext) && cachedSharpHeicSupport === null) {
        try {
          return await runLarge(false);
        } catch (primaryErr) {
          const res = await runLarge(true);
          if (isSharpHeicUnsupportedError(primaryErr)) {
            cachedSharpHeicSupport = false;
          }
          return res;
        }
      }

      return await runLarge(false);
    } finally {
      releaseSlot();
    }
  })().finally(() => {
    largeInFlight.delete(mediaId);
  });

  largeInFlight.set(mediaId, task);
  const result = await task;
  access?.checkAccess();
  return result;
}

export async function pruneLargeThumbCache(cfg: AppConfig): Promise<void> {
  const files: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
  let totalBytes = 0;

  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.webp')) {
        const st = await fs.stat(full).catch(() => null);
        if (st) {
          totalBytes += st.size;
          files.push({ filePath: full, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    }
  }

  await walk(cfg.thumbsLgDir);
  if (totalBytes <= cfg.lgCacheMaxBytes) return;

  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const targetBytes = Math.floor(cfg.lgCacheMaxBytes * 0.85);
  for (const f of files) {
    if (totalBytes <= targetBytes) break;
    await fs.unlink(f.filePath).catch(() => {});
    totalBytes -= f.size;
  }
}

export async function deleteCachedThumbs(
  cfg: AppConfig,
  mediaId: number,
  faceIds: number[] = [],
): Promise<void> {
  const tasks: Array<Promise<unknown>> = [
    fs.unlink(getSmallThumbPath(cfg, mediaId)).catch(() => {}),
    fs.unlink(getLargeThumbPath(cfg, mediaId)).catch(() => {}),
    fs
      .unlink(path.join(cfg.videoPreviewsDir, `${mediaId}.mp4`))
      .catch(() => {}),
  ];
  for (const fid of faceIds) {
    tasks.push(
      fs.unlink(path.join(cfg.facesCacheDir, `${fid}.webp`)).catch(() => {}),
    );
  }
  await Promise.all(tasks);
}

export async function renderJpegExportBuffer(
  cfg: AppConfig,
  inputPath: string,
  ext: string,
  maxDim: number,
  jpegQuality: number,
  libraryRoot?: string,
  checkAccess?: () => void,
): Promise<Buffer> {
  const release = reserveFullResolutionJob();
  let source: Awaited<ReturnType<typeof decodeToSharpSource>> | undefined;
  try {
    source = await decodeToSharpSource(
      cfg,
      inputPath,
      ext,
      'photo',
      null,
      maxDim,
      false,
      libraryRoot && checkAccess
        ? { libraryRoot, checkAccess, fullResolution: true }
        : undefined,
    );
    const pipeline = sharp(source.filePath, {
      failOn: 'none',
      limitInputPixels: MAX_EDIT_PIXELS,
    });
    checkEditDimensions(await pipeline.metadata());
    return await pipeline
      .rotate()
      .resize({
        width: maxDim,
        height: maxDim,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: jpegQuality, mozjpeg: true })
      .toBuffer();
  } finally {
    try {
      await source?.cleanup();
    } finally {
      release();
    }
  }
}

/**
 * Strips GPS & camera EXIF metadata when downloading a shared photo with privacy protection enabled.
 */
export async function renderPrivacyStrippedPhotoBuffer(
  cfg: AppConfig,
  inputPath: string,
  ext: string,
  libraryRoot: string,
  checkAccess: () => void,
): Promise<{ buffer: Buffer; mimeType: string; downloadExt: string }> {
  const release = reserveFullResolutionJob();
  let source: Awaited<ReturnType<typeof decodeToSharpSource>> | undefined;
  try {
    source = await decodeToSharpSource(cfg, inputPath, ext, 'photo', null, 4096, false,
      { libraryRoot, checkAccess, fullResolution: true });
    const pipeline = sharp(source.filePath, { failOn: 'none', limitInputPixels: MAX_EDIT_PIXELS });
    checkEditDimensions(await pipeline.metadata());
    pipeline.rotate();
    if (ext === 'png') {
      return {
        buffer: await pipeline.png().toBuffer(),
        mimeType: 'image/png',
        downloadExt: '.png',
      };
    }
    if (ext === 'webp') {
      return {
        buffer: await pipeline.webp({ quality: 92 }).toBuffer(),
        mimeType: 'image/webp',
        downloadExt: '.webp',
      };
    }
    return {
      buffer: await pipeline.jpeg({ quality: 92, mozjpeg: true }).toBuffer(),
      mimeType: 'image/jpeg',
      downloadExt: '.jpg',
    };
  } finally {
    try { await source?.cleanup(); } finally { release(); }
  }
}

const ROTATABLE_PIXEL_EXTS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'avif',
  'tif',
  'tiff',
]);

// A camera JPEG can carry another image (MPO or a gain map) or a motion track
// after its first end-of-image marker. Skip marker payloads and stuffed entropy bytes.
function jpegHasExtraContent(data: Buffer): boolean {
  if (data[0] !== 0xff || data[1] !== 0xd8) return false;
  let pos = 2;
  while (pos < data.length) {
    pos = data.indexOf(0xff, pos);
    if (pos === -1) break;
    while (data[pos] === 0xff) pos++;
    const marker = data[pos++];
    if (marker === 0xd9) return data.subarray(pos).some(byte => byte !== 0);
    if (marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > data.length) break;
    const size = data.readUInt16BE(pos);
    if (size < 2) break;
    if (marker === 0xe2 && data.toString('latin1', pos + 2, pos + 6) === 'MPF\0') return true;
    pos += size;
  }
  throw new Error('JPEG 原件结构不完整，已停止旋转');
}

function pixelFileHash(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function isEditableInPlaceExt(ext: string): boolean {
  return ROTATABLE_PIXEL_EXTS.has(ext.toLowerCase());
}

export interface PhotoTransformOptions {
  rotate?: 0 | 90 | 180 | 270;
  flipH?: boolean;
  flipV?: boolean;
  crop?: PhotoCropRect | null;
}

export function normalizeCropRect(
  crop: PhotoCropRect | null | undefined,
): PhotoCropRect | null {
  if (!crop) return null;
  const x = Number(crop.x);
  const y = Number(crop.y);
  const width = Number(crop.width);
  const height = Number(crop.height);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    throw Object.assign(new Error('裁剪区域坐标无效'), { statusCode: 400 });
  }
  const cx = Math.max(0, Math.min(0.99, x));
  const cy = Math.max(0, Math.min(0.99, y));
  const cw = Math.max(0.01, Math.min(1 - cx, width));
  const ch = Math.max(0.01, Math.min(1 - cy, height));
  if (cx === 0 && cy === 0 && cw >= 0.9999 && ch >= 0.9999) {
    return null;
  }
  return { x: cx, y: cy, width: cw, height: ch };
}

export function transformFaceBoxes<
  T extends { id: number; boxX: number; boxY: number; boxW: number; boxH: number },
>(
  faces: T[],
  opts: PhotoTransformOptions,
): {
  kept: Array<{ id: number; boxX: number; boxY: number; boxW: number; boxH: number }>;
  droppedIds: number[];
} {
  const angle = opts.rotate ?? 0;
  const flipH = Boolean(opts.flipH);
  const flipV = Boolean(opts.flipV);
  const crop = normalizeCropRect(opts.crop);

  const kept: Array<{
    id: number;
    boxX: number;
    boxY: number;
    boxW: number;
    boxH: number;
  }> = [];
  const droppedIds: number[] = [];

  for (const f of faces) {
    let x = f.boxX;
    let y = f.boxY;
    let w = f.boxW;
    let h = f.boxH;

    if (angle === 90) {
      const nx = 1 - (y + h);
      const ny = x;
      x = nx;
      y = ny;
      [w, h] = [h, w];
    } else if (angle === 180) {
      x = 1 - (x + w);
      y = 1 - (y + h);
    } else if (angle === 270) {
      const nx = y;
      const ny = 1 - (x + w);
      x = nx;
      y = ny;
      [w, h] = [h, w];
    }

    if (flipH) {
      x = 1 - (x + w);
    }
    if (flipV) {
      y = 1 - (y + h);
    }

    if (crop) {
      const ix1 = Math.max(x, crop.x);
      const iy1 = Math.max(y, crop.y);
      const ix2 = Math.min(x + w, crop.x + crop.width);
      const iy2 = Math.min(y + h, crop.y + crop.height);
      const iw = ix2 - ix1;
      const ih = iy2 - iy1;
      const origArea = Math.max(1e-6, w * h);
      if (iw <= 0.008 || ih <= 0.008 || (iw * ih) / origArea < 0.35) {
        droppedIds.push(f.id);
        continue;
      }
      x = (ix1 - crop.x) / crop.width;
      y = (iy1 - crop.y) / crop.height;
      w = iw / crop.width;
      h = ih / crop.height;
    }

    kept.push({
      id: f.id,
      boxX: Math.max(0, Math.min(1, x)),
      boxY: Math.max(0, Math.min(1, y)),
      boxW: Math.max(0.01, Math.min(1, w)),
      boxH: Math.max(0.01, Math.min(1, h)),
    });
  }

  return { kept, droppedIds };
}

async function applySharpTransformStages(
  inputSource: Buffer | string,
  srcOrientation: number | undefined,
  opts: PhotoTransformOptions,
  failOn: 'warning' | 'none' = 'warning',
): Promise<Sharp> {
  const angle = opts.rotate ?? 0;
  const flipH = Boolean(opts.flipH);
  const flipV = Boolean(opts.flipV);
  const crop = normalizeCropRect(opts.crop);

  // Use lossless PNG intermediate ONLY when chaining incompatible Sharp stages
  // (e.g. non-1 EXIF orientation + explicit angle, or rotation/flip + pixel extract),
  // completely avoiding Sharp's default Q80 JPEG intermediate generation loss!
  let workSource: Buffer | string = inputSource;
  if (srcOrientation && srcOrientation !== 1) {
    workSource = await sharp(workSource, { failOn })
      .rotate()
      .keepMetadata()
      .withMetadata({ orientation: 1 })
      .png({ compressionLevel: 1 })
      .toBuffer();
  }

  // Sharp internally executes .flip() / .flop() BEFORE .rotate(angle) on a single instance.
  // To achieve post-rotation screen-space Flip(flipH, flipV) ∘ Rotate(angle), swap preFlop <-> preFlip when angle is 90° or 270°!
  const swapAxes = angle === 90 || angle === 270;
  const preFlop = swapAxes ? flipV : flipH;
  const preFlip = swapAxes ? flipH : flipV;

  if (crop && (angle !== 0 || flipH || flipV)) {
    let stage = sharp(workSource, { failOn });
    if (angle !== 0) stage = stage.rotate(angle);
    if (preFlop) stage = stage.flop();
    if (preFlip) stage = stage.flip();
    workSource = await stage
      .keepMetadata()
      .withMetadata({ orientation: 1 })
      .png({ compressionLevel: 1 })
      .toBuffer();

    const meta = await sharp(workSource, { failOn: 'none' }).metadata();
    const W = meta.width ?? 0;
    const H = meta.height ?? 0;
    if (W < 2 || H < 2) {
      throw Object.assign(new Error('图片尺寸过小，无法执行裁剪'), { statusCode: 400 });
    }
    const left = Math.max(0, Math.min(W - 1, Math.round(crop.x * W)));
    const top = Math.max(0, Math.min(H - 1, Math.round(crop.y * H)));
    const width = Math.max(1, Math.min(W - left, Math.round(crop.width * W)));
    const height = Math.max(1, Math.min(H - top, Math.round(crop.height * H)));
    return sharp(workSource, { failOn })
      .extract({ left, top, width, height })
      .keepMetadata()
      .withMetadata({ orientation: 1 });
  }

  if (crop) {
    const meta = await sharp(workSource, { failOn: 'none' }).metadata();
    const W = meta.width ?? 0;
    const H = meta.height ?? 0;
    if (W < 2 || H < 2) {
      throw Object.assign(new Error('图片尺寸过小，无法执行裁剪'), { statusCode: 400 });
    }
    const left = Math.max(0, Math.min(W - 1, Math.round(crop.x * W)));
    const top = Math.max(0, Math.min(H - 1, Math.round(crop.y * H)));
    const width = Math.max(1, Math.min(W - left, Math.round(crop.width * W)));
    const height = Math.max(1, Math.min(H - top, Math.round(crop.height * H)));
    return sharp(workSource, { failOn })
      .extract({ left, top, width, height })
      .keepMetadata()
      .withMetadata({ orientation: 1 });
  }

  let pipeline = sharp(workSource, { failOn });
  if (angle !== 0) pipeline = pipeline.rotate(angle);
  if (preFlop) pipeline = pipeline.flop();
  if (preFlip) pipeline = pipeline.flip();
  return pipeline.keepMetadata().withMetadata({ orientation: 1 });
}

async function encodeSharpToExt(
  pipeline: Sharp,
  lowerExt: string,
): Promise<Buffer> {
  if (lowerExt === 'png') {
    return pipeline.png().toBuffer();
  }
  if (lowerExt === 'webp') {
    return pipeline.webp({ quality: 93 }).toBuffer();
  }
  if (lowerExt === 'avif') {
    return pipeline.avif({ quality: 82 }).toBuffer();
  }
  if (lowerExt === 'tif' || lowerExt === 'tiff') {
    return pipeline.tiff().toBuffer();
  }
  return pipeline
    .jpeg({ quality: 95, mozjpeg: true, chromaSubsampling: '4:4:4' })
    .toBuffer();
}

export async function renderTransformedPhotoCopyBuffer(
  cfg: AppConfig,
  absPath: string,
  ext: string,
  opts: PhotoTransformOptions,
  access?: PreviewAccess,
): Promise<{
  buffer: Buffer;
  outExt: string;
  mimeType: string;
  width: number;
  height: number;
}> {
  const lowerExt = ext.toLowerCase();
  const release = reserveFullResolutionJob();
  let source: Awaited<ReturnType<typeof decodeToSharpSource>> | undefined;
  try {
    if (!access) checkEditInputSize((await fs.stat(absPath)).size);
    source = await decodeToSharpSource(cfg, absPath, lowerExt, 'photo', null, 8192, false,
      access && { ...access, fullResolution: true });
    const srcMeta = await sharp(source.filePath, { failOn: 'none' }).metadata();
    checkEditDimensions(srcMeta);
    const pipeline = await applySharpTransformStages(
      source.filePath,
      srcMeta.orientation,
      opts,
      'none',
    );
    const outExt =
      lowerExt === 'png' ? 'png' : lowerExt === 'webp' ? 'webp' : 'jpg';
    const mimeType =
      outExt === 'png'
        ? 'image/png'
        : outExt === 'webp'
          ? 'image/webp'
          : 'image/jpeg';
    const buffer = await encodeSharpToExt(pipeline, outExt);
    const outMeta = await sharp(buffer).metadata();
    return {
      buffer,
      outExt,
      mimeType,
      width: outMeta.width ?? 0,
      height: outMeta.height ?? 0,
    };
  } finally {
    try { await source?.cleanup(); } finally { release(); }
  }
}

export async function transformPhotoFile(
  absPath: string,
  ext: string,
  opts: PhotoTransformOptions,
): Promise<{
  width: number;
  height: number;
  fileSize: number;
  mtimeMs: number;
  originalBackup: string;
  inputHash: string;
  outputHash: string;
}> {
  const lowerExt = ext.toLowerCase();
  if (!ROTATABLE_PIXEL_EXTS.has(lowerExt)) {
    throw Object.assign(
      new Error(
        '暂不支持直接覆写 RAW/HEIC 原文件，请选择「另存为新照片」以无损保留原文件',
      ),
      { statusCode: 400 },
    );
  }

  const angle = opts.rotate ?? 0;
  const crop = normalizeCropRect(opts.crop);
  if (angle === 0 && !opts.flipH && !opts.flipV && !crop) {
    throw Object.assign(new Error('未指定任何旋转、翻转或裁剪调整'), {
      statusCode: 400,
    });
  }

  if (process.platform !== 'win32') {
    await assertAtomicExchangeSupported(path.dirname(absPath));
  }

  const release = reserveFullResolutionJob();
  const releaseActive = acquireActiveStagingPath(path.dirname(absPath));
  try {
    const { stat: before, buffer: inputBuf } = await readEditInput(absPath);
    const avifSequence = inputBuf.toString('ascii', 4, 12) === 'ftypavis';
    if (avifSequence || jpegHasExtraContent(inputBuf)) {
      throw Object.assign(
        new Error('照片包含多帧或附加影像，已保留原件（可使用「另存为新照片」）'),
        { statusCode: 409 },
      );
    }
    const srcMeta = await sharp(inputBuf, { failOn: 'warning' }).metadata();
    checkEditDimensions(srcMeta);
    let animatedPng = false;
    if (srcMeta.format === 'png') {
      for (
        let offset = 8;
        offset + 12 <= inputBuf.length;
        offset += 12 + inputBuf.readUInt32BE(offset)
      ) {
        const type = inputBuf.toString('ascii', offset + 4, offset + 8);
        if (type === 'IDAT') break;
        if (type === 'acTL') {
          animatedPng = true;
          break;
        }
      }
    }
    if ((srcMeta.pages ?? 1) > 1 || srcMeta.subifds || animatedPng) {
      throw Object.assign(
        new Error('多帧或多页照片暂不支持原地改写，全部原始内容已保留'),
        { statusCode: 409 },
      );
    }

    const transformedPipeline = await applySharpTransformStages(
      inputBuf,
      srcMeta?.orientation,
      { ...opts, crop },
      'warning',
    );
    const outBuf = await encodeSharpToExt(transformedPipeline, lowerExt);

    const result = process.platform === 'win32'
      ? await rotateWindowsWithBackup(absPath, before, inputBuf, outBuf)
      : await commitPosixInPlaceWithBackup(absPath, lowerExt, before, inputBuf, outBuf);
    return { ...result, inputHash: pixelFileHash(inputBuf), outputHash: pixelFileHash(outBuf) };
  } finally {
    releaseActive();
    release();
  }
}

export async function rotatePhotoFile(
  absPath: string,
  ext: string,
  angle: 90 | 180 | 270,
): Promise<{
  width: number;
  height: number;
  fileSize: number;
  mtimeMs: number;
  originalBackup: string;
  inputHash: string;
  outputHash: string;
}> {
  const lowerExt = ext.toLowerCase();
  if (!ROTATABLE_PIXEL_EXTS.has(lowerExt)) {
    throw Object.assign(
      new Error(
        '暂不支持直接旋转 RAW/HEIC 原文件，以保护原图无损；JPG/PNG/WebP/AVIF 支持一键旋转',
      ),
      { statusCode: 400 },
    );
  }
  return transformPhotoFile(absPath, ext, { rotate: angle });
}

async function commitPosixInPlaceWithBackup(
  absPath: string,
  lowerExt: string,
  before: BigIntStats,
  inputBuf: Buffer,
  outBuf: Buffer,
): Promise<{
  width: number;
  height: number;
  fileSize: number;
  mtimeMs: number;
  originalBackup: string;
}> {
  let originalBackup: string;
  const tmpPath = path.join(
    path.dirname(absPath),
    `.lumina-rot-${crypto.randomUUID()}.${lowerExt}`,
  );
  let tmpOwned: BigIntStats | undefined;
  let recoveryDirectory: string | undefined;
  try {
    await fs.writeFile(tmpPath, outBuf, { flag: 'wx' });
    const tmpStat = await fs.lstat(tmpPath, { bigint: true });
    if (
      !tmpStat.isFile() ||
      tmpStat.nlink !== 1n ||
      (tmpStat.dev === before.dev && tmpStat.ino === before.ino)
    ) {
      throw new Error('旋转临时文件身份不安全，已保留原片');
    }
    tmpOwned = tmpStat;
    await preserveFileMetadata(absPath, tmpPath, before, tmpStat);
    // Guarantee mtime strictly advances so immutable/ETag caches invalidate even within the same ms
    const nextMs = Math.max(Date.now(), Math.round(Number(before.mtimeMs)) + 2);
    const rotatedAt = new Date(nextMs);
    await fs.utimes(tmpPath, rotatedAt, rotatedAt);
    tmpOwned = await fs.lstat(tmpPath, { bigint: true });
    // Never replace the working image until an exact original has been saved.
    const backupRoot = path.join(path.dirname(absPath), '.lumina-originals');
    await fs
      .mkdir(backupRoot)
      .catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
    if (!(await fs.lstat(backupRoot)).isDirectory())
      throw new Error('原片保存目录无法使用');
    const revision = await fs.mkdtemp(path.join(backupRoot, 'rotation-'));
    recoveryDirectory = revision;
    originalBackup = path.join(revision, path.basename(absPath));
    let backupCreated: BigIntStats;
    const original = await fs.open(originalBackup, 'wx');
    try {
      await original.writeFile(inputBuf);
      await original.sync();
      backupCreated = await original.stat({ bigint: true });
    } finally {
      await original.close();
    }
    await preserveFileMetadata(absPath, originalBackup, before, backupCreated);
    const savedOriginal = await fs.open(originalBackup, 'r');
    try {
      const opened = await savedOriginal.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.dev !== backupCreated.dev ||
        opened.ino !== backupCreated.ino ||
        !inputBuf.equals(await savedOriginal.readFile())
      )
        throw new Error('保存原片时内容发生变化');
      await savedOriginal.sync();
      const afterBackup = await savedOriginal.stat({ bigint: true });
      const backupPath = await fs.lstat(originalBackup, { bigint: true });
      if (
        opened.dev !== afterBackup.dev ||
        opened.ino !== afterBackup.ino ||
        opened.size !== afterBackup.size ||
        opened.mtimeNs !== afterBackup.mtimeNs ||
        opened.ctimeNs !== afterBackup.ctimeNs ||
        afterBackup.dev !== backupPath.dev ||
        afterBackup.ino !== backupPath.ino
      )
        throw new Error('保存原片时文件已变化');
    } finally {
      await savedOriginal.close();
    }
    const now = await fs.stat(absPath, { bigint: true });
    if (
      now.dev !== before.dev ||
      now.ino !== before.ino ||
      now.ctimeNs !== before.ctimeNs ||
      now.mtimeNs !== before.mtimeNs ||
      now.size !== before.size
    ) {
      throw Object.assign(new Error('原片在旋转期间发生变化，请重新打开'), {
        statusCode: 409,
      });
    }
    const guard = path.join(revision, '.live-original');
    await fs.link(absPath, guard);
    const guarded = await fs.lstat(guard, { bigint: true });
    if (
      !guarded.isFile() ||
      guarded.dev !== before.dev ||
      guarded.ino !== before.ino ||
      guarded.size !== before.size ||
      guarded.mtimeNs !== before.mtimeNs
    ) {
      throw Object.assign(
        new Error(`原片在旋转期间发生变化，已保留 ${guard}`),
        { statusCode: 409 },
      );
    }
    await syncDirectory(revision);
    await syncDirectory(path.dirname(absPath));
    const tmpReady = await fs.lstat(tmpPath, { bigint: true });
    if (
      tmpReady.dev !== tmpOwned.dev ||
      tmpReady.ino !== tmpOwned.ino ||
      tmpReady.size !== tmpOwned.size ||
      tmpReady.mtimeNs !== tmpOwned.mtimeNs ||
      tmpReady.ctimeNs !== tmpOwned.ctimeNs ||
      !outBuf.equals(await fs.readFile(tmpPath))
    ) {
      throw new Error('旋转临时文件已变化，已保留原片');
    }

    await atomicFileOps.exchangeFiles(tmpPath, absPath);
    const displaced = await fs.lstat(tmpPath, { bigint: true });
    const published = await fs.lstat(absPath, { bigint: true });
    if (
      !displaced.isFile() ||
      displaced.dev !== before.dev ||
      displaced.ino !== before.ino ||
      displaced.size !== before.size ||
      displaced.mtimeNs !== before.mtimeNs ||
      !inputBuf.equals(await fs.readFile(tmpPath)) ||
      published.dev !== tmpReady.dev ||
      published.ino !== tmpReady.ino ||
      !outBuf.equals(await fs.readFile(absPath))
    ) {
      throw Object.assign(
        new Error(`旋转提交时文件发生变化；被替换的文件保存在 ${tmpPath}`),
        { statusCode: 409 },
      );
    }
    const displacedBackup = path.join(revision, '.displaced-original');
    await atomicFileOps.renameNoReplace(tmpPath, displacedBackup);
    await syncDirectory(path.dirname(absPath));
    await syncDirectory(revision);
  } catch (err) {
    if (tmpOwned) {
      const retained = await fs.lstat(tmpPath).catch(() => null);
      if (retained && err instanceof Error)
        err.message += `；临时文件保存在 ${tmpPath}`;
    }
    if (recoveryDirectory && err instanceof Error)
      err.message += `；恢复文件保存在 ${recoveryDirectory}`;
    throw err;
  }

  const [meta, st] = await Promise.all([
    sharp(outBuf).metadata(),
    fs.stat(absPath),
  ]);
  let width = meta.width ?? 0;
  let height = meta.height ?? 0;
  if ((meta.orientation ?? 1) >= 5 && (meta.orientation ?? 1) <= 8) {
    [width, height] = [height, width];
  }

  return {
    width,
    height,
    fileSize: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    originalBackup: path.relative(path.dirname(absPath), originalBackup),
  };
}

export async function revertPhotoToOriginal(
  absPath: string,
  ext: string,
  original: { backupFile: string; originalHash: string; editedHash: string },
): Promise<{
  width: number;
  height: number;
  orientation: number;
  fileSize: number;
  mtimeMs: number;
}> {
  const lowerExt = ext.toLowerCase();
  if (process.platform !== 'win32') {
    await assertAtomicExchangeSupported(path.dirname(absPath));
  }

  const release = reserveFullResolutionJob();
  const releaseActive = acquireActiveStagingPath(path.dirname(absPath));
  try {
    const { stat: before, buffer: currentBuf } = await readEditInput(absPath);
    const { stat: origStat, buffer: origBuf } = await readEditInput(original.backupFile);

    if (pixelFileHash(currentBuf) !== original.editedHash || pixelFileHash(origBuf) !== original.originalHash) {
      throw Object.assign(new Error('照片或备份内容已更改，无法确认编辑历史'), { statusCode: 409 });
    }

    if (process.platform === 'win32') {
      const res = await rotateWindowsWithBackup(absPath, before, currentBuf, origBuf);
      const origMeta = await sharp(origBuf, { failOn: 'none' }).metadata();
      let width = origMeta.width ?? res.width;
      let height = origMeta.height ?? res.height;
      const orient = origMeta.orientation ?? 1;
      if (orient >= 5 && orient <= 8) [width, height] = [height, width];
      return {
        width,
        height,
        orientation: orient,
        fileSize: res.fileSize,
        mtimeMs: res.mtimeMs,
      };
    }

    const tmpPath = path.join(
      path.dirname(absPath),
      `.lumina-rot-${crypto.randomUUID()}.${lowerExt}`,
    );
    let exchanged = false;
    try {
      await fs.writeFile(tmpPath, origBuf, { flag: 'wx' });
      const tmpStat = await fs.lstat(tmpPath, { bigint: true });
      await preserveFileMetadata(original.backupFile, tmpPath, origStat, tmpStat);
      const nextMs = Math.max(Date.now(), Math.round(Number(before.mtimeMs)) + 2);
      const revertedAt = new Date(nextMs);
      await fs.utimes(tmpPath, revertedAt, revertedAt);

      const now = await fs.stat(absPath, { bigint: true });
      if (
        now.dev !== before.dev ||
        now.ino !== before.ino ||
        now.size !== before.size ||
        now.mtimeNs !== before.mtimeNs
      ) {
        throw Object.assign(new Error('当前文件在还原期间发生变化，请重试'), {
          statusCode: 409,
        });
      }

      const localBackups = path.join(path.dirname(absPath), '.lumina-originals');
      await fs.mkdir(localBackups, { recursive: true });
      const displacedDir = await fs.mkdtemp(path.join(localBackups, 'revert-'));
      await atomicFileOps.exchangeFiles(tmpPath, absPath);
      exchanged = true;
      // Keep the displaced version on the same volume as the current photo.
      const displacedEdited = path.join(
        displacedDir,
        `.reverted-edited-${crypto.randomUUID().slice(0, 8)}`,
      );
      await atomicFileOps.renameNoReplace(tmpPath, displacedEdited);
      await syncDirectory(path.dirname(absPath));
    } catch (err) {
      if (!exchanged) {
        await fs.unlink(tmpPath).catch(() => {});
      }
      throw err;
    }

    const [origMeta, st] = await Promise.all([
      sharp(origBuf, { failOn: 'none' }).metadata(),
      fs.stat(absPath),
    ]);
    let width = origMeta.width ?? 0;
    let height = origMeta.height ?? 0;
    const orient = origMeta.orientation ?? 1;
    if (orient >= 5 && orient <= 8) {
      [width, height] = [height, width];
    }

    return {
      width,
      height,
      orientation: orient,
      fileSize: st.size,
      mtimeMs: Math.round(st.mtimeMs),
    };
  } finally {
    releaseActive();
    release();
  }
}

async function rotateWindowsWithBackup(absPath: string, before: BigIntStats, inputBuf: Buffer, outBuf: Buffer) {
  const parent = path.dirname(absPath);
  const backupRoot = path.join(parent, '.lumina-originals');
  await fs.mkdir(backupRoot).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'EEXIST') throw err; });
  if (!(await fs.lstat(backupRoot)).isDirectory()) throw new Error('原片保存目录无法使用');
  const revision = await fs.mkdtemp(path.join(backupRoot, 'rotation-'));
  const snapshot = path.join(revision, path.basename(absPath));
  const candidate = path.join(revision, '.candidate');
  const finalDir = await fs.mkdtemp(path.join(revision, '.displaced-'));
  const displaced = path.join(finalDir, 'original');
  try {
    await copyWindowsFileWithMetadata(absPath, snapshot);
    const snapshotStat = await fs.lstat(snapshot, { bigint: true });
    if (!snapshotStat.isFile() || snapshotStat.nlink !== 1n ||
        (snapshotStat.dev === before.dev && snapshotStat.ino === before.ino)) throw new Error('原片备份身份不安全');
    await preserveFileMetadata(absPath, snapshot, before, snapshotStat);
    const saved = await fs.open(snapshot, 'r+');
    try {
      const opened = await saved.stat({ bigint: true });
      if (opened.dev !== snapshotStat.dev || opened.ino !== snapshotStat.ino ||
          !inputBuf.equals(await saved.readFile())) throw new Error('原片备份已变化');
      await saved.sync();
    } finally { await saved.close(); }

    // ReplaceFileW does not carry over all extended attributes. Rewrite only
    // the unnamed data stream in a disposable copy that already has the metadata.
    await copyWindowsFileWithMetadata(absPath, candidate);
    const cloneStat = await fs.lstat(candidate, { bigint: true });
    if (!cloneStat.isFile() || cloneStat.nlink !== 1n ||
        (cloneStat.dev === before.dev && cloneStat.ino === before.ino)) throw new Error('旋转副本身份不安全');
    await preserveFileMetadata(absPath, candidate, before, cloneStat);
    const output = await fs.open(candidate, 'r+');
    try {
      const opened = await output.stat({ bigint: true });
      if (opened.dev !== cloneStat.dev || opened.ino !== cloneStat.ino || opened.nlink !== 1n ||
          opened.size !== cloneStat.size || opened.mtimeNs !== cloneStat.mtimeNs ||
          opened.ctimeNs !== cloneStat.ctimeNs) throw new Error('旋转副本在写入前已变化');
      await output.writeFile(outBuf);
      await output.truncate(outBuf.length);
      await output.sync();
    } finally { await output.close(); }
    const ready = await fs.lstat(candidate, { bigint: true });
    if (!ready.isFile() || ready.dev !== cloneStat.dev || ready.ino !== cloneStat.ino ||
        ready.nlink !== 1n || !outBuf.equals(await fs.readFile(candidate))) throw new Error('旋转副本内容已变化');
    await preserveFileMetadata(absPath, candidate, before, ready);
    const now = await fs.lstat(absPath, { bigint: true });
    if (!now.isFile() || now.dev !== before.dev || now.ino !== before.ino ||
        now.size !== before.size || now.mtimeNs !== before.mtimeNs || now.ctimeNs !== before.ctimeNs) {
      throw new Error('原片在旋转期间发生变化');
    }
    // ReplaceFileW retains whichever live entry it actually replaces, including
    // a concurrent replacement that appeared after the check above.
    await atomicFileOps.replaceWindowsFile(candidate, absPath, displaced);
    const previous = await fs.lstat(displaced, { bigint: true });
    const result = await fs.lstat(absPath, { bigint: true });
    if (!previous.isFile() || previous.dev !== before.dev || previous.ino !== before.ino ||
        previous.size !== before.size || previous.mtimeNs !== before.mtimeNs ||
        !inputBuf.equals(await fs.readFile(displaced)) || result.dev !== ready.dev || result.ino !== ready.ino ||
        !outBuf.equals(await fs.readFile(absPath))) throw new Error('旋转提交期间文件发生变化');
    await preserveFileMetadata(displaced, absPath, previous, result);
    const [metadata, stat] = await Promise.all([sharp(outBuf).metadata(), fs.stat(absPath)]);
    return { width: metadata.width ?? 0, height: metadata.height ?? 0, fileSize: stat.size,
      mtimeMs: Math.round(stat.mtimeMs), originalBackup: path.relative(parent, snapshot) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(`Windows 旋转未完成: ${reason}；已保留的文件位于 ${revision}`, { cause: error }), { statusCode: 409 });
  }
}
