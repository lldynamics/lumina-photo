import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { setupAlbum } from './fixtures/album';

test('import keeps a Live Photo together, rejects unsupported inputs, and blocks an unavailable destination', async (t) => {
  const { root, mount, requests, library } = await setupAlbum(t);
  const { CatalogProvider } = await import('../src/context/CatalogContext');
  const { UploadQueueProvider } = await import('../src/context/UploadQueueContext');
  const { ImportModal } = await import('../src/components/ImportModal');
  let closed = 0;
  const show = (locked = false) =>
    act(async () => {
      root.render(
        h(CatalogProvider, {
          children: h(UploadQueueProvider, {
            children: h(ImportModal, {
              open: true,
              isAdmin: false,
              folderTrees: [{ ...library, isLocked: locked }],
              onClose: () => {
                closed++;
              },
              onImported: () => assert.fail('selection must not start an upload'),
              onOpenSetup: () => {},
            }),
          }),
        }),
      );
    });
  const start = () =>
    Array.from(mount.querySelectorAll('button')).find((button) =>
      /查重并导入|开始导入/.test(button.textContent!),
    )!;
  const click = (label: string) =>
    act(async () =>
      mount.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click(),
    );
  await show();
  assert.equal(start().disabled, true);
  const input = mount.querySelector<HTMLInputElement>('input[type=file]')!;
  const files = [
    new File(['still'], 'PAIR.jpg', { type: 'image/jpeg' }),
    new File(['motion'], 'PAIR.mov', { type: 'video/quicktime' }),
    new File(['skip'], 'notes.txt', { type: 'text/plain' }),
  ];
  await act(async () => {
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assert.match(mount.textContent!, /待传列表（2 项）/);
  assert.match(mount.textContent!, /实况 1 对/);
  assert.match(mount.textContent!, /notes\.txt/);
  assert.equal(start().disabled, false);
  await click('暂停 PAIR.mov');
  assert.equal(start().disabled, true);
  assert.ok(mount.querySelector('[aria-label="恢复 PAIR.jpg"]'));
  await click('恢复 PAIR.jpg');
  assert.equal(start().disabled, false);
  await show(true);
  assert.match(mount.textContent!, /目标文件夹不可用/);
  assert.equal(start().disabled, true);
  await show();
  assert.equal(start().disabled, false);
  await click('移除 PAIR.jpg');
  assert.doesNotMatch(mount.textContent!, /PAIR\.mov|PAIR\.jpg/);
  assert.equal(start().disabled, true);
  assert.deepEqual(requests, []);
  assert.equal(closed, 0);
});
