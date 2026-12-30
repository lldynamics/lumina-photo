import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { api, ApiHttpError } from '../src/lib/api';
import {
  classifyClientMedia,
  extractRelativeDir,
  filterAndDedupeFiles,
  IMPORT_FILE_ACCEPT,
} from '../src/lib/mediaFormats';
import { clearSharedTargetCache, consumeSharedTargetFiles, parsePwaLaunchAction, SHARE_TARGET_CACHE_NAME } from '../src/lib/mobileOrganize';
import {
  buildRegularBatches,
  clearAllUploadReceipts,
  isFatalQueueError,
  isRetryableUploadError,
  planUploadItems,
  runUploadQueue,
  summarizeUploadFiles,
} from '../src/lib/uploadEngine';

function makeFile(name: string, sizeBytes: number, type = '', lastModified = 1000): File {
  const f = new File([new Uint8Array(Math.min(sizeBytes, 64))], name, { type, lastModified });
  if (sizeBytes > 64) {
    Object.defineProperty(f, 'size', { value: sizeBytes });
  }
  return f;
}

describe('Upload Assistant Core Utilities & PWA Share Target', () => {
  it('classifies supported media including extended RAW formats and filters unsupported/ignored files', () => {
    assert.equal(classifyClientMedia('photo.HEIC'), 'photo');
    assert.equal(classifyClientMedia('olympus.orf'), 'photo');
    assert.equal(classifyClientMedia('lumix.rw2'), 'photo');
    assert.equal(classifyClientMedia('pentax.pef'), 'photo');
    assert.equal(classifyClientMedia('clip.m2ts'), 'video');
    assert.equal(classifyClientMedia('document.pdf'), null);
    assert.equal(classifyClientMedia('.DS_Store'), null);
    assert.equal(classifyClientMedia('._IMG_001.jpg'), null);
    assert.ok(IMPORT_FILE_ACCEPT.includes('.orf'));
    assert.ok(IMPORT_FILE_ACCEPT.includes('.rw2'));
    assert.ok(IMPORT_FILE_ACCEPT.includes('.pef'));
  });

  it('sanitizes relative folder paths and deduplicates repeated selections', async () => {
    assert.equal(extractRelativeDir('Trip/Day 2/IMG_001.jpg'), 'Trip/Day 2');
    assert.equal(extractRelativeDir('IMG_001.jpg'), '');
    assert.equal(extractRelativeDir('../secret/IMG_001.jpg'), null);
    assert.equal(extractRelativeDir('.hidden/IMG_001.jpg'), null);
    assert.equal(extractRelativeDir('a/'.repeat(16) + 'IMG_001.jpg'), 'a/'.repeat(16).slice(0,-1));
    assert.equal(extractRelativeDir('a/'.repeat(17) + 'IMG_001.jpg'), null);

    const existing = [makeFile('a.jpg', 100, 'image/jpeg', 1234)];
    const incoming = [
      makeFile('a.jpg', 100, 'image/jpeg', 1234), // duplicate pick
      makeFile('b.png', 200, 'image/png', 1234),
      makeFile('notes.pdf', 500, 'application/pdf', 1234),
      makeFile('.DS_Store', 10, '', 1234),
    ];
    const res = await filterAndDedupeFiles(existing, incoming);
    assert.deepEqual(res.files.map((f) => f.name), ['a.jpg', 'b.png']);
    assert.deepEqual(res.skippedUnsupported, ['notes.pdf']);
    assert.equal(res.skippedDuplicatesInSelection, 1);
    const jpeg = (payload: string) => new File([payload], 'IMG_0001.jpg', { lastModified: 42 });
    const sameMetadata = await filterAndDedupeFiles([jpeg('one')], [jpeg('two'), jpeg('one'), jpeg('two')]);
    assert.deepEqual(await Promise.all(sameMetadata.files.map((f) => f.text())), ['one', 'two']);
    assert.equal(sameMetadata.skippedDuplicatesInSelection, 2);
  });

  it('plans upload items without sending large unsupported files into chunked uploads and groups Live Photos', () => {
    const files = [
      makeFile('IMG_001.heic', 2 * 1024 * 1024, 'image/heic'),
      makeFile('IMG_001.mov', 3 * 1024 * 1024, 'video/quicktime'),
      makeFile('small.jpg', 1 * 1024 * 1024, 'image/jpeg'),
      makeFile('big_video.mp4', 50 * 1024 * 1024, 'video/mp4'),
      makeFile('huge_archive.zip', 25 * 1024 * 1024, 'application/zip'),
    ];
    const plan = planUploadItems(files);
    assert.deepEqual(plan.unsupportedFiles, ['huge_archive.zip']);
    assert.equal(plan.regularUnits.length, 1);
    assert.equal(plan.regularUnits[0].files[0].name, 'small.jpg');
    assert.equal(plan.chunkUnits.length, 2);
    const liveUnit = plan.chunkUnits.find((u) => u.kind === 'live');
    assert.ok(liveUnit);
    assert.deepEqual(liveUnit.files.map((f) => f.name), ['IMG_001.heic', 'IMG_001.mov']);

    const summary = summarizeUploadFiles([
      makeFile('IMG_001.heic', 200, 'image/heic'),
      makeFile('IMG_001.mov', 300, 'video/quicktime'),
      makeFile('raw_shot.orf', 500),
      makeFile('movie.mp4', 1000, 'video/mp4'),
    ]);
    assert.equal(summary.photoCount, 2);
    assert.equal(summary.livePairCount, 1);
    assert.equal(summary.rawCount, 1);
    assert.equal(summary.videoCount, 1);
    assert.equal(summary.totalBytes, 2000);
  });

  it('batches regular uploads by both file count and byte budget', () => {
    const units = Array.from({ length: 15 }, (_, i) => ({
      id: `u-${i}`,
      kind: 'regular' as const,
      files: [makeFile(`p${i}.jpg`, 7 * 1024 * 1024, 'image/jpeg')],
      totalBytes: 7 * 1024 * 1024,
      relativeDir: '',
    }));
    const batches = buildRegularBatches(units, 40, 20 * 1024 * 1024);
    assert.equal(batches.length, 8); // 2 * 7MB = 14MB <= 20MB per batch; 3 * 7MB = 21MB > 20MB
    assert.equal(batches[0].length, 2);
  });

  it('classifies retryable vs fatal upload errors accurately', () => {
    assert.equal(isRetryableUploadError(new Error('网络中断，上传失败')), true);
    assert.equal(isRetryableUploadError(new ApiHttpError('rate limited', 429)), true);
    assert.equal(isRetryableUploadError(new ApiHttpError('bad gateway', 502)), true);
    assert.equal(isRetryableUploadError(new ApiHttpError('bad request', 400)), false);
    assert.equal(isRetryableUploadError(new ApiHttpError('locked', 403)), false);
    assert.equal(isRetryableUploadError(new ApiHttpError('disk full', 507)), false);
    assert.equal(isFatalQueueError(new ApiHttpError('locked', 403)), true);
    assert.equal(isFatalQueueError(new ApiHttpError('disk full', 507)), true);
    assert.equal(isFatalQueueError(new ApiHttpError('bad request', 400)), false);
  });

  it('handles PWA share-target launch query and Service Worker POST handoff cleanly', async () => {
    assert.deepEqual(parsePwaLaunchAction('?action=share-target'), { section: null, action: 'share-target' });

    const manifest = JSON.parse(
      fs.readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'),
    ) as { share_target?: { action: string; method: string } };
    assert.equal(manifest.share_target?.action, '/?action=share-target');
    assert.equal(manifest.share_target?.method, 'POST');

    const worker = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
    const origin = 'https://lumina.test';
    const listeners = new Map<string, (event: unknown) => void>();
    const cacheStore = new Map<string, Response>();
    let cacheName = '';
    runInNewContext(worker, {
      self: {
        location: { origin },
        addEventListener: (name: string, cb: (event: unknown) => void) => listeners.set(name, cb),
      },
      URL, Response, ReadableStream, crypto,
      caches: {
        keys: async () => [],
        open: async (name: string) => {
          cacheName = name;
          return { put: async (k: string, res: Response) => { cacheStore.set(k, res); } };
        },
      },
      fetch: async () => new Response(''),
    });

    const onFetch = listeners.get('fetch')!;
    const sharedFile = new File(['hello-jpg'], 'shared.jpg', { type: 'image/jpeg', lastModified: 42 });
    const form = new FormData();
    form.append('media', sharedFile);
    const resPromise = Promise.withResolvers<Response>();
    onFetch({
      request: new Request(origin + '/?action=share-target', { method: 'POST', body: form }),
      respondWith: resPromise.resolve,
    });
    const redirectRes = await resPromise.promise;
    assert.equal(redirectRes.status, 303);
    assert.equal(cacheStore.has('/__lumina_shared_manifest__'), true);
    assert.equal(cacheStore.has('/__lumina_shared_file__/0'), true);
    const handoff = new URL(redirectRes.headers.get('Location')!).searchParams.get('handoff');
    assert.ok(handoff && handoff !== 'failed');
    assert.equal(cacheName, SHARE_TARGET_CACHE_NAME + '-' + handoff);
  });

  it('isolates pending system shares and discards incomplete batches without touching another window', async () => {
    const prefix = SHARE_TARGET_CACHE_NAME + '-';
    const first = Date.now() + '-' + crypto.randomUUID();
    const second = Date.now() + '-' + crypto.randomUUID();
    const expired = (Date.now() - 25 * 3600_000) + '-' + crypto.randomUUID();
    const stores = new Map<string, Map<string, Response>>();
    const put = (name: string, file: string) => stores.set(name, new Map([
      ['/__lumina_shared_manifest__', Response.json([{ key: '/0', name: file }, { key: '/1', name: 'second.mov' }])],
      ['/0', new Response(file)], ['/1', new Response('motion')],
    ]));
    put(prefix + first, 'one.jpg');
    put(prefix + second, 'two.jpg');
    put(prefix + expired, 'expired.jpg');
    const hourOld = (Date.now() - 3700_000) + '-' + crypto.randomUUID();
    put(prefix + hourOld, 'stale.jpg');
    put(SHARE_TARGET_CACHE_NAME, 'legacy.jpg');
    stores.get(prefix + second)!.delete('/1');
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
      keys: async () => [...stores.keys()],
      open: async (name: string) => ({ match: async (k: string) => stores.get(name)?.get(k)?.clone() }),
      delete: async (name: string) => stores.delete(name),
    } });
    try {
      assert.deepEqual(await consumeSharedTargetFiles('failed'), []);
      assert.deepEqual(await consumeSharedTargetFiles(expired), []);
      assert.deepEqual(await consumeSharedTargetFiles(hourOld), []);
      assert.equal(stores.has(prefix + hourOld), false);
      assert.equal(stores.has(prefix + expired), false);
      assert.deepEqual(await consumeSharedTargetFiles(second), []);
      assert.equal(stores.has(prefix + second), false);
      assert.equal(stores.has(prefix + first), true);
      const files = await consumeSharedTargetFiles(first);
      assert.deepEqual(files.map(f => f.name), ['one.jpg', 'second.mov']);
      assert.equal(await files[0].text(), 'one.jpg');
      assert.equal(stores.has(prefix + first), false);
      assert.equal((await consumeSharedTargetFiles())[0].name, 'legacy.jpg');
      put(prefix + first, 'one.jpg');
      put(prefix + second, 'two.jpg');
      put(prefix + 'unrelated', 'other.jpg');
      await clearSharedTargetCache();
      assert.deepEqual([...stores.keys()], [prefix + 'unrelated']);
    } finally {
      if (previous) Object.defineProperty(globalThis, 'caches', previous);
      else delete (globalThis as Record<string, unknown>).caches;
    }
  });

  it('clears chunked upload receipts and PWA share-target cache cleanly on logout/relock', async () => {
    const entries = new Map<string, string>([
      ['lumina.upload.v2.["a"]', '{"sessions":["s1"],"operationId":"op1"}'],
      ['lumina.upload.v2.["b"]', '{"sessions":["s2"],"operationId":"op2"}'],
      ['lumina.uploadPrefs.v1', '{"structureMode":"flat"}'],
      ['theme', 'dark'],
    ]);
    const fakeStore: Storage = {
      get length() { return entries.size; },
      key: (i: number) => Array.from(entries.keys())[i] ?? null,
      getItem: (k: string) => entries.get(k) ?? null,
      setItem: (k: string, v: string) => { entries.set(k, v); },
      removeItem: (k: string) => { entries.delete(k); },
      clear: () => { entries.clear(); },
    };

    clearAllUploadReceipts(fakeStore);
    assert.equal(entries.has('lumina.upload.v2.["a"]'), false);
    assert.equal(entries.has('lumina.upload.v2.["b"]'), false);
    assert.equal(entries.get('lumina.uploadPrefs.v1'), '{"structureMode":"flat"}');
    assert.equal(entries.get('theme'), 'dark');

    const deletedCaches: string[] = [];
    const origCaches = globalThis.caches;
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: { keys: async () => [SHARE_TARGET_CACHE_NAME, 'unrelated'],
        delete: async (name: string) => { deletedCaches.push(name); return true; } },
    });
    try {
      await clearSharedTargetCache();
      assert.deepEqual(deletedCaches, [SHARE_TARGET_CACHE_NAME]);
    } finally {
      if (origCaches === undefined) delete (globalThis as Record<string, unknown>).caches;
      else Object.defineProperty(globalThis, 'caches', { configurable: true, value: origCaches });
    }
  });

  it('preserves authRequired/folderLocked flags and non-JSON status on XHR upload errors', async () => {
    const origXhr = globalThis.XMLHttpRequest;
    let nextStatus = 403;
    let nextBody = JSON.stringify({ error: '文件夹已锁定', folderLocked: true });

    class FakeXhr {
      status = 0;
      responseText = '';
      withCredentials = false;
      upload: { onprogress?: (ev: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() { this.onabort?.(); }
      send() {
        this.status = nextStatus;
        this.responseText = nextBody;
        queueMicrotask(() => this.onload?.());
      }
    }

    Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: FakeXhr });
    try {
      await assert.rejects(
        () => api.uploadImportWithProgress(new FormData()),
        (err: unknown) =>
          err instanceof ApiHttpError &&
          err.status === 403 &&
          err.folderLocked === true &&
          err.authRequired === false &&
          err.message === '文件夹已锁定',
      );

      nextStatus = 401;
      nextBody = JSON.stringify({ error: '请先登录', authRequired: true });
      await assert.rejects(
        () => api.uploadChunk('u1', 0, new Blob(['abc'])),
        (err: unknown) =>
          err instanceof ApiHttpError &&
          err.status === 401 &&
          err.authRequired === true &&
          err.folderLocked === false,
      );

      nextStatus = 502;
      nextBody = '<html>Bad Gateway</html>';
      await assert.rejects(
        () => api.uploadChunk('u1', 0, new Blob(['abc'])),
        (err: unknown) =>
          err instanceof ApiHttpError &&
          err.status === 502 &&
          isRetryableUploadError(err) === true,
      );
      nextStatus = 507;
      nextBody = JSON.stringify({
        error: '目标盘空间不足',
        partialResult: {
          totalScanned: 2, importedCount: 1, duplicateCount: 0, skippedUnsupported: 0,
          unsupportedFiles: [], errorCount: 1, importedBytes: 5, errors: ['空间不足'], duplicates: [],
          fileResults: [{ index: 0, status: 'failed', error: '空间不足' }, { index: 1, status: 'imported' }],
        },
      });
      const acknowledged: string[] = [];
      const outcome = await runUploadQueue({
        files: [makeFile('first.jpg', 5), makeFile('second.jpg', 5), makeFile('later.mov', 5)],
        libraryId: 1, structureMode: 'flat', skipDuplicates: false, targetFolderPath: '',
        signal: new AbortController().signal, onProgress() {},
        onAcknowledged: files => acknowledged.push(...files.map(file => file.name)),
      });
      assert.equal(outcome.fatalError, '目标盘空间不足');
      assert.deepEqual(acknowledged, ['second.jpg']);
      assert.equal(outcome.result.importedCount, 1);
      assert.deepEqual(outcome.failedItems.map(item => item.label), ['first.jpg']);
    } finally {
      if (origXhr === undefined) delete (globalThis as Record<string, unknown>).XMLHttpRequest;
      else Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, value: origXhr });
    }
  });

  it('orchestrates runUploadQueue precheck dedup, fatal stop, pause-vs-cancel cleanup, and receipt fast resume', async () => {
    const origCheck = api.checkImportDuplicates;
    const origUpload = api.uploadImportWithProgress;
    const origInit = api.initChunkedUpload;
    const origChunk = api.uploadChunk;
    const origComplete = api.completeChunkedUpload;
    const origCancel = api.cancelChunkedUpload;
    const origStorage = globalThis.localStorage;

    const lsMap = new Map<string, string>();
    const fakeLs: Storage = {
      get length() { return lsMap.size; },
      key: (i: number) => Array.from(lsMap.keys())[i] ?? null,
      getItem: (k: string) => lsMap.get(k) ?? null,
      setItem: (k: string, v: string) => { lsMap.set(k, v); },
      removeItem: (k: string) => { lsMap.delete(k); },
      clear: () => { lsMap.clear(); },
    };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeLs });

    const emptyStats = {
      totalMedia: 0, photoCount: 0, videoCount: 0, favoriteCount: 0,
      inboxCount: 0, trashCount: 0, trashBytes: 0, totalBytes: 0,
    };

    try {
      // 1. Pre-check server duplicate + intra-batch duplicate leaves only 1 fresh file uploaded
      const fServerDup = new File(['same-as-server'], 'dup_server.jpg', { type: 'image/jpeg', lastModified: 100 });
      const fFreshA = new File(['fresh-unique-payload'], 'fresh_a.jpg', { type: 'image/jpeg', lastModified: 101 });
      const fFreshCopy = new File(['fresh-unique-payload'], 'fresh_copy.jpg', { type: 'image/jpeg', lastModified: 102 });

      const uploadedNames: string[] = [];
      api.checkImportDuplicates = async (payload) => ({
        duplicates: payload.items
          .filter((it) => it.filename === 'dup_server.jpg')
          .map((it) => ({
            key: it.key,
            filename: it.filename,
            fileSize: it.fileSize,
            existingMediaId: 99,
            existingLibrary: '主图库',
            existingPath: 'existing/dup_server.jpg',
          })),
        needFullHashKeys: [],
      });
      api.uploadImportWithProgress = async (fd) => {
        for (const entry of fd.getAll('files')) {
          if (entry instanceof File) uploadedNames.push(entry.name);
        }
        return {
          totalScanned: uploadedNames.length,
          importedCount: uploadedNames.length,
          duplicateCount: 0,
          skippedUnsupported: 0,
          unsupportedFiles: [],
          errorCount: 0,
          importedBytes: fFreshA.size,
          duplicates: [],
          errors: [],
          stats: emptyStats,
        };
      };

      const outcome1 = await runUploadQueue({
        files: [fServerDup, fFreshA, fFreshCopy],
        libraryId: 1,
        targetFolderPath: 'trips',
        structureMode: 'flat',
        skipDuplicates: true,
        signal: new AbortController().signal,
        onProgress: () => {},
      });
      assert.equal(outcome1.aborted, false);
      assert.equal(outcome1.fatalError, null);
      assert.deepEqual(uploadedNames, ['fresh_a.jpg']);
      assert.equal(outcome1.precheckSkippedCount, 2);
      assert.equal(outcome1.result.importedCount, 1);
      assert.equal(outcome1.result.duplicateCount, 2);

      // 2. Fatal 403 folderLocked stops queue immediately without retry
      let uploadCalls = 0;
      api.uploadImportWithProgress = async () => {
        uploadCalls++;
        throw new ApiHttpError('目录已上锁', 403, false, true);
      };
      const outcomeFatal = await runUploadQueue({
        files: [new File(['x'], 'locked.jpg', { type: 'image/jpeg', lastModified: 200 })],
        libraryId: 1,
        targetFolderPath: 'secret',
        structureMode: 'flat',
        skipDuplicates: false,
        signal: new AbortController().signal,
        onProgress: () => {},
      });
      assert.equal(uploadCalls, 1);
      assert.equal(outcomeFatal.fatalError, '目录已上锁');
      assert.equal(outcomeFatal.aborted, false);

      // 3. Pause vs Cancel on chunked video upload: pause keeps server session, cancel deletes it
      const videoFile = new File([new Uint8Array(1024)], 'clip.mp4', { type: 'video/mp4', lastModified: 300 });
      const cancelledIds: string[] = [];
      api.cancelChunkedUpload = async (id) => {
        cancelledIds.push(id);
        return { ok: true, uploadId: id };
      };
      api.initChunkedUpload = async () => ({
        uploadId: 'sess-pause',
        chunkSize: 4 * 1024 * 1024,
        totalChunks: 1,
        uploadedChunks: [],
        resumed: false,
      });

      const pauseCtrl = new AbortController();
      api.uploadChunk = async () => {
        pauseCtrl.abort();
        const err = new Error('上传已取消');
        err.name = 'AbortError';
        throw err;
      };
      const pauseOutcome = await runUploadQueue({
        files: [videoFile],
        libraryId: 1,
        targetFolderPath: '',
        structureMode: 'flat',
        skipDuplicates: false,
        signal: pauseCtrl.signal,
        shouldCleanupServerSessions: () => false,
        onProgress: () => {},
      });
      assert.equal(pauseOutcome.aborted, true);
      assert.deepEqual(cancelledIds, []);

      api.initChunkedUpload = async () => ({
        uploadId: 'sess-cancel',
        chunkSize: 4 * 1024 * 1024,
        totalChunks: 1,
        uploadedChunks: [],
        resumed: false,
      });
      const cancelCtrl = new AbortController();
      api.uploadChunk = async () => {
        cancelCtrl.abort();
        const err = new Error('上传已取消');
        err.name = 'AbortError';
        throw err;
      };
      const cancelOutcome = await runUploadQueue({
        files: [videoFile],
        libraryId: 1,
        targetFolderPath: '',
        structureMode: 'flat',
        skipDuplicates: false,
        signal: cancelCtrl.signal,
        shouldCleanupServerSessions: () => true,
        onProgress: () => {},
      });
      assert.equal(cancelOutcome.aborted, true);
      assert.deepEqual(cancelledIds, ['sess-cancel']);

      // 4. Receipt persistence + fast resume skips re-init/re-chunking on retry
      let initCount = 0;
      let chunkCount = 0;
      let completeCalls = 0;
      api.initChunkedUpload = async () => {
        initCount++;
        return {
          uploadId: 'sess-resume',
          chunkSize: 4 * 1024 * 1024,
          totalChunks: 1,
          uploadedChunks: [],
          resumed: false,
        };
      };
      api.uploadChunk = async () => {
        chunkCount++;
        return { ok: true, chunkIndex: 0, receivedBytes: videoFile.size };
      };
      api.completeChunkedUpload = async () => {
        completeCalls++;
        if (completeCalls === 1) throw new Error('合并阶段临时中断');
        return {
          totalScanned: 1,
          importedCount: 1,
          duplicateCount: 0,
          skippedUnsupported: 0,
          unsupportedFiles: [],
          errorCount: 0,
          importedBytes: videoFile.size,
          duplicates: [],
          errors: [],
          stats: emptyStats,
        };
      };

      const firstTry = await runUploadQueue({
        files: [videoFile],
        libraryId: 1,
        targetFolderPath: '',
        structureMode: 'flat',
        skipDuplicates: false,
        signal: new AbortController().signal,
        onProgress: () => {},
      });
      assert.equal(firstTry.failedItems.length, 1);
      assert.equal(initCount, 1);
      assert.equal(chunkCount, 1);
      assert.ok(Array.from(lsMap.keys()).some((k) => k.startsWith('lumina.upload.v2.')));

      const secondTry = await runUploadQueue({
        files: [videoFile],
        libraryId: 1,
        targetFolderPath: '',
        structureMode: 'flat',
        skipDuplicates: false,
        signal: new AbortController().signal,
        onProgress: () => {},
      });
      assert.equal(secondTry.failedItems.length, 0);
      assert.equal(secondTry.result.importedCount, 1);
      assert.equal(initCount, 1, 'fast resume must reuse saved receipt without re-initializing');
      assert.equal(chunkCount, 1, 'fast resume must not re-upload chunks');
      assert.equal(Array.from(lsMap.keys()).some((k) => k.startsWith('lumina.upload.v2.')), false, 'receipt cleared on success');
    } finally {
      api.checkImportDuplicates = origCheck;
      api.uploadImportWithProgress = origUpload;
      api.initChunkedUpload = origInit;
      api.uploadChunk = origChunk;
      api.completeChunkedUpload = origComplete;
      api.cancelChunkedUpload = origCancel;
      if (origStorage === undefined) delete (globalThis as Record<string, unknown>).localStorage;
      else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage });
    }
  });

  it('guards ImportModal drop/paste effect stability and MobileSelectionBar overlay wiring', async (t) => {
    const { setupAlbum, renderAlbum } = await import('./fixtures/album');
    const { act, createElement: h } = await import('react');
    await t.test('an in-flight drop survives queue changes and paste is subscribed exactly once', async (ctx) => {
      const { root, mount, window, library, requests } = await setupAlbum(ctx);
      const { CatalogProvider } = await import('../src/context/CatalogContext');
      const { UploadQueueProvider, useUploadQueue } = await import('../src/context/UploadQueueContext');
      const { ImportModal } = await import('../src/components/ImportModal');
      const added = ctx.mock.method(window, 'addEventListener');
      const removed = ctx.mock.method(window, 'removeEventListener');
      let reads = 0;
      let finish!: (file: File) => void;
      const entry = {
        name: 'Drop.jpg', isFile: true, isDirectory: false,
        file(deliver: (file: File) => void) { reads++; finish = deliver; },
      } as FileSystemFileEntry;
      const initialDrop = [entry];
      let queue!: ReturnType<typeof useUploadQueue>;
      function Dialog() {
        queue = useUploadQueue();
        return h(ImportModal, {
          open: true, isAdmin: false, folderTrees: [library], initialDrop,
          onClose() {}, onImported() { assert.fail('selection must not import'); }, onOpenSetup() {},
        });
      }
      const paste = () => {
        const event = new Event('paste', { bubbles: true, cancelable: true });
        const clip = new File(['paste'], 'Clip.png', { type: 'image/png' });
        Object.defineProperty(event, 'clipboardData', { value: {
          items: [{ kind: 'file', getAsFile: () => clip }],
        } });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      };
      await act(async () => {
        root.render(h(CatalogProvider, { children: h(UploadQueueProvider, { children: h(Dialog) }) }));
      });
      assert.equal(reads, 1);
      assert.equal(paste(), false, 'paste must wait for the drop');
      await act(async () => queue.setError('temporary'));
      assert.equal(reads, 1, 'queue re-render must not read the same file handle again');
      await act(async () => finish(new File(['drop'], 'Drop.jpg', { type: 'image/jpeg' })));
      assert.match(mount.textContent!, /待传列表（1 项）/);
      await act(async () => queue.setError('another update'));
      await act(async () => { assert.equal(paste(), true); });
      assert.deepEqual(queue.pendingFiles.map(file => file.name), ['Drop.jpg', 'Clip.png']);
      assert.equal(added.mock.calls.filter(c => c.arguments[0] === 'paste').length, 1);
      assert.equal(removed.mock.calls.filter(c => c.arguments[0] === 'paste').length, 0);
      await act(async () => root.render(null));
      assert.equal(removed.mock.calls.filter(c => c.arguments[0] === 'paste').length, 1);
      assert.equal(paste(), false);
      assert.deepEqual(requests, []);
    });

    await t.test('browser back closes the sheet, logout clears receipts and handoffs only after success', async (ctx) => {
      const { click, define, window, api } = await renderAlbum(ctx);
      await click('选择 photo-77.jpg');
      await click('更多', document.querySelector('[aria-label="移动端批量操作栏"]')!);
      assert.ok(document.querySelector('[aria-label="批量操作面板"]'));
      assert.equal(history.state.overlayOpen, true);
      await act(async () => {
        const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }));
        history.back();
        await popped;
      });
      assert.equal(history.state.overlayOpen, false);
      assert.equal(document.querySelector('[aria-label="批量操作面板"]'), null);
      const receipt = 'lumina.upload.v2.synthetic';
      for (const store of [localStorage, sessionStorage]) {
        store.setItem(receipt, 'test');
        store.setItem('unrelated', 'keep');
      }
      const handoff = SHARE_TARGET_CACHE_NAME + '-1712345678901-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const deleted: string[] = [];
      define('caches', {
        keys: async () => [handoff, 'unrelated'],
        delete: async (name: string) => { deleted.push(name); return true; },
      });
      let attempts = 0;
      ctx.mock.method(api, 'logoutAdmin', async () => {
        if (++attempts === 1) throw new Error('退出登录失败');
        return { status: { authRequired: true, authenticated: false } };
      });
      await click('退出当前账号');
      assert.deepEqual(deleted, []);
      for (const store of [localStorage, sessionStorage]) assert.equal(store.getItem(receipt), 'test');
      await click('退出当前账号');
      assert.equal(attempts, 2);
      assert.deepEqual(deleted, [SHARE_TARGET_CACHE_NAME, handoff]);
      for (const store of [localStorage, sessionStorage]) {
        assert.equal(store.getItem(receipt), null);
        assert.equal(store.getItem('unrelated'), 'keep');
      }
    });
  });
});
