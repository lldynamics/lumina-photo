import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { REVIEW_LIMIT } from './trashReview';
import type { MediaFilterParams, MediaItem, TriageSnapshot } from './types';

export type PickMark = 'k' | 's' | 't' | 'f';
export interface PickBoard {
  draft: TriageSnapshot;
  rows: Map<number, MediaItem>;
}

export interface LocalPick {
  draft: TriageSnapshot;
  label: string;
  savedAt: number;
}

export const pickKey = (scope: string) => bytesToHex(sha256(new TextEncoder().encode(scope)));

// Freeze the result set, not the search string, coordinates, file names or
// paths. These short scope hints are only used for the local resume prompt.
export function scopeLabel(filter: MediaFilterParams) {
  return [filter.inboxOnly ? '待整理' : '图库', filter.mediaType === 'video' ? '视频' : filter.mediaType === 'photo' ? '照片' : '',
    filter.search && '关键词', filter.minRating && '星级', filter.screenshotsOnly && '截图',
    (filter.dateFrom || filter.dateTo) && '日期', filter.location && '地点', filter.favoriteOnly && '收藏',
    filter.groupPhotosOnly && '合照', filter.outsideAlbumsOnly && '未入精选集', filter.city && '城市',
    filter.hasLivePhotoOnly && '实况', filter.rawOnly && 'RAW'].filter(Boolean).join(' · ');
}

export function newTriage(ids: number[], selectionRevision?: number): TriageSnapshot {
  return { ids, versions: {}, ...(selectionRevision === undefined ? {} : {selectionRevision}), marks: '', batchSize: 20, batchStart: 0, review: false };
}

export function validTriage(d: TriageSnapshot): boolean {
  return !!d && Array.isArray(d.ids) && d.ids.every(id => Number.isSafeInteger(id) && id > 0) &&
    new Set(d.ids).size === d.ids.length && typeof d.marks === 'string' && d.marks.length <= d.ids.length &&
    /^[ksft]*$/.test(d.marks) && (d.batchSize === 0 || d.batchSize === 20) && Number.isInteger(d.batchStart) &&
    d.batchStart >= 0 && d.batchStart <= d.marks.length && typeof d.review === 'boolean' &&
    !!d.versions && typeof d.versions === 'object' && !Array.isArray(d.versions) &&
    (d.selectionRevision === undefined || (Number.isSafeInteger(d.selectionRevision) && d.selectionRevision >= 0)) &&
    (d.preferred === undefined || (d.ids.includes(d.preferred) && d.marks[d.ids.indexOf(d.preferred)] !== 't'));
}

export function pickVersion(photo: MediaItem) {
  // An older gallery without a scan version can resume locally, never
  // synchronize that fallback as an authoritative NAS scan revision.
  return photo.sourceVersion || 'local-' + pickKey(JSON.stringify([photo.libraryId, photo.id, photo.filename,
    photo.mtimeMs, photo.fileSize, photo.mediaType, photo.hasLivePhoto, photo.contentKey]));
}

// Match the NAS draft contract. Unseen cards beyond the cursor may still
// lack a revision, but local-only identities must never leave the browser.
export function requireRemotePickVersions(draft: TriageSnapshot, batch?: readonly number[]) {
  const ids = batch ?? draft.ids;
  if (ids.length > 100_000) throw new Error('一次最多同步 10 万项，请缩小挑片范围后重试。');
  for (const [index, id] of ids.entries()) {
    const version = draft.versions[id];
    if (!batch && version === undefined && index > draft.marks.length && id !== draft.preferred) continue;
    if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
      throw new Error('缺少 NAS 原件版本，请刷新挑片范围并核对原件后重试。本机进度已保留。');
    }
  }
}

export function pickAdvance(d: TriageSnapshot, item: MediaItem, mark: PickMark): TriageSnapshot {
  if (item.id !== d.ids[d.marks.length] || pickVersion(item) !== d.versions[item.id]) {
    throw new Error('挑片位置已变化，请重新核对');
  }
  const preferred = mark === 't' && d.preferred === item.id ? undefined : d.preferred;
  const marks = d.marks + mark;
  return { ...d, preferred, marks, review: d.batchSize > 0 && marks.length - d.batchStart >= d.batchSize };
}

export function changeMarks(d: TriageSnapshot, ids: ReadonlySet<number>, mark: PickMark): TriageSnapshot {
  return { ...d, marks: Array.from(d.marks, (m,i) => ids.has(d.ids[i]) ? mark : m).join('') };
}

export function pickUndo(d: TriageSnapshot): TriageSnapshot {
  const marks = d.marks.slice(0,-1);
  return { ...d, marks, batchStart: Math.min(d.batchStart,marks.length), review: false };
}

