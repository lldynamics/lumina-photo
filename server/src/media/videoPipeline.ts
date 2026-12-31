import { isActiveHlsFile, getCachedVideoMeta } from './videoHls.js';
export {
  acquireReusableFileLease,
  hlsCacheKey,
  serveHlsMasterPlaylist,
  serveHlsPlaylist,
  serveHlsSegment,
} from './videoHls.js';
import {
  pruneCacheDirectory,
  trackFfmpegChild,
  sendAccessGuardedStream,
  spawnFfmpeg,
} from './videoJobs.js';
export {
  type CachePruneOptions,
  pruneCacheDirectory,
  killActiveVideoProcesses,
  sendAccessGuardedStream,
  spawnFfmpeg,
} from './videoJobs.js';
import {
  FFMPEG_BIN,
  mediaInputArgs,
  isHdrColorTransfer,
  type VideoTranscodeQuality,
  type HardwareVideoEncoder,
  detectTonemapFilterAvailable,
  buildVideoTranscodeArgs,
  detectHardwareVideoEncoder,
} from './videoEncoding.js';
export {
  selectFfprobe,
  FFMPEG_BIN,
  FFPROBE_BIN,
  mediaInputArgs,
  type VideoProbeInfo,
  isHdrColorTransfer,
  probeVideo,
  type VideoTranscodeQuality,
  type HardwareVideoEncoder,
  parseVideoTranscodeQuality,
  getVaapiDevicePath,
  detectTonemapFilterAvailable,
  buildVideoTranscodeArgs,
  detectHardwareVideoEncoder,
  type MediaToolsDiagnostics,
  probeMediaTools,
  HLS_SEGMENT_SECONDS,
  HLS_SEGMENT_FILENAME_RE,
  buildHlsMasterPlaylist,
  buildHlsPlaylist,
  canRemuxHlsStream,
  buildHlsSegmentArgs,
} from './videoEncoding.js';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { checkStreamAccess, createAccessGuardTransform } from './accessGuard.js';
import { pipeline } from 'node:stream/promises';

import type { FastifyReply, FastifyRequest } from 'fastify';

import { diskSpace, DISK_MESSAGE, DISK_RESERVE } from '../services/diskSpace.js';
import { createLogger, debugFallback } from '../services/logger.js';
import type { AppConfig } from '../config.js';

import { fileRevision } from './hash.js';
import { privateVideoSlots, streamSlots } from './encodeSlots.js';
import { openCheckedReadFile } from './osTrash.js';

const log = createLogger('video');

type VideoAccess = { shareId?: number; libraryRoot?: string; checkAccess?: () => void; tmpDir?: string };

async function withVideoInput<T>(
  filePath: string,
  access: VideoAccess | undefined,
  tmpDir: string,
  checkOnGuard: boolean,
  fn: (file: string, fd?: number) => Promise<T>,
): Promise<T> {
  const opened = access ? await openCheckedReadFile(filePath, access.libraryRoot) : undefined;
  let input: Awaited<ReturnType<typeof seekableVideoInput>> | undefined;
  try {
    if (opened) {
      input = await seekableVideoInput(opened, tmpDir, AbortSignal.timeout(30_000), checkOnGuard ? access?.checkAccess : undefined);
    }
    return await fn(input?.file ?? filePath, input?.fd);
  } finally {
    try { await opened?.handle.close(); } finally { await input?.remove(); }
  }
}

export async function extractVideoPoster(
  filePath: string,
  outJpgPath: string,
  durationMs: number | null,
  access?: VideoAccess,
): Promise<void> {
  await fsPromises.mkdir(path.dirname(outJpgPath), { recursive: true });
  const seekSec = durationMs && durationMs > 500 ? Math.min(1.5, Math.max(0.1, (durationMs / 1000) * 0.15)).toFixed(2) : '0';
  const run = (seek: string[]) =>
    withVideoInput(filePath, access, access?.tmpDir ?? os.tmpdir(), true, async (inputFile, fd) => {
      access?.checkAccess?.();
      await spawnFfmpeg(['-y', ...seek, ...mediaInputArgs(inputFile), '-frames:v', '1', '-q:v', '2', outJpgPath], {
        timeout: 20_000,
        fd,
        errorMsg: '视频预览转换失败',
      });
    });
  try {
    await run(['-ss', seekSec]);
    const st = await fsPromises.stat(outJpgPath).catch(() => null);
    if (st && st.size > 0) return;
  } catch { /* Retry frame zero with a fresh checked descriptor. */ debugFallback('videoPipeline.extractPoster'); }
  await run([]);
}

