import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { act, createElement as h, type ReactNode } from 'react';
import { unlockedRulePath } from '../src/lib/folderTree';
import { boundedShareBlob } from '../src/lib/shareFile';
import type { AuthStatusResponse, LibraryFolderTree } from '../src/lib/types';
import { createTestDom } from './fixtures/dom';

const tree: LibraryFolderTree = {
  libraryId: 1, libraryName: 'Fixture', rootPath: '', totalCount: 0, directCount: 0,
  children: [{
    libraryId: 1, name: 'Private', folderPath: 'Private', totalCount: 0, directCount: 0,
    coverMediaId: null, isLocked: true, isUnlocked: true, effectiveLocked: true,
    children: [{
      libraryId: 1, name: 'Child', folderPath: 'Private/Child', totalCount: 0, directCount: 0,
      coverMediaId: null, children: [], effectiveLocked: true, isUnlocked: true,
    }],
  }],
};

test('relocking a child resolves the covering rule including the library root', () => {
  assert.equal(unlockedRulePath(tree, 'Private/Child'), 'Private');
  assert.equal(unlockedRulePath(tree, 'Private2'), 'Private2');
  const lockedRoot = { ...tree, isLocked: true, isUnlocked: true };
  assert.equal(unlockedRulePath(lockedRoot, 'Other'), '');
  assert.equal(unlockedRulePath(lockedRoot, 'Private/Child'), 'Private');
});

test('the mobile share budget also covers responses without a Content-Length', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(4)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(() => boundedShareBlob(new Response(body), 7, 'batch limit'), /batch limit/);
  assert.ok(cancelled);
});

const auth = (id: number): AuthStatusResponse => ({
  authenticated: true, authRequired: true, hasPasscode: true, isLoopback: false, requireOnLoopback: true,
  envManaged: false, currentUser: { id, username: 'test' + id, role: 'admin', displayName: 'Test', allowedLibraryIds: null },
});

async function gallery(t: TestContext, url: string, initial: LibraryFolderTree[], state: object | null = null, tools = false, extra?: ReactNode) {
  const { mount, root, window, define } = await createTestDom(t);
  window.history.replaceState(state, '', url);
  const { CatalogProvider, useCatalog } = await import('../src/context/CatalogContext');
  const { NavigationProvider, useNavigation } = await import('../src/context/NavigationContext');
  const { SelectionProvider, useSelectionActions } = await import('../src/context/SelectionContext');
  const { OverlayProvider, useOverlay } = await import('../src/context/OverlayContext');
  const { api } = await import('../src/lib/api');
  const { TopBar } = await import('../src/components/TopBar');
  const { QuickJump } = await import('../src/components/QuickJump');
  const { MobileSelectionBar } = await import('../src/components/MobileSelectionBar');
  const share = t.mock.fn(async () => {});
  Object.assign(window.navigator, { canShare: () => true, share });
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const streams = new Map<string, EventTarget>();
  define('EventSource', class extends window.EventTarget {
    constructor(url: string) {
      super();
      streams.set(new URL(url, window.location.href).pathname, this);
    }
    close() {}
  });
  const status = t.mock.method(api, 'getAuthStatus', async () => auth(1));
  const people = t.mock.method(api, 'getPeople', async () => ({ people: [{ id: 1, displayName: 'First' }] }));
  t.mock.method(api, 'getLocations', async () => ({ cities: [] }));
  t.mock.method(api, 'getLibraries', async () => ({ libraries: [{ id: 1, name: 'Fixture' }] }));
  const folders = t.mock.method(api, 'getFolderAlbumTree', async () => ({ libraries: initial }));
  t.mock.method(api, 'getSystemInfo', async () => ({ stats: {}, diskLevel: 'ok', scan: {} }));
  t.mock.method(api, 'getAlbums', async () => ({ albums: [] }));
  t.mock.method(api, 'getSmartAlbums', async () => ({ smartAlbums: [] }));
  t.mock.method(api, 'getTags', async () => ({ tags: [] }));
  t.mock.method(api, 'getMemories', async () => ({ memories: [] }));
  t.mock.method(api, 'getAiStatus', async () => null);
  let catalog!: ReturnType<typeof useCatalog>;
  let nav!: ReturnType<typeof useNavigation>;
  let overlay!: ReturnType<typeof useOverlay>;
  let selection!: ReturnType<typeof useSelectionActions>;
  function Probe() {
    nav = useNavigation();
    overlay = useOverlay();
    selection = useSelectionActions();
    return h('main', null, nav.sectionTitle, tools && h(TopBar), tools && h(QuickJump), tools && h(MobileSelectionBar), extra);
  }
  function Gate() {
    catalog = useCatalog();
    if (!catalog.authChecked || !catalog.authStatus?.authenticated) return null;
    return h(NavigationProvider, {
      key: catalog.authScope,
      children: h(SelectionProvider, { children: h(OverlayProvider, { children: h(Probe) }) }),
    });
  }
  await act(async () => root.render(h(CatalogProvider, { children: h(Gate) })));
  return { mount, window, api, streams, define, share, people, folders, status, get catalog() { return catalog; }, get nav() { return nav; },
    get overlay() { return overlay; }, get selection() { return selection; } };
}

