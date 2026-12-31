import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h, type ComponentProps } from 'react';
import { mediaWithoutTags, selectedTag, typedTag } from '../src/lib/tagEdits';
import type { BatchActionRequest, TagItem } from '../src/lib/types';
import { setupAlbum } from './fixtures/album';
import { photo } from './fixtures/media';

const shared: TagItem = { id: 1, path: 'Trips/2026', itemCount: 4, createdAt: '', color: null };
const personal: TagItem = { ...shared, id: 2, space: 'personal' };
const protectedTag: TagItem = { ...shared, id: 3, space: 'protected' };
const tags = [shared, personal, protectedTag];

test('tag edits use exact identities on new servers, retaining path compatibility only for old or new names', () => {
  assert.deepEqual(selectedTag(shared, false), { tagPath: shared.path });
  for (const tag of tags) {
    assert.deepEqual(selectedTag(tag, true), { tagId: tag.id, expectedTagPath: tag.path });
  }
  assert.deepEqual(selectedTag(personal, false), { tagId: 2, expectedTagPath: shared.path });
  assert.ok(typedTag('/Trips//2026/', tags, true).error);
  assert.deepEqual(typedTag('Trips/2026', [personal], true).edit, { tagId: 2, expectedTagPath: shared.path });
  assert.deepEqual(typedTag(' /Summer//Paris/ ', tags, true).edit, { tagPath: 'Summer/Paris' });
  const detail = { ...photo(10), tags };
  assert.equal('tags' in mediaWithoutTags(detail), false);
  assert.equal(detail.tags.length, 3);
});

test('desktop tag picker distinguishes same-space duplicates and cannot submit an ambiguous name', async t => {
  const { root, mount, window } = await setupAlbum(t);
  const { TagPickerContent } = await import('../src/components/shared/SelectionPickers');
  const apply = t.mock.fn();
  await act(async () => root.render(h(TagPickerContent, {
    variant: 'popover', tags: [...tags, { ...protectedTag, id: 4 }], tagSpacesSupported: true, onApplyTag: apply,
  })));
  const input = mount.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, shared.path);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  assert.match(mount.textContent!, /多个同名标签/);
  await act(async () => input.form!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
  assert.equal(apply.mock.callCount(), 0);
  const click = (label: string) => act(async () => {
    [...mount.querySelectorAll('button')].find(node => node.textContent?.includes(label))!.click();
  });
  await click('移除标签');
  await click('受保护 · Trips/2026 #4');
  assert.deepEqual(apply.mock.calls[0].arguments, ['removeTag', { tagId: 4, expectedTagPath: shared.path }]);
});

test('context menu targets the clicked selection and never replays an old tag choice after access changes', async t => {
  const { root, mount, api, define } = await setupAlbum(t);
  const { CatalogProvider, useCatalog } = await import('../src/context/CatalogContext');
  const { NavigationProvider } = await import('../src/context/NavigationContext');
  const { SelectionProvider, useSelectionActions } = await import('../src/context/SelectionContext');
  const { OverlayProvider, useOverlay } = await import('../src/context/OverlayContext');
  const { MobileSelectionBar } = await import('../src/components/MobileSelectionBar');
  const writes: BatchActionRequest[] = [];
  t.mock.method(api, 'getTags', async () => ({ tags, tagSpacesSupported: true }));
  define('fetch', async (url: string, request: RequestInit) => {
    assert.equal(url, '/api/media/batch');
    writes.push(JSON.parse(String(request.body)));
    return Response.json({ ok: true, affected: 2, stats: {} });
  });
  let overlay!: ReturnType<typeof useOverlay>;
  let selection!: ReturnType<typeof useSelectionActions>;
  let catalog!: ReturnType<typeof useCatalog>;
  function Probe() {
    catalog = useCatalog();
    overlay = useOverlay();
    selection = useSelectionActions();
    return h(MobileSelectionBar);
  }
  await act(async () => root.render(h(CatalogProvider, { children: h(NavigationProvider, {
    children: h(SelectionProvider, { children: h(OverlayProvider, { children: h(Probe) }) }),
  }) })));
  await act(async () => overlay.setContextMenu({
    kind: 'media', x: 2, y: 2, item: photo(10), orderedItems: [], targetIds: [10, 12],
  }));
  const entry = overlay.contextMenuView!.entries.find(item => item.type === 'item' && item.label.includes('标签'));
  assert.ok(entry?.type === 'item');
  await act(async () => { overlay.setContextMenu(null); entry.onClick(); });
  assert.match(mount.textContent!, /整理标签 · 2 项/);
  await act(async () => {
    [...mount.querySelectorAll('button')].find(node => node.textContent?.includes('个人 · Trips/2026'))!.click();
  });
  assert.deepEqual(writes, [{
    action: 'addTag', mediaIds: [10, 12], tagId: 2, expectedTagPath: shared.path, requireAll: true,
  }]);
  const stale = selection.runBatchOnIds;
  await act(async () => catalog.bumpPrivacyRefresh());
  await act(async () => stale([10], 'addTag', selectedTag(personal, true)));
  assert.equal(writes.length, 1);
});

