import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { createTestDom } from './fixtures/dom';

test('scan, AI, toast and search input update their own subscribers without rendering other catalog or navigation consumers', async (t) => {
  const { mount, root, window, define } = await createTestDom(t);
  const { CatalogProvider, useCatalog, useAiStatus, useScanProgress, useToasts } =
    await import('../src/context/CatalogContext');
  const {
    NavigationProvider,
    useNavigation,
    useNavigationWithCount,
    useNavigationActions,
    useSearchInput,
  } = await import('../src/context/NavigationContext');
  const { api } = await import('../src/lib/api');
  const { IDLE_SCAN } = await import('../src/hooks/useLibraryRealtime');
  const status = (processed: number) => ({
    tasks: {
      clip: { running: true, processed },
      face: { running: false },
      ocr: { running: false },
    },
  });
  const streams = new Map<string, EventTarget>();
  define(
    'EventSource',
    class extends window.EventTarget {
      constructor(url: string) {
        super();
        streams.set(new URL(url, window.location.href).pathname, this);
      }
      close() {
        for (const [key, stream] of streams) if (stream === this) streams.delete(key);
      }
    },
  );
  const emit = (url: string, event: string, data: unknown) => {
    const stream = streams.get(url);
    assert.ok(stream, url);
    stream.dispatchEvent(new window.MessageEvent(event, { data: JSON.stringify(data) }));
  };
  t.mock.method(api, 'getAuthStatus', async () => ({
    authenticated: true,
    authRequired: true,
    currentUser: { id: 1, role: 'admin', username: 'fixture', allowedLibraryIds: null },
  }));
  t.mock.method(api, 'getSystemInfo', async () => ({
    stats: { totalMedia: 3 },
    scan: IDLE_SCAN,
    diskLevel: 'ok',
  }));
  t.mock.method(api, 'getLibraries', async () => ({ libraries: [{ id: 1, name: 'Fixture' }] }));
  t.mock.method(api, 'getFolderAlbumTree', async () => ({ libraries: [] }));
  t.mock.method(api, 'getAlbums', async () => ({ albums: [] }));
  t.mock.method(api, 'getSmartAlbums', async () => ({ smartAlbums: [] }));
  t.mock.method(api, 'getTags', async () => ({ tags: [] }));
  t.mock.method(api, 'getMemories', async () => ({ memories: [] }));
  t.mock.method(api, 'getAiStatus', async () => status(0));

  const renders = { catalog: 0, navigation: 0, actions: 0, scan: 0, ai: 0, toast: 0, input: 0 };
  let catalog!: ReturnType<typeof useCatalog>;
  let nav!: ReturnType<typeof useNavigation>;
  function LibraryList() {
    renders.catalog++;
    catalog = useCatalog();
    return h('p', null, catalog.libraries[0]?.name);
  }
  function Filter() {
    renders.navigation++;
    nav = useNavigation();
    return h('p', null, nav.baseFilter.search);
  }
  function Actions() {
    renders.actions++;
    useNavigationActions();
    return null;
  }
  function Progress() {
    renders.scan++;
    return h('p', null, 'scan=' + useScanProgress().scannedFiles);
  }
  function Ai() {
    renders.ai++;
    return h('p', null, 'ai=' + useAiStatus()?.tasks.clip.processed);
  }
  function Toasts() {
    renders.toast++;
    return h(
      'p',
      null,
      useToasts()
        .map((item) => item.message)
        .join(','),
    );
  }
  function Search() {
    renders.input++;
    return h('p', null, 'draft=' + useSearchInput());
  }
  function Total() {
    const value = useNavigationWithCount();
    return h('p', null, value.countReady ? 'count=' + value.totalCount : 'pending');
  }
  await act(async () => {
    root.render(
      h(CatalogProvider, {
        children: h(NavigationProvider, {
          children: h(
            'main',
            null,
            h(LibraryList),
            h(Filter),
            h(Actions),
            h(Progress),
            h(Ai),
            h(Toasts),
            h(Search),
            h(Total),
          ),
        }),
      }),
    );
  });
  assert.match(mount.textContent!, /Fixture/);
  await act(async () => nav.setTotalCount(3));
  assert.match(mount.textContent!, /count=3/);
  const initial = { ...renders };
  for (let i = 1; i <= 4; i++) {
    await act(async () =>
      emit('/api/system/events', 'progress', { ...IDLE_SCAN, status: 'scanning', scannedFiles: i }),
    );
    await act(async () => emit('/api/ai/events', 'status', status(i)));
  }
  await act(async () => catalog.showToast('saved'));
  for (const text of ['s', 'su', 'sun', 'suns', 'sunse', 'sunset'])
    await act(async () => nav.setSearchInput(text));
  assert.match(mount.textContent!, /scan=4ai=4saveddraft=sunset/);
  assert.match(mount.textContent!, /pending/);
  assert.ok(!nav.baseFilter.search);
  const updates = Object.fromEntries(
    Object.entries(renders).map(([name, count]) => [
      name,
      count - initial[name as keyof typeof renders],
    ]),
  );
  t.diagnostic(JSON.stringify(updates));
  assert.deepEqual(updates, {
    catalog: 0,
    navigation: 0,
    actions: 0,
    scan: 4,
    ai: 4,
    toast: 1,
    input: 6,
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  assert.equal(nav.baseFilter.search, 'sunset');
  assert.equal(renders.navigation - initial.navigation, 1);
  assert.equal(renders.actions, initial.actions);
  assert.match(mount.textContent!, /pending/);
  await act(async () => nav.setTotalCount(1));
  assert.match(mount.textContent!, /count=1/);
  await act(async () => nav.setSearchInput('other'));
  assert.match(mount.textContent!, /pending/);
  await act(async () => nav.setSearchInput('sunset'));
  assert.match(mount.textContent!, /count=1/);
  await act(async () => nav.clearFilters());
  assert.ok(!nav.baseFilter.search);
  await act(async () => catalog.bumpPrivacyRefresh());
  assert.doesNotMatch(mount.textContent!, /saved/);
  await act(async () => catalog.showToast('short-lived', { durationMs: 25 }));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
  assert.doesNotMatch(mount.textContent!, /short-lived/);
  const oldStream = streams.get('/api/system/events')!;
  await act(async () => catalog.setAuthStatus(null));
  await act(async () => catalog.resetRealtimeState());
  await act(async () => {
    oldStream.dispatchEvent(
      new window.MessageEvent('progress', {
        data: JSON.stringify({ ...IDLE_SCAN, scannedFiles: 999 }),
      }),
    );
  });
  assert.match(mount.textContent!, /scan=0ai=undefined/);
});
