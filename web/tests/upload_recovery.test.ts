import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { api } from '../src/lib/api';
import { runPool } from '../src/lib/uploadExecution';
import { filterAndDedupeFiles } from '../src/lib/mediaFormats';
import {
  clearAllUploadReceipts, orderedUploadSteps, planUploadItems, resolveBatchResults, reviewUploadDestinations, runUploadQueue, uploadConcurrency,
  withLiveCompanions,
} from '../src/lib/uploadEngine';
import {
  CHECKPOINT_KEY, matchUploadCheckpoint, prepareUploadRecovery, readUploadCheckpoint, saveUploadCheckpoint, type UploadSettings,
} from '../src/lib/uploadRecovery';

const create = (filename: string, payload = filename) => new File([payload], filename, { lastModified: 42 });

it('holds or retries Live Photo companions selected separately, only for unambiguous pairs in the same directory', () => {
  const still = create('IMG.jpg');
  const movie = create('img.MOV');
  const raw = create('img.dng');
  const other = create('img.mov');
  Object.defineProperty(other, 'webkitRelativePath', { value: 'other/img.mov' });
  const held = new Set([still]);
  const files = [still, movie, other];
  assert.deepEqual([...withLiveCompanions(files, held)], [still, movie]);
  assert.deepEqual([...held], [still]);
  assert.deepEqual([...withLiveCompanions(files, new Set([movie]))], [movie, still]);
  assert.equal(withLiveCompanions([still, other], held), held);
  assert.equal(withLiveCompanions([...files, raw], held), held);
  assert.equal(withLiveCompanions([...files, create('img.mov')], held), held);
});

it('previews occupied destinations, queue collisions across batches and Live Photo motion names', async t => {
  const batches: { filename: string; relativeDir?: string }[][] = [];
  const target = { libraryId: 1, targetFolderPath: 'Photos' };
  const { signal } = new AbortController();
  t.mock.method(api, 'getUploadCapacity', async ({ files }: Parameters<typeof api.getUploadCapacity>[0]) => {
    batches.push(files ?? []);
    return { freeBytes: 700, reserveBytes: 20, conflicts: batches.length === 1 ? [1] : [], caseInsensitive: true };
  });
  const images = Array.from({ length: 100 }, (_, i) => create(`file${i}.jpg`));
  const motion = create('live.MOV');
  const report = await reviewUploadDestinations([...images, create('FILE0.JPG'), create('Live.jpg'), motion], target, 'flat', signal);
  assert.deepEqual(report.conflicts, ['file1.jpg', 'FILE0.JPG']);
  assert.deepEqual(batches.map(batch => batch.length), [100, 3]);
  assert.equal(batches[1][2].filename, 'Live.MOV');
  const sameName = create('file0.jpg', 'other');
  Object.defineProperty(sameName, 'webkitRelativePath', { value: 'Camera/file0.jpg' });
  const nested = await reviewUploadDestinations([images[0], sameName], target, 'preserve', signal);
  assert.deepEqual(nested.conflicts, []);
  assert.equal(batches[2][1].relativeDir, 'Camera');
  const byMonth = await reviewUploadDestinations(images, target, 'by_month', signal);
  assert.equal(byMonth.conflicts, null);
  assert.deepEqual(batches[3], []);
  assert.equal(byMonth.freeBytes, 700);
});
const config: UploadSettings = {
  target: { libraryId: 4, folderPath: 'Trips' },
  structureMode: 'preserve', skipDuplicates: true, autoIndexAi: false, holdNameConflicts: true,
  albumId: 6, tagPaths: ['Autumn'],
};
const stats = {
  totalMedia: 0, photoCount: 0, videoCount: 0, favoriteCount: 0,
  inboxCount: 0, trashCount: 0, trashBytes: 0, totalBytes: 0,
};
const partialResult = {
  totalScanned: 2, importedCount: 1, duplicateCount: 0, skippedUnsupported: 0, unsupportedFiles: [],
  errorCount: 1, importedBytes: 3, duplicates: [], errors: ['故障'], stats,
};
const run = (files: File[], previewOnly = false) => runUploadQueue({
  files, libraryId: 4, targetFolderPath: 'Trips', structureMode: 'preserve',
  skipDuplicates: true, previewOnly, holdNameConflicts: true,
  signal: new AbortController().signal, onProgress: () => {},
});

