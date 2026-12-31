import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { api, ApiHttpError } from '../src/lib/api';
import { checkedTrash, undoCheckedTrash } from '../src/lib/checkedTrash';
import type { ReviewedVersion } from '../src/lib/trashReview';
import type { TrashUndo } from '../src/lib/types';
import { photo } from './fixtures/media';

function item(id: number) {
  return photo(id, { mtimeMs: 42, sourceVersion: 'f'.repeat(64), contentKey: 'a'.repeat(64) });
}

test('checked trash verifies even the last page before writing, and retains all undo tickets', async t => {
  const ids = Array.from({length: 260}, (_, i) => i + 1);
  const request = { action: 'trash' as const, ids, shown: new Map([[260, item(260)]]), filter: {}, current: () => true };
  let change = true;
  const written: number[][] = [];
  const undone: string[] = [];
  t.mock.method(api, 'getTimelineItemsByIds', async (page: number[]) => ({
    items: page.map(id => change && id === 260 ? {...item(id), sourceVersion:'e'.repeat(64)} : item(id)),
  }));
  let fail = false;
  t.mock.method(api, 'trashChecked', async (rows: ReviewedVersion[]) => {
    const mediaIds = rows.map(row => row.id);
    if (fail && mediaIds[0] === 129) throw Error('conflict');
    written.push(mediaIds);
    return { ok:true, stats:{}, affected:mediaIds.length, trashUndo:{operationId:String(mediaIds[0]), mediaIds} };
  });
  t.mock.method(api, 'undoTrash', async (receipt: TrashUndo) => {
    undone.push(receipt.operationId);
    return { ok:true, stats:{}, affected:receipt.mediaIds.length, restoredIds:receipt.mediaIds };
  });
  const unchecked = t.mock.method(api, 'batchMedia', () => assert.fail('unchecked fallback'));
  await assert.rejects(checkedTrash(request), /已变化/);
  assert.equal(written.length, 0);
  change = false;
  const result = await checkedTrash(request);
  assert.equal(result.affected, 260);
  assert.deepEqual(written.map(page => page.length), [128,128,4]);
  assert.deepEqual(written.flat(), ids);
  const restored = await undoCheckedTrash(result.receipts!, request.current);
  assert.deepEqual(undone, ['1','129','257']);
  assert.deepEqual(restored.restoredIds, ids);
  fail = true;
  const partial = await checkedTrash(request);
  assert.equal(partial.affected, 128);
  assert.match(partial.warning!, /conflict/);
  assert.equal(partial.receipts!.length, 1);
  assert.equal(unchecked.mock.callCount(), 0);
});

test('a lazy digest must be read for the same source and access must survive every read', async t => {
  const modes: string[] = [];
  let active = true;
  let invalid = false;
  const request = { action:'trash' as const, ids:[1], shown:new Map(), filter:{folderPath:'locked'}, current:() => active };
  const read = t.mock.method(api, 'getTimelineItemsByIds', async (_ids: number[], scope: object, _signal: unknown, key: string) => {
    modes.push(key);
    assert.equal(scope, request.filter);
    if (key === '1') return { items:[{...item(1), contentKey:undefined}] };
    return { items:[{...item(1), isFavorite:invalid}] };
  });
  const write = t.mock.method(api, 'trashChecked', async (expected: ReviewedVersion[]) => {
    assert.equal(expected[0].contentKey, item(1).contentKey);
    assert.equal(expected[0].sourceVersion, item(1).sourceVersion);
    return {ok:true,stats:{},affected:1,trashUndo:{operationId:'op',mediaIds:[1]}};
  });
  await checkedTrash(request);
  assert.deepEqual(modes, ['1','verify']);
  invalid = true;
  await assert.rejects(checkedTrash(request), /已变化/);
  read.mock.mockImplementation(async () => { active = false; return {items:[item(1)]}; });
  await assert.rejects(checkedTrash(request), /访问范围已变化/);
  assert.equal(write.mock.callCount(), 1);
});

