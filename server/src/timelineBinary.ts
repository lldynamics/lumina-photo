import type {
  ThumbBatchEntryMeta,
  ThumbBatchHeader,
  TimelineSkeletonData,
  TimelineSkeletonHeader,
} from './types.js';

export const TIMELINE_MIN_ASPECT_RATIO = 0.45;
export const TIMELINE_MAX_ASPECT_RATIO = 2.8;
export const TIMELINE_DEFAULT_ASPECT_RATIO = 4 / 3;
export const TIMELINE_ASPECT_SCALE = 1000;
export const SKELETON_MAX_ITEMS = 300_000;

// ASCII 'LMS1' and 'LMT1' in little-endian uint32
const SKELETON_MAGIC = 0x31534d4c;
const THUMB_BATCH_MAGIC = 0x31544d4c;

const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function clampAspectRatio(width: number, height: number): number {
  if (width > 0 && height > 0) {
    const ar = width / height;
    if (Number.isFinite(ar) && ar > 0) {
      return Math.min(TIMELINE_MAX_ASPECT_RATIO, Math.max(TIMELINE_MIN_ASPECT_RATIO, ar));
    }
  }
  return TIMELINE_DEFAULT_ASPECT_RATIO;
}

export function quantizeAspectRatio(width: number, height: number): number {
  return Math.round(clampAspectRatio(width, height) * TIMELINE_ASPECT_SCALE);
}

export function dequantizeAspectRatio(quantized: number): number {
  if (!Number.isFinite(quantized) || quantized <= 0) {
    return TIMELINE_DEFAULT_ASPECT_RATIO;
  }
  const ar = quantized / TIMELINE_ASPECT_SCALE;
  return Math.min(TIMELINE_MAX_ASPECT_RATIO, Math.max(TIMELINE_MIN_ASPECT_RATIO, ar));
}

// Bitwise alignment would wrap above the signed 32-bit range.
function alignedHeaderEnd(headerBytes: number): number {
  if (headerBytes > 0xffff_ffff) throw new Error('时间线骨架头部长度无效');
  return Math.ceil((8 + headerBytes) / 4) * 4;
}

export function encodeTimelineSkeletonBinary(
  header: TimelineSkeletonHeader,
  ids: Uint32Array,
  ratios: Uint16Array,
): Uint8Array {
  const includeArrays = header.mode === 'full' && !header.locked;
  if (includeArrays && (ids.length !== ratios.length || ids.length !== header.totalCount)) {
    throw new Error('Skeleton binary payload lengths do not match header.totalCount');
  }
  const headerBytes = textEncoder.encode(JSON.stringify(header));
  const alignedPayloadStart = alignedHeaderEnd(headerBytes.byteLength);
  const idsByteLen = includeArrays ? ids.length * 4 : 0;
  const ratiosByteLen = includeArrays ? ratios.length * 2 : 0;
  const totalBytes = alignedPayloadStart + idsByteLen + ratiosByteLen;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, SKELETON_MAGIC, true);
  view.setUint32(4, headerBytes.byteLength, true);
  out.set(headerBytes, 8);

  if (includeArrays) {
    if (IS_LITTLE_ENDIAN) {
      out.set(
        new Uint8Array(ids.buffer, ids.byteOffset, ids.byteLength),
        alignedPayloadStart,
      );
      out.set(
        new Uint8Array(ratios.buffer, ratios.byteOffset, ratios.byteLength),
        alignedPayloadStart + idsByteLen,
      );
    } else {
      let off = alignedPayloadStart;
      for (let i = 0; i < ids.length; i++) {
        view.setUint32(off, ids[i], true);
        off += 4;
      }
      for (let i = 0; i < ratios.length; i++) {
        view.setUint16(off, ratios[i], true);
        off += 2;
      }
    }
  }

  return out;
}

