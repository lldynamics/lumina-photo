import crypto from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp, { type Sharp } from 'sharp';
import type { AppConfig } from '../config.js';
import type { PhotoCropRect } from '../types.js';
import { assertAtomicExchangeSupported, atomicFileOps } from './atomicFile.js';
import { copyWindowsFileWithMetadata, preserveFileMetadata } from './fileMetadata.js';
import { acquireActiveStagingPath } from './fileTransfer.js';
import { syncDirectory } from './hash.js';
import {
  checkEditDimensions,
  checkEditInputSize,
  decodeToSharpSource,
  readEditInput,
  reserveFullResolutionJob,
  type PreviewAccess,
} from './imagePipeline.js';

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