export async function streamVideoRange(
  req: FastifyRequest,
  reply: FastifyReply,
  filePath: string,
  mimeType: string,
  cacheControl = 'private, no-cache',
  libraryRoot?: string,
  checkAccess?: () => void,
): Promise<FastifyReply> {
  const { handle, stat } = await openCheckedReadFile(filePath, libraryRoot);
  let streaming = false;
  try {
    if (req.raw.aborted || reply.raw.destroyed) return reply;
    checkAccess?.();
    const fileSize = Number(stat.size);
    const range = req.headers.range;
    const sendStream = (options?: { start: number; end: number }) => {
      const stream = handle.createReadStream(options);
      streaming = true;
      return sendAccessGuardedStream(reply, stream, checkAccess);
    };

    if (!range) {
      reply
        .code(200)
        .header('Content-Length', fileSize)
        .header('Accept-Ranges', 'bytes')
        .header('Content-Type', mimeType)
        .header('Cache-Control', cacheControl);
      return sendStream();
    }

    const sendRangeError = (msg: string) =>
      reply.code(416).header('Content-Range', `bytes */${fileSize}`).send({ error: msg });
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match || (!match[1] && !match[2]) || fileSize <= 0) return sendRangeError('Invalid Range header');

    let start: number;
    let end: number;
    if (!match[1] && match[2]) {
      const suffix = Number(match[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) return sendRangeError('Range Not Satisfiable');
      start = Math.max(0, fileSize - suffix);
      end = fileSize - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= fileSize || start > end) {
      return sendRangeError('Range Not Satisfiable');
    }

    reply
      .code(206)
      .header('Content-Range', `bytes ${start}-${end}/${fileSize}`)
      .header('Accept-Ranges', 'bytes')
      .header('Content-Length', end - start + 1)
      .header('Content-Type', mimeType)
      .header('Cache-Control', cacheControl);
    return sendStream({ start, end });
  } finally {
    if (!streaming) await handle.close();
  }
}

const privateVideoJobs = new Map<string, Promise<string>>();
const privateVideoControllers = new Map<string, AbortController>();
const privateVideoReaders = new Map<string, number>();
export function isActiveVideoCacheFile(file: string): boolean {
  return (
    privateVideoReaders.has(file) ||
    privateVideoJobs.has(file) ||
    isActiveHlsFile(file)
  );
}
const responseVideos = new WeakMap<FastifyReply, Set<string>>();
const pruningDirectories = new Map<string, Promise<void>>();

function retainVideoForResponse(reply: FastifyReply, file: string, directory: string, limit: number) {
  let files = responseVideos.get(reply);
  if (!files) {
    files = new Set();
    responseVideos.set(reply, files);
    const held = files;
    reply.raw.once('close', () => {
      for (const p of held) {
        const readers = (privateVideoReaders.get(p) ?? 1) - 1;
        if (readers) privateVideoReaders.set(p, readers);
        else {
          privateVideoReaders.delete(p);
          privateVideoControllers.get(p)?.abort();
        }
      }
      void pruneCacheDirectory({
        inFlight: pruningDirectories,
        dirPath: directory,
        maxBytes: limit,
        fileFilter: (name) => /^[a-f0-9]{64}\.mp4$/.test(name),
        canDelete: (full) => !privateVideoReaders.has(full) && !privateVideoJobs.has(full),
        targetFraction: 1,
        minAgeMs: 7 * 86400_000,
      }).catch(() => debugFallback('videoPipeline.prunePrivateCache'));
    });
  }
  if (!files.has(file)) {
    files.add(file);
    privateVideoReaders.set(file, (privateVideoReaders.get(file) ?? 0) + 1);
  }
}

