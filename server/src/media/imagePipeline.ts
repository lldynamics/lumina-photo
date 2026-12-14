import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline as pump } from 'node:stream/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp, { type Sharp } from 'sharp';
import { rgbaToThumbHash } from 'thumbhash';
import { DISK_RESERVE } from '../services/diskSpace.js';
import type { AppConfig } from '../config.js';
import type { MediaType } from '../types.js';
import { safeExifToolPath } from './exifTool.js';
import { HEIC_EXTS, RAW_EXTS } from './formats.js';
import { fileRevision } from './hash.js';
import { exiftool } from './metadata.js';
import { openCheckedReadFile } from './osTrash.js';
import { extractVideoPoster, FFMPEG_BIN, pruneCacheDirectory } from './videoPipeline.js';

const execFileAsync = promisify(execFile);
const MAX_EDIT_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_EDIT_PIXELS = 80_000_000;
let activeFullResolutionJobs = 0;

// libvips' operation cache can retain memory-mapped originals after thumbnailing, keeping idle removable volumes busy.
sharp.cache(false);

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

export interface SmallThumbResult {
  thumbPath: string;
  thumbhash: string;
  phash: string | null;
  width: number;
  height: number;
}

const smallInFlight = new Map<number, Promise<SmallThumbResult>>();
const largeInFlight = new Map<number, Promise<string>>();
let lastEvictAt = 0;

function isSharpHeicUnsupportedError(err: unknown): boolean {
  // Concurrent libvips HEIC decodes can lose the detailed decoder message.
  // Limit this fallback to Sharp's generic error, not filesystem failures.
  if (err instanceof Error && err.message === 'Unknown error' && !('code' in err)) return true;
  return /heif|heic|no decode|not supported|unsupported|compression format|decoder|plugin/i.test(
    err instanceof Error ? err.message : String(err ?? ''),
  );
}

const thumbPath = (dir: string, mediaId: number) => path.join(dir, String(mediaId % 100), `${mediaId}.webp`);
export const getSmallThumbPath = (cfg: AppConfig, mediaId: number) => thumbPath(cfg.thumbsSmDir, mediaId);
export const getLargeThumbPath = (cfg: AppConfig, mediaId: number) => thumbPath(cfg.thumbsLgDir, mediaId);

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then((st) => st.isFile() && st.size > 0, () => false);
}

async function makeTempFile(cfg: AppConfig, ext: string): Promise<string> {
  await fs.mkdir(cfg.tmpDir, { recursive: true });
  return path.join(cfg.tmpDir, `${crypto.randomUUID()}.${ext}`);
}

const tempFileResult = (filePath: string) => ({
  filePath,
  cleanup: async () => { await fs.unlink(filePath).catch(() => {}); },
});

async function convertWithSips(inputPath: string, output: string, maxDim: number) {
  const { stdout } = await execFileAsync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', inputPath], { timeout: 10000 });
  const width = Number(/^\s*pixelWidth:\s*(\d+)\s*$/m.exec(stdout)?.[1]);
  const height = Number(/^\s*pixelHeight:\s*(\d+)\s*$/m.exec(stdout)?.[1]);
  // sips -Z also enlarges small originals.
  const resize = width > maxDim || height > maxDim ? ['-Z', String(maxDim)] : [];
  await execFileAsync('/usr/bin/sips', ['-s', 'format', 'jpeg', ...resize, inputPath, '--out', output], { timeout: 30000 });
}

