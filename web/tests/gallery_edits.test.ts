import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { createTestDom } from './fixtures/dom';
import { photo } from './fixtures/media';
import { initialAdjustments } from '../src/lib/mobileSync';
import type { MediaItem } from '../src/lib/types';

const noop = () => {};

test('theme initialization runs before app mounting without an inline script', async t => {
  const { window } = await createTestDom(t);
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const html = new window.DOMParser().parseFromString(page, 'text/html');
  assert.equal(html.querySelector('script:not([src])'), null);
  assert.ok(html.head.querySelector('script[src="/theme-init.js"]:not([async]):not([defer])'));
  localStorage.setItem('lumina_prefs_v1', JSON.stringify({themeMode:'oled',tileStyle:'sharp'}));
  await import(new URL('../public/theme-init.js', import.meta.url).href);
  assert.equal(document.documentElement.dataset.theme, 'oled');
  assert.equal(document.documentElement.dataset.tileStyle, 'sharp');
});

test('zoomed comparison preserves a vertical pointer drag on the preview', async t => {
  const { root, mount, define } = await createTestDom(t);
  define('ResizeObserver', class { observe() {} disconnect() {} });
  const { api } = await import('../src/lib/api');
  const { CompareModal } = await import('../src/components/CompareModal');
  t.mock.method(api, 'getMediaDetail', async () => ({}));
  await act(async () => root.render(h(CompareModal, {
    open:true, items:[photo(1),photo(2)], onClose:noop, onChoose:noop, onTrashed:noop,
    filter:{}, reviewBackHandler:{current:null},
  })));
  const images = Array.from(mount.querySelectorAll('img'));
  const pane = images[0].parentElement!;
  await act(async () => { pane.dispatchEvent(new MouseEvent('dblclick', {bubbles:true})); });
  await act(async () => {
    for (const [type, y] of [['pointerdown',20],['pointermove',57],['pointerup',57]] as const) {
      pane.dispatchEvent(new PointerEvent(type,{bubbles:true, pointerId:1, button:0, clientY:y}));
    }
  });
  assert.deepEqual(images.map(image => image.style.transform), Array(2).fill('translate(0px, 37px) scale(2.5)'));
});

test('a similar group reopens with the latest favorite mark and preserves visual ordering', async t => {
  const { root, mount } = await createTestDom(t);
  const { api } = await import('../src/lib/api');
  const { DuplicatesView } = await import('../src/components/DuplicatesView');
  t.mock.method(api, 'getDuplicates', async () => ({groups:[]}));
  t.mock.method(api, 'getSimilar', async () => ({groups:[{groupId:'g', count:2,items:[photo(1),photo(2)]}]}));
  let shown: MediaItem[] = [];
  const render = (patch: boolean) => act(async () => root.render(h(DuplicatesView,{
    reloadToken:0, inlineMutation:patch ? {id:2,type:'patch',seq:1,patch:{isFavorite:true}} : null,
    onOpenLightbox:noop, onCompareItems:items => {shown = items;}, onTrashIds:async () => {}, onExportIds:noop,
  })));
  const click = (label: string) => act(async () => {
    Array.from(mount.querySelectorAll('button')).find(el => el.textContent?.includes(label))!.click();
  });
  await render(false);
  await click('相似连拍挑图');
  await render(true);
  await click('并排放大对比挑图');
  assert.deepEqual(shown.map(row => [row.id,row.isFavorite]), [[1,false],[2,true]]);
});

test('a fresh adjustment draft waits for the current revision during a reload', async t => {
  const { root, mount, define, window } = await createTestDom(t);
  define('Image', window.Image);
  const { LightboxAdjust } = await import('../src/components/lightbox/LightboxAdjust');
  const render = (loading: boolean, revision: number) => act(async () => {
    const value = {...initialAdjustments, exposure:revision / 10};
    root.render(h(LightboxAdjust, {
      resource:{loading, reload:noop, error:undefined, data:{
        photo:photo(1), entry:{item:1,kind:'adjust',revision,payload:JSON.stringify(value)}, readonly:false,value,
      }},
      busy:false, setBusy:noop, cancel:noop, saved:noop,
    }));
  });
  const input = () => mount.querySelector<HTMLInputElement>('[aria-label="曝光"]');
  await render(true,1);
  assert.equal(input(), null);
  await render(false,2);
  assert.equal(input()!.value, '0.2');
});

