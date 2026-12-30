import { debugFallback } from '../services/logger.js';
import crypto from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp, { type Metadata, type Sharp } from 'sharp';
import type { AppConfig } from '../config.js';
import type { PhotoCropRect } from '../types.js';
import { assertAtomicExchangeSupported, atomicFileOps } from './atomicFile.js';
import { copyWindowsFileWithMetadata, preserveFileMetadata } from './fileMetadata.js';
import { acquireActiveStagingPath } from './fileTransfer.js';
import { syncDirectory, withWritableWindowsFile } from './hash.js';
import { HEIC_EXTS } from './formats.js';
import {
  checkEditDimensions,
  checkEditInputSize,
  withFullResolutionPhoto,
  readEditInput,
  reserveFullResolutionJob,
  type PreviewAccess,
} from './imagePipeline.js';

const ROTATABLE_PIXEL_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'avif', 'tif', 'tiff']);

const httpError = (message: string, statusCode: number, cause?: unknown) =>
  Object.assign(new Error(message, cause ? { cause } : undefined), { statusCode });

function orientedDims(meta: Pick<Metadata, 'width' | 'height' | 'orientation'>, fbW = 0, fbH = 0) {
  const w = meta.width ?? fbW;
  const h = meta.height ?? fbH;
  const o = meta.orientation ?? 1;
  return o >= 5 && o <= 8 ? { width: h, height: w, orientation: o } : { width: w, height: h, orientation: o };
}

function sameStatIdentity(a: BigIntStats, b: BigIntStats, checkCtime = false): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && (!checkCtime || a.ctimeNs === b.ctimeNs);
}

// A camera JPEG can carry another image (MPO/gain map) or motion track after its first EOI marker.
function jpegHasExtraContent(data: Buffer): boolean {
  if (data[0] !== 0xff || data[1] !== 0xd8) return false;
  let pos = 2;
  while (pos < data.length) {
    pos = data.indexOf(0xff, pos);
    if (pos === -1) break;
    while (data[pos] === 0xff) pos++;
    const marker = data[pos++];
    if (marker === 0xd9) return data.subarray(pos).some((byte) => byte !== 0);
    if (marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > data.length) break;
    const size = data.readUInt16BE(pos);
    if (size < 2) break;
    if (marker === 0xe2 && data.toString('latin1', pos + 2, pos + 6) === 'MPF\0') return true;
    pos += size;
  }
  throw new Error('JPEG 原件结构不完整，已停止旋转');
}

// Keep byte-for-byte verification without allocating a second copy of the original.
async function matchesFile(file: string | fs.FileHandle, expected: Buffer): Promise<boolean> {
  const handle = typeof file === 'string' ? await fs.open(file, 'r') : file;
  try {
    const before = await handle.stat({bigint:true});
    if (!before.isFile() || before.size !== BigInt(expected.length)) return false;
    const block = Buffer.allocUnsafe(Math.min(1024 ** 2, expected.length));
    for (let offset = 0; offset < expected.length;) {
      const {bytesRead} = await handle.read(block, 0, Math.min(block.length, expected.length - offset), offset);
      if (!bytesRead || !block.subarray(0,bytesRead).equals(expected.subarray(offset,offset+bytesRead))) return false;
      offset += bytesRead;
    }
    const after = await handle.stat({bigint:true});
    return before.ctimeNs === after.ctimeNs && before.size === after.size;
  } finally { if (typeof file === 'string') await handle.close(); }
}

const pixelFileHash = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

export interface PhotoTransformOptions {
  rotate?: 0 | 90 | 180 | 270;
  flipH?: boolean;
  flipV?: boolean;
  crop?: PhotoCropRect | null;
}

export function normalizeCropRect(crop: PhotoCropRect | null | undefined): PhotoCropRect | null {
  if (!crop) return null;
  const [x, y, width, height] = [crop.x, crop.y, crop.width, crop.height].map(Number);
  if (![x, y, width, height].every(Number.isFinite)) throw httpError('裁剪区域坐标无效', 400);
  const cx = Math.max(0, Math.min(0.99, x));
  const cy = Math.max(0, Math.min(0.99, y));
  const cw = Math.max(0.01, Math.min(1 - cx, width));
  const ch = Math.max(0.01, Math.min(1 - cy, height));
  return cx === 0 && cy === 0 && cw >= 0.9999 && ch >= 0.9999 ? null : { x: cx, y: cy, width: cw, height: ch };
}