async function convertHeicFallback(
  cfg: AppConfig,
  inputPath: string,
  maxDim: number,
): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  // HEIF collections can make heif-convert write several numbered files.
  const dir = await fs.mkdtemp(path.join(cfg.tmpDir, 'heic-'));
  const tmpJpg = path.join(dir, 'preview.jpg');
  const cleanup = () => fs.rm(dir, { recursive: true, force: true });
  try {
    if (process.platform === 'darwin') {
      await convertWithSips(inputPath, tmpJpg, maxDim);
    } else {
      try {
        await execFileAsync('heif-convert', ['-q', '90', inputPath, tmpJpg], { timeout: 25000 });
        if (!(await fileExistsNonEmpty(tmpJpg))) throw new Error('HEIF 未输出单张预览');
      } catch {
        await execFileAsync(FFMPEG_BIN, ['-y', '-i', inputPath, '-frames:v', '1', '-q:v', '2', tmpJpg], { timeout: 25000 });
      }
    }
    return { filePath: tmpJpg, cleanup };
  } catch (err) {
    await cleanup();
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
    if (space.bavail * space.bsize < stat.size + BigInt(DISK_RESERVE)) {
      throw Object.assign(new Error('可用空间不足，无法准备照片输入'), { statusCode: 507 });
    }
    staging = await fs.mkdtemp(path.join(cfg.tmpDir, 'share-photo-'));
    const saved = path.join(staging, /^[a-z0-9]{1,8}$/i.test(ext) ? `source.${ext}` : 'source');
    await pump(
      handle.createReadStream({ start: 0, end: size - 1, autoClose: false }),
      createWriteStream(saved, { flags: 'wx', mode: 0o600 }),
    );
    if (fileRevision(await handle.stat({ bigint: true })) !== fileRevision(stat)) throw new Error('照片在准备期间已变化');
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
  fullResolution = access?.fullResolution ?? false,
): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  if (mediaType === 'video') {
    const tmpPoster = await makeTempFile(cfg, 'jpg');
    try {
      await extractVideoPoster(inputPath, tmpPoster, durationMs, access && { ...access, tmpDir: cfg.tmpDir });
    } catch (error) {
      await fs.unlink(tmpPoster).catch(() => {});
      throw error;
    }
    return tempFileResult(tmpPoster);
  }

  if (access) {
    const staged = await stageCheckedPhoto(cfg, inputPath, ext, access);
    try {
      const decoded = await decodeToSharpSource(cfg, staged.saved, ext, mediaType, durationMs, maxDim, forceHeicFallback, undefined, fullResolution);
      return {
        filePath: decoded.filePath,
        cleanup: async () => {
          try { await decoded.cleanup(); } finally { await staged.cleanup(); }
        },
      };
    } catch (error) {
      await staged.cleanup();
      throw error;
    }
  }

  if (HEIC_EXTS.has(ext)) {
    return !forceHeicFallback
      ? { filePath: inputPath, cleanup: async () => {} }
      : convertHeicFallback(cfg, inputPath, maxDim);
  }

  if (RAW_EXTS.has(ext)) {
    const tmpJpg = await makeTempFile(cfg, 'jpg');
    // Embedded previews are useful for the grid, but may be a fraction
    // of the sensor resolution. Never silently use them for editing.
    for (const extract of fullResolution ? [] : [
      () => exiftool.extractPreview(safeExifToolPath(inputPath), safeExifToolPath(tmpJpg)),
      () => exiftool.extractJpgFromRaw(safeExifToolPath(inputPath), safeExifToolPath(tmpJpg)),
    ]) {
      try {
        await extract();
        if (await fileExistsNonEmpty(tmpJpg)) return tempFileResult(tmpJpg);
      } catch { /* try next extraction method */ }
    }
    if (process.platform === 'darwin') {
      try {
        await convertWithSips(inputPath, tmpJpg, fullResolution ? Infinity : maxDim);
        if (fullResolution) {
          const metadata = await sharp(tmpJpg, { limitInputPixels: MAX_EDIT_PIXELS }).metadata();
          const tags = await exiftool.read(safeExifToolPath(inputPath));
          const width = Number(tags.ExifImageWidth ?? tags.ImageWidth);
          const height = Number(tags.ExifImageHeight ?? tags.ImageHeight);
          if (width > 0 && height > 0 && metadata.width * metadata.height < width * height) {
            throw new Error('RAW 解码结果小于原图，请下载原文件或使用完整的 RAW 解码器');
          }
        }
        return tempFileResult(tmpJpg);
      } catch (err) {
        await fs.unlink(tmpJpg).catch(() => {});
        throw err;
      }
    }
    await fs.unlink(tmpJpg).catch(() => {});
    if (process.platform === 'linux') {
      const tiff = await makeTempFile(cfg, 'tiff');
      try {
        await execFileAsync('dcraw_emu', ['-w', '-T', '-Z', tiff, inputPath], { timeout: 30000 });
        if (!(await fileExistsNonEmpty(tiff))) throw new Error('LibRaw 未生成预览');
        return tempFileResult(tiff);
      } catch (error) {
        await fs.unlink(tiff).catch(() => {});
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (fullResolution) throw new Error('当前主机缺少全尺寸 RAW 解码器，请下载原文件或安装 LibRaw');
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
      if (gray[rowOffset + col] > gray[rowOffset + col + 1]) bits |= 1n;
    }
  }
  return bits.toString(16).padStart(16, '0');
}

