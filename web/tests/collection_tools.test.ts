import assert from 'node:assert/strict';
import { test } from 'node:test';
import { familyReadKey, lastSeen, markSeen, pendingItems } from '../src/lib/family';

test('family selection skips existing items and preserves the first occurrence in selection order', () => {
  const ids = [5, 1, 3, 1, 7, 2, 5];
  assert.deepEqual(pendingItems(ids, [2, 5]), [1, 3, 7]);
  assert.deepEqual(pendingItems(new Set(ids), ids), []);
  assert.deepEqual(ids, [5, 1, 3, 1, 7, 2, 5]);
});

test('family read cursor never regresses or crosses account and album boundaries', () => {
  const key = familyReadKey(4, 5);
  const store = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: (k: string) => store.get(k), setItem: (k: string, value: string) => store.set(k, value),
    } });
    markSeen(key, 15);
    markSeen(key, 11);
    assert.equal(lastSeen(key), 15);
    assert.equal(lastSeen(familyReadKey(5, 5)), 0);
    assert.equal(lastSeen(familyReadKey(4, 4)), 0);
    assert.deepEqual([...store.values()], ['15']);
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('blocked'); } });
    markSeen(key, 20);
    assert.equal(lastSeen(key), 0);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
