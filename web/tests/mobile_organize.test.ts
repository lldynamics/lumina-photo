import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { FlatFolderOption } from '../src/lib/folderTree';
import {
  isDoubleTap,
  loadRecentFolderKeys,
  recordRecentFolderKey,
  resolveRecentFolders,
  resolveTriageSwipe,
} from '../src/lib/mobileOrganize';

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

describe('Mobile Organizing Helpers & PWA Service Worker Rules', () => {
  it('tracks up to 5 recent folders in recency order and skips locked or missing folders', () => {
    const store = createMemoryStorage();
    recordRecentFolderKey(1, 'A', store);
    recordRecentFolderKey(1, 'B', store);
    recordRecentFolderKey(1, 'C', store);
    recordRecentFolderKey(1, 'D', store);
    recordRecentFolderKey(1, 'E', store);
    recordRecentFolderKey(1, 'F', store);
    // Re-recording 'B' moves it to front
    const keys = recordRecentFolderKey(1, 'B', store);
    assert.deepEqual(keys, ['1::B', '1::F', '1::E', '1::D', '1::C']);
    assert.deepEqual(loadRecentFolderKeys(store), keys);

    const flatFolders: FlatFolderOption[] = [
      { libraryId: 1, libraryName: '主图库', folderPath: 'B', label: 'B', depth: 1, totalCount: 10 },
      {
        libraryId: 1,
        libraryName: '主图库',
        folderPath: 'F',
        label: 'F',
        depth: 1,
        totalCount: 5,
        isLockedSealed: true,
      },
      { libraryId: 1, libraryName: '主图库', folderPath: 'C', label: 'C', depth: 1, totalCount: 3 },
    ];
    const resolved = resolveRecentFolders(keys, flatFolders);
    assert.deepEqual(
      resolved.map((f) => f.folderPath),
      ['B', 'C'],
    );
  });

  it('resolves card triage swipe directions cleanly without false triggers', () => {
    assert.equal(resolveTriageSwipe(90, 10), 'organize');
    assert.equal(resolveTriageSwipe(-90, -15), 'skip');
    assert.equal(resolveTriageSwipe(12, -100), 'trash');
    assert.equal(resolveTriageSwipe(30, 10), null);
    assert.equal(resolveTriageSwipe(80, -80), null); // ambiguous diagonal
    assert.equal(resolveTriageSwipe(10, 120), null); // swipe down is ignored in triage
  });

  it('detects double-tap within time and spatial thresholds', () => {
    const first = { time: 1000, x: 150, y: 200 };
    assert.equal(isDoubleTap(first, { time: 1220, x: 162, y: 210 }), true);
    assert.equal(isDoubleTap(first, { time: 1450, x: 150, y: 200 }), false);
    assert.equal(isDoubleTap(first, { time: 1120, x: 220, y: 200 }), false);
    assert.equal(isDoubleTap(null, { time: 1120, x: 150, y: 200 }), false);
  });

  it('caches public PWA icon/manifest in sw.js while leaving private /api/media/* untouched', async () => {
    const worker = fs.readFileSync(
      new URL('../public/sw.js', import.meta.url),
      'utf8',
    );
    const origin = 'https://lumina.test';
    const listeners = new Map<string, (event: unknown) => void>();
    const cacheStore = new Map<string, Response>();
    let fetchCount = 0;

    runInNewContext(worker, {
      self: {
        location: { origin },
        addEventListener: (name: string, cb: (event: unknown) => void) =>
          listeners.set(name, cb),
      },
      URL,
      caches: {
        match: async (req: Request) => cacheStore.get(req.url)?.clone(),
        open: async () => ({
          put: async (req: Request, res: Response) => {
            cacheStore.set(req.url, res);
          },
          keys: async () => [],
        }),
      },
      fetch: async () => {
        fetchCount++;
        return new Response('icon-bytes', {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      },
    });

    const onFetch = listeners.get('fetch')!;

    // Private media API must NOT be intercepted
    let respondedPrivate = false;
    onFetch({
      request: new Request(`${origin}/api/media/42/thumb/sm`),
      respondWith: () => {
        respondedPrivate = true;
      },
    });
    assert.equal(respondedPrivate, false);

    // Public PWA icon SHOULD be cached
    const pwaIconRes = Promise.withResolvers<Response>();
    onFetch({
      request: new Request(`${origin}/api/system/pwa-icon/192.png`),
      respondWith: pwaIconRes.resolve,
    });
    assert.equal(await (await pwaIconRes.promise).text(), 'icon-bytes');
    assert.equal(fetchCount, 1);
    assert.equal(cacheStore.has(`${origin}/api/system/pwa-icon/192.png`), true);
  });
});
