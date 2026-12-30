import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api } from '../src/lib/api';
import { directAlbumRemoval } from '../src/lib/batchActions';
import { confirmCollectionDeletion } from '../src/lib/collectionDeletion';

const album = { id: 12, title: '旅行', childCount: 4, mediaCount: 38, shareCount: 2, version: 'c'.repeat(64) };
const tag = { ...album, title: '家庭/秋游', shareCount: 0 };

test('album and tag deletion show the full impact and return only the twice-confirmed version', async () => {
  for (const kind of ['albums', 'tags'] as const) {
    const preview = kind === 'albums' ? album : tag;
    const prompts: string[] = [];
    const version = await confirmCollectionDeletion(kind, preview.id, preview.title, preview, async (message, label) => {
      prompts.push(message + '\n' + label);
      return true;
    });
    assert.equal(version, preview.version);
    assert.equal(prompts.length, 2);
    assert.ok(prompts.every(text => text.includes(preview.title)));
    assert.match(prompts[0], kind === 'albums' ? /4 个子精选集/ : /4 个子标签/);
    assert.match(prompts[0], /38 项.+回收站.+原始文件会保留/);
    if (kind === 'albums') assert.match(prompts[0], /2 条关联分享链接/);
    else assert.doesNotMatch(prompts[0], /分享/);
    assert.match(prompts[1], /无法恢复。\n确认删除/);
  }
});

test('cancel at either step or reject an inconsistent preview without authorizing deletion', async () => {
  for (const cancelAt of [1, 2]) {
    let count = 0;
    assert.equal(await confirmCollectionDeletion('albums', album.id, album.title, album,
      async () => ++count !== cancelAt), null);
    assert.equal(count, cancelAt);
  }
  for (const patch of [{ id: 1 }, { title: '其他' }, { version: '' }, { mediaCount: -1 },
    { childCount: 1.2 }, { shareCount: 1 }]) {
    await assert.rejects(confirmCollectionDeletion('tags', tag.id, tag.title, { ...tag, ...patch },
      async () => assert.fail('must reject before asking')), /无法核对删除范围/);
  }
});

test('send the reviewed version with each deletion and never retry a conflict unchecked', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push((options.method ?? 'GET') + ' ' + url);
    if (options.method === 'DELETE') return Response.json({ error: '删除范围已变化' }, { status: 409 });
    return Response.json(url.includes('/tags/') ? tag : album);
  });
  for (const kind of ['albums', 'tags'] as const) {
    const preview = await api.previewCollectionDeletion(kind, 12);
    const remove = kind === 'albums' ? api.deleteAlbum : api.deleteTag;
    await assert.rejects(remove(12, preview.version), /删除范围已变化/);
    assert.deepEqual(calls.splice(0), [`GET /api/${kind}/12/delete-preview`, `DELETE /api/${kind}/12?expectedVersion=${preview.version}`]);
  }
});

test('removal from a parent keeps only direct members in selection order and keeps requireAll', async t => {
  let sent: unknown;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.startsWith('/api/timeline/selection?')) {
      const query = new URLSearchParams(url.split('?')[1]);
      assert.equal(query.get('albumId'), '12');
      assert.equal(query.get('includeSubAlbums'), '0');
      return Response.json({ buckets: [{ ids: [1, 2] }, { ids: [3, 4] }] });
    }
    assert.equal(url, '/api/media/batch');
    sent = JSON.parse(String(options.body));
    return Response.json({ affected: 2 });
  });
  const { buckets } = await api.getTimelineSelection({ albumId: 12, includeSubAlbums: false });
  assert.throws(() => directAlbumRemoval([5, 6], buckets), /子精选集/);
  const plan = directAlbumRemoval([4, 5, 2], buckets);
  assert.match(plan.message, /直接加入的 2 项/);
  assert.match(plan.message, /1 项未直接加入/);
  await api.batchMedia({ ...plan.request, action: 'removeFromAlbum', albumId: 12 });
  assert.deepEqual(sent, { mediaIds: [4, 2], action: 'removeFromAlbum', albumId: 12, requireAll: true });
});
