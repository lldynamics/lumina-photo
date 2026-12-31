import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { act, createElement as h } from 'react';
import { setupAlbum } from './fixtures/album';
import { photo } from './fixtures/media';
import { CHECKPOINT_KEY, saveUploadCheckpoint, SCOPE_KEY } from '../src/lib/uploadRecovery';
import { RECEIPT_PREFIX } from '../src/lib/uploadReceipts';

const target = { libraryId: 1, folderPath: '' };
const file = new File(['test'], 'movie.mov', {lastModified: 42});

async function queueFixture(t: TestContext, recover = false) {
  const dom = await setupAlbum(t);
  const { CatalogProvider, useCatalog } = await import('../src/context/CatalogContext');
  const { UploadQueueProvider, useUploadQueue } = await import('../src/context/UploadQueueContext');
  let catalog!: ReturnType<typeof useCatalog>;
  let queue!: ReturnType<typeof useUploadQueue>;
  function Probe() {
    catalog = useCatalog();
    queue = useUploadQueue();
    return null;
  }
  if (recover) {
    const scope = JSON.stringify([1, 'member', [1]]);
    localStorage.setItem(SCOPE_KEY, scope);
    saveUploadCheckpoint(scope, {target, structureMode:'flat', skipDuplicates:false, autoIndexAi:false,
      holdNameConflicts:false, albumId:null, tagPaths:[]}, [file]);
  }
  await act(async () => {
    dom.root.render(h(CatalogProvider, {children: h(UploadQueueProvider, {children: h(Probe)})}));
  });
  return { ...dom, get catalog() { return catalog; }, get queue() { return queue; } };
}

test('rechecks private folder state when the catalog loads and while an upload is in flight', async t => {
  const fixture = await queueFixture(t, true);
  const { api, library } = fixture;
  const checkpoint = () => fixture.queue.checkpoint;
  assert.equal(checkpoint()?.keys.length, 1);
  await act(async () => fixture.catalog.setFolderTrees([{ ...library, isUnlocked: true }]));
  assert.equal(checkpoint(), null);
  await act(async () => fixture.catalog.setFolderTrees([library]));
  assert.equal(checkpoint()?.keys.length, 1);
  await act(async () => fixture.queue.addFiles([file]));
  await act(async () => fixture.queue.restoreSelection());
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  t.mock.method(api, 'initChunkedUpload', async () => {
    ready.resolve();
    await resume.promise;
    return { uploadId:'fixture', chunkSize:4194304, totalChunks:1, uploadedChunks:[0] };
  });
  const complete = t.mock.method(api, 'completeChunkedUpload', async () => { throw Error('test error'); });
  let running!: Promise<void>;
  await act(async () => {
    running = fixture.queue.resumeUpload();
    await ready.promise;
  });
  assert.ok(localStorage.getItem(CHECKPOINT_KEY));
  await act(async () => fixture.catalog.setFolderTrees([{...library, isUnlocked:true}]));
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    resume.resolve();
    await running;
  });
  assert.equal(complete.mock.callCount(), 1);
  assert.equal(localStorage.getItem(CHECKPOINT_KEY), null);
  assert.equal(Object.keys(localStorage).some(k => k.startsWith(RECEIPT_PREFIX)), false);
});

test('pausing during engine load is recoverable and implicit resume uses the new target without a deleted album', async t => {
  const fixture = await queueFixture(t);
  const { api, library } = fixture;
  await act(async () => {
    fixture.catalog.setFolderTrees([library, { ...library, libraryId: 2 }]);
    fixture.catalog.setAlbums([{id:7, name:'test', children:[], parentId:null, description:null,
      coverMediaId:null, sortOrder:0, itemCount:0, createdAt:'', updatedAt:''}]);
    fixture.queue.setSkipDuplicates(false);
    fixture.queue.setAssignAlbumId(7);
    await fixture.queue.addFiles([new File(['photo'], 'photo.jpg')]);
  });
  assert.equal(fixture.queue.assignAlbumId, 7);
  await act(async () => {
    const running = fixture.queue.startUpload(target);
    fixture.queue.pauseUpload();
    await running;
  });
  assert.equal(fixture.queue.uploading, false);
  assert.equal(fixture.queue.paused, true);
  assert.equal(fixture.queue.pendingFiles.length, 1);
  await act(async () => {
    fixture.catalog.setAlbums([]);
    fixture.queue.setChosenTargetKey('2::gone');
  });
  assert.equal(fixture.queue.assignAlbumId, null);
  const upload = t.mock.method(api, 'uploadImportWithProgress', async (_form: FormData) => ({
    totalScanned:1, importedCount:1, duplicateCount:0, skippedUnsupported:0,
    unsupportedFiles:[], errorCount:0, importedBytes:5, duplicates:[], errors:[],
  }));
  await act(async () => fixture.queue.resumeUpload());
  assert.equal(upload.mock.callCount(), 0);
  assert.match(fixture.queue.error!, /目标文件夹不可用/);
  await act(async () => fixture.queue.setChosenTargetKey('2::'));
  await act(async () => fixture.queue.resumeUpload());
  assert.equal(upload.mock.callCount(), 1);
  const form = upload.mock.calls[0].arguments[0];
  assert.equal(form.get('albumId'), null);
  assert.equal(form.get('libraryId'), '2');
});

test('undoing keep preserves an already organized item and reverts a newly organized one', async t => {
  const { api, root, mount, library, define, window } = await setupAlbum(t);
  define('Image', window.Image);
  const { MobileTriageModal } = await import('../src/components/MobileTriageModal');
  t.mock.method(api, 'getPickSelection', async () => ({ buckets: [{ ids: [1,2,3] }] }));
  t.mock.method(api, 'getTimelineItemsByIds', async () => ({
    items: [photo(1,{isOrganized:true, isFavorite:true}), photo(2), photo(3)],
  }));
  const actions: string[] = [];
  t.mock.method(api, 'batchMedia', async ({action}: {action: string}) => { actions.push(action); });
  await act(async () => {
    root.render(h(MobileTriageModal, {
      open:true, account:'test', filter:{}, folderTrees:[{ ...library, isUnlocked:true }],
      backHandler:{current:null}, reviewBackHandler:{current:null}, onClose() {}, onChanged() {},
      onNotify() {}, onTrashed() {}, onClearFilters() {}, async onMoveToFolder() {},
      async onCreateFolderAlbum() { return null; },
    }));
  });
  const key = (value: string) => act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', {key:value, bubbles:true}));
  });
  await key('ArrowRight');
  assert.match(mount.textContent!, /已看 1 \/ 3/);
  assert.deepEqual(actions, [], 'keeping a favorite must not add a manual organization flag');
  await key('z');
  assert.match(mount.textContent!, /已看 0 \/ 3/);
  assert.deepEqual(actions, []);
  await key('s');
  await key('ArrowRight');
  await key('z');
  assert.deepEqual(actions, ['markOrganized', 'unmarkOrganized']);
});