test('transfer launch waits for the folder tree and redacts the inherited private target', async t => {
  const page = await gallery(t, '/?section=folderAlbum&libraryId=1&folderPath=Private%2FChild', [tree]);
  assert.equal(page.nav.activeFolder?.folderPath, 'Private/Child');
  assert.ok(page.catalog.privateSession);
  assert.equal(location.search, '?view=folderAlbum');
  const lock = t.mock.method(page.api, 'lockFolder', async () => ({ ok: true, libraries: [] }));
  await act(async () => page.overlay.handleLockFolder(1, 'Private/Child'));
  assert.deepEqual(lock.mock.calls[0].arguments, [{ libraryId: 1, folderPath: 'Private' }]);
  assert.equal(page.catalog.privacyRefreshNonce, 1);
});

test('redaction replaces an existing entry even when the navigation context is unchanged', async t => {
  const page = await gallery(t, '/?view=folderAlbum&lib=1', [{ ...tree, children: [] }]);
  assert.equal(location.search, '?view=folderAlbum&lib=1');
  const count = history.length;
  await act(async () => page.catalog.setFolderTrees([{ ...tree, isLocked: true, isUnlocked: true }]));
  assert.equal(location.search, '?view=folderAlbum');
  assert.equal(history.length, count);
  await act(async () => page.catalog.setAuthStatus(null));
  assert.equal(history.state, null);
  assert.equal(location.search, '');
});

test('foreign history neither seeds navigation nor survives a Back action', async t => {
  const foreign = { luminaNav: true, authScope: 'former', section: 'tag', activeTagPath: 'old-tag' };
  const page = await gallery(t, '/?view=tag&tag=old-tag', [tree], foreign);
  assert.equal(page.nav.section, 'all');
  assert.doesNotMatch(page.mount.textContent!, /old-tag/);
  assert.equal(location.search, '');
  await act(async () => {
    history.replaceState(foreign, '', '/?view=tag&tag=old-tag');
    page.window.dispatchEvent(new page.window.PopStateEvent('popstate', { state: foreign }));
  });
  assert.equal(location.search, '');
  assert.equal(history.state.authScope, page.catalog.authScope);
});

test('account replacement blocks a late mutation and cancellation of the new initial fetch', async t => {
  const page = await gallery(t, '/?view=tag&tag=old', [tree]);
  const old = page.catalog;
  const pending = Promise.withResolvers<void>();
  t.mock.method(page.api, 'renameFolderAlbum', async () => {
    await pending.promise;
    return { folderPath: 'old', libraries: [{ ...tree, libraryName: 'stale' }] };
  });
  const rename = page.nav.renameFolderAlbum(1, 'Private', 'old');
  await act(async () => old.setAuthStatus(auth(2)));
  assert.equal(location.search, '');
  const reads = page.folders.mock.callCount();
  await act(async () => {
    pending.resolve();
    await rename;
    old.refreshCatalog('all', { invalidatePending: true });
  });
  assert.equal(page.folders.mock.callCount(), reads);
  assert.equal(page.catalog.folderTrees[0]?.libraryName, 'Fixture');
});

