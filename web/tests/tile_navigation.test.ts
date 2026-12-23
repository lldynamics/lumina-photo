import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { adjacentTile, edgeScroll } from '../src/lib/tileNavigation.ts';

describe('timeline navigation', () => {
  const boxes = [
    { id: 41, top: 20, left: 0, width: 120, height: 90 },
    { id: 20, top: 20, left: 124, width: 190, height: 90 },
    { id: 8, top: 160, left: 0, width: 80, height: 80 },
    { id: 3, top: 160, left: 84, width: 80, height: 80 },
    { id: 30, top: 160, left: 168, width: 146, height: 80 },
    { id: 40, top: 250, left: 0, width: 314, height: 190 },
  ];
  it('uses reading order across row boundaries without wrapping at the end', () => {
    assert.equal(adjacentTile(boxes, 20, 'ArrowRight'), 8);
    assert.equal(adjacentTile(boxes, 8, 'ArrowLeft'), 20);
    assert.equal(adjacentTile(boxes, 40, 'ArrowRight'), undefined);
    assert.equal(adjacentTile(boxes, 41, 'ArrowLeft'), undefined);
  });
  it('finds the closest horizontal centre on the adjacent justified row', () => {
    assert.equal(adjacentTile(boxes, 20, 'ArrowDown'), 30);
    assert.equal(adjacentTile(boxes, 40, 'ArrowUp'), 3);
    assert.equal(adjacentTile(boxes, 41, 'ArrowDown'), 8);
    assert.equal(adjacentTile(boxes, 41, 'ArrowUp'), undefined);
    assert.equal(adjacentTile(boxes, 20, 'Enter'), undefined);
    assert.equal(adjacentTile(boxes, 999, 'ArrowRight'), undefined);
  });
  it('limits marquee scrolling to the edge, with capped speed in both directions', () => {
    assert.equal(edgeScroll(0, 100, 400, 60), -20);
    assert.equal(edgeScroll(130, 100, 400, 60), -10);
    assert.equal(edgeScroll(160, 100, 400, 60), 0);
    assert.equal(edgeScroll(290, 100, 400, 60), 0);
    assert.equal(edgeScroll(370, 100, 400, 60), 10);
    assert.equal(edgeScroll(500, 100, 400, 60), 20);
    assert.equal(edgeScroll(500, 100, 100, 0), 0);
  });
});
