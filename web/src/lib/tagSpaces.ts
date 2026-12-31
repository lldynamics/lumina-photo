import type { MediaTagRef, TagItem } from './types';

export function tagSpaceLabel(space?: TagItem['space']) {
  return space === 'personal' ? '个人' : space === 'protected' ? '受保护' : '共享';
}

export function tagLabel(tag: Pick<MediaTagRef, 'path' | 'space'> & { id?: number }, all?: readonly MediaTagRef[]) {
  const duplicate = tag.id !== undefined && all?.some(other =>
    other.id !== tag.id && other.path === tag.path && (other.space ?? 'shared') === (tag.space ?? 'shared'));
  return `${tagSpaceLabel(tag.space)} · ${tag.path}${duplicate ? ' #' + tag.id : ''}`;
}

export function tagLabelMap(tags: readonly MediaTagRef[]): Map<number, string> {
  const counts = new Map<string, number>();
  for (const tag of tags) {
    const label = tagLabel(tag);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return new Map(tags.map(tag => {
    const label = tagLabel(tag);
    return [tag.id, (counts.get(label) ?? 0) > 1 ? `${label} #${tag.id}` : label];
  }));
}

// A rule is shared with other members. Never turn a private/unknown identity
// into a path-only rule, even if a public tag happens to have the same name.
export function canSaveTagRule(id: number | undefined, tags: readonly TagItem[]) {
  return id === undefined || tags.some(tag => tag.id === id && tag.space !== 'personal');
}