describe('Upload planning, recovery and item receipts', () => {
  it('backs off for limited devices and slow networks', () => {
    assert.deepEqual(uploadConcurrency({ hardwareConcurrency: 2 }), { hash: 2, chunks: 2 });
    assert.deepEqual(uploadConcurrency({ connection: { saveData: true } }), { hash: 6, chunks: 1 });
    assert.deepEqual(uploadConcurrency(), { hash: 6, chunks: 3 });
  });

  it('pauses only a single active video, retains its chunks and continues the next photo', async t => {
    const video = create('first.mp4');
    const photo = create('next.jpg');
    const held: File[] = [];
    let stop: (() => void) | undefined;
    t.mock.method(api, 'initChunkedUpload', async () => ({
      uploadId: 'test', chunkSize: 4 * 1024 ** 2, totalChunks: 1, uploadedChunks: [],
    }));
    const cancel = t.mock.method(api, 'cancelChunkedUpload', async () => ({ ok: true }));
    t.mock.method(api, 'uploadChunk', async () => { stop!(); throw new DOMException('User pause', 'AbortError'); });
    t.mock.method(api, 'uploadImportWithProgress', async () => ({
      ...partialResult, totalScanned: 1, errorCount: 0, errors: [],
    }));
    const outcome = await runUploadQueue({
      files: [video, photo], libraryId: 4, targetFolderPath: '', structureMode: 'flat',
      skipDuplicates: false, signal: new AbortController().signal, onProgress: () => {},
      onChunkTask: task => { stop = task?.pause; }, onDeferred: files => held.push(...files),
    });
    assert.equal(outcome.aborted, false);
    assert.equal(outcome.failedItems.length, 0);
    assert.equal(outcome.succeededFiles.length, 1);
    assert.equal(outcome.succeededFiles[0], photo);
    assert.equal(held[0], video);
    assert.equal(cancel.mock.callCount(), 0);
    assert.equal(stop, undefined);
  });

  it('ignores a stale item pause during finalization but still propagates queue cancellation', async t => {
    const file = create('movie.mov');
    const held: File[] = [];
    let pause: (() => void) | undefined;
    let queue = new AbortController();
    let cancelAll = false;
    t.mock.method(api, 'initChunkedUpload', async () => ({
      uploadId: 'test', chunkSize: 4 * 1024 ** 2, totalChunks: 1, uploadedChunks: [0],
    }));
    t.mock.method(api, 'cancelChunkedUpload', async () => ({ ok: true }));
    t.mock.method(api, 'completeChunkedUpload', async (...args: Parameters<typeof api.completeChunkedUpload>) => {
      pause!();
      if (cancelAll) queue.abort();
      args[3]!.throwIfAborted();
      return { ...partialResult, totalScanned: 1, errorCount: 0, errors: [] };
    });
    const runOne = () => runUploadQueue({
      files: [file], libraryId: 4, targetFolderPath: '', structureMode: 'flat', persistReceipts: false,
      skipDuplicates: false, signal: queue.signal, onProgress: () => {},
      onChunkTask: task => { if (task) pause = task.pause; }, onDeferred: files => held.push(...files),
    });
    assert.deepEqual((await runOne()).succeededFiles, [file]);
    cancelAll = true;
    queue = new AbortController();
    assert.equal((await runOne()).aborted, true);
    assert.deepEqual(held, []);
  });

  it('cancelling later work preserves the server sessions of an individually paused file', async t => {
    const controller = new AbortController();
    let pause: (() => void) | undefined;
    t.mock.method(api, 'initChunkedUpload', async ({filename}: {filename: string}) => ({
      uploadId: filename, chunkSize: 4 * 1024 ** 2, totalChunks: 1, uploadedChunks: [],
    }));
    const cancel = t.mock.method(api, 'cancelChunkedUpload', async () => ({ ok: true }));
    t.mock.method(api, 'uploadChunk', async (id: string) => {
      if (id === 'paused.mp4') pause!();
      else controller.abort();
      throw new DOMException('Stop', 'AbortError');
    });
    const result = await runUploadQueue({
      files: [create('paused.mp4'), create('active.mp4')], libraryId: 4, targetFolderPath: '', structureMode: 'flat',
      skipDuplicates: false, signal: controller.signal, onProgress: () => {}, onChunkTask: task => { pause = task?.pause; },
    });
    assert.equal(result.aborted, true);
    assert.deepEqual(cancel.mock.calls.map(call => call.arguments[0]), ['active.mp4']);
  });

  it('cancels sibling workers waiting offline and propagates the first failure', async () => {
    const parent = new AbortController();
    const fatal = new Error('upload quota exhausted');
    let cancelled = false;
    const work = runPool([0, 1, 2], 2, parent.signal, async (item, _index, signal) => {
      if (!item) throw fatal;
      assert.equal(item, 1);
      await new Promise<void>(resolve => {
        const timeout = setTimeout(resolve, 500);
        signal.addEventListener('abort', () => {
          cancelled = true;
          clearTimeout(timeout);
          resolve();
        }, {once: true});
      });
    });
    await assert.rejects(work, err => err === fatal);
    assert.equal(cancelled, true);
    assert.equal(parent.signal.aborted, false);
  });

  it('preserves reordered videos and keeps each Live Photo atomic between small batches', () => {
    const files = ['v.mp4', 'before.jpg', 'live.mov', 'other.png', 'live.heic', 'after.jpg'].map(name => create(name));
    const { regularUnits, chunkUnits } = planUploadItems(files);
    const steps = orderedUploadSteps(files, regularUnits, chunkUnits);
    assert.deepEqual(steps.map(step => Array.isArray(step)
      ? step.map(unit => unit.files[0].name) : step.files.map(f => f.name)),
    [['v.mp4'], ['before.jpg'], ['live.heic', 'live.mov'], ['other.png', 'after.jpg']]);
  });

  it('fetches fingerprints during preflight without starting an upload', async (t) => {
    const a = create('a.jpg', 'xxx');
    const b = create('b.jpg', 'xxx');
    const c = create('c.jpg', 'new');
    const probe = t.mock.method(api, 'checkImportDuplicates', async () => ({ duplicates: [], needFullHashKeys: [] }));
    const multipart = t.mock.method(api, 'uploadImportWithProgress', async () => { throw new Error('unexpected'); });
    const init = t.mock.method(api, 'initChunkedUpload', async () => { throw new Error('unexpected'); });
    const result = await run([a, b, c, create('clip.mov')], true);
    assert.equal(result.fatalError, null);
    assert.equal(result.precheckSkippedCount, 1);
    assert.equal(result.precheckSavedBytes, a.size);
    assert.equal(probe.mock.callCount(), 1);
    assert.equal(multipart.mock.callCount(), 0);
    assert.equal(init.mock.callCount(), 0);
  });

  it('keeps only the failed original after a partially successful response with identical filenames', async t => {
    t.mock.method(api, 'checkImportDuplicates', async () => ({ duplicates: [], needFullHashKeys: [] }));
    const bad = create('IMG.jpg', 'bad');
    const good = create('IMG.jpg', 'yes');
    const multipart = t.mock.method(api, 'uploadImportWithProgress', async (body: FormData) => {
      assert.equal(body.get('holdNameConflicts'), '1');
      return {
        ...partialResult, fileResults: [
          { index: 1, status: 'imported' }, { index: 0, status: 'failed', error: '名称冲突' },
        ],
      };
    });
    const actual = await run([bad, good]);
    assert.equal(multipart.mock.callCount(), 1);
    assert.deepEqual(actual.succeededFiles, [good]);
    assert.equal(actual.succeededFiles[0], good);
    assert.equal(actual.failedItems.length, 1);
    assert.equal(actual.failedItems[0].files[0], bad);
    assert.equal(actual.failedItems[0].error, '名称冲突');
    const legacy = resolveBatchResults([bad, good], partialResult, 1);
    assert.equal(legacy.success.length, 0);
    assert.equal(legacy.failed.length, 2);
  });

  it('discards a late duplicate response after the user cancels the precheck', async t => {
    const controller = new AbortController();
    const probe = t.mock.method(api, 'checkImportDuplicates', async ({ items }: Parameters<typeof api.checkImportDuplicates>[0]) => {
      controller.abort();
      return {
        duplicates: items.map(({ key, filename, fileSize }) => ({
          key, filename, fileSize, existingMediaId: 99, existingLibrary: '主图库', existingPath: filename,
        })),
        needFullHashKeys: [],
      };
    });
    const upload = t.mock.method(api, 'uploadImportWithProgress', async () => partialResult);
    const acknowledged: File[] = [];
    const result = await runUploadQueue({
      files: [create('cancelled.jpg')], libraryId: 4, targetFolderPath: '', structureMode: 'flat',
      skipDuplicates: true, signal: controller.signal, onProgress() {},
      onAcknowledged: files => acknowledged.push(...files),
    });
    assert.equal(probe.mock.callCount(), 1);
    assert.equal(result.aborted, true);
    assert.deepEqual(acknowledged, []);
    assert.deepEqual(result.succeededFiles, []);
    assert.equal(result.precheckSkippedCount, 0);
    assert.equal(upload.mock.callCount(), 0);
  });

  it('only acknowledges queue duplicates after the original is confirmed in the gallery', async t => {
    const first = create('first.jpg', 'same');
    const copy = create('copy.jpg', 'same');
    const other = create('other.jpg');
    t.mock.method(api, 'checkImportDuplicates', async () => ({ duplicates: [], needFullHashKeys: [] }));
    const acknowledged: File[] = [];
    const upload = t.mock.method(api, 'uploadImportWithProgress', async () => ({
      ...partialResult, fileResults: [
        { index: 0, status: 'failed', error: '名称冲突' }, { index: 1, status: 'imported' },
      ],
    }));
    const send = () => runUploadQueue({
      files: [first, copy, other], libraryId: 4, targetFolderPath: '', structureMode: 'flat',
      skipDuplicates: true, signal: new AbortController().signal, onProgress() {},
      onAcknowledged: files => acknowledged.push(...files),
    });
    const failed = await send();
    assert.deepEqual(acknowledged.map(f => f.name), [other.name]);
    assert.equal(failed.precheckSkippedCount, 0);
    assert.equal(failed.result.duplicateCount, 0);
    assert.deepEqual(failed.failedItems.flatMap(item => item.files.map(f => f.name)).sort(), [copy.name, first.name]);
    upload.mock.mockImplementation(async () => {
      assert.deepEqual(acknowledged, []);
      return { ...partialResult, importedCount: 2, errorCount: 0, errors: [], fileResults: [
        { index: 0, status: 'imported' }, { index: 1, status: 'imported' },
      ] };
    });
    acknowledged.length = 0;
    const success = await send();
    assert.equal(success.result.importedCount, 2);
    assert.equal(success.result.duplicateCount, 1);
    assert.equal(success.precheckSavedBytes, copy.size);
    assert.deepEqual(acknowledged.map(f => f.name).sort(), [copy.name, first.name, other.name]);
  });

  it('keeps both copies of a deferred Live Photo pending, including their motion files', async t => {
    const files = [create('a.jpg', 'jpg'), create('a.mov', 'mov'), create('b.jpg', 'jpg'), create('b.mov', 'mov')];
    t.mock.method(api, 'checkImportDuplicates', async () => ({ duplicates: [], needFullHashKeys: [] }));
    const held: File[] = [];
    const acknowledged: File[] = [];
    const result = await runUploadQueue({
      files, libraryId: 4, targetFolderPath: '', structureMode: 'flat',
      skipDuplicates: true, signal: new AbortController().signal, onProgress() {},
      onAcknowledged: items => acknowledged.push(...items),
      onChunkTask: task => task?.pause(), onDeferred: items => held.push(...items),
    });
    assert.equal(result.aborted, false);
    assert.deepEqual(acknowledged, []);
    assert.equal(result.precheckSkippedCount, 0);
    assert.deepEqual(held.map(f => f.name), files.map(f => f.name));
  });

  it('retains only scoped metadata, restores selection order, expires and clears on relock', async () => {
    const rows = new Map<string, string>();
    const storage: Storage = {
      get length() { return rows.size; }, key: i => Array.from(rows.keys())[i] ?? null,
      getItem: k => rows.get(k) ?? null, setItem: (k, v) => { rows.set(k, v); },
      removeItem: k => { rows.delete(k); }, clear: () => rows.clear(),
    };
    const a = create('IMG.jpg', 'payload-a');
    const b = create('IMG.jpg', 'payload-b');
    const c = create('video.mov', 'payload-c');
    assert.ok(saveUploadCheckpoint('account-a', config, [c, a, b], storage, new Set([c])));
    assert.equal(readUploadCheckpoint('account-b', storage), null);
    assert.doesNotMatch(storage.getItem(CHECKPOINT_KEY)!, /payload-/);
    const saved = readUploadCheckpoint('account-a', storage)!;
    assert.deepEqual(saved.target, config.target);
    assert.equal(saved.albumId, config.albumId);
    assert.equal(saved.holdNameConflicts, true);
    assert.deepEqual(matchUploadCheckpoint(saved, [a, c]).missing, ['IMG.jpg']);
    const matched = matchUploadCheckpoint(saved, [a, b, c, create('extra.jpg')]);
    assert.equal(matched.unrelated, 1);
    assert.deepEqual([...matched.held], [c]);
    assert.deepEqual(matched.files.map(f => f.name), ['video.mov', 'IMG.jpg', 'IMG.jpg']);
    // The two camera files share every metadata field, but only one is still pending.
    await filterAndDedupeFiles([], [a, b]);
    assert.ok(saveUploadCheckpoint('account-a', config, [b, c], storage, new Set([b])));
    const partial = readUploadCheckpoint('account-a', storage)!;
    const newA = create('IMG.jpg', 'payload-a');
    const newB = create('IMG.jpg', 'payload-b');
    const picked = await filterAndDedupeFiles([], [newA, c, newB]);
    const remaining = matchUploadCheckpoint(partial, picked.files);
    assert.equal(remaining.files.length, 2);
    assert.equal(remaining.files[0], newB);
    assert.deepEqual([...remaining.held], [newB]);
    assert.equal(remaining.unrelated, 1);
    const single = create('IMG.jpg', 'payload-b');
    const wrong = create('IMG.jpg', 'payload-a');
    const { signal } = new AbortController();
    await prepareUploadRecovery(partial, [single, c], signal);
    assert.equal(matchUploadCheckpoint(partial, [single, c]).files[0], single);
    await prepareUploadRecovery(partial, [wrong], signal);
    assert.deepEqual(matchUploadCheckpoint(partial, [wrong, c]).missing, ['IMG.jpg']);
    assert.equal(matchUploadCheckpoint({ ...partial, hashes: undefined }, picked.files).ambiguous, true);
    assert.doesNotMatch(storage.getItem(CHECKPOINT_KEY)!, /payload-/);
    storage.setItem(CHECKPOINT_KEY, JSON.stringify({ ...saved, savedAt: Date.now() - 86401_000 }));
    assert.equal(readUploadCheckpoint('account-a', storage), null);
    clearAllUploadReceipts(storage);
    assert.equal(storage.getItem(CHECKPOINT_KEY), null);
  });
});
