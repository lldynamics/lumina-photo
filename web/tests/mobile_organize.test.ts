import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { FlatFolderOption } from '../src/lib/folderTree';
import {
  clampPanOffset,
  computeFocalZoomPan,
  completeSelectionRange,
  expandSelectionRange,
  isDoubleTap,
  loadRecentFolderKeys,
  moveAndMarkOrganized,
  parsePwaLaunchAction,
  recordRecentFolderKey,
  resizePanOffset,
  resolveRecentFolders,
  resolveSelectionFavoriteAction,
  resolveTriageSwipe, triageKeyIntent,
  shouldShowTriageGestureHint,
  supportsWebFileShare,
} from '../src/lib/mobileOrganize';
import { mediaVideoUrl } from '../src/lib/format';
import { observeViewportChanges } from '../src/lib/viewport';
import { normalizeUserPreferences } from '../src/lib/preferences';
import {
  COMPLETE_QUICK_HASH_MAX_BYTES,
  computeClientFullHash,
  computeClientQuickAndFullHash,
  computeClientQuickHash,
  QUICK_HASH_CHUNK_BYTES,
} from '../src/lib/uploadFingerprint';
import { SmallThumbCache } from '../src/lib/thumbCache';
import type { PersistedThumbRecord, PersistentThumbStore } from '../src/lib/persistentThumbStore';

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
  it('never counts an unconfirmed mark or repeats a successful original move', async () => {
    const steps: string[] = [];
    const move = async () => { steps.push('move'); };
    const mark = async () => { steps.push('mark'); return { affected: 1 }; };
    await assert.rejects(moveAndMarkOrganized(async () => { throw new Error('move failed'); }, mark), /move failed/);
    assert.deepEqual(steps.slice(), []);
    assert.equal(await moveAndMarkOrganized(move, async () => { steps.push('mark'); throw new Error('offline'); }), 'unconfirmed');
    assert.deepEqual(steps, ['move', 'mark']);
    assert.equal(await moveAndMarkOrganized(move, async () => ({ affected: 0 })), 'unconfirmed');
    assert.equal(await moveAndMarkOrganized(move, mark), 'organized');
  });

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
    assert.equal(resolveTriageSwipe(-90, -15), 'pending');
    assert.equal(resolveTriageSwipe(12, -100), 'favorite');
    for (const key of ['ArrowLeft', 'Delete', 'X']) assert.equal(triageKeyIntent(key), 'pending');
    assert.equal(triageKeyIntent('ArrowUp'), 'favorite');
    assert.equal(triageKeyIntent('ArrowRight'), 'organize');
    assert.equal(triageKeyIntent('s'), 'skip');
    assert.equal(triageKeyIntent('z'), 'undo');
    assert.equal(triageKeyIntent('Enter'), null);
    assert.equal(resolveTriageSwipe(30, 10), null);
    assert.equal(resolveTriageSwipe(80, -80), null); // ambiguous diagonal
    assert.equal(resolveTriageSwipe(10, 120), null); // swipe down is ignored in triage
  });

  it('cancels gestures when only the fold changes and removes all listeners on release', () => {
    const queries = new Map<string, EventTarget>();
    const viewport = Object.assign(new EventTarget(), {
      matchMedia(query: string) {
        const list = new EventTarget();
        queries.set(query, list);
        return list as MediaQueryList;
      },
    });
    let changes = 0;
    const stop = observeViewportChanges(() => { changes++; }, viewport);
    const changePosture = () => {
      queries.get('(horizontal-viewport-segments: 2)')?.dispatchEvent(new Event('change'));
      queries.get('(vertical-viewport-segments: 2)')?.dispatchEvent(new Event('change'));
      queries.get('(device-posture: folded)')?.dispatchEvent(new Event('change'));
    };
    changePosture();
    assert.equal(changes, 3);
    viewport.dispatchEvent(new Event('resize'));
    assert.equal(changes, 4);
    stop();
    changePosture();
    viewport.dispatchEvent(new Event('resize'));
    assert.equal(changes, 4);
  });

  it('detects double-tap within time and spatial thresholds', () => {
    const first = { time: 1000, x: 150, y: 200 };
    assert.equal(isDoubleTap(first, { time: 1220, x: 162, y: 210 }), true);
    assert.equal(isDoubleTap(first, { time: 1450, x: 150, y: 200 }), false);
    assert.equal(isDoubleTap(first, { time: 1120, x: 220, y: 200 }), false);
    assert.equal(isDoubleTap(null, { time: 1120, x: 150, y: 200 }), false);
  });

  it('keeps the zoom center while folding and clamps letterboxed photos to the visible stage', () => {
    const outer = { width: 400, height: 300 };
    const inner = { width: 720, height: 540 };
    const pan = { x: 80, y: -36 };
    const expanded = resizePanOffset(pan, 2, outer, inner);
    assert.deepEqual(expanded, { x: 144, y: -64.8 });
    assert.deepEqual(resizePanOffset(expanded, 2, inner, outer), pan);
    assert.deepEqual(resizePanOffset({ x: 480, y: -300 }, 2, inner, outer, { width: 400, height: 660 }), { x: 200, y: 0 });
    assert.deepEqual(resizePanOffset(pan, 1, outer, inner), { x: 0, y: 0 });
    assert.deepEqual(resizePanOffset(pan, 2, { width: 0, height: 0 }, outer), { x: 0, y: 0 });
  });

  it('anchors zoom pan to the touch focal point and clamps within stage bounds', () => {
    assert.deepEqual(clampPanOffset({ x: 500, y: -500 }, 2, 400, 600), { x: 200, y: -300 });
    assert.deepEqual(clampPanOffset({ x: 50, y: 50 }, 1, 400, 600), { x: 0, y: 0 });

    // Zooming from 1x to 2x at offset (+100, -50) shifts pan by (-100, +50) to keep that point stationary
    const zoomed = computeFocalZoomPan({
      prevScale: 1,
      nextScale: 2,
      prevPan: { x: 0, y: 0 },
      focalOffsetX: 100,
      focalOffsetY: -50,
      stageWidth: 400,
      stageHeight: 600,
    });
    assert.deepEqual(zoomed, { x: -100, y: 50 });

    // Extreme focal point still clamps to max pan bounds
    const clamped = computeFocalZoomPan({
      prevScale: 1,
      nextScale: 2,
      prevPan: { x: 0, y: 0 },
      focalOffsetX: 300,
      focalOffsetY: 400,
      stageWidth: 400,
      stageHeight: 600,
    });
    assert.deepEqual(clamped, { x: -200, y: -300 });
  });

  it('detects Web Share file capability safely and builds bandwidth-saving video quality URLs', () => {
    assert.equal(supportsWebFileShare(undefined), false);
    assert.equal(supportsWebFileShare({ share: () => {}, canShare: () => false }), false);
    assert.equal(supportsWebFileShare({ share: () => {}, canShare: () => true }), true);

    assert.equal(
      mediaVideoUrl(42, false, undefined, undefined, '720'),
      '/api/media/42/video?transcode=1&quality=720&access=2',
    );
    assert.equal(
      mediaVideoUrl(42, true, 'share_tok', 15, '1080'),
      '/api/public/shares/share_tok/media/42/video?transcode=1&quality=1080&start=15.0',
    );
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

  it('computes client quickHash and fullHash matching server hash.ts for both small and large files', async () => {
    const serverQuick = (buf: Buffer) => {
      const h = crypto.createHash('sha256');
      h.update(String(buf.length));
      h.update(':');
      if (buf.length <= COMPLETE_QUICK_HASH_MAX_BYTES) {
        h.update(buf);
      } else {
        h.update(buf.subarray(0, QUICK_HASH_CHUNK_BYTES));
        h.update(buf.subarray(buf.length - QUICK_HASH_CHUNK_BYTES));
      }
      return `${buf.length}:${h.digest('hex').slice(0, 32)}`;
    };
    const serverFull = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex');

    const smallBuf = crypto.randomBytes(1024);
    const smallBlob = new Blob([smallBuf]);
    const smallRes = await computeClientQuickAndFullHash(smallBlob);
    assert.equal(smallRes.quickHash, serverQuick(smallBuf));
    assert.equal(smallRes.fullHash, serverFull(smallBuf));

    const largeBuf = crypto.randomBytes(COMPLETE_QUICK_HASH_MAX_BYTES + 40_000);
    const largeBlob = new Blob([largeBuf]);
    assert.equal(await computeClientQuickHash(largeBlob), serverQuick(largeBuf));
    assert.equal(await computeClientFullHash(largeBlob), serverFull(largeBuf));
  });

  it('expands mobile multi-select range between first and last selected IDs', () => {
    const ordered = new Uint32Array([10, 20, 30, 40, 50, 60]);
    assert.deepEqual(expandSelectionRange(ordered, new Set([20, 50])), [20, 30, 40, 50]);
    assert.deepEqual(expandSelectionRange(ordered, new Set([30])), []);
    assert.deepEqual(expandSelectionRange(ordered, new Set([10, 20, 60])), [10, 20, 30, 40, 50, 60]);
    assert.deepEqual(expandSelectionRange([], new Set([1, 2])), []);
  });

  it('uses the server order across omitted pages and rejects stale or cancelled ranges', async () => {
    const full = Array.from({length:512},(_,i)=>i+1);
    const loaded = [...full.slice(0,128),...full.slice(384)];
    const selection = new Set([121,397]);
    const ctrl = new AbortController();
    const range = await completeSelectionRange(loaded,selection,ctrl.signal,async () => full);
    assert.deepEqual(range,full.slice(120,397));
    assert.equal(range.length,277);
    await assert.rejects(completeSelectionRange(loaded,selection,ctrl.signal,async()=>full.slice(0,396)),/变化/);
    await assert.rejects(completeSelectionRange(loaded,selection,ctrl.signal,async()=>{ctrl.abort();return full;}),{name:'AbortError'});
  });

  it('serves cold-start hits from persistent thumb store, blocks locked-session writes, and wipes on clearAll/scope switch', async () => {
    const db = new Map<string, PersistedThumbRecord & { scopeKey: string }>();
    let clearCount = 0;
    let ensuredScopes: string[] = [];
    const store: PersistentThumbStore = {
      async ensureScope(scopeKey) {
        ensuredScopes.push(scopeKey);
      },
      async getMany(scopeKey, ids) {
        const out: PersistedThumbRecord[] = [];
        for (const id of ids) {
          const rec = db.get(`${scopeKey}::${id}`);
          if (rec) out.push({ id: rec.id, mtimeMs: rec.mtimeMs, bytes: rec.bytes });
        }
        return out;
      },
      async putMany(scopeKey, items) {
        for (const it of items) db.set(`${scopeKey}::${it.id}`, { ...it, scopeKey });
      },
      async delete(scopeKey, id) {
        db.delete(`${scopeKey}::${id}`);
      },
      async clear() {
        clearCount++;
        db.clear();
      },
    };

    const fetchedBatches: number[][] = [];
    let urlSeq = 0;
    const cache = new SmallThumbCache({
      persistentStore: store,
      createObjectUrl: () => `blob:test-${++urlSeq}`,
      revokeObjectUrl: () => {},
      fetchBatch: async (ids) => {
        fetchedBatches.push([...ids]);
        return ids.map((id) => ({
          id,
          status: 'ok' as const,
          mtimeMs: 200,
          bytes: new Uint8Array([1, 2, 3, id]),
        }));
      },
    });

    // Pre-seed persistent store for scopeA: id 1 fresh (mtime 100), id 2 stale (mtime 99 vs requested 200)
    db.set('scopeA::1', { scopeKey: 'scopeA', id: 1, mtimeMs: 100, bytes: new Uint8Array([9, 9]) });
    db.set('scopeA::2', { scopeKey: 'scopeA', id: 2, mtimeMs: 99, bytes: new Uint8Array([8, 8]) });

    cache.setScope('scopeA');
    cache.setPersistenceAllowed(true); // simulate a loaded public folder tree
    assert.deepEqual(ensuredScopes, ['scopeA']);

    cache.requestBatch([
      { id: 1, mtimeMs: 100, timelineIndex: 0 },
      { id: 2, mtimeMs: 200, timelineIndex: 1 },
    ]);
    await new Promise((r) => setTimeout(r, 20));

    // ID 1 was served from persistent store (never fetched); ID 2 was fetched and updated in store
    assert.deepEqual(fetchedBatches, [[2]]);
    assert.ok(cache.getObjectUrl(1, 100));
    assert.ok(cache.getObjectUrl(2, 200));
    assert.equal(db.get('scopeA::2')?.mtimeMs, 200);

    // Disabling persistence (e.g. locked folder unlocked) must prevent writing new entries to persistent store
    cache.setPersistenceAllowed(false);
    cache.requestBatch([{ id: 3, mtimeMs: 200, timelineIndex: 2 }]);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(cache.getObjectUrl(3, 200));
    assert.equal(db.has('scopeA::3'), false);

    // Per-call persist: false must also prevent writing even when persistenceAllowed is true
    cache.setPersistenceAllowed(true);
    cache.requestBatch([{ id: 4, mtimeMs: 200, timelineIndex: 3 }], { persist: false });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(cache.getObjectUrl(4, 200));
    assert.equal(db.has('scopeA::4'), false);

    // invalidateMedia removes persisted entry too
    cache.invalidateMedia(2);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(db.has('scopeA::2'), false);

    // clearAll wipes persistent store immediately
    cache.clearAll();
    assert.equal(clearCount, 1);
    assert.equal(db.size, 0);

    // Switching scope wipes previous scope and binds new scope
    db.set('scopeA::99', { scopeKey: 'scopeA', id: 99, mtimeMs: 1, bytes: new Uint8Array([1]) });
    cache.setScope('scopeB');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(clearCount, 2);
    assert.equal(db.size, 0);
    assert.deepEqual(ensuredScopes, ['scopeA', 'scopeB']);
  });

  it('parses PWA shortcut deep-link queries, validates manifest shortcuts, and normalizes video quality preference', () => {
    assert.deepEqual(parsePwaLaunchAction('?action=import'), { section: null, action: 'import' });
    assert.deepEqual(parsePwaLaunchAction('?section=inbox&action=triage'), { section: 'inbox', action: 'triage' });
    assert.deepEqual(parsePwaLaunchAction('?section=favorites'), { section: 'favorites', action: null });
    assert.deepEqual(parsePwaLaunchAction('?section=evil&action=drop'), { section: null, action: null });
    assert.deepEqual(parsePwaLaunchAction(''), { section: null, action: null });

    const manifest = JSON.parse(
      fs.readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'),
    ) as { shortcuts?: Array<{ name: string; url: string }> };
    assert.ok(Array.isArray(manifest.shortcuts) && manifest.shortcuts.length >= 3);
    assert.ok(manifest.shortcuts!.some((s) => s.url === '/?action=import'));
    assert.ok(manifest.shortcuts!.some((s) => s.url === '/?section=inbox&action=triage'));

    assert.equal(normalizeUserPreferences({ defaultVideoQuality: '720' }).defaultVideoQuality, '720');
    assert.equal(normalizeUserPreferences({ defaultVideoQuality: '1080' }).defaultVideoQuality, '1080');
    assert.equal(
      normalizeUserPreferences({ defaultVideoQuality: '4k' as unknown as 'original' }).defaultVideoQuality,
      'original',
    );
  });

  it('resolves smart selection favorite toggle and auto-fades triage gesture hint after 2 actions', () => {
    const loaded = new Map<number, { isFavorite?: boolean }>([
      [1, { isFavorite: true }],
      [2, { isFavorite: true }],
      [3, { isFavorite: false }],
    ]);

    assert.equal(resolveSelectionFavoriteAction(new Set(), loaded, 'all'), 'favorite');
    assert.equal(resolveSelectionFavoriteAction(new Set([1, 2]), loaded, 'all'), 'unfavorite');
    assert.equal(resolveSelectionFavoriteAction(new Set([1, 3]), loaded, 'all'), 'favorite');
    // Uncached selected ID conservatively falls back to 'favorite' outside favorites view
    assert.equal(resolveSelectionFavoriteAction(new Set([1, 99]), loaded, 'all'), 'favorite');
    // Inside favorites view, every item is already favorited even if uncached
    assert.equal(resolveSelectionFavoriteAction(new Set([99]), loaded, 'favorites'), 'unfavorite');

    assert.equal(shouldShowTriageGestureHint(0), true);
    assert.equal(shouldShowTriageGestureHint(1), true);
    assert.equal(shouldShowTriageGestureHint(2), false);
    assert.equal(shouldShowTriageGestureHint(5), false);
  });

  it('guards iOS Safari theme-color, anti-zoom CSS, bottom safe-area ownership, and grouped mobile settings', async (t) => {
    const { JSDOM } = await import('jsdom');
    const page = new JSDOM(fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8'));
    try {
      const { document } = page.window;
      assert.equal(document.querySelector<HTMLMetaElement>('meta[name=color-scheme]')?.content, 'light dark');
      for (const [theme, color] of [['light', '#ffffff'], ['dark', '#0f1115']]) {
        const meta = document.querySelector<HTMLMetaElement>('meta[name=theme-color][media="(prefers-color-scheme: ' + theme + ')"]');
        assert.equal(meta?.content, color);
      }
    } finally {
      page.window.close();
    }
    const { albumStyles } = await import('./fixtures/albumCss');
    const { renderAlbum } = await import('./fixtures/album');
    const styles = await albumStyles();
    const { mount, click, api } = await renderAlbum(t);
    const main = mount.querySelector('main')!;
    const bottom = 'env(safe-area-inset-bottom)';
    function checkBar(bar: Element) {
      assert.deepEqual(styles(bar, 'padding-bottom'), [['', bottom]]);
      assert.match(styles(bar, 'backdrop-filter')[0]?.[1], /blur/);
      assert.deepEqual(styles(bar, '--tw-backdrop-blur'), [['', 'blur(var(--blur-md))']]);
    }
    assert.deepEqual(styles(main, 'padding-bottom'), [['(width >= 48rem)', bottom]]);
    checkBar(mount.querySelector('[aria-label="相册导航"]')!);
    await click('选择 photo-77.jpg');
    assert.equal(mount.querySelector('[aria-label="相册导航"]'), null);
    const bar = mount.querySelector('[aria-label="移动端批量操作栏"]')!;
    checkBar(bar);
    assert.match(bar.textContent!, /取消收藏/);
    assert.deepEqual(styles(main, 'padding-bottom'), [['(width >= 64rem)', bottom]]);

    t.mock.method(api, 'logoutAdmin', async () => { throw new Error('退出登录失败'); });
    await click('退出当前账号');
    const message = Array.from(document.querySelectorAll('[role=status] span')).find(el => el.textContent === '退出登录失败');
    assert.ok(message);
    assert.deepEqual(styles(message, '-webkit-line-clamp'), [['', '2']]);
    assert.deepEqual(styles(message, 'overflow-wrap'), [['', 'break-word']]);
    const stack = message.closest('[role=status]')!.parentElement!;
    assert.ok(styles(stack, 'bottom').some(([media, value]) => !media && value === 'calc(5.5rem + env(safe-area-inset-bottom))'));

    await import('../src/components/SettingsModal');
    await click('设置中心');
    const nav = document.querySelector('nav[aria-label="设置分组列表"]');
    assert.ok(nav);
    const index = nav.closest('aside')!;
    const mobileDisplay = () => styles(index, 'display').filter(([media]) => !media).map(([, value]) => value);
    assert.deepEqual(mobileDisplay(), ['flex']);
    const { act } = await import('react');
    await act(async () => nav.querySelector('button')!.click());
    assert.deepEqual(mobileDisplay(), ['none']);
    await click('设置', index.nextElementSibling!);
    assert.deepEqual(mobileDisplay(), ['flex']);
  });
});