test('batch time offset keeps a sign-only edit and never submits it as zero', async t => {
  const { root, mount } = await createTestDom(t);
  const { api } = await import('../src/lib/api');
  const { BatchDateModal } = await import('../src/components/BatchDateModal');
  t.mock.method(api, 'previewBatchDate', async () => ({sampleItem:photo(1),expectedEditPages:['test']}));
  const offsets: number[] = [];
  t.mock.method(api, 'batchDate', async ({offsetMinutes}:{offsetMinutes:number}) => {
    offsets.push(offsetMinutes);
    return {affected:1};
  });
  await act(async () => root.render(h(BatchDateModal, {open:true,mediaIds:[1],onClose:noop,onSaved:noop})));
  const hours = mount.querySelectorAll<HTMLInputElement>('form input')[1];
  const input = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(hours,value);
    hours.dispatchEvent(new Event('input', {bubbles:true}));
  });
  const submit = () => act(async () => mount.querySelector<HTMLButtonElement>('button[type=submit]')!.click());
  await input('');
  assert.equal(hours.value, '');
  await input('-');
  assert.equal(hours.value, '-');
  await submit();
  assert.deepEqual(offsets, []);
  await input('-12');
  await submit();
  assert.deepEqual(offsets, [-720]);
});

test('failed Shift selections preserve the original fallback bucket and clearing removes the anchor', async t => {
  const { root, mount, define } = await createTestDom(t);
  define('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  const { api } = await import('../src/lib/api');
  const { VirtualTimeline } = await import('../src/components/VirtualTimeline');
  const months = ['2026-05','2026-04','2026-03'];
  const buckets = months.map(bucket => ({bucket, count:1, photoCount:1, videoCount:0, latestTakenAtTs:1, earliestTakenAtTs:1}));
  t.mock.method(api,'getTimelineSkeleton',async () => ({
    header:{version:1, mode:'fallback',totalCount:3,buckets},
    ids:new Uint32Array(), ratios:new Uint16Array(),
  }));
  t.mock.method(api,'getBucketMedia',async (monthBucket:string) => ({
    items:[photo(months.indexOf(monthBucket)+1,{monthBucket})],
  }));
  const spans: string[][] = [];
  t.mock.method(api,'getTimelineSelection',async (_filter:unknown, range:string[]) => {
    spans.push(range);
    if (spans.length === 1) throw new Error('retry');
    return {buckets:months.map((bucket,i) => ({bucket,ids:[i+1]}))};
  });
  const render = (ids: number[]) => act(async () => root.render(h(VirtualTimeline,{
    filter:{},density:'standard',reloadToken:0,selectedIds:new Set(ids),
    onToggleSelect:noop,onSelectMultiple:noop,onOpenLightbox:noop,
  })));
  const select = (id: number, shiftKey: boolean) => act(async () => {
    const button = mount.querySelector('[data-tile-id="' + id + '"]');
    assert.ok(button);
    button.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,shiftKey}));
  });
  await render([]);
  await select(1,false);
  await render([1]);
  await select(2,true);
  await select(3,true);
  await render([]);
  await select(2,true);
  assert.deepEqual(spans, [[months[0],months[1]], [months[0],months[2]], [months[1],months[1]]]);
});

test('compressed arrow navigation uses logical row coordinates and leaves native scrolling alone', async t => {
  const { root, mount, window } = await createTestDom(t);
  const { TimelineCanvas } = await import('../src/components/timeline/TimelineCanvas');
  const { buildStaticSkeleton } = await import('../src/lib/timelineLayoutEngine');
  const items = [photo(1),photo(2)];
  const rows = items.map((item,i) => ({id:item.id,globalIndex:i,top:18_000_000 + i*112,left:0,width:100,height:100}));
  const requested: number[][] = [];
  window.HTMLElement.prototype.scrollIntoView = () => assert.fail('native scroll would overshoot');
  await act(async () => root.render(h(TimelineCanvas, {
    canvasRef:{current:null},totalCanvasHeight:16_000_000,canvasOffset:12_000_000,compressed:true,
    revealTile:(top,height) => requested.push([top,height]),headerHeight:44,marqueeRect:null,
    isFullSkeletonMode:true,skeleton:buildStaticSkeleton(items).skeleton,renderedSkeletonBuckets:[],
    renderedSkeletonRows:rows,visibleFallbackEntries:[],itemsById:new Map(items.map(item=>[item.id,item])),
    selectedIds:new Set<number>(),selectedIdsRef:{current:new Set<number>()},fallbackMonthSelectionsRef:{current:new Map()},
    highlightedId:null,selectionMode:false,useBatchThumbCache:false,isDayGranularity:false,
    viewportTop:18_000_000,minVisibleY:17_999_900,maxVisibleY:18_000_400,hasContextMenu:false,
    onSelectMultiple:noop,onCollectFallbackSelection:async () => {},onOpenTile:noop,onContextMenuTile:noop,onDragStartItem:noop,
  })));
  await act(async () => {
    mount.querySelector('[data-tile-id="1"]')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
  });
  assert.equal(document.activeElement?.getAttribute('data-tile-id'),'2');
  assert.deepEqual(requested,[[18_000_112,100]]);
});

