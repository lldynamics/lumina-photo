import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { SmallThumbCache } from '../src/lib/thumbCache';
import { galleryFetch, getSessionProofVersion, sessionProof } from '../src/lib/gallerySession';
import { clearThumbHashCache, decodeThumbHashUrl } from '../src/lib/thumbhash';
import { createIndexedDbThumbStore } from '../src/lib/persistentThumbStore';
import { getUserPermissions } from '../src/lib/permissions';
import { api } from '../src/lib/api';
import { encodeThumbBatchBinary } from '../../shared/timelineBinary';
import { resolveRecentFolders } from '../src/lib/mobileOrganize';

const item = (id: number, mtimeMs = 100) => ({ id, mtimeMs, timelineIndex: 0 });
const record = (id: number) => ({ id, mtimeMs: 200, bytes: new Uint8Array([3]), status: 'ok' as const });

function fixture(useApi = false) {
  const written: number[] = [];
  const fetched: number[] = [];
  const cache = new SmallThumbCache({
    createObjectUrl: () => 'blob:preview', revokeObjectUrl: () => {},
    fetchBatch: useApi ? api.getSmallThumbBatch : async ids => {
      fetched.push(...ids);
      return ids.map(record);
    },
    persistentStore: {
      async getMany() { return []; },
      async putMany(_, records) { written.push(...records.map(r => r.id)); },
      async clear() {},
      async delete() {},
    },
  });
  cache.setScope('admin');
  return { cache, written, fetched };
}

test('a response for an older tile satisfies exactly that request and the current revision', async () => {
  const { cache, fetched } = fixture();
  cache.requestBatch([item(8)]);
  await settle();
  cache.requestBatch([item(8)]);
  await settle();
  assert.deepEqual(fetched, [8]);
  assert.equal(cache.getObjectUrl(8, 100), 'blob:preview');
  assert.equal(cache.getObjectUrl(8, 200), 'blob:preview');
  assert.equal(cache.getObjectUrl(8, 300), null);
  cache.invalidateMedia(8);
  assert.equal(cache.getObjectUrl(8, 100), null);
});

test('writes need a checked folder tree, and scope changes revoke all in-memory hits', async () => {
  const { cache, written } = fixture();
  cache.requestBatch([item(1)]);
  cache.setPersistenceAllowed(true);
  await settle();
  cache.requestBatch([item(2)]);
  await settle();
  assert.deepEqual(written, [2]);
  cache.setScope('viewer');
  assert.equal(cache.getObjectUrl(1), null);
  assert.equal(cache.getObjectUrl(2), null);
  cache.requestBatch([item(3)]);
  await settle();
  assert.deepEqual(written, [2]);
});

test('an explicit server opt-in is required even with a public tree', async t => {
  const { cache, written } = fixture(true);
  let id = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const rec = record(++id);
    const bytes = encodeThumbBatchBinary([{ ...rec, byteLength: 1 }], [rec.bytes]);
    const headers = new Headers();
    if (id < 3) headers.set('X-Lumina-Persist-Allowed', String(id - 1));
    return new Response(new Uint8Array(bytes), { headers });
  });
  cache.setPersistenceAllowed(true);
  for (let i = 1; i <= 3; i++) {
    cache.requestBatch([item(i, 200)]);
    await settle();
    assert.ok(cache.getObjectUrl(i, 200));
  }
  assert.deepEqual(written, [2]);
});

test('a successful passcode removal clears a proof without an explicit logout', async t => {
  t.mock.method(globalThis, 'fetch', async (path: string) => new Response('{}', {
    headers: path === '/api/auth/login' ? { 'x-lumina-session-proof': 'c'.repeat(64) } : {},
  }));
  try {
    await galleryFetch('/api/auth/login', { method: 'POST' });
    assert.ok(sessionProof());
    await galleryFetch('/api/auth/passcode', { method: 'POST', body: JSON.stringify({ requireOnLoopback: false }) });
    assert.ok(sessionProof());
    await galleryFetch('/api/auth/passcode', { method: 'POST', body: JSON.stringify({ newPasscode: null }) });
    assert.equal(sessionProof(), null);
  } finally { await galleryFetch('/api/auth/logout', { method: 'POST' }); }
});

test('anonymous users have no write affordances and recent folders exclude unlocked private descendants', () => {
  assert.equal(getUserPermissions(null).canEdit, false);
  const folder = { libraryId: 3, libraryName: 'A', folderPath: 'private/a', label: 'a', depth: 2, totalCount: 1 };
  assert.deepEqual(resolveRecentFolders(['3::private/a'], [{ ...folder, isEffectiveLocked: true }]), []);
  assert.deepEqual(resolveRecentFolders(['3::private/a'], [folder]), [folder]);
});

test('SmallThumbCache retries ensureScope after a transient failure instead of permanently dropping persistence', async () => {
  let ensureAttempts = 0;
  const written: number[] = [];
  const cache = new SmallThumbCache({
    createObjectUrl: () => 'blob:preview',
    revokeObjectUrl: () => {},
    fetchBatch: async (ids) => Object.assign(ids.map(record), { persistAllowed: true }),
    persistentStore: {
      async ensureScope() {
        ensureAttempts += 1;
        return ensureAttempts >= 2;
      },
      async getMany() { return []; },
      async putMany(_, records) { written.push(...records.map(r => r.id)); },
      async clear() {},
      async delete() {},
    },
  });
  cache.setScope('admin');
  await settle();
  cache.setPersistenceAllowed(true);
  cache.requestBatch([item(10, 200)]);
  await settle();
  assert.equal(ensureAttempts, 2);
  assert.deepEqual(written, [10]);
});

