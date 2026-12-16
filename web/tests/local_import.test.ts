import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { it } from 'node:test';
import { api, ApiHttpError } from '../src/lib/api';
import type { LocalImportProgress } from '../src/lib/types';
import { pollLocalImport } from '../src/lib/uploadEngine';

const initial: LocalImportProgress = {
  jobId: 'job', status: 'running', phase: 'discovering', processed: 0, total: 0,
  importedCount: 0, duplicateCount: 0, errorCount: 0, importedBytes: 0, currentFile: null,
};
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

it('recovers the same local import after a temporary failure and releases polling listeners', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { signal } = new AbortController();
  const reconnects: boolean[] = [];
  const states: string[] = [];
  let calls = 0;
  t.mock.method(api, 'getLocalImportJob', async (id: string, received: AbortSignal) => {
    assert.equal(id, initial.jobId);
    assert.equal(received, signal);
    calls++;
    if (calls === 1) throw new ApiHttpError('服务繁忙', 503);
    if (calls === 2) throw new TypeError('offline');
    if (calls < 18) return initial;
    return { ...initial, status: 'completed', phase: 'done' };
  });
  const done = pollLocalImport(initial, signal, job => states.push(job.status), value => reconnects.push(value));
  for (const duration of [500, 1000, 2000, ...Array(15).fill(500)]) {
    assert.equal(getEventListeners(signal, 'abort').length, 1);
    t.mock.timers.tick(duration);
    await flush();
  }
  assert.equal((await done).status, 'completed');
  assert.equal(calls, 18);
  assert.equal(states.at(-1), 'completed');
  assert.deepEqual(reconnects, [true, false]);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

it('stops querying expired local jobs and suppresses responses after reset', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const { signal } = controller;
  const gone = new ApiHttpError('任务已过期', 404);
  const get = t.mock.method(api, 'getLocalImportJob', async () => { throw gone; });
  const unexpected = () => assert.fail('unexpected update');
  const expired = assert.rejects(pollLocalImport(initial, signal, unexpected, unexpected), gone);
  t.mock.timers.tick(500);
  await expired;
  assert.equal(get.mock.callCount(), 1);
  get.mock.mockImplementation(async () => { controller.abort(); return initial; });
  const stopped = assert.rejects(pollLocalImport(initial, signal, unexpected, unexpected), { name: 'AbortError' });
  t.mock.timers.tick(500);
  await stopped;
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});
