import { apiGet, apiPost } from './api';

import type { Ballot, FamilyCut, FamilyUpdate } from './familyPicks';

export type MemberRole = 'read' | 'add';
export interface FamilyAlbum {
  id: number;
  name: string;
  role: 'owner' | MemberRole;
  ids: number[];
  coverId: number | null;
  picks?: boolean;
  annual?: boolean;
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
export const family = {
  albums: (signal: AbortSignal) => apiGet<{ albums: FamilyAlbum[]; canCreate: boolean }>('/api/family', signal),
  updates: (signal: AbortSignal) => apiGet<{ updates: FamilyUpdate[] }>('/api/family/updates?interactions=1', signal),
  years: (id: number, signal: AbortSignal) => apiGet<{years: {year: number; ids: number[]}[]}>('/api/family/' + id + '/years', signal),
  picks: (id: number, signal: AbortSignal) => apiGet<Ballot>('/api/family/' + id + '/picks', signal),
  vote: (id: number, poll: number, mediaId: number, selected: boolean) =>
    apiPost('/api/family/' + id + '/picks/vote', {poll, mediaId, selected}),
  deadline: (id: number, closes: number, previous: number) =>
    apiPost('/api/family/' + id + '/picks/deadline', {closes, previous}),
  save: (id: number, project: FamilyCut) =>
    apiPost<{version: number}>('/api/family/' + id + '/picks/project', project),
  create: (name: string) => apiPost<{ id: number }>('/api/family', { name: name.trim() }),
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
  try { if (latest > lastSeen(key)) localStorage.setItem(key, String(latest)); } catch { /* storage may be blocked */ }
}
