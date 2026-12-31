import { debugFallback } from '../services/logger.js';
import os from 'node:os';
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
import { fileIdentity, fileRevision } from './hash.js';
import { exiftool } from './metadata.js';
import { openCheckedReadFile } from './osTrash.js';
import { cancelVideoHoverPreview, spawnFfmpeg, extractVideoPoster, mediaInputArgs, pruneCacheDirectory } from './videoPipeline.js';

const execFileAsync = promisify(execFile);
const MAX_EDIT_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_EDIT_PIXELS = 80_000_000;
const MAX_THUMB_PIXELS = 268_435_456;
let activeFullResolutionJobs = 0;
let activeShareJobs = 0;
let galleryRetryUntil = 0;

// libvips' operation cache can retain memory-mapped originals after thumbnailing, keeping idle removable volumes busy.
sharp.cache(false);

export function reserveFullResolutionJob(publicShare = false) {
  const budget = Math.min(os.totalmem(), process.constrainedMemory?.() || Infinity);
  const capacity = budget < 4 * 1024 ** 3 ? 1 : 2;
  // A single-slot host cannot reserve a permanent second slot. Give a
  // waiting gallery request priority on retry without overcommitting RAM.
  if (activeFullResolutionJobs >= capacity ||
      (publicShare && (activeShareJobs > 0 || (capacity === 1 && performance.now() < galleryRetryUntil)))) {
    if (!publicShare && capacity === 1 && activeShareJobs) galleryRetryUntil = performance.now() + 30_000;
    throw Object.assign(new Error('高分辨率照片正在处理，请稍后重试'), { statusCode: 429 });
  }
  if (publicShare) activeShareJobs++;
  else galleryRetryUntil = 0;
  activeFullResolutionJobs++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeFullResolutionJobs--;
    if (publicShare) activeShareJobs--;
  };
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
const mediaCacheGen = new Map<number, number>();
const cacheMutations = new Map<string, Promise<void>>();
let lastEvictAt = 0;

// Serialize only publication and invalidation of the same path. A stale job
// must never remove a newer generation's thumbnail when its rename completes.
async function mutateCacheFile(file: string, update: () => Promise<void>) {
  const previous = cacheMutations.get(file) ?? Promise.resolve();
  const pending = previous.then(update, update);
  cacheMutations.set(file, pending);
  try { await pending; }
  finally { if (cacheMutations.get(file) === pending) cacheMutations.delete(file); }
}

function stalePreview(): Error {
  return Object.assign(new Error('缩略图缓存已失效，请重新获取'), { code: 'ESTALE' });
}

function publishPreview(tmp: string, dest: string, isStale: () => boolean) {
  return mutateCacheFile(dest, async () => {
    if (isStale()) throw stalePreview();
    await fs.rename(tmp, dest);
    if (isStale()) {
      await fs.rm(dest, { force: true });
      throw stalePreview();
    }
  });
}

function bumpMediaCacheGen(mediaId: number): number {
  const next = (mediaCacheGen.get(mediaId) ?? 0) + 1;
  mediaCacheGen.set(mediaId, next);
  if (mediaCacheGen.size > 50_000) {
    const oldest = mediaCacheGen.keys().next().value;
    if (oldest !== undefined) mediaCacheGen.delete(oldest);
  }
  return next;
}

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
  cleanup: async () => { await fs.unlink(filePath).catch(() => debugFallback('imagePipeline.removeSource')); },
});

async function verifyDecodedPreview(file: string) {
  // A truncated embedded JPEG can still have a readable header. Probe pixels
  // at minimum size before choosing it over the next available source.
  await sharp(file, { failOn: 'truncated', limitInputPixels: MAX_THUMB_PIXELS })
    .resize(1, 1).raw().toBuffer();
}

