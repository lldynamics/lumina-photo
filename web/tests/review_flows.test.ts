import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, type ComponentProps } from 'react';
import { createTestDom } from './fixtures/dom';
import { photo } from './fixtures/media';
import { DEFAULT_USER_PREFERENCES } from '../src/lib/preferences';
import { boundedShareBlob, SHARE_FILE_LIMIT } from '../src/lib/shareFile';
import { accumulateUploadResult, UPLOAD_DETAIL_LIMIT } from '../src/lib/uploadSummary';
import type { AuthStatusResponse, ImportResult, ShareItem, SystemDiagnostics } from '../src/lib/types';

const noop = () => {};
function auth(role: 'admin' | 'member' | 'viewer'): AuthStatusResponse {
  return {
    authenticated: true, authRequired: true, hasPasscode: true, isLoopback: false, requireOnLoopback: true, envManaged: false,
    currentUser: { id: 7, username: role, displayName: role, role, allowedLibraryIds: null },
  };
}

test('sessions and audit never render member controls, including after switching tabs', async t => {
  const { root, mount } = await createTestDom(t);
  const { api } = await import('../src/lib/api');
  const { AdminSecurityModal } = await import('../src/components/AdminAuthModal');
  const users = t.mock.method(api, 'getUsers', async () => ({ users: [] }));
  t.mock.method(api, 'getActiveSessions', async () => ({ sessions: [] }));
  t.mock.method(api, 'getAuditLogs', async () => ({ items: [], hasMore: false }));
  const button = (text: string) => Array.from(mount.querySelectorAll('button')).find(b => b.textContent?.includes(text));
  for (const role of ['viewer', 'member', 'admin'] as const) {
    await act(async () => root.render(h(AdminSecurityModal, {
      key: role, open: true, authStatus: auth(role), embedded: true, onClose: noop, onUpdated: noop,
    })));
    if (role === 'admin') {
      await act(async () => button('家庭成员与权限')!.click());
      assert.ok(button('添加成员'));
    } else {
      assert.equal(users.mock.callCount(), 0);
      assert.equal(button('家庭成员与权限'), undefined);
      assert.equal(button('审计日志'), undefined);
    }
    await act(async () => button('活跃会话')!.click());
    assert.equal(button('添加成员'), undefined);
    if (role === 'admin') {
      await act(async () => button('审计日志')!.click());
      assert.equal(button('添加成员'), undefined);
    }
  }
});

test('a corrupt cached thumbnail falls back once and a late error cannot evict its replacement', async t => {
  const { root, mount, window } = await createTestDom(t);
  const { MediaTile } = await import('../src/components/timeline/MediaTile');
  const { sharedSmallThumbCache: cache } = await import('../src/lib/thumbCache');
  const item = photo(83, { mtimeMs: 12 });
  const blob = cache.put(item.id, 12, new Uint8Array([1]), 0);
  await act(async () => root.render(h(MediaTile, {
    item, left: 0, top: 0, width: 80, height: 80, tabStop: true, isSelected: false,
    selectionMode: false, useBatchThumbCache: true, onOpen: noop,
  })));
  const image = () => mount.querySelector<HTMLImageElement>('img[data-timeline-thumb]')!;
  assert.equal(image().src, blob);
  const states: boolean[] = [];
  const unsubscribe = cache.subscribe(item.id, () => states.push(cache.isPendingFallback(item.id, 12)));
  await act(async () => { image().dispatchEvent(new window.Event('error')); });
  unsubscribe();
  assert.deepEqual(states, [true]);
  const direct = image().src;
  assert.match(direct, /\/api\/media\/83\//);
  await act(async () => { image().dispatchEvent(new window.Event('error')); });
  assert.equal(image().src, direct);
  const next = cache.put(item.id, 13, new Uint8Array([2]), 0);
  cache.rejectBlob(item.id, 12, blob);
  assert.equal(cache.getObjectUrl(item.id, 13), next);
  await act(async () => cache.invalidateMedia(item.id));
});

test('timeline metadata completed in reverse page order follows the skeleton', async t => {
  const { root, define, window } = await createTestDom(t);
  define('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  Object.defineProperties(window.HTMLElement.prototype, {
    clientWidth: { get: () => 1280 }, clientHeight: { get: () => 840 },
  });
  define('getComputedStyle', () => ({ paddingLeft: '0', paddingRight: '0' }));
  const { VirtualTimeline } = await import('../src/components/VirtualTimeline');
  const { buildStaticSkeleton } = await import('../src/lib/timelineLayoutEngine');
  const { api } = await import('../src/lib/api');
  const items = Array.from({ length: 500 }, (_, i) => photo(500 - i));
  const { skeleton } = buildStaticSkeleton(items);
  t.mock.method(api, 'getTimelineSkeleton', async () => skeleton);
  const release: Array<() => void> = [];
  t.mock.method(api, 'getTimelineItemsByIds', (ids: number[]) => new Promise(resolve => {
    release.push(() => resolve({ items: ids.map(id => photo(id)) }));
  }));
  let loaded: number[] = [];
  await act(async () => root.render(h(VirtualTimeline, {
    filter: {}, shareToken: 'demo', density: 'standard', reloadToken: 0, selectedIds: new Set<number>(),
    onToggleSelect: noop, onSelectMultiple: noop, onOpenLightbox: noop,
    onLoadedItemsChange: rows => { loaded = rows.map(row => row.id); },
  })));
  assert.ok(release.length >= 2);
  await act(async () => { for (const finish of release.reverse()) finish(); });
  assert.ok(loaded.length > 1);
  assert.deepEqual(loaded, Array.from(skeleton.ids).slice(0, loaded.length));
});

