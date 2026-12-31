import assert from 'node:assert/strict';
import { test, type Mock, type TestContext } from 'node:test';
import { act, createElement as h } from 'react';
import { setupAlbum } from './fixtures/album';
import { buildFilterQuery, api } from '../src/lib/api';
import { decodeNavFromSearch } from '../src/lib/navUrl';
import { intersectToolbarFilter } from '../src/lib/timelineFilter';
import type { ExportRequest, MediaFilterParams, TagItem } from '../src/lib/types';

const tag = (id: number, path: string, space?: TagItem['space']): TagItem =>
  ({ id, path, color: null, createdAt: '2026-01-01', itemCount: 1, space });
const tags = [
  tag(1, '旅行'), tag(2, '旅行', 'personal'), tag(3, '旅行', 'protected'),
  tag(4, '旅行', 'protected'), tag(5, '旅行/京都', 'personal'), tag(6, '私人', 'personal'),
  tag(7, '旅行/海边', 'protected'),
];

async function mountTags(t: TestContext, spaces = true, search = '') {
  const { mount, root, window } = await setupAlbum(t);
  window.history.replaceState(null, '', '/' + search);
  const { CatalogProvider, useCatalog } = await import('../src/context/CatalogContext');
  const { NavigationProvider, useNavigation } = await import('../src/context/NavigationContext');
  const { OverlayProvider } = await import('../src/context/OverlayContext');
  const { SelectionProvider } = await import('../src/context/SelectionContext');
  const { ConfirmationProvider } = await import('../src/components/shared/Confirmation');
  const { SidebarTagTree } = await import('../src/components/sidebar/SidebarTagTree');
  const { SmartAlbumModal } = await import('../src/components/SmartAlbumModal');
  const { TopBar } = await import('../src/components/TopBar');
  const { QuickJump } = await import('../src/components/QuickJump');
  const read = api.getTags as Mock<typeof api.getTags>;
  read.mock.mockImplementation(async () => spaces
    ? { tags, tagSpacesSupported: true } : { tags: [tags[0]] });
  t.mock.method(api, 'getPeople', async () => ({ people: [] }));
  t.mock.method(api, 'getLocations', async () => ({ cities: [] }));
  t.mock.method(api, 'getTimelineBuckets', async () => ({ totalCount: 2 }));
  let catalog!: ReturnType<typeof useCatalog>;
  let nav!: ReturnType<typeof useNavigation>;
  let seed: MediaFilterParams | undefined;
  function Probe() {
    catalog = useCatalog();
    nav = useNavigation();
    return h('main', null, h(SidebarTagTree), h(TopBar), h(QuickJump),
      seed && h(SmartAlbumModal, { open: true, editing: null, initialFilter: seed, tags: catalog.tags, onClose() {}, onSaved() {} }));
  }
  const render = (filter?: MediaFilterParams) => act(async () => {
    seed = filter;
    root.render(h(CatalogProvider, { children: h(ConfirmationProvider, { children: h(NavigationProvider, {
      children: h(SelectionProvider, { children: h(OverlayProvider, { children: h(Probe) }) }),
    }) }) }));
  });
  await render();
  const button = (label: string) => {
    const result = [...document.querySelectorAll('button')].find(b =>
      b.getAttribute('aria-label') === label || b.textContent?.trim() === label);
    assert.ok(result, label);
    return result;
  };
  const click = (label: string) => act(async () => button(label).click());
  const enterName = async (name: string) => {
    const field = mount.querySelector<HTMLInputElement>('input[placeholder="如：旅行/京都"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, name);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  };
  return { mount, window, render, click, button, enterName, read, get catalog() { return catalog; }, get nav() { return nav; } };
}

test('tag identities survive same-name navigation, history, subtree rename and confirmed deletion', async t => {
  const page = await mountTags(t);
  await page.click('受保护 · 旅行 #3');
  assert.deepEqual(page.nav.baseFilter, { tagId: 3 });
  await page.click('受保护 · 旅行 #4');
  assert.deepEqual(page.nav.baseFilter, { tagId: 4 });
  await page.click('展开 受保护 · 旅行 · 子标签');
  assert.deepEqual(page.nav.baseFilter, { tagId: 4 });
  assert.equal(page.mount.querySelectorAll('[aria-label="受保护 · 旅行/海边"]').length, 1);
  await page.click('受保护 · 旅行/海边');
  assert.deepEqual(page.nav.baseFilter, { tagId: 7 });
  await page.click('个人 · 旅行');
  const saved = history.state;
  assert.equal(saved.activeTagPath, null);
  assert.equal(location.search, '?view=tag&tagId=2');
  assert.equal(page.nav.sectionTitle, '个人 · 旅行');
  await page.click('共享 · 旅行');
  assert.deepEqual(page.nav.baseFilter, { tagId: 1 });
  await act(async () => {
    history.replaceState(saved, '', '/?view=tag&tagId=2');
    window.dispatchEvent(new page.window.PopStateEvent('popstate', { state: saved }));
  });
  assert.deepEqual(page.nav.baseFilter, { tagId: 2 });
  await page.click('展开 个人 · 旅行');
  await page.click('个人 · 旅行/京都');
  const renamed = tags.map(row => row.space === 'personal' ? { ...row, path: row.path.replace('旅行', '游记') } : row);
  t.mock.method(api, 'updateTag', async () => ({ tags: renamed }));
  await act(async () => { await page.nav.renameTag(2, '游记'); });
  assert.equal(page.nav.activeTagPath, '游记/京都');
  assert.deepEqual(page.nav.baseFilter, { tagId: 5 });
  const version = 'a'.repeat(64);
  t.mock.method(api, 'previewCollectionDeletion', async () => ({
    id: 2, title: '游记', childCount: 1, mediaCount: 2, shareCount: 0, version,
  }));
  const remove = t.mock.method(api, 'deleteTag', async () => ({ tags: renamed.filter(tag => tag.id !== 2 && tag.id !== 5) }));
  await act(async () => { void page.nav.deleteTag(2); });
  assert.match(document.body.textContent!, /个人 · 游记/);
  await page.click('继续');
  await page.click('确认删除');
  assert.deepEqual(remove.mock.calls[0].arguments, [2, version, true]);
  assert.equal(page.nav.section, 'all');
  await page.click('共享 · 旅行');
  assert.deepEqual(page.nav.baseFilter, { tagId: 1 });
});

test('creation requires explicit support, preserves a rejected private draft and never retries as shared', async t => {
  const page = await mountTags(t);
  let reject = true;
  const create = t.mock.method(api, 'createTag', async () => {
    if (reject) throw new Error('unavailable');
    return { id: 8, tags: [...tags, tag(8, '个人计划', 'personal')] };
  });
  await page.click('新建标签');
  const scope = page.mount.querySelector<HTMLSelectElement>('select:has(option[value="personal"])')!;
  await act(async () => { scope.value = 'personal'; scope.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.enterName('个人计划');
  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(create.mock.calls[0].arguments, ['个人计划', undefined, 'personal']);
  assert.equal(scope.value, 'personal');
  assert.equal(page.mount.querySelector<HTMLInputElement>('input[placeholder="如：旅行/京都"]')!.value, '个人计划');
  reject = false;
  await page.enterName('个人计划');
  await page.click('个人 · 个人计划');
  assert.deepEqual(page.nav.baseFilter, { tagId: 8 });
  await page.click('新建标签');
  await page.enterName('共享计划');
  assert.deepEqual(create.mock.calls[2].arguments, ['共享计划', undefined, 'shared']);
});

test('a relock immediately invalidates names and a late tag read or rename cannot restore them', async t => {
  const page = await mountTags(t);
  await page.click('个人 · 私人');
  const rename = Promise.withResolvers<void>();
  t.mock.method(api, 'updateTag', async () => {
    await rename.promise;
    return { tags: [tag(6, '过期名称', 'personal')] };
  });
  const old = page.nav.renameTag(6, '过期名称');
  const fresh = Promise.withResolvers<{ tags: TagItem[]; tagSpacesSupported: boolean }>();
  const stale = Promise.withResolvers<{ tags: TagItem[]; tagSpacesSupported: boolean }>();
  page.read.mock.mockImplementationOnce(() => stale.promise);
  await act(async () => page.catalog.refreshCatalog('tags'));
  page.read.mock.mockImplementationOnce(() => fresh.promise);
  await act(async () => page.catalog.refreshCatalog('folderLocked', { invalidatePending: true }));
  assert.deepEqual(page.catalog.tags, []);
  assert.deepEqual(page.nav.baseFilter, { matchNone: true });
  assert.equal(page.nav.activeTagPath, null);
  // This is the same invalidation boundary used after a 423 response.
  await act(async () => page.catalog.completePrivacyRefresh('已重新上锁', false));
  await act(async () => {
    stale.resolve({ tags, tagSpacesSupported: true });
    rename.resolve();
    await old;
  });
  assert.deepEqual(page.catalog.tags, []);
  assert.doesNotMatch(page.mount.textContent!, /私人|过期名称/);
  await act(async () => fresh.resolve({ tags: [tags[0]], tagSpacesSupported: true }));
  assert.deepEqual(page.nav.baseFilter, { matchNone: true });
  assert.equal(page.catalog.tags.length, 1);
});

test('a legacy service keeps path navigation and cannot receive personal names from a saved ID', async t => {
  const page = await mountTags(t, false, '?view=tag&tagId=2&tag=private');
  assert.deepEqual(page.nav.baseFilter, { matchNone: true });
  assert.equal(page.nav.activeTagPath, null);
  const create = t.mock.method(api, 'createTag', async () => ({ id: 8, tags: [tags[0], tag(8, '新标签')] }));
  await act(async () => { assert.equal(await page.catalog.createTag('个人计划', 'personal'), false); });
  await page.click('新建标签');
  assert.equal(page.mount.querySelector('option[value="personal"]'), null);
  await page.enterName('新标签');
  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(create.mock.calls[0].arguments, ['新标签', undefined, undefined]);
  await page.click('新标签');
  assert.deepEqual(page.nav.baseFilter, { tagPath: '新标签' });
});

test('search, quick jump and shared smart albums respect the selected space', async t => {
  const page = await mountTags(t);
  await act(async () => page.mount.querySelector<HTMLInputElement>('[aria-label="搜索照片或文字"]')!.click());
  await page.click('标签 · 个人 · 旅行');
  assert.equal(page.nav.baseFilter.tagId, 2);
  assert.equal(page.nav.baseFilter.tagPath, undefined);
  assert.match(page.mount.textContent!, /个人标签仅可临时筛选/);
  await page.click('移除条件 个人 · 旅行');
  assert.equal(page.nav.baseFilter.tagId, undefined);
  await act(async () => { window.dispatchEvent(new Event('lumina:open-quick-jump')); });
  await page.click('标签 · 受保护 · 旅行 #4');
  assert.equal(page.nav.baseFilter.tagId, 4);
  await page.render({ tagId: 6 });
  assert.match(document.body.textContent!, /个人标签或已失效/);
  assert.ok(![...document.querySelectorAll('option')].some(o => o.value === '私人'));
  await page.render({ tagId: 4 });
  assert.equal(document.querySelector<HTMLOptionElement>('option[value="旅行"]')!.selected, true);
  assert.equal(document.querySelectorAll('option[value="旅行"]').length, 1);
  assert.match(document.body.textContent!, /请确认按路径匹配后再预览/);
  const change = document.querySelector<HTMLInputElement>('[aria-live="polite"] input[type="checkbox"]')!;
  assert.equal(change.checked, false);
  await act(async () => change.click());
  assert.doesNotMatch(document.body.textContent!, /请确认按路径匹配后再预览/);
  assert.match(document.body.textContent!, /正在计算匹配数/);
});

test('new tag routes separate identity edits from legacy path writes and never retry incompatible requests', async t => {
  const calls: [string, string, unknown][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push([options.method ?? 'GET', url, options.body ? JSON.parse(String(options.body)) : undefined]);
    return Response.json({}, { status: url === '/api/tags/spaces' ? 404 : 200 });
  });
  await api.getTags();
  await assert.rejects(api.createTag('私人', undefined, 'personal'), /404/);
  await api.updateTag(6, { path: '新名' }, true);
  await api.previewCollectionDeletion('tags', 6, true);
  await api.deleteTag(6, 'a/b', true);
  assert.deepEqual(calls, [
    ['GET', '/api/tags?spaces=1', undefined],
    ['POST', '/api/tags/spaces', { path: '私人', space: 'personal' }],
    ['PATCH', '/api/tags/spaces/6', { path: '新名' }],
    ['GET', '/api/tags/spaces/6/delete-preview', undefined],
    ['DELETE', '/api/tags/spaces/6?expectedVersion=a%2Fb', undefined],
  ]);
  assert.equal(buildFilterQuery({ tagId: 6, tagPath: '私人' }), '?matchNone=1&requireTagId=1&tagId=6');
  assert.equal(intersectToolbarFilter({ tagId: 1 }, { tagId: 2 }).matchNone, true);
  assert.equal(decodeNavFromSearch('?view=tag&tagId=bad&tag=name'), null);
});

test('timeline and export filters stay empty on older servers and never opt conflicts into matching', async t => {
  const urls: string[] = [];
  const exports: ExportRequest[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (options.body) exports.push(JSON.parse(String(options.body)));
    else urls.push(url);
    return Response.json({});
  });
  for (const matchNone of [false, true]) {
    const filter = { tagId: 6, tagPath: '私人', matchNone, favoriteOnly: true };
    const body: ExportRequest = { scope: 'filter', filter, quality: 'original', preserveFolders: true, includeLiveVideo: true };
    await api.getTimelineSelection(filter);
    await api.getTimelineItemsByIds([1], filter);
    await api.getTimelineBuckets(filter);
    await api.getBucketMedia('2026-01', filter);
    await api.prepareZipExport(body);
    await api.executeLocalExport(body);
    assert.equal(urls.length, 4);
    for (const url of urls.splice(0)) {
      const params = new URL(url, 'https://fixture.test').searchParams;
      assert.equal(params.get('tagId'), '6');
      assert.equal(params.has('tagPath'), false);
      assert.equal(params.get('matchNone'), '1');
      assert.equal(params.get('requireTagId'), matchNone ? null : '1');
    }
    assert.equal(exports.length, 2);
    for (const sent of exports.splice(0)) {
      assert.deepEqual(sent.filter, { tagId: 6, favoriteOnly: true, matchNone: true, ...(!matchNone && { requireTagId: true }) });
    }
    assert.deepEqual(filter, { tagId: 6, tagPath: '私人', matchNone, favoriteOnly: true });
  }
  const conflict = { tagPath: 'old', matchNone: true, requireTagId: true };
  await api.prepareZipExport({ scope: 'filter', filter: conflict, quality: 'original', preserveFolders: true, includeLiveVideo: true });
  assert.deepEqual(exports[0].filter, { tagPath: 'old', matchNone: true });
  assert.equal(buildFilterQuery(conflict), '?matchNone=1&tagPath=old');
  assert.equal(buildFilterQuery({ tagPath: 'old' }), '?tagPath=old');
  assert.equal(buildFilterQuery({ matchNone: true }), '?matchNone=1');
  assert.equal(buildFilterQuery({ tagId: 0 }).includes('requireTagId'), false);
});