export function transformFaceBoxes<T extends { id: number; boxX: number; boxY: number; boxW: number; boxH: number }>(
  faces: T[],
  opts: PhotoTransformOptions,
): { kept: Array<{ id: number; boxX: number; boxY: number; boxW: number; boxH: number }>; droppedIds: number[] } {
  const angle = opts.rotate ?? 0;
  const flipH = Boolean(opts.flipH);
  const flipV = Boolean(opts.flipV);
  const crop = normalizeCropRect(opts.crop);
  const kept: Array<{ id: number; boxX: number; boxY: number; boxW: number; boxH: number }> = [];
  const droppedIds: number[] = [];

  for (const f of faces) {
    let { boxX: x, boxY: y, boxW: w, boxH: h } = f;
    if (angle === 90) [x, y, w, h] = [1 - (y + h), x, h, w];
    else if (angle === 180) [x, y] = [1 - (x + w), 1 - (y + h)];
    else if (angle === 270) [x, y, w, h] = [y, 1 - (x + w), h, w];
    if (flipH) x = 1 - (x + w);
    if (flipV) y = 1 - (y + h);

    if (crop) {
      const ix1 = Math.max(x, crop.x);
      const iy1 = Math.max(y, crop.y);
      const iw = Math.min(x + w, crop.x + crop.width) - ix1;
      const ih = Math.min(y + h, crop.y + crop.height) - iy1;
      if (iw <= 0.008 || ih <= 0.008 || (iw * ih) / Math.max(1e-6, w * h) < 0.35) {
        droppedIds.push(f.id);
        continue;
      }
      [x, y, w, h] = [(ix1 - crop.x) / crop.width, (iy1 - crop.y) / crop.height, iw / crop.width, ih / crop.height];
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
  failOn: 'warning' | 'error' | 'none' = 'warning',
): Promise<Sharp> {
  const angle = opts.rotate ?? 0;
  const flipH = Boolean(opts.flipH);
  const flipV = Boolean(opts.flipV);
  const crop = normalizeCropRect(opts.crop);

  // Use lossless PNG intermediate ONLY when chaining incompatible Sharp stages so Q80 JPEG intermediates never happen.
  let workSource: Buffer | string = inputSource;
  if (srcOrientation && srcOrientation !== 1) {
    workSource = await sharp(workSource, { failOn }).rotate().keepMetadata().withMetadata({ orientation: 1 }).png({ compressionLevel: 1 }).toBuffer();
  }

  const swapAxes = angle === 90 || angle === 270;
  const preFlop = swapAxes ? flipV : flipH;
  const preFlip = swapAxes ? flipH : flipV;
  const buildTransformStage = () => {
    let stage = sharp(workSource, { failOn });
    if (angle !== 0) stage = stage.rotate(angle);
    if (preFlop) stage = stage.flop();
    if (preFlip) stage = stage.flip();
    return stage.keepMetadata().withMetadata({ orientation: 1 });
  };

  if (crop && (angle !== 0 || flipH || flipV)) {
    workSource = await buildTransformStage().png({ compressionLevel: 1 }).toBuffer();
  }
  if (crop) {
    const meta = await sharp(workSource, { failOn: 'none' }).metadata();
    const W = meta.width ?? 0;
    const H = meta.height ?? 0;
    if (W < 2 || H < 2) throw httpError('图片尺寸过小，无法执行裁剪', 400);
    const left = Math.max(0, Math.min(W - 1, Math.round(crop.x * W)));
    const top = Math.max(0, Math.min(H - 1, Math.round(crop.y * H)));
    return sharp(workSource, { failOn })
      .extract({ left, top, width: Math.max(1, Math.min(W - left, Math.round(crop.width * W))), height: Math.max(1, Math.min(H - top, Math.round(crop.height * H))) })
      .keepMetadata()
      .withMetadata({ orientation: 1 });
  }
  return buildTransformStage();
}

function encodeSharpToExt(pipeline: Sharp, lowerExt: string): Promise<Buffer> {
  if (lowerExt === 'png') return pipeline.png().toBuffer();
  if (lowerExt === 'webp') return pipeline.webp({ quality: 93 }).toBuffer();
  if (lowerExt === 'avif') return pipeline.avif({ quality: 82 }).toBuffer();
  if (lowerExt === 'tif' || lowerExt === 'tiff') return pipeline.tiff().toBuffer();
  return pipeline.jpeg({ quality: 95, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer();
}

export async function renderTransformedPhotoCopyBuffer(
  cfg: AppConfig,
  absPath: string,
  ext: string,
  opts: PhotoTransformOptions,
  access?: PreviewAccess,
): Promise<{ buffer: Buffer; outExt: string; mimeType: string; width: number; height: number }> {
  const lowerExt = ext.toLowerCase();
  if (!access) checkEditInputSize((await fs.stat(absPath)).size);
  return withFullResolutionPhoto(cfg, absPath, lowerExt, 8192, access && { ...access, fullResolution: true }, async (_pipeline, file, orientation, usedHeicFallback) => {
    const pipeline = await applySharpTransformStages(file, orientation, opts, HEIC_EXTS.has(lowerExt) && !usedHeicFallback ? 'error' : 'none');
    const outExt = lowerExt === 'png' ? 'png' : lowerExt === 'webp' ? 'webp' : 'jpg';
    const mimeType = outExt === 'png' ? 'image/png' : outExt === 'webp' ? 'image/webp' : 'image/jpeg';
    const buffer = await encodeSharpToExt(pipeline, outExt);
    const outMeta = await sharp(buffer).metadata();
    return { buffer, outExt, mimeType, width: outMeta.width ?? 0, height: outMeta.height ?? 0 };
  });
}

export async function transformPhotoFile(
  absPath: string,
  ext: string,
  opts: PhotoTransformOptions,
  expectedHash?: string,
): Promise<{ width: number; height: number; fileSize: number; mtimeMs: number; originalBackup: string; inputHash: string; outputHash: string }> {
  const lowerExt = ext.toLowerCase();
  if (!ROTATABLE_PIXEL_EXTS.has(lowerExt)) {
    throw httpError('暂不支持直接覆写 RAW/HEIC 原文件，请选择「另存为新照片」以无损保留原文件', 400);
  }
  const crop = normalizeCropRect(opts.crop);
  if ((opts.rotate ?? 0) === 0 && !opts.flipH && !opts.flipV && !crop) throw httpError('未指定任何旋转、翻转或裁剪调整', 400);
  if (process.platform !== 'win32') await assertAtomicExchangeSupported(path.dirname(absPath));

  const release = reserveFullResolutionJob();
  const releaseActive = acquireActiveStagingPath(path.dirname(absPath));
  try {
    const { stat: before, buffer: inputBuf } = await readEditInput(absPath);
    const inputHash = pixelFileHash(inputBuf);
    if (expectedHash !== undefined && inputHash !== expectedHash) throw httpError('原片内容已变化，请重新扫描', 409);
    if (inputBuf.toString('ascii', 4, 12) === 'ftypavis' || jpegHasExtraContent(inputBuf)) {
      throw httpError('照片包含多帧或附加影像，已保留原件（可使用「另存为新照片」）', 409);
    }
    const srcMeta = await sharp(inputBuf, { failOn: 'warning' }).metadata();
    checkEditDimensions(srcMeta);
    let animatedPng = false;
    if (srcMeta.format === 'png') {
      for (let offset = 8; offset + 12 <= inputBuf.length; offset += 12 + inputBuf.readUInt32BE(offset)) {
        const type = inputBuf.toString('ascii', offset + 4, offset + 8);
        if (type === 'IDAT') break;
        if (type === 'acTL') {
          animatedPng = true;
          break;
        }
      }
    }
    if ((srcMeta.pages ?? 1) > 1 || srcMeta.subifds || animatedPng) {
      throw httpError('多帧或多页照片暂不支持原地改写，全部原始内容已保留', 409);
    }

    const outBuf = await encodeSharpToExt(await applySharpTransformStages(inputBuf, srcMeta?.orientation, { ...opts, crop }, 'warning'), lowerExt);
    const result =
      process.platform === 'win32'
        ? await rotateWindowsWithBackup(absPath, before, inputBuf, outBuf)
        : await commitPosixInPlaceWithBackup(absPath, lowerExt, before, inputBuf, outBuf);
    return { ...result, inputHash, outputHash: pixelFileHash(outBuf) };
  } finally {
    releaseActive();
    release();
  }
}

export async function rotatePhotoFile(absPath: string, ext: string, angle: 90 | 180 | 270, expectedHash?: string) {
  if (!ROTATABLE_PIXEL_EXTS.has(ext.toLowerCase())) {
    throw httpError('暂不支持直接旋转 RAW/HEIC 原文件，以保护原图无损；JPG/PNG/WebP/AVIF 支持一键旋转', 400);
  }
  return transformPhotoFile(absPath, ext, { rotate: angle }, expectedHash);
}

async function writeEditOutput(file: string, bytes: Buffer): Promise<BigIntStats> {
  const output = await fs.open(file, 'wx', 0o600);
  try {
    await output.writeFile(bytes);
    await output.sync();
    const stat = await output.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(bytes.length)) {
      throw new Error('编辑临时文件不完整');
    }
    return stat;
  } finally { await output.close(); }
}

async function createRotationRevisionDir(parent: string, prefix = 'rotation-') {
  const backupRoot = path.join(parent, '.lumina-originals');
  await fs.mkdir(backupRoot).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
  });
  if (!(await fs.lstat(backupRoot)).isDirectory()) throw new Error('原片保存目录无法使用');
  return fs.mkdtemp(path.join(backupRoot, prefix));
}

async function commitPosixInPlaceWithBackup(
  absPath: string,
  lowerExt: string,
  before: BigIntStats,
  inputBuf: Buffer,
  outBuf: Buffer,
) {
  let originalBackup: string;
  const tmpPath = path.join(path.dirname(absPath), `.lumina-rot-${crypto.randomUUID()}.${lowerExt}`);
  let tmpOwned: BigIntStats | undefined;
  let recoveryDirectory: string | undefined;
  try {
    const tmpStat = await writeEditOutput(tmpPath, outBuf);
    const named = await fs.lstat(tmpPath, { bigint: true });
    if (!named.isFile() || named.nlink !== 1n || !sameStatIdentity(named, tmpStat, true) ||
        (tmpStat.dev === before.dev && tmpStat.ino === before.ino)) {
      throw new Error('旋转临时文件身份不安全，已保留原片');
    }
    tmpOwned = tmpStat;
    await preserveFileMetadata(absPath, tmpPath, before, tmpStat);
    const rotatedAt = new Date(Math.max(Date.now(), Math.round(Number(before.mtimeMs)) + 2));
    await fs.utimes(tmpPath, rotatedAt, rotatedAt);
    tmpOwned = await fs.lstat(tmpPath, { bigint: true });

    const revision = await createRotationRevisionDir(path.dirname(absPath));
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
      if (!opened.isFile() || opened.dev !== backupCreated.dev || opened.ino !== backupCreated.ino || !await matchesFile(savedOriginal, inputBuf)) {
        throw new Error('保存原片时内容发生变化');
      }
      await savedOriginal.sync();
      const afterBackup = await savedOriginal.stat({ bigint: true });
      const backupPath = await fs.lstat(originalBackup, { bigint: true });
      if (!sameStatIdentity(opened, afterBackup, true) || afterBackup.dev !== backupPath.dev || afterBackup.ino !== backupPath.ino) {
        throw new Error('保存原片时文件已变化');
      }
    } finally {
      await savedOriginal.close();
    }

    if (!sameStatIdentity(await fs.stat(absPath, { bigint: true }), before, true)) {
      throw httpError('原片在旋转期间发生变化，请重新打开', 409);
    }
    const guard = path.join(revision, '.live-original');
    await fs.link(absPath, guard);
    const guarded = await fs.lstat(guard, { bigint: true });
    if (!guarded.isFile() || !sameStatIdentity(guarded, before)) throw httpError(`原片在旋转期间发生变化，已保留 ${guard}`, 409);

    await syncDirectory(revision);
    await syncDirectory(path.dirname(absPath));
    const tmpReady = await fs.lstat(tmpPath, { bigint: true });
    if (!sameStatIdentity(tmpReady, tmpOwned, true) || !await matchesFile(tmpPath, outBuf)) {
      throw new Error('旋转临时文件已变化，已保留原片');
    }

    await atomicFileOps.exchangeFiles(tmpPath, absPath);
    const displaced = await fs.lstat(tmpPath, { bigint: true });
    const published = await fs.lstat(absPath, { bigint: true });
    if (
      !displaced.isFile() ||
      !sameStatIdentity(displaced, before) ||
      !await matchesFile(tmpPath, inputBuf) ||
      published.dev !== tmpReady.dev ||
      published.ino !== tmpReady.ino ||
      !await matchesFile(absPath, outBuf)
    ) {
      throw httpError(`旋转提交时文件发生变化；被替换的文件保存在 ${tmpPath}`, 409);
    }
    await atomicFileOps.renameNoReplace(tmpPath, path.join(revision, '.displaced-original'));
    await syncDirectory(path.dirname(absPath));
    await syncDirectory(revision);
  } catch (err) {
    if (tmpOwned && (await fs.lstat(tmpPath).catch(() => null)) && err instanceof Error) err.message += `；临时文件保存在 ${tmpPath}`;
    if (recoveryDirectory && err instanceof Error) err.message += `；恢复文件保存在 ${recoveryDirectory}`;
    throw err;
  }

  const [meta, st] = await Promise.all([sharp(outBuf).metadata(), fs.stat(absPath)]);
  const { width, height } = orientedDims(meta);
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
): Promise<{ width: number; height: number; orientation: number; fileSize: number; mtimeMs: number; displacedRelDir: string | null }> {
  const lowerExt = ext.toLowerCase();
  if (process.platform !== 'win32') await assertAtomicExchangeSupported(path.dirname(absPath));

  const release = reserveFullResolutionJob();
  const releaseActive = acquireActiveStagingPath(path.dirname(absPath));
  try {
    const { stat: before, buffer: currentBuf } = await readEditInput(absPath);
    const { stat: origStat, buffer: origBuf } = await readEditInput(original.backupFile);
    if (pixelFileHash(currentBuf) !== original.editedHash || pixelFileHash(origBuf) !== original.originalHash) {
      throw httpError('照片或备份内容已更改，无法确认编辑历史', 409);
    }

    let displacedRelDir: string | null = null;
    if (process.platform === 'win32') {
      const res = await rotateWindowsWithBackup(absPath, before, currentBuf, origBuf);
      const origMeta = await sharp(origBuf, { failOn: 'none' }).metadata();
      return { ...orientedDims(origMeta, res.width, res.height), fileSize: res.fileSize, mtimeMs: res.mtimeMs,
        displacedRelDir: path.dirname(res.originalBackup).split(path.sep).join('/') };
    }

    const tmpPath = path.join(path.dirname(absPath), `.lumina-rot-${crypto.randomUUID()}.${lowerExt}`);
    let exchanged = false;
    let owned: BigIntStats | undefined;
    try {
      owned = await writeEditOutput(tmpPath, origBuf);
      await preserveFileMetadata(original.backupFile, tmpPath, origStat, owned);
      const revertedAt = new Date(Math.max(Date.now(), Math.round(Number(before.mtimeMs)) + 2));
      await fs.utimes(tmpPath, revertedAt, revertedAt);
      const ready = await fs.lstat(tmpPath, { bigint: true });
      if (!ready.isFile() || ready.nlink !== 1n || ready.dev !== owned.dev || ready.ino !== owned.ino ||
          !await matchesFile(tmpPath, origBuf) ||
          !sameStatIdentity(await fs.lstat(absPath, { bigint: true }), before, true)) {
        throw httpError('当前文件在还原期间发生变化，请重试', 409);
      }

      const displacedDir = await createRotationRevisionDir(path.dirname(absPath), 'revert-');
      displacedRelDir = `.lumina-originals/${path.basename(displacedDir)}`;
      await atomicFileOps.exchangeFiles(tmpPath, absPath);
      exchanged = true;
      const displaced = await fs.lstat(tmpPath, { bigint: true });
      const published = await fs.lstat(absPath, { bigint: true });
      if (!displaced.isFile() || !sameStatIdentity(displaced, before) || !await matchesFile(tmpPath, currentBuf) ||
          !published.isFile() || !sameStatIdentity(published, ready) || !await matchesFile(absPath, origBuf)) {
        throw httpError(`还原时文件发生变化，已保留被替换的文件 ${tmpPath}`, 409);
      }
      await atomicFileOps.renameNoReplace(tmpPath, path.join(displacedDir, `.reverted-edited-${crypto.randomUUID().slice(0, 8)}`));
      await syncDirectory(displacedDir);
      await syncDirectory(path.dirname(absPath));
    } catch (err) {
      if (!exchanged && owned) {
        const current = await fs.lstat(tmpPath, { bigint: true }).catch(() => null);
        if (current?.isFile() && current.dev === owned.dev && current.ino === owned.ino) {
          await fs.unlink(tmpPath).catch(() => debugFallback('photoEditor.removeTemporaryOriginal'));
        }
      }
      throw err;
    }

    const [origMeta, st] = await Promise.all([sharp(origBuf, { failOn: 'none' }).metadata(), fs.stat(absPath)]);
    return { ...orientedDims(origMeta), fileSize: st.size, mtimeMs: Math.round(st.mtimeMs), displacedRelDir };
  } finally {
    releaseActive();
    release();
  }
}