async function checkDecoderBudget(dir: string, pixels: number, fullResolution: boolean, images = 1) {
  if (!Number.isSafeInteger(pixels) || pixels <= 0 || pixels > (fullResolution ? MAX_EDIT_PIXELS : MAX_THUMB_PIXELS)) {
    throw Object.assign(new Error('HEIF/RAW 图片尺寸无效或超出解码上限'), { statusCode: 413 });
  }
  if (!Number.isSafeInteger(images) || images <= 0 || !Number.isSafeInteger(pixels * images)) {
    throw Object.assign(new Error('HEIF/RAW 图片数量无效'), { statusCode: 413 });
  }
  // Include space for an uncompressed 16-bit TIFF plus the disk reserve.
  const space = await fs.statfs(dir, { bigint: true });
  if (space.bavail * space.bsize < BigInt(pixels * images) * 8n + BigInt(DISK_RESERVE)) {
    throw Object.assign(new Error('可用空间不足，无法解码 HEIF/RAW 图片'), { statusCode: 507 });
  }
}

async function preflightExternalDecoder(cfg: AppConfig, input: string, fullResolution: boolean) {
  const tags = await exiftool.read(safeExifToolPath(input)) as unknown as Record<string, unknown>;
  const pixels = Math.max(...['', 'Exif', 'Raw'].map(prefix => {
    const w = Number(tags[prefix + 'ImageWidth']);
    const h = Number(tags[prefix + 'ImageHeight']);
    return w > 0 && h > 0 ? w * h : 0;
  }));
  // heif-convert can emit several numbered images for a single input.
  const count = Math.max(1, Number(tags.NumberOfImages ?? 1));
  await checkDecoderBudget(cfg.tmpDir, pixels, fullResolution, count);
  return tags;
}

async function convertWithSips(inputPath: string, output: string, maxDim: number, fullResolution: boolean) {
  const { stdout } = await execFileAsync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', inputPath], { timeout: 10000 });
  const width = Number(/^\s*pixelWidth:\s*(\d+)\s*$/m.exec(stdout)?.[1]);
  const height = Number(/^\s*pixelHeight:\s*(\d+)\s*$/m.exec(stdout)?.[1]);
  if (!(width > 0 && height > 0)) throw new Error('sips 无法确定图片尺寸');
  await checkDecoderBudget(path.dirname(output), width * height, fullResolution);
  // sips -Z also enlarges small originals.
  const resize = width > maxDim || height > maxDim ? ['-Z', String(maxDim)] : [];
  await execFileAsync('/usr/bin/sips', ['-s', 'format', 'jpeg', ...resize, inputPath, '--out', output], { timeout: 30000 });
}

async function resolveHeifConvertOutput(dir: string, primaryPath: string): Promise<string | null> {
  if (await fileExistsNonEmpty(primaryPath)) return primaryPath;
  const entries = await fs.readdir(dir).catch(() => []);
  const candidates = entries
    .filter((name) => /^preview-\d+\.jpg$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const name of candidates) {
    const candidate = path.join(dir, name);
    if (await fileExistsNonEmpty(candidate)) return candidate;
  }
  return null;
}

async function convertHeicFallback(
  cfg: AppConfig,
  inputPath: string,
  maxDim: number,
  fullResolution: boolean,
): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  await preflightExternalDecoder(cfg, inputPath, fullResolution);
  // HEIF collections can make heif-convert write several numbered files (preview-1.jpg, ...).
  const dir = await fs.mkdtemp(path.join(cfg.tmpDir, 'heic-'));
  const tmpJpg = path.join(dir, 'preview.jpg');
  const cleanup = () => fs.rm(dir, { recursive: true, force: true });
  try {
    if (process.platform === 'darwin') {
      try {
        await convertWithSips(inputPath, tmpJpg, maxDim, fullResolution);
        // sips can exit successfully after writing just a JPEG header.
        await verifyDecodedPreview(tmpJpg);
        return { filePath: tmpJpg, cleanup };
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode) throw error;
        await fs.rm(tmpJpg, { force: true });
      }
    }
    try {
      await execFileAsync('heif-convert', ['-q', '90', inputPath, tmpJpg], { timeout: 25000 });
      const resolved = await resolveHeifConvertOutput(dir, tmpJpg);
      if (!resolved) throw new Error('HEIF 未输出预览图像');
      await verifyDecodedPreview(resolved);
      return { filePath: resolved, cleanup };
    } catch {
      await spawnFfmpeg(['-y', ...mediaInputArgs(inputPath, true), '-frames:v', '1', '-q:v', '2', tmpJpg], { timeout: 25000, errorMsg: 'HEIC 解码失败' });
      await verifyDecodedPreview(tmpJpg);
      return { filePath: tmpJpg, cleanup };
    }
  } catch (err) {
    await cleanup();
    throw err;
  }
}