export async function computeThumbDHash(source: Buffer | string): Promise<string | null> {
  try {
    return packDHashFromGray9x8(await sharp(source).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer());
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
    previewWaiters.shift()?.();
  };
}

async function runWithHeicFallback<T>(ext: string, run: (forceHeicFallback: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(false);
  } catch (error) {
    if (!HEIC_EXTS.has(ext) || !isSharpHeicUnsupportedError(error)) throw error;
    return run(true);
  }
}

async function runDedupedPreviewJob<T>(
  inFlight: Map<number, Promise<T>>,
  mediaId: number,
  outPath: string,
  ext: string,
  access: PreviewAccess | undefined,
  runAttempt: (sharedAccess: PreviewAccess | undefined, forceHeicFallback: boolean) => Promise<T>,
): Promise<T> {
  const existing = inFlight.get(mediaId);
  if (existing) {
    const res = await existing;
    access?.checkAccess();
    return res;
  }
  const task = (async () => {
    const releaseSlot = await acquirePreviewSlot();
    try {
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      const sharedAccess = access ? { libraryRoot: access.libraryRoot, checkAccess: () => {} } : undefined;
      return await runWithHeicFallback(ext, (force) => runAttempt(sharedAccess, force));
    } finally {
      releaseSlot();
    }
  })().finally(() => {
    inFlight.delete(mediaId);
  });

  inFlight.set(mediaId, task);
  const result = await task;
  access?.checkAccess();
  return result;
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
  const outPath = getSmallThumbPath(cfg, mediaId);
  return runDedupedPreviewJob(smallInFlight, mediaId, outPath, ext, access, async (sharedAccess, forceHeicFallback) => {
    const source = await decodeToSharpSource(cfg, inputPath, ext, mediaType, durationMs, 400, forceHeicFallback, sharedAccess);
    let tmpOut: string | null = null;
    try {
      const srcMeta = await sharp(source.filePath, { failOn: 'none', limitInputPixels: MAX_EDIT_PIXELS }).metadata().catch(() => null);
      const { data: webpBuf, info: outInfo } = await sharp(source.filePath, {
        failOn: HEIC_EXTS.has(ext) && !forceHeicFallback ? 'error' : 'none',
        limitInputPixels: MAX_EDIT_PIXELS,
      })
        .rotate()
        .resize({ width: 400, height: 400, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 78 })
        .toBuffer({ resolveWithObject: true });

      tmpOut = `${outPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      await fs.writeFile(tmpOut, webpBuf);
      await fs.rename(tmpOut, outPath);
      tmpOut = null;

      const { data: rgbaBuf, info: rgbaInfo } = await sharp(webpBuf)
        .resize({ width: 100, height: 100, fit: 'inside', withoutEnlargement: true })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const phash =
        mediaType === 'photo'
          ? await sharp(rgbaBuf, { raw: { width: rgbaInfo.width, height: rgbaInfo.height, channels: 4 } })
              .greyscale()
              .resize(9, 8, { fit: 'fill' })
              .raw()
              .toBuffer()
              .then(packDHashFromGray9x8)
              .catch(() => null)
          : null;
      const thumbhash = Buffer.from(rgbaToThumbHash(rgbaInfo.width, rgbaInfo.height, rgbaBuf)).toString('base64');

      let width = srcMeta?.width ?? outInfo.width;
      let height = srcMeta?.height ?? outInfo.height;
      const orient = srcMeta?.orientation ?? 1;
      if (orient >= 5 && orient <= 8) [width, height] = [height, width];

      return { thumbPath: outPath, thumbhash, phash, width: width || outInfo.width, height: height || outInfo.height };
    } catch (err) {
      if (tmpOut) await fs.unlink(tmpOut).catch(() => {});
      throw err;
    } finally {
      await source.cleanup();
    }
  });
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

  return runDedupedPreviewJob(largeInFlight, mediaId, outPath, ext, access, async (sharedAccess, forceHeicFallback) => {
    const source = await decodeToSharpSource(cfg, inputPath, ext, mediaType, durationMs, 1800, forceHeicFallback, sharedAccess);
    let tmpOut: string | null = null;
    try {
      tmpOut = `${outPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      await sharp(source.filePath, {
        failOn: HEIC_EXTS.has(ext) && !forceHeicFallback ? 'error' : 'none',
        limitInputPixels: MAX_EDIT_PIXELS,
      })
        .rotate()
        .resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 84 })
        .toFile(tmpOut);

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
  });
}

