import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import type { FastifyReply, FastifyRequest } from 'fastify';
import ffprobeStatic from 'ffprobe-static';
import { diskSpace, DISK_MESSAGE, DISK_RESERVE } from '../services/diskSpace.js';
import type { AppConfig } from '../config.js';
import { exiftool, safeExifToolPath } from './exifTool.js';
import { fileRevision } from './hash.js';
import { openCheckedReadFile } from './osTrash.js';

const execFileAsync = promisify(execFile);

function resolveBinary(envVar: string | undefined, candidates: Array<string | null | undefined>, fallbackCmd: string): string {
  if (envVar && fs.existsSync(envVar)) return envVar;
  return candidates.find((c): c is string => Boolean(c && fs.existsSync(c))) ?? fallbackCmd;
}

// Some architectures have no ffmpeg-static build. Keep system FFmpeg usable there.
const require = createRequire(import.meta.url);
let ffmpegStaticPath: string | null = null;
try { ffmpegStaticPath = require('ffmpeg-static'); }
catch (error) { if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error; }

const ffprobeStaticPath = (ffprobeStatic as { path?: string })?.path ?? null;
const appleSilicon = process.platform === 'darwin' && process.arch === 'arm64';
let macProbe: string | undefined;
if (appleSilicon) {
  try { macProbe = require.resolve('@ffprobe-installer/darwin-arm64/ffprobe'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error; }
}

export function selectFfprobe(candidates: Array<string | null | undefined>): string | null {
  for (const binary of new Set(candidates)) {
    if (!binary || (path.isAbsolute(binary) && !fs.existsSync(binary))) continue;
    // Some distributions put Intel executables in darwin/arm64. Check the
    // actual native slice and version before accepting the path, even on
    // machines where translation would otherwise hide a packaging error.
    const result = spawnSync(appleSilicon ? '/usr/bin/arch' : binary,
      appleSilicon ? ['-arm64', binary, '-version'] : ['-version'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true, killSignal: 'SIGKILL' });
    if (result.status === 0 && /^ffprobe version\s/.test(result.stdout)) return binary;
  }
  return null;
}

export const FFMPEG_BIN = resolveBinary(
  process.env.FFMPEG_PATH,
  [ffmpegStaticPath, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'],
  'ffmpeg',
);

export const FFPROBE_BIN = selectFfprobe([
  process.env.FFPROBE_PATH, macProbe, ffprobeStaticPath,
  '/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe', '/usr/bin/ffprobe',
  'ffprobe',
]);

// Every untrusted input is a single local file, including descriptor paths.
export function mediaInputArgs(file: string, heic = false): string[] {
  const mov = 'mov,mp4,m4a,3gp,3g2,mj2';
  // MOV external references default to disabled. Passing that demuxer-specific
  // option to other formats makes FFmpeg reject valid MKV, AVI and TS files.
  return [
    '-protocol_whitelist', 'file',
    '-format_whitelist', heic ? mov : mov + ',matroska,webm,avi,mpegts',
    '-i', file,
  ];
}

export interface VideoProbeInfo {
  width: number;
  height: number;
  durationMs: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  rotation: number;
  creationTime: Date | null;
  gpsLat: number | null;
  gpsLng: number | null;
  contentIdentifier: string | null;
}

type VideoAccess = { libraryRoot?: string; checkAccess?: () => void; tmpDir?: string };

export interface CachePruneOptions {
  inFlight: Map<string, Promise<void>>;
  dirPath: string;
  maxBytes: number;
  recursive?: boolean;
  fileFilter: (name: string) => boolean;
  canDelete?: (filePath: string) => boolean;
  targetFraction: number;
  minAgeMs?: number;
  walkConcurrency?: number;
  statConcurrency?: number;
}

export async function pruneCacheDirectory(opts: CachePruneOptions): Promise<void> {
  const dirKey = path.resolve(opts.dirPath);
  const existing = opts.inFlight.get(dirKey);
  if (existing) return existing;

  const walkConcurrency = opts.walkConcurrency ?? 8;
  const statConcurrency = opts.statConcurrency ?? 32;
  const task = (async () => {
    const candidates: string[] = [];
    const queue = [dirKey];
    for (let head = 0; head < queue.length; ) {
      const batch = queue.slice(head, head + walkConcurrency);
      head += batch.length;
      const listings = await Promise.all(batch.map((dir) => fsPromises.readdir(dir, { withFileTypes: true }).catch(() => [])));
      for (let i = 0; i < batch.length; i++) {
        for (const ent of listings[i]) {
          if (ent.isSymbolicLink()) continue;
          const full = path.join(batch[i], ent.name);
          if (ent.isDirectory()) {
            if (opts.recursive) queue.push(full);
          } else if (ent.isFile() && opts.fileFilter(ent.name)) {
            candidates.push(full);
          }
        }
      }
    }

    const files: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    for (let head = 0; head < candidates.length; head += statConcurrency) {
      const batch = candidates.slice(head, head + statConcurrency);
      const stats = await Promise.all(batch.map((p) => fsPromises.stat(p).catch(() => null)));
      for (let i = 0; i < batch.length; i++) {
        const st = stats[i];
        if (st && st.isFile()) {
          totalBytes += st.size;
          files.push({ filePath: batch[i], size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    }

    const now = Date.now();
    if (totalBytes <= opts.maxBytes && (!opts.minAgeMs || files.every((f) => now - f.mtimeMs < opts.minAgeMs!))) return;

    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const targetBytes = Math.floor(opts.maxBytes * opts.targetFraction);
    const toRemove: string[] = [];
    for (const f of files) {
      if (opts.canDelete && !opts.canDelete(f.filePath)) continue;
      if (totalBytes <= targetBytes && (!opts.minAgeMs || now - f.mtimeMs < opts.minAgeMs)) break;
      toRemove.push(f.filePath);
      totalBytes -= f.size;
    }

    for (let head = 0; head < toRemove.length; head += statConcurrency) {
      await Promise.all(toRemove.slice(head, head + statConcurrency).map((p) => fsPromises.rm(p, { force: true }).catch(() => {})));
    }
  })().finally(() => {
    if (opts.inFlight.get(dirKey) === task) opts.inFlight.delete(dirKey);
  });

  opts.inFlight.set(dirKey, task);
  return task;
}

function parseIso6709(val: unknown): { lat: number; lng: number } | null {
  if (typeof val !== 'string') return null;
  const m = val.match(/^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

let probeExecutableAvailable = true;

async function probeWithExifTool(filePath: string): Promise<VideoProbeInfo> {
  const tags = (await exiftool.readRaw(safeExifToolPath(filePath), ['-n'])) as Record<string, unknown>;
  const duration = Number(tags.Duration);
  const rotation = Number(tags.Rotation) || 0;
  const w = Number(tags.ImageWidth) || 0;
  const h = Number(tags.ImageHeight) || 0;
  const codec = String(tags.CompressorID ?? '');
  return {
    width: Math.abs(rotation) % 180 === 90 ? h : w,
    height: Math.abs(rotation) % 180 === 90 ? w : h,
    durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : null,
    videoCodec: ({ avc1: 'h264', hvc1: 'hevc', hev1: 'hevc' } as Record<string, string>)[codec] ?? (codec || null),
    audioCodec: tags.AudioFormat ? String(tags.AudioFormat) : null,
    rotation,
    creationTime: null,
    gpsLat: typeof tags.GPSLatitude === 'number' ? tags.GPSLatitude : null,
    gpsLng: typeof tags.GPSLongitude === 'number' ? tags.GPSLongitude : null,
    contentIdentifier: tags.ContentIdentifier || tags.MediaGroupUUID ? String(tags.ContentIdentifier ?? tags.MediaGroupUUID) : null,
  };
}

export async function probeVideo(filePath: string): Promise<VideoProbeInfo> {
  if (!FFPROBE_BIN || !probeExecutableAvailable) return probeWithExifTool(filePath);
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      FFPROBE_BIN,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', ...mediaInputArgs(filePath)],
      { maxBuffer: 4 * 1024 * 1024, timeout: 15000 },
    ));
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (!err.syscall?.startsWith('spawn')) throw error;
    if (err.code === 'ENOENT' || err.code === 'EACCES' || err.errno === -86) {
      probeExecutableAvailable = false;
      toolsDiagCache = null;
    }
    return probeWithExifTool(filePath);
  }

  const parsed = JSON.parse(stdout) as {
    streams?: Array<Record<string, unknown>>;
    format?: { duration?: string; tags?: Record<string, unknown> };
  };
  const streams = parsed.streams ?? [];
  const videoStream =
    streams.find((s) => s.codec_type === 'video' && (s.disposition as Record<string, unknown> | undefined)?.attached_pic !== 1) ??
    streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const formatTags = parsed.format?.tags ?? {};
  const videoTags = (videoStream?.tags as Record<string, unknown> | undefined) ?? {};

  let width = Number(videoStream?.width ?? 0) || 0;
  let height = Number(videoStream?.height ?? 0) || 0;
  // Older probes can emit both an inverse legacy rotate tag and the
  // display matrix used by the decoder. Match the rendered poster.
  const matrix = Array.isArray(videoStream?.side_data_list)
    ? (videoStream.side_data_list as Array<Record<string, unknown>>).find(d => Number.isFinite(Number(d.rotation)))
    : undefined;
  const degrees = Number(matrix?.rotation ?? videoTags.rotate ?? 0);
  const rotation = Number.isFinite(degrees) ? degrees : 0;
  if (Math.abs(rotation) % 180 === 90 && width > 0 && height > 0) [width, height] = [height, width];

  const durationSec = Number(videoStream?.duration ?? parsed.format?.duration ?? NaN);
  // Prefer Apple QuickTime creationdate (which preserves local timezone offset) before UTC creation_time.
  const rawDate = formatTags['com.apple.quicktime.creationdate'] ?? formatTags.creation_time ?? videoTags.creation_time;
  const parsedDate = typeof rawDate === 'string' ? new Date(rawDate) : null;
  const gps = parseIso6709(formatTags['com.apple.quicktime.location.ISO6709']);
  const rawContentId = formatTags['com.apple.quicktime.content.identifier'];

  return {
    width,
    height,
    durationMs: Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : null,
    videoCodec: typeof videoStream?.codec_name === 'string' ? videoStream.codec_name : null,
    audioCodec: typeof audioStream?.codec_name === 'string' ? audioStream.codec_name : null,
    rotation,
    creationTime: parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null,
    gpsLat: gps?.lat ?? null,
    gpsLng: gps?.lng ?? null,
    contentIdentifier: typeof rawContentId === 'string' && rawContentId.trim() ? rawContentId.trim() : null,
  };
}

const activeFfmpegChildren = new Set<ReturnType<typeof spawn>>();

function trackFfmpegChild(child: ReturnType<typeof spawn>): ReturnType<typeof spawn> {
  activeFfmpegChildren.add(child);
  const untrack = () => { activeFfmpegChildren.delete(child); };
  child.once('close', untrack);
  child.once('error', untrack);
  return child;
}

export function killActiveVideoProcesses(): void {
  for (const child of Array.from(activeFfmpegChildren)) {
    try {
      if (!child.killed) child.kill('SIGKILL');
    } catch { /* ignore */ }
    activeFfmpegChildren.delete(child);
  }
}

export function sendAccessGuardedStream(reply: FastifyReply, stream: fs.ReadStream, checkAccess?: () => void) {
  const guarded = createAccessGuardTransform(checkAccess);
  const cancel = () => guarded.destroy();
  reply.raw.once('close', cancel);
  guarded.once('close', () => reply.raw.off('close', cancel));
  void pipeline(stream, guarded).catch(error => guarded.destroy(error));
  if (reply.raw.destroyed || reply.raw.closed) {
    cancel();
    return reply;
  }
  return reply.send(guarded);
}

function createAccessGuardTransform(checkAccess?: () => void, onError?: () => void, onChunk?: () => void): Transform {
  let lastCheck = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        onChunk?.();
        const now = Date.now();
        if (now - lastCheck >= 250) {
          checkAccess?.();
          lastCheck = now;
        }
        callback(null, chunk);
      } catch (error) {
        onError?.();
        callback(error as Error);
      }
    },
  });
}

export async function spawnFfmpeg(
  args: string[],
  opts: { timeout: number; fd?: number; signal?: AbortSignal; errorMsg: string },
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = trackFfmpegChild(spawn(FFMPEG_BIN, args, {
      stdio: opts.fd === undefined ? ['ignore', 'ignore', 'ignore'] : ['ignore', 'ignore', 'ignore', opts.fd],
      timeout: opts.timeout,
      signal: opts.signal,
      killSignal: 'SIGKILL',
    }));
    let failure: Error | undefined;
    child.once('error', (error) => { failure = error; });
    child.once('close', (code) => {
      if (failure || code !== 0) reject(failure ?? new Error(opts.errorMsg));
      else resolve();
    });
  });
}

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
  } catch { /* Retry frame zero with a fresh checked descriptor. */ }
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
  return privateVideoReaders.has(file) || privateVideoJobs.has(file);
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
      }).catch(() => {});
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
  if (privateVideoJobs.size >= 2) throw Object.assign(new Error('正在准备其他视频，请稍后重试'), { statusCode: 503 });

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
            await fsPromises.rm(temp, { force: true }).catch(() => {});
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
    const now = new Date();
    fsPromises.utimes(outPath, now, now).catch(() => {});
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
        }).catch(() => {});
      }
      return outPath;
    } catch (err) {
      await fsPromises.rm(tmpOut, { force: true }).catch(() => {});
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

export type VideoTranscodeQuality = 'original' | '1080' | '720';
export type HardwareVideoEncoder = 'videotoolbox' | 'vaapi' | 'qsv' | 'nvenc' | null;

export function parseVideoTranscodeQuality(raw: unknown): VideoTranscodeQuality {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (val === '720' || val === '720p') return '720';
  if (val === '1080' || val === '1080p') return '1080';
  return 'original';
}

export function getVaapiDevicePath(): string {
  const raw = process.env.LUMINA_VAAPI_DEVICE?.trim();
  return raw || '/dev/dri/renderD128';
}

export function buildVideoTranscodeArgs(opts: {
  inputFile: string;
  outputFile: string;
  mode: 'stream' | 'file';
  encoder: HardwareVideoEncoder;
  quality?: VideoTranscodeQuality;
  startSec?: number;
  vaapiDevice?: string;
  stripMetadata?: boolean;
}): string[] {
  const quality = opts.quality ?? 'original';
  const vaapiDevice = opts.vaapiDevice ?? getVaapiDevicePath();
  const maxHeight = quality === '720' ? 720 : quality === '1080' ? 1080 : null;
  const hwBitrate = quality === '720' ? '2.5M' : quality === '1080' ? '4.5M' : '6M';
  const swCrf = quality === '720' ? '25' : quality === '1080' ? '24' : '23';
  // Scale by short edge so landscape caps height (min(H,ih)) and portrait caps width (min(H,iw)) without squashing to 406x720.
  const baseFilter = maxHeight
    ? `scale='if(gte(iw,ih),-2,min(${maxHeight},iw))':'if(gte(iw,ih),min(${maxHeight},ih),-2)',pad=ceil(iw/2)*2:ceil(ih/2)*2`
    : 'pad=ceil(iw/2)*2:ceil(ih/2)*2';

  const prefix: string[] = opts.mode === 'stream'
    ? ['-hide_banner', '-loglevel', 'error']
    : ['-nostdin', '-v', 'error'];
  if (opts.encoder === 'vaapi') {
    prefix.push('-vaapi_device', vaapiDevice);
  }
  if (typeof opts.startSec === 'number' && Number.isFinite(opts.startSec) && opts.startSec > 0) {
    prefix.push('-ss', opts.startSec.toFixed(2));
  }

  let vf = baseFilter;
  let videoArgs: string[];
  if (opts.encoder === 'videotoolbox') {
    videoArgs = opts.mode === 'file'
      ? ['-c:v', 'h264_videotoolbox', '-q:v', '62', '-pix_fmt', 'yuv420p']
      : ['-c:v', 'h264_videotoolbox', '-b:v', hwBitrate, '-pix_fmt', 'yuv420p'];
  } else if (opts.encoder === 'vaapi') {
    vf = `${baseFilter},format=nv12,hwupload`;
    videoArgs = ['-c:v', 'h264_vaapi', '-b:v', hwBitrate];
  } else if (opts.encoder === 'qsv') {
    vf = `${baseFilter},format=nv12`;
    videoArgs = ['-c:v', 'h264_qsv', '-b:v', hwBitrate];
  } else if (opts.encoder === 'nvenc') {
    videoArgs = ['-c:v', 'h264_nvenc', '-preset', 'p4', '-b:v', hwBitrate, '-pix_fmt', 'yuv420p'];
  } else {
    videoArgs = opts.mode === 'file'
      ? ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p']
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', swCrf, '-pix_fmt', 'yuv420p'];
  }

  const metadataArgs = opts.mode === 'file' || opts.stripMetadata
    ? ['-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1']
    : [];
  const audioArgs = opts.mode === 'stream' ? ['-c:a', 'aac', '-b:a', '128k'] : ['-c:a', 'aac'];
  const muxArgs = opts.mode === 'stream'
    ? ['-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', opts.outputFile]
    : ['-movflags', '+faststart', opts.outputFile];

  return [
    ...prefix,
    ...mediaInputArgs(opts.inputFile),
    '-map', '0:V:0', '-map', '0:a:0?',
    ...metadataArgs,
    '-vf', vf,
    ...videoArgs,
    ...audioArgs,
    ...muxArgs,
  ];
}

let hwEncoderCache: { key: string; promise: Promise<HardwareVideoEncoder> } | null = null;

async function probeSingleHardwareEncoder(encoder: Exclude<HardwareVideoEncoder, null>, vaapiDevice: string): Promise<boolean> {
  const probeArgs = encoder === 'vaapi'
    ? ['-loglevel', 'error', '-vaapi_device', vaapiDevice, '-f', 'lavfi', '-i', 'color=s=160x120:r=1', '-frames:v', '1', '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-f', 'null', '-']
    : encoder === 'qsv'
      ? ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=160x120:r=1', '-frames:v', '1', '-vf', 'format=nv12', '-c:v', 'h264_qsv', '-f', 'null', '-']
      : encoder === 'nvenc'
        ? ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=160x120:r=1', '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-']
        : ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=s=160x120:r=1', '-frames:v', '1', '-c:v', 'h264_videotoolbox', '-f', 'null', '-'];
  try {
    await execFileAsync(FFMPEG_BIN, probeArgs, { timeout: 5000, killSignal: 'SIGKILL' });
    return true;
  } catch {
    return false;
  }
}

export async function detectHardwareVideoEncoder(signal?: AbortSignal): Promise<HardwareVideoEncoder> {
  signal?.throwIfAborted();
  const requested = (process.env.LUMINA_VIDEO_HWACCEL?.trim().toLowerCase() || 'auto');
  if (requested === 'none' || requested === 'off' || requested === 'software' || requested === '0') {
    return null;
  }
  const vaapiDevice = getVaapiDevicePath();
  const cacheKey = `${process.platform}:${requested}:${vaapiDevice}`;
  if (!hwEncoderCache || hwEncoderCache.key !== cacheKey) {
    const promise = (async (): Promise<HardwareVideoEncoder> => {
      const candidates: Array<Exclude<HardwareVideoEncoder, null>> = [];
      if (requested === 'videotoolbox' || requested === 'vaapi' || requested === 'qsv' || requested === 'nvenc') {
        candidates.push(requested);
      } else if (process.platform === 'darwin') {
        candidates.push('videotoolbox');
      } else if (process.platform === 'linux') {
        if (fs.existsSync(vaapiDevice)) {
          candidates.push('vaapi', 'qsv');
        }
        if (fs.existsSync('/dev/nvidia0')) {
          candidates.push('nvenc');
        }
      }
      for (const candidate of candidates) {
        if (candidate === 'vaapi' && !fs.existsSync(vaapiDevice)) continue;
        if (await probeSingleHardwareEncoder(candidate, vaapiDevice)) return candidate;
      }
      return null;
    })();
    hwEncoderCache = { key: cacheKey, promise };
  }
  const pending = hwEncoderCache.promise;
  if (!signal) return pending;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('请求已关闭'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export interface MediaToolsDiagnostics {
  ffmpeg: boolean;
  ffprobe: boolean;
  heifConvert: boolean;
  dcrawEmu: boolean;
  sips: boolean;
  hwEncoder: HardwareVideoEncoder;
  vaapiDeviceAvailable: boolean;
}

let toolsDiagCache: { at: number; value: MediaToolsDiagnostics } | null = null;

async function checkBinaryRunnable(bin: string, args: string[], allowNonZeroExit = false): Promise<boolean> {
  try {
    await execFileAsync(bin, args, { timeout: 3000 });
    return true;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { code?: string | number; killed?: boolean; signal?: string | null };
    if (!allowNonZeroExit || e.killed || e.signal || e.syscall?.startsWith('spawn')) return false;
    // Tools like dcraw_emu -h execute cleanly but exit with a numeric non-zero status code.
    return typeof e.code === 'number';
  }
}

export async function probeMediaTools(force = false): Promise<MediaToolsDiagnostics> {
  if (!force && toolsDiagCache && Date.now() - toolsDiagCache.at < 60_000) {
    return toolsDiagCache.value;
  }
  const vaapiDevice = getVaapiDevicePath();
  const [ffmpeg, ffprobe, heifConvert, dcrawEmu, sips, hwEncoder] = await Promise.all([
    checkBinaryRunnable(FFMPEG_BIN, ['-version'], false),
    FFPROBE_BIN ? checkBinaryRunnable(FFPROBE_BIN, ['-version'], false) : Promise.resolve(false),
    process.platform === 'linux' ? checkBinaryRunnable('heif-convert', ['--version'], true) : Promise.resolve(false),
    process.platform === 'linux' ? checkBinaryRunnable('dcraw_emu', ['-h'], true) : Promise.resolve(false),
    process.platform === 'darwin' ? Promise.resolve(fs.existsSync('/usr/bin/sips')) : Promise.resolve(false),
    detectHardwareVideoEncoder().catch(() => null),
  ]);
  probeExecutableAvailable = ffprobe;
  const value: MediaToolsDiagnostics = {
    ffmpeg,
    ffprobe,
    heifConvert,
    dcrawEmu,
    sips,
    hwEncoder,
    vaapiDeviceAvailable: process.platform === 'linux' && fs.existsSync(vaapiDevice),
  };
  toolsDiagCache = { at: Date.now(), value };
  return value;
}

const MAX_ACTIVE_TRANSCODES = 2;
const TRANSCODE_STALL_TIMEOUT_MS = 60_000;
let activeTranscodes = 0;

export async function streamTranscodedVideo(
  req: FastifyRequest,
  reply: FastifyReply,
  filePath: string,
  startSec?: number,
  access: VideoAccess & { quality?: VideoTranscodeQuality; stripMetadata?: boolean } = {},
): Promise<FastifyReply> {
  if (activeTranscodes >= MAX_ACTIVE_TRANSCODES) {
    return reply.code(503).send({ error: '当前正在转码的视频流已达上限，请稍后重试' });
  }
  activeTranscodes++;
  let released = false;
  const releaseSlot = () => {
    if (!released) {
      released = true;
      activeTranscodes = Math.max(0, activeTranscodes - 1);
    }
  };

  let opened: Awaited<ReturnType<typeof openCheckedReadFile>> | undefined;
  let input: Awaited<ReturnType<typeof seekableVideoInput>> | undefined;
  const releaseInput = async () => {
    try { await opened?.handle.close(); } finally { await input?.remove(); }
  };
  const preparation = new AbortController();
  const cancelPreparation = () => preparation.abort();
  reply.raw.once('close', cancelPreparation);
  let hwEncoder: HardwareVideoEncoder;
  try {
    if (req.raw.aborted || reply.raw.destroyed) throw new Error('请求已关闭');
    access.checkAccess?.();
    opened = await openCheckedReadFile(filePath, access.libraryRoot);
    hwEncoder = await detectHardwareVideoEncoder(preparation.signal);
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
  const startFfmpegAttempt = (encoder: HardwareVideoEncoder) =>
    new Promise<{ proc: ReturnType<typeof spawn>; firstChunk: Buffer }>((resolve, reject) => {
      const args = buildVideoTranscodeArgs({
        inputFile: resolvedInput.file,
        outputFile: 'pipe:1',
        mode: 'stream',
        encoder,
        quality: access.quality ?? 'original',
        startSec,
        stripMetadata: access.stripMetadata,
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
        try { if (!child.killed) child.kill('SIGKILL'); } catch { /* ignore */ }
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
      ({ proc, firstChunk } = await startFfmpegAttempt(hwEncoder));
    } catch (hwErr) {
      if (hwEncoder === null || req.raw.aborted || reply.raw.destroyed) throw hwErr;
      console.warn(`[video] Hardware transcode (${hwEncoder}) failed early, retrying with libx264:`, (hwErr as Error).message);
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
      ({ proc, firstChunk } = await startFfmpegAttempt(null));
    }
  } catch (err) {
    releaseSlot();
    await releaseInput();
    if (req.raw.aborted || reply.raw.destroyed) return reply;
    throw err;
  }

  let stallTimer: NodeJS.Timeout | null = null;
  const clearStallTimer = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  let finalized = false;
  const cleanup = () => {
    clearStallTimer();
    try { proc.stdout?.destroy(); } catch { /* ignore */ }
    try { proc.stderr?.destroy(); } catch { /* ignore */ }
    try { if (!proc.killed) proc.kill('SIGKILL'); } catch { /* ignore */ }
  };
  const resetStallTimer = () => {
    clearStallTimer();
    stallTimer = setTimeout(() => {
      if (reply.raw.writableNeedDrain || guarded.writableNeedDrain || proc.stdout?.isPaused()) {
        resetStallTimer();
        return;
      }
      cleanup();
      guarded.destroy();
    }, TRANSCODE_STALL_TIMEOUT_MS);
    stallTimer.unref();
  };

  const guarded = createAccessGuardTransform(access.checkAccess, cleanup, resetStallTimer);
  const finalize = () => {
    if (finalized) return;
    finalized = true;
    clearStallTimer();
    releaseSlot();
    reply.raw.off('close', cleanup);
    guarded.off('close', cleanup);
    void releaseInput().catch(() => {});
  };
  reply.raw.once('close', cleanup);
  guarded.once('close', cleanup);
  proc.once('exit', finalize);
  proc.once('close', finalize);
  proc.once('error', (error) => {
    clearStallTimer();
    guarded.destroy(error);
  });

  if (req.raw.aborted || reply.raw.destroyed) {
    cleanup();
    guarded.destroy();
    return reply;
  }
  resetStallTimer();
  guarded.write(firstChunk);
  proc.stdout!.pipe(guarded);
  proc.stdout!.resume();

  return reply.code(200).header('Content-Type', 'video/mp4').header('Cache-Control', 'no-store').send(guarded);
}
