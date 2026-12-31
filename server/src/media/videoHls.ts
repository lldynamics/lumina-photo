import { pruneCacheDirectory, sendAccessGuardedStream, spawnFfmpeg } from './videoJobs.js';
import {
  isHdrColorTransfer,
  probeVideo,
  type VideoTranscodeQuality,
  type HardwareVideoEncoder,
  detectTonemapFilterAvailable,
  detectHardwareVideoEncoder,
  HLS_SEGMENT_SECONDS,
  hlsSegmentCount,
  buildHlsMasterPlaylist,
  buildHlsPlaylist,
  canRemuxHlsStream,
  buildHlsSegmentArgs,
} from './videoEncoding.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { createAccessGuardTransform } from './accessGuard.js';
import { pipeline } from 'node:stream/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { diskSpace, DISK_MESSAGE, DISK_RESERVE } from '../services/diskSpace.js';
import { debugFallback } from '../services/logger.js';
import type { AppConfig } from '../config.js';
import { fileRevision } from './hash.js';
import { hlsSlots } from './encodeSlots.js';
import { openCheckedReadFile } from './osTrash.js';

// A worker can continue on behalf of any remaining viewer. Every viewer
// must also pass its own check before it receives the resulting bytes.
class HlsViewers extends Set<() => void> {
  check = () => {
    let failure: unknown;
    for (const check of this) {
      try {
        check();
        return;
      } catch (error) { failure = error; }
    }
    throw failure ?? new Error('请求已关闭');
  };
}

interface HlsJobEntry {
  promise: Promise<string>;
  controller: AbortController;
  viewers: HlsViewers;
  settled: boolean;
}

const hlsSegmentJobs = new Map<string, HlsJobEntry>();
const hlsActiveFiles = new Map<string, number>();
const hlsPruneInFlight = new Map<string, Promise<void>>();
let lastHlsPruneAt = 0;

function retainHlsFile(segPath: string): void {
  hlsActiveFiles.set(segPath, (hlsActiveFiles.get(segPath) ?? 0) + 1);
}

function releaseHlsFile(segPath: string): void {
  const next = (hlsActiveFiles.get(segPath) ?? 1) - 1;
  if (next > 0) hlsActiveFiles.set(segPath, next);
  else hlsActiveFiles.delete(segPath);
}

// Reusable per-revision seekable input lease for Windows HLS so segment transcoding
// does not copy the entire source video to tmpDir on every 4-second segment.
interface HlsSourceLease {
  file: string;
  viewers: HlsViewers;
  controller: AbortController;
  ready: Promise<void>;
  idleTimer: NodeJS.Timeout | null;
}
const hlsSourceLeases = new Map<string, HlsSourceLease>();
const hlsSourceLeasePaths = new Set<string>();
const HLS_LEASE_IDLE_MS = 60_000;

export function isActiveHlsFile(file: string): boolean {
  return hlsActiveFiles.has(file) || hlsSourceLeasePaths.has(file);
}