test('single-photo drawer adds or removes only the chosen tag, with read-only labels for viewers', async t => {
  const { root, mount, window } = await setupAlbum(t);
  const { LightboxInfoDrawer } = await import('../src/components/lightbox/LightboxInfoDrawer');
  const apply = t.mock.fn(async () => {});
  const show = (readOnly: boolean) => act(async () => root.render(h(LightboxInfoDrawer, {
    detail: { ...photo(10), tags: [shared, personal], faces: [], albums: [], notes: '', gpsLat: null, gpsLng: null },
    albums: [], folderTrees: [], tags, tagSpacesSupported: true, readOnly, onApplyBatch: apply,
  } as unknown as ComponentProps<typeof LightboxInfoDrawer>)));
  await show(false);
  await act(async () => mount.querySelector<HTMLButtonElement>('[aria-label="移除标签「个人 · Trips/2026」"]')!.click());
  const existing = mount.querySelector<HTMLSelectElement>('[aria-label="添加已有标签"]')!;
  assert.equal(existing.options.length, 2);
  await act(async () => {
    existing.value = '3';
    existing.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
  assert.deepEqual(apply.mock.calls.map(call => call.arguments), [
    ['removeTag', { tagId: 2, expectedTagPath: shared.path }],
    ['addTag', { tagId: 3, expectedTagPath: shared.path }],
  ]);
  await show(true);
  assert.match(mount.textContent!, /个人 · Trips\/2026/);
  assert.ok(!mount.querySelector('[aria-label^="移除标签"], [aria-label="添加已有标签"]'));
});

test('import only suggests public names, never a private or protected tag', async t => {
  const { root, mount } = await setupAlbum(t);
  const { CatalogProvider } = await import('../src/context/CatalogContext');
  const { UploadQueueProvider, useUploadQueue } = await import('../src/context/UploadQueueContext');
  const { ImportAssignment } = await import('../src/components/ImportAssignment');
  let queue!: ReturnType<typeof useUploadQueue>;
  function Probe() {
    queue = useUploadQueue();
    return h(ImportAssignment, {
      tags: [shared, { ...personal, path: 'mine' }, { ...protectedTag, path: 'sealed' }],
      tagDraft: '', setTagDraft() {}, isAdmin: false, disabled: false, flatAlbums: [],
    });
  }
  await act(async () => root.render(h(CatalogProvider, { children: h(UploadQueueProvider, { children: h(Probe) }) })));
  assert.doesNotMatch(mount.textContent!, /mine|sealed/);
  await act(async () => [...mount.querySelectorAll('button')].find(node => node.textContent?.includes(shared.path))!.click());
  assert.deepEqual(queue.assignTagPaths, [shared.path]);
});