const pruneInFlight = new Map<string, Promise<void>>();

export function pruneLargeThumbCache(cfg: AppConfig): Promise<void> {
  return pruneCacheDirectory({
    inFlight: pruneInFlight,
    dirPath: cfg.thumbsLgDir,
    maxBytes: cfg.lgCacheMaxBytes,
    recursive: true,
    fileFilter: (name) => name.endsWith('.webp'),
    targetFraction: 0.85,
  });
}

export async function deleteCachedThumbs(cfg: AppConfig, mediaId: number, faceIds: number[] = []): Promise<void> {
  await Promise.all([
    fs.unlink(getSmallThumbPath(cfg, mediaId)).catch(() => {}),
    fs.unlink(getLargeThumbPath(cfg, mediaId)).catch(() => {}),
    fs.unlink(path.join(cfg.videoPreviewsDir, `${mediaId}.mp4`)).catch(() => {}),
    ...faceIds.map((fid) => fs.unlink(path.join(cfg.facesCacheDir, `${fid}.webp`)).catch(() => {})),
  ]);
}

export async function withFullResolutionPhoto<T>(
  cfg: AppConfig,
  inputPath: string,
  ext: string,
  maxDim: number,
  access: PreviewAccess | undefined,
  fn: (pipeline: Sharp, file: string, orientation?: number) => Promise<T>,
): Promise<T> {
  const release = reserveFullResolutionJob();
  try {
    return await runWithHeicFallback(ext, async force => {
      const source = await decodeToSharpSource(cfg, inputPath, ext, 'photo', null, maxDim, force, access, true);
      try {
        const pipeline = sharp(source.filePath, { failOn: HEIC_EXTS.has(ext) ? 'error' : 'none', limitInputPixels: MAX_EDIT_PIXELS });
        const metadata = await pipeline.metadata();
        checkEditDimensions(metadata);
        return await fn(pipeline.rotate(), source.filePath, metadata.orientation);
      } finally {
        await source.cleanup();
      }
    });
  } finally {
    release();
  }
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
  const access = libraryRoot && checkAccess ? { libraryRoot, checkAccess, fullResolution: true } : undefined;
  return withFullResolutionPhoto(cfg, inputPath, ext, maxDim, access, (pipeline) =>
    pipeline
      .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: jpegQuality, mozjpeg: true })
      .toBuffer(),
  );
}

/** Strips GPS & camera EXIF metadata when downloading a shared photo with privacy protection enabled. */
export async function renderPrivacyStrippedPhotoBuffer(
  cfg: AppConfig,
  inputPath: string,
  ext: string,
  libraryRoot: string,
  checkAccess: () => void,
): Promise<{ buffer: Buffer; mimeType: string; downloadExt: string }> {
  return withFullResolutionPhoto(cfg, inputPath, ext, 4096, { libraryRoot, checkAccess, fullResolution: true }, async (pipeline) => {
    if (ext === 'png') return { buffer: await pipeline.png().toBuffer(), mimeType: 'image/png', downloadExt: '.png' };
    if (ext === 'webp') return { buffer: await pipeline.webp({ quality: 92 }).toBuffer(), mimeType: 'image/webp', downloadExt: '.webp' };
    return { buffer: await pipeline.jpeg({ quality: 92, mozjpeg: true }).toBuffer(), mimeType: 'image/jpeg', downloadExt: '.jpg' };
  });
}
