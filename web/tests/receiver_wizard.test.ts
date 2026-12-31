import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createTestDom } from './fixtures/dom';
import type { LibraryFolderTree, TransferPairingRequest } from '../src/lib/types';

const watcher = {
  id: 17,
  name: '手机收件箱',
  sourcePath: '/ingest-inbox',
  targetLibraryId: 8,
  targetLibraryName: '合成图库',
  targetFolderPath: '样本',
  enabled: true,
  isSourceOnline: true,
  isTargetOnline: true,
  isRunning: false,
  totalImported: 0,
  totalDuplicates: 0,
  updatedAt: '2026-12-18T00:00:00Z',
};

async function render(t: TestContext, watchers: (typeof watcher)[], folderTrees: LibraryFolderTree[] = []) {
  const { root, mount, define } = await createTestDom(t);
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: () => {} });
  define('fetch', async () => Response.json({ entries: [], devices: [], next: null }));
  const { MobileBackupPanel } = await import('../src/components/MobileBackupPanel');
  const { ConfirmationProvider } = await import('../src/components/shared/Confirmation');
  const { api } = await import('../src/lib/api');
  t.mock.method(api, 'getIngestWatchers', async () => ({ watchers }));
  t.mock.method(api, 'getBackupService', async () => ({
    endpoint: 'https://receiver.example.test',
  }));
  const requests: TransferPairingRequest[] = [];
  t.mock.method(api, 'createTransferPairing', async (request: TransferPairingRequest) => {
    requests.push(request);
    return {
      endpoint: request.endpoint,
      token: 'synthetic',
      pairingUri: 'lumina://fixture',
      qrSvg: '<svg/>',
      exportDir: request.watcherId ? watcher.sourcePath : null,
      targetLabel: request.watcherId ? 'a'.repeat(64) : null,
      envSnippet: 'demo',
    };
  });
  const check = t.mock.method(api, 'getReceiverSetup', async () => ({
    state: 'matched',
    observedAt: Date.now(),
    primaryReady: true,
    backupMounted: true,
    syntheticOnly: false,
  }));
  await act(async () =>
    root.render(
      createElement(ConfirmationProvider, { children: createElement(MobileBackupPanel, {
        folderTrees,
        onIngested: () => {},
        onNotify: () => {},
        onOpenLan: () => {},
        onOpenLibraries: () => {},
      }) }),
    ),
  );
  const button = (name: string) => {
    const found = Array.from(mount.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === name || b.textContent?.trim() === name,
    );
    assert.ok(found, 'Missing button ' + name);
    return found;
  };
  const click = (name: string) => act(async () => button(name).click());
  return { mount, button, click, requests, check };
}

test('first-run receive-only pairing needs no watcher and never claims a shared inbox or automatic import', async (t) => {
  const { mount, click, button, requests, check } = await render(t, []);
  await click('先仅接收');
  assert.match(mount.textContent!, /不会自动加入正式图库/);
  await click('生成配对二维码');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].watcherId, null);
  assert.ok(mount.querySelector('img[alt*="配对二维码"]'));
  assert.doesNotMatch(mount.textContent!, /LUMINA_TRANSFER_TARGET_ID/);
  assert.doesNotMatch(mount.textContent!, /LUMINA_TRANSFER_INBOX_KEY/);
  await click('自动入库');
  assert.equal(mount.querySelector('img[alt*="配对二维码"]'), null);
  assert.ok(button('生成配对二维码').disabled);
  await click('仅接收');
  await click('已在手机配对，验证样本');
  assert.equal(mount.querySelector('[aria-label="收件箱连通检查"]'), null);
  assert.equal(check.mock.callCount(), 0);
});

test('automatic pairing shows the selected target and checks its shared inbox only on request', async (t) => {
  const { mount, click, requests, check } = await render(t, [watcher]);
  await click('2 配对手机');
  await click('生成配对二维码');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].watcherId, watcher.id);
  assert.ok(mount.textContent?.includes('LUMINA_TRANSFER_TARGET_ID=' + 'a'.repeat(64)));
  assert.ok(mount.textContent?.includes('LUMINA_TRANSFER_INBOX_KEY'));
  assert.ok(mount.textContent?.includes('docker-compose.ingest.yml'));
  await click('已在手机配对，验证样本');
  assert.equal(mount.querySelector('img[alt*="配对二维码"]'), null);
  assert.equal(check.mock.callCount(), 0);
  await click('检查共享目录与目标');
  assert.equal(check.mock.calls[0]?.arguments[0], watcher.id);
  assert.match(mount.textContent!, /共享目录和规则目标一致/);
  assert.match(mount.textContent!, /仍需核验回执/);
});

test('a running cleanup cannot be replaced by another inspection or a card close action', async t => {
  const { mount, button, click } = await render(t, [watcher], [{
    libraryId: 8, libraryName: '合成图库', rootPath: '/library', totalCount: 0, directCount: 0, children: [],
  }]);
  const { api } = await import('../src/lib/api');
  const pending = Promise.withResolvers<void>();
  const inspect = t.mock.method(api, 'previewIngestCleanup', async () => ({
    planId: 'test', verifiedDuplicateCount: 0, verifiedRetainedCount: 0, emptyDirCount: 1,
    verifiedDuplicates: [], errors: [], blockedByActiveTransfer: false,
  }));
  const execute = t.mock.method(api, 'executeIngestCleanup', async () => {
    await pending.promise;
    return { watcher, errors: [], removedEmptyDirCount: 1 };
  });
  await click('管理收件箱');
  await click('核验并清理');
  await click('确认安全清理');
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[data-confirmation] button')]
    .find(node => node.textContent === '确认');
  assert.ok(confirm);
  await act(async () => confirm.click());
  assert.equal(execute.mock.callCount(), 1);
  assert.ok(button('核验并清理').disabled);
  assert.ok(button('关闭清理面板').disabled);
  await click('核验并清理');
  assert.equal(inspect.mock.callCount(), 1);
  assert.equal(execute.mock.calls[0].arguments[2]?.aborted, false);
  await act(async () => pending.resolve());
  assert.equal(button('核验并清理').disabled, false);
  assert.match(mount.textContent!, /移除 1 个空子目录/);
});