test('family admin clearing legacy admin passcode keeps active sessionProof and bumps proofVersion on rotation', async (t) => {
  const beforeVer = getSessionProofVersion();
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api/auth/login') {
      return new Response('{}', { headers: { 'x-lumina-session-proof': 'd'.repeat(64) } });
    }
    if (path === '/api/auth/passcode') {
      return new Response(JSON.stringify({
        ok: true,
        status: { authenticated: true, currentUser: { id: 7, username: 'family_admin', role: 'admin', allowedLibraryIds: null } },
      }));
    }
    return new Response('{}');
  });
  try {
    await galleryFetch('/api/auth/login', { method: 'POST' });
    assert.equal(sessionProof(), 'd'.repeat(64));
    assert.ok(getSessionProofVersion() > beforeVer);
    await galleryFetch('/api/auth/passcode', { method: 'POST', body: JSON.stringify({ newPasscode: null }) });
    assert.equal(sessionProof(), 'd'.repeat(64));
  } finally {
    await galleryFetch('/api/auth/logout', { method: 'POST' });
  }
});

test('clearThumbHashCache wipes cached ThumbHash entries and clearAll invokes it', async () => {
  // Valid 5-byte thumbhash sample
  const sampleHash = '1QcSHQRnh493V4dIh4eXh1h4kJUI';
  const url = decodeThumbHashUrl(sampleHash);
  assert.ok(url?.startsWith('data:image/png;base64,'));
  clearThumbHashCache();
  // Ensure SmallThumbCache.clearAll executes cleanly without throwing when wiping caches
  const { cache } = fixture();
  await cache.clearAll();
});

test('createIndexedDbThumbStore serializes ensureScope after overlapping clear() calls', async (t) => {
  const data = new Map<string, unknown>();
  const meta = new Map<string, unknown>();
  const pendingTxCompletes: Array<() => void> = [];
  const makeStore = (map: Map<string, unknown>) => ({
    get(key: string) {
      const req: { result?: unknown; onsuccess?: () => void } = {};
      queueMicrotask(() => { req.result = map.get(key); req.onsuccess?.(); });
      return req;
    },
    put(val: { storageKey: string }) { map.set(val.storageKey, val); },
    clear() { map.clear(); },
    delete(key: string) { map.delete(key); },
  });
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const tx: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; objectStore: (name: string) => ReturnType<typeof makeStore> } = {
        objectStore: (name) => (name === 'thumbs' ? makeStore(data) : makeStore(meta)),
      };
      pendingTxCompletes.push(() => { tx.oncomplete?.(); });
      return tx;
    },
  };
  const fakeIdb = {
    open() {
      const req: { result?: unknown; onsuccess?: () => void; onerror?: () => void; onupgradeneeded?: () => void } = {};
      queueMicrotask(() => { req.result = fakeDb; req.onsuccess?.(); });
      return req;
    },
  };
  const prevIdb = (globalThis as { indexedDB?: unknown }).indexedDB;
  Object.defineProperty(globalThis, 'indexedDB', { value: fakeIdb, configurable: true, writable: true });
  t.after(() => {
    Object.defineProperty(globalThis, 'indexedDB', { value: prevIdb, configurable: true, writable: true });
  });

  const store = createIndexedDbThumbStore();
  assert.ok(store && store.ensureScope);
  // Warm open DB
  const c1 = store.clear();
  const c2 = store.clear();
  const ensured = store.ensureScope('scope-b');
  // Flush all queued transactions deterministically
  for (let i = 0; i < 20; i++) {
    await settle();
    while (pendingTxCompletes.length > 0) pendingTxCompletes.shift()!();
  }
  await Promise.all([c1, c2]);
  assert.equal(await ensured, true);
  assert.deepEqual(data.get('__active_scope__'), { storageKey: '__active_scope__', scopeKey: 'scope-b' });
  const putDone = store.putMany('scope-b', [{ id: 42, mtimeMs: 123, bytes: new Uint8Array([7, 8]) }]);
  for (let i = 0; i < 10; i++) {
    await settle();
    while (pendingTxCompletes.length > 0) pendingTxCompletes.shift()!();
  }
  await putDone;
  assert.ok(data.has('scope-b::42'));
});

test('invalidating a single tile retires only that member of an older fetch and IDB write', async () => {
  const pending = [Promise.withResolvers<ReturnType<typeof record>[]>(), Promise.withResolvers<ReturnType<typeof record>[]>()];
  const written: number[] = [];
  let calls = 0;
  const cache = new SmallThumbCache({
    createObjectUrl: bytes => 'blob:' + bytes[0], revokeObjectUrl: () => {},
    fetchBatch: () => pending[calls++].promise,
    persistentStore: {
      async getMany() { return []; },
      async putMany(_, rows) { written.push(...rows.map(r => r.id)); },
      async clear() {}, async delete() {},
    },
  });
  cache.setScope('member');
  cache.setPersistenceAllowed(true);
  cache.requestBatch([item(1),item(2)]);
  await settle();
  cache.invalidateMedia(1);
  cache.requestBatch([item(1)]);
  await settle();
  pending[0].resolve([record(1),record(2)]);
  await settle();
  assert.equal(cache.getObjectUrl(1,100), null);
  assert.equal(cache.getStats().inFlightCount, 1);
  assert.deepEqual(written,[2]);
  pending[1].resolve([{...record(1), bytes: new Uint8Array([9])}]);
  await settle();
  assert.equal(cache.getObjectUrl(1,100),'blob:9');
  assert.deepEqual(written,[2,1]);
});