export function decodeTimelineSkeletonBinary(buffer: ArrayBuffer): TimelineSkeletonData {
  if (buffer.byteLength < 8) {
    throw new Error('时间线骨架响应不完整');
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== SKELETON_MAGIC) {
    throw new Error('时间线骨架响应格式无效');
  }
  const headerByteLen = view.getUint32(4, true);
  const headerEnd = 8 + headerByteLen;
  if (headerByteLen === 0 || headerEnd > buffer.byteLength) {
    throw new Error('时间线骨架头部长度无效');
  }
  const header = JSON.parse(
    textDecoder.decode(new Uint8Array(buffer, 8, headerByteLen)),
  ) as TimelineSkeletonHeader;

  if (!header || header.version !== 1 || !Array.isArray(header.buckets)) {
    throw new Error('时间线骨架版本不受支持');
  }

  if ((header.mode !== 'full' && header.mode !== 'fallback') ||
      !Number.isSafeInteger(header.totalCount) || header.totalCount < 0 ||
      (header.mode === 'full' && header.totalCount > SKELETON_MAX_ITEMS) ||
      header.buckets.some(b => !b || !Number.isSafeInteger(b.count) || b.count < 0 || b.count > header.totalCount)) {
    throw new Error('时间线骨架数量或模式无效');
  }

  if (header.mode !== 'full' || header.locked || header.totalCount === 0) {
    return {
      header,
      ids: new Uint32Array(0),
      ratios: new Uint16Array(0),
    };
  }

  const alignedPayloadStart = alignedHeaderEnd(headerByteLen);
  const idsByteLen = header.totalCount * 4;
  const ratiosByteLen = header.totalCount * 2;
  if (alignedPayloadStart + idsByteLen + ratiosByteLen > buffer.byteLength) {
    throw new Error('时间线骨架数据截断');
  }

  let ids: Uint32Array;
  let ratios: Uint16Array;
  if (IS_LITTLE_ENDIAN) {
    ids = new Uint32Array(buffer, alignedPayloadStart, header.totalCount);
    ratios = new Uint16Array(buffer, alignedPayloadStart + idsByteLen, header.totalCount);
  } else {
    ids = new Uint32Array(header.totalCount);
    ratios = new Uint16Array(header.totalCount);
    let off = alignedPayloadStart;
    for (let i = 0; i < header.totalCount; i++) {
      ids[i] = view.getUint32(off, true);
      off += 4;
    }
    for (let i = 0; i < header.totalCount; i++) {
      ratios[i] = view.getUint16(off, true);
      off += 2;
    }
  }

  return { header, ids, ratios };
}

export interface DecodedThumbBatchItem {
  id: number;
  mtimeMs: number;
  status: ThumbBatchEntryMeta['status'];
  bytes: Uint8Array | null;
}

export function encodeThumbBatchBinary(
  items: ThumbBatchEntryMeta[],
  payloads: Uint8Array[],
): Uint8Array {
  const header: ThumbBatchHeader = { version: 1, items };
  const headerBytes = textEncoder.encode(JSON.stringify(header));
  let payloadTotal = 0;
  for (const p of payloads) payloadTotal += p.byteLength;

  const out = new Uint8Array(8 + headerBytes.byteLength + payloadTotal);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, THUMB_BATCH_MAGIC, true);
  view.setUint32(4, headerBytes.byteLength, true);
  out.set(headerBytes, 8);

  let offset = 8 + headerBytes.byteLength;
  for (const p of payloads) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

export function decodeThumbBatchBinary(buffer: ArrayBuffer): DecodedThumbBatchItem[] {
  if (buffer.byteLength < 8) {
    throw new Error('批量缩略图响应不完整');
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== THUMB_BATCH_MAGIC) {
    throw new Error('批量缩略图响应格式无效');
  }
  const headerByteLen = view.getUint32(4, true);
  const headerEnd = 8 + headerByteLen;
  if (headerByteLen === 0 || headerEnd > buffer.byteLength) {
    throw new Error('批量缩略图头部无效');
  }
  const header = JSON.parse(
    textDecoder.decode(new Uint8Array(buffer, 8, headerByteLen)),
  ) as ThumbBatchHeader;
  if (!header || header.version !== 1 || !Array.isArray(header.items)) {
    throw new Error('批量缩略图版本不受支持');
  }

  let offset = headerEnd;
  const decoded: DecodedThumbBatchItem[] = [];
  for (const entry of header.items) {
    if (!entry || !Number.isSafeInteger(entry.id) || entry.id <= 0 || !Number.isFinite(entry.mtimeMs) ||
        !Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0 ||
        !['ok', 'denied', 'pending', 'missing'].includes(entry.status) ||
        (entry.status === 'ok') !== (entry.byteLength > 0)) {
      throw new Error('批量缩略图条目或长度无效');
    }
    if (entry.status === 'ok') {
      if (entry.byteLength > buffer.byteLength - offset) {
        throw new Error('批量缩略图数据截断');
      }
      decoded.push({
        id: entry.id,
        mtimeMs: entry.mtimeMs,
        status: 'ok',
        bytes: new Uint8Array(buffer, offset, entry.byteLength),
      });
      offset += entry.byteLength;
    } else {
      decoded.push({
        id: entry.id,
        mtimeMs: entry.mtimeMs,
        status: entry.status,
        bytes: null,
      });
    }
  }
  if (offset !== buffer.byteLength) throw new Error('批量缩略图数据长度不符');
  return decoded;
}
