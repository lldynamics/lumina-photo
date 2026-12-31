import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import ffprobeStatic from 'ffprobe-static';
import { exiftool, safeExifToolPath } from './exifTool.js';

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
  colorTransfer?: string | null;
  pixFmt?: string | null;
  rotation: number;
  creationTime: Date | null;
  gpsLat: number | null;
  gpsLng: number | null;
  contentIdentifier: string | null;
}

export function isHdrColorTransfer(colorTransfer: string | null | undefined): boolean {
  if (!colorTransfer) return false;
  const normalized = colorTransfer.trim().toLowerCase();
  return normalized === 'arib-std-b67' || normalized === 'smpte2084';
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
    colorTransfer: typeof videoStream?.color_transfer === 'string' ? videoStream.color_transfer : null,
    pixFmt: typeof videoStream?.pix_fmt === 'string' ? videoStream.pix_fmt : null,
    rotation,
    creationTime: parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null,
    gpsLat: gps?.lat ?? null,
    gpsLng: gps?.lng ?? null,
    contentIdentifier: typeof rawContentId === 'string' && rawContentId.trim() ? rawContentId.trim() : null,
  };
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

const SDR_TONEMAP_FILTER =
  'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

let tonemapFilterCache: Promise<boolean> | null = null;
export async function detectTonemapFilterAvailable(): Promise<boolean> {
  if (!tonemapFilterCache) {
    tonemapFilterCache = (async () => {
      try {
        const { stdout } = await execFileAsync(FFMPEG_BIN, ['-hide_banner', '-filters'], {
          maxBuffer: 2 * 1024 * 1024,
          timeout: 5000,
          killSignal: 'SIGKILL',
        });
        return /\bzscale\b/.test(stdout) && /\btonemap\b/.test(stdout);
      } catch {
        return false;
      }
    })();
  }
  return tonemapFilterCache;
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
  hdrTonemap?: boolean;
}): string[] {
  const quality = opts.quality ?? 'original';
  const vaapiDevice = opts.vaapiDevice ?? getVaapiDevicePath();
  const maxHeight = quality === '720' ? 720 : quality === '1080' ? 1080 : null;
  const hwBitrate = quality === '720' ? '2.5M' : quality === '1080' ? '4.5M' : '6M';
  const swCrf = quality === '720' ? '25' : quality === '1080' ? '24' : '23';
  // Scale by short edge so landscape caps height (min(H,ih)) and portrait caps width (min(H,iw)) without squashing to 406x720.
  const scaleFilter = maxHeight
    ? `scale='if(gte(iw,ih),-2,min(${maxHeight},iw))':'if(gte(iw,ih),min(${maxHeight},ih),-2)',pad=ceil(iw/2)*2:ceil(ih/2)*2`
    : 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
  const baseFilter = opts.hdrTonemap ? `${SDR_TONEMAP_FILTER},${scaleFilter}` : scaleFilter;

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

// ============================================================================
// On-Demand Authenticated HLS Transcoding (.m3u8 + MPEG-TS Segments)
// ============================================================================

export const HLS_SEGMENT_SECONDS = 4;
export const HLS_SEGMENT_FILENAME_RE = /^seg-(\d{5})\.ts$/;

// The index in every segment URL is five digits. Bound the allocation
// before constructing any playlist lines, including caller-provided URLs.
export function hlsSegmentCount(durationSec: number, segmentSec = HLS_SEGMENT_SECONDS): number {
  const count = Math.ceil(durationSec / segmentSec);
  if (!Number.isFinite(durationSec) || !Number.isFinite(segmentSec) || segmentSec <= 0 ||
      !Number.isSafeInteger(count) || count < 1 || count > 100_000) {
    throw Object.assign(new Error('视频时长无效或超出 HLS 分片上限'), { statusCode: 422 });
  }
  return count;
}

export function buildHlsMasterPlaylist(opts: {
  width?: number;
  height?: number;
  formatVariantUri?: (quality: VideoTranscodeQuality) => string;
}): string {
  const w = opts.width && opts.width > 0 ? opts.width : 1920;
  const h = opts.height && opts.height > 0 ? opts.height : 1080;
  const landscape = w >= h;
  const shortSide = Math.min(w, h);
  const aspect = w / Math.max(1, h);

  const scaledResolution = (maxShort: number): string => {
    if (shortSide <= maxShort) return `${Math.max(2, Math.round(w / 2) * 2)}x${Math.max(2, Math.round(h / 2) * 2)}`;
    if (landscape) {
      const outH = Math.max(2, Math.round(maxShort / 2) * 2);
      const outW = Math.max(2, Math.round((outH * aspect) / 2) * 2);
      return `${outW}x${outH}`;
    }
    const outW = Math.max(2, Math.round(maxShort / 2) * 2);
    const outH = Math.max(2, Math.round((outW / Math.max(0.01, aspect)) / 2) * 2);
    return `${outW}x${outH}`;
  };

  const variants: Array<{ quality: VideoTranscodeQuality; bandwidth: number; resolution: string }> = [];
  if (shortSide > 720) {
    variants.push({ quality: '1080', bandwidth: 4_800_000, resolution: scaledResolution(1080) });
  }
  variants.push({ quality: '720', bandwidth: 2_700_000, resolution: scaledResolution(720) });

  const lines: string[] = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const v of variants) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${v.bandwidth},RESOLUTION=${v.resolution},CODECS="avc1.640028,mp4a.40.2"`);
    lines.push(opts.formatVariantUri ? opts.formatVariantUri(v.quality) : `index.m3u8?quality=${v.quality}`);
  }
  return lines.join('\n') + '\n';
}

export function buildHlsPlaylist(
  durationSec: number,
  segmentSec = HLS_SEGMENT_SECONDS,
  quality: VideoTranscodeQuality = '1080',
  formatSegmentUri?: (segmentName: string, quality: VideoTranscodeQuality) => string,
): string {
  const segLen = Number.isFinite(segmentSec) ? Math.max(2, Math.min(10, Math.round(segmentSec))) : NaN;
  const count = hlsSegmentCount(durationSec, segLen);
  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${segLen}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];
  for (let i = 0; i < count; i++) {
    const start = i * segLen;
    const dur = Math.min(segLen, Math.max(0.1, durationSec - start));
    const name = `seg-${String(i).padStart(5, '0')}.ts`;
    lines.push(`#EXTINF:${dur.toFixed(3)},`);
    lines.push(formatSegmentUri ? formatSegmentUri(name, quality) : `${name}?quality=${quality}`);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

export function canRemuxHlsStream(
  quality: VideoTranscodeQuality,
  videoCodec: string | null | undefined,
  audioCodec: string | null | undefined,
  hdrTonemap: boolean,
): boolean {
  if (quality !== 'original' || hdrTonemap) return false;
  const v = (videoCodec ?? '').trim().toLowerCase();
  const a = (audioCodec ?? '').trim().toLowerCase();
  return v === 'h264' && (a === '' || a === 'aac');
}

export function buildHlsSegmentArgs(opts: {
  inputFile: string;
  outputFile: string;
  encoder: HardwareVideoEncoder;
  quality?: VideoTranscodeQuality;
  startSec: number;
  durationSec: number;
  vaapiDevice?: string;
  stripMetadata?: boolean;
  hdrTonemap?: boolean;
  remux?: boolean;
}): string[] {
  const quality = opts.quality ?? '1080';
  const vaapiDevice = opts.vaapiDevice ?? getVaapiDevicePath();
  const maxHeight = quality === '720' ? 720 : quality === '1080' ? 1080 : null;
  const hwBitrate = quality === '720' ? '2.5M' : quality === '1080' ? '4.5M' : '6M';
  const swCrf = quality === '720' ? '25' : quality === '1080' ? '24' : '23';
  const scaleFilter = maxHeight
    ? `scale='if(gte(iw,ih),-2,min(${maxHeight},iw))':'if(gte(iw,ih),min(${maxHeight},ih),-2)',pad=ceil(iw/2)*2:ceil(ih/2)*2`
    : 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
  const baseFilter = opts.hdrTonemap ? `${SDR_TONEMAP_FILTER},${scaleFilter}` : scaleFilter;

  const prefix: string[] = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
  // Copying H.264 preserves in-band SEI even when container metadata is dropped.
  const remux = opts.remux && !opts.stripMetadata;
  if (!remux && opts.encoder === 'vaapi') {
    prefix.push('-vaapi_device', vaapiDevice);
  }
  if (Number.isFinite(opts.startSec) && opts.startSec > 0) {
    prefix.push('-ss', opts.startSec.toFixed(3));
  }

  const metadataArgs = opts.stripMetadata
    ? ['-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1']
    : [];
  const duration = Math.max(0.1, opts.durationSec);
  const tsOffset = Math.max(0, opts.startSec);

  if (remux) {
    return [
      ...prefix,
      ...mediaInputArgs(opts.inputFile),
      '-t', duration.toFixed(3),
      '-map', '0:V:0', '-map', '0:a:0?',
      ...metadataArgs,
      '-c:v', 'copy',
      '-bsf:v', 'h264_mp4toannexb',
      '-c:a', 'copy',
      '-output_ts_offset', tsOffset.toFixed(3),
      '-mpegts_flags', '+initial_discontinuity',
      '-f', 'mpegts',
      opts.outputFile,
    ];
  }

  let vf = baseFilter;
  let videoArgs: string[];
  if (opts.encoder === 'videotoolbox') {
    videoArgs = ['-c:v', 'h264_videotoolbox', '-b:v', hwBitrate, '-pix_fmt', 'yuv420p'];
  } else if (opts.encoder === 'vaapi') {
    vf = `${baseFilter},format=nv12,hwupload`;
    videoArgs = ['-c:v', 'h264_vaapi', '-b:v', hwBitrate];
  } else if (opts.encoder === 'qsv') {
    vf = `${baseFilter},format=nv12`;
    videoArgs = ['-c:v', 'h264_qsv', '-b:v', hwBitrate];
  } else if (opts.encoder === 'nvenc') {
    videoArgs = ['-c:v', 'h264_nvenc', '-preset', 'p4', '-b:v', hwBitrate, '-pix_fmt', 'yuv420p'];
  } else {
    videoArgs = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', swCrf, '-pix_fmt', 'yuv420p'];
  }

  return [
    ...prefix,
    ...mediaInputArgs(opts.inputFile),
    '-t', duration.toFixed(3),
    '-map', '0:V:0', '-map', '0:a:0?',
    ...metadataArgs,
    '-vf', vf,
    ...videoArgs,
    '-force_key_frames', 'expr:gte(t,0)',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-output_ts_offset', tsOffset.toFixed(3),
    '-mpegts_flags', '+initial_discontinuity',
    '-f', 'mpegts',
    opts.outputFile,
  ];
}