test('a layout editor opening during a refresh waits, and a later refresh preserves its draft revision', async t => {
  const { setupAlbum } = await import('./fixtures/album');
  const { root, mount } = await setupAlbum(t);
  const { SyncEditor } = await import('../src/components/insights/SyncEditor');
  const { CatalogProvider } = await import('../src/context/CatalogContext');
  const { NavigationProvider } = await import('../src/context/NavigationContext');
  const { SelectionProvider } = await import('../src/context/SelectionContext');
  const { OverlayProvider } = await import('../src/context/OverlayContext');
  const render = (loading: boolean,revision: number) => act(async () => {
    const entry = {item:0,kind:'layout' as const,revision,payload:'{}'};
    const editor = h(SyncEditor, {item:null,initialKind:'layout',loading,readonly:false,reload:noop,
      replica:{readonly:false,records:new Map([['layout.0',entry]]),photos:new Map()}});
    root.render(h(CatalogProvider,{children:h(NavigationProvider,{children:h(SelectionProvider,{
      children:h(OverlayProvider,{children:editor}),
    })})}));
  });
  await render(true,1);
  assert.match(mount.textContent!, /正在读取同步记录/);
  await render(false,2);
  assert.match(mount.textContent!, /版本 2/);
  await render(true,2);
  await render(false,3);
  assert.match(mount.textContent!, /版本 2/);
});

test('comparison writes the changed favorite to the selection used for a checked deletion and undo', async t => {
  const { setupAlbum } = await import('./fixtures/album');
  const { root, mount, api } = await setupAlbum(t);
  const { MainAlbumApp } = await import('../src/MainAlbumApp');
  const { sharedSmallThumbCache } = await import('../src/lib/thumbCache');
  const { buildStaticSkeleton } = await import('../src/lib/timelineLayoutEngine');
  const items = [photo(1,{mtimeMs:1}), photo(2,{mtimeMs:2})];
  t.mock.method(api, 'getTimelineSkeleton', async () => buildStaticSkeleton(items).skeleton);
  t.mock.method(api, 'getTimelineItemsByIds', async (ids: number[]) => ({
    items: items.filter(item => ids.includes(item.id)).map(item => ({
      ...item,contentKey:'a'.repeat(64),sourceVersion:'b'.repeat(64),
    })),
  }));
  t.mock.method(api, 'getMediaDetail', async (id: number) => items[id-1]);
  t.mock.method(sharedSmallThumbCache, 'requestBatch', noop);
  t.mock.method(api, 'updateMedia', async (id:number, patch:object) => {
    items[id-1] = {...items[id-1],...patch};
    return items[id-1];
  });
  const checked = t.mock.method(api,'trashChecked',async (rows: {id:number;expectedFavorite:boolean}[]) => {
    assert.deepEqual(rows.map(row=>[row.id,row.expectedFavorite]),[[1,true],[2,false]]);
    return {ok:true,affected:2,stats:{totalMedia:0},trashUndo:{mediaIds:[1,2],operationId:'ticket'}};
  });
  const undo = t.mock.method(api,'undoTrash',async () => ({ok:true,affected:2,restoredIds:[1,2],stats:{totalMedia:2}}));
  await act(async () => root.render(h(MainAlbumApp)));
  const click = (label:string,container:ParentNode=mount) => act(async () => {
    const button = Array.from(container.querySelectorAll('button')).find(btn =>
      btn.getAttribute('aria-label') === label || btn.textContent?.trim() === label);
    assert.ok(button,label);
    button.click();
  });
  await click('选择 photo-1.jpg');
  await click('选择 photo-2.jpg');
  await click('对比');
  const dialog = mount.querySelector('[aria-label="照片对比"]');
  assert.ok(dialog);
  await click('收藏',dialog);
  assert.equal(items[0].isFavorite,true);
  await click('关闭照片对比');
  await click('删除');
  assert.equal(checked.mock.callCount(),1);
  await click('撤销');
  assert.equal(undo.mock.callCount(),1);
});