test('SSE access changes invalidate a pending comparison and private selection even in the same account', async t => {
  const page = await gallery(t, '/', [tree]);
  const pending = Promise.withResolvers<void>();
  const detail = t.mock.method(page.api, 'getMediaDetail', async (id: number) => {
    await pending.promise;
    return { id, mediaType: 'photo' };
  });
  const compare = page.overlay.openCompareForIds([1, 2]);
  const before = page.catalog.privacyRefreshNonce;
  await act(async () => {
    page.streams.get('/api/system/events')!.dispatchEvent(new page.window.Event('access-changed'));
  });
  assert.ok(page.catalog.privacyRefreshNonce > before);
  await act(async () => { pending.resolve(); await compare; });
  assert.equal(page.overlay.compareItems, null);
  assert.equal(page.selection.loadedItemMapRef.current.size, 0);
  assert.equal(detail.mock.callCount(), 1);
});

test('locking via the settings modal does not wait on a second rules request', async t => {
  const { FolderPrivacyModal } = await import('../src/components/FolderPrivacyModal');
  const { api } = await import('../src/lib/api');
  const reads = t.mock.method(api, 'getFolderPrivacyRules', async () => { throw new Error('offline'); });
  t.mock.method(api, 'lockFolder', async () => ({ ok: true, libraries: [tree] }));
  const updated = t.mock.fn();
  const { mount } = await gallery(t, '/', [tree], null, false, h(FolderPrivacyModal, {
    open: true, onClose() {}, onUpdated: updated,
    target: { libraryId: 1, libraryName: 'Test', folderPath: 'Private', folderName: 'Private',
      isLocked: true, isUnlocked: true, exclusionScope: 'none' },
  }));
  await act(async () => [...mount.querySelectorAll('button')].find(b => b.textContent === '立即上锁')!.click());
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(updated.mock.callCount(), 1);
});

test('privacy writes are exclusive across settings rows and the folder header, with a fresh success notice', async t => {
  const { FolderPrivacySettingsPanel } = await import('../src/components/FolderPrivacySettingsPanel');
  const { useCatalog } = await import('../src/context/CatalogContext');
  const { useOverlay } = await import('../src/context/OverlayContext');
  const { api } = await import('../src/lib/api');
  const gate = Promise.withResolvers<void>();
  const rows = ['A', 'B'].map(folderPath => ({
    libraryId: 1, folderPath, libraryName: 'Fixture', isLocked: true, isUnlocked: true,
  }));
  t.mock.method(api, 'getFolderPrivacyRules', async () => ({ rules: rows, unlockedCount: 2 }));
  const writes = t.mock.method(api, 'lockFolder', async () => {
    await gate.promise;
    return { libraries: [{ ...tree, children: [] }] };
  });
  function Panel() {
    const catalog = useCatalog();
    const overlay = useOverlay();
    return h(FolderPrivacySettingsPanel, {
      folderTrees: catalog.folderTrees, onOpenFolderPrivacy() {}, onJumpToFolder() {},
      onTreesUpdated: overlay.refreshAfterPrivacyChange, onNotify: catalog.showToast,
      refreshNonce: catalog.privacyRefreshNonce,
    });
  }
  const page = await gallery(t, '/', [tree], null, false, h(Panel));
  const buttons = [...page.mount.querySelectorAll('button')].filter(b => b.textContent?.trim() === '上锁');
  assert.equal(buttons.length, 2);
  await act(async () => {
    page.catalog.showToast('old name');
    buttons[0].click();
    buttons[1].click();
    void page.overlay.handleLockFolder(1, 'B');
  });
  assert.equal(writes.mock.callCount(), 1);
  assert.ok(buttons.every(b => b.disabled));
  await act(async () => gate.resolve());
  assert.equal(page.catalog.privacyRefreshNonce, 1);
  assert.equal(page.catalog.privateSession, false);
  assert.deepEqual(page.catalog.toastStore.getSnapshot().map(x => x.message), ['已立即重新上锁']);
});

