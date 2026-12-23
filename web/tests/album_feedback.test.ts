import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeViewerPage, updateViewerTrash, type ViewerTrash } from '../src/components/lightbox/mediaEdits.ts';
import { aiProgress, scanProgress } from '../src/lib/backgroundTasks.ts';
import { enqueueToast, latestTrashUndo, pauseToast, type ToastState } from '../src/lib/toastQueue.ts';
import type { AiStatusResponse } from '../src/lib/types.ts';

function notice(id: number, undo = false): ToastState {
  return { id, message: String(id), expiresAt: 100,
    action: undo ? { label: '撤销', shortcut: 'trashUndo', onClick() {} } : undefined };
}

test('a normal notification never displaces a receipt, including when all three slots are occupied', () => {
  const first = [notice(1, true), notice(2), notice(3, true)];
  const next = enqueueToast(first, notice(4));
  assert.deepEqual(next.map(item => item.id), [1, 3, 4]);
  const full = enqueueToast(next, notice(5, true));
  assert.equal(enqueueToast(full, notice(6)), full);
  assert.deepEqual(enqueueToast(full, notice(7, true)).map(item => item.id), [3, 5, 7]);
  assert.equal(latestTrashUndo(next, 20)?.id, 3);
  assert.equal(latestTrashUndo(next, 100), undefined);
});

test('each undo has its own remaining time, including overlapping hover and focus', () => {
  const queue = [notice(1, true), notice(2, true)];
  const paused = pauseToast(pauseToast(queue, 1, true, 20), 1, true, 70);
  assert.equal(latestTrashUndo(paused, 500)?.id, 1);
  const resumed = pauseToast(paused, 1, false, 600);
  assert.equal(resumed[1].expiresAt, 100);
  assert.equal(latestTrashUndo(resumed, 679)?.id, 1);
  assert.equal(latestTrashUndo(resumed, 680), undefined);
});

test('out-of-order trash restores preserve viewer order and cannot repopulate a different viewer', () => {
  let state: ViewerTrash = { session: 1, ids: new Set() };
  const visible = () => [10, 20, 30].filter(id => !state.ids.has(id));
  state = updateViewerTrash(state, 1, 20, true);
  state = updateViewerTrash(state, 1, 10, true);
  assert.deepEqual(visible(), [30]);
  state = updateViewerTrash(state, 1, 20, false);
  assert.deepEqual(visible(), [20, 30]);
  assert.equal(updateViewerTrash(state, 0, 10, false), state);
  state = updateViewerTrash(state, 1, 10, false);
  assert.deepEqual(visible(), [10, 20, 30]);
});

test('scan and thumbnail progress remain indeterminate for withheld or unknown totals', () => {
  const counts = { scannedFiles: 0, thumbnailsDone: 0, thumbnailsTotal: 0 };
  assert.equal(scanProgress({ ...counts, status: 'idle' }), null);
  for (const status of ['scanning', 'thumbnails'] as const) {
    const task = scanProgress({ ...counts, status });
    assert.match(task!.label, /正在后台/);
    assert.doesNotMatch(task!.label, /0/);
    assert.equal(task!.progress, undefined);
  }
  assert.match(scanProgress({ ...counts, status: 'scanning', scannedFiles: 8 })!.label, /8 个文件/);
  assert.deepEqual(scanProgress({ ...counts, status: 'thumbnails', thumbnailsDone: 3, thumbnailsTotal: 7 })!.progress,
    { value: 3, max: 7 });
});

test('AI indicator covers model downloads, running tasks, pause and idle', () => {
  const status = { tasks: { clip: { key: 'clip', running: true, processed: 5, total: 9 } },
    clipModel: { downloading: true, downloadProgress: 30 } } as AiStatusResponse;
  assert.equal(aiProgress(status), 'AI 模型下载 30%');
  status.clipModel.downloading = false;
  assert.equal(aiProgress(status), 'AI 语义索引 5/9');
  status.tasks.clip.paused = true;
  assert.equal(aiProgress(status), null);
  assert.equal(aiProgress(null), null);
});

test('paging past hidden edges preserves undo order and rejects stale boundaries', () => {
  const items = (...ids: number[]) => ids.map(id => ({ id }));
  const source = items(2, 3, 4, 5);
  const hidden = new Set([2, 5]);
  const next = mergeViewerPage(source, items(5, 6, 7), 'next', 4, hidden);
  assert.deepEqual(next, items(2, 3, 4, 5, 6, 7));
  const both = mergeViewerPage(next, items(1, 2), 'prev', 3, hidden);
  assert.deepEqual(both.filter(it => !hidden.has(it.id)), items(1, 3, 4, 6, 7));
  hidden.clear();
  assert.deepEqual(both, items(1, 2, 3, 4, 5, 6, 7));
  assert.equal(mergeViewerPage(both, items(8), 'next', 4, hidden), both);
  assert.equal(mergeViewerPage(both, items(0), 'prev', 3, hidden), both);
});
