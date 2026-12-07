import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline as pump } from 'node:stream/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { fileRevision } from './hash.js';
import { rgbaToThumbHash } from 'thumbhash';
import type { AppConfig } from '../config.js';
import type { MediaType } from '../types.js';
import { HEIC_EXTS, RAW_EXTS } from './formats.js';
import { exiftool } from './metadata.js';
import { safeExifToolPath } from './exifTool.js';
import { extractVideoPoster, FFMPEG_BIN } from './videoPipeline.js';
import { openCheckedReadFile } from './osTrash.js';

const execFileAsync = promisify(execFile);
const MAX_EDIT_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_EDIT_PIXELS = 80_000_000;
let activeFullResolutionJobs = 0;

export function reserveFullResolutionJob() {
  if (activeFullResolutionJobs >= 2) {
    throw Object.assign(new Error('高分辨率照片正在处理，请稍后重试'), { statusCode: 429 });
  }
  activeFullResolutionJobs++;
  return () => { activeFullResolutionJobs--; };
}

export function checkEditInputSize(size: number) {
  if (size > MAX_EDIT_INPUT_BYTES) {
    throw Object.assign(new Error('图片文件超过 128 MiB 的编辑上限'), { statusCode: 413 });
  }
}

export function checkEditDimensions(meta: { width?: number; height?: number }) {
  if ((meta.width ?? 0) * (meta.height ?? 0) > MAX_EDIT_PIXELS) {
    throw Object.assign(new Error('图片超过 8000 万像素的处理上限'), { statusCode: 413 });
  }
}

export async function readEditInput(file: string) {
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

export type PreviewAccess = { libraryRoot: string; checkAccess: () => void; fullResolution?: boolean };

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

function packDHashFromGray9x8(gray: Buffer): string | null {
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
}

async function computeDHashFromRawRgba(
  rgbaBuf: Buffer,
  width: number,
  height: number,
): Promise<string | null> {
  try {
    const gray = await sharp(rgbaBuf, { raw: { width, height, channels: 4 } })
      .greyscale()
      .resize(9, 8, { fit: 'fill' })
      .raw()
      .toBuffer();
    return packDHashFromGray9x8(gray);
  } catch {
    return null;
  }
}

/**
 * Computes a 64-bit difference hash (dHash) as a 16-char lowercase hex string
 * from a small thumbnail, avoiding another decode of the original.
 */
export async function computeThumbDHash(source: Buffer | string): Promise<string | null> {
  try {
    const gray = await sharp(source)
      .greyscale()
      .resize(9, 8, { fit: 'fill' })
      .raw()
      .toBuffer();
    return packDHashFromGray9x8(gray);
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

          // Compute ThumbHash + 64-bit dHash from a single decode of the tiny 400px WebP buffer
          const { data: rgbaBuf, info: rgbaInfo } = await sharp(webpBuf)
            .resize({
              width: 100,
              height: 100,
              fit: 'inside',
              withoutEnlargement: true,
            })
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });

          const phash =
            mediaType === 'photo'
              ? await computeDHashFromRawRgba(rgbaBuf, rgbaInfo.width, rgbaInfo.height)
              : null;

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

const PRUNE_WALK_CONCURRENCY = 8;
const PRUNE_STAT_CONCURRENCY = 32;
const pruneInFlight = new Map<string, Promise<void>>();

export async function pruneLargeThumbCache(cfg: AppConfig): Promise<void> {
  const rootKey = path.resolve(cfg.thumbsLgDir);
  const existing = pruneInFlight.get(rootKey);
  if (existing) return existing;

  const task = (async () => {
    const webpPaths: string[] = [];
    const dirQueue: string[] = [rootKey];

    for (let head = 0; head < dirQueue.length; ) {
      const batch = dirQueue.slice(head, head + PRUNE_WALK_CONCURRENCY);
      head += batch.length;
      const listings = await Promise.all(
        batch.map((dir) => fs.readdir(dir, { withFileTypes: true }).catch(() => [])),
      );
      for (let i = 0; i < batch.length; i++) {
        const dir = batch[i];
        for (const entry of listings[i]) {
          if (entry.isSymbolicLink()) continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            dirQueue.push(full);
          } else if (entry.isFile() && entry.name.endsWith('.webp')) {
            webpPaths.push(full);
          }
        }
      }
    }

    const files: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    for (let head = 0; head < webpPaths.length; head += PRUNE_STAT_CONCURRENCY) {
      const batch = webpPaths.slice(head, head + PRUNE_STAT_CONCURRENCY);
      const stats = await Promise.all(
        batch.map((p) => fs.stat(p).catch(() => null)),
      );
      for (let i = 0; i < batch.length; i++) {
        const st = stats[i];
        if (st && st.isFile()) {
          totalBytes += st.size;
          files.push({ filePath: batch[i], size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    }

    if (totalBytes <= cfg.lgCacheMaxBytes) return;

    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const targetBytes = Math.floor(cfg.lgCacheMaxBytes * 0.85);
    const toUnlink: string[] = [];
    for (const f of files) {
      if (totalBytes <= targetBytes) break;
      toUnlink.push(f.filePath);
      totalBytes -= f.size;
    }

    for (let head = 0; head < toUnlink.length; head += PRUNE_STAT_CONCURRENCY) {
      const batch = toUnlink.slice(head, head + PRUNE_STAT_CONCURRENCY);
      await Promise.all(batch.map((p) => fs.unlink(p).catch(() => {})));
    }
  })().finally(() => {
    if (pruneInFlight.get(rootKey) === task) {
      pruneInFlight.delete(rootKey);
    }
  });

  pruneInFlight.set(rootKey, task);
  return task;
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
