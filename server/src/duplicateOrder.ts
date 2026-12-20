import type { MediaItem } from './types.js';

type Candidate = Pick<MediaItem, 'id' | 'isFavorite' | 'rating' | 'takenAtTs'>;

// Same precedence as the duplicate query, including the deterministic tie break.
export function compareDuplicateCandidates(a: Candidate, b: Candidate) {
  return Number(b.isFavorite) - Number(a.isFavorite) || b.rating - a.rating ||
    a.takenAtTs - b.takenAtTs || a.id - b.id;
}