export type PreviewAccess = { libraryRoot: string; checkAccess: () => void; fullResolution?: boolean; expectedHash?: string; publicShare?: boolean };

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
    if (access.expectedHash !== undefined && (await fileIdentity(saved)).hash !== access.expectedHash) {
      throw Object.assign(new Error('原片内容已变化，请重新扫描'), { statusCode: 409 });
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
  fullResolution = access?.fullResolution ?? false,
): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
  if (mediaType === 'video') {
    const tmpPoster = await makeTempFile(cfg, 'jpg');
    try {
      await extractVideoPoster(inputPath, tmpPoster, durationMs, access && { ...access, tmpDir: cfg.tmpDir });
    } catch (error) {
      await fs.unlink(tmpPoster).catch(() => debugFallback('imagePipeline.removePoster'));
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
      : convertHeicFallback(cfg, inputPath, maxDim, fullResolution);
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
        await verifyDecodedPreview(tmpJpg);
        return tempFileResult(tmpJpg);
      } catch {
        // An extractor can leave a partial output that prevents the next
        // extractor from creating its file with exclusive access.
        await fs.unlink(tmpJpg).catch(() => debugFallback('imagePipeline.removeJPEG'));
      }
    }
    const tags = await preflightExternalDecoder(cfg, inputPath, fullResolution);
    let nativeError: unknown;
    if (process.platform === 'darwin') {
      try {
        await convertWithSips(inputPath, tmpJpg, fullResolution ? Infinity : maxDim, fullResolution);
        if (!(await fileExistsNonEmpty(tmpJpg))) throw new Error('sips 未生成 RAW 图像');
        if (fullResolution) {
          const metadata = await sharp(tmpJpg, { limitInputPixels: MAX_EDIT_PIXELS }).metadata();
          const width = Number(tags.ExifImageWidth ?? tags.ImageWidth);
          const height = Number(tags.ExifImageHeight ?? tags.ImageHeight);
          if (width > 0 && height > 0 && metadata.width * metadata.height < width * height) {
            throw new Error('RAW 解码结果小于原图，请下载原文件或使用完整的 RAW 解码器');
          }
        } else await verifyDecodedPreview(tmpJpg);
        return tempFileResult(tmpJpg);
      } catch (err) {
        if ((err as { statusCode?: number }).statusCode) throw err;
        // Some Bayer DNGs are unsupported by the macOS system decoder.
        nativeError = err;
      }
    }
    await fs.unlink(tmpJpg).catch(() => debugFallback('imagePipeline.removeJPEG'));
    if (process.platform === 'linux' || process.platform === 'darwin') {
      const tiff = await makeTempFile(cfg, 'tiff');
      try {
        await execFileAsync('dcraw_emu', ['-w', '-T', '-Z', tiff, inputPath], { timeout: 30000 });
        if (!(await fileExistsNonEmpty(tiff))) throw new Error('LibRaw 未生成预览');
        return tempFileResult(tiff);
      } catch (error) {
        await fs.unlink(tiff).catch(() => debugFallback('imagePipeline.removeTIFF'));
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (nativeError) throw nativeError;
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
  while (activePreviewJobs >= MAX_CONCURRENT_PREVIEWS) {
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
  cfg: AppConfig,
  inFlight: Map<number, Promise<T>>,
  mediaId: number,
  outPath: string,
  inputPath: string,
  ext: string,
  mediaType: MediaType,
  access: PreviewAccess | undefined,
  runAttempt: (
    effectiveInputPath: string,
    sharedAccess: PreviewAccess | undefined,
    forceHeicFallback: boolean,
    isStale: () => boolean,
  ) => Promise<T>,
): Promise<T> {
  const startGen = mediaCacheGen.get(mediaId) ?? 0;
  const existing = inFlight.get(mediaId);
  if (existing) {
    const res = await existing;
    if ((mediaCacheGen.get(mediaId) ?? 0) !== startGen) throw stalePreview();
    access?.checkAccess();
    return res;
  }
  let task!: Promise<T>;
  const isStale = () => inFlight.get(mediaId) !== task;
  task = (async () => {
    const releaseSlot = await acquirePreviewSlot();
    let staged: { saved: string; cleanup: () => Promise<void> } | null = null;
    try {
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      const sharedAccess = access ? { libraryRoot: access.libraryRoot, checkAccess: () => {} } : undefined;
      // Stage HEIC once outside runWithHeicFallback so fallback never copies the full file twice.
      let effectiveInput = inputPath;
      let attemptAccess = sharedAccess;
      if (sharedAccess && mediaType === 'photo' && HEIC_EXTS.has(ext)) {
        staged = await stageCheckedPhoto(cfg, inputPath, ext, sharedAccess);
        effectiveInput = staged.saved;
        attemptAccess = undefined;
      }
      const result = await runWithHeicFallback(ext, (force) => runAttempt(effectiveInput, attemptAccess, force, isStale));
      if (isStale()) throw stalePreview();
      return result;
    } finally {
      if (staged) await staged.cleanup().catch(() => debugFallback('imagePipeline.cleanUpStage'));
      releaseSlot();
    }
  })().finally(() => {
    if (inFlight.get(mediaId) === task) inFlight.delete(mediaId);
  });

  inFlight.set(mediaId, task);
  const result = await task;
  if ((mediaCacheGen.get(mediaId) ?? 0) !== startGen) throw stalePreview();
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
  return runDedupedPreviewJob(cfg, smallInFlight, mediaId, outPath, inputPath, ext, mediaType, access, async (effectiveInput, sharedAccess, forceHeicFallback, isStale) => {
    const source = await decodeToSharpSource(cfg, effectiveInput, ext, mediaType, durationMs, 400, forceHeicFallback, sharedAccess);
    let tmpOut: string | null = null;
    try {
      const srcMeta = await sharp(source.filePath, { failOn: 'none', limitInputPixels: MAX_THUMB_PIXELS }).metadata().catch(() => null);
      const { data: webpBuf, info: outInfo } = await sharp(source.filePath, {
        failOn: HEIC_EXTS.has(ext) && !forceHeicFallback ? 'error' : 'none',
        limitInputPixels: MAX_THUMB_PIXELS,
      })
        .rotate()
        .resize({ width: 400, height: 400, fit: 'inside', withoutEnlargement: true })
        .keepIccProfile()
        .webp({ quality: 78 })
        .toBuffer({ resolveWithObject: true });

      if (isStale()) throw stalePreview();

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
      if (isStale()) throw stalePreview();
      tmpOut = `${outPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      await fs.writeFile(tmpOut, webpBuf);
      await publishPreview(tmpOut, outPath, isStale);
      tmpOut = null;

      let width = srcMeta?.width ?? outInfo.width;
      let height = srcMeta?.height ?? outInfo.height;
      const orient = srcMeta?.orientation ?? 1;
      if (orient >= 5 && orient <= 8) [width, height] = [height, width];

      return { thumbPath: outPath, thumbhash, phash, width: width || outInfo.width, height: height || outInfo.height };
    } catch (err) {
      if (tmpOut) await fs.unlink(tmpOut).catch(() => debugFallback('imagePipeline.removeThumbnail'));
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
  const existing = await fs.stat(outPath).catch(() => null);
  if (existing && existing.isFile() && existing.size > 0) {
    if (Date.now() - existing.mtimeMs > 10 * 60_000) {
      const now = new Date();
      fs.utimes(outPath, now, now).catch(() => debugFallback('imagePipeline.touchPreview'));
    }
    return outPath;
  }

  return runDedupedPreviewJob(cfg, largeInFlight, mediaId, outPath, inputPath, ext, mediaType, access, async (effectiveInput, sharedAccess, forceHeicFallback, isStale) => {
    const source = await decodeToSharpSource(cfg, effectiveInput, ext, mediaType, durationMs, 1800, forceHeicFallback, sharedAccess);
    let tmpOut: string | null = null;
    try {
      tmpOut = `${outPath}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      await sharp(source.filePath, {
        failOn: HEIC_EXTS.has(ext) && !forceHeicFallback ? 'error' : 'none',
        limitInputPixels: MAX_THUMB_PIXELS,
      })
        .rotate()
        .resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
        .keepIccProfile()
        .webp({ quality: 84 })
        .toFile(tmpOut);

      await publishPreview(tmpOut, outPath, isStale);
      tmpOut = null;

      if (Date.now() - lastEvictAt > 60_000) {
        lastEvictAt = Date.now();
        pruneLargeThumbCache(cfg).catch(() => debugFallback('imagePipeline.pruneCache'));
      }
      return outPath;
    } catch (err) {
      if (tmpOut) await fs.unlink(tmpOut).catch(() => debugFallback('imagePipeline.removePreview'));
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
  // Bump cache generation & detach in-flight jobs before unlinking so pre-edit workers cannot poison post-edit cache.
  bumpMediaCacheGen(mediaId);
  cancelVideoHoverPreview(mediaId);
  smallInFlight.delete(mediaId);
  largeInFlight.delete(mediaId);
  await Promise.all([
    ...[getSmallThumbPath(cfg, mediaId), getLargeThumbPath(cfg, mediaId)].map(file =>
      mutateCacheFile(file, () => fs.rm(file, { force: true })).catch(() => debugFallback('imagePipeline.removeThumbnail'))),
    fs.unlink(path.join(cfg.videoPreviewsDir, `${mediaId}.mp4`)).catch(() => debugFallback('imagePipeline.removeVideoPreview')),
    ...faceIds.map((fid) => fs.unlink(path.join(cfg.facesCacheDir, `${fid}.webp`)).catch(() => debugFallback('imagePipeline.removeFaceThumbnail'))),
  ]);
}

export async function withFullResolutionPhoto<T>(
  cfg: AppConfig,
  inputPath: string,
  ext: string,
  maxDim: number,
  access: PreviewAccess | undefined,
  fn: (pipeline: Sharp, file: string, orientation?: number, usedHeicFallback?: boolean) => Promise<T>,
): Promise<T> {
  const release = reserveFullResolutionJob(access?.publicShare);
  let staged: { saved: string; cleanup: () => Promise<void> } | null = null;
  try {
    let effectiveInput = inputPath;
    let effectiveAccess = access;
    if (access && HEIC_EXTS.has(ext)) {
      staged = await stageCheckedPhoto(cfg, inputPath, ext, access);
      effectiveInput = staged.saved;
      effectiveAccess = undefined;
    }
    return await runWithHeicFallback(ext, async force => {
      const source = await decodeToSharpSource(cfg, effectiveInput, ext, 'photo', null, maxDim, force, effectiveAccess, true);
      try {
        const pipeline = sharp(source.filePath, {
          failOn: HEIC_EXTS.has(ext) && !force ? 'error' : 'none',
          limitInputPixels: MAX_EDIT_PIXELS,
        });
        const metadata = await pipeline.metadata();
        checkEditDimensions(metadata);
        return await fn(pipeline.rotate(), source.filePath, metadata.orientation, force);
      } finally {
        await source.cleanup();
      }
    });
  } finally {
    if (staged) await staged.cleanup().catch(() => debugFallback('imagePipeline.cleanUpStage'));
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
      .keepMetadata()
      .jpeg({ quality: jpegQuality, mozjpeg: true })
      .toBuffer(),
  );
}

/** Strips GPS & camera EXIF metadata when downloading a shared photo with privacy protection enabled (while keeping color ICC profile). */
export async function renderPrivacyStrippedPhotoBuffer(
  cfg: AppConfig,
  inputPath: string,
  ext: string,
  libraryRoot: string,
  checkAccess: () => void,
): Promise<{ buffer: Buffer; mimeType: string; downloadExt: string }> {
  return withFullResolutionPhoto(cfg, inputPath, ext, 4096, { libraryRoot, checkAccess, fullResolution: true, publicShare: true }, async (pipeline) => {
    const colorSafe = pipeline.keepIccProfile();
    if (ext === 'png') return { buffer: await colorSafe.png().toBuffer(), mimeType: 'image/png', downloadExt: '.png' };
    if (ext === 'webp') return { buffer: await colorSafe.webp({ quality: 92 }).toBuffer(), mimeType: 'image/webp', downloadExt: '.webp' };
    return { buffer: await colorSafe.jpeg({ quality: 92, mozjpeg: true }).toBuffer(), mimeType: 'image/jpeg', downloadExt: '.jpg' };
  });
}
