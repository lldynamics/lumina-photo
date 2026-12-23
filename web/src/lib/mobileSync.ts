import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { MediaItem } from './types';

export const sections = ['最近项目', '置顶相册', '我的相册', '人物、宠物与地点', 'NAS 与家庭共享', '实用工具', '媒体类型与系统相册'];
export const ratios = ['原比例', '自由', '方形', '横幅', '竖幅'];
export const filters = ['原色', '黑白', '鲜明', '怀旧', '冷调'];
export const initialAdjustments = {
  turn: 0, exposure: 0, crop: 1, x: 0.5, y: 0.5, ratio: '原比例', filter: '原色',
  brightness: 0, contrast: 1, saturation: 1, warmth: 0, vertical: 0, horizontal: 0,
};
export type Adjustments = typeof initialAdjustments & {
  angle?: number; flipH?: boolean; flipV?: boolean; cropHeight?: number;
  shadows?: number; highlights?: number; sharpness?: number; vignette?: number;
};
export interface Layout { order: string; hidden: string; pins: string[] }
export interface Settings {
  layout: Layout;
  wall: { source: 'nas' | 'all' };
  review: { pending: boolean; kept: string[]; ignored: string[] };
  progress: { seconds: number };
  adjust: Adjustments;
}
export type SyncKind = keyof Settings;
export type ItemKind = Exclude<SyncKind, 'layout'>;
export const kindNames = { layout: '相册布局', wall: '浏览位置', review: '挑片记录', progress: '播放进度', adjust: '照片调整' };
export const defaults: Settings = {
  layout: { order: '', hidden: '', pins: [] }, wall: { source: 'nas' },
  progress: { seconds: 0 }, review: { pending: false, kept: [], ignored: [] }, adjust: initialAdjustments,
};
export interface Entry {
  kind: SyncKind;
  item: number;
  revision: number;
  payload: string;
  mtime?: number;
  bytes?: number;
  sourceVersion?: string;
  contentKey?: string;
}
export interface SyncPage { changes: Entry[]; photos: MediaItem[]; readonly: boolean; more: boolean }
export interface Receipt { kind: SyncKind; item: number; revision: number; conflict: boolean }
export interface Replica {
  records: Map<string, Entry>;
  photos: Map<number, MediaItem>;
  readonly: boolean;
}

export const pinDigest = (identity: string) => bytesToHex(sha256(new TextEncoder().encode(identity)));
export const syncKey = (kind: SyncKind, item = 0) => kind === 'wall' ? 'wall' : kind + '.' + item;
export const orderedSections = (order: string) =>
  Array.from(new Set([...order.split('|').filter(Boolean), ...sections]));

export function valueFor<K extends SyncKind>(entry: Entry | undefined, kind: K): Settings[K] {
  if (entry && entry.kind !== kind) throw new Error('同步记录类型不匹配');
  return entry ? { ...defaults[kind], ...JSON.parse(entry.payload) } : defaults[kind];
}

// On iPhone a matching kept group clears pending for this photo, so these
// choices cannot round-trip together. Never silently discard a keeper.
export function reviewConflict(review: Settings['review']) {
  return review.pending && review.kept.length > 0;
}

export function encodeEntry<K extends SyncKind>(kind: K, data: Settings[K], item: MediaItem | null, revision: number): Entry {
  if (kind !== 'layout' && (!item || item.isMissing || !Number.isFinite(item.mtimeMs))) {
    throw new Error('当前文件不可用，请刷新后再试');
  }
  if ((kind === 'progress' && item?.mediaType !== 'video') || (kind === 'adjust' && item?.mediaType !== 'photo') ||
      (kind === 'layout' && item)) throw new Error('同步类型与文件不符');
  if (item && !item.sourceVersion) throw new Error('缺少原件版本，请刷新后再试');
  if ('pending' in data && reviewConflict(data)) throw new Error('手机会优先保留此项，请先取消保留或取消待复核');
  // iPhone compares the encoded string, including key order. All payloads are
  // flat records with scalars and arrays of strings.
  const payload = JSON.stringify(data, Object.keys(data).sort());
  if (payload.length > 16384) throw new Error('记录超过同步容量，请减少置顶项目');
  return {
    kind, item: item?.id ?? 0, revision, payload,
    ...(item?.sourceVersion && { sourceVersion: item.sourceVersion }),
    ...(item?.contentKey && { contentKey: item.contentKey }),
    ...(item && { mtime: item.mtimeMs, bytes: item.fileSize }),
  };
}

// Always rebuild the snapshot on refresh. A delta alone cannot tell us which
// items have been removed, moved to trash or hidden by a newly locked folder.
export async function pullReplica(read: (after: number) => Promise<SyncPage>): Promise<Replica> {
  const records = new Map<string, Entry>();
  const photos = new Map<number, MediaItem>();
  let after = 0;
  while (true) {
    const page = await read(after);
    const previous = after;
    for (const entry of page.changes) {
      if (!Number.isSafeInteger(entry.revision) || entry.revision <= after) throw new Error('同步版本异常，请重新读取');
      records.set(syncKey(entry.kind, entry.item), entry);
      after = entry.revision;
    }
    for (const item of page.photos) photos.set(item.id, item);
    if (!page.more) return { records, photos, readonly: page.readonly };
    if (after === previous) throw new Error('无法读取后续同步记录');
  }
}

export function validateReceipt(entry: Entry, result: Receipt[]) {
  const ack = result[0];
  if (result.length !== 1 || ack.kind !== entry.kind || ack.item !== entry.item ||
      typeof ack.conflict !== 'boolean' || !Number.isSafeInteger(ack.revision) || ack.revision < 0) {
    throw new Error('服务端未确认本次修改，请重新读取');
  }
  return ack;
}
