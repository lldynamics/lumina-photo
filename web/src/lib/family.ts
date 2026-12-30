import { debugFallback } from './debug';
import { apiGet, apiPost } from './api';

import type { Ballot, FamilyCut, FamilyUpdate } from './familyPicks';

export const gridPageSize = 60;
export type MemberRole = 'read' | 'add';
export interface FamilyAlbum {
  id: number;
  name: string;
  role: 'owner' | MemberRole;
  ids: number[];
  itemCount?: number;
  itemVersion?: string;
  picks?: boolean;
  annual?: boolean;
  coverId: number | null;
  members: { username: string; role: MemberRole }[];
}
export interface FamilyEvent {
  id: number;
  mediaId: number;
  kind: 'add' | 'comment' | 'like' | 'cover';
  author: string;
  mine: boolean;
  message: string | null;
  created: number;
}
export interface Activity {
  events: FamilyEvent[];
  more: boolean;
  likes: number;
  liked: boolean;
}

export const roleLabels = { owner: '创建者', add: '可添加', read: '只读' };
interface AlbumPage {
  albums: FamilyAlbum[];
  canCreate: boolean;
  createWithItems?: boolean;
  nextBefore?: number | null;
}

export const family = {
  async albums(signal: AbortSignal): Promise<AlbumPage> {
    const first = await apiGet<AlbumPage>('/api/family?summary=1', signal);
    let before = first.nextBefore;
    while (before) {
      const page = await apiGet<AlbumPage>('/api/family?summary=1&before=' + before, signal);
      if (page.nextBefore && page.nextBefore >= before) throw new Error('相册分页位置无效');
      first.albums.push(...page.albums);
      before = page.nextBefore;
    }
    return { ...first, nextBefore: null };
  },
  async pageIds(album: FamilyAlbum, page: number, signal: AbortSignal) {
    const offset = page * gridPageSize;
    if (album.itemCount === undefined) return album.ids.slice(offset, offset + gridPageSize);
    const result = await apiGet<{ page?: number; ids: number[] }>(`/api/family/${album.id}/items?page=${page}`, signal);
    if (result.page === page) return result.ids;
    // Older receivers only support cursor pagination.
    return (await family.itemIds(album, signal)).slice(offset, offset + gridPageSize);
  },
  async itemIds(album: FamilyAlbum, signal: AbortSignal) {
    // Receivers predating summaries put the complete list on the album.
    if (album.itemCount === undefined || !album.itemCount) return album.ids;
    type Cursor = { ts: number; id: number };
    const ids = new Set<number>();
    let cursor: Cursor | null = null;
    do {
      const query: string = cursor ? '?beforeTs=' + cursor.ts + '&beforeId=' + cursor.id : '';
      const page: { ids: number[]; next: Cursor | null } = await apiGet('/api/family/' + album.id + '/items' + query, signal);
      if (cursor && page.next && (page.next.ts > cursor.ts || (page.next.ts === cursor.ts && page.next.id >= cursor.id))) {
        throw new Error('照片分页位置无效');
      }
      for (const id of page.ids) ids.add(id);
      cursor = page.next;
    } while (cursor);
    return [...ids];
  },
  updates: (signal: AbortSignal) => apiGet<{ updates: FamilyUpdate[] }>('/api/family/updates?interactions=1', signal),
  years: (id: number, signal: AbortSignal) => apiGet<{years: {year: number; ids: number[]}[]}>('/api/family/' + id + '/years', signal),
  picks: (id: number, signal: AbortSignal) => apiGet<Ballot>('/api/family/' + id + '/picks', signal),
  vote: (id: number, poll: number, mediaId: number, selected: boolean) =>
    apiPost('/api/family/' + id + '/picks/vote', {poll, mediaId, selected}),
  deadline: (id: number, closes: number, previous: number) =>
    apiPost('/api/family/' + id + '/picks/deadline', {closes, previous}),
  save: (id: number, project: FamilyCut) =>
    apiPost<{version: number}>('/api/family/' + id + '/picks/project', project),
  create: (name: string, ids?: number[]) => apiPost<{ id: number }>('/api/family', { name: name.trim(), ids }),
  member: (id: number, username: string, role: MemberRole | 'remove') =>
    apiPost('/api/family/' + id + '/member', { username: username.trim(), role }),
  add: (id: number, ids: number[]) => apiPost('/api/family/' + id + '/items', { ids }),
  activity(id: number, signal: AbortSignal, mediaId?: number, before?: number) {
    const query = new URLSearchParams();
    if (mediaId) query.set('mediaId', String(mediaId));
    if (before) query.set('before', String(before));
    return apiGet<Activity>('/api/family/' + id + '/activity?' + query, signal);
  },
  react: (id: number, mediaId: number, kind: 'cover' | 'comment' | 'like' | 'unlike', message?: string) =>
    apiPost('/api/family/' + id + '/activity', { mediaId, kind, message }),
};

export function pendingItems(ids: Iterable<number>, albumIds: number[]) {
  const existing = new Set(albumIds);
  return Array.from(new Set(ids)).filter(id => !existing.has(id));
}

// Only the last visible event id is stored on this browser, never album contents.
export function familyReadKey(user: number | null | undefined, id: number) {
  return 'lumina.family.seen.' + (user ?? 0) + '.' + id;
}
export function lastSeen(key: string) {
  try { return Number(localStorage.getItem(key)) || 0; } catch { return 0; }
}
export function markSeen(key: string, latest: number) {
  try { if (latest > lastSeen(key)) localStorage.setItem(key, String(latest)); } catch { /* storage may be blocked */ debugFallback('family.markSeen'); }
}
