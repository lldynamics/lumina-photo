import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement } from 'react';
import type { BackupHealth, DbSnapshotItem } from '../src/lib/types';
import { createTestDom } from './fixtures/dom';

const item: DbSnapshotItem = {
  name: 'snapshot-reviewed', sizeBytes: 16384, sha256: 'a'.repeat(64), schemaVersion: 3, appVersion: 'test',
  createdAt: '2026-01-01T00:00:00.000Z', automatic: false, verified: true, status: 'verified',
  sourcePath: 'lumina.db', counts: { media: 4, users: 1 }, revision: 'b'.repeat(64),
};
const health: BackupHealth = {
  originals: { indexed: 4, bytes: 9000, missing: 1 }, receipts: { verified: 2, pending: 3, failures: 1, lastVerifiedAt: null },
  storage: { dataFree: null, backupFree: 1000, sameVolume: true, low: true },
  metadata: { intervalHours: 0, lastAutomaticAt: null },
  schedule: { intervalHours: 24, keep: 5, nextDueAt: null, lastFailure: null },
  rehearsal: null, running: false,
};

test('snapshot deletion requires a fresh, delayed review and the same session, identity and file version', async t => {
  const { mount, root } = await createTestDom(t);
  localStorage.setItem('lumina.session-proof.v1', 'synthetic-session');
  const { DatabaseSnapshotsSection } = await import('../src/components/DatabaseSnapshotsSection');
  const { api } = await import('../src/lib/api');
  const { clearSessionProof } = await import('../src/lib/gallerySession');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let items = [item];
  t.mock.method(api, 'getDatabaseSnapshots', async () => ({ items, health }));
  const remove = t.mock.method(api, 'deleteDatabaseSnapshot', async () => { items = []; return { ok: true }; });
  const verify = t.mock.method(api, 'verifyDatabaseSnapshots', async () => ({ items }));
  const rehearse = t.mock.method(api, 'rehearseDatabaseSnapshot', async () => item);
  const start = () => mount.querySelector<HTMLButtonElement>('[aria-label="删除快照 snapshot-reviewed"]')!;
  const find = (text: string) => [...mount.querySelectorAll('button')].find(b => b.textContent?.includes(text));
  const click = async (button: HTMLButtonElement | undefined) => {
    assert.ok(button);
    await act(async () => button.click());
  };
  await act(async () => root.render(createElement(DatabaseSnapshotsSection, {})));
  assert.match(mount.textContent!, /同一卷/);
  assert.match(mount.textContent!, /最近扫描标记缺失 1 条/);
  assert.match(mount.textContent!, /双份已核验 2 · 待核验 3/);
  await click(find('核验全部'));
  await click(find('恢复演练'));
  assert.equal(verify.mock.callCount(), 1);
  assert.deepEqual(rehearse.mock.calls[0].arguments, [item.name, item.revision]);
  await click(start());
  assert.equal(remove.mock.callCount(), 0);
  assert.match(mount.textContent!, /最后一份已校验/);
  assert.ok(mount.textContent!.includes(item.sha256));
  await act(async () => t.mock.timers.tick(2999));
  assert.equal(find('3 秒后')?.disabled, true);
  await click(find('3 秒后'));
  await click(find('取消删除'));
  await click(start());
  await act(async () => t.mock.timers.tick(3000));
  assert.equal(find('确认永久删除')?.disabled, false);
  await act(async () => clearSessionProof());
  assert.equal(find('确认永久删除'), undefined);
  await click(start());
  await act(async () => t.mock.timers.tick(3000));
  items = [{ ...item, revision: 'c'.repeat(64) }];
  await click(find('刷新'));
  assert.equal(find('确认永久删除'), undefined);
  assert.equal(remove.mock.callCount(), 0);
  await click(start());
  await act(async () => t.mock.timers.tick(3000));
  const confirm = find('确认永久删除')!;
  await act(async () => { confirm.click(); confirm.click(); });
  assert.equal(remove.mock.callCount(), 1);
  assert.deepEqual(remove.mock.calls[0].arguments, [item.name, 'c'.repeat(64)]);
  assert.match(mount.textContent!, /暂无完整数据库快照/);
});

test('receiver guidance separates a missing binding, old observations and synthetic storage from sample verification', async t => {
  const { mount, root } = await createTestDom(t);
  const { ReceiverSetupCheck } = await import('../src/components/ReceiverSetupCheck');
  const { api } = await import('../src/lib/api');
  const status = { state: 'unseen', observedAt: Date.now(), primaryReady: true, backupMounted: true, syntheticOnly: true };
  const read = t.mock.method(api, 'getReceiverSetup', async () => ({ ...status }));
  await act(async () => root.render(createElement(ReceiverSetupCheck, { watcherId: 5 })));
  assert.equal(read.mock.callCount(), 0);
  for (const [state, message] of [['unseen', '同一收件箱'], ['stale', '状态已过期'], ['unbound', 'TARGET_ID'],
    ['mismatch', '其他入库目标'], ['matched', '合成测试']]) {
    status.state = state;
    await act(async () => mount.querySelector('button')!.click());
    assert.ok(mount.textContent!.includes(message));
    assert.ok(mount.textContent!.includes('仍需核验回执'));
  }
  assert.equal(read.mock.callCount(), 5);
  assert.ok(read.mock.calls.every(call => call.arguments[0] === 5));
});