test('closing and reopening a share list ignores late responses even when fetch ignores abort', async t => {
  const { root, mount } = await createTestDom(t);
  const { ShareModal } = await import('../src/components/ShareModal');
  const { api } = await import('../src/lib/api');
  const old = Promise.withResolvers<{ shares: ShareItem[] }>();
  const item = (title: string) => ({ id: 1, title, sharePath: '/s/demo', itemCount: 1 } as ShareItem);
  let calls = 0;
  t.mock.method(api, 'getShares', () => ++calls === 1 ? old.promise : Promise.resolve({ shares: [item('new-list')] }));
  const show = (open: boolean) => act(async () => root.render(h(ShareModal, {
    open, embedded: true, target: null, authStatus: auth('member'), onClose: noop, onOpenSecurity: noop,
  })));
  await show(true);
  await show(false);
  await show(true);
  await act(async () => old.resolve({ shares: [item('stale-list')] }));
  assert.match(mount.textContent!, /new-list/);
  assert.doesNotMatch(mount.textContent!, /stale-list/);
});

test('an earlier share creation error cannot leak into another selection', async t => {
  const { root, mount, window } = await createTestDom(t);
  const { ShareModal } = await import('../src/components/ShareModal');
  const { api } = await import('../src/lib/api');
  const old = Promise.withResolvers<never>();
  t.mock.method(api, 'getShares', async () => ({ shares: [] }));
  const create = t.mock.method(api, 'createShare', () => old.promise);
  const show = (id: number) => act(async () => root.render(h(ShareModal, {
    open: true, embedded: true, target: { shareType: 'selection', mediaIds: [id], defaultTitle: 'photo-' + id },
    authStatus: auth('member'), onClose: noop, onOpenSecurity: noop,
  })));
  await show(1);
  await act(async () => { mount.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  assert.equal(create.mock.callCount(), 1);
  await show(2);
  await act(async () => old.reject(new Error('stale-write-error')));
  assert.equal(mount.querySelector('input')?.value, 'photo-2');
  assert.doesNotMatch(mount.textContent!, /stale-write-error/);
});

test('a stale diagnostic failure cannot replace a later diagnostic report', async t => {
  const { root, window } = await createTestDom(t);
  window.HTMLElement.prototype.scrollIntoView = noop;
  const { SettingsModal } = await import('../src/components/SettingsModal');
  const { api } = await import('../src/lib/api');
  const old = Promise.withResolvers<SystemDiagnostics>();
  let calls = 0;
  t.mock.method(api, 'getSystemDiagnostics', () => ++calls === 1 ? old.promise :
    Promise.resolve({ version: 'fresh-report', mediaTools: {}, cacheBytes: {} }));
  const show = (open: boolean) => act(async () => root.render(h(SettingsModal, {
    open, initialTab: 'diagnostics', isAdmin: true, userRole: 'admin', authStatus: auth('admin'),
    libraries: [], folderTrees: [], preferences: DEFAULT_USER_PREFERENCES, density: 'standard', onClose: noop, aiStatus: null,
    onUpdatePreferences: noop, onDensityChange: noop, onAiStatusUpdated: noop, onLibrariesChanged: noop,
    onOpenFolderPrivacy: noop, onJumpToFolder: noop, onFolderTreesUpdated: noop, onAuthUpdated: noop,
    onRestored: noop, onNotify: noop,
  })));
  await show(true);
  await show(false);
  await show(true);
  await act(async () => old.reject(new Error('stale-failure')));
  assert.match(window.document.body.textContent!, /fresh-report/);
  assert.doesNotMatch(window.document.body.textContent!, /stale-failure/);
});

test('face reassignment remains successful if refreshing the photo fails', async t => {
  const { root, mount } = await createTestDom(t);
  const { api } = await import('../src/lib/api');
  const { LightboxInfoDrawer } = await import('../src/components/lightbox/LightboxInfoDrawer');
  t.mock.method(api, 'reassignFace', async () => ({ people: [] }));
  t.mock.method(api, 'getMediaDetail', async () => { throw new Error('offline'); });
  const notices: string[] = [];
  const mutated = t.mock.fn();
  const props = {
    detail: { ...photo(7), gpsLat: null, gpsLng: null, faces: [{ id: 11 }], tags: [], albums: [], notes: '' },
    albums: [], folderTrees: [], tags: [], editingFaceId: 11, readOnly: false,
    onChangeEditingFaceId: noop, onMutated: mutated, onNotify: (message: string) => notices.push(message),
  };
  await act(async () => root.render(h(LightboxInfoDrawer, props as unknown as ComponentProps<typeof LightboxInfoDrawer>)));
  const button = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === '确认修改归属');
  await act(async () => button!.click());
  assert.equal(mutated.mock.callCount(), 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /已更新.*刷新失败/);
});

test('transcoded seek bar uses detail duration when the list has none', async t => {
  const { root, mount } = await createTestDom(t);
  const { LightboxVideo } = await import('../src/components/lightbox/LightboxVideo');
  const currentItem = photo(3, { mediaType: 'video', durationMs: null });
  const props = {
    currentItem, detail: { ...currentItem, durationMs: 60000 }, defaultVideoQuality: '720', caps: {},
    audio: { current: { muted: false, rate: 1 } }, transport: { current: null }, showControls: noop,
  };
  await act(async () => root.render(h(LightboxVideo, props as unknown as ComponentProps<typeof LightboxVideo>)));
  assert.equal(mount.querySelector<HTMLInputElement>('input[type=range]')?.max, '59');
});

test('native share rejects oversized files before fetch and enforces streamed bytes without a length', async t => {
  const { root, mount, define } = await createTestDom(t);
  define('navigator', { share: noop, canShare: () => true });
  const fetchFile = t.mock.fn();
  define('fetch', fetchFile);
  const { LightboxDownloads } = await import('../src/components/lightbox/LightboxDownloads');
  const notifications: string[] = [];
  const props = {
    currentItem: photo(2, { fileSize: SHARE_FILE_LIMIT + 1 }), caps: { canDownload: true },
    onNotify: (message: string) => notifications.push(message),
  };
  await act(async () => root.render(h(LightboxDownloads, props as unknown as ComponentProps<typeof LightboxDownloads>)));
  await act(async () => mount.querySelector<HTMLButtonElement>('[aria-label="调用系统分享面板"]')!.click());
  assert.equal(fetchFile.mock.callCount(), 0);
  assert.match(notifications[0], /64 MiB/);
  const cancel = t.mock.fn();
  const body = new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(4)); }, cancel });
  await assert.rejects(boundedShareBlob(new Response(body), 6), /64 MiB/);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(await (await boundedShareBlob(new Response('okay'), 4)).text(), 'okay');
});

test('upload summaries bound detail strings while preserving every count and album target', () => {
  const empty = (): ImportResult => ({
    totalScanned: 0, importedCount: 0, importedBytes: 0, duplicateCount: 0, errors: [], errorCount: 0,
    skippedUnsupported: 0, unsupportedFiles: [], duplicates: [],
  });
  const result = empty();
  for (let id = 1; id <= 1000; id++) {
    accumulateUploadResult(result, {
      ...empty(), totalScanned: 2, duplicateCount: 1, errorCount: 1, errors: [String(id)],
      duplicates: [{ filename: 'photo', fileSize: 1, existingMediaId: id, existingLibrary: 'test', existingPath: 'p' }],
    });
  }
  assert.equal(result.duplicates.length, UPLOAD_DETAIL_LIMIT);
  assert.equal(result.errors.length, UPLOAD_DETAIL_LIMIT);
  assert.equal(result.errorCount, 1000);
  assert.equal(result.duplicateCount, 1000);
  assert.equal(result.totalScanned, 2000);
  assert.deepEqual([...result.duplicates.map(row => row.existingMediaId), ...result.additionalDuplicateIds!],
    Array.from({ length: 1000 }, (_, i) => i + 1));
});