async function rotateWindowsWithBackup(absPath: string, before: BigIntStats, inputBuf: Buffer, outBuf: Buffer) {
  const parent = path.dirname(absPath);
  const revision = await createRotationRevisionDir(parent);
  const snapshot = path.join(revision, path.basename(absPath));
  const candidate = path.join(revision, '.candidate');
  const finalDir = await fs.mkdtemp(path.join(revision, '.displaced-'));
  const displaced = path.join(finalDir, 'original');
  try {
    await copyWindowsFileWithMetadata(absPath, snapshot);
    const snapshotStat = await fs.lstat(snapshot, { bigint: true });
    if (!snapshotStat.isFile() || snapshotStat.nlink !== 1n || (snapshotStat.dev === before.dev && snapshotStat.ino === before.ino)) {
      throw new Error('原片备份身份不安全');
    }
    await preserveFileMetadata(absPath, snapshot, before, snapshotStat);
    await withWritableWindowsFile(snapshot, snapshotStat, async expected => {
      const saved = await fs.open(snapshot, 'r+');
      try {
        const opened = await saved.stat({ bigint: true });
        if (!sameStatIdentity(opened, expected, true) || !await matchesFile(saved, inputBuf)) {
          throw new Error('原片备份已变化');
        }
        await saved.sync();
      } finally { await saved.close(); }
    });

    await copyWindowsFileWithMetadata(absPath, candidate);
    const cloneStat = await fs.lstat(candidate, { bigint: true });
    if (!cloneStat.isFile() || cloneStat.nlink !== 1n || (cloneStat.dev === before.dev && cloneStat.ino === before.ino)) {
      throw new Error('旋转副本身份不安全');
    }
    await preserveFileMetadata(absPath, candidate, before, cloneStat);
    await withWritableWindowsFile(candidate, cloneStat, async expected => {
      const output = await fs.open(candidate, 'r+');
      try {
        const opened = await output.stat({ bigint: true });
        if (opened.nlink !== 1n || !sameStatIdentity(opened, expected, true)) throw new Error('旋转副本在写入前已变化');
        await output.writeFile(outBuf);
        await output.truncate(outBuf.length);
        await output.sync();
      } finally { await output.close(); }
    });
    const ready = await fs.lstat(candidate, { bigint: true });
    if (!ready.isFile() || ready.dev !== cloneStat.dev || ready.ino !== cloneStat.ino || ready.nlink !== 1n || !await matchesFile(candidate, outBuf)) {
      throw new Error('旋转副本内容已变化');
    }
    await preserveFileMetadata(absPath, candidate, before, ready);
    const metadata = await sharp(outBuf).metadata();
    const now = await fs.lstat(absPath, { bigint: true });
    if (!now.isFile() || !sameStatIdentity(now, before, true)) throw new Error('原片在旋转期间发生变化');

    const matches = async (name: string, expected: BigIntStats, bytes: Buffer) => {
      const current = await fs.lstat(name, { bigint: true });
      if (!current.isFile() || current.nlink !== 1n || !sameStatIdentity(current, expected) ||
          !await matchesFile(name, bytes)) throw new Error('旋转提交期间文件发生变化');
      return current;
    };
    let stat: BigIntStats;
    try {
      await withWritableWindowsFile(absPath, now, () =>
        withWritableWindowsFile(candidate, ready, () =>
          atomicFileOps.replaceWindowsFile(candidate, absPath, displaced), absPath), displaced);
      const previous = await matches(displaced, before, inputBuf);
      stat = await matches(absPath, ready, outBuf);
      await preserveFileMetadata(displaced, absPath, previous, stat);
    } catch (error) {
      // ReplaceFileW can succeed before a stream check fails. Only put the
      // original back while both paths still identify this exact exchange.
      const previous = await matches(displaced, before, inputBuf).catch(() => null);
      const current = await matches(absPath, ready, outBuf).catch(() => null);
      if (previous && current) {
        const failedEdit = path.join(finalDir, 'unverified-edit');
        await withWritableWindowsFile(absPath, current, () =>
          withWritableWindowsFile(displaced, previous, () =>
            atomicFileOps.replaceWindowsFile(displaced, absPath, failedEdit), absPath), failedEdit);
        await matches(absPath, before, inputBuf);
      }
      throw error;
    }
    return {
      width: metadata.width ?? 0,
      height: metadata.height ?? 0,
      fileSize: Number(stat.size),
      mtimeMs: Math.round(Number(stat.mtimeMs)),
      originalBackup: path.relative(parent, snapshot),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw httpError(`Windows 旋转未完成: ${reason}；已保留的文件位于 ${revision}`, 409, error);
  }
}
