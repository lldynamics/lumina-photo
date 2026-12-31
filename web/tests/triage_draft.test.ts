import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PickDisk } from '../src/lib/triageDisk.ts';
import { changeMarks, newTriage, pickAdvance, pickCounts, pickKey, pickPending, pickUndo, pickVersion, requireRemotePickVersions, resolvePicks, scopeLabel, validTriage } from '../src/lib/triageDraft.ts';
import type { MediaItem } from '../src/lib/types.ts';

const photo = (id:number, sourceVersion = 'a'.repeat(64)) => ({ id, sourceVersion, filename:'hidden.jpg',
  libraryId:4, fileSize:100, mtimeMs:23, mediaType:'photo', deletedAt:null } as MediaItem);
const load = async (ids:number[]) => ids.map(id => photo(id)).reverse();

describe('saved picking sessions', () => {
  it('requires authoritative versions for remote actions without invalidating lazy pages', () => {
    const draft = newTriage([1, 2, 3]);
    draft.versions[1] = 'a'.repeat(64);
    assert.doesNotThrow(() => requireRemotePickVersions(draft));
    assert.throws(() => requireRemotePickVersions(draft, [2]), /NAS 原件版本/);
    assert.throws(() => requireRemotePickVersions({...draft, marks:'k'}), /NAS 原件版本/);
    assert.throws(() => requireRemotePickVersions({...draft, preferred:3}), /NAS 原件版本/);
    draft.versions[2] = pickVersion(photo(2, ''));
    assert.throws(() => requireRemotePickVersions(draft), /NAS 原件版本/);
    assert.throws(() => requireRemotePickVersions(draft, [2]), /NAS 原件版本/);
    assert.doesNotThrow(() => requireRemotePickVersions(draft, [1]));
    assert.throws(() => requireRemotePickVersions(newTriage(new Array(100001))), /10 万/);
  });
  it('serializes reads behind rejected and pending saves without poisoning the next transaction', async t => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
    t.after(() => {
      if (original) Object.defineProperty(globalThis, 'indexedDB', original);
      else Reflect.deleteProperty(globalThis, 'indexedDB');
    });
    let opens = 0;
    const transactions: string[] = [];
    let finishRead!: () => void;
    const db = {
      close() {},
      transaction(_store: string, mode: string) {
        transactions.push(mode);
        const tx = {
          objectStore: () => ({get: () => ({result: undefined})}),
          oncomplete: () => {},
        };
        if (mode === 'readonly') finishRead = () => tx.oncomplete();
        else queueMicrotask(() => tx.oncomplete());
        return tx;
      },
    };
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
      open() {
        const req = { result: db, error: new Error('first open failed'), onerror: () => {}, onsuccess: () => {} };
        queueMicrotask(() => ++opens === 1 ? req.onerror() : req.onsuccess());
        return req;
      },
    } });
    const disk = new PickDisk('fixture');
    await assert.rejects(disk.save(null), /first open failed/);
    const read = disk.read();
    const save = disk.save(null);
    const result = Promise.all([read, save]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(transactions, ['readonly']);
    finishRead();
    assert.deepEqual(await result, [null, undefined]);
    assert.deepEqual(transactions, ['readonly', 'readwrite']);
  });
  it('persists ordered references and sanitized filter scope, never raw query or file names', async () => {
    const label = scopeLabel({inboxOnly:true, search:'a specific name', mediaType:'photo',location:'secret place'});
    assert.equal(label, '待整理 · 照片 · 关键词 · 地点');
    assert.notEqual(pickKey('1'),pickKey('2'));
    const {board} = await resolvePicks(newTriage([4,2,1]),load);
    const marked = pickAdvance({...board.draft,preferred:4},photo(4),'t');
    assert.equal(marked.preferred,undefined);
    assert.deepEqual(marked.ids,[4,2,1]);
    assert.equal(marked.marks,'t');
    assert.doesNotMatch(JSON.stringify(marked),/hidden|secret|specific/);
    assert.throws(() => pickAdvance(marked,photo(1),'s'));
    assert.throws(() => pickAdvance(marked,photo(2,'b'.repeat(64)),'s'));
    assert.equal(pickUndo(marked).marks,'');
    assert.equal(validTriage({...marked,preferred:4}),false);
    assert.equal(validTriage({...marked,ids:[1,1]}),false);
  });
  it('retains the original selection revision across page changes, undo and missing cards', async () => {
    for (const revision of [0, 912]) {
      const source = newTriage(Array.from({length:300},(_,i)=>i+1),revision);
      const {board} = await resolvePicks(source,load);
      assert.equal(board.draft.selectionRevision,revision);
      assert.equal(Object.keys(board.draft.versions).length,64);
      const saved = pickAdvance(board.draft, photo(1), 's');
      const result = await resolvePicks(saved,load,undefined,async () => [299]);
      assert.equal(result.removed,1);
      assert.equal(result.board.draft.ids.includes(299),false);
      assert.equal(pickUndo(result.board.draft).selectionRevision,revision);
      assert.equal(validTriage({...saved,selectionRevision:-2}),false);
    }
  });
  it('rechecks both decisions and next card, preserving order across missing rows and source changes', async () => {
    const {board} = await resolvePicks(newTriage([4,2,1,5,3,8]),load);
    const old = {...board.draft,marks:'tsfk',batchStart:2,preferred:2};
    const {board: resumed,removed} = await resolvePicks(old,async () => [
      photo(1),photo(2,'b'.repeat(64)),photo(4),{...photo(5),isMissing:true},photo(8),
    ]);
    assert.deepEqual(resumed.draft.ids,[4,1,8]);
    assert.equal(removed,3);
    assert.equal(resumed.draft.preferred,undefined);
    assert.equal(resumed.draft.batchStart,1);
    assert.deepEqual(pickPending(resumed,'t').map(i=>i.id),[4]);
    assert.deepEqual(pickPending(resumed,'f').map(i=>i.id),[1]);
    assert.equal(changeMarks(resumed.draft,new Set([4]),'s').marks,'sf');
    await assert.rejects(resolvePicks(old,async () => { throw new Error('offline'); }), /offline/);
    assert.equal(old.marks,'tsfk');
    await assert.rejects(resolvePicks(old,async () => [photo(1),photo(1)]));
    await assert.rejects(resolvePicks(old,async () => [photo(101)]));
  });
  it('checks all 100k saved IDs in bounded requests without loading 100k rows or sending decisions', async () => {
    const ids = Array.from({length:100000},(_,i) => 100000-i);
    const versions = Object.fromEntries(ids.map(id => [id,photo(id).sourceVersion!]));
    const draft = {...newTriage(ids), versions, marks:'t'+'s'.repeat(49999), preferred:99991};
    let checked = 0, loaded = 0, roundTrips = 0;
    const {board,removed} = await resolvePicks(draft, async page => {
      loaded += page.length;
      return load(page);
    }, undefined, async (page, known) => {
      roundTrips++;
      checked += page.length;
      assert.ok(page.length <= 4096);
      assert.deepEqual(page,[...page].sort((a,b)=>a-b));
      assert.deepEqual(Object.keys(known),page.map(String));
      return page.filter(id => [99991,50000,2].includes(id));
    });
    assert.equal(checked,100000);
    assert.equal(roundTrips,25);
    assert.ok(loaded <= 96);
    assert.equal(removed,3);
    assert.equal(board.draft.ids.length,99997);
    assert.equal(board.draft.marks.length,49999);
    assert.equal(board.draft.ids[49999],49999);
    assert.equal(board.draft.preferred,undefined);
    assert.deepEqual(pickPending(board,'t').map(i=>i.id),[100000]);
    await assert.rejects(resolvePicks(draft,load,undefined,async () => [123456]));
    await assert.rejects(resolvePicks(draft,load,undefined,async () => { throw new Error('offline'); }), /offline/);
    assert.equal(draft.ids.length,100000);
  });
  it('bounds review pages, reloads later decisions and falls back to ordinary pages on legacy galleries',async () => {
    const ids = Array.from({length:1000},(_,i) => i+1);
    const versions = Object.fromEntries(ids.map(id => [id,photo(id).sourceVersion!]));
    const draft = {...newTriage(ids), versions, marks:'t'.repeat(300)+'f'.repeat(300), preferred:499};
    let details = 0;
    const first = await resolvePicks(draft, async page => {
      details += page.length;
      return load(page);
    },undefined,undefined,true);
    assert.ok(details < 360);
    assert.equal(pickPending(first.board,'t').length,128);
    assert.equal(pickPending(first.board,'f').length,128);
    assert.ok(first.board.rows.has(499));
    const changed = changeMarks(first.board.draft, new Set(ids.slice(0,128)), 's');
    const second = await resolvePicks(changed,load,first.board);
    assert.deepEqual(pickPending(second.board,'t').map(p=>p.id),ids.slice(128,256));
    assert.deepEqual(pickCounts(second.board.draft),{t:172,s:128,k:0,f:300});
    const legacy = await resolvePicks(draft,async page => load(page.filter(id => id !== 1000)),undefined,async () => undefined);
    assert.equal(legacy.removed,1);
    assert.equal(legacy.board.draft.ids.length,999);
    const corrupt = {...draft, versions:{...versions}};
    delete corrupt.versions[2];
    assert.equal((await resolvePicks(corrupt,load)).removed,1);
    assert.equal(pickPending((await resolvePicks(corrupt,load)).board,'t').some(item => item.id===2),false);
  });
  it('pauses after 20, preserves pending and undo rows across pages and avoids fetching 100k thumbnails',async () => {
    const {board} = await resolvePicks(newTriage(Array.from({length:100000},(_,i)=>i+1)),load);
    assert.equal(board.rows.size,64);
    let draft = board.draft;
    for (let i=1;i<=20;i++) draft = pickAdvance(draft,photo(i),i===1?'t':'s');
    assert.equal(draft.review,true);
    assert.deepEqual(pickCounts(draft),{k:0,s:19,f:0,t:1});
    assert.equal(pickUndo(draft).review,false);
    draft = {...draft,review:false,batchStart:20,batchSize:0,preferred:2};
    for (let i=21;i<=64;i++) draft = pickAdvance(draft,photo(i),'k');
    assert.equal(draft.review,false);
    const {board: next} = await resolvePicks(draft,load,board);
    assert.ok(next.rows.has(1) && next.rows.has(2) && next.rows.has(64) && next.rows.has(65));
    assert.ok(!next.rows.has(3));
    assert.equal(next.rows.size,96);
    assert.equal(pickVersion(photo(1,'')),pickVersion(photo(1,'')));
    assert.notEqual(pickVersion(photo(1,'')),pickVersion({...photo(1,''),mtimeMs:24}));
  });
});