export function pickCounts(d: TriageSnapshot) {
  const counts = { k: 0, s: 0, f: 0, t: 0 };
  for (const mark of d.marks) counts[mark as PickMark]++;
  return counts;
}

export function pickPending(board: PickBoard, mark: 't' | 'f') {
  const pending: MediaItem[] = [];
  for (let i = board.draft.marks.indexOf(mark); i >= 0; i = board.draft.marks.indexOf(mark,i+1)) {
    const item = board.rows.get(board.draft.ids[i]);
    if (item) pending.push(item);
    if (pending.length >= REVIEW_LIMIT) break;
  }
  return pending;
}

export function pruneTriage(draft: TriageSnapshot, removed: ReadonlySet<number>): TriageSnapshot {
  if (!removed.size) return draft;
  const ids: number[] = [], versions: TriageSnapshot['versions'] = {};
  let marks = '', batchStart = 0;
  draft.ids.forEach((id,i) => {
    if (removed.has(id)) return;
    if (draft.versions[id]) versions[id] = draft.versions[id];
    ids.push(id);
    if (i < draft.marks.length) marks += draft.marks[i];
    if (i < draft.batchStart) batchStart++;
  });
  const preferred = draft.preferred && removed.has(draft.preferred) ? undefined : draft.preferred;
  return { ...draft, ids, marks, preferred, batchStart, versions };
}

type LoadItems = (ids: number[]) => Promise<MediaItem[]>;
type CheckScope = (ids: number[], versions: Record<string, string>) => Promise<number[] | undefined>;

// A large local resume needs the visibility of the whole set, but only a
// window of full media details. Keep the local order, preference and marks
// out of the stateless availability request. Old servers use the page API.
async function checkSelection(source: TriageSnapshot, check: CheckScope, removed: Set<number>) {
  const ids = [...source.ids].sort((a,b) => a-b);
  for (let start = 0; start < ids.length; start += 4096) {
    const page = ids.slice(start, start + 4096);
    const known: Record<string, string> = {};
    for (const id of page) {
      const version = source.versions[id];
      if (version && !version.startsWith('local-')) known[id] = version;
    }
    const unavailable = await check(page, known);
    if (unavailable === undefined) return false;
    const allowed = new Set(page);
    if (!Array.isArray(unavailable) || unavailable.some(id => !allowed.delete(id))) {
      throw new Error('挑片范围核对失败，请重新加载');
    }
    for (const id of unavailable) removed.add(id);
  }
  return true;
}

export async function resolvePicks(source: TriageSnapshot, load: LoadItems, existing?: PickBoard, check?: CheckScope, checkedByServer = false) {
  if (!validTriage(source)) throw new Error('无法读取挑片记录，请重新选择范围');
  const rows = new Map<number, MediaItem>(), removed = new Set<number>();
  const checked = checkedByServer || (!existing && check && source.ids.length > 256 && await checkSelection(source, check, removed));
  const scoped = pruneTriage(source, removed);
  const versions = { ...scoped.versions };
  const cursor = scoped.marks.length;
  const keep = new Set(scoped.ids.slice(Math.max(0,cursor - 30),cursor + 64));
  if (scoped.preferred !== undefined) keep.add(scoped.preferred);
  for (const mark of ['t','f']) {
    let count = 0;
    for (let i = scoped.marks.indexOf(mark); i >= 0 && count < REVIEW_LIMIT; i = scoped.marks.indexOf(mark, i+1)) {
      keep.add(scoped.ids[i]);
      count++;
    }
  }

  const ids: number[] = [];
  for (let i = 0; i < scoped.ids.length; i++) {
    const id = scoped.ids[i], version = versions[id];
    if (!version && (i < cursor || id === scoped.preferred)) {
      removed.add(id);
      continue;
    }
    if (keep.has(id)) {
      const cached = existing?.rows.get(id);
      if (cached) rows.set(id, cached);
      else ids.push(id);
    } else if (!existing && (version?.startsWith('local-') || (!checked && (check || version)))) {
      ids.push(id);
    }
  }
  for (let start = 0; start < ids.length; start += 256) {
    const page = ids.slice(start,start + 256);
    const batch = await load(page);
    const lookup = new Map(batch.map(item => [item.id,item]));
    if (lookup.size !== batch.length || batch.some(item => !page.includes(item.id))) throw new Error('挑片列表已变化，请重新加载');
    for (const id of page) {
      const item = lookup.get(id);
      if (!item || item.isMissing || item.deletedAt || (versions[id] && versions[id] !== pickVersion(item))) {
        removed.add(id);
        continue;
      }
      versions[id] = pickVersion(item);
      if (keep.has(id)) rows.set(id, item);
    }
  }
  const draft = pruneTriage({ ...scoped, versions }, removed);
  return { board: { draft, rows }, removed: removed.size };
}
