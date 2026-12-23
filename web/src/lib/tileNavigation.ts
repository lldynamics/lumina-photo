export interface TilePosition {
  id: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

// Justified rows vary in width and number of photos. Move vertically to the
// nearest centre on the adjacent row, horizontally in reading order.
export function adjacentTile(boxes: TilePosition[], id: number, key: string): number | undefined {
  const i = boxes.findIndex(box => box.id === id);
  if (i < 0) return;
  if (key === 'ArrowLeft') return boxes[i - 1]?.id;
  if (key === 'ArrowRight') return boxes[i + 1]?.id;
  if (key !== 'ArrowUp' && key !== 'ArrowDown') return;
  const step = key === 'ArrowDown' ? 1 : -1;
  const current = boxes[i];
  const x = current.left + current.width / 2;
  let best: TilePosition | undefined;
  let distance = Infinity;
  for (let j = i + step; boxes[j]; j += step) {
    const candidate = boxes[j];
    if (candidate.top === current.top) continue;
    if (best && candidate.top !== best.top) break;
    const dx = Math.abs(candidate.left + candidate.width / 2 - x);
    if (dx < distance) { best = candidate; distance = dx; }
  }
  return best?.id;
}

export function edgeScroll(y: number, top: number, bottom: number, edge: number): number {
  if (edge <= 0) return 0;
  const distance = y < top + edge ? y - top - edge : y > bottom - edge ? y - bottom + edge : 0;
  return Math.sign(distance) * Math.ceil(Math.min(1, Math.abs(distance) / edge) * 20);
}