test('late privacy writes never change the next account, its toast, or its in-flight write', async t => {
  const page = await gallery(t, '/', [tree]);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const waits = [first, second];
  const lock = t.mock.method(page.api, 'lockFolder', async () => {
    await waits.shift()!.promise;
    return { libraries: [{ ...tree, children: [] }] };
  });
  await act(async () => { void page.overlay.handleLockFolder(1, 'Private'); });
  await act(async () => page.catalog.setAuthStatus(auth(2)));
  const current = page.catalog;
  await act(async () => {
    current.showToast('new account');
    void page.overlay.handleLockFolder(1, 'Private');
  });
  await act(async () => first.resolve());
  assert.equal(current.isCurrent(), true);
  assert.equal(page.catalog.privateSession, true);
  assert.deepEqual(page.catalog.toastStore.getSnapshot().map(x => x.message), ['new account']);
  await act(async () => { void page.overlay.handleLockFolder(1, 'Private'); });
  assert.equal(lock.mock.callCount(), 2);
  await act(async () => second.resolve());
  assert.equal(page.catalog.privateSession, false);
  assert.deepEqual(page.catalog.toastStore.getSnapshot().map(x => x.message), ['已立即重新上锁该隐私文件夹']);
});

test('storage lazy images refresh signatures when the credential changes', async t => {
  const { mount, root } = await createTestDom(t);
  const { StorageView } = await import('../src/components/StorageView');
  const { api } = await import('../src/lib/api');
  const { clearSessionProof } = await import('../src/lib/gallerySession');
  localStorage.setItem('lumina.session-proof.v1', 'synthetic-proof');
  t.mock.method(api, 'getStorage', async () => ({ byLibrary: [], largestItems: [{
    id: 42, filename: 'image.jpg', ext: 'jpg', fileSize: 100, mtimeMs: 11, takenAt: '2026-01-01',
  }] }));
  await act(async () => root.render(h(StorageView, {
    reloadToken: 1, onOpenLightbox() {}, onExportIds() {}, async onTrashIds() {},
  })));
  assert.match(mount.querySelector('img')!.src, /lumina_sig/);
  await act(async () => clearSessionProof());
  assert.doesNotMatch(mount.querySelector('img')!.src, /lumina_sig/);
});

function button(mount: HTMLElement, text: string) {
  const found = [...mount.querySelectorAll('button')].find(b =>
    b.textContent?.trim().includes(text) || b.getAttribute('aria-label')?.includes(text));
  assert.ok(found, text);
  return found;
}

test('search suggestions expire with the access boundary and are never reused while unlocked', async t => {
  const page = await gallery(t, '/', [tree], null, true);
  const input = page.mount.querySelector<HTMLInputElement>('[aria-label="搜索照片或文字"]')!;
  const show = () => act(async () => input.click());
  const hide = () => act(async () => { input.closest('form')!.dispatchEvent(
    new page.window.Event('submit', { bubbles: true, cancelable: true })); });
  await show();
  assert.match(page.mount.textContent!, /First/);
  await hide();
  await show();
  assert.equal(page.people.mock.callCount(), 2);
  page.people.mock.mockImplementation(async () => ({ people: [] }));
  await act(async () => page.overlay.refreshAfterPrivacyChange([{ ...tree, children: [] }]));
  await show();
  assert.doesNotMatch(page.mount.textContent!, /First/);
  await hide();
  await show();
  assert.equal(page.people.mock.callCount(), 3);
});

test('system share closes on a privacy change and cannot restart with an unlocked folder', async t => {
  const page = await gallery(t, '/?view=album&album=4', [{ ...tree, children: [] }], null, true);
  const pending = Promise.withResolvers<Response>();
  let signal: AbortSignal | undefined;
  page.define('fetch', async (_path: string, opts: RequestInit) => {
    signal = opts.signal ?? undefined;
    return pending.promise;
  });
  await act(async () => {
    page.selection.setSelectedIds(new Set([1]));
    page.overlay.setMobileSelectionSheet('more');
  });
  await act(async () => button(page.mount, '存相册 / 系统分享').click());
  assert.equal(signal?.aborted, false);
  await act(async () => page.catalog.setFolderTrees([tree]));
  assert.equal(signal?.aborted, true);
  assert.doesNotMatch(page.mount.textContent!, /存相册 \/ 系统分享/);
  await act(async () => pending.resolve(new Response('test')));
  assert.equal(page.share.mock.callCount(), 0);
});

test('opening triage from trash uses the inbox filter', async t => {
  const page = await gallery(t, '/?view=trash', [tree], null, true);
  await act(async () => { page.window.dispatchEvent(new page.window.Event('lumina:open-quick-jump')); });
  await act(async () => button(page.mount, '操作 · 快速挑片').click());
  assert.equal(page.overlay.triageOpen, true);
  assert.equal(page.nav.baseFilter.inboxOnly, true);
  assert.equal(page.nav.baseFilter.trashedOnly, undefined);
});

