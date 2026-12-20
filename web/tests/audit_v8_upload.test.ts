import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api } from '../src/lib/api';
import { reviewUploadDestinations, runUploadQueue } from '../src/lib/uploadEngine';
import { ensureSelectionHash, fileIdentitySignature } from '../src/lib/mediaFormats';
import { matchUploadCheckpoint, prepareUploadRecovery, type UploadCheckpoint } from '../src/lib/uploadRecovery';

test('preserve mode rejects deep multipart, chunk and Live Photo paths without flattening valid siblings', async t => {
  const file = (name:string,depth:number) => {
    const f = new File([name],name);
    Object.defineProperty(f,'webkitRelativePath',{value:'nested/'.repeat(depth)+name});
    return f;
  };
  const good = file('ok.jpg',16);
  const bad = [file('bad.jpg',17),file('video.mov',17),file('live.jpg',17),file('live.mov',17)];
  const params = {libraryId:1,targetFolderPath:'album',structureMode:'preserve' as const,skipDuplicates:false,
    signal:new AbortController().signal,onProgress() {}};
  const init = t.mock.method(api,'initChunkedUpload',async () => { throw Error('unexpected chunk'); });
  const multipart = t.mock.method(api,'uploadImportWithProgress',async (fd:FormData) => {
    assert.deepEqual(fd.getAll('files').map(f=>(f as File).name),['ok.jpg']);
    assert.equal(JSON.parse(String(fd.get('fileMeta')))[0].relativeDir,Array(16).fill('nested').join('/'));
    return { totalScanned:1,importedCount:1,duplicateCount:0,skippedUnsupported:0,unsupportedFiles:[],
      errorCount:0,importedBytes:good.size,duplicates:[],errors:[],fileResults:[{index:0,status:'imported'}] };
  });
  await assert.rejects(reviewUploadDestinations(bad,params,'preserve',params.signal),/16 层/);
  const preview = await runUploadQueue({...params,files:bad,previewOnly:true,skipDuplicates:true});
  assert.equal(preview.failedItems.length,3);
  const result = await runUploadQueue({...params,files:[...bad,good]});
  assert.equal(result.fatalError,null);
  assert.equal(init.mock.callCount(),0);
  assert.equal(multipart.mock.callCount(),1);
  assert.deepEqual(result.succeededFiles,[good]);
  assert.equal(result.result.errorCount,3);
  assert.deepEqual(result.failedItems.flatMap(item=>item.files).map(f=>f.name).sort(),bad.map(f=>f.name).sort());
  assert.ok(result.failedItems.every(item=>item.error.includes('16 层')));
});

test('recovery reserves hashed files before filling an unhashed slot with identical metadata', async () => {
  const make = (data: string) => new File([data], 'IMG.jpg', { lastModified: 42 });
  const x = make('a');
  const y = make('b');
  const key = fileIdentitySignature(x);
  const saved: UploadCheckpoint = {
    target: { libraryId: 1, folderPath: '' }, scope: 'a', compact: false, savedAt: Date.now(),
    structureMode: 'flat', autoIndexAi: false, holdNameConflicts: false, skipDuplicates: true, albumId: null, tagPaths: [],
    keys: [key, key], hashes: { 1: (await ensureSelectionHash(make('a')))! }, held: [0],
  };
  const z = make('c');
  await prepareUploadRecovery(saved, [x, y, z], new AbortController().signal);
  for (const order of [[x, y], [y, x]]) {
    const result = matchUploadCheckpoint(saved, order);
    assert.equal(result.files[0], y);
    assert.equal(result.files[1], x);
    assert.deepEqual([...result.held], [y]);
    assert.equal(result.ambiguous, false);
    assert.deepEqual(result.missing, []);
  }
  assert.equal(matchUploadCheckpoint(saved, [x, y, z]).ambiguous, true);
  assert.equal(matchUploadCheckpoint(saved, [y, z]).missing.length, 1);
  assert.equal(matchUploadCheckpoint(saved, [x]).missing.length, 1);
});

test('a completed chunk response with an import error is surfaced once per attempt, without reassembly', async t => {
  const storage = new Map<string, string>();
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    get length() { return storage.size; },
    key: (i: number) => [...storage.keys()][i],
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
  } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const file = new File(['video'], 'sample.mov', { type: 'video/quicktime' });
  let init = 0, complete = 0;
  t.mock.method(api, 'initChunkedUpload', async () => {
    init++;
    return { uploadId: 'fixture', chunkSize: 4194304, totalChunks: 1, uploadedChunks: [0], resumed: true };
  });
  t.mock.method(api, 'completeChunkedUpload', async () => {
    complete++;
    const ok = complete === 3;
    return {
      totalScanned: 1, importedCount: ok ? 1 : 0, duplicateCount: 0, skippedUnsupported: 0, unsupportedFiles: [],
      errorCount: ok ? 0 : 1, importedBytes: ok ? 5 : 0, duplicates: [], errors: ok ? [] : ['目标不可写'], stats: {},
    };
  });
  const run = () => runUploadQueue({ files: [file], libraryId: 1, targetFolderPath: '', structureMode: 'flat',
    skipDuplicates: false, signal: new AbortController().signal, onProgress() {} });
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await run();
    assert.equal(init, 1);
    assert.equal(complete, attempt);
    assert.equal(res.failedItems[0].error, '目标不可写');
    assert.equal(res.result.errorCount, 1);
    assert.equal(res.succeededFiles.length, 0);
  }
  const final = await run();
  assert.deepEqual(final.succeededFiles, [file]);
  assert.equal(init, 1);
  assert.equal(complete, 3);
  assert.equal(storage.size, 0);
});