test('restore binds deletion time and keeps unverifiable legacy records in trash', async t => {
  const deletedAt = '2026-04-05T01:02:03.456Z';
  const rows = [{...item(1), deletedAt}, {...item(2), deletedAt, contentKey:undefined}];
  const request = {action:'restore' as const, ids:[1,2], shown:new Map([[1, rows[0]]]), filter:{}, current:() => true};
  t.mock.method(api, 'getTimelineItemsByIds', async (_ids: number[], scope: object) => {
    assert.deepEqual(scope, {trashedOnly:true});
    return {items:rows};
  });
  const write = t.mock.method(api, 'restoreChecked', async (expected: ReviewedVersion[]) => {
    assert.deepEqual(expected.map(v => [v.id, v.deletedAt, v.sourceVersion]), [[1,deletedAt,item(1).sourceVersion]]);
    return {ok:true,stats:{},affected:1,restoredIds:[1]};
  });
  const result = await checkedTrash(request);
  assert.match(result.warning!, /1 项缺少/);
  request.shown.set(1, {...rows[0],deletedAt:'later'});
  await assert.rejects(checkedTrash(request), /已变化/);
  await assert.rejects(checkedTrash({...request,ids:[2]}), /保留在回收站/);
  assert.equal(write.mock.callCount(), 1);
});

function restorePages(t: TestContext, count: number, reply: (ids: number[]) => Response) {
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  t.mock.method(api, 'getTimelineItemsByIds', async (page: number[]) => ({
    items: page.map(id => ({ ...item(id), deletedAt:'2026-04-05T01:02:03.456Z' })),
  }));
  const calls: number[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/media/batch');
    const { action, mediaIds } = JSON.parse(String(init.body));
    assert.equal(action, 'restoreChecked');
    calls.push(mediaIds[0]);
    return reply(mediaIds);
  });
  return { calls, run: () => checkedTrash({ action:'restore', ids, shown:new Map(), filter:{}, current:() => true }) };
}

function offline(ids: number[]) {
  return ids.map(mediaId => ({ mediaId, reason:'offline' }));
}

test('restore counts fully offline pages before and after a partial success, keeping its stats', async t => {
  const { calls, run } = restorePages(t, 257, ids => ids[0] === 129
    ? Response.json({ ok:true, stats:{ total:1 }, affected:1, restoredIds:[129], restoreIssues:offline(ids.slice(1)) })
    : Response.json({ error:'磁盘离线', restoreIssues:offline(ids) }, { status:409 }));
  const result = await run();
  assert.deepEqual(calls, [1, 129, 257]);
  assert.deepEqual(result.stats, { total:1 });
  assert.deepEqual(result.restoredIds, [129]);
  assert.equal(result.affected, 1);
  assert.deepEqual(result.restoreIssues, offline(Array.from({ length:256 }, (_, i) => i < 128 ? i + 1 : i + 2)));
  assert.equal(result.warning, '');
});

test('all offline pages remain a failure with every issue and no invented stats', async t => {
  const { calls, run } = restorePages(t, 129, ids =>
    Response.json({ error:'磁盘离线', restoreIssues:offline(ids) }, { status:409 }));
  await assert.rejects(run(), error => {
    assert.ok(error instanceof ApiHttpError);
    assert.equal(error.status, 409);
    assert.equal(error.restoreIssues?.length, 129);
    assert.match(error.message, /129 项/);
    return true;
  });
  assert.deepEqual(calls, [1, 129]);
});

test('restore stops on a version conflict without losing earlier receipts', async t => {
  const { calls, run } = restorePages(t, 257, ids => ids[0] === 1
    ? Response.json({ ok:true, affected:ids.length, stats:{}, restoredIds:ids })
    : Response.json({ error:'版本冲突' }, { status:409 }));
  const result = await run();
  assert.deepEqual(calls, [1, 129]);
  assert.equal(result.affected, 128);
  assert.match(result.warning!, /版本冲突/);
});

test('missing, duplicate, overlapping, unknown or invalid restore receipts stop further writes', async t => {
  let receipt = {};
  let status = 409;
  const { calls, run } = restorePages(t, 129, () => Response.json(receipt, { status }));
  const page = Array.from({ length:128 }, (_, i) => i + 1);
  for (const issues of [offline(page.slice(1)), offline([...page, 1]), offline([...page.slice(1), 129]),
    [...offline(page.slice(1)), { mediaId:1, reason:'invalid' }]]) {
    receipt = { error:'无效回执', restoreIssues:issues };
    await assert.rejects(run());
  }
  status = 200;
  receipt = { ok:true, stats:{}, affected:1, restoredIds:[1], restoreIssues:offline(page) };
  await assert.rejects(run(), /未确认/);
  assert.deepEqual(calls, [1, 1, 1, 1, 1]);
});
