import assert from 'node:assert/strict';
import test from 'node:test';
import { EncodeSlots } from '../src/media/encodeSlots.js';

function slots(timeoutMs = 1000) {
  return new EncodeSlots(3, {
    reserved: 1,
    queue: { capacity: 6, publicLimit: 3, perShare: 2, timeoutMs },
  });
}

test('public jobs leave a gallery slot, and admitted waiters reserve capacity synchronously', async () => {
  const pool = slots();
  const signal = new AbortController().signal;
  const first = await pool.acquire(signal, 11);
  assert.equal(pool.tryAcquire(11), undefined);
  const second = await pool.acquire(signal, 22);
  assert.equal(pool.tryAcquire(33), undefined);
  const gallery = await pool.acquire(signal);
  const blocked = pool.acquire(signal, 11);
  const other = pool.acquire(signal, 33);
  second();
  second();
  assert.equal(pool.tryAcquire(), undefined);
  const next = await other;
  first();
  const resumed = await blocked;
  next();
  resumed();
  gallery();
  const all = [pool.tryAcquire(), pool.tryAcquire(), pool.tryAcquire()];
  assert.equal(pool.tryAcquire(), undefined);
  for (const release of all) {
    assert.ok(release);
    release();
  }
});

test('per-link and public queue limits leave room for gallery requests and release on abort', async () => {
  const pool = slots();
  const controller = new AbortController();
  const { signal } = controller;
  const first = await pool.acquire(signal, 1);
  const second = await pool.acquire(signal, 2);
  const gallery = await pool.acquire(signal);
  const pending = [1, 1, 2].map((id) => pool.acquire(signal, id));
  await assert.rejects(pool.acquire(signal, 1), { statusCode: 429 });
  await assert.rejects(pool.acquire(signal, 3), { statusCode: 429 });
  const admitted = pool.acquire(signal);
  gallery();
  const release = await admitted;
  const rejected = pending.map((request) => assert.rejects(request, /cancelled/));
  controller.abort(new Error('cancelled'));
  await Promise.all(rejected);
  await assert.rejects(pool.acquire(signal, 4), /cancelled/);
  first();
  second();
  release();
  const retry = pool.tryAcquire(1);
  assert.ok(retry);
  retry();
});

test('an expired waiter cannot consume the next slot', async () => {
  const pool = slots(20);
  const signal = new AbortController().signal;
  const first = await pool.acquire(signal, 9);
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    await assert.rejects(pool.acquire(signal, 9), { statusCode: 503 });
  } finally {
    clearTimeout(keepAlive);
    first();
  }
  const retry = pool.tryAcquire(9);
  assert.ok(retry);
  retry();
});