async function seekableVideoInput(
  opened: Awaited<ReturnType<typeof openCheckedReadFile>>,
  tmpDir: string,
  signal: AbortSignal,
  checkAccess?: () => void,
) {
  signal.throwIfAborted();
  if (process.platform === 'darwin' || process.platform === 'linux') {
    return {
      file: process.platform === 'darwin' ? '/dev/fd/3' : '/proc/self/fd/3',
      fd: opened.handle.fd,
      remove: async () => {},
    };
  }
  const size = Number(opened.stat.size);
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('视频尺寸无效');
  const space = await fsPromises.statfs(tmpDir, { bigint: true });
  if (space.bavail * space.bsize < opened.stat.size + BigInt(DISK_RESERVE)) {
    throw Object.assign(new Error('可用空间不足，无法准备视频输入'), { statusCode: 507 });
  }
  const directory = await fsPromises.mkdtemp(path.join(tmpDir, 'video-source-'));
  const file = path.join(directory, 'source');
  const remove = () => fsPromises.rm(directory, { recursive: true, force: true });
  try {
    await pipeline(
      opened.handle.createReadStream({ start: 0, end: size - 1, autoClose: false }),
      createAccessGuardTransform(checkAccess),
      fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    if (fileRevision(await opened.handle.stat({ bigint: true })) !== fileRevision(opened.stat)) {
      throw new Error('视频源文件在准备期间已变化');
    }
    return { file, fd: undefined, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

export async function ensurePrivateVideo(
  cfg: AppConfig,
  source: string,
  reply: FastifyReply,
  access: VideoAccess = {},
): Promise<string> {
  const opened = await openCheckedReadFile(source, access.libraryRoot);
  try {
    access.checkAccess?.();
    const result = await cachePrivateVideo(cfg, source, reply, opened, access);
    if (reply.raw.destroyed) throw new Error('请求已关闭');
    // Revalidate each viewer separately, including cache hits and joined jobs.
    access.checkAccess?.();
    return result;
  } finally {
    await opened.handle.close();
  }
}

async function cachePrivateVideo(
  cfg: AppConfig,
  source: string,
  reply: FastifyReply,
  opened: Awaited<ReturnType<typeof openCheckedReadFile>>,
  access: VideoAccess,
): Promise<string> {
  const stat = opened.stat;
  const digest = createHash('sha256')
    .update([source, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('|'))
    .digest('hex');
  const directory = path.join(cfg.videoPreviewsDir, 'private');
  const dest = path.join(directory, `${digest}.mp4`);
  if (reply.raw.destroyed) throw new Error('请求已关闭');
  retainVideoForResponse(reply, dest, directory, cfg.lgCacheMaxBytes);
  if (fs.existsSync(dest)) {
    try {
      await fsPromises.utimes(dest, new Date(), new Date());
      return dest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (await diskSpace(cfg).check() === 'blocked') throw Object.assign(new Error(DISK_MESSAGE), { statusCode: 507 });
  if (reply.raw.destroyed) throw new Error('请求已关闭');
  const pending = privateVideoJobs.get(dest);
  if (pending) return pending;
  const release = privateVideoSlots.tryAcquire(access.shareId);
  if (!release) throw Object.assign(new Error('正在准备其他视频，请稍后重试'), { statusCode: 503 });

  const controller = new AbortController();
  privateVideoControllers.set(dest, controller);
  const task = (async () => {
    await fsPromises.mkdir(directory, { recursive: true });
    const temp = path.join(directory, `${randomUUID()}.tmp.mp4`);
    try {
      if (controller.signal.aborted || !privateVideoReaders.has(dest)) throw new Error('请求已关闭');
      const input = await seekableVideoInput(opened, cfg.tmpDir, controller.signal, access.checkAccess);
      try {
        controller.signal.throwIfAborted();
        access.checkAccess?.();
        const hwEncoder = await detectHardwareVideoEncoder(controller.signal);
        controller.signal.throwIfAborted();
        const runModeEncode = (encoder: HardwareVideoEncoder, fd = input.fd) =>
          spawnFfmpeg(
            buildVideoTranscodeArgs({
              inputFile: input.file,
              encoder,
              mode: 'file',
              outputFile: temp,
            }),
            { timeout: 60 * 60_000, fd, signal: controller.signal, errorMsg: '视频转换失败' },
          );
        if (hwEncoder) {
          try {
            await runModeEncode(hwEncoder);
          } catch {
            controller.signal.throwIfAborted();
            await fsPromises.rm(temp, { force: true }).catch(() => debugFallback('videoPipeline.removeTemporaryVideo'));
            access.checkAccess?.();
            if (input.fd === undefined) await runModeEncode(null);
            else {
              const fresh = await openCheckedReadFile(source, access.libraryRoot);
              try {
                if (fileRevision(fresh.stat) !== fileRevision(opened.stat)) throw new Error('视频文件已变化');
                access.checkAccess?.();
                await runModeEncode(null, fresh.handle.fd);
              } finally { await fresh.handle.close(); }
            }
          }
        } else {
          await runModeEncode(null);
        }
      } finally {
        await input.remove();
      }
      if (controller.signal.aborted || !privateVideoReaders.has(dest)) throw new Error('请求已关闭');
      await fsPromises.rename(temp, dest);
      return dest;
    } finally {
      await fsPromises.rm(temp, { force: true });
    }
  })();
  privateVideoJobs.set(dest, task);
  try {
    return await task;
  } finally {
    release();
    privateVideoJobs.delete(dest);
    privateVideoControllers.delete(dest);
  }
}

const previewInFlight = new Map<number, Promise<string>>();
export function cancelVideoHoverPreview(mediaId: number): void {
  previewInFlight.delete(mediaId);
}
const hoverPruneInFlight = new Map<string, Promise<void>>();
let lastHoverPreviewPruneAt = 0;

export function getVideoHoverPreviewPath(cfg: AppConfig, mediaId: number): string {
  return path.join(cfg.videoPreviewsDir, `${mediaId}.mp4`);
}

export async function ensureVideoHoverPreview(
  cfg: AppConfig,
  mediaId: number,
  absPath: string,
  durationMs: number | null,
  access?: VideoAccess,
): Promise<string> {
  const outPath = getVideoHoverPreviewPath(cfg, mediaId);
  const existing = await fsPromises.stat(outPath).catch(() => null);
  if (existing && existing.size > 0) {
    access?.checkAccess?.();
    if (Date.now() - existing.mtimeMs > 10 * 60_000) {
      const now = new Date();
      fsPromises.utimes(outPath, now, now).catch(() => debugFallback('videoPipeline.touchPreview'));
    }
    return outPath;
  }
  access?.checkAccess?.();
  const pending = previewInFlight.get(mediaId);
  if (pending) {
    const result = await pending;
    access?.checkAccess?.();
    return result;
  }
  if (previewInFlight.size >= 4) throw Object.assign(new Error('视频预览正在生成，请稍后重试'), { statusCode: 429 });

  const job: Promise<string> = Promise.resolve().then(async () => {
    await fsPromises.mkdir(cfg.videoPreviewsDir, { recursive: true });
    const tmpOut = path.join(cfg.videoPreviewsDir, `${mediaId}.${process.pid}.${Date.now()}.tmp.mp4`);
    const startSec = durationMs && durationMs > 4000 ? Math.min(Math.floor((durationMs / 1000) * 0.15), 5) : 0;
    try {
      await withVideoInput(absPath, access, cfg.tmpDir, false, async (inputFile, fd) => {
        const args = [
          '-y',
          ...(startSec > 0 ? ['-ss', String(startSec)] : []),
          ...mediaInputArgs(inputFile), '-map', '0:V:0', '-t', '3', '-an',
          '-vf', "scale='max(2,trunc(min(360,iw)/2)*2)':-2,fps=15",
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmpOut,
        ];
        await spawnFfmpeg(args, { timeout: 25_000, fd, errorMsg: '视频预览转换失败' });
      });
      access?.checkAccess?.();
      if (previewInFlight.get(mediaId) !== job) throw new Error('视频预览已失效');
      await fsPromises.rename(tmpOut, outPath);
      if (Date.now() - lastHoverPreviewPruneAt > 60_000) {
        lastHoverPreviewPruneAt = Date.now();
        void pruneCacheDirectory({
          inFlight: hoverPruneInFlight,
          dirPath: cfg.videoPreviewsDir,
          maxBytes: Math.min(512 * 1024 * 1024, Math.max(64 * 1024 * 1024, Math.floor(cfg.lgCacheMaxBytes / 4))),
          fileFilter: (name) => name.endsWith('.mp4') && !name.includes('.tmp.'),
          targetFraction: 0.8,
        }).catch(() => debugFallback('videoPipeline.prunePreviewCache'));
      }
      return outPath;
    } catch (err) {
      await fsPromises.rm(tmpOut, { force: true }).catch(() => debugFallback('videoPipeline.removeTemporaryPreview'));
      throw err;
    }
  });

  previewInFlight.set(mediaId, job);
  try {
    const result = await job;
    access?.checkAccess?.();
    return result;
  } finally {
    if (previewInFlight.get(mediaId) === job) previewInFlight.delete(mediaId);
  }
}

const TRANSCODE_STALL_TIMEOUT_MS = 60_000;

// Streams can stop calling transform() while the receiver is paused.
// Only actual output resets the deadline, never a backpressure probe.
export function watchTranscodeProgress(
  paused: () => boolean,
  checkAccess: VideoAccess['checkAccess'],
  stop: () => void,
) {
  let deadline: NodeJS.Timeout;
  let checking = false;
  let stopped = false;
  let progressed = false;
  const clear = () => {
    stopped = true;
    clearTimeout(deadline);
    clearInterval(poll);
  };
  const expire = () => {
    if (stopped) return;
    clear();
    stop();
  };
  const poll = setInterval(async () => {
    const idle = !progressed;
    progressed = false;
    if (!idle || checking || !checkAccess) return;
    checking = true;
    try { await checkStreamAccess(checkAccess); }
    catch { expire(); }
    finally { checking = false; }
  }, 5_000).unref();
  const progress = () => {
    if (stopped) return;
    progressed = true;
    clearTimeout(deadline);
    deadline = setTimeout(() => {
      if (paused()) deadline = setTimeout(expire, TRANSCODE_STALL_TIMEOUT_MS).unref();
      else expire();
    }, TRANSCODE_STALL_TIMEOUT_MS).unref();
  };
  progress();
  return { clear, progress };
}

export async function streamTranscodedVideo(
  req: FastifyRequest,
  reply: FastifyReply,
  filePath: string,
  startSec?: number,
  access: VideoAccess & { quality?: VideoTranscodeQuality; stripMetadata?: boolean } = {},
): Promise<FastifyReply> {
  const releaseSlot = streamSlots.tryAcquire(access.shareId);
  if (!releaseSlot) {
    return reply.header('Retry-After', '2').code(access.shareId === undefined ? 503 : 429)
      .send({ error: '当前正在转码的视频流已达上限，请稍后重试' });
  }

  let opened: Awaited<ReturnType<typeof openCheckedReadFile>> | undefined;
  let input: Awaited<ReturnType<typeof seekableVideoInput>> | undefined;
  const releaseInput = async () => {
    try { await opened?.handle.close(); } finally { await input?.remove(); }
  };
  const preparation = new AbortController();
  const cancelPreparation = () => preparation.abort();
  reply.raw.once('close', cancelPreparation);
  let hwEncoder: HardwareVideoEncoder;
  let hdrTonemap = false;
  try {
    if (req.raw.aborted || reply.raw.destroyed) throw new Error('请求已关闭');
    access.checkAccess?.();
    opened = await openCheckedReadFile(filePath, access.libraryRoot);
    const [detectedHw, probedMeta, tonemapReady] = await Promise.all([
      detectHardwareVideoEncoder(preparation.signal),
      getCachedVideoMeta(filePath, opened.stat).catch(() => null),
      detectTonemapFilterAvailable().catch(() => false),
    ]);
    hwEncoder = detectedHw;
    hdrTonemap = Boolean(tonemapReady && isHdrColorTransfer(probedMeta?.colorTransfer));
    access.checkAccess?.();
    input = await seekableVideoInput(opened, access.tmpDir ?? os.tmpdir(), preparation.signal, access.checkAccess);
    access.checkAccess?.();
    if (req.raw.aborted || reply.raw.destroyed) throw new Error('请求已关闭');
  } catch (err) {
    releaseSlot();
    await releaseInput();
    throw err;
  } finally {
    reply.raw.off('close', cancelPreparation);
  }

  let resolvedInput = input;
  const startFfmpegAttempt = (encoder: HardwareVideoEncoder, useTonemap = hdrTonemap) =>
    new Promise<{ proc: ReturnType<typeof spawn>; firstChunk: Buffer }>((resolve, reject) => {
      const args = buildVideoTranscodeArgs({
        inputFile: resolvedInput.file,
        outputFile: 'pipe:1',
        mode: 'stream',
        encoder,
        quality: access.quality ?? 'original',
        startSec,
        stripMetadata: access.stripMetadata,
        hdrTonemap: useTonemap,
      });
      const child = trackFfmpegChild(spawn(FFMPEG_BIN, args, {
        stdio: ['ignore', 'pipe', 'pipe', ...(resolvedInput.fd === undefined ? [] : [resolvedInput.fd])],
      }));
      const startTimer = setTimeout(() => {
        killChild();
        finishError(new Error('视频转码启动超时'));
      }, TRANSCODE_STALL_TIMEOUT_MS).unref();
      let stderrBuf = '';
      let settled = false;
      const killChild = () => {
        try { if (!child.killed) child.kill('SIGKILL'); } catch { debugFallback('videoPipeline.stopTranscoder'); }
      };
      const onDisconnect = () => {
        if (settled) return;
        settled = true;
        clearTimeout(startTimer);
        killChild();
        reject(new Error('请求已关闭'));
      };
      const finishError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(startTimer);
        reply.raw.off('close', onDisconnect);
        reject(err);
      };
      reply.raw.once('close', onDisconnect);
      if (req.raw.aborted || reply.raw.destroyed) onDisconnect();
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBuf.length < 4096) stderrBuf += chunk.toString('utf8', 0, Math.min(chunk.length, 4096 - stderrBuf.length));
      });
      child.stdout?.once('data', (chunk: Buffer) => {
        if (settled) return;
        settled = true;
        clearTimeout(startTimer);
        reply.raw.off('close', onDisconnect);
        child.stdout?.pause();
        resolve({ proc: child, firstChunk: chunk });
      });
      child.once('error', (err) => finishError(err));
      child.once('close', (code) => {
        const detail = stderrBuf.trim();
        finishError(new Error(detail ? `视频转码失败 (${code}): ${detail}` : `视频转码失败 (退出码 ${code ?? 'unknown'})`));
      });
    });

  let proc: ReturnType<typeof spawn>;
  let firstChunk: Buffer;
  try {
    try {
      ({ proc, firstChunk } = await startFfmpegAttempt(hwEncoder, hdrTonemap));
    } catch (hwErr) {
      if ((hwEncoder === null && !hdrTonemap) || req.raw.aborted || reply.raw.destroyed) throw hwErr;
      log.warn(`Transcode attempt (${hwEncoder ?? 'libx264'}${hdrTonemap ? '+tonemap' : ''}) failed early, retrying fallback`, { err: hwErr });
      if (resolvedInput.fd !== undefined && opened) {
        access.checkAccess?.();
        const fresh = await openCheckedReadFile(filePath, access.libraryRoot);
        if (fileRevision(fresh.stat) !== fileRevision(opened.stat)) {
          await fresh.handle.close();
          throw new Error('视频文件已变化');
        }
        const old = opened;
        opened = fresh;
        await old.handle.close();
        resolvedInput = { ...resolvedInput, fd: fresh.handle.fd };
      }
      ({ proc, firstChunk } = await startFfmpegAttempt(null, false));
    }
  } catch (err) {
    releaseSlot();
    await releaseInput();
    if (req.raw.aborted || reply.raw.destroyed) return reply;
    throw err;
  }

  let finalized = false;
  const cleanup = () => {
    watch.clear();
    try { proc.stdout?.destroy(); } catch { debugFallback('videoPipeline.destroyOutput'); }
    try { proc.stderr?.destroy(); } catch { debugFallback('videoPipeline.destroyDiagnostics'); }
    try { if (!proc.killed) proc.kill('SIGKILL'); } catch { debugFallback('videoPipeline.stopTranscoder'); }
  };
  const guarded = createAccessGuardTransform(access.checkAccess, cleanup, () => watch.progress());
  const watch = watchTranscodeProgress(
    () => reply.raw.writableNeedDrain || guarded.writableNeedDrain || Boolean(proc.stdout?.isPaused()),
    access.checkAccess,
    () => { cleanup(); guarded.destroy(); },
  );
  const finalize = () => {
    if (finalized) return;
    finalized = true;
    watch.clear();
    releaseSlot();
    reply.raw.off('close', cleanup);
    guarded.off('close', cleanup);
    void releaseInput().catch(() => debugFallback('videoPipeline.releaseInput'));
  };
  reply.raw.once('close', cleanup);
  guarded.once('close', cleanup);
  proc.once('exit', finalize);
  proc.once('close', finalize);
  proc.once('error', (error) => {
    watch.clear();
    guarded.destroy(error);
  });

  if (req.raw.aborted || reply.raw.destroyed) {
    cleanup();
    guarded.destroy();
    return reply;
  }
  guarded.write(firstChunk);
  proc.stdout!.pipe(guarded);
  proc.stdout!.resume();

  return reply.code(200).header('Content-Type', 'video/mp4').header('Cache-Control', 'no-store').send(guarded);
}
