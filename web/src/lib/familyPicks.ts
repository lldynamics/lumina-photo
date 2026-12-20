export type ProjectKind = 'trip' | 'movie';
export type FamilyCut = {
  kind: ProjectKind;
  title: string;
  ids: number[];
  version: number;
  rebuildStamp?: string;
  seconds: number;
  sound: '舒缓' | '轻快' | '无配乐';
  portrait: boolean;
  fade: boolean;
  hd: boolean;
};
export type PickItem = { id: number; count: number; video: boolean; mine: boolean };
export type Ballot = {
  poll: {id: number; closes: number} | null;
  now: number;
  owner: boolean;
  edit: boolean;
  participants: number;
  items: PickItem[];
  projects: FamilyCut[];
  restricted: ProjectKind[];
  rebuild?: Partial<Record<ProjectKind, { version: number; stamp: string }>>;
};
export type FamilyUpdate = { album: number; latest: number; added?: number | null; reacted?: number | null };

export function familyNotice(update: FamilyUpdate | undefined, read: number) {
  if (!update || update.latest <= read) return '';
  if ((update.reacted ?? 0) <= read) return '有新照片';
  return (update.added ?? 0) > read ? '新照片和互动' : '有新互动';
}

export function familyWinners(items: PickItem[]) {
  const best = items.reduce((max, item) => Math.max(item.count, max), 0);
  return best ? items.filter(item => item.count === best).map(item => item.id) : [];
}

export const projectLimit = (kind: ProjectKind) => kind === 'movie' ? 120 : 1000;
export const projectName = { trip: '旅行相册', movie: '回忆视频' };

export function openCut(ballot: Ballot, kind: ProjectKind, album: string): FamilyCut | null {
  if (ballot.restricted.includes(kind)) return null;
  const current = ballot.projects.find(p => p.kind === kind);
  if (current) return { ...current, ids: [...current.ids] };
  if (!ballot.edit) return null;
  const prior = ballot.rebuild?.[kind];
  if (prior && !ballot.owner) return null;
  const ids = ballot.items.filter(item => item.count > 0 && (kind === 'trip' || !item.video))
    .sort((a,b) => b.count - a.count).slice(0, projectLimit(kind)).map(item => item.id);
  return {kind, title: Array.from(album + ' · ' + projectName[kind]).slice(0,60).join(''), ids, version: prior?.version ?? 0,
    ...(prior ? {rebuildStamp: prior.stamp} : {}),
    seconds: 3, sound: '舒缓', portrait: false, fade: true, hd: true};
}

export function toggleCutItem(cut: FamilyCut, item: PickItem): FamilyCut {
  if (cut.ids.includes(item.id)) return {...cut, ids: cut.ids.filter(id => id !== item.id)};
  if ((cut.kind === 'movie' && item.video) || cut.ids.length >= projectLimit(cut.kind)) return cut;
  return {...cut, ids: [...cut.ids, item.id]};
}

export function moveCutItem(cut: FamilyCut, index: number, step: 1 | -1): FamilyCut {
  const to = index + step;
  if (index < 0 || to < 0 || to >= cut.ids.length || index >= cut.ids.length) return cut;
  const ids = [...cut.ids];
  [ids[index], ids[to]] = [ids[to], ids[index]];
  return {...cut, ids};
}

export function currentCutVersion(ballot: Ballot, cut: FamilyCut) {
  const prior = ballot.rebuild?.[cut.kind];
  if (prior) return ballot.owner && prior.version === cut.version && prior.stamp === cut.rebuildStamp;
  return cut.rebuildStamp === undefined && (ballot.projects.find(p => p.kind === cut.kind)?.version ?? 0) === cut.version;
}

export function canSaveCut(ballot: Ballot, cut: FamilyCut) {
  const visible = new Set(ballot.items.filter(item => cut.kind === 'trip' || !item.video).map(item => item.id));
  return ballot.edit && !ballot.restricted.includes(cut.kind) && cut.title.trim().length > 0 &&
    Array.from(cut.title).length <= 60 && cut.ids.length > 0 && cut.ids.length <= projectLimit(cut.kind) &&
    new Set(cut.ids).size === cut.ids.length && cut.ids.every(id => visible.has(id)) &&
    currentCutVersion(ballot, cut);
}