export async function acquireReusableFileLease(
  opened: Awaited<ReturnType<typeof openCheckedReadFile>>,
  tmpDir: string,
  signal: AbortSignal,
  checkAccess?: () => void,
  idleMs = HLS_LEASE_IDLE_MS,
): Promise<{ file: string; fd: undefined; remove: () => Promise<void> }> {
  signal.throwIfAborted();
  checkAccess?.();
  const rev = fileRevision(opened.stat);
  const key = createHash('sha256').update(`hls-src-v1|${tmpDir}|${rev}`).digest('hex').slice(0, 40);
  const leaseDir = path.join(tmpDir, 'hls-sources');

  let lease = hlsSourceLeases.get(key);
  if (lease) {
    if (lease.idleTimer) {
      clearTimeout(lease.idleTimer);
      lease.idleTimer = null;
    }
  } else {
    const size = Number(opened.stat.size);
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('视频尺寸无效');
    const controller = new AbortController();
    const viewers = new HlsViewers();
    const leaseFile = path.join(leaseDir, `${key}.${randomUUID()}.src`);
    const ready = (async () => {
      const space = await fsPromises.statfs(tmpDir, { bigint: true });
      controller.signal.throwIfAborted();
      if (space.bavail * space.bsize < opened.stat.size + BigInt(DISK_RESERVE)) {
        throw Object.assign(new Error('可用空间不足，无法准备视频输入'), { statusCode: 507 });
      }
      await fsPromises.mkdir(leaseDir, { recursive: true });
      const tmpCopy = path.join(leaseDir, `${key}.${randomUUID()}.tmp`);
      try {
        await pipeline(
          opened.handle.createReadStream({ start: 0, end: size - 1, autoClose: false }),
          createAccessGuardTransform(viewers.check),
          fs.createWriteStream(tmpCopy, { flags: 'wx', mode: 0o600 }),
          { signal: controller.signal },
        );
        if (fileRevision(await opened.handle.stat({ bigint: true })) !== rev) {
          throw new Error('视频源文件在准备期间已变化');
        }
        viewers.check();
        await fsPromises.rename(tmpCopy, leaseFile);
      } catch (err) {
        await fsPromises.rm(tmpCopy, { force: true }).catch(() => debugFallback('videoPipeline.removeLeaseCopy'));
        throw err;
      }
    })();
    lease = { file: leaseFile, controller, viewers, ready, idleTimer: null };
    hlsSourceLeases.set(key, lease);
    hlsSourceLeasePaths.add(leaseFile);
  }

  const current = lease;
  const viewer = () => { signal.throwIfAborted(); checkAccess?.(); };
  current.viewers.add(viewer);
  const dispose = async () => {
    if (hlsSourceLeases.get(key) !== current || current.viewers.size) return;
    hlsSourceLeases.delete(key);
    current.controller.abort();
    await current.ready.catch(() => debugFallback('videoPipeline.discardIncompleteLease'));
    hlsSourceLeasePaths.delete(current.file);
    await fsPromises.rm(current.file, { force: true }).catch(() => debugFallback('videoPipeline.removeLease'));
  };
  const release = async (failed = false) => {
    if (!current.viewers.delete(viewer) || current.viewers.size) return;
    if (failed || idleMs <= 0) await dispose();
    else current.idleTimer = setTimeout(() => void dispose(), idleMs).unref();
  };
  const cancel = () => { void release(true); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    // The copy may still be using this caller's opened handle. Keep it
    // alive until ready settles, even when only another viewer remains.
    await current.ready;
    viewer();
    return { file: current.file, fd: undefined, remove: () => release() };
  } catch (err) {
    await release(true);
    throw err;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function acquireHlsSeekableInput(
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
  return acquireReusableFileLease(opened, tmpDir, signal, checkAccess);
}

interface CachedVideoMeta {
  durationMs: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  colorTransfer: string | null;
  width: number;
  height: number;
}
const videoProbeMetaCache = new Map<string, CachedVideoMeta>();

export async function getCachedVideoMeta(filePath: string, stat: fs.BigIntStats): Promise<CachedVideoMeta> {
  const key = `${filePath}|${fileRevision(stat)}`;
  const cached = videoProbeMetaCache.get(key);
  if (cached) return cached;
  const probed = await probeVideo(filePath);
  const entry: CachedVideoMeta = {
    durationMs: probed.durationMs,
    videoCodec: probed.videoCodec,
    audioCodec: probed.audioCodec,
    colorTransfer: probed.colorTransfer ?? null,
    width: probed.width,
    height: probed.height,
  };
  if (videoProbeMetaCache.size >= 64) {
    const oldest = videoProbeMetaCache.keys().next().value;
    if (oldest !== undefined) videoProbeMetaCache.delete(oldest);
  }
  videoProbeMetaCache.set(key, entry);
  return entry;
}

export function hlsCacheKey(
  filePath: string,
  stat: fs.BigIntStats,
  quality: VideoTranscodeQuality,
  opts: { stripMetadata?: boolean; hdrTonemap?: boolean; remux?: boolean } = {},
): string {
  return createHash('sha256')
    .update([
      'hls-v2',
      filePath,
      fileRevision(stat),
      quality,
      opts.stripMetadata ? 'strip' : 'full',
      opts.hdrTonemap ? 'tm' : 'sdr',
      opts.remux ? 'copy' : 'enc',
    ].join('|'))
    .digest('hex')
    .slice(0, 40);
}

async function resolveVideoDurationSec(
  filePath: string,
  stat: fs.BigIntStats,
  durationMs: number | null | undefined,
): Promise<number> {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    return durationMs / 1000;
  }
  const probed = await getCachedVideoMeta(filePath, stat);
  if (probed.durationMs && probed.durationMs > 0) return probed.durationMs / 1000;
  throw Object.assign(new Error('无法确定视频时长，暂不支持 HLS 分片播放'), { statusCode: 422 });
}

export async function serveHlsMasterPlaylist(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: {
    filePath: string;
    durationMs?: number | null;
    width?: number | null;
    height?: number | null;
    libraryRoot?: string;
    checkAccess?: () => void;
    formatVariantUri?: (quality: VideoTranscodeQuality) => string;
  },
): Promise<FastifyReply> {
  opts.checkAccess?.();
  const opened = await openCheckedReadFile(opts.filePath, opts.libraryRoot);
  try {
    opts.checkAccess?.();
    hlsSegmentCount(await resolveVideoDurationSec(opts.filePath, opened.stat, opts.durationMs));
    let width = opts.width ?? 0;
    let height = opts.height ?? 0;
    if (width <= 0 || height <= 0) {
      const meta = await getCachedVideoMeta(opts.filePath, opened.stat).catch(() => null);
      if (meta) {
        width = meta.width;
        height = meta.height;
      }
    }
    opts.checkAccess?.();
    if (req.raw.aborted || reply.raw.destroyed) return reply;
    const m3u8 = buildHlsMasterPlaylist({ width, height, formatVariantUri: opts.formatVariantUri });
    return reply
      .code(200)
      .header('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
      .header('Cache-Control', 'private, no-store')
      .send(m3u8);
  } finally {
    await opened.handle.close();
  }
}

export async function serveHlsPlaylist(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: {
    cfg: AppConfig;
    filePath: string;
    durationMs?: number | null;
    quality?: VideoTranscodeQuality;
    libraryRoot?: string;
    checkAccess?: () => void;
    formatSegmentUri?: (segmentName: string, quality: VideoTranscodeQuality) => string;
  },
): Promise<FastifyReply> {
  opts.checkAccess?.();
  const opened = await openCheckedReadFile(opts.filePath, opts.libraryRoot);
  try {
    opts.checkAccess?.();
    const durationSec = await resolveVideoDurationSec(opts.filePath, opened.stat, opts.durationMs);
    opts.checkAccess?.();
    if (req.raw.aborted || reply.raw.destroyed) return reply;
    const quality = opts.quality ?? '1080';
    const m3u8 = buildHlsPlaylist(durationSec, HLS_SEGMENT_SECONDS, quality, opts.formatSegmentUri);
    return reply
      .code(200)
      .header('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
      .header('Cache-Control', 'private, no-store')
      .send(m3u8);
  } finally {
    await opened.handle.close();
  }
}

export async function encodeHlsWithFallback(
  encoder: HardwareVideoEncoder,
  tonemap: boolean,
  encode: (encoder: HardwareVideoEncoder, tonemap: boolean, retry: boolean) => Promise<void>,
) {
  let retry = false;
  for (;;) {
    try {
      await encode(encoder, tonemap, retry);
      return;
    } catch (err) {
      if (encoder) encoder = null;
      else if (tonemap) tonemap = false;
      else throw err;
      retry = true;
    }
  }
}

export async function serveHlsSegment(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: {
    cfg: AppConfig;
    filePath: string;
    durationMs?: number | null;
    segmentIndex: number;
    shareId?: number;
    quality?: VideoTranscodeQuality;
    libraryRoot?: string;
    stripMetadata?: boolean;
    checkAccess?: () => void;
  },
): Promise<FastifyReply> {
  if (!Number.isInteger(opts.segmentIndex) || opts.segmentIndex < 0) {
    return reply.code(400).send({ error: '无效的 HLS 分片编号' });
  }
  opts.checkAccess?.();
  const quality = opts.quality ?? '1080';
  const opened = await openCheckedReadFile(opts.filePath, opts.libraryRoot);
  let closedOpened = false;
  let heldSegment: string | undefined;
  const closeOpened = async () => {
    if (!closedOpened) {
      closedOpened = true;
      await opened.handle.close().catch(() => debugFallback('videoPipeline.closeInput'));
    }
  };

  try {
    opts.checkAccess?.();
    const [durationSec, meta, tonemapReady] = await Promise.all([
      resolveVideoDurationSec(opts.filePath, opened.stat, opts.durationMs),
      getCachedVideoMeta(opts.filePath, opened.stat).catch(() => null),
      detectTonemapFilterAvailable().catch(() => false),
    ]);
    const totalSegments = hlsSegmentCount(durationSec);
    if (opts.segmentIndex >= totalSegments) {
      return reply.code(404).send({ error: 'HLS 分片超出视频范围' });
    }
    const hdrTonemap = Boolean(tonemapReady && isHdrColorTransfer(meta?.colorTransfer));
    const remux = !opts.stripMetadata && canRemuxHlsStream(quality, meta?.videoCodec, meta?.audioCodec, hdrTonemap);
    const startSec = opts.segmentIndex * HLS_SEGMENT_SECONDS;
    const segDuration = Math.min(HLS_SEGMENT_SECONDS, Math.max(0.1, durationSec - startSec));
    const hlsRoot = path.join(opts.cfg.videoPreviewsDir, 'hls');
    const sessionDir = path.join(
      hlsRoot,
      hlsCacheKey(opts.filePath, opened.stat, quality, {
        stripMetadata: Boolean(opts.stripMetadata),
        hdrTonemap,
        remux,
      }),
    );
    const segName = `seg-${String(opts.segmentIndex).padStart(5, '0')}.ts`;
    const segPath = path.join(sessionDir, segName);

    retainHlsFile(segPath);
    heldSegment = segPath;
    const existing = await fsPromises.stat(segPath).catch(() => null);
    if (!existing || !existing.isFile() || existing.size <= 0) {
      if (await diskSpace(opts.cfg).check() === 'blocked') {
        return reply.code(507).send({ error: DISK_MESSAGE });
      }
      // Only merge active jobs charged to the same quota. Completed
      // segments are still reusable across equivalent output profiles.
      const jobKey = `${segPath}|${opts.shareId ?? 'gallery'}`;
      let entry = hlsSegmentJobs.get(jobKey);
      if (!entry || entry.controller.signal.aborted) {
        const expectedRevision = fileRevision(opened.stat);
        const controller = new AbortController();
        const created: HlsJobEntry = {
          controller,
          viewers: new HlsViewers(),
          settled: false,
          promise: Promise.resolve(''),
        };
        created.promise = (async () => {
          let releaseSlot: (() => void) | undefined;
          const tmpPath = path.join(sessionDir, `${segName}.${randomUUID()}.tmp.ts`);
          retainHlsFile(segPath);
          let jobOpened: Awaited<ReturnType<typeof openCheckedReadFile>> | undefined;
          try {
            releaseSlot = await hlsSlots.acquire(controller.signal, opts.shareId);
            controller.signal.throwIfAborted();
            created.viewers.check();
            await fsPromises.mkdir(sessionDir, { recursive: true });
            jobOpened = await openCheckedReadFile(opts.filePath, opts.libraryRoot);
            if (fileRevision(jobOpened.stat) !== expectedRevision) throw new Error('视频文件已变化');
            const input = await acquireHlsSeekableInput(jobOpened, opts.cfg.tmpDir, controller.signal, created.viewers.check);
            try {
              created.viewers.check();
              const hwEncoder = remux ? null : await detectHardwareVideoEncoder(controller.signal);
              const encodeWith = (encoder: HardwareVideoEncoder, useRemux: boolean, useTonemap: boolean, fd = input.fd) =>
                spawnFfmpeg(
                  buildHlsSegmentArgs({
                    inputFile: input.file,
                    outputFile: tmpPath,
                    encoder,
                    quality,
                    startSec,
                    durationSec: segDuration,
                    stripMetadata: opts.stripMetadata,
                    hdrTonemap: useTonemap,
                    remux: useRemux,
                  }),
                  { timeout: 60_000, fd, signal: controller.signal, errorMsg: 'HLS 分片转码失败' },
                );

              const retryWithFallback = async (encoder: HardwareVideoEncoder, useTonemap: boolean) => {
                controller.signal.throwIfAborted();
                await fsPromises.rm(tmpPath, { force: true }).catch(() => debugFallback('videoPipeline.removeSegment'));
                created.viewers.check();
                if (input.fd === undefined) {
                  await encodeWith(encoder, false, useTonemap);
                } else {
                  const fresh = await openCheckedReadFile(opts.filePath, opts.libraryRoot);
                  try {
                    if (fileRevision(fresh.stat) !== expectedRevision) throw new Error('视频文件已变化');
                    created.viewers.check();
                    await encodeWith(encoder, false, useTonemap, fresh.handle.fd);
                  } finally {
                    await fresh.handle.close().catch(() => debugFallback('videoPipeline.closeRetryInput'));
                  }
                }
              };

              if (remux) {
                try {
                  await encodeWith(null, true, false);
                } catch {
                  const fallbackHw = await detectHardwareVideoEncoder(controller.signal);
                  try {
                    await retryWithFallback(fallbackHw, false);
                  } catch {
                    if (!fallbackHw) throw new Error('HLS 分片转码失败');
                    await retryWithFallback(null, false);
                  }
                }
              } else {
                await encodeHlsWithFallback(hwEncoder, hdrTonemap, (encoder, tonemap, retry) =>
                  retry ? retryWithFallback(encoder, tonemap) : encodeWith(encoder, false, tonemap));
              }
            } finally {
              await input.remove();
            }
            created.viewers.check();
            await fsPromises.rename(tmpPath, segPath);
            if (Date.now() - lastHlsPruneAt > 60_000) {
              lastHlsPruneAt = Date.now();
              void pruneCacheDirectory({
                inFlight: hlsPruneInFlight,
                dirPath: hlsRoot,
                recursive: true,
                maxBytes: Math.min(2 * 1024 * 1024 * 1024, Math.max(128 * 1024 * 1024, Math.floor(opts.cfg.lgCacheMaxBytes / 2))),
                fileFilter: (name) => name.endsWith('.ts') && !name.includes('.tmp.'),
                canDelete: (full) => !hlsActiveFiles.has(full),
                canRemoveDir: (dir) => !Array.from(hlsActiveFiles.keys()).some(file => path.dirname(file) === dir),
                targetFraction: 0.75,
              }).catch(() => debugFallback('videoPipeline.pruneSegments'));
            }
            return segPath;
          } catch (err) {
            if (releaseSlot) await fsPromises.rm(tmpPath, { force: true }).catch(() => debugFallback('videoPipeline.removeSegment'));
            throw err;
          } finally {
            await jobOpened?.handle.close().catch(() => debugFallback('videoPipeline.closeSegmentInput'));
            created.settled = true;
            releaseHlsFile(segPath);
            releaseSlot?.();
            if (hlsSegmentJobs.get(jobKey) === created) hlsSegmentJobs.delete(jobKey);
          }
        })();
        hlsSegmentJobs.set(jobKey, created);
        entry = created;
      }

      // Reference-counted subscription: disconnecting one client only aborts FFmpeg
      // when zero active subscribers remain waiting on this segment.
      const viewer = () => opts.checkAccess?.();
      entry.viewers.add(viewer);
      let unsubscribed = false;
      const unsubscribe = () => {
        if (unsubscribed) return;
        unsubscribed = true;
        entry!.viewers.delete(viewer);
        if (!entry!.viewers.size && !entry!.settled) {
          entry!.controller.abort(new Error('请求已关闭'));
        }
      };
      const reqAborted = new Promise<never>((_resolve, reject) => {
        const onClose = () => {
          unsubscribe();
          reject(new Error('请求已关闭'));
        };
        if (req.raw.aborted || reply.raw.destroyed) {
          onClose();
          return;
        }
        reply.raw.once('close', onClose);
        void entry!.promise.finally(() => reply.raw.off('close', onClose)).catch(() => debugFallback('videoPipeline.finishSegment'));
      });
      try {
        await Promise.race([entry.promise, reqAborted]);
      } finally {
        unsubscribe();
      }
    } else if (Date.now() - existing.mtimeMs > 10 * 60_000) {
      const now = new Date();
      fsPromises.utimes(segPath, now, now).catch(() => debugFallback('videoPipeline.touchSegment'));
    }

    await closeOpened();
    opts.checkAccess?.();
    if (req.raw.aborted || reply.raw.destroyed) return reply;

    // A second share can publish a different encoding at the same path.
    // The length and stream must belong to the same open file.
    const segment = await fsPromises.open(segPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = await segment.stat();
      if (!stat.isFile() || stat.size <= 0) throw new Error('HLS 分片文件无效');
      opts.checkAccess?.();
      if (req.raw.aborted || reply.raw.destroyed) return reply;
      reply.code(200)
        .header('Content-Type', 'video/mp2t')
        .header('Content-Length', String(stat.size))
        .header('Cache-Control', 'private, no-store');
      const stream = segment.createReadStream();
      stream.once('close', () => releaseHlsFile(segPath));
      heldSegment = undefined;
      return sendAccessGuardedStream(reply, stream, opts.checkAccess);
    } finally {
      if (heldSegment) await segment.close();
    }
  } finally {
    if (heldSegment) releaseHlsFile(heldSegment);
    await closeOpened();
  }
}