test('managing a hidden descendant uses the authoritative rule instead of its missing tree node', async t => {
  const page = await gallery(t, '/', [{ ...tree, children: [] }]);
  await act(async () => page.overlay.openFolderPrivacy(1, 'Private/Child', {
    libraryId: 1, libraryName: 'Fixture', folderPath: 'Private/Child', isLocked: true, isUnlocked: false,
    isExcluded: true, exclusionScope: 'global', lockUpdatedAt: null, updatedAt: '2026-01-01',
  }));
  assert.equal(page.overlay.folderPrivacyTarget?.isLocked, true);
  assert.equal(page.overlay.folderPrivacyTarget?.exclusionScope, 'global');
});

test('snapshot creation prevents closing and competing backup operations until completion', async t => {
  const { mount, root } = await createTestDom(t);
  const { BackupRestoreModal } = await import('../src/components/BackupRestoreModal');
  const { api } = await import('../src/lib/api');
  const pending = Promise.withResolvers<void>();
  t.mock.method(api, 'getBackupProgress', async () => ({ active: false }));
  t.mock.method(api, 'getBackupSummary', async () => ({
    backups: [], counts: { totalMedia: 0 }, cacheBytes: { total: 0 },
  }));
  t.mock.method(api, 'getDatabaseSnapshots', async () => ({ items: [] }));
  t.mock.method(api, 'createDatabaseSnapshot', async () => {
    await pending.promise;
    return { name: 'test' };
  });
  await act(async () => root.render(h(BackupRestoreModal, {
    open: true, onClose() {}, onRestored() {}, onNotify() {},
  })));
  await act(async () => button(mount, '创建完整快照').click());
  assert.ok(button(mount, '关闭窗口').disabled);
  assert.ok(button(mount, '创建整理数据备份').disabled);
  await act(async () => pending.resolve());
  assert.equal(button(mount, '关闭窗口').disabled, false);
  assert.equal(button(mount, '创建整理数据备份').disabled, false);
});

test('deleted library grants cannot satisfy the restricted member validation', async t => {
  const { mount, root } = await createTestDom(t);
  const { AdminSecurityModal } = await import('../src/components/AdminAuthModal');
  const { api } = await import('../src/lib/api');
  const admin = auth(5);
  t.mock.method(api, 'getUsers', async () => ({ users: [{
    username: 'visitor', displayName: 'Visitor', id: 9, role: 'viewer', allowedLibraryIds: [99], isActive: true,
  }] }));
  const update = t.mock.method(api, 'updateUser', async () => ({}));
  await act(async () => root.render(h(AdminSecurityModal, {
    open: true, authStatus: admin, libraries: [{
      id: 1, name: 'Test', rootPath: '', isReadonly: false, itemCount: 0, totalBytes: 0, lastScanAt: null, createdAt: '',
    }], onClose() {}, onUpdated() {},
  })));
  await act(async () => button(mount, '家庭成员与权限').click());
  await act(async () => button(mount, '编辑成员「visitor」').click());
  await act(async () => button(mount, '保存修改').click());
  assert.equal(update.mock.callCount(), 0);
  assert.match(mount.textContent!, /请至少勾选一个/);
});

test('a lock in another tab expires the same-account view even without an SSE account change', async t => {
  const page = await gallery(t, '/', [tree]);
  const old = page.catalog;
  page.folders.mock.mockImplementation(async () => ({ libraries: [{ ...tree, children: [] }] }));
  await act(async () => {
    page.window.dispatchEvent(new page.window.StorageEvent('storage', {
      key: 'lumina.folder-access.changed.v1', newValue: 'another-tab',
    }));
  });
  assert.equal(old.isCurrent(), false);
  assert.equal(page.catalog.privateSession, false);
  assert.equal(page.catalog.authScope, old.authScope);
  assert.equal(localStorage.getItem('lumina.folder-access.changed.v1'), null);
});

for (const key of ['lumina.folder-access.changed.v1', 'lumina.session-proof.v1']) {
  test(`a change to ${key} removes the gallery before checking auth and the new folder tree`, async t => {
    const page = await gallery(t, '/?section=folderAlbum&libraryId=1&folderPath=Private%2FChild', [tree]);
    const oldGallery = page.mount.querySelector('main')!;
    assert.equal(page.nav.activeFolder?.folderPath, 'Private/Child');
    const authRead = Promise.withResolvers<AuthStatusResponse>();
    const folderRead = Promise.withResolvers<{ libraries: LibraryFolderTree[] }>();
    page.status.mock.mockImplementation(() => authRead.promise);
    page.folders.mock.mockImplementation(() => folderRead.promise);
    await act(async () => {
      page.window.dispatchEvent(new page.window.StorageEvent('storage', { key, newValue: 'another-tab' }));
    });
    assert.equal(oldGallery.isConnected, false);
    assert.ok(!page.mount.querySelector('main'));
    assert.equal(location.search, '');
    await act(async () => authRead.resolve(auth(1)));
    assert.ok(!page.mount.querySelector('main'));
    await act(async () => {
      const entry = { luminaNav: true, authScope: page.catalog.authScope, section: 'tag', activeTagPath: 'old' };
      history.replaceState(entry, '', '/?view=tag&tag=old');
      page.window.dispatchEvent(new page.window.PopStateEvent('popstate', { state: entry }));
    });
    assert.equal(location.search, '');
    await act(async () => folderRead.resolve({ libraries: [{ ...tree, children: [] }] }));
    assert.ok(page.mount.querySelector('main'));
    assert.equal(page.nav.section, 'all');
    assert.equal(page.catalog.privateSession, false);
  });
}

test('external logout reaches the login screen without reloading any prior content', async t => {
  const page = await gallery(t, '/', [tree]);
  const reads = page.folders.mock.callCount();
  page.status.mock.mockImplementation(async () => ({ ...auth(1), authenticated: false, currentUser: null }));
  await act(async () => {
    page.window.dispatchEvent(new page.window.StorageEvent('storage', { key: 'lumina.session-proof.v1' }));
  });
  assert.ok(!page.mount.querySelector('main'));
  assert.ok(page.catalog.authChecked);
  assert.equal(page.catalog.authStatus?.authenticated, false);
  assert.equal(page.folders.mock.callCount(), reads);
});

test('a failed access refresh stays closed until recovery and ignores an older handshake', async t => {
  const page = await gallery(t, '/', [tree]);
  const older = Promise.withResolvers<AuthStatusResponse>();
  page.status.mock.mockImplementationOnce(() => older.promise);
  const changed = () => act(async () => {
    page.window.dispatchEvent(new page.window.StorageEvent('storage', { key: 'lumina.folder-access.changed.v1' }));
  });
  await changed();
  page.folders.mock.mockImplementationOnce(async () => { throw Error('folders offline'); });
  await changed();
  assert.ok(!page.mount.querySelector('main'));
  assert.match(page.catalog.authError!, /folders offline/);
  await act(async () => { await page.catalog.retryAuth(); });
  assert.ok(page.mount.querySelector('main'));
  await act(async () => older.resolve(auth(99)));
  assert.equal(page.catalog.authStatus?.currentUser?.id, 1);
});

test('a completed smart-album dialog from before a relock cannot navigate or replace current state', async t => {
  const page = await gallery(t, '/', [tree]);
  const save = page.nav.saveSmartAlbumResult;
  await act(async () => page.overlay.refreshAfterPrivacyChange([{ ...tree, children: [] }]));
  await act(async () => save([], 7));
  assert.equal(page.nav.section, 'all');
  assert.equal(page.nav.activeSmartAlbumId, null);
});

test('opening triage from a sealed folder switches away from its restricted filter', async t => {
  const page = await gallery(t, '/?view=folderAlbum&lib=1', [{ ...tree, children: [], isLocked: true, isUnlocked: false }], null, true);
  assert.ok(page.nav.activeFolderLockState);
  await act(async () => { page.window.dispatchEvent(new page.window.Event('lumina:open-quick-jump')); });
  await act(async () => button(page.mount, '操作 · 快速挑片').click());
  assert.equal(page.overlay.triageOpen, true);
  assert.equal(page.nav.baseFilter.inboxOnly, true);
  assert.equal(page.nav.baseFilter.libraryId, undefined);
});
